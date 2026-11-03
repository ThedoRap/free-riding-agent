import { apiPost } from "../api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, loginPoints, currentLoginRelayId } from "./login-ui.js";

let busy = false;
let wechatBusy = false;

export function renderMonkeycodeLoginCard(provider) {
  const isIntl = provider === "monkeycode-intl";
  return loginShell({
    title: isIntl ? "MonkeyCode 国际版 · 邮箱登录" : "MonkeyCode 国内版 · 登录",
    desc: isIntl ? "使用邮箱和密码登录；验证码由服务端自动完成" : "支持邮箱密码、手机短信和微信扫码；验证码由服务端自动完成",
    method: "password",
    attrs: `data-mc-provider="${esc(provider)}"`,
    body: `
      ${!isIntl ? `<div class="tabs" style="margin-bottom:12px">
        <button type="button" class="tab active" data-mc-tab="password">邮箱密码</button>
        <button type="button" class="tab" data-mc-tab="sms">手机短信</button>
        <button type="button" class="tab" data-mc-tab="wechat">微信扫码</button>
      </div>` : ""}
      <div data-mc-pane="password">
        <div class="form-row"><label>邮箱</label><input type="email" data-mc-email autocomplete="username" placeholder="you@example.com"></div>
        <div class="form-row"><label>密码</label><input type="password" data-mc-password autocomplete="current-password" placeholder="账号密码"></div>
        <button type="button" class="btn btn-primary btn-block" data-mc-submit="${esc(provider)}" ${busy ? "disabled" : ""}>${icon("check", 14)} 登录并加入账号池</button>
        ${loginStatus("", "", "data-mc-status")}
      </div>
      ${!isIntl ? `
      <div data-mc-pane="sms" hidden>
        <div class="form-row"><label>手机号</label><input type="tel" data-mc-phone autocomplete="tel" placeholder="11 位手机号"></div>
        <button type="button" class="btn btn-block" data-mc-sms-send>${icon("phone", 14)} 发送短信验证码</button>
        <div class="form-row" style="margin-top:10px"><label>短信验证码</label><input type="text" data-mc-sms-code inputmode="numeric" placeholder="6 位验证码"></div>
        <button type="button" class="btn btn-primary btn-block" data-mc-sms-submit>${icon("check", 14)} 验证并加入账号池</button>
        ${loginStatus("", "", "data-mc-sms-status")}
      </div>
      <div data-mc-pane="wechat" hidden>
        <p class="form-hint">扫码后在微信里确认登录，网关会自动完成回调并入池。</p>
        <button type="button" class="btn btn-primary btn-block" data-mc-wechat-start>${icon("activity", 14)} 获取微信二维码</button>
        <div data-mc-qr-wrap hidden style="text-align:center;margin-top:12px"><img data-mc-qr alt="微信登录二维码" style="max-width:240px;width:100%;border-radius:8px"></div>
        ${loginStatus("", "", "data-mc-wechat-status")}
      </div>` : ""}
      ${loginPoints([
        "登录态有效期 30 天，且上游不提供续期，过期需重新登录",
        "登录成功会自动发现 <code>imageId</code>（无历史任务的账号需手动补）",
        "国内站与国际站账号、模型分别独立",
      ])}
      <p class="form-hint">也可在官方站点登录后，粘贴 <code>monkeycode_ai_session</code> 的 Cookie 值导入。</p>
    `,
  });
}

function statusOf(card, selector, text, tone = "") {
  const status = card?.querySelector(selector);
  if (!status) return;
  status.hidden = !text;
  status.textContent = text || "";
  status.className = `login-status${tone ? ` is-${tone}` : ""}`;
}

function runToastError(err) {
  const message = err?.message || "登录失败";
  toast.error(message);
  return message;
}

export function switchMonkeycodeTab(provider, tab) {
  const card = document.querySelector(`[data-mc-provider="${provider}"]`);
  if (!card) return;
  for (const button of card.querySelectorAll("[data-mc-tab]")) button.classList.toggle("active", button.dataset.mcTab === tab);
  for (const pane of card.querySelectorAll("[data-mc-pane]")) pane.hidden = pane.dataset.mcPane !== tab;
}

export async function submitMonkeycodeLogin(provider, onSuccess) {
  const card = document.querySelector(`[data-mc-provider="${provider}"]`);
  if (!card || busy) return;
  const email = card.querySelector("[data-mc-email]")?.value.trim() || "";
  const password = card.querySelector("[data-mc-password]")?.value || "";
  if (!email || !password) return toast.error("请填写邮箱与密码");
  const button = card.querySelector("[data-mc-submit]");
  busy = true;
  if (button) button.disabled = true;
  statusOf(card, "[data-mc-status]", "正在完成验证码并登录…");
  try {
    const data = await apiPost("/api/accounts/monkeycode/login", { provider, email, password, relayId: currentLoginRelayId() });
    statusOf(card, "[data-mc-status]", "登录成功，账号已入池", "success");
    toast.success("MonkeyCode 账号已加入账号池");
    onSuccess?.(data?.account);
  } catch (err) {
    statusOf(card, "[data-mc-status]", runToastError(err), "failed");
  } finally {
    busy = false;
    if (button) button.disabled = false;
  }
}

export async function sendMonkeycodeSms() {
  const card = document.querySelector('[data-mc-provider="monkeycode"]');
  const phone = card?.querySelector("[data-mc-phone]")?.value.trim() || "";
  if (!phone) return toast.error("请先填写手机号");
  const button = card.querySelector("[data-mc-sms-send]");
  if (button) button.disabled = true;
  statusOf(card, "[data-mc-sms-status]", "正在发送验证码…");
  try {
    await apiPost("/api/accounts/monkeycode/phone/send", { phone, relayId: currentLoginRelayId() });
    statusOf(card, "[data-mc-sms-status]", "验证码已发送，请查收短信", "success");
  } catch (err) {
    statusOf(card, "[data-mc-sms-status]", runToastError(err), "failed");
  } finally {
    if (button) button.disabled = false;
  }
}

export async function submitMonkeycodeSmsLogin(onSuccess) {
  const card = document.querySelector('[data-mc-provider="monkeycode"]');
  const phone = card?.querySelector("[data-mc-phone]")?.value.trim() || "";
  const code = card?.querySelector("[data-mc-sms-code]")?.value.trim() || "";
  if (!phone || !code) return toast.error("请填写手机号与短信验证码");
  const button = card.querySelector("[data-mc-sms-submit]");
  if (button) button.disabled = true;
  statusOf(card, "[data-mc-sms-status]", "正在验证并登录…");
  try {
    const data = await apiPost("/api/accounts/monkeycode/phone/login", { phone, code, relayId: currentLoginRelayId() });
    statusOf(card, "[data-mc-sms-status]", "登录成功，账号已入池", "success");
    toast.success("MonkeyCode 账号已加入账号池");
    onSuccess?.(data?.account);
  } catch (err) {
    statusOf(card, "[data-mc-sms-status]", runToastError(err), "failed");
  } finally {
    if (button) button.disabled = false;
  }
}

export async function startMonkeycodeWechat(onSuccess) {
  if (wechatBusy) return;
  const card = document.querySelector('[data-mc-provider="monkeycode"]');
  if (!card) return;
  wechatBusy = true;
  statusOf(card, "[data-mc-wechat-status]", "正在获取二维码…");
  try {
    const relayId = currentLoginRelayId();
    const data = await apiPost("/api/accounts/monkeycode/wechat/start", { relayId });
    const wrap = card.querySelector("[data-mc-qr-wrap]");
    const image = card.querySelector("[data-mc-qr]");
    if (image) image.src = data.qrDataUrl;
    if (wrap) wrap.hidden = false;
    statusOf(card, "[data-mc-wechat-status]", "请使用微信扫码并确认登录");
    const flowId = data.flowId;
    const deadline = Date.now() + 10 * 60_000;
    let networkErrors = 0;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      let polled;
      try {
        polled = await apiPost("/api/accounts/monkeycode/wechat/poll", { flowId, relayId });
        networkErrors = 0;
      } catch (err) {
        networkErrors += 1;
        if (networkErrors >= 3) throw err;
        statusOf(card, "[data-mc-wechat-status]", `网络波动，正在重试（${networkErrors}/3）…`);
        continue;
      }
      if (polled.status === "waiting" || polled.status === "scanned") {
        statusOf(card, "[data-mc-wechat-status]", polled.status === "scanned" ? "已扫码，请在微信里确认" : "等待扫码…");
        continue;
      }
      if (polled.status === "ok") {
        statusOf(card, "[data-mc-wechat-status]", "登录成功，账号已入池", "success");
        toast.success("MonkeyCode 账号已加入账号池");
        onSuccess?.(polled.account);
        break;
      }
      throw new Error(polled.status === "canceled" ? "已取消扫码登录" : "二维码已过期，请重新获取");
    }
    throw new Error("二维码已过期，请重新获取");
  } catch (err) {
    statusOf(card, "[data-mc-wechat-status]", runToastError(err), "failed");
  } finally {
    wechatBusy = false;
  }
}
