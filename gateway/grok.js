import { directFetch } from "../net/direct-fetch.js";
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

  // 出网通道由上游作用域决定（gateway/upstream.js 的 callSpecialWithRelay 建立），
  // directFetch 会自己查作用域：绑了中继就走中继，否则直连。
  //
  // ── 为什么删掉这里原来的 relay 解析（2026-11-04，审计 P1）────────
  // 原先这里按 account.relayId 自行 getRelay + relayFetch，形成第三套中继语义：
  // · 它绕过了 resolveAccountRelay 的 mock 过滤，演示数据中继对 grok 仍然生效；
  // · 它不受「账号级 vs 全局」优先级与 relayIp 覆盖的统一处理；
  // · 与作用域机制并存时，同一渠道有两处解析入口，后续改动极易分叉。
  // grok 的 host（api.x.ai）已在白名单内，作用域足以覆盖它的全部需要。
  const res = await directFetch(`${GROK_API_BASE}/responses`, {
    method: "POST",
    headers: grokHeaders(token),
    body: JSON.stringify(responsesBody),
    signal: AbortSignal.timeout(300_000),
  });
  // 非 2xx 原样返回：编排层靠状态码驱动 401 续期重试与冷却换号
  if (!res.ok) return res;
  return responsesSseToOpenAI(res.body, String(modelId || ""));
}
