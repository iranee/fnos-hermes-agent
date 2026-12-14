import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const SAMPLE = "https://github.com/astral-sh/uv/releases/download/0.13.10/uv-x86_64-unknown-linux-gnu.tar.gz.sha256";
const SAMPLE_TEXT = "bf65ac1a0af10f92c522d91ac096c7c0a39657647b155577e7836c2cbbb4526c  uv-x86_64-unknown-linux-gnu.tar.gz\n";
const REFS = "https://github.com/NousResearch/hermes-agent.git/info/refs?service=git-upload-pack";
const TAG = "1b2bfa83bc7b66bfeafaacacaf711e560df19ee6 refs/tags/v1.0.2";
const packet = text => (Buffer.byteLength(text) + 4).toString(16).padStart(4, "0") + text;
const OWNER = "fnos-hermes-github-accelerator";
const MAX_STORAGE_BYTES = 1024 * 1024;
const failure = code => Object.assign(new Error(code), { code });

export function normalizeAcceleratorURL(value) {
  if (typeof value !== "string" || value.length > 2048 || /[\x00-\x20\x7f\\]/.test(value.trim())) throw failure("GA_URL");
  if (!value.trim()) return "";
  let url;
  try { url = new URL(value.trim()); } catch { throw failure("GA_URL"); }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash ||
      /[?#=]/.test(value) || /%0[ad]/i.test(value)) throw failure("GA_URL");
  return url.href.replace(/\/+$/, "") + "/";
}

export function createGitHubAccelerator({ dataDir, fetch: fetcher = globalThis.fetch }) {
  const configFile = path.join(dataDir, "fnos-github-accelerator.json");
  let tested = null;
  function load() {
    try {
      let info;
      try { info = fs.lstatSync(configFile); } catch (error) {
        if (error.code === "ENOENT") return { url: "", gitEnabled: false, history: ["https://githubproxy.cc/"] };
        throw error;
      }
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > MAX_STORAGE_BYTES) throw failure("GA_STORAGE");
      const fd = fs.openSync(configFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      let record;
      try { record = JSON.parse(fs.readFileSync(fd, "utf8")); } finally { fs.closeSync(fd); }
      if (record.owner !== OWNER || record.schema !== 1 || typeof record.gitEnabled !== "boolean") throw failure("GA_STORAGE");
      const url = normalizeAcceleratorURL(record.url);
      const history = Object.hasOwn(record, "history") ? record.history : (url ? [url] : []);
      if (!Array.isArray(history)) throw failure("GA_STORAGE");
      const normalized = history.map(value => {
        const candidate = normalizeAcceleratorURL(value);
        if (!candidate) throw failure("GA_STORAGE");
        return candidate;
      });
      return { url, gitEnabled: record.gitEnabled, history: [...new Set(normalized)] };
    } catch { throw failure("GA_STORAGE"); }
  }
  function status() {
    const state = load();
    return { ...state, enabled: Boolean(state.url) };
  }
  async function gitProbe(url, options) {
    try {
      const response = await fetcher(url + REFS, { ...options, timeoutMs: 15000, maxBytes: 16384,
        headers: { accept: "application/x-git-upload-pack-advertisement", "accept-encoding": "identity", "git-protocol": "version=2" } });
      const text = await response.text();
      if (response.status !== 200 || !text.includes(packet("version 2\n")) || !text.includes("ls-refs")) {
        return { ok: false, error: "未通过官方仓库的 Git 握手检测，源码下载不使用此加速地址" };
      }
      const body = packet("command=ls-refs\n") + "0001" + packet("peel\n") +
        packet("ref-prefix refs/tags/v1.0.2\n") + "0000";
      const rpc = await fetcher(url + "https://github.com/NousResearch/hermes-agent.git/git-upload-pack", {
        ...options, method: "POST", body, timeoutMs: 15000, maxBytes: 16384, redirect: "error",
        headers: { "content-type": "application/x-git-upload-pack-request", accept: "application/x-git-upload-pack-result", "git-protocol": "version=2" },
      });
      const reply = await rpc.text();
      if (rpc.status !== 200 || !reply.includes(TAG) || !reply.includes("peeled:750c82d8c6ea29fe0d431cd71d4baef86692eb64") || !reply.endsWith("0000")) {
        return { ok: false, error: "Git 拉取请求未通过检测，源码下载不使用此加速地址" };
      }
      return { ok: true };
    } catch { return { ok: false, error: "Git 握手检测失败或超时，源码下载不使用此加速地址" }; }
  }
  async function test(input, { signal } = {}) {
    if (signal?.aborted) throw failure("ABORT_ERR");
    const url = normalizeAcceleratorURL(typeof input === "string" ? input : input?.url);
    if (!url) throw failure("GA_URL");
    let route = "direct";
    const options = { signal, timeoutMs: 15000, maxBytes: 16384,
      onEvent: event => { if (event?.route) route = event.route === "proxy" ? "proxy" : "direct"; } };
    const start = Date.now();
    let download, range;
    try {
      const response = await fetcher(url + SAMPLE, { ...options, headers: { "accept-encoding": "identity" } });
      const bytes = Buffer.from(await response.arrayBuffer());
      const ok = response.status === 200 && bytes.equals(Buffer.from(SAMPLE_TEXT));
      download = { ok, statusCode: response.status, bytes: bytes.length, durationMs: Date.now() - start,
        ...(!ok ? { error: "返回内容不是预期的官方文件，可能是错误页或登录页" } : {}) };
    } catch { download = { ok: false, durationMs: Date.now() - start, error: "文件下载检测失败或超时" }; }
    if (download.ok) {
      try {
        const response = await fetcher(url + SAMPLE, { ...options,
          headers: { range: "bytes=0-31", "accept-encoding": "identity" } });
        const bytes = Buffer.from(await response.arrayBuffer());
        const ok = response.status === 206 && response.headers.get("content-range") === `bytes 0-31/${Buffer.byteLength(SAMPLE_TEXT)}` &&
          bytes.equals(Buffer.from(SAMPLE_TEXT).subarray(0, 32));
        range = { ok, ...(!ok ? { error: "未确认分段下载支持，切换线路后可能需要重新下载" } : {}) };
      } catch { range = { ok: false, error: "分段下载检测失败或超时" }; }
    } else range = { ok: false, error: "文件下载未通过，未检测分段下载" };
    const git = await gitProbe(url, options);
    if (signal?.aborted) throw failure("ABORT_ERR");
    tested = { url, gitEnabled: git.ok, at: Date.now() };
    return { ok: download.ok, download, range, git, route };
  }
  async function save(input, { signal } = {}) {
    if (signal?.aborted) throw failure("ABORT_ERR");
    const url = normalizeAcceleratorURL(typeof input === "string" ? input : input?.url);
    const gitEnabled = Boolean(url && (tested?.url === url && Date.now() - tested.at < 300000 ? tested.gitEnabled :
      (await gitProbe(url, { signal })).ok));
    if (signal?.aborted) throw failure("ABORT_ERR");
    const { history } = load();
    return persist({ url, gitEnabled, history: url ? [url, ...history.filter(candidate => candidate !== url)] : history });
  }
  async function deleteHistory(input, { signal } = {}) {
    if (signal?.aborted) throw failure("ABORT_ERR");
    const url = normalizeAcceleratorURL(typeof input === "string" ? input : input?.url);
    if (!url) throw failure("GA_URL");
    const state = load();
    return persist({ ...state, history: state.history.filter(candidate => candidate !== url) });
  }
  function persist(state) {
    const content = JSON.stringify({ owner: OWNER, schema: 1, ...state }) + "\n";
    // Never truncate candidates or publish a record that cannot be loaded again.
    if (Buffer.byteLength(content) > MAX_STORAGE_BYTES) throw failure("GA_STORAGE");
    const temp = `${configFile}.${randomUUID()}.tmp`;
    let fd;
    try {
      fd = fs.openSync(temp, "wx", 0o600);
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      fs.renameSync(temp, configFile);
    } catch { throw failure("GA_STORAGE"); }
    finally { if (fd !== undefined) fs.closeSync(fd); try { fs.unlinkSync(temp); } catch {} }
    return status();
  }
  function environment(baseEnv, state = status()) {
    const result = { ...baseEnv };
    delete result.FNOS_GITHUB_ACCELERATOR;
    delete result.FNOS_GITHUB_ACCELERATOR_GIT;
    if (state.enabled) {
      result.FNOS_GITHUB_ACCELERATOR = state.url;
      if (state.gitEnabled) result.FNOS_GITHUB_ACCELERATOR_GIT = "1";
    }
    return result;
  }
  return Object.freeze({ status, save, deleteHistory, test, environment });
}
