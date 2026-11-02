import { panelStatus, loginPanel, sessionCookie, clearSessionCookie } from "../services/panel-auth-service.js";

/** GET /api/auth/status（公开） */
export async function statusHandler(params, ctx, body, req) {
  return { ok: true, data: await panelStatus(req.headers.cookie) };
}

/**
 * 登录限速：每 IP 每分钟最多 10 次尝试。
 * 该端点无任何前置鉴权，且 loginPanel 每次尝试都要跑一次 scrypt（CPU 密集），
 * 不限速就是现成的在线爆破 + CPU 拒绝服务入口。
 */
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_PER_WINDOW = 10;
const loginBuckets = new Map(); // ip -> { windowStart, count }

function loginRateLimited(ip) {
  const now = Date.now();
  const windowStart = Math.floor(now / LOGIN_WINDOW_MS) * LOGIN_WINDOW_MS;
  let bucket = loginBuckets.get(ip);
  if (!bucket || bucket.windowStart !== windowStart) {
    // 顺手回收过期桶，防长期运行内存增长
    if (loginBuckets.size > 4096) loginBuckets.clear();
    bucket = { windowStart, count: 0 };
    loginBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  return bucket.count > LOGIN_MAX_PER_WINDOW;
}

/** POST /api/auth/login（公开，限速） */
export async function loginHandler(body, req, res) {
  const ip = String(req?.socket?.remoteAddress || "unknown");
  if (loginRateLimited(ip)) {
    return { status: 429, body: { ok: false, error: { code: "rate_limited", message: "尝试过于频繁，请稍后再试" } } };
  }
  const result = await loginPanel(body?.username, body?.password);
  if (!result.ok) {
    return { status: 401, body: { ok: false, error: { code: "invalid_credentials", message: "用户名或密码错误" } } };
  }
  if (result.token) res.setHeader("set-cookie", sessionCookie(result.token));
  return { ok: true, data: { authenticated: true } };
}

/** POST /api/auth/logout */
export async function logoutHandler(params, ctx, body, req, res) {
  res.setHeader("set-cookie", clearSessionCookie());
  return { ok: true, data: { authenticated: false } };
}
