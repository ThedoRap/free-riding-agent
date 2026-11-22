import { createHttpServer } from "../server/http-server.js";
import { loadDynamicModels } from "../models/catalog.js";
import { ensureKeylessAccounts } from "../accounts/keyless.js";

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

  // 优雅退出（SIGINT/SIGTERM）
  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    stdout(`收到 ${signal}，正在关闭…`);
    instance.server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  return new Promise(() => {}); // 挂起直至信号
}
