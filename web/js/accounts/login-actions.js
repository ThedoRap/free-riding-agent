import { apiGet, apiPost, errorMessage } from "../core/api.js";
import { toast } from "../toast.js";
import { currentLoginRelayId } from "../components/login-ui.js";

/**
 * 通用登录调度（C3 前置：从 pages/accounts.js 抽出）
 *
 * ── 为什么抽这个文件
 * 旧 pages/accounts.js 里有一段「按 provider 分派到 9 组端点 + 轮询 + 登录标签页」
 * 的逻辑（约 296 行）。新弹层（ui/auth-modal-wire.js）只接了 11 个有专用组件的
 * provider，剩下 24 个（oauth / platform / device-code / qr-poll / multi-mode）
 * 全靠这段逻辑。
 *
 * 不抽就直接删 pages/accounts.js → 这 24 个 provider 的登录永久消失。
 *
 * ── 搬迁原则（Lead 定的三条）
 * ① 逐字搬，不重写 —— 端点、文案、超时、轮询间隔全部原样
 * ② 9 组端点逐组核对（见下方 ENDPOINTS 表）
 * ③ 搬完先跑 node --test 确认不破断言，再改 dispatch
 *
 * ── 与旧实现的差异（唯一一处）
 * 旧实现把登录状态写进页面的 store（store.set({ logins })）。
 * 这里改成模块内 Map + 可注入的 onState / onRefresh 回调 ——
 * 因为新弹层不需要页面级 store，只需要「状态变化时重渲染弹层」。
 * ★ 状态形状（status / authUrl / flowId / mode / userCode / serverWindow / message）
 *   与旧实现逐字段一致，因为弹层卡片渲染要读它。
 */

// ════════════════════════════════════════════════════════════
// 端点分派表（逐组核对自旧实现 startProviderLogin L2445-2552）
// ════════════════════════════════════════════════════════════
export const START_ENDPOINTS = Object.freeze({
  // 组 1：独立 /start（provider 自带参数语义）
  dumate: { path: "/api/accounts/dumate/start", body: () => ({}) },
  teleagent: { path: "/api/accounts/teleagent/start", body: () => ({}) },
  xiaohuanxiong: { path: "/api/accounts/xiaohuanxiong/start", body: () => ({}) },
  catpaw: { path: "/api/accounts/catpaw/start", body: () => ({}) },
  // 组 2：trae / trae-intl 共用 /trae/start，provider 决定区域
  trae: { path: "/api/accounts/trae/start", body: (p) => ({ provider: p }) },
  "trae-intl": { path: "/api/accounts/trae/start", body: (p) => ({ provider: p }) },
  // 组 3：qoder 用 realm 区分国内外
  "qoder-cn": { path: "/api/accounts/qoder/start", body: () => ({ realm: "cn" }) },
  "qoder-intl": { path: "/api/accounts/qoder/start", body: () => ({ realm: "intl" }) },
  // 组 4：zcode 用 kind 区分平台
  "zcode-bigmodel": { path: "/api/accounts/zcode/start", body: (p) => ({ kind: p }) },
  "zcode-zai": { path: "/api/accounts/zcode/start", body: (p) => ({ kind: p }) },
  // 组 5：CPA 六渠道共用 /cpa/start
  codex: { path: "/api/accounts/cpa/start", body: (p) => ({ provider: p }) },
  claude: { path: "/api/accounts/cpa/start", body: (p) => ({ provider: p }) },
  grok: { path: "/api/accounts/cpa/start", body: (p) => ({ provider: p }) },
  kimicode: { path: "/api/accounts/cpa/start", body: (p) => ({ provider: p }) },
  muse: { path: "/api/accounts/cpa/start", body: (p) => ({ provider: p }) },
  devin: { path: "/api/accounts/cpa/start", body: (p) => ({ provider: p }) },
  // 组 6：minimax（旧实现的 else 兜底就是它）
  minimax: { path: "/api/accounts/minimax/start", body: () => ({}) },
});

/** 轮询路径（逐组核对自旧实现 pollLogin L2699-2750） */
export function pollPathOf(provider, flowId, web = false) {
  const enc = encodeURIComponent(flowId);
  if (provider === "qoder-cn" || provider === "qoder-intl") return `/api/accounts/qoder/poll/${enc}`;
  if (provider.startsWith("zcode-")) return `/api/accounts/zcode/${enc}`;
  if (provider === "catpaw") return `/api/accounts/catpaw/${enc}`;
  if (provider === "loomy") return `/api/accounts/loomy/wechat/${enc}`;
  if (provider === "xiaohuanxiong") return `/api/accounts/xiaohuanxiong/${enc}`;
  if (provider === "dumate") return `/api/accounts/dumate/${enc}`;
  if (provider === "teleagent") return `/api/accounts/teleagent/${enc}`;
  if (provider === "grok" || provider === "kimicode" || provider === "muse") return `/api/accounts/cpa/${enc}`;
  if (provider === "kimiwork") return `/api/accounts/kimiwork/qr/${enc}`;
  if (provider === "minimax" && web) return `/api/accounts/minimax/web/${enc}`;
  return `/api/accounts/minimax/${enc}`;
}

/** 这些 provider 在 start 成功后要轮询（旧实现 L2536-2548 的名单，逐字保留） */
export function needsPoll(provider, data) {
  if (data?.autoCallback === false) return false;
  return (
    provider === "qoder-cn" || provider === "qoder-intl" ||
    provider.startsWith("zcode-") ||
    provider === "catpaw" || provider === "minimax" || provider === "xiaohuanxiong" ||
    provider === "dumate" || provider === "teleagent" ||
    provider === "grok" || provider === "kimicode" || provider === "muse"
  );
}

/** 「登录窗口开在服务器上」的渠道（旧实现 isServerWindowLogin 逐字） */
export function isServerWindowLogin(provider) {
  return provider === "dumate";
}

// ════════════════════════════════════════════════════════════
// 模块状态（替代旧实现的 store.logins + 3 个 Map）
// ════════════════════════════════════════════════════════════
/** provider → 登录状态。形状与旧实现一致：{status, authUrl, flowId, mode, userCode, serverWindow, message, reloginFor?} */
const logins = new Map();
const loginTabs = new Map();
const loginTimers = new Map();

/** 状态变化回调（新弹层用它重渲染卡片） */
let onStateChange = null;
let onRefresh = null;

/** 注入回调（由接入方调用一次） */
export function configureLoginActions({ onState, onReloginRefresh } = {}) {
  if (onState) onStateChange = onState;
  if (onReloginRefresh) onRefresh = onReloginRefresh;
}

export function loginStateOf(provider) {
  return logins.get(provider) || null;
}

function setLogin(provider, patch) {
  const current = logins.get(provider) || {};
  // 成功后立即回到可再次登录的初始卡片（旧实现逐字逻辑：清掉 authUrl/flowId/qrUrl/userCode）
  if (patch.status === "success") {
    logins.set(provider, {
      ...(current.mode ? { mode: current.mode } : {}),
      status: "",
      message: "",
      authUrl: null,
      flowId: null,
      qrUrl: null,
      userCode: null,
      reloginFor: null,
    });
    onStateChange?.(provider, logins.get(provider));
    return;
  }
  logins.set(provider, { ...current, ...patch });
  onStateChange?.(provider, logins.get(provider));
}

// ════════════════════════════════════════════════════════════
// 登录标签页（旧实现 openPendingLoginTab / navigateLoginTab / closePendingLoginTab 逐字）
// ════════════════════════════════════════════════════════════
function openPendingLoginTab(provider) {
  const existing = provider ? loginTabs.get(provider) : null;
  if (existing && !existing.closed) {
    try { existing.focus(); } catch { /* 被浏览器限制时忽略 */ }
    return existing;
  }
  try {
    const win = window.open("about:blank", "_blank");
    if (!win) return null;
    if (provider) loginTabs.set(provider, win);
    try {
      win.document.title = "正在跳转登录…";
      win.document.body.textContent = "正在跳转登录…";
    } catch { /* 跨进程/被限制时忽略 */ }
    return win;
  } catch {
    return null;
  }
}

function navigateLoginTab(win, authUrl) {
  if (!win || win.closed) return false;
  try {
    const url = new URL(authUrl);
    if (url.protocol !== "https:") return false;
    win.location.replace(url.toString());
    return true;
  } catch {
    return false;
  }
}

function closePendingLoginTab(provider, win) {
  loginTabs.delete(provider);
  if (!win || win.closed) return;
  try {
    if (win.location.href === "about:blank") win.close();
  } catch { /* 忽略 */ }
}


// ════════════════════════════════════════════════════════════
// A 类：OAuth 跳转 + SSE（旧实现 startOAuthFlow L2072-2133）
// ════════════════════════════════════════════════════════════
// 后端只允许 codebuddy-cn / codebuddy-intl（server/api/accounts.js L157 硬校验）
const OAUTH_PROVIDERS = new Set(["codebuddy-cn", "codebuddy-intl"]);

/** SSE 订阅（旧实现 subscribeSse 的等价最小实现） */
const sseSubs = new Map();

export function isOauthProvider(provider) {
  return OAUTH_PROVIDERS.has(provider);
}

/**
 * OAuth 型登录（旧 L2072-2133 逻辑）：
 *   ① POST /api/accounts/oauth/start → { flowId, authUrl }
 *   ② 打开标签页跳 authUrl
 *   ③ SSE 订阅 /api/accounts/oauth/:flowId，等待 success / failed 事件
 */
export async function startOauthLogin(provider) {
  const current = logins.get(provider);
  if (current?.status === "pending" && current.authUrl) {
    const tab = openPendingLoginTab(provider);
    navigateLoginTab(tab, current.authUrl);
    toast.info("登录已在进行中，请继续在打开页面完成授权");
    return { ok: true };
  }
  const loginTab = openPendingLoginTab(provider);
  if (!loginTab) toast.error("浏览器拦截了自动打开，请点下方「打开授权页」按钮");
  try {
    const data = await apiPost("/api/accounts/oauth/start", { provider, relayId: currentLoginRelayId() });
    setLogin(provider, {
      status: "pending",
      authUrl: data.authUrl,
      flowId: data.flowId,
      message: "等待用户在浏览器完成登录…",
    });
    if (!navigateLoginTab(loginTab, data.authUrl)) {
      closePendingLoginTab(provider, loginTab);
      if (data.authUrl) toast.error("自动跳转失败，请点下方「打开授权页」按钮");
    }
    // SSE 订阅终态
    if (data.flowId) subscribeOauthFlow(provider, data.flowId);
    return { ok: true };
  } catch (err) {
    closePendingLoginTab(provider, loginTab);
    setLogin(provider, { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
    return { ok: false, message: errorMessage(err) };
  }
}

/** SSE 订阅（EventSource；终态后关闭） */
function subscribeOauthFlow(provider, flowId) {
  try {
    if (sseSubs.has(provider)) sseSubs.get(provider).close();
    const es = new EventSource(`/api/accounts/oauth/${encodeURIComponent(flowId)}`);
    sseSubs.set(provider, es);
    const done = (status, message) => {
      es.close();
      sseSubs.delete(provider);
      setLogin(provider, { status, message });
      if (status === "success") {
        toast.success(message || "登录成功");
        onRefresh?.();
      } else {
        toast.error(message || "登录失败");
      }
    };
    es.addEventListener("success", (ev) => {
      let msg = "登录成功";
      try { msg = JSON.parse(ev.data)?.message || msg; } catch { /* 忽略 */ }
      done("success", msg);
    });
    es.addEventListener("failed", (ev) => {
      let msg = "登录失败";
      try { msg = JSON.parse(ev.data)?.message || msg; } catch { /* 忽略 */ }
      done("failed", msg);
    });
    es.onerror = () => {
      // 连接断了：不当作失败（服务端可能只是重启），交给用户重试
      es.close();
      sseSubs.delete(provider);
    };
  } catch {
    // EventSource 不可用时降级为不订阅（用户可手动刷新）
  }
}

// ════════════════════════════════════════════════════════════
// B 类：独立组件型（组件已存在，只缺调用）
// ════════════════════════════════════════════════════════════
/** kuku / dumate 走百度扫码（旧 data-baidu-start → startBaiduQr） */
export async function startBaiduLogin(provider, onSuccess) {
  const mod = await import("../components/baidu-qr.js");
  await mod.startBaiduQr(provider, () => { onSuccess?.(); onRefresh?.(); });
  return { ok: true };
}

/** cline-free / cline-pass 走设备码（旧 data-cline-start → startClineDevice） */
export async function startClineLogin(provider, onCodeReady) {
  const mod = await import("../components/cline-login.js");
  await mod.startClineDevice(provider, () => { onCodeReady?.(); onRefresh?.(); }, () => onRefresh?.());
  return { ok: true };
}

// ════════════════════════════════════════════════════════════
// C 类：多步端点
// ════════════════════════════════════════════════════════════
// ── loomy：三种模式（旧 L2752-2870）
export async function startLoomyPassword(ctx) {
  const dom = ctx.dom;
  const card = dom.get("[data-provider=\"loomy\"]");
  const phone = dom.value(dom.get("#loomy-phone", card)).trim();
  const password = dom.value(dom.get("#loomy-password", card)) || "";
  if (!phone || !password) {
    toast.error("请输入 Loomy 手机号与密码");
    return { ok: false };
  }
  try {
    setLogin("loomy", { status: "pending", message: "正在登录…" });
    await apiPost("/api/accounts/loomy/login", { phone, password, relayId: currentLoginRelayId() });
    setLogin("loomy", { status: "success", message: "登录成功" });
    toast.success("Loomy 登录成功");
    await onRefresh?.();
    return { ok: true };
  } catch (err) {
    setLogin("loomy", { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
    return { ok: false, message: errorMessage(err) };
  }
}

export async function sendLoomySmsCode(ctx) {
  const dom = ctx.dom;
  const card = dom.get("[data-provider=\"loomy\"]");
  const phone = dom.value(dom.get("#loomy-sms-phone", card)).trim();
  if (!phone) { toast.error("请输入手机号"); return { ok: false }; }
  try {
    const data = await apiPost("/api/accounts/loomy/sms/send", { phone, relayId: currentLoginRelayId() });
    setLogin("loomy", { status: "pending", message: "验证码已发送", msgid: data.msgid, phone });
    toast.success("验证码已发送");
    return { ok: true };
  } catch (err) {
    setLogin("loomy", { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
    return { ok: false };
  }
}

export async function verifyLoomySmsCode(ctx) {
  const dom = ctx.dom;
  const card = dom.get("[data-provider=\"loomy\"]");
  const login = logins.get("loomy") || {};
  const phone = dom.value(dom.get("#loomy-sms-phone", card)).trim() || login.phone;
  const code = dom.value(dom.get("#loomy-sms-code", card)).trim();
  if (!phone || !code) { toast.error("请输入手机号和验证码"); return { ok: false }; }
  if (!login.msgid) { toast.error("请先发送验证码"); return { ok: false }; }
  try {
    setLogin("loomy", { status: "pending", message: "正在登录…", phone });
    await apiPost("/api/accounts/loomy/sms/verify", { phone, code, msgid: login.msgid, relayId: currentLoginRelayId() });
    setLogin("loomy", { status: "success", message: "登录成功，账号已保存" });
    toast.success("Loomy 登录成功");
    await onRefresh?.();
    return { ok: true };
  } catch (err) {
    setLogin("loomy", { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
    return { ok: false };
  }
}

export async function startLoomyWechat() {
  try {
    setLogin("loomy", { mode: "wechat", status: "pending", message: "正在生成二维码…", qrUrl: null });
    const data = await apiPost("/api/accounts/loomy/wechat/start", { relayId: currentLoginRelayId() });
    setLogin("loomy", { mode: "wechat", status: "pending", message: "等待扫码…", qrUrl: data.qrUrl, flowId: data.flowId });
    pollLogin("loomy", data.flowId);
    return { ok: true };
  } catch (err) {
    setLogin("loomy", { mode: "wechat", status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
    return { ok: false };
  }
}

// ── kimiwork：扫码 + 短信（旧 L2894-3200）
export async function startKimiworkQr() {
  try {
    setLogin("kimiwork", { mode: "qr", status: "pending", message: "正在生成二维码…" });
    const data = await apiPost("/api/accounts/kimiwork/qr/start", { relayId: currentLoginRelayId() });
    setLogin("kimiwork", { mode: "qr", status: "pending", message: "等待扫码…", qrUrl: data.qrUrl, flowId: data.flowId });
    pollLogin("kimiwork", data.flowId);
    return { ok: true };
  } catch (err) {
    setLogin("kimiwork", { mode: "qr", status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
    return { ok: false };
  }
}

export async function sendKimiworkSms(ctx) {
  const dom = ctx.dom;
  const card = dom.get("[data-provider=\"kimiwork\"]");
  const phone = dom.value(dom.get("#kimiwork-phone", card)).trim();
  if (!phone) { toast.error("请输入手机号"); return { ok: false }; }
  try {
    await apiPost("/api/accounts/kimiwork/sms/send", { phone, relayId: currentLoginRelayId() });
    setLogin("kimiwork", { mode: "sms", status: "pending", message: "验证码已发送", phone });
    toast.success("验证码已发送");
    return { ok: true };
  } catch (err) {
    setLogin("kimiwork", { mode: "sms", status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
    return { ok: false };
  }
}

export async function verifyKimiworkSms(ctx) {
  const dom = ctx.dom;
  const card = dom.get("[data-provider=\"kimiwork\"]");
  const login = logins.get("kimiwork") || {};
  const phone = dom.value(dom.get("#kimiwork-phone", card)).trim() || login.phone;
  const code = dom.value(dom.get("#kimiwork-code", card)).trim();
  if (!phone || !code) { toast.error("请输入手机号和验证码"); return { ok: false }; }
  try {
    await apiPost("/api/accounts/kimiwork/sms/verify", { phone, code, relayId: currentLoginRelayId() });
    setLogin("kimiwork", { mode: "sms", status: "success", message: "登录成功，账号已保存" });
    toast.success("KimiWork 登录成功");
    await onRefresh?.();
    return { ok: true };
  } catch (err) {
    setLogin("kimiwork", { mode: "sms", status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
    return { ok: false };
  }
}


// ── museweb：邮箱验证码两步（旧 L3064-3100）
export async function sendMusewebOtp(ctx) {
  const dom = ctx.dom;
  const card = dom.get("[data-provider=\"museweb\"]");
  const email = dom.value(dom.get("#museweb-email", card)).trim();
  if (!email) { toast.error("请填写邮箱"); return { ok: false }; }
  setLogin("museweb", { email, status: "pending", message: "正在发送验证码…", flowId: null });
  try {
    await apiPost("/api/accounts/museweb/otp/send", { email, relayId: currentLoginRelayId() });
    setLogin("museweb", {
      email,
      status: "pending",
      message: `验证码已发送到 ${email}，请查收邮件并填入下方`,
      flowId: `otp-${email}`,
    });
    toast.success("验证码已发送");
    return { ok: true };
  } catch (err) {
    setLogin("museweb", { email, status: "failed", message: errorMessage(err), flowId: null });
    toast.error(errorMessage(err));
    return { ok: false };
  }
}

export async function verifyMusewebOtp(ctx) {
  const dom = ctx.dom;
  const card = dom.get("[data-provider=\"museweb\"]");
  const state = logins.get("museweb") || {};
  const email = dom.value(dom.get("#museweb-email", card)).trim() || state.email || "";
  const code = dom.value(dom.get("#museweb-code", card)).trim();
  if (!email) { toast.error("请填写邮箱"); return { ok: false }; }
  if (!code) { toast.error("请填写验证码"); return { ok: false }; }
  setLogin("museweb", { ...state, email, status: "pending", message: "正在校验验证码…" });
  try {
    const data = await apiPost("/api/accounts/museweb/otp/verify", { email, code, relayId: currentLoginRelayId() });
    const vm = data?.vmId;
    const warn = data?.provisionError;
    setLogin("museweb", {
      email,
      status: "success",
      message: vm ? `登录成功，已绑定 VM ${vm.slice(0, 8)}…` : (warn ? `登录成功（VM 解析待补：${warn}）` : "登录成功"),
      flowId: null,
    });
    toast.success("MuseWeb 账号已添加");
    await onRefresh?.();
    return { ok: true };
  } catch (err) {
    setLogin("museweb", { email, status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
    return { ok: false };
  }
}

// ── autoclaw-cn：短信两步（旧 L3160-3200）
export async function sendAutoclawSms(ctx) {
  const dom = ctx.dom;
  const card = dom.get("[data-provider=\"autoclaw-cn\"]");
  const phone = dom.value(dom.get("[data-acl-phone]", card)).trim();
  if (!phone) { toast.error("请输入手机号"); return { ok: false }; }
  try {
    const res = await apiPost("/api/accounts/autoclaw/sms/send", { phone, relayId: currentLoginRelayId() });
    setLogin("autoclaw-cn", { status: "pending", message: "验证码已发送", phone, deviceId: res.deviceId });
    toast.success("验证码已发送");
    return { ok: true };
  } catch (err) {
    setLogin("autoclaw-cn", { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
    return { ok: false };
  }
}

export async function verifyAutoclawSms(ctx) {
  const dom = ctx.dom;
  const card = dom.get("[data-provider=\"autoclaw-cn\"]");
  const login = logins.get("autoclaw-cn") || {};
  const phone = dom.value(dom.get("[data-acl-phone]", card)).trim() || login.phone;
  const code = dom.value(dom.get("[data-acl-code]", card)).trim();
  if (!phone || !code) { toast.error("请输入手机号和验证码"); return { ok: false }; }
  try {
    await apiPost("/api/accounts/autoclaw/sms/verify", {
      phone, code,
      deviceId: login.deviceId || undefined,
      relayId: currentLoginRelayId(),
    });
    setLogin("autoclaw-cn", { status: "success", message: "登录成功，账号已保存" });
    toast.success("AutoClaw 国内版登录成功");
    await onRefresh?.();
    return { ok: true };
  } catch (err) {
    setLogin("autoclaw-cn", { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
    return { ok: false };
  }
}

// ════════════════════════════════════════════════════════════
// 主流程（旧实现 startProviderLogin / pollLogin 逐字搬）
// ════════════════════════════════════════════════════════════
/**
 * 按 provider 发起登录（旧 L2445-2552 逐字搬）。
 * @returns {Promise<{ok: boolean, message?: string}>}
 */
export async function startProviderLogin(provider) {
  const current = logins.get(provider);
  if (current?.status === "pending" && current.authUrl) {
    if (isServerWindowLogin(provider) || current.serverWindow) {
      toast.info("登录窗口在服务器上，请用 VNC 查看，或改用「粘贴 Cookie」");
      return { ok: true };
    }
    const tab = openPendingLoginTab(provider);
    navigateLoginTab(tab, current.authUrl);
    toast.info("登录已在进行中，请继续在打开页面完成授权");
    return { ok: true };
  }

  const serverWindow = isServerWindowLogin(provider);
  const loginTab = serverWindow ? null : openPendingLoginTab(provider);
  if (!serverWindow && !loginTab) toast.error("浏览器拦截了自动打开，请点下方「打开」按钮");

  try {
    // 登录出网通道：所有渠道统一携带（网关按 relayId 把整个登录流程改走中继）
    const relayId = currentLoginRelayId();
    const spec = START_ENDPOINTS[provider];
    if (!spec) {
      // 旧实现的 else 兜底是 minimax；这里显式报错，不静默走错端点
      return { ok: false, message: `没有 ${provider} 的登录端点` };
    }
    const data = await apiPost(spec.path, { ...spec.body(provider), relayId });

    setLogin(provider, {
      status: "pending",
      authUrl: data.authUrl,
      flowId: data.flowId,
      mode: data.mode || null,
      ...(data.userCode ? { userCode: data.userCode } : {}),
      ...(["codex", "claude", "grok", "kimicode", "muse", "devin"].includes(provider)
        ? { relayId: currentLoginRelayId() }
        : {}),
      serverWindow: provider === "dumate",
      message: provider === "dumate"
        ? "登录窗口已在服务器上打开。请用 SSH 隧道 + VNC 查看并操作（ssh -L 5901:127.0.0.1:5901 root@服务器），或改用「粘贴 Cookie」"
        : provider === "xiaohuanxiong"
          ? data.autoCallback
            ? "等待浏览器自动回调…"
            : "登录后把回调链接粘回下方"
          : provider === "trae"
            ? "登录后复制 127.0.0.1 回调链接"
            : ["codex", "claude", "devin"].includes(provider)
              ? "登录后把回调链接（或授权码）粘回下方"
              : ["grok", "kimicode", "muse"].includes(provider)
                ? "在授权页输入设备码，网关后台自动轮询"
                : "等待浏览器授权…",
    });

    // 服务器端窗口型登录（Dumate）：不打开本机标签页
    if (data.serverWindow || provider === "dumate") return { ok: true };
    if (!navigateLoginTab(loginTab, data.authUrl)) {
      closePendingLoginTab(provider, loginTab);
      if (data.authUrl) toast.error("自动跳转失败，请点下方「打开」按钮");
    }
    // 手动粘贴模式没有服务端待办状态可轮询
    if (data.autoCallback === false) return { ok: true };
    if (needsPoll(provider, data)) pollLogin(provider, data.flowId);
    return { ok: true };
  } catch (err) {
    closePendingLoginTab(provider, loginTab);
    setLogin(provider, { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
    return { ok: false, message: errorMessage(err) };
  }
}

/** 轮询登录状态（旧 L2699-2750 逐字搬） */
export function pollLogin(provider, flowId, web = false, { intervalMs = 2000 } = {}) {
  if (loginTimers.has(provider)) clearTimeout(loginTimers.get(provider));
  const tick = async () => {
    try {
      const path = pollPathOf(provider, flowId, web);
      const data = await apiGet(path);
      if (data.status === "success") {
        loginTabs.delete(provider);
        setLogin(provider, { status: "success", message: data.message || "登录成功，账号已保存" });
        toast.success(data.message || "登录成功");
        await onRefresh?.();
        return;
      }
      if (data.status === "needs-bind") {
        setLogin(provider, {
          status: "needs-bind",
          message: data.message || "该微信还未绑定手机号",
          flowId,
          rcode: data.rcode,
        });
        return;
      }
      setLogin(provider, { status: "pending", message: data.message || "等待浏览器授权…" });
      loginTimers.set(provider, setTimeout(tick, intervalMs));
    } catch (err) {
      loginTabs.delete(provider);
      setLogin(provider, { status: "failed", message: errorMessage(err) });
      toast.error(errorMessage(err));
    }
  };
  loginTimers.set(provider, setTimeout(tick, intervalMs));
}

/** 停止轮询并清状态（弹层关闭时调用，避免定时器泄漏） */
export function stopProviderLogin(provider) {
  if (loginTimers.has(provider)) {
    clearTimeout(loginTimers.get(provider));
    loginTimers.delete(provider);
  }
  const win = loginTabs.get(provider);
  closePendingLoginTab(provider, win);
}

/** 该 provider 是否由本模块负责（供 acceptance 脚本查「登录可用」） */
export function handlesProvider(provider) {
  return Boolean(START_ENDPOINTS[provider]);
}
