import { apiPost } from "../api.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, loginPoints, currentLoginRelayId } from "./login-ui.js";
import { legacyDom } from "./dom-adapter.js";

/**
 * OfficeAce 登录卡片（纯 HTTP OAuth）。
 *
 * 用户点「发起登录」→ 打开授权链接 → 在华为云页面登录 → 把跳转后地址栏的整条
 * 链接粘回第 2 步 → 完成。网关侧零浏览器进程。
 *
 * ── 2026-11-26（登录修复批 L5）：这张卡原来自己往 slot 里重绘一整套按钮
 *   线上实拍（run-officeace-1.png）：点「发起登录」后，内层组件重绘出的
 *   「打开 / 用这条链接完成登录 / 取消」和外层通用卡的同名按钮**同时出现**，
 *   每个动作都有两个入口；而且刚点完就红字「云端返回里没有授权码」——
 *   可自动回调在上游侧本来就是坏的（见 gateway/officeace-login.js:189-232
 *   的线上实测记录），粘贴链接才是主路径。
 *
 *   现在：**按钮与输入框只由卡片模板（auth-builders.js::buildOfficeAceV2）渲染**，
 *   本组件只做三件事：调接口、写状态行文本、把状态推给卡片（onUpdate → 重渲染）。
 *   这样每个动作天然只有一个入口，也不会再出现「组件用旧文案盖住新模板」。
 */

const POLL_INTERVAL_MS = 2500;

let flow = null;

export function stopOfficeAceLogin() {
  if (!flow) return;
  flow.stopped = true;
  if (flow.timer) clearTimeout(flow.timer);
  flow = null;
}

export function isOfficeAceActive() {
  return Boolean(flow && !flow.stopped);
}

/**
 * 兼容旧调用点（当前无调用方）：只渲染外壳与状态行，按钮仍由卡片模板提供。
 * 保留导出是为了不打断外部引用；它不参与主弹层的渲染路径。
 */
export function renderOfficeAceCard() {
  return loginShell({
    title: "OfficeAce · 授权登录",
    desc: "打开授权链接登录华为云，然后把跳转后地址栏的整条链接粘回来完成",
    method: "link",
    attrs: "data-oa-card",
    body: `${loginStatus("", "", "data-oa-status")}
      ${loginPoints([
        "先打开授权页完成登录，再把跳转后地址栏的整条链接粘回面板",
        "云端自动回调在上游侧不可用，请以粘贴链接为准",
      ])}
    `,
  });
}

/**
 * 发起 OfficeAce 登录。
 *
 * @param {(account?:object)=>void} onSuccess 入池成功回调
 * @param {{dom?:object}} [ctx]
 * @param {(patch:object)=>void} [onUpdate] 把状态推给卡片（wire 用 patchLoginState）
 */
export async function startOfficeAceFlow(onSuccess, ctx, onUpdate, deps = {}) {
  const dom = ctx?.dom ?? legacyDom();
  // deps.apiPost / deps.openWindow 仅测试注入（默认就是真实实现）：
  // 让「点了发起后调了哪个接口、拿到 authUrl 有没有推回卡片」成为行为断言（审查 P2-5）。
  const post = typeof deps.apiPost === "function" ? deps.apiPost : apiPost;
  const openWindow = typeof deps.openWindow === "function" ? deps.openWindow : (u) => window.open(u, "_blank", "noopener,noreferrer");
  const toastErr = deps.toast?.error || toast.error;
  stopOfficeAceLogin();
  flow = { stopped: false, timer: null, authUrl: "", message: "正在发起…", flowId: null, onSuccess: null };
  setStatus("正在发起…", "", dom);
  try {
    // relayId 随请求体发出，否则卡片上的「登录出网通道」不生效。
    // deps.relayId 仅测试注入（Node 里没有 document，读不了选择器）。
    const relayId = typeof deps.relayId === "string" ? deps.relayId : currentLoginRelayId();
    const data = await post("/api/accounts/officeace/login/start", { relayId });
    if (flow.stopped) return;
    flow.relayId = relayId;
    flow.flowId = data.flowId;
    flow.authUrl = data.authUrl || "";
    flow.onSuccess = onSuccess || null;
    // ★ 审查 P2-4：把 onUpdate 存在流程对象上 —— 轮询与「粘贴完成」两个入口
    //   都要能把状态推回卡片，否则提示只在 DOM 上活到下一次整卡重绘。
    flow.onUpdate = typeof onUpdate === "function" ? onUpdate : null;
    flow.message = "第 1 步：在打开的授权页登录华为云";
    setStatus(flow.message, "", dom);
    // 让卡片按「已发起」形态重渲染（露出第 2 步的输入框与授权链接）
    onUpdate?.({ status: "pending", message: flow.message, authUrl: flow.authUrl, flowId: flow.flowId });
    // 自动尝试打开授权页（浏览器可能拦截，所以卡上同时保留可点的「打开授权页」）
    if (flow.authUrl) openWindow(flow.authUrl);
    poll(flow, onSuccess, dom, onUpdate, deps);
  } catch (err) {
    flow.stopped = true;
    setStatus(err?.message || "无法发起 OfficeAce 登录", "failed", dom);
    toastErr(err?.message || "无法发起 OfficeAce 登录");
  }
}

function poll(state, onSuccess, dom = legacyDom(), onUpdate = null, deps = {}) {
  const post = typeof deps.apiPost === "function" ? deps.apiPost : apiPost;
  const tick = async () => {
    if (state.stopped || !state.flowId) return;
    try {
      const data = await post("/api/accounts/officeace/login/poll", {
        flowId: state.flowId,
        relayId: state.relayId ?? currentLoginRelayId(),
      });
      if (state.stopped) return;
      if (data?.status === "success") {
        state.stopped = true;
        setStatus("登录成功，账号已入池", "success", dom);
        (deps.toast?.success || toast.success)("OfficeAce 账号已加入账号池");
        const done = onSuccess;
        stopOfficeAceLogin();
        onUpdate?.({ status: "success", message: "登录成功，账号已入池", authUrl: null });
        if (done) done(data.account);
        return;
      }
      // ① 云端自动回调不可用（上游 /auth/callback 自己 500）：这**不是**错误，
      //    是这条渠道的既定事实 → 用中性语气引导去第 2 步，不用红字。
      //
      // ★ 审查 P2-4：这些提示原先进 DOM 就完了 —— 任何整卡重渲染（切 tab、
      //   轮询推送触发的 onState）都会把它们抹掉，用户就再也看不到「去第 2 步」。
      //   现在**同时**推回登录状态（onUpdate），渲染从状态出发，重绘不丢。
      if (data?.needsPaste) {
        const hint = "没收到云端自动回调（该渠道的自动回调在上游侧不可用）。请把授权后地址栏的整条链接粘到第 2 步，再点「用这条链接完成登录」。";
        // 只在文案变化时推状态，避免每 2.5 秒重绘整卡
        if (state.lastHint !== hint) {
          state.lastHint = hint;
          setStatus(hint, "", dom);
          onUpdate?.({ status: "pending", message: hint, authUrl: state.authUrl || null, needsPaste: true });
        }
        const input = dom.get("[data-oa-callback]");
        if (input && !state.focusedPaste) {
          state.focusedPaste = true;
          dom.focus(input);
        }
      } else if (data?.message) {
        if (state.lastHint !== data.message) {
          state.lastHint = data.message;
          setStatus(data.message, "", dom);
          onUpdate?.({ status: "pending", message: data.message, authUrl: state.authUrl || null });
        }
      }
    } catch (err) {
      if (state.stopped) return;
      const message = err?.message || "轮询失败";
      if (/过期|失效|不存在|expired/i.test(message) || err?.status === 404) {
        state.stopped = true;
        setStatus(message, "failed", dom);
        onUpdate?.({ status: "failed", message, authUrl: state.authUrl || null });
        return;
      }
      setStatus(message, "warn", dom);
    }
    if (!state.stopped) state.timer = setTimeout(tick, POLL_INTERVAL_MS);
  };
  state.timer = setTimeout(tick, 1200);
}

/**
 * 用粘贴回来的回调链接完成登录。
 *
 * 保留已填内容：失败时不要清空输入框（用户还得手动重贴一次很烦）。
 */
export async function completeOfficeAceWithCallback(ctx, deps = {}) {
  const dom = ctx?.dom ?? legacyDom();
  const post = typeof deps.apiPost === "function" ? deps.apiPost : apiPost;
  const toastErr = deps.toast?.error || toast.error;
  if (!flow || flow.stopped) {
    toast.error("请先点「发起登录」，拿到授权页后再回来粘贴链接");
    return;
  }
  const input = dom.get("[data-oa-callback]");
  const callbackUrl = dom.value(input).trim() || "";
  if (!callbackUrl) {
    toast.error("请粘贴授权后浏览器地址栏里的整条链接（含 code=… 与 state=…）");
    return;
  }
  flow.lastCallback = callbackUrl;
  setStatus("正在用链接换取凭据…", "", dom);
  // 先抓住 onUpdate：成功分支里 stopOfficeAceLogin() 会把 flow 置空，
  // 之后再读 flow.onUpdate 就拿不到了（成功态就推不回卡片）。
  const notify = flow.onUpdate;
  const push = (patch) => {
    try { notify?.(patch); } catch { /* 上层回调失败不影响登录 */ }
  };
  try {
    const data = await post("/api/accounts/officeace/login/complete", {
      flowId: flow.flowId,
      callbackUrl,
      relayId: flow.relayId ?? currentLoginRelayId(),
    });
    if (data?.status === "success") {
      setStatus("登录成功，账号已入池", "success", dom);
      (deps.toast?.success || toast.success)("OfficeAce 账号已加入账号池");
      const done = flow.onSuccess;
      stopOfficeAceLogin();
      push({ status: "success", message: "登录成功，账号已入池", authUrl: null });
      if (done) done(data.account);
    } else {
      const message = data?.message || "换取凭据失败";
      setStatus(message, "warn", dom);
      // 审查 P2-4：粘贴路径的提示同样要进登录状态（重绘不丢）
      push({ status: "pending", message, authUrl: flow.authUrl || null });
    }
  } catch (err) {
    const message = err?.message || "换取凭据失败";
    setStatus(message, "failed", dom);
    toastErr(message);
    push({ status: "failed", message, authUrl: flow?.authUrl || null });
  }
}

function setStatus(message, tone = "", dom = legacyDom()) {
  if (flow) flow.message = message;
  const el = dom.get("[data-oa-status]");
  if (!el) return;
  dom.setText(el, message || "");
  dom.setClassName(el, `login-status${tone ? ` is-${tone}` : ""}`);
}
