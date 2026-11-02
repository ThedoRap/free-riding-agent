/**
 * codebuddy-intl —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const codebuddyIntl = {
    id: "codebuddy-intl",
    label: "CodeBuddy International",
    family: "codebuddy",
    channel: "intl",
    host: "www.codebuddy.ai",
    userAgent: "IDE/2.108.1 CodeBuddy/2.108.1",
    oauthUserAgent: "IDE/2.63.2 CodeBuddy/2.63.2",
    auth: "bearer",
    oauth: {
      baseUrl: "https://www.codebuddy.ai",
      stateUrl: "https://www.codebuddy.ai/v2/plugin/auth/state",
      tokenUrl: "https://www.codebuddy.ai/v2/plugin/auth/token",
      refreshUrl: "https://www.codebuddy.ai/v2/plugin/auth/token/refresh",
      platform: "ide",
      pollInterval: 5000,
    },
    usage: { url: "https://www.codebuddy.ai/v2/billing/meter/get-user-resource" },
    chat: { baseUrl: "https://www.codebuddy.ai/v2/chat/completions", forceStream: true, format: "openai" },
    headers: {
      "User-Agent": "IDE/2.108.1 CodeBuddy/2.108.1",
      "X-Product": "SaaS",
      "X-IDE-Type": "IDE",
      "X-IDE-Name": "IDE",
      "x-requested-with": "XMLHttpRequest",
      "x-codebuddy-request": "1",
    },
};
