/**
 * commandcode —— 模型表（从 models/catalog.js 拆出）。修改此文件只影响该渠道模型；
 * 新增渠道在 models/catalog/index.js 注册。
 */
// Command Code：内置兜底清单（参考实现 MODELS 的逐项复刻）；远程目录
// /provider/v1/models 可刷新覆盖。id 是转发时直接下发的名字，逐字保留。
// 倍率来自 scripts/scrape-commandcode-rates.mjs 抓取的 commandcode.ai/models
// 定价表（models/commandcode-rates.js 生成文件，口径同 opencode：blended / reference）；
// 没有对应定价行的模型不加该字段（如实显示「倍率未公布」，绝不猜）。
import { commandcodeRateFor } from "../commandcode-rates.js";

export const commandcodeModels = [
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
  { id: "claude-opus-4-8", name: "Claude Opus 4.8" },
  { id: "claude-opus-4-7", name: "Claude Opus 4.7" },
  { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5" },
  { id: "gpt-5.5", name: "GPT-5.5" },
  { id: "gpt-5.4", name: "GPT-5.4" },
  { id: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
  { id: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
  { id: "deepseek/deepseek-v4-pro", name: "DeepSeek V4 Pro" },
  { id: "deepseek/deepseek-v4-flash", name: "DeepSeek V4 Flash" },
  { id: "moonshotai/Kimi-K2.6", name: "Kimi K2.6" },
  { id: "moonshotai/Kimi-K2.5", name: "Kimi K2.5" },
  { id: "zai-org/GLM-5.1", name: "GLM 5.1" },
  { id: "zai-org/GLM-5", name: "GLM 5" },
  { id: "MiniMaxAI/MiniMax-M3", name: "MiniMax M3" },
  { id: "MiniMaxAI/MiniMax-M2.7", name: "MiniMax M2.7" },
  { id: "MiniMaxAI/MiniMax-M2.5", name: "MiniMax M2.5" },
  { id: "Qwen/Qwen3.6-Max-Preview", name: "Qwen 3.6 Max Preview" },
  { id: "Qwen/Qwen3.6-Plus", name: "Qwen 3.6 Plus" },
  { id: "Qwen/Qwen3.7-Max", name: "Qwen 3.7 Max" },
  { id: "stepfun/Step-3.7-Flash", name: "Step 3.7 Flash" },
  { id: "stepfun/Step-3.5-Flash", name: "Step 3.5 Flash" },
  { id: "xiaomi/mimo-v2.5-pro", name: "MiMo V2.5 Pro" },
  { id: "xiaomi/mimo-v2.5", name: "MiMo V2.5" },
  { id: "google/gemini-3.5-flash", name: "Gemini 3.5 Flash" },
  { id: "google/gemini-3.1-flash-lite", name: "Gemini 3.1 Flash Lite" },
].map((model) => {
  const rate = commandcodeRateFor(model.id) ?? commandcodeRateFor(model.name);
  return rate
    ? {
        ...model,
        rateMultiplier: rate.rateMultiplier,
        costMultiplier: rate.costMultiplier,
        blendedPerMTok: rate.blendedPerMTok,
        tokenPrices: rate.tokenPrices,
      }
    : model;
});
