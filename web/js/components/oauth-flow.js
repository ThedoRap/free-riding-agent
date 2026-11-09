import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { loginShell, loginStatus, loginPoints, IMPORT_RELAY_SELECT_ID } from "./login-ui.js";

/**
 * OAuth 状态机：pending → success / timeout / failed（四态全处理）。
 */

export const OAUTH_STATES = ["idle", "pending", "success", "timeout", "failed"];

export function transition(state, eventName, data = {}) {
  switch (eventName) {
    case "start":
      return { state: "pending", message: "等待用户在浏览器完成登录…" };
    case "pending":
      return { state: "pending", message: `等待授权确认（第 ${data.attempts || "?"} 次轮询）…` };
    case "success":
      return { state: "success", message: "登录成功，账号已保存" };
    case "timeout":
      return { state: "timeout", message: "登录超时（5 分钟），请重试" };
    case "failed":
      return { state: "failed", message: `登录失败：${data.message || "未知错误"}` };
    default:
      return { state, message: "" };
  }
}

/** OAuth 四态 → 统一状态行的色调。 */
function oauthTone(state) {
  if (state === "pending") return "pending";
  if (state === "success") return "success";
  if (state === "timeout") return "warn";
  if (state === "failed") return "failed";
  return "";
}

export function renderOAuthCard(providerId, providerLabel, flowState) {
  const st = flowState || { state: "idle", authUrl: null, message: "" };
  return loginShell({
    title: `${providerLabel} · 浏览器登录`,
    desc: "打开授权页并完成登录，网关会自动轮询并保存账号",
    method: "link",
    iconName: "shield",
    attrs: `data-provider="${esc(providerId)}"`,
    body: `
        <button type="button" class="btn btn-primary btn-block" data-oauth-start="${esc(providerId)}" ${st.state === "pending" ? "disabled" : ""}>
          ${icon(st.state === "pending" ? "clock" : "external", 15)}
          ${st.state === "pending" ? "等待授权…" : st.state === "success" ? "重新登录" : "发起登录"}
        </button>
        ${st.authUrl ? `<div class="auth-url-row">
          <code class="auth-url">${esc(st.authUrl)}</code>
          <button type="button" class="btn btn-sm" data-copy-auth-url="${esc(providerId)}">${icon("copy", 13)} 复制链接</button>
          <a class="btn btn-sm" href="${esc(st.authUrl)}" target="_blank" rel="noopener noreferrer">${icon("external", 13)} 打开授权页</a>
        </div>
        <p class="form-hint">授权页已尝试在新标签自动打开。浏览器不允许网页强制指定无痕窗口；多账号隔离请复制链接到无痕窗口。</p>` : ""}
        ${loginStatus(st.message || "尚未发起登录", oauthTone(st.state))}
        ${loginPoints([
          "自动轮询授权状态，无需手动复制 code",
          "refresh token 加密保存在本机",
          "登录成功后自动刷新账号列表",
        ])}
    `,
  });
}

export function renderImportCard(providerId, providerLabel, options = {}) {
  const tokenLabel = options.tokenLabel || "access_token";
  const placeholder = options.placeholder || "粘贴 access_token";
  return loginShell({
    title: `${providerLabel} · ${options.apiKeyOnly ? "API Key 导入" : "手动导入"}`,
    desc: options.apiKeyOnly
      ? "粘贴 API Key 即可，凭据加密保存在本机"
      : "已有 token 时可直接粘贴导入，凭据加密保存在本机",
    method: "token",
    attrs: `data-provider="${esc(providerId)}"`,
    // 导入卡用自己的选择器 id：认证区会并排渲染「登录卡 + 导入卡」两张卡，
    // 若共用 login-relay-select 会出现两个同 id 的 select，querySelector 只命中
    // 第一个 —— 用户在导入卡上的改动会被静默忽略（2026-11-04 审计 P1）。
    relaySelectId: IMPORT_RELAY_SELECT_ID,
    body: `
        <div class="form-row">
          <label for="import-access-token">${esc(tokenLabel)}</label>
          <textarea id="import-access-token" rows="3" data-import-field="accessToken" placeholder="${esc(placeholder)}" aria-label="${esc(tokenLabel)}"></textarea>
        </div>
        ${options.apiKeyOnly || options.hideRefresh ? "" : `<div class="form-row">
          <label for="import-refresh-token">refresh_token（可选）</label>
          <textarea id="import-refresh-token" rows="2" data-import-field="refreshToken" placeholder="提供后可自动续期" aria-label="refresh_token（可选）"></textarea>
        </div>`}
        ${options.deviceIdField ? `<div class="form-row">
          <label for="import-device-id">device_id（可选）</label>
          <input id="import-device-id" type="text" data-import-field="deviceId" placeholder="AutoClaw 设备 ID，留空自动派生" aria-label="device_id（可选）">
        </div>` : ""}
        <div class="form-row">
          <label for="import-label">备注名（可选）</label>
          <input id="import-label" type="text" data-import-field="label" maxlength="64" placeholder="例如：主账号" aria-label="备注名（可选）">
        </div>
        ${options.extraFields || ""}
        <button type="button" class="btn btn-secondary btn-block" data-import-submit="${esc(providerId)}">
          ${icon("plus", 14)} 导入账号
        </button>
    `,
  });
}
