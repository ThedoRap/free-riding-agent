import { directFetch } from "../net/direct-fetch.js";
import { getProvider } from "./providers.js";

/**
 * CodeBuddy OAuth 轮询流（
 * intl 同构换域名）。**全部 directFetch——OAuth 永不经中继（硬约束 5）**。
 *
 * 1. POST stateUrl?platform= → { state, authUrl }
 * 2. GET tokenUrl?state= 轮询：code 0 成功 / code 11217 pending / 其他错误
 */

export async function requestState(providerId, fetchFn = directFetch) {
  const provider = getProvider(providerId);
  if (!provider) throw new Error(`未知 provider：${providerId}`);
  const res = await fetchFn(`${provider.oauth.stateUrl}?platform=${provider.oauth.platform}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": provider.oauthUserAgent,
      "X-Requested-With": "XMLHttpRequest",
      "X-Domain": provider.host,
      "X-No-Authorization": "true",
      "X-No-User-Id": "true",
      "X-Product": "SaaS",
    },
    body: "{}",
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`state 请求失败：HTTP ${res.status}`);
  const data = await res.json().catch(() => null);
  if (!data || data.code !== 0 || !data.data?.state || !data.data?.authUrl) {
    throw new Error(data?.msg || "state 响应不是合法 JSON 或缺少 state/authUrl");
  }
  return { state: data.data.state, authUrl: data.data.authUrl };
}

/**
 * 轮询一次 token 端点。返回：
 * - { kind: "pending" }              （code 11217）
 * - { kind: "success", tokens }      （code 0 + accessToken）
 * - { kind: "failed", message }      （其他）
 */
export async function pollTokenOnce(providerId, state, fetchFn = directFetch) {
  const provider = getProvider(providerId);
  const res = await fetchFn(`${provider.oauth.tokenUrl}?state=${encodeURIComponent(state)}`, {
    method: "GET",
    headers: {
      Accept: "application/json",
      "User-Agent": provider.oauthUserAgent,
      "X-Requested-With": "XMLHttpRequest",
      "X-Domain": provider.host,
      "X-No-Authorization": "true",
      "X-No-User-Id": "true",
      "X-No-Enterprise-Id": "true",
      "X-No-Department-Info": "true",
      "X-Product": "SaaS",
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return { kind: "failed", message: `HTTP ${res.status}` };
  const data = await res.json().catch(() => null);
  if (!data) return { kind: "failed", message: "token 响应不是合法 JSON" };
  if (data.code === 0 && data.data?.accessToken) {
    return {
      kind: "success",
      tokens: {
        accessToken: data.data.accessToken,
        refreshToken: data.data.refreshToken || "",
        expiresIn: data.data.expiresIn || 86400,
      },
    };
  }
  if (data.code === 11217) return { kind: "pending" };
  return { kind: "failed", message: data.msg || "未知错误" };
}

/**
 * 完整轮询循环（server 侧 OAuth flow 用）：每 pollIntervalMs 一次，
 * 总超时 timeoutMs；sleepFn 注入（测试用）。终态回调由调用方在返回值上处理。
 */
export async function pollUntilToken(providerId, state, {
  pollIntervalMs,
  timeoutMs = 5 * 60 * 1000,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  fetchFn = directFetch,
  onAttempt,
} = {}) {
  const start = Date.now();
  let attempts = 0;
  while (Date.now() - start < timeoutMs) {
    attempts++;
    const result = await pollTokenOnce(providerId, state, fetchFn);
    if (onAttempt) onAttempt({ attempts, result });
    if (result.kind === "success" || result.kind === "failed") return result;
    await sleepFn(pollIntervalMs);
  }
  return { kind: "timeout" };
}
