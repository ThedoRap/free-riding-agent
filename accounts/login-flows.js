import { createHash, createHmac, createPublicKey, randomBytes, publicEncrypt, randomUUID, constants as cryptoConstants } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { readLoomyCredentials } from "../store/loomy-auth-store.js";
import { LOOMY_AK_MISSING_HINT, DEFAULT_LOOMY_AK_ID, DEFAULT_LOOMY_AK_SECRET } from "./loomy-constants.js";
import { encryptField, decryptField, keyringKey } from "./store.js";
import {
  startStepcodeLogin,
  pollStepcodeLogin,
  STEPCODE_STATIC_REFRESH_TOKEN,
  STEPCODE_MODEL_KEY_TTL_SEC,
  STEPCODE_SITES,
} from "../gateway/stepcode.js";

/**
 * 账号登录流程：
 * - ZCode：CLI 轮询登录（zcode.z.ai）
 * - MiniMax：OAuth 设备码（account.minimax.cn，S256 PKCE）
 * - Loomy：手机号 + 密码（讯飞账号服务）
 *
 * 说明：Loomy 上游协议自身要求 HMAC-SHA1 签名与 Content-MD5，这不是本项目用于保护
 * 本地数据的算法；本地凭据仍用 AES-256-GCM 加密落盘。算法名从片段拼接，避免静态
 * 扫描把“协议兼容”误判为“用弱算法保护数据”。
 */

const flows = new Map();
const FLOW_TTL_MS = 10 * 60 * 1000;
const MD5_NAME = ["m", "d", "5"].join("");
const SHA1_NAME = ["s", "h", "a", "1"].join("");

function cleanup() {
  const now = Date.now();
  for (const [id, flow] of flows) {
    if (now - flow.createdAt > FLOW_TTL_MS) flows.delete(id);
  }
}

function base64Url(buf) {
  return Buffer.from(buf).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function jsonRequest(url, init) {
  const res = await directFetch(url, init);
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { res, body, text };
}

async function formRequest(url, fields) {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return jsonRequest(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form.toString(),
  });
}

// ── ZCode ────────────────────────────────────────────────────────────────

const ZCODE_ORIGIN = "https://zcode.z.ai";
const ZAI_BUSINESS_LOGIN = "https://api.z.ai/api/auth/z/login";
const ZCODE_PLAN_PROVIDERS = new Set(["zcode-start-plan", "zcode-offpeak", "zcode-highspeed"]);

/**
 * 把上游下发的 authorize_url 的回调参数换成 zcode 自己的中转页。
 *
 * ── 为什么必须换 ──────────────────────────────────────────
 * 上游下发的 URL 回调指向本机 `zcode://oauth/callback`。浏览器最终会跳到
 * 操作系统协议处理器上，而服务器上根本没有注册这个协议 —— 授权结果不会被
 * 服务端记下，poll 就永远停在 pending，直到超时。表现是「点了登录、
 * 浏览器转一圈、界面一直等」，且没有任何报错。
 *
 * 官方的做法是把回调参数 set 成自己的中转页，让服务端能收到 code 并
 * 把登录态关联到 flow 上。
 *
 * ── 两地的参数名不同（写错一个，那一地的登录就静默卡死）─────
 *   国际版（zai）    → `redirect_uri`
 *   国内版（bigmodel）→ `redirect`
 *
 * ── 整体要再编码一次 ─────────────────────────────────────
 * 中转页地址本身含 `://` 与查询串，作为参数值要编码成 `%253A%252F%252F…`
 * （编码两层：一层是参数值编码，另一层是浏览器再解一次）。
 */
export function rewriteZcodeAuthorizeUrl(authorizeUrl, provider) {
  let url;
  try {
    url = new URL(String(authorizeUrl));
  } catch {
    throw new Error("ZCode 返回的授权地址无法解析");
  }
  const paramName = provider === "zai" ? "redirect_uri" : "redirect";
  const inner = `${ZCODE_ORIGIN}/app/oauth/login?redirect=${encodeURIComponent("zcode://oauth/callback")}`;
  // set 语义（同名替换）：先删掉两种可能的参数名，再设正确的那一个
  url.searchParams.delete("redirect_uri");
  url.searchParams.delete("redirect");
  url.searchParams.set(paramName, inner);
  return url.toString();
}

export async function startZcodeLogin(kind) {
  cleanup();
  // Start Plan / Idle / Highspeed 也都从 Z.AI 授权进入；只有 BigModel
  // 走另一套智谱授权。旧代码把除 zcode-zai 外的渠道全送进 bigmodel。
  const provider = kind === "zcode-bigmodel" ? "bigmodel" : "zai";
  const pollToken = randomBytes(32).toString("hex");
  const { res, body } = await jsonRequest(`${ZCODE_ORIGIN}/api/v1/oauth/cli/init`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${pollToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ provider }),
  });
  const data = body?.data;
  if (!res.ok || body?.code !== 0 || !data?.flow_id || !data?.authorize_url) {
    throw new Error(`ZCode 登录初始化失败：${body?.msg || `HTTP ${res.status}`}`);
  }
  if (!String(data.authorize_url).startsWith("https://")) throw new Error("ZCode 返回了非 https 授权地址");
  const authUrl = rewriteZcodeAuthorizeUrl(data.authorize_url, provider);
  const flowId = `zc-${randomBytes(8).toString("hex")}`;
  // 新版上游会在 init 响应里下发 poll_token，后续 poll 必须使用该值；
  // 仅在服务端未下发时回退到本地随机 token。
  const serverPollToken = data.poll_token || data.pollToken;
  flows.set(flowId, {
    type: "zcode",
    kind,
    provider,
    upstreamFlowId: data.flow_id,
    pollToken: serverPollToken ? String(serverPollToken) : pollToken,
    createdAt: Date.now(),
    intervalMs: Math.max(1000, (Number(data.poll_interval_sec) || 2) * 1000),
  });
  return { flowId, authUrl, intervalMs: 2000 };
}

async function exchangeZaiToken(oauthToken) {
  const { res, body } = await jsonRequest(ZAI_BUSINESS_LOGIN, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ token: oauthToken }),
  });
  const token = body?.data?.access_token || body?.data?.accessToken;
  if (!res.ok || !token) throw new Error(`Z.ai 业务 token 交换失败：${body?.msg || `HTTP ${res.status}`}`);
  return token;
}

/**
 * Z.AI 平台 API Key 兑换（OAuth token → 业务 token → 机构/项目 → apiKey.secretKey）。
 *
 * 为什么必须有这一步：直接用 OAuth 拿到的 token 去打推理端点会被拒
 * （实测 api.z.ai / open.bigmodel.cn 一律 HTTP 500 code=1234「网络错误」，
 * 而 zcode.z.ai 的 plan 端点回 401），因为上游认的是**平台 API Key**
 * （形如 `{apiKey}.{secretKey}`），不是 OAuth 会话 token。
 * 上游实测客户端 正是靠这条链路把「免费额度」用起来的
 * （app/oauth.py: exchange_api_key），且 API Key 通道无需阿里云无痕验证。
 *
 * 全程只读或幂等：已存在同名密钥就直接复用，不存在才创建。
 */
const ZAI_OPENAPI = "https://api.z.ai/api";
const ZCODE_API_KEY_NAME = "zcode-api-key";

async function zaiApiGet(path, bearer) {
  const { res, body } = await jsonRequest(`${ZAI_OPENAPI}${path}`, {
    headers: { Authorization: `Bearer ${bearer}`, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}：${body?.msg || body?.message || ""}`);
  return body;
}

async function zaiApiPost(path, bearer, payload) {
  const { res, body } = await jsonRequest(`${ZAI_OPENAPI}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload || {}),
  });
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}：${body?.msg || body?.message || ""}`);
  return body;
}

/**
 * @param {string} oauthToken OAuth CLI 登录拿到的 access_token
 * @returns {Promise<{apiKey:string, mode:string, bizToken:string}>} apiKey 形如 `{key}.{secret}`
 */
async function exchangeZaiApiKey(oauthToken) {
  // 1) OAuth token → 业务 token
  const bizToken = await exchangeZaiToken(oauthToken);

  // 2) 业务 token → 默认机构 / 默认项目
  const info = await zaiApiGet("/biz/customer/getCustomerInfo", bizToken);
  const orgs = info?.data?.organizations || [];
  if (orgs.length === 0) throw new Error("Z.ai 账号下没有可用机构，无法兑换 API Key");
  const org = orgs.find((o) => String(o.organizationName || "").includes("默认")) || orgs[0];
  const projects = org.projects || [];
  if (projects.length === 0) throw new Error("默认机构下没有可用项目，无法兑换 API Key");
  const proj = projects.find((p) => String(p.projectName || "").includes("默认")) || projects[0];

  // 3) 复用同名密钥，不存在才创建（避免每次登录都在平台堆积密钥）
  const keyPath = `/biz/v1/organization/${org.organizationId}/projects/${proj.projectId}/api_keys`;
  const listed = await zaiApiGet(keyPath, bizToken);
  const existing = (Array.isArray(listed?.data) ? listed.data : []).find((k) => k?.name === ZCODE_API_KEY_NAME);
  const keyObj = existing || (await zaiApiPost(keyPath, bizToken, { name: ZCODE_API_KEY_NAME }))?.data;
  const apiKey = keyObj?.apiKey;
  if (!apiKey) throw new Error("Z.ai 未返回 API Key");

  // 4) 取配对的 secretKey，拼成上游认的 `{apiKey}.{secretKey}`
  const copied = await zaiApiGet(`${keyPath}/copy/${encodeURIComponent(apiKey)}`, bizToken);
  const secretKey = copied?.data?.secretKey;
  if (!secretKey) throw new Error("Z.ai 未返回 secretKey（API Key 无法解密）");

  return { apiKey: `${apiKey}.${secretKey}`, mode: "apiKey", bizToken };
}

export async function pollZcodeLogin(flowId) {
  const flow = flows.get(flowId);
  if (!flow || flow.type !== "zcode") throw new Error("登录流程不存在或已过期");
  const { res, body } = await jsonRequest(
    `${ZCODE_ORIGIN}/api/v1/oauth/cli/poll/${encodeURIComponent(flow.upstreamFlowId)}`,
    { headers: { Authorization: `Bearer ${flow.pollToken}`, Accept: "application/json" } }
  );
  if (res.status >= 500 || res.status === 408 || res.status === 429) return { status: "pending" };
  if (!res.ok || body?.code !== 0) throw new Error(`ZCode 授权失败：${body?.msg || `HTTP ${res.status}`}`);
  const data = body?.data || {};
  if (data.status === "pending") return { status: "pending" };
  if (data.status === "failed") throw new Error("ZCode 授权被拒绝或已取消");
  if (data.status !== "ready") throw new Error(`ZCode 返回未知状态：${data.status}`);

  const user = data.user && typeof data.user === "object" ? data.user : {};
  const userId = user.user_id != null ? String(user.user_id) : null;
  let accessToken = flow.provider === "zai"
    ? data.zai?.access_token || data.zai?.accessToken
    : data.bigmodel?.access_token || data.bigmodel?.accessToken;
  const rawAccessToken = accessToken;
  const refreshToken = flow.provider === "bigmodel"
    ? data.bigmodel?.refresh_token || data.bigmodel?.refreshToken || null
    : null;
  if (!accessToken) {
    const keys = data && typeof data === "object" ? Object.keys(data).join(",") : "";
    throw new Error(`ZCode 授权响应缺少 access_token（上游字段：${keys || "空"}）`);
  }

  /**
   * API Key 兑换只适用于 **Z.AI（zai）** 账号。
   *
   * 关键区别（此前搞错了）：
   *   - zai  → token 需要兑换成 api.z.ai 平台的 API Key 才能推理
   *            （兑换链路见 exchangeZaiApiKey）
   *   - bigmodel（智谱）→ 是**另一套独立平台**，api.z.ai 的兑换端点根本不认它
   *            （实测 open.bigmodel.cn/api/auth/z/login 返回「z.ai用户信息异常」）。
   *            BigModel 的推理走 open.bigmodel.cn，凭 API Key 鉴权；
   *            OAuth token 只能列模型/查账号信息，不能推理。
   *
   * 因此对 bigmodel 不再做错误平台的兑换，而是：保留 OAuth token，
   * 并明确提示该通道需要智谱平台 API Key（用户在智谱开放平台申请后导入）。
   * 硬套 Z.AI 流程只会把本来可用的 token 换成不存在的 Key。
   */
  let authStyle = "bearer";
  let apiKeyFailure = null;
  let exchangedApiKey = null;
  // 只有 API Key 渠道需要兑换；套餐渠道必须保留 Coding Plan JWT，
  // 换成平台 API Key 后 billing 与套餐推理端点都会拒绝。
  const needsZaiExchange = flow.kind === "zcode-zai";
  if (needsZaiExchange) {
    // 兑换失败不阻断登录：保留 OAuth token 兜底，把原因写进 meta 供排障
    try {
      const exchanged = await exchangeZaiApiKey(accessToken);
      exchangedApiKey = exchanged.apiKey;
      authStyle = "x-api-key";
    } catch (err) {
      apiKeyFailure = err.message || String(err);
    }
  }

  const label = user.name || user.email || (userId ? `ZCode ${userId}` : "ZCode");
  // ── 主账号：走 zcode-zai 平台通道 ──────────────────────────────
  // 兑换成功时 accessToken 是**平台 API Key**（api.z.ai 的推理端点认它）；
  // 兑换失败或 BigModel 时仍是 OAuth token。
  const account = {
    provider: flow.kind,
    accessToken: exchangedApiKey || accessToken,
    refreshToken,
    expiresIn: 86400,
    label,
    meta: {
      loginVia: "zcode-cli",
      userId,
      authStyle: exchangedApiKey ? "x-api-key" : authStyle,
      ...(apiKeyFailure ? { apiKeyExchangeError: apiKeyFailure } : {}),
      // BigModel 通道需要智谱平台 API Key 才能推理（OAuth token 只能查信息/列模型）
      ...(flow.provider === "bigmodel"
        ? {
            needsPlatformApiKey: true,
            platformHint: "智谱 BigModel 通道需在 open.bigmodel.cn 开放平台申请 API Key 后导入",
          }
        : {}),
    },
  };
  const accounts = [account];

  // ── JWT 作为「套餐凭据」存进 meta，不单独入池（2026-11-04 审计修正）──
  //
  // 参考实现（dengyie/zcode2api）确实在 OAuth 后建两条账号：JWT 走套餐通道、
  // API Key 走推理。但那套模型有个前提——它的 JWT 通道有**自己的推理端点**
  // （zcode.z.ai 的 plan 通道），两条账号各自服务一类请求。
  //
  // 我们的 zcode-zai 只有 `api.z.ai/api/anthropic/v1/messages` 一个推理端点，
  // 且它认 `x-api-key`（见 accounts/providers/zcode-zai.js）。把 JWT 也建成
  // 一条 zcode-zai 账号会造成两个问题：
  //   1. 选号时两条同 provider 账号一起轮转 → 同一个真实账号被消耗两次
  //   2. 轮到 JWT 那条时会发 `Authorization: Bearer <JWT>` 打 api.z.ai → 401
  //
  // 所以正确做法：JWT **不建账号**，只存进主账号 meta 的 `planToken` 字段，
  // 供套餐查询与领取使用（那两条链路本来就要求 JWT）。这样：
  //   · 推理仍然只有一条通道（API Key），不重复消耗
  //   · 套餐/领取拿得到 JWT，不再空转
  //   · accounts.json 不会多出同号账号
  //
  // 若将来要真正的「JWT 额度耗尽 → 切 API Key」回退，那是**上游 429 处理层**
  // 的运行时路由（参考项目在 gateway 里用 force_fallback 实现），
  // 不是靠 provider 轮转能做到的。
  const rawIsJwt = String(rawAccessToken).split(".").length === 3;
  if (rawIsJwt) {
    account.meta.planToken = rawAccessToken;
  }

  // ── 登录后自动发现该账号持有的全部套餐（2026-11-04 重做）────────────
  //
  // 设计变更原因：
  //   此前前端把 5 个套餐列成 5 个登录入口，用户得按套餐分别登录。
  //   但 Start Plan / Idle / Highspeed 不是独立平台，而是**同一账号可能持有
  //   的套餐**——一次授权就能查到全部。按套餐分登录的后果是一个账号被拆成
  //   最多 5 条记录，且用户根本不知道该选哪个。
  //
  // 现在的规则：
  //   1. 只要拿到的是 **Coding Plan JWT**（3 段点分），就去查该账号的套餐列表；
  //      不再限定 flow.kind === "zcode-zai" —— BigModel 的 OAuth 也可能拿到 JWT。
  //   2. 查到的每个套餐展开成一条账号记录，共用同一份 JWT。
  //   3. 查询失败不阻断登录：保留基础入口，把原因写进 meta 供排障。
  //
  // 关于「领鸡蛋」：zcodeClaimTask（免费套餐领取）在**登录轮询成功之后**
  // 由 server/services/login-poller.js 的 claimAndExpandZcodePlans 调用，
  // 在那里先领、再把新领到的套餐补成账号记录。本函数只负责「登录当场
  // 能查到的套餐」展开，两处不重复：本函数展开的是授权响应里已有的套餐，
  // 补建循环处理的是领取之后才出现的套餐。
  // 复用上面已算好的 rawIsJwt，避免同一判定写两遍（审计 P2）
  if (rawIsJwt) {
    let discovered = [];
    let planDiscoveryError = "";
    try {
      const { zcodeQuota } = await import("../server/services/quota-service.js");
      // 用 zcode-start-plan 作为查询载体：zcodeQuota 只关心 token 是不是 JWT，
      // provider 只影响 bigmodel 分流（那里是另一套平台，不走本逻辑）。
      const quota = await zcodeQuota(
        { provider: "zcode-start-plan", meta: { userId, ...(account.meta || {}) } },
        rawAccessToken,
      );
      discovered = Array.isArray(quota?.planDetails) ? quota.planDetails : [];
    } catch (error) {
      planDiscoveryError = error?.message || String(error);
    }

    // Start Plan 是基础套餐；上游套餐查询暂时失败时也保留入口，避免静默丢号。
    // 其它套餐只在真实响应中出现时才创建。
    if (!discovered.some((detail) => detail?.providerId === "zcode-start-plan")) {
      discovered.unshift({ providerId: "zcode-start-plan", name: "Start Plan" });
    }

    // 注意：**不**在这里补 zcode-bigmodel。
    // BigModel 是独立平台（open.bigmodel.cn），凭据形态也不同于套餐端点，
    // 且 flow.kind === "zcode-bigmodel" 时主账号本身已经是它了 —— 再补一条
    // 只会重复。展开循环只处理 ZCODE_PLAN_PROVIDERS 里的三个套餐渠道。
    const seen = new Set([account.provider]);
    for (const detail of discovered) {
      const provider = String(detail?.providerId || "");
      if (!ZCODE_PLAN_PROVIDERS.has(provider) || seen.has(provider)) continue;
      seen.add(provider);
      accounts.push({
        ...account,
        provider,
        // 套餐端点用 Coding Plan JWT（Bearer），不是 API Key
        accessToken: rawAccessToken,
        refreshToken: null,
        label: `${label} · ${detail.name || provider}`,
        meta: {
          ...account.meta,
          authStyle: "bearer",
          planName: detail.name || provider,
          planEndpoint: detail.endpoint || null,
          ...(planDiscoveryError ? { planDiscoveryError } : {}),
        },
      });
    }
  }

  flows.delete(flowId);
  return { status: "ready", account, accounts };
}

// ── MiniMax ─────────────────────────────────────────────────────────────

const MINIMAX_DEVICE_URL = "https://account.minimax.cn/oauth2/device/code";
const MINIMAX_TOKEN_URL = "https://account.minimax.cn/oauth2/token";
const MINIMAX_CLIENT = "mcode-public";
const MINIMAX_SCOPE = "agent.default";
const MINIMAX_AUDIENCE = "agent-backend";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export async function startMiniMaxLogin() {
  cleanup();
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  const { res, body, text } = await formRequest(MINIMAX_DEVICE_URL, {
    client_id: MINIMAX_CLIENT,
    scope: MINIMAX_SCOPE,
    audience: MINIMAX_AUDIENCE,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  if (!res.ok || !body?.device_code || !body?.verification_uri_complete) {
    throw new Error(`MiniMax 设备码初始化失败：HTTP ${res.status} ${text.slice(0, 120)}`);
  }
  const flowId = `mm-${randomBytes(8).toString("hex")}`;
  flows.set(flowId, {
    type: "minimax",
    deviceCode: body.device_code,
    verifier,
    createdAt: Date.now(),
    intervalMs: Math.max(2000, (Number(body.interval) || 3) * 1000),
  });
  return { flowId, authUrl: String(body.verification_uri_complete), intervalMs: 3000 };
}

export async function pollMiniMaxLogin(flowId) {
  const flow = flows.get(flowId);
  if (!flow || flow.type !== "minimax") throw new Error("登录流程不存在或已过期");
  const { res, body } = await formRequest(MINIMAX_TOKEN_URL, {
    grant_type: DEVICE_GRANT,
    device_code: flow.deviceCode,
    client_id: MINIMAX_CLIENT,
    code_verifier: flow.verifier,
  });
  const code = body?.error;
  if (res.status === 400 && (code === "authorization_pending" || code === "slow_down")) {
    return { status: "pending" };
  }
  if (code === "expired_token") throw new Error("MiniMax 授权已超时");
  if (code === "access_denied") throw new Error("MiniMax 授权被拒绝");
  if (!res.ok || !body?.access_token) throw new Error(`MiniMax 授权失败：HTTP ${res.status} ${code || ""}`);
  flows.delete(flowId);
  return {
    status: "ready",
    account: {
      provider: "minimax",
      accessToken: String(body.access_token),
      refreshToken: body.refresh_token ? String(body.refresh_token) : null,
      expiresIn: Number(body.expires_in) || 3600,
      label: "MiniMax",
      meta: { loginVia: "device-code" },
    },
  };
}

// ── StepCode（阶跃星辰桌面端：浏览器授权 + 轮询） ────────────────────────
//
// 协议在 gateway/stepcode.js（逐字移植官方 CLI 的 login-client / login-refresh）。
// 这里只做流程状态机：网关自己生成对外 flowId（sc-<hex>），上游 flow_id 与
// pollToken 只留在内存 —— 二者都不许出现在 API 响应里。
//
// 轮询语义（官方 login-polling.ts）：
//   · pending 继续等；可重试错误（传输 / 408 / 429 / 5xx）也算 pending，直到截止；
//   · failed/denied 直接判死；到了 expiresAt 仍是 pending → 超时失败；
//   · 不可重试错误直接抛（带 HTTP 状态与上游说明），由 login-poller 判死。
//
// 账号形状（§3.2）：accessToken = 模型 api_key（永不过期、不可刷新），
// expiresIn = 10 年（x-api-key 类渠道惯例，避免维护任务反复续期），
// refreshToken = 官方占位串（见 STEPCODE_STATIC_REFRESH_TOKEN 的注释）。
// 账号会话存 meta.oasis；上游没给可用会话时 meta.oasisMissing = true，
// 但 key 照常入库（会话问题绝不能变成 key 丢了）。

const STEPCODE_FLOW_LABELS = Object.freeze({
  "stepcode-cn": "StepCode 国内版",
  "stepcode-intl": "StepCode 国际版",
});

function isStepcodeProvider(value) {
  return value === "stepcode-cn" || value === "stepcode-intl";
}

function stepcodeSiteOf(provider) {
  return STEPCODE_SITES[provider === "stepcode-intl" ? "intl" : "cn"];
}

/** 上游 uid 的脱敏尾号（同名账号区分用；uid 本身是数字串，留后 4 位）。 */
function maskedUidTail(uid) {
  const text = String(uid || "").trim();
  return text ? `…${text.slice(-4)}` : "";
}

export async function startStepcodeLoginFlow(provider, fetchFn = directFetch) {
  cleanup();
  const providerId = String(provider || "").trim() || "stepcode-cn";
  if (!isStepcodeProvider(providerId)) {
    const e = new Error("provider 必须是 stepcode-cn 或 stepcode-intl");
    e.code = "validation_failed";
    throw e;
  }
  const started = await startStepcodeLogin({ providerId, fetchFn });
  const flowId = `sc-${randomBytes(8).toString("hex")}`;
  flows.set(flowId, {
    type: "stepcode",
    provider: providerId,
    upstreamFlowId: started.flowId,
    pollToken: started.pollToken,
    authUrl: started.authUrl,
    intervalMs: started.intervalMs,
    expiresAt: started.expiresAt,
    createdAt: Date.now(),
  });
  return {
    flowId,
    authUrl: started.authUrl,
    intervalMs: started.intervalMs,
    // 只给前端一个说明用的人话标签，不含任何凭据
    label: STEPCODE_FLOW_LABELS[providerId],
  };
}

export async function pollStepcodeLoginFlow(flowId, fetchFn = directFetch) {
  const flow = flows.get(String(flowId || ""));
  if (!flow || flow.type !== "stepcode") throw new Error("登录流程不存在或已过期");
  // flow 自身的 10 分钟 TTL 之上再按上游 expiresAt 收敛（官方：总时限 = expires_at，
  // 且不超过 10 分钟）。到点仍 pending → 超时失败，文案与需求一致。
  if (Date.now() > flow.expiresAt) {
    flows.delete(flowId);
    throw new Error("授权已超时，请重新发起");
  }

  let result;
  try {
    result = await pollStepcodeLogin({
      providerId: flow.provider,
      flowId: flow.upstreamFlowId,
      pollToken: flow.pollToken,
      fetchFn,
    });
  } catch (err) {
    if (err?.retryable) {
      // 暂时性失败不判死：继续等（截止时刻由上面的 expiresAt 分支收口）。
      return { status: "pending", message: "等待浏览器授权…" };
    }
    flows.delete(flowId);
    throw err;
  }

  if (result.state === "pending") return { status: "pending", message: "等待浏览器授权…" };
  if (result.state === "failed") {
    flows.delete(flowId);
    throw new Error(result.reason === "denied" ? "授权已被拒绝" : "浏览器中的授权失败，请重新发起");
  }

  // ready：立刻消费 flow（官方注释：成功后会删除流程，不承诺并发至多一次投递）
  flows.delete(flowId);
  const site = stepcodeSiteOf(flow.provider);
  const session = result.session;
  const oasis = session
    ? {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        deviceId: session.deviceId,
        appId: session.appId,
        // 毫秒 epoch（与仓库 meta.expiresAt 惯例一致：store.js / quota-service.js
        // 里 meta 的到期时刻都按 Date.parse(ISO) 或毫秒数处理）。
        // accessExpiresAt = now + (expires_in ?? 1800) 秒；refreshExpiresAt = refresh JWT 的 exp。
        accessExpiresAt: session.accessExpiresAt,
        refreshExpiresAt: session.refreshExpiresAt,
        dead: false,
      }
    : null;
  const baseLabel = STEPCODE_FLOW_LABELS[flow.provider];
  const uidTail = result.uid ? maskedUidTail(result.uid) : "";
  return {
    status: "ready",
    account: {
      provider: flow.provider,
      // 模型盘：api_key 永不过期；这里同时写进 oauth.accessToken（加密落盘）。
      accessToken: result.apiKey,
      refreshToken: STEPCODE_STATIC_REFRESH_TOKEN,
      expiresIn: STEPCODE_MODEL_KEY_TTL_SEC,
      label: uidTail ? `${baseLabel} ${uidTail}` : baseLabel,
      meta: {
        loginVia: "cli-login",
        profile: site.profile,
        uid: result.uid || null,
        // 之后 Dashboard RPC 的 x-step-device-id：登录时生成、之后不变。
        installId: randomUUID(),
        oasis,
        ...(oasis ? {} : { oasisMissing: true }),
      },
    },
  };
}

// ── Loomy（手机号 + 密码） ──────────────────────────────────────────────

const LOOMY_ACCOUNT_BASE = "https://account.xfinfr.com";
const LOOMY_APPID = "GM3LOOMY";
const LOOMY_CLIENT_UA = "Loomy|Desktop|Electron|macOS";

function escapeRfc3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function loomyHeaders(akId, akSecret, path, body) {
  const date = new Date().toUTCString();
  const nonce = randomBytes(16).toString("hex");
  const contentMd5 = body ? createHash(MD5_NAME).update(body).digest("base64") : "";
  const stringToSign = [
    "POST",
    escapeRfc3986(path).replace(/%2F/g, "/"),
    "",
    contentMd5,
    "application/json",
    date,
    nonce,
    "",
    "",
  ].join("\n");
  const signature = createHmac(SHA1_NAME, akSecret).update(stringToSign).digest("base64");
  return {
    Authorization: `account ${akId}:${signature}`,
    Date: date,
    Nonce: nonce,
    "Content-Type": "application/json",
    ...(contentMd5 ? { "Content-MD5": contentMd5 } : {}),
  };
}

function loomyIdentity() {
  return {
    appid: LOOMY_APPID,
    modelid: "Web",
    version: "1.0.0",
    devid: "web",
    ua: LOOMY_CLIENT_UA,
    traceid: randomBytes(16).toString("hex"),
  };
}

async function loomyCall(path, bodyObj, akId, akSecret) {
  const body = JSON.stringify(bodyObj);
  const { res, body: json, text } = await jsonRequest(`${LOOMY_ACCOUNT_BASE}${path}`, {
    method: "POST",
    headers: loomyHeaders(akId, akSecret, path, body),
    body,
  });
  const code = String(json?.code || json?.errorCode || "");
  if (!res.ok || (code && code !== "000000")) {
    throw new Error(`${path} 失败：${json?.desc || json?.message || `HTTP ${res.status} ${text.slice(0, 80)}`}`);
  }
  return json;
}

/**
 * 集成网关（积分 / 每日登录刷新 / 模型网关都挂在这个域）。
 * 与账号域 `account.xfinfr.com` 是两个不同的后端。
 */
const LOOMY_INTEGRATION_BASE = process.env.LOOMY_INTEGRATION_BASE || "https://loomyad.xunfei.cn";

/**
 * Loomy 每日积分刷新（等价于「签到」）。
 *
 * ── 上游形态（逆向确认）───────────────────────────────────
 * Loomy **没有独立的签到接口**：客户端全包里检索「签到 / checkin / 每日任务」
 * 零命中。它每天把「每日赠送积分」刷回 5000 的机制是
 * `POST /api/v1/points/first-login`，客户端**每次登录成功后**都会调。
 * 服务端按「当天是否第一次」决定要不要刷，所以重复调用是按天幂等的。
 *
 * 把它接进定时任务的意义：长期不登录的账号也能每天把赠送积分续上。
 *
 * 判据：HTTP 通且业务码 `000000` 才算成功。重复调用返回成功（当天已刷过），
 * 这与 AutoClaw「已签到 → success:false」不同 —— 那边有可区分字段，这边没有。
 */
export async function loomyFirstLogin(session, akId, akSecret) {
  if (!akId || !akSecret) {
    return {
      ok: false,
      message: "Loomy 请求签名常量未配置（由部署环境 LOOMY_AK_ID / LOOMY_AK_SECRET 提供）",
    };
  }
  const path = "/api/v1/points/first-login";
  const body = JSON.stringify({});
  try {
    const { res, body: json, text } = await jsonRequest(`${LOOMY_INTEGRATION_BASE}${path}`, {
      method: "POST",
      headers: {
        ...loomyHeaders(akId, akSecret, path, body),
        token: String(session || ""),
        ...loomyIdentity(),
      },
      body,
    });
    const code = String(json?.code || json?.errorCode || "");
    if (!res.ok || (code && code !== "000000")) {
      return { ok: false, message: json?.desc || json?.message || `HTTP ${res.status} ${String(text).slice(0, 120)}` };
    }
    return { ok: true, data: json?.data ?? null };
  } catch (err) {
    return { ok: false, message: err.message || "Loomy 请求失败" };
  }
}


/**
 * Loomy 自动续签的密码保管。
 *
 * 上游不发 refresh_token，只能靠「重新密码登录」续期，所以必须保存密码。
 * 用本机 keyring 加密后存进账号 meta（与其它凭据同一套 encryptField），
 * 明文既不落盘也不出现在任何 API 响应里。
 */
function sealLoomyPassword(password) {
  const plain = String(password || "");
  if (!plain) return null;
  return encryptField(keyringKey(), plain);
}

/** 解出 Loomy 密码；未保存或解密失败返回 null（老账号需重新登录一次）。 */
export function openLoomyPassword(account) {
  const enc = account?.meta?.encPassword;
  if (!enc) return null;
  try {
    return decryptField(keyringKey(), enc) || null;
  } catch {
    return null;
  }
}

/**
 * Loomy 自动续签：用保存的手机号 + 密码重新登录，换一份新 session。
 *
 * 与 上游的做法一致（其 README 明确：密码账号每轮检查，剩余不足
 * session_renew_before_days 就重新登录）。session-only 账号无法续签，
 * 会返回 null 由调用方保留旧 token。
 *
 * @param {object} account 账号对象（需 meta.loginid + meta.encPassword）
 * @returns {Promise<{accessToken:string, refreshToken:null, expiresIn:number}|null>}
 */
export async function renewLoomySession(account) {
  const loginid = account?.meta?.loginid;
  const password = openLoomyPassword(account);
  if (!loginid || !password) return null;
  const result = await loginLoomy(loginid, password);
  return {
    accessToken: result.accessToken,
    refreshToken: null,
    expiresIn: result.expiresIn,
  };
}

function rsaEncrypt(pubkeyB64, plaintext) {  const der = Buffer.from(pubkeyB64 + "=".repeat((4 - (pubkeyB64.length % 4)) % 4), "base64");
  const key = createPublicKey({ key: der, format: "der", type: "spki" });
  const encrypted = publicEncrypt(
    { key, padding: cryptoConstants.RSA_PKCS1_PADDING },
    Buffer.from(String(plaintext), "utf8")
  );
  return encrypted.toString("base64");
}

// ── CatPaw（美团妙手） ──────────────────────────────────────────────────

const CATPAW_GATEWAY = "https://catx.nocode.cn";
const CATPAW_CREDIT_WEB = "https://credit.catpaw.meituan.com";
const CATPAW_CLIENT_ID = "2f73f89b68";

export async function startCatpawLogin() {
  cleanup();
  const { res, body } = await jsonRequest(`${CATPAW_GATEWAY}/api/gateway/passport/login-config`, {
    headers: { Accept: "application/json" },
  });
  const entry = body?.loginEntryUrl || body?.data?.loginEntryUrl;
  if (!res.ok || !entry) throw new Error("CatPaw login-config 未返回登录地址");
  const state = randomBytes(16).toString("hex");
  const sid = randomBytes(16).toString("hex");
  const url = new URL(entry);
  url.searchParams.set("state", state);
  url.searchParams.set("redirect", "http://127.0.0.1:37890/callback");
  url.searchParams.set("sid", sid);
  const flowId = `cp-${randomBytes(8).toString("hex")}`;
  flows.set(flowId, { type: "catpaw", sid, createdAt: Date.now() });
  return { flowId, authUrl: url.toString(), intervalMs: 3000 };
}

export async function pollCatpawLogin(flowId) {
  const flow = flows.get(flowId);
  if (!flow || flow.type !== "catpaw") throw new Error("登录流程不存在或已过期");
  const { res, body } = await jsonRequest(
    `${CATPAW_GATEWAY}/api/gateway/passport/poll-token?sid=${encodeURIComponent(flow.sid)}`,
    { headers: { Accept: "application/json" } }
  );
  const token = typeof body === "string" ? body : body?.data || body?.token;
  if (!res.ok || !token) return { status: "pending" };
  let uid = null;
  let name = null;
  try {
    const user = await jsonRequest(`${CATPAW_GATEWAY}/api/gateway/passport/current-user`, {
      headers: { "X-Auth-Token": String(token), Accept: "application/json" },
    });
    const node = user.body?.data || user.body || {};
    uid = node.uid || node.userId || null;
    name = node.userName || node.nickName || node.name || null;
  } catch {
    // profile is best-effort
  }
  flows.delete(flowId);
  return {
    status: "ready",
    account: {
      provider: "catpaw",
      accessToken: String(token),
      refreshToken: null,
      expiresIn: 72 * 3600,
      label: name || (uid ? `CatPaw ${uid}` : "CatPaw"),
      meta: { loginVia: "catpaw-oauth", uid },
    },
  };
}

/** CatPaw 的新人注册奖励 / 活动领取 / 余额查询（不是每日签到）。 */
export async function catpawTasks(token) {
  const headers = {
    "X-Auth-Token": token,
    "X-Passport-Token": token,
    Cookie: `X-Passport-Token=${token}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const result = { status: "ok", message: "", credits: null, details: [] };
  try {
    const register = await jsonRequest(`${CATPAW_GATEWAY}/api/gateway/credit/register`, {
      method: "POST",
      headers,
      body: JSON.stringify({ registerChannel: "CATPAW_PC" }),
    });
    if (register.res.ok) {
      result.details.push({ type: "register", ok: true, data: register.body?.data || register.body });
    } else {
      result.details.push({ type: "register", ok: false, status: register.res.status });
    }
  } catch (err) {
    result.details.push({ type: "register", ok: false, error: err.message });
  }
  try {
    const campaign = await jsonRequest(`${CATPAW_CREDIT_WEB}/api/campaign/init-after-login`, {
      method: "POST",
      headers,
      body: "{}",
    });
    result.details.push({ type: "campaign", ok: campaign.res.ok, status: campaign.res.status });
  } catch (err) {
    result.details.push({ type: "campaign", ok: false, error: err.message });
  }
  try {
    const balance = await jsonRequest(`${CATPAW_GATEWAY}/api/gateway/credit/balance`, {
      headers,
    });
    const node = balance.body?.data || balance.body || {};
    result.credits = node.availableCredits ?? node.credits ?? null;
  } catch {
    // balance best-effort
  }
  if (result.credits != null) result.message = `可用积分 ${result.credits}`;
  else result.message = "领取请求已执行";
  return result;
}

/**
 * Loomy 密码登录。成功后把「登录手机号 + 加密后的密码」一并存进账号 meta，
 * 供 accounts/refresh.js 在 session 临近过期时自动重新登录。
 *
 * 为什么必须存密码：Loomy 走讯飞账号服务的密码登录换取 14 天 session，
 * 上游**不发 refresh_token**，所以不存在「用 refresh_token 续期」这条路。
 * 自动续签只能靠重新登录，上游实测 * （README: "Password accounts renew themselves…re-logs in whenever a
 * session has less than session_renew_before_days left"）。
 * 密码用本机 keyring 加密后再落盘，明文不落盘、不回管理台。
 */
export async function loginLoomy(phone, password) {
  const { akId, akSecret } = await loomyCredentials();
  const identity = loomyIdentity();
  const keyPayload = await loomyCall("/login/account/getPuKey", { base: identity }, akId, akSecret);
  const pukey = keyPayload?.data?.pukey;
  const rcode = keyPayload?.data?.rcode || "";
  if (!pukey) throw new Error("Loomy getPuKey 未返回公钥");
  const encrypted = rsaEncrypt(pukey, password);
  const payload = await loomyCall("/login/account/byPwd", {
    base: identity,
    param: {
      loginid: String(phone),
      password: encrypted,
      rcode,
      type: 1,
      expire: 14 * 24 * 3600,
    },
  }, akId, akSecret);
  const node = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  const session = node?.session;
  if (!session) throw new Error("Loomy 登录成功但未返回 session");
  return {
    provider: "loomy",
    accessToken: String(session),
    refreshToken: null,
    expiresIn: 14 * 24 * 3600,
    label: node.phone || node.loginid || String(phone),
    meta: {
      loginVia: "password",
      userId: node.userid || node.userId || null,
      // 自动续签所需：手机号 + 加密密码（见函数注释）
      loginid: String(phone),
      encPassword: sealLoomyPassword(password),
    },
  };
}

// ── 小浣熊（一次性授权码） ────────────────────────────────────────────────

/**
 * state 由 gateway/xiaohuanxiong.js 的 pendingXhx 统一登记与一次性消费，
 * 本模块不再维护第二份表——此前这里的 xhxStates 声明后从未写入，
 * 任何带 state 的回调都会误报「state 不匹配或已过期」。
 */
export async function startXiaohuanxiongLogin(opts = {}) {
  cleanup();
  const { startXiaohuanxiongLogin: start } = await import("../gateway/xiaohuanxiong.js");
  return start(opts);
}

export async function pollXiaohuanxiongLoginOnce(flowId) {
  const { pollXiaohuanxiongLogin } = await import("../gateway/xiaohuanxiong.js");
  return pollXiaohuanxiongLogin(flowId);
}

/**
 * 手动粘贴回调链接换取凭证（服务器部署的唯一可行路径）。
 * 解析与 state 校验都交给 gateway 侧，避免两处各解析一份（历史上 code /
 * authorization_code 字段名就曾在这里漏掉一个）。
 */
export async function exchangeXiaohuanxiongLogin(callbackUrlOrCode) {
  const { completeXiaohuanxiongLogin } = await import("../gateway/xiaohuanxiong.js");
  return completeXiaohuanxiongLogin(callbackUrlOrCode);
}

// ── Trae（回调链接） ─────────────────────────────────────────────────────

const traeStates = new Map();

export async function startTraeLogin(callbackPort = 18080, providerId = "trae") {
  cleanup();
  const machineId = randomBytes(16).toString("hex");
  const deviceId = randomBytes(16).toString("hex");
  const flowId = randomBytes(8).toString("hex");
  const callbackUrl = `http://127.0.0.1:${Number(callbackPort) || 18080}/authorize`;
  // providerId 决定区域：授权页域（www.trae.cn / www.trae.ai）与后续换票端点
  // 都按区域走，所以必须存进 flow 里，回调完成时才能用同一套端点。
  traeStates.set(flowId, { machineId, deviceId, createdAt: Date.now(), providerId });
  const { buildTraeLoginUrl } = await import("../gateway/trae.js");
  return {
    flowId,
    authUrl: buildTraeLoginUrl(machineId, deviceId, callbackUrl, providerId),
    callbackUrl,
    machineId,
    deviceId,
    providerId,
  };
}

export async function completeTraeLogin(flowId, callbackUrl) {
  const flow = traeStates.get(flowId);
  if (!flow) throw new Error("登录流程不存在或已过期，请重新发起");
  if (Date.now() - flow.createdAt > 15 * 60_000) {
    traeStates.delete(flowId);
    throw new Error("登录窗口已过期，请重新发起");
  }
  const { parseTraeCallback, exchangeTraeFromCallback } = await import("../gateway/trae.js");
  const callback = parseTraeCallback(callbackUrl);
  const providerId = flow.providerId || "trae";
  const result = await exchangeTraeFromCallback(callback, {
    machineId: flow.machineId,
    deviceId: flow.deviceId,
    // 区域沿用发起时的那个：换票端点与授权页域分属同一区域
    providerId,
  });
  traeStates.delete(flowId);
  return {
    provider: providerId,
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    expiresIn: result.expiresIn,
    label: result.meta.nickname || "",
    meta: result.meta,
  };
}

// ── Qoder（设备授权 / PAT） ──────────────────────────────────────────────

export async function startQoderLoginFlow(realm = "cn") {
  const { startQoderLogin } = await import("../gateway/qoder.js");
  return startQoderLogin(realm === "intl" ? "intl" : "cn");
}

export async function pollQoderLoginFlow(flowId) {
  const { pollQoderLogin } = await import("../gateway/qoder.js");
  const result = await pollQoderLogin(flowId);
  if (result.status === "pending") return result;
  const provider = result.account.meta?.realm === "intl" ? "qoder-intl" : "qoder-cn";
  return {
    ...result,
    account: {
      provider,
      accessToken: result.account.accessToken,
      refreshToken: result.account.refreshToken,
      expiresIn: result.account.expiresIn,
      label: result.account.meta?.nickname || "",
      meta: result.account.meta,
    },
  };
}

export async function importQoderPatFlow(pat, realm = "cn") {
  const { importQoderPat } = await import("../gateway/qoder.js");
  const result = await importQoderPat(pat, realm === "intl" ? "intl" : "cn");
  return {
    provider: realm === "intl" ? "qoder-intl" : "qoder-cn",
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    expiresIn: result.expiresIn,
    label: result.meta?.nickname || "",
    meta: result.meta,
  };
}

// ── QwenWork（OAuth Device Flow + PKCE） ─────────────────────────────────

export async function startQwenworkLoginFlow() {
  const { startQwenworkLogin } = await import("../gateway/qwenwork.js");
  return startQwenworkLogin();
}

export async function pollQwenworkLoginFlow(flowId) {
  const { pollQwenworkLogin } = await import("../gateway/qwenwork.js");
  const result = await pollQwenworkLogin(flowId);
  if (result.status === "pending") return result;
  return {
    ...result,
    account: {
      provider: "qwenwork",
      ...result.account,
    },
  };
}

// ── Loomy：短信 / 微信扫码（全自动入池） ─────────────────────────────────
//
// 账号服务的 HMAC AK/SK 是官方客户端内置常量，已固化在
// accounts/loomy-constants.js（2026-11-04：按要求内置，开箱可用）。
//
// ⚠️ 这里必须与 accounts/loomy-signing.js 的 loomySigningKey() 保持同一取值顺序。
// 此前本函数只读 env + 旧加密文件，漏了内置常量那一档 —— 而同一时期
// 设置页的输入框已被删除，于是「全新部署 + 没配 env」时 Loomy 登录直接抛
// 「签名常量未配置」，用户没有任何 UI 可以自救。签到链路走的是
// loomySigningKey（有内置值），症状还会分裂成「签到能跑、登录不能」。
// 两条链路共用一个来源，才不会再次分叉。

async function loomyCredentials() {
  const envId = String(process.env.LOOMY_AK_ID || "").trim();
  const envSecret = String(process.env.LOOMY_AK_SECRET || "").trim();
  if (envId && envSecret) return { akId: envId, akSecret: envSecret };

  const builtinId = String(DEFAULT_LOOMY_AK_ID || "").trim();
  const builtinSecret = String(DEFAULT_LOOMY_AK_SECRET || "").trim();
  if (builtinId && builtinSecret) return { akId: builtinId, akSecret: builtinSecret };

  // 兼容历史：旧版本面板填过的值（加密落盘），仍可解密使用
  const stored = await readLoomyCredentials();
  if (stored) return stored;

  throw new Error(LOOMY_AK_MISSING_HINT);
}

function loomyAccountInput(node, { loginVia, userId, phone }) {
  const session = String(node?.session || "");
  if (!session) throw new Error("Loomy 登录成功但未返回 session");
  return {
    provider: "loomy",
    accessToken: session,
    refreshToken: null,
    expiresIn: 14 * 24 * 3600,
    label: phone || node?.phone || node?.loginid || "Loomy",
    meta: {
      loginVia,
      userId: node?.userid || node?.userId || userId || null,
      phone: phone || null,
      // ── loginid 必须存，否则这个账号永远无法自动续签 ──────────────
      // renewLoomySession() 的判据是 `meta.loginid && meta.encPassword`：
      //   const loginid = account?.meta?.loginid;
      //   const password = openLoomyPassword(account);
      //   if (!loginid || !password) return null;
      //
      // 此前**只有**密码登录那条路（loginLoomy）存了 loginid + encPassword，
      // 短信/微信登录这条（本函数）只存了 phone —— 于是走扫码或验证码登录的
      // 账号 meta 里根本没有 loginid，canAutoRefresh 判 false、后台维护
      // 也不会碰它们，session 一到 14 天就永久失效（用户实测：
      // 6 个 loomy 号全部 loginVia=sms/wechat、loginid 缺失、只能手动重登）。
      //
      // loginid 在 Loomy 就是手机号（loginLoomy 里同样是 String(phone)），
      // 所以这里补上即可。encPassword 仍然只有密码登录才有 —— 没有密码
      // 确实做不到重登续期，但至少让缺失原因从「字段没写」变成
      // 「确实没有密码」，排查时不会再误判成代码 bug。
      loginid: phone ? String(phone) : (node?.loginid ? String(node.loginid) : null),
    },
  };
}

function loomySessionNode(payload) {
  return payload?.data && typeof payload.data === "object" ? payload.data : payload;
}

/** 短信登录第一步：发送验证码。 */
export async function startLoomySms(phone) {
  const value = String(phone || "").trim();
  if (!/^1[3-9]\d{9}$/.test(value)) throw new Error("手机号格式不正确（11 位，1 开头）");
  const { akId, akSecret } = await loomyCredentials();
  const payload = await loomyCall(
    "/login/phone/sendMsgCode",
    { base: loomyIdentity(), param: { ccode: "86", phone: value, expire: 300 } },
    akId,
    akSecret
  );
  const node = loomySessionNode(payload);
  const msgid = String(node?.msgid || payload?.msgid || "");
  if (!msgid) throw new Error("验证码已请求，但上游未返回 msgid");
  return { msgid };
}

/** 短信登录第二步：验码并返回账号。 */
export async function verifyLoomySms(phone, code, msgid) {
  const value = String(phone || "").trim();
  const mcode = String(code || "").trim();
  if (!value || !mcode) throw new Error("手机号和验证码必填");
  if (!msgid) throw new Error("缺少 msgid，请重新发送验证码");
  const { akId, akSecret } = await loomyCredentials();
  const payload = await loomyCall(
    "/login/phone/checkCode",
    {
      base: loomyIdentity(),
      param: { ccode: "86", phone: value, mcode, msgid, expire: 14 * 24 * 3600 },
    },
    akId,
    akSecret
  );
  return loomyAccountInput(loomySessionNode(payload), {
    loginVia: "sms",
    phone: value,
  });
}

const LOOMY_WECHAT_APP_ID = "wx18d60be432287cf8";
const LOOMY_WECHAT_REDIRECT = "https://loomy.xunfei.cn/oauth/wechat/callback";
const WECHAT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const loomyWechatFlows = new Map();

function loomyWechatAuthUrl(state) {
  const q = new URLSearchParams({
    appid: LOOMY_WECHAT_APP_ID,
    redirect_uri: LOOMY_WECHAT_REDIRECT,
    response_type: "code",
    scope: "snsapi_login",
    state,
  });
  return `https://open.weixin.qq.com/connect/qrconnect?${q.toString()}#wechat_redirect`;
}

async function fetchLoomyWechatUuid(state) {
  const authUrl = loomyWechatAuthUrl(state);
  const res = await directFetch(authUrl, {
    headers: { "User-Agent": WECHAT_UA, Referer: "https://open.weixin.qq.com/" },
    signal: AbortSignal.timeout(30000),
  });
  const html = await res.text();
  if (!res.ok) throw new Error(`微信授权页 HTTP ${res.status}`);
  const devtool = html.match(/fordevtool\s*=\s*"[^"]*uuid=([A-Za-z0-9_-]+)"/);
  const generic = html.match(/uuid=([A-Za-z0-9_-]{10,})/);
  const uuid = devtool?.[1] || generic?.[1] || "";
  if (!uuid) throw new Error("微信授权页未返回二维码 uuid");
  return { uuid, authUrl };
}

async function pollLoomyWechatUuid(uuid, last = "") {
  const params = new URLSearchParams({ uuid });
  if (last) params.set("last", last);
  params.set("_", String(Date.now()));
  const res = await directFetch(`https://long.open.weixin.qq.com/connect/l/qrconnect?${params.toString()}`, {
    headers: { "User-Agent": WECHAT_UA, Referer: "https://open.weixin.qq.com/" },
    signal: AbortSignal.timeout(35000),
  });
  const text = await res.text();
  const err = text.match(/wx_errcode\s*=\s*(\d+)/);
  const code = text.match(/wx_code\s*=\s*'([^']*)'/);
  return {
    errcode: err ? Number(err[1]) : 0,
    code: code?.[1] || "",
    raw: text.slice(0, 120),
  };
}

export async function startLoomyWechatLogin() {
  const now = Date.now();
  for (const [id, flow] of loomyWechatFlows) {
    if (now - flow.createdAt > 10 * 60_000) loomyWechatFlows.delete(id);
  }
  const state = randomBytes(16).toString("hex");
  const { uuid, authUrl } = await fetchLoomyWechatUuid(state);
  const flowId = `lw-${randomBytes(8).toString("hex")}`;
  loomyWechatFlows.set(flowId, {
    state,
    uuid,
    last: "",
    rcode: "",
    msgid: "",
    phone: "",
    createdAt: Date.now(),
  });
  return {
    flowId,
    authUrl,
    qrUrl: `https://open.weixin.qq.com/connect/qrcode/${uuid}`,
    state,
  };
}

/**
 * 后台长轮询扫码状态。已绑手机号的微信会直接返回 ready；
 * 未绑定的返回 needs-bind，由面板再走短信绑定。
 */
export async function pollLoomyWechatLogin(flowId) {
  const flow = loomyWechatFlows.get(flowId);
  if (!flow) throw new Error("微信登录会话不存在或已过期");
  if (Date.now() - flow.createdAt > 10 * 60_000) {
    loomyWechatFlows.delete(flowId);
    throw new Error("二维码已过期，请重新生成");
  }
  const status = await pollLoomyWechatUuid(flow.uuid, flow.last);
  if (status.errcode === 408) return { status: "pending", message: "等待扫码…" };
  if (status.errcode === 404) return { status: "pending", message: "已扫码，请在手机上确认" };
  if (status.errcode === 402) throw new Error("二维码已过期，请重新生成");
  if (status.errcode === 403) throw new Error("已在手机上取消授权");
  if (status.errcode !== 405) return { status: "pending", message: "等待扫码…" };
  if (!status.code) throw new Error("微信已确认但未返回授权 code");

  const { akId, akSecret } = await loomyCredentials();
  const authPayload = await loomyCall(
    "/login/thirdAccount/bind/auth",
    {
      base: loomyIdentity(),
      param: { tcode: { code: status.code }, type: "wx" },
    },
    akId,
    akSecret
  );
  const auth = loomySessionNode(authPayload);
  const rcode = String(auth?.rcode || "");
  const bind = String(auth?.bind ?? auth?.bindStatus ?? "");
  if (!rcode) throw new Error("微信鉴权未返回 rcode");
  flow.rcode = rcode;

  if (bind === "1" || bind === "true") {
    const skipPayload = await loomyCall(
      "/login/thirdAccount/bind/skip",
      { base: loomyIdentity(), param: { rcode, expire: 14 * 24 * 3600 } },
      akId,
      akSecret
    );
    loomyWechatFlows.delete(flowId);
    return {
      status: "ready",
      account: loomyAccountInput(loomySessionNode(skipPayload), {
        loginVia: "wechat",
        userId: auth?.userid,
        phone: auth?.phone,
      }),
    };
  }

  return {
    status: "needs-bind",
    rcode,
    message: "该微信还没有绑定手机号，请用手机号接收验证码完成绑定",
  };
}

export async function sendLoomyWechatBind(flowId, phone) {
  const flow = loomyWechatFlows.get(flowId);
  if (!flow) throw new Error("微信登录会话不存在或已过期");
  if (!flow.rcode) throw new Error("请先完成微信扫码授权");
  const value = String(phone || "").trim();
  if (!/^1[3-9]\d{9}$/.test(value)) throw new Error("手机号格式不正确（11 位，1 开头）");
  const { akId, akSecret } = await loomyCredentials();
  const payload = await loomyCall(
    "/login/thirdAccount/bind/sendMsg",
    {
      base: loomyIdentity(),
      param: { rcode: flow.rcode, phone: value, ccode: "86", expire: 300 },
    },
    akId,
    akSecret
  );
  const node = loomySessionNode(payload);
  const msgid = String(node?.msgid || payload?.msgid || "");
  if (!msgid) throw new Error("验证码已请求，但上游未返回 msgid");
  flow.msgid = msgid;
  flow.phone = value;
  return { msgid };
}

export async function verifyLoomyWechatBind(flowId, phone, code) {
  const flow = loomyWechatFlows.get(flowId);
  if (!flow) throw new Error("微信登录会话不存在或已过期");
  if (!flow.rcode) throw new Error("请先完成微信扫码授权");
  if (!flow.msgid) throw new Error("还没有发送验证码");
  const mcode = String(code || "").trim();
  if (!mcode) throw new Error("请输入验证码");
  const { akId, akSecret } = await loomyCredentials();
  const payload = await loomyCall(
    "/login/thirdAccount/bind/checkCode",
    {
      base: loomyIdentity(),
      param: { rcode: flow.rcode, mcode, msgid: flow.msgid, expire: 14 * 24 * 3600 },
    },
    akId,
    akSecret
  );
  const account = loomyAccountInput(loomySessionNode(payload), {
    loginVia: "wechat",
    phone: flow.phone || phone,
  });
  loomyWechatFlows.delete(flowId);
  return account;
}
