import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { directFetch } from "../net/direct-fetch.js";
import { makeMoonshadV3, md5Moonshad } from "./baidu-sig.js";
import { baiduProviderConfig } from "./baidu-provider.js";
import { baiduSdkCookieHeader } from "./baidu-browser-proxy.js";
import { baiduCookieHeaderForUrl } from "./baidu-cookie.js";
import { logWarn } from "./logbuf.js";

/**
 * 百度通行证登录（纯 HTTP）—— DuMate / KukuAI 共用。
 *
 * ── 支持的登录方式 ──────────────────────────────────────────
 *   · 扫码（见 baidu-qr.js，走 qrbdusslogin 换票）
 *   · 短信验证码（本文件）
 *
 * ── 当前 loginv5_tangram 协议要点 ─────────────────────────────
 *   · getapi 首次可能返回英文错误串，须重试到拿到 32hex token。参数按页面
 *     当前形状带 loginversion/logintype（小写）、lang/traceid/time 与 moonshadV3。
 *   · senddpass 的 `moonshad` = md5(手机号+"Moonshadow") 做单次字母替换
 *     （baidu-sig.js md5Moonshad），**不是**旧的 AES sig；
 *     另需合并一组 moonshadV3 字段 {time,alg,sig,elapsed,shaOne}（同文件）。
 *     实测：两者齐 → errno=0；只有 moonshad → errno=18（要图码，回 vcodestr）。
 *   · 图形验证码：genimage 的 token 必须用 senddpass 回的 vcodestr
 *     （随机 token 已 400 死绝）。重发时带 verifycode + vcodestr + vcodesign。
 *   · 响应是 JSONP 包裹 `({...})`：JSON.parse 必须先解壳。
 *
 * ── 图形验证码不破解，透传给用户 ────────────────────────────
 * 服务端不做 OCR，把图片字节交给前端显示，用户填完再回传 —— 与官网页面
 * 上的操作完全一致，只是搬到了网关面板里。
 */

const PASSPORT = "https://passport.baidu.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
/** 会话有效期：发码→图码→重发→收短信→填码全流程可能超过 5 分钟，放宽到 15 分钟。 */
const SESSION_TTL_MS = 15 * 60_000;

const sessions = new Map();

// 会话持久化：发码→图码→收短信→选账号是几分钟的交互流程，网关中途重启
// （部署/运维）会把内存会话清空，用户走到一半直接"会话过期"。落盘 + 启动
// 恢复，重启不再打断进行中的登录。
const SESSIONS_FILE = process.env.BAIDU_LOGIN_SESSIONS_FILE
  ? path.resolve(process.env.BAIDU_LOGIN_SESSIONS_FILE)
  : path.resolve(".cache/baidu-login-sessions.json");

function persistSessions() {
  try {
    mkdirSync(path.dirname(SESSIONS_FILE), { recursive: true });
    const arr = [...sessions.values()].map((s) => ({ ...s, jar: [...s.jar.entries()] }));
    writeFileSync(SESSIONS_FILE, JSON.stringify(arr));
  } catch {
    // 持久化失败只影响"重启续跑"，登录主流程不因它中断
  }
}

function loadSessions() {
  try {
    const arr = JSON.parse(readFileSync(SESSIONS_FILE, "utf8"));
    for (const s of Array.isArray(arr) ? arr : []) {
      if (s?.id) sessions.set(s.id, { ...s, jar: new Map(s.jar || []) });
    }
  } catch {
    // 首次/文件损坏：空表启动
  }
}
loadSessions();

function sweep() {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.createdAt > SESSION_TTL_MS) sessions.delete(id);
  }
}

/** 生成与页面同形态的 gid（8-4-4-4-12 十六进制大写 UUID）。 */
function newGid() {
  return randomUUID().toUpperCase();
}

function cookieHeaderOf(jar, rawUrl = "") {
  const raw = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  return rawUrl ? baiduCookieHeaderForUrl(raw, rawUrl) : raw;
}

function mergeCookieHeader(jar, header) {
  for (const pair of String(header || "").split(";")) {
    const at = pair.indexOf("=");
    if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
}

function absorb(jar, res) {
  for (const raw of res.headers.getSetCookie?.() || []) {
    const pair = String(raw).split(";")[0];
    const at = pair.indexOf("=");
    if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
}

/**
 * 通行证接口的响应是 JSONP 包裹：无 callback 时形如 `({...})`，有 callback 时
 * `bd__cbs.xxx({...})`。getapi 则是裸 JSON。这里统一解壳再 parse。
 */
export function parsePassportJson(text) {
  let body = String(text || "").trim();
  if (!body) return null;
  // `({...})` 或 `callback({...})`
  const wrapped = body.match(/^[({]/) ? body : body.slice(body.indexOf("("));
  if (wrapped.startsWith("(") && wrapped.endsWith(")")) {
    body = wrapped.slice(1, -1);
  }
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

async function request(url, { jar, config, method = "GET", form = null, accept = "application/json, text/plain, */*" } = {}) {
  const headers = {
    "User-Agent": config?.userAgent || UA,
    Accept: accept,
    Referer: config?.referer || "https://login.bce.baidu.com/",
    Origin: config?.referer ? config.referer.replace(/\/$/, "") : "https://login.bce.baidu.com",
    "Accept-Language": "zh-CN,zh;q=0.9",
    ...(jar && jar.size ? { Cookie: cookieHeaderOf(jar, url) } : {}),
  };
  if (form) headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
  const res = await directFetch(url, {
    method,
    headers,
    ...(form ? { body: new URLSearchParams(form).toString() } : {}),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  if (jar) absorb(jar, res);
  const contentType = String(res.headers.get("content-type") || "");
  // 图片响应不能当文本读
  if (contentType.includes("image/")) {
    const buffer = Buffer.from(await res.arrayBuffer());
    return { status: res.status, buffer, contentType, text: "", json: null, location: res.headers.get("location") || "" };
  }
  const text = await res.text();
  return { status: res.status, text, json: parsePassportJson(text), buffer: null, contentType, location: res.headers.get("location") || "" };
}

/** bdstoken 是否为真 token（32 位 hex；错误串是英文句子）。 */
function realToken(value) {
  return /^[0-9a-f]{32}$/.test(String(value || ""));
}

function baiduRinfo(fuid) {
  const raw = String(fuid || "").trim();
  if (!raw) return "";
  if (!/^[0-9a-f]{32}$/i.test(raw)) throw new Error("百度指纹 fuid 格式不正确，请刷新页面后重试");
  return JSON.stringify({ fuid: createHash("md5").update(raw).digest("hex") });
}

/**
 * 建立一次登录会话：拿 gid / bdstoken。
 * getapi 有「首调必坏」特性（token 恒为英文错误串），循环重试直到拿到真 token。
 */
export async function startBaiduSession(provider, fuid = "", screen = "", userAgent = "", sdkSession = "") {
  sweep();
  const config = { ...baiduProviderConfig(provider), userAgent: userAgent || UA };
  const jar = new Map();
  mergeCookieHeader(jar, baiduSdkCookieHeader(sdkSession));
  const gid = newGid();

  // 预热：拿初始 cookie（否则后续接口可能判无会话）
  await request(config.warmupUrl, {
    jar,
    config,
    accept: "text/html",
  });

  // getapi —— 取 bdstoken（当前页面使用小写 loginversion/logintype，并附带
  // lang/traceid/time 与 moonshadV3；响应 loginrecord 可能含单引号键，正则兜底）
  let bdstoken = "";
  for (let attempt = 0; attempt < 4 && !bdstoken; attempt += 1) {
    const query = new URLSearchParams({
      token: "",
      tpl: config.tpl,
      subpro: "",
      apiver: "v3",
      tt: String(Date.now()),
      class: "login",
      gid,
      loginversion: "v5",
      logintype: "basicLogin",
      lang: "",
      traceid: "",
      time: String(Math.floor(Date.now() / 1000)),
    });
    const rinfo = baiduRinfo(fuid);
    if (rinfo) query.set("rinfo", rinfo);
    const signed = makeMoonshadV3(Object.fromEntries(query.entries()), screen || "19201080");
    for (const [key, value] of Object.entries(signed)) query.set(key, String(value));
    const apiRes = await request(`${PASSPORT}/v2/api/?getapi&${query.toString()}`, { jar, config });
    const token =
      String(apiRes.json?.data?.token || "") ||
      String(apiRes.text.match(/"token"\s*:\s*"([^"]*)"/)?.[1] || "");
    if (realToken(token)) {
      bdstoken = token;
    } else if (attempt === 3) {
      throw new Error(`百度 getapi 未返回 token：${apiRes.text.slice(0, 120)}`);
    }
  }

  const sessionId = `bd-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const session = {
    id: sessionId,
    provider: config.provider,
    config,
    fuid: String(fuid || "").trim(),
    screen: String(screen || ""),
    sdkSession: String(sdkSession || ""),
    gid,
    bdstoken,
    jar,
    createdAt: Date.now(),
    verifyCode: "", // 用户填的图形验证码
    verifyCodeToken: "", // senddpass 回的 vcodestr
    verifyCodeSign: "", // senddpass 回的 vcodesign
  };
  sessions.set(sessionId, session);
  persistSessions();
  return { sessionId };
}

export function getBaiduSessionSnapshot(sessionId) {
  const session = requireSession(sessionId);
  return {
    config: session.config,
    jar: new Map(session.jar),
    gid: session.gid,
    fuid: session.fuid,
    screen: session.screen,
  };
}

function requireSession(sessionId, expectedProvider = null) {
  const session = sessions.get(sessionId);
  if (!session) throw Object.assign(new Error("登录会话不存在或已过期，请重新发起"), { code: "no_session" });
  if (!session.provider || !session.config) {
    sessions.delete(sessionId);
    persistSessions();
    throw Object.assign(new Error("登录协议已更新，请重新发起登录"), { code: "no_session" });
  }
  if (expectedProvider && session.provider !== expectedProvider) {
    throw Object.assign(new Error("登录会话与目标渠道不一致，请重新发起"), { code: "provider_mismatch" });
  }
  if (Date.now() - session.createdAt > SESSION_TTL_MS) {
    sessions.delete(sessionId);
    persistSessions();
    throw Object.assign(new Error("登录会话已过期，请重新发起"), { code: "no_session" });
  }
  // 滑动续期：发码→图码→选账号每成功一步都重置计时，活跃流程不会被
  // 固定 TTL 掐断（发码+图码+收短信+选账号全走完经常超过 15 分钟）；
  // 只在最后一次操作后 15 分钟无动作才判过期。
  session.createdAt = Date.now();
  return session;
}

/**
 * 取一张图形验证码。genimage 的 token 必须是 senddpass 响应里的 vcodestr
 * （存于 session.verifyCodeToken）；随机 token 已被上游 400 拒绝。
 */
export async function baiduCaptchaImage(sessionId) {
  const session = requireSession(sessionId);
  const token = String(session.verifyCodeToken || "");
  if (!token) {
    throw new Error("还没有可用的图形验证码，请先点击发送验证码");
  }
  const res = await request(`${PASSPORT}/cgi-bin/genimage?${token}`, {
    jar: session.jar,
    config: session.config,
    accept: "image/*",
  });
  if (!res.buffer || res.buffer.length < 200) {
    throw new Error(`图形验证码获取失败（HTTP ${res.status}）`);
  }
  return { buffer: res.buffer, token };
}

/** 记录用户填的图形验证码（后续发码带上）。 */
export function setBaiduVerifyCode(sessionId, code) {
  const session = requireSession(sessionId);
  session.verifyCode = String(code || "").trim();
  return true;
}

/** senddpass 的公共参数基座（页面 _sendVcode / 确认图码重发同款）。 */
function senddpassParams(session, phone, proof = {}) {
  const params = {
    gid: session.gid,
    username: phone,
    countrycode: "",
    bdstoken: session.bdstoken,
    tpl: session.config.tpl,
    loginVersion: "v5",
    flag_code: 0,
    client: "",
    mkey: "",
    moonshad: md5Moonshad(phone),
    supportdv: "1",
    dv: String(proof.dv || ""),
    apiver: "v3",
    tt: String(Date.now()),
    lang: "",
    traceid: "",
  };
  if (proof.ds && proof.tk) {
    params.ds = String(proof.ds);
    params.tk = String(proof.tk);
  }
  if (proof.s && proof.k) {
    params.s = String(proof.s);
    params.k = String(proof.k);
  }
  return params;
}

/**
 * 发送短信验证码。
 * @returns {Promise<{needVerifyCode:boolean, message:string}>}
 */
export async function baiduSendSmsCode(sessionId, phone, proofInput = {}) {
  const session = requireSession(sessionId);
  const value = String(phone || "").trim();
  if (!/^1[3-9]\d{9}$/.test(value)) throw new Error("手机号格式不正确（11 位，1 开头）");
  const proof = typeof proofInput === "string" ? { fuid: proofInput } : proofInput || {};
  if (proof.fuid) session.fuid = String(proof.fuid).trim();
  if (proof.screen) session.screen = String(proof.screen).trim();
  if (proof.userAgent) session.config.userAgent = String(proof.userAgent).trim();
  if (proof.sdkSession) {
    session.sdkSession = String(proof.sdkSession).trim();
    mergeCookieHeader(session.jar, baiduSdkCookieHeader(session.sdkSession));
  }

  const params = senddpassParams(session, value, proof);
  if (session.verifyCode) {
    // 带图形码重发（页面确认弹窗的重发参数：vcodesign + vcodestr + verifycode）
    params.vcodestr = session.verifyCodeToken || "";
    params.vcodesign = session.verifyCodeSign || "";
    params.verifycode = session.verifyCode;
  }
  const rinfo = baiduRinfo(session.fuid);
  if (rinfo) params.rinfo = rinfo;
  const extras = makeMoonshadV3(params, session.screen || "19201080");
  const query = new URLSearchParams({ ...params, ...extras });

  const res = await request(`${PASSPORT}/v2/api/senddpass?${query.toString()}`, { jar: session.jar, config: session.config });

  const errno = Number(res.json?.errno);
  if (errno === 0) {
    // 成功后清掉已用的图形码，下一轮从头来
    session.verifyCode = "";
    persistSessions();
    return { needVerifyCode: false, message: "验证码已发送" };
  }
  // errno=18 请填写验证码：响应带 vcodestr/vcodesign，展示 genimage 图片
  if (errno === 18 && res.json?.vcodestr) {
    session.verifyCodeToken = String(res.json.vcodestr);
    session.verifyCodeSign = String(res.json.vcodesign || "");
    session.verifyCode = "";
    persistSessions();
    return { needVerifyCode: true, message: "需要填写图形验证码" };
  }
  if (Boolean(res.json?.vcodestr) || Boolean(res.json?.isslide) || errno === 400149 || errno === 257) {
    if (res.json?.vcodestr) {
      session.verifyCodeToken = String(res.json.vcodestr);
      session.verifyCodeSign = String(res.json.vcodesign || "");
      persistSessions();
    }
    return { needVerifyCode: true, message: "需要填写图形验证码" };
  }
  const message = String(res.json?.msg || res.text.slice(0, 120) || `HTTP ${res.status}`);
  const err = new Error(`短信发送失败：${message}（errno=${Number.isFinite(errno) ? errno : "?"}）`);
  if (/频繁|限流|limit/i.test(message) || errno === 17) err.code = "rate_limited";
  throw err;
}

async function completeBaiduLanding(session) {
  let url = session.config.u;
  const visited = new Set();
  for (let hop = 0; hop < 6 && url && !visited.has(url); hop += 1) {
    visited.add(url);
    const res = await request(url, {
      jar: session.jar,
      config: session.config,
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    });
    if (res.status >= 400) {
      throw new Error(`登录落地页建立渠道会话失败（HTTP ${res.status}）`);
    }
    url = res.location ? new URL(res.location, url).toString() : "";
  }
  if (url) throw new Error("登录落地页重定向次数过多");
}

/**
 * 提交短信验证码完成登录，返回百度通行证 Cookie。
 *
 * 页面形状（loginv5 smsForm hiddenFields + 装配器 r() 逐字）：
 *   · `password` 字段 = 短信验证码（loginv5 模板 name="password"），
 *     `isdpass=1` 告诉服务器这是通行证短信登录（缺了它服务器按密码校验 → 泛化失败）；
 *   · `gid` 必须回传 —— 发码时验证码绑定在 gid 会话上；
 *   · **所有键名小写** —— 装配器对每个键做 s.toLowerCase()，驼峰键（loginVersion/
 *     staticPage/smsVcodestr…）服务器不认，直接打回 error.html；
 *   · `staticpage=https://login.bce.baidu.com/v3Jump.html` + charset/apiver/tt 由
 *     装配器统一附加；
 *   · 响应是 **200 的 JS 跳转页**：`err_no=<code>` 编码在页面脚本里（err_no=3 验证码
 *     错误；成功 err_no=0 且 Set-Cookie 带 BDUSS）。个别路径也可能是 302。
 * @returns {Promise<{cookie:string}>}
 */
export async function baiduLoginWithSms(sessionId, phone, smsCode, expectedProvider = null) {
  const session = requireSession(sessionId, expectedProvider);
  const value = String(phone || "").trim();
  const code = String(smsCode || "").trim();
  if (!value || !code) throw new Error("手机号与短信验证码必填");

  const form = {
    // smsForm 可见字段
    username: value,
    password: code,
    // smsForm hiddenFields（页面逐字，键名全小写 = 装配器 toLowerCase 后的产物）
    u: session.config.u,
    staticpage: session.config.staticPage,
    tpl: session.config.tpl,
    idc: "",
    isdpass: "1",
    gid: session.gid,
    switchuname: "",
    smscodestring: "",
    smsvcodesign: session.verifyCodeSign || "",
    smsvcodestr: session.verifyCodeToken || "",
    subpro: "",
    is_voice_sms: "0",
    voice_sms_flag: "0",
    mkey: "",
    // _postSmsData 追加 + 装配器统一附加
    countrycode: "",
    token: session.bdstoken,
    loginversion: "v5",
    dv: "",
    charset: "utf-8",
    apiver: "v3",
    tt: String(Date.now()),
    lang: "",
    traceid: "",
  };
  const rinfo = baiduRinfo(session.fuid);
  if (rinfo) form.rinfo = rinfo;
  const extras = makeMoonshadV3(form, session.screen || "19201080");
  Object.assign(form, extras);

  const headers = {
    "User-Agent": session.config.userAgent || UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    Referer: session.config.referer,
    Origin: session.config.referer.replace(/\/$/, ""),
    "Accept-Language": "zh-CN,zh;q=0.9",
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    Cookie: cookieHeaderOf(session.jar),
  };
  const res = await directFetch(`${PASSPORT}/v2/api/?login`, {
    method: "POST",
    headers,
    body: new URLSearchParams(form).toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  absorb(session.jar, res);

  // 结果读取：优先 200 JS 跳转页里的 err_no；个别路径是 302 → 跟链读 Location 查询串
  let body = await res.text();
  let errNo = body.match(/err_no=(-?\d+)/)?.[1] ?? "";
  let location = res.headers.get("location") || "";
  for (let hop = 0; hop < 4 && !errNo && location; hop += 1) {
    const url = new URL(location, PASSPORT);
    errNo = url.searchParams.get("errno") ?? url.searchParams.get("err_no") ?? "";
    const next = await directFetch(url.toString(), {
      headers: {
        "User-Agent": session.config.userAgent || UA,
        Accept: "text/html",
        Referer: session.config.referer,
        Origin: session.config.referer.replace(/\/$/, ""),
        "Accept-Language": "zh-CN,zh;q=0.9",
        Cookie: cookieHeaderOf(session.jar),
      },
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    body = await next.text();
    absorb(session.jar, next);
    location = next.headers.get("location") || "";
  }

  const cookie = cookieHeaderOf(session.jar);
  if (!session.jar.get("BDUSS")) {
    const no = Number(errNo);
    const reason =
      no === 3 || no === 4 ? "验证码错误或已过期" :
      no === 257 ? "需要图形验证码" :
      errNo !== "" ? `上游错误码 err_no=${errNo}` : "上游未返回结果（请求形状可能过期）";
    // err_no=400704/400706：手机号关联了多个百度账号（second_card），需选择登录哪个。
    // 跳转页查询串带 secauthsid/secbdstoken，后续 secondcardlist/handle 都要用——保留会话。
    if (no === 400704 || no === 400706) {
      session.secauthsid = String(extractBodyField(body, "secauthsid") || "");
      session.secbdstoken = String(extractBodyField(body, "secbdstoken") || "");
      if (session.secauthsid || session.secbdstoken) {
        persistSessions();
        return { needAccountSelect: true, message: "该手机号关联了多个百度账号，请选择要登录的账号" };
      }
    }
    logWarn("login", `百度短信登录未拿到 BDUSS（${reason}，cookie 数 ${session.jar.size}）`);
    const err = new Error(`登录未完成：${reason}`);
    if (no === 3 || no === 4) err.code = "need_verify_code";
    throw err;
  }
  await completeBaiduLanding(session);
  sessions.delete(sessionId);
  persistSessions();
  return { cookie: cookieHeaderOf(session.jar) };
}

/** 从 ?login 的 JS 跳转页 body 里抠查询串字段值（err_no=…&secauthsid=…&…）。 */
function extractBodyField(body, field) {
  const m = String(body || "").match(new RegExp(`${field}=([^&"']+)`));
  return m ? m[1] : "";
}

/**
 * 400704 二选一（second_card）：列出手机号关联的百度账号。
 * GET /v3/security/main/secondcardlist（页面为 jsonp，即 GET）→ errno=110000 + data.users[]。
 * @returns {{users:Array<{seckey:number|string, displayname:string, portrait:string, recentLogin:number}>}}
 */
export async function baiduSecondCardList(sessionId, expectedProvider = null) {
  const session = requireSession(sessionId, expectedProvider);
  if (!session.secauthsid && !session.secbdstoken) {
    throw new Error("没有待选择的关联账号（请先完成短信验证）");
  }
  const params = {
    u: session.config.u,
    tpl: session.config.tpl,
    staticpage: session.config.staticPage,
    secauthsid: session.secauthsid,
    secbdstoken: session.secbdstoken,
    apiver: "v3",
    tt: String(Date.now()),
  };
  const res = await request(`${PASSPORT}/v3/security/main/secondcardlist?${new URLSearchParams(params).toString()}`, {
    jar: session.jar,
    config: session.config,
  });
  const json = res.json || parsePassportJson(res.text) || {};
  const no = Number(json?.errInfo?.no ?? json?.errno);
  if (no !== 110000 && no !== 0) {
    throw new Error(`关联账号列表获取失败（err_no=${json?.errInfo?.no ?? json?.errno ?? "?"}）`);
  }
  const users = Array.isArray(json?.data?.users) ? json.data.users : [];
  return {
    users: users.map((u) => ({
      seckey: u.seckey,
      displayname: String(u.displayname || ""),
      portrait: String(u.portrait || ""),
      recentLogin: Number(u.recentLogin) || 0,
    })),
  };
}

/**
 * 400704 二选一：登录用户选中的关联账号。
 * GET /v3/security/main/secondcardhandle?seckey=N&sectype=verify
 *   → errno=110000 + data.postUrl → GET postUrl（jsonp）种选中账号的 BDUSS。
 * @returns {{cookie:string}}
 */
export async function baiduSecondCardChoose(sessionId, seckey, expectedProvider = null) {
  const session = requireSession(sessionId, expectedProvider);
  if (!session.secauthsid && !session.secbdstoken) {
    throw new Error("没有待选择的关联账号（请先完成短信验证）");
  }
  const params = {
    u: session.config.u,
    tpl: session.config.tpl,
    staticpage: session.config.staticPage,
    secauthsid: session.secauthsid,
    secbdstoken: session.secbdstoken,
    seckey: String(seckey),
    sectype: "verify",
    apiver: "v3",
    tt: String(Date.now()),
  };
  const res = await request(`${PASSPORT}/v3/security/main/secondcardhandle?${new URLSearchParams(params).toString()}`, {
    jar: session.jar,
    config: session.config,
  });
  const json = res.json || parsePassportJson(res.text) || {};
  const no = Number(json?.errInfo?.no ?? json?.errno);
  const postUrl = String(json?.data?.postUrl || "");
  if (no === 61002) {
    throw new Error("该账号需要二次验证（上游风控），暂时无法在面板完成，请换扫码或稍后再试");
  }
  // 400412 = 选中的关联小号**未完成验证**（官方 secondCardList 里对应 unverifyTip：
  // 提示"该账号可能非您所有，继续登录无法撤销"，要求先设密码激活）。面板做不了
  // 这一步——让用户换列表里其他账号，或用扫码登录该小号。
  if (no === 400412) {
    const err = new Error("选中的账号是未验证的关联小号（官方要求先设密码激活），请改选列表里其他账号，或用扫码登录它");
    err.code = "account_unverified";
    throw err;
  }
  if (no !== 110000 && no !== 0) {
    throw new Error(`关联账号登录失败（err_no=${json?.errInfo?.no ?? json?.errno ?? "?"}）`);
  }
  if (postUrl) {
    // postUrl 响应会 Set-Cookie 种选中账号的登录态；带 jar 跟一跳收 Cookie
    const sep = postUrl.includes("?") ? "&" : "?";
    await request(`${postUrl}${sep}client=&clientfrom=`, { jar: session.jar, config: session.config, accept: "text/html" });
  }
  const cookie = cookieHeaderOf(session.jar);
  if (!session.jar.get("BDUSS")) {
    throw new Error("登录未完成：选择账号后未拿到 BDUSS，请重试");
  }
  await completeBaiduLanding(session);
  sessions.delete(sessionId);
  persistSessions();
  return { cookie: cookieHeaderOf(session.jar) };
}

/** 清掉会话（账号已入池或用户取消）。 */
export function forgetBaiduSession(sessionId) {
  sessions.delete(sessionId);
  persistSessions();
}
