/**
 * codex —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// Codex（ChatGPT 订阅）：codex_client_models.json 的 slug。
export const codexModels = [
  { id: "gpt-6.1-sol", name: "GPT-6.1-Sol" },
  { id: "gpt-6-astra", name: "GPT-6-Astra" },
  { id: "gpt-6-sol", name: "GPT-6-Sol" },
  { id: "gpt-6-luna", name: "GPT-6-Luna" },
  { id: "gpt-reserve", name: "GPT-Reserve" },
  { id: "gpt-5.6-sol", name: "GPT-5.6-Sol" },
  { id: "gpt-5.6-terra", name: "GPT-5.6-Terra" },
  { id: "gpt-5.6-luna", name: "GPT-5.6-Luna" },
  { id: "gpt-5.5", name: "GPT-5.5" },
  { id: "codex-auto-review", name: "Codex Auto Review" },
];
