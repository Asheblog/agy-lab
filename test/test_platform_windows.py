from contextlib import ExitStack
import hashlib
import json
import struct
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from bundle_context import WINDOWS_X64_CAP_PATCHES  # noqa: E402
from bundle_login import WINDOWS_X64_LAYOUTS  # noqa: E402
import platform_windows  # noqa: E402
from platform_windows import (  # noqa: E402
    WINDOWS_ARM64_INPUT_SHA256,
    WINDOWS_INPUT_SHA256,
    WINDOWS_UNPACKED_TREE_SHA256,
    extract_zip_safely,
    has_google_llc_subject,
    identify_verified_source,
    tree_sha256,
    validate_installer,
)


GOOGLE_LLC_SUBJECT = "CN=Google LLC, O=Google LLC, L=Mountain View, S=California, C=US"


def minimal_pe(machine=0x8664):
    data = bytearray(0x188)
    data[:2] = b"MZ"
    struct.pack_into("<I", data, 0x3C, 0x80)
    data[0x80:0x84] = b"PE\0\0"
    struct.pack_into("<HHIIIHH", data, 0x84, machine, 0, 0, 0, 0, 0xF0, 0)
    struct.pack_into("<H", data, 0x98, 0x20B)
    struct.pack_into("<I", data, 0x98 + 60, 0x200)
    return bytes(data)


def write_fixture(root, relative_path, contents):
    path = root / relative_path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(contents)
    return path


def unpacked_tree_digest():
    # Hash records are relative path, NUL, and the raw SHA-256 of the file.
    return hashlib.sha256(b"nested/file.bin\0" + hashlib.sha256(b"unpacked").digest()).hexdigest()


class WindowsVersionTablesTest(unittest.TestCase):
    def test_supported_version_key_sets_match(self):
        expected = set(WINDOWS_X64_LAYOUTS)
        self.assertEqual(set(WINDOWS_X64_CAP_PATCHES), expected)
        self.assertEqual(set(WINDOWS_INPUT_SHA256), expected)
        self.assertEqual(set(WINDOWS_UNPACKED_TREE_SHA256), expected)

    def test_240_registers_only_the_verified_architecture_helper(self):
        x64 = WINDOWS_INPUT_SHA256["2.40.0"]
        arm64 = WINDOWS_ARM64_INPUT_SHA256["2.40.0"]
        self.assertEqual(x64["bin/agy-desktop-helper.exe"],
                         "125fd887bcfa15de22b4c909b4c64f2b05f912f593b2e7e98b41354b94c07a4e")
        self.assertNotIn("bin/agy-desktop-helper.exe", arm64)
        self.assertEqual(x64["app.asar"], arm64["app.asar"])
        self.assertIn("2.40.0", WINDOWS_UNPACKED_TREE_SHA256)

    def test_2411_registers_rtc_and_desktop_helper_on_x64_only(self):
        common = {"app.asar", "bin/language_server.exe"}
        self.assertEqual(set(WINDOWS_ARM64_INPUT_SHA256["2.41.1"]), common)
        self.assertEqual(set(WINDOWS_INPUT_SHA256["2.41.1"]),
                         common | {"bin/agy-desktop-helper.exe", "bin/agy-desktop-rtc.exe"})


class InstallerSubjectTest(unittest.TestCase):
    def test_accepts_exact_google_llc_organization(self):
        self.assertTrue(has_google_llc_subject(GOOGLE_LLC_SUBJECT))

    def test_rejects_partial_organization_names(self):
        self.assertFalse(has_google_llc_subject("CN=Test, O=Google LLCer, C=US"))
        self.assertFalse(has_google_llc_subject("CN=Test, O=NotGoogle LLC, C=US"))
        self.assertFalse(has_google_llc_subject("CN=Test, XO=Google LLC, C=US"))


class WindowsInstallerTest(unittest.TestCase):
    installer = Path(r"C:\AGY Lab\Official [x64]'s installer.exe")

    def inspect_with(self, **overrides):
        metadata = {"Status": "Valid", "Subject": GOOGLE_LLC_SUBJECT, "ProductVersion": "2.35.2"}
        metadata.update(overrides)
        result = subprocess.CompletedProcess([], 0, stdout=json.dumps(metadata))
        return patch("platform_windows.subprocess.run", return_value=result)

    def test_accepts_valid_installer_with_trimmed_version(self):
        with self.inspect_with(ProductVersion=" 2.35.2\r\n") as powershell:
            validate_installer(self.installer, "2.35.2")
        powershell.assert_called_once()
        arguments = powershell.call_args.args[0]
        self.assertEqual(arguments[0], "powershell")
        command = arguments[-1]
        self.assertIn("Get-Item -LiteralPath $env:AGY_INSTALLER_PATH", command)
        self.assertIn("Get-AuthenticodeSignature -LiteralPath", command)
        self.assertNotIn(str(self.installer), command)
        self.assertEqual(powershell.call_args.kwargs["env"]["AGY_INSTALLER_PATH"], str(self.installer))

    def test_rejects_invalid_signature_wrong_signer_or_wrong_version(self):
        for overrides, error in (
            ({"Status": "NotSigned"}, "valid Google LLC signature"),
            ({"Subject": "CN=Test, O=Other Publisher, C=US"}, "valid Google LLC signature"),
            ({"ProductVersion": "2.35.1"}, "does not match installed Antigravity"),
        ):
            with self.subTest(metadata=overrides), self.inspect_with(**overrides):
                with self.assertRaisesRegex(RuntimeError, error):
                    validate_installer(self.installer, "2.35.2")


class WindowsArchiveTest(unittest.TestCase):
    def setUp(self):
        contexts = ExitStack()
        self.addCleanup(contexts.close)
        self.root = Path(contexts.enter_context(tempfile.TemporaryDirectory()))
        self.archive = self.root / "electron.zip"
        self.destination = self.root / "extract"

    def test_extracts_nested_file(self):
        with zipfile.ZipFile(self.archive, "w") as archive:
            archive.writestr("nested/deeper/", b"")
            archive.writestr("nested/deeper/file.txt", b"nested file")
        extract_zip_safely(self.archive, self.destination)
        self.assertEqual((self.destination / "nested/deeper/file.txt").read_bytes(), b"nested file")

    def test_rejects_path_outside_destination(self):
        with zipfile.ZipFile(self.archive, "w") as archive:
            archive.writestr("../evil.txt", b"not an extracted file")
        with self.assertRaisesRegex(RuntimeError, "unsafe path"):
            extract_zip_safely(self.archive, self.destination)
        self.assertFalse((self.root / "evil.txt").exists())


class WindowsSourceTest(unittest.TestCase):
    unpacked_file = "app.asar.unpacked/nested/file.bin"

    def setUp(self):
        contexts = ExitStack()
        self.addCleanup(contexts.close)
        self.source = Path(contexts.enter_context(tempfile.TemporaryDirectory()))
        self.resources = self.source / "resources"
        self.server_header = minimal_pe()
        official_files = {"app.asar": b"app archive", "bin/language_server.exe": self.server_header + b"language server"}
        for relative_path, contents in official_files.items():
            write_fixture(self.resources, relative_path, contents)
        write_fixture(self.resources, self.unpacked_file, b"unpacked")
        hashes = {name: hashlib.sha256(contents).hexdigest() for name, contents in official_files.items()}
        contexts.enter_context(patch("platform_windows.WINDOWS_INPUT_SHA256", {"2.35.2": hashes}))
        contexts.enter_context(patch("platform_windows.WINDOWS_UNPACKED_TREE_SHA256", {"2.35.2": unpacked_tree_digest()}))

    def test_accepts_exact_official_inputs(self):
        self.assertEqual(identify_verified_source(self.source), "2.35.2")

    def test_accepts_verified_arm64_inputs(self):
        server = write_fixture(self.resources, "bin/language_server.exe", minimal_pe(0xAA64) + b"arm64 server")
        hashes = {
            "app.asar": hashlib.sha256((self.resources / "app.asar").read_bytes()).hexdigest(),
            "bin/language_server.exe": hashlib.sha256(server.read_bytes()).hexdigest(),
        }
        with patch("platform_windows.WINDOWS_ARM64_INPUT_SHA256", {"2.39.0": hashes}), \
             patch("platform_windows.WINDOWS_UNPACKED_TREE_SHA256", {"2.39.0": unpacked_tree_digest()}):
            self.assertEqual(identify_verified_source(self.source), "2.39.0")

    def test_240_verifies_registered_helper_and_rejects_unlisted_executables(self):
        for arch, machine in (("x64", 0x8664), ("arm64", 0xAA64)):
            with self.subTest(arch=arch):
                server = write_fixture(self.resources, "bin/language_server.exe", minimal_pe(machine) + b"server")
                hashes = {
                    "app.asar": hashlib.sha256((self.resources / "app.asar").read_bytes()).hexdigest(),
                    "bin/language_server.exe": hashlib.sha256(server.read_bytes()).hexdigest(),
                }
                helper = self.resources / "bin/agy-desktop-helper.exe"
                if helper.exists():
                    helper.unlink()
                if arch == "x64":
                    helper.write_bytes(b"verified helper")
                    hashes["bin/agy-desktop-helper.exe"] = hashlib.sha256(helper.read_bytes()).hexdigest()
                table = "WINDOWS_INPUT_SHA256" if arch == "x64" else "WINDOWS_ARM64_INPUT_SHA256"
                with patch.object(platform_windows, table, {"2.40.0": hashes}), \
                     patch.object(platform_windows, "WINDOWS_UNPACKED_TREE_SHA256", {"2.40.0": unpacked_tree_digest()}):
                    self.assertEqual(identify_verified_source(self.source), "2.40.0")
                    helper.write_bytes(b"unverified helper")
                    expected = "SHA-256 mismatch" if arch == "x64" else "unexpected or missing"
                    with self.assertRaisesRegex(RuntimeError, expected):
                        identify_verified_source(self.source)

    def test_rejects_changed_asar(self):
        write_fixture(self.resources, "app.asar", b"different archive")
        with self.assertRaisesRegex(RuntimeError, r"app\.asar does not match"):
            identify_verified_source(self.source)

    def test_rejects_changed_language_server(self):
        write_fixture(self.resources, "bin/language_server.exe", self.server_header + b"different language server")
        with self.assertRaisesRegex(RuntimeError, r"language_server\.exe SHA-256 mismatch") as failed:
            identify_verified_source(self.source)
        self.assertIn("重新下载受支持的原版 Antigravity", str(failed.exception))
        self.assertIn("不要删除用户数据", str(failed.exception))

    def test_rejects_changed_unpacked_tree(self):
        write_fixture(self.resources, self.unpacked_file, b"different unpacked file")
        with self.assertRaisesRegex(RuntimeError, r"app\.asar\.unpacked SHA-256 tree mismatch") as failed:
            identify_verified_source(self.source)
        self.assertIn("重新下载受支持的原版 Antigravity", str(failed.exception))
        self.assertIn("不要删除用户数据", str(failed.exception))

    def test_rejects_unlisted_executable_script(self):
        write_fixture(self.resources, "bin/extra.PS1", b"unexpected script")
        with self.assertRaisesRegex(RuntimeError, r"unexpected or missing key executable files.*extra\.PS1"):
            identify_verified_source(self.source)


class WindowsHelperBuildTest(unittest.TestCase):
    def test_build_copies_only_the_registered_verified_executables(self):
        dist = Path(__file__).resolve().parents[1] / "dist"
        dist.mkdir(exist_ok=True)
        for arch, machine in (("x64", 0x8664), ("arm64", 0xAA64)):
            with self.subTest(arch=arch), tempfile.TemporaryDirectory(prefix="test-win-2411-", dir=dist) as tmp:
                root = Path(tmp)
                source = root / "source"
                write_fixture(source, "Antigravity.exe", b"official")
                resources = source / "resources"
                files = {"app.asar": b"archive", "bin/language_server.exe": minimal_pe(machine)}
                if arch == "x64":
                    files["bin/agy-desktop-helper.exe"] = b"verified helper"
                    files["bin/agy-desktop-rtc.exe"] = b"verified rtc"
                for name, contents in files.items():
                    write_fixture(resources, name, contents)
                write_fixture(resources, "app.asar.unpacked/nested/file.bin", b"unpacked")
                hashes = {name: hashlib.sha256(contents).hexdigest() for name, contents in files.items()}
                archive = write_fixture(root, "electron.zip", b"fixture")
                checksums = write_fixture(root, "checksums.txt", b"fixture")
                output = root / "output"

                def run(*args):
                    if args[1] == "extract":
                        app = Path(args[3])
                        app.mkdir()
                        (app / "package.json").write_text('{"version":"2.41.1"}', encoding="utf-8")
                    else:
                        Path(args[3]).write_bytes(b"repacked")

                def extract(_archive, target):
                    (target / "electron.exe").write_bytes(minimal_pe(machine))
                    (target / "version").write_text(platform_windows.EXPECTED_ELECTRON_VERSION, encoding="ascii")

                table = "WINDOWS_INPUT_SHA256" if arch == "x64" else "WINDOWS_ARM64_INPUT_SHA256"
                with ExitStack() as stack:
                    stack.enter_context(patch.object(platform_windows, table, {"2.41.1": hashes}))
                    stack.enter_context(patch.object(platform_windows, "WINDOWS_UNPACKED_TREE_SHA256", {"2.41.1": unpacked_tree_digest()}))
                    stack.enter_context(patch.object(platform_windows, "find_asar", return_value=["asar"]))
                    stack.enter_context(patch.object(platform_windows, "run", side_effect=run))
                    stack.enter_context(patch.object(platform_windows, "extract_zip_safely", side_effect=extract))
                    for name in ("verified_electron_archive", "install_lab", "patch_login", "patch_context_cap",
                                 "patch_desktop_renderer", "strip_pe_signature", "write_build_info"):
                        stack.enter_context(patch.object(platform_windows, name))
                    platform_windows.build(source, archive, checksums, output)
                binaries = {item.name: item.read_bytes() for item in (output / "resources/bin").glob("*.exe")}
                self.assertEqual(binaries, {Path(name).name: data for name, data in files.items() if name.startswith("bin/")})


class UnpackedTreeHashTest(unittest.TestCase):
    def test_orders_files_the_same_on_every_platform(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ("Zeta/b.txt", "alpha/a.txt", "B.txt", "a.txt"):
                (root / name).parent.mkdir(exist_ok=True)
                (root / name).write_text(name)
            expected = hashlib.sha256()
            for name in ("a.txt", "alpha/a.txt", "B.txt", "Zeta/b.txt"):
                expected.update(name.encode("utf-8") + b"\0")
                expected.update(hashlib.sha256(name.encode("utf-8")).digest())
            self.assertEqual(tree_sha256(root), expected.hexdigest())

    def test_hash_is_order_independent_and_sensitive_to_paths_and_contents(self):
        with tempfile.TemporaryDirectory() as temporary:
            first = Path(temporary) / "first"
            second = Path(temporary) / "second"
            write_fixture(first, "other.txt", b"other")
            write_fixture(first, "nested/file.bin", b"unpacked")
            file = write_fixture(second, "nested/file.bin", b"unpacked")
            write_fixture(second, "other.txt", b"other")
            baseline = tree_sha256(first)
            self.assertEqual(tree_sha256(second), baseline)
            file.write_bytes(b"changed")
            self.assertNotEqual(tree_sha256(second), baseline)
            file.write_bytes(b"unpacked")
            file.rename(file.with_name("renamed.bin"))
            self.assertNotEqual(tree_sha256(second), baseline)


if __name__ == "__main__":
    unittest.main()
