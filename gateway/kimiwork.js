import { createHash } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { openAIToAnthropicRequest, fillToolResultContent, stripOrphanToolResults } from "../protocol/anthropic.js";
import { KIMIWORK_CAPTCHA_ID } from "./kimiwork-captcha.js";
import { jwtExpSeconds } from "../util/token.js";

/**
 * KimiWork（Kimi 桌面端账号体系）接入。
 *
 * 协议逆向自 D:\\Kimi\\Kimi.exe（app.asar sha256 2b09c7f8…，build 2026-10-23，
 * gitHead df4eaf1896）。全部字段/路径/枚举值逐字提取，ground truth 见
 * protocol/kimi-desktop/REVERSE.md 与 proto-descriptors.txt；不要自创字段。
 *
 * 三层结构：
 *   ① 账号层：Connect RPC（JSON 编码）@ https://auth.kimi.com/api
 *      包 account.gateway.v1：SendVerifyCode / LoginWithSMS / RefreshToken
 *   ② 换钥层：Connect RPC @ https://www.kimi.com/apiv2
 *      kimi.gateway.credentials.v1.APIKeyService List/Create/DeleteAPIKey
 *      （scope=FEATURE_WORK=9，桌面 "WORK API Key" 路径；产出 sk-kimi-… key）。
 *      旧 ClawService/CreateModelAPIKey 恒 400 invalid_argument（2026-10-25 实测）。
 *   ③ 聊天层：Anthropic Messages @ https://agent-gw.kimi.com/coding/v1/messages
 *      Bearer = ②换到的 apiKey；UA 与 openclaw KIMI_CODING_USER_AGENT 一致。
 *
 * Connect JSON 细节（与桌面端 connect-es 行为对齐）：
 *   - URL 形状 {base}/{package}.{Service}/{Method}，Content-Type: application/json
 *   - 桌面 jsonOptions.useProtoFieldName=true → wire 上用 proto 字段名
 *     （snake_case），枚举可传数字（这里统一传数字，最稳）
 *   - 响应同为 snake_case JSON；错误是 Connect 错误信封 {code, message}
 */

const AUTH_BASE = "https://auth.kimi.com/api";
const KIMI_BASE = "https://www.kimi.com";
/** 主进程网关映射逐字：{kimi:"/apiv2", file:"/apiv2-files", claw:"/api-claw", code:"/apiv2-coding"} */
const GATEWAY_PATHS = { kimi: "/apiv2", file: "/apiv2-files", claw: "/api-claw", code: "/apiv2-coding" };
/** 聊天端点：桌面 daimon-share config.toml 逐字（base_url=https://agent-gw.kimi.com/coding/v1
 *  + openclaw pi-ai 拼 /v1/messages）。api.kimi.com/coding 是旧端点，sk-kimi key 打它 401。 */
const CHAT_URL = "https://agent-gw.kimi.com/coding/v1/messages";
/** openclaw KIMI_CODING_USER_AGENT 逐字。 */
const CHAT_USER_AGENT = "claude-code/0.1.0";
/** Kimi.exe 3.2.20.18（x-msh-version 与桌面保持一致）。 */
const APP_VERSION = "3.2.20.18";

/** SendVerifyCodeRequest.Scene 枚举（proto 逐字）。登录用 SCENE_KIMI。 */
const SMS_SCENE = { KIMI: 1, KIMI_PLUS: 2, SPEECH: 3, RESEARCH: 4 };
/** kimi.order.v1.Feature 枚举（proto 逐字）。WORK=9 是 KimiWork 换钥 scope。 */
const FEATURE_WORK = 9;
/** APIKeyService 换钥请求体：桌面 _0x4fa1b8 逐字形态 {apiKey:{name, scope:[WORK]}}。
 *  （CreateModelAPIKey/ClawService 是桌面旧路径，2026-10-25 实测对该端点恒 400 invalid_argument。） */
const CREATE_WORK_KEY_BODY = { api_key: { name: "kimi-work", scope: [FEATURE_WORK] } };

/** x-msh-platform：process.platform 映射（桌面 _0x3d1fff 逐字：darwin→mac，win32→windows，其余 web）。 */
function mshPlatform() {
  if (process.platform === "darwin") return "mac";
  if (process.platform === "win32") return "windows";
  return "web";
}

/** 设备指纹：与桌面 webId 同形态（32 hex）。按手机号派生，保证同账号稳定。 */
export function kimiworkDeviceId(seed) {
  return createHash("sha256").update(`kimiwork:${String(seed || "")}`).digest("hex").slice(0, 32);
}

/**
 * KimiWork access_token 的寿命（秒）。
 *
 * ── 为什么不能写死 24 小时（2026-11-26 线上实测）─────────────
 * 线上 `kimiwork 1196f4` 的 access token 是 **JWT**，`exp − iat` 只有约
 * 0.3 小时（15~20 分钟）；而库里按 `expiresIn: 24 * 3600` 落盘，面板显示的
 * 到期时间比真实情况晚 23.8 小时（`stored=-139.4h jwt=-163.2h d=23.8h`）。
 * 上游确实不给 expires_in 字段（proto 里没有），但**JWT 自带的 exp 就是权威**。
 *
 * 口径与 AutoClaw / 小浣熊完全一致：`exp − now − 60`（60 秒余量，避免落库瞬间
 * 就「已过期」）。解不出数值 exp（不透明串 / proto 字段缺失的老响应）才保留
 * 24 小时的旧兜底 —— 那时没有任何比常量更好的依据。
 *
 * 下限 60 秒：exp 已过或剩余不足 1 分钟时仍要得到一个「马上过期」的正数，
 * 让 sealOAuth 算出真实的到期时刻，而不是 0 / 负数。
 *
 * @param {string} accessToken
 * @param {{ now?: number, fallbackSeconds?: number }} [options]
 */
export function kimiworkTokenLifetimeSeconds(accessToken, { now = Date.now(), fallbackSeconds = 24 * 3600 } = {}) {
  const jwtExp = jwtExpSeconds(accessToken);
  if (!jwtExp) return fallbackSeconds;
  return Math.max(60, jwtExp - Math.floor(now / 1000) - 60);
}

/**
 * 公共请求头（桌面 x-msh 家族 + KimiTransport 逐字对齐，2026-10-25 复核）：
 * - User-Agent：桌面把 UA 伪装成纯 Chrome（_0x223d38 剥掉 kimi-desktop/Electron
 *   标记，Kimi.exe 内嵌 Chrome/150.0.7871.250）——网关此前发 undici 默认 UA。
 * - Connect-Protocol-Version: 1：connect-es 客户端默认携带。
 * - x-msh-device-id 空时不发头（此前会发空字符串值，比不发更容易被风控标记）。
 * - X-Msh-Shield-Data（同盾黑盒）/ X-Traffic-Id（火山 userId）桌面登录后才带，
 *   网关无法生成真实同盾数据，刻意不发假值（发伪造值被验签反而更危险）。
 */
const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.7871.250 Safari/537.36";

function mshHeaders(accessToken, meta = {}) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "Connect-Protocol-Version": "1",
    "User-Agent": DESKTOP_UA,
    "x-msh-platform": mshPlatform(),
    "x-msh-version": APP_VERSION,
    "R-Timezone": timezoneOrDefault(),
    "X-Language": "zh-CN",
  };
  const deviceId = String(meta.deviceId || "").trim();
  if (deviceId) headers["x-msh-device-id"] = deviceId;
  if (meta.ssid) headers["x-msh-session-id"] = String(meta.ssid);
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  return headers;
}

function timezoneOrDefault() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz && tz !== "Etc/Unknown" ? tz : "Asia/Shanghai";
  } catch {
    return "Asia/Shanghai";
  }
}

/** Connect 错误：unauthenticated/deadline_exceeded 等信封里的 code 逐字透传。 */
class KimiworkAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "KimiworkAuthError";
    this.code = "credential_invalid";
  }
}

/** 账号层错误码 → 判死账号（proto common.error.v1.Reason 枚举值，数字）。
 *  只含登录态失效（100）；20100/20102 这类验证码业务错不判死——重输即可。 */
const AUTH_LOST_REASONS = new Set([
  100, // REASON_INVALID_AUTH_TOKEN
]);

/** 业务错误码 → 面板文案（proto Reason 枚举逐字；20101 需要真人滑块，网关代发不了）。 */
const REASON_MESSAGES = new Map([
  [20100, "验证码不正确或已过期——请用最新一条短信里的验证码，超时请重新发送"],
  [20101, "发送验证码缺网易易盾 validate（面板「短信登录」会自动带上）；接口直发无法绕过——请在面板里操作，或用「扫码登录」"],
  [20102, "验证码发送过于频繁，请稍等一两分钟再试"],
  [20102, "验证码发送过于频繁，请稍后再试"],
  [370, "该地区暂不支持短信登录"],
  [371, "今日短信发送次数已达上限"],
  [21004, "该手机号已注册其他账号（直接用验证码登录即可）"],
  [22012, "手机号格式不正确"],
]);

/** 枚举名 → 数字（错误信封里偶发的字符串形态；只列用到的）。 */
const REASON_NAME_TO_CODE = new Map([
  ["REASON_ACCOUNT_CAPTCHA_VERIFY_FAILED", 20101],
  ["REASON_ACCOUNT_CODE_FREQUENCY_EXCEEDED", 20102],
  ["REASON_SMS_REGION_NOT_SUPPORTED", 370],
  ["REASON_SMS_LIMIT_EXCEEDED", 371],
  ["REASON_ACCOUNT_PHONE_ALREADY_REGISTERED", 21004],
  ["REASON_ACCOUNT_PHONE_INVALID", 22012],
  ["REASON_INVALID_AUTH_TOKEN", 100],
]);

/**
 * 从 Connect 错误信封提取 proto Reason 数字。
 * 真实形态（auth.kimi.com 实测）：details[0] = {type:"common.error.v1.ErrorDetail",
 * value:"<base64 proto>"}，reason 是 base64 里的 field1 varint（如 08 85 9d 01 = 20101）；
 * 兼容明文 reason / debug.reason 字符串或数字两种降级形态。
 */
function extractReason(json) {
  const value = json?.details?.[0]?.value;
  if (typeof value === "string" && value.length >= 4) {
    try {
      const b = Buffer.from(value, "base64");
      if (b[0] === 0x08) {
        let val = 0n, shift = 0n, i = 1;
        for (; ;) {
          const x = b[i++];
          val |= BigInt(x & 0x7f) << shift;
          if (!(x & 0x80)) return Number(val);
          shift += 7n;
        }
      }
    } catch { /* 非 base64/proto：走降级 */ }
  }
  const raw = json?.details?.[0]?.reason ?? json?.debug?.reason ?? json?.reason;
  if (typeof raw === "number") return raw;
  if (typeof raw === "string") {
    if (/^\d+$/.test(raw)) return Number(raw);
    return REASON_NAME_TO_CODE.get(raw) ?? 0;
  }
  return 0;
}

/**
 * Connect RPC（JSON）裸调用。
 * 返回解析后的响应 JSON；非 2xx 时抛 Error（message 带上游 code/message）。
 */
export async function connectRpc(url, body, { accessToken = null, meta = {}, timeoutMs = 20_000 } = {}) {
  const res = await directFetch(url, {
    method: "POST",
    headers: mshHeaders(accessToken, meta),
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    // Connect 错误信封：HTTP 状态 + body {code:"failed_precondition", message, details[]}
    const connectCode = String(json?.code || "");
    const reason = extractReason(json);
    // 业务错误码优先给可操作文案（比如 20101 需要滑块 → 引导二维码登录）
    const friendly = REASON_MESSAGES.get(reason);
    const message = friendly
      || json?.details?.[0]?.localizedMessage?.message
      || json?.debug?.localizedMessage?.message
      || json?.message
      || `HTTP ${res.status}`;
    if (connectCode === "unauthenticated" || AUTH_LOST_REASONS.has(reason)) {
      throw new KimiworkAuthError(`KimiWork ${message}`);
    }
    const err = new Error(`KimiWork ${message}${text ? `（上游响应：${text.slice(0, 240)}）` : ""}`);
    err.upstreamCode = connectCode || res.status;
    err.detailReason = reason;
    throw err;
  }
  return json ?? {};
}

/** 手机号归一化：+86 前缀剥掉（桌面 _0x533917 replace(/^\+/u,"") 只剥 +；国家码单独传）。 */
function splitPhone(input, countryCode) {
  const raw = String(input || "").replace(/[^\d+]/g, "");
  let cc = String(countryCode || "86").replace(/^\+/, "").trim() || "86";
  let number = raw.replace(/^\+/, "");
  if (cc === "86") {
    // 国内号允许带 86 前缀输入
    if (/^86\d{11}$/.test(number)) number = number.slice(2);
    if (!/^1\d{10}$/.test(number)) throw new Error("请输入 11 位手机号");
  } else if (number.startsWith(cc)) {
    number = number.slice(cc.length);
  }
  if (!number) throw new Error("手机号不能为空");
  return { countryCode: cc, number };
}

/** POST /api/accounts/kimiwork/sms/send → SMSService/SendVerifyCode（scene=SCENE_KIMI）。 */
export async function kimiworkSendSms(phone, countryCode, captcha) {
  const { countryCode: cc, number } = splitPhone(phone, countryCode);
  const deviceId = kimiworkDeviceId(`${cc}${number}`);
  const payload = { scene: SMS_SCENE.KIMI, phone: { country_code: cc, number } };
  // kimi.common.v1.Captcha{captcha_id=1, validate=2, gen_time=3}：易盾 validate 由面板内
  // 嵌 SDK 产出（无感或滑块），实测缺 validate 恒 20101，三个字段服务端都必填。
  const validate = String(captcha?.validate || "").trim();
  if (validate) {
    payload.captcha = {
      captcha_id: String(captcha.captchaId || captcha.captcha_id || KIMIWORK_CAPTCHA_ID),
      validate,
      gen_time: Number(captcha.genTime || captcha.gen_time) || Math.floor(Date.now() / 1000),
    };
  }
  await connectRpc(
    `${AUTH_BASE}/account.gateway.v1.SMSService/SendVerifyCode`,
    payload,
    { meta: { deviceId } },
  );
  return { deviceId };
}

/**
 * POST /api/accounts/kimiwork/sms/verify → AuthService/LoginWithSMS。
 * 登录成功后立刻用 access_token 换 coding apiKey（best-effort：失败不阻断登录，
 * 聊天首呼会懒换）。
 */
export async function kimiworkVerifySms(phone, code, countryCode) {
  const { countryCode: cc, number } = splitPhone(phone, countryCode);
  const codeValue = String(code || "").trim();
  if (!/^\d{4,8}$/.test(codeValue)) throw new Error("请输入数字验证码");
  const deviceId = kimiworkDeviceId(`${cc}${number}`);

  const login = await connectRpc(
    `${AUTH_BASE}/account.gateway.v1.AuthService/LoginWithSMS`,
    { phone: { country_code: cc, number }, verify_code: codeValue },
    { meta: { deviceId } },
  );
  // 上游 Connect-JSON 字段名两种形态都出现过（桌面 pb 刷新响应实测 camelCase
  // refreshToken/accessToken；REST 是 snake_case），一律双取。
  const accessToken = String(login?.access_token || login?.accessToken || "");
  if (!accessToken) {
    const { logError } = await import("./logbuf.js");
    logError("kimiwork", `LoginWithSMS 200 但无 token：phone=${cc}${number} 响应=${JSON.stringify(login).slice(0, 400)}`);
    throw new Error(`KimiWork 登录响应里没有 access_token（响应原文：${JSON.stringify(login).slice(0, 300)}）`);
  }
  const meta = {
    deviceId,
    userId: String(login?.user_id || ""),
    loginVia: "sms",
    countryCode: cc,
    phoneTail: number.slice(-4),
  };
  // LoginWithSMSResponse.new_user：新注册账号也直接放行（自动注册语义）。
  let modelApiKey = "";
  try {
    modelApiKey = await kimiworkCreateApiKey(accessToken, meta);
    meta.modelApiKey = modelApiKey;
  } catch {
    // 换钥失败不拦登录：聊天首呼会再试（callKimiworkChat 懒换）。
  }
  return {
    provider: "kimiwork",
    accessToken,
    refreshToken: String(login?.refresh_token || login?.refreshToken || "") || null,
    // access_token 的真实寿命：JWT 带数值 exp 时按 exp 算（线上实测只有 15~20 分钟），
    // 解不出才保留日级兜底（见 kimiworkTokenLifetimeSeconds）。
    expiresIn: kimiworkTokenLifetimeSeconds(accessToken),
    label: `KimiWork ${number.slice(-4)}`,
    meta,
  };
}

/**
 * 换 WORK API key：APIKeyService @ www.kimi.com/apiv2（桌面主路径，scope=FEATURE_WORK=9）。
 * ① ListAPIKeys 先找现成 ACTIVE key 复用（CreateAPIKey 每次都新建，重复 mint 会堆 key）；
 * ② 没有才 CreateAPIKey {api_key:{name, scope:[9]}} → {apiKey:{key,id}}（camelCase，pb 路实证）。
 * 返回 {key, id}，key 是 sk-kimi-… 形态，配 agent-gw.kimi.com/coding/v1 聊天
 * （桌面 daimon-share config.toml 逐字）。id 落 meta.modelApiKeyId，401 自愈时先删后建。
 * （ClawService/CreateModelAPIKey 是桌面旧路径，2026-10-25 实测恒 400 invalid_argument，弃用。）
 */
export async function kimiworkKeyInfo(accessToken, meta = {}, { allowReuse = true } = {}) {
  const listBase = `${KIMI_BASE}${GATEWAY_PATHS.kimi}/kimi.gateway.credentials.v1.APIKeyService`;
  if (allowReuse) {
    try {
      const list = await connectRpc(
        `${listBase}/ListAPIKeys`,
        { scope: [FEATURE_WORK], page_size: 50 },
        { accessToken, meta },
      );
      const hit = (Array.isArray(list?.apiKeys) ? list.apiKeys : []).find(
        (k) => k?.status === "STATUS_ACTIVE"
          && (Array.isArray(k?.scope) ? k.scope : []).some((s) => s === "FEATURE_WORK" || s === FEATURE_WORK)
          && String(k?.key || ""),
      );
      if (hit) return { key: String(hit.key), id: String(hit?.id || "") };
    } catch {
      // 列表失败不拦换钥：直接走 CreateAPIKey
    }
  }
  const created = await connectRpc(
    `${listBase}/CreateAPIKey`,
    CREATE_WORK_KEY_BODY,
    { accessToken, meta },
  );
  const info = created?.api_key || created?.apiKey || {};
  const key = String(info?.key || "");
  if (!key) throw new Error("CreateAPIKey returned empty apiKey");
  return { key, id: String(info?.id || "") };
}

/** 兼容旧调用点（登录流程只要 key 字符串）。 */
export async function kimiworkCreateApiKey(accessToken, meta = {}) {
  return (await kimiworkKeyInfo(accessToken, meta)).key;
}

/**
 * 续期：AuthService/RefreshToken {refresh_token} → {access_token, refresh_token}。
 * 只刷账号 token，不动 modelApiKey（它独立于登录态生效；每次刷新都重建会让
 * 账号下的 key 无限累积——REASON_API_KEY_LIMIT_EXCEEDED=352）。
 */
/**
 * 续期：Connect pb（AuthService/RefreshToken）为主，REST GET /api/auth/token/refresh 兜底。
 * 桌面 TokenStore 两路都走（doRefresh→doRefreshViaPb / doRefreshViaRest）：
 * - pb 响应字段是 **camelCase**（refreshToken/accessToken，反混淆 doRefreshViaPb 实证）
 * - REST 是 GET、Authorization: Bearer <refresh_token>（doRefreshViaRest 实证）
 */
export async function kimiworkRefresh(refreshTokenValue, meta = {}) {
  // 落库 refresh 缺失/损坏（"undefined"/空串/非 JWT 形态）时不再打上游——
  // 上游只会回 "invalid user token: token is malformed: token contains an
  // invalid number of segments"，文案毫无指向性。直接判 credential_invalid
  // 并给出可操作提示（聊天不受影响：走 meta.modelApiKey）。
  const rt = String(refreshTokenValue || "").trim();
  const rtLooksValid = rt.split(".").length === 3 && !/^(undefined|null)$/i.test(rt);
  if (!rtLooksValid) {
    const err = new Error("KimiWork 登录态缺失/损坏（refresh_token 无效）：请在面板重新扫码登录；聊天不受影响（使用已保存的 WORK API Key）");
    err.code = "credential_invalid";
    err.detailReason = "refresh_token_malformed";
    throw err;
  }
  let pbError = null;
  // pb 路
  try {
    const data = await connectRpc(
      `${AUTH_BASE}/account.gateway.v1.AuthService/RefreshToken`,
      { refresh_token: String(refreshTokenValue || "") },
      { meta },
    );
    const accessToken = String(data?.access_token || data?.accessToken || "");
    if (accessToken) {
      return {
        accessToken,
        refreshToken: String(data?.refresh_token || data?.refreshToken || "") || refreshTokenValue,
        expiresIn: kimiworkTokenLifetimeSeconds(accessToken),
      };
    }
  } catch (err) {
    pbError = err; // unauthenticated/credential_invalid 等判定要保留：两路都死才判死
  }
  // REST 路（Authorization 直接放 refresh_token）
  // 桌面端 doRefreshViaRest 的 baseURL 是 www.kimi.com（_0x3fdbc3 逐字）；auth.kimi.com 上该路径 404
  const res = await directFetch(`${KIMI_BASE}/api/auth/token/refresh`, {
    method: "GET",
    headers: {
      ...mshHeaders(null, meta),
      Authorization: `Bearer ${String(refreshTokenValue || "")}`,
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    // 两路都失败：pb 拿到的 credential_invalid 原样上抛（refresh.js 靠它判死账号）
    if (pbError?.code === "credential_invalid") throw pbError;
    return null;
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    if (pbError?.code === "credential_invalid") throw pbError;
    return null;
  }
  const accessToken = String(data?.access_token || data?.accessToken || "");
  if (!accessToken) {
    if (pbError?.code === "credential_invalid") throw pbError;
    return null;
  }
  return {
    accessToken,
    refreshToken: String(data?.refresh_token || data?.refreshToken || "") || refreshTokenValue,
    expiresIn: kimiworkTokenLifetimeSeconds(accessToken),
  };
}

/**
 * 套餐/额度：MembershipService/GetSubscription（kimi.gateway.membership.v2，apiv2 前缀）。
 * proto：GetSubscriptionRequest{domain} → Response{subscription, balances[], subscribed...}
 * Balance{amount, amount_left, unit, expire_time, display_name, domain}
 * Membership（order v1）：{left_count, total_count, end_time, unlimited, status}
 */
export async function kimiworkBalance(token, meta = {}) {
  // userctx.v1.Membership.Domain 枚举（descriptor 实证）：UNSPECIFIED=0/KIMI=1/KIMI_WORK=2；
  // GetSubscription 校验 domain not_in [KIMI]，必须传 KIMI_WORK=2。
  const sub = await connectRpc(
    `${KIMI_BASE}${GATEWAY_PATHS.kimi}/kimi.gateway.membership.v2.MembershipService/GetSubscription`,
    { domain: 2 },
    { accessToken: token, meta },
  );
  const balances = Array.isArray(sub?.balances) ? sub.balances : [];
  // 单位枚举（descriptor）：UNIT_UNSPECIFIED=0/COUNT=1/CREDIT=2/CURRENCY=3
  const unitNames = { 1: "次", 2: "积分", 3: "元" };
  const clampPct = (v) => Math.max(0, Math.min(100, Number(v) || 0));
  const quotas = {};
  let credits = null;
  const subM = sub?.subscription;
  // ── Connect-JSON 字段名**双形态**（这个仓库的老坑，REVERSE.md §8 已记）───
  // 2026-10-30 线上实测这条端点回的是 **camelCase**：
  //   subscription.currentEndTime / balances[].expireTime / amountUsedRatio
  // 而此前代码只读 snake_case（current_end_time / expire_time），于是
  //   · expireAt 恒为 null → 额度进度条显示「永久」（用户反馈的缺失）
  //   · 上游明明给了比例也只走 amountUsedRatio 这一支（这个碰巧是 camel）
  // 两个都认，谁在就用谁 —— 上游不该再改一次名字就把展示打回原形。
  const pickTime = (obj, camel, snake) => obj?.[camel] || obj?.[snake] || null;
  const expireAt = pickTime(subM, "currentEndTime", "current_end_time");
  for (const b of balances) {
    const hasAmount = b?.amount !== undefined && b?.amount !== null;
    const left = Number(b?.amount_left ?? b?.amountLeft ?? 0);
    const total = Number(b?.amount ?? 0);
    const unit = unitNames[Number(b?.unit)] || "";
    const feature = String(b?.feature || "").replace(/^FEATURE_/, "");
    if (feature !== "OMNI") continue;
    const name = String(b?.display_name || b?.displayName || feature || "套餐额度") + (unit ? `（${unit}）` : "");
    // 到期时间：balance 自己的 expireTime 优先，缺省时回落到订阅的 currentEndTime。
    // 上游免费/普通档的 OMNI 余额常常只给 amountUsedRatio、不给 expireTime，
    // 此前进度条因此一律显示「永久」——配额的真实边界就是订阅到期日。
    const resetAt = pickTime(b, "expireTime", "expire_time") || expireAt || null;
    // Free 档的 balances 常无 amount 字段（仅 amountUsedRatio）——统一折算成
    // 「total=100 的百分比额度」与 antigravity/accio 同口径。此前 usedRatio 字段
    // 没有任何前端消费，折算前账号页会把「已用 0%」显示成「剩余 0」。
    const usedRatio = Number(b?.amountUsedRatio ?? b?.amount_used_ratio ?? 0);
    quotas[name] = hasAmount
      ? { used: Math.max(0, total - left), total, left, resetAt }
      : { used: clampPct(usedRatio * 100), total: 100, percent: true, left: null, resetAt, note: "按订阅额度（上游只给比例）" };
    if (Number(b?.unit) === 2 && credits === null) credits = hasAmount ? left : null;
  }
  // 只保留**一条**额度进度条：到期日已经并进 OMNI 行（见上），不再额外加
  // 「套餐有效期」这种 total=null 的伪额度行——它过不了 quotaBars 的
  // `total > 0` 过滤，永远不渲染，却会让「有到期时间」这个事实只存在于
  // 一个不显示的条目里。到期日由 row.resetAt 承载，前端直接显示。
  const level = String(subM?.goods?.membership_level || subM?.goods?.membershipLevel || "");
  return {
    plan: subM?.goods?.title || (sub?.subscribed ? "Kimi 订阅" : "未订阅"),
    credits,
    quotas,
    subscribed: Boolean(sub?.subscribed),
    expireAt,
    level,
    raw: JSON.stringify({ subscription: sub?.subscription, balances }).slice(0, 500),
  };
}

/**
 * 静态模型目录（2026-10-25 DescribeKimiWorkConfig 实测，见 REVERSE.md §9）：
 * - k3d1-agent：K3.1 Pro（旗舰，桌面 agent 默认继任）
 * - k2d8-preview：K2.8 Preview
 * 旧 k2p6-agent/k2p5/kimi-k2.5 已从服务端目录下线。上游 body.model 原样透传。
 */
export const KIMIWORK_MODELS = [
  // 2026-10-25 DescribeKimiWorkConfig 实测（3.2.20.18 桌面对应的服务端目录）：
  // k3d1-agent（K3.1 Pro 旗舰）、k2d8-preview（K2.8 Preview）。旧 k2p6/k2p5 已下线。
  { id: "k3d1-agent", name: "K3.1 Pro", format: "anthropic" },
  { id: "k2d8-preview", name: "K2.8 Preview", format: "anthropic" },
];

/** 默认模型：k3d1-agent（K3.1 Pro，当前目录旗舰）。 */
const DEFAULT_MODEL = "k3d1-agent";

/**
 * 取本账号可用的聊天凭证：优先 meta.modelApiKey；没有或显式要求重换时用
 * access_token 现场换。返回 {apiKey, metaPatch}。
 */
async function resolveChatKey(accessToken, meta, { forceNew = false } = {}) {
  const existing = String(meta?.modelApiKey || "");
  if (existing && !forceNew) return { apiKey: existing, metaPatch: null };
  // forceNew（apiKey 401 自愈）：先删落库的旧 key 再换新，不然账号下 key 无限堆积
  const staleId = String(meta?.modelApiKeyId || "");
  if (forceNew && staleId) {
    try {
      await connectRpc(
        `${KIMI_BASE}${GATEWAY_PATHS.kimi}/kimi.gateway.credentials.v1.APIKeyService/DeleteAPIKey`,
        { id: staleId },
        { accessToken, meta },
      );
    } catch {
      // 删不掉不拦换新
    }
  }
  const keyInfo = await kimiworkKeyInfo(accessToken, meta, { allowReuse: !forceNew });
  return { apiKey: keyInfo.key, metaPatch: { modelApiKey: keyInfo.key, modelApiKeyId: keyInfo.id } };
}

// ── 二维码登录（逆向 LoginModal-DNIHX3dH.js + REST 适配层，2026-10-25）────
//
// 桌面/网页登录页的「二维码登录」tab 最终走的还是 account.gateway.v1：
//   REST 适配层映射（kimi-agent chunk 逐字）：
//     POST /user/wx/register_login       → AuthService/CreateLoginQRCode
//     GET  /user/wx/register_login/{id}  → AuthService/GetLoginQRCodeStatus
// 二维码内容（WechatLogin 组件逐字）：
//   {base}/wechat/mp/auth?id={code}&device_id={webId}
//   base = Lw computed：overseas→https://www.kimi.ai，CN→https://www.kimi.com
// 轮询间隔 1200ms（refetchInterval 逐字）；Status 枚举（descriptor 逐字）：
//   STATUS_UNSPECIFIED=0 PENDING=1 SCANNED=2 EXPIRED=3 SUCCESS=4
// SUCCESS 时 GetLoginQRCodeStatusResponse 直接带 access_token/refresh_token/user_id。

const QR_STATUS = { UNSPECIFIED: 0, PENDING: 1, SCANNED: 2, EXPIRED: 3, SUCCESS: 4 };
/** Connect-JSON 枚举响应兼容：字符串名（"STATUS_PENDING"，实测）或数字。 */
function normalizeQrStatus(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    if (/^\d+$/.test(value)) return Number(value);
    const name = value.trim().toUpperCase().replace(/^STATUS_/, "");
    if (name in QR_STATUS) return QR_STATUS[name];
  }
  return QR_STATUS.UNSPECIFIED;
}
const QR_CONTENT_BASE = "https://www.kimi.com";
/** 二维码有效期：与渲染层「过期刷新」节奏一致（约 3 分钟）。 */
const QR_TTL_MS = 3 * 60_000;

/** QR 流程：flowId → { code, deviceId, createdAt }（只在内存）。 */
const qrFlows = new Map();

/** 生成二维码登录：CreateLoginQRCode（空请求）→ 拼扫码 URL。
 *  create 请求头的 x-msh-device-id 必须与二维码 URL 里的 device_id 同值
 *  （桌面端两者都取 DataFinder webId——服务端按 device 绑定扫码会话，
 *  create 时不带/不一致会导致扫码确认页校验异常）。 */
export async function kimiworkQrStart() {
  const deviceId = kimiworkDeviceId(`qr:${Date.now()}:${Math.random()}`);
  const data = await connectRpc(
    `${AUTH_BASE}/account.gateway.v1.AuthService/CreateLoginQRCode`,
    {},
    { meta: { deviceId } },
  );
  const code = String(data?.code || "");
  if (!code) throw new Error("CreateLoginQRCode 未返回 code");
  const flowId = `kwqr-${code.slice(0, 12)}-${Date.now().toString(36)}`;
  qrFlows.set(flowId, { code, deviceId, createdAt: Date.now() });
  // 兜底清扫：过期流程不占内存
  if (qrFlows.size > 20) {
    for (const [key, flow] of qrFlows) {
      if (Date.now() - flow.createdAt > QR_TTL_MS + 60_000) qrFlows.delete(key);
    }
  }
  // ★ qrUrl 必须给：面板（web/js/accounts/login-actions.js startKimiworkQr）读的就是
  //   `data.qrUrl`，buildQrPoll 的 qrFrame 也只在拿到 qrUrl 时才渲染 <img>。
  //   此前这里只返回 qrText，前端拿不到图 → 卡片永远停在「点下方按钮生成二维码」的
  //   占位态，用户看到的就是「点了生成二维码一直 pending」。
  //   PNG 由本模块 kimiworkQrImage() 现画（不依赖上游图床），走 GET 直连
  //   /api/accounts/kimiwork/qr/image?flowId=…，与 baidu-qr.js 的返回形状保持一致。
  return {
    flowId,
    qrUrl: `/api/accounts/kimiwork/qr/image?flowId=${encodeURIComponent(flowId)}`,
    qrText: `${QR_CONTENT_BASE}/wechat/mp/auth?id=${code}&device_id=${deviceId}`,
  };
}

/** 二维码 PNG（面板 <img> 直连）。 */
export async function kimiworkQrImage(flowId) {
  const flow = qrFlows.get(String(flowId || ""));
  if (!flow) throw Object.assign(new Error("二维码会话不存在或已过期"), { code: "not_found" });
  const { default: QRCode } = await import("qrcode");
  return QRCode.toBuffer(
    `${QR_CONTENT_BASE}/wechat/mp/auth?id=${flow.code}&device_id=${flow.deviceId}`,
    { width: 260, margin: 2, color: { dark: "#000000", light: "#ffffff" } },
  );
}

/**
 * 轮询扫码状态（login-poller 的 poll 函数契约：pending/success + throw=failed）。
 * SUCCESS 后立刻换 coding apiKey（与 SMS 登录同一条入池路径）。
 */
export async function pollKimiworkQr(flowId) {
  const flow = qrFlows.get(String(flowId || ""));
  if (!flow) throw new Error("二维码会话不存在或已过期，请重新生成");
  if (Date.now() - flow.createdAt > QR_TTL_MS) {
    qrFlows.delete(flowId);
    throw new Error("二维码已过期，请重新生成");
  }
  const meta = { deviceId: flow.deviceId, loginVia: "qr" };
  const data = await connectRpc(
    `${AUTH_BASE}/account.gateway.v1.AuthService/GetLoginQRCodeStatus`,
    { code: flow.code },
    { meta },
  );
  // Connect-JSON 枚举以字符串名返回（实测 {"status":"STATUS_PENDING"}），
  // 兼容数字（二进制/未来变化）
  const status = normalizeQrStatus(data?.status);
  if (status === QR_STATUS.PENDING) return { status: "pending", message: "等待扫码（Kimi App / 微信）…" };
  if (status === QR_STATUS.SCANNED) return { status: "pending", message: "已扫码，请在手机上确认" };
  if (status === QR_STATUS.EXPIRED) {
    qrFlows.delete(flowId);
    throw new Error("二维码已过期，请重新生成");
  }
  if (status !== QR_STATUS.SUCCESS) {
    return { status: "pending", message: "等待扫码…" };
  }
  const accessToken = String(data?.access_token || data?.accessToken || "");
  if (!accessToken) {
    const { logError } = await import("./logbuf.js");
    logError("kimiwork", `QR SUCCESS 但无 token：响应=${JSON.stringify(data).slice(0, 400)}`);
    throw new Error(`扫码成功但未返回 access_token（响应原文：${JSON.stringify(data).slice(0, 300)}）`);
  }
  qrFlows.delete(flowId);
  const accountMeta = { ...meta, userId: String(data?.user_id || "") };
  let modelApiKey = "";
  try {
    modelApiKey = await kimiworkCreateApiKey(accessToken, accountMeta);
    accountMeta.modelApiKey = modelApiKey;
  } catch {
    // 与 SMS 路径一致：换钥失败不阻断入池，聊天首呼懒换
  }
  return {
    status: "success",
    account: {
      provider: "kimiwork",
      accessToken,
      refreshToken: String(data?.refresh_token || data?.refreshToken || "") || null,
      expiresIn: kimiworkTokenLifetimeSeconds(accessToken),
      label: "KimiWork 扫码",
      meta: accountMeta,
    },
  };
}

/**
 * 专用聊天通道：Anthropic Messages。
 * - token 形态：meta.modelApiKey（coding apiKey），不是账号 access_token
 * - UA / anthropic-version 与 openclaw kimi-coding 一致（上游按它识别客户端）
 * - apiKey 401 时用 access_token 重换一次再重试（key 被吊销/过期的自愈路径）
 * 返回上游 Response（SSE 直通，编排层按 anthropic 格式消费）。
 */
export async function callKimiworkChat({ token, meta = {}, bodyBuffer, modelId, persist = null }) {
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  // 内部统一形态是 OpenAI（+ x_anthropic_thinking / cache_control 承载字段），
  // 上游是 Anthropic Messages —— 与通用 anthropic 上游同一转换（upstream.js
  // 的 openAIToAnthropicRequest 逐字同参），漏掉这步上游直接 400 invalid_argument。
  const anthropicBody = openAIToAnthropicRequest(
    { ...body, model: String(modelId || body?.model || DEFAULT_MODEL) },
    { forceStream: true }
  );
  anthropicBody.model = String(modelId || DEFAULT_MODEL);
  anthropicBody.stream = true; // 上游按官方 CLI 形态恒流式（stream:false 也不接受）
  // agent-gw 对 tool_result.content 缺失/空串都回 Field required（Pydantic，
  // 2026-10-27 直打实测）；OpenAI 形内部体的空 tool 消息在这里兜底补齐。
  fillToolResultContent(anthropicBody);
  // 历史裁剪留下的孤儿 tool_result（tool_use 已被裁掉）同样被上游 400（见函数注释）
  stripOrphanToolResults(anthropicBody);

  const chatHeaders = (apiKey) => ({
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "anthropic-version": "2023-06-01",
    "User-Agent": CHAT_USER_AGENT,
    Authorization: `Bearer ${apiKey}`,
  });

  const { apiKey, metaPatch } = await resolveChatKey(token, meta);
  // mint/reuse 出的 key 落库：不回写的话每次聊天都走一遍 ListAPIKeys/CreateAPIKey
  if (metaPatch && typeof persist === "function") {
    try {
      await persist({ metaPatch });
    } catch {
      // 落库失败不影响本次聊天
    }
  }
  let res = await directFetch(CHAT_URL, {
    method: "POST",
    headers: chatHeaders(apiKey),
    body: JSON.stringify(anthropicBody),
    signal: AbortSignal.timeout(300_000),
  });

  // apiKey 失效自愈：先删旧 key 再换一枚重试一次（只重试一次）。
  if (res.status === 401 || res.status === 403) {
    try {
      const { apiKey: fresh, metaPatch: freshPatch } = await resolveChatKey(token, meta, { forceNew: true });
      if (freshPatch && typeof persist === "function") {
        try {
          await persist({ metaPatch: freshPatch });
        } catch {
          // 落库失败不影响重试
        }
      }
      res = await directFetch(CHAT_URL, {
        method: "POST",
        headers: chatHeaders(fresh),
        body: JSON.stringify(anthropicBody),
        signal: AbortSignal.timeout(300_000),
      });
    } catch {
      // 重换失败：返回首个 401 响应，由上层 401 门控接管
    }
  }
  return res;
}

/**
 * 模型目录（对外 /v1/models 与面板刷新用）。
 *
 * ── 上游有真接口（2026-10-25 从桌面 descriptor 解出）────────
 * `ConfigService/DescribeKimiWorkConfig`（kimi.gateway.config.v1，apiv2 前缀）：
 *   请求 {} → 响应 { models[]{key, display?, capabilities[], default_model_key, ...} }
 *   KimiWorkModel 字段（descriptor 实证）：key=1, request_params, display,
 *   switchable_to, capabilities, daimon_model_config, retry_options, legacy_ids
 * 失败（无 token/上游变卦）→ 回退静态表。
 */
export async function kimiworkModels(token = null, meta = {}) {
  if (token) {
    try {
      const cfg = await connectRpc(
        `${KIMI_BASE}${GATEWAY_PATHS.kimi}/kimi.gateway.config.v1.ConfigService/DescribeKimiWorkConfig`,
        {},
        { accessToken: token, meta },
      );
      const list = Array.isArray(cfg?.models) ? cfg.models : [];
      if (list.length > 0) {
        return list
          .filter((m) => String(m?.key || "").trim())
          .map((m) => ({
            id: String(m.key),
            name: String(m?.display?.displayName || m.key),
            format: "anthropic", // 上游固定 Anthropic Messages（同静态表）
          }));
      }
    } catch {
      // 静态兜底
    }
  }
  return KIMIWORK_MODELS.map((m) => ({ ...m }));
}
