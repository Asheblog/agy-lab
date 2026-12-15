#!/usr/bin/env python3
"""Build AGY Lab as a standalone app from the verified Electron distribution."""

import argparse
import json
import plistlib
import shutil
import tempfile
from pathlib import Path

from bundle_base import (
    BUNDLE_ID, DEFAULT_CHECKSUMS, DISPLAY_NAME, OFFICIAL_REQUIREMENT, PROJECT_ROOT,
    assert_ui_exclusive, bundle_chinese, bundle_powertools, find_asar, install_lab,
    patch_preload_powertools, run, sign_item,
    verified_electron_archive, write_build_info,
)
from bundle_context import patch_context_cap
from bundle_linux_server import bundle_linux_servers
from bundle_login import MACOS_LAYOUTS, patch_login
from bundle_macos_x64 import MACOS_X64_LAYOUTS, patch_macos_x64_server
from renderer_patch import patch_desktop_renderer


DEFAULT_SOURCE = Path("/Applications/Antigravity.app")
DEFAULT_OUTPUT = PROJECT_ROOT / "dist" / f"{DISPLAY_NAME}.app"
HELPER_VARIANTS = (
    ("", ""),
    (" (GPU)", ".gpu"),
    (" (Plugin)", ".plugin"),
    (" (Renderer)", ".renderer"),
)


def brand_helpers(frameworks, version):
    helpers = []
    for suffix, id_suffix in HELPER_VARIANTS:
        original = f"Electron Helper{suffix}"
        name = f"{DISPLAY_NAME} Helper{suffix}"
        target = (frameworks / f"{original}.app").rename(frameworks / f"{name}.app")
        contents = target / "Contents"
        (contents / "MacOS" / original).rename(contents / "MacOS" / name)
        metadata = contents / "Info.plist"
        info = plistlib.loads(metadata.read_bytes())
        info.update({
            "CFBundleExecutable": name,
            "CFBundleName": name,
            "CFBundleDisplayName": name,
            "CFBundleIdentifier": f"{BUNDLE_ID}.helper{id_suffix}",
            "CFBundleVersion": version,
        })
        metadata.write_bytes(plistlib.dumps(info))
        helpers.append(target)
    return helpers


def macho_arch(path):
    with path.open("rb") as stream:
        header = stream.read(8)
    if header == bytes.fromhex("cffaedfe0c000001"):
        return "arm64"
    if header == bytes.fromhex("cffaedfe07000001"):
        return "x64"
    raise RuntimeError(f"Unsupported Mach-O architecture: {path}")


def brand_app(staged, source_info, version, original_resources):
    contents = staged / "Contents"
    executables = contents / "MacOS"
    (executables / "Electron").rename(executables / DISPLAY_NAME)
    resources = contents / "Resources"
    (resources / "default_app.asar").unlink(missing_ok=True)
    (resources / "electron.icns").unlink(missing_ok=True)
    shutil.copytree(original_resources / "bin", resources / "bin", symlinks=True)
    shutil.copy2(original_resources / "icon.icns", resources / "icon.icns")
    shutil.copy2(original_resources / "Assets.car", resources / "Assets.car")

    metadata = contents / "Info.plist"
    info = plistlib.loads(metadata.read_bytes())
    # The archive manifest in the development distribution describes only default_app.asar.
    info.pop("ElectronAsarIntegrity", None)
    info.pop("LSUIElement", None)
    info.update({
        "CFBundleIdentifier": BUNDLE_ID,
        "CFBundleExecutable": DISPLAY_NAME,
        "CFBundleName": DISPLAY_NAME,
        "CFBundleDisplayName": DISPLAY_NAME,
        "CFBundleShortVersionString": version,
        "CFBundleVersion": version,
        "CFBundleIconFile": "icon.icns",
        "CFBundleURLTypes": [{
            "CFBundleTypeRole": "Editor",
            "CFBundleURLName": DISPLAY_NAME,
            "CFBundleURLSchemes": ["agy-lab"],
        }],
    })
    info.pop("CFBundleIconName", None)
    if "CFBundleIconName" in source_info and (resources / "Assets.car").is_file():
        info["CFBundleIconName"] = source_info["CFBundleIconName"]
    metadata.write_bytes(plistlib.dumps(info))
    return brand_helpers(contents / "Frameworks", version)


def sign_desktop_bundle(app, helpers):
    # Electron's development archives can contain unsigned helpers and
    # linker-signed frameworks. Seal each code object from the inside out.
    framework_dir = app / "Contents" / "Frameworks"
    electron = framework_dir / "Electron Framework.framework" / "Versions" / "Current"
    nested = [
        electron / "Helpers" / name for name in ("app_shim_loader", "chrome_crashpad_handler")
    ]
    nested.extend(sorted((electron / "Libraries").glob("*.dylib")))
    frameworks = sorted(framework_dir.glob("*.framework"))
    for bundle in (*nested, *frameworks, *helpers, app):
        run("codesign", "--force", "--sign", "-", "--timestamp=none", bundle)
    run("codesign", "--verify", "--deep", "--strict", app)


def build(source, archive, checksums, output, zh_project=None, linux_server=None, ssh=True, powertools_project=None,
          *, linux_server_arm64=None):
    assert_ui_exclusive(zh_project is not None, powertools_project is not None)
    if not ssh and (linux_server is not None or linux_server_arm64 is not None):
        raise RuntimeError("Linux servers are only used for SSH hosts on macOS; drop them or --no-ssh")
    source = source.resolve(strict=True)
    linux_servers = [Path(server).resolve(strict=True) for server in (linux_server, linux_server_arm64) if server]
    checksums = checksums.resolve(strict=True)
    output = output.resolve()
    if zh_project is not None:
        zh_project = zh_project.resolve(strict=True)
    if powertools_project is not None:
        powertools_project = powertools_project.resolve(strict=True)
    if not output.is_relative_to((PROJECT_ROOT / "dist").resolve()):
        raise RuntimeError("The preview app must be built inside the project's dist directory")
    if output.exists():
        raise RuntimeError(f"Output already exists: {output}")
    with (source / "Contents" / "Info.plist").open("rb") as stream:
        source_info = plistlib.load(stream)
    version = source_info.get("CFBundleShortVersionString")
    original_resources = source / "Contents" / "Resources"
    original_server = original_resources / "bin" / "language_server"
    arch = macho_arch(original_server)
    layouts = MACOS_LAYOUTS if arch == "arm64" else MACOS_X64_LAYOUTS
    if version not in layouts:
        raise RuntimeError(f"Unsupported Antigravity {version} ({arch}); expected one of {', '.join(layouts)}")
    if archive is None:
        archive = PROJECT_ROOT / "build" / "source" / f"electron-v44.9.1-darwin-{arch}.zip"
    archive = archive.resolve(strict=True)
    run("codesign", "--verify", "--deep", "--strict", "-R", OFFICIAL_REQUIREMENT, source)
    run("codesign", "--verify", "--strict", original_server)
    verified_electron_archive(archive, checksums)
    asar = find_asar()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".agy-preview-build-", dir=output.parent) as temporary:
        scratch = Path(temporary)
        staged = scratch / output.name
        resources = staged / "Contents" / "Resources"
        host_extract = scratch / "electron"
        host_extract.mkdir()
        run("ditto", "-x", "-k", archive, host_extract)
        host = host_extract / "Electron.app"
        host_arch = macho_arch(host / "Contents" / "MacOS" / "Electron")
        if host_arch != arch:
            raise RuntimeError(f"Electron architecture {host_arch} does not match Antigravity architecture {arch}")
        with (host / "Contents" / "Frameworks" / "Electron Framework.framework" / "Resources" / "Info.plist").open("rb") as stream:
            host_info = plistlib.load(stream)
        if host_info.get("CFBundleVersion") != "44.9.1":
            raise RuntimeError("Expected Electron 44.9.1")
        host.rename(staged)
        helpers = brand_app(staged, source_info, version, original_resources)
        app_root = scratch / "app"
        run(*asar, "extract", original_resources / "app.asar", app_root)
        install_lab(app_root, PROJECT_ROOT / "lab", ssh=ssh)
        if linux_servers:
            bundle_linux_servers(linux_servers, version, resources, app_root,
                                 powertools_scope_bridge=powertools_project is not None)
        server = resources / "bin" / "language_server"
        if arch == "x64":
            patch_macos_x64_server(server, version)
        else:
            patch_login(server)
            patch_context_cap(server)
        renderer_source = patch_desktop_renderer(
            server, "darwin", arch, version, powertools_scope_bridge=powertools_project is not None,
        )
        if zh_project is not None:
            bundle_chinese(zh_project, renderer_source, scratch, app_root, server=server)
        if powertools_project is not None:
            bundle_powertools(powertools_project, renderer_source, scratch, app_root)
            patch_preload_powertools(app_root)
        package_file = app_root / "package.json"
        package = json.loads(package_file.read_text(encoding="utf-8"))
        package["productName"] = "AGY Lab"
        package_file.write_text(json.dumps(package, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        write_build_info(
            app_root,
            antigravity_version=version,
            platform_name="darwin",
            arch=arch,
            electron_version="44.9.1",
            zh=zh_project is not None,
            powertools=powertools_project is not None,
            ssh=ssh,
            wsl=False,
            google_import=(app_root / "dist" / "lab" / "google-oauth-client.json").is_file(),
        )
        run(*asar, "pack", app_root, resources / "app.asar", "--unpack-dir", "node_modules/chrome-devtools-mcp")
        sign_item(original_server, server, scratch / "server-entitlements.plist")
        run("codesign", "--verify", "--strict", server)
        sign_desktop_bundle(staged, helpers)
        staged.rename(output)
    print(f"Built {output}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, default=DEFAULT_SOURCE)
    parser.add_argument("--electron-archive", type=Path)
    parser.add_argument("--electron-checksums", type=Path, default=DEFAULT_CHECKSUMS)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--zh", type=Path, help="antigravity-zh checkout whose Chinese UI is built into the copy")
    parser.add_argument("--powertools", type=Path, help="agy-powertools checkout built into the copy (mutually exclusive with --zh)")
    parser.add_argument(
        "--linux-server", type=Path,
        help="official Linux x64 language server of the same version; enables SSH hosts",
    )
    parser.add_argument("--linux-server-arm64", type=Path,
                        help="official Linux ARM64 language server of the same version for SSH hosts")
    parser.add_argument("--no-ssh", dest="ssh", action="store_false", help="build without SSH remote hosts")
    arguments = parser.parse_args()
    build(
        arguments.source, arguments.electron_archive, arguments.electron_checksums, arguments.output,
        arguments.zh, arguments.linux_server, arguments.ssh, arguments.powertools,
        linux_server_arm64=arguments.linux_server_arm64,
    )


if __name__ == "__main__":
    main()
