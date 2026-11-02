import { apiPost } from "../api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, loginPoints, loginMethodTabs } from "./login-ui.js";

let state = { phone: "", sent: false };
let emailBusy = false;
let smsBusy = false;
const qrBusy = { wechat: false, wework: false };
const qrRuns = { wechat: 0, wework: 0 };

export function renderOrcatermLoginCard() {
  return loginShell({
    title: "OrcaTerm · 登录",
    desc: "腾讯云微信、企业微信或邮箱登录，成功后自动入池",
    method: "qr",
    attrs: "data-orca-card",
    body: `
      ${loginMethodTabs([
        { id: "wechat", label: "微信扫码", method: "qr" },
        { id: "wework", label: "企业微信", method: "qr" },
        { id: "email", label: "邮箱密码", method: "password" },
      ], "wechat", "data-orca-tab")}
      <div data-orca-pane="wechat">
        <p class="form-hint">使用微信扫码并确认，服务端自动完成腾讯云回调。</p>
        <button type="button" class="btn btn-primary btn-block" data-orca-qr-start="wechat">${icon("activity", 14)} 获取微信二维码</button>
        <div data-orca-qr-wrap="wechat" hidden style="text-align:center"><img data-orca-qr="wechat" alt="腾讯云微信登录二维码" style="max-width:240px;width:100%;border-radius:8px;background:#fff"></div>
        ${loginStatus("", "", 'data-orca-qr-status="wechat"')}
      </div>
      <div data-orca-pane="wework" hidden>
        <p class="form-hint">使用企业微信扫码并确认，服务端自动完成腾讯云回调。</p>
        <button type="button" class="btn btn-primary btn-block" data-orca-qr-start="wework">${icon("activity", 14)} 获取企业微信二维码</button>
        <div data-orca-qr-wrap="wework" hidden style="text-align:center"><img data-orca-qr="wework" alt="腾讯云企业微信登录二维码" style="max-width:240px;width:100%;border-radius:8px;background:#fff"></div>
        ${loginStatus("", "", 'data-orca-qr-status="wework"')}
      </div>
      <div data-orca-pane="email" hidden>
        <div class="form-row"><label>邮箱</label>
          <input type="email" data-orca-email placeholder="you@example.com" autocomplete="username">
        </div>
        <div class="form-row"><label>密码</label>
          <input type="password" data-orca-password placeholder="腾讯云登录密码" autocomplete="current-password">
        </div>
        <button type="button" class="btn btn-primary btn-block" data-orca-email-submit>${icon("check", 14)} 登录并加入账号池</button>
        ${loginStatus("", "", "data-orca-email-status")}
      </div>
      ${loginPoints([
        "登录后自动校验 OrcaTerm 授权，未开通会给出提示",
        "邮箱密码仅用于当次 RSA 加密提交，不落盘",
        "JWT 约 2 小时，网关会自动续期",
        "腾讯云已下线手机号验证码登录，故不提供该入口",
      ])}
    `,
  });
}

function statusOf(card, selector, text, tone = "") {
  const el = card?.querySelector(selector);
  if (!el) return;
  el.hidden = !text;
  el.textContent = text || "";
  el.className = `login-status${tone ? ` is-${tone}` : ""}`;
}

function runToastError(err) {
  const message = err?.message || "登录失败";
  toast.error(message);
  return message;
}

function loginRelayId() {
  return document.querySelector("#login-relay-select")?.value || "";
}

export function switchOrcatermTab(tab) {
  const card = document.querySelector("[data-orca-card]");
  if (!card) return;
  for (const button of card.querySelectorAll("[data-orca-tab]")) {
    const active = button.dataset.orcaTab === tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  }
  for (const pane of card.querySelectorAll("[data-orca-pane]")) pane.hidden = pane.dataset.orcaPane !== tab;
}

export async function startOrcatermQr(kind, onSuccess) {
  if (!["wechat", "wework"].includes(kind) || qrBusy[kind]) return;
  const card = document.querySelector("[data-orca-card]");
  if (!card) return;
  qrBusy[kind] = true;
  const runId = ++qrRuns[kind];
  const statusSelector = `[data-orca-qr-status="${kind}"]`;
  const button = card.querySelector(`[data-orca-qr-start="${kind}"]`);
  if (button) button.disabled = true;
  statusOf(card, statusSelector, "正在获取二维码…");
  const relayId = loginRelayId();
  try {
    const data = await apiPost(`/api/accounts/tencent/${kind}/start`, { relayId });
    const wrap = card.querySelector(`[data-orca-qr-wrap="${kind}"]`);
    const image = card.querySelector(`[data-orca-qr="${kind}"]`);
    if (image) image.src = data.qrDataUrl;
    if (wrap) wrap.hidden = false;
    statusOf(card, statusSelector, kind === "wechat" ? "请使用微信扫码并确认登录" : "请使用企业微信扫码并确认登录");
    const deadline = Date.now() + 10 * 60_000;
    let networkErrors = 0;
    while (Date.now() < deadline && runId === qrRuns[kind]) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      let polled;
      try {
        polled = await apiPost(`/api/accounts/tencent/${kind}/poll`, { flowId: data.flowId, relayId });
        networkErrors = 0;
      } catch (err) {
        networkErrors += 1;
        if (networkErrors >= 3) throw err;
        statusOf(card, statusSelector, `网络波动，正在重试（${networkErrors}/3）…`);
        continue;
      }
      if (polled.status === "waiting" || polled.status === "scanned") {
        statusOf(card, statusSelector, polled.status === "scanned" ? "已扫码，请在手机里确认" : "等待扫码…");
        continue;
      }
      if (polled.status === "ok") {
        statusOf(card, statusSelector, "登录成功，账号已入池", "success");
        toast.success("OrcaTerm 账号已加入账号池");
        onSuccess?.(polled.account);
        return;
      }
      // ── 失败分支：必须按后端真实状态分类，不能一律说「过期」──────────
      // 此前是 `throw new Error(status === "canceled" ? "已取消" : "二维码已过期")`，
      // 于是「换 cookie 失败 / 会话失效 / 需要二次验证」这些都会被显示成
      // 「二维码已过期，请重新获取」——用户扫码确认后看到这句，会以为是码的问题。
      const map = {
        expired: "二维码已过期，请重新获取",
        canceled: "已取消扫码登录",
      };
      const detail = polled.message || polled.error || "";
      throw new Error(map[polled.status] || (detail ? `登录未完成：${detail}` : `登录未完成（状态：${polled.status}）`));
    }
    if (runId === qrRuns[kind]) throw new Error("二维码已过期，请重新获取");
  } catch (err) {
    if (runId === qrRuns[kind]) statusOf(card, statusSelector, runToastError(err), "failed");
  } finally {
    qrBusy[kind] = false;
    if (button) button.disabled = false;
  }
}

export async function submitOrcatermEmail(onSuccess) {
  if (emailBusy) return;
  const card = document.querySelector("[data-orca-card]");
  const mail = card?.querySelector("[data-orca-email]")?.value.trim() || "";
  const password = card?.querySelector("[data-orca-password]")?.value || "";
  if (!mail || !password) {
    toast.error("请填写邮箱与密码");
    return;
  }
  emailBusy = true;
  const button = card?.querySelector("[data-orca-email-submit]");
  if (button) button.disabled = true;
  statusOf(card, "[data-orca-email-status]", "正在加密密码并登录…");
  try {
    const data = await apiPost("/api/accounts/tencent/email/login", { mail, password, relayId: loginRelayId() });
    const passwordInput = card?.querySelector("[data-orca-password]");
    if (passwordInput) passwordInput.value = "";
    statusOf(card, "[data-orca-email-status]", "登录成功，账号已入池", "success");
    toast.success("OrcaTerm 账号已加入账号池");
    onSuccess?.(data?.account);
  } catch (err) {
    statusOf(card, "[data-orca-email-status]", runToastError(err), "failed");
  } finally {
    emailBusy = false;
    if (button) button.disabled = false;
  }
}

// ── 手机短信登录已移除（2026-11）──────────────────────────────
// 腾讯云登录页现在只有「微信登录 / 邮箱登录」两个 Tab，底部是 微信/企业微信/QQ，
// 不再提供手机号验证码入口；sendSmsCodeWithoutLogin 对任何号码（含
// 19999999999 这类不可能注册的号）都返回 PhoneNotSupportLogin。
// 因此 sendOrcatermSms / verifyOrcatermSms 与 /api/accounts/tencent/sms/* 一并下线。
// 保留导出空实现，避免 accounts.js 的旧引用报错。
export async function sendOrcatermSms() {
  toast.error("腾讯云已下线手机号验证码登录，请改用微信扫码或邮箱密码");
}

export async function verifyOrcatermSms() {
  toast.error("腾讯云已下线手机号验证码登录，请改用微信扫码或邮箱密码");
}
