/**
 * monkeycode-login.js 改造（C2a-B）
 *
 * ── 改造原则（Lead 的三条硬要求）
 * ① 只把 DOM 访问方式换掉，其余一行不动（不改文案、不改流程顺序、不改错误处理）
 * ② 不传 ctx 时走 legacyDom，旧页面行为逐行等价
 * ③ 每个流程函数签名末尾加 `ctx`（可选），内部 `const dom = ctx?.dom ?? legacyDom()`
 *
 * ── 为什么每个函数内部都 `?? legacyDom()`，而不是模块级一个
 * 模块级 `let dom = legacyDom()` 在 import 期就执行 → 会触碰 document。
 * 这个模块被 tests 导入（dom-adapter.test.js 不导它，但 flow-sequence 静态读它），
 * 而且 C2b 之后 pages-v2 会 import 它。函数内取保证「调用时才碰 DOM」。
 */

import { apiPost } from "../api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, loginPoints, currentLoginRelayId } from "./login-ui.js";
import { legacyDom } from "./dom-adapter.js";

let busy = false;
let wechatBusy = false;
/**
 * 微信扫码轮询的中断代号（2026-11-21）。
 *
 * ── 为什么需要
 *   下面的扫码是 `while (Date.now() < deadline)` + await sleep(2000) 的循环，
 *   最长 10 分钟。用户关掉登录弹层或切到别的 provider 后，这个循环照跑 ——
 *   后台每 2 秒还在打 /wechat/poll（审查实测的轮询泄漏）。
 *   循环没有外部句柄，所以用「递增代号」作废：每次 stop 让代号 +1，
 *   循环体里发现代号变了就立刻退出。
 *
 * ── 为什么用代号而不是 boolean
 *   boolean 复位时旧循环可能"复活"（停止后立刻重新扫码，旧循环看到 true 又接着跑）。
 *   代号单调递增，每个循环记住自己启动时的值，永不混淆。
 */
let wechatPollGen = 0;

/** 停止微信扫码轮询（弹层关闭 / 切换 provider / 返回目录时调用）。 */
export function stopMonkeycodeWechat() {
  wechatPollGen += 1;
  wechatBusy = false;
}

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

/**
 * 写状态行文本 + 语气 + 显隐（与 orcaterm-login.js::statusOf 同一口径）。
 *
 * ★ 2026-11-25：class 改成新设计语言的 `status-line status-line--*`。
 *   旧写法 `login-status is-xxx` 会把卡上 aStatus() 渲染出的
 *   `status-line status-line--pending` 整个替换掉 → 新卡的颜色规则失效。
 *   tone: "" → pending（等待中）｜"failed" → danger｜"success" → success。
 *   显示/隐藏仍走 hidden（`dom.show`）。
 */
export function statusOf(card, selector, text, tone = "", dom = legacyDom()) {
  const status = dom.get(selector, card);
  if (!status) return;
  dom.show(status, !!text);
  dom.setText(status, text || "");
  const toneCls = tone === "failed" ? "danger" : tone === "success" ? "success" : "pending";
  dom.setClassName(status, `status-line status-line--${toneCls}`);
}

function runToastError(err) {
  const message = err?.message || "登录失败";
  toast.error(message);
  return message;
}

export function switchMonkeycodeTab(provider, tab, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get(`[data-mc-provider="${provider}"]`);
  if (!card) return;
  for (const button of dom.getAll("[data-mc-tab]", card)) dom.toggleClass(button, "active", dom.data(button, "mcTab") === tab);
  for (const pane of dom.getAll("[data-mc-pane]", card)) dom.show(pane, dom.data(pane, "mcPane") === tab);
}

export async function submitMonkeycodeLogin(provider, onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get(`[data-mc-provider="${provider}"]`);
  if (!card || busy) return;
  const email = dom.value(dom.get("[data-mc-email]", card)).trim() || "";
  const password = dom.value(dom.get("[data-mc-password]", card)) || "";
  if (!email || !password) return toast.error("请填写邮箱与密码");
  const button = dom.get("[data-mc-submit]", card);
  busy = true;
  dom.setDisabled(button, true);
  statusOf(card, "[data-mc-status]", "正在完成验证码并登录…", "", dom);
  try {
    const data = await apiPost("/api/accounts/monkeycode/login", { provider, email, password, relayId: currentLoginRelayId() });
    statusOf(card, "[data-mc-status]", "登录成功，账号已入池", "success", dom);
    toast.success("MonkeyCode 账号已加入账号池");
    onSuccess?.(data?.account);
  } catch (err) {
    statusOf(card, "[data-mc-status]", runToastError(err), "failed", dom);
  } finally {
    busy = false;
    dom.setDisabled(button, false);
  }
}

export async function sendMonkeycodeSms(ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get('[data-mc-provider="monkeycode"]');
  const phone = dom.value(dom.get("[data-mc-phone]", card)).trim() || "";
  if (!phone) return toast.error("请先填写手机号");
  const button = dom.get("[data-mc-sms-send]", card);
  dom.setDisabled(button, true);
  statusOf(card, "[data-mc-sms-status]", "正在发送验证码…", "", dom);
  try {
    await apiPost("/api/accounts/monkeycode/phone/send", { phone, relayId: currentLoginRelayId() });
    statusOf(card, "[data-mc-sms-status]", "验证码已发送，请查收短信", "success", dom);
  } catch (err) {
    statusOf(card, "[data-mc-sms-status]", runToastError(err), "failed", dom);
  } finally {
    dom.setDisabled(button, false);
  }
}

export async function submitMonkeycodeSmsLogin(onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get('[data-mc-provider="monkeycode"]');
  const phone = dom.value(dom.get("[data-mc-phone]", card)).trim() || "";
  const code = dom.value(dom.get("[data-mc-sms-code]", card)).trim() || "";
  if (!phone || !code) return toast.error("请填写手机号与短信验证码");
  const button = dom.get("[data-mc-sms-submit]", card);
  dom.setDisabled(button, true);
  statusOf(card, "[data-mc-sms-status]", "正在验证并登录…", "", dom);
  try {
    const data = await apiPost("/api/accounts/monkeycode/phone/login", { phone, code, relayId: currentLoginRelayId() });
    statusOf(card, "[data-mc-sms-status]", "登录成功，账号已入池", "success", dom);
    toast.success("MonkeyCode 账号已加入账号池");
    onSuccess?.(data?.account);
  } catch (err) {
    statusOf(card, "[data-mc-sms-status]", runToastError(err), "failed", dom);
  } finally {
    dom.setDisabled(button, false);
  }
}

export async function startMonkeycodeWechat(onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  if (wechatBusy) return;
  const card = dom.get('[data-mc-provider="monkeycode"]');
  if (!card) return;
  wechatBusy = true;
  statusOf(card, "[data-mc-wechat-status]", "正在获取二维码…", "", dom);
  try {
    const relayId = currentLoginRelayId();
    const data = await apiPost("/api/accounts/monkeycode/wechat/start", { relayId });
    const wrap = dom.get("[data-mc-qr-wrap]", card);
    const image = dom.get("[data-mc-qr]", card);
    dom.setAttr(image, "src", data.qrDataUrl);
    dom.show(wrap, true);
    statusOf(card, "[data-mc-wechat-status]", "请使用微信扫码并确认登录", "", dom);
    const flowId = data.flowId;
    const deadline = Date.now() + 10 * 60_000;
    let networkErrors = 0;
    // 记住启动时的代号：stopMonkeycodeWechat() 会让它失效（见模块头的说明）
    const gen = wechatPollGen;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      // 已被停止（弹层关闭 / 切换 provider / 返回目录）→ 静默退出，不弹错误
      if (gen !== wechatPollGen) return;
      let polled;
      try {
        polled = await apiPost("/api/accounts/monkeycode/wechat/poll", { flowId, relayId });
        networkErrors = 0;
      } catch (err) {
        networkErrors += 1;
        if (networkErrors >= 3) throw err;
        statusOf(card, "[data-mc-wechat-status]", `网络波动，正在重试（${networkErrors}/3）…`, "", dom);
        continue;
      }
      if (polled.status === "waiting" || polled.status === "scanned") {
        statusOf(card, "[data-mc-wechat-status]", polled.status === "scanned" ? "已扫码，请在微信里确认" : "等待扫码…", "", dom);
        continue;
      }
      if (polled.status === "ok") {
        statusOf(card, "[data-mc-wechat-status]", "登录成功，账号已入池", "success", dom);
        toast.success("MonkeyCode 账号已加入账号池");
        onSuccess?.(polled.account);
        break;
      }
      throw new Error(polled.status === "canceled" ? "已取消扫码登录" : "二维码已过期，请重新获取");
    }
    throw new Error("二维码已过期，请重新获取");
  } catch (err) {
    statusOf(card, "[data-mc-wechat-status]", runToastError(err), "failed", dom);
  } finally {
    wechatBusy = false;
  }
}
