import { currentLoginFetch } from "../net/login-scope.js";
import { currentUpstreamFetch } from "../net/relay-scope.js";
import { directFetch } from "../net/direct-fetch.js";

/**
 * MuseWeb（muse.ai 网页端）登录与凭据。
 *
 * ── 实测确认的登录链路（2026-10-28）───────────────────────────
 *   ① POST /api/auth/native/restart    {resume:false}
 *      → {csrf_token, flow_state} + 登录会话 Cookie
 *   ② flow_state === "new" 时 POST /api/auth/native/start
 *   ③ POST /api/auth/native/send-otp    {contact_point, region}
 *   ④ 邮箱收到 "Use code NNNNNN to log in"
 *   ⑤ POST /api/auth/native/confirm-otp {otp_code, remember_device, return_to}
 *      → 下发 hatch_sess / hatch_native_auth_device / datr 等 Cookie
 *   ⑥ POST /api/auth/save-account
 *
 * ── 易错点 ──────────────────────────────────────────────────
 * CSRF token 来自 restart 的 JSON，不是首页 HTML。send-otp 与 confirm-otp
 * 必须复用同一份 token 和 Cookie jar，不能在验码时另起登录会话。
 * 这些接口不带浏览器头时上游返回 **403**（不是 401）。必须带
 * Origin/Referer/Sec-Fetch-*，否则会被误判成「接口不存在」。
 */

const ORIGIN = "https://muse.ai";
const MUSE_WEB_SUBSCRIPTION_ACTION = "409b972cbb33d3e372f4ca9d3c8332677217064f62";

/**
 * 登录/查询走哪条出网通道。
 *
 * 面板「登录出网通道」选中的中继会通过 AsyncLocalStorage 传播到这里
 * （见 net/login-scope.js）；没有选中继就直连。
 *
 * 为什么必须支持中继：服务器到 muse.ai 的链路拿不到 CSRF（`/` 只回 307，
 * auth.muse.ai 直接 400），只有经中继出海才是完整可用的浏览器链路。
 */
function pickFetch(fetchFn = null) {
  // 通道优先级：显式传入 → 登录作用域 → 上游作用域 → directFetch 直连。
  //
  // 最后一档**不能是裸 fetch**：出站通道封闭性（硬约束 9）要求所有出网经
  // net/safe-fetch.js 校验。此前这里回落 `fetch`，而 museweb 又被列入
  // RELAY_UNSUPPORTED_PROVIDERS（上游作用域内 fetchFn 恒为 null），
  // 于是未绑中继时这条链路会完全绕过 safe-fetch：既不校验目标，
  // 也不受 DNS 私网解析拦截。改为 directFetch 后语义不变（仍是直连），
  // 但恢复了出站校验。
  return fetchFn || currentLoginFetch() || currentUpstreamFetch() || directFetch;
}


export const MUSE_WEB_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * 从 Cookie 串里取 CSRF token。
 *
 * ── 两种 cookie 名（2026-10-28 实测，两个都要认）──────────────
 *   · `hatch_native_auth_csrf = <token>.<signature>`  ← 浏览器已登录态
 *   · `csrf = <token>`                                 ← 服务端首次 GET / 下发
 * 请求头 `X-Hatch-CSRF-Token` 只发**第一段**（点号前）；整串发过去同样 403。
 */
export function csrfTokenFromCookie(cookie) {
  const src = String(cookie || "");
  const pick = (name) => {
    const m = src.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
    if (!m) return "";
    let raw = m[1].trim();
    try { raw = decodeURIComponent(raw); } catch { /* 保留原样 */ }
    const dot = raw.indexOf(".");
    return dot > 0 ? raw.slice(0, dot) : raw;
  };
  return pick("hatch_native_auth_csrf") || pick("csrf");
}

/** 浏览器同源头（缺了会被 403 挡在门口；写接口还要 CSRF 头）。 */
function browserHeaders(cookie = "", { withCsrf = false, csrfToken = "" } = {}) {
  const h = {
    "User-Agent": MUSE_WEB_UA,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    Origin: ORIGIN,
    Referer: `${ORIGIN}/`,
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
    "Content-Type": "application/json",
  };
  if (cookie) h.Cookie = cookie;
  if (withCsrf) {
    const csrf = csrfToken || csrfTokenFromCookie(cookie);
    if (csrf) h["X-Hatch-CSRF-Token"] = csrf;
  }
  return h;
}

/**
 * POST 统一走这里。
 *
 * `csrf: true` 时补 `X-Hatch-CSRF-Token`：Meta 的 /api/auth/native/* 是写接口，
 * 缺这个头一律 403 csrfFailed（与 HTTP 状态码无关，是应用层拦截）。
 */
async function post(path, body, cookie = "", { timeoutMs = 30_000, csrf = false, csrfToken = "", fetchFn = null } = {}) {
  const res = await pickFetch(fetchFn)(`${ORIGIN}${path}`, {
    method: "POST",
    headers: browserHeaders(cookie, { withCsrf: csrf, csrfToken }),
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text().catch(() => "");
  return { status: res.status, text, headers: res.headers };
}

async function get(path, cookie, timeoutMs = 30_000, fetchFn = null) {
  const res = await pickFetch(fetchFn)(`${ORIGIN}${path}`, {
    headers: browserHeaders(cookie),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text().catch(() => "");
  return { status: res.status, text, headers: res.headers };
}

const NATIVE_AUTH_FLOW_TTL_MS = 15 * 60 * 1000;
const NATIVE_AUTH_FLOW_LIMIT = 50;
const nativeAuthFlows = new Map();

function responseSetCookies(response) {
  return typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie")].filter(Boolean);
}

function mergeCookieStrings(...parts) {
  const jar = new Map();
  for (const part of parts) {
    for (const item of String(part || "").split(/;\s*/)) {
      const idx = item.indexOf("=");
      if (idx <= 0) continue;
      jar.set(item.slice(0, idx).trim(), item.slice(idx + 1).trim());
    }
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function parseJson(r, step) {
  try { return JSON.parse(r.text); } catch { throw new Error(`MuseWeb ${step} 响应不是 JSON`); }
}

function normalizeEmail(email) {
  const target = String(email || "").trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(target)) throw new Error("邮箱格式不正确");
  return target;
}

function saveNativeAuthFlow(email, flow) {
  const now = Date.now();
  for (const [key, value] of nativeAuthFlows) {
    if (now - value.at >= NATIVE_AUTH_FLOW_TTL_MS) nativeAuthFlows.delete(key);
  }
  const key = email.toLowerCase();
  nativeAuthFlows.delete(key);
  nativeAuthFlows.set(key, { ...flow, at: now });
  while (nativeAuthFlows.size > NATIVE_AUTH_FLOW_LIMIT) {
    nativeAuthFlows.delete(nativeAuthFlows.keys().next().value);
  }
}

function loadNativeAuthFlow(email) {
  const key = email.toLowerCase();
  const flow = nativeAuthFlows.get(key);
  if (!flow) return null;
  if (Date.now() - flow.at >= NATIVE_AUTH_FLOW_TTL_MS) {
    nativeAuthFlows.delete(key);
    return null;
  }
  return flow;
}

/** 官方登录自举：restart 返回 CSRF JSON；flow_state=new 时还要调用 start。 */
export async function restartMuseWebNativeAuth() {
  const r = await post("/api/auth/native/restart", { resume: false });
  if (r.status < 200 || r.status >= 300) {
    const err = new Error(`MuseWeb 初始化登录失败（HTTP ${r.status}）：${(r.text || "").slice(0, 200)}`);
    err.status = r.status;
    throw err;
  }
  const json = parseJson(r, "restart");
  const token = String(json?.csrf_token || "").trim();
  const flowState = String(json?.flow_state || "").trim();
  if (!token) throw new Error("MuseWeb restart 响应缺少 csrf_token");
  if (flowState !== "started" && flowState !== "new") {
    throw new Error(`MuseWeb 暂不支持该登录状态：${flowState || "unknown"}`);
  }
  let cookie = cookieFromSetCookie(responseSetCookies(r));
  if (flowState === "new") {
    const started = await post("/api/auth/native/start", {}, cookie, { csrf: true, csrfToken: token });
    if (started.status < 200 || started.status >= 300) {
      const err = new Error(`MuseWeb start 失败（HTTP ${started.status}）：${(started.text || "").slice(0, 200)}`);
      err.status = started.status;
      throw err;
    }
    cookie = mergeCookieStrings(cookie, cookieFromSetCookie(responseSetCookies(started)));
  }
  return { token, cookie, flowState };
}

/** 把 Set-Cookie 头拼成请求用的 Cookie 串（跳过已过期的）。 */
export function cookieFromSetCookie(setCookieList) {
  const jar = new Map();
  for (const raw of setCookieList || []) {
    const parts = String(raw).split(";");
    const first = parts[0];
    const idx = first.indexOf("=");
    if (idx <= 0) continue;
    const name = first.slice(0, idx).trim();
    const value = first.slice(idx + 1).trim();
    if (!name) continue;
    const maxAge = parts.map((p) => p.trim().match(/^Max-Age=(\d+)$/i)).find(Boolean);
    const expires = parts.map((p) => p.trim().match(/^Expires=(.+)$/i)).find(Boolean);
    const expired = (maxAge && Number(maxAge[1]) <= 0)
      || (expires && Number.isFinite(Date.parse(expires[1])) && Date.parse(expires[1]) <= Date.now());
    if (expired || !value) jar.delete(name);
    else jar.set(name, value);
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

/**
 * ① 请求发送邮箱验证码。
 * @param {string} email
 * @param {string} [region] 默认 CN（前端按需带上）
 */
export async function sendMuseWebOtp(email, { region = "CN" } = {}) {
  const target = normalizeEmail(email);
  const flow = await restartMuseWebNativeAuth();
  const r = await post("/api/auth/native/send-otp", {
    contact_point: target,
    region,
  }, flow.cookie, { csrf: true, csrfToken: flow.token });
  if (r.status < 200 || r.status >= 300) {
    const err = new Error(`发送验证码失败（HTTP ${r.status}）：${(r.text || "").slice(0, 200)}`);
    err.status = r.status;
    throw err;
  }
  flow.cookie = mergeCookieStrings(flow.cookie, cookieFromSetCookie(responseSetCookies(r)));
  saveNativeAuthFlow(target, flow);
  return { ok: true, email: target };
}

/**
 * ② 提交验证码完成登录，返回 Cookie 串。
 *
 * 上游在 confirm-otp 的响应里通过 Set-Cookie 下发会话；Node 的 fetch 拿不到
 * 多值 Set-Cookie 的完整列表（headers.getSetCookie 在 Node 20+ 可用），
 * 这里优先用 getSetCookie()，退化时用 get("set-cookie")。
 *
 * `cookie`：可选。给调用方已有会话用；默认必须使用 sendMuseWebOtp 保存的
 * 同一条 native auth flow，否则验证码与 CSRF/Cookie 不配套。
 */
export async function confirmMuseWebOtp(email, code, { rememberDevice = true, returnTo = "/", cookie: givenCookie = "", csrfToken: givenCsrfToken = "" } = {}) {
  const target = normalizeEmail(email);
  const otp = String(code || "").trim();
  if (!/^\d{4,8}$/.test(otp)) throw new Error("验证码应为 4~8 位数字");
  let flow;
  if (givenCookie) {
    flow = { cookie: givenCookie, token: givenCsrfToken || csrfTokenFromCookie(givenCookie) };
  } else {
    flow = loadNativeAuthFlow(target);
    if (!flow) {
      const err = new Error("MuseWeb 登录会话不存在或已过期，请重新发送验证码");
      err.code = "museweb_flow_missing";
      throw err;
    }
  }
  if (!flow.token) throw new Error("MuseWeb 登录会话缺少 CSRF token，请重新发送验证码");
  const r = await post("/api/auth/native/confirm-otp", {
    otp_code: otp,
    remember_device: Boolean(rememberDevice),
    return_to: returnTo,
  }, flow.cookie, { csrf: true, csrfToken: flow.token });
  if (r.status < 200 || r.status >= 300) {
    const err = new Error(`验证码校验失败（HTTP ${r.status}）：${(r.text || "").slice(0, 200)}`);
    err.status = r.status;
    throw err;
  }
  const setCookies = responseSetCookies(r);
  const cookie = mergeCookieStrings(flow.cookie, cookieFromSetCookie(setCookies));
  if (!cookie || !/hatch_sess=/.test(cookie)) {
    throw new Error("登录成功但没拿到 hatch_sess Cookie，上游可能改了登录流程");
  }
  if (!givenCookie) nativeAuthFlows.delete(target.toLowerCase());
  // 让上游记住这个账号（失败不影响登录，只是下次少一步）
  await post("/api/auth/save-account", {}, cookie, { csrf: true }).catch(() => null);
  return { cookie, email: target, setCookieCount: setCookies.length };
}

/**
 * ③ 用 Cookie 解析出可用 VM（vm_id + 运行状态）。
 */
export async function fetchMuseWebSession(cookie, { fetchFn = null } = {}) {
  const r = await get("/api/session", cookie, 30_000, fetchFn);
  if (r.status === 401 || r.status === 403) {
    const err = new Error("MuseWeb Cookie 已失效，需重新登录");
    err.status = r.status;
    err.code = "credential_invalid";
    throw err;
  }
  if (r.status < 200 || r.status >= 300) {
    throw new Error(`MuseWeb 取会话失败（HTTP ${r.status}）：${(r.text || "").slice(0, 200)}`);
  }
  let json;
  try { json = JSON.parse(r.text); } catch { throw new Error("MuseWeb 会话响应不是 JSON"); }
  return json;
}

/** 从 /api/session 的响应里挑 vm（优先 RUNNING）。 */
export function pickMuseWebVm(session) {
  const direct = String(session?.vm_id || "").trim();
  const list = Array.isArray(session?.vms) ? session.vms : [];
  const norm = (v) => ({
    vmId: String(v?.vm_id || v?.id || "").trim(),
    state: String(v?.vm_state || v?.state || "").toUpperCase(),
    endpointUrl: String(v?.endpoint_url || ""),
  });
  const candidates = [direct ? norm({ vm_id: direct, vm_state: session.vm_state }) : null, ...list.map(norm)].filter((v) => v && v.vmId);
  if (candidates.length === 0) return null;
  return candidates.find((v) => v.state === "RUNNING") || candidates[0];
}

/**
 * ④ 换 Noise 通道凭据：{ token }。
 * `vmAddress` 必须是 `https://<vm_id>.metaaivm.com`，缺了会 400 Missing vmAddress。
 */
export async function fetchMuseWebNoiseToken(cookie, vmId, { fetchFn = null } = {}) {
  const r = await post("/api/hatch/token", {
    vmAddress: `https://${vmId}.metaaivm.com`,
    vmName: vmId,
  }, cookie, { csrf: true, fetchFn });
  if (r.status === 401 || r.status === 403) {
    const err = new Error("MuseWeb 取通道凭据被拒，Cookie 可能已失效");
    err.status = r.status;
    err.code = "credential_invalid";
    throw err;
  }
  if (r.status < 200 || r.status >= 300) {
    throw new Error(`MuseWeb 取通道凭据失败（HTTP ${r.status}）：${(r.text || "").slice(0, 200)}`);
  }
  let json;
  try { json = JSON.parse(r.text); } catch { throw new Error("通道凭据响应不是 JSON"); }
  const token = String(json?.token || "").trim();
  if (!token) throw new Error("通道凭据响应缺少 token");
  return token;
}

/** ⑤ notary token（备用；auth_token 路线下不需要）。 */
export async function fetchMuseWebNotaryToken(cookie, vmId, { fetchFn = null } = {}) {
  const r = await post("/api/hatch/noise-notary-token", { vmName: vmId }, cookie, { timeoutMs: 15_000, csrf: true, fetchFn });
  if (r.status < 200 || r.status >= 300) throw new Error(`取 notary token 失败（HTTP ${r.status}）`);
  const json = JSON.parse(r.text);
  return String(json?.notaryToken || json?.notary_token || "").trim();
}

/**
 * 一把梭：Cookie → vmId → token。登录后 / 续期时调用。
 */
export async function provisionMuseWebCredentials(cookie, { vmId = "", fetchFn = null } = {}) {
  const session = await fetchMuseWebSession(cookie, { fetchFn });
  if (session?.status === "unavailable") {
    const retryable = session?.vm_resolution_issue?.kind === "retryable";
    const err = new Error(retryable
      ? "MuseWeb 工作区暂不可用（上游标记 retryable），Cookie 未被判为失效；稍后重试即可"
      : "MuseWeb 工作区当前不可用，Cookie 未被判为失效；请在官方网页端检查工作区状态");
    err.code = "museweb_session_unavailable";
    err.retryable = retryable;
    throw err;
  }
  const vm = pickMuseWebVm(session);
  const targetVm = String(vmId || vm?.vmId || "").trim();
  if (!targetVm) throw new Error("该账号下没有可用 VM（先在网页端打开 Muse 让它创建一台）");
  const token = await fetchMuseWebNoiseToken(cookie, targetVm, { fetchFn });
  const notaryToken = await fetchMuseWebNotaryToken(cookie, targetVm, { fetchFn }).catch(() => "");
  return { vmId: targetVm, token, notaryToken, vmState: vm?.state || "", session };
}

export { ORIGIN as MUSE_WEB_ORIGIN };

/**
 * ⑥ 额度 / 订阅查询（RSC，不是 REST）。
 *
 * ── 为什么这么怪 ────────────────────────────────────────────
 * 额度数据由 Next.js Server Action 返回：POST `/` + `next-action`，body 是
 * `[{"includeAgreement":true}]`，响应为多行 `序号:payload` 的 RSC 文本。
 * 旧的 `GET /?settings_tab=general&pane=subscriptions` 只返回应用外壳，已没有额度对象。
 *
 * 实测返回（2026-10-28，免费版账号）：
 *   {"success":true,"subscription":{
 *     "tier":{"tierId":"hatch_free","name":"Muse 免费版","isPaid":false},
 *     "usage":{"state":"METERED","percentUsed":0,"resetsAt":<unix秒>,"quotaStatus":"SUFFICIENT"},
 *     "statusSubtitle":"每周限额将在 11月2日重置",
 *     "topupBalance":40000000,"topupTotal":40000000,
 *     "topupRowValueLabel":"已使用 0%（剩余 10 亿个词元）"}}
 */
export async function fetchMuseWebQuota(cookie, { fetchFn = null } = {}) {
  const headers = browserHeaders(cookie);
  // 官方 Server Action 使用普通文本参数体，不是 application/json。
  delete headers["Content-Type"];
  headers.Accept = "text/x-component";
  headers["next-action"] = MUSE_WEB_SUBSCRIPTION_ACTION;
  const res = await pickFetch(fetchFn)(`${ORIGIN}/`, {
    method: "POST",
    headers,
    body: JSON.stringify([{ includeAgreement: true }]),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text().catch(() => "");
  if (res.status === 401 || res.status === 403) {
    const err = new Error("MuseWeb Cookie 已失效，无法查询额度");
    err.status = res.status;
    err.code = "credential_invalid";
    throw err;
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`MuseWeb 额度查询失败（HTTP ${res.status}）`);
  }
  const outcome = extractMuseWebActionOutcome(text);
  if (outcome?.success === false) {
    const recovery = outcome.sessionRecovery || null;
    const checkpoint = recovery?.reason === "checkpoint";
    const err = new Error(checkpoint
      ? "MuseWeb 账号需要完成网页安全检查（web checkpoint）；这不是 Cookie 过期，请在官方网页端完成验证后重试"
      : `MuseWeb 额度查询被上游拒绝：${String(outcome.error || "未知错误")}`);
    err.code = checkpoint ? "museweb_checkpoint_required" : "museweb_quota_rejected";
    err.recovery = recovery;
    throw err;
  }
  const sub = outcome?.subscription || extractSubscriptionFromRsc(text);
  if (!sub) throw new Error("MuseWeb 额度响应里没找到 subscription 字段（上游可能改了 RSC 结构）");
  return normalizeMuseWebSubscription(sub);
}

/** Server Action 的业务 envelope 与 transport 成功分开处理：HTTP 200 也可能是 checkpoint。 */
function extractMuseWebActionOutcome(text) {
  let firstSuccess = null;
  for (const line of String(text || "").split("\n")) {
    const idx = line.indexOf(':{"success"');
    if (idx < 0) continue;
    try {
      const parsed = JSON.parse(line.slice(idx + 1));
      if (parsed?.success === false) return parsed;
      if (parsed?.success === true && !firstSuccess) firstSuccess = parsed;
    } catch {
      // 继续检查其它 RSC 行。
    }
  }
  return firstSuccess;
}

/** 从 RSC 文本里挖出 subscription 对象（每行 `序号:json`）。 */
export function extractSubscriptionFromRsc(text) {
  for (const line of String(text || "").split("\n")) {
    const idx = line.indexOf(':{"success"');
    if (idx < 0) continue;
    const jsonText = line.slice(idx + 1);
    try {
      const parsed = JSON.parse(jsonText);
      if (parsed && parsed.subscription) return parsed.subscription;
    } catch {
      // 这一行被截断就继续找下一行
    }
  }
  // 兜底：整段里抓 subscription 对象
  const m = String(text || "").match(/"subscription"\s*:\s*(\{.*?\})\s*\}\s*$/s);
  if (m) {
    try { return JSON.parse(m[1]); } catch { /* ignore */ }
  }
  return null;
}

/** 归一成网关统一的额度形状：{ total, used, remaining, percent, plan, resetAt, ... }。 */
export function normalizeMuseWebSubscription(sub) {
  const tier = sub?.tier || {};
  const usage = sub?.usage || {};
  const percentRaw = Number(usage.percentUsed);
  const percent = Number.isFinite(percentRaw) ? Math.max(0, Math.min(100, percentRaw)) : null;
  // topupBalance/topupTotal 单位是词元（1e6 级），按总量算剩余百分比
  const topupTotal = Number(sub?.topupTotal) || 0;
  const topupBalance = Number(sub?.topupBalance) || 0;
  const topupPercent = topupTotal > 0 ? Math.round((topupBalance / topupTotal) * 1000) / 10 : null;
  return {
    plan: String(tier.name || tier.tierId || ""),
    planCode: String(tier.tierId || ""),
    isPaid: Boolean(tier.isPaid),
    // 「本周配额」用 percentUsed；Muse 免费版是每周重置
    percentUsed: percent,
    remainingPercent: percent == null ? null : Math.max(0, 100 - percent),
    period: "week",
    resetsAt: Number(usage.resetsAt) ? Number(usage.resetsAt) * 1000 : null,
    resetText: String(sub?.statusSubtitle || ""),
    quotaStatus: String(usage.quotaStatus || ""),
    // 额外额度（词元）
    topupTotal,
    topupBalance,
    topupRemainingPercent: topupPercent,
    topupText: String(sub?.topupRowValueLabel || ""),
    raw: sub,
  };
}
