import fs from 'node:fs';
import path from 'node:path';
import { readJSON, saveJSON } from '../backup-state.js';

export const SETTINGS_FILE = '.fnos-folders.json';
export const failure = (message, status = 400) => Object.assign(new Error(message), { status });

export function absoluteDirectory(value) {
  if (typeof value !== 'string' || !value || /[\p{Cc}\p{Cs}]/u.test(value) || !path.isAbsolute(value)) {
    throw failure('请选择有效的绝对目录路径');
  }
  return path.resolve(value);
}

function validate(value) {
  if (!value || value.schema !== 1 || !Array.isArray(value.folders) || value.folders.length > 128 ||
      !Object.hasOwn(value, 'backupRoot') || Object.keys(value).some(key => !['schema', 'folders', 'backupRoot'].includes(key))) {
    throw failure('目录设置无法读取，请检查设置文件，原内容未改动', 503);
  }
  for (const folder of value.folders) if (absoluteDirectory(folder) !== folder) throw failure('目录设置包含未规范化的路径', 503);
  if (new Set(value.folders).size !== value.folders.length) throw failure('目录设置包含重复路径', 503);
  if (value.backupRoot !== null && absoluteDirectory(value.backupRoot) !== value.backupRoot) throw failure('备份位置设置无效', 503);
  return value;
}

export function createSettings({ dataDir }) {
  const file = path.join(absoluteDirectory(dataDir), SETTINGS_FILE);
  function read() {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return { schema: 1, folders: [], backupRoot: null };
    return validate(readJSON(file, 128 * 1024));
  }
  function write(next) {
    validate(next);
    if (Buffer.byteLength(JSON.stringify(next)) + 1 > 128 * 1024) throw failure('目录清单过长，请减少目录数量');
    saveJSON(file, next);
  }
  return {
    file,
    read,
    replaceFolders(folders) {
      folders = [...new Set(folders.map(folder => absoluteDirectory(folder)))];
      const current = read();
      if (folders.length !== current.folders.length || folders.some((folder, index) => folder !== current.folders[index])) {
        write({ ...current, folders });
      }
    },
    saveBackupRoot(folder) {
      const current = read();
      write({ ...current, backupRoot: folder === null ? null : absoluteDirectory(folder) });
    },
  };
}
