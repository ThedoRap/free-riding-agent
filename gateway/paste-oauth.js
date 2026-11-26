import { randomBytes } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { logWarn } from "./logbuf.js";
import { loginFetchByRelayId, runWithLoginFetch, currentLoginFetch } from "../net/login-scope.js";

/**
 * 粘贴式 OAuth 登录（Accio / CodeArts / Antigravity）—— 照 Trae 的做法。
 *
 * ── 为什么用「粘贴回调链接」而不是本机回调 ──────────────────
 * 这几家的回调地址都是 `http://127.0.0.1:<port>/...`：浏览器跳过去时，
 * 那个 127.0.0.1 是**用户自己的电脑**，不是网关所在的服务器。所以服务器部署
 * 下自动回调永远到不了 —— 上游实测 * 「需要本机回调的网页登录在 Docker/网页端不可用，请改用粘贴凭证」。
 *
 * Trae 在这套约束下用的办法是：让浏览器跳到 127.0.0.1（页面必然打不开，
 * 这是正常的），用户把**地址栏里那条完整链接**复制粘回面板，网关从中取
 * code + state 换凭证。这条路径不需要网关对公网可达，也不需要浏览器常驻。
 *
 * ── 登录出网通道（relayId，2026-11-04 补齐）──────────────────
 * 三家的「换取凭证」请求都打在墙外的端点：
 *   · Accio       → www.accio-ai.com / phoenix-gw.alibaba.com
 *   · CodeArts    → sts.cn-north-4.myhuaweicloud.com（华为云，国内可达）
 *   · Antigravity → oauth2.googleapis.com（Google，国内不通）
 * 因此 start 时记下用户选的 relayId，complete 时用 runWithLoginFetch 把整个
 * 换取过程包进登录作用域 —— 作用域内所有 directFetch 自动走该中继。
 * 此前这条路径完全不接 relayId：卡片上的选择器是装饰，服务器部署下
 * Antigravity 必然卡在「换取凭证失败」。
 *
 * ── 安全 ────────────────────────────────────────────────────
 * 两条闸门都保留：
 *   · state 必须对应本进程发起过的一轮（防止别人拿自己的 code 写进你的账号库）；
 *   · PKCE verifier 只在内存里（授权码被截获也换不出 token）。
 * 粘进来的链接只解析查询串，不做任何跳转，因此不构成开放重定向。
 */

const PENDING_TTL_MS = 10 * 60_000;
/** 待完成登录表：state → 上下文。只在内存，进程重启即作废。 */
const pending = new Map();

/**
 * 在本次登录流程绑定的出网通道内执行 fn。
 *
 * relayId 为空 → fetchFn 为 null → runWithLoginFetch(null, fn) 建立「登录作用域内
 * 不覆盖通道」的状态。注意它**不能**把上层也清掉：`direct-fetch.js` 在登录
 * 覆盖为空时还会继续检查 relay-scope 的上游作用域。当前 complete 链路里
 * 不存在上游作用域，所以结果是直连；但若将来在某个上游作用域内调用本函数，
 * 请求仍会走那个上游中继。
 */
async function withLoginRelay(relayId, fn) {
  const fetchFn = await loginFetchByRelayId(relayId);
  return runWithLoginFetch(fetchFn, fn, relayId || null);
}

function sweep() {
  const now = Date.now();
  for (const [state, item] of pending) {
    if (now - item.createdAt > PENDING_TTL_MS) pending.delete(state);
  }
}

/** 拉取一个回调链接里的查询串。也接受裸 code（用户只复制了码）。 */
export function parseCallbackUrl(raw) {
  const text = String(raw || "").trim();
  if (!text) throw new Error("请粘贴浏览器地址栏里的完整回调链接");
  if (text.length > 8192) throw new Error("回调内容过长，已拒绝");

  // 裸 code：既不是 URL 也没有 query
  if (!text.includes("://") && !text.includes("?")) {
    return { code: text, state: "", error: "" };
  }
  let url;
  try {
    // 自定义 scheme（accio://）用 URL 也能解析
    url = new URL(text);
  } catch {
    throw new Error("无法解析这条链接，请复制浏览器地址栏里的完整地址");
  }
  const params = url.searchParams;
  return {
    code: String(params.get("code") || params.get("authorization_code") || "").trim(),
    state: String(params.get("state") || "").trim(),
    error: String(params.get("error") || "").trim(),
  };
}

/**
 * 发起 Accio 登录：返回授权链接。
 *
 * `returnUrl` 是让浏览器跳回的地址。**故意指向用户本机的 127.0.0.1**——
 * 页面打不开是预期行为，用户要的就是地址栏里那条带 code 的链接。
 */
export async function startAccioPasteLogin(providerId = "accio", { relayId = "" } = {}) {
  sweep();
  const { startAccioLogin } = await import("./accio.js");
  // 用一个必然打不开的本机端口：用户看到「无法访问此网站」正好说明授权成功了
  const returnUrl = "http://127.0.0.1:18080/auth/callback-accio";
  const { state, authUrl } = startAccioLogin(providerId, returnUrl);
  pending.set(state, {
    kind: "accio",
    providerId,
    state,
    returnUrl,
    relayId: String(relayId || ""),
    createdAt: Date.now(),
  });
  return {
    flowId: state,
    authUrl,
    returnUrl,
    hint: "登录并同意授权后，浏览器会跳到 127.0.0.1（打不开是正常的），把地址栏里整条链接复制粘回来",
  };
}

/**
 * 用粘贴回来的回调完成 Accio 登录。
 * @returns {Promise<{providerId:string, accessToken:string, refreshToken:string, expiresIn:number}>}
 */
export async function completeAccioPasteLogin(flowId, callbackUrl) {
  sweep();
  const parsed = parseCallbackUrl(callbackUrl);
  if (parsed.error) throw new Error(`授权被拒绝：${parsed.error}`);
  if (!parsed.code) {
    throw new Error("链接里没有授权码（code）。请确认复制的是授权完成后的地址栏内容");
  }

  // state 优先级：链接里带的 → 前端记住的 flowId
  const state = parsed.state || String(flowId || "").trim();
  if (!state) throw new Error("缺少 state，无法确认这次登录归属，请重新发起");

  const item = pending.get(state);
  if (!item) {
    throw new Error("这次登录已取消或已过期（超过 10 分钟），请重新发起");
  }
  if (item.kind !== "accio") throw new Error("这次登录不属于 Accio");

  const { exchangeAccioCode } = await import("./accio.js");
  // 换取凭证打在墙外端点，按 start 时选定的中继出网
  const result = await withLoginRelay(item.relayId, () => exchangeAccioCode(state, parsed.code));
  pending.delete(state);
  logWarn("login", "Accio 粘贴式登录换取凭证成功");
  // userId / utdid / sgcookie 一并带回：入库路径要把它们写进 meta（推理请求头依赖）
  return {
    providerId: item.providerId,
    accessToken: result.accessToken,
    refreshToken: result.refreshToken || "",
    expiresIn: result.expiresIn || 3600,
    userId: result.userId || "",
    utdid: result.utdid || "",
    sgcookie: result.sgcookie || "",
  };
}

// ── CodeArts（华为云 portal）──────────────────────────────────────────────

/**
 * 发起 CodeArts 登录：返回 portal 授权链接。
 *
 * portal 只认我们给的 **port**，回调路径由它自己拼成
 * `http://127.0.0.1:<port>/oauth/callback`。同样指向本机端口，让用户粘回来。
 *
 * 注意 portal 的**第一次**回调带的是 `secret` + `redirect`（要求 307 到 redirect），
 * 第二次才带 `code`。用户粘回来的一般是第二次那条（带 code）；
 * 若只拿到 secret，就走 ticket 通道（见 completeCodeartsPasteLogin）。
 */
export async function startCodeartsPasteLogin({ relayId = "" } = {}) {
  sweep();
  const { startCodeartsLogin } = await import("./codearts.js");
  const LOOPBACK_PORT = 18081;
  const { ticketId, authUrl } = await startCodeartsLogin("codearts", LOOPBACK_PORT);
  pending.set(ticketId, {
    kind: "codearts",
    ticketId,
    returnUrl: `http://127.0.0.1:${LOOPBACK_PORT}/oauth/callback`,
    relayId: String(relayId || ""),
    createdAt: Date.now(),
  });
  return {
    flowId: ticketId,
    authUrl,
    returnUrl: `http://127.0.0.1:${LOOPBACK_PORT}/oauth/callback`,
    hint: "登录授权后浏览器会跳到 127.0.0.1（打不开是正常的），把地址栏里整条链接复制粘回来",
  };
}

/**
 * 用粘贴回来的回调完成 CodeArts 登录。
 *
 * 两种链接都要认：
 *   · 带 `code`   → 直接换码（正常路径，能拿到 refresh token）
 *   · 只带 `secret` → 走 ticket 通道（拿不到 refresh token，约 1 小时后需重登）
 */
export async function completeCodeartsPasteLogin(flowId, callbackUrl) {
  sweep();
  const text = String(callbackUrl || "").trim();
  if (!text) throw new Error("请粘贴浏览器地址栏里的完整回调链接");

  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error("无法解析这条链接，请复制完整地址");
  }
  const params = parsed.searchParams;
  const code = String(params.get("code") || "").trim();
  const secret = String(params.get("secret") || "").trim();
  const ticketFromUrl = String(params.get("ticket_id") || "").trim();
  const ticketId = ticketFromUrl || String(flowId || "").trim();

  if (!code && !secret) {
    // 分场景说清楚：用户最常粘的是华为云登录页或 CodeArts 授权页，
    // 那两条地址里本来就没有 code/secret，笼统报「没有 code」帮不上忙。
    const host = parsed.hostname;
    const path = parsed.pathname;
    if (/auth\.huaweicloud\.com/.test(host) && /login/.test(path)) {
      throw new Error(
        "这条是华为云登录页链接，不是授权结果。请先在该页面完成登录，等它跳转到 codearts.huaweicloud.com/portal/authorize 后继续同意授权，最后浏览器会跳到 127.0.0.1（打不开是正常的）——复制那时地址栏里的链接"
      );
    }
    if (/codearts\.huaweicloud\.com/.test(host) && /authorize/.test(path)) {
      throw new Error(
        "这条是 CodeArts 授权页链接，还没走完。请在该页面点「同意授权」，等浏览器跳到 127.0.0.1（打不开是正常的），再复制那时的地址栏链接"
      );
    }
    throw new Error(
      "链接里既没有 code 也没有 secret。正确做法：登录并同意授权后，浏览器会跳到 http://127.0.0.1:18081/oauth/callback?code=…（页面打不开是正常的），复制那条地址"
    );
  }
  if (code) {
    if (!ticketId) throw new Error("缺少 ticket_id，无法确认这次登录归属，请重新发起");
    const item = pending.get(ticketId);
    if (!item) throw new Error("这次登录已取消或已过期（超过 10 分钟），请重新发起");
    if (item.kind !== "codearts") throw new Error("这次登录不属于 CodeArts");
    const { exchangeCodeartsLogin } = await import("./codearts.js");
    const result = await withLoginRelay(item.relayId, () => exchangeCodeartsLogin(ticketId, code, item.returnUrl));
    pending.delete(ticketId);
    logWarn("login", "CodeArts 粘贴式登录换取凭证成功（含 refresh token）");
    return {
      provider: "codearts",
      credential: result.credential,
      viaTicket: false,
    };
  }

  // 只有 secret：走 ticket 通道
  if (!ticketId) throw new Error("只拿到 secret 但没有 ticket_id，请重新发起");
  const item = pending.get(ticketId);
  if (!item) throw new Error("这次登录已取消或已过期，请重新发起");
  const { pollCodeartsTicket } = await import("./codearts.js");
  const credential = await withLoginRelay(item.relayId, () => pollCodeartsTicket(ticketId, secret));
  pending.delete(ticketId);
  logWarn("login", "CodeArts 粘贴式登录经 ticket 通道换取成功（无 refresh token）");
  return { provider: "codearts", credential, viaTicket: true };
}

// ── Antigravity（Google OAuth）───────────────────────────────────────────

/**
 * 发起 Antigravity 登录：返回 Google 授权链接。
 *
 * redirect_uri 用 `localhost`（不是 127.0.0.1）：Google 对 localhost 环回
 * 校验宽松（RFC 8252），且必须与换码时**逐字一致**——两端都用同一常量。
 * 端口选 18080 避开 CodeArts 的 18081。
 */
const ANTIGRAVITY_REDIRECT_URI = "http://localhost:18080/oauth-callback";

export async function startAntigravityPasteLogin({ relayId = "" } = {}) {
  sweep();
  const state = randomBytes(16).toString("hex");
  const { buildAntigravityAuthUrl } = await import("./antigravity.js");
  const authUrl = buildAntigravityAuthUrl(ANTIGRAVITY_REDIRECT_URI, state);
  pending.set(state, {
    kind: "antigravity",
    redirectUri: ANTIGRAVITY_REDIRECT_URI,
    relayId: String(relayId || ""),
    createdAt: Date.now(),
  });
  return {
    flowId: state,
    authUrl,
    returnUrl: ANTIGRAVITY_REDIRECT_URI,
    relayId: String(relayId || ""),
    hint: "登录授权后浏览器会跳到 localhost（打不开是正常的），把地址栏里整条链接复制粘回来",
  };
}

/**
 * 用粘贴回来的回调完成 Antigravity 登录。
 * state 必须对应本进程发起过的一轮；redirect_uri 与授权时逐字一致才能换码。
 *
 * 换码请求打 oauth2.googleapis.com —— 国内服务器直连不通，必须按 start 时选定
 * 的中继出网。注意这里**不**用 directFetchStrict：那是给「续期」用的（refresh
 * 是长期主凭证）；这里换的是授权码，一次性、且必须经中继才通得过。
 */
export async function completeAntigravityPasteLogin(flowId, callbackUrl) {
  sweep();
  const parsed = parseCallbackUrl(callbackUrl);
  if (parsed.error) throw new Error(`授权被拒绝（${parsed.error}）`);
  if (!parsed.code) throw new Error("链接里没有授权码（code），请复制授权完成后的地址栏整条链接");
  const state = parsed.state || String(flowId || "").trim();
  const item = pending.get(state);
  if (!item || item.kind !== "antigravity") {
    throw new Error("这次登录已取消或已过期（超过 10 分钟），请重新发起");
  }
  const { exchangeAntigravityCode } = await import("./antigravity.js");
  // ★ 把本次登录流程的出网通道显式传下去（登录修复批 L2）。
  //   `exchangeAntigravityCode` 内部默认严格直连 —— 那样在国内服务器上永远
  //   连不到 oauth2.googleapis.com。这里在 withLoginRelay 建立的登录作用域**内**
  //   读当前 fetcher（就是刚设好的 relayFetch）交给它；作用域里没有通道时传
  //   undefined，函数自己回落到严格直连（行为与从前一致）。
  //   注意：本文件代码层**不出现** directFetchStrict —— strict 是给续期用的，
  //   换授权码必须能走中继（tests/ui-endpoint-relay.test.js 钉住这条）。
  const result = await withLoginRelay(item.relayId, () =>
    exchangeAntigravityCode(parsed.code, item.redirectUri, currentLoginFetch() || undefined));
  pending.delete(state);
  if (!result?.refreshToken) {
    // Google 只在首次授权下发 refresh_token；只拿到 access 的情况照实报错，
    // 别落一个一小时后必死的账号
    throw new Error("这次授权没有返回 refresh_token：请在 Google 账号的「第三方访问权限」里撤销本应用后重新授权");
  }
  logWarn("login", "Antigravity 粘贴式登录换取凭证成功（含 refresh token）");
  return {
    provider: "antigravity",
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    expiresIn: result.expiresIn,
  };
}

export function forgetPasteLogin(flowId) {
  pending.delete(String(flowId || ""));
}

/**
 * 本次粘贴式登录在 start 阶段选定的中继 id（找不到 → 空串）。
 *
 * 登录修复批 L1：complete 接口本身**不收** relayId（出网通道以 start 时为准，
 * 见 remote-login.js 的注释），但失败时要告诉用户「经中继「X」连不到 …」，
 * 所以错误文案层需要一个只读查询入口。
 */
export function relayIdOfPasteLogin(flowId) {
  const text = String(flowId || "").trim();
  if (!text) return "";
  // flowId 在 Accio/CodeArts/Antigravity 里分别对应 state / ticketId / state，
  // 都直接作为 pending 表的键；调用方也可能传的是回调链接里的 state。
  return String(pending.get(text)?.relayId || "");
}
