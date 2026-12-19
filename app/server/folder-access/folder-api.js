import path from 'node:path';
import { absoluteDirectory, failure } from './settings.js';
import { explain, within } from './directory-access.js';

const routes = new Map([
  ['/api/folders/status', 'GET'], ['/api/folders/browse', 'GET'], ['/api/folders/authorized', 'GET'],
  ['/api/folders/add', 'POST'], ['/api/folders/revoke', 'POST'], ['/api/folders/backup', 'POST'],
]);
const json = (value, status = 200, headers = {}) => Response.json(value, { status, headers: { 'cache-control': 'no-store', ...headers } });

async function body(req) {
  if (!req.headers.get('content-type')?.startsWith('application/json')) throw failure('请使用 JSON 请求', 415);
  const reader = req.body?.getReader();
  const chunks = [];
  let size = 0;
  if (reader) try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 16384) { void reader.cancel().catch(() => {}); throw failure('请求内容过长', 413); }
      chunks.push(Buffer.from(next.value));
    }
  } finally { reader.releaseLock(); }
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw failure('请求格式无效'); }
  if (!value || Array.isArray(value) || !Object.hasOwn(value, 'path') || Object.keys(value).some(key => key !== 'path')) throw failure('请求只接受 path 字段');
  return value;
}

export function createFolderApi({ settings, backupSwitch, accessForRequest, authorize, mode = 'fnos' }) {
  let changing = false;
  async function status(access) {
    const folders = await access.list(), state = backupSwitch.backup.maintenanceStatus();
    const chosen = settings.read().backupRoot;
    let error = state.storage.error || '';
    if (chosen) try { await access.validate(chosen, { write: true }); } catch (reason) { error = explain(reason); }
    return { ok: true, mode, folders, backup: {
      root: chosen || state.storage.root,
      backupDir: chosen ? path.join(chosen, 'backups') : state.storage.backupDir,
      custom: chosen !== null,
      busy: !!(backupSwitch.switching || state.busy || state.recoveryRequired), error,
    } };
  }
  async function handle(req, localPath = new URL(req.url).pathname) {
    const method = routes.get(localPath);
    if (!method) return json({ ok: false, error: '未找到此操作' }, 404);
    const refusal = await authorize(req);
    if (refusal) {
      if (req.method !== 'POST') return refusal;
      const value = await refusal.clone().json().catch(() => null);
      const headers = new Headers(refusal.headers);
      headers.delete('content-length');
      return value && typeof value === 'object' && !Array.isArray(value)
        ? json({ ...value, outcome: 'not_started' }, refusal.status, Object.fromEntries(headers)) : refusal;
    }
    if (method !== req.method) return json({ ok: false, error: '请求方法不支持', ...(req.method === 'POST' ? { outcome: 'not_started' } : {}) }, 405, { allow: method });
    let outcome = 'not_started';
    try {
      const access = accessForRequest(req);
      const query = new URL(req.url).searchParams;
      if (method === 'GET') {
        if (localPath.endsWith('/status')) {
          if (query.size) throw failure('状态查询不接受参数');
          return json(await status(access));
        }
        if (localPath.endsWith('/authorized')) {
          if (query.size) throw failure('授权查询不接受参数');
          return json({ ok: true, folders: await access.listAuthorized() });
        }
        if ([...query.keys()].some(key => key !== 'path') || query.getAll('path').length > 1) throw failure('目录查询参数无效');
        return json({ ok: true, ...await access.browse(query.has('path') ? query.get('path') : null) });
      }
      if (query.size) throw failure('设置请求不接受查询参数');
      const value = await body(req);
      if (changing) throw failure('另一个目录设置正在保存，请稍后重试', 409);
      changing = true;
      try {
        if (localPath.endsWith('/add')) { outcome = 'unknown'; await access.add(value.path); }
        else if (localPath.endsWith('/revoke')) {
          const folder = absoluteDirectory(value.path);
          const { storage } = backupSwitch.backup.maintenanceStatus();
          if (!storage.root) throw failure('无法确认当前备份位置，撤权未执行；请先在备份页检查保存位置', 409);
          if (within(folder, storage.root) || within(storage.root, folder)) {
            throw failure('此目录与备份位置重叠，请先在备份页更换保存位置', 409);
          }
          outcome = 'unknown';
          await access.revoke(folder);
        } else {
          if (value.path !== null) await access.validate(value.path, { write: true });
          outcome = 'unknown';
          await backupSwitch.select(value.path);
        }
        return json({ ok: true });
      } finally { changing = false; }
    } catch (error) {
      return json({ ok: false, error: explain(error),
        ...(method === 'POST' ? { outcome: ['not_started', 'incomplete', 'unknown'].includes(error.outcome) ? error.outcome : outcome } : {}),
        ...(error.code === 'FOLDER_ACCESS_REMAINS' ? { code: error.code } : {}) },
        error.status || (['EACCES', 'EPERM'].includes(error.code) ? 403 : 503));
    }
  }
  return { handle, matches: localPath => routes.has(localPath) };
}
