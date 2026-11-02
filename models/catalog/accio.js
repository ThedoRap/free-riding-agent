/**
 * accio —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// Accio（phoenix 网关）：静态兜底清单 = 参考实现 models::FALLBACK 的逐项复刻
//（2026-09/10 实测）；远程目录 POST /api/llm/config（v1）可刷新覆盖，v1 比 v2
// 多 deepseek/moonshot/zhipu 三家。id 就是发送名（upstreamKey）；对外的双地区
// 共用这一份（上游按 x-package-region 给两份清单，同名模型两边都在卖）。
export const accioModels = [
  { id: "gemini-3-flash-preview", name: "Gemini 3 Flash" },
  { id: "gemini-3.1-pro-preview", name: "Gemini 3.1 Pro" },
  { id: "qwen3.6-plus", name: "Qwen 3.6 Plus" },
  { id: "qwen3-max-2026-01-23", name: "Qwen 3 Max" },
  { id: "gpt-5.4", name: "GPT 5.4" },
  { id: "gpt-5.2-1211", name: "GPT 5.2" },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
  { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
  { id: "glm-5", name: "GLM-5" },
  { id: "MiniMax-M2.5", name: "MiniMax M2.5" },
];
