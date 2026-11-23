/**
 * LobsterAI（有道）登录组件。
 *
 * ── 两步，与 AutoClaw 同一手法
 *   ① start   → POST /api/accounts/lobsterai/start
 *               网关生成 uuid/firstKeyfrom + state，返回 portal 登录 URL
 *   ② complete → POST /api/accounts/lobsterai/complete { flowId, callbackUrl }
 *               用户把地址栏整条回调链接粘回来，网关取 authCode 换 token
 *
 * ── 为什么是「粘贴链接」而不是网关收回调
 *   回调落在 `http://127.0.0.1:{port}/auth/callback` —— 那是**用户自己电脑**的
 *   localhost，而网关可能跑在远端服务器上（我们线上就是），根本收不到。
 *   实测 portal 前端只校验 protocol/hostname/path（不限端口，见
 *   server/api/remote-login.js 的 LOBSTERAI_CALLBACK_PORT 注释），
 *   但我们不监听那个端口，所以必须靠粘贴。
 *
 * ── 渲染走的是 auth-builders.js 的 buildLobsterai（弹层用 loginCardFor）
 *   本文件只负责**交互**（start / complete）。不要在这里再写一份卡片 HTML ——
 *   两套渲法必然漂移（第一版就是这么写的，被第三轮审查指出是死代码）。
 *
 * ── 这个文件的存在理由（2026-11-22 第二轮审查 P0）
 *   第一版只写了 auth-builders.js 的卡片 HTML，**没有把按钮接到后端端点** ——
 *   卡片能渲染、端点能 curl 通，但用户点「打开登录页」拿到的是
 *   「该渠道的登录流程暂未接入弹层」。这正是「渲染了但没接线」，
 *   与更早的「模型页可见性」同属一类缺陷。接线代码就放在这里。
 */

import { apiPost } from "../api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, loginPoints, currentLoginRelayId } from "./login-ui.js";
import { legacyDom } from "./dom-adapter.js";
// ★ 必须把 authUrl 写进 login-actions 的 logins Map —— 卡片重绘时读的是
//   `loginStateOf(provider)`（auth-builders 的 buildLobsterai 读 flow.authUrl）。
//   只存在本模块私有 state 里的话，重绘后链接行会消失（TeleAgent 踩过同一个坑，
//   见 login-actions.js 的 patchLoginState 注释）。
import { patchLoginState } from "../accounts/login-actions.js";

const state = { flowId: "", authUrl: "", callbackPort: 53682 };

export function stopLobsteraiLogin() {
  state.flowId = "";
  state.authUrl = "";
}

function setStatus(message, tone = "", dom = legacyDom()) {
  const el = dom.get("[data-lb-status]");
  if (!el) return;
  dom.show(el, !!message);
  dom.setText(el, message || "");
  dom.setClassName(el, `login-status${tone ? ` is-${tone}` : ""}`);
}

/** ① 打开登录页：向网关申请 portal URL。 */
export async function startLobsteraiLogin(onRerender, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  setStatus("正在申请登录地址…", "", dom);
  try {
    const relayId = currentLoginRelayId();
    // apiPost 的方式与其它渠道一致：relayId 会随请求带给网关做「登录出网通道」绑定。
    const data = await apiPost("/api/accounts/lobsterai/start", { relayId });
    state.flowId = data?.flowId || "";
    state.authUrl = data?.loginUrl || "";
    state.callbackPort = Number(data?.callbackPort) || 53682;
    if (!state.flowId || !state.authUrl) throw new Error("网关没有返回登录地址");
    // 写进卡片渲染数据源，重绘后链接行才不会消失
    // step:1 同 Capy：已开页 → 步骤条第 2 格高亮、主按钮切到「完成登录」
    patchLoginState("lobsterai", { authUrl: state.authUrl, flowId: state.flowId, step: 1, status: "", message: "" });
    if (onRerender) onRerender();
    window.open(state.authUrl, "_blank", "noopener,noreferrer");
    toast.info("请在打开的页面完成授权，然后把地址栏链接粘回来");
    setStatus("已打开登录页；登录完成后把地址栏整条链接粘到下面", "", dom);
  } catch (err) {
    setStatus(err?.message || "申请登录地址失败", "failed", dom);
    toast.error(err?.message || "申请登录地址失败");
  }
}

/** ② 粘贴回调链接完成登录。 */
export async function completeLobsteraiLogin(onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get("[data-lb-card]");
  const callbackUrl = dom.value(dom.get("[data-lb-callback]", card)).trim() || "";
  if (!callbackUrl) {
    toast.error("请粘贴浏览器地址栏里的回调链接");
    return;
  }
  if (!state.flowId) {
    // 用户刷新过页面 / 直接点了完成：flowId 丢了。不静默失败，明确让他重新发起。
    toast.error("这次登录已失效，请先点「打开登录页」重新发起");
    return;
  }
  setStatus("正在换取凭证…", "", dom);
  try {
    const data = await apiPost("/api/accounts/lobsterai/complete", {
      flowId: state.flowId,
      callbackUrl,
      // ★ 换 token 这一步同样要带 relayId：exchange 请求由**网关**发出，
      //   若这一步走了与 start 不同的出口，上游可能因「授权码是 A 出口领的、
      //   换取却从 B 出口来」而拒绝（同一类问题在验证码渠道踩过）。
      relayId: currentLoginRelayId(),
    });
    setStatus("登录成功，账号已入池", "success", dom);
    toast.success("LobsterAI 账号已加入账号池");
    stopLobsteraiLogin();
    if (onSuccess) onSuccess(data?.account);
  } catch (err) {
    setStatus(err?.message || "登录失败", "failed", dom);
    toast.error(err?.message || "登录失败");
  }
}
