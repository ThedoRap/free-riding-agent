import { apiPost } from "../api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, loginPoints, currentLoginRelayId } from "./login-ui.js";

/**
 * Cline 设备授权登录卡片（WorkOS RFC 8628）。
 *
 * 三步，全程不需要浏览器：
 *   ① 点「获取设备码」→ 网关向 WorkOS 要一个 user_code
 *   ② 用户在**任意设备**打开授权页，输码确认
 *   ③ 网关轮询到用户确认，换到 Cline 会话令牌并入池
 *
 * 这是这套网关里最省事的一种登录：不像 Accio / CodeArts 必须把回调链接
 * 粘回来（那两家回调指向 127.0.0.1），也不像百度要扫图码 —— 标准设备码
 * 只要求「你在哪儿打开授权页都行」。
 */

const POLL_INTERVAL_MS = 5000;

const flows = new Map(); // provider → state

function currentOf(provider) {
  return flows.get(provider) || null;
}

export function stopClineDeviceLogin(provider) {
  const keys = provider ? [provider] : [...flows.keys()];
  for (const key of keys) {
    const state = flows.get(key);
    if (!state) continue;
    state.stopped = true;
    if (state.timer) clearTimeout(state.timer);
    flows.delete(key);
  }
}

export function isClineDeviceActive(provider) {
  return Boolean(currentOf(provider) && !currentOf(provider).stopped);
}

/**
 * 只读暴露组件内部状态。
 *
 * ★ 2026-11-14 为什么需要：cline 走新弹层的 **device-code 卡**，那张卡由
 *   `loginStateOf(provider)` 驱动渲染；而 cline 的状态只存在这里的 flows Map 里，
 *   并且它写状态行用的是旧锚点 `[data-cline-provider][data-cline-status]` ——
 *   新设备码卡不产出这两个锚点，`setStatus` 第一句 `if (!el) return;` 就静默退出了。
 *   结果：新卡上永远看不到设备码 / 授权链接 / 进度（用户点「获取设备码」后卡像死的）。
 *   由 `login-actions.startClineLogin` 用这个 getter 做一份**只读镜像**进登录状态，
 *   让新卡活起来；流程归属不变（仍是本组件持有流程与轮询）。
 */
export function clineDeviceStateOf(provider) {
  return currentOf(provider);
}

export function renderClineDeviceCard(provider) {
  const state = currentOf(provider);
  return loginShell({
    title: "Cline · 设备码登录",
    desc: "标准设备授权（WorkOS），在任何设备打开链接确认即可",
    method: "device",
    attrs: `data-cline-provider="${esc(provider)}"`,
    body: `
      <div data-cline-slot>
        ${state && !state.stopped
          ? `<div class="device-code-box">
               <div class="device-code-label">在浏览器中输入这段代码</div>
               <div class="device-code-value">${esc(state.userCode || "—")}</div>
               <div class="device-code-actions">
                 <button type="button" class="btn btn-sm" data-cline-copy="${esc(provider)}">${icon("copy", 13)} 复制代码</button>
                 <a class="btn btn-sm" href="${esc(state.verificationUriComplete || state.verificationUri || "")}" target="_blank" rel="noopener noreferrer">${icon("external", 13)} 打开授权页</a>
               </div>
             </div>
             ${loginStatus(state.message || "等待你在浏览器里确认…", "pending", `data-cline-status="${esc(provider)}"`)}
             <button type="button" class="btn btn-sm" data-cline-cancel="${esc(provider)}">${icon("x", 13)} 取消</button>`
          : `<button type="button" class="btn btn-primary btn-block" data-cline-start="${esc(provider)}">
               ${icon("key", 15)} 获取设备码
             </button>`}
      </div>
      ${loginPoints([
        "标准 RFC 8628 设备码，<strong>不需要回调端口</strong>，服务器部署可用",
        "代码 5 分钟内有效；确认后网关自动轮询入池，无需回来点任何按钮",
        "Free / Pass 共用同一 accessToken；Free 池模型免费，Pass 需订阅",
      ])}
    `,
  });
}

function setStatus(provider, message, tone = "") {
  const state = currentOf(provider);
  if (state) state.message = message;
  const el = document.querySelector(`[data-cline-provider="${provider}"] [data-cline-status="${provider}"]`);
  if (!el) return;
  el.textContent = message || "";
  el.className = `login-status${tone ? ` is-${tone}` : ""}`;
}

export async function startClineDevice(provider, onRerender, onSuccess) {
  stopClineDeviceLogin(provider);
  const state = { provider, flowId: null, stopped: false, timer: null, message: "正在获取设备码…" };
  flows.set(provider, state);
  if (onRerender) onRerender();
  try {
    // relayId 必须随请求体发出：网关靠 body.relayId 决定整条登录流程的出网通道
    // （server/http-server.js:593）。设备码端点国内可达，但后续换 token 未必。
    const relayId = currentLoginRelayId();
    const data = await apiPost("/api/accounts/cline/device/start", { relayId });
    if (state.stopped) return;
    state.relayId = relayId;
    state.flowId = data.flowId;
    state.userCode = data.userCode;
    state.verificationUri = data.verificationUri;
    state.verificationUriComplete = data.verificationUriComplete;
    state.message = "请在浏览器里输入上面的代码并确认";
    if (onRerender) onRerender();
    // 顺手打开授权页（含 user_code，点了就确定）；被拦截也没关系，链接就在卡片上
    if (data.verificationUriComplete) {
      window.open(data.verificationUriComplete, "_blank", "noopener,noreferrer");
    }
    poll(state, onSuccess);
  } catch (err) {
    state.stopped = true;
    flows.delete(provider);
    if (onRerender) onRerender();
    toast.error(err?.message || "无法获取设备码");
  }
}

function poll(state, onSuccess) {
  const tick = async () => {
    if (state.stopped || !state.flowId) return;
    try {
      const data = await apiPost("/api/accounts/cline/device/poll", {
        flowId: state.flowId,
        relayId: state.relayId || currentLoginRelayId(),
      });
      if (state.stopped) return;
      if (data?.status === "success") {
        state.stopped = true;
        setStatus(state.provider, "登录成功，账号已入池", "success");
        toast.success("Cline 账号已加入账号池");
        stopClineDeviceLogin(state.provider);
        if (onSuccess) onSuccess(data.account);
        return;
      }
      if (data?.message) setStatus(state.provider, data.message);
    } catch (err) {
      if (state.stopped) return;
      const message = err?.message || "轮询失败";
      // 过期/被拒是终态，停下来；网络抖动继续等
      if (/过期|拒绝|失效|不存在|expired|denied/i.test(message) || err?.status === 404) {
        state.stopped = true;
        setStatus(state.provider, message, "failed");
        return;
      }
      setStatus(state.provider, message, "warn");
    }
    if (!state.stopped) state.timer = setTimeout(tick, POLL_INTERVAL_MS);
  };
  state.timer = setTimeout(tick, POLL_INTERVAL_MS);
}
