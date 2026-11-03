import { safeFetch } from "./safe-fetch.js";
import { currentLoginFetch } from "./login-scope.js";
import { currentUpstreamFetch } from "./relay-scope.js";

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
  const upstreamOverride = currentUpstreamFetch();
  if (upstreamOverride) return upstreamOverride(url, init);
  return safeFetch(url, init, { allowPrivateBypass: true });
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
