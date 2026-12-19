import { mount } from './app.js';
import { authorizeFolder, preparePicker, selectDirectory } from './fnos-picker.js';

export async function mountPanel(document, fetchFn = document.defaultView.fetch.bind(document.defaultView)) {
  const window = document.defaultView;
  // 内嵌 WebApp 的 SDK 只能握手直接父页，由面板承接 fnOS 授权。
  window.hermesFolderPicker = { authorizeFolder, preparePicker, selectDirectory };
  const shared = document.getElementById('sharedFolders');
  const backup = document.getElementById('backupFolderSettings');
  const controller = new window.AbortController();
  const timer = window.setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetchFn(new URL('./', import.meta.url).href, {
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
    });
    if (!response.ok) throw new Error('共享设置加载失败，请刷新页面重试。');
    const page = new window.DOMParser().parseFromString(await response.text(), 'text/html');
    const content = page.querySelector('main');
    const backupSection = page.getElementById('folder-backup-section');
    const dialog = page.getElementById('folder-dialog');
    const apiBase = page.querySelector('meta[name="folder-api-base"]');
    if (!content || !backupSection || !dialog || !apiBase?.content) throw new Error('共享设置页面不完整，请刷新重试。');
    let meta = document.querySelector('meta[name="folder-api-base"]');
    if (!meta) { meta = document.createElement('meta'); meta.name = 'folder-api-base'; document.head.append(meta); }
    meta.content = apiBase.content;
    backupSection.hidden = false;
    const backupMessage = document.createElement('p');
    backupMessage.id = 'backup-page-status';
    backupMessage.className = 'status';
    backupMessage.setAttribute('role', 'status');
    backupMessage.setAttribute('aria-live', 'polite');
    backupSection.append(backupMessage);
    backup.replaceChildren(backupSection);
    const header = content.querySelector('.page-header');
    const title = header.querySelector('#page-title');
    const heading = document.createElement('span');
    heading.id = title.id;
    heading.className = 'card-title';
    heading.tabIndex = -1;
    heading.textContent = title.textContent;
    title.replaceWith(heading);
    header.className = 'card-head compact-card-head';
    header.querySelector('#refresh').className = 'btn btn-sm';
    const body = document.createElement('div');
    body.className = 'card-body';
    body.append(...Array.from(content.childNodes).filter(node => node !== header));
    shared.replaceChildren(header, body);
    document.body.append(dialog);
    const app = mount(document, fetchFn);
    document.addEventListener('hermes:view', event => {
      app.leave();
      if (['settings', 'backup'].includes(event.detail)) void app.refresh(event.detail === 'settings');
    });
    await app.ready;
    return app;
  } catch (error) {
    for (const container of [shared, backup]) {
      const message = document.createElement('p');
      message.setAttribute('role', 'alert');
      message.textContent = error.name === 'AbortError' ? '共享设置加载超时，请刷新页面重试。' : error.message;
      container.replaceChildren(message);
    }
    return null;
  } finally { window.clearTimeout(timer); }
}

if (typeof document !== 'undefined' && document.getElementById('sharedFolders')) void mountPanel(document);
