/**
 * grok —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// Grok（xAI Grok CLI）：models.json 的 xai 节（去掉 image/video/tts 内建项）。
export const grokModels = [
  { id: "grok-4.7", name: "Grok 4.7" },
  { id: "grok-4.7-build-fast", name: "Grok 4.7 Fast" },
  { id: "grok-4.6", name: "Grok 4.6" },
  { id: "grok-build-0.1", name: "Grok Build 0.1" },
  { id: "grok-4.5", name: "Grok 4.5" },
  { id: "grok-4.3", name: "Grok 4.3" },
  { id: "grok-3-mini", name: "Grok 3 Mini" },
  { id: "grok-3-mini-fast", name: "Grok 3 Mini Fast" },
  { id: "grok-composer-2.5-fast", name: "Composer 2.5 Fast" },
];
