import { addressInUse, validPort } from "./service-ports.js";
import { WebappError } from "./webapp-runtime.js";

function listenerPort(url) {
  try {
    const value = new URL(url);
    const port = Number(value.port || 80);
    return value.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(value.hostname) &&
      !value.username && !value.password && validPort(port) ? port : null;
  } catch { return null; }
}

// 内核的 TUI、Dashboard 等入口在没有 Gateway 时会自己拉起一只；面板认领不了它，查状态和启动都会被挡住。
export function createForeignGatewayReclaim({ inspect, status, identify, stop, log = () => {} }) {
  return async function reclaim() {
    if (inspect().state !== "gone") return false;
    const pid = (await status())?.pid;
    if (!Number.isSafeInteger(pid) || pid <= 1 || identify(pid).state !== "unverified") return false;
    log(`[gateway] 发现一只不是面板启动的 Gateway（PID ${pid}），先交给内核停掉，再由面板启动`);
    try { await stop(); }
    catch (error) {
      error.message = `不是面板启动的 Gateway（PID ${pid}）没能停掉，可能有会话正在进行: ${error.message}`;
      throw error;
    }
    return true;
  };
}

export function createGatewayPortStartup({ ports, control, inspect, launch, stop, healthy,
  closing = () => false, waitMs = 60000, pollMs = 600, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  function same(identity) {
    const current = inspect();
    if (current.state !== "owned" || current.identity.pid !== identity.pid || current.identity.starttime !== identity.starttime) {
      throw new Error("Gateway identity changed during listener startup");
    }
  }
  async function listeners(identity) {
    same(identity);
    const result = await control("listener-status");
    same(identity);
    if (!result || (result.pid !== null && result.pid !== identity.pid)) throw new Error("Gateway listener status does not match the owned process");
    return result;
  }
  function conflict(name) {
    return Object.assign(new Error(`${name} listener address already in use`), { code: "EADDRINUSE", service: name });
  }
  let adoptedIdentity;
  async function adopt(identity) {
    const status = await listeners(identity);
    if (status.pid !== identity.pid) return status;
    const apiReady = status.gateway?.state === "connected" && validPort(status.gateway.port);
    if (apiReady) ports.confirm("gateway", status.gateway.port);
    const port = status.webapp?.state === "serving" && listenerPort(status.webapp.url);
    if (port) ports.confirm("webapp", port);
    if (apiReady && (port || ["off", "unavailable"].includes(status.webapp?.state))) {
      adoptedIdentity = { ...identity };
    }
    return status;
  }
  async function sync(identity) {
    if (adoptedIdentity?.pid === identity.pid && adoptedIdentity?.starttime === identity.starttime) return;
    await adopt(identity);
  }
  async function ready(identity, settings) {
    const deadline = now() + waitMs;
    while (!closing() && now() < deadline) {
      const status = await listeners(identity);
      if (status.pid !== identity.pid) { await sleep(pollMs); continue; }
      if (status.gateway?.error_code === "api_server_port_in_use") throw conflict("gateway");
      if (status.webapp?.state === "unavailable" && addressInUse(status.webapp.reason)) throw conflict("webapp");
      const apiReady = status.gateway?.state === "connected" && status.gateway.port === ports.get("gateway") && await healthy();
      same(identity);
      if (apiReady) {
        ports.confirm("gateway");
        if (!settings.webapp.enabled) return;
        if (status.webapp?.state === "serving" && status.webapp.control_ready !== false && listenerPort(status.webapp.url) === ports.get("webapp")) {
          ports.confirm("webapp");
          return;
        }
        if (status.webapp?.state === "unavailable") throw new Error(status.webapp.reason || "WebApp is unavailable");
      }
      await sleep(pollMs);
    }
    throw new Error(closing() ? "Monitor is shutting down" : "Gateway listeners did not become ready in time; inspect the gateway log");
  }
  async function start() {
    let current = inspect();
    if (current.state === "owned") {
      await adopt(current.identity);
      return { ok: true, pid: current.identity.pid };
    }
    if (current.state !== "gone") throw new WebappError(current.reason || "Cannot verify Gateway ownership", 409);
    const excluded = { gateway: [], webapp: [] };
    for (let attempt = 0; attempt < 3; attempt++) {
      if (closing()) throw new Error("Monitor is shutting down");
      const prepared = await control("configure-default");
      const settings = await control("listener-settings");
      if (!settings?.gateway || !settings?.webapp || typeof settings.webapp.enabled !== "boolean") throw new Error("Invalid listener settings");
      await ports.choose("gateway", { host: "127.0.0.1", exclude: excluded.gateway });
      if (settings.webapp.enabled) await ports.choose("webapp", { host: settings.webapp.host, exclude: excluded.webapp });
      else ports.adopt("webapp", settings.webapp.port);
      await control("configure-ports", { gateway: ports.get("gateway"), webapp: ports.get("webapp") });
      await launch(prepared);
      current = inspect();
      if (current.state !== "owned") throw new Error(current.reason || "Gateway exited during startup");
      try {
        await ready(current.identity, settings);
        return { ok: true, pid: current.identity.pid };
      } catch (error) {
        if (!addressInUse(error) || !Object.hasOwn(excluded, error.service) || attempt === 2) throw error;
        same(current.identity);
        excluded[error.service].push(ports.get(error.service));
        await stop();
        if (inspect().state !== "gone") throw new Error("Gateway did not stop before port retry");
      }
    }
  }
  return { start, adopt, sync };
}
