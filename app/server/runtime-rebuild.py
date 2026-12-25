#!/usr/bin/env python3
"""Rebuild only private dependencies from the selected source locks; never update code/config."""
# Downloads try the same mainland mirrors as install-runtime.sh first. Every artifact is still
# checked against a pinned SHA256 (uv wheel, uv's own Python table, uv.lock), so a mirror
# cannot substitute content; each step falls back to the upstream address.
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.request
import uuid
import zipfile

# -I intentionally omits the script directory from sys.path.
_spec = importlib.util.spec_from_file_location('runtime_storage', Path(__file__).with_name('runtime_storage.py'))
_storage = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_storage)
plain = _storage.plain

UV = {
    'x86_64': ('uv-0.13.5-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl',
               '3a/ad/3c2a81d66d1839063662e5b6c0002ec31f8ee987dbc5295747627ca6160a',
               'fa8d26e08e34c29c0c4e820cf3181757086d547240b4f4d31ff1d8bd810ca946'),
    'aarch64': ('uv-0.13.5-py3-none-manylinux_2_17_aarch64.manylinux2014_aarch64.musllinux_1_1_aarch64.whl',
                'e8/2e/5bf9acf9d11fb790420e258a875e13bba36bc890858350642aca185efe0e',
                '2386c2dc9b59fc1d39b1c500e4319d71d3268232eb3b38e29cd6775d6269e8d4'),
}
UV_HOSTS = ('https://mirrors.aliyun.com/pypi/packages/', 'https://pypi.tuna.tsinghua.edu.cn/packages/',
            'https://files.pythonhosted.org/packages/')
PBS_MIRROR = 'https://registry.npmmirror.com/-/binary/python-build-standalone'
PYPI_INDEX = 'https://mirrors.aliyun.com/pypi/simple'


def digest(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def pm_interpreter_link(file, root, hermes=None):
    if root.name != 'installs':
        return False
    relative = file.relative_to(root).as_posix()
    environment = r'[a-f0-9]{16}/(?:pm-runtime/generations/[a-f0-9]{32}|environments/[a-f0-9]{32}/venv)/bin/'
    interpreter = r'python(?:3(?:\.[0-9]+)?)?'
    if not re.fullmatch(environment + interpreter, relative):
        return False
    data, current, seen = root.parent, file, set()
    base = r'(?:tools/python-[^/]+|python/cpython-[^/]+)/bin/' + interpreter
    for _ in range(32):
        # PM still names its base interpreter through HERMES_HOME/tools. Only the
        # caller-provided, verified alias may translate that spelling into runtime.
        if hermes is not None and hermes != data and current.is_relative_to(hermes/'tools'):
            try:
                pm_aliases(hermes, data)
            except (OSError, RuntimeError):
                return False
            current = data/'tools'/current.relative_to(hermes/'tools')
        if current in seen or not current.is_relative_to(data):
            return False
        seen.add(current)
        rel = current.relative_to(data).as_posix()
        if not (re.fullmatch(base, rel) or current.parent == file.parent and re.fullmatch(interpreter, current.name)):
            return False
        try:
            plain(current.parent)
            for directory in (current.parent, *current.parent.parents):
                if directory == data:
                    break
                if directory.stat().st_dev != data.stat().st_dev or os.path.ismount(directory):
                    return False
            state = current.lstat()
            if stat.S_ISLNK(state.st_mode):
                current = Path(os.path.abspath(current.parent / os.readlink(current)))
                continue
            return (re.fullmatch(base, rel) is not None and file.resolve(strict=True) == current
                    and stat.S_ISREG(state.st_mode) and state.st_nlink == 1
                    and state.st_dev == data.stat().st_dev and not os.path.ismount(current)
                    and os.access(current, os.X_OK))
        except (OSError, RuntimeError):
            return False
    return False


def private_tree(root, hermes=None):
    plain(root, missing=True)
    if not root.exists():
        return
    device = root.stat().st_dev
    # PM 的虚拟环境入口引用同一应用的基础解释器，不是可写目录别名。
    for parent, dirs, files in os.walk(root, followlinks=False):
        for name in dirs + files:
            p = Path(parent)/name
            if p.is_symlink():
                try:
                    target = p.resolve(strict=True)
                except (OSError, RuntimeError) as error:
                    raise RuntimeError(f'私有依赖路径链接无效：{p}') from error
                if not target.is_relative_to(root.resolve()) and not pm_interpreter_link(p, root, hermes):
                    raise RuntimeError(f'私有依赖路径链接越界：{p}')
            elif p.stat().st_dev != device or os.path.ismount(p):
                raise RuntimeError(f'私有依赖目录包含嵌套挂载：{p}')


def execute(argv, env, cwd, capture=False):
    print('[runtime] ' + ' '.join(map(str, argv[:4])), flush=True)
    return subprocess.run(list(map(str, argv)), cwd=cwd, env=env, check=True, text=True,
                          stdout=subprocess.PIPE if capture else None, timeout=2700)


def acquire_uv(data, env):
    directory = data/'bin'
    plain(directory, missing=True)
    directory.mkdir(mode=0o700, exist_ok=True)
    uv = directory/'uv'
    if uv.is_symlink():
        raise RuntimeError('私有 uv 不允许是链接')
    if uv.is_file():
        output = execute([uv, '--version'], env, data, capture=True).stdout.strip()
        if re.fullmatch(r'uv 0\.13\.5(?: \([^\r\n]*\))?', output):
            return uv
        raise RuntimeError('已有私有 uv 版本不匹配，原文件保留；请手动备份后移开再重建')
    name, location, expected = UV[platform.machine()]
    with tempfile.TemporaryDirectory(prefix='.recovery-uv-', dir=data) as work:
        wheel = Path(work)/name
        for host in UV_HOSTS:
            url = host + location + '/' + name
            print(f'[runtime] 下载 uv 0.13.5：{url}', flush=True)
            try:
                with urllib.request.urlopen(url, timeout=60) as response, wheel.open('xb') as out:
                    if not response.url.startswith('https://'):
                        raise RuntimeError('uv 下载重定向必须使用 HTTPS')
                    total = 0
                    while chunk := response.read(1024*1024):
                        total += len(chunk)
                        if total > 50*1024*1024:
                            raise RuntimeError('uv 归档超过大小限制')
                        out.write(chunk)
                if digest(wheel) != expected:
                    raise RuntimeError('uv wheel SHA256 不匹配')
                break
            except (OSError, RuntimeError) as error:
                wheel.unlink(missing_ok=True)
                print(f'[runtime] 这个地址没有下载成功：{error}', flush=True)
        else:
            raise RuntimeError('uv 下载失败：国内镜像和 pypi.org 都没有成功，请检查网络后重试')
        candidate = Path(work)/'uv'
        with zipfile.ZipFile(wheel) as archive, archive.open('uv-0.13.5.data/scripts/uv') as src, candidate.open('xb') as dst:
            shutil.copyfileobj(src, dst)
        candidate.chmod(0o755)
        if not execute([candidate, '--version'], env, data, capture=True).stdout.startswith('uv 0.13.5'):
            raise RuntimeError('uv 可执行文件版本校验失败')
        os.link(candidate, uv)  # NOREPLACE, only verified private bytes.
    return uv


def pm_dependencies(uv, target, source, data, env, index):
    # The package manager imports ruamel.yaml as soon as config.yaml exists, so an empty
    # environment cannot run it. Install exactly what pm/uv.lock pins, hashes required.
    with tempfile.TemporaryDirectory(prefix='.recovery-pm-', dir=data) as work:
        work = Path(work)
        for name in ('pyproject.toml', 'uv.lock'):
            shutil.copyfile(source/'pm'/name, work/name)
        exported = work/'requirements.txt'
        execute([uv, 'export', '--no-config', '--quiet', '--frozen', '--no-emit-project', '--project', work,
                 '--format', 'requirements.txt', '-o', exported], dict(env, UV_OFFLINE='1'), work)
        if '--hash=sha256:' not in exported.read_text(encoding='utf-8'):
            raise RuntimeError('包管理依赖清单没有哈希')
        sync = [uv, 'pip', 'sync', '--no-config', '--python', target, '--require-hashes', exported]
        if index:
            try:
                execute(sync, dict(env, UV_DEFAULT_INDEX=index), data)
                return
            except subprocess.SubprocessError:
                print('[runtime] 从国内镜像安装包管理依赖没有成功，改从 pypi.org 安装', flush=True)
        execute(sync, env, data)


PM_VERIFY = r'''
import shlex, sys
from pathlib import Path
root, runtime = (Path(value).resolve(strict=True) for value in sys.argv[1:])
sys.path.insert(0, str(root))
from pm import paths
from pm.install import venv_is_current
from pm.environments import selected_venv, project_python
from hermes_cli._launchers import ensure_install_launchers, resolve_store_python, _launcher_script
def private(value):
    resolved = Path(value).resolve(strict=True)
    assert resolved != runtime and resolved.is_relative_to(runtime), 'PM dependency escaped RUNTIME'
    return resolved
private(paths.store_root())
private(selected_venv(root))
assert venv_is_current(project_root=root) and private(project_python(root)).is_file()
assert ensure_install_launchers(root, root/'.hermes/bin'), 'PM launcher publication failed'
python = resolve_store_python(root)
assert python and private(python).is_file(), 'PM interpreter escaped RUNTIME'
expected = '#!/bin/sh\nexec ' + shlex.join([str(python), '-I', '-c', _launcher_script('hermes', root, None)]) + ' "$@"\n'
assert (root/'.hermes/bin/hermes').read_text() == expected, 'PM launcher still contains old paths'
'''


def pm_aliases(hermes, runtime):
    if hermes == runtime:  # Compatibility with existing single-root callers.
        return
    for name in ('tools', 'installs'):
        alias, target = hermes/name, runtime/name
        plain(target)
        if not alias.is_symlink() or alias.resolve(strict=True) != target.resolve(strict=True):
            raise RuntimeError(f'PM 需要用户目录中的受控链接：{alias} -> {target}')


def rebuild(source, kind, env=None):
    supplied = dict(os.environ if env is None else env)
    app, hermes, var = (Path(supplied[k]) for k in ('APP_DIR', 'DATA_DIR', 'VAR_DIR'))
    data = Path(supplied.get('RUNTIME_DIR', supplied['DATA_DIR']))
    for directory in (app, hermes, data, var):
        if not directory.is_absolute():
            raise RuntimeError('APP/DATA/RUNTIME/VAR 必须是绝对目录')
        plain(directory, missing=True)
    source = Path(source)
    plain(source)
    if source == data or not any(source.is_relative_to(home) for home in (data, app/'hermes-src')):
        raise RuntimeError('源码不在本机运行目录或安装目录里，不会用它重建')
    if kind == 'source':
        pm_aliases(hermes, data)
    for name in ('hermes_cli/main.py', 'pyproject.toml', 'uv.lock'):
        file = source/name
        plain(file.parent)
        if file.is_symlink() or not file.is_file():
            raise RuntimeError(f'源码缺失或链接无效：{file}')
    inputs = []
    for name in ('uv.lock', 'pyproject.toml', 'pm/lock.json', 'pm/uv.lock', 'pm/pyproject.toml',
                 'install-stamp.json', '.fnos-runtime.json', '.python-version'):
        file = source/name
        plain(file.parent, missing=True)
        if os.path.lexists(file):
            if file.is_symlink() or not file.is_file() or file.stat().st_nlink != 1:
                raise RuntimeError(f'源码版本/lock 必须是独立普通文件：{file}')
            inputs.append(file)
    hashes = {p: digest(p) for p in inputs}
    for root in (hermes, data, var):
        plain(root, missing=True)
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
    for name in ('python', 'bin', '.uv-cache', 'tools', 'installs', '.hermes'):
        private_tree(data/name, hermes)
    env = {k: v for k, v in supplied.items() if k in ('PATH', 'LD_LIBRARY_PATH', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY')}
    env.update(APP_DIR=str(app), DATA_DIR=str(hermes), RUNTIME_DIR=str(data), VAR_DIR=str(var),
               HOME=str(hermes), USERPROFILE=str(hermes), HERMES_HOME=str(hermes),
               XDG_CONFIG_HOME=str(hermes/'.config'), XDG_CACHE_HOME=str(hermes/'.cache'),
               XDG_DATA_HOME=str(hermes/'.local/share'), XDG_STATE_HOME=str(hermes/'.local/state'),
               PYTHONDONTWRITEBYTECODE='1', PYTHONNOUSERSITE='1', UV_PYTHON_INSTALL_DIR=str(data/'python'),
               UV_CACHE_DIR=str(data/'.uv-cache'), UV_PYTHON_BIN_DIR=str(data/'bin'),
               UV_PROJECT_ENVIRONMENT=str(data/'venv'), UV_NO_CONFIG='1')
    uv = acquire_uv(data, env)
    request = (source/'.python-version').read_text().strip() if (source/'.python-version').is_file() else '3.14'
    if not re.fullmatch(r'3\.(?:1[1-9])(?:\.[0-9]+)?', request):
        raise RuntimeError('源码 Python 版本请求无效')
    find = [uv, 'python', 'find', '--no-config', '--managed-python', request]
    try:
        python = execute(find, env, data, capture=True).stdout.strip()
    except subprocess.CalledProcessError:
        install = [uv, 'python', 'install', '--no-config', '--no-bin', '--no-registry', request]
        # An empty HERMES_PBS_MIRROR / HERMES_PYPI_INDEX skips the mirror, as during installation.
        mirror, installed = supplied.get('HERMES_PBS_MIRROR', PBS_MIRROR), False
        if mirror:
            try:
                execute(install, dict(env, UV_PYTHON_INSTALL_MIRROR=mirror), data)
                installed = True
            except subprocess.SubprocessError:
                print('[runtime] 从国内镜像下载 Python 没有成功，改从 github.com 下载', flush=True)
        if not installed:
            execute(install, env, data)
        python = execute(find, env, data, capture=True).stdout.strip()
    python = Path(python).resolve(strict=True)
    if not python.is_relative_to(data/'python'):
        raise RuntimeError('基础 Python 不在私有 RUNTIME/python 中')
    plain(python.parent)
    execute([python, '-I', '-B', '-c', 'import ssl, sqlite3; assert sqlite3.connect(":memory:").execute("select json_valid(\'{}\')").fetchone() == (1,)'], env, data)
    venv = data/'venv'
    previous = None
    if os.path.lexists(venv):
        previous = data/('.recovery-previous-' + uuid.uuid4().hex)
        venv.rename(previous)
        print(f'[runtime] 重建期间原私有环境暂存于 {previous}', flush=True)
    try:
        execute([uv, 'venv', '--no-config', '--python', python, venv], env, data)
        if kind == 'source':
            for directory in (source/'.hermes', source/'.hermes/bin'):
                plain(directory, missing=True)
            target = venv/'bin/python3'
            pm_dependencies(uv, target, source, data, env, supplied.get('HERMES_PYPI_INDEX', PYPI_INDEX))
            # The entry the update page builds a kernel with; it runs inside the package manager's own runtime.
            pm_aliases(hermes, data)
            adapter = app/'server/pm-runtime.py'
            execute([target, '-I', '-B', adapter, '--source', source, '--install'], env, source)
            pm_aliases(hermes, data)
            execute([target, '-I', '-B', adapter, '--source', source, '--probe', PM_VERIFY, source, data], env, source)
        elif kind == 'package':
            target = venv/'bin/python3'
            # Always reinstall the editable project to regenerate absolute metadata and console shebangs.
            editable = [uv, 'pip', 'install', '--no-config', '--python', target, '--no-deps', '--reinstall', '-e', source]
            index, mirrored = supplied.get('HERMES_PYPI_INDEX', PYPI_INDEX), False
            if index:
                # `uv sync --frozen` downloads from the files.pythonhosted.org URLs pinned in uv.lock and
                # ignores UV_DEFAULT_INDEX, so export the lock with hashes and install that from the mirror.
                try:
                    with tempfile.TemporaryDirectory(prefix='.recovery-deps-', dir=data) as work:
                        exported = Path(work)/'requirements.txt'
                        execute([uv, 'export', '--no-config', '--quiet', '--frozen', '--no-default-groups', '--extra', 'all',
                                 '--no-emit-project', '--project', source, '--format', 'requirements.txt', '-o', exported],
                                dict(env, UV_OFFLINE='1'), source)
                        if '--hash=sha256:' not in exported.read_text(encoding='utf-8'):
                            raise RuntimeError('导出的依赖清单没有哈希')
                        execute([uv, 'pip', 'sync', '--no-config', '--python', target, '--require-hashes', exported],
                                dict(env, UV_DEFAULT_INDEX=index), data)
                        execute(editable, dict(env, UV_DEFAULT_INDEX=index), data)
                    mirrored = True
                except (subprocess.SubprocessError, OSError, RuntimeError):
                    print('[runtime] 从国内镜像安装依赖没有成功，改按 uv.lock 里的原始地址安装', flush=True)
            if not mirrored:
                execute([uv, 'sync', '--no-config', '--project', source, '--frozen', '--python', target, '--no-default-groups', '--extra', 'all'], env, data)
                execute(editable, env, data)
            execute([venv/'bin/python3', '-I', '-B', '-c',
                     'import hermes_cli.main,sys; from pathlib import Path; assert Path(hermes_cli.main.__file__).resolve().is_relative_to(Path(sys.argv[1]))', source], env, data)
        else:
            raise RuntimeError('未知源码类型')
        if any(digest(p) != value for p, value in hashes.items()):
            raise RuntimeError('重建改变了源码版本/lock，拒绝验收')
    except BaseException:
        if os.path.lexists(venv):
            failed = data/('.recovery-failed-' + uuid.uuid4().hex)
            venv.rename(failed)
            print(f'[runtime] 失败环境已挪到 {failed}，下次清理时删除', flush=True)
        if previous is not None:
            previous.rename(venv)
        raise
    print('[runtime] 私有运行时按现有源码 lock 重建完成；未执行 update 或配置迁移', flush=True)


if __name__ == '__main__':
    try:
        rebuild(*sys.argv[1:])
    except Exception as error:
        print(f'运行时重建失败：{error}', file=sys.stderr)
        raise SystemExit(1)
