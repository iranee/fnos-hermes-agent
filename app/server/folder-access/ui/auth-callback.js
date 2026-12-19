import TrimApp from './vendor/trim-app.js';

const appName = document.querySelector('meta[name="fnos-app-name"]').content;
const result = new TrimApp({ appName }).parseAppAuthCallback(location.href);
const valid = result.appName === appName && result.method === 'pickSharedFile' && typeof result.state === 'string' &&
  ['success', 'cancel', 'error'].includes(result.status);
if (valid && window.opener) {
  window.opener.postMessage({ type: 'hermes-folder-auth', result }, location.origin);
  document.querySelector('#result').textContent = '请返回文件夹设置页面。';
} else {
  document.querySelector('#result').textContent = '无法关联此次授权，请返回文件夹设置页面重新选择。';
}
