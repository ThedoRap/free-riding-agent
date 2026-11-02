/**
 * zcode-zai —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const zcodeZai = {
    id: "zcode-zai",
    label: "ZCode · Z.AI API Key",
    family: "zcode",
    channel: "zai",
    host: "api.z.ai",
    auth: "x-api-key",
    chat: {
      baseUrl: "https://api.z.ai/api/anthropic/v1/messages",
      forceStream: true,
      format: "anthropic",
    },
    headers: {
      "anthropic-version": "2023-06-01",
      "User-Agent": "ZCode/3.16.2",
      "x-zcode-app-version": "3.16.2",
      "X-Title": "Z Code@electron",
      "X-ZCode-Agent": "glm",
      Accept: "text/event-stream",
    },
};
