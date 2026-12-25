import { lstatSync, statSync, readFileSync, realpathSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { cp } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { formatKernelVersion } from "./kernel-version.js";
import { LONG_KERNEL_PROCESS_OPTIONS } from "./kernel-process.js";

const ORIGIN = "https://github.com/NousResearch/hermes-agent.git";
// Never carried over from a local tree: another checkout's history, and per-machine dependency trees.
const LOCAL_SKIP = new Set([".git", "node_modules", "venv", ".venv", "__pycache__"]);
const SLOW_GIT = new Set(["fetch", "add", "reset", "clean"]);
// A dropped connection costs one batch, not the whole release (about 27,000 files, 110 MB).
const FETCH_BATCH = 1000, FETCH_ATTEMPTS = 5;
// A stalled connection fails after a minute and is retried, instead of sitting until the 15-minute limit.
const STALL = ["http.lowSpeedLimit=1000", "http.lowSpeedTime=60"];
const PARTIAL_KEYS = [["remote.origin.promisor", "false"], ["remote.origin.partialclonefilter", "blob:none"],
  ["extensions.partialclone", "origin"], ["gc.auto", "0"]];
const IDENTITY = { HERMES_VERSION: /^v\d+\.\d+\.\d+$/, HERMES_COMMIT: /^[a-f0-9]{40}$/, HERMES_TAG: /^[a-f0-9]{40}$/ };
const PINS = ["FNOS_PACKAGE_ROOT", "PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV", "HERMES_RUNTIME_DIR", "HERMES_INSTALL_ROOT",
  "HERMES_PYTHON", "HERMES_PYTHON_SRC_ROOT", "HERMES_NODE", "HERMES_TUI_DIR", "HERMES_WEBAPP_DIST",
  "HERMES_WEB_DIST", "HERMES_DISABLE_LAZY_INSTALLS", "FNOS_LAUNCH_TOKEN", "FNOS_LAUNCH_ROLE",
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES"];
const SOURCE_FILES = ["pm/cli.py", "pm/install.py", "pm/lock.json", "uv.lock", "pyproject.toml",
  "hermes_bootstrap.py", "hermes_cli/source_completion.py", "hermes_cli/_launchers.py",
  "hermes_cli/source_build.py", "scripts/build/freshness.mjs", "ui-tui/package.json",
  "apps/desktop/scripts/build-webapp.mjs"];
const PRODUCTS = [["tui", "ui-tui/dist", "entry.js"], ["webapp", "apps/desktop/dist-webapp", "index.html"]];
const PYTHON_HEALTH = String.raw`# fnos-bootstrap-python-health
import json, os, sqlite3, ssl, sys
if sys.version_info < (3, 11):
    raise RuntimeError("Bootstrap Python must be >= 3.11")
with sqlite3.connect(":memory:") as db:
    if db.execute("select json_valid('{}')").fetchone() != (1,):
        raise RuntimeError("Bootstrap SQLite JSON support is unavailable")
print(json.dumps({"python": os.path.realpath(sys.executable)}))
`;
// run intentionally has no stdin API. This stdlib bridge supplies a read-only prepare
// request to the FULL launcher using an argv list, never a shell or a config write.
const MODEL_PREPARE = String.raw`# fnos-bootstrap-model-prepare
import json, os, subprocess, sys
payload = {"action": "prepare", "providers": [{"id": "openai", "hermesId": "openai-api",
           "model": "fnos-bootstrap-validation", "custom": False, "envKey": "",
           "apiMode": "chat_completions"}], "providerId": "openai", "oldIds": [], "fallbackIds": None}
result = subprocess.run(sys.argv[1:], input=json.dumps(payload), text=True, encoding="utf-8",
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=dict(os.environ), timeout=90)
sys.stdout.write(result.stdout)
sys.stderr.write(result.stderr)
raise SystemExit(result.returncode)
`;
// Read-only probes run BEFORE any launcher can silently repair a missing PM environment.
// Use the checkout's own lock/stamp/receipt implementation; never manufacture receipts.
const PROBE = String.raw`# fnos-bootstrap-acceptance
import json, os, shlex, sys
from pathlib import Path
root = Path(sys.argv[1]).resolve(strict=True)
phase = sys.argv[2]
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

require(paths.repo_root().resolve() == root, "PM source root mismatch")
require(paths.facts_path().is_file(), "PM facts are missing")
lock = _lockfile()
target = current_target()
required = {"python", "uv", "node", "npm"}
for name in lock.names():
    package = get_package(name)
    if not package.optional and not package.internal and package.missing_reason(target) is None:
        required.add(name)
for name in sorted(required):
    require(_installed_location(get_package(name), lock, target, verify=True, heal=False) is not None,
            "PM package missing, corrupt or not matched to lock: " + name)
require(venv_is_current(project_root=root), "PM venv receipt does not match source inputs")
require((selected_venv(root) / "pyvenv.cfg").is_file(), "PM selected venv is missing")
require(project_python(root).is_file(), "PM selected Python is missing")
python = resolve_store_python(root)
require(python is not None and python.is_file(), "PM launcher Python is missing")
launcher = root / ".hermes/bin/hermes"
expected = '#!/bin/sh\nexec ' + shlex.join([str(python), '-I', '-c', _launcher_script('hermes', root, None)]) + ' "$@"\n'
require(not launcher.is_symlink() and launcher.read_bytes() == expected.encode("utf-8"),
        "Source launcher does not match this revision and permanent source path")
require(os.access(launcher, os.X_OK), "Source launcher is not executable")
if phase == "complete":
    from hermes_cli.source_build import source_product_current
    for product, relative in (("tui", "ui-tui/dist"), ("webapp", "apps/desktop/dist-webapp")):
        require(source_product_current(root, product, root / relative),
                "Frontend receipt missing, stale or mismatched: " + product)
print(json.dumps({"schema": 1, "phase": phase, "root": str(root), "python": str(python)}))
`;

function absolute(value, name) {
  if (typeof value !== "string" || !path.isAbsolute(value) || path.resolve(value) === path.parse(value).root) {
    throw new Error(`${name} must be an explicit absolute directory`);
  }
  return path.resolve(value);
}
function optional(file) {
  try { return lstatSync(file); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}
function directory(file) {
  if (!lstatSync(file).isDirectory()) throw new Error(`Not a real directory: ${file}`);
}
function regular(file, executable = false) {
  const info = lstatSync(file);
  if (!info.isFile() || !info.size || (executable && !(info.mode & 0o111))) {
    throw new Error(`Missing or invalid runtime file: ${file}`);
  }
}
function json(text, label) {
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected object");
    return value;
  } catch (error) { throw new Error(`Invalid ${label}: ${error.message}`, { cause: error }); }
}
function same(a, b) {
  return a && b && Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(key => a[key] === b[key]);
}

/** Requires an injected, argv-based run implementation. The caller owns serialization,
 * the maintenance window, proxy lifetime and publication. Failed generations stay until the next
 * successful update or the startup cleanup removes them (a local-source attempt that fails is emptied
 * and redone by download inside the same generation).
 * complete() runs official config/skills migrations: source fallback is NOT a data rollback.
 */
export function createKernelBootstrap({ appDir, dataDir, runtimeDir = dataDir, varDir, runtime, run, retryDelayMs = 3000 }) {
  appDir = absolute(appDir, "APP_DIR");
  dataDir = absolute(dataDir, "DATA_DIR");
  runtimeDir = absolute(runtimeDir, "RUNTIME_DIR");
  varDir = absolute(varDir, "VAR_DIR");
  if (typeof run !== "function") throw new TypeError("Kernel bootstrap requires an injected run function");
  for (const name of ["resolve", "generation", "environment", "command", "prepareAdapter"]) {
    if (typeof runtime?.[name] !== "function") throw new TypeError(`Kernel runtime requires ${name}()`);
  }
  const kernels = path.join(runtimeDir, ".hermes-src"), activeFile = path.join(kernels, "active.json");
  const bootstrapPython = path.join(runtimeDir, "venv", "bin", "python");

  const preparedSelections = new Map();
  function selection() {
    const selected = runtime.resolve(); // Invalid JSON and symlinks must propagate, never fall back.
    const info = optional(activeFile);
    if (info && !info.isFile()) throw new Error("Kernel selection is not a regular file");
    const packageFile = path.join(runtimeDir, "packaged-kernels", "active.json");
    const packageInfo = selected.kind === "package" && selected.root !== path.join(appDir, "hermes-src")
      ? optional(packageFile) : null;
    return { selected, snapshot: runtime.captureSelection?.(), identity: info ? `${info.ino}:${info.mtimeMs}:${readFileSync(activeFile, "utf8")}` : null,
      packageIdentity: packageInfo?.isFile() ? `${packageInfo.ino}:${packageInfo.mtimeMs}:${readFileSync(packageFile, "utf8")}` : null };
  }
  function guard(initial) {
    if (initial.snapshot) runtime.assertSelection(initial.snapshot);
    const current = selection();
    if (current.identity !== initial.identity || current.packageIdentity !== initial.packageIdentity || !same(current.selected, initial.selected)) {
      throw new Error("Active kernel selection changed during bootstrap/verification");
    }
  }
  function source(selected) {
    if (selected?.kind !== "source") throw new Error("Expected a source generation");
    const actual = runtime.generation(selected.id);
    const root = path.join(kernels, selected.id, "src");
    if (!same(actual, selected) || actual.root !== root || actual.launcher !== path.join(root, ".hermes", "bin", "hermes")) {
      throw new Error("Source selection does not exactly match its permanent generation");
    }
    return actual;
  }
  function environment(selected, supplied) {
    // Merge first, then let the runtime restore required paths (including private ELF libraries).
    const base = runtime.environment(selected, supplied);
    const result = { ...base };
    for (const key of PINS) delete result[key];
    result.PATH = (result.PATH || "").split(path.delimiter).filter(dir => dir &&
      dir !== path.join(runtimeDir, "venv", "bin") && !dir.startsWith(kernels + path.sep)).join(path.delimiter);
    for (const key of ["APP_DIR", "DATA_DIR", "RUNTIME_DIR", "VAR_DIR", "HOME", "USERPROFILE", "HERMES_HOME",
      "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) result[key] = base[key];
    Object.assign(result, { GIT_TERMINAL_PROMPT: "0", PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1",
      PYTHONIOENCODING: "utf-8", FNOS_KERNEL_ID: selected.id, FNOS_KERNEL_ROOT: selected.root });
    return result;
  }
  function job(initial, selected, { env, signal, prepareEnvironment, log = () => {} } = {}) {
    if (typeof log !== "function") throw new TypeError("log must be a function");
    const preparedEnv = environment(selected, env);
    const check = () => {
      signal?.throwIfAborted();
      guard(initial);
      for (const dir of [dataDir, runtimeDir, kernels, path.dirname(selected.root), selected.root]) directory(dir);
      for (const name of [".git", ".hermes"]) {
        const dir = path.join(selected.root, name);
        if (optional(dir)) directory(dir);
      }
    };
    // An internal operation supplies a diagnostic label, not a content filter. Its full stdout
    // still goes to the caller. PM/completion omit the label and stream their human progress.
    // runKernelProcess errors contain no output: retain at most 64 KiB / 200 recent lines
    // per command for failure replay, independently of the runner's 8 MiB parsing budget.
    async function exec(executable, args, timeoutMs = 120000, internal = "", executionOptions = {}) {
      check();
      const recent = [];
      let bytes = 0, omitted = false;
      const remember = (text, stream = "stdout") => {
        if (text.length > 8192) { text = text.slice(-8192); omitted = true; }
        const size = Buffer.byteLength(text);
        recent.push({ text, stream, size });
        bytes += size;
        while (bytes > 64 * 1024 || recent.length > 200) {
          bytes -= recent.shift().size;
          omitted = true;
        }
      };
      const childEnv = { ...preparedEnv, PWD: selected.root };
      let result;
      try {
        result = await run(executable, args, { cwd: selected.root,
          env: environment(selected, prepareEnvironment ? prepareEnvironment(childEnv) : childEnv), signal,
          timeoutMs, ...executionOptions, onLine: internal ? remember : log, maxBuffer: 8 * 1024 * 1024 });
        check();
        if (!result || result.code !== 0 || typeof result.stdout !== "string" || typeof result.stderr !== "string") {
          throw new Error(`Invalid/failed subprocess result: ${executable} (code ${result?.code})`);
        }
        return result.stdout;
      } catch (error) {
        if (internal) {
          // Also support injected runners returning a failed result without emitting lines.
          if (!recent.length && result) {
            for (const stream of ["stdout", "stderr"]) {
              if (typeof result[stream] !== "string") continue;
              if (result[stream].length > 32768) omitted = true;
              for (const line of result[stream].slice(-32768).split(/\r?\n/)) if (line) remember(line, stream);
            }
          }
          try {
            const code = error?.code ? `；错误码：${error.code}` : "";
            const exit = Number.isInteger(error?.exitCode) ? `；退出码：${error.exitCode}` : "";
            log(`${internal}失败（目录：${selected.root}）：${error?.message || error}${code}${exit}`, "stderr");
            if (omitted) log("诊断输出较多，仅保留最近 64 KB / 200 行以内的输出", "stderr");
            for (const { text, stream } of recent) log(text, stream);
          } catch { /* A failed logger must not replace timeout, cancellation or safety errors. */ }
        }
        throw error;
      }
    }
    const git = (args, { config = [], context } = {}) => {
      const operation = args[0];
      const timeoutMs = SLOW_GIT.has(operation) ? 15 * 60 * 1000 : 120000;
      const purpose = context || {
        init: "初始化独立源码仓库", config: `核对或设置源码仓库配置 ${args[2]?.startsWith("--") ? args[3] : args[2]}`,
        remote: "设置或核对官方源码地址", fetch: "联网获取官方版本信息和文件清单",
        "rev-parse": `核对源码版本与目录 ${args.at(-1)}`, "symbolic-ref": "设置源码发布分支",
        add: "核对本地可复用的源码文件", reset: "补齐并还原官方源码文件",
        clean: "移除官方版本清单以外的文件", "rev-list": "核对源码文件清单与完整性",
        checkout: "写入已下载的官方源码", status: "核对源码目录是否干净",
      }[operation];
      return exec("git", ["--no-optional-locks", "-C", selected.root,
        ...config.flatMap(item => ["-c", item]), ...args], timeoutMs, `${purpose}（Git ${operation}）`,
        operation === "fetch" ? LONG_KERNEL_PROCESS_OPTIONS : {});
    };
    return { check, exec, git, log };
  }
  function baseline(selected, log = () => {}) {
    // A wrapper upgrade may pin a newer core than the retained ordinary kernel.
    // Initialize from the selected persistent source identity, not the new wrapper.
    const packageReceipt = path.join(selected.root, ".fnos-runtime.json");
    const kept = path.join(path.dirname(selected.root), "bootstrap-version.env");
    let retained;
    // A kernel found without its package records is built from this package's own pin instead.
    if (selected.root !== path.join(appDir, "hermes-src") && optional(packageReceipt)?.isFile() && optional(kept)?.isFile()) {
      retained = json(readFileSync(packageReceipt, "utf8"), "persistent package receipt");
      if (retained.schema !== 1 || retained.owner !== "fnos-hermes-prepare-runtime-v1" ||
          !IDENTITY.HERMES_VERSION.test(retained.tag) || !IDENTITY.HERMES_COMMIT.test(retained.commit)) {
        throw new Error("Invalid persistent bootstrap source identity");
      }
    }
    const file = retained ? kept : path.join(appDir, "config", "bootstrap", "hermes-version.env");
    regular(file);
    if (!retained && runtime.missing?.(selected)) {
      log("本机没有可用的 Hermes 源码，本次按应用固定的版本重新构建，不代表恢复上一次升级后的版本");
    }
    const values = {};
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      const match = /^([A-Z_]+)=(.*)$/.exec(line);
      if (!match || !Object.hasOwn(IDENTITY, match[1]) || Object.hasOwn(values, match[1]) || !IDENTITY[match[1]].test(match[2])) {
        throw new Error("Invalid bootstrap version identity");
      }
      values[match[1]] = match[2];
    }
    if (Object.keys(values).length !== Object.keys(IDENTITY).length) throw new Error("Incomplete bootstrap version identity");
    if (retained && (values.HERMES_VERSION !== retained.tag || values.HERMES_COMMIT !== retained.commit)) {
      throw new Error("Bootstrap identity does not match the selected persistent receipt");
    }
    // 标签对象 ID 也要核对：同一提交上重打的标签会换对象 ID，提交 ID 不变。
    return { version: values.HERMES_VERSION, commit: values.HERMES_COMMIT, tag: values.HERMES_TAG };
  }
  function sourceFiles(root) {
    for (const relative of SOURCE_FILES) {
      let parent = root;
      for (const part of relative.split("/").slice(0, -1)) { parent = path.join(parent, part); directory(parent); }
      regular(path.join(root, relative));
    }
  }
  // fnOS re-applies owner/ACL mode bits on the data share; git must not read those as local edits,
  // otherwise `hermes update` autostashes thousands of mode-only changes and exits non-zero.
  async function ignoreFileMode(ctx) {
    await ctx.git(["config", "--local", "core.fileMode", "false"]);
  }
  async function health(ctx) {
    let info;
    try { info = statSync(bootstrapPython); } // A normal venv Python may itself be a symlink.
    catch (error) {
      error.message = "私有 Python 不可用，请先重建私有运行环境，再构建更新环境；" + error.message;
      throw error;
    }
    if (!info.isFile() || !(info.mode & 0o111)) throw new Error("Bootstrap Python is not executable；请先重建私有运行环境，再构建更新环境");
    const result = json(await ctx.exec(bootstrapPython, ["-I", "-B", "-c", PYTHON_HEALTH], 30000, "检查构建用 Python、SSL 与 SQLite"), "Python health response");
    if (result.python !== realpathSync(bootstrapPython)) throw new Error("Bootstrap Python identity mismatch");
  }
  async function identity(ctx, selected, expected) {
    directory(path.join(selected.root, ".git"));
    if ((await ctx.git(["rev-parse", "--is-inside-work-tree"])).trim() !== "true" ||
        realpathSync((await ctx.git(["rev-parse", "--show-toplevel"])).trim()) !== realpathSync(selected.root) ||
        realpathSync((await ctx.git(["rev-parse", "--absolute-git-dir"])).trim()) !== realpathSync(path.join(selected.root, ".git"))) {
      throw new Error("Git worktree does not belong to the permanent source directory");
    }
    const commit = (await ctx.git(["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    const tree = (await ctx.git(["rev-parse", "--verify", "HEAD^{tree}"])).trim();
    if (!/^[a-f0-9]{40}$/.test(commit) || !/^[a-f0-9]{40}$/.test(tree) || (expected && commit !== expected)) {
      throw new Error("Git revision/tree identity mismatch");
    }
    const branchName = (await ctx.git(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    // Release updates checkout --detach at the tag; the main channel checks out an untracked local main.
    const branch = branchName === "HEAD" ? null : branchName;
    if ((await ctx.git(["remote", "get-url", "origin"])).trim() !== ORIGIN ||
        !["release", "main", null].includes(branch) ||
        (await ctx.git(["config", "--local", "--get", "branch.release.remote"])).trim() !== "origin" ||
        (await ctx.git(["config", "--local", "--get", "branch.release.merge"])).trim() !== "refs/heads/release") {
      throw new Error("Source must track the official origin release branch");
    }
    if ((await ctx.git(["status", "--porcelain=v1", "--untracked-files=all"])).trim()) throw new Error("Git source worktree is not clean");
    sourceFiles(selected.root);
    return { commit, tree, branch };
  }
  async function probe(ctx, selected, phase) {
    const answer = json(await ctx.exec(bootstrapPython, ["-I", "-B", path.join(appDir, "server", "pm-runtime.py"),
      "--source", selected.root, "--probe", PROBE, selected.root, phase], 300000,
      phase === "pm" ? "核验隔离运行环境、依赖与启动器" : "核验运行环境与终端、网页构建产物"), "PM acceptance response");
    if (answer.schema !== 1 || answer.phase !== phase || answer.root !== realpathSync(selected.root) ||
        typeof answer.python !== "string" || !path.isAbsolute(answer.python)) throw new Error("PM acceptance identity mismatch");
  }
  function products(root) {
    function walk(dir) {
      directory(dir);
      for (const name of readdirSync(dir)) {
        const file = path.join(dir, name), info = lstatSync(file);
        if (info.isDirectory()) walk(file);
        else if (!info.isFile()) throw new Error(`Frontend must not contain links or special files: ${file}`);
      }
    }
    for (const [product, relative, entry] of PRODUCTS) {
      let dir = root;
      for (const part of relative.split("/")) { dir = path.join(dir, part); directory(dir); }
      if (optional(path.join(dir, ".hermes-stale"))) throw new Error(`Stale frontend: ${product}`);
      regular(path.join(dir, entry));
      regular(path.join(dir, "hermes-build.json"));
      walk(dir);
    }
  }
  function stamp(root, { commit, branch }) {
    const file = path.join(root, "install-stamp.json");
    regular(file);
    const value = json(readFileSync(file, "utf8"), "source completion stamp");
    if (value.schemaVersion !== 2 || value.commit !== commit || value.source !== "git" || value.dirty !== false ||
        value.updateMechanism !== "self" || value.branch !== branch || !value.builtAt || value.adoptedAt) {
      throw new Error("Source completion receipt does not match the Git revision");
    }
    const receipt = path.join(root, ".hermes-bootstrap-complete");
    if (optional(receipt)) {
      regular(receipt);
      const saved = json(readFileSync(receipt, "utf8").replace(/^\uFEFF/, ""), "bootstrap receipt");
      // A detached update keeps the previous pinnedBranch, which may be main after a channel switch.
      if (saved.schemaVersion !== 1 || saved.pinnedCommit !== commit || !["release", "main"].includes(saved.pinnedBranch) ||
          (branch !== null && saved.pinnedBranch !== branch) || !saved.completedAt) {
        throw new Error("Bootstrap receipt does not match the Git revision");
      }
    }
  }
  async function acceptance(ctx, selected) {
    ctx.log("正在整体验收：核对源码、运行环境、终端与网页构建产物，并通过完整启动器检查配置和网页功能");
    const before = await identity(ctx, selected);
    stamp(selected.root, before);
    products(selected.root);
    await probe(ctx, selected, "complete");
    ctx.check();
    await runtime.prepareAdapter(selected);
    ctx.check();
    // This is deliberately the full launcher, including bootstrap/recovery and selected deps.
    const commandFor = (args, helper) => {
      const command = runtime.command(args, { helper, selected });
      const expected = ["--run-module", "fnos_app_runtime", helper || "hermes", ...args];
      if (command.executable !== selected.launcher || command.cwd !== selected.root ||
          JSON.stringify(command.args) !== JSON.stringify(expected)) throw new Error("Runtime did not select the full source launcher");
      return command;
    };
    const invoke = (args, helper, purpose) => {
      const command = commandFor(args, helper);
      return ctx.exec(command.executable, command.args, 120000, purpose);
    };
    const version = json(await invoke(["--home", dataDir, "version"], "webapp-control", "核验启动器实际使用的内核版本"), "local version response");
    if (version.ok !== true || version.result?.root !== selected.root ||
        version.result?.commit !== before.commit || !formatKernelVersion(version.result)) {
      throw new Error("Local version identity does not match the selected Git revision");
    }
    const help = await invoke(["--help"], "model-config", "检查模型配置工具接口");
    if (!help.includes("--home")) throw new Error("Model-config helper did not expose its CLI");
    const model = commandFor(["--home", dataDir], "model-config");
    const modelResult = json(await ctx.exec(bootstrapPython, ["-I", "-B", "-c", MODEL_PREPARE,
      model.executable, ...model.args], 120000, "只读验收模型配置工具"), "model-config prepare response");
    if (modelResult.ok !== true || !Object.hasOwn(modelResult, "revision")) throw new Error("Model-config helper acceptance failed");
    const web = json(await invoke(["--home", dataDir, "check"], "webapp-control", "检查网页应用是否就绪"), "WebApp helper response");
    if (web.ok !== true || web.result?.ready !== true) throw new Error("WebApp helper acceptance failed");
    const after = await identity(ctx, selected, before.commit);
    if (after.tree !== before.tree || after.branch !== before.branch) throw new Error("Git tree/branch changed during acceptance");
    stamp(selected.root, before);
    products(selected.root);
    await probe(ctx, selected, "complete");
    const actual = source(selected);
    ctx.log("整体验收通过：源码和构建产物一致，隔离运行环境、启动器、配置工具与网页功能可用");
    return { ok: true, selected: actual };
  }
  function candidate(selected) {
    const actual = source(selected), current = selection();
    if (current.selected.kind !== "package" && !same(current.selected, actual)) throw new Error("A different source kernel is active");
    const initial = same(current.selected, actual) ? current : preparedSelections.get(actual.id) || current;
    guard(initial);
    if (initial.selected.kind !== "package" && !same(initial.selected, actual)) throw new Error("A different source kernel is active");
    return { actual, initial };
  }

  async function official(ctx, pinned) {
    for (const [ref, expected] of [[`refs/tags/${pinned.version}`, pinned.tag], ["FETCH_HEAD", pinned.tag],
      ["FETCH_HEAD^{commit}", pinned.commit], [`refs/tags/${pinned.version}^{commit}`, pinned.commit]]) {
      if ((await ctx.git(["rev-parse", "--verify", ref])).trim() !== expected) throw new Error(`Official Git identity mismatch: ${ref}`);
    }
    const tree = (await ctx.git(["rev-parse", "--verify", "FETCH_HEAD^{tree}"])).trim();
    if (!/^[a-f0-9]{40}$/.test(tree)) throw new Error("Invalid fetched Git tree");
    return tree;
  }
  // Only a real source tree qualifies; a site-packages install has no project files.
  function localSource(selected) {
    return optional(path.join(selected.root, "pyproject.toml"))?.isFile() &&
      optional(path.join(selected.root, "hermes_cli", "main.py"))?.isFile() ? selected.root : null;
  }
  // Builds the same shallow checkout as a full download, but takes file contents from the local tree:
  // the network supplies the commit and directory listing, plus only the files that differ or are absent.
  async function adopt(ctx, selected, from, pinned, signal) {
    ctx.log(`使用本地已有的 Hermes 源码：正在复制到独立构建目录（来源：${from}；不复用旧仓库历史和依赖环境）`);
    await cp(from, selected.root, { recursive: true, verbatimSymlinks: true,
      filter: item => { signal?.throwIfAborted(); return item === from || !LOCAL_SKIP.has(path.basename(item)); } });
    ctx.log("本地源码复制完成，正在初始化独立源码仓库");
    await ctx.git(["init", "--quiet", "."]);
    await ignoreFileMode(ctx);
    // A background repack must not race the checks below.
    await ctx.git(["config", "--local", "gc.auto", "0"]);
    await ctx.git(["remote", "add", "origin", ORIGIN]);
    ctx.log(`联网核对官方源码 ${pinned.version}：获取版本信息和文件清单，不重复下载一致的文件`);
    await ctx.git(["fetch", "--depth", "1", "--filter=blob:none", "--no-tags", "origin", `refs/tags/${pinned.version}:refs/tags/${pinned.version}`]);
    const tree = await official(ctx, pinned);
    ctx.log("官方版本和文件清单核对通过，正在比对本地可复用文件");
    await ctx.git(["symbolic-ref", "HEAD", "refs/heads/release"]);
    await ctx.git(["add", "--all", "."]);
    // Fetches the differing/absent files in one request, rewrites them and drops files the release does not track.
    ctx.log("正在联网补齐缺失或不一致的文件，并还原为官方版本；此步骤可能需要较长时间");
    await ctx.git(["reset", "--hard", "--quiet", pinned.commit]);
    ctx.log("文件补齐完成，正在移除清单外文件并核对源码完整性");
    await ctx.git(["clean", "-fdx", "--quiet"]);
    await ordinary(ctx);
    await ctx.git(["rev-list", "--objects", "--quiet", "HEAD"]);
    ctx.log("本地源码复用完成，官方源码文件已补齐");
    return tree;
  }
  // Leave an ordinary shallow repository: later updates must not depend on on-demand file downloads.
  async function ordinary(ctx) {
    for (const [key, value] of PARTIAL_KEYS) {
      await ctx.git(["config", "--local", key, value]);
      await ctx.git(["config", "--local", "--unset-all", key]);
    }
  }
  async function retried(ctx, signal, what, action) {
    for (let attempt = 1; ; attempt++) {
      try { return await action(); } catch (error) {
        // Cancellation and a changed selection are not network trouble.
        signal?.throwIfAborted();
        ctx.check();
        if (attempt === FETCH_ATTEMPTS) {
          ctx.log(`${what}连续 ${FETCH_ATTEMPTS} 次没有下载成功，请检查网络或代理后再构建`);
          throw error;
        }
        const seconds = Math.ceil(retryDelayMs * attempt / 1000);
        ctx.log(`${what}下载中断，${seconds} 秒后重试（第 ${attempt + 1}/${FETCH_ATTEMPTS} 次）`);
        await delay(retryDelayMs * attempt, undefined, { signal }).catch(() => signal.throwIfAborted());
      }
    }
  }
  // Lists what the release needs but the repository lacks, without downloading anything.
  async function absent(ctx, commit) {
    const listed = await ctx.git(["rev-list", "--objects", "--missing=print", commit]);
    return listed.split("\n").filter(line => line.startsWith("?")).map(line => {
      const id = line.slice(1).trim();
      if (!/^[a-f0-9]{40}$/.test(id)) throw new Error("Invalid missing Git object id");
      return id;
    });
  }
  async function download(ctx, pinned, signal) {
    await ctx.git(["init", "--quiet", "."]);
    await ignoreFileMode(ctx);
    await ctx.git(["config", "--local", "gc.auto", "0"]);
    await ctx.git(["remote", "add", "origin", ORIGIN]);
    ctx.log(`下载官方源码 ${pinned.version}：先取版本信息和文件清单`);
    // One release only: the full history is about 1.5 GB and timed out on slow links.
    await retried(ctx, signal, "版本信息和文件清单", () => ctx.git(["fetch", "--depth", "1", "--filter=blob:none", "--no-tags",
      "origin", `refs/tags/${pinned.version}:refs/tags/${pinned.version}`], { config: STALL }));
    const tree = await official(ctx, pinned);
    const wanted = await absent(ctx, pinned.commit), total = Math.ceil(wanted.length / FETCH_BATCH);
    ctx.log(`共 ${wanted.length} 个文件，分 ${total} 批下载；中断时只重下当前这一批`);
    for (let index = 0; index < total; index++) {
      const what = `第 ${index + 1}/${total} 批`;
      ctx.log(`下载官方源码：${what}`);
      // The same request git itself sends for on-demand files; "noop" stops the server assuming they are already here.
      await retried(ctx, signal, what, () => ctx.git(["fetch", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no",
        "--filter=blob:none", "origin", ...wanted.slice(index * FETCH_BATCH, (index + 1) * FETCH_BATCH)],
      { config: [...STALL, "fetch.negotiationAlgorithm=noop"], context: `下载官方源码文件：${what}` }));
    }
    const left = await absent(ctx, pinned.commit);
    if (left.length) throw new Error(`Official source is still missing ${left.length} files after download`);
    ctx.log("官方源码文件下载完成，正在写入构建目录并核对完整性");
    await ordinary(ctx);
    await ctx.git(["checkout", "-b", "release", pinned.commit]);
    await ctx.git(["rev-list", "--objects", "--quiet", "HEAD"]);
    ctx.log("官方源码已就绪");
    return tree;
  }

  async function prepare(options = {}) {
    options.signal?.throwIfAborted();
    const initial = selection();
    if (initial.selected.kind !== "package" || (initial.identity !== null && !initial.snapshot?.recoverable)) {
      throw new Error("Bootstrap requires the package selection with no active source, or a selection whose source is gone");
    }
    const pinned = baseline(initial.selected, options.log);
    directory(dataDir); directory(runtimeDir);
    if (!optional(kernels)) {
      try { mkdirSync(kernels); } catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    directory(kernels);
    guard(initial);
    const id = randomBytes(16).toString("hex"), generationDir = path.join(kernels, id);
    mkdirSync(generationDir); // Exclusive: even a colliding generation is never reused/overwritten.
    const root = path.join(generationDir, "src");
    mkdirSync(root);
    const selected = { kind: "source", id, root, launcher: path.join(root, ".hermes", "bin", "hermes") };
    const ctx = job(initial, selected, options);
    ctx.log(`正在准备独立的内核源码与运行环境；构建目录：${generationDir}（失败时暂留此目录供排查，下次清理时删除）`);
    ctx.log("正在检查构建用 Python、SSL 与 SQLite");
    await health(ctx);
    ctx.log("构建工具检查通过");
    const from = localSource(initial.selected);
    let tree = null;
    if (from) {
      try {
        tree = await adopt(ctx, selected, from, pinned, options.signal);
      } catch (error) {
        options.signal?.throwIfAborted();
        ctx.check();
        ctx.log(`本地源码没能用上（${error?.message || error}），改为下载官方源码`);
        // Only the directory created above for this attempt; nothing else has ever lived in it.
        rmSync(root, { recursive: true, force: true });
        mkdirSync(root);
      }
    }
    if (tree === null) tree = await download(ctx, pinned, options.signal);
    await ctx.git(["config", "--local", "branch.release.remote", "origin"]);
    await ctx.git(["config", "--local", "branch.release.merge", "refs/heads/release"]);
    const checked = await identity(ctx, selected, pinned.commit);
    if (checked.tree !== tree || checked.branch !== "release") throw new Error("Checked out release tree does not match FETCH_HEAD");
    const accelerated = Boolean(environment(selected, options.env).FNOS_GITHUB_ACCELERATOR);
    ctx.log(`正在${accelerated ? "通过加速地址" : "按当前网络设置"}预取依赖并估算下载耗时；已完成文件和可续传分段继续使用官方缓存`);
    await ctx.exec(bootstrapPython, ["-B", path.join(appDir, "server", "github-prefetch.py"), "--source", selected.root,
      ...(accelerated ? [] : ["--direct"])], undefined, "", LONG_KERNEL_PROCESS_OPTIONS);
    ctx.log("源码版本与完整性核对通过，正在通过官方安装器安装隔离运行环境及依赖；下载和安装进度如下");
    ctx.log("本步骤硬上限为 6 小时，连续 30 分钟无标准输出或错误输出将停止；停止时不主动清理已有下载缓存，能否续传取决于具体下载工具");
    await ctx.exec(bootstrapPython, ["-I", "-B", path.join(appDir, "server", "pm-runtime.py"),
      "--source", selected.root, "--install"], undefined, "", LONG_KERNEL_PROCESS_OPTIONS);
    ctx.log("隔离运行环境安装步骤完成，正在核验依赖、启动器与源码一致性");
    const actual = source(selected);
    await probe(ctx, actual, "pm");
    await identity(ctx, actual, pinned.commit);
    ctx.log("隔离运行环境验收通过，源码与依赖已准备就绪");
    preparedSelections.set(actual.id, initial);
    return actual; // No completion, adapter, publication, or service operation here.
  }
  async function complete(selected, options = {}) {
    const { actual, initial } = candidate(selected), ctx = job(initial, actual, options);
    ctx.log("构建前检查：正在核对源码和隔离运行环境");
    await health(ctx);
    await ignoreFileMode(ctx);
    const before = await identity(ctx, actual);
    await probe(ctx, actual, "pm");
    ctx.log("构建前检查通过，正在通过官方流程构建终端和网页界面，并同步配置与技能（可能执行数据迁移，需保持维护窗口）；官方进度如下");
    ctx.log("本步骤硬上限为 6 小时，连续 30 分钟无标准输出或错误输出将停止；停止时不主动清理已有下载缓存，能否续传取决于具体下载工具");
    await ctx.exec(bootstrapPython, ["-I", "-B", path.join(appDir, "server", "pm-runtime.py"),
      "--source", actual.root, "--complete"],
      undefined, "", LONG_KERNEL_PROCESS_OPTIONS);
    ctx.log("终端、网页界面及配置与技能同步步骤完成，正在核对构建结果");
    await identity(ctx, actual, before.commit);
    return acceptance(ctx, actual);
  }
  async function verify(selected, options = {}) {
    const { actual, initial } = candidate(selected), ctx = job(initial, actual, options);
    await health(ctx);
    return acceptance(ctx, actual);
  }
  // Existing checkouts never went through prepare(); settle them before `hermes update` runs.
  async function prepareUpdate(selected, options = {}) {
    const { actual, initial } = candidate(selected), ctx = job(initial, actual, options);
    await ignoreFileMode(ctx);
    const accelerated = Boolean(environment(actual, options.env).FNOS_GITHUB_ACCELERATOR);
    if (!/^[a-f0-9]{40}$/.test(options.targetSha || "")) {
      if (accelerated) throw new Error("加速预取缺少已确认的目标提交");
      ctx.log("下载总量暂无法确认，交由官方更新流程处理；耗时仍在估算中");
      return;
    }
    const origin = (await ctx.git(["remote", "get-url", "origin"])).trim();
    if (origin !== ORIGIN) {
      if (accelerated) throw new Error("源码仓库不是官方地址，未执行加速预取");
      ctx.log("源码地址不适用依赖预取，交由官方更新流程处理；耗时仍在估算中");
      return;
    }
    ctx.log("正在预取目标版本的依赖并估算下载耗时；仅使用已确认提交的依赖锁，不修改当前源码");
    await ctx.exec(bootstrapPython, ["-B", path.join(appDir, "server", "github-prefetch.py"), "--source", actual.root,
      "--revision", options.targetSha, ...(accelerated ? [] : ["--direct"])], undefined, "", LONG_KERNEL_PROCESS_OPTIONS);
  }
  async function diagnose(purpose, action, options) {
    try { return await action(); }
    catch (error) {
      try {
        if (typeof options?.log === "function") options.log(`${purpose}失败：${error?.message || error}`, "stderr");
      } catch { /* 日志写入失败不能覆盖原始错误。 */ }
      throw error;
    }
  }
  return {
    prepare: options => diagnose("准备独立内核", () => prepare(options), options),
    complete: (selected, options) => diagnose("完成内核构建", () => complete(selected, options), options),
    verify: (selected, options) => diagnose("内核验收", () => verify(selected, options), options),
    prepareUpdate: (selected, options) => diagnose("准备内核更新", () => prepareUpdate(selected, options), options),
  };
}
