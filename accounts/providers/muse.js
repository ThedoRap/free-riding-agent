/**
 * muse —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const muse = {
    id: "muse",
    label: "Muse（Meta）",
    family: "muse",
    channel: "muse",
    host: "api.meta.ai",
    auth: "muse",
    chat: null, // 走 callMuseChat 专用通道（Responses 协议）
    headers: {},
};
