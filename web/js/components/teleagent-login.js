import { apiPost } from "../api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, loginPoints, loginMethodTabs, currentLoginRelayId } from "./login-ui.js";
// 把两步流程的状态写进卡片渲染的数据源（见 submitTeleagent189Login 的注释）
import { patchLoginState } from "../accounts/login-actions.js";
import { legacyDom } from "./dom-adapter.js";

/**
 * TeleAgent（天翼 AI）· 天翼账号登录卡。
 *
 * ── 为什么改成 HTTP 登录 ───────────────────────────────────
 * 原来的「授权页跳转 + 回调」不可用：`master-auth` 页面会按 `redirect_uri`
 * 精确匹配白名单，我们的回调地址不在名单内，页面直接提示
 * 「手机号登录服务可能异常，请使用账号登录」并禁用手机号入口。
 *
 * 实际登录框是 iframe 加载的**天翼账号统一登录**（open.e.189.cn，appKey=9393352539）。
 * 它的 `lt` / `reqid` 由服务端签发并与会话绑定，纯 HTTP 拿不到，
 * 所以第一步由浏览器打开一次登录页、把这两个值交给网关（sessionId），
 * 之后「发验证码 / 提交登录」全部走 HTTP —— 与 Loomy 同一套模式。
 *
 * ⚠ 该 appKey 的 iframe 里只有「短信登录 / 扫码登录」，没有密码登录 Tab
 *   （`#j-psw-box` 是 display:none），所以这里只提供短信登录。
 */

const state = new Map(); // provider → { sessionId, phone, sent }

export function stopTeleagent189(provider = "teleagent") {
  state.delete(provider);
}

export function renderTeleagent189Card(provider = "teleagent") {
  const s = state.get(provider) || {};
  return loginShell({
    title: "TeleAgent · 天翼账号登录",
    desc: "天翼短信验证 → 走一次授权页 → 粘贴回调链接换取 JWT",
    method: "sms",
    attrs: `data-ta-card="${esc(provider)}"`,
    body: `
      <div class="form-row">
        <label>手机号</label>
        <input type="tel" data-ta-phone value="${esc(s.phone || "")}" placeholder="11 位手机号" autocomplete="username">
      </div>
      <button type="button" class="btn btn-secondary btn-block" data-ta-send>
        ${icon("link", 14)} ${s.sent ? "重新发送验证码" : "发送验证码"}
      </button>
      <div class="form-row" style="margin-top:8px">
        <label>短信验证码</label>
        <input type="text" inputmode="numeric" data-ta-code placeholder="6 位验证码" autocomplete="one-time-code">
      </div>
      <button type="button" class="btn btn-primary btn-block" data-ta-login>
        ${icon("check", 14)} 验证天翼账号
      </button>
      ${loginStatus("", "", "data-ta-status")}

      ${
        s.needAuthorize
          ? `<div class="form-row" style="margin-top:14px;padding-top:12px;border-top:1px dashed var(--border)">
        <label>第二步 · 授权并粘回链接</label>
        <p class="form-hint">
          点下面按钮打开授权页并同意授权；页面跳到
          <code>…/cowork/auth?code=…</code> 后，把地址栏整条链接复制回来贴到下面。
        </p>
        <button type="button" class="btn btn-secondary btn-block" data-ta-open-auth>
          ${icon("external", 14)} 打开授权页
        </button>
        <input type="url" data-ta-callback placeholder="粘贴含 code=… 的回调链接" style="margin-top:8px">
        <button type="button" class="btn btn-primary btn-block" data-ta-complete style="margin-top:8px">
          ${icon("check", 14)} 用这条链接完成登录
        </button>
        <div data-ta-auth-status></div>
      </div>`
          : ""
      }

      ${loginPoints([
        "登录会话由网关自动建立（getOpenLoginUrl → unifyAccountLogin），无需复制会话链接",
        "天翼短信登录只验证账号；TeleAgent 的 JWT 需再走一次授权页（上游凭证体系不同）",
        "授权页跳转后地址栏会带 code，整条贴回来即可入池",
      ])}
    `,
  });
}

function card(provider, dom = legacyDom()) {
  return dom.get(`[data-ta-card="${provider}"]`);
}

function setStatus(provider, text, tone = "", dom = legacyDom()) {
  const el = dom.get("[data-ta-status]", card(provider, dom));
  if (!el) return;
  dom.show(el, !!text);
  dom.setText(el, text || "");
  dom.setClassName(el, `login-status${tone ? ` is-${tone}` : ""}`);
}

/**
 * 建立登录会话（全自动）。
 *
 * 不传任何参数 —— 服务端自己走
 *   getOpenLoginUrl → unifyAccountLogin.do(302) → 从 Location 取 lt/reqid
 * 拿到会话。用户既不用打开浏览器，也不用复制链接。
 */
export async function startTeleagent189Session(provider = "teleagent") {
  try {
    const data = await apiPost("/api/accounts/teleagent/189/session", { relayId: currentLoginRelayId() });
    const s = state.get(provider) || {};
    s.sessionId = data?.sessionId || "";
    state.set(provider, s);
    return data;
  } catch (err) {
    toast.error(err?.message || "建立登录会话失败");
    return null;
  }
}

/** 确保有可用会话：没有就自动建一个。 */
async function ensureSession(provider) {
  const s = state.get(provider) || {};
  if (s.sessionId) return s.sessionId;
  const data = await startTeleagent189Session(provider);
  return data?.sessionId || "";
}

/** 第二步：发送短信验证码。 */
export async function sendTeleagent189Sms(provider = "teleagent", ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const el = card(provider, dom);
  const phone = dom.value(dom.get("[data-ta-phone]", el)).trim() || "";
  if (!/^1[3-9]\d{9}$/.test(phone)) {
    toast.error("请填写正确的 11 位手机号");
    return;
  }
  setStatus(provider, "正在建立登录会话…", "", dom);
  // 会话自动获取：失败时 ensureSession 已经 toast 过，这里直接返回
  const sessionId = await ensureSession(provider);
  if (!sessionId) {
    setStatus(provider, "登录会话建立失败", "failed", dom);
    return;
  }
  const s = state.get(provider) || {};
  s.phone = phone;
  state.set(provider, s);
  setStatus(provider, "正在发送验证码…", "", dom);
  try {
    const data = await apiPost("/api/accounts/teleagent/189/sms/send", {
      sessionId,
      phone,
      relayId: currentLoginRelayId(),
    });
    s.sent = true;
    state.set(provider, s);
    setStatus(provider, data?.message || "验证码已发送", "success", dom);
    toast.success("验证码已发送");
  } catch (err) {
    // 428 = 需要行为验证码（滑块）。天翼的滑块按会话绑定，跨域 iframe 无效，
    // 所以走同源代理页 + 弹窗，让用户自己拖（见 teleagent-captcha.js）。
    if (err?.status === 428) {
      setStatus(provider, "需要完成滑块验证，正在打开…", "", dom);
      const { openTeleagentCaptchaModal } = await import("./teleagent-captcha.js");
      openTeleagentCaptchaModal(provider, {
        // 用外层这个确定非空的 sessionId（ensureSession 刚拿到的）
        sessionId,
        phone,
        onPassed: () => {
          const cur = state.get(provider) || {};
          cur.sent = true;
          cur.phone = phone;
          state.set(provider, cur);
          setStatus(provider, "验证码已发送，请查收短信", "success", dom);
        },
      });
      return;
    }
    setStatus(provider, err?.message || "发送失败", "failed", dom);
    toast.error(err?.message || "发送失败");
  }
}

/** 第三步：提交登录并换取 JWT。 */
export async function submitTeleagent189Login(provider = "teleagent", onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const el = card(provider, dom);
  const phone = dom.value(dom.get("[data-ta-phone]", el)).trim() || "";
  const code = dom.value(dom.get("[data-ta-code]", el)).trim() || "";
  if (!phone || !code) {
    toast.error("请填写手机号与验证码");
    return;
  }
  // 会话可能已过期（8 分钟 TTL）：自动重建一次，不要逼用户重来
  const sessionId = await ensureSession(provider);
  if (!sessionId) {
    setStatus(provider, "登录会话建立失败", "failed", dom);
    return;
  }
  setStatus(provider, "正在验证天翼账号…", "", dom);
  try {
    const data = await apiPost("/api/accounts/teleagent/189/login", {
      sessionId,
      mode: "sms",
      phone,
      code,
      relayId: currentLoginRelayId(),
    });
    const s = state.get(provider) || {};
    s.phone = phone;
    s.needAuthorize = true;
    s.authorizeUrl = data?.authorizeUrl || "";
    state.set(provider, s);
    /**
     * ★ 2026-11-21：把「已进入第二步」的状态同步进**卡片渲染的数据源**。
     *
     * ── 原缺陷（审查实测的 P0）
     *   needAuthorize 只写进本模块的私有 Map，而弹层卡片是从
     *   login-actions 的 logins 渲染的（auth-builders 读 flow.needAuthorize）
     *   → 「第二步 · 授权并粘回链接」的按钮**永远不渲染**；
     *   同时下面调了 onSuccess?.(null)，而 wire 的 onSuccess 会 closeModal()
     *   → 验证通过的瞬间弹层就关了，用户根本没机会看到第二步。
     *
     * ── 现在
     *   ① 写进 loginState（触发 onStateChange → 弹层重绘，露出第二步）
     *   ② 不再调 onSuccess —— 它的语义是「登录完成、可以关弹层了」，
     *      而这一步只是「天翼账号验过了，还差授权」
     */
    patchLoginState(provider, {
      needAuthorize: true,
      authorizeUrl: s.authorizeUrl,
      phone,
      // ★ 用契约内的 "pending" 而不是自造 "authorizing"：
      //   状态枚举是 "" | "pending" | "success" | "failed"（auth-builders 的
      //   STATUS_ENUM），自造值会落进「历史遗留兼容」分支 —— 现在因为 message
      //   非空所以渲染正确，但一旦 message 为空就会把 "authorizing" 当文案显示。
      status: "pending",
      message: "天翼账号已验证，请继续第二步授权",
    });
    setStatus(provider, "天翼账号验证通过，请继续第二步授权", "success", dom);
    toast.success("天翼账号验证通过");
  } catch (err) {
    setStatus(provider, err?.message || "登录失败", "failed", dom);
    toast.error(err?.message || "登录失败");
  }
}

/** 第二步：打开授权页（用户在其中完成授权）。 */
export function openTeleagentAuthorize(provider = "teleagent") {
  const s = state.get(provider) || {};
  const url = s.authorizeUrl || "https://agent.teleai.com.cn/superCowork/sapi/cowork/auth";
  window.open(url, "_blank", "noopener,noreferrer");
}

/** 第二步：用粘贴回来的回调链接换 JWT 入池。 */
export async function submitTeleagent189Callback(provider = "teleagent", onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const el = card(provider, dom);
  const callbackUrl = dom.value(dom.get("[data-ta-callback]", el)).trim() || "";
  const s = state.get(provider) || {};
  const statusEl = dom.get("[data-ta-auth-status]", el);
  const setAuthStatus = (text, tone) => {
    if (!statusEl) return;
    dom.show(statusEl, !!text);
    dom.setText(statusEl, text || "");
    dom.setClassName(statusEl, `login-status${tone ? ` is-${tone}` : ""}`);
  };
  if (!callbackUrl) {
    toast.error("请粘贴授权后地址栏里的整条链接");
    return;
  }
  setAuthStatus("正在换取 JWT…");
  try {
    const data = await apiPost("/api/accounts/teleagent/189/complete", {
      callbackUrl,
      phone: s.phone || "",
      relayId: currentLoginRelayId(),
    });
    setAuthStatus("登录成功，账号已入池", "success");
    toast.success("TeleAgent 账号已加入账号池");
    state.delete(provider);
    /**
     * ★ 2026-11-21：走 setLogin 的 success 分支复位共享状态。
     *   不这么做的话，needAuthorize/authorizeUrl 会永远留在 logins 里，
     *   下次打开该渠道卡片会渲染出陈旧的第二步（审查实测 R3.3b）。
     *   onSuccess 随后关闭弹层，用户看不到中间态，但重开就干净了。
     */
    patchLoginState(provider, { status: "success" });
    onSuccess?.(data?.account);
  } catch (err) {
    setAuthStatus(err?.message || "换码失败", "failed");
    toast.error(err?.message || "换码失败");
  }
}
