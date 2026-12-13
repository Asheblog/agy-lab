"""Patch the copied language server's bundled renderer at build time."""

import mmap
import re
import shutil
import struct
import subprocess
import zlib
from pathlib import Path

from renderer_gemini import patch_gemini_models
from renderer_roles import patch_source as patch_orchestrator, replace_one


def inject_powertools_scope_bridge(source):
    node = shutil.which("node")
    if not node:
        raise RuntimeError("Node.js is required to build the Powertools renderer bridge")
    result = subprocess.run(
        [node, str(Path(__file__).with_name("powertools_scope_bridge.mjs"))],
        input=source.encode("utf-8"), capture_output=True,
    )
    if result.returncode:
        detail = result.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"Powertools renderer bridge failed: {detail or result.returncode}")
    return result.stdout.decode("utf-8")


def patch_source(source, *, powertools_scope_bridge=False, local_gemini=False):
    source = patch_orchestrator(source)
    if local_gemini:
        source = patch_gemini_models(source)
    # Keep the native account preference and local switch; only default an absent value to on.
    source = replace_one(
        source, r'(?<![\w$])([\w$]+\?\.get\("contextUsageIndicatorEnabled"\))==="true"',
        r'(\1??"true")==="true"', "context and quota indicator default",
    )
    if '"data-testid":"context-usage-indicator"' in source:
        source = replace_one(
            source,
            r'(\{asChild:!0\})(,[\w$]+\.createElement\([\w$]+,\{[^}]{0,160}'
            r'"data-testid":"context-usage-indicator")',
            r'{asChild:!0,openOnHover:!0,delay:250,closeDelay:150}\2',
            "context and quota indicator hover",
        )
    # With no provider usage the host may estimate the full pre-projection history.
    # Suppress an impossible fraction and never expose the internal checkpoint limit.
    if 'a.estimatedTokensUsed' in source and 'a.maxContextTokens' in source:
        budget = Path(__file__).resolve().parents[1] / "lab" / "executor-budget.cjs"
        decoder = budget.read_text(encoding="utf-8").split("module.exports")[0]
        source = replace_one(
            source, r'var c=a\.estimatedTokensUsed,d=a\.maxContextTokens;a=a\.tokenGroups',
            lambda _: decoder + 'var c=a.estimatedTokensUsed,d=agyLabExecutorBudget(a.maxContextTokens);'
            'if(d!==a.maxContextTokens&&c>d)return;a=a.tokenGroups',
            "executor context indicator",
        )
    return inject_powertools_scope_bridge(source) if powertools_scope_bridge else source


def find_renderer(binary):
    local_matches = list(re.finditer(rb"PK\x03\x04.{26}main\.js", binary, re.S))
    if len(local_matches) != 1:
        raise RuntimeError("Embedded renderer local ZIP entry was not unique")
    local = local_matches[0].start()
    flags, method = struct.unpack_from("<HH", binary, local + 6)
    crc, size, raw_size = struct.unpack_from("<III", binary, local + 14)
    name_length, extra_length = struct.unpack_from("<HH", binary, local + 26)
    if flags != 0 or method != 8:
        raise RuntimeError("Embedded renderer ZIP layout is unsupported")

    data_start = local + 30 + name_length + extra_length
    entries = []
    position = data_start + size
    while True:
        position = binary.find(b"PK\x01\x02", position)
        if position < 0:
            break
        if binary[position + 46:position + 53] == b"main.js":
            if struct.unpack_from("<III", binary, position + 16) == (crc, size, raw_size):
                entries.append(position)
        position += 4
    if len(entries) != 1:
        raise RuntimeError("Embedded renderer central ZIP entry was not unique")
    central = entries[0]
    local_offset = struct.unpack_from("<I", binary, central + 42)[0]
    archive_start = local - local_offset
    end = binary.find(b"PK\x05\x06", central)
    if end < 0:
        raise RuntimeError("Embedded renderer ZIP directory is incomplete")
    central_size, central_offset = struct.unpack_from("<II", binary, end + 12)
    if end - central_size - central_offset != archive_start:
        raise RuntimeError("Embedded renderer ZIP offsets are inconsistent")
    return local, central, data_start, size


def patch_desktop_renderer(binary_path, platform, arch, version, *, powertools_scope_bridge=False):
    # The local Hub owns the key setting. SSH and WSL servers do not get a desktop REST client.
    local_gemini = version in ("2.38.0", "2.39.0", "2.40.0")
    if local_gemini:
        from bundle_gemini_env import patch_gemini_env
        from bundle_gemini_exec import patch_gemini_executor
        patch_gemini_env(binary_path, platform, arch, version)
        patch_gemini_executor(binary_path, platform, arch, version)
    return patch_renderer(binary_path, powertools_scope_bridge=powertools_scope_bridge, local_gemini=local_gemini)


def patch_renderer(binary_path, *, powertools_scope_bridge=False, local_gemini=False):
    """Patch the embedded renderer in place and return the patched source."""
    with Path(binary_path).open("r+b") as stream:
        with mmap.mmap(stream.fileno(), 0) as binary:
            local, central, data_start, size = find_renderer(binary)
            source = zlib.decompress(binary[data_start:data_start + size], -15).decode("utf-8")
            patched = patch_source(source, powertools_scope_bridge=powertools_scope_bridge, local_gemini=local_gemini)
            updated = patched.encode("utf-8")
            compressor = zlib.compressobj(level=9, wbits=-15)
            compressed = compressor.compress(updated) + compressor.flush()
            if len(compressed) > size:
                raise RuntimeError("Patched renderer no longer fits in the language server")
            metadata = struct.pack("<III", zlib.crc32(updated), len(compressed), len(updated))
            binary[local + 14:local + 26] = metadata
            binary[central + 16:central + 28] = metadata
            binary[data_start:data_start + size] = compressed + bytes(size - len(compressed))
    return patched
