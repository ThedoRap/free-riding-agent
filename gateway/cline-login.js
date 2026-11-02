import { randomBytes } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { logWarn } from "./logbuf.js";

/**
 * Cline 设备授权登录（WorkOS AuthKit 的 RFC 8628 实现）。
 *
 * 上游约束（协议 2026-09 实测）。
 *
 * ── 为什么这条是「更优的登录方式」────────────────────────────
 * 它是**标准协议**，不是各家自造的：
 *
 *   ① POST {workos}/user_management/authorize/device
 *        client_id=<固定>
 *      → { device_code, user_code, verification_uri,
 *          verification_uri_complete, expires_in, interval }
 *   ② 用户打开 verification_uri_complete（任何设备都行）并确认
 *   ③ POST {workos}/user_management/authenticate（轮询）
 *        grant_type=urn:ietf:params:oauth:grant-type:device_code
 *        &device_code=…&client_id=…
 *      → 200 {access_token, refresh_token}   已确认
 *      → 400 authorization_pending           继续等
 *      → 400 slow_down                       拉长间隔
 *      → 400 expired_token / access_denied   终止
 *   ④ POST {cline}/auth/register {accessToken, refreshToken}
 *      → {data:{accessToken, refreshToken, expiresAt, accountId}}
 *      ↑ **不能省**：③ 给的是 WorkOS 身份令牌，必须经 /auth/register 换成
 *        Cline 自己的会话令牌（带 `workos:` 前缀、带 accountId），
 *        那才是能打 LLM 端点的那个。
 *
 * 不需要回调端口、不需要拦截域名、不需要自定义协议 —— 服务器部署下完全可用。
 * 相比之下需要本机回调的那几家（Acclio / CodeArts / Trae）只能靠粘贴链接。
 *
 * ── 安全 ────────────────────────────────────────────────────
 * `client_id` 是 WorkOS 的**公开客户端标识**（随官方客户端分发，不是用户凭据），
 * 但仍按项目纪律从环境变量读，缺省值只是官方公开常量。
 */

const WORKOS_BASE = "https://api.workos.com";
/** WorkOS 公开客户端标识（官方 App 内分发，非机密）。可用环境变量覆盖。 */
const WORKOS_CLIENT_ID =
  String(process.env.CLINE_WORKOS_CLIENT_ID || "").trim() || "client_01K3A541FN8TA3EPPHTD2325AR";
const CLINE_API_BASE = "https://api.cline.bot";
const UA = "Cline/3.0.62";

/** 一轮登录会话：device_code + 轮询参数。 */
const flows = new Map();
/** 设备码有效期上限（上游给 300 秒）。 */
const MAX_FLOW_MS = 5 * 60_000;

function sweep() {
  const now = Date.now();
  for (const [id, flow] of flows) {
    if (now - flow.createdAt > MAX_FLOW_MS) flows.delete(id);
  }
}

/**
 * ① 发起设备授权。
 * @returns {Promise<{flowId, userCode, verificationUri, verificationUriComplete, expiresIn, interval}>}
 */
export async function startClineDeviceLogin() {
  sweep();
  const res = await directFetch(`${WORKOS_BASE}/user_management/authorize/device`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({ client_id: WORKOS_CLIENT_ID }).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!res.ok || !body?.device_code) {
    throw new Error(`WorkOS 设备授权初始化失败（HTTP ${res.status}）：${text.slice(0, 160)}`);
  }

  const flowId = `cl-${randomBytes(8).toString("hex")}`;
  flows.set(flowId, {
    id: flowId,
    deviceCode: String(body.device_code),
    intervalMs: Math.max(2, Number(body.interval) || 5) * 1000,
    createdAt: Date.now(),
    status: "pending",
    message: "等待在浏览器中完成授权",
  });
  return {
    flowId,
    userCode: String(body.user_code || ""),
    verificationUri: String(body.verification_uri || ""),
    verificationUriComplete: String(body.verification_uri_complete || body.verification_uri || ""),
    expiresIn: Number(body.expires_in) || 300,
    interval: Number(body.interval) || 5,
  };
}

/**
 * ③ 轮询一次。前端按 `interval` 秒调一次。
 * @returns {Promise<{status:"pending"|"success", message?:string, account?:object}>}
 */
export async function pollClineDeviceLogin(flowId) {
  const flow = flows.get(flowId);
  if (!flow) throw Object.assign(new Error("登录会话不存在或已过期，请重新发起"), { code: "no_flow" });
  if (flow.status === "success") {
    const account = flow.account;
    flows.delete(flowId);
    return { status: "success", account };
  }
  if (Date.now() - flow.createdAt > MAX_FLOW_MS) {
    flows.delete(flowId);
    throw Object.assign(new Error("授权已超时，请重新发起登录"), { code: "expired" });
  }

  const res = await directFetch(`${WORKOS_BASE}/user_management/authenticate`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: flow.deviceCode,
      client_id: WORKOS_CLIENT_ID,
    }).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }

  if (res.ok && body?.access_token) {
    // ④ 换成 Cline 自己的会话令牌（这一步不能省，见模块头）
    const account = await registerWithCline(body.access_token, body.refresh_token);
    flow.status = "success";
    flow.account = account;
    return { status: "success", account };
  }

  const error = String(body?.error || "");
  if (error === "authorization_pending") {
    return { status: "pending", message: flow.message };
  }
  if (error === "slow_down") {
    // 上游要求放慢：拉长间隔，继续等（不当失败）
    flow.intervalMs = Math.min(flow.intervalMs + 5000, 30_000);
    return { status: "pending", message: "授权中，请稍候…" };
  }
  if (error === "expired_token") {
    flows.delete(flowId);
    throw Object.assign(new Error("设备码已过期，请重新发起登录"), { code: "expired" });
  }
  if (error === "access_denied") {
    flows.delete(flowId);
    throw Object.assign(new Error("授权被拒绝"), { code: "denied" });
  }
  flows.delete(flowId);
  throw new Error(body?.error_description || error || `授权失败（HTTP ${res.status}）`);
}

/** ④ WorkOS 令牌 → Cline 会话令牌。 */
async function registerWithCline(accessToken, refreshToken) {
  const res = await directFetch(`${CLINE_API_BASE}/auth/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": UA,
    },
    body: JSON.stringify({ accessToken, refreshToken: refreshToken || "" }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!res.ok || body?.success === false) {
    throw new Error(`Cline 会话注册失败（HTTP ${res.status}）：${text.slice(0, 160)}`);
  }
  const data = body?.data || body || {};
  const clineToken = String(data.accessToken || data.access_token || "").trim();
  if (!clineToken) throw new Error("Cline 会话注册没有返回 accessToken");

  const expiresAt = String(data.expiresAt || data.expires_at || "");
  const expiresMs = Date.parse(expiresAt);
  logWarn("login", "Cline 设备授权登录成功，已换取 Cline 会话令牌");
  return {
    provider: "cline-free",
    accessToken: clineToken,
    refreshToken: String(data.refreshToken || data.refresh_token || refreshToken || "") || null,
    expiresIn: Number.isFinite(expiresMs)
      ? Math.max(60, Math.floor((expiresMs - Date.now()) / 1000))
      : 24 * 3600,
    label: String(data.userInfo?.name || data.userInfo?.email || "").slice(0, 64),
    meta: {
      loginVia: "workos-device",
      accountId: String(data.accountId || data.account_id || ""),
    },
  };
}

export function forgetClineFlow(flowId) {
  flows.delete(flowId);
}
