"""Prefetch official PM pins; only this process's GitHub transport is accelerated.

No install, receipt, lock, global Git configuration or Source identity is changed.
The caller owns origin validation, the Git wrapper environment and process-group
cancellation. Completed archives and resumable partials remain PM-owned.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import importlib
import json
import logging
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request


FAILED = "GitHub 依赖预取失败，请检查网络或加速配置后重试；可用缓存和断点将保留。"
INVALID_PREFIX = "GitHub 加速地址无效，必须使用不含凭据、查询或片段的 HTTPS 前缀。"
INVALID_SOURCE = "GitHub 依赖预取失败：上游源码目录无效或 PM 来源不一致。"
INVALID_REVISION = "GitHub 依赖预取失败：目标版本必须是完整的 40 位提交哈希。"
REVISION_FAILED = "GitHub 依赖预取失败：无法取得或确认目标提交的锁文件。"
INVALID_LOCK = "GitHub 依赖预取失败：锁文件格式无效或所选依赖缺少当前平台的完整 pin。"
UNKNOWN_PACKAGE = "目标版本增加了当前依赖管理器不认识的软件包，跳过预取，交由官方更新流程下载和安装。"
_SAFE_HEADERS = frozenset({
    "user-agent", "accept", "accept-encoding", "range", "if-range",
    "if-match", "if-none-match", "if-modified-since", "if-unmodified-since",
})


class PrefetchError(RuntimeError):
    """Only fixed, URL-free messages may be passed to this exception."""


def accelerator_prefix(value: str) -> str:
    value = value.strip()
    try:
        parts = urllib.parse.urlsplit(value)
        if (len(value) > 2048 or re.search(r"[\x00-\x20\x7f\\]", value)
                or re.search(r"%0[ad]", value, re.I)
                or parts.scheme != "https" or not parts.hostname
                or parts.username is not None or parts.password is not None
                or "?" in value or "#" in value or parts.port == 0):
            raise ValueError
    except ValueError:
        raise PrefetchError(INVALID_PREFIX) from None
    return value.rstrip("/") + "/"


def public_github_url(url: str) -> bool:
    """Conservative anonymous-only allowlist; query-bearing URLs may be signed.

    Do not probe GitHub's API to decide repository visibility. Only anonymous
    release/raw requests qualify; private downloads requiring auth stay direct.
    """
    try:
        parts = urllib.parse.urlsplit(url)
        if (parts.scheme != "https" or parts.port not in (None, 443)
                or parts.username is not None or parts.password is not None
                or "?" in url or "#" in url or re.search(r"[\x00-\x20\x7f\\]", url)):
            return False
        path = urllib.parse.unquote(parts.path)
        if (re.search(r"[\x00-\x20\x7f\\]", path)
                or any(segment in (".", "..") for segment in path.split("/"))):
            return False
        if parts.hostname == "github.com":
            return re.fullmatch(r"/[^/]+/[^/]+/releases/download/[^/]+/.+", parts.path) is not None
        return parts.hostname == "raw.githubusercontent.com" and bool(parts.path.strip("/"))
    except (ValueError, TypeError):
        return False


def _credential_headers(headers) -> bool:
    return any(re.search(r"auth|cookie|token|api[-_]?key", name, re.I) for name, _ in headers)


class AcceleratedOpen:
    """A transport-only adapter: never mutate the caller's canonical Request.

    A fresh opener has neither inherited addheaders, cookies nor auth handlers.
    build_opener still installs urllib's standard environment ProxyHandler.
    """

    def __init__(self, original, anonymous, prefix: str, inherited_headers=()):
        self.original = original
        self.anonymous = anonymous
        self.prefix = prefix
        self.inherited_headers = tuple(inherited_headers)
        self.direct_chain = threading.local()

    def __call__(self, fullurl, data=None, timeout=socket._GLOBAL_DEFAULT_TIMEOUT):
        # urllib redirects/auth retries recursively call the same opener.open.
        # An excluded request must keep its entire redirect chain direct, even
        # if a later hop has lost its auth headers or acquired a GitHub URL.
        if getattr(self.direct_chain, "active", False):
            return self.original(fullurl, data=data, timeout=timeout)
        request = fullurl if isinstance(fullurl, urllib.request.Request) else urllib.request.Request(fullurl)
        headers = request.header_items()
        if (data is not None or request.data is not None or request.get_method() not in ("GET", "HEAD")
                or not public_github_url(request.full_url)
                or _credential_headers(headers) or _credential_headers(self.inherited_headers)):
            self.direct_chain.active = True
            try:
                return self.original(fullurl, data=data, timeout=timeout)
            finally:
                self.direct_chain.active = False
        clean = urllib.request.Request(
            self.prefix + request.full_url,
            headers={key: value for key, value in headers if key.lower() in _SAFE_HEADERS},
            method=request.get_method(),
        )
        return self.anonymous.open(clean, timeout=timeout)


@contextmanager
def accelerated_transport(downloader, prefix: str, progress=None):
    opener = downloader._OPENER
    original_attribute = opener.__dict__.get("open")
    had_attribute = "open" in opener.__dict__
    transport = opener.open
    if prefix:
        anonymous = urllib.request.build_opener(
            downloader._HttpsRedirectHandler(),
            urllib.request.HTTPSHandler(context=downloader._https_context()),
        )
        transport = AcceleratedOpen(transport, anonymous, prefix, opener.addheaders)
    nesting = threading.local()

    def measured_open(*args, **kwargs):
        if getattr(nesting, "active", False):
            return transport(*args, **kwargs)
        nesting.active = True
        started = time.monotonic()
        try:
            result = transport(*args, **kwargs)
            if progress is not None:
                progress.latency_ms = (time.monotonic() - started) * 1000
            return result
        finally:
            nesting.active = False

    opener.open = measured_open
    try:
        yield
    finally:
        if had_attribute:
            opener.open = original_attribute
        else:
            del opener.open


def _git(source: Path, *args: str):
    # Inherit the caller's wrapper/environment and process group. Never echo Git
    # output: even a transport error may contain an authenticated remote URL.
    return subprocess.run(
        ["git", "-C", str(source), *args], stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False,
    )


def lock_bytes(source: Path, revision: str | None) -> bytes:
    if revision is None:
        return (source / "pm" / "lock.json").read_bytes()
    if re.fullmatch(r"[a-fA-F0-9]{40}", revision) is None:
        raise PrefetchError(INVALID_REVISION)
    revision = revision.lower()
    if _git(source, "cat-file", "-e", revision + "^{commit}").returncode:
        print("正在取得目标版本的依赖锁文件……", flush=True)
        if _git(source, "fetch", "--no-tags", "--depth=1", "origin", revision).returncode:
            raise PrefetchError(REVISION_FAILED)
        fetched = _git(source, "rev-parse", "--verify", "FETCH_HEAD")
        if fetched.returncode or fetched.stdout.strip().lower() != revision.encode("ascii"):
            raise PrefetchError(REVISION_FAILED)
    result = _git(source, "show", revision + ":pm/lock.json")
    if result.returncode:
        raise PrefetchError(REVISION_FAILED)
    return result.stdout


def load_pm(source: Path):
    if not source.is_absolute() or not (source / "pm" / "__init__.py").is_file():
        raise PrefetchError(INVALID_SOURCE)
    source = source.resolve()
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(source))
    pm = importlib.import_module("pm")
    if Path(pm.__file__).resolve() != source / "pm" / "__init__.py":
        raise PrefetchError(INVALID_SOURCE)
    return pm


def select_artifacts(lockfile):
    from pm import paths
    from pm.defaults import default_packages
    from pm.install import _installed_location
    from pm.lock import Facts
    from pm.package import StatePackage
    from pm.registry import all_packages, source_install_packages, tool_roots, walk
    from pm.store import current_target

    names = lockfile.names()
    if set(names) - set(all_packages()):
        print(UNKNOWN_PACKAGE, flush=True)
        return [], 0
    target = current_target()
    runtime = source_install_packages(names)
    roots = list(dict.fromkeys(runtime + tool_roots(runtime) + default_packages(names, target=target)))
    stores = tuple(dict.fromkeys((paths.store_root(), paths.writable_store_root())))
    # strict=True also prevents the upstream non-strict reader from writing a
    # .corrupt backup while doing what must be a read-only installed lookup.
    facts = {root: Facts(root / "facts.json", strict=True) for root in stores}
    artifacts, seen, skipped = [], set(), 0
    for package in walk(roots):
        if isinstance(package, StatePackage):
            continue
        pins = lockfile.artifacts(package.name, target)
        if not lockfile.version(package.name) or not pins or any("sha256" not in pin for pin in pins):
            raise PrefetchError(INVALID_LOCK)
        if _installed_location(package, lockfile, target, heal=False, roots=stores, root_facts=facts) is not None:
            skipped += 1
            continue
        for pin in pins:
            identity = (pin["url"], pin["sha256"])
            if identity not in seen:
                seen.add(identity)
                artifacts.append(pin)
    return artifacts, skipped


class Progress:
    def __init__(self):
        self.last = None
        self.when = 0.0
        self.latency_ms = None

    def __call__(self, done, total, ranges):
        # URL/range keys and cached bytes must never be treated as network samples.
        now = time.monotonic()
        state = (done, total)
        if state == self.last:
            return
        if (self.last is not None and self.last[1] == total and done >= self.last[0]
                and now - self.when < 1 and not (total and done >= total)):
            return
        self.last, self.when = state, now
        print("[fnos-download] " + json.dumps({
            "done": done, "total": total or None, "latencyMs": self.latency_ms,
        }), flush=True)


def prefetch(source: Path, revision: str | None, prefix: str) -> None:
    load_pm(source)
    from pm import downloader, paths
    from pm.lock import Lockfile, SCHEMA
    from pm.store import Store

    raw = lock_bytes(source, revision)
    document = json.loads(raw.decode("utf-8-sig"))
    if (not isinstance(document, dict) or document.get("schema") != SCHEMA
            or not isinstance(document.get("packages"), dict)):
        raise PrefetchError(INVALID_LOCK)
    # Lockfile's constructor is non-strict. Validate before giving it a temporary
    # snapshot, so no parse-recovery path can write into the upstream checkout.
    with tempfile.TemporaryDirectory(prefix="fnos-prefetch-lock-") as directory:
        snapshot = Path(directory) / "lock.json"
        snapshot.write_bytes(raw)
        artifacts, skipped = select_artifacts(Lockfile(snapshot))
    print(f"依赖预取：已跳过 {skipped} 个匹配的已安装工具，待检查 {len(artifacts)} 个文件。", flush=True)
    if not artifacts:
        return
    store = Store(paths.store_root())
    store.root.mkdir(parents=True, exist_ok=True)
    # Same filesystem as Store.publish's atomic rename. Only this disposable
    # directory is cleaned; shared fetch-<sha> entries/partials are never swept.
    print('[fnos-download] {"event":"start"}', flush=True)
    progress = Progress()
    with tempfile.TemporaryDirectory(prefix=".fnos-prefetch-", dir=store.root) as directory:
        with accelerated_transport(downloader, prefix, progress):
            try:
                store.fetch_many(artifacts, Path(directory), progress=progress)
            except downloader.DownloadError as error:
                if not (isinstance(error, downloader.DownloadTransportError)
                        or isinstance(error.__cause__, downloader.DownloadTransportError)):
                    raise
                print('[fnos-download] {"event":"end"}', flush=True)
                print("依赖预取连接失败，已保留缓存和断点；剩余时间暂无法估算，交由官方安装或更新流程决定必需与可选依赖的处理。", flush=True)
                return
    print('[fnos-download] {"event":"end"}', flush=True)
    print("依赖预取完成，官方 PM 将继续校验并安装。", flush=True)


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise PrefetchError("GitHub 依赖预取参数无效，请指定 --source 和可选的 --revision。")


def main(argv=None) -> int:
    value = os.environ.get("FNOS_GITHUB_ACCELERATOR", "").strip()
    arguments = sys.argv[1:] if argv is None else argv
    if not value and "--direct" not in arguments:
        return 0
    # Upstream retry warnings embed exception URLs. This is a one-shot helper;
    # only our fixed messages and byte counts are allowed onto the task log.
    previous_logging = logging.root.manager.disable
    logging.disable(logging.CRITICAL)
    try:
        parser = _Parser(description="预取官方 PM 依赖，仅加速匿名 GitHub 文件下载。")
        parser.add_argument("--source", required=True, type=Path)
        parser.add_argument("--revision")
        parser.add_argument("--direct", action="store_true")
        args = parser.parse_args(arguments)
        prefix = accelerator_prefix(value) if value else ""
        if args.revision is not None and not re.fullmatch(r"[a-fA-F0-9]{40}", args.revision):
            raise PrefetchError(INVALID_REVISION)
        prefetch(args.source, args.revision, prefix)
        return 0
    except PrefetchError as error:
        print(str(error), file=sys.stderr, flush=True)
        return 1
    except KeyboardInterrupt:
        print("GitHub 依赖预取已取消，可用缓存和断点将保留。", file=sys.stderr, flush=True)
        return 130
    except Exception:
        print(FAILED, file=sys.stderr, flush=True)
        return 1
    finally:
        logging.disable(previous_logging)


if __name__ == "__main__":
    raise SystemExit(main())
