import { directFetch } from "../net/direct-fetch.js";

/**
 * Cline（cline.bot）网关。
 * - Free / Pass 两个池，聊天都是 OpenAI 兼容 SSE；
 * - 模型列表公开：GET /api/v1/ai/cline/recommended-models
 * - 余额：GET /api/v1/users/{userId}/balance（微积分，除以 1e6）
 */

const BASE = "https://api.cline.bot/api/v1";
const CLIENT_VERSION = "3.0.62";

function headersFor(token) {
  return {
    Authorization: `Bearer ${String(token || "").trim()}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-CLIENT-TYPE": "cline-sdk",
    "X-CLIENT-VERSION": CLIENT_VERSION,
    "X-PLATFORM": "terminal",
    "X-PLATFORM-VERSION": CLIENT_VERSION,
    "X-CORE-VERSION": "0.0.70",
    "HTTP-Referer": "https://cline.bot",
    "X-Title": "Cline",
    "X-IS-MULTIROOT": "false",
    "User-Agent": `Cline/${CLIENT_VERSION}`,
  };
}

function upstreamModel(providerId, modelId) {
  const model = String(modelId || "").trim();
  // 带斜杠的是 vendor 裸 ID（如 z-ai/glm-5.3-flash），按原样转发；
  // 否则补上当前池前缀，作为 Cline 的计费通道选择器。
  return model.includes("/") ? model : `${providerId}/${model}`;
}

/**
 * Cline 的权威拒绝（403）。参考实现明确把它与配额失败区分开：
 * 403 换账号重试同样会失败，标记 noRetry 让上层别在账号间空转。
 */
export class ClineFatalError extends Error {
  constructor(message, status = 403) {
    super(message);
    this.name = "ClineFatalError";
    this.status = status;
    this.noRetry = true;
  }
}

export async function callClineChat({ providerId, token, bodyBuffer, modelId }) {
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  const sessionId = body.session_id || `sess_${Date.now()}`;
  const requestedModel = modelId;
  body.model = upstreamModel(providerId, modelId);
  body.stream = true;
  body.session_id = sessionId;
  if (body.max_tokens == null) body.max_tokens = 128000;
  const res = await directFetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: {
      ...headersFor(token),
      Accept: "text/event-stream",
      "X-Task-ID": sessionId,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });
  if (res.status === 403) {
    const text = await res.text().catch(() => "");
    throw new ClineFatalError(
      `Cline 拒绝了本次请求（HTTP 403）：${text.slice(0, 200) || "权益不足或客户端标识不符"}`
    );
  }
  // 上游 SSE 帧里的 model 是**内部名**（请求 cline-free/deepseek-v4.1-flash
  // 会回 deepseek/deepseek-v4.1-flash）。客户端按自己请求的名字匹配响应，
  // 不回写会让它认不出这帧属于哪次请求。
  return requestedModel && res.ok ? rewriteStreamModel(res, requestedModel) : res;
}

/** 把 SSE 帧里的 `"model":"..."` 改写成客户端请求的名字（只改完整行）。 */
function rewriteStreamModel(res, model) {
  if (!res.body) return res;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const swap = (line) => (line.includes('"model"') ? line.replace(/"model"\s*:\s*"[^"]*"/g, `"model":"${model}"`) : line);
  const reader = res.body.getReader();
  let cancelled = false;
  const stream = new ReadableStream({
    async start(controller) {
      let buffer = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done || cancelled) break;
          buffer += decoder.decode(value, { stream: true });
          let index;
          while (!cancelled && (index = buffer.indexOf("\n")) >= 0) {
            controller.enqueue(encoder.encode(swap(buffer.slice(0, index + 1))));
            buffer = buffer.slice(index + 1);
          }
        }
        if (!cancelled) {
          if (buffer) controller.enqueue(encoder.encode(swap(buffer)));
          controller.close();
        }
      } catch (err) {
        if (!cancelled) {
          try { controller.error(err); } catch {}
        }
      } finally {
        reader.cancel().catch(() => {});
      }
    },
    cancel(reason) {
      cancelled = true;
      return reader.cancel(reason).catch(() => {});
    },
  });
  return new Response(stream, { status: res.status, headers: res.headers });
}

/**
 * 拉取 Cline 的推荐模型目录（**无需鉴权**）。
 *
 * 参考实现实测：`GET {BASE}/ai/cline/recommended-models` 免鉴权可拉，
 * 订阅池有 14 条，而静态表只有几条。归池一律以响应里的分组为准，
 * 不按 id 前缀猜（免费池里混着别家的裸 id）。
 */
export async function clineRecommendedModels() {
  const res = await directFetch(`${BASE}/ai/cline/recommended-models`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Cline 模型目录 HTTP ${res.status}`);
  const json = await res.json().catch(() => null);
  const root = json?.data && typeof json.data === "object" ? json.data : json;
  const list = Array.isArray(root) ? root : Array.isArray(root?.models) ? root.models : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const id = String(item?.id || item?.model || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: String(item?.name || item?.displayName || id).slice(0, 64),
      // 分组以响应为准（免费池 / 订阅池），不按 id 前缀推断
      group: String(item?.group || item?.pool || "").trim() || null,
    });
  }
  return out;
}

export async function refreshCline(refreshTokenValue) {
  let res;
  try {
    res = await directFetch(`${BASE}/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ refreshToken: refreshTokenValue, grantType: "refresh_token" }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    // 网络错误 / 超时：保持瞬时失败（返回 null，旧 token 继续用，下一轮再试），
    // 不能因为一次抖动抛出未归类异常。
    return null;
  }
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    // ── 失败分类（审计 F13 / 批 R2 的 N5）─────────────────────────
    // 原先 `return null`：上游吊销 refresh token 与网络抖动不可区分，账号永远走
    // 「续期失败 → 重试 → 再失败」，既不进 6 小时退避也不提示重登（与批 R 修掉的
    // CodeBuddy 同类）。判据逐条照抄参考实现 cline-common/refresh.rs::refresh_denied
    // （不另创）：401/403 直接算拒绝；400 时看错误体里是否出现
    // invalid_grant / invalid refresh / refresh token / revoked / expired /
    // session not found / token not found。其余（5xx / 429 / 网络错误）保持瞬时失败。
    if (clineRefreshDenied(res.status, json)) {
      const err = new Error(`Cline refresh_token 已被拒绝（HTTP ${res.status}），需重新登录`);
      err.code = "credential_invalid";
      throw err;
    }
    return null;
  }
  const data = json?.data || json;
  let accessToken = String(data?.accessToken || data?.access_token || "");
  if (!accessToken) return null;
  if (!/^workos:/i.test(accessToken)) accessToken = `workos:${accessToken}`;
  let expiresIn = 3600;
  const expiresAt = data?.expiresAt || data?.expires_at;
  if (expiresAt) {
    const time = typeof expiresAt === "number" ? expiresAt : new Date(expiresAt).getTime();
    if (Number.isFinite(time)) expiresIn = Math.max(60, Math.floor((time - Date.now()) / 1000));
  }
  return {
    accessToken,
    refreshToken: String(data?.refreshToken || data?.refresh_token || refreshTokenValue),
    expiresIn,
  };
}

/**
 * Cline 续期「凭据已被拒绝」的判据（逐条照抄 cline-common/refresh.rs::refresh_denied）。
 *
 *   · HTTP 401 / 403 → 拒绝；
 *   · HTTP 400 → 错误体里出现 invalid_grant / invalid refresh / refresh token /
 *     revoked / expired / session not found / token not found 之一才拒绝；
 *   · 其余状态（含 429 / 5xx）一律 false，保持瞬时失败。
 *
 * 注意 403 在参考里算拒绝而 429 不算：前者是「这枚令牌不被接受」，后者是
 * 「现在不让刷」。照抄，不自行放宽。
 */
export function clineRefreshDenied(status, json) {
  const code = Number(status);
  if (code === 401 || code === 403) return true;
  if (code !== 400) return false;
  const error = json?.error;
  const text = [
    typeof error === "object" && error ? error.code : null,
    typeof error === "object" && error ? error.message : null,
    typeof error === "string" ? error : null,
    json?.code,
    json?.message,
  ]
    .filter((value) => typeof value === "string")
    .join(" ")
    .toLowerCase();
  return [
    "invalid_grant",
    "invalid refresh",
    "refresh token",
    "revoked",
    "expired",
    "session not found",
    "token not found",
  ].some((marker) => text.includes(marker));
}

export async function clineBalance(token, providerId) {
  const headers = headersFor(token);
  let userId = null;
  try {
    const me = await directFetch(`${BASE}/users/me`, { headers, signal: AbortSignal.timeout(20_000) });
    const json = await me.json().catch(() => null);
    userId = json?.data?.id || json?.id || null;
  } catch {
    userId = null;
  }
  if (!userId) {
    return {
      plan: providerId === "cline-pass" ? "Cline Pass" : "Cline Free",
      credits: null,
      quotas: {},
      note: "无法获取 Cline 用户 ID，暂不能查询余额",
    };
  }
  const res = await directFetch(`${BASE}/users/${encodeURIComponent(userId)}/balance`, {
    headers,
    signal: AbortSignal.timeout(20_000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Cline 余额 HTTP ${res.status}`);
  const raw = Number(json?.data?.balance) || 0;
  const credits = Math.round((raw / 1_000_000) * 100) / 100;
  let plan = providerId === "cline-pass" ? "Cline Pass" : "Cline Free";
  try {
    const planRes = await directFetch(`${BASE}/users/me/plan`, {
      headers,
      signal: AbortSignal.timeout(20_000),
    });
    if (planRes.ok) {
      const planJson = await planRes.json().catch(() => null);
      const node = planJson?.data || planJson;
      plan = node?.displayName || node?.name || node?.plan?.displayName || node?.plan?.name || plan;
    }
  } catch {
    // 套餐查询失败不影响余额
  }
  return {
    plan,
    credits,
    quotas: {
      "Cline 余额": { used: 0, total: credits, resetAt: null },
    },
  };
}
