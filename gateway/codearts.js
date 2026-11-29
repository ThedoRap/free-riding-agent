import { createHash, createHmac, randomBytes, randomUUID, webcrypto } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { loginExchangeErrorText } from "./login-error-text.js";
import { logWarn } from "./logbuf.js";
import { jwtExpSeconds } from "../util/token.js";

/**
 * CodeArts（华为云 AI 代码助手 / snap-access）上游适配器。
 * 上游实测 ：上游客户端（signer/credentials/dpop/oauth/refresh/
 * session/chat/stream_fault/models/balance/welfare），实测结论逐条摘自那边。
 *
 * 上游不是 OpenAI 协议转发就能吃的形状：
 * - 鉴权：一次 OAuth/PKCE + DPoP 登录换来的**临时** AK/SK/STS（约 24 小时），
 *   之后每个 API 请求用华为云 **SDK-HMAC-SHA256** 签名（含 X-Security-Token）。
 * - 会话：上游对**每账号只有 3 路并发**（第 4 路报 TM.00001041 HTTP 400）。
 *   对话前先 PUT chat-session/heartbeat?status=busy 登记一个自造的
 *   user-session-id，对话结束再 status=idle 注销。不做这套，连续快发两三个
 *   请求就会稳定撞上 400 ——「不实现就必踩」的坑。
 * - 业务失败**常常不体现在 HTTP 状态码上**：额度耗尽是 HTTP 200 的 SSE 里
 *   一帧 {"error_code":"InferHub.4291.200","error_msg":"insufficient quota"}。
 *   只看状态码就成了「成功但一个字没答」，换账号的降级链永远不会被触发。
 * - 模型 id **大小写敏感**（GLM-5.2 ≠ glm-5.2），客户端习惯写小写：解析层做
 *   大小写无关查找、发送用上游真名。
 */

const BASE_URL = "https://snap-access.cn-north-4.myhuaweicloud.com";
const BENEFIT_GATEWAY_URL = "https://opengw.developer.huaweicloud.com";
const CHAT_PATH = "/api/v2/chat/completions";
const HEARTBEAT_PATH = "/snap-manager/v1/chat-session/heartbeat";
const STATISTICS_PATH = "/snap-manager/v1/statistics/plugin";
const BENEFIT_BALANCE_PATH = "/api/v1/user/tokens/balance";
const BENEFIT_CLAIM_PATH = "/api/v1/benefit/claim";
const DELIVERY_PATH = "/v1/ops/delivery?channel=IDE";
const CLAIM_PATH = "/v1/ops/claim";
const CONFIRM_PATH = "/v1/ops/confirm";
// STS 令牌端点与授权页（两台不同主机）
const TOKEN_URL = "https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens";
const WEB_LOGIN_BASE = "https://codearts.huaweicloud.com";

/** 与官方扩展一致的固定 client_id。 */
const CLIENT_ID = "vscode-codebot";
const PLUGIN_NAME = "snap_vscode";
const PLUGIN_VERSION = "26.9.101";
const LANGUAGE = "en-us";
/** 上游只认这一种 challenge 方法名（**不是** OAuth 标准的 S256）。 */
const PKCE_METHOD = "SHA-256";
/** 凭据续期提前量（上游实测 onDemandRefreshLead；临时凭据寿命约 24 小时）。 */
const REFRESH_LEAD_MS = 15 * 60 * 1000;
/** 心跳续期间隔（上游实测 30 秒）。 */
const HEARTBEAT_INTERVAL_MS = 30_000;
/** 上游对输出上限（max_tokens / max_completion_tokens 取值）的硬顶（实测值，见下）。 */
const MAX_OUTPUT_TOKENS = 65_536;
/** 上游允许的 tools[].function.name 长度（字符数；实测 64 过 / 66 拒）。 */
const MAX_NAME_CHARS = 64;

// ---------------------------------------------------------------------------
// SDK-HMAC-SHA256 签名（signer.rs，逐字节对齐 Go 上游实测）
// ---------------------------------------------------------------------------

/**
 * 三条容易写错的细节（都是 401 级别的坑）：
 *   1. canonicalURI **强制补尾斜杠**：/api/v2/chat/completions 签的是
 *      /api/v2/chat/completions/。少这个斜杠上游直接 401。
 *   2. 未保留字符集是 **JS encodeURIComponent 的那一组**（-_.!~*'() 全保留），
 *      不是 RFC 3986 的 A-Za-z0-9-_.~ —— 上游实测 复刻的是官方扩展里的 JS 签名器。
 *   3. 参与签名的头集合 = 发出去的**全部**头（X-Sdk-Date / X-Security-Token /
 *      X-Domain-Id / 可选 Host 都在内），Authorization 本身不参与。
 * Node 侧 URL 由 URL 对象解析，pathname/search 均为已编码形态；本适配器的
 * 请求 URL 全部是 ASCII 字面常量 + encodeURIComponent 过的参数，规范化的
 * 「解码再重编」在此输入域下是恒等变换，直接使用原串。
 */
function canonicalUri(pathname) {
  const path = pathname && pathname.startsWith("/") ? pathname : `/${pathname || ""}`;
  return path.endsWith("/") ? path : `${path}/`;
}

/** Go net/url.ParseQuery 的逐对语义：& 切分、坏转义丢那一对、无 = 的键值为空。 */
function canonicalQueryString(search) {
  const raw = String(search || "").replace(/^\?/, "");
  if (!raw) return "";
  const pairs = [];
  for (const part of raw.split("&")) {
    if (!part || part.includes(";")) continue;
    const eq = part.indexOf("=");
    const key = eq >= 0 ? part.slice(0, eq) : part;
    const value = eq >= 0 ? part.slice(eq + 1) : "";
    try {
      pairs.push([decodeQueryComponent(key), decodeQueryComponent(value)]);
    } catch {
      // 键或值解不开就丢掉这一对，继续处理后面的
    }
  }
  if (pairs.length === 0) return "";
  pairs.sort((a, b) => {
    const ka = encodeComponent(a[0]);
    const kb = encodeComponent(b[0]);
    return ka === kb ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : ka < kb ? -1 : 1;
  });
  return pairs.map(([key, value]) => `${encodeComponent(key)}=${encodeComponent(value)}`).join("&");
}

function decodeQueryComponent(value) {
  // Go 语义：+ 是空格
  return decodeURIComponent(String(value).replace(/\+/g, "%20"));
}

/** JS encodeURIComponent 的未保留集（字母数字 + -_.!~*'()），大写十六进制；
 *  与上游实测 复刻的官方 JS 签名器同一口径。 */
const encodeComponent = encodeURIComponent;

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function hmacSha256Hex(key, message) {
  return createHmac("sha256", key).update(message).digest("hex");
}

/** X-Sdk-Date 的格式：UTC 的 yyyyMMddTHHmmssZ。 */
function sdkDateNow() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/**
 * 华为云 SDK-HMAC-SHA256 签名。返回**应当发出去**的头集合（入参头 + 注入项 + Authorization）。
 *
 * * headers 是调用方已经要发的头（不含 Authorization），全部参与签名。
 * * securityToken / domainId 为空时**完全不进**头集合（不是进一个空值），
 *   否则签名头集合与上游收到的不一致。
 * * includeHost 决定是否把 Host 纳入签名 —— 上游实测 只对某些上游开
 *   （福利网关与心跳要、snap-access 区域 API 不要），别统一。
 */
export function signRequest(method, url, headers, body, credential, { includeHost = false } = {}) {
  if (!credential.accessKeyId || !credential.secretAccessKey) {
    throw new Error("凭据不完整：access key 与 secret key 都得有");
  }
  const parsed = new URL(url);
  const items = new Map(); // 小写名 → [原始名, 值]，保插入顺序
  const set = (name, value) => items.set(name.toLowerCase(), [name, value]);
  for (const [name, value] of Object.entries(headers)) {
    if (value != null) set(name, String(value));
  }
  if (credential.securityToken) set("X-Security-Token", credential.securityToken);
  if (credential.domainId) set("X-Domain-Id", credential.domainId);
  if (!items.has("x-sdk-date")) set("X-Sdk-Date", sdkDateNow());
  if (includeHost && !items.has("host")) set("Host", parsed.host);
  const date = items.get("x-sdk-date")?.[1] || "";

  // 规范头视图：名字小写、值去空白、按名字排序
  const canonical = [...items.values()]
    .map(([name, value]) => [name.toLowerCase(), String(value).trim()])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const canonicalHeaders = canonical.map(([name, value]) => `${name}:${value}\n`).join("");
  const signedHeaders = canonical.map(([name]) => name).join(";");

  const carriesBody = ["PUT", "PATCH", "POST"].includes(method.toUpperCase());
  let payloadHash = sha256Hex(body || Buffer.alloc(0));
  const override = canonical.find(([name]) => name === "x-sdk-content-sha256");
  if (override && override[1]) payloadHash = override[1];
  else if (!carriesBody) payloadHash = sha256Hex(Buffer.alloc(0));

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri(parsed.pathname),
    canonicalQueryString(parsed.search),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const stringToSign = ["SDK-HMAC-SHA256", date, sha256Hex(Buffer.from(canonicalRequest, "utf8"))].join("\n");
  const signature = hmacSha256Hex(credential.secretAccessKey, stringToSign);
  const out = {};
  for (const [name, value] of items.values()) out[name] = value;
  out.Authorization = `SDK-HMAC-SHA256 Access=${credential.accessKeyId}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

/** 签名器只认它的四个字段（上游实测 signer_credential 的适配）。 */
function signingCredential(credential, { domainless = false } = {}) {
  return {
    accessKeyId: credential.accessKeyId,
    secretAccessKey: credential.secretAccessKey,
    securityToken: credential.securityToken,
    // 福利网关与目录的 domainless 调用：把 DomainId 清空后再签（上游实测 同款）
    domainId: domainless ? "" : credential.domainId || "",
  };
}

// ---------------------------------------------------------------------------
// DPoP proof（dpop.rs：RFC 9449，ES256 JWS，头部嵌公钥 JWK）
// ---------------------------------------------------------------------------

function base64UrlEncode(bytes) {
  return Buffer.from(bytes).toString("base64url");
}
function base64UrlDecode(value) {
  return Buffer.from(String(value), "base64url");
}

/**
 * 现签一份 DPoP proof。method 与 endpoint 必须与即将发出的请求**逐字**一致
 * （上游会比对，对不上就是 401）；htu 用完整地址。jti 用 32 字节随机 hex。
 */
async function dpopProof(privateJwk, publicJwk, method, endpoint) {
  const header = { alg: "ES256", typ: "dpop+jwt", jwk: publicJwk };
  const jti = randomBytes(32).toString("hex");
  const payload = { htm: method.toUpperCase(), htu: endpoint, iat: Math.floor(Date.now() / 1000), jti };
  const signingInput = `${base64UrlEncode(Buffer.from(JSON.stringify(header)))}.${base64UrlEncode(Buffer.from(JSON.stringify(payload)))}`;
  const key = await webcrypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: privateJwk.x, y: privateJwk.y, d: privateJwk.d },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  // 直接对 signingInput 签名：WebCrypto 的 ECDSA 会自己按 `hash` 做一次 SHA-256。
  // 旧实现先 `digest()` 再把摘要丢给 sign()，等于哈希了两遍，产出的签名
  // 谁都验不过 —— 线上表现就是
  //   STS5.1804 invalid DPoP proof: decode DPoP failed with jwk {...}
  // （公钥能解出来，但用它验签失败，所以错误看起来像「jwk 有问题」）。
  const signature = await webcrypto.subtle.sign(
    { name: "ECDSA", hash: { name: "SHA-256" } },
    key,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

/** 生成一对可直接落盘的 P-256 JWK（登录发起时用一次；私钥要跟着凭据存下来 ——
 *  续期时上游用 proof 头里的公钥验签，换一把就续不了）。 */
async function generateDpopKeyPair() {
  const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const priv = await webcrypto.subtle.exportKey("jwk", pair.privateKey);
  const pub = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  const clean = (jwk) => ({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y });
  return { private_key_jwk: { ...clean(priv), d: priv.d }, public_key_jwk: clean(pub) };
}

// ---------------------------------------------------------------------------
// 凭据（credentials.rs 的 Node 形态；存进账号 meta.codeartsCredential）
// ---------------------------------------------------------------------------

/** 能拿它去签上游请求吗（签名的两个必要材料，缺一不可）。 */
function credentialValid(credential) {
  return Boolean(credential?.accessKeyId && credential?.secretAccessKey);
}

/** 能拿它去续期吗 —— 续期要 refresh token **和** 当初那次登录的 PKCE verifier。 */
export function credentialCanRefresh(credential) {
  return Boolean(String(credential?.refreshToken || "").trim() && String(credential?.pkceVerifier || "").trim());
}

/** 到期时刻（毫秒）。解析不出来**不能**当成「还新鲜」：坏时间戳绝不能躲在缓存里。 */
function expiresAtMs(credential) {
  const text = String(credential?.expiresAt || "").trim();
  if (!text) return null;
  const time = new Date(text).getTime();
  return Number.isFinite(time) ? time : NaN;
}

/**
 * 是否需要续期。三条与上游实测 一致：没有 security token 的凭据不刷（它本来就
 * 不完整）；没有到期时间的不刷（无从判断，交给登录补全）；**解析不出来的当作要刷**。
 */
function needsRefresh(credential, leadMs = REFRESH_LEAD_MS) {
  if (!String(credential?.securityToken || "").trim() || !credentialValid(credential)) return false;
  if (!String(credential?.expiresAt || "").trim()) return false;
  const expiry = expiresAtMs(credential);
  if (Number.isNaN(expiry)) return true;
  return expiry <= Date.now() + leadMs;
}

// ---------------------------------------------------------------------------
// OAuth 令牌端点（oauth.rs：授权码换凭据 / refresh token 续凭据）
// ---------------------------------------------------------------------------

/** 表单字段编码：与 url.Values.Encode() 同口径（空格编码成 +）。 */
function formEncode(value) {
  let out = "";
  for (const byte of Buffer.from(String(value), "utf8")) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-_.~]/.test(ch)) out += ch;
    else if (ch === " ") out += "+";
    else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

async function tokenRequest(form, context) {
  const proof = await dpopProof(
    context.dpopPrivateKeyJwk,
    context.dpopPublicKeyJwk,
    "POST",
    TOKEN_URL
  );
  const body = form.map(([key, value]) => `${formEncode(key)}=${formEncode(value)}`).join("&");
  const res = await directFetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      DPoP: proof,
    },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) {
    // 4xx 是上游对**这次请求/这份凭据**的明确答复，原样透出（刷新令牌被拒就是
    // 400 STS5.1806，重试没有意义）；5xx 与网络类的才按 502。
    let detail = text.slice(0, 300);
    let upstreamCode = "";
    try {
      const json = JSON.parse(text);
      upstreamCode = String(json?.error_code || json?.error || "").trim();
      detail = json?.error_description || json?.error_msg || json?.error || json?.message || detail;
    } catch {
      // 保留截断原文
    }
    // ★ 登录修复批 L7：换码失败给用户一句人话，而不是把上游 JSON 原样拼进 toast
    //   （线上假回调实测就是「CodeArts 令牌请求被拒（HTTP 400）：{"error_code":"STS5.1805",…}」）。
    //   换码（authorization_code）与续期（refresh_token）分开措辞：续期被拒是
    //   「refresh_token 失效需重登」，换码被拒才是「授权码无效或已过期」。
    const grantType = (form || []).find(([k]) => k === "grant_type")?.[1] || "";
    if (grantType === "authorization_code") {
      logWarn("login", `CodeArts 换码被拒（原始报文：${text.slice(0, 400)}）`);
      throw new Error(loginExchangeErrorText("codearts", text));
    }
    const err = new Error(`CodeArts 令牌请求被拒（HTTP ${res.status}）：${detail}`);
    if (upstreamCode) err.upstreamCode = upstreamCode;
    err.httpStatus = res.status;
    throw err;
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("CodeArts 令牌响应不是合法 JSON");
  }
  // 上游把凭据放在 credentials 这一段里，字段名是 snake_case（别拉平了读）
  const credentials = payload?.credentials && typeof payload.credentials === "object" ? payload.credentials : payload;
  const read = (key) => String(credentials?.[key] ?? payload?.[key] ?? "").trim();
  const accessKeyId = read("access_key_id");
  const secretAccessKey = read("secret_access_key");
  const securityToken = read("security_token");
  const expiresAt = read("expiration");
  const refreshTokenValue = read("refresh_token");
  if (!accessKeyId || !secretAccessKey || !securityToken) {
    throw new Error("CodeArts 令牌响应缺少 access_key_id / secret_access_key / security_token");
  }
  // 没有 refresh token 的凭据**收下来就是死路一条**：到期后既刷不回也解释不了。
  // 上游实测 同样在这里拒（cred.RefreshToken == "" 直接失败）。
  if (!refreshTokenValue) {
    throw new Error("CodeArts 令牌响应没有 refresh token，该凭据无法续期，拒绝收下（请重新登录）");
  }
  return { accessKeyId, secretAccessKey, securityToken, expiresAt, refreshToken: refreshTokenValue };
}

/**
 * 用 refresh token 换一套新的临时 AK/SK/STS。
 * 上游可能轮换 refresh token（响应里给了就用新的）；同一个 refresh token 只能换
 * 一次，并发必须由调用方单飞（accounts/refresh.js 的 inFlight 表就是那个单飞）。
 */
export async function refreshCodeartsCredential(credential) {
  if (!credentialCanRefresh(credential)) {
    throw new Error("CodeArts 凭据缺少 refresh token 或 PKCE verifier，无法续期，请重新登录");
  }
  const rt = String(credential.refreshToken).trim();
  const rtExp = jwtExpSeconds(rt);
  if (rtExp > 0 && rtExp * 1000 <= Date.now()) {
    const expiredAt = new Date(rtExp * 1000).toISOString().slice(0, 16).replace("T", " ");
    const err = new Error(`CodeArts refresh_token 已于 ${expiredAt} UTC 过期（华为云 STS 刷新令牌最长有效期 30 天），需重新登录`);
    err.code = "credential_invalid";
    err.upstreamCode = "REFRESH_EXPIRED";
    throw err;
  }
  const context = {
    dpopPrivateKeyJwk: credential.dpopPrivateKeyJwk,
    dpopPublicKeyJwk: credential.dpopPublicKeyJwk,
  };
  const fresh = await tokenRequest(
    [
      ["client_id", CLIENT_ID],
      ["code_verifier", String(credential.pkceVerifier).trim()],
      ["grant_type", "refresh_token"],
      ["refresh_token", rt],
    ],
    context
  );
  // 续期响应不带身份信息（只有短期材料），身份从旧凭据继承下来，
  // 否则账号会在每次刷新后「失去」domain/user
  return {
    ...credential,
    accessKeyId: fresh.accessKeyId,
    secretAccessKey: fresh.secretAccessKey,
    securityToken: fresh.securityToken,
    expiresAt: fresh.expiresAt,
    refreshToken: fresh.refreshToken,
  };
}

/** accounts/refresh.js 的分派入口：返回 sealOAuth 认的形状；失败抛 credential_invalid。 */
export async function refreshCodearts(meta) {
  // 续期材料有两份副本：`oauth.accessToken` 载荷（{v:1,credential}，聊天路径
  // readCredential 认它）与 `meta.codeartsCredential`。**必须以载荷为准**——
  // 它才是 readCredential 用的那份；只读 meta 会在两份副本不一致时拿到**用过的**
  // 一次性 refresh token，上游回 STS5.1806（2026-10-27 线上实锤：载荷尾号
  // …NjTJ_O9P1GaY2qbg 是新的、meta 尾号 …MetF-sbTXMEBwjSQ 已被消费）。
  // 调用方若传了 meta.accessToken（upstream.js 的 refreshMeta 会带，
  // 其余分派点见 accounts/refresh.js 的说明）就优先解它。
  const stored = credentialFromMeta(meta);
  if (!stored) return null;
  try {
    const fresh = await refreshCodeartsCredential(stored);
    // expiresIn 必须由**上游给的到期时刻**算，不能写死 86400：临时凭据实测寿命
    // 不足 24 小时，写死会让面板显示「还剩 22 小时」而凭据其实早就死了
    // （2026-10-27 线上：真值 16:20Z 到期，面板却显示次日 14:28Z）。
    const expiry = new Date(String(fresh.expiresAt || "")).getTime();
    const expiresIn = Number.isFinite(expiry)
      ? Math.max(60, Math.floor((expiry - Date.now()) / 1000))
      : 3600;
    return {
      accessToken: JSON.stringify({ v: 1, credential: fresh }),
      refreshToken: meta.codeartsRefreshHandle || "codearts-oauth",
      expiresIn,
      // 新凭据整块回写 meta（applyRefreshResult 会把 oauth 与 meta 一起落）。
      metaPatch: { codeartsCredential: fresh },
    };
  } catch (err) {
    // refresh token 被上游吊销（一次性令牌换第二次必拒）或 30 天过期 → 凭证永久失效
    const message = err?.message || String(err);
    const upstreamCode = String(err?.upstreamCode || "");
    if (err?.code === "credential_invalid"
      || /STS5\.180[467]|invalid_grant|refresh[_ ]?token|refresh code/i.test(`${upstreamCode} ${message}`)) {
      const reason = /expired|已于 .* 过期/i.test(message)
        ? `CodeArts refresh_token 已过期（${message.slice(0, 120)}），需重新登录`
        : `CodeArts refresh_token 已失效（${message.slice(0, 120)}），需重新登录`;
      const wrapped = new Error(reason);
      wrapped.code = "credential_invalid";
      if (upstreamCode) wrapped.upstreamCode = upstreamCode;
      throw wrapped;
    }
    throw err;
  }
}

/**
 * 从续期调用方给的 meta 里取回凭据块，**载荷优先于 meta**。
 *
 * 优先顺序与 readCredential 一致（那才是聊天路径真正用的那份），否则两条路径
 * 会用不同的 refresh token，一次性令牌下必炸见 refreshCodearts 注释。
 */
function credentialFromMeta(meta) {
  const payload = String(meta?.accessToken || "");
  if (payload.startsWith("{")) {
    try {
      const parsed = JSON.parse(payload);
      if (parsed?.v === 1 && parsed.credential) return parsed.credential;
      if (parsed && typeof parsed === "object" && parsed.accessKeyId) return parsed;
    } catch {
      // 落到 meta 回退
    }
  }
  return meta?.codeartsCredential || null;
}

/**
 * 从账号的 accessToken 字段读回凭据。accessToken 载荷是 JSON({v:1, credential})
 * —— 临时 AK/SK/STS 是三段一体的短期材料，加上续期要用的 PKCE verifier 与
 * DPoP 私钥是一整块；少存一半，到期后就再也续不回来（见 credentials.rs 模块头）。
 * 读取端同时认 meta.codeartsCredential（载荷缺失时的回退）。
 */
export function readCredential(account) {
  const raw = String(account?.oauth?.accessToken || "");
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.v === 1 && parsed.credential) return parsed.credential;
    } catch {
      // 落到 meta 回退
    }
  }
  return account?.meta?.codeartsCredential || null;
}

// ---------------------------------------------------------------------------
// 会话心跳（session.rs）
// ---------------------------------------------------------------------------

/**
 * 抢一个上游会话（busy），返回注销函数（idle）。
 *
 * 五条从上游实测 原样搬来的规则：
 *   1. 周期性 busy 续期失败不能释放槽位：一次心跳超时≠对话结束，急着 idle 会把
 *      活着的对话踢掉。
 *   2. 首次 busy 非 200 也要注销刚生成的 id：传输失败可能发生在上游已经占槽之后。
 *   3. 只注销自己造的 id：自造 UUIDv4 去连字符形状（32 个十六进制字符）。
 *   4. idle 恰好一次，且在最后一次 busy 完成之后。
 *   5. 上游确认 = 200 且响应体是 {"status":"ok"}（别的字段再多也不算）。
 *
 * 另一个容易忽略的点：心跳请求的签名 **带 Host**（includeHost=true），
 * 与区域 API（不带）不同 —— 照上游实测 逐字搬，别「统一」掉。
 */
export async function beginChatSession(credential) {
  const id = randomUUID().replace(/-/g, "");
  // 心跳只带临时签名材料：refresh token / proof key 不进心跳（上游实测 同款；
  // 不带 domain_id ⇒ 不发 X-Domain-Id，签名覆盖的头集合才与官方心跳一致）
  const heartbeatCredential = {
    accessKeyId: credential.accessKeyId,
    secretAccessKey: credential.secretAccessKey,
    securityToken: credential.securityToken,
    domainId: "",
  };
  let lastBusyAt = 0;
  let busyInFlight = null;
  let stopped = false;

  const send = async (status) => {
    const traceId = randomUUID().replace(/-/g, "");
    const endpoint = `${BASE_URL}${HEARTBEAT_PATH}?status=${formEncode(status)}`;
    const headers = signRequest(
      "PUT",
      endpoint,
      {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Language": LANGUAGE,
        "x-client-type": "kernel",
        "user-session-id": id,
        "x-snap-traceid": traceId,
      },
      Buffer.from("{}"),
      heartbeatCredential,
      { includeHost: true }
    );
    const res = await directFetch(endpoint, {
      method: "PUT",
      headers,
      body: "{}",
      signal: AbortSignal.timeout(30_000),
    });
    const body = await res.text();
    if (res.status !== 200) {
      throw new Error(`CodeArts 会话心跳被拒（HTTP ${res.status}）：${body.slice(0, 200)}`);
    }
    let confirmed = false;
    try {
      confirmed = JSON.parse(body)?.status === "ok";
    } catch {
      confirmed = false;
    }
    if (!confirmed) throw new Error(`CodeArts 会话心跳未确认 ${status} 状态：${body.slice(0, 200)}`);
  };

  const busy = async () => {
    const run = send("busy").finally(() => {
      busyInFlight = null;
      lastBusyAt = Date.now();
    });
    busyInFlight = run;
    return run;
  };
  await busy();

  const ticker = setInterval(() => {
    // 规则 1：续期失败只记日志、不释放（不 idle）
    busyInFlight = busy().catch((err) => {
      console.error(`[codearts] 会话 busy 续期失败（槽位保留）：${err.message || err}`);
    });
  }, HEARTBEAT_INTERVAL_MS);
  ticker.unref?.();

  // 规则 4：idle 恰好一次，且在最后一次 busy 完成之后
  const stopped0 = async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(ticker);
    try {
      if (busyInFlight) await busyInFlight.catch(() => {});
    } finally {
      try {
        await send("idle");
      } catch (err) {
        console.error(`[codearts] 会话 idle 未确认：${err.message || err}`);
      }
    }
  };
  void lastBusyAt;
  return { id, stop: stopped0 };
}

// ---------------------------------------------------------------------------
// 请求体整形（chat.rs：思考预留 / 钳 max_tokens / 摘「关思考」/ 折 tool_choice / 丢历史思考）
// ---------------------------------------------------------------------------

/**
 * 思考模型的输出预算预留。
 *
 * 上游把 max_tokens 当「思考 + 正文」的总预算：始终思考的模型先花掉一段思考
 * 再写正文，客户端给小值（如 1024）时思考就花光了预算，收到的是**成功的空回答**
 * （finish_reason=length、content 空）。对策是**追加**预留而不是钳：客户端给了
 * 正整数且 < 1024 时抬到 原值 + 1024（只可能变大），缺省/非正整数原样透传。
 * 必须在 clampOutputTokens 之前跑（抬完再按 65536 硬顶钳）。
 */
function reserveForThinking(payload) {
  for (const key of ["max_tokens", "max_completion_tokens"]) {
    const value = payload?.[key];
    if (Number.isInteger(value) && value > 0 && value < 1024) {
      payload[key] = value + 1024;
    }
  }
}

/**
 * 出站请求体 max_tokens / max_completion_tokens 的上限归一。
 *
 * 上游行为（2026-10-09 实测，逐格结论）：这两个键的**取值**参与上游预校验：
 * 65536 放行、65537 起一律拒收，整条请求回
 * InferHub.001001005.400 The request param is invalid（不是截断、也不是部分失败）。
 * 三条「不是它」（都已排除）：与提示词长度无关、与模型无关（平台级校验）、
 * 与其它参数无关。目录里给 glm-5.3-flash 声明 maxOutputTokens 131072 甚至 393216，
 * **与实际执行的 65536 不符** —— 照声明钳等于没钳。
 *
 * 为什么必须修：ZCode 这类客户端按自己的上下文长度发 128000，原样透传时表现为
 * 「CodeArts 账号逐个 502、换号也没用」。**钳而不是删**：删等于让上游按默认档
 * 回答（通常几千），客户端「要长回答」的意图直接丢失。缺省时不注入、非整数形态
 * 不碰；两个键各判各的，只改客户端用了的那个键。
 */
function clampOutputTokens(payload) {
  for (const key of ["max_tokens", "max_completion_tokens"]) {
    const value = payload?.[key];
    if (Number.isInteger(value) && value > MAX_OUTPUT_TOKENS) {
      payload[key] = MAX_OUTPUT_TOKENS;
    }
  }
}

/**
 * 摘掉客户端请求体里表达「关闭思考」的键。**为什么**：「始终思考」的模型收到
 * reasoning_effort:"none" 会被上游整条拒掉（实测错误：
 * InferHub.malformed_json.400：该模型始终思考，不支持关闭思考；请使用 low、high 或 max）。
 * 只摘这几种（off/none、enable_thinking:false），low/medium/high/max 与
 * enable_thinking:true 都不该由网关替客户端做主；表外值也不摘 —— 摘掉等于把
 * 客户端的意图吞了。
 */
function dropThinkingOff(payload) {
  const dropped = [];
  for (const key of ["reasoning_effort", "reasoningEffort", "effort"]) {
    const value = String(payload?.[key] ?? "").toLowerCase();
    if (value === "off" || value === "none") {
      delete payload[key];
      dropped.push(key);
    }
  }
  if (payload?.enable_thinking === false) {
    delete payload.enable_thinking;
    dropped.push("enable_thinking");
  }
  return dropped;
}

/**
 * 出站前把**历史里的思考内容**丢掉。
 *
 * 实测上界在 6 MiB 附近（5,310,247 过 / 6,372,244 拒），而真实 agent 会话里
 * thinking 占 messages 内字节 **38–45%**：客户端每轮都把全部历史思考原样重放，
 * 而它对下游模型没有信息量 —— 那是上一个模型自己怎么想的，不是这个模型需要读的事实。
 * 只动 assistant、只动思考；消息条数一条不少（只减内容、不减轮次）。只剩思考的
 * 那条不删整条，改成空串内容：上游对「缺 assistant 轮」的容忍度没人保证，
 * 形状稳定比省一条更值。
 */
function stripHistoricalReasoning(payload) {
  let dropped = 0;
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  for (const message of messages) {
    if (message?.role !== "assistant") continue;
    for (const key of ["reasoning_content", "reasoning"]) {
      if (typeof message[key] === "string" && message[key]) {
        delete message[key];
        dropped += 1;
      }
    }
    if (Array.isArray(message?.content)) {
      const before = message.content.length;
      message.content = message.content.filter(
        (block) => !["thinking", "redacted_thinking"].includes(String(block?.type))
      );
      dropped += before - message.content.length;
      if (before !== message.content.length && message.content.length === 0) {
        message.content = ""; // 只剩思考的那条：留一个空串内容，别把整条消息删掉
      }
    }
  }
  return dropped;
}

/**
 * 强制某工具的 tool_choice 在本家发不出去（对象形态指名必 502，错误码
 * InferHub.001001005.400，**不是**名字超限的 001001017.413 —— 与名字长短无关），
 * 折成字符串 required，模型自己挑一个工具。字符串形态与未知对象形态一律不动。
 */
function foldForcedToolChoice(payload) {
  const choice = payload?.tool_choice;
  if (!choice || typeof choice !== "object" || Array.isArray(choice)) return false;
  if (choice.type !== "function") return false;
  const name = String(choice?.function?.name || "").trim();
  if (!name) return false;
  payload.tool_choice = "required";
  return true;
}

/** 上游对 tools[].function.name 的 64 字符硬限（超限报 InferHub.001001017.413，
 *  约零点三秒回，属于收请求前的预校验，不消耗产出）。真实撞上的形状就是 MCP
 *  插件名：mcp__plugin_android-emulator_android-emulator__ 光前缀就 47 字符。
 *  纯截断不安全：上游**不判重名**（两个同名函数也回 200），所以截短后补哈希后缀，
 *  并对客户端本来就有的名字一起查重。只改 tools 定义不改历史：messages 里
 *  assistant 的 tool_calls[].function.name 给 71 字符照样 200。 */
function shortenToolNames(payload) {
  const tools = Array.isArray(payload?.tools) ? payload.tools : null;
  if (!tools) return null;
  const taken = new Set(
    tools.map((tool) => String(tool?.function?.name || "")).filter((name) => name !== "")
  );
  const renamed = new Map(); // 原名 → 短名
  for (const tool of tools) {
    const fn = tool?.function;
    const original = String(fn?.name || "");
    if (!original || [...original].length <= MAX_NAME_CHARS) continue;
    let sent = null;
    for (const width of [7, 10, 14]) {
      const hash = createHash("sha1").update(original).digest("hex").slice(0, width);
      const prefix = [...original].slice(0, MAX_NAME_CHARS - hash.length - 1).join("");
      const candidate = `${prefix}_${hash}`;
      if (!taken.has(candidate)) {
        sent = candidate;
        break;
      }
    }
    if (!sent) continue;
    taken.add(sent);
    fn.name = sent;
    renamed.set(original, sent);
  }
  return renamed.size > 0 ? renamed : null;
}

/** 响应侧把短名换回原名（SSE 按行扫描；只有改过名才启用）。 */
function createNameRestorer(renamed) {
  if (!renamed) return null;
  return {
    fixText(text) {
      let out = text;
      for (const [original, sent] of renamed) {
        out = out.split(`"name":"${sent}"`).join(`"name":"${original}"`);
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// 流内错误信封（stream_fault.rs）
// ---------------------------------------------------------------------------

/** 这套信封里的「成功」码（大小写不敏感）：空或 0/0000/success 不算故障。 */
function isSuccessCode(code) {
  return ["0", "0000", "success"].includes(String(code || "").toLowerCase());
}

/** 一帧里带的答案内容；null / 空 / 只有 role 的 delta 都算「没内容」。
 *  规则 2：同一帧里只要带了任何答案，就绝不判故障 —— 丢内容比漏报一次故障更糟。 */
function deltaHasContent(delta) {
  if (!delta || typeof delta !== "object") return false;
  const content = delta.content;
  if (typeof content === "string" && content) return true;
  if (Array.isArray(content) && content.some((part) => typeof part?.text === "string" && part.text)) return true;
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content) return true;
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true;
  return false;
}

function choicesHaveContent(choices) {
  if (!Array.isArray(choices)) return false;
  for (const choice of choices) {
    if (deltaHasContent(choice?.delta) || deltaHasContent(choice?.message)) return true;
    if (typeof choice?.text === "string" && choice.text) return true;
  }
  return false;
}

/**
 * 一帧 SSE 数据 → 故障（或 null）。
 *
 * 上游把「福利额度用尽」这类失败塞在 HTTP 200 的 SSE 体里：流干净地开始、干净地
 * 结束，中间只有一帧 {"error_code":"InferHub.4291.200","error_msg":"insufficient quota"}。
 * 如果只看 HTTP 状态，这就成了「成功但一个字都没答」—— 跨账号降级链的触发条件
 * 完全依赖这里的分类。
 *
 * details[] 只取一条「短且不含冒号」的：实测里装的是 requestId:… / traceId:…
 * 这类 trace 装饰，会挤掉真正的消息；含冒号的一律跳过。error_msg 优先，取不到
 * 退到 error_code：尺寸那两道墙的标记恰好只写在 error_code 上
 * （PARSE_REQUEST_DATA_EXCEPTION），只看 error_msg 会整条丢掉。
 *
 * 分类：insufficient quota → 403（额度耗尽，换账号）；含 429 / rate limit /
 * too many → 429（限流）；其余 → 502。
 */
export function streamFrameFault(data) {
  const trimmed = String(data || "").trim();
  if (!trimmed || trimmed === "[DONE]") return null;
  let frame;
  try {
    frame = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!frame || typeof frame !== "object") return null;
  const code = String(frame.error_code ?? "").trim();
  if (!code || isSuccessCode(code)) return null;
  const text = String(frame.text ?? "").trim();
  const hasAnswer =
    deltaHasContent(frame.delta) ||
    choicesHaveContent(frame.choices) ||
    (text !== "" && text !== "[DONE]");
  if (hasAnswer) return null;

  let message = `上游报告 ${code}`;
  const detail = String(frame.error_msg ?? "").trim();
  if (detail) message += `：${detail}`;
  if (Array.isArray(frame.details)) {
    for (const item of frame.details) {
      const extra = ["error_msg", "error_code"]
        .map((key) => String(item?.[key] ?? "").trim())
        .find((value) => value !== "");
      if (!extra || message.includes(extra) || extra.includes(":")) continue;
      message += `（${extra}）`;
      break;
    }
  }
  // benefit 档案不存在（账号没在官方体系里注册过权益）。余额查询链路会自动补这条
  // 注册（claimBenefit 每次启动官方客户端都调），给一句「会自愈」的指引。
  if (message.toLowerCase().includes("benefit not found")) {
    message += "（该账号还没有福利档案，余额查询会自动向官方注册，稍等片刻重试即可）";
  }
  const lowered = message.toLowerCase();
  const status = lowered.includes("insufficient quota")
    ? 403
    : code.includes("429") || lowered.includes("rate limit") || lowered.includes("too many")
      ? 429
      : 502;
  return { code, message, status };
}

/** 流内故障 → 交给编排层的错误。403 是额度、429 是限流；换账号循环按状态码分流。 */
function faultToError(fault) {
  return errorResponse(fault.status, fault.message);
}

function errorResponse(status, message) {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// SSE 聚合（非流式：上游只有流式，读完再折叠）
// ---------------------------------------------------------------------------

function createAggregated() {
  return { content: "", reasoning: "", toolCalls: [], usage: null, finishReason: "", id: null, model: null };
}

function mergeChunk(aggregated, payload) {
  let chunk;
  try {
    chunk = JSON.parse(payload);
  } catch {
    return;
  }
  if (typeof chunk?.id === "string" && chunk.id) aggregated.id = chunk.id;
  if (typeof chunk?.model === "string" && chunk.model) aggregated.model = chunk.model;
  if (chunk?.usage && typeof chunk.usage === "object") aggregated.usage = chunk.usage;
  const choices = Array.isArray(chunk?.choices) ? chunk.choices : [];
  for (const choice of choices) {
    const delta = choice?.delta;
    if (delta && typeof delta === "object") {
      if (typeof delta.content === "string") aggregated.content += delta.content;
      if (typeof delta.reasoning_content === "string") aggregated.reasoning += delta.reasoning_content;
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          mergeToolCall(aggregated.toolCalls, call);
        }
      }
    }
    if (typeof choice?.finish_reason === "string" && choice.finish_reason) {
      aggregated.finishReason = choice.finish_reason;
    }
  }
}

/** 一次响应里最多接受多少个并行 tool_call：上游只要发一帧 {"index":4294967295}，
 *  「补齐到 index」的循环就会去分配四十亿个 JSON 值 —— 进程当场被 OOM killer
 *  带走。越界的分片丢掉而不是扩容。 */
const MAX_TOOL_CALLS = 64;

function mergeToolCall(calls, incoming) {
  const index = Number.isInteger(incoming?.index) && incoming.index >= 0 ? incoming.index : 0;
  if (index >= MAX_TOOL_CALLS) return;
  while (calls.length <= index) {
    calls.push({ index: calls.length, type: "function", function: { name: "", arguments: "" } });
  }
  const target = calls[index];
  if (typeof incoming?.id === "string" && incoming.id) target.id = incoming.id;
  if (typeof incoming?.type === "string" && incoming.type) target.type = incoming.type;
  const name = incoming?.function?.name;
  if (typeof name === "string" && name) target.function.name = name;
  if (typeof incoming?.function?.arguments === "string") {
    target.function.arguments += incoming.function.arguments;
  }
}

/**
 * 把一整段上游 SSE 体折叠成一条回答；同时把流内错误信封挖出来。
 * 返回 Err 的两种情形都要与「成功但空」区分开：流里带了错误信封 → 那个错误
 * （**这是换账号的唯一触发点**）；流干净结束但一个字都没有 → 空回答（502）。
 */
export function aggregateSse(bodyText, fallbackModel) {
  const aggregated = createAggregated();
  let seenDone = false;
  for (const line of String(bodyText).split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      seenDone = true;
      continue;
    }
    const fault = streamFrameFault(data);
    if (fault) return { error: fault };
    mergeChunk(aggregated, data);
  }
  // 只有 reasoning 也算有内容：max_tokens 给小值时上游会只吐思考段而正文为空，
  // 按正文判空就会把一次成功的回答报成「上游空回复」并触发没必要的换账号。
  const hasContent = aggregated.content || aggregated.reasoning || aggregated.toolCalls.length > 0;
  if (!hasContent) {
    return {
      empty: true,
      message: seenDone
        ? "CodeArts 上游流正常结束但没有返回任何内容"
        : "CodeArts 上游流意外中断且没有返回任何内容",
    };
  }
  const finishReason =
    aggregated.finishReason || (aggregated.toolCalls.length === 0 ? "stop" : "tool_calls");
  const message = { role: "assistant", content: aggregated.content };
  if (aggregated.reasoning) message.reasoning_content = aggregated.reasoning;
  if (aggregated.toolCalls.length > 0) message.tool_calls = aggregated.toolCalls;
  const body = {
    id: aggregated.id || `chatcmpl-codearts-${randomBytes(8).toString("hex")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: aggregated.model || fallbackModel,
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
  if (aggregated.usage) body.usage = aggregated.usage;
  return { body };
}

// ---------------------------------------------------------------------------
// 聊天入口
// ---------------------------------------------------------------------------

/**
 * 聊天转发：占会话槽 → 签名发送 → 首包门 → 透传 / 折叠。
 *
 * @param {object} opts
 * @param {object} opts.account 账号记录（凭据从 oauth.accessToken 载荷 / meta 读回）
 * @param {Buffer} opts.bodyBuffer 内部 OpenAI 形状的请求体
 * @param {string} opts.modelId 上游模型名（大小写敏感的真名，解析层负责归一）
 * @returns {Promise<Response>} OpenAI 格式的 SSE（或非 2xx 的错误 JSON）
 */
export async function callCodeartsChat({ account, bodyBuffer, modelId }) {
  const credential = readCredential(account);
  if (!credentialValid(credential)) {
    return errorResponse(502, "CodeArts 凭据不完整（缺 AK/SK），请重新登录或重新导入");
  }
  let payload;
  try {
    payload = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }

  // 出站整形（顺序有讲究：改名在前、其余折叠在后，都在签名之前 —— 签名覆盖的
  // 就是出门那串字节，少发的字节才算数。思考预留必须在钳上限之前）
  const restorer = createNameRestorer(shortenToolNames(payload));
  reserveForThinking(payload);
  clampOutputTokens(payload);
  payload.model = modelId;
  payload.stream = true;
  // 让上游在最后一帧带上 usage（不要求它就永远不会给）
  payload.stream_options = { include_usage: true };
  dropThinkingOff(payload);
  stripHistoricalReasoning(payload);
  foldForcedToolChoice(payload);

  // ① 会话：先抢上游会话（每账号 3 路并发），对话请求带同一个 User-Session-Id
  let session = null;
  try {
    session = await beginChatSession(credential);
  } catch (err) {
    return errorResponse(mapSessionStatus(err), err.message || "CodeArts 会话心跳失败");
  }

  try {
    const endpoint = `${BASE_URL}${CHAT_PATH}`;
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const headers = signRequest(
      "POST",
      endpoint,
      {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        client_version: `Vscode_${PLUGIN_VERSION}`,
        "Agent-Type": "ChatAgent",
        "X-Language": LANGUAGE,
        is_confidential: "false",
        "plugin-name": PLUGIN_NAME,
        "plugin-version": PLUGIN_VERSION,
        // 上游把模型名也当请求头（三个键都要，少一个都不行）
        "model-id": modelId,
        "model-name": modelId,
        "x-model-id": modelId,
        "User-Session-Id": session.id,
      },
      body,
      signingCredential(credential),
      { includeHost: false }
    );
    const res = await directFetch(endpoint, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(300_000),
    });

    // 非 2xx：原样带状态码透出（403 额度 / 429 限流由编排层按状态码冷却换号）
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 2000);
      await session.stop();
      return errorResponse(
        res.status,
        `CodeArts 上游返回 HTTP ${res.status}${text ? `：${text}` : ""}`
      );
    }

    // ② 首包门：一个字节都没下发之前就决定「交出去」还是「换账号」。
    //    体积墙正是从这里出去的（8 MB 那发在第一帧就是
    //    InferHub.001001005.400 / PARSE_REQUEST_DATA_EXCEPTION）。
    const head = await prefetchHead(res);
    if (head.fault) {
      await session.stop();
      return faultToError(head.fault);
    }
    if (head.empty) {
      await session.stop();
      return errorResponse(
        502,
        "CodeArts 上游流结束但未返回任何内容（空回答按失败处理，以便换账号重试）"
      );
    }

    // ③ 流式透传（上游已是 OpenAI chunk 形状），结束时释放会话（idle 必发）
    const stream = passthroughStream(head.reader, head.head, restorer, session);
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" },
    });
  } catch (err) {
    await session.stop();
    throw err;
  }
}

function mapSessionStatus(err) {
  const message = String(err?.message || err);
  const match = message.match(/HTTP (\d{3})/);
  if (match) {
    const status = Number(match[1]);
    // 本地满员/上游并发闸（TM.00001041 是 400）：请求级失败，不冷却账号
    if (status === 400 || status === 409) return 503;
    return status >= 400 && status < 500 ? status : 502;
  }
  return 502;
}

/** 首包门：逐块读，直到第一个「有内容」的帧。返回 { reader, head } 或 { fault } / { empty }。 */
async function prefetchHead(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const head = [];
  for (;;) {
    // 先看已缓冲的字节里有没有完整帧（一次 read 可能带来好几帧）
    let verdict = judgeHead(head);
    if (verdict !== "empty") return verdict?.fault ? { fault: verdict.fault } : { reader, head };
    const { value, done } = await reader.read();
    if (done) {
      // 流结束仍没有内容：先对尾部再判一次（最后一帧可能没有换行结尾）
      verdict = judgeHead(head);
      if (verdict?.fault) return { fault: verdict.fault };
      return { empty: true };
    }
    text += decoder.decode(value, { stream: true });
    let index;
    while ((index = text.indexOf("\n")) >= 0) {
      const line = text.slice(0, index).replace(/\r$/, "");
      text = text.slice(index + 1);
      if (line.startsWith("data:")) {
        head.push(line.slice(5).trim());
        verdict = judgeHead(head);
        if (verdict !== "empty") return verdict?.fault ? { fault: verdict.fault } : { reader, head };
      }
    }
  }
}

/** 首包门核心：判定能不能交给客户端。Answered / { fault } / empty 三态。 */
function judgeHead(dataFrames) {
  for (const data of dataFrames) {
    if (!data || data === "[DONE]") continue;
    const fault = streamFrameFault(data);
    if (fault) return { fault };
    const verdict = aggregateSse(`data: ${data}\n\n`, "");
    if (!verdict.error && !verdict.empty) return "answered";
  }
  return "empty";
}

/** 透传剩余流：usage 嗅探不需要（客户端拿到原样字节）；restorer 改过函数名才启用。 */
function passthroughStream(reader, headFrames, restorer, session) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      try {
        const headText = headFrames.map((data) => `data: ${data}\n\n`).join("");
        controller.enqueue(encoder.encode(restorer ? restorer.fixText(headText) : headText));
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          let text = decoder.decode(value, { stream: true });
          if (restorer) {
            // 按行还原（错误码/名字都在完整 JSON 帧里；半行留给下一轮）
            buffer += text;
            const lines = [];
            let index;
            while ((index = buffer.indexOf("\n")) >= 0) {
              lines.push(buffer.slice(0, index + 1));
              buffer = buffer.slice(index + 1);
            }
            text = lines.map((line) => (line.startsWith("data:") ? restorer.fixText(line) : line)).join("");
            controller.enqueue(encoder.encode(text));
          } else {
            controller.enqueue(encoder.encode(text));
          }
        }
        controller.close();
      } catch (err) {
        try {
          controller.error(err);
        } catch {
          // 下游已断开
        }
      } finally {
        // 客户端断开也会走到这里：idle 必发，否则上游槽位悬着
        await session.stop();
      }
    },
    cancel() {
      reader.cancel().catch(() => {});
      // cancel 路径同样要释放会话
      session.stop();
    },
  });
}

// ---------------------------------------------------------------------------
// 模型目录（models.rs：三源合并）
// ---------------------------------------------------------------------------

/**
 * 拉取目录：三个源合并成一份清单，**先 agent、再 builtin、最后 benefit**，
 * 按 id 先到先得。任何一个源失败都只记 warning 不中断 —— 目录是「能拿到多少算
 * 多少」；全部为空才判定失败。**绝不**塞静态兜底：trial 账号的 agent detail 会
 * 200 但完全没有 gpts.models，硬编码兜底会广告出一批「列出来但一调就 400」的
 * 幽灵模型。
 *
 *   1. agent：/v1/agent-center/agents/useragents 列出可见 agent（100/页），逐个
 *      detail?agent_id=… 取 gpts.models。这是账号**实际能用**的那批。
 *   2. builtin：/v1/model/builtin，**必须** Agent-Type: PromptCenter —— 换成别的
 *      agent 类型上游会给一份受限视图、看着像「这账号没有模型」。多模态模型只在
 *      这里出现，丢掉这个源等于丢多模态。
 *   3. benefit：另一台主机、另一套签名契约（**带 Host、不带 X-Domain-Id**）。
 *      {base}/v1/benefit-gateway-config 是总开关，开了才去
 *      {benefit_gateway_url}/api/v1/gateway/config 取模型。
 */
export async function codeartsCatalog(credential) {
  const warnings = [];
  const models = [];
  const seen = new Set();
  const push = (model) => {
    const lower = model.id.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    models.push(model);
  };

  // ── agent 源 ────────────────────────────────────────────────
  try {
    const ids = await fetchAgentIds(credential);
    for (const id of ids) {
      try {
        const body = await catalogGet(
          `${BASE_URL}/v1/agent-center/agents/detail?agent_id=${formEncode(id)}`,
          "AgentCenter",
          credential,
          false,
          false
        );
        for (const model of parseAgentDetail(body)) push(model);
      } catch (err) {
        warnings.push(`agent 目录 ${id}：${err.message || err}`);
      }
    }
  } catch (err) {
    warnings.push(`agent 列表：${err.message || err}`);
  }

  // ── builtin 源 ──────────────────────────────────────────────
  try {
    const body = await catalogGet(`${BASE_URL}/v1/model/builtin`, "PromptCenter", credential, false, false);
    for (const model of parseBuiltin(body)) push(model);
  } catch (err) {
    warnings.push(`builtin 目录：${err.message || err}`);
  }

  // ── benefit 源（总开关开了才取）────────────────────────────
  try {
    const gateBody = await catalogGet(
      `${BASE_URL}/v1/benefit-gateway-config`,
      "PromptCenter",
      credential,
      false,
      false
    );
    const gate = JSON.parse(gateBody);
    if (gate?.enabled === true) {
      // 福利网关的签名契约与区域 API 不同：带 Host、不带 X-Domain-Id
      const body = await catalogGet(
        `${BENEFIT_GATEWAY_URL}/api/v1/gateway/config`,
        "",
        credential,
        true,
        true
      );
      for (const model of parseBenefit(body)) push(model);
    }
  } catch (err) {
    warnings.push(`福利目录：${err.message || err}`);
  }

  if (models.length === 0) {
    throw new Error(warnings[0] || "该账号没有返回任何可用模型");
  }
  return { models, warnings };
}

/** 取第一个非空（trim 后）的字符串；全空则返回 ""。照抄上游实测 first_non_empty。
 *
 * ── 这个函数曾经**只有调用没有定义** ────────────────────────
 * agent 源（fetchAgentIds / parseAgentDetail）两处都在调它，但全仓没有定义 ——
 * 一执行就 `ReferenceError: firstNonEmpty is not defined`，被各自的 try/catch 吞成
 * 一条 warning。于是 agent 源**从来没能贡献过任何模型**，目录静默退化成只有
 * builtin 源；又因为整个 codeartsCatalog 此前根本没接线，这个错误一直没机会浮出来。
 * 接线后第一次线上跑就现形（warnings: ["agent 列表：firstNonEmpty is not defined"]）。
 */
function firstNonEmpty(values) {
  for (const value of Array.isArray(values) ? values : []) {
    const text = String(value ?? "").trim();
    if (text) return text;
  }
  return "";
}

/** agent id 列表（分页，照上游的 100/页、最多 100 页）。 */
async function fetchAgentIds(credential) {
  const PAGE = 100;
  const ids = [];
  for (let page = 0; page < 100; page++) {
    const query = `offset=${page * PAGE}&limit=${PAGE}&is_primary_agent=true&supported_client=VSCODE&min_compatible_plugin_version=${formEncode(PLUGIN_VERSION)}`;
    const body = await catalogGet(
      `${BASE_URL}/v1/agent-center/agents/useragents?${query}`,
      "AgentCenter",
      credential,
      false,
      false
    );
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      throw new Error("agent 列表响应不是合法 JSON");
    }
    const agents = Array.isArray(payload?.agents) ? payload.agents : [];
    if (agents.length === 0 && page === 0) {
      throw new Error("agent 列表响应没有 agents 数组");
    }
    for (const agent of agents) {
      const id = firstNonEmpty([agent?.agent_id, agent?.original_id]);
      if (id && !ids.includes(id)) ids.push(id);
    }
    if (agents.length < PAGE) break;
  }
  return ids;
}

/** 一次签名 GET（目录类请求都是 GET + 空体）。 */
async function catalogGet(url, agentType, credential, hostSigned, domainless) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-Language": LANGUAGE,
    "plugin-name": PLUGIN_NAME,
    "plugin-version": PLUGIN_VERSION,
    client_version: `Vscode_${PLUGIN_VERSION}`,
    is_confidential: "false",
  };
  if (agentType) headers["Agent-Type"] = agentType;
  const signed = signRequest("GET", url, headers, Buffer.alloc(0), signingCredential(credential, { domainless }), {
    includeHost: hostSigned,
  });
  const res = await directFetch(url, { headers: signed, signal: AbortSignal.timeout(30_000) });
  const body = await res.text();
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  return body;
}

/** agent detail 的 gpts.models：enabled 显式 false 跳过；**display_enabled 缺失也算
 *  不可见**（display_enabled == nil → skip）—— 实测 trial 账号的 detail 就长这样。 */
function parseAgentDetail(body) {
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("agent detail 不是合法 JSON");
  }
  const entries = Array.isArray(payload?.gpts?.models) ? payload.gpts.models : [];
  const models = [];
  for (const entry of entries) {
    const parameters = entry?.model_parameters && typeof entry.model_parameters === "object" ? entry.model_parameters : {};
    if (parameters.enabled === false) continue;
    if (parameters.display_enabled !== true) continue;
    // 扩展把 model_parameters 摊在 model_alias 上，所以嵌套的 model_id 优先
    const id = firstNonEmpty([parameters.model_id, entry?.model_alias, entry?.model_id]);
    if (!id) continue;
    const name = String(entry?.model_name || "") || id;
    models.push({
      id,
      name,
      source: "agent",
      benefit: false,
      supportsImages: parameters.supports_images === true,
      contextWindow: Number(parameters.context_window) || 0,
      maxOutputTokens: cappedOutput(parameters.max_tokens),
      credits: creditDisplayOf(entry),
      rateMultiplier: creditRateOf(entry),
    });
  }
  return models;
}

/** builtin 清单：enable 显式 false 跳过。 */
function parseBuiltin(body) {
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("builtin 目录不是合法 JSON");
  }
  const entries = Array.isArray(payload?.builtinModels) ? payload.builtinModels : [];
  const models = [];
  for (const entry of entries) {
    if (entry?.enable === false) continue;
    const id = String(entry?.model_id || entry?.model_name || "").trim();
    if (!id) continue;
    const name = String(entry?.model_name || "") || id;
    models.push({
      id,
      name,
      source: "builtin",
      benefit: false,
      supportsImages: entry?.supports_images === true,
      contextWindow: Number(entry?.context_window) || 0,
      maxOutputTokens: cappedOutput(entry?.max_tokens),
      credits: creditDisplayOf(entry),
      rateMultiplier: creditRateOf(entry),
    });
  }
  return models;
}

/** 福利网关的 result.models：成功判定看 **envelope 的 error_code == "0000"**，
 *  不是 HTTP 状态 —— 这个网关会把失败塞在 200 的体里。按 sort 稳定排序。 */
function parseBenefit(body) {
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("福利目录不是合法 JSON");
  }
  const code = String(payload?.error_code ?? "");
  if (code !== "0000") throw new Error(`福利目录未成功（error_code=${JSON.stringify(code)}）`);
  const entries = Array.isArray(payload?.result?.models) ? payload.result.models.slice() : [];
  entries.sort((a, b) => (Number(a?.sort) || 0) - (Number(b?.sort) || 0));
  const models = [];
  for (const entry of entries) {
    const id = String(entry?.model_id || "").trim();
    if (!id) continue;
    const name = String(entry?.model_name || "") || id;
    models.push({
      id,
      name,
      source: "benefit",
      benefit: true,
      supportsImages: false,
      contextWindow: Number(entry?.context_window) || 0,
      maxOutputTokens: cappedOutput(entry?.max_tokens),
      // 福利网关的条目没有 credit（实测三个源里只有 agent 与 builtin 带）
      credits: "",
    });
  }
  if (models.length === 0) throw new Error("福利网关没有返回任何模型");
  return models;
}

/** 目录自述的 max_tokens 不能当请求上限用：实测硬上限是 65536（65537 起回
 *  InferHub.001001005.400），而目录里 GLM-5.2 写着 131072、deepseek-v4.1-flash
 *  写着 384000。出口先夹一遍。0 表示目录没给，原样留着：不知道就不编一个数。 */
function cappedOutput(declared) {
  const value = Number(declared) || 0;
  return value <= 0 ? value : Math.min(value, MAX_OUTPUT_TOKENS);
}

/**
 * credit[] → 倍率（**数值**，给面板倍率列用）。
 *
 * 上游按**输入长度分档**给多条（实测同一模型有 input_from:0..32000 与
 * 32001..∞ 两条，-1 是「无上限」），倍率列只有一格，所以取**基础档**
 * （input_from == 0）那一条 —— 与官网徽章一致。
 *
 * ── 为什么取 `ratio` 而不是 `ratio_display` ──────────────────
 * 两个字段量纲不同（同一份 fixture：ratio=0.05、ratio_display="0.7x"）。面板倍率列
 * 要的是**可比数值**（rateMultiplier），所以这里解析 `ratio`；`ratio_display` 只在
 * ratio 缺失时兜底（取前导数字）。此前只留了 display 文案、没有数值，于是 CodeArts
 * 在倍率列恒显示「倍率未公布」——上游其实给了。
 *
 * status 显式非 "0" 的档跳过。
 */
function creditRateOf(entry) {
  const tiers = Array.isArray(entry?.credit) ? entry.credit : null;
  if (!tiers) return undefined;
  let fallback;
  for (const tier of tiers) {
    const status = String(tier?.status ?? "0").trim();
    if (status !== "0") continue;
    const rate = parseCreditRate(tier);
    if (rate == null) continue;
    if (Number(tier?.input_from) === 0) return rate;
    if (fallback == null) fallback = rate;
  }
  return fallback;
}

/** 单档倍率：优先 `ratio` 数值，缺失时从 `ratio_display`（"0.7x"）取前导数字。 */
function parseCreditRate(tier) {
  const ratio = Number(tier?.ratio);
  if (Number.isFinite(ratio)) return ratio;
  const display = String(tier?.ratio_display ?? "").trim();
  const match = display.match(/^-?\d+(\.\d+)?/);
  if (!match) return undefined;
  const value = Number(match[0]);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * credit[] → 倍率文案（ratio_display）。保留给调试/展示用（比如需要原文 "0.7x"）。
 */
function creditDisplayOf(entry) {
  const tiers = Array.isArray(entry?.credit) ? entry.credit : null;
  if (!tiers) return "";
  let fallback = "";
  for (const tier of tiers) {
    const status = String(tier?.status ?? "0").trim();
    if (status !== "0") continue;
    const display = String(tier?.ratio_display ?? "");
    if (!display) continue;
    if (Number(tier?.input_from) === 0) return display;
    if (!fallback) fallback = display;
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// 余额（balance.rs：订阅统计 + 福利网关两份账）
// ---------------------------------------------------------------------------

/**
 * 余额查询 = 并发打两个网关。为什么必须读两处：订阅统计只报**付费套餐**那几个
 * 计量表；限时福利池由另一个网关记账。只读一处 = 显示一个假「还有额度」
 * （福利模型可以因为额度耗尽报 insufficient quota，而面板上每个计量表都是 0）。
 *
 * 三个哨兵值（照实翻而不是顺手美化）：
 *   - limit <= 0 表示**该维度无上限**，剩余量给 -1，不是「耗尽」；
 *   - 用量超过上限时如实报大于 100%；
 *   - 计量表行的 show:false 是上游「这行别显示」的指令，跳过。
 */
export function codeartsQuotaRows(meter, resetAt = null) {
  const label = METER_LABELS[meter.name] || meter.name;
  const quotas = {};
  const hasCredit = meter.creditRemaining != null && meter.creditTotal != null;
  const tokenLabel = hasCredit ? `${label}（token）` : label;
  if (meter.usedPercent != null) {
    quotas[tokenLabel] = {
      used: meter.usedPercent,
      total: 100,
      percent: true,
      resetAt,
    };
  } else if (meter.allowanceTokens > 0) {
    quotas[tokenLabel] = {
      used: meter.usedTokens,
      total: meter.allowanceTokens,
      resetAt,
    };
  }
  if (hasCredit) {
    quotas[label] = {
      used: meter.creditUsed ?? Math.max(0, meter.creditTotal - meter.creditRemaining),
      total: meter.creditTotal,
      balance: meter.creditRemaining,
      resetAt,
    };
  }
  return quotas;
}

export async function codeartsBalance(account, credential) {
  const [statistics, benefit] = await Promise.all([
    fetchStatistics(credential).catch((err) => ({ error: err.message || String(err) })),
    fetchBenefitBalance(credential).catch((err) => ({ error: err.message || String(err) })),
  ]);

  const quotas = {};
  const wallets = [];
  let plan = "CodeArts";
  let note = "";

  if (statistics && !statistics.error) {
    if (statistics.planName) plan = statistics.planName;
    for (const meter of statistics.meters) {
      const label = METER_LABELS[meter.name] || meter.name;
      Object.assign(quotas, codeartsQuotaRows(meter, statistics.resetDate || null));
      if (meter.creditRemaining != null && meter.creditTotal != null) {
        wallets.push(`${label}：剩 ${meter.creditRemaining} / ${meter.creditTotal} 积分`);
      } else if (meter.allowanceTokens > 1) {
        wallets.push(
          `${label}：已用 ${meter.usedTokens} / ${meter.allowanceTokens} token${meter.usedPercent != null ? `（${meter.usedPercent}%）` : ""}`
        );
      } else if (meter.usedTokens > 0) {
        wallets.push(`${label}：已用 ${meter.usedTokens} token`);
      }
    }
  } else if (statistics?.error) {
    note = `订阅统计未读到：${statistics.error}`;
  }

  if (benefit && !benefit.error && benefit.absent !== true) {
    const dailyLeft = benefit.dailyTokenLimit - benefit.dailyTokensUsed;
    quotas["福利池（今日）"] = {
      used: benefit.dailyTokensUsed,
      total: benefit.dailyTokenLimit > 0 ? benefit.dailyTokenLimit : null,
      resetAt: null,
    };
    wallets.push(
      `福利池：今日已用 ${benefit.dailyTokensUsed}${benefit.dailyTokenLimit > 0 ? ` / ${benefit.dailyTokenLimit}` : "（无上限）"}`
    );
    if (benefit.totalBalance > 0) {
      quotas["福利池余额"] = { used: 0, total: benefit.totalBalance, resetAt: null };
      wallets.push(`福利池余额：${benefit.totalBalance} token`);
    }
    void dailyLeft;
  } else if (benefit?.absent === true) {
    // 上游明说「该账号没有福利数据」：与「查询失败」分开，不当错误渲染
    note = note ? `${note}；福利池：该账号暂无福利数据` : "福利池：该账号暂无福利数据";
  } else if (benefit?.error) {
    note = note ? `${note}；福利池未读到：${benefit.error}` : `福利池未读到：${benefit.error}`;
  }

  return {
    plan,
    credits: null, // 两家口径不同（积分 vs token），不加在一起误导
    quotas,
    note: note || wallets.join("；") || undefined,
    detail: { statistics, benefit },
  };
}

const METER_LABELS = {
  // 计量表的中文标签 —— 逐字照上游实测 那张表（quota.go 的 quotaMeterLabels）。
  // 这类对照表只能抄，不能推：第一版按「指标名大概长什么样」写三条全是死码，
  // 真跑一次统计接口才发现上游给的是 usageTokenChatMessages 那一族名字。
  usageDataCodeCompletions: "代码补全额度",
  usageDataChatMessages: "对话消息额度",
  usageTokenChatMessages: "对话 token 额度",
  usageTotalPackageCredit: "套餐积分",
  usageBasicPackageCredit: "基础包积分",
  usageOnDemandPackageCredit: "按需付费积分",
  usageBonusPackageCredit: "赠送积分",
};

/** 订阅统计的四件套（上游实测 逐字一致：多一项签名串就不同）。 */
function statisticsHeaders() {
  return {
    Accept: "application/json",
    "X-Language": LANGUAGE,
    "plugin-name": PLUGIN_NAME,
    "plugin-version": PLUGIN_VERSION,
  };
}

async function fetchStatistics(credential) {
  const url = `${BASE_URL}${STATISTICS_PATH}`;
  const signed = signRequest("GET", url, statisticsHeaders(), Buffer.alloc(0), signingCredential(credential), {
    includeHost: false,
  });
  const res = await directFetch(url, { headers: signed, signal: AbortSignal.timeout(20_000) });
  const body = await res.text();
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("统计响应不是合法 JSON");
  }
  const meters = [];
  for (const metric of Array.isArray(payload?.metrics) ? payload.metrics : []) {
    const name = String(metric?.name || "").trim();
    // show:false 是上游「这行别显示」的指令（退役指标带着 value:-1 走这条路）
    if (!name || metric?.show !== true) continue;
    const meter = {
      name,
      usedTokens: Number(metric?.usage_token_num) || 0,
      allowanceTokens: Number(metric?.package_token_amount) || 0,
      creditTotal: numOrNull(metric?.package_credit_amount),
      creditUsed: numOrNull(metric?.package_credit_used),
      creditRemaining: numOrNull(metric?.package_credit_remain),
      usedPercent: null,
    };
    if (metric?.value != null) {
      const value = Number(metric.value);
      // 只有 >= 0 才收（-1 是「不适用」的哨兵）
      if (Number.isFinite(value) && value >= 0) meter.usedPercent = value;
    }
    const empty =
      meter.usedPercent == null &&
      meter.usedTokens === 0 &&
      meter.allowanceTokens === 0 &&
      meter.creditTotal == null &&
      meter.creditRemaining == null;
    if (empty) continue;
    meters.push(meter);
  }
  const pkg = payload?.package && typeof payload.package === "object" ? payload.package : null;
  return {
    resetDate: String(payload?.end_date || ""),
    plan: String(pkg?.spec_code || ""),
    planName: String(pkg?.package_name_en || pkg?.package_name_cn || ""),
    meters,
  };
}

function numOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 读福利池余额。签名口径与区域 API **不同**：带 Host、**不带 X-Domain-Id**
 * （上游实测 把 DomainID 清空后再签）。成功判据看 envelope 的 error_code == "0000"。
 *
 * 返回 { absent: true } = 上游明说「该账号没有福利数据」（HTTP 200 +
 * {"error_code":"4004","error_msg":"benefit not found"}，实测 Free 套餐账号），
 * 与「读取失败」分开。码与文案**都**命中才算，避免 4004 将来承载别的语义时被误判。
 */
async function fetchBenefitBalance(credential) {
  const url = `${BENEFIT_GATEWAY_URL}${BENEFIT_BALANCE_PATH}`;
  const signed = signRequest("GET", url, statisticsHeaders(), Buffer.alloc(0), signingCredential(credential, { domainless: true }), {
    includeHost: true,
  });
  const res = await directFetch(url, { headers: signed, signal: AbortSignal.timeout(20_000) });
  const body = await res.text();
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("福利余额响应不是合法 JSON");
  }
  const code = String(payload?.error_code ?? "");
  if (code !== "0000") {
    const message = String(payload?.error_msg ?? "");
    if (code === "4004" && message.toLowerCase().includes("benefit not found")) {
      return { absent: true };
    }
    throw new Error(`福利余额返回 ${code}：${message.slice(0, 120)}`);
  }
  const result = payload?.result;
  if (!result || typeof result !== "object") throw new Error("福利余额响应没有 result");
  return {
    channel: String(result.channel || ""),
    dailyTokenLimit: Number(result.daily_token_limit) || 0,
    dailyTokensUsed: Number(result.daily_tokens_used) || 0,
    monthlyTokenLimit: Number(result.monthly_token_limit) || 0,
    monthlyTokensUsed: Number(result.monthly_tokens_used) || 0,
    totalBalance: Number(result.total_balance) || 0,
  };
}

/**
 * benefit 档案的领取/注册（POST {gateway}/api/v1/benefit/claim，空 body）。
 * 与官方 BenefitService 的 claimBenefit 逐字同源（头集合：X-Security-Token、
 * Agent-Type: PromptCenter、Content-Type、X-Language —— 官方只在这条上给过实证；
 * 余额那条维持实测通过的统计四件套，两套头各按各的证据，别顺手统一）。
 *
 * 为什么必须有它：InferHub 的聊天计费、福利池余额都挂在 opengw 的 benefit 记录上，
 * 而这条记录**不是开账号就有的** —— 没走过这一步的账号聊天直接被 InferHub 以
 * InferHub.4004.200: benefit not found 拒答（2026-10-09 实测：官方客户端登录用
 * 一下就恢复）。**幂等**：官方每次启动、每次选中免费模型都调它，重复调用的返回
 * 只有「已存在」与「新建档」两种措辞。
 */
export async function claimBenefit(credential) {
  const url = `${BENEFIT_GATEWAY_URL}${BENEFIT_CLAIM_PATH}`;
  const headers = {
    // 照官方 BenefitService 的 claimBenefit 逐字抄
    ...(credential.securityToken ? { "X-Security-Token": credential.securityToken } : {}),
    "Agent-Type": "PromptCenter",
    "Content-Type": "application/json",
    "X-Language": LANGUAGE,
  };
  const signed = signRequest("POST", url, headers, Buffer.from("{}"), signingCredential(credential, { domainless: true }), {
    includeHost: true,
  });
  const res = await directFetch(url, {
    method: "POST",
    headers: signed,
    body: "{}",
    signal: AbortSignal.timeout(20_000),
  });
  const body = await res.text();
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("benefit 领取响应不是合法 JSON");
  }
  // 成功判据与余额同一家：看 envelope 的 error_code == "0000"（HTTP 一律 200）
  if (String(payload?.error_code ?? "") !== "0000") {
    throw new Error(`benefit 领取返回 ${payload?.error_code}：${String(payload?.error_msg || "").slice(0, 120)}`);
  }
  return true;
}

/**
 * 余额查询的完整入口：查到「无档案」（4004）时自动补一次 claim 再重查 ——
 * 新账号在一次余额查询内自愈，不用再靠官方客户端「渡」一次。
 */
export async function codeartsBalanceWithHeal(account, credential) {
  let result = await codeartsBalance(account, credential);
  const benefit = result.detail?.benefit;
  if (benefit?.absent === true) {
    try {
      await claimBenefit(credential);
      result = await codeartsBalance(account, credential);
    } catch {
      // 自愈失败不影响第一份账的展示
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// 每日福利领取（welfare.rs：delivery → claim → confirm → 回读确认）
// ---------------------------------------------------------------------------

/**
 * 这不是「签到」，形状差得很远：本家是**运营活动交付**。三个接口、两套状态、
 * 一个幂等键。claim 与 confirm 都只回 code:0，那是「请求受理了」，不是「到账了」
 * —— 把受理当成功 = 面板显示一个没发生的领取。所以必须回读 delivery 二次确认。
 *
 * ops 头集合只有三项（Content-Type / Agent-Type: PromptCenter / X-Language），
 * 与目录、统计都不同；区域 API 的签名**不带 Host**，别统一。
 */
async function welfareRequest(path, method, body, credential) {
  const url = `${BASE_URL}${path}`;
  const payload = body != null ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0);
  const headers = signRequest(
    method,
    url,
    {
      "Content-Type": "application/json",
      "Agent-Type": "PromptCenter",
      "X-Language": LANGUAGE,
    },
    payload,
    signingCredential(credential),
    { includeHost: false }
  );
  const res = await directFetch(url, {
    method,
    headers,
    ...(method === "POST" ? { body: new Uint8Array(payload) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (res.status !== 200) {
    throw new Error(`CodeArts 活动接口返回 HTTP ${res.status}：${text.slice(0, 200)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("CodeArts 活动接口响应不是合法 JSON，未记录为已领取");
  }
  // code 缺失与 code != 0 同罪：没确认成功就不能记为已领取
  if (Number(parsed?.code) !== 0) {
    throw new Error(`CodeArts 活动接口未确认成功（需要 code=0，实际 ${JSON.stringify(parsed?.code ?? null)}），未记录为已领取`);
  }
  return parsed?.data ?? null;
}

function parseDelivery(data) {
  const items = Array.isArray(data?.items) ? data.items : null;
  if (!items) {
    // 缺少 items 判失败（而不是当「今天没活动」）：上游换了形状时把「读不懂」
    // 显示成「没有活动」，用户会以为资格被取消了
    throw new Error("CodeArts 活动列表响应缺少 items");
  }
  return items.map((item) => ({
    id: item?.campaignId ?? null,
    key: item?.campaignId != null ? String(item.campaignId).trim() : "",
    kind: String(item?.type || ""),
    title: String(item?.title || ""),
    claimable: item?.claimable === true,
    status: String(item?.status || ""),
    benefitAmount: Number(item?.benefitAmount) || 0,
    benefitUnit: String(item?.benefitUnit || ""),
  }));
}

const campaignKey = (id) => (id != null ? String(id).trim() : "");

const isConfirmed = (item) => !item.claimable && (item.status === "CONFIRMED" || item.status === "CONSUMED");
/** 属于**可自动领**的那一类：每日登录送积分。注册礼 / 学生礼 / 邀请礼都故意不
 *  自动领 —— 它们是一次性奖励，自动领等于替用户做决定。 */
const isDailyLoginCredit = (item) => item.kind === "USER_LOGIN" && item.benefitUnit === "CREDIT" && item.key !== "";
const hasWork = (item) => item.claimable || item.status === "CLAIMED";

/** 北京时间意义上的「今天」（YYYY-MM-DD）。活动周期是北京时间零点，网关跑在
 *  UTC 容器里时，「今天」也必须仍然是北京的那个（跟着机器时区走会让零点提前 8 小时）。 */
function beijingToday(now = Date.now()) {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * 每日福利任务：读活动列表 → 挑「该自动领的」逐个 claim → confirm → 回读确认。
 *
 * 「暂无可领取活动」是中性未领取，不是失败：任务层按 status=no-activity 报告，
 * 定时链稍后会再试。领取到账的是**套餐赠送积分**，不增加福利模型的 token 池
 * （两个账户各记各的）—— 面板文案必须照实写，否则用户会以为领完就能多跑福利模型。
 */
export async function codeartsWelfareCheckin(account, credential) {
  const items = parseDelivery(await welfareRequest(DELIVERY_PATH, "GET", null, credential));
  const daily = items.filter(isDailyLoginCredit);
  const workable = daily.filter(hasWork);
  if (workable.length === 0) {
    const confirmed = daily.filter(isConfirmed);
    if (confirmed.length > 0) {
      const amount = confirmed.reduce((sum, item) => sum + item.benefitAmount, 0);
      return {
        status: "already",
        message: amount > 0 ? `今日已领取 +${amount} 积分（官方已确认）` : "今日已领取并确认",
        ...(amount > 0 ? { points: amount } : {}),
      };
    }
    if (daily.length === 0) {
      return { status: "no-activity", message: "暂无可领取活动" };
    }
    return { status: "no-activity", message: "今日活动暂不可领取（稍后重试）" };
  }

  const claimed = [];
  let failed = null;
  for (const item of workable) {
    if (!item.key) continue; // 认不出的条目一律不自动领（没法记幂等键、没法回读确认）
    const idempotentKey = `gw-${beijingToday()}-${item.key}`;
    try {
      const data = await welfareRequest(
        CLAIM_PATH,
        "POST",
        { campaignId: item.id, idempotentKey, channel: "IDE" },
        credential
      );
      // 响应里的活动 id 必须与请求的一致，否则**不进入确认阶段**：
      // 确认错活动会把别人的到账当成自己的
      const returned = campaignKey(data?.campaignId);
      if (returned !== item.key) {
        throw new Error(`领取响应活动 ID 不匹配（要 ${item.key}，回 ${returned}），未进入确认阶段`);
      }
      await welfareRequest(CONFIRM_PATH, "POST", { campaignId: item.id }, credential);
      claimed.push({ id: item.key, amount: item.benefitAmount });
    } catch (err) {
      failed = failed || (err.message || String(err));
    }
  }
  if (claimed.length === 0) {
    return { status: "failed", message: failed || "领取失败" };
  }
  const amount = claimed.reduce((sum, item) => sum + item.amount, 0);
  return {
    status: "claimed",
    message: `已领取 ${claimed.length} 项${amount > 0 ? ` +${amount} 积分` : ""}（claim 受理；官方列表确认以回读为准）`,
    ...(amount > 0 ? { points: amount } : {}),
    detail: claimed,
    ...(failed ? { warning: failed } : {}),
  };
}

/**
 * 完整签到流程：凭据临期先续 → 领福利 → 顺带把 benefit 档案自愈一次
 * （claimBenefit 幂等，官方客户端每次启动都调）。
 */
export async function codeartsCheckin(account, credential) {
  if (!credentialValid(credential)) {
    return { status: "failed", message: "CodeArts 凭据不完整，请重新登录或重新导入" };
  }
  try {
    await claimBenefit(credential);
  } catch {
    // 档案已存在时上游也可能回非 0000 的措辞；不阻断福利领取
  }
  return codeartsWelfareCheckin(account, credential);
}

// ---------------------------------------------------------------------------
// 登录（oauth.rs：授权码 + PKCE + DPoP；portal 只认 port，路径它自己拼）
// ---------------------------------------------------------------------------

const pendingLogins = new Map(); // ticketId → { providerId, context, createdAt }
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000; // 这一家的登录要人在浏览器里登完华为云账号
//（可能还要过二次验证），上游实测 特意从 300 秒放宽到 600 秒

/**
 * 发起网页登录：portal 授权页只认我们给的 **port**，回调路径由它自己拼成
 * http://127.0.0.1:<port>/oauth/callback（上游实测 额外带 auth_callback_url，
 * 独立实现只用 port 也走得通 —— 我们两个都带）。
 * 参数顺序与取值逐字照上游实测 ：PKCE 方法名是 SHA-256（不是 S256）。
 */
export async function startCodeartsLogin(providerId, loopbackPort) {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const dpop = await generateDpopKeyPair();
  const seed = randomBytes(16);
  const ticketId = [...seed].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const callbackUrl = `http://127.0.0.1:${loopbackPort}/oauth/callback`;
  const locale = "en"; // 面板文案走中文，但授权页 locale 上游实测 默认 en-us → en
  const pairs = [
    ["theme", "2"],
    ["locale", locale],
    ["uri_scheme", CLIENT_ID],
    ["client_id", CLIENT_ID],
    ["port", String(loopbackPort)],
    ["code_challenge", challenge],
    ["code_challenge_method", PKCE_METHOD],
    ["ticket_id", ticketId],
    ["auth_callback_url", callbackUrl],
    ["plugin-name", PLUGIN_NAME],
    ["plugin-version", PLUGIN_VERSION],
  ];
  const query = pairs.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
  pendingLogins.set(ticketId, {
    providerId,
    callbackUrl,
    context: { pkceVerifier: verifier, dpopPrivateKeyJwk: dpop.private_key_jwk, dpopPublicKeyJwk: dpop.public_key_jwk },
    createdAt: Date.now(),
  });
  return { ticketId, authUrl: `${WEB_LOGIN_BASE}/portal/authorize?${query}` };
}

/**
 * 用回调里的一次性 code 换凭证（token_request 与首登共用；换码要出示 DPoP proof
 * 与 PKCE verifier —— 这正是它们必须先在手里生成好的原因）。
 * 身份优先从 refresh token 的 JWT 载荷里解（user_profile 段又是一个 base64url 的
 * JSON，上游把身份**藏在令牌里**），解不出就留空（账号仍可用，只是面板没名字）。
 */
export async function exchangeCodeartsLogin(ticketId, code, redirectUri) {
  const pending = pendingLogins.get(ticketId);
  if (!pending) throw new Error("登录轮次不存在或已过期，请重新发起");
  pendingLogins.delete(ticketId);
  const fresh = await tokenRequest(
    [
      ["client_id", CLIENT_ID],
      ["code", String(code || "").trim()],
      ["code_verifier", pending.context.pkceVerifier],
      ["grant_type", "authorization_code"],
      // 换码要原样回传授权时的 redirect_uri（portal 只认 port，路径它固定 /oauth/callback）
      ["redirect_uri", String(redirectUri || pending.callbackUrl || "")],
    ],
    pending.context
  );
  const identity = identityFromRefreshToken(fresh.refreshToken) || {};
  return {
    provider: pending.providerId,
    credential: {
      accessKeyId: fresh.accessKeyId,
      secretAccessKey: fresh.secretAccessKey,
      securityToken: fresh.securityToken,
      expiresAt: fresh.expiresAt,
      refreshToken: fresh.refreshToken,
      pkceVerifier: pending.context.pkceVerifier,
      dpopPrivateKeyJwk: pending.context.dpopPrivateKeyJwk,
      dpopPublicKeyJwk: pending.context.dpopPublicKeyJwk,
      domainId: identity.domainId || "",
      userId: identity.userId || "",
      userName: identity.userName || "",
      loginType: "WEB",
    },
  };
}

function identityFromRefreshToken(refreshTokenValue) {
  try {
    const payload = String(refreshTokenValue).split(".")[1];
    if (!payload) return null;
    const claims = JSON.parse(base64UrlDecode(payload).toString("utf8"));
    const profile = String(claims?.user_profile || "");
    if (!profile) return null;
    const identity = JSON.parse(base64UrlDecode(profile).toString("utf8"));
    const accountId = String(identity?.account_id || "").trim();
    const principalId = String(identity?.principal_id || "").trim();
    const urn = String(identity?.principal_urn || "").trim();
    if (!accountId || !principalId || !urn) return null;
    // URN 的末段才是给人看的名字（…:user/GT-gitcode337577）
    const name = urn.split(/[:/]/).pop() || urn;
    return { domainId: accountId, userId: principalId, userName: name };
  } catch {
    return null;
  }
}

/**
 * ticket 通道：portal 只把 `secret` 送到本机回调、授权码始终没送到时用它。
 *
 * ── 什么时候会走到这里 ──────────────────────────────────────
 * 服务器部署下浏览器跳的是**用户自己**的 127.0.0.1，两次回调都到不了网关。
 * portal 第一次回调带的是 `secret`（并要求 307 到它给的 redirect），用户把
 * 那条带 secret 的地址粘回来时只能走这条通道。
 *
 * ── 代价必须说清 ────────────────────────────────────────────
 * 这条通道**不返回 refresh token**：凭据约 1 小时后失效，用户必须重新登录。
 * 所以界面上要显式提示，不能让人以为账号是长期的。
 *
 * ── 响应形状与令牌端点不同 ──────────────────────────────────
 * 字段是 `access`/`secret`/`securitytoken`（不是 access_key_id 那套），
 * 身份信息在外层，且 `credential` 是嵌套对象。
 */
export async function pollCodeartsTicket(ticketId, secret) {
  const id = String(ticketId || "").trim();
  const key = String(secret || "").trim();
  if (!id || !key) throw new Error("ticket 通道需要 ticket_id 与 secret");
  const endpoint =
    `${BASE_URL}/snap-manager/v1/login/ticket` +
    `?ticket_id=${encodeURIComponent(id)}&secret=${encodeURIComponent(key)}`;
  const res = await directFetch(endpoint, {
    headers: {
      "Content-Type": "application/json;charset=UTF-8",
      Accept: "application/json",
      "plugin-name": PLUGIN_NAME,
      "plugin-version": PLUGIN_VERSION,
    },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) {
    // 404 表示 portal 那边还没就绪（用户可能还没点完），不是永久失败
    const hint = res.status === 404 ? "（portal 尚未就绪，请稍后重试）" : "";
    throw new Error(`ticket 通道返回 ${res.status}${hint}：${text.slice(0, 160)}`);
  }
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("ticket 响应不是合法 JSON");
  }
  const inner = body?.credential || {};
  const read = (group, field) => String(group?.[field] || "").trim();
  const credential = {
    accessKeyId: read(inner, "access"),
    secretAccessKey: read(inner, "secret"),
    securityToken: read(inner, "securitytoken"),
    expiresAt: read(inner, "expires_at"),
    domainId: read(body, "domain_id"),
    userId: read(body, "user_id"),
    userName: read(body, "user_name"),
    loginType: read(body, "login_type") || "WEB",
    // 故意留空：这条通道不给 refresh token（见上面「代价」）
    refreshToken: "",
    oauthContext: null,
  };
  if (!credential.accessKeyId || !credential.secretAccessKey) {
    throw new Error("ticket 响应里的临时凭据不完整");
  }
  return credential;
}

export { needsRefresh as codeartsNeedsRefresh, credentialValid as codeartsCredentialValid, expiresAtMs as codeartsExpiresAtMs };
