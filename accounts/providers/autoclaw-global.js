/**
 * autoclaw-global —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const autoclawGlobal = {
    id: "autoclaw-global",
    label: "AutoClaw Global",
    family: "autoclaw",
    channel: "global",
    host: "autoglm-api.autoglm.ai",
    auth: "autoclaw",
    chat: {
      baseUrl: "https://autoglm-api.autoglm.ai/autoclaw-proxy/proxy/autoclaw/v1/chat/completions",
      forceStream: true,
      format: "openai",
    },
    headers: {},
};
