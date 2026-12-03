import { requestKernelControl } from "./kernel-control-socket.js";

const WAIT_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const WAIT_TIMEOUT_MESSAGE = "等待备份结果已达 2 小时，无法核实任务最终结果";
const POLL_INTERVAL_MS = 3000;
const HELP = `用法：
  hermes fnos-backup create --yes [--keep N] [--wait]
  hermes fnos-backup status
  hermes fnos-backup list
  hermes fnos-backup --help

create 经应用后台热备份本机私有数据，不停止网关（gateway）；ZIP 保存到共享备份目录的年/月子目录。
--yes 明确授权本次备份；各选项可交换顺序，不允许重复或未知选项。
默认全部保留，不删除备份。显式 --keep N 才在新包完整验证成功后，
由后台在同一任务锁内保留最新 N 份新格式普通数据备份；不清理旧格式、保险备份、
历史归档、未知格式或其他 ZIP。N 须为 1 至 100000 的十进制正整数，不带符号、小数或前导零。
默认返回任务编号仅表示已受理，用 status 核实最终结果。
--wait 先输出 JSON 受理编号，再每隔至少 3 秒查询该任务，最长等待 2 小时；
最终输出成功或失败 JSON，成功退出码为 0，失败或无法核实为 1，参数错误为 2。
可交由 Hermes 自身定时任务设置调用周期和 --keep 保留份数，本命令不新建宿主定时任务或自动排程。
Hermes 终端或定时脚本建议用 "$APP_DIR/bin/hermes" fnos-backup create --yes --keep 7 --wait，
明确调用应用入口，避免激活其他虚拟环境后误用官方同名命令；保留份数由你指定。
--wait 的等待进程须有足够运行时限；若被 Hermes 终端或定时脚本超时结束，
后台备份可能仍在进行，应先用 status 查询，不要重复创建。
status、list 只读，均输出 JSON；连接中断或超时先查询状态，不自动重试创建。
仅使用运行中应用的私有控制通道，不需要凭据或飞牛登录令牌，也不开放网络端口。
不支持恢复、删除单档、重建或解除暂停；恢复须在管理面板人工选择并确认。
此命令不替换官方 hermes backup / import，不支持其他配置档案或自选目录。
`;

export async function runKernelBackupCli(args, { varDir, request = requestKernelControl,
  stdout = process.stdout, stderr = process.stderr,
  sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  now = () => performance.now() } = {}) {
  if (args.length === 0 || args.length === 1 && ["--help", "-h"].includes(args[0])) {
    stdout.write(HELP); return 0;
  }
  const command = args[0];
  const flags = new Set();
  let keep, valid = true;
  if (command === "create") {
    for (let i = 1; i < args.length; i++) {
      const flag = args[i];
      if (!["--yes", "--keep", "--wait"].includes(flag) || flags.has(flag)) { valid = false; break; }
      flags.add(flag);
      if (flag === "--keep") {
        const value = args[++i];
        if (typeof value !== "string" || !/^[1-9][0-9]{0,5}$/.test(value) || Number(value) > 100000) {
          valid = false; break;
        }
        keep = Number(value);
      }
    }
    valid &&= flags.has("--yes");
  } else valid = ["status", "list"].includes(command) && args.length === 1;
  if (!valid) {
    stderr.write("只支持 create --yes [--keep N] [--wait]、status 或 list；选项不得重复，N 须为 1 至 100000 的十进制正整数；恢复请在管理面板手动操作。\n");
    return 2;
  }
  const wait = command === "create" && flags.has("--wait");
  let acceptedId, deadline;
  try {
    if (wait) deadline = now() + WAIT_TIMEOUT_MS;
    const result = await request({ varDir, pathname: "/api/backup/" + command, timeoutMs: 30000,
      ...(command === "create" ? { body: { confirm: true, ...(keep === undefined ? {} : { keep }) } } : {}) });
    if (!result || result.ok !== true ||
        (command === "create" && (typeof result.id !== "string" || !result.id)) ||
        (command === "list" && !Array.isArray(result.backups)) ||
        (command === "status" && (typeof result.busy !== "boolean" || !Object.hasOwn(result, "job")))) {
      throw new Error("应用响应无效，请先查询备份状态，不要重复提交");
    }
    stdout.write(JSON.stringify(result) + "\n");
    if (!wait) return 0;
    acceptedId = result.id;
    const waitError = (message, code = "WAIT_UNVERIFIED") => Object.assign(new Error(message), { code });
    const timedOut = () => waitError(WAIT_TIMEOUT_MESSAGE, "WAIT_TIMEOUT");
    const checkDeadline = () => {
      const remaining = deadline - now();
      if (remaining <= 0) throw timedOut();
      return remaining;
    };
    for (;;) {
      const remaining = checkDeadline();
      await sleep(Math.min(POLL_INTERVAL_MS, Math.ceil(remaining)));
      // 不在最后一个不足轮询间隔的窗口内额外发送查询。
      if (remaining <= POLL_INTERVAL_MS) throw timedOut();
      const status = await request({ varDir, pathname: "/api/backup/status", timeoutMs: Math.min(30000, Math.ceil(checkDeadline())) });
      checkDeadline();
      if (!status || status.ok !== true || typeof status.busy !== "boolean" || !Object.hasOwn(status, "job")) {
        throw waitError("应用状态响应无效，无法核实已受理任务的最终结果");
      }
      if (!status.job || status.job.id !== acceptedId) {
        throw waitError("观测到任务编号变更或任务记录缺失，无法核实已受理任务；不会认定其他任务的结果");
      }
      if (!["running", "succeeded", "failed", "interrupted"].includes(status.job.state)) {
        throw waitError("任务状态未知，无法核实已受理任务的最终结果");
      }
      if (status.job.state === "running" || status.job.state === "succeeded" && status.busy) continue;
      if (status.job.state === "succeeded" && (status.recoveryRequired || status.persistenceError)) {
        throw waitError("任务收尾或持久状态尚未确认，无法核实备份成功");
      }
      const succeeded = status.job.state === "succeeded";
      stdout.write(JSON.stringify({ ...status, ok: succeeded, id: acceptedId }) + "\n");
      if (!succeeded) stderr.write(`备份任务未成功（${status.job.state}）；请运行 hermes fnos-backup status 核实，未自动重试。\n`);
      return succeeded ? 0 : 1;
    }
  } catch (error) {
    const waitError = ["WAIT_TIMEOUT", "WAIT_UNVERIFIED"].includes(error.code);
    const message = waitError ? error.message : error.code === "ETIMEDOUT" ? "请求超时，备份可能已受理" :
      error.statusCode ? `HTTP ${error.statusCode}：${error.message}` : "无法完成备份请求，请确认应用已启动且使用应用账户";
    let detail = message;
    if (acceptedId) {
      const timedOut = error.code === "WAIT_TIMEOUT" || (!waitError && now() >= deadline);
      if (timedOut) detail = WAIT_TIMEOUT_MESSAGE;
      else if (!waitError) {
        const reason = error.code === "ETIMEDOUT" ? "超时" : error.statusCode ? `失败（${message}）` : "连接失败";
        detail = `状态查询${reason}，无法核实已受理任务的最终结果`;
      }
      stdout.write(JSON.stringify({ ok: false, id: acceptedId, error: detail,
        code: timedOut ? "WAIT_TIMEOUT" : waitError ? error.code : "WAIT_QUERY_FAILED" }) + "\n");
    }
    stderr.write(`${detail}；请运行 hermes fnos-backup status 核实，未自动重试。\n`);
    return 1;
  }
}
