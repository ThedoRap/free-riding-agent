/**
 * opendesign —— 模型表。
 *
 * 模型 id 来自 `GET https://amr-link.open-design.ai/v1/models`（2026-11-07 实测 14 个）。
 * rateMultiplier 取官方「Design Plan 模型与额度扣除倍率」表（open-design.ai/zh/model-credits）：
 *   倍率越低，同等用量扣的额度越少；与本仓库「rateMultiplier 越大越贵」的约定同向。
 *
 * 注意 deepseek-v4.1-flash 官方还有一个「限时谷价 0.25×」档，同一模型 id 无法区分，
 * 这里按常规 0.5× 记（保守：不把限时折扣算进长期成本）。
 */
export const opendesignModels = [
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", rateMultiplier: 0.5 },
  { id: "deepseek-v4.1-flash-eco", name: "DeepSeek V4.1 Flash Eco", rateMultiplier: 0.27 },
  { id: "minimax-m3.1-flash", name: "MiniMax M3.1 Flash", rateMultiplier: 1 },
  { id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash", rateMultiplier: 1 },
  { id: "mimo-v2.6-pro", name: "MiMo V2.6 Pro", rateMultiplier: 1 },
  { id: "hy4-preview", name: "Hy4 Preview", rateMultiplier: 1 },
  { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", rateMultiplier: 1 },
  { id: "deepseek-v4-flash-vision-exp", name: "DeepSeek V4 Flash Vision (Exp)", rateMultiplier: 1 },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", rateMultiplier: 1 },
  { id: "glm-5.3-flash", name: "GLM-5.3 Flash", rateMultiplier: 1 },
  { id: "kimi-k2.7-code", name: "Kimi K2.7 Code", rateMultiplier: 1 },
  { id: "claude-haiku-5.5", name: "Claude Haiku 5.5", rateMultiplier: 2 },
  { id: "glm-5.3-flashx", name: "GLM-5.3 Flash-X", rateMultiplier: 2 },
  { id: "gpt-6-luna", name: "GPT-6 Luna", rateMultiplier: 4 },
];
