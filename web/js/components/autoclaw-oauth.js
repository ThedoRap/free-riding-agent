import { apiPost, apiGet } from "../api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, loginPoints, currentLoginRelayId } from "./login-ui.js";
import { legacyDom } from "./dom-adapter.js";

/**
 * AutoClaw 国际版 OAuth 卡片（Zai / Google）。
 *
 * ── 为什么国际版要单独一张卡 ────────────────────────────────
 * 两个地区的官方登录方式不一样：国内版只有手机验证码，国际版只有 OAuth
 * （它的登录页在海外构建里把手机表单当死代码消除了）。国际版用户大量是用
 * Google / 邮箱注册、没绑手机号的人，给他们手机验证码入口等于给一个必然
 * 失败的按钮。
 *
 * ── 为什么中间要用户手动填两样东西 ──────────────────────────
 *   1. 阿里云验证码参数：上游第②步强制校验，且实测这个场景**不支持无痕模式**，
 *      只有真人过弹窗才行 —— 这一步本来就只能人做，放在用户自己的浏览器里
 *      最合理（也免了在服务器上跑浏览器）。
 *   2. 回调链接：回调地址是 `http://localhost:18432/auth/callback-{zai|google}`，
 *      那是**用户自己电脑**的 localhost，网关收不到，所以让他把地址栏粘回来
 *      （与 Accio / CodeArts / Trae 同一手法）。
 */

const state = { flowId: "", authUrl: "", vendor: "zai", loading: false };

export function stopAutoclawOauth() {
  state.flowId = "";
  state.authUrl = "";
}

export function renderAutoclawOauthCard() {
  return loginShell({
    title: "AutoClaw 国际版 · 授权登录",
    desc: "Zai / Google 授权；国际版的官方主登录方式，没有手机验证码入口",
    method: "link",
    attrs: "data-acl-oauth",
    body: `
      <div class="form-row"><label>验证方式</label>
        <select class="select" data-acl-vendor>
          <option value="zai" ${state.vendor === "zai" ? "selected" : ""}>Zai 账号</option>
          <option value="google" ${state.vendor === "google" ? "selected" : ""}>Google 账号</option>
        </select>
      </div>
      <div class="form-row"><label>阿里云验证码参数</label>
        <textarea rows="3" data-acl-captcha placeholder="ali_captcha_verify_param 的值（很长的一串）"></textarea>
      </div>
      <button type="button" class="btn btn-primary btn-block" data-acl-start>${icon("external", 14)} 获取授权链接</button>
      <div data-acl-slot>
        ${state.authUrl
          ? `<div class="auth-url-row">
               <code class="auth-url">${esc(state.authUrl)}</code>
               <a class="btn btn-sm" href="${esc(state.authUrl)}" target="_blank" rel="noopener noreferrer">${icon("external", 13)} 打开</a>
             </div>
             <div class="form-row" style="margin-top:10px">
               <label>回调链接（整条粘贴）</label>
               <input type="text" data-acl-callback placeholder="http://localhost:18432/auth/callback-zai?code=...&state=...">
             </div>
             <button type="button" class="btn btn-block" data-acl-complete>${icon("check", 14)} 完成登录</button>`
          : ""}
      </div>
      ${loginStatus("", "", "data-acl-status")}
      ${loginPoints([
        "第 1 步要过阿里云验证码：在浏览器里过一次，把参数复制回来",
        "回调跳到 <code>localhost:18432</code>（<strong>打不开是正常的</strong>），把地址栏整条链接粘回来",
        "国内版不走这里：国内版官方登录方式是手机验证码，见 CN 标签页",
      ])}
      <p class="form-hint">
        拿验证码参数：在浏览器打开
        <a href="https://autoglm.autoglm.ai" target="_blank" rel="noopener noreferrer">autoglm.autoglm.ai</a>
        点登录 → 选 Zai/Google → 完成滑块 → 开发者工具 Network 里找 <code>ali_captcha_verify_param</code>。
      </p>
    `,
  });
}

function setStatus(message, tone = "", dom = legacyDom()) {
  const el = dom.get("[data-acl-status]");
  if (!el) return;
  dom.show(el, !!message);
  dom.setText(el, message || "");
  dom.setClassName(el, `login-status${tone ? ` is-${tone}` : ""}`);
}

export async function startAutoclawOauth(onRerender, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get("[data-acl-oauth]");
  const vendor = dom.value(dom.get("[data-acl-vendor]", card)) || "zai";
  const captchaParam = dom.value(dom.get("[data-acl-captcha]", card)).trim() || "";
  if (!captchaParam) {
    toast.error("请先填入阿里云验证码参数");
    return;
  }
  setStatus("正在向 AutoClaw 申请授权地址…", "", dom);
  try {
    const relayId = currentLoginRelayId();
    const data = await apiPost("/api/accounts/autoclaw/oauth/start", {
      provider: "autoclaw-global",
      vendor,
      captchaParam,
      relayId,
    });
    state.relayId = relayId;
    state.flowId = data.flowId;
    state.authUrl = data.authUrl;
    state.vendor = vendor;
    if (onRerender) onRerender();
    window.open(data.authUrl, "_blank", "noopener,noreferrer");
    toast.info("请在打开的页面完成授权，然后把地址栏链接粘回来");
  } catch (err) {
    setStatus(err?.message || "获取授权地址失败", "failed", dom);
    toast.error(err?.message || "获取授权地址失败");
  }
}

export async function completeAutoclawOauth(onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get("[data-acl-oauth]");
  const callbackUrl = dom.value(dom.get("[data-acl-callback]", card)).trim() || "";
  if (!callbackUrl) {
    toast.error("请粘贴浏览器地址栏里的回调链接");
    return;
  }
  setStatus("正在换取凭证…", "", dom);
  try {
    const data = await apiPost("/api/accounts/autoclaw/oauth/complete", {
      flowId: state.flowId,
      callbackUrl,
      relayId: state.relayId || currentLoginRelayId(),
    });
    setStatus("登录成功，账号已入池", "success", dom);
    toast.success("AutoClaw 国际版账号已加入账号池");
    stopAutoclawOauth();
    if (onSuccess) onSuccess(data?.account);
  } catch (err) {
    setStatus(err?.message || "登录失败", "failed", dom);
    toast.error(err?.message || "登录失败");
  }
}
