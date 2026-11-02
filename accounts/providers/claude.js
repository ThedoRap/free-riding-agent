/**
 * claude —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const claude = {
    id: "claude",
    label: "Claude（Claude Code）",
    family: "claude",
    channel: "claude",
    host: "api.anthropic.com",
    auth: "claude",
    chat: {
      baseUrl: "https://api.anthropic.com/v1/messages",
      forceStream: true,
      format: "anthropic",
    },
    headers: {
      "anthropic-version": "2023-06-01",
      Accept: "text/event-stream",
    },
};
