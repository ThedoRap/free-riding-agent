/**
 * devin —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// Devin：staticDevinModels 的内置清单（swe-1-6-slow 是老模型，未列）。
export const devinModels = [
  { id: "swe-2", name: "SWE-2" },
  { id: "claude-fable-5-1", name: "Claude Fable 5.1" },
  { id: "gpt-6-astra", name: "GPT-6 Astra" },
  { id: "glm-5-2", name: "GLM-5.2" },
  { id: "glm-5-3", name: "GLM-5.3" },
  { id: "glm-5-3-flash", name: "GLM-5.3 Flash" },
  { id: "gpt-5-6-sol", name: "GPT-5.6 Sol" },
  { id: "gemini-3-8-flash", name: "Gemini 3.8 Flash" },
  { id: "grok-4-6", name: "Grok 4.6" },
  { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" },
  { id: "deepseek-v4-1-flash", name: "DeepSeek V4.1 Flash" },
];
