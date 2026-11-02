import { safeFetch } from "../net/safe-fetch.js";

/**
 * 部署适配器公共设施（设计 §5.0 / §8.1）：
 * - step 事件发射器（固定枚举 name、seq 自增、detail 脱敏、回调异常不中断部署）
 * - DeployError
 * - 可注入轮询循环（sleepFn + deadlineMs；不用 node:test mock.timers）
 */

export class DeployError extends Error {
  constructor(platform, message, { status = null } = {}) {
    super(message);
    this.name = "DeployError";
    this.platform = platform;
    this.status = status;
    this.code = "deploy_failed";
  }
}

/**
 * 创建 step 事件发射器。事件 schema 与 /api/relays/deploy-events 的 SSE 事件一致：
 * { type:"step", seq, name, status:"running"|"done"|"warn"|"failed", detail }
 * - seq 从 1 起按发射顺序自增；
 * - 回调抛异常捕获忽略（不得中断部署）；
 * - detail 由调用方给中文短文案（调用点禁止传凭据）。
 */
export function createStepEmitter(onEvent) {
  let seq = 0;
  return function emit(name, status, detail = "") {
    if (!onEvent) return;
    const event = { type: "step", seq: ++seq, name, status, detail: String(detail || "") };
    try {
      onEvent(event);
    } catch {
      // 回调异常不中断部署（§5.0）
    }
  };
}

export const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 轮询循环：fn 返回 { done, value } 或抛错；deadline 到期抛 DeployError("timeout")。
 * 仅 GET 类轮询允许 1 次重试（§8.1 重试边界）——由调用方决定。
 */
export async function pollUntil({ platform, intervalMs, deadlineMs, sleepFn = defaultSleep, fn }) {
  const start = Date.now();
  let first = true;
  while (true) {
    if (Date.now() - start > deadlineMs) {
      throw new DeployError(platform, "轮询超时", { status: "timeout" });
    }
    const result = await fn({ first });
    first = false;
    if (result.done) return result.value;
    await sleepFn(intervalMs);
  }
}

/** 带校验的出站 fetch（部署 API 固定直连——§7.6；不注册为中继通道） */
export function deployFetch(url, init) {
  return safeFetch(url, init);
}

/** 归一化平台错误体为安全消息（不回显请求体全文，只取平台 message 字段并 redact 长度） */
export async function platformErrorMessage(response, fallback) {
  try {
    const body = await response.json();
    const msg =
      body?.errors?.[0]?.message || // cloudflare
      body?.error?.message || // vercel
      body?.message ||
      body?.msg ||
      null;
    if (typeof msg === "string" && msg.length > 0) {
      return msg.slice(0, 200);
    }
  } catch {
    // 非 JSON 体
  }
  return fallback;
}
