import io
import struct
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from bundle_login import STORAGE_LITERALS, _x64_originals, literal_block, patch_x64_layout  # noqa: E402
from bundle_macos_x64 import MACOS_X64_CAP_PATCHES, MACOS_X64_LAYOUTS, MachOX64Image  # noqa: E402
from platform_macos import macho_arch  # noqa: E402
from test_bundle_wsl import FlatImage, populated_flat  # noqa: E402


def make_macho(vmaddr=0x100000000, fileoff=0, filesz=0x80):
    data = bytearray(0x100)
    data[:8] = bytes.fromhex("cffaedfe07000001")
    struct.pack_into("<II", data, 16, 1, 72)
    struct.pack_into("<II", data, 32, 0x19, 72)
    data[40:46] = b"__TEXT"
    struct.pack_into("<Q", data, 56, vmaddr)
    struct.pack_into("<Q", data, 64, filesz)
    struct.pack_into("<QQ", data, 72, fileoff, filesz)
    return data


def make_segmented_macho():
    data = bytearray(0x500)
    data[:8] = bytes.fromhex("cffaedfe07000001")
    segments = (
        (b"__TEXT", 0, 0x300, 0, 0x300),
        (b"__DATA_CONST", 0x1000, 0x100, 0x300, 0x100),
        (b"__DATA", 0x2000, 0x80, 0x400, 0x80),
        (b"__LINKEDIT", 0x3000, 0x80, 0x480, 0x80),
    )
    struct.pack_into("<II", data, 16, len(segments), len(segments) * 72)
    for index, (name, rva, vmsize, offset, size) in enumerate(segments):
        struct.pack_into("<II16sQQQQ", data, 32 + index * 72, 0x19, 72, name,
                         MachOX64Image.BASE + rva, vmsize, offset, size)
    return data


class MacOSX64LayoutTest(unittest.TestCase):
    def test_instruction_templates_target_native_literals(self):
        for layout in MACOS_X64_LAYOUTS.values():
            targets = _x64_originals(layout)
            for patch in layout.loads:
                with self.subTest(rva=hex(patch.rva), function=patch.function):
                    expected = bytes.fromhex(patch.expected_hex)
                    self.assertEqual(len(expected), 7)
                    displacement = struct.unpack_from("<i", expected, 3)[0]
                    self.assertEqual(patch.rva + 7 + displacement, targets[patch.literal])
            for patch in layout.length_loads:
                immediate = struct.unpack_from("<I", bytes.fromhex(patch.expected_hex), patch.immediate_offset)[0]
                self.assertEqual(immediate, 7)

    def test_supported_version_key_sets_match(self):
        self.assertEqual(set(MACOS_X64_LAYOUTS), set(MACOS_X64_CAP_PATCHES))

    def test_zero_filled_cave_is_accepted(self):
        data, layout = populated_flat(0)
        patch_x64_layout(FlatImage(data), layout)
        names = literal_block(STORAGE_LITERALS, set())[0]
        self.assertEqual(data[layout.cave_rva:layout.cave_rva + len(names)], names)


class MachOX64ImageTest(unittest.TestCase):
    def test_text_segment_and_range_checks(self):
        image = MachOX64Image(io.BytesIO(make_macho()))
        self.assertEqual(image.filesz, 0x80)
        self.assertEqual(image.read_rva(0, 8), bytes.fromhex("cffaedfe07000001"))
        image.write_rva(0x7C, b"test")
        self.assertEqual(image.read_rva(0x7C, 4), b"test")
        for rva, size in ((-1, 1), (0x70, 0x20), (0, -1)):
            with self.subTest(rva=rva, size=size), self.assertRaises(ValueError):
                image.read_rva(rva, size)
        with self.assertRaises(ValueError):
            image.write_rva(0x7F, b"no")

    def test_data_const_uses_its_file_mapping_and_rejects_other_segments(self):
        stream = io.BytesIO(make_segmented_macho())
        image = MachOX64Image(stream)
        image.write_rva(0x1010, b"test")
        self.assertEqual(image.read_rva(0x1010, 4), b"test")
        self.assertEqual(stream.getvalue()[0x310:0x314], b"test")
        for rva, size in ((0x2FE, 4), (0x10FE, 4), (0x2000, 4), (0x3000, 4)):
            with self.subTest(rva=rva), self.assertRaises(ValueError):
                image.read_rva(rva, size)

    def test_rejects_invalid_or_overlapping_patch_segments(self):
        for field_offset, value in ((32 + 72 + 24, MachOX64Image.BASE + 0x200),
                                    (32 + 72 + 32, 0x80),
                                    (32 + 72 + 40, 0x4F0)):
            data = make_segmented_macho()
            struct.pack_into("<Q", data, field_offset, value)
            with self.subTest(field_offset=field_offset), self.assertRaises(ValueError):
                MachOX64Image(io.BytesIO(data))

    def test_rejects_other_arch_and_unexpected_text_mapping(self):
        arm64 = make_macho()
        arm64[:8] = bytes.fromhex("cffaedfe0c000001")
        for data in (arm64, make_macho(fileoff=1), make_macho(vmaddr=0)):
            with self.subTest(header=data[:8]), self.assertRaises(ValueError):
                MachOX64Image(io.BytesIO(data))

    def test_rejects_truncated_load_commands(self):
        with self.assertRaises(ValueError):
            MachOX64Image(io.BytesIO(make_macho()[:60]))


class MacOSArchitectureTest(unittest.TestCase):
    def test_macho_arch(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "binary"
            for header, expected in (
                ("cffaedfe0c000001", "arm64"),
                ("cffaedfe07000001", "x64"),
            ):
                with self.subTest(expected=expected):
                    path.write_bytes(bytes.fromhex(header))
                    self.assertEqual(macho_arch(path), expected)
            path.write_bytes(b"not Mach-O")
            with self.assertRaises(RuntimeError):
                macho_arch(path)


if __name__ == "__main__":
    unittest.main()
