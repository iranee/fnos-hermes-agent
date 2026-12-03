"""Run official import while the coordinator owns service restart."""
import os
from pathlib import Path
import runpy
import sys

def main():
    argv = sys.argv[1:]
    if not (len(argv) == 3 and argv[0] == "import" and argv[2] == "--force"):
        raise ValueError("only official import --force is allowed")
    home = str(Path(os.environ["HERMES_HOME"]).resolve(strict=True))
    if str(Path(os.environ["HOME"]).resolve(strict=True)) != home:
        raise ValueError("HOME must equal HERMES_HOME for external archive mapping")
    import hermes_cli.backup as backup
    # The coordinator, not the importer, owns service restart after verification.
    if not callable(getattr(backup, "_revive_gateway_after_import", None)):
        raise ValueError("官方恢复的服务启动接口已变更，未执行导入")
    backup._revive_gateway_after_import = lambda *_args, **_kwargs: None
    # Ignore sticky active_profile: the coordinator validated the whole data root.
    sys.argv = ["hermes", "--profile", "default", *argv]
    runpy.run_module("hermes_cli.main", run_name="__main__", alter_sys=True)


if __name__ == "__main__":
    main()
