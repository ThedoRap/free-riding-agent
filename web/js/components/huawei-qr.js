import { apiPost } from "../api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { renderQr } from "../qr.js";
import { loginShell, loginStatus, loginPoints, currentLoginRelayId } from "./login-ui.js";

/**
 * 华为云扫码登录卡片（CodeArts / OfficeAce）。
 *
 * 纯 HTTP：authui 的 Furion 行为风控与图形验证码只拦「账号密码/短信」提交，
 * 扫码是 qrcode + qrcode/status 两个普通 JSON 接口。用户在手机上的华为云
 * App（或微信小程序）确认，服务端轮询拿到门户会话。
 *
 * ⚠️ 门户会话 ≠ 渠道凭据：CodeArts 要的是一次 OAuth/PKCE + DPoP 授权换来的
 * 临时 AK/SK/STS，而那个授权页是纯前端 JS 应用，服务端无法替它完成。
 * 所以这里明确告诉用户「还需要最后一步」，而不是谎报成功。
 */

const POLL_INTERVAL_MS = 1800;

const flows = new Map(); // provider → state

function currentOf(provider) {
  return flows.get(provider) || null;
}

export function stopHuaweiQr(provider) {
  const keys = provider ? [provider] : [...flows.keys()];
  for (const key of keys) {
    const state = flows.get(key);
    if (!state) continue;
    state.stopped = true;
    if (state.timer) clearTimeout(state.timer);
    flows.delete(key);
  }
}

export function isHuaweiQrActive(provider) {
  if (!provider) return flows.size > 0;
  const state = flows.get(provider);
  return Boolean(state && !state.stopped);
}

export function renderHuaweiQrCard(provider) {
  const isCodeArts = provider === "codearts";
  const state = currentOf(provider);
  return loginShell({
    title: `${isCodeArts ? "CodeArts" : "OfficeAce"} · 扫码登录`,
    desc: "用华为云 App 扫码确认，服务端直连 authui（不需要浏览器）",
    method: "qr",
    attrs: `data-hw-provider="${esc(provider)}"`,
    body: `
      <div class="baidu-qr-slot" data-hw-slot>
        ${state
          ? `<div class="baidu-qr-image-wrap"><canvas data-hw-canvas width="200" height="200"></canvas></div>
             ${loginStatus(state.message || "请用华为云 App 扫码", "pending", "data-hw-status")}
             <button type="button" class="btn btn-sm" data-hw-restart="${esc(provider)}">${icon("refresh", 13)} 换一张</button>`
          : `<button type="button" class="btn btn-primary btn-block" data-hw-start="${esc(provider)}">
               ${icon("zap", 15)} 生成登录二维码
             </button>`}
      </div>
      ${loginPoints([
        "扫码确认后服务端会自动轮询，无需手动刷新",
        "华为云的图形验证码与行为校验只拦账号密码/短信提交，扫码不受影响",
        isCodeArts
          ? "拿到门户会话后还需一次应用授权才有调用凭据（页面上会提示）"
          : "OfficeAce 需要网关凭据；扫码仅建立门户会话，控制面查询还需临时 AK/SK",
      ])}
    `,
  });
}

export async function startHuaweiQr(provider, onDone) {
  stopHuaweiQr(provider);
  const state = {
    provider,
    flowId: null,
    stopped: false,
    timer: null,
    qrContent: "",
    message: "正在获取二维码…",
    onDone,
  };
  flows.set(provider, state);
  repaint(provider);

  try {
    // relayId 必须随请求体发出，否则卡片上的「登录出网通道」是装饰
    // （网关只认 body.relayId，见 server/http-server.js:593）
    const relayId = currentLoginRelayId();
    const data = await apiPost("/api/accounts/huawei/qr/start", { provider, relayId });
    if (state.stopped) return;
    state.relayId = relayId;
    state.flowId = data.flowId;
    state.qrContent = data.qrContent || "";
    repaint(provider);
    await drawQr(state);
    setStatus(provider, "请用华为云 App 扫码");
    poll(state);
  } catch (err) {
    if (state.stopped) return;
    state.stopped = true;
    flows.delete(provider);
    repaint(provider);
    toast.error(err?.message || "二维码获取失败");
  }
}

async function drawQr(state) {
  const canvas = document.querySelector(`[data-hw-provider="${state.provider}"] [data-hw-canvas]`);
  if (!canvas || !state.qrContent) return;
  try {
    await renderQr(canvas, state.qrContent, { size: 200 });
  } catch (err) {
    // 不画假图：拿不到编码器就明确告知，让用户改走其他方式
    setStatus(state.provider, `二维码渲染失败：${err?.message || "未知原因"}。请改用下方其他方式登录。`, "failed");
  }
}

function poll(state) {
  if (state.stopped || !state.flowId) return;
  const tick = async () => {
    if (state.stopped || !state.flowId) return;
    try {
      const data = await apiPost("/api/accounts/huawei/qr/poll", {
        flowId: state.flowId,
        provider: state.provider,
        relayId: state.relayId || currentLoginRelayId(),
      });
      if (state.stopped) return;
      if (data?.status === "portal-ready") {
        state.stopped = true;
        setStatus(state.provider, data.message || "华为云账号已登录", "success");
        toast.success("华为云账号已登录");
        const done = state.onDone;
        stopHuaweiQr(state.provider);
        repaint(state.provider);
        if (done) done(data);
        return;
      }
      if (data?.message) setStatus(state.provider, data.message);
    } catch (err) {
      if (state.stopped) return;
      const message = err?.message || "扫码状态查询失败";
      if (/过期|不存在|拒绝|expired|not_found/i.test(message)) {
        state.stopped = true;
        setStatus(state.provider, message, "failed");
        repaint(state.provider);
        return;
      }
      setStatus(state.provider, message, "warn");
    }
    if (!state.stopped) state.timer = setTimeout(tick, POLL_INTERVAL_MS);
  };
  state.timer = setTimeout(tick, 1000);
}

function repaint(provider) {
  const card = document.querySelector(`[data-hw-provider="${provider}"]`);
  if (!card) return;
  const slot = card.querySelector("[data-hw-slot]");
  if (!slot) return;
  const state = currentOf(provider);
  if (!state || state.stopped !== false) {
    slot.innerHTML = `<button type="button" class="btn btn-primary btn-block" data-hw-start="${esc(provider)}">
      ${icon("zap", 15)} 生成登录二维码
    </button>`;
    return;
  }
  slot.innerHTML = `<div class="baidu-qr-image-wrap"><canvas data-hw-canvas width="200" height="200"></canvas></div>
    ${loginStatus(state.message || "请用华为云 App 扫码", "pending", "data-hw-status")}
    <button type="button" class="btn btn-sm" data-hw-restart="${esc(provider)}">${icon("refresh", 13)} 换一张</button>`;
  drawQr(state);
}

function setStatus(provider, message, tone = "") {
  const state = currentOf(provider);
  if (state) state.message = message;
  const el = document.querySelector(`[data-hw-provider="${provider}"] [data-hw-status]`);
  if (!el) return;
  el.textContent = message || "";
  el.className = `login-status${tone ? ` is-${tone}` : ""}`;
}
