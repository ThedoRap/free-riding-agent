/**
 * grok —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const grok = {
    id: "grok",
    label: "Grok（xAI）",
    family: "grok",
    channel: "grok",
    host: "api.x.ai",
    auth: "grok",
    chat: null, // 走 callGrokChat 专用通道（Responses 协议）
    headers: {},
};
