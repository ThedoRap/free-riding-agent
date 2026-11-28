import { createHash, randomBytes, randomUUID } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { markQuotaExhausted } from "./quota-marker.js";
import { loginExchangeErrorText } from "./login-error-text.js";
import { logWarn } from "./logbuf.js";

/**
 * Accio（阿里 WorkBuddy 系 / phoenix 网关）上游适配器。
 * 上游实测 ：上游客户端（endpoints/auth/protocol/stream/chat/models/balance/refresh/oauth）。
 *
 * - 业务网关：https://phoenix-gw.alibaba.com（**国际/国内两地区共用同一个 host**），
 *   差别只在 `x-package-region` 头（GLOBAL / CN）与登录站点。
 * - **token 不走 Authorization**（2026-09 实测，桌面端一个请求都不带它）：
 *   业务 GET 把 `accessToken` 拼进 query、POST 放进 JSON body；推理把 `token` 放进 body。
 *   多一个上游没见过的头只会徒增风控面。
 * - 推理：POST {gw}/api/adk/llm/generateContent?sg_k=<md5(requestId)>，SSE，
 *   body 是 Gemini 风格的 protobuf-JSON（contents / system_instruction / tools）。
 * - 上游只有流式；本适配器把 ADK 帧翻译成 OpenAI chunk SSE，非流式由网关聚合层收口。
 * - **没有签到**：桌面端全包检索无「签到 / checkin」（上游实测 mod.rs 模块头）。
 */

const GATEWAY_BASE = (process.env.ACCIO_GATEWAY_BASE || "https://phoenix-gw.alibaba.com").replace(/\/+$/, "");
const ADK_LLM_PATH = "/api/adk/llm";
const OAUTH_TOKEN_PATH = "/api/oauth/token";
const REFRESH_TOKEN_PATH = "/api/auth/refresh_token";
const USER_INFO_PATH = "/api/auth/userinfo";
const QUOTA_PATH = "/api/entitlement/quota";
const SUBSCRIPTION_CURRENT_PATH = "/api/entitlement/currentSubscription";
// 模型目录打 v1（完整清单）：2026-09 实测国际版账号 v1 给 9 家 provider / 69 个模型，
// v2 只有 6 家 / 46 个 —— v2 少了 deepseek、moonshot、zhipu 三家。v2 只作回落。
const MODEL_CONFIG_PATH = "/api/llm/config";
const MODEL_CONFIG_PATH_V2 = "/api/llm/config/v2";

/** OAuth 客户端 id（桌面端常量；两地区逐字相同）。 */
const CLIENT_ID = "accio-work";
/** ADK 推理请求的租户（桌面端默认 ADK_TENANT）。 */
const DEFAULT_TENANT = "accio-agent";
/** ADK 推理请求的来源标记（桌面端默认 ADK_IAI_TAG）。 */
const DEFAULT_IAI_TAG = "phoenix-desktop";
/** 业务请求语言（额度与目录文案不参与界面展示，固定 en）。 */
const ACCEPT_LANGUAGE = "en";

/**
 * 两地区客户端常量，逐字照抄参考实现的端点表（2026-11-24 版）。
 *
 * 国际版出自 `_ref-agent2providers/wasm/accio/src/endpoints.rs`：
 *   VERSION = "0.34.4"、APP_KEY = "OneChat"、USER_AGENT = "agent2api-accio/3.3.0"、REGION = "GLOBAL"
 * 国内版出自 `_ref-agent2providers/wasm/accio-cn/src/endpoints.rs`：
 *   VERSION = "0.34.4"、APP_KEY = "OneChat"、USER_AGENT = "agent2api-accio/3.3.0"、REGION = "CN"
 * 两地当前取值相同，但仍按地区分开保存：上游改任一边时只改对应对象，
 * 不会因为「改国际版顺手把国内版也改了」而错配。
 */
export const ACCIO_INTL_CLIENT = Object.freeze({
  VERSION: "0.34.4",
  APP_KEY: "OneChat",
  USER_AGENT: "agent2api-accio/3.3.0",
  REGION: "GLOBAL",
});
export const ACCIO_CN_CLIENT = Object.freeze({
  VERSION: "0.34.4",
  APP_KEY: "OneChat",
  USER_AGENT: "agent2api-accio/3.3.0",
  REGION: "CN",
});
function clientOf(region) {
  return region === "CN" ? ACCIO_CN_CLIENT : ACCIO_INTL_CLIENT;
}

/**
 * 推理请求头 `appKey`（**必带**）。
 *
 * 2026-09 实测：不带它打 generateContent，上游**不报错**，而是回一段
 * 「Your app version is no longer supported. Please update…」的普通文本
 * —— HTTP 200、data: 帧，形态与正常回答完全一样，会被当成模型输出吐给下游。
 * 参考实现（wasm/accio/src/endpoints.rs::APP_KEY）的取值是 "OneChat"；
 * 实测任意**非空**串都能过（上游只校验「有没有」），保留 ACCIO_APP_KEY 覆盖入口。
 * 只用于推理接口：业务接口（目录/额度/资料）按参考实现 network.rs::headers() 不带它。
 */
function appKey(region) {
  const fromEnv = String(process.env.ACCIO_APP_KEY || "").trim();
  return fromEnv || clientOf(region).APP_KEY;
}

/** 两个地区 = 两个 provider（accio 国际 / accio-cn 国内），同一份实现按地区参数化。 */
function regionOf(providerId) {
  return providerId === "accio-cn" ? "CN" : "GLOBAL";
}
function loginBase(region) {
  return region === "CN" ? "https://www.accio-ai.com" : "https://www.accio.com";
}

/**
 * 请求头 `x-os` 的取值（参考 network.rs::os()，逐字）：
 * 运行时平台 win → "windows"、mac → "macos"、linux → "linux"。
 * 本仓只有 Node 的 process.platform 可用，按同一映射折叠。
 */
function accioOs() {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "macos";
  return "linux";
}

/**
 * 请求头取值是否合法（参考 credentials.rs::header_safe，逐字口径）：
 * 非空、≤ 4096 字节、全部字节落在可打印 ASCII（32..126）。
 * 非法值一律回落，不把控制字符 / 非 ASCII 塞进请求头（fetch 会直接抛错）。
 *
 * 调用前按参考 util::text 的口径 trim 过（参考解析时先 trim 再判 header_safe），
 * 纯空白因此等价于空值。
 */
export function accioHeaderSafe(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length === 0 || text.length > 4096) return false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 32 || code > 126) return false;
  }
  return true;
}

/**
 * 推理请求头 `utdid`（设备标识）。
 *
 * 参考实现 `credentials.rs::ensure_device` 的**存量账号**口径：
 *   · 已有合法设备标识（meta.utdid / deviceId）→ 原样使用；
 *   · 否则 `desktop-<md5(userId 或 accessToken)>` —— 同一份凭据每次算出同一个值。
 * 上游 WAF（2026-11-25 线上单变量实验）只认 `utdid`，缺了就回 HTTP 200 +
 * text/html 拦截页（bxpunish: 1），所以这个头是推理路径的硬要求。
 *
 * @param {object} meta 账号 meta（可含 utdid）
 * @param {string} fallbackSeed 兜底种子；调用方传 `meta.userId || accessToken`
 * @returns {string} 合法的头值（`desktop-<32 位 hex>` 或原值）
 */
export function accioDeviceId(meta = {}, fallbackSeed = "") {
  const existing = meta && typeof meta === "object" ? meta.utdid : "";
  if (accioHeaderSafe(existing)) return String(existing).trim();
  return `desktop-${createHash("md5").update(String(fallbackSeed || "")).digest("hex")}`;
}

/**
 * **新账号**的设备标识：参考 `credentials.rs::ensure_device` 的 new_account 口径 ——
 * `desktop-<uuid 去掉连字符>`。入库时写入 `meta.utdid`，之后一直复用这个值。
 */
export function newAccioDeviceId() {
  return `desktop-${randomUUID().replace(/-/g, "")}`;
}

/** 请求头 `sgcookie`（可选）：参考 credentials.rs::sgcookie —— 非法值等同没有。 */
function accioSgcookie(meta) {
  const cookie = meta?.sgcookie;
  return accioHeaderSafe(cookie) ? String(cookie).trim() : "";
}

/**
 * 业务接口的通用请求头（逐字对齐参考实现 network.rs::headers()，2026-11-24 版）：
 * Content-Type / Accept / Accept-Language / x-language / x-platform / x-os /
 * x-app-version / x-package-region / User-Agent。刻意不带 Authorization。
 * 也**不带** appKey / version / utdid / sgcookie —— 参考实现只在推理请求（chat_headers）带。
 */
function apiHeaders(region) {
  const client = clientOf(region);
  return {
    "Content-Type": "application/json",
    Accept: "application/json",
    "Accept-Language": ACCEPT_LANGUAGE,
    "x-language": ACCEPT_LANGUAGE,
    "x-platform": "desktop",
    "x-os": accioOs(),
    "x-app-version": client.VERSION,
    "x-package-region": client.REGION,
    "User-Agent": client.USER_AGENT,
  };
}

/**
 * 推理请求头（逐字对齐参考实现 network.rs::chat_headers）：
 * 在 headers() 基础上把 Accept 换成 text/event-stream，追加「必带」的
 * appKey / version / utdid，`sgcookie` 仅在 meta 里有合法值时带。
 */
function chatHeaders(region, meta, token) {
  const client = clientOf(region);
  const headers = {
    ...apiHeaders(region),
    Accept: "text/event-stream",
    appKey: appKey(region),
    version: client.VERSION,
    // WAF 硬要求：缺了它上游回 HTTP 200 + text/html 拦截页（bxpunish: 1）
    utdid: accioDeviceId(meta, meta?.userId || token),
  };
  const cookie = accioSgcookie(meta);
  if (cookie) headers.sgcookie = cookie;
  return headers;
}

async function requestJson(url, init = {}) {
  const effectiveInit = init.signal ? init : { ...init, signal: AbortSignal.timeout(20_000) };
  const res = await directFetch(url, effectiveInit);
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { res, body, text };
}

/** 上游响应常见两层信封（{success, data:{…}}）；取内层。 */
function unwrapData(payload) {
  return payload && typeof payload.data === "object" && payload.data !== null ? payload.data : payload;
}

// ---------------------------------------------------------------------------
// 错误分类（protocol.rs 的 classify_upstream_error，逐字对齐）
// ---------------------------------------------------------------------------

const QUOTA_HINTS = [
  "积分",
  "余额",
  "额度",
  "quota",
  "insufficient",
  "credit",
  "exceeded",
  "limit reached",
  "rate limit",
  "too many requests",
];
const AUTH_HINTS = ["unauthorized", "not logged in", "invalid token", "token expired", "invalid_token", "not_login", "login required"];

/**
 * 上游错误的粗分类。为什么文案也要看：上游把额度不足放在 HTTP 400/200 的
 * body 里（桌面端自己的判断就是匹配「积分/余额…不足」这类文案），只看状态码
 * 会把「余额耗尽」当普通 400 透传，账号不进冷却，下一个请求还会选它。
 */
function classifyUpstreamError(status, message) {
  const lower = String(message || "").toLowerCase();
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "quota";
  if (AUTH_HINTS.some((hint) => lower.includes(hint))) return "auth";
  if (QUOTA_HINTS.some((hint) => lower.includes(hint))) return "quota";
  return "other";
}

/** 上游错误 → 网关状态码：额度用尽 429（换号）、凭证失效 401（刷新重试）、其余 502。 */
function errorStatus(kind) {
  return kind === "quota" ? 429 : kind === "auth" ? 401 : 502;
}

/** 合成一个非 2xx 的错误 Response（upstream 的 special 分支按状态码冷却换号）。 */
function errorResponse(status, message, headers = {}, code = "") {
  const error = code ? { message, code } : { message };
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/**
 * 风控拦截页的识别（参考 chat.rs::classify_http 与 network.rs::read，逐字口径）：
 * 响应头 `bxpunish: 1`，或 content-type 含 text/html / application/xhtml+xml。
 *
 * ── 为什么状态 503 + x-refused ────────────────────────────────
 * 这是出口 IP 级的风控，与账号无关：换号只会把所有账号各撞一次拦截页
 * （并逐个打进冷却）。`gateway/upstream.js` 对 `x-refused` 的处置是直接抛
 * UpstreamError（retry/换号均不生效，只失败一次）；503 是给客户端的可读状态。
 * 错误码 `accio_challenge_required` 与参考实现的 `.with_code(...)` 一致。
 */
const CHALLENGE_CODE = "accio_challenge_required";
const CHALLENGE_MESSAGE = "Accio 风控拦截（需网页验证），请在官方客户端确认账号状态后重试";
function challengeResponse() {
  return errorResponse(
    503,
    CHALLENGE_MESSAGE,
    { "x-refused": CHALLENGE_CODE },
    CHALLENGE_CODE
  );
}
/** 该响应是否是风控拦截页（只读头，不读体）。 */
function isChallengeResponse(res) {
  const punish = res.headers.get("bxpunish");
  if (punish === "1") return true;
  const mime = String(res.headers.get("content-type") || "").toLowerCase();
  return mime.includes("text/html") || mime.includes("application/xhtml+xml");
}

// ---------------------------------------------------------------------------
// 模型目录（静态兜底 = 上游实测 FALLBACK 表；发送名就是对外 id）
// ---------------------------------------------------------------------------

/**
 * 静态兜底清单（上游实测 models::FALLBACK，2026-09/10 实测逐条写死）：
 * (id=发送名, 展示名, 思考档位, 默认, 档位落点)。
 *
 * 落点由上游目录条目的 `protocol` 字段决定（不能按模型名猜：上游把名字换成了
 * 不透明代号，contains("gpt") 全部失效）：
 *   - responses / openai → properties（实测 GPT/MiniMax 系只有 properties 能出思考内容）
 *   - 空（Claude / Gemini 系）→ 顶层；Gemini 系放 properties 直接 400
 *     （`Unknown name "reasoning_effort"`）
 * 兜底取「顶层」：三种模型上都不报错（放顶层只是不产生思考内容，好过 400）。
 *
 * 对外 id 走 STABLE_IDS 双轨（老名字对外、代号发送，见 accioStableId）：
 * 动态模型通道（applyDynamicProviderModels）不保留自定义字段，因此 upstreamKey/
 * 档位/落点另存进程内 dynamicModelMeta，重启后由 rebuildAccioModelMeta 从
 * 持久化目录恢复。
 */
const ACCIO_STATIC_MODELS = [
  { id: "gemini-3-flash-preview", name: "Gemini 3 Flash", efforts: ["low", "high"], placement: "top" },
  { id: "gemini-3.1-pro-preview", name: "Gemini 3.1 Pro", efforts: ["low", "high"], placement: "top" },
  { id: "qwen3.6-plus", name: "Qwen 3.6 Plus", efforts: [], placement: "top" },
  { id: "qwen3-max-2026-01-23", name: "Qwen 3 Max", efforts: [], placement: "top" },
  { id: "gpt-5.4", name: "GPT 5.4", efforts: ["low", "high"], placement: "properties" },
  { id: "gpt-5.2-1211", name: "GPT 5.2", efforts: ["low", "high"], placement: "properties" },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", efforts: ["low", "medium", "high", "max"], placement: "top" },
  { id: "claude-opus-4-6", name: "Claude Opus 4.6", efforts: ["low", "medium", "high", "max"], placement: "top" },
  { id: "glm-5", name: "GLM-5", efforts: [], placement: "top" },
  { id: "MiniMax-M2.5", name: "MiniMax M2.5", efforts: [], placement: "properties" },
];
const STATIC_MODEL_MAP = new Map(ACCIO_STATIC_MODELS.map((model) => [model.id.toLowerCase(), model]));

/**
 * 远程目录刷新后的「发送名 → 条目」表（含 upstreamKey / 档位 / 落点）。
 * 进程级缓存：重启丢失后回退静态表，直到下一次刷新目录。
 * 上游的重启语义靠持久化目录缓存；本网关的动态模型存储不保留这些字段，
 * 只能进程内记住（刷新一次即恢复）。
 */
const dynamicModelMeta = new Map(); // id(lower) → { upstreamKey, efforts, placement }

function modelMeta(modelId) {
  const key = String(modelId || "").toLowerCase();
  const known =
    dynamicModelMeta.get(key) || STATIC_MODEL_MAP.get(key) || STATIC_MODEL_MAP.get(String(modelId || "").toLowerCase());
  // 表外模型**不猜发送名**：远程目录刷新（accioModels）把上游真名记进
  // dynamicModelMeta，静态兜底表之外的 id 在没刷新过目录时应当 400 提示刷新，
  // 而不是把客户端随手写的名字原样发上游（上游对未知名要么 400 要么静默落默认）。
  return known || { upstreamKey: "", efforts: [], placement: "top" };
}

/**
 * 通用 6 档思考等级的序（reasoning_rank）；表外值返回 null。
 * 档位按模型自己声明的集合就近收敛：发一个它没声明的档位要么被忽略要么 400。
 */
const EFFORT_RANK = { minimal: 0, low: 1, medium: 2, high: 3, max: 4 };
function resolveEffort(level, efforts) {
  if (!Array.isArray(efforts) || efforts.length === 0) return null;
  const wanted = EFFORT_RANK[String(level || "").toLowerCase()];
  if (wanted == null) return null;
  let best = null;
  for (const effort of efforts) {
    const rank = EFFORT_RANK[String(effort).toLowerCase()];
    if (rank == null) continue;
    const distance = Math.abs(rank - wanted);
    if (best == null || distance < best.distance) best = { distance, effort };
  }
  // 声明了档位但没有一个落在通用档表里（上游加了新词）→ 用第一个，至少是它自己声明过的取值
  return best ? best.effort : efforts[0];
}

// ---------------------------------------------------------------------------
// 请求体构造（protocol.rs build_upstream_body，逐点对齐）
// ---------------------------------------------------------------------------

/** OpenAI content（字符串或分块数组）→ ADK parts（只收 text / image_url）。 */
function contentToParts(content, parts) {
  if (typeof content === "string") {
    if (content) parts.push({ text: content });
    return;
  }
  if (!Array.isArray(content)) return;
  for (const item of content) {
    if (item?.type === "text" || item?.type === "input_text" || item?.type === "output_text") {
      if (item.text) parts.push({ text: item.text });
    } else if (item?.type === "image_url" || item?.type === "input_image") {
      // OpenAI 两种形态：{image_url:{url}} 与 {image_url:"…"}
      const url = item.image_url?.url || (typeof item.image_url === "string" ? item.image_url : "") || item.url || "";
      const part = imagePart(url);
      if (part) parts.push(part);
    }
  }
}

/** 图片 URL → ADK part：data URI 走 inline_data（base64），其余远程 URL 走 file_data。 */
function imagePart(url) {
  const raw = String(url || "").trim();
  if (!raw) return null;
  if (raw.startsWith("data:")) {
    const comma = raw.indexOf(",");
    if (comma < 0) return null;
    const meta = raw.slice(5, comma);
    if (!meta.includes("base64")) return null; // 只处理 base64 内联
    const mime = meta.split(";")[0] || "image/png";
    return { inline_data: { mime_type: mime, data: raw.slice(comma + 1) } };
  }
  return { file_data: { mime_type: "image/png", file_uri: raw } };
}

/** OpenAI 的 tool_calls → ADK 的 function_call parts（args_json 是**字符串包着的 JSON**）。 */
function assistantToolCallsParts(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  return toolCalls.map((call) => ({
    function_call: {
      id: String(call?.id || ""),
      name: String(call?.function?.name || ""),
      args_json: typeof call?.function?.arguments === "string" ? call.function.arguments : "{}",
    },
  }));
}

/** 工具结果（role=tool）→ ADK 的 function_response part。上游认的是字符串包着的 JSON，
 *  写成本体对象上游认不出参数（上游实测 protocol.rs 模块头要点 2）。 */
function toolResultPart(message) {
  const content = typeof message?.content === "string" ? message.content : message?.content != null ? JSON.stringify(message.content) : "";
  const isError = message?.is_error === true;
  return {
    function_response: {
      id: String(message?.tool_call_id || ""),
      name: String(message?.name || ""),
      response_json: JSON.stringify({ content, is_error: isError }),
    },
  };
}

/** 上游 finish_reason → OpenAI 的四值域（客户端归一表的逆映射）。 */
function finishReason(raw) {
  switch (String(raw || "").toLowerCase()) {
    case "":
    case "stop":
    case "end_turn":
    case "complete":
      return "stop";
    case "max_tokens":
    case "length":
      return "length";
    case "tool_calls":
    case "tool_use":
    case "function_call":
      return "tool_calls";
    case "content_filter":
    case "safety":
    case "blocked":
      return "content_filter";
    default:
      return "stop";
  }
}

/**
 * OpenAI Chat 请求体 → ADK generateContent 请求体。
 *
 * 四个必须照抄的点（上游的实际约束，上游实测 protocol.rs 模块头）：
 *   1. tool_config 是 JSON **字符串**（streamFunctionCallArguments），工具参数才能流式吐出来；
 *   2. function_call.args_json / function_response.response_json 也是字符串；
 *   3. system_instruction 是**字符串**，不是 {parts:[…]}；
 *   4. 思考档位落点由目录条目的 protocol 决定（properties 或顶层），不按模型名猜。
 */
function buildUpstreamBody(body, modelCode, token, meta) {
  const contents = [];
  const systemParts = [];
  // OpenAI 允许同一角色连续出现（工具轮次尤其常见），ADK 侧按「相邻同角色合并」。
  const pushContent = (role, parts) => {
    if (parts.length === 0) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts.push(...parts);
      return;
    }
    contents.push({ role, parts });
  };

  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (const message of messages) {
    const role = String(message?.role || "user");
    if (role === "system" || role === "developer") {
      const parts = [];
      contentToParts(message.content, parts);
      for (const part of parts) {
        if (typeof part.text === "string") systemParts.push(part.text);
      }
    } else if (role === "tool" || role === "function") {
      // 工具结果与下一条用户消息不合并（上游按 tool 角色识别结果）
      pushContent("tool", [toolResultPart(message)]);
    } else if (role === "assistant") {
      const parts = [];
      contentToParts(message.content, parts);
      parts.push(...assistantToolCallsParts(message.tool_calls));
      pushContent("model", parts);
    } else {
      const parts = [];
      contentToParts(message.content, parts);
      pushContent("user", parts);
    }
  }

  // 工具声明：parameters_json 是字符串包着的 JSON 本体
  const tools = Array.isArray(body?.tools)
    ? body.tools
        .map((tool) => {
          const fn = tool?.function || tool;
          const name = String(fn?.name || "").trim();
          if (!name) return null;
          const parameters = fn?.parameters != null ? fn.parameters : { type: "object", properties: {} };
          return { name, description: String(fn?.description || ""), parameters_json: JSON.stringify(parameters) };
        })
        .filter(Boolean)
    : [];

  const properties = { normalized_response: "true" };
  const requestId = randomUUID();
  const payload = {
    model: modelCode,
    tenant: DEFAULT_TENANT,
    iai_tag: DEFAULT_IAI_TAG,
    empid: "",
    request_id: requestId,
    // message_id 是**必填**（2026-09 实测）：缺了它上游回
    // {"error_code":"400","error_message":"invalid params"}（HTTP 200 的帧），
    // 带一个非空串就正常，形态不限。
    message_id: `msg-${requestId}`,
    token,
    contents,
    system_instruction: systemParts.join("\n\n"),
  };
  if (tools.length > 0) {
    payload.tools = tools;
    // 工具的流式参数；非 gemini 才加，这里一律加 —— 本网关能拿到的模型都吃这个字段
    payload.tool_config = JSON.stringify({ functionCallingConfig: { streamFunctionCallArguments: true } });
  }
  if (Number.isFinite(body?.temperature)) payload.temperature = body.temperature;
  const maxTokens = Number(body?.max_tokens ?? body?.max_completion_tokens);
  if (Number.isFinite(maxTokens) && maxTokens > 0) payload.max_output_tokens = maxTokens;
  if (Number.isFinite(body?.top_p)) payload.top_p = body.top_p;
  if (body?.stop != null) {
    const list = Array.isArray(body.stop) ? body.stop : [body.stop];
    const stops = list.filter((item) => typeof item === "string" && item.length > 0);
    if (stops.length > 0) payload.stop_sequences = stops;
  }

  let thinking = false;
  const effort = resolveEffort(body?.reasoning_effort, meta.efforts);
  if (effort) {
    thinking = true;
    payload.include_thoughts = true;
    if (meta.placement === "properties") {
      // responses / openai 系：只进 properties，顶层留空（实测只有这一种能出思考内容）
      properties.reasoning_effort = effort;
    } else {
      // 其余（Claude / Gemini 系）：顶层。放 properties 在 Gemini 系是硬 400
      payload.reasoning_effort = effort;
    }
  }
  // properties 总是要发（normalized_response 在里面），排在最后插入
  payload.properties = properties;
  return { payload, requestId };
}

// ---------------------------------------------------------------------------
// ADK 帧 → OpenAI chunk 翻译（stream.rs Translator）
// ---------------------------------------------------------------------------

function createTranslator(responseId, modelName) {
  return {
    responseId,
    created: Math.floor(Date.now() / 1000),
    model: modelName,
    content: "",
    reasoning: "",
    toolState: [], // { id, name, args, announced }
    roleSent: false,
    usage: null,
    finishReason: null,
    sawToolCall: false,
  };
}

/** 一帧 data: 的 JSON → 归一形态（camelCase / snake_case 双写取值）。 */
function parseAdkFrame(data) {
  const trimmed = String(data || "").trim();
  if (!trimmed || trimmed === "[DONE]" || trimmed === "[done]") return null;
  let value;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return null; // 非 JSON 的心跳帧按「无内容」跳过
  }
  if (!value || typeof value !== "object") return null;
  const field = (camel, snake) => {
    const v = value[camel] != null ? value[camel] : value[snake];
    return v != null ? v : null;
  };
  const frame = {
    turnComplete: field("turnComplete", "turn_complete") === true,
    finishReason: String(field("finishReason", "finish_reason") || "").trim(),
    errorCode: String(field("errorCode", "error_code") || "").trim(),
    errorMessage: String(field("errorMessage", "error_message") || "").trim(),
    usage: null,
    parts: [],
  };
  // 顶层 `{error: ...}`（OpenAI 兼容形态 / 部分网关错误页）也当错误帧。
  // 此前只认 error_code / error_message 两个 ADK 字段，于是这种帧被解析成
  // 「无 parts 的普通帧」被跳过 → 空流 → 客户端显示**调用成功**。
  if (!frame.errorCode && !frame.errorMessage) {
    const topError = value.error;
    if (typeof topError === "string" && topError.trim()) {
      frame.errorMessage = topError.trim();
    } else if (topError && typeof topError === "object") {
      frame.errorCode = String(topError.code || topError.type || "").trim();
      frame.errorMessage = String(topError.message || "").trim();
    }
  }
  const usage = field("usageMetadata", "usage_metadata");
  if (usage && typeof usage === "object") {
    const num = (camel, snake) => {
      const v = usage[camel] != null ? usage[camel] : usage[snake];
      const n = Number(v);
      return Number.isFinite(n) ? Math.trunc(n) : 0;
    };
    const prompt = num("promptTokenCount", "prompt_token_count");
    const completion = num("candidatesTokenCount", "candidates_token_count");
    const thoughts = num("thoughtsTokenCount", "thoughts_token_count");
    const explicit = num("totalTokenCount", "total_token_count");
    const cached = num("cachedContentTokenCount", "cached_content_token_count");
    frame.usage = {
      prompt_tokens: prompt,
      // 思考 token 计入输出（OpenAI 口径：思考也是模型产出的 token）
      completion_tokens: completion + thoughts,
      total_tokens: explicit > 0 ? explicit : prompt + completion + thoughts,
      ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    };
  }
  const parts = value?.content?.parts;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      const call = part?.functionCall || part?.function_call;
      if (call && typeof call === "object") {
        // 参数三种形态都见过：argsJson（字符串包 JSON）、args_json、以及 args（对象）
        let args = "";
        const rawArgs = call.argsJson != null ? call.argsJson : call.args_json;
        if (rawArgs != null) {
          args = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs);
        } else if (call.args != null) {
          args = typeof call.args === "string" ? call.args : JSON.stringify(call.args);
        }
        frame.parts.push({
          kind: "call",
          id: String(call.id || "").trim(),
          name: String(call.name || "").trim(),
          args,
        });
      } else if (typeof part?.text === "string") {
        frame.parts.push({ kind: part.thought === true ? "thought" : "text", text: part.text });
      }
      // 其它 part（内联数据、函数结果回显等）：转发热路径不消费
    }
  }
  return frame;
}

/** 业务错误帧（上游用 HTTP 200 + 帧内错误码表达额度/鉴权失败）。 */
function frameIsError(frame) {
  return frame.errorCode !== "" || frame.errorMessage !== "";
}

/**
 * 把一次 function_call part 并进累积表。
 * 分片与「一次一个」的区分（上游实测 accumulate_call）：上游开了
 * streamFunctionCallArguments，参数可能分片到达（同名同 id 多个 part 各带一段）；
 * 但也可能一次给全（多个同名调用的完整 JSON）。判据：已有内容是完整 JSON 且
 * 新片段也是完整 JSON → 是新调用；否则按续写拼上去。
 */
function accumulateCall(translator, id, name, args) {
  const state = translator.toolState;
  const last = state[state.length - 1];
  let canExtend = false;
  if (last) {
    const idConflict = id && last.id && id !== last.id;
    const nameConflict = name && last.name && name !== last.name;
    if (!idConflict && !nameConflict) {
      const previousComplete = last.args !== "" && isCompleteJson(last.args);
      const incomingComplete = args !== "" && isCompleteJson(args);
      canExtend = !(previousComplete && incomingComplete);
    }
  }
  if (canExtend) {
    if (!last.id && id) last.id = id;
    if (!last.name && name) last.name = name;
    last.args += args;
    return state.length - 1;
  }
  state.push({ id, name, args, announced: false });
  return state.length - 1;
}

function isCompleteJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function chunkFrame(translator, delta, finishReasonValue) {
  return {
    id: translator.responseId,
    object: "chat.completion.chunk",
    created: translator.created,
    model: translator.model,
    choices: [{ index: 0, delta, finish_reason: finishReasonValue }],
  };
}

function sseText(value) {
  return `data: ${JSON.stringify(value)}\n\n`;
}

/** 一帧 → 若干 OpenAI delta 字节（顺序即下发顺序；role 帧在首个 delta 前补一次）。 */
function frameToDeltas(translator, frame) {
  let out = "";
  const roleFrame = () => {
    if (translator.roleSent) return "";
    translator.roleSent = true;
    return sseText(chunkFrame(translator, { role: "assistant", content: "" }, null));
  };
  if (frame.usage && typeof frame.usage === "object") translator.usage = frame.usage;
  if (frame.finishReason) translator.finishReason = finishReason(frame.finishReason);
  for (const part of frame.parts) {
    if (part.kind === "text" && part.text) {
      translator.content += part.text;
      out += roleFrame() + sseText(chunkFrame(translator, { content: part.text }, null));
    } else if (part.kind === "thought" && part.text) {
      translator.reasoning += part.text;
      out += roleFrame() + sseText(chunkFrame(translator, { reasoning_content: part.text }, null));
    } else if (part.kind === "call") {
      const index = accumulateCall(translator, part.id, part.name, part.args);
      const entry = translator.toolState[index];
      const announce = !entry.announced;
      entry.announced = true;
      // 首帧（要报 id/name）或有参数可发时下发；首帧即使参数为空也发，
      // 否则客户端拿不到这个工具调用的名字
      if (announce || part.args) {
        translator.sawToolCall = true;
        const call = { index, function: {} };
        if (announce && entry.id) {
          call.id = entry.id;
          call.type = "function";
        }
        if (announce && entry.name) call.function.name = entry.name;
        call.function.arguments = part.args;
        out += roleFrame() + sseText(chunkFrame(translator, { tool_calls: [call] }, null));
      }
    }
  }
  return out;
}

/**
 * 扫一段**原始 SSE 文本**里有没有 ADK 错误帧，有就返回错误描述。
 *
 * 为什么需要它：预读阶段返回后会先把手里的 `pending`（未成行尾巴 + 同一 chunk
 * 剩余行）按原样透传给下游，那段字节**不再经过解析循环**。若其中夹着错误帧，
 * 下游收到的是一条形如 `data: {"errorCode":…}` 的垃圾帧，随后正常收尾 ——
 * 客户端仍然显示调用成功。这里补一次扫描，把这种帧转成真正的错误。
 *
 * @returns {string|null} 形如 "[THROTTLED] quota exhausted"；无错误帧返回 null
 */
function scanPendingForError(text) {
  const buffer = createLineBuffer();
  for (const line of lineBufferPush(buffer, String(text || ""))) {
    if (!line.startsWith("data:")) continue;
    const frame = parseAdkFrame(line.slice(5));
    if (!frame || !frameIsError(frame)) continue;
    const kind = classifyUpstreamError(200, `${frame.errorCode} ${frame.errorMessage}`);
    const message = `[${frame.errorCode || kind}] ${frame.errorMessage}`.trim();
    console.error(`[accio] pending 里发现错误帧（${kind}）：${message}`);
    return message;
  }
  return null;
}

/** OpenAI 形态的流内错误帧 + [DONE]（客户端据此把这次调用判为失败）。 */
function streamErrorFrame(message) {
  return `data: ${JSON.stringify({
    error: {
      message: `Accio 上游中途失败：${message}`,
      type: "upstream_error",
      code: "accio_stream_failed",
    },
  })}\n\ndata: [DONE]\n\n`;
}

/** 收尾帧（finish_reason + usage + [DONE]）。 */
function tailFrames(translator) {  let out = "";
  if (!translator.roleSent) {
    translator.roleSent = true;
    out += sseText(chunkFrame(translator, { role: "assistant", content: "" }, null));
  }
  out += sseText(
    chunkFrame(translator, {}, translator.finishReason || (translator.sawToolCall ? "tool_calls" : "stop"))
  );
  if (translator.usage) {
    out += sseText({
      id: translator.responseId,
      object: "chat.completion.chunk",
      created: translator.created,
      model: translator.model,
      choices: [],
      usage: translator.usage,
    });
  }
  out += "data: [DONE]\n\n";
  return out;
}

/** 逐行缓冲：SSE 的 data: 行可能被切在任意位置（跨分片半行拼接）。 */
function createLineBuffer() {
  return { pending: "" };
}
function lineBufferPush(buffer, text) {
  buffer.pending += text;
  const lines = [];
  let index;
  while ((index = buffer.pending.indexOf("\n")) >= 0) {
    lines.push(buffer.pending.slice(0, index + 1).replace(/[\r\n]+$/, ""));
    buffer.pending = buffer.pending.slice(index + 1);
  }
  return lines;
}

/**
 * 首帧预读：把第一个内容帧拦在返回之前，错误帧转成非 2xx Response 交回编排层
 * 换号（此刻还没下发任何字节，换号无损）。业务错误不体现在 HTTP 状态码上
 * （常是 200 + 帧里的 error_code，或干脆 200 + 一段纯文本），所以必须预读。
 *
 * 返回 { error } 或 { reader, pending, headDeltas, translator }：
 * pending 是缓冲里还没成行的尾巴 —— 预读把完整行解析掉之后，同一 chunk 的末尾
 * 可能留着半行；不拼回流头那半行就永远丢了（续传方会把后半截当新行解析失败，
 * 这一帧的内容静默丢掉，且只在帧恰好切在 chunk 边界时复现）。
 *
 * ── 空流必须报错，不能当成「成功的空回答」──────────────────────────
 * 上游有一种失败形态是 **HTTP 200 + 完全没有 ADK 帧**（最常见的触发是缺
 * `appKey` 头：上游不报错，而是回一段「当前版本已不再支持」的纯文本）。
 * 旧实现在 `done` 时直接 `finished: true` 返回，下游于是收到
 * 「正常收尾 + 零内容」的 SSE —— 客户端显示**调用成功**，实际一句没回。
 * 用户实测反馈的「显示是调用成功实际我调用是失败的」正是这条路径。
 * 现在：一个字都没读到 → 502（编排层会换号重试）。
 */
async function prefetchStreamHead(res, translator) {
  const buffer = createLineBuffer();
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  let headDeltas = "";
  let sawAnyFrame = false;
  let nonFrameText = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) {
      // 流结束时 buffer.pending 里可能还留着**没有换行符的尾巴**（上游纯文本
      // 错误页常常整段不带 \n，`lineBufferPush` 一条都不会吐出来）。不把这段
      // 也算进 nonFrameText，报错就只剩「流为空」、丢掉上游真正说的话。
      const tail = buffer.pending.trim();
      if (tail && !sawAnyFrame) nonFrameText += ` ${tail}`;
      if (!sawAnyFrame) {
        // 非帧文本（如「当前版本已不再支持」）拼进错误文案，便于定位
        const detail = nonFrameText.replace(/\s+/g, " ").trim().slice(0, 200);
        return {
          error: errorResponse(
            502,
            detail
              ? `Accio 上游返回了非 SSE 内容，未产生任何回答：${detail}`
              : "Accio 上游流为空（HTTP 200 但没有任何数据帧），请重试"
          ),
        };
      }
      return { reader, pending: buffer.pending, headDeltas, translator, finished: true };
    }
    const text = decoder.decode(value, { stream: true });
    const lines = lineBufferPush(buffer, text);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.startsWith("data:")) {
        // 记一点非 data: 行，空流报错时带上（纯文本错误页、HTML 错误页都走这里）
        if (nonFrameText.length < 400 && line.trim()) nonFrameText += `${line} `;
        continue;
      }
      const frame = parseAdkFrame(line.slice(5));
      if (!frame) continue;
      sawAnyFrame = true;
      if (frameIsError(frame)) {
        const kind = classifyUpstreamError(200, `${frame.errorCode} ${frame.errorMessage}`);
        return {
          error: errorResponse(
            errorStatus(kind),
            `Accio 上游错误：${frame.errorCode ? `[${frame.errorCode}] ` : ""}${frame.errorMessage}`
          ),
        };
      }
      const hasContent = frame.parts.length > 0;
      if (hasContent || frame.turnComplete) {
        headDeltas += frameToDeltas(translator, frame);
        // ── 同一 chunk 里**后面还没处理的行必须交出去**，不能丢 ──────────
        // 预读在这里提前返回，但 `lineBufferPush` 已经把整个 chunk 切成多行。
        // 旧实现只把 `buffer.pending`（未成行的尾巴）传下去，**已切出来但还没
        // 读的 lines 全部丢失**。上游把「内容帧 + 错误帧」放在同一个 TCP 段时
        // （实测常见，尤其首帧），错误帧就这样静默消失，客户端看到一条正常
        // 结束的短回答——又是「显示成功、实际失败」。
        // 现在把剩余行按原样（含换行）拼回 pending，交给续流路径处理。
        const rest = lines.slice(i + 1).map((l) => `${l}\n`).join("");
        return {
          reader,
          pending: rest + buffer.pending,
          headDeltas,
          translator,
          finished: frame.turnComplete,
        };
      }
    }
  }
}

/** 把（已预读的）上游流续着翻译成 OpenAI SSE。 */
function openAiStreamFromAdk(reader, state) {
  const encoder = new TextEncoder();
  let cancelled = false;
  return new ReadableStream({
    async start(controller) {
      const emit = (text) => {
        if (!cancelled && text) controller.enqueue(encoder.encode(text));
      };
      try {
        if (state.headDeltas) emit(state.headDeltas);
        if (state.finished) {
          emit(tailFrames(state.translator));
          return;
        }
        // ── pending 不能盲目透传 ────────────────────────────────────
        // 预读把剩余行拼回 pending（见 prefetchStreamHead），但它原本是**按
        // 原始字节直接下发**的 —— 于是里面夹着的错误帧会被当成普通内容写出去，
        // 客户端收到一条 `data: {"errorCode":…}` 的垃圾帧后正常结束，仍然显示
        // 调用成功。这里先扫一遍 pending：有错误帧就地转成 OpenAI 错误帧。
        const pendingText = state.pending || "";
        if (pendingText) {
          const pendingError = scanPendingForError(pendingText);
          if (pendingError) {
            emit(streamErrorFrame(pendingError));
            return;
          }
          emit(pendingText);
        }
        const decoder = new TextDecoder();
        const buffer = createLineBuffer();
        let failed = null;
        for (;;) {
          const { value, done } = await reader.read();
          if (done || cancelled) break;
          const text = decoder.decode(value, { stream: true });
          let stop = false;
          for (const line of lineBufferPush(buffer, text)) {
            if (cancelled) break;
            if (!line.startsWith("data:")) continue;
            const frame = parseAdkFrame(line.slice(5));
            if (!frame) continue; // [DONE] 前上游一般已发过 turn_complete，这里兜底收尾（幂等）
            if (frameIsError(frame)) {
              // 中途才冒出来的额度/鉴权错误：编排层已退出，把已拿到的内容按正常收尾
              const kind = classifyUpstreamError(200, `${frame.errorCode} ${frame.errorMessage}`);
              failed = `[${frame.errorCode}] ${frame.errorMessage}`.trim();
              console.error(`[accio] 流中途失败（${kind}）：${failed}`);
              stop = true;
              break;
            }
            const deltas = frameToDeltas(state.translator, frame);
            emit(deltas);
            if (frame.turnComplete) {
              emit(tailFrames(state.translator));
              return;
            }
          }
          if (stop || cancelled) break;
        }
        if (cancelled) return;
        // ── 中途失败必须体现为**流内错误**，不能伪装成正常收尾 ──────────
        // 旧实现到这里只会发 finish 帧收尾：客户端拿到的是一条「正常结束、
        // 内容不全」的回答，界面上显示**调用成功**（用户实测反馈）。
        // 现在按 OpenAI 的错误帧下发（`data: {"error":{...}}` + [DONE]），
        // OpenAI 兼容客户端会把这次调用当失败，而不是当成一次短回答。
        if (failed) {
          emit(
            `data: ${JSON.stringify({ error: { message: `Accio 上游中途失败：${failed}`, type: "upstream_error", code: "accio_stream_failed" } })}\n\n`
          );
          emit("data: [DONE]\n\n");
          return;
        }
        // 上游在 turn_complete 之前就断了、但没报错：把已拿到的内容按正常收尾
        // 下发（与通用层「流中断仍给客户端一个 finish 帧」的取向一致）。
        emit(tailFrames(state.translator));
      } catch (err) {
        if (!cancelled) {
          try {
            controller.error(err);
          } catch {
            // 下游已断开：忽略
          }
        }
      } finally {
        reader.cancel().catch(() => {});
        if (!cancelled) {
          try { controller.close(); } catch {}
        }
      }
    },
    cancel() {
      cancelled = true;
      return reader.cancel().catch(() => {});
    },
  });
}

// ---------------------------------------------------------------------------
// 聊天入口
// ---------------------------------------------------------------------------

/**
 * 聊天转发：OpenAI 请求 → ADK 信封 → 上游 SSE → OpenAI chunk SSE。
 * @param {object} opts
 * @param {string} opts.providerId "accio" | "accio-cn"
 * @param {string} opts.token accessToken（上游靠 body 里的 token 字段鉴权）
 * @param {Buffer} opts.bodyBuffer 内部 OpenAI 形状的请求体
 * @param {string} opts.modelId 模型发送名（目录 id）
 * @param {object} [opts.meta] 账号 meta（utdid / sgcookie；缺失时 utdid 由 token 派生）
 * @returns {Promise<Response>} OpenAI 格式的 SSE（或非 2xx 的错误 JSON）
 */
export async function callAccioChat({ providerId, token, bodyBuffer, modelId, meta: accountMeta = {} }) {
  const region = regionOf(providerId);
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  const meta = modelMeta(modelId);
  if (meta.locked) return errorResponse(400, `模型已锁定: ${modelId}，请改用其它 Accio 模型`);
  if (!meta.upstreamKey) {
    return errorResponse(400, `模型不存在: ${modelId}。Accio 可用模型见 GET /v1/models`);
  }
  const { payload, requestId } = buildUpstreamBody(body, meta.upstreamKey, token, meta);
  const digest = createHash("md5").update(requestId).digest("hex");
  const url = `${GATEWAY_BASE}${ADK_LLM_PATH}/generateContent?sg_k=${digest}`;
  // 请求头逐字对齐参考实现 network.rs::chat_headers（含 WAF 硬要求的 utdid）
  const headers = chatHeaders(region, accountMeta || {}, token);
  const res = await directFetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(300_000),
  });
  // ── 风控拦截页先于一切状态码判断（2026-11-25）──────────────────
  // 上游缺 utdid 时回的是 HTTP 200 + text/html 拦截页（bxpunish: 1），
  // 旧实现会把它当「非 SSE 内容」把 HTML 原文拼进错误文案返回给客户端。
  // 现在直接识别为风控拦截：503 + x-refused（不换号、只失败一次），
  // 正文只带固定文案与稳定错误码，绝不回显拦截页 HTML。
  if (isChallengeResponse(res)) {
    // 把拦截页正文读掉丢弃（不解析、不回显），保证连接释放
    await res.text().catch(() => "");
    return challengeResponse();
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const detail = text.slice(0, 300);
    const kind = classifyUpstreamError(res.status, detail);
    const out = errorResponse(errorStatus(kind), `上游返回 ${res.status}${detail ? `: ${detail}` : ""}`);
    // ── 额度耗尽要显式标注（2026-11-04）────────────────────────────
    // errorStatus 把 quota 映射成 429，但编排层只看到 429 分不清是
    // 「限流」还是「额度用完」——前者冷 60 秒就好，后者冷 60 秒必然再失败。
    // 我们这里已经知道是 quota（classifyUpstreamError 的判定），
    // 就把语义带上，别让编排层去猜。
    return kind === "quota" ? markQuotaExhausted(out) : out;
  }
  const translator = createTranslator(`chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`, String(modelId));
  const head = await prefetchStreamHead(res, translator);
  if (head.error) return head.error;
  return new Response(openAiStreamFromAdk(head.reader, head), {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
    },
  });
}

// ---------------------------------------------------------------------------
// 凭证续期（refresh.rs）
// ---------------------------------------------------------------------------

/**
 * 凭证续期：POST /api/auth/refresh_token，body {accessToken, refreshToken}
 * → {accessToken, refreshToken, expiresAt}。
 * 上游没回 expiresAt 时给保守默认 1 小时：给短了多刷一次（无害），
 * 给长了会让已失效的 token 躲过续期路径（有害）。桌面端 token 有效期小时级。
 *
 * 续期响应若带回 `sgcookie`（参考 refresh.rs 约 154 行：`sgcookie(&data)` 非空时
 * 覆盖进 fresh.sgcookie），按同一口径回写 → 返回 `metaPatch`（accounts/store.js
 * 的 applyRefreshResult 会把 oauth 与 metaPatch 一起落）。没带就不写。
 */
export async function refreshAccio({ accessToken, refreshToken: rt, providerId }) {
  if (!rt) return null;
  try {
    const region = regionOf(providerId);
    const { res, body } = await requestJson(`${GATEWAY_BASE}${REFRESH_TOKEN_PATH}`, {
      method: "POST",
      headers: apiHeaders(region),
      body: JSON.stringify({ accessToken, refreshToken: rt }),
    });
    if (!res.ok) {
      // ── 失败分类（审计 F13 / 批 R2 的 N5）─────────────────────────
      // 原先一律 `return null`：refresh token 被上游吊销与网络抖动不可区分，
      // 账号永远走「续期失败 → 重试 → 再失败」，既不进 6 小时退避也不提示重登
      // （与批 R 修掉的 CodeBuddy 是同一类问题）。
      // 判据照抄参考实现（accio/src/errors.rs::kind，不另创）：status 401 或文案
      // 命中 "not logged in" / "invalid token" / "token expired" / "invalid_grant"
      // / "invalid refresh token" / "refresh token has been used" 等 → Auth。
      // 只认 4xx（不含 429）：5xx / 限流 / 网络错误是「现在换不出来」，
      // 不是「凭据不认了」，判死会把一次抖动升级成停号。
      if (accioRefreshAuthRejected(res.status, body)) {
        // 文案里带上上游原文：N2 的统一判据要能识别「已被使用」这一族（并在库里
        // rt 已换新时改判为并发轮换），把细节截掉会让它退化成一律判死。
        // 原文**必须脱敏**（审查 P2-4）：参考实现 errors.rs::upstream 也做
        // redact(message) 再截断；只截断不脱敏的话，上游一旦把 token / cookie
        // 回显进错误文案，就会原样进面板与 lastRefreshError。
        const detail = redactUpstreamDetail(
          firstText(body || {}, ["errorMessage", "error_message", "message", "msg"])
            || firstText(body?.error || {}, ["message", "msg"])
        );
        const err = new Error(
          `Accio refresh_token 已失效（HTTP ${res.status}${detail ? `：${detail}` : ""}），需重新登录`
        );
        err.code = "credential_invalid";
        err.upstreamDetail = detail;
        throw err;
      }
      return null;
    }
    const data = unwrapData(body) || {};
    const nextAccess = String(data.accessToken || data.access_token || data.token || "").trim();
    if (!nextAccess) return null; // 缺 accessToken 时旧凭证不能被覆盖
    // 参考 credentials.rs::sgcookie：sgcookie / sgCookie 二选一，非法值等同没有
    const cookie = accioSgcookie({
      sgcookie: firstText(data, ["sgcookie", "sgCookie"]),
    });
    return {
      accessToken: nextAccess,
      refreshToken: String(data.refreshToken || data.refresh_token || rt),
      // expiresAt 可能是秒/毫秒时间戳或 RFC3339；统一换算成 expiresIn 秒
      expiresIn: expiresInSeconds(data.expiresAt ?? data.expires_at) ?? 3600,
      ...(cookie ? { metaPatch: { sgcookie: cookie } } : {}),
    };
  } catch (err) {
    if (err?.code === "credential_invalid") throw err;
    return null;
  }
}

/**
 * Accio 续期「凭据不认了」的判据（参考 accio/src/errors.rs::kind 逐条对齐）。
 *
 * 只认 4xx（429 是限流，不算）里的**认证类**信号：
 *   · HTTP 401 —— 参考直接归 Auth；
 *   · 文案命中参考的 12 条提示词：unauthorized / not logged in / not_login /
 *     invalid token / token expired / invalid_token / invalid_grant /
 *     invalid refresh token / refresh token has been used /
 *     refresh_token has been used / refresh token expired / refresh_token expired。
 * 其余（5xx / 429 / 400 的非认证文案）一律 false，保持瞬时失败。
 *
 * ★ `unauthorized` 是审查 P2-4 补上的第 12 条：参考表里有、本仓原先漏了。
 *   影响 403/400 且文案只写 "Unauthorized" 的响应 —— 漏掉时本仓当成瞬时失败
 *   每轮重试，而参考判 Auth（该重登）。
 */
export function accioRefreshAuthRejected(status, body) {
  const code = Number(status);
  if (code === 429) return false;
  if (code === 401) return true;
  if (!(code >= 400 && code < 500)) return false;
  const text = `${firstText(body || {}, ["errorMessage", "error_message", "message", "msg"])} ${
    firstText(body?.error || {}, ["message", "msg", "code"]) || ""
  } ${firstText(body || {}, ["errorCode", "error_code", "code"])}`.toLowerCase();
  return [
    "unauthorized",
    "not logged in",
    "not_login",
    "invalid token",
    "token expired",
    "invalid_token",
    "invalid_grant",
    "invalid refresh token",
    "refresh token has been used",
    "refresh_token has been used",
    "refresh token expired",
    "refresh_token expired",
  ].some((hint) => text.includes(hint));
}

/**
 * 上游错误原文的脱敏（审查 P2-4）。
 *
 * 参考实现（accio/src/errors.rs::upstream）在把上游 message 放进错误对象之前
 * 先 `redact(message)` 再截断；本仓此前只 `slice(0,120)`。这里做三件事：
 *   ① 去掉形似凭据的 k=v / JSON 键值片段（token / cookie / key / secret / password …）；
 *   ② 去掉 HTML 标签（错误文案进面板，标签会破坏排版，也可能是注入面）；
 *   ③ 去掉控制字符并截到 120 字。
 *
 * 只作用于**给人看的错误文案**，判据本身仍用原始 body（`accioRefreshAuthRejected`
 * 在脱敏之前跑），所以脱敏不会影响分类结果。
 */
export function redactUpstreamDetail(raw, { max = 120 } = {}) {
  let text = String(raw == null ? "" : raw);
  if (!text) return "";
  // ① 键值形态的凭据：name=value / "name": "value" / name: value
  text = text.replace(
    /((?:access[-_]?token|refresh[-_]?token|api[-_]?key|api[-_]?token|token|cookie|key|secret|password|passwd|authorization|bearer)\s*["']?\s*[:=]\s*["']?)[^\s,;"'&}]+/gi,
    "$1****"
  );
  // 裸 Bearer/Basic 头形态
  text = text.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ****");
  // 形似 JWT 的三段串（xxx.yyy.zzz，每段 ≥8 位）
  text = text.replace(/\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "****");
  // ② HTML 标签
  text = text.replace(/<[^>]*>/g, " ");
  // ③ 控制字符 + 折叠空白 + 截断
  text = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return text.slice(0, max);
}

function expiresInSeconds(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number" && value > 0) {
    const ms = value < 100_000_000_000 ? value * 1000 : value;
    return Math.max(60, Math.floor((ms - Date.now()) / 1000));
  }
  if (typeof value === "string") {
    if (/^\d+$/.test(value)) return expiresInSeconds(Number(value));
    const time = new Date(value).getTime();
    if (Number.isFinite(time)) return Math.max(60, Math.floor((time - Date.now()) / 1000));
  }
  return null;
}

// ---------------------------------------------------------------------------
// 用户资料 / 额度（auth.rs / balance.rs）
// ---------------------------------------------------------------------------

/** 查用户资料。2026-10-26 实测：GET 已被上游改成 405 Method Not Allowed，
 * 现在只收 POST + JSON body（{accessToken}）。上游的 GET 形态是 2026-09
 * 的快照，上游后来改了方法——余额/目录仍是 GET/POST 原形态（实测照常 200）。 */
export async function accioUserInfo(token, providerId) {
  const region = regionOf(providerId);
  const { res, body } = await requestJson(`${GATEWAY_BASE}${USER_INFO_PATH}`, {
    method: "POST",
    headers: apiHeaders(region),
    body: JSON.stringify({ accessToken: token }),
  });
  if (!res.ok) throw new Error(body?.message || `HTTP ${res.status}`);
  const data = unwrapData(body) || {};
  return {
    userId: firstText(data, ["id", "userId", "user_id", "uid"]),
    nickname: firstText(data, ["nickname", "name", "displayName", "userName"]),
    email: firstText(data, ["email", "emailAddress"]),
  };
}

function firstText(payload, keys) {
  for (const key of keys) {
    const value = payload?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number") return String(value);
  }
  return "";
}

/**
 * 额度查询：优先 /subscription/current 的 entitlement.daily/monthly/referral 绝对积分；
 * 老账号或老网关没有该接口时，保留 /api/entitlement/quota 的百分比兜底。
 */
export async function accioBalance(token, providerId) {
  const region = regionOf(providerId);
  try {
    const currentRes = await requestJson(
      `${GATEWAY_BASE}${SUBSCRIPTION_CURRENT_PATH}?accessToken=${encodeURIComponent(token)}`,
      { headers: apiHeaders(region) }
    );
    if ([401, 403].includes(currentRes.res.status)
      || (currentRes.body?.success === false && /not_login|login required/i.test(`${currentRes.body?.code || ""} ${currentRes.body?.message || ""}`))) {
      return { error: "Accio 凭证已失效，请重新登录" };
    }
    if (currentRes.res.ok) {
      const current = unwrapData(currentRes.body) || {};
      const entitlement = current.entitlement;
      if (entitlement && typeof entitlement === "object") {
        const quotas = {};
        const append = (name, value, resetAt) => {
          if (!value || typeof value !== "object") return;
          const total = Number(value.total);
          if (!Number.isFinite(total) || total <= 0) return;
          const used = Number.isFinite(Number(value.used)) ? Number(value.used) : 0;
          const remaining = Number.isFinite(Number(value.remaining))
            ? Math.max(0, Number(value.remaining))
            : Math.max(0, total - used);
          quotas[name] = { used, total, remaining, resetAt: resetAt || null };
        };
        const daily = entitlement.daily;
        const monthly = entitlement.monthly;
        const referral = entitlement.referral;
        append("每日积分", daily, daily?.nextBillingDate);
        append("每月套餐积分", monthly, monthly?.refreshDate ?? monthly?.nextBillingDate);
        append("额外积分", referral, referral?.refreshDate ?? referral?.nextBillingDate);
        if (Object.keys(quotas).length > 0) {
          const type = String(current.type || "").toUpperCase();
          const remainingOf = (value) => {
            if (!value || !Number.isFinite(Number(value.total))) return 0;
            return Number.isFinite(Number(value.remaining))
              ? Math.max(0, Number(value.remaining))
              : Math.max(0, Number(value.total) - (Number(value.used) || 0));
          };
          const credits = remainingOf(daily) + remainingOf(referral) + (type === "FREE" ? 0 : remainingOf(monthly));
          return {
            plan: type === "FREE" ? "Accio 免费版" : firstText(current, ["currentPlanId", "type"]) || "Accio",
            credits,
            quotas,
            detail: { type, entitlement },
          };
        }
      }
    }
  } catch {
    // 旧网关没有新接口时走百分比兜底；真实鉴权错误已在上面返回。
  }
  return legacyAccioBalance(token, providerId);
}

async function legacyAccioBalance(token, providerId) {
  const region = regionOf(providerId);
  try {
    const quotaRes = await requestJson(`${GATEWAY_BASE}${QUOTA_PATH}?accessToken=${encodeURIComponent(token)}`, {
      headers: apiHeaders(region),
    });
    if (quotaRes.res.status === 401 || quotaRes.res.status === 403) {
      return { error: "Accio 凭证已失效，请重新登录" };
    }
    if (!quotaRes.res.ok) throw new Error(quotaRes.body?.message || `HTTP ${quotaRes.res.status}`);
    const quota = unwrapData(quotaRes.body) || {};
    const usagePercent = clamp(Number(quota.usagePercent ?? quota.usage_percent ?? 0), 0, 100);
    const countdown = Number(quota.refreshCountdownSeconds ?? quota.refresh_countdown_seconds);
    const remain = Math.max(0, 100 - usagePercent);

    let plan = "Accio";
    let expireAt = null;
    try {
      const subRes = await requestJson(
        `${GATEWAY_BASE}${SUBSCRIPTION_CURRENT_PATH}?accessToken=${encodeURIComponent(token)}`,
        { headers: apiHeaders(region) }
      );
      if (subRes.res.ok) {
        const sub = unwrapData(subRes.body) || {};
        plan = firstText(sub, ["planName", "plan_name", "productName", "name"]) || plan;
        expireAt = firstText(sub, ["expireAt", "expiresAt", "endTime", "end_time"]) || null;
      }
    } catch {
      // 免费账号没有订阅：失败当「没有」
    }

    return {
      plan,
      credits: null,
      quotas: {
        额度余量: { used: usagePercent, total: 100, percent: true, resetAt: expireAt },
      },
      note: `已用 ${usagePercent}%${Number.isFinite(countdown) && countdown > 0 ? `，${humanizeSeconds(countdown)}后重置` : ""}`,
      detail: { usagePercent, remain, expireAt },
    };
  } catch (err) {
    return { error: err.message || "Accio 额度查询失败" };
  }
}

function clamp(value, min, max) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
}

function humanizeSeconds(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  if (minutes > 0) return `${minutes} 分`;
  return `${total} 秒`;
}

// ---------------------------------------------------------------------------
// OAuth（oauth.rs：授权码 + PKCE；换码/续期同走业务网关）
// ---------------------------------------------------------------------------

const pendingLogins = new Map(); // state → { providerId, verifier, redirectUri, createdAt }
const PENDING_TTL_MS = 6 * 60 * 1000;

function sweepPending() {
  const now = Date.now();
  for (const [key, entry] of pendingLogins) {
    if (now - entry.createdAt > PENDING_TTL_MS) pendingLogins.delete(key);
  }
}

/**
 * 发起网页登录：{loginBase}/login?return_url=&state=&code_challenge=&code_challenge_method=S256&client_id=accio-work
 * verifier 是秘密（只在后端）；challenge 是它的一次性公开形式（base64url(sha256(verifier))）。
 * 回调地址由调用方给（网关 loopback 回调或用户中转页），换码时要原样回传。
 */
export function startAccioLogin(providerId, redirectUri) {
  sweepPending();
  const verifier = randomBytes(32).toString("base64url"); // 32 字节 → 43 字符，落在 PKCE 43–128 区间
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomUUID().replace(/-/g, "");
  pendingLogins.set(state, { providerId, verifier, redirectUri, createdAt: Date.now() });
  const region = regionOf(providerId);
  const query = new URLSearchParams({
    return_url: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    client_id: CLIENT_ID,
  });
  return { state, authUrl: `${loginBase(region)}/login?${query.toString()}` };
}

/**
 * 用回调里的一次性 code 换凭证（POST /api/oauth/token）。state 取走即失效。
 *
 * 换码响应里若带设备标识 / sgcookie（参考 credentials.rs::parse 的同义键
 * deviceId / device_id / utdid 与 sgcookie / sgCookie），原样带回给入库路径；
 * 没带就由 importAccount 为新账号生成 desktop-<uuid>（不在此处造随机值，
 * 也不额外打资料接口——换码失败与资料失败要分开报）。
 *
 * @returns {Promise<{provider,accessToken,refreshToken,expiresIn,userId,utdid?,sgcookie?}>}
 */
export async function exchangeAccioCode(state, code) {
  sweepPending();
  const pending = pendingLogins.get(state);
  if (!pending) throw new Error("这次登录已取消或已过期，请重新发起");
  pendingLogins.delete(state);
  const region = regionOf(pending.providerId);
  const { res, body, text } = await requestJson(`${GATEWAY_BASE}${OAUTH_TOKEN_PATH}`, {
    method: "POST",
    headers: apiHeaders(region),
    body: JSON.stringify({
      code: String(code || "").trim(),
      codeVerifier: pending.verifier,
      clientId: CLIENT_ID,
      redirectUri: pending.redirectUri,
    }),
  });
  if (!res.ok) throw new Error(body?.message || `HTTP ${res.status}`);
  const data = unwrapData(body) || {};
  const accessToken = String(data.accessToken || data.access_token || data.token || "").trim();
  // ★ 登录修复批 L7：不再把「换码响应缺少 accessToken」这种内部术语甩给用户。
  //   假回调实测就是走到这里（上游 200 但没有 token），对用户唯一有意义的结论是
  //   「授权码无效或已过期，请重新授权」。原始响应保留在日志里便于排查。
  if (!accessToken) {
    logWarn("login", `Accio 换码响应缺少 accessToken（原始响应：${String(text || "").slice(0, 400)}）`);
    const err = new Error(loginExchangeErrorText("accio", "换码响应缺少 accessToken"));
    err.code = "login_code_invalid";
    throw err;
  }
  const refreshTokenValue = String(data.refreshToken || data.refresh_token || "");
  // 上游给了合法设备标识就直接用（与参考 ensure_device 的「已有合法值保留」同一取向）；
  // 非法值丢弃，交给入库路径按新账号口径生成
  const utdid = firstText(data, ["deviceId", "device_id", "utdid"]);
  const sgcookie = firstText(data, ["sgcookie", "sgCookie"]);
  const userId = firstText(data, ["userId", "user_id", "uid"]);
  return {
    provider: pending.providerId,
    accessToken,
    refreshToken: refreshTokenValue,
    expiresIn: expiresInSeconds(data.expiresAt ?? data.expires_at) ?? 3600,
    userId,
    ...(accioHeaderSafe(utdid) ? { utdid } : {}),
    ...(accioHeaderSafe(sgcookie) ? { sgcookie } : {}),
  };
}

// ---------------------------------------------------------------------------
// 模型目录刷新（models.rs refresh / parse_catalog）
// ---------------------------------------------------------------------------

/**
 * 拉远程目录（POST /api/llm/config，body {token, supportAutoModel:true}；v1 意外失败回落 v2 一次）。
 *
 * 两种信封都要认（2026-09 实测第一种是当前形态）：
 *   1. {success, data:[{provider, modelList:[…]}, …]} —— data 是 provider 数组；
 *   2. {data:{providers:[{modelList:[…]}]}} —— 旧形态。
 * 两道过滤：visible:false 是上游给内部用的；supportedOperationList 带
 * VIDEO/IMAGE/AUDIO_GENERATION 的是专用生成模型（对话条目实测一律为 null）。
 */
/**
 * 老模型名 → 上游展示名（上游约束。
 *
 * 上游把目录里的模型名换成不透明代号（`1Orbit-I9eY7YK8bW1f` 这类），而用户
 * 配置里写的是代号之前的名字。若清单直接广告代号，那些配置立刻 404。
 * 这里按**展示名**接回老名字：目录里有「Claude Sonnet 4.6」这一条，对外 id 就
 * 沿用 `claude-sonnet-4-6`，`upstreamKey` 仍是代号（发上游用代号）。
 * 按展示名而不是硬编码代号：代号随时会换，展示名才稳定，这张表不用跟着变。
 * 只收「同一个模型」的对应关系：版本跃迁不接（点名 A 拿到 B 是静默替换）。
 */
const ACCIO_STABLE_IDS = [
  ["claude-sonnet-4-6", "Claude Sonnet 4.6"],
  ["claude-opus-4-6", "Claude Opus 4.6"],
  ["gemini-3-flash-preview", "Gemini 3 Flash"],
  ["gemini-3.1-pro-preview", "Gemini 3.1 Pro"],
  ["glm-5", "GLM-5"],
];

/** 目录条目的对外 id：能沿用老名字就用老名字，否则用上游代号。 */
function accioStableId(code, display) {
  const hit = ACCIO_STABLE_IDS.find(([, name]) => name.toLowerCase() === String(display || "").toLowerCase());
  return hit ? hit[0] : code;
}

export async function accioModels(token, providerId) {
  const region = regionOf(providerId);
  const body = JSON.stringify({ token, supportAutoModel: true });
  let lastError = "上游目录里没有可见模型";
  for (const path of [MODEL_CONFIG_PATH, MODEL_CONFIG_PATH_V2]) {
    let res;
    let payload;
    try {
      const out = await requestJson(`${GATEWAY_BASE}${path}`, { method: "POST", headers: apiHeaders(region), body });
      res = out.res;
      payload = out.body;
    } catch (err) {
      lastError = `目录请求失败：${err.message || err}`;
      continue;
    }
    if (!res.ok) {
      lastError = `上游返回 HTTP ${res.status}${res.status === 401 || res.status === 403 ? "（凭证可能已失效，请重新登录）" : ""}`;
      continue;
    }
    const models = parseCatalog(payload);
    if (models.length === 0) {
      lastError = "上游目录里没有可见模型";
      continue;
    }
    return models;
  }
  throw new Error(lastError);
}

/**
 * Accio 目录里的「档位占位」条目：`极致` / `专业` / `标准` / `Standard` 等。
 *
 * 这些是套餐档位的展示占位，不是模型 —— 上游把它们塞在 modelList 里，
 * 于是目录里会多出两个叫「极致」「专业」的条目（用户反馈「两个奇怪的模型」）。
 * 只精确匹配整个名字，避免误伤 `Qwen 3.8 Max` 这类真实模型。
 */
const ACCIO_TIER_PLACEHOLDER_RE = /^(极致|专业|标准|基础|高级|旗舰|standard|premium|professional|ultra|basic|pro|lite)$/i;

function parseCatalog(payload) {
  const root = payload?.data != null ? payload.data : payload;
  const ext = payload?.ext || root?.ext || {};
  const labelList = Array.isArray(ext?.labelList) ? ext.labelList : [];
  const labelByCode = new Map(labelList.map((label) => [String(label?.targetModelCode || "").toLowerCase(), label]));
  // 上游的 data 是 **provider 数组**（不是 {providers:[…]} 对象）——早先只认
  // 对象形态时清单恒为空而 HTTP 200，前端只看到「没有可见模型」。
  // 数组与对象两种形态都接受（models.rs 同款修正）。
  const providers = Array.isArray(root) ? root : Array.isArray(root?.providers) ? root.providers : [];
  const models = [];
  const seen = new Set();
  for (const provider of providers) {
    const modelList = Array.isArray(provider?.modelList) ? provider.modelList : [];
    for (const rawEntry of modelList) {
      const codeValue = String(rawEntry?.modelCode || rawEntry?.modelName || "").trim();
      const label = labelByCode.get(codeValue.toLowerCase());
      const entry = label ? {
        ...rawEntry,
        modelDisplayName: label.displayName || rawEntry.modelDisplayName,
        usageMultiple: label.usageMultiple ?? rawEntry.usageMultiple,
        locked: rawEntry.locked ?? label.locked,
      } : rawEntry;
      if (entry?.visible === false) continue;
      if (!isChatEntry(entry)) continue;
      const code = String(entry.modelCode || entry.modelName || "").trim();
      if (!code || code.toLowerCase().startsWith("auto:")) continue;
      // 档位占位条目：上游目录里混着的「极致 / 专业 / 标准 / Standard」，
      // 这几个不是模型，是套餐档位的**显示占位**（同一个 code 下面还有真正的
      // 模型条目）。留在目录里就变成两个叫「极致」「专业」的假模型。
      const rawDisplay = String(entry.modelDisplayName || "").trim();
      if (ACCIO_TIER_PLACEHOLDER_RE.test(rawDisplay) || ACCIO_TIER_PLACEHOLDER_RE.test(code)) continue;
      const codeLower = code.toLowerCase();
      if (seen.has(codeLower)) continue;
      seen.add(codeLower);
      const display = rawDisplay || code;
      const efforts = Array.isArray(entry.reasoningEfforts)
        ? entry.reasoningEfforts.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean)
        : [];
      // 落点由上游自己的 protocol 字段决定；认不出 → Top（唯一在三种模型上都不报错的落点）
      const protocol = String(entry.protocol || "").trim().toLowerCase();
      const placement = protocol === "responses" || protocol === "openai" ? "properties" : "top";
      const rateMultiplier = accioRateMultiplier(entry);
      const meta = { upstreamKey: code, efforts, placement, rateMultiplier, locked: entry.locked === true };
      // 对外 id 走 STABLE_IDS 双轨：能沿用老名字就用老名字（用户已配好的名字
      // 不用改），发上游的始终是代号（upstreamKey）。代号本身也记一份别名，
      // 客户端直接点名代号时同样能路由（models.rs stable_id 同款语义）。
      const id = accioStableId(code, display);
      dynamicModelMeta.set(id.toLowerCase(), meta);
      if (id.toLowerCase() !== codeLower) {
        dynamicModelMeta.set(codeLower, meta);
      }
      // 同名不同 id（上游真实存在，如 `Qwen 3.8 Max` 有两个代号）：
      // 面板上看起来是重复项。第二条加短后缀区分，不能直接丢——
      // 它们可能是两份不同的配额/路由。
      let finalName = display;
      const sameName = models.filter((m) => m.name === display).length;
      if (sameName > 0) finalName = `${display} (${code.slice(-4)})`;
      models.push({
        id,
        name: finalName,
        ...(Number(entry.contextWindow) > 0 ? { maxInputTokens: Number(entry.contextWindow) } : {}),
        ...(entry.multimodal === true ? { supportsImages: true } : {}),
        ...(efforts.length > 0 ? { supportsReasoning: true } : {}),
        ...(rateMultiplier != null ? { rateMultiplier } : {}),
        ...(entry.locked === true ? { locked: true } : {}),
        ...(entry.freeUse === true ? { freeUse: true } : {}),
      });
    }
  }
  return models;
}

function accioRateMultiplier(entry) {
  const discounts = [
    entry?.discount,
    ...(Array.isArray(entry?.discountList) ? entry.discountList : []),
    ...(Array.isArray(entry?.discountRuleList) ? entry.discountRuleList : []),
  ].filter(Boolean);
  const active = discounts.find((item) => String(item?.state || "").toUpperCase() === "ACTIVE");
  const raw = active?.discountedMultiple
    ?? entry?.effectiveMultiple
    ?? entry?.usageMultiple
    ?? entry?.usageMultipleCn
    ?? entry?.usageMultiplier;
  const number = Number(raw);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/** 光看 visible 不够：视频生成那组的 visible 是 null 而不是 false。
 *  判据是 supportedOperationList：对话条目实测一律为 null。用「点名挡掉已知的
 *  非对话操作」而不是「只放行空列表」——上游给对话条目填上字段时宁可多收一个。 */
function isChatEntry(entry) {
  const operations = Array.isArray(entry?.supportedOperationList) ? entry.supportedOperationList : null;
  if (!operations) return true;
  const blocked = ["VIDEO_GENERATION", "IMAGE_GENERATION", "AUDIO_GENERATION"];
  return !operations.some((op) => blocked.some((item) => String(op).toLowerCase() === item.toLowerCase()));
}

/**
 * 重启恢复：从持久化目录重建 dynamicModelMeta。
 *
 * applyDynamicProviderModels 只保留 id/name/format/rateMultiplier，upstreamKey、
 * 思考档位与落点会丢——重启后没有这层映射，所有动态 id 都落到
 * `modelMeta()` 的空条目 → 400「模型不存在」。这里从 dynamic-models.json 里
 * accio/accio-cn 的存量条目反推：条目 id 若命中 STABLE_IDS，需要用**展示名**
 * 找回代号，但展示名在持久化条目里就是 `name` 字段——不过上游代号已经拿不回来
 * （持久化时没存）。因此恢复动作改为：老名字条目映射到**静态表**的发送名
 * （静态表的 id 本身就是可发送的老名字，上游对老名字与新代号双接受），其余
 * 条目把 id 原样当 upstreamKey（刷新前最后的已知发送名）。真正的修复是
 * 下一次目录刷新：刷新成功即全量重建带代号的映射。
 */
export async function rebuildAccioModelMeta() {
  try {
    const { readDynamicModels } = await import("../store/dynamic-models-store.js");
    const data = await readDynamicModels();
    for (const providerId of ["accio", "accio-cn"]) {
      const models = data?.providers?.[providerId]?.models;
      if (!Array.isArray(models)) continue;
      for (const model of models) {
        const id = String(model?.id || "").trim();
        if (!id) continue;
        const key = id.toLowerCase();
        if (dynamicModelMeta.has(key)) continue;
        const known = STATIC_MODEL_MAP.get(key);
        dynamicModelMeta.set(key, {
          upstreamKey: known ? known.id : id,
          efforts: known ? [...known.efforts] : [],
          placement: known ? known.placement : "top",
          ...(Number.isFinite(Number(model.rateMultiplier)) ? { rateMultiplier: Number(model.rateMultiplier) } : {}),
          ...(model.locked === true ? { locked: true } : {}),
        });
      }
    }
  } catch {
    // 持久化目录读不到就留在静态表兜底：刷新一次目录即恢复完整映射
  }
}
