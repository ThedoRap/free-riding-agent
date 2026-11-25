/**
 * LobsterAI（有道）登录组件。
 *
 * ── 两步，与 AutoClaw 同一手法
 *   ① start   → POST /api/accounts/lobsterai/start
 *               网关生成 uuid/firstKeyfrom + state，返回 portal 登录 URL
 *   ② complete → POST /api/accounts/lobsterai/complete { flowId?, callbackUrl }
 *               用户把地址栏整条回调链接粘回来，网关取 code 换 token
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
 *
 * ── 2026-11-25（线上缺陷 F6）：不再依赖页面内存
 *   用户点不了「完成登录」的根因是 flowId 只活在**这个模块的 state 里**：
 *   刷新页面 / 换标签页后它是空串，原来的实现直接 return 并提示「这次登录已失效」；
 *   服务端也只按 flowId 找流程。现在：
 *     ① 这里不再因 flowId 为空而拦截 —— 照样 POST（服务端会用回调里的 `state` 兜底，
 *        见 server/api/remote-login.js::lobsteraiCompleteHandler）；
 *     ② 发起登录后把 flowId / authUrl 交给 login-actions 的 sessionStorage 持久化，
 *        刷新后由 login-actions 的模块初始化恢复「已开页」状态。
 *
 * ★ 回调里的授权码参数名是 **`code`**（有道真实构建；`authCode` 是历史注释里的误写，
 *   后端两种都认）。卡片上的提示文案按真实字段名写，免得用户对着 placeholder 找 authCode。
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
//   persist/clear/read 是 F6 加的 sessionStorage 持久化（刷新后恢复「已开页」）。
import {
  patchLoginState,
  loginStateOf,
  persistLoginFlow,
  clearPersistedLoginFlow,
  readPersistedLoginFlow,
} from "../accounts/login-actions.js";

const state = { flowId: "", authUrl: "", callbackPort: 53682 };

/**
 * 本模块的私有 state 只是**缓存**：真值与持久化副本在 login-actions 里。
 * 刷新后第一次操作时先补一次（模块初始化时 login-actions 已经恢复过一次，
 * 这里再兜一层 —— 用户可能是在会话中途才打开这张卡的）。
 */
function hydrateFromLoginActions() {
  if (state.flowId && state.authUrl) return;
  const live = loginStateOf("lobsterai") || {};
  const saved = readPersistedLoginFlow("lobsterai");
  const authUrl = state.authUrl || live.authUrl || saved?.authUrl || "";
  const flowId = state.flowId || live.flowId || saved?.flowId || "";
  if (authUrl && !state.authUrl) state.authUrl = authUrl;
  if (flowId && !state.flowId) state.flowId = flowId;
  if (saved?.callbackPort && state.callbackPort === 53682) state.callbackPort = saved.callbackPort;
}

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
    // ★ F6：同一份数据落到 sessionStorage —— 刷新页面后 login-actions 的模块初始化
    //   会把「已开页」状态恢复回来，用户不用重新点一次「打开登录页」。
    persistLoginFlow("lobsterai", {
      flowId: state.flowId,
      authUrl: state.authUrl,
      callbackPort: state.callbackPort,
      at: Date.now(),
    });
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
  // ★ F6：**不再**因为 flowId 为空就 return。刷新页面 / 换标签页后 flowId 会丢，
  //   但回调链接里带着 state，服务端能据此找回这次登录流程（见
  //   server/api/remote-login.js::lobsteraiCompleteHandler 的查找顺序）。
  //   最坏情况是服务端回 flow_not_found，文案里已经说清下一步；
  //   比在客户端静默拦掉、让用户对着一条有效链接干瞪眼要好。
  hydrateFromLoginActions();
  const flowId = state.flowId || loginStateOf("lobsterai")?.flowId || "";
  setStatus("正在换取凭证…", "", dom);
  try {
    const data = await apiPost("/api/accounts/lobsterai/complete", {
      flowId,
      callbackUrl,
      // ★ 换 token 这一步同样要带 relayId：exchange 请求由**网关**发出，
      //   若这一步走了与 start 不同的出口，上游可能因「授权码是 A 出口领的、
      //   换取却从 B 出口来」而拒绝（同一类问题在验证码渠道踩过）。
      relayId: currentLoginRelayId(),
    });
    setStatus("登录成功，账号已入池", "success", dom);
    toast.success("LobsterAI 账号已加入账号池");
    stopLobsteraiLogin();
    // 登录成功 → 持久化条目作废（刷新后不该再看到上一次的「已开页」）
    clearPersistedLoginFlow("lobsterai");
    if (onSuccess) onSuccess(data?.account);
  } catch (err) {
    setStatus(err?.message || "登录失败", "failed", dom);
    toast.error(err?.message || "登录失败");
  }
}
