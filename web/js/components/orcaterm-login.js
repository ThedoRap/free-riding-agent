import { apiPost } from "../api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, loginPoints, loginMethodTabs } from "./login-ui.js";
import { legacyDom } from "./dom-adapter.js";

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

/**
 * 写状态行文本 + 语气 + 显隐。
 *
 * ★ 2026-11-25：class 改成新设计语言的 `status-line status-line--*`。
 *   旧写法 `login-status is-xxx` 会把卡上 aStatus() 渲染出的
 *   `status-line status-line--pending` 整个替换掉 —— 新卡的配色规则
 *   （app.css 的 .status-line--success / --danger）就再也不生效，
 *   状态行永远是一行无色文字。
 *   tone: "" → pending（等待中）｜"failed" → danger｜"success" → success。
 *   显示/隐藏仍走 hidden（`dom.show`）。adapterDom 的 CLASS_MAP 只映射旧名，
 *   这里已经是新名，原样透传。
 */
export function statusOf(card, selector, text, tone = "", dom = legacyDom()) {
  const el = dom.get(selector, card);
  if (!el) return;
  dom.show(el, !!text);
  dom.setText(el, text || "");
  const toneCls = tone === "failed" ? "danger" : tone === "success" ? "success" : "pending";
  dom.setClassName(el, `status-line status-line--${toneCls}`);
}

function runToastError(err) {
  const message = err?.message || "登录失败";
  toast.error(message);
  return message;
}

function loginRelayId(dom = legacyDom()) {
  return dom.value(dom.get("#login-relay-select")) || "";
}

export function switchOrcatermTab(tab, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get("[data-orca-card]");
  if (!card) return;
  for (const button of dom.getAll("[data-orca-tab]", card)) {
    const active = dom.data(button, "orcaTab") === tab;
    dom.toggleClass(button, "active", active);
    dom.setAttr(button, "aria-selected", String(active));
  }
  for (const pane of dom.getAll("[data-orca-pane]", card)) dom.show(pane, dom.data(pane, "orcaPane") === tab);
}

export async function startOrcatermQr(kind, onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  if (!["wechat", "wework"].includes(kind) || qrBusy[kind]) return;
  const card = dom.get("[data-orca-card]");
  if (!card) return;
  qrBusy[kind] = true;
  const runId = ++qrRuns[kind];
  const statusSelector = `[data-orca-qr-status="${kind}"]`;
  const button = dom.get(`[data-orca-qr-start="${kind}"]`, card);
  dom.setDisabled(button, true);
  statusOf(card, statusSelector, "正在获取二维码…", "", dom);
  const relayId = loginRelayId(dom);
  try {
    const data = await apiPost(`/api/accounts/tencent/${kind}/start`, { relayId });
    const wrap = dom.get(`[data-orca-qr-wrap="${kind}"]`, card);
    const image = dom.get(`[data-orca-qr="${kind}"]`, card);
    dom.setAttr(image, "src", data.qrDataUrl);
    dom.show(wrap, true);
    statusOf(card, statusSelector, kind === "wechat" ? "请使用微信扫码并确认登录" : "请使用企业微信扫码并确认登录", "", dom);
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
        statusOf(card, statusSelector, `网络波动，正在重试（${networkErrors}/3）…`, "", dom);
        continue;
      }
      if (polled.status === "waiting" || polled.status === "scanned") {
        statusOf(card, statusSelector, polled.status === "scanned" ? "已扫码，请在手机里确认" : "等待扫码…", "", dom);
        continue;
      }
      if (polled.status === "ok") {
        statusOf(card, statusSelector, "登录成功，账号已入池", "success", dom);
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
    if (runId === qrRuns[kind]) statusOf(card, statusSelector, runToastError(err), "failed", dom);
  } finally {
    qrBusy[kind] = false;
    dom.setDisabled(button, false);
  }
}

export async function submitOrcatermEmail(onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  if (emailBusy) return;
  const card = dom.get("[data-orca-card]");
  const mail = dom.value(dom.get("[data-orca-email]", card)).trim() || "";
  const password = dom.value(dom.get("[data-orca-password]", card)) || "";
  if (!mail || !password) {
    toast.error("请填写邮箱与密码");
    return;
  }
  emailBusy = true;
  const button = dom.get("[data-orca-email-submit]", card);
  dom.setDisabled(button, true);
  statusOf(card, "[data-orca-email-status]", "正在加密密码并登录…", "", dom);
  try {
    const data = await apiPost("/api/accounts/tencent/email/login", { mail, password, relayId: loginRelayId() });
    const passwordInput = dom.get("[data-orca-password]", card);
    dom.setValue(passwordInput, "");
    statusOf(card, "[data-orca-email-status]", "登录成功，账号已入池", "success", dom);
    toast.success("OrcaTerm 账号已加入账号池");
    onSuccess?.(data?.account);
  } catch (err) {
    statusOf(card, "[data-orca-email-status]", runToastError(err), "failed", dom);
  } finally {
    emailBusy = false;
    dom.setDisabled(button, false);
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
