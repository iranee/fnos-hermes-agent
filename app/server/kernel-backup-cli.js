import { requestKernelControl } from "./kernel-control-socket.js";

const HELP = `用法：
  hermes fnos-backup create --yes
  hermes fnos-backup status
  hermes fnos-backup list
  hermes fnos-backup --help

create 经应用后台创建官方备份，保存到共享备份目录的年/月子目录。
--yes 明确授权本次备份；返回任务编号仅表示已受理，用 status 核实最终结果。
status、list 只读，均输出 JSON；连接中断或超时先查询状态，不自动重试创建。
仅使用运行中应用的私有控制通道，不需要飞牛登录令牌，也不开放网络端口。
不支持恢复、删除、重建或解除暂停；恢复须在管理面板人工选择并确认。
此命令不替换官方 hermes backup / import，不支持其他配置档案或自选目录。
`;

export async function runKernelBackupCli(args, { varDir, request = requestKernelControl,
  stdout = process.stdout, stderr = process.stderr } = {}) {
  if (args.length === 0 || args.length === 1 && ["--help", "-h"].includes(args[0])) {
    stdout.write(HELP); return 0;
  }
  const command = args[0];
  if (!(command === "create" && args.length === 2 && args[1] === "--yes" ||
      ["status", "list"].includes(command) && args.length === 1)) {
    stderr.write("只支持 create --yes、status 或 list；恢复请在管理面板手动操作。\n"); return 2;
  }
  try {
    const result = await request({ varDir, pathname: "/api/backup/" + command, timeoutMs: 30000,
      ...(command === "create" ? { body: { confirm: true } } : {}) });
    if (!result || result.ok !== true ||
        (command === "create" && (typeof result.id !== "string" || !result.id)) ||
        (command === "list" && !Array.isArray(result.backups)) ||
        (command === "status" && (typeof result.busy !== "boolean" || !Object.hasOwn(result, "job")))) {
      throw new Error("应用响应无效，请先查询备份状态，不要重复提交");
    }
    stdout.write(JSON.stringify(result) + "\n");
    return 0;
  } catch (error) {
    const message = error.code === "ETIMEDOUT" ? "请求超时，备份可能已受理" :
      error.statusCode ? `HTTP ${error.statusCode}：${error.message}` : "无法完成备份请求，请确认应用已启动且使用应用账户";
    stderr.write(`${message}；请运行 hermes fnos-backup status 核实，未自动重试。\n`);
    return 1;
  }
}
