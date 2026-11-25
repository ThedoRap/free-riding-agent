/**
 * Amazon Quick 登录（AWS sso-oidc 三段式 PKCE）与 token 续期。
 *
 * ── 移植来源
 *   登录：参考实现 quick2api internal/cli/login.go（常量 :30-42、发现 URL :56-78、
 *   发现回调解析 :83-155、区域推断 :159-173、issuer 兜底 :294-304、client/register
 *   :403-440、授权 URL :443-453、换码 :456-493、PKCE :496-503、回调解析 :506-534）
 *   与会话管理 internal/server/oauth_admin.go（TTL/上限 :22-25、put :58-82、
 *   acquire :84-101、release :103-113、discover :173-204、start :206-363、
 *   callback :365-547、import :549-617）。
 *   续期：internal/auth/store.go::doOIDCRefresh :947-1023 与
 *   internal/config/config.go 的 refresh_lead_sec 默认 600（:47/:103-104）。
 *
 * ── 为什么是「三段式粘贴」而不是回环回调
 *   AWS sso-oidc 只接受 http://127.0.0.1:<port>/oauth/callback 这种**本机回环**
 *   回调。网关跑在远端服务器上时，浏览器的 127.0.0.1 是用户自己的电脑，
 *   服务器永远收不到 —— 与 Accio / CodeArts / LobsterAI 的处境完全一样。
 *   所以沿用本仓既有的「粘贴回调链接」手法（见 gateway/paste-oauth.js）：
 *     ① 打开官方发现链接 → 浏览器登录后跳到 127.0.0.1（打不开是正常的）
 *     ② 把发现回调粘回来 → 拿到 tenant_url / issuer / region
 *     ③ 生成授权链接 → 登录后把回调粘回来 → 换 token 入池
 *   全程不监听任何本地端口。
 *
 * ── 出网
 *   本模块所有 HTTP 一律走 `directFetch`（自动吃 net/login-scope.js 的登录作用域，
 *   面板选的「登录出网通道」因此对这一整条链路生效）。续期走
 *   `directFetchStrict` 的语义：client_secret / refresh_token 是长期主凭证，
 *   绝不因账号绑了中继就发给中继机器（与 accounts/refresh.js 文件头同一铁律）。
 */

import { createHash, randomBytes } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { encryptField, decryptField, keyringKey } from "../accounts/store.js";
import { DEFAULT_SURFACE_TYPE } from "./amazonquick.js";

/* ══════════════════════════════════════════════════════════════
 * 常量（login.go:30-42，逐字）
 * ══════════════════════════════════════════════════════════════ */

/** login.go:33 —— 仅作兜底。每个 Quick 账号背后是它自己的 Identity Center。 */
export const DEFAULT_SOCIAL_ISSUER_URL = "https://identitycenter.amazonaws.com/ssoins-72233407e73f5d00";
/** login.go:35 —— DataPlane API 要求的生产 OIDC scope。 */
export const DEFAULT_OIDC_SCOPE = "quicksight:read_write";
/** login.go:37 —— 与官方 Quick 桌面端的 OIDC client 注册名一致。 */
export const DEFAULT_OIDC_CLIENT_NAME = "AmazonQuick-Desktop";
/** login.go:39 —— 官方发现入口。 */
export const DEFAULT_SOCIAL_DISCOVERY_URL = "https://quick.aws.com/sn";
/** login.go:41 —— qwSurface 里通告的桌面版本。 */
export const DEFAULT_DESKTOP_APP_VERSION = "1.2.4660";
/** login.go:215 —— 回环回调端口默认值（我们不监听，只用于拼 redirect_uri）。 */
export const DEFAULT_CALLBACK_PORT = 18080;
/** oauth_admin.go:23 —— 登录会话 TTL。 */
export const OAUTH_SESSION_TTL_MS = 10 * 60_000;
/** oauth_admin.go:24 —— 未完成登录会话上限。 */
export const MAX_OAUTH_PENDING = 64;
/** store.go 的 refresh_lead_sec 默认值（config.go:47 / :103-104）。 */
export const REFRESH_LEAD_MS = 600_000;
/** oauth_admin.go:316 / :467 —— 注册与换码的请求超时。 */
const OIDC_HTTP_TIMEOUT_MS = 25_000;

/** login.go:621-625 randomHex。 */
export function randomHex(nBytes) {
  return randomBytes(nBytes).toString("hex");
}

/**
 * 不是 tenant_url 的域名前缀（粘错页面的识别表，见 parseDiscoveryCallback）。
 * 只收本渠道明确会用到的三族：发现页、Identity Center、AWS OIDC 端点。
 */
const QUICK_NON_TENANT_HOSTS = [
  "quick.aws.com",
  "identitycenter.amazonaws.com",
  "amazonaws.com",   // oidc.<region>.amazonaws.com（授权端不是回调结果）
];

function safeHostname(urlText) {
  try {
    return new URL(urlText).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function oidcBaseForRegion(region) {
  const reg = String(region || "").trim() || "us-east-1";
  return `https://oidc.${reg}.amazonaws.com`;
}

/* ══════════════════════════════════════════════════════════════
 * 发现（login.go:56-78）
 * ══════════════════════════════════════════════════════════════ */

/**
 * 构造官方发现链接（login.go:56-78，逐字）。
 * qwSurface 的线格式是 `desktop:<nonce>:<port>:<appVersion>`。
 */
export function buildDiscoveryUrl(baseUrl, nonce, port, appVersion) {
  let base = String(baseUrl || "").trim();
  if (!base) base = DEFAULT_SOCIAL_DISCOVERY_URL;
  let p = Number(port);
  if (!Number.isFinite(p) || p <= 0) p = DEFAULT_CALLBACK_PORT;
  let version = String(appVersion || "").trim();
  if (!version) version = DEFAULT_DESKTOP_APP_VERSION;
  let n = String(nonce || "").trim();
  if (!n) n = randomHex(12);
  const surface = `desktop:${n}:${p}:${version}`;
  const query = new URLSearchParams({ qwSurface: surface }).toString();
  const sep = base.includes("?") ? "&" : "?";
  return base + sep + query;
}

/**
 * 解析发现回调（login.go:83-155，逐字）。
 *
 * 支持：127.0.0.1 回环回调（query 与 fragment 合并、snake_case / camelCase 别名）、
 * 直接粘贴 https://<cell>... tenant_url、只粘查询串。
 *
 * @returns {{tenantUrl:string, issuerUrl:string, region:string, idcInstanceId:string, nonce:string}}
 * @throws {Error} 空输入 / error 参数 / 没有合法 https tenant_url
 */
export function parseDiscoveryCallback(rawInput) {
  const s = String(rawInput == null ? "" : rawInput).trim();
  if (!s) throw new Error("empty discovery callback input");

  let parseTarget = s;
  if (!parseTarget.includes("://") && (parseTarget.includes("=") || parseTarget.startsWith("?"))) {
    parseTarget = `http://127.0.0.1/discovery?${parseTarget.startsWith("?") ? parseTarget.slice(1) : parseTarget}`;
  }
  let u;
  try {
    u = new URL(parseTarget);
  } catch {
    throw new Error("malformed discovery URL");
  }

  // query 与 fragment 合并；同名键 query 优先（login.go:96-108）
  const merged = new Map();
  const putAll = (params) => {
    for (const [key, value] of params) {
      if (!merged.has(key)) merged.set(key, value);
    }
  };
  putAll(u.searchParams);
  // ★ Go 的 u.Fragment **不含**开头的 '#'；JS 的 u.hash 含。
  //   参考实现是 `strings.TrimPrefix(strings.TrimSpace(u.Fragment), "?")`，
  //   所以这里先去掉 '#' 再去可能存在的 '?'，否则 `#?a=b` 形式的 fragment
  //   永远不会被解析（第 2 批单测抓到的移植偏差）。
  let frag = String(u.hash || "").trim().replace(/^#/, "");
  if (frag.startsWith("?")) frag = frag.slice(1);
  if (frag && frag.includes("=")) {
    try {
      for (const [key, value] of new URLSearchParams(frag)) {
        if (!merged.has(key) || !String(merged.get(key) || "").trim()) merged.set(key, value);
      }
    } catch {
      // 坏 fragment 忽略（与参考实现的 `if err == nil` 同语义）
    }
  }
  const first = (...keys) => {
    for (const key of keys) {
      const value = String(merged.get(key) ?? "").trim();
      if (value) return value;
    }
    return "";
  };

  const errCode = first("error");
  if (errCode) {
    const desc = first("error_description", "errorDescription");
    if (desc) throw new Error(`discovery error: ${errCode} (${desc})`);
    throw new Error(`discovery error: ${errCode}`);
  }

  const trimTail = (v) => v.replace(/\/+$/, "");
  const out = {
    tenantUrl: trimTail(first("tenant_url", "tenantUrl", "tenant")),
    issuerUrl: trimTail(first("issuer_url", "issuerUrl", "issuer")),
    region: first("idc_region", "idcRegion", "region"),
    idcInstanceId: first("idc_instance_id", "idcInstanceId"),
    nonce: first("nonce", "state"),
  };
  if (!out.tenantUrl) {
    const wsHost = first("ws_host", "wsHost");
    if (wsHost) out.tenantUrl = `https://${wsHost.replace(/^https:\/\//, "").replace(/^http:\/\//, "")}`;
  }
  if (!out.tenantUrl && u.protocol === "https:" && u.host
    && u.hostname.toLowerCase() !== "127.0.0.1" && u.hostname.toLowerCase() !== "localhost") {
    // 用户直接粘了 https://<cell>.dp.appintegrations... tenant_url（login.go:137-141）
    out.tenantUrl = `https://${u.host}`;
  }
  // ★ 与参考实现的一处有意差异：粘上来的若是**发现页本身**（quick.aws.com/sn）、
  //   Identity Center 域或 oidc 端点，它们不是 tenant_url。参考实现会把任意
  //   https host 当成 tenant 收下（login.go:137-141），然后在注册 OIDC client 时
  //   才以一句英文上游错误失败；面板上看起来像「登录失败」而不是「粘错了页面」。
  //   任务要求分场景报错，所以这里显式识别并给出可操作文案。
  if (out.tenantUrl) {
    const host = safeHostname(out.tenantUrl);
    const wrongHost = QUICK_NON_TENANT_HOSTS.find((prefix) => host === prefix || host.endsWith(`.${prefix}`));
    if (wrongHost) {
      throw new Error(`这条链接指向 ${host}，不是账号的 tenant_url（发现页/登录页/授权端都不是回调结果）。`
        + "正确做法：在 quick.aws.com 完成登录后，浏览器会跳到 http://127.0.0.1:18080/…（页面打不开是正常的），"
        + "复制**那时**地址栏里的整条链接");
    }
  }
  if (out.tenantUrl && !out.tenantUrl.includes("://")) out.tenantUrl = `https://${out.tenantUrl}`;

  let parsedTenant = null;
  try {
    parsedTenant = new URL(out.tenantUrl);
  } catch {
    parsedTenant = null;
  }
  if (!parsedTenant || parsedTenant.protocol !== "https:" || !parsedTenant.host) {
    throw new Error("callback URL does not contain a valid https:// tenant_url"
      + " (make sure you copied the full 127.0.0.1 redirect URL after signing in on quick.aws.com)");
  }
  if (!out.issuerUrl && out.idcInstanceId) {
    out.issuerUrl = `https://identitycenter.amazonaws.com/${out.idcInstanceId}`;
  }
  if (!out.region) out.region = inferRegionFromTenantUrl(out.tenantUrl);
  return out;
}

/**
 * 从 tenant host 里取区域（login.go:159-173，逐字）。
 * 形如 `<cell>.dp.appintegrations.<region>.prod.plato.ai.aws.dev`。
 */
export function inferRegionFromTenantUrl(tenantUrl) {
  let host = String(tenantUrl || "").trim().replace(/^https:\/\//, "").replace(/^http:\/\//, "");
  const slash = host.indexOf("/");
  if (slash >= 0) host = host.slice(0, slash);
  for (const part of host.split(".")) {
    if (part.length >= 9 && (part.match(/-/g) || []).length === 2
      && (part.startsWith("us-") || part.startsWith("eu-") || part.startsWith("ap-")
        || part.startsWith("ca-") || part.startsWith("sa-") || part.startsWith("me-")
        || part.startsWith("af-"))) {
      return part;
    }
  }
  return "";
}

/**
 * 账号库导入时的区域推断（store.go:462-478 inferRegion，逐字）：
 * 先看 tenant host，再看 client_id 的 base64 载荷尾部，最后 us-east-1。
 */
export function inferRegion(tenantUrl, clientId) {
  const m = /\.([a-z]{2}-[a-z]+-\d+)\./.exec(String(tenantUrl || ""));
  if (m) return m[1];
  const cid = String(clientId || "");
  if (cid) {
    try {
      const decoded = Buffer.from(cid.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
      const idx = decoded.lastIndexOf(":");
      if (idx > 0 && idx + 1 < decoded.length) {
        const cand = decoded.slice(idx + 1);
        if ((cand.match(/-/g) || []).length === 2) return cand;
      }
    } catch {
      // 非 base64：走默认
    }
  }
  return "us-east-1";
}

/* ══════════════════════════════════════════════════════════════
 * PKCE / 授权 / 换码（login.go:443-503）
 * ══════════════════════════════════════════════════════════════ */

/** RFC 7636 verifier + S256 challenge（login.go:496-503，逐字）。 */
export function generatePkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** 构造 /authorize URL（login.go:443-453，逐字）。 */
export function buildAuthorizeUrl(oidcBase, clientId, redirectUri, scopes, state, codeChallenge) {
  const q = new URLSearchParams();
  q.set("response_type", "code");
  q.set("client_id", clientId);
  q.set("redirect_uri", redirectUri);
  q.set("scopes", (scopes || []).join(" "));
  q.set("state", state);
  q.set("code_challenge", codeChallenge);
  q.set("code_challenge_method", "S256");
  return `${String(oidcBase || "").replace(/\/+$/, "")}/authorize?${q.toString()}`;
}

async function readJsonBody(res, limitBytes = 1 << 20) {
  const text = await res.text().catch(() => "");
  const clipped = text.length > limitBytes ? text.slice(0, limitBytes) : text;
  let parsed = null;
  if (clipped) {
    try {
      parsed = JSON.parse(clipped);
    } catch {
      parsed = null;
    }
  }
  return { text: clipped, json: parsed };
}

/** 统一取错误文案：error_description → message → error → http <code>（store.go:995-1006）。 */
export function oidcErrorText(parsed, status) {
  const pick = parsed && typeof parsed === "object"
    ? (parsed.error_description || parsed.errorDescription || parsed.message || parsed.error)
    : "";
  const text = String(pick || "").trim();
  return text || `http ${status}`;
}

/**
 * 注册 OIDC 客户端（login.go:403-440，逐字）。
 * @returns {Promise<{clientId:string, clientSecret:string, clientSecretExpiresAt:number}>}
 */
export async function registerOidcClient({ oidcBase, issuerUrl, redirectUri, scopes, fetchFn = directFetch }) {
  const payload = {
    clientName: DEFAULT_OIDC_CLIENT_NAME,
    clientType: "public",
    issuerUrl,
    grantTypes: ["authorization_code", "refresh_token"],
    redirectUris: [redirectUri],
    scopes,
  };
  const res = await fetchFn(`${String(oidcBase || "").replace(/\/+$/, "")}/client/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(OIDC_HTTP_TIMEOUT_MS),
  });
  const { text, json } = await readJsonBody(res);
  if (res.status !== 200) {
    throw new Error(`oidc client/register failed (${res.status}): ${text.trim()}`);
  }
  if (!json || !json.clientId || !json.clientSecret) {
    throw new Error("oidc client/register returned incomplete credentials");
  }
  return {
    clientId: String(json.clientId),
    clientSecret: String(json.clientSecret),
    clientSecretExpiresAt: Number(json.clientSecretExpiresAt) || 0,
  };
}

/**
 * 授权码 + PKCE 换 token（login.go:456-493，逐字）。
 * @returns {Promise<{accessToken:string, refreshToken:string, tokenType:string, expiresIn:number}>}
 */
export async function exchangeAuthCode({
  oidcBase, clientId, clientSecret, redirectUri, code, codeVerifier, fetchFn = directFetch,
}) {
  const payload = {
    clientId,
    clientSecret,
    grantType: "authorization_code",
    code,
    codeVerifier,
    redirectUri,
  };
  const res = await fetchFn(`${String(oidcBase || "").replace(/\/+$/, "")}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(OIDC_HTTP_TIMEOUT_MS),
  });
  const { text, json } = await readJsonBody(res);
  if (res.status !== 200) {
    throw new Error(`oidc token exchange failed (${res.status}): ${text.trim()}`);
  }
  if (!json || !json.accessToken) {
    throw new Error("oidc token exchange returned empty accessToken");
  }
  return {
    accessToken: String(json.accessToken),
    refreshToken: String(json.refreshToken || ""),
    tokenType: String(json.tokenType || ""),
    expiresIn: Number(json.expiresIn) || 0,
  };
}

/**
 * 解析粘贴的授权回调（login.go:506-534，逐字）。
 * state 必须与本次登录一致；只粘裸 code 也接受（参考实现同款）。
 */
export function parseCallbackInput(rawInput, expectedState) {
  const s = String(rawInput == null ? "" : rawInput).trim();
  if (!s) throw new Error("empty callback input");
  if (s.includes("://") || s.includes("code=")) {
    let parseTarget = s;
    if (!parseTarget.includes("://")) {
      parseTarget = `http://127.0.0.1/oauth/callback?${parseTarget.startsWith("?") ? parseTarget.slice(1) : parseTarget}`;
    }
    let u;
    try {
      u = new URL(parseTarget);
    } catch {
      throw new Error("parse callback URL failed");
    }
    const q = u.searchParams;
    const errMsg = String(q.get("error") || "").trim();
    if (errMsg) {
      throw new Error(`oauth error: ${errMsg} (${String(q.get("error_description") || "").trim()})`);
    }
    const gotState = String(q.get("state") || "").trim();
    if (gotState && expectedState && gotState !== String(expectedState)) {
      throw new Error("oauth state mismatch");
    }
    const code = String(q.get("code") || "").trim();
    if (!code) throw new Error("callback URL missing code parameter");
    return code;
  }
  return s;
}

/* ══════════════════════════════════════════════════════════════
 * 续期（store.go:930-1023）
 * ══════════════════════════════════════════════════════════════ */

/** 上游明确拒绝凭据的错误码（AWS sso-oidc 的 invalid_grant 族）。 */
const CREDENTIAL_REJECT_ERRORS = new Set([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
  "access_denied",
  "expired_token",
]);

/**
 * 判断一次失败的 /token 响应是否构成「凭据确定性失效」。
 *
 * ── 参考实现的口径（必须先读清楚再下结论）
 *   store.go::EnsureFresh :651-664 对 doOIDCRefresh 的任何错误都只是**上报**：
 *   写入 lastError，若旧 token 还没真过期就继续用旧 token，否则返回错误；
 *   chat 层（openai.go:617-621 / :710-717）拿到错误后只做
 *   `MarkCooldown(2 分钟)` —— 参考实现**从不**因为续期失败把账号判死。
 *
 *   本仓比参考实现多一层「credential_invalid」判定（401 强刷失败时会停号），
 *   所以这里必须比参考实现更保守：只有上游**点名说这个 grant 不认了**
 *   （invalid_grant / invalid_client / unauthorized_client / access_denied /
 *   expired_token）且状态码属于「明确的拒绝」才判死。
 *
 *   ★ 429（限流）与 408（请求超时）虽然也是 4xx，但它们表达的是「现在别来」，
 *     不是「这个 grant 作废」。把 429 判死会在限流时批量杀号（本仓有过
 *     「续期把任何失败都判死 → 批量杀号」的事故）。5xx、网络错误、超时、
 *     响应体不可解析同样一律不判死。
 *
 * @returns {boolean} true = 上游明确拒绝凭据
 */
export function isExplicitCredentialRejection(status, parsed) {
  if (![400, 401, 403].includes(Number(status))) return false;
  const code = parsed && typeof parsed === "object"
    ? String(parsed.error || parsed.errorCode || "").trim().toLowerCase()
    : "";
  if (!code) return false;
  return CREDENTIAL_REJECT_ERRORS.has(code);
}

/**
 * refresh_token 换新 token（store.go:947-1023，请求体与错误文案逐字）。
 *
 * 写回口径与参考实现一致（store.go:1016-1021）：
 *   · accessToken / accessTokenExpiry 一定更新
 *   · **只有响应里带了新的 refreshToken 才覆盖**（AWS 通常不轮换；
 *     为空时保留旧值，不落空串）
 *
 * @returns {Promise<{accessToken:string, refreshToken:string, expiresIn:number}>}
 * @throws {Error & {code?:string}} code="credential_invalid" 表示上游明确拒绝
 */
export async function refreshOidcToken({
  oidcBase, clientId, clientSecret, refreshToken, fetchFn = directFetch,
}) {
  const payload = {
    clientId,
    clientSecret,
    grantType: "refresh_token",
    refreshToken,
  };
  const res = await fetchFn(`${String(oidcBase || "").replace(/\/+$/, "")}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(OIDC_HTTP_TIMEOUT_MS),
  });
  const { text, json } = await readJsonBody(res);
  if (res.status !== 200) {
    const detail = oidcErrorText(json, res.status);
    const message = `sso-oidc token refresh failed (${res.status}): ${detail}`;
    if (isExplicitCredentialRejection(res.status, json)) {
      // `invalid_client` 对 AWS sso-oidc 动态注册的 client 有专门含义：
      // 客户端注册本身过期了（约 90 天，注册时已把 clientSecretExpiresAt 落盘），
      // 不是 refresh_token 被吊销。两种都必须判 credential_invalid（调度要停掉这个号，
      // 否则会变成永远被重试的「可用号」），但原因要分开，文案要能指导下一步动作。
      const rejectedCode = json && typeof json === "object"
        ? String(json.error || json.errorCode || "").trim().toLowerCase()
        : "";
      const clientExpired = rejectedCode === "invalid_client";
      const err = new Error(clientExpired
        ? `${message} —— OIDC 客户端注册已失效（动态注册的客户端约 90 天过期），请在面板重新走三段式登录`
        : `${message} —— 上游明确拒绝该 refresh_token，需重新登录`);
      err.code = "credential_invalid";
      if (clientExpired) err.reason = "client_expired";
      err.upstreamStatus = res.status;
      throw err;
    }
    const err = new Error(message);
    err.upstreamStatus = res.status;
    throw err;
  }
  if (!json || !json.accessToken) {
    throw new Error("sso-oidc returned empty accessToken");
  }
  const expiresIn = Number(json.expiresIn) > 0 ? Number(json.expiresIn) : 3600;
  return {
    accessToken: String(json.accessToken),
    // 响应给了才替换；没给就保留旧值（由调用方用 `|| refreshToken` 兜底）
    refreshToken: String(json.refreshToken || ""),
    expiresIn,
  };
}

/* ══════════════════════════════════════════════════════════════
 * 登录会话管理（oauth_admin.go:22-113）
 * ══════════════════════════════════════════════════════════════ */

/**
 * 以 state 为键的登录会话表。
 *
 * 语义逐字照 oauth_admin.go：
 *   · put：先清过期，再按 createdAt 淘汰最老的直到低于上限（64）；
 *   · acquire：不存在 → not_found；已过期 → expired（并删除）；
 *     正在换码 → in_flight；否则置 inFlight 并返回副本；
 *   · release(state, remove)：成功才 remove=true 消费；失败只清 inFlight
 *     —— **失败分支不删 flow**（本仓铁律：只有「超时」和「成功」两个终局可以删）。
 */
export function createOAuthSessionStore({ now = () => Date.now() } = {}) {
  const sessions = new Map();

  function put(session) {
    const n = now();
    for (const [key, item] of sessions) {
      if (!(n < item.expiresAt)) sessions.delete(key);
    }
    while (sessions.size >= MAX_OAUTH_PENDING) {
      let oldestKey = "";
      let oldestAt = Infinity;
      for (const [key, item] of sessions) {
        if (item.createdAt < oldestAt) {
          oldestAt = item.createdAt;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      sessions.delete(oldestKey);
    }
    sessions.set(session.state, { ...session, inFlight: false });
    return session;
  }

  function acquire(state) {
    const item = sessions.get(state);
    if (!item) return { session: null, reason: "not_found" };
    const n = now();
    if (!(n < item.expiresAt)) {
      sessions.delete(state);
      return { session: null, reason: "expired" };
    }
    if (item.inFlight) return { session: null, reason: "in_flight" };
    item.inFlight = true;
    return { session: { ...item }, reason: "" };
  }

  function release(state, remove) {
    if (remove) {
      sessions.delete(state);
      return;
    }
    const item = sessions.get(state);
    if (item) item.inFlight = false;
  }

  return { put, acquire, release, size: () => sessions.size, has: (state) => sessions.has(state) };
}

/**
 * 同一 tenant 在账号池里的 issuer / region（oauth_admin.go:134-171，逐字）。
 * 两者各自遇到冲突就置空（不猜）。
 */
export function matchPoolMetaForTenant(accounts, tenantUrl) {
  const tenant = String(tenantUrl || "").trim().replace(/\/+$/, "");
  if (!tenant) return { issuer: "", region: "" };
  let foundIssuer = "";
  let issuerConflict = false;
  let foundRegion = "";
  let regionConflict = false;
  for (const account of accounts || []) {
    const meta = account?.meta || {};
    const accTenant = String(meta.tenantUrl || "").trim().replace(/\/+$/, "");
    if (!accTenant || accTenant.toLowerCase() !== tenant.toLowerCase()) continue;
    const iss = String(meta.issuerUrl || "").trim().replace(/\/+$/, "");
    if (iss) {
      let parsed = null;
      try {
        parsed = new URL(iss);
      } catch {
        parsed = null;
      }
      if (parsed && parsed.protocol === "https:" && parsed.host) {
        if (foundIssuer && foundIssuer.toLowerCase() !== iss.toLowerCase()) issuerConflict = true;
        else foundIssuer = iss;
      }
    }
    const reg = String(meta.region || "").trim();
    if (reg) {
      if (foundRegion && foundRegion.toLowerCase() !== reg.toLowerCase()) regionConflict = true;
      else foundRegion = reg;
    }
  }
  return {
    issuer: issuerConflict ? "" : foundIssuer,
    region: regionConflict ? "" : foundRegion,
  };
}

/** callback_port 校验（oauth_admin.go:191-193 / :297-300）：1024–65535。 */
export function normalizeCallbackPort(raw) {
  const port = Number(raw) || 0;
  if (!port) return { port: DEFAULT_CALLBACK_PORT, ok: true };
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return { port, ok: false, message: "callback_port must be between 1024 and 65535." };
  }
  return { port, ok: true };
}

/** scope 表解析（oauth_admin.go:121-133，逐字：空列表回落到默认 scope）。 */
export function splitOauthScopes(csv) {
  const parts = String(csv == null ? "" : csv)
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : [DEFAULT_OIDC_SCOPE];
}

/** redirect_uri 固定回环（oauth_admin.go:302）：我们**不监听**这个端口。 */
export function loopbackRedirectUri(port) {
  return `http://127.0.0.1:${port}/oauth/callback`;
}

/* ══════════════════════════════════════════════════════════════
 * 账号 meta 的落盘形态（密钥保护）
 * ══════════════════════════════════════════════════════════════ */

/**
 * Quick 的 `clientSecret` 是**每账号动态注册**得到的长期主凭证（与 refresh_token
 * 同级：拿到它就能无限次换 token）。它必须与 loomy 的密码（meta.encPassword）
 * 同等保护 —— 用本机 keyring 的 AES-256-GCM 加密后再进 meta。
 *
 * 为什么不放进 `oauth`：本仓 oauth 载荷只有 accessToken / refreshToken 两个
 * 加密位（见 accounts/store.js::sealOAuth），clientSecret 没有对应槽位；
 * 而 meta 是明文 JSON，所以这里显式加密成 `meta.clientSecretSealed`。
 *
 * 兼容读取：`openClientSecret()` 先读 sealed，再回落到明文字段
 * （早期手工导入 / 参考实现 quick2api 的 accounts.json 导入都是明文），
 * 让两种来源都能续期。
 */
export const CLIENT_SECRET_SEALED_FIELD = "clientSecretSealed";

/** 明文 clientSecret → 加密串（空值返回 null，不写空字段）。 */
export function sealClientSecret(plain) {
  const text = String(plain || "");
  if (!text) return null;
  return encryptField(keyringKey(), text);
}

/**
 * 解出 clientSecret；没有 / 解不开返回空串。
 * 顺序：sealed → 明文 clientSecret（导入兼容）→ meta.amqClientSecret（历史拼写）。
 */
export function openClientSecret(meta) {
  const sealed = String(meta?.[CLIENT_SECRET_SEALED_FIELD] || "");
  if (sealed) {
    const plain = decryptField(keyringKey(), sealed);
    if (plain) return plain;
  }
  return String(meta?.clientSecret || meta?.amqClientSecret || "");
}

/**
 * 账号 meta 的落盘投影：把明文密钥换成 sealed，并剔除不该出现在 meta 的明文。
 *
 * 登录/导入两条路径都必须经这里，否则「面板导入 quick2api 的 accounts.json」
 * 会把明文 client_secret 写进 accounts.json（本批要防的正是这件事）。
 */
export function metaForStorage(meta) {
  const src = meta && typeof meta === "object" ? { ...meta } : {};
  const plain = String(src.clientSecret || src.amqClientSecret || "");
  delete src.clientSecret;
  delete src.amqClientSecret;
  if (plain) {
    const sealed = sealClientSecret(plain);
    if (sealed) src[CLIENT_SECRET_SEALED_FIELD] = sealed;
  }
  // 透传投影：除以下两类外，原样保留所有键 ——
  //   · 以 `_` 开头的内部键（如测试/临时字段）丢弃；
  //   · 明文的 clientSecret / amqClientSecret 换成密封的 clientSecretSealed。
  // 这里**不做**按渠道常量的白名单裁剪：平台自己会往 meta 里写运行时字段
  // （例如 gateway/upstream.js 的落盘冷却 meta.cooldownUntil），白名单会把
  // 它们静默丢掉。调用方（server/services/amazonquick-login-service.js）传进来的
  // 都是本仓代码自己构造的对象（登录会话字段 / parseQuickAccountsJson 的固定映射），
  // 不是外部 JSON 原样透传 —— 外部 JSON 的键只在 parseQuickAccountsJson 里按
  // 已知字段显式映射过一次（见该函数文件头）。
  const out = {};
  for (const key of Object.keys(src)) {
    if (!key || key.startsWith("_")) continue;
    out[key] = src[key];
  }
  return out;
}

/* ══════════════════════════════════════════════════════════════
 * quick2api accounts.json 导入（oauth_admin.go:549-617 + store.go:178-246 / :1076-1152）
 * ══════════════════════════════════════════════════════════════ */

/**
 * 解析 quick2api 的 accounts JSON（store.go:178-215，逐字）。
 *
 * 三种形态都接受：单账号对象 / 数组 / `{"accounts":[...]}` 包装。
 * 显式空列表（`[]` 或 `{"accounts":[]}`）返回 `{ accounts: [], explicitEmpty: true }`
 * —— 参考实现允许它，由调用方决定是否算错误（oauth_admin.go:572-575 报
 * `empty_accounts`）。
 *
 * 字段映射（snake_case → 本仓形状）：
 *   tenant_url → meta.tenantUrl     issuer_url → meta.issuerUrl
 *   region     → meta.region        client_id  → meta.clientId
 *   client_secret → meta.clientSecret（调用方随后 metaForStorage 加密）
 *   client_secret_expires_at → meta.clientSecretExpiresAt
 *   refresh_token_expiry     → meta.refreshTokenExpiry
 *   aws_account_id → meta.awsAccountId    external_id → meta.externalId
 *   email / display_name → 账号 label 与 meta
 *   access_token → 本仓 oauth.accessToken；refresh_token → oauth.refreshToken
 *   id → 账号 label 提示（本仓 id 由 accountId() 生成，不沿用外部 id）
 *
 * @returns {{accounts:Array<object>, explicitEmpty:boolean}}
 * @throws {Error} JSON 不合法 / 结构不认识
 */
export function parseQuickAccountsJson(rawPayload) {
  let data = rawPayload;
  if (typeof data === "string") {
    const text = data.trim();
    if (!text) throw new Error("accounts payload is empty");
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw new Error(`parse accounts JSON: ${err.message}`);
    }
  }
  let list = null;
  let explicitEmpty = false;
  if (Array.isArray(data)) {
    list = data;
    explicitEmpty = list.length === 0;
  } else if (isPlainObject(data)) {
    if (Object.hasOwn(data, "accounts")) {
      if (!Array.isArray(data.accounts)) throw new Error("parse accounts list: accounts 必须是数组");
      list = data.accounts;
      explicitEmpty = list.length === 0;
    } else if (data.tenant_url || data.tenantUrl || data.client_id || data.clientId) {
      list = [data];
    } else {
      throw new Error("no accounts configured in accounts payload");
    }
  } else {
    throw new Error("accounts payload 必须是对象或数组");
  }

  const accounts = [];
  const seen = new Set();
  // 参考实现的**第一道**去重是按 id（store.go::ParseAccountsJSONBytes :201-211：
  // 缺 id 时补 `account-<序号>`，同 id 直接报 duplicate account id）。
  // 本仓多出来的 ext:/tenant|clientId 那条是**有意为之**：参考实现那份 id 来自
  // 上游 accounts.json，而本仓 id 由 accountId() 生成、导入不沿用外部 id，
  // 光按 id 判重挡不住「同 external_id / 同 tenant+client」的重复导入。
  const seenIds = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    if (!raw || typeof raw !== "object") continue;
    const sourceId = String(raw.id ?? "").trim();
    const effectiveId = sourceId || `account-${i + 1}`;
    if (seenIds.has(effectiveId)) {
      throw new Error(`duplicate account id "${effectiveId}" in accounts payload`);
    }
    seenIds.add(effectiveId);
    const tenantUrl = String(raw.tenant_url ?? raw.tenantUrl ?? "").trim().replace(/\/+$/, "");
    if (!tenantUrl) {
      const idHint = String(raw.id ?? `account-${i + 1}`).trim() || `account-${i + 1}`;
      throw new Error(`account ${idHint} missing tenant_url`);
    }
    const accessToken = String(raw.access_token ?? raw.accessToken ?? "").trim();
    const refreshToken = String(raw.refresh_token ?? raw.refreshToken ?? "").trim();
    if (!accessToken && !refreshToken) {
      const idHint = String(raw.id ?? `account-${i + 1}`).trim() || `account-${i + 1}`;
      throw new Error(`Account ${idHint} missing access_token and refresh_token.`);
    }
    const clientId = String(raw.client_id ?? raw.clientId ?? "").trim();
    const clientSecret = String(raw.client_secret ?? raw.clientSecret ?? "").trim();
    const regionRaw = String(raw.region ?? "").trim();
    const email = String(raw.email ?? "").trim();
    const displayName = String(raw.display_name ?? raw.displayName ?? "").trim();
    const externalId = String(raw.external_id ?? raw.externalId ?? "").trim();
    const key = externalId ? `ext:${externalId}` : `${tenantUrl.toLowerCase()}|${clientId}`;
    if (seen.has(key)) throw new Error(`duplicate account in accounts payload（${key}）`);
    seen.add(key);
    accounts.push({
      sourceId: String(raw.id ?? "").trim(),
      accessToken,
      refreshToken,
      expiresIn: Number(raw.access_token_expiry ?? raw.accessTokenExpiry ?? 0) > 0
        ? Math.max(60, Number(raw.access_token_expiry ?? raw.accessTokenExpiry) - Math.floor(Date.now() / 1000))
        : 0,
      label: displayName || email || "",
      email,
      displayName,
      meta: {
        tenantUrl,
        issuerUrl: String(raw.issuer_url ?? raw.issuerUrl ?? "").trim().replace(/\/+$/, ""),
        region: regionRaw || inferRegion(tenantUrl, clientId),
        clientId,
        ...(clientSecret ? { clientSecret } : {}),
        ...(Number(raw.client_secret_expires_at) > 0 ? { clientSecretExpiresAt: Number(raw.client_secret_expires_at) } : {}),
        ...(Number(raw.refresh_token_expiry) > 0 ? { refreshTokenExpiry: Number(raw.refresh_token_expiry) } : {}),
        ...(externalId ? { externalId } : {}),
        ...(String(raw.aws_account_id ?? "").trim() ? { awsAccountId: String(raw.aws_account_id).trim() } : {}),
        ...(email ? { email } : {}),
        ...(displayName ? { displayName } : {}),
      },
    });
  }
  if (accounts.length === 0 && !explicitEmpty) {
    throw new Error("no accounts configured in accounts payload");
  }
  return { accounts, explicitEmpty };
}

/**
 * 一个 Quick 账号的去重键（store.go:1108-1116，逐字）。
 * 先 id，再 externalId + tenantUrl，最后 email（大小写不敏感）+ tenantUrl。
 * 本仓 id 是内部生成的，所以实际生效的是后两条 —— 与参考实现同样的优先级。
 */
export function matchesExistingAccount(existing, candidate) {
  if (!existing || !candidate) return false;
  const exMeta = existing.meta || {};
  const candMeta = candidate.meta || {};
  const tenant = (v) => String(v || "").trim().replace(/\/+$/, "").toLowerCase();
  if (candidate.sourceId && String(existing.id || "") === candidate.sourceId) return true;
  const candExt = String(candMeta.externalId || "").trim();
  if (candExt && String(exMeta.externalId || "").trim() === candExt
    && tenant(exMeta.tenantUrl) === tenant(candMeta.tenantUrl)) return true;
  const candEmail = String(candMeta.email || "").trim().toLowerCase();
  if (candEmail && String(exMeta.email || "").trim().toLowerCase() === candEmail
    && tenant(exMeta.tenantUrl) === tenant(candMeta.tenantUrl)) return true;
  return false;
}

/**
 * 把候选账号合并进现有列表（store.go:1090-1146，逐字语义）。
 *
 * 命中时（就地更新）：
 *   · 新登录没带 proxy / email / displayName / awsAccountId / externalId →
 *     保留旧的（不让一次空字段登录抹掉身份）
 *   · **oauth 一定整体替换**（新 token 是权威）
 * 未命中 → 追加。
 *
 * @returns {{accounts:Array<object>, added:string[], updated:string[], results:Array<{id:string, added:boolean}>}}
 *   results 与 incoming 同序，给出每条入参落到哪个账号 id（added / updated 只是 id 列表）。
 */
export function upsertQuickAccounts(existingAccounts, incoming, { makeId, proxyUrl = "" } = {}) {
  const accounts = Array.isArray(existingAccounts) ? existingAccounts : [];
  const added = [];
  const updated = [];
  /**
   * 每条入参与落盘记录的对应关系（按下标，与 incoming 同序）。
   * 导入路径靠它做「对缺 email 的账号回填身份」（oauth_admin.go:597-609）。
   */
  const results = [];
  for (const cand of incoming || []) {
    const hit = accounts.find((item) => matchesExistingAccount(item, cand));
    const incomingProxy = String(proxyUrl || "").trim();
    if (hit) {
      const prevMeta = hit.meta || {};
      const nextMeta = { ...prevMeta, ...(cand.meta || {}) };
      for (const key of ["email", "displayName", "awsAccountId", "externalId"]) {
        if (!String(nextMeta[key] || "").trim() && String(prevMeta[key] || "").trim()) {
          nextMeta[key] = prevMeta[key];
        }
      }
      if (!nextMeta[CLIENT_SECRET_SEALED_FIELD] && !nextMeta.clientSecret && prevMeta[CLIENT_SECRET_SEALED_FIELD]) {
        nextMeta[CLIENT_SECRET_SEALED_FIELD] = prevMeta[CLIENT_SECRET_SEALED_FIELD];
      }
      hit.meta = nextMeta;
      hit.oauth = cand.oauth;
      hit.status = "valid";
      delete hit.lastRefreshError;
      if (cand.label && !hit.label) hit.label = cand.label;
      if (incomingProxy && !hit.relayId) hit.relayId = cand.relayId ?? hit.relayId;
      hit.enabled = hit.enabled !== false;
      updated.push(hit.id);
      results.push({ id: hit.id, added: false });
      continue;
    }
    const record = {
      id: makeId ? makeId() : `acct-${randomHex(5)}`,
      provider: "amazonquick",
      label: String(cand.label || "").slice(0, 64),
      createdAt: new Date().toISOString(),
      oauth: cand.oauth,
      enabled: true,
      relayId: cand.relayId ?? null,
      relayIp: null,
      meta: cand.meta,
      lastUsage: null,
    };
    accounts.push(record);
    added.push(record.id);
    results.push({ id: record.id, added: true });
  }
  return { accounts, added, updated, results };
}

/** 身份回填（store.go:779-826 UpdateProfile）：只在字段真的变了才算改动。 */
export function applyIdentity(account, profile) {
  if (!account || !profile) return false;
  const pairs = [
    ["email", "email"],
    ["displayName", "displayName"],
    ["awsAccountId", "awsAccountId"],
    ["externalId", "externalId"],
  ];
  let changed = false;
  account.meta = { ...(account.meta || {}) };
  for (const [from, to] of pairs) {
    const value = String(profile[from] || "").trim();
    if (value && String(account.meta[to] || "") !== value) {
      account.meta[to] = value;
      changed = true;
    }
  }
  return changed;
}

/** 默认 surfaceType（参考 client.go:108-110 与 login.go）；单测/日志用。 */
export { DEFAULT_SURFACE_TYPE };
