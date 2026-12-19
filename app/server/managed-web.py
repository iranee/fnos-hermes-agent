import importlib
import importlib.util
from pathlib import Path
import sys


def main():
    args = sys.argv[2:]
    if sys.argv[1:2] != ["hermes_cli.main"] or args[:2] != ["gateway", "run"]:
        print("网页启动器仅用于 hermes_cli.main gateway run", file=sys.stderr)
        return 2
    importlib.import_module("hermes_bootstrap")
    try:
        # fnos-runtime 使用 runpy，server 不一定在 sys.path 中。
        spec = importlib.util.spec_from_file_location(
            "fnos_bundled_plugins", Path(__file__).resolve().with_name("bundled-plugins.py"))
        bundled = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(bundled)
        bundled.initialize_bundled_plugins(args)
    except (Exception, SystemExit) as exc:
        print(f"bundled-plugins: 初始化入口失败（{type(exc).__name__}: {exc}）；"
              "不确认插件已加载，Gateway 继续启动", file=sys.stderr)
    sys.argv = ["hermes_cli.main", *args]
    entry = importlib.import_module("hermes_cli.main")
    # setproctitle 会覆盖 /proc/cmdline，破坏面板与官方重启命令的进程识别。
    entry._set_process_title = lambda: None
    entry.main()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
