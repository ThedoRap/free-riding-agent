/**
 * xiaohuanxiong —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const xiaohuanxiong = {
    id: "xiaohuanxiong",
    label: "小浣熊",
    family: "xiaohuanxiong",
    channel: "xiaohuanxiong",
    host: "xiaohuanxiong.com",
    auth: "bearer",
    chat: {
      baseUrl: "https://xiaohuanxiong.com/api/web/llm/v2/chat/completions",
      forceStream: true,
      format: "openai",
    },
    headers: {
      Accept: "*/*",
      "User-Agent": "xhx2api/0.1.0",
    },
};
