/**
 * opencodego —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
import { opencodeRateFor } from "../opencode-rates.js";

export const opencodeGoModels = [
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash" },
  { id: "glm-5.3", name: "GLM-5.3" },
  { id: "glm-5.2", name: "GLM-5.2" },
  { id: "glm-5.1", name: "GLM-5.1" },
  { id: "glm-5", name: "GLM-5" },
  { id: "kimi-k3", name: "Kimi-K3" },
  { id: "kimi-k2.7-code", name: "Kimi-K2.7-Code" },
  { id: "kimi-k2.6", name: "Kimi-K2.6" },
  { id: "kimi-k2.5", name: "Kimi-K2.5" },
  { id: "longcat-2.0", name: "LongCat-2.0" },
  { id: "longcat-2.5-preview-free", name: "LongCat-2.5-Preview (Free)" },
  { id: "space-bunny-free", name: "Space-Bunny (Free)" },
  { id: "space-bunny", name: "Space-Bunny" },
  { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash" },
  { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash (alias)" },
  { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro" },
  { id: "deepseek-v4-flash", name: "DeepSeek-V4-Flash" },
  { id: "deepseek-v4-flash-vision-exp", name: "DeepSeek-V4-Flash-Vision (Exp)" },
  { id: "mimo-v2.6-flash", name: "MiMo-V2.6-Flash" },
  { id: "mimo-v2.6-pro", name: "MiMo-V2.6-Pro" },
  { id: "mimo-v2.5", name: "MiMo-V2.5" },
  { id: "mimo-v2.5-pro", name: "MiMo-V2.5-Pro" },
  { id: "mimo-v2-pro", name: "MiMo-V2-Pro" },
  { id: "mimo-v2-omni", name: "MiMo-V2-Omni" },
  { id: "hy4-preview", name: "Hy4-Preview" },
  { id: "hy3", name: "Hy3" },
  { id: "hy3-preview", name: "Hy3-Preview" },
  { id: "minimax-m3", name: "MiniMax-M3" },
  { id: "minimax-m2.7", name: "MiniMax-M2.7" },
  { id: "minimax-m2.5", name: "MiniMax-M2.5" },
  { id: "qwen3.8-max", name: "Qwen3.8-Max" },
  { id: "qwen3.8-flash", name: "Qwen3.8-Flash" },
  { id: "qwen3.7-max", name: "Qwen3.7-Max" },
  { id: "qwen3.7-plus", name: "Qwen3.7-Plus" },
  { id: "qwen3.6-plus", name: "Qwen3.6-Plus" },
  { id: "qwen3.5-plus", name: "Qwen3.5-Plus" },
  { id: "omen-alpha", name: "Omen Alpha" },
].map((model) => {
  // 倍率来自 scripts/scrape-opencode-rates.mjs 抓取的 OpenCode Go 定价页
  // （models/opencode-rates.js 生成文件）；没有对应定价行的模型不加该字段。
  const rate = opencodeRateFor(model.id) ?? opencodeRateFor(model.name);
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
