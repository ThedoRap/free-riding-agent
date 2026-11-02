/**
 * devin —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const devin = {
    id: "devin",
    label: "Devin",
    family: "devin",
    channel: "devin",
    host: "server.codeium.com",
    auth: "devin",
    chat: null, // 走 callDevinChat 专用通道（connect+proto）
    headers: {},
};
