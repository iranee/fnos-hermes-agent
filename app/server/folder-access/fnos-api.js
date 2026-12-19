import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { absoluteDirectory, failure } from './settings.js';

export function createFnosApi({ appName = 'hermes-agent', env = process.env, request = http.request,
  socketPath = '/var/run/trim_open_gateway_apiscope.socket' } = {}) {
  async function call(req, data = {}, operation = '查询') {
    const token = env.TRIM_API_TOKEN;
    if (!token) throw Object.assign(failure('fnOS 开放接口尚未就绪，请通过应用中心启动应用', 503), operation === '撤销' ? { outcome: 'not_started' } : {});
    const payload = JSON.stringify({ reqId: randomUUID(), req, appName, data });
    return new Promise((resolve, reject) => {
      let sent = false;
      try {
        const connection = request({ socketPath, path: '/api/v1/trimapp', method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), authorization: `Bearer ${token}` } }, response => {
          let size = 0;
          const chunks = [];
          response.on('data', chunk => {
            size += chunk.length;
            if (size > 1024 * 1024) connection.destroy(failure('fnOS 授权响应过大', 502));
            else chunks.push(chunk);
          });
          response.on('error', () => reject(failure('fnOS 授权响应中断，请重试', 502)));
          response.on('end', () => {
            if (response.statusCode !== 200) return reject(failure(`无法${operation} fnOS 授权，请检查应用的开放接口权限`, 503));
            try {
              const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
              if (result.code !== 0) throw failure(`fnOS 拒绝${operation}授权，请检查应用的开放接口权限`, 403);
              resolve(result.data);
            } catch (error) { reject(error.status ? error : failure('fnOS 授权响应格式无效', 502)); }
          });
        });
        connection.setTimeout(8000, () => connection.destroy(failure(`fnOS 授权${operation}超时，请刷新核实后重试`, 504)));
        connection.on('error', error => reject(error.status ? error : failure('fnOS 授权接口连接失败，请检查系统版本与应用权限', 503)));
        sent = true;
        connection.end(payload);
      } catch { reject(Object.assign(failure('fnOS 授权接口连接失败，请检查系统版本与应用权限', 503),
        operation === '撤销' ? { outcome: sent ? 'unknown' : 'not_started' } : {})); }
    });
  }
  async function list() {
    const result = await call('trim.file.getSharedAccessibleFolders');
    if (!Array.isArray(result?.paths)) throw failure('fnOS 授权目录列表格式无效', 502);
    return result.paths.map(absoluteDirectory);
  }
  async function checkUser(path, uid, write = false) {
    if (!Number.isSafeInteger(uid) || uid < 0) throw failure('无法确认当前 fnOS 用户', 403);
    const result = await call('trim.file.checkUserACL', { uid, path });
    if (Array.isArray(result) && result.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
      throw failure('fnOS 用户权限响应格式无效', 502);
    }
    const acl = Array.isArray(result) && result.find(item => item.path === path);
    if (!acl || acl.readable !== true || write && acl.writable !== true) {
      throw failure(write ? '当前用户没有此目录的写入权限' : '当前用户没有此目录的读取权限', 403);
    }
    return acl;
  }
  async function revoke(path) {
    const result = await call('trim.file.delSharedAccessibleFolder', { path: absoluteDirectory(path) }, '撤销');
    if (result?.suc !== true) throw failure('fnOS 未确认撤销共享授权，清单未移除，请刷新核实', 502);
  }
  return { list, checkUser, revoke };
}
