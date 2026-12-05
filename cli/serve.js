import { createHttpServer } from "../server/http-server.js";
import { loadDynamicModels } from "../models/catalog.js";
import { ensureKeylessAccounts } from "../accounts/keyless.js";
import { createShutdown } from "./shutdown.js";

/**
 * serve 子命令（设计 §3.6）：组装 gateway/ + server/，生命周期管理。
 * 单进程单 http.Server：/（管理台）+ /api/* + /v1/*（入站代理）。
 */

export function parseServeFlags(args) {
  const flags = { port: null, host: null, relay: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port" && args[i + 1]) flags.port = Number(args[i + 1]);
    else if (args[i] === "--host" && args[i + 1]) flags.host = args[i + 1];
    else if (args[i] === "--relay" && args[i + 1]) flags.relay = args[i + 1];
  }
  return flags;
}

/**
 * 关闭时要 flush 的写入器（**数组顺序即执行顺序**）。
 *
 * 顺序理由：请求日志压实只等「已经登记」的后台任务（不新起重活），且它会重写
 * 日志分片，所以排在最前；daily-stats / credit-daily 是本进程攒下的增量，随后。
 *
 * 导出是为了让测试能钉住顺序与「真的是这三个」——`createShutdown` 只消费 `.flush`，
 * 运行时行为与直接把三个匿名函数写进 `flushers` 完全一致。
 */
export const SHUTDOWN_FLUSHERS = [
  {
    name: "request-log-compaction",
    flush: async () => {
      const { flushRequestLogCompaction } = await import("../gateway/request-log.js");
      await flushRequestLogCompaction();
    },
  },
  {
    name: "daily-stats",
    flush: async () => {
      const { flushDailyStats } = await import("../gateway/daily-stats.js");
      await flushDailyStats();
    },
  },
  {
    name: "credit-daily",
    flush: async () => {
      const { flushCreditDaily } = await import("../store/credit-daily-store.js");
      await flushCreditDaily();
    },
  },
  {
    // ★ 2026-12-05（审查 P0-2）：StepCode 活动场次盯守的定时器必须随进程关停清掉。
    //   句柄都 unref()，不清也不会吊住进程，但已挂的场次定时器会丢失、
    //   在途抢领被硬切（inFlight 不释放）。放在最后：它是纯内存清理，
    //   不涉及落盘，先让写入器刷完再清。
    name: "stepcode-eggs-scheduler",
    flush: async () => {
      const { stopStepcodeEggsScheduler } = await import("../server/services/tasks-service.js");
      stopStepcodeEggsScheduler();
    },
  },
];

export async function runServe(args, { stdout, stderr }) {
  const flags = parseServeFlags(args);
  const port = flags.port || Number(process.env.PORT) || 8787;
  const host = flags.host || process.env.HOST || "127.0.0.1";

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    stderr("--port 须为 1–65535 的整数");
    return 2;
  }
  if (host.includes("/")) {
    stderr("--host 须为合法 IP 或主机名");
    return 2;
  }

  await loadDynamicModels();
  // 免密钥渠道（Kilo 免费池 / OpenCode Zen 匿名车道）没有真实账号，
  // 但调度层按账号轮转 —— 这里补占位账号，让它们能被模型页列出与被请求选中。
  // 失败只记日志不阻断启动：免费渠道是额外能力，不是启动前提。
  {
    const keyless = await ensureKeylessAccounts().catch((err) => ({
      added: [],
      kept: [],
      errors: [String(err?.message || err)],
    }));
    if (keyless.added.length) stdout(`免密钥渠道已就绪：${keyless.added.join(" · ")}`);
    for (const message of keyless.errors) stderr(`免密钥渠道自举失败：${message}`);
  }
  const instance = createHttpServer({ port, host });

  await new Promise((resolve, reject) => {
    instance.server.once("error", reject);
    instance.server.listen(port, host, resolve);
  });

  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    stdout("警告：已绑定非回环地址，请确认已配置 GATEWAY_API_KEY");
  }

  stdout(`网关已启动：http://${host}:${port}`);
  stdout(`管理台：http://${host}:${port}/`);
  stdout(`入站端点：http://${host}:${port}/v1/chat/completions`);
  // 生图 / 搜索复用自定义渠道（kind=image / search），启动时一并列出便于发现
  stdout(`           http://${host}:${port}/v1/images/generations · /v1/search`);
  stdout(`中继模式：${flags.relay ? `relay ${flags.relay}` : "direct（可用 --relay 或 CODEBUDDY_RELAY 切换）"}`);

  // 优雅退出（SIGINT/SIGTERM）：先 flush 节流写入器，再关服务器，再退出。
  // 强退定时器在 flush 之前就起（flush 卡住也能退）；flush 失败不阻止关闭。
  // 写入器与顺序见 SHUTDOWN_FLUSHERS（导出以便测试钉住顺序）。
  const { shutdown } = createShutdown({
    server: instance.server,
    flushers: SHUTDOWN_FLUSHERS.map((entry) => entry.flush),
    forceExitMs: 10_000,
    log: stdout,
  });
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  return new Promise(() => {}); // 挂起直至信号
}
