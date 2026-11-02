/**
 * zcodequotaplan —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
/** Idle / Highspeed 套餐的模型集（ground truth 同为 GLM-5.3 与 GLM-5.3-Flash）。 */
export const zcodeQuotaPlanModels = [
  { id: "GLM-5.3", name: "GLM-5.3" },
  { id: "GLM-5.3-Flash", name: "GLM-5.3-Flash" },
];
