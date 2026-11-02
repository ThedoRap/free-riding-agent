/**
 * museweb —— muse.ai 网页端渠道。
 *
 * 与 `muse`（官方 API，api.meta.ai）是**两条完全不同的链路**：
 *   · muse    : 设备码 OAuth → DCA token → muse-code/key 换长期 API key → /v1/responses
 *   · museweb : Cookie 会话 → /api/hatch/token 换 Noise 凭据 → Noise_XX 通道内 HTTP
 *
 * 网页端没有 REST 聊天接口，全部对话都在 Noise 通道里（见 net/muse-noise-client.js）。
 */
export const museweb = {
  id: "museweb",
  label: "MuseWeb（muse.ai 网页端）",
  family: "museweb",
  channel: "museweb",
  host: "muse.ai",
  // Cookie 会话：登录只需要粘贴 Cookie，没有 OAuth 流程
  auth: "cookie",
  chat: null, // 走 callMuseWebChat 专用通道（Noise）
  headers: {},
  // 网页端凭据字段（存在 account.meta 里）
  metaFields: ["cookie", "vmId", "noiseToken", "notaryToken"],
};
