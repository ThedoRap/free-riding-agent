/**
 * Amazon Quick 登录组件（三段式粘贴 PKCE）。
 *
 * ── 为什么是「粘贴链接」
 *   AWS sso-oidc 只接受 `http://127.0.0.1:<port>/oauth/callback` 这种**本机回环**
 *   回调。网关跑在远端服务器上时，浏览器的 127.0.0.1 是用户自己的电脑，服务器
 *   永远收不到 —— 与 LobsterAI / Capy / CodeArts 完全同一处境，沿用本仓既有的
 *   粘贴手法（见 gateway/paste-oauth.js 文件头）。
 *
 * ── 三步（对应参考实现 /admin/oauth/discover → /start → /callback）
 *   ① 获取官方发现链接 → 浏览器登录 → 把 127.0.0.1 地址粘回 → discovery-submit
 *   ② 生成授权链接 → 浏览器授权 → aq-complete
 *   ③ 把 http://127.0.0.1:18080/oauth/callback?code=…&state=… 粘回 → 完成
 *
 * ── 渲染走的是 auth-builders.js 的 buildAmazonquick（弹层用 loginCardFor）
 *   本文件只负责**交互**。不要在这里再写一份卡片 HTML —— 两套渲法必然漂移
 *   （LobsterAI 第一版就是这么写的，被审查指出是死代码）。
 *
 * ── 为什么要 patchLoginState
 *   卡片重绘时读的是 `loginStateOf(provider)`（buildAmazonquick 读 flow.authUrl /
 *   flow.discoveryUrl / flow.discovered）。只存在本模块私有 state 里的话，
 *   重绘后链接行会消失（TeleAgent / LobsterAI 都踩过同一个坑）。
 */

import { apiPost } from "../api.js";
import { toast } from "../toast.js";
import { legacyDom } from "./dom-adapter.js";
import { currentLoginRelayId } from "./login-ui.js";
import { patchLoginState } from "../accounts/login-actions.js";

const PROVIDER = "amazonquick";

const state = {
  state: "",            // OAuth state（flowId）
  discoveryUrl: "",
  discovered: false,
  discoveryHint: "",
  authUrl: "",
  callbackPort: 18080,
};

export function stopAmazonquickLogin() {
  state.state = "";
  state.discoveryUrl = "";
  state.discovered = false;
  state.discoveryHint = "";
  state.authUrl = "";
}

function setStatus(message, tone = "", dom = legacyDom()) {
  const el = dom.get("[data-aq-status]");
  if (!el) return;
  dom.show(el, !!message);
  dom.setText(el, message || "");
  dom.setClassName(el, `login-status${tone ? ` is-${tone}` : ""}`);
}

/** 把当前状态写进卡片渲染源（重绘后链接行/步骤不变）。 */
function syncCard(patch = {}) {
  patchLoginState(PROVIDER, {
    discoveryUrl: state.discoveryUrl,
    discovered: state.discovered,
    discoveryHint: state.discoveryHint,
    authUrl: state.authUrl,
    callbackPort: state.callbackPort,
    ...patch,
  });
}

/* ══════════════════════════════════════════════════════════
 * ① 发现
 * ══════════════════════════════════════════════════════════ */

/**
 * 获取官方发现链接（不出网：网关只拼 qwSurface）。
 * 打开后浏览器登录，跳到 127.0.0.1，用户把地址粘回第 1 个输入框。
 */
export async function startAmazonquickDiscover(onRerender, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  setStatus("正在生成发现链接…", "", dom);
  try {
    const data = await apiPost("/api/accounts/amazonquick/discover", {
      callbackPort: state.callbackPort,
      relayId: currentLoginRelayId(),
    });
    if (!data?.discoveryUrl) throw new Error("网关没有返回发现链接");
    state.discoveryUrl = data.discoveryUrl;
    state.callbackPort = Number(data.callbackPort) || 18080;
    state.discovered = false;
    state.discoveryHint = "";
    state.authUrl = "";
    syncCard({ step: 1, status: "", message: "" });
    if (onRerender) onRerender();
    window.open(state.discoveryUrl, "_blank", "noopener,noreferrer");
    toast.info("请在打开的页面完成 AWS 登录，然后把地址栏链接粘回第 1 个输入框");
    setStatus("已打开发现页；登录完成后把地址栏整条链接粘到「发现回调链接」", "", dom);
  } catch (err) {
    setStatus(err?.message || "生成发现链接失败", "failed", dom);
    toast.error(err?.message || "生成发现链接失败");
  }
}

/**
 * 解析发现回调（不出网以外的动作也没有：网关只用它拿 tenant/issuer/region）。
 * 成功后才允许点「② 生成授权链接」。
 */
export async function submitAmazonquickDiscovery(onRerender, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get("[data-aq-card]");
  const discoveryCallbackUrl = dom.value(dom.get("[data-aq-discovery-callback]", card)).trim() || "";
  if (!discoveryCallbackUrl) {
    toast.error("请粘贴浏览器地址栏里的发现回调链接（登录后跳到 127.0.0.1 的那条）");
    return;
  }
  if (!/^https?:\/\//i.test(discoveryCallbackUrl) && !discoveryCallbackUrl.includes("=")) {
    // 分场景：用户最常粘的是 quick.aws.com 的发现页本身，它不是回调结果
    toast.error("这条不是回调链接：请在 quick.aws.com 完成登录，等浏览器跳到 127.0.0.1（打不开是正常的），复制那时的地址");
    return;
  }
  setStatus("正在解析账号信息…", "", dom);
  try {
    const data = await apiPost("/api/accounts/amazonquick/start", {
      discoveryCallbackUrl,
      callbackPort: state.callbackPort,
      relayId: currentLoginRelayId(),
    });
    if (!data?.authUrl) throw new Error("网关没有返回授权链接");
    state.state = data.state || "";
    state.authUrl = data.authUrl;
    state.discovered = true;
    state.callbackPort = Number(data.callbackPort) || state.callbackPort;
    state.discoveryHint = `tenant=${data.tenantUrl || "?"} · region=${data.region || "?"}`;
    syncCard({ step: 2, status: "", message: "" });
    if (onRerender) onRerender();
    window.open(state.authUrl, "_blank", "noopener,noreferrer");
    toast.info("已识别账号，授权页已打开；登录后把回调链接粘回第 2 个输入框");
    setStatus("已拿到授权链接；授权完成后把 127.0.0.1 回调链接粘到「授权回调链接」", "", dom);
  } catch (err) {
    // 分场景：state/tenant 解析失败要说清是「粘错了哪一步」
    setStatus(err?.message || "解析发现回调失败", "failed", dom);
    toast.error(err?.message || "解析发现回调失败");
  }
}

/* ══════════════════════════════════════════════════════════
 * ② 直接生成授权链接（已有 tenant 时跳过发现；例如池里已有同 tenant 的账号）
 * ══════════════════════════════════════════════════════════ */

export async function startAmazonquickAuthorize(onRerender, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  setStatus("正在注册 OIDC 客户端并生成授权链接…", "", dom);
  try {
    const data = await apiPost("/api/accounts/amazonquick/start", {
      callbackPort: state.callbackPort,
      relayId: currentLoginRelayId(),
    });
    if (!data?.authUrl) throw new Error("网关没有返回授权链接");
    state.state = data.state || "";
    state.authUrl = data.authUrl;
    state.discovered = true;
    state.callbackPort = Number(data.callbackPort) || state.callbackPort;
    state.discoveryHint = `tenant=${data.tenantUrl || "?"} · region=${data.region || "?"}`;
    syncCard({ step: 2, status: "", message: "" });
    if (onRerender) onRerender();
    window.open(state.authUrl, "_blank", "noopener,noreferrer");
    toast.info("授权页已打开；登录后把 127.0.0.1 回调链接粘回来");
    setStatus("已拿到授权链接；授权完成后把回调链接粘到「授权回调链接」", "", dom);
  } catch (err) {
    setStatus(err?.message || "生成授权链接失败", "failed", dom);
    toast.error(err?.message || "生成授权链接失败");
  }
}

/* ══════════════════════════════════════════════════════════
 * ③ 完成
 * ══════════════════════════════════════════════════════════ */

export async function completeAmazonquickLogin(onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get("[data-aq-card]");
  const redirectUrl = dom.value(dom.get("[data-aq-callback]", card)).trim() || "";
  if (!redirectUrl) {
    toast.error("请粘贴浏览器地址栏里的授权回调链接");
    return;
  }
  // 分场景：把「授权链接」当回调贴进来是最常见的错（它也在地址栏、也带 https://）
  if (/\/authorize\?/.test(redirectUrl)) {
    toast.error("这条是授权页链接，不是回调结果。请先在该页面完成登录，等浏览器跳到 127.0.0.1/oauth/callback?code=… 后再复制");
    return;
  }
  if (!state.state) {
    toast.error("这次登录已失效（缺少 state），请重新点「生成授权链接」");
    return;
  }
  setStatus("正在换取凭证…", "", dom);
  try {
    const data = await apiPost("/api/accounts/amazonquick/complete", {
      state: state.state,
      redirectUrl,
      // 换码同样走本次登录选定的出网通道（会话里也记了，这里显式带上更稳）
      relayId: currentLoginRelayId(),
    });
    const parts = [];
    if (data?.usageOk === true) parts.push("额度已同步");
    else if (data?.usageNote) parts.push(`额度暂未取到：${data.usageNote}`);
    setStatus(`登录成功，账号已入池${parts.length ? `（${parts.join("；")}）` : ""}`, "success", dom);
    toast.success("Amazon Quick 账号已加入账号池");
    stopAmazonquickLogin();
    if (onSuccess) onSuccess(data?.account);
  } catch (err) {
    // 410（过期）要提示重新生成；409（换码中）提示稍候；其余原样显示网关文案
    setStatus(err?.message || "登录失败", "failed", dom);
    toast.error(err?.message || "登录失败");
  }
}

/* ══════════════════════════════════════════════════════════
 * ④ 导入 quick2api 账号 JSON
 * ══════════════════════════════════════════════════════════ */

export async function importAmazonquickJson(onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get("[data-aq-card]");
  const raw = String(dom.value(dom.get("[data-aq-json-input]", card)) || "").trim();
  if (!raw) {
    toast.error("请粘贴 quick2api 的 accounts.json 内容");
    return;
  }
  let payload = null;
  try {
    payload = JSON.parse(raw);
  } catch (err) {
    toast.error(`JSON 解析失败：${err.message}`);
    return;
  }
  setStatus("正在导入账号…", "", dom);
  try {
    const data = await apiPost("/api/accounts/amazonquick/import", {
      payload,
      relayId: currentLoginRelayId(),
    });
    const added = Array.isArray(data?.added) ? data.added.length : 0;
    const updated = Array.isArray(data?.updated) ? data.updated.length : 0;
    setStatus(`导入完成：新增 ${added} 个，更新 ${updated} 个`, "success", dom);
    toast.success(`Amazon Quick 账号已导入（新增 ${added} · 更新 ${updated}）`);
    const field = dom.get("[data-aq-json-input]", card);
    if (field) field.value = "";
    if (onSuccess) onSuccess(null);
  } catch (err) {
    setStatus(err?.message || "导入失败", "failed", dom);
    toast.error(err?.message || "导入失败");
  }
}
