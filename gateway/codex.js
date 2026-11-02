import { randomUUID } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { openAIToResponsesBody, responsesSseToOpenAI } from "./responses-bridge.js";

/**
 * Codex（ChatGPT 订阅）适配器。
 *
 * 上游是 https://chatgpt.com/backend-api/codex/responses（OpenAI Responses 协议 SSE），
 * 鉴权用 SIWC（Sign in with ChatGPT）OAuth 换来的 access token。
 * 请求头按官方 codex-tui CLI 伪装（Originator 是协议的一部分，缺了会被 Cloudflare 拦）。
 * chatgpt-account-id 从登录时的 id_token JWT 解出（存 meta.accountId）。
 */

const CODEX_BASE = "https://chatgpt.com/backend-api/codex";
const CODEX_UA = "codex-tui/0.154.0 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.154.0)";
const CODEX_ORIGINATOR = "codex-tui";

export function codexHeaders(token, meta = {}) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    Connection: "Keep-Alive",
    "User-Agent": CODEX_UA,
    Originator: CODEX_ORIGINATOR,
    // SIWC 通道用小写 session_id（大写 Session-Id 是另一条非 SIWC 通道的拼法）
    session_id: randomUUID(),
    "X-Client-Request-Id": randomUUID(),
  };
  const accountId = String(meta.accountId || "").trim();
  if (accountId) headers["Chatgpt-Account-Id"] = accountId;
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

export async function callCodexChat({ token, meta = {}, bodyBuffer, modelId }) {
  let chatBody;
  try {
    chatBody = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  chatBody.model = String(modelId || chatBody.model || "");
  const responsesBody = openAIToResponsesBody(chatBody);
  // SIWC 订阅不认 temperature/max_output_tokens（CPA stripCodexSIWCUnsupportedFields 同款裁剪）
  delete responsesBody.temperature;
  delete responsesBody.max_output_tokens;
  delete responsesBody.top_p;

  const res = await directFetch(`${CODEX_BASE}/responses`, {
    method: "POST",
    headers: codexHeaders(token, meta),
    body: JSON.stringify(responsesBody),
    signal: AbortSignal.timeout(300_000),
  });
  // 非 2xx 直接原样返回（不抛错）：编排层靠状态码驱动 401 强制续期重试与
  // 按账号冷却换号；抛错会把状态吞成 502，401 刷新链路就断了。
  if (!res.ok) return res;
  return responsesSseToOpenAI(res.body, String(modelId || ""));
}

/** 从 SIWC id_token（JWT 第二段）解 chatgpt account id。 */
export function extractCodexAccountId(idToken) {
  try {
    const parts = String(idToken || "").split(".");
    if (parts.length < 2) return "";
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const auth = payload?.["https://api.openai.com/auth"];
    return String(auth?.chatgpt_account_id || payload?.chatgpt_account_id || "");
  } catch {
    return "";
  }
}
