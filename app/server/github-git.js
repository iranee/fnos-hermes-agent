// Task-local Git entry point. Never persist rewrites or export them via GIT_CONFIG_*.
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { constants as osConstants } from "node:os";

const OFFICIAL = "https://github.com/NousResearch/hermes-agent";
const NETWORK = new Set(["clone", "fetch", "pull", "ls-remote"]);
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];
const publicUrl = value => value === OFFICIAL || value === `${OFFICIAL}.git`;

function realGit(env) {
  const self = statSync(fileURLToPath(new URL("../bin/git", import.meta.url)));
  for (const directory of (env.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(path.delimiter)) {
    const candidate = path.resolve(directory || ".", "git");
    try {
      const info = statSync(candidate);
      if (!info.isFile() || (info.dev === self.dev && info.ino === self.ino)) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* Missing/non-executable PATH entries are not candidates. */ }
  }
  return null;
}

function prefixFrom(env) {
  if (env.FNOS_GITHUB_ACCELERATOR_GIT !== "1") return null;
  const value = env.FNOS_GITHUB_ACCELERATOR;
  if (!value || /[\s\\\x00-\x1f\x7f]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash || /[?#=]/.test(value)) return null;
    return `${url.href.replace(/\/+$/, "")}/`;
  } catch { return null; }
}

function configArgument(text, index, length, env, fromEnvironment = false) {
  const equals = text.indexOf("=");
  const key = equals < 0 ? text : text.slice(0, equals);
  if (!key.includes(".") || /[\0\r\n]/.test(key)) return null;
  const value = equals < 0 ? "true" : text.slice(equals + 1);
  if (fromEnvironment && (equals < 0 || !Object.hasOwn(env, value))) return null;
  return { index, length, key, value: fromEnvironment ? env[value] : value,
    envName: fromEnvironment ? value : null };
}

const GLOBAL_FLAGS = new Set(["--bare", "--no-pager", "--paginate", "-p", "-P", "--no-replace-objects",
  "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs", "--no-optional-locks", "--no-lazy-fetch"]);
const GLOBAL_VALUES = new Set(["--git-dir", "--work-tree", "--namespace", "--super-prefix"]);

function invocation(argv, env) {
  const configs = [];
  let i = 0;
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("-")) break;
    if (arg === "-c" || arg.startsWith("--config-env=")) {
      const separate = arg === "-c";
      const text = separate ? argv[i + 1] : arg.startsWith("--config-env=") ? arg.slice(13) : arg.slice(2);
      if (text === undefined) return null;
      const config = configArgument(text, i, separate ? 2 : 1, env, arg.startsWith("--config-env="));
      if (!config) return null;
      configs.push(config);
      if (separate) i++;
    } else if (arg === "-C" || GLOBAL_VALUES.has(arg)) {
      if (argv[++i] === undefined) return null;
    } else if (GLOBAL_FLAGS.has(arg) ||
        [...GLOBAL_VALUES, "--exec-path"].some(key => arg.startsWith(`${key}=`))) {
      continue;
    } else return null; // Includes informational options: --help, --version, --exec-path.
  }
  if (!NETWORK.has(argv[i])) return null;
  return { command: argv[i], commandIndex: i, configs, globals: argv.slice(0, i) };
}

const FETCH_VALUES = ["--depth", "--deepen", "--shallow-since", "--shallow-exclude", "--filter", "--refmap",
  "--jobs", "-j", "--upload-pack", "--server-option", "-o", "--negotiation-tip"];
const FETCH_FLAGS = ["--quiet", "-q", "--verbose", "-v", "--append", "-a", "--tags", "-t", "--no-tags", "-n",
  "--force", "-f", "--keep", "-k", "--update-head-ok", "-u", "--prune", "-p", "--no-prune", "--prune-tags", "-P",
  "--no-prune-tags", "--progress", "--no-progress", "--unshallow", "--update-shallow", "--atomic", "--dry-run",
  "--write-fetch-head", "--no-write-fetch-head", "--no-auto-maintenance", "--no-auto-gc", "--no-all", "--prefetch",
  "--refetch", "--show-forced-updates", "--no-show-forced-updates", "--negotiate-only", "--stdin"];
const PULL_FLAGS = ["--rebase", "-r", "--no-rebase", "--ff", "--no-ff", "--ff-only", "--squash", "--no-squash",
  "--commit", "--no-commit", "--edit", "-e", "--no-edit", "--signoff", "--no-signoff", "--log", "--no-log",
  "--stat", "--no-stat", "--summary", "--no-summary", "--autostash", "--no-autostash", "--verify", "--no-verify",
  "--verify-signatures", "--no-verify-signatures", "--allow-unrelated-histories", "--no-gpg-sign"];
const CLONE_VALUES = ["--depth", "--shallow-since", "--shallow-exclude", "--filter", "--branch", "-b", "--origin", "-o",
  "--reference", "--reference-if-able", "--separate-git-dir", "--jobs", "-j", "--upload-pack", "-u",
  "--server-option", "--revision"];
const CLONE_FLAGS = ["--quiet", "-q", "--verbose", "-v", "--progress", "--no-checkout", "-n", "--bare", "--mirror",
  "--local", "-l", "--no-local", "--shared", "-s", "--no-hardlinks", "--single-branch", "--no-single-branch",
  "--no-tags", "--tags", "--dissociate", "--sparse", "--reject-shallow", "--no-reject-shallow"];

function networkArguments(parsed, argv, env) {
  const { command } = parsed;
  const values = new Set(command === "clone" ? CLONE_VALUES : command === "ls-remote" ?
    ["--upload-pack", "-u", "--server-option", "-o", "--sort"] : [...FETCH_VALUES,
      ...(command === "pull" ? ["--strategy", "-s", "--strategy-option", "-X", "--cleanup"] : [])]);
  const flags = new Set(command === "clone" ? CLONE_FLAGS : command === "ls-remote" ?
    ["--quiet", "-q", "--heads", "-h", "--branches", "--tags", "-t", "--refs", "--exit-code", "--symref"] :
    [...FETCH_FLAGS, ...(command === "pull" ? PULL_FLAGS : [])]);
  const operands = [];
  let literal = false, noRecursion = false;
  const cloneConfigs = [];
  for (let i = parsed.commandIndex + 1; i < argv.length; i++) {
    const arg = argv[i];
    if (literal || !arg.startsWith("-") || arg === "-") { operands.push(arg); continue; }
    if (arg === "--") { literal = true; continue; }
    if (command === "clone" && (arg === "-c" || arg === "--config" || arg.startsWith("-c") || arg.startsWith("--config="))) {
      const separate = arg === "-c" || arg === "--config";
      const text = separate ? argv[i + 1] : arg.startsWith("--config=") ? arg.slice(9) : arg.slice(2);
      if (text === undefined) return null;
      const config = configArgument(text, i, separate ? 2 : 1, env);
      if (!config || /^(?:url|remote|include|includeif)\./i.test(config.key)) return null;
      cloneConfigs.push(config);
      if (separate) i++;
      continue;
    }
    if (["fetch", "pull"].includes(command) && ["--no-recurse-submodules", "--recurse-submodules=no", "--recurse-submodules=false"].includes(arg)) {
      noRecursion = true; continue;
    }
    if (flags.has(arg) || (command === "pull" && /^(?:--rebase=|--log=|--gpg-sign(?:=|$)|-S)/.test(arg))) continue;
    const option = arg.split("=", 1)[0];
    if (values.has(option)) {
      if (!arg.includes("=") && argv[++i] === undefined) return null;
      continue;
    }
    if (/^-[^-].+/.test(arg) && values.has(arg.slice(0, 2))) continue;
    if (/^-[qvf]+$/.test(arg) && [...arg.slice(1)].every(flag => flags.has(`-${flag}`))) continue;
    // Multi-remote, recursive and unrecognised syntax stays entirely with system Git.
    return null;
  }
  if (command === "clone" && (operands.length < 1 || operands.length > 2)) return null;
  return { target: operands[0], noRecursion, cloneConfigs };
}

function configEntries(text) {
  return text.split("\0").filter(Boolean).map(entry => {
    const newline = entry.indexOf("\n");
    return newline < 0 ? [entry, "true"] : [entry.slice(0, newline), entry.slice(newline + 1)];
  });
}

function credentialReset(key) {
  const lower = key.toLowerCase();
  if (/^credential(?:\..+)?\.(?:helper|username|password|oauthrefreshtoken)$/.test(lower)) return "";
  if (/^credential(?:\..+)?\.interactive$/.test(lower)) return "false";
  if (/^http(?:\..+)?\.(?:extraheader|cookiefile)$/.test(lower)) return "";
  if (/^http(?:\..+)?\.(?:savecookies|emptyauth)$/.test(lower)) return "false";
  if (lower === "core.askpass") return "/bin/false";
  return null;
}

// Git's old 'key=value' and new 'key'='value' GIT_CONFIG_PARAMETERS forms.
// Do not evaluate shell text, and never discard proxy entries along with credentials.
function parameterWords(text) {
  const words = [];
  let i = 0;
  while (i < text.length) {
    while (text[i] === " ") i++;
    if (i === text.length) break;
    let word = "", quoted = false;
    while (i < text.length && text[i] !== " ") {
      if (text[i] === "'") {
        quoted = true;
        const end = text.indexOf("'", ++i);
        if (end < 0) return null;
        word += text.slice(i, end); i = end + 1;
      } else if (text[i] === "=" && quoted) { word += "="; i++; }
      else if (text[i] === "\\" && ["'", "!"].includes(text[i + 1]) && quoted) { word += text[i + 1]; i += 2; }
      else return null;
    }
    if (!quoted) return null;
    words.push(word);
  }
  return words;
}
const quoteParameter = value => `'${value.replace(/'/g, "'\\''")}'`;

function anonymousEnvironment(env, configs) {
  const clean = { ...env };
  for (const key of Object.keys(clean)) {
    if (/^(?:GH|GITHUB)_.*(?:TOKEN|PASSWORD)$/i.test(key) || /^(?:GIT_ASKPASS|SSH_ASKPASS|SSH_ASKPASS_REQUIRE)$/i.test(key)) delete clean[key];
  }
  for (const config of configs) if (config.envName && credentialReset(config.key) !== null) delete clean[config.envName];
  const count = clean.GIT_CONFIG_COUNT ?? "0";
  if (!/^\d+$/.test(count) || Number(count) > 4096) return null;
  for (let i = 0; i < Number(count); i++) {
    const key = clean[`GIT_CONFIG_KEY_${i}`];
    if (key === undefined || clean[`GIT_CONFIG_VALUE_${i}`] === undefined) return null;
    const reset = credentialReset(key);
    if (reset !== null) clean[`GIT_CONFIG_VALUE_${i}`] = reset;
  }
  if (clean.GIT_CONFIG_PARAMETERS !== undefined) {
    const words = parameterWords(clean.GIT_CONFIG_PARAMETERS);
    if (!words) return null;
    clean.GIT_CONFIG_PARAMETERS = words.map(word => {
      const equals = word.indexOf("=");
      const key = equals < 0 ? word : word.slice(0, equals);
      const reset = credentialReset(key);
      return quoteParameter(reset === null ? word : `${key}=${reset}`);
    }).join(" ");
  }
  clean.GIT_TERMINAL_PROMPT = "0";
  return clean;
}

function sanitizedArguments(argv, configs) {
  const records = new Map(configs.map(config => [config.index, config]));
  const result = [];
  for (let i = 0; i < argv.length; i++) {
    const config = records.get(i);
    const reset = config && credentialReset(config.key);
    if (config && reset !== null) {
      result.push("-c", `${config.key}=${reset}`);
      i += config.length - 1;
    } else result.push(argv[i]);
  }
  return result;
}

async function acceleratedPlan(argv, env, prefix, run) {
  const parsed = invocation(argv, env);
  if (!parsed) return null;
  const network = networkArguments(parsed, argv, env);
  if (!network || (parsed.command === "clone" && !publicUrl(network.target))) return null;
  const configs = [...parsed.configs, ...network.cloneConfigs];
  const probeGlobals = [...parsed.globals, ...network.cloneConfigs.flatMap(({ key, value }) => ["-c", `${key}=${value}`])];
  const listed = await run([...probeGlobals, "config", "--null", "--list"], env, true);
  if (listed.code !== 0) return null;
  const entries = configEntries(listed.stdout);
  // A clone template could introduce credentials or a second remote after this probe.
  if (parsed.command === "clone" && (env.GIT_TEMPLATE_DIR || entries.some(([key]) => key === "init.templatedir"))) return null;
  const all = key => entries.filter(([name]) => name === key).map(([, value]) => value);
  let target = network.target;
  if (parsed.command === "fetch" && !target && all("fetch.all").some(value => !/^(false|no|off|0)$/i.test(value)) &&
      !argv.slice(parsed.commandIndex + 1).includes("--no-all")) return null;
  if (target?.includes(":") && !publicUrl(target)) return null;
  if (!target) {
    const branch = await run([...parsed.globals, "symbolic-ref", "--quiet", "--short", "HEAD"], env, true);
    target = (branch.code === 0 && all(`branch.${branch.stdout.trim()}.remote`).at(-1)) || "origin";
  }
  const urls = all(`remote.${target}.url`);
  if (urls.length ? urls.length !== 1 || !publicUrl(urls[0]) : !publicUrl(target)) return null;
  if (all(`remote.${target}.vcs`).length) return null;
  const resolved = await run([...probeGlobals, "ls-remote", "--get-url", "--", target], env, true);
  if (resolved.code !== 0 || !publicUrl(resolved.stdout.trim())) return null;

  // insteadOf is a prefix rule. Do not let it affect a second, potentially private
  // repository through submodule recursion (including a hermes-agent-* name).
  if (["fetch", "pull"].includes(parsed.command) && !network.noRecursion) {
    if (entries.some(([key, value]) => /^submodule\./i.test(key) ||
        (key.toLowerCase() === "fetch.recursesubmodules" && !/^(?:false|no|off|0)$/i.test(value)))) return null;
    const top = await run([...parsed.globals, "rev-parse", "--show-toplevel"], env, true);
    if (top.code === 0 && existsSync(path.join(top.stdout.trim(), ".gitmodules"))) return null;
  }
  const cleanEnv = anonymousEnvironment(env, configs);
  if (!cleanEnv) return null;
  const args = sanitizedArguments(argv, configs);
  // Sanitizing --config-env may change the number of global arguments.
  const commandIndex = invocation(args, cleanEnv)?.commandIndex;
  if (commandIndex === undefined) return null;
  const overrides = [];
  const resetKeys = new Set(["credential.helper", "credential.username", "credential.interactive", "core.askPass",
    "http.extraHeader", "http.cookieFile", "http.saveCookies", "http.emptyAuth", ...entries.map(([key]) => key)]);
  for (const key of resetKeys) {
    const reset = credentialReset(key);
    if (reset !== null) overrides.push("-c", `${key}=${reset}`);
  }
  const mirror = `${prefix}${OFFICIAL}`;
  // Empty named headers also suppress libcurl-generated .netrc Authorization and cookies.
  for (const suffix of ["", ".git"]) {
    overrides.push("-c", `http.${mirror}${suffix}.extraHeader=`, "-c", `http.${mirror}${suffix}.extraHeader=Authorization:`,
      "-c", `http.${mirror}${suffix}.extraHeader=Cookie:`, "-c", `url.${mirror}${suffix}.insteadOf=${OFFICIAL}${suffix}`);
  }
  args.splice(commandIndex, 0, ...overrides);
  return { args, env: cleanEnv };
}

async function main() {
  const argv = process.argv.slice(2), env = process.env;
  const git = realGit(env);
  if (!git) { console.error("git: system Git executable not found"); process.exitCode = 127; return; }
  let child = null, cancelled = null;
  const handlers = new Map(SIGNALS.map(signal => [signal, () => {
    if (cancelled) return;
    cancelled = signal;
    child?.kill(signal);
  }]));
  for (const [signal, handler] of handlers) process.on(signal, handler);
  const run = (args, childEnv, capture = false) => new Promise(resolve => {
    if (cancelled) { resolve({ code: null, signal: cancelled }); return; }
    child = spawn(git, args, { env: childEnv, stdio: capture ? ["ignore", "pipe", "ignore"] : "inherit", detached: false });
    let stdout = "", overflow = false, errorCode;
    if (capture) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", chunk => {
        if (overflow) return;
        stdout += chunk;
        if (stdout.length > 4 * 1024 * 1024) { overflow = true; stdout = ""; child.kill("SIGTERM"); }
      });
    }
    child.once("error", error => { errorCode = error.code === "ENOENT" ? 127 : 126; });
    child.once("close", (code, signal) => {
      child = null;
      if (signal && !overflow) cancelled ||= signal;
      resolve({ code: overflow ? 1 : errorCode ?? code, signal, stdout });
    });
  });
  let result;
  try {
    const prefix = prefixFrom(env);
    const plan = prefix ? await acceleratedPlan(argv, env, prefix, run) : null;
    result = await run(plan?.args ?? argv, plan?.env ?? env);
  } catch {
    console.error("git: task-local Git wrapper failed");
    result = { code: 1 };
  } finally {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  }
  const signal = cancelled || result.signal;
  if (signal) {
    process.exitCode = 128 + (osConstants.signals[signal] || 1);
    process.kill(process.pid, signal);
  } else process.exitCode = result.code ?? 1;
}

await main();
