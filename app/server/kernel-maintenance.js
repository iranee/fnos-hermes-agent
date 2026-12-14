import { setTimeout as sleep } from "node:timers/promises";
import { WebappError } from "./webapp-runtime.js";

export function createKernelMaintenance({ drain, inspectGateway, control,
  stopGateway, startGateway, gatewayHealthy, webappHealthy,
  stopping = () => false, kernelMissing = () => false, waitMs = 60000, pollMs = 600 }) {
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
    throw new WebappError("Gateway did not become healthy after kernel maintenance");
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
  async function pause() {
    if (active || stopping()) throw Object.assign(new WebappError("Kernel maintenance is already active or shutting down", 409), { snapshot: null });
    active = true;
    let snapshot = null, mayHaveStopped = false;
    try {
      await drain();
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
        try { await control("idle"); }
        catch (error) {
          // Only the idle endpoint's known 409 active-task rejection proves
          // business-level busy protection. No service has been stopped yet.
          if (error?.status === 409 && ["Gateway has active tasks",
            "Gateway has active tasks; wait for them to finish before changing WebApp settings"].includes(error.message)) {
            throw Object.assign(new WebappError("Gateway has active tasks", 409), { code: "gateway-busy" });
          }
          throw error;
        }
      }
      if (gateway) { mayHaveStopped = true; await stopGateway(); }
      if (inspect()) throw new WebappError("Services are still running after maintenance stop", 409);
      return snapshot;
    } catch (error) {
      try { if (snapshot && mayHaveStopped) await restore(snapshot); }
      catch (restoration) {
        error = new WebappError(`${error.message}; service recovery failed: ${restoration.message}`);
        error.recoveryRequired = true;
      }
      active = false;
      error.snapshot = null;
      throw error;
    }
  }
  return { pause, resume, busy: () => active };
}
