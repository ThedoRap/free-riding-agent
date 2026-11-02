import { directFetch } from "../net/direct-fetch.js";
import { relayFetch } from "../relays/client.js";
import { openAIToResponsesBody, responsesSseToOpenAI } from "./responses-bridge.js";

/**
 * Grok（xAI Grok CLI 订阅）适配器。
 *
 * 上游是 https://api.x.ai/v1/responses（OpenAI Responses 协议 SSE），
 * 设备码 OAuth 拿到的 access token 直接做 Bearer。
 * 头集按官方 Grok CLI 伪装（x-grok-client-version / grok-shell 标识来自 CPA 逆向）。
 * CPA 的 cli-chat-proxy.grok.com 备用通道仅在官方 API 拒绝 OAuth 流量时启用，
 * 这里先走官方 API（与 CPA xaiChatBaseURL 的默认取舍一致）。
 */

const GROK_API_BASE = "https://api.x.ai/v1";
const GROK_CLIENT_VERSION = "1.0.9";

export function grokHeaders(token) {
  return {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    Connection: "Keep-Alive",
    "User-Agent": `xai-grok-workspace/${GROK_CLIENT_VERSION}`,
    "x-grok-client-version": GROK_CLIENT_VERSION,
    "x-grok-client-identifier": "grok-shell",
    "X-XAI-Token-Auth": "xai-grok-cli",
    "x-authenticateresponse": "authenticate-response",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export async function callGrokChat({ token, bodyBuffer, modelId, account = null }) {
  let chatBody;
  try {
    chatBody = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  chatBody.model = String(modelId || chatBody.model || "");
  const responsesBody = openAIToResponsesBody(chatBody);

  // 账号绑了中继（api.x.ai 国内直连不通）就经中继出海，否则直连
  let doFetch = directFetch;
  if (account?.relayId) {
    try {
      const { getRelay } = await import("../store/relays-store.js");
      const relay = await getRelay(account.relayId);
      if (relay && relay.enabled !== false) doFetch = (url, init) => relayFetch(relay, url, init);
    } catch {
      // 中继不可用：回落直连（错误在请求层显形）
    }
  }
  const res = await doFetch(`${GROK_API_BASE}/responses`, {
    method: "POST",
    headers: grokHeaders(token),
    body: JSON.stringify(responsesBody),
    signal: AbortSignal.timeout(300_000),
  });
  // 非 2xx 原样返回：编排层靠状态码驱动 401 续期重试与冷却换号
  if (!res.ok) return res;
  return responsesSseToOpenAI(res.body, String(modelId || ""));
}
