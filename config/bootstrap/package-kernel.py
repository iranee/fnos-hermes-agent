#!/usr/bin/env python3
# Application-private source persistence and read-only upgrade validation.
import datetime
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import shutil
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import tomllib

RECEIPT = '.fnos-runtime.json'
# 上游 version_info 只读这个 stamp（不读 git），缺少它时各界面都显示 "vunknown"，
# `hermes update` 也无法识别源码树由安装包托管。
STAMP = 'install-stamp.json'
OWNER = 'fnos-hermes-prepare-runtime-v1'
INSTALL_OWNER = 'fnos-hermes-install-runtime-v1'
MODULES = ('hermes_cli.main', 'hermes_cli.gateway_client', 'gateway.webapp_listener',
           'hermes_cli.dashboard_auth', 'tools.registry', 'tools.file_tools', 'tools.terminal_tool')
MAX_FILES = 100000


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def no_links(path):
    for part in (path, *path.parents):
        if part.is_symlink():
            raise RuntimeError(f'Unexpected symlink: {part}')


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f'Duplicate JSON key: {key}')
        result[key] = value
    return result


def read_json(path):
    no_links(path)
    if not path.is_file() or path.stat().st_size > 32 * 1024 * 1024:
        raise RuntimeError(f'Invalid receipt: {path}')
    return json.loads(path.read_text(encoding='utf-8'), object_pairs_hook=unique_object)


def version(tag):
    # 只接受官方语义化版本 tag。打包后缀或 PEP440 猜测值都不算 tag。
    match = re.fullmatch(r'v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)'
                         r'(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?', tag or '')
    if not match:
        raise RuntimeError(f'Unknown official semantic version: {tag!r}')
    return match


def safe_name(name):
    if (not isinstance(name, str) or not name or len(name) > 1024
            or any(p in ('', '.', '..') for p in name.split('/'))
            or '\\' in name or ':' in name or any(ord(c) < 32 or ord(c) == 127 for c in name)
            or any(p.endswith((' ', '.')) for p in name.split('/'))):
        raise RuntimeError(f'Unsafe archive/manifest path: {name!r}')
    return PurePosixPath(name)


def generated_file(name):
    path = PurePosixPath(name)
    return (name == STAMP or ('__pycache__' in path.parts and path.suffix == '.pyc')
            or (path.parts[0] == 'hermes_agent.egg-info' and len(path.parts) == 2
                and path.name in {'PKG-INFO', 'SOURCES.txt', 'dependency_links.txt',
                                  'entry_points.txt', 'requires.txt', 'top_level.txt'}))


def inventory(source):
    # 上层目录只查一次；os.walk 不跟随链接，树内每一项只需看它自己。
    no_links(source)
    result = {}
    for parent, dirs, names in os.walk(source, followlinks=False):
        for name in dirs + names:
            path = Path(parent) / name
            mode = path.lstat().st_mode
            if stat.S_ISLNK(mode):
                raise RuntimeError(f'Unexpected symlink: {path}')
            if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                raise RuntimeError(f'Special source file: {path}')
        for name in names:
            path = Path(parent) / name
            result[path.relative_to(source).as_posix()] = digest(path)
    return result


def receipt_identity(source, commit=None, tag=None):
    no_links(source)
    saved = read_json(source / RECEIPT)
    version(saved['tag'])
    if (type(saved['schema']) is not int or saved['schema'] != 1 or saved['owner'] != OWNER
            or not re.fullmatch('[0-9a-f]{40}', saved['commit'])
            or (commit is not None and saved['commit'] != commit)
            or (tag is not None and saved['tag'] != tag)):
        raise RuntimeError('Packaged source receipt identity mismatch')
    return saved


def verify(source, commit=None, tag=None, pinned_python=True):
    saved = receipt_identity(source, commit, tag)
    if saved['source'] != {'repository': 'https://github.com/NousResearch/hermes-agent',
                           'collection': 'git archive', 'signature_verified': False}:
        raise RuntimeError('Unrecognized official source provenance')
    files = saved['files']
    if not isinstance(files, dict) or not files or len(files) > MAX_FILES:
        raise RuntimeError('Invalid source inventory')
    required = {'pyproject.toml', 'uv.lock', '.python-version', 'LICENSE'}
    if not required.issubset(files) or RECEIPT in files:
        raise RuntimeError('Incomplete source inventory')
    folded = set()
    for name, expected in files.items():
        safe_name(name)
        if name.casefold() in folded or not re.fullmatch('[0-9a-f]{64}', expected):
            raise RuntimeError('Invalid source inventory hash or case collision')
        folded.add(name.casefold())
    # 整棵树只读一遍，下面各项检查都用这一份清单。
    actual = inventory(source)
    actual.pop(RECEIPT)
    for name, expected in files.items():
        if actual.get(name) != expected:
            raise RuntimeError(f'Packaged file missing or changed: {name}')
    # 构建可能新增 egg-info 和字节码，但包内源码里绝不能出现会被健康探测读到的本地配置。
    for name in ('.env', 'config.yaml', 'config.yml'):
        if (source / name).exists():
            raise RuntimeError(f'Unexpected local configuration in packaged source: {name}')
    runtime = saved['runtime']
    project = tomllib.loads((source / 'pyproject.toml').read_text(encoding='utf-8'))
    lock = tomllib.loads((source / 'uv.lock').read_text(encoding='utf-8'))
    python = (source / '.python-version').read_text(encoding='utf-8').strip()
    if python != '3.14' or runtime['python'] != python or (pinned_python and sys.version_info[:2] != (3, 14)):
        raise RuntimeError('Pinned runtime requires Python 3.14, not the updater bridge interpreter')
    if (project['project']['requires-python'] != runtime['requires_python']
            or project['project']['requires-python'] != '>=3.11,<3.15'
            or project['tool']['uv']['environments'] != ["python_version >= '3.14'"]
            or lock.get('supported-markers') != ["python_full_version >= '3.14'"]
            or not any(p.get('name') == 'hermes-agent' and p.get('source') == {'editable': '.'}
                       for p in lock.get('package', []))):
        raise RuntimeError('Source/lock Python or local-core requirements mismatch')
    if actual['uv.lock'] != runtime['lock_sha256'] or actual['pyproject.toml'] != runtime['pyproject_sha256']:
        raise RuntimeError('Runtime metadata hash mismatch')
    for key, product, relative in (('renderer', 'webapp', 'apps/desktop/dist-webapp'),
                                   ('dashboard', 'web', 'hermes_cli/web_dist')):
        dist = source / relative
        surface = saved[key]
        no_links(dist / 'hermes-build.json')
        official = json.loads((dist / 'hermes-build.json').read_text(encoding='utf-8'))
        check = surface['verification']
        prefix = relative + '/'
        built = {name[len(prefix):]: value for name, value in actual.items() if name.startswith(prefix)}
        if (check['productCurrent'] is not True or check['outputIntact'] is not True
                or not check['sourceHash'] or check['sourceHash'] != official['inputs']['sourceHash']
                or check['receiptSourceHash'] != check['sourceHash']
                or type(official['schema']) is not int or official['schema'] != 1 or official['product'] != product
                or built.get('hermes-build.json') != surface['official_receipt_sha256']
                or 'index.html' not in built or (dist / '.hermes-stale').exists()):
            raise RuntimeError(f'Packaged official {key} receipt mismatch')
        source_files = {name[len(prefix):]: value for name, value in files.items() if name.startswith(prefix)}
        if built != surface['files'] or built != source_files:
            raise RuntimeError(f'{key.title()} SHA256 inventory mismatch')
    unexpected = set(actual) - set(files)
    if any(not generated_file(name) for name in unexpected):
        raise RuntimeError('Source SHA256 inventory mismatch (unexpected files)')
    return saved


def identity(source, commit, tag):
    return {'schema': 1, 'owner': INSTALL_OWNER,
            'commit': commit, 'tag': tag, 'source': str(source),
            'package_receipt_sha256': digest(source / RECEIPT),
            'lock_sha256': digest(source / 'uv.lock'), 'python': platform.python_version(),
            'platform': sys.platform, 'machine': platform.machine(), 'extras': ['all'],
            'modules': list(MODULES)}


def runtime_layout(venv):
    """Only interpreter links (and an internal lib64 alias) belong in a standard venv."""
    no_links(venv)
    for name in ('bin', 'lib'):
        path = venv / name
        no_links(path)
        if not path.is_dir():
            raise RuntimeError(f'Runtime directory missing: {path}')
    for name in ('pyvenv.cfg',):
        no_links(venv / name)
        if not (venv / name).is_file():
            raise RuntimeError(f'Runtime file missing: {name}')
    for parent, dirs, files in os.walk(venv, followlinks=False):
        for name in dirs + files:
            path = Path(parent) / name
            relative = path.relative_to(venv).as_posix()
            if path.is_symlink():
                if (relative in ('bin/python', 'bin/python3', 'bin/python3.14')
                        and path.is_file()):
                    continue
                if relative == 'lib64' and path.resolve() == venv / 'lib':
                    continue
                if relative == 'bin/uv':
                    target = venv.parent / 'bin/uv'
                    no_links(target)
                    if path.resolve() == target and target.is_file() and os.access(target, os.X_OK):
                        continue
            no_links(path)
            if not (path.is_dir() or stat.S_ISREG(path.stat().st_mode)):
                raise RuntimeError(f'Special runtime file: {path}')


def healthy(source, venv, sandbox, tag):
    runtime_layout(venv)
    python = venv / 'bin/python3'
    cli = venv / 'bin/hermes'
    if not python.is_file() or not cli.is_file():
        raise RuntimeError('Runtime Python or Hermes CLI missing')
    # 白名单环境变量加空 home，防止读取配置/密钥、惰性下载、从用户路径发现插件以及写入真实 HOME。
    env = {'PATH': str(venv / 'bin') + os.pathsep + os.defpath,
           'HOME': str(sandbox), 'HERMES_HOME': str(sandbox),
           'XDG_CONFIG_HOME': str(sandbox / 'config'), 'XDG_DATA_HOME': str(sandbox / 'data'),
           'XDG_CACHE_HOME': str(sandbox / 'cache'), 'HERMES_INSTALL_ROOT': str(source),
           'HERMES_WEBAPP_DIST': str(source / 'apps/desktop/dist-webapp'),
           'HERMES_WEB_DIST': str(source / 'hermes_cli/web_dist'),
           'HERMES_DISABLE_LAZY_INSTALLS': '1', 'HERMES_IGNORE_USER_CONFIG': '1',
           'HERMES_SAFE_MODE': '1', 'PYTHONDONTWRITEBYTECODE': '1', 'UV_OFFLINE': '1',
           'NO_COLOR': '1', 'TERM': 'dumb'}
    code = '''
import importlib, json, sys
from pathlib import Path
source, venv = map(Path, sys.argv[1:3])
assert sys.version_info[:2] == (3, 14), 'wrong runtime Python'
assert Path(sys.prefix).resolve() == venv.resolve(), 'wrong venv'
for name in json.loads(sys.argv[3]):
    module = importlib.import_module(name)
    assert Path(module.__file__).resolve().is_relative_to(source.resolve()), (name, module.__file__)
'''
    subprocess.run([str(python), '-I', '-B', '-c', code, str(source), str(venv), json.dumps(MODULES)],
                   cwd=sandbox, env=env, check=True, timeout=180)
    output = subprocess.run([str(cli), '--version'], cwd=sandbox, env=env, check=True, timeout=60,
                            capture_output=True, text=True).stdout.strip()
    print(f'hermes --version: {output}')
    # 只有首行带版本号，后续行对安装包托管的源码树会正常显示 "Install method: unknown"。
    headline = output.splitlines()[0] if output else ''
    if 'vunknown' in headline or tag not in headline:
        raise RuntimeError(f'Installed CLI does not report the packaged version {tag}: {headline!r}')


def atomic_json(path, value):
    fd, name = tempfile.mkstemp(prefix='.receipt-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as out:
            json.dump(value, out, sort_keys=True, indent=2)
            out.write('\n')
            out.flush()
            os.fsync(out.fileno())
        os.chmod(name, 0o644)
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def stamp(source, commit, tag):
    """写入 install-stamp.json，字段按上游 version_info 读取的格式填充。"""
    base = tag[1:]
    atomic_json(source / STAMP, {
        'schemaVersion': 2, 'commit': commit, 'commitDate': None, 'branch': None,
        'builtAt': datetime.datetime.now(datetime.UTC).isoformat(), 'dirty': False,
        'source': 'build', 'distribution': None, 'updateMechanism': 'external',
        'baseVersion': base, 'displayVersion': base, 'distance': 0,
        'payload': 'bootstrap', 'tag': None})


def reusable(source, venv, commit, tag, sandbox):
    """Receipt identity, link-free write paths and isolated health must all match."""
    try:
        runtime_layout(venv)
        saved = read_json(venv / RECEIPT)
        if saved != identity(source, commit, tag):
            return False
        healthy(source, venv, sandbox, tag)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        return False
    return True


def record(source, venv, sandbox, commit, tag, reverify):
    no_links(venv)
    for name in ('bin/python3', 'bin/hermes', 'pyvenv.cfg'):
        if not (venv / name).is_file():
            raise RuntimeError(f'Installed runtime missing {name}')
    healthy(source, venv, sandbox, tag)
    # 依赖同步后再次校验，证明它没有改动任何官方源码或前端产物。
    if reverify:
        verify(source, commit, tag)
    atomic_json(venv / RECEIPT, identity(source, commit, tag))


STORE_OWNER = 'fnos-packaged-kernel-v1'


def plain_dir(path):
    no_links(path)
    if not path.is_dir():
        raise RuntimeError(f'Not a real directory: {path}')


def descriptor(source, saved):
    return {'schema': 1, 'owner': STORE_OWNER, 'commit': saved['commit'],
            'tag': saved['tag'], 'receipt_sha256': digest(source / RECEIPT)}


def package_source(data):
    plain_dir(data)
    store = data / 'packaged-kernels'
    plain_dir(store)
    choice = read_json(store / 'active.json')
    if (set(choice) != {'schema', 'owner', 'commit', 'tag', 'receipt_sha256'}
            or type(choice['schema']) is not int or choice['schema'] != 1
            or choice['owner'] != STORE_OWNER
            or not re.fullmatch('[a-f0-9]{40}', choice['commit'])):
        raise RuntimeError('Invalid persistent packaged kernel selection')
    source = store / choice['commit'] / 'src'
    plain_dir(source.parent)
    plain_dir(source)
    saved = verify(source, choice['commit'], choice['tag'], pinned_python=False)
    if choice != descriptor(source, saved) or read_json(source.parent / 'kernel.json') != choice:
        raise RuntimeError('Persistent source descriptor/receipt mismatch')
    return source, saved


ARCHIVE_OWNER = 'fnos-hermes-source-archive-v1'
ARCHIVE_NAME = 'hermes-src.tar.gz'
MAX_ARCHIVE = 2 * 1024**3
MAX_UNPACKED = 8 * 1024**3


def archive_note(payload, commit, tag):
    plain_dir(payload)
    note = read_json(payload / 'archive.json')
    if (not isinstance(note, dict)
            or set(note) != {'schema', 'owner', 'archive', 'sha256', 'size', 'commit', 'tag', 'receipt_sha256'}
            or type(note['schema']) is not int or note['schema'] != 1 or note['owner'] != ARCHIVE_OWNER
            or note['archive'] != ARCHIVE_NAME or note['commit'] != commit or note['tag'] != tag
            or type(note['size']) is not int or not 0 < note['size'] <= MAX_ARCHIVE
            or any(not isinstance(note[key], str) or not re.fullmatch('[0-9a-f]{64}', note[key])
                   for key in ('sha256', 'receipt_sha256'))):
        raise RuntimeError('Packaged source archive description mismatch')
    return note


def unpack(archive, root):
    """把归档里唯一的 hermes-src/ 树解成 root；只接受普通文件和目录。"""
    seen, total = set(), 0
    previous = os.umask(0o022)
    try:
        root.mkdir()
        with tarfile.open(archive, 'r:gz') as bundle:
            for member in bundle:
                name = member.name.rstrip('/')
                safe_name(name)
                total += member.size
                if (len(seen) >= MAX_FILES or total > MAX_UNPACKED or name.casefold() in seen
                        or not (name == 'hermes-src' or name.startswith('hermes-src/'))
                        or not (member.isdir() or member.isreg()) or member.issparse()):
                    raise RuntimeError(f'Unsupported entry in packaged source archive: {name}')
                seen.add(name.casefold())
                path = root / name[len('hermes-src/'):]
                if member.isdir():
                    path.mkdir(parents=True, exist_ok=True)
                    continue
                path.parent.mkdir(parents=True, exist_ok=True)
                with bundle.extractfile(member) as stream, path.open('xb') as out:
                    shutil.copyfileobj(stream, out, 1024 * 1024)
                os.chmod(path, 0o755 if member.mode & 0o111 else 0o644)
    finally:
        os.umask(previous)


def stage(payload, data, commit, tag):
    note = archive_note(payload, commit, tag)
    expected = {'schema': 1, 'owner': STORE_OWNER, 'commit': commit, 'tag': tag,
                'receipt_sha256': note['receipt_sha256']}
    plain_dir(data)
    store = data / 'packaged-kernels'
    no_links(store)
    store.mkdir(exist_ok=True)
    plain_dir(store)
    target = store / commit
    if os.path.lexists(target):
        plain_dir(target)
        root = target / 'src'
        try:
            existing = verify(root, commit, tag)
            current = descriptor(root, existing)
            if read_json(target / 'kernel.json') != current:
                raise RuntimeError('Existing generation descriptor mismatch')
        except Exception as error:
            # 校验不过的旧源码先改名挪开，再解出本包源码；挪开的那份由 collect 在安装成功后删除。
            aside = store / f'.replaced-{commit[:12]}-{datetime.datetime.now().strftime("%Y%m%d%H%M%S")}-{os.getpid()}'
            os.rename(target, aside)
            print(f'[源码落盘] 已有同提交源码未通过校验（{error}），已移到 {aside}，改用本包源码。', file=sys.stderr)
        else:
            # 0.23.6-15 及更早的构建把临时目录写进了回执，同一提交的回执会不同；源码校验通过就沿用。
            if current != expected:
                print('[源码落盘] 已有同提交源码来自另一次构建，自身校验通过，直接沿用。', file=sys.stderr)
            return root
    archive = payload / note['archive']
    no_links(archive)
    if not archive.is_file() or archive.stat().st_size != note['size'] or digest(archive) != note['sha256']:
        raise RuntimeError('Packaged source archive missing or changed')
    # Failed staging is left in place here; collect removes it after a later successful install.
    work = Path(tempfile.mkdtemp(prefix='.stage-', dir=store))
    unpack(archive, work / 'src')
    copied = verify(work / 'src', commit, tag)
    if descriptor(work / 'src', copied) != expected:
        raise RuntimeError('Unpacked source does not match the packaged archive description')
    atomic_json(work / 'kernel.json', expected)
    version_file = payload.parent / 'config/bootstrap/hermes-version.env'
    no_links(version_file)
    if not version_file.is_file():
        raise RuntimeError('Packaged bootstrap identity is missing')
    if version_file.is_file():
        values = {}
        for line in version_file.read_text(encoding='utf-8').splitlines():
            if not line.strip() or line.lstrip().startswith('#'):
                continue
            key, value = line.split('=', 1)
            if key in values:
                raise RuntimeError('Duplicate bootstrap identity')
            values[key] = value
        if (set(values) != {'HERMES_VERSION', 'HERMES_COMMIT', 'HERMES_TAG'}
                or values['HERMES_VERSION'] != tag or values['HERMES_COMMIT'] != commit
                or not re.fullmatch('[a-f0-9]{40}', values['HERMES_TAG'])):
            raise RuntimeError('Bootstrap tag identity mismatch')
        (work / 'bootstrap-version.env').write_text(version_file.read_text(encoding='utf-8'), encoding='utf-8')
    # Atomic NOREPLACE publication also refuses a racing empty directory.
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    rename = libc.renameat2
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    if rename(-100, os.fsencode(work), -100, os.fsencode(target), 1) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), str(target))
    fd = os.open(store, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return target / 'src'


def interpreter(venv):
    runtime_layout(venv)
    python = venv / 'bin/python3'
    if not python.is_file() or not os.access(python, os.X_OK):
        raise RuntimeError('Persistent venv Python is missing or not executable')
    no_links(python.resolve(strict=True))
    return python


def package_stamp(source, saved):
    stamp_record = read_json(source / STAMP)
    if (stamp_record.get('schemaVersion') != 2 or stamp_record.get('commit') != saved['commit']
            or stamp_record.get('displayVersion') != saved['tag'][1:]
            or stamp_record.get('source') != 'build' or stamp_record.get('dirty') is not False):
        raise RuntimeError('Packaged install stamp mismatch')


def readonly_package(data):
    source, saved = package_source(data)
    venv = data / 'venv'
    python = interpreter(venv)
    receipt = read_json(venv / RECEIPT)
    if not isinstance(receipt, dict):
        print('[运行时记录差异] ' + json.dumps({'receipt': str(venv / RECEIPT),
              'expected': 'JSON 对象', 'actual_type': type(receipt).__name__}, ensure_ascii=False), file=sys.stderr)
        raise RuntimeError('Venv source/dependency receipt mismatch')
    expected = {'schema': 1, 'owner': INSTALL_OWNER, 'commit': saved['commit'],
                'tag': saved['tag'], 'source': str(source),
                'package_receipt_sha256': digest(source / RECEIPT),
                'lock_sha256': digest(source / 'uv.lock'), 'platform': sys.platform,
                'machine': platform.machine(), 'extras': ['all'], 'modules': list(MODULES)}
    print('[运行时记录核对] ' + json.dumps({'source': str(source), 'receipt': str(venv / RECEIPT),
          'source_tag': saved['tag'], 'source_commit': saved['commit'],
          'venv_tag': receipt.get('tag'), 'venv_commit': receipt.get('commit'),
          'venv_source': receipt.get('source')}, ensure_ascii=False), file=sys.stderr)
    if (set(receipt) != set(expected) | {'python'} or any(receipt.get(k) != v for k, v in expected.items())
            or not isinstance(receipt['python'], str) or not re.fullmatch(r'3\.14\.[0-9]+', receipt['python'])):
        keys = set(expected) | {'python'}
        if set(receipt) != keys:
            print('[运行时记录差异] ' + json.dumps({'missing_fields': sorted(keys - set(receipt)),
                  'unexpected_fields': sorted(set(receipt) - keys)}, ensure_ascii=False), file=sys.stderr)
        for field, value in expected.items():
            if field not in receipt or receipt[field] != value:
                print('[运行时记录差异] ' + json.dumps({'field': field, 'expected': value,
                      'actual': receipt.get(field), 'present': field in receipt}, ensure_ascii=False), file=sys.stderr)
        if not isinstance(receipt.get('python'), str) or not re.fullmatch(r'3\.14\.[0-9]+', receipt['python']):
            print('[运行时记录差异] ' + json.dumps({'field': 'python', 'expected': '3.14.<补丁号>',
                  'actual': receipt.get('python'), 'present': 'python' in receipt}, ensure_ascii=False), file=sys.stderr)
        raise RuntimeError('Venv source/dependency receipt mismatch')
    code = '''import importlib.util, json, sys
from pathlib import Path
source, venv, modules, expected_python = sys.argv[1:]
assert sys.version.split()[0] == expected_python, 'Python receipt mismatch'
assert Path(sys.prefix).resolve() == Path(venv).resolve(), 'venv prefix mismatch'
for name in json.loads(modules):
    spec = importlib.util.find_spec(name.split('.')[0])
    assert spec and spec.origin and Path(spec.origin).resolve().is_relative_to(Path(source)), name
'''
    subprocess.run([str(python), '-I', '-B', '-c', code, str(source), str(venv),
                    json.dumps(MODULES), receipt['python']], cwd='/',
                   env={'PATH': os.defpath, 'HOME': '/nonexistent', 'PYTHONDONTWRITEBYTECODE': '1'},
                   check=True, timeout=30)
    package_stamp(source, saved)
    with tempfile.TemporaryDirectory(prefix='fnos-package-preflight-') as sandbox:
        healthy(source, venv, Path(sandbox), saved['tag'])
    return source


GIT_PROBE = '''import json, os, shlex, sys
from pathlib import Path
assert sys.version_info[:2] == (3, 14), 'wrong probe Python'
root = Path(sys.argv[1])
write_flags = os.O_WRONLY | os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_TRUNC | os.O_EXCL
mutations = {'os.chmod', 'os.chown', 'os.link', 'os.mkdir', 'os.remove', 'os.rename',
             'os.rmdir', 'os.symlink', 'os.truncate', 'os.utime', 'os.setxattr', 'os.removexattr'}
def readonly_audit(event, args):
    if (event == 'open' and args[2] & write_flags) or event in mutations:
        raise RuntimeError('Read-only Git probe blocked ' + event)
sys.addaudithook(readonly_audit)
sys.path.insert(0, str(root))
from pm import paths
from pm.install import _installed_location, _lockfile, venv_is_current
from pm.registry import get_package
from pm.store import current_target
from pm.environments import project_python, selected_venv
from hermes_cli.source_build import source_product_current
from hermes_cli._launchers import resolve_store_python, _launcher_script
assert paths.repo_root().resolve() == root and paths.facts_path().is_file()
lock, target = _lockfile(), current_target()
required = {'python', 'uv', 'node', 'npm'}
for name in lock.names():
    p = get_package(name)
    if not p.optional and not p.internal and p.missing_reason(target) is None:
        required.add(name)
for name in sorted(required):
    package = get_package(name)
    if _installed_location(package, lock, target, verify=True, heal=False):
        continue
    from pm.lock import Facts
    from pm.store import Store, digest_matches
    from pm.install import _identity
    print('PM package rejected: ' + name + '; expected=' + str(lock.version(name)) + '; target=' + target, file=sys.stderr)
    for store_root in dict.fromkeys((paths.store_root(), paths.writable_store_root())):
        facts, store = Facts(store_root / 'facts.json', strict=True), Store(store_root)
        rows = facts.variants(name)
        if not rows:
            print('PM facts contain no candidate: ' + str(store_root / 'facts.json'), file=sys.stderr)
        for fact in rows:
            entry = store.entry(fact['entry'])
            binary = package.binary(entry, target)
            detail = {'package': name, 'entry': str(entry), 'binary': str(binary),
                      'version': fact.get('version'), 'target': fact.get('target'),
                      'executable': binary is None or os.access(binary, os.X_OK),
                      'identity_matches': facts.selected(name, fact).installed(name, lock.version(name), store.root,
                                                                             _identity(lock, name, target))}
            try:
                detail['verification'] = package.verify(entry, target)
                detail['digest_matches'] = digest_matches(entry, fact.get('digest'))
            except OSError as error:
                detail['error'] = str(error)
            print(json.dumps(detail, ensure_ascii=False), file=sys.stderr)
    raise RuntimeError('PM package verification failed: ' + name)
assert venv_is_current(project_root=root), 'PM dependency receipt mismatch'
assert project_python(root).is_file() and (selected_venv(root)/'pyvenv.cfg').is_file()
python = resolve_store_python(root)
assert python and python.is_file()
launcher = root/'.hermes/bin/hermes'
expected = '#!/bin/sh\\nexec ' + shlex.join([str(python), '-I', '-c', _launcher_script('hermes', root, None)]) + ' "$@"\\n'
assert not launcher.is_symlink() and launcher.read_bytes() == expected.encode(), 'launcher mismatch'
for product, relative in [('tui','ui-tui/dist'), ('web','hermes_cli/web_dist'), ('webapp','apps/desktop/dist-webapp')]:
    assert source_product_current(root, product, root/relative), product
print(json.dumps({'schema': 1, 'root': str(root), 'accepted': True}))
'''


def readonly_git(data, app=None):
    kernels = data / '.hermes-src'
    plain_dir(kernels)
    choice = read_json(kernels / 'active.json')
    if (set(choice) != {'schema', 'id'} or type(choice['schema']) is not int
            or choice['schema'] != 1 or not re.fullmatch('[a-f0-9]{32}', choice['id'])):
        raise RuntimeError('Invalid Git active selection')
    source = kernels / choice['id'] / 'src'
    for item in (source.parent, source, source / '.git', source / '.hermes', source / '.hermes/bin'):
        plain_dir(item)
    launcher = source / '.hermes/bin/hermes'
    no_links(launcher)
    if not launcher.is_file() or not os.access(launcher, os.X_OK):
        raise RuntimeError('Git kernel launcher missing')
    def git(*args):
        return subprocess.run(['/usr/bin/git', '--no-optional-locks', '-C', str(source), *args],
                              env={'PATH': os.defpath, 'HOME': '/nonexistent', 'GIT_NO_LAZY_FETCH': '1',
                                   'GIT_TERMINAL_PROMPT': '0', 'GIT_OPTIONAL_LOCKS': '0'},
                              check=True, capture_output=True, text=True, timeout=30).stdout.strip()
    if (git('rev-parse', '--show-toplevel') != str(source)
            or git('rev-parse', '--absolute-git-dir') != str(source / '.git')
            or git('remote', 'get-url', 'origin') != 'https://github.com/NousResearch/hermes-agent.git'):
        raise RuntimeError('Git source root/origin mismatch')
    commit = git('rev-parse', '--verify', 'HEAD^{commit}')
    saved = read_json(source / STAMP)
    if (not re.fullmatch('[a-f0-9]{40}', commit) or saved.get('schemaVersion') != 2
            or saved.get('commit') != commit or saved.get('source') != 'git'
            or saved.get('dirty') is not False or saved.get('updateMechanism') != 'self'):
        raise RuntimeError('Git completion stamp mismatch')
    for relative, entry in [('ui-tui/dist', 'entry.js'), ('hermes_cli/web_dist', 'index.html'),
                            ('apps/desktop/dist-webapp', 'index.html')]:
        dist = source / relative
        plain_dir(dist)
        if os.path.lexists(dist / '.hermes-stale') or not (dist / entry).is_file():
            raise RuntimeError('Git frontend missing or stale')
        inventory(dist)
        read_json(dist / 'hermes-build.json')
    python = interpreter(data / 'venv')
    with tempfile.TemporaryDirectory(prefix='fnos-git-preflight-') as home:
        env = {'PATH': os.defpath, 'HOME': home, 'HERMES_HOME': str(data),
               'HERMES_DISABLE_LAZY_INSTALLS': '1', 'UV_OFFLINE': '1', 'PYTHONDONTWRITEBYTECODE': '1'}
        arch = {'x86_64': 'x64', 'aarch64': 'arm64', 'arm64': 'arm64'}.get(platform.machine())
        if app is not None and sys.platform == 'linux' and arch:
            lib = app / 'lib' / arch
            if os.path.lexists(app / 'lib'):
                plain_dir(app / 'lib')
                if os.path.lexists(lib):
                    plain_dir(lib)
                    library = lib / 'libatomic.so.1'
                    no_links(library)
                    if not library.is_file() or any(c in str(lib) for c in ':;'):
                        raise RuntimeError('Invalid private library path: ' + str(lib))
                    env['LD_LIBRARY_PATH'] = str(lib)
        try:
            result = subprocess.run([str(python), '-I', '-B', '-c', GIT_PROBE, str(source)],
                                    cwd=home, env=env, check=True, timeout=300,
                                    capture_output=True, text=True)
        except subprocess.CalledProcessError as error:
            if error.stderr:
                print(error.stderr.rstrip(), file=sys.stderr)
            raise RuntimeError(f'Git kernel reuse check failed (exit {error.returncode})') from None
        if json.loads(result.stdout, object_pairs_hook=unique_object) != {'schema': 1, 'root': str(source), 'accepted': True}:
            raise RuntimeError('Git acceptance probe returned an invalid identity')
    return source


def readonly_selection(data, app=None):
    plain_dir(data)
    if app is not None:
        link = app / 'hermes-src'
        if link.is_symlink():
            raise RuntimeError('APP source payload must not be a link')
        python = interpreter(data / 'venv').resolve(strict=True)
        if python.is_relative_to(app):
            raise RuntimeError('Base interpreter must survive APPDEST replacement')
    kernels = data / '.hermes-src'
    if os.path.lexists(kernels):
        plain_dir(kernels)
        if os.path.lexists(kernels / 'active.json'):
            return readonly_git(data, app)
    return readonly_package(data)


def preflight(app, home, status=''):
    home = home.resolve(strict=True)
    resume = False
    if os.path.lexists(app):
        app = app.resolve(strict=True)
    elif status.strip().upper() == 'UPGRADE':
        app = app.parent.resolve(strict=True) / app.name
    elif status.strip().upper() == 'INSTALL':
        source, saved = package_source(home / 'data')
        package_stamp(source, saved)
        print('[接续安装源码记录] ' + json.dumps({'tag': saved['tag'], 'commit': saved['commit'],
              'source': str(source), 'version_gate_enabled': False}, ensure_ascii=False), file=sys.stderr)
        app = None
        resume = True
    else:
        raise RuntimeError('Installed full package not found')
    print('[无版本门槛] 不检查旧 FPK 版本；仍验证保留源码、安装记录和运行时。', file=sys.stderr)
    selected = readonly_selection(home / 'data', app)
    if resume:
        print(f'[接续安装] 已验证保留的完整包源码 {saved["tag"]} 与当前运行时；允许继续安装。')
    return selected


def publish(data, source):
    plain_dir(data)
    source = source.resolve(strict=True)
    # 这份源码在本次安装的 stage 里刚完整校验过，这里只核对身份。
    saved = receipt_identity(source)
    if (source != data / 'packaged-kernels' / saved['commit'] / 'src'
            or read_json(source.parent / 'kernel.json') != descriptor(source, saved)):
        raise RuntimeError('Cannot select source outside its persistent generation')
    package_stamp(source, saved)
    with tempfile.TemporaryDirectory(prefix='fnos-package-health-') as sandbox:
        if not reusable(source, data / 'venv', saved['commit'], saved['tag'], Path(sandbox)):
            raise RuntimeError('Persistent runtime did not pass final acceptance')
    kernels = data / '.hermes-src'
    no_links(kernels)
    kernels.mkdir(exist_ok=True)
    plain_dir(kernels)
    lock = kernels / '.selection-publish.lock'
    lock.mkdir()
    active = source.parent.parent / 'active.json'
    git_active = kernels / 'active.json'
    snapshots = []
    journal = data / '.hermes-runtime-install.lock/selection.json'
    try:
        for pointer in (active, git_active):
            no_links(pointer)
            backup = None
            if os.path.lexists(pointer):
                if not pointer.is_file():
                    raise RuntimeError(f'Kernel selection is not a regular file: {pointer}')
                fd, name = tempfile.mkstemp(prefix='.previous-', suffix='.json', dir=pointer.parent)
                backup = Path(name)
                with os.fdopen(fd, 'wb') as out:
                    out.write(pointer.read_bytes())
                    out.flush()
                    os.fsync(out.fileno())
            snapshots.append({'pointer': str(pointer), 'backup': str(backup) if backup else None})
        if (journal.parent / 'transaction').is_file():
            atomic_json(journal, snapshots)
        try:
            atomic_json(active, descriptor(source, saved))
            if snapshots[1]['backup'] is not None:
                git_active.unlink()
        except Exception:
            restore_selection(data, snapshots)
            raise
    finally:
        lock.rmdir()


def restore_selection(data, snapshots):
    expected = [data / store / 'active.json' for store in ('packaged-kernels', '.hermes-src')]
    if not isinstance(snapshots, list) or len(snapshots) != len(expected):
        raise RuntimeError('Invalid previous kernel selections')
    for item, pointer in zip(snapshots, expected):
        if item['pointer'] != str(pointer):
            raise RuntimeError('Previous kernel selection path mismatch')
        no_links(pointer)
        backup = Path(item['backup']) if item['backup'] else None
        if backup:
            no_links(backup)
            if backup.parent != pointer.parent or not backup.name.startswith('.previous-') or not backup.is_file():
                raise RuntimeError('Invalid previous kernel selection backup')
    for item, pointer in zip(snapshots, expected):
        if item['backup']:
            fd, name = tempfile.mkstemp(prefix='.rollback-', dir=pointer.parent)
            try:
                with os.fdopen(fd, 'wb') as out:
                    out.write(Path(item['backup']).read_bytes())
                    out.flush()
                    os.fsync(out.fileno())
                os.replace(name, pointer)
            finally:
                if os.path.exists(name):
                    os.unlink(name)
        elif os.path.lexists(pointer):
            pointer.unlink()


def rollback_selection(data):
    journal = data / '.hermes-runtime-install.lock/selection.json'
    if os.path.lexists(journal):
        restore_selection(data, read_json(journal))


# 只认本应用自己起的名字；不认识的一律不动。
UNUSED_RUNTIME = re.compile(r'\.(?:hermes-venv-(?:previous|failed)|node-previous)-[A-Za-z0-9]{8}'
                            r'|\.recovery-(?:previous|failed)-(?:[a-f0-9]{16}|[a-f0-9]{32})')
UNUSED_UV = re.compile(r'\.uv-backup\.[A-Za-z0-9]{6}')
UNUSED_SELECTION = re.compile(r'\.previous-[A-Za-z0-9_-]+\.json|\.rollback-[A-Za-z0-9_-]+|\.active-[A-Za-z0-9-]+\.tmp')
GIT_GENERATION = re.compile(r'[a-f0-9]{32}')
PACKAGED_GENERATION = re.compile(r'[a-f0-9]{40}|\.replaced-[a-f0-9]{12}-[0-9]{14}-[0-9]+|\.stage-[A-Za-z0-9_]+')
COLLECT_LOCKS = ('.hermes-runtime-install.lock', '.hermes-node-install.lock', '.hermes-src/.selection-publish.lock')


def git_selection(kernels):
    pointer = kernels / 'active.json'
    if not os.path.lexists(pointer):
        return None
    choice = read_json(pointer)
    if (not isinstance(choice, dict) or not set(choice) <= {'schema', 'id'}
            or type(choice.get('schema')) is not int or choice['schema'] != 1
            or not isinstance(choice.get('id'), str) or not GIT_GENERATION.fullmatch(choice['id'])):
        raise RuntimeError('Invalid active kernel selection')
    return choice['id']


def package_selection(store):
    # 和面板 registered() 同一套判定，只核对身份，不重新校验整棵源码。
    choice = read_json(store / 'active.json')
    if (not isinstance(choice, dict) or set(choice) != {'schema', 'owner', 'commit', 'tag', 'receipt_sha256'}
            or type(choice['schema']) is not int or choice['schema'] != 1 or choice['owner'] != STORE_OWNER
            or not all(isinstance(choice[key], str) for key in ('commit', 'tag', 'receipt_sha256'))
            or not re.fullmatch('[a-f0-9]{40}', choice['commit'])
            or not re.fullmatch(r'v[0-9]+\.[0-9]+\.[0-9]+', choice['tag'])):
        raise RuntimeError('Invalid persistent packaged kernel selection')
    source = store / choice['commit'] / 'src'
    plain_dir(source.parent)
    plain_dir(source)
    saved = receipt_identity(source, choice['commit'], choice['tag'])
    if choice != descriptor(source, saved) or read_json(source.parent / 'kernel.json') != choice:
        raise RuntimeError('Persistent source descriptor/receipt mismatch')
    return choice['commit']


def discard(path, removed):
    try:
        if stat.S_ISDIR(path.lstat().st_mode):
            shutil.rmtree(path)
        else:
            path.unlink()
        removed.append(path.name)
    except OSError as error:
        print(f'[清理] 未能删除 {path}：{error}', file=sys.stderr)


def collect(data, owned=False):
    """删掉不再使用的旧源码、旧环境和选择副本。data 是 runtime 目录，用户数据不在这里。"""
    if not data.is_absolute() or data.name != 'runtime':
        raise RuntimeError('Expected an absolute runtime directory')
    plain_dir(data)
    held = [name for name in COLLECT_LOCKS if os.path.lexists(data / name)]
    if not owned and os.path.lexists(data / '.fnos-kernel-update.lock'):
        held.append('.fnos-kernel-update.lock')
    if held:
        print(f'[清理] 有安装或更新任务未结束（{"、".join(held)}），这次不清理旧文件。')
        return False
    removed = []
    for name in sorted(os.listdir(data)):
        if UNUSED_RUNTIME.fullmatch(name):
            discard(data / name, removed)
    tools = data / 'bin'
    if tools.is_dir() and not tools.is_symlink():
        for name in sorted(os.listdir(tools)):
            if UNUSED_UV.fullmatch(name):
                discard(tools / name, removed)
    stores, confirmed = [], False
    for root, pattern, selection in ((data / '.hermes-src', GIT_GENERATION, git_selection),
                                     (data / 'packaged-kernels', PACKAGED_GENERATION, package_selection)):
        if not os.path.lexists(root):
            continue
        try:
            plain_dir(root)
            keep = selection(root)
        except Exception as error:
            print(f'[清理] 无法确认 {root.name} 当前选中的源码（{error}），这里的旧源码不清理。', file=sys.stderr)
            continue
        stores.append((root, pattern, keep))
        confirmed = confirmed or (keep is not None and (root / keep / 'src/hermes_cli/main.py').is_file())
    if stores and not confirmed:
        # 没有一份确认可用的源码时，其余副本还可能用来恢复。
        print('[清理] 没有确认到正在使用的内核源码，旧源码不清理。', file=sys.stderr)
        stores = []
    for root, pattern, keep in stores:
        for name in sorted(os.listdir(root)):
            if name != keep and (pattern.fullmatch(name) or UNUSED_SELECTION.fullmatch(name)):
                discard(root / name, removed)
    if removed:
        print(f'[清理] 已删除 {len(removed)} 项不再使用的旧源码和旧环境：{"、".join(removed)}')
    else:
        print('[清理] 没有需要清理的旧源码和旧环境。')
    return True


if __name__ == '__main__':
    mode, *args = sys.argv[1:]
    try:
        if mode == 'verify': verify(Path(args[0]), args[1], args[2])
        elif mode == 'stamp': stamp(Path(args[0]), args[1], args[2])
        elif mode == 'stage': print(stage(Path(args[0]), Path(args[1]), args[2], args[3]))
        elif mode == 'reusable': sys.exit(0 if reusable(Path(args[0]), Path(args[1]), args[2], args[3], Path(args[4])) else 3)
        elif mode == 'layout': runtime_layout(Path(args[0]))
        elif mode == 'record': record(*map(Path, args[:3]), args[3], args[4], args[5] == 'reverify')
        elif mode == 'reuse': print(readonly_selection(Path(args[0]), Path(args[1]).resolve(strict=True)))
        elif mode == 'publish': publish(Path(args[0]), Path(args[1]))
        elif mode == 'rollback-selection': rollback_selection(Path(args[0]))
        elif mode == 'collect': collect(Path(args[0]), args[1:] == ['owned'])
        else: raise RuntimeError(f'Unknown helper mode: {mode}')
    except Exception as error:
        print(f'package-kernel [{mode}]: {error}', file=sys.stderr)
        sys.exit(1)
