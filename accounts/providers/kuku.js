/**
 * kuku —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const kuku = {
    id: "kuku",
    label: "KukuAI（百度文库）",
    family: "kuku",
    channel: "kuku",
    host: "kuku.baidu.com",
    auth: "kuku",
    chat: null, // 专用通道：建会话 → 分配算力 → SSE（gateway/kuku.js）
    headers: {},
};
