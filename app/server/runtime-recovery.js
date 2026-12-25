import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { plainPath, physicalPath, within } from "./shared-storage.js";

const fail = message => Object.assign(new Error(message), { status: 409 });
const info = file => fs.lstatSync(file, { throwIfNoEntry: false });
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const hash = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const token = () => randomBytes(8).toString("hex");
const TAG = /^v\d+\.\d+\.\d+$/;
function identity(root) {
  for (const name of ["hermes_cli/main.py", "pyproject.toml", "uv.lock"]) {
    const file = path.join(root, name);
    plainPath(root, path.dirname(file));
    if (!info(file)?.isFile()) throw fail(`源码缺失或包含链接：${file}`);
  }
  const stamp = info(path.join(root, "install-stamp.json"))?.isFile() ? json(path.join(root, "install-stamp.json")) : {};
  const receipt = info(path.join(root, ".fnos-runtime.json"))?.isFile() ? json(path.join(root, ".fnos-runtime.json")) : {};
  const commit = stamp.commit || receipt.commit;
  if (info(path.join(root, ".git"))) {
    plainPath(root, path.join(root, ".git"));
    const head = git(root, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
    if (head !== commit) throw fail("Git HEAD 与源码版本记录不一致，拒绝套用其他版本");
  }
  const version = stamp.displayVersion || stamp.baseVersion || receipt.tag;
  if (!/^[a-f0-9]{40}$/.test(commit || "") || typeof version !== "string" || !version) throw fail("源码缺少版本信息，拒绝使用应用包版本替代或偷偷升级");
  return { commit, version: version.startsWith("v") ? version : `v${version}`, lock: hash(path.join(root, "uv.lock")), project: hash(path.join(root, "pyproject.toml")) };
}
function git(root, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" };
  for (const key of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_COUNT|CONFIG_KEY_|CONFIG_VALUE_)/.test(key)) delete env[key];
  const result = spawnSync("git", ["--no-optional-locks", "-C", root, ...args], { env, encoding: "utf8", timeout: 30000, maxBuffer: 32 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw fail(`无法核验原 Git 源码：${result.error?.message || result.stderr}`);
  return result.stdout;
}
function atomicJson(file, value) {
  if (info(file) && !info(file).isFile()) throw fail(`记录文件包含链接：${file}`);
  const temp = `${file}.${token()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  fs.renameSync(temp, file); // Failure leaves the temporary file; never delete failure evidence.
}
const recorded = (file, value) => { try { return info(file)?.isFile() && JSON.stringify(json(file)) === JSON.stringify(value); } catch { return false; } };
// The registration of a packaged source, taken from its own receipt.
function packageChoice(root, commit) {
  const receipt = path.join(root, ".fnos-runtime.json");
  if (!info(receipt)?.isFile()) return null;
  const meta = json(receipt);
  if (meta?.commit !== commit || !TAG.test(meta.tag || "")) return null;
  return { schema: 1, owner: "fnos-packaged-kernel-v1", commit, tag: meta.tag, receipt_sha256: hash(receipt) };
}

// Read the selected checkout's native PM acceptance, never launch Hermes (which can
// autoheal). Keep the API/launcher checks aligned with kernel-bootstrap's PROBE.
const SOURCE_PROBE = String.raw`import json, os, shlex, sys
from pathlib import Path
root, runtime = (Path(value).resolve(strict=True) for value in sys.argv[1:3])
sys.path.insert(0, str(root))
from pm import paths
from pm.install import _installed_location, _lockfile, venv_is_current
from pm.registry import get_package
from pm.store import current_target
from pm.environments import project_python, selected_venv
from hermes_cli._launchers import resolve_store_python, _launcher_script

def require(value, message):
    if not value:
        raise RuntimeError(message)

def private(value):
    resolved = Path(value).resolve(strict=True)
    require(resolved != runtime and resolved.is_relative_to(runtime), 'PM dependency escaped RUNTIME')
    return resolved

require(paths.repo_root().resolve() == root, 'PM source root mismatch')
private(paths.store_root())
require(private(paths.facts_path()).is_file(), 'PM facts missing')
lock, target = _lockfile(), current_target()
required = {'python', 'uv', 'node', 'npm'}
for name in lock.names():
    package = get_package(name)
    if not package.optional and not package.internal and package.missing_reason(target) is None:
        required.add(name)
for name in sorted(required):
    location = _installed_location(get_package(name), lock, target, verify=True, heal=False)
    require(location is not None, 'PM package missing, corrupt or stale: ' + name)
    facts, store = location
    private(store.root)
    private(store.entry(facts.get(name)['entry']))
require(venv_is_current(project_root=root), 'PM venv receipt does not match source inputs')
venv = private(selected_venv(root))
require((venv / 'pyvenv.cfg').is_file(), 'PM selected venv missing')
python = private(project_python(root))
require(python.is_file() and os.access(python, os.X_OK), 'PM selected Python missing')
python = resolve_store_python(root)
require(python is not None, 'PM launcher Python missing')
require(private(python).is_file() and os.access(python, os.X_OK), 'PM launcher Python invalid')
launcher = root / '.hermes/bin/hermes'
expected = '#!/bin/sh\nexec ' + shlex.join([str(python), '-I', '-c', _launcher_script('hermes', root, None)]) + ' "$@"\n'
require(not launcher.is_symlink() and launcher.is_file() and launcher.read_bytes() == expected.encode('utf-8'),
        'Source launcher does not match current source path and revision')
require(os.access(launcher, os.X_OK), 'Source launcher not executable')
print(json.dumps({'schema': 1, 'root': str(root)}))
`;

/** Explicit maintenance operation. Caller owns locking and paused services. */
export function createRuntimeRecovery({ appDir, dataDir, runtimeDir = dataDir, varDir, runtime, run }) {
  if (typeof run !== "function") throw new TypeError("运行时重建需要 argv run 接口");
  const runtimeRoot = runtimeDir, hermesDir = dataDir;
  const receiptFile = path.join(runtimeRoot, ".runtime-recovery.json");
  const hasCode = root => Boolean(fs.statSync(path.join(root, "hermes_cli", "main.py"), { throwIfNoEntry: false })?.isFile());
  function locate(selected = runtime.resolve({ sourceOnly: true })) {
    const root = selected?.root;
    if (!root || !hasCode(root)) throw fail("本机没有 Hermes 源码，请到“更新”页构建更新环境");
    const allowed = [path.join(appDir, "hermes-src")];
    const relative = path.relative(runtimeRoot, root).split(path.sep).join("/");
    if (!allowed.includes(root) && !/^(\.hermes-src\/[a-f0-9]{32}|packaged-kernels\/[a-f0-9]{40})\/src$/.test(relative)) throw fail(`不认识的源码目录，不会用它重建：${root}`);
    // The application directory is reached through a platform link; only the source itself is checked there.
    return plainPath(within(runtimeRoot, root) ? runtimeRoot : root, root);
  }
  function installedReady(sourcePath, expected) {
    // package-kernel.py writes this only after isolated import/CLI acceptance.
    const venv = path.join(runtimeRoot, "venv"), launcher = path.join(venv, "bin", "hermes");
    plainPath(runtimeRoot, path.dirname(launcher));
    for (const file of [path.join(venv, "pyvenv.cfg"), launcher,
      path.join(sourcePath, ".fnos-runtime.json")]) if (!info(file)?.isFile()) return false;
    for (const name of ["python", "python3"]) {
      const stat = fs.statSync(path.join(venv, "bin", name), { throwIfNoEntry: false });
      if (!stat?.isFile() || !(stat.mode & 0o111)) return false;
    }
    const installed = path.join(venv, ".fnos-runtime.json");
    if (info(installed) && !info(installed).isFile()) return false;
    const receipt = info(installed) ? json(installed) : null;
    if (!receipt && !receiptReady(sourcePath, expected)) return false;
    const packaged = json(path.join(sourcePath, ".fnos-runtime.json"));
    const modules = ["hermes_cli.main", "hermes_cli.gateway_client", "gateway.webapp_listener",
      "hermes_cli.dashboard_auth", "tools.registry", "tools.file_tools", "tools.terminal_tool"];
    if (receipt && (receipt.schema !== 1 || receipt.owner !== "fnos-hermes-install-runtime-v1" ||
        receipt.source !== sourcePath || receipt.commit !== expected.commit || receipt.tag !== expected.version ||
        receipt.package_receipt_sha256 !== hash(path.join(sourcePath, ".fnos-runtime.json")) ||
        receipt.lock_sha256 !== expected.lock || packaged.schema !== 1 ||
        packaged.owner !== "fnos-hermes-prepare-runtime-v1" || packaged.commit !== expected.commit || packaged.tag !== expected.version ||
        packaged.runtime?.lock_sha256 !== expected.lock || packaged.runtime?.pyproject_sha256 !== expected.project ||
        !/^3\.14\.[0-9]+$/.test(receipt.python || "") || receipt.platform !== process.platform ||
        JSON.stringify(receipt.extras) !== JSON.stringify(["all"]) || JSON.stringify(receipt.modules) !== JSON.stringify(modules))) return false;
    // A copied/stale receipt is not acceptance of the current interpreter or editable installation.
    // Resolve only top-level specs; do not import Hermes, read business config, or rebuild anything.
    const probe = `import importlib.util, json, platform, sys
from pathlib import Path
source, venv = map(Path, sys.argv[1:3])
assert Path(sys.prefix).resolve() == venv.resolve(), 'venv prefix mismatch'
for name in json.loads(sys.argv[3]):
    spec = importlib.util.find_spec(name.split('.')[0])
    assert spec and spec.origin and Path(spec.origin).resolve().is_relative_to(source.resolve()), name
print(json.dumps({'python': platform.python_version(), 'platform': sys.platform, 'machine': platform.machine()}))
`;
    const environment = runtime.environment({ kind: "package", id: "package", root: sourcePath, launcher });
    const env = Object.fromEntries(["PATH", "LD_LIBRARY_PATH", "SYSTEMROOT", "WINDIR"].filter(k => environment[k] !== undefined).map(k => [k, environment[k]]));
    Object.assign(env, { HOME: path.join(venv, ".acceptance-home-absent"), PYTHONDONTWRITEBYTECODE: "1" });
    const checked = spawnSync(path.join(venv, "bin", "python"), ["-I", "-B", "-c", probe, sourcePath, venv, JSON.stringify(modules)],
      { cwd: venv, env, encoding: "utf8", timeout: 5000, maxBuffer: 65536 });
    if (checked.error || checked.status !== 0) return false;
    const actual = JSON.parse(checked.stdout);
    return receipt ? ["python", "platform", "machine"].every(key => typeof receipt[key] === "string" && receipt[key] === actual[key])
      : /^3\.14\.[0-9]+$/.test(actual.python || "") && actual.platform === process.platform &&
        actual.machine === ({ x64: "x86_64", arm64: "aarch64" }[process.arch]);
  }
  // The acceptance below takes several seconds and blocks this process, while the backup page
  // asks for status every two seconds during a job. A pass is reused for the same source at the
  // same commit and lock, since an update rewrites the source in place; restore and rebuild always ask again.
  let accepted = null;
  function sourceReady(selected, expected, fresh) {
    const launcher = path.join(selected.root, ".hermes", "bin", "hermes");
    if (selected.launcher !== launcher) return false;
    plainPath(selected.root, path.dirname(launcher));
    if (!info(launcher)?.isFile()) return false;
    const key = [selected.root, expected.commit, expected.lock, expected.project].join("\n");
    if (!fresh && accepted?.key === key && Date.now() - accepted.at < 600000) return true;
    accepted = null;
    const environment = runtime.environment(selected);
    // Preserve the real private home for PM path resolution, but no ambient Python,
    // UV or Hermes runtime overrides. -I/-B avoids user imports and bytecode writes.
    const keys = ["PATH", "LD_LIBRARY_PATH", "SYSTEMROOT", "WINDIR", "APP_DIR", "DATA_DIR", "RUNTIME_DIR", "VAR_DIR",
      "HOME", "USERPROFILE", "HERMES_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"];
    const env = Object.fromEntries(keys.filter(key => environment[key] !== undefined).map(key => [key, environment[key]]));
    env.PYTHONDONTWRITEBYTECODE = "1";
    // The package manager reads config.yaml through ruamel.yaml, which the system interpreter
    // does not have; the private interpreter left by a build or rebuild does.
    const python = process.platform === "win32" ? "python" : path.join(runtimeRoot, "venv", "bin", "python");
    if (path.isAbsolute(python)) plainPath(runtimeRoot, path.dirname(python));
    // PM verifies node by running it with a minimal environment. fnOS has no system libatomic,
    // so the probe goes through the same adapter as the build acceptance, which adds the private library.
    const checked = spawnSync(python, ["-I", "-B", path.join(appDir, "server", "pm-runtime.py"),
      "--source", selected.root, "--probe", SOURCE_PROBE, selected.root, runtimeRoot],
      { cwd: selected.root, env, encoding: "utf8", timeout: 120000, maxBuffer: 65536 });
    if (checked.error || checked.status !== 0) return false;
    const actual = JSON.parse(checked.stdout);
    if (actual.schema !== 1 || actual.root !== physicalPath(selected.root)) return false;
    accepted = { key, at: Date.now() };
    return true;
  }
  function receiptReady(sourcePath, expected) {
    if (!info(receiptFile)?.isFile()) return false;
    const receipt = json(receiptFile), launcher = receipt.launcher;
    return receipt.sourcePath === sourcePath && receipt.commit === expected.commit && receipt.version === expected.version &&
      receipt.lock === expected.lock && receipt.project === expected.project &&
      fs.statSync(path.join(runtimeRoot, "venv", "bin", "python3")).isFile() &&
      typeof launcher === "string" && (within(runtimeRoot, launcher) || within(sourcePath, launcher)) &&
      info(launcher)?.isFile() && hash(launcher) === receipt.launcherHash;
  }
  function status({ fresh = false } = {}) {
    let sourcePath = null, version = null;
    try {
      const selected = runtime.resolve({ sourceOnly: true });
      sourcePath = locate(selected);
      const expected = identity(sourcePath); version = expected.version;
      let runtimeReady = false;
      try {
        // A recovery receipt is neither required nor sufficient for a selected source.
        // Only its current native PM records can accept it after a normal update.
        runtimeReady = selected.kind === "source" ? sourceReady(selected, expected, fresh) : installedReady(sourcePath, expected);
      } catch { /* Missing, stale or failed acceptance must never enable backup/import. */ }
      return { sourceReady: true, runtimeReady: Boolean(runtimeReady), sourcePath, version,
        reason: runtimeReady ? "" : "运行环境缺失或和当前源码对不上，需要重建" };
    } catch (error) { return { sourceReady: false, runtimeReady: false, sourcePath, version, reason: error.message }; }
  }
  async function rebuild({ log = () => {}, signal } = {}) {
    signal?.throwIfAborted();
    accepted = null;
    const initial = runtime.captureSelection({ sourceOnly: true });
    const sourcePath = locate(initial.selected), before = identity(sourcePath);
    const isGit = Boolean(info(path.join(sourcePath, ".git"))?.isDirectory());
    const venv = path.join(runtimeRoot, "venv");
    const store = path.join(runtimeRoot, isGit ? ".hermes-src" : "packaged-kernels");
    const id = isGit ? path.basename(path.dirname(sourcePath)) : before.commit;
    let previousVenv = null, rebuilding = false, published = false;
    if (isGit && sourcePath !== path.join(store, id, "src")) throw fail("Git 源码需要位于 .hermes-src/<id>/src 布局中");
    const launchers = new Map();
    if (isGit) {
      const bin = path.join(sourcePath, ".hermes", "bin");
      plainPath(sourcePath, bin, { missing: true });
      if (info(bin)) for (const name of fs.readdirSync(bin)) {
        const file = path.join(bin, name);
        if (!info(file)?.isFile() || info(file).nlink !== 1) throw fail(`启动器不是独立普通文件：${file}`);
        launchers.set(name, { bytes: fs.readFileSync(file), mode: info(file).mode });
      }
    }
    try {
      for (const dir of [hermesDir, runtimeRoot, varDir]) {
        fs.mkdirSync(dir, { recursive: true });
        if (!info(dir).isDirectory()) throw fail(`不是实际目录：${dir}`);
      }
      const selected = { kind: isGit ? "source" : "package", id: isGit ? id : "package", root: sourcePath,
        launcher: isGit ? path.join(sourcePath, ".hermes/bin/hermes") : path.join(runtimeRoot, "venv/bin/hermes") };
      if (info(receiptFile) && !info(receiptFile).isFile()) throw fail("运行时验收记录包含链接");
      if (info(venv)) {
        previousVenv = path.join(runtimeRoot, `.recovery-previous-${token()}`);
        fs.renameSync(venv, previousVenv);
        log(`重建期间原私有环境暂存于 ${previousVenv}`);
      }
      rebuilding = true;
      const env = runtime.environment(selected);
      const result = await run(process.platform === "win32" ? "python" : "/usr/bin/python3",
        ["-I", "-B", path.join(appDir, "server", "runtime-rebuild.py"), sourcePath, isGit ? "source" : "package"],
        { cwd: runtimeRoot, env, signal, timeoutMs: 60 * 60 * 1000, onLine: log, maxBuffer: 8 * 1024 * 1024 });
      if (result?.code !== 0) throw fail(`运行时重建失败（退出码 ${result?.code}）`);
      signal?.throwIfAborted();
      if (JSON.stringify(identity(sourcePath)) !== JSON.stringify(before)) throw fail("重建过程中源码版本或 lock 改变，拒绝发布");
      if (isGit) runtime.prepareAdapter(selected);
      const check = runtime.command(["--home", hermesDir, "version"], { helper: "webapp-control", selected });
      const checked = await run(check.executable, check.args, { cwd: check.cwd, env: check.env, signal, timeoutMs: 120000, onLine: log });
      let version;
      try { version = JSON.parse(checked.stdout); } catch { throw fail("重建后的运行验收未返回有效版本"); }
      if (checked.code !== 0 || version.ok !== true || version.result?.commit !== before.commit ||
          physicalPath(version.result.root) !== physicalPath(sourcePath)) throw fail("重建后的运行版本与源码不一致");
      // Only the store layout is registered; a loose DATA copy is found by location, as before.
      let choice = null;
      if (isGit) choice = { schema: 1, id };
      else if (sourcePath === path.join(store, before.commit, "src") && (choice = packageChoice(sourcePath, before.commit))) {
        const descriptor = path.join(path.dirname(sourcePath), "kernel.json");
        if (!recorded(descriptor, choice)) atomicJson(descriptor, choice);
      }
      if (choice) runtime.publishRecovery(selected, { initial, choice });
      else runtime.assertSelection(initial);
      published = true;
      atomicJson(receiptFile, { sourcePath, ...before, launcher: selected.launcher, launcherHash: hash(selected.launcher) });
      if (previousVenv && runtimeRoot === path.join(varDir, "runtime") && runtimeRoot !== hermesDir) {
        try { await fs.promises.rm(previousVenv, { recursive: true, force: true }); log("新环境验收通过，已删除原私有环境"); }
        catch (error) { log(`原私有环境没有删掉，下次清理时再删：${error.message}`); }
      }
      return { sourcePath, version: before.version };
    } catch (error) {
      published ||= error.selectionPublished === true;
      if (launchers.size && rebuilding && !published) {
        try {
          const bin = path.join(sourcePath, ".hermes", "bin");
          plainPath(sourcePath, bin);
          for (const [name, saved] of launchers) {
            const temporary = path.join(bin, `.restore-${token()}`);
            fs.writeFileSync(temporary, saved.bytes, { flag: "wx", mode: saved.mode });
            fs.renameSync(temporary, path.join(bin, name));
          }
        } catch (restore) { error.message += `；原启动器恢复失败：${restore.message}`; }
      }
      if (rebuilding && !published) {
        try {
          if (info(venv)) {
            const failed = path.join(runtimeRoot, `.recovery-failed-${token()}`);
            fs.renameSync(venv, failed); log(`失败环境已挪到 ${failed}，下次清理时删除`);
          }
          if (previousVenv) fs.renameSync(previousVenv, venv);
        } catch (restore) { error.message += `；私有环境恢复失败：${restore.message}，原环境位于 ${previousVenv}`; }
      }
      throw error;
    }
  }
  return { status, rebuild };
}
