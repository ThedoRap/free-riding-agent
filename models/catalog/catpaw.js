/**
 * catpaw —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// CatPaw 模型清单与**上游实际可用模型**对齐（2026-10-22 用
// POST /api/agent/maas/model-types 实拉得到，共 10 个，含倍率）：
//   auto / LongCat-2.0 / glm-5.3 / glm-5.3-flash / glm-5.3-flashx
//   deepseek-v4.1-flash / deepseek-v4-pro / MiniMax-M3 / MiniMax-M3.1-Flash / kimi-k3
// 旧清单里的 deepseek-v4-flash、glm-5.2 上游并不存在——旧协议下写错名字会被
// 静默落到默认模型（请求成功但跑的不是你要的模型），现在按真实 id 列出。
export const catpawModels = [
  { id: "auto", name: "CatPaw Auto" },
  { id: "LongCat-2.0", name: "LongCat 2.0" },
  { id: "glm-5.3", name: "GLM-5.3" },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash" },
  { id: "glm-5.3-flashx", name: "GLM-5.3-FlashX" },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
  { id: "MiniMax-M3", name: "MiniMax M3" },
  { id: "MiniMax-M3.1-Flash", name: "MiniMax M3.1 Flash" },
  { id: "kimi-k3", name: "Kimi K3" },
];
