"""Dispatch app helpers after the official launcher's --run-module bootstrap."""

import importlib.util
import os
from pathlib import Path
import runpy
import sys


HELPERS = {
    "webapp-control": "webapp-control.py",
    "model-config": "model-config.py",
    "channel-config": "channel-config.py",
    "source-check": "source-check.py",
    "backup-kernel": "backup-kernel.py",
    "managed-web": "managed-web.py",
    "runtime-gc": "runtime-gc.py",
}


def _helper_path(name):
    if name != "hermes" and name not in HELPERS:
        raise ValueError("expected hermes or helper: " + ", ".join(HELPERS))

    directories = {}
    for key in ("APP_DIR", "DATA_DIR", "HOME", "HERMES_HOME"):
        value = os.environ.get(key, "")
        path = Path(value)
        if not value or not path.is_absolute():
            raise ValueError(f"{key} must be an absolute directory path")
        path = path.resolve(strict=True)
        if not path.is_dir():
            raise ValueError(f"{key} must be a directory")
        directories[key] = path

    for key in ("HOME", "HERMES_HOME"):
        if directories[key] != directories["DATA_DIR"]:
            raise ValueError(f"{key} must resolve to DATA_DIR")

    source = Path(__file__).resolve(strict=True)
    expected = directories["APP_DIR"] / "server" / "fnos-runtime.py"
    if source != expected or not source.is_file():
        raise ValueError("adapter must resolve to APP_DIR/server/fnos-runtime.py")

    if name == "hermes":
        return None
    helper = source.with_name(HELPERS[name])
    if helper.resolve(strict=True) != helper or not helper.is_file():
        raise ValueError("helper must be a regular file in APP_DIR/server")
    return helper


def main():
    try:
        helper = _helper_path(sys.argv[1] if len(sys.argv) > 1 else "")
        adapter = Path(__file__).resolve().with_name("pm-runtime.py")
        if adapter.is_symlink() or not adapter.is_file():
            raise RuntimeError("应用私有库适配程序缺失或路径无效，请覆盖安装本应用恢复")
        preparation = runpy.run_path(str(adapter))
        if importlib.util.find_spec("pm") is None:
            preparation["private_library"]()
        else:
            preparation["prepare_probes"]()
    except (OSError, ValueError, RuntimeError) as exc:
        print(f"fnos-runtime: {exc}", file=sys.stderr)
        return 2

    original_argv = sys.argv
    sys.argv = [str(helper) if helper else "hermes", *original_argv[2:]]
    try:
        if helper:
            runpy.run_path(str(helper), run_name="__main__")
        else:
            runpy.run_module("hermes_cli.main", run_name="__main__", alter_sys=True)
    finally:
        sys.argv = original_argv
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
