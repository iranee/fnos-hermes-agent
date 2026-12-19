import fs from 'node:fs';
import path from 'node:path';
import { absoluteDirectory, failure } from './settings.js';
import { physicalPath } from '../shared-storage.js';

export function within(root, target) {
  const relative = path.relative(root, target);
  return !relative || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function createDirectoryAccess({ settings, grants, protectedPaths = [], authorize = async () => ({ writable: true }),
  accessSync = fs.accessSync }) {
  const protectedRoots = protectedPaths.map(value => physicalPath(absoluteDirectory(value)));
  const overlaps = (a, b) => within(a, b) || within(b, a);
  function requirePlainDirectory(selected, physical) {
    if (protectedRoots.some(root => overlaps(root, physical))) {
      throw failure('不能操作应用程序、私有资料或它们的上级目录', 403);
    }
    if (physical !== selected || !fs.lstatSync(selected).isDirectory()) throw failure('请选择实际目录，不要选择符号链接', 400);
  }
  function inspect(value, roots, write = false) {
    const selected = absoluteDirectory(value);
    const physical = fs.realpathSync(selected);
    if (!roots.some(root => within(root, selected) && within(root, physical))) {
      throw failure('此目录未获得 fnOS 共享授权，请先授权', 403);
    }
    requirePlainDirectory(selected, physical);
    accessSync(physical, fs.constants.R_OK | fs.constants.X_OK | (write ? fs.constants.W_OK : 0));
    return physical;
  }
  async function roots() {
    const values = await grants.list();
    if (!Array.isArray(values)) throw failure('fnOS 返回的授权目录列表无效', 503);
    return [...new Set(values.map(value => absoluteDirectory(value)))];
  }
  async function listAuthorized() {
    return (await roots()).map(root => ({ name: path.basename(root) || root, path: root }));
  }
  async function validate(value, { write = false } = {}) {
    const allowed = await roots(), physical = inspect(value, allowed, write);
    await authorize(physical, write);
    return inspect(physical, allowed, write);
  }
  // Hermes 插件读不到 fnOS 接口，只读设置文件里的 folders，所以让它跟随系统授权列表。
  function mirror(allowed) { settings.replaceFolders(allowed.slice(0, 128)); }
  async function list() {
    const allowed = await roots();
    mirror(allowed);
    return Promise.all(allowed.map(async folder => {
      try {
        const physical = inspect(folder, allowed), acl = await authorize(physical, false);
        inspect(physical, allowed);
        let writable = acl.writable === true;
        try { accessSync(physical, fs.constants.W_OK); } catch { writable = false; }
        return { path: physical, name: path.basename(physical), available: true, readable: true, writable, error: '' };
      } catch (error) {
        return { path: folder, name: path.basename(folder), available: false, readable: false, writable: false, error: explain(error) };
      }
    }));
  }
  async function browse(value = null) {
    const allowed = await roots();
    if (value === null) {
      const folders = (await Promise.all(allowed.map(async root => {
        try { inspect(root, allowed); await authorize(root, false); inspect(root, allowed); return [{ name: path.basename(root) || root, path: root }]; } catch { return []; }
      }))).flat();
      return { path: null, parent: null, folders, canSelect: false, canWrite: false };
    }
    const physical = inspect(value, allowed), acl = await authorize(physical, false);
    inspect(physical, allowed);
    const entries = fs.readdirSync(physical, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.isSymbolicLink());
    const folders = (await Promise.all(entries.map(async entry => {
      const target = path.join(physical, entry.name);
      try { inspect(target, allowed); await authorize(target, false); inspect(target, allowed); return [{ name: entry.name, path: target }]; } catch { return []; }
    }))).flat().sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    inspect(physical, allowed);
    const parent = path.dirname(physical);
    const parentAllowed = allowed.some(root => within(root, parent));
    let canWrite = acl.writable === true;
    try { accessSync(physical, fs.constants.W_OK); } catch { canWrite = false; }
    return { path: physical, parent: parentAllowed ? parent : null, folders, canSelect: true, canWrite };
  }
  async function revoke(value) {
    let outcome = 'not_started';
    try {
      return await revokeSelected(value, next => { outcome = next; });
    } catch (error) {
      throw Object.assign(error, { outcome: error.outcome || outcome });
    }
  }
  async function revokeSelected(value, setOutcome) {
    const selected = absoluteDirectory(value);
    const current = settings.read();
    if (current.backupRoot && overlaps(selected, current.backupRoot)) {
      throw failure('此目录与备份位置重叠，请先在备份页更换保存位置', 409);
    }
    const denied = error => ['EACCES', 'EPERM'].includes(error.code);
    if (protectedRoots.some(root => overlaps(root, selected))) {
      throw failure('不能操作应用程序、私有资料或它们的上级目录', 403);
    }
    const identity = fs.lstatSync(selected, { throwIfNoEntry: false });
    if (identity && (!identity.isDirectory() || identity.isSymbolicLink())) throw failure('请选择实际目录，不要选择符号链接', 400);
    function requireSameDirectory() {
      const now = fs.lstatSync(selected, { throwIfNoEntry: false });
      if (!identity && !now) {
        if (physicalPath(selected) !== selected) throw failure('请选择实际目录，不要选择符号链接', 400);
        return;
      }
      if (!identity || !now || !now.isDirectory() || now.isSymbolicLink() || now.dev !== identity.dev || now.ino !== identity.ino) {
        throw failure('撤权期间目录发生变化，操作未完成，请刷新核实', 409);
      }
      try { requirePlainDirectory(selected, fs.realpathSync(selected)); }
      catch (error) { if (!denied(error)) throw error; }
    }
    requireSameDirectory();
    const allowed = await roots();
    requireSameDirectory();
    if (!allowed.includes(selected)) throw failure('此目录不是 fnOS 已授权目录，请刷新核实', 409);
    function requireTarget() {
      const physical = physicalPath(selected);
      if (physical !== selected) throw failure('请选择实际目录，不要选择符号链接', 400);
      if (fs.lstatSync(selected, { throwIfNoEntry: false })) requirePlainDirectory(selected, physical);
    }
    requireTarget();
    let active = await roots();
    requireSameDirectory();
    if (active.includes(selected)) {
      requireTarget();
      const retained = active.filter(root => root !== selected);
      setOutcome('unknown');
      await grants.revoke(selected);
      active = await roots();
      requireSameDirectory();
      if (retained.some(root => !active.includes(root))) {
        throw failure('fnOS 撤权后的其他授权发生变化，请刷新核实', 409);
      }
      if (active.includes(selected)) {
        throw Object.assign(failure('fnOS 仍保留此项授权，访问未阻断', 409), { code: 'FOLDER_ACCESS_REMAINS', outcome: 'incomplete' });
      }
      setOutcome('incomplete');
    }
    mirror(active);
    const overlap = active.find(root => overlaps(selected, root));
    if (overlap) {
      throw Object.assign(failure(`此项共享授权已撤销，但仍有其他授权覆盖该目录或其子目录：${overlap}。访问未阻断`, 409),
        { code: 'FOLDER_ACCESS_REMAINS', outcome: 'incomplete' });
    }
    requireSameDirectory();
    if (!identity) throw Object.assign(failure('此项共享授权已撤销，但目录不存在或存储未挂载，实际访问阻断尚未确认', 409),
      { code: 'FOLDER_ACCESS_REMAINS', outcome: 'incomplete' });
    const remaining = [];
    // fnOS trimacl 对所有用户放行目录进入，显式拒绝也无效，只能以读取和写入是否拒绝判断阻断。
    for (const [mode, label] of [[fs.constants.R_OK, '读取'], [fs.constants.W_OK, '写入']]) {
      try { accessSync(selected, mode); }
      catch (error) { if (denied(error)) continue; throw error; }
      remaining.push(label);
    }
    requireSameDirectory();
    if (remaining.length) {
      throw Object.assign(failure(`fnOS 共享授权已移除，但应用仍有系统访问权限（${remaining.join('、')}）。访问未阻断，请在 fnOS 检查应用身份的直接和继承权限`, 409), { code: 'FOLDER_ACCESS_REMAINS', outcome: 'incomplete' });
    }
  }
  return {
    validate,
    list,
    listAuthorized,
    browse,
    async sync() { mirror(await roots()); },
    async add(value) { const physical = await validate(value); mirror(await roots()); return physical; },
    revoke,
  };
}

export function explain(error) {
  if (['EACCES', 'EPERM'].includes(error.code)) return '应用没有访问权限，请在 fnOS 中重新授权';
  if (['ENOENT', 'ENOTDIR'].includes(error.code)) return '目录不存在或存储未挂载';
  return error.message || '无法读取目录，请检查 fnOS 授权';
}
