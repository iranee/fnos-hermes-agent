import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";

const SESSION = randomUUID();
const ACTIVE = new Set();
export const fail = (code, message = code, status = 409) => Object.assign(new Error(message), { code, status });
export function backupName(name) {
  const pieces = typeof name === "string" ? name.split("/") : [];
  const leaf = pieces.at(-1);
  if (![1, 3].includes(pieces.length) || pieces.length === 3 && (!/^[0-9]{4}$/.test(pieces[0]) || !/^(0[1-9]|1[0-2])$/.test(pieces[1])) ||
      !leaf || Buffer.byteLength(leaf) > 240 || !/^[^./\\\x00-\x1f\x7f:][^/\\\x00-\x1f\x7f:]*\.zip$/i.test(leaf) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(leaf) || leaf.endsWith(" ")) {
    throw fail("name-invalid", "请选择备份根目录或年/月目录中的 ZIP 文件", 400);
  }
  return name;
}
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
export function optional(file) {
  try { return fs.lstatSync(file); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
}
export function directory(file) {
  const s = fs.lstatSync(file);
  if (!s.isDirectory() || path.resolve(fs.realpathSync(file)) !== path.resolve(file)) throw fail("storage-unsafe", "共享目录必须是真实目录");
}
export function readJSON(file, limit = 1024 * 1024) {
  const s = fs.lstatSync(file);
  if (!s.isFile() || s.nlink !== 1 || s.size > limit) throw fail("state-unsafe");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (!same(s, fs.fstatSync(fd))) throw fail("state-changed");
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } finally { fs.closeSync(fd); }
}
export function syncDir(dir) {
  if (process.platform === "win32") return; // Windows disallows fsync on directory handles.
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
export function saveJSON(file, value, exclusive = false) {
  directory(path.dirname(file));
  const existing = optional(file);
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw fail("state-unsafe");
  const tmp = path.join(path.dirname(file), `backup-${randomUUID()}.tmp`);
  let made = false;
  try {
    const fd = fs.openSync(tmp, "wx", 0o600); made = true;
    try {
      if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, JSON.stringify(value) + "\n"); fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (exclusive) fs.linkSync(tmp, file);
    else fs.renameSync(tmp, file);
    if (exclusive) fs.unlinkSync(tmp);
    made = false;
    syncDir(path.dirname(file));
  } finally { if (made) fs.unlinkSync(tmp); }
}
function proc(pid) {
  const text = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = text.slice(text.lastIndexOf(") ") + 2).trim().split(/\s+/);
  if (!/^\d+$/.test(fields[19] || "")) throw fail("lock-unknown");
  return { start: fields[19], state: fields[0] };
}
function hostIdentity() {
  if (process.platform !== "linux") return os.hostname();
  return `${os.hostname()}:${fs.readFileSync("/etc/machine-id", "utf8").trim()}`;
}
function boot() { return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); }

// Only our stateDir lock is managed. Foreign hosts, unidentifiable owners and
// orphan command children are never reclaimed, even by acknowledge().
export function createBackupLock(stateDir) {
  const location = path.join(stateDir, "backup-operation.lock");
  function inspect() {
    const s = fs.lstatSync(location);
    if (!s.isDirectory()) throw fail("lock-unknown");
    const fd = process.platform === "linux" ? fs.openSync(location, "r") : undefined;
    try {
      if (fd !== undefined && !same(s, fs.fstatSync(fd))) throw fail("lock-unknown");
      const pinned = fd === undefined ? location : `/proc/self/fd/${fd}`;
      const entries = fs.readdirSync(pinned);
      if (entries.length !== 1 || entries[0] !== "owner.json") throw fail("lock-unknown");
      const file = path.join(pinned, "owner.json"), owner = readJSON(file, 8192);
      if (owner.schema !== 1 || owner.owner !== "fnos-backup-operation" || owner.stateDir !== stateDir ||
          !Number.isSafeInteger(owner.pid) || owner.pid < 1 || !/^[a-f0-9-]{36}$/.test(owner.token) ||
          typeof owner.start !== "string" || typeof owner.host !== "string" ||
          owner.platform !== process.platform || owner.host !== hostIdentity()) throw fail("lock-unknown");
      return { s, fd, file, owner };
    } catch (e) { if (fd !== undefined) fs.closeSync(fd); throw e; }
  }
  const close = held => { if (held?.fd !== undefined) fs.closeSync(held.fd); };
  function classify(o) {
    if (ACTIVE.has(o.token)) return "live";
    if (o.pid === process.pid && o.start === SESSION) return "live";
    if (process.platform !== "linux") {
      // PID alone is not a creation identity on Windows. Conservatively retain
      // abnormal locks; normal shutdown waits for the Job Object then releases.
      return "unknown";
    }
    if (o.uid !== process.getuid() || !/^\d+$/.test(o.start) || typeof o.boot !== "string") return "unknown";
    if (o.boot !== boot()) return "stale";
    try {
      const p = proc(o.pid);
      if (p.start === o.start && !["Z", "X", "x"].includes(p.state)) return "live";
    } catch (e) { if (!["ENOENT", "ESRCH"].includes(e.code)) return "unknown"; }
    let unknown = false;
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        if (fs.statSync(`/proc/${entry}`).uid !== o.uid) continue;
        const p = proc(entry);
        if (["Z", "X", "x"].includes(p.state) || BigInt(p.start) < BigInt(o.start)) continue;
        if (fs.readFileSync(`/proc/${entry}/environ`, "utf8").split("\0").includes(`FNOS_BACKUP_JOB_TOKEN=${o.token}`)) return "live";
      } catch (e) { if (!["ENOENT", "ESRCH"].includes(e.code)) unknown = true; }
    }
    return unknown ? "unknown" : "stale";
  }
  function remove(held) {
    if (!same(held.s, fs.lstatSync(location)) || readJSON(held.file).token !== held.owner.token) throw fail("lock-changed");
    fs.unlinkSync(held.file);
    fs.rmdirSync(location);
    syncDir(stateDir);
  }
  function probe() {
    let held;
    try {
      if (!optional(location)) return "absent";
      held = inspect(); return classify(held.owner);
    } catch { return "unknown"; } finally { close(held); }
  }
  function acquire() {
    directory(stateDir);
    for (let attempt = 0; attempt < 3; attempt++) {
      try { fs.mkdirSync(location, { mode: 0o700 }); }
      catch (e) {
        if (e.code !== "EEXIST") throw e;
        let held;
        try {
          held = inspect(); const state = classify(held.owner);
          if (state !== "stale") throw fail(state === "live" ? "operation-busy" : "lock-unknown");
          remove(held);
        } finally { close(held); }
        continue;
      }
      const token = randomUUID();
      const record = { schema: 1, owner: "fnos-backup-operation", stateDir, token, pid: process.pid,
        platform: process.platform, host: hostIdentity(), start: process.platform === "linux" ? proc(process.pid).start : SESSION,
        boot: process.platform === "linux" ? boot() : null, uid: process.getuid?.() ?? null };
      // A write failure deliberately leaves the unknown lock: never claim the
      // durable reservation exists when the disk did not accept its owner.
      const fd = fs.openSync(path.join(location, "owner.json"), "wx", 0o600);
      try {
        if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
        fs.writeFileSync(fd, JSON.stringify(record)); fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      syncDir(location); syncDir(stateDir); ACTIVE.add(token);
      return { token, release() {
        let held;
        try {
          held = inspect();
          if (held.owner.token !== token) throw fail("lock-changed");
          remove(held); ACTIVE.delete(token);
        } finally { close(held); }
      } };
    }
    throw fail("operation-busy");
  }
  return { acquire, probe, location };
}
