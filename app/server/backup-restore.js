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
const SIDECAR_FIELDS = ["schema", "owner", "format", "name", "size", "sha256", "version", "commit", "complete", "integrity", "entries", "createdAt"];
const sign = (sidecar, key) => createHmac("sha256", key).update(JSON.stringify(SIDECAR_FIELDS.map(k => sidecar[k]))).digest("hex");
const DEFAULT_PROTECTED = [".monitor_token", "monitor.token", "dashboard.token", "webapp.token",
  "active.json", "source.json", "runtime.json", "selection.json", ".runtime-recovery.json",
  "source-selection.json", "runtime-selection.json", "install-stamp.json", ".backup-state"];
const inside = (root, file) => { const rel = path.relative(root, file); return !rel || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel)); };
const basename = backupName;
async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
const copy = value => JSON.parse(JSON.stringify(value));

/**
 * Service-only API; no HTTP routes or shared-storage implementation.
 * updateBusy must be a synchronous reservation probe. The update coordinator
 * must reciprocally check busy()/status().recoveryRequired before reserving its
 * slot (same event-loop turn), or share this stateDir lock across processes.
 * maintenance.pause() owns idle checking and stopping Gateway/Dashboard;
 * resume(null) releases its internal reservation WITHOUT starting services.
 */
export function createBackupRestore({ runtime, maintenance, dataDir, storage, recovery,
  run = runKernelProcess, updateBusy = () => false, stopping = () => false,
  readWebappEnabled, log = () => {}, protectedPaths = [],
  inventory = createRecoveryInventory({ dataDir, storage, protectedPaths }) }) {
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
        !["backup", "restore", "rebuild"].includes(j.kind) || !["running", "succeeded", "failed", "interrupted"].includes(j.state) ||
        typeof j.recoveryRequired !== "boolean" || typeof j.stage !== "string" || !Number.isFinite(j.startedAt) ||
        !["output", "message", "error"].every(k => typeof j[k] === "string"))) throw fail("state-invalid");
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
            Object.assign(job, { state: "interrupted", stage: "interrupted", finishedAt: Date.now(), recoveryRequired: true,
              error: "上次操作未完成；服务启动保持阻断，请重试恢复、重建或明确确认", errorCode: "interrupted" });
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
    return { storage: storageStatus(), job: job ? copy(job) : null,
      busy: Boolean(active) || ["live", "unknown"].includes(probe), recoveryRequired, reservation,
      stopping: stopped || stopping(), lockState: probe, persistenceError: persistenceFault || storageFault || null };
  }
  function status() { return { ...maintenanceStatus(), runtime: runtimeStatus() }; }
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
    // official launcher bootstrap. Only the CLI entry is wrapped for two hooks.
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
      PYTHONDONTWRITEBYTECODE: "1", FNOS_BACKUP_PROTECTED_PATHS: JSON.stringify([...protectedSet]) };
    return c;
  }
  async function helper(ctx, operation, spec) {
    checkSignal(ctx);
    const request = path.join(paths.stateDir, `backup-${randomUUID()}.request`);
    saveJSON(request, { dataDir, stateDir: paths.stateDir, protectedPaths: [...protectedSet], ...spec }, true);
    let stdout = "";
    try {
      // Isolated system Python; NEVER runtime.command(), PYTHONPATH or a venv.
      const result = await runKernelProcess(process.platform === "win32" ? "python.exe" : "/usr/bin/python3",
        ["-I", "-B", path.join(HERE, "backup-archive.py"), operation, request],
        { cwd: paths.stateDir, env: { ...process.env, PYTHONIOENCODING: "utf-8", FNOS_BACKUP_JOB_TOKEN: ctx.held.token },
          signal: ctx.controller.signal, timeoutMs: 2 * 60 * 60 * 1000, maxBuffer: 1024 * 1024,
          onLine: line => { stdout += line + "\n"; } });
      checkSignal(ctx);
      const resultJSON = JSON.parse(stdout || result.stdout);
      if (resultJSON.error) throw fail("archive-invalid", resultJSON.error, 400);
      return resultJSON;
    } catch (e) {
      if (e.code === "process-cleanup") ctx.retainLock = true;
      if (e.code === "process-exit") {
        let detail; try { detail = JSON.parse(stdout).error; } catch {}
        throw fail("archive-invalid", detail || "ZIP 预检或保护凭据写入失败", 400);
      }
      throw e;
    } finally { fs.unlinkSync(request); }
  }
  function sourceIdentity() {
    const r = runtimeStatus(), v = r.version;
    const version = typeof v === "string" ? v : v?.version || v?.tag;
    let commit = r.commit || v?.commit || null;
    if (!COMMIT.test(commit || "") && r.sourcePath && path.isAbsolute(r.sourcePath)) {
      try {
        const stamp = readJSON(path.join(r.sourcePath, "install-stamp.json"));
        const tag = stamp.displayVersion || stamp.baseVersion;
        if (typeof tag === "string" && tag.replace(/^v/, "") === String(version).replace(/^v/, "") && COMMIT.test(stamp.commit || "")) commit = stamp.commit;
      } catch {}
      try {
        const receipt = readJSON(path.join(r.sourcePath, ".fnos-runtime.json"));
        if (!COMMIT.test(commit || "") && receipt.schema === 1 && receipt.owner === "fnos-hermes-prepare-runtime-v1") commit = receipt.commit;
      } catch {}
      if (!COMMIT.test(commit || "")) {
        try {
          let head = fs.readFileSync(path.join(r.sourcePath, ".git", "HEAD"), "utf8").trim();
          if (/^ref: refs\/[\w./-]+$/.test(head) && !head.includes("..")) head = fs.readFileSync(path.join(r.sourcePath, ".git", head.slice(5)), "utf8").trim();
          commit = head;
        } catch {}
      }
    }
    return { version: VERSION.test(version || "") ? version : null, commit: COMMIT.test(commit || "") ? commit : null };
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
  async function metadata(file, name, stat) {
    try {
      const s = readJSON(`${file}.json`, 16384);
      if (!validSidecar(s, name, stat.size)) return null;
      const key = receiptKey();
      // A matching ZIP hash alone does not authenticate version/completeness.
      // Receipts imported without this installation's persistent key are legacy
      // unknown, not trusted JSON claims, and always require preflight.
      if (!key || !timingSafeEqual(Buffer.from(s.signature, "hex"), Buffer.from(sign(s, key), "hex")) || await sha256(file) !== s.sha256) return null;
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
  async function list() {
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
        const file = archivePath(name), stat = await fs.promises.lstat(file);
        if (!stat.isFile() || stat.nlink !== 1) continue;
        const s = await metadata(file, name, stat);
        result.push({ name, size: stat.size, modifiedAt: Math.round(stat.mtimeMs), fingerprint: s?.sha256 || await sha256(file),
          version: s?.version || "unknown", complete: s ? s.complete : "unknown", commit: s?.commit || null, preflightRequired: true });
      }
    }
    return result.sort((a, b) => b.modifiedAt - a.modifiedAt || a.name.localeCompare(b.name));
  }
  async function officialBackup(ctx, safety = false) {
    stage(ctx, safety ? "safety-backup" : "backing-up");
    const now = new Date(), folder = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}`;
    let parent = paths.backupDir;
    for (const part of folder.split("/")) {
      parent = path.join(parent, part);
      if (!optional(parent)) fs.mkdirSync(parent, { mode: 0o700 });
      directory(parent);
    }
    const name = `${folder}/hermes-backup-${Date.now()}-${randomUUID()}.zip`, file = archivePath(name);
    if (optional(file)) throw fail("backup-exists");
    const identity = sourceIdentity(), createdAt = Date.now();
    let lines = [], commandError = null;
    try { lines = await execute(ctx, command(["backup", "-o", file, "--keep", "0"])); }
    catch (e) { commandError = e; lines = e.lines || []; }
    checkSignal(ctx);
    const stat = optional(file);
    if (!stat?.isFile() || stat.nlink !== 1) throw commandError || fail("backup-missing", "官方命令未生成可验证的 ZIP，未执行恢复");
    let checked = null, checkError;
    if (!safety) stage(ctx, "verifying");
    try { checked = await helper(ctx, "inspect", { archive: file }); } catch (e) { checkError = e; }
    const completeLine = lines.find(line => /^Backup complete: /.test(line.trim()));
    const count = lines.map(line => /^\s*Files:\s*(\d+)\s*$/.exec(line)).find(Boolean);
    const scan = lines.map(line => /^Backing up (\d+) files \.\.\.$/.exec(line.trim())).find(Boolean);
    const complete = !commandError && !checkError && Boolean(completeLine) &&
      path.resolve(completeLine.trim().slice("Backup complete: ".length)) === file &&
      !lines.some(line => /Backup incomplete:|Archive kept, but|Error:/i.test(line)) &&
      Boolean(count && scan) && Number(count[1]) === Number(scan[1]) && Number(count[1]) === checked.entries && checked.filtered === 0;
    const sidecar = { schema: 1, owner: OWNER, format: FORMAT, name, size: stat.size,
      sha256: checked?.sha256 || await sha256(file), ...identity, complete,
      integrity: checked?.integrity || null, entries: checked?.entries || 0, createdAt: Date.now() };
    sidecar.signature = sign(sidecar, receiptKey(true));
    saveJSON(`${file}.json`, sidecar, true); syncDir(path.dirname(file));
    await inventory.record({ name, createdAt, completedAt: Date.now(), version: identity.version,
      complete, sha256: sidecar.sha256, command: `hermes backup -o ${JSON.stringify(file)} --keep 0`,
      log: lines.map(line => redact(line, Infinity)).join("\n") });
    if (!complete) throw commandError || checkError || fail("backup-incomplete", "备份未通过完整性/文件数量检查，ZIP 已保留，未执行恢复");
    if (safety) { job.safetyBackup = name; save(); }
    else job.backup = name;
    return name;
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
    if (s?.version && identity.version && s.version.replace(/^v/, "") !== identity.version.replace(/^v/, "") ||
        s?.commit && identity.commit && s.commit !== identity.commit) {
      throw fail("version-mismatch", "备份版本/commit 与当前源码不匹配；请准备对应源码后重试，不会自动升级内核");
    }
    job.versionWarning = !s?.version || !identity.version || !s?.commit || !identity.commit ? "unknown：版本无法完全核实，已要求明确确认并进行 ZIP 预检" : null;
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
    await officialBackup(ctx, true);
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
    if (kind === "backup") { await officialBackup(ctx); job.message = "官方备份完成，ZIP 已校验并保留，不自动删除旧备份"; return; }
    if (kind === "restore") { await restore(ctx, params.name, params.fingerprint); return; }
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
    try {
      await perform(ctx, kind, params); checkSignal(ctx);
      Object.assign(job, { state: "succeeded", stage: "done", finishedAt: Date.now(), error: "", recoveryRequired: false });
      save();
    } catch (e) {
      const interrupted = stopped || stopping() || ctx.controller.signal.aborted;
      Object.assign(job, { failedStage: job.stage, state: interrupted ? "interrupted" : "failed", stage: interrupted ? "interrupted" : "failed",
        finishedAt: Date.now(), message: "", error: redact(e.message || e.code || "操作失败"), errorCode: e.code || "operation-failed",
        recoveryRequired: Boolean(interrupted || ctx.paused || ctx.previousGate || job.dataMayBePartial || e.recoveryRequired || ctx.retainLock) });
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
      for (const file of ctx.temporary) {
        try { if (optional(file)) fs.unlinkSync(file); }
        catch { finalizationFailed("temporary-cleanup-failed"); }
      }
      if (!ctx.retainLock) {
        try { ctx.held.release(); } catch { finalizationFailed("lock-release-failed"); }
      }
      active = null;
    }
  }
  async function start(kind, params = {}) {
    if (params.confirm !== true) throw fail("confirmation-required", "必须明确确认操作", 400);
    if (kind === "restore") basename(params.name);
    if (stopped || stopping()) throw fail("shutting-down", "服务正在关闭", 503);
    const before = status();
    if (storageFault || !before.storage.available) throw fail("storage-unavailable", "共享存储不可用", 503);
    if (before.busy) throw fail("operation-busy", "已有操作或未确认结束的写入进程");
    if (persistenceFault) throw fail("state-unavailable", "持久状态不可安全写入，保留停服门禁");
    if (updateBusy()) throw fail("update-busy", "更新正在运行");
    if (kind === "backup" && before.recoveryRequired) throw fail("recovery-required", "请先恢复、重建或明确确认中断状态");
    if (kind !== "rebuild" && (!before.runtime.sourceReady || !before.runtime.runtimeReady)) {
      throw fail("kernel-missing", "没有健康的匹配内核，请先重建；仍可查询备份列表和状态");
    }
    if (kind !== "rebuild" && String(before.runtime.version || "").replace(/^v/, "") !== "0.23.5") {
      throw fail("backup-kernel-version", "备份与恢复仅支持 Hermes 0.23.5，请先到更新页将内核升级到 0.23.5；仍可查看和删除已有备份", 409);
    }
    locations(true);
    initialize(); migrateLegacy();
    if (["live", "unknown"].includes(legacyProbe)) throw fail("operation-busy");
    const held = lock.acquire();
    let ctx;
    try {
      load();
      if (job?.state === "running") { job.state = "interrupted"; job.recoveryRequired = true; save(); }
      if (kind === "backup" && job?.recoveryRequired) throw fail("recovery-required");
      ctx = { held, controller: new AbortController(), previousGate: Boolean(job?.recoveryRequired), temporary: [], paused: false, retainLock: false };
      const previous = job;
      job = { id: randomUUID(), kind, state: "running", stage: "queued", startedAt: Date.now(), finishedAt: null,
        output: "", message: "", error: "", recoveryRequired: Boolean(previous?.recoveryRequired),
        dataMayBePartial: Boolean(previous?.recoveryRequired && previous?.dataMayBePartial),
        serviceSnapshot: previous?.recoveryRequired ? previous.serviceSnapshot || null : null };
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
    startRebuild: params => start("rebuild", params), busy: () => maintenanceStatus().busy, shutdown, acknowledge };
}
