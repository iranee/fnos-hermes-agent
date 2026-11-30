import fs from "node:fs";
import path from "node:path";

const failure = message => Object.assign(new Error(`共享存储不可用：${message}`), { status: 503, code: "shared-storage-unavailable" });
export const within = (root, target) => target === root || (!path.relative(root, target).startsWith(`..${path.sep}`) && path.relative(root, target) !== ".." && !path.isAbsolute(path.relative(root, target)));
// Resolve existing ancestors too: DATA may have been lost, but its parent may be an alias.
export function physicalPath(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw failure("必须使用绝对目录路径");
  value = path.resolve(value);
  try { return fs.realpathSync(value); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (fs.lstatSync(value, { throwIfNoEntry: false })) throw failure(`失效链接：${value}`);
    const parent = path.dirname(value);
    if (parent === value) throw error;
    return path.join(physicalPath(parent), path.basename(value));
  }
}
export function plainPath(root, target, { missing = false } = {}) {
  if (!within(root, target)) throw failure(`路径越界：${target}`);
  let current = root;
  for (const part of ["", ...path.relative(root, target).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const info = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!info && missing) continue;
    if (!info?.isDirectory() || info.isSymbolicLink()) throw failure(`不是实际目录或包含链接：${current}`);
  }
  return target;
}

export function createSharedStorage({ appDir, dataDir, varDir, env = process.env }) {
  function discover() {
    if (env.FNOS_SHARED_ROOT !== undefined) {
      if (env.NODE_ENV !== "test") throw failure("FNOS_SHARED_ROOT 仅允许在显式测试环境使用");
      return { candidate: env.FNOS_SHARED_ROOT, declared: false };
    }
    const declared = ((env.TRIM_DATA_SHARE_PATHS || "").match(/(?:[A-Za-z]:[\\/])?[^:]+/g) || []).map(s => s.trim()).filter(Boolean)
      .filter(s => path.basename(path.resolve(s)) === "hermes-agent");
    if (declared.length > 1) {
      const roots = new Set(declared.map(physicalPath));
      if (roots.size !== 1) throw failure("发现多个 hermes-agent 共享目录，不能猜测目标");
    }
    if (declared.length) return { candidate: declared[0], declared: true }; // Invalid declarations must not silently use another volume.
    for (const alias of ["/var/apps/hermes-agent/share/hermes-agent", "/var/apps/hermes-agent/shares/hermes-agent"]) {
      if (fs.existsSync(alias)) return { candidate: alias, declared: false };
    }
    throw failure("未找到 hermes-agent 共享目录，请检查平台共享声明和挂载");
  }
  function inspect(allowMissingRoot = false) {
    try {
      const { candidate, declared } = discover();
      if (!candidate || !path.isAbsolute(candidate)) throw failure("共享根必须是绝对路径");
      let root, missingRoot = false;
      try { root = fs.realpathSync(candidate); }
      catch (error) {
        if (error.code !== "ENOENT") throw error;
        if (fs.lstatSync(candidate, { throwIfNoEntry: false })) throw failure(`共享根是失效链接：${candidate}`);
        if (!allowMissingRoot || !declared) throw failure(`共享根不存在：${candidate}，请检查平台共享声明和挂载`);
        if (candidate !== path.resolve(candidate)) throw failure(`创建共享根必须使用规范绝对路径：${candidate}`);
        const parent = path.dirname(candidate);
        plainPath(path.parse(parent).root, parent);
        root = path.join(fs.realpathSync(parent), path.basename(candidate));
        missingRoot = true;
      }
      if (root === path.parse(root).root || (!missingRoot && !fs.statSync(root).isDirectory())) throw failure("共享根不是有效实际目录");
      for (const privateDir of [appDir, dataDir, varDir]) {
        for (const boundary of [path.resolve(privateDir), physicalPath(privateDir)]) {
          if (within(boundary, root) || within(root, boundary) || within(boundary, path.resolve(candidate)) || within(path.resolve(candidate), boundary)) {
            throw failure(`共享根与 APP/DATA/VAR 重叠：${privateDir}`);
          }
        }
      }
      const result = { root, backupDir: path.join(root, "backups"), stateDir: path.join(root, ".backup-state") };
      for (const child of [result.backupDir, result.stateDir]) plainPath(root, child, { missing: true });
      return { result, missingRoot };
    } catch (error) {
      if (error.code === "shared-storage-unavailable") throw error;
      throw failure(`共享路径检查失败：${error.message}`);
    }
  }
  function paths() { return inspect().result; }
  function status() {
    try { return { available: true, ...paths() }; }
    catch (error) { return { available: false, root: null, backupDir: null, stateDir: null, error: error.message }; }
  }
  function ensure() {
    const { result, missingRoot } = inspect(true);
    if (missingRoot) {
      // Only recreate an explicitly declared leaf; never create a volume or platform mount parent.
      plainPath(path.parse(result.root).root, path.dirname(result.root));
      if (inspect(true).result.root !== result.root) throw failure("共享根在创建过程中改变");
      try { fs.mkdirSync(result.root, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw failure(`创建共享根失败（${result.root}）：${error.message}`); }
      plainPath(path.parse(result.root).root, result.root);
    }
    for (const child of [result.backupDir, result.stateDir]) {
      if (paths().root !== result.root) throw failure("共享根在创建过程中改变");
      try { fs.mkdirSync(child, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw failure(`创建共享子目录失败（${child}）：${error.message}`); }
      plainPath(result.root, child);
    }
    return paths();
  }
  return { paths, status, ensure };
}
