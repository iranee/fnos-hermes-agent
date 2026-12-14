import { authorizePanel, authorizedOrigin, requestOrigin, panelDenied } from "./fnos-access.js";
import { backupName } from "./backup-state.js";

const routes = new Map([
  ["/api/backup/status", "GET"], ["/api/backup/list", "GET"], ["/api/backup/details", "GET"],
  ["/api/backup/create", "POST"], ["/api/backup/restore", "POST"],
  ["/api/backup/rebuild", "POST"], ["/api/backup/acknowledge", "POST"], ["/api/backup/delete", "POST"],
  ["/api/backup/clear", "POST"],
]);
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const json = (value, status = 200, headers = {}) => Response.json(value, {
  status, headers: { "cache-control": "no-store", ...headers },
});

async function readBody(req) {
  const length = req.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))) throw fail("请求长度无效");
  if (Number(length) > 4096) throw fail("请求内容过长", 413);
  const reader = req.body?.getReader(), chunks = [];
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 4096) {
          void reader.cancel().catch(() => {});
          throw fail("请求内容过长", 413);
        }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
  }
  let body;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    body = text.trim() ? JSON.parse(text) : {};
  } catch { throw fail("请求内容不是有效的 JSON 对象"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw fail("请求内容必须是 JSON 对象");
  req.signal?.throwIfAborted();
  return body;
}

// 仅挂载到应用私有控制 socket，不接入网页路由或接受面板凭据。
export function createBackupControlApi({ service }) {
  const allowed = new Map([["/api/backup/status", "GET"], ["/api/backup/list", "GET"], ["/api/backup/create", "POST"]]);
  async function handle(req) {
    const url = new URL(req.url), method = allowed.get(url.pathname);
    if (!method) return json({ ok: false, error: "此接口只允许备份和查询；恢复须在管理面板手动操作" }, 404);
    if (req.method !== method) return json({ ok: false, error: "不支持此请求方法" }, 405, { allow: method });
    try {
      if (url.search) throw fail("本机备份接口不接受查询参数");
      if (method === "GET") return url.pathname.endsWith("/status")
        ? json({ ok: true, ...service.status() })
        : json({ ok: true, backups: await service.list() });
      const body = await readBody(req);
      if (body.confirm !== true || Object.keys(body).some(key => !["confirm", "keep"].includes(key))) throw fail("创建备份只接受 confirm=true 和可选 keep，不支持指定目录或其他操作");
      if (Object.hasOwn(body, "keep") && (!Number.isSafeInteger(body.keep) || body.keep < 1 || body.keep > 100000)) throw fail("保留份数须为 1 至 100000 的整数");
      return json({ ok: true, ...await service.startBackup(body) }, 202);
    } catch (error) {
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 503;
      return json({ ok: false, error: error.message || "备份操作失败，请查询状态核实" }, status);
    }
  }
  return { matches: localPath => allowed.has(localPath), handle };
}

export function createRecoveryApi({ service, token }) {
  async function handle(req, localPath) {
    const method = routes.get(localPath);
    if (!method) return json({ ok: false, error: "未找到此操作" }, 404);
    const refusal = authorizePanel(req, token);
    if (refusal) return refusal;
    if ((req.headers.has("origin") || req.method === "POST") &&
        !requestOrigin(req) && !authorizedOrigin(req, token)) {
      return panelDenied("PANEL_ORIGIN", "请从当前飞牛管理面板发起操作");
    }
    if (req.method !== method) return json({ ok: false, error: "不支持此请求方法" }, 405, { allow: method });
    try {
      if (method === "GET") {
        if (localPath.endsWith("/details")) {
          const query = new URL(req.url).searchParams;
          for (const key of query.keys()) {
            if (!["name", "offset", "limit"].includes(key) || query.getAll(key).length !== 1) throw fail("备份详情查询参数无效");
          }
          const offset = query.get("offset") ?? "0", limit = query.get("limit") ?? "100";
          if (!/^\d+$/.test(offset) || !/^\d+$/.test(limit) || !Number.isSafeInteger(Number(offset)) ||
              !Number.isSafeInteger(Number(limit)) || Number(limit) < 1 || Number(limit) > 200) throw fail("备份明细页码无效");
          return json({ ok: true, detail: await service.details({ name: query.get("name"), offset: Number(offset), limit: Number(limit) }) });
        }
        return localPath.endsWith("/status")
          ? json({ ok: true, ...service.status() })
          : json({ ok: true, backups: await service.list() });
      }
      const body = await readBody(req);
      const fileAction = localPath.endsWith("/restore") || localPath.endsWith("/delete");
      const allowed = fileAction ? ["name", "confirm", "fingerprint"] : ["confirm"];
      if (Object.keys(body).some(key => !allowed.includes(key))) throw fail("请求包含不支持的字段");
      if (body.confirm !== true) throw fail("请先确认此操作");
      if (fileAction) backupName(body.name);
      if (fileAction && !/^[a-f0-9]{64}$/.test(body.fingerprint || "")) {
        throw fail("请先读取所选备份的内容明细，再确认恢复");
      }
      let result;
      switch (localPath) {
        case "/api/backup/create": result = await service.startBackup(body); break;
        case "/api/backup/delete": result = await service.deleteBackup(body); break;
        case "/api/backup/restore": result = await service.startRestore(body); break;
        case "/api/backup/rebuild": result = await service.startRebuild(body); break;
        case "/api/backup/acknowledge": result = await service.acknowledge(body); break;
        case "/api/backup/clear": result = await service.clearRecord(body); break;
      }
      return json({ ok: true, ...result }, ["/acknowledge", "/delete", "/clear"].some(tail => localPath.endsWith(tail)) ? 200 : 202);
    } catch (error) {
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 503;
      return json({ ok: false, error: error.message || "操作失败，请查看任务输出" }, status);
    }
  }
  return { matches: localPath => routes.has(localPath), handle };
}
