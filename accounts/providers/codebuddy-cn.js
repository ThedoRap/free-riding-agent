/**
 * codebuddy-cn —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const codebuddyCn = {
    id: "codebuddy-cn",
    label: "CodeBuddy CN",
    family: "codebuddy",
    channel: "cn",
    host: "copilot.tencent.com",
    userAgent: "CLI/2.108.1 CodeBuddy/2.108.1",
    oauthUserAgent: "CLI/2.63.2 CodeBuddy/2.63.2",
    auth: "bearer",
    oauth: {
      baseUrl: "https://copilot.tencent.com",
      stateUrl: "https://copilot.tencent.com/v2/plugin/auth/state",
      tokenUrl: "https://copilot.tencent.com/v2/plugin/auth/token",
      refreshUrl: "https://copilot.tencent.com/v2/plugin/auth/token/refresh",
      platform: "CLI",
      pollInterval: 5000,
    },
    usage: { url: "https://copilot.tencent.com/v2/billing/meter/get-user-resource" },
    chat: { baseUrl: "https://copilot.tencent.com/v2/chat/completions", forceStream: true, format: "openai" },
    headers: {
      "User-Agent": "CLI/2.108.1 CodeBuddy/2.108.1",
      "X-Product": "SaaS",
      "X-IDE-Type": "CLI",
      "X-IDE-Name": "CLI",
      "x-requested-with": "XMLHttpRequest",
      "x-codebuddy-request": "1",
    },
};
