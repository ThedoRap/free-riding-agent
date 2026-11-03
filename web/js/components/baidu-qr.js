import { apiPost, apiBlob } from "../api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, loginPoints, currentLoginRelayId } from "./login-ui.js";
import { loadBaiduLoginProof } from "./baidu-sms.js";

/**
 * 百度通行证扫码登录卡片（DuMate / KukuAI）。
 *
 * 纯 HTTP：服务端只调通行证的扫码接口与长轮询接口，取回 Cookie 后直接入池，
 * 全程没有浏览器进程、没有画面推送。用户要做的只有「扫一下、手机上点确认」。
 *
 * 这张卡片挂在账号页的登录区，自己管理轮询生命周期；`destroy()` 时由页面
 * 调用 `stopBaiduQr()` 收尾。
 */

const POLL_INTERVAL_MS = 1500;

/**
 * 当前进行的扫码流程。**按 provider 隔离**：DuMate 与 KukuAI 共用同一套百度
 * 通行证协议，但它们是两个独立的登录会话 —— 如果只存一份全局状态，用户从
 * DuMate 切到 KukuAI 时会看到「DuMate 的二维码渲染进了 KukuAI 的卡片里，
 * 而 KukuAI 自己的按钮消失了」。
 */
const flows = new Map(); // provider → state

function currentOf(provider) {
  return flows.get(provider) || null;
}

export function stopBaiduQr(provider) {
  const targets = provider ? [provider] : [...flows.keys()];
  for (const key of targets) {
    const state = flows.get(key);
    if (!state) continue;
    state.stopped = true;
    if (state.timer) clearTimeout(state.timer);
    if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = null;
    flows.delete(key);
  }
}

export function isBaiduQrActive(provider) {
  if (!provider) return flows.size > 0;
  const state = flows.get(provider);
  return Boolean(state && !state.stopped);
}

/**
 * 扫码登录的**正文**（不含卡片外壳）。
 *
 * 拆出正文是为了让「扫码 / 短信」这两种方式能像其它渠道一样收进同一张卡片、
 * 用顶部分段控件切换 —— 此前它们是两张并列的卡片，而 Loomy 那种多方式渠道
 * 用的是 tab，同一个页面上两种交互并存，用户看到的就是「样式不统一」。
 */
export function baiduQrBody(provider, { active = false } = {}) {
  const state = active ? currentOf(provider) : null;
  return `<div class="baidu-qr-slot" data-baidu-slot>
      ${state
        ? `<div class="baidu-qr-image-wrap"><img data-baidu-img alt="百度账号登录二维码" draggable="false" src="${esc(state.objectUrl || "")}" ${state.objectUrl ? "" : "hidden"}></div>
           ${loginStatus(state.message || "请用百度 App 扫码", "pending", "data-baidu-status")}
           <button type="button" class="btn btn-sm" data-baidu-restart="${esc(provider)}">${icon("refresh", 13)} 换一张</button>`
        : `<button type="button" class="btn btn-primary btn-block" data-baidu-start="${esc(provider)}">
             ${icon("zap", 15)} 生成百度账号二维码
           </button>`}
    </div>`;
}

/** 扫码方式的要点列表。 */
export function baiduQrPoints(provider) {
  const isDuMate = provider === "dumate";
  const siteName = isDuMate ? "DuMate" : "KukuAI";
  return [
    `这张码是<strong>百度账号</strong>的（${esc(siteName)} 用的就是百度通行证），与官网登录等效`,
    "扫码后在手机上点「确认登录」即可，无需输入密码",
    isDuMate
      ? "确认后会完成 BCE postlogin 与 CAS 同步，再用 DuMate token/get 校验"
      : "KukuAI 使用 genflowpro 模板换取业务会话，不混用 DuMate/BCE Cookie",
    "二维码约 3.5 分钟失效，过期后重新生成即可",
  ];
}

/** 渲染扫码卡片（登录区用；单独展示时使用）。 */
export function renderBaiduQrCard(provider, { active = false } = {}) {
  const isDuMate = provider === "dumate";
  // 这张二维码扫的是**百度账号**（百度通行证），不是站点自己的登录码。
  // KukuAI 官方页面上是短信/密码登录，套一个百度二维码会让人以为搞错了 ——
  // 所以说明里要把「百度账号」说在前面，并说明它与官网登录等效。
  const siteName = isDuMate ? "DuMate" : "KukuAI";
  return loginShell({
    title: `${siteName} · 扫码登录`,
    desc: "用百度 App 扫下方二维码完成百度账号登录",
    method: "qr",
    attrs: `data-baidu-provider="${esc(provider)}"`,
    body: `${baiduQrBody(provider, { active })}
      ${loginPoints(baiduQrPoints(provider))}`,
  });
}

/**
 * 生成二维码并开始轮询。
 * @param {string} provider
 * @param {() => void} onSuccess 入池成功后的回调（刷新账号列表）
 */
export async function startBaiduQr(provider, onSuccess) {
  // 只重置同一个渠道的流程：切到别的渠道时它自己的二维码不该被清掉
  stopBaiduQr(provider);
  const current = {
    provider,
    flowId: null,
    stopped: false,
    timer: null,
    objectUrl: null,
    message: "正在生成二维码…",
    onSuccess,
  };
  flows.set(provider, current);
  repaint(provider);
  setStatus(provider, "正在生成二维码…");

  try {
    const proof = await loadBaiduLoginProof(provider);
    const relayId = currentLoginRelayId();
    const data = await apiPost("/api/accounts/baidu/start", { provider, ...proof, relayId });
    if (current.stopped) return;
    current.relayId = relayId;
    current.flowId = data.flowId;
    await loadImage(current);
    if (current.stopped) return;
    setStatus(provider, "请用百度 App 扫码");
    poll(current);
  } catch (err) {
    if (current.stopped) return;
    current.stopped = true;
    flows.delete(provider);
    repaint(provider);
    toast.error(err?.message || "二维码生成失败");
  }
}

async function loadImage(current) {
  const blob = await apiBlob(`/api/accounts/baidu/qr?flowId=${encodeURIComponent(current.flowId)}`);
  if (current.stopped) return;
  const next = URL.createObjectURL(blob);
  if (current.objectUrl) URL.revokeObjectURL(current.objectUrl);
  current.objectUrl = next;
  repaint(current.provider);
  const img = document.querySelector(`[data-baidu-provider="${current.provider}"] [data-baidu-img]`);
  if (img) {
    img.src = next;
    img.hidden = false;
  }
}

function poll(current) {
  if (current.stopped) return;
  const tick = async () => {
    if (current.stopped || !current.flowId) return;
    try {
      const data = await apiPost("/api/accounts/baidu/poll", {
        flowId: current.flowId,
        provider: current.provider,
        relayId: current.relayId || currentLoginRelayId(),
      });
      if (current.stopped) return;
      if (data?.status === "success") {
        current.stopped = true;
        setStatus(current.provider, "登录成功，账号已入池", "success");
        toast.success("扫码登录成功，账号已加入账号池");
        const done = current.onSuccess;
        stopBaiduQr(current.provider);
        repaint(current.provider);
        if (done) done(data.account);
        return;
      }
      if (data?.message) setStatus(current.provider, data.message);
    } catch (err) {
      if (current.stopped) return;
      const message = err?.message || "扫码状态查询失败";
      // 「扫码会话过期」这类终态要停下来，别继续空转
      if (/过期|不存在|expired|not_found/i.test(message) || err?.status === 404) {
        current.stopped = true;
        setStatus(current.provider, message, "failed");
        repaint(current.provider);
        return;
      }
      // 其它（网络抖动）继续轮询
      setStatus(current.provider, message, "warn");
    }
    if (!current.stopped) current.timer = setTimeout(tick, POLL_INTERVAL_MS);
  };
  current.timer = setTimeout(tick, 800);
}

/** 重绘某个渠道的扫码槽位（只动该卡片自己的容器，不碰账号列表）。 */
function repaint(provider) {
  const card = document.querySelector(`[data-baidu-provider="${provider}"]`);
  if (!card) return;
  const slot = card.querySelector("[data-baidu-slot]");
  if (!slot) return;
  const state = currentOf(provider);
  if (!state || state.stopped) {
    slot.innerHTML = `<button type="button" class="btn btn-primary btn-block" data-baidu-start="${esc(provider)}">
      ${icon("zap", 15)} 生成登录二维码
    </button>`;
    return;
  }
  slot.innerHTML = `<div class="baidu-qr-image-wrap"><img data-baidu-img alt="扫码登录二维码" draggable="false" ${state.objectUrl ? "" : "hidden"}></div>
    ${loginStatus(state.message || "请用百度 App 扫码", "pending", "data-baidu-status")}
    <button type="button" class="btn btn-sm" data-baidu-restart="${esc(provider)}">${icon("refresh", 13)} 换一张</button>`;
  const img = slot.querySelector("[data-baidu-img]");
  if (img && state.objectUrl) img.src = state.objectUrl;
}

function setStatus(provider, message, tone = "") {
  const scope = document.querySelector(`[data-baidu-provider="${provider}"]`);
  const state = currentOf(provider);
  if (state) state.message = message;
  const el = scope?.querySelector("[data-baidu-status]");
  if (!el) return;
  el.textContent = message || "";
  el.className = `login-status${tone ? ` is-${tone}` : ""}`;
}
