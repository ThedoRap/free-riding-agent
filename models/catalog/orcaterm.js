/**
 * orcatterm —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// OrcaTerm：上游没有公开目录接口，内置清单（TokenHub 前缀由适配器补）。
export const orcatermModels = [
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash" },
  { id: "glm-5.3", name: "GLM-5.3" },
  { id: "hunyuan-turbos", name: "Hunyuan TurboS" },
];
