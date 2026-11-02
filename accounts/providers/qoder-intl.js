/**
 * qoder-intl —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const qoderIntl = {
    id: "qoder-intl",
    label: "Qoder 国际版",
    family: "qoder",
    channel: "intl",
    host: "api1.qoder.sh",
    auth: "qoder",
    chat: {
      baseUrl: "https://api1.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation",
      forceStream: true,
      format: "qoder",
    },
    headers: {},
};
