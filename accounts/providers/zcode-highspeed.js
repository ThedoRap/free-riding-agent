/**
 * zcode-highspeed —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const zcodeHighspeed = {
    id: "zcode-highspeed",
    label: "ZCode · Highspeed（加速卡）",
    family: "zcode",
    channel: "highspeed",
    host: "zcode.z.ai",
    auth: "bearer",
    chat: {
      baseUrl: "https://zcode.z.ai/api/v1/highspeed/anthropic/v1/messages",
      forceStream: true,
      format: "anthropic",
      anthropicApplyCacheControl: true,
    },
    headers: {
      "anthropic-version": "2023-06-01",
      "User-Agent": "ZCode/3.16.2",
      "x-zcode-app-version": "3.16.2",
      "X-ZCode-Agent": "glm",
      "HTTP-Referer": "https://zcode.z.ai/",
      Accept: "text/event-stream",
    },
    identityHeaders: true,
};
