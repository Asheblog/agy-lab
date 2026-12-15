import struct
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from bundle_context import MACOS_CAP_OFFSETS  # noqa: E402
from bundle_login import (  # noqa: E402
    IMAGE_BASE, MACOS_LAYOUTS, NATIVE_NAMES, _macos_native_offsets, literal_block, patch_macos_layout,
)
from bundle_cli import CLI_STORAGE_LITERALS, MACOS_CLI_CAP_OFFSETS, MACOS_CLI_LAYOUTS  # noqa: E402
from install_cli import SUPPORTED_CLI_VERSIONS  # noqa: E402


def adrp_add_target(pc, adrp, add):
    immediate = (((adrp >> 5) & 0x7FFFF) << 2) | ((adrp >> 29) & 3)
    if immediate & (1 << 20):
        immediate -= 1 << 21
    page = (pc >> 12) + immediate
    return (page << 12) + ((add >> 10) & 0xFFF)


def write_fixture(stream, layout):
    """Write a sparse stand-in holding only the bytes the patch checks."""
    stream.write(bytes.fromhex("cffaedfe0c000001"))
    if layout == MACOS_LAYOUTS["2.41.1"]:
        stream.seek(0x8877CCC)
        stream.write(struct.pack("<7I", 1, 28, 57, 256, 1, 260, 9))
        stream.seek(0x8877CCC + 260 + 7 * 12)
        stream.write(struct.pack("<6I", 62300124, 44800, 15608, 62372400, 0, 16128))
        stream.seek(0x8882BCC)
        stream.write(struct.pack("<I4H", 3, 12, 176, 716, 0))
    natives = _macos_native_offsets(layout)
    for name, offset in natives.items():
        stream.seek(offset)
        stream.write(NATIVE_NAMES[name])
    for load in layout.loads:
        stream.seek(load.offset)
        stream.write(bytes.fromhex(load.expected_hex))
    for pointer in layout.pointers:
        stream.seek(pointer.offset)
        stream.write(struct.pack("<QQ", IMAGE_BASE + natives[pointer.literal], len(NATIVE_NAMES[pointer.literal])))
    stream.seek(layout.cave_offset + 96)
    stream.write(b"\0")


class MacLayoutTest(unittest.TestCase):
    def test_instruction_templates_target_native_literals(self):
        layouts = set(MACOS_LAYOUTS.values()) | set(MACOS_CLI_LAYOUTS.values())
        for layout in layouts:
            native_offsets = _macos_native_offsets(layout)
            for load in layout.loads:
                with self.subTest(offset=hex(load.offset), literal=load.literal):
                    word0, word1, word2 = struct.unpack("<III", bytes.fromhex(load.expected_hex))
                    self.assertEqual(
                        word0 & 0x9F00001F,
                        0x90000000 | load.register,
                    )
                    self.assertEqual(
                        word1 & 0xFFC003FF,
                        0x91000000 | (load.register << 5) | load.register,
                    )
                    pc = IMAGE_BASE + load.offset
                    self.assertEqual(
                        adrp_add_target(pc, word0, word1),
                        IMAGE_BASE + native_offsets[load.literal],
                    )
                    if load.literal == "fallback":
                        self.assertEqual(word2, 0xB2400BE0 | load.length_register)

    def test_every_version_redirects_all_plugin_name_loads(self):
        for layout in set(MACOS_LAYOUTS.values()) | set(MACOS_CLI_LAYOUTS.values()):
            if layout.pointers:
                continue
            self.assertEqual(sum(load.literal == "plugin" for load in layout.loads), 7)

    def test_static_service_and_unified_account_names_point_to_lab_names(self):
        names = {"plugin": b"agy-lab-001.plugins", "byok": b"agy-lab-001.byok"}
        for version, unified_count in (("2.38.0", 0), ("2.39.0", 1), ("2.41.1", 1)):
            layout = MACOS_LAYOUTS[version]
            with self.subTest(version=version), tempfile.TemporaryFile() as stream:
                self.assertEqual({pointer.literal for pointer in layout.pointers}, set(names))
                unified_loads = [load for load in layout.loads if load.literal == "unified"]
                self.assertEqual(len(unified_loads), unified_count)
                write_fixture(stream, layout)
                patch_macos_layout(stream, layout)
                for pointer in layout.pointers:
                    stream.seek(pointer.offset)
                    address, length = struct.unpack("<QQ", stream.read(16))
                    stream.seek(address - IMAGE_BASE)
                    self.assertEqual(stream.read(length + 1), names[pointer.literal] + b"\0")
                for load in unified_loads:
                    stream.seek(load.offset)
                    adrp, add = struct.unpack("<II", stream.read(8))
                    stream.seek(adrp_add_target(IMAGE_BASE + load.offset, adrp, add) - IMAGE_BASE)
                    self.assertEqual(stream.read(20), b"agy-lab-001-unified\0")

    def test_rejects_changed_unwind_metadata_before_writing_2411_padding(self):
        layout = MACOS_LAYOUTS["2.41.1"]
        for offset in (0x8877CCC, 0x8877CCC + 260 + 8 * 12, 0x8882BCC + 6):
            with self.subTest(offset=hex(offset)), tempfile.TemporaryFile() as stream:
                write_fixture(stream, layout)
                stream.seek(offset)
                stream.write(b"\xff")
                with self.assertRaisesRegex(ValueError, "unwind"):
                    patch_macos_layout(stream, layout)
                stream.seek(layout.cave_offset)
                self.assertEqual(stream.read(64), bytes(64))

    def test_refuses_a_binary_with_an_unlisted_service_name_header(self):
        layout = MACOS_LAYOUTS["2.38.0"]
        incomplete = replace(layout, pointers=layout.pointers[:-1])
        with tempfile.TemporaryFile() as stream:
            write_fixture(stream, layout)
            with self.assertRaisesRegex(ValueError, hex(layout.pointers[-1].offset)):
                patch_macos_layout(stream, incomplete)

    def test_refuses_a_binary_with_an_unlisted_plugin_name_load(self):
        layout = MACOS_LAYOUTS["2.36.0"]
        incomplete = replace(layout, loads=layout.loads[:-1])
        with tempfile.TemporaryFile() as stream:
            write_fixture(stream, layout)
            with self.assertRaisesRegex(ValueError, hex(layout.loads[-1].offset)):
                patch_macos_layout(stream, incomplete)
            stream.seek(layout.cave_offset)
            self.assertEqual(stream.read(48), bytes(48))
            patch_macos_layout(stream, layout)

    def test_context_cap_versions_match_login_versions(self):
        self.assertEqual(set(MACOS_CAP_OFFSETS), set(MACOS_LAYOUTS))
        self.assertEqual(set(MACOS_CLI_LAYOUTS), set(SUPPORTED_CLI_VERSIONS))
        self.assertEqual(set(MACOS_CLI_CAP_OFFSETS), set(MACOS_CLI_LAYOUTS))

    def test_cli_layout_redirects_every_load_to_its_own_names(self):
        names = {
            "account": b"agy-lab-cli", "fallback": b".agy-cli", "plugin": b"agy-lab-cli.plugins",
            "byok": b"agy-lab-cli.byok", "unified": b"agy-lab-cli-unified",
        }
        for version, layout in MACOS_CLI_LAYOUTS.items():
            block = literal_block(CLI_STORAGE_LITERALS, set())[0] if version == "1.5.16" else CLI_STORAGE_LITERALS
            with self.subTest(version=version), tempfile.TemporaryFile() as stream:
                write_fixture(stream, layout)
                patch_macos_layout(stream, layout, CLI_STORAGE_LITERALS)
                stream.seek(layout.cave_offset)
                self.assertEqual(stream.read(len(block) + 1), block + b"\0")
                for load in layout.loads:
                    stream.seek(load.offset)
                    word0, word1, word2 = struct.unpack("<III", stream.read(12))
                    target = adrp_add_target(IMAGE_BASE + load.offset, word0, word1) - IMAGE_BASE
                    stream.seek(target)
                    self.assertEqual(stream.read(len(names[load.literal]) + 1), names[load.literal] + b"\0")
                    if load.length_register is not None:
                        self.assertEqual(word2, 0xD2800100 | load.length_register)
                for pointer in layout.pointers:
                    stream.seek(pointer.offset)
                    address, length = struct.unpack("<QQ", stream.read(16))
                    stream.seek(address - IMAGE_BASE)
                    self.assertEqual(stream.read(length + 1), names[pointer.literal] + b"\0")
                with self.assertRaisesRegex(ValueError, "not empty"):
                    patch_macos_layout(stream, layout, CLI_STORAGE_LITERALS)

    def test_refuses_an_unlisted_unified_cli_load(self):
        for version, layout in MACOS_CLI_LAYOUTS.items():
            if version == "1.5.16":
                continue
            unified_loads = [load for load in layout.loads if load.literal == "unified"]
            self.assertTrue(unified_loads)
            self.assertEqual({pointer.literal for pointer in layout.pointers}, {"plugin", "byok"})
            self.assertEqual(sum(load.length_register is not None for load in layout.loads), 3)
            for unified in unified_loads:
                with self.subTest(version=version, offset=hex(unified.offset)), tempfile.TemporaryFile() as stream:
                    incomplete = replace(layout, loads=tuple(load for load in layout.loads if load != unified))
                    write_fixture(stream, layout)
                    with self.assertRaisesRegex(ValueError, f"unified storage name.*{unified.offset:#x}"):
                        patch_macos_layout(stream, incomplete, CLI_STORAGE_LITERALS)


if __name__ == "__main__":
    unittest.main()
