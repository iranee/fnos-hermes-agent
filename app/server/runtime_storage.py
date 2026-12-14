"""Path boundary check used by the rebuild helper (stdlib only)."""
from pathlib import Path


def plain(path, missing=False):
    path = Path(path)
    for item in (path, *path.parents):
        if item.is_symlink():
            raise RuntimeError(f'运行时路径包含链接：{item}')
    if not missing and not path.is_dir():
        raise RuntimeError(f'目录不存在：{path}')
    return path
