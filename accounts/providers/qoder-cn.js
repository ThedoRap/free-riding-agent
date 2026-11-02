/**
 * qoder-cn —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const qoderCn = {
    id: "qoder-cn",
    label: "Qoder 国内版",
    family: "qoder",
    channel: "cn",
    host: "gateway.qoder.com.cn",
    auth: "qoder",
    chat: {
      baseUrl: "https://gateway.qoder.com.cn/algo/api/v2/service/pro/sse/agent_chat_generation",
      forceStream: true,
      format: "qoder",
    },
    headers: {},
};
