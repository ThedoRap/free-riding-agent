/**
 * officeace —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// OfficeAce：模型表由账号的模型网关下发（模型名随订阅变化），这里给常见条目兜底。
export const officeaceModels = [
  { id: "glm-5.3", name: "GLM-5.3" },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash" },
  { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash" },
];
