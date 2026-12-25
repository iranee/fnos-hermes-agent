"""通过官方配置后端保存通讯配置，并调用官方插件安装接口。"""
from __future__ import annotations

import argparse
import contextlib
import copy
import io
import json
import os
from pathlib import Path
import shutil
import sys
import uuid

PLUGINS = frozenset({"feishu", "qqbot", "weixin", "dingtalk", "wecom"})
CHANNELS = PLUGINS | {"telegram", "discord", "slack", "matrix", "whatsapp"}
MISSING = object()


def read_document(home):
    from hermes_cli.config_backend import get_config_backend
    backend = get_config_backend()
    raw = backend.read_user_doc(home) if backend.exists(home) else {}
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("通讯配置根节点必须是映射，原配置未修改")
    return raw


def sections(raw, name):
    gateway = raw.get("gateway")
    gateway = gateway if isinstance(gateway, dict) else {}
    return [("gateway.platforms", gateway.get("platforms")), ("platforms", raw.get("platforms")),
            ("gateway", gateway), ("", raw)]


def platform_config(home, raw, name):
    from gateway.config_loader import load_legacy_gateway_json, merge_platform_sections
    legacy = load_legacy_gateway_json(home)
    legacy = copy.deepcopy(legacy) if isinstance(legacy, dict) else {}
    result = merge_platform_sections(raw, raw.get("gateway"), legacy, also=CHANNELS).get(name, {})
    if isinstance(raw.get(name), dict):
        direct = raw[name]
        result = {**result, **direct, "extra": {**result.get("extra", {}), **direct.get("extra", {})}}
    result = copy.deepcopy(result)
    if isinstance(result.get("extra"), dict):
        result["extra"].pop("_enabled_explicit", None)
    return result


def value_at(obj, parts):
    for part in parts:
        if not isinstance(obj, dict) or part not in obj:
            return MISSING
        obj = obj[part]
    return obj


def differences(before, after, prefix=()):
    for key in before.keys() | after.keys():
        if not isinstance(key, str) or key in {"__proto__", "constructor", "prototype"} or "." in key:
            if before.get(key, MISSING) != after.get(key, MISSING):
                raise ValueError("通讯配置字段名无效，原配置未修改")
            continue
        old, new = before.get(key, MISSING), after.get(key, MISSING)
        path = (*prefix, key)
        if isinstance(old, dict) and isinstance(new, dict):
            yield from differences(old, new, path)
        elif old != new:
            yield path, old, new


def field_paths(raw, name, parts):
    found = []
    for prefix, source in sections(raw, name):
        if isinstance(source, dict) and isinstance(source.get(name), dict):
            if value_at(source[name], parts) is not MISSING:
                found.append(".".join(filter(None, (prefix, name, *parts))))
    return found


def default_path(raw, name, parts):
    for prefix, source in reversed(sections(raw, name)):
        if isinstance(source, dict) and isinstance(source.get(name), dict):
            return ".".join(filter(None, (prefix, name, *parts)))
    return ".".join(("platforms", name, *parts))


def backup(home, paths):
    directory = home / "workspace" / "tmp" / "channel-config-backups" / uuid.uuid4().hex
    directory.mkdir(parents=True, mode=0o700)
    for path in paths:
        if path.exists():
            target = directory / path.name
            shutil.copyfile(path, target)
            target.chmod(0o600)
    return str(directory)


def atomic_env(path, text):
    from utils.files import atomic_write_bytes
    atomic_write_bytes(path, text.encode("utf-8"), mode=0o600)


def detach_shared_changes(raw, sets, unsets):
    counts, seen = {}, set()

    def count(node):
        if not isinstance(node, (dict, list)):
            return
        counts[id(node)] = counts.get(id(node), 0) + 1
        if id(node) in seen:
            return
        seen.add(id(node))
        for child in (node.values() if isinstance(node, dict) else node):
            count(child)

    count(raw)
    blocks = {}
    for target in [*sets, *unsets]:
        parts = target.split(".")
        for end in range(1, len(parts)):
            node = value_at(raw, parts[:end])
            if isinstance(node, dict) and counts.get(id(node), 0) > 1:
                blocks.setdefault(".".join(parts[:end]), copy.deepcopy(node))
                break
    for prefix, block in blocks.items():
        for target in list(sets):
            if not target.startswith(prefix + "."):
                continue
            parts = target[len(prefix) + 1:].split(".")
            parent = block
            for key in parts[:-1]:
                if not isinstance(parent.get(key), dict):
                    parent[key] = {}
                parent = parent[key]
            parent[parts[-1]] = sets.pop(target)
        remaining = []
        for target in unsets:
            if not target.startswith(prefix + "."):
                remaining.append(target)
                continue
            parts = target[len(prefix) + 1:].split(".")
            parent = value_at(block, parts[:-1])
            if isinstance(parent, dict):
                parent.pop(parts[-1], None)
        unsets = remaining
        sets[prefix] = block
    return sets, unsets


def commit(home, payload):
    from hermes_cli.config_backend import Changes, path_write_lock, write_changes
    config, env_file = home / "config.yaml", home / ".env"
    desired, base = payload["config"], payload["base"]
    if not isinstance(desired, dict) or not isinstance(base, dict):
        raise ValueError("通讯配置必须是映射")
    env, expected = payload["env"], payload["expected_env"]
    if not isinstance(env, str) or not isinstance(expected, str) or "\0" in env:
        raise ValueError("通讯凭据格式无效")
    with path_write_lock(config, "config"), path_write_lock(env_file, "environment"):
        raw = read_document(home)
        current = platform_config(home, raw, payload["id"])
        previous_env = env_file.read_bytes().decode("utf-8") if env_file.exists() else ""
        if previous_env != expected:
            raise ValueError("通讯凭据已被其他操作修改，请刷新后重试")
        sets, unsets, rollback_sets, rollback_unsets = {}, [], {}, []
        for parts, old, new in differences(base, desired):
            if value_at(current, parts) != old:
                raise ValueError("通讯配置已被其他操作修改，请刷新后重试")
            paths = field_paths(raw, payload["id"], parts)
            targets = paths if new is MISSING else [paths[-1] if paths else default_path(raw, payload["id"], parts)]
            for target in targets:
                if new is MISSING:
                    unsets.append(target)
                else:
                    sets[target] = new
        sets, unsets = detach_shared_changes(raw, sets, unsets)
        for target in [*sets, *unsets]:
            original = value_at(raw, target.split("."))
            if original is MISSING:
                rollback_unsets.append(target)
            else:
                rollback_sets[target] = copy.deepcopy(original)
        saved = backup(home, [config, env_file])
        # 环境先写，配置失败时恢复原环境。失败后的备份始终保留。
        try:
            if env != previous_env:
                atomic_env(env_file, env)
            write_changes(config, Changes(set=sets, unset=tuple(unsets)))
        except BaseException:
            failures = []
            if env != previous_env:
                try:
                    atomic_env(env_file, previous_env)
                except BaseException:
                    failures.append("凭据")
            try:
                write_changes(config, Changes(set=rollback_sets, unset=tuple(rollback_unsets)))
            except BaseException:
                failures.append("配置")
            if failures:
                raise ValueError("保存失败，" + "和".join(failures) + "未能恢复。请先核查备份：" + saved) from None
            raise
        return {"ok": True, "backup_path": saved}


def plugin_status(home, raw, name):
    if name not in PLUGINS:
        return {"state": "builtin", "installed": True}
    from hermes_cli.plugins_cmd import _find_plugin_entry
    entry = _find_plugin_entry(name, for_maintenance=True)
    selection = raw.get("plugins") or {}
    selection = selection if isinstance(selection, dict) else {}
    keys = {name}
    if entry:
        keys.update({str(entry[0]), str(entry[5])})
    if keys.intersection(selection.get("disabled") or []):
        state = "disabled"
    elif selection.get("isolation") == "host":
        state = "isolation_blocked"
    elif not entry:
        state = "missing"
    elif not keys.intersection(selection.get("enabled") or []):
        state = "not_enabled"
    else:
        state = "ready"
    return {"state": state, "installed": bool(entry), "community": name in {"dingtalk", "wecom"}}


def channel_state(home, name=None):
    from dotenv import dotenv_values
    raw = read_document(home)
    env_path = home / ".env"
    env = env_path.read_bytes().decode("utf-8") if env_path.exists() else ""
    parse = lambda text: dotenv_values(stream=io.StringIO(text))
    active = parse(env)
    disabled = parse("".join(line[3:] for line in env.splitlines(keepends=True) if line.startswith("#_#")))
    return {"ok": True, "env": env, "values": {**disabled, **active},
            "platforms": {key: platform_config(home, raw, key) for key in ([name] if name else CHANNELS)}}


def snapshot(home):
    from gateway.status import read_runtime_status, resolve_gateway_liveness, profile_platforms_from_multiplexer, runtime_status_is_stale
    raw = read_document(home)
    runtime = read_runtime_status(home / "gateway_state.json") or {}
    live = resolve_gateway_liveness(profile_dir=home, runtime=runtime)
    platforms = profile_platforms_from_multiplexer(runtime, "default") if live.running and not runtime_status_is_stale(runtime) else {}
    return {**channel_state(home), "plugins": {name: plugin_status(home, raw, name) for name in CHANNELS},
            "runtime": platforms, "gateway_running": live.running}


def prepare_plugin(home, name):
    from hermes_cli.plugins_cmd import dashboard_set_agent_plugin_enabled
    from hermes_cli.plugins_cmd_install import dashboard_install_plugin
    raw = read_document(home)
    status = plugin_status(home, raw, name)
    if status["state"] in {"disabled", "isolation_blocked"}:
        return {"ok": False, "error": "插件被禁用或隔离策略禁止加载，请先在官方插件设置中调整，已有配置未修改"}
    if status["state"] in {"builtin", "ready"}:
        return {"ok": True, "enabled": True}
    if status["installed"]:
        return dashboard_set_agent_plugin_enabled(name, enabled=True)
    return dashboard_install_plugin("", catalog_name=name, force=False, enable=True,
                                    assume_deps_consent=True, unattended=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--home", required=True)
    options = parser.parse_args()
    home = Path(options.home)
    if not home.is_absolute() or not home.is_dir():
        raise ValueError("应用数据目录必须是已存在的绝对路径")
    os.environ["HERMES_HOME"] = str(home)
    os.environ["HOME"] = str(home)
    from dotenv import load_dotenv
    load_dotenv(home / ".env", override=True)
    payload = json.load(sys.stdin)
    if not isinstance(payload, dict):
        raise ValueError("通讯请求格式无效")
    action = payload.get("action")
    if action != "snapshot" and payload.get("id") not in CHANNELS:
        raise ValueError("未知通讯平台")
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        if action == "snapshot":
            result = snapshot(home)
        elif action == "read":
            result = channel_state(home, payload["id"])
        elif action == "plugin-status":
            result = {"ok": True, "plugin": plugin_status(home, read_document(home), payload["id"])}
        elif action == "commit":
            result = commit(home, payload)
        elif action == "prepare-plugin":
            result = prepare_plugin(home, payload["id"])
        else:
            raise ValueError("未知通讯操作")
    print(json.dumps(result, ensure_ascii=False, default=str))


if __name__ == "__main__":
    try:
        main()
    except BaseException as error:
        print(json.dumps({"ok": False, "error": str(error) if isinstance(error, ValueError) else
                          "官方通讯配置操作失败，请检查应用运行依赖和日志"}, ensure_ascii=False))
        sys.exit(1)
