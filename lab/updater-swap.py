#!/usr/bin/env python3
"""Detached cross-platform atomic swap and rollback helper for AGY Lab updates."""

import argparse
import ctypes
import errno
import json
import os
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path


EXIT_TIMEOUT_SECONDS = 25.0
RENAME_TIMEOUT_SECONDS = 20.0
POLL_INTERVAL_SECONDS = 0.2


def pid_running(pid):
    if not isinstance(pid, int) or pid <= 1 or pid == os.getpid():
        return False
    if sys.platform == "win32":
        SYNCHRONIZE = 0x00100000
        WAIT_TIMEOUT = 0x00000102
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(SYNCHRONIZE, False, pid)
        if not handle:
            return False
        try:
            return kernel32.WaitForSingleObject(handle, 0) == WAIT_TIMEOUT
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def wait_for_pids(pids, timeout=EXIT_TIMEOUT_SECONDS):
    deadline = time.monotonic() + timeout
    watched = [pid for pid in pids if isinstance(pid, int) and pid > 1 and pid != os.getpid()]
    while time.monotonic() < deadline:
        if not any(pid_running(pid) for pid in watched):
            return True
        time.sleep(POLL_INTERVAL_SECONDS)
    return not any(pid_running(pid) for pid in watched)


def rename_with_retry(source, destination, timeout=RENAME_TIMEOUT_SECONDS):
    deadline = time.monotonic() + timeout
    last_error = None
    while True:
        try:
            os.rename(source, destination)
            return
        except OSError as error:
            last_error = error
            retryable = error.errno in {errno.EACCES, errno.EPERM, errno.EBUSY} or (
                sys.platform == "win32" and getattr(error, "winerror", None) in {5, 32, 33, 183}
            )
            if not retryable or time.monotonic() >= deadline:
                raise last_error
            time.sleep(POLL_INTERVAL_SECONDS)


def sync_directory(path):
    if os.name != "nt":
        directory = os.open(path, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)


def write_result(result_file, payload):
    path = Path(result_file)
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}-")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            json.dump(payload, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        sync_directory(path.parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


def relaunch_app(relaunch_target, platform_name):
    if not relaunch_target:
        return
    if platform_name == "darwin":
        time.sleep(0.3)
        subprocess.Popen(["open", "-n", str(relaunch_target)], start_new_session=True,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return
    if platform_name == "win32":
        flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        subprocess.Popen([str(relaunch_target)], creationflags=flags, close_fds=True,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return
    subprocess.Popen([str(relaunch_target)], start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def plan_path(value):
    path = Path(value)
    if not path.is_absolute() or not path.name or path.name == "..":
        raise RuntimeError("更新计划必须包含完整路径。")
    # Resolve the parent only. Following a symlink at the leaf would bypass the directory check.
    return path.parent.resolve() / path.name


def directory_identity(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if (not stat.S_ISDIR(info.st_mode) or
            getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise RuntimeError(f"更新路径必须是真实目录：{path}")
    return [str(info.st_dev), str(info.st_ino)]


def validate_paths(target, staged, backup, staging_root, result_file):
    if (not staging_root.name.startswith(".agy-lab-staging-") or
            not backup.name.startswith(".agy-lab-backup-") or
            backup.parent != target.parent or staging_root.parent != target.parent or
            len({target, backup, staging_root}) != 3 or
            staged.parent != staging_root or staged.name not in {"Antigravity Lab", "Antigravity Lab.app"} or
            result_file.name != "last-result.json" or
            any(path in result_file.parents for path in (target, backup, staging_root))):
        raise RuntimeError("更新计划中的安装、暂存或备份路径不合法。")
    directory_identity(staging_root)


def recover_swap(paths, journal, recorded, finish, rename_timeout):
    target, staged, backup = paths
    old, new = recorded["original"], recorded["replacement"]
    installed, pending, saved = map(directory_identity, paths)
    if installed == new and saved == old and pending is None:
        # A user may have saved changes in the backup while recovering the application.
        finish("succeeded", journal=journal, preserve_backup=True)
        return 0
    if installed is None and saved == old:
        rename_with_retry(backup, target, timeout=rename_timeout)
    elif installed != old or saved is not None:
        raise RuntimeError("安装或备份已变化，无法自动恢复。请保留现有目录。")
    finish("rolled_back", journal=journal, detail="上次更新中断，已恢复原安装。")
    return 0


def rollback_failed_swap(target, backup, original, rename_timeout):
    rolled_back = False
    if directory_identity(target) is None and directory_identity(backup) == original:
        rename_with_retry(backup, target, timeout=rename_timeout)
        rolled_back = True
    restored = directory_identity(target) == original and directory_identity(backup) is None
    return rolled_back, restored


def execute_swap(plan, *, relaunch_fn=relaunch_app, exit_timeout=EXIT_TIMEOUT_SECONDS,
                 rename_timeout=RENAME_TIMEOUT_SECONDS, recovery_only=False):
    target = plan_path(plan["target"])
    staged = plan_path(plan["staged"])
    backup = plan_path(plan["backup"])
    staging_root = plan_path(plan["stagingRoot"])
    result_file = plan_path(plan["resultFile"])
    journal = result_file.with_name("swap-progress.json")
    platform_name = plan.get("platform") or sys.platform
    relaunch = plan.get("relaunch")
    pids = plan.get("pids") or []
    base_result = {
        "fromVersion": plan.get("fromVersion"),
        "toVersion": plan.get("toVersion"),
        "target": str(target),
        "staged": str(staged),
        "backup": str(backup),
        "stagingRoot": str(staging_root),
        "finishedAt": int(time.time()),
    }

    def finish(status, *, journal=None, detail=None, preserve_backup=False):
        result = {**base_result, "status": status, "rolledBack": status == "rolled_back"}
        if detail:
            result["error"] = detail
        if status == "succeeded":
            result.update(installedIdentity=directory_identity(target), backupIdentity=directory_identity(backup))
        if preserve_backup:
            result["preserveBackup"] = True
        if journal:
            sync_directory(target.parent)
        write_result(result_file, result)
        if journal:
            journal.unlink(missing_ok=True)
            sync_directory(journal.parent)

    paths = (target, staged, backup)
    names = [str(item) for item in paths]
    validate_paths(target, staged, backup, staging_root, result_file)
    if not recovery_only and not wait_for_pids(pids, timeout=exit_timeout):
        finish("failed", detail="等待旧版进程退出超时，已保留原安装。")
        return 1

    try:
        if journal.exists():
            recorded = json.loads(journal.read_text(encoding="utf-8"))
            if recorded.get("paths") != names:
                raise RuntimeError("发现另一项未完成的更新，请先恢复该更新。")
            return recover_swap(paths, journal, recorded, finish, rename_timeout)
        if recovery_only:
            return 0
        original, replacement, existing_backup = map(directory_identity, paths)
        if original is None or replacement is None or existing_backup is not None:
            raise RuntimeError("当前安装或暂存目录不存在，或备份路径已存在。")
        write_result(journal, {"paths": names, "original": original, "replacement": replacement})
    except Exception as error:
        finish("failed", detail=str(error))
        return 1
    try:
        rename_with_retry(target, backup, timeout=rename_timeout)
        rename_with_retry(staged, target, timeout=rename_timeout)
    except Exception as error:
        rolled_back = False
        message = str(error)
        try:
            rolled_back, restored = rollback_failed_swap(target, backup, original, rename_timeout)
        except Exception as undo_error:
            restored = False
            message += f"；自动回滚失败：{undo_error}（备份位于 {backup}）"
        finish("rolled_back" if rolled_back else "failed", journal=journal if restored else None, detail=message)
        if restored and plan.get("relaunchOnFailure") and relaunch:
            try:
                relaunch_fn(relaunch, platform_name)
            except OSError:
                pass
        return 1

    try:
        staging_root.rmdir()
    except OSError:
        # Leave a nonempty staging directory in place. The new version is already installed.
        pass
    finish("succeeded", journal=journal)
    if relaunch:
        try:
            relaunch_fn(relaunch, platform_name)
        except OSError as error:
            success = json.loads(result_file.read_text(encoding="utf-8"))
            write_result(result_file, {**success, "relaunchError": str(error)})
    return 0


def main():
    parser = argparse.ArgumentParser(description="Swap staged AGY Lab update into place.")
    parser.add_argument("--plan", type=Path, required=True, help="Path to swap-plan.json")
    parser.add_argument("--recover", action="store_true", help="Recover an interrupted swap without starting a new update")
    args = parser.parse_args()
    plan = json.loads(args.plan.read_text(encoding="utf-8"))
    if plan_path(plan["resultFile"]).parent != args.plan.resolve().parent:
        parser.error("The swap result must be in the plan directory.")
    lock_path = args.plan.with_name("swap.lock")
    descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(descriptor, "r+b") as lock:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        sys.exit(execute_swap(plan, recovery_only=args.recover))


if __name__ == "__main__":
    main()
