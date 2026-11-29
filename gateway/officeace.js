import { randomBytes } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { jwtExpSeconds } from "../util/token.js";

/**
 * OfficeAce（华为云果办 / OfficeClaw / jiuwenclaw）适配器。
 *
 * ── 上游本身就是 OpenAI 兼容 ──────────────────────────────
 * chat 打 `{base}/v2/chat/completions`，鉴权是一个 Basic 头
 * （`model_app_key:model_app_secret`）。桌面端只是把这张表落在本机
 * `~/.office-claw/.jiuwenclaw/config/routing_state/users/<账号ID>/models.json`
 * —— 是读文件，不是中间人抓包。
 *
 * ── 凭据分两层（别混）───────────────────────────────────
 *   · **网关凭据**：`model_app_key` / `model_app_secret`，给 chat 用，**不过期**；
 *   · **临时凭据**：`HSTA…` 的 AK/SK + `security_token` + `project_id`，实测 2 小时，
 *     只用来签控制面（问云端要配额、续期）。
 * 只导入网关凭据的账号也能聊天，只是查不了配额 —— 前端应显示「未配置查询」而不是失败。
 *
 * ── 两个实测坑 ───────────────────────────────────────────
 *   1. **推理预算**：上游把 `max_tokens` 当「推理 + 正文」的总预算，给小了会
 *      HTTP 200 但**正文空串**（`finish_reason=length`，reasoning 吃掉全部）。
 *      这里的做法是**追加**一个下限，不是 `max()` —— max() 会改掉「只要 1 个
 *      token」的意图。
 *   2. **`thinking` 参数**：`glm-5.3` 系列不收 `thinking:{"type":"disabled"}`，
 *      上游回 400。本家**从不注入** thinking，客户端自带时 400 原样透传。
 */

/** 推理预算的追加量（上游把 max_tokens 当总预算）。 */
const REASONING_ALLOWANCE = 1024;
/** 小于这个值的 max_tokens 原样透传（客户端要的就是最小输出）。 */
const TINY_MAX_TOKENS = 16;

/**
 * 把模型网关基址规范成 `https://<host>/v2`。
 * 输入可能是 `https://host`、`https://host/v2`、`https://host/v2/`，
 * 也可能是**裸域名**（上游 `model_api_url_base` 实测就是这种：
 * `modelgw-0009.officeace.cn-southwest-2.huaweicloud-agentarts.com`，
 * 没有协议头）。旧实现直接 `new URL(text)` 会抛错并返回空串，
 * 于是聊天报「OfficeAce 缺少模型网关基址」。这里统一补 `https://`。
 */
export function normalizeOfficeAceBase(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    return "";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "";
  const path = url.pathname.replace(/\/+$/, "");
  const basePath = /\/v2$/.test(path) ? path : `${path}/v2`;
  return `${url.origin}${basePath}`;
}

/** Basic 鉴权头：`model_app_key:model_app_secret`。 */
export function officeAceAuthHeader(key, secret) {
  const token = Buffer.from(`${String(key || "")}:${String(secret || "")}`, "utf8").toString("base64");
  return `Basic ${token}`;
}

/**
 * 解析账号凭据。
 * 支持两种入池形态：`key||secret` 或 JSON（含 baseUrl）。
 */
export function parseOfficeAceCredential(token) {
  const text = String(token || "").trim();
  // JSON 形态：{ modelAppKey, modelAppSecret, baseUrl }
  if (text.startsWith("{")) {
    try {
      const json = JSON.parse(text);
      return {
        key: String(json.modelAppKey || json.key || ""),
        secret: String(json.modelAppSecret || json.secret || ""),
        base: normalizeOfficeAceBase(json.baseUrl || json.base_url || ""),
      };
    } catch {
      return null;
    }
  }
  // `key||secret@baseUrl` 或 `key||secret`
  const at = text.lastIndexOf("@");
  const body = at > 0 ? text.slice(0, at) : text;
  const base = at > 0 ? normalizeOfficeAceBase(text.slice(at + 1)) : "";
  const sep = body.indexOf("||");
  if (sep < 0) return { key: body, secret: "", base };
  return { key: body.slice(0, sep), secret: body.slice(sep + 2), base };
}

/** 推理预算追加（不是 max()，见模块头坑 1）。 */
export function applyReasoningAllowance(maxTokens) {
  const value = Number(maxTokens);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  if (value < TINY_MAX_TOKENS) return value;
  return value + REASONING_ALLOWANCE;
}

/**
 * 控制面临时凭据续期（`POST {sts}/v1/oauth2/tokens`，refresh_token 授予）。
 *
 * ── 为什么必须有 ────────────────────────────────────────────
 * OfficeAce 凭据分两层：**网关 Basic**（chat 用，不过期）与**控制面临时
 * AK/SK/STS**（余额/签到/倍率用，实测 ~2 小时）。登录时其实已经把续期要的三件
 * 都存进了 meta（`refreshToken` + `dpopKeyPair` + `expiresAt`），但**没有任何
 * 消费方** —— 2 小时后余额/签到静默 401，面板读起来像「上游未提供余额接口」，
 * 用户只能删号重登。
 *
 * ── 两个必须照抄的点（上游实测 oauth.rs::refresh）──────────────
 *   1. **DPoP 必须用登录那把私钥**（jwk 要与授权时一致），不能每次新生成；
 *   2. **refresh_token 一次性轮换** —— 响应里给了新的就必须落盘替换，旧串重放
 *      会得到 STS5.1806。返回 metaPatch 让调用方整块回写。
 *
 * 失败抛 `credential_invalid`（refresh token 被拒 = 永久失效，重试无意义），
 * 其余错误原样抛出（网络/5xx 属临时，调用方按降级处理）。
 */
export async function refreshOfficeAceCredential(stored) {
  const refreshToken = String(stored?.refreshToken || "").trim();
  if (!refreshToken) {
    throw new Error("OfficeAce 账号没有 refresh token，只能重新登录授权");
  }
  const rtExp = jwtExpSeconds(refreshToken);
  if (rtExp > 0 && rtExp * 1000 <= Date.now()) {
    const expiredAt = new Date(rtExp * 1000).toISOString().slice(0, 16).replace("T", " ");
    const err = new Error(`OfficeAce refresh_token 已于 ${expiredAt} UTC 过期（最长有效期 30 天），需重新登录`);
    err.code = "credential_invalid";
    err.upstreamCode = "REFRESH_EXPIRED";
    throw err;
  }
  const dpop = stored?.dpopKeyPair;
  if (!dpop?.privateKeyJwk || !dpop?.publicKeyJwk) {
    throw new Error("OfficeAce 缺少 DPoP 私钥，无法续期，请重新登录");
  }
  const { dpopProof } = await import("./officeace-login.js");
  const proof = await dpopProof(dpop.privateKeyJwk, dpop.publicKeyJwk, "POST", OFFICEACE_TOKEN_URL);
  const form = [
    ["client_id", OFFICEACE_CLIENT_ID],
    ["grant_type", "refresh_token"],
    ["refresh_token", refreshToken],
  ]
    .map(([k, v]) => `${encodeForm(k)}=${encodeForm(v)}`)
    .join("&");
  const res = await directFetch(OFFICEACE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      DPoP: proof,
    },
    body: form,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  if (!res.ok) {
    const upstreamCode = String(payload?.error_code || payload?.error || "").trim();
    const detail = payload?.error_description || payload?.error_msg || payload?.error || text.slice(0, 120);
    const err = new Error(`OfficeAce 续期被拒（HTTP ${res.status}）：${detail}`);
    if (upstreamCode) err.upstreamCode = upstreamCode;
    // 一次性令牌被拒（重放/过期/吊销）→ 永久失效，重试无用
    if (res.status === 400 || res.status === 401 || res.status === 403
      || /STS5\.180[467]|has been used|expired|invalid_grant/i.test(`${upstreamCode} ${detail}`)) {
      err.code = "credential_invalid";
    }
    throw err;
  }
  const credentials = payload?.credentials || {};
  const accessKeyId = String(credentials.access_key_id || "").trim();
  const secretAccessKey = String(credentials.secret_access_key || "").trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("OfficeAce 续期响应没有新的 AK/SK");
  }
  const expiresAt = String(credentials.expiration || payload?.expires_at || "");
  return {
    accessKeyId,
    secretAccessKey,
    securityToken: String(credentials.security_token || "").trim(),
    projectId: String(credentials.project_id || stored.projectId || "").trim(),
    expiresAt,
    // 轮换后的 token：没给就沿用旧的（一次性令牌下沿用也只是再赌一次）
    refreshToken: String(payload?.refresh_token || "").trim() || refreshToken,
  };
}

/** accounts/refresh.js 的分派入口：返回 sealOAuth 认的形状。 */
export async function refreshOfficeAce(meta, refreshTokenValue) {
  // 实际落盘形态（server/api/remote-login.js::importOfficeAceAccount）是**扁平**的：
  //   · `oauth.accessToken` = `key||secret@baseUrl`（网关 Basic，chat 用，**不过期**）
  //   · `oauth.refreshToken` = 控制面一次性 refresh token（由分派点传入）
  //   · `meta` 里平铺 accessKeyId / secretAccessKey / securityToken / projectId /
  //     expiresAt / dpopKeyPair
  // 续期材料从这几个字段就地拼；accessToken 用调用方传来的**原值**原样带回
  // ——网关 Basic 不在本轮刷新的范围，自己拼 `${meta.modelAppKey}||…` 会是空串
  // （那个 key 从来没存进 meta，它在 accessToken 里），反而把 chat 凭据清掉。
  const stored = {
    refreshToken: String(refreshTokenValue || "").trim(),
    accessKeyId: meta?.accessKeyId || "",
    secretAccessKey: meta?.secretAccessKey || "",
    securityToken: meta?.securityToken || "",
    projectId: meta?.projectId || "",
    dpopKeyPair: meta?.dpopKeyPair || null,
  };
  if (!stored.refreshToken || !stored.dpopKeyPair) return null;
  try {
    const fresh = await refreshOfficeAceCredential(stored);
    // expiresIn 由上游到期时刻算，别写死（临时凭据实测约 2 小时）
    const expiry = new Date(String(fresh.expiresAt || "")).getTime();
    const expiresIn = Number.isFinite(expiry)
      ? Math.max(60, Math.floor((expiry - Date.now()) / 1000))
      : 7200;
    return {
      // 原样带回：网关 Basic（chat）凭据不在本轮刷新范围
      accessToken: meta?.accessToken || "",
      // 一次性令牌被轮换：必须把新的写回 oauth.refreshToken，否则下次重放旧的 → 1806
      refreshToken: fresh.refreshToken,
      expiresIn,
      // 控制面短期材料平铺回 meta（与登录落盘同形状）
      metaPatch: {
        accessKeyId: fresh.accessKeyId,
        secretAccessKey: fresh.secretAccessKey,
        securityToken: fresh.securityToken,
        projectId: fresh.projectId || stored.projectId,
        expiresAt: fresh.expiresAt,
      },
    };
  } catch (err) {
    if (err?.code === "credential_invalid") {
      const wrapped = new Error(`OfficeAce 控制面凭据已失效（${err.message.slice(0, 120)}），需重新登录`);
      wrapped.code = "credential_invalid";
      if (err.upstreamCode) wrapped.upstreamCode = err.upstreamCode;
      throw wrapped;
    }
    throw err;
  }
}

/** STS 令牌端点 / client_id（与 officeace-login.js 同常量，集中在此避免漂移）。 */
const OFFICEACE_TOKEN_URL = "https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens";
const OFFICEACE_CLIENT_ID = "pdp5_for_agentarts";

/** application/x-www-form-urlencoded 值编码（空格→%20，与上游实测 同口径）。 */
function encodeForm(value) {
  return encodeURIComponent(String(value));
}

/** 按模型返回上游 max_tokens 硬上限（对齐 officeace2api 实测值；0 表示不额外钳制）。 */
export function officeAceMaxTokensCeiling(modelId) {
  const m = String(modelId || "").toLowerCase();
  if (m.startsWith("glm-5")) return 131_072;
  if (m.startsWith("deepseek")) return 393_216;
  return 0;
}

/** 净化并整形 OfficeAce 聊天请求体（对齐 officeace2api/src/upstream.mjs）。 */
export function sanitizeOfficeAceChatBody(body, modelId) {
  const effectiveModel = String(modelId || body?.model || "");
  body.model = effectiveModel;
  body.stream = true;
  if (/^glm-5/i.test(effectiveModel)) {
    delete body.thinking;
    delete body.enable_thinking;
    delete body.reasoning_effort;
    delete body.stream_options;
  } else {
    body.stream_options = { ...(body.stream_options || {}), include_usage: true };
  }
  const adjusted = applyReasoningAllowance(body.max_tokens);
  if (adjusted !== undefined) {
    const ceiling = officeAceMaxTokensCeiling(effectiveModel);
    body.max_tokens = ceiling > 0 ? Math.min(adjusted, ceiling) : adjusted;
  }
  return body;
}

export async function callOfficeAceChat({ token, bodyBuffer, modelId, meta = {} }) {
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  const cred = parseOfficeAceCredential(token);
  if (!cred?.key) throw new Error("OfficeAce 账号凭据无效（需要 model_app_key/model_app_secret）");
  const base = normalizeOfficeAceBase(meta.baseUrl || cred.base);
  if (!base) throw new Error("OfficeAce 缺少模型网关基址（model_api_url_base）");

  sanitizeOfficeAceChatBody(body, modelId || body.model);

  const res = await directFetch(`${base}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: officeAceAuthHeader(cred.key, cred.secret),
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "Chat-Id": randomBytes(16).toString("hex"),
      "Session-Id": randomBytes(16).toString("hex"),
      lang: "en",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });
  if (res.status === 401) {
    const err = new Error(`OfficeAce 鉴权失败（HTTP ${res.status}）`);
    err.code = "credential_invalid";
    throw err;
  }
  if (res.status === 403) {
    const text = await res.clone().text().catch(() => "");
    if (/APIG\.1009|AppKey|AppSecret|Unauthorized|invalid/i.test(text)) {
      const err = new Error(`OfficeAce 鉴权失败（HTTP 403）：${text.slice(0, 120)}`);
      err.code = "credential_invalid";
      throw err;
    }
  }
  return res;
}

/**
 * 拉取上游模型目录（`GET {base}/models`，只用**网关 Basic**）。
 *
 * 上游是 OpenAI 兼容网关，模型列表也走同一个 `/v2` 基址、同一套 Basic 鉴权
 * ——不需要控制面 V11 签名。此前没实现，面板显示的是内置静态兜底表（3 条），
 * 而「刷新模型」还会把它报成「上游没有公开模型列表接口」，那是**事实错误**：
 * 接口是有的（上游实测 models.rs 走的就是它）。
 *
 * 返回账号页统一的模型形状（id/name），倍率由上层 applyDynamicProviderModels 收。
 * 无凭据/基址时返回 null（调用方按「不支持」处理，不报错）。
 */
/**
 * 模型列表：模型网关 `/models`，**Basic 认证**。
 *
 * ── 逆向依据（D:\OfficeAce\packages\api\dist\chunk-UEENO6BL.js::Vr）────
 * 客户端这样拉模型：
 *
 *     for (const base of [ <...>/v2, <...>/v1 ]) {
 *       GET `${base}/models`
 *       headers: { Authorization: `Basic ${base64(appKey:appSecret)}` }
 *       if (!ok) continue;             // 失败就换下一个版本
 *       if (models.length) break;
 *     }
 *
 * 也就是 **v2 优先、v1 兜底**，两个都用 Basic（不是 V11 签名）。
 * 地址与 AK/SK 来自订阅响应的 `model_infos[0]`：
 *     model_api_url_base / model_auth_info.model_app_key / model_app_secret
 *
 * 之前只打一个 base、没有 v1 回退，v2 一旦 404/401 就直接抛
 * 「OfficeAce 模型列表请求失败（HTTP 401）」。
 */
export async function officeAceModels(token, meta = {}) {
  const cred = parseOfficeAceCredential(token);
  if (!cred?.key) return null;
  const base = normalizeOfficeAceBase(meta.baseUrl || cred.base);
  if (!base) return null;

  // 候选基址：v2（已由 normalize 补好）→ v1
  const candidates = [base];
  const v1 = base.replace(/\/v2$/i, "/v1");
  if (v1 !== base) candidates.push(v1);

  const authorization = officeAceAuthHeader(cred.key, cred.secret);
  let lastError = "上游目录里没有可见模型";

  // ── 倍率表在循环外拉一次 ──────────────────────────────────
  // 放在循环里会在 v2 返回空、回退 v1 时重复请求同一个接口（多一次签名 + 网络往返）。
  // 倍率与 v1/v2 无关（都是同一个 model_name 口径），拉一次就够。
  //
  // 合并顺序与 officeAceBalance 保持一致：`{ ...cred, ...meta }`
  // （凭据以 token 解析出的为准，meta 里的续期结果覆盖它）。
  let rates = null;
  {
    const signerCred = { ...cred, ...meta };
    if (signerCred?.accessKeyId || signerCred?.ak) {
      try {
        const { officeAceModelTokenRates } = await import("./officeace-signer.js");
        rates = await officeAceModelTokenRates(signerCred);
      } catch {
        // 倍率拿不到不影响目录：照常返回模型列表，前端显示「未公布倍率」
        rates = null;
      }
    }
  }

  for (const candidate of candidates) {
    let res;
    let text;
    try {
      res = await directFetch(`${candidate}/models`, {
        method: "GET",
        headers: {
          Authorization: authorization,
          Accept: "application/json",
          lang: "en",
        },
        signal: AbortSignal.timeout(30_000),
      });
      text = await res.text();
    } catch (err) {
      lastError = `目录请求失败：${err.message || err}`;
      continue;
    }
    if (!res.ok) {
      lastError =
        res.status === 401 || res.status === 403
          ? `鉴权失败（HTTP ${res.status}）：模型网关的 app_key/app_secret 可能已失效，请重新登录`
          : `模型列表请求失败（HTTP ${res.status}）`;
      continue;
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      lastError = "模型列表响应不是合法 JSON";
      continue;
    }
    const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
    const models = [];
    for (const row of rows) {
      const id = String(row?.id || row?.model || "").trim();
      if (!id) continue;
      const rate = rates?.get(id.toLowerCase());
      models.push({
        id,
        name: String(row?.name || id),
        desc: String(row?.owned_by || ""),
        ...(rate && Number.isFinite(rate.costCoefficient)
          ? { rateMultiplier: rate.costCoefficient }
          : {}),
      });
    }
    if (models.length > 0) return models;
    lastError = "上游目录里没有可见模型";
  }

  throw new Error(lastError);
}

/**
 * 余额：读订阅快照（`GET /v1/subscription`，需要 V11 签名的临时凭据）。
 * 只有网关凭据（Basic）的账号会得到「未配置查询」，而不是报失败 ——
 * 上游干活只用网关凭据，所以这种账号聊天完全正常，只是查不了配额。
 */
export async function officeAceBalance(token, meta = {}) {
  const cred = parseOfficeAceCredential(token);
  const merged = { ...cred, ...meta };
  if (!merged?.accessKeyId && !merged?.ak) {
    return {
      plan: "OfficeAce",
      credits: null,
      quotas: {},
      note: "仅导入了网关凭据，未配置控制面临时凭据（AK/SK），无法查询配额；聊天不受影响",
    };
  }
  try {
    const { officeAceSubscription } = await import("./officeace-signer.js");
    const snapshot = await officeAceSubscription(merged);
    return summarizeOfficeAceSubscription(snapshot, "OfficeAce");
  } catch (err) {
    return { error: err.message || "OfficeAce 配额查询失败" };
  }
}

/**
 * 汇总订阅快照 → 账号页统一的配额形状。
 *
 * 上游字段有三处要注意：
 *   · `sku_value` 是**字符串**（实测 `"500"`），直接 `Number()` 才对，
 *     用 `parseFloat` 之类会得到 NaN；
 *   · 已过期的配额（`expired_time` 早于现在）不参与聚合 —— 它们花不掉；
 *   · `officeace_points` 是积分账本，其它 sku 是套餐内的分项额度。
 */
/**
 * 汇总订阅快照 → 账号页统一的配额形状。
 *
 * ── 必须分桶，不能合成一个总数（2026-11 客户端 zWe() 对齐）──────────
 * 上游每个积分来源都有自己的 `expired_time`，面板上要分别显示：
 *
 *     skus[].quotas[]    → 套餐内积分（trial 是「永久」，付费档有到期日）
 *     bonus_skus[]       → 活动奖励（每日签到 100 今天到期、新人礼包 4000 到明年…）
 *
 * 旧实现把它们全部累加成一个 `{ 积分: { total, used } }` 且 `resetAt: null`，
 * 前端拿不到任何过期时间，于是**每个桶都被渲染成「永久」** ——
 * 用户看到的「4600 永久积分」其实是 100 + 4000 + 500 三笔不同期限的和。
 *
 * 现在按来源逐个建桶：
 *   · 桶名用可读的活动/套餐名（前端直接当行标题）
 *   · resetAt 用该桶自己的 expired_time（null 才是真永久）
 *   · 总数字段仍给合计，供汇总卡使用
 */
export function summarizeOfficeAceSubscription(snapshot, planLabel = "OfficeAce") {
  const now = Date.now();
  const quotas = {};
  const details = [];
  let totalAll = 0;
  let remainingAll = 0;
  let planName = "";

  /**
   * 时间统一成毫秒时间戳；0/缺省/无法解析 → null（真永久）。
   *
   * 上游的 `expired_time` 有两种形态，都必须吃：
   *   · 数字秒级时间戳（`1762041600`）→ ×1000
   *   · 数字毫秒时间戳（`1762041600000`）→ 原样
   *   · ISO 字符串（`"2026-11-02T00:00:00Z"`）→ Date.parse
   * 只认数字时，ISO 字符串会被 Number() 变成 NaN，
   * 于是所有带到期日的桶都被误判成「永久」——正是这次的问题。
   */
  const toMs = (raw) => {
    if (raw == null || raw === "") return null;
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 100_000_000_000 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(String(raw));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  };

  // ── 1) 套餐内积分（skus[].quotas[]）──────────────────────────
  for (const sku of Array.isArray(snapshot?.skus) ? snapshot.skus : []) {
    const skuName = String(sku?.sku_name || sku?.sku_code || "").trim();
    const skuCode = String(sku?.sku_code || "");
    const skuExpired = toMs(sku?.expired_time);
    // 客户端 zWe()：`expiresAt: w ? null : m.expired_time`，w = (tier === "trial")。
    // 体验版在页面上写的是「永久有效」，所以它的 resetAt 必须为 null ——
    // 上游虽然给了 expired_time（套餐周期到期日），但那不是积分的失效时间。
    const isTrial = skuCode === "officeace.personal.package.trial";
    for (const quota of Array.isArray(sku?.quotas) ? sku.quotas : []) {
      if (String(quota?.sku_attr_code || "") !== "officeace_points") continue;
      const expired = isTrial ? null : (toMs(quota?.expired_time) ?? skuExpired);
      // 已过期的桶不参与合计（花不掉），但仍记录，便于排查
      const isExpired = expired != null && expired <= now;
      const total = Number(quota?.sku_value) || 0;
      const used = Number(quota?.used_value) || 0;
      const remaining = Math.max(0, total - used);
      details.push({ code: quota?.sku_attr_code, sku: skuName, total, used, expired });
      if (isExpired) continue;
      // 无限积分：sku_value === -1
      if (total === -1) {
        quotas[skuName || "积分"] = { used: 0, total: -1, remaining: -1, resetAt: null, unlimited: true };
        continue;
      }
      totalAll += total;
      remainingAll += remaining;
      quotas[skuName || "积分"] = {
        used,
        total,
        remaining,
        resetAt: expired ? new Date(expired).toISOString() : null,
      };
    }
  }

  // ── 2) 活动奖励（bonus_skus[]）────────────────────────────────
  for (const bonus of Array.isArray(snapshot?.bonus_skus) ? snapshot.bonus_skus : []) {
    const name = String(bonus?.activity_name || bonus?.title || "活动奖励").trim();
    const expired = toMs(bonus?.expired_time);
    if (expired != null && expired <= now) continue; // 已过期不显示
    const total = Number(bonus?.points) || 0;
    const used = Number(bonus?.current_value) || 0;
    if (total <= 0) continue;
    const remaining = Math.max(0, total - used);
    // 同名活动可能有多批，按名字累加但取更早的到期时间
    const existing = quotas[name];
    if (existing && !existing.unlimited) {
      const earlier =
        existing.resetAt && expired
          ? new Date(Math.min(Date.parse(existing.resetAt), expired)).toISOString()
          : existing.resetAt || (expired ? new Date(expired).toISOString() : null);
      quotas[name] = {
        used: existing.used + used,
        total: existing.total + total,
        remaining: existing.remaining + remaining,
        resetAt: earlier,
      };
    } else {
      quotas[name] = {
        used,
        total,
        remaining,
        resetAt: expired ? new Date(expired).toISOString() : null,
      };
    }
    totalAll += total;
    remainingAll += remaining;
  }

  if (snapshot?.plan_name) planName = String(snapshot.plan_name).slice(0, 40);

  // ── 隐藏的合计行 ────────────────────────────────────────────
  // `summarizeQuota` 只取**一行**当主数字（primary），其余桶不进 credits，
  // 于是「4600 积分」会被算成只剩体验版的 500。
  // `"Total Points"` 在 AGGREGATE_KEYS 里，会被优先选为聚合行；
  // 同时 `ui.js::quotaBars` 明确过滤掉这个名字，所以它不会多显示一行。
  //
  // resetAt 固定 null：这是多笔不同到期日额度的合计，任何一个到期日
  // 都不代表「这笔合计什么时候作废」，标上会被读成整体失效时间。
  if (totalAll > 0) {
    quotas["Total Points"] = {
      used: Math.max(0, totalAll - remainingAll),
      total: totalAll,
      remaining: remainingAll,
      resetAt: null,
      hidden: true,
    };
  }

  return {
    plan: planName || planLabel,
    credits: remainingAll,
    quotas,
    ...(details.length ? { details: details.slice(0, 50) } : {}),
  };
}

/** bonus 条目剩余量：字段兜底链。 */
function bonusRemaining(bonus) {
  const direct = Number(bonus?.remaining);
  if (Number.isFinite(direct) && direct >= 0) return direct;
  const total = Number(bonus?.points) || 0;
  const usedRaw = bonus?.current_value;
  const used = usedRaw == null ? NaN : Number(usedRaw);
  if (Number.isFinite(used)) return Math.max(0, total - used);
  return total;
}

/** bonus 条目的稳定键（活动标识兜底链）。 */
function bonusKey(bonus) {
  return String(bonus?.activity_id || bonus?.cbc_resource_id || bonus?.activity_name || bonus?.title || "");
}

/**
 * 每日领奖励积分（OfficeAce 的「签到」）。
 *
 * 上游按天幂等：重复领返回同一份列表而不是报错。对齐上游 * 领取前先读一次订阅做基线，claim 后重读对比增量——已有活动按剩余量差值算，
 * 新出现的活动按其剩余量算（新活动首次见不能按总额算）。
 */
export async function officeAceCheckin(token, meta = {}) {
  const cred = parseOfficeAceCredential(token);
  const merged = { ...cred, ...meta };
  if (!merged?.accessKeyId && !merged?.ak) {
    return {
      status: "skipped",
      message: "未配置控制面临时凭据（AK/SK），无法领取奖励；聊天不受影响",
    };
  }
  try {
    const { officeAceClaimBonus, officeAceSubscription } = await import("./officeace-signer.js");
    // 基线：领之前各活动的剩余量
    const before = new Map();
    const baseline = await officeAceSubscription(merged).catch(() => null);
    for (const bonus of Array.isArray(baseline?.bonus_skus) ? baseline.bonus_skus : []) {
      const key = bonusKey(bonus);
      if (key) before.set(key, bonusRemaining(bonus));
    }

    await officeAceClaimBonus(merged);

    // 对比增量：新活动按剩余量；已有活动按差值
    const after = await officeAceSubscription(merged).catch(() => null);
    let gained = 0;
    for (const bonus of Array.isArray(after?.bonus_skus) ? after.bonus_skus : []) {
      const key = bonusKey(bonus);
      const remaining = bonusRemaining(bonus);
      if (!key) continue;
      if (!before.has(key)) {
        if (remaining > 0) gained += remaining;
      } else {
        const delta = remaining - before.get(key);
        if (delta > 0) gained += delta;
      }
    }
    if (gained > 0) {
      return { status: "checked-in", message: `已领取 ${Math.floor(gained)} 积分`, points: Math.floor(gained) };
    }
    return { status: "already", message: "今天没有可领的奖励（或已领过）" };
  } catch (err) {
    return { status: "failed", message: err.message || "OfficeAce 领奖失败" };
  }
}
