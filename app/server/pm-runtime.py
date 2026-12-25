import argparse
import os
from pathlib import Path
import platform
import subprocess
import sys


def private_library():
    if sys.platform != "linux":
        return None
    arch = {"x86_64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine())
    app = Path(os.environ.get("APP_DIR", ""))
    if not arch or not app.is_absolute():
        raise RuntimeError("应用目录或运行架构无效")
    app = app.resolve(strict=True)
    library = app / "lib" / arch / "libatomic.so.1"
    for entry in (app / "lib", library.parent, library):
        if entry.is_symlink():
            raise RuntimeError("应用私有库不能使用符号链接")
    if not (app / "lib").exists():
        return None
    if not library.is_file() or not library.parent.is_dir() or any(c in str(library.parent) for c in ":;"):
        raise RuntimeError("应用私有 libatomic 库缺失或路径无效，请覆盖安装本应用恢复，不要安装系统库")
    with library.open("rb") as stream:
        header = stream.read(64)
    machine = {"x64": 62, "arm64": 183}[arch]
    if (len(header) != 64 or header[:7] != b"\x7fELF\x02\x01\x01"
            or int.from_bytes(header[16:18], "little") != 3
            or int.from_bytes(header[18:20], "little") != machine):
        raise RuntimeError("应用私有 libatomic 库的 ELF 文件头或架构错误，请覆盖安装本应用恢复")
    return str(library.parent)


def private_child_command(command, cwd=None):
    if not isinstance(command, (list, tuple)) or not command or any(not isinstance(arg, str) for arg in command):
        return command
    preinstall = ("import sys; sys.path.insert(0, sys.argv[1]); "
                  "from pm.libatomic import install_before_lock; install_before_lock()")
    if len(command) == 7 and list(command[1:5]) == ["-I", "-S", "-B", "-c"] and command[5] == preinstall:
        root = Path(command[6])
        if root.is_absolute() and root.resolve(strict=True) == Path(cwd or Path.cwd()).resolve(strict=True):
            adapter = str(Path(__file__).resolve())
            code = preinstall.replace("from pm.libatomic import", f"import runpy; runpy.run_path({adapter!r})['prepare_probes'](); from pm.libatomic import")
            return [*command[:5], code, *command[6:]]
        return command
    index = 1
    while index < len(command) and command[index].startswith("-"):
        if command[index] in ("-X", "-W"):
            index += 2
        elif command[index] in ("-I", "-S", "-B", "-u"):
            index += 1
        elif command[index] == "-c":
            launcher = ("import runpy,sys; sys.path.insert(0,sys.argv.pop(1)); "
                        "script=sys.argv.pop(1); sys.argv[0]=script; runpy.run_path(script,run_name='__main__')")
            if len(command) < index + 4 or command[index + 1] != launcher:
                return command
            return private_worker_command(command, index, Path(command[index + 3]), resident=True)
        else:
            return command
    if index >= len(command):
        return command
    script = Path(command[index])
    if script.is_absolute() and script.name == "worker.py" and script.parent.name == "pm":
        return private_worker_command(command, index, script)
    scripts = {"source_completion.py", "update_completion.py", "_update_takeover.py", "update_finish.py"}
    if not script.is_absolute() or script.parent.name != "hermes_cli" or script.name not in scripts:
        return command
    root = script.parent.parent
    if root.resolve(strict=True) != Path(cwd or Path.cwd()).resolve(strict=True):
        return command
    if script.is_symlink() or not script.is_file() or script.resolve(strict=True) != script:
        raise RuntimeError("官方构建子进程的源码路径无效")
    adapter = str(Path(__file__).resolve())
    bootstrap = ("import runpy, sys; sys.path.insert(0, sys.argv.pop(1)); "
                 "sys.argv[0] = sys.argv.pop(1); "
                 f"runpy.run_path({adapter!r})['prepare_probes'](); "
                 "runpy.run_path(sys.argv[0], run_name='__main__')")
    return [*command[:index], "-c", bootstrap, str(root), *command[index:]]


def private_worker_command(command, index, script, *, resident=False):
    package = sys.modules.get("pm")
    origin = getattr(package, "__file__", None)
    if (not script.is_absolute() or script.name != "worker.py" or script.parent.name != "pm"
            or not origin or Path(origin).resolve().parent != script.resolve().parent):
        return command
    if script.is_symlink() or not script.is_file():
        raise RuntimeError("官方 PM 工作进程的源码路径无效")
    adapter = str(Path(__file__).resolve())
    bootstrap = "import runpy, sys; "
    if resident:
        bootstrap += "sys.path.insert(0, sys.argv.pop(1)); "
    bootstrap += (f"sys.path.insert(0, {str(script.resolve().parent.parent)!r}); "
                  "sys.argv[0] = sys.argv.pop(1); "
                  f"runpy.run_path({adapter!r})['prepare_probes'](); "
                  "runpy.run_path(sys.argv[0], run_name='__main__')")
    return [*command[:index], "-c", bootstrap, *command[index + 2 if resident else index:]]


def prepare_children():
    original = getattr(subprocess.Popen, "_fnos_original", subprocess.Popen)

    class PrivateLibraryProcess(original):
        _fnos_original = original

        def __init__(self, args, *positional, **kwargs):
            if kwargs.get("shell") or positional:
                super().__init__(args, *positional, **kwargs)
                return
            super().__init__(private_child_command(args, kwargs.get("cwd")), **kwargs)

    # 隔离解释器不会继承探测适配，重建时须保留官方解释器、锁描述符和进程管理。
    subprocess.Popen = PrivateLibraryProcess


def prepare_probes():
    library = private_library()
    if library is None:
        return
    import pm.package

    original = getattr(pm.package.probe_base_env, "_fnos_original", pm.package.probe_base_env)

    def probe_environment():
        env = original()
        current = private_library()
        if current is None:
            raise RuntimeError("应用私有 libatomic 库目录已丢失，请覆盖安装本应用恢复")
        env["LD_LIBRARY_PATH"] = current
        return env

    probe_environment._fnos_original = original
    pm.package.probe_base_env = probe_environment
    packages = sys.modules.get("pm.packages")
    if packages is not None:
        packages.probe_base_env = probe_environment

    import pm.libatomic

    def before_lock():
        private_library()

    def private_repair():
        private_library()
        return False, "本应用使用随包私有 libatomic.so.1，不安装系统库。请检查私有库加载错误，必要时覆盖安装本应用恢复"

    # fnOS 的系统依赖由平台管理，不能让官方宿主补救执行 sudo 或系统包管理器。
    pm.libatomic.install_before_lock = before_lock
    pm.libatomic.try_install_libatomic = private_repair
    prepare_children()


def prepare_history():
    import hermes_cli.gitlock as gitlock

    original = getattr(gitlock, "fetch_full_commit_graph", None)
    shallow = getattr(gitlock, "_shallow_file_path", None)
    if not original or not shallow:
        return

    def release_history(repo_root, *refspecs, **kwargs):
        if refspecs or shallow(repo_root) is None:
            return original(repo_root, *refspecs, **kwargs)
        print("  构建时跳过发布历史下载，版本标签可能暂不完整。更新 Hermes 时再由官方流程处理。", flush=True)
        return False

    # 仅构建收尾的可选历史刷新可能阻塞 900 秒，不干预指定分支的拉取。
    gitlock.fetch_full_commit_graph = release_history


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--source", required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--install", action="store_true")
    mode.add_argument("--probe")
    mode.add_argument("--complete", action="store_true")
    parser.add_argument("--prepared", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("arguments", nargs="*")
    args = parser.parse_args()
    if args.prepared and not args.complete:
        parser.error("--prepared 仅用于内核构建的解释器交接")
    source = Path(args.source)
    if not source.is_absolute() or source.resolve(strict=True) != Path.cwd().resolve(strict=True):
        raise RuntimeError("PM 源码目录必须与当前工作目录一致")
    files = ["pm/cli.py", "pm/package.py"]
    if args.complete:
        files.append("hermes_cli/source_completion.py")
    for name in files:
        file = source / name
        if file.is_symlink() or not file.is_file():
            raise RuntimeError("PM 官方源码不完整或文件链接无效")
    sys.path.insert(0, str(source))
    if args.install:
        prepare_probes()
        from pm.runtime import is_runtime, runtime_command, runtime_environment

        if not is_runtime():
            command = runtime_command(Path(__file__).resolve(), sys.argv[1:])
            return subprocess.run(command, env=runtime_environment(), check=False).returncode
    if args.complete and not args.prepared:
        from pm.environments import activation_environment, project_python
        from hermes_cli.update_lock import checkout_lock_fds

        # 探测适配必须在选定解释器中重建，不能直接重执行官方脚本。
        command = [str(project_python(source)), "-I", "-B", "-u",
                   str(Path(__file__).resolve()), *sys.argv[1:], "--prepared"]
        fds = checkout_lock_fds(source)
        return subprocess.call(command, cwd=source, env=activation_environment(source),
                               **({"pass_fds": fds} if fds else {}))
    prepare_probes()
    if args.complete:
        prepare_history()
        from hermes_cli.source_completion import main as complete

        return complete(["--source", str(source), "--prepared"])
    if args.install:
        from pm.cli import main as install

        return install(["install", *args.arguments])
    sys.argv = [str(Path(__file__)), *args.arguments]
    exec(compile(args.probe, "<fnos-pm-acceptance>", "exec"), {"__name__": "__main__"})
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, ValueError) as error:
        print(f"PM 私有库适配失败：{error}", file=sys.stderr)
        raise SystemExit(1)
