import { createSharedStorage } from '../shared-storage.js';
import { authorizePanel, authorizedOrigin, requestOrigin, panelDenied } from '../fnos-access.js';
import { createSettings } from './settings.js';
import { createFnosApi } from './fnos-api.js';
import { createDirectoryAccess } from './directory-access.js';
import { createSwitchableBackup } from './backup-switch.js';
import { createFolderApi } from './folder-api.js';
import { createFolderAssets } from './static-assets.js';

// 只能挂到现有 fnOS 网关的受信任入口；不单独监听接受客户端身份头的 TCP 端口。
export function createFolderFeature({ backupOptions, appDir, varDir, token, env = process.env, basePath = '/app/hermes-agent' }) {
  const { dataDir } = backupOptions;
  const settings = createSettings({ dataDir });
  const grants = createFnosApi({ env });
  const protectedPaths = [appDir, varDir, dataDir];
  const access = createDirectoryAccess({ settings, grants, protectedPaths });
  const defaultStorage = createSharedStorage({ appDir, varDir, dataDir, env });
  const backupSwitch = createSwitchableBackup({
    options: { ...backupOptions, appDir, varDir }, defaultStorage,
    readSelection: () => settings.read().backupRoot,
    saveSelection: root => settings.saveBackupRoot(root),
    validateSelection: root => root === null ? null : access.validate(root, { write: true }),
  });
  const authorize = req => {
    const refused = authorizePanel(req, token);
    if (refused) return refused;
    if ((req.headers.has('origin') || req.method === 'POST') && !requestOrigin(req) && !authorizedOrigin(req, token)) {
      return panelDenied('PANEL_ORIGIN', '请从当前飞牛管理面板操作');
    }
    return null;
  };
  const assets = createFolderAssets({ basePath });
  const api = createFolderApi({ settings, backupSwitch, authorize,
    accessForRequest: req => {
      const rawUid = req.headers.get('x-trim-userid') || '';
      const uid = /^\d+$/.test(rawUid) ? Number(rawUid) : NaN;
      return createDirectoryAccess({ settings, grants, protectedPaths,
        authorize: (folder, write) => grants.checkUser(folder, uid, write) });
    },
  });
  return {
    matches: localPath => api.matches(localPath) || assets.matches(localPath),
    handle(req, localPath = new URL(req.url).pathname) {
      if (localPath.startsWith(`${basePath}/`)) localPath = localPath.slice(basePath.length);
      if (api.matches(localPath)) return api.handle(req, localPath);
      return authorizePanel(req, token) || assets.handle(req, localPath);
    },
    backup: backupSwitch.backup, settings, syncFolders: () => access.sync(),
  };
}
