/**
 * opencode-go —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const opencodeGo = {
    id: "opencode-go",
    label: "OpenCode Go",
    family: "opencode",
    channel: "go",
    host: "opencode.ai",
    auth: "opencode",
    chat: {
      baseUrl: "https://opencode.ai/zen/go/v1/chat/completions",
      anthropicBaseUrl: "https://opencode.ai/zen/go/v1/messages",
      forceStream: true,
      format: "openai",
    },
    headers: {
      Accept: "text/event-stream",
      "User-Agent": "opencode/1.18.35",
      "x-opencode-client": "cli",
    },
};
