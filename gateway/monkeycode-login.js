import { createHash, randomUUID } from "node:crypto";
import { cpus } from "node:os";
import { directFetch } from "../net/direct-fetch.js";
import { decryptField, keyringKey } from "../accounts/store.js";

/**
 * MonkeyCode 邮箱密码登录（纯 HTTP）。
 *
 * ── 为什么能不用浏览器 ────────────────────────────────────────
 * 登录页的表单最终只发一个请求：
 *     POST /api/v1/users/password-login
 *     { email, password, captcha_token }
 * 唯一的障碍是 `captcha_token` —— 上游用的是 **@cap.js 的 SHA-256 工作量证明**，
 * 不是「选图片/拖滑块」那种靠人眼识别、必须真浏览器指纹的验证码。它的语义
 * 就是「让客户端花点 CPU」，客户端算法完全公开（就在前端 bundle 里），
 * 在 Node 里照做即可，不需要渲染、不需要 wasm。
 *
 * ── 协议（从前端 bundle 逆向，逐字核对）───────────────────────
 *   1. POST {base}/api/v1/public/captcha/challenge
 *      → { challenge: { c, s, d }, token, expires }
 *      c = 题目数，s = salt 长度（hex 字符数），d = target 长度（hex 字符数）
 *   2. 派生每道题：
 *        salt_i   = fnvXorShift(`${token}${i}`)      截到 s 个 hex
 *        target_i = fnvXorShift(`${token}${i}d`)     截到 d 个 hex
 *   3. 求解：找最小 nonce 使 SHA-256(salt_i + nonce) 的前 ceil(d/2) 个字节
 *      等于 target_i 的前 ceil(d/2) 个字节
 *   4. POST {base}/api/v1/public/captcha/redeem
 *      body { token, solutions: [nonce_1, ..., nonce_c] }
 *      → { success: true, token: <captcha_token>, expires }
 *   5. POST {base}/api/v1/users/password-login
 *      body { email, password, captcha_token }  → Set-Cookie monkeycode_ai_session
 */

/** FNV-1a 32 位 + xorshift32 展开成定长 hex（前端 `i(o,c)` 的逐行复刻）。 */
function fnvXorShift(seed, length) {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    // 前端用的是 p += (p<<1)+(p<<4)+(p<<7)+(p<<8)+(p<<24)，等价于乘 FNV 质数
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  hash >>>= 0;
  const step = () => {
    hash ^= hash << 13;
    hash ^= hash >>> 17;
    hash ^= hash << 5;
    return hash >>> 0;
  };
  let out = "";
  while (out.length < length) out += step().toString(16).padStart(8, "0");
  return out.slice(0, length);
}

/**
 * 解一道题：找最小 nonce，使 sha256(salt + nonce) 的**十六进制前 d 位**等于 target。
 *
 * ── 是「hex 字符前缀」不是「字节前缀」（踩过两次）─────────────
 * 用真实浏览器跑同一道题比对过：target=`91e` 时浏览器交的 nonce 让
 * `sha256(salt+nonce)` = `91e48926…` —— 命中 `91e` 这**三个十六进制字符**，
 * 但按字节读是 `[0x91, 0xe4]`，与 target 的 `[0x91, 0x08]` 并不相等。
 * 所以校验规则就是 `digestHex.startsWith(target)`：
 *   · 按 floor(d/2) 字节比对 → 只有 1 字节强度，上游回 invalid solutions；
 *   · 按 ceil(d/2) 字节比对 → 连正确解都会被判错。
 * 期望尝试次数是 16^d（d=3 时约 4096 次），50 道题几秒内可算完。
 */
function solveOne(salt, target, { maxNonce = 5_000_000 } = {}) {
  for (let nonce = 0; nonce < maxNonce; nonce += 1) {
    const digest = createHash("sha256").update(`${salt}${nonce}`).digest("hex");
    if (digest.startsWith(target)) return nonce;
  }
  throw new Error("工作量证明求解失败（尝试次数耗尽）");
}

/** 并发求解一组题，保持输出顺序与输入一致（redeem 按下标对答案）。 */
async function solveAll(problems, concurrency) {
  const solutions = new Array(problems.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, problems.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= problems.length) return;
      const [salt, target] = problems[index];
      // 让出事件循环，避免长时间同步哈希把整个服务卡住
      await new Promise((resolve) => setImmediate(resolve));
      solutions[index] = solveOne(salt, target);
    }
  });
  await Promise.all(workers);
  return solutions;
}

/** 完整走一遍 challenge → solve → redeem，拿到 captcha_token。 */
async function solveCaptcha(base) {
  const challengeRes = await directFetch(`${base}/api/v1/public/captcha/challenge`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(20_000),
  });
  if (!challengeRes.ok) throw new Error(`验证码挑战获取失败（HTTP ${challengeRes.status}）`);
  const payload = await challengeRes.json().catch(() => null);
  if (!payload || typeof payload !== "object") throw new Error("验证码挑战响应不是合法 JSON");
  const spec = payload?.challenge;
  const token = payload?.token;
  if (!spec || !token) throw new Error("验证码挑战响应缺少 challenge/token");

  // 上游偶尔直接给数组形式的题目；两种形态都认
  const problems = Array.isArray(spec)
    ? spec
    : Array.from({ length: Number(spec.c) || 0 }, (_unused, index) => {
        const n = index + 1;
        return [fnvXorShift(`${token}${n}`, Number(spec.s) || 32), fnvXorShift(`${token}${n}d`, Number(spec.d) || 3)];
      });
  if (problems.length === 0) throw new Error("验证码挑战里没有题目");

  // 上游默认出 50 道题，每题期望 ~65536 次 SHA-256（2 字节门槛）。
  // 串行跑在服务器上是几秒级的额外登录延迟；前端用的是多 worker 并行，
  // 这里按 CPU 核数并发，把墙钟时间压到秒级以内。
  const concurrency = Math.max(2, Math.min(8, cpus().length || 4));
  const solutions = await solveAll(problems, concurrency);

  const redeemRes = await directFetch(`${base}/api/v1/public/captcha/redeem`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ token, solutions }),
    signal: AbortSignal.timeout(20_000),
  });
  const redeemed = await redeemRes.json().catch(() => null);
  if (!redeemRes.ok || !redeemed?.success || !redeemed?.token) {
    throw new Error(redeemed?.message || `验证码兑换失败（HTTP ${redeemRes.status}）`);
  }
  return String(redeemed.token);
}

/**
 * 邮箱密码登录。
 * @returns {{cookie: string, email: string}}
 */
export async function monkeycodePasswordLogin(base, email, password) {
  const account = String(email || "").trim();
  const secret = String(password || "");
  if (!account || !secret) throw new Error("邮箱与密码必填");

  const captchaToken = await solveCaptcha(base);

  const res = await directFetch(`${base}/api/v1/users/password-login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: base,
      Referer: `${base}/login`,
    },
    body: JSON.stringify({ email: account, password: secret, captcha_token: captchaToken }),
    signal: AbortSignal.timeout(30_000),
  });

  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const detail = body?.message || text.slice(0, 120) || `HTTP ${res.status}`;
    // 403 = 验证码没过（PoW 算错/过期）；401/403 的「登录失败」= 账号或密码错。
    // 上游的账号密码错误文案就是一句「登录失败」，不含 invalid 之类的词，
    // 所以除了状态码，还要把「验证码通过后的登录失败」也归到凭据错误。
    const hint = res.status === 403 ? "（验证码校验未通过）" : "";
    const err = new Error(`MonkeyCode 登录失败${hint}：${detail}`);
    err.code = res.status === 403 ? "captcha_failed" : "invalid_credentials";
    throw err;
  }
  const code = Number(body?.code);
  if (Number.isFinite(code) && code !== 0) {
    const err = new Error(`MonkeyCode 登录失败：${body?.message || `业务码 ${code}`}`);
    err.code = "invalid_credentials";
    throw err;
  }

  // 登录态是 Set-Cookie 里的 monkeycode_ai_session
  const cookies = res.headers.getSetCookie?.() || [];
  let session = "";
  for (const raw of cookies) {
    const pair = String(raw).split(";")[0];
    const at = pair.indexOf("=");
    if (at <= 0) continue;
    if (pair.slice(0, at).trim() === "monkeycode_ai_session") {
      session = pair.slice(at + 1).trim();
    }
  }
  if (!session) throw new Error("登录成功但上游没有下发 monkeycode_ai_session，请确认账号状态");
  return { cookie: session, email: account };
}

export { solveCaptcha };

/**
 * MonkeyCode 自动续签：用保存的邮箱 + 密码**重新登录**，换一份新 session。
 *
 * ── 为什么只能重登，不能 refresh（2026-11 实测）─────────────────
 * 带有效 session 探测了 8 个候选续期端点：
 *   /api/v1/users/refresh           → 404
 *   /api/v1/users/refresh-token     → 404
 *   /api/v1/users/token/refresh     → 404
 *   /api/v1/users/renew             → 404
 *   /api/v1/users/session(+refresh) → 404
 *   /api/v1/users/reissue           → 404
 *   /api/v1/users/x-not-exist       → 404   ← 对照组，表现一致
 * 同时 /users/status|wallet|subscription 都是 200，证明 session 有效、
 * 探测方法没问题。普通请求也不带 Set-Cookie，即不会滑动续期。
 * 结论：上游**没有 refresh 接口**，session 是 30 天硬限制。
 *
 * 唯一能拿到新 session 的方式就是重新登录 —— 和 Loomy 同一套模式，
 * 所以这里复用 monkeycodePasswordLogin（它自带 PoW 验证码求解）。
 *
 * 注意：`has_password: false` 的账号（微信扫码/短信登录）拿不到密码，
 * 无从重登 —— 这类账号只能重新授权。与 Loomy 的限制一致。
 *
 * @param {object} account 账号对象（需 meta.email + meta.encPassword）
 * @param {string} base    站点根（国内 monkeycode-ai.com / 国际 monkeycode-ai.net）
 * @returns {Promise<{accessToken:string, refreshToken:null, expiresIn:number}|null>}
 */
export async function renewMonkeycodeSession(account, base) {
  const email = account?.meta?.email || account?.meta?.loginid;
  const enc = account?.meta?.encPassword;
  if (!email || !enc) return null;

  let password;
  try {
    password = decryptField(keyringKey(), enc);
  } catch {
    return null;
  }
  if (!password) return null;

  const site = String(base || "https://monkeycode-ai.com").replace(/\/+$/, "");
  const { cookie } = await monkeycodePasswordLogin(site, email, password);
  if (!cookie) return null;
  return {
    accessToken: cookie,
    refreshToken: null,
    // 与上游 session cookie 的 TTL 对齐（30 天硬限制）
    expiresIn: 30 * 24 * 3600,
  };
}

async function postLoginJson(base, path, body) {
  const res = await directFetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Origin: base, Referer: `${base}/login` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
  if (!res.ok || (Number.isFinite(Number(payload?.code)) && Number(payload.code) !== 0)) {
    throw new Error(payload?.message || text.slice(0, 160) || `HTTP ${res.status}`);
  }
  return { res, payload };
}

function sessionFromHeaders(headers) {
  const cookies = headers.getSetCookie?.() || [];
  for (const name of ["monkeycode_ai_session", "baizhi_session"]) {
    for (const raw of cookies) {
      const pair = String(raw).split(";")[0];
      const at = pair.indexOf("=");
      if (at > 0 && pair.slice(0, at).trim() === name) return { cookie: pair.slice(at + 1).trim(), cookieName: name };
    }
  }
  throw new Error("登录成功但上游没有下发会话 Cookie");
}

/** 国内版短信：先独立解 PoW，再发送登录验证码。 */
export async function monkeycodePhoneSendCode(base, phone) {
  const account = String(phone || "").trim();
  if (!/^1\d{10}$/.test(account)) throw new Error("请输入 11 位手机号");
  const captchaToken = await solveCaptcha(base);
  await postLoginJson(base, "/api/v1/user/phone_code", { phone: account, kind: "login", captcha_token: captchaToken });
  return { phone: account };
}

/** 国内版手机号 + 短信验证码登录。 */
export async function monkeycodePhoneLogin(base, phone, code) {
  const account = String(phone || "").trim();
  const smsCode = String(code || "").trim();
  if (!account || !smsCode) throw new Error("手机号与短信验证码必填");
  const captchaToken = await solveCaptcha(base);
  const { res } = await postLoginJson(base, "/api/v1/user/login/phone", { phone: account, code: smsCode, captcha_token: captchaToken });
  return { ...sessionFromHeaders(res.headers), phone: account };
}

/** 百智会话经 users/login → oauth/authorize → callback 桥接成 MonkeyCode 会话。 */
export async function bridgeMonkeycodeSession(accountBase, mcBase, baizhiCookie) {
  const accountHost = new URL(accountBase).host;
  let current = `${mcBase}/api/v1/users/login?redirect=&inviter_id=`;
  for (let hop = 0; hop < 12; hop += 1) {
    let url = new URL(current);
    if (url.host === accountHost && url.pathname === "/oauth/authorize") {
      const clientId = url.searchParams.get("client_id") || "";
      const redirectUri = url.searchParams.get("redirect_uri") || url.searchParams.get("redirect_url") || "";
      const scope = url.searchParams.get("scope") || "";
      const state = url.searchParams.get("state") || "";
      if (!clientId || !redirectUri || !scope || !state) throw new Error("云端登录桥接授权参数不完整");
      const api = new URL(`${accountBase}/api/v1/oauth/authorize`);
      api.searchParams.set("client_id", clientId);
      api.searchParams.set("redirect_uri", redirectUri);
      api.searchParams.set("scope", scope);
      api.searchParams.set("state", state);
      api.searchParams.set("response_type", url.searchParams.get("response_type") || "code");
      current = api.toString();
      url = new URL(current);
    }
    const onAccount = url.host === accountHost;
    const res = await directFetch(url, {
      headers: onAccount ? { Cookie: `baizhi_session=${baizhiCookie}` } : {},
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status >= 300 && res.status < 400) {
      try {
        // 登录 callback 本身就是 302；会话已在首响应下发，无需再跳到前端页。
        return sessionFromHeaders(res.headers);
      } catch {
        // 中间授权跳转尚未发会话，继续跟随 location。
      }
      const location = res.headers.get("location");
      if (!location) throw new Error("云端登录桥接重定向缺少目标地址");
      current = new URL(location, url).toString();
      continue;
    }
    if (res.status === 401 && onAccount) throw new Error("百智云会话已失效，请重新登录");
    if (!res.ok) throw new Error(`云端登录桥接失败（HTTP ${res.status}，${current}）`);
    return sessionFromHeaders(res.headers);
  }
  throw new Error("云端登录桥接重定向次数过多");
}

const wechatFlows = new Map();
const WECHAT_FLOW_TTL_MS = 10 * 60_000;

/** 国内版微信扫码：授权页 → uuid → 二维码 data URL。 */
export async function startMonkeycodeWechatLogin(base) {
  const redirect = encodeURIComponent(`${base}/`);
  const res = await directFetch(`${base}/api/v1/user/oauth/login?platform=wechat&redirect_url=${redirect}`, {
    headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20_000),
  });
  const payload = await res.json().catch(() => null);
  const authUrlValue = payload?.url || payload?.data?.url;
  if (!res.ok || !authUrlValue) throw new Error(payload?.message || `获取微信授权地址失败（HTTP ${res.status}）`);
  const authUrl = new URL(authUrlValue);
  const state = authUrl.searchParams.get("state") || "";
  const callbackUrl = authUrl.searchParams.get("redirect_uri") || "";
  if (!state || !callbackUrl) throw new Error("微信授权地址缺少 state/redirect_uri");
  const page = await directFetch(authUrl, { signal: AbortSignal.timeout(20_000) });
  const html = await page.text();
  const uuid = html.match(/\/connect\/qrcode\/([A-Za-z0-9_-]+)/)?.[1];
  if (!uuid) throw new Error("微信授权页里没找到二维码");
  const qrUrl = new URL(`/connect/qrcode/${uuid}`, authUrl);
  const image = await directFetch(qrUrl, { signal: AbortSignal.timeout(20_000) });
  const bytes = Buffer.from(await image.arrayBuffer());
  const flowId = randomUUID();
  const now = Date.now();
  for (const [id, flow] of wechatFlows) {
    if (now - flow.createdAt > WECHAT_FLOW_TTL_MS) wechatFlows.delete(id);
  }
  wechatFlows.set(flowId, {
    uuid, state, callbackUrl,
    lpBase: String(process.env.MC_DESKTOP_WECHAT_LP_BASE || "").trim().replace(/\/+$/, "") || `https://lp.${authUrl.hostname}`,
    createdAt: now,
  });
  return { flowId, qrDataUrl: `data:image/jpeg;base64,${bytes.toString("base64")}` };
}

/** 微信长轮询；405 时带 code/state 走回调并返回会话。 */
export async function pollMonkeycodeWechatLogin(flowId) {
  const flow = wechatFlows.get(flowId);
  if (!flow) return { status: "expired" };
  if (Date.now() - flow.createdAt > WECHAT_FLOW_TTL_MS) {
    wechatFlows.delete(flowId);
    return { status: "expired" };
  }
  const url = `${flow.lpBase}/connect/l/qrconnect?uuid=${encodeURIComponent(flow.uuid)}&_=${Date.now()}`;
  const res = await directFetch(url, { signal: AbortSignal.timeout(35_000) });
  const text = await res.text();
  const errcode = Number(text.match(/wx_errcode=(\d+)/)?.[1]);
  if (errcode === 408) return { status: "waiting" };
  if (errcode === 404) return { status: "scanned" };
  if (errcode === 403) { wechatFlows.delete(flowId); return { status: "canceled" }; }
  if (errcode === 402 || errcode === 500) { wechatFlows.delete(flowId); return { status: "expired" }; }
  if (errcode !== 405) throw new Error(`未知扫码状态 wx_errcode=${errcode}`);
  const code = text.match(/wx_code='([^']*)'/)?.[1] || "";
  if (!code) throw new Error("扫码确认成功但未返回授权码");
  const callback = new URL(flow.callbackUrl);
  callback.searchParams.set("code", code);
  callback.searchParams.set("state", flow.state);
  const completed = await directFetch(callback, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
  if (completed.status >= 400) throw new Error(`微信登录回调被拒（HTTP ${completed.status}）`);
  const session = sessionFromHeaders(completed.headers);
  wechatFlows.delete(flowId);
  return { status: "ok", ...session };
}

/** 站点基址：国内 / 国际两套，与 providers.js 的 host 保持一致。 */
export function monkeycodeBase(providerId) {
  const intl = providerId === "monkeycode-intl";
  const override = String(process.env[intl ? "MONKEYCODE_INTL_BASE_URL" : "MONKEYCODE_BASE_URL"] || "").trim().replace(/\/+$/, "");
  return override || (intl ? "https://monkeycode-ai.net" : "https://monkeycode-ai.com");
}

/** 百智云账号域：短信与微信登录走这里，不是 MonkeyCode 云端域。 */
export function monkeycodeAccountBase() {
  return String(process.env.MC_DESKTOP_BAIZHI_URL || "").trim().replace(/\/+$/, "") || "https://baizhi.cloud";
}
