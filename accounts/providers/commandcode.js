/**
 * commandcode —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const commandcode = {
    id: "commandcode",
    label: "Command Code",
    family: "commandcode",
    channel: "commandcode",
    host: "api.commandcode.ai",
    auth: "commandcode",
    chat: {
      baseUrl: "https://api.commandcode.ai/alpha/generate",
      forceStream: true,
      format: "commandcode-ndjson", // 上游是 NDJSON，走 callSpecialProvider
    },
    headers: {},
};
