#!/bin/bash
# 只解析平台父根；hermes、runtime 本身不能用 realpath 隐藏软链。
data_layout_init() {
    TRIM_PKGVAR=$(cd -P -- "$TRIM_PKGVAR" && pwd -P) || return 1
    VAR_DIR="$TRIM_PKGVAR"
    USER_DATA_DIR="$VAR_DIR/hermes"
    RUNTIME_DIR="$VAR_DIR/runtime"
    export VAR_DIR USER_DATA_DIR RUNTIME_DIR
}

data_layout_prepare() {
    local dir
    for dir in "$USER_DATA_DIR" "$RUNTIME_DIR"; do
        [[ ! -L "$dir" && ( ! -e "$dir" || -d "$dir" ) ]] || {
            printf 'Unknown data layout object preserved: %s\n' "$dir" >&2
            return 1
        }
        mkdir -p -- "$dir" || return 1
    done
}

# 仅接受精确绝对链接；未知目录/文件/链接全部保留并报错，不替换。
data_layout_aliases() {
    local name target link
    [[ -d "$USER_DATA_DIR" && ! -L "$USER_DATA_DIR" && -d "$RUNTIME_DIR" && ! -L "$RUNTIME_DIR" ]] || return 1
    for name in tools installs; do
        target="$RUNTIME_DIR/$name" link="$USER_DATA_DIR/$name"
        [[ ! -L "$target" && ( ! -e "$target" || -d "$target" ) ]] || return 1
        if [[ -L "$link" ]]; then
            [[ "$(readlink -- "$link")" == "$target" ]] || return 1
        elif [[ -e "$link" ]]; then
            printf 'Unknown user alias object preserved: %s\n' "$link" >&2
            return 1
        fi
    done
    for name in tools installs; do
        target="$RUNTIME_DIR/$name" link="$USER_DATA_DIR/$name"
        mkdir -p -- "$target" || return 1
        [[ -L "$link" ]] || ln -s -- "$target" "$link" || return 1
    done
}
