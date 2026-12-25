// channels.js — 通讯平台（bot）配置模块（完整版：含三套扫码流程）
// ESM，外接于 monitor.js。
// 职责：平台元数据、env/.yaml 配置读写、GET/POST 路由处理、三套扫码流程路由。
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from "fs";
import { createRequire } from "node:module";
import { spawnSync, spawn } from "node:child_process";
import { startWhatsAppProcess, stopWhatsAppProcess, WHATSAPP_NETWORK_REQUIRED } from "./whatsapp-process.js";
import { randomBytes, createDecipheriv } from "crypto";
import { Readable } from "stream";
import { resolve as resolvePath, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ─── 平台元数据（10 平台）─────────────────────────────────────
export const CHANNEL_DEFS = {
  weixin: {
    name: "微信", icon: "💬", qrLogin: true,
    fields: [],
    toggles: [{ path: "require_mention", label: "需 @提及 才回复" }],
    behavior: [],
    note: "通过腾讯 iLink 官方接口扫码登录。",
  },
  qqbot: {
    name: "QQ 机器人", icon: "🐧", qrLogin: true,
    note: "可用手机 QQ 扫码自动获取 App ID / AppSecret，也可手动填写。",
    fields: [
      { env: "QQ_APP_ID", path: "extra.app_id", label: "App ID", placeholder: "..." },
      { env: "QQ_CLIENT_SECRET", path: "extra.client_secret", label: "AppSecret", placeholder: "...", secret: true },
    ],
    toggles: [{ path: "allow_all_users", env: "QQ_ALLOW_ALL_USERS", label: "允许所有用户" }, { path: "markdown_support", label: "使用 Markdown 消息", default: true }],
    behavior: [{ path: "group_allow_from", env: "QQ_GROUP_ALLOWED_USERS", label: "允许的群组", list: true }],
  },
  feishu: {
    name: "飞书", icon: "🪽",
    fields: [
      { env: "FEISHU_APP_ID", path: "extra.app_id", label: "App ID", placeholder: "cli_..." },
      { env: "FEISHU_APP_SECRET", path: "extra.app_secret", label: "App Secret", placeholder: "...", secret: true },
      { env: "FEISHU_ENCRYPT_KEY", path: "extra.encrypt_key", label: "Encrypt Key (可选)", placeholder: "...", secret: true },
      { env: "FEISHU_VERIFICATION_TOKEN", path: "extra.verification_token", label: "Verification Token (可选)", placeholder: "...", secret: true },
    ],
    toggles: [{ path: "require_mention", label: "需 @提及 才回复", default: true }],
    behavior: [
      { path: "extra.domain", env: "FEISHU_DOMAIN", label: "平台", options: ["feishu", "lark"], default: "feishu" },
      { path: "extra.connection_mode", env: "FEISHU_CONNECTION_MODE", label: "连接方式", options: ["websocket", "webhook"], default: "websocket" },
    ],
    note: "长连接无需公网回调。使用 webhook 时，请在官方插件设置中配置回调监听，并在飞书后台配置地址与校验凭据。",
  },
  dingtalk: {
    name: "钉钉", icon: "🔔",
    fields: [
      { env: "DINGTALK_CLIENT_ID", path: "extra.client_id", label: "Client ID (AppKey)", placeholder: "ding..." },
      { env: "DINGTALK_CLIENT_SECRET", path: "extra.client_secret", label: "Client Secret", placeholder: "...", secret: true },
    ],
    toggles: [{ path: "require_mention", label: "需 @提及 才回复" }, { path: "allow_all_users", label: "允许所有用户" }],
    behavior: [
      { path: "free_response_chats", label: "自由回复的会话", placeholder: "chat_id1,chat_id2" },
    ],
  },
  wecom: {
    name: "企业微信", icon: "💼", qrLogin: true,
    note: "可用企业微信扫码自动获取 Bot ID / Secret，也可手动填写。",
    fields: [
      { env: "WECOM_BOT_ID", path: "extra.bot_id", label: "Bot ID", placeholder: "..." },
      { env: "WECOM_SECRET", path: "extra.secret", label: "Secret", placeholder: "...", secret: true },
    ],
    toggles: [
      { path: "require_mention", label: "需 @提及 才回复" },
      { path: "allow_all_users", env: "WECOM_ALLOW_ALL_USERS", label: "允许所有用户" },
    ],
    behavior: [],
  },
  telegram: {
    name: "Telegram", icon: "✈️", qrLogin: true,
    fields: [
      { env: "TELEGRAM_BOT_TOKEN", path: "token", label: "Bot Token", placeholder: "BotFather Token", secret: true },
      { env: "TELEGRAM_PROXY", path: "proxy", label: "代理 (可选)", placeholder: "socks5://127.0.0.1:7890" },
    ],
    toggles: [{ path: "require_mention", label: "需 @提及 才回复" }, { path: "reactions", label: "启用消息反应" }],
    behavior: [
      { path: "free_response_chats", label: "自由回复的会话 (多个用逗号分隔)", placeholder: "chat_id1,chat_id2" },
      { path: "mention_patterns", label: "提及匹配规则 (正则，多个用逗号分隔)", placeholder: "@hermes,hermes" },
    ],
  },
  whatsapp: {
    name: "WhatsApp", icon: "💬", qrLogin: true,
    fields: [],
    toggles: [{ path: "require_mention", label: "需 @提及 才回复" }],
    behavior: [{ path: "free_response_chats", label: "自由回复的会话", placeholder: "chat_id1,chat_id2" }],
    note: "通过本地 Baileys 桥接扫码配对，消息在本机处理。",
  },
  discord: {
    name: "Discord", icon: "🎮",
    fields: [
      { env: "DISCORD_BOT_TOKEN", path: "token", label: "Bot Token", placeholder: "Bot token...", secret: true },
      { env: "DISCORD_PROXY", path: "proxy", label: "代理 (可选)", placeholder: "socks5://127.0.0.1:7890" },
    ],
    toggles: [{ path: "require_mention", label: "需 @提及 才回复" }, { path: "auto_thread", label: "自动线程" }, { path: "reactions", label: "启用反应" }],
    behavior: [
      { path: "free_response_channels", label: "自由回复的频道 (多个用逗号分隔)", placeholder: "channel_id1,channel_id2" },
      { path: "allowed_channels", label: "仅允许的频道 (留空=全部)", placeholder: "channel_id1,channel_id2" },
      { path: "ignored_channels", label: "忽略的频道", placeholder: "channel_id1,channel_id2" },
    ],
  },
  slack: {
    name: "Slack", icon: "💼",
    fields: [
      { env: "SLACK_BOT_TOKEN", path: "token", label: "Bot Token", placeholder: "xoxb-...", secret: true },
      { env: "SLACK_APP_TOKEN", path: "extra.app_token", label: "App Token（Socket Mode）", placeholder: "xapp-...", secret: true },
    ],
    toggles: [{ path: "require_mention", label: "需 @提及 才回复" }, { path: "allow_bots", env: "SLACK_ALLOW_BOTS", label: "允许机器人消息" }],
    behavior: [{ path: "free_response_channels", label: "自由回复的频道", placeholder: "channel_id1,channel_id2" }],
  },
  matrix: {
    name: "Matrix", icon: "🔷",
    fields: [
      { env: "MATRIX_ACCESS_TOKEN", path: "token", label: "Access Token", placeholder: "syt_...", secret: true },
      { env: "MATRIX_PASSWORD", path: "extra.password", label: "密码（使用密码登录时填写）", secret: true },
      { env: "MATRIX_PROXY", path: "proxy", label: "代理 (可选)", placeholder: "socks5://127.0.0.1:7890" },
      { env: "MATRIX_HOMESERVER", path: "extra.homeserver", label: "Homeserver", placeholder: "https://matrix.org" },
      { env: "MATRIX_USER_ID", path: "extra.user_id", label: "User ID (可选)", placeholder: "@user:matrix.org" },
    ],
    toggles: [{ path: "require_mention", label: "需 @提及 才回复" }, { path: "auto_thread", label: "自动线程" }],
    behavior: [{ path: "free_response_rooms", label: "自由回复的房间", placeholder: "room_id1,room_id2" }],
  },
};

const CHANNEL_ENV_PREFIX = { weixin: "WEIXIN", qqbot: "QQ", feishu: "FEISHU", dingtalk: "DINGTALK", wecom: "WECOM",
  telegram: "TELEGRAM", whatsapp: "WHATSAPP", discord: "DISCORD", slack: "SLACK", matrix: "MATRIX" };
for (const [id, def] of Object.entries(CHANNEL_DEFS)) {
  const prefix = CHANNEL_ENV_PREFIX[id];
  const allowAll = def.toggles.find(item => item.path === "allow_all_users");
  if (allowAll) allowAll.env = `${prefix}_ALLOW_ALL_USERS`;
  else def.toggles.push({ path: "allow_all_users", env: `${prefix}_ALLOW_ALL_USERS`, label: "允许所有用户" });
  def.behavior.push({ path: "allow_from", env: `${prefix}_ALLOWED_USERS`, label: "允许的用户（逗号分隔，留空保留配对审批）", list: true });
  if (["weixin", "qqbot", "wecom", "whatsapp"].includes(id)) {
    def.behavior.push({ path: "dm_policy", env: id === "qqbot" ? null : `${prefix}_DM_POLICY`, label: "私聊授权策略", options: ["pairing", "allowlist", "open", "disabled"], default: "pairing" });
    def.behavior.push({ path: "group_policy", env: id === "qqbot" ? null : `${prefix}_GROUP_POLICY`, label: "群聊授权策略", options: ["pairing", "allowlist", "open", "disabled"], default: id === "weixin" ? "disabled" : "pairing" });
    if (id !== "qqbot") def.behavior.push({ path: "group_allow_from", env: `${prefix}_GROUP_ALLOWED_USERS`, label: "允许的群组", list: true });
  }
}

// ─── 初始化：由 monitor.js 传入共享路径与回调 ─────────────────────────────
let DATA_DIR = "";
let logFn = () => {};
let restartGatewayFn = null;
let resolvedNodeBin = null;
let resolvedNodeDir = null;
let telegramNetworkProxy = null;
let channelRuntime = null;
let channelPython = null;
let channelPythonEnv = {};
const configBases = new WeakMap();

function channelCommand() {
  if (channelRuntime) return channelRuntime.command(["--home", resolvePath(DATA_DIR)], { helper: "channel-config" });
  if (!channelPython) throw new Error("通讯配置运行环境未初始化");
  return { executable: channelPython, args: [resolvePath(__dirname, "channel-config.py"), "--home", resolvePath(DATA_DIR)],
    cwd: DATA_DIR, env: { ...process.env, ...channelPythonEnv, HOME: DATA_DIR, HERMES_HOME: DATA_DIR } };
}

function channelResult(child) {
  let result;
  try { result = JSON.parse(child.stdout); } catch {}
  if (child.error || !result || !result.ok) throw new Error(result?.error || "官方通讯操作失败，请检查应用运行环境与日志");
  return result;
}

function channelControl(payload) {
  const command = channelCommand();
  return channelResult(spawnSync(command.executable, command.args, { cwd: command.cwd, env: command.env,
    input: JSON.stringify(payload), encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 30000, windowsHide: true }));
}

function installChannelPlugin(id) {
  const command = channelCommand();
  return new Promise((resolve, reject) => {
    const child = spawn(command.executable, command.args, { cwd: command.cwd, env: command.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.resume();
    child.on("error", () => reject(new Error("通讯插件安装进程未能启动")));
    child.on("close", () => { try { resolve(channelResult({ stdout })); } catch (error) { reject(error); } });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ action: "prepare-plugin", id }));
  });
}

function commitChannel(id, cfg, env) {
  const base = configBases.get(cfg);
  if (!base) throw new Error("通讯配置快照失效，请刷新后重试");
  return channelControl({ action: "commit", id, config: cfg, base: base.config, env, expected_env: base.env });
}

export async function finishChannelSave(id, result, { installPlugin = false } = {}) {
  if (!result.ok || result.already_applied) return result;
  let plugin;
  try {
    if (installPlugin) await installChannelPlugin(id);
    plugin = channelControl({ action: "plugin-status", id }).plugin;
  } catch (error) {
    return { ...result, plugin_error: error.message, needs_restart: true };
  }
  if (!["builtin", "ready"].includes(plugin.state)) return { ...result, plugin, needs_restart: true };
  if (!restartGatewayFn) return { ...result, plugin, needs_restart: true };
  try {
    const restarted = await restartGatewayFn(`channel-${id}`);
    return { ...result, plugin, gateway_restarted: restarted?.restarted === true, needs_restart: restarted?.restarted !== true };
  } catch {
    logFn("[channels] 通讯配置已保存，但网关重启失败");
    return { ...result, plugin, gateway_restart_failed: true, needs_restart: true };
  }
}

/**
 * 初始化模块（monitor.js 启动时调用一次）
 * @param {{ dataDir: string, log: Function, restartGateway: Function, nodeBin?: string, nodeDir?: string, networkProxy?: { requestJson: Function, fetch: Function } }} opts
 */
export function initChannels({ dataDir, log, restartGateway, nodeBin, nodeDir, networkProxy, runtime, pythonBin, pythonEnv }) {
  DATA_DIR = dataDir;
  channelRuntime = runtime || null;
  channelPython = pythonBin || null;
  channelPythonEnv = pythonEnv || {};
  logFn = log || (() => {});
  restartGatewayFn = restartGateway || null;
  resolvedNodeBin = nodeBin || null;
  resolvedNodeDir = nodeDir || null;
  telegramNetworkProxy = networkProxy || null;
  _telegramPairings.clear(); // 重新初始化后，旧请求不得恢复会话或跨实例验证凭证。
}

// ─── 常量 ─────────────────────────────────────────────────────────────────
const WEIXIN_DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com"; // iLink 默认接入点，扫码响应缺 base_url 时兜底
const TELEGRAM_ONBOARDING_URL = (process.env.TELEGRAM_ONBOARDING_URL || "https://setup.hermes-agent.nousresearch.com").replace(/\/+$/, "");
const WHATSAPP_ONBOARDING_TTL = 600000; // 10 分钟
// QQ 开放平台扫码绑定（与上游 plugins/platforms/qqbot/onboard.py 同一接口）
const QQ_PORTAL_HOST = (process.env.QQ_PORTAL_HOST || "q.qq.com").trim() || "q.qq.com";
const QQ_ONBOARD_TTL = 600000; // 10 分钟
const QQ_ONBOARD_TIMEOUT = 10000;
// 企业微信智能机器人扫码（与上游 plugins/platforms/wecom/adapter.py qr_scan_for_bot_info 同一接口，
// ai/qc/* 为企微管理后台接口而非公开 API，上游注释已说明可能变更）
const WECOM_QR_HOST = (process.env.WECOM_QR_HOST || "work.weixin.qq.com").trim() || "work.weixin.qq.com";
const WECOM_QR_TTL = 600000;          // 会话保留 10 分钟（上游 CLI 轮询上限 5 分钟）
const WECOM_QR_TIMEOUT = 15000;
const WECOM_QR_STATUS_CACHE_MS = 3000; // 轮询结果缓存 3 秒，避免前端高频轮询直接打腾讯接口

// ─── 内存状态 ─────────────────────────────────────────────────────────────
const _telegramPairings = new Map(); // pairing_id（创建中为 Symbol）-> {poll_token, expires_at_ts, bot_token, bot_username, owner_user_id}
const _whatsappPairings = new Map(); // pairing_id -> {proc, status, qr_payload, mode, account_id, account_name, account_phone, error, expires_at_ts}
const _qqbotTasks = new Map();       // task_id -> {key, expires_at_ts, app_id, client_secret, user_openid, applied_at}
const _wecomQrSessions = new Map();  // scode -> {expires_at_ts, last_poll_ts, bot_id, secret, applied_at}

// ─── env 文件读写（DATA_DIR/.env）───────────────────────────────────────
function setEnvValue(content, key, value) {
  const safeKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (typeof value !== "string" || /[\r\n\0]/.test(value)) throw new Error("通讯字段不能包含换行或空字符");
  const line = key + "=" + "'" + value.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
  if (content.match(new RegExp("^" + safeKey + "\\s*=", "m"))) {
    return content.replace(new RegExp("^" + safeKey + "\\s*=.*$", "gm"), () => line);
  }
  return (content ? content.replace(/\n?$/, "\n") : "") + line + "\n";
}

// ─── 渠道停用：#_# 注释式凭证屏蔽 ─────────────────────────────────────────
// 停用 = 把凭证行整行加 #_# 前缀（形态 #_#KEY=value），启用 = 精确剥掉行首 #_#。
// #_# 为本面板专用停用标记，启用/停用只按渠道 env 键白名单精确匹配到 = 边界。
const ENV_DISABLED_PREFIX = "#_#";

function escapeEnvKey(key) {
  return key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 停用一组 env 键：把活跃的 KEY=... 行整行前缀成 #_#KEY=...。
 * 若已存在同键的 #_# 旧标记行，先删除再打标记，保证同键最多一条停用行。
 * 其余行（用户注释、其它键）原样保留，无任何变化时不写文件。
 */
function disableEnvKeys(keys, content) {
  if (!content) return content;
  let lines = content.split("\n");
  let changed = false;
  for (const key of keys) {
    const activeRe = new RegExp("^" + escapeEnvKey(key) + "\\s*=");
    const disabledRe = new RegExp("^" + ENV_DISABLED_PREFIX + escapeEnvKey(key) + "\\s*=");
    if (!lines.some(l => activeRe.test(l))) continue;
    lines = lines.filter(l => { if (disabledRe.test(l)) { changed = true; return false; } return true; });
    lines = lines.map(l => { if (activeRe.test(l)) { changed = true; return ENV_DISABLED_PREFIX + l; } return l; });
  }
  return changed ? lines.join("\n") : content;
}

/**
 * 启用一组 env 键：找 #_#KEY=... 行剥掉行首 #_# 还原为活跃行。
 * 若同键同时存在活跃行与 #_# 标记行，以活跃行为准并清掉标记行，
 * 同键多条标记行还原最后一条，与官方环境解析顺序一致。
 */
function enableEnvKeys(keys, content) {
  if (!content) return content;
  let lines = content.split("\n");
  let changed = false;
  for (const key of keys) {
    const activeRe = new RegExp("^" + escapeEnvKey(key) + "\\s*=");
    const disabledRe = new RegExp("^" + ENV_DISABLED_PREFIX + escapeEnvKey(key) + "\\s*=");
    const hasActive = lines.some(l => activeRe.test(l));
    const lastDisabled = lines.findLastIndex(l => disabledRe.test(l));
    lines = lines.reduce((acc, l, index) => {
      if (!disabledRe.test(l)) { acc.push(l); return acc; }
      changed = true;
      if (!hasActive && index === lastDisabled) acc.push(l.slice(ENV_DISABLED_PREFIX.length));
      return acc;
    }, []);
  }
  return changed ? lines.join("\n") : content;
}

// 判断 env 文本中是否存在指定键的 #_# 停用行
function hasDisabledEnvLines(content, keys) {
  return keys.some(k => new RegExp("^" + ENV_DISABLED_PREFIX + escapeEnvKey(k) + "\\s*=", "m").test(content));
}

// ─── 嵌套 path 存取 ─────────────────────────────────────────────────────
function setValByPath(obj, path, val) {
  const parts = path.split(".");
  if (parts.some(key => ["__proto__", "prototype", "constructor"].includes(key))) throw new Error("通讯字段路径无效");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) { const p = parts[i]; cur[p] = (cur[p] && typeof cur[p] === "object") ? cur[p] : {}; cur = cur[p]; }
  cur[parts[parts.length - 1]] = val;
}
function getValByPath(obj, path) {
  const parts = path.split("."); let cur = obj;
  for (const p of parts) { if (cur == null || typeof cur !== "object") return undefined; cur = cur[p]; }
  return cur;
}
// 删除嵌套 path 对应字段，中间对象变空时一并删除
function deleteValByPath(obj, path) {
  const parts = path.split(".");
  const parents = [];
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur == null || typeof cur !== "object") return;
    parents.push(cur); cur = cur[parts[i]];
  }
  if (cur == null || typeof cur !== "object") return;
  delete cur[parts[parts.length - 1]];
  for (let i = parts.length - 2; i >= 0; i--) {
    const child = parents[i][parts[i]];
    if (child && typeof child === "object" && !Array.isArray(child) && Object.keys(child).length === 0) delete parents[i][parts[i]];
    else break;
  }
}

function readPlatformConfig(id) {
  const state = channelControl({ action: "read", id });
  const cfg = state.platforms[id];
  configBases.set(cfg, { config: structuredClone(cfg), env: state.env, values: state.values });
  return cfg;
}

function credentialValue(cfg, field) {
  const base = configBases.get(cfg);
  return base?.values[field.env] || getValByPath(cfg, field.path) || cfg._stash?.[field.path.replace(/\./g, "__")] || "";
}

// ─── WhatsApp Bridge 辅助 ─────────────────────────────────────────────────
function _findWhatsAppBridgeDir() {
  // 使用项目内置的 vendor/whatsapp-bridge 目录
  const bundled = resolvePath(__dirname, "vendor", "whatsapp-bridge");
  if (existsSync(`${bundled}/bridge.js`)) return bundled;
  return null;
}

function _findNpmBin() {
  // 1) Hermes 自带 node 同目录下的 npm（nodeBin 由 initChannels 传入）
  if (resolvedNodeBin) {
    const nodeDir = resolvedNodeBin.replace(/[\\/][^\\/]+$/, "");
    for (const name of ["npm", "npm.cmd"]) {
      const sibling = `${nodeDir}/${name}`;
      if (existsSync(sibling)) return { npm: sibling, isScript: false, node: resolvedNodeBin };
    }
  }
  // 2) 系统安装：交给 PATH 解析（spawn 时不带路径）
  return { npm: "npm", isScript: false, node: resolvedNodeBin };
}

function _whatsAppDepsReady(bridgeDir) {
  try {
    const manifest = JSON.parse(readFileSync(`${bridgeDir}/package.json`, "utf8"));
    const require = createRequire(`${bridgeDir}/package.json`);
    return Object.entries(manifest.dependencies).every(([name, version]) => {
      // Check local packages as well as entry points; an old node_modules is not enough.
      const installed = JSON.parse(readFileSync(`${bridgeDir}/node_modules/${name}/package.json`, "utf8"));
      require.resolve(name);
      return /^[~^*]/.test(version) || installed.version === version;
    });
  } catch { return false; }
}

async function _ensureWhatsAppBridgeDeps(bridgeDir, signal) {
  if (typeof telegramNetworkProxy?.withEnvironment !== "function") throw new Error(WHATSAPP_NETWORK_REQUIRED);
  if (_whatsAppDepsReady(bridgeDir)) return true;
  if (!resolvedNodeBin) throw new Error("未找到 Node.js，无法启动 WhatsApp bridge");
  const npmInfo = _findNpmBin();
  const env = { ...process.env, PATH: (resolvedNodeDir ? resolvedNodeDir + ":" : "") + (process.env.PATH || "") };
  const args = ["install", "--silent", "--no-audit", "--no-fund", "--no-update-notifier"];
  const job = await startWhatsAppProcess({ networkProxy: telegramNetworkProxy,
    command: npmInfo.isScript ? npmInfo.node : npmInfo.npm,
    args: npmInfo.isScript ? [npmInfo.npm, ...args] : args,
    cwd: bridgeDir, env, timeoutMs: 300000, signal, npm: true });
  await job.done; // Includes child close AND proxy context cleanup, even on timeout/error.
  if (!_whatsAppDepsReady(bridgeDir)) throw new Error("WhatsApp bridge 依赖安装不完整");
  return true;
}

async function _spawnWhatsAppPairing(sessionDir, mode, signal) {
  const bridgeDir = _findWhatsAppBridgeDir();
  if (!bridgeDir) throw new Error("未找到 WhatsApp bridge 脚本，请确认 hermes-agent 已正确安装");
  if (!resolvedNodeBin) throw new Error("未找到 Node.js，无法启动 WhatsApp bridge");
  await _ensureWhatsAppBridgeDeps(bridgeDir, signal);
  mkdirSync(sessionDir, { recursive: true });
  const env = { ...process.env, WHATSAPP_MODE: mode || "self-chat", WHATSAPP_DM_POLICY: "pairing" };
  // This pairing keeps its startup proxy snapshot, not a hot-reloaded configuration.
  return startWhatsAppProcess({ networkProxy: telegramNetworkProxy, command: resolvedNodeBin,
    args: [`${bridgeDir}/bridge.js`, "--pair-only", "--pair-json", "--session", sessionDir],
    cwd: bridgeDir, env, timeoutMs: WHATSAPP_ONBOARDING_TTL, signal });
}

function _terminateProc(proc) { stopWhatsAppProcess(proc); }

function _watchWhatsAppPairing(pairingId, { child: proc, done }) {
  done.catch(error => {
    const rec = _whatsappPairings.get(pairingId);
    if (!rec || rec.proc !== proc || ["connected", "expired", "cancelled"].includes(rec.status)) return;
    if (rec.status === "error" && error.code === "WA_CANCELLED") return;
    rec.status = error.code === "WA_TIMEOUT" ? "expired" : error.code === "WA_CANCELLED" ? "cancelled" : "error";
    rec.error = error.code === "WA_TIMEOUT" ? "二维码已过期，请重新配对" : "WhatsApp 配对失败，请检查统一代理配置";
  });
  if (!proc || !proc.stdout) return;
  try {
    let buf = "";
    proc.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      if (buf.length > 65536) { buf = ""; _terminateProc(proc); return; }
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const raw of lines) {
        const line = raw.trim(); if (!line) continue;
        try {
          const payload = JSON.parse(line);
          const event = String(payload.event || "").trim();
          const rec = _whatsappPairings.get(pairingId);
          if (!rec || rec.proc !== proc) return;
          if (event === "qr") {
            const qr = String(payload.qr || "").trim();
            if (qr) { rec.qr_payload = qr; rec.status = "waiting"; rec.error = null; }
          } else if (event === "connected") {
            const user = payload.user || {};
            rec.account_id = String(user.id || "").trim() || null;
            rec.account_name = String(user.name || "").trim() || null;
            rec.account_phone = rec.account_id ? rec.account_id.replace(/[^0-9]/g, "").replace(/^\d+?:(\d+)@s\.whatsapp\.net$/, "$1") : null;
            rec.status = "connected"; rec.error = null;
          } else if (event === "error") {
            rec.status = "error"; rec.error = "WhatsApp 配对失败，请检查统一代理配置";
            _terminateProc(proc);
          }
        } catch {}
      }
    });
    proc.on("exit", () => {
      const rec = _whatsappPairings.get(pairingId);
      if (!rec || rec.proc !== proc) return;
      if (!["connected", "error", "expired", "cancelled"].includes(rec.status)) {
        rec.status = "error"; rec.error = "WhatsApp 配对进程意外退出";
      }
    });
  } catch {}
}

// ─── Telegram / WhatsApp 辅助 ─────────────────────────────────────────────
function _pruneTelegramPairings() {
  const now = Date.now();
  for (const [id, rec] of _telegramPairings) { if (rec.expires_at_ts <= now) _telegramPairings.delete(id); }
}
function _pruneWhatsAppPairings() {
  const now = Date.now();
  const terminal = { connected: 1, error: 1, expired: 1, cancelled: 1 };
  for (const [id, rec] of _whatsappPairings) {
    if (!terminal[rec.status] && rec.expires_at_ts <= now) {
      rec.status = "expired"; rec.error = "二维码已过期，请重新配对";
      _terminateProc(rec.proc);
    }
    if (terminal[rec.status] && rec.expires_at_ts + 300000 <= now) _whatsappPairings.delete(id);
  }
}
function _normalizeTelegramUserId(value) {
  const s = String(value || "").trim();
  if (/^\d+$/.test(s)) return s;
  return null;
}
function _normalizeWhatsAppAllowedUsers(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  const parts = s.split(/[,;\s]+/).map(x => x.trim()).filter(Boolean);
  const out = [];
  for (const p of parts) {
    if (p === "*") { out.push("*"); continue; }
    const digits = p.replace(/\D/g, "");
    if (digits) out.push(digits);
  }
  return out.join(",");
}

// ─── 路由处理器 ──────────────────────────────────────────────────────────
/**
 * 判定平台是否已配置（凭证存在即视为已配置，与 enabled 开关无关）。
 * 凭证行为活跃形态（KEY=）或 #_# 停用形态（#_#KEY=）均计入。
 */
function isChannelConfigured(id, def, env, cfg) {
  if (id === "weixin") return !!(configBases.get(cfg)?.values.WEIXIN_TOKEN || cfg.token || cfg._stash?.token);
  if (id === "whatsapp") {
    const session = cfg.extra?.session_path || resolvePath(DATA_DIR, "platforms/whatsapp/session");
    return existsSync(resolvePath(session, "creds.json")) || existsSync(resolvePath(DATA_DIR, "whatsapp/session/creds.json"));
  }
  const required = { qqbot: ["QQ_APP_ID", "QQ_CLIENT_SECRET"], feishu: ["FEISHU_APP_ID", "FEISHU_APP_SECRET"],
    dingtalk: ["DINGTALK_CLIENT_ID", "DINGTALK_CLIENT_SECRET"], wecom: ["WECOM_BOT_ID", "WECOM_SECRET"],
    telegram: ["TELEGRAM_BOT_TOKEN"], discord: ["DISCORD_BOT_TOKEN"], slack: ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"],
    matrix: ["MATRIX_HOMESERVER", "MATRIX_ACCESS_TOKEN"] };
  const has = key => !!credentialValue(cfg, def.fields.find(field => field.env === key));
  if (id === "matrix") return has("MATRIX_HOMESERVER") && (has("MATRIX_ACCESS_TOKEN") || has("MATRIX_PASSWORD") && has("MATRIX_USER_ID"));
  return required[id].every(has);
}

// ─── 渠道 env 键集：toggle 停用/启用时屏蔽/恢复的全部凭证键 ───────────────
// 含 fields[].env 与扫码渠道 Apply 流程直写 .env 的固定键。
const CHANNEL_EXTRA_ENV_KEYS = {
  weixin: ["WEIXIN_TOKEN", "WEIXIN_ACCOUNT_ID", "WEIXIN_BASE_URL"],
  qqbot: ["QQ_ALLOWED_USERS"],
  wecom: ["WECOM_ALLOWED_USERS", "WECOM_ALLOW_ALL_USERS"],
  telegram: ["TELEGRAM_ALLOWED_USERS"],
  whatsapp: ["WHATSAPP_MODE", "WHATSAPP_DM_POLICY", "WHATSAPP_ALLOWED_USERS", "WHATSAPP_ENABLED"],
};
function channelEnvKeys(id, def) {
  const keys = [...(def.fields || []), ...(def.toggles || []), ...(def.behavior || [])].map(f => f.env).filter(Boolean);
  for (const k of CHANNEL_EXTRA_ENV_KEYS[id] || []) { if (!keys.includes(k)) keys.push(k); }
  return keys;
}

// ─── config.yaml 凭证暂存/恢复（全渠道通用）───────────────────────────
// 停用时把 platforms.<id> 下的凭证字段移入 _stash 子字段并清空原字段，
// 启用时从 _stash 对称恢复并删除该字段。_stash 键为凭证 path，"." 以 "__" 编码。
function channelConfigCredPaths(id, def) {
  const paths = (def.fields || []).map(f => f.path).filter(Boolean);
  if (id === "weixin") {
    for (const p of ["token", "extra.account_id", "extra.base_url"]) { if (!paths.includes(p)) paths.push(p); }
  }
  return paths;
}
function stashConfigCreds(id, def, cfg) {
  const stash = (cfg._stash && typeof cfg._stash === "object") ? cfg._stash : {};
  for (const p of channelConfigCredPaths(id, def)) {
    const v = getValByPath(cfg, p);
    if (v !== undefined && v !== null && v !== "") stash[p.replace(/\./g, "__")] = v;
    deleteValByPath(cfg, p);
  }
  if (Object.keys(stash).length) cfg._stash = stash;
}
function restoreConfigCreds(id, cfg) {
  const stash = (cfg._stash && typeof cfg._stash === "object") ? cfg._stash : null;
  if (!stash) return;
  for (const key of Object.keys(stash)) {
    // weixin 的 account_id/base_url 键按 extra.<键> 路径恢复
    let path = key.replace(/__/g, ".");
    if (id === "weixin" && (key === "account_id" || key === "base_url")) path = "extra." + key;
    const cur = getValByPath(cfg, path);
    if (cur === undefined || cur === null || cur === "") setValByPath(cfg, path, stash[key]);
  }
  delete cfg._stash;
}

/**
 * GET /api/channels — 列出所有平台及配置状态
 */
function publicChannelConfig(cfg) {
  if (Array.isArray(cfg)) return cfg.map(publicChannelConfig);
  if (!cfg || typeof cfg !== "object") return cfg;
  const clean = {};
  for (const [key, value] of Object.entries(cfg)) {
    if (/(?:token|secret|password|encrypt|authorization|cookie|_stash)/i.test(key)) continue;
    clean[key] = publicChannelConfig(value);
  }
  return clean;
}

export function handleGetChannels() {
  const state = channelControl({ action: "snapshot" });
  const env = state.env;
  const out = {};
  Object.keys(CHANNEL_DEFS).forEach(id => {
    const def = CHANNEL_DEFS[id];
    const cfg = state.platforms[id];
    configBases.set(cfg, { config: structuredClone(cfg), env, values: state.values });
    const configured = isChannelConfigured(id, def, env, cfg);
    const fields = (def.fields || []).map(f => ({ ...f, has_value: !!credentialValue(cfg, f), masked: f.secret && credentialValue(cfg, f) ? "已填写" : "" }));
    if (cfg.allow_from == null) cfg.allow_from = cfg.extra?.allow_from ?? cfg.allowed_users ?? cfg.extra?.allowed_users;
    delete cfg._stash; // 停用暂存的明文凭证不下发前端
    // 带 env 的开关/行为项以 .env 为准回填（扫码 Apply 只写 .env，config.yaml 可能没有）
    [].concat(def.toggles || [], def.behavior || []).forEach(item => {
      if (getValByPath(cfg, item.path) == null && cfg.extra?.[item.path] != null) setValByPath(cfg, item.path, cfg.extra[item.path]);
      if (!item.env || getValByPath(cfg, item.path) != null) return;
      const v = state.values[item.env];
      if (v != null) setValByPath(cfg, item.path, v);
    });
    out[id] = {
      id, name: def.name, icon: def.icon, configured, qrLogin: !!def.qrLogin, note: def.note || "",
      // enabled 缺省视为 true（历史配置无该字段 = 已配置即启用）
      enabled: !(cfg.enabled === false || cfg.enabled === "false"),
      // 凭证展示用 getEnvValueAny：停用态（#_# 注释行）仍显示为已填写
      fields,
      plugin: state.plugins[id],
      connection: state.runtime[id] ? { state: state.runtime[id].state, error_code: state.runtime[id].error_code, needs_attention: state.runtime[id].needs_attention } : null,
      gateway_running: state.gateway_running,
      toggles: def.toggles || [],
      behavior: def.behavior || [],
      config: publicChannelConfig(cfg),
    };
  });
  return out;
}

/**
 * POST /api/channels/:id/toggle — 启用/停用平台（真停用语义）
 * body: { enabled: boolean }
 * 停用 = #_# 注释该渠道全部 env 凭证键，并把 config.yaml 凭证移入 _stash，
 * 启用 = 剥掉 #_# 并从 _stash 恢复。enabled 字段供面板显示，
 * 切换后不自动重启网关，由用户手动重启生效（响应 needs_restart 提示前端）。
 */
export function handleToggleChannel(id, body) {
  const def = CHANNEL_DEFS[id];
  if (!def) return { ok: false, error: "unknown channel" };
  const cfg = readPlatformConfig(id);
  let env = configBases.get(cfg).env;
  if (!isChannelConfigured(id, def, env, cfg)) return { ok: false, error: "平台尚未配置，无法切换启用状态" };
  const enabled = body && body.enabled === true;
  const keys = channelEnvKeys(id, def);
  if (enabled) {
    env = enableEnvKeys(keys, env);
    restoreConfigCreds(id, cfg);
  } else {
    env = disableEnvKeys(keys, env);
    stashConfigCreds(id, def, cfg);
  }
  cfg.enabled = enabled;
  cfg.updated_at = Date.now();
  commitChannel(id, cfg, env);
  return { ok: true, id, configured: true, enabled, needs_restart: true };
}

/**
 * POST /api/channels/:id — 保存平台配置
 */
function channelList(value) {
  if (Array.isArray(value)) return [...new Set(value.map(String).map(v => v.trim()).filter(Boolean))];
  if (typeof value !== "string") throw new Error("通讯名单必须是列表或文本");
  return [...new Set(value.split(/[,\n]/).map(v => v.trim()).filter(Boolean))];
}

function channelAllowedUsers(id, cfg) {
  const values = configBases.get(cfg).values;
  return [...new Set([cfg.allow_from, cfg.extra?.allow_from, cfg.allowed_users, cfg.extra?.allowed_users, values[`${CHANNEL_ENV_PREFIX[id]}_ALLOWED_USERS`]]
    .filter(value => value != null).flatMap(channelList))];
}

function setChannelBehavior(cfg, item, value) {
  setValByPath(cfg, item.path, value);
  if (Object.hasOwn(cfg.extra || {}, item.path)) cfg.extra[item.path] = value;
  if (item.path === "allow_from" && Object.hasOwn(cfg, "allowed_users")) cfg.allowed_users = value;
  if (item.path === "allow_from" && Object.hasOwn(cfg.extra || {}, "allowed_users")) cfg.extra.allowed_users = value;
}

export function handleSaveChannel(id, body) {
  const def = CHANNEL_DEFS[id];
  if (!def) return { ok: false, error: "未知通讯平台" };
  try {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("通讯请求格式无效");
    const cfg = readPlatformConfig(id);
    let env = configBases.get(cfg).env;
    const keys = channelEnvKeys(id, def);
    const reEnabled = hasDisabledEnvLines(env, keys) || cfg.enabled === false;
    env = enableEnvKeys(keys, env);
    restoreConfigCreds(id, cfg);
    for (const field of def.fields || []) {
      const value = body.credentials?.[field.env];
      if (value == null || value === "****keep****" || value === "") {
        const existing = credentialValue(cfg, field);
        if (existing && !configBases.get(cfg).values[field.env]) env = setEnvValue(env, field.env, String(existing));
        continue;
      }
      if (typeof value !== "string") throw new Error("通讯凭据必须是文本");
      env = setEnvValue(env, field.env, value);
      setValByPath(cfg, field.path, value);
    }
    for (const item of def.toggles || []) {
      const value = body.toggles?.[item.path];
      if (value == null) continue;
      if (typeof value !== "boolean") throw new Error("通讯开关值无效");
      setChannelBehavior(cfg, item, value);
      if (item.env) env = setEnvValue(env, item.env, String(value));
    }
    for (const item of def.behavior || []) {
      let value = body.config?.[item.path];
      if (value == null) {
        const existing = getValByPath(cfg, item.path) ?? cfg.extra?.[item.path] ?? (item.path === "allow_from" ? cfg.allowed_users ?? cfg.extra?.allowed_users : undefined);
        if (item.env && existing != null && !Object.hasOwn(configBases.get(cfg).values, item.env)) env = setEnvValue(env, item.env, Array.isArray(existing) ? existing.join(",") : String(existing));
        continue;
      }
      if (item.options) {
        if (!item.options.includes(value)) throw new Error("通讯选项无效");
      } else if (item.list) value = channelList(value);
      else if (typeof value !== "string") throw new Error("通讯设置必须是文本");
      setChannelBehavior(cfg, item, value);
      if (item.env) env = setEnvValue(env, item.env, Array.isArray(value) ? value.join(",") : value);
    }
    cfg.enabled = true;
    cfg.updated_at = Date.now();
    const saved = commitChannel(id, cfg, env);
    return { ok: true, re_enabled: reEnabled, needs_restart: true, backup_path: saved.backup_path };
  } catch (error) { return { ok: false, error: error.message }; }
}

// ═══════════════════════════════════════════════════════════════════════════
// 三套扫码流程路由处理器
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 统一 JSON 响应生成
 */
function jsonRes(data, status = 200) {
  return { status, body: data };
}

// 所有面板渠道 HTTP 请求共用注入实例。不按国内域名分流，不回退原生 fetch。
async function _channelFetch(url, options) {
  const proxy = telegramNetworkProxy;
  if (typeof proxy?.fetch !== "function") throw new Error("网络组件未初始化，请检查统一代理配置");
  try {
    return await proxy.fetch(url, options); // 保留实例 this。
  } catch {
    // 代理异常可能包含凭证、二维码参数或完整 URL，不向面板透传。
    throw new Error("网络组件请求失败，请检查统一代理配置");
  }
}

/**
 * 微信 iLink 扫码：获取二维码
 * GET /api/channels/weixin/qr
 */
export async function handleWeixinQr() {
  try {
    const res = await _channelFetch("https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3", { method: "GET", timeoutMs: 15000, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return jsonRes({ ok: false, error: `微信接口 HTTP ${res.status}` }, 502);
    const data = await res.json().catch(() => ({}));
    if (!data || !data.qrcode) return jsonRes({ ok: false, error: "无法获取微信二维码，请检查网络后重试" }, 502);
    const deepLink = data.qrcode_img_content || "";
    return jsonRes({ ok: true, qrcode: data.qrcode, qrcode_url: deepLink, qrcode_img: deepLink, use_render_qr: true });
  } catch (e) {
    return jsonRes({ ok: false, error: e.message || "网络请求失败" }, 502);
  }
}

/**
 * 微信 iLink 扫码：轮询状态
 * GET /api/channels/weixin/qr/status?qrcode=...
 */
export async function handleWeixinQrStatus(qrcode) {
  if (!qrcode) return jsonRes({ ok: false, error: "缺少 qrcode 参数" }, 400);
  try {
    const res = await _channelFetch("https://ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status?qrcode=" + encodeURIComponent(qrcode), { method: "GET", timeoutMs: 35000, signal: AbortSignal.timeout(35000) });
    if (!res.ok) return jsonRes({ ok: false, error: `微信接口 HTTP ${res.status}` }, 502);
    const data = await res.json().catch(() => ({}));
    const status = data?.status || "wait";
    if (status === "confirmed") {
      return jsonRes({ ok: true, status, account_id: data.ilink_bot_id, token: data.bot_token, base_url: data.baseurl });
    }
    return jsonRes({ ok: true, status });
  } catch (e) {
    return jsonRes({ ok: false, error: e.message || "网络请求失败" }, 502);
  }
}

// 重扫只更新凭据缓存，不清理同步游标、会话上下文或其他账号。
const WEIXIN_ACCOUNT_ID_RE = /^[A-Za-z0-9._@-]+$/;
const WEIXIN_ACCOUNT_ID_MAX = 128;
function _safeWeixinAccountId(id) {
  const s = String(id || "").trim();
  if (!s) return null;
  if (s === "." || s === ".." || s.length > WEIXIN_ACCOUNT_ID_MAX
      || !WEIXIN_ACCOUNT_ID_RE.test(s) || s.includes("..") || s.includes("/") || s.includes("\\")) {
    logFn("[channels] 微信账号标识无效，跳过缓存写入");
    return null;
  }
  return s;
}
function _writeWeixinAccountCache(accountId, token, baseUrl) {
  const accDir = `${DATA_DIR}/weixin/accounts`;
  const curId = _safeWeixinAccountId(accountId);
  if (!curId) return { wrote: false, error: "account_id 非法，已跳过账号缓存写入" };
  let wroteNew = false;
  let writeError = null;
  const curFile = `${accDir}/${curId}.json`;
  const temporary = `${curFile}.${randomBytes(12).toString("hex")}.tmp`;
  try {
    const old = existsSync(curFile) ? JSON.parse(readFileSync(curFile, "utf8")) : {};
    if (!old || typeof old !== "object" || Array.isArray(old)) throw new Error("账号缓存格式无效");
    mkdirSync(accDir, { recursive: true });
    const payload = { ...old, token, base_url: baseUrl, saved_at: new Date().toISOString().replace(/\.\d+Z$/, "Z") };
    writeFileSync(temporary, JSON.stringify(payload), { mode: 0o600, flag: "wx" });
    renameSync(temporary, curFile);
    wroteNew = true;
    logFn(`[channels] 微信账号缓存已写入: ${curFile}`);
  } catch (e) {
    writeError = e.code ? `账号缓存写入失败 (${e.code})` : "账号缓存无法读取或更新，原文件已保留";
    logFn(`[channels] 微信账号缓存写入失败: ${curFile} (${writeError})`);
  } finally {
    if (existsSync(temporary)) {
      try { unlinkSync(temporary); } catch { logFn("[channels] 微信临时缓存未能清理"); }
    }
  }
  if (!wroteNew) return { wrote: false, error: writeError };
  return { wrote: true, error: null };
}

/**
 * 微信扫码确认后保存凭证
 * POST /api/channels/weixin  (body: { credentials: {WEIXIN_TOKEN, WEIXIN_ACCOUNT_ID, WEIXIN_BASE_URL} })
 */
export function handleWeixinSave(body) {
  try {
    const creds = body.credentials || body;
    if (!Object.hasOwn(creds, "WEIXIN_TOKEN") && !Object.hasOwn(creds, "WEIXIN_ACCOUNT_ID")) return jsonRes(handleSaveChannel("weixin", body));
    const token = String(creds.WEIXIN_TOKEN || "").trim();
    const accountId = String(creds.WEIXIN_ACCOUNT_ID || "").trim();
    // token 或 accountId 缺失：拒绝保存，返回指引文案
    if (!token || !accountId) {
      return jsonRes({ ok: false, error: "该微信 bot 可能已绑定，iLink 未下发新凭证；请在微信侧解绑后重新扫码，或稍后重试" }, 502);
    }
    const baseUrl = String(creds.WEIXIN_BASE_URL || "").trim() || WEIXIN_DEFAULT_BASE_URL;
    const cfg = readPlatformConfig("weixin");
    let env = configBases.get(cfg).env;
    // 清除本渠道遗留的 #_# 停用行后无条件覆盖写入
    env = enableEnvKeys(channelEnvKeys("weixin", CHANNEL_DEFS.weixin), env);
    restoreConfigCreds("weixin", cfg);
    env = setEnvValue(env, "WEIXIN_TOKEN", token);
    env = setEnvValue(env, "WEIXIN_ACCOUNT_ID", accountId);
    env = setEnvValue(env, "WEIXIN_BASE_URL", baseUrl);
    // 同步写 config.yaml：双写覆盖旧凭证
    cfg.token = token;
    const extra = (cfg.extra && typeof cfg.extra === "object") ? cfg.extra : {};
    cfg.extra = { ...extra, account_id: accountId, base_url: baseUrl };
    delete cfg._stash;
    cfg.enabled = true;
    cfg.updated_at = Date.now();
    commitChannel("weixin", cfg, env);
    // 缓存失败不回退已保存的官方配置，原缓存留作恢复。
    const cache = _writeWeixinAccountCache(accountId, token, baseUrl);
    return jsonRes({
      ok: true,
      cache_written: !!(cache && cache.wrote),
      cache_error: (cache && cache.error) || null,
      needs_restart: true,
    });
  } catch (e) {
    return jsonRes({ ok: false, error: e.message }, 500);
  }
}

// Telegram 的错误只使用本地固定文案。上游异常可能包含 bearer、bot token 或完整 URL。
const TELEGRAM_ERRORS = Object.freeze({
  TELEGRAM_PROXY_REQUIRED: [503, "Telegram 安全网络组件未初始化"],
  TELEGRAM_INVALID_INPUT: [400, "Telegram 配对参数无效"],
  TELEGRAM_INVALID_RESPONSE: [502, "Telegram 配对服务响应格式无效"],
  TELEGRAM_CREATE_FAILED: [502, "无法创建 Telegram 配对，请稍后重试"],
  TELEGRAM_POLL_FAILED: [502, "查询 Telegram 配对失败，请稍后重试"],
  TELEGRAM_INVALID_TOKEN: [502, "Telegram 机器人凭证格式无效"],
  TELEGRAM_VERIFY_FAILED: [502, "Telegram 机器人身份验证失败，请稍后重试"],
  TELEGRAM_UNKNOWN_STATUS: [502, "Telegram 配对服务返回未知状态"],
  TELEGRAM_SESSION_MISSING: [404, "配对会话不存在或已过期"],
  TELEGRAM_SESSION_EXPIRED: [410, "配对已过期，请重新扫码"],
  TELEGRAM_SESSION_CLAIMED: [410, "配对已被领取，请重新扫码"],
  TELEGRAM_ABORTED: [499, "Telegram 配对请求已取消"],
  TELEGRAM_NOT_READY: [409, "机器人尚未完成验证，请稍后再试"],
  TELEGRAM_ALLOWED_USERS_REQUIRED: [400, "请至少填写一个允许的 Telegram 用户 ID（数字）"],
  TELEGRAM_ENV_WRITE_FAILED: [500, "写入 .env 失败，未变更既有配置"],
  TELEGRAM_CONFIG_WRITE_FAILED: [500, "写入 config.yaml 失败"],
  TELEGRAM_APPLY_FAILED: [500, "保存 Telegram 配对失败"],
});
function _telegramError(code) {
  const [status, error] = TELEGRAM_ERRORS[code];
  return jsonRes({ ok: false, error, code }, status);
}
function _telegramObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function _telegramText(value, max) {
  return typeof value === "string" && value.length > 0 && value.length <= max
    && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value) && value === value.trim();
}
function _telegramPairingId(value) {
  return _telegramText(value, 128) && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
function _telegramUserId(value) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  if (_telegramText(value, 16) && /^[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value))) return value;
  return null;
}
function _telegramToken(value) {
  // 上游 hermes_cli/telegram_managed_bot.py 规定的 token 格式为 \d+:[A-Za-z0-9_-]{30,}，长度不固定为 35。
  // 2048 是面板本地凭证资源上限，不是 Telegram 协议长度。仍须 getMe 验证安全数字 ID。
  return _telegramText(value, 2048) && /^[1-9][0-9]{0,15}:[A-Za-z0-9_-]{30,}$/.test(value)
    && _telegramUserId(value.split(":")[0]) !== null;
}
function _telegramUsername(value) {
  return _telegramText(value, 32) && /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(value);
}
function _telegramLink(value) {
  if (!_telegramText(value, 2048)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && !url.port && !url.hash && (
      (url.protocol === "https:" && ["t.me", "telegram.me"].includes(url.hostname)) ||
      (url.protocol === "tg:" && url.hostname === "resolve")
    );
  } catch { return false; }
}
function _telegramRequestOptions(signal, options) {
  return { ...options, signal, timeoutMs: 15000, maxBytes: 64 * 1024, maxRedirects: 0 };
}
// 在每次 await（包括 rejection）后检查请求标识与期限，绝不重新插入旧记录。
function _telegramPairingError(pairingId, rec, signal) {
  if (_telegramPairings.get(pairingId) !== rec) return _telegramError("TELEGRAM_SESSION_MISSING");
  if (rec.expires_at_ts <= Date.now()) {
    _telegramPairings.delete(pairingId);
    return _telegramError("TELEGRAM_SESSION_EXPIRED");
  }
  if (signal?.aborted) return _telegramError("TELEGRAM_ABORTED");
  return null;
}
function _telegramReady(rec) {
  return jsonRes({ ok: true, status: "ready", bot_username: rec.bot_username, owner_user_id: rec.owner_user_id });
}
/**
 * Telegram 扫码：创建配对
 * GET /api/channels/telegram/qr?bot_name=...
 */
export async function handleTelegramQr(botName, { signal } = {}) {
  const proxy = telegramNetworkProxy;
  if (!proxy || typeof proxy.requestJson !== "function") return _telegramError("TELEGRAM_PROXY_REQUIRED");
  if (botName != null && (typeof botName !== "string" || botName.length > 64
      || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(botName))) return _telegramError("TELEGRAM_INVALID_INPUT");
  if (signal?.aborted) return _telegramError("TELEGRAM_ABORTED");
  const name = botName?.trim() || "Hermes Agent";
  _pruneTelegramPairings();
  // 创建期间也登记请求标识，initChannels 或过期清理可使迟到响应失效。
  const pendingId = Symbol("telegram-create");
  const rec = { expires_at_ts: Date.now() + 600000, bot_token: null, bot_username: null, owner_user_id: null };
  _telegramPairings.set(pendingId, rec);
  try {
    const data = await proxy.requestJson(`${TELEGRAM_ONBOARDING_URL}/v1/telegram/pairings`, _telegramRequestOptions(signal, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({ bot_name: name }),
    }));
    const stale = _telegramPairingError(pendingId, rec, signal);
    if (stale) return stale;
    if (!_telegramObject(data) || !_telegramPairingId(data.pairing_id)
        || !_telegramText(data.poll_token, 2048) || !/^[A-Za-z0-9._~+/-]+=*$/.test(data.poll_token)
        || !_telegramText(data.expires_at, 40)
        || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(data.expires_at)
        || !_telegramLink(data.deep_link)
        || (data.qr_payload !== undefined && !_telegramLink(data.qr_payload))) return _telegramError("TELEGRAM_INVALID_RESPONSE");
    const expiresTs = Date.parse(data.expires_at);
    if (!Number.isFinite(expiresTs)) return _telegramError("TELEGRAM_INVALID_RESPONSE");
    if (expiresTs <= Date.now()) return _telegramError("TELEGRAM_SESSION_EXPIRED");
    const qrPayload = data.qr_payload ?? data.deep_link;
    // 仅下发配对链接，拒绝把服务端误放进公开字段的轮询凭证回传。
    if ([data.pairing_id, data.deep_link, qrPayload, data.expires_at].some(value =>
      value.includes(data.poll_token) || value.includes(encodeURIComponent(data.poll_token)))) return _telegramError("TELEGRAM_INVALID_RESPONSE");
    _pruneTelegramPairings();
    if (_telegramPairings.has(data.pairing_id)) return _telegramError("TELEGRAM_INVALID_RESPONSE");
    rec.poll_token = data.poll_token;
    rec.expires_at_ts = expiresTs;
    _telegramPairings.set(data.pairing_id, rec);
    return jsonRes({ ok: true, pairing_id: data.pairing_id, qr_payload: qrPayload, deep_link: data.deep_link, expires_at: data.expires_at });
  } catch {
    return _telegramPairingError(pendingId, rec, signal) || _telegramError("TELEGRAM_CREATE_FAILED");
  } finally {
    _telegramPairings.delete(pendingId);
  }
}

/**
 * Telegram 扫码：轮询状态，只有 getMe 验证通过的凭证才能成为 ready。
 * GET /api/channels/telegram/qr/status?pairing_id=...
 */
export async function handleTelegramQrStatus(pairingId, { signal } = {}) {
  if (!_telegramPairingId(pairingId)) return _telegramError("TELEGRAM_INVALID_INPUT");
  const proxy = telegramNetworkProxy;
  if (!proxy || typeof proxy.requestJson !== "function") return _telegramError("TELEGRAM_PROXY_REQUIRED");
  _pruneTelegramPairings();
  const rec = _telegramPairings.get(pairingId);
  if (!rec) return _telegramError("TELEGRAM_SESSION_MISSING");
  const inactive = _telegramPairingError(pairingId, rec, signal);
  if (inactive) return inactive;
  if (rec.bot_token) return _telegramReady(rec);
  let failureCode = "TELEGRAM_POLL_FAILED";
  try {
    const data = await proxy.requestJson(`${TELEGRAM_ONBOARDING_URL}/v1/telegram/pairings/${encodeURIComponent(pairingId)}`, _telegramRequestOptions(signal, {
      method: "GET", headers: { "Authorization": `Bearer ${rec.poll_token}`, "Accept": "application/json" },
    }));
    const stale = _telegramPairingError(pairingId, rec, signal);
    if (stale) return stale;
    if (!_telegramObject(data) || typeof data.status !== "string") return _telegramError("TELEGRAM_INVALID_RESPONSE");
    if (data.status === "waiting") return jsonRes({ ok: true, status: "waiting" });
    if (data.status === "ready") {
      const token = data.token;
      if (!_telegramToken(token)) return _telegramError("TELEGRAM_INVALID_TOKEN");
      const ownerId = data.owner_user_id == null ? null : _telegramUserId(data.owner_user_id);
      if ((data.owner_user_id != null && ownerId === null)
          || (data.bot_username != null && !_telegramUsername(data.bot_username))) return _telegramError("TELEGRAM_INVALID_RESPONSE");
      failureCode = "TELEGRAM_VERIFY_FAILED";
      const me = await proxy.requestJson("https://api.telegram.org/bot" + token + "/getMe", _telegramRequestOptions(signal, {
        method: "GET", headers: { "Accept": "application/json" },
      }));
      const expired = _telegramPairingError(pairingId, rec, signal);
      if (expired) return expired;
      if (!_telegramObject(me) || me.ok !== true || !_telegramObject(me.result) || me.result.is_bot !== true
          || typeof me.result.id !== "number" || _telegramUserId(me.result.id) !== token.split(":")[0]
          || (me.result.username != null && !_telegramUsername(me.result.username))) return _telegramError("TELEGRAM_VERIFY_FAILED");
      // 并发成功时保留首次已验证的结果。失败的 getMe 不得借缓存变成成功。
      if (!rec.bot_token) {
        rec.bot_token = token;
        rec.bot_username = me.result.username ?? null;
        rec.owner_user_id = ownerId;
      }
      return _telegramReady(rec);
    }
    if (data.status === "expired" || data.status === "claimed") {
      _telegramPairings.delete(pairingId);
      return _telegramError(data.status === "expired" ? "TELEGRAM_SESSION_EXPIRED" : "TELEGRAM_SESSION_CLAIMED");
    }
    return _telegramError("TELEGRAM_UNKNOWN_STATUS");
  } catch {
    return _telegramPairingError(pairingId, rec, signal) || _telegramError(failureCode);
  }
}

/**
 * Telegram 扫码：应用已验证凭证，保持同步保存与网关重启，不在写入阶段请求网络。
 * POST /api/channels/telegram/qr/apply  body: {pairing_id, allowed_user_ids}
 */
export function handleTelegramQrApply(body) {
  try {
    if (!_telegramObject(body) || typeof body.pairing_id !== "string") return _telegramError("TELEGRAM_INVALID_INPUT");
    const pairingId = body.pairing_id.trim();
    const rawAllowed = Array.isArray(body.allowed_user_ids) ? body.allowed_user_ids : String(body.allowed_user_ids || "").split(/[,;\s]+/);
    const allowedUserIds = [];
    for (const v of rawAllowed) {
      const norm = _normalizeTelegramUserId(v);
      if (norm && !allowedUserIds.includes(norm)) allowedUserIds.push(norm);
    }
    if (!_telegramPairingId(pairingId)) return _telegramError("TELEGRAM_INVALID_INPUT");
    if (allowedUserIds.length === 0) return _telegramError("TELEGRAM_ALLOWED_USERS_REQUIRED");
    _pruneTelegramPairings();
    const rec = _telegramPairings.get(pairingId);
    if (!rec) return _telegramError("TELEGRAM_SESSION_MISSING");
    if (!_telegramToken(rec.bot_token)) return _telegramError("TELEGRAM_NOT_READY");
    const cfg = readPlatformConfig("telegram");
    let env = configBases.get(cfg).env;
    const existingAllowed = channelAllowedUsers("telegram", cfg);
    for (const value of channelList(existingAllowed)) if (!allowedUserIds.includes(value)) allowedUserIds.push(value);
    // 只替换凭证和白名单，保留 TELEGRAM_PROXY（含停用行）及通用代理设置。
    env = enableEnvKeys(channelEnvKeys("telegram", CHANNEL_DEFS.telegram), env);
    restoreConfigCreds("telegram", cfg);
    env = setEnvValue(env, "TELEGRAM_BOT_TOKEN", rec.bot_token);
    env = setEnvValue(env, "TELEGRAM_ALLOWED_USERS", allowedUserIds.join(","));
    cfg.enabled = true;
    cfg.token = rec.bot_token;
    setChannelBehavior(cfg, { path: "allow_from" }, allowedUserIds);
    cfg.updated_at = Date.now();
    commitChannel("telegram", cfg, env);
    _telegramPairings.delete(pairingId);
    return jsonRes({ ok: true, bot_username: rec.bot_username, needs_restart: true });
  } catch {
    return _telegramError("TELEGRAM_APPLY_FAILED");
  }
}

// ═══ QQ 机器人扫码（q.qq.com 绑定任务，AES-256-GCM 密钥仅保存在面板内存）═══
function _pruneQqbotTasks() {
  const now = Date.now();
  for (const [id, rec] of _qqbotTasks) { if (rec.expires_at_ts <= now) _qqbotTasks.delete(id); }
}

async function _qqPortalPost(path, payload) {
  const res = await _channelFetch(`https://${QQ_PORTAL_HOST}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json",
      "User-Agent": `QQBotAdapter/1.1.0 (Node/${process.versions.node}; ${process.platform}; Hermes/fnos-panel)`,
    },
    body: JSON.stringify(payload),
    redirect: "error", // 遇到重定向时不重新发送携带绑定密钥的 POST。
    timeoutMs: QQ_ONBOARD_TIMEOUT,
    signal: AbortSignal.timeout(QQ_ONBOARD_TIMEOUT),
  });
  if (!res.ok) throw new Error(`q.qq.com HTTP ${res.status}`);
  const data = await res.json().catch(() => null);
  if (!data || typeof data !== "object") throw new Error("q.qq.com 返回了非 JSON 内容");
  if (data.retcode !== 0) throw new Error("q.qq.com 返回业务错误");
  return data.data || {};
}

// bot_encrypt_secret = base64(IV(12) ‖ ciphertext ‖ tag(16))
function _qqDecryptSecret(encryptedB64, keyB64) {
  const raw = Buffer.from(String(encryptedB64 || ""), "base64");
  if (raw.length < 12 + 16 + 1) throw new Error("加密密文长度异常");
  const d = createDecipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString("utf8");
}

/**
 * QQ 机器人扫码：创建绑定任务
 * GET /api/channels/qqbot/qr
 */
export async function handleQqbotQr() {
  try {
    const key = randomBytes(32).toString("base64");
    const d = await _qqPortalPost("/lite/create_bind_task", { key });
    const taskId = String(d.task_id || "").trim();
    if (!taskId) throw new Error("接口未返回 task_id");
    _pruneQqbotTasks();
    _qqbotTasks.set(taskId, { key, expires_at_ts: Date.now() + QQ_ONBOARD_TTL, app_id: null, client_secret: null, user_openid: "" });
    const qrPayload = `https://q.qq.com/qqbot/openclaw/connect.html?task_id=${encodeURIComponent(taskId)}&_wv=2&source=hermes`;
    return jsonRes({ ok: true, task_id: taskId, qr_payload: qrPayload });
  } catch (e) {
    return jsonRes({ ok: false, error: "无法创建 QQ 绑定任务：" + (e.message || e) }, 502);
  }
}

/**
 * QQ 机器人扫码：轮询状态
 * GET /api/channels/qqbot/qr/status?task_id=...
 * 上游 status：0 NONE / 1 PENDING / 2 COMPLETED / 3 EXPIRED
 */
export async function handleQqbotQrStatus(taskId) {
  if (!taskId) return jsonRes({ ok: false, error: "缺少 task_id" }, 400);
  try {
    _pruneQqbotTasks();
    const rec = _qqbotTasks.get(taskId);
    if (!rec) return jsonRes({ ok: false, error: "绑定任务不存在或已过期，请重新获取二维码" }, 404);
    if (rec.app_id) return jsonRes({ ok: true, status: "ready", app_id: rec.app_id, user_openid: rec.user_openid });
    const d = await _qqPortalPost("/lite/poll_bind_result", { task_id: taskId });
    const status = Number(d.status || 0);
    if (status === 2) {
      const appId = String(d.bot_appid || "").trim();
      const secret = _qqDecryptSecret(d.bot_encrypt_secret, rec.key);
      if (!appId || !secret) throw new Error("绑定结果缺少 AppID 或 AppSecret");
      rec.app_id = appId; rec.client_secret = secret; rec.user_openid = String(d.user_openid || "").trim();
      return jsonRes({ ok: true, status: "ready", app_id: appId, user_openid: rec.user_openid });
    }
    if (status === 3) {
      _qqbotTasks.delete(taskId);
      return jsonRes({ ok: false, status: "expired", error: "二维码已过期，请重新获取" }, 410);
    }
    // 0/1 都是尚未完成（接口不区分“已扫码未确认”）
    return jsonRes({ ok: true, status: "waiting" });
  } catch (e) {
    return jsonRes({ ok: false, error: "轮询 QQ 绑定状态失败：" + (e.message || e) }, 502);
  }
}

/**
 * QQ 机器人扫码：应用凭证
 * POST /api/channels/qqbot/qr/apply  body: {task_id, allowed_users}
 * 幂等：同一 task_id 首次 apply 写文件并重启网关，记录 rec.applied_at，
 * 之后（前端自动保存与用户手点“完成”并发）直接返回 already_applied，不再写文件/重启。
 * 任务记录保留到 TTL 到期，由 _pruneQqbotTasks 清理。
 */
export function handleQqbotQrApply(body) {
  try {
    const taskId = String(body.task_id || "").trim();
    if (!taskId) return jsonRes({ ok: false, error: "缺少 task_id" }, 400);
    _pruneQqbotTasks();
    const rec = _qqbotTasks.get(taskId);
    if (!rec) return jsonRes({ ok: false, error: "绑定任务不存在或已过期" }, 404);
    if (!rec.app_id || !rec.client_secret) return jsonRes({ ok: false, error: "尚未完成扫码绑定，请稍后再试" }, 409);
    if (rec.applied_at) return jsonRes({ ok: true, app_id: rec.app_id, already_applied: true, gateway_restarting: false, gateway_restart_failed: false });
    const rawAllowed = Array.isArray(body.allowed_users) ? body.allowed_users : String(body.allowed_users || "").split(/[,;\s]+/);
    const allowed = [];
    for (const v of rawAllowed) { const s = String(v || "").trim(); if (s && !allowed.includes(s)) allowed.push(s); }
    const cfg = readPlatformConfig("qqbot");
    let env = configBases.get(cfg).env;
    for (const value of channelAllowedUsers("qqbot", cfg)) if (!allowed.includes(value)) allowed.push(value);
    if (rec.user_openid && !allowed.includes(rec.user_openid)) allowed.push(rec.user_openid);
    const allowedCsv = allowed.join(",");
    env = enableEnvKeys(channelEnvKeys("qqbot", CHANNEL_DEFS.qqbot), env);
    env = setEnvValue(env, "QQ_APP_ID", rec.app_id);
    env = setEnvValue(env, "QQ_CLIENT_SECRET", rec.client_secret);
    env = setEnvValue(env, "QQ_ALLOWED_USERS", allowedCsv);
    restoreConfigCreds("qqbot", cfg);
    const extra = (cfg.extra && typeof cfg.extra === "object") ? cfg.extra : {};
    cfg.extra = { ...extra, app_id: rec.app_id, client_secret: rec.client_secret };
    setChannelBehavior(cfg, { path: "allow_from" }, allowed);
    cfg.enabled = true;
    cfg.updated_at = Date.now();
    commitChannel("qqbot", cfg, env);
    rec.applied_at = Date.now();
    return jsonRes({ ok: true, app_id: rec.app_id, already_applied: false, needs_restart: true });
  } catch (e) {
    return jsonRes({ ok: false, error: e.message }, 500);
  }
}

// ═══ 企业微信智能机器人扫码（work.weixin.qq.com/ai/qc 接口。凭证仅保存在面板内存直至 apply）═══
function _pruneWecomQrSessions() {
  const now = Date.now();
  for (const [scode, rec] of _wecomQrSessions) { if (rec.expires_at_ts <= now) _wecomQrSessions.delete(scode); }
}

async function _wecomQrGet(path) {
  const res = await _channelFetch(`https://${WECOM_QR_HOST}${path}`, {
    method: "GET",
    headers: { "Accept": "application/json", "User-Agent": "HermesAgent/1.0" },
    timeoutMs: WECOM_QR_TIMEOUT,
    signal: AbortSignal.timeout(WECOM_QR_TIMEOUT),
  });
  if (!res.ok) throw new Error(`work.weixin.qq.com HTTP ${res.status}`);
  const data = await res.json().catch(() => null);
  if (!data || typeof data !== "object") throw new Error("work.weixin.qq.com 返回了非 JSON 内容");
  return (data.data && typeof data.data === "object") ? data.data : {};
}

/**
 * 企业微信扫码：生成二维码
 * GET /api/channels/wecom/qr
 * 二维码内容为 auth_url（与上游 qr.add_data(auth_url) 一致），page_url 为可直接在手机企微打开的备用链接
 */
export async function handleWecomQr() {
  try {
    const d = await _wecomQrGet("/ai/qc/generate?source=hermes&plat=3");
    const scode = String(d.scode || "").trim();
    const authUrl = String(d.auth_url || "").trim();
    if (!scode || !authUrl) throw new Error("接口响应缺少 scode/auth_url");
    _pruneWecomQrSessions();
    _wecomQrSessions.set(scode, { expires_at_ts: Date.now() + WECOM_QR_TTL, last_poll_ts: 0, bot_id: null, secret: null, applied_at: 0 });
    const pageUrl = `https://${WECOM_QR_HOST}/ai/qc/gen?source=hermes&scode=${encodeURIComponent(scode)}`;
    return jsonRes({ ok: true, scode, qr_payload: authUrl, auth_url: authUrl, page_url: pageUrl, expires_in: Math.floor(WECOM_QR_TTL / 1000) });
  } catch (e) {
    return jsonRes({ ok: false, error: "无法生成企业微信二维码：" + (e.message || e) }, 502);
  }
}

/**
 * 企业微信扫码：轮询状态
 * GET /api/channels/wecom/qr/status?scode=...
 * 上游语义：data.status 小写 === "success" 才算完成，其余一律视为等待。bot_info.botid|bot_id / secret
 */
export async function handleWecomQrStatus(scode) {
  scode = String(scode || "").trim();
  if (!scode) return jsonRes({ ok: false, error: "缺少 scode" }, 400);
  try {
    _pruneWecomQrSessions();
    const rec = _wecomQrSessions.get(scode);
    if (!rec) return jsonRes({ ok: false, error: "扫码会话不存在或已过期，请重新获取二维码" }, 404);
    if (rec.bot_id) return jsonRes({ ok: true, status: "ready", bot_id: rec.bot_id, applied: !!rec.applied_at });
    const now = Date.now();
    if (rec.last_poll_ts && now - rec.last_poll_ts < WECOM_QR_STATUS_CACHE_MS) return jsonRes({ ok: true, status: "waiting", cached: true });
    rec.last_poll_ts = now;
    const d = await _wecomQrGet("/ai/qc/query_result?scode=" + encodeURIComponent(scode));
    const status = String(d.status || "").trim().toLowerCase();
    if (status !== "success") return jsonRes({ ok: true, status: "waiting" });
    const botInfo = (d.bot_info && typeof d.bot_info === "object") ? d.bot_info : {};
    const botId = String(botInfo.botid || botInfo.bot_id || "").trim();
    const secret = String(botInfo.secret || "").trim();
    if (!botId || !secret) {
      // 上游同样场景：扫码报告成功但企微侧未真正创建机器人 → 回退手动填写
      return jsonRes({ ok: false, status: "incomplete", error: "扫码已成功，但企业微信未返回机器人凭证（可能未真正创建机器人），请改为手动填写 Bot ID / Secret" }, 502);
    }
    rec.bot_id = botId; rec.secret = secret;
    return jsonRes({ ok: true, status: "ready", bot_id: botId, applied: false });
  } catch (e) {
    return jsonRes({ ok: false, error: "轮询企业微信扫码状态失败：" + (e.message || e) }, 502);
  }
}

/**
 * 企业微信扫码：应用凭证
 * POST /api/channels/wecom/qr/apply  body: {scode, allowed_users?}
 * 写 .env（WECOM_BOT_ID / WECOM_SECRET，可选 WECOM_ALLOWED_USERS）与 config.yaml platforms.wecom
 * （enabled / extra.bot_id / extra.secret / updated_at）。
 * 幂等：同一 scode 二次 apply 返回 already_applied，不再写文件/重启。
 */
export function handleWecomQrApply(body) {
  try {
    const scode = String((body && body.scode) || "").trim();
    if (!scode) return jsonRes({ ok: false, error: "缺少 scode" }, 400);
    _pruneWecomQrSessions();
    const rec = _wecomQrSessions.get(scode);
    if (!rec) return jsonRes({ ok: false, error: "扫码会话不存在或已过期" }, 404);
    if (!rec.bot_id || !rec.secret) return jsonRes({ ok: false, error: "尚未完成扫码授权，请稍后再试" }, 409);
    if (rec.applied_at) return jsonRes({ ok: true, bot_id: rec.bot_id, already_applied: true, gateway_restarting: false, gateway_restart_failed: false });
    const rawAllowed = Array.isArray(body.allowed_users) ? body.allowed_users : String(body.allowed_users || "").split(/[,;\s]+/);
    const allowed = [];
    for (const v of rawAllowed) { const s = String(v || "").trim(); if (s && !allowed.includes(s)) allowed.push(s); }
    const cfg = readPlatformConfig("wecom");
    let env = configBases.get(cfg).env;
    for (const value of channelAllowedUsers("wecom", cfg)) if (!allowed.includes(value)) allowed.push(value);
    env = enableEnvKeys(channelEnvKeys("wecom", CHANNEL_DEFS.wecom), env);
    env = setEnvValue(env, "WECOM_BOT_ID", rec.bot_id);
    env = setEnvValue(env, "WECOM_SECRET", rec.secret);
    if (allowed.length) env = setEnvValue(env, "WECOM_ALLOWED_USERS", allowed.join(","));
    restoreConfigCreds("wecom", cfg);
    const extra = (cfg.extra && typeof cfg.extra === "object") ? cfg.extra : {};
    cfg.extra = { ...extra, bot_id: rec.bot_id, secret: rec.secret };
    if (allowed.length) setChannelBehavior(cfg, { path: "allow_from" }, allowed);
    cfg.enabled = true;
    cfg.updated_at = Date.now();
    commitChannel("wecom", cfg, env);
    rec.applied_at = Date.now();
    return jsonRes({ ok: true, bot_id: rec.bot_id, already_applied: false, needs_restart: true });
  } catch (e) {
    return jsonRes({ ok: false, error: e.message }, 500);
  }
}

/**
 * WhatsApp 扫码：启动配对
 * GET /api/channels/whatsapp/qr?mode=bot|self-chat
 */
export async function handleWhatsAppQr(mode, { signal } = {}) {
  try {
    const validMode = ["bot", "self-chat"].includes(mode) ? mode : "self-chat";
    if (!resolvedNodeBin) return jsonRes({ ok: false, error: "未找到 Node.js，无法启动 WhatsApp bridge" }, 500);
    const pairingId = randomBytes(16).toString("hex");
    const sessionDir = `${DATA_DIR}/whatsapp/session/${pairingId}`;
    const expiresTs = Date.now() + WHATSAPP_ONBOARDING_TTL;
    // 如果已有 creds.json，视为已配对
    if (existsSync(`${sessionDir}/creds.json`)) {
      _pruneWhatsAppPairings();
      _whatsappPairings.set(pairingId, { proc: null, sessionDir, status: "connected", qr_payload: "", mode: validMode, account_id: null, account_name: null, account_phone: null, error: null, expires_at_ts: expiresTs });
      return jsonRes({ ok: true, pairing_id: pairingId, status: "connected" });
    }
    const job = await _spawnWhatsAppPairing(sessionDir, validMode, signal);
    const proc = job.child;
    _pruneWhatsAppPairings();
    _whatsappPairings.set(pairingId, { proc, done: job.done, sessionDir, status: "starting", qr_payload: "", mode: validMode, account_id: null, account_name: null, account_phone: null, error: null, expires_at_ts: Date.now() + WHATSAPP_ONBOARDING_TTL });
    _watchWhatsAppPairing(pairingId, job);
    // 等待一小段时间让 QR 出来
    let initialQr = "";
    for (let i = 0; i < 30 && !initialQr; i++) {
      await new Promise(r => setTimeout(r, 200));
      const rec = _whatsappPairings.get(pairingId);
      initialQr = rec?.qr_payload || "";
      if (!rec || ["connected", "error", "expired", "cancelled"].includes(rec.status)) break;
    }
    const rec = _whatsappPairings.get(pairingId);
    return jsonRes({ ok: true, pairing_id: pairingId, status: rec?.status || "cancelled", qr_payload: initialQr, error: rec?.error || null });
  } catch (e) {
    return jsonRes({ ok: false, error: e.message === WHATSAPP_NETWORK_REQUIRED ? WHATSAPP_NETWORK_REQUIRED : "无法启动 WhatsApp 配对，请检查依赖与统一代理配置" }, 500);
  }
}

/**
 * WhatsApp 扫码：轮询状态
 * GET /api/channels/whatsapp/qr/status?pairing_id=...
 */
export function handleWhatsAppQrStatus(pairingId) {
  if (!pairingId) return jsonRes({ ok: false, error: "缺少 pairing_id" }, 400);
  _pruneWhatsAppPairings();
  const rec = _whatsappPairings.get(pairingId);
  if (!rec) return jsonRes({ ok: false, error: "配对会话不存在或已过期" }, 404);
  if (rec.status === "expired") return jsonRes({ ok: false, error: rec.error || "二维码已过期" }, 410);
  return jsonRes({
    ok: true, status: rec.status, qr_payload: rec.qr_payload,
    account_id: rec.account_id, account_name: rec.account_name, account_phone: rec.account_phone,
    error: rec.error,
  });
}

/**
 * WhatsApp 扫码：应用凭证
 * POST /api/channels/whatsapp/qr/apply  body: {pairing_id, allowed_users?}
 */
export async function handleWhatsAppQrApply(body) {
  try {
    const pairingId = String(body.pairing_id || "").trim();
    if (!pairingId) return jsonRes({ ok: false, error: "缺少 pairing_id" }, 400);
    _pruneWhatsAppPairings();
    const rec = _whatsappPairings.get(pairingId);
    if (!rec) return jsonRes({ ok: false, error: "配对会话不存在或已过期" }, 404);
    if (rec.status !== "connected") return jsonRes({ ok: false, error: "WhatsApp 尚未配对完成" }, 409);
    if (rec.applied_at) return jsonRes({ ok: true, already_applied: true });
    if (rec.applying) return jsonRes({ ok: false, error: "WhatsApp 会话正在交接，请稍后重试" }, 409);
    const allowedUsers = _normalizeWhatsAppAllowedUsers(body.allowed_users != null ? body.allowed_users : (rec.account_phone || ""));
    const cfg = readPlatformConfig("whatsapp");
    let env = configBases.get(cfg).env;
    const mergedAllowed = [...new Set([...channelAllowedUsers("whatsapp", cfg), ...channelList(allowedUsers)])];
    // 清除本渠道遗留的 #_# 停用行后写入新凭证
    env = enableEnvKeys(channelEnvKeys("whatsapp", CHANNEL_DEFS.whatsapp), env);
    env = setEnvValue(env, "WHATSAPP_MODE", rec.mode || "self-chat");
    if (!cfg.dm_policy && !cfg.extra?.dm_policy && !configBases.get(cfg).values.WHATSAPP_DM_POLICY) env = setEnvValue(env, "WHATSAPP_DM_POLICY", "pairing");
    if (mergedAllowed.length) env = setEnvValue(env, "WHATSAPP_ALLOWED_USERS", mergedAllowed.join(","));
    env = setEnvValue(env, "WHATSAPP_ENABLED", "true");
    restoreConfigCreds("whatsapp", cfg);
    cfg.enabled = true;
    cfg.extra = { ...cfg.extra, session_path: rec.sessionDir, mode: rec.mode || "self-chat" };
    setChannelBehavior(cfg, { path: "allow_from" }, mergedAllowed);
    cfg.updated_at = Date.now();
    commitChannel("whatsapp", cfg, env);
    rec.applying = true;
    _terminateProc(rec.proc);
    if (rec.done) await rec.done.catch(() => {});
    rec.applied_at = Date.now();
    rec.applying = false;
    return jsonRes({ ok: true, account_id: rec.account_id, account_name: rec.account_name, needs_restart: true });
  } catch (e) {
    return jsonRes({ ok: false, error: e.message }, 500);
  }
}
