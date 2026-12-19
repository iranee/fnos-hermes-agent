"""一次性将随包插件接入主 Gateway 的官方用户插件目录。"""

import os
from pathlib import Path
import stat
import sys


PLUGIN_NAME = "fnos-folders"
MARKER_NAME = ".fnos-folders-initialized"


def desktop_defaults(home):
    """只读提供随包插件的前端初值候选；浏览器已有的手动选择由调用方保留。"""
    try:
        home = Path(home)
        if not home.is_absolute():
            return []
        home = home.resolve(strict=True)
        directories = {}
        for key in ("APP_DIR", "DATA_DIR", "HERMES_HOME"):
            value = os.environ.get(key, "")
            if not value or not Path(value).is_absolute():
                return []
            directory = Path(value).resolve(strict=True)
            if not directory.is_dir():
                return []
            directories[key] = directory
        if home != directories["DATA_DIR"] or home != directories["HERMES_HOME"]:
            return []

        from hermes_constants import get_default_hermes_root, get_hermes_home

        if get_default_hermes_root().resolve(strict=True) != home or get_hermes_home().resolve(strict=True) != home:
            return []
        if not stat.S_ISREG((home / MARKER_NAME).lstat().st_mode):
            return []
        plugins = home / "plugins"
        if plugins.is_symlink() or not plugins.is_dir() or plugins.resolve(strict=True) != plugins:
            return []
        package = directories["APP_DIR"] / "libexec" / "plugins" / PLUGIN_NAME
        target = plugins / PLUGIN_NAME
        if not target.is_symlink() or target.resolve(strict=True) != package.resolve(strict=True):
            return []
        if not all((package / name).is_file() for name in ("plugin.yaml", "__init__.py", "desktop/plugin.js")):
            return []

        from pm.plugins_state import read_home_selection
        from hermes_cli.plugin_identity import installed_trees, plugin_listed

        selection = (read_home_selection(home) or {}).get("plugins") or {}
        # 读取官方发现结果的身份，不将任意路径别名当作 enabled，也不加载插件代码。
        identity = installed_trees(plugins).get(target)
        if not identity or PLUGIN_NAME not in identity or plugin_listed(identity, selection.get("disabled")):
            return []
        return [PLUGIN_NAME] if plugin_listed(identity, selection.get("enabled")) else []
    except (Exception, SystemExit):
        # ConfigBackendUnavailable 是 SystemExit；查询失败不修配置，也不输出可能含凭据的异常。
        return []


def initialize_bundled_plugins(gateway_args):
    """只注册及提交初始选择；插件加载和 desktop 半部仍由官方负责。"""
    try:
        if gateway_args[:2] != ["gateway", "run"]:
            return
        directories = {}
        for key in ("APP_DIR", "DATA_DIR", "HERMES_HOME"):
            value = os.environ.get(key, "")
            if not value or not Path(value).is_absolute():
                raise ValueError(f"{key} 必须是明确的绝对目录")
            directories[key] = Path(value).resolve(strict=True)
            if not directories[key].is_dir():
                raise ValueError(f"{key} 不是目录")
        home = directories["DATA_DIR"]
        if directories["HERMES_HOME"] != home:
            return
        package = directories["APP_DIR"] / "libexec" / "plugins" / PLUGIN_NAME
        # 旧载荷及启动器测试可以没有随包插件，不要求导入新版官方接口。
        if not package.exists():
            return
        if not all((package / name).is_file() for name in ("plugin.yaml", "__init__.py", "desktop/plugin.js")):
            raise ValueError(f"随包插件不完整：{package}")

        from hermes_constants import get_default_hermes_root, get_hermes_home
        from hermes_cli._parser import scan_profile_flag

        if get_hermes_home().resolve(strict=True) != home or get_default_hermes_root().resolve(strict=True) != home:
            return
        profile, _, _ = scan_profile_flag(gateway_args)
        if profile not in (None, "default"):
            return
        # 与官方 main 的监督进程规则一致；其余启动会应用 sticky profile。
        supervised = any(os.environ.get(key) for key in (
            "HERMES_SUPERVISED_CHILD", "HERMES_S6_SUPERVISED_CHILD", "INVOCATION_ID")) or any(
                os.environ.get(key, "").strip().lower() in {"1", "true", "yes", "on"}
                for key in ("HERMES_GATEWAY_EXTERNAL_SUPERVISOR", "HERMES_GATEWAY_PROFILE_PIN"))
        active = home / "active_profile"
        if profile is None and not supervised and active.exists():
            if active.read_text(encoding="utf-8-sig").strip() not in ("", "default"):
                return

        marker = home / MARKER_NAME
        plugins = home / "plugins"
        if plugins.is_symlink() or plugins.resolve() != home / "plugins":
            raise ValueError(f"插件目录不是主 DATA_DIR 内的普通目录，保留原内容：{plugins}")
        target = plugins / PLUGIN_NAME
        existing = os.path.lexists(target)
        if existing:
            if not target.is_symlink() or target.resolve() != package.resolve(strict=True):
                raise ValueError(f"同名插件不是随包托管链接，保留且不自动启用：{target}")
        # 包括 dangling link：初始化记录存在就不重新启用，也不恢复用户删除的插件。
        if os.path.lexists(marker):
            return
        plugins.mkdir(exist_ok=True)
        if not existing:
            target.symlink_to(package, target_is_directory=True)

        from hermes_cli.plugins_cmd import _set_plugin_enabled

        enabled = _set_plugin_enabled(PLUGIN_NAME, enable=True, unless_disabled=True)
        if enabled is not True and enabled is not False:
            raise RuntimeError("官方启用接口未返回明确结果，不记录初始化完成")
        # O_EXCL 不覆盖已有记录或链接；只有官方成功写入/明确 disabled 才到这里。
        fd = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.close(fd)
        state = "已提交首次启用配置" if enabled else "保留用户 disabled 选择"
        print(f"bundled-plugins: {PLUGIN_NAME} {state}；实际加载由官方插件管理器决定", file=sys.stderr)
    except (Exception, SystemExit) as exc:
        # 官方 ConfigBackendUnavailable 属于 SystemExit，同样不能终止整个 Gateway。
        print(f"bundled-plugins: {PLUGIN_NAME} 初始化未完成（{type(exc).__name__}: {exc}）；"
              "不确认插件已加载，Gateway 继续启动", file=sys.stderr)
