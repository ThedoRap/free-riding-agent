/**
 * trae —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const trae = {
    id: "trae",
    label: "Trae Work (SOLO)",
    family: "trae",
    channel: "trae",
    host: "trae-api-cn.mchost.guru",
    auth: "trae",
    chat: {
      baseUrl: "https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat",
      forceStream: true,
      format: "trae",
    },
    headers: {
      Accept: "text/event-stream",
      "User-Agent": "Trae/0.1.52",
    },
};
