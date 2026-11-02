/**
 * accio —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const accio = {
    id: "accio",
    label: "Accio 国际版",
    family: "accio",
    channel: "intl",
    host: "phoenix-gw.alibaba.com",
    auth: "accio",
    chat: null, // 走 callAccioChat 专用通道（Gemini 信封 + ADK 帧）
    headers: {},
};
