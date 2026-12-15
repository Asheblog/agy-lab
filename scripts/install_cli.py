#!/usr/bin/env python3
"""Install the independent Antigravity Lab terminal command."""

import argparse
import json
import os
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bundle_cli import cli_arch, google_login_target, identify_foreign_cli, patch_cli  # noqa: E402

SUPPORTED_CLI_VERSIONS = ("1.5.16", "1.5.25", "1.5.26", "1.5.27", "1.5.28", "1.5.29", "1.5.30", "1.5.31")
SUPPORTED_CLI_VERSION = SUPPORTED_CLI_VERSIONS[-1]
PRODUCT = "Antigravity Lab CLI"
PROJECT_ROOT = Path(__file__).resolve().parents[1]
STAGING_PREFIX = ".agy-cli-install-"
INSTALL_LOCK = ".agy-cli-install.lock"
LAUNCHER = PROJECT_ROOT / "lab" / "cli-launcher.cjs"


def default_install_dir():
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "AGY Lab CLI"
    if sys.platform == "win32":
        return Path(os.environ["LOCALAPPDATA"]) / "AGY Lab CLI"
    data = os.environ.get("XDG_DATA_HOME")
    return (Path(data) if data else Path.home() / ".local" / "share") / "agy-lab"


def default_bin_dir():
    if sys.platform == "win32":
        return Path(os.environ["LOCALAPPDATA"]) / "agy-lab" / "bin"
    return Path.home() / ".local" / "bin"


def find_executable(requested, name):
    result = str(requested.expanduser()) if requested else shutil.which(name)
    if not result or not Path(result).is_file():
        raise RuntimeError(f"找不到 {name}。请先安装它或指定其路径。")
    return Path(os.path.abspath(result))


def check_node(node):
    result = subprocess.run([str(node), "--version"], capture_output=True, text=True, timeout=10, check=True)
    version = result.stdout.strip().lstrip("v").split(".")
    if not version[0].isdigit() or int(version[0]) < 22:
        raise RuntimeError("agy-lab 需要 Node.js 22 或更新版本。")


def check_cli(source, expected_version=None):
    # --version runs with an empty user profile, not the user's authenticated CLI state.
    with tempfile.TemporaryDirectory(prefix="agy-lab-version-") as temporary:
        env = {
            "HOME": temporary, "USERPROFILE": temporary, "APPDATA": temporary,
            "LOCALAPPDATA": temporary, "XDG_CONFIG_HOME": temporary,
            "TEMP": temporary, "TMP": temporary, "TMPDIR": temporary,
            "PATH": os.environ.get("PATH", ""), "AGY_CLI_DISABLE_AUTO_UPDATE": "true",
        }
        if "SYSTEMROOT" in os.environ:
            env["SYSTEMROOT"] = os.environ["SYSTEMROOT"]
        result = subprocess.run([str(source), "--version"], cwd=temporary, env=env,
                                capture_output=True, text=True, timeout=10, check=True)
    version = result.stdout.strip()
    if expected_version is not None:
        if version != expected_version:
            raise RuntimeError(f"补丁后的 agy 版本异常：预期 {expected_version!r}，检测到 {version!r}。")
    elif version not in SUPPORTED_CLI_VERSIONS:
        raise RuntimeError(f"目前支持 agy {' / '.join(SUPPORTED_CLI_VERSIONS)}，检测到 {version!r}。")
    return version


def entry_text(node, launcher, windows):
    if windows:
        def batch_path(value):
            text = str(value)
            if any(char in text for char in '"\r\n'):
                raise RuntimeError("安装路径含有无法用于命令脚本的字符。")
            return text.replace("%", "%%")

        node_path, launcher_path = batch_path(node), batch_path(launcher)
        lines = [f"@rem {PRODUCT}", "@echo off"]
        if not (node_path.isascii() and launcher_path.isascii()):
            # Batch reads UTF-8 paths in the console's code page. Restore the user's
            # code page before Node starts so the interactive session keeps its encoding.
            lines += [
                "setlocal DisableDelayedExpansion",
                'set "AGY_LAB_SAVED_CP="',
                "for /f \"tokens=2 delims=:.\" %%C in ('chcp') do set \"AGY_LAB_SAVED_CP=%%C\"",
                "chcp 65001 >nul",
                f'set "AGY_LAB_NODE_PATH={node_path}"',
                f'set "AGY_LAB_LAUNCHER_PATH={launcher_path}"',
                "if defined AGY_LAB_SAVED_CP chcp %AGY_LAB_SAVED_CP% >nul",
            ]
            node_path, launcher_path = "%AGY_LAB_NODE_PATH%", "%AGY_LAB_LAUNCHER_PATH%"
        return "\r\n".join([*lines, f'"{node_path}" "{launcher_path}" %*', "exit /b %errorlevel%", ""])
    return f"#!/bin/sh\n# {PRODUCT}\nexec {shlex.quote(str(node))} {shlex.quote(str(launcher))} \"$@\"\n"


def portable_entry_text(windows):
    if windows:
        return f"@rem {PRODUCT}\r\n@echo off\r\nnode \"%~dp0cli-launcher.cjs\" %*\r\nexit /b %errorlevel%\r\n"
    return f'#!/bin/sh\n# {PRODUCT}\nexec node "$(dirname "$0")/cli-launcher.cjs" "$@"\n'


REQUIRE = re.compile(r"""\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)""")
BUILTINS = {"buffer", "child_process", "crypto", "events", "fs", "http", "https", "os",
            "path", "process", "readline", "stream", "string_decoder", "url", "util", "zlib"}


def cli_modules(launcher):
    """Collect local dependencies needed by the CLI, excluding desktop-only modules."""
    root = launcher.parent.resolve()
    pending = [launcher.resolve()]
    files = {}
    while pending:
        current = pending.pop()
        if not current.is_relative_to(root):
            raise RuntimeError("CLI 模块必须位于同一源码目录。")
        relative = Path("cli-launcher.cjs") if current == launcher.resolve() else current.relative_to(root)
        if relative in files:
            continue
        if not current.is_file():
            raise RuntimeError(f"缺少 CLI 模块：{relative}")
        files[relative] = current
        for dependency in REQUIRE.findall(current.read_text(encoding="utf-8")):
            if dependency.startswith("./") or dependency.startswith("../"):
                candidate = (current.parent / dependency).resolve()
                if not candidate.suffix:
                    candidate = candidate.with_suffix(".cjs")
                pending.append(candidate)
            elif not dependency.startswith("node:") and dependency not in BUILTINS:
                raise RuntimeError(f"CLI 包含不支持的模块依赖：{dependency}")
    return files


def is_owned_entry(file, windows):
    with file.open("r", encoding="utf-8") as stream:
        first = stream.readline().rstrip("\r\n")
        if windows:
            return first == f"@rem {PRODUCT}"
        return first == "#!/bin/sh" and stream.readline().rstrip("\r\n") == f"# {PRODUCT}"


def check_existing(cli_dir, entry, windows):
    marker = cli_dir / "install.json"
    existing = {}
    if marker.is_symlink():
        raise RuntimeError(f"无法覆盖未知目录：{cli_dir}")
    if marker.exists():
        with marker.open(encoding="utf-8") as stream:
            existing = json.load(stream)
        if existing.get("product") != PRODUCT:
            raise RuntimeError(f"无法覆盖未知目录：{cli_dir}")
    elif cli_dir.exists() and any(path.name != INSTALL_LOCK and not path.name.startswith(STAGING_PREFIX)
                                 for path in cli_dir.iterdir()):
        # An interrupted first install may leave its lock and staging directory.
        raise RuntimeError(f"无法覆盖未知目录：{cli_dir}")
    if entry and os.path.lexists(entry) and (entry.is_symlink() or not entry.is_file() or not is_owned_entry(entry, windows)):
        raise RuntimeError(f"命令已存在，已保留：{entry}")
    return existing


def read_lab_version():
    package_file = PROJECT_ROOT / "package.json"
    if not package_file.is_file():
        return None
    try:
        version = json.loads(package_file.read_text(encoding="utf-8")).get("version")
    except (OSError, UnicodeError, ValueError):
        return None
    return version.strip() if isinstance(version, str) and version.strip() else None


def require_non_downgrade(version, installed_version):
    current = tuple(map(int, installed_version.split(".")))
    incoming = tuple(map(int, version.split(".")))
    if incoming < current:
        raise RuntimeError(f"原地更新不能将 agy {installed_version} 降为 {version}。"
                           "请为 --source 指定同版本或更新的受支持版本；如需降级，请手动重装。")


@contextmanager
def lock_installation(cli_dir):
    cli_dir.mkdir(parents=True, exist_ok=True)
    descriptor = os.open(cli_dir / INSTALL_LOCK, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(descriptor, "r+b") as stream:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(stream.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX)
        yield
    # Closing the descriptor releases the lock. Keep the file so all callers lock the same inode.


def update_install_options(cli_dir, bin_dir):
    marker = cli_dir / "install.json"
    if marker.is_symlink() or not marker.is_file():
        raise RuntimeError(f"找不到已安装的 agy-lab 记录：{marker}")
    existing = json.loads(marker.read_text(encoding="utf-8"))
    if existing.get("product") != PRODUCT:
        raise RuntimeError(f"无法更新未知目录：{cli_dir}")
    installed_version = existing.get("version")
    if not isinstance(installed_version, str) or not re.fullmatch(r"[0-9]+(?:\.[0-9]+)+", installed_version):
        raise RuntimeError(f"无法确认已安装的 agy 版本：{marker}")

    expected_lab = os.environ.get("AGY_LAB_CLI_UPDATE_FROM_VERSION")
    if expected_lab is not None and expected_lab != (existing.get("labVersion") or ""):
        raise RuntimeError("下载更新期间已安装的 AGY Lab CLI 版本发生变化。请重新运行 agy-lab update。")
    portable = bool(existing.get("portable")) and bin_dir is None
    saved_bin = existing.get("binDir")
    target_bin = (bin_dir or (Path(saved_bin) if isinstance(saved_bin, str) and saved_bin else default_bin_dir()))
    return installed_version, portable, target_bin.expanduser().resolve()


def inspect_install_source(source, node, launcher_source, allow_foreign):
    foreign_match = identify_foreign_cli(source, SUPPORTED_CLI_VERSIONS)
    foreign = foreign_match is not None
    target, version = foreign_match if foreign else (None, None)
    if foreign and not allow_foreign:
        raise RuntimeError("不同平台的 CLI 只能用 --output 构建为独立目录。")
    check_node(node)
    if not foreign:
        version = check_cli(source)
        target = google_login_target(source, version)
    return foreign, target, version, cli_modules(launcher_source)


def check_install_destination(cli_dir, entry, windows, fresh_portable):
    if fresh_portable and cli_dir.exists() and any(path.name != INSTALL_LOCK for path in cli_dir.iterdir()):
        raise RuntimeError(f"构建目录必须为空：{cli_dir}")
    return check_existing(cli_dir, entry, windows)


def install(source, cli_dir, bin_dir, node, launcher_source=LAUNCHER, *, portable=False, installed_version=None,
            update=False):
    cli_dir = cli_dir.resolve()
    source = source.resolve()
    if source == cli_dir or cli_dir in source.parents:
        raise RuntimeError("请选择原版 agy，不能将 Lab 副本作为安装源。")
    if update and not (cli_dir / "install.json").is_file():
        raise RuntimeError(f"找不到已安装的 agy-lab 记录：{cli_dir / 'install.json'}")
    windows = sys.platform == "win32"
    entry = None if update or portable else bin_dir / ("agy-lab.cmd" if windows else "agy-lab")
    fresh_portable = portable and installed_version is None and not update
    # A directory without our lock must pass the ownership check before creating one.
    # If another installer is still publishing, check its completed state after taking the existing lock.
    if not (cli_dir / INSTALL_LOCK).is_file():
        check_install_destination(cli_dir, entry, windows, fresh_portable)
    source_info = inspect_install_source(source, node, launcher_source, allow_foreign=fresh_portable)
    with lock_installation(cli_dir):
        if update:
            installed_version, portable, bin_dir = update_install_options(cli_dir, bin_dir)
        return install_locked(source, cli_dir, bin_dir, node, portable, installed_version, source_info)


def install_locked(source, cli_dir, bin_dir, node, portable, installed_version, source_info):
    foreign, target, version, modules = source_info
    windows = (target or sys.platform) == "win32"
    executable = cli_dir / "bin" / ("agy.exe" if windows else "agy")
    launcher = cli_dir / "cli-launcher.cjs"
    marker = cli_dir / "install.json"
    command = "agy-lab.cmd" if windows else "agy-lab"
    entry = None if portable else bin_dir / command
    existing = check_install_destination(cli_dir, entry, windows, portable and installed_version is None)
    if installed_version is not None:
        installed_version = existing.get("version") or installed_version
        # The official binary can change between the updater's version probe and this install.
        require_non_downgrade(version, installed_version)
    if installed_version is not None and existing.get("googleLogin") is True and target is None:
        raise RuntimeError("原地更新不能移除现有的 Google 登录能力。"
                           "请为 --source 指定支持 Google 登录的官方 agy。")
    source_arch = cli_arch(source)
    if installed_version is not None and executable.is_file():
        installed_arch = cli_arch(executable)
        if installed_arch and source_arch != installed_arch:
            raise RuntimeError(f"原地更新不能更换 CLI 架构。请用 --source 指定 {installed_arch} 官方原件。")
    if entry:
        bin_dir.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=STAGING_PREFIX, dir=cli_dir))
    pending_entry = None
    installed = []
    keep_staging = False
    try:
        staged_executable = staging / executable.name
        shutil.copy2(source, staged_executable)
        staged_executable.chmod(staged_executable.stat().st_mode | stat.S_IXUSR)
        if cli_arch(staged_executable) != source_arch:
            raise RuntimeError("安装期间 CLI 原件架构已变化，请重新安装。")
        if target:
            patch_cli(staged_executable, version, target)
        if not foreign:
            check_cli(staged_executable, expected_version=version)
        staged_modules = staging / "modules"
        staged_modules.mkdir()
        module_targets = []
        for relative, module in modules.items():
            staged_module = staged_modules / relative
            staged_module.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(module, staged_module)
            module_targets.append((staged_module, cli_dir / relative))
        staged_command = staging / "command"
        with staged_command.open("w", encoding="utf-8", newline="") as stream:
            stream.write(portable_entry_text(windows))
        staged_command.chmod(0o755)
        staged_marker = staging / "marker"
        metadata = {
            "product": PRODUCT,
            "version": version,
            "googleLogin": target is not None,
            "portable": bool(portable),
        }
        if source_arch:
            metadata["arch"] = source_arch
        lab_version = read_lab_version()
        if lab_version:
            metadata["labVersion"] = lab_version
        if entry:
            metadata["binDir"] = str(bin_dir)
        staged_marker.write_text(json.dumps(metadata) + "\n", encoding="utf-8")
        targets = [(staged_executable, executable), *module_targets,
                   (staged_command, cli_dir / command), (staged_marker, marker)]
        if entry:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", newline="", delete=False,
                                             prefix=".agy-lab-", dir=bin_dir) as stream:
                pending_entry = Path(stream.name)
                stream.write(entry_text(node, launcher, windows))
            pending_entry.chmod(0o755)
            targets.append((pending_entry, entry))
        for index, (staged, target) in enumerate(targets):
            backup = staging / f"previous-{index}"
            existed = target.exists()
            if existed:
                shutil.copy2(target, backup)
            target.parent.mkdir(parents=True, exist_ok=True)
            os.replace(staged, target)
            installed.append((target, backup if existed else None))
        pending_entry = None
    except (Exception, KeyboardInterrupt) as error:
        failures = []
        for target, backup in reversed(installed):
            try:
                if backup:
                    os.replace(backup, target)
                else:
                    target.unlink()
            except OSError as undo_error:
                failures.append(f"{target}: {undo_error}")
        if failures:
            keep_staging = True
            raise RuntimeError(f"安装失败且回滚未完成，备份保留在 {staging}：{'; '.join(failures)}") from error
        raise
    finally:
        if pending_entry:
            pending_entry.unlink(missing_ok=True)
        if not keep_staging:
            shutil.rmtree(staging)
    return entry or (cli_dir / command)


def interrupt_on_termination():
    """Let closing the terminal or a plain kill run the installer's rollback and cleanup."""
    def interrupt(_signal, _frame):
        raise KeyboardInterrupt

    for name in ("SIGTERM", "SIGHUP"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), interrupt)


def main():
    interrupt_on_termination()
    parser = argparse.ArgumentParser(description="安装独立的 agy-lab 终端命令")
    parser.add_argument("--source", type=Path, help="官方 agy 可执行文件；默认从 PATH 查找")
    parser.add_argument("--node", type=Path, help="Node.js 可执行文件；默认从 PATH 查找")
    parser.add_argument("--bin-dir", type=Path, help="agy-lab 命令存放目录")
    parser.add_argument("--output", type=Path, help="构建到空目录；该目录可复制到有 Node.js 22 的同平台机器")
    parser.add_argument("--update-dir", type=Path, help="原地更新已安装的 agy-lab CLI 目录")
    args = parser.parse_args()
    try:
        source = find_executable(args.source, "agy").resolve()
        # The command keeps the path as found: package managers replace the versioned target.
        node = find_executable(args.node, "node")
        if sum(bool(flag) for flag in (args.output, args.update_dir)) > 1:
            raise RuntimeError("--output 与 --update-dir 不能同时指定。")
        if args.output and args.bin_dir:
            raise RuntimeError("--output 与 --bin-dir 不能同时指定。")
        if args.update_dir:
            directory = args.update_dir.expanduser().resolve()
            entry = install(source, directory, args.bin_dir, node, update=True)
        else:
            directory = (args.output or default_install_dir()).expanduser().resolve()
            entry = install(source, directory, (args.bin_dir or default_bin_dir()).expanduser().resolve(),
                            node, portable=bool(args.output))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        parser.exit(1, f"安装失败：{error}\n")
    if args.update_dir:
        print(f"已更新：{entry}")
    elif args.output:
        print(f"已构建：{entry}")
        print("可复制目录到同平台的其他机器；运行时需要 Node.js 22 或更新版本。")
    else:
        print(f"已安装：{entry}")
        print("请确保该目录在 PATH 中，然后运行 agy-lab。")


if __name__ == "__main__":
    main()
