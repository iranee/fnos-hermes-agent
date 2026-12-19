let sdkPromise;
const appName = () => document.querySelector('meta[name="fnos-app-name"]')?.content || 'hermes-agent';

function parentPicker() {
  let host = window;
  try {
    while (host.parent && host.parent !== host) {
      host = host.parent;
      if (host.location.origin !== window.location.origin) return null;
      const picker = host.hermesFolderPicker;
      if (picker && ['preparePicker', 'authorizeFolder', 'selectDirectory'].every(name => typeof picker[name] === 'function')) return picker;
    }
  } catch {}
  return null;
}
async function sdk() {
  sdkPromise ||= import('./vendor/trim-app.js').then(async ({ default: TrimApp }) => {
    const instance = new TrimApp({ appName: appName() });
    let timer;
    try {
      await Promise.race([instance.ready(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('连接飞牛超时')), 10000);
      })]);
      return instance;
    } finally { clearTimeout(timer); }
  }).catch(error => {
    sdkPromise = null;
    const reason = error?.code === 'ConnectionTimeout' ? '与飞牛宿主连接超时' : error?.message || '初始化失败';
    throw new Error(`无法连接 fnOS 文件夹选择器：${reason}。已有授权目录仍可选择，请从飞牛控制面板重试授权`);
  });
  return sdkPromise;
}

export async function preparePicker() {
  const parent = parentPicker();
  if (parent) return parent.preparePicker();
  await sdk();
}

function abortable(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(Object.assign(new Error('未选择'), { name: 'AbortError' })); };
    if (signal.aborted) { promise.catch(() => {}); abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function cancelled(error) {
  if (error === null || error === undefined || error === '') return true;
  return [error, error?.name, error?.code, error?.message, error?.msg].some(value =>
    typeof value === 'string' && /^(cancel|cancelled|canceled|AbortError|取消|用户取消)$/i.test(value.trim()));
}

export async function selectDirectory() {
  const parent = parentPicker();
  if (parent) return parent.selectDirectory();
  const client = await sdk();
  if (client.isStandaloneWeb) throw new Error('请从飞牛桌面选择目录，或使用下方已授权目录列表');
  try {
    const paths = await client.pickFile({ directory: true, multiple: false, title: '选择文件夹', okText: '选择' });
    return paths?.length ? paths[0] : null;
  } catch (error) { if (cancelled(error)) return null; throw error; }
}

export async function authorizeFolder({ signal } = {}) {
  const parent = parentPicker();
  if (parent) return parent.authorizeFolder({ signal });
  const client = await abortable(sdk(), signal);
  if (!client.isStandaloneWeb) {
    try {
      const result = await abortable(client.pickSharedFile({ title: '授权文件夹给 Hermes', okText: '授权', multiple: false, sidebarGroup: ['myFiles', 'otherShare', 'favorites'] }), signal);
      // fnOS 选择器取消或关闭时不带原因地拒绝，宿主把它补成 code 1 / "Operation failed"。
      const unexplained = result?.code === 1 && result.msg === 'Operation failed' && !result.data?.length;
      if (!result || result.code !== 0 && (cancelled(result) || unexplained)) return null;
      if (result.code !== 0) throw new Error(result.msg || '未完成目录授权，请使用 fnOS 管理员账号');
      return Array.isArray(result.data) && result.data.length ? result.data : null;
    } catch (error) { if (cancelled(error)) return null; throw error; }
  }
  const state = crypto.randomUUID();
  const popup = window.open('about:blank', `hermes-folder-${state}`, 'popup,width=800,height=640');
  if (!popup) throw new Error('浏览器拦截了授权窗口，请允许本站弹出窗口后重试');
  return new Promise((resolve, reject) => {
    let finished = false;
    const cleanup = () => { finished = true; window.removeEventListener('message', receive); signal?.removeEventListener('abort', abort); clearInterval(closed); clearTimeout(timeout); };
    const receive = event => {
      const result = event.data?.result;
      if (event.origin !== location.origin || event.source !== popup || event.data?.type !== 'hermes-folder-auth' ||
          result?.state !== state || result.appName !== appName() || result.method !== 'pickSharedFile') return;
      if (!['success', 'cancel', 'error'].includes(result.status)) return;
      cleanup(); popup.close();
      if (result.status === 'error') reject(new Error('fnOS 未批准目录授权，请检查权限'));
      else resolve(result.status === 'success' && Array.isArray(result.path) && result.path.length ? result.path : null);
    };
    const closed = setInterval(() => { if (popup.closed) { cleanup(); resolve(null); } }, 500);
    const timeout = setTimeout(() => { cleanup(); popup.close(); reject(new Error('目录授权已超时，请重新选择')); }, 300000);
    const abort = () => { cleanup(); popup.close(); resolve(null); };
    window.addEventListener('message', receive);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    client.buildAppAuthUrl('pickSharedFile', {
      appName: appName(), state, redirectUri: `/app/${encodeURIComponent(appName())}/folders/auth-callback.html`,
      sidebarGroup: ['myFiles', 'otherShare', 'favorites'],
    }).then(url => { if (!finished) popup.location.replace(url); }).catch(() => {
      if (finished) return;
      cleanup(); popup.close(); reject(new Error('无法打开 fnOS 授权页面，请从飞牛应用入口重试'));
    });
  });
}
