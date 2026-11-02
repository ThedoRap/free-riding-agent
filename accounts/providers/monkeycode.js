/**
 * monkeycode —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const monkeycode = {
    id: "monkeycode",
    label: "MonkeyCode 国内版",
    family: "monkeycode",
    channel: "cn",
    host: "monkeycode-ai.com",
    auth: "monkeycode",
    chat: null, // 专用通道：建任务 → WebSocket 任务流（gateway/monkeycode.js）
    headers: {},
};
