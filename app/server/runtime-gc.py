"""Remove kernel sources and environments nothing selects any more. User data is never touched."""

import os
from pathlib import Path
import runpy
import sys
import tempfile


def _directory(key):
    value = os.environ.get(key, "")
    path = Path(value)
    if not value or not path.is_absolute():
        raise RuntimeError(f"{key} must be an absolute directory path")
    path = path.resolve(strict=True)
    if not path.is_dir():
        raise RuntimeError(f"{key} must be a directory")
    return path


def _application():
    var = _directory("VAR_DIR")
    runtime = _directory("RUNTIME_DIR")
    if runtime != var / "runtime" or _directory("DATA_DIR") != var / "hermes":
        raise RuntimeError("运行目录或资料目录不符合应用布局")
    helper = _directory("APP_DIR") / "config" / "bootstrap" / "package-kernel.py"
    return runpy.run_path(str(helper), run_name="fnos_package_kernel")["collect"](runtime, True)


def _checked_installs():
    from pm.environments import install_key, install_state_dir, installs_root, named_install_state_dir
    from pm.paths import repo_root

    installs = installs_root()
    expected = _directory("RUNTIME_DIR") / "installs"
    project = repo_root()
    current = expected / install_key(project)
    if (installs.resolve(strict=True) != expected or named_install_state_dir() is not None
            or install_state_dir(project).resolve() != current):
        raise RuntimeError("安装状态未指向应用运行目录")
    for state in expected.iterdir():
        if state.is_symlink():
            raise RuntimeError("安装状态目录是符号链接")
        marker = state / "inputs/.project-root"
        if not marker.is_file():
            continue
        if (state / "publication.json").exists():
            raise RuntimeError("依赖发布事务未完成")
        # 上游会在这些目录中清除过期租约及锁，不能沿链接进入资料目录。
        for name in ("inputs", "inputs/.project-root", "locks", "environments", "pm-runtime", "pm-runtime/generations",
                     "leases", "leases/environments", "leases/pm-runtime"):
            if (state / name).is_symlink():
                raise RuntimeError(f"安装状态含目录链接：{name}")
        for name in ("environments", "pm-runtime/generations", "leases/environments", "leases/pm-runtime"):
            for child in (state / name).glob("*"):
                if child.is_symlink() or (child / ".leases").is_symlink():
                    raise RuntimeError("环境或租约目录是符号链接")
        source = Path(marker.read_text(encoding="utf-8-sig").strip())
        if not source.is_absolute() or state.name != install_key(source):
            raise RuntimeError("安装状态与源码标记不符")
        if not source.exists() and not source.resolve().is_relative_to(expected.parent):
            raise RuntimeError("失效的源码标记不在运行目录内")
    return expected, current


def _install_states(installs):
    from pm.install_states import collect_orphan_install_states

    # 上游按 installs 的父目录初始化配置并写备份，隔离这一步，避免写入用户资料。
    with tempfile.TemporaryDirectory(dir=installs.parent) as home:
        alias = Path(home) / "installs"
        alias.symlink_to(installs, target_is_directory=True)
        return collect_orphan_install_states(alias)


def _environments():
    from hermes_cli.runtime_state import collect_generations
    from pm.paths import repo_root

    # 0: a generation being built holds the install lock this call also needs, and the selected
    # or leased ones are skipped, so nothing in use is younger than "unused".
    return collect_generations(repo_root(), min_age_seconds=0)


def _pm_runtimes():
    from pm.environments import install_state_dir
    from pm.paths import repo_root
    from pm.runtime import collect_runtime_generations

    return collect_runtime_generations(install_state_dir(repo_root()) / "pm-runtime")


def main():
    try:
        if not _application():
            return 0
        installs, current = _checked_installs()
    except (Exception, SystemExit) as error:
        print(f"[清理] 已跳过剩余清理：{error}", flush=True)
        return 0
    steps = [("已删除源码对应的安装状态", lambda: _install_states(installs))]
    if (current / "inputs/.project-root").is_file():
        steps.extend([("未选中的依赖环境", _environments), ("未选中的包管理运行时", _pm_runtimes)])
    for label, step in steps:
        try:
            removed = step() or []
        except (Exception, SystemExit) as error:
            print(f"[清理] {label}没有清理完：{error}", flush=True)
            continue
        if removed:
            print(f"[清理] 已删除 {len(removed)} 项{label}：{'、'.join(path.name for path in removed)}", flush=True)
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    raise SystemExit(main())
