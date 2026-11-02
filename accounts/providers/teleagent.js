/**
 * teleagent —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const teleagent = {
    id: "teleagent",
    label: "TeleAgent（天翼 AI）",
    family: "teleagent",
    channel: "teleagent",
    host: "agent.teleai.com.cn",
    auth: "teleagent",
    chat: {
      baseUrl: "https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions",
      forceStream: true,
      format: "openai",
    },
    headers: {},
};
