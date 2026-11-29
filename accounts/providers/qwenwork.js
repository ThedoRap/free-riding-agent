/**
 * qwenwork —— 渠道常量（千问办公，纯本地 COSY 签名 + OAuth Device Flow）。
 */
export const qwenwork = {
  id: "qwenwork",
  label: "QwenWork",
  family: "qwenwork",
  channel: "cn",
  host: "gateway.qwenwork.cn",
  auth: "qwenwork",
  chat: {
    baseUrl: "https://gateway.qwenwork.cn/algo/api/v2/service/pro/sse/agent_chat_generation",
    forceStream: true,
    format: "qwenwork",
  },
  headers: {},
};
