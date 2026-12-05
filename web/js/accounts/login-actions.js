import { apiGet, apiPost, errorMessage, subscribeSse } from "../core/api.js";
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
  qwenwork: { path: "/api/accounts/qwenwork/start", body: () => ({}) },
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
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）—— 两变体共用 /stepcode/start，
  //   provider 决定站点（照 trae 组）。
  "stepcode-cn": { path: "/api/accounts/stepcode/start", body: (p) => ({ provider: p }) },
  "stepcode-intl": { path: "/api/accounts/stepcode/start", body: (p) => ({ provider: p }) },
  // 组 7：LobsterAI（有道）—— portal 登录 + 粘贴回调链接。
  //   ★ 2026-11-22 补（第二轮审查 P0）：第一版只写了卡片 HTML 与后端端点，
  //     但前端从未调用 → 用户点按钮拿到「该渠道的登录流程暂未接入弹层」，
  //     渠道等于不存在。这条是「渲染了但没接线」的又一例。
  lobsterai: { path: "/api/accounts/lobsterai/start", body: () => ({}) },
  // 组 8：Capy（capy.ai）—— 浏览器登录 + 粘贴 Clerk __client cookie。
  //   实际按钮走 auth-modal-wire 的专用分支（components/capy-login.js），
  //   这里登记是为了通用 start 路径也能找到端点，不至于落到「未接入」。
  capy: { path: "/api/accounts/capy/start", body: () => ({}) },
  // 组 9：Amazon Quick（AWS sso-oidc）—— 三段式粘贴 PKCE。
  //   实际按钮全部走 auth-modal-wire 的专用分支（components/amazonquick-login.js）：
  //   ① 发现走 /amazonquick/discover，② 授权走 /amazonquick/start，
  //   ③ 完成走 /amazonquick/complete，④ 导入走 /amazonquick/import。
  //   这里登记的是 /start —— 它同时承担「有登录端点」的声明（供
  //   handlesProvider 与 check-provider-cards 的登录可用判定），
  //   且不带 tenant 时会复用池里同渠道的 tenant_url，直接调用也不会 500。
  amazonquick: { path: "/api/accounts/amazonquick/start", body: () => ({}) },
});

/**
 * 走「扫码 + 轮询」卡（auth-builders 的 qr-poll）的渠道。
 *
 * ★ 为什么单列一份：这张卡跟别的卡有三处语义不同，都在下面用到的地方写了原因 ——
 *   ① 网关会在轮询里**自动换新码**（上游一张码只活 60 秒），新图要写回状态；
 *   ② 成功后不能走 setLogin 的 success 分支（那会把整张卡重置回未登录样子）；
 *   ③ 卡上显示二维码倒计时。
 *   集中列一次，避免以后在多处硬写 provider 名。
 */
export const QR_POLL_PROVIDERS = new Set(["doubao-work"]);

/** 轮询路径（逐组核对自旧实现 pollLogin L2699-2750） */
export function pollPathOf(provider, flowId, web = false) {
  const enc = encodeURIComponent(flowId);
  if (provider === "qoder-cn" || provider === "qoder-intl") return `/api/accounts/qoder/poll/${enc}`;
  if (provider === "qwenwork") return `/api/accounts/qwenwork/poll/${enc}`;
  if (provider.startsWith("zcode-")) return `/api/accounts/zcode/${enc}`;
  if (provider === "catpaw") return `/api/accounts/catpaw/${enc}`;
  if (provider === "loomy") return `/api/accounts/loomy/wechat/${enc}`;
  if (provider === "xiaohuanxiong") return `/api/accounts/xiaohuanxiong/${enc}`;
  if (provider === "dumate") return `/api/accounts/dumate/${enc}`;
  if (provider === "teleagent") return `/api/accounts/teleagent/${enc}`;
  if (provider === "grok" || provider === "kimicode" || provider === "muse") return `/api/accounts/cpa/${enc}`;
  if (provider === "kimiwork") return `/api/accounts/kimiwork/qr/${enc}`;
  if (provider === "doubao-work") return `/api/accounts/doubao-work/qr/${enc}`;
  // ★ 2026-12-04：StepCode 两变体共用一个 poll 路径。漏这一行会兜底到
  //   minimax 路径（本函数最后一行），轮询恒 404。
  if (provider === "stepcode-cn" || provider === "stepcode-intl") return `/api/accounts/stepcode/poll/${enc}`;
  if (provider === "minimax" && web) return `/api/accounts/minimax/web/${enc}`;
  return `/api/accounts/minimax/${enc}`;
}

/** 这些 provider 在 start 成功后要轮询（旧实现 L2536-2548 的名单，逐字保留） */
export function needsPoll(provider, data) {
  if (data?.autoCallback === false) return false;
  return (
    provider === "qoder-cn" || provider === "qoder-intl" ||
    provider === "qwenwork" ||
    provider.startsWith("zcode-") ||
    provider === "catpaw" || provider === "minimax" || provider === "xiaohuanxiong" ||
    provider === "dumate" || provider === "teleagent" ||
    provider === "grok" || provider === "kimicode" || provider === "muse" ||
    provider === "stepcode-cn" || provider === "stepcode-intl"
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
/**
 * provider → 当前有效轮询的代际号（审计 P3-N5）。
 * ★ 必须和其他状态 Map 一起在模块顶部初始化：setKimiworkMode 等函数会调用 bumpPollSeq，
 *   而它们可能在模块初始化阶段就被引用 —— 放在文件下方用 const 会落进 TDZ。
 */
const pollSeq = new Map();

// ════════════════════════════════════════════════════════════
// 登录流程持久化（2026-11-25，线上缺陷 F6）
// ════════════════════════════════════════════════════════════
//
// ── 修的是什么
//   LobsterAI（有道）登录卡的「完成登录」原来由**页面内存**里的 flowId 门控：
//   用户点「打开登录页」→ 去浏览器登录 → 回来时页面刷新过 / 换了标签页，
//   内存里的 flowId 就没了，卡片回到初始样子、按钮灰着点不动，
//   而用户手里那条回调链接其实是完全有效的。
//
// ── 做法
//   ① 发起登录成功后把 { flowId, authUrl, callbackPort, at } 写进 sessionStorage；
//   ② 模块初始化时按 30 分钟窗口恢复「已开页」状态，卡片重新显示链接行与第 2 步；
//   ③ 登录成功 / 用户取消时清掉。
//   选 sessionStorage 而不是 localStorage：同标签页内刷新、被浏览器休眠后恢复都在，
//   关标签页即清 —— 登录流程本来就是短时的，不该跨会话粘在设备上。
//
// ── 降级
//   隐私模式 / 禁用存储时 sessionStorage 的**访问本身**就可能抛异常（Safari），
//   不是只有写会抛。所有读写都 try/catch：持久化失败只意味着刷新后要重新发起，
//   绝不能因此让登录流程本身失败。
const LOGIN_FLOW_KEY_PREFIX = "flw:login-flow:";
/** 与 server/api/remote-login.js 的 LOBSTERAI_FLOW_TTL_MS 保持一致（30 分钟）。 */
const LOGIN_FLOW_TTL_MS = 30 * 60_000;

function loginFlowStorage() {
  try {
    if (typeof sessionStorage === "undefined") return null;
    return sessionStorage;
  } catch {
    return null;   // 隐私模式下访问 sessionStorage 会抛
  }
}

/**
 * 记下这次登录流程的关键字段（供刷新后恢复）。
 * @param {string} provider
 * @param {{flowId?:string, authUrl?:string, callbackPort?:number, at?:number}} data
 */
export function persistLoginFlow(provider, data) {
  const store = loginFlowStorage();
  if (!store || !provider) return;
  try {
    store.setItem(`${LOGIN_FLOW_KEY_PREFIX}${provider}`, JSON.stringify({
      flowId: String(data?.flowId || ""),
      authUrl: String(data?.authUrl || ""),
      callbackPort: Number(data?.callbackPort) || 0,
      at: Number(data?.at) || Date.now(),
    }));
  } catch {
    /* 配额满 / 存储被禁用：静默降级，刷新后重新发起登录即可 */
  }
}

/**
 * 读回登录流程；过期（或结构损坏）就顺手删掉并返回 null。
 * @param {string} provider
 * @param {number} [maxAgeMs]
 */
export function readPersistedLoginFlow(provider, maxAgeMs = LOGIN_FLOW_TTL_MS) {
  const store = loginFlowStorage();
  if (!store || !provider) return null;
  const key = `${LOGIN_FLOW_KEY_PREFIX}${provider}`;
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") { store.removeItem(key); return null; }
    const at = Number(parsed.at) || 0;
    if (!at || Date.now() - at > maxAgeMs) { store.removeItem(key); return null; }
    return {
      flowId: String(parsed.flowId || ""),
      authUrl: String(parsed.authUrl || ""),
      callbackPort: Number(parsed.callbackPort) || 0,
      at,
    };
  } catch {
    // 存储不可用或内容不是 JSON：当作没有，并尽力清掉坏条目
    try { store.removeItem(key); } catch { /* 忽略 */ }
    return null;
  }
}

/** 清掉该 provider 的持久化登录流程（成功 / 取消时调）。 */
export function clearPersistedLoginFlow(provider) {
  const store = loginFlowStorage();
  if (!store || !provider) return;
  try {
    store.removeItem(`${LOGIN_FLOW_KEY_PREFIX}${provider}`);
  } catch {
    /* 忽略：清不掉也不会让登录失败 */
  }
}

/**
 * 模块初始化时恢复「已开页」状态（LobsterAI / Capy）。
 *
 * 只在当前**没有** authUrl 时写，避免覆盖刚发起、仍在内存里的新流程
 * （恢复窗口 30 分钟，用户可能已经重新点了一次「打开登录页」）。
 * 不调 onStateChange：此刻还没有接线方（弹层尚未打开）。
 *
 * ── 为什么两个渠道的窗口不同
 *   LobsterAI 服务端流程 30 分钟（LOBSTERAI_FLOW_TTL_MS），前端恢复窗口与之一致；
 *   Capy 服务端流程只有 10 分钟（CAPY_FLOW_TTL_MS），恢复出一条服务端早已过期的
 *   flowId 只会让「完成登录」必然 400 flow_expired。所以取**两者较小值**。
 */
const LOGIN_FLOW_MAX_AGE_MS = {
  lobsterai: LOGIN_FLOW_TTL_MS,
  capy: 10 * 60_000,   // 与 server/api/remote-login.js 的 CAPY_FLOW_TTL_MS 一致
};

function restorePersistedLoginFlow(provider) {
  const saved = readPersistedLoginFlow(provider, LOGIN_FLOW_MAX_AGE_MS[provider] ?? LOGIN_FLOW_TTL_MS);
  if (!saved?.authUrl) return;
  const current = logins.get(provider) || {};
  if (current.authUrl) return;
  logins.set(provider, {
    ...current,
    authUrl: saved.authUrl,
    flowId: saved.flowId || null,
    step: 1,
  });
}
for (const provider of ["lobsterai", "capy"]) restorePersistedLoginFlow(provider);

/** 状态变化回调（新弹层用它重渲染卡片） */
let onStateChange = null;
let onRefresh = null;

/**
 * 注入回调（由接入方调用一次）。
 *
 * ★ 2026-11-14：改用 `in` 判断，不再用真值判断。
 *   原实现是 `if (onState) onStateChange = onState;` —— 于是**传 null 清不掉**
 *   （falsy 被跳过），弹层关闭时无法解绑接线。
 *   后果（用户实测报过）：开过一次登录弹层后，接线一直挂着；之后任何登录状态推送
 *   （轮询 tick、任务刷新触发的 setLogin）都会去渲染「当前打开的某个弹层」，
 *   把账号页「编辑备注名」的小弹层整块替换成登录卡内容。
 *   现在语义明确：显式传 `onState: null` = 解绑；完全不传该键 = 保持原样。
 */
export function configureLoginActions(opts = {}) {
  if ("onState" in opts) onStateChange = opts.onState || null;
  if ("onReloginRefresh" in opts) onRefresh = opts.onReloginRefresh || null;
}

export function loginStateOf(provider) {
  return logins.get(provider) || null;
}

/**
 * 对外暴露的状态写入入口（2026-11-21）。
 *
 * ── 为什么需要
 *   TeleAgent 的两步流程把 needAuthorize / authorizeUrl 存在**组件自己的** Map 里，
 *   而卡片是从本模块的 logins 渲染的（auth-builders 的 buildTeleagent 读
 *   flow.needAuthorize）—— 两边不通，于是「打开授权页」按钮**永远不渲染**
 *   （审查实测：验证成功后弹层被关掉，重开卡片回到初始态，第二步不可达）。
 *   组件层需要一条「写进卡片渲染数据源」的路。
 *
 * ── 为什么复用 setLogin 而不直接暴露 logins
 *   setLogin 里有成功态字段清理和 onStateChange 通知；直接把 Map 交出去，
 *   调用方会绕过这两件事（成功态残留 + 界面不重绘）。
 */
export function patchLoginState(provider, patch) {
  setLogin(provider, patch);
}

function setLogin(provider, patch) {
  const current = logins.get(provider) || {};
  // 成功后立即回到可再次登录的初始卡片（旧实现逐字逻辑：清掉 authUrl/flowId/qrUrl/userCode）
  if (patch.status === "success") {
    // 持久化的登录流程一并清掉（F6）：登录已经完成，刷新后不该再出现「已开页」的旧链接
    clearPersistedLoginFlow(provider);
    logins.set(provider, {
      ...(current.mode ? { mode: current.mode } : {}),
      status: "",
      message: "",
      authUrl: null,
      flowId: null,
      qrUrl: null,
      userCode: null,
      verificationUri: null,
      verificationUriComplete: null,
      qrText: null,
      phone: null,
      /**
       * ★ 2026-11-21：TeleAgent 两步流程的字段也必须清。
       *   漏了它们的话，登录成功、弹层关闭后重开卡片，会渲染出**陈旧的第二步**
       *   （「打开授权页」按钮 + 回调输入框还在，手机号却已清空）——
       *   审查实测 R3.3b。写进共享 store 的状态必须有对应的清除路径。
       */
      needAuthorize: false,
      authorizeUrl: null,
      // ★ tone / step 必须一起清（审计 P2-N2）：这两个字段是「上次结果」的残留，
      //   成功重置后若留着，下一次打开卡片会带着上一轮的成功绿 / 失败红或
      //   已推到末步的步骤条，看起来像「刚进来就已经登录成功/失败了」。
      tone: null,
      step: null,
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

/** provider → { abort }。订阅句柄必须留在表里，供「重订阅 / done() / 停止」逐一收掉。 */
const sseSubs = new Map();

/**
 * flow 在服务端的寿命（`server/services/accounts-service.js:FLOW_TTL_MS = 5min`）。
 *
 * ★ 前端订阅不能活得比它长：flow 被淘汰后建连只会拿到 404，
 *   到时自己停掉才对（返工 P1-1 ③「订阅有寿命上限」）。
 *   与后端同值；后端改这里也要改（注释里互指）。
 */
const OAUTH_FLOW_TTL_MS = 5 * 60 * 1000;

/** 收掉某个 provider 的 OAuth 订阅（幂等）。返回是否真的收掉了一条。 */
function abortOauthSub(provider) {
  const sub = sseSubs.get(provider);
  if (!sub) return false;
  sseSubs.delete(provider);
  try { sub.abort(); } catch { /* 已停 / 已结束：忽略 */ }
  return true;
}

/** 收掉全部 OAuth 订阅（弹层关闭 / 切页这类「所有渠道都停」的路径用）。 */
export function abortAllOauthSubscriptions() {
  for (const provider of [...sseSubs.keys()]) abortOauthSub(provider);
}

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
      // ★ 必须清掉上一轮的 tone / step：setLogin 是**合并**补丁，
      //   成功态留下的 tone:"success" 会让 buildOAuth 的 isDone 继续为真
      //   → 点「再登录一次」后卡片仍渲染成「已完成」，用户点了没反应。
      tone: null,
      step: null,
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

/**
 * SSE 订阅（终态后关闭）。
 *
 * ★ 2026-11-27（批 K）：从 `new EventSource(...)` 换成 core 的 `subscribeSse`。
 *
 * ── 为什么必须换（否则这条路径在环境变量密钥形态下永远是 401）
 *   EventSource 的浏览器实现**不能自定义请求头**，只能把凭据塞进 URL 的
 *   `?key=` —— 而 query 里的密钥会进各种访问日志，这是明确不接受的形态。
 *   core 的 subscribeSse 走 fetch 流式读，带 `Authorization: Bearer`，
 *   与页面其它取数同一条通道。
 *   面板登录形态不受影响：cookie 会被 fetch 同源自动带上，同样能建连。
 *
 * ── 2026-11-27 返工（审查 P1-1）：四种结束情况必须都真的结束
 *   旧 EventSource 版 `onerror` 里 `close()` —— 任何一次连接异常都会停。
 *   fetch 版把「连接正常关闭」当成「该重连」，于是两类**终态**退化成了无限循环：
 *     ① flow 收到 `timeout` 终态（前端只处理 success/failed）→ 服务端重放终态
 *        并关闭 → 每次都算建连成功 → backoff 重置 → 约 1s 一次；
 *     ② flow 被服务端按 `FLOW_TTL_MS` 淘汰 → 404 → 同样无限重连。
 *   实测（审查探针 probe-oauth B/E）：10.5 秒 11 次请求，切页也不停。
 *
 *   现在逐一封住：
 *     ① 三个终态事件（success / failed / timeout，服务端全集见
 *        `server/services/accounts-service.js` 的 `flow.finalEvent`）→ UI 收尾 + `stopThis()`。
 *        ★ 停止只有**一个**点：finish() 里的 stopThis()。刻意不在 onEvent 里
 *        再返回 false —— 双保险会让「删掉 abort」这类回退被另一条机制兜住，
 *        变异就永远测不出来（返工第一版踩过）。
 *     ② 404 / 410（flow 不存在或已过期）→ `onStatus` 返回 false → 不再重连。
 *     ③ 瞬时网络错误 → 继续重连（与改前同一条退避曲线），但订阅寿命上限 = flow TTL。
 *     ④ 关闭弹层 / 切渠道 / 切页 → `stopProviderLogin` / `cancelProviderLogin`
 *        都会 `abortOauthSub()`（见那两处注释）。
 *
 * ── timeout 的 UI 语义（刻意与改前一致）
 *   改前没有 timeout 监听，界面停在 pending 等待态。本批只保证**连接被收掉**，
 *   不改 UI；用户仍可「重新发起」拿到新 flow。加提示是另一个产品决定
 *   （要同时定「提示多久」「是否自动重试」），不夹带在本修复里。
 */
function subscribeOauthFlow(provider, flowId) {
  try {
    abortOauthSub(provider);
    /**
     * 本进程里这条订阅的句柄。
     *
     * ★ 为什么用「按句柄停」而不是只靠 `sseSubs`：同一 provider 可能在旧流还活着的
     *   时候被重新发起，此时表里已经是新句柄了。旧流迟到的终态事件必须只收掉
     *   **它自己**，不能把新的那条掐掉。
     */
    let subscription = null;
    /**
     * 句柄还没拿到就被叫停的情形（事件在第一帧就落地时）。
     * 拿到句柄后立刻补一次 abort —— 否则「已经该停了」的流会挂在那儿。
     */
    let stopRequested = false;
    const stopThis = () => {
      stopRequested = true;
      if (subscription && sseSubs.get(provider) === subscription) sseSubs.delete(provider);
      try { subscription?.abort(); } catch { /* 已停 */ }
    };
    const finish = (status, message) => {
      // ★ 唯一的停止点（对应改前 `done()` 里的 `es.close()`）。
      //   删掉这一行 → 服务端「重放终态并关闭」会被当成建连成功 → 退避重置 →
      //   约 1 次/秒无限重连、每次重放 toast（审查 M4 实测的形状）。
      stopThis();
      if (status === "success") {
        // ★ 成功后写成功态而非清空：setLogin 的 status==="success" 分支会把整张
        //   卡重置回初始态（清掉 authUrl / message），用户刚授权完就看到卡「弹回
        //   未登录的样子」，只能靠 toast 猜结果 —— 这也是 CodeBuddy 卡「没反应」的
        //   观感之一。这里改走普通合并补丁，让卡显示「登录成功」并把步骤条推到末步。
        //
        // ★★ 必须同时**清掉 authUrl / flowId**（2026-11-16 用户报「已经登录成功
        //   为什么还是重新打开授权页」的根因）：
        //   授权链接是一次性的，flow 已经走完。留着它，卡的渲染分支（buildOAuth）
        //   只看 hasAuthUrl 就继续画「打开授权页 / 重新打开授权页」，
        //   用户看到的就是「明明成功了，还让我再授权」。
        //   清掉之后 hasAuthUrl=false、status=success → 卡片走「已完成」形态
        //   （主按钮变成「完成并关闭」），语义与事实一致。
        //   需要重新授权时点主按钮 → startOauthLogin 会重新 POST /oauth/start
        //   拿一条新链接，不受影响。
        logins.set(provider, {
          ...(logins.get(provider) || {}),
          status: "success",
          message: message || "登录成功，账号已入池",
          step: 2,
          tone: "success",
          authUrl: null,
          flowId: null,
        });
        onStateChange?.(provider, logins.get(provider));
        toast.success(message || "登录成功");
        onRefresh?.();
        return;
      }
      if (status === "timeout") {
        // ★ UI 语义与改前**逐字段一致**：改前没有 timeout 监听，卡片停在等待态
        //   （status / message / authUrl 全不变），用户仍可「重新发起」拿到新 flow。
        //   本函数只负责把订阅收掉（接线正确的部分），不动任何展示字段。
        return;
      }
      setLogin(provider, { status, message });
      toast.error(message || "登录失败");
    };
    subscription = subscribeSse(`/api/accounts/oauth/${encodeURIComponent(flowId)}`, {
      maxLifetimeMs: OAUTH_FLOW_TTL_MS,
      onEvent: (eventName, evtData) => {
        const msg = evtData && typeof evtData === "object" ? evtData.message : null;
        // 服务端终态全集：success / failed / timeout（pending 是过程事件，不结束）。
        // ★ 这里**不**返回 false：停止只发生在 finish() 的 stopThis() 里 ——
        //   只要那一行在，连接就断；不在，subscribeSse 会继续重连。这样 M4 型
        //   回退（删 abort）一定会被「终态后仍有请求」抓住，而不是被另一条
        //   机制偷偷兜住（上一版就踩了这个坑：双保险让变异全绿）。
        if (eventName === "success") finish("success", msg || "登录成功");
        else if (eventName === "failed") finish("failed", msg || "登录失败");
        else if (eventName === "timeout") finish("timeout", msg);
      },
      onStatus: (status) => {
        // 404（flow 不存在/已过期）/ 410（已删除）：这条流再连也不会有终态了。
        if (status === 404 || status === 410) {
          stopThis();
          return false;
        }
        // 其它非 2xx（5xx 等）仍按原行为重连（服务端可能正在重启）
        return undefined;
      },
      // 瞬时网络错误：不当作登录失败（服务端可能只是重启），继续按退避重连；
      // 401 时 subscribeSse 自己停下（它会先回调这里）。
      // ★ 不在这里删表项：句柄由 finish / abortOauthSub 统一收，
      //   否则「错误之后重建的连接」就没人能 abort（返工 M5 的形状）。
      onError: () => {},
    });
    sseSubs.set(provider, subscription);
    if (stopRequested) stopThis();
  } catch {
    // SSE 不可用时降级为不订阅（用户可手动刷新）
  }
}

// ════════════════════════════════════════════════════════════
// B 类：独立组件型（组件已存在，只缺调用）
// ════════════════════════════════════════════════════════════
/** kuku 走百度扫码（旧 data-baidu-start → startBaiduQr）
 *
 * ★ 登录修复批 L4：扫码卡改由 auth-builders 的 buildBaiduLogin 渲染（两个标签页）。
 *   组件仍然自己画二维码到卡内槽位，同时把「有没有图 / 倒计时 / 状态」镜像进
 *   登录状态（onUpdate）——否则卡片一旦因任何原因重渲染（切 tab、轮询状态推送），
 *   二维码图就得靠组件再 repaint 一次才回来，中间会闪一帧空框。
 *
 * ★ 登录修复批 L6：**dumate 不再走这里**。它的卡改成「服务器浏览器 + 粘贴
 *   Cookie」两形态（auth-builders.js::buildDumate），扫码入口已不存在；
 *   本函数的 provider 参数仍保持通用（组件本身支持多 provider），
 *   但不要再把 dumate 接回扫码。
 */
export async function startBaiduLogin(provider, onSuccess, deps = {}) {
  // deps.mod 仅测试注入（默认就是真实的 baidu-qr 组件）：让「点 login-start 是否
  // 真的把 provider 交给扫码组件」成为可断言的行为，而不是读 wire 源码（审查 P2-5）。
  const mod = deps.mod || (await import("../components/baidu-qr.js"));
  const mirror = (patch) => {
    logins.set(provider, { ...(logins.get(provider) || {}), ...patch });
    onStateChange?.(provider, logins.get(provider));
  };
  mirror({ status: "pending", message: "正在生成二维码…" });
  await mod.startBaiduQr(provider, () => { onSuccess?.(); onRefresh?.(); }, {
    ...(deps.startOptions || {}),
    onUpdate: (state) => {
      mirror({
        qrActive: state.active,
        qrHasImage: state.hasImage,
        qrExpiresAt: state.expiresAt,
        status: state.active ? "pending" : "",
        message: state.message || "",
        tone: state.tone === "warn" ? "danger" : null,
      });
    },
  });
  return { ok: true };
}

/** cline-free / cline-pass 走设备码（旧 data-cline-start → startClineDevice）
 *  @param {Function|null} onCodeReady 每次状态变化（拿到码/进度更新）时回调 —— 不做成功通知
 *  @param {Function|null} onSuccess   **仅登录成功**时回调（与 FLOW_MODULES 的 onSuccess 同语义）
 */
export async function startClineLogin(provider, onCodeReady, onSuccess) {
  const mod = await import("../components/cline-login.js");

  /**
   * ★ 2026-11-14 修「cline 卡在新弹层里是静止的」（审计 P1-2，方案②：镜像，不迁流程归属）
   *
   * 问题：设备码卡由 `loginStateOf(provider)` 驱动渲染，而 cline 的状态只在组件自己的
   *   flows Map 里；它写状态行用的是旧锚点 `[data-cline-provider][data-cline-status]`，
   *   新设备码卡不产出这两个锚点 → `setStatus` 静默退出 →
   *   卡上永远看不到设备码 / 授权链接 / 进度（点完「获取设备码」像没反应）。
   *
   * 做法：在组件每次 `onRerender` 时读一次它的状态并**镜像**进登录状态。
   *   ① 只镜像 pending 态（成功态由下面的 onSuccess 直写，见注释）；
   *   ② 成功态不被中途镜像覆盖（组件成功时 state.stopped 已为 true，双保险）；
   *   ③ 流程归属不变：请求、轮询、停止全在组件里，这里只是一份只读副本。
   */
  const mirror = () => {
    const st = mod.clineDeviceStateOf?.(provider);
    if (!st || st.stopped) return;
    if ((logins.get(provider) || {}).status === "success") return;
    setLogin(provider, {
      status: "pending",
      message: st.message || "",
      userCode: st.userCode || "",
      verificationUri: st.verificationUri || "",
      verificationUriComplete: st.verificationUriComplete || "",
      // 步骤条：拿到码 = 第 1 步完成（buildDeviceCode 用 stepList(flow.step ?? 0)）
      step: st.userCode ? 1 : 0,
    });
  };

  await mod.startClineDevice(
    provider,
    () => { mirror(); onCodeReady?.(); onRefresh?.(); },
    () => {
      // ★ 必须绕过 setLogin：它的 status==="success" 分支会把整张卡重置回初始态
      //   （清掉 userCode / step / tone），用户刚登录成功却看到卡「弹回未登录的样子」。
      //   这里走直写 + 通知，与 completeCpaCallback / SSE 成功路径同一写法。
      //   toast 由组件自己发（cline-login.js 里已有「Cline 账号已加入账号池」），不重复。
      logins.set(provider, {
        ...(logins.get(provider) || {}),
        status: "success",
        message: "登录成功，账号已保存",
        step: 2,
        tone: "success",
      });
      onStateChange?.(provider, logins.get(provider));
      // 成功通知交给调用方（弹层会刷新列表 + 自动关闭；与 FLOW_MODULES 的 onSuccess 同语义）
      onSuccess?.();
    },
  );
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
    // ★ sent: true 让卡片的「第一步/第二步」主次随之切换：
    //   buildLoomy 用 flow.sent 决定「发送验证码」与「验证并登录」谁是主按钮。
    //   不写这个标记的话，卡上永远是「发送」为主、「验证」为次 ——
    //   用户发完码后反而找不到该点的按钮（占位提示：这也是「看不到获取验证码按钮」的另一半）。
    setLogin("loomy", { status: "pending", message: "验证码已发送", msgid: data.msgid, phone, sent: true });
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
/**
 * 切换 kimiwork 卡的登录模式（qr / sms）。
 *
 * ★ 登录状态里必须留下 mode：setLogin 走的是「合并补丁」，
 *   弹层每次 onState 重渲染都读 loginStateOf(provider).mode。
 *   只切 DOM 不落状态的话，下一次轮询/状态更新就会把卡片弹回扫码态。
 *   status/message 一并清空：换模式后旧的「等待扫码…」不该留在短信卡上。
 *
 * ★ 审计 P1-3①：切到 sms 必须**停掉扫码轮询**。
 *   qr 的 pollLogin 每 2s 打一次 /kimiwork/qr/:flowId，用户在短信卡上等验证码时
 *   它还在跑；一旦扫码那侧的会话过期，轮询抛错会把整个 kimiwork 置成 failed，
 *   用户正在填的短信表单突然报「二维码已过期」。切模式即停表。
 */
export function setKimiworkMode(provider = "kimiwork", mode = "qr") {
  const current = logins.get(provider) || {};
  const next = mode === "sms" ? "sms" : "qr";
  if (current.mode === next) return;
  if (next === "sms") {
    // 停掉扫码轮询定时器（不动 loginTabs：那里可能还开着授权标签页）
    // ★ 同时作废代际：只 clearTimeout 挡不住「已经在飞行中」的那次请求，
    //   它落地后仍会 setLogin 把「等待扫码…」写回短信卡上。
    bumpPollSeq(provider);
    if (loginTimers.has(provider)) {
      clearTimeout(loginTimers.get(provider));
      loginTimers.delete(provider);
    }
    // 记下原 qr 流程，切回 qr 时还能续用（用户可能只是想比较两种方式）
    logins.set(provider, {
      mode: next,
      status: "",
      message: "",
      qrUrl: current.qrUrl || null,
      qrText: current.qrText || null,
      flowId: current.flowId || null,
      // 短信模式的输入草稿由弹层 DOM 负责，这里只保留已发送的手机号
      phone: current.phone || "",
    });
  } else {
    // ★ 切回 qr：兑现上面「切到 sms 时保留原 qr 流程、切回可续用」的注释（审计 P3-N3）。
    //   切走时 qrUrl/qrText/flowId 是留在状态里的，但原来 else 分支只写了 mode，
    //   等于是把它们扔在原地不认领 —— 卡仍显示空占位符，等于续用承诺没实现。
    logins.set(provider, {
      mode: next,
      status: "",
      message: "",
      qrUrl: current.qrUrl || null,
      qrText: current.qrText || null,
      flowId: current.flowId || null,
      phone: current.phone || "",
    });
    // 有未过期的 qr 流程就恢复轮询，否则用户看到二维码但状态不再推进
    if (current.flowId && current.qrUrl) pollLogin(provider, current.flowId);
  }
  onStateChange?.(provider, logins.get(provider));
}

/**
 * kuku 的两模式（扫码 / 短信）切换（登录修复批 L4）。
 *
 * 与 setKimiworkMode 同一套语义：把 mode 落进登录状态 → 整卡按新 mode 重渲染。
 * 与 kimiwork 不同的是，kuku 的扫码流程归 baidu-qr.js 自己的 flows Map 管，
 * 所以这里**不碰它的定时器** —— 切到短信只是换一张 pane，回来时扫码流程还在。
 */
export function setKukuMode(provider = "kuku", mode = "qr") {
  const next = mode === "sms" ? "sms" : "qr";
  const current = logins.get(provider) || {};
  if (current.mode === next) return;
  logins.set(provider, { ...current, mode: next });
  onStateChange?.(provider, logins.get(provider));
}

export async function startKimiworkQr() {
  try {
    // mode: "qr" 显式写死：从短信 tab 点回扫码时，卡片的双模式渲染要靠它选回扫码主体
    setLogin("kimiwork", { mode: "qr", status: "pending", message: "正在生成二维码…" });
    const data = await apiPost("/api/accounts/kimiwork/qr/start", { relayId: currentLoginRelayId() });
    // ★ 审计 P1-3③：请求在飞的时候用户可能已经切到「短信验证」tab。
    //   若此时无条件把 mode 写回 "qr"，刚切过去的短信表单会被弹回扫码卡。
    //   这里先看当前 mode —— 已经切到 sms 就静默丢弃这次响应（不落状态、不轮询）。
    if ((logins.get("kimiwork") || {}).mode === "sms") return { ok: false, discarded: true };
    if (!data?.qrUrl && !data?.flowId) {
      throw new Error("二维码生成失败：上游未返回 flowId");
    }
    setLogin("kimiwork", {
      mode: "qr",
      status: "pending",
      message: data.qrUrl ? "等待扫码…" : "请用二维码内容手动生成（上游未返回图片）",
      qrUrl: data.qrUrl || null,
      qrText: data.qrText || null,
      flowId: data.flowId,
    });
    if (data.flowId) pollLogin("kimiwork", data.flowId);
    return { ok: true };
  } catch (err) {
    // 同上：失败也只在仍处于扫码模式时落到 UI，避免污染短信卡
    if ((logins.get("kimiwork") || {}).mode === "sms") return { ok: false, discarded: true };
    setLogin("kimiwork", { mode: "qr", status: "failed", message: errorMessage(err), tone: "danger" });
    toast.error(errorMessage(err));
    return { ok: false };
  }
}

/**
 * 豆包工作模式：扫码登录（Passport get_qrcode → check_qrconnect 轮询）。
 *
 * 与 kimiwork 扫码同一套机制：后端 start 建 flow 并拿到 base64 二维码，
 * 服务端后台轮询，confirmed 时把 Set-Cookie 拼成 Cookie 入库；
 * 前端只渲染二维码 + 读轮询结果（pollLogin + 代际守卫）。
 *
 * ★ 上游一张码只活 60 秒（实测 expire_time = 请求时刻 + 60）：start 时把 expiresAt 存进
 *   状态给卡片做倒计时；过期后由**网关自动换新码**并在轮询里回传新 qrUrl（见 pollLogin）。
 * ★ 这条链路出码/轮询都不要求签名（本轮逐端点实测 error_code=0）；上游若真在确认环节
 *   拒绝，后端会把「改用 Cookie 导入」写进 message，这里原样透出。
 */
export async function startDoubaoWorkQr() {
  try {
    setLogin("doubao-work", { status: "pending", message: "正在生成二维码…", qrUrl: null });
    const data = await apiPost("/api/accounts/doubao-work/qr/start", { relayId: currentLoginRelayId() });
    if (!data?.flowId) throw new Error("二维码生成失败：未返回 flowId");
    setLogin("doubao-work", {
      status: "pending",
      message: data.qrUrl ? "用手机 App 扫码，然后在手机上确认" : "上游未返回二维码图片，请改用 Cookie 导入",
      qrUrl: data.qrUrl || null,
      expiresAt: data.expiresAt || null,
      flowId: data.flowId,
    });
    pollLogin("doubao-work", data.flowId);
    return { ok: true };
  } catch (err) {
    setLogin("doubao-work", { status: "failed", message: errorMessage(err), tone: "danger" });
    toast.error(errorMessage(err));
    return { ok: false };
  }
}

/**
 * 「发送验证码」in-flight 守卫（2026-11-24）。
 * 人机校验要等用户拖滑块（最长 3 分钟），期间「重新发送验证码」按钮仍可点 ——
 * 连点会起第二个 verify()：桥内部只有一个 waiter，后者会顶掉前者，
 * 第一次的 Promise 永远不 resolve（挂到超时），而发码请求可能发两次。
 */
let kimiworkSending = false;

export async function sendKimiworkSms(ctx) {
  if (kimiworkSending) return { ok: false };
  const dom = ctx.dom;
  const card = dom.get("[data-provider=\"kimiwork\"]");
  const phone = dom.value(dom.get("#kimiwork-phone", card)).trim();
  if (!phone) { toast.error("请输入手机号"); return { ok: false }; }
  kimiworkSending = true;
  try {
    /**
     * ★ 2026-11-24：接回易盾校验（原样自 940ade4 的旧实现）。
     *   C3 迁移删旧 accounts.js 时把桥弄丢了 —— 这里只剩 { phone } 一个字段，
     *   validate 永远为空，上游恒回 20101 REASON_ACCOUNT_CAPTCHA_VERIFY_FAILED。
     *   流程：先过人机校验（无感直过；被风控时滑块就地弹出），拿到 validate 再发码。
     *   校验失败/超时 → 直接返回，不发请求（发了也只会被上游拒，还白耗一次发码额度）。
     */
    setLogin("kimiwork", { mode: "sms", status: "pending", message: "正在通过人机校验（被风控时会弹滑块）…", flowId: null });
    const { ensureKimiworkCaptcha, KIMIWORK_CAPTCHA_ID } = await import("../components/kimiwork-captcha.js");
    const captcha = await ensureKimiworkCaptcha();
    const v = await captcha.verify((msg) => {
      setLogin("kimiwork", { mode: "sms", status: "pending", message: msg, flowId: null });
    });
    if (!v.ok) {
      setLogin("kimiwork", { mode: "sms", status: "failed", message: v.message });
      toast.error(v.message || "人机校验未通过");
      return { ok: false };
    }
    await apiPost("/api/accounts/kimiwork/sms/send", {
      phone,
      captcha: { captcha_id: KIMIWORK_CAPTCHA_ID, validate: v.validate, gen_time: v.genTime },
      relayId: currentLoginRelayId(),
    });
    // sent: true → buildKimiwork 把「验证并登录」升为主按钮、「重新发送」降为次（同 loomy）
    setLogin("kimiwork", { mode: "sms", status: "pending", message: "验证码已发送，请填写后登录", phone, sent: true });
    toast.success("验证码已发送");
    return { ok: true };
  } catch (err) {
    setLogin("kimiwork", { mode: "sms", status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
    return { ok: false };
  } finally {
    kimiworkSending = false;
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
      // ★ sent: true 是**必需**的：buildSmsOtp 只在 flow.sent 为真时才渲染
      //   「验证码」输入框与「验证并登录」按钮。旧实现不写这个标记 →
      //   用户发完验证码后卡上仍然只有「发送验证码」，**永远无法完成登录**
      //   （表现为「点了没反应」）。冒烟脚本 ⑥ 抓到的 #museweb-code 缺失即此。
      sent: true,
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
    // ★ sent: true 必需，理由同 sendMusewebOtp：buildSmsOtp 的验证码输入框与
    //   「验证并登录」按钮都由 flow.sent 门控，不写这个标记就永远只显示「发送验证码」。
    setLogin("autoclaw-cn", { status: "pending", message: "验证码已发送", phone, deviceId: res.deviceId, sent: true });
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
      // ★ 设备码渠道（grok / kimicode / muse / cline）需要「打开授权页」链接，
      //   buildDeviceCode 读的是 flow.verificationUri / verificationUriComplete。
      //   原先这里没落这两个字段 → 设备码卡只有一串码，没有可点的授权页。
      ...(data.verificationUri ? { verificationUri: data.verificationUri } : {}),
      ...(data.verificationUriComplete ? { verificationUriComplete: data.verificationUriComplete } : {}),
      ...(data.expiresIn ? { expiresIn: data.expiresIn } : {}),
      ...(["codex", "claude", "grok", "kimicode", "muse", "devin"].includes(provider)
        ? { relayId: currentLoginRelayId() }
        : {}),
      serverWindow: provider === "dumate",
      message: provider === "dumate"
        // ★ 登录修复批 L6：文案如实 —— 窗口在服务器上，没有 SSH+VNC 看不见；
        //   并明确指向「粘贴 Cookie」。卡上还有「关闭服务器上的登录窗口」。
        ? "登录窗口已在服务器上打开，需要 SSH 隧道 + VNC 才能操作；大多数情况请改用「粘贴 Cookie」导入。完成后会自动入池，也可点「关闭服务器上的登录窗口」结束。"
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
                : provider === "qwenwork"
                  ? "在浏览器完成千问办公登录，网关后台自动轮询入池…"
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

/**
 * CPA 粘贴式渠道（codex / claude / devin）用回调链接完成登录。
 *
 * ★ 审计 P2-5：这三家的卡上「用回调链接完成」是主 CTA，但 dispatch 的 OAuth 分支
 *   只认 login-start，`login-complete` 没有落点 —— 点了等于重开登录页。
 *   后端其实早就备好了 `POST /api/accounts/cpa/complete { provider, flowId, callbackUrl }`
 *   （server/api/remote-login.js cpaCompleteHandler，只收这三家），
 *   这里把它接上：读 #oauth-callback-<provider>，带上 start 阶段拿到的 flowId。
 *
 * @param {string} provider codex | claude | devin
 * @param {{dom: object}} ctx 适配后的 DOM 访问器
 */
export async function completeCpaCallback(provider, ctx) {
  const state = logins.get(provider) || {};
  const callbackUrl = String(ctx?.dom?.value?.(ctx.dom.get(`#oauth-callback-${provider}`)) || "").trim();
  if (!callbackUrl) {
    toast.error("请粘贴回调链接或授权码");
    return { ok: false };
  }
  if (!state.flowId) {
    // flowId 是 start 阶段建的；缺失说明用户没先点「打开授权页」，或页面刷新过
    toast.error("登录流程已失效，请先重新点「打开授权页」");
    return { ok: false };
  }
  setLogin(provider, { status: "pending", message: "正在用回调链接换取凭据…" });
  try {
    const data = await apiPost("/api/accounts/cpa/complete", {
      provider,
      flowId: state.flowId,
      callbackUrl,
      relayId: currentLoginRelayId(),
    });
    const account = data?.account;
    logins.set(provider, { ...(logins.get(provider) || {}), status: "success", message: "登录成功，账号已保存", step: 2, tone: "success" });
    onStateChange?.(provider, logins.get(provider));
    toast.success("登录成功");
    await onRefresh?.();
    return { ok: true, account };
  } catch (err) {
    setLogin(provider, { status: "failed", message: errorMessage(err), tone: "danger" });
    toast.error(errorMessage(err));
    return { ok: false };
  }
}

/**
 * 取消某 provider 的进行中登录（审计 P3-N4）。
 *
 * 与 stopProviderLogin 的区别：那个是「弹层关闭时清理」（只停定时器 + 关标签页，
 * 不动登录状态）；这里要的是用户主动点「取消」——必须把卡片状态也复位，
 * 否则用户取消了却看到卡上还挂着设备码 / 二维码 / 「等待授权…」。
 *
 * 实现上复用 setLogin 的 success 重置分支：那条路径会把 authUrl / flowId / qrUrl /
 * userCode / tone / step 一次性清空并通知重渲染，正是「回到初始态」需要的动作。
 * （status 传 "success" 只是借它的清空语义，不产生任何成功提示 —— 本函数不发 toast，
 *   提示交给调用方，避免「取消」却弹出「登录成功」。）
 */
export function cancelProviderLogin(provider) {
  stopProviderLogin(provider);
  // 取消 = 用户主动放弃这次登录：持久化条目也要清（F6），否则刷新后
  // 卡片仍显示「已开页」的旧链接行，用户以为流程还在。
  clearPersistedLoginFlow(provider);
  // cline 的设备码状态归 components/cline-login.js 自持（不在本模块的 logins Map 里），
  // 必须调它自己的 stop 才会清掉定时器与设备码状态。动态 import 避免
  // 顶层引入旧组件造成循环依赖（startClineLogin 也是这么做的）。
  if (provider === "cline-free" || provider === "cline-pass") {
    import("../components/cline-login.js")
      .then((mod) => mod.stopClineDeviceLogin?.(provider))
      .catch(() => { /* 组件未加载时忽略 */ });
  }
  const current = logins.get(provider);
  if (!current) return;
  logins.set(provider, {
    ...(current.mode ? { mode: current.mode } : {}),
    status: "",
    message: "",
    authUrl: null,
    flowId: null,
    qrUrl: null,
    qrText: null,
    userCode: null,
    verificationUri: null,
    verificationUriComplete: null,
    phone: null,
    tone: null,
    step: null,
    reloginFor: null,
    // 同 setLogin 的成功态清理：取消也要复位 TeleAgent 两步流程的字段，
    // 否则取消后重开卡片仍显示陈旧的第二步
    needAuthorize: false,
    authorizeUrl: null,
  });
  onStateChange?.(provider, logins.get(provider));
}

/**
 * 轮询代际号：provider → 当前有效轮询的序号。
 *
 * ★ 审计 P3-N5：await 之后写状态是典型的「过期响应踩新状态」来源。
 *   场景：用户点取消/重新发起/切 tab 后，上一次 pollLogin 已有一次请求在飞行中，
 *   它落地时会照旧 setLogin，把刚重置的卡片又写回「等待授权…」甚至「失败」。
 *   原实现只给 kimiwork 打了个 mode 特例，现在是通用机制：
 *     · 每次 pollLogin 开头 ++seq 并把本次序号闭包进 tick
 *     · stopProviderLogin / cancelProviderLogin / 新一代轮询都会 ++seq
 *     · tick 在 await 之后比对 seq，不一致就直接退出（不写状态、不续排）
 */
function bumpPollSeq(provider) {
  const next = (pollSeq.get(provider) || 0) + 1;
  pollSeq.set(provider, next);
  return next;
}

/** 该 provider 当前轮询是否仍然有效（供内部 tick 与外部调试使用） */
function pollAlive(provider, seq) {
  return (pollSeq.get(provider) || 0) === seq;
}

/**
 * 切换 loomy 卡的登录模式（password / sms / wechat）。
 *
 * ★ 与 setKimiworkMode 同一套路，原因也相同：buildLoomy 是按 `flow.mode`
 *   渲染**互斥 pane** 的（三个 pane 各自 hidden），而 wire 里 monkeycode/orcaterm
 *   那套「只 toggle DOM 的 is-on / hidden」对 loomy 卡匹配不到（它没有
 *   data-mc-provider / data-orca-card 外壳）→ 用户点 tab 完全没反应。
 *   ★ 而且不能只补 DOM 切换：登录状态一旦更新（发完验证码 → setLogin），
 *   弹层会整卡重渲染，`flow.mode` 没落状态就会**弹回默认的 password pane**，
 *   用户刚点的「短信验证码」自己跳回去了。所以 mode 必须写进登录状态。
 */
export function setLoomyMode(provider = "loomy", mode = "password") {
  const current = logins.get(provider) || {};
  const next = ["password", "sms", "wechat"].includes(String(mode)) ? String(mode) : "password";
  if (current.mode === next) return;
  // 只改 mode：状态行/已填内容不动（切 tab 不该清掉「验证码已发送」这类提示的上下文）
  logins.set(provider, { ...current, mode: next });
  onStateChange?.(provider, logins.get(provider));
}

/** 轮询登录状态（旧 L2699-2750 逐字搬） */
export function pollLogin(provider, flowId, web = false, { intervalMs = 2000 } = {}) {
  if (loginTimers.has(provider)) clearTimeout(loginTimers.get(provider));
  // ★ 新一代轮询作废上一代：上一代飞行中的响应落地时会被 pollAlive 挡掉
  const seq = bumpPollSeq(provider);
  const tick = async () => {
    try {
      const path = pollPathOf(provider, flowId, web);
      const data = await apiGet(path);
      // ★ 审计 P3-N5 通用守卫（合并原 kimiwork mode 特例）：
      //   ① 该 provider 的轮询已被取消 / 被新一代取代 → 退出
      //   ② kimiwork 切到短信 tab → 退出（此时状态归短信表单，不能被扫码轮询改写）
      //   任一成立都直接返回：不写状态、不续排定时器。
      if (!pollAlive(provider, seq)) return;
      if (provider === "kimiwork" && (logins.get(provider) || {}).mode === "sms") return;
      if (data.status === "success") {
        loginTabs.delete(provider);
        // ★ 扫码卡成功后**不能走 setLogin**：它的 status==="success" 分支会把整张卡重置回
        //   初始态（清掉 qrUrl / message / tone），用户扫完确认却只看到卡「弹回未登录的样子」，
        //   只能靠 3 秒 toast 猜结果 —— 这也是「扫码登录不行」的观感来源之一。
        //   这里改走直写 + 通知（与 SSE / cline 成功路径同一写法）。
        if (QR_POLL_PROVIDERS.has(provider)) {
          logins.set(provider, {
            ...(logins.get(provider) || {}),
            status: "success",
            message: data.message || "登录成功，账号已保存",
            tone: "success",
          });
          onStateChange?.(provider, logins.get(provider));
        } else {
          setLogin(provider, { status: "success", message: data.message || "登录成功，账号已保存" });
        }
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
      // ★ 后端给 message 就用它（扫码流程会回「等待扫码 / 已扫码待确认」）；
      //   原来无条件写死「等待浏览器授权…」，扫码型渠道会一直显示一个与
      //   实际动作不符的文案，看起来像卡在浏览器授权那一步。
      //   ★ 不能把 qrUrl 一起清掉：轮询只更新文案，二维码必须留在卡上。
      //   ★ 网关过期后会自动换新码并把新图放在 data.qrUrl 里 —— 必须写进状态，
      //     否则用户手里那张**已失效**的码会一直挂在卡上（扫了必然失败）；
      //     expiresAt 供卡片显示倒计时。
      const pendingPatch = { status: "pending", message: data.message || "等待浏览器授权…", flowId };
      if (data.qrUrl) pendingPatch.qrUrl = data.qrUrl;
      if (data.expiresAt) pendingPatch.expiresAt = data.expiresAt;
      setLogin(provider, pendingPatch);
      // 续排前再验一次：await 期间可能已被取消（否则取消后定时器又活过来）
      if (!pollAlive(provider, seq)) return;
      loginTimers.set(provider, setTimeout(tick, intervalMs));
    } catch (err) {
      // ★ 取消后的失败不该弹 toast：用户主动取消，再报「登录失败」是噪音
      if (!pollAlive(provider, seq)) return;
      loginTabs.delete(provider);
      setLogin(provider, { status: "failed", message: errorMessage(err) });
      toast.error(errorMessage(err));
    }
  };
  loginTimers.set(provider, setTimeout(tick, intervalMs));
}

/** 停止轮询并清状态（弹层关闭时调用，避免定时器泄漏） */
export function stopProviderLogin(provider) {
  // ★ 作废在飞的轮询（审计 P3-N5）：不然清掉定时器后，
  //   刚好落地的那次响应还会 setLogin 把状态写回来。
  bumpPollSeq(provider);
  if (loginTimers.has(provider)) {
    clearTimeout(loginTimers.get(provider));
    loginTimers.delete(provider);
  }
  const win = loginTabs.get(provider);
  closePendingLoginTab(provider, win);
  /**
   * ★ 返工 P1-1 ④：弹层关闭 / 切渠道都会走到这里（`auth-modal-wire.js` 的
   *   `stopActiveLogin()` → `stopProviderLogin` / `cancelProviderLogin`）。
   *   旧 EventSource 版靠 `onerror` 的 `close()` 兜底；fetch 版会一直重连，
   *   切页后还在每秒打已鉴权的接口 —— 所以「停登录」必须显式收掉 OAuth 订阅。
   */
  abortOauthSub(provider);
}

/** 该 provider 是否由本模块负责（供 acceptance 脚本查「登录可用」） */
export function handlesProvider(provider) {
  return Boolean(START_ENDPOINTS[provider]);
}

/**
 * 关闭「服务器上的登录窗口」（登录修复批 L6）。
 *
 * ── 为什么需要
 *   DuMate 的「浏览器登录」把受控浏览器开在**服务器**上（Playwright）。
 *   此前卡片发起后只留一句「请用 SSH 隧道 + VNC…」，没有任何取消入口 ——
 *   服务器上的窗口要等 5 分钟超时才退出，没有 VNC 的用户连看都看不见。
 *
 * ── 做法
 *   调 POST /api/accounts/dumate/cancel（服务端关浏览器 context + 清临时
 *   profile，与轮询器同一清理函数），成功后把卡片复位回初始态。
 *   flowId 从登录状态取；没有 flowId（页面刷新过）也照样请求一次服务端全量
 *   清理没有意义，所以此时只复位卡片并提示重新发起。
 *
 * @returns {Promise<{ok:boolean, message:string}>}
 */
export async function cancelDumateWindow(provider = "dumate", deps = {}) {
  // deps.apiPost 仅测试注入（默认就是真实的 apiPost）——这样「有没有真的请求服务端」
  // 能被行为断言，而不是靠读源码字符串（审查 P2-5）。
  const post = typeof deps.apiPost === "function" ? deps.apiPost : apiPost;
  const state = logins.get(provider) || {};
  const flowId = String(state.flowId || "").trim();
  stopProviderLogin(provider);
  if (flowId) {
    try {
      await post("/api/accounts/dumate/cancel", { flowId });
    } catch (err) {
      // 取消失败不把卡片卡在「进行中」：状态照样复位，但如实告诉用户可能仍开着
      setLogin(provider, { status: "", message: "", authUrl: null, flowId: null, serverWindow: false });
      onStateChange?.(provider, logins.get(provider));
      (deps.toast?.error || toast.error)(err?.message || "关闭服务器上的登录窗口失败，可能仍开着");
      return { ok: false, message: err?.message || "关闭服务器上的登录窗口失败" };
    }
  }
  clearPersistedLoginFlow(provider);
  setLogin(provider, { status: "", message: "", authUrl: null, flowId: null, serverWindow: false });
  onStateChange?.(provider, logins.get(provider));
  (deps.toast?.success || toast.success)("已关闭服务器上的登录窗口");
  return { ok: true, message: "已关闭服务器上的登录窗口" };
}
