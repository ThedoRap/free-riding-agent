import { apiPost, apiGet } from "../api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, loginPoints, currentLoginRelayId } from "./login-ui.js";
import { legacyDom } from "./dom-adapter.js";

/**
 * OfficeAce 登录卡片（纯 HTTP OAuth，服务端轮询取码）。
 *
 * 用户点「发起登录」→ 打开授权链接 → 在华为云页面登录 → 回到面板等几秒。
 * 网关侧零浏览器进程：授权回调页在云端、不往本机跳，服务端只要轮询
 * `/v1/claw/auth/code` 就能把授权码取回来（见 gateway/officeace-login.js）。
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

export function renderOfficeAceCard() {
  const active = isOfficeAceActive();
  return loginShell({
    title: "OfficeAce · 授权登录",
    desc: "打开授权链接登录华为云；云端回调异常时可把地址栏链接粘回来完成",
    method: "link",
    attrs: "data-oa-card",
    body: `
      <div data-oa-slot>
        ${active
          ? `<div class="form-row"><label>授权链接</label>
               <div style="display:flex;gap:6px">
                 <input type="text" data-oa-url readonly value="${esc(flow.authUrl || "")}" style="flex:1">
                 <button type="button" class="btn btn-sm" data-oa-open>${icon("external", 13)} 打开</button>
               </div>
             </div>
             ${loginStatus(flow.message || "等待授权…", "pending", "data-oa-status")}
             <div class="form-row" style="margin-top:10px">
               <label>回调链接（云端未回传授权码时用）</label>
               <input type="text" data-oa-callback placeholder="https://agentarts…/v1/claw/auth/callback?code=...&state=...">
             </div>
             <button type="button" class="btn btn-sm" data-oa-complete>${icon("check", 13)} 用这条链接完成登录</button>
             <button type="button" class="btn btn-sm" data-oa-cancel>${icon("x", 13)} 取消</button>`
          : `<button type="button" class="btn btn-primary btn-block" data-oa-start>
               ${icon("zap", 15)} 发起登录
             </button>`}
      </div>
      ${loginPoints([
        "授权回调在云端，网关轮询取码，无需本机端口与浏览器",
        "若提示「云端未回传授权码」，把浏览器地址栏里 <code>…/v1/claw/auth/callback?code=…</code> 整条链接粘到上面",
        "登录成功会自动换取网关凭据（<code>model_app_key</code> 不过期）",
        "新账号首次登录会自动开通服务（<code>client-subscription</code>）",
      ])}
    `,
  });
}

export async function startOfficeAceFlow(onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  stopOfficeAceLogin();
  flow = { stopped: false, timer: null, authUrl: "", message: "正在发起…", flowId: null, onSuccess: null };
  repaint(dom);
  try {
    // relayId 随请求体发出，否则卡片上的「登录出网通道」不生效
    const relayId = currentLoginRelayId();
    const data = await apiPost("/api/accounts/officeace/login/start", { relayId });
    if (flow.stopped) return;
    flow.relayId = relayId;
    flow.flowId = data.flowId;
    flow.authUrl = data.authUrl || "";
    flow.onSuccess = onSuccess || null;
    flow.message = "请在打开的页面登录华为云账号";
    repaint(dom);
    // 自动尝试打开授权页（浏览器可能拦截，所以同时保留可点击的链接）
    if (flow.authUrl) window.open(flow.authUrl, "_blank", "noopener,noreferrer");
    poll(flow, onSuccess, dom);
  } catch (err) {
    flow.stopped = true;
    repaint(dom);
    toast.error(err?.message || "无法发起 OfficeAce 登录");
  }
}

function poll(state, onSuccess, dom = legacyDom()) {
  const tick = async () => {
    if (state.stopped || !state.flowId) return;
    try {
      const data = await apiPost("/api/accounts/officeace/login/poll", {
        flowId: state.flowId,
        relayId: state.relayId || currentLoginRelayId(),
      });
      if (state.stopped) return;
      if (data?.status === "success") {
        state.stopped = true;
        setStatus("登录成功，账号已入池", "success", dom);
        toast.success("OfficeAce 账号已加入账号池");
        stopOfficeAceLogin();
        repaint();
        if (onSuccess) onSuccess(data.account);
        return;
      }
      if (data?.message) setStatus(data.message, "", dom);
      // 云端没回传 code：保持轮询但明确提示用户改用粘贴
      if (data?.needsPaste) {
        state.needsPaste = true;
        const input = dom.get("[data-oa-callback]");
        dom.focus(input);
      }
    } catch (err) {
      if (state.stopped) return;
      const message = err?.message || "轮询失败";
      if (/过期|失效|不存在|expired/i.test(message) || err?.status === 404) {
        state.stopped = true;
        setStatus(message, "failed", dom);
        repaint();
        return;
      }
      setStatus(message, "warn", dom);
    }
    if (!state.stopped) state.timer = setTimeout(tick, POLL_INTERVAL_MS);
  };
  state.timer = setTimeout(tick, 1200);
}

function repaint(dom = legacyDom()) {
  const card = dom.get("[data-oa-card]");
  if (!card) return;
  const slot = dom.get("[data-oa-slot]", card);
  if (!slot) return;
  if (!flow || flow.stopped) {
    dom.setHTML(slot, `<button type="button" class="btn btn-primary btn-block" data-oa-start>
      ${icon("zap", 15)} 发起登录
    </button>`);
    return;
  }
  // 输入框常驻：云端回调 500 时轮询永远拿不到码，粘贴链接是唯一出路
  // （见 gateway/officeace-login.js completeOfficeAceLoginWithCallbackUrl 注释）
  dom.setHTML(slot, `<div class="form-row"><label>授权链接</label>
      <div style="display:flex;gap:6px">
        <input type="text" data-oa-url readonly value="${esc(flow.authUrl || "")}" style="flex:1">
        <button type="button" class="btn btn-sm" data-oa-open>${icon("external", 13)} 打开</button>
      </div>
    </div>
    ${loginStatus(flow.message || "等待授权…", "pending", "data-oa-status")}
    <div class="form-row" style="margin-top:10px">
      <label>回调链接（云端未回传授权码时用）</label>
      <input type="text" data-oa-callback value="${esc(flow.lastCallback || "")}" placeholder="https://agentarts…/v1/claw/auth/callback?code=...&state=...">
    </div>
    <button type="button" class="btn btn-sm" data-oa-complete>${icon("check", 13)} 用这条链接完成登录</button>
    <button type="button" class="btn btn-sm" data-oa-cancel>${icon("x", 13)} 取消</button>`);
}

/**
 * 用粘贴回来的回调链接完成登录。
 *
 * 保留已填内容：失败时不要清空输入框（用户还得手动重贴一次很烦）。
 */
export async function completeOfficeAceWithCallback(ctx) {
  const dom = ctx?.dom ?? legacyDom();
  if (!flow || flow.stopped) return;
  const input = dom.get("[data-oa-callback]");
  const callbackUrl = dom.value(input).trim() || "";
  if (!callbackUrl) {
    toast.error("请粘贴授权后浏览器地址栏里的整条链接");
    return;
  }
  flow.lastCallback = callbackUrl;
  setStatus("正在用链接换取凭据…", "", dom);
  try {
    const data = await apiPost("/api/accounts/officeace/login/complete", {
      flowId: flow.flowId,
      callbackUrl,
      relayId: flow.relayId || currentLoginRelayId(),
    });
    if (data?.status === "success") {
      setStatus("登录成功，账号已入池", "success", dom);
      toast.success("OfficeAce 账号已加入账号池");
      const done = flow.onSuccess;
      stopOfficeAceLogin();
      repaint(dom);
      if (done) done(data.account);
    } else {
      setStatus(data?.message || "换取凭据失败", "warn", dom);
    }
  } catch (err) {
    setStatus(err?.message || "换取凭据失败", "failed", dom);
    toast.error(err?.message || "换取凭据失败");
  }
}

function setStatus(message, tone = "", dom = legacyDom()) {
  if (flow) flow.message = message;
  const el = dom.get("[data-oa-status]");
  if (!el) return;
  dom.setText(el, message || "");
  dom.setClassName(el, `login-status${tone ? ` is-${tone}` : ""}`);
}
