import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const assets = new Map([
  ['/folders', ['index.html', 'text/html']],
  ['/folders/', ['index.html', 'text/html']],
  ['/folders/style.css', ['style.css', 'text/css']],
  ['/folders/app.js', ['app.js', 'text/javascript']],
  ['/folders/panel.js', ['panel.js', 'text/javascript']],
  ['/folders/fnos-picker.js', ['fnos-picker.js', 'text/javascript']],
  ['/folders/vendor/trim-app.js', ['vendor/trim-app.js', 'text/javascript']],
  ['/folders/auth-callback.html', ['auth-callback.html', 'text/html']],
  ['/folders/auth-callback.js', ['auth-callback.js', 'text/javascript']],
]);

export function createFolderAssets({ basePath = '/app/hermes-agent' } = {}) {
  if (basePath !== '' && !/^\/app\/[a-zA-Z0-9_-]+$/.test(basePath)) throw new TypeError('文件夹页面需要有效的应用网关路径');
  function handle(req, localPath) {
    const asset = assets.get(localPath);
    if (!asset) return new Response('Not Found', { status: 404 });
    if (req.method !== 'GET') return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET' } });
    if (localPath === '/folders') return new Response(null, { status: 308, headers: { location: `${basePath}/folders/`, 'cache-control': 'no-store' } });
    let content = fs.readFileSync(fileURLToPath(new URL(`ui/${asset[0]}`, import.meta.url)));
    if (asset[0] === 'index.html') content = Buffer.from(content.toString().replace('name="folder-api-base" content=""',
      `name="folder-api-base" content="${basePath}/api/folders/"`));
    return new Response(content, { headers: {
      'content-type': `${asset[1]}; charset=utf-8`, 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'self'",
    } });
  }
  return { handle, matches: path => assets.has(path) };
}
