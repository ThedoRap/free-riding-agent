/**
 * OfficeAce（华为云果办 / OfficeClaw）控制面请求签名。
 *
 * ── 实际用的是 SDK-HMAC-SHA256，不是 V11 ────────────────────
 * 2026-10-27 用假 AK/SK 探针确认（解析先于验签，能区分「格式错」与「签名错」）：
 *   V11-HMAC-SHA256 Credential=AK/…/apic, …  → 401 "failed parse aksk format"
 *                                              （格式都不认）
 *   SDK-HMAC-SHA256 Access=AK, SignedHeaders=… → 401 "Unauthorized"
 *                                              （格式通过，签名不匹配）
 * 所以 agentarts 的 APIG 走普通 SDK 签名。旧实现按 V11 拼头，连格式这关都过不了。
 *
 * 算法（SDK-HMAC-SHA256）：
 * ```text
 * canonicalRequest = METHOD \n canonicalURI \n canonicalQuery \n
 *                    canonicalHeaders \n signedHeaders \n payloadHash
 * stringToSign     = "SDK-HMAC-SHA256" \n X-Sdk-Date \n sha256hex(canonicalRequest)
 * signature        = hmacSha256hex(key=SK, stringToSign)
 * ```
 * 注意：**没有** kDate/kSigning 那两级派生，也不掺 scope —— 那是 V11 的做法。
 *
 * ── 两处易错点（都会导致 401）────────────────────────────
 *   1. canonicalURI 必须补尾斜杠；
 *   2. SignedHeaders 必须覆盖 host 与 x-sdk-date（服务端拿日期复算 canonicalRequest）。
 */

import { createHash, createHmac } from "node:crypto";

const V11_ALGORITHM = "V11-HMAC-SHA256";
/** 普通 SDK 签名（agentarts APIG 实际接受的那种，见 signOfficeAceV11 注释）。 */
const SDK_ALGORITHM = "SDK-HMAC-SHA256";
/** APIG 固定服务名（CredentialScope 第三段，仅 V11 用）。 */
const APIG_SERVICE = "apic";

/** RFC3986 编码：encodeURIComponent 之后再把 `!'()*` 也转义。 */
export function rfc3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

const sha256hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const hmacSha256 = (key, text) => createHmac("sha256", key).update(text, "utf8").digest();

/**
 * 规范化 URI：按段解码→重编码，**强制补尾斜杠**。
 * 两处（CodeArts / OfficeAce）都要求尾斜杠，签名不一致会 401。
 */
export function canonicalUri(pathname) {
  const raw = String(pathname || "/");
  const segments = raw.split("/").map((seg) => rfc3986(decodeURIComponent(seg)));
  let uri = segments.join("/");
  if (!uri.startsWith("/")) uri = `/${uri}`;
  if (!uri.endsWith("/")) uri = `${uri}/`;
  return uri;
}

/**
 * 规范化查询串：按 WHATWG 口径（searchParams），键值解码后重编码，按 (键,值) 排序。
 */
export function canonicalQuery(search) {
  const params = new URLSearchParams(String(search || ""));
  const pairs = [];
  for (const [key, value] of params.entries()) {
    pairs.push([rfc3986(key), rfc3986(value)]);
  }
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

/** 日期格式：`YYYYMMDDTHHMMSSZ`。 */
function sdkDate(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T`
    + `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
}

/**
 * 生成 V11 签名头。
 *
 * @param {object} input
 * @param {string} input.method    HTTP 方法
 * @param {string} input.url       完整 URL（带 query）
 * @param {string} input.body      请求体（无则空串）
 * @param {string} input.ak        访问密钥 ID
 * @param {string} input.sk        访问密钥
 * @param {string} [input.securityToken] 临时凭据的 STS token
 * @param {string} [input.region]  区域（默认 cn-north-4）
 * @param {string} [input.host]    Host 头（签名必须与实际请求一致）
 * @returns {Record<string,string>}
 */
/**
 * 头归一化：键转小写、值 trim 并把连续空白压成一个空格。
 * 对应客户端 `R()` —— 签名用的 canonicalHeaders 必须和**实际发出的头**一致，
 * 所以先把要发的头过一遍这个函数，再参与签名。
 */
function normalizeHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    out[String(k).toLowerCase()] = String(v).trim().replace(/\s+/g, " ");
  }
  return out;
}

/** 大小写不敏感地设头（客户端 `h()` 同款，避免 Host / host 重复）。 */
function setHeader(headers, name, value) {
  for (const key of Object.keys(headers)) {
    if (key !== name && key.toLowerCase() === name.toLowerCase()) delete headers[key];
  }
  headers[name] = value;
}

/**
 * 生成签名头。
 *
 * ── 与客户端的对齐（2026-11 逐字核对 chunk-YECZEYJH.js）─────────
 * 客户端 `U()` 的流程是：先把**要发的全部头**塞进一个对象
 *   X-Sdk-Date / X-Security-Token / Host / Content-Type / X-Project-ID
 * 然后 `v()` 里用 `Object.keys(归一化后的头).sort()` 作为 SignedHeaders，
 * 逐个拼 canonicalHeaders 参与签名。
 *
 * 旧实现只签固定的 `host;x-sdk-date`，却又把 X-Security-Token /
 * Content-Type 一起发了出去 —— SignedHeaders 与实际头不一致，
 * APIG 验签必然失败（401）。这就是「续签后仍然 401」的真正原因：
 * 不是续签没做，是签名本身就不对，换多少新凭据都过不去。
 */
export function signOfficeAceV11({ method, url, body = "", ak, sk, securityToken, region = "cn-north-4", host, algorithm = "sdk", contentType, projectId }) {
  const parsed = new URL(url);
  const date = sdkDate();
  const day = date.slice(0, 8);
  const scope = `${day}/${region}/${APIG_SERVICE}`;
  const uri = canonicalUri(parsed.pathname);
  const query = canonicalQuery(parsed.search);
  const payloadHash = sha256hex(body);

  // 1) 先把要发的头全部就位（顺序无关，后面会排序）
  const raw = {};
  setHeader(raw, "X-Sdk-Date", date);
  if (securityToken) setHeader(raw, "X-Security-Token", securityToken);
  setHeader(raw, "Host", host || parsed.host);
  if (contentType) setHeader(raw, "Content-Type", contentType);
  // 客户端 U() 里：`f && h(d,"X-Project-ID",f)` ——有 projectId 就带上并参与签名
  if (projectId) setHeader(raw, "X-Project-ID", projectId);

  // 2) 归一化 → 按 key 排序 → 这就是 SignedHeaders 与 canonicalHeaders
  const headers = normalizeHeaders(raw);
  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = `${signedHeaderNames.map((name) => `${name}:${headers[name]}`).join("\n")}\n`;
  const signedHeaders = signedHeaderNames.join(";");

  const canonicalRequest = [
    String(method || "GET").toUpperCase(),
    uri,
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  // ── 两个端点要求不同的算法（2026-10-27 逐端点实测）───────────
  //   · /v1/claw/client-permission-validate → 要 SDK-HMAC-SHA256
  //       V11 头部会被判 "failed parse aksk format"
  //   · /v1/subscription（及 bonus/claim）  → 要 V11-HMAC-SHA256
  //       SDK 头部会被判 APIG.0624 "Unsupported signature algorithm"
  // 所以用 algorithm 参数区分，controlCall 在算法不匹配时自动换另一种重试。
  if (algorithm === "v11") {
    // ── 派生密钥用**小写十六进制字符串**（不是原始字节）──────────
    // 2026-10-27 拿真凭据在 /v1/subscription 上逐种实测：
    //   bytes    → 401 "verify ak sk signature fail"
    //   hex      → 200（拿到 domain_id / model_infos）✅
    //   skdirect / aksk → 同样失败
    // 也就是说这个网关的 V11 实现把 kSigning 当 hex 字符串再用作 HMAC key，
    // 与公开的 APIG 文档口径不同（文档写原始字节）。这里以实测为准。
    const derived = hmacSha256(hmacSha256(ak, sk), `${scope}\x01`);
    const signingKey = derived.toString("hex");
    const stringToSign = [V11_ALGORITHM, date, scope, sha256hex(canonicalRequest)].join("\n");
    const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
    const out = {
      "X-Sdk-Date": date,
      Host: headers.host,
      Authorization:
        `${V11_ALGORITHM} Credential=${ak}/${scope}, `
        + `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    // 把参与签名的头原样带出（值必须与 canonicalHeaders 完全一致）
    if (securityToken) out["X-Security-Token"] = securityToken;
    out.Host = headers.host;
    if (contentType) out["Content-Type"] = headers["content-type"];
    if (projectId) out["X-Project-ID"] = headers["x-project-id"];
    return out;
  }

  // SDK-HMAC-SHA256：只有一步 HMAC(key=SK)
  const stringToSign = [SDK_ALGORITHM, date, sha256hex(canonicalRequest)].join("\n");
  const signature = createHmac("sha256", sk).update(stringToSign, "utf8").digest("hex");

  const out = {
    "X-Sdk-Date": date,
    Host: headers.host,
    Authorization:
      `${SDK_ALGORITHM} Access=${ak}, `
      + `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  // 临时凭据必须带 STS token，否则网关不认
  if (securityToken) out["X-Security-Token"] = securityToken;
  if (contentType) out["Content-Type"] = headers["content-type"];
  if (projectId) out["X-Project-ID"] = headers["x-project-id"];
  return out;
}

// ---------------------------------------------------------------------------
// 控制面接口（配额 / 领奖）
// ---------------------------------------------------------------------------

/** 从凭据对象里取控制面所需的 AK/SK/STS + 网关基址。 */
function controlPlane(cred) {
  const base = normalizeBase(cred?.base || cred?.baseUrl || "");
  const ak = String(cred?.accessKeyId || cred?.ak || "").trim();
  const sk = String(cred?.secretAccessKey || cred?.sk || "").trim();
  const sts = String(cred?.securityToken || cred?.sts || "").trim();
  const project = String(cred?.projectId || "").trim();
  if (!base) throw new Error("OfficeAce 缺少模型网关基址");
  if (!ak || !sk) throw new Error("OfficeAce 缺少控制面临时凭据（AK/SK），无法查询配额或签到");
  return { base, ak, sk, sts, project };
}

/**
 * 规范基址：`https://<host>`（控制面挂在网关根，不带 /v2）。
 *
 * ── 上游给的是裸域名（2026-10-27 实测）──────────────────────
 * `model_api_url_base` 实际值是
 *   `modelgw-0009.officeace.cn-southwest-2.huaweicloud-agentarts.com`
 * ——**没有协议头**。旧实现直接 `new URL(text)`，缺 scheme 会抛 TypeError
 * 然后被 catch 成空串，于是报「OfficeAce 缺少模型网关基址」，
 * 看起来像字段缺失，其实是格式假设错了。
 *
 * 规则：有 scheme 就用；没有就默认补 `https://`（这类托管网关全是 TLS）。
 */
function normalizeBase(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  // 裸域名 / host:port → 补 https
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    // 去掉 /v2 尾巴：控制面在根上
    return url.origin + url.pathname.replace(/\/v2\/?$/, "").replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/**
 * 从基址推导区域：OfficeAce 的网关主机名里带区域，例如
 *   modelgw-0009.officeace.**cn-southwest-2**.huaweicloud-agentarts.com
 *
 * ── 为什么必须推导（2026-10-27 实测）────────────────────────
 * V11 的 CredentialScope 是 `<日期>/<region>/apic`，参与签名密钥派生与
 * stringToSign。`controlCall`（配额/签到走这条路）原先没传 region，
 * 签名器就用默认的 `cn-north-4`，而实际环境是 `cn-southwest-2` ——
 * 签名必然验不过（401 "verify ak sk signature fail"）。
 * 显式传对 region 后同一份凭据立刻返回 200。
 *
 * 顺序：主机名里的区域 → 环境变量 → 默认 cn-southwest-2。
 */
function regionFromBase(base) {
  const match = String(base || "").match(/\b([a-z]{2}-[a-z]+-\d)\b/);
  if (match) return match[1];
  const env = String(process.env.OFFICEACE_REGION || "").trim();
  return env || "cn-southwest-2";
}

/**
 * 控制面请求：签名 → 发 → 解 JSON。
 *
 * 算法自动回退：这个网关的不同端点要求不同签名算法（见 signOfficeAceV11 注释），
 * 且报错是可识别的 —— 先按首选算法发，命中「算法不被支持」的错误就换另一种
 * 重试一次。这样调用方不必记住哪个端点用哪种算法，将来上游调整也不必改代码。
 *
 * @param {'GET'|'POST'} method
 */
// ══════════════════════════════════════════════════════════════
// 401 自愈：临时凭据（securityToken）换新
//
// ── 逆向依据（D:\OfficeAce\packages\api\dist\chunk-YECZEYJH.js）──────
// 客户端发请求后，如果收到 401 且业务码是 APIG.0301（token 过期/失效），
// 会用**旧的 securityToken 自己签一次**去换新的：
//
//   POST https://iam.myhuaweicloud.com/v3.0/OS-CREDENTIAL/securitytokens
//   body: { auth: { identity: { methods: ["token"],
//                               token: { duration_seconds: 86400 } } } }
//
// 响应里 credential.access / credential.secret / credential.securitytoken
// 就是新的三元组，然后**原请求自动重放一次**。
//
// 没有这一步时，securityToken 一旦过期就永久 401 —— 日志里那些
// 「OfficeAce 鉴权失败（HTTP 401）」全是这么来的。
// ══════════════════════════════════════════════════════════════

const IAM_SECURITYTOKEN_URL = "https://iam.myhuaweicloud.com/v3.0/OS-CREDENTIAL/securitytokens";
/** 换来的临时凭据有效期（秒），客户端同款 24 小时。 */
const STS_DURATION_SECONDS = 86400;

/** 进程内缓存换新结果：同一个 securityToken 只换一次，避免并发打爆 IAM。 */
const stsCache = new Map(); // oldSecurityToken → { accessKey, secretKey, securityToken, expiresAt }

/** 判断是不是「凭据过期」类错误（而不是权限不足）。 */
function isTokenExpired(text) {
  return /APIG\.0301|token.*expir|security token.*invalid|stale token/i.test(String(text || ""));
}

/**
 * 用旧临时凭据换一套新的。
 *
 * @returns {Promise<{accessKey,secretKey,securityToken}|null>}
 */
export async function renewOfficeAceSecurityToken({ ak, sk, securityToken }) {
  if (!ak || !sk || !securityToken) return null;

  const cached = stsCache.get(securityToken);
  if (cached && cached.expiresAt > Date.now()) return cached;

  const { directFetch } = await import("../net/direct-fetch.js");
  const body = JSON.stringify({
    auth: { identity: { methods: ["token"], token: { duration_seconds: STS_DURATION_SECONDS } } },
  });

  // 用旧凭据给这个换新请求签名（projectId 置空，IAM 不需要）
  const contentType = "application/json;charset=utf8";
  const headers = {
    ...signOfficeAceV11({
      method: "POST",
      url: IAM_SECURITYTOKEN_URL,
      body,
      ak,
      sk,
      securityToken,
      host: new URL(IAM_SECURITYTOKEN_URL).host,
      region: "cn-north-4",
      algorithm: "sdk",
      contentType,
    }),
    Accept: "application/json",
  };

  const res = await directFetch(IAM_SECURITYTOKEN_URL, {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) return null;

  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  // 响应形状：{ credential: { access, secret, securitytoken, expires_at } }
  const cred =
    payload?.credential ||
    payload?.data?.credential ||
    payload?.result?.credential ||
    null;
  const accessKey = String(cred?.access || "").trim();
  const secretKey = String(cred?.secret || "").trim();
  const nextToken = String(cred?.securitytoken || cred?.security_token || "").trim();
  if (!accessKey || !secretKey || !nextToken) return null;

  const fresh = {
    accessKey,
    secretKey,
    securityToken: nextToken,
    // 提前 5 分钟过期，避免边界上白跑一次
    expiresAt: Date.now() + (STS_DURATION_SECONDS - 300) * 1000,
  };
  stsCache.set(securityToken, fresh);
  return fresh;
}

/**
 * 模型倍率表（成本系数）。
 *
 * ── 逆向依据（D:\OfficeAce\packages\api\dist\index.js::getModelTokenRates）──
 * 客户端这样取倍率：
 *
 *     GET /v1/model-token-rates        （V11-HMAC-SHA256 签名，不带 v2 头）
 *     → { models: [{ model_name, prompt_tokens_per_point,
 *                    completion_tokens_per_point, cached_tokens_per_point,
 *                    cost_coefficient }] }
 *     cost_coefficient 就是界面上显示的 `0.79x` / `0.18x`。
 *
 * 两个关键点：
 *   · 走的是 `k4 = { algorithm: "V11-HMAC-SHA256", regionId }`，**没有**
 *     `x-subscription-type: v2`（那个头是 /v1/subscription 系列专用的）；
 *   · 模型列表 `/v2/models` 里**不含**倍率（实测只有 id/object/created/owned_by），
 *     所以必须单独打这个接口再按 model_name 对上。
 */
export async function officeAceModelTokenRates(cred) {
  const snapshot = await controlCall(cred, "GET", "/v1/model-token-rates");
  const rows = Array.isArray(snapshot?.models) ? snapshot.models : [];
  const rates = new Map();
  for (const row of rows) {
    const name = String(row?.model_name || "").trim();
    if (!name) continue;
    const coefficient = Number(row?.cost_coefficient);
    rates.set(name.toLowerCase(), {
      modelName: name,
      ...(Number.isFinite(coefficient) ? { costCoefficient: coefficient } : {}),
      ...(Number(row?.prompt_tokens_per_point) > 0
        ? { promptTokensPerPoint: Number(row.prompt_tokens_per_point) }
        : {}),
      ...(Number(row?.completion_tokens_per_point) > 0
        ? { completionTokensPerPoint: Number(row.completion_tokens_per_point) }
        : {}),
      ...(Number(row?.cached_tokens_per_point) > 0
        ? { cachedTokensPerPoint: Number(row.cached_tokens_per_point) }
        : {}),
    });
  }
  return rates;
}

/** 测试用：清空换新缓存。 */
export function __resetStsCache() {
  stsCache.clear();
}

/**
 * 把换新后的临时凭据持久化回账号存储。
 *
 * 只写进程内存是不够的：网关重启后又拿旧的 securityToken 去打，
 * 立刻 401 —— 表现就是「用一段时间就到期」。客户端会把新凭据写回
 * 自己的 session 存储，这里同理。
 *
 * 失败不抛：这只是「尽量记住」，本次请求已经用新凭据成功了。
 */
async function persistRenewedCredential(cred, fresh) {
  const accountId = String(cred?.__accountId || cred?.accountId || "").trim();
  if (!accountId) return false;
  try {
    // 必须用「锁内重读-合并-写」的版本：
    // 在外面 readAccounts → 改 → writeAccounts 会把并发写入的其他 meta
    //（额度 quotaExpiry / 任务 status）覆盖掉，也可能被它们反覆盖回旧 token。
    const { mergeAccountMetaFields } = await import("../accounts/store.js");
    return await mergeAccountMetaFields(accountId, {
      accessKeyId: fresh.accessKey,
      secretAccessKey: fresh.secretKey,
      securityToken: fresh.securityToken,
      sts: fresh.securityToken,
      expiresAt: new Date(fresh.expiresAt).toISOString(),
      credentialRenewedAt: new Date(fresh.expiresAt).toISOString(),
    });
  } catch {
    return false;
  }
}

async function controlCall(cred, method, path, body = null, extraHeaders = {}) {
  const { base, ak, sk, sts, project } = controlPlane(cred);
  const url = `${base}${path}`;
  const payload = body == null ? "" : JSON.stringify(body);
  const region = regionFromBase(base);
  const { directFetch } = await import("../net/direct-fetch.js");

  const send = async (algorithm, credentials = { ak, sk, sts }) => {
    // Content-Type 必须参与签名且与实际发出去的值逐字一致（客户端同款）。
    // 之前签名里没有它、请求里却有 —— SignedHeaders 与实际头不匹配 → 401。
    const contentType = payload ? "application/json" : undefined;
    const headers = {
      ...signOfficeAceV11({
        method, url, body: payload,
        ak: credentials.ak, sk: credentials.sk, securityToken: credentials.sts,
        host: new URL(url).host, region, algorithm, contentType,
        // 客户端 cloudFetch 里的 credential 是 `{...na(o).credential, projectId}`
        projectId: project || undefined,
      }),
      Accept: "application/json",
      ...extraHeaders,
    };
    const res = await directFetch(url, {
      method,
      headers,
      ...(payload ? { body: payload } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text().catch(() => "");
    return { res, text };
  };

  // ── 算法选择 + 回退 ────────────────────────────────────────
  // 这个网关的不同端点要求不同算法（实测）：
  //   /v1/claw/client-permission-validate → SDK-HMAC-SHA256
  //   /v1/subscription、/bonus/claim      → V11-HMAC-SHA256
  // 两条路径都实测过：用错算法时上游回一个可识别的 400/401（"Unsupported
  // signature algorithm" 或 "failed parse aksk format"），所以这里先按
  // 首选发，命中算法类错误就换另一种重试一次并采用其结果。
  let { res, text } = await send("sdk");
  const looksLikeAlgorithmRejection = (body) =>
    /Unsupported signature algorithm|failed parse aksk format|APIG\.0624|APIGW\.0301/i.test(String(body || ""));

  if (!res.ok && looksLikeAlgorithmRejection(text)) {
    // 换 V11 重试：这是 /subscription 与 /bonus/claim 需要的算法
    ({ res, text } = await send("v11"));
  }

  // ── 401 自愈：凭据过期就换一套新的，然后原请求重放一次 ──────────
  if ((res.status === 401 || res.status === 403) && isTokenExpired(text)) {
    const fresh = await renewOfficeAceSecurityToken({ ak, sk, securityToken: sts }).catch(() => null);
    if (fresh) {
      // 把新凭据写回 cred，后续调用直接用新的（同一进程内不再撞 401）。
      // cred 可能是 freeze 过的共享对象，写失败不影响本次重试，只是下次还会换。
      try {
        cred.accessKeyId = fresh.accessKey;
        cred.secretAccessKey = fresh.secretKey;
        cred.securityToken = fresh.securityToken;
        cred.sts = fresh.securityToken;
        cred._renewedAt = Date.now();
      } catch {
        // 忽略：本次仍用 fresh 重试
      }
      // 落盘，避免重启后又拿旧 token 撞 401（「用一段时间就到期」的根因）
      persistRenewedCredential(cred, fresh).catch(() => {});
      const retried = await send("v11", { ak: fresh.accessKey, sk: fresh.secretKey, sts: fresh.securityToken });
      if (retried.res.ok || !looksLikeAlgorithmRejection(retried.text)) {
        ({ res, text } = retried);
      } else {
        ({ res, text } = await send("sdk", { ak: fresh.accessKey, sk: fresh.secretKey, sts: fresh.securityToken }));
      }
    }
  }

  if (!res.ok) {
    const err = new Error(`OfficeAce ${path} HTTP ${res.status}：${text.slice(0, 200)}`);
    if (res.status === 401 || res.status === 403) err.code = "credential_invalid";
    throw err;
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`OfficeAce ${path} 响应不是合法 JSON`);
  }
}

/**
 * 读订阅快照（套餐 + 积分账本 + 奖励活动）。
 *
 * `x-subscription-type: v2` 是这个接口与 bonus/claim 的**必要头**，缺了上游不认。
 */
export async function officeAceSubscription(cred) {
  return controlCall(cred, "GET", "/v1/subscription", null, { "x-subscription-type": "v2" });
}

/**
 * 领奖励积分（每日签到）。
 *
 * body 必须给 `{}` 且带 `x-subscription-type: v2`；上游按天幂等，
 * 重复领返回同一份列表而不报错。
 */
export async function officeAceClaimBonus(cred) {
  return controlCall(cred, "POST", "/v1/subscription/bonus/claim", {}, { "x-subscription-type": "v2" });
}

// ══════════════════════════════════════════════════════════════
// 体验套餐（个人体验版）开通
//
// ── 逆向依据（D:\OfficeAce\packages\api\dist）─────────────────
// 客户端首次登录会自动调用 `ensureTrialActivated`，两步：
//
//   ① GET  /v1/subscription            （x-subscription-type: v2）
//      看 skus[0].sku_code 是不是 `officeace.personal.package.trial`
//      且 subscribe_status === "SUBSCRIBED" —— 是则说明已领过，直接返回
//
//   ② POST /v1/subscription/period     下单
//      body 结构（HWe）：
//        {
//          service_type: "hws.service.type.agentarts",
//          subscribe_period_type: 2,          // 2 = 月
//          subscribe_period_value: 1,
//          auto_renewal: 0,
//          auto_pay: 0,
//          subscribe_sku_info: {
//            subscribe_quantity: 1,
//            subscribe_sku_code: "<SKU>",
//            subscribe_sub_product_code: "hws.resource.type.agentarts.platform",
//            subscribe_atomic_product_id: ""
//          },
//          agreement_list: [{ agree_declaration: 1, version: "1.0",
//                             privacy_statement: "/declaration/agentarts.html" }]
//        }
//
// 客户端的「已开通」判定是 `status === "normal"`；重复开通上游回
// `DEV.CS.0068`（订单处理中），同样视为成功。
// ══════════════════════════════════════════════════════════════

/** 个人体验版 SKU（客户端 Ifr 表里的 trial 项）。 */
export const OFFICEACE_TRIAL_SKU = "officeace.personal.package.trial";

/** 已知 SKU 全表（客户端 Ifr 映射，用于把 sku_code 归一到档位名）。 */
export const OFFICEACE_SKU_TIERS = {
  "officeace.personal.package.trial": "trial",
  "officeace.personal.package.starter": "starter",
  "officeace.personal.package.standard": "standard",
  "officeace.personal.package.advanced": "advanced",
  "officeace.personal.package.premium": "premium",
  "officeace.personal.package.ultimate": "ultimate",
};

/**
 * 下单开通某个 SKU。
 *
 * @param {object} cred  控制面凭据（AK/SK/securityToken/projectId）。
 * @param {string} skuCode  订阅 SKU；默认个人体验版。
 */
export async function officeAceSubscribePeriod(cred, skuCode = OFFICEACE_TRIAL_SKU) {
  const body = {
    service_type: "hws.service.type.agentarts",
    subscribe_period_type: 2, // 2 = 月
    subscribe_period_value: 1,
    auto_renewal: 0,
    auto_pay: 0,
    subscribe_sku_info: {
      subscribe_quantity: 1,
      subscribe_sku_code: skuCode,
      subscribe_sub_product_code: "hws.resource.type.agentarts.platform",
      subscribe_atomic_product_id: "",
    },
    agreement_list: [
      { agree_declaration: 1, version: "1.0", privacy_statement: "/declaration/agentarts.html" },
    ],
  };
  return controlCall(cred, "POST", "/v1/subscription/period", body, { "x-subscription-type": "v2" });
}

/**
 * 查询当前订阅状态（判断体验版是否已开通）。
 *
 * 返回 { subscribed, skuCode, tier, status } —— status 为 "normal" 即已生效。
 */
export async function officeAceTrialStatus(cred) {
  const snapshot = await officeAceSubscription(cred);
  const skus = Array.isArray(snapshot?.skus) ? snapshot.skus : [];
  const rawStatus = String(snapshot?.subscribe_status || "").toUpperCase();
  const subscribed = rawStatus === "SUBSCRIBED";
  const trial = skus.find((s) => String(s?.sku_code || "") === OFFICEACE_TRIAL_SKU) || null;
  const first = trial || skus[0] || null;
  return {
    subscribed,
    skuCode: first ? String(first.sku_code || "") : "",
    tier: first ? OFFICEACE_SKU_TIERS[String(first.sku_code || "")] || "unknown" : "none",
    status: first ? String(first.status || "") : "none",
    trialActive: Boolean(trial),
    skuCount: skus.length,
  };
}

/**
 * 一次性领取体验套餐：已开通则跳过，否则下单。
 *
 * 这是「首次登录自动赠送」的服务端等价动作 —— 客户端靠
 * `ensureTrialActivated` 自动做，网关直接调同一套接口。
 */
export async function officeAceEnsureTrial(cred) {
  const before = await officeAceTrialStatus(cred).catch(() => null);
  if (before?.trialActive) {
    return { status: "already", message: "个人体验版已开通", detail: before };
  }
  try {
    const result = await officeAceSubscribePeriod(cred, OFFICEACE_TRIAL_SKU);
    return { status: "granted", message: "个人体验版已开通", detail: before, result };
  } catch (err) {
    // DEV.CS.0068 = 订单处理中（重复下单），等价于成功
    if (String(err?.message || "").includes("DEV.CS.0068")) {
      return { status: "granted", message: "订单已在处理中（重复下单）", detail: before };
    }
    throw err;
  }
}

