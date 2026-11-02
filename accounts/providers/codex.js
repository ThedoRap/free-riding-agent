/**
 * codex —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const codex = {
    id: "codex",
    label: "Codex（ChatGPT）",
    family: "codex",
    channel: "codex",
    host: "chatgpt.com",
    auth: "codex",
    chat: null, // 走 callCodexChat 专用通道（Responses 协议）
    headers: {},
};
