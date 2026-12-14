import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { runKernelProcess } from "./kernel-process.js";
import { backupName, fail } from "./backup-state.js";

const HELPER = fileURLToPath(new URL("./recovery-inventory.py", import.meta.url));
const MAX_REQUEST = 8 * 1024 * 1024;
const id = s => [String(s.dev), String(s.ino)];
const same = (a, b) => a[0] === b[0] && a[1] === b[1];
const canonical = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const inside = (root, value) => {
  const rel = path.relative(root, value);
  return !rel || rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};
const basename = backupName;
function page(offset, limit) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw fail("pagination-invalid", "offset 必须是非负安全整数，limit 必须是 1 到 200 的整数", 400);
  }
}

/**
 * 独立服务接口，不依赖 runtime/recovery；storage 只调用 paths()，从不 ensure()。
 * record 的 command（字符串或参数数组）和 log（字符串）必须已由调用方脱敏。
 * createdAt/completedAt 接受毫秒时间戳或带时区 ISO 字符串；缺失保持未知。
 * record 成功返回 {name,fingerprint,logAvailable,totalEntries}；失败直接抛出。
 * details 额外提供 createdAtSource：record / metadata / file-mtime。
 * folders.count 是该目录直接恢复的文件数；祖先目录可为 0，根目录使用 "."。
 * 缓存只保存最近一份 ZIP 的 stat 签名和真实 SHA256，不缓存日志或业务内容。
 */
export function createRecoveryInventory({ dataDir, storage, run = runKernelProcess, protectedPaths = [], userLayout = false }) {
  if (typeof dataDir !== "string" || !path.isAbsolute(dataDir) || typeof storage?.paths !== "function" || typeof run !== "function") {
    throw new TypeError("需要绝对 dataDir、storage.paths() 和进程执行函数");
  }
  dataDir = path.resolve(dataDir);
  let knownPaths, cache = null, pending = Promise.resolve();
  const directories = new Map();

  function checkDirectory(value, missing = false) {
    const ancestors = [];
    for (let current = value; ; current = path.dirname(current)) {
      ancestors.unshift(current);
      if (current === path.dirname(current)) break;
    }
    for (const current of ancestors) {
      const s = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
      if (!s && missing && !directories.has(current)) continue;
      if (!s?.isDirectory() || s.isSymbolicLink() || canonical(fs.realpathSync(current)) !== canonical(current)) {
        throw fail("storage-unsafe", "目录不存在、不是实际目录或含有链接");
      }
      const previous = directories.get(current), actual = id(s);
      if (previous && !same(previous, actual)) throw fail("storage-changed", "目录已被替换，请重新初始化明细模块");
      directories.set(current, actual);
    }
    return directories.get(value);
  }

  function locations() {
    const raw = storage.paths(), next = {};
    for (const key of ["root", "backupDir", "stateDir"]) {
      if (typeof raw?.[key] !== "string" || !path.isAbsolute(raw[key])) throw fail("storage-unsafe", "共享存储路径无效");
      next[key] = path.resolve(raw[key]);
    }
    const children = [next.backupDir, next.stateDir];
    if (children.some(p => p === next.root || !inside(next.root, p)) ||
        children.some((p, i) => children.some((q, j) => i !== j && (inside(p, q) || inside(q, p))))) {
      throw fail("storage-unsafe", "共享存储目录越界或互相重叠");
    }
    if (knownPaths && JSON.stringify(knownPaths) !== JSON.stringify(next)) throw fail("storage-changed", "共享存储路径已改变");
    checkDirectory(next.root);
    checkDirectory(next.backupDir);
    // details 不需要 stateDir 存在，也不会创建它。
    checkDirectory(next.stateDir, true);
    checkDirectory(dataDir, true);
    knownPaths = next;
    return next;
  }

  function requestFile(paths, payload) {
    checkDirectory(paths.stateDir);
    const name = `inventory-${randomUUID()}.request`;
    let directoryFd, fd, made = false;
    let file = path.join(paths.stateDir, name), opened;
    try {
      if (process.platform !== "win32") {
        directoryFd = fs.openSync(paths.stateDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
        if (!same(id(fs.fstatSync(directoryFd, { bigint: true })), directories.get(paths.stateDir))) throw fail("storage-changed", "请求目录已改变");
        file = `/proc/self/fd/${directoryFd}/${name}`;
      }
      fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
      made = true;
      opened = fs.fstatSync(fd, { bigint: true });
      // 敏感日志只写入已打开并核实身份的独立文件；失败时至多留下空文件。
      locations();
      const actual = fs.lstatSync(file, { bigint: true });
      if (!actual.isFile() || actual.nlink !== 1n || !same(id(actual), id(opened))) throw fail("inventory-unsafe", "日志请求文件已改变");
      if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, payload);
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      locations();
      return { name, close() {
        try {
          const current = fs.lstatSync(file, { bigint: true });
          if (!current.isFile() || current.nlink !== 1n || !same(id(current), id(opened))) throw fail("inventory-changed", "日志请求文件已被替换");
          fs.unlinkSync(file);
        } finally { if (directoryFd !== undefined) fs.closeSync(directoryFd); }
      } };
    } catch (error) {
      if (fd !== undefined) fs.closeSync(fd);
      try {
        if (made) {
          const current = fs.lstatSync(file, { bigint: true });
          if (same(id(current), id(opened))) fs.unlinkSync(file);
        }
      } finally { if (directoryFd !== undefined) fs.closeSync(directoryFd); }
      throw error;
    }
  }

  async function invoke(spec, paths, context = {}) {
    let errorLine = "";
    let result;
    try {
      result = await run(process.platform === "win32" ? "python.exe" : "/usr/bin/python3",
        ["-I", "-B", HELPER, JSON.stringify(spec)], {
          cwd: path.dirname(HELPER), signal: context.signal,
          env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1",
            ...(context.token ? { FNOS_BACKUP_JOB_TOKEN: context.token } : {}) },
          timeoutMs: 2 * 60 * 60 * 1000, maxBuffer: 24 * 1024 * 1024,
          onLine(line, stream) {
            // 完整单页 JSON 可能大于 runner 的行长限制，只解析其完整 stdout。
            if (stream !== "stderr" && typeof line === "string" && line.startsWith('{"error":') && Buffer.byteLength(line) < 4096) errorLine = line;
          },
        });
    } catch (error) {
      if (error.code === "process-cleanup") throw error;
      let detail;
      try { detail = JSON.parse(errorLine).error; } catch {}
      if (detail?.code && detail?.message) throw fail(detail.code, detail.message, 400);
      throw fail(error.code || "inventory-process", "明细读取或记录写入未完成；没有确认日志保存成功", 500);
    }
    locations();
    if (paths.backupDir !== knownPaths.backupDir) throw fail("storage-changed", "备份目录已改变");
    let reply;
    try { reply = JSON.parse(result?.stdout || errorLine); }
    catch { throw fail("inventory-response", "明细进程未返回完整 JSON", 500); }
    if (reply.error) throw fail(reply.error.code || "archive-invalid", reply.error.message || "无法读取备份明细", 400);
    if (result?.code !== undefined && result.code !== 0) throw fail("inventory-process", "明细进程未正常结束", 500);
    if (spec.operation === "delete" && reply.result?.deleted === true && reply.result.name === spec.name) {
      cache = null; return reply.result;
    }
    if (!reply.result || reply.result.name !== spec.name || !/^[a-f0-9]{64}$/.test(reply.result.fingerprint || "") ||
        !Array.isArray(reply.cache?.signature) || reply.cache.fingerprint !== reply.result.fingerprint) {
      throw fail("inventory-response", "明细进程返回的指纹或名称无效", 500);
    }
    cache = { name: spec.name, ...reply.cache };
    return reply.result;
  }

  // 单实例串行读写，避免旧请求覆盖新指纹或两个记录请求互相覆盖。
  function serial(work) {
    const next = pending.then(work);
    pending = next.catch(() => {});
    return next;
  }
  function specFor(operation, name, paths) {
    const archiveDir = path.dirname(path.join(paths.backupDir, basename(name)));
    checkDirectory(archiveDir);
    return { operation, name, dataDir, userLayout, backupDir: paths.backupDir, directoryIdentity: directories.get(archiveDir),
      directoryAnchors: [...directories].map(([location, identity]) => ({ path: location, identity })),
      protectedPaths: [...protectedPaths, ...[paths.backupDir, paths.stateDir].filter(p => inside(dataDir, p))
        .map(p => path.relative(dataDir, p).split(path.sep).join("/"))] };
  }
  return {
    async record({ name, createdAt, completedAt, version, complete, sha256, command, log }, context = {}) {
      basename(name);
      if (log !== undefined && typeof log !== "string") throw fail("record-invalid", "log 必须是后端已脱敏字符串", 400);
      if (log !== undefined && Buffer.byteLength(log) > 1024 * 1024) throw fail("inventory-limit", "日志超过 1 MB，未截断或保存", 400);
      const payload = JSON.stringify({ name, createdAt, completedAt, version, complete, sha256, command, log });
      if (Buffer.byteLength(payload) > MAX_REQUEST) throw fail("inventory-limit", "明细请求超过 8 MB", 400);
      return serial(async () => {
        cache = null;
        if (context.signal?.aborted) throw fail("aborted", "备份记录写入已取消", 409);
        const paths = locations(), request = requestFile(paths, payload);
        let cleanupUncertain = false;
        try {
          return await invoke({ ...specFor("record", name, paths), stateDir: paths.stateDir,
            stateIdentity: directories.get(paths.stateDir), request: request.name }, paths, context);
        } catch (error) {
          cleanupUncertain = error.code === "process-cleanup";
          throw error;
        } finally {
          try { request.close(); } catch (error) { if (!cleanupUncertain) throw error; }
        }
      });
    },
    async remove({ name, confirm, fingerprint }, context = {}) {
      basename(name);
      if (confirm !== true || !/^[a-f0-9]{64}$/.test(fingerprint || "")) throw fail("confirmation-required", "删除前必须明确确认文件指纹", 400);
      return serial(async () => {
        const paths = locations();
        if (context.signal?.aborted) throw fail("aborted", "删除已取消", 409);
        return invoke({ ...specFor("delete", name, paths), fingerprint }, paths, context);
      });
    },
    async details({ name, offset = 0, limit = 100 }) {
      basename(name); page(offset, limit);
      return serial(async () => {
        const paths = locations();
        return invoke({ ...specFor("details", name, paths), offset, limit,
          cache: cache?.name === name ? { signature: cache.signature, fingerprint: cache.fingerprint } : undefined }, paths);
      });
    },
  };
}
