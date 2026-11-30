"""Bounded stdlib-only preflight for the pinned Hermes full-ZIP format.

v0.23.4 full ZIPs have no archive manifest: backup_restore validates markers,
strips a single hermes/.hermes prefix, and zipfile verifies each member's CRC.
Snapshot-directory manifest.json is a DIFFERENT official format. Never rewrite
payloads or invent a restore protocol here; the official importer owns writes.
"""
from contextlib import closing
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sqlite3
import time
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
})
BLOCKED_NAMES = frozenset({
    ".monitor_token", "monitor.token", "dashboard.token", "webapp.token", "active.json",
    "gateway_state.json", "processes.json", "pyvenv.cfg", "runtime.json", "source.json",
    "selection.json", ".python-version", "uv.lock", "package-lock.json", ".runtime-recovery.json",
    "source-selection.json", "runtime-selection.json", "install-stamp.json",
})
LIMITS = {"entries": 100000, "total": 16 * 1024**3, "member": 4 * 1024**3,
          "ratio": 2000, "reserve": 64 * 1024**2}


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
    # Exactly the pinned official _detect_prefix, not os.path.commonprefix.
    first = {n.split("/")[0] for n in names if not n.endswith("/") and "/" in n}
    return next(iter(first)) + "/" if len(first) == 1 and first <= {"hermes", ".hermes"} else ""


def mapped(name, prefix):
    if name.startswith("_external/"):
        return name[len("_external/"):]
    return name[len(prefix):] if prefix and name.startswith(prefix) else name


def excluded(relative, extra=()):
    p = parts(relative)
    lowered = [s.casefold() for s in p]
    if lowered[0] in {"portal-recovery", "lost+found"}:
        return True
    root_entry = lowered[2] if len(lowered) >= 3 and lowered[0] == "profiles" else lowered[0]
    if root_entry in {"installs", "tools"}:  # pinned PM_RUNTIME_ROOT_DIRS (cache is below)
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
        if count > limits["entries"] or central_size > 64 * 1024**2 or offset + central_size > end_offset:
            raise ValueError("central directory limit exceeded")
        stream.seek(offset)
        consumed, actual = 0, 0
        while consumed < central_size:
            header = stream.read(46)
            if len(header) != 46 or header[:4] != b"PK\x01\x02":
                raise ValueError("invalid central directory")
            name, extra, comment = struct.unpack("<3H", header[28:34])
            length = 46 + name + extra + comment
            actual += 1
            if actual > limits["entries"] or name > 4096 or consumed + length > central_size:
                raise ValueError("central directory entry limit exceeded")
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
        if not members or len(members) > limits["entries"]:
            raise ValueError("empty archive or entry limit exceeded")
        prefix = detect_prefix([m.filename for m in members])
        targets, all_names, retained = {}, set(), []
        total = 0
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
            if m.file_size > limits["member"] or m.file_size > max(m.compress_size, 1) * limits["ratio"]:
                raise ValueError("member expansion limit exceeded")
            total += m.file_size
            if total > limits["total"]:
                raise ValueError("total expansion limit exceeded")
            rel = mapped(m.filename, prefix).rstrip("/")
            if not rel:  # wrapper directory, not an import target
                continue
            parts(rel)
            key = unicodedata.normalize("NFC", rel).casefold()
            if key in targets:
                raise ValueError("duplicate final target")
            targets[key] = m.is_dir()
            if not m.is_dir() and not excluded(rel, extra):
                no_links(root / rel, root)
                retained.append((m, rel))
        for key in targets:
            components = key.split("/")
            for n in range(1, len(components)):
                if targets.get("/".join(components[:n])) is False:
                    raise ValueError("file/directory final-target collision")
        if not any(Path(rel).name in {"config.yaml", ".env", "state.db"} for _, rel in retained):
            raise ValueError("not a usable Hermes backup after filtering")
        # Strip only the detected wrapper. Preserve _external membership: the
        # official importer deliberately handles external files differently
        # (notably external .db files). HOME == HERMES_HOME only joins targets.
        def output_name(member, rel):
            return member.filename if member.filename.startswith("_external/") else rel
        out_prefix = detect_prefix([output_name(m, rel) for m, rel in retained])
        if any(mapped(output_name(m, rel), out_prefix) != rel for m, rel in retained):
            raise ValueError("ambiguous prefix after filtering")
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
            if Path(mapped(m.filename, prefix)).name == ".env" and not excluded(mapped(m.filename, prefix), extra):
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
                            info = zipfile.ZipInfo(output_name(m, rel), m.date_time)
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
              "filtered": len([m for m in members if not m.is_dir()]) - len(retained),
              "integrity": "crc32+sha256", "prefix": prefix}
    if output:
        result["filteredSha256"] = digest_file(output)
    return result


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
    if mode == "snapshot-db":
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
