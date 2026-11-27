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
    // 同 codebuddy-cn：`Monthly` 是每月刷满的补量包（refill: true），
    // 耗尽后 Bonus Pack（refill: false、过期不补）仍可花 —— 月度闸门不适用。
    // 两个渠道共用 accounts/usage.js 的同一套包分类，标记必须成对声明；
    // 只加一边会让国际版继续被闸门误伤（测试有 intl 的独立用例钉住）。
    monthlyGateExempt: true,
    oauth: {
      baseUrl: "https://www.codebuddy.ai",
      stateUrl: "https://www.codebuddy.ai/v2/plugin/auth/state",
      tokenUrl: "https://www.codebuddy.ai/v2/plugin/auth/token",
      refreshUrl: "https://www.codebuddy.ai/v2/plugin/auth/token/refresh",
      platform: "ide",
      pollInterval: 5000,
    },
    usage: { url: "https://www.codebuddy.ai/v2/billing/meter/get-user-resource" },
    // 积分汇总（2026-11-04）：同 CN，聚合视图在**不带 /v2** 的路径上。
    // `get-user-resource` 是逐笔额度包，汇总观感差；这个端点给的是
    // Packages + CreditGroups + TotalCredits。
    creditSummary: { url: "https://www.codebuddy.ai/billing/meter/get-user-resource-summary" },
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
