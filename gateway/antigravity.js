import { randomBytes, randomUUID } from "node:crypto";
import { directFetch, directFetchStrict } from "../net/direct-fetch.js";

/**
 * Antigravity（Google AI IDE）适配器。
 *
 * ── 上游形态（与其它渠道都不同）────────────────────────────
 * 推理走 **Google Cloud Code Assist**（`v1internal`），不是
 * `generativelanguage.googleapis.com`，也不是 OpenAI / Anthropic 协议：
 *
 *   鉴权   Google OAuth 2.0（Bearer access_token）
 *   推理   POST {base}/v1internal:streamGenerateContent?alt=sse
 *   目录   POST {base}/v1internal:fetchAvailableModels
 *   project POST https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist
 *
 * 三个环境基址（sandbox → daily → prod）是**环境**不是地区；聊天流量取 `daily`
 * （上游的固定选择），project 发现固定 `prod`。
 *
 * ── 凭证以 refreshToken 为准 ───────────────────────────────
 * access_token 只活一小时，refresh_token 才是长寿命主凭证（Google 只在首次授权
 * 下发，丢了只能重新授权）。刷新打的是 Google 的 `oauth2.googleapis.com/token`
 * （form 表单），**不是上游自家端点** —— 与其它几家「刷新打自家接口」的形态不同。
 *
 * ── 请求信封要点（每条都踩过）──────────────────────────────
 *   · `contents` **必须以 user 结尾**：末尾是 model 时补一条
 *     `{"role":"user","parts":[{"text":"Please continue your analysis."}]}`；
 *   · `functionResponse` 的 role 必须是 `user`（tool 结果折进 user 轮）；
 *   · `tools` 只有**一组** `functionDeclarations`，按名字去重；
 *   · schema 要清洗：`type` 转小写、去掉上游不认的键；
 *   · `maxOutputTokens` 只有 Claude 模型发；
 *   · thoughtSignature 往返：签名随 tool_call 增量带出（extra_content.google），
 *     请求侧回填；无真实签名时用官方哨兵 `skip_thought_signature_validator`
 *     顶替 model 轮首个 functionCall；
 *   · `requestType` 显式发 `agent`（image 模型发 `image_gen`）。
 */

const OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
/** Google OAuth 客户端标识：随官方客户端分发的公共标识，不是用户凭据。 */
const OAUTH_CLIENT_ID = process.env.ANTIGRAVITY_CLIENT_ID
  || "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
// client_secret 由部署环境提供（公开客户端标识，但按安全规范不入源码）
const OAUTH_CLIENT_SECRET = String(process.env.ANTIGRAVITY_CLIENT_SECRET || "").trim();
const OAUTH_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
];

const PROJECT_ENDPOINT = "https://cloudcode-pa.googleapis.com/v1internal";
const CHAT_BASE = "https://daily-cloudcode-pa.googleapis.com/v1internal";
const CATALOG_BASE = "https://daily-cloudcode-pa.googleapis.com/v1internal";

const DEFAULT_THINKING_BUDGET = 32_768;
const MAX_OUTPUT_TOKENS = 64_000;
/** `contents` 末尾是 model 时补的占位文本（上游实测 逐字）。 */
const TRANSIT_DEFENSE_TEXT = "Please continue your analysis.";

/**
 * ── 动态 UA────
 * 上游会拒绝版本过旧的客户端（低于 2.23.0 拒新模型）。上游的形态是
 * `antigravity/hub/{version} (aidev_client; os_type=…; cl={changelist})`，
 * 版本从官方 Hub 自动更新 manifest 动态拉取（TTL 6h），失败回退 2.24.0。
 * changelist 是版本 → 代码变更号映射（上游校验用）。
 */
const HUB_MANIFEST_URL =
  "https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-arm64-mac.yml";
const FALLBACK_HUB_VERSION = "2.24.0";
const CHANGELISTS = { "2.23.0": "998057262", "2.24.0": "1000335682" };
const HUB_UA_TTL_MS = 6 * 3600_000;
let hubVersion = { version: FALLBACK_HUB_VERSION, at: 0 };

function platformTag() {
  if (process.platform === "darwin") return "os_type=darwin; arch=arm64";
  if (process.platform === "linux") return "os_type=linux; arch=x86_64";
  return "os_type=windows_nt; arch=x86_64";
}

/** 请求 UA：`antigravity/hub/{version} (aidev_client; …; cl={changelist})`。 */
function contentUserAgent() {
  const version = hubVersion.version || FALLBACK_HUB_VERSION;
  const cl = CHANGELISTS[version] || CHANGELISTS[FALLBACK_HUB_VERSION];
  return `antigravity/hub/${version} (aidev_client; ${platformTag()}; cl=${cl})`;
}

/** onboardUser 用的长 UA（带 google-api-nodejs-client 后缀，上游 同款）。 */
function onboardUserAgent() {
  return `${contentUserAgent()} google-api-nodejs-client/10.3.0`;
}

/** 后台刷新 Hub 版本（TTL 6h；失败保留旧值）。 */
async function refreshHubVersion() {
  const now = Date.now();
  if (now - hubVersion.at < HUB_UA_TTL_MS) return;
  hubVersion.at = now;
  try {
    // 走 directFetch 而不是裸 fetch：出站通道封闭性（硬约束 9）要求所有
    // 出网都经 safe-fetch 校验；裸 fetch 既不校验目标也不受中继作用域影响。
    // 该请求失败只影响 UA 版本号（回退 FALLBACK_HUB_VERSION），不阻断聊天。
    const res = await directFetch(HUB_MANIFEST_URL, {
      headers: { "User-Agent": "electron-builder", "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return;
    const text = await res.text();
    const version = text.match(/^version:\s*(\S+)/m)?.[1];
    if (version && /^\d+\.\d+\.\d+/.test(version)) hubVersion.version = version;
  } catch {
    // 保留旧值
  }
}

/**
 * 对外 id → 上游真名映射。
 * 另有动态规则：无后缀 `gemini-<x.y>-flash` 且版本 ≥3.6 → 追加 `-tiered`。
 * 表外 id 原样透传（远程目录下发的 id 本身就是真名）。
 */
const UPSTREAM_ALIASES = new Map([
  ["gemini-3.6-flash", "gemini-3.6-flash-tiered"],
  ["gemini-3.7-flash", "gemini-3.7-flash-tiered"],
  ["gemini-3.8-flash", "gemini-3.8-flash-tiered"],
  ["gemini-3.1-pro-high", "gemini-pro-agent"],
  ["gemini-3-pro-high", "gemini-pro-agent"],
  ["gemini-2.5-flash-lite", "gemini-2.5-flash"],
]);
const KNOWN_SUFFIXES = ["-high", "-low", "-medium", "-extra-low", "-preview", "-thinking", "-lite", "-image", "-agent", "-tiered"];

/** 内置模型兜底清单。 */
const FALLBACK_MODELS = [
  "gemini-3-flash", "gemini-3.5-flash", "gemini-3.5-flash-high", "gemini-3.5-flash-low",
  "gemini-3.5-flash-extra-low", "gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.7-flash-low",
  "gemini-3.7-flash-medium", "gemini-3.7-flash-high", "gemini-3.8-flash", "gemini-3.1-pro-low",
  "gemini-3.1-pro-high", "gemini-pro-agent", "gemini-3.1-pro-preview", "gemini-3-pro-low",
  "gemini-3-pro-high", "gemini-3-pro-preview", "gemini-2.5-flash", "gemini-2.5-flash-lite",
  "gemini-2.5-flash-thinking", "gemini-2.0-flash", "gemini-2.0-flash-exp",
  "gemini-3-pro-image", "gemini-3.1-flash-image",
].map((id) => ({ id, name: id.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()), thinking: true }));

const modelIndex = new Map(FALLBACK_MODELS.map((m) => [m.id, m]));

export function setAntigravityModels(list) {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    const id = String(item?.id || "").trim();
    if (!id) continue;
    modelIndex.set(id, {
      id,
      // 远程目录下发的 id 本身就是上游真名（表外 id 原样透传）
      upstream: String(item?.upstream || id),
      name: String(item?.name || item?.displayName || id),
      thinking: item?.thinking !== false,
    });
  }
}

export function antigravityModels() {
  return [...modelIndex.values()].map((m) => ({ id: m.id, name: m.name }));
}

/**
 * 模型名 → 上游真名。
 * 别名表精确命中 → 动态规则（≥3.6 无后缀 flash 补 -tiered）→ 目录条目 → 原样透传。
 */
function upstreamModel(modelId) {
  const key = String(modelId || "").trim();
  const alias = UPSTREAM_ALIASES.get(key);
  if (alias) return alias;
  const hit = modelIndex.get(key);
  if (hit) return hit.upstream;
  // 动态规则：gemini-<x.y>-flash（无已知后缀）且版本 ≥3.6 → -tiered
  const dynamic = key.match(/^gemini-(\d+)\.(\d+)-flash$/);
  if (dynamic && !KNOWN_SUFFIXES.some((suffix) => key.endsWith(suffix))) {
    const [major, minor] = [Number(dynamic[1]), Number(dynamic[2])];
    if (major > 3 || (major === 3 && minor >= 6)) return `${key}-tiered`;
  }
  return key;
}

// ---------------------------------------------------------------------------
// OAuth / 凭证
// ---------------------------------------------------------------------------

export function buildAntigravityAuthUrl(redirectUri, state) {
  const q = new URLSearchParams({
    client_id: OAUTH_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: OAUTH_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    state,
  });
  return `${OAUTH_AUTH_URL}?${q.toString()}`;
}

/** 用 refresh_token 换 access_token（Google 标准 token 端点，form 表单）。 */
export async function refreshAntigravity(refreshTokenValue, fetchFn = directFetchStrict) {
  if (!OAUTH_CLIENT_SECRET) {
    throw new Error(
      "Antigravity 刷新需要 Google OAuth client_secret（部署环境变量 ANTIGRAVITY_CLIENT_SECRET），请确认部署配置已加载"
    );
  }
  const body = new URLSearchParams({
    client_id: OAUTH_CLIENT_ID,
    client_secret: OAUTH_CLIENT_SECRET,
    refresh_token: refreshTokenValue,
    grant_type: "refresh_token",
  });
  // OAuth token 端点默认严格直连：refresh_token 是长期主凭证（Google 只下发一次），
  // 绝不能经中继——中继机器看得到请求体就等于拿到账号。见 net/direct-fetch.js。
  // ★ 调用方可注入 fetchFn（accounts/refresh.js 的按域白名单中继：
  //   仅当 oauth2.googleapis.com 在白名单内、且账号显式绑了中继时才换成 relayFetch）。
  const res = await fetchFn(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: body.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(json?.error_description || json?.error || `刷新失败 HTTP ${res.status}`);
    // invalid_grant = refresh_token 被吊销，账号永久失效
    if (json?.error === "invalid_grant") err.code = "credential_invalid";
    throw err;
  }
  if (!json?.access_token) return null;
  return {
    accessToken: String(json.access_token),
    refreshToken: json.refresh_token ? String(json.refresh_token) : refreshTokenValue,
    expiresIn: Number(json.expires_in) || 3600,
  };
}

/**
 * 用授权码换 token（网页登录回调）。
 *
 * ── 出网通道（登录修复批 L2）
 *   服务器直连 oauth2.googleapis.com 在国内是被墙的，所以「用户在卡上选了
 *   出网通道」时必须经那条通道发这次请求。实现上不写死通道：
 *     · 调用方传 fetchFn（gateway/paste-oauth.js 的 withLoginRelay 注入的
 *       中继 fetcher）→ 走中继；
 *     · 不传 → 保持严格直连（directFetchStrict，行为与从前完全一致）。
 *
 * ── 安全取舍
 *   换的是**一次性授权码**（不是长期 refresh_token），经中继的安全性代价
 *   与 Claude / Codex 的换票一致：用户自己选中继，那份 client_secret 本来就
 *   随授权码一起发往上游。续期（refresh）仍然默认严格直连，见 refreshAntigravity。
 */
export async function exchangeAntigravityCode(code, redirectUri, fetchFn = directFetchStrict) {
  const body = new URLSearchParams({
    client_id: OAUTH_CLIENT_ID,
    client_secret: OAUTH_CLIENT_SECRET,
    code,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  // 授权码一次性；通道由调用方决定（见上方注释）。默认严格直连 = 行为不变。
  const res = await fetchFn(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: body.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) {
    throw new Error(json?.error_description || json?.error || `授权码换取失败 HTTP ${res.status}`);
  }
  return {
    accessToken: String(json.access_token),
    refreshToken: json.refresh_token ? String(json.refresh_token) : null,
    expiresIn: Number(json.expires_in) || 3600,
  };
}

/**
 * 推理/管理请求头：上游的白名单口径——只发 Content-Type /
 * Authorization / UA 三样（原生客户端不发 x-client-* 这类扩展头，
 * 发了反而形成矛盾指纹）。
 */
function authHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "User-Agent": contentUserAgent(),
  };
}

/** 管理（目录/额度/project）请求头：project 非空带 x-goog-user-project。 */
function adminHeaders(token, project = "") {
  const headers = authHeaders(token);
  if (project) headers["x-goog-user-project"] = project;
  return headers;
}

// ── thoughtSignature 往返（上游 issue  #291 的解法）────────────
// 上游对历史回放的 functionCall 硬性要求签名：缺 → 400「Function call is
// missing a thought_signature」，伪造 → 400「Corrupted thought signature」
// （签名本体被校验，不能发明）。签名随 tool_call 增量以
// extra_content.google.thought_signature 带给客户端（Google 自家 OpenAI
// 兼容端点的官方字段），请求侧三级回填：客户端带回的 > call id 缓存 >
// 会话+函数名缓存。两档缓存各有界 2048 条。

const signatureByCallId = new Map();
const signatureBySessionName = new Map();

function cacheSignature(callId, sessionId, functionName, signature) {
  if (!signature) return;
  if (callId) {
    if (signatureByCallId.size >= 2048) signatureByCallId.delete(signatureByCallId.keys().next().value);
    signatureByCallId.set(callId, signature);
  }
  if (sessionId && functionName) {
    if (signatureBySessionName.size >= 2048) signatureBySessionName.delete(signatureBySessionName.keys().next().value);
    signatureBySessionName.set(`${sessionId}\u0000${functionName}`, signature);
  }
}

function recallSignature(callId, sessionId, functionName) {
  if (callId && signatureByCallId.has(callId)) return signatureByCallId.get(callId);
  if (sessionId && functionName) {
    const hit = signatureBySessionName.get(`${sessionId}\u0000${functionName}`);
    if (hit) return hit;
  }
  return "";
}

/** 从 loadCodeAssist/onboardUser 响应里提 project id（三键 + {id} 对象形态都收）。 */
function extractProject(json) {
  const root = json?.response && (json.response.cloudaicompanionProject || json.response.projectId) ? json.response : json;
  if (!root) return "";
  const candidate =
    root.cloudaicompanionProject ?? root.projectId ?? root.project ?? "";
  if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  if (candidate && typeof candidate === "object" && typeof candidate.id === "string") return candidate.id.trim();
  return "";
}

/**
 * 发现 GCP project（上游要求请求体带 `project`）。
 * 先 `loadCodeAssist`，没有 project 时再 `onboardUser` 轮询建一个。
 *
 * 对齐上游 *   · loadCodeAssist body 是 camelCase metadata；
 *   · onboardUser 是**snake_case**（`tier_id` + `ide_type/ide_version/ide_name`，
 *     control-plane 与 loadCodeAssist 不同形——两处实测都这么发）；
 *   · tier 选择：allowedTiers 里 isDefault → currentTier.id → "free-tier"；
 *   · onboardUser 轮询 done（最多 5 次，间隔 2s），长 UA + X-Goog-Api-Client。
 */
export async function antigravityProject(token, cached = null) {
  if (cached) return String(cached);
  await refreshHubVersion();
  try {
    const res = await directFetch(`${PROJECT_ENDPOINT}:loadCodeAssist`, {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
      signal: AbortSignal.timeout(30_000),
    });
    const json = await res.json().catch(() => null);
    const project = extractProject(json);
    if (project) return project;
    var tiers = json || {};
  } catch {
    var tiers = {};
  }
  // tier 选择：allowedTers[].isDefault → currentTier.id → "free-tier"
  const defaultTier =
    (Array.isArray(tiers.allowedTiers) && tiers.allowedTiers.find((t) => t?.isDefault === true)?.id)
    || tiers.currentTier?.id
    || "free-tier";
  const onboardBody = {
    tier_id: defaultTier,
    metadata: { ide_type: "ANTIGRAVITY", ide_version: hubVersion.version || FALLBACK_HUB_VERSION, ide_name: "antigravity" },
  };
  const headers = { ...authHeaders(token), Accept: "*/*", "User-Agent": onboardUserAgent(), "X-Goog-Api-Client": "gl-node/22.21.1" };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const res = await directFetch(`${PROJECT_ENDPOINT}:onboardUser`, {
      method: "POST",
      headers,
      body: JSON.stringify(onboardBody),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (!res) break;
    const json = await res.json().catch(() => null);
    const project = extractProject(json);
    if (project) return project;
    if (json?.done !== true) await new Promise((r) => setTimeout(r, 2000));
    else break;
  }
  throw new Error("Antigravity 无法确定 GCP project（loadCodeAssist / onboardUser 都没有返回）");
}

// ---------------------------------------------------------------------------
// 消息与工具整形
// ---------------------------------------------------------------------------

/**
 * 系统提示词清洗：
 * 删 Claude Agent SDK 身份整句；opencode 整词替换为 antigravity（大小写保持）。
 */
const CLAUDE_AGENT_SENTENCE = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

function cleanSystemText(text) {
  let out = String(text || "");
  const at = out.indexOf(CLAUDE_AGENT_SENTENCE);
  if (at >= 0) out = out.slice(0, at) + out.slice(at + CLAUDE_AGENT_SENTENCE.length);
  out = out.replace(/opencode/gi, (m) => (m === "OPENCODE" ? "ANTIGRAVITY" : m === "Opencode" ? "Antigravity" : "antigravity"));
  return out.trim();
}

/** OpenAI messages → Gemini `contents`（含 thoughtSignature 回填）。 */
export function toGeminiContents(messages, { sessionId = "" } = {}) {
  const contents = [];
  const systemParts = [];
  // 历史 tool_call id → name 配对表（functionResponse 的 name 要与 functionCall 对上）
  const callNames = new Map();
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = message?.role;
    const text = textOf(message);
    if (role === "system" || role === "developer") {
      if (text.trim()) systemParts.push(cleanSystemText(text));
      continue;
    }
    if (role === "user") {
      if (!text.trim() && !hasImage(message)) continue;
      pushParts(contents, "user", userParts(message, text));
      continue;
    }
    if (role === "assistant") {
      const parts = [];
      let sawFunctionCall = false;
      for (const call of message?.tool_calls || []) {
        const name = call?.function?.name;
        const callId = String(call?.id || "");
        if (!name) continue;
        callNames.set(callId, name);
        // 签名三级回填：客户端带回的（extra_content / 裸字段）> 缓存 > 哨兵兜底
        const fromClient =
          call?.extra_content?.google?.thought_signature
          || call?.thought_signature
          || call?.thoughtSignature
          || "";
        let signature = String(fromClient || recallSignature(callId, sessionId, name) || "");
        // 上游的官方 bypass 哨兵：model 轮**首个** functionCall 无真实签名时
        // 用它顶替（上游认这个串跳过签名校验）；同轮后续调用保持无签名形态
        if (!signature && !sawFunctionCall) {
          signature = "skip_thought_signature_validator";
        }
        sawFunctionCall = true;
        const functionCall = { name, args: parseArgs(call?.function?.arguments) };
        if (callId) functionCall.id = callId;
        // 签名挂在 part 层级（与 functionCall 平级；插错层级报 Unknown name "thoughtSignature"）
        parts.push(signature ? { functionCall, thoughtSignature: signature } : { functionCall });
      }
      if (parts.length) pushParts(contents, "model", parts);
      continue;
    }
    if (role === "tool") {
      // functionResponse 的 role 必须是 user；name 由历史 tool_call id 配对（兜底 name 字段）
      const toolCallId = String(message?.tool_call_id || "");
      const name = String(callNames.get(toolCallId) || message?.name || "tool");
      pushParts(contents, "user", [{
        functionResponse: {
          name,
          response: wrapToolResult(textOf(message)),
          ...(toolCallId ? { id: toolCallId } : {}),
        },
      }]);
    }
  }
  // contents 必须以 user 结尾
  if (contents.length && contents[contents.length - 1].role !== "user") {
    contents.push({ role: "user", parts: [{ text: TRANSIT_DEFENSE_TEXT }] });
  }
  // 首轮必须是 user
  if (contents.length && contents[0].role !== "user") {
    contents.unshift({ role: "user", parts: [{ text: TRANSIT_DEFENSE_TEXT }] });
  }
  return { contents, systemParts };
}

/** 工具结果正文 → functionResponse.response 形状（对象/数组直用，标量包一层）。 */
function wrapToolResult(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // 纯文本
  }
  return { result: text };
}

/** 连续同角色轮次合并（上游不接受相邻同角色）。 */
function pushParts(contents, role, parts) {
  const last = contents[contents.length - 1];
  if (last && last.role === role) {
    last.parts.push(...parts);
    return;
  }
  contents.push({ role, parts });
}

function textOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((p) => p?.type === "text").map((p) => p.text || "").join("\n");
  }
  return "";
}

function hasImage(message) {
  return Array.isArray(message?.content) && message.content.some((p) => p?.type === "image_url");
}

function userParts(message, text) {
  const parts = [];
  if (text) parts.push({ text });
  for (const part of Array.isArray(message?.content) ? message.content : []) {
    if (part?.type === "image_url" && part.image_url?.url) {
      const m = String(part.image_url.url).match(/^data:([^;]+);base64,(.*)$/);
      if (m) parts.push({ inlineData: { mimeType: m[1], data: m[2] } });
    }
  }
  return parts.length ? parts : [{ text: "" }];
}

function parseArgs(value) {
  if (value == null) return {};
  if (typeof value === "object") return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * JSON Schema 清洗：`type` 转小写、去掉上游不认的键、空对象补属性占位。
 * 上游对不认识的 schema 键是**报错**而不是忽略。
 */
const DROP_SCHEMA_KEYS = new Set([
  "$schema", "additionalProperties", "$id", "$ref", "definitions", "$defs",
  "examples", "default", "title", "const", "exclusiveMinimum", "exclusiveMaximum",
]);

export function cleanSchema(schema) {
  if (!schema || typeof schema !== "object") return { type: "object", properties: {} };
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (DROP_SCHEMA_KEYS.has(key)) continue;
    if (key === "type" && typeof value === "string") {
      out.type = value.toLowerCase();
      continue;
    }
    if (key === "properties" && value && typeof value === "object") {
      const props = {};
      for (const [name, sub] of Object.entries(value)) props[name] = cleanSchema(sub);
      out.properties = props;
      continue;
    }
    if (key === "items") {
      out.items = cleanSchema(value);
      continue;
    }
    if ((key === "anyOf" || key === "oneOf" || key === "allOf") && Array.isArray(value)) {
      // 上游不认这三者：展开成第一条
      const first = value.find((v) => v && typeof v === "object");
      if (first) return cleanSchema(first);
      continue;
    }
    if (key === "required" && Array.isArray(value)) {
      out.required = value.filter((v) => typeof v === "string");
      continue;
    }
    out[key] = value;
  }
  if (out.type === "object" && (!out.properties || !Object.keys(out.properties).length)) {
    // 空对象 schema 上游会拒：补一个可选占位属性
    out.properties = out.properties || {};
  }
  return out;
}

/** OpenAI tools → Gemini 单组 functionDeclarations（按名字去重）。 */
export function toFunctionDeclarations(tools) {
  if (!Array.isArray(tools) || !tools.length) return null;
  const seen = new Set();
  const decls = [];
  for (const tool of tools) {
    const fn = tool?.type === "function" ? tool.function : tool?.function;
    if (!fn?.name || seen.has(fn.name)) continue;
    seen.add(fn.name);
    decls.push({
      name: String(fn.name).slice(0, 64),
      ...(fn.description ? { description: String(fn.description).slice(0, 1024) } : {}),
      parameters: cleanSchema(fn.parameters),
    });
  }
  return decls.length ? [{ functionDeclarations: decls }] : null;
}

/**
 * 稳定派生 sessionId（官方客户端发「大负整数」；Manager 的 FNV-1a 64 位变体逐字）：
 * `hash = -3750763034362895579; hash = hash*1099511628211 ^ byte`（64 位回绕）。
 * 输入取 project|model|system|首条 user 文本 —— 同一会话内稳定，不同会话不撞。
 */
export function deriveSessionId(seed) {
  const text = String(seed || "");
  let hash = 0xcbf29ce484222325n; // FNV-1a 64 位偏移基（-3750763034362895579 的无符号形态）
  for (let i = 0; i < text.length; i += 1) {
    hash = BigInt.asUintN(64, hash * 1099511628211n) ^ BigInt(text.charCodeAt(i) & 0xff);
  }
  return BigInt.asIntN(64, hash).toString();
}

// ---------------------------------------------------------------------------
// 聊天
// ---------------------------------------------------------------------------

export async function callAntigravityChat({ token, bodyBuffer, modelId, meta = {} }) {
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  await refreshHubVersion();
  const project = await antigravityProject(token, meta.project);
  const model = modelIndex.get(String(modelId || "")) || null;
  // sessionId 要先算出来：thoughtSignature 的回填缓存与会话 id 相关
  const sessionId = deriveSessionId(
    `${project}|${upstreamModel(modelId)}|${systemTextOf(body?.messages)}|${firstUserTextOf(body?.messages)}`
  );
  const { contents, systemParts } = toGeminiContents(body?.messages, { sessionId });
  if (!contents.length) throw new Error("Antigravity 请求缺少有效消息");

  const declarations = toFunctionDeclarations(body?.tools);
  const toolChoiceNone = String(body?.tool_choice || "") === "none";
  const upstreamName = upstreamModel(modelId);
  const isClaudeModel = /claude/i.test(upstreamName);

  // 思考档位：level 型模型用
  // thinkingLevel（gemini-3.8-flash-high 等），budget 型用 thinkingBudget；
  // reasoning_effort 档位映射优先（off → 不注入）。
  const effortValue = String(body?.reasoning_effort || "").trim().toLowerCase();
  const isLevelModel = /-(high|medium|low)$/.test(upstreamName);
  let thinkingConfig = null;
  if (effortValue === "off" || effortValue === "none") {
    thinkingConfig = null;
  } else if (isLevelModel) {
    const level = effortValue.match(/^(minimal|low|medium|high|maximal)$/)
      ? effortValue.replace("minimal", "low").replace("maximal", "high")
      : upstreamName.match(/-(high|medium|low)$/)?.[1] || "high";
    thinkingConfig = { includeThoughts: true, thinkingLevel: level };
  } else {
    const effortBudget = effortThinkingBudget(body?.reasoning_effort);
    const thinkingBudget = effortBudget != null
      ? effortBudget
      : model?.thinking === false ? 0 : (model?.thinkingBudget || DEFAULT_THINKING_BUDGET);
    if (thinkingBudget > 0) thinkingConfig = { includeThoughts: true, thinkingBudget };
  }

  // maxOutputTokens：Claude 模型才发；Claude 下还要满足 > thinkingBudget 的不变量
  let maxOutput = Number(body?.max_tokens) || 32768;
  if (thinkingConfig?.thinkingBudget && maxOutput <= thinkingConfig.thinkingBudget) {
    maxOutput = thinkingConfig.thinkingBudget + 8192;
  }
  maxOutput = Math.min(maxOutput, MAX_OUTPUT_TOKENS);

  const generationConfig = {
    temperature: typeof body?.temperature === "number" ? body.temperature : 1.0,
    topP: typeof body?.top_p === "number" ? body.top_p : 1.0,
    topK: 40,
  };
  if (isClaudeModel) generationConfig.maxOutputTokens = maxOutput;
  if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;

  const request = { generationConfig, contents };
  if (systemParts.length) {
    request.systemInstruction = { role: "user", parts: [{ text: systemParts.join("\n\n") }] };
  }
  if (declarations && !toolChoiceNone) {
    request.tools = declarations;
    request.toolConfig = { functionCallingConfig: { mode: "VALIDATED" } };
  }
  request.sessionId = sessionId;

  // requestType：模型名含 image → image_gen，其余缺省 agent
  const envelope = {
    model: upstreamName,
    userAgent: isEnterpriseEmail(meta.email) ? "jetski" : "antigravity",
    requestType: /image/i.test(upstreamName) ? "image_gen" : "agent",
    project,
    requestId: `agent-${randomUUID()}`,
    request,
  };

  const res = await directFetch(`${CHAT_BASE}:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: { ...authHeaders(token), Accept: "text/event-stream" },
    body: JSON.stringify(envelope),
    signal: AbortSignal.timeout(300_000),
  });
  if (res.status === 401 || res.status === 403) {
    const err = new Error(`Antigravity 鉴权失败（HTTP ${res.status}）`);
    err.code = "credential_invalid";
    throw err;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Antigravity 上游 HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  // 上游是 v1internal 信封的 SSE，需要翻译成 OpenAI SSE
  return translateStream(res, String(modelId || ""), sessionId);
}

/** 邮箱判定：企业号（非 gmail/googlemail）用 jetski 身份。 */
function isEnterpriseEmail(email) {
  const value = String(email || "").toLowerCase();
  return Boolean(value) && !value.endsWith("@gmail.com") && !value.endsWith("@googlemail.com");
}

/** reasoning_effort 档位 → thinkingBudget。 */
function effortThinkingBudget(effort) {
  const value = String(effort || "").trim().toLowerCase();
  if (!value) return null;
  if (value === "off" || value === "none") return 0;
  const ranks = { minimal: 0, low: 1, medium: 2, high: 3, maximal: 4 };
  const rank = ranks[value];
  if (rank == null) return null;
  if (rank <= 1) return 1000;
  if (rank === 2) return 4000;
  return 10000;
}

function systemTextOf(messages) {
  const parts = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = message?.role;
    if (role === "system" || role === "developer") {
      const text = textOf(message);
      if (text.trim()) parts.push(text);
    }
  }
  return parts.join("\n");
}

function firstUserTextOf(messages) {
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role === "user") {
      const text = textOf(message);
      if (text.trim()) return text;
    }
  }
  return "";
}

/**
 * v1internal SSE → OpenAI SSE。
 *
 * 上游帧形如 `data: {"response":{"candidates":[{"content":{"parts":[…]}}]}}`，
 * 其中 `parts` 的 `text` 是**增量**（不是累积值，与 CatPaw 相反）。
 * `thought: true` 的 part 属于 reasoning。
 */
function translateStream(res, model, sessionId = "") {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const chunk = (delta, finish = null, usage = null) => `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  })}\n\n`;

  const reader = res.body.getReader();
  let cancelled = false;
  const stream = new ReadableStream({
    async start(controller) {
      let buffer = "";
      let toolIndex = 0;
      let finished = false;
      let usage = null;
      // 上游常把 thoughtSignature 放在 functionCall 前的独立 part：暂存给紧随的调用
      let pendingSignature = "";
      const emit = (text) => {
        if (!cancelled) controller.enqueue(encoder.encode(text));
      };
      emit(chunk({ role: "assistant", content: "" }));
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
            if (!payload || payload === "[DONE]") continue;
            let json;
            try { json = JSON.parse(payload); } catch { continue; }
            if (json?.error) {
              const msg = json.error?.message || "上游返回错误";
              emit(chunk({ content: `\n[Antigravity 错误] ${msg}` }, "stop"));
              finished = true;
              break;
            }
            const response = json?.response || json;
            const candidate = response?.candidates?.[0];
            const meta = response?.usageMetadata;
            if (meta) {
              const prompt = Number(meta.promptTokenCount) || 0;
              const candidates = Number(meta.candidatesTokenCount) || 0;
              const thoughts = Number(meta.thoughtsTokenCount) || 0;
              const total = Number(meta.totalTokenCount) || prompt + candidates + thoughts;
              usage = {
                prompt_tokens: prompt,
                completion_tokens: candidates + thoughts,
                total_tokens: total,
                ...(Number(meta.cachedContentTokenCount) > 0
                  ? { prompt_tokens_details: { cached_tokens: Number(meta.cachedContentTokenCount) } }
                  : {}),
              };
            }
            if (!candidate) continue;
            for (const part of Array.isArray(candidate?.content?.parts) ? candidate.content.parts : []) {
              if (typeof part?.text === "string" && part.text) {
                // thought: true 是思考过程，走 reasoning_content
                const key = part.thought === true ? "reasoning_content" : "content";
                emit(chunk({ [key]: part.text }));
              }
              // 独占一帧的签名 part：暂存给紧随其后的 functionCall
              if (typeof part?.thoughtSignature === "string" && part.thoughtSignature) {
                pendingSignature = part.thoughtSignature;
              }
              if (part?.functionCall?.name) {
                const callId = String(part.functionCall.id || `call_${randomUUID().replace(/-/g, "").slice(0, 20)}`);
                const name = String(part.functionCall.name);
                const signature = pendingSignature || "";
                pendingSignature = "";
                // 签名写两档缓存，下一轮请求侧回填（客户端不回传时也能续上）
                cacheSignature(callId, sessionId, name, signature);
                const toolCall = {
                  index: toolIndex,
                  id: callId,
                  type: "function",
                  function: {
                    name,
                    arguments: JSON.stringify(part.functionCall.args || {}),
                  },
                };
                if (signature) toolCall.extra_content = { google: { thought_signature: signature } };
                emit(chunk({ tool_calls: [toolCall] }));
                toolIndex += 1;
              }
            }
            const reason = candidate?.finishReason;
            if (reason && !finished) {
              // Gemini finishReason → OpenAI（SAFETY 族 → content_filter，其余 → stop）
              const finish = toolIndex > 0 ? "tool_calls"
                : reason === "MAX_TOKENS" ? "length"
                  : ["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT"].includes(reason) ? "content_filter"
                    : "stop";
              emit(chunk({}, finish, usage));
              finished = true;
            }
          }
          if (finished && reader) break;
        }
        if (!cancelled) {
          if (!finished) {
            emit(chunk({}, toolIndex > 0 ? "tool_calls" : "stop", usage));
          }
          emit("data: [DONE]\n\n");
        }
      } catch (err) {
        if (!cancelled) {
          emit(chunk({ content: `\n[Antigravity 流错误] ${err.message}` }, "stop"));
          emit("data: [DONE]\n\n");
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

/** 模型目录（远程优先，失败回落内置清单）。响应的 models 是「以 id 为键的对象」。 */
export async function antigravityCatalog(token, project) {
  await refreshHubVersion();
  try {
    const res = await directFetch(`${CATALOG_BASE}:fetchAvailableModels`, {
      method: "POST",
      headers: adminHeaders(token, project || ""),
      body: JSON.stringify(project ? { project } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const json = await res.json().catch(() => null);
    const raw = json?.models || json?.response?.models || {};
    // 对象形态（id 为键）为主，数组形态防御性兼容
    const entries = Array.isArray(raw)
      ? raw.map((item) => [String(item?.name || item?.id || ""), item])
      : Object.entries(raw || {});
    const out = [];
    for (const [id, item] of entries) {
      const key = String(id || "").trim();
      if (!key) continue;
      // 只列 Gemini（没实现的 claude-*/gpt-oss-* 通道不广告）
      if (!/^gemini-/.test(key)) continue;
      const info = item && typeof item === "object" ? item : {};
      out.push({
        id: key,
        upstream: key,
        name: String(info?.displayName || key),
        thinking: info?.supportsThinking !== false,
        thinkingBudget: Number(info?.thinkingBudget) || undefined,
      });
    }
    if (out.length) {
      setAntigravityModels(out);
      return antigravityModels();
    }
  } catch {
    // 目录拉取失败不影响聊天
  }
  return antigravityModels();
}

/**
 * 余额 / 配额读数。
 *
 * 上游约束（出处 Manager `quota.rs`）：
 *   POST {base}/v1internal:retrieveUserQuotaSummary
 *   → { groups: [ { displayName, buckets: [ { bucketId, window,
 *        remainingFraction, resetTime } ] } ] }
 *
 * ── 只给比例，没有绝对量 ────────────────────────────────────
 * 上游返回 `remainingFraction`（0~1 的**剩余比例**），没有「还剩多少 token」
 * 这种绝对数。所以 credits 保持 null，把比例折成「总 100 / 已用 100×(1-f)」，
 * 让积分页的进度条能画出来，并在 note 里说明这是比例口径。
 *
 * **不能填 0**：选路会跳过「余额 ≤ 1」的账号，写 0 等于把一个额度充足的账号
 * 从池子里剔掉。不知道就留空，不参与判定。
 *
 * ── 分组与窗口 ──────────────────────────────────────────────
 * 组名常见 `Gemini Models` / `Claude and GPT models`；window 实测 `5h` / `weekly`。
 * 组名去掉结尾的 ` Models`（与 Manager 前端同一处理），读起来更短。
 */
export async function antigravityBalance(token, meta = {}) {
  if (!token) return { plan: "Antigravity", credits: null, quotas: {}, note: "账号缺少 access_token" };
  const project = String(meta.projectId || meta.project || "");
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": String(meta.userAgent || "vscode/1.99.0 (Antigravity/1.15.8)"),
  };
  if (project) headers["x-goog-user-project"] = project;
  try {
    const res = await directFetch(`${CHAT_BASE}:retrieveUserQuotaSummary`, {
      method: "POST",
      headers,
      body: JSON.stringify(project ? { project } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 401 || res.status === 403) {
      const err = new Error("Antigravity 凭据无效或已过期，请重新授权");
      err.code = "credential_invalid";
      throw err;
    }
    if (!res.ok) throw new Error(`配额接口 HTTP ${res.status}`);
    const body = await res.json().catch(() => null);
    const groups = Array.isArray(body?.groups) ? body.groups : [];
    if (groups.length === 0) {
      return { plan: "Antigravity", credits: null, quotas: {}, note: "上游未返回配额分组" };
    }

    const quotas = {};
    for (const group of groups) {
      const name = String(group?.displayName || "配额")
        .replace(/\s*models?$/i, "")
        .replace(/Claude and GPT/i, "Claude/GPT");
      for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
        const fraction = Number(bucket?.remainingFraction);
        if (!Number.isFinite(fraction)) continue;
        // 上游只给剩余比例时按「总额 100」折算，便于与其它渠道的进度条同口径
        const label = `${name} · ${bucket?.window || bucket?.bucketId || "窗口"}`;
        quotas[label] = {
          used: Number(((1 - fraction) * 100).toFixed(2)),
          total: 100,
          percent: true,
          resetAt: bucket?.resetTime ? String(bucket.resetTime) : null,
        };
      }
    }
    if (Object.keys(quotas).length === 0) {
      return { plan: "Antigravity", credits: null, quotas: {}, note: "配额分组里没有可读的比例" };
    }
    return {
      plan: "Antigravity",
      credits: null,
      quotas,
      note: "上游只给剩余比例（0~100），不是绝对 token 数",
    };
  } catch (err) {
    if (err?.code === "credential_invalid") throw err;
    return { error: err?.message || "Antigravity 配额查询失败" };
  }
}
