/**
 * orcaterm —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const orcaterm = {
    id: "orcaterm",
    label: "OrcaTerm（腾讯云）",
    family: "orcaterm",
    channel: "orcaterm",
    host: "lightai.cloud.tencent.com",
    auth: "bearer",
    chat: null, // 走 callOrcatermChat 专用通道（两步 + 错误帧非 JSON）
    headers: {},
};
