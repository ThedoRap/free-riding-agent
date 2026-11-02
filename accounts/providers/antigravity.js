/**
 * antigravity —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const antigravity = {
    id: "antigravity",
    label: "Antigravity（Google）",
    family: "antigravity",
    channel: "antigravity",
    host: "daily-cloudcode-pa.googleapis.com",
    auth: "antigravity",
    chat: null, // 走 callAntigravityChat 专用通道（v1internal 信封 + Gemini 翻译）
    headers: {},
};
