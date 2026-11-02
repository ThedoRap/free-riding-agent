import { randomBytes } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { checkOutboundUrl } from "../net/safe-fetch.js";
import { logWarn } from "./logbuf.js";

/**
 * 华为云 authui 扫码登录（纯 HTTP）—— CodeArts / OfficeAce 共用。
 *
 * ── 为什么这条路通 ──────────────────────────────────────────
 * 华为云登录页有两套防护，但**都不拦扫码这条链路**：
 *   · Furion SDK（行为风控）：只在账号密码/短信提交时校验；
 *   · 图形验证码（`/authui/v1/captcha`）：同上。
 * 扫码是 `qrcode` + `qrcode/status` 两个普通 JSON 接口，拿到 `client_key` 后
 * 轮询即可。用户在手机（华为云 App / 微信小程序）上确认，登录态回落到这里。
 *
 * ── 一个必须遵守的坑：同 IP ─────────────────────────────────
 * `qrcode/status` 会校验发起 IP 与扫码时是否一致。不带 `HWWAFSESID` cookie
 * 时会直接回 `{"error_detail":"client_ip_changed","status":"refused"}`。
 * 服务端出站 IP 固定，所以带上首次请求的 cookie 就一致了 —— 但如果网关配了
 * 出口 IP 池（中继），同一会话必须固定走同一个出口。
 *
 * ── 状态机（实测）───────────────────────────────────────────
 *   "new"       → 还没扫（正常等待）
 *   "scanned"   → 已扫码，等手机确认
 *   "success"   → 已确认，此时响应里带登录票据
 *   "refused"   → IP 变了或票据失效
 *   "expired"   → 二维码过期
 */

const AUTH_BASE = "https://auth.huaweicloud.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
/** 二维码有效期：华为云给 2 分钟，留一点余量。 */
const QR_TTL_MS = 110_000;
/** 一次登录流程的总时限。 */
const FLOW_TTL_MS = 5 * 60_000;

const flows = new Map();

function sweep() {
  const now = Date.now();
  for (const [id, flow] of flows) {
    if (now - flow.createdAt > FLOW_TTL_MS) flows.delete(id);
  }
}

/**
 * 发起扫码登录：返回 flowId 与二维码内容。
 *
 * 前端用这份内容生成二维码图。**不在服务端生成图片**：图片编码器属于
 * 「写错一个位就扫不出来、而且很难肉眼发现」的东西，自己实现风险高于收益
 * （本项目自研的那版在 v7 及以上就解不出来）。交给前端的成熟实现即可。
 */
export async function startHuaweiQrLogin() {
  sweep();
  const res = await directFetch(`${AUTH_BASE}/authui/qrcode`, {
    headers: { "User-Agent": UA, Referer: `${AUTH_BASE}/authui/login.html`, Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`华为云二维码获取失败（HTTP ${res.status}）`);
  const body = await res.json().catch(() => null);
  const clientKey = String(body?.client_key || "").trim();
  const content = String(body?.qrcode_content || "").trim();
  if (!clientKey || !content) {
    throw new Error("华为云二维码响应缺少 client_key / qrcode_content");
  }
  // 同 IP 校验靠这两个 WAF cookie 维持会话，必须原样带回
  const cookies = (res.headers.getSetCookie?.() || []).map((raw) => String(raw).split(";")[0]).join("; ");

  const flowId = `hwq-${randomBytes(8).toString("hex")}`;
  flows.set(flowId, {
    id: flowId,
    clientKey,
    content,
    cookies,
    createdAt: Date.now(),
    status: "pending",
    message: "请用华为云 App 或微信扫码",
  });
  return {
    flowId,
    qrContent: content,
    expiresIn: Math.round(QR_TTL_MS / 1000),
  };
}

/**
 * 轮询扫码结果。
 * @returns {Promise<{status:"pending"|"ready", message?:string, ticket?:string, cookies?:string}>}
 */
export async function pollHuaweiQrLogin(flowId) {
  const flow = flows.get(flowId);
  if (!flow) throw new Error("扫码会话不存在或已过期");
  if (flow.status === "ready") return { status: "ready", ticket: flow.ticket, cookies: flow.cookies };
  if (Date.now() - flow.createdAt > QR_TTL_MS) {
    flows.delete(flowId);
    throw new Error("二维码已过期，请重新获取");
  }

  const res = await directFetch(
    `${AUTH_BASE}/authui/qrcode/status?client_key=${encodeURIComponent(flow.clientKey)}`,
    {
      headers: {
        "User-Agent": UA,
        Accept: "application/json",
        Referer: `${AUTH_BASE}/authui/login.html`,
        // 不带这对 cookie 会得到 client_ip_changed —— 它是「同一会话同一 IP」的凭证
        ...(flow.cookies ? { Cookie: flow.cookies } : {}),
      },
      signal: AbortSignal.timeout(20_000),
    }
  );
  const body = await res.json().catch(() => null);
  const status = String(body?.status || "").toLowerCase();

  // 把上游下发的 cookie 合并进会话（登录成功后会带新的会话 cookie）
  const setCookies = (res.headers.getSetCookie?.() || []).map((raw) => String(raw).split(";")[0]);
  if (setCookies.length) {
    const jar = new Map();
    for (const pair of String(flow.cookies || "").split(";")) {
      const t = pair.trim();
      const at = t.indexOf("=");
      if (at > 0) jar.set(t.slice(0, at), t.slice(at + 1));
    }
    for (const pair of setCookies) {
      const at = pair.indexOf("=");
      if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
    flow.cookies = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  if (status === "new") {
    return { status: "pending", message: flow.message };
  }
  if (status === "scanned") {
    flow.message = "已扫码，请在手机上确认登录";
    return { status: "pending", message: flow.message };
  }
  if (status === "success") {
    const ticket = String(body?.ticket || body?.qrcode_ticket || body?.login_ticket || "").trim();
    flow.status = "ready";
    flow.ticket = ticket;
    logWarn("login", `华为云扫码已确认（ticket ${ticket ? "已拿到" : "为空"}）`);
    return { status: "ready", ticket, cookies: flow.cookies };
  }
  if (status === "refused") {
    const detail = String(body?.error_detail || "");
    flows.delete(flowId);
    if (/client_ip_changed/i.test(detail)) {
      throw new Error("华为云拒绝了本次扫码：出口 IP 在扫码过程中发生了变化。请确认账号绑定的中继出口固定，或改用其他登录方式。");
    }
    throw new Error(`华为云拒绝本次扫码：${detail || "未知原因"}`);
  }
  if (status === "expired") {
    flows.delete(flowId);
    throw new Error("二维码已过期，请重新获取");
  }
  // 未知状态按等待处理，避免把上游新增的中间态当成失败
  return { status: "pending", message: `等待扫码（${status || "未知状态"}）` };
}

export function forgetHuaweiFlow(flowId) {
  flows.delete(flowId);
}

/**
 * 用扫码票据换 CodeArts 凭据。
 *
 * CodeArts 侧需要的是一整块临时 AK/SK/STS + PKCE + DPoP（见 gateway/codearts.js
 * 的 startCodeartsLogin / exchangeCodeartsLogin）。扫码登录拿的是门户会话，
 * 之后还要走一次 OAuth 授权才能拿到那套凭据 —— 这一步需要浏览器带着会话
 * 打开授权页，因此**扫码只解决了门户登录，没有解决 CodeArts 的凭据交换**。
 *
 * 这里如实返回会话本身，供上层决定下一步（例如用会话 cookie 去调
 * `codearts.huaweicloud.com` 侧的接口）。
 */
export async function huaweiSessionFromQr(flowId) {
  const flow = flows.get(flowId);
  if (!flow) throw new Error("扫码会话不存在或已过期");
  if (flow.status !== "ready") throw new Error("扫码尚未完成");
  return { cookie: flow.cookies, ticket: flow.ticket || "" };
}

/** 校验入口地址合法（安全约束：仅 http/https 且非内网）。 */
export function assertHuaweiUrl(rawUrl) {
  const check = checkOutboundUrl(rawUrl);
  if (!check.ok) throw new Error(`地址不被允许：${check.reason}`);
  return rawUrl;
}
