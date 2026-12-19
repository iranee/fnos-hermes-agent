import fs from 'node:fs';
import path from 'node:path';
import { createBackupRestore } from '../backup-restore.js';
import { fail } from '../backup-state.js';
import { physicalPath, plainPath, within } from '../shared-storage.js';

const ASYNC_METHODS = ['list', 'details', 'requireVerifiedBackup', 'deleteBackup',
  'startBackup', 'startRestore', 'startRebuild', 'shutdown', 'acknowledge', 'clearRecord'];
const METHODS = [...ASYNC_METHODS, 'status', 'maintenanceStatus', 'busy', 'reserveUpdate'];

function absolute(value) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value) || !path.isAbsolute(value)) {
    throw fail('selection-invalid', '请选择规范绝对目录', 400);
  }
  return path.resolve(value);
}

function checkAccess(paths) {
  fs.accessSync(paths.root, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  for (const child of [paths.backupDir, paths.stateDir]) {
    if (fs.lstatSync(child, { throwIfNoEntry: false })) {
      fs.accessSync(child, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    }
  }
}

// 不探针写入、不创建根目录，不把 dev/ino 持久化为跨重启身份。
function selectedStorage(root, privateDirs) {
  if (absolute(root) !== root) throw fail('selection-invalid', '保存的路径必须已经规范化', 400);
  function paths() {
    if (root === path.parse(root).root) throw fail('storage-unsafe', '不能选择卷根目录');
    plainPath(path.parse(root).root, root);
    if (fs.realpathSync(root) !== root) throw fail('storage-unsafe', '请选择实际目录');
    for (const privateDir of privateDirs) {
      for (const boundary of [privateDir, physicalPath(privateDir)]) {
        if (within(boundary, root) || within(root, boundary)) {
          throw fail('storage-unsafe', '备份位置不能与 APP/DATA/VAR 重叠');
        }
      }
    }
    const result = { root, backupDir: path.join(root, 'backups'), stateDir: path.join(root, '.backup-state') };
    for (const child of [result.backupDir, result.stateDir]) plainPath(root, child, { missing: true });
    checkAccess(result);
    return result;
  }
  return {
    paths,
    status() {
      try { return { available: true, ...paths() }; }
      catch (error) { return { available: false, root, backupDir: null, stateDir: null, error: error.message }; }
    },
    ensure() {
      const result = paths();
      for (const child of [result.backupDir, result.stateDir]) {
        paths();
        try { fs.mkdirSync(child, { mode: 0o700 }); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        paths();
      }
      return paths();
    },
  };
}

/**
 * 独立存档 facade，不注册路由。read/save 是同步私有设置事务；validate 异步核实
 * 官方授权和应用账户读写权限，返回 canonical 根（null 仅用于恢复默认）。
 * selection() 返回根字符串或 null；select() 返回相同形状。切换失败不自动回退默认。
 * createService 必须同步创建独立实例，不能复用已绑定路径的 inventory。
 */
export function createSwitchableBackup({ options, defaultStorage, readSelection, saveSelection,
  validateSelection, createService = createBackupRestore }) {
  if (!options || ['readSelection', 'saveSelection', 'validateSelection', 'createService'].some(
    key => typeof ({ readSelection, saveSelection, validateSelection, createService })[key] !== 'function')) {
    throw new TypeError('需要 options 及同步设置/服务工厂、异步验证函数');
  }
  const privateDirs = [options.dataDir, ...[options.appDir, options.varDir].filter(value => value !== undefined)].map(absolute);
  if (options.inventory !== undefined) throw new TypeError('不能复用 inventory；请由 createService 为每个位置新建');
  if (options.updateBusy !== undefined && typeof options.updateBusy !== 'function') throw new TypeError('updateBusy 必须同步返回 boolean');
  if (['paths', 'status', 'ensure'].some(key => typeof defaultStorage?.[key] !== 'function')) {
    throw new TypeError('需要默认 sharedStorage');
  }
  const serviceOptions = { ...options };
  let selected, selectionError;
  try { selected = readSelection(); }
  catch {
    selectionError = fail('selection-unavailable', '备份位置设置无法读取，请修复设置后重启应用；未改用默认位置', 503);
  }
  let switching = false, fault = null, pending = 0, reservations = 0;
  const storageFor = value => value === null ? defaultStorage : selectedStorage(value, privateDirs);
  function makeService(storage) {
    const entry = { service: null, paused: false };
    // reserveUpdate 的首次 initialize 会 save 共享状态副本。切换只允许私有锁状态
    // 落盘：临时报告 storage 不可用，沿用原服务的 storageFault 分支阻止镜像写入。
    const guardedStorage = Object.fromEntries(['paths', 'status', 'ensure'].map(key => [key, (...args) => {
      if (entry.paused) {
        if (key === 'status') return { available: false, reason: 'storage-switching' };
        throw fail('storage-switching', '正在切换备份位置');
      }
      return storage[key](...args);
    }]));
    entry.service = createService({ ...serviceOptions, storage: guardedStorage });
    if (METHODS.some(key => typeof entry.service?.[key] !== 'function')) throw new TypeError('createService 返回的备份接口不完整');
    return entry;
  }
  const unavailableStorage = {
    status: () => ({ available: false, root: null, backupDir: null, stateDir: null,
      reason: selectionError.code, error: selectionError.message }),
    paths() { throw selectionError; },
    ensure() { throw selectionError; },
  };
  let current = makeService(selectionError ? unavailableStorage : storageFor(selected));
  function poison(error) {
    fault = fail('selection-lock-uncertain', '锁或设置回滚未能确认；禁止继续写入，请核查后重启', 409);
    fault.cause = error;
    return fault;
  }
  function enter() {
    if (fault) throw fault;
    if (switching) throw fail('selection-switching', '备份位置正在切换，请稍后重试');
  }
  function checkIdle(entry, ownLock = false) {
    const state = entry.service.maintenanceStatus();
    const busy = entry.service.busy();
    if (state.recoveryRequired) throw fail('recovery-required', '请先处理恢复暂停');
    if (state.stopping) throw fail('shutting-down', '服务正在关闭', 503);
    if (ownLock) {
      if (!busy || !state.busy || state.reservation !== 'update' || state.lockState !== 'live') {
        throw poison(fail('lock-changed', '切换预留锁无法核实'));
      }
      if (state.job?.state === 'running') throw fail('operation-busy', '已有备份恢复任务');
    } else if (busy || state.busy || reservations) throw fail('operation-busy', '已有备份恢复或更新任务');
    if (serviceOptions.updateBusy && serviceOptions.updateBusy() !== false) throw fail('update-busy', '更新占用尚未解除');
    if (pending) throw fail('selection-in-flight', '还有未完成的备份查询或操作，请完成后再切换');
  }
  function reserve(entry) {
    let held;
    try {
      held = entry.service.reserveUpdate();
      if (!held || typeof held.release !== 'function' || typeof held.token !== 'string' || !held.token) {
        throw new TypeError('reserveUpdate 必须返回同步锁凭据');
      }
      return held;
    } catch (error) {
      if (['operation-busy', 'recovery-required', 'shutting-down'].includes(error.code)) throw error;
      throw poison(error);
    }
  }
  function release(held) {
    try {
      const result = held.release();
      if (result?.then) throw new TypeError('锁释放必须同步');
    } catch (error) { throw poison(error); }
  }
  function inspectDefault() {
    if (defaultStorage.status()?.available !== true) throw fail('storage-unavailable', '默认位置不可用', 503);
    // 只读验证，不调用 ensure；默认发现、挂载和目录安全规则继续由 sharedStorage 负责。
    checkAccess(defaultStorage.paths());
  }
  async function select(value) {
    if (selectionError) throw selectionError;
    enter();
    switching = true; // 第一个 await 前关门，包含所有查询/写入和外部更新预留。
    const old = current, previous = selected;
    let held, saveAttempted = false;
    old.paused = true;
    try {
      checkIdle(old);
      if (value !== null) {
        const requested = absolute(value);
        plainPath(path.parse(requested).root, requested);
      }
      held = reserve(old);
      const next = await validateSelection(value);
      checkIdle(old, true);
      if ((value === null) !== (next === null)) throw fail('selection-invalid', '验证不能隐式恢复或离开默认位置', 400);
      const storage = storageFor(next);
      if (next === null) inspectDefault();
      else storage.paths();
      if (next === previous) return selected;
      saveAttempted = true; // 原子 rename 后的持久化报错也可能已更换设置，必须回写旧值。
      saveSelection(next);
      const candidate = makeService(storage); // 同步重建 service 及其默认 inventory。
      checkIdle(old, true);
      const toRelease = held;
      held = null; // 释放失败不能重试或误解为已解除锁。
      release(toRelease);
      current = candidate;
      selected = next;
      return selected;
    } catch (error) {
      if (saveAttempted) {
        try { saveSelection(previous); }
        catch (rollbackError) { throw poison(new AggregateError([error, rollbackError], '选择回滚失败')); }
      }
      throw error;
    } finally {
      try { if (held) release(held); }
      finally { old.paused = false; switching = false; }
    }
  }
  const backup = {};
  for (const method of ASYNC_METHODS) {
    backup[method] = async (...args) => {
      enter();
      const entry = current;
      pending++;
      try { return await entry.service[method](...args); }
      finally { pending--; }
    };
  }
  for (const method of ['status', 'maintenanceStatus']) {
    backup[method] = (...args) => {
      const result = current.service[method](...args);
      return { ...result, busy: Boolean(result.busy || switching || fault),
        recoveryRequired: Boolean(result.recoveryRequired || fault), switching,
        ...(fault ? { persistenceError: fault.code } : {}) };
    };
  }
  backup.busy = () => Boolean(switching || fault || reservations || current.service.busy());
  backup.reserveUpdate = () => {
    enter();
    const held = reserve(current);
    reservations++;
    let released = false;
    return { ...held,
      release() {
        if (released) throw poison(fail('lock-released', '锁凭据已使用'));
        release(held);
        released = true;
        reservations--;
      },
      forget() {
        // 放弃用途标记不等于释放锁；保留 facade 门禁。
        try { held.forget?.(); }
        finally { poison(fail('lock-retained', '锁被保留，必须核查')); }
      },
    };
  };
  return Object.freeze({ backup: Object.freeze(backup), select,
    selection() { if (selectionError) throw selectionError; return selected; },
    get switching() { return switching; } });
}
