"""Redirect the desktop Gemini client's environment overrides into Lab's namespace."""

import struct
from pathlib import Path

from bundle_binary import ElfArm64Image, ElfX64Image
from bundle_linux_server import LINUX_ARM64_LAYOUTS, LINUX_X64_LAYOUTS
from bundle_login import (
    IMAGE_BASE, MACOS_LAYOUTS, PE64Image, PE_MACHINE_ARM64, PE_MACHINE_X64, STORAGE_LITERALS,
    WINDOWS_ARM64_LAYOUTS, WINDOWS_X64_LAYOUTS, _adrp_add_target, _arm64_load_address, literal_block,
)
from bundle_macos_x64 import MACOS_X64_LAYOUTS


NATIVE_NAMES = (b"GEMINI_API_KEY", b"GOOGLE_GEMINI_BASE_URL")
LAB_NAMES = (b"AGY_LAB_GM_KEY", b"AGY_LAB_GEMINI_API_URL")
LAB_BLOCK = b"\0".join(LAB_NAMES) + b"\0"

STORAGE_LAYOUTS = {
    ("darwin", "arm64"): MACOS_LAYOUTS,
    ("darwin", "x64"): MACOS_X64_LAYOUTS,
    ("linux", "arm64"): LINUX_ARM64_LAYOUTS,
    ("linux", "x64"): LINUX_X64_LAYOUTS,
    ("win32", "arm64"): WINDOWS_ARM64_LAYOUTS,
    ("win32", "x64"): WINDOWS_X64_LAYOUTS,
}

# Each entry is the complete load of os.Getenv's string argument and its call,
# first in genaisdk.(*Client).effectiveAPIKey, then in resolvedBaseURL. Patching
# addresses only leaves the semantics of both functions' explicit-value guards
# and the string lengths intact.
ENV_LOADS = {
    ("darwin", "arm64", "2.38.0"): (
        (0x2ACC5E8, "206300f000f41791e10b7fb27bcd5897"),
        (0x2ACCE00, "e06700b0008c2691c10280d275cb5897"),
    ),
    ("darwin", "arm64", "2.39.0"): (
        (0x2B8EF88, "406500b000e41c91e10b7fb22fc65597"),
        (0x2B8F7A0, "e06900f000b40091c10280d229c45597"),
    ),
    ("darwin", "arm64", "2.40.0"): (
        (0x2F7D268, "2058009000703291e10b7fb25b1d4697"),
        (0x2F7DD50, "e05c00b000240791c10280d2a11a4697"),
    ),
    ("darwin", "arm64", "2.41.1"): (
        (0x31287D8, "805900d000bc2b91e10b7fb24f703f97"),
        (0x31292C0, "405e00f000ac0891c10280d2956d3f97"),
    ),
    ("darwin", "x64", "2.38.0"): (
        (0x30D0DCD, "488d050d3ce000bb0e000000e8e2e203fd"),
        (0x30D1713, "488d0521a6e900bb1600000090e89bd903fd"),
    ),
    ("darwin", "x64", "2.39.0"): (
        (0x31B6C6D, "488d050319e500bb0e000000e82293f5fc"),
        (0x31B75B3, "488d057b88ee00bb1600000090e8db89f5fc"),
    ),
    ("darwin", "x64", "2.40.0"): (
        (0x36DCE2D, "488d05709fc200bb0e000000e86270a3fc"),
        (0x36DDB13, "488d052029cc00bb1600000090e87b63a3fc"),
    ),
    ("darwin", "x64", "2.41.1"): (
        (0x38E5FAD, "488d057cfec500bb0e000000e882e082fc"),
        (0x38E6C93, "488d055e9ccf00bb1600000090e89bd382fc"),
    ),
    ("linux", "arm64", "2.39.0"): (
        (0x8784F68, "c04efeb000b41f91e10b7fb2835e5b97"),
        (0x8785780, "6053fed000bc0f91c10280d27d5c5b97"),
    ),
    ("linux", "arm64", "2.40.0"): (
        (0x8D6E068, "2034fef000ec0091e10b7fb23b9b4b97"),
        (0x8D6EB50, "e038fed000242291c10280d281984b97"),
    ),
    ("linux", "arm64", "2.41.1"): (
        (0x958EB78, "c014feb0006c2f91e10b7fb277e13f97"),
        (0x958F660, "a019fe9000f80891c10280d2bdde3f97"),
    ),
    ("linux", "x64", "2.38.0"): (
        (0x8C2968D, "488d05af2651fcbb0e000000e8824117fd"),
        (0x8C29FD3, "488d05f8845afcbb1600000090e83b3817fd"),
    ),
    ("linux", "x64", "2.39.0"): (
        (0x8E737CD, "488d0578a541fcbb0e000000e8e26d09fd"),
        (0x8E74113, "488d053f0a4bfcbb1600000090e89b6409fd"),
    ),
    ("linux", "x64", "2.40.0"): (
        (0x959AF2D, "488d05f0fdf8fbbb0e000000e882deb6fc"),
        (0x959BC13, "488d05027d02fcbb1600000090e89bd1b6fc"),
    ),
    ("linux", "x64", "2.41.1"): (
        (0x9E3874D, "488d056fc4b2fbbb0e000000e8a2bb80fc"),
        (0x9E39433, "488d057b90bcfbbb1600000090e8bbae80fc"),
    ),
    ("win32", "arm64", "2.39.0"): (
        (0x2EC0F18, "206900b000882091e10b7fb283734997"),
        (0x2EC1730, "e06d009000480c91c10280d27d714997"),
    ),
    ("win32", "arm64", "2.40.0"): (
        (0x32C7868, "205c00b000400891e10b7fb2e3653997"),
        (0x32C8350, "e06000b000a02291c10280d229633997"),
    ),
    ("win32", "arm64", "2.41.1"): (
        (0x3480E18, "a05d00b0006c3791e10b7fb2c7803297"),
        (0x3481900, "606200f000441a91c10280d20d7e3297"),
    ),
    ("win32", "x64", "2.38.0"): (
        (0x33C170D, "488d05f21cea00bb0e000000e8e2dad6fc"),
        (0x33C2053, "488d05fa97f300bb1600000090e89bd1d6fc"),
    ),
    ("win32", "x64", "2.39.0"): (
        (0x34AEB8D, "488d058f13ef00bb0e000000e80214c8fc"),
        (0x34AF4D3, "488d058894f800bb1600000090e8bb0ac8fc"),
    ),
    ("win32", "x64", "2.40.0"): (
        (0x39DDE8D, "488d05c77acc00bb0e000000e8c25675fc"),
        (0x39DEB73, "488d056715d600bb1600000090e8db4975fc"),
    ),
    ("win32", "x64", "2.41.1"): (
        (0x3BF6A0D, "488d054bfbcf00bb0e000000e8e2cc53fc"),
        (0x3BF76F3, "488d0541aad900bb1600000090e8fbbf53fc"),
    ),
}


class MachOTextImage:
    """Use __TEXT's checked mapping for load instructions and alignment padding."""

    def __init__(self, stream, arch):
        self.stream = stream
        header = stream.read(32)
        cpu = 0x0100000C if arch == "arm64" else 0x01000007
        if len(header) != 32 or struct.unpack_from("<II", header) != (0xFEEDFACF, cpu):
            raise ValueError("expected a Mach-O language server of the requested architecture")
        count, commands_size = struct.unpack_from("<II", header, 16)
        position = 32
        for _ in range(count):
            stream.seek(position)
            command_header = stream.read(8)
            if len(command_header) != 8:
                break
            command, size = struct.unpack("<II", command_header)
            if size < 8 or position + size > 32 + commands_size:
                raise ValueError("invalid Mach-O load command")
            if command == 0x19 and size >= 72:
                segment = stream.read(48)
                if len(segment) != 48:
                    raise ValueError("truncated Mach-O segment")
                name, addr, virtual_size, offset, file_size = struct.unpack("<16sQQQQ", segment)
                if name.rstrip(b"\0") == b"__TEXT":
                    if addr != IMAGE_BASE or offset != 0 or not 32 + commands_size <= file_size <= virtual_size:
                        raise ValueError("unexpected Mach-O __TEXT mapping")
                    self.file_size = file_size
                    return
            position += size
        raise ValueError("expected Mach-O __TEXT mapping")

    def _seek(self, rva, size):
        if not 0 <= rva < rva + size <= self.file_size:
            raise ValueError("Gemini environment patch is outside Mach-O __TEXT")
        self.stream.seek(rva)

    def read_rva(self, rva, size):
        self._seek(rva, size)
        return self.stream.read(size)

    def write_rva(self, rva, data):
        self._seek(rva, len(data))
        self.stream.write(data)


def _image(stream, platform, arch):
    if platform == "darwin":
        return MachOTextImage(stream, arch)
    if platform == "win32":
        machine = PE_MACHINE_ARM64 if arch == "arm64" else PE_MACHINE_X64
        return PE64Image(stream, expected_machine=machine)
    return (ElfArm64Image if arch == "arm64" else ElfX64Image)(stream)


def _mapped_windows_padding(image, start, end):
    if start < image.size_of_headers:
        section_table_end = image.section_table_offset + image.section_count * 40
        image.stream.seek(0, 2)
        if not section_table_end <= start < end <= min(image.size_of_headers, image.stream.tell()):
            raise ValueError("Gemini environment literals cross a PE header boundary")
        return
    if not image.has_file_backed_range(image.readonly_sections, start, end):
        raise ValueError("Gemini environment literals are outside file-backed read-only sections")
    image.ensure_section_mapped(start, end - start)


def _address_patch(image, arch, instruction, expected, old_name, new_address):
    if image.read_rva(instruction, len(expected)) != expected:
        raise ValueError(f"unexpected Gemini environment lookup at {instruction:#x}")
    if arch == "arm64":
        adrp, add = struct.unpack_from("<II", expected)
        old_address = _adrp_add_target(instruction, adrp, add)
        replacement = _arm64_load_address(instruction, new_address, 0)
        if _arm64_load_address(instruction, old_address, 0) != expected[:8]:
            raise ValueError("unexpected ARM64 Gemini environment address load")
    else:
        if expected[:3] != b"\x48\x8d\x05":
            raise ValueError("unexpected x86-64 Gemini environment address load")
        old_address = instruction + 7 + struct.unpack_from("<i", expected, 3)[0]
        replacement = expected[:3] + struct.pack("<i", new_address - (instruction + 7))
    if image.read_rva(old_address, len(old_name)) != old_name:
        raise ValueError("unexpected native Gemini environment name")
    return instruction, replacement


def patch_gemini_env(binary_path, platform, arch, version):
    """Patch the verified desktop copy after its login storage names were isolated."""
    loads = ENV_LOADS.get((platform, arch, version))
    if not loads:
        raise ValueError(f"unsupported Gemini environment layout: {platform} {arch} {version}")
    storage = STORAGE_LAYOUTS[platform, arch][version]
    cave = storage.cave_offset if platform == "darwin" and arch == "arm64" else storage.cave_rva
    active_names = {entry.literal for entry in storage.loads} | {entry.literal for entry in storage.pointers}
    prefix, _ = literal_block(STORAGE_LITERALS, active_names)
    if tuple(map(len, NATIVE_NAMES)) != tuple(map(len, LAB_NAMES)):
        raise ValueError("Gemini environment names must preserve the native lengths")
    start = cave + len(prefix)
    with Path(binary_path).open("r+b") as stream:
        image = _image(stream, platform, arch)
        if image.read_rva(cave, len(prefix)) != prefix:
            raise ValueError("expected the Lab login storage block before Gemini environment names")
        end = start + len(LAB_BLOCK)
        empty = b"\xcc" if platform == "linux" and arch == "x64" else b"\0"
        if image.read_rva(start, len(LAB_BLOCK)) != empty * len(LAB_BLOCK):
            raise ValueError("Gemini environment literal padding is occupied")
        edits = []
        target = start
        for (instruction, anchor), old_name, new_name in zip(loads, NATIVE_NAMES, LAB_NAMES):
            edits.append(_address_patch(image, arch, instruction, bytes.fromhex(anchor), old_name, target))
            target += len(new_name) + 1
        if platform == "win32":
            _mapped_windows_padding(image, start, end)
        image.write_rva(start, LAB_BLOCK)
        for instruction, replacement in edits:
            image.write_rva(instruction, replacement)
