#!/usr/bin/env python3
"""离线、带回执的 fnOS 打包（仅标准库，Python >=3.11）。

只运行显式指定的 fnpack 可执行文件；--stage-only 不会运行它。
可选的 HTTPS 运行时输入用于手动 CI，其 SHA256 必须单独提供。
回执只是完整性证据，不是签名，也不能替代信任。
Windows 版 fnpack 1.2.3 会丢失 Unix 权限位；这里归一化归档头并更新 FPK 载荷 MD5，
然后重新校验字节内容和可执行位。
不执行前端（渲染器）构建代码，也不改写任何官方构建记录（回执）。
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import copy
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import urllib.parse
import urllib.request

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parent.parent
MARKER = ".fnos-output.json"
BUILD_OWNER = "fnos-hermes-build-v1"
MAX_ARCHIVE = 2 * 1024**3
MAX_UNPACKED = 8 * 1024**3
MAX_MEMBERS = 150000
PRODUCTION = ("manifest", "ICON.PNG", "ICON_256.PNG", "LICENSE", "cmd", "wizard",
              "config/privilege", "config/resource", "config/bootstrap", "config/prompts",
              "app/bin", "app/ui", "app/server", "app/libexec/plugins/fnos-folders", "app/tui", "app/lib")
MIN_FULL_VERSION = "0.0.0"
PACKAGE_MODES = ("full", "upgrade")
PACKAGE_MARKER = "app/config/bootstrap/package-mode.env"
# 完整包里的核心源码只放一个归档和一份说明，NAS 上需要时才解开（见 package-kernel.py 的 stage）。
SOURCE_PAYLOAD = "app/hermes-kernel"
SOURCE_ARCHIVE = "hermes-src.tar.gz"
SOURCE_NOTE = "archive.json"
SOURCE_OWNER = "fnos-hermes-source-archive-v1"
INIT_HOOKS = ("cmd/install_init", "cmd/upgrade_init")
# 回调按包型选择“复用内核”或“包内源码安装”，必须和 init 一起盖章。
MODE_HOOKS = (*INIT_HOOKS, "cmd/install_callback", "cmd/upgrade_callback")
GPL3_SHA256 = "3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986"
MAINTENANCE = ("scripts/prepare-runtime.py", "scripts/build-fpk.py",
               "scripts/export-project.py", "scripts/update-hermes.py")
CACHE = {".git", ".hermes", "node_modules", "__pycache__", ".pytest_cache", ".mypy_cache",
         ".ruff_cache", ".cache", "cache", ".venv", "venv", "dist", "delivery", ".tmp"}


def load_script(name: str):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), ROOT / "scripts" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


prepare = load_script("prepare-runtime")
Error = prepare.PrepareError


def no_link_entry(path: Path) -> None:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise Error(f"Link/reparse point is not allowed: {path}")


def no_links(path: Path) -> None:
    for part in (path, *path.parents):
        no_link_entry(part)


def absolute(path: Path) -> Path:
    path = path.absolute()
    no_links(path)
    return path.resolve()


def disk(path: Path) -> Path:
    return prepare.long_path(path)


def safe_name(name: str) -> PurePosixPath:
    path = prepare.safe_name(name)
    for part in path.parts:
        if (part.endswith((".", " ")) or any(c in part for c in '<>"|?*')
                or re.fullmatch(r"(?i)(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])", part.split(".")[0])):
            raise Error(f"Non-portable archive path: {name!r}")
    return path


def walk_files(root: Path):
    root = disk(root)
    no_links(root)
    for current, dirs, files in os.walk(root, followlinks=False):
        dirs.sort()
        for name in dirs + files:
            path = Path(current) / name
            # 自顶向下遍历时父目录已全部检查过。避免对约 2.4 万个官方运行时文件各做 O(depth) 次文件系统调用。
            no_link_entry(path)
            safe_name(path.relative_to(root).as_posix())
        for name in sorted(files):
            path = Path(current) / name
            if not stat.S_ISREG(path.stat().st_mode):
                raise Error(f"Not a regular file: {path}")
            yield path.relative_to(root).as_posix(), path


def file_sha(path: Path) -> str:
    # 调用方必须已经检查过父目录（如 walk_files 或 copy_file）。
    no_link_entry(disk(path))
    if not stat.S_ISREG(disk(path).stat().st_mode):
        raise Error(f"Not a regular file: {path}")
    with disk(path).open("rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise Error(f"Not a regular file: {path}")
        return hashlib.file_digest(stream, "sha256").hexdigest()


def sha(path: Path) -> str:
    no_links(path)
    return file_sha(path)


def inventory(root: Path) -> dict[str, str]:
    return {name: file_sha(path) for name, path in walk_files(root)}


def stage_snapshot(root: Path) -> dict:
    return {name: {"sha256": file_sha(path), "mode": path.stat().st_mode & 0o7777}
            for name, path in walk_files(root)}


def json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise Error(f"Duplicate JSON key: {key}")
        result[key] = value
    return result


def read_json(path: Path):
    no_links(path)
    if not disk(path).is_file():
        raise Error(f"Missing regular JSON file: {path}")
    return json.loads(disk(path).read_text(encoding="utf-8"), object_pairs_hook=json_object)


def write_json(path: Path, value) -> None:
    disk(path).write_text(json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n",
                          encoding="utf-8", newline="\n")


def assignments(text: str) -> dict[str, str]:
    result = {}
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            raise Error("Invalid key=value metadata")
        key, value = (s.strip() for s in line.split("=", 1))
        if key in result:
            raise Error(f"Duplicate metadata key: {key}")
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        result[key] = value
    return result


def read_assignments(path: Path) -> dict[str, str]:
    no_links(path)
    if not disk(path).is_file():
        raise Error(f"Missing regular metadata file: {path}")
    return assignments(disk(path).read_text(encoding="utf-8"))


def validate_pins(root: Path) -> dict:
    manifest = read_assignments(root / "manifest")
    version = read_assignments(root / "config/bootstrap/app-version.env")
    core = read_assignments(root / "config/bootstrap/hermes-version.env")
    if manifest.get("appname") != "hermes-agent":
        raise Error("Expected manifest appname=hermes-agent")
    app_version = manifest.get("version", "")
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:-\d+(?:-[BC])?)?", app_version) or version.get("APP_VERSION") != app_version:
        raise Error("manifest and app-version.env must carry the same x.y.z or x.y.z-N version")
    if (core.get("HERMES_VERSION") != prepare.TAG or core.get("HERMES_COMMIT") != prepare.COMMIT
            or prepare.TAG != "v" + app_version.split("-")[0]):
        raise Error("manifest/core pins disagree with prepare-runtime constants")
    return {"version": app_version, "tag": prepare.TAG, "commit": prepare.COMMIT}


def validate_hashes(files) -> None:
    if not isinstance(files, dict) or not files:
        raise Error("Missing receipt file inventory")
    seen = set()
    for name, digest in files.items():
        safe_name(name)
        if name.casefold() in seen or not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest):
            raise Error(f"Invalid or case-colliding receipt entry: {name}")
        seen.add(name.casefold())


def verify_runtime(root: Path) -> dict:
    root = absolute(root)
    receipt = read_json(root / prepare.RECEIPT)
    if not isinstance(receipt, dict):
        raise Error("Runtime receipt must be a JSON object")
    if (receipt.get("schema") != 1 or receipt.get("owner") != prepare.OWNER
            or receipt.get("commit") != prepare.COMMIT or receipt.get("tag") != prepare.TAG):
        raise Error("Unsupported runtime receipt owner/schema/core pin")
    files = receipt["files"]
    validate_hashes(files)
    actual = inventory(root)
    actual.pop(prepare.RECEIPT, None)
    if actual != files:
        raise Error("Runtime full file inventory/hash mismatch (missing, extra or changed file)")
    if receipt["runtime"] != prepare.runtime_metadata(disk(root)):
        raise Error("Runtime metadata/lock mismatch")
    for section, product, dist in (("renderer", "webapp", prepare.DIST),
                                   ("dashboard", "web", prepare.DASHBOARD_DIST)):
        if not isinstance(receipt.get(section), dict):
            raise Error(f"Missing {section} preparation receipt; complete packages require both frontends")
        verify_frontend(root, actual, receipt[section], section, product, dist)
    for name in ("LICENSE", "pyproject.toml", "uv.lock", ".python-version"):
        if name not in files:
            raise Error(f"Missing required runtime file: {name}")
    return receipt


def verify_frontend(root: Path, actual: dict, saved: dict, section: str, product: str, dist: Path) -> None:
    prefix = dist.as_posix() + "/"
    files = {k[len(prefix):]: v for k, v in actual.items() if k.startswith(prefix)}
    validate_hashes(saved["files"])
    if saved["files"] != files or ".hermes-stale" in files:
        raise Error(f"{section} inventory mismatch or stale marker")
    official = read_json(root / dist / "hermes-build.json")
    report = saved["verification"]
    inputs = official["inputs"]
    builder = {key: official[key] for key in ("platform", "arch", "node")}
    source_hash = report["sourceHash"]
    if (not re.fullmatch("[0-9a-f]{64}", source_hash)
            or report["outputIntact"] is not True or report["productCurrent"] is not True
            or report["receiptSourceHash"] != source_hash or inputs["sourceHash"] != source_hash
            or report["builder"] != builder or report["host"] != builder
            or official["schema"] != 1 or official["product"] != product
            or not re.fullmatch("[0-9a-f]{64}", official["outputHash"])
            or saved["official_receipt_sha256"] != files.get("hermes-build.json")
            or "index.html" not in files):
        raise Error(f"Official {section} receipt disagrees with saved preparation verification")
    if product == "webapp":
        if inputs["prepared"] != [] or inputs["env"] != [["NODE_ENV", "production"]]:
            raise Error("Unsupported official renderer inputs")
    else:
        # 离线传输只校验保存下来的证据，不校验接收机器的 Node 或本地路径，
        # 官方的新鲜度检查只由 prepare-runtime 执行。
        prepared = inputs.get("prepared")
        if (set(inputs) != {"sourceHash", "prepared"} or not isinstance(prepared, list)
                or len(prepared) != 1 or not isinstance(prepared[0], dict)
                or set(prepared[0]) != {"name", "path", "hash"}
                or prepared[0]["name"] != "icons" or prepared != report.get("prepared")
                or not isinstance(prepared[0]["path"], str)
                or not isinstance(prepared[0]["hash"], str)
                or not re.fullmatch("[0-9a-f]{64}", prepared[0]["hash"])):
            raise Error("Official dashboard prepared icon hash/path disagrees with verification")
        path_type = PureWindowsPath if builder["platform"] == "win32" else PurePosixPath
        if not path_type(prepared[0]["path"]).is_absolute():
            raise Error("Dashboard prepared icons must record an absolute builder path")
        if not any(n.startswith("assets/") and n.endswith(".js") for n in files):
            raise Error("Missing Dashboard JavaScript assets")


def project_test(name: str) -> bool:
    parts = PurePosixPath(name).parts
    leaf = parts[-1].lower()
    return (any(p.lower() in {"test", "tests", "__tests__", "fixtures", "test-fixtures"} for p in parts)
            or any(parts[i] == "scripts" and parts[i + 1].lower().startswith("test")
                   for i in range(len(parts) - 1))
            or leaf.startswith(("test_", "test-")) or ".test." in leaf or ".spec." in leaf
            or leaf == "kernel-bootstrap-fixture.py")


def excluded_project(name: str) -> bool:
    parts = PurePosixPath(name).parts
    return (any(p.lower() in CACHE and not (i == 2 and parts[:3] == ("app", "tui", "dist"))
                for i, p in enumerate(parts))
            or any(p == ".env" or p.startswith(".env.") for p in parts)
            or parts[-1].lower().endswith((".pyc", ".pyo", ".fpk", ".log", ".tmp"))
            or name == "app/hermes-web-dist" or name.startswith("app/hermes-web-dist/")
            or name == "app/server/vendor/agent-bridge" or name.startswith("app/server/vendor/agent-bridge/"))


def selected_files(root: Path, selections):
    for selection in selections:
        source = root / selection
        no_links(source)
        if not source.exists():
            if selection in {"app/tui", "app/lib"}:
                continue  # CLI 可从已校验的 runtime/ 缓存组装；最终 stage 仍强制要求。
            raise Error(f"Missing production input: {selection}")
        entries = walk_files(source) if source.is_dir() else [("", source)]
        for relative, path in entries:
            name = selection + ("/" + relative if relative else "")
            # 这是 vendor 包白名单，不是整个 vendor 目录。
            if name.startswith("app/server/vendor/") and name.split("/")[3] not in {"ws", "whatsapp-bridge"}:
                continue
            if not excluded_project(name) and not project_test(name):
                yield name, path


def executable(name: str, path: Path) -> bool:
    parts = PurePosixPath(name).parts
    if (parts[0] == "cmd" or name.startswith(("app/bin/", "bin/"))
            or "/trim-cli/bin/" in name or PurePosixPath(name).suffix in {".sh", ".bash"}):
        return True
    with disk(path).open("rb") as stream:
        return stream.read(2) == b"#!"


def copy_file(source: Path, target: Path, name: str) -> None:
    no_links(source)
    target = disk(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    before = file_sha(source)
    shutil.copyfile(disk(source), target)
    target.chmod(0o755 if executable(name, source) else 0o644)
    if file_sha(target) != before or file_sha(source) != before:
        raise Error(f"Input changed during copy: {name}")


def package_name(version: str, mode: str) -> str:
    if mode not in PACKAGE_MODES or not re.fullmatch(r"\d+\.\d+\.\d+(?:-\d+(?:-[BC])?)?", version):
        raise Error("Invalid package mode/version")
    return f"fnos-hermes-agent_v{version}{'_upgrade' if mode == 'upgrade' else ''}_all.fpk"


def init_literals(text: str, mode: str) -> str:
    if mode not in PACKAGE_MODES:
        raise Error("Invalid package mode")
    # 包型必须为新包自身的字面量，且在任何业务命令、source 或日志代码前。
    header = (f"#!/bin/bash\nreadonly FNOS_PACKAGE_MODE={mode}\n"
              f"readonly FNOS_MIN_FULL_VERSION={MIN_FULL_VERSION}\n")
    if (not text.startswith(header)
            or len(re.findall(r"(?m)^readonly FNOS_PACKAGE_MODE=", text)) != 1
            or len(re.findall(r"(?m)^readonly FNOS_MIN_FULL_VERSION=", text)) != 1):
        raise Error("Init must begin with exactly one controlled package mode/minimum literal")
    return header


def stamp_package(stage: Path, mode: str) -> None:
    originals = [(stage / name).read_text(encoding="utf-8") for name in INIT_HOOKS]
    if originals[0] != originals[1]:
        raise Error("install_init and upgrade_init must be identical")
    old_header = init_literals(originals[0], "full")
    new_header = old_header.replace("FNOS_PACKAGE_MODE=full", f"FNOS_PACKAGE_MODE={mode}")
    for name in MODE_HOOKS:
        text = (stage / name).read_text(encoding="utf-8")
        init_literals(text, "full")
        (stage / name).write_text(new_header + text[len(old_header):], encoding="utf-8", newline="\n")
    marker = stage / PACKAGE_MARKER
    marker.write_text(f"PACKAGE_MODE={mode}\nMIN_FULL_VERSION={MIN_FULL_VERSION}\n",
                      encoding="ascii", newline="\n")
    marker.chmod(0o644)


def validate_package_mode(stage: Path, expected_mode: str | None = None) -> str:
    values = read_assignments(stage / PACKAGE_MARKER)
    mode = values.get("PACKAGE_MODE")
    if (mode not in PACKAGE_MODES or values != {"PACKAGE_MODE": mode, "MIN_FULL_VERSION": MIN_FULL_VERSION}
            or expected_mode is not None and mode != expected_mode):
        raise Error("Package mode/minimum marker mismatch")
    texts = [(stage / name).read_text(encoding="utf-8") for name in INIT_HOOKS]
    if texts[0] != texts[1]:
        raise Error("install_init and upgrade_init must be identical")
    for name in MODE_HOOKS:
        init_literals((stage / name).read_text(encoding="utf-8"), mode)
    return mode


def verify_stage_pair(full: Path, upgrade: Path) -> dict:
    validate_stage(full, "full")
    validate_stage(upgrade, "upgrade")
    a, b = inventory(full), inventory(upgrade)
    source = {name for name in a if name.startswith(SOURCE_PAYLOAD + "/")}
    markers = {PACKAGE_MARKER, *MODE_HOOKS}
    if not source or set(a) - set(b) != source or set(b) - set(a):
        raise Error("Package pair must differ only by hermes-src and controlled markers")
    changed = {name for name in b if a[name] != b[name]}
    if changed != markers:
        raise Error("Unexpected package pair content difference: " + repr(sorted(changed ^ markers)))
    for name in MODE_HOOKS:
        full_text = (full / name).read_text(encoding="utf-8")
        upgrade_text = (upgrade / name).read_text(encoding="utf-8")
        if full_text.replace("readonly FNOS_PACKAGE_MODE=full\n", "readonly FNOS_PACKAGE_MODE=upgrade\n", 1) != upgrade_text:
            raise Error("Hook business logic differs between packages: " + name)
    for name in b:
        if (full / name).stat().st_mode & 0o7777 != (upgrade / name).stat().st_mode & 0o7777:
            raise Error("Package pair Unix permissions differ: " + name)
    return {"stage_pair_verified": True, "excluded_source_files": len(source), "tui_preserved": True}


def assemble_variants(common: Path, full: Path, upgrade: Path) -> dict:
    # 在创建两个 stage 前验证变量，缺变量时绝不静默插入/漏标。
    texts = [(common / name).read_text(encoding="utf-8") for name in INIT_HOOKS]
    if texts[0] != texts[1]:
        raise Error("install_init and upgrade_init must be identical")
    for name in MODE_HOOKS:
        init_literals((common / name).read_text(encoding="utf-8"), "full")
    inventory(common)  # 拒绝链接/特殊文件。
    shutil.copytree(common, full)
    shutil.copytree(common, upgrade, ignore=lambda directory, names:
                    ["hermes-kernel"] if Path(directory) == common / "app" and "hermes-kernel" in names else [])
    stamp_package(full, "full")
    stamp_package(upgrade, "upgrade")
    return verify_stage_pair(full, upgrade)


def prepare_auxiliary(root: Path, stage: Path) -> None:
    """CLI 仅复用本地缓存，不下载资产；build.sh 已组装的 stage 无需此步骤。"""
    cache = root / "runtime"
    if not (stage / "app/tui").exists():
        pin = read_assignments(cache / "hermes-version.env")
        if pin.get("HERMES_VERSION") != prepare.TAG or pin.get("HERMES_COMMIT") != prepare.COMMIT:
            raise Error("TUI cache core pin mismatch")
        name, digest = pin.get("HERMES_TUI_ARCHIVE", ""), pin.get("HERMES_TUI_SHA256", "")
        if (not re.fullmatch(r"tui/hermes-tui-v\d+\.\d+\.\d+-[A-Za-z0-9]+\.tar\.gz", name)
                or not name.startswith("tui/hermes-tui-" + prepare.TAG + "-")):
            raise Error("Invalid TUI cache archive name")
        archive_path = cache / name
        if sha(archive_path) != digest or (Path(str(archive_path) + ".sha256")).read_text().split()[0] != digest:
            raise Error("TUI cache SHA256 mismatch")
        with tarfile.open(archive_path) as archive:
            entries = archive_index(archive)
            if not entries or any(n != "tui" and not n.startswith("tui/") for n in entries):
                raise Error("Invalid TUI archive entry")
            for name, member in entries.items():
                dest = stage / "app" / name
                if member.isdir():
                    dest.mkdir(parents=True, exist_ok=True)
                else:
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    with archive.extractfile(member) as src, dest.open("xb") as out:
                        shutil.copyfileobj(src, out)
                    dest.chmod(0o755 if executable("app/" + name, dest) else 0o644)
    if not (stage / "app/lib").exists():
        pins = (
            ("amd64", "x64", "x86_64-linux-gnu", "fbd4e154a6b444229ea002cc209df099209c0adc09102e5fd21239a3d2b55e2d", 9376,
             "1896a2aacf4ad681ff5eacc24a5b0ca4d5d9c9b9c9e4b6de5197bc1e116ea619", 37596),
            ("arm64", "arm64", "aarch64-linux-gnu", "1693aa13ce2b30d061a519fc28b77b9bab8c8e45804ced5969d99821e1bc2159", 9568,
             "674cf6cba6d432bd200c45fe866c1652c7a53523cc2e7a613e05bc4abf7b5440", 37624))
        with tempfile.TemporaryDirectory(prefix="fnos-private-lib-") as tmp:
            work = Path(tmp)
            licenses = stage / "app/lib/licenses/libatomic1"
            licenses.mkdir(parents=True)
            origins = []
            for arch, sub, triplet, lib_sha, lib_size, gcc_sha, gcc_size in pins:
                for package, digest, size in (("libatomic1", lib_sha, lib_size), ("gcc-12-base", gcc_sha, gcc_size)):
                    name = f"{package}_12.2.0-14+deb12u1_{arch}.deb"
                    source = cache / name
                    if sha(source) != digest or source.stat().st_size != size:
                        raise Error("Private library cache SHA256/size mismatch: " + name)
                    subprocess.check_call(["dpkg-deb", "--extract", str(source), str(work / (package + arch))],
                                          stdout=subprocess.DEVNULL)
                    origins.append(f"{package} 12.2.0-14+deb12u1 {arch}\nhttps://deb.debian.org/debian/pool/main/g/gcc-12/{name}\nSHA256: {digest}\n")
                library = work / ("libatomic1" + arch) / "usr/lib" / triplet / "libatomic.so.1.2.0"
                copy_file(library, stage / "app/lib" / sub / "libatomic.so.1", "app/lib/" + sub + "/libatomic.so.1")
                copyright = work / ("gcc-12-base" + arch) / "usr/share/doc/gcc-12-base/copyright"
                if (licenses / "copyright").exists() and (licenses / "copyright").read_bytes() != copyright.read_bytes():
                    raise Error("Private library copyright differs across architectures")
                copy_file(copyright, licenses / "copyright", "app/lib/licenses/libatomic1/copyright")
            copy_file(root / "config/licenses/GPL-3.0.txt", licenses / "GPL-3.0.txt", "app/lib/licenses/libatomic1/GPL-3.0.txt")
            (licenses / "origin.txt").write_text("".join(origins), encoding="ascii")


def pack_source(tree: Path, target: Path) -> dict:
    """把已校验的源码树打成 target 下的单个归档和说明；归档内容逐文件对回执后才算数。"""
    receipt = verify_runtime(tree)
    tree, target = absolute(tree), disk(target)
    target.mkdir(parents=True)
    packed_path = target / SOURCE_ARCHIVE
    made = set()
    with packed_path.open("xb") as raw, \
            gzip.GzipFile(filename="", fileobj=raw, mode="wb", compresslevel=6, mtime=0) as packed, \
            tarfile.open(fileobj=packed, mode="w", format=tarfile.PAX_FORMAT) as archive:
        def directory(name: str) -> None:
            if name not in made:
                made.add(name)
                member = tarfile.TarInfo(name)
                member.type, member.mode = tarfile.DIRTYPE, 0o755
                archive.addfile(member)

        directory("hermes-src")
        for name, path in walk_files(tree):
            parts = PurePosixPath(name).parts
            for depth in range(1, len(parts)):
                directory("hermes-src/" + "/".join(parts[:depth]))
            info = path.stat()
            member = tarfile.TarInfo("hermes-src/" + name)
            member.size = info.st_size
            # Windows 没有可靠的执行位，按脚本头判断；其余平台沿用源码树自身的执行位。
            runnable = executable("hermes-src/" + name, path) if os.name == "nt" else info.st_mode & 0o111
            member.mode = 0o755 if runnable else 0o644
            with path.open("rb") as stream:
                archive.addfile(member, stream)
    with tarfile.open(packed_path, "r:gz") as archive:
        packed_files = {}
        for name, member in archive_index(archive).items():
            if member.isfile():
                with archive.extractfile(member) as stream:
                    packed_files[name[len("hermes-src/"):]] = hashlib.file_digest(stream, "sha256").hexdigest()
    receipt_sha = packed_files.pop(prepare.RECEIPT, None)
    if packed_files != receipt["files"] or receipt_sha != file_sha(tree / prepare.RECEIPT):
        raise Error("Runtime changed during staging")
    write_json(target / SOURCE_NOTE, {
        "schema": 1, "owner": SOURCE_OWNER, "archive": SOURCE_ARCHIVE, "sha256": file_sha(packed_path),
        "size": packed_path.stat().st_size, "commit": receipt["commit"], "tag": receipt["tag"],
        "receipt_sha256": receipt_sha})
    packed_path.chmod(0o644)
    (target / SOURCE_NOTE).chmod(0o644)
    target.chmod(0o755)
    return receipt


def verify_source_payload(stage: Path) -> dict:
    payload = stage / SOURCE_PAYLOAD
    note = read_json(payload / SOURCE_NOTE)
    packed_path = payload / SOURCE_ARCHIVE
    if (not isinstance(note, dict)
            or set(note) != {"schema", "owner", "archive", "sha256", "size", "commit", "tag", "receipt_sha256"}
            or note["schema"] != 1 or note["owner"] != SOURCE_OWNER or note["archive"] != SOURCE_ARCHIVE
            or note["commit"] != prepare.COMMIT or note["tag"] != prepare.TAG
            or not isinstance(note["receipt_sha256"], str)
            or not re.fullmatch("[0-9a-f]{64}", note["receipt_sha256"])
            or not disk(packed_path).is_file() or note["size"] != disk(packed_path).stat().st_size
            or note["sha256"] != sha(packed_path)):
        raise Error("Packaged source archive does not match its description")
    return note


def make_stage(root: Path, runtime: Path, stage: Path) -> dict:
    pins = validate_pins(root)
    receipt = verify_runtime(runtime)
    stage.mkdir()
    for name, path in selected_files(root, PRODUCTION):
        dest = "app/" + name if name == "LICENSE" or name.startswith(("config/bootstrap/", "config/prompts/")) else name
        copy_file(path, stage / dest, dest)
    copy_file(root / "manifest", stage / "app/manifest", "app/manifest")
    if pack_source(runtime, stage / SOURCE_PAYLOAD) != receipt:
        raise Error("Runtime changed during staging")
    if validate_pins(root) != pins:
        raise Error("Pins changed during staging")
    prepare_auxiliary(root, stage)
    stamp_package(stage, "full")
    validate_stage(stage, "full")
    return pins


def validate_stage(stage: Path, package_mode: str | None = None) -> None:
    validate_pins(stage / "app")
    mode = validate_package_mode(stage, package_mode)
    manifest = read_assignments(stage / "manifest")
    if manifest.get("appname") != "hermes-agent" or manifest.get("platform") != "all":
        raise Error("Both package modes require appname=hermes-agent, platform=all")
    if os.path.lexists(disk(stage / "app/hermes-src")):
        raise Error("Package must omit the loose app/hermes-src tree; source ships as one archive")
    if mode == "upgrade" and os.path.lexists(disk(stage / SOURCE_PAYLOAD)):
        raise Error("Upgrade package must omit the entire app/hermes-kernel source payload")
    files = inventory(stage)
    for name in files:
        if excluded_project(name) or project_test(name):
            raise Error(f"Forbidden project payload: {name}")
        if name.startswith("config/") and name not in {"config/privilege", "config/resource"}:
            raise Error("FPK top-level config may contain only privilege/resource")
    if "LICENSE" in files:
        raise Error("Installer LICENSE must be packaged inside app/LICENSE only")
    required = {"manifest", "app/manifest", "app/LICENSE", "cmd/main",
                "app/server/boot.js", "app/server/monitor.js", "app/server/package.json",
                "app/bin/hermes", "app/bin/monitor-api", "app/ui/index.html", "app/ui/config",
                "config/privilege", "config/resource", "app/config/prompts/AGENTS.md",
                "app/config/prompts/SOUL.md", "app/config/bootstrap/install-runtime.sh",
                "app/config/bootstrap/app-version.env", "app/config/bootstrap/hermes-version.env",
                PACKAGE_MARKER, *MODE_HOOKS, "ICON.PNG", "ICON_256.PNG",
                "app/tui/dist/entry.js", "app/tui/dist/scripts/gateway_bootstrap.py",
                "app/lib/x64/libatomic.so.1", "app/lib/arm64/libatomic.so.1",
                "app/lib/licenses/libatomic1/GPL-3.0.txt",
                "app/lib/licenses/libatomic1/copyright", "app/lib/licenses/libatomic1/origin.txt"}
    payload = {SOURCE_PAYLOAD + "/" + SOURCE_ARCHIVE, SOURCE_PAYLOAD + "/" + SOURCE_NOTE}
    if mode == "full":
        required.update(payload)
    if not required.issubset(files):
        raise Error("Stage missing required files: " + ", ".join(sorted(required - files.keys())))
    if mode == "full":
        if {name for name in files if name.startswith(SOURCE_PAYLOAD + "/")} != payload:
            raise Error("Packaged source payload may contain only the archive and its description")
        # 归档内容在 pack_source 里已逐文件对过回执；这里确认归档没有再被改动。
        verify_source_payload(stage)
    if files["app/lib/licenses/libatomic1/GPL-3.0.txt"] != GPL3_SHA256:
        raise Error("Private library GPL-3.0 license checksum mismatch")
    copyright = (stage / "app/lib/licenses/libatomic1/copyright").read_text(encoding="utf-8")
    if "GCC RUNTIME LIBRARY EXCEPTION" not in copyright or "Version 3.1, 31 March 2009" not in copyright:
        raise Error("Private library copyright/runtime exception missing")
    origin = (stage / "app/lib/licenses/libatomic1/origin.txt").read_text(encoding="utf-8")
    if "amd64" not in origin or "arm64" not in origin or "SHA256:" not in origin:
        raise Error("Private library origin evidence incomplete")
    for arch, machine in (("x64", b"\x3e\x00"), ("arm64", b"\xb7\x00")):
        with (stage / f"app/lib/{arch}/libatomic.so.1").open("rb") as stream:
            header = stream.read(20)
        if header[:7] != bytes.fromhex("7f454c46020101") or header[16:20] != b"\x03\x00" + machine:
            raise Error("Private library Linux ELF architecture mismatch: " + arch)
    if files["manifest"] != files["app/manifest"]:
        raise Error("Deployed manifest differs from package manifest")
    boot = (stage / "cmd/main").read_text(encoding="utf-8")
    if not re.search(r'BOOT_SCRIPT=["\']?\$\{?APP_DIR\}?/server/boot\.js', boot):
        raise Error("cmd/main must launch APP_DIR/server/boot.js")
    # 不运行尚未安装的应用，直接捕获缺失或已废弃的 JS 直接导入。
    for name in files:
        if name.startswith("app/server/") and "/vendor/" not in name and name.endswith((".js", ".mjs")):
            text = (stage / name).read_text(encoding="utf-8")
            # 只认语句级导入；字符串字面量里的 from"./x.js"（前端产物补丁模式）不是导入。
            for relative in re.findall(
                    r'(?m)^\s*(?:(?:import|export)\b[^\'";]*?\bfrom\s*|import\s*)["\'](\.[^"\']+)["\']'
                    r'|\bimport\s*\(\s*["\'](\.[^"\']+)["\']\s*\)', text):
                relative = relative[0] or relative[1]
                target = (stage / name).parent / relative
                if not target.is_file() or not target.resolve().is_relative_to(stage.resolve()):
                    raise Error(f"Unpackaged relative import in {name}: {relative}")


def check_output_path(target: Path, root: Path, runtime: Path | None = None) -> Path:
    target = absolute(target)
    root = absolute(root)
    if root.is_relative_to(target):
        raise Error("Output must not contain or replace the project")
    if target.is_relative_to(root):
        first = target.relative_to(root).parts[0]
        if first in {"app", "cmd", "config", "scripts", "wizard", "preview", ".github"}:
            raise Error("Output must not be inside project source inputs")
    if runtime is not None:
        runtime = absolute(runtime)
        if target.is_relative_to(runtime) or runtime.is_relative_to(target):
            raise Error("Output and runtime must not overlap")
    return target


def output_state(root: Path) -> dict:
    files = inventory(root)
    files.pop(MARKER, None)
    dirs = []
    for current, children, _ in os.walk(disk(root)):
        dirs.extend((Path(current) / name).relative_to(disk(root)).as_posix() for name in children)
    return {"files": files, "directories": sorted(dirs)}


def require_owned(target: Path, owner: str, reject_fpk: bool = False) -> None:
    no_links(target)
    if not target.exists():
        return
    if not target.is_dir() or not (target / MARKER).is_file():
        raise Error(f"Refusing unowned output (even an empty directory): {target}")
    saved = read_json(target / MARKER)
    state = output_state(target)
    if saved != {"schema": 1, "owner": owner, **state}:
        raise Error(f"Refusing modified/unowned output: {target}")
    if reject_fpk and any(n.lower().endswith(".fpk") for n in state["files"]):
        raise Error("Refusing to overwrite an existing FPK; choose a new --output-dir")


@contextmanager
def output_transaction(target: Path, owner: str, reject_fpk: bool = False):
    require_owned(target, owner, reject_fpk)
    disk(target.parent).mkdir(parents=True, exist_ok=True)
    lock = target.parent / ("." + target.name + ".publish.lock")
    with lock.open("x", encoding="utf-8") as handle:
        try:
            with tempfile.TemporaryDirectory(prefix=".fnos-stage-", dir=disk(target.parent)) as tmp:
                scratch = Path(tmp)
                generated = scratch / "output"
                generated.mkdir()
                yield generated, scratch
                write_json(generated / MARKER, {"schema": 1, "owner": owner, **output_state(generated)})
                require_owned(target, owner, reject_fpk)
                backup_root = None
                if target.exists():
                    # 旧版本绝不放进会自动清理的目录：即使回滚失败也要保留以便手工恢复。
                    backup_root = Path(tempfile.mkdtemp(prefix=".fnos-previous-", dir=disk(target.parent)))
                    backup = backup_root / target.name
                    try:
                        prepare.rename_held(disk(target), backup)
                    except BaseException:
                        backup_root.rmdir()
                        raise
                try:
                    prepare.rename_held(generated, disk(target))
                except BaseException as error:
                    if backup_root:
                        try:
                            prepare.rename_held(backup, disk(target))
                        except OSError as rollback:
                            raise Error(f"Publication failed; previous output retained at {backup}: {rollback}") from error
                        backup_root.rmdir()
                    raise
                if backup_root:
                    try:
                        shutil.rmtree(backup_root)
                    except OSError:
                        print(f"Warning: previous owned output retained at {backup}", file=sys.stderr)
        finally:
            handle.close()
            lock.unlink()


def isolated_env(home: Path) -> dict[str, str]:
    home.mkdir(parents=True, exist_ok=True)
    env = {key: value for key, value in os.environ.items()
           if key.upper() in {"PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TMP", "TEMP", "TMPDIR"}}
    env.update({"HOME": str(home), "USERPROFILE": str(home), "APPDATA": str(home / "roaming"),
                "LOCALAPPDATA": str(home / "local"), "XDG_CONFIG_HOME": str(home / "config"),
                "XDG_CACHE_HOME": str(home / "cache"), "HERMES_HOME": str(home / "hermes"),
                "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
                "GIT_TERMINAL_PROMPT": "0", "PYTHONDONTWRITEBYTECODE": "1"})
    return env


def archive_name(member: tarfile.TarInfo) -> str | None:
    name = member.name
    while name.startswith("./"):
        name = name[2:]
    name = name.rstrip("/")
    if name in {"", "."} and member.isdir():
        return None
    safe_name(name)
    if not member.isdir() and not member.isfile():
        raise Error(f"Archive link/special file forbidden: {name}")
    if getattr(member, "sparse", None):
        raise Error(f"Sparse archive member forbidden: {name}")
    return name


def archive_index(archive: tarfile.TarFile) -> dict[str, tarfile.TarInfo]:
    entries = {}
    seen = {}
    total = 0
    for count, member in enumerate(archive, 1):
        if count > MAX_MEMBERS:
            raise Error("Archive has too many members")
        name = archive_name(member)
        if name is None:
            continue
        key = name.casefold()
        if key in seen:
            prior_name, prior = seen[key]
            # fnpack 注入 resource/privilege 时会把 config 目录输出两次。
            if prior_name == name and prior.isdir() and member.isdir():
                continue
            raise Error(f"Duplicate/case-colliding archive path: {name}")
        total += member.size
        if member.size < 0 or total > MAX_UNPACKED:
            raise Error("Archive exceeds uncompressed size limit")
        seen[key] = (name, member)
        entries[name] = member
    for name in entries:
        for parent in PurePosixPath(name).parents:
            if parent.as_posix() in entries and not entries[parent.as_posix()].isdir():
                raise Error(f"Archive file/directory conflict: {name}")
    return entries


def expected_archives(stage: Path):
    outer, payload = {}, {}
    for name, path in walk_files(stage):
        if name.startswith("app/"):
            payload[name[4:]] = path
        else:
            outer[name] = path
            if name.startswith("config/"):
                payload[name] = path  # fnpack 1.2.3 的实际行为。
    return outer, payload


def compare_archive(archive, entries, expected, check_modes=False, exceptions=(), stage_modes=False):
    regular = {name for name, member in entries.items() if member.isfile()}
    if regular != set(expected) | set(exceptions):
        raise Error("Archive file allowlist mismatch: " + repr(sorted(regular ^ (set(expected) | set(exceptions)))[:12]))
    allowed_dirs = {p.as_posix() for name in regular for p in PurePosixPath(name).parents}
    if any(m.isdir() and n not in allowed_dirs for n, m in entries.items()):
        raise Error("Archive contains an unexpected directory")
    # archive_index 保留成员的物理顺序。按该顺序读取可避免在 stage 遍历顺序不同时反复回绕解压 gzip。
    for name, member in entries.items():
        if name not in expected:
            continue  # 例外载荷由 verify_fpk 单独检查。
        path = expected[name]
        with archive.extractfile(member) as stream:
            actual = hashlib.file_digest(stream, "sha256").hexdigest()
        if actual != sha(path):
            raise Error(f"Archive bytes differ from verified stage: {name}")
        if check_modes:
            desired = path.stat().st_mode & 0o7777 if stage_modes else (0o755 if executable(name, path) else 0o644)
            if desired not in (0o644, 0o755) or member.mode & 0o7777 != desired:
                raise Error(f"Archive Unix mode mismatch: {name}")
    if check_modes and any(m.isdir() and m.mode & 0o7777 != 0o755 for m in entries.values()):
        raise Error("Archive directory Unix mode mismatch")


def verify_fpk(fpk: Path, stage: Path, scratch: Path, check_modes: bool = True,
               stage_modes: bool = False, package_mode: str | None = None) -> dict:
    validate_stage(stage, package_mode)
    mode = validate_package_mode(stage, package_mode)
    outer_expected, payload_expected = expected_archives(stage)
    original_manifest = read_assignments(stage / "manifest")
    outer_expected.pop("manifest")
    verified_sha256 = sha(fpk)
    with tarfile.open(disk(fpk), "r:*") as archive:
        entries = archive_index(archive)
        compare_archive(archive, entries, outer_expected, check_modes, ("manifest", "app.tgz"), stage_modes=stage_modes)
        manifest_member = entries["manifest"]
        if manifest_member.size > 1024 * 1024:
            raise Error("Oversized FPK manifest")
        manifest = assignments(archive.extractfile(manifest_member).read().decode("utf-8"))
        for key, value in original_manifest.items():
            if key != "checksum" and manifest.get(key) != value:
                raise Error(f"fnpack changed manifest field: {key}")
        if set(manifest) - set(original_manifest) - {"checksum", "desktop_uidir", "desktop_applaunchname"}:
            raise Error("fnpack added unsupported manifest fields")
        if check_modes and any(entries[n].mode & 0o7777 != 0o644 for n in ("manifest", "app.tgz")):
            raise Error("FPK metadata Unix mode mismatch")
        payload = scratch / "verify-app.tgz"
        with archive.extractfile(entries["app.tgz"]) as src, payload.open("wb") as out:
            shutil.copyfileobj(src, out)
        with payload.open("rb") as stream:
            checksum = hashlib.file_digest(stream, "md5").hexdigest()
        if manifest.get("checksum") != checksum:
            raise Error("FPK manifest payload checksum mismatch")
        with tarfile.open(payload, "r:*") as inner:
            compare_archive(inner, archive_index(inner), payload_expected, check_modes, stage_modes=stage_modes)
    if sha(fpk) != verified_sha256:
        raise Error("FPK changed during verification")
    return {"package_mode": mode, "min_full_version": MIN_FULL_VERSION,
            "fpk_sha256": verified_sha256,
            "payload_files": len(payload_expected), "payload_md5": checksum,
            "unix_modes_verified": check_modes, "runtime_bytes_verified": mode == "full",
            "payload_bytes_verified": True, "source_present": mode == "full",
            "tui_verified": True, "licenses_verified": True}


def write_tar_entry(out, member, stream=None, mode=0o644):
    member = copy.copy(member)
    member.mode = mode
    member.uid = member.gid = 0
    member.uname = member.gname = "root"
    member.pax_headers = {}  # 让 tarfile 重新生成长文件名，而不是沿用过期的头覆盖。
    out.addfile(member, stream)


def normalize_fpk(raw: Path, target: Path, stage: Path, scratch: Path) -> dict:
    verify_fpk(raw, stage, scratch, check_modes=False)
    outer_expected, payload_expected = expected_archives(stage)
    payload = scratch / "normalized-app.tgz"
    with tarfile.open(scratch / "verify-app.tgz", "r:*") as inner, tarfile.open(payload, "w:gz") as out:
        for name, member in archive_index(inner).items():
            stream = inner.extractfile(member) if member.isfile() else None
            try:
                mode = 0o755 if member.isdir() or executable(name, payload_expected[name]) else 0o644
                write_tar_entry(out, member, stream, mode)
            finally:
                if stream:
                    stream.close()
    with payload.open("rb") as stream:
        checksum = hashlib.file_digest(stream, "md5").hexdigest()
    with tarfile.open(disk(raw), "r:*") as archive, tarfile.open(disk(target), "w:gz") as out:
        for name, member in archive_index(archive).items():
            mode = 0o644
            if name == "app.tgz":
                member = copy.copy(member)
                member.size = payload.stat().st_size
                with payload.open("rb") as stream:
                    write_tar_entry(out, member, stream)
            elif name == "manifest":
                text = archive.extractfile(member).read().decode("utf-8")
                text, count = re.subn(r"(?m)^checksum\s*=.*$", f"checksum              = {checksum}", text)
                if count != 1:
                    raise Error("Expected exactly one fnpack manifest checksum")
                data = text.encode("utf-8")
                member = copy.copy(member)
                member.size = len(data)
                write_tar_entry(out, member, io.BytesIO(data))
            else:
                if member.isdir() or executable(name, outer_expected[name]):
                    mode = 0o755
                stream = archive.extractfile(member) if member.isfile() else None
                try:
                    write_tar_entry(out, member, stream, mode)
                finally:
                    if stream:
                        stream.close()
    return verify_fpk(target, stage, scratch)


def require_verification(report: dict, mode: str) -> None:
    if (not isinstance(report, dict) or report.get("package_mode") != mode
            or report.get("min_full_version") != MIN_FULL_VERSION
            or type(report.get("payload_files")) is not int or report["payload_files"] <= 0
            or not isinstance(report.get("payload_md5"), str)
            or not re.fullmatch(r"[0-9a-f]{32}", report["payload_md5"])
            or not isinstance(report.get("fpk_sha256"), str)
            or not re.fullmatch(r"[0-9a-f]{64}", report["fpk_sha256"])
            or any(report.get(key) is not True for key in
                   ("unix_modes_verified", "payload_bytes_verified", "tui_verified", "licenses_verified"))
            or report.get("runtime_bytes_verified") is not (mode == "full")
            or report.get("source_present") is not (mode == "full")):
        raise Error("Incomplete/invalid production FPK verification receipt: " + mode)


def publish_verified_pair(dist: Path, packages: dict, reports: dict, pair_report: dict, version: str) -> dict:
    """双包全部校验后才落盘；独占链接拒绝覆盖，失败撤回本事务自己的文件。"""
    if (set(packages) != set(PACKAGE_MODES) or set(reports) != set(PACKAGE_MODES)
            or pair_report.get("stage_pair_verified") is not True
            or pair_report.get("tui_preserved") is not True
            or type(pair_report.get("excluded_source_files")) is not int
            or pair_report["excluded_source_files"] <= 0):
        raise Error("Missing verified full/upgrade package pair")
    for mode in PACKAGE_MODES:
        require_verification(reports[mode], mode)
    if (reports['full']['payload_files'] - reports['upgrade']['payload_files'] != pair_report['excluded_source_files']
            or reports['full']['payload_md5'] == reports['upgrade']['payload_md5']):
        raise Error("FPK receipts disagree with verified source-only package difference")
    dist = absolute(dist)
    names = [package_name(version, mode) + suffix for mode in PACKAGE_MODES for suffix in ("", ".sha256")]
    for name in names:
        if os.path.lexists(dist / name):
            raise Error("Refusing existing package/checksum: " + str(dist / name))
    dist.parent.mkdir(parents=True, exist_ok=True)
    lock = dist.parent / ("." + dist.name + ".publish.lock")
    with lock.open("x", encoding="ascii") as handle:
        created = []
        made_dist = False
        try:
            with tempfile.TemporaryDirectory(prefix=".fnos-pair-", dir=dist.parent) as tmp:
                pending = Path(tmp)
                result = {}
                for mode in PACKAGE_MODES:
                    name = package_name(version, mode)
                    digest = reports[mode]["fpk_sha256"]
                    if sha(packages[mode]) != digest:
                        raise Error("Verified FPK changed before publication: " + mode)
                    shutil.copyfile(packages[mode], pending / name)
                    if sha(pending / name) != digest or sha(packages[mode]) != digest:
                        raise Error("Verified FPK changed during publication: " + mode)
                    (pending / (name + ".sha256")).write_text(f"{digest}  {name}\n", encoding="ascii")
                    result[mode] = {"fpk": str(dist / name), "sha256": digest, "verification": reports[mode]}
                # 在四个文件全部准备完毕后重新检查所有目标；不吞掉同名文件/悬空链接。
                for name in names:
                    if os.path.lexists(dist / name):
                        raise Error("Refusing existing package/checksum: " + str(dist / name))
                if not dist.exists():
                    dist.mkdir()
                    made_dist = True
                no_links(dist)
                for name in names:
                    source, target = pending / name, dist / name
                    os.link(source, target)
                    created.append((target, source.stat()))
                for mode in PACKAGE_MODES:
                    name = package_name(version, mode)
                    if sha(dist / name) != result[mode]["sha256"]:
                        raise Error("Published FPK SHA256 mismatch")
                return result
        except BaseException:
            for target, identity in reversed(created):
                if target.exists() and os.path.samestat(target.stat(), identity):
                    target.unlink()
            if made_dist and dist.exists() and not any(dist.iterdir()):
                dist.rmdir()
            raise
        finally:
            handle.close()
            lock.unlink()


def build(root: Path, runtime: Path, output: Path, fnpack: Path | None, stage_only=False) -> dict:
    root, runtime = absolute(root), absolute(runtime)
    output = check_output_path(output, root, runtime)
    if not stage_only:
        if fnpack is None:
            raise Error("--fnpack EXPLICIT_PATH is required unless --stage-only")
        fnpack = absolute(fnpack)
        if not fnpack.is_file():
            raise Error("--fnpack must name an existing executable file, not a PATH command")
    with output_transaction(output, BUILD_OWNER, reject_fpk=True) as (generated, scratch):
        common = scratch / "common"
        pins = make_stage(root, runtime, common)
        stages = {"full": (generated if stage_only else scratch) / "stage",
                  "upgrade": (generated if stage_only else scratch) / "stage-upgrade"}
        pair = assemble_variants(common, stages["full"], stages["upgrade"])
        result = {"status": "staged" if stage_only else "built", **pins, **pair, "output": str(output),
                  "signature_verified": False, "renderer_rebuilt": False, "packages": {}}
        snapshots = {mode: stage_snapshot(stage) for mode, stage in stages.items()} if not stage_only else {}
        for mode, stage in stages.items():
            if stage_only:
                hashes = inventory(stage)
                summary = generated / ("stage-files.sha256" if mode == "full" else "stage-upgrade-files.sha256")
                summary.write_text("".join(f"{digest}  {name}\n" for name, digest in sorted(hashes.items())),
                                   encoding="utf-8", newline="\n")
                report = {"stage": str(output / stage.name), "unix_modes_verified": False,
                          "stage_files": len(hashes), "stage_inventory_sha256": sha(summary)}
            else:
                expected = snapshots[mode]
                cwd = scratch / ("fnpack-cwd-" + mode)
                cwd.mkdir()
                completed = subprocess.run([str(fnpack), "build", "--directory", str(stage)], cwd=cwd,
                                           env=isolated_env(scratch / ("home-" + mode)), capture_output=True,
                                           text=True, encoding="utf-8", errors="replace")
                if completed.returncode:
                    raise Error(f"fnpack failed ({completed.returncode}, {mode}): {completed.stdout}\n{completed.stderr}")
                candidates = list(cwd.glob("*.fpk"))
                if len(candidates) != 1:
                    raise Error(f"fnpack must produce exactly one FPK in isolated cwd: {completed.stdout}\n{completed.stderr}")
                if stage_snapshot(stage) != expected:
                    raise Error("fnpack modified the verified stage")
                filename = package_name(pins["version"], mode)
                verification = normalize_fpk(candidates[0], generated / filename, stage, cwd)
                require_verification(verification, mode)
                digest = sha(generated / filename)
                (generated / (filename + ".sha256")).write_text(f"{digest}  {filename}\n", encoding="ascii")
                report = {"fpk": str(output / filename), "sha256": digest, "verification": verification}
            result["packages"][mode] = report
        verify_stage_pair(stages["full"], stages["upgrade"])
        if not stage_only:
            for mode, stage in stages.items():
                if stage_snapshot(stage) != snapshots[mode]:
                    raise Error("fnpack modified the verified stage")
                if sha(generated / package_name(pins["version"], mode)) != result["packages"][mode]["verification"]["fpk_sha256"]:
                    raise Error("Verified FPK changed before publication: " + mode)
        result.update(result["packages"]["full"])  # 保留既有 CLI 回执的完整版字段。
        if stage_only:
            result["note"] = "Stage only; final FPK archive permissions still require verification."
        else:
            result.update({"fnpack_sha256": sha(fnpack), "archive_modes_normalized": True})
        write_json(generated / "build-result.json", result)
    return result


def https_url(url: str) -> str:
    parsed = urllib.parse.urlsplit(url)
    if (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
            or parsed.password is not None or parsed.fragment or any(ord(c) < 33 for c in url)):
        raise Error("Runtime asset URL must be HTTPS without credentials, fragments or whitespace")
    return url


class HTTPSRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return super().redirect_request(req, fp, code, msg, headers, https_url(newurl))


def extract_runtime(archive_path: Path, target: Path) -> Path:
    if target.exists():
        raise Error("Runtime extraction requires a new directory")
    if archive_path.stat().st_size > MAX_ARCHIVE:
        raise Error("Runtime archive too large")
    try:
        with tarfile.open(disk(archive_path), "r:*") as archive:
            entries = archive_index(archive)
            if not entries or any(n != "hermes-src" and not n.startswith("hermes-src/") for n in entries):
                raise Error("Runtime archive must contain only a single hermes-src/ tree")
            target.mkdir(parents=True)
            for name, member in entries.items():
                dest = disk(target / safe_name(name))
                if member.isdir():
                    dest.mkdir(parents=True, exist_ok=True)
                else:
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    with archive.extractfile(member) as src, dest.open("xb") as out:
                        shutil.copyfileobj(src, out)
                    dest.chmod(member.mode & 0o777)
        verify_runtime(target / "hermes-src")
        return target / "hermes-src"
    except BaseException:
        if target.exists():
            shutil.rmtree(disk(target))
        raise


def fetch_runtime(url: str, digest: str, scratch: Path) -> Path:
    https_url(url)
    if not re.fullmatch("[0-9a-fA-F]{64}", digest):
        raise Error("--runtime-sha256 must be the trusted asset's 64-digit SHA256")
    archive = scratch / "runtime.tar.gz"
    # 不读取代理凭据、.netrc、浏览器配置或 HOME 下的配置。
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), HTTPSRedirect())
    with opener.open(url, timeout=60) as response, archive.open("xb") as out:
        https_url(response.url)
        size = 0
        while block := response.read(1024 * 1024):
            size += len(block)
            if size > MAX_ARCHIVE:
                raise Error("Runtime download exceeds size limit")
            out.write(block)
    if sha(archive) != digest.lower():
        raise Error("Runtime asset SHA256 mismatch; not extracted")
    return extract_runtime(archive, scratch / "extracted")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fnpack", type=Path, help="explicit fnpack executable path")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--runtime-dir", type=Path, help="verified hermes-src tree (default: app/hermes-src)")
    group.add_argument("--runtime-archive", type=Path, help="local hermes-src tar.gz; SHA256-verified, extracted to a temp dir")
    group.add_argument("--runtime-url", help="manual CI only: trusted HTTPS hermes-src tar.gz asset")
    parser.add_argument("--runtime-sha256", help="out-of-band SHA256 of --runtime-archive or --runtime-url asset")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "dist")
    parser.add_argument("--stage-only", action="store_true")
    args = parser.parse_args()
    try:
        if args.runtime_url:
            if not args.runtime_sha256:
                raise Error("--runtime-url and --runtime-sha256 must be supplied together")
            # TemporaryDirectory 不会枚举或读取用户 HOME。
            with tempfile.TemporaryDirectory(prefix="fnos-runtime-download-") as tmp:
                runtime = fetch_runtime(args.runtime_url, args.runtime_sha256, Path(tmp))
                result = build(ROOT, runtime, args.output_dir, args.fnpack, args.stage_only)
        elif args.runtime_archive:
            if not args.runtime_sha256:
                raise Error("--runtime-archive and --runtime-sha256 must be supplied together")
            if not re.fullmatch("[0-9a-fA-F]{64}", args.runtime_sha256):
                raise Error("--runtime-sha256 must be the trusted asset's 64-digit SHA256")
            archive = absolute(args.runtime_archive)
            if sha(archive) != args.runtime_sha256.lower():
                raise Error("Runtime archive SHA256 mismatch; not extracted")
            # 解压到自动清理的临时目录，项目内不留下 hermes-src 目录树。
            with tempfile.TemporaryDirectory(prefix="fnos-runtime-archive-") as tmp:
                runtime = extract_runtime(archive, Path(tmp) / "extracted")
                result = build(ROOT, runtime, args.output_dir, args.fnpack, args.stage_only)
        else:
            if args.runtime_sha256:
                raise Error("--runtime-sha256 is only valid with --runtime-archive or --runtime-url")
            result = build(ROOT, args.runtime_dir or ROOT / "app/hermes-src", args.output_dir,
                           args.fnpack, args.stage_only)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except (Error, OSError, ValueError, KeyError, TypeError, tarfile.TarError) as error:
        print(f"build-fpk: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
