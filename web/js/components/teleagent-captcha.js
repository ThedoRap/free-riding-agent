import { apiPost } from "../api.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { openModal } from "./modal.js";

/**
 * teleagent-captcha.js — 天翼滑块弹窗。
 *
 * ── 为什么必须同源代理 ────────────────────────────────────
 * 实测（2026-11）：天翼的滑块结果按**会话**绑定 —— 同一个手机号换一个
 * lt/reqid 会话，依然要求重新滑动。所以：
 *   ✗ 直接 iframe 打开 open.e.189.cn：那是浏览器的另一个会话，
 *     用户在里面拖完，网关这边照样 20101。
 *   ✓ 把 189 的页面经网关**同源代理**（/189/proxy/…）后嵌入：
 *     页面里的请求都打到网关域，cookie 与业务会话一致，
 *     用户拖的滑块才会落在网关这一侧。
 *
 * ── 交互 ─────────────────────────────────────────────────
 * 弹窗里是代理页面；用户拖滑块的同时，前端每 2 秒探一次
 * /189/captcha/probe —— 一旦通过，后端会顺手把验证码发出去，
 * 弹窗自动关闭并回到「填验证码」这一步。
 */

const PROXY_BASE = "/api/accounts/teleagent/189/proxy";

/** 代理页地址（189 的登录页，同源化）。 */
function proxyIndexUrl(sessionId) {
  // 带上 sessionId 只是给排查用；真正的会话靠 cookie。
  // `_t` 是缓存击穿：代理页里会改写 App.js 的 domain，
  // 浏览器一旦缓存了改写前的脚本就会绕过代理直连 open.e.189.cn（CORS 报错）。
  const q = new URLSearchParams({
    appId: "9393352539",
    sessionId,
    _t: String(Date.now()),
  });
  return `${PROXY_BASE}/api/logbox/separate/web/index.html?${q.toString()}`;
}

/**
 * 打开滑块弹窗。
 *
 * @param {string} provider
 * @param {{ sessionId: string, phone: string, onPassed: () => void }} opts
 */
export function openTeleagentCaptchaModal(provider, { sessionId, phone, onPassed }) {
  const html = `
    <div class="ta-captcha-wrap">
      <p class="form-hint" style="margin-bottom:10px">
        天翼要求完成行为验证码。请在下面的框里<strong>拖动滑块</strong>；
        通过后会自动发送短信验证码，弹窗自动关闭。
      </p>
      <div class="ta-captcha-frame">
        <iframe
          data-ta-captcha-frame
          src="${proxyIndexUrl(sessionId)}"
          title="天翼滑块验证"
          referrerpolicy="no-referrer"
        ></iframe>
      </div>
      <div class="ta-captcha-foot">
        <span class="login-status" data-ta-captcha-status>等待完成滑块…</span>
        <button type="button" class="btn btn-sm" data-act="retry">${icon("activity", 13)} 我已拖完，手动检测</button>
      </div>
    </div>`;

  const modal = openModal(html, {
    title: "完成天翼滑块验证",
    subtitle: "同源代理页面 · 拖完自动检测",
  });

  const root = modal?.overlay;
  const statusEl = root?.querySelector("[data-ta-captcha-status]");
  const setStatus = (text, tone) => {
    if (!statusEl) return;
    statusEl.textContent = text || "";
    statusEl.className = `login-status${tone ? ` is-${tone}` : ""}`;
  };

  let stopped = false;
  let timer = null;

  const finish = (passed) => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    if (passed) {
      setStatus("滑块已通过，验证码已发送", "success");
      toast.success("滑块通过，验证码已发送");
      modal?.close?.();
      onPassed?.();
    }
  };

  const probe = async () => {
    if (stopped) return;
    try {
      const data = await apiPost("/api/accounts/teleagent/189/captcha/probe", { sessionId, phone });
      if (data?.passed) {
        finish(true);
        return;
      }
      setStatus("等待完成滑块…");
    } catch (err) {
      setStatus(err?.message || "检测失败", "failed");
    }
  };

  // 每 2 秒探一次；用户也可以点「我已拖完」立即检测
  timer = setInterval(probe, 2000);
  root?.querySelector('[data-act="retry"]')?.addEventListener("click", probe);
  // 弹窗被关掉就停轮询，别让定时器泄漏
  const origClose = modal?.close;
  if (modal && origClose) {
    modal.close = () => {
      stopped = true;
      if (timer) clearInterval(timer);
      origClose();
    };
  }

  return modal;
}
