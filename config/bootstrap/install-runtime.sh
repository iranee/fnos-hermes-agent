#!/bin/bash
# 安装/升级共用的运行时 helper 约定：
#   输入：APP_DIR、DATA_DIR（= TRIM_PKGVAR/runtime）、VENV_DIR（= DATA_DIR/venv）、
#         UV（绝对路径的可执行文件）、LOG_FILE、HERMES_VERSION、HERMES_COMMIT。
#   调用方提供 log_msg/toast_err，并负责执行 ensure_uv/ensure_node。
#   任何校验、同步或健康检查失败都返回非零。
#   不改写配置、prompts、密钥或全局 Python 设置。归属修复保留每项原 mode。
#
# 目录布局：
#   APP_DIR/hermes-kernel  完整包才有：核心源码归档 hermes-src.tar.gz 和 archive.json，
#                          首次安装或换内核时解到 DATA_DIR/packaged-kernels/<提交>/src
#   DATA_DIR/venv        真实目录，Python 3.14，核心以 editable 方式安装
#   DATA_DIR/python      uv 托管的 CPython 3.14（在线安装版：从镜像下载）
#   DATA_DIR/*           运行时依赖、源码、发布/回滚与缓存。
#   USER_DATA_DIR        TRIM_PKGVAR/hermes；本 helper 不写用户资料或旧 home/data。
#
# 在线安装版：包内不带 Python、uv 和 wheel，安装/升级时按下面的来源联网获取。
#   HERMES_PYPI_INDEX    依赖 wheel 的 PyPI simple 索引（默认阿里云镜像，设为空则
#                        直接用 uv.lock 里的 files.pythonhosted.org 地址）。
#   HERMES_PBS_MIRROR    CPython 归档的 python-build-standalone 镜像（默认 npmmirror，
#                        设为空则直接用 GitHub）。uv 按内置 SHA256 校验下载结果。
#   已经装好且健康的运行时会被复用，不重复下载。

# ---------------------------------------------------------------------------
# 架构守卫（在本文件被 source 时执行，早于 ensure_uv/ensure_node）。
# 只有 x86_64 与 aarch64 有对应的 uv、私有库和 Node 处理，其他架构尽早失败并给 fnOS 一条中文提示。
# ---------------------------------------------------------------------------
_hermes_arch_guard() {
    local arch msg
    arch=$(uname -m 2>/dev/null) || arch=unknown
    case "$arch" in x86_64|aarch64) return 0 ;; esac
    msg="Hermes Agent 安装失败：当前设备架构为 ${arch}，本应用只支持 x86_64（Intel/AMD）和 ARM（aarch64）设备。"
    if [[ -n "${TRIM_TEMP_LOGFILE:-}" && ! -L "${TRIM_TEMP_LOGFILE}" && ( ! -e "${TRIM_TEMP_LOGFILE}" || -f "${TRIM_TEMP_LOGFILE}" ) ]]; then
        { if [[ -s "${TRIM_TEMP_LOGFILE}" ]]; then printf '\n'; fi; printf '%s\n' "$msg"; } >> "${TRIM_TEMP_LOGFILE}" 2>/dev/null || true
    fi
    if declare -F log_msg >/dev/null 2>&1; then log_msg "[arch] ERROR: $msg"; else printf '%s\n' "$msg" >&2; fi
    return 1
}
_hermes_arch_guard || exit 1

# 本 helper 的 Python 部分在显式的隔离健康探测之前只使用标准库。
_hermes_runtime_python() {
    "${RUNTIME_PYTHON}" -I -B -S "$APP_DIR/config/bootstrap/package-kernel.py" "$@"
}

_hermes_private_libraries() {
    [[ -e "$APP_DIR/lib" || -L "$APP_DIR/lib" ]] || return 0
    local arch="" lib
    case "$(uname -m)" in x86_64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; esac
    lib="$APP_DIR/lib/$arch"
    if [[ -z "$arch" || ! -d "$APP_DIR/lib" || -L "$APP_DIR/lib" || ! -d "$lib" || -L "$lib" ||
          ! -f "$lib/libatomic.so.1" || -L "$lib/libatomic.so.1" ]]; then
        printf '%s\n' '应用私有 libatomic.so.1 缺失或路径无效，请覆盖安装本应用恢复，不要安装系统库' >&2
        return 1
    fi
    export LD_LIBRARY_PATH="$lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
}


_runtime_no_links() {
    local path="$1"
    while [[ "$path" != / && -n "$path" ]]; do
        [[ ! -L "$path" ]] || return 1
        path="${path%/*}"
    done
}

_venv_python_ok() {
    local base
    _runtime_no_links "$1/bin" && _runtime_no_links "$1/lib" &&
        _runtime_no_links "$1/pyvenv.cfg" || return 1
    [[ -d "$1" && -d "$1/bin" && -d "$1/lib" && -f "$1/pyvenv.cfg" && -x "$1/bin/python3" ]] || return 1
    base=$(readlink -e -- "$1/bin/python3") || return 1
    [[ "$base" == "$DATA_DIR/python/"* ]] && _runtime_no_links "$base" || return 1
    env -i PATH="$PATH" HOME="$RUNTIME_WORK/home" HERMES_HOME="$RUNTIME_WORK/home" \
        "$1/bin/python3" -I -S -c 'import sys; sys.exit(sys.version_info[:2] != (3,14))' 2>/dev/null
}

install_runtime() (
    set -e
    : "${APP_DIR:?}" "${DATA_DIR:?}" "${VENV_DIR:?}" "${UV:?}" "${LOG_FILE:?}"
    : "${TRIM_PKGVAR:?}" "${HERMES_VERSION:?}" "${HERMES_COMMIT:?}"
    local RUNTIME_PYTHON="" RUNTIME_WORK="" RUNTIME_LOCK="" PREVIOUS_VENV="" NEW_VENV_ATTEMPT=0 DONE=0
    local SOURCE PAYLOAD VENV_PY PYTHON_REQUEST=3.14 candidate physical_var
    # uv 0.13.5 为 3.14 解析出的精确版本（python-build-standalone 20261021），仅用于日志。
    local PYTHON_BUILD=3.14.9
    if [[ ! "$HERMES_VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ || ! "$HERMES_COMMIT" =~ ^[0-9a-f]{40}$ ]]; then
        log_msg 'ERROR: unsupported core identity'; exit 1
    fi
    # 只解析 fnOS 有意设置的根目录别名。关键路径内不允许符号链接。
    APP_DIR=$(cd -P -- "$APP_DIR" && pwd -P) || exit 1
    physical_var=$(cd -P -- "$TRIM_PKGVAR" && pwd -P) || exit 1
    if [[ ( "$DATA_DIR" != "$TRIM_PKGVAR/runtime" && "$DATA_DIR" != "$physical_var/runtime" ) || "$VENV_DIR" != "$DATA_DIR/venv" ]]; then
        log_msg 'ERROR: runtime must live in TRIM_PKGVAR/runtime'; exit 1
    fi
    [[ "$UV" != "$DATA_DIR/bin/uv" ]] || UV="$physical_var/runtime/bin/uv"
    DATA_DIR="$physical_var/runtime"
    VENV_DIR="$DATA_DIR/venv"
    VENV_PY="$VENV_DIR/bin/python3"
    [[ "$UV" == "$DATA_DIR/bin/uv" ]] && _runtime_no_links "$UV" || { log_msg '[uv] ERROR: private uv must live in runtime/bin'; exit 1; }
    PAYLOAD="$APP_DIR/hermes-kernel"
    if [[ ! -d "$PAYLOAD" || -L "$PAYLOAD" || ! -f "$PAYLOAD/hermes-src.tar.gz" || -L "$PAYLOAD/hermes-src.tar.gz" ||
          ! -f "$PAYLOAD/archive.json" || -L "$PAYLOAD/archive.json" ]]; then
        log_msg "[core] ERROR: packaged source missing or not a plain archive: $PAYLOAD"; exit 1
    fi
    [[ ! -L "$DATA_DIR" && ( ! -e "$DATA_DIR" || -d "$DATA_DIR" ) ]] || {
        log_msg '[core] ERROR: unknown data path'; exit 1;
    }
    mkdir -p -- "$DATA_DIR" || exit 1
    RUNTIME_LOCK="$DATA_DIR/.hermes-runtime-install.lock"
    mkdir -- "$RUNTIME_LOCK" || {
        log_msg 'ERROR: another runtime install is active (or left a lock)'; exit 1;
    }
    _runtime_cleanup() {
        local status=$? failed="" old_saved=0
        trap - EXIT
        set +e
        if [[ -n "$PREVIOUS_VENV" && ( -e "$PREVIOUS_VENV/venv" || -L "$PREVIOUS_VENV/venv" ) ]]; then
            old_saved=1
        fi
        # 从移动旧对象起即具备回滚能力，不依赖 uv venv 是否成功返回。
        # 即使本次创建只完成了一半，也先整体挪到一旁；下次安装成功后由 collect 删除。
        if [[ "$DONE" == 0 && ( "$NEW_VENV_ATTEMPT" == 1 || "$old_saved" == 1 ) ]]; then
            if [[ -e "$VENV_DIR" || -L "$VENV_DIR" ]]; then
                failed=$(mktemp -d "$DATA_DIR/.hermes-venv-failed-XXXXXXXX")
                if [[ -n "$failed" ]] && mv -T -- "$VENV_DIR" "$failed/venv"; then
                    log_msg "[venv] Failed runtime moved aside to $failed/venv; removed after the next successful install"
                else
                    log_msg "[venv] ERROR: cannot isolate failed runtime; files retained at $VENV_DIR"
                fi
            fi
            if [[ "$old_saved" == 1 ]]; then
                if [[ ! -e "$VENV_DIR" && ! -L "$VENV_DIR" ]] && mv -T -- "$PREVIOUS_VENV/venv" "$VENV_DIR"; then
                    rmdir -- "$PREVIOUS_VENV" || true
                    log_msg "[venv] Restored previous venv (including original link, if any) at $VENV_DIR"
                else
                    log_msg "[venv] ERROR: restore manually from preserved path $PREVIOUS_VENV/venv"
                fi
            fi
        fi
        [[ -z "$RUNTIME_WORK" ]] || rm -rf -- "$RUNTIME_WORK"
        if [[ "$DONE" != 1 || "${FNOS_RUNTIME_CALLBACK_TRANSACTION:-0}" != 1 ]]; then
            rmdir -- "$RUNTIME_LOCK" || true
        fi
        exit "$status"
    }
    trap _runtime_cleanup EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    RUNTIME_WORK=$(mktemp -d "$DATA_DIR/.hermes-runtime-check-XXXXXXXX") || exit 1
    mkdir -- "$RUNTIME_WORK/home" || exit 1
    export UV_PYTHON_INSTALL_DIR="$DATA_DIR/python"
    export UV_CACHE_DIR="$DATA_DIR/.uv-cache"
    export UV_PYTHON_BIN_DIR="$DATA_DIR/bin"
    for candidate in "$UV_PYTHON_INSTALL_DIR" "$UV_CACHE_DIR" "$UV_PYTHON_BIN_DIR"; do
        [[ ! -L "$candidate" && ( ! -e "$candidate" || -d "$candidate" ) ]] || {
            log_msg "[python] ERROR: unknown private runtime directory: $candidate"; exit 1;
        }
    done
    local -a RUNTIME_UV_ENV=()
    _runtime_uv() {
        # 每次依赖写入前检查新环境的各层路径，拒绝 bin/lib 或其子项通过链接指向环境目录之外。
        if [[ "$1" == sync || "$1" == pip ]]; then
            _hermes_runtime_python layout "$VENV_DIR" || return 1
        fi
        env -i PATH="$PATH" HOME="$RUNTIME_WORK/home" \
            XDG_CONFIG_HOME="$RUNTIME_WORK/home/config" \
            UV_PYTHON_INSTALL_DIR="$UV_PYTHON_INSTALL_DIR" \
            UV_PYTHON_BIN_DIR="$UV_PYTHON_BIN_DIR" UV_CACHE_DIR="$UV_CACHE_DIR" \
            UV_PROJECT_ENVIRONMENT="$VENV_DIR" \
            HERMES_HOME="$RUNTIME_WORK/home" HERMES_DISABLE_LAZY_INSTALLS=1 \
            PYTHONDONTWRITEBYTECODE=1 ${RUNTIME_UV_ENV[@]+"${RUNTIME_UV_ENV[@]}"} "$UV" "$@"
    }

    # 先准备解释器并校验包，此阶段不移动、同步或删除旧 venv/软链。
    # 只借用位于 venv 外的基础解释器，避免移动后解释器路径失效。
    if _venv_python_ok "$VENV_DIR"; then
        candidate=$(readlink -e -- "$VENV_PY") || candidate=""
        case "$candidate" in
            "$VENV_DIR"/*|"$APP_DIR"/*|'') ;;
            *) RUNTIME_PYTHON="$candidate" ;;
        esac
    fi
    if [[ -z "$RUNTIME_PYTHON" ]]; then
        # 先看 uv 托管目录里是否已有可用的 3.14（上次安装留下的），有就不下载。
        if ! RUNTIME_PYTHON=$(_runtime_uv python find --no-config --managed-python "$PYTHON_REQUEST" 2>/dev/null); then
            # python-build-standalone 不在任何 PyPI 镜像上。npmmirror 的二进制镜像提供同一批
            # 发布文件，uv 仍按内置 SHA256 校验，被篡改的下载会被拒绝。
            # HERMES_PBS_MIRROR 为空表示直接用 GitHub。
            local pbs_mirror="${HERMES_PBS_MIRROR-https://registry.npmmirror.com/-/binary/python-build-standalone}"
            log_msg "[python] Downloading private Python $PYTHON_BUILD ($(uname -m)) via ${pbs_mirror:-github.com}"
            RUNTIME_UV_ENV=()
            [[ -z "$pbs_mirror" ]] || RUNTIME_UV_ENV=(UV_PYTHON_INSTALL_MIRROR="$pbs_mirror")
            if ! _runtime_uv python install --no-config --no-bin --no-registry "$PYTHON_REQUEST"; then
                RUNTIME_UV_ENV=()
                if [[ -n "$pbs_mirror" ]]; then
                    log_msg '[python] WARNING: mirror download failed; retrying from github.com'
                    _runtime_uv python install --no-config --no-bin --no-registry "$PYTHON_REQUEST" || {
                        log_msg '[python] ERROR: private Python installation failed; existing runtime retained'; exit 1; }
                else
                    log_msg '[python] ERROR: private Python installation failed; existing runtime retained'; exit 1
                fi
            fi
            RUNTIME_UV_ENV=()
            if ! RUNTIME_PYTHON=$(_runtime_uv python find --no-config --managed-python "$PYTHON_REQUEST"); then
                log_msg '[python] ERROR: uv could not locate private Python 3.14'; exit 1
            fi
        else
            log_msg '[python] Reusing uv-managed private Python 3.14 already present'
        fi
    fi
    RUNTIME_PYTHON=$(readlink -e -- "$RUNTIME_PYTHON") || exit 1
    case "$RUNTIME_PYTHON" in
        "$DATA_DIR/python/"*) ;;
        *) log_msg '[python] ERROR: base interpreter must live in the new runtime/python'; exit 1 ;;
    esac
    _runtime_no_links "$RUNTIME_PYTHON" && [[ -f "$RUNTIME_PYTHON" && -x "$RUNTIME_PYTHON" ]] || exit 1
    log_msg "[python] Interpreter: $RUNTIME_PYTHON"
    # 已落盘的同一份源码只校验一遍；没有时才解开包内归档并校验。
    log_msg '[core] Unpacking and verifying packaged source'
    if ! SOURCE=$(_hermes_runtime_python stage "$PAYLOAD" "$DATA_DIR" "$HERMES_COMMIT" "$HERMES_VERSION"); then
        log_msg '[core] ERROR: packaged source failed verification or staging; venv untouched'; exit 1
    fi
    if [[ ! -e "$SOURCE/install-stamp.json" && ! -L "$SOURCE/install-stamp.json" ]]; then
        _hermes_runtime_python stamp "$SOURCE" "$HERMES_COMMIT" "$HERMES_VERSION" || exit 1
    fi
    # 只有安装记录（回执）完全匹配、路径没有链接到外部、且隔离健康检查通过的旧环境，才能只读复用。
    local deps_installed=0
    if [[ -d "$VENV_DIR" && ! -L "$VENV_DIR" ]] &&
        _hermes_runtime_python reusable "$SOURCE" "$VENV_DIR" "$HERMES_COMMIT" "$HERMES_VERSION" "$RUNTIME_WORK/home"; then
        log_msg '[dependencies] Existing venv receipt and isolated health match; skipping dependency sync'
        if [[ "${FNOS_DEFER_PACKAGE_SELECTION:-0}" != 1 ]]; then
            _hermes_runtime_python publish "$DATA_DIR" "$SOURCE" || exit 1
        fi
        if [[ "${FNOS_RUNTIME_CALLBACK_TRANSACTION:-0}" == 1 ]]; then
            printf '%s
%s
' "$NEW_VENV_ATTEMPT" "$PREVIOUS_VENV" > "$RUNTIME_LOCK/transaction" || exit 1
        fi
        DONE=1
        log_msg "Runtime ready: $VENV_DIR (reused) running $SOURCE"
        exit 0
    fi
    # 无法识别的文件、检查不通过的旧环境、旧的符号链接都整体挪开留作本次回滚，不在旧环境上直接执行 uv sync；
    # 安装成功后由 collect 删除挪开的那份。
    if [[ -e "$VENV_DIR" || -L "$VENV_DIR" ]]; then
        PREVIOUS_VENV=$(mktemp -d "$DATA_DIR/.hermes-venv-previous-XXXXXXXX") || exit 1
        mv -T -- "$VENV_DIR" "$PREVIOUS_VENV/venv" || { log_msg '[venv] ERROR: cannot preserve old venv'; exit 1; }
        log_msg "[venv] Previous venv/link moved aside to $PREVIOUS_VENV/venv until this install succeeds; link targets and legacy .hermes-* paths untouched" || exit 1
    fi
    # 必须直接创建在固定路径，console script 的绝对 shebang 不可在之后搬迁。
    NEW_VENV_ATTEMPT=1
    [[ ! -e "$VENV_DIR" && ! -L "$VENV_DIR" ]] || { log_msg '[venv] ERROR: venv path is occupied'; exit 1; }
    log_msg "[venv] Creating CPython 3.14 venv: $VENV_DIR" || exit 1
    if ! _runtime_uv venv --no-config --python "$RUNTIME_PYTHON" "$VENV_DIR"; then
        log_msg '[venv] ERROR: venv creation failed'; exit 1
    fi
    if [[ "$deps_installed" != 1 ]]; then
        # `uv sync --frozen` 会直接从 uv.lock 里固定的 files.pythonhosted.org 绝对 URL 下载，
        # wheel 下载不走 UV_DEFAULT_INDEX。要用大陆镜像，先离线把 uv.lock 导出为带哈希的
        # requirements.txt，再用 `uv pip sync --require-hashes` 从镜像索引安装。
        # 哈希来自 uv.lock，镜像无法替换包内容。
        # HERMES_PYPI_INDEX= 设为空时跳过镜像，直接用 lock 里的 URL。
        local pypi_index="${HERMES_PYPI_INDEX-https://mirrors.aliyun.com/pypi/simple}"
        local exported="$RUNTIME_WORK/requirements.txt"
        if [[ -n "$pypi_index" ]]; then
            log_msg "[dependencies] Installing wheels from PyPI mirror $pypi_index (hash-pinned from uv.lock). No npm build."
            RUNTIME_UV_ENV=(UV_OFFLINE=1)
            if (cd -- "$SOURCE" && _runtime_uv export --no-config --quiet --frozen --no-default-groups --extra all \
                    --no-emit-project --project "$SOURCE" --format requirements.txt -o "$exported") &&
                grep -q -- '--hash=sha256:' "$exported"; then
                RUNTIME_UV_ENV=(UV_DEFAULT_INDEX="$pypi_index")
                if _runtime_uv pip sync --no-config --python "$VENV_PY" --require-hashes "$exported" &&
                    (cd -- "$SOURCE" && _runtime_uv pip install --no-config --python "$VENV_PY" --no-deps -e "$SOURCE"); then
                    deps_installed=1
                else
                    log_msg '[dependencies] WARNING: mirror sync failed; falling back to frozen sync from lock URLs'
                fi
            else
                log_msg '[dependencies] WARNING: uv export from uv.lock failed; falling back to frozen sync from lock URLs'
            fi
            RUNTIME_UV_ENV=()
        fi
    fi
    if [[ "$deps_installed" != 1 ]]; then
        log_msg '[dependencies] Frozen sync from uv.lock into runtime/venv; uncached dependencies may download (files.pythonhosted.org). No npm build.'
        # --frozen 按 uv.lock 固定内容安装，不重新解析。--locked 会重新验证 lock，
        # 并为我们从不安装的 direct-URL/git 条目访问 GitHub。
        if ! (cd -- "$SOURCE" && _runtime_uv sync --project "$SOURCE" --frozen \
            --python "$VENV_PY" --no-default-groups --extra all); then
            log_msg '[dependencies] ERROR: frozen dependency sync failed'; exit 1
        fi
    fi
    log_msg '[health] Checking isolated CLI/module health'
    if ! _hermes_runtime_python record "$SOURCE" "$VENV_DIR" "$RUNTIME_WORK/home" "$HERMES_COMMIT" "$HERMES_VERSION" reverify; then
        log_msg '[health] ERROR: runtime failed health/integrity check'; exit 1
    fi
    if [[ "${FNOS_DEFER_PACKAGE_SELECTION:-0}" != 1 ]]; then
        _hermes_runtime_python publish "$DATA_DIR" "$SOURCE" || exit 1
    fi
    if [[ "${FNOS_RUNTIME_CALLBACK_TRANSACTION:-0}" == 1 ]]; then
        printf '%s
%s
' "$NEW_VENV_ATTEMPT" "$PREVIOUS_VENV" > "$RUNTIME_LOCK/transaction" || exit 1
    fi
    DONE=1
    log_msg "Runtime ready: $VENV_DIR (in place) running $SOURCE"
)

# 仅在运行时健康检查成功后调用。fnOS chown 可能重设 mode，不能用递归 chmod
# 猜测权限；配置/密钥的 0600、自定义目录权限和 runtime 的执行位均须原样保留。
repair_data_ownership() {
    local physical_var
    physical_var=$(cd -P -- "$TRIM_PKGVAR" && pwd -P) || return 1
    [[ "$DATA_DIR" == "$physical_var/runtime" && "$VENV_DIR" == "$DATA_DIR/venv" ]] || return 1
    "${VENV_DIR}/bin/python3" -I -S - "$physical_var" "$TRIM_USERNAME" <<'PY'
import collections
import grp
import os
import pwd
import stat
import sys

DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
PATH_FLAGS = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC


def identity(info):
    return info.st_dev, info.st_ino


def open_home(path):
    # 调用方传物理 var 根；逐层 no-follow 打开，不接受 runtime 软链。
    physical = os.path.realpath(path, strict=True)
    # Ancestors require search permission, not permission to list their contents.
    fd = os.open('/', PATH_FLAGS)
    try:
        for part in physical.split('/'):
            if part:
                child = os.open(part, PATH_FLAGS, dir_fd=fd)
                os.close(fd)
                fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def repair(root, uid, gid):
    links = collections.Counter()
    device = os.fstat(root).st_dev
    changed = 0

    def fix(fd, label):
        nonlocal changed
        before = os.fstat(fd)
        # uv 的同归属硬链接（包括缓存）不需要任何写操作。
        if (before.st_uid, before.st_gid) == (uid, gid):
            return
        if stat.S_ISREG(before.st_mode) and links[identity(before)] != before.st_nlink:
            raise RuntimeError(f'hardlink outside DATA_DIR or changed during scan: {label!r}')
        mode = stat.S_IMODE(before.st_mode)
        try:
            os.fchown(fd, uid, gid)
        finally:
            # 即使 chown 部分生效后报错，也尝试恢复原 mode，再将错误传给 callback。
            if stat.S_IMODE(os.fstat(fd).st_mode) != mode:
                os.fchmod(fd, mode)
        after = os.fstat(fd)
        if (after.st_uid, after.st_gid, stat.S_IMODE(after.st_mode)) != (uid, gid, mode):
            raise RuntimeError(f'ownership/mode verification failed: {label!r}')
        changed += 1

    def walk(fd, label, apply):
        with os.scandir(fd) as entries:
            for entry in entries:
                info = entry.stat(follow_symlinks=False)
                # 链接本身及 socket/FIFO/device 不作权限清理，更不打开其目标。
                if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                    continue
                child_label = label + '/' + entry.name
                if info.st_dev != device:
                    raise RuntimeError(f'mount outside DATA_DIR filesystem: {child_label!r}')
                directory = stat.S_ISDIR(info.st_mode)
                if not directory:
                    if not apply:
                        links[identity(info)] += 1
                        continue
                    if (info.st_uid, info.st_gid) == (uid, gid):
                        continue
                child = os.open(entry.name, DIR_FLAGS if directory else FILE_FLAGS, dir_fd=fd)
                try:
                    opened = os.fstat(child)
                    if (identity(opened), opened.st_mode) != (identity(info), info.st_mode):
                        raise RuntimeError(f'entry changed while opening: {child_label!r}')
                    if directory:
                        walk(child, child_label, apply)
                    elif apply:
                        fix(child, child_label)
                finally:
                    os.close(child)
        # 后序处理目录：不让 chown 对父目录 mode 的重设干扰子项遍历。
        if apply:
            fix(fd, label)

    # 先只读统计，允许 DATA 内 uv 硬链接一起修复，绝不连带修改 DATA 外 inode。
    walk(root, 'runtime', False)
    walk(root, 'runtime', True)
    print(f'[permissions] DATA ownership repaired; original modes preserved ({changed} inodes)')


# Ownership repair entry point.
try:
    home, username = sys.argv[1:]
    uid, gid = pwd.getpwnam(username).pw_uid, grp.getgrnam(username).gr_gid
    home_fd = open_home(home)
    try:
        root_fd = os.open('runtime', DIR_FLAGS, dir_fd=home_fd)
        try:
            repair(root_fd, uid, gid)
        finally:
            os.close(root_fd)
    finally:
        os.close(home_fd)
except Exception as error:
    print(f'[permissions] DATA ownership repair failed: {error}', file=sys.stderr)
    sys.exit(1)
PY
}

# Node 是必需的运行时，不是可选增强。旧的可执行文件不能仅因存在就被信任，
# 也不使用 PATH 里无关的 node。
_node_usable() {
    local root="$1" version major
    [[ -x "$root/bin/node" && -f "$root/lib/node_modules/npm/bin/npm-cli.js" ]] || return 1
    version=$("$root/bin/node" --version 2>/dev/null) || return 1
    [[ "$version" =~ ^v([0-9]{1,3})\.[0-9]+\.[0-9]+$ ]] || return 1
    major="${BASH_REMATCH[1]}"
    (( 10#$major >= 26 )) || return 1
    "$root/bin/node" "$root/lib/node_modules/npm/bin/npm-cli.js" --version >/dev/null 2>&1
}

# 只从 fnOS 的稳定 target 发现 Node 应用，不依赖版本目录或存储卷路径。
FNOS_NODE_APPS=/var/apps

# 输出“版本<TAB>目录”的 NUL 分隔列表，按版本降序、同版本按路径排序。日志走 stderr。
_fnos_node_candidates() {
    local cand app version
    for cand in "$FNOS_NODE_APPS"/nodejs*/target; do
        [[ -d "$cand" ]] || continue
        app="${cand%/target}"
        [[ "${app##*/}" =~ ^nodejs(_v[0-9]+)?$ ]] || continue
        if _node_usable "$cand" && version=$("$cand/bin/node" --version 2>/dev/null); then
            printf '%s\t%s\0' "$version" "$cand"
        else
            log_msg "[node] Runtime missing, unusable, incomplete, or older than 26: $cand" >&2
        fi
    done | LC_ALL=C sort -z -t $'\t' -k1,1Vr -k2
}

ensure_node() (
    set -e
    local physical_var
    physical_var=$(cd -P -- "$TRIM_PKGVAR" && pwd -P) || exit 1
    [[ "$DATA_DIR" == "$TRIM_PKGVAR/runtime" || "$DATA_DIR" == "$physical_var/runtime" ]] || exit 1
    DATA_DIR="$physical_var/runtime"
    _runtime_no_links "$DATA_DIR" && [[ ! -e "$DATA_DIR" || -d "$DATA_DIR" ]] || exit 1
    local NODE_ROOT="$DATA_DIR/node" WORK="" BACKUP="" cand NODE_SRC="" CURRENT="" BEST=""
    local -a CANDIDATES=()
    _hermes_private_libraries || exit 1
    if _runtime_no_links "$NODE_ROOT/bin/node" && _runtime_no_links "$NODE_ROOT/lib/node_modules/npm/bin/npm-cli.js" && _node_usable "$NODE_ROOT"; then
        CURRENT=$("$NODE_ROOT/bin/node" --version 2>/dev/null) || CURRENT=""
    fi
    # fnOS 升级 Node 应用后跟随它重新复制；fnOS 侧没有可用的 Node 时继续用已有副本。
    mapfile -d '' -t CANDIDATES < <(_fnos_node_candidates)
    BEST="${CANDIDATES[0]%%$'\t'*}"
    if [[ -n "$CURRENT" ]]; then
        if [[ -z "$BEST" || "$BEST" == "$CURRENT" ]]; then
            log_msg "[node] Verified persistent runtime: $CURRENT"
            exit 0
        fi
        log_msg "[node] fnOS Node changed to $BEST (persistent copy $CURRENT), refreshing"
    fi
    case "$(uname -m)" in
        x86_64|aarch64|arm64) ;;
        *) log_msg '[node] ERROR: unsupported architecture'; exit 1 ;;
    esac
    mkdir -p -- "$DATA_DIR" || exit 1
    local NODE_LOCK="$DATA_DIR/.hermes-node-install.lock"
    if ! mkdir -- "$NODE_LOCK"; then
        if [[ -n "$CURRENT" ]]; then
            log_msg "[node] Another node install is active (or left a lock); keeping persistent runtime $CURRENT"
            exit 0
        fi
        log_msg '[node] ERROR: another node install is active (or left a lock)'
        exit 1
    fi
    _node_cleanup() {
        local status=$?
        trap - EXIT
        [[ -z "$WORK" ]] || rm -rf -- "$WORK"
        rmdir -- "$NODE_LOCK" || true
        exit "$status"
    }
    trap _node_cleanup EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    WORK=$(mktemp -d "$DATA_DIR/.hermes-node-XXXXXXXX") || exit 1
    # 只复制，不改动其他应用或全局运行时。
    for cand in "${CANDIDATES[@]}"; do
        cand="${cand#*$'\t'}"
        log_msg "[node] Copying verified fnOS Node/npm from $cand"
        mkdir -- "$WORK/node" || exit 1
        if cp -a -- "$cand/." "$WORK/node/" &&
            _runtime_no_links "$WORK/node/bin/node" && _runtime_no_links "$WORK/node/lib/node_modules/npm/bin/npm-cli.js" && _node_usable "$WORK/node"; then
            NODE_SRC="$cand"
            break
        fi
        log_msg "[node] Copy or copied runtime validation failed: $cand"
        rm -rf -- "$WORK/node"
    done
    if [[ -z "$NODE_SRC" ]]; then
        if [[ -n "$CURRENT" ]]; then
            log_msg "[node] Refresh failed; keeping persistent runtime $CURRENT"
            exit 0
        fi
        log_msg '[node] ERROR: 未找到可用的 fnOS Node.js 26 或更新版本，请在应用中心安装或修复；未下载 Node，原运行时保留'
        exit 1
    fi
    # 绝不合并进旧目录。旧目录树或符号链接整体挪开，发布失败时回滚；安装成功后由 collect 删除。
    if [[ -e "$NODE_ROOT" || -L "$NODE_ROOT" ]]; then
        BACKUP=$(mktemp -d "$DATA_DIR/.node-previous-XXXXXXXX") || exit 1
        mv -- "$NODE_ROOT" "$BACKUP/node" || exit 1
    fi
    if ! mv -- "$WORK/node" "$NODE_ROOT"; then
        if [[ -n "$BACKUP" ]]; then
            mv -- "$BACKUP/node" "$NODE_ROOT" || log_msg "[node] ERROR: restore manually from $BACKUP/node"
        fi
        exit 1
    fi
    log_msg "[node] Required runtime ready: $NODE_SRC; previous runtime moved aside to ${BACKUP:-none}"
)


package_kernel_action() (
    local physical_var
    physical_var=$(cd -P -- "$TRIM_PKGVAR" && pwd -P) || exit 1
    _hermes_private_libraries || exit 1
    "$physical_var/runtime/node/bin/node" --input-type=module - "$APP_DIR" "$physical_var" "$HERMES_VERSION" <<'JS'
import { pathToFileURL } from 'node:url';
const [appDir, varDir, version] = process.argv.slice(2);
const { createKernelRuntime, packageInstallDecision } = await import(pathToFileURL(appDir + '/server/kernel-runtime.js'));
const runtime = createKernelRuntime({ appDir, varDir, dataDir: varDir + '/hermes', runtimeDir: varDir + '/runtime' });
const decision = packageInstallDecision(runtime, version);
console.error('[core] ' + decision.reason);
console.log(decision.action);
JS
)

publish_package_selection() (
    [[ "$FNOS_PACKAGE_MODE" == full && "${FNOS_KEEP_KERNEL:-0}" != 1 ]] || exit 0
    local physical_var
    physical_var=$(cd -P -- "$TRIM_PKGVAR" && pwd -P) || exit 1
    env -i PATH=/usr/bin:/bin "$VENV_DIR/bin/python3" -I -B -S         "$APP_DIR/config/bootstrap/package-kernel.py" publish "$physical_var/runtime"         "$physical_var/runtime/packaged-kernels/$HERMES_COMMIT/src"
)

# 安装或升级成功后删掉不再使用的旧源码、旧环境；只动 runtime，清理不成不影响安装结果。
collect_unused_runtime() (
    local physical_var python
    physical_var=$(cd -P -- "$TRIM_PKGVAR" && pwd -P) || exit 0
    python="$physical_var/runtime/venv/bin/python3"
    if [[ ! -x "$python" ]]; then
        log_msg '[清理] 运行环境里没有可用的 Python，这次不清理旧文件。'
        exit 0
    fi
    env -i PATH=/usr/bin:/bin "$python" -I -B -S "$APP_DIR/config/bootstrap/package-kernel.py" collect "$physical_var/runtime" ||
        log_msg '[清理] 旧源码和旧环境没有清理完，下次启动时再试。'
    exit 0
)

# Transfer rollback ownership to the callback until prompts/permissions/final selection succeed.
finish_deferred_runtime() (
    [[ "${FNOS_RUNTIME_TRANSACTION_OWNED:-0}" == 1 ]] || exit 0
    local rc="$1" physical_var lock attempt previous failed
    physical_var=$(cd -P -- "$TRIM_PKGVAR" && pwd -P) || exit 1
    DATA_DIR="$physical_var/runtime"
    VENV_DIR="$DATA_DIR/venv"
    lock="$DATA_DIR/.hermes-runtime-install.lock"
    _runtime_no_links "$lock/transaction" && [[ -f "$lock/transaction" ]] || exit 1
    { IFS= read -r attempt; IFS= read -r previous; } < "$lock/transaction" || exit 1
    [[ "$attempt" == 0 || "$attempt" == 1 ]] || exit 1
    if [[ -n "$previous" ]]; then
        [[ "$previous" == "$DATA_DIR"/.hermes-venv-previous-* ]] || exit 1
        _runtime_no_links "$previous" && [[ -d "$previous" ]] || exit 1
    fi
    if [[ "$rc" != 0 && -f "$lock/selection.json" ]]; then
        if ! env -i PATH=/usr/bin:/bin "$VENV_DIR/bin/python3" -I -B -S \
            "$APP_DIR/config/bootstrap/package-kernel.py" rollback-selection "$DATA_DIR"; then
            log_msg "[venv] ERROR: kernel selection rollback failed; both runtimes and recovery journal retained at $lock"
            exit 1
        fi
    fi
    if [[ "$rc" != 0 && "$attempt" == 1 ]]; then
        if [[ -e "$VENV_DIR" || -L "$VENV_DIR" ]]; then
            failed=$(mktemp -d "$DATA_DIR/.hermes-venv-failed-XXXXXXXX") || exit 1
            mv -T -- "$VENV_DIR" "$failed/venv" || exit 1
            log_msg "[venv] Callback failed; new runtime moved aside to $failed/venv"
        fi
        if [[ -n "$previous" ]]; then
            mv -T -- "$previous/venv" "$VENV_DIR" || exit 1
            rmdir -- "$previous" || true
            log_msg '[venv] Callback rollback restored the previous venv unchanged'
        fi
    fi
    if [[ -f "$lock/selection.json" ]]; then unlink -- "$lock/selection.json" || exit 1; fi
    unlink -- "$lock/transaction" || exit 1
    rmdir -- "$lock" || exit 1
)
