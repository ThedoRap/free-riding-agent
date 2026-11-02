/**
 * loomy —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const loomy = {
    id: "loomy",
    label: "Loomy",
    family: "loomy",
    channel: "loomy",
    host: "loomyad.xunfei.cn",
    auth: "loomy",
    chat: {
      baseUrl: "https://loomyad.xunfei.cn/api/v1/chat/completions",
      forceStream: true,
      format: "openai",
    },
    headers: {
      Accept: "application/json",
      "loomy-version": "0.9.38",
    },
};
