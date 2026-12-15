"""Patch the copied language server's bundled renderer at build time."""

import io
import mmap
import re
import shutil
import struct
import subprocess
import sys
import zipfile
import zlib
from pathlib import Path

from bundle_gemini_layouts import LAYOUTS as GEMINI_LAYOUTS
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
            r'(\{asChild:!0\})(,[\w$]+\.createElement\([\w$]+,\s*\{[^}]{0,160}'
            r'"data-testid":"context-usage-indicator")',
            r'{asChild:!0,openOnHover:!0,delay:250,closeDelay:150}\2',
            "context and quota indicator hover",
        )
    return inject_powertools_scope_bridge(source) if powertools_scope_bridge else source


def _renderer_archive(binary):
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
    if end < 0 or end + 22 > len(binary):
        raise RuntimeError("Embedded renderer ZIP directory is incomplete")
    central_size, central_offset = struct.unpack_from("<II", binary, end + 12)
    if archive_start < 0 or end - central_size - central_offset != archive_start:
        raise RuntimeError("Embedded renderer ZIP offsets are inconsistent")
    return (local, central, data_start, size), archive_start, end + 22


def find_renderer(binary):
    entry, _, _ = _renderer_archive(binary)
    return entry


def read_renderer_catalog(binary_path):
    """Read the English messages from the same embedded ZIP as the patched main.js."""
    with Path(binary_path).open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as binary:
        _, start, end = _renderer_archive(binary)
        archive = io.BytesIO(binary[start:end])
    with zipfile.ZipFile(archive) as bundle:
        name = "i18n/en.json"
        if bundle.namelist().count(name) != 1:
            raise RuntimeError(f"Expected exactly one {name} in the embedded renderer ZIP")
        return bundle.read(name)


def patch_desktop_renderer(binary_path, platform, arch, version, *, powertools_scope_bridge=False):
    # The local Hub owns the key setting. SSH and WSL servers do not get a desktop REST client.
    local_gemini = (platform, arch, version) in GEMINI_LAYOUTS
    if local_gemini:
        from bundle_gemini_env import patch_gemini_env
        from bundle_gemini_exec import patch_gemini_executor
        patch_gemini_env(binary_path, platform, arch, version)
        patch_gemini_executor(binary_path, platform, arch, version)
    return patch_renderer(binary_path, powertools_scope_bridge=powertools_scope_bridge, local_gemini=local_gemini)


def _deflate(data, mem_level, boundaries=()):
    compressor = zlib.compressobj(level=9, wbits=-15, memLevel=mem_level)
    chunks = []
    start = 0
    for end in boundaries:
        chunks.append(compressor.compress(data[start:end]))
        chunks.append(compressor.flush(zlib.Z_BLOCK))
        start = end
    chunks.append(compressor.compress(data[start:]))
    chunks.append(compressor.flush())
    return b"".join(chunks)


def _compression_options(data):
    # Keep existing builds byte-for-byte identical when the original settings fit.
    yield "memLevel=8", _deflate(data, 8)

    # zlib-ng can overflow the fixed ZIP slot. Use smaller blocks and give long
    # encoded assets their own Huffman tables without resetting the dictionary.
    assets = re.finditer(rb"(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{4096,}={0,2}", data)
    boundaries = [pos for match in assets for pos in match.span() if 0 < pos < len(data)]
    if boundaries:
        yield "memLevel=7 (asset blocks)", _deflate(data, 7, boundaries)
    yield "memLevel=7", _deflate(data, 7)


def compress_renderer(data, capacity):
    details = f"Python {sys.version.split()[0]}, zlib {zlib.ZLIB_RUNTIME_VERSION}, slot={capacity} bytes"
    for settings, compressed in _compression_options(data):
        details += f", {settings}: {len(compressed)} bytes"
        if len(compressed) <= capacity:
            print(f"Renderer ZIP: {details}")
            return compressed
    raise RuntimeError(f"Patched renderer no longer fits in the language server ({details})")


def patch_renderer(binary_path, *, powertools_scope_bridge=False, local_gemini=False):
    """Patch the embedded renderer in place and return the patched source."""
    with Path(binary_path).open("r+b") as stream:
        with mmap.mmap(stream.fileno(), 0) as binary:
            local, central, data_start, size = find_renderer(binary)
            source = zlib.decompress(binary[data_start:data_start + size], -15).decode("utf-8")
            patched = patch_source(source, powertools_scope_bridge=powertools_scope_bridge, local_gemini=local_gemini)
            updated = patched.encode("utf-8")
            compressed = compress_renderer(updated, size)
            metadata = struct.pack("<III", zlib.crc32(updated), len(compressed), len(updated))
            binary[local + 14:local + 26] = metadata
            binary[central + 16:central + 28] = metadata
            binary[data_start:data_start + size] = compressed + bytes(size - len(compressed))
    return patched
