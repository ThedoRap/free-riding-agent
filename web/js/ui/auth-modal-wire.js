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
import { openModal, closeModal } from "../components/modal.js";
import { catalogHtml, authModalHtml, defaultProviderOf } from "../ui/auth-modal.js";
import { providerMeta, FAMILIES } from "../data/channels.js";
import { adapterDom } from "../data/dom-compat.js";
import { toast } from "../toast.js";
import { apiPost } from "../core/api.js";
import {
  startProviderLogin, stopProviderLogin, loginStateOf, configureLoginActions,
  startOauthLogin, isOauthProvider,
  startBaiduLogin, startClineLogin,
  startLoomyPassword, sendLoomySmsCode, verifyLoomySmsCode, startLoomyWechat,
  startKimiworkQr, sendKimiworkSms, verifyKimiworkSms,
  sendAutoclawSms, verifyAutoclawSms,
  sendMusewebOtp, verifyMusewebOtp,
} from "../accounts/login-actions.js";
import { API_KEY_ONLY } from "../data/channels.js";
import { currentLoginRelayId, IMPORT_RELAY_SELECT_ID } from "../components/login-ui.js";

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
};

/** 弹层当前状态 */
const modalState = { family: null, provider: null };

/** 打开渠道目录（弹层 A） */
export function openCatalog(onPick, onLogin) {
  modalState.family = null;
  modalState.provider = null;
  // ★ 通用登录调度的状态变化要反映到卡片上（authUrl / userCode / 等待文案）
  configureLoginActions({
    onState: () => {
      // 重渲染弹层 body（轻量：只换 body，不动弹层壳）
      const overlay = document.querySelector("#modal-root .modal-overlay");
      const body = overlay?.querySelector(".modal-body");
      if (!body || !modalState.family || !modalState.provider) return;
      const prevScroll = body.scrollTop;
      body.innerHTML = authModalHtml(modalState.family, modalState.provider, loginStateOf(modalState.provider) || {});
      body.scrollTop = prevScroll;
      bindBodyHandlers(body, modalState.family, modalState.provider, onLogin);
    },
  });

  // 渠道目录是大网格（20+ 渠道），560px 会挤成很长一列 → 用 md（800px）
  const handle = openModal(catalogHtml(), { title: "添加账号", subtitle: "选择一个渠道", size: "md" });
  handle.overlay.addEventListener("click", (e) => {
    const card = e.target.closest('[data-act="pick-family"]');
    if (!card) return;
    const family = card.dataset.family;
    modalState.family = family;
    const provider = defaultProviderOf(family);
    modalState.provider = provider;
    renderAuthBody(handle, family, provider, onLogin);
  });
  return handle;
}

/** 把弹层的 body 换成「某 family 某 provider 的登录卡」 */
function renderAuthBody(handle, family, provider, onLogin) {
  const body = handle.overlay.querySelector(".modal-body");
  if (!body) return;
  const html = authModalHtml(family, provider, loginStateOf(provider) || {});
  // ★ 尺寸自适应：auth-grid 有 2 卡（登录卡 + 导入卡）时需要更宽。
  //   560px 下两列各剩 ~250px，按钮文字会换行；800px 才放得下。
  //   data-cards 由 authModalHtml 写在 .auth-grid 上，这里直接读它。
  // ★ 用互斥赋值而不是 toggle 两次：两条 width 规则同优先级，
  //   同时命中时谁生效取决于 CSS 顺序 —— 那是隐式依赖，改一次样式就错位。
  const shell = handle.overlay.querySelector(".modal");
  if (shell) {
    const cards = /data-cards="(\d+)"/.exec(html)?.[1];
    const wantAuth = cards === "2";
    shell.classList.remove("modal--auth", "modal--md");
    shell.classList.add(wantAuth ? "modal--auth" : "modal--md");
  }
  body.innerHTML = html;
  bindBodyHandlers(body, family, provider, onLogin);
}

/**
 * 给弹层 body 绑 handlers。
 * ★ 抽成独立函数是因为「登录状态变化 → 重渲染 body」时也要重新绑
 *   （innerHTML 替换会丢掉旧监听）。
 */
function bindBodyHandlers(body, family, provider, onLogin) {
  // provider tab 切换
  body.addEventListener("click", (e) => {
    const chip = e.target.closest('[data-act="pick-provider"]');
    if (!chip) return;
    e.preventDefault();
    const nextProvider = chip.dataset.provider;
    modalState.provider = nextProvider;
    renderAuthBody({ overlay: body.closest(".modal-overlay") }, family, nextProvider, onLogin);
  });

  // 登录动作分发
  body.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === "pick-provider" || act === "pick-family") return;
    if (act === "open-auth") return;
    if (act === "copy") return;
    if (!["login-start", "sms-send", "login-complete", "sms-submit", "wechat-start", "qr-start", "cancel", "import-submit", "login-mode"].includes(act)) return;

    e.preventDefault();
    await dispatch(act, btn, onLogin);
  });
}

/** 按 act + provider 分发到旧组件的流程函数 */
async function dispatch(act, btn, onLogin) {
  const provider = btn.dataset.provider || modalState.provider;
  if (!provider) return;

  // 模式切换（login-mode）：重渲染该 provider 的卡到指定 mode
  if (act === "login-mode") {
    // 新模式 = btn.dataset.mode，用它重渲染
    const mode = btn.dataset.mode;
    const family = modalState.family;
    const handle = { overlay: document.getElementById("modal-root").lastElementChild };
    // 直接改 hidden（比整卡重渲染更轻，且不丢已填值）
    const dom = adapterDom();
    const card = dom.get(`[data-mc-provider="${provider}"]`) || dom.get("[data-orca-card]");
    if (card) {
      for (const tab of card.querySelectorAll("[data-mc-tab], [data-orca-tab]")) {
        const on = (dom.data(tab, "mcTab") || dom.data(tab, "orcaTab")) === mode;
        dom.toggleClass(tab, "is-on", on);
        dom.setAttr(tab, "aria-selected", on ? "true" : "false");
      }
      for (const pane of card.querySelectorAll("[data-mc-pane]")) dom.show(pane, dom.data(pane, "mcPane") === mode);
      for (const pane of card.querySelectorAll("[data-orca-pane]")) dom.show(pane, dom.data(pane, "orcaPane") === mode);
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
            ...(apiKeyOnly ? { authStyle: "x-api-key", loginVia: "manual-apikey" } : {}),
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
  // B 类：独立组件（组件已存在，只缺调用）
  // ══════════════════════════════════════════════════════
  if (provider === "kuku") {
    if (act === "login-start") return void (await startBaiduLogin(provider, () => onLogin?.()));
    return;
  }
  if (provider === "cline-free" || provider === "cline-pass") {
    if (act === "login-start") return void (await startClineLogin(provider, () => onLogin?.()));
    return;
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
      if (act === "login-start") return void (await mod.startAutoclawOauth(() => {}, ctx));
      if (act === "login-complete") return void (await mod.completeAutoclawOauth(onSuccess, ctx));
      return;
    }
    // officeace
    if (provider === "officeace") {
      if (act === "login-start") return void (await mod.startOfficeAceFlow(onSuccess, ctx));
      if (act === "login-complete") return void (await mod.completeOfficeAceWithCallback(ctx));
      if (act === "cancel") { mod.stopOfficeAceLogin(); return; }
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
  } catch (err) {
    toast.error(err?.message || "登录失败");
  }
}

export { modalState };
