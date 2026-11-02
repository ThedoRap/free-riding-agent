/**
 * qodercn —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// Qoder：key 就是上游 x-model-key。
export const qoderCnModels = [
  { id: "auto", name: "Auto" },
  { id: "qmodel_38max", name: "Qwen3.8-Max" },
  { id: "qfmodel", name: "Qwen3.8-Flash" },
  { id: "qmodel_latest", name: "Qwen3.7-Max" },
  { id: "qmodel", name: "Qwen3.7-Plus" },
  { id: "q37fmodel", name: "Qwen3.7-Flash" },
  { id: "dmodel", name: "DeepSeek-V4-Pro" },
  { id: "dfmodel", name: "DeepSeek-Flash" },
  { id: "gmodel", name: "GLM-5.3" },
  { id: "gfmodel", name: "GLM-5.3-Flash" },
  { id: "gm51model", name: "GLM-5.2" },
  { id: "kmodel_latest", name: "Kimi-K3" },
  { id: "kmodel", name: "Kimi-K2.8-Preview" },
  { id: "mmodel", name: "MiniMax-M2.7" },
];
