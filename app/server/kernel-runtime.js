import { lstatSync, statSync, readFileSync, readdirSync, realpathSync, symlinkSync, appendFileSync,
  openSync, readSync, writeFileSync, fsyncSync, linkSync, unlinkSync, closeSync, fstatSync, fchmodSync,
  mkdirSync, rmdirSync, renameSync } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { plainPath, within } from "./shared-storage.js";

const GENERATION = /^[a-f0-9]{32}$/;
const ADAPTER = "fnos_app_runtime.py";
export const KERNEL_MISSING = "当前没有可运行的 Hermes 内核，请先到“更新”页构建更新环境";
const CLEAN_ENV = ["PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV", "HERMES_RUNTIME_DIR", "HERMES_PYTHON",
  "HERMES_PYTHON_SRC_ROOT", "HERMES_NODE", "HERMES_TUI_DIR", "HERMES_WEBAPP_DIST", "HERMES_WEB_DIST",
  "HERMES_INSTALL_ROOT", "FNOS_PACKAGE_ROOT", "HERMES_DISABLE_LAZY_INSTALLS", "FNOS_KERNEL_ID", "FNOS_KERNEL_ROOT", "FNOS_LAUNCH_TOKEN", "FNOS_LAUNCH_ROLE",
  "PYTHONDONTWRITEBYTECODE"];

function absolute(value, name) {
  if (typeof value !== "string" || !path.isAbsolute(value) || path.resolve(value) === path.parse(value).root) {
    throw new Error(`${name} must be an explicit absolute directory`);
  }
  return path.resolve(value);
}
function directory(value) {
  if (!lstatSync(value).isDirectory()) throw new Error(`Not a real directory: ${value}`);
}
function regular(value, executable = false) {
  const info = lstatSync(value);
  if (!info.isFile() || (executable && !(info.mode & 0o111))) throw new Error(`Invalid runtime file: ${value}`);
}
function optional(value) {
  try { return lstatSync(value); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

export function packageInstallDecision(runtime, bundledVersion) {
  function parse(value) {
    const match = typeof value === "string" && /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
    if (!match) throw new Error("内核版本号无法识别");
    return { release: match.slice(1, 4).map(BigInt), pre: match[4]?.split(".") || [] };
  }
  const target = parse(bundledVersion);
  let currentVersion = null;
  try {
    const selected = runtime.resolve({ sourceOnly: true, fallback: false });
    const published = optional(path.join(runtime.runtimeDir, "packaged-kernels", "active.json"));
    if (runtime.missing(selected) && !published) return { action: "install", currentVersion, reason: `本机没有内核，安装随包 ${bundledVersion}` };
    const stamp = path.join(selected.root, "install-stamp.json");
    regular(stamp);
    const saved = JSON.parse(readFileSync(stamp, "utf8"));
    currentVersion = saved.displayVersion || saved.baseVersion;
    const current = parse(currentVersion);
    let order = 0;
    for (let i = 0; i < 3 && !order; i++) order = current.release[i] < target.release[i] ? -1 : current.release[i] > target.release[i] ? 1 : 0;
    if (!order && Boolean(current.pre.length) !== Boolean(target.pre.length)) order = current.pre.length ? -1 : 1;
    for (let i = 0; !order && i < Math.max(current.pre.length, target.pre.length); i++) {
      const a = current.pre[i], b = target.pre[i];
      if (a === b) continue;
      if (a === undefined || b === undefined) order = a === undefined ? -1 : 1;
      else {
        const an = /^\d+$/.test(a), bn = /^\d+$/.test(b);
        order = an && bn ? (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0)
          : an !== bn ? (an ? -1 : 1) : a < b ? -1 : 1;
      }
    }
    if (!order && selected.kind === "package" && path.dirname(path.dirname(selected.root)) === path.join(runtime.runtimeDir, "packaged-kernels") &&
        !published) {
      let installed = false;
      try {
        const receipt = path.join(runtime.runtimeDir, "venv", ".fnos-runtime.json");
        regular(receipt);
        const value = JSON.parse(readFileSync(receipt, "utf8"));
        installed = value.owner === "fnos-hermes-install-runtime-v1" && value.source === selected.root && value.commit === saved.commit;
      } catch {}
      if (!installed) return { action: "install", currentVersion, reason: `随包 ${bundledVersion} 的运行环境尚未安装完成，继续安装` };
    }
    const action = order < 0 ? "install" : "keep";
    return { action, currentVersion, reason: action === "install"
      ? `本地内核 ${currentVersion} 低于随包 ${bundledVersion}，安装随包内核`
      : `本地内核 ${currentVersion} 不低于随包 ${bundledVersion}，保留本地内核` };
  } catch (error) {
    return { action: "keep", currentVersion, reason: `警告：${error.message}；无法比较版本，保留本地内核，不自动降级` };
  }
}

export function createKernelRuntime({ appDir, dataDir, runtimeDir = dataDir, varDir, env = process.env }) {
  appDir = absolute(appDir, "APP_DIR");
  dataDir = absolute(dataDir, "DATA_DIR");
  const runtimeRoot = absolute(runtimeDir, "RUNTIME_DIR");
  varDir = absolute(varDir, "VAR_DIR");
  const kernels = path.join(runtimeRoot, ".hermes-src");
  const activeFile = path.join(kernels, "active.json");
  const adapter = path.join(appDir, "server", "fnos-runtime.py");

  function generation(id, { sourceOnly = false } = {}) {
    if (typeof id !== "string" || !GENERATION.test(id)) throw new Error("Invalid kernel generation identifier");
    const generationDir = path.join(kernels, id), root = path.join(generationDir, "src");
    for (const dir of [kernels, generationDir, root, path.join(root, ".git")]) directory(dir);
    const launcher = path.join(root, ".hermes", "bin", "hermes");
    if (!sourceOnly) {
      for (const dir of [path.join(root, ".hermes"), path.dirname(launcher)]) directory(dir);
      regular(launcher, true);
    }
    return { kind: "source", id, root, launcher };
  }
  // A selection whose code has been deleted is recoverable. Existing links/special
  // files are corruption, even when the entry point has disappeared.
  function deletedSource(root, git = false) {
    if (!within(runtimeRoot, root)) return false;
    plainPath(runtimeRoot, root, { missing: true });
    plainPath(runtimeRoot, path.join(root, "hermes_cli"), { missing: true });
    if (git) {
      for (const relative of [".git", ".hermes", ".hermes/bin"]) plainPath(runtimeRoot, path.join(root, relative), { missing: true });
      const launcher = path.join(root, ".hermes/bin/hermes");
      if (optional(launcher)) regular(launcher, true);
    }
    const main = path.join(root, "hermes_cli/main.py");
    if (!optional(main)) return true;
    regular(main);
    return false;
  }
  const packageAt = root => ({ kind: "package", id: "package", root, launcher: path.join(runtimeRoot, "venv", "bin", "hermes") });
  // Only a registered copy is checked against its receipt; every other location just needs the code.
  function registered(selection) {
    const store = path.join(runtimeRoot, "packaged-kernels"), pointer = path.join(store, "active.json");
    const state = selection ?? JSON.parse(readFileSync(pointer, "utf8"));
    const keys = ["schema", "owner", "commit", "tag", "receipt_sha256"];
    if (!state || Object.keys(state).length !== keys.length || keys.some(key => !Object.hasOwn(state, key)) ||
        state.schema !== 1 || state.owner !== "fnos-packaged-kernel-v1" ||
        !/^[a-f0-9]{40}$/.test(state.commit) || !/^v\d+\.\d+\.\d+$/.test(state.tag) ||
        !/^[a-f0-9]{64}$/.test(state.receipt_sha256)) throw new Error("Invalid packaged kernel selection");
    const generation = path.join(store, state.commit), root = path.join(generation, "src");
    const receipt = path.join(root, ".fnos-runtime.json");
    const descriptor = path.join(generation, "kernel.json");
    const saved = JSON.parse(readFileSync(descriptor, "utf8"));
    const metadata = JSON.parse(readFileSync(receipt, "utf8"));
    const hash = createHash("sha256").update(readFileSync(receipt)).digest("hex");
    if (Object.keys(saved).length !== keys.length || keys.some(key => saved[key] !== state[key]) ||
        hash !== state.receipt_sha256 || metadata.schema !== 1 ||
        metadata.owner !== "fnos-hermes-prepare-runtime-v1" || metadata.commit !== state.commit ||
        metadata.tag !== state.tag) throw new Error("Persistent packaged source receipt mismatch");
    return root;
  }
  function runnable(root) {
    try { return statSync(path.join(root, "hermes_cli", "main.py")).isFile(); } catch { return false; }
  }
  function names(dir) {
    try { return readdirSync(dir).sort(); } catch { return []; }
  }
  function text(file) {
    try { return statSync(file).size <= 1048576 ? readFileSync(file, "utf8") : ""; } catch { return ""; }
  }
  // Where an earlier install left its code: the application, DATA copies, or wherever the venv points.
  function* candidates() {
    try { yield registered(); } catch { /* An unusable registration is not a reason to refuse the code beside it. */ }
    yield path.join(appDir, "hermes-src");
    const store = path.join(runtimeRoot, "packaged-kernels");
    const pinned = /^HERMES_COMMIT=([a-f0-9]{40})\r?$/m.exec(text(path.join(appDir, "config", "bootstrap", "hermes-version.env")))?.[1];
    const stored = names(store).filter(name => name !== "active.json");
    for (const name of [...stored.filter(name => name === pinned), ...stored.filter(name => name !== pinned)]) {
      yield path.join(store, name, "src");
    }
  }
  function locations() {
    // Recovery can discover incomplete/unselected Git trees. Normal package fallback must
    // not select a generation while bootstrap is still building it.
    const roots = [...candidates()];
    for (const id of names(kernels)) if (GENERATION.test(id)) roots.push(path.join(kernels, id, "src"));
    return [...new Set(roots)].map(root => ({ root, runnable: runnable(root) }));
  }
  function packaged(fallback = path.join(appDir, "hermes-src")) {
    for (const candidate of candidates()) if (runnable(candidate)) return packageAt(candidate);
    return packageAt(fallback);
  }
  function missing(selected) {
    try {
      selected ||= resolve();
      return selected.kind === "package" && !runnable(selected.root);
    } catch { return false; }
  }
  function resolve({ sourceOnly = false, fallback = true } = {}) {
    if (optional(dataDir)) directory(dataDir);
    if (optional(runtimeRoot)) directory(runtimeRoot); // Missing runtime is recoverable; a linked root is not.
    const parent = optional(kernels);
    if (parent && !parent.isDirectory()) throw new Error("Kernel storage is not a real directory");
    const active = parent && optional(activeFile);
    if (!active) {
      if (!fallback && optional(path.join(runtimeRoot, "packaged-kernels", "active.json"))) return packageAt(registered());
      return packaged();
    }
    if (!active.isFile()) throw new Error("Kernel selection is not a regular file");
    let state;
    try { state = JSON.parse(readFileSync(activeFile, "utf8")); }
    catch (error) { throw new Error(`Cannot read active kernel selection: ${error.message}`); }
    if (!state || state.schema !== 1 || Object.keys(state).some(key => !["schema", "id"].includes(key))) {
      throw new Error("Invalid active kernel selection; refusing to load a different kernel");
    }
    if (typeof state.id !== "string" || !GENERATION.test(state.id)) throw new Error("Invalid kernel generation identifier");
    const root = path.join(kernels, state.id, "src");
    if (fallback && deletedSource(root, true)) return packaged(root);
    return generation(state.id, { sourceOnly });
  }
  const snapshots = new WeakMap();
  function selectionIdentity(file) {
    const info = optional(file);
    if (!info) return null;
    regular(file);
    return [info.dev, info.ino, info.mtimeMs, info.ctimeMs, createHash("sha256").update(readFileSync(file)).digest("hex")];
  }
  function sourceEvidence(root) {
    return [path.dirname(root), root, path.join(root, "hermes_cli"), path.join(root, "hermes_cli/main.py")].map(file => {
      const info = optional(file);
      return [file, info ? [info.dev, info.ino, info.mtimeMs, info.ctimeMs] : null];
    });
  }
  function selectionState(sourceOnly = false) {
    const selected = resolve({ sourceOnly });
    const pointers = [".hermes-src", "packaged-kernels"].map(store => {
      const file = path.join(runtimeRoot, store, "active.json");
      return [file, selectionIdentity(file)];
    });
    const absent = missing(selected);
    const chosen = optional(activeFile) ? JSON.parse(readFileSync(activeFile, "utf8")) : null;
    const lostRoot = chosen ? path.join(kernels, chosen.id, "src") : null;
    const recoverable = Boolean(lostRoot && deletedSource(lostRoot, true));
    const evidence = recoverable ? sourceEvidence(lostRoot) : [];
    return { selected, missing: absent, recoverable, pointers, evidence };
  }
  function captureSelection({ sourceOnly = false } = {}) {
    const value = selectionState(sourceOnly);
    // Tokens are process-local and immutable: persisted job JSON cannot grant replacement authority.
    const freeze = item => { if (item && typeof item === "object") { Object.values(item).forEach(freeze); Object.freeze(item); } };
    freeze(value); snapshots.set(value, sourceOnly);
    return value;
  }
  function assertSelection(initial) {
    if (!snapshots.has(initial) || JSON.stringify(selectionState(snapshots.get(initial))) !== JSON.stringify(initial)) {
      throw new Error("Active kernel selection changed during bootstrap/verification");
    }
  }
  function prepareAdapter(selected) {
    if (selected.kind !== "source") return;
    const source = generation(selected.id);
    if (source.root !== selected.root) throw new Error("Kernel root changed");
    regular(adapter);
    const git = spawnSync("git", ["--no-optional-locks", "-C", source.root, "ls-files", "--error-unmatch", "--", ADAPTER], {
      encoding: "utf8", timeout: 10000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    if (git.error) throw git.error;
    if (git.status !== 1) throw new Error("Cannot reserve the fnOS adapter without changing tracked upstream files");
    const link = path.join(source.root, ADAPTER);
    const old = optional(link);
    if (old) {
      if (!old.isSymbolicLink() || realpathSync(link) !== realpathSync(adapter)) throw new Error("Kernel adapter path is already occupied");
    } else symlinkSync(adapter, link);
    const info = path.join(source.root, ".git", "info");
    directory(info);
    const exclude = path.join(info, "exclude");
    const existing = optional(exclude);
    if (existing && !existing.isFile()) throw new Error("Git exclusion list is not a regular file");
    const contents = existing ? readFileSync(exclude, "utf8") : "";
    if (!contents.split(/\r?\n/).includes(`/${ADAPTER}`)) appendFileSync(exclude, `${contents.endsWith("\n") || !contents ? "" : "\n"}/${ADAPTER}\n`);
  }
  // The caller owns build/health acceptance and the maintenance window, not this publisher.
  function publishInitial(selected, { initial } = {}) {
    if (initial) assertSelection(initial);
    if (!selected || selected.kind !== "source") throw new Error("Initial selection must be a source generation");
    const source = generation(selected.id);
    if (Object.keys(selected).length !== Object.keys(source).length ||
      Object.keys(source).some(key => selected[key] !== source[key])) {
      throw new Error("Initial selection must exactly match the source generation");
    }
    regular(adapter);
    command([], { helper: "model-config", selected: source }); // Validate only; never prepare or execute.
    const replacing = Boolean(initial?.recoverable && optional(activeFile));
    if (optional(activeFile) && !replacing) throw Object.assign(new Error("Kernel selection already exists"), { code: "EEXIST" });
    // All publishers serialize here; the coordinator additionally holds DATA/maintenance locks.
    // An abandoned lock is deliberately not reclaimed by guessing process liveness.
    const publicationLock = path.join(kernels, ".selection-publish.lock");
    mkdirSync(publicationLock, { mode: 0o700 });
    const temporary = path.join(kernels, `.active-${randomUUID()}.tmp`);
    let fileFd, directoryFd, ownsTemporary = false, published = false;
    const errors = [];
    try {
      directoryFd = openSync(kernels, "r");
      fileFd = openSync(temporary, "wx", 0o600);
      ownsTemporary = true;
      if (process.platform !== "win32") {
        // fnOS may inherit directory permissions; correct only our new, empty descriptor.
        if ((fstatSync(fileFd).mode & 0o777) !== 0o600) fchmodSync(fileFd, 0o600);
        if ((fstatSync(fileFd).mode & 0o777) !== 0o600) throw new Error("Cannot create a private kernel selection");
      }
      writeFileSync(fileFd, JSON.stringify({ schema: 1, id: source.id }) + "\n", "utf8");
      fsyncSync(fileFd);
      if (initial) assertSelection(initial);
      if (replacing) {
        // Retain a durable byte-for-byte copy before replacement, without unlinking
        // the active name or modifying the former generation (including residual code).
        const saved = path.join(kernels, `.previous-${randomUUID()}.json`);
        const prior = openSync(saved, "wx", 0o600);
        try { writeFileSync(prior, readFileSync(activeFile)); fsyncSync(prior); }
        finally { closeSync(prior); }
        fsyncSync(directoryFd);
        assertSelection(initial); // CAS: inode/timestamps/bytes AND continued source absence.
        renameSync(temporary, activeFile);
        ownsTemporary = false;
      } else {
        // Unlike rename, link atomically refuses every existing destination, including symlinks.
        linkSync(temporary, activeFile);
      }
      published = true;
      fsyncSync(directoryFd);
    } catch (error) {
      errors.push(error);
    } finally {
      if (ownsTemporary) {
        try { unlinkSync(temporary); } catch (error) { errors.push(error); }
      }
      for (const fd of [fileFd, directoryFd]) {
        if (fd !== undefined) {
          try { closeSync(fd); } catch (error) { errors.push(error); }
        }
      }
      try { rmdirSync(publicationLock); } catch (error) { errors.push(error); }
    }
    if (errors.length) {
      if (!published && errors.length === 1) throw errors[0];
      const status = published ? `Kernel selection is already published at ${activeFile}; persistence/cleanup failed; no rollback` :
        "Kernel selection was not published by this call; operation/cleanup failed";
      const error = new AggregateError(errors, `${status}: ${errors.map(item => item.message).join("; ")}`);
      error.selectionPublished = published;
      throw error;
    }
    return source;
  }
  function publishRecovery(selected, { initial, choice } = {}) {
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const guard = () => {
      if (!snapshots.has(initial) || initial.pointers.some(([file, saved]) => !same(selectionIdentity(file), saved))) {
        throw new Error("Active kernel selection changed during recovery");
      }
      if (initial.recoverable && !same(sourceEvidence(initial.evidence[1][0]), initial.evidence)) {
        throw new Error("Deleted source changed during recovery");
      }
      const current = resolve({ sourceOnly: true });
      if (!same(current, initial.selected) && !same(current, selected)) throw new Error("Active kernel selection changed during recovery");
    };
    guard();
    let store;
    if (selected.kind === "source") {
      if (!same(generation(selected.id), selected) || !same(choice, { schema: 1, id: selected.id })) {
        throw new Error("Invalid recovered source selection");
      }
      store = kernels;
    } else if (selected.kind === "package") {
      if (selected.root !== registered(choice) || !same(packageAt(selected.root), selected)) throw new Error("Invalid recovered package selection");
      if (optional(activeFile) && !initial.recoverable) throw new Error("A source kernel is still selected");
      store = path.join(runtimeRoot, "packaged-kernels");
    } else throw new Error("Invalid recovered kernel kind");
    plainPath(runtimeRoot, store);
    plainPath(runtimeRoot, kernels, { missing: true });
    mkdirSync(kernels, { recursive: true, mode: 0o700 });
    const publicationLock = path.join(kernels, ".selection-publish.lock");
    mkdirSync(publicationLock, { mode: 0o700 });
    const pointer = path.join(store, "active.json"), temporary = path.join(store, `.active-${randomUUID()}.tmp`);
    let saved = null, fileFd, dirFd, kernelFd, ownsTemporary = false, replaced = false, committed = false, written = null;
    const errors = [];
    try {
      guard();
      dirFd = openSync(store, "r");
      kernelFd = openSync(kernels, "r");
      const prior = optional(pointer) ? readFileSync(pointer) : null;
      if (prior) {
        saved = path.join(store, `.previous-${randomUUID()}.json`);
        const fd = openSync(saved, "wx", 0o600);
        try { writeFileSync(fd, prior); fsyncSync(fd); } finally { closeSync(fd); }
        fsyncSync(dirFd);
      }
      fileFd = openSync(temporary, "wx", 0o600);
      ownsTemporary = true;
      if (process.platform !== "win32") fchmodSync(fileFd, 0o600);
      writeFileSync(fileFd, JSON.stringify(choice) + "\n");
      fsyncSync(fileFd);
      guard();
      renameSync(temporary, pointer);
      ownsTemporary = false;
      replaced = true;
      written = selectionIdentity(pointer);
      if (selected.kind === "package" && initial.recoverable) {
        const before = initial.pointers.find(([file]) => file === activeFile)?.[1];
        if (!same(selectionIdentity(activeFile), before) || !same(sourceEvidence(initial.evidence[1][0]), initial.evidence)) {
          throw new Error("Deleted source selection changed during recovery publication");
        }
        renameSync(activeFile, path.join(kernels, `.previous-${randomUUID()}.json`));
      }
      committed = true;
      fsyncSync(dirFd);
      fsyncSync(kernelFd);
    } catch (error) {
      errors.push(error);
      if (replaced && !committed) {
        try {
          if (!same(selectionIdentity(pointer), written)) throw new Error("Recovery selection changed before rollback");
          if (saved) renameSync(saved, pointer);
          else unlinkSync(pointer);
          if (dirFd !== undefined) fsyncSync(dirFd);
        } catch (rollback) { errors.push(rollback); committed = true; }
      }
    } finally {
      if (ownsTemporary) try { unlinkSync(temporary); } catch (error) { errors.push(error); }
      for (const fd of [fileFd, dirFd, kernelFd]) if (fd !== undefined) try { closeSync(fd); } catch (error) { errors.push(error); }
      try { rmdirSync(publicationLock); } catch (error) { errors.push(error); }
    }
    if (errors.length) {
      const error = new AggregateError(errors, errors.map(item => item.message).join("; "));
      error.selectionPublished = committed;
      throw error;
    }
    return selected;
  }
  function environment(selected = resolve(), supplied) {
    const result = { ...env, ...(supplied || {}) };
    // Private ELF dependencies belong to the application, never DATA or the host.
    // Validate on every invocation, including dangling links; old packages without lib remain valid.
    if (process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64")) {
      const libRoot = path.join(appDir, "lib"), libDir = path.join(libRoot, process.arch);
      if (optional(libRoot)) {
        try {
          directory(libRoot);
          directory(libDir);
          const library = path.join(libDir, "libatomic.so.1");
          regular(library);
          const header = Buffer.alloc(64), fd = openSync(library, "r");
          let bytes;
          try { bytes = readSync(fd, header, 0, header.length, 0); } finally { closeSync(fd); }
          if (bytes !== 64 || !header.subarray(0, 7).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])) ||
            header.readUInt16LE(16) !== 3 || header.readUInt16LE(18) !== (process.arch === "x64" ? 62 : 183)) {
            throw new Error("ELF 文件头或架构错误");
          }
          if (/[:;]/.test(libDir)) throw new Error("库目录含有加载器分隔符");
        } catch (error) {
          throw new Error(`应用私有 libatomic.so.1 缺失或无效，请覆盖安装本应用恢复，不要安装系统库（${error.message}）`);
        }
        const inherited = (result.LD_LIBRARY_PATH || "").split(/[:;]/).filter(Boolean);
        result.LD_LIBRARY_PATH = [libDir, ...inherited.filter(dir => dir !== libDir)].join(":");
      }
    }
    for (const name of CLEAN_ENV) delete result[name];
    Object.assign(result, { APP_DIR: appDir, DATA_DIR: dataDir, RUNTIME_DIR: runtimeRoot, VAR_DIR: varDir, HOME: dataDir,
      USERPROFILE: dataDir, HERMES_HOME: dataDir, PYTHONNOUSERSITE: "1",
      PYTHONIOENCODING: "utf-8", XDG_CONFIG_HOME: path.join(dataDir, ".config"), XDG_CACHE_HOME: path.join(dataDir, ".cache"),
      XDG_DATA_HOME: path.join(dataDir, ".local", "share"), XDG_STATE_HOME: path.join(dataDir, ".local", "state") });
    const node = path.join(runtimeRoot, "node", "bin", "node");
    const hasNode = optional(node) && statSync(node).isFile() && (statSync(node).mode & 0o111);
    const bins = [path.join(appDir, "bin")];
    if (selected.kind === "package") {
      bins.push(path.join(runtimeRoot, "venv", "bin"));
      Object.assign(result, { PYTHONPATH: selected.root, HERMES_INSTALL_ROOT: selected.root,
        ...(selected.root !== path.join(appDir, "hermes-src") ? { FNOS_PACKAGE_ROOT: selected.root } : {}),
        HERMES_TUI_DIR: path.join(appDir, "tui"),
        HERMES_WEBAPP_DIST: path.join(selected.root, "apps", "desktop", "dist-webapp"),
        HERMES_WEB_DIST: path.join(selected.root, "hermes_cli", "web_dist") });
      if (hasNode) result.HERMES_NODE = node;
    } else {
      result.FNOS_KERNEL_ID = selected.id;
      result.FNOS_KERNEL_ROOT = selected.root;
    }
    if (hasNode) bins.push(path.dirname(node));
    const inherited = (result.PATH || "").split(path.delimiter).filter(dir => dir &&
      ![runtimeRoot, dataDir].some(root => dir === path.join(root, "venv", "bin") ||
        dir === path.join(root, "node", "bin") || dir === path.join(root, "bin") ||
        [".hermes-src", "packaged-kernels", "tools", "installs", "python"].some(name => within(path.join(root, name), dir))));
    result.PATH = [...new Set([...bins, ...inherited])].join(path.delimiter);
    return result;
  }
  function command(args, { helper, selected = resolve() } = {}) {
    if (!Array.isArray(args) || args.some(arg => typeof arg !== "string")) throw new Error("Invalid runtime arguments");
    if (!helper && args[0] === "gateway" && args[1] === "run") helper = "managed-web";
    if (helper && !["webapp-control", "model-config", "channel-config", "source-check", "backup-kernel", "managed-web", "runtime-gc"].includes(helper)) throw new Error("Unknown runtime helper");
    let executable = selected.launcher;
    const helperArgs = helper === "managed-web" ? ["hermes_cli.main", ...args] : args;
    let argv = [...args];
    if (selected.kind === "source") {
      const link = path.join(selected.root, ADAPTER);
      if (!lstatSync(link).isSymbolicLink() || realpathSync(link) !== realpathSync(adapter)) throw new Error("Kernel helper adapter is missing or changed");
      argv = ["--run-module", "fnos_app_runtime", helper || "hermes", ...helperArgs];
    } else if (selected.kind === "package") {
      if (missing(selected)) throw Object.assign(new Error(KERNEL_MISSING), { code: "kernel-missing", status: 409 });
      executable = path.join(runtimeRoot, "venv", "bin", "python");
      argv = [adapter, helper || "hermes", ...helperArgs];
    }
    return { executable, args: argv, cwd: selected.kind === "source" ? selected.root : dataDir, env: environment(selected), selected };
  }
  return { resolve, generation, prepareAdapter, publishInitial, publishRecovery, captureSelection, assertSelection, environment, command, missing, locations, activeFile,
    runtimeDir: runtimeRoot, dataDir };
}
