"""Adapt the Lab desktop copy's native plan/execute handoff for Gemini key mode.

The host records the phase using the model enum. Keep a private executor enum
in history and only alias its catalogue lookup to BYOM. Using 326 for both
roles would prevent enter_plan_mode from finding the planning turn.

The phase tool deep-clones the request before stripping the planner's override.
On that clone only, use the local executor descriptor from vertexModelId, an
unused string in the Gemini REST client. The planner and its review keep their
original config. Native Gemini still ignores unsupported planner overrides.
"""

import hashlib
import struct
from pathlib import Path

from bundle_gemini_env import _image
from bundle_gemini_layouts import ARM64, LAYOUTS, X64


def _arm_branch(source, target):
    delta = target - source
    if delta % 4 or not -(1 << 27) <= delta < (1 << 27):
        raise ValueError("Gemini executor branch outside ARM64 range")
    return struct.pack("<I", 0x14000000 | ((delta >> 2) & 0x3FFFFFF))


def _x64_jump(source, target):
    return b"\xe9" + struct.pack("<i", target - source - 5)


# Both adapters are leaf code: no stack changes, calls or allocations. Preserve
# the existing Go safe points. The first gcWriteBarrier1 becomes gcWriteBarrier3
# to register the old override pointer and both sides of the string assignment.
# The native second barrier still clears the completion override.
def _arm_edits(pad, lookup, execution, wrapper):
    code = bytearray(ARM64)
    load = lookup + 0x2C
    code[0x18:0x1C] = _arm_branch(pad + 0x18, load + 4)
    code[0x114:0x118] = _arm_branch(pad + 0x114, execution + 0x50)
    barrier = struct.unpack_from("<I", wrapper, 0x44)[0]
    return [
        (pad, code),
        (load, _arm_branch(load, pad)),
        (execution + 0x44, struct.pack("<I", barrier + 0x20 // 4)),
        (execution + 0x48, _arm_branch(execution + 0x48, pad + 0x1C)),
        (execution + 0x4C, _arm_branch(execution + 0x4C, pad + 0x38)),
    ]


def _x64_edits(pad, lookup, execution, wrapper):
    code = bytearray(X64)
    load = lookup + 0x36
    code[0x12:0x17] = _x64_jump(pad + 0x12, load + 7)
    code[0x114:] = _x64_jump(pad + 0x114, execution + 0x44)
    barrier = struct.unpack_from("<i", wrapper, 0x33)[0]
    # Shift the no-barrier branch destination by two bytes to fit both jumps.
    # The adapter restores RCX from RDX in place of the displaced planner load.
    return [
        (pad, code),
        (load, _x64_jump(load, pad) + b"\x90\x90"),
        (execution + 0x2D, b"\x0e"),
        (execution + 0x33, struct.pack("<i", barrier + 0x40)),
        (execution + 0x37, _x64_jump(execution + 0x37, pad + 0x17)),
        (execution + 0x3C, _x64_jump(execution + 0x3C, pad + 0x36) + b"\x90" * 3),
    ]


def _verified_function(image, layout):
    start, size, digest = layout
    data = image.read_rva(start, size)
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"unexpected Gemini executor function at {start:#x}")
    return data


def patch_gemini_executor(binary_path, platform, arch, version):
    layout = LAYOUTS.get((platform, arch, version))
    if not layout:
        raise ValueError(f"unsupported Gemini executor layout: {platform} {arch} {version}")
    pad, lookup, execution = layout
    with Path(binary_path).open("r+b") as stream:
        image = _image(stream, platform, arch)
        _verified_function(image, lookup)
        wrapper = _verified_function(image, execution)
        build = _arm_edits if arch == "arm64" else _x64_edits
        edits = build(pad, lookup[0], execution[0], wrapper)
        size = len(edits[0][1])
        fill = b"\xcc" if (platform, arch) == ("win32", "x64") else b"\0"
        if platform == "win32" and not image.has_file_backed_range(image.executable_sections, pad, pad + size):
            raise ValueError("Gemini executor padding is outside file-backed executable sections")
        if image.read_rva(pad, size) != fill * size:
            raise ValueError("Gemini executor alignment padding is occupied")
        if platform == "win32":
            image.ensure_section_mapped(pad, size)
        for rva, data in edits:
            image.write_rva(rva, data)
