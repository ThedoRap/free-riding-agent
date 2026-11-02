/**
 * autoclaw-cn —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const autoclawCn = {
    id: "autoclaw-cn",
    label: "AutoClaw CN",
    family: "autoclaw",
    channel: "cn",
    host: "autoglm-acceleration-api.zhipuai.cn",
    auth: "autoclaw",
    chat: {
      baseUrl: "https://autoglm-acceleration-api.zhipuai.cn/autoclaw-proxy/proxy/autoclaw/v1/chat/completions",
      forceStream: true,
      format: "openai",
    },
    headers: {},
};
