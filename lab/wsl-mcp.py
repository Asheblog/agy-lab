"""One-way sync a WSL distro's Lab global MCP config from the original app.

The in-distro counterpart of mcp-sync.cjs: Windows cannot safely verify or
replace Linux files/symlinks inside a distro, and the distro may have no Node.
Arguments: the mode ('shared' or 'separate').
Exit codes: 0 applied (prints one JSON summary line to stdout),
2 failed with nothing changed, 3 failed after mutating Lab files.
"""

import errno
import fcntl
import hashlib
import json
import os
import re
import stat
import sys
import uuid

LIMIT = 1024 * 1024
EMPTY_CONFIG = b'{\n  "mcpServers": {}\n}\n'
BACKUP_NAME = "mcp_config.json.lab-local"
EDITED = "Lab 的 MCP 配置在同步期间被修改。为避免覆盖改动，请先移走修改后的 mcp_config.json，再重启 Lab。"
SHA256_RE = re.compile(r"[0-9a-f]{64}")
FILE_GUARDS = getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
READ_FLAGS = os.O_RDONLY | FILE_GUARDS
UNSUPPORTED_LINK = {errno.EXDEV, errno.EPERM, errno.ENOSYS, errno.ENOTSUP, errno.EOPNOTSUPP, errno.EMLINK}

HOME = os.path.expanduser("~")
ORIGINAL_GEMINI = os.path.join(HOME, ".gemini")
LAB_ROOT = os.path.join(HOME, ".agy-lab")
LAB_GEMINI = os.path.join(LAB_ROOT, "gemini")
STATE_FILE = os.path.join(LAB_GEMINI, "mcp-sync-state.json")
LOCK_FILE = os.path.join(LAB_GEMINI, "mcp-sync.lock")


class SyncError(Exception):
    pass


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def is_sha256(value):
    return isinstance(value, str) and bool(SHA256_RE.fullmatch(value))


def errno_label(error):
    code = getattr(error, "errno", None)
    return errno.errorcode.get(code, "OS_ERROR") if code else "OS_ERROR"


def checked_stat(target, label, directory=False):
    try:
        st = os.lstat(target)
    except FileNotFoundError:
        return None
    if stat.S_ISLNK(st.st_mode):
        raise SyncError("{}包含链接，无法访问。".format(label))
    if directory and not stat.S_ISDIR(st.st_mode):
        raise SyncError("{}不是目录。".format(label))
    if not directory and not stat.S_ISREG(st.st_mode):
        raise SyncError("{}不是普通文件。".format(label))
    return st


def read_bounded(fd, label):
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        raise SyncError("{}不是普通文件。".format(label))
    if st.st_size > LIMIT:
        raise SyncError("{}超过 1 MB。".format(label))
    chunks = []
    size = 0
    while size <= LIMIT:
        chunk = os.read(fd, min(65536, LIMIT + 1 - size))
        if not chunk:
            return b"".join(chunks)
        chunks.append(chunk)
        size += len(chunk)
    raise SyncError("{}超过 1 MB。".format(label))


def read_file_no_follow(target, label):
    try:
        fd = os.open(target, READ_FLAGS)
    except FileNotFoundError:
        return None
    except OSError as error:
        if error.errno == errno.ELOOP:
            raise SyncError("{}路径包含链接，无法访问。".format(label))
        raise SyncError("无法读取{}（{}）。".format(label, errno_label(error)))
    try:
        return read_bounded(fd, label)
    finally:
        os.close(fd)


def read_lab_hash(target, label):
    if checked_stat(target, label) is None:
        return None
    try:
        fd = os.open(target, READ_FLAGS)
    except OSError as error:
        if error.errno == errno.ELOOP:
            raise SyncError("{}路径包含链接，无法访问。".format(label))
        raise SyncError("无法读取{}（{}）。".format(label, errno_label(error)))
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise SyncError("{}不是普通文件。".format(label))
        digest = hashlib.sha256()
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                return digest.hexdigest()
            digest.update(chunk)
    finally:
        os.close(fd)


def write_file_atomic(target, data):
    os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)
    temporary = "{}.{}.tmp".format(target, uuid.uuid4())
    fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        try:
            view = memoryview(data)
            written = 0
            while written < len(view):
                written += os.write(fd, view[written:])
        finally:
            os.close(fd)
        os.replace(temporary, target)
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


def strip_jsonc_comments(text):
    out = []
    in_string = False
    escaped = False
    i = 0
    length = len(text)
    while i < length:
        ch = text[i]
        if in_string:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < length and text[i + 1] == "/":
            i += 2
            while i < length and text[i] not in ("\n", "\r"):
                i += 1
            if i < length:
                out.append(text[i])
                i += 1
            continue
        if ch == "/" and i + 1 < length and text[i + 1] == "*":
            close = text.find("*/", i + 2)
            if close < 0:
                raise ValueError("unterminated block comment")
            out.append(" ")
            i = close + 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def strip_trailing_commas(text):
    out = []
    in_string = False
    escaped = False
    prev = ""
    i = 0
    length = len(text)
    while i < length:
        ch = text[i]
        if in_string:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
                prev = '"'
            i += 1
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue
        if ch == "," and prev not in ("", "{", "[", ",", ":"):
            nxt = i + 1
            while nxt < length and text[nxt] in (" ", "\t", "\r", "\n"):
                nxt += 1
            if nxt < length and text[nxt] in ("}", "]"):
                i += 1
                continue
        out.append(ch)
        if ch not in (" ", "\t", "\r", "\n"):
            prev = ch
        i += 1
    return "".join(out)


def reject_json_constant(_value):
    raise ValueError("non-standard JSON constant")


def parse_mcp_config(raw_bytes, label):
    if raw_bytes.startswith(b"\xef\xbb\xbf"):
        raw_bytes = raw_bytes[3:]
    try:
        text = raw_bytes.decode("utf-8")
        standardized = strip_trailing_commas(strip_jsonc_comments(text))
    except (UnicodeDecodeError, ValueError):
        raise SyncError("{}不是有效的 JSON 文件。".format(label))
    if not standardized.strip():
        return EMPTY_CONFIG, 0
    try:
        document = json.loads(standardized, parse_constant=reject_json_constant)
    except ValueError:
        raise SyncError("{}不是有效的 JSON 文件。".format(label))
    if not isinstance(document, dict):
        raise SyncError("{}不是有效的 JSON 文件。".format(label))
    servers = document.get("mcpServers")
    if servers is not None and not isinstance(servers, dict):
        raise SyncError("{}的 mcpServers 不是有效的对象。".format(label))
    return raw_bytes, len(servers) if isinstance(servers, dict) else 0


def lab_config_paths():
    directory = os.path.join(LAB_GEMINI, "config")
    for parent in (LAB_ROOT, LAB_GEMINI, directory):
        checked_stat(parent, "Lab MCP 配置路径", directory=True)
    return os.path.join(directory, "mcp_config.json"), os.path.join(directory, BACKUP_NAME)


def read_state():
    if checked_stat(STATE_FILE, "MCP 同步状态") is None:
        return None
    for parent in (LAB_ROOT, LAB_GEMINI):
        checked_stat(parent, "Lab 数据目录", directory=True)
    raw = read_file_no_follow(STATE_FILE, "MCP 同步状态")
    if raw is None:
        return None
    try:
        state = json.loads(raw.decode("utf-8"), parse_constant=reject_json_constant)
    except (UnicodeDecodeError, ValueError):
        raise SyncError("无法读取MCP 同步状态：JSON 无效。")
    if (not isinstance(state, dict)
            or type(state.get("version")) is not int
            or state.get("version") != 1
            or state.get("managed") is not True
            or not isinstance(state.get("hasBackup"), bool)
            or not all(key in state for key in ("backupSha256", "managedSha256", "pendingSha256"))
            or not (is_sha256(state["backupSha256"]) if state["hasBackup"] else state["backupSha256"] is None)
            or not all(value is None or is_sha256(value)
                       for value in (state["managedSha256"], state["pendingSha256"]))):
        raise SyncError("MCP 同步状态无效。")
    copy_owner = state.get("backupCopy")
    if copy_owner is not None and (
            not state["hasBackup"] or not isinstance(copy_owner, list) or len(copy_owner) != 2
            or any(type(value) is not int or value < 0 for value in copy_owner)):
        raise SyncError("MCP 同步备份记录无效。")
    return state


def write_state(state):
    payload = (json.dumps(state, separators=(",", ":")) + "\n").encode("utf-8")
    write_file_atomic(STATE_FILE, payload)


def read_original_mcp_config():
    directory = os.path.join(ORIGINAL_GEMINI, "config")
    source = os.path.join(directory, "mcp_config.json")
    label = "原版 MCP 配置"
    for parent in (ORIGINAL_GEMINI, directory):
        if checked_stat(parent, "{}路径".format(label), directory=True) is None:
            return None
    if checked_stat(source, label) is None:
        return None
    raw = read_file_no_follow(source, label)
    if raw is None:
        return None
    return parse_mcp_config(raw, label)


def is_managed(digest, state):
    return digest is not None and digest in (state["managedSha256"], state["pendingSha256"])


def backup_is_at_target(state, target_hash, backup_hash):
    return state["hasBackup"] and backup_hash is None and target_hash == state["backupSha256"]


def verify_backup(state, backup_hash):
    if state["hasBackup"] and backup_hash != state["backupSha256"]:
        raise SyncError("MCP 同步备份 {} 缺失或已被修改。".format(BACKUP_NAME))


def file_owner(fd):
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        raise SyncError("MCP 备份路径不是普通文件。")
    return [info.st_dev, info.st_ino]


def append_backup(target, fd):
    source = os.open(target, READ_FLAGS)
    try:
        file_owner(source)
        while True:
            prefix = os.read(fd, 65536)
            if not prefix:
                break
            if os.read(source, len(prefix)) != prefix:
                raise SyncError("MCP 同步备份 {} 已被修改。".format(BACKUP_NAME))
        while True:
            chunk = os.read(source, 65536)
            if not chunk:
                break
            rest = memoryview(chunk)
            while rest:
                rest = rest[os.write(fd, rest):]
        source_mode = os.fstat(source).st_mode & 0o777
        if os.fstat(fd).st_mode & 0o777 != source_mode:
            os.fchmod(fd, source_mode)
    finally:
        os.close(source)


def create_backup(target, backup, state):
    try:
        os.link(target, backup, follow_symlinks=False)
        return
    except OSError as error:
        if error.errno not in UNSUPPORTED_LINK:
            raise
    source = checked_stat(target, "Lab MCP 配置")
    if source is None:
        raise SyncError(EDITED)
    flags = os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_APPEND | FILE_GUARDS
    # An interrupted copy must remain writable even if the local config was read-only.
    fd = os.open(backup, flags, 0o600)
    try:
        write_state({**state, "backupCopy": file_owner(fd)})
        append_backup(target, fd)
    finally:
        os.close(fd)


def resume_backup(target, backup, state, target_hash, backup_hash, mark_mutated):
    owner = state.get("backupCopy") if state else None
    if (not owner or backup_hash is None or backup_hash == state["backupSha256"]
            or target_hash != state["backupSha256"]):
        return backup_hash
    fd = os.open(backup, os.O_RDWR | os.O_APPEND | FILE_GUARDS)
    try:
        if file_owner(fd) != owner:
            return backup_hash
        mark_mutated()
        append_backup(target, fd)
    finally:
        os.close(fd)
    if read_lab_hash(target, "Lab MCP 配置") != target_hash:
        raise SyncError(EDITED)
    return read_lab_hash(backup, "Lab MCP 备份")


def apply_separate(mark_mutated):
    state = read_state()
    target, backup = lab_config_paths()
    if state is None:
        if checked_stat(backup, "Lab MCP 备份") is not None:
            raise SyncError("无法恢复 MCP 配置：存在备份 {}，但缺少对应的同步状态。".format(BACKUP_NAME))
        return {"active": "separate", "sourceStatus": "separate", "serverCount": None}
    target_hash = read_lab_hash(target, "Lab MCP 配置")
    backup_hash = read_lab_hash(backup, "Lab MCP 备份")
    backup_hash = resume_backup(target, backup, state, target_hash, backup_hash, mark_mutated)
    if not backup_is_at_target(state, target_hash, backup_hash):
        verify_backup(state, backup_hash)
        if state["hasBackup"]:
            if target_hash is not None and not is_managed(target_hash, state):
                raise SyncError(EDITED)
            mark_mutated()
            if target_hash == backup_hash and os.path.samefile(backup, target):
                # Backup published, but the shared snapshot was never installed.
                os.unlink(backup)
            else:
                os.replace(backup, target)
        elif is_managed(target_hash, state):
            mark_mutated()
            os.unlink(target)
    mark_mutated()
    try:
        os.unlink(STATE_FILE)
    except FileNotFoundError:
        pass
    return {"active": "separate", "sourceStatus": "separate", "serverCount": None}


def apply_shared(mark_mutated):
    target, backup = lab_config_paths()
    state = read_state()
    source = read_original_mcp_config()
    target_hash = read_lab_hash(target, "Lab MCP 配置")
    backup_hash = read_lab_hash(backup, "Lab MCP 备份")
    backup_hash = resume_backup(target, backup, state, target_hash, backup_hash, mark_mutated)
    payload = source[0] if source is not None else EMPTY_CONFIG
    next_hash = sha256_bytes(payload)

    move_backup = False
    if state is None:
        if backup_hash is not None:
            raise SyncError("无法开启 MCP 同步：未托管的备份 {} 已存在。".format(BACKUP_NAME))
        move_backup = target_hash is not None
        state = {
            "version": 1,
            "managed": True,
            "hasBackup": move_backup,
            "backupSha256": target_hash,
        }
    elif backup_is_at_target(state, target_hash, backup_hash):
        move_backup = True
    else:
        verify_backup(state, backup_hash)
        if target_hash is not None and not is_managed(target_hash, state):
            raise SyncError(EDITED)
        if (target_hash == next_hash
                and state["managedSha256"] == next_hash
                and state["pendingSha256"] is None):
            return {
                "active": "shared",
                "sourceStatus": "synced" if source is not None else "missing",
                "serverCount": source[1] if source is not None else 0,
            }

    mark_mutated()
    pending = {
        **state,
        "managedSha256": target_hash,
        "pendingSha256": next_hash,
    }
    pending.pop("backupCopy", None)
    write_state(pending)
    if move_backup:
        # Publish the old file once. The target can still have this hash if interrupted here.
        create_backup(target, backup, pending)
        verify_backup(state, read_lab_hash(backup, "Lab MCP 备份"))
        if read_lab_hash(target, "Lab MCP 配置") != target_hash:
            raise SyncError(EDITED)
    write_file_atomic(target, payload)
    write_state({
        **pending,
        "managedSha256": next_hash,
        "pendingSha256": None,
    })
    return {
        "active": "shared",
        "sourceStatus": "synced" if source is not None else "missing",
        "serverCount": source[1] if source is not None else 0,
    }


def apply_locked(mode, mark_mutated):
    for parent in (LAB_ROOT, LAB_GEMINI):
        checked_stat(parent, "Lab 数据目录", directory=True)
    os.makedirs(LAB_GEMINI, mode=0o700, exist_ok=True)
    fd = os.open(LOCK_FILE, os.O_CREAT | os.O_RDWR | FILE_GUARDS, 0o600)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise SyncError("MCP 同步锁不是普通文件。")
        fcntl.flock(fd, fcntl.LOCK_EX)
        return apply_shared(mark_mutated) if mode == "shared" else apply_separate(mark_mutated)
    finally:
        # Keep the lock inode so waiting and new processes always lock the same file.
        os.close(fd)


def main(mode):
    mutated = [False]

    def mark_mutated():
        mutated[0] = True

    try:
        if mode not in ("shared", "separate"):
            raise SyncError("MCP 同步模式无效。")
        result = apply_locked(mode, mark_mutated)
    except SyncError as error:
        sys.stderr.buffer.write(str(error).encode("utf-8", "replace"))
        return 3 if mutated[0] else 2
    except OSError as error:
        message = "MCP 配置文件操作失败（{}）。".format(errno_label(error))
        sys.stderr.buffer.write(message.encode("utf-8", "replace"))
        return 3 if mutated[0] else 2
    sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else ""))
