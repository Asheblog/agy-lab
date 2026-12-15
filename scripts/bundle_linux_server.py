"""Patch Linux language servers for desktop, WSL and SSH hosts."""

import json
import shutil
from pathlib import Path

from bundle_base import PROJECT_ROOT
from bundle_binary import ElfArm64Image, ElfX64Image, elf_arch, sha256_file
from bundle_context import (
    WINDOWS_CAP_ORIGINAL,
    WINDOWS_CAP_SEQUENCE,
    WINDOWS_TARGET_FUNCTION,
    X64ContextCapPatch,
    patch_arm64_cap,
    patch_x64_cap,
)
from bundle_login import (
    Arm64Layout, Arm64Load, Arm64Pointer, X64Layout, X64LeaPatch, X64LengthPatch, X64Pointer,
    patch_arm64_layout, patch_x64_layout,
)
from renderer_patch import patch_renderer


LINUX_SERVER_NAME = "language_server"
BUNDLED_SERVER_NAME = "language_server-linux-x64"
BUNDLED_SERVER_ARM64_NAME = "language_server-linux-arm64"
BUNDLED_SERVER_NAMES = {"x64": BUNDLED_SERVER_NAME, "arm64": BUNDLED_SERVER_ARM64_NAME}
_LINUX_SERVER_HASHES = json.loads((PROJECT_ROOT / "lab" / "linux-server-hashes.json").read_text(encoding="utf-8"))
LINUX_X64_SERVER_SHA256 = _LINUX_SERVER_HASHES["x64"]
LINUX_ARM64_SERVER_SHA256 = _LINUX_SERVER_HASHES["arm64"]


def linux_server_sha256(arch):
    if arch == "x64":
        return LINUX_X64_SERVER_SHA256
    if arch == "arm64":
        return LINUX_ARM64_SERVER_SHA256
    raise ValueError(f"unsupported Linux server architecture: {arch!r}")


# Each cave sits in linker trap padding before a .text page boundary.
# Since 2.38.0, service-name headers use R_X86_64_RELATIVE relocations (see ElfX64Image).
LINUX_X64_LAYOUTS = {
    "2.36.0": X64Layout(
        cave_rva=0x910CD00,
        account_rva=0x910CD00,
        fallback_rva=0x910CD0C,
        plugin_rva=0x910CD15,
        original_account_rva=0x4EFAAD4,
        original_fallback_rva=0x4E9AEF8,
        original_plugin_rva=0x4FA303F,
        loads=(
            X64LeaPatch(0x87FA5D7, "488d15f60470fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x687C726, "488d15a7e367fe", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x687D971, "488d155cd167fe", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x83B7A40, "488d15b134aefc", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x83F39A6, "488d154b75aafc", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x687BA93, "488d0da57572fe", "plugin", "authstore.pluginKeychain.Get"),
            X64LeaPatch(0x687BAF8, "488d35407572fe", "plugin", "authstore.pluginKeychain.Set"),
            X64LeaPatch(0x687BB53, "488d0de57472fe", "plugin", "authstore.pluginKeychain.Delete"),
            X64LeaPatch(0x687C379, "488d1dbf6c72fe", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0x687F05E, "488d0dda3f72fe", "plugin", "authstore.(*pluginKeychain).Delete"),
            X64LeaPatch(0x687F0BE, "488d0d7a3f72fe", "plugin", "authstore.(*pluginKeychain).Get"),
            X64LeaPatch(0x687F129, "488d350f3f72fe", "plugin", "authstore.(*pluginKeychain).Set"),
        ),
        length_loads=(
            X64LengthPatch(
                0x83B7A37,
                "48c744247007000000",
                5,
                "codeassistclient.DefaultKeyringMarkerPath",
            ),
            X64LengthPatch(
                0x83F399D,
                "48c744245007000000",
                5,
                "codeassistclient.NewFileTokenStorage",
            ),
        ),
    ),
    "2.37.0": X64Layout(
        cave_rva=0x917FD00,
        account_rva=0x917FD00,
        fallback_rva=0x917FD0C,
        plugin_rva=0x917FD15,
        original_account_rva=0x4F2BB83,
        original_fallback_rva=0x4ECBF86,
        original_plugin_rva=0x4FD4218,
        loads=(
            X64LeaPatch(0x8855617, "488d1565656dfc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x68B4F66, "488d15166c67fe", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x68B61B1, "488d15cb5967fe", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x840E900, "488d157fd6abfc", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x844B726, "488d155908a8fc", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x68B42D3, "488d0d3eff71fe", "plugin", "authstore.pluginKeychain.Get"),
            X64LeaPatch(0x68B4338, "488d35d9fe71fe", "plugin", "authstore.pluginKeychain.Set"),
            X64LeaPatch(0x68B4393, "488d0d7efe71fe", "plugin", "authstore.pluginKeychain.Delete"),
            X64LeaPatch(0x68B4BB9, "488d1d58f671fe", "plugin", "authstore.keychainAvailable"),
            X64LeaPatch(0x68B789E, "488d0d73c971fe", "plugin", "authstore.(*pluginKeychain).Delete"),
            X64LeaPatch(0x68B78FE, "488d0d13c971fe", "plugin", "authstore.(*pluginKeychain).Get"),
            X64LeaPatch(0x68B7969, "488d35a8c871fe", "plugin", "authstore.(*pluginKeychain).Set"),
        ),
        length_loads=(
            X64LengthPatch(
                0x840E8F7,
                "48c744247007000000",
                5,
                "codeassistclient.DefaultKeyringMarkerPath",
            ),
            X64LengthPatch(
                0x844B71D,
                "48c744245007000000",
                5,
                "codeassistclient.NewFileTokenStorage",
            ),
        ),
    ),
    "2.38.0": X64Layout(
        cave_rva=0x9566D00,
        account_rva=0x9566D00,
        fallback_rva=0x9566D0C,
        plugin_rva=0x9566D15,
        byok_rva=0x9566D29,
        original_account_rva=0x50F1459,
        original_fallback_rva=0x509140E,
        original_plugin_rva=0x519A728,
        original_byok_rva=0x5163698,
        loads=(
            X64LeaPatch(0x8BD542B, "488d0d27c051fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x6B2E1E6, "488d156c325cfe", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x6B2F951, "488d15011b5cfe", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x6B2E6E6, "488d156c2d5cfe", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0x8769B00, "488d15077992fc", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x87A9466, "488d15a17f8efc", "fallback", "codeassistclient.NewFileTokenStorage"),
            X64LeaPatch(0x6B2DE39, "488d1de8c866fe", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x8769AF7, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x87A945D, "48c744245007000000", 5, "codeassistclient.NewFileTokenStorage"),
        ),
        pointers=(
            X64Pointer(0x9E3A6E0, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0x9E3A6F0, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.39.0": X64Layout(
        cave_rva=0x97FFD00,
        account_rva=0x97FFD00,
        fallback_rva=0x97FFD0C,
        plugin_rva=0x97FFD15,
        byok_rva=0x97FFD29,
        unified_rva=0x97FFD3A,
        original_account_rva=0x524478F,
        original_fallback_rva=0x51E474D,
        original_plugin_rva=0x52EE60C,
        original_byok_rva=0x52B7004,
        original_unified_rva=0x52EECCD,
        loads=(
            X64LeaPatch(0x8E15039, "488d054ff742fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x8E152C5, "488d05c3f442fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x8E15309, "488d0d7ff442fc", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x8E154A0, "488d1526984dfc", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0x6CBE906, "488d15825e58fe", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x6CBEE06, "488d15825958fe", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0x6CC0071, "488d15174758fe", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x6F4B971, "488d15178e2ffe", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x8894EE0, "488d1566f894fc", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x88D3F0A, "488d153c0891fc", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x88D9D66, "488d15e0a990fc", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0x6CBE559, "488d1dac0063fe", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x8894ED7, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x88D3F01, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x88D9D5D, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0xA0D3F10, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0xA0D3F20, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.40.0": X64Layout(
        cave_rva=0x9D00D00, account_rva=0x9D00D00, fallback_rva=0x9D00D0C,
        plugin_rva=0x9D00D15, byok_rva=0x9D00D29, unified_rva=0x9D00D3A,
        original_account_rva=0x54E08E8, original_fallback_rva=0x5480135,
        original_plugin_rva=0x558C6C2, original_byok_rva=0x555454F, original_unified_rva=0x558B9FE,
        loads=(
            X64LeaPatch(0x8010D6C, "488d0575fb4cfd", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x8010D96, "488d054bfb4cfd", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x8010DDA, "488d0d07fb4cfd", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x8010F78, "488d157faa57fd", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0x6D76AA6, "488d153b9e76fe", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x6D76FA6, "488d153b9976fe", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0x6D78691, "488d15508276fe", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x703F7D1, "488d1510114afe", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x7F85541, "488d15edab4ffd", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x7FCDE6B, "488d15c3224bfd", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x7FD57C7, "488d1567a94afd", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0x6D766F9, "488d1dc25f81fe", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x7F85538, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x7FCDE62, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x7FD57BE, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0xA5D5240, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0xA5D5250, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.41.1": X64Layout(
        cave_rva=0xA5D2D00, account_rva=0xA5D2D00, fallback_rva=0xA5D2D0C,
        plugin_rva=0xA5D2D15, byok_rva=0xA5D2D29, unified_rva=0xA5D2D3A,
        original_account_rva=0x59198EF, original_fallback_rva=0x58B89B5,
        original_plugin_rva=0x59C8C4F, original_byok_rva=0x598EEA3, original_unified_rva=0x59C7E5B,
        loads=(
            X64LeaPatch(0x85E506C, "488d057c4833fd", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x85E5096, "488d05524833fd", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x85E50DA, "488d0d0e4833fd", "account", "authclient.NewAuthClient"),
            X64LeaPatch(0x85E5278, "488d15dc2b3efd", "unified", "authclient.NewAuthClient"),
            X64LeaPatch(0x72F9926, "488d15c2ff61fe", "account", "authstore.pluginFallbackPath"),
            X64LeaPatch(0x72F9E26, "488d15c2fa61fe", "account", "authstore.geminiAPIKeyFallbackPath"),
            X64LeaPatch(0x72FB511, "488d15d7e361fe", "account", "authstore.scopeFilePath"),
            X64LeaPatch(0x75CEB51, "488d1597ad34fe", "account", "sandboxproxy.defaultNeedsAuthCachePath"),
            X64LeaPatch(0x854DEA1, "488d150dab36fd", "fallback", "codeassistclient.DefaultKeyringMarkerPath"),
            X64LeaPatch(0x859A94B, "488d1563e031fd", "fallback", "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LeaPatch(0x85A4887, "488d15274131fd", "fallback", "codeassistclient.DefaultTokenFilePath"),
            X64LeaPatch(0x72F9579, "488d1dcff66cfe", "plugin", "authstore.keychainAvailable"),
        ),
        length_loads=(
            X64LengthPatch(0x854DE98, "48c744247007000000", 5, "codeassistclient.DefaultKeyringMarkerPath"),
            X64LengthPatch(0x859A942, "48c744244007000000", 5, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            X64LengthPatch(0x85A487E, "48c744244007000000", 5, "codeassistclient.DefaultTokenFilePath"),
        ),
        pointers=(
            X64Pointer(0xAEAA4E0, "plugin", "authstore.newUnscopedPluginAuthStore"),
            X64Pointer(0xAEAA4F0, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
}

LINUX_X64_CAP_PATCHES = {
    "2.36.0": X64ContextCapPatch(
        sequence_rva=0x70766BE,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x70766CD,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
    "2.37.0": X64ContextCapPatch(
        sequence_rva=0x70AEF3E,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x70AEF4D,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
    "2.38.0": X64ContextCapPatch(
        sequence_rva=0x734B1DE,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x734B1ED,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
    "2.39.0": X64ContextCapPatch(
        sequence_rva=0x73E79FE,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x73E7A0D,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
    "2.40.0": X64ContextCapPatch(
        sequence_rva=0x76800FE,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x768010D,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
    "2.41.1": X64ContextCapPatch(
        sequence_rva=0x7C3005E,
        sequence_hex=WINDOWS_CAP_SEQUENCE,
        cap_rva=0x7C3006D,
        original_hex=WINDOWS_CAP_ORIGINAL,
    ),
}


# ELF AArch64 2.39.0: the cave is zero-filled alignment padding before .text.
LINUX_ARM64_LAYOUTS = {
    "2.39.0": Arm64Layout(
        cave_rva=0x5D55B00,
        native_account_rva=0x51145E7,
        native_fallback_rva=0x50B4813,
        native_plugin_rva=0x51BD7AC,
        native_byok_rva=0x518691B,
        native_unified_rva=0x51BDE47,
        loads=(
            Arm64Load(0x8737684, "e04efeb0009c1791610180d2", 0, "account", function="authclient.NewAuthClient"),
            Arm64Load(0x8737840, "e04efeb0009c1791610180d2", 0, "account", function="authclient.NewAuthClient"),
            Arm64Load(0x8737870, "e24efeb0429c1791630180d2", 2, "account", function="authclient.NewAuthClient"),
            Arm64Load(0x8737988, "2854fed0081d3991690280d2", 8, "unified", function="authclient.NewAuthClient"),
            Arm64Load(0x6AFC4C4, "c330ff90639c1791640180d2", 3, "account", function="authstore.pluginFallbackPath"),
            Arm64Load(0x6AFC9A4, "c330ff90639c1791640180d2", 3, "account", function="authstore.geminiAPIKeyFallbackPath"),
            Arm64Load(0x6AFDA88, "a330fff0639c1791640180d2", 3, "account", function="authstore.scopeFilePath"),
            Arm64Load(0x6D43658, "831effb0639c1791640180d2", 3, "account", function="sandboxproxy.defaultNeedsAuthCachePath"),
            Arm64Load(0x8283DD0, "8571feb0a54c2091e60b40b2", 5, "fallback", 6, "codeassistclient.DefaultKeyringMarkerPath"),
            Arm64Load(0x82B86A8, "e56ffe90a54c2091e60b40b2", 5, "fallback", 6, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            Arm64Load(0x82BD924, "a36ffef0634c2091e40b40b2", 3, "fallback", 4, "codeassistclient.DefaultTokenFilePath"),
            Arm64Load(0x6AFC114, "0136ffb021b01e91620280d2", 1, "plugin", function="authstore.keychainAvailable"),
        ),
        pointers=(
            Arm64Pointer(0x97C2790, "plugin", "authstore.newUnscopedPluginAuthStore"),
            Arm64Pointer(0x97C27A0, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.40.0": Arm64Layout(
        cave_rva=0x5F49C00,
        native_account_rva=0x53AAFE7,
        native_fallback_rva=0x534AAB1,
        native_plugin_rva=0x5456068,
        native_byok_rva=0x541E72F,
        native_unified_rva=0x54553DD,
        loads=(
            Arm64Load(0x7BA98B8, "00c0feb0009c3f91610180d2", 0, "account", function="authclient.NewAuthClient"),
            Arm64Load(0x7BA98D4, "00c0feb0009c3f91610180d2", 0, "account", function="authclient.NewAuthClient"),
            Arm64Load(0x7BA9904, "02c0feb0429c3f91630180d2", 2, "account", function="authclient.NewAuthClient"),
            Arm64Load(0x7BA9A1C, "68c5fe9008750f91690280d2", 8, "unified", function="authclient.NewAuthClient"),
            Arm64Load(0x6BDDA44, "633effb0639c3f91640180d2", 3, "account", function="authstore.pluginFallbackPath"),
            Arm64Load(0x6BDDF24, "633effb0639c3f91640180d2", 3, "account", function="authstore.geminiAPIKeyFallbackPath"),
            Arm64Load(0x6BDF398, "433efff0639c3f91640180d2", 3, "account", function="authstore.scopeFilePath"),
            Arm64Load(0x6E57F28, "832afff0639c3f91640180d2", 3, "account", function="sandboxproxy.defaultNeedsAuthCachePath"),
            Arm64Load(0x7B2FC94, "c5c0fef0a5c42a91e60b40b2", 5, "fallback", 6, "codeassistclient.DefaultKeyringMarkerPath"),
            Arm64Load(0x7B6B90C, "e5befef0a5c42a91e60b40b2", 5, "fallback", 6, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            Arm64Load(0x7B72078, "c3befe9063c42a91e40b40b2", 3, "fallback", 4, "codeassistclient.DefaultTokenFilePath"),
            Arm64Load(0x6BDD694, "c143ffb021a00191620280d2", 1, "plugin", function="authstore.keychainAvailable"),
        ),
        pointers=(
            Arm64Pointer(0x9C0A900, "plugin", "authstore.newUnscopedPluginAuthStore"),
            Arm64Pointer(0x9C0A910, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
    "2.41.1": Arm64Layout(
        cave_rva=0x647BC00,
        native_account_rva=0x57DCD24,
        native_fallback_rva=0x577C067,
        native_plugin_rva=0x588ACE4,
        native_byok_rva=0x5851D73,
        native_unified_rva=0x5889F3C,
        loads=(
            Arm64Load(0x8164088, "c0b3fe9000903491610180d2", 0, "account", function="authclient.NewAuthClient"),
            Arm64Load(0x81640A4, "c0b3fe9000903491610180d2", 0, "account", function="authclient.NewAuthClient"),
            Arm64Load(0x81640D4, "c2b3fe9042903491630180d2", 2, "account", function="authclient.NewAuthClient"),
            Arm64Load(0x81641EC, "28b9feb008f13c91690280d2", 8, "unified", function="authclient.NewAuthClient"),
            Arm64Load(0x71537B4, "4334ffb063903491640180d2", 3, "account", function="authstore.pluginFallbackPath"),
            Arm64Load(0x7153C94, "4334ffb063903491640180d2", 3, "account", function="authstore.geminiAPIKeyFallbackPath"),
            Arm64Load(0x7155108, "2334fff063903491640180d2", 3, "account", function="authstore.scopeFilePath"),
            Arm64Load(0x73D7AB8, "2320ffb063903491640180d2", 3, "account", function="sandboxproxy.defaultNeedsAuthCachePath"),
            Arm64Load(0x80E0AA4, "e5b4fe90a59c0191e60b40b2", 5, "fallback", 6, "codeassistclient.DefaultKeyringMarkerPath"),
            Arm64Load(0x811F65C, "e5b2feb0a59c0191e60b40b2", 5, "fallback", 6, "codeassistclient.DefaultUnifiedSessionFlagPath"),
            Arm64Load(0x81281B8, "a3b2fe90639c0191e40b40b2", 3, "fallback", 4, "codeassistclient.DefaultTokenFilePath"),
            Arm64Load(0x7153404, "a139fff021903391620280d2", 1, "plugin", function="authstore.keychainAvailable"),
        ),
        pointers=(
            Arm64Pointer(0xA459BE0, "plugin", "authstore.newUnscopedPluginAuthStore"),
            Arm64Pointer(0xA459BF0, "byok", "authstore.NewGeminiAPIKeyStore"),
        ),
    ),
}
LINUX_ARM64_CAP_RVAS = {"2.39.0": 0x7126524, "2.40.0": 0x7388F94, "2.41.1": 0x7923D44}


def patch_linux_server(binary_path, version, arch=None):
    binary = Path(binary_path).resolve()
    dist = (PROJECT_ROOT / "dist").resolve()
    if not binary.is_relative_to(dist) or binary.name not in {LINUX_SERVER_NAME, *BUNDLED_SERVER_NAMES.values()}:
        raise ValueError("the Linux server patch only applies to a dist/ language server copy")
    arch = arch or elf_arch(binary)
    if arch == "x64":
        layouts = LINUX_X64_LAYOUTS
    elif arch == "arm64":
        layouts = LINUX_ARM64_LAYOUTS
    else:
        raise ValueError(f"unsupported Linux server architecture: {arch!r}")
    if version not in layouts:
        raise ValueError(f"unsupported language server version: {version!r}")
    with binary.open("r+b") as stream:
        if arch == "x64":
            image = ElfX64Image(stream)
            patch_x64_layout(image, layouts[version], empty_byte=0xCC)
            patch_x64_cap(image, LINUX_X64_CAP_PATCHES[version], WINDOWS_TARGET_FUNCTION)
        else:
            image = ElfArm64Image(stream)
            patch_arm64_layout(image, layouts[version])
            patch_arm64_cap(image, LINUX_ARM64_CAP_RVAS[version])


def write_linux_server_metadata(servers, app_root, arch=None):
    """Record each patched server for WSL and SSH, retaining the legacy x64 fields."""
    if not isinstance(servers, dict):
        server = Path(servers)
        servers = {arch or elf_arch(server): server}
    entries = {name: {"file": Path(server).name, "sha256": sha256_file(Path(server))}
               for name, server in servers.items()}
    metadata = {"servers": entries}
    if "x64" in entries:
        metadata.update(entries["x64"])
    metadata_file = app_root / "dist" / "lab" / "linux-server.json"
    metadata_file.write_text(json.dumps(metadata) + "\n", encoding="utf-8")


def bundle_linux_servers(servers, version, resources, app_root, *, powertools_scope_bridge=False):
    """Ship verified and isolated Linux servers beside a desktop build's own server."""
    if not isinstance(servers, dict):
        paths = [Path(source) for source in servers]
        servers = {}
        for source in paths:
            arch = elf_arch(source)
            if arch in servers:
                raise ValueError(f"duplicate Linux server architecture: {arch}")
            servers[arch] = source
    targets = {}
    for arch, source in servers.items():
        source = Path(source)
        if elf_arch(source) != arch:
            raise ValueError(f"Linux server architecture does not match {arch!r}")
        expected = linux_server_sha256(arch).get(version)
        if expected is None:
            raise RuntimeError(f"No Linux {arch} language server is registered for Antigravity {version}")
        actual = sha256_file(source)
        if actual != expected:
            raise RuntimeError(f"Linux language server SHA-256 mismatch: expected {expected}, found {actual}")
        target = resources / "bin" / BUNDLED_SERVER_NAMES[arch]
        shutil.copy2(source, target)
        patch_linux_server(target, version, arch=arch)
        patch_renderer(target, powertools_scope_bridge=powertools_scope_bridge)
        targets[arch] = target
    write_linux_server_metadata(targets, app_root)
    return targets


def bundle_linux_server(source_server, version, resources, app_root, *, powertools_scope_bridge=False):
    return bundle_linux_servers([source_server], version, resources, app_root,
                                powertools_scope_bridge=powertools_scope_bridge)
