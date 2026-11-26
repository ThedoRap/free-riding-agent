import { createHash, randomBytes, randomUUID } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { logWarn } from "../gateway/logbuf.js";
import { kimiCodeIdentityHeaders, KIMI_CODE_OAUTH, kimiCodeOAuthHost, kimiCodeBaseUrl } from "../gateway/kimi-coding.js";
import { getRelay } from "../store/relays-store.js";
import { relayFetch } from "../relays/client.js";

/**
 * 登录流程绑定的中继（flowId → relayId，start 时选定、complete/poll 消费）。
 * 被墙的 OAuth 端点（auth.x.ai / auth.meta.com / api.meta.ai）必须经中继出海；
 * 直连可达的渠道选「直连」就走 directFetch，行为与从前一致。
 */
const flowRelays = new Map();

/**
 * 解析本次登录流程可用的出站 fetcher：绑了中继走 relayFetch，否则直连。
 *
 * @param {string|null} flowId  已完成绑定时的 flowId
 * @param {string} [explicitRelayId] start 阶段还没有 flowId 时直接给 relayId
 *   （登录修复批 L2 审计：`startGrok/Kimi/MuseDeviceLogin` 原先在**设备码请求之后**
 *   才 bindFlowRelay，于是那次请求只能靠外层登录作用域兜底。显式传下来更稳，
 *   也让「选了中继 → 设备码请求经中继」成为本函数自己保证的不变式。）
 */
async function flowFetcher(flowId, explicitRelayId = "") {
  const relayId = flowRelays.get(String(flowId || "")) || String(explicitRelayId || "").trim();
  if (!relayId) return directFetch;
  try {
    const relay = await getRelay(relayId);
    if (relay && relay.enabled !== false) return (url, init = {}) => relayFetch(relay, url, init);
  } catch {
    // 中继存储不可读：回落直连（错误会在请求层显形，不静默换道）
  }
  return directFetch;
}

/** 登记流程的中继绑定；relayId 为空值时清除（选「直连」）。 */
function bindFlowRelay(flowId, relayId) {
  const id = String(relayId || "").trim();
  if (id) flowRelays.set(String(flowId), id);
  else flowRelays.delete(String(flowId));
}

/** 消费并清除流程的中继绑定（complete 成功后调用，防泄漏）。 */
function consumeFlowRelay(flowId) {
  const relayId = flowRelays.get(String(flowId || "")) || null;
  flowRelays.delete(String(flowId || ""));
  return relayId;
}

/**
 *
 *
 * 三种登录形态（全部服务器友好，不起浏览器）：
 *   · 粘贴回调 URL —— Codex / Claude：PKCE 授权链接指向 127.0.0.1，用户本机
 *     浏览器登录后把地址栏整条链接粘回来（与 Accio/CodeArts 的 paste 模式同款）。
 *   · 设备码轮询 —— Grok / Kimi / Muse：RFC 8628，网关拿 device_code 后台轮询，
 *     用户在任何设备打开 verification_uri 输码即可。
 *   · 粘贴 code —— Devin：官方 CLI 的 headless 形态（cli_pkce_marker=1），
 *     登录页直接显示授权码，用户复制粘回来。
 *
 * 全部协议常量与 research/cpa/internal/auth/* 逐字段核对。
 */

const PENDING_TTL_MS = 10 * 60_000;
const pending = new Map(); // flowId → 上下文（state/verifier/deviceCode 等），只在内存

function sweep() {
  const now = Date.now();
  for (const [key, item] of pending) {
    if (now - item.createdAt > PENDING_TTL_MS) pending.delete(key);
  }
}

function newFlowId() {
  return randomUUID().replace(/-/g, "").slice(0, 24);
}

/** PKCE S256：43 字符 verifier + base64url(sha256(verifier)) challenge。 */
function createPkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function basicFormHeaders(extra = {}) {
  return { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", ...extra };
}

/** 解析粘贴回来的回调链接（接受完整 URL 或裸 code）。 */
export function parseCallbackUrl(raw) {
  const text = String(raw || "").trim();
  if (!text) throw new Error("请粘贴浏览器地址栏里的完整回调链接");
  if (text.length > 8192) throw new Error("回调内容过长，已拒绝");
  if (!text.includes("://") && !text.includes("?")) {
    return { code: text, state: "", clientId: "", error: "" };
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error("无法解析这条链接，请复制浏览器地址栏里的完整地址");
  }
  const params = url.searchParams;
  return {
    code: String(params.get("code") || params.get("authorization_code") || "").trim(),
    state: String(params.get("state") || "").trim(),
    clientId: String(params.get("client_id") || "").trim(),
    error: String(params.get("error") || "").trim(),
  };
}

// ── Codex（Sign in with ChatGPT）────────────────────────────────

const CODEX_AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
const CODEX_TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const CODEX_REDIRECT_URI = "http://127.0.0.1:1455/auth/callback";
const CODEX_RESOURCE = "https://api.openai.com/v1";
const CODEX_SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const CODEX_DYNAMIC_CLIENT = "dynamic_agent_client";

export async function startCodexPasteLogin({ relayId } = {}) {
  sweep();
  const { verifier, challenge } = createPkce();
  const state = randomBytes(16).toString("hex");
  const nonce = randomBytes(16).toString("hex");
  const deviceId = randomUUID();
  const params = new URLSearchParams({
    client_id: CODEX_DYNAMIC_CLIENT,
    agent_name_hint: "CLIProxyAPI",
    ext_agent_host_id: `urn:uuid:${deviceId.toLowerCase()}`,
    response_type: "code",
    redirect_uri: CODEX_REDIRECT_URI,
    resource: CODEX_RESOURCE,
    scope: CODEX_SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce,
  });
  const authUrl = `${CODEX_AUTHORIZE_URL}?${params.toString()}`;
  pending.set(state, { kind: "codex", state, verifier, deviceId, createdAt: Date.now() });
  bindFlowRelay(state, relayId);
  return {
    flowId: state,
    authUrl,
    returnUrl: CODEX_REDIRECT_URI,
    hint: "登录 ChatGPT 并同意授权后，浏览器会跳到 127.0.0.1:1455（打不开是正常的），把地址栏里整条链接复制粘回来",
  };
}

export async function completeCodexPasteLogin(flowId, callbackUrl) {
  sweep();
  const parsed = parseCallbackUrl(callbackUrl);
  if (parsed.error) throw new Error(`授权被拒绝：${parsed.error}`);
  if (!parsed.code) throw new Error("链接里没有授权码（code），请确认复制的是授权完成后的地址栏内容");
  // OpenAI SIWC 的回调会带上真正签发的 client_id —— 必须保存，刷新也要用它
  const state = parsed.state || String(flowId || "").trim();
  const item = pending.get(state);
  if (!item || item.kind !== "codex") throw new Error("这次登录已取消或已过期（超过 10 分钟），请重新发起");
  const clientId = parsed.clientId;
  if (!clientId) throw new Error("回调链接里没有 client_id（OpenAI SIWC 回调必然携带），请复制完整链接");

  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    code: parsed.code,
    code_verifier: item.verifier,
    redirect_uri: CODEX_REDIRECT_URI,
    resource: CODEX_RESOURCE,
  });
  const fetchFn = await flowFetcher(state);
  const res = await fetchFn(CODEX_TOKEN_URL, {
    method: "POST",
    headers: basicFormHeaders(),
    body: form.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new Error(`Codex 换取 token 失败（HTTP ${res.status}）：${text.slice(0, 200)}`);
  const data = JSON.parse(text);
  if (!data?.access_token || !data?.refresh_token) throw new Error("Codex token 响应缺少 access_token/refresh_token");
  const usedRelayId = consumeFlowRelay(state);
  pending.delete(state);
  logWarn("login", "Codex（ChatGPT）粘贴式登录换取凭证成功");
  const { extractCodexAccountId } = await import("../gateway/codex.js");
  return {
    providerId: "codex",
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: Number(data.expires_in) || 3600,
    relayId: usedRelayId,
    meta: { clientId, deviceId: item.deviceId, accountId: extractCodexAccountId(data.id_token) },
  };
}

// ── Claude（Claude Code OAuth）──────────────────────────────────

const CLAUDE_AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
const CLAUDE_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const CLAUDE_REDIRECT_URI = "http://localhost:54545/callback";
const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CLAUDE_SCOPE = "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

export async function startClaudePasteLogin({ relayId } = {}) {
  sweep();
  const { verifier, challenge } = createPkce();
  const state = randomBytes(16).toString("hex");
  const params = new URLSearchParams({
    code: "true",
    client_id: CLAUDE_CLIENT_ID,
    response_type: "code",
    redirect_uri: CLAUDE_REDIRECT_URI,
    scope: CLAUDE_SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });
  const authUrl = `${CLAUDE_AUTHORIZE_URL}?${params.toString()}`;
  pending.set(state, { kind: "claude", state, verifier, createdAt: Date.now() });
  bindFlowRelay(state, relayId);
  return {
    flowId: state,
    authUrl,
    returnUrl: CLAUDE_REDIRECT_URI,
    hint: "登录 Claude 并同意授权后，浏览器会跳到 localhost:54545（打不开是正常的），把地址栏里整条链接复制粘回来",
  };
}

export async function completeClaudePasteLogin(flowId, callbackUrl) {
  sweep();
  const parsed = parseCallbackUrl(callbackUrl);
  if (parsed.error) throw new Error(`授权被拒绝：${parsed.error}`);
  if (!parsed.code) throw new Error("链接里没有授权码（code），请确认复制的是授权完成后的地址栏内容");
  // Claude 的回调 code 可能带 #state 片段（anthropic_auth.go parseCodeAndState 同款处理）
  const [rawCode, codeState = ""] = String(parsed.code).split("#");
  const state = codeState || parsed.state || String(flowId || "").trim();
  const item = pending.get(state);
  if (!item || item.kind !== "claude") throw new Error("这次登录已取消或已过期（超过 10 分钟），请重新发起");

  // 注意：Claude 的 token 端点收 JSON（不是 form），字段顺序按官方客户端
  const fetchFn = await flowFetcher(state);
  const res = await fetchFn(CLAUDE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/plain, */*",
      "User-Agent": "axios/1.15.2",
    },
    body: JSON.stringify({
      grant_type: "authorization_code",
      code: rawCode,
      redirect_uri: CLAUDE_REDIRECT_URI,
      client_id: CLAUDE_CLIENT_ID,
      code_verifier: item.verifier,
      state,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new Error(`Claude 换取 token 失败（HTTP ${res.status}）：${text.slice(0, 200)}`);
  const data = JSON.parse(text);
  if (!data?.access_token) throw new Error("Claude token 响应缺少 access_token");
  const usedRelayId = consumeFlowRelay(state);
  pending.delete(state);
  logWarn("login", "Claude（Claude Code）粘贴式登录换取凭证成功");
  return {
    providerId: "claude",
    accessToken: data.access_token,
    refreshToken: data.refresh_token || "",
    expiresIn: Number(data.expires_in) || 3600,
    relayId: usedRelayId,
    meta: {},
  };
}

// ── 设备码登录（Grok / Kimi / Muse，RFC 8628）───────────────────

/**
 * 设备码流程的统一轮询返回：
 *   { status: "pending", message } | { status: "success", account } | { status: "failed", message }
 * 由 server 的 startLoginPolling 后台驱动（浏览器标签休眠不影响）。
 */

async function requestDeviceCode(endpoint, form, headers = {}, fetchFn = directFetch) {
  const res = await fetchFn(endpoint, {
    method: "POST",
    headers: basicFormHeaders(headers),
    body: form.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new Error(`设备码请求失败（HTTP ${res.status}）：${text.slice(0, 200)}`);
  const data = JSON.parse(text);
  if (!data?.device_code || !data?.user_code) throw new Error("设备码响应缺少 device_code/user_code");
  return data;
}

/** 设备码 token 轮询的一次尝试；返回 { pending } 或 token 数据。 */
async function pollDeviceToken(endpoint, form, headers = {}, fetchFn = directFetch) {
  const res = await fetchFn(endpoint, {
    method: "POST",
    headers: basicFormHeaders(headers),
    body: form.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text().catch(() => "");
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // 非 JSON 错误体按 HTTP 状态处理
  }
  if (!data) throw new Error(`设备码轮询失败（HTTP ${res.status}）：${text.slice(0, 200)}`);
  if (data.error) {
    if (data.error === "authorization_pending" || data.error === "slow_down") {
      return { pending: true };
    }
    const message =
      data.error === "access_denied" ? "用户拒绝了授权" :
      data.error === "expired_token" ? "设备码已过期，请重新发起" :
      `${data.error}${data.error_description ? `：${data.error_description}` : ""}`;
    return { pending: false, failed: true, message };
  }
  return { pending: false, data };
}

// ── Grok（xAI）─────────────────────────────────────────────────

const GROK_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const GROK_SCOPE = "openid profile email offline_access grok-cli:access api:access";
const GROK_DEVICE_URL = "https://auth.x.ai/oauth2/device";
const GROK_TOKEN_URL = "https://auth.x.ai/oauth2/token";

export async function startGrokDeviceLogin({ relayId } = {}) {
  sweep();
  const fetchFn = await flowFetcher(null, relayId); // start 阶段还没有 flowId：直接用本次选的 relayId
  const data = await requestDeviceCode(GROK_DEVICE_URL, new URLSearchParams({ client_id: GROK_CLIENT_ID, scope: GROK_SCOPE }), {}, fetchFn);
  const flowId = newFlowId();
  bindFlowRelay(flowId, relayId);
  pending.set(flowId, {
    kind: "grok",
    deviceCode: data.device_code,
    interval: (Number(data.interval) || 5) * 1000,
    expiresAt: Date.now() + (Number(data.expires_in) || 600) * 1000,
    createdAt: Date.now(),
  });
  return {
    flowId,
    userCode: data.user_code,
    verificationUrl: data.verification_uri_complete || data.verification_uri || "https://accounts.x.ai/device",
    // authUrl 与 verificationUrl 同值：前端统一用 authUrl 渲染「打开授权页」
    authUrl: data.verification_uri_complete || data.verification_uri || "https://accounts.x.ai/device",
    intervalMs: (Number(data.interval) || 5) * 1000,
  };
}

export async function pollGrokDeviceLogin(flowId) {
  return pollDeviceFlow(flowId, "grok", async (item) => {
    const fetchFn = await flowFetcher(flowId);
    const result = await pollDeviceToken(GROK_TOKEN_URL, new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: item.deviceCode,
      client_id: GROK_CLIENT_ID,
    }), {}, fetchFn);
    if (result.pending) return result;
    if (result.failed) return { status: "failed", message: result.message };
    const { data } = result;
    if (!data?.access_token) return { status: "failed", message: "Grok token 响应缺少 access_token" };
    return {
      status: "success",
      account: {
        provider: "grok",
        accessToken: data.access_token,
        refreshToken: data.refresh_token || "",
        expiresIn: Number(data.expires_in) || 3600,
        relayId: flowRelays.get(String(flowId)) || null,
        meta: {},
      },
    };
  });
}

// ── Kimi（月之暗面）─────────────────────────────────────────────

const KIMI_CLIENT_ID = KIMI_CODE_OAUTH.clientId;

/**
 * KimiCode 的 X-Msh-* 设备头 —— 只用于 OAuth 设备码流程。
 *
 * 2026-10-30 从 D:\Kimi Code\Kimi Code.exe（app.asar v1.2.0）逆向修正：
 * 桌面 `Pbe()` 发的是**真实设备身份**，而此前这里发的是
 * `codebuddy-gateway` / `1.0.0` / `server` 这类自造值。
 *
 * 取值来源（asar 逐字，见 gateway/kimi-coding.js 头注释）：
 *   X-Msh-Platform  = "kimi_code_desktop"（release-channel 导出 `c`；
 *                     `d`="desktop" 是包类型标记，不是这个头的值）
 *   User-Agent      = "kimi-code-desktop/1.2.0"（productName 取导出 `l`，
 *                     不是导出 `s`="Kimi Code" —— 那是窗口标题）
 *
 * Device-Id 每次登录生成一次并落进账号 meta.deviceId，start/poll 必须同值；
 * 查询端点（/me /models /usages）**不带**这套头（桌面 rxe/aSe/nf 只发
 * Bearer + Accept），所以这里只在设备码两个请求上用。
 */
function kimiHeaders(deviceId) {
  return {
    ...kimiCodeIdentityHeaders({ deviceId }),
    // 设备码两个请求是 x-www-form-urlencoded（requestDeviceCode/pollDeviceToken 会设
    // Content-Type），这里只补 JSON 端点不需要的 Accept。
    Accept: "application/json",
  };
}

export async function startKimiDeviceLogin({ relayId } = {}) {
  sweep();
  const fetchFn = await flowFetcher(null, relayId);
  const deviceId = randomUUID();
  const oauthHost = kimiCodeOAuthHost();
  const data = await requestDeviceCode(
    `${oauthHost}${KIMI_CODE_OAUTH.deviceAuthorizationPath}`,
    new URLSearchParams({ client_id: KIMI_CLIENT_ID }),
    kimiHeaders(deviceId),
    fetchFn
  );
  const flowId = newFlowId();
  bindFlowRelay(flowId, relayId);
  pending.set(flowId, {
    kind: "kimicode",
    oauthHost,
    baseUrl: kimiCodeBaseUrl({ oauthHost }),
    deviceId,
    deviceCode: data.device_code,
    interval: (Number(data.interval) || 5) * 1000,
    expiresAt: Date.now() + (Number(data.expires_in) || 900) * 1000,
    createdAt: Date.now(),
  });
  return {
    flowId,
    userCode: data.user_code,
    verificationUrl: data.verification_uri_complete || data.verification_uri || `${oauthHost}/device`,
    authUrl: data.verification_uri_complete || data.verification_uri || `${oauthHost}/device`,
    intervalMs: (Number(data.interval) || 5) * 1000,
  };
}

export async function pollKimiDeviceLogin(flowId) {
  return pollDeviceFlow(flowId, "kimicode", async (item) => {
    const fetchFn = await flowFetcher(flowId);
    const result = await pollDeviceToken(`${item.oauthHost || kimiCodeOAuthHost()}${KIMI_CODE_OAUTH.tokenPath}`, new URLSearchParams({
      client_id: KIMI_CLIENT_ID,
      device_code: item.deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }), kimiHeaders(item.deviceId || randomUUID()), fetchFn);
    if (result.pending) return result;
    if (result.failed) return { status: "failed", message: result.message };
    const { data } = result;
    if (!data?.access_token) return { status: "failed", message: "KimiCode token 响应缺少 access_token" };
    return {
      status: "success",
      account: {
        provider: "kimicode",
        accessToken: data.access_token,
        refreshToken: data.refresh_token || "",
        expiresIn: Number(data.expires_in) || 3600,
        relayId: flowRelays.get(String(flowId)) || null,
        // deviceId 与区域落盘：续期/聊天/查询沿用同一设备与客户端基址。
        meta: { deviceId: item.deviceId || null, oauthHost: item.oauthHost || null, baseUrl: item.baseUrl || null },
      },
    };
  });
}

// ── Muse（Meta）────────────────────────────────────────────────

const MUSE_CLIENT_ID = "1031625952748946";
const MUSE_DEVICE_URL = "https://auth.meta.com/oidc/device/authorization/";
const MUSE_TOKEN_URL = "https://auth.meta.com/oidc/device/token/";
const MUSE_DEVICE_UA = { "User-Agent": "muse-code/1.0.2" };

export async function startMuseDeviceLogin({ relayId } = {}) {
  sweep();
  const fetchFn = await flowFetcher(null, relayId);
  const data = await requestDeviceCode(
    MUSE_DEVICE_URL,
    new URLSearchParams({ client_id: MUSE_CLIENT_ID }),
    MUSE_DEVICE_UA,
    fetchFn
  );
  const flowId = newFlowId();
  bindFlowRelay(flowId, relayId);
  pending.set(flowId, {
    kind: "muse",
    deviceCode: data.device_code,
    interval: (Number(data.interval) || 5) * 1000,
    expiresAt: Date.now() + (Number(data.expires_in) || 900) * 1000,
    createdAt: Date.now(),
  });
  return {
    flowId,
    userCode: data.user_code,
    verificationUrl: data.verification_uri_complete || data.verification_uri || "https://auth.meta.com/device",
    authUrl: data.verification_uri_complete || data.verification_uri || "https://auth.meta.com/device",
    intervalMs: (Number(data.interval) || 5) * 1000,
  };
}

export async function pollMuseDeviceLogin(flowId) {
  return pollDeviceFlow(flowId, "muse", async (item) => {
    const fetchFn = await flowFetcher(flowId);
    const result = await pollDeviceToken(MUSE_TOKEN_URL, new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: item.deviceCode,
      client_id: MUSE_CLIENT_ID,
    }), MUSE_DEVICE_UA, fetchFn);
    if (result.pending) return result;
    if (result.failed) return { status: "failed", message: result.message };
    const { data } = result;
    const dcaToken = String(data?.access_token || "");
    if (!dcaToken) return { status: "failed", message: "Muse token 响应缺少 access_token" };
    // DCA token 是短期的，立刻换出长期 minted API key 作为聊天凭据（同样走流程中继）
    const { mintMuseApiKey } = await import("../gateway/muse.js");
    const minted = await mintMuseApiKey(dcaToken, { fetchFn });
    return {
      status: "success",
      account: {
        provider: "muse",
        accessToken: minted.apiKey,
        refreshToken: dcaToken.startsWith("dca:") ? dcaToken : "",
        expiresIn: 30 * 24 * 3600,
        relayId: flowRelays.get(String(flowId)) || null,
        meta: { baseUrl: minted.baseUrl, email: minted.email, name: minted.name, tier: minted.tier },
      },
    };
  });
}

// ── Devin（headless 手工 code）─────────────────────────────────

const DEVIN_APP_URL = "https://app.devin.ai";
const DEVIN_API_URL = "https://api.devin.ai";
const DEVIN_TOKEN_PREFIX = "devin-session-token$";

export async function startDevinLogin({ relayId } = {}) {
  sweep();
  const { verifier, challenge } = createPkce();
  const state = randomBytes(16).toString("hex");
  // 不带 redirect_uri 的 headless 形态：登录页直接显示授权码（CPA 同款参数序）
  const params = new URLSearchParams({
    state,
    prompt: "select_account",
    code_challenge: challenge,
    code_challenge_method: "S256",
    cli_pkce_marker: "1",
  });
  const authUrl = `${DEVIN_APP_URL}/auth/cli/continue?${params.toString()}`;
  pending.set(state, { kind: "devin", state, verifier, createdAt: Date.now() });
  bindFlowRelay(state, relayId);
  return {
    flowId: state,
    authUrl,
    hint: "在浏览器完成 Devin 登录后，页面会显示一段授权码（或跳转到带 code 的链接），把码或整条链接复制粘回来",
  };
}

export async function completeDevinLogin(flowId, codeInput) {
  sweep();
  const parsed = parseCallbackUrl(codeInput);
  if (parsed.error) throw new Error(`授权被拒绝：${parsed.error}`);
  if (!parsed.code) throw new Error("没有拿到授权码。请粘贴页面显示的 code 或带 code 的完整链接");
  const state = parsed.state || String(flowId || "").trim();
  const item = pending.get(state);
  if (!item || item.kind !== "devin") throw new Error("这次登录已取消或已过期（超过 10 分钟），请重新发起");

  const fetchFn = await flowFetcher(state);
  const res = await fetchFn(`${DEVIN_API_URL}/auth/cli/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ code: parsed.code, code_verifier: item.verifier }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new Error(`Devin 换取 token 失败（HTTP ${res.status}）：${text.slice(0, 200)}`);
  const data = JSON.parse(text);
  const rawToken = String(data?.token || "").trim();
  if (!rawToken) throw new Error("Devin token 响应缺少 token");
  // 官方 CLI 会给 JWT 加固定前缀；带上前缀才是可用的会话形态
  const sessionToken = rawToken.startsWith("eyJ") ? DEVIN_TOKEN_PREFIX + rawToken : rawToken;

  // 拉一下用户信息做展示名（失败不阻塞登录）
  let label = "";
  try {
    const self = await fetchFn(`${DEVIN_API_URL}/v3/self`, {
      headers: { Authorization: `Bearer ${sessionToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (self.ok) {
      const selfData = await self.json();
      label = String(selfData?.user_name || selfData?.email || "");
    }
  } catch {
    // 资料拉不到不影响入池
  }

  const usedRelayId = consumeFlowRelay(state);
  pending.delete(state);
  logWarn("login", "Devin 登录换取凭证成功");
  return {
    providerId: "devin",
    accessToken: sessionToken,
    refreshToken: "",
    expiresIn: 0, // session token 长效，无固定寿命
    relayId: usedRelayId,
    meta: { label: label || undefined },
  };
}

// ── 设备码流程通用骨架 ─────────────────────────────────────────

async function pollDeviceFlow(flowId, kind, pollOnce) {
  sweep();
  const item = pending.get(String(flowId || "").trim());
  if (!item || item.kind !== kind) {
    return { status: "failed", message: "登录流程不存在或已过期，请重新发起" };
  }
  if (Date.now() > item.expiresAt) {
    pending.delete(String(flowId));
    return { status: "failed", message: "设备码已过期，请重新发起" };
  }
  return pollOnce(item);
}

export function forgetCpaLogin(flowId) {
  pending.delete(String(flowId || ""));
}
