import { createHash, randomBytes, webcrypto } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { logWarn } from "./logbuf.js";

/**
 * OfficeAce 纯 HTTP 登录（上游约束）。
 *
 * ── 为什么这条完全不需要浏览器 ──────────────────────────────
 * OfficeAce 的授权回调页在**云端**（`{cloud}/v1/claw/auth/callback`），
 * 不往本机跳。桌面客户端就是靠轮询把授权码取回来的：
 *
 *   ① POST {cloud}/v1/claw/auth/state                 → state（无鉴权）
 *   ② 本地生成 PKCE(S256) + 一对 P-256 DPoP 密钥
 *   ③ 拼 authorizeUrl，让用户去浏览器登华为云
 *   ④ GET  {cloud}/v1/claw/auth/code?state=<state>    ← 整件事的钥匙
 *        202 = 还没登完（继续等）；404 = state 作废；200 = 拿到授权码
 *   ⑤ POST {sts}/v1/oauth2/tokens（表单 + DPoP 头）   → 临时 AK/SK/STS
 *   ⑥ GET  {cloud}/v1/claw/client-permission-validate（SDK-HMAC 签名）
 *        → 身份 + subscription.model_info（可能为空 = 尚未开通）
 *   ⑥b POST {cloud}/v1/claw/client-subscription（body {}，仅 model_info 空时）
 *        → 把服务开通
 *   ⑦ 网关 Basic 那对（model_app_key/secret）不过期，是聊天真正用的凭据
 *
 * 所以用户只需要「点开授权链接 → 登录 → 等几秒」，网关侧零浏览器进程。
 *
 * ── 取码必须读状态码 ────────────────────────────────────────
 * 202 与 404 的语义完全不同：不读状态码会把「state 已作废」拖满 10 分钟超时，
 * 用户看到的是静默挂起而不是明确失败。
 *
 * ── 两步开通是常态，不是错误 ────────────────────────────────
 * 新账号第一次登录时 `model_info` 为空，必须再打一发 `client-subscription`。
 * 把「model_info 为空」当失败会让所有新账号都登不进来。
 */

const CLOUD_BASE = "https://agentarts.cn-southwest-2.myhuaweicloud.com";
const AUTH_BASE = "https://auth.huaweicloud.com";
const CLIENT_ID = "pdp5_for_agentarts";
const REDIRECT_URI = `${CLOUD_BASE}/v1/claw/auth/callback`;
const TOKEN_URL = "https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens";
const REGION = "cn-southwest-2";

const POLL_INTERVAL_MS = 2500;
/** 一轮登录的时限（与官方实现一致：10 分钟）。 */
const LOGIN_TTL_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

const flows = new Map();

function sweep() {
  const now = Date.now();
  for (const [id, flow] of flows) {
    if (now - flow.createdAt > LOGIN_TTL_MS) flows.delete(id);
  }
}

function base64url(buffer) {
  return Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** RFC3986 转义（oauth 参数必须逐字一致）。 */
function urlEscape(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** 生成一对 P-256 DPoP 密钥（与 codearts.js 同一套：私钥要随凭据落盘）。 */
async function generateDpopKeyPair() {
  const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const priv = await webcrypto.subtle.exportKey("jwk", pair.privateKey);
  const pub = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    privateKeyJwk: { kty: "EC", crv: "P-256", x: priv.x, y: priv.y, d: priv.d },
    publicKeyJwk: { kty: "EC", crv: "P-256", x: pub.x, y: pub.y },
  };
}

/** 现签一份 DPoP proof（RFC 9449 / ES256 JWS，头部嵌公钥 JWK）。 */
export async function dpopProof(privateJwk, publicJwk, method, endpoint) {
  const header = { alg: "ES256", typ: "dpop+jwt", jwk: publicJwk };
  const payload = {
    jti: base64url(randomBytes(16)),
    htm: method.toUpperCase(),
    htu: endpoint,
    iat: Math.floor(Date.now() / 1000),
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const key = await webcrypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: privateJwk.x, y: privateJwk.y, d: privateJwk.d },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const signature = await webcrypto.subtle.sign(
    { name: "ECDSA", hash: { name: "SHA-256" } },
    key,
    Buffer.from(signingInput, "utf8")
  );
  return `${signingInput}.${base64url(signature)}`;
}

/** ③ 拼授权地址：外层 login.html?service=<内层 authorize>（官方写法）。 */
function buildAuthorizeUrl(state, challenge) {
  const inner =
    `${AUTH_BASE}/authui/v1/oauth2/authorize?client_id=${CLIENT_ID}` +
    `&code_challenge=${urlEscape(challenge)}&code_challenge_method=SHA-256&state=${urlEscape(state)}` +
    `&scope=openid&redirect_uri=${urlEscape(REDIRECT_URI)}&response_type=code`;
  return `${AUTH_BASE}/authui/login.html?service=${urlEscape(inner)}`;
}

/** 发起一轮登录：返回 flowId + 授权地址。用户去这个地址登录即可。 */
export async function startOfficeAceLogin() {
  sweep();
  // ① 取 state
  const res = await directFetch(`${CLOUD_BASE}/v1/claw/auth/state`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  let state = "";
  try {
    state = String(JSON.parse(text)?.state || "").trim();
  } catch {
    state = "";
  }
  if (!state) throw new Error(`云端未给出 state（HTTP ${res.status}）：${text.slice(0, 120)}`);

  // ② PKCE + DPoP
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const dpop = await generateDpopKeyPair();

  const flowId = `oa-${randomBytes(8).toString("hex")}`;
  flows.set(flowId, {
    id: flowId,
    state,
    verifier,
    dpop,
    createdAt: Date.now(),
    status: "pending",
    message: "请在打开的授权页登录华为云账号",
  });
  return { flowId, authUrl: buildAuthorizeUrl(state, challenge), pollIntervalMs: POLL_INTERVAL_MS };
}

/**
 * ④ 轮询授权码并完成换取。
 * @returns {Promise<{status:"pending",message:string}|{status:"ready",credential:object}>}
 */
export async function pollOfficeAceLogin(flowId) {
  const flow = flows.get(flowId);
  if (!flow) throw Object.assign(new Error("登录会话不存在或已过期"), { code: "no_flow" });
  if (Date.now() - flow.createdAt > LOGIN_TTL_MS) {
    flows.delete(flowId);
    throw Object.assign(new Error("登录超时，请重新发起"), { code: "expired" });
  }
  if (flow.status === "ready") {
    const credential = flow.credential;
    flows.delete(flowId);
    return { status: "ready", credential };
  }

  const res = await directFetch(`${CLOUD_BASE}/v1/claw/auth/code?state=${urlEscape(flow.state)}`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();

  // 202 = 用户还没登完；404 = state 作废。
  //
  // ── 404 不再直接判死（2026-10-27 实测修正）───────────────────
  // 云端 `/v1/claw/auth/callback` 自己会 500（AgentArts.00000027 系统内部错误），
  // 于是它**没有把 code 存进 state 表**，轮询必然 404：
  //   GET /v1/claw/auth/code?state=… → 404 "Code not found or expired"
  // 但用户的浏览器地址栏里明明有 code：
  //   https://…/v1/claw/auth/callback?code=01l21…&state=3b6d47…
  // 实测拿那条 code 直接换 token，错误是 `STS5.1805 invalid authorization code`
  // （说明换 token 链路本身是通的，只是码已消费/过期）。
  //
  // 所以 404 时不能删 flow —— 要让它继续可被「粘贴回调链接」救回来。
  if (res.status === 404) {
    return {
      status: "pending",
      message:
        "云端未回传授权码（上游回调接口报错）。请从浏览器地址栏复制跳转后的整条链接" +
        "（含 code=… 与 state=…），粘贴到下方输入框完成登录",
      needsPaste: true,
    };
  }
  if (res.status < 200 || res.status >= 300) {
    // 同上：任何非成功状态都不删 flow —— 粘贴通道是用户唯一的出路，
    // 删了就会报「会话不存在」，把可恢复的错误变成死路。
    return {
      status: "pending",
      message:
        `取授权码返回 HTTP ${res.status}（云端未取到 code）。请把浏览器地址栏里的整条回调链接` +
        `（含 code=… 与 state=…）粘贴到下方完成登录`,
      needsPaste: true,
    };
  }

  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  // 云端在「200 但没有 code」的情况下也算「没给码」——与 404 同样处理：
  // 保留 flow，让用户走粘贴通道。删掉 flow 会让粘贴报「会话不存在」，
  // 用户唯一的出路就被堵死了（线上实测就是这个表现）。
  if (payload?.error) {
    return {
      status: "pending",
      message: `云端拒绝授权：${payload.error_msg || payload.error}。请重新发起登录，或把地址栏回调链接粘到下方`,
      needsPaste: true,
    };
  }
  const code = String(payload?.code || payload?.authorization_code || "").trim();
  if (!code) {
    return {
      status: "pending",
      message:
        "云端返回里没有授权码。请从浏览器地址栏复制跳转后的整条链接" +
        "（含 code=… 与 state=…），粘贴到下方输入框完成登录",
      needsPaste: true,
    };
  }

  flow.message = "已取得授权码，正在换取凭据…";
  const credential = await finishOfficeAceLogin(flow, code);
  flow.status = "ready";
  flow.credential = credential;
  return { status: "ready", credential };
}

/**
 * ④′ 用「粘贴回来的回调链接」完成登录（云端轮询拿不到码时的正路）。
 *
 * ── 为什么必须有这条（2026-10-27 实测）──────────────────────
 * 授权成功后浏览器落在：
 *   https://agentarts.cn-southwest-2.myhuaweicloud.com/v1/claw/auth/callback?code=…&state=…
 * 而这个云端回调端点自己会返回 400/500（AgentArts.00000027 系统内部错误），
 * 于是 code 没有进 state 表，`/auth/code` 永远 404。
 * 用户地址栏里那条链接就是唯一可靠的 code 来源 —— 与 CodeArts 的做法一致。
 *
 * PKCE 的 verifier 一直在服务端 flow 里（发起时生成），所以只要能拿到 code
 * 就能换 token，不依赖云端存储。
 */
export async function completeOfficeAceLoginWithCallbackUrl(flowId, callbackUrl) {
  const flow = flows.get(flowId);
  if (!flow) throw Object.assign(new Error("登录会话不存在或已过期，请重新发起登录"), { code: "no_flow" });
  if (Date.now() - flow.createdAt > LOGIN_TTL_MS) {
    flows.delete(flowId);
    throw Object.assign(new Error("登录超时，请重新发起"), { code: "expired" });
  }

  const text = String(callbackUrl || "").trim();
  if (!text) throw new Error("请粘贴浏览器地址栏里的完整回调链接");

  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error("无法解析这条链接，请复制完整地址");
  }

  const code = String(
    url.searchParams.get("code") || url.searchParams.get("authorization_code") || ""
  ).trim();
  const state = String(url.searchParams.get("state") || "").trim();

  if (!code) {
    if (/\/login/.test(url.pathname)) {
      throw new Error(
        "这条是华为云登录页链接，不是授权结果。请先在该页完成登录并点「允许/同意授权」，" +
          "浏览器会跳到 agentarts…/v1/claw/auth/callback?code=…（页面可能报错，正常），复制那时地址栏的链接"
      );
    }
    if (/\/authorize|\/authui\//.test(url.pathname)) {
      throw new Error(
        "这条是授权页链接，还没走完。请在该页点「允许/同意授权」，等跳转后再复制地址栏链接"
      );
    }
    throw new Error(
      "链接里没有 code。请复制授权完成后地址栏里的整条链接（形如 …/v1/claw/auth/callback?code=…&state=…）"
    );
  }
  // state 必须与本次发起的一致：它是 PKCE 的另一半索引，串了就会换码失败
  if (state && state !== flow.state) {
    throw new Error("state 与本次登录不匹配（可能粘贴了上一次的链接），请重新发起登录后再复制");
  }

  flow.message = "已从链接取到授权码，正在换取凭据…";
  const credential = await finishOfficeAceLogin(flow, code);
  flows.delete(flowId);
  return { status: "ready", credential };
}

/** ⑤⑥⑦：授权码 → 临时 AK/SK → 网关 Basic 凭据。 */
async function finishOfficeAceLogin(flow, code) {
  const proof = await dpopProof(flow.dpop.privateKeyJwk, flow.dpop.publicKeyJwk, "POST", TOKEN_URL);
  const form = [
    ["client_id", CLIENT_ID],
    ["grant_type", "authorization_code"],
    ["code", code],
    ["code_verifier", flow.verifier],
    ["redirect_uri", REDIRECT_URI],
  ]
    .map(([k, v]) => `${urlEscape(k)}=${urlEscape(v)}`)
    .join("&");

  const tokenRes = await directFetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      DPoP: proof,
    },
    body: form,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const tokenText = await tokenRes.text();
  let tokenBody = null;
  try {
    tokenBody = JSON.parse(tokenText);
  } catch {
    tokenBody = null;
  }
  if (!tokenRes.ok) {
    const detail = tokenBody?.error_description || tokenBody?.error_msg || tokenBody?.error || tokenText.slice(0, 120);
    throw new Error(`换取临时凭据失败（HTTP ${tokenRes.status}）：${detail}`);
  }
  const credentials = tokenBody?.credentials || {};
  const accessKeyId = String(credentials.access_key_id || "").trim();
  const secretAccessKey = String(credentials.secret_access_key || "").trim();
  const securityToken = String(credentials.security_token || "").trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("令牌响应里没有 AK/SK");
  }
  const refreshToken = String(tokenBody?.refresh_token || "").trim();
  const expiresAt = String(credentials.expiration || tokenBody?.expires_at || "");

  // ⑥ 权限校验：拿身份与 model_info。这一发要用 SDK-HMAC 签名，
  // 由 officeace-signer 提供（gateway/officeace-signer.js 已实现）。
  const { signOfficeAceV11 } = await import("./officeace-signer.js");
  const validateUrl = `${CLOUD_BASE}/v1/claw/client-permission-validate`;
  const signed = signOfficeAceV11({
    method: "GET",
    url: validateUrl,
    region: REGION,
    ak: accessKeyId,
    sk: secretAccessKey,
    securityToken,
    body: "",
  });
  const validateRes = await directFetch(validateUrl, {
    headers: { Accept: "application/json", ...signed },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const validateText = await validateRes.text();
  let validateBody = null;
  try {
    validateBody = JSON.parse(validateText);
  } catch {
    validateBody = null;
  }
  if (!validateRes.ok) {
    // 记录足够的定位信息：签名口径（SignedHeaders）、区域、STS 是否带上，
    // 以及上游原话。401 既可能是签名不匹配也可能是无权限，这三项能区分。
    // 注意变量名不能叫 signed —— 外层已有 const signed（TDZ 自引用会抛
    // 「Cannot access 'signed' before initialization」，把真实错误吞掉）。
    const signedHeaderNames = String(signed.Authorization || "").includes("SignedHeaders=host;x-sdk-date")
      ? "host;x-sdk-date" : "host";
    logWarn(
      "login",
      `OfficeAce 权限校验失败（HTTP ${validateRes.status}）：${validateText.slice(0, 200)}`
      + ` | SignedHeaders=${signedHeaderNames} region=${REGION} sts=${securityToken ? "on" : "off"}`
      + ` scope=${String(signed.Authorization || "").split("Credential=")[1]?.split(",")[0] || "-"}`
    );
    throw new Error(`权限校验失败（HTTP ${validateRes.status}）：${validateText.slice(0, 120)}`);
  }
  const accountId = String(validateBody?.account_id || "").trim();
  const permissionPrincipal = String(validateBody?.principal_id || "").trim();
  let modelInfo = validateBody?.subscription?.model_info;

  // ⑥b model_info 为空 = 账号尚未开通（正常状态）→ 打一发开通
  if (!modelInfo || typeof modelInfo !== "object") {
    logWarn("login", "OfficeAce 账号尚未开通，尝试自动开通（client-subscription）");
    const subUrl = `${CLOUD_BASE}/v1/claw/client-subscription`;
    const subSigned = signOfficeAceV11({
      method: "POST",
      url: subUrl,
      region: REGION,
      ak: accessKeyId,
      sk: secretAccessKey,
      securityToken,
      body: "{}",
    });
    const subRes = await directFetch(subUrl, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", ...subSigned },
      body: "{}",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const subText = await subRes.text();
    let subBody = null;
    try {
      subBody = JSON.parse(subText);
    } catch {
      subBody = null;
    }
    if (!subRes.ok) {
      throw new Error(`自动开通服务失败（HTTP ${subRes.status}）：${subText.slice(0, 160)}`);
    }
    modelInfo = subBody?.model_info || subBody?.subscription?.model_info;
    if (!modelInfo || typeof modelInfo !== "object") {
      throw new Error("开通接口没有返回 model_info，无法取得网关凭据");
    }
  }

  // ── 从 model_info 里取网关凭据 ─────────────────────────────
  // 上游实际结构（2026-10-27 用户实测回报，诊断日志逐字给出）：
  //   model_info = {
  //     "model_auth_info": { "model_app_key": "...", "model_app_secret": "..." },
  //     "model_api_url_base": "https://…:63chars"
  //   }
  // 即**凭据嵌在 model_auth_info 里**，基址叫 model_api_url_base —— 两者
  // 都与旧实现假设的平铺 model_app_key / base_url 不同。
  //
  // 这里按优先级探测，兼顾未来字段微调：
  //   ① 精确名（含 model_auth_info 这层）
  //   ② 常见变体（appKey/app_key/ak、appSecret/secret/sk、client_id/secret）
  //   ③ 其它可能的嵌套容器
  // 全都不中时把真实键名与值长度写进错误，便于下一轮照真名适配。
  const pickField = (obj, names) => {
    if (!obj || typeof obj !== "object") return "";
    for (const name of names) {
      const v = obj[name];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
    }
    return "";
  };

  const KEY_NAMES = [
    "model_app_key", "modelAppKey", "model_app_ak", "app_key", "appKey",
    "model_ak", "access_key", "accessKey", "ak", "key", "client_id", "clientId",
  ];
  const SECRET_NAMES = [
    "model_app_secret", "modelAppSecret", "model_app_sk", "app_secret", "appSecret",
    "model_sk", "secret_key", "secretKey", "sk", "secret", "client_secret", "clientSecret",
  ];
  const BASE_NAMES = [
    // 上游真名优先
    "model_api_url_base", "modelApiUrlBase",
    "base_url", "baseUrl", "endpoint", "url", "host", "gateway", "model_base_url",
  ];

  // 候选容器：model_info 本身 → 凭据容器 model_auth_info → 其它可能的嵌套
  const containers = [modelInfo];
  for (const nested of [
    "model_auth_info", "modelAuthInfo",
    "app", "gateway", "credential", "credentials", "model", "model_app", "data",
  ]) {
    const child = modelInfo?.[nested];
    if (child && typeof child === "object") containers.push(child);
  }

  let baseUrl = "";
  let modelAppKey = "";
  let modelAppSecret = "";
  for (const box of containers) {
    if (!modelAppKey) modelAppKey = pickField(box, KEY_NAMES);
    if (!modelAppSecret) modelAppSecret = pickField(box, SECRET_NAMES);
    if (!baseUrl) baseUrl = pickField(box, BASE_NAMES);
  }

  if (!modelAppKey || !modelAppSecret) {
    // 把真实结构带出来：只列键名与长度，不泄漏值
    const describe = (obj) => {
      if (!obj || typeof obj !== "object") return "{}";
      return JSON.stringify(
        Object.fromEntries(
          Object.entries(obj).map(([k, v]) => [
            k,
            v && typeof v === "object" ? `{${Object.keys(v).join(",")}}` : `${typeof v}:${String(v ?? "").length}`,
          ])
        )
      );
    };
    const detail = containers
      .map((box, i) => `${i === 0 ? "model_info" : `model_info[${i}]`}=${describe(box)}`)
      .join(" ");
    throw new Error(
      `model_info 里找不到网关凭据（key/secret）。上游实际结构（键名与值长度）：${detail.slice(0, 600)}`
    );
  }

  return {
    baseUrl,
    modelAppKey,
    modelAppSecret,
    accessKeyId,
    secretAccessKey,
    securityToken,
    projectId: String(credentials.project_id || "").trim(),
    expiresAt,
    refreshToken,
    dpopKeyPair: flow.dpop,
    accountId,
    principalId: permissionPrincipal,
  };
}

export function forgetOfficeAceFlow(flowId) {
  flows.delete(flowId);
}
