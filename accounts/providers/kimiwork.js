/**
 * kimiwork —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const kimiwork = {
    id: "kimiwork",
    // 显示名统一为 KimiWork（不要括号，与 FAMILY_META 的命名规范一致）；
    // 归属信息（Kimi 桌面端账号）放在渠道子标签与说明文字里。
    label: "KimiWork",
    family: "kimiwork",
    channel: "kimiwork",
    host: "api.kimi.com",
    auth: "kimiwork",
    chat: null, // 走 callKimiworkChat 专用通道（meta.modelApiKey 鉴权 + 401 自愈）
    headers: {},
};
