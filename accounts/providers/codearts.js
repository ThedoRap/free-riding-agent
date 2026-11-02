/**
 * codearts —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const codearts = {
    id: "codearts",
    label: "CodeArts（华为云）",
    family: "codearts",
    channel: "codearts",
    host: "snap-access.cn-north-4.myhuaweicloud.com",
    auth: "codearts",
    chat: null, // 走 callCodeartsChat 专用通道（签名 + 会话心跳 + 流内信封）
    headers: {},
};
