import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { runKernelProcess } from "./kernel-process.js";
import { createRecoveryInventory } from "./recovery-inventory.js";
import { backupName, createBackupLock, directory, fail, optional, readJSON, saveJSON, syncDir } from "./backup-state.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OWNER = "fnos-backup-restore-v1";
const FORMAT = "hermes-full-zip-v0.23.4";
const VERSION = /^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/;
const HASH = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const ORDINARY_BACKUP = /^\d{4}\/\d{2}\/hermes-backup-data-\d+-[a-f0-9-]{36}\.zip$/;
const SIDECAR_FIELDS = ["schema", "owner", "format", "name", "size", "sha256", "version", "commit", "complete", "integrity", "entries", "createdAt"];
const sign = (sidecar, key) => createHmac("sha256", key).update(JSON.stringify(SIDECAR_FIELDS.map(k => sidecar[k]))).digest("hex");
const DEFAULT_PROTECTED = [".monitor_token", "monitor.token", "dashboard.token", "webapp.token",
  "active.json", "source.json", "runtime.json", "selection.json", ".runtime-recovery.json",
  "source-selection.json", "runtime-selection.json", "install-stamp.json", ".backup-state"];
const inside = (root, file) => { const rel = path.relative(root, file); return !rel || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel)); };
const basename = backupName;
const sameArchive = (a, b) => a?.isFile() && b?.isFile() && a.nlink === 1 && b.nlink === 1 &&
  ["dev", "ino", "size", "mtimeMs", "ctimeMs"].every(key => a[key] === b[key]);
async function sha256(file, expected = fs.lstatSync(file)) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (!sameArchive(expected, fs.fstatSync(fd))) throw fail("archive-changed", "备份文件已被替换");
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(file, { fd, autoClose: false })) hash.update(chunk);
    if (!sameArchive(expected, fs.fstatSync(fd)) || !sameArchive(expected, fs.lstatSync(file))) {
      throw fail("archive-changed", "校验期间备份文件发生变化");
    }
    return hash.digest("hex");
  } finally { fs.closeSync(fd); }
}
const copy = value => JSON.parse(JSON.stringify(value));
const sizeText = n => n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(2)} GB` :
  n >= 2 ** 20 ? `${(n / 2 ** 20).toFixed(1)} MB` : `${(n / 1024).toFixed(1)} KB`;
// 普通备份不碰正在用的资料，不暂停服务，被打断后也没有需要核查的现场。
const keepsServices = kind => kind === "backup";
const interruptedNote = (when = "") => `${when}备份被中断，没有生成备份；服务不受影响，可以重新备份`;

/**
 * Service-only API; no HTTP routes or shared-storage implementation.
 * updateBusy must be a synchronous reservation probe. The update coordinator
 * must reciprocally check busy()/status().recoveryRequired before reserving its
 * slot (same event-loop turn), or share this stateDir lock across processes.
 * maintenance.pause() owns idle checking and stopping Gateway;
 * resume(null) releases its internal reservation WITHOUT starting services.
 */
export function createBackupRestore({ runtime, maintenance, dataDir, storage, recovery, userLayout = false,
  run = runKernelProcess, updateBusy = () => false, stopping = () => false,
  readWebappEnabled, log = () => {}, protectedPaths = [],
  inventory = createRecoveryInventory({ dataDir, storage, protectedPaths, userLayout }) }) {
  if (typeof dataDir !== "string" || !path.isAbsolute(dataDir)) throw new TypeError("dataDir must be absolute");
  dataDir = path.resolve(dataDir);
  const protectedSet = new Set(DEFAULT_PROTECTED);
  for (const rel of protectedPaths) {
    if (typeof rel !== "string" || !rel || /[\\:\x00-\x1f]/.test(rel) || rel.split("/").some(p => !p || [".", ".."].includes(p)) || path.isAbsolute(rel)) {
      throw new TypeError("protectedPaths must be canonical dataDir-relative paths");
    }
    protectedSet.add(rel);
  }
  let job = null, active = null, deleting = null, stopped = false, persistenceFault = "", storageFault = "", paths = null;
  let legacyPending = true, legacyProbe = "absent", seenAuthority = false;
  // 本实例把同一把锁借给内核更新或删除备份时记下用途；只存内存，别的实例持锁仍按“持锁者不明”处理。
  let reserved = null;
  const authorityDir = path.join(dataDir, ".backup-state"), lock = createBackupLock(authorityDir);
  const report = message => { try { log(`[backup-restore] ${message}`); } catch {} };
  function locations(ensure = false) {
    const p = ensure ? storage.ensure() : storage.paths();
    for (const key of ["root", "backupDir", "stateDir"]) {
      if (typeof p?.[key] !== "string" || !path.isAbsolute(p[key])) throw fail("storage-unsafe");
    }
    const next = Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === "string" ? path.resolve(v) : v]));
    if (!inside(next.root, next.backupDir) || !inside(next.root, next.stateDir) ||
        next.backupDir === next.root || next.stateDir === next.root ||
        inside(next.backupDir, next.stateDir) || inside(next.stateDir, next.backupDir)) throw fail("storage-unsafe");
    if (paths && ["root", "backupDir", "stateDir"].some(k => paths[k] !== next[k])) throw fail("storage-changed");
    paths = next;
    if (ensure) for (const key of ["root", "backupDir", "stateDir"]) directory(paths[key]);
    for (const file of [paths.backupDir, paths.stateDir]) {
      if (inside(dataDir, file)) protectedSet.add(path.relative(dataDir, file).split(path.sep).join("/"));
    }
    if (protectedSet.has("")) throw fail("storage-unsafe");
    return paths;
  }
  const stateFile = () => path.join(authorityDir, "backup-job.json");
  function save() {
    saveJSON(stateFile(), { schema: 1, owner: OWNER, job, legacyPending });
    if (!legacyPending && paths && !storageFault) {
      try {
        directory(paths.root); directory(paths.stateDir);
        saveJSON(path.join(paths.stateDir, "backup-job.json"), { schema: 1, owner: OWNER, job });
      } catch (error) { report(`共享状态副本未写入，本机状态已保存：${error.code || error.message}`); }
    }
  }
  function readState(file) {
    const saved = readJSON(file), j = saved?.job;
    if (saved.schema !== 1 || saved.owner !== OWNER ||
        j !== null && (!j || typeof j.id !== "string" || !/^[a-f0-9-]{36}$/.test(j.id) ||
        !["backup", "restore", "rebuild", "migrate", "cleanup-legacy"].includes(j.kind) || !["running", "succeeded", "failed", "interrupted"].includes(j.state) ||
        typeof j.recoveryRequired !== "boolean" || typeof j.stage !== "string" || !Number.isFinite(j.startedAt) ||
        !["output", "message", "error"].every(k => typeof j[k] === "string"))) throw fail("state-invalid");
    // 早先测试版留下的迁移、删除旧资料记录已无对应功能，当作没有记录。
    if (["migrate", "cleanup-legacy"].includes(j?.kind)) saved.job = null;
    return saved;
  }
  function load() {
    directory(dataDir); directory(authorityDir);
    if (!optional(stateFile())) throw fail("state-missing", "本机恢复状态丢失，保留停服门禁");
    const saved = readState(stateFile());
    if (typeof saved.legacyPending !== "boolean") throw fail("state-invalid");
    job = saved.job; legacyPending = saved.legacyPending; seenAuthority = true;
  }
  function initialize() {
    if (optional(authorityDir)) return;
    if (seenAuthority || job) throw fail("state-missing", "本机恢复状态目录丢失，保留停服门禁");
    if (!optional(dataDir)) fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    directory(dataDir);
    try { fs.mkdirSync(authorityDir, { mode: 0o700 }); }
    catch (error) { if (error.code === "EEXIST") return; throw error; }
    const held = lock.acquire();
    save();
    held.release();
  }
  function migrateLegacy() {
    legacyProbe = "absent";
    if (!legacyPending || storageFault || lock.probe() !== "absent") return;
    const legacyLock = createBackupLock(paths.stateDir);
    legacyProbe = legacyLock.probe();
    const held = lock.acquire();
    let prior;
    try {
      load();
      if (!legacyPending) return;
      if (["live", "unknown"].includes(legacyProbe)) {
        const file = path.join(paths.stateDir, "backup-job.json");
        if (!job && optional(file)) {
          job = readState(file).job;
          if (job) { job.recoveryRequired = true; save(); }
        }
        return;
      }
      if (optional(paths.stateDir)) {
        directory(paths.root); directory(paths.stateDir);
        prior = legacyLock.acquire();
        const file = path.join(paths.stateDir, "backup-job.json");
        if (optional(file)) job = readState(file).job;
      }
      legacyPending = false;
      save();
      legacyProbe = "absent";
    } finally { try { prior?.release(); } finally { held.release(); } }
  }
  function refresh() {
    if (active || persistenceFault) return;
    try { locations(); storageFault = ""; }
    catch (e) { storageFault = e.code || "storage-unavailable"; }
    try {
      if (!optional(authorityDir)) {
        if (seenAuthority || job) throw fail("state-missing", "本机恢复状态目录丢失，保留停服门禁");
        legacyProbe = paths && !storageFault ? createBackupLock(paths.stateDir).probe() : "absent";
        if (legacyProbe === "absent" && (storageFault || !optional(path.join(paths.stateDir, "backup-job.json")))) return;
        initialize();
      }
      load(); migrateLegacy();
      const probe = lock.probe();
      if ((job?.state === "running" || (!job && probe !== "absent")) && !["live", "unknown"].includes(probe)) {
        const held = lock.acquire();
        try {
          load();
          if (job?.state === "running") {
            const hot = keepsServices(job.kind);
            Object.assign(job, { state: "interrupted", stage: "interrupted", finishedAt: Date.now(), recoveryRequired: !hot,
              error: hot ? interruptedNote("上次") :
                "上次操作未完成；服务启动保持阻断，请重试恢复、重建或明确确认", errorCode: "interrupted" });
            save();
          }
        } finally { held.release(); }
      }
    } catch (e) { persistenceFault = e.code || "state-unreadable"; }
  }
  function storageStatus() { try { return { ...storage.status() }; } catch { return { available: false, reason: "storage-status-failed" }; } }
  function runtimeStatus() { try { return { ...recovery.status() }; } catch { return { sourceReady: false, runtimeReady: false, sourcePath: null, version: null, reason: "recovery-status-failed" }; } }
  function maintenanceStatus() {
    refresh();
    const localProbe = lock.probe(), probe = localProbe === "absent" ? legacyProbe : localProbe;
    const reservation = reserved && localProbe === "live" ? reserved.owner : null;
    const recoveryRequired = Boolean(persistenceFault || job?.recoveryRequired || ["unknown", "stale"].includes(probe) || (!active && probe === "live" && !reservation));
    // 本实例正在跑的普通备份：占着备份锁，但服务照常运行。
    const hotBackup = Boolean(active) && keepsServices(job?.kind) && job.state === "running";
    return { storage: storageStatus(), job: job ? copy(job) : null,
      busy: Boolean(active) || ["live", "unknown"].includes(probe), recoveryRequired, reservation, hotBackup,
      stopping: stopped || stopping(), lockState: probe, persistenceError: persistenceFault || storageFault || null };
  }
  function backupContext() {
    return { dataDir, source: sourceIdentity() };
  }
  function verifiedBackupStatus() {
    try {
      const file = path.join(authorityDir, "verified-backup.json");
      if (!optional(file)) return { available: false, reason: "请先在当前资料位置完成一次备份" };
      const saved = readJSON(file);
      if (saved.schema !== 1 || saved.owner !== OWNER || !HASH.test(saved.fingerprint || "") ||
          !Number.isFinite(saved.completedAt) || JSON.stringify(saved.context) !== JSON.stringify(backupContext())) {
        return { available: false, reason: "资料位置或内核版本已变化，请重新备份" };
      }
      basename(saved.name);
      return { available: true, name: saved.name, completedAt: saved.completedAt, reason: "" };
    } catch { return { available: false, reason: "备份凭据无法核实，请重新备份" }; }
  }
  async function requireVerifiedBackup() {
    locations();
    const summary = verifiedBackupStatus();
    if (!summary.available) throw fail("verified-backup-required", summary.reason);
    const saved = readJSON(path.join(authorityDir, "verified-backup.json"));
    const file = archivePath(saved.name), stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || (await metadata(file, saved.name, stat))?.sha256 !== saved.fingerprint ||
        JSON.stringify(saved.context) !== JSON.stringify(backupContext())) {
      throw fail("verified-backup-invalid", "备份文件已变化或无法校验，请重新完成备份");
    }
    return saved;
  }
  function status() { return { ...maintenanceStatus(), runtime: runtimeStatus(), verifiedBackup: verifiedBackupStatus() }; }
  function checkSignal(ctx) {
    if (stopped || stopping() || ctx.controller.signal.aborted) throw fail("interrupted", "操作已中断，服务不会自动启动");
  }
  function stage(ctx, name, extra = {}) {
    checkSignal(ctx); Object.assign(job, extra, { stage: name }); save();
  }
  const secrets = new Set();
  function redact(text, limit = 1000) {
    let result = String(text).replace(/\x1b\[[0-9;]*m/g, "");
    for (const secret of secrets) result = result.split(secret).join("[redacted]");
    return result.replace(/((?:token|password|api[_-]?key|secret|authorization)\s*[:=]\s*)\S+/gi, "$1[redacted]")
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, "$1[redacted]@").slice(0, limit);
  }
  async function execute(ctx, command) {
    checkSignal(ctx);
    for (const [k, v] of Object.entries(command.env || {})) if (/token|password|secret|api.?key/i.test(k) && typeof v === "string" && v.length > 3) secrets.add(v);
    const lines = [];
    const accept = line => {
      lines.push(String(line));
      if (lines.length > 10000) throw fail("output-limit");
      job.output = [...job.output.split("\n"), redact(line)].slice(-200).join("\n");
    };
    let result;
    try {
      result = await run(command.executable, command.args, { cwd: command.cwd,
        env: { ...command.env, FNOS_BACKUP_JOB_TOKEN: ctx.held.token }, signal: ctx.controller.signal,
        timeoutMs: 6 * 60 * 60 * 1000, maxBuffer: 16 * 1024 * 1024, onLine: accept });
      if (!lines.length && result?.stdout) for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) accept(line);
      if (result?.code !== undefined && result.code !== 0) throw fail("process-exit", "官方命令未正常结束");
      checkSignal(ctx);
    } catch (e) {
      if (e.code === "process-cleanup") ctx.retainLock = true;
      e.lines = lines; throw e;
    }
    return lines;
  }
  function command(args) {
    let c = runtime.command(args);
    if (!c?.executable || !Array.isArray(c.args) || !path.isAbsolute(c.cwd || "")) throw fail("kernel-unavailable");
    const sourcePath = runtimeStatus().sourcePath;
    if (c.selected?.root && sourcePath && path.resolve(c.selected.root) !== path.resolve(sourcePath)) {
      throw fail("kernel-source-mismatch", "命令使用的源码和检查到的源码不是同一份，请先重建运行环境");
    }
    const helper = path.join(HERE, "backup-kernel.py");
    // Preserve the existing runtime's chosen executable, cwd, environment and
    // official launcher bootstrap. The wrapper only defers service restart.
    if (c.args[0] === "-m" && c.args[1] === "hermes_cli.main") c.args = [helper, ...args];
    else if (JSON.stringify(c.args) === JSON.stringify(args)) {
      // The source launcher starts Python isolated (-I) and drops PYTHONPATH, so the
      // adapter linked into the checkout is the only way it can reach this helper.
      try { c = runtime.command(args, { helper: "backup-kernel", selected: c.selected }); }
      catch { throw fail("kernel-command-unsupported", "当前内核缺少应用适配入口，请先重建运行环境"); }
      if (JSON.stringify(c.args) !== JSON.stringify(["--run-module", "fnos_app_runtime", "backup-kernel", ...args])) {
        throw fail("kernel-command-unsupported", "无法安全适配当前官方内核命令，请先重建匹配源码");
      }
    } else throw fail("kernel-command-unsupported", "无法安全适配当前官方内核命令，请先重建匹配源码");
    c.env = { ...c.env, PYTHONPATH: [HERE, c.env?.PYTHONPATH].filter(Boolean).join(path.delimiter),
      HOME: dataDir, USERPROFILE: dataDir, HERMES_HOME: dataDir,
      PYTHONDONTWRITEBYTECODE: "1", FNOS_BACKUP_USER_LAYOUT: userLayout ? "1" : "0",
      FNOS_BACKUP_PROTECTED_PATHS: JSON.stringify([...protectedSet]) };
    return c;
  }
  async function helper(ctx, operation, spec) {
    checkSignal(ctx);
    const request = path.join(paths.stateDir, `backup-${randomUUID()}.request`);
    saveJSON(request, { dataDir, stateDir: paths.stateDir, protectedPaths: [...protectedSet], userLayout, ...spec }, true);
    let stdout = "", detail = "";
    try {
      // Isolated system Python; NEVER runtime.command(), PYTHONPATH or a venv.
      const result = await run(process.platform === "win32" ? "python.exe" : "/usr/bin/python3",
        ["-I", "-B", path.join(HERE, "backup-archive.py"), operation, request],
        { cwd: paths.stateDir, env: { ...process.env, PYTHONIOENCODING: "utf-8", FNOS_BACKUP_JOB_TOKEN: ctx.held.token },
          signal: ctx.controller.signal, timeoutMs: 2 * 60 * 60 * 1000, maxBuffer: 1024 * 1024,
          onLine: (line, stream) => {
            if (stream === "stderr") {
              detail = redact(line);
              job.output = [...job.output.split("\n"), detail].slice(-200).join("\n");
            } else stdout += line + "\n";
          } });
      checkSignal(ctx);
      if (result?.code !== undefined && result.code !== 0) throw fail("archive-invalid", "私有数据 ZIP 工具未正常结束", 400);
      const resultJSON = JSON.parse(stdout || result.stdout);
      if (resultJSON.error) throw fail("archive-invalid", resultJSON.error, 400);
      return resultJSON;
    } catch (e) {
      if (e.code === "process-cleanup") ctx.retainLock = true;
      if (e.code === "process-exit") {
        let error; try { error = JSON.parse(stdout).error; } catch {}
        throw fail("archive-invalid", error || detail || "私有数据 ZIP 工具执行失败", 400);
      }
      throw e;
    } finally {
      try { fs.unlinkSync(request); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  function sourceIdentity() {
    let root;
    try { root = runtime.resolve({ sourceOnly: true })?.root; } catch {}
    if (root) for (const file of ["install-stamp.json", ".fnos-runtime.json"]) {
      try {
        const { displayVersion, baseVersion, tag, commit } = readJSON(path.join(root, file));
        const version = displayVersion || baseVersion || tag;
        if (typeof version === "string" && VERSION.test(version)) {
          return { version, commit: typeof commit === "string" && COMMIT.test(commit) ? commit : null };
        }
      } catch {}
    }
    return { version: null, commit: null };
  }
  function receiptKey(create = false) {
    const file = path.join(paths.stateDir, "backup-sidecar-key.json");
    if (!optional(file)) {
      if (!create) return null;
      saveJSON(file, { schema: 1, owner: OWNER, key: randomBytes(32).toString("hex") }, true);
    }
    const saved = readJSON(file, 1024);
    if (saved.schema !== 1 || saved.owner !== OWNER || !HASH.test(saved.key || "") || Object.keys(saved).length !== 3) throw fail("sidecar-key-invalid");
    return Buffer.from(saved.key, "hex");
  }
  function validSidecar(s, name, size) {
    const keys = [...SIDECAR_FIELDS, "signature"];
    return s && Object.keys(s).length === keys.length && keys.every(k => Object.hasOwn(s, k)) && Number.isFinite(s.createdAt) && HASH.test(s.signature || "") &&
      s.schema === 1 && s.owner === OWNER && s.name === name && s.format === FORMAT && s.size === size &&
      HASH.test(s.sha256 || "") && (s.version === null || VERSION.test(s.version || "")) &&
      (s.commit === null || COMMIT.test(s.commit || "")) && typeof s.complete === "boolean" &&
      ["crc32+sha256", null].includes(s.integrity) && Number.isSafeInteger(s.entries) && s.entries >= 0 &&
      (!s.complete || (s.integrity === "crc32+sha256" && s.entries > 0));
  }
  async function metadata(file, name, stat, verifyHash = true) {
    let s;
    try { s = readJSON(`${file}.json`, 16384); } catch { return null; }
    try {
      if (!validSidecar(s, name, stat.size)) return null;
      const key = receiptKey();
      // A matching ZIP hash alone does not authenticate version/completeness.
      // Receipts imported without this installation's persistent key are legacy
      // unknown, not trusted JSON claims, and always require preflight.
      if (!key || !timingSafeEqual(Buffer.from(s.signature, "hex"), Buffer.from(sign(s, key), "hex")) || verifyHash && await sha256(file, stat) !== s.sha256) return null;
      return s;
    } catch (e) { if (e.code === "EACCES") throw e; return null; }
  }
  function archivePath(name) {
    basename(name);
    const file = path.join(paths.backupDir, name);
    directory(paths.root); directory(paths.backupDir);
    let current = paths.backupDir;
    for (const part of name.split("/").slice(0, -1)) { current = path.join(current, part); directory(current); }
    return file;
  }
  async function list({ ordinaryOnly = false } = {}) {
    const p = locations(); directory(p.root);
    if (!optional(p.backupDir)) return [];
    directory(p.backupDir);
    const result = [], folders = [""];
    for (const year of fs.readdirSync(p.backupDir, { withFileTypes: true })) {
      if (!year.isDirectory() || !/^[0-9]{4}$/.test(year.name)) continue;
      directory(path.join(p.backupDir, year.name));
      for (const month of fs.readdirSync(path.join(p.backupDir, year.name), { withFileTypes: true })) {
        if (month.isDirectory() && /^(0[1-9]|1[0-2])$/.test(month.name)) folders.push(`${year.name}/${month.name}`);
      }
    }
    for (const folder of folders) {
      const dir = path.join(p.backupDir, folder); directory(dir);
      for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const name = folder ? `${folder}/${entry.name}` : entry.name;
        try { basename(name); } catch { continue; }
        if (ordinaryOnly && !ORDINARY_BACKUP.test(name)) continue;
        const file = archivePath(name), stat = await fs.promises.lstat(file);
        if (!stat.isFile() || stat.nlink !== 1) continue;
        const s = await metadata(file, name, stat, !ordinaryOnly);
        if (ordinaryOnly && s?.complete !== true) continue;
        result.push({ name, size: stat.size, modifiedAt: ordinaryOnly ? s.createdAt : Math.round(stat.mtimeMs), fingerprint: s?.sha256 || await sha256(file),
          version: s?.version || "unknown", complete: s ? s.complete : "unknown", commit: s?.commit || null, preflightRequired: true });
      }
    }
    return result.sort((a, b) => b.modifiedAt - a.modifiedAt || a.name.localeCompare(b.name));
  }
  async function privateBackup(ctx, safety = false) {
    stage(ctx, safety ? "safety-backup" : "backing-up");
    const now = new Date(), folder = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}`;
    let parent = paths.backupDir;
    for (const part of folder.split("/")) {
      parent = path.join(parent, part);
      if (!optional(parent)) fs.mkdirSync(parent, { mode: 0o700 });
      directory(parent);
    }
    const name = `${folder}/hermes-backup-${safety ? "safety" : "data"}-${Date.now()}-${randomUUID()}.zip`, file = archivePath(name);
    if (optional(file)) throw fail("backup-exists");
    const identity = sourceIdentity(), createdAt = Date.now();
    const pending = `${file}.part`;
    ctx.temporary.push(pending);
    const created = await helper(ctx, "create", { archive: pending });
    checkSignal(ctx);
    const stat = optional(pending);
    if (!stat?.isFile() || stat.nlink !== 1) throw fail("backup-missing", "未生成可验证的私有数据 ZIP");
    if (!safety) stage(ctx, "verifying");
    const checked = await helper(ctx, "inspect", { archive: pending, snapshot: true });
    if (!Number.isSafeInteger(created?.files) || created.files <= 0 || created.files !== checked.entries || checked.filtered !== 0) {
      throw fail("backup-incomplete", "备份未通过文件数量或范围检查，未发布 ZIP");
    }
    const lines = [`私有数据备份完成：${created.files} 个文件`];
    if (created.skipped) lines.push(`已跳过 ${created.skipped} 个链接或特殊文件`);
    if (created.changed) lines.push(`${created.changed} 个文件备份时仍在写入，已按读取时的内容保存`);
    if (created.vanished) lines.push(`${created.vanished} 个文件在备份过程中被删除，未纳入`);
    job.output = [...job.output.split("\n"), ...lines].slice(-200).join("\n");
    const sidecar = { schema: 1, owner: OWNER, format: FORMAT, name, size: checked.size,
      sha256: checked.sha256, ...identity, complete: true,
      integrity: checked.integrity, entries: checked.entries, createdAt };
    fs.linkSync(pending, file); fs.unlinkSync(pending); syncDir(path.dirname(file));
    sidecar.signature = sign(sidecar, receiptKey(true));
    saveJSON(`${file}.json`, sidecar, true);
    try {
      await inventory.record({ name, createdAt, completedAt: Date.now(), version: identity.version,
        complete: true, sha256: sidecar.sha256, command: `私有数据 ZIP 备份 ${JSON.stringify(dataDir)} → ${JSON.stringify(file)}`,
        log: lines.join("\n") }, { token: ctx.held.token, signal: ctx.controller.signal });
    } catch (error) {
      if (error.code === "process-cleanup") ctx.retainLock = true;
      throw error;
    }
    checkSignal(ctx);
    if (safety) { job.safetyBackup = name; save(); }
    else { job.backup = name; ctx.backupSize = checked.size;
      ctx.verifiedBackup = { schema: 1, owner: OWNER, name, fingerprint: sidecar.sha256,
        context: ctx.backupContext, completedAt: Date.now() }; }
    return name;
  }
  async function retainBackups(ctx, keep) {
    stage(ctx, "retaining", { retention: { ...job.retention, state: "running" } });
    try {
      const candidates = await list({ ordinaryOnly: true });
      checkSignal(ctx);
      const current = candidates.find(item => item.name === job.backup);
      if (!current) throw fail("retention-unverified", "新备份记录无法核实，未清理旧备份");
      const previous = candidates.filter(item => item !== current);
      const older = previous.slice(keep - 1);
      if (older.length) {
        for (const item of [current, ...previous.slice(0, keep - 1)]) {
          checkSignal(ctx);
          const file = archivePath(item.name), stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.nlink !== 1 || (await metadata(file, item.name, stat))?.sha256 !== item.fingerprint) {
            throw fail("retention-unverified", "拟保留的备份未通过校验，未清理旧备份");
          }
        }
      }
      for (const item of older.reverse()) {
        checkSignal(ctx);
        const result = await inventory.remove({ name: item.name, fingerprint: item.fingerprint, confirm: true },
          { token: ctx.held.token, signal: ctx.controller.signal });
        if (result?.deleted !== true || result.name !== item.name) throw fail("retention-unverified", "旧备份删除结果无法核实");
        job.retention.deleted++;
        job.retention.lastDeleted = item.name;
        save();
        checkSignal(ctx);
      }
      job.retention.state = "succeeded";
      save();
    } catch (error) {
      if (error.code === "process-cleanup") ctx.retainLock = true;
      job.retention.state = "failed";
      throw fail(error.code || "retention-failed", `新备份已校验并保留，但旧备份清理未完成：${error.message || error.code}`);
    }
  }
  async function pause(ctx) {
    stage(ctx, "pausing", { recoveryRequired: true });
    const snapshot = await maintenance.pause({ signal: ctx.controller.signal });
    if (!snapshot || typeof snapshot !== "object") throw fail("pause-failed", "未获得服务暂停凭据");
    ctx.paused = true;
    job.serviceSnapshot ||= snapshot;
    save(); checkSignal(ctx);
  }
  async function resume(ctx) {
    stage(ctx, "resuming");
    const snapshot = { ...job.serviceSnapshot };
    if (readWebappEnabled && !snapshot.kernelMissing) {
      const value = await readWebappEnabled();
      if (typeof value !== "boolean") throw fail("webapp-state-invalid");
      snapshot.webappEnabled = value;
    }
    checkSignal(ctx);
    await maintenance.resume(snapshot, { signal: ctx.controller.signal });
    ctx.paused = false;
    checkSignal(ctx);
  }
  async function restore(ctx, name, fingerprint) {
    stage(ctx, "preflight");
    const file = archivePath(name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw fail("archive-invalid");
    const s = await metadata(file, name, stat), identity = sourceIdentity();
    if (s?.complete === false) throw fail("backup-incomplete", "该备份已记录为不完整，拒绝导入");
    const versionChanged = s?.version && identity.version && s.version.replace(/^v/, "") !== identity.version.replace(/^v/, "") ||
      s?.commit && identity.commit && s.commit !== identity.commit;
    job.versionWarning = versionChanged ? "备份来自不同内核版本，按当前官方导入命令恢复私有数据；不会切换源码或运行环境" :
      !s?.version || !identity.version || !s?.commit || !identity.commit ? "unknown：版本无法完全核实，已要求明确确认并进行 ZIP 预检" : null;
    const filtered = path.join(paths.stateDir, `backup-${randomUUID()}.zip`);
    ctx.temporary.push(filtered);
    const checked = await helper(ctx, "filter", { archive: file, output: filtered });
    if (s && checked.sha256 !== s.sha256) throw fail("archive-changed", "备份在版本校验后发生变化");
    if (fingerprint !== undefined && checked.sha256 !== fingerprint) throw fail("archive-changed", "备份内容已变化，请重新读取详情后确认恢复");
    job.archive = { name, sha256: checked.sha256, filteredSha256: checked.filteredSha256, filtered: checked.filtered, files: checked.files };
    // Resolve the command before stopping anything, but do not execute it yet.
    const importCommand = command(["import", filtered, "--force"]);
    await pause(ctx);
    stage(ctx, "database-backup");
    job.stateDatabaseBackup = await helper(ctx, "snapshot-db", { id: job.id });
    save();
    if (job.stateDatabaseBackup.path) report(`恢复前数据库已独立保留：${job.stateDatabaseBackup.path}`);
    await privateBackup(ctx, true);
    // Persist recoverable bytes and hashes. A mismatch is FAILURE, never a
    // best-effort post-import rewrite that masks a protection breach.
    const guardPaths = [...new Set([...DEFAULT_PROTECTED, ...protectedPaths])];
    const receipt = path.join(paths.stateDir, `backup-${job.id}.protected.json`);
    job.protection = { receipt: path.basename(receipt), paths: guardPaths }; save();
    // Re-check live destination links after the safety backup and immediately
    // before import. The private ZIP cannot be swapped through the user ZIP.
    const ready = await helper(ctx, "inspect", { archive: filtered });
    if (ready.sha256 !== checked.filteredSha256 || ready.filtered !== 0) throw fail("archive-changed");
    stage(ctx, "importing", { dataMayBePartial: true });
    await helper(ctx, "guard", { guardPaths, receipt });
    let lines, importError;
    try { lines = await execute(ctx, importCommand); } catch (e) { importError = e; }
    const guard = await helper(ctx, "verify", { guardPaths, receipt });
    job.protectedFailed = guard.protectedFailed;
    if (guard.protectedFailed.length) throw fail("protected-failed", "保护文件发生变化，恢复失败；已保留持久保护凭据，服务保持停止");
    if (importError) throw importError;
    const mark = lines.map(line => /^Import complete: (\d+) files? restored\b/.exec(line.trim())).find(Boolean);
    if (!mark || Number(mark[1]) !== checked.files || lines.some(line => /Import incomplete:|Import refused|^Error:/i.test(line.trim()))) {
      throw fail("import-incomplete", "官方导入未确认全部目标成功；可能已恢复部分数据，服务保持停止");
    }
    job.dataMayBePartial = false; save();
    await resume(ctx);
    job.message = "官方数据导入及保护校验完成，已恢复原服务状态";
  }
  async function perform(ctx, kind, params) {
    if (kind === "backup") {
      await privateBackup(ctx);
      if (params.keep !== undefined) await retainBackups(ctx, params.keep);
      job.message = params.keep === undefined ? "已经完成数据备份，并校验备份文件" :
        `私有数据备份完成，保留最近 ${params.keep} 份可信普通备份，本次清理 ${job.retention.deleted} 份；旧格式、保险及未知备份未清理`;
      return;
    }
    if (kind === "restore") { await restore(ctx, params.name, params.fingerprint); return; }
    if (kind !== "rebuild") throw fail("operation-invalid", "不支持此操作", 400);
    await requireVerifiedBackup();
    await pause(ctx);
    stage(ctx, "rebuilding");
    await recovery.rebuild({ log: line => { job.output = [...job.output.split("\n"), redact(line)].slice(-200).join("\n"); }, signal: ctx.controller.signal });
    checkSignal(ctx);
    const r = runtimeStatus();
    if (!r.sourceReady || !r.runtimeReady) throw fail("rebuild-incomplete", "重建结束但源码/运行环境仍不可用");
    if (job.dataMayBePartial) throw fail("data-recovery-required", "源码重建完成，但先前部分数据恢复仍需重试恢复或明确确认；未自动导入或启动服务");
    await resume(ctx);
    job.message = "运行环境重建完成；没有导入或回滚用户数据";
  }
  async function finish(ctx, kind, params) {
    if (kind === "backup") report("开始热备份");
    try {
      await perform(ctx, kind, params); checkSignal(ctx);
      Object.assign(job, { state: "succeeded", stage: "done", finishedAt: Date.now(), error: "", recoveryRequired: false });
      save();
      if (ctx.verifiedBackup) {
        if (JSON.stringify(ctx.verifiedBackup.context) !== JSON.stringify(backupContext())) throw fail("backup-context-changed", "备份期间资料位置或内核版本发生变化，请重新备份");
        saveJSON(path.join(authorityDir, "verified-backup.json"), ctx.verifiedBackup);
      }
    } catch (e) {
      const interrupted = stopped || stopping() || ctx.controller.signal.aborted;
      // 没有暂停过服务的任务被打断不留暂停；其余任务被打断后要先核查。
      const hot = keepsServices(kind);
      Object.assign(job, { failedStage: job.stage, state: interrupted ? "interrupted" : "failed", stage: interrupted ? "interrupted" : "failed",
        finishedAt: Date.now(), message: "",
        error: hot && interrupted ? interruptedNote() : redact(e.message || e.code || "操作失败"),
        errorCode: e.code || "operation-failed",
        recoveryRequired: Boolean((interrupted && !hot) || ctx.paused || ctx.previousGate || job.dataMayBePartial || e.recoveryRequired || ctx.retainLock) });
      try { save(); } catch (writeError) {
        persistenceFault = writeError.code || "state-write-failed";
        job.recoveryRequired = true; ctx.retainLock = true;
        report(`state persistence failed: ${persistenceFault}`);
      }
    } finally {
      // Existing maintenance.resume(null) only releases its in-memory active
      // flag. NEVER hand it the previous running snapshot after failure.
      function finalizationFailed(code) {
        job.recoveryRequired = true; ctx.retainLock = true;
        if (job.state === "succeeded") Object.assign(job, { state: "failed", stage: "failed", message: "", errorCode: code,
          error: "任务收尾未完成，持久门禁已保留；不宣称恢复成功", finishedAt: Date.now() });
        try { save(); } catch { persistenceFault = code; }
      }
      if (ctx.paused && !ctx.retainLock) {
        try { await maintenance.resume(null, { signal: ctx.controller.signal }); }
        catch { finalizationFailed("maintenance-release-failed"); }
      }
      for (const file of ctx.retainLock ? [] : ctx.temporary) {
        try { if (optional(file)) fs.unlinkSync(file); }
        catch {
          // 普通备份留下的半成品 ZIP 不影响服务和数据，只记日志。
          if (kind === "backup") report(`temporary backup file left behind: ${path.basename(file)}`);
          else finalizationFailed("temporary-cleanup-failed");
        }
      }
      if (!ctx.retainLock) {
        try { ctx.held.release(); } catch { finalizationFailed("lock-release-failed"); }
      }
      active = null;
      if (kind === "backup") report(job.state === "succeeded"
        ? `热备份结束，本次备份大小 ${sizeText(ctx.backupSize)}`
        : `热备份结束，${job.state === "interrupted" ? "已中断" : "失败"}：${job.error}`);
    }
  }
  async function start(kind, params = {}) {
    if (!["backup", "restore", "rebuild"].includes(kind)) throw fail("operation-invalid", "不支持此操作", 400);
    if (params.confirm !== true) throw fail("confirmation-required", "必须明确确认操作", 400);
    if (Object.hasOwn(params, "keep") && (kind !== "backup" || !Number.isSafeInteger(params.keep) || params.keep < 1 || params.keep > 100000)) {
      throw fail("retention-invalid", "保留份数只用于普通备份，须为 1 至 100000 的整数", 400);
    }
    params = { ...params };
    if (kind === "rebuild") await requireVerifiedBackup();
    if (kind === "restore") basename(params.name);
    if (stopped || stopping()) throw fail("shutting-down", "服务正在关闭", 503);
    const before = kind === "backup" ? maintenanceStatus() : status();
    if (storageFault || !before.storage.available) throw fail("storage-unavailable", "共享存储不可用", 503);
    if (before.busy) throw fail("operation-busy", "已有操作或未确认结束的写入进程");
    if (persistenceFault) throw fail("state-unavailable", "持久状态不可安全写入，保留停服门禁");
    if (updateBusy()) throw fail("update-busy", "更新正在运行");
    if (keepsServices(kind) && before.recoveryRequired) throw fail("recovery-required", "请先恢复、重建或明确确认中断状态");
    if (kind === "restore" && (!before.runtime.sourceReady || !before.runtime.runtimeReady)) {
      throw fail("kernel-missing", "恢复需要可用的内核运行环境，请先重建；仍可备份、查看和删除私有数据备份");
    }
    locations(true);
    initialize(); migrateLegacy();
    if (["live", "unknown"].includes(legacyProbe)) throw fail("operation-busy");
    const held = lock.acquire();
    let ctx;
    try {
      load();
      if (job?.state === "running") { job.state = "interrupted"; if (!keepsServices(job.kind)) job.recoveryRequired = true; save(); }
      if (keepsServices(kind) && job?.recoveryRequired) throw fail("recovery-required");
      ctx = { held, controller: new AbortController(), previousGate: Boolean(job?.recoveryRequired), temporary: [], paused: false, retainLock: false,
        ...(kind === "backup" ? { backupContext: backupContext() } : {}) };
      const previous = job;
      job = { id: randomUUID(), kind, state: "running", stage: "queued", startedAt: Date.now(), finishedAt: null,
        output: "", message: "", error: "", recoveryRequired: Boolean(previous?.recoveryRequired),
        dataMayBePartial: Boolean(previous?.recoveryRequired && previous?.dataMayBePartial),
        serviceSnapshot: previous?.recoveryRequired ? previous.serviceSnapshot || null : null,
        ...(params.keep === undefined ? {} : { retention: { keep: params.keep, state: "pending", deleted: 0 } }) };
      save(); active = ctx;
      // Reservation is visible before any await; updateBusy must reciprocate.
      if (updateBusy()) throw fail("update-busy");
      ctx.done = Promise.resolve().then(() => finish(ctx, kind, params));
      return { id: job.id };
    } catch (e) {
      active = null;
      if (ctx) { job.state = "failed"; job.error = redact(e.message); job.finishedAt = Date.now(); }
      try { if (ctx) save(); held.release(); }
      catch { persistenceFault = "state-write-failed"; if (job) job.recoveryRequired = true; }
      throw e;
    }
  }
  async function acknowledge({ confirm } = {}) {
    if (confirm !== true) throw fail("confirmation-required", "必须明确确认只解除停服门禁，不代表数据已恢复", 400);
    if (stopped || stopping()) throw fail("shutting-down");
    const s = status();
    if (s.busy || updateBusy()) throw fail("operation-busy");
    if (persistenceFault) throw fail("state-unavailable");
    if (!job || !["failed", "interrupted"].includes(job.state)) throw fail("nothing-to-acknowledge");
    const held = lock.acquire();
    try {
      load();
      if (!job || !["failed", "interrupted"].includes(job.state)) throw fail("nothing-to-acknowledge");
      job.recoveryRequired = false;
      job.acknowledgedAt = Date.now();
      job.message = "用户仅确认解除停服门禁；未验证、恢复或回滚任何数据";
      save();
    } catch (e) { if (job) job.recoveryRequired = true; throw e; }
    finally { held.release(); }
    return status();
  }
  // 只收起“上次任务”的显示记录；备份文件和已核验的备份都不动。
  async function clearRecord({ confirm } = {}) {
    if (confirm !== true) throw fail("confirmation-required", "请先确认此操作", 400);
    if (stopped || stopping()) throw fail("shutting-down", "服务正在关闭");
    const before = maintenanceStatus();
    if (before.busy) throw fail("operation-busy", "还有任务在进行，结束后再清除记录");
    if (before.recoveryRequired) throw fail("recovery-required", "请先处理维护暂停，再清除记录");
    if (!job) return status();
    const held = lock.acquire();
    try {
      load();
      if (job?.state === "running" || job?.recoveryRequired) throw fail("recovery-required", "请先处理未完成的任务，再清除记录");
      job = null;
      save();
    } finally { held.release(); }
    return status();
  }
  function reserve(owner) {
    const before = maintenanceStatus();
    if (stopped || stopping()) throw fail("shutting-down", "服务正在关闭", 503);
    if (before.busy || before.recoveryRequired) throw fail("operation-busy", "请先完成备份恢复任务并处理暂停");
    initialize(); migrateLegacy();
    if (["live", "unknown"].includes(legacyProbe)) throw fail("operation-busy");
    const held = lock.acquire();
    try {
      load();
      if (job?.recoveryRequired || job?.state === "running") throw fail("recovery-required", "请先处理未完成的恢复任务");
    } catch (error) { held.release(); throw error; }
    // 放手（含释放失败、故意留锁）后清掉用途标记，状态回到“持锁者不明，须核查”。
    const mine = { owner, token: held.token,
      forget() { if (reserved === mine) reserved = null; },
      release() { try { held.release(); } finally { mine.forget(); } } };
    reserved = mine;
    return mine;
  }
  async function deleteBackup(params = {}) {
    if (params.confirm !== true || !HASH.test(params.fingerprint || "")) throw fail("confirmation-required", "请选择备份并确认删除", 400);
    basename(params.name);
    if (updateBusy()) throw fail("update-busy", "更新正在运行，不能删除备份");
    const held = reserve("delete"), controller = new AbortController();
    const operation = { controller, done: null };
    deleting = operation;
    operation.done = Promise.resolve().then(async () => {
      let retainLock = false;
      try {
        locations(); archivePath(params.name);
        return await inventory.remove(params, { token: held.token, signal: controller.signal });
      } catch (error) {
        retainLock = error.code === "process-cleanup";
        throw error;
      } finally {
        try { if (retainLock) held.forget(); else held.release(); }
        finally { deleting = null; }
      }
    });
    return operation.done;
  }
  async function shutdown() {
    stopped = true;
    if (deleting) {
      deleting.controller.abort();
      try { await deleting.done; } catch {}
    }
    if (active) { active.controller.abort(); await active.done; }
    return status();
  }
  refresh();
  return { status, maintenanceStatus, list, reserveUpdate: () => reserve("update"), details: params => inventory.details(params),
    deleteBackup, startBackup: params => start("backup", params), startRestore: params => start("restore", params),
    startRebuild: params => start("rebuild", params), requireVerifiedBackup,
    busy: () => maintenanceStatus().busy, shutdown, acknowledge, clearRecord };
}
