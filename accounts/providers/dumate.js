/**
 * dumate —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const dumate = {
    id: "dumate",
    label: "百度搭子 DuMate",
    family: "dumate",
    channel: "dumate",
    host: "dumate.baidu.com",
    auth: "cookie",
    chat: {
      baseUrl: "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions",
      forceStream: true,
      format: "openai",
    },
    headers: {},
};
