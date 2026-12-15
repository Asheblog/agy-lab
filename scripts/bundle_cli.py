"""Patch a copy of the official agy CLI for Google sign-in inside Lab.

The CLI embeds the same Go auth code as the desktop language server. Without these
patches its Google credentials share the original CLI's keychain entries and fallback
files. The launcher additionally sets AGY_CLI_FORCE_FILE_TOKEN_STORAGE so the main
token lives in the Lab profile. Linux and Windows layouts are tied to the exact
executables from the registered official release archives.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bundle_binary import ElfArm64Image, ElfX64Image, StaticElfArm64Image, elf_arch, sha256_file  # noqa: E402
from bundle_cli_arm64 import ARM64_CLI_BUILDS  # noqa: E402
from installer_host import native_architecture  # noqa: E402
from bundle_cli_linux import LINUX_CLI_CAP_PATCHES, LINUX_CLI_LAYOUTS  # noqa: E402
from bundle_cli_windows import WINDOWS_CLI_CAP_PATCHES, WINDOWS_CLI_LAYOUTS  # noqa: E402
from bundle_context import patch_arm64_cap, patch_macos_cap, patch_x64_cap  # noqa: E402
from bundle_login import (MacLayout, MacLoad, MacPointer, PE64Image, PE_MACHINE_ARM64, pe_arch,
                          patch_arm64_layout, patch_macos_layout,
                          patch_x64_layout, strip_pe_signature)  # noqa: E402

# Same lengths as the desktop names, but in a separate credential namespace.
CLI_STORAGE_LITERALS = b"agy-lab-cli\0.agy-cli\0agy-lab-cli.plugins\0agy-lab-cli.byok\0agy-lab-cli-unified\0"

# Located by function name through the Go pclntab; the cave is the zero padding after
# __eh_frame at the end of __TEXT. Besides the desktop's eight sites the CLI loads the names in
# keychainAvailable, three pointer-receiver wrappers and its own two token stores.
# NewServerBackend and store.cliTokenStorage load the account name together with the product
# name and are left alone; AGY_CLI_FORCE_FILE_TOKEN_STORAGE keeps them off the keychain.
MACOS_CLI_1_5_16 = MacLayout(
    cave_offset=0x9639700,
    native_account_offset=0x3CE08E3,
    native_fallback_offset=0x3C7BD4F,
    native_plugin_offset=0x3D945F7,
    loads=(
        MacLoad(0xB557BC, "e29101f042dc1791630280d2", 2, "plugin"),    # authstore.pluginKeychain.Get
        MacLoad(0xB55810, "e49101f084dc1791650280d2", 4, "plugin"),    # authstore.pluginKeychain.Set
        MacLoad(0xB5586C, "e29101f042dc1791630280d2", 2, "plugin"),    # authstore.pluginKeychain.Delete
        MacLoad(0xB55EF4, "e19101f021dc1791620280d2", 1, "plugin"),    # authstore.keychainAvailable
        MacLoad(0xB58978, "e291019042dc1791630280d2", 2, "plugin"),    # (*pluginKeychain).Delete
        MacLoad(0xB589E8, "e291019042dc1791630280d2", 2, "plugin"),    # (*pluginKeychain).Get
        MacLoad(0xB58A64, "e491019084dc1791650280d2", 4, "plugin"),    # (*pluginKeychain).Set
        MacLoad(0xB562A4, "438c01d0638c2391640180d2", 3, "account"),   # authstore.pluginFallbackPath
        MacLoad(0xB57358, "438c01b0638c2391640180d2", 3, "account"),   # authstore.scopeFilePath
        MacLoad(0xDD1AD8, "637801f0638c2391640180d2", 3, "account"),    # sandboxproxy.defaultNeedsAuthCachePath
        MacLoad(0x1EE1C44, "e3ef00f0638c2391610180d2", 3, "account"),  # authclient.NewAuthClient
        MacLoad(0x1EF9724, "23ef00f0638c2391610180d2", 3, "account"),  # cli/backend/auth.defaultTokenStorage
        MacLoad(0x250BB74, "a4be00b0848c23916310849a", 4, "account"),  # cli/acp/auth.NewBackendTokenStore
        MacLoad(0x1E88A48, "83ef00f0633c3591e40b40b2", 3, "fallback", 4),  # codeassistclient.NewFileTokenStorage
        MacLoad(0x1E5CB60, "e5f000f0a53c3591e60b40b2", 5, "fallback", 6),  # codeassistclient.DefaultKeyringMarkerPath
    ),
)

# 1.5.25 adds static plugin/BYOK headers and a unified-session account and flag path.
# NewServerBackend, cliTokenStorage and Daemon.SeedToken share account/product loads on ARM64;
# the launcher keeps those paths on the file store without renaming the product.
MACOS_CLI_1_5_25 = MacLayout(
    cave_offset=0xB07F000,
    native_account_offset=0x4410F84,
    native_fallback_offset=0x43AB3D5,
    native_plugin_offset=0x44C7D42,
    native_byok_offset=0x448C135,
    native_unified_offset=0x44C74CC,
    loads=(
        MacLoad(0xBCA094, "e1c701b021083591620280d2", 1, "plugin"),        # authstore.keychainAvailable
        MacLoad(0xBCA444, "23c201d063103e91640180d2", 3, "account"),       # authstore.pluginFallbackPath
        MacLoad(0xBCA924, "23c201d063103e91640180d2", 3, "account"),       # authstore.geminiAPIKeyFallbackPath
        MacLoad(0xBCB9E8, "23c201b063103e91640180d2", 3, "account"),       # authstore.scopeFilePath
        MacLoad(0xE49438, "23ae01f063103e91640180d2", 3, "account"),        # sandboxproxy.defaultNeedsAuthCachePath
        # authclient.NewAuthClient: unified flag, keyring marker, regular and unified accounts.
        MacLoad(0x20A1B04, "601b01f000103e91610180d2", 0, "account"),
        MacLoad(0x20A1CC0, "601b01f000103e91610180d2", 0, "account"),
        MacLoad(0x20A1CF0, "621b01f042103e91630180d2", 2, "account"),
        MacLoad(0x20A1E08, "282101d008311391690280d2", 8, "unified"),
        MacLoad(0x20CC5F4, "231a019063103e91610180d2", 3, "account"),      # cli/backend/auth.defaultTokenStorage
        MacLoad(0x2F9DF74, "84a300f084103e916310849a", 4, "account"),      # cli/acp/auth.NewBackendTokenStore
        MacLoad(0x1FFCFE0, "651d01f0a5540f91e60b40b2", 5, "fallback", 6),  # DefaultKeyringMarkerPath
        MacLoad(0x2030D28, "c51b01f0a5540f91e60b40b2", 5, "fallback", 6),  # DefaultUnifiedSessionFlagPath
        MacLoad(0x2035EE4, "a31b01d063540f91e40b40b2", 3, "fallback", 4),  # DefaultTokenFilePath
    ),
    pointers=(
        MacPointer(0xB0915B0, "plugin"),  # authstore.newUnscopedPluginAuthStore
        MacPointer(0xB0915C0, "byok"),    # authstore.NewGeminiAPIKeyStore
    ),
)

MACOS_CLI_1_5_26 = MacLayout(
    cave_offset=0xB19B300,
    native_account_offset=0x4464C3E,
    native_fallback_offset=0x43FF184,
    native_plugin_offset=0x451BBF0,
    native_byok_offset=0x44DFEC9,
    native_unified_offset=0x451B37A,
    loads=(
        MacLoad(0xBCE0C4, "61ca01b021c02f91620280d2", 1, "plugin"),        # authstore.keychainAvailable
        MacLoad(0xBCE474, "a3c401d063f83091640180d2", 3, "account"),       # authstore.pluginFallbackPath
        MacLoad(0xBCE954, "a3c401d063f83091640180d2", 3, "account"),       # authstore.geminiAPIKeyFallbackPath
        MacLoad(0xBCFA18, "a3c401b063f83091640180d2", 3, "account"),       # authstore.scopeFilePath
        MacLoad(0xE4D468, "a3b001f063f83091640180d2", 3, "account"),       # sandboxproxy.defaultNeedsAuthCachePath
        # authclient.NewAuthClient: unified flag, keyring marker, regular and unified accounts.
        MacLoad(0x1FF9004, "402301f000f83091610180d2", 0, "account"),
        MacLoad(0x1FF91C0, "402301f000f83091610180d2", 0, "account"),
        MacLoad(0x1FF91F0, "422301f042f83091630180d2", 2, "account"),
        MacLoad(0x1FF9308, "082901d008e90d91690280d2", 8, "unified"),
        MacLoad(0x2024174, "0322019063f83091610180d2", 3, "account"),      # cli/backend/auth.defaultTokenStorage
        MacLoad(0x2FA5184, "e4a500f084f830916310849a", 4, "account"),      # cli/acp/auth.NewBackendTokenStore
        MacLoad(0x1F53390, "65250190a5100691e60b40b2", 5, "fallback", 6),  # DefaultKeyringMarkerPath
        MacLoad(0x1F87B88, "c5230190a5100691e60b40b2", 5, "fallback", 6),  # DefaultUnifiedSessionFlagPath
        MacLoad(0x1F8CDF4, "832301f063100691e40b40b2", 3, "fallback", 4),  # DefaultTokenFilePath
    ),
    pointers=(
        MacPointer(0xB1AD5A0, "plugin"),
        MacPointer(0xB1AD5B0, "byok"),
    ),
)

MACOS_CLI_1_5_27 = MacLayout(
    cave_offset=0xB3CD100,
    native_account_offset=0x455835A,
    native_fallback_offset=0x44F2626,
    native_plugin_offset=0x460FBE7,
    native_byok_offset=0x45D3B27,
    native_unified_offset=0x460F0B2,
    loads=(
        MacLoad(0xBD0654, "e1d101f0219c2f91620280d2", 1, "plugin"),        # authstore.keychainAvailable
        MacLoad(0xBD0A04, "43cc019063680d91640180d2", 3, "account"),       # authstore.pluginFallbackPath
        MacLoad(0xBD0EE4, "43cc019063680d91640180d2", 3, "account"),       # authstore.geminiAPIKeyFallbackPath
        MacLoad(0xBD1FA8, "23cc01f063680d91640180d2", 3, "account"),       # authstore.scopeFilePath
        MacLoad(0xE4FB18, "43b801b063680d91640180d2", 3, "account"),       # sandboxproxy.defaultNeedsAuthCachePath
        # authclient.NewAuthClient: unified flag, keyring marker, regular and unified accounts.
        MacLoad(0x2046924, "802801d000680d91610180d2", 0, "account"),
        MacLoad(0x2046AE0, "802801d000680d91610180d2", 0, "account"),
        MacLoad(0x2046B10, "822801d042680d91630180d2", 2, "account"),
        MacLoad(0x2046C28, "482e01b008c90291690280d2", 8, "unified"),
        MacLoad(0x2076628, "002701d000680d91610180d2", 0, "account"),      # cli/backend/auth.defaultTokenStorage
        MacLoad(0x2077F4C, "032701b063680d91640180d2", 3, "account"),      # cli/backend/auth.newLegacyCDETokenStorage
        MacLoad(0x2079DA4, "a42c01d084c802910a000014", 4, "unified"),      # cli/backend/auth.newSlottedCompositeTokenStorage
        MacLoad(0x207A59C, "e02601d000680d91610180d2", 0, "account"),      # cli/backend/auth.newCDEDefaultTokenStorage
        MacLoad(0x3055268, "08a800f008690d91e710889a", 8, "account"),      # cli/acp/auth.NewBackendTokenStore
        MacLoad(0x1F9B860, "a52a01f0a5981891e60b40b2", 5, "fallback", 6),  # DefaultKeyringMarkerPath
        MacLoad(0x1FD13F8, "052901b0a5981891e60b40b2", 5, "fallback", 6),  # DefaultUnifiedSessionFlagPath
        MacLoad(0x1FD7074, "c32801f063981891e40b40b2", 3, "fallback", 4),  # DefaultTokenFilePath
    ),
    pointers=(
        MacPointer(0xB3E15B0, "plugin"),
        MacPointer(0xB3E15C0, "byok"),
    ),
)

MACOS_CLI_1_5_28 = MacLayout(
    cave_offset=0xB6CF000,
    native_account_offset=0x471B60C,
    native_fallback_offset=0x46B5381,
    native_plugin_offset=0x47D44D1,
    native_byok_offset=0x4797C5C,
    native_unified_offset=0x47D3BC3,
    loads=(
        MacLoad(0xBFFB54, "a1de01b021441391620280d2", 1, "plugin"),         # authstore.keychainAvailable
        MacLoad(0xBFFF04, "e3d8019063301891640180d2", 3, "account"),        # authstore.pluginFallbackPath
        MacLoad(0xC003E4, "c3d801f063301891640180d2", 3, "account"),        # authstore.geminiAPIKeyFallbackPath
        MacLoad(0xC01858, "c3d801d063301891640180d2", 3, "account"),        # authstore.scopeFilePath
        MacLoad(0xE80278, "c3c401f063301891640180d2", 3, "account"),        # sandboxproxy.defaultNeedsAuthCachePath
        MacLoad(0x289D798, "e0f300d000301891610180d2", 0, "account"),       # authclient.NewAuthClient
        MacLoad(0x289D7B4, "e0f300d000301891610180d2", 0, "account"),       # authclient.NewAuthClient
        MacLoad(0x289D7E4, "e2f300d042301891630180d2", 2, "account"),       # authclient.NewAuthClient
        MacLoad(0x289D8FC, "a8f900d0080d2f91690280d2", 8, "unified"),       # authclient.NewAuthClient
        MacLoad(0x28D19D8, "40f200d000301891610180d2", 0, "account"),       # cli/backend/auth.defaultTokenStorage
        MacLoad(0x28D687C, "23f200b063301891640180d2", 3, "account"),       # cli/backend/auth.newLegacyCDETokenStorage
        MacLoad(0x28CA0D4, "44f800b0840c2f910a000014", 4, "unified"),       # cli/backend/auth/unified/unified.NewSlottedTokenStorage
        MacLoad(0x28D876C, "00f200f000301891610180d2", 0, "account"),       # cli/backend/auth.newCDEDefaultTokenStorage
        MacLoad(0x3178418, "08ad00f008311891e710889a", 8, "account"),       # cli/acp/auth.NewBackendTokenStore
        MacLoad(0x2006EB4, "653501f0a5040e91e60b40b2", 5, "fallback", 6),   # DefaultKeyringMarkerPath
        MacLoad(0x20422FC, "853301f0a5040e91e60b40b2", 5, "fallback", 6),   # DefaultUnifiedSessionFlagPath
        MacLoad(0x2048A58, "633301b063040e91e40b40b2", 3, "fallback", 4),   # DefaultTokenFilePath
    ),
    pointers=(
        MacPointer(0xB6E1AA0, "plugin"),
        MacPointer(0xB6E1AB0, "byok"),
    ),
)

MACOS_CLI_1_5_29 = MacLayout(
    cave_offset=0xB90D700,
    native_account_offset=0x480B4B3,
    native_fallback_offset=0x47A51DF,
    native_plugin_offset=0x48C46C7,
    native_byok_offset=0x4887C5C,
    native_unified_offset=0x48C39DD,
    loads=(
        MacLoad(0xC25314, "e1e401f0211c1b91620280d2", 1, "plugin"),         # authstore.keychainAvailable
        MacLoad(0xC256C4, "23df01d063cc1291640180d2", 3, "account"),        # authstore.pluginFallbackPath
        MacLoad(0xC25BA4, "23df01d063cc1291640180d2", 3, "account"),        # authstore.geminiAPIKeyFallbackPath
        MacLoad(0xC27018, "23df019063cc1291640180d2", 3, "account"),        # authstore.scopeFilePath
        MacLoad(0xEACEE8, "e3ca01f063cc1291640180d2", 3, "account"),        # sandboxproxy.defaultNeedsAuthCachePath
        MacLoad(0x2912AB8, "c0f700b000cc1291610180d2", 0, "account"),       # authclient.NewAuthClient
        MacLoad(0x2912AD4, "c0f700b000cc1291610180d2", 0, "account"),       # authclient.NewAuthClient
        MacLoad(0x2912B04, "c2f700b042cc1291630180d2", 2, "account"),       # authclient.NewAuthClient
        MacLoad(0x2912C1C, "88fd00b008752791690280d2", 8, "unified"),       # authclient.NewAuthClient
        MacLoad(0x2944078, "20f600f000cc1291610180d2", 0, "account"),       # cli/backend/auth.defaultTokenStorage
        MacLoad(0x2948F0C, "03f600f063cc1291640180d2", 3, "account"),       # cli/backend/auth.newLegacyCDETokenStorage
        MacLoad(0x294B494, "c4fb0090847427910a000014", 4, "unified"),       # cli/backend/auth.newSlottedTokenStorage
        MacLoad(0x294ADFC, "00f600b000cc1291610180d2", 0, "account"),       # cli/backend/auth.newCDEDefaultTokenStorage
        MacLoad(0x32224A8, "48af00b008cd1291e710889a", 8, "account"),       # cli/acp/auth.NewBackendTokenStore
        MacLoad(0x2055A54, "853a0190a57c0791e60b40b2", 5, "fallback", 6),   # DefaultKeyringMarkerPath
        MacLoad(0x20913BC, "a5380190a57c0791e60b40b2", 5, "fallback", 6),   # DefaultUnifiedSessionFlagPath
        MacLoad(0x2097B18, "633801d0637c0791e40b40b2", 3, "fallback", 4),   # DefaultTokenFilePath
    ),
    pointers=(
        MacPointer(0xB921CF0, "plugin"),
        MacPointer(0xB921D00, "byok"),
    ),
)

MACOS_CLI_1_5_30 = MacLayout(
    cave_offset=0xBB33300,
    native_account_offset=0x48BDD5C,
    native_fallback_offset=0x48577BF,
    native_plugin_offset=0x49778A7,
    native_byok_offset=0x493AA03,
    native_unified_offset=0x4976BAA,
    loads=(
        MacLoad(0xC2D8E4, "41ea01d0219c2291620280d2", 1, "plugin"),         # authstore.keychainAvailable
        MacLoad(0xC2DC94, "83e4019063703591640180d2", 3, "account"),        # authstore.pluginFallbackPath
        MacLoad(0xC2E174, "63e401f063703591640180d2", 3, "account"),        # authstore.geminiAPIKeyFallbackPath
        MacLoad(0xC2F5E8, "63e401d063703591640180d2", 3, "account"),        # authstore.scopeFilePath
        MacLoad(0xEB7E18, "23d001d063703591640180d2", 3, "account"),        # sandboxproxy.defaultNeedsAuthCachePath
        MacLoad(0x2971E78, "60fa009000703591610180d2", 0, "account"),       # authclient.NewAuthClient
        MacLoad(0x2971E94, "60fa009000703591610180d2", 0, "account"),       # authclient.NewAuthClient
        MacLoad(0x2971EC4, "62fa009042703591630180d2", 2, "account"),       # authclient.NewAuthClient
        MacLoad(0x2971FDC, "280001b008a92e91690280d2", 8, "unified"),       # authclient.NewAuthClient
        MacLoad(0x29A67C8, "a0f800f000703591610180d2", 0, "account"),       # cli/backend/auth.defaultTokenStorage
        MacLoad(0x29ABE0C, "83f800d063703591640180d2", 3, "account"),       # cli/backend/auth.newLegacyCDETokenStorage
        MacLoad(0x29ADDE4, "44fe00b084a82e910a000014", 4, "unified"),       # cli/backend/auth.newSlottedTokenStorage
        MacLoad(0x29AE918, "60f800f000703591610180d2", 0, "account"),       # cli/backend/auth.newUnifiedCDETokenStorage
        MacLoad(0x3297578, "28b100d008713591e710889a", 8, "account"),       # cli/acp/auth.NewBackendTokenStore
        MacLoad(0x20990A4, "e53d01d0a5fc1e91e60b40b2", 5, "fallback", 6),   # DefaultKeyringMarkerPath
        MacLoad(0x20D79EC, "053c0190a5fc1e91e60b40b2", 5, "fallback", 6),   # DefaultUnifiedSessionFlagPath
        MacLoad(0x20DE148, "c33b01b063fc1e91e40b40b2", 3, "fallback", 4),   # DefaultTokenFilePath
    ),
    pointers=(
        MacPointer(0xBB45D50, "plugin"),
        MacPointer(0xBB45D60, "byok"),
    ),
)

MACOS_CLI_1_5_31 = MacLayout(
    cave_offset=0xBE89D00,
    native_account_offset=0x4A20E0D,
    native_fallback_offset=0x49BA589,
    native_plugin_offset=0x4ADB27A,
    native_byok_offset=0x4A9E030,
    native_unified_offset=0x4ADA4F8,
    loads=(
        MacLoad(0xC451C4, "a1f401d021e80991620280d2", 1, "plugin"),         # authstore.keychainAvailable
        MacLoad(0xC45574, "c3ee01f063343891640180d2", 3, "account"),        # authstore.pluginFallbackPath
        MacLoad(0xC45A54, "c3ee01f063343891640180d2", 3, "account"),        # authstore.geminiAPIKeyFallbackPath
        MacLoad(0xC46EC8, "c3ee01d063343891640180d2", 3, "account"),        # authstore.scopeFilePath
        MacLoad(0xECFED8, "83da01b063343891640180d2", 3, "account"),        # sandboxproxy.defaultNeedsAuthCachePath
        MacLoad(0x2A037C8, "e00001b000343891610180d2", 0, "account"),       # authclient.NewAuthClient
        MacLoad(0x2A037E4, "e00001b000343891610180d2", 0, "account"),       # authclient.NewAuthClient
        MacLoad(0x2A03814, "e20001b042343891630180d2", 2, "account"),       # authclient.NewAuthClient
        MacLoad(0x2A0392C, "a80601f008e11391690280d2", 8, "unified"),       # authclient.NewAuthClient
        MacLoad(0x2A38A58, "40ff009000343891610180d2", 0, "account"),       # cli/backend/auth.defaultTokenStorage
        MacLoad(0x2A3E0AC, "03ff00d063343891640180d2", 3, "account"),       # cli/backend/auth.newLegacyCDETokenStorage
        MacLoad(0x2A40084, "c40401d084e013910a000014", 4, "unified"),       # cli/backend/auth.newSlottedTokenStorage
        MacLoad(0x2A40C48, "00ff009000343891610180d2", 0, "account"),       # cli/backend/auth.newUnifiedCDETokenStorage
        MacLoad(0x337C4E8, "28b5009008353891e710889a", 8, "account"),       # cli/acp/auth.NewBackendTokenStore
        MacLoad(0x20D6254, "25470190a5241691e60b40b2", 5, "fallback", 6),   # DefaultKeyringMarkerPath
        MacLoad(0x211580C, "254501b0a5241691e60b40b2", 5, "fallback", 6),   # DefaultUnifiedSessionFlagPath
        MacLoad(0x211E358, "e344019063241691e40b40b2", 3, "fallback", 4),   # DefaultTokenFilePath
    ),
    pointers=(
        MacPointer(0xBE9DFA0, "plugin"),
        MacPointer(0xBE9DFB0, "byok"),
    ),
)

# utils.GetCheckpointConfig, the same code as the desktop server (bundle_context.MACOS_CAP_CODE).
MACOS_CLI_CAP_OFFSETS = {
    "1.5.16": 0x13F9BE4, "1.5.25": 0x14C30D4, "1.5.26": 0x140BB84, "1.5.27": 0x1424A84,
    "1.5.28": 0x1465224, "1.5.29": 0x14990D4, "1.5.30": 0x14B9004, "1.5.31": 0x14D8FB0,
}
MACOS_CLI_LAYOUTS = {
    "1.5.16": MACOS_CLI_1_5_16,
    "1.5.25": MACOS_CLI_1_5_25,
    "1.5.26": MACOS_CLI_1_5_26,
    "1.5.27": MACOS_CLI_1_5_27,
    "1.5.28": MACOS_CLI_1_5_28,
    "1.5.29": MACOS_CLI_1_5_29,
    "1.5.30": MACOS_CLI_1_5_30,
    "1.5.31": MACOS_CLI_1_5_31,
}


# Executables extracted from Google's digest-verified agy_cli_{windows,linux}_x64 archives.
X64_INPUT_SHA256 = {
    ("win32", "1.5.16"): "eaec8e3fc809df032dd8c496a86f6d53351942ec6c5cb7215d04f2c72a85bff8",
    ("linux", "1.5.16"): "05245f4346d16b679fd059a73081af0161607a76b4a164642bd007430934e785",
    ("win32", "1.5.25"): "c6b97f2ed1745ebca73357ef7299e16f65f03dc36e60a7e1a6c26121e0d6e954",
    ("linux", "1.5.25"): "f3eb9b40b736feb411c086e41f2bb314af91470c60d4fe1973125482f983e449",
    ("win32", "1.5.26"): "e138fae489e8a44b1ea1f77f6c2f33de0b30c5223580ab099f9f657445497ae1",
    ("linux", "1.5.26"): "e3750a6a1ff2fe9270e1ba85fecb3299e425aea6c372b8cc3ae4781803c83d82",
    ("win32", "1.5.27"): "d9ed57ca40f41b2df6b063c47691c0bad0957f95b1cd8c633be6e463e90f6cd4",
    ("linux", "1.5.27"): "fc82b2d1a2bd7e70eca6aca6e77094cc05026be44ded2de33019f5cb5749ae10",
    ("win32", "1.5.28"): "6d37dca0411c925695687eadc38aa414693fa4ac6f8d91db82b768c2dd600b02",
    ("linux", "1.5.28"): "ac7c7ffdd49aad6a38cf7c71177782c29d2e8d6d7c7508951ba8674cca3dfb16",
    ("win32", "1.5.29"): "1e6bc614f11310a6c6e9c6d643d3309f071d7d9f099e7e24c9007f0fea59e88c",
    ("linux", "1.5.29"): "1cb441ddb6f4dd38e8c3a1e1bf1e11b9509da7a2deac5d1e9bba9de27111a608",
    ("win32", "1.5.30"): "5e7a6620d8b46f020381b7e0b39b40eb962714e6c41f603dbb3311085c8efd66",
    ("linux", "1.5.30"): "54665b3dac7445b08a0c2807e6db12de03ff5872e3d3adb59f8a0a8b1ead9c78",
    ("win32", "1.5.31"): "398ebccb80f95b5f181b8217efaa871d32ef98b4675b1d1188327102325e9c8b",
    ("linux", "1.5.31"): "e7d3e36a732ab4feca4021f6443ed154999314ae6674a250c7fee2c8acb05aec",
}


MACHO_CLI_ARCH = {
    bytes.fromhex("cffaedfe07000001"): "x64",
    bytes.fromhex("cffaedfe0c000001"): "arm64",
}


def cli_header(binary):
    with binary.open("rb") as stream:
        return stream.read(8)


def cli_platform(binary):
    header = cli_header(binary)
    if header.startswith(b"MZ"):
        return "win32"
    if header.startswith(b"\x7fELF"):
        return "linux"
    if header in MACHO_CLI_ARCH:
        return "darwin"
    return None


def cli_arch(binary):
    target = cli_platform(binary)
    if target == "win32":
        return pe_arch(binary)
    if target == "linux":
        return elf_arch(binary)
    if target == "darwin":
        return MACHO_CLI_ARCH.get(cli_header(binary))
    return None


def verified_cli_variant(target, version, digest):
    """Select the ABI from the exact executable, independent of the build host."""
    if X64_INPUT_SHA256.get((target, version)) == digest:
        return "x64"
    variants = ("linux", "linux-musl") if target == "linux" else (target,)
    for variant in variants:
        build = ARM64_CLI_BUILDS.get((variant, version))
        if build and build.sha256 == digest:
            return variant
    return None


def identify_foreign_cli(binary, versions):
    """Never execute a foreign OS or CPU's executable to determine its version."""
    target = cli_platform(binary)
    if target not in ("win32", "linux"):
        return None
    if target == sys.platform:
        host = native_architecture("Windows" if target == "win32" else "Linux")
        arch = cli_arch(binary)
        if host == arch or (host == "arm64" and target == "win32" and arch == "x64"):
            return None
    digest = sha256_file(binary)
    for version in versions:
        if verified_cli_variant(target, version, digest):
            return target, version
    raise ValueError(f"跨平台构建需要校验匹配的官方 {' / '.join(versions)} x64 或 ARM64 CLI（Windows、Linux glibc 或 Linux ARM64 musl）。")


def google_login_target(binary, version):
    target = cli_platform(binary)
    if target == "darwin":
        if sys.platform == "darwin" and cli_arch(binary) == "arm64" and version in MACOS_CLI_LAYOUTS:
            return "darwin"
        return None
    if target in ("win32", "linux") and verified_cli_variant(target, version, sha256_file(binary)):
        return target
    return None


def patch_cli(binary, version, target):
    """Apply the versioned layout to the installer's staged copy."""
    if target == "darwin":
        with binary.open("r+b") as stream:
            patch_macos_layout(stream, MACOS_CLI_LAYOUTS[version], CLI_STORAGE_LITERALS)
            patch_macos_cap(stream, MACOS_CLI_CAP_OFFSETS[version])
        subprocess.run(["codesign", "--force", "--sign", "-", "--timestamp=none", str(binary)],
                       check=True, capture_output=True)
        return
    # Verify the staged bytes too. The original may have changed since discovery.
    variant = verified_cli_variant(target, version, sha256_file(binary))
    if not variant:
        raise ValueError("暂存的 CLI 与已核验的官方原件不匹配。")
    with binary.open("r+b") as stream:
        if variant != "x64":
            build = ARM64_CLI_BUILDS[variant, version]
            if target == "win32":
                image = PE64Image(stream, expected_machine=PE_MACHINE_ARM64)
            elif variant == "linux-musl":
                image = StaticElfArm64Image(stream)
            else:
                image = ElfArm64Image(stream)
            patch_arm64_layout(image, build.layout, CLI_STORAGE_LITERALS)
            patch_arm64_cap(image, build.cap_rva)
        else:
            if target == "win32":
                image, layouts, caps, padding = PE64Image(stream), WINDOWS_CLI_LAYOUTS, WINDOWS_CLI_CAP_PATCHES, 0
            else:
                image, layouts, caps, padding = ElfX64Image(stream), LINUX_CLI_LAYOUTS, LINUX_CLI_CAP_PATCHES, 0xCC
            patch_x64_layout(image, layouts[version], empty_byte=padding, literals=CLI_STORAGE_LITERALS)
            patch_x64_cap(image, caps[version], "utils.GetCheckpointConfig")
    if target == "win32":
        strip_pe_signature(binary)
