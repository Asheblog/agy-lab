import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "install_cli.py"
SPEC = importlib.util.spec_from_file_location("install_cli", SCRIPT)
install_cli = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(install_cli)


@unittest.skipIf(os.name == "nt", "POSIX fixture; Windows command formatting is checked separately")
class CliInstallTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="agy-cli-install-")))
        self.source = self.root / "original agy"
        self.write_source("1.5.16")
        self.launcher = self.root / "source-launcher.cjs"
        self.launcher.write_text(
            "console.log(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2)}));\n",
            encoding="utf-8",
        )
        self.cli_dir = self.root / "Lab Data" / "cli"
        self.bin_dir = self.root / "Lab Bin"
        self.node = Path(shutil.which("node")).resolve()

    def write_source(self, version):
        self.source.write_text(f"#!/bin/sh\nprintf '%s\\n' '{version}'\n", encoding="utf-8")
        self.source.chmod(0o755)

    def install(self):
        return install_cli.install(self.source, self.cli_dir, self.bin_dir, self.node, self.launcher)

    def test_installs_independently_and_passes_terminal_arguments(self):
        original = self.source.read_bytes()
        entry = self.install()
        self.assertFalse(json.loads((self.cli_dir / "install.json").read_text())["googleLogin"])
        output = subprocess.check_output([entry, "--model", "Model with spaces", "-p", "hello"], cwd=self.root, text=True)
        self.assertEqual(json.loads(output), {
            "cwd": str(self.root.resolve()), "args": ["--model", "Model with spaces", "-p", "hello"],
        })
        self.assertEqual((self.cli_dir / "bin" / "agy").read_bytes(), original)
        self.assertEqual(self.source.read_bytes(), original)

    def test_records_the_source_version_on_install_and_update(self):
        self.assertEqual(install_cli.SUPPORTED_CLI_VERSIONS, (
            "1.5.16", "1.5.25", "1.5.26", "1.5.27", "1.5.28", "1.5.29", "1.5.30", "1.5.31",
        ))
        self.assertEqual(install_cli.SUPPORTED_CLI_VERSION, "1.5.31")
        for version in install_cli.SUPPORTED_CLI_VERSIONS:
            with self.subTest(version=version):
                self.write_source(version)
                self.install()
                metadata = json.loads((self.cli_dir / "install.json").read_text())
                self.assertEqual(metadata["version"], version)

    def test_updates_managed_files_and_keeps_other_cli_data(self):
        self.install()
        session = self.cli_dir / "session"
        session.write_text("existing session", encoding="utf-8")
        self.launcher.write_text("console.log('updated launcher');\n", encoding="utf-8")
        self.install()
        self.assertEqual((self.cli_dir / "cli-launcher.cjs").read_text(), "console.log('updated launcher');\n")
        self.assertEqual(session.read_text(), "existing session")

    def test_waiting_update_rechecks_the_version_after_acquiring_the_process_lock(self):
        self.install()
        marker = self.cli_dir / "install.json"
        existing = json.loads(marker.read_text(encoding="utf-8"))
        env = {**os.environ, "AGY_LAB_CLI_UPDATE_FROM_VERSION": existing["labVersion"]}
        child = None
        try:
            with install_cli.lock_installation(self.cli_dir.resolve()):
                child = subprocess.Popen(
                    [sys.executable, SCRIPT, "--source", self.source, "--update-dir", self.cli_dir, "--node", self.node],
                    env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                )
                with self.assertRaises(subprocess.TimeoutExpired):
                    child.communicate(timeout=0.5)
                marker.write_text(json.dumps({**existing, "labVersion": "9.0.0"}), encoding="utf-8")
            _, error = child.communicate(timeout=5)
            self.assertNotEqual(child.returncode, 0)
            self.assertIn("版本发生变化", error)
            self.assertEqual(json.loads(marker.read_text(encoding="utf-8"))["labVersion"], "9.0.0")
        finally:
            if child is not None and child.poll() is None:
                child.kill()
                child.communicate(timeout=5)

    def test_portable_update_only_needs_write_access_to_the_lab_directory(self):
        self.cli_dir.mkdir(parents=True)
        old = {"product": install_cli.PRODUCT, "version": "1.5.16", "portable": True}
        (self.cli_dir / "install.json").write_text(json.dumps(old), encoding="utf-8")
        note = self.cli_dir / "notes.txt"
        note.write_text("keep", encoding="utf-8")
        self.cli_dir.parent.chmod(0o555)
        try:
            for version in ("1.5.16", install_cli.SUPPORTED_CLI_VERSION):
                self.write_source(version)
                install_cli.install(self.source, self.cli_dir, None, self.node, self.launcher, update=True)
                self.assertEqual(install_cli.check_cli(self.cli_dir / "bin" / "agy"), version)
            self.assertEqual(note.read_text(encoding="utf-8"), "keep")
            self.assertEqual(list(self.cli_dir.parent.iterdir()), [self.cli_dir])
        finally:
            self.cli_dir.parent.chmod(0o755)

    def test_existing_unmanaged_entry_and_unsupported_cli_are_preserved(self):
        self.bin_dir.mkdir(parents=True)
        entry = self.bin_dir / "agy-lab"
        entry.write_text("owned by somebody else", encoding="utf-8")
        with self.assertRaisesRegex(RuntimeError, "命令已存在"):
            self.install()
        self.assertEqual(entry.read_text(), "owned by somebody else")
        self.assertFalse(self.cli_dir.exists())
        entry.unlink()
        self.write_source("1.6.0")
        supported = " / ".join(install_cli.SUPPORTED_CLI_VERSIONS)
        with self.assertRaisesRegex(RuntimeError, f"目前支持 agy {re.escape(supported)}，"):
            self.install()
        self.assertFalse(self.cli_dir.exists())

    def test_cannot_install_the_lab_copy_as_its_own_source(self):
        self.install()
        with self.assertRaisesRegex(RuntimeError, "不能将 Lab 副本作为安装源"):
            install_cli.install(self.cli_dir / "bin" / "agy", self.cli_dir, self.bin_dir, self.node, self.launcher)

    def test_portable_output_runs_after_moving_and_contains_cli_dependencies(self):
        (self.root / "fixture.cjs").write_text("module.exports = 'portable';\n", encoding="utf-8")
        self.launcher.write_text(
            "console.log(JSON.stringify({value:require('./fixture.cjs'),args:process.argv.slice(2)}));\n",
            encoding="utf-8",
        )
        entry = install_cli.install(self.source, self.cli_dir, self.bin_dir, self.node, self.launcher, portable=True)
        self.assertFalse(self.bin_dir.exists())
        moved = self.root / "moved product"
        shutil.move(self.cli_dir, moved)
        result = subprocess.check_output([moved / entry.name, "--model", "test"], cwd=self.root, text=True)
        self.assertEqual(json.loads(result), {"value": "portable", "args": ["--model", "test"]})
        self.assertTrue((moved / "fixture.cjs").is_file())
        self.assertFalse((moved / "cli-service.cjs").exists())

    def test_portable_output_rejects_a_nonempty_directory(self):
        self.cli_dir.mkdir(parents=True)
        existing = self.cli_dir / "user-file"
        existing.write_text("keep", encoding="utf-8")
        with self.assertRaisesRegex(RuntimeError, "构建目录必须为空"):
            install_cli.install(self.source, self.cli_dir, self.bin_dir, self.node, self.launcher, portable=True)
        with self.assertRaisesRegex(RuntimeError, "无法覆盖未知目录"):
            self.install()
        with self.assertRaisesRegex(RuntimeError, "找不到已安装的 agy-lab"):
            install_cli.install(self.source, self.cli_dir, self.bin_dir, self.node, self.launcher, update=True)
        self.assertEqual(list(self.cli_dir.iterdir()), [existing])
        self.assertEqual(existing.read_text(), "keep")
        self.assertFalse(self.bin_dir.exists())

    def test_installs_over_the_staging_directory_of_a_killed_first_run(self):
        (self.cli_dir / ".agy-cli-install-left").mkdir(parents=True)
        self.assertTrue(self.install().is_file())

    def test_command_keeps_the_stable_path_of_a_package_managed_node(self):
        stable = self.root / "opt" / "node"
        stable.parent.mkdir()
        stable.symlink_to(self.node)
        self.assertEqual(install_cli.find_executable(stable, "node"), stable)

    def test_desktop_module_is_not_packaged(self):
        self.launcher.write_text("require('electron');\n", encoding="utf-8")
        with self.assertRaisesRegex(RuntimeError, "不支持的模块依赖：electron"):
            self.install()
        self.assertFalse(self.cli_dir.exists())


class PortableGoogleLoginTest(unittest.TestCase):
    def test_foreign_input_must_match_a_known_official_release(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "unknown-binary"
            source.write_bytes(b"\x7fELF" if os.name == "nt" else b"MZ")
            output = root / "product"
            with self.assertRaisesRegex(ValueError, "校验匹配的官方"):
                install_cli.install(source, output, root / "bin", Path(shutil.which("node")), portable=True)
            self.assertFalse(output.exists())

    def test_official_fixtures_build_platform_entries_with_google_mode(self):
        fixtures = install_cli.PROJECT_ROOT / "build/source"
        names = {
            "1.5.16": ("agy.exe", "agy"),
            "1.5.25": ("agy.exe", "agy"),
            "1.5.26": ("cli_windows_x64.exe", "antigravity"),
        }
        for version in install_cli.SUPPORTED_CLI_VERSIONS:
            names.setdefault(version, ("antigravity.exe", "antigravity"))
        sources = [
            (version, fixtures / f"agy-cli-{version}" / platform / binary, entry)
            for version, (windows, linux) in names.items()
            for platform, binary, entry in (
                ("windows_amd64", windows, "agy-lab.cmd"), ("linux_amd64", linux, "agy-lab"),
                ("windows_x64", windows, "agy-lab.cmd"), ("linux_x64", linux, "agy-lab"),
                ("windows_arm64", "antigravity.exe", "agy-lab.cmd"),
                ("linux_arm64", "antigravity", "agy-lab"),
                ("linux_arm64_musl", "antigravity", "agy-lab"),
            )
        ]
        available = [(version, source, entry) for version, source, entry in sources if source.is_file()]
        if not available:
            self.skipTest("official CLI fixtures not installed")
        node = Path(shutil.which("node"))
        for version, source, entry in available:
            with self.subTest(version=version, platform=source.parent.name), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                output = root / "portable"
                command = install_cli.install(source, output, root / "bin", node, portable=True)
                self.assertEqual(command.name, entry)
                installed_binary = "agy.exe" if entry.endswith(".cmd") else "agy"
                self.assertTrue((output / "bin" / installed_binary).is_file())
                metadata = json.loads((output / "install.json").read_text())
                self.assertEqual(metadata["version"], version)
                self.assertIs(metadata["googleLogin"], True)
                self.assertEqual(metadata["arch"], "arm64" if "arm64" in source.parent.name else "x64")
                env = {**os.environ, "AGY_LAB_CLI_HOME": str(root / "profile")}
                result = subprocess.run([node, output / "cli-launcher.cjs", "mode", "google"],
                                        env=env, capture_output=True, encoding="utf-8", check=True)
                self.assertIn("google", result.stdout)


class WindowsEntryTest(unittest.TestCase):
    def test_windows_entry_quotes_paths_and_keeps_batch_arguments(self):
        output = install_cli.entry_text(
            "C:/Program Files/node.exe", "C:/Users/AGY Lab/cli-launcher.cjs", True,
        )
        self.assertIn('"C:/Program Files/node.exe" "C:/Users/AGY Lab/cli-launcher.cjs" %*', output)
        self.assertTrue(output.startswith("@rem Antigravity Lab CLI\r\n"))

    def test_windows_entry_decodes_unicode_paths_before_restoring_console_code_page(self):
        output = install_cli.entry_text("C:/工具/node.exe", "C:/应用/cli-launcher.cjs", True)
        switch = output.index("chcp 65001")
        node = output.index('"AGY_LAB_NODE_PATH=C:/工具/node.exe"')
        launcher = output.index('"AGY_LAB_LAUNCHER_PATH=C:/应用/cli-launcher.cjs"')
        restore = output.index("chcp %AGY_LAB_SAVED_CP%")
        invoke = output.index('"%AGY_LAB_NODE_PATH%" "%AGY_LAB_LAUNCHER_PATH%" %*')
        self.assertEqual([switch, node, launcher, restore, invoke], sorted([switch, node, launcher, restore, invoke]))

    @unittest.skipUnless(os.name == "nt", "requires a Windows console")
    def test_windows_entry_runs_with_unicode_paths_on_a_non_utf8_console(self):
        with tempfile.TemporaryDirectory(prefix="agy-cli-cmd-") as directory:
            root = Path(directory)
            node = root / "自选 Node" / "node.exe"
            launcher = root / "应用 Lab" / "cli-launcher.cjs"
            for parent in (node.parent, launcher.parent):
                parent.mkdir()
            shutil.copyfile(shutil.which("node"), node)
            launcher.write_text("console.log(JSON.stringify(process.argv.slice(2)));\n", encoding="utf-8")
            (root / "agy-lab.cmd").write_bytes(install_cli.entry_text(node, launcher, True).encode("utf-8"))
            (root / "check.cmd").write_bytes(
                b'@echo off\r\nchcp 437 >nul || exit /b 99\r\n'
                b'call agy-lab.cmd --model "Model with spaces" -p "hello"\r\n'
                b'if errorlevel 1 exit /b %errorlevel%\r\nchcp\r\n'
            )
            result = subprocess.run(
                ["cmd.exe", "/d", "/c", "check.cmd"], cwd=root, capture_output=True, check=True,
                creationflags=subprocess.CREATE_NEW_CONSOLE, timeout=20,
            )
            forwarded, code_page = result.stdout.decode("ascii", errors="replace").splitlines()
            self.assertEqual(json.loads(forwarded), ["--model", "Model with spaces", "-p", "hello"])
            self.assertRegex(code_page, r"\b437\b")

    def test_portable_windows_entry_resolves_launcher_relative_to_itself(self):
        self.assertIn('node "%~dp0cli-launcher.cjs" %*', install_cli.portable_entry_text(True))


class CliInstallerArchiveTest(unittest.TestCase):
    def test_extracted_installer_uses_only_committed_cli_modules(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "lab").mkdir()
            (root / "scripts").mkdir()
            for source in SCRIPT.parent.glob("*.py"):
                shutil.copyfile(source, root / "scripts" / source.name)
            for name in ("INSTALL-CLI.txt", "LICENSE", "package.json"):
                shutil.copyfile(SCRIPT.parents[1] / name, root / name)
            launcher = root / "lab/cli-launcher.cjs"
            launcher.write_text("console.log(require('./model.cjs'));", encoding="utf-8")
            (root / "lab/model.cjs").write_text("module.exports = 'packaged';", encoding="utf-8")
            (root / "lab/desktop.cjs").write_text("require('electron');", encoding="utf-8")
            subprocess.run(["git", "init", "-q"], cwd=root, check=True)
            subprocess.run(["git", "add", "."], cwd=root, check=True)
            subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                            "commit", "--no-gpg-sign", "-qm", "fixture"], cwd=root, check=True)
            launcher.write_text("require('./uncommitted.cjs');", encoding="utf-8")

            output = root / "installer.zip"
            subprocess.run([sys.executable, root / "scripts/package_cli_installer.py", "--output", output],
                           check=True, capture_output=True)
            with zipfile.ZipFile(output) as archive:
                archive.extractall(root / "unpacked")
            package = root / "unpacked/Antigravity-Lab-CLI-Installer"
            self.assertFalse((package / "lab/desktop.cjs").exists())
            subprocess.run([sys.executable, package / "scripts/install_cli.py", "--help"],
                           check=True, capture_output=True)
            self.assertEqual(subprocess.check_output(["node", package / "lab/cli-launcher.cjs"], text=True).strip(),
                             "packaged")


if __name__ == "__main__":
    unittest.main()
