import { apiPost } from "../api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, loginPoints } from "./login-ui.js";
import { legacyDom } from "./dom-adapter.js";

/**
 * 粘贴式 OAuth 登录卡片（Accio / CodeArts）。
 *
 * 交互与 Trae 完全一致，三步：
 *   ① 点「生成授权链接」→ 网关拼好 URL 并记下 state/PKCE
 *   ② 用户在新标签页登录授权，浏览器跳到 127.0.0.1（页面打不开是正常的）
 *   ③ 用户把地址栏里**整条链接**复制粘回面板 → 网关取 code/state 换凭证
 *
 * 为什么不自动回调：那两家的回调地址指向 127.0.0.1，服务器部署时那个地址是
 * 用户自己的电脑，网关收不到。粘贴链接是这条约束下唯一不依赖网络可达性的
 * 做法（上游实测）。
 */

const state = new Map(); // provider → { flowId, authUrl, returnUrl }

export function stopPasteOAuth(provider) {
  if (provider) state.delete(provider);
  else state.clear();
}

export function renderPasteOAuthCard(provider) {
  const isAccio = provider === "accio" || provider === "accio-cn";
  const title = isAccio
    ? `Accio ${provider === "accio-cn" ? "国内版" : "国际版"} · 授权码登录`
    : provider === "antigravity"
      ? "Antigravity · Google 授权登录"
      : "CodeArts · 授权码登录";
  const current = state.get(provider);
  return loginShell({
    title,
    desc: "生成授权链接 → 浏览器登录 → 把回调链接粘回来",
    method: "link",
    attrs: `data-paste-provider="${esc(provider)}"`,
    body: `
      <button type="button" class="btn btn-primary btn-block" data-paste-start="${esc(provider)}">
        ${icon("external", 15)} ${current ? "重新生成授权链接" : "生成授权链接"}
      </button>
      ${current
        ? `<div class="auth-url-row">
             <code class="auth-url">${esc(current.authUrl)}</code>
             <button type="button" class="btn btn-sm" data-paste-copy="${esc(provider)}">${icon("copy", 13)} 复制</button>
             <a class="btn btn-sm" href="${esc(current.authUrl)}" target="_blank" rel="noopener noreferrer">${icon("external", 13)} 打开</a>
           </div>
           <div class="form-row" style="margin-top:10px">
             <label>回调链接（整条粘贴）</label>
             <input type="text" data-paste-callback="${esc(provider)}" placeholder="http://127.0.0.1:18080/auth/callback...?code=...&state=...">
           </div>
           <button type="button" class="btn btn-block" data-paste-complete="${esc(provider)}">${icon("check", 14)} 完成登录</button>`
        : ""}
      ${loginStatus("", "", `data-paste-status="${esc(provider)}"`)}
      ${loginPoints([
        "授权后浏览器会跳到 <code>127.0.0.1</code>，<strong>页面打不开是正常的</strong> —— 要的就是地址栏那条链接",
        "把地址栏里的<strong>整条链接</strong>复制到上面，点「完成登录」",
        isAccio
          ? "授权码一次性，且带 PKCE 校验；换个窗口重来需重新生成链接"
          : "若粘回来的链接只带 <code>secret</code>，会走 ticket 通道（无 refresh token，约 1 小时后需重登）",
      ])}
    `,
  });
}

function setStatus(provider, message, tone = "", dom = legacyDom()) {
  const el = dom.get(`[data-paste-provider="${provider}"] [data-paste-status="${provider}"]`);
  if (!el) return;
  dom.show(el, !!message);
  dom.setText(el, message || "");
  dom.setClassName(el, `login-status${tone ? ` is-${tone}` : ""}`);
}

/**
 * 读取本次登录要用的出网通道。
 *
 * 三家的换取凭证端点都在墙外（Google OAuth / 阿里 ICBU / 华为云），
 * 服务器部署下必须经中继才能通。选择器由 loginShell 渲染在卡片顶部，
 * 这里按它的当前值取值——与其它渠道（Trae / Codex / Grok …）一致。
 */
function selectedRelayId(dom = legacyDom()) {
  return dom.value(dom.get("#login-relay-select")) || "";
}

export async function startPasteOAuth(provider, onRerender, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  setStatus(provider, "正在生成授权链接…", "", dom);
  try {
    const data = await apiPost("/api/accounts/paste-oauth/start", {
      provider,
      relayId: selectedRelayId(dom),
    });
    state.set(provider, {
      flowId: data.flowId,
      authUrl: data.authUrl,
      returnUrl: data.returnUrl,
      relayId: data.relayId || selectedRelayId(dom),
    });
    if (onRerender) onRerender();
    // 尝试自动打开；被拦截也没关系，链接就在卡片里可点
    window.open(data.authUrl, "_blank", "noopener,noreferrer");
    toast.info(data.hint || "请在新标签页完成授权，然后粘贴回调链接");
  } catch (err) {
    setStatus(provider, err?.message || "生成失败", "failed", dom);
    toast.error(err?.message || "生成授权链接失败");
  }
}

export async function completePasteOAuth(provider, onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get(`[data-paste-provider="${provider}"]`);
  const callbackUrl = dom.value(dom.get(`[data-paste-callback="${provider}"]`, card)).trim() || "";
  if (!callbackUrl) {
    toast.error("请粘贴浏览器地址栏里的回调链接");
    return;
  }
  const current = state.get(provider);
  setStatus(provider, "正在换取凭证…", "", dom);
  try {
    const data = await apiPost("/api/accounts/paste-oauth/complete", {
      provider,
      flowId: current?.flowId || "",
      callbackUrl,
      // 中继在 start 时已绑到 flowId 上；这里再带一次，兼容「生成链接后又改了选择器」
      relayId: current?.relayId || selectedRelayId(dom),
    });
    if (data?.warning) {
      setStatus(provider, data.warning, "warn", dom);
      toast.info(data.warning);
    } else {
      setStatus(provider, "登录成功，账号已入池", "success", dom);
      toast.success("账号已加入账号池");
    }
    state.delete(provider);
    if (onSuccess) onSuccess(data?.account);
  } catch (err) {
    setStatus(provider, err?.message || "登录失败", "failed", dom);
    toast.error(err?.message || "登录失败");
  }
}
