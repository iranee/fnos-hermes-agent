"""Run the official CLI with local lifecycle/exclusion hooks, never restore data here."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import runpy
import sys

PINNED = {
    "backup.py": "0b4ef7e3597f61da2803f17ff73d40aec7220db199834802d37c908572e9fee3",
    "backup_restore.py": "5e9c5870417d3defcb2f67b21fe368ed685f70c38e32af0548eaecedcf003bac",
}


def configure(backup, policy, protected):
    # Prune during the official walk, not after it has recursively read runtime
    # trees. The file iterator and external-provider list also apply final paths.
    backup._EXCLUDED_DIRS = set(backup._EXCLUDED_DIRS) | set(policy.BLOCKED)
    root_excluded = backup._in_excluded_root_dir
    backup._in_excluded_root_dir = lambda rel: root_excluded(rel) or policy.excluded(rel.as_posix(), protected)
    original = backup._iter_backup_files
    def iterate(*args, **kwargs):
        for absolute, relative in original(*args, **kwargs):
            if not policy.excluded(relative.as_posix(), protected):
                yield absolute, relative
    backup._iter_backup_files = iterate
    external = backup._collect_external_entries
    def collect():
        entries, skipped = external()
        return [(p, n) for p, n in entries if not policy.excluded(n.removeprefix("_external/"), protected)], skipped
    backup._collect_external_entries = collect
    # Upstream calls this BEFORE returning an incomplete-import error. Only the
    # persistent Node coordinator may resume the original service snapshot.
    backup._revive_gateway_after_import = lambda *_args, **_kwargs: None


def main():
    argv = sys.argv[1:]
    if not (len(argv) == 5 and argv[0] == "backup" and argv[1] == "-o" and argv[3:] == ["--keep", "0"] or
            len(argv) == 3 and argv[0] == "import" and argv[2] == "--force"):
        raise ValueError("only official backup --keep 0 / import --force are allowed")
    home = str(Path(os.environ["HERMES_HOME"]).resolve(strict=True))
    if str(Path(os.environ["HOME"]).resolve(strict=True)) != home:
        raise ValueError("HOME must equal HERMES_HOME for external archive mapping")
    # Refuse changed official contracts BEFORE importing upstream modules. An
    # upgraded source requires a reviewed adapter, not a guessed mapping.
    package = importlib.util.find_spec("hermes_cli")
    root = Path(next(iter(package.submodule_search_locations)))
    for name, digest in PINNED.items():
        if hashlib.sha256((root / name).read_bytes()).hexdigest() != digest:
            raise ValueError("unsupported official backup contract; rebuild matching source first")
    spec = importlib.util.spec_from_file_location("fnos_backup_archive", Path(__file__).with_name("backup-archive.py"))
    policy = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(policy)
    import hermes_cli.backup as backup
    configure(backup, policy, json.loads(os.environ["FNOS_BACKUP_PROTECTED_PATHS"]))
    sys.argv = ["hermes", *argv]
    runpy.run_module("hermes_cli.main", run_name="__main__", alter_sys=True)


if __name__ == "__main__":
    main()
