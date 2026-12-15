"""Patch the macOS x64 language server."""

import re
import struct
from pathlib import Path

from bundle_base import PROJECT_ROOT
from bundle_context import (
    WINDOWS_CAP_ORIGINAL,
    WINDOWS_CAP_SEQUENCE,
    WINDOWS_TARGET_FUNCTION,
    X64ContextCapPatch,
    patch_x64_cap,
)
from bundle_login import X64Layout, X64LeaPatch, X64LengthPatch, X64Pointer, patch_x64_layout


class MachOX64Image:
    BASE = 0x100000000

    def __init__(self, stream):
        self.stream = stream
        stream.seek(0)
        header = stream.read(32)
        if len(header) != 32 or header[:8] != bytes.fromhex("cffaedfe07000001"):
            raise ValueError("expected an x86-64 Mach-O language server")
        command_count, commands_size = struct.unpack_from("<II", header, 16)
        command_offset = 32
        commands_end = command_offset + commands_size
        self.filesz = None
        self.segments = []
        self.patch_segments = []
        self.text_section = None
        stream.seek(0, 2)
        file_size = stream.tell()
        for _ in range(command_count):
            stream.seek(command_offset)
            command_header = stream.read(8)
            if len(command_header) != 8:
                raise ValueError("truncated Mach-O load commands")
            command, size = struct.unpack("<II", command_header)
            if size < 8 or command_offset + size > commands_end:
                raise ValueError("invalid Mach-O load command size")
            if command == 0x19:
                stream.seek(command_offset)
                segment = stream.read(min(size, 72))
                if len(segment) < 72:
                    raise ValueError("truncated Mach-O segment command")
                name = segment[8:24].rstrip(b"\0")
                vmaddr, vmsize, fileoff, filesize = struct.unpack_from("<QQQQ", segment, 24)
                self.segments.append((vmaddr - self.BASE, fileoff, filesize))
                if name in (b"__TEXT", b"__DATA_CONST"):
                    if (vmaddr < self.BASE or filesize > vmsize or fileoff + filesize > file_size
                            or any(existing[0] == name for existing in self.patch_segments)):
                        raise ValueError("invalid Mach-O patch segment mapping")
                    self.patch_segments.append((name, vmaddr - self.BASE, fileoff, filesize))
                if name == b"__TEXT":
                    if vmaddr != self.BASE or fileoff != 0:
                        raise ValueError("expected Mach-O __TEXT to map file offset zero at 0x100000000")
                    self.filesz = filesize
                    self.text_section = self._find_text_section(stream, command_offset, size, segment)
            command_offset += size
        if self.filesz is None:
            raise ValueError("expected a Mach-O __TEXT segment")
        ranges = sorted((address, address + length) for _, address, _, length in self.patch_segments)
        if any(end > next_start for (_, end), (next_start, _) in zip(ranges, ranges[1:])):
            raise ValueError("overlapping Mach-O patch segment mappings")

    @staticmethod
    def _find_text_section(stream, command_offset, size, segment):
        section_count = struct.unpack_from("<I", segment, 64)[0]
        if 72 + 80 * section_count > size:
            raise ValueError("truncated Mach-O section table")
        stream.seek(command_offset + 72)
        for _ in range(section_count):
            section = stream.read(80)
            if section[:16].rstrip(b"\0") == b"__text":
                address, length = struct.unpack_from("<QQ", section, 32)
                return address - MachOX64Image.BASE, struct.unpack_from("<I", section, 48)[0], length
        return None

    def check_range(self, rva, size):
        if rva >= 0 and size >= 0:
            for _, address, offset, length in self.patch_segments:
                if address <= rva and rva + size <= address + length:
                    return offset + rva - address
        raise ValueError(f"Mach-O file range {rva:#x}+{size:#x} is outside supported file-backed segments")

    def read_rva(self, rva, size):
        self.stream.seek(self.check_range(rva, size))
        return self.stream.read(size)

    def write_rva(self, rva, data):
        self.stream.seek(self.check_range(rva, len(data)))
        self.stream.write(data)

    # Pointers hold absolute addresses at the fixed __TEXT base.
    def read_address(self, rva):
        return struct.unpack("<Q", self.read_rva(rva, 8))[0] - self.BASE

    def write_address(self, rva, target_rva):
        self.write_rva(rva, struct.pack("<Q", self.BASE + target_rva))

    def code_regions(self):
        if self.text_section is None:
            raise ValueError("expected a Mach-O __TEXT,__text section")
        address, offset, length = self.text_section
        self.stream.seek(offset)
        yield address, self.stream.read(length)

    def address_slots(self, target_rva):
        """Addresses of the aligned pointers in any segment that hold `target_rva`."""
        key = re.compile(re.escape(struct.pack("<Q", self.BASE + target_rva)))
        slots = []
        for address, offset, length in self.segments:
            self.stream.seek(offset)
            data = self.stream.read(length)
            slots += [address + match.start() for match in key.finditer(data) if (address + match.start()) % 8 == 0]
        return slots


# The cave is zero padding between __eh_frame and the end of __TEXT.
MACOS_X64_LAYOUTS = {
    "2.36.0": X64Layout(
        cave_rva=0x9DDEE00, account_rva=0x9DDEE00, fallback_rva=0x9DDEE0C, plugin_rva=0x9DDEE15,
        original_account_rva=0x3CC4A59, original_fallback_rva=0x3C650CC, original_plugin_rva=0x3D6D704,
        loads=(
            X64LeaPatch(0x2F33877, "488d15db11d900", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x0F9D126, "488d152c79d202", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x0F9E351, "488d150167d202", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x2ADA000, "488d15c5b01801", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x2B15EA6, "488d151ff21401", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x0F9C493, "488d0d6a12dd02", "plugin", "authstore.pluginKeychain.Get"),
            X64LeaPatch(0x0F9C4F8, "488d350512dd02", "plugin", "authstore.pluginKeychain.Set"),
            X64LeaPatch(0x0F9C553, "488d0daa11dd02", "plugin", "authstore.pluginKeychain.Delete"),
            X64LeaPatch(0x0F9CD79, "488d1d8409dd02", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0x0F9FA3E, "488d0dbfdcdc02", "plugin", "authstore.(*pluginKeychain).Delete"),
            X64LeaPatch(0x0F9FA9E, "488d0d5fdcdc02", "plugin", "authstore.(*pluginKeychain).Get"),
            X64LeaPatch(0x0F9FB09, "488d35f4dbdc02", "plugin", "authstore.(*pluginKeychain).Set"),
        ),
        length_loads=(
            X64LengthPatch(0x2AD9FF7, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x2B15E9D, "48c744245007000000", 5, "codeassistclient.NewFileTokenStorage"),
        ),
    ),
    "2.37.0": X64Layout(
        cave_rva=0x9E73EF0, account_rva=0x9E73EF0, fallback_rva=0x9E73EFC, plugin_rva=0x9E73F05,
        original_account_rva=0x3D00E46, original_fallback_rva=0x3CA1498, original_plugin_rva=0x3DA9C0D,
        loads=(
            X64LeaPatch(0x2F58677, "488d15c887da00", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x0F9E766, "488d15d926d602", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x0F9F991, "488d15ae14d602", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x2AF9E20, "488d1571761a01", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x2B36B86, "488d150ba91601", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x0F9DAD3, "488d0d33c1e002", "plugin", "authstore.pluginKeychain.Get"),
            X64LeaPatch(0x0F9DB38, "488d35cec0e002", "plugin", "authstore.pluginKeychain.Set"),
            X64LeaPatch(0x0F9DB93, "488d0d73c0e002", "plugin", "authstore.pluginKeychain.Delete"),
            X64LeaPatch(0x0F9E3B9, "488d1d4db8e002", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0x0FA107E, "488d0d888be002", "plugin", "authstore.(*pluginKeychain).Delete"),
            X64LeaPatch(0x0FA10DE, "488d0d288be002", "plugin", "authstore.(*pluginKeychain).Get"),
            X64LeaPatch(0x0FA1149, "488d35bd8ae002", "plugin", "authstore.(*pluginKeychain).Set"),
        ),
        length_loads=(
            X64LengthPatch(0x2AF9E17, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x2B36B7D, "48c744245007000000", 5, "codeassistclient.NewFileTokenStorage"),
        ),
    ),
    "2.38.0": X64Layout(
        cave_rva=0xA27EE00, account_rva=0xA27EE00, fallback_rva=0xA27EE0C, plugin_rva=0xA27EE15, byok_rva=0xA27EE29,
        original_account_rva=0x3E89EFC, original_fallback_rva=0x3E2A100, original_plugin_rva=0x3F338CA,
        original_byok_rva=0x3EFC598,
        loads=(
            X64LeaPatch(0x307CB8B, "488d0d6ad3e000", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x0FBB9C6, "488d152fe5ec02", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x0FBD111, "488d15e4cdec02", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x0FBBEC6, "488d152fe0ec02", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0x2BF8FC0, "488d1539112301", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x2C38866, "488d1593181f01", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x0FBB619, "488d1daa82f702", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x2BF8FB7, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x2C3885D, "48c744245007000000", 5, "codeassistclient.NewFileTokenStorage"),
        ),
        # Static service name headers in __TEXT,__rodata.
        pointers=(
            X64Pointer(0x48B7620, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x48B7630, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.39.0": X64Layout(
        cave_rva=0xA54E900,
        account_rva=0xA54E900,
        fallback_rva=0xA54E90C,
        plugin_rva=0xA54E915,
        byok_rva=0xA54E929,
        unified_rva=0xA54E93A,
        original_account_rva=0x3FBED8B,
        original_fallback_rva=0x3F5EF4B,
        original_plugin_rva=0x40692A3,
        original_byok_rva=0x40319E9,
        original_unified_rva=0x40699E9,
        loads=(
            X64LeaPatch(0x31584F9, "488d058b68e600", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x3158785, "488d05ff65e600", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x31587C9, "488d0dbb65e600", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x3158960, "488d158210f100", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0xFE67C6, "488d15be85fd02", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0xFE6CC6, "488d15be80fd02", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0xFE7F11, "488d15736efd02", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x1273B91, "488d15f3b1d402", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x2BBFE60, "488d15e4f03901", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x2BFEDCA, "488d157a013601", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x2C04C06, "488d153ea33501", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0xFE6419, "488d1d832e0803", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x2BBFE57, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x2BFEDC1, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x2C04BFD, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0x4A08090, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x4A080A0, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.40.0": X64Layout(
        cave_rva=0x8DC1300, account_rva=0x8DC1300, fallback_rva=0x8DC130C,
        plugin_rva=0x8DC1315, byok_rva=0x8DC1329, unified_rva=0x8DC133A,
        original_account_rva=0x42BC73A, original_fallback_rva=0x425C191,
        original_plugin_rva=0x4368B71, original_byok_rva=0x43307B6, original_unified_rva=0x4367EC0,
        loads=(
            X64LeaPatch(0x213C5CC, "488d0567011802", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x213C5F6, "488d053d011802", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x213C63A, "488d0df9001802", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x213C7D8, "488d15e1b62202", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0xE0A306, "488d152d244b03", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0xE0A806, "488d152d1f4b03", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0xE0BED1, "488d1562084b03", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x10D1731, "488d1502b01e03", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x20B0EE1, "488d15a9b21a02", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x20F976B, "488d151f2a1602", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x21010A7, "488d15e3b01502", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0xE09F59, "488d1d11ec5503", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x20B0ED8, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x20F9762, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x210109E, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0x8DD1D30, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x8DD1D40, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.41.1": X64Layout(
        cave_rva=0x920EF00, account_rva=0x920EF00, fallback_rva=0x920EF0C,
        plugin_rva=0x920EF15, byok_rva=0x920EF29, unified_rva=0x920EF3A,
        original_account_rva=0x44FB219, original_fallback_rva=0x449A819,
        original_plugin_rva=0x45A879E, original_byok_rva=0x456FB20, original_unified_rva=0x45A7A55,
        loads=(
            X64LeaPatch(0x21CEE2C, "488d05e6c33202", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x21CEE56, "488d05bcc33202", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x21CEE9A, "488d0d78c33202", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x21CF038, "488d15168a3d02", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0xE4A7E6, "488d152c0a6b03", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0xE4ACE6, "488d152c056b03", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0xE4C3B1, "488d1561ee6a03", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x111EE51, "488d15c1c33d03", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x2137DC1, "488d15512a3602", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x21847AB, "488d1567603102", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x218E6C7, "488d154bc13002", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0xE4A439, "488d1d5ee37503", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x2137DB8, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x21847A2, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x218E6BE, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0x921F030, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x921F040, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
}

MACOS_X64_CAP_PATCHES = {
    "2.36.0": X64ContextCapPatch(sequence_rva=0x179C87E, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x179C88D, original_hex=WINDOWS_CAP_ORIGINAL),
    "2.37.0": X64ContextCapPatch(sequence_rva=0x179DEFE, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x179DF0D, original_hex=WINDOWS_CAP_ORIGINAL),
    "2.38.0": X64ContextCapPatch(sequence_rva=0x17DDFFE, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x17DE00D, original_hex=WINDOWS_CAP_ORIGINAL),
    "2.39.0": X64ContextCapPatch(sequence_rva=0x1714F1E, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x1714F2D, original_hex=WINDOWS_CAP_ORIGINAL),
    "2.40.0": X64ContextCapPatch(sequence_rva=0x17AB6FE, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x17AB70D, original_hex=WINDOWS_CAP_ORIGINAL),
    "2.41.1": X64ContextCapPatch(sequence_rva=0x1819C3E, sequence_hex=WINDOWS_CAP_SEQUENCE, cap_rva=0x1819C4D, original_hex=WINDOWS_CAP_ORIGINAL),
}


def patch_macos_x64_server(binary_path, version):
    binary = Path(binary_path).resolve()
    dist = (PROJECT_ROOT / "dist").resolve()
    if not binary.is_relative_to(dist) or binary.name != "language_server":
        raise ValueError("the macOS x64 server patch only applies to a dist/ language server copy")
    if version not in MACOS_X64_LAYOUTS or version not in MACOS_X64_CAP_PATCHES:
        raise ValueError(f"unsupported language server version: {version!r}")
    with binary.open("r+b") as stream:
        image = MachOX64Image(stream)
        patch_x64_layout(image, MACOS_X64_LAYOUTS[version])
        patch_x64_cap(image, MACOS_X64_CAP_PATCHES[version], WINDOWS_TARGET_FUNCTION)
