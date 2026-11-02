import { safeFetch } from "./safe-fetch.js";
import { currentLoginFetch } from "./login-scope.js";

/**
 * 直连 fetcher——与 relays/client.js 并列的两个唯一出站通道之一。
 * OAuth state/token/refresh **默认**经此通道（设计 §2 硬规则 / 硬约束 5）；
 * 例外：登录流程处于 runWithLoginFetch 作用域时（面板「登录出网通道」选中继），
 * 作用域内的所有 directFetch 自动改走该通道——见 net/login-scope.js（2026-10-27）。
 *
 * 测试旁路：NODE_ENV=test 下 allowPrivateBypass: true 才能打到本地 mock server。
 */
export function directFetch(url, init = {}) {
  const override = currentLoginFetch();
  if (override) return override(url, init);
  return safeFetch(url, init, { allowPrivateBypass: true });
}
