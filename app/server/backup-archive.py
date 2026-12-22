"""Create private-data ZIPs and validate archives for the official importer."""
from contextlib import closing
import base64
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sqlite3
import time
import tempfile
import struct
import sys
import unicodedata
import zipfile

FORMAT = "hermes-full-zip-v0.23.4"
# Match at every profile root, and conservatively at deeper components too.
BLOCKED = frozenset({
    "kernels", "packaged-kernels", ".hermes-src", ".hermes-current", "hermes-src",
    "hermes-agent", "source", "runtime", ".runtime", "backups", "backup-state", ".backup-state", ".state-db-backups", ".git",
    "python", "python3", ".python", "venv", ".venv", "site-packages", "uv", ".uv",
    # uv hard-links its download cache into the environment, so these files can never be restored over.
    ".uv-cache",
    "node", "node_modules", "__pycache__", ".cache", "cache", ".local", ".config",
    ".tox", ".nox", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".hermes",
    "checkpoints", "browser-profiles", "browser-profile",
})
BLOCKED_NAMES = frozenset({
    ".monitor_token", "monitor.token", "dashboard.token", "webapp.token", "active.json",
    "gateway_state.json", "processes.json", "pyvenv.cfg", "runtime.json", "source.json",
    "selection.json", ".python-version", "uv.lock", "package-lock.json", ".runtime-recovery.json",
    "source-selection.json", "runtime-selection.json", "install-stamp.json",
})
# 上限只挡损坏 ZIP 头里的荒唐声明值，不给正常数据量设门槛；备份、校验和明细读取共用这一份。
LIMITS = {"entries": 10_000_000, "total": 1024**5, "member": 1024**5,
          "ratio": 2000, "reserve": 64 * 1024**2}
# 任意层级的依赖目录：重装即可重建，逐文件打包会让一次备份多出十几万个文件。与官方导出的排除名单一致。
DEPENDENCY_DIRS = frozenset({"node_modules", "site-packages", "venv", ".venv", "__pycache__"})
SQLITE_MAGIC = b"SQLite format 3\x00"
CORE_DATABASES = frozenset({"state.db", "shared-state.db"})
SQLITE_BUSY_CODES = (5, 6)  # SQLITE_BUSY, SQLITE_LOCKED
# Files this small are read whole and re-read while a writer is mid-update.
SETTLE_BYTES = 4 * 1024**2
SNAPSHOT_BUSY_SECONDS = 60
SNAPSHOT_RESTARTS = 20


class SnapshotRestarted(Exception):
    """Another connection wrote the source, so a stepped copy began again."""


class LimitExceeded(ValueError):
    """只含数量和大小，不含路径或文件内容，可原样显示给用户。"""


def readable(size):
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if size < 1024 or unit == "TB":
            return f"{size} B" if unit == "B" else f"{size:.1f} {unit}"
        size /= 1024


def enforce(limits, count=0, total=0, member=0):
    if count > limits["entries"]:
        raise LimitExceeded(f"文件数 {count} 超过上限 {limits['entries']}")
    if member > limits["member"]:
        raise LimitExceeded(f"单个文件 {readable(member)} 超过上限 {readable(limits['member'])}")
    if total > limits["total"]:
        raise LimitExceeded(f"数据总量 {readable(total)} 超过上限 {readable(limits['total'])}")


def parts(name):
    if not isinstance(name, str) or not name or len(name) > 4096:
        raise ValueError("invalid archive path")
    if any(ord(c) < 32 for c in name) or "\\" in name or ":" in name or name.startswith("/"):
        raise ValueError("absolute, drive, control or backslash path")
    result = name.rstrip("/").split("/")
    if any(p in {"", ".", ".."} or p.endswith((" ", ".")) for p in result):
        raise ValueError("non-canonical archive path or traversal")
    if any(re.fullmatch(r"(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?", p) for p in result):
        raise ValueError("reserved device path")
    return result


def detect_prefix(names):
    first = {n.split("/")[0] for n in names if not n.endswith("/") and not n.startswith("_external/")}
    if first & {"hermes", ".hermes"}:
        if len(first) != 1:
            raise ValueError("备份混用了 Hermes 包装目录与平铺资料，无法确定唯一恢复位置")
        return next(iter(first)) + "/"
    return ""


def mapped(name, prefix):
    if name.startswith("_external/"):
        return name[len("_external/"):]
    return name[len(prefix):] if prefix and name.startswith(prefix) else name


def excluded(relative, extra=(), user_layout=False):
    if user_layout:
        lowered = relative.casefold().split("/")
        roots = {"tools", "installs", ".hermes-src", "packaged-kernels", ".backup-state", ".monitor_token",
                 "venv", ".venv", "python", "node", "bin", ".uv-cache", "hermes-src", "hermes-agent",
                 "runtime", ".runtime", "source", "kernels", ".hermes-current"}
        base = 2 if len(lowered) >= 3 and lowered[0] == "profiles" else 0
        root_entry = lowered[base]
        # The kernel's package downloads (XDG_CACHE_HOME is .cache): hard-linked into installs/ and
        # project .venv trees, so they can never be restored over.
        downloads = root_entry in ("cache", ".cache") and lowered[base + 1:base + 2] in (["uv"], ["pnpm"], ["partials"])
        # 官方本机导入记录：导入从不恢复它，备份也不带走。
        import_state = lowered[-2:-1] == ["backups"] and lowered[-1] in {"imports.json", "imports.lock", ".transfer-unfinished"}
        # profiles/<名称> 两级是 profile 自己的名字，不当作依赖目录名。
        dependency = not DEPENDENCY_DIRS.isdisjoint(lowered[2:] if lowered[0] == "profiles" else lowered)
        if root_entry in roots or downloads or import_state or dependency or lowered[-1] in {".backup.lock", "gateway.pid", "cron.pid", "gateway.lock", "processes.json", "gateway_state.json"} or lowered[-1].endswith((".db-wal", ".db-shm", ".db-journal")):
            return True
        return any(relative.casefold() == x.casefold() or relative.casefold().startswith(x.casefold() + "/") for x in extra)
    p = parts(relative)
    lowered = [s.casefold() for s in p]
    if lowered[0] in {"portal-recovery", "lost+found"}:
        return True
    root_entry = lowered[2] if len(lowered) >= 3 and lowered[0] == "profiles" else lowered[0]
    if root_entry in {"installs", "tools", "browser_profiles", "bws_cache.json", "bws_cache.enc.json", "op_cache.json", "photon-sidecar.json"}:
        return True
    if any(s in BLOCKED or s.startswith((".fnos-", ".hermes-runtime", ".hermes-source", ".recovery-")) for s in lowered):
        return True
    if lowered[-1] in BLOCKED_NAMES or lowered[-1].endswith((".lock", ".pid", ".pyc", ".pyo", ".db-wal", ".db-shm", ".db-journal")):
        return True
    # .env remains user data, but source selectors themselves must never return.
    return any(relative.casefold() == x.casefold() or relative.casefold().startswith(x.casefold() + "/") for x in extra)


def no_links(target, root):
    root, target = Path(root), Path(target)
    target.relative_to(root)
    current = root
    for component in (None, *target.relative_to(root).parts):
        if component is not None:
            current = current / component
        try:
            s = current.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(s.st_mode) or getattr(s, "st_file_attributes", 0) & 0x400:
            raise ValueError("destination contains a link/reparse point")
        if not (stat.S_ISDIR(s.st_mode) or stat.S_ISREG(s.st_mode)) or (stat.S_ISREG(s.st_mode) and s.st_nlink != 1):
            raise ValueError("destination is special or hard-linked")


def digest_file(file):
    h = hashlib.sha256()
    with open(file, "rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def regular(file):
    s = Path(file).lstat()
    if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or getattr(s, "st_file_attributes", 0) & 0x400:
        raise ValueError("archive/receipt must be a single regular file")
    return s


def directory_budget(file, size, limits):
    """Bound actual central-directory records BEFORE zipfile allocates ZipInfos."""
    with open(file, "rb") as stream:
        stream.seek(max(0, size - 65557))
        end = stream.read(65557)
        index = end.rfind(b"PK\x05\x06")
        if index < 0 or len(end) - index < 22:
            raise zipfile.BadZipFile("missing ZIP end record")
        _, disk, central_disk, count_disk, count, central_size, offset, comment = struct.unpack("<4s4H2LH", end[index:index + 22])
        end_offset = max(0, size - 65557) + index
        if index + 22 + comment != len(end) or disk or central_disk or count_disk != count:
            raise ValueError("multi-disk ZIP or trailing/invalid data")
        if count == 0xFFFF or central_size == 0xFFFFFFFF or offset == 0xFFFFFFFF:
            if end_offset < 20:
                raise ValueError("invalid ZIP64 locator")
            stream.seek(end_offset - 20)
            locator, disk, record_offset, disks = struct.unpack("<4sLQL", stream.read(20))
            if locator != b"PK\x06\x07" or disk or disks != 1 or record_offset + 56 > end_offset - 20:
                raise ValueError("invalid ZIP64 locator")
            stream.seek(record_offset)
            signature, record_size, _, _, disk, central_disk, count_disk, count, central_size, offset = struct.unpack("<4sQ2H2L4Q", stream.read(56))
            if signature != b"PK\x06\x06" or record_size < 44 or record_offset + 12 + record_size != end_offset - 20 or disk or central_disk or count_disk != count:
                raise ValueError("invalid ZIP64 directory")
            end_offset = record_offset
        enforce(limits, count=count)
        if offset + central_size > end_offset:
            raise ValueError("invalid central directory")
        stream.seek(offset)
        consumed, actual = 0, 0
        while consumed < central_size:
            header = stream.read(46)
            if len(header) != 46 or header[:4] != b"PK\x01\x02":
                raise ValueError("invalid central directory")
            name, extra, comment = struct.unpack("<3H", header[28:34])
            length = 46 + name + extra + comment
            actual += 1
            if actual > count or name > 4096 or consumed + length > central_size:
                raise ValueError("invalid central directory entry")
            consumed += length
            stream.seek(name + extra + comment, 1)
        if actual != count:
            raise ValueError("central directory count mismatch")


def inspect_archive(spec, output=None):
    archive = Path(spec["archive"])
    before = regular(archive)
    root = Path(spec["dataDir"]).resolve(strict=True)
    limits = dict(LIMITS, **spec.get("limits", {}))
    extra = spec.get("protectedPaths", [])
    for item in extra:
        parts(item)
    # HOME and HERMES_HOME are both dataDir in the kernel adapter. This is crucial:
    # root and _external/foo may otherwise appear distinct but overwrite one file.
    directory_budget(archive, before.st_size, limits)
    with zipfile.ZipFile(archive) as z:
        members = z.infolist()
        if not members:
            raise ValueError("empty archive")
        enforce(limits, count=len(members))
        snapshot = spec.get("snapshot", False)
        prefix = detect_prefix([m.filename for m in members])
        if snapshot and output:
            raise ValueError("snapshot verification does not produce an import ZIP")
        targets, all_names, retained = {}, set(), []
        total = linked = 0
        for m in members:
            parts(m.orig_filename)
            if m.orig_filename != m.filename or m.filename in all_names:
                raise ValueError("duplicate or NUL member")
            all_names.add(m.filename)
            mode = (m.external_attr >> 16) & 0xFFFF
            if stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR) or (m.external_attr & 0x400):
                raise ValueError("link or special archive member")
            if m.flag_bits & 1 or m.compress_type not in {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED}:
                raise ValueError("encrypted or unsupported ZIP member")
            if m.file_size > max(m.compress_size, 1) * limits["ratio"]:
                raise ValueError("member expansion limit exceeded")
            total += m.file_size
            enforce(limits, total=total, member=m.file_size)
            rel = (m.filename.removeprefix(prefix) if snapshot else mapped(m.filename, prefix)).rstrip("/")
            if not rel:  # wrapper directory, not an import target
                continue
            parts(rel)
            key = unicodedata.normalize("NFC", rel).casefold()
            if key in targets:
                raise ValueError("duplicate final target")
            targets[key] = m.is_dir()
            if not m.is_dir() and not excluded(rel, extra, spec.get("userLayout", False)):
                if not snapshot:
                    try:
                        no_links(root / rel, root)
                    except ValueError:
                        # 现有目标是链接、硬链接或特殊文件：保留现状不覆盖，其余照常恢复。
                        linked += 1
                        continue
                retained.append((m, rel))
        for key in targets:
            components = key.split("/")
            for n in range(1, len(components)):
                if targets.get("/".join(components[:n])) is False:
                    raise ValueError("file/directory final-target collision")
        if not spec.get("snapshot") and not any(Path(rel).name in {"config.yaml", ".env", "state.db"} for _, rel in retained):
            raise ValueError("not a usable Hermes backup after filtering")
        # HOME 与 HERMES_HOME 相同；统一包装最终相对路径，避免官方再次猜测旧包前缀。
        def output_name(rel):
            return "hermes/" + rel
        if output:
            out = Path(output)
            state = Path(spec["stateDir"]).resolve(strict=True)
            if out.parent.resolve(strict=True) != state or not re.fullmatch(r"backup-[a-f0-9-]+\.zip", out.name):
                raise ValueError("temporary ZIP must be directly inside stateDir")
            no_links(out, state)
            required = total * 2 + before.st_size + limits["reserve"]
            if shutil.disk_usage(state).free < required or shutil.disk_usage(root).free < total * 2 + limits["reserve"]:
                raise ValueError("insufficient free capacity for filtered ZIP and import")
        # CRC-check ALL members, even excluded ones; never treat exit 0 as integrity.
        hashes = {}
        for m in members:
            h, count = hashlib.sha256(), 0
            with z.open(m) as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    count += len(chunk)
                    if count > m.file_size or count > limits["member"]:
                        raise ValueError("actual expansion exceeds declared size")
                    h.update(chunk)
            if count != m.file_size:
                raise ValueError("truncated member")
            if not spec.get("snapshot") and Path(mapped(m.filename, prefix)).name == ".env" and not excluded(mapped(m.filename, prefix), extra, spec.get("userLayout", False)):
                if m.file_size > 1024 * 1024:
                    raise ValueError("dotenv too large to validate source pointers")
                data = z.read(m)
                if re.search(rb"(?m)^\s*(?:export\s+)?(?:HERMES_(?:HOME|INSTALL_ROOT|PYTHON_SRC_ROOT|RUNTIME_DIR)|FNOS_(?:PACKAGE_ROOT|KERNEL_ROOT))\s*=", data):
                    raise ValueError("dotenv contains machine-local source/runtime pointers")
            hashes[m.filename] = h.hexdigest()
        if output:
            made = False
            try:
                fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                made = True
                with os.fdopen(fd, "w+b") as raw:
                    with zipfile.ZipFile(raw, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as outzip:
                        for m, rel in retained:
                            info = zipfile.ZipInfo(output_name(rel), m.date_time)
                            info.compress_type = zipfile.ZIP_DEFLATED
                            info.external_attr = (stat.S_IFREG | 0o600) << 16
                            copied = hashlib.sha256()
                            with z.open(m) as src, outzip.open(info, "w", force_zip64=True) as dst:
                                for chunk in iter(lambda: src.read(1024 * 1024), b""):
                                    copied.update(chunk)
                                    dst.write(chunk)
                            if copied.hexdigest() != hashes[m.filename]:
                                raise ValueError("member changed during filtering")
                    raw.flush()
                    os.fsync(raw.fileno())
            except BaseException:
                if made:
                    Path(output).unlink(missing_ok=True)
                raise
    after = regular(archive)
    if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns):
        raise ValueError("archive changed during preflight")
    result = {"format": FORMAT, "sha256": digest_file(archive), "size": before.st_size,
              "entries": len(members), "files": len(retained), "expandedSize": total,
              "filtered": len([m for m in members if not m.is_dir()]) - len(retained) - linked,
              "linked": linked, "integrity": "crc32+sha256", "prefix": prefix}
    if output:
        result["filteredSha256"] = digest_file(output)
    return result


def create_archive(spec):
    root = Path(spec["dataDir"]).resolve(strict=True)
    state = Path(spec["stateDir"]).resolve(strict=True)
    output = Path(spec["archive"])
    no_links(output.parent, Path(output.anchor))
    if not output.parent.is_dir() or output.exists() or output.is_symlink():
        raise ValueError("备份目标已存在或目录不可用")
    extra = spec.get("protectedPaths", [])
    files, total = [], 0
    # The services keep running: a file that is rewritten, replaced or deleted
    # under the backup is stored as read, or counted here. It never fails the run.
    counts = {"skipped": 0, "changed": 0, "vanished": 0}

    def open_source(file):
        no_links(file.parent, root)
        try:
            stream = os.fdopen(os.open(file, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)), "rb")
        except (FileNotFoundError, NotADirectoryError):
            counts["vanished"] += 1
            return None
        except OSError as error:
            if error.errno != errno.ELOOP:
                raise
            counts["skipped"] += 1
            return None
        if stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            return stream
        stream.close()
        counts["skipped"] += 1
        return None

    def checked_sidecars(file):
        no_links(file, root)
        sidecars = tuple(Path(str(file) + suffix) for suffix in ("-wal", "-shm", "-journal"))
        for sidecar in sidecars:
            no_links(sidecar, root)
        return sidecars

    def scan(folder):
        nonlocal total
        no_links(folder, root)
        sidecars = set()
        try:
            listing = os.scandir(folder)
        except FileNotFoundError:
            return
        with listing as entries:
            # Each base name sorts before its own suffixes. Classify the base
            # first so a live sidecar is never read as a separate source file.
            for entry in sorted(entries, key=lambda entry: os.path.normcase(entry.name)):
                file = Path(entry.path)
                rel = file.relative_to(root).as_posix()
                if file in sidecars or excluded(rel, extra, spec.get("userLayout", False)):
                    continue
                try:
                    s = entry.stat(follow_symlinks=False)
                except FileNotFoundError:
                    counts["vanished"] += 1
                    continue
                if stat.S_ISLNK(s.st_mode) or getattr(s, "st_file_attributes", 0) & 0x400:
                    counts["skipped"] += 1
                elif stat.S_ISDIR(s.st_mode):
                    scan(file)
                elif stat.S_ISREG(s.st_mode):
                    total += s.st_size
                    enforce(LIMITS, count=len(files) + 1, total=total, member=s.st_size)
                    stream = open_source(file)
                    if stream is None:
                        continue
                    with stream:
                        sqlite = stream.read(16) == SQLITE_MAGIC or file.name in CORE_DATABASES
                    if sqlite:
                        sidecars.update(checked_sidecars(file))
                    files.append((file, rel))
                else:
                    counts["skipped"] += 1

    no_links(root, Path(root.anchor))
    no_links(state, Path(state.anchor))
    scan(root)
    if not files:
        raise ValueError("当前私有目录没有可备份的文件")
    if shutil.disk_usage(output.parent).free < total + LIMITS["reserve"]:
        raise ValueError("备份目录剩余空间不足")
    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w+b") as raw, tempfile.TemporaryDirectory(prefix="backup-", dir=state) as tmp:
        expanded, written, live_sidecars = 0, 0, set()

        def snapshot(file, wal, target):
            # Same route as the official exporter. WAL: one step, since a WAL reader never blocks
            # a writer and a stepped copy starts over on every foreign write. Rollback journal:
            # short steps so writers are not held, then one step if they keep restarting the copy.
            busy_until = time.monotonic() + SNAPSHOT_BUSY_SECONDS
            stepped, last = False, None

            def progress(status, remaining, _total):
                nonlocal busy_until, last
                if status & 0xFF in SQLITE_BUSY_CODES:
                    if time.monotonic() > busy_until:
                        raise ValueError("数据库持续被占用，快照超时，备份未完成")
                    return
                busy_until = time.monotonic() + SNAPSHOT_BUSY_SECONDS
                size = target.stat().st_size
                enforce(LIMITS, total=expanded + size, member=size)
                if stepped and last is not None and remaining >= last:
                    raise SnapshotRestarted()
                last = remaining

            with closing(sqlite3.connect(file.as_uri() + "?mode=ro", uri=True, timeout=0)) as live, \
                    closing(sqlite3.connect(target, timeout=5)) as saved:
                restarts = 0 if wal else SNAPSHOT_RESTARTS
                while True:
                    stepped, last = restarts > 0, None
                    try:
                        live.backup(saved, pages=256 if stepped else -1, progress=progress, sleep=0.05)
                        break
                    except SnapshotRestarted:
                        restarts -= 1
                    except sqlite3.OperationalError as error:
                        # sqlite3 retries plain busy itself; extended busy codes surface here.
                        code = getattr(error, "sqlite_errorcode", None)
                        if code is None or code & 0xFF not in SQLITE_BUSY_CODES:
                            raise
                        progress(code, 0, 0)
                        time.sleep(0.1)
                if saved.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                    raise ValueError("数据库快照校验失败")

        def settled(stream):
            data = b""
            for attempt in range(3):
                if attempt:
                    time.sleep(0.05)
                before = os.fstat(stream.fileno())
                stream.seek(0)
                data = stream.read(SETTLE_BYTES)
                after = os.fstat(stream.fileno())
                if len(data) == after.st_size and (before.st_size, before.st_mtime_ns) == (after.st_size, after.st_mtime_ns):
                    return data, True
            return data, False

        def store(archive, stream, rel):
            """Write one open file as a member; False when it was still being written while read."""
            nonlocal expanded
            opened = os.fstat(stream.fileno())
            data, steady = settled(stream) if opened.st_size <= SETTLE_BYTES else (None, True)
            # A larger file is read up to the size it had when opened, so an appended log ends cleanly.
            size = opened.st_size if data is None else len(data)
            expanded += size
            enforce(LIMITS, total=expanded, member=size)
            stamp = time.localtime(opened.st_mtime)[:6]
            info = zipfile.ZipInfo("hermes/" + rel, min(max(stamp, (1980, 1, 1, 0, 0, 0)), (2107, 12, 31, 23, 59, 59)))
            info.compress_type = zipfile.ZIP_DEFLATED
            info._compresslevel = 1
            info.external_attr = (stat.S_IFREG | 0o600) << 16
            with archive.open(info, "w", force_zip64=True) as member:
                if data is not None:
                    if data:
                        member.write(data)
                    return steady
                stream.seek(0)
                left = size
                while left:
                    chunk = stream.read(min(1024 * 1024, left))
                    if not chunk:
                        break
                    left -= len(chunk)
                    member.write(chunk)
            closed = os.fstat(stream.fileno())
            return not left and (opened.st_size, opened.st_mtime_ns) == (closed.st_size, closed.st_mtime_ns)

        with zipfile.ZipFile(raw, "w", zipfile.ZIP_DEFLATED, compresslevel=1, strict_timestamps=False) as archive:
            for index, (file, rel) in enumerate(files):
                if file in live_sidecars:
                    continue
                stream = open_source(file)
                if stream is None:
                    continue
                with stream:
                    head = stream.read(19)
                    if head[:16] != SQLITE_MAGIC and file.name not in CORE_DATABASES:
                        if not store(archive, stream, rel):
                            counts["changed"] += 1
                        written += 1
                        continue
                # Classified again here: a file that became a database after the scan
                # must not have its live sidecars stored as ordinary files further on.
                live_sidecars.update(checked_sidecars(file))
                target = Path(tmp) / f"{index}.db"
                try:
                    snapshot(file, head[18:19] == b"\x02", target)
                except sqlite3.OperationalError:
                    if os.path.lexists(file):
                        raise
                    counts["vanished"] += 1
                    continue
                with open(target, "rb") as saved:
                    store(archive, saved, rel)
                target.unlink()
                written += 1
        if not written:
            raise ValueError("当前私有目录没有可备份的文件")
        raw.flush()
        os.fsync(raw.fileno())
    if os.name != "nt":
        fd = os.open(output.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    return {"files": written, **counts}


def protected_receipt(spec):
    root = Path(spec["dataDir"]).resolve(strict=True)
    result, budget = {}, 16 * 1024**2
    for rel in spec["guardPaths"]:
        parts(rel)
        target = root / rel
        no_links(target.parent, root)
        records = []
        def visit(file):
            nonlocal budget
            if len(records) >= LIMITS["entries"]:
                raise ValueError("protected path entry limit")
            name = file.relative_to(root).as_posix()
            try:
                s = file.lstat()
            except FileNotFoundError:
                records.append([name, "absent"])
                return
            if stat.S_ISLNK(s.st_mode):
                records.append([name, "link", os.readlink(file)])
            elif stat.S_ISDIR(s.st_mode):
                if getattr(s, "st_file_attributes", 0) & 0x400:
                    raise ValueError("protected directory is a reparse point")
                records.append([name, "directory", s.st_mode & 0o777])
                for child in sorted(file.iterdir()):
                    visit(child)
            elif stat.S_ISREG(s.st_mode):
                budget -= s.st_size
                if budget < 0:
                    raise ValueError("protected snapshot exceeds 16 MiB")
                data = file.read_bytes()
                records.append([name, "file", s.st_mode & 0o777, hashlib.sha256(data).hexdigest(), base64.b64encode(data).decode("ascii")])
            else:
                raise ValueError("unsupported protected file")
        visit(target)
        result[rel] = records
    return result


def snapshot_database(spec):
    root = Path(spec["dataDir"])
    no_links(root, root)
    source = root / "state.db"
    if not source.exists() and not source.is_symlink():
        return {"path": None, "reason": "当前没有 state.db"}
    for name in ("state.db", "state.db-wal", "state.db-shm", "state.db-journal"):
        no_links(root / name, root)
    before = regular(source)
    if not re.fullmatch(r"[a-f0-9-]{36}", spec["id"]):
        raise ValueError("invalid database snapshot id")
    parent = root / ".state-db-backups" / time.strftime("%Y") / time.strftime("%m")
    current = root
    for part in parent.relative_to(root).parts:
        current /= part
        no_links(current, root)
        current.mkdir(mode=0o700, exist_ok=True)
        if not current.is_dir():
            raise ValueError("数据库保护目录不是实际目录")
    output = parent / (time.strftime("state-%Y%m%d-%H%M%S-") + spec["id"] + ".db")
    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.close(fd)
    deadline = time.monotonic() + 60
    def progress(*_):
        if time.monotonic() >= deadline:
            raise ValueError("数据库保护超时，未执行恢复")
    try:
        with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True, timeout=5)) as live:
            with closing(sqlite3.connect(output, timeout=5)) as saved:
                live.backup(saved, pages=256, progress=progress, sleep=0.05)
                if saved.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                    raise ValueError("数据库副本校验失败，未执行恢复")
                tables = {row[0] for row in saved.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                counts = {name: saved.execute('SELECT count(*) FROM "' + name + '"').fetchone()[0]
                          for name in ("sessions", "messages") if name in tables}
        no_links(source, root)
        after = regular(source)
        if (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino):
            raise ValueError("数据库在保护时被替换，未执行恢复")
        with open(output, "r+b") as stream:
            os.fsync(stream.fileno())
        if os.name != "nt":
            fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        return {"path": str(output), "sha256": digest_file(output), "size": output.stat().st_size, **counts}
    except BaseException:
        output.unlink(missing_ok=True)
        raise


def main():
    if len(sys.argv) != 3:
        raise ValueError("expected operation and private request file")
    mode, request = sys.argv[1:]
    if regular(request).st_size > 1024 * 1024:
        raise ValueError("request too large")
    spec = json.loads(Path(request).read_text(encoding="utf-8"))
    if mode in {"guard", "verify"}:
        state = Path(spec["stateDir"]).resolve(strict=True)
        receipt = Path(spec["receipt"])
        if receipt.parent.resolve(strict=True) != state or not re.fullmatch(r"backup-[a-f0-9-]+\.protected\.json", receipt.name):
            raise ValueError("protection receipt must be inside stateDir")
        no_links(receipt, state)
    if mode == "create":
        result = create_archive(spec)
    elif mode == "snapshot-db":
        result = snapshot_database(spec)
    elif mode in {"inspect", "filter"}:
        result = inspect_archive(spec, spec.get("output") if mode == "filter" else None)
    elif mode == "guard":
        result = protected_receipt(spec)
        # Receipts contain secrets; write privately, never emit them to logs.
        fd = os.open(spec["receipt"], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(result, stream)
            stream.flush()
            os.fsync(stream.fileno())
        result = {"protectedFailed": []}
    elif mode == "verify":
        regular(spec["receipt"])
        saved = json.loads(Path(spec["receipt"]).read_text(encoding="utf-8"))
        actual = protected_receipt(spec)
        result = {"protectedFailed": [p for p in saved if saved[p] != actual.get(p)]}
    else:
        raise ValueError("unknown operation")
    print(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"error": str(error)[:500]}))
        sys.exit(1)
