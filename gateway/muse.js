import { directFetch } from "../net/direct-fetch.js";
import { relayFetch } from "../relays/client.js";
import { openAIToResponsesBody, responsesSseToOpenAI } from "./responses-bridge.js";

/**
 * Muse（Meta Muse Build 订阅）适配器。
 *
 * 登录拿到的是 DCA token（dca: 前缀，短期），聊天凭据是经
 * https://api.meta.ai/muse-code/key 换出的 minted API key（长期）。
 * 上游是 {base}/responses（OpenAI Responses 协议 SSE），base 默认
 * https://api.meta.ai/v1，登录响应若给 base_url 则随账号覆盖。
 * UA 与 X-Client-Id 按官方 muse-build 客户端伪装（CPA 同款常量）。
 */

export const MUSE_DEFAULT_BASE = "https://api.meta.ai/v1";
const MINT_URL = "https://api.meta.ai/muse-code/key";
const MUSE_BUILD_UA = "muse-build/1.3.0 (interactive; macos-aarch64; build ac7280f2aca67769d1455a8847bb502b617d50f6)";
const MUSE_CODE_UA = "muse-code/1.0.2";

export async function mintMuseApiKey(dcaToken, { fetchFn = directFetch, relay = null } = {}) {
  const doFetch = relay ? (url, init) => relayFetch(relay, url, init) : fetchFn;
  const res = await doFetch(MINT_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${dcaToken}`,
      "User-Agent": MUSE_CODE_UA,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ dca_token: dcaToken }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const err = new Error(`Muse 换取 API key 失败（HTTP ${res.status}）：${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("Muse 换取 API key 的响应不是 JSON");
  }
  if (!json?.api_key) throw new Error("Muse 换取 API key 的响应缺少 api_key");
  return {
    apiKey: String(json.api_key),
    baseUrl: String(json.base_url || "").trim() || MUSE_DEFAULT_BASE,
    email: String(json.user_email || ""),
    name: String(json.user_full_name || ""),
    tier: String(json.subs_tier_name || ""),
  };
}

export async function callMuseChat({ token, meta = {}, bodyBuffer, modelId, account = null }) {
  let chatBody;
  try {
    chatBody = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  chatBody.model = String(modelId || chatBody.model || "");
  const responsesBody = openAIToResponsesBody(chatBody);
  const base = String(meta.baseUrl || MUSE_DEFAULT_BASE).replace(/\/+$/, "");

  // 出网通道由上游作用域决定（callSpecialWithRelay 建立），directFetch 自己查作用域。
  // 删除原先的 relay 自解析：它与 resolveAccountRelay 的 mock 过滤/优先级/relayIp
  // 覆盖三处语义分叉（2026-11-04 审计 P1）。api.meta.ai 已在白名单内。
  const res = await directFetch(`${base}/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Connection: "Keep-Alive",
      "User-Agent": MUSE_BUILD_UA,
      "X-Client-Id": "tbh:tui",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(responsesBody),
    signal: AbortSignal.timeout(300_000),
  });
  // 非 2xx 原样返回：编排层靠状态码驱动 401 续期重试与冷却换号
  if (!res.ok) return res;
  return responsesSseToOpenAI(res.body, String(modelId || ""));
}
