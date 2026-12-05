/**
 * StepCode（阶跃星辰桌面端）协议模块：登录握手 + 账号会话刷新。
 *
 * 逐字移植官方 CLI（MIT）：
 *   _ref-stepcode/stepfun-ai_Step-Code/packages/providers/src/step-provider/
 *     login-client.ts   —— init / poll 的请求构造与响应解析
 *     login-polling.ts  —— 轮询间隔、重试判据、超时
 *     login-refresh.ts  —— Passport RefreshToken
 *     index.ts L282-328 —— loginStepOAuth（pollToken 生成、超时、返回形状）
 *
 * 两个凭据角色不能混淆（login-client.ts 文件头注释）：
 *   · poll_token 是登录流程**唯一**的凭据：只出现在 Authorization 头里，
 *     绝不进 URL、日志、API 响应或落盘。
 *   · flow_id     是公开标识：会出现在浏览器 URL 里，自己不能兑换凭据。
 *   · 登录成功拿到的 api_key 是模型凭据（64 字符、非 JWT、永不过期、不可刷新）。
 *   · credential.login 里的 access/refresh JWT 是**账号会话**，只用于额度/活动
 *     RPC，可以刷新；会话死了 ≠ 账号死了。
 *
 * 所有函数都接收 fetchFn（测试注入假上游），模块内不引用全局 fetch。
 *
 * 批 B（2026-12-04）在本文件加入对话适配器：桌面端请求头、请求体归一、SSE 直通、
 * StepCode 排队协议（model-queue.ts 的 JS 移植）、模型目录动态刷新。出网一律走
 * 仓库的 directFetch（自动吃中继作用域），不直接引用全局 fetch。
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { markQuotaExhausted } from "./quota-marker.js";
import { quickReasoningEffort } from "../models/amazonquick.js";
import { PROVIDER_MODELS } from "../models/catalog.js";
import { stepcodeModels as stepcodeStaticModels } from "../models/catalog/stepcode.js";

/**
 * 桌面端身份（取证报告 §3.1 / §3.4；批 B 的模型请求头也从这里取）。
 * User-Agent 逐字对齐桌面端 OpenAI SDK 的 getPiUserAgent(client)。
 */
export const STEPCODE_DESKTOP = Object.freeze({
  client: "stepcode-desktop",
  version: "1.0.2",
  userAgent: "stepcode (win32 10.0.26200; x64) stepcode-desktop/1.0.2",
  sdkVersion: "6.40.0",
  runtimeVersion: "v24.21.0",
});

/** 国内版 / 国际版站点常量（取证报告 §2.1、§3.3-3.5）。两站账号互不相通。 */
export const STEPCODE_SITES = Object.freeze({
  cn: Object.freeze({
    profile: "step_plan",
    authBase: "https://platform.stepfun.com",
    apiBase: "https://api.stepfun.com/step_plan",
    appId: "10300",
  }),
  intl: Object.freeze({
    profile: "step_plan_oversea",
    authBase: "https://platform.stepfun.ai",
    apiBase: "https://api.stepfun.ai/step_plan",
    appId: "20700",
  }),
});

/** provider id ↔ 站点。声明顺序国内在前（与渠道表一致）。 */
export const STEPCODE_PROVIDER_IDS = Object.freeze(["stepcode-cn", "stepcode-intl"]);

/**
 * 官方本地 auth.json 里的 refresh 占位串（REPORT §2.3 步骤 4）。
 *
 * 它不是真凭据：val 是常量、不会被发往任何上游（官方 refreshStepOAuth 只认
 * 这个值并原样返回 credentials）。本仓把它存进 oauth.refreshToken，唯一作用是
 * 让 accounts/refresh.js 的「有续期实现」判定通过 —— 真正要刷的是 meta.oasis。
 * 注意 refresh.js 的 in-flight 去重键不能拿它当账号身份（见 usedRefreshTokenOf）。
 */
export const STEPCODE_STATIC_REFRESH_TOKEN = "step-static-credential";

/** 模型 API Key 的落库寿命：x-api-key 类渠道的 10 年惯例。 */
export const STEPCODE_MODEL_KEY_TTL_SEC = 10 * 365 * 24 * 3600;

/** 登录握手里的 client 固定为桌面端身份（官方注释：仅服务端审计，不参与鉴权）。 */
const STEPCODE_CLIENT_INFO = Object.freeze({
  name: "stepcode",
  version: STEPCODE_DESKTOP.version,
  platform: "win32-x64",
});

const CLI_LOGIN_PATH = "/api/stdhttp/v1/cli-login";
const AUTHORIZE_PATH = "/cli-login-remote";
const PASSPORT_REFRESH_PATH = "/passport/proto.api.passport.v1.PassportService/RefreshToken";

/** 单请求超时（login-client.ts REQUEST_TIMEOUT_MS / login-refresh.ts REFRESH_TIMEOUT_MS）。 */
const REQUEST_TIMEOUT_MS = 15_000;

/** 响应体上限（login-client.ts MAX_RESPONSE_BYTES）。 */
const MAX_RESPONSE_BYTES = 64 * 1024;

/** flow_id 会拼进请求路径（login-client.ts FLOW_ID_PATTERN）。 */
const FLOW_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** 服务端可以拖慢，但不能把轮询间隔拉到分钟级（login-client.ts）。 */
const MAX_POLL_INTERVAL_SEC = 60;

const MAX_ERROR_DETAIL_LENGTH = 240;

/** Passport Mode 枚举：只有 SIGN_IN(2) 是可用的登录态。 */
const MODE_SIGN_IN = 2;

/** 官方缺省 access token 寿命（login-refresh.ts DEFAULT_ACCESS_TOKEN_TTL_SEC）。 */
const DEFAULT_ACCESS_TOKEN_TTL_SEC = 30 * 60;

/**
 * 协议/HTTP 失败。`retryable` 只对传输错误与 408/429/5xx 为真 ——
 * 与官方 isRetryableStepCliLoginError 同一口径，其它错误一律直接失败。
 */
export class StepcodeLoginError extends Error {
  constructor(message, { retryable = false, status, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "StepcodeLoginError";
    this.retryable = retryable;
    if (status !== undefined) this.status = status;
  }
}

/** 会话刷新失败。`failure` 只有 "unredeemable" 与 "transient" 两种（login-refresh.ts）。 */
export class StepcodeRefreshError extends Error {
  constructor(message, failure, { status, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "StepcodeRefreshError";
    this.failure = failure;
    if (status !== undefined) this.status = status;
  }
}

function providerSite(providerId) {
  const id = String(providerId || "").trim();
  if (id === "stepcode-cn") return STEPCODE_SITES.cn;
  if (id === "stepcode-intl") return STEPCODE_SITES.intl;
  throw new StepcodeLoginError(`不支持的 StepCode 渠道：${id || "（空）"}`);
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** desc 去控制字符并截断（login-client.ts envelopeDetail）。 */
function envelopeDetail(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "";
  const desc = readString(payload, "desc");
  if (!desc) return "";
  return `: ${String(desc).replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, MAX_ERROR_DETAIL_LENGTH)}`;
}

function readString(value, key) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result = value[key];
  return typeof result === "string" && result.trim() ? result.trim() : undefined;
}

function readNumber(value, key) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result = value[key];
  return typeof result === "number" && Number.isFinite(result) ? result : undefined;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 账号标识的边界约束（login-client.ts readBoundedUid）。 */
function readBoundedUid(value) {
  if (!value || value.length > 64 || !/^[\w.@:-]+$/u.test(value)) return undefined;
  return value;
}

/**
 * 解 refresh JWT 的 exp（不验签，只 base64 解码 payload；来源见 §3.2）。
 * 解不出来返回 null —— 官方本地记录解析不出来时也不阻断登录。
 */
function jwtExpMs(token) {
  try {
    const part = String(token || "").split(".")[1];
    if (!part) return null;
    const json = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    const exp = Number(json?.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * 一次登录握手请求（init/poll）。请求构造逐字对齐 login-client.ts::request：
 * 头只有 accept / authorization / (init 的 content-type)，fetch 选项固定
 * redirect:"error"、credentials:"omit"，单请求 15s 超时，响应体上限 64KB。
 */
async function requestJson({ url, method, pollToken, body, fetchFn, phase }) {
  const token = String(pollToken || "").trim();
  if (!token) throw new StepcodeLoginError("StepCode 登录 pollToken 不能为空");
  let response;
  try {
    response = await fetchFn(url, {
      method,
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (cause) {
    throw new StepcodeLoginError(
      `StepCode 登录 ${phase} 请求无法完成（${hostOf(url)}）：${cause instanceof Error ? cause.message : String(cause)}`,
      { retryable: true, cause },
    );
  }

  let text = "";
  try {
    text = await response.text();
  } catch (cause) {
    // 错误响应的 body 可选，HTTP 状态仍决定是否重试（login-client.ts 同款）。
    if (response.ok) {
      throw new StepcodeLoginError(`StepCode 登录 ${phase} 响应读取中断（${hostOf(url)}）`, {
        retryable: true,
        cause,
      });
    }
  }
  if (Buffer.byteLength(text || "", "utf8") > MAX_RESPONSE_BYTES) {
    throw new StepcodeLoginError(`StepCode 登录 ${phase} 响应超过 64KB 上限（${hostOf(url)}）`);
  }

  let parsed;
  try {
    parsed = text.trim() ? JSON.parse(text) : undefined;
  } catch (cause) {
    if (response.ok) {
      throw new StepcodeLoginError(`StepCode 登录 ${phase} 响应不是合法 JSON（HTTP ${response.status}）`, {
        cause,
      });
    }
  }

  if (!response.ok) {
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    throw new StepcodeLoginError(
      `StepCode 登录 ${phase} 请求失败（HTTP ${response.status}${envelopeDetail(parsed)}）`,
      { retryable, status: response.status },
    );
  }
  if (!isPlainObject(parsed)) {
    throw new StepcodeLoginError(`StepCode 登录 ${phase} 响应不是 JSON 对象（HTTP ${response.status}）`);
  }
  // status 存在且 ≠ 0 即视为拒绝（login-client.ts request() 末段）。
  if (parsed.status !== undefined && parsed.status !== 0) {
    throw new StepcodeLoginError(`StepCode 登录被拒绝${envelopeDetail(parsed)}`, {
      status: response.status,
    });
  }
  return parsed;
}

/**
 * 发起登录：返回上游 flow_id、**仅限内存**的 pollToken、授权页 URL、轮询间隔与截止时刻。
 *
 * @param {object} p
 * @param {"stepcode-cn"|"stepcode-intl"} p.providerId
 * @param {Function} p.fetchFn
 * @returns {Promise<{flowId:string, pollToken:string, authUrl:string, intervalMs:number, expiresAt:number}>}
 *   expiresAt 为毫秒（上游 expires_at 是 unix 秒）。
 */
export async function startStepcodeLogin({ providerId, fetchFn }) {
  const site = providerSite(providerId);
  const pollToken = randomBytes(32).toString("hex");
  const payload = await requestJson({
    phase: "init",
    url: `${site.authBase}${CLI_LOGIN_PATH}/init`,
    method: "POST",
    pollToken,
    body: {
      profile: site.profile,
      origin: site.authBase,
      client: STEPCODE_CLIENT_INFO,
    },
    fetchFn,
  });

  const flowId = readString(payload, "flow_id");
  if (!flowId || !FLOW_ID_PATTERN.test(flowId)) {
    throw new StepcodeLoginError("StepCode 登录 init 响应没有可用的 flow_id");
  }
  const pollIntervalSec = readNumber(payload, "poll_interval_sec");
  if (pollIntervalSec === undefined || pollIntervalSec < 1) {
    throw new StepcodeLoginError("StepCode 登录 init 响应的 poll_interval_sec 小于 1 秒");
  }
  const expiresAtSec = readNumber(payload, "expires_at");
  if (expiresAtSec === undefined || expiresAtSec <= 0) {
    throw new StepcodeLoginError("StepCode 登录 init 响应缺少 expires_at");
  }

  return {
    flowId,
    pollToken,
    authUrl: `${site.authBase}${AUTHORIZE_PATH}?flow_id=${encodeURIComponent(flowId)}`,
    intervalMs: Math.min(MAX_POLL_INTERVAL_SEC, Math.max(1, pollIntervalSec)) * 1000,
    expiresAt: expiresAtSec * 1000,
  };
}

/**
 * 读取会话（login-client.ts::readLoginState 的兼容扩展）。
 *
 * 官方只认 `credential.login` 嵌套形态；本仓同时接受平铺形态
 * `credential.access_token/refresh_token/device_id/app_id/expires_in`
 * （老后端；嵌套优先）。任一必需字段缺失 → 会话记为缺失（返回 null），
 * **绝不因此丢掉 api_key**：会话问题永远不能变成用户的 key 丢了。
 */
function readSession(credential, now) {
  const sources = [];
  if (isPlainObject(credential.login)) {
    sources.push(credential.login);
  } else if (
    readString(credential, "access_token") ||
    readString(credential, "refresh_token") ||
    readString(credential, "device_id") ||
    readString(credential, "app_id")
  ) {
    sources.push(credential);
  }
  for (const source of sources) {
    const accessToken = readString(source, "access_token");
    const refreshToken = readString(source, "refresh_token");
    const deviceId = readString(source, "device_id");
    const appId = readString(source, "app_id");
    if (!accessToken || !refreshToken || !deviceId || !appId) continue;
    const expiresIn = readNumber(source, "expires_in");
    return {
      accessToken,
      refreshToken,
      deviceId,
      appId,
      // 毫秒 epoch（与仓库 meta 里的 expiresAt 惯例一致，见 §3.2 / login-flows）。
      accessExpiresAt: now + (expiresIn !== undefined && expiresIn > 0 ? expiresIn : DEFAULT_ACCESS_TOKEN_TTL_SEC) * 1000,
      refreshExpiresAt: jwtExpMs(refreshToken),
    };
  }
  return null;
}

/**
 * 读一次登录流程状态。
 *
 * 返回 `{state:"pending"}` | `{state:"ready", apiKey, uid?, session|null}` |
 * `{state:"failed", reason:"denied"|"unknown"}`。
 * 不可重试错误（协议错误 / HTTP 400/401/403/404/4xx / 2xx 里 status≠0）直接抛
 * StepcodeLoginError（`.retryable=false`，带 `.status` 与上游说明）。
 */
export async function pollStepcodeLogin({ providerId, flowId, pollToken, fetchFn, now = Date.now() }) {
  const site = providerSite(providerId);
  const id = String(flowId || "");
  if (!FLOW_ID_PATTERN.test(id)) {
    throw new StepcodeLoginError("StepCode 登录 flow_id 格式不合法");
  }
  const payload = await requestJson({
    phase: "poll",
    url: `${site.authBase}${CLI_LOGIN_PATH}/poll/${encodeURIComponent(id)}`,
    method: "GET",
    pollToken,
    fetchFn,
  });

  const state = readString(payload, "state");
  if (state === "pending") return { state: "pending" };
  if (state === "failed") {
    return { state: "failed", reason: readString(payload, "reason") === "denied" ? "denied" : "unknown" };
  }
  if (state !== "ready") {
    throw new StepcodeLoginError(
      `StepCode 登录 poll 响应含未知 state${state ? `（${state}）` : ""}`,
    );
  }

  const credential = payload.credential;
  if (!isPlainObject(credential)) {
    throw new StepcodeLoginError("StepCode 登录 poll 的 ready 响应缺少 credential 对象");
  }
  const apiKey = readString(credential, "api_key");
  if (!apiKey) throw new StepcodeLoginError("StepCode 登录 poll 的 ready 响应缺少 api_key");
  const uid = readBoundedUid(readString(payload, "uid"));
  return {
    state: "ready",
    apiKey,
    ...(uid ? { uid } : {}),
    session: readSession(credential, now),
  };
}

function readRefreshToken(value) {
  if (!isPlainObject(value)) return undefined;
  const raw = readString(value, "raw");
  if (!raw) return undefined;
  const mode = readNumber(value, "mode");
  const duration = readNumber(value, "duration");
  return {
    raw,
    ...(mode !== undefined ? { mode } : {}),
    ...(duration !== undefined && duration > 0 ? { duration } : {}),
  };
}

/**
 * 刷新账号会话（login-refresh.ts::refreshStepLoginState 逐字）。
 *
 * 语义（该文件头注释，线上验证过）：
 *   · 刷新不可兑换时 Passport 仍回 HTTP 200 + mode=ANONYMOUS(1)，所以必须看 mode，
 *     不能信状态码；
 *   · 除 mode=1 外的一切失败（任何非 2xx、响应形状不对、缺 mode）都是 transient —
 *     4xx 多半是网关/区域/WAF 拒绝，据此判死会平白让用户重登；
 *   · refresh token 目前不轮换，响应没给新值就沿用旧值。
 *
 * 失败抛 StepcodeRefreshError，`.failure` 为 "unredeemable" | "transient"。
 *
 * @param {object} p
 * @param {string} p.providerId
 * @param {{accessToken:string, refreshToken:string, deviceId:string, appId:string}} p.session
 * @param {Function} p.fetchFn
 * @param {number} [p.now]
 * @returns {Promise<object>} 新 session（形状同登录会话）
 */
export async function refreshStepcodeSession({ providerId, session, fetchFn, now = Date.now() }) {
  const site = providerSite(providerId);
  const accessToken = String(session?.accessToken || "").trim();
  const refreshToken = String(session?.refreshToken || "").trim();
  const deviceId = String(session?.deviceId || "").trim();
  const appId = String(session?.appId || "").trim();
  if (!accessToken || !refreshToken || !deviceId || !appId) {
    throw new StepcodeRefreshError("StepCode 账号会话材料不完整，无法刷新", "transient");
  }

  let response;
  try {
    response = await fetchFn(`${site.authBase}${PASSPORT_REFRESH_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "connect-protocol-version": "1",
        // Oasis-Token 是 access 与 refresh 两段 JWT 用 "..." 拼起来的 cookie 值。
        cookie: `Oasis-Token=${accessToken}...${refreshToken}`,
        "Oasis-appID": appId,
        "Oasis-Platform": "web",
        "Oasis-Webid": deviceId,
      },
      body: "{}",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    throw new StepcodeRefreshError(
      `StepCode 账号会话刷新请求无法完成（${hostOf(site.authBase)}）：${cause instanceof Error ? cause.message : String(cause)}`,
      "transient",
      { cause },
    );
  }

  if (!response.ok) {
    throw new StepcodeRefreshError(`StepCode 账号会话刷新失败（HTTP ${response.status}）`, "transient", {
      status: response.status,
    });
  }
  let payload;
  try {
    payload = await response.json();
  } catch (cause) {
    throw new StepcodeRefreshError("StepCode 账号会话刷新返回了无法解析的响应", "transient", { cause });
  }

  const access = readRefreshToken(payload?.accessToken);
  // 唯一能证明会话已死的答案：mode 存在且 ≠ SIGN_IN。
  if (access?.mode !== undefined && access.mode !== MODE_SIGN_IN) {
    throw new StepcodeRefreshError("StepCode 账号会话已失效（未登录状态）", "unredeemable");
  }
  if (!access || access.mode === undefined) {
    throw new StepcodeRefreshError("StepCode 账号会话刷新返回了意外形状", "transient");
  }
  const refresh = readRefreshToken(payload?.refreshToken);
  const nextRefreshToken = refresh?.raw || refreshToken;
  const duration = access.duration && access.duration > 0 ? access.duration : DEFAULT_ACCESS_TOKEN_TTL_SEC;
  return {
    accessToken: access.raw,
    refreshToken: nextRefreshToken,
    deviceId,
    appId,
    accessExpiresAt: now + duration * 1000,
    refreshExpiresAt: jwtExpMs(nextRefreshToken) ?? (session?.refreshExpiresAt ?? null),
  };
}

/* ════════════════════════════════════════════════════════════════════════
 * 批 B：对话适配器（模型目录 / 请求头 / 请求体归一 / StepCode 排队协议）
 *
 * 协议事实逐字取自取证报告 §3.1–3.2、§4、§5 与官方 CLI（MIT）：
 *   packages/coding-agent/src/step/model-queue.ts        —— 排队协议
 *   packages/coding-agent/src/step/trace-headers.ts      —— x-step-* / x-session-id
 *   packages/providers/src/step-provider/index.ts L93-134 / L421-520
 *                                                        —— 模型目录 / 详情端点
 * 所有出网函数都接收 fetchFn；生产入口传入仓库的 directFetch（自动吃中继作用域），
 * 模块内不引用全局 fetch。
 * ════════════════════════════════════════════════════════════════════════ */

/** 模型请求头（REPORT §3.1；逐字，不含 queue id —— 由排队包装器在发送前添加）。 */
export function stepcodeModelHeaders({ token, sessionId } = {}) {
  const value = String(token || "").trim();
  if (!value) throw new Error("StepCode 模型请求缺少 API Key");
  const sid = String(sessionId || "").trim();
  if (!sid) throw new Error("StepCode 模型请求缺少会话 id");
  return {
    authorization: `Bearer ${value}`,
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": STEPCODE_DESKTOP.userAgent,
    "x-stainless-lang": "js",
    "x-stainless-package-version": STEPCODE_DESKTOP.sdkVersion,
    "x-stainless-os": "Windows",
    "x-stainless-arch": "x64",
    "x-stainless-runtime": "node",
    "x-stainless-runtime-version": STEPCODE_DESKTOP.runtimeVersion,
    "x-stainless-retry-count": "0",
    "x-step-client": STEPCODE_DESKTOP.client,
    "x-step-client-version": STEPCODE_DESKTOP.version,
    "x-session-id": sid,
  };
}

/** 模型目录 / 模型详情请求头（REPORT §3.2：只有 accept + authorization）。 */
export function stepcodeModelListHeaders({ token } = {}) {
  const value = String(token || "").trim();
  if (!value) throw new Error("StepCode 模型目录请求缺少 API Key");
  return { accept: "application/json", authorization: `Bearer ${value}` };
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
  }
  return "";
}

/**
 * 稳定的会话 id（x-session-id）。
 *
 * 仓库里已有一份「稳定派生」：`gateway/upstream.js::resolveZcodeSessionId`
 * （按「账号 + 会话键」派生 UUID 形态）。但 upstream.js 会 import 本模块
 * （对话包装器），这里再反向 import 会成环；按任务书 §3.1 的兜底算法实现：
 * sha256(modelId + 首条 system + 首条 user 文本) 取前 32 hex。同一段对话重放
 * 得到同一 id（上游缓存会话亲和），不同对话也不同。
 *
 * 与仓库既有派生的语义差（批 B 审查 P2-7，当前无影响）：本函数不含账号 id，
 * 所以**首条 user 与 system 完全相同的两个账号会得到同一个 id**；上游的缓存
 * 亲和实际按 api_key 分区，不会串号。同一对话的多轮请求共用本 id 也是刻意的
 * （会话亲和按对话而非单轮）。若将来上游要求按账号隔离，给 seed 加 accountId 即可。
 */
export function stepcodeSessionId(modelId, body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const system = messages
    .filter((m) => m?.role === "system" || m?.role === "developer")
    .map((m) => messageText(m.content))
    .join("\n");
  const firstUser = messages.find((m) => m?.role === "user");
  const seed = `${String(modelId || "")}\n${system}\n${messageText(firstUser?.content)}`;
  return createHash("sha256").update(`stepcode-session:${seed}`).digest("hex").slice(0, 32);
}

/** 档位序（REPORT §4.4：STEP_EFFORT_LEVELS 升序）。 */
const STEPCODE_EFFORT_RANK = Object.freeze({
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
});

/**
 * 把入站 effort 归一到模型声明的档位（§3.3 规则 4）。
 *
 * 取「不高于原值的最近支持档」；原值比所有支持档都高 → 取最高支持档；
 * 原值是 none/off/空 → null（调用方不发该字段）；模型无档位 → null。
 * 表外值（上游将来加新词）：只有模型明确声明支持时才原样发，否则不发，
 * 不猜一个它对不上的档位。
 */
export function resolveStepcodeEffort(rawEffort, supportedLevels) {
  const raw = String(rawEffort || "").trim().toLowerCase();
  if (!raw || raw === "none" || raw === "off" || raw === "false" || raw === "disabled") return null;
  const supported = Array.isArray(supportedLevels)
    ? supportedLevels.map((level) => String(level || "").trim().toLowerCase()).filter(Boolean)
    : [];
  if (supported.length === 0) return null;
  const wanted = STEPCODE_EFFORT_RANK[raw];
  if (wanted === undefined) return supported.includes(raw) ? raw : null;
  let best = null;
  let bestRank = -1;
  for (const level of supported) {
    const rank = STEPCODE_EFFORT_RANK[level];
    if (rank === undefined) continue;
    if (rank <= wanted && rank > bestRank) {
      bestRank = rank;
      best = level;
    }
  }
  // 有「不高于原值」的档就取最近的一档；原值比所有支持档都高时，
  // 所有支持档都满足「不高于原值」，这里自然取到最高支持档。
  if (best) return best;
  // 支持档全都高于原值（如 minimal 遇上只支持 low/high 的模型）：不升级思考强度，不发。
  return null;
}

/** 深拷贝（仅用于 JSON 形请求体；非 JSON 值原样返回）。 */
function cloneJson(value) {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value));
}

/**
 * 递归剥掉消息里的内部承载字段（cache_control / x_anthropic_* / x_*）。
 *
 * 只作用于 messages（含 content parts / tool_calls），**不碰 tools 的
 * function.parameters** —— 那是用户给的 JSON Schema，删里面的同名属性会
 * 改坏工具定义。顶层承载字段在 normalize 里显式删除。
 */
function stripMessageCarriers(value) {
  if (Array.isArray(value)) {
    return value.map((item) => stripMessageCarriers(item));
  }
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (lower === "cache_control" || lower.startsWith("x_anthropic_") || lower.startsWith("x_")) continue;
    out[key] = stripMessageCarriers(item);
  }
  return out;
}

/**
 * 请求体归一化（入站 OpenAI 形 body → Step 请求体，§3.3 规则 1–7）。
 *
 * @param {object} body 入站 OpenAI 形请求体
 * @param {string} modelId 目录里的 Step 模型 id
 * @param {object} [options]
 * @param {string[]} [options.supportedLevels] 模型声明的档位（空 = 路由模型，不发 effort）
 * @param {number} [options.maxOutputTokens] 目录里的输出上限（有才裁剪）
 * @param {Buffer|string|null} [options.rawBodyBuffer] 剥离承载字段之前的原始体
 *        （Anthropic 形入站的 thinking.budget_tokens 只在 x_anthropic_thinking 里）
 */
export function normalizeStepcodeChatBody(body, modelId, { supportedLevels, maxOutputTokens, rawBodyBuffer = null } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("StepCode 请求体必须是 JSON 对象");
  }
  const model = String(modelId || "").trim();
  if (!model) throw new Error("StepCode 请求体缺少模型 id");
  const out = cloneJson(body);

  // 1. model / stream / stream_options / store
  out.model = model;
  out.stream = true;
  // include_usage **强制** true（批 B 审查 P1-1）：与 gateway/upstream.js::replaceModelInBody
  //（约 L3125）同口径。客户端的 stream_options 可能与上游无关（`{}`、`include_usage:false`），
  // 而 usage 是调用记录 / 日统计 / 缓存统计的唯一来源；专用路径不经过 replaceModelInBody，
  // 所以必须在这里强制补上，原有的其它键仍原样保留。
  // 非对象/数组的输入视为「没给」（展开数组会造出数字键）。
  const streamOptions = out.stream_options && typeof out.stream_options === "object" && !Array.isArray(out.stream_options)
    ? out.stream_options
    : {};
  out.stream_options = { ...streamOptions, include_usage: true };
  out.store = false;

  // 2. developer → system
  if (Array.isArray(out.messages)) {
    for (const message of out.messages) {
      if (message && typeof message === "object" && message.role === "developer") message.role = "system";
    }
  }

  // 3. max_tokens → max_completion_tokens（两者并存时丢弃 max_tokens，批 B 审查 P2-5：
  //    桌面端报文里没有 max_tokens，严格上游可能因未知字段 400）；按目录上限裁剪。
  const hasMaxTokens = out.max_tokens !== undefined;
  if (hasMaxTokens) {
    if (out.max_completion_tokens === undefined) out.max_completion_tokens = out.max_tokens;
    delete out.max_tokens;
  }
  if (out.max_completion_tokens !== undefined) {
    const n = Number(out.max_completion_tokens);
    const cap = Number(maxOutputTokens);
    if (Number.isFinite(n) && n > 0 && Number.isFinite(cap) && cap > 0 && n > cap) {
      out.max_completion_tokens = cap;
    }
  }

  // 4. effort 取值（任务书 §3.3.4 的优先级）：
  //    ① body.reasoning_effort → ② reasoning.effort → ③ thinking.effort 是三段**显式**来源；
  //    其它写法（reasoningEffort(camel) / reasoning:"high" / thinking:{type:"enabled"} 或带
  //    budget_tokens）以及原始体（剥离前）里的 x_anthropic_thinking 交给已导出的
  //    models/amazonquick.js::quickReasoningEffort —— 不再自写一份「读原始体」的副本
  //    （批 B 审查 P2-3）。
  //
  //    为什么显式三源必须排在 quickReasoningEffort 之前：stripCacheControlBuffer 会把
  //    Anthropic 的 thinking 预算压成 thinking:{type:"enabled"}（无 effort 键），
  //    quickReasoningEffort 的 thinking 分支会把 enabled 读成 high；若它先跑，
  //    rawBodyBuffer 里的预算 12000（medium）就会被盖掉。
  let rawEffort = "";
  if (typeof out.reasoning_effort === "string" && out.reasoning_effort.trim()) {
    rawEffort = out.reasoning_effort.trim();
  } else if (out.reasoning && typeof out.reasoning === "object" && typeof out.reasoning.effort === "string" && out.reasoning.effort.trim()) {
    rawEffort = out.reasoning.effort.trim();
  } else if (out.thinking && typeof out.thinking === "object" && typeof out.thinking.effort === "string" && out.thinking.effort.trim()) {
    rawEffort = out.thinking.effort.trim();
  } else {
    // carrier（原始体的预算）优先；没有则再读 camel / 字符串 reasoning / enabled 形态。
    rawEffort = quickReasoningEffort(out, rawBodyBuffer);
  }
  const effort = resolveStepcodeEffort(rawEffort, supportedLevels);
  if (effort) out.reasoning_effort = effort;
  else delete out.reasoning_effort;
  // 承载字段一律不发给上游
  delete out.x_anthropic_thinking;
  delete out.thinking;
  delete out.reasoning;
  // camelCase 也是客户端写法，不是 Step 字段（桌面端只发 reasoning_effort）。
  delete out.reasoningEffort;

  // 5. 递归剥掉消息里的内部承载字段
  if (Array.isArray(out.messages)) out.messages = stripMessageCarriers(out.messages);

  // 6. tools：只留 function；strict 未定义补 false；无 tools 但历史有 tool_calls → []
  let hasTools = false;
  if (Array.isArray(out.tools)) {
    out.tools = out.tools
      .filter((tool) => tool && typeof tool === "object" && tool.type === "function")
      .map((tool) => {
        const fn = tool.function && typeof tool.function === "object" ? { ...tool.function } : {};
        if (fn.strict === undefined) fn.strict = false;
        return { ...tool, function: fn };
      });
    hasTools = true;
  }
  if (!hasTools) {
    const historyHasToolCalls = Array.isArray(out.messages)
      && out.messages.some((message) => message?.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0);
    if (historyHasToolCalls) out.tools = [];
  }

  // 7. temperature / top_p / stop / response_format / tool_choice 等原样透传
  return out;
}

/* ════════════════════════════════════════════════════════════════════════
 * StepCode 排队协议（model-queue.ts::createStepModelQueueFetch 的 JS 移植）
 *
 * 首发 429 + `x-stepcode-queue-state: waiting` 表示占位排队（不是限流）。
 * 轮询队列状态，ready 后用**同一个 queue id、同一份字节**重发；closed 合成
 * HTTP 410（x-should-retry:false）。整次调用最多等 20 分钟；自己放弃时
 * POST <queue>/cancel 释放名额（结果忽略）。
 *
 * 取舍（任务书 §3.2）：等待期间**不提前返回 Response** —— 等拿到被受理后的
 * 真实响应再返回，状态码与错误体才是真的。等待期间响应调用方 signal：
 * 客户端断开 → 立刻 cancel 并中止。
 * ════════════════════════════════════════════════════════════════════════ */

const QUEUE_ID_HEADER = "x-stepcode-queue-id";
const QUEUE_STATE_HEADER = "x-stepcode-queue-state";
const QUEUE_POSITION_HEADER = "x-stepcode-queue-position";
const QUEUE_REASON_HEADER = "x-stepcode-queue-reason";
const LIMIT_SCOPE_HEADER = "x-stepcode-limit-scope";
const RETRY_AFTER_HEADER = "retry-after-ms";

/** 描述模型请求 body 的头；控制请求不带（官方 BODY_HEADERS）。 */
const QUEUE_BODY_HEADERS = new Set(["content-length", "content-type", "content-encoding", "transfer-encoding", "accept"]);

/** 队列端点按请求主机名固定（官方 QUEUE_ENDPOINTS，逐字）。 */
const STEPCODE_QUEUE_ENDPOINTS = Object.freeze({
  "api.stepfun.com": "https://api.stepfun.com/stepcode/v1/queue",
  "api.stepfun.ai": "https://api.stepfun.ai/stepcode/v1/queue",
});

const DEFAULT_QUEUE_POLL_INTERVAL_MS = 5_000;
const MAX_QUEUE_POLL_INTERVAL_MS = 30_000;
const DEFAULT_QUEUE_MAX_WAIT_MS = 20 * 60_000;
const QUEUE_POLL_TIMEOUT_MS = 10_000;
const FIRST_POLL_BACKOFF_MS = 1_000;
const MAX_POLL_BACKOFF_MS = 8_000;
const DEFAULT_POLL_FAILURE_BUDGET_MS = 30_000;
const QUEUE_CANCEL_TIMEOUT_MS = 1_000;
const QUEUE_ENDED_STATUS = 410;

/** 排队结束原因（官方 StepQueueClosedReason）与文案，逐字。 */
const QUEUE_CLOSED_REASON_TEXT = Object.freeze({
  queue_full: "The request queue is full. Try again later.",
  user_limit: "You have too many requests waiting in line. Wait for them to finish and try again.",
  max_wait_exceeded: "The request waited in line too long. Try again later.",
});
const QUEUE_CLOSED_GENERIC_TEXT = "The request left the queue. Send it again.";

/** 429 限流范围文案（官方 LIMIT_SCOPE_TEXT，逐字）。 */
const LIMIT_SCOPE_TEXT = Object.freeze({
  user_quota: "Your Step usage limit was reached.",
  upstream_capacity: "Step is at capacity right now.",
});

function closedReasonFrom(value) {
  const code = typeof value === "string" ? value.trim().toLowerCase() : "";
  return Object.hasOwn(QUEUE_CLOSED_REASON_TEXT, code) ? code : undefined;
}

function limitScopeFrom(value) {
  const scope = typeof value === "string" ? value.trim().toLowerCase() : "";
  return Object.hasOwn(LIMIT_SCOPE_TEXT, scope) ? scope : undefined;
}

/** 官方 stepModelQueueClosedMessage：文案 + 原因码（诊断用）。 */
export function stepcodeQueueClosedMessage(reason) {
  return reason ? `${QUEUE_CLOSED_REASON_TEXT[reason]} (${reason})` : QUEUE_CLOSED_GENERIC_TEXT;
}

function queueNonNegativeInteger(value) {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

function queuePollInterval(value) {
  const ms = queueNonNegativeInteger(value);
  return ms === undefined || ms === 0 ? DEFAULT_QUEUE_POLL_INTERVAL_MS : Math.min(ms, MAX_QUEUE_POLL_INTERVAL_MS);
}

function queueState(response) {
  return response.status === 429 ? String(response.headers.get(QUEUE_STATE_HEADER) || "").trim().toLowerCase() : "";
}

function isQueuedResponse(response) {
  return queueState(response) === "waiting";
}

function isClosedResponse(response) {
  return queueState(response) === "closed";
}

/** 合成结束排队调用的 410（官方 queueEnded 逐字形状）。 */
function queueEnded(reason, message = stepcodeQueueClosedMessage(reason)) {
  return new Response(
    JSON.stringify({ error: { message, type: "queue_closed", code: "queue_closed", ...(reason ? { reason } : {}) } }),
    {
      status: QUEUE_ENDED_STATUS,
      headers: { "content-type": "application/json", "x-should-retry": "false" },
    },
  );
}

/** 429 带 limit-scope 时，官方只在错误消息前加一句说明（状态/头保留）。 */
async function withLimitScope(response) {
  const scope = response.status === 429 ? limitScopeFrom(response.headers.get(LIMIT_SCOPE_HEADER)) : undefined;
  if (!scope) return response;
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const error = body && typeof body === "object" ? body.error : undefined;
  const message = error && typeof error === "object" ? error.message : undefined;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  if (typeof message !== "string") {
    return new Response(text, { status: response.status, statusText: response.statusText, headers });
  }
  error.message = `${LIMIT_SCOPE_TEXT[scope]} ${message}`;
  return new Response(JSON.stringify(body), { status: response.status, statusText: response.statusText, headers });
}

/** 非排队响应：closed 转 410；普通 429 保留原状态/头，带 scope 时加前缀。 */
async function settleQueueResponse(response) {
  if (isClosedResponse(response)) {
    await response.body?.cancel().catch(() => {});
    return queueEnded(closedReasonFrom(response.headers.get(QUEUE_REASON_HEADER)));
  }
  return withLimitScope(response);
}

/** 中止错误：始终是 Error（调用方与 SDK 都判 instanceof Error）。 */
function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new DOMException(reason === undefined ? "This operation was aborted" : String(reason), "AbortError");
}

function defaultQueueSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 调用方 signal + 超时；返回可释放的组合信号（无 AbortSignal.any 的 Node 18 兜底）。 */
function withTimeoutSignal(caller, timeoutMs, makeTimeout = (ms) => AbortSignal.timeout(ms)) {
  const timeout = makeTimeout(timeoutMs);
  if (!caller) return { signal: timeout, dispose() {} };
  const controller = new AbortController();
  const abortCaller = () => controller.abort(caller.reason);
  const abortTimeout = () => controller.abort(timeout.reason);
  if (caller.aborted) abortCaller();
  else caller.addEventListener("abort", abortCaller, { once: true });
  if (timeout.aborted) abortTimeout();
  else timeout.addEventListener("abort", abortTimeout, { once: true });
  return {
    signal: controller.signal,
    dispose() {
      caller.removeEventListener("abort", abortCaller);
      timeout.removeEventListener("abort", abortTimeout);
    },
  };
}

function readQueueStatus(value) {
  if (!value || typeof value !== "object") return undefined;
  const state = value.state;
  if (state !== "waiting" && state !== "ready" && state !== "closed") return undefined;
  return {
    state,
    position: queueNonNegativeInteger(value.position),
    retryAfterMs: queuePollInterval(value.retry_after_ms),
    reason: closedReasonFrom(value.reason),
  };
}

/** 请求体字节：重发必须逐字节一致（官方捕获一次、每轮 slice）。 */
function requestBodyBytes(body) {
  if (body === undefined || body === null) return undefined;
  if (Buffer.isBuffer(body)) return new Uint8Array(body);
  if (body instanceof Uint8Array) return new Uint8Array(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0));
  if (typeof body === "string") return new Uint8Array(Buffer.from(body, "utf8"));
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  throw new Error("StepCode 排队协议只支持已序列化的字节请求体");
}

function requestUrlOf(input) {
  try {
    if (typeof input === "string") return new URL(input);
    if (input instanceof URL) return input;
    if (input && typeof input.url === "string") return new URL(input.url);
    return undefined;
  } catch {
    return undefined;
  }
}

/** 控制请求路径判定（与官方 isQueueControl 同义）。 */
function isQueueControlUrl(url, queueBase) {
  try {
    const path = new URL(queueBase).pathname;
    return url.pathname === path || url.pathname.startsWith(`${path}/`);
  } catch {
    return false;
  }
}

/**
 * 返回 `async (url, init) => Response`（官方 createStepModelQueueFetch 的 JS 移植）。
 *
 * @param {object} p
 * @param {Function} p.fetchFn 底层 fetcher（生产 = directFetch）
 * @param {AbortSignal} [p.signal] 调用方中止信号
 * @param {Function} [p.now] 注入时钟
 * @param {Function} [p.sleep] 注入等待（ms, signal）
 * @param {Record<string,string>} [p.queueEndpoints] 测试用端点覆盖
 * @param {number} [p.maxWaitMs]
 * @param {number} [p.pollFailureBudgetMs]
 * @param {Function} [p.queueId]
 * @param {Function} [p.timeoutSignal] **仅测试用**：`(ms) => AbortSignal` 工厂，缺省
 *        `AbortSignal.timeout`。单次轮询超时与 cancel 超时都经它构造，测试据此观测
 *        两个官方常量（POLL_TIMEOUT_MS / CANCEL_TIMEOUT_MS）的真实取值，不必真等。
 * @returns {Function}
 */
export function createStepcodeQueueFetch({
  fetchFn,
  signal,
  now = Date.now,
  sleep = defaultQueueSleep,
  queueEndpoints = STEPCODE_QUEUE_ENDPOINTS,
  maxWaitMs = DEFAULT_QUEUE_MAX_WAIT_MS,
  pollFailureBudgetMs = DEFAULT_POLL_FAILURE_BUDGET_MS,
  queueId = randomUUID,
  timeoutSignal = (ms) => AbortSignal.timeout(ms),
} = {}) {
  if (typeof fetchFn !== "function") throw new Error("StepCode 排队包装器缺少 fetchFn");
  const base = fetchFn;
  const caller = signal;
  return async (input, init = {}) => {
    const url = requestUrlOf(input);
    const queueBase = url && Object.hasOwn(queueEndpoints, url.hostname) ? queueEndpoints[url.hostname] : undefined;
    // 非 Step 主机 / 控制请求本身：原样交给底层 fetcher，不排队、不加 queue id。
    if (!url || !queueBase || isQueueControlUrl(url, queueBase)) return base(input, init);
    return queuedFetch(url, init, queueBase);
  };

  async function queuedFetch(url, init, queueBase) {
    const id = queueId();
    const headers = new Headers(init.headers || {});
    headers.set(QUEUE_ID_HEADER, id);
    // 只捕获一次：每次重发都是这份字节的拷贝。
    const body = requestBodyBytes(init.body);
    // 与官方的差异（批 B 审查 P2-4，当前无影响）：官方把「会话取消（caller）」与
    // 「SDK 单次尝试超时（attempt）」分成两个信号，并规定单次尝试超时不得结束排队等待。
    // 本仓 callStepcodeChat 传入的 init.signal 与 caller 是同一个（runWithAbortableStream
    // 的 bindClientAbort 产物），该信号不带超时，所以合并成一个不会让排队被超时掐断；
    // 若将来有人给 init.signal 加上 per-attempt 超时，这里要按官方拆成两个信号。
    const attempt = init.signal || caller;
    const method = String(init.method || "POST").toUpperCase();
    const send = (signalToUse) =>
      base(url.toString(), {
        ...init,
        method,
        headers: new Headers(headers),
        ...(body ? { body: new Uint8Array(body) } : {}),
        ...(signalToUse ? { signal: signalToUse } : {}),
      });
    // 控制请求：原请求的凭据与路由头授权它们；描述 body 的头不适用。
    // 两个控制请求都按 queue id 指认名额（无 query、无 body），走未包装的 fetcher。
    const controlHeaders = new Headers({ accept: "application/json" });
    for (const [name, value] of headers) {
      if (!QUEUE_BODY_HEADERS.has(name.toLowerCase())) controlHeaders.set(name, value);
    }
    controlHeaders.set(QUEUE_ID_HEADER, id);
    const leave = async () => {
      try {
        const response = await base(`${queueBase}/cancel`, {
          method: "POST",
          headers: controlHeaders,
          signal: timeoutSignal(QUEUE_CANCEL_TIMEOUT_MS),
        });
        await response.body?.cancel().catch(() => {});
      } catch {
        // 不可达/太慢：让服务端的租约结束名额（官方同款忽略）。
      }
    };

    // 首发被中止是调用方自己的事：服务端没说过已排队；若排了，租约到期会释放。
    const first = await send(attempt);
    if (!isQueuedResponse(first)) return await settleQueueResponse(first);

    let position = queueNonNegativeInteger(first.headers.get(QUEUE_POSITION_HEADER));
    let delay = queuePollInterval(first.headers.get(RETRY_AFTER_HEADER));
    await first.body?.cancel().catch(() => {});
    const deadline = now() + maxWaitMs;
    let lastSuccess = now();
    let failures = 0;
    // 自己停止等待：先释放名额，再按 closed 结束（官方 giveUp）。
    const giveUp = async (reason, message) => {
      await leave();
      return queueEnded(reason, message);
    };
    try {
      for (;;) {
        const remaining = deadline - now();
        if (remaining <= 0) return await giveUp("max_wait_exceeded");
        // 等待期间只响应调用方取消；单次轮询自己的超时不结束排队。
        await sleep(Math.min(delay, remaining), caller);
        if (deadline - now() <= 0) continue;
        let status;
        try {
          const timeout = withTimeoutSignal(caller, QUEUE_POLL_TIMEOUT_MS, timeoutSignal);
          let response;
          try {
            response = await base(queueBase, { method: "GET", headers: controlHeaders, signal: timeout.signal });
          } finally {
            timeout.dispose();
          }
          if (response.ok) {
            status = readQueueStatus(await response.json().catch(() => undefined));
          } else if (response.status === 401 || response.status === 403) {
            // 凭据问题：把该响应原样交回（与模型路由上的 401 同语义）。
            return response;
          } else {
            await response.body?.cancel().catch(() => {});
            if (response.status === 404) status = { state: "closed", retryAfterMs: delay };
            // 被限流或故障的状态端点可以再问；其它答案问也没用。
            else if (response.status !== 429 && response.status < 500) {
              return await giveUp(undefined, `Queue status request failed with HTTP ${response.status}`);
            }
          }
        } catch {
          if (caller?.aborted) throw abortError(caller);
        }
        if (!status) {
          if (now() - lastSuccess < pollFailureBudgetMs) {
            delay = Math.min(FIRST_POLL_BACKOFF_MS * 2 ** failures, MAX_POLL_BACKOFF_MS);
            failures += 1;
            continue;
          }
          // 状态端点持续失败：生成路由可能仍能服务（服务端保不住队列时会直接跑，
          // 名额过期时会重新排）。用同一个 id 重发，而不是结束调用。
          status = { state: "ready", retryAfterMs: delay };
        }
        lastSuccess = now();
        failures = 0;
        delay = status.retryAfterMs;
        if (status.state === "closed") return queueEnded(status.reason);
        if (status.state === "waiting") {
          position = status.position ?? position;
          continue;
        }
        // ready：用同一个 queue id、同一份字节重发（重发又被排队则继续循环）。
        let response;
        try {
          const resendSignal = caller
            ? (attempt && !attempt.aborted
              ? (typeof AbortSignal.any === "function" ? AbortSignal.any([caller, attempt]) : caller)
              : caller)
            : attempt;
          response = await send(resendSignal);
        } catch (error) {
          // 重发在途中失败（不是中止）时名额还留在队首：释放后让重试策略看到失败。
          if (!caller?.aborted) await leave();
          throw error;
        }
        if (!isQueuedResponse(response)) return await settleQueueResponse(response);
        position = queueNonNegativeInteger(response.headers.get(QUEUE_POSITION_HEADER)) ?? position;
        delay = queuePollInterval(response.headers.get(RETRY_AFTER_HEADER));
        void response.body?.cancel().catch(() => {});
      }
    } catch (error) {
      if (caller?.aborted) {
        await leave();
        throw abortError(caller);
      }
      throw error;
    }
  }
}

/* ════════════════════════════════════════════════════════════════════════
 * 对话编排（callStepcodeChat）
 * ════════════════════════════════════════════════════════════════════════ */

function findCatalogEntry(providerId, modelId) {
  const models = PROVIDER_MODELS[providerId] || [];
  const wanted = String(modelId || "").toLowerCase();
  return models.find((model) => String(model.id || "").toLowerCase() === wanted) || null;
}

/**
 * 一次 StepCode 对话调用：解析 → 归一 → 排队包装 → 返回上游 Response。
 *
 * @param {object} p
 * @param {"stepcode-cn"|"stepcode-intl"} p.providerId
 * @param {string} p.token 账号的模型 API Key（不是会话 JWT）
 * @param {object} [p.meta] 账号 meta（当前只用于诊断）
 * @param {Buffer} p.bodyBuffer 入站 OpenAI 形请求体（已剥承载字段）
 * @param {string} p.modelId Step 模型 id（发上游的 model）
 * @param {string} [p.modelFormat] 目录里的 format（stepcode 必须是 openai）
 * @param {Buffer|string|null} [p.rawBodyBuffer] 剥离前的原始体（Anthropic 入站的思考预算）
 * @param {AbortSignal} [p.signal]
 * @param {Function} [p.fetchFn] 生产 = directFetch
 * @returns {Promise<Response>}
 */
export async function callStepcodeChat({
  providerId,
  token,
  meta = {},
  bodyBuffer,
  modelId,
  modelFormat,
  rawBodyBuffer = null,
  signal,
  fetchFn = directFetch,
} = {}) {
  void meta;
  const site = providerSite(providerId);
  // 目录格式必须与适配器一致：Anthropic 形入站经 messages-server 转成 OpenAI 形才到这里，
  // 模型条目本身是 openai（models/catalog/stepcode.js 未声明 format → 目录默认 openai）。
  if (modelFormat && String(modelFormat).toLowerCase() !== "openai") {
    throw new Error(`StepCode 只支持 OpenAI 形上游，模型格式为 ${modelFormat}`);
  }
  let body;
  try {
    body = JSON.parse(Buffer.isBuffer(bodyBuffer) ? bodyBuffer.toString("utf8") : String(bodyBuffer));
  } catch {
    throw new Error("StepCode 请求体不是合法 JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("StepCode 请求体必须是 JSON 对象");
  }
  const entry = findCatalogEntry(providerId, modelId);
  const normalized = normalizeStepcodeChatBody(body, modelId, {
    supportedLevels: entry?.reasoningEfforts,
    maxOutputTokens: entry?.maxOutputTokens,
    rawBodyBuffer,
  });
  const serialized = Buffer.from(JSON.stringify(normalized), "utf8");
  const headers = stepcodeModelHeaders({ token, sessionId: stepcodeSessionId(modelId, normalized) });
  const queuedFetch = createStepcodeQueueFetch({ fetchFn, signal });
  const response = await queuedFetch(`${site.apiBase}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: serialized,
    ...(signal ? { signal } : {}),
  });
  // 排队被关闭 / 本侧放弃（合成 410）：编排层按 429 限流处理（冷却 60s、换号）。
  //
  // 与真·限流的可区分性（批 B 审查 P2-8，当前无影响）：`classifySpecialThrownError`
  // 只认 `status:429`，日志/面板会记为 `upstream_rate_limited`；本错误额外的
  // `code: "stepcode_queue_closed"` 与文案「StepCode 排队已结束」只挂在 Error
  // 对象上、不进调用记录。三条官方排队文案均不匹配 `QUOTA_TEXT_RE`，所以不会被
  // 误判成额度耗尽（已实测）。若要在面板上区分，需扩展 UpstreamError 的 code 透传。
  if (response.status === QUEUE_ENDED_STATUS) {
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    const error = payload?.error;
    const reason = typeof error?.reason === "string" ? error.reason : "";
    const detail = typeof error?.message === "string" ? error.message : stepcodeQueueClosedMessage(reason);
    throw Object.assign(
      new Error(reason ? `StepCode 排队已结束：${reason}（${detail}）` : `StepCode 排队已结束（${detail}）`),
      { status: 429, code: "stepcode_queue_closed", reason: reason || undefined },
    );
  }
  // 用户额度用尽：打标记，编排层冷却到该号额度重置时刻（不是 60 秒限流）。
  if (response.status === 429
    && limitScopeFrom(response.headers.get(LIMIT_SCOPE_HEADER)) === "user_quota") {
    return markQuotaExhausted(response);
  }
  // upstream_capacity / 其它错误（401/402/4xx/5xx）：原样返回，交给编排层既有语义。
  return response;
}

/* ════════════════════════════════════════════════════════════════════════
 * 模型目录动态刷新（stepcodeModels）
 * ════════════════════════════════════════════════════════════════════════ */

/** 官方 STEP_USABLE_MODEL_TYPES。 */
const STEPCODE_USABLE_MODEL_TYPES = new Set(["大语言模型", "路由模型"]);
/** 官方 STEP_MODEL_DEFAULTS.contextWindow。 */
const STEPCODE_DEFAULT_CONTEXT_WINDOW = 256_000;

function readPositiveNumberField(record, key) {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function readStringField(record, key) {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readBoolField(record, key) {
  return typeof record?.[key] === "boolean" ? record[key] : undefined;
}

function readStringArrayField(record, key) {
  const value = record?.[key];
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim());
  return list.length ? list : undefined;
}

/** 并发受控的 map（详情端点最多 4 路并发，官方 §3.6 要求）。 */
async function mapWithLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      out[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

/** 详情端点：域名根 /v1/models/{id}（step_plan 子路径会 404，官方注释）。 */
function stepcodeDetailBaseUrl(apiBase) {
  return `${new URL(apiBase).origin}/v1`;
}

async function fetchStepcodeModelEfforts({ apiBase, modelId, token, fetchFn, signal }) {
  let response;
  try {
    response = await fetchFn(`${stepcodeDetailBaseUrl(apiBase)}/models/${encodeURIComponent(modelId)}`, {
      method: "GET",
      headers: stepcodeModelListHeaders({ token }),
      ...(signal ? { signal } : {}),
    });
  } catch {
    return undefined;
  }
  if (!response.ok) return undefined;
  const payload = await response.json().catch(() => undefined);
  return readStringArrayField(payload, "reasoning_effort_support_list");
}

function parseStepcodeModelEntries(payload) {
  const data = Array.isArray(payload?.data) ? payload.data : [];
  const entries = [];
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = readStringField(item, "id");
    if (!id) continue;
    entries.push({
      id,
      modelType: readStringField(item, "model_type"),
      contextWindow: readPositiveNumberField(item, "max_input_tokens"),
      maxOutputTokens: readPositiveNumberField(item, "max_output_tokens"),
      enableReason: readBoolField(item, "enable_reason"),
      vision: readBoolField(item, "enable_vision_input"),
      efforts: readStringArrayField(item, "reasoning_effort_support_list"),
    });
  }
  // 端点给 model_type 才过滤（老端点/其它端点不给时保持不过滤，官方同款）。
  const typed = entries.some((entry) => entry.modelType !== undefined);
  return typed
    ? entries.filter((entry) => entry.modelType !== undefined && STEPCODE_USABLE_MODEL_TYPES.has(entry.modelType))
    : entries;
}

function isStepcodeRootSupplementModel(id, staticById) {
  const lower = String(id || "").toLowerCase();
  if (staticById.has(lower)) return true;
  if (/(?:audio|tts|asr|vision|gui|image|video|realtime)/i.test(lower)) return false;
  return /^step-(?:[3-9]\d*(?:\.\d+)?|router)(?:-|$)/i.test(lower);
}

/**
 * 拉取 StepCode 模型目录并与静态兜底表合并（§3.6）。
 *
 * @param {object} p
 * @param {string} p.token 模型 API Key
 * @param {object} [p.account] 账号记录（取 provider；两变体目录共用）
 * @param {string} [p.providerId] 显式渠道 id（优先于 account.provider）
 * @param {Function} [p.fetchFn] 生产 = directFetch（自动吃中继作用域）
 * @param {AbortSignal} [p.signal]
 * @returns {Promise<Array<object>>} 目录条目数组（服务层负责整表替换）
 */
export async function stepcodeModels({ token, account = null, providerId = null, fetchFn = directFetch, signal } = {}) {
  const provider = providerId || account?.provider || "stepcode-cn";
  const site = providerSite(provider);
  let response;
  try {
    response = await fetchFn(`${site.apiBase}/v1/models`, {
      method: "GET",
      headers: stepcodeModelListHeaders({ token }),
      ...(signal ? { signal } : {}),
    });
  } catch (cause) {
    throw new Error(
      `StepCode 模型目录请求无法完成（${hostOf(site.apiBase)}）：${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  if (!response.ok) {
    throw new Error(`StepCode 模型目录请求失败（HTTP ${response.status}）`);
  }
  const payload = await response.json().catch(() => undefined);
  const usable = parseStepcodeModelEntries(payload);
  const seen = new Set();
  const unique = [];
  for (const entry of usable) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    unique.push(entry);
  }
  const staticById = new Map(stepcodeStaticModels.map((model) => [String(model.id).toLowerCase(), model]));
  // 无付费订阅的账号调 /step_plan/v1/models 只回 step-3.5-flash*，实际免费活动额度
  // 可用 step-5 / step-5-preview / step-3.7-flash / step-router-v1；从域名根 /v1/models
  // 尽力补齐 StepCode 对话模型（失败或非 2xx 静默忽略，不影响主列表）。
  try {
    const rootRes = await fetchFn(`${stepcodeDetailBaseUrl(site.apiBase)}/models`, {
      method: "GET",
      headers: stepcodeModelListHeaders({ token }),
      ...(signal ? { signal } : {}),
    });
    if (rootRes.ok) {
      const rootPayload = await rootRes.json().catch(() => undefined);
      for (const entry of parseStepcodeModelEntries(rootPayload)) {
        if (seen.has(entry.id)) continue;
        if (!isStepcodeRootSupplementModel(entry.id, staticById)) continue;
        seen.add(entry.id);
        unique.push(entry);
      }
    }
  } catch {
    // 域名根补充失败不影响主目录结果
  }
  // 列表没给档位的思考模型 → 详情端点（并发 ≤4）；404/失败 → 不给档位。
  const needsDetail = unique.filter((entry) => {
    const reasoning = entry.enableReason ?? (entry.efforts?.length ? true : undefined);
    return reasoning === true && !entry.efforts;
  });
  const details = await mapWithLimit(needsDetail, 4, async (entry) => {
    const efforts = await fetchStepcodeModelEfforts({
      apiBase: site.apiBase, modelId: entry.id, token, fetchFn, signal,
    });
    return { id: entry.id, efforts };
  });
  const effortsById = new Map(details.map((detail) => [detail.id, detail.efforts]));
  if (unique.length === 0) {
    // 空目录就明确失败：服务层会把「刷新结果为空」当错误，不静默回落静态表
    //（否则用户以为刷新成功、其实线上一条可用的都没有）。
    throw new Error(`StepCode 模型目录为空（${hostOf(site.apiBase)} 未返回可用模型）`);
  }
  // 与静态表合并：线上有的以线上为准，线上缺的元数据用静态同名条目补；
  // 线上没有但静态表有的 id 不凭空加（整表替换语义）。
  return unique.map((entry) => {
    const fallback = staticById.get(entry.id.toLowerCase());
    // 线上明确表态（enable_reason=false）优先；只有「没说」才由档位/静态表推出思考能力。
    const reasoning = entry.enableReason !== undefined
      ? entry.enableReason
      : Boolean(entry.efforts?.length || fallback?.reasoningEfforts?.length);
    const efforts = entry.efforts
      || effortsById.get(entry.id)
      || (reasoning ? fallback?.reasoningEfforts : undefined);
    const contextWindow = entry.contextWindow ?? fallback?.contextWindow ?? STEPCODE_DEFAULT_CONTEXT_WINDOW;
    const maxOutputTokens = entry.maxOutputTokens ?? fallback?.maxOutputTokens ?? contextWindow;
    const supportsImages = entry.vision ?? (fallback?.supportsImages === true);
    return {
      id: entry.id,
      // 官方 stepModelConfig 的展示名 = id。
      name: entry.id,
      contextWindow,
      maxOutputTokens,
      ...(supportsImages ? { supportsImages: true } : {}),
      ...(reasoning ? { supportsReasoning: true } : {}),
      ...(efforts?.length ? { reasoningEfforts: efforts.map((level) => String(level).trim().toLowerCase()).filter(Boolean) } : {}),
    };
  });
}

/* ════════════════════════════════════════════════════════════════════════
 * 批 C：额度展示与额度活动（「鸡蛋」= Credit Campaign）
 *
 * 协议事实逐字取自取证报告 §3.4、§6、§7.2–7.5 与 WEB-REF §2.4 / §3.4：
 *   · Dashboard Connect RPC：POST {authBase}/api/step.openapi.devcenter.Dashboard/<M>
 *     十二秒超时、redirect:"error"、credentials:"omit"、十个固定头。
 *   · 套餐用量：GET {apiBase}/v1/usage（Bearer 模型 key，不依赖账号会话）。
 *   · 活动：GetCreditCampaigns / ClaimCreditCampaign / ListMyCreditGrants。
 * 所有出网函数都接收 fetchFn；定时器 / 时钟一律注入（模块内不引用全局计时器）。
 * ════════════════════════════════════════════════════════════════════════ */

/** Dashboard RPC 的固定路径前缀（REPORT §3.4）。 */
const STEPCODE_DASHBOARD_PATH = "/api/step.openapi.devcenter.Dashboard";

/** Dashboard 单请求超时：客户端实测 12s（REPORT §3.4）。 */
const STEPCODE_DASHBOARD_TIMEOUT_MS = 12_000;

/** 会话刷新提前量：距 access 过期 ≤ 300 秒就该刷新（任务书 §2.4 / 3.1）。 */
const STEPCODE_SESSION_REFRESH_LEAD_MS = 300_000;

/** 领取循环默认上限（任务书 §3.3）。 */
const STEPCODE_CLAIM_MAX_ATTEMPTS = 12;
/** 查询上限（GetCreditCampaigns + ListMyCreditGrants 合计；任务书 §3.5 的 6 次/小时）。 */
const STEPCODE_CLAIM_MAX_QUERIES = 6;
const STEPCODE_CLAIM_BUDGET_MS = 90_000;
const STEPCODE_CLAIM_RETRY_AFTER_SEC_DEFAULT = 5;
const STEPCODE_CLAIM_RETRY_AFTER_SEC_MIN = 1;
const STEPCODE_CLAIM_RETRY_AFTER_SEC_MAX = 30;

/** Campaign 状态枚举（REPORT §7.2）。 */
const STEPCODE_CAMPAIGN_STATE = Object.freeze({
  CLAIMABLE: 1,
  SOLD_OUT_WAIT: 2,
  CLAIMED: 3,
  NOT_VERIFIED: 4,
  NOT_ELIGIBLE: 5,
  ENDED: 6,
  CLOSED: 7,
});

/** 取一个字段的 snake_case / lowerCamelCase 两种写法（第三方实现读法不一致）。 */
function readCompatField(record, snakeKey, camelKey) {
  if (!isPlainObject(record)) return undefined;
  return record[snakeKey] !== undefined ? record[snakeKey] : record[camelKey];
}

/** 字符串字段（两种命名）。 */
function readCompatString(record, snakeKey, camelKey) {
  const value = readCompatField(record, snakeKey, camelKey);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * 数字字段：protobuf int64 以字符串表示（"200000000"），也可能是 number。
 * 非法 / 缺失 → undefined。
 */
function readCompatNumber(record, snakeKey, camelKey) {
  const value = readCompatField(record, snakeKey, camelKey);
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** 布尔字段（两种命名；接口偶发给 0/1 也认）。 */
function readCompatBool(record, snakeKey, camelKey) {
  const value = readCompatField(record, snakeKey, camelKey);
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1 ? true : value === 0 ? false : undefined;
  return undefined;
}

/**
 * unix 时间归一成毫秒。上游 int64 是秒（"1796136696"）；已经是毫秒量级则原样。
 * 0 / 缺失 / 非法 → null（0 在 snapshots 里表示「无」）。
 */
function unixTimeToMs(value) {
  let n;
  if (typeof value === "number") n = value;
  else if (typeof value === "string" && value.trim()) n = Number(value.trim());
  else return null;
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 100_000_000_000 ? n * 1000 : n;
}

/** 错误工厂：Dashboard 失败带 code / status，调用方可按语义分流。 */
function stepcodeDashboardError(message, { code, status, cause } = {}) {
  const err = new Error(message, cause === undefined ? undefined : { cause });
  err.name = "StepcodeDashboardError";
  if (code) err.code = code;
  if (status !== undefined) err.status = status;
  return err;
}

/**
 * 调一次 Dashboard Connect RPC（账号会话鉴权；REPORT §3.4 的头逐字）。
 *
 * @param {object} p
 * @param {"stepcode-cn"|"stepcode-intl"} p.providerId
 * @param {{accessToken:string, refreshToken:string, deviceId:string, appId?:string}} p.session
 * @param {string} p.installId  meta.installId（x-step-device-id）
 * @param {string} p.method     Dashboard 方法名（GetCreditCampaigns / ClaimCreditCampaign / …）
 * @param {object} [p.body]     请求体（桌面端对活动接口一律发 {}）
 * @param {Function} p.fetchFn
 * @returns {Promise<object>} 解析后的 JSON（status / desc 原样带回，不在这里判 status≠1）
 */
export async function stepcodeDashboard({ providerId, session, installId, method, body = {}, fetchFn }) {
  const site = providerSite(providerId);
  const name = String(method || "").trim();
  if (!name) throw stepcodeDashboardError("StepCode Dashboard 方法名不能为空");
  const accessToken = String(session?.accessToken || "").trim();
  const refreshToken = String(session?.refreshToken || "").trim();
  const deviceId = String(session?.deviceId || "").trim();
  const appId = String(session?.appId || "").trim() || site.appId;
  const device = String(installId || "").trim();
  if (!accessToken || !refreshToken) {
    throw stepcodeDashboardError("StepCode 账号会话材料不完整，需要重新登录", {
      code: "session_required",
    });
  }
  // Oasis-Token 是 access 与 refresh 两段 JWT 用 "..." 拼起来的 cookie 值（REPORT §3.4）。
  const oasisToken = `${accessToken}...${refreshToken}`;
  const url = `${site.authBase}${STEPCODE_DASHBOARD_PATH}/${name}`;

  let response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(STEPCODE_DASHBOARD_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "connect-protocol-version": "1",
        "Oasis-Token": oasisToken,
        cookie: `Oasis-Token=${oasisToken}`,
        "Oasis-appID": appId,
        "Oasis-Platform": "web",
        "Oasis-Webid": deviceId,
        "x-step-client": STEPCODE_DESKTOP.client,
        "x-step-client-version": STEPCODE_DESKTOP.version,
        "x-step-device-id": device,
      },
      body: JSON.stringify(isPlainObject(body) ? body : {}),
    });
  } catch (cause) {
    throw stepcodeDashboardError(
      `StepCode Dashboard ${name} 请求无法完成（${hostOf(url)}）：${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }

  if (response.status === 401 || response.status === 403) {
    throw stepcodeDashboardError(`StepCode Dashboard ${name} 账号会话被拒绝（HTTP ${response.status}）`, {
      code: "session_unauthorized",
      status: response.status,
    });
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw stepcodeDashboardError(
      `StepCode Dashboard ${name} 请求失败（HTTP ${response.status}${detail ? `：${String(detail).slice(0, 200)}` : ""}）`,
      { status: response.status },
    );
  }
  let parsed;
  try {
    parsed = await response.json();
  } catch (cause) {
    throw stepcodeDashboardError(`StepCode Dashboard ${name} 响应不是合法 JSON（HTTP ${response.status}）`, {
      status: response.status,
      cause,
    });
  }
  if (!isPlainObject(parsed)) {
    throw stepcodeDashboardError(`StepCode Dashboard ${name} 响应不是 JSON 对象（HTTP ${response.status}）`, {
      status: response.status,
    });
  }
  return parsed;
}

/** 活动条目归一（snake / camel 都认；时间秒→毫秒；额度 int64 字符串→Number）。 */
function normalizeStepcodeCampaign(raw) {
  const templatesRaw = readCompatField(raw, "page_templates", "pageTemplates");
  const pageTemplates = (Array.isArray(templatesRaw) ? templatesRaw : [])
    .filter((t) => isPlainObject(t))
    .map((t) => ({
      pageType: readCompatNumber(t, "page_type", "pageType"),
      pageTemplateId: readCompatString(t, "page_template_id", "pageTemplateId"),
    }));
  return {
    seriesCode: readCompatString(raw, "series_code", "seriesCode"),
    name: readCompatString(raw, "name", "name"),
    activityType: readCompatNumber(raw, "activity_type", "activityType"),
    state: readCompatNumber(raw, "state", "state"),
    waitReason: readCompatNumber(raw, "wait_reason", "waitReason"),
    nextSlotAt: unixTimeToMs(readCompatField(raw, "next_slot_at", "nextSlotAt")),
    rewardCredit: readCompatNumber(raw, "reward_credit", "rewardCredit"),
    usageRuleDesc: readCompatString(raw, "usage_rule_desc", "usageRuleDesc"),
    verifyUrl: readCompatString(raw, "verify_url", "verifyUrl"),
    ineligibleReason: readCompatNumber(raw, "ineligible_reason", "ineligibleReason"),
    pageTemplates,
  };
}

/**
 * 查额度活动列表（GetCreditCampaigns，body {}）。
 *
 * StepCode 解析器读 `activities[]`，公开 bundle 是 `campaigns[]` —— 两种键都认。
 *
 * @returns {Promise<{status:number|undefined, desc:string|undefined, hasAvailable:boolean,
 *   campaigns:Array<object>, serverTime:number|null}>}
 */
export async function stepcodeCreditCampaigns({ providerId, session, installId, fetchFn }) {
  const payload = await stepcodeDashboard({
    providerId,
    session,
    installId,
    method: "GetCreditCampaigns",
    body: {},
    fetchFn,
  });
  const listRaw = readCompatField(payload, "activities", "activities");
  const list = Array.isArray(listRaw)
    ? listRaw
    : Array.isArray(payload?.campaigns)
      ? payload.campaigns
      : [];
  const hasAvailable = readCompatBool(payload, "has_available_activity", "hasAvailableActivity");
  return {
    status: readCompatNumber(payload, "status", "status"),
    desc: readCompatString(payload, "desc", "desc"),
    hasAvailable: hasAvailable === true,
    campaigns: list.filter((item) => isPlainObject(item)).map(normalizeStepcodeCampaign),
    serverTime: unixTimeToMs(readCompatField(payload, "server_time", "serverTime")),
    // P1-3：查询端限频（status 5）的等待时长（REPORT §7.2 / 任务书 §3.3-2）
    retryAfterSec: readCompatNumber(payload, "retry_after", "retryAfter"),
  };
}

/** CreditGrant 归一（ClaimCreditCampaign 的 grant 与 ListMyCreditGrants 的 grants 同形状）。 */
function normalizeStepcodeGrant(raw) {
  return {
    seriesCode: readCompatString(raw, "series_code", "seriesCode"),
    name: readCompatString(raw, "name", "name"),
    status: readCompatNumber(raw, "status", "status"),
    total: readCompatNumber(raw, "credit_total", "creditTotal"),
    used: readCompatNumber(raw, "credit_used", "creditUsed"),
    residual: readCompatNumber(raw, "credit_residual", "creditResidual"),
    expireAt: unixTimeToMs(readCompatField(raw, "expire_at", "expireAt")),
    usableNow: readCompatBool(raw, "usable_now", "usableNow"),
    nextUsableAt: unixTimeToMs(readCompatField(raw, "next_usable_at", "nextUsableAt")),
    usageRuleDesc: readCompatString(raw, "usage_rule_desc", "usageRuleDesc"),
  };
}

/**
 * 领一次额度活动（ClaimCreditCampaign，桌面端发 {}，不带 request_id —— REPORT §7.2）。
 *
 * 返回的 `campaign` / `grant` 可能缺（限频或错误时上游只回 status/desc），
 * 调用方按 status / campaign.state 的语义分流。
 */
export async function claimStepcodeCreditCampaign({ providerId, session, installId, fetchFn }) {
  const payload = await stepcodeDashboard({
    providerId,
    session,
    installId,
    method: "ClaimCreditCampaign",
    body: {},
    fetchFn,
  });
  const campaignRaw = readCompatField(payload, "activity", "activity") ?? readCompatField(payload, "campaign", "campaign");
  const grantRaw = readCompatField(payload, "grant", "grant");
  return {
    status: readCompatNumber(payload, "status", "status"),
    desc: readCompatString(payload, "desc", "desc"),
    campaign: isPlainObject(campaignRaw) ? normalizeStepcodeCampaign(campaignRaw) : null,
    grant: isPlainObject(grantRaw) ? normalizeStepcodeGrant(grantRaw) : null,
    retryAfterSec: readCompatNumber(payload, "retry_after", "retryAfter"),
  };
}

/** /usage 单请求超时：与 Dashboard 同量级（网关外层还有 withTimeout 8s，故此值只作兜底）。 */
const STEPCODE_USAGE_TIMEOUT_MS = 12_000;
/** /usage 遇到 429 时的重试上限（官方 decodePlanUsage 口径：按 Retry-After 再试一次）。 */
const STEPCODE_USAGE_RETRY_LIMIT = 1;
const STEPCODE_USAGE_RETRY_AFTER_CAP_MS = 30_000;

/** percent 字段容忍数字字符串（上游偶发 "38.5625"）。 */
function readNumberLike(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Retry-After 头 → 毫秒（数字秒或 HTTP-date；缺失/非法按缺省 5 秒，封顶 30 秒）。 */
function retryAfterHeaderMs(response) {
  const raw = response?.headers?.get?.("retry-after");
  const text = String(raw || "").trim();
  if (!text) return STEPCODE_CLAIM_RETRY_AFTER_SEC_DEFAULT * 1000;
  const sec = Number(text);
  if (Number.isFinite(sec) && sec > 0) {
    return Math.min(STEPCODE_USAGE_RETRY_AFTER_CAP_MS, Math.max(1_000, Math.round(sec * 1000)));
  }
  const at = Date.parse(text);
  if (Number.isFinite(at)) {
    return Math.min(STEPCODE_USAGE_RETRY_AFTER_CAP_MS, Math.max(1_000, at - Date.now()));
  }
  return STEPCODE_CLAIM_RETRY_AFTER_SEC_DEFAULT * 1000;
}

/**
 * 套餐用量（GET {apiBase}/v1/usage；Bearer 模型 key，不依赖账号会话 —— REPORT §2.4/§6）。
 *
 * 字段约束逐字对齐官方 CLI `packages/coding-agent/src/step/usage/account.ts`
 * decodePlanUsage：plan.state ∈ {known, unavailable}、plan.family ∈ {coding, token, none}、
 * quota.windows[].id ∈ {five_hour, weekly}、credit_buckets[].type ∈ {subscription, topup}。
 * 未知 type 的桶**丢弃**（任务书 §3.1）。时间统一毫秒、数字字符串转 Number。
 *
 * @param {object} p
 * @param {string} p.providerId
 * @param {string} p.token 模型 API Key
 * @param {Function} p.fetchFn
 * @returns {Promise<{planState, family, planName, subscriptionExpiresAt, allowed, reason,
 *   windows:Array<{id,usedPercent,resetsAt}>, buckets:Array<{type,total,remaining,usedPercent,resetsAt,expiresAt}>}>}
 */
export async function stepcodePlanUsage({ providerId, token, fetchFn, sleep }) {
  const site = providerSite(providerId);
  const key = String(token || "").trim();
  if (!key) throw new Error("StepCode 额度查询缺少模型 API Key");
  // 429 是官方口径里的限频：按 Retry-After 再试一次（只一次，不计入会话/额度预算）。
  // 其它状态码原样上抛（401/403 由 stepcodeQuota 转成「凭证被拒绝」、404 走降级）。
  const usageFetch = async () => fetchFn(`${site.apiBase}/v1/usage`, {
    method: "GET",
    headers: { accept: "application/json", authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(STEPCODE_USAGE_TIMEOUT_MS),
  });
  const usageWait = typeof sleep === "function"
    ? sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  let response;
  try {
    response = await usageFetch();
    let retries = 0;
    while (response.status === 429 && retries < STEPCODE_USAGE_RETRY_LIMIT) {
      retries += 1;
      await usageWait(retryAfterHeaderMs(response));
      response = await usageFetch();
    }
  } catch (cause) {
    throw new Error(
      `StepCode 套餐用量请求无法完成（${hostOf(site.apiBase)}）：${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  if (!response.ok) {
    const err = new Error(`StepCode 套餐用量请求失败（HTTP ${response.status}）`);
    err.status = response.status;
    throw err;
  }
  let payload;
  try {
    payload = await response.json();
  } catch (cause) {
    throw new Error(`StepCode 套餐用量响应不是合法 JSON（HTTP ${response.status}）`, { cause });
  }
  if (!isPlainObject(payload)) {
    throw new Error(`StepCode 套餐用量响应不是 JSON 对象（HTTP ${response.status}）`);
  }
  const plan = isPlainObject(payload.plan) ? payload.plan : {};
  const quota = isPlainObject(payload.quota) ? payload.quota : {};
  const windows = (Array.isArray(quota.windows) ? quota.windows : [])
    .filter((w) => isPlainObject(w))
    .map((w) => ({
      id: typeof w.id === "string" ? w.id : undefined,
      usedPercent: readNumberLike(w.used_percent),
      resetsAt: unixTimeToMs(w.resets_at_ms),
    }))
    .filter((w) => w.id === "five_hour" || w.id === "weekly");
  const buckets = (Array.isArray(quota.credit_buckets) ? quota.credit_buckets : [])
    .filter((b) => isPlainObject(b))
    .map((b) => ({
      type: typeof b.type === "string" ? b.type : "",
      total: readCompatNumber(b, "total", "total"),
      remaining: readCompatNumber(b, "remaining", "remaining"),
      usedPercent: readNumberLike(b.used_percent),
      resetsAt: unixTimeToMs(b.resets_at_ms),
      expiresAt: unixTimeToMs(b.expires_at_ms),
    }))
    // 其它 type 视为不支持：丢弃（任务书 §2.2 / §3.1）
    .filter((b) => b.type === "subscription" || b.type === "topup");
  const subscription = isPlainObject(plan.subscription) ? plan.subscription : null;
  return {
    planState: typeof plan.state === "string" ? plan.state : undefined,
    family: typeof plan.family === "string" ? plan.family : undefined,
    planName: typeof plan.name === "string" && plan.name ? plan.name : null,
    subscriptionExpiresAt: subscription ? unixTimeToMs(subscription.expires_at_ms) : null,
    allowed: typeof quota.allowed === "boolean" ? quota.allowed : undefined,
    reason: typeof quota.reason === "string" && quota.reason ? quota.reason : null,
    windows,
    buckets,
  };
}

/**
 * 活动额度发放明细（ListMyCreditGrants；账号会话鉴权）。
 *
 * @returns {Promise<{status, desc, total:{total,used,residual}, grants:Array<object>, serverTime}>}
 */
export async function stepcodeCreditGrants({ providerId, session, installId, fetchFn }) {
  const payload = await stepcodeDashboard({
    providerId, session, installId, method: "ListMyCreditGrants", body: {}, fetchFn,
  });
  const totalRaw = isPlainObject(payload.total) ? payload.total : {};
  return {
    status: readCompatNumber(payload, "status", "status"),
    desc: readCompatString(payload, "desc", "desc"),
    total: {
      total: readCompatNumber(totalRaw, "credit_total", "creditTotal"),
      used: readCompatNumber(totalRaw, "credit_used", "creditUsed"),
      residual: readCompatNumber(totalRaw, "credit_residual", "creditResidual"),
    },
    grants: (Array.isArray(payload.grants) ? payload.grants : [])
      .filter((g) => isPlainObject(g))
      .map(normalizeStepcodeGrant),
    serverTime: unixTimeToMs(readCompatField(payload, "server_time", "serverTime")),
  };
}

/** 会话是否已标死（meta.oasis.dead 或 oasisMissing）。 */
function stepcodeSessionDead(account) {
  const oasis = account?.meta?.oasis;
  if (!isPlainObject(oasis)) return true;
  if (oasis.dead === true) return true;
  if (!oasis.accessToken || !oasis.refreshToken || !oasis.deviceId) return true;
  return false;
}

/** 会话快照 → refreshStepcodeSession 的入参形状。 */
function stepcodeSessionShape(oasis) {
  return {
    accessToken: String(oasis.accessToken || ""),
    refreshToken: String(oasis.refreshToken || ""),
    deviceId: String(oasis.deviceId || ""),
    appId: String(oasis.appId || ""),
    accessExpiresAt: Number(oasis.accessExpiresAt) || null,
    refreshExpiresAt: Number(oasis.refreshExpiresAt) || null,
    dead: Boolean(oasis.dead),
  };
}

/**
 * 按账号合并 in-flight 的会话刷新（同一账号并发调用只发一次 Paspport 请求）。
 *
 * 为什么不用 accounts/refresh.js 的 inFlight 表：那张表按 refreshToken 去重，
 * 而 StepCode 的 oauth.refreshToken 是全局常量占位串 —— 两个不同账号会共享
 * 同一次刷新（批 A 已实测的事故形态）。这里按 accountId 建键，且只覆盖
 * 「按需刷新」这条路径；维护任务（如果有）走 accounts/refresh.js 自己的键。
 */
const stepcodeSessionInFlight = new Map();

function stepcodeSessionKey(providerId, account) {
  const id = String(account?.id || "").trim();
  return id ? `${providerId}:acc:${id}` : "";
}

/** 仅供测试：清空 in-flight 表（避免跨用例串扰）。 */
export function __resetStepcodeSessionInFlightForTest() {
  if (process.env.NODE_ENV !== "test") throw new Error("__resetStepcodeSessionInFlightForTest 仅在 NODE_ENV=test 下可用");
  stepcodeSessionInFlight.clear();
}

/**
 * 额度 / 领取两条路径唯一的会话入口（任务书 §3.1 / §11）。
 *
 * 语义：
 *   · meta.oasis 缺失 / dead → 抛 code: "session_required"（只能重新登录）
 *   · 距 access 过期 ≤ 300 秒（或到期未知）→ 刷新；成功后先 persist(next) 再返回
 *   · unredeemable → persist({...session, dead: true}) 再抛 session_required
 *   · transient：
 *       - 旧会话尚未真正过期 → 返回旧会话（降级）
 *       - 已过期 → 抛 session_required
 *   · 同一账号并发调用只发一次刷新（模块内按 accountId 做 in-flight 合并）
 *
 * @param {object} p
 * @param {string} p.providerId
 * @param {object} p.account  账号记录（读 meta.oasis）
 * @param {Function} p.fetchFn
 * @param {Function} [p.now]
 * @param {(session:object) => Promise<void>} [p.persist]  锁内合并 meta 的回调
 * @returns {Promise<{accessToken, refreshToken, deviceId, appId, accessExpiresAt, refreshExpiresAt, dead}>}
 */
export async function ensureStepcodeSession({ providerId, account, fetchFn, now = Date.now(), persist }) {
  const site = providerSite(providerId);
  const oasisRaw = account?.meta?.oasis;
  if (!isPlainObject(oasisRaw) || oasisRaw.dead === true) {
    throw stepcodeDashboardError("StepCode 账号会话缺失或已失效，需要重新登录", { code: "session_required" });
  }
  if (!oasisRaw.accessToken || !oasisRaw.refreshToken || !oasisRaw.deviceId) {
    throw stepcodeDashboardError("StepCode 账号会话材料不完整，需要重新登录", { code: "session_required" });
  }
  const session = stepcodeSessionShape(oasisRaw);
  const expiresAt = Number(session.accessExpiresAt);
  // 到期未知 / 非有限数 → 视为临期（任务书：距过期 ≤300s 或到期未知就该刷新）
  const dueByExpiry = !Number.isFinite(expiresAt) || expiresAt - now <= STEPCODE_SESSION_REFRESH_LEAD_MS;
  if (!dueByExpiry) return session;

  const key = stepcodeSessionKey(providerId, account);
  if (key && stepcodeSessionInFlight.has(key)) {
    const shared = await stepcodeSessionInFlight.get(key);
    // 共享结果：其余并发调用方直接复用同一份会话（persist 已由发起方完成）
    return shared;
  }
  const refreshOnce = async () => {
    let next;
    try {
      next = await refreshStepcodeSession({
        providerId,
        session: {
          accessToken: session.accessToken,
          refreshToken: session.refreshToken,
          deviceId: session.deviceId,
          appId: session.appId || site.appId,
        },
        fetchFn,
        now: Number.isFinite(expiresAt) ? now : Date.now(),
      });
    } catch (err) {
      if (err?.failure === "unredeemable") {
        const dead = { ...session, accessExpiresAt: null, dead: true };
        if (typeof persist === "function") await persist(dead);
        throw stepcodeDashboardError("StepCode 账号会话已失效，需要重新登录", {
          code: "session_required",
          cause: err,
        });
      }
      // transient（或任何非 unredeemable 的失败，与 accounts/refresh.js 同口径）：
      // 旧会话尚未真正过期就降级用它，否则只能要求重新登录。
      const stillValid = Number.isFinite(expiresAt) && expiresAt > now;
      if (stillValid) return session;
      throw stepcodeDashboardError("StepCode 账号会话已过期且刷新失败，需要重新登录", {
        code: "session_required",
        cause: err,
      });
    }
    const merged = {
      ...session,
      ...next,
      dead: false,
    };
    if (typeof persist === "function") await persist(merged);
    return merged;
  };

  if (!key) return refreshOnce();
  const promise = refreshOnce().finally(() => stepcodeSessionInFlight.delete(key));
  stepcodeSessionInFlight.set(key, promise);
  return promise;
}

/** 领取循环里单次等待的兜底上限（防止上游给超长 retry_after 把预算吃光）。 */
const STEPCODE_CLAIM_WAIT_CAP_MS = 30_000;

/** 缺省的「稍后再查」间隔（预算用尽后写入 details.nextSlotAt）。 */
const STEPCODE_CLAIM_RECHECK_MS_DEFAULT = 10 * 60_000;

/** 把上游 retry_after（秒）夹到 1–30 秒；缺失 → 缺省 5 秒。 */
function clampStepcodeRetryAfterSec(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return STEPCODE_CLAIM_RETRY_AFTER_SEC_DEFAULT;
  return Math.min(STEPCODE_CLAIM_RETRY_AFTER_SEC_MAX, Math.max(STEPCODE_CLAIM_RETRY_AFTER_SEC_MIN, Math.round(n)));
}

/** 活动条目的候选判定：activity_type === 1；字段缺失则全部纳入（任务书 §3.3-2）。 */
function isStepcodeEggCandidate(campaign) {
  return campaign.activityType === undefined || campaign.activityType === 1;
}

/** 从候选里挑一个：优先 state === 1（CLAIMABLE），否则第一个。 */
function pickStepcodeEggCandidate(campaigns) {
  const list = (Array.isArray(campaigns) ? campaigns : []).filter(isStepcodeEggCandidate);
  if (list.length === 0) return null;
  return list.find((c) => c.state === STEPCODE_CAMPAIGN_STATE.CLAIMABLE) || list[0];
}

/** 本批状态 → 结果文案（REPORT §7.3 的口径）。 */
function stepcodeEggWaitMessage(campaign) {
  return campaign?.waitReason === 2 ? "本批尚未开抢" : "本批额度已领完";
}

/** claim 响应里的 campaign 状态 → 结果（与查询端同一套枚举映射）。 */
function stepcodeEggClaimCampaignOutcome(campaign) {
  if (!campaign) return null;
  if (campaign.state === STEPCODE_CAMPAIGN_STATE.SOLD_OUT_WAIT) {
    return {
      status: "wait",
      message: stepcodeEggWaitMessage(campaign),
      details: { seriesCode: campaign.seriesCode, state: campaign.state, nextSlotAt: campaign.nextSlotAt ?? null },
    };
  }
  if (campaign.state === STEPCODE_CAMPAIGN_STATE.CLAIMED) {
    return { status: "already", message: "本场活动额度已领取", details: { seriesCode: campaign.seriesCode, state: campaign.state } };
  }
  if (campaign.state === STEPCODE_CAMPAIGN_STATE.NOT_VERIFIED) {
    return {
      status: "inactive",
      message: "需完成实名认证后才能领取",
      details: { seriesCode: campaign.seriesCode, state: campaign.state, verifyUrl: campaign.verifyUrl ?? null },
    };
  }
  if (campaign.state === STEPCODE_CAMPAIGN_STATE.NOT_ELIGIBLE) {
    return {
      status: "inactive",
      message: "当前客户端或设备数不符合活动规则",
      details: { seriesCode: campaign.seriesCode, state: campaign.state },
    };
  }
  if (campaign.state === STEPCODE_CAMPAIGN_STATE.ENDED || campaign.state === STEPCODE_CAMPAIGN_STATE.CLOSED) {
    return { status: "inactive", message: "活动已结束", details: { seriesCode: campaign.seriesCode, state: campaign.state } };
  }
  return null;
}

/**
 * 「尽力」读一次活动额度合计。失败返回 null（绝不影响领取结果 —— 任务书 §3.3-4）。
 */
async function fetchStepcodeEggGrantsSummary(providerId, session, installId, fetchFn) {
  try {
    const grants = await stepcodeCreditGrants({ providerId, session, installId, fetchFn });
    if (!grants || typeof grants !== "object") return null;
    const total = grants.total || {};
    return {
      total: total.total ?? null,
      used: total.used ?? null,
      residual: total.residual ?? null,
      count: Array.isArray(grants.grants) ? grants.grants.length : 0,
    };
  } catch {
    return null;
  }
}

/**
 * 额度活动（「鸡蛋」）领取流程（任务书 §3.3）。
 *
 * 返回 `{ status, message, points?, details? }`，status ∈ claimed / already / inactive / wait / failed
 * （与 claimLobsteraiCheckin 同款，另加 wait =「本场没抢到、等下一场」）。
 *
 * 有界：`limits.maxAttempts`（默认 12）、`limits.maxQueries`（默认 6）、`limits.budgetMs`
 * （默认 90 秒）；限频（status 5）按 retry_after 等待后重试，缺省 5 秒、夹到 1–30 秒。
 * `mode`：`check` = 只查状态（CLAIMABLE 也领，但只领一次 —— 供盯守的例行检查用）；
 * `claim` = 抢领循环（限频按 retry_after 重试，受 maxAttempts / budgetMs 约束）。
 * 时钟与等待全部注入（now / sleep），模块内不引用全局计时器。
 *
 * @param {object} p
 * @param {string} p.providerId
 * @param {object} p.account
 * @param {string} p.token 模型 API Key（额度查询用；活动走会话）
 * @param {Function} p.fetchFn
 * @param {Function} [p.now]
 * @param {(ms:number)=>Promise<void>} [p.sleep]
 * @param {(patch:object)=>Promise<void>} [p.persist]  锁内合并 meta 的回调（oasis / stepcodeCampaign）
 * @param {"claim"|"check"} [p.mode]
 * @param {object} [p.limits] { maxAttempts, maxQueries, budgetMs, recheckMs }
 */
export async function claimStepcodeEggs({
  providerId,
  account,
  token,
  fetchFn,
  now = Date.now,
  sleep,
  persist,
  mode = "check",
  limits = {},
}) {
  const clock = typeof now === "function" ? now : () => now;
  const wait = typeof sleep === "function"
    ? sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  const maxAttempts = Math.max(1, Number(limits.maxAttempts) || STEPCODE_CLAIM_MAX_ATTEMPTS);
  const maxQueries = Math.max(1, Number(limits.maxQueries) || STEPCODE_CLAIM_MAX_QUERIES);
  const budgetMs = Math.max(1_000, Number(limits.budgetMs) || STEPCODE_CLAIM_BUDGET_MS);
  const recheckMs = Math.max(60_000, Number(limits.recheckMs) || STEPCODE_CLAIM_RECHECK_MS_DEFAULT);
  // check 模式：例行检查只允许 **1 次**领取尝试、**1 次**查询（限频重试也计入查询额度）。
  const attemptLimit = mode === "claim" ? maxAttempts : 1;
  const queryLimit = mode === "claim" ? maxQueries : 1;
  const startedAt = clock();
  const installId = account?.meta?.installId || "";
  const provider = providerId || account?.provider;

  // ── 真实上游请求计数（P0-1）────────────────────────────────────
  // 在发出请求**之前**计数：风控上限的语义是「实际出网次数」，失败/异常的
  // 请求同样是打过上游的一次。所有返回路径经 finish() 回填 attempts / queries。
  const requests = { campaigns: 0, claims: 0, grants: 0 };
  const countingFetch = (url, init) => {
    const target = String(url || "");
    if (target.includes("/GetCreditCampaigns")) requests.campaigns += 1;
    else if (target.includes("/ClaimCreditCampaign")) requests.claims += 1;
    else if (target.includes("/ListMyCreditGrants")) requests.grants += 1;
    return fetchFn(url, init);
  };
  const queriesUsed = () => requests.campaigns + requests.grants;
  const canQuery = () => queriesUsed() < queryLimit;
  /** 每条返回路径都必须带真实请求数（不靠循环变量推算）。 */
  const finish = (result) => ({
    ...result,
    details: { ...(result?.details || {}), attempts: requests.claims, queries: queriesUsed() },
  });

  /** 把状态写回 meta.stepcodeCampaign（锁内合并由调用方提供）。 */
  const writeCampaignMeta = async ({ state, seriesCode, nextSlotAt, lastMessage }) => {
    if (typeof persist !== "function") return;
    try {
      await persist({
        stepcodeCampaign: {
          state: state ?? null,
          seriesCode: seriesCode ?? null,
          nextSlotAt: nextSlotAt ?? null,
          lastCheckedAt: clock(),
          lastMessage: lastMessage ?? "",
        },
      });
    } catch {
      // 落盘失败不影响领取结果（旁路写不阻断主流程）
    }
  };

  // ── 1. 会话 ────────────────────────────────────────────────────
  let session;
  try {
    session = await ensureStepcodeSession({
      providerId: provider,
      account,
      fetchFn: countingFetch,
      now: clock(),
      persist: typeof persist === "function"
        ? async (next) => {
          try {
            await persist({
              oasis: {
                accessToken: next.accessToken,
                refreshToken: next.refreshToken,
                deviceId: next.deviceId,
                appId: next.appId,
                accessExpiresAt: next.accessExpiresAt,
                refreshExpiresAt: next.refreshExpiresAt,
                dead: next.dead === true,
              },
            });
          } catch {
            // 会话落盘失败仍继续用内存里的新会话；下一步打上游若失败会显式上报
          }
        }
        : undefined,
    });
  } catch (err) {
    const message = err?.code === "session_required"
      ? "账号会话缺失或已失效，重新登录后才能领取活动额度"
      : `账号会话查询失败：${err?.message || err}`;
    await writeCampaignMeta({ state: null, lastMessage: message });
    return finish({ status: "inactive", message });
  }

  // ── 2. 查活动列表（限频按 retry_after 重试；每次重试都消耗查询额度） ──
  let campaignsResult = null;
  while (!campaignsResult) {
    if (!canQuery()) {
      const message = "活动列表查询次数达到本次上限，稍后自动重试";
      const nextSlotAt = clock() + recheckMs;
      await writeCampaignMeta({ state: null, nextSlotAt, lastMessage: message });
      return finish({ status: "wait", message, details: { nextSlotAt } });
    }
    let result;
    try {
      result = await stepcodeCreditCampaigns({
        providerId: provider, session, installId, fetchFn: countingFetch,
      });
    } catch (err) {
      if (err?.code === "session_unauthorized") {
        const message = "账号会话已失效，重新登录后才能领取活动额度";
        await writeCampaignMeta({ state: null, lastMessage: message });
        return finish({ status: "inactive", message });
      }
      const message = `活动列表查询失败：${err?.message || err}`;
      const nextSlotAt = clock() + recheckMs;
      await writeCampaignMeta({ state: null, nextSlotAt, lastMessage: message });
      return finish({ status: "failed", message, details: { nextSlotAt } });
    }
    if (result.status === 5) {
      // 查询端限频（P1-3：retry_after 由 stepcodeCreditCampaigns 解析）。
      const retrySec = clampStepcodeRetryAfterSec(result.retryAfterSec);
      if (!canQuery()) {
        const message = "活动列表查询被上游限频，稍后自动重试";
        const nextSlotAt = clock() + retrySec * 1000;
        await writeCampaignMeta({ state: null, nextSlotAt, lastMessage: message });
        return finish({ status: "wait", message, details: { nextSlotAt, retryAfterSec: retrySec } });
      }
      await wait(retrySec * 1000);
      continue;
    }
    campaignsResult = result;
  }

  const candidate = pickStepcodeEggCandidate(campaignsResult.campaigns);
  if (!candidate) {
    const message = "当前没有额度活动";
    await writeCampaignMeta({ state: null, lastMessage: message });
    return finish({ status: "inactive", message });
  }
  const metaBase = { seriesCode: candidate.seriesCode ?? null, state: candidate.state ?? null };

  // 非 CLAIMABLE 的状态直接映射（任务书 §3.3-2 的枚举）
  if (candidate.state !== STEPCODE_CAMPAIGN_STATE.CLAIMABLE) {
    let result;
    if (candidate.state === STEPCODE_CAMPAIGN_STATE.SOLD_OUT_WAIT) {
      result = {
        status: "wait",
        message: stepcodeEggWaitMessage(candidate),
        details: {
          nextSlotAt: candidate.nextSlotAt ?? null,
          serverTime: campaignsResult.serverTime ?? null,
        },
      };
    } else if (candidate.state === STEPCODE_CAMPAIGN_STATE.CLAIMED) {
      // 已领：尽力读一次 grants 合计（失败不影响结果 —— 任务书 §3.3-4）
      const grantSummary = canQuery()
        ? await fetchStepcodeEggGrantsSummary(provider, session, installId, countingFetch)
        : null;
      result = {
        status: "already",
        message: "本场活动额度已领取",
        ...(grantSummary ? { details: { grants: grantSummary } } : {}),
      };
    } else if (candidate.state === STEPCODE_CAMPAIGN_STATE.NOT_VERIFIED) {
      result = {
        status: "inactive",
        message: "需完成实名认证后才能领取",
        details: { verifyUrl: candidate.verifyUrl ?? null },
      };
    } else if (candidate.state === STEPCODE_CAMPAIGN_STATE.NOT_ELIGIBLE) {
      result = { status: "inactive", message: "当前客户端或设备数不符合活动规则" };
    } else {
      result = { status: "inactive", message: "活动已结束" };
    }
    await writeCampaignMeta({ ...metaBase, lastMessage: result.message });
    return finish(result);
  }

  // ── 3. 领取循环（有界：attemptLimit 是本次允许的真实 Claim 次数） ──
  while (requests.claims < attemptLimit) {
    if (clock() - startedAt >= budgetMs) break;
    let lastClaim;
    try {
      lastClaim = await claimStepcodeCreditCampaign({
        providerId: provider, session, installId, fetchFn: countingFetch,
      });
    } catch (err) {
      if (err?.code === "session_unauthorized") {
        const message = "账号会话已失效，重新登录后才能领取活动额度";
        await writeCampaignMeta({ ...metaBase, lastMessage: message });
        return finish({ status: "inactive", message });
      }
      const message = `领取请求失败：${err?.message || err}`;
      await writeCampaignMeta({ ...metaBase, lastMessage: message });
      return finish({ status: "failed", message });
    }

    if (lastClaim.status === 5) {
      // 限频：等 retry_after 秒再试（夹到 1–30s；尝试数用尽则按 wait 返回）
      const retrySec = clampStepcodeRetryAfterSec(lastClaim.retryAfterSec);
      if (requests.claims >= attemptLimit) {
        const message = "领取被上游限频，稍后自动重试";
        const nextSlotAt = clock() + retrySec * 1000;
        await writeCampaignMeta({ ...metaBase, nextSlotAt, lastMessage: message });
        return finish({
          status: "wait",
          message,
          details: { nextSlotAt, serverTime: campaignsResult.serverTime ?? null, retryAfterSec: retrySec },
        });
      }
      const remaining = budgetMs - (clock() - startedAt);
      if (remaining <= 0) break;
      await wait(Math.min(retrySec * 1000, remaining, STEPCODE_CLAIM_WAIT_CAP_MS));
      continue;
    }

    const campaignState = lastClaim.campaign?.state;
    if (lastClaim.status === 1 && campaignState === STEPCODE_CAMPAIGN_STATE.CLAIMED) {
      const points = Number(lastClaim.grant?.total);
      const grantStatus = lastClaim.grant?.status;
      const details = {
        seriesCode: lastClaim.campaign?.seriesCode ?? metaBase.seriesCode,
        grantStatus: grantStatus ?? null,
        nextSlotAt: null,
        serverTime: campaignsResult.serverTime ?? null,
      };
      const grantSummary = canQuery()
        ? await fetchStepcodeEggGrantsSummary(provider, session, installId, countingFetch)
        : null;
      if (grantSummary) details.grants = grantSummary;
      const message = grantStatus === 2 ? "领取成功" : "领取已确认，额度正在发放";
      await writeCampaignMeta({
        ...metaBase,
        seriesCode: details.seriesCode,
        state: campaignState,
        nextSlotAt: null,
        lastMessage: message,
      });
      return finish({
        status: "claimed",
        message,
        ...(Number.isFinite(points) && points > 0 ? { points } : {}),
        details,
      });
    }

    const mapped = stepcodeEggClaimCampaignOutcome(lastClaim.campaign);
    if (mapped) {
      if (mapped.status === "wait") {
        mapped.details = {
          ...mapped.details,
          nextSlotAt: mapped.details.nextSlotAt ?? candidate.nextSlotAt ?? null,
          serverTime: campaignsResult.serverTime ?? null,
        };
      }
      if (mapped.status === "already") {
        const grantSummary = canQuery()
          ? await fetchStepcodeEggGrantsSummary(provider, session, installId, countingFetch)
          : null;
        if (grantSummary) mapped.details = { ...mapped.details, grants: grantSummary };
      }
      await writeCampaignMeta({
        ...metaBase,
        state: campaignState,
        nextSlotAt: mapped.details?.nextSlotAt ?? null,
        lastMessage: mapped.message,
      });
      return finish(mapped);
    }

    // status 1 但 campaign.state 不是 3 / campaign 缺失 → 上游没有给出可解释的结论：如实失败
    const message = lastClaim.desc || `领取失败（status=${lastClaim.status}）`;
    await writeCampaignMeta({ ...metaBase, lastMessage: message });
    return finish({ status: "failed", message });
  }

  // 循环退出：预算用尽 / 达到本次尝试上限
  const message = "领取仍在排队确认，稍后自动重试";
  const nextSlotAt = clock() + recheckMs;
  const grantSummary = canQuery()
    ? await fetchStepcodeEggGrantsSummary(provider, session, installId, countingFetch)
    : null;
  await writeCampaignMeta({ ...metaBase, nextSlotAt, lastMessage: message });
  return finish({
    status: "wait",
    message,
    details: {
      nextSlotAt,
      serverTime: campaignsResult.serverTime ?? null,
      ...(grantSummary ? { grants: grantSummary } : {}),
    },
  });
}
/**
 * 窗口行的标准名：**逐字**等于 server/services/quota-service.js 的
 * WINDOW_LABELS.fiveHour / WINDOW_LABELS.weekly。gateway 不反向 import
 * 服务层（分层约束），由测试钉住两边逐字一致（stepcode-quota-result.test.js）。
 */
const WINDOW_LABELS_FIVE_HOUR = "5 小时窗口";
const WINDOW_LABELS_WEEKLY = "周窗口";

/**
 * StepCode 额度结果（任务书 §3.2 的形状；供 quota-service 的 queryAllQuotas 分支消费）。
 *
 * `/usage`（Bearer 模型 key）与活动额度（账号会话）两条来源的降级边界：
 *   · 没有可用账号会话 → 只出 `/usage` 部分，note 提示活动额度需重新登录，**不抛错**
 *   · `/usage` 404（老后端没有该端点）→ 只出活动额度 + note
 *   · `/usage` 401/403 → 按既有额度查询的鉴权失败语义抛错
 *   · 其它 `/usage` 失败 / 活动查询失败 → 抛给外层 withTimeout 的既有降级逻辑
 *     （活动查询失败只降级掉活动额度这一行，不影响 `/usage`）
 *
 * @param {object} p
 * @param {string} p.providerId
 * @param {object} p.account
 * @param {string} p.token 模型 API Key
 * @param {Function} p.fetchFn
 * @param {Function} [p.now]
 * @param {(patch:object)=>Promise<unknown>} [p.persist] 锁内合并 meta 的回调
 */
export async function stepcodeQuota({ providerId, account, token, fetchFn, now = Date.now, persist }) {
  const provider = providerId || account?.provider;
  providerSite(provider); // 非法 providerId 直接抛（与其它 gateway 函数一致）
  const clock = typeof now === "function" ? now : () => now;

  let usage = null;
  let usageNote = null;
  try {
    usage = await stepcodePlanUsage({ providerId: provider, token, fetchFn });
  } catch (err) {
    if (err?.status === 404) {
      // 老后端没有 /usage：活动额度照常出，备注说明用量接口缺失
      usageNote = "上游未提供套餐用量接口（HTTP 404），仅显示活动额度";
    } else if (err?.status === 401 || err?.status === 403) {
      // 与既有额度查询的鉴权失败语义一致：模型 key 被拒 → 整行报错
      throw new Error(`StepCode 凭证被拒绝（HTTP ${err.status}），请重新登录`);
    } else {
      throw err;
    }
  }

  const installId = account?.meta?.installId || "";
  let session = null;
  let sessionNote = null;
  let grants = null;
  let grantsNote = null;
  try {
    session = await ensureStepcodeSession({
      providerId: provider,
      account,
      fetchFn,
      now: clock(),
      persist,
    });
  } catch (err) {
    if (err?.code !== "session_required") throw err;
    sessionNote = "账号会话失效，活动额度需重新登录后可见";
  }
  if (session) {
    try {
      grants = await stepcodeCreditGrants({ providerId: provider, session, installId, fetchFn });
    } catch (err) {
      if (err?.code === "session_unauthorized") {
        sessionNote = "账号会话失效，活动额度需重新登录后可见";
      } else {
        grantsNote = "活动额度查询失败，稍后重试";
      }
    }
  }

  const quotas = {};
  const expiry = [];

  // ── 窗口行（仅 coding 套餐、且上游给了对应窗口；进度条制） ─────────
  if (usage?.family === "coding") {
    for (const window of usage.windows || []) {
      const label = window.id === "five_hour"
        ? WINDOW_LABELS_FIVE_HOUR
        : window.id === "weekly"
          ? WINDOW_LABELS_WEEKLY
          : null;
      if (!label) continue;
      quotas[label] = {
        used: Number.isFinite(window.usedPercent) ? window.usedPercent : 0,
        total: 100,
        percent: true,
        resetAt: window.resetsAt ?? null,
      };
    }
  }

  // ── 积分行：上游给 total / remaining（多个同类桶合并成一行） ────────
  const sumBuckets = (type) => {
    const list = (usage?.buckets || []).filter((b) => b.type === type);
    if (list.length === 0) return null;
    let total = 0;
    let remaining = 0;
    let hasTotal = false;
    let hasRemaining = false;
    for (const bucket of list) {
      if (Number.isFinite(bucket.total)) { total += bucket.total; hasTotal = true; }
      if (Number.isFinite(bucket.remaining)) { remaining += bucket.remaining; hasRemaining = true; }
    }
    if (!hasTotal && !hasRemaining) return null;
    const totalSafe = Math.max(0, total);
    const remainingSafe = Math.max(0, remaining);
    return {
      used: Math.max(0, totalSafe - remainingSafe),
      total: hasTotal ? totalSafe : remainingSafe,
      remaining: remainingSafe,
      resetAt: null,
    };
  };
  const subscriptionRow = sumBuckets("subscription");
  if (subscriptionRow) quotas["订阅额度"] = { ...subscriptionRow, unit: "词元" };
  const topupRow = sumBuckets("topup");
  if (topupRow) {
    // ★ 第三轮（复审 P2-E）：加油包桶的「有剩余最早到期」也写进行级 resetAt。
    //   行级 resetAt 是 quotaExpiryMeta / 选号唯一读取的到期字段；只算还剩钱的桶
    //   （用完的桶不该代表到期日）。没有剩余桶时退回「所有带到期的桶」的最早值，
    //   保证「什么时候会作废」仍有答案。
    const withRemaining = (usage?.buckets || [])
      .filter((b) => b.type === "topup" && b.expiresAt && Number(b.remaining) > 0)
      .map((b) => b.expiresAt)
      .sort((a, b) => a - b)[0];
    const anyExpiry = (usage?.buckets || [])
      .filter((b) => b.type === "topup" && b.expiresAt)
      .map((b) => b.expiresAt)
      .sort((a, b) => a - b)[0];
    const chosen = Number.isFinite(withRemaining) ? withRemaining : anyExpiry;
    quotas["加油包额度"] = {
      ...topupRow,
      unit: "词元",
      resetAt: Number.isFinite(chosen) ? new Date(chosen).toISOString() : null,
    };
  }
  if (usage) {
    // 任务书 §3.2：expiry 只收「加油包各桶 + 各笔活动额度」（订阅桶的套餐到期不重复进）
    for (const bucket of usage.buckets || []) {
      if (!bucket.expiresAt) continue;
      if (bucket.type !== "topup") continue;
      expiry.push({
        remaining: Number.isFinite(bucket.remaining) ? Math.max(0, bucket.remaining) : 0,
        expiresAt: bucket.expiresAt,
      });
    }
  }

  // ── 活动额度（「鸡蛋」）：各笔 grant 合计 ────────────────────────────
  if (grants && Number.isFinite(grants.total?.total)) {
    const total = Math.max(0, grants.total.total);
    const remaining = Math.max(0, Number.isFinite(grants.total.residual) ? grants.total.residual : 0);
    // 活动额度的「最早到期」：只算还有剩余的 grant（用完的不该代表到期日）。
    // 行级 resetAt 是 quotaExpiryMeta / 选号唯一读取的到期字段（P2-4）。
    const activeExpiry = (grants.grants || [])
      .filter((g) => g.expireAt && Number(g.residual) > 0)
      .map((g) => g.expireAt)
      .sort((a, b) => a - b)[0];
    quotas["活动额度"] = {
      used: Math.max(0, Number.isFinite(grants.total.used) ? grants.total.used : total - remaining),
      total,
      remaining,
      unit: "词元",
      resetAt: Number.isFinite(activeExpiry) ? new Date(activeExpiry).toISOString() : null,
    };
    for (const grant of grants.grants || []) {
      if (!grant.expireAt) continue;
      if (!(Number(grant.residual) > 0)) continue;
      expiry.push({ remaining: Number(grant.residual), expiresAt: grant.expireAt, seriesCode: grant.seriesCode ?? null });
    }
  }

  expiry.sort((a, b) => a.expiresAt - b.expiresAt);

  const plan = usage
    ? (usage.family === "none" ? "无套餐" : (usage.planName || "StepCode"))
    : "StepCode";
  const notes = [usageNote, sessionNote, grantsNote].filter(Boolean);

  const hasTokenCreditRows = Boolean(quotas["订阅额度"] || quotas["加油包额度"] || quotas["活动额度"]);

  return {
    plan,
    credits: null,
    ...(hasTokenCreditRows ? { quotaUnit: "词元" } : {}),
    quotas,
    ...(expiry.length ? { expiry } : {}),
    ...(notes.length ? { note: notes.join("；") } : {}),
  };
}

