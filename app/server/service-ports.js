import net from "node:net";
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";

export const SERVICE_PORTS = { gateway: 8642, webapp: 9120 };
const alternatives = { gateway: 28642, webapp: 29120 };
const names = Object.keys(SERVICE_PORTS);

export function validPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function addressInUse(value) {
  return value?.code === "EADDRINUSE" || /EADDRINUSE|address already in use|port \d+ already in use/i.test(String(value?.message || value || ""));
}

export function portAvailable(port, host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", error => {
      if (error.code === "EADDRINUSE") resolve(false);
      else if (error.code === "EADDRNOTAVAIL") resolve(true);
      else reject(error);
    });
    server.listen({ port, host: host === "localhost" ? "127.0.0.1" : host, exclusive: true }, () => {
      server.close(error => error ? reject(error) : resolve(true));
    });
  });
}

export function createServicePorts({ varDir, env = process.env, log = () => {}, available = portAvailable }) {
  const file = `${varDir}/service-ports.json`;
  const requested = {}, selected = {}, confirmed = {}, changes = {};
  for (const name of names) {
    const value = env[`${name.toUpperCase()}_PORT`];
    if (value !== undefined && value !== "") {
      if (!/^[1-9]\d{0,4}$/.test(String(value)) || !validPort(Number(value))) throw new Error(`Invalid ${name.toUpperCase()}_PORT`);
      requested[name] = Number(value);
    }
    selected[name] = requested[name] || SERVICE_PORTS[name];
  }
  try {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (!saved || saved.version !== 1 || !saved.ports || typeof saved.ports !== "object") throw new Error("Invalid service port record");
    for (const name of names) {
      const entry = saved.ports[name];
      if (entry === undefined) continue;
      if (!entry || !validPort(entry.port) || !validPort(entry.preferred) || (entry.previous !== undefined && !validPort(entry.previous))) throw new Error("Invalid service port record");
      confirmed[name] = entry;
      if (!requested[name] || requested[name] === entry.preferred) selected[name] = entry.port;
      if (entry.previous !== undefined) changes[name] = { from: entry.previous, to: entry.port };
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error(`无法读取服务端口记录：${error.message}`);
  }
  let queue = Promise.resolve();
  function get(name) {
    if (!names.includes(name)) throw new Error("Unknown service port");
    return selected[name];
  }
  function save() {
    mkdirSync(varDir, { recursive: true });
    const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, ports: confirmed }), { flag: "wx", mode: 0o600 });
      renameSync(temporary, file);
    } finally {
      try { unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  const preferences = {}, reservations = new Set();
  function adopt(name, port) {
    get(name);
    if (!validPort(port)) throw new Error(`Invalid ${name} listener port`);
    selected[name] = port;
    reservations.delete(name);
    if (changes[name] && changes[name].to !== port) delete changes[name];
  }
  function confirm(name, port = get(name)) {
    adopt(name, port);
    const preferred = requested[name] || preferences[name] || confirmed[name]?.preferred || SERVICE_PORTS[name];
    const previous = changes[name]?.from;
    const entry = { port, preferred, ...(previous && previous !== port ? { previous } : {}) };
    if (JSON.stringify(confirmed[name]) === JSON.stringify(entry)) return;
    const before = confirmed[name];
    confirmed[name] = entry;
    try { save(); }
    catch (error) {
      if (before) confirmed[name] = before;
      else delete confirmed[name];
      throw error;
    }
    if (previous && previous !== port) {
      log(`[ports] ${name} 端口 ${previous} 已被占用，已切换到 ${port}${name === "webapp" ? "；外部访问请使用面板显示的新地址" : ""}`);
    } else if (before && before.port !== port && port === preferred) {
      log(`[ports] ${name} 端口 ${port} 可用，已从 ${before.port} 换回`);
    }
  }
  function choose(name, { host = "127.0.0.1", exclude = [] } = {}) {
    const run = queue.then(async () => {
      get(name);
      // 每次启动先试默认端口（或环境变量指定的端口），空出来就换回去。
      const preference = requested[name] || SERVICE_PORTS[name];
      const saved = confirmed[name];
      preferences[name] = preference;
      const occupied = new Set(exclude);
      // 历史端口不占位；真实监听由探测确认，尚未启动的选择临时预留。
      for (const other of reservations) if (other !== name) occupied.add(selected[other]);
      const candidates = [preference, ...(saved ? [saved.port] : []), alternatives[name]];
      for (let index = 1; index <= 32; index++) candidates.push(alternatives[name] + index);
      const hosts = new Set([host]);
      if (!["127.0.0.1", "localhost", "0.0.0.0", "::", "::1"].includes(host)) hosts.add("127.0.0.1");
      for (const candidate of new Set(candidates)) {
        if (!validPort(candidate) || occupied.has(candidate)) continue;
        let free = true;
        for (const address of hosts) if (!await available(candidate, address)) { free = false; break; }
        if (!free) continue;
        selected[name] = candidate;
        reservations.add(name);
        if (candidate !== preference) changes[name] = { from: preference, to: candidate };
        else delete changes[name];
        return candidate;
      }
      throw new Error(`${name} 没有可用端口，请释放占用后重试`);
    });
    queue = run.catch(() => {});
    return run;
  }
  return { get, adopt, choose, confirm, change: name => changes[name] && confirmed[name]?.port === selected[name] ? { ...changes[name] } : null };
}
