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
    // 套餐窗口用满 ≠ 账号不可用：MiniMax 官方客户端在套餐窗口耗尽后会回退
    // 到积分（积分回退），所以节奏窗口 remaining<=0 时只要还有非百分比数值桶
    // （积分）可用就不判死，交给上游裁决。见 accounts/selection.js::isQuotaExhausted。
    quotaBalanceOutlivesWindow: true,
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
