import io
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import bundle_gemini_env as gemini
from bundle_login import PE64Image, STORAGE_LITERALS, _arm64_load_address, literal_block
from test_bundle_login_macos import adrp_add_target
from test_bundle_login_windows import make_pe
from test_bundle_wsl import make_elf


def call_target(rva, code, arch):
    if arch == "arm64":
        call = struct.unpack_from("<I", code, 12)[0]
        if call >> 26 != 0b100101:
            raise AssertionError("expected a direct ARM64 call")
        return rva + 12 + (call & 0x1FFFFFF) * 4 - (call & 0x2000000) * 4
    if code[-5] != 0xE8:
        raise AssertionError("expected a direct x86-64 call")
    return rva + len(code) + struct.unpack_from("<i", code, len(code) - 4)[0]


def fixture(arch, last_literal="unified"):
    key = ("linux", arch, "2.39.0")
    data = make_elf(filesz=0x300)
    data.extend(bytes(0x300 - len(data)))
    if arch == "arm64":
        struct.pack_into("<H", data, 18, 183)
    entry = SimpleNamespace(literal=last_literal)
    layout = SimpleNamespace(cave_rva=0x200, loads=(entry,) if last_literal == "unified" else (),
                             pointers=(entry,) if last_literal == "byok" else ())
    prefix = literal_block(STORAGE_LITERALS, {last_literal})[0]
    start = layout.cave_rva + len(prefix)
    data[layout.cave_rva:start] = prefix
    stop = start + len(gemini.LAB_BLOCK)
    if arch == "x64":
        data[start:stop] = b"\xcc" * len(gemini.LAB_BLOCK)
    loads = []
    for rva, old_ptr, name in zip((0x120, 0x140), (0x90, 0xC0), gemini.NATIVE_NAMES):
        data[old_ptr:old_ptr + len(name)] = name
        if arch == "arm64":
            code = _arm64_load_address(rva, old_ptr, 0) + struct.pack("<II", 0xD2800001 | len(name) << 5, 0x94000020)
        else:
            code = b"\x48\x8d\x05" + struct.pack("<i", old_ptr - (rva + 7))
            code += b"\xbb" + struct.pack("<I", len(name)) + b"\xe8\x80\0\0\0"
        loads.append((rva, code.hex()))
        data[rva:rva + len(code)] = code
    return data, key, layout, tuple(loads)


class GeminiEnvironmentPatchTest(unittest.TestCase):
    def test_registered_templates_preserve_lengths_and_share_getenv_callee(self):
        supported = {
            (*target, version) for target, versions in gemini.STORAGE_LAYOUTS.items()
            for version in versions if tuple(map(int, version.split("."))) >= (2, 38, 0)
        }
        self.assertEqual(set(gemini.ENV_LOADS), supported)
        self.assertEqual(tuple(map(len, gemini.LAB_NAMES)), tuple(map(len, gemini.NATIVE_NAMES)))
        for key, loads in gemini.ENV_LOADS.items():
            arch = key[1]
            targets = []
            with self.subTest(key=key):
                for (rva, encoded), name in zip(loads, gemini.NATIVE_NAMES):
                    code = bytes.fromhex(encoded)
                    targets.append(call_target(rva, code, arch))
                    if arch == "arm64":
                        length = struct.unpack_from("<I", code, 8)[0]
                        self.assertIn(length, {14: {0xB27F0BE1, 0xD28001C1}, 22: {0xD28002C1}}[len(name)])
                    else:
                        self.assertEqual(code[7:12], b"\xbb" + struct.pack("<I", len(name)))
                self.assertEqual(targets[0], targets[1])

    def test_writes_only_two_addresses_and_the_names_after_login_storage(self):
        for arch in ("x64", "arm64"):
            data, key, layout, loads = fixture(arch)
            with self.subTest(arch=arch), tempfile.TemporaryDirectory() as directory:
                binary = Path(directory) / "language_server"
                binary.write_bytes(data)
                with patch.dict(gemini.ENV_LOADS, {key: loads}), patch.dict(
                    gemini.STORAGE_LAYOUTS, {key[:2]: {key[2]: layout}},
                ):
                    gemini.patch_gemini_env(binary, *key)
                patched = binary.read_bytes()
                start = layout.cave_rva + len(STORAGE_LITERALS)
                self.assertEqual(patched[start:start + len(gemini.LAB_BLOCK)], gemini.LAB_BLOCK)
                data[start:start + len(gemini.LAB_BLOCK)] = gemini.LAB_BLOCK
                for (rva, encoded), name in zip(loads, gemini.LAB_NAMES):
                    code = patched[rva:rva + len(bytes.fromhex(encoded))]
                    if arch == "arm64":
                        n = 8
                        address = adrp_add_target(rva, *struct.unpack_from("<II", code))
                    else:
                        n = 7
                        address = rva + 7 + struct.unpack_from("<i", code, 3)[0]
                    self.assertEqual(address, start)
                    data[rva:rva + n] = code[:n]
                    start += len(name) + 1
                self.assertEqual(patched, data)

    def test_environment_prefix_follows_storage_layout_not_version(self):
        for last_literal in ("byok", "unified"):
            data, key, layout, loads = fixture("x64", last_literal)
            start = layout.cave_rva + len(literal_block(STORAGE_LITERALS, {last_literal})[0])
            with self.subTest(last_literal=last_literal), tempfile.TemporaryDirectory() as directory:
                binary = Path(directory) / "language_server"
                binary.write_bytes(data)
                with patch.dict(gemini.ENV_LOADS, {key: loads}), patch.dict(
                    gemini.STORAGE_LAYOUTS, {key[:2]: {key[2]: layout}},
                ):
                    gemini.patch_gemini_env(binary, *key)
                self.assertEqual(binary.read_bytes()[start:start + len(gemini.LAB_BLOCK)], gemini.LAB_BLOCK)

    def test_refuses_unpatched_or_altered_binaries_before_writing(self):
        data, key, layout, loads = fixture("x64")
        for position, message in (
            (layout.cave_rva, "login storage block"),
            (layout.cave_rva + len(STORAGE_LITERALS), "padding is occupied"),
            (0x140 + 8, "unexpected Gemini environment lookup"),
            (0xC0, "unexpected native Gemini environment name"),
        ):
            with self.subTest(position=position), tempfile.TemporaryDirectory() as directory:
                binary = Path(directory) / "language_server"
                changed = data.copy()
                changed[position] ^= 1
                binary.write_bytes(changed)
                with patch.dict(gemini.ENV_LOADS, {key: loads}), patch.dict(
                    gemini.STORAGE_LAYOUTS, {key[:2]: {key[2]: layout}},
                ), self.assertRaisesRegex(ValueError, message):
                    gemini.patch_gemini_env(binary, *key)
                self.assertEqual(binary.read_bytes(), changed)

        with self.assertRaisesRegex(ValueError, "unsupported Gemini environment layout"):
            gemini.patch_gemini_env("unopened-language-server", "win32", "arm64", "2.38.0")

    def test_windows_literals_are_mapped_without_crossing_sections(self):
        image_data = make_pe()
        # Keep header padding and place the synthetic environment names in .rdata's file-backed tail.
        struct.pack_into("<I", image_data, 0x188 + 40 + 8, 0x100)
        image = PE64Image(io.BytesIO(image_data))
        gemini._mapped_windows_padding(image, 0x3100, 0x3140)
        self.assertEqual(image.sections[1][2], 0x140)
        for start, end in ((0x1D0, 0x220), (0x1A0, 0x1FC), (0x31F0, 0x3220), (0x1100, 0x1140)):
            with self.subTest(start=start), self.assertRaises(ValueError):
                gemini._mapped_windows_padding(image, start, end)

    def test_windows_literals_allow_only_file_backed_readonly_data(self):
        section = 0x188 + 40
        for name, characteristics, accepted in (
            (b".eh_fram", 0x40000040, True),
            (b".rdata", 0xC0000040, False),
            (b".rdata", 0x42000040, False),
            (b".text", 0x60000020, False),
            (b".pdata", 0x40000040, False),
        ):
            with self.subTest(name=name, characteristics=characteristics):
                data = make_pe()
                data[section:section + 8] = name.ljust(8, b"\0")
                struct.pack_into("<I", data, section + 8, 0x100)
                struct.pack_into("<I", data, section + 36, characteristics)
                stream = io.BytesIO(data)
                image = PE64Image(stream)
                if accepted:
                    gemini._mapped_windows_padding(image, 0x3100, 0x3140)
                    self.assertEqual(image.readonly_sections[0][2], 0x140)
                else:
                    with self.assertRaises(ValueError):
                        gemini._mapped_windows_padding(image, 0x3100, 0x3140)
                    self.assertEqual(stream.getvalue(), data)
        data = make_pe()[:0x510]
        image = PE64Image(io.BytesIO(data))
        with self.assertRaises(ValueError):
            gemini._mapped_windows_padding(image, 0x3100, 0x3140)

    def test_macho_cave_reads_must_stay_inside_the_text_mapping(self):
        data = bytearray(0x400)
        struct.pack_into("<IIIIII", data, 0, 0xFEEDFACF, 0x0100000C, 0, 0, 1, 72)
        struct.pack_into("<II16sQQQQ", data, 32, 0x19, 72, b"__TEXT", 0x100000000, 0x300, 0, 0x300)
        image = gemini.MachOTextImage(io.BytesIO(data), "arm64")
        self.assertEqual(image.read_rva(0x2FA, 6), bytes(6))
        with self.assertRaisesRegex(ValueError, "outside Mach-O"):
            image.read_rva(0x2FA, 7)
        with self.assertRaisesRegex(ValueError, "requested architecture"):
            gemini.MachOTextImage(io.BytesIO(data), "x64")
