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
    // 积分汇总（2026-11-04）：`get-user-resource` 返回的是**逐笔额度包**
    // （每笔签到/任务各一行，实测单账号 15+ 条，各带独立到期时间），
    // 汇总数字变化很小，用户会以为"签到没给积分"。
    // 这个端点（注意**没有 /v2**，且域名是 www.codebuddy.cn）返回聚合后的
    // Packages + CreditGroups + TotalCredits，才是客户端顶部显示的那个数。
    creditSummary: { url: "https://www.codebuddy.cn/billing/meter/get-user-resource-summary" },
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
