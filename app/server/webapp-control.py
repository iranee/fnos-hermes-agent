import argparse
import base64
import contextlib
import copy
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import socket
import sys
from urllib.parse import urlsplit


class ControlError(RuntimeError):
    def __init__(self, message, status=503):
        super().__init__(message)
        self.status = status


LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1", "[::1]"}


def query(home, verb):
    from hermes_cli.gateway_client import private_control_query

    request = json.dumps({"protocol": 1, "id": 1, "verb": verb, "params": {}}).encode() + b"\n"
    response = json.loads(private_control_query(home, request, timeout=4).split(b"\n", 1)[0])
    if response.get("ok") is not True:
        raise ControlError("Gateway refused WebApp control; check the installed core and gateway log")
    return response["result"]


def assert_idle(home):
    from gateway.status import get_running_pid

    if not get_running_pid(cleanup_stale=False):
        return
    work = query(home, "active-work")
    if not isinstance(work, dict) or not isinstance(work.get("active_work"), list):
        raise ControlError("Cannot verify whether the gateway is busy; no service was stopped")
    if work["active_work"] or work.get("active_agents", 0):
        raise ControlError("Gateway has active tasks; wait for them to finish before changing WebApp settings", 409)


def source_kernel_root():
    # Presence, not truthiness: a partial/empty source selection must not use package assets.
    if not any(name in os.environ for name in ("FNOS_KERNEL_ID", "FNOS_KERNEL_ROOT")):
        return None
    from hermes_cli.config import get_project_root

    try:
        kernel_id = os.environ.get("FNOS_KERNEL_ID", "")
        if not re.fullmatch(r"[a-f0-9]{32}", kernel_id):
            raise ValueError("FNOS_KERNEL_ID must be 32 lowercase hex characters")
        data = Path(os.environ.get("DATA_DIR", ""))
        selected = Path(os.environ.get("FNOS_KERNEL_ROOT", ""))
        if not data.is_absolute() or data == Path(data.anchor) or not selected.is_absolute():
            raise ValueError("DATA_DIR and FNOS_KERNEL_ROOT must be explicit absolute directories")
        # Never trust FNOS_KERNEL_ROOT as a boundary; a source kernel lives under DATA only.
        expected = data / ".hermes-src" / kernel_id / "src"
        for directory in (data, expected.parent.parent, expected.parent, expected):
            if directory.is_symlink() or not directory.is_dir():
                raise ValueError(f"Not a real source kernel directory: {directory}")
        real_root = data.resolve(strict=True) / ".hermes-src" / kernel_id / "src"
        if expected.resolve(strict=True) != real_root:
            raise ValueError("Source kernel escapes its kernel store")
        for root in (selected, Path(get_project_root())):
            if (root not in (expected, real_root) or root.is_symlink() or not root.is_dir()
                    or root.resolve(strict=True) != real_root):
                raise ValueError("Project root and FNOS_KERNEL_ROOT must match .hermes-src/FNOS_KERNEL_ID/src")
        return real_root
    except (OSError, ValueError, RuntimeError) as exc:
        raise ControlError(f"Invalid source kernel selection; refusing package fallback ({exc})") from exc


def source_assets_ready(root, product, dist):
    # The upstream hash walker follows links; do not let a product directory redirect it.
    directory = root
    for part in dist.relative_to(root).parts:
        directory /= part
        if directory.is_symlink():
            raise ControlError(f"Source {product} assets must use real directories: {directory}")
        if not directory.is_dir():
            return False
    if not (dist / "index.html").is_file() or os.path.lexists(dist / ".hermes-stale"):
        return False
    for entry in dist.rglob("*"):
        if entry.is_symlink():
            raise ControlError(f"Source {product} assets must not redirect outside their build: {entry}")
    from hermes_cli.source_build import source_product_current

    return source_product_current(root, product, dist)


def assets_ready():
    root = source_kernel_root()
    if root is not None:
        return source_assets_ready(root, "webapp", root / "apps" / "desktop" / "dist-webapp")
    from hermes_cli.config import get_project_root
    from hermes_cli.webapp import webapp_dist_dir, webapp_bundle_stale

    dist = webapp_dist_dir(get_project_root())
    return (dist / "index.html").is_file() and not webapp_bundle_stale(dist)


def webapp_version(ready):
    # Resolve selection outside the metadata error handler: invalid source
    # selections must remain fatal, never fall back to an older packaged build.
    root = source_kernel_root()
    source = root is not None
    if not source:
        from hermes_cli.config import get_project_root
        from hermes_cli.webapp import webapp_dist_dir

        root = get_project_root()
        dist = webapp_dist_dir(root)
    else:
        dist = root / "apps" / "desktop" / "dist-webapp"
    if not ready:
        return None
    try:
        path = dist / "hermes-build.json"
        if dist.is_symlink() or path.is_symlink() or not path.is_file() or path.stat().st_size > 65536:
            return None
        raw = path.read_bytes()
        receipt = json.loads(raw)
        if not isinstance(receipt, dict) or type(receipt.get("schema")) is not int or receipt["schema"] != 1:
            return None
        if receipt.get("product") != "webapp":
            return None
        # Official schema-1 receipts may omit version. Only an explicit product
        # semver is usable; build identity comes from the verified outputHash,
        # never node, sourceHash, the package tag or the gateway's core version.
        version = receipt.get("version")
        if "version" in receipt and (not isinstance(version, str) or len(version) > 128 or not re.fullmatch(
                r"v?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
                r"(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?"
                r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?", version)):
            return None
        inputs = receipt.get("inputs")
        if (not isinstance(inputs, dict) or not isinstance(inputs.get("prepared"), list)
                or not isinstance(inputs.get("env"), list)
                or not all(isinstance(receipt.get(key), str) and receipt[key] for key in ("platform", "arch", "node"))
                or not all(isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value)
                           for value in (inputs.get("sourceHash"), receipt.get("outputHash")))):
            return None
        if not source:
            # Package readiness historically only checks index/stale markers.
            # Version attribution additionally needs the package's exact renderer
            # inventory and the original compiler receipt, not its core tag.
            package = json.loads((root / ".fnos-runtime.json").read_text(encoding="utf-8"))
            renderer = package["renderer"]
            files = renderer["files"]
            if (not isinstance(files, dict) or "index.html" not in files
                    or files.get("hermes-build.json") != hashlib.sha256(raw).hexdigest()
                    or renderer.get("official_receipt_sha256") != files["hermes-build.json"]):
                return None
            entries = list(dist.rglob("*"))
            if any(entry.is_symlink() for entry in entries):
                return None
            if {entry.relative_to(dist).as_posix() for entry in entries if entry.is_file()} != set(files):
                return None
            for name, expected in files.items():
                entry = dist / name
                if not entry.resolve().is_relative_to(dist.resolve()):
                    return None
                with entry.open("rb") as stream:
                    if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                        return None
        return {"version": version, "build": receipt["outputHash"][:12]}
    except (OSError, ValueError, KeyError, TypeError):
        return None


def dashboard_assets_ready():
    root = source_kernel_root()
    if root is not None:
        return source_assets_ready(root, "web", root / "hermes_cli" / "web_dist")
    from hermes_cli.config import get_project_root

    root = get_project_root()
    dist = root / "hermes_cli" / "web_dist"
    if not (root / ".fnos-runtime.json").is_file():
        # A kernel found on the device without a package receipt has no file list to compare.
        return (dist / "index.html").is_file()
    try:
        receipt = json.loads((root / ".fnos-runtime.json").read_text(encoding="utf-8"))
        files = receipt["dashboard"]["files"]
        if "index.html" not in files or "hermes-build.json" not in files:
            return False
        if {p.relative_to(dist).as_posix() for p in dist.rglob("*") if p.is_file()} != set(files):
            return False
        for name, expected in files.items():
            path = dist / name
            if not path.resolve().is_relative_to(dist.resolve()) or path.is_symlink():
                return False
            with path.open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                    return False
        return True
    except (OSError, ValueError, KeyError, TypeError):
        return False


def gate_engaging_url(value):
    if not isinstance(value, str) or not value.strip():
        return ""
    host = (urlsplit(value.strip()).hostname or "").lower()
    return value.strip() if host and host not in LOOPBACK_HOSTS else ""


def environment_public_url(name):
    if gate_engaging_url(os.environ.get(name, "")):
        raise ControlError(f"{name} in the environment forces a separate sign-in; remove it from .env and restart", 409)


def drop_public_urls(config):
    changed = False
    for section in ("webapp", "dashboard"):
        value = config.get(section)
        # 外部访问开启时，WebApp 的公开地址是用户有意保留的反代地址。
        if section == "webapp" and isinstance(value, dict) and external_host(value.get("host")):
            continue
        if isinstance(value, dict) and "public_url" in value:
            value.pop("public_url")
            changed = True
    return changed


def wildcard_host(value):
    if not isinstance(value, str):
        return False
    host = value.strip()
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    try:
        return ipaddress.ip_address(host).is_unspecified
    except ValueError:
        return False


THIS_NETWORK = ipaddress.ip_network("0.0.0.0/8")


def specific_host(value):
    # 与官方 gateway.webapp_listener._specific_address 的 IPv4 部分一致：一块网卡能持有的单个地址。
    if not isinstance(value, str):
        return ""
    try:
        address = ipaddress.IPv4Address(value.strip())
    except ValueError:
        return ""
    if (address.is_loopback or address.is_unspecified or address.is_multicast or address.is_reserved
            or address in THIS_NETWORK):
        return ""
    return str(address)


def external_host(value):
    return wildcard_host(value) or bool(specific_host(value))


def host_assigned(host):
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.bind((host, 0))
        return True
    except OSError:
        return False


def specific_host_supported():
    # 0.23.4 起官方监听才接受单个本机地址，旧内核会把它当成无效配置并关掉 WebApp。
    try:
        from gateway import webapp_listener
    except ImportError:
        return False
    return hasattr(webapp_listener, "loopback_companion")


def external_bind(host):
    specific = specific_host(host)
    if specific:
        return {"external": True, "host": specific, "host_available": host_assigned(specific)}
    return {"external": wildcard_host(host)}


BASIC_AUTH_ENV = {"username": "HERMES_DASHBOARD_BASIC_AUTH_USERNAME",
                  "password_hash": "HERMES_DASHBOARD_BASIC_AUTH_PASSWORD_HASH",
                  "password": "HERMES_DASHBOARD_BASIC_AUTH_PASSWORD"}
BASIC_AUTH_PLUGIN_KEYS = {"basic", "dashboard_auth/basic"}


def basic_auth_block(config):
    dashboard = config.get("dashboard")
    if dashboard is None:
        return {}
    if not isinstance(dashboard, dict):
        raise ValueError("dashboard configuration must be a mapping")
    basic = dashboard.get("basic_auth")
    if basic is None:
        return {}
    if not isinstance(basic, dict):
        raise ValueError("dashboard.basic_auth configuration must be a mapping")
    return basic


def basic_auth_text(basic, key):
    value = basic.get(key)
    return value.strip() if isinstance(value, str) else ""


def basic_auth_env():
    return sorted(name for name in BASIC_AUTH_ENV.values() if os.environ.get(name, "").strip())


def hash_sign_in_password(password):
    # 与官方 plugins.dashboard_auth.basic.hash_password 相同的格式和参数，校验时参数取自字符串本身。
    salt = secrets.token_bytes(16)
    derived = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2**14, r=8, p=1, dklen=32, maxmem=0)
    return "scrypt$16384$8$1$" + base64.b64encode(salt).decode() + "$" + base64.b64encode(derived).decode()


def sign_in_password_matches(password, stored):
    # 同一个密码再保存一次不换盐：换了就算配置有变，网关会白白重启一次。只认本文件生成的参数。
    prefix = "scrypt$16384$8$1$"
    if not isinstance(stored, str) or not stored.startswith(prefix):
        return False
    try:
        salt, derived = (base64.b64decode(part, validate=True) for part in stored[len(prefix):].split("$"))
        actual = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2**14, r=8, p=1, dklen=len(derived), maxmem=0)
    except ValueError:
        return False
    return secrets.compare_digest(actual, derived)


def external_settings(home):
    from hermes_cli.config import require_readable_config_before_write

    try:
        config = require_readable_config_before_write(home / "config.yaml")
        webapp = config.get("webapp", {})
        if not isinstance(webapp, dict):
            raise ValueError("webapp configuration must be a mapping")
        basic = basic_auth_block(config)
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        raise ControlError("Existing config.yaml is unreadable or invalid; file preserved", 409) from exc
    public_url = webapp.get("public_url")
    bind = external_bind(webapp.get("host"))
    return {"enabled": bind["external"],
            "host": bind.get("host") or ("0.0.0.0" if bind["external"] else ""),
            "host_available": bind.get("host_available", True),
            "host_supported": specific_host_supported(),
            "webapp_enabled": webapp.get("enabled") is True,
            "username": os.environ.get(BASIC_AUTH_ENV["username"], "").strip() or basic_auth_text(basic, "username"),
            "password_set": bool(os.environ.get(BASIC_AUTH_ENV["password_hash"], "").strip()
                                 or os.environ.get(BASIC_AUTH_ENV["password"], "").strip()
                                 or basic_auth_text(basic, "password_hash") or basic_auth_text(basic, "password")),
            "env_managed": bool(basic_auth_env()),
            "public_url": public_url.strip() if isinstance(public_url, str) else ""}


def configure_external(home, payload):
    from hermes_cli.config import require_readable_config_before_write, atomic_config_replace

    enabled = payload.get("enabled")
    if not isinstance(enabled, bool):
        raise ValueError("enabled must be boolean")
    username = payload.get("username", "")
    password = payload.get("password", "")
    if not isinstance(username, str) or not isinstance(password, str):
        raise ValueError("username and password must be text")
    username = username.strip()
    host = payload.get("host", "")
    if not isinstance(host, str):
        raise ValueError("host must be text")
    host = host.strip()
    path = home / "config.yaml"
    config = require_readable_config_before_write(path)
    before = copy.deepcopy(config)
    webapp = config.get("webapp", {})
    if not isinstance(webapp, dict):
        raise ValueError("webapp configuration must be a mapping")
    webapp = dict(webapp)
    if not enabled:
        # 只收回监听地址，登录账号保留，下次开启不用重填。
        if external_host(webapp.get("host")):
            webapp["host"] = "127.0.0.1"
            webapp.pop("public_url", None)
            config["webapp"] = webapp
    else:
        basic = dict(basic_auth_block(config))
        if basic_auth_env():
            if username or password:
                raise ControlError("Sign-in account is set by HERMES_DASHBOARD_BASIC_AUTH_* in .env; change it there and leave these fields empty", 409)
            current = external_settings(home)
            if not current["username"] or not current["password_set"]:
                raise ControlError("Sign-in account in .env is incomplete; set both the username and the password there", 409)
        else:
            if username:
                if not re.fullmatch(r"[^\s\x00-\x1f\x7f]{1,64}", username):
                    raise ValueError("Sign-in username must be 1 to 64 characters without spaces")
                basic["username"] = username
            if not basic_auth_text(basic, "username"):
                raise ValueError("External access needs a sign-in username; enter one and save again")
            if password:
                if not 8 <= len(password) <= 256:
                    raise ValueError("Sign-in password must be 8 to 256 characters long")
                if not sign_in_password_matches(password, basic.get("password_hash")):
                    basic["password_hash"] = hash_sign_in_password(password)
                basic.pop("password", None)
            if not basic_auth_text(basic, "password_hash") and not basic_auth_text(basic, "password"):
                raise ValueError("External access needs a sign-in password; enter one and save again")
            # 固定签名密钥，网关重启后已登录的浏览器不用重新登录。
            if not basic_auth_text(basic, "secret"):
                basic["secret"] = secrets.token_urlsafe(32)
            if not isinstance(config.get("dashboard"), dict):
                config["dashboard"] = {}
            config["dashboard"]["basic_auth"] = basic
        plugins = config.get("plugins")
        disabled = plugins.get("disabled") if isinstance(plugins, dict) else None
        if isinstance(disabled, list) and any(name in BASIC_AUTH_PLUGIN_KEYS for name in disabled):
            plugins["disabled"] = [name for name in disabled if name not in BASIC_AUTH_PLUGIN_KEYS]
        port = webapp.get("port", 9120)
        if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
            port = 9120
        current = webapp.get("host")
        if host and not wildcard_host(host):
            target = specific_host(host)
            if not target:
                raise ValueError("External address must be an IPv4 address of this machine")
            if target != specific_host(current):
                if not specific_host_supported():
                    raise ControlError("This Hermes version cannot open external access on one address only; update Hermes or choose all network interfaces", 409)
                if not host_assigned(target):
                    raise ValueError("External address is not assigned to this machine")
                webapp["host"] = target
        elif host:
            if not wildcard_host(current):
                webapp["host"] = "0.0.0.0"
        elif not external_host(current):
            webapp["host"] = "0.0.0.0"
        webapp["port"] = port
        config["webapp"] = webapp
    changed = config != before
    if changed:
        assert_idle(home)
        atomic_config_replace(path, config)
    return {"changed": changed}


def packaged_kernel_root():
    if 'FNOS_PACKAGE_ROOT' not in os.environ:
        return Path(os.environ['APP_DIR']) / 'hermes-src'
    # The panel already chose where the kernel lives; it only has to contain the code.
    selected = Path(os.environ['FNOS_PACKAGE_ROOT'])
    if not selected.is_absolute() or not (selected / 'hermes_cli').is_dir():
        raise ControlError(f'Selected Hermes kernel has no hermes_cli: {selected}')
    return selected


def runtime_release_date(root, info, release_date):
    if info.source != "git":
        return release_date
    try:
        from datetime import datetime
        from zoneinfo import ZoneInfo
        import yaml
        from hermes_cli.config import get_config_path, _expand_env_vars, _merge_managed_overlay
        from hermes_cli.source_check import _git_stdout
        from hermes_cli.update_channel import resolve_update_channel

        if os.environ.get("HERMES_CONFIG_BACKEND", "file") != "file":
            return None
        try:
            raw = Path(get_config_path()).read_text(encoding="utf-8")
        except FileNotFoundError:
            raw = ""
        # Config loaders create backups even on read paths; version probes must not write.
        config = yaml.safe_load(raw)
        if config is None:
            config = {}
        if not isinstance(config, dict):
            return None
        config, _ = _merge_managed_overlay(_expand_env_vars(config))
        if resolve_update_channel(config=config, project_root=root) != "main":
            return release_date
        if not isinstance(info.commit, str) or not re.fullmatch(r"[a-fA-F0-9]{40}", info.commit):
            return None
        stamp = _git_stdout(["show", "-s", "--format=%ct", info.commit + "^{commit}"], cwd=root)
        if not stamp or not stamp.isdigit() or int(stamp) <= 0:
            return None
        day = datetime.fromtimestamp(int(stamp), ZoneInfo("Asia/Shanghai"))
        return f"{day.year}.{day.month}.{day.day}"
    except (ImportError, OSError, ValueError, OverflowError):
        return None
    except yaml.YAMLError:
        return None


def runtime_version():
    import hermes_cli
    from hermes_cli.version_info import get_version_info

    source = source_kernel_root()
    expected = (Path(os.environ["FNOS_KERNEL_ROOT"]) if source is not None
                else packaged_kernel_root())
    if Path(hermes_cli.__file__).resolve().parent.parent != expected.resolve(strict=True):
        raise ControlError("Version module does not belong to the selected Hermes runtime")
    info = get_version_info()
    if info.source == "git" and not (expected / ".git").exists():
        raise ControlError("Version identity refers to a different checkout")
    release_date = runtime_release_date(expected, info, getattr(hermes_cli, "__release_date__", None))
    return {"version": info.display_version, "releaseDate": release_date,
            "commit": info.commit, "root": str(expected)}


def default_config_snapshot(home):
    from hermes_cli import managed_scope
    from hermes_cli.config import (FailedConfigRead, get_config_path, load_config_readonly,
                                   require_readable_config_before_write)

    path = home / "config.yaml"
    if Path(get_config_path()).resolve() != path.resolve():
        raise ControlError("Effective configuration does not belong to this Gateway home", 409)

    def read_bytes(source):
        try:
            return source.read_bytes()
        except FileNotFoundError:
            if source.is_symlink():
                raise ControlError("Configuration source is a dangling symlink; file preserved", 409)
            return None

    raw = read_bytes(path)
    config = require_readable_config_before_write(path)
    directory = managed_scope.get_managed_dir()
    if directory is None:
        # The official resolver uses is_dir(), which can hide access errors.
        # Probe its selected source strictly; only genuine absence is a default.
        override = os.environ.get("HERMES_MANAGED_DIR", "").strip()
        candidate = (Path(override) if override else
                     None if managed_scope._under_pytest() else managed_scope._DEFAULT_MANAGED_DIR)
        if candidate is not None:
            try:
                candidate.stat()
            except FileNotFoundError:
                if candidate.is_symlink():
                    raise ControlError("Managed scope is a dangling symlink", 409)
            else:
                raise ControlError("Managed scope cannot be resolved as a directory", 409)
    managed_raw = read_bytes(directory / "config.yaml") if directory is not None else None
    # Use the pinned core's parser, not its fail-open loader as proof of absence.
    managed = managed_scope.fast_safe_load(managed_raw.decode("utf-8-sig")) if managed_raw is not None else {}
    if managed is None:
        managed = {}
    if not isinstance(managed, dict):
        raise ControlError("Managed configuration must be a mapping; file preserved", 409)
    if managed_scope.load_managed_config() != managed:
        raise ControlError("Managed configuration could not be verified; file preserved", 409)
    effective = load_config_readonly()
    if isinstance(effective, FailedConfigRead):
        raise ControlError("Effective configuration could not be read; file preserved", 409)
    # Never modify the official read-only cache or materialize its defaults/overlay.
    documents = copy.deepcopy((config, managed, effective))
    for document in documents:
        if not isinstance(document, dict) or not isinstance(document.get("webapp", {}), dict):
            raise ControlError("WebApp configuration must be a mapping; file preserved", 409)
        block = document.get("webapp", {})
        if "enabled" in block and type(block["enabled"]) is not bool:
            raise ControlError("webapp.enabled must be boolean; file preserved", 409)
    return documents, (raw, directory, managed_raw)


def configure_default(home):
    from gateway.status import get_running_pid
    from hermes_cli.config import atomic_config_replace

    def require_stopped():
        if get_running_pid(cleanup_stale=False):
            raise ControlError("Gateway is already running; default settings were not changed", 409)

    require_stopped()
    snapshot = default_config_snapshot(home)
    documents, _ = snapshot
    config, managed, effective = documents
    blocks = [document.get("webapp", {}) for document in documents]
    if any("enabled" in block for block in blocks):
        return {"changed": False, **external_bind(effective.get("webapp", {}).get("host"))}
    address = effective.get("webapp", {})
    if (address.get("host", "127.0.0.1") != "127.0.0.1"
            or type(address.get("port", 9120)) is not int or address.get("port", 9120) != 9120
            or any("public_url" in block for block in blocks)
            or os.environ.get("HERMES_WEBAPP_PUBLIC_URL")):
        raise ControlError("Default WebApp requires 127.0.0.1:9120 without a public URL; existing settings preserved", 409)
    assert_idle(home)
    # Best-effort stale-snapshot detection, not a cross-process transaction lock.
    if default_config_snapshot(home) != snapshot:
        raise ControlError("Configuration changed before default WebApp setup; retry after edits finish", 409)
    require_stopped()
    updated = dict(config.get("webapp", {}))
    updated["enabled"] = True
    for key, value in (("host", "127.0.0.1"), ("port", 9120)):
        if key not in address:
            updated.setdefault(key, value)
    config["webapp"] = updated
    atomic_config_replace(home / "config.yaml", config)
    return {"changed": True, "external": False}


def execute(home, action, payload):
    if action == "version":
        return runtime_version()
    # 配置写回：public_url 是有意删除的，atomic_config_write 会把“省略键”当成误删而拒绝写入
    from hermes_cli.config import require_readable_config_before_write, atomic_config_replace
    from gateway.webapp_listener import webapp_settings
    from gateway.status import get_running_pid

    if action == "dashboard-settings":
        from hermes_cli.dashboard_auth.prefix import resolve_public_url

        url = resolve_public_url() or ""
        error = ""
        if gate_engaging_url(url):
            error = "A Dashboard public URL is configured and would force a separate sign-in; start Dashboard again to reset it"
        ready = dashboard_assets_ready()
        if not ready and source_kernel_root() is not None:
            error = error or "Official source Dashboard assets are missing, stale or unverifiable; complete the official source build with PM-managed Node"
        metadata = {}
        if ready:
            try:
                identity = runtime_version()
                metadata["runtime_version"] = {key: identity[key] for key in ("version", "releaseDate", "commit")}
            except (ImportError, OSError, KeyError, ControlError):
                pass
        return {"host": "127.0.0.1", "port": 9119, "public_url": url, "error": error,
                "assets_ready": ready, **metadata}
    if action == "dashboard-prepare":
        if not dashboard_assets_ready():
            if source_kernel_root() is not None:
                raise ControlError("Official source Dashboard assets are missing, stale or unverifiable; complete the official source build with PM-managed Node")
            raise ControlError("Official Dashboard assets are missing or changed; install the complete application package")
        environment_public_url("HERMES_DASHBOARD_PUBLIC_URL")
        path = home / "config.yaml"
        config = require_readable_config_before_write(path)
        changed = drop_public_urls(config)
        if changed:
            atomic_config_replace(path, config)
        return {"ready": True, "changed": changed}
    if action == "check":
        if not assets_ready():
            if source_kernel_root() is not None:
                raise ControlError("Official source WebApp assets are missing, stale or unverifiable; complete the official source build with PM-managed Node")
            raise ControlError("Official WebApp assets are missing or stale; install a matching application package")
        return {"ready": True}
    if action == "idle":
        assert_idle(home)
        return {"idle": True}
    if action == "configure-default":
        if payload:
            raise ValueError("configure-default takes no parameters")
        return configure_default(home)
    if action == "configure":
        enabled = payload.get("enabled")
        if not isinstance(enabled, bool):
            raise ValueError("enabled must be boolean")
        path = home / "config.yaml"
        config = require_readable_config_before_write(path)
        previous = config.get("webapp", {})
        if not isinstance(previous, dict):
            raise ValueError("webapp configuration must be a mapping")
        updated = dict(previous)
        updated["enabled"] = enabled
        if enabled:
            port = payload.get("port", 9120)
            if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
                raise ValueError("Invalid WebApp port")
            if external_host(previous.get("host")):
                # 外部访问已开启：启动 WebApp 不改回本机监听，也不删反代地址。
                updated["port"] = port
            else:
                updated.pop("public_url", None)
                updated.update(host="127.0.0.1", port=port)
        dashboard = config.get("dashboard")
        dashboard_changed = enabled and isinstance(dashboard, dict) and "public_url" in dashboard
        changed = previous != updated or dashboard_changed
        if changed:
            # Check before writing, including enabled:false and false -> true.
            # Disabling only changes webapp.enabled; unrelated settings survive.
            assert_idle(home)
            config["webapp"] = updated
            if dashboard_changed:
                dashboard.pop("public_url")
            atomic_config_replace(path, config)
        return {"changed": changed}
    if action == "settings":
        try:
            config = require_readable_config_before_write(home / "config.yaml")
            if not isinstance(config.get("webapp", {}), dict):
                raise ValueError("webapp configuration must be a mapping")
        except Exception as exc:
            print(str(exc), file=sys.stderr)
            raise ControlError("Existing config.yaml is unreadable or invalid; file preserved", 409) from exc
        settings = webapp_settings(home)
        error = settings.reason or ""
        external = external_host(settings.host)
        if not external and gate_engaging_url(settings.public_url or ""):
            error = error or "A WebApp public URL is configured and would force a separate sign-in; restart Gateway to reset it"
        ready = assets_ready()
        if not ready and source_kernel_root() is not None:
            error = error or "Official source WebApp assets are missing, stale or unverifiable; complete the official source build with PM-managed Node"
        metadata = webapp_version(ready) or {"version": None, "build": None}
        if metadata["build"]:
            try:
                identity = runtime_version()
                metadata["runtime_version"] = {key: identity[key] for key in ("version", "releaseDate", "commit")}
            except (ImportError, OSError, KeyError, ControlError):
                pass
        return {"enabled": settings.enabled, "host": settings.host, "port": settings.port,
                "public_url": settings.public_url or "", "error": error, "assets_ready": ready,
                "external": external, "host_available": external_bind(settings.host).get("host_available", True),
                "host_supported": specific_host_supported(), **metadata}
    if action == "external-settings":
        return external_settings(home)
    if action == "external-configure":
        return configure_external(home, payload)
    if action == "status":
        # PID discovery and control readiness are independent. Never clean stale
        # files on a status/idle read, or mistake a diagnostic PID for a reply.
        pid = None
        phase = "pid-discovery"
        try:
            pid = get_running_pid(cleanup_stale=False)
            if not pid:
                return {"state": "off", "pid": None, "control_ready": False}
            phase = "control-connect"
            result = query(home, "webapp-status")
            return {**result, "pid": pid, "control_ready": True}
        except (FileNotFoundError, ConnectionRefusedError) as exc:
            return {"state": "starting", "pid": pid, "control_ready": False,
                    "phase": phase, "reason": type(exc).__name__}
    if action == "launch":
        return query(home, "webapp-launch")
    raise ValueError("Unknown action")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--home", required=True)
    parser.add_argument("action", choices=["version", "check", "configure", "configure-default", "idle", "settings", "status", "launch",
                                            "dashboard-prepare", "dashboard-settings",
                                            "external-settings", "external-configure"])
    args = parser.parse_args()
    home = Path(args.home).resolve()
    os.environ["HERMES_HOME"] = str(home)
    try:
        from dotenv import load_dotenv
        load_dotenv(home / ".env", override=False)
        payload = json.load(sys.stdin) if args.action in ("configure", "external-configure") else {}
        if not isinstance(payload, dict):
            raise ValueError("JSON body must be an object")
        with contextlib.redirect_stdout(sys.stderr):
            result = execute(home, args.action, payload)
        print(json.dumps({"ok": True, "result": result}))
    except (ControlError, ValueError) as exc:
        print(json.dumps({"ok": False, "error": str(exc), "status": getattr(exc, "status", 400)}))
        return 1
    except Exception as exc:
        import traceback
        traceback.print_exc(file=sys.stderr)
        detail = " ".join(str(exc).split())[:400]
        message = type(exc).__name__ + (": " + detail if detail else "")
        print(json.dumps({"ok": False, "error": "WebApp control unavailable (" + message + ")", "status": 503}))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
