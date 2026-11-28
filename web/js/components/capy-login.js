/**
 * Capy（capy.ai）登录组件。
 *
 * ── 两步
 *   ① start    → POST /api/accounts/capy/start     拿登录页地址（capy.ai/sign-in）
 *   ② complete → POST /api/accounts/capy/complete { flowId, clientCookie }
 *                用户从 DevTools 复制 Clerk 的 `__client` cookie 粘回来
 *
 * ── 为什么是「粘贴 cookie」
 *   参考实现在网关所在机器弹 Chrome + CDP 读 cookie。本仓网关在远端服务器上，
 *   弹不出窗口；粘贴是同一件事的手动版。卡面在 auth-builders.js::buildCapy，
 *   本文件只负责交互（不要在这里再写一份卡片 HTML）。
 *
 * ── 完成后的十几秒在干什么（文案要如实说）
 *   网关会：校验 Clerk 会话 → 取组织 → 注册设备 → 起设备隧道 → 自举模板线程。
 *   任一步失败后端都会给出具体原因；失败时不落半个账号。
 */

import { apiPost } from "../api.js";
import { toast } from "../toast.js";
import { patchLoginState, loginStateOf, persistLoginFlow, clearPersistedLoginFlow } from "../accounts/login-actions.js";
import { currentLoginRelayId } from "./login-ui.js";
import { legacyDom } from "./dom-adapter.js";

const state = { flowId: "", authUrl: "" };

export function stopCapyLogin() {
  state.flowId = "";
  state.authUrl = "";
}

function setStatus(message, tone = "", dom = legacyDom()) {
  const el = dom.get("[data-cy-status]");
  if (!el) return;
  dom.show(el, !!message);
  dom.setText(el, message || "");
  dom.setClassName(el, `login-status${tone ? ` is-${tone}` : ""}`);
}

/** ① 打开登录页：向网关申请 flowId（地址是固定的，flowId 用来绑定这次登录）。 */
export async function startCapyLogin(onRerender, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  setStatus("正在准备登录…", "", dom);
  try {
    const data = await apiPost("/api/accounts/capy/start", {});
    state.flowId = data?.flowId || "";
    state.authUrl = data?.loginUrl || "https://capy.ai/sign-in";
    if (!state.flowId) throw new Error("网关没有返回 flowId");
    // 写进卡片渲染数据源，重绘后链接行才不会消失（TeleAgent 踩过的坑）
    // step:1 = 「已开页，等用户在浏览器登录并复制」—— 步骤条第 2 格高亮、主按钮切到「完成登录」
    patchLoginState("capy", { authUrl: state.authUrl, flowId: state.flowId, step: 1, status: "", message: "" });
    // ★ 与 LobsterAI 同一套 sessionStorage 持久化（F7）：flowId 只活在页面内存里时，
    //   刷新后「完成登录」必然失败（旧实现直接 toast「这次登录已失效」）。
    //   恢复窗口取服务端 Capy 流程 TTL（10 分钟），见 login-actions.js 的
    //   LOGIN_FLOW_MAX_AGE_MS —— 恢复一条服务端早已过期的流程只会换来 400 flow_expired。
    persistLoginFlow("capy", { flowId: state.flowId, authUrl: state.authUrl, at: Date.now() });
    if (onRerender) onRerender();
    window.open(state.authUrl, "_blank", "noopener,noreferrer");
    toast.info("登录后按 F12 → Application → Cookies → capy.ai，复制 __client 的值");
    setStatus("已打开登录页；登录后把 __client cookie 的值粘到下面", "", dom);
  } catch (err) {
    setStatus(err?.message || "准备登录失败", "failed", dom);
    toast.error(err?.message || "准备登录失败");
  }
}

/** ② 粘贴 cookie 完成登录。 */
export async function completeCapyLogin(onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get("[data-cy-card]");
  const clientCookie = dom.value(dom.get("[data-cy-cookie]", card)).trim() || "";
  if (!clientCookie) {
    toast.error("请粘贴 __client cookie 的值");
    return;
  }
  // ★ flowId 的兜底来源（F7）：本模块 state → login-actions 的状态 Map（刷新后由
  //   sessionStorage 恢复的那份）。不再因页面内存里没有 flowId 就拦下来 —— 那正是
  //   「刷新后点完成登录必然失败」的根因。两处都没有时服务端只回
  //   「flowId 与 __client cookie 必填」，用户看不出下一步，所以这里直接给明确文案。
  const flowId = state.flowId || loginStateOf("capy")?.flowId || "";
  if (!flowId) {
    toast.error("请先点「打开登录页」重新发起登录（这条登录流程已过期）");
    return;
  }
  setStatus("正在校验会话、注册设备并建立隧道（约十几秒）…", "", dom);
  const btn = dom.get("[data-cy-complete]", card);
  if (btn) btn.disabled = true;
  try {
    const data = await apiPost("/api/accounts/capy/complete", {
      flowId,
      clientCookie,
      relayId: currentLoginRelayId(),
    });
    /**
     * ★ 如实回报隧道状态（2026-11-24 审查 P0-2）。
     *   原来无条件写「设备隧道已建立」—— 而后端在 daemon 起不来时也返回 ok，
     *   用户看到「已建立」、第一次对话却 503。现在按后端的 daemonStarted 说。
     */
    if (data?.daemonStarted) {
      setStatus(`登录成功：${data?.freeModels ?? "?"} 个免费模型，设备隧道已建立`, "success", dom);
    } else {
      setStatus(`登录成功（${data?.freeModels ?? "?"} 个免费模型），但设备隧道未建立 —— 对话前会自动重试；持续失败请重新登录`, "failed", dom);
    }
    toast.success("Capy 账号已加入账号池");
    // 登录完成：清掉持久化副本（成功路径；失败时保留，用户可以直接重试同一条流程）
    clearPersistedLoginFlow("capy");
    stopCapyLogin();
    if (onSuccess) onSuccess(data?.account);
  } catch (err) {
    setStatus(err?.message || "登录失败", "failed", dom);
    toast.error(err?.message || "登录失败");
  } finally {
    const still = dom.get("[data-cy-complete]", card);
    if (still) still.disabled = false;
  }
}
