/**
 * antigravity —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// Antigravity：上游只有 Gemini 系（Cloud Code Assist 的 v1internal 通道）。
// 真实目录由 :fetchAvailableModels 拉取覆盖，这里是拿不到目录时的兜底。
export const antigravityModels = [
  { id: "gemini-3-pro", name: "Gemini 3 Pro" },
  { id: "gemini-3-flash", name: "Gemini 3 Flash" },
  { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
  { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
];
