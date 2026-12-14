import { performance } from "node:perf_hooks";

export function durationText(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "估算中";
  const value = Math.ceil(seconds);
  if (value < 60) return `${value} 秒`;
  if (value < 3600) return `${Math.floor(value / 60)} 分 ${value % 60} 秒`;
  const minutes = Math.ceil(value / 60);
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

export function createKernelProgress({ log, clock = () => performance.now() / 1000 }) {
  const started = clock();
  let sample = null, samples = [], reported = -Infinity, completed = false, active = false;
  const elapsed = () => Math.max(0, clock() - started);
  function reset() {
    sample = null; samples = []; reported = -Infinity; completed = false; active = false;
  }
  function progress({ done, total, scope = "本批依赖", latencyMs = null }) {
    if (!Number.isFinite(done) || done < 0 || (total !== null && (!Number.isFinite(total) || total <= 0 || done > total))) return;
    const now = clock();
    if (!sample || sample.scope !== scope || sample.total !== total || done < sample.done) reset();
    const first = !sample;
    sample = { time: now, done, total, scope, latencyMs };
    active = true;
    samples.push(sample);
    while (samples.length > 2 && samples[1].time <= now - 30) samples.shift();
    const baseline = samples[0], seconds = now - baseline.time;
    const speed = seconds >= 2 ? (done - baseline.done) / seconds : 0;
    const finished = total !== null && done >= total;
    if (completed || (!first && !finished && now - reported < 10)) return;
    reported = now; completed = finished;
    const size = value => `${(value / 1048576).toFixed(1)} MiB`;
    const wait = Number.isFinite(latencyMs) && latencyMs >= 0 ? `；最近请求响应等待 ${latencyMs.toFixed(0)} ms` : "";
    if (finished) {
      log(`升级耗时预估：已用 ${durationText(elapsed())}；${scope} ${size(done)} 传输计数已到总量（含复用缓存）；文件校验、安装及构建仍需时间`);
      return;
    }
    const remaining = total !== null && speed > 0 ? (total - done) / speed : null;
    const rate = speed > 0 ? `${(speed / 1024).toFixed(1)} KiB/s` : "估算中";
    const estimate = remaining === null ? "下载剩余时间估算中" : `下载预计还需 ${durationText(remaining)}；本次总耗时至少约 ${durationText(elapsed() + remaining)}（后续下载、安装及校验另计）`;
    log(`升级耗时预估：已用 ${durationText(elapsed())}；${scope} ${size(done)} / ${total === null ? "总量待确认" : size(total)}；近期速度 ${rate}${wait}；${estimate}`);
  }
  function consume(text) {
    if (typeof text !== "string") return false;
    if (text.startsWith("[fnos-download] ")) {
      let value;
      try { value = JSON.parse(text.slice(16)); } catch { return true; }
      if (!value || typeof value !== "object") return true;
      if (value.event === "start") {
        reset(); active = true; reported = clock();
        log(`升级耗时预估：已用 ${durationText(elapsed())}；正在确认依赖总量和可复用缓存，剩余时间估算中`);
      } else if (value.event === "end") reset();
      else progress({ done: value.done, total: value.total, latencyMs: value.latencyMs });
      return true;
    }
    const match = /^\s*([a-zA-Z0-9_.-]+):\s*\d+(?:\.\d+)?%\s+(\d+(?:\.\d+)?) MiB \/ (\d+(?:\.\d+)?) MiB\s*$/.exec(text);
    if (match) progress({ scope: `当前依赖 ${match[1]}`, done: Number(match[2]) * 1048576, total: Number(match[3]) * 1048576 });
    else if (/^\s*(?:[a-zA-Z0-9_.-]+:\s*unpacking|[\u2713\u2717])/.test(text)) reset();
    return false;
  }
  return { progress, consume, reset, elapsed, tick() {
    if (!active || completed) return;
    if (sample) progress(sample);
    else if (clock() - reported >= 30) {
      reported = clock();
      log(`升级耗时预估：已用 ${durationText(elapsed())}；仍在等待依赖大小或连接响应，剩余时间估算中`);
    }
  }, finish(state) {
    reset();
    log(`本次任务${state === "succeeded" ? "完成" : state === "interrupted" ? "中断" : "失败"}，实际耗时 ${durationText(elapsed())}`);
  } };
}
