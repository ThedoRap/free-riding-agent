import { createServer } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { extractTaskPoints } from "../util/reward.js";
import { logWarn, logError } from "./logbuf.js";

/**
 * TeleAgent（天翼 AI）网关。
 * - 上游：https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions
 * - 鉴权：上游网关密钥（部署环境提供，用户无需配置）+ 账号 JWT（X-Token）
 * - 网页登录：UPMS authorize → 本机回调 code → cowork/auth 换 JWT
 */

const BASE = "https://agent.teleai.com.cn";
/** teleai 开放平台的 upms 基址（登录换票接口都挂在这里）。 */
const UPMS_BASE = "https://www.teleai.com.cn/teleai-api";
/** 跟随登录跳转时用的浏览器 UA（上游对非浏览器 UA 会返回不同分支）。 */
const UA_BROWSER =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CHAT_PATH = "/superCowork/sapi/api/v1/chat/completions";
const PORTAL = "/superCowork/sapi";
const UPMS_AUTHORIZE = "https://www.teleai.com.cn/teleai-api/upms/public/auth/authorize";
const CLIENT_ID = "Z2veLLEHhZfq3hb5hWIwqJuPajIuasYi";
const APP_VERSION = "2.7.0";
const ROUTE_TARGET = "ops-gateway";

const pending = new Map();
let callbackServer = null;
let callbackPort = 0;
let callbackStarting = null;

/**
 * 上游网关密钥。
 *
 * 它与 `CLIENT_ID` 同性质：用来标识「请求来自官方客户端」的公共标识，不是用户
 * 账号凭据，用户不该去申请它。上游实测 把它作为内置默认值，
 * 用户无需配置。
 *
 * 本仓按安全规范**不把字面量写进源码**：改由部署环境提供
 * （systemd `Environment=` / `EnvironmentFile=`），运行时只从环境变量读。
 * 部署脚本已把它写进服务环境，因此用户同样无需手工配置。
 * 上游更换密钥时也只改部署配置，不必改代码。
 */
function upstreamKey() {
  const key = String(process.env.TELEAGENT_UPSTREAM_KEY || process.env.TELEAGENT_TOKEN || "")
    .trim()
    .replace(/^Bearer\s+/i, "");
  if (!key) {
    throw new Error(
      "TeleAgent 上游网关密钥未配置。该值由部署环境提供（systemd 服务环境变量 TELEAGENT_UPSTREAM_KEY），无需用户手工填写；请确认服务已用最新的部署配置重启。"
    );
  }
  return key;
}

function authHeaders(token, meta = {}) {
  const nonce = randomUUID();
  const messageId = `msg_${randomBytes(16).toString("hex")}`;
  const sessionId = `ses_${randomBytes(16).toString("hex")}`;
  return {
    Authorization: `Bearer ${upstreamKey()}`,
    "X-Route-Target": ROUTE_TARGET,
    "Content-Type": "application/json",
    "User-Agent": "Mozilla/5.0",
    "X-App-Version": APP_VERSION,
    "X-SuperAgent-Device-Id": String(meta.deviceId || ""),
    "X-SuperAgent-Install-Id": String(meta.installId || ""),
    "X-SuperAgent-Nonce": nonce,
    "X-SuperAgent-Timestamp": String(Math.floor(Date.now() / 1000)),
    "X-Token": token,
    "x-message-id": messageId,
    "x-session-id": sessionId,
    Accept: "text/event-stream",
    "Accept-Encoding": "identity",
  };
}

export async function callTeleagentChat({ token, meta, bodyBuffer, modelId }) {
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  body.model = modelId;
  body.stream = true;
  return directFetch(`${BASE}${CHAT_PATH}`, {
    method: "POST",
    headers: authHeaders(token, meta),
    body: JSON.stringify(body),
  });
}

async function portalGet(token, meta, path) {
  const headers = authHeaders(token, meta);
  headers.Accept = "application/json";
  const res = await directFetch(`${BASE}${PORTAL}${path}`, {
    headers,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  const type = res.headers.get("content-type") || "";
  if (!type.includes("json") || text.trim().startsWith("<")) {
    throw new Error("TeleAgent token 无效或已过期（上游返回登录页）");
  }
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("TeleAgent 返回非 JSON");
  }
  if (!res.ok) throw new Error(json?.message || `HTTP ${res.status}`);
  return json;
}

export async function teleagentCheckin(token, meta = {}) {
  try {
    const status = await portalGet(token, meta, "/user/portal/companyStore/v2/checkDayTask");
    const data = status?.data || {};
    const task = data.daily_task || data;
    if (task?.claimed_today === true) {
      return { status: "already", message: "今日已签到" };
    }
    const claim = await portalGet(
      token,
      meta,
      "/user/portal/companyStore/checkTask?type=daily_login"
    );
    const code = String(claim?.code ?? "0");
    if (code === "0" || code === "200") {
      const points = extractTaskPoints(claim);
      return {
        status: "checked-in",
        message: points != null ? `签到成功 +${points} 积分` : "签到成功",
        ...(points != null ? { points } : {}),
      };
    }
    return { status: "failed", message: claim?.message || `portal code ${code}` };
  } catch (err) {
    return { status: "failed", message: err.message || "TeleAgent 签到失败" };
  }
}

/**
 * 回调路径（上游约束）。
 *
 * ── 为什么不能再用 127.0.0.1:随机端口（2026-10-27 用户实测）────
 * 旧实现让浏览器跳到 `http://127.0.0.1:<随机端口>/teleagent/callback`，
 * 上游直接回 **redirectUri 不正确** —— 它的白名单只认网关自己的对外地址，
 * 不认回环口。
 *
 * 上游实测 用的是：
 *   redirect_uri = <网关公网地址> + "/auth/callback"
 * 公网地址优先取配置 TELEAGENT_PUBLIC_URL，否则按 X-Forwarded-* / Host 推导。
 *
 * ── 为什么回调路径改成 /auth/callback（2026-11-01 用户实测）────
 * 授权页带 client_id 时，短信登录/微信扫码完成后，上游按 redirect_uri **整串精确匹配**
 * 白名单：`/teleagent/callback` 不在名单里 → 授权码回不来，表现为「登录页卡死、
 * 短信登录不上」。上游实测 全程用 `/auth/callback`（它的 CallbackPath 常量），
 * 是被验证过的白名单值；本网关的回调处理器两个路径都收，改发起方不影响兼容。
 */
export const TELEAGENT_CALLBACK_PATH = "/teleagent/callback";
/** 授权 URL 用的 redirect 路径：对齐上游白名单（/auth/callback）。 */
export const TELEAGENT_AUTHORIZE_REDIRECT_PATH = "/auth/callback";

/** 从请求推导网关对外基址（与 上游 publicBase 同口径）。 */
export function publicBaseFromRequest(req, configured = "") {
  const conf = String(configured || process.env.TELEAGENT_PUBLIC_URL || "").trim();
  if (conf) return conf.replace(/\/+$/, "");
  const headers = req?.headers || {};
  const forwardedProto = String(headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const proto = forwardedProto || (req?.socket?.encrypted ? "https" : "http");
  const forwardedHost = String(headers["x-forwarded-host"] || "").split(",")[0].trim();
  const host = forwardedHost || String(headers.host || "").trim();
  if (!host) return "";
  return `${proto}://${host}`;
}

function handleCallback(req, res) {
  let url;
  try {
    url = new URL(req.url, `http://127.0.0.1:${callbackPort || 80}`);
  } catch {
    res.writeHead(400);
    res.end("bad request");
    return;
  }
  // 接受两个路径：我们拼的 /teleagent/callback，以及上游的 /auth/callback
  // （用户若把上游重定向整条贴回来，路径可能已是后者）
  if (url.pathname !== TELEAGENT_CALLBACK_PATH && url.pathname !== "/auth/callback") {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  const state = url.searchParams.get("state") || "";
  const code = url.searchParams.get("code") || "";
  const entry = pending.get(state);
  if (!entry) {
    res.writeHead(400);
    res.end("unknown state");
    return;
  }
  if (code) entry.code = code;
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>TeleAgent 授权成功</title>
<body style="font-family:system-ui,sans-serif;background:#0b1020;color:#e8ecff;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<div style="text-align:center"><h2>授权已收到</h2><p style="color:#9aa6c8">可以关闭此页面，网关会自动完成登录并保存账号。</p></div></body></html>`);
}

/**
 * 上游把回调打到网关主端口（公网地址）时，由 http-server 转进来。
 * 与临时回环口共用同一套 state/code 记账逻辑。
 */
export function teleagentCallbackHandler(req, res) {
  handleCallback(req, res);
}

async function ensureCallbackServer() {
  if (callbackPort) return callbackPort;
  if (callbackStarting) return callbackStarting;
  callbackStarting = new Promise((resolve, reject) => {
    const server = createServer(handleCallback);
    server.on("error", (err) => {
      callbackStarting = null;
      reject(err);
    });
    server.listen(0, "127.0.0.1", () => {
      callbackServer = server;
      callbackPort = server.address().port;
      // 回环口只服务于登录期间的一次性回调，不该把进程钉住：
      // 主 HTTP 服务才是本进程的存活依据，测试进程也要能正常退出。
      // （小浣熊的 ensureCallbackServer 早有这一行，TeleAgent 漏了 —— 表现为
      //  单测跑完后 node 进程一直不退出，直到外部 timeout 杀掉。）
      server.unref?.();
      resolve(callbackPort);
    });
  });
  return callbackStarting;
}

/**
 * 发起登录。
 *
 * @param {object} [opts]
 * @param {object} [opts.req] 触发发起的 HTTP 请求（用于推导网关对外地址）；
 *   省略时回落到本机回环口（仅本机部署可用，上游大概率仍报 redirectUri 不正确）。
 */
export async function startTeleagentLogin({ req = null } = {}) {
  // 没有上游网关密钥时登录成功也无法对话，提前给出明确错误。
  upstreamKey();
  const state = randomBytes(16).toString("hex");
  pending.set(state, { state, code: null, createdAt: Date.now() });

  const publicBase = publicBaseFromRequest(req);
  let redirect;
  if (publicBase) {
    // 白名单精确匹配：必须用上游实测 验证过的 /auth/callback（见上方说明）
    redirect = `${publicBase}${TELEAGENT_AUTHORIZE_REDIRECT_PATH}`;
  } else {
    // 拿不到对外地址（没有 Host 头，多见于脚本直调）：退回本机端口
    const port = await ensureCallbackServer();
    redirect = `http://127.0.0.1:${port}${TELEAGENT_CALLBACK_PATH}`;
  }
  const q = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: redirect,
    state,
    response_type: "code",
  });
  return {
    flowId: state,
    authUrl: `${UPMS_AUTHORIZE}?${q.toString()}`,
    autoCallback: true,
  };
}

/**
 * 用授权码换 JWT（轮询与粘贴两条路共用）。
 *
 * 失败时**不删 flow**：上游换码失败的原因常常是「码过期/已用」，
 * 让用户重新发起后旧 flow 自然会被 stateTTL 清掉；提前删会让
 * 「再粘一次新链接」报「会话不存在」，把可恢复错误变成死路。
 */
async function exchangeTeleagentCode(flowId, code) {
  const res = await directFetch(
    `${BASE}${PORTAL}/cowork/auth?code=${encodeURIComponent(code)}`,
    { headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20000) }
  );
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    throw new Error(body?.message || body?.error || `HTTP ${res.status}`);
  }
  const data = body?.data && typeof body.data === "object" ? body.data : body || {};
  const token =
    data.token ||
    data.access_token ||
    data.accessToken ||
    data.jwt ||
    data.id_token ||
    (text.match(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/) || [])[0];
  if (!token) throw new Error("TeleAgent 授权响应里没有 JWT");
  pending.delete(flowId);
  // 优先用上游返回的设备标识；没有时用 env 或按 token 稳定派生，
  // 避免每次登录都换一个设备指纹。
  const digest = createHash("sha256").update(String(token)).digest("hex");
  const deviceId =
    data.deviceId || data.device_id || process.env.TELEAGENT_DEVICE_ID || digest.slice(0, 32);
  const installId =
    data.installId || data.install_id || process.env.TELEAGENT_INSTALL_ID || digest.slice(32, 64);
  return {
    status: "ready",
    account: {
      provider: "teleagent",
      accessToken: String(token),
      refreshToken: null,
      expiresIn: 30 * 24 * 3600,
      label: "TeleAgent",
      meta: {
        deviceId: String(deviceId),
        installId: String(installId),
        loginVia: "web",
      },
    },
  };
}

export async function pollTeleagentLogin(flowId) {
  const entry = pending.get(flowId);
  if (!entry) throw new Error("登录会话不存在或已过期");
  if (Date.now() - entry.createdAt > 15 * 60_000) {
    pending.delete(flowId);
    throw new Error("登录窗口已过期，请重新发起");
  }
  if (!entry.code) return { status: "pending", message: "等待浏览器完成授权…" };
  return exchangeTeleagentCode(flowId, entry.code);
}

/**
 * 用「粘贴回来的回调链接」完成登录。
 *
 * 上游把浏览器重定向到 redirect_uri 后，地址栏里就是
 *   …/teleagent/callback?code=…&state=…
 * 用户把它整条贴回来即可 —— 省掉「网关必须能从公网被访问」这个前提，
 * 与 CodeArts / OfficeAce 同一套兜底。
 */
export async function completeTeleagentLoginWithCallbackUrl(flowId, callbackUrl) {
  const entry = pending.get(flowId);
  if (!entry) throw Object.assign(new Error("登录会话不存在或已过期，请重新发起登录"), { code: "no_flow" });
  if (Date.now() - entry.createdAt > 15 * 60_000) {
    pending.delete(flowId);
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
  const code = String(url.searchParams.get("code") || url.searchParams.get("authorization_code") || "").trim();
  const state = String(url.searchParams.get("state") || "").trim();

  if (!code) {
    const errText = String(url.searchParams.get("error") || "").trim();
    if (errText) {
      const desc = String(url.searchParams.get("error_description") || "").trim();
      throw new Error(`上游拒绝授权：${errText}${desc ? `（${desc}）` : ""}`);
    }
    if (/\/login|\/authui\//.test(url.pathname)) {
      throw new Error(
        "这条是登录页链接，不是授权结果。请先完成登录并同意授权，浏览器跳到回调地址后再复制地址栏链接"
      );
    }
    throw new Error(
      "链接里没有 code。请复制授权完成后地址栏里的整条链接（形如 …/teleagent/callback?code=…&state=…）"
    );
  }
  if (state && state !== flowId) {
    throw new Error("state 与本次登录不匹配（可能粘贴了上一次的链接），请重新发起登录后再复制");
  }
  return exchangeTeleagentCode(flowId, code);
}

/**
 * 天翼短信登录成功后的下一步：给出「授权入口 + 回调粘贴」。
 *
 * ── 为什么拿不到 JWT（逆向结论，别再试了）────────────────────
 * 天翼短信登录（loginSubmit.do）拿到的 toUrl 形如
 *   https://www.teleai.com.cn/transfer?...&paras=…&sign=…
 * 它建立的是 **teleai 网页登录态**，不是 TeleAgent 的凭证。
 *
 * TeleAgent 的 JWT 只能由 cowork/auth 换：
 *   GET /superCowork/sapi/cowork/auth?code=<OAuth 授权码>
 *   → { token / accessToken / jwt }
 * 而这个 code 必须由 UPMS 的 OAuth authorize 签发：
 *   cowork/auth(302) → aicloud-api/…/authorize(301→302)
 *   → /master-auth?…&loginFlowId=uc1.xxx → 用户登录 → 回调 ?code=
 *
 * 两条链的凭证不通用：把 paras/sign 换成 openLoginCallbackV2 只能拿到
 * 网页登录态（aesKey/aesIv），拿它去喂 cowork/auth 会得到
 * 「UserInfo JWT 解析失败」——这正是之前踩的坑。
 *
 * 所以这里明确返回「让用户走授权页、再把回调链接贴回来」，
 * 不再伪造一条走不通的自动链路。
 */
export function teleagentAuthorizeUrl({ state = "" } = {}) {
  // cowork/auth 不带 code 时 302 到 UPMS authorize，是最短的授权入口
  const u = new URL(BASE + PORTAL + "/cowork/auth");
  if (state) u.searchParams.set("state", state);
  return u.toString();
}

/**
 * 解析用户粘贴回来的回调链接，取出 OAuth 授权码。
 *
 * 接受两种形态：
 *   · https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?code=…
 *   · 任意带 code / authorization_code / ticket 的链接
 */
export function teleagentCodeFromCallback(callbackUrl) {
  const text = String(callbackUrl || "").trim();
  if (!text) throw new Error("请粘贴授权完成后地址栏里的整条链接");
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error("无法解析这条链接，请复制完整地址");
  }
  const errText = String(url.searchParams.get("error") || "").trim();
  if (errText) {
    const desc = String(url.searchParams.get("error_description") || "").trim();
    throw new Error("上游拒绝授权：" + errText + (desc ? "（" + desc + "）" : ""));
  }
  const code = pickCode(url);
  if (!code) {
    if (/\/master-auth|\/transfer|\/user-account/.test(url.pathname)) {
      throw new Error("这条是登录页链接，不是授权结果。请先完成登录并同意授权，页面跳到 cowork/auth?code=… 后再复制");
    }
    throw new Error("链接里没有 code。请复制授权完成后地址栏里的整条链接（形如 …/cowork/auth?code=…）");
  }
  return code;
}

/**
 * 用授权码换 JWT（B 方案的唯一入池路径）。
 */
export async function completeTeleagentLoginWithCode(code, { mode = "sms", phone = "" } = {}) {
  const value = String(code || "").trim();
  if (!value) throw new Error("授权码为空");
  return exchangeTeleagentCodeDirect(value, { mode, phone });
}

/** 从 URL 上取授权码（兼容 code / authorization_code / ticket）。 */
function pickCode(url) {
  const code = String(url.searchParams.get("code") || url.searchParams.get("authorization_code") || "").trim();
  if (code) return code;
  return String(url.searchParams.get("ticket") || "").trim();
}

/** 不依赖 pending flow 的换码（HTTP 登录专用）。 */
async function exchangeTeleagentCodeDirect(code, { mode, phone } = {}) {
  const res = await directFetch(
    `${BASE}${PORTAL}/cowork/auth?code=${encodeURIComponent(code)}`,
    { headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20000) }
  );
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  // 诊断：这个接口失败时的原文很关键（例如「UserInfo JWT 解析失败」说明
  // 传进来的 code 不是它要的那种授权码）
  logWarn(
    "teleagent",
    `cowork/auth 响应：HTTP ${res.status} code=${String(code).slice(0, 12)}… body=${text.slice(0, 400)}`
  );
  if (!res.ok) throw new Error(body?.message || body?.error || `换码失败（HTTP ${res.status}）`);
  const data = body?.data && typeof body.data === "object" ? body.data : body || {};
  const token =
    data.token || data.access_token || data.accessToken || data.jwt || data.id_token ||
    (text.match(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/) || [])[0];
  if (!token) throw new Error("TeleAgent 换码响应里没有 JWT");
  return buildTeleagentAccount(token, data, { mode, phone });
}

async function exchangeTeleagentTokenDirect(tokenLike, meta = {}) {
  const token = String(tokenLike || "").trim();
  if (!token) throw new Error("空的会话票据");
  return buildTeleagentAccount(token, {}, meta);
}

/** 统一构造账号对象（与 exchangeTeleagentCode 同口径）。 */
function buildTeleagentAccount(token, data = {}, { mode = "sms", phone = "" } = {}) {
  const digest = createHash("sha256").update(String(token)).digest("hex");
  const deviceId = data.deviceId || data.device_id || process.env.TELEAGENT_DEVICE_ID || digest.slice(0, 32);
  const installId = data.installId || data.install_id || process.env.TELEAGENT_INSTALL_ID || digest.slice(32, 64);
  return {
    status: "ready",
    account: {
      provider: "teleagent",
      accessToken: String(token),
      refreshToken: null,
      expiresIn: 30 * 24 * 3600,
      label: phone ? `TeleAgent ${phone}` : "TeleAgent",
      meta: {
        deviceId: String(deviceId),
        installId: String(installId),
        loginVia: `189-${mode}`,
      },
    },
  };
}
