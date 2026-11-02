/**
 * cline-pass —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const clinePass = {
    id: "cline-pass",
    label: "Cline Pass",
    family: "cline",
    channel: "pass",
    host: "api.cline.bot",
    auth: "cline",
    chat: {
      baseUrl: "https://api.cline.bot/api/v1/chat/completions",
      forceStream: true,
      format: "openai",
    },
    headers: {},
};
