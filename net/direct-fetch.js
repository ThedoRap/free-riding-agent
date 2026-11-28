import { safeFetch } from "./safe-fetch.js";
import { currentLoginFetch } from "./login-scope.js";
import { currentUpstreamFetch, currentUpstreamSignal } from "./relay-scope.js";

function withScopedSignal(init, scopeSignal) {
  if (!scopeSignal) return init;
  const callerSignal = init?.signal;
  if (!callerSignal) return { ...init, signal: scopeSignal };
  if (callerSignal === scopeSignal) return init;
  return { ...init, signal: AbortSignal.any([callerSignal, scopeSignal]) };
}

/**
 * 直连 fetcher——与 relays/client.js 并列的两个唯一出站通道之一。
 *
 * ── 两个作用域覆盖（2026-11-04 扩到聊天/用量）─────────────────────
 * `gateway/` 下的专用通道适配器全部直接调 `directFetch`，无法注入通道。
 * 因此出站前按固定优先级查两次作用域：
 *
 *   1. 登录作用域（net/login-scope.js）——面板「登录出网通道」选中继时生效。
 *      **优先级最高**：回环回调型 OAuth（Accio / CodeArts / Antigravity）依赖
 *      「浏览器与网关同机、302 回来的 code 由网关自己收下」这一语义，若被外层
 *      聊天中继劫持，回调就落到中继机器上，登录必然失败。
 *   2. 上游作用域（net/relay-scope.js）——账号级/全局中继，作用于聊天与用量。
 *
 * 两者都没命中 → 直连（生产即 safe-fetch 全量校验）。
 *
 * 测试旁路：NODE_ENV=test 下 allowPrivateBypass: true 才能打到本地 mock server。
 *
 * ── directFetchStrict ───────────────────────────────────────────
 * 忽略两个作用域的纯直连。只给「无论如何都必须直连」的调用用：
 * OAuth 续期（硬约束 5：refresh 永远直连，否则中继机器拿到 refresh_token）。
 */
export function directFetch(url, init = {}) {
  const loginOverride = currentLoginFetch();
  if (loginOverride) return loginOverride(url, init);
  const effectiveInit = withScopedSignal(init, currentUpstreamSignal());
  const upstreamOverride = currentUpstreamFetch();
  if (upstreamOverride) return upstreamOverride(url, effectiveInit);
  return safeFetch(url, effectiveInit, { allowPrivateBypass: true });
}

/**
 * 仅限首字节/响应头阶段的超时包装：一旦 `directFetch` 返回（收到响应头），
 * 立即清理定时器，避免长耗时 SSE 流在正文传输中途被误杀；同时仍尊重传入信号与作用域信号。
 */
export async function fetchWithHeadersTimeout(url, init = {}, timeoutMs = 120_000) {
  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    const err = new Error("上游首字节超时");
    err.name = "TimeoutError";
    err.code = "upstream_timeout";
    timeoutController.abort(err);
  }, timeoutMs);
  const effectiveInit = withScopedSignal(init, timeoutController.signal);
  try {
    return await directFetch(url, effectiveInit);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 严格直连：不看任何作用域。OAuth state/token/refresh 专用。
 *
 * 与 directFetch 的区别只在「作用域内的行为」——两者都不改变 safe-fetch 的
 * 出站校验，所以不会多出任何 SSRF 面。
 */
export function directFetchStrict(url, init = {}) {
  return safeFetch(url, init, { allowPrivateBypass: true });
}
