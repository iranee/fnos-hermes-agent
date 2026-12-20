"""保留官方导入安全流程；新用户布局只替换成员排除策略。"""
from contextlib import contextmanager
import importlib.util
import inspect
import json
import os
from pathlib import Path
import runpy
import sys


def _hook(backup, name, *args, hermes_root=None):
    function = getattr(backup, name, None)
    if not callable(function):
        raise ValueError("官方恢复的导入接口已变更，未执行导入")
    try:
        signature = inspect.signature(function)
        if hermes_root is not None:
            # 保留 source active 的升级实例仍可能调用 v1.0.0 的 2/5 参数接口；
            # v1.0.1 只新增 hermes_root 尾参，v1.0.2 又回到 2/5 参数；不能拿它填充未知的必需参数。
            parameters = tuple(signature.parameters.values())
            if len(parameters) == len(args) + 1 and parameters[-1].name == "hermes_root":
                args = (*args, hermes_root)
            elif len(parameters) != len(args):
                raise ValueError()
            if any(p.kind not in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
                   for p in parameters):
                raise ValueError()
        signature.bind(*args)
    except (TypeError, ValueError):
        raise ValueError("官方恢复的导入接口参数已变更，未执行导入") from None
    return function


def _user_layout_hooks(backup, home):
    # -I 不包含脚本目录；只从包装器旁加载已由应用管理的归档策略。
    spec = importlib.util.spec_from_file_location("fnos_import_archive_policy", Path(__file__).with_name("backup-archive.py"))
    policy = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(policy)
    _hook(policy, "excluded", "config.yaml", (), True)
    raw = os.environ.get("FNOS_BACKUP_PROTECTED_PATHS", "[]")
    if len(raw.encode("utf-8")) > 65536:
        raise ValueError("恢复保护路径超出上限，未执行导入")
    try:
        extra = json.loads(raw)
        if not isinstance(extra, list):
            raise ValueError()
        for item in extra:
            if not isinstance(item, str) or "/".join(policy.parts(item)) != item:
                raise ValueError()
    except (ValueError, TypeError):
        raise ValueError("恢复保护路径格式无效，未执行导入") from None

    # 与协调器默认保护对齐；仅保护顶层选择器/token，深层同名仍是普通资料。
    extra = [*extra, ".backup.lock", ".monitor_token", "monitor.token", "dashboard.token", "webapp.token",
             "active.json", "source.json", "runtime.json", "selection.json", ".runtime-recovery.json",
             "source-selection.json", "runtime-selection.json", "install-stamp.json", ".backup-state"]
    _hook(backup, "_import_skipped", "config.yaml")
    normalize = _hook(backup, "normalize_archive_parts", "config.yaml")
    member_rel = _hook(backup, "_import_member_rel", "config.yaml", "", hermes_root=home)
    external = _hook(backup, "_import_external_member", None, "_external/config.yaml", home, 0o600, [], hermes_root=home)
    # 复用当前上游提供的令牌/暂存目录判断；旧 source 未提供时不额外依赖新模块。
    protected_parts = [_hook(backup, name, ()) for name in ("is_proxy_token_path", "is_profile_staging")
                       if hasattr(backup, name)]

    def skipped(rel, _root=None):
        # 官方写入阶段会多传恢复根目录，用来保护本机导入记录；这里由排除策略按名称保护。
        try:
            parts = tuple(normalize(rel))
            rel = "/".join(parts)
        except ValueError:
            # 不把非法路径伪装成受保护项；仍交官方逐成员校验报告错误。
            return False
        # 官方会规范化反斜杠与点分量；保护判断必须针对其真实写入位置。
        policy.parts(rel)
        if any(protected(parts) for protected in protected_parts):
            return True
        # 不放宽官方 SQLite 侧车保护，也不能替换仍可能被持有的备份锁。
        if rel.casefold().endswith((".db-wal", ".db-shm", ".db-journal")) or Path(rel).name.casefold() == ".backup.lock":
            return True
        if policy.excluded(rel, extra, True):
            return True
        # 受控链接先由排除策略保留；其他链接、硬链接和特殊文件目标保留现状不覆盖，不中断整次导入。
        try:
            policy.no_links(home / rel, home)
        except ValueError:
            return True
        return False

    def classify(member, prefix, *context):
        rel, blocked = member_rel(member, prefix, *context)
        if member.startswith("_external/"):
            # 上游还按真实落点保护代理令牌；不能用自定义排除结果覆盖它。
            blocked = blocked or (skipped(rel) if rel else False)
            if rel and not blocked:
                # 外部分支不规范化写入路径，必须拒绝与保护判定不同的别名。
                policy.parts(rel)
        return rel, blocked

    def import_external(zf, member, home_dir, new_file_mode, errors, *context):
        # HOME == HERMES_HOME 已在入口验证；外部成员也必须遵守调用方保护。
        rel = member[len("_external/"):]
        if skipped(rel):
            return False
        policy.parts(rel)
        return external(zf, member, home_dir, new_file_mode, errors, *context)

    return {"_import_skipped": skipped, "_import_member_rel": classify,
            "_import_external_member": import_external}


@contextmanager
def import_adapter(backup, home):
    replacements = {"_revive_gateway_after_import": lambda *_args, **_kwargs: None}
    _hook(backup, "_revive_gateway_after_import", home)
    # 默认保持旧的官方排除范围；仅明确的字符串 '1' 开启新布局。
    if os.environ.get("FNOS_BACKUP_USER_LAYOUT") == "1":
        replacements.update(_user_layout_hooks(backup, home))
    original = {name: getattr(backup, name) for name in replacements}
    try:
        for name, function in replacements.items():
            setattr(backup, name, function)
        yield
    finally:
        for name, function in original.items():
            setattr(backup, name, function)


def main():
    argv = sys.argv[1:]
    if not (len(argv) == 3 and argv[0] == "import" and argv[2] == "--force"):
        raise ValueError("only official import --force is allowed")
    home = Path(os.environ["HERMES_HOME"]).resolve(strict=True)
    if Path(os.environ["HOME"]).resolve(strict=True) != home:
        raise ValueError("HOME must equal HERMES_HOME for external archive mapping")
    import hermes_cli.backup as backup
    # 不绕过完整性检查、确认、运行所有权预留或官方 DB 安全写入。
    # 仅由协调器在核验后重启；包装层从不停止 Gateway，热备份不走此入口。
    with import_adapter(backup, home):
        sys.argv = ["hermes", "--profile", "default", *argv]
        runpy.run_module("hermes_cli.main", run_name="__main__", alter_sys=True)


if __name__ == "__main__":
    main()
