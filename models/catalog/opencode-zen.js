/**
 * opencodezen —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// OpenCode Zen（opencode.ai/zen）：同一套 API Key，分为 Anthropic /messages
// 与 OpenAI /chat/completions 两种上游形态；仅 /responses 的模型暂不纳入。
import { opencodeZenRateFor } from "../opencode-rates.js";

export const opencodeZenModels = [
  { id: "claude-fable-5", name: "Claude Fable 5", format: "anthropic" },
  { id: "claude-fable-5-1", name: "Claude Fable 5.1", format: "anthropic" },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", format: "anthropic" },
  { id: "claude-opus-5", name: "Claude Opus 5", format: "anthropic" },
  { id: "claude-opus-4-8", name: "Claude Opus 4.8", format: "anthropic" },
  { id: "claude-opus-4-7", name: "Claude Opus 4.7", format: "anthropic" },
  { id: "claude-opus-4-6", name: "Claude Opus 4.6", format: "anthropic" },
  { id: "claude-opus-4-5", name: "Claude Opus 4.5", format: "anthropic" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", format: "anthropic" },
  { id: "claude-sonnet-5", name: "Claude Sonnet 5", format: "anthropic" },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", format: "anthropic" },
  { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", format: "anthropic" },
  { id: "claude-sonnet-4", name: "Claude Sonnet 4", format: "anthropic" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", format: "anthropic" },
  { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", format: "anthropic" },
  { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
  { id: "gemini-3.7-flash", name: "Gemini 3.7 Flash" },
  { id: "gemini-3.6-flash", name: "Gemini 3.6 Flash" },
  { id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite" },
  { id: "gemini-3.5-flash", name: "Gemini 3.5 Flash" },
  { id: "gemini-3.1-pro", name: "Gemini 3.1 Pro" },
  { id: "gemini-3-flash", name: "Gemini 3 Flash" },
  { id: "qwen3.8-max", name: "Qwen 3.8 Max", format: "anthropic" },
  { id: "qwen3.8-flash", name: "Qwen 3.8 Flash", format: "anthropic" },
  { id: "qwen3.7-max", name: "Qwen 3.7 Max", format: "anthropic" },
  { id: "qwen3.7-plus", name: "Qwen 3.7 Plus", format: "anthropic" },
  { id: "qwen3.6-plus", name: "Qwen 3.6 Plus", format: "anthropic" },
  { id: "qwen3.5-plus", name: "Qwen 3.5 Plus", format: "anthropic" },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
  { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" },
  { id: "deepseek-v4-flash-vision-exp", name: "DeepSeek V4 Flash Vision Exp" },
  { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
  { id: "glm-5.3", name: "GLM 5.3" },
  { id: "glm-5.2", name: "GLM 5.2" },
  { id: "glm-5.1", name: "GLM 5.1" },
  { id: "glm-5", name: "GLM 5" },
  { id: "minimax-m3", name: "MiniMax M3" },
  { id: "minimax-m2.7", name: "MiniMax M2.7" },
  { id: "minimax-m2.5", name: "MiniMax M2.5" },
  { id: "kimi-k3", name: "Kimi K3" },
  { id: "kimi-k2.7-code", name: "Kimi K2.7 Code" },
  { id: "kimi-k2.6", name: "Kimi K2.6" },
  { id: "kimi-k2.5", name: "Kimi K2.5" },
  { id: "big-pickle", name: "Big Pickle" },
  { id: "mistral-large-4", name: "Mistral Large 4" },
  { id: "deepseek-v4-flash-free", name: "DeepSeek V4 Flash (Free)" },
  { id: "mimo-v2.6-flash-free", name: "MiMo V2.6 Flash (Free)" },
  { id: "mimo-v2.5-free", name: "MiMo V2.5 (Free)" },
  { id: "ling-3.0-flash-fin-free", name: "Ling 3.0 Flash Fin (Free)" },
  { id: "ling-3.1-flash-free", name: "Ling 3.1 Flash (Free)" },
  { id: "fledge-alpha-free", name: "Fledge Alpha (Free)" },
  { id: "exo-free", name: "Exo (Free)" },
  { id: "nemotron-3-ultra-free", name: "Nemotron 3 Ultra (Free)" },
  { id: "nemotron-3.5-lightning-free", name: "Nemotron 3.5 Lightning (Free)" },
].map((model) => {
  // 倍率来自 OpenCode Zen 定价页（https://opencode.ai/v2/docs/console/models/ 的
  // 5 列按量付费表，models/opencode-rates.js 生成文件）；没有对应定价行的模型
  // 不加该字段。规则与 opencode-go.js 完全一致。
  const rate = opencodeZenRateFor(model.id) ?? opencodeZenRateFor(model.name);
  if (rate) return {
    ...model,
    rateMultiplier: rate.rateMultiplier,
    ...(rate.planCostRatio != null ? { planCostRatio: rate.planCostRatio } : {}),
    ...(rate.costMultiplier != null ? { costMultiplier: rate.costMultiplier } : {}),
    ...(rate.valueMultiple != null ? { valueMultiple: rate.valueMultiple } : {}),
    ...(rate.monthlyLimitUsd != null ? { monthlyLimitUsd: rate.monthlyLimitUsd } : {}),
    ...(rate.tokenPrices ? { tokenPrices: rate.tokenPrices } : {}),
  };
  // 免费模型：OpenCode 统一用 `-free` 后缀（另有 big-pickle）。这条规则必须与
  // 上游刷新解析器（model-refresh-service.js::parseOpenCodeModels）**一致** ——
  // 否则静态目录显示「倍率未公布」、刷新一次才变「免费」，同一个模型两种状态。
  if (/-free$/i.test(model.id) || model.id === "big-pickle") return { ...model, rateMultiplier: 0 };
  return model;
});
