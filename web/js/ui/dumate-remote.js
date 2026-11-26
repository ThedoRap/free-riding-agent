/**
 * DuMate 卡 ↔「网页内登录（远程浏览器）」的接缝（登录体验批 W）。
 *
 * ── 为什么单独一个模块
 *   W1 的四件事（能力判定 → 卡上默认标签页 → 点「开始登录」开远程面板 → 面板与
 *   登录弹层的焦点 / 生命周期对接）里，只有「拼 HTML」属于 auth-builders，
 *   其余都是**状态与副作用**：查能力、写登录状态、开 / 关远程面板、统一成功收尾。
 *   把它们放在这里，是为了能被 tests/ 用**注入的假依赖**直接驱动（断言行为，
 *   而不是 grep 源码字符串），wire 只做接线（传真实依赖）。
 *
 * ── 三条不变量
 *   ① 能力不明（没查过 / 查询失败）时**永不显示**「网页内登录」标签页，
 *      并默认选中「粘贴 Cookie」—— 它是这台服务器上永远可用的一条路。
 *   ② 远程面板是**叠在登录弹层之上**的另一层（components/modal.js 的弹层栈），
 *      所以 Esc 只关最上面那层；登录弹层被程序化关闭时，必须同时
 *      `closeRemotePanel({ cancel: true })`，否则服务器上的浏览器会话变成孤儿
 *      （要等 5~10 分钟 TTL 才自己退出）。
 *   ③ 成功收尾只有一条：`onLogin(account, provider)`（刷新列表 / 写回重登标记）
 *      + `closeModal()` —— 与 auth-modal-wire.js 里 FLOW_MODULES 的 onSuccess
 *      逐字同语义，不另写一套。
 */

/** readiness.code → 卡上那行 12px 灰字（任务书 W1-2 的四种文案）。 */
export const REMOTE_REASON_TEXT = Object.freeze({
  disabled_by_admin: "管理员已关闭网页内登录",
  browser_missing: "服务器上没有安装浏览器",
  no_display: "服务器上没有虚拟显示",
  unknown: "服务器暂不支持网页内登录",
});

/** 卡上「开始登录」按钮的锚点（关闭远程面板后要把焦点还给它的那一个）。 */
export const REMOTE_START_ACT = "remote-login-start";

/** 能力可用？只有字面 true 才算可用（"true" / 1 都不算，避免把误传当真）。 */
export function remoteAvailable(readiness) {
  return Boolean(readiness && typeof readiness === "object" && readiness.ok === true);
}

/**
 * 能力的三种状态（卡片渲染唯一的状态判别入口）。
 *
 *   "pending"     —— 还没查到（readiness === null）：服务器**可能**支持，正在确认
 *   "ready"       —— ok === true
 *   "unavailable" —— 查到了但不可用（含查询失败归一出来的 unknown）
 *
 * ★ 为什么必须把「还没查到」单独拎出来（P1 的根因）
 *   旧实现把「没查到」和「不可用」混成一种（都当 cookie），于是能力到手时卡片要
 *   从 cookie 页翻到 web 页 —— 那是一次**换视图**：cookie 输入框随旧 DOM 销毁，
 *   用户已经粘进去的 Cookie 丢了、焦点也掉到 body。
 *   现在「没查到」渲染成第三页的**待定态**（主按钮禁用），user 任何时刻都在某一页上，
 *   结果到手只做同页启用 / 撤页，**从不把页从他的脚下抽走**。
 */
export function remoteStatusOf(readiness) {
  if (readiness === null || readiness === undefined) return "pending";
  if (readiness && typeof readiness === "object" && readiness.ok === true) return "ready";
  return "unavailable";
}

/**
 * 不可用时卡上那行原因；可用 / 还没查过时返回 null（不写任何话）。
 *
 * 「还没查过」与「查失败」必须分开：前者一渲染就写「不支持」会污名化一台
 * 其实可用的服务器（查询在毫秒级完成，中间态留白即可）；后者由
 * ensureRemoteReadiness() 归一成 `{ ok:false, code:"unknown" }` —— 那时才会
 * 真的显示「服务器暂不支持网页内登录」。
 */
export function remoteReasonOf(readiness) {
  if (!readiness || typeof readiness !== "object") return null;
  if (readiness.ok === true) return null;
  const code = String(readiness.code || "").trim();
  return REMOTE_REASON_TEXT[code] || REMOTE_REASON_TEXT.unknown;
}

/** 卡上的标签页（不可用时没有「网页内登录」这一页）。顺序即「主路径优先」。 */
export const REMOTE_TABS = Object.freeze({
  web: "网页内登录",
  cookie: "粘贴 Cookie",
  advanced: "高级方式（服务器浏览器）",
});

/**
 * 标签页列表。
 *
 * ★ 「还没查到」也要渲染「网页内登录」这一页（P1 的修法）：它显示成待定态，
 *   这样能力到手时卡片**不换视图**，用户不会在查询途中被从正在填的那一页掀下去。
 *   只有确定不可用时才把这一页撤掉（那时用户停在待定页上，没有可丢的输入）。
 */
export function remoteTabsOf(readiness) {
  const ids = remoteStatusOf(readiness) === "unavailable"
    ? ["cookie", "advanced"]
    : ["web", "cookie", "advanced"];
  return ids.map((id) => [id, REMOTE_TABS[id]]);
}

/** 把 flow.mode 归一成三个合法值；L 批两页卡的 "browser" 视为「高级方式」。 */
function modeOf(raw) {
  const value = String(raw || "");
  if (value === "web" || value === "cookie" || value === "advanced") return value;
  if (value === "browser") return "advanced";
  return "";
}

/**
 * 当前应渲染哪一页。
 *
 * 优先级（每条都有明确理由）：
 *   ① 用户显式选过（flow.mode）→ 尊重选择。切 tab 之后被下一次重渲染弹回去
 *      是这张卡最容易复发的老毛病（kimiwork / loomy 都踩过）。
 *   ② 服务器上的旧「受控浏览器窗口」正开着（L6 的 serverWindow / pending）→ 落到
 *      「高级方式」：那一页才有「关闭服务器上的登录窗口」。否则用户会同时看不到
 *      窗口、也找不到关它的按钮（L6 修的正是这个）。
 *   ③ 没选过 → 跟着能力走：确定不可用 → 粘贴 Cookie；**还没查到 / 可用** → 网页内登录
 *      （还没查到的那一页是待定态，见 remoteStatusOf 的说明）。
 *
 * ★ 「显式选了 web 但能力确定不可用」要落回 cookie：那页没有渲染出来（没有对应
 *   tab），留在 web 就是一张没有任何标签页对齐的空卡。
 */
export function remoteEntryMode(flow = {}, readiness) {
  const status = remoteStatusOf(readiness);
  const explicit = modeOf(flow.mode);
  if (explicit === "web" && status === "unavailable") return "cookie";
  if (explicit) return explicit;
  if (flow.serverWindow === true || flow.status === "pending") return "advanced";
  return status === "unavailable" ? "cookie" : "web";
}

// ── 副作用（注入依赖，便于测试） ──────────────────────────────────────────

/** 默认的「焦点还给开始按钮」：重绘后按钮是新实例，必须重新查一次。 */
function focusStartButton() {
  try {
    const el = document.querySelector(`[data-act="${REMOTE_START_ACT}"]`);
    if (el && typeof el.focus === "function") el.focus({ preventScroll: true });
    return el || null;
  } catch {
    return null;
  }
}

async function resolveDeps(deps = {}) {
  const resolved = { ...deps };
  if (!resolved.patch) {
    const { patchLoginState } = await import("../accounts/login-actions.js");
    resolved.patch = (patch) => patchLoginState("dumate", patch);
  }
  if (!resolved.closeModal) {
    const { closeModal } = await import("../components/modal.js");
    resolved.closeModal = closeModal;
  }
  if (!resolved.openRemoteLogin || !resolved.closeRemotePanel || !resolved.isRemotePanelOpen) {
    const mod = await import("../components/remote-login.js");
    resolved.openRemoteLogin = resolved.openRemoteLogin || mod.openRemoteLogin;
    resolved.closeRemotePanel = resolved.closeRemotePanel || mod.closeRemotePanel;
    resolved.isRemotePanelOpen = resolved.isRemotePanelOpen || mod.isRemotePanelOpen;
  }
  if (!resolved.focusStart) resolved.focusStart = focusStartButton;
  return resolved;
}

/**
 * 点「开始登录」：开远程面板，并把卡切到「登录进行中…」。
 *
 * 面板关闭（Esc / × / 卡上的「取消」/ 组件自身的失败退出）时 `onClosed` 把卡片
 * 复位并把焦点还回「开始登录」；登录成功时走统一收尾（与 wire 的 onSuccess 同语义）。
 *
 * @param {{provider?:string, label?:string, onLogin?:Function, deps?:object}} opts
 */
export async function startDumateRemoteLogin({ provider = "dumate", label = "DuMate", onLogin = null, deps = {} } = {}) {
  const d = await resolveDeps(deps);
  let settled = false;
  /**
   * 先把可能残存的旧面板收掉，再进入「进行中」。
   *
   * ★ 顺序有讲究：openRemoteLogin 开头自己也会 closeRemotePanel()，而旧面板的
   *   onClosed 会把卡片复位成 `remoteOpen: false` —— 如果先 patch 再走这条路，
   *   「进行中」会被旧回调立刻抹掉，卡片显示「开始登录」而面板其实开着
   *   （用户再点一次就是第二个会话）。所以先收旧面板、后落状态。
   */
  if (typeof d.isRemotePanelOpen === "function" && d.isRemotePanelOpen()) {
    d.closeRemotePanel({ cancel: true });
  }
  // 落状态再开面板：卡片立刻变「登录进行中…」并只剩一个取消入口。
  d.patch({ remoteOpen: true });
  try {
    await d.openRemoteLogin({
      provider,
      label,
      onSuccess: (account) => {
        settled = true;
        /**
         * ★ 只落 remoteOpen，不写 status / message / tone（审查 P2-6）。
         *   那三个字段走的是 setLogin 的 success 分支 —— 该分支会把它们**重置为空**
         *   （auth-builders 的成功卡那条路是刻意绕过 setLogin 直写的，dumate 这里
         *   弹层随即关闭、没有成功卡要渲染），所以写进去是死写，只会误导后人以为
         *   它在起作用。真正要做的只有两件：关掉「进行中」，把列表刷新交给 onLogin。
         *
         * ★ 也不再自己 toast（审查 P2-5）：成功提示由**面板组件**发一条
         *   （remote-login.js 的 handleState：「<渠道> 账号已加入账号池」），
         *   与其它渠道（baidu-sms / cline 等）的「组件发一条」口径一致。
         *   原来这里再补一条「登录成功，账号已保存」→ 用户连看两条。
         */
        d.patch({ remoteOpen: false });
        if (onLogin) onLogin(account, provider);
        d.closeModal();
      },
      onClosed: () => {
        // remote-login.js 在面板真正退出时回调（含用户取消、组件自身失败退出）
        if (settled) return;
        d.patch({ remoteOpen: false });
        // 重绘后按钮是新实例 → 必须重新查一次再聚焦（modal.js 记的 opener 已被销毁）
        d.focusStart?.();
      },
    });
    return { ok: true };
  } catch (err) {
    // openRemoteLogin 自己会 toast 失败；这里只保证卡片不留「进行中」
    d.patch({ remoteOpen: false });
    return { ok: false, message: err?.message || "无法打开登录面板" };
  }
}

/**
 * 卡上的「取消」：停在服务器上的浏览器会话 + 清理临时 profile。
 *
 * ★ 只复位**一次**状态，且焦点由「最后一次重绘之后」的那个调用方负责（审查 P2-1）。
 *   旧实现在 closeRemotePanel 之后**又** patch 一次 —— 那次重绘把 onClosed 刚设好的
 *   焦点连 DOM 一起换掉，restoreFocus 的键 `data-provider=dumate` 命中的第一个匹配是
 *   卡片壳 div（不可持焦）→ 焦点掉到 BODY。
 *
 *   现在：面板开着时只调 closeRemotePanel（组件在关闭过程中回调 onClosed，由它
 *   复位 + 聚焦）；面板不在时才自己复位 + 聚焦。两条路都只重绘一次。
 */
export async function cancelDumateRemoteLogin({ provider = "dumate", deps = {} } = {}) {
  const d = await resolveDeps(deps);
  const open = typeof d.isRemotePanelOpen === "function" ? d.isRemotePanelOpen() : false;
  if (open) {
    // onClosed（见上）会 patch({remoteOpen:false}) + focusStart；这里不再重复
    d.closeRemotePanel({ cancel: true });
    return { ok: true };
  }
  d.patch({ remoteOpen: false });
  d.focusStart?.();
  return { ok: true };
}

/**
 * 登录弹层被关闭时清理远程面板（W1-4 的「不留孤儿会话」）。
 *
 * 只在**当前就是 DuMate 卡**且面板确实开着时动手：别的渠道的登录弹层关闭
 * 不该碰它（虽然同一时刻只可能有一个面板，但少一个条件就多一条误伤路径）。
 */
export async function disposeRemotePanelOnModalClose({ provider = "", deps = {} } = {}) {
  if (provider !== "dumate") return { ok: false, reason: "not_dumate" };
  const d = await resolveDeps(deps);
  const open = typeof d.isRemotePanelOpen === "function" ? d.isRemotePanelOpen() : false;
  if (!open) return { ok: false, reason: "not_open" };
  d.closeRemotePanel({ cancel: true });
  d.patch({ remoteOpen: false });
  return { ok: true };
}
