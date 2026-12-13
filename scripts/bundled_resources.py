"""Locate the SSH server, Chinese UI, and Agy Powertools resources bundled inside the installer ZIP."""

import hashlib
import json
import os
from pathlib import Path

from bundle_base import PROJECT_ROOT, sha256_file
from bundle_linux_server import (
    BUNDLED_SERVER_ARM64_NAME, BUNDLED_SERVER_NAME, LINUX_ARM64_SERVER_SHA256, LINUX_X64_SERVER_SHA256,
)

BUNDLED_ROOT = Path("bundled")
SSH_SERVER = BUNDLED_ROOT / "linux-server" / BUNDLED_SERVER_NAME
SSH_SERVER_ARM64 = BUNDLED_ROOT / "linux-server" / BUNDLED_SERVER_ARM64_NAME
ZH_ROOT = BUNDLED_ROOT / "zh"
POWERTOOLS_ROOT = BUNDLED_ROOT / "powertools"
MANIFEST = BUNDLED_ROOT / "manifest.json"
ZH_SUBDIRS = ("src", "runtime", "locales")
POWERTOOLS_REQUIREMENTS_PATH = Path(__file__).with_name("powertools-required.json")
POWERTOOLS_REQUIRED = frozenset(json.loads(POWERTOOLS_REQUIREMENTS_PATH.read_text(encoding="utf-8")))
# Reviewed WhiteBr1ck/agy-powertools release snapshots. Pin both the file names
# (before reading unknown additions) and the exact bytes that go in the ZIP.
POWERTOOLS_RELEASE_SHA256 = {
    "2.20.0": (
        "4563ee5f55293417be7cd81f927a64f47e268cd928fee161c5d2a3cbe8147ffc",
        "37a660567731c655a15a992bb51e95fefdd9d9b175d30ecd8db032e024b4ce64",
    ),
    "2.20.3": (
        "4563ee5f55293417be7cd81f927a64f47e268cd928fee161c5d2a3cbe8147ffc",
        "5e153493944c70ab1adcce4d5ba877dde56b0fdeda1fb0c7315b8802a11a50cf",
    ),
    "2.20.5": (
        "5ba79b06d1dc7a0ec7df9741fe8d4cf60ac26c86628b298f96ce1fff053d620c",
        "f11f7d15928c0ed3a54927b15aaf3cd82731e2d26191ca9cdd6f89578792dec8",
    ),
}
LINUX_SERVER_ENV = "AGY_LAB_LINUX_SERVER"
LINUX_SERVER_ARM64_ENV = "AGY_LAB_LINUX_SERVER_ARM64"
ZH_PROJECT_ENV = "AGY_LAB_ZH_PROJECT"
POWERTOOLS_PROJECT_ENV = "AGY_LAB_POWERTOOLS_PROJECT"


def resolve_ssh_server(path=None):
    override = os.environ.get(LINUX_SERVER_ENV)
    if path is None and override:
        path = Path(override)
    if path is None:
        version = max(LINUX_X64_SERVER_SHA256, key=lambda v: tuple(map(int, v.split("."))))
        path = PROJECT_ROOT / "build" / "source" / f"linux-server-{version}" / BUNDLED_SERVER_NAME
        accepted = (LINUX_X64_SERVER_SHA256[version],)
    else:
        accepted = LINUX_X64_SERVER_SHA256.values()
    if not path.is_file():
        raise RuntimeError(f"找不到 Linux x64 语言服务：{path}。请用 --linux-server 指定官方原件。")
    if sha256_file(path) not in accepted:
        raise RuntimeError(f"Linux 语言服务哈希与登记值不符：{path}。请确认文件版本与来源。")
    return path


def resolve_ssh_server_arm64(path=None, *, default_version):
    override = os.environ.get(LINUX_SERVER_ARM64_ENV)
    if path is None and override:
        path = Path(override)
    if path is None:
        if default_version not in LINUX_ARM64_SERVER_SHA256:
            return None
        path = PROJECT_ROOT / "build" / "source" / f"linux-server-{default_version}" / BUNDLED_SERVER_ARM64_NAME
        if not path.is_file():
            return None
        accepted = (LINUX_ARM64_SERVER_SHA256[default_version],)
    else:
        path = Path(path)
        accepted = LINUX_ARM64_SERVER_SHA256.values()
    if not path.is_file():
        raise RuntimeError(f"找不到 Linux ARM64 语言服务：{path}。请用 --linux-server-arm64 指定官方原件。")
    if sha256_file(path) not in accepted:
        raise RuntimeError(f"Linux ARM64 语言服务哈希与登记值不符：{path}。请确认文件版本与来源。")
    return path


def ssh_server_version(path, arch="x64"):
    checksum = sha256_file(path)
    versions = LINUX_X64_SERVER_SHA256 if arch == "x64" else LINUX_ARM64_SERVER_SHA256
    for version, expected in versions.items():
        if checksum == expected:
            return version
    return None


def find_zh_project():
    override = os.environ.get(ZH_PROJECT_ENV)
    candidates = [Path(override)] if override else [
        PROJECT_ROOT.parent / "agy汉化补丁",
        PROJECT_ROOT.parent / "antigravity-zh",
        PROJECT_ROOT / "build" / "source" / "antigravity-zh",
    ]
    for candidate in candidates:
        if all((candidate / name).is_dir() for name in ZH_SUBDIRS):
            return candidate
    return None


def zh_files(project):
    """Yield (source, archive path) for the files the Chinese runtime build needs."""
    for name in ZH_SUBDIRS:
        directory = project / name
        for path in sorted(directory.rglob("*")):
            if path.is_file():
                yield path, ZH_ROOT / name / path.relative_to(directory)


def has_powertools_files(project):
    return all((project / relative).is_file() for relative in POWERTOOLS_REQUIRED)


def find_powertools_project():
    override = os.environ.get(POWERTOOLS_PROJECT_ENV)
    candidates = [Path(override)] if override else [
        PROJECT_ROOT.parent / "agy-powertools",
        PROJECT_ROOT / "build" / "source" / "agy-powertools",
    ]
    for candidate in candidates:
        if has_powertools_files(candidate):
            return candidate
    return None


def powertools_source_paths(project):
    """Enumerate only the upstream source files distributed in the installer."""
    lib = project / "lib"
    for path in (lib, project / "docs"):
        reject_powertools_symlink(path, project)
    candidates = list(lib.rglob("*"))
    candidates.extend(project / name for name in (
        "package.json", "project.json", "LICENSE", "docs/CUSTOM_CSS.md", "docs/SYNC_AGENT.md",
    ))
    for path in candidates:
        if path.name == ".DS_Store":
            continue
        reject_powertools_symlink(path, project)
        if path.is_file():
            yield path.relative_to(project).as_posix()


def reject_powertools_symlink(path, project):
    if path.is_symlink():
        raise RuntimeError(f"Agy Powertools 发布资源不能包含符号链接：{path.relative_to(project)}")


def powertools_inventory_sha256(names):
    return hashlib.sha256(b"".join(name.encode("utf-8") + b"\0" for name in sorted(names))).hexdigest()


def powertools_payload_sha256(payload):
    digest = hashlib.sha256()
    for name, contents in sorted(payload.items()):
        digest.update(name.encode("utf-8") + b"\0")
        digest.update(hashlib.sha256(contents).digest())
    return digest.hexdigest()


def verified_powertools_payload(names, read_file):
    """Return the version and vetted bytes from a source tree or an installer ZIP."""
    missing = POWERTOOLS_REQUIRED.difference(names)
    if missing:
        raise RuntimeError(f"Agy Powertools 缺少构建必需文件：{', '.join(sorted(missing))}")
    package = read_file("package.json")
    try:
        data = json.loads(package)
    except ValueError as error:
        raise RuntimeError("Agy Powertools package.json 无效。") from error
    version = data.get("version") if isinstance(data, dict) else None
    pin = POWERTOOLS_RELEASE_SHA256.get(version) if isinstance(version, str) else None
    if pin is None:
        raise RuntimeError("Agy Powertools 版本未登记，无法打包发布。")
    if powertools_inventory_sha256(names) != pin[0]:
        raise RuntimeError("Agy Powertools 发布资源文件清单与已审查来源不一致。")
    payload = {name: package if name == "package.json" else read_file(name) for name in names}
    if powertools_payload_sha256(payload) != pin[1]:
        raise RuntimeError("Agy Powertools 发布资源 SHA-256 与已审查来源不一致。")
    return version, payload


def read_manifest():
    path = PROJECT_ROOT / MANIFEST
    if not path.is_file():
        return {}
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def bundled_server(version, arch="x64"):
    """Return the bundled server when its architecture and version match."""
    if arch == "x64":
        key, relative = "ssh_server_version", SSH_SERVER
    elif arch == "arm64":
        key, relative = "ssh_server_arm64_version", SSH_SERVER_ARM64
    else:
        raise ValueError(f"unsupported Linux server architecture: {arch!r}")
    if read_manifest().get(key) != version:
        return None
    path = PROJECT_ROOT / relative
    return path if path.is_file() else None
