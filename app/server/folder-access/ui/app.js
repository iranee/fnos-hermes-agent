import { authorizeFolder, preparePicker } from './fnos-picker.js';

const authorizeWithFnos = authorizeFolder;

const isPath = value => typeof value === 'string' && value.length > 0;
const nullablePath = value => value === null || isPath(value);
const isFlag = value => typeof value === 'boolean';
const errorText = error => error?.message || '请求失败，请稍后重试';
const validPaths = folders => Array.isArray(folders) && folders.every(folder =>
  isPath(folder?.path) && typeof folder.name === 'string');

function validateStatus(data) {
  const foldersValid = Array.isArray(data.folders) && data.folders.every(folder =>
    isPath(folder.path) && typeof folder.name === 'string' &&
    ['available', 'readable', 'writable'].every(key => isFlag(folder[key])));
  const backup = data.backup;
  if (!['preview', 'fnos'].includes(data.mode) || !foldersValid || !backup ||
      !nullablePath(backup.root) || !nullablePath(backup.backupDir) ||
      !isFlag(backup.custom) || !isFlag(backup.busy)) {
    throw new Error('设置响应无效，请刷新重试');
  }
  if (data.error) throw new Error(String(data.error));
  return data;
}

function validateBrowse(data) {
  if (!nullablePath(data.path) || !nullablePath(data.parent) ||
      !isFlag(data.canSelect) || !isFlag(data.canWrite) || !Array.isArray(data.folders) ||
      !data.folders.every(folder => isPath(folder.path) && typeof folder.name === 'string')) {
    throw new Error('目录响应无效，请重新读取');
  }
  return data;
}

export function mount(document, fetchFn = document.defaultView.fetch.bind(document.defaultView), authorizeFn = authorizeWithFnos) {
  const window = document.defaultView;
  const el = id => document.getElementById(id);
  const dialog = el('folder-dialog');
  let snapshot = null;
  let stale = true;
  let statusLoading = false;
  let saving = false;
  let authorizing = false;
  let authorization = null;
  let statusVersion = 0;
  let session = null;
  let opener = null;
  let current = null;
  let browseLoading = false;
  let browseVersion = 0;
  let lastBrowsePath = null;
  let authorizedFolders = [];
  let authorizedLoaded = false;
  let authorizedStale = true;
  let authorizedVersion = 0;

  function message(id, text = '', error = false) {
    for (const target of [el(id), id === 'page-status' ? el('backup-page-status') : null].filter(Boolean)) {
      target.textContent = text;
      target.classList.toggle('error', error);
    }
  }

  function node(tag, className, text) {
    const result = document.createElement(tag);
    result.className = className;
    result.textContent = text;
    return result;
  }

  async function request(action, body, signal) {
    const controller = new window.AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const checkAbort = () => {
      if (controller.signal.aborted) throw new window.DOMException('请求已终止', 'AbortError');
    };
    const timeout = window.setTimeout(() => controller.abort(), action === 'revoke' ? 35000 : 15000);
    const options = { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin',
      signal: controller.signal, headers: { Accept: 'application/json' } };
    if (body === undefined) options.cache = 'no-store';
    else {
      options.headers['Content-Type'] = 'application/json';
      options.headers['x-monitor-token'] = document.querySelector('meta[name="monitor-token"]')?.content || '';
      options.body = JSON.stringify(body);
    }
    let sent = false;
    try {
      checkAbort();
      const configuredBase = document.querySelector('meta[name="folder-api-base"]')?.content;
      const base = configuredBase || 'api/folders/';
      if (body !== undefined && configuredBase) {
        const healthUrl = new window.URL('../health', new window.URL(base, window.location.href));
        const health = await fetchFn(healthUrl.href, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
          headers: { 'x-panel-origin': window.location.origin, Accept: 'application/json' } });
        const grant = await health.json();
        if (!health.ok || grant?.ok !== true || typeof grant.token !== 'string' || !grant.token) {
          throw new Error('管理授权已失效，请从飞牛面板重新打开');
        }
        options.headers['x-monitor-token'] = grant.token;
      }
      checkAbort();
      sent = true;
      const response = await fetchFn(`${base}${action}`, options);
      const data = await response.json();
      checkAbort();
      if (!response.ok || data?.ok !== true) {
        throw Object.assign(new Error(data?.error || `请求失败（HTTP ${response.status}）`), { code: data?.code, outcome: data?.outcome });
      }
      return data;
    } catch (error) {
      const reason = error?.name === 'AbortError' ? new Error('请求超时，请刷新后重试') : error;
      if (body !== undefined && !sent) throw Object.assign(new Error(errorText(reason)), { outcome: 'not_started' });
      throw reason;
    } finally {
      window.clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  }

  function writeBlocked() { return !snapshot || stale || statusLoading || saving || authorizing; }
  function folderState(path) { return snapshot?.folders.find(folder => folder.path === path); }
  function selectionError() {
    if (!current || current.path === null) return '请点击列表进入要选择的文件夹';
    const known = folderState(current.path);
    if (known && (!known.available || !known.readable)) return known.error || '此目录不可用或没有读取权限';
    if (!current.canSelect) return '此目录不可选择，请检查系统权限';
    if (!current.canWrite || known?.writable === false) return known?.error || '此目录不可写，不能用作备份位置';
    return '';
  }

  function syncControls() {
    const blocked = writeBlocked();
    const backupReason = snapshot?.backup.busy ? '备份任务进行中，请稍后更改' : '';
    el('refresh').disabled = statusLoading || saving || authorizing;
    el('refresh').setAttribute('aria-busy', String(statusLoading));
    el('choose-backup').disabled = blocked || !!backupReason;
    el('default-backup').disabled = blocked || !!backupReason || snapshot?.backup.custom !== true;
    el('choose-backup').title = backupReason;
    el('default-backup').title = backupReason || (snapshot?.backup.custom === false ? '当前已使用默认位置' : '');
    for (const button of el('authorized-list').querySelectorAll('button')) button.disabled = blocked || authorizedStale;
    el('stale-note').hidden = !snapshot || !stale;
    el('main-authorize-folder').disabled = blocked || snapshot?.mode !== 'fnos' || !!session;
    el('authorize-folder').hidden = true;
    el('authorize-folder').disabled = true;
    if (!session) return;
    const pickerBlocked = blocked || browseLoading;
    el('picker-root').disabled = pickerBlocked;
    el('picker-up').disabled = pickerBlocked || !current || current.path === null;
    el('picker-refresh').disabled = statusLoading || saving || authorizing || browseLoading;
    el('picker-confirm').disabled = pickerBlocked || !!selectionError() || !!backupReason;
    el('picker-confirm').title = backupReason || selectionError();
    el('picker-confirm').setAttribute('aria-busy', String(saving));
    el('picker-list').setAttribute('aria-busy', String(browseLoading || authorizing));
    for (const button of el('picker-list').querySelectorAll('button')) {
      const known = folderState(button.dataset.path);
      button.disabled = pickerBlocked || !!known && (!known.available || !known.readable);
    }
  }

  function renderSnapshot() {
    el('preview-note').hidden = snapshot.mode !== 'preview';
    renderAuthorizedRows();
    el('backup-dir').textContent = snapshot.backup.custom
      ? snapshot.backup.backupDir || '未设置' : '@appshare/hermes-agent/backups';
    message('backup-status', [snapshot.backup.busy ? '备份任务进行中，暂时不能更改位置。' : '',
      snapshot.backup.error || ''].filter(Boolean).join(' '), !!snapshot.backup.error);
  }

  function clearSelection() {
    browseVersion++;
    current = null;
    browseLoading = false;
    el('picker-path').textContent = '尚未选择文件夹';
    el('selected-backup-dir').textContent = '尚未选择文件夹';
    el('picker-list').replaceChildren();
    el('picker-empty').hidden = true;
  }

  function renderAuthorizedRows() {
    const rows = authorizedFolders.map(folder => {
      const row = node('li', 'folder-row', '');
      const info = node('div', 'folder-info', '');
      info.append(node('p', 'folder-name', folder.name || folder.path), node('p', 'path', folder.path));
      const known = folderState(folder.path);
      if (known) {
        info.append(node('p', 'folder-permission', !known.available ? '不可用' : !known.readable ? '不可读' : known.writable ? '可读写' : '只读'));
        if (known.error) info.append(node('p', 'folder-error error', String(known.error)));
      }
      const revoke = node('button', 'revoke-folder', '撤销授权');
      revoke.type = 'button';
      revoke.setAttribute('aria-label', `撤销授权：${folder.path}`);
      revoke.title = '撤销这项 fnOS 共享授权，不删除文件';
      revoke.addEventListener('click', () => mutate('revoke', folder.path, '已撤销访问权限，文件保持不变。'));
      row.append(info, revoke);
      return row;
    });
    el('authorized-list').replaceChildren(...rows);
    return rows;
  }

  function renderAuthorized(data) {
    authorizedFolders = data.folders;
    const rows = renderAuthorizedRows();
    authorizedVersion++;
    authorizedLoaded = true;
    authorizedStale = false;
    syncControls();
    el('authorized-list').setAttribute('aria-busy', 'false');
    message('authorized-status', rows.length ? '' : '尚未授权文件夹，点击“添加授权文件夹”添加。');
  }

  async function loadAuthorized(signal) {
    const version = ++authorizedVersion;
    authorizedStale = true;
    syncControls();
    el('authorized-list').setAttribute('aria-busy', 'true');
    message('authorized-status', '正在读取授权目录…');
    try {
      const data = await request('authorized', undefined, signal);
      if (!validPaths(data.folders)) throw new Error('授权目录响应无效');
      if (version !== authorizedVersion) return false;
      renderAuthorized(data);
      return true;
    } catch (error) {
      if (version === authorizedVersion) message('authorized-status', `授权目录读取失败：${errorText(error)}。${authorizedLoaded ? '当前为旧信息，请刷新重试。' : '请刷新重试。'}`, true);
      return false;
    } finally {
      if (version === authorizedVersion) el('authorized-list').setAttribute('aria-busy', 'false');
    }
  }

  async function loadStatus(successMessage = '', signal) {
    if (statusLoading) return false;
    const version = ++statusVersion;
    statusLoading = true;
    stale = true;
    message('page-status', '正在读取设置…');
    syncControls();
    try {
      const next = validateStatus(await request('status', undefined, signal));
      if (version !== statusVersion) return false;
      snapshot = next;
      if (snapshot.mode === 'fnos' && authorizeFn === authorizeWithFnos) void preparePicker().catch(() => {});
      stale = false;
      renderSnapshot();
      message('page-status', successMessage);
      return true;
    } catch (error) {
      if (version !== statusVersion) return false;
      const text = `读取失败：${errorText(error)}。${snapshot ? '当前显示为旧信息' : '尚未读取设置'}，请刷新后再操作。`;
      message('page-status', text, true);
      if (session) {
        current = null;
        message('picker-status', '设置未能刷新，请在此刷新或取消后重试。', true);
      }
      return false;
    } finally {
      if (version === statusVersion) {
        statusLoading = false;
        syncControls();
      }
    }
  }

  async function refresh(includeAuthorized = true) {
    if (statusLoading || saving || authorizing) return;
    const active = session;
    const path = lastBrowsePath;
    // 作废旧读取，但保留目录视图；设置读取与后续 browse 之间也不能确认。
    const version = active ? ++browseVersion : browseVersion;
    if (active) browseLoading = true;
    const [loaded] = await Promise.all([loadStatus(), includeAuthorized && !active && loadAuthorized()]);
    if (active && session === active && version === browseVersion) {
      browseLoading = false;
      if (loaded) await browse(path, true);
      else syncControls();
    }
  }

  function renderBrowse() {
    el('picker-path').textContent = current.path ?? '授权文件夹列表';
    el('selected-backup-dir').textContent = current.path === null ? '尚未选择文件夹' : `${current.path.replace(/[\\/]+$/, '')}/backups`;
    const rows = current.folders.map(folder => {
      const row = node('li', '', '');
      const button = node('button', 'browse-folder', '');
      button.type = 'button';
      button.dataset.path = folder.path;
      button.setAttribute('aria-label', `打开文件夹：${folder.name || folder.path}`);
      button.append(node('span', 'folder-name', `${folder.name || folder.path} ›`), node('span', 'path', folder.path));
      const known = folderState(folder.path);
      if (known && (!known.available || !known.readable || !known.writable || known.error)) {
        const text = known.error || (!known.available ? '目录不可用' : !known.readable ? '没有读取权限' : '只读');
        button.append(node('span', 'folder-error', String(text)));
        button.title = String(text);
      }
      button.addEventListener('click', () => { if (!button.disabled) void browse(folder.path); });
      row.append(button);
      return row;
    });
    el('picker-list').replaceChildren(...rows);
    el('picker-empty').hidden = rows.length > 0;
    el('picker-empty').textContent = current.path === null
      ? snapshot.mode === 'fnos' ? '尚无已授权文件夹。请关闭本窗口，回“共享文件夹”卡片点击“添加授权文件夹”。' : '预览中暂无可浏览的文件夹。'
      : '此目录没有子文件夹。';
    const problem = selectionError();
    message('picker-status', current.path === null ? '点击列表进入文件夹后，可选择当前文件夹或继续进入子文件夹。' : problem || '可选择当前文件夹。',
      !!problem && current.path !== null);
  }

  async function browse(path, retain = false) {
    if (!session || writeBlocked() || browseLoading) return;
    const body = el('picker-list').closest('.dialog-body');
    const scrollTop = body?.scrollTop || 0;
    if (retain) browseVersion++;
    else clearSelection();
    lastBrowsePath = path;
    browseLoading = true;
    const version = browseVersion;
    const active = session;
    message('picker-status', '正在读取目录…');
    syncControls();
    try {
      const data = validateBrowse(await request(`browse${path === null ? '' : `?path=${encodeURIComponent(path)}`}`));
      if (version !== browseVersion || session !== active) return;
      current = data;
      renderBrowse();
      if (retain && body) body.scrollTop = scrollTop;
    } catch (error) {
      if (version !== browseVersion || session !== active) return;
      // 旧列表只供查看，不能用旧的权限判定提交。
      current = null;
      message('picker-status', `读取目录失败：${errorText(error)}。请刷新或返回已授权目录。`, true);
    } finally {
      if (version === browseVersion && session === active) {
        browseLoading = false;
        syncControls();
      }
    }
  }

  function openPicker() {
    if (writeBlocked() || session || snapshot.backup.busy) return;
    session = { controller: new window.AbortController() };
    opener = el('choose-backup');
    clearSelection();
    lastBrowsePath = null;
    message('picker-status');
    syncControls();
    try {
      dialog.showModal();
      el('picker-cancel').focus();
    } catch (error) {
      session = null;
      message('page-status', `无法打开目录选择器：${errorText(error)}`, true);
      return;
    }
    void browse(null);
  }

  function restoreFocus() {
    if (opener?.isConnected && !opener.disabled) opener.focus();
    else el('page-title').focus();
  }

  function finishClose() {
    if (!session) return;
    session.controller.abort();
    session = null;
    clearSelection();
    syncControls();
    restoreFocus();
  }

  function closePicker(cancelled = true) {
    if (dialog.open) dialog.close();
    // 同步失效化，防止原生 close 事件派发前的请求回包复用旧选择。
    finishClose();
    if (cancelled && !saving) message('page-status', '未选择');
  }

  async function mutate(action, path, successMessage, signal) {
    if (signal?.aborted || writeBlocked() || (action === 'revoke' && authorizedStale) || (action === 'backup' && snapshot.backup.busy)) return false;
    const active = session;
    const removing = action === 'revoke';
    saving = true;
    message('page-status', removing ? '正在撤销访问权限，等待服务器确认…' : '正在保存，等待服务器确认…');
    if (active) message('picker-status', '正在保存，等待服务器确认…');
    syncControls();
    let accepted = false;
    try {
      await request(action, { path }, signal);
      accepted = true;
      if (action === 'backup') document.dispatchEvent(new window.CustomEvent('hermes:backup-location'));
      if (removing) {
        const [loaded, authorized] = await Promise.all([loadStatus('正在同步授权目录…'), loadAuthorized()]);
        if (loaded) message('page-status', authorized ? successMessage : '已撤销访问权限，但授权目录未能刷新，当前显示为旧信息，请刷新核实。', !authorized);
      } else await loadStatus(successMessage, signal);
    } catch (error) {
      if (signal?.aborted && error.outcome === 'not_started') return false;
      if (['not_started', 'incomplete'].includes(error.outcome)) {
        const [loaded, authorized] = await Promise.all([loadStatus('', signal), removing ? loadAuthorized() : true]);
        const label = error.outcome === 'incomplete' ? '撤权未完成' : removing ? '撤权未执行' : '保存未执行';
        message('page-status', `${label}：${errorText(error)}${loaded && authorized ? '' : '。目录状态未能全部刷新，请刷新核实'}`, true);
        if (active && session === active) message('picker-status', `${label}：${errorText(error)}`, true);
        return false;
      }
      // 写请求失败时结果可能不确定；不乐观更新，也不自动重发。
      stale = true;
      message('page-status', `保存未确认：${errorText(error)}。保留上次显示，请刷新核实后再操作。`, true);
      if (active && session === active) {
        clearSelection();
        message('picker-status', '保存未确认，请刷新设置后重新选择；不会自动重试。', true);
      }
      if (removing) await loadAuthorized();
    } finally {
      saving = false;
      syncControls();
      if (accepted && active && session === active) closePicker(false);
      else if (!session && document.activeElement === el('page-title')) restoreFocus();
    }
    return accepted;
  }

  async function authorizeMain() {
    if (writeBlocked() || session || snapshot.mode !== 'fnos') return;
    const active = { controller: new window.AbortController() };
    authorization = active;
    authorizing = true;
    const isActive = () => authorization === active && !active.controller.signal.aborted;
    message('page-status', '正在请求 fnOS 文件夹授权…');
    syncControls();
    try {
      const result = await authorizeFn({ signal: active.controller.signal });
      if (!isActive()) return;
      if (result === null || result === undefined || result === false || result?.cancelled === true ||
          Array.isArray(result) && result.length === 0) {
        message('page-status', '未选择文件夹');
        return;
      }
      const paths = Array.isArray(result) ? Array.from(result, item => typeof item === 'string' ? item : item?.path) : [];
      // 必须校验整个返回值，混合无效项不能静默过滤后继续处理其他路径。
      if (!paths.length || !paths.every(path => typeof path === 'string' && path.startsWith('/') && !/[\u0000-\u001f\u007f]/.test(path))) {
        message('page-status', '未取得明确的文件夹路径，请核对下方列表。', true);
        return;
      }
      const [loaded, authorized] = await Promise.all([
        loadStatus('', active.controller.signal), loadAuthorized(active.controller.signal),
      ]);
      if (!isActive()) return;
      if (!loaded || !authorized) {
        if (loaded && !authorized) message('page-status', el('authorized-status').textContent, true);
        return;
      }
      if (snapshot.mode !== 'fnos') {
        message('page-status', '当前已是预览模式，未添加授权文件夹。', true);
        return;
      }
      for (const path of new Set(paths)) {
        if (!isActive()) return;
        // 同步交棒给 mutate 的 saving 锁；任何 await 之前恢复整条授权链的锁。
        authorizing = false;
        const registering = mutate('add', path, '已添加授权文件夹。', active.controller.signal);
        authorizing = true;
        syncControls();
        if (!await registering || stale) return;
      }
    } catch (error) {
      if (isActive()) message('page-status', error?.name === 'AbortError' ? '未选择文件夹' : `授权失败：${errorText(error)}`, error?.name !== 'AbortError');
    } finally {
      if (authorization === active) {
        authorization = null;
        authorizing = false;
        syncControls();
      }
    }
  }

  el('main-authorize-folder').addEventListener('click', authorizeMain);
  el('picker-root').textContent = '返回授权列表';
  el('picker-up').textContent = '返回上一级';
  el('picker-refresh').textContent = '刷新列表';
  el('refresh').textContent = '刷新列表';
  el('refresh').addEventListener('click', () => refresh());
  el('choose-backup').addEventListener('click', openPicker);
  el('default-backup').addEventListener('click', () => {
    if (snapshot?.backup.custom) void mutate('backup', null, '已使用默认位置，旧目录的数据保持不动。');
  });
  el('picker-root').addEventListener('click', () => browse(null));
  el('picker-up').addEventListener('click', () => {
    if (current?.path) void browse(current.parent);
  });
  el('picker-refresh').addEventListener('click', () => stale ? refresh() : browse(lastBrowsePath, true));
  el('picker-confirm').addEventListener('click', () => {
    if (!session || el('picker-confirm').disabled || selectionError()) return;
    void mutate('backup', current.path, '备份位置已更新，旧目录的数据保持不动。');
  });
  el('picker-cancel').addEventListener('click', closePicker);
  dialog.addEventListener('cancel', event => { event.preventDefault(); closePicker(); });
  dialog.addEventListener('close', () => { if (!dialog.open) finishClose(); });

  const ready = Promise.all([loadStatus(), loadAuthorized()]);
  return { ready, refresh, leave() {
    if (authorization) {
      authorization.controller.abort();
      authorization = null;
      authorizing = false;
      // 允许新视图读取；不让旧授权链的迟到读取或 finally 覆盖新状态。
      if (statusLoading) { statusVersion++; statusLoading = false; }
      authorizedVersion++;
      el('authorized-list').setAttribute('aria-busy', 'false');
      syncControls();
    }
    if (session) closePicker(!saving);
  } };
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.body?.classList.contains('folder-page')) {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => mount(document), { once: true });
  else mount(document);
}
