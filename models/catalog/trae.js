/**
 * trae —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// Trae SOLO：静态 config_name 清单（动态拉取失败时的回退）。
export const traeModels = [
  { id: "glm-5.3", name: "GLM-5.3" },
  { id: "glm-5.2", name: "GLM-5.2" },
  { id: "glm-5-turbo", name: "GLM-5-Turbo" },
  { id: "glm-5", name: "GLM-5" },
  { id: "kimi-k3", name: "Kimi-K3" },
  { id: "kimi-k2.7-code", name: "Kimi-K2.7-Code" },
  { id: "kimi-k2.6", name: "Kimi-K2.6" },
  { id: "DeepSeek-V4-Pro", name: "DeepSeek-V4-Pro" },
  { id: "DeepSeek-V4-Flash", name: "DeepSeek-V4-Flash" },
  { id: "DeepSeek-V4-Flash-Official", name: "DeepSeek-V4-Flash-Official" },
  { id: "Doubao-Seed-2.1-Pro", name: "Doubao-Seed-2.1-Pro" },
  { id: "Doubao-Seed-2.1-Turbo", name: "Doubao-Seed-2.1-Turbo" },
  { id: "Doubao-Seed-2.0-Code", name: "Doubao-Seed-2.0-Code" },
  { id: "minimax-m3", name: "MiniMax-M3" },
  { id: "qwen-3.7-plus", name: "Qwen-3.7-Plus" },
];
