/**
 * 弹层接线（C2b-2 commit 3）
 *
 * 三个入口：
 *   ① 点「添加账号」 → catalogHtml（渠道目录）
 *   ② 点渠道卡（data-act="pick-family"）→ authModalHtml（登录卡）
 *   ③ 点 provider tab（data-act="pick-provider"）→ 重渲染该 provider 的卡
 *   ④ 点 data-act="login-start" / "sms-send" / "login-complete" 等
 *      → 按 provider 分发到旧组件的流程函数（传 adapterDom）
 *   ⑤ 点 data-act="import-submit" → 导入流程
 *
 * ★ 关键设计
 *   · 弹层内容全量重建（每次切 provider 都重新 openModal 的内容）
 *     → 天然清掉上一张卡，不会串（隔离测试 t761 已证明作用域查询本来就隔离）
 *   · 流程函数传 adapterDom()，它只是 legacyDom + CLASS_MAP
 *     （选择器翻译已不需要 —— 卡直接带字面旧 data-*）
 *   · window.open 被拦截时给出可点链接（旧 paste-oauth 的既有行为，保持）
 */
import { openModal, closeModal, focusFirstIn } from "../components/modal.js";
import { catalogHtml, authModalHtml, defaultProviderOf } from "../ui/auth-modal.js";
import { providerMeta, FAMILIES } from "../data/channels.js";
import { adapterDom } from "../data/dom-compat.js";
import { toast } from "../toast.js";
import { apiPost } from "../core/api.js";
import {
  startProviderLogin, stopProviderLogin, loginStateOf, configureLoginActions,
  startOauthLogin, isOauthProvider, abortAllOauthSubscriptions,
  startBaiduLogin, startClineLogin,
  startLoomyPassword, sendLoomySmsCode, verifyLoomySmsCode, startLoomyWechat,
  startKimiworkQr, sendKimiworkSms, verifyKimiworkSms,
  startDoubaoWorkQr,
  sendAutoclawSms, verifyAutoclawSms,
  sendMusewebOtp, verifyMusewebOtp,
} from "../accounts/login-actions.js";
import { API_KEY_ONLY, KEYLESS_PROVIDERS } from "../data/channels.js";
import { COOKIE_IMPORT_PROVIDERS } from "./auth-modal.js";
import { syncModeDom } from "./auth-mode-dom.js";
// 登录修复批 L1：需要出海的渠道在卡片打开时自动选一条可用中继
import { resolveRelaySelection, applyRelaySelection, rememberManualPick, forgetManualPick } from "../components/relay-auto.js";
import { currentLoginRelayId, IMPORT_RELAY_SELECT_ID, LOGIN_RELAY_SELECT_ID, getLoginRelays } from "../components/login-ui.js";
// 组件级轮询的停止入口（stopActiveLogin 用）：
// 静态 import 而不是靠函数内的动态 mod —— 动态 import 的 mod 只在 dispatch 内可见
import { stopMonkeycodeWechat } from "../components/monkeycode-login.js";
import { stopBaiduQr } from "../components/baidu-qr.js";
// 静态 import 与上面两家同款：桥模块求值零副作用（shim / DOM 都在 ensureKimiworkCaptcha()
// 调用后才创建），其它渠道不付任何代价。abortKimiworkCaptcha 在桥未初始化时是 no-op。
import { abortKimiworkCaptcha } from "../components/kimiwork-captcha.js";
// 登录体验批 W：DuMate 卡的「网页内登录（远程浏览器）」
//   · remote-readiness.js —— 能力缓存（卡片同步渲染只读它，请求在这里踢一次）
//   · dumate-remote.js    —— 开 / 关远程面板、统一成功收尾、弹层关闭时的孤儿会话清理
import { ensureRemoteReadiness, remoteReadinessOf } from "./remote-readiness.js";
import {
  startDumateRemoteLogin, cancelDumateRemoteLogin, disposeRemotePanelOnModalClose,
} from "./dumate-remote.js";

// 7 个有真实流程的 provider 的流程函数（动态 import 避免循环依赖）
const FLOW_MODULES = {
  monkeycode: () => import("../components/monkeycode-login.js"),
  "monkeycode-intl": () => import("../components/monkeycode-login.js"),
  teleagent: () => import("../components/teleagent-login.js"),
  "autoclaw-global": () => import("../components/autoclaw-oauth.js"),
  "autoclaw-cn": () => import("../components/autoclaw-oauth.js"),
  officeace: () => import("../components/officeace-login.js"),
  orcaterm: () => import("../components/orcaterm-login.js"),
  accio: () => import("../components/paste-oauth.js"),
  "accio-cn": () => import("../components/paste-oauth.js"),
  antigravity: () => import("../components/paste-oauth.js"),
  codearts: () => import("../components/paste-oauth.js"),
  // ★ 2026-11-22：LobsterAI（有道）—— portal 登录 + 粘贴回调
  lobsterai: () => import("../components/lobsterai-login.js"),
  // ★ 2026-11-24：Capy（capy.ai）—— 浏览器登录 + 粘贴 Clerk __client cookie
  capy: () => import("../components/capy-login.js"),
  // ★ 2026-11-24：Amazon Quick（AWS sso-oidc）—— 三段式粘贴 PKCE
  amazonquick: () => import("../components/amazonquick-login.js"),
};

/** 弹层当前状态
 *  purpose："add"（添加账号目录已选渠道/直接打开）| "relogin"（账号行「重新登录」）
 *  —— 用于 authModalHtml 区分第二张卡的口径（重登时是「更新凭据」而非「添加」）。 */
const modalState = { family: null, provider: null, purpose: "add" };

/**
 * 重渲染前抓一遍卡内输入值，重渲染后回填。
 *
 * ★ 审计 P1-3②：onState 是「整块 innerHTML 替换」，任何一次状态推送都会把
 *   用户正在敲的内容清空 —— 典型场景：kimiwork 短信卡里手机号敲到一半，
 *   扫码轮询刚好回来一次 pending；或 CodeBuddy 粘贴回调链接时状态行刷新。
 *   这里只按 input/textarea 的 id 快照与回填，不改渲染结构，代价极低。
 */
function snapshotInputs(body) {
  const snap = {};
  for (const el of body.querySelectorAll("input[id], textarea[id], select[id]")) {
    snap[el.id] = el.value;
  }
  return snap;
}

function restoreInputs(body, snap) {
  // CSS.escape 不是所有内核都有（老 Edge / 部分 WebView）→ 缺失时退回按 id 线性匹配
  const byId = (id) => (typeof CSS !== "undefined" && CSS.escape
    ? body.querySelector(`#${CSS.escape(id)}`)
    : [...body.querySelectorAll("[id]")].find((el) => el.id === id) || null);
  for (const [id, value] of Object.entries(snap)) {
    if (!value) continue;
    const el = byId(id);
    // 只在当前为空时回填：不覆盖渲染时预填的值（如服务端回显的手机号）
    if (el && !el.value) el.value = value;
  }
}

/**
 * 当前登录卡弹层**自己的** overlay。
 *
 * ★ 为什么必须记住自己的 overlay，而不是每次现查：
 *   登录状态推送是**全局事件**（轮询 tick、任务刷新都会 setLogin → onState），
 *   而旧实现里 onState 用 `document.querySelector("#modal-root .modal-overlay")`
 *   取弹层 —— 那取到的是**当前任意打开的那个弹层**。
 *   于是用户只要开过一次登录弹层（modalState 停在最后用的渠道），
 *   之后打开的任何弹层（账号页的「编辑备注名」小弹层）都会被整块替换成登录卡内容。
 *   用户实测报过：「点『编辑』弹出来的却是 OpenDesign · 导入 API Key」。
 */
let authOverlay = null;

/**
 * 「列表刷新」通道（与「登录成功」语义**无关**，只负责让调用方重新拉账号列表）。
 *
 * ★ 2026-11-14 审计 P1-1：`login-actions` 有 8+ 处成功路径调 `await onRefresh?.()`
 *   （SSE 成功 274 / loomy 密码 335 / loomy 短信 378 / kimiwork 548 / museweb 607 /
 *    autoclaw-cn 651 / 轮询成功 892 / cline·kuku），但新 wire 从没配置过这个回调
 *   → 全是空操作 → **除 6 个 FLOW_MODULES 渠道外，登录成功后账号列表不刷新**
 *   （账号其实已存，用户得手点「刷新列表」才看得到）。
 *   这里把通道接上，只做「重新拉列表」：
 *     · 不带 toast —— 每处 onRefresh 之前都已写过成功态并发过 toast；
 *       而 cline / kuku 把它当「中途重渲染」用（onRerender → onRefresh），
 *       在这里发 toast 会在流程还没结束时误报「登录成功」。
 *     · 不带 closeModal —— 同理，会在 cline 一进流程就把弹层关掉。
 *   （弹层自动关闭仍由 FLOW_MODULES 的 onSuccess 负责，那是另一条通道。）
 */
let listRefresh = null;

/** 解绑：只在「当前接线确实属于即将关闭的这个弹层」时清，避免误清别人的接线 */
/**
 * 停掉「当前 provider」的所有后台登录活动（2026-11-21）。
 *
 * ── 修的是什么（审查实测的轮询泄漏）
 *   登录流程的停止此前只挂在「卡上的取消按钮」这一条路径上：
 *     · 关掉弹层（X / Esc / 点遮罩）→ 轮询照跑，每 2 秒还在打接口；
 *     · 在弹层里切到另一个 provider 的 tab → 旧渠道的扫码轮询继续；
 *     · MonkeyCode 微信扫码用 while 循环最长 10 分钟，关弹层后仍在后台跑。
 *
 * ── 为什么要聚合多个 stop 而不是只调 stopProviderLogin
 *   `stopProviderLogin` 只管 login-actions.js 自己排的定时器；
 *   组件级的轮询（monkeycode 的 while 循环、baidu-qr 的定时器）各有各的 stop。
 *   这里一次全叫上，调用方（关闭弹层 / 切 provider / 返回目录）不用记谁是谁。
 */
function stopActiveLogin() {
  // ★ 返工 P1-1 ④（2026-11-27）：OAuth 终态 SSE 里的**全部**订阅先收掉。
  //   放在 provider 早退之前：回到渠道目录后 modalState.provider 已被置 null，
  //   若只按 provider 停，之前那条流会留在后台继续重连。
  //   覆盖三个调用点：关闭弹层（onClose）、返回目录（backToCatalog）、
  //   切 provider tab（pick-provider）；切页由 router 的 closeAllModals → onClose 走同一条路。
  try { abortAllOauthSubscriptions(); } catch { /* 未加载，忽略 */ }
  // ★ KimiWork 易盾（2026-11-24 审查 B6）：校验到一半关弹层，滑块挂在 body 上
  //   不会跟着消失，挂起的 verify() 也要了结（否则重开弹层再点发码静默无响应）。
  //   放在 provider 早退**之前**：滑块在 document.body 上，与当前 provider 无关。
  //   桥没加载过时是 no-op。
  try { abortKimiworkCaptcha(); } catch { /* 未加载，无需清理 */ }
  const provider = modalState.provider;
  // ★ 这行早退必须保留（2026-11-24 复审抓到）：我上一版把它删了，
  //   于是 provider 为空时 stopBaiduQr(undefined) 从 no-op 变成「停掉全部 baidu flow」
  //   （baidu-qr.js:33 的 `provider ? [provider] : [...flows.keys()]`）——
  //   一个未申报的语义反转。三个 stop 都以 provider 为键，没键就不该跑。
  if (!provider) return;
  try { stopProviderLogin(provider); } catch { /* 未接管该 provider，忽略 */ }
  try { stopMonkeycodeWechat(); } catch { /* 组件未初始化，忽略 */ }
  try { stopBaiduQr(provider); } catch { /* 同上 */ }
}

/**
 * 清掉「这个弹层的登录接线」（弹层关闭时调）。
 * ★ 与 stopActiveLogin 分开：那个是「停后台活动」，这个是「解绑回调」。
 *   关闭时两者都要做 —— 只解绑不停轮询 = 请求泄漏；只停轮询不解绑 =
 *   下次打开沿用旧 overlay 引用（见各调用点的注释）。
 */
function detachLoginState(overlay) {
  if (authOverlay !== overlay) return;
  authOverlay = null;
  listRefresh = null;
  // ★ 显式清空两条回调：onReloginRefresh 不能只靠「闭包读到的 listRefresh 已置 null」
  //   间接失效——将来若改为直接持有函数引用就会漏清（审计 P3 建议）。
  configureLoginActions({ onState: null, onReloginRefresh: null });
}

/**
 * 把「登录状态变化 → 重渲染弹层 body」的接线抽出来，给两个入口共用：
 *   · openCatalog()        —— 从「添加账号」进，先看渠道目录
 *   · openAuthModalFor()   —— 从账号行「重新登录」进，直接落到某渠道的登录卡
 * 卡片内容由登录状态驱动（authUrl / qrUrl / userCode / status），漏了这段接线，
 * 弹层就会停在初始卡不更新（这正是把两处逻辑抽成一处的理由）。
 *
 * @param {Function|null} onLogin
 * @param {HTMLElement} overlay 这个入口**自己**的弹层根（必须传，见 authOverlay 的说明）
 * @param {Function|null} [onListRefresh] 只负责重新拉账号列表（见 listRefresh 的说明）
 */
/**
 * 给「当前聚焦元素」算一个能跨重绘存活定位键（见 wireLoginState 的焦点快照）。
 * @returns {{kind:"id"|"name"|"data", value:string}|null} 焦点不在 scope 内或无法标识 → null
 */
function focusKeyOf(active, scope) {
  if (!active || !scope || !scope.contains(active)) return null;
  if (active.id) return { kind: "id", value: active.id };
  if (active.getAttribute("name")) return { kind: "name", value: active.getAttribute("name") };
  for (const attr of active.attributes) {
    if (attr.name.startsWith("data-") && attr.value && attr.name !== "data-act") {
      return { kind: "data", value: `${attr.name}=${attr.value}` };
    }
  }
  // data-act 单独兜底：按钮通常只有它（如 login-start）；同 act 多个时取第一个
  if (active.dataset.act) return { kind: "data", value: `data-act=${active.dataset.act}` };
  return null;
}

/** 按定位键把焦点还给重绘后的同一个字段。找不到就不动（比还原到错的元素安全）。 */
function restoreFocus(scope, key) {
  if (!key || !scope) return;
  let el = null;
  try {
    if (key.kind === "id") el = scope.querySelector(`#${CSS.escape(key.value)}`);
    else if (key.kind === "name") el = scope.querySelector(`[name="${CSS.escape(key.value)}"]`);
    else {
      const [name, ...rest] = key.value.split("=");
      el = scope.querySelector(`[${CSS.escape(name)}="${CSS.escape(rest.join("="))}"]`);
    }
  } catch { /* CSS.escape 不可用或选择器非法：放弃还原 */ }
  if (el && !el.disabled) {
    try { el.focus({ preventScroll: true }); } catch { el.focus(); }
  }
}

function wireLoginState(onLogin, overlay, onListRefresh = null) {
  authOverlay = overlay;
  listRefresh = onListRefresh;
  configureLoginActions({
    onState: () => {
      // ★ 只对自己的弹层动手（修「编辑弹层被登录卡劫持」）：
      //   · 引用已被后续弹层接管（authOverlay !== overlay）→ 退出；
      //   · 弹层已关闭（isConnected=false，modal.js 的 close 会 overlay.remove()）→ 退出。
      //   ★ 刻意**不要求「必须是栈顶」**：即使另一个弹层临时叠在上面，
      //     这里重渲染的也只是自己这个元素、不会串到别人；而要求栈顶会让卡片
      //     被叠住期间停止更新、上层关掉后还停在旧状态（那才是新的「点了没反应」）。
      if (!authOverlay || authOverlay !== overlay || !overlay.isConnected) return;
      const body = overlay.querySelector(".modal-body");
      if (!body || !modalState.family || !modalState.provider) return;
      const prevScroll = body.scrollTop;
      const snap = snapshotInputs(body);
      /**
       * ★ 焦点快照（2026-11-24）：这次重绘是**用户正在操作时**发生的
       *   （扫码轮询每 2 秒触发一次 onState）。它已经保了 scrollTop 与输入值，
       *   但漏了焦点 —— innerHTML 一换，正在打字的输入框被销毁，焦点掉回 <body>。
       *
       * ── 为什么这里不能像换视图那样 focusFirstIn
       *   那是「换了一个视图」；这里是「同一个视图刷新」。若每次都把焦点扔到主按钮，
       *   用户打到一半的验证码会被抢走 —— 比丢焦点更糟。正确做法：记住焦点在哪个
       *   字段（按 id / name / data 属性定位），重绘后**还给同一个字段**。
       *
       * ── 定位键的优先级：id > name > data-* 里第一个稳定值
       *   都没有（比如焦点在一个没有标识的按钮上）就不还原，让焦点自然落空 ——
       *   这比还原到错的元素安全。
       */
      const focusKey = focusKeyOf(body.ownerDocument.activeElement, body);
      body.innerHTML = authModalHtml(modalState.family, modalState.provider, loginStateOf(modalState.provider) || {}, { purpose: modalState.purpose });
      restoreInputs(body, snap);
      body.scrollTop = prevScroll;
      bindBodyHandlers(body, modalState.family, modalState.provider, onLogin);
      // 重绘后补一次自动选中（restoreInputs 已保住用户/自动选的值；
      // 这里只在「下拉仍是直连且用户没手动改过」时才动手，见 relay-auto.js）
      autoSelectRelay(body, modalState.provider);
      // ★ 每次卡片进入 DOM 都要重新挂验证码：SDK 的监听绑在**元素实例**上，
      //   重绘会换掉元素 → 旧监听随旧元素一起消失。
      //   （定义在下面的 primeCaptchaIfNeeded 会被提升，此处可用。）
      primeCaptchaIfNeeded(modalState.provider);
      restoreFocus(body, focusKey);
    },
    // 见 listRefresh 的说明：只刷新列表，不带 toast / 不带 closeModal
    onReloginRefresh: () => { listRefresh?.(); },
  });
}

/**
 * 打开渠道目录（弹层 A）。
 *
 * ★ 入参签名 2026-11-14 修正：原为 `openCatalog(onPick, onLogin)`，但唯一调用方
 *   （accounts.js）传的是**一个对象** `openCatalog({ onLogin })` → `onLogin` 实际是
 *   undefined → **登录成功后页面从不刷新**（新账号要手动刷新才出现；「重新登录」
 *   更是看不到凭据已更新）。而且 `onPick` 全程没被调用过（目录点击由内部处理）。
 *   现在统一为对象参数，调用点写法不用改就生效。
 */
export function openCatalog({ onLogin = null, onListRefresh = null, accountsByFamily = {} } = {}) {
  modalState.family = null;
  modalState.provider = null;
  modalState.purpose = "add";   // 从「添加账号」进 → 第二张卡是导入新账号的口径
  // 目录在两个视图间来回切，账号数用同一份（打开那一刻的快照；登录成功后弹层会关）
  const catalogOpts = { accountsByFamily };

  /**
   * ★ 2026-11-21：渠道目录 ⇄ 该渠道登录卡之间要能**双向**走。
   *
   * ── 修的是什么（用户报「添加账号选择某个渠道后不能返回？没有返回按钮
   *   只能×了重新打开」）
   *   原来点渠道后 renderAuthBody() 直接把 .modal-body 换成登录卡，
   *   没有任何回目录的路径 —— 想换渠道只能关掉弹层重新点「添加账号」。
   *
   * ── 做法
   *   · openModal 传 onBack → 标题左侧出现 ← 按钮（目录态隐藏，见 setBackVisible）
   *   · 点 ← 回目录：重置 modalState + 换回 catalogHtml + 标题复位 + 宽度收回 md
   *   · 顺带停掉当前 provider 的登录轮询（否则扫码在后台继续跑）
   */
  const backToCatalog = () => {
    stopActiveLogin();
    /**
     * ★ 登录体验批 W：回目录前先收掉可能开着的远程登录面板。
     *   面板是叠在登录弹层之上的另一层，用户如果能点到 ←（窄屏 / 键盘），
     *   登录卡一换掉，「取消」入口就没了 —— 服务器上的浏览器会话会变孤儿。
     */
    void disposeRemotePanelOnModalClose({ provider: modalState.provider });
    modalState.family = null;
    modalState.provider = null;
    const body = handle.overlay.querySelector(".modal-body");
    if (body) { body.innerHTML = catalogHtml(catalogOpts); bindCatalogSearch(handle.overlay); }
    setBackVisible(handle, false);
    handle.setHeading?.("添加账号", "选择一个渠道");
    // 登录卡可能是双列（auth 宽），回目录要收回 md
    const shell = handle.overlay.querySelector(".modal");
    if (shell) {
      shell.classList.remove("modal--auth");
      shell.classList.add("modal--md");
      delete shell.dataset.cards;   // 卡数档位只属于 auth 态，回目录要清掉
    }
    // 同 renderAuthBody：body 整体替换后焦点要交给新内容（否则掉回 <body>）
    focusFirstIn(body);
  };

  // 渠道目录是大网格（20+ 渠道），560px 会挤成很长一列 → 用 md（800px）
  // ★ 先拿 handle 再接线：接线必须知道「自己的 overlay」，关闭时也要按它解绑
  const handle = openModal(catalogHtml(catalogOpts), {
    title: "添加账号",
    subtitle: "选择一个渠道",
    size: "md",
    // ★ 2026-11-21：关闭弹层必须同时停掉登录轮询（原来只解绑回调，
    //   扫码/短轮询会在后台继续每 2 秒打接口，最长跑到 10 分钟）
    onClose: () => {
      stopActiveLogin();
      /**
       * ★ 登录体验批 W：远程登录面板开着时关掉登录弹层 → 必须同时停掉服务器上的
       *   浏览器会话（closeRemotePanel({ cancel: true })），否则它变成一个没人管
       *   的会话，要等 TTL 才自己退出。这里 fire-and-forget（关闭是同步路径）。
       */
      void disposeRemotePanelOnModalClose({ provider: modalState.provider });
      detachLoginState(handle.overlay);
      // 登录修复批 L1：手动改选标记只对「这一次打开」有效
      forgetManualPick();
    },
    onBack: backToCatalog,
  });
  setBackVisible(handle, false);   // 目录是最高一级，没有「上一级」
  bindCatalogSearch(handle.overlay);
  wireLoginState(onLogin, handle.overlay, onListRefresh);
  handle.overlay.addEventListener("click", (e) => {
    const card = e.target.closest('[data-act="pick-family"]');
    if (!card) return;
    const family = card.dataset.family;
    modalState.family = family;
    const provider = defaultProviderOf(family);
    modalState.provider = provider;
    setBackVisible(handle, true);
    // 标题换成渠道名：进二级视图后还写「选择一个渠道」会让人失去方位感
    handle.setHeading?.(FAMILIES[family]?.label || family, "选择登录方式，或用导入卡粘贴凭据");
    renderAuthBody(handle, family, provider, onLogin);
  });
  return handle;
}

/**
 * 目录搜索框的过滤（2026-11-24）。
 *
 * ── 为什么是「切 hidden」而不是重绘
 *   重绘 .modal-body 会销毁正在打字的搜索框本身（焦点掉回 <body>）——
 *   这正是本文件其它几处 innerHTML 替换要专门保焦点的原因。搜索框每次输入
 *   都触发，走重绘等于每敲一个字丢一次焦点。所以只改各卡片的 hidden。
 *
 * ── 匹配什么
 *   每张卡的 data-search 是「渠道名 + family id + 各 provider id」拼的小写串
 *   （见 auth-modal.js::catalogHtml）。所以输 "cb" 不行，但输 "codebuddy" /
 *   "豆包" / "kimi" / "zen" 都能命中。不做模糊/拼音 —— 那需要引入依赖，
 *   33 个渠道用前缀子串足够。
 *
 * ── 空结果
 *   两组都可能被筛空：隐藏对应的组标题，全部筛空时显示「没有匹配的渠道」。
 *   空态必须显式告诉用户「是没搜到」而不是留一片白。
 *
 * @param {HTMLElement} overlay 弹层根（监听挂在它上面，随弹层关闭一起销毁）
 */
function bindCatalogSearch(overlay) {
  const root = overlay?.querySelector("[data-catalog]");
  const input = root?.querySelector("[data-catalog-search]");
  if (!root || !input) return;
  const apply = () => {
    const q = input.value.trim().toLowerCase();
    let visible = 0;
    for (const card of root.querySelectorAll(".channel-card")) {
      const hit = !q || String(card.dataset.search || "").includes(q);
      card.hidden = !hit;
      if (hit) visible += 1;
    }
    // 组标题：该组一张都没剩就隐藏（否则出现一个标题下面空空的）
    for (const group of root.querySelectorAll("[data-group]")) {
      const wall = group.nextElementSibling;
      const any = wall && [...wall.querySelectorAll(".channel-card")].some((c) => !c.hidden);
      group.hidden = !any;
    }
    const empty = root.querySelector("[data-catalog-empty]");
    if (empty) empty.hidden = visible !== 0;
  };
  input.addEventListener("input", apply);
  // 目录被「返回」重建过：搜索框是新元素，但监听挂在 input 上随旧元素销毁，不会重复绑
  apply();
}

/**
 * 显示/隐藏弹层标题左侧的「返回」按钮。
 *
 * 目录态必须没有返回（已经在最外层，点了没有去处）；进入渠道后才有。
 * 按钮由 openModal 在 onBack 存在时渲染，这里只切 hidden ——
 * 不销毁重建，避免打乱 setHeading 维护的子节点顺序。
 */
function setBackVisible(handle, visible) {
  const back = handle.overlay?.querySelector("[data-act='back']");
  if (back) back.hidden = !visible;
}

/**
 * 直接打开「某渠道某 provider 的登录弹层」（跳过渠道目录）。
 *
 * 用途：账号行的「重新登录」——用户已经知道是哪个渠道，不该再从 40 多个渠道里挑一次。
 * 登录成功后**不会新建账号**：调用方（accounts.js）会先打上重登标记，
 * `importAccount` 消费该标记后按 replaceId 覆盖原账号（见 accounts-service.js:325）。
 *
 * @param {string} family
 * @param {string} provider
 * @param {{ onLogin?: Function|null, onClose?: Function|null, title?: string }} [opts]
 */
export function openAuthModalFor(family, provider, { onLogin = null, onClose = null, title = "登录", purpose = "relogin", onListRefresh = null } = {}) {
  modalState.family = family;
  modalState.provider = provider;
  // 默认按「重新登录」口径（本函数目前的唯一用途）；若将来用于别的入口可显式传 purpose
  modalState.purpose = purpose;
  const label = FAMILIES[family]?.label || provider;
  /**
   * ★ 直接用 auth-N 档开层（2026-11-24 复审 P2）。
   *   原来先 `size:"md"`（800px）开层、再由 renderAuthBody 立刻换 auth 档 →
   *   入场动画从 800px 的宽壳开始、往 448/864 收，第一帧能看到一次塌缩。
   *   这个入口本来就只显示登录卡（没有目录态），没有理由经过 md。
   *   卡数从 authModalHtml 的产物里取（与 renderAuthBody 同一判据，不另写一套）；
   *   先渲染一次只为读 data-cards，renderAuthBody 随后会用同一函数再渲染，结果一致。
   */
  const cardsMatch = /data-cards="(\d+)"/.exec(authModalHtml(family, provider, loginStateOf(provider) || {}, { purpose }));
  const cardTier = cardsMatch && Number(cardsMatch[1]) >= 3 ? "3" : (cardsMatch?.[1] === "2" ? "2" : "1");
  const handle = openModal("", {
    title: `${title} · ${label}`,
    subtitle: purpose === "relogin"
      ? "登录成功后凭据会写回该账号（同一渠道不会新建重复账号）"
      : "登录成功后会自动入池；也可用右侧（窄屏为下方）的导入卡直接粘贴凭据",
    size: `auth-${cardTier}`,
    onClose: () => {
      stopActiveLogin();
      // 同 openCatalog：远程面板开着时关登录弹层，先把服务器上的会话收掉（W1-4）
      void disposeRemotePanelOnModalClose({ provider: modalState.provider });
      detachLoginState(handle.overlay);
      // 登录修复批 L1：手动改选标记只对「这一次打开」有效
      forgetManualPick();
      onClose?.();
    },
  });
  wireLoginState(onLogin, handle.overlay, onListRefresh);
  renderAuthBody(handle, family, provider, onLogin);
  return handle;
}

/** 把弹层的 body 换成「某 family 某 provider 的登录卡」 */
function renderAuthBody(handle, family, provider, onLogin) {
  const body = handle.overlay.querySelector(".modal-body");
  if (!body) return;
  const html = authModalHtml(family, provider, loginStateOf(provider) || {}, { purpose: modalState.purpose });
  /**
   * ★ 尺寸：登录卡一律 `auth` 档，不再按卡数在 auth/md 之间切（2026-11-24）。
   *
   * 原逻辑：2 卡 → auth，1 卡 → md(800px)。问题在 1 卡那条：
   * `.auth-grid[data-cards="1"]` 把单卡限死 400px，塞进 800px 的壳 →
   * 两侧各 ~170px 死白（截图实测 Capy 登录卡）。当时只想到「两卡需要更宽」，
   * 没想到「单卡放进宽壳太窄」。
   *
   * `auth` 档按卡数给确定宽度：1 卡 448px、2 卡 864px（见 app.css 的 .modal--auth）。
   * 两种卡数都该走它。`md` 只留给渠道目录。
   *
   * ★ data-cards 要同步到 .modal 上：CSS 的 `.modal--auth[data-cards="N"]` 按它选档位。
   *   用确定宽度而不是 fit-content，是为了让 `transition: width` 在目录⇄登录卡之间
   *   真的能插值（fit-content 不可插值，第一版注释说「走过渡」实际是硬跳）。
   */
  const shell = handle.overlay.querySelector(".modal");
  if (shell) {
    shell.classList.remove("modal--auth", "modal--md");
    shell.classList.add("modal--auth");
    const cards = /data-cards="(\d+)"/.exec(html)?.[1];
    // 只认 CSS 里定义了的档位；超出的归到最大档
    const tier = cards && Number(cards) >= 3 ? "3" : (cards === "2" ? "2" : "1");
    shell.dataset.cards = tier;
  }
  body.innerHTML = html;
  bindBodyHandlers(body, family, provider, onLogin);
  // 登录体验批 W：DuMate 卡要按「服务器能不能跑网页内登录」决定标签页
  primeRemoteReadiness(handle, family, provider, onLogin);
  // 登录修复批 L1：需要出海的渠道在卡片出现时自动选一条可用中继（见 relay-auto.js）
  autoSelectRelay(body, provider);
  /**
   * ★ 换视图后把焦点交给新内容（2026-11-24 截图实测）。
   *
   * 这一步 body.innerHTML 整体替换，刚才聚焦的**渠道卡被销毁了** → 焦点掉回 <body>
   * （a11y 快照：`focused: <body>`）。键盘用户点了渠道想接着操作登录卡，
   * 按 Tab 却从页面顶部重新开始 —— 等于每进一级就丢一次位置。
   *
   * 落点顺序与 openModal 的初始焦点同口径：显式 autofocus → 主按钮 → 搜索框 →
   * 第一个可交互控件。复用同一个函数，别在这里再写一套选择器（两处必然漂移）。
   *
   * 为什么不用 rAF：innerHTML 赋值是同步的，元素已在 DOM 里，可以直接 focus。
   */
  focusFirstIn(body);
  primeCaptchaIfNeeded(provider);
}

/**
 * DuMate 卡：查一次「网页内登录」能力，拿到后按主路径重绘一次（登录体验批 W）。
 *
 * ── 为什么要在这里踢请求，而不是让卡片自己 fetch
 *   卡片渲染是同步纯函数，且每次登录状态推送都会整卡重渲染 —— 在渲染里发请求
 *   等于一次登录打几十次 `GET /api/accounts/remote/capabilities`。
 *   所以请求只在这里发一次（缓存 + 单飞在 ui/remote-readiness.js），
 *   卡片只读缓存。
 *
 * ── 为什么这次重绘不会把用户从正在填的那一页掀下去（审查 P1）
 *   候选方案二选一：让翻转成为「真正的同视图刷新」，或让首帧就三页/待定态。
 *   这里**两条一起做**，因为单独任何一条都不够稳：
 *
 *   ① 首帧就三页（auth-builders 的 buildDumate 对 readiness===null 渲染待定态）：
 *      没查到 ≠ 不可用，用户从一开始就在「网页内登录」这一页上（按钮禁用）。
 *      结果到手只做「同页启用」，绝不会发生「cookie → web」的换页。
 *   ② 结果到手后的这次重绘仍按**同视图刷新**办：快照输入值（按 id）→ 重建 →
 *      回填 → 恢复滚动 → 按稳定锚点恢复焦点。因为用户完全可能在查询那几毫秒里
 *      先切到「粘贴 Cookie」开始粘 —— 那时 cookie 输入框此刻在 DOM 里，快照能保住它。
 *      唯一保不住的是「重绘后该输入框不在 DOM 里」的情况（用户在待定页上，
 *      不存在这种输入），所以这条路径不会丢用户数据。
 *
 * ── 重绘前必须确认的三件事（否则会串台）
 *   ① 只有 dumate 需要它（别的渠道一个字节都不多发）；
 *   ② 能力已经有了（重绘后卡片自己会读到，不需要再来一轮）；
 *   ③ 弹层还在、还是同一个 provider（用户可能已经切走 / 关掉了弹层），
 *      且用户没手动切过 provider（modalState 没变）。
 *
 * 失败路径：ensureRemoteReadiness 内部把失败归一成 `{ ok:false, code:"unknown" }`
 * 并**进缓存**（不发第二次），卡片据此显示「服务器暂不支持网页内登录」，
 * 且**绝不报错** —— 用户至少要能继续用「粘贴 Cookie」。
 */
function primeRemoteReadiness(handle, family, provider, onLogin) {
  if (provider !== "dumate") return;
  // 已经有了（本次打开已经查过 / 测试预置）→ 卡片这次渲染就已读到，无需重绘
  if (remoteReadinessOf()) return;
  const overlay = handle?.overlay;
  ensureRemoteReadiness().then(() => {
    if (!overlay || !overlay.isConnected) return;
    if (modalState.provider !== provider || modalState.family !== family) return;
    const body = overlay.querySelector(".modal-body");
    if (!body) return;
    /**
     * 同视图刷新（与 onState 逐字同一套快照口径，见 wireLoginState）。
     * ★ 输入快照是「按 id 全量抓 + 按 id 回填」，所以只要那个输入框在新产物里
     *   仍然存在（粘贴 Cookie 页的用户输入就属于这种），值一定还在。
     *   焦点键优先 data-*；这里用户很可能正停在 #dumate-cookie-dumate 上——
     *   focusKeyOf 会先取 id，所以能精确回到同一个 textarea。
     */
    const prevScroll = body.scrollTop;
    const snap = snapshotInputs(body);
    const focusKey = focusKeyOf(body.ownerDocument.activeElement, body);
    body.innerHTML = authModalHtml(modalState.family, modalState.provider, loginStateOf(modalState.provider) || {}, { purpose: modalState.purpose });
    restoreInputs(body, snap);
    body.scrollTop = prevScroll;
    bindBodyHandlers(body, modalState.family, modalState.provider, onLogin);
    autoSelectRelay(body, modalState.provider);
    restoreFocus(body, focusKey);
  }).catch(() => { /* ensureRemoteReadiness 自己兜住，这里只防御 then 里抛错 */ });
}

/**
 * 渲染完成后挂载验证码组件（阿里云滑块）。
 *
 * 必须在**卡片进入 DOM 之后**调用两次场景都覆盖：
 *   ① 首次渲染（renderAuthBody）
 *   ② 每次重绘（onNeedsRerender / onState）
 * 只做前者 → 重绘后滑块失效；只做后者 → 首次打开不弹（就是这个 bug）。
 *
 * 幂等由组件内部的 WeakSet 保证（按按钮元素判），这里放心多调。
 */
function primeCaptchaIfNeeded(providerId, attempt = 0) {
  if (providerId !== "autoclaw-global" && providerId !== "autoclaw-cn") return;
  // 动态引入，避免所有渠道都为它付加载成本
  import("../components/autoclaw-oauth.js")
    .then((m) => m.primeAutoclawCaptcha?.())
    .then((ok) => {
      // ★ 2026-11-22：**必须重试**。`body.innerHTML = html` 之后 DOM 未必定型
      //   （弹层有入场动画、卡片尺寸按 data-cards 调整），此时 getElementById
      //   可能拿到 null → prime 直接返回 false → SDK 从未 init
      //   → 用户点按钮什么都不弹（实测就是这个：mask 数 = 0）。
      //   重试是幂等的（组件内部按元素 WeakSet 判），多试几次无害。
      if (ok !== true && attempt < 5) {
        setTimeout(() => primeCaptchaIfNeeded(providerId, attempt + 1), 120);
      }
    })
    .catch(() => { /* 失败由点击时的降级路径兜住 */ });
}

/**
 * 每个弹层自己的「body 监听」控制器（按 overlay 存放，WeakMap 不阻止回收）。
 *
 * ★ 2026-11-14 修：`onState` 每次重渲染都会调本函数，而它是对**同一个** `.modal-body`
 *   元素再 `addEventListener`（innerHTML 换的是子节点，body 元素本身没变）→
 *   监听器**逐次累积**：第 2 次状态推送后，点一次按钮会进 2 次 dispatch
 *   （第 N 次推送后是 N 次）→ 重复 POST（发码/验证被点一次发多次）。
 *   所以每次重新绑定前先 abort 上一次；按 overlay 分开存，避免两个弹层互相 abort。
 */
const bodyListeners = new WeakMap();

/**
 * 登录卡的「登录出网通道」自动选中（登录修复批 L1）。
 *
 * 只在需要出海的渠道上、下拉仍是「直连」、且用户没手动改过时，才替用户选一条
 * 近期实测可用的中继，并在下拉下方给一行说明。规则本体在
 * components/relay-auto.js（纯函数，有独立测试）；这里只负责读 DOM 并落结果。
 *
 * @param {Element|null} body     弹层 body（卡渲染完成后）
 * @param {string} provider
 * @returns {boolean} 是否真的改了下拉值
 */
function autoSelectRelay(body, provider) {
  if (!body || !provider) return false;
  const select = body.querySelector(`#${LOGIN_RELAY_SELECT_ID}`);
  if (!select) return false; // 无中继可选（relayRowHtml 不渲染空下拉）
  const resolved = resolveRelaySelection({
    provider,
    relays: getLoginRelays(),
    current: select.value || "",
  });
  const changed = applyRelaySelection({
    // ★ 查询根限定在**本弹层 body**：登录卡与导入卡并排时各自都有一个
    //   [data-relay-note]，用 document 会命中外层那个，把说明写错卡。
    dom: adapterDom({ root: body }),
    selectId: LOGIN_RELAY_SELECT_ID,
    resolved,
  });
  return changed;
}

/**
 * 给弹层 body 绑 handlers。
 * ★ 抽成独立函数是因为「登录状态变化 → 重渲染 body」时也要重新绑
 *   （innerHTML 替换会丢掉旧监听）。
 */
function bindBodyHandlers(body, family, provider, onLogin) {
  const owner = body.closest(".modal-overlay") || body;
  bodyListeners.get(owner)?.abort();
  const ac = new AbortController();
  bodyListeners.set(owner, ac);
  const signal = ac.signal;

  // provider tab 切换
  body.addEventListener("click", (e) => {
    const chip = e.target.closest('[data-act="pick-provider"]');
    if (!chip) return;
    e.preventDefault();
    const nextProvider = chip.dataset.provider;
    // ★ 2026-11-21：切 provider 前停掉旧 provider 的后台轮询。
    //   原来只重渲染 card，旧渠道的扫码/短轮询继续在后台每 2 秒打接口。
    stopActiveLogin();
    modalState.provider = nextProvider;
    renderAuthBody({ overlay: body.closest(".modal-overlay") }, family, nextProvider, onLogin);
  }, { signal });

  /**
   * 登录修复批 L1：「登录出网通道」的手动改选要记下来。
   *
   * 需要出海的渠道（grok / muse / antigravity / claude / codex）在卡片打开时会
   * 被**自动**选中一条可用中继。如果用户随后自己改了选择，我们就不能再替他改
   * ——否则每 2 秒的轮询重渲染都会把他改回自动选的那条，看起来像「选择器坏了」。
   * 这里在 change 时打标记；标记在弹层关闭 / 换渠道时清（见 forgetManualPick）。
   */
  body.addEventListener("change", (e) => {
    const target = e.target;
    if (!target || !target.id) return;
    if (target.id !== LOGIN_RELAY_SELECT_ID && target.id !== IMPORT_RELAY_SELECT_ID) return;
    const provider = modalState.provider;
    if (!provider) return;
    if (target.id === IMPORT_RELAY_SELECT_ID) return; // 导入卡不做自动选中，无需标记
    rememberManualPick(provider);
    // 用户已经自己做了决定，自动选中时那句「已为你选中 X」必须撤掉
    // （否则下拉显示 A、说明还写着 B，比不提示更误导）
    const note = body.querySelector("[data-relay-note]");
    if (note) {
      note.textContent = "";
      note.hidden = true;
      note.className = "relay-note";
    }
  }, { signal });

  // 登录动作分发
  body.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === "pick-provider" || act === "pick-family") return;
    /**
     * ★ 2026-11-21：删掉了这里的 `if (act === "open-auth") return;`
     *
     * ── 那行原来在干什么
     *   它把 open-auth 无条件吞掉，导致下面 dispatch 里已经写好的
     *   `if (act === "open-auth") return void mod.openTeleagentAuthorize(provider);`
     *   成为**永不可达的死代码**。
     *
     * ── 后果（审查实测）
     *   TeleAgent 登录：发验证码 → 验证通过 → 卡片出现「打开授权页」→
     *   点了毫无反应 → 拿不到含 code= 的回调链接 → 该渠道账号永远加不进来。
     *   auth-builders.js:607 渲染这个按钮，teleagent-login.js:63 的旧卡也
     *   没有对应的 addEventListener —— 全线死按钮。
     *
     * ── 现在
     *   把 open-auth 加进下面的白名单，交给 dispatch 的 teleagent 分支执行。
     */
    if (act === "copy") return;
    // ★ 2026-11-24：新增 discovery-submit / json-import 两个 act（Amazon Quick）。
    //   discovery-submit：解析发现回调并生成授权链接（不是登录完成，不能复用
    //   login-start —— 后者在通用调度里会被当成「重开登录页」）。
    //   json-import：粘贴 quick2api accounts.json 导入（与通用 import-submit 不同，
    //   后者的字段是 accessToken/refreshToken 表单，本渠道要整段 JSON）。
    // ★ 2026-12-04：copy-auth-url（StepCode 的「复制授权链接」）。加在白名单里才进
    //   得来；处理器放在 copy-device-code 旁边（同为纯剪贴板动作，不派发到任何
    //   渠道流程）。
    if (!["login-start", "sms-send", "login-complete", "sms-submit", "wechat-start", "qr-start", "cancel", "login-cancel", "copy-device-code", "copy-auth-url", "import-submit", "login-mode", "open-auth", "start-manual", "keyless-relay-save", "discovery-submit", "json-import", "dumate-cancel", "remote-login-start", "remote-login-cancel"].includes(act)) return;

    e.preventDefault();
    await dispatch(act, btn, onLogin);
  }, { signal });
}

/** 按 act + provider 分发到旧组件的流程函数 */
async function dispatch(act, btn, onLogin) {
  // ★ 2026-11-24：onNeedsRerender 的定义挪到函数顶部 —— 原来在 ~120 行之后，而免密钥
  //   渠道的 keyless-relay-save 分支（本函数前段）会同步调用它 → TDZ ReferenceError：
  //   PUT 已成功、toast 也弹了，卡片却不重绘（审查实测）。const 在同一作用域，
  //   optional chaining 也救不了，只能把定义提前。
  /**
   * ★ 2026-11-21：「只重绘卡片、不关弹层」的回调（TeleAgent 第二步用）。
   *
   * ── 为什么需要（审查实测的 P0）
   *   teleagent-login.js 的 submitTeleagent189Login 在验证成功后调 `onSuccess?.(null)`，
   *   语义是「请重渲染卡片，露出第二步」；但 wire 的 onSuccess 无条件
   *   `closeModal()` —— 于是验证成功弹层直接关闭，用户**根本没机会看到
   *   「打开授权页」按钮**，重开后卡片又回到初始态（needAuthorize 没进
   *   loginStateOf），TeleAgent 账号永远加不进来。
   *
   * ── 做法
   *   直接用 loginStateOf 那条渲染通道：写进去再触发一次 authModalHtml 重绘。
   *   写的是 login-actions 的 logins Map，与卡片渲染**同一个数据源**，
   *   这样 needAuthorize 才不会被渲染逻辑吞掉（原来它只存在 teleagent 自己的
   *   模块私有 Map 里，auth-builders 的 buildTeleagent 读 flow.needAuthorize
   *   因此恒为假）。
   */
  const onNeedsRerender = () => {
    const overlay = document.querySelector(".modal-overlay:last-of-type");
    if (!overlay) return;
    const body = overlay.querySelector(".modal-body");
    if (!body || !modalState.family || !modalState.provider) return;
    // 同 wireLoginState：同视图刷新，保住输入值/滚动/焦点三样（见那里的焦点快照注释）
    const prevScroll = body.scrollTop;
    const snap = snapshotInputs(body);
    const focusKey = focusKeyOf(body.ownerDocument.activeElement, body);
    body.innerHTML = authModalHtml(
      modalState.family, modalState.provider,
      loginStateOf(modalState.provider) || {},
      { purpose: modalState.purpose },
    );
    restoreInputs(body, snap);
    body.scrollTop = prevScroll;
    bindBodyHandlers(body, modalState.family, modalState.provider, onLogin);
    autoSelectRelay(body, modalState.provider);
    primeCaptchaIfNeeded(modalState.provider);
    restoreFocus(body, focusKey);
  };

  const provider = btn.dataset.provider || modalState.provider;
  if (!provider) return;

  // ══════════════════════════════════════════════════════
  // 通用取消（审计 P3-N4）
  //   device-code 卡（cline / grok / kimicode / muse）上的「取消」原来用的是
  //   `login-cancel`，但那个 act 不在白名单里 —— 点下去连 dispatch 都进不来，
  //   是个彻底的死按钮。这里统一实现：
  //   ① 停掉该 provider 的轮询定时器（否则取消后状态还会被轮询改写）
  //   ② 重置登录状态回初始（success 分支天然做清空，用它复用）
  //   ③ 关掉可能开着的待跳转标签页
  //   `cancel` 保留给 officeace 等既有分支，两者行为一致，新代码统一用 login-cancel。
  // ══════════════════════════════════════════════════════
  if (act === "login-cancel") {
    // ★ 两种语义共用同一个 act，按当前登录态区分（不能只按按钮名猜）：
    //   · 已成功（status==="success"）：这是卡上的「完成并关闭」，
    //     只关弹层，**不能**发「已取消本次登录」—— 用户刚登录成功，
    //     收到「已取消」会以为账号没进池；也不调 cancelProviderLogin，
    //     那会把成功态清成空，重开卡片时看不到「已登录」的事实。
    //   · 其它：真正的取消，停轮询 + 重置状态（原行为不变）。
    const state = loginStateOf(provider) || {};
    if (state.status === "success") {
      closeModal();
      return;
    }
    const { cancelProviderLogin } = await import("../accounts/login-actions.js");
    cancelProviderLogin(provider);
    toast.info("已取消本次登录");
    return;
  }

  // 设备码「复制代码」：原来 act 是 copy-device-code，同样没有落点。
  // 用 Clipboard API 写剪贴板，失败时退回选中文本让用户手动复制（http 下 clipboard 不可用）。
  if (act === "copy-device-code") {
    const state = loginStateOf(provider) || {};
    const code = String(state.userCode || "");
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      toast.success("设备码已复制");
    } catch {
      const el = btn.closest(".card")?.querySelector(".code-display__code");
      if (el) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        toast.info("已选中设备码，请按 Ctrl+C 复制");
      } else {
        toast.error("复制失败，请手动选中设备码");
      }
    }
    return;
  }

  /**
   * ★ 2026-12-04：复制**授权链接**（StepCode 卡上的「复制授权链接」）。
   *
   * 与 copy-device-code 同款纯剪贴板动作，但复制对象是当前 flow 的 authUrl ——
   * 任务书 4.16 明确要求「能点开授权链接、能复制链接、有等待状态」。
   * 状态源是 login-actions 的 logins Map（与卡片渲染同一份），所以用户先点
   * 「打开授权页」拿到 authUrl 后，这个按钮就有内容可复制；还没拿到链接时
   * 给一句明确提示，而不是静默无反应。
   * 失败回退：弹层里没有可选中文本（链接在 <a href> 上），改为提示手动复制。
   */
  if (act === "copy-auth-url") {
    const state = loginStateOf(provider) || {};
    const url = String(state.authUrl || "").trim();
    if (!url) {
      toast.info("授权链接还没生成，请先点「打开授权页」");
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      toast.success("授权链接已复制");
    } catch {
      toast.error("复制失败：请右键「打开授权页」复制链接");
    }
    return;
  }

  // 模式切换（login-mode）：重渲染该 provider 的卡到指定 mode
  if (act === "login-mode") {
    // 新模式 = btn.dataset.mode，用它重渲染
    const mode = btn.dataset.mode;

    // ★ kimiwork 的两个模式是两块**互斥内容**（扫码框 vs 手机号+验证码），
    //   不是一个卡里藏两份 DOM（不像 monkeycode / orcaterm 的 pane 切换），
    //   所以在上面那套 toggle 之后仍然需要整卡重渲染，否则切到短信后
    //   卡片主体还是二维码。mode 要落进登录状态，后续 onState 重渲染才不会弹回扫码。
    if (provider === "kimiwork") {
      const { setKimiworkMode } = await import("../accounts/login-actions.js");
      setKimiworkMode(provider, mode === "sms" ? "sms" : "qr");
      return;
    }

    // ★ loomy 三模式卡（password / sms / wechat）：
    //   它同样是「按 flow.mode 渲染互斥 pane」的卡，但**没有** data-mc-provider /
    //   data-orca-card 外壳，下面那套 DOM toggle 找不到卡 → 点 tab 静默无反应
    //   （用户报「Loomy 点其他登录渠道没反应」就是这个）。
    //   这里走状态持久化（与 kimiwork 一致）：setLoomyMode 落 mode → onStateChange
    //   → 整卡按新 mode 重渲染，且刷新后/发完验证码后不会弹回默认 pane。
    if (provider === "loomy") {
      const { setLoomyMode } = await import("../accounts/login-actions.js");
      setLoomyMode(provider, mode);
      return;
    }

    // ★ 登录修复批 L4：kuku 的两模式（扫码 / 短信）也是状态驱动型
    //   （按 mode 只渲染当前那一块 pane），同样走落状态 + 整卡重渲染。
    if (provider === "kuku") {
      const { setKukuMode } = await import("../accounts/login-actions.js");
      setKukuMode(provider, mode);
      return;
    }

    // ★ 登录修复批 L6：dumate 的「服务器浏览器 / 粘贴 Cookie」两模式同样状态驱动
    // ★ 登录体验批 W：现在是三页（网页内登录 / 粘贴 Cookie / 高级方式）。
    //   落状态的合法值必须与 auth-builders 的 remoteEntryMode 同一组枚举，
    //   否则用户点「网页内登录」会被归一回去、点了没反应。
    if (provider === "dumate") {
      const { patchLoginState } = await import("../accounts/login-actions.js");
      const next = ["web", "cookie", "advanced"].includes(mode) ? mode : "cookie";
      patchLoginState(provider, { mode: next });
      return;
    }

    const family = modalState.family;
    const handle = { overlay: document.getElementById("modal-root").lastElementChild };
    // 直接改 hidden（比整卡重渲染更轻，且不丢已填值）
    const dom = adapterDom();
    const card = dom.get(`[data-mc-provider="${provider}"]`) || dom.get("[data-orca-card]");
    /**
     * ★ 2026-11-25：tab 高亮 / pane / **footer 主动作** 三样一起切。
     *   原来这里只有前两样，footer 的按钮按 flow.mode 只渲染当前模式那一个 →
     *   点「微信扫码」后底部仍是邮箱模式的「登录」，「获取微信二维码」按钮
     *   永远不出现（OrcaTerm 二维码、MonkeyCode 短信/扫码全部不可用）。
     *   现在构造器渲染全部模式的按钮（非当前模式带 hidden），本函数按
     *   data-mc-foot / data-orca-foot 同步 hidden —— 每个 mode 恰好一个可见主按钮。
     *   抽成 ui/auth-mode-dom.js::syncModeDom 是为了让测试能用假 DOM 验证切换行为。
     */
    if (card) {
      syncModeDom(card, mode, dom);
    }
    return;
  }

  // ══════════════════════════════════════════════════════
  // 导入（import-submit）：所有 provider 通用，不走 FLOW_MODULES
  // ══════════════════════════════════════════════════════
  // ★ 这是「act 白名单里有、dispatch 里没有」的缺口（C3 前补齐）。
  //   body 与旧 pages/accounts.js L3490-3510 逐字一致。
  if (act === "import-submit") {
    const dom = adapterDom();
    const card = dom.get(`[data-provider="${provider}"]`);
    const field = (name) => dom.value(dom.get(`[data-import-field="${name}"]`, card)).trim() || "";
    const accessToken = field("accessToken");
    const refreshToken = field("refreshToken");
    const deviceId = field("deviceId");
    const odSession = field("odSession");
    const odWorkspaceId = field("odWorkspaceId");
    const label = field("label");
    const apiKeyOnly = API_KEY_ONLY.has(provider);
    // ★ Cookie 类导入渠道（豆包工作）：凭据是整段 Cookie，不是 API Key。
    //   apiKeyOnly 的默认 meta 会写 authStyle:"x-api-key"，那会让 providers.js 的
    //   headersFor 走 x-api-key 分支；Cookie 渠道必须留空 authStyle，
    //   由 provider.auth === "cookie" 决定把 token 放进 Cookie 头。
    const cookieImport = COOKIE_IMPORT_PROVIDERS.has(provider);
    if (!accessToken) {
      toast.error("凭据不能为空");
      return;
    }
    btn.disabled = true;
    try {
      await apiPost("/api/accounts", {
        provider,
        accessToken,
        refreshToken: refreshToken || undefined,
        label: label || undefined,
        relayId: currentLoginRelayId(IMPORT_RELAY_SELECT_ID) || currentLoginRelayId(),
        ...((deviceId || apiKeyOnly || odSession || odWorkspaceId) ? {
          meta: {
            ...(deviceId ? { deviceId } : {}),
            ...(apiKeyOnly && !cookieImport ? { authStyle: "x-api-key", loginVia: "manual-apikey" } : {}),
            ...(cookieImport ? { loginVia: "cookie-import" } : {}),
            ...(odSession ? { session: odSession } : {}),
            ...(odWorkspaceId ? { workspaceId: odWorkspaceId } : {}),
          },
        } : {}),
      });
      toast.success("账号已导入");
      // 清空导入表单，方便紧接着导入第二个号（无需刷新页面）
      for (const f of card.querySelectorAll("[data-import-field]")) f.value = "";
      onLogin?.(null, provider);
    } catch (err) {
      toast.error(err?.message || "导入失败");
    } finally {
      btn.disabled = false;
    }
    return;
  }

  // ══════════════════════════════════════════════════════
  // 两级分发（C3 前置）：
  //   ① FLOW_MODULES —— 11 个有专用组件的精细流程
  //   ② login-actions —— 17 个通用调度（oauth / platform / device-code / qr-poll）
  //   ③ apiKeyOnly —— 只有导入卡，登录按钮不存在
  // ══════════════════════════════════════════════════════
  // ★ 为什么必须有 ②：旧 pages/accounts.js 的 startProviderLogin 覆盖 17 个
  //   provider。只接 ① 时这 17 个点「登录」只会 toast「暂未接入」= 功能消失。
  // ══════════════════════════════════════════════════════
  // C 类：多步端点的按钮（在 FLOW_MODULES 之外单独分派）
  // ══════════════════════════════════════════════════════
  const multiStepCtx = { dom: adapterDom() };
  if (provider === "loomy") {
    if (act === "login-start") return void (await startLoomyPassword(multiStepCtx));
    if (act === "sms-send") return void (await sendLoomySmsCode(multiStepCtx));
    if (act === "sms-submit" || act === "login-complete") return void (await verifyLoomySmsCode(multiStepCtx));
    if (act === "wechat-start") return void (await startLoomyWechat());
    return;
  }
  if (provider === "kimiwork") {
    if (act === "login-start") return void (await startKimiworkQr());
    if (act === "sms-send") return void (await sendKimiworkSms(multiStepCtx));
    if (act === "sms-submit" || act === "login-complete") return void (await verifyKimiworkSms(multiStepCtx));
    return;
  }
  // 豆包工作模式：扫码登录（二维码 + 服务端轮询）；粘贴 Cookie 由并排的导入卡承担
  if (provider === "doubao-work") {
    if (act === "login-start") return void (await startDoubaoWorkQr());
    return;
  }
  if (provider === "autoclaw-cn") {
    if (act === "login-start" || act === "sms-send") return void (await sendAutoclawSms(multiStepCtx));
    if (act === "sms-submit" || act === "login-complete") return void (await verifyAutoclawSms(multiStepCtx));
    return;
  }
  if (provider === "museweb") {
    if (act === "login-start" || act === "sms-send") return void (await sendMusewebOtp(multiStepCtx));
    if (act === "sms-submit" || act === "login-complete") return void (await verifyMusewebOtp(multiStepCtx));
    return;
  }

  // ══════════════════════════════════════════════════════
  // A 类：OAuth + SSE
  // ══════════════════════════════════════════════════════
  if (isOauthProvider(provider)) {
    if (act === "login-start") return void (await startOauthLogin(provider));
    return;
  }

  // ══════════════════════════════════════════════════════
  // A2 类：CPA 粘贴式（codex / claude / devin）
  //   这三家的卡上有「用回调链接完成」主 CTA，后端点位于
  //   POST /api/accounts/cpa/complete（只收这三家）。
  //   原来 `login-complete` 掉进通用调度 → 只会又发一次 /cpa/start，
  //   用户以为「粘贴了没生效」。（审计 P2-5）
  // ══════════════════════════════════════════════════════
  if (provider === "codex" || provider === "claude" || provider === "devin") {
    if (act === "login-complete") {
      const { completeCpaCallback } = await import("../accounts/login-actions.js");
      const res = await completeCpaCallback(provider, multiStepCtx);
      if (res?.ok) onLogin?.(res.account, provider);
      return;
    }
  }

  // ══════════════════════════════════════════════════════
  // B 类：独立组件（组件已存在，只缺调用）
  // ══════════════════════════════════════════════════════
  if (provider === "kuku") {
    // ★ 登录修复批 L4：卡改成「扫码 + 短信」两个标签页，三类锚点各自有落点。
    //   扫码：login-start → startBaiduLogin（画到卡内 data-baidu-* 槽位）
    //   短信：sms-send / sms-submit → baidu-sms.js 的发码 / 验证
    if (act === "login-start") return void (await startBaiduLogin(provider, () => onLogin?.()));
    if (act === "sms-send") {
      const mod = await import("../components/baidu-sms.js");
      return void (await mod.sendBaiduSms(provider));
    }
    if (act === "sms-submit" || act === "login-complete") {
      const mod = await import("../components/baidu-sms.js");
      return void (await mod.verifyBaiduSms(provider, (account) => { onLogin?.(account, provider); closeModal(); }));
    }
    return;
  }
  if (provider === "cline-free" || provider === "cline-pass") {
    if (act === "login-start") {
      // ★ 2026-11-14：原来把 `onCodeReady` 传成 `() => onLogin?.()`。
      //   而 login-actions 的 startClineLogin 会在**每次状态变化**调 onCodeReady →
      //   于是「重新登录」弹层里一点「获取设备码」就会执行 onLogin
      //   （toast「登录成功，凭据已写回该账号」+ 置 succeeded=true，令关闭时的
      //    relogin/cancel 撤销被跳过）—— 流程其实还没开始。
      //   现在拆开：onCodeReady 交给卡片状态镜像（不再需要额外动作），
      //   成功由 onSuccess 通知，语义与 FLOW_MODULES 的 onSuccess 一致（刷新 + 关弹层）。
      return void (await startClineLogin(provider, null, () => { onLogin?.(null, provider); closeModal(); }));
    }
    return;
  }

  // ★★ 2026-11-22 修（审查 P0-2）：免密钥渠道的分派必须在 loader 查找**之前**。
  //
  //   原位置在 `const mod = await loader()` 之后 —— 而 kilo-free / opencode-zen-free
  //   都不在 FLOW_MODULES 里（它们没有登录组件），于是：
  //     ① loader === undefined → 进 !loader 分支；
  //     ② handlesProvider 假（START_ENDPOINTS 无它们）、API_KEY_ONLY 也假
  //        → toast「该渠道的登录流程暂未接入弹层」→ return；
  //     ③ 后面的 KEYLESS_PROVIDERS 分支**永远执行不到**。
  //   用户点「保存出网通道」只看到一条误导性 toast，配置根本没提交。
  //
  //   这段只处理「不再需要登录动作」的纯操作，放在最前面最自然。
  if (KEYLESS_PROVIDERS.has(provider)) {
    if (act === "keyless-relay-save") {
      const relay = document.querySelector("#keyless-relay-select");
      const relayId = relay ? relay.value : "";
      try {
        const { apiPut } = await import("../api.js");
        // 占位账号 id 与后端 accounts/keyless.js 的 KEYLESS_ACCOUNT_IDS 一致
        const accountId = `${provider}-keyless`;
        await apiPut(`/api/accounts/${accountId}`, { relayId: relayId || null });
        toast.success(relayId ? "已绑定出网通道" : "已改为跟随全局默认中继");
        onNeedsRerender?.();
      } catch (err) {
        toast.error(err?.message || "保存出网通道失败");
      }
      return;
    }
    // 免密钥渠道没有登录动作，其它 act 一律不处理
    return;
  }

  // ★ 登录修复批 L6：DuMate 专用分支（在通用调度之前）
  //   · login-start：开服务器上的受控浏览器（沿用 startProviderLogin）
  //   · dumate-cancel：关掉那个浏览器窗口 + 清临时 profile，卡片复位
  //   （login-mode 在 dispatch 顶部的通用分支里处理，那里已按 provider 落地状态）
  //
  // ★ 登录体验批 W：主路径换成「网页内登录」（远程浏览器面板）
  //   · remote-login-start  → openRemoteLogin（面板叠在登录弹层之上）
  //   · remote-login-cancel → closeRemotePanel({ cancel: true })（停服务器会话 + 清 profile）
  //   两个 act 必须先于通用调度处理：它们不是「重开登录页」，掉进通用调度会
  //   对 dumate 又发一次 /dumate/start（旧缺陷的翻版）。
  if (provider === "dumate") {
    if (act === "remote-login-start") {
      const label = providerMeta(provider)?.familyLabel || provider;
      await startDumateRemoteLogin({
        provider,
        label,
        // ★ 与 FLOW_MODULES 的 onSuccess 同一收尾：onLogin（刷新列表 / 写回重登标记）
        //   + closeModal（关登录弹层）。dumate-remote.js 内部已按这个语义实现，
        //   这里只把 onLogin 传进去，不另写一套。
        onLogin: onLogin || null,
      });
      return;
    }
    if (act === "remote-login-cancel") {
      await cancelDumateRemoteLogin({ provider });
      return;
    }
    if (act === "dumate-cancel") {
      const { cancelDumateWindow } = await import("../accounts/login-actions.js");
      await cancelDumateWindow(provider);
      return;
    }
    if (act === "login-start") {
      if (startProviderLogin && typeof startProviderLogin === "function") {
        await startProviderLogin(provider);
        return;
      }
    }
    // 粘贴 Cookie 走通用 import-submit 分支（表单字段用 data-import-field 协议）
    if (act !== "import-submit") return;
  }

  const loader = FLOW_MODULES[provider];
  if (!loader) {
    // ③ 通用调度（17 个 platform / qr-poll / device-code / sms）
    if (startProviderLogin && typeof startProviderLogin === "function") {
      const { handlesProvider } = await import("../accounts/login-actions.js");
      if (handlesProvider(provider)) {
        await startProviderLogin(provider);
        return;
      }
    }
    if (API_KEY_ONLY.has(provider)) {
      toast.info(`${provider}：该渠道只支持粘贴凭据导入，没有浏览器登录流程`);
      return;
    }
    toast.info(`${provider}：该渠道的登录流程暂未接入弹层`);
    return;
  }

  const mod = await loader();
  const dom = adapterDom();
  const ctx = { dom };
  const onSuccess = (account) => {
    onLogin?.(account, provider);
    closeModal();
  };


  try {
    // monkeycode
    if (provider === "monkeycode" || provider === "monkeycode-intl") {
      if (act === "sms-send") return void (await mod.sendMonkeycodeSms(ctx));
      if (act === "sms-submit") return void (await mod.submitMonkeycodeSmsLogin(onSuccess, ctx));
      if (act === "wechat-start") return void (await mod.startMonkeycodeWechat(onSuccess, ctx));
      if (act === "login-start") return void (await mod.submitMonkeycodeLogin(provider, onSuccess, ctx));
      return;
    }
    // teleagent
    if (provider === "teleagent") {
      if (act === "sms-send") return void (await mod.sendTeleagent189Sms(provider, ctx));
      if (act === "login-start") return void (await mod.submitTeleagent189Login(provider, onSuccess, ctx));
      if (act === "login-complete") return void (await mod.submitTeleagent189Callback(provider, onSuccess, ctx));
      if (act === "open-auth") return void mod.openTeleagentAuthorize(provider);
      return;
    }
    // autoclaw
    if (provider === "autoclaw-global" || provider === "autoclaw-cn") {
      // ★ 2026-11-22：主按钮走内嵌阿里云滑块（startAutoclawOauth 内部弹窗取参）；
      //   降级按钮 start-manual 走手工粘贴参数。
      if (act === "login-start") {
        const outcome = await mod.startAutoclawOauth(onNeedsRerender, ctx);
        if (outcome === "fallback") toast.info("请展开下方「手工填写参数」继续");
        return;
      }
      if (act === "start-manual") return void (await mod.startAutoclawOauthManual(onNeedsRerender, ctx));
      if (act === "login-complete") return void (await mod.completeAutoclawOauth(onSuccess, ctx));
      return;
    }
    // officeace
    if (provider === "officeace") {
      // ★ 登录修复批 L5：拿到 authUrl 后由**卡片模板**重渲染（露出第 2 步），
      //   组件自己不再往 slot 里画按钮 → 每个动作只有一个入口。
      //   取消：既停轮询，也要把卡片复位回初始态。
      if (act === "login-start") {
        const { patchLoginState } = await import("../accounts/login-actions.js");
        return void (await mod.startOfficeAceFlow(onSuccess, ctx, (patch) => patchLoginState(provider, patch)));
      }
      if (act === "login-complete") return void (await mod.completeOfficeAceWithCallback(ctx));
      if (act === "cancel" || act === "login-cancel") {
        mod.stopOfficeAceLogin();
        const { patchLoginState } = await import("../accounts/login-actions.js");
        patchLoginState(provider, { status: "", message: "", authUrl: null, flowId: null });
        return;
      }
      return;
    }
    // orcaterm
    if (provider === "orcaterm") {
      if (act === "login-start") return void (await mod.submitOrcatermEmail(onSuccess, ctx));
      if (act === "qr-start") return void (await mod.startOrcatermQr(btn.dataset.authKind || btn.getAttribute("data-orca-qr-start") || "wechat", onSuccess, ctx));
      return;
    }
    // paste-oauth 4 个
    if (["accio", "accio-cn", "antigravity", "codearts"].includes(provider)) {
      if (act === "login-start") return void (await mod.startPasteOAuth(provider, () => {}, ctx));
      if (act === "login-complete") return void (await mod.completePasteOAuth(provider, onSuccess, ctx));
      return;
    }
    // ★ LobsterAI（有道）：portal 登录 + 粘贴回调链接。
    //   2026-11-22 补——第一版漏了这段，卡片能渲染但按钮无落点（审查 P0）。
    //   重绘回调用 onNeedsRerender（本文件既有的「只重绘不关弹层」通道），
    //   拿到 authUrl 后要显示链接行，所以必须重绘。
    if (provider === "lobsterai") {
      if (act === "login-start") return void (await mod.startLobsteraiLogin(onNeedsRerender, ctx));
      if (act === "login-complete") return void (await mod.completeLobsteraiLogin(onSuccess, ctx));
      return;
    }
    // ★ Capy（capy.ai）：浏览器登录 + 粘贴 __client cookie。与 LobsterAI 同构：
    //   拿到 authUrl 后要显示链接行，所以 login-start 也走 onNeedsRerender。
    if (provider === "capy") {
      if (act === "login-start") return void (await mod.startCapyLogin(onNeedsRerender, ctx));
      if (act === "login-complete") return void (await mod.completeCapyLogin(onSuccess, ctx));
      return;
    }
    // ★ Amazon Quick（AWS sso-oidc）：三段式粘贴 PKCE。
    //   ① login-start        → 获取发现链接（onNeedsRerender：要显示链接行）
    //   ② discovery-submit   → 解析发现回调 + 生成授权链接（同上）
    //   ③ login-complete     → 粘贴回调完成
    //   ④ json-import        → 导入 quick2api accounts.json
    //
    //   ★ ② 用 act 区分而不是复用 login-start：通用调度把 login-start 当
    //     「重开登录流程」，复用会让「解析并继续」变成「再生成一条发现链接」——
    //     用户粘的链接就白粘了（与 LobsterAI 的 login-complete 缺口同类）。
    if (provider === "amazonquick") {
      if (act === "login-start") {
        // 卡片在第 1 步（未解析发现回调）给的是「获取发现链接」；
        // 第 2 步给的是「重新生成授权链接」。两者看 flow 状态区分：
        // 已经拿到 authUrl → 重新生成授权；否则重新获取发现链接。
        const current = loginStateOf(provider) || {};
        if (current.authUrl) return void (await mod.startAmazonquickAuthorize(onNeedsRerender, ctx));
        return void (await mod.startAmazonquickDiscover(onNeedsRerender, ctx));
      }
      if (act === "discovery-submit") return void (await mod.submitAmazonquickDiscovery(onNeedsRerender, ctx));
      if (act === "login-complete") return void (await mod.completeAmazonquickLogin(onSuccess, ctx));
      if (act === "json-import") return void (await mod.importAmazonquickJson(onSuccess, ctx));
      return;
    }
    // ★ 免密钥渠道的 keyless-relay-save 已上移到 dispatch 最前面
    //   （审查 P0-2：放在这里会因 loader===undefined 被 !loader 分支先 return，
    //    永远执行不到）。这里保留空壳只为说明位置，不要在此重复实现。
  } catch (err) {
    toast.error(err?.message || "登录失败");
  }
}

export { modalState };
