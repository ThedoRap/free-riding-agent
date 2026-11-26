import { apiPost as defaultApiPost, apiBlob as defaultApiBlob } from "../api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, currentLoginRelayId } from "./login-ui.js";
import { loadBaiduLoginProof } from "./baidu-sms.js";

/**
 * 百度通行证扫码登录（DuMate / KukuAI）。
 *
 * 纯 HTTP：服务端只调通行证的扫码接口与长轮询接口，取回 Cookie 后直接入池，
 * 全程没有浏览器进程、没有画面推送。用户要做的只有「扫一下、手机上点确认」。
 *
 * ── 2026-11-26（登录修复批 L4）：修「二维码取回来了，卡上却没有地方画」
 *   线上实测：KukuAI 卡只有一个「浏览器登录」按钮，点击后 `POST baidu/start → 200`
 *   （返回 qrUrl）、`GET baidu/qr → 200`，但页面上没有任何二维码。根因是这张卡
 *   由 auth-builders.js 的 buildPlatformChoice 渲染，**没有** data-baidu-* 槽位，
 *   而本组件只往那类槽位里画图。
 *
 *   现在：KukuAI 卡改由 auth-builders.js::buildBaiduLogin 渲染（扫码 + 短信两个
 *   标签页，扫码页带本组件需要的槽位）；本组件另外补了三件卡上必须能看见的东西：
 *     ① 二维码图（拿不到图时给明确的等待 / 失败文案，不留空白）；
 *     ② 倒计时（上游一张码约 210 秒）；
 *     ③ 「刷新二维码」（重新生成，走 data-act="login-start"）。
 *   轮询状态显示在状态行里。
 */

const POLL_INTERVAL_MS = 1500;
/** 上游百度通行证二维码有效期约 210 秒（gateway/baidu-qr.js 的 QR_TTL_MS = 3.5 分钟）。 */
export const BAIDU_QR_TTL_MS = 3.5 * 60_000;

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
    if (state.countdownTimer) clearInterval(state.countdownTimer);
    if (state.objectUrl && state.revokeObjectUrl) state.revokeObjectUrl(state.objectUrl);
    state.objectUrl = null;
    flows.delete(key);
  }
}

export function isBaiduQrActive(provider) {
  if (!provider) return flows.size > 0;
  const state = flows.get(provider);
  return Boolean(state && !state.stopped);
}

/** 倒计时秒数（纯函数；过期返回 0，时间未知返回 null）。 */
export function baiduQrSecondsLeft(expiresAt, now = Date.now()) {
  const at = Number(expiresAt);
  if (!Number.isFinite(at) || at <= 0) return null;
  return Math.max(0, Math.round((at - now) / 1000));
}

/** 倒计时文案（纯函数；未知返回空串，不显示）。 */
export function baiduQrCountdownText(expiresAt, now = Date.now()) {
  const left = baiduQrSecondsLeft(expiresAt, now);
  if (left == null) return "";
  if (left <= 0) return "二维码已过期，请刷新";
  const m = Math.floor(left / 60);
  const s = left % 60;
  return `二维码剩余 ${m}:${String(s).padStart(2, "0")}`;
}

/**
 * 扫码槽位的 HTML（纯函数：输入流程状态，输出 HTML）。
 *
 * 三个状态都要有话说，不能留空白：
 *   无流程        → 「生成二维码」按钮（带 data-act="login-start"，wire 有落点）
 *   有流程无图    → 明确的等待 / 失败文案 + 刷新按钮（不是空白框）
 *   有流程有图    → 二维码 + 倒计时 + 状态行 + 刷新按钮
 *
 * @param {string} provider
 * @param {object|null} state
 * @param {number} [now]
 */
export function baiduQrSlotHtml(provider, state = null, now = Date.now()) {
  if (!state || state.stopped) {
    return `<div class="baidu-qr-slot" data-baidu-slot>
      <div class="baidu-qr-image-wrap"><img data-baidu-img alt="百度账号登录二维码" draggable="false" hidden></div>
      <p class="tiny muted" data-baidu-wait>点下方按钮生成二维码；用百度 App 扫码后在手机上确认。</p>
      ${loginStatus("", "", "data-baidu-status")}
      <p class="baidu-qr-countdown" data-baidu-countdown hidden></p>
      <button type="button" class="btn btn-primary btn-block" data-act="login-start" data-provider="${esc(provider)}" data-baidu-start="${esc(provider)}">
        ${icon("zap", 15)} 生成二维码
      </button>
    </div>`;
  }
  const message = state.message || "请用百度 App 扫码";
  const tone = state.tone || "pending";
  const countdown = baiduQrCountdownText(state.expiresAt, now);
  const waiting = state.objectUrl
    ? ""
    : `<p class="tiny muted" data-baidu-wait>${esc(state.failed ? "二维码没有取到，请点「刷新二维码」重试" : "正在生成二维码…")}</p>`;
  return `<div class="baidu-qr-slot" data-baidu-slot>
      <div class="baidu-qr-image-wrap"><img data-baidu-img alt="百度账号登录二维码" draggable="false" src="${esc(state.objectUrl || "")}" ${state.objectUrl ? "" : "hidden"}></div>
      ${waiting}
      ${loginStatus(message, tone, "data-baidu-status")}
      <p class="baidu-qr-countdown" data-baidu-countdown ${countdown ? "" : "hidden"}>${esc(countdown)}</p>
      <button type="button" class="btn btn-sm" data-act="login-start" data-provider="${esc(provider)}" data-baidu-restart="${esc(provider)}">${icon("refresh", 13)} 刷新二维码</button>
    </div>`;
}

/**
 * 扫码登录的**正文**（不含卡片外壳）。
 *
 * 拆出正文是为了让「扫码 / 短信」这两种方式能像其它渠道一样收进同一张卡片、
 * 用顶部分段控件切换。
 */
export function baiduQrBody(provider, { active = false, now = Date.now() } = {}) {
  const state = active ? currentOf(provider) : null;
  return baiduQrSlotHtml(provider, state, now);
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
    "二维码约 210 秒失效，过期后点「刷新二维码」重新生成",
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
    body: `${baiduQrBody(provider, { active })}`,
  });
}

/**
 * 生成二维码并开始轮询。
 *
 * @param {string} provider
 * @param {() => void} onSuccess 入池成功后的回调（刷新账号列表）
 * @param {object} [deps] 测试注入：{ apiPost, apiBlob, doc, createObjectURL, revokeObjectURL }
 */
export async function startBaiduQr(provider, onSuccess, deps = {}) {
  const doc = deps.doc || (typeof document !== "undefined" ? document : null);
  const apiPost = deps.apiPost || defaultApiPost;
  // 只重置同一个渠道的流程：切到别的渠道时它自己的二维码不该被清掉
  stopBaiduQr(provider);
  const current = {
    provider,
    flowId: null,
    stopped: false,
    timer: null,
    countdownTimer: null,
    objectUrl: null,
    message: "正在生成二维码…",
    tone: "pending",
    expiresAt: null,
    revokeObjectUrl: deps.revokeObjectURL || ((url) => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }),
    onSuccess,
    onUpdate: typeof deps.onUpdate === 'function' ? deps.onUpdate : null,
  };
  flows.set(provider, current);
  repaint(provider, doc);
  setStatus(provider, "正在生成二维码…");

  try {
    const proof = await loadBaiduLoginProof(provider);
    const relayId = currentLoginRelayId();
    const data = await apiPost("/api/accounts/baidu/start", { provider, ...proof, relayId });
    if (current.stopped) return;
    current.relayId = relayId;
    current.flowId = data.flowId;
    // 倒计时基准：优先用服务端给的 expiresIn（秒），否则用本地 TTL
    const ttlSec = Number(data.expiresIn) > 0 ? Number(data.expiresIn) : Math.round(BAIDU_QR_TTL_MS / 1000);
    current.expiresAt = Date.now() + ttlSec * 1000;
    await loadImage(current, doc, deps);
    if (current.stopped) return;
    setStatus(provider, "请用百度 App 扫码");
    startCountdown(current, doc);
    poll(current, doc, apiPost);
  } catch (err) {
    if (current.stopped) return;
    current.stopped = true;
    flows.delete(provider);
    repaint(provider, doc);
    toast.error(err?.message || "二维码生成失败");
  }
}

async function loadImage(current, doc, deps = {}) {
  const apiBlob = deps.apiBlob || defaultApiBlob;
  const createObjectURL = deps.createObjectURL || ((blob) => URL.createObjectURL(blob));
  try {
    const blob = await apiBlob(`/api/accounts/baidu/qr?flowId=${encodeURIComponent(current.flowId)}`);
    if (current.stopped) return;
    const next = createObjectURL(blob);
    if (current.objectUrl) current.revokeObjectUrl(current.objectUrl);
    current.objectUrl = next;
    current.tone = "pending";
  } catch (err) {
    if (current.stopped) return;
    // 拿不到图不能留空白：把原因写进状态行，刷新按钮仍在
    current.failed = true;
    current.tone = "warn";
    current.message = `二维码图片获取失败（${err?.message || "上游未返回图片"}），可点下方「刷新二维码」重试`;
  }
  repaint(current.provider, doc);
  notify(current);
}

/** 通知上层（登录状态镜像用；组件自己不关心）。 */
function notify(current) {
  try {
    current?.onUpdate?.({
      active: Boolean(current && !current.stopped),
      hasImage: Boolean(current?.objectUrl),
      message: current?.message || '',
      tone: current?.tone || 'pending',
      expiresAt: current?.expiresAt || null,
    });
  } catch { /* 上层回调失败不影响扫码 */ }
}

/** 倒计时每秒刷新一次（只改计时文字，不重绘整块槽位）。 */
function startCountdown(current, doc) {
  if (!doc) return;
  const tick = () => {
    if (current.stopped) return;
    const text = baiduQrCountdownText(current.expiresAt);
    const el = doc.querySelector(`[data-baidu-provider="${current.provider}"] [data-baidu-countdown]`);
    if (el) {
      el.textContent = text || "";
      el.hidden = !text;
    }
  };
  tick();
  current.countdownTimer = setInterval(tick, 1000);
  current.countdownTimer?.unref?.();
}

function poll(current, doc, apiPost) {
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
        repaint(current.provider, doc);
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
        repaint(current.provider, doc);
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
function repaint(provider, doc = null) {
  const root = doc || (typeof document !== "undefined" ? document : null);
  if (!root) return;
  const card = root.querySelector(`[data-baidu-provider="${provider}"]`);
  if (!card) return;
  const slot = card.querySelector("[data-baidu-slot]");
  if (!slot) return;
  const state = currentOf(provider);
  slot.innerHTML = baiduQrSlotHtml(provider, state && !state.stopped ? state : null);
  const img = slot.querySelector("[data-baidu-img]");
  if (img && state?.objectUrl) {
    img.src = state.objectUrl;
    img.hidden = false;
  }
}

function setStatus(provider, message, tone = "") {
  const state = currentOf(provider);
  if (state) {
    state.message = message;
    if (tone) state.tone = tone;
  }
  const scope = typeof document !== "undefined" ? document.querySelector(`[data-baidu-provider="${provider}"]`) : null;
  const el = scope?.querySelector("[data-baidu-status]");
  if (!el) return;
  el.textContent = message || "";
  el.className = `login-status${tone ? ` is-${tone}` : ""}`;
}
