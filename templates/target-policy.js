/**
 * 目标白名单与 IP 拒绝策略（templates/target-policy.js）。
 *
 * 平台无关纯函数：既被本地 probe / 部署适配器复用，也以文本形式
 * 嵌入三平台中继模板（relay-worker-core.js 渲染时内联本文件的判定逻辑）。
 *
 * 白名单硬编码（硬约束 3）：三内域 + CPA 登录出海域；修改白名单必须重新部署中继。
 */

export const ALLOWED_TARGET_HOSTS = [
  "copilot.tencent.com",
  "www.codebuddy.ai",
  "www.codebuddy.cn",
  // CPA 六渠道登录/续期/聊天出海域（2026-10-27 用户要求登录可选中继后放行）：
  // auth.x.ai + api.x.ai（Grok）、auth.meta.com + api.meta.ai（Muse）、
  // auth.openai.com（Codex token）、platform.claude.com（Claude token）、
  // auth.kimi.com（Kimi 设备码）、api.devin.ai（Devin 换 token）。
  // 都是 HTTPS 固定域名，无通配；中继侧仍校验 path / 拒 IP 字面量。
  "auth.x.ai",
  "api.x.ai",
  "auth.meta.com",
  "api.meta.ai",
  "auth.openai.com",
  "platform.claude.com",
  "auth.kimi.com",
  "api.devin.ai",
];

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * 校验中继目标（§4.1 第 3 条）。返回 { ok, reason }。
 * 拒绝：非 http/https、白名单外主机、IP 字面量、userinfo（user:pass@）形式。
 */
export function validateRelayTarget(target) {
  if (typeof target !== "string" || target.length === 0) {
    return { ok: false, reason: "missing x-relay-target" };
  }
  let url;
  try {
    url = new URL(target);
  } catch {
    return { ok: false, reason: "invalid target" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "invalid target" };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "invalid target" };
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  // 纵深防御：白名单均为域名，IP 字面量（IPv4/IPv6）一律拒绝
  if (IPV4_RE.test(hostname) || hostname.includes(":")) {
    return { ok: false, reason: "invalid target" };
  }
  if (!ALLOWED_TARGET_HOSTS.includes(hostname)) {
    return { ok: false, reason: "invalid target" };
  }
  return { ok: true, reason: null };
}

/**
 * 校验 x-relay-path：必须以 / 开头，拒绝 // 开头（协议相对 URL）与 \ 绕过。
 */
export function validateRelayPath(relayPath) {
  if (typeof relayPath !== "string" || !relayPath.startsWith("/")) return false;
  if (relayPath.startsWith("//")) return false;
  if (relayPath.startsWith("\\")) return false;
  return true;
}
