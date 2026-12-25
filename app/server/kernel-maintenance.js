import { setTimeout as sleep } from "node:timers/promises";
import { WebappError, isGatewayBusy } from "./webapp-runtime.js";

export function createKernelMaintenance({ drain, inspectGateway, control,
  stopGateway, startGateway, gatewayHealthy, webappHealthy,
  stopping = () => false, kernelMissing = () => false, waitMs = 180000, pollMs = 600,
  idleWaitMs = 180000, idlePollMs = 2000 }) {
  let active = false;
  function inspect() {
    const state = inspectGateway();
    if (!["owned", "gone"].includes(state.state)) throw new WebappError(state.reason || "Service identity cannot be verified", 409);
    return state.state === "owned";
  }
  async function restore(snapshot, { signal } = {}) {
    if (stopping() || signal?.aborted) return;
    const config = await control("settings");
    if (config.enabled !== snapshot.webappEnabled) throw new WebappError("WebApp enablement changed during kernel maintenance; refusing to overwrite the setting", 409);
    if (!snapshot.gateway) return;
    if (!inspect()) await startGateway();
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      if (stopping()) return;
      if (!inspect()) throw new WebappError("Gateway exited while restoring services");
      if (await gatewayHealthy() && (!snapshot.webappEnabled || await webappHealthy())) return;
      await sleep(pollMs, undefined, { signal });
    }
    signal?.throwIfAborted();
    if (stopping()) return;
    if (!inspect()) throw new WebappError("Gateway exited while restoring services");
    throw Object.assign(new WebappError("Gateway did not become healthy after kernel maintenance"), { code: "gateway-starting" });
  }
  async function resume(snapshot, options = {}) {
    try {
      if (!snapshot || stopping() || options.signal?.aborted) return;
      if (Object.hasOwn(options, "selected") && !options.selected) throw new WebappError("Kernel selection is unavailable; refusing to restore a different kernel", 409);
      // Nothing was running and no setting was read; the monitor's periodic check starts services.
      if (snapshot.kernelMissing) return;
      await restore(snapshot, options);
    } finally { active = false; }
  }
  async function pause({ signal, onWaiting = () => {} } = {}) {
    if (active || stopping()) throw Object.assign(new WebappError("Kernel maintenance is already active or shutting down", 409), { snapshot: null });
    active = true;
    let snapshot = null, mayHaveStopped = false;
    try {
      signal?.throwIfAborted();
      await drain();
      signal?.throwIfAborted();
      if (stopping()) throw new WebappError("Monitor is shutting down");
      const gateway = inspect();
      // The settings helper imports the kernel itself, so it cannot run without one.
      if (!gateway && kernelMissing()) {
        return { gateway: false, webappEnabled: null, kernelMissing: true };
      }
      const config = await control("settings");
      if (typeof config.enabled !== "boolean" || config.error) throw new WebappError(config.error || "Cannot read WebApp enablement");
      snapshot = { gateway, webappEnabled: config.enabled };
      if (gateway) {
        const deadline = Date.now() + idleWaitMs;
        let waiting = false;
        while (true) {
          signal?.throwIfAborted();
          if (stopping()) throw new WebappError("Monitor is shutting down");
          if (waiting) inspect();
          try {
            await control("idle");
            signal?.throwIfAborted();
            mayHaveStopped = true;
            await stopGateway();
            break;
          } catch (error) {
            if (!isGatewayBusy(error)) throw error;
            mayHaveStopped = false;
            error.code = "gateway-busy";
            if (Date.now() >= deadline) throw error;
            if (!waiting) { onWaiting(); waiting = true; }
            await sleep(Math.min(idlePollMs, Math.max(0, deadline - Date.now())), undefined, { signal });
          }
        }
      }
      if (inspect()) throw new WebappError("Services are still running after maintenance stop", 409);
      return snapshot;
    } catch (error) {
      try { if (snapshot && mayHaveStopped) await restore(snapshot); }
      catch (restoration) {
        error.recoveryError = restoration;
        error.recoveryRequired = true;
      }
      active = false;
      error.snapshot = null;
      throw error;
    }
  }
  return { pause, resume, busy: () => active };
}
