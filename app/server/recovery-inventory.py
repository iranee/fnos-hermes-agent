"""仅列出官方 ZIP、计算指纹和写明细伴随记录；绝不解压或导入业务文件。

边界：中央目录 64 MiB / 100000 项，路径总量 16 MiB，目录列表 8 MiB，
伴随记录 64 MiB，日志 UTF-8 1 MiB，单页 1..200。超限明确报错，不截断。
"""
import ctypes
from datetime import datetime, timezone
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import sys
import unicodedata
import uuid
import zipfile

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("inventory_archive_policy", Path(__file__).with_name("backup-archive.py"))
policy = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(policy)

OWNER = "fnos-recovery-inventory-v1"
MAX_ENTRIES = 100000
MAX_RECORD = 64 * 1024 * 1024
MAX_LOG = 1024 * 1024
MAX_REQUEST = 8 * 1024 * 1024
MAX_PATHS = 16 * 1024 * 1024
MAX_FOLDERS = 8 * 1024 * 1024
HASH = re.compile(r"[a-f0-9]{64}\Z")
NOTICE = ("官方 import 仅覆盖归档中对应的业务文件，不删除归档中没有的其他内容；"
          "源码、运行环境、锁、选择器及受保护 token 不恢复。此处仅检查目录和 SHA256，"
          "不代表 CRC、完整性或恢复资格验证通过；恢复前仍须重新校验实际 ZIP。")


class InventoryError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def fail(code, message):
    raise InventoryError(code, message)


# 仅映射策略的固定原因，避免把异常中的路径或文件内容回显给用户。
POLICY_REASONS = {
    "invalid archive path": "归档中的文件名无效",
    "absolute, drive, control or backslash path": "归档包含绝对路径、盘符、控制字符或反斜杠，无法安全映射",
    "non-canonical archive path or traversal": "归档包含非规范路径或上级目录穿越",
    "reserved device path": "归档包含 Windows 保留设备名",
    "destination contains a link/reparse point": "恢复目标路径含链接或重解析点，拒绝写入",
    "destination is special or hard-linked": "恢复目标是特殊文件或硬链接，拒绝写入",
    "missing ZIP end record": "ZIP 缺少结束记录，文件可能损坏或不完整",
    "multi-disk ZIP or trailing/invalid data": "ZIP 为多卷或含尾部无效数据",
    "invalid ZIP64 locator": "ZIP64 定位记录无效",
    "invalid ZIP64 directory": "ZIP64 中央目录无效",
    "central directory limit exceeded": "ZIP 中央目录超过安全上限",
    "invalid central directory": "ZIP 中央目录损坏",
    "central directory entry limit exceeded": "ZIP 中央目录条目超过安全上限",
    "central directory count mismatch": "ZIP 中央目录条目数与声明不符",
}


def policy_error(error):
    if isinstance(error, InventoryError):
        return error
    if isinstance(error, zipfile.BadZipFile):
        return InventoryError("archive-invalid", POLICY_REASONS.get(str(error), "ZIP 文件损坏或不是有效的 ZIP 归档"))
    if isinstance(error, ValueError):
        return InventoryError("archive-invalid", POLICY_REASONS.get(str(error), "归档未通过路径或结构安全检查，无法读取明细"))
    return error


def signature(s):
    # 字符串避免 Node 对 64 位 inode/ns 时间的精度损失；不含读取会变化的 atime。
    return [str(getattr(s, k)) for k in ("st_dev", "st_ino", "st_mode", "st_nlink", "st_size", "st_mtime_ns", "st_ctime_ns")]


def identity(s):
    # libuv 的 Windows dev 是卷序列号低 32 位，Python 3.14 返回完整 64 位。
    return [str(s.st_dev & 0xFFFFFFFF if os.name == "nt" else s.st_dev), str(s.st_ino)]


def matches_path(path_stat, opened_stat):
    # Windows 某些版本 lstat 的 ctime 仍是创建时间，而 fstat 已是 ChangeTime。
    # 句柄与句柄仍比较完整签名；跨路径比较只忽略这一不一致的字段。
    a, b = signature(path_stat), signature(opened_stat)
    return a[:-1] == b[:-1] if os.name == "nt" else a == b


def regular(s, owned=False):
    if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or getattr(s, "st_file_attributes", 0) & 0x400:
        fail("inventory-unsafe", "文件不是独立普通文件，或包含链接/重解析点")
    if owned and os.name != "nt" and s.st_uid != os.geteuid():
        fail("inventory-private", "内部日志请求文件必须由当前应用账户持有")


class Directory:
    """逐层拒绝别名。POSIX 使用目录描述符；Windows 持有禁止删除的目录句柄。"""
    def __init__(self, value):
        if not isinstance(value, str) or not os.path.isabs(value):
            fail("storage-unsafe", "目录必须是绝对路径")
        self.path = Path(os.path.abspath(value))
        self.handles, self.chain, self.fd = [], [], None
        try:
            for item in [*reversed(self.path.parents), self.path]:
                before = item.lstat()
                if not stat.S_ISDIR(before.st_mode) or getattr(before, "st_file_attributes", 0) & 0x400:
                    fail("storage-unsafe", "目录含链接或重解析点")
                if os.name == "nt":
                    from ctypes import wintypes
                    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
                    kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                                                  wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
                    kernel.CreateFileW.restype = wintypes.HANDLE
                    # 共享读写但不共享删除：阻止已核实目录在读写期间被换成别名。
                    handle = kernel.CreateFileW(str(item), 0, 3, None, 3, 0x02200000, None)
                    if handle == ctypes.c_void_p(-1).value:
                        raise ctypes.WinError(ctypes.get_last_error())
                    self.handles.append(handle)
                else:
                    # 祖先只需允许穿过，不应额外要求列目录权限。
                    access = os.O_RDONLY if item == self.path else getattr(os, "O_PATH", os.O_RDONLY)
                    fd = os.open(str(item) if self.fd is None else item.name,
                                 access | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=self.fd)
                    self.handles.append(fd)
                    self.fd = fd
                    if identity(os.fstat(fd)) != identity(before):
                        fail("storage-changed", "目录在打开时已被替换")
                after = item.lstat()
                if identity(after) != identity(before) or not stat.S_ISDIR(after.st_mode) or getattr(after, "st_file_attributes", 0) & 0x400:
                    fail("storage-changed", "目录在打开时已被替换")
                self.chain.append((item, identity(after)))
            if os.path.normcase(os.path.realpath(self.path)) != os.path.normcase(str(self.path)):
                fail("storage-unsafe", "目录不是实际路径")
        except BaseException:
            self.close()
            raise

    def verify(self):
        for item, expected in self.chain:
            s = item.lstat()
            if identity(s) != expected or not stat.S_ISDIR(s.st_mode) or getattr(s, "st_file_attributes", 0) & 0x400:
                fail("storage-changed", "目录已被替换，拒绝读取或发布记录")

    def location(self, name):
        if Path(name).name != name or "/" in name or "\\" in name:
            fail("name-invalid", "文件名不能包含目录")
        return str(self.path / name) if os.name == "nt" else name

    def lstat(self, name):
        return os.stat(self.location(name), dir_fd=self.fd, follow_symlinks=False)

    def open(self, name, flags, mode=0o600):
        return os.open(self.location(name), flags | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0), mode, dir_fd=self.fd)

    def unlink(self, name):
        os.unlink(self.location(name), dir_fd=self.fd)

    def replace(self, source, target):
        os.replace(self.location(source), self.location(target), src_dir_fd=self.fd, dst_dir_fd=self.fd)

    def sync(self):
        if self.fd is not None:
            os.fsync(self.fd)

    def close(self):
        for handle in reversed(self.handles):
            if os.name == "nt":
                kernel = ctypes.WinDLL("kernel32", use_last_error=True)
                kernel.CloseHandle.argtypes = [ctypes.c_void_p]
                kernel.CloseHandle(handle)
            else:
                os.close(handle)
        self.handles = []

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


def open_regular(directory, name, owned=False):
    before = directory.lstat(name)
    regular(before, owned)
    fd = directory.open(name, os.O_RDONLY)
    try:
        actual = os.fstat(fd)
        regular(actual, owned)
        if not matches_path(before, actual):
            fail("inventory-changed", "文件在打开时发生变化")
        return os.fdopen(fd, "rb"), actual
    except BaseException:
        os.close(fd)
        raise


def unchanged(directory, name, stream, before):
    regular(directory.lstat(name))
    if signature(before) != signature(os.fstat(stream.fileno())) or not matches_path(directory.lstat(name), before):
        fail("inventory-changed", "ZIP 或记录在读取期间发生变化，请重新打开详情")
    directory.verify()


def read_json(directory, name, limit, owned=False):
    try:
        stream, before = open_regular(directory, name, owned)
    except FileNotFoundError:
        return None
    with stream:
        if before.st_size > limit:
            fail("inventory-limit", "伴随文件超过允许大小")
        raw = stream.read(limit + 1)
        if len(raw) > limit:
            fail("inventory-limit", "伴随文件超过允许大小")
        unchanged(directory, name, stream, before)
        try:
            result = json.loads(raw)
        except (ValueError, UnicodeError, RecursionError):
            return None
        return result if isinstance(result, dict) else None


def basename(value):
    components = value.split("/") if isinstance(value, str) else []
    leaf = components[-1] if components else ""
    if (len(components) not in (1, 3) or len(components) == 3 and
            (not re.fullmatch(r"[0-9]{4}", components[0]) or not re.fullmatch(r"0[1-9]|1[0-2]", components[1])) or
            not re.fullmatch(r"[^./\\\x00-\x1f\x7f:][^/\\\x00-\x1f\x7f:]*\.zip", leaf, re.I) or len(leaf.encode("utf-8")) > 240):
        fail("name-invalid", "请选择备份根目录或年/月目录中的 ZIP 文件")
    policy.parts(value)
    return value


def pagination(offset, limit):
    if type(offset) is not int or not 0 <= offset <= 9007199254740991 or type(limit) is not int or not 1 <= limit <= 200:
        fail("pagination-invalid", "offset 必须是非负安全整数，limit 必须是 1 到 200 的整数")


def timestamp(value):
    if type(value) in (int, float) and 0 <= value <= 8640000000000000:
        return value
    if isinstance(value, str) and len(value) <= 40:
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            if parsed.tzinfo is not None:
                return value
        except ValueError:
            pass
    return None


def fields(value):
    command, log = value.get("command", ""), value.get("log")
    if not (isinstance(command, str) or isinstance(command, list) and all(isinstance(x, str) for x in command)):
        fail("record-invalid", "command 必须是已脱敏命令字符串或参数列表")
    if len(json.dumps(command, ensure_ascii=False).encode("utf-8")) > 65536:
        fail("inventory-limit", "官方命令记录超过 64 KB")
    if log is not None and not isinstance(log, str):
        fail("record-invalid", "log 必须是后端已脱敏的字符串")
    if len((log or "").encode("utf-8")) > MAX_LOG:
        fail("inventory-limit", "日志超过 1 MB，拒绝截断或标记成功")
    version = value.get("version")
    if version is not None and (not isinstance(version, str) or len(version) > 128 or any(ord(c) < 32 for c in version)):
        fail("record-invalid", "版本字段无效")
    complete = value.get("complete", "unknown")
    if complete is not True and complete is not False and complete not in (None, "unknown"):
        fail("record-invalid", "complete 必须是布尔值或 unknown")
    for key in ("createdAt", "completedAt"):
        if value.get(key) is not None and timestamp(value[key]) is None:
            fail("record-invalid", "时间字段必须是毫秒时间戳或带时区的 ISO 时间")
    return {"createdAt": timestamp(value.get("createdAt")), "completedAt": timestamp(value.get("completedAt")),
            "version": version or "unknown", "complete": complete if type(complete) is bool else "unknown",
            "command": command, "log": log or "", "logAvailable": isinstance(log, str)}


def scan(stream, size, data_root, extra, user_layout=False):
    if user_layout:
        # 对齐协调器默认保护的顶层 token/选择器；不按深层 basename 过滤。
        extra = [*extra, ".backup.lock", ".monitor_token", "monitor.token", "dashboard.token", "webapp.token",
                 "active.json", "source.json", "runtime.json", "selection.json", ".runtime-recovery.json",
                 "source-selection.json", "runtime-selection.json", "install-stamp.json", ".backup-state"]
    # 在 zipfile 分配 ZipInfo 前复用已审查的有界中央目录策略；仅把 open 定向到现有描述符。
    class View:
        def __enter__(self):
            stream.seek(0)
            return stream
        def __exit__(self, *_):
            pass
    # directory_budget 只接受文件名：使用独立函数对象注入 open，绝不改共享策略模块。
    import types
    budget = types.FunctionType(policy.directory_budget.__code__, dict(policy.directory_budget.__globals__, open=lambda *_: View()))
    budget(None, size, dict(policy.LIMITS, entries=MAX_ENTRIES))
    stream.seek(0)
    entries, targets, names, folders = [], {}, set(), {}
    path_bytes, folder_bytes = 0, 0
    with zipfile.ZipFile(stream) as archive:
        members = archive.infolist()
        prefix = policy.detect_prefix([m.filename for m in members])
        for member in members:
            policy.parts(member.orig_filename)
            if member.orig_filename != member.filename or member.filename in names:
                fail("archive-invalid", "归档包含重复名称或 NUL 字符")
            names.add(member.filename)
            if not 0 <= member.file_size <= 9007199254740991:
                fail("inventory-limit", "成员大小超过接口安全整数范围")
            mode = (member.external_attr >> 16) & 0xFFFF
            if stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR) or member.external_attr & 0x400:
                fail("archive-invalid", "归档包含链接、重解析点或特殊文件")
            rel = policy.mapped(member.filename, prefix).rstrip("/")
            path_bytes += len(member.filename.encode("utf-8")) + len(rel.encode("utf-8"))
            if path_bytes > MAX_PATHS:
                fail("inventory-limit", "归档路径总量超过 16 MB")
            if rel:
                policy.parts(rel)
                key = unicodedata.normalize("NFC", rel).casefold()
                if key in targets:
                    fail("archive-invalid", "多个归档条目映射到同一位置")
                targets[key] = member.is_dir()
            blocked = bool(rel) and policy.excluded(rel, extra, user_layout)
            # 官方导入始终跳过 SQLite 侧车及持有中的备份锁，明细不能承诺恢复它们。
            if user_layout and (rel.casefold().endswith((".db-wal", ".db-shm", ".db-journal")) or
                                Path(rel).name.casefold() == ".backup.lock"):
                blocked = True
            restore = bool(rel) and not blocked and not member.is_dir()
            reason = ("受保护项：源码、运行环境、锁、选择器、token 或共享存储，不恢复" if blocked else
                      "目录条目不直接恢复；官方导入按业务文件创建目录" if member.is_dir() or not rel else
                      "官方导入将覆盖此位置的对应业务文件（仍须通过恢复预检）")
            if restore:
                policy.no_links(data_root / rel, data_root)
                parent = rel.rsplit("/", 1)[0] if "/" in rel else "."
                direct = parent
                while True:
                    if parent not in folders:
                        folder_bytes += len(parent.encode("utf-8")) + 32
                        if folder_bytes > MAX_FOLDERS or len(folders) >= MAX_ENTRIES:
                            fail("inventory-limit", "恢复目录列表超过 8 MB 或 100000 项")
                        folders[parent] = 0
                    if parent == direct:
                        folders[parent] += 1
                    if parent == ".":
                        break
                    parent = parent.rsplit("/", 1)[0] if "/" in parent else "."
            try:
                modified = datetime(*member.date_time).isoformat(timespec="seconds")
            except (ValueError, OverflowError):
                modified = None
            entries.append({"path": member.filename, "size": member.file_size, "modifiedAt": modified,
                            "target": rel or ".", "willRestore": restore, "reason": reason})
        for key in targets:
            components = key.split("/")
            for n in range(1, len(components)):
                if targets.get("/".join(components[:n])) is False:
                    fail("archive-invalid", "归档存在文件和目录位置冲突")
    return entries, [{"path": p, "count": count} for p, count in sorted(folders.items())]


def metadata(directory, name, fingerprint, sig, mtime, public_name=None):
    notes = []
    def optional_record(suffix, limit):
        try:
            return read_json(directory, name + suffix, limit)
        except (InventoryError, OSError):
            # 跨应用复制的伴随文件不决定 ZIP 的恢复资格，也不修改其权限。
            notes.append("附加日志或元数据不可读取，已忽略；文件明细仍按 ZIP 实际内容生成。")
            return None
    saved = optional_record(".details.json", MAX_RECORD)
    if saved:
        if (saved.get("owner") == OWNER and saved.get("schema") == 1 and saved.get("name") == name
                and saved.get("fingerprint") == fingerprint and saved.get("archiveSignature") == sig):
            try:
                result = fields(saved)
                result["logAvailable"] = saved.get("logAvailable") is True and isinstance(saved.get("log"), str)
                if not result["logAvailable"]:
                    result["log"] = ""
                source = saved.get("createdAtSource", "record")
                if source not in ("record", "metadata", "file-mtime"):
                    fail("record-invalid", "创建时间来源无效")
                if result["createdAt"] is None:
                    result["createdAt"], source = mtime, "file-mtime"
                return result, source, notes
            except InventoryError:
                notes.append("明细伴随记录格式无效，未采用其日志。")
        else:
            notes.append("ZIP 已变化或明细记录不匹配，旧日志与记录已失效。")
    legacy = optional_record(".json", 1024 * 1024)
    result = fields({})
    source = "file-mtime"
    if legacy and (legacy.get("name") in (None, name, public_name)):
        bound = legacy.get("sha256") == fingerprint
        # 无 hash 的旧元数据只能提供声明的创建时间，不能证明版本或完整性。
        if bound or "sha256" not in legacy:
            value = timestamp(legacy.get("createdAt"))
            if value is not None:
                result["createdAt"], source = value, "metadata"
            if bound:
                try:
                    known = fields({k: legacy.get(k) for k in ("version", "complete", "completedAt")})
                    for key in ("version", "complete", "completedAt"):
                        result[key] = known[key]
                except InventoryError:
                    pass
                notes.append("版本和完整性来自匹配指纹的旧元数据，仅供展示，不作为恢复许可。")
    if result["createdAt"] is None:
        result["createdAt"] = mtime
    return result, source, notes


def save_record(directory, name, value, verify):
    target = name + ".details.json"
    try:
        regular(directory.lstat(target))
    except FileNotFoundError:
        pass
    temporary = ".inventory-" + uuid.uuid4().hex + ".tmp"
    fd = directory.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
    published = False
    try:
        with os.fdopen(fd, "wb") as output:
            if os.name != "nt":
                os.fchmod(output.fileno(), 0o600)
            size = 0
            encoder = json.JSONEncoder(ensure_ascii=False, separators=(",", ":"))
            for chunk in encoder.iterencode(value):
                data = chunk.encode("utf-8")
                size += len(data)
                if size > MAX_RECORD:
                    fail("inventory-limit", "完整明细记录超过 64 MB，未保存日志")
                output.write(data)
            output.flush()
            os.fsync(output.fileno())
        verify()
        try:
            regular(directory.lstat(target))
        except FileNotFoundError:
            pass
        directory.verify()
        directory.replace(temporary, target)
        published = True
        directory.sync()
        verify()
    except BaseException:
        # fsync 或提交后状态校验失败时，不留可被读取为成功的新日志记录。
        if published:
            directory.unlink(target)
        raise
    finally:
        if not published:
            try:
                directory.unlink(temporary)
            except FileNotFoundError:
                pass


def execute(spec):
    public_name = basename(spec.get("name"))
    name = Path(public_name).name
    operation = spec.get("operation")
    if operation not in ("details", "record", "delete"):
        fail("request-invalid", "未知明细操作")
    offset, limit = spec.get("offset", 0), spec.get("limit", 100)
    pagination(offset, limit)
    def verify_anchors():
        for anchor in spec.get("directoryAnchors", []):
            location = Path(anchor["path"])
            if not location.is_absolute():
                fail("storage-unsafe", "目录身份记录必须使用绝对路径")
            s = location.lstat()
            if (identity(s) != anchor["identity"] or not stat.S_ISDIR(s.st_mode)
                    or getattr(s, "st_file_attributes", 0) & 0x400):
                fail("storage-changed", "共享存储或恢复根的目录身份已改变")
    verify_anchors()
    root = Path(spec["dataDir"])
    if not root.is_absolute() or os.path.abspath(root) != str(root):
        fail("storage-unsafe", "恢复根必须是规范绝对路径")
    # 数据目录可丢失；只固定存在的祖先，不创建目录也不依赖内核。
    ancestor = root
    while not ancestor.exists() and not ancestor.is_symlink():
        ancestor = ancestor.parent
    archive_dir = Path(spec["backupDir"]) / Path(public_name).parent
    with Directory(str(archive_dir)) as directory, Directory(str(ancestor)) as data_directory:
        expected = spec.get("directoryIdentity")
        if expected is not None and identity(directory.path.lstat()) != expected:
            fail("storage-changed", "备份目录已被替换")
        stream, before = open_regular(directory, name)
        with stream:
            sig = signature(before)
            if operation == "delete":
                digest = hashlib.sha256()
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
                if digest.hexdigest() != spec.get("fingerprint"):
                    fail("archive-changed", "备份内容已变化，请刷新后重新选择并确认删除")
                companions = []
                for suffix in (".json", ".details.json"):
                    try:
                        s = directory.lstat(name + suffix)
                        regular(s)
                        companions.append((name + suffix, signature(s)))
                    except FileNotFoundError:
                        pass
                unchanged(directory, name, stream, before)
                verify_anchors()
                for companion, expected in companions:
                    if signature(directory.lstat(companion)) != expected:
                        fail("inventory-changed", "伴随记录已变化，未删除备份")
                stream.close()
                directory.verify()
                directory.unlink(name)
                for companion, expected in companions:
                    if signature(directory.lstat(companion)) == expected:
                        directory.unlink(companion)
                directory.sync()
                return {"result": {"name": public_name, "deleted": True}}
            extra = spec.get("protectedPaths", [])
            for item in extra:
                try:
                    policy.parts(item)
                except ValueError as error:
                    raise policy_error(error) from None
            try:
                entries, folders = scan(stream, before.st_size, root, extra, spec.get("userLayout", False))
            except (ValueError, zipfile.BadZipFile) as error:
                raise policy_error(error) from None
            cache = spec.get("cache") or {}
            # Windows 的部分 Python 版本将 ctime 定义为创建时间，不能用它安全缓存写入状态。
            if os.name != "nt" and operation == "details" and cache.get("signature") == sig and HASH.fullmatch(str(cache.get("fingerprint", ""))):
                fingerprint = cache["fingerprint"]
            else:
                stream.seek(0)
                digest = hashlib.sha256()
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
                fingerprint = digest.hexdigest()
            def verify():
                unchanged(directory, name, stream, before)
                data_directory.verify()
                verify_anchors()
            verify()
            mtime = before.st_mtime_ns // 1000000
            if operation == "record":
                with Directory(spec["stateDir"]) as state:
                    if spec.get("stateIdentity") != identity(state.path.lstat()):
                        fail("storage-changed", "日志请求目录已被替换")
                    request = spec.get("request")
                    if not isinstance(request, str) or not re.fullmatch(r"inventory-[a-f0-9-]{36}\.request", request):
                        fail("request-invalid", "请求文件名无效")
                    payload = read_json(state, request, MAX_REQUEST, owned=True)
                    if not payload or payload.get("name") != public_name:
                        fail("record-invalid", "日志请求与备份名称不匹配")
                    info = fields(payload)
                    supplied = payload.get("sha256")
                    if supplied is not None and supplied != fingerprint:
                        fail("fingerprint-mismatch", "调用方提供的 SHA256 与实际 ZIP 不符，日志未保存")
                    source = "record" if info["createdAt"] is not None else "file-mtime"
                    if info["createdAt"] is None:
                        info["createdAt"] = mtime
                    saved = {"schema": 1, "owner": OWNER, "name": name, "sha256": fingerprint, "fingerprint": fingerprint,
                             "archiveSignature": sig, "createdAtSource": source, **info,
                             "entries": entries, "folders": folders, "totalEntries": len(entries),
                             "excludedCount": sum(not e["willRestore"] for e in entries)}
                    save_record(directory, name, saved, verify)
                result = {"name": name, "fingerprint": fingerprint, "logAvailable": info["logAvailable"], "totalEntries": len(entries)}
            else:
                info, source, notes = metadata(directory, name, fingerprint, sig, mtime, public_name)
                if source == "file-mtime":
                    notes.append("创建时间未知，createdAt 使用 ZIP 文件修改时间（非备份创建时间）。")
                elif source == "metadata":
                    notes.append("createdAt 来自旧伴随元数据。")
                if info["version"] == "unknown":
                    notes.append("备份版本未知。")
                if info["complete"] is False:
                    notes.append("该备份标记为不完整，请勿将明细可读视为可恢复。")
                elif info["complete"] == "unknown":
                    notes.append("备份完整性未知。")
                if not info["logAvailable"]:
                    notes.append("未找到与当前 ZIP 绑定的官方命令日志。")
                result = {"name": name, **info, "createdAtSource": source, "restoreRoot": str(root), "folders": folders,
                          "entries": entries[offset:offset + limit], "totalEntries": len(entries),
                          "excludedCount": sum(not e["willRestore"] for e in entries), "offset": offset, "limit": limit,
                          "fingerprint": fingerprint, "notice": NOTICE + "ZIP 条目时间未提供时区。" + "".join(notes)}
            verify()
            result["name"] = public_name
            return {"result": result, "cache": {"signature": sig, "fingerprint": fingerprint}}


def error_response(error):
    error = policy_error(error)
    if isinstance(error, InventoryError):
        return {"code": error.code, "message": str(error)}
    if isinstance(error, OSError):
        reason = errno.errorcode.get(error.errno, "UNKNOWN")
        if error.errno in (errno.EACCES, errno.EPERM):
            code, message = "storage-permission", "应用账户访问备份或明细记录的权限不足，请核对目录与文件权限"
        elif error.errno == errno.ENOENT:
            code, message = "storage-missing", "备份或相关目录已不存在，请刷新备份列表"
        elif error.errno == errno.ENOTDIR:
            code, message = "storage-layout", "备份或恢复目标的目录位置被普通文件占用，请核对路径"
        elif error.errno in (errno.ENOSPC, errno.EDQUOT):
            code, message = "storage-full", "明细记录未能写入，请检查存储空间或配额"
        elif error.errno == errno.EROFS:
            code, message = "storage-readonly", "存储为只读，明细记录未能写入"
        elif error.errno == errno.ELOOP:
            code, message = "storage-unsafe", "路径包含循环或不允许的链接，请核对目录"
        else:
            code, message = "storage-io", "读取备份或写入明细记录失败，请检查存储状态"
        return {"code": code, "message": f"{message}（{reason}）"}
    return {"code": "inventory-internal", "message": "明细处理未完成，不能据此判断 ZIP 已损坏"}


def main():
    if len(sys.argv) != 2 or len(sys.argv[1].encode("utf-8")) > 65536:
        fail("request-invalid", "必须提供有界明细请求")
    spec = json.loads(sys.argv[1])
    print(json.dumps(execute(spec), ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    # -I 会忽略 PYTHONIOENCODING；不能依赖 Windows 控制台代码页。
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        main()
    except Exception as error:
        # 不输出异常里的文件内容、请求、日志或系统路径。
        print(json.dumps({"error": error_response(error)}, ensure_ascii=False))
        sys.exit(1)
