import { randomUUID } from "node:crypto";
import { directFetch, fetchWithHeadersTimeout } from "../net/direct-fetch.js";

/**
 * OrcaTerm（腾讯云遨驰终端）适配器。
 *
 * 逐字对齐上游 * balance.rs，2026-10-16 实测沉淀）。
 *
 * ── 上游是「建会话 → SSE」两步 ───────────────────────────────
 *   1. `POST {LIGHTAI}/assistant/conversation`
 *      body `{"id":"<uuid>","title":"新对话","ts":<ms>,"customTitle":"","aiTitle":"","tags":["orcaterm"]}`
 *   2. `POST {LIGHTAI}/assistant/chat?name=orcaterm&mode=0&csrfCode=&sseresume=true`
 *      body `{"conversationId":"cid-<uuid>-orcaterm","user":{…setting…},"input":{type:"start",…},"stream":true}`
 * conversationId 本地拼 `cid-{uuid}-orcaterm`，不从响应取。
 *
 * ── 请求头要点（lightai_headers 实测形状）────────────────────
 *   · `X-Product: orcaterm` 必需；`x-seqid` 每个请求新生成一个 uuid；
 *   · CGI 域（api.orcaterm…）请求体是 `{"action":…,"data":{}}` 信封，
 *     业务错误在 `data.Response.Error`（HTTP 恒 200）。
 *
 * ── SSE 帧与错误 ─────────────────────────────────────────────
 * `data: {json}`：`reasoning:true` + `reasoningContent` 是思考增量（→
 * delta.reasoning_content），其余 `content` 是正文增量；`type!="ai"` 忽略。
 * 结束帧 `data: [DONE]`。错误帧不是 JSON（`data: [ERROR]: …`，HTTP 恒 200）：
 * 正文为空时它是整次请求的真实结果——发一帧 error 再 [DONE]；已有正文则
 * 保留内容静默收尾。
 *
 * ── ACP 信封解包 ─────────────────────────────────────────────
 * 模型正文可能是 ACP 动作信封（```json 围栏或裸 JSON：completion/default/ask）。
 * 第一个正文增量以 ``` 或 { 开头时进缓冲模式，结束时解包取
 * taskCompletion/content/question；解不出原样下发（不错杀）。
 *
 * ── 多轮：历史拍平为单条输入（带首尾包装行，上游实测 同款）──────
 * ── 401 自愈：401 时强制续期一次并重发同一步（只重试一次）──────
 */

const DEFAULT_CGI_BASE = "https://api.orcaterm.cloud.tencent.com";
const DEFAULT_LIGHTAI_BASE = "https://lightai.cloud.tencent.com";

function cgiBase() {
  return String(process.env.ORCATERM_API_BASE_URL || "").trim().replace(/\/+$/, "") || DEFAULT_CGI_BASE;
}

function lightaiBase() {
  return String(process.env.ORCATERM_LIGHTAI_BASE_URL || "").trim().replace(/\/+$/, "") || DEFAULT_LIGHTAI_BASE;
}
const ASSISTANT_QUERY = "name=orcaterm&mode=0&csrfCode=&sseresume=true";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";
const DEFAULT_MODEL = "TokenHub/glm-5.3-flash";

/** 静态模型清单（上游无目录接口；顺序即面板顺序，逐字对齐上游实测）。 */
const FALLBACK_MODELS = [
  { id: "hy4-preview", name: "Hy4-preview" },
  { id: "hy3", name: "Hy3" },
  { id: "kimi-k3", name: "Kimi-K3" },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash" },
  { id: "glm-5.3", name: "GLM-5.3" },
  { id: "glm-5.2", name: "GLM-5.2" },
  { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash" },
  { id: "deepseek-v4-flash", name: "DeepSeek-V4-Flash" },
  { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro" },
];

/** CGI 域请求头（Authorization + 信封 body 用）。 */
function cgiHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "User-Agent": USER_AGENT,
    Origin: "https://orcaterm.cloud.tencent.com",
    Referer: "https://orcaterm.cloud.tencent.com/",
  };
}

/** lightai 域请求头（X-Product 必需；x-seqid 每请求新 uuid）。 */
function lightaiHeaders(token, seqId) {
  return {
    ...cgiHeaders(token),
    "X-Product": "orcaterm",
    "x-seqid": seqId,
  };
}

/** 把 OpenAI messages 压成单条输入（单轮直通；多轮带首尾包装行）。 */
export function buildOrcatermPrompt(messages) {
  const items = Array.isArray(messages) ? messages.filter((m) => textOf(m).trim()) : [];
  if (!items.length) return "你好";
  if (items.length === 1) return textOf(items[0]) || "你好";
  const lines = ["[以下是本轮之前的对话记录，供你了解上下文]"];
  for (const message of items) {
    const text = textOf(message);
    const role = message?.role;
    if (role === "system" || role === "developer") lines.push(`[系统指令] ${text}`);
    else if (role === "assistant") lines.push(`[助手] ${text}`);
    else lines.push(`[用户] ${text}`);
  }
  lines.push("[对话记录结束；请回应其中最后一条用户消息]");
  return lines.join("\n\n");
}

function textOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((p) => p?.type === "text").map((p) => p.text || "").join("\n");
  }
  return "";
}

/**
 * 上游模型名：剥 `TokenHub/` 前缀后查静态清单；未知显式回退默认
 * （与上游实测 同取舍：不静默透传未知名，上游会拒）。
 */
export function resolveOrcatermModel(modelId) {
  let id = String(modelId || "").trim();
  if (id.startsWith("TokenHub/")) id = id.slice("TokenHub/".length);
  if (!id) return { send: DEFAULT_MODEL, display: "glm-5.3-flash" };
  const known = FALLBACK_MODELS.some((m) => m.id.toLowerCase() === id.toLowerCase());
  if (!known) return { send: DEFAULT_MODEL, display: "glm-5.3-flash" };
  return { send: `TokenHub/${id}`, display: id };
}

/** JWT payload 解码（不验签）：取 userId 与 exp。 */
export function decodeOrcatermJwt(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
    return {
      userId: json?.userId == null ? "" : String(json.userId),
      exp: Number(json?.exp) || 0,
    };
  } catch {
    return null;
  }
}

/** 剥 ot_session= / Bearer 前缀，取裸 JWT。 */
export function normalizeOrcatermToken(raw) {
  let token = String(raw || "").trim();
  if (token.startsWith("ot_session=")) token = token.slice("ot_session=".length).trim();
  if (token.toLowerCase().startsWith("bearer ")) token = token.slice(7).trim();
  return token;
}

/**
 * GetUserInfo 真实校验（登录收尾用；校验失败不落账号——token 可能已过期）。
 * 昵称按 [nickName, username, displayName] 取第一个非空（微信账号 nickName
 * 常为空串）。
 */
export async function orcatermUserInfo(token, userIdHint = "") {
  const claims = decodeOrcatermJwt(token);
  const userId = String(userIdHint || claims?.userId || "");
  const res = await directFetch(`${cgiBase()}/cgi/api?action=GetUserInfo&uin=${encodeURIComponent(userId)}`, {
    method: "POST",
    headers: cgiHeaders(token),
    body: JSON.stringify({ action: "GetUserInfo", data: {} }),
    signal: AbortSignal.timeout(30_000),
  });
  const json = await res.json().catch(() => null);
  const response = json?.data?.Response || null;
  if (response?.Error) {
    const err = new Error(`OrcaTerm 校验失败（${response.Error.Code || ""} ${response.Error.Message || ""}）`);
    err.code = "credential_invalid";
    throw err;
  }
  const uid = String(response?.userId ?? userId);
  const nickname =
    [response?.nickName, response?.username, response?.displayName]
      .map((v) => String(v || "").trim())
      .find(Boolean) || "";
  return { userId: uid, nickname };
}

async function createConversation(token) {
  const id = randomUUID();
  const res = await directFetch(`${lightaiBase()}/assistant/conversation`, {
    method: "POST",
    headers: lightaiHeaders(token, randomUUID()),
    body: JSON.stringify({
      id,
      title: "新对话",
      ts: Date.now(),
      customTitle: "",
      aiTitle: "",
      tags: ["orcaterm"],
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 401) {
    const err = new Error("OrcaTerm 登录态失效（401）");
    err.code = "credential_invalid";
    throw err;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`OrcaTerm 建会话 HTTP ${res.status}：${text.slice(0, 200)}`);
  }
  await res.text().catch(() => {});
  // conversationId 本地拼（不从响应取——上游实测 同款）
  return `cid-${id}-orcaterm`;
}

export async function callOrcatermChat({ token, bodyBuffer, modelId, meta = {} }) {
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  const userId = String(meta.userId || meta.uid || decodeOrcatermJwt(token)?.userId || "");
  if (!userId) throw new Error("OrcaTerm 账号缺少 userId（uin），请重新导入登录态");

  const conversationId = await createConversation(token);
  const prompt = buildOrcatermPrompt(body?.messages);
  const seqId = randomUUID();
  const { send: model, display } = resolveOrcatermModel(modelId || body?.model);

  const res = await fetchWithHeadersTimeout(`${lightaiBase()}/assistant/chat?${ASSISTANT_QUERY}`, {
    method: "POST",
    headers: {
      ...lightaiHeaders(token, seqId),
      Accept: "text/event-stream",
    },
    body: JSON.stringify({
      conversationId,
      user: {
        id: userId,
        setting: {
          model,
          mcpServers: [],
          uiServers: [],
          tools: [],
          approvedTools: [],
          approvedMCPTools: [],
          enableAutoSubtaskExecution: false,
          env: [],
          hideToolMessage: true,
          language: "zh",
        },
      },
      input: {
        type: "start",
        input: prompt,
        id: seqId,
        emphasisPrompt: "",
        files: [],
      },
      stream: true,
    }),
    signal: AbortSignal.timeout(300_000),
  });
  if (res.status === 401) {
    const err = new Error("OrcaTerm 登录态失效（401）");
    err.code = "credential_invalid";
    throw err;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`OrcaTerm 对话 HTTP ${res.status}：${text.slice(0, 200)}`);
  }
  return translateOrcatermStream(res, display);
}

/** 剥一层 ``` 围栏（```json … ``` / ``` … ```），剥不了原样返回。 */
function stripCodeFence(text) {
  const match = text.match(/^\s*```[a-zA-Z]*\s*\n([\s\S]*?)\n?```\s*$/);
  return match ? match[1] : text;
}

/**
 * ACP 动作信封解包：{action, taskCompletion/content/question}。
 * 解不出（无 action 键 / 非法 JSON）返回 null，调用方原样下发缓冲内容。
 */
function unwrapAcpEnvelope(buffered) {
  const text = stripCodeFence(buffered);
  if (!text.trim().startsWith("{")) return null;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || !("action" in parsed)) return null;
    const action = String(parsed.action || "");
    if (action === "completion") return String(parsed.taskCompletion ?? "");
    if (action === "default") return String(parsed.content ?? "");
    for (const key of ["taskCompletion", "content", "question"]) {
      const value = parsed[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 上游 SSE → OpenAI SSE。
 *
 * `reasoning: true` 的帧是思考增量，按 DeepSeek 系事实标准放进
 * `delta.reasoning_content`；其余 `content` 是正文增量；`type != "ai"` 忽略。
 * 错误帧不是 JSON（`data: [ERROR]: ...`）：正文为空时它是真实结果（发 error
 * 帧）；已有正文则保留内容静默收尾。首个正文增量以 ``` 或 { 开头时进缓冲
 * 模式做 ACP 信封解包。
 */
function translateOrcatermStream(res, model) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const chunk = (delta, finish = null, extra = null) => `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(extra || {}),
  })}\n\n`;

  const reader = res.body.getReader();
  let cancelled = false;
  const stream = new ReadableStream({
    async start(controller) {
      let buffer = "";
      let finished = false;
      // ACP 信封缓冲：首个正文增量以围栏或 { 开头时置 true，正文全部缓冲
      let envelopeMode = false;
      let envelopeBuffer = "";
      let contentSent = false;

      const emitRaw = (text) => {
        if (!cancelled) controller.enqueue(encoder.encode(text));
      };
      const emitContent = (text) => {
        if (!text) return;
        contentSent = true;
        emitRaw(chunk({ content: text }));
      };
      const finishOk = () => {
        if (envelopeMode) {
          const unwrapped = unwrapAcpEnvelope(envelopeBuffer);
          emitContent(unwrapped != null ? unwrapped : envelopeBuffer);
        }
        emitRaw(chunk({}, "stop"));
        emitRaw("data: [DONE]\n\n");
      };

      emitRaw(chunk({ role: "assistant", content: "" }));
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done || cancelled) break;
          buffer += decoder.decode(value, { stream: true });
          let index;
          while ((index = buffer.indexOf("data:")) >= 0) {
            const end = buffer.indexOf("\n\n", index);
            if (end < 0) break;
            const payload = buffer.slice(index + 5, end).trim();
            buffer = buffer.slice(end + 2);
            if (!payload) continue;
            if (payload === "[DONE]") {
              finished = true;
              break;
            }
            // 错误帧不是 JSON（HTTP 恒 200，错误在流内）
            if (payload.startsWith("[ERROR]")) {
              const message = payload.replace(/^\[ERROR\]:?\s*/, "").slice(0, 300);
              if (!contentSent && !envelopeBuffer) {
                emitRaw(chunk({}, "stop", { error: { message, type: "upstream_error" } }));
                emitRaw("data: [DONE]\n\n");
              } else {
                finishOk();
              }
              finished = true;
              break;
            }
            let json;
            try { json = JSON.parse(payload); } catch { continue; }
            if (json?.type !== "ai") continue;
            // 思考增量（reasoning === true）
            const think = json?.reasoning === true ? String(json?.reasoningContent ?? "") : "";
            if (think) emitRaw(chunk({ reasoning_content: think }));
            // 正文增量
            const content = json?.reasoning === true ? "" : String(json?.content ?? "");
            if (content) {
              if (envelopeMode) {
                envelopeBuffer += content;
              } else if (!contentSent && (content.trimStart().startsWith("```") || content.trimStart().startsWith("{"))) {
                envelopeMode = true;
                envelopeBuffer = content;
              } else {
                emitContent(content);
              }
            }
          }
          if (finished) break;
        }
        if (!finished && !cancelled) finishOk();
      } catch (err) {
        if (!cancelled) {
          emitRaw(chunk({}, "stop", { error: { message: err?.message || String(err), type: "upstream_error" } }));
          emitRaw("data: [DONE]\n\n");
        }
      } finally {
        reader.cancel().catch(() => {});
        if (!cancelled) {
          try { controller.close(); } catch {}
        }
      }
    },
    cancel(reason) {
      cancelled = true;
      return reader.cancel(reason).catch(() => {});
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * 续期：`OAuthRefreshToken`（旧 JWT 换新；信封 body，业务码在
 * data.Response.Code）。返回 { accessToken, expiresIn } 或 null。
 */
export async function refreshOrcaterm(token, meta = {}) {
  const claims = decodeOrcatermJwt(token);
  const userId = String(meta.userId || meta.uid || claims?.userId || "");
  if (!userId) return null;
  const res = await directFetch(`${cgiBase()}/cgi/api?action=OAuthRefreshToken&uin=${encodeURIComponent(userId)}`, {
    method: "POST",
    headers: cgiHeaders(token),
    body: JSON.stringify({ action: "OAuthRefreshToken", data: { accessToken: token } }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) return null;
  const json = await res.json().catch(() => null);
  const response = json?.data?.Response || null;
  const code = Number(response?.Code);
  if (code !== 0) return null;
  const next = String(response?.AccessToken || "").trim();
  if (!next) return null;
  // 过期时间按新 token 的 JWT exp 重算（解不出按 2 小时）
  const nextClaims = decodeOrcatermJwt(next);
  const expiresIn = nextClaims?.exp ? Math.max(60, nextClaims.exp - Math.floor(Date.now() / 1000)) : 2 * 3600;
  return { accessToken: next, refreshToken: null, expiresIn };
}

/** 余额：月度配额（DescribeUserBillingStatus，只认 feature=="hunyuan_ai" 项）。 */
export async function orcatermBalance(token, meta = {}) {
  const claims = decodeOrcatermJwt(token);
  const userId = String(meta.userId || meta.uid || claims?.userId || "");
  if (!userId) return { plan: "OrcaTerm", credits: null, quotas: {}, note: "账号缺少 userId" };
  try {
    const res = await directFetch(`${cgiBase()}/cgi/api?action=DescribeUserBillingStatus&uin=${encodeURIComponent(userId)}`, {
      method: "POST",
      headers: cgiHeaders(token),
      body: JSON.stringify({ action: "DescribeUserBillingStatus", data: {} }),
      signal: AbortSignal.timeout(30_000),
    });
    const json = await res.json().catch(() => null);
    const response = json?.data?.Response;
    if (response?.Error) throw new Error(response.Error.Message || "查询失败");
    const stats = Array.isArray(response?.usageStats) ? response.usageStats : [];
    const quota = stats.find((item) => String(item?.feature || "") === "hunyuan_ai");
    if (!quota) return { plan: "OrcaTerm", credits: null, quotas: {}, note: "上游未返回 hunyuan_ai 配额" };
    const total = Number(quota.quotaLimit) || 0;
    const used = Number(quota.quotaUsed) || 0;
    const roleMap = { basic: "基础版", professional: "专业版" };
    return {
      plan: roleMap[String(response?.roleType || "")] || "OrcaTerm",
      credits: Math.max(0, total - used),
      quotas: {
        对话额度: {
          used,
          total,
          resetAt: quota.quotaEndDate || null,
        },
      },
    };
  } catch (err) {
    return { error: err.message || "OrcaTerm 配额查询失败" };
  }
}

/** 模型目录：OrcaTerm 没有公开目录接口，用内置清单。 */
export function orcatermModels() {
  return FALLBACK_MODELS.map((m) => ({ ...m }));
}
