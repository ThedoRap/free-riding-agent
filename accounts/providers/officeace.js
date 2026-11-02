/**
 * officeace —— 渠道常量（从 providers.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道；新增渠道在 accounts/providers/index.js 注册。
 */
export const officeace = {
    id: "officeace",
    label: "OfficeAce（华为云果办）",
    family: "officeace",
    channel: "officeace",
    host: "modelgw.office-claw",
    auth: "officeace",
    chat: null, // base 随账号走（meta.baseUrl），走专用通道
    headers: {},
};
