import { constants as cryptoConstants, publicEncrypt, randomUUID } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { solveTencentChallenge } from "./tencent-tst.js";
import { decodeOrcatermJwt, normalizeOrcatermToken, orcatermUserInfo } from "./orcaterm.js";

/**
 * 腾讯云账号登录（纯 HTTP）—— OrcaTerm / 腾讯云系渠道共用。
 *
 * auth-api 调用同时携带 `?t=<ms>&payload=<JSON>` 与 JSON body。
 * 扫码登录分别在 open.weixin.qq.com / open.work.weixin.qq.com 长轮询，
 * 确认后仍由 cloud.tencent.com 回调下发 uin/skey 登录态。
 */

const DEFAULT_TENCENT_BASE = "https://cloud.tencent.com";
const DEFAULT_WECHAT_LP_BASE = "https://lp.open.weixin.qq.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FLOW_TTL_MS = 5 * 60_000;
const QR_FLOW_TTL_MS = 10 * 60_000;
const EMAIL_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDmRjZFlLX9akll+2dCdtN5ehDxPvmWes3kchShI1FafeorF+LWm5oK2YJFTpzA9WO2Xod1Q1FUrt82bjfYRHDfoerJ6rjMtjgXnDAYsk6nbhefibbQzYzxNA62yc6TbpUvRi+SosLfGQifqwtu/6OBMokagLvbujKFpAfb9cfGewIDAQAB
-----END PUBLIC KEY-----`;

const flows = new Map();
const wechatFlows = new Map();
const weworkFlows = new Map();

function tencentBase() {
  return String(process.env.TENCENT_CLOUD_BASE_URL || "").trim().replace(/\/+$/, "") || DEFAULT_TENCENT_BASE;
}

function wechatLpBase() {
  return String(process.env.TENCENT_WECHAT_LP_BASE_URL || "").trim().replace(/\/+$/, "") || DEFAULT_WECHAT_LP_BASE;
}

function orcatermWebBase() {
  return String(process.env.ORCATERM_WEB_BASE_URL || "").trim().replace(/\/+$/, "")
    || "https://orcaterm.cloud.tencent.com";
}

function orcatermTerminalUrl() {
  return `${orcatermWebBase()}/terminal`;
}

function sweepMap(map, ttl) {
  const now = Date.now();
  for (const [id, flow] of map) {
    if (now - flow.createdAt > ttl) map.delete(id);
  }
}

function sweep() {
  sweepMap(flows, FLOW_TTL_MS);
  sweepMap(wechatFlows, QR_FLOW_TTL_MS);
  sweepMap(weworkFlows, QR_FLOW_TTL_MS);
}

function browserHeaders(referer = `${tencentBase()}/login`) {
  return {
    Accept: "application/json, text/html, application/xhtml+xml, text/javascript, */*",
    "User-Agent": UA,
    Referer: referer,
  };
}

async function responseBody(res) {
  const text = await res.text();
  try {
    return { body: text ? JSON.parse(text) : null, text };
  } catch {
    return { body: null, text };
  }
}

/** 调一个 auth-api 动作。 */
async function callAuthApi(service, action, payload, cookie) {
  const query = new URLSearchParams({
    t: String(Date.now()),
    payload: JSON.stringify(payload),
  });
  const res = await directFetch(
    `${tencentBase()}/auth-api/${service}/${action}?${query.toString()}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...browserHeaders(),
        Origin: tencentBase(),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25_000),
    }
  );
  const { body, text } = await responseBody(res);
  return { res, body, text };
}

/** 把 Set-Cookie 合并进已有 cookie 串（同名覆盖）。 */
function mergeCookies(existing, setCookieList) {
  const jar = new Map();
  for (const pair of String(existing || "").split(";")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const at = trimmed.indexOf("=");
    if (at > 0) jar.set(trimmed.slice(0, at), trimmed.slice(at + 1));
  }
  for (const raw of setCookieList || []) {
    const pair = String(raw).split(";")[0];
    const at = pair.indexOf("=");
    if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

/** 从 cookie 串里取某个值。 */
function cookieValue(cookie, name) {
  for (const pair of String(cookie || "").split(";")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const at = trimmed.indexOf("=");
    if (at > 0 && trimmed.slice(0, at) === name) return trimmed.slice(at + 1);
  }
  return "";
}

function cloudSession(cookie, data = {}, extra = {}) {
  const uin = cookieValue(cookie, "uin") || String(data?.uin || "");
  return {
    cookie,
    uin,
    ownerUin: cookieValue(cookie, "ownerUin") || String(data?.ownerUin || uin),
    ...extra,
  };
}

function assertCloudSession(session) {
  if (!cookieValue(session.cookie, "skey") && !session.uin) {
    // 扫码已确认、但腾讯云没有下发完整登录态。常见于「新设备 / 异地登录」触发风控，
    // 需要在网页里再过一次安全验证（短信/人脸/设备确认），纯 HTTP 链路拿不到这一步。
    // 把原因写清楚，避免前端一律显示成「二维码已过期」。
    throw new Error(
      "扫码已确认，但腾讯云未下发登录态（新设备或异地登录触发了额外安全验证）。请改用「邮箱密码」登录，或先在浏览器里完成一次该账号的腾讯云登录以解除风控"
    );
  }
  return session;
}

/** 跟随腾讯云域内回调跳转；业务跳转地址交给 OrcaTerm 换发步骤处理。 */
async function completeCloudCallback(startUrl, initialCookie) {
  const cloudHost = new URL(tencentBase()).host;
  let current = String(startUrl);
  let cookie = String(initialCookie || "");
  for (let hop = 0; hop < 8; hop += 1) {
    const res = await directFetch(current, {
      headers: {
        ...browserHeaders(current),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      redirect: "manual",
      signal: AbortSignal.timeout(25_000),
    });
    cookie = mergeCookies(cookie, res.headers.getSetCookie?.() || []);
    const { body } = await responseBody(res);
    const extra = {
      redirectUrl: current,
      response: body?.data?.Response || body?.data || body || null,
      tokenHeader: res.headers.get("x-ot-token-refreshed") || "",
    };
    if (res.status >= 400) throw new Error(`腾讯云登录回调被拒（HTTP ${res.status}）`);
    if (res.status < 300 || res.status >= 400) return cloudSession(cookie, body?.data || body || {}, extra);
    const location = res.headers.get("location");
    if (!location) return cloudSession(cookie, body?.data || body || {}, extra);
    const next = new URL(location, current);
    if (next.host !== cloudHost) {
      return cloudSession(cookie, body?.data || body || {}, { ...extra, redirectUrl: next.toString() });
    }
    current = next.toString();
  }
  throw new Error("腾讯云登录回调重定向次数过多");
}

async function imageDataUrl(url, referer, cookie = "") {
  const res = await directFetch(url, {
    headers: {
      ...browserHeaders(referer),
      Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`二维码图片获取失败（HTTP ${res.status}）`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length === 0) throw new Error("二维码图片为空");
  const mime = String(res.headers.get("content-type") || "image/jpeg").split(";")[0];
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

function decodeHtmlAttribute(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function authSucceeded(body) {
  return body?.success === 1 || body?.success === true || Number(body?.success) === 1;
}

/**
 * 第一步：发短信验证码。
 * @returns {Promise<{maskedPhone?: string, message: string}>}
 */
export async function tencentSendSmsCode(phone) {
  const value = String(phone || "").trim();
  if (!/^1[3-9]\d{9}$/.test(value)) throw new Error("手机号格式不正确（11 位，1 开头）");
  sweep();

  const challenge = await solveTencentChallenge({ url: `${tencentBase()}/login` });
  const { res, body, text } = await callAuthApi(
    "login",
    "sendSmsCodeWithoutLogin",
    { countryCode: "86", phoneNumber: value, accountType: "phone" },
    challenge.cookie
  );

  if (!res.ok || !authSucceeded(body)) {
    const code = String(body?.code || "");
    const message = String(body?.message || text.slice(0, 120) || `HTTP ${res.status}`);
    const err = new Error(describeSendSmsError(code, message));
    if (/PhoneNotSupportLogin|NotRegistered/i.test(code)) err.code = "phone_not_registered";
    throw err;
  }

  flows.set(value, {
    challengeCookie: challenge.cookie,
    createdAt: Date.now(),
    data: body?.data || {},
  });
  return {
    message: "验证码已发送",
    maskedPhone: String(body?.data?.maskedPhone || body?.data?.phone || "").slice(0, 20),
  };
}

function describeSendSmsError(code, message) {
  if (/PhoneNotSupportLogin/i.test(code)) {
    return `该手机号在腾讯云未注册，或账号未开启「手机号登录」。请先在腾讯云控制台绑定手机号，或改用扫码/账号密码登录。`;
  }
  if (/LimitExceeded|TooManyRequests|Frequency/i.test(code)) {
    return `验证码发送过于频繁，请稍后再试。`;
  }
  return message || "验证码发送失败";
}

/** 用短信验证码完成登录，返回腾讯云登录态 cookie。 */
export async function tencentLoginWithSmsCode(phone, code) {
  const value = String(phone || "").trim();
  const smsCode = String(code || "").trim();
  if (!value || !smsCode) throw new Error("手机号与验证码必填");

  const flow = flows.get(value);
  if (!flow) throw new Error("验证码会话不存在或已过期，请重新获取验证码");
  if (Date.now() - flow.createdAt > FLOW_TTL_MS) {
    flows.delete(value);
    throw new Error("验证码已过期，请重新获取");
  }

  const { res, body, text } = await callAuthApi(
    "login",
    "checkSmsCode",
    { countryCode: "86", phoneNumber: value, smsCode, accountType: "phone" },
    flow.challengeCookie
  );

  if (!res.ok || !authSucceeded(body)) {
    const code2 = String(body?.code || "");
    const message = String(body?.message || text.slice(0, 120) || `HTTP ${res.status}`);
    const err = new Error(/SmsCode.*(Invalid|Expired)|验证码/i.test(`${code2} ${message}`)
      ? "验证码不正确或已过期，请重新输入"
      : message || "登录失败");
    err.code = "invalid_code";
    throw err;
  }

  const cookie = mergeCookies(flow.challengeCookie, res.headers.getSetCookie?.() || []);
  flows.delete(value);
  return assertCloudSession(cloudSession(cookie, body?.data || {}));
}

/** 与官方 JSEncrypt 默认模式一致：RSA PKCS#1 v1.5，输出 Base64。 */
export function encryptTencentPassword(password) {
  const plaintext = Buffer.from(String(password), "utf8");
  if (plaintext.length > 117) {
    const err = new Error("密码 UTF-8 编码后超过 117 字节，无法使用腾讯云 RSA 登录，请改用扫码或短信");
    err.code = "validation_failed";
    throw err;
  }
  return publicEncrypt(
    { key: EMAIL_PUBLIC_KEY, padding: cryptoConstants.RSA_PKCS1_PADDING },
    plaintext
  ).toString("base64");
}

function describeEmailError(code, message) {
  if (/LoginCaptchaRequired|LoginNeedCaptcha|CommonVCodeError/i.test(code)) {
    const err = new Error("腾讯云要求额外安全验证，请改用微信/企业微信扫码或短信登录");
    err.code = "captcha_required";
    return err;
  }
  if (/InValidAccountOrPasswd|LoginPasswordNotMatch|AccountNotMatch/i.test(code)) {
    const err = new Error("邮箱或密码不正确，请重新输入");
    err.code = "invalid_credentials";
    return err;
  }
  if (/ActivateMail/i.test(code)) {
    const err = new Error("该邮箱尚未激活，请先在腾讯云完成邮箱激活");
    err.code = "email_activation_required";
    return err;
  }
  if (/Overlimit|LimitExceeded|TooManyRequests/i.test(code)) {
    const err = new Error("密码错误次数过于频繁，请稍后再试或改用扫码登录");
    err.code = "login_limited";
    return err;
  }
  return new Error(message || "邮箱登录失败");
}

/** 邮箱密码登录：密码只在内存中 RSA 加密，不写入流程缓存或日志。 */
export async function tencentLoginWithEmail(mail, password) {
  const email = String(mail || "").trim();
  const secret = String(password || "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    const err = new Error("邮箱格式不正确");
    err.code = "validation_failed";
    throw err;
  }
  if (!secret) {
    const err = new Error("密码必填");
    err.code = "validation_failed";
    throw err;
  }

  const challenge = await solveTencentChallenge({ url: `${tencentBase()}/login` });
  const payload = { loginType: "email", mail: email, password: encryptTencentPassword(secret) };
  const { res, body, text } = await callAuthApi("login", "submit", payload, challenge.cookie);
  if (!res.ok || !authSucceeded(body)) {
    throw describeEmailError(
      String(body?.code || ""),
      String(body?.message || text.slice(0, 160) || `HTTP ${res.status}`)
    );
  }
  const cookie = mergeCookies(challenge.cookie, res.headers.getSetCookie?.() || []);
  return assertCloudSession(cloudSession(cookie, body?.data || {}));
}

/** 微信扫码：腾讯云授权地址 → qrconnect uuid → 二维码图片。 */
export async function startTencentWechatLogin() {
  sweep();
  const callback = new URL("/login/callback", tencentBase());
  callback.searchParams.set("login_type", "wx");
  callback.searchParams.set("s_url", orcatermTerminalUrl());
  const startUrl = new URL("/login/wechat", tencentBase());
  startUrl.searchParams.set("s_url", callback.toString());
  startUrl.searchParams.set("passthruCallback", "1");
  startUrl.searchParams.set("theme", "simpleV4");
  startUrl.searchParams.set("noRedirect", "1");
  startUrl.searchParams.set("t", String(Date.now()));

  const res = await directFetch(startUrl, {
    headers: browserHeaders(`${tencentBase()}/login`),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  const cloudCookie = mergeCookies("", res.headers.getSetCookie?.() || []);
  const { body, text } = await responseBody(res);
  if (!res.ok || !body?.wechatLoginUrl) {
    throw new Error(body?.message || text.slice(0, 120) || `微信授权地址获取失败（HTTP ${res.status}）`);
  }
  const authUrl = new URL(body.wechatLoginUrl);
  const state = authUrl.searchParams.get("state") || "";
  const callbackUrl = authUrl.searchParams.get("redirect_uri") || "";
  if (!state || !callbackUrl) throw new Error("微信授权地址缺少 state/redirect_uri");

  const page = await directFetch(authUrl, {
    headers: browserHeaders(startUrl.toString()),
    signal: AbortSignal.timeout(20_000),
  });
  const html = await page.text();
  if (!page.ok) throw new Error(`微信授权页获取失败（HTTP ${page.status}）`);
  const uuid = html.match(/\/connect\/qrcode\/([A-Za-z0-9_-]+)/)?.[1];
  if (!uuid) throw new Error("微信授权页里没找到二维码");
  const qrDataUrl = await imageDataUrl(new URL(`/connect/qrcode/${uuid}`, authUrl), authUrl.toString());

  const flowId = randomUUID();
  wechatFlows.set(flowId, {
    uuid,
    state,
    callbackUrl,
    cloudCookie,
    lpBase: wechatLpBase(),
    createdAt: Date.now(),
  });
  return { flowId, qrDataUrl };
}

/** 微信长轮询；405 时带 code/state 回腾讯云换登录 Cookie。 */
export async function pollTencentWechatLogin(flowId) {
  const flow = wechatFlows.get(flowId);
  if (!flow) return { status: "expired" };
  if (Date.now() - flow.createdAt > QR_FLOW_TTL_MS) {
    wechatFlows.delete(flowId);
    return { status: "expired" };
  }
  const url = `${flow.lpBase}/connect/l/qrconnect?uuid=${encodeURIComponent(flow.uuid)}&_=${Date.now()}`;
  const res = await directFetch(url, {
    headers: browserHeaders("https://open.weixin.qq.com/"),
    signal: AbortSignal.timeout(35_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`微信扫码状态获取失败（HTTP ${res.status}）`);
  const errcode = Number(text.match(/wx_errcode=(\d+)/)?.[1]);
  if (errcode === 408) return { status: "waiting" };
  if (errcode === 404) return { status: "scanned" };
  if (errcode === 403) { wechatFlows.delete(flowId); return { status: "canceled" }; }
  if (errcode === 402 || errcode === 500) { wechatFlows.delete(flowId); return { status: "expired" }; }
  if (errcode !== 405) throw new Error(`未知扫码状态 wx_errcode=${errcode}`);
  const code = text.match(/wx_code='([^']*)'/)?.[1] || "";
  if (!code) throw new Error("扫码确认成功但未返回授权码");
  if (flow.completing) return { status: "scanned" };
  flow.completing = true;
  try {
    const callback = new URL(flow.callbackUrl);
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", flow.state);
    const session = assertCloudSession(await completeCloudCallback(callback, flow.cloudCookie));
    wechatFlows.delete(flowId);
    return { status: "ok", ...session };
  } catch (err) {
    flow.completing = false;
    throw err;
  }
}

function weworkSettings(html) {
  const match = String(html || "").match(/window\.settings\s*=\s*(\{[\s\S]*?\})\s*;\s*<\/script>/i);
  if (!match) throw new Error("企业微信授权页缺少 window.settings");
  try {
    return JSON.parse(match[1]);
  } catch {
    throw new Error("企业微信授权页 settings 不是合法 JSON");
  }
}

/** 企业微信扫码：腾讯云 iframe → window.settings → qrImg。 */
export async function startTencentWeworkLogin() {
  sweep();
  const callback = new URL("/login/callback", tencentBase());
  callback.searchParams.set("login_type", "wework");
  callback.searchParams.set("s_url", orcatermTerminalUrl());
  const startUrl = new URL("/account/wework/qrcode", tencentBase());
  startUrl.searchParams.set("s_url", callback.toString());

  const res = await directFetch(startUrl, {
    headers: browserHeaders(`${tencentBase()}/login`),
    signal: AbortSignal.timeout(20_000),
  });
  const cloudCookie = mergeCookies("", res.headers.getSetCookie?.() || []);
  const html = await res.text();
  if (!res.ok) throw new Error(`企业微信授权页获取失败（HTTP ${res.status}）`);
  const iframeSrc = html.match(/<iframe[^>]+src=["']([^"']+)["']/i)?.[1];
  if (!iframeSrc) throw new Error("企业微信授权页里没找到扫码 iframe");
  const iframeUrl = new URL(decodeHtmlAttribute(iframeSrc), startUrl);

  const page = await directFetch(iframeUrl, {
    headers: browserHeaders(startUrl.toString()),
    signal: AbortSignal.timeout(20_000),
  });
  const workCookie = mergeCookies("", page.headers.getSetCookie?.() || []);
  const pageHtml = await page.text();
  if (!page.ok) throw new Error(`企业微信扫码页获取失败（HTTP ${page.status}）`);
  const settings = weworkSettings(pageHtml);
  if (settings.errCode) throw new Error(settings.errMsg || `企业微信扫码初始化失败（${settings.errCode}）`);
  if (!settings.key || !settings.qrUrl || !settings.redirect_uri || !settings.appid) {
    throw new Error("企业微信扫码参数不完整");
  }
  const qrDataUrl = await imageDataUrl(new URL(settings.qrUrl, iframeUrl), iframeUrl.toString(), workCookie);

  const flowId = randomUUID();
  weworkFlows.set(flowId, {
    settings,
    iframeUrl: iframeUrl.toString(),
    cloudCookie,
    workCookie,
    lastStatus: "",
    createdAt: Date.now(),
  });
  return { flowId, qrDataUrl };
}

function parseJsonp(text) {
  const start = String(text || "").indexOf("{");
  const end = String(text || "").lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("企业微信扫码状态不是合法 JSONP");
  return JSON.parse(text.slice(start, end + 1));
}

/** 企业微信 JSONP 长轮询；成功后带 auth_code/state/appid 走腾讯云回调。 */
export async function pollTencentWeworkLogin(flowId) {
  const flow = weworkFlows.get(flowId);
  if (!flow) return { status: "expired" };
  if (Date.now() - flow.createdAt > QR_FLOW_TTL_MS) {
    weworkFlows.delete(flowId);
    return { status: "expired" };
  }
  const { settings } = flow;
  const url = new URL(settings.longPollGetUrl || "/wwopen/sso/l/qrConnect", flow.iframeUrl);
  url.searchParams.set("key", settings.key);
  url.searchParams.set("redirect_uri", settings.redirect_uri);
  url.searchParams.set("appid", settings.appid);
  url.searchParams.set("callback", "jsonpCallback");
  url.searchParams.set("_", String(Date.now()));
  if (flow.lastStatus) url.searchParams.set("lastStatus", flow.lastStatus);
  const res = await directFetch(url, {
    headers: {
      ...browserHeaders(flow.iframeUrl),
      ...(flow.workCookie ? { Cookie: flow.workCookie } : {}),
    },
    signal: AbortSignal.timeout(65_000),
  });
  flow.workCookie = mergeCookies(flow.workCookie, res.headers.getSetCookie?.() || []);
  const text = await res.text();
  if (!res.ok) throw new Error(`企业微信扫码状态获取失败（HTTP ${res.status}）`);
  const result = parseJsonp(text);
  const status = String(result.status || "");
  flow.lastStatus = status;
  if (status === "QRCODE_SCAN_NEVER" || status === "QRCODE_SCAN_FAIL") return { status: "waiting" };
  if (status === "QRCODE_SCAN_ING") return { status: "scanned", authSource: result.auth_source || "" };
  if (status === "QRCODE_SCAN_ERR") { weworkFlows.delete(flowId); return { status: "expired" }; }
  if (status !== "QRCODE_SCAN_SUCC") throw new Error(`未知企业微信扫码状态 ${status || "empty"}`);
  if (flow.completing) return { status: "scanned", authSource: result.auth_source || "" };
  flow.completing = true;
  try {
    const callback = new URL(decodeHtmlAttribute(result.redirect_uri || settings.redirect_uri));
    callback.searchParams.set(Number(settings.code_type) === 1 ? "auth_code" : "code", String(result.auth_code || ""));
    callback.searchParams.set("state", settings.state || "");
    callback.searchParams.set("appid", settings.appid);
    if (!result.auth_code) throw new Error("企业微信确认成功但未返回授权码");
    const session = assertCloudSession(await completeCloudCallback(callback, flow.cloudCookie));
    weworkFlows.delete(flowId);
    return { status: "ok", ...session };
  } catch (err) {
    flow.completing = false;
    throw err;
  }
}

function firstOrcatermJwt(...candidates) {
  for (const candidate of candidates) {
    const token = normalizeOrcatermToken(candidate);
    if (decodeOrcatermJwt(token)) return token;
  }
  return "";
}

function sessionIdFrom(value) {
  if (!value) return "";
  try {
    const url = new URL(String(value));
    return url.searchParams.get("session_id") || url.searchParams.get("sessionId") || "";
  } catch {
    return "";
  }
}

async function orcatermAuthStatus(cookie) {
  const res = await directFetch(
    `${orcatermWebBase()}/cgi/capi?i=account/GetAuthStatus&uin=&region=ap-guangzhou`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": UA,
        Origin: orcatermWebBase(),
        Referer: `${orcatermWebBase()}/`,
        Cookie: String(cookie || ""),
      },
      body: JSON.stringify({
        serviceType: "account",
        action: "GetAuthStatus",
        region: "ap-guangzhou",
        data: { Version: "2018-12-25" },
      }),
      signal: AbortSignal.timeout(25_000),
    }
  );
  const nextCookie = mergeCookies(cookie, res.headers.getSetCookie?.() || []);
  const { body, text } = await responseBody(res);
  const response = body?.data?.Response || {};
  const error = response.Error;
  if (error) {
    const code = String(error.Code || "");
    if (/NEED_UIN_AND_SKEY|AuthFailure|Unauthorized|VERIFY_USER_FAILED/i.test(code)) {
      throw new Error("腾讯云登录成功，但 OrcaTerm 未授权该账号：请在 orcaterm.cloud.tencent.com 首次开通一次");
    }
    throw new Error(`OrcaTerm 授权校验失败：${error.Message || code}`);
  }
  if (!res.ok) throw new Error(`OrcaTerm 授权校验失败（HTTP ${res.status}，${text.slice(0, 100)}）`);
  return {
    response,
    cookie: nextCookie,
    accessToken: firstOrcatermJwt(
      cookieValue(nextCookie, "ot_session"),
      res.headers.get("x-ot-token-refreshed"),
      response.AccessToken,
      response.accessToken
    ),
    sessionId: sessionIdFrom(response.loginUrl || response.redirectUrl || response.url)
      || String(response.sessionId || response.session_id || ""),
  };
}

/**
 * 用登录态 cookie 校验 OrcaTerm 侧是否真的可用。
 * 门户登录成功不等于 OrcaTerm 已授权，直接入池会在聊天时才发现不可用。
 */
export async function verifyTencentCookieForOrcaterm(cookie) {
  return (await orcatermAuthStatus(cookie)).response;
}

async function followTerminalForToken(startUrl, initialCookie) {
  const allowedHost = new URL(orcatermWebBase()).host;
  let current = String(startUrl);
  let cookie = String(initialCookie || "");
  let accessToken = "";
  let sessionId = sessionIdFrom(current);
  for (let hop = 0; hop < 4; hop += 1) {
    let url;
    try {
      url = new URL(current);
    } catch {
      break;
    }
    if (url.host !== allowedHost) break;
    const res = await directFetch(url, {
      headers: {
        ...browserHeaders(`${orcatermWebBase()}/terminal`),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      redirect: "manual",
      signal: AbortSignal.timeout(25_000),
    });
    cookie = mergeCookies(cookie, res.headers.getSetCookie?.() || []);
    const { body } = await responseBody(res);
    const response = body?.data?.Response || body?.data || body || {};
    accessToken = firstOrcatermJwt(
      accessToken,
      cookieValue(cookie, "ot_session"),
      res.headers.get("x-ot-token-refreshed"),
      response.AccessToken,
      response.accessToken
    );
    sessionId = sessionId || sessionIdFrom(current)
      || String(response.sessionId || response.session_id || "");
    if (res.status >= 400) throw new Error(`OrcaTerm 会话换发失败（HTTP ${res.status}）`);
    if (res.status < 300 || res.status >= 400) return { cookie, accessToken, sessionId, redirectUrl: current };
    const location = res.headers.get("location");
    if (!location) return { cookie, accessToken, sessionId, redirectUrl: current };
    current = new URL(location, current).toString();
    sessionId = sessionId || sessionIdFrom(current);
  }
  return { cookie, accessToken, sessionId, redirectUrl: current };
}

async function exchangeOrcatermSessionId(sessionId, cookie, uin) {
  const url = new URL("/cgi/api", orcatermWebBase());
  url.searchParams.set("action", "OAuthExchangeToken");
  url.searchParams.set("uin", String(uin || "").replace(/^o0*/, ""));
  const res = await directFetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": UA,
      Origin: orcatermWebBase(),
      Referer: `${orcatermWebBase()}/terminal`,
      Cookie: cookie,
    },
    body: JSON.stringify({ action: "OAuthExchangeToken", data: { sessionId } }),
    signal: AbortSignal.timeout(25_000),
  });
  const nextCookie = mergeCookies(cookie, res.headers.getSetCookie?.() || []);
  const { body } = await responseBody(res);
  const response = body?.data?.Response || {};
  if (!res.ok || response.Error) {
    throw new Error(`OrcaTerm 会话兑换失败：${response.Error?.Message || response.Error?.Code || `HTTP ${res.status}`}`);
  }
  return {
    cookie: nextCookie,
    accessToken: firstOrcatermJwt(
      response.AccessToken,
      response.accessToken,
      res.headers.get("x-ot-token-refreshed"),
      cookieValue(nextCookie, "ot_session")
    ),
  };
}

/**
 * 把 cloud.tencent.com 门户会话换成聊天/续期实际消费的 ot_session 裸 JWT。
 * 取不到 JWT 时拒绝入池，不能把整段门户 Cookie 塞进 Bearer。
 */
export async function exchangeTencentCookieForOrcaterm(session) {
  const status = await orcatermAuthStatus(session.cookie);
  let cookie = status.cookie;
  let accessToken = firstOrcatermJwt(
    status.accessToken,
    session.tokenHeader,
    cookieValue(cookie, "ot_session"),
    session.response?.AccessToken,
    session.response?.accessToken
  );
  let sessionId = status.sessionId || sessionIdFrom(session.redirectUrl)
    || String(session.response?.sessionId || session.response?.session_id || "");

  if (!accessToken && session.redirectUrl) {
    const terminal = await followTerminalForToken(session.redirectUrl, cookie);
    cookie = terminal.cookie;
    accessToken = firstOrcatermJwt(accessToken, terminal.accessToken, cookieValue(cookie, "ot_session"));
    sessionId = sessionId || terminal.sessionId;
  }
  if (!accessToken && sessionId) {
    const exchanged = await exchangeOrcatermSessionId(sessionId, cookie, session.uin);
    cookie = exchanged.cookie;
    accessToken = firstOrcatermJwt(exchanged.accessToken, cookieValue(cookie, "ot_session"));
  }
  if (!accessToken) {
    throw new Error("腾讯云登录成功，但 OrcaTerm 未返回 ot_session 会话，请重新登录或先在官方控制台开通");
  }

  const claims = decodeOrcatermJwt(accessToken);
  if (claims?.exp && claims.exp * 1000 <= Date.now()) throw new Error("OrcaTerm 返回的 ot_session 已过期，请重新登录");
  const info = await orcatermUserInfo(accessToken, claims?.userId || "");
  return {
    accessToken,
    expiresIn: claims?.exp ? Math.max(60, claims.exp - Math.floor(Date.now() / 1000)) : 2 * 3600,
    userId: info.userId,
    nickname: info.nickname,
    ownerUin: session.ownerUin || "",
    portalCookie: cookie,
  };
}
