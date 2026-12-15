#!/usr/bin/env python3
"""Build the Windows AGY Lab directory from verified local inputs."""

import argparse
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

from bundle_base import (
    ANTIGRAVITY_2360_ASAR_SHA256, ANTIGRAVITY_2370_ASAR_SHA256, ANTIGRAVITY_2380_ASAR_SHA256,
    ANTIGRAVITY_2390_ASAR_SHA256, ANTIGRAVITY_2400_ASAR_SHA256, ANTIGRAVITY_2411_ASAR_SHA256,
    ANTIGRAVITY_2390_UNPACKED_TREE_SHA256, ANTIGRAVITY_UNPACKED_TREE_SHA256,
    DEFAULT_CHECKSUMS, DISPLAY_NAME, PROJECT_ROOT, WSL_HELPER_FILES,
    assert_ui_exclusive, bundle_chinese, bundle_powertools, extract_zip_safely,
    find_asar, install_lab, patch_preload_powertools, run, sha256_file, tree_sha256,
    verified_electron_archive, write_build_info,
)
from bundle_binary import elf_arch
from bundle_context import patch_context_cap
from bundle_linux_server import bundle_linux_servers
from bundle_login import patch_login, pe_arch, strip_pe_signature
from bundle_source_check import source_asar_hash_hint, source_component_hash_hint
from renderer_patch import patch_desktop_renderer


LOCAL_APP_DATA = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
DEFAULT_SOURCE = LOCAL_APP_DATA / "Programs" / "antigravity"
DEFAULT_ARCHIVE = PROJECT_ROOT / "build" / "source" / "electron-v44.9.1-win32-x64.zip"
DEFAULT_OUTPUT = PROJECT_ROOT / "dist" / DISPLAY_NAME
EXPECTED_ELECTRON_VERSION = "44.9.1"
WINDOWS_HELPER_SHA256 = json.loads((PROJECT_ROOT / "lab" / "windows-helper-hashes.json").read_text(encoding="utf-8"))
# Digests recorded from installation trees produced by signature-valid Google LLC
# NSIS installers. The installed executables themselves are unsigned, so these
# hashes are the build-time provenance boundary together with the exact patch anchors.
WINDOWS_INPUT_SHA256 = {
    "2.35.1": {
        "app.asar": "9f0aad7274795d7fbde04931d96b348dcfc5f3d81d7373e6b70aeb09307442df",
        "bin/language_server.exe": "73ce9a2405b455a93d1f13db2ae555da50406110217a349b6dd85c377fbdb9d1",
    },
    "2.35.2": {
        "app.asar": "e057115571cf5085406d20f2427a5afac272b712ec84332c7157da0113d4b2d0",
        "bin/language_server.exe": "fcdf7454007c6edc8162e601628c28cc1e6f575be849f329bb864c41ba6e6b02",
    },
    "2.36.0": {
        "app.asar": ANTIGRAVITY_2360_ASAR_SHA256,
        "bin/language_server.exe": "a8895eeba5c358b02ef369ce239e334aa4627b2a4e95763497b5242e098ebdee",
    },
    "2.37.0": {
        "app.asar": ANTIGRAVITY_2370_ASAR_SHA256,
        "bin/language_server.exe": "777e6d1cce5c93a9802d6dd47d708e330bbe1526cbc0b6a57db2b3cc0bf3023c",
    },
    "2.38.0": {
        "app.asar": ANTIGRAVITY_2380_ASAR_SHA256,
        "bin/language_server.exe": "4faa9277c25164c81036012c6aa1c8ebfa49e1aa482f51a0ba64cd5ef0bf9fd4",
    },
    "2.39.0": {
        "app.asar": ANTIGRAVITY_2390_ASAR_SHA256,
        "bin/language_server.exe": "967e455eb334c50c37c213663dd805c78ddbf530f46c47c3ab16931541927f7c",
    },
    "2.40.0": {
        "app.asar": ANTIGRAVITY_2400_ASAR_SHA256,
        "bin/language_server.exe": "9120f81fc34ad378eabe75d378384c25397c9d8c1a58cc0de1538afad9e49489",
    },
    "2.41.1": {
        "app.asar": ANTIGRAVITY_2411_ASAR_SHA256,
        "bin/language_server.exe": "2785daf651946782e1831d1ca6e4ad27ade7ce709c6a31a6cdfd430d3259f9e8",
    },
}
WINDOWS_ARM64_INPUT_SHA256 = {
    "2.39.0": {
        "app.asar": ANTIGRAVITY_2390_ASAR_SHA256,
        "bin/language_server.exe": "c1f5199b0c2c0260ad9ea231be51f20d6f050344c60c07a6331ba892abb251b3",
    },
    "2.40.0": {
        "app.asar": ANTIGRAVITY_2400_ASAR_SHA256,
        "bin/language_server.exe": "e085df637f406fe0c30182abda092be5bd073d4b3ccaf766f8882d449cdd1935",
    },
    "2.41.1": {
        "app.asar": ANTIGRAVITY_2411_ASAR_SHA256,
        "bin/language_server.exe": "1040e54b487821d914c77b82e2ee54526c6821c1cfe49978bef950d6ebee0eb2",
    },
}
# The updater uses this same inventory to wait for all native helpers before rebuilding.
for _version, _architectures in WINDOWS_HELPER_SHA256.items():
    for _arch, _helpers in _architectures.items():
        _inputs = {"x64": WINDOWS_INPUT_SHA256, "arm64": WINDOWS_ARM64_INPUT_SHA256}[_arch]
        _inputs[_version].update({f"bin/{name}": digest for name, digest in _helpers.items()})

WINDOWS_UNPACKED_TREE_SHA256 = {
    "2.35.1": ANTIGRAVITY_UNPACKED_TREE_SHA256,
    "2.35.2": ANTIGRAVITY_UNPACKED_TREE_SHA256,
    "2.36.0": ANTIGRAVITY_UNPACKED_TREE_SHA256,
    "2.37.0": ANTIGRAVITY_UNPACKED_TREE_SHA256,
    "2.38.0": ANTIGRAVITY_UNPACKED_TREE_SHA256,
    "2.39.0": ANTIGRAVITY_2390_UNPACKED_TREE_SHA256,
    "2.40.0": ANTIGRAVITY_2390_UNPACKED_TREE_SHA256,
    "2.41.1": ANTIGRAVITY_2390_UNPACKED_TREE_SHA256,
}


def installer_metadata(installer):
    command = (
        "$ErrorActionPreference = 'Stop';"
        "$item = Get-Item -LiteralPath $env:AGY_INSTALLER_PATH;"
        "$signature = Get-AuthenticodeSignature -LiteralPath $item.FullName;"
        "$subject = ''; if ($signature.SignerCertificate) { $subject = $signature.SignerCertificate.Subject };"
        "[pscustomobject]@{"
        "Status=$signature.Status.ToString();"
        "Subject=$subject;"
        "ProductVersion=$item.VersionInfo.ProductVersion"
        "} | ConvertTo-Json -Compress"
    )
    result = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", command],
        env={**os.environ, "AGY_INSTALLER_PATH": str(installer)},
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise RuntimeError("Unable to inspect the Antigravity installer signature: " + result.stderr.strip())
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError("PowerShell returned unrecognized installer signature metadata") from error


def has_google_llc_subject(subject):
    return re.search(r"(?:^|,\s*)O=Google LLC(?=,|$)", subject) is not None


def validate_installer(installer, version):
    metadata = installer_metadata(installer)
    subject = metadata.get("Subject") or ""
    if metadata.get("Status") != "Valid" or not has_google_llc_subject(subject):
        raise RuntimeError(
            "The Antigravity installer must have a valid Google LLC signature "
            f"(status={metadata.get('Status')!r}, subject={subject!r})"
        )
    product_version = (metadata.get("ProductVersion") or "").strip()
    if product_version != version:
        raise RuntimeError(f"Installer version {product_version!r} does not match installed Antigravity {version!r}")


def detect_source_arch(source):
    server = source / "resources" / "bin" / "language_server.exe"
    return pe_arch(server) if server.is_file() else "x64"


def identify_source_version(source):
    arch = detect_source_arch(source)
    inputs = WINDOWS_INPUT_SHA256 if arch == "x64" else WINDOWS_ARM64_INPUT_SHA256
    archive = source / "resources" / "app.asar"
    archive_digest = sha256_file(archive)
    versions = [version for version, hashes in inputs.items() if hashes["app.asar"] == archive_digest]
    if len(versions) != 1:
        raise RuntimeError(
            f"resources\\app.asar does not match a supported official Windows {arch} SHA-256\n"
            + source_asar_hash_hint(archive, inputs, archive_digest)
        )
    return versions[0]


def identify_verified_source(source):
    resources = source / "resources"
    version = identify_source_version(source)
    arch = detect_source_arch(source)
    inputs = WINDOWS_INPUT_SHA256 if arch == "x64" else WINDOWS_ARM64_INPUT_SHA256
    expected = inputs[version]
    for relative, expected_hash in expected.items():
        if relative == "app.asar":
            continue
        path = resources.joinpath(*relative.split("/"))
        display_path = relative.replace("/", "\\")
        if not path.is_file():
            raise RuntimeError(f"Missing official input file: resources\\{display_path}")
        actual = sha256_file(path)
        if actual != expected_hash:
            raise RuntimeError(
                f"resources\\{display_path} SHA-256 mismatch: "
                f"expected {expected_hash}, found {actual}\n"
                + source_component_hash_hint()
            )
    bin_dir = resources / "bin"
    key_bin_files = sorted(
        item.name for item in bin_dir.iterdir()
        if item.is_file() and item.suffix.lower() in {".exe", ".cmd", ".bat", ".ps1", ".js"}
    )
    expected_bin_files = sorted(
        relative.split("/", 1)[1] for relative in expected if relative.startswith("bin/")
    )
    if key_bin_files != expected_bin_files:
        raise RuntimeError(
            "resources\\bin contains unexpected or missing key executable files: "
            f"expected {expected_bin_files}, found {key_bin_files}"
        )
    unpacked = resources / "app.asar.unpacked"
    if not unpacked.is_dir():
        raise RuntimeError("Missing official input directory: resources\\app.asar.unpacked")
    unpacked_digest = tree_sha256(unpacked)
    expected_unpacked_digest = WINDOWS_UNPACKED_TREE_SHA256[version]
    if unpacked_digest != expected_unpacked_digest:
        raise RuntimeError(
            "resources\\app.asar.unpacked SHA-256 tree mismatch: "
            f"expected {expected_unpacked_digest}, found {unpacked_digest}\n"
            + source_component_hash_hint()
        )
    return version


def copy_tree(source, target):
    target.mkdir(parents=True, exist_ok=True)
    for item in source.iterdir():
        destination = target / item.name
        if item.is_dir():
            shutil.copytree(item, destination, symlinks=False, dirs_exist_ok=True)
        else:
            shutil.copy2(item, destination)


def read_app_version(app_root):
    package_file = app_root / "package.json"
    package = json.loads(package_file.read_text(encoding="utf-8"))
    return package.get("version")


def build(
    source, archive, checksums, output, installer=None, zh_project=None, linux_server=None, ssh=True,
    powertools_project=None, *, wsl_helpers=True, linux_server_arm64=None,
):
    assert_ui_exclusive(zh_project is not None, powertools_project is not None)
    source = source.resolve(strict=True)
    checksums = checksums.resolve(strict=True)
    output = output.resolve()
    if installer is not None:
        installer = installer.resolve(strict=True)
    if zh_project is not None:
        zh_project = zh_project.resolve(strict=True)
    if powertools_project is not None:
        powertools_project = powertools_project.resolve(strict=True)
    servers = {}
    for source_server in (linux_server, linux_server_arm64):
        if source_server is None:
            continue
        source_server = Path(source_server).resolve(strict=True)
        server_arch = elf_arch(source_server)
        if server_arch in servers:
            raise ValueError(f"duplicate Linux server architecture: {server_arch}")
        servers[server_arch] = source_server
    dist = (PROJECT_ROOT / "dist").resolve()
    if not output.is_relative_to(dist):
        raise RuntimeError("The preview directory must be built inside the project's dist directory")
    if output.exists():
        raise RuntimeError(f"Output already exists: {output}")
    if not (source / "Antigravity.exe").is_file():
        raise RuntimeError("The source must be an installed Windows Antigravity directory")
    original_resources = source / "resources"
    original_server = original_resources / "bin" / "language_server.exe"
    if not original_server.is_file():
        raise RuntimeError("The source is missing resources\\bin\\language_server.exe")
    arch = detect_source_arch(source)
    if archive is None:
        archive = PROJECT_ROOT / "build" / "source" / f"electron-v{EXPECTED_ELECTRON_VERSION}-win32-{arch}.zip"
    archive = archive.resolve(strict=True)

    verified_electron_archive(archive, checksums)
    asar = find_asar()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".agy-preview-build-", dir=output.parent) as temporary:
        scratch = Path(temporary)
        app_root = scratch / "app"
        version = identify_verified_source(source)
        run(*asar, "extract", original_resources / "app.asar", app_root)
        package_version = read_app_version(app_root)
        if package_version != version:
            raise RuntimeError(f"app.asar package version {package_version!r} does not match verified source {version!r}")
        if installer is not None:
            validate_installer(installer, version)

        staged = scratch / f"{output.name}.staging"
        electron_extract = scratch / "electron"
        electron_extract.mkdir()
        extract_zip_safely(archive, electron_extract)
        electron_version_file = electron_extract / "version"
        electron_version = electron_version_file.read_text(encoding="ascii").strip()
        if electron_version not in {EXPECTED_ELECTRON_VERSION, "v" + EXPECTED_ELECTRON_VERSION}:
            raise RuntimeError(f"Expected Electron {EXPECTED_ELECTRON_VERSION}, found {electron_version!r}")
        copy_tree(electron_extract, staged)
        electron_exe = staged / "electron.exe"
        if not electron_exe.is_file():
            raise RuntimeError("Electron archive does not contain electron.exe")
        host_arch = pe_arch(electron_exe)
        if host_arch != arch:
            raise RuntimeError(f"Electron architecture {host_arch} does not match Antigravity architecture {arch}")
        electron_exe.rename(staged / f"{DISPLAY_NAME}.exe")

        resources = staged / "resources"
        resources.mkdir(parents=True, exist_ok=True)
        default_app = resources / "default_app.asar"
        if default_app.exists():
            default_app.unlink()
        (resources / "bin").mkdir(parents=True, exist_ok=True)
        inputs = WINDOWS_INPUT_SHA256 if arch == "x64" else WINDOWS_ARM64_INPUT_SHA256
        for relative in inputs[version]:
            if relative.startswith("bin/"):
                shutil.copy2(original_resources / relative, resources / relative)

        # A portable x64 build can run under emulation on Windows ARM64. The
        # runtime selects the server that matches the chosen WSL distro.
        wsl_nat = wsl_helpers and bool(servers)
        install_lab(app_root, PROJECT_ROOT / "lab", ssh=ssh, wsl_nat=wsl_nat)
        if servers:
            bundle_linux_servers(servers, version, resources, app_root,
                                 powertools_scope_bridge=powertools_project is not None)
        package_file = app_root / "package.json"
        package = json.loads(package_file.read_text(encoding="utf-8"))
        package["productName"] = "AGY Lab"
        package_file.write_text(json.dumps(package, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

        server = resources / "bin" / "language_server.exe"
        patch_login(server, platform="windows", arch=arch, version=version)
        patch_context_cap(server, platform="windows", arch=arch, version=version)
        renderer_source = patch_desktop_renderer(
            server, "win32", arch, version, powertools_scope_bridge=powertools_project is not None,
        )
        if zh_project is not None:
            bundle_chinese(zh_project, renderer_source, scratch, app_root, server=server)
        if powertools_project is not None:
            bundle_powertools(powertools_project, renderer_source, scratch, app_root)
            patch_preload_powertools(app_root)
        strip_pe_signature(server)
        write_build_info(
            app_root,
            antigravity_version=version,
            platform_name="win32",
            arch=arch,
            electron_version=EXPECTED_ELECTRON_VERSION,
            zh=zh_project is not None,
            powertools=powertools_project is not None,
            ssh=ssh,
            wsl=wsl_nat and all((PROJECT_ROOT / "lab" / name).is_file() for name in WSL_HELPER_FILES),
            google_import=(app_root / "dist" / "lab" / "google-oauth-client.json").is_file(),
        )
        unpack_icon = ("--unpack", "icon.ico") if (app_root / "icon.ico").is_file() else ()
        run(*asar, "pack", app_root, resources / "app.asar", "--unpack-dir", "node_modules/chrome-devtools-mcp",
            *unpack_icon)
        staged.rename(output)
    print(f"Built {output}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, default=DEFAULT_SOURCE)
    parser.add_argument("--electron-archive", type=Path)
    parser.add_argument("--electron-checksums", type=Path, default=DEFAULT_CHECKSUMS)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument(
        "--installer",
        type=Path,
        help="optional official Antigravity Windows installer whose Google LLC signature is also verified",
    )
    parser.add_argument("--zh", type=Path, help="antigravity-zh checkout whose Chinese UI is built into the copy")
    parser.add_argument("--powertools", type=Path, help="agy-powertools checkout built into the copy (mutually exclusive with --zh)")
    parser.add_argument(
        "--linux-server", "--wsl-server", dest="linux_server", type=Path,
        help="official Linux x64 language server of the same version; enables WSL workspaces and SSH hosts",
    )
    parser.add_argument("--linux-server-arm64", type=Path,
                        help="official Linux ARM64 language server of the same version")
    parser.add_argument("--no-ssh", dest="ssh", action="store_false", help="build without SSH remote hosts")
    parser.add_argument("--no-wsl-helpers", dest="wsl_helpers", action="store_false",
                        help="do not include WSL integration helpers when bundling a server for SSH")
    arguments = parser.parse_args()
    build(
        arguments.source,
        arguments.electron_archive,
        arguments.electron_checksums,
        arguments.output,
        arguments.installer,
        arguments.zh,
        arguments.linux_server,
        arguments.ssh,
        arguments.powertools,
        wsl_helpers=arguments.wsl_helpers, linux_server_arm64=arguments.linux_server_arm64,
    )


if __name__ == "__main__":
    main()
