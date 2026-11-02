import { createHash, randomBytes } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { baiduCookieHeaderForUrl } from "./baidu-cookie.js";
import { makeMoonshadV3 } from "./baidu-sig.js";
import { startBaiduSession, getBaiduSessionSnapshot, forgetBaiduSession } from "./baidu-login.js";

/** Baidu passport QR login for DuMate and KukuAI. */
const PASSPORT = "https://passport.baidu.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const QR_TTL_MS = 3.5 * 60_000;
const FLOW_TTL_MS = 5 * 60_000;
const flows = new Map();

function baseHeaders(config, cookie = "") {
  const headers = {
    "User-Agent": config.userAgent || UA,
    Accept: "application/json, text/plain, */*",
    Referer: config.referer,
    "Accept-Language": "zh-CN,zh;q=0.9",
  };
  if (cookie) headers.Cookie = cookie;
  return headers;
}

function cookieMap(setCookieList, previous = new Map()) {
  const map = new Map(previous);
  for (const raw of setCookieList || []) {
    const pair = String(raw).split(";")[0];
    const at = pair.indexOf("=");
    if (at <= 0) continue;
    map.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
  return map;
}

function cookieHeaderOf(map, rawUrl = "") {
  const raw = [...map.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  return rawUrl ? baiduCookieHeaderForUrl(raw, rawUrl) : raw;
}

function parsePassportBody(text) {
  const body = String(text || "").trim();
  if (!body) return null;
  const start = body.indexOf("(");
  const end = body.lastIndexOf(")");
  const json = body.startsWith("{") ? body : start >= 0 && end > start ? body.slice(start + 1, end) : body;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function passportError(body) {
  const value = Number(body?.errInfo?.no ?? body?.errno ?? body?.data?.errno);
  if (!Number.isFinite(value) || value === 0 || value === 1) return null;
  const message = body?.errInfo?.msg || body?.errmsg || body?.msg || body?.message || "未知错误";
  return new Error(`百度扫码换票失败（err_no=${value}：${message}）`);
}

function sweep() {
  const now = Date.now();
  for (const [id, flow] of flows) {
    if (now - flow.createdAt > FLOW_TTL_MS) flows.delete(id);
  }
}

/** Start a provider-specific QR flow and return its image URL and expiry. */
export async function startBaiduQrLogin(provider, proof = {}) {
  sweep();
  const { sessionId } = await startBaiduSession(
    provider,
    String(proof.fuid || ""),
    String(proof.screen || ""),
    String(proof.userAgent || ""),
    String(proof.sdkSession || ""),
  );
  const passportSession = getBaiduSessionSnapshot(sessionId);
  forgetBaiduSession(sessionId);
  const config = passportSession.config;
  const gidFormatted = passportSession.gid;
  const traceSeconds = Math.floor(Date.now() / 1000);
  const callback = `tangram_guid_${Date.now()}`;
  const query = new URLSearchParams({
    lp: "pc",
    qrloginfrom: "pc",
    gid: gidFormatted,
    callback,
    apiver: "v3",
    tt: String(Date.now()),
    tpl: config.tpl,
    logPage: `traceId:pc_loginv5_${traceSeconds},logPage:loginv5`,
    _: String(Date.now()),
  });
  const qrUrl = `${PASSPORT}/v2/api/getqrcode?${query}`;
  const res = await directFetch(qrUrl, {
    headers: baseHeaders(config, cookieHeaderOf(passportSession.jar, qrUrl)),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  const body = parsePassportBody(text);
  const sign = String(body?.sign || "").trim();
  const imgurl = String(body?.imgurl || "").trim();
  if (!res.ok || Number(body?.errno) !== 0 || !sign || !imgurl) {
    throw new Error(`百度通行证二维码获取失败（errno=${body?.errno ?? `HTTP ${res.status}`}）`);
  }
  const flowId = `bq-${randomBytes(8).toString("hex")}`;
  flows.set(flowId, {
    id: flowId,
    provider: config.provider,
    config,
    gid: gidFormatted,
    sign,
    imgUrl: /^https?:\/\//i.test(imgurl) ? imgurl : imgurl.startsWith("/") ? new URL(imgurl, PASSPORT).toString() : `https://${imgurl}`,
    callback,
    fuid: passportSession.fuid,
    screen: passportSession.screen,
    createdAt: Date.now(),
    cookies: cookieMap(res.headers.getSetCookie?.() || [], passportSession.jar),
    status: "pending",
    message: "请用百度 App 扫码",
  });
  return {
    flowId,
    qrUrl: `/api/accounts/baidu/qr?flowId=${encodeURIComponent(flowId)}`,
    expiresIn: Math.round(QR_TTL_MS / 1000),
  };
}

export async function baiduQrImage(flowId) {
  const flow = flows.get(flowId);
  if (!flow) throw Object.assign(new Error("扫码会话不存在或已过期"), { code: "not_found" });
  const res = await directFetch(flow.imgUrl, {
    headers: baseHeaders(flow.config, cookieHeaderOf(flow.cookies)),
    signal: AbortSignal.timeout(15_000),
  });
  flow.cookies = cookieMap(res.headers.getSetCookie?.() || [], flow.cookies);
  if (!res.ok) throw new Error(`二维码图片获取失败（HTTP ${res.status}）`);
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length < 200) throw new Error("二维码图片为空");
  return buffer;
}

/** Poll unicast, then exchange the confirmed token using the current loginv5 shape. */
export async function pollBaiduQrLogin(flowId, expectedProvider = null) {
  const flow = flows.get(flowId);
  if (!flow) throw new Error("扫码会话不存在或已过期");
  if (expectedProvider && flow.provider !== expectedProvider) {
    throw new Error("扫码会话与目标渠道不一致，请重新生成二维码");
  }
  if (flow.status === "ready") {
    const account = flow.account;
    flows.delete(flowId);
    return { status: "ready", account };
  }
  if (Date.now() - flow.createdAt > QR_TTL_MS) {
    flows.delete(flowId);
    throw new Error("二维码已过期，请重新获取");
  }

  const query = new URLSearchParams({
    channel_id: flow.sign,
    gid: flow.gid,
    tpl: flow.config.tpl,
    _sdkFrom: "1",
    callback: flow.callback,
    apiver: "v3",
    tt: String(Date.now()),
    _: String(Date.now()),
  });
  let res;
  try {
    res = await directFetch(`${PASSPORT}/channel/unicast?${query}`, {
      headers: baseHeaders(flow.config, cookieHeaderOf(flow.cookies)),
      signal: AbortSignal.timeout(40_000),
    });
  } catch (err) {
    if (/abort|timeout/i.test(String(err?.message || err))) {
      return { status: "pending", message: flow.message };
    }
    throw err;
  }
  flow.cookies = cookieMap(res.headers.getSetCookie?.() || [], flow.cookies);
  const body = parsePassportBody(await res.text());
  const errno = Number(body?.errno);
  const rawChannel = body?.channel_v ?? body?.channel ?? "";
  const channelRaw = typeof rawChannel === "string" ? rawChannel.trim() : rawChannel;
  if (errno === 1 || (!channelRaw && (errno === 0 || Number.isNaN(errno)))) {
    return { status: "pending", message: flow.message };
  }
  // loginv5_tangram retries every non-final unicast state, including a transient
  // "登录已经过期" reply. Only status=2 is a terminal QR expiry.
  if (!channelRaw || errno !== 0) {
    return { status: "pending", message: flow.message };
  }

  let parsed;
  try {
    parsed = typeof channelRaw === "string" ? JSON.parse(channelRaw) : channelRaw;
  } catch {
    throw new Error("扫码响应格式异常，请重新获取二维码");
  }
  const channelStatus = Number(parsed?.status);
  if (channelStatus === 2) {
    flows.delete(flowId);
    throw new Error("二维码已过期，请重新获取");
  }
  if (channelStatus === 1) {
    flow.message = "已扫码，等待手机上确认";
    return { status: "pending", message: flow.message };
  }
  if (channelStatus !== 0) return { status: "pending", message: flow.message };

  const token = String(parsed?.v || "").trim();
  let landing = String(parsed?.u || "").trim();
  if (landing) {
    try {
      landing = decodeURIComponent(landing);
    } catch {
      // The official client also keeps an undecodable value as-is.
    }
  }
  if (!token) throw new Error("扫码确认响应缺少一次性登录令牌，请重新获取二维码");

  flow.message = "已确认，正在建立渠道登录会话…";
  const account = await exchangeBaiduToken(flow, token, landing);
  flow.status = "ready";
  flow.account = account;
  return { status: "ready", account };
}

async function exchangeBaiduToken(flow, token, landing = "") {
  const config = flow.config;
  const u = landing || config.u;
  // loginv5_tangram: v is a timestamp; the one-time QR token is named bduss.
  const query = new URLSearchParams({
    v: String(Date.now()),
    bduss: token,
    // loginv5_tangram applies encodeURIComponent here and once more in its
    // JSONP serializer; URLSearchParams supplies that second encoding.
    u: encodeURIComponent(u),
    loginVersion: "v5",
    qrcode: "1",
    tpl: config.tpl,
    maskId: "",
    fileId: "",
    apiver: "v3",
    tt: String(Date.now()),
    lang: "",
    traceid: "",
  });
  const signed = makeMoonshadV3(Object.fromEntries(query.entries()), flow.screen || "19201080");
  for (const [key, value] of Object.entries(signed)) query.set(key, String(value));
  if (/^[0-9a-f]{32}$/i.test(flow.fuid || "")) {
    query.set("rinfo", JSON.stringify({ fuid: createHash("md5").update(flow.fuid).digest("hex") }));
  }
  query.set("callback", `bd__cbs__${randomBytes(4).toString("hex")}`);
  const visit = async (url, cookies, referer = config.referer) => {
    const exchangeRequest = url.includes("/v3/login/main/qrbdusslogin");
    const headers = {
      ...baseHeaders(config, cookieHeaderOf(cookies, url)),
      Referer: referer,
    };
    if (!exchangeRequest) {
      Object.assign(headers, {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/jxl,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
        "Upgrade-Insecure-Requests": "1",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": new URL(url).hostname.endsWith("bce.baidu.com") ? "same-origin" : "same-site",
      });
    }
    const res = await directFetch(url, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    const nextCookies = cookieMap(res.headers.getSetCookie?.() || [], cookies);
    const text = await res.text();
    const body = parsePassportBody(text);
    const error = passportError(body);
    if (error) throw error;
    if (res.status >= 400) throw new Error(`扫码登录落地失败（HTTP ${res.status}）`);
    return {
      cookies: nextCookies,
      location: res.headers.get("location") || "",
      body,
    };
  };

  let result = await visit(`${PASSPORT}/v3/login/main/qrbdusslogin?${query}`, flow.cookies);
  let cookies = result.cookies;
  const passportCookies = new Map(cookies);
  // loginv5_tangram follows args.data.u. For DuMate this is the BCE postlogin
  // URL; channel_v.u can instead point straight at the application and skip CAS.
  let next = result.location || result.body?.data?.u || u;
  if (config.provider === "dumate") {
    const redirect = new URL(next, PASSPORT).searchParams.get("redirect") || "https://console.bce.baidu.com";
    cookies.set("bce-login-type", "PASSPORT");
    cookies.set("bce-login-type-detail", "QRCODE_PASSPORT");
    cookies.set("bce-fe-load-type", "self");
    cookies.set("x-bce-login-redirect-url", encodeURIComponent(redirect));
    cookies.set("x-bce-login-redirect-url-console", encodeURIComponent(redirect));
  }
  const visited = new Set();
  let landingReferer = config.warmupUrl;
  for (let hop = 0; hop < 6 && next && !visited.has(next); hop += 1) {
    visited.add(next);
    const url = new URL(next, PASSPORT).toString();
    result = await visit(url, cookies, landingReferer);
    landingReferer = config.referer;
    cookies = result.cookies;
    next = result.location ? new URL(result.location, url).toString() : "";
  }
  if (next) throw new Error("扫码登录落地页重定向次数过多");

  if (config.provider === "kuku") {
    // A host-only BDUSS deletion on kuku.baidu.com must not erase the parent
    // baidu.com credential returned by qrbdusslogin.
    for (const name of ["BDUSS", "BDUSS_BFESS", "PTOKEN", "PTOKEN_BFESS"]) {
      if (!cookies.get(name) && passportCookies.get(name)) cookies.set(name, passportCookies.get(name));
    }
  }
  flow.cookies = cookies;
  if (!cookies.get("BDUSS")) {
    throw new Error("登录未完成：换票后未拿到 BDUSS，请重新扫码并确认登录");
  }
  return { cookie: cookieHeaderOf(cookies) };
}

export function forgetBaiduFlow(flowId) {
  flows.delete(flowId);
}
