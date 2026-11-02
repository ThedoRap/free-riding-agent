/**
 * minimax —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const minimax = {
    id: "minimax",
    label: "MiniMax Code",
    family: "minimax",
    channel: "minimax",
    host: "agent.minimaxi.com",
    auth: "bearer",
    chat: {
      baseUrl: "https://agent.minimaxi.com/mavis/api/v1/llm/v1/messages",
      forceStream: true,
      format: "anthropic",
    },
    headers: {
      "anthropic-version": "2023-06-01",
      "User-Agent": "MiniMaxAgent",
      "X-Mavis-Agent-Id": "main",
      Accept: "text/event-stream",
    },
};
