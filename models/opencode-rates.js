/**
 * 本文件由 scripts/scrape-opencode-rates.mjs 自动生成 —— **不要手改**。
 * 数据源（两个计划，解析/计算逻辑在 gateway/opencode-pricing.js）：
 *   Go 计划：https://opencode.ai/v2/docs/console/go/
 *     「Go plan — pricing」表（$10/月，本文件的 monthlyLimitUsd / valueMultiple 取自它）
 *     「Go Plus plan — pricing」与「Go Teams plan — pricing」表（单价与 Go 相同，限额和计划价各自独立）
 *   Zen（按量付费）：https://opencode.ai/v2/docs/console/models/
 *     5 列定价表（Model | Input | Output | Cached Read | Cached Write，无 Monthly limit）
 * 重新生成：node scripts/scrape-opencode-rates.mjs
 * 运行时刷新优先实时抓取同一模块；本文件是**离线兜底**，不是唯一数据源。
 *
 * 倍率定义（沿用仓库既有约定：rateMultiplier: 0 = 免费，数值越大越贵）：
 *  1. blendedPerMTok = Input + Output —— 每 1M tokens 的输入/输出按 **1:1 等权**
 *     混合（这是本仓库的计价假设；Cached Read / Cached Write 不计入混合价）。
 *  2. 页面把 Input/Output 标为 Free 的模型 → rateMultiplier: 0（视为免费）。
 *  3. reference = 各计划内所有付费模型 blendedPerMTok 的最小值（最便宜的一档）。
 *  4. rateMultiplier = Math.round(blendedPerMTok / reference * 1000) / 1000，
 *     因此最便宜的付费模型恰好是 1，其余都 > 1。
 *  5. monthlyLimitUsd 取各档 Go 表的 Monthly limit（Unlimited → null；Zen 恒为 null）；
 *     valueMultiple = monthlyLimitUsd / 对应档位计划价（Zen 无计划价 → null）。
 *  6. rateMultiplier（套餐轴）= 计划价 / monthlyLimitUsd —— 与全仓库「越大越贵」一致：
 *     付 $10 拿 $80 额度 → 0.125（官方价的 12.5%）。Zen 无计划价 → 退回 costMultiplier。
 * 同一模型有分档价（Off-Peak/Peak、短/长上下文档）时，取 blendedPerMTok 最低的一档。
 */

/** 页面定价行原样数据（Go / Go Plus / Go Teams / Zen 四张表）。"-" / "Free" 一律记为 null。 */
export const OPENCODE_RATE_ROWS = [
  {"tableName":"Go","name":"GLM-5.3-Flash","input":0.15,"output":0.5,"cachedRead":0.03,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":0.65,"costMultiplier":2.167,"rateMultiplier":0.167},
  {"tableName":"Go","name":"GLM-5.3","input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":5.8,"costMultiplier":19.333,"rateMultiplier":0.667},
  {"tableName":"Go","name":"GLM-5.2","input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":5.8,"costMultiplier":19.333,"rateMultiplier":0.167},
  {"tableName":"Go","name":"Kimi K3.1 Pro","input":2,"output":10,"cachedRead":0.2,"cachedWrite":2,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":12,"costMultiplier":40,"rateMultiplier":0.667},
  {"tableName":"Go","name":"Kimi K3","input":3,"output":15,"cachedRead":0.3,"cachedWrite":3,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":18,"costMultiplier":60,"rateMultiplier":0.667},
  {"tableName":"Go","name":"Kimi K2.7 Code","input":0.95,"output":4,"cachedRead":0.19,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":4.95,"costMultiplier":16.5,"rateMultiplier":0.167},
  {"tableName":"Go","name":"LongCat-2.0","input":0.3,"output":1.2,"cachedRead":0.006,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":1.5,"costMultiplier":5,"rateMultiplier":0.167},
  {"tableName":"Go","name":"Step 5 Preview","input":1,"output":2.7,"cachedRead":0.1,"cachedWrite":null,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":3.7,"costMultiplier":12.333,"rateMultiplier":0.667},
  {"tableName":"Go","name":"Beam Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Go","name":"Iceman Contributor Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Go","name":"MiMo-V2.6-Flash","input":0.14,"output":0.28,"cachedRead":0.0028,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":0.42,"costMultiplier":1.4,"rateMultiplier":0.167},
  {"tableName":"Go","name":"MiMo-V2.6-Pro","input":0.435,"output":0.87,"cachedRead":0.003625,"cachedWrite":null,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":1.305,"costMultiplier":4.35,"rateMultiplier":0.667},
  {"tableName":"Go","name":"MiMo-V2.5","input":0.14,"output":0.28,"cachedRead":0.0028,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":0.42,"costMultiplier":1.4,"rateMultiplier":0.167},
  {"tableName":"Go","name":"MiMo-V2.5-Pro","input":0.435,"output":0.87,"cachedRead":0.003625,"cachedWrite":null,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":1.305,"costMultiplier":4.35,"rateMultiplier":0.667},
  {"tableName":"Go","name":"MiniMax M3.1 Flash","input":0.15,"output":0.6,"cachedRead":0.015,"cachedWrite":null,"monthlyLimitUsd":20,"valueMultiple":2,"planCostRatio":0.5,"blendedPerMTok":0.75,"costMultiplier":2.5,"rateMultiplier":0.5},
  {"tableName":"Go","name":"MiniMax M3 (≤ 512K tokens)","input":0.3,"output":1.2,"cachedRead":0.06,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":1.5,"costMultiplier":5,"rateMultiplier":0.167},
  {"tableName":"Go","name":"MiniMax M3 (> 512K tokens)","input":0.6,"output":2.4,"cachedRead":0.12,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":3,"costMultiplier":10,"rateMultiplier":0.167},
  {"tableName":"Go","name":"Muse Spark 1.3 Contributor","input":0.1,"output":0.2,"cachedRead":0.002,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":0.3,"costMultiplier":1,"rateMultiplier":0.167},
  {"tableName":"Go","name":"Muse Spark 1.2 Contributor","input":0.1,"output":0.2,"cachedRead":0.002,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":0.3,"costMultiplier":1,"rateMultiplier":0.167},
  {"tableName":"Go","name":"Qwen3.8 Max","input":2,"output":6,"cachedRead":0.25,"cachedWrite":2.5,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":8,"costMultiplier":26.667,"rateMultiplier":0.667},
  {"tableName":"Go","name":"Qwen3.8 Flash","input":0.15,"output":0.47,"cachedRead":0.016,"cachedWrite":0.2,"monthlyLimitUsd":30,"valueMultiple":3,"planCostRatio":0.333,"blendedPerMTok":0.62,"costMultiplier":2.067,"rateMultiplier":0.333},
  {"tableName":"Go","name":"Qwen3.7 Plus (≤ 256K tokens)","input":0.4,"output":1.6,"cachedRead":0.04,"cachedWrite":0.5,"monthlyLimitUsd":60,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":2,"costMultiplier":6.667,"rateMultiplier":0.167},
  {"tableName":"Go","name":"Qwen3.7 Plus (> 256K tokens)","input":1.2,"output":4.8,"cachedRead":0.12,"cachedWrite":1.5,"monthlyLimitUsd":60,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":6,"costMultiplier":20,"rateMultiplier":0.167},
  {"tableName":"Go","name":"DeepSeek V4.1 Flash (Off-Peak)","input":0.15,"output":0.6,"cachedRead":0.003,"cachedWrite":null,"monthlyLimitUsd":80,"valueMultiple":8,"planCostRatio":0.125,"blendedPerMTok":0.75,"costMultiplier":2.5,"rateMultiplier":0.125},
  {"tableName":"Go","name":"DeepSeek V4.1 Flash (Peak)","input":0.3,"output":1.2,"cachedRead":0.006,"cachedWrite":null,"monthlyLimitUsd":80,"valueMultiple":8,"planCostRatio":0.125,"blendedPerMTok":1.5,"costMultiplier":5,"rateMultiplier":0.125},
  {"tableName":"Go","name":"DeepSeek V4 Pro (Off-Peak)","input":0.66,"output":1.98,"cachedRead":0.022,"cachedWrite":null,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":2.64,"costMultiplier":8.8,"rateMultiplier":0.667},
  {"tableName":"Go","name":"DeepSeek V4 Pro (Peak)","input":1.32,"output":3.96,"cachedRead":0.044,"cachedWrite":null,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":5.28,"costMultiplier":17.6,"rateMultiplier":0.667},
  {"tableName":"Go","name":"Hy4 preview","input":0.834,"output":2.501,"cachedRead":0.042,"cachedWrite":null,"monthlyLimitUsd":30,"valueMultiple":3,"planCostRatio":0.333,"blendedPerMTok":3.335,"costMultiplier":11.117,"rateMultiplier":0.333},
  {"tableName":"Go","name":"Hy3","input":0.14,"output":0.58,"cachedRead":0.035,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":0.72,"costMultiplier":2.4,"rateMultiplier":0.167},
  {"tableName":"Go","name":"Grok 4.7 (≤ 200K tokens)","input":2,"output":6,"cachedRead":0.5,"cachedWrite":null,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":8,"costMultiplier":26.667,"rateMultiplier":0.667},
  {"tableName":"Go","name":"Grok 4.7 (> 200K tokens)","input":4,"output":12,"cachedRead":1,"cachedWrite":null,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":16,"costMultiplier":53.333,"rateMultiplier":0.667},
  {"tableName":"Go","name":"GPT 6 Luna (≤ 272K tokens)","input":0.1,"output":0.5,"cachedRead":0.01,"cachedWrite":0.125,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":0.6,"costMultiplier":2,"rateMultiplier":0.667},
  {"tableName":"Go","name":"GPT 6 Luna (> 272K tokens)","input":0.2,"output":0.75,"cachedRead":0.02,"cachedWrite":0.25,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":0.95,"costMultiplier":3.167,"rateMultiplier":0.667},
  {"tableName":"Go","name":"GPT 5.6 Luna (≤ 272K tokens)","input":0.2,"output":1.2,"cachedRead":0.02,"cachedWrite":0.25,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":1.4,"costMultiplier":4.667,"rateMultiplier":0.667},
  {"tableName":"Go","name":"GPT 5.6 Luna (> 272K tokens)","input":0.4,"output":1.8,"cachedRead":0.04,"cachedWrite":0.5,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":2.2,"costMultiplier":7.333,"rateMultiplier":0.667},
  {"tableName":"Go","name":"Claude Haiku 5.5 (≤ 100K tokens)","input":0.1,"output":0.5,"cachedRead":0.01,"cachedWrite":0.125,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":0.6,"costMultiplier":2,"rateMultiplier":0.667},
  {"tableName":"Go","name":"Claude Haiku 5.5 (> 100K tokens)","input":0.5,"output":2.5,"cachedRead":0.05,"cachedWrite":0.625,"monthlyLimitUsd":15,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":3,"costMultiplier":10,"rateMultiplier":0.667},
  {"tableName":"Go","name":"Gemini 4 Argon (50% off)","input":2,"output":10,"cachedRead":0.1,"cachedWrite":null,"monthlyLimitUsd":30,"valueMultiple":3,"planCostRatio":0.333,"blendedPerMTok":12,"costMultiplier":40,"rateMultiplier":0.333},
  {"tableName":"Go Plus","name":"GLM-5.3-Flash","input":0.15,"output":0.5,"cachedRead":0.03,"cachedWrite":null,"monthlyLimitUsd":180,"valueMultiple":4.5,"planCostRatio":0.222,"blendedPerMTok":0.65,"costMultiplier":2.167,"rateMultiplier":0.222},
  {"tableName":"Go Plus","name":"GLM-5.3","input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null,"monthlyLimitUsd":120,"valueMultiple":3,"planCostRatio":0.333,"blendedPerMTok":5.8,"costMultiplier":19.333,"rateMultiplier":0.333},
  {"tableName":"Go Plus","name":"GLM-5.2","input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null,"monthlyLimitUsd":180,"valueMultiple":4.5,"planCostRatio":0.222,"blendedPerMTok":5.8,"costMultiplier":19.333,"rateMultiplier":0.222},
  {"tableName":"Go Plus","name":"Kimi K3.1 Pro","input":2,"output":10,"cachedRead":0.2,"cachedWrite":2,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":12,"costMultiplier":40,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"Kimi K3","input":3,"output":15,"cachedRead":0.3,"cachedWrite":3,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":18,"costMultiplier":60,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"Kimi K2.7 Code","input":0.95,"output":4,"cachedRead":0.19,"cachedWrite":null,"monthlyLimitUsd":180,"valueMultiple":4.5,"planCostRatio":0.222,"blendedPerMTok":4.95,"costMultiplier":16.5,"rateMultiplier":0.222},
  {"tableName":"Go Plus","name":"LongCat-2.0","input":0.3,"output":1.2,"cachedRead":0.006,"cachedWrite":null,"monthlyLimitUsd":240,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":1.5,"costMultiplier":5,"rateMultiplier":0.167},
  {"tableName":"Go Plus","name":"Step 5 Preview","input":1,"output":2.7,"cachedRead":0.1,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":3.7,"costMultiplier":12.333,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"Beam Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Go Plus","name":"Iceman Contributor Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Go Plus","name":"MiMo-V2.6-Flash","input":0.14,"output":0.28,"cachedRead":0.0028,"cachedWrite":null,"monthlyLimitUsd":120,"valueMultiple":3,"planCostRatio":0.333,"blendedPerMTok":0.42,"costMultiplier":1.4,"rateMultiplier":0.333},
  {"tableName":"Go Plus","name":"MiMo-V2.6-Pro","input":0.435,"output":0.87,"cachedRead":0.003625,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":1.305,"costMultiplier":4.35,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"MiMo-V2.5","input":0.14,"output":0.28,"cachedRead":0.0028,"cachedWrite":null,"monthlyLimitUsd":120,"valueMultiple":3,"planCostRatio":0.333,"blendedPerMTok":0.42,"costMultiplier":1.4,"rateMultiplier":0.333},
  {"tableName":"Go Plus","name":"MiMo-V2.5-Pro","input":0.435,"output":0.87,"cachedRead":0.003625,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":1.305,"costMultiplier":4.35,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"MiniMax M3.1 Flash","input":0.15,"output":0.6,"cachedRead":0.015,"cachedWrite":null,"monthlyLimitUsd":80,"valueMultiple":2,"planCostRatio":0.5,"blendedPerMTok":0.75,"costMultiplier":2.5,"rateMultiplier":0.5},
  {"tableName":"Go Plus","name":"MiniMax M3 (≤ 512K tokens)","input":0.3,"output":1.2,"cachedRead":0.06,"cachedWrite":null,"monthlyLimitUsd":180,"valueMultiple":4.5,"planCostRatio":0.222,"blendedPerMTok":1.5,"costMultiplier":5,"rateMultiplier":0.222},
  {"tableName":"Go Plus","name":"MiniMax M3 (> 512K tokens)","input":0.6,"output":2.4,"cachedRead":0.12,"cachedWrite":null,"monthlyLimitUsd":180,"valueMultiple":4.5,"planCostRatio":0.222,"blendedPerMTok":3,"costMultiplier":10,"rateMultiplier":0.222},
  {"tableName":"Go Plus","name":"Muse Spark 1.3 Contributor","input":0.1,"output":0.2,"cachedRead":0.002,"cachedWrite":null,"monthlyLimitUsd":120,"valueMultiple":3,"planCostRatio":0.333,"blendedPerMTok":0.3,"costMultiplier":1,"rateMultiplier":0.333},
  {"tableName":"Go Plus","name":"Muse Spark 1.2 Contributor","input":0.1,"output":0.2,"cachedRead":0.002,"cachedWrite":null,"monthlyLimitUsd":120,"valueMultiple":3,"planCostRatio":0.333,"blendedPerMTok":0.3,"costMultiplier":1,"rateMultiplier":0.333},
  {"tableName":"Go Plus","name":"Qwen3.8 Max","input":2,"output":6,"cachedRead":0.25,"cachedWrite":2.5,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":8,"costMultiplier":26.667,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"Qwen3.8 Flash","input":0.15,"output":0.47,"cachedRead":0.016,"cachedWrite":0.2,"monthlyLimitUsd":90,"valueMultiple":2.25,"planCostRatio":0.444,"blendedPerMTok":0.62,"costMultiplier":2.067,"rateMultiplier":0.444},
  {"tableName":"Go Plus","name":"Qwen3.7 Plus (≤ 256K tokens)","input":0.4,"output":1.6,"cachedRead":0.04,"cachedWrite":0.5,"monthlyLimitUsd":180,"valueMultiple":4.5,"planCostRatio":0.222,"blendedPerMTok":2,"costMultiplier":6.667,"rateMultiplier":0.222},
  {"tableName":"Go Plus","name":"Qwen3.7 Plus (> 256K tokens)","input":1.2,"output":4.8,"cachedRead":0.12,"cachedWrite":1.5,"monthlyLimitUsd":180,"valueMultiple":4.5,"planCostRatio":0.222,"blendedPerMTok":6,"costMultiplier":20,"rateMultiplier":0.222},
  {"tableName":"Go Plus","name":"DeepSeek V4.1 Flash (Off-Peak)","input":0.15,"output":0.6,"cachedRead":0.003,"cachedWrite":null,"monthlyLimitUsd":160,"valueMultiple":4,"planCostRatio":0.25,"blendedPerMTok":0.75,"costMultiplier":2.5,"rateMultiplier":0.25},
  {"tableName":"Go Plus","name":"DeepSeek V4.1 Flash (Peak)","input":0.3,"output":1.2,"cachedRead":0.006,"cachedWrite":null,"monthlyLimitUsd":160,"valueMultiple":4,"planCostRatio":0.25,"blendedPerMTok":1.5,"costMultiplier":5,"rateMultiplier":0.25},
  {"tableName":"Go Plus","name":"DeepSeek V4 Pro (Off-Peak)","input":0.66,"output":1.98,"cachedRead":0.022,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":2.64,"costMultiplier":8.8,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"DeepSeek V4 Pro (Peak)","input":1.32,"output":3.96,"cachedRead":0.044,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":5.28,"costMultiplier":17.6,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"Hy4 preview","input":0.834,"output":2.501,"cachedRead":0.042,"cachedWrite":null,"monthlyLimitUsd":120,"valueMultiple":3,"planCostRatio":0.333,"blendedPerMTok":3.335,"costMultiplier":11.117,"rateMultiplier":0.333},
  {"tableName":"Go Plus","name":"Hy3","input":0.14,"output":0.58,"cachedRead":0.035,"cachedWrite":null,"monthlyLimitUsd":240,"valueMultiple":6,"planCostRatio":0.167,"blendedPerMTok":0.72,"costMultiplier":2.4,"rateMultiplier":0.167},
  {"tableName":"Go Plus","name":"Grok 4.7 (≤ 200K tokens)","input":2,"output":6,"cachedRead":0.5,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":8,"costMultiplier":26.667,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"Grok 4.7 (> 200K tokens)","input":4,"output":12,"cachedRead":1,"cachedWrite":null,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":16,"costMultiplier":53.333,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"GPT 6 Luna (≤ 272K tokens)","input":0.1,"output":0.5,"cachedRead":0.01,"cachedWrite":0.125,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":0.6,"costMultiplier":2,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"GPT 6 Luna (> 272K tokens)","input":0.2,"output":0.75,"cachedRead":0.02,"cachedWrite":0.25,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":0.95,"costMultiplier":3.167,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"GPT 5.6 Luna (≤ 272K tokens)","input":0.2,"output":1.2,"cachedRead":0.02,"cachedWrite":0.25,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":1.4,"costMultiplier":4.667,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"GPT 5.6 Luna (> 272K tokens)","input":0.4,"output":1.8,"cachedRead":0.04,"cachedWrite":0.5,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":2.2,"costMultiplier":7.333,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"Claude Haiku 5.5 (≤ 100K tokens)","input":0.1,"output":0.5,"cachedRead":0.01,"cachedWrite":0.125,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":0.6,"costMultiplier":2,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"Claude Haiku 5.5 (> 100K tokens)","input":0.5,"output":2.5,"cachedRead":0.05,"cachedWrite":0.625,"monthlyLimitUsd":60,"valueMultiple":1.5,"planCostRatio":0.667,"blendedPerMTok":3,"costMultiplier":10,"rateMultiplier":0.667},
  {"tableName":"Go Plus","name":"Gemini 4 Argon (50% off)","input":2,"output":10,"cachedRead":0.1,"cachedWrite":null,"monthlyLimitUsd":120,"valueMultiple":3,"planCostRatio":0.333,"blendedPerMTok":12,"costMultiplier":40,"rateMultiplier":0.333},
  {"tableName":"Go Teams","name":"GLM-5.3-Flash","input":0.15,"output":0.5,"cachedRead":0.03,"cachedWrite":null,"monthlyLimitUsd":65,"valueMultiple":3.25,"planCostRatio":0.308,"blendedPerMTok":0.65,"costMultiplier":2.167,"rateMultiplier":0.308},
  {"tableName":"Go Teams","name":"GLM-5.3","input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":5.8,"costMultiplier":19.333,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"GLM-5.2","input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null,"monthlyLimitUsd":65,"valueMultiple":3.25,"planCostRatio":0.308,"blendedPerMTok":5.8,"costMultiplier":19.333,"rateMultiplier":0.308},
  {"tableName":"Go Teams","name":"Kimi K3.1 Pro","input":2,"output":10,"cachedRead":0.2,"cachedWrite":2,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":12,"costMultiplier":40,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"Kimi K3","input":3,"output":15,"cachedRead":0.3,"cachedWrite":3,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":18,"costMultiplier":60,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"Kimi K2.7 Code","input":0.95,"output":4,"cachedRead":0.19,"cachedWrite":null,"monthlyLimitUsd":65,"valueMultiple":3.25,"planCostRatio":0.308,"blendedPerMTok":4.95,"costMultiplier":16.5,"rateMultiplier":0.308},
  {"tableName":"Go Teams","name":"LongCat-2.0","input":0.3,"output":1.2,"cachedRead":0.006,"cachedWrite":null,"monthlyLimitUsd":65,"valueMultiple":3.25,"planCostRatio":0.308,"blendedPerMTok":1.5,"costMultiplier":5,"rateMultiplier":0.308},
  {"tableName":"Go Teams","name":"Step 5 Preview","input":1,"output":2.7,"cachedRead":0.1,"cachedWrite":null,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":3.7,"costMultiplier":12.333,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"Beam Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Go Teams","name":"Iceman Contributor Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Go Teams","name":"MiMo-V2.6-Flash","input":0.14,"output":0.28,"cachedRead":0.0028,"cachedWrite":null,"monthlyLimitUsd":65,"valueMultiple":3.25,"planCostRatio":0.308,"blendedPerMTok":0.42,"costMultiplier":1.4,"rateMultiplier":0.308},
  {"tableName":"Go Teams","name":"MiMo-V2.6-Pro","input":0.435,"output":0.87,"cachedRead":0.003625,"cachedWrite":null,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":1.305,"costMultiplier":4.35,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"MiMo-V2.5","input":0.14,"output":0.28,"cachedRead":0.0028,"cachedWrite":null,"monthlyLimitUsd":65,"valueMultiple":3.25,"planCostRatio":0.308,"blendedPerMTok":0.42,"costMultiplier":1.4,"rateMultiplier":0.308},
  {"tableName":"Go Teams","name":"MiMo-V2.5-Pro","input":0.435,"output":0.87,"cachedRead":0.003625,"cachedWrite":null,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":1.305,"costMultiplier":4.35,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"MiniMax M3.1 Flash","input":0.15,"output":0.6,"cachedRead":0.015,"cachedWrite":null,"monthlyLimitUsd":25,"valueMultiple":1.25,"planCostRatio":0.8,"blendedPerMTok":0.75,"costMultiplier":2.5,"rateMultiplier":0.8},
  {"tableName":"Go Teams","name":"MiniMax M3 (≤ 512K tokens)","input":0.3,"output":1.2,"cachedRead":0.06,"cachedWrite":null,"monthlyLimitUsd":65,"valueMultiple":3.25,"planCostRatio":0.308,"blendedPerMTok":1.5,"costMultiplier":5,"rateMultiplier":0.308},
  {"tableName":"Go Teams","name":"MiniMax M3 (> 512K tokens)","input":0.6,"output":2.4,"cachedRead":0.12,"cachedWrite":null,"monthlyLimitUsd":65,"valueMultiple":3.25,"planCostRatio":0.308,"blendedPerMTok":3,"costMultiplier":10,"rateMultiplier":0.308},
  {"tableName":"Go Teams","name":"Muse Spark 1.3 Contributor","input":0.1,"output":0.2,"cachedRead":0.002,"cachedWrite":null,"monthlyLimitUsd":65,"valueMultiple":3.25,"planCostRatio":0.308,"blendedPerMTok":0.3,"costMultiplier":1,"rateMultiplier":0.308},
  {"tableName":"Go Teams","name":"Muse Spark 1.2 Contributor","input":0.1,"output":0.2,"cachedRead":0.002,"cachedWrite":null,"monthlyLimitUsd":65,"valueMultiple":3.25,"planCostRatio":0.308,"blendedPerMTok":0.3,"costMultiplier":1,"rateMultiplier":0.308},
  {"tableName":"Go Teams","name":"Qwen3.8 Max","input":2,"output":6,"cachedRead":0.25,"cachedWrite":2.5,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":8,"costMultiplier":26.667,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"Qwen3.8 Flash","input":0.15,"output":0.47,"cachedRead":0.016,"cachedWrite":0.2,"monthlyLimitUsd":35,"valueMultiple":1.75,"planCostRatio":0.571,"blendedPerMTok":0.62,"costMultiplier":2.067,"rateMultiplier":0.571},
  {"tableName":"Go Teams","name":"Qwen3.7 Plus (≤ 256K tokens)","input":0.4,"output":1.6,"cachedRead":0.04,"cachedWrite":0.5,"monthlyLimitUsd":65,"valueMultiple":3.25,"planCostRatio":0.308,"blendedPerMTok":2,"costMultiplier":6.667,"rateMultiplier":0.308},
  {"tableName":"Go Teams","name":"Qwen3.7 Plus (> 256K tokens)","input":1.2,"output":4.8,"cachedRead":0.12,"cachedWrite":1.5,"monthlyLimitUsd":65,"valueMultiple":3.25,"planCostRatio":0.308,"blendedPerMTok":6,"costMultiplier":20,"rateMultiplier":0.308},
  {"tableName":"Go Teams","name":"DeepSeek V4.1 Flash (Off-Peak)","input":0.15,"output":0.6,"cachedRead":0.003,"cachedWrite":null,"monthlyLimitUsd":85,"valueMultiple":4.25,"planCostRatio":0.235,"blendedPerMTok":0.75,"costMultiplier":2.5,"rateMultiplier":0.235},
  {"tableName":"Go Teams","name":"DeepSeek V4.1 Flash (Peak)","input":0.3,"output":1.2,"cachedRead":0.006,"cachedWrite":null,"monthlyLimitUsd":85,"valueMultiple":4.25,"planCostRatio":0.235,"blendedPerMTok":1.5,"costMultiplier":5,"rateMultiplier":0.235},
  {"tableName":"Go Teams","name":"DeepSeek V4 Pro (Off-Peak)","input":0.66,"output":1.98,"cachedRead":0.022,"cachedWrite":null,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":2.64,"costMultiplier":8.8,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"DeepSeek V4 Pro (Peak)","input":1.32,"output":3.96,"cachedRead":0.044,"cachedWrite":null,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":5.28,"costMultiplier":17.6,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"Hy4 preview","input":0.834,"output":2.501,"cachedRead":0.042,"cachedWrite":null,"monthlyLimitUsd":35,"valueMultiple":1.75,"planCostRatio":0.571,"blendedPerMTok":3.335,"costMultiplier":11.117,"rateMultiplier":0.571},
  {"tableName":"Go Teams","name":"Hy3","input":0.14,"output":0.58,"cachedRead":0.035,"cachedWrite":null,"monthlyLimitUsd":65,"valueMultiple":3.25,"planCostRatio":0.308,"blendedPerMTok":0.72,"costMultiplier":2.4,"rateMultiplier":0.308},
  {"tableName":"Go Teams","name":"Grok 4.7 (≤ 200K tokens)","input":2,"output":6,"cachedRead":0.5,"cachedWrite":null,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":8,"costMultiplier":26.667,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"Grok 4.7 (> 200K tokens)","input":4,"output":12,"cachedRead":1,"cachedWrite":null,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":16,"costMultiplier":53.333,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"GPT 6 Luna (≤ 272K tokens)","input":0.1,"output":0.5,"cachedRead":0.01,"cachedWrite":0.125,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":0.6,"costMultiplier":2,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"GPT 6 Luna (> 272K tokens)","input":0.2,"output":0.75,"cachedRead":0.02,"cachedWrite":0.25,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":0.95,"costMultiplier":3.167,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"GPT 5.6 Luna (≤ 272K tokens)","input":0.2,"output":1.2,"cachedRead":0.02,"cachedWrite":0.25,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":1.4,"costMultiplier":4.667,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"GPT 5.6 Luna (> 272K tokens)","input":0.4,"output":1.8,"cachedRead":0.04,"cachedWrite":0.5,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":2.2,"costMultiplier":7.333,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"Claude Haiku 5.5 (≤ 100K tokens)","input":0.1,"output":0.5,"cachedRead":0.01,"cachedWrite":0.125,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":0.6,"costMultiplier":2,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"Claude Haiku 5.5 (> 100K tokens)","input":0.5,"output":2.5,"cachedRead":0.05,"cachedWrite":0.625,"monthlyLimitUsd":20,"valueMultiple":1,"planCostRatio":1,"blendedPerMTok":3,"costMultiplier":10,"rateMultiplier":1},
  {"tableName":"Go Teams","name":"Gemini 4 Argon (50% off)","input":2,"output":10,"cachedRead":0.1,"cachedWrite":null,"monthlyLimitUsd":35,"valueMultiple":1.75,"planCostRatio":0.571,"blendedPerMTok":12,"costMultiplier":40,"rateMultiplier":0.571},
  {"tableName":"Zen","name":"Big Pickle","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Zen","name":"GLM-5.3-Flash Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Zen","name":"DeepSeek V4.1 Flash Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Zen","name":"Beam Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Zen","name":"Flint 40B Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Zen","name":"MiMo-V2.6-Flash Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Zen","name":"Nemotron 3 Ultra Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Zen","name":"Nemotron 3.5 Lightning Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Zen","name":"Nemotron 3.5 Super VL Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Zen","name":"Jev 1.13 Free","input":null,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Zen","name":"Jev 1.13","input":0.042,"output":null,"cachedRead":null,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"tableName":"Zen","name":"MiniMax M3","input":0.3,"output":1.2,"cachedRead":0.06,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":1.5,"costMultiplier":3.333,"rateMultiplier":3.333},
  {"tableName":"Zen","name":"MiniMax M2.7","input":0.3,"output":1.2,"cachedRead":0.06,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":1.5,"costMultiplier":3.333,"rateMultiplier":3.333},
  {"tableName":"Zen","name":"MiniMax M2.5","input":0.3,"output":1.2,"cachedRead":0.06,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":1.5,"costMultiplier":3.333,"rateMultiplier":3.333},
  {"tableName":"Zen","name":"GLM 5.3 Flash","input":0.15,"output":0.5,"cachedRead":0.03,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0.65,"costMultiplier":1.444,"rateMultiplier":1.444},
  {"tableName":"Zen","name":"GLM 5.3","input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":5.8,"costMultiplier":12.889,"rateMultiplier":12.889},
  {"tableName":"Zen","name":"GLM 5.2","input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":5.8,"costMultiplier":12.889,"rateMultiplier":12.889},
  {"tableName":"Zen","name":"GLM 5.1","input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":5.8,"costMultiplier":12.889,"rateMultiplier":12.889},
  {"tableName":"Zen","name":"GLM 5","input":1,"output":3.2,"cachedRead":0.2,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":4.2,"costMultiplier":9.333,"rateMultiplier":9.333},
  {"tableName":"Zen","name":"Kimi K2.7 Code","input":0.95,"output":4,"cachedRead":0.19,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":4.95,"costMultiplier":11,"rateMultiplier":11},
  {"tableName":"Zen","name":"Kimi K3","input":3,"output":15,"cachedRead":0.3,"cachedWrite":3,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":18,"costMultiplier":40,"rateMultiplier":40},
  {"tableName":"Zen","name":"Kimi K2.6","input":0.95,"output":4,"cachedRead":0.16,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":4.95,"costMultiplier":11,"rateMultiplier":11},
  {"tableName":"Zen","name":"Kimi K2.5","input":0.6,"output":3,"cachedRead":0.1,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":3.6,"costMultiplier":8,"rateMultiplier":8},
  {"tableName":"Zen","name":"Mistral Large 4 (50% off)","input":0.68,"output":2.09,"cachedRead":0.07,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":2.77,"costMultiplier":6.156,"rateMultiplier":6.156},
  {"tableName":"Zen","name":"Qwen3.8 Max","input":2,"output":6,"cachedRead":0.25,"cachedWrite":2.5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":8,"costMultiplier":17.778,"rateMultiplier":17.778},
  {"tableName":"Zen","name":"Qwen3.8 Flash","input":0.15,"output":0.47,"cachedRead":0.016,"cachedWrite":0.2,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0.62,"costMultiplier":1.378,"rateMultiplier":1.378},
  {"tableName":"Zen","name":"Qwen3.6 Plus","input":0.5,"output":3,"cachedRead":0.05,"cachedWrite":0.625,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":3.5,"costMultiplier":7.778,"rateMultiplier":7.778},
  {"tableName":"Zen","name":"Qwen3.5 Plus","input":0.2,"output":1.2,"cachedRead":0.02,"cachedWrite":0.25,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":1.4,"costMultiplier":3.111,"rateMultiplier":3.111},
  {"tableName":"Zen","name":"DeepSeek V4.1 Flash","input":0.3,"output":1.2,"cachedRead":0.006,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":1.5,"costMultiplier":3.333,"rateMultiplier":3.333},
  {"tableName":"Zen","name":"DeepSeek V4 Pro","input":1.74,"output":3.48,"cachedRead":0.145,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":5.22,"costMultiplier":11.6,"rateMultiplier":11.6},
  {"tableName":"Zen","name":"Claude Fable 5.1","input":10,"output":50,"cachedRead":0.25,"cachedWrite":12.5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":60,"costMultiplier":133.333,"rateMultiplier":133.333},
  {"tableName":"Zen","name":"Claude Fable 5","input":10,"output":50,"cachedRead":1,"cachedWrite":12.5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":60,"costMultiplier":133.333,"rateMultiplier":133.333},
  {"tableName":"Zen","name":"Claude Opus 5.5","input":4,"output":20,"cachedRead":0.2,"cachedWrite":5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":24,"costMultiplier":53.333,"rateMultiplier":53.333},
  {"tableName":"Zen","name":"Claude Opus 5","input":5,"output":25,"cachedRead":0.5,"cachedWrite":6.25,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":30,"costMultiplier":66.667,"rateMultiplier":66.667},
  {"tableName":"Zen","name":"Claude Opus 4.8","input":5,"output":25,"cachedRead":0.5,"cachedWrite":6.25,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":30,"costMultiplier":66.667,"rateMultiplier":66.667},
  {"tableName":"Zen","name":"Claude Opus 4.7","input":5,"output":25,"cachedRead":0.5,"cachedWrite":6.25,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":30,"costMultiplier":66.667,"rateMultiplier":66.667},
  {"tableName":"Zen","name":"Claude Opus 4.6","input":5,"output":25,"cachedRead":0.5,"cachedWrite":6.25,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":30,"costMultiplier":66.667,"rateMultiplier":66.667},
  {"tableName":"Zen","name":"Claude Opus 4.5","input":5,"output":25,"cachedRead":0.5,"cachedWrite":6.25,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":30,"costMultiplier":66.667,"rateMultiplier":66.667},
  {"tableName":"Zen","name":"Claude Sonnet 5.5","input":2,"output":10,"cachedRead":0.2,"cachedWrite":2.5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":12,"costMultiplier":26.667,"rateMultiplier":26.667},
  {"tableName":"Zen","name":"Claude Sonnet 5","input":2,"output":10,"cachedRead":0.2,"cachedWrite":2.5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":12,"costMultiplier":26.667,"rateMultiplier":26.667},
  {"tableName":"Zen","name":"Claude Sonnet 4.6","input":3,"output":15,"cachedRead":0.3,"cachedWrite":3.75,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":18,"costMultiplier":40,"rateMultiplier":40},
  {"tableName":"Zen","name":"Claude Sonnet 4.5 (≤ 200K tokens)","input":3,"output":15,"cachedRead":0.3,"cachedWrite":3.75,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":18,"costMultiplier":40,"rateMultiplier":40},
  {"tableName":"Zen","name":"Claude Sonnet 4.5 (> 200K tokens)","input":6,"output":22.5,"cachedRead":0.6,"cachedWrite":7.5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":28.5,"costMultiplier":63.333,"rateMultiplier":63.333},
  {"tableName":"Zen","name":"Claude Haiku 5.5 (≤ 100K tokens)","input":0.1,"output":0.5,"cachedRead":0.01,"cachedWrite":0.125,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0.6,"costMultiplier":1.333,"rateMultiplier":1.333},
  {"tableName":"Zen","name":"Claude Haiku 5.5 (> 100K tokens)","input":0.5,"output":2.5,"cachedRead":0.05,"cachedWrite":0.625,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":3,"costMultiplier":6.667,"rateMultiplier":6.667},
  {"tableName":"Zen","name":"Claude Haiku 4.5","input":1,"output":5,"cachedRead":0.1,"cachedWrite":1.25,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":6,"costMultiplier":13.333,"rateMultiplier":13.333},
  {"tableName":"Zen","name":"Gemini 4 Argon (50% off)","input":2,"output":10,"cachedRead":0.1,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":12,"costMultiplier":26.667,"rateMultiplier":26.667},
  {"tableName":"Zen","name":"Gemini 3.8 Flash","input":1.5,"output":7.5,"cachedRead":0.15,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":9,"costMultiplier":20,"rateMultiplier":20},
  {"tableName":"Zen","name":"Gemini 3.7 Flash","input":1.5,"output":7.5,"cachedRead":0.15,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":9,"costMultiplier":20,"rateMultiplier":20},
  {"tableName":"Zen","name":"Gemini 3.6 Flash","input":1.5,"output":7.5,"cachedRead":0.15,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":9,"costMultiplier":20,"rateMultiplier":20},
  {"tableName":"Zen","name":"Gemini 3.5 Flash","input":1.5,"output":9,"cachedRead":0.15,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":10.5,"costMultiplier":23.333,"rateMultiplier":23.333},
  {"tableName":"Zen","name":"Gemini 3.5 Flash Lite","input":0.3,"output":2.5,"cachedRead":0.03,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":2.8,"costMultiplier":6.222,"rateMultiplier":6.222},
  {"tableName":"Zen","name":"Gemini 3.1 Pro (≤ 200K tokens)","input":2,"output":12,"cachedRead":0.2,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":14,"costMultiplier":31.111,"rateMultiplier":31.111},
  {"tableName":"Zen","name":"Gemini 3.1 Pro (> 200K tokens)","input":4,"output":18,"cachedRead":0.4,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":22,"costMultiplier":48.889,"rateMultiplier":48.889},
  {"tableName":"Zen","name":"Gemini 3 Flash","input":0.5,"output":3,"cachedRead":0.05,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":3.5,"costMultiplier":7.778,"rateMultiplier":7.778},
  {"tableName":"Zen","name":"Grok 4.7 (≤ 200K tokens)","input":2,"output":6,"cachedRead":0.5,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":8,"costMultiplier":17.778,"rateMultiplier":17.778},
  {"tableName":"Zen","name":"Grok 4.7 (> 200K tokens)","input":4,"output":12,"cachedRead":1,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":16,"costMultiplier":35.556,"rateMultiplier":35.556},
  {"tableName":"Zen","name":"Grok 4.6 (≤ 200K tokens)","input":2,"output":6,"cachedRead":0.5,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":8,"costMultiplier":17.778,"rateMultiplier":17.778},
  {"tableName":"Zen","name":"Grok 4.6 (> 200K tokens)","input":4,"output":12,"cachedRead":1,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":16,"costMultiplier":35.556,"rateMultiplier":35.556},
  {"tableName":"Zen","name":"Grok 4.5 (≤ 200K tokens)","input":2,"output":6,"cachedRead":0.3,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":8,"costMultiplier":17.778,"rateMultiplier":17.778},
  {"tableName":"Zen","name":"Grok 4.5 (> 200K tokens)","input":4,"output":12,"cachedRead":0.6,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":16,"costMultiplier":35.556,"rateMultiplier":35.556},
  {"tableName":"Zen","name":"Grok Build 0.1","input":1,"output":2,"cachedRead":0.2,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":3,"costMultiplier":6.667,"rateMultiplier":6.667},
  {"tableName":"Zen","name":"Muse Wonder 1.0","input":4,"output":20,"cachedRead":0.2,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":24,"costMultiplier":53.333,"rateMultiplier":53.333},
  {"tableName":"Zen","name":"Muse Spark 1.3","input":1.25,"output":4.25,"cachedRead":0.15,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":5.5,"costMultiplier":12.222,"rateMultiplier":12.222},
  {"tableName":"Zen","name":"Muse Spark 1.2","input":1.25,"output":4.25,"cachedRead":0.15,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":5.5,"costMultiplier":12.222,"rateMultiplier":12.222},
  {"tableName":"Zen","name":"GPT 6 Astra (≤ 272K tokens)","input":10,"output":50,"cachedRead":1,"cachedWrite":12.5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":60,"costMultiplier":133.333,"rateMultiplier":133.333},
  {"tableName":"Zen","name":"GPT 6 Astra (> 272K tokens)","input":20,"output":75,"cachedRead":2,"cachedWrite":25,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":95,"costMultiplier":211.111,"rateMultiplier":211.111},
  {"tableName":"Zen","name":"GPT 6 Sol (≤ 272K tokens)","input":2,"output":10,"cachedRead":0.2,"cachedWrite":2.5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":12,"costMultiplier":26.667,"rateMultiplier":26.667},
  {"tableName":"Zen","name":"GPT 6 Sol (> 272K tokens)","input":4,"output":15,"cachedRead":0.4,"cachedWrite":5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":19,"costMultiplier":42.222,"rateMultiplier":42.222},
  {"tableName":"Zen","name":"GPT 6.1 Sol (≤ 272K tokens)","input":2,"output":10,"cachedRead":0.1,"cachedWrite":2.5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":12,"costMultiplier":26.667,"rateMultiplier":26.667},
  {"tableName":"Zen","name":"GPT 6.1 Sol (> 272K tokens)","input":4,"output":15,"cachedRead":0.2,"cachedWrite":5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":19,"costMultiplier":42.222,"rateMultiplier":42.222},
  {"tableName":"Zen","name":"GPT 6 Luna (≤ 272K tokens)","input":0.1,"output":0.5,"cachedRead":0.01,"cachedWrite":0.125,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0.6,"costMultiplier":1.333,"rateMultiplier":1.333},
  {"tableName":"Zen","name":"GPT 6 Luna (> 272K tokens)","input":0.2,"output":0.75,"cachedRead":0.02,"cachedWrite":0.25,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0.95,"costMultiplier":2.111,"rateMultiplier":2.111},
  {"tableName":"Zen","name":"GPT 5.6 Sol (≤ 272K tokens)","input":4,"output":20,"cachedRead":0.4,"cachedWrite":5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":24,"costMultiplier":53.333,"rateMultiplier":53.333},
  {"tableName":"Zen","name":"GPT 5.6 Sol (> 272K tokens)","input":8,"output":30,"cachedRead":0.8,"cachedWrite":10,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":38,"costMultiplier":84.444,"rateMultiplier":84.444},
  {"tableName":"Zen","name":"GPT 5.6 Terra (≤ 272K tokens)","input":2,"output":12,"cachedRead":0.2,"cachedWrite":2.5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":14,"costMultiplier":31.111,"rateMultiplier":31.111},
  {"tableName":"Zen","name":"GPT 5.6 Terra (> 272K tokens)","input":4,"output":18,"cachedRead":0.4,"cachedWrite":5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":22,"costMultiplier":48.889,"rateMultiplier":48.889},
  {"tableName":"Zen","name":"GPT 5.6 Luna (≤ 272K tokens)","input":0.2,"output":1.2,"cachedRead":0.02,"cachedWrite":0.25,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":1.4,"costMultiplier":3.111,"rateMultiplier":3.111},
  {"tableName":"Zen","name":"GPT 5.6 Luna (> 272K tokens)","input":0.4,"output":1.8,"cachedRead":0.04,"cachedWrite":0.5,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":2.2,"costMultiplier":4.889,"rateMultiplier":4.889},
  {"tableName":"Zen","name":"GPT 5.5 (≤ 272K tokens)","input":5,"output":30,"cachedRead":0.5,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":35,"costMultiplier":77.778,"rateMultiplier":77.778},
  {"tableName":"Zen","name":"GPT 5.5 (> 272K tokens)","input":10,"output":45,"cachedRead":1,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":55,"costMultiplier":122.222,"rateMultiplier":122.222},
  {"tableName":"Zen","name":"GPT 5.5 Pro","input":30,"output":180,"cachedRead":30,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":210,"costMultiplier":466.667,"rateMultiplier":466.667},
  {"tableName":"Zen","name":"GPT 5.4 (≤ 272K tokens)","input":2.5,"output":15,"cachedRead":0.25,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":17.5,"costMultiplier":38.889,"rateMultiplier":38.889},
  {"tableName":"Zen","name":"GPT 5.4 (> 272K tokens)","input":5,"output":22.5,"cachedRead":0.5,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":27.5,"costMultiplier":61.111,"rateMultiplier":61.111},
  {"tableName":"Zen","name":"GPT 5.4 Pro","input":30,"output":180,"cachedRead":30,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":210,"costMultiplier":466.667,"rateMultiplier":466.667},
  {"tableName":"Zen","name":"GPT 5.4 Mini","input":0.75,"output":4.5,"cachedRead":0.075,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":5.25,"costMultiplier":11.667,"rateMultiplier":11.667},
  {"tableName":"Zen","name":"GPT 5.4 Nano","input":0.2,"output":1.25,"cachedRead":0.02,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":1.45,"costMultiplier":3.222,"rateMultiplier":3.222},
  {"tableName":"Zen","name":"GPT 5.3 Codex Spark","input":1.75,"output":14,"cachedRead":0.175,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":15.75,"costMultiplier":35,"rateMultiplier":35},
  {"tableName":"Zen","name":"GPT 5.3 Codex","input":1.75,"output":14,"cachedRead":0.175,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":15.75,"costMultiplier":35,"rateMultiplier":35},
  {"tableName":"Zen","name":"GPT 5.2","input":1.75,"output":14,"cachedRead":0.175,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":15.75,"costMultiplier":35,"rateMultiplier":35},
  {"tableName":"Zen","name":"GPT 5.2 Codex","input":1.75,"output":14,"cachedRead":0.175,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":15.75,"costMultiplier":35,"rateMultiplier":35},
  {"tableName":"Zen","name":"GPT 5.1","input":1.07,"output":8.5,"cachedRead":0.107,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":9.57,"costMultiplier":21.267,"rateMultiplier":21.267},
  {"tableName":"Zen","name":"GPT 5.1 Codex","input":1.07,"output":8.5,"cachedRead":0.107,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":9.57,"costMultiplier":21.267,"rateMultiplier":21.267},
  {"tableName":"Zen","name":"GPT 5.1 Codex Max","input":1.25,"output":10,"cachedRead":0.125,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":11.25,"costMultiplier":25,"rateMultiplier":25},
  {"tableName":"Zen","name":"GPT 5.1 Codex Mini","input":0.25,"output":2,"cachedRead":0.025,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":2.25,"costMultiplier":5,"rateMultiplier":5},
  {"tableName":"Zen","name":"GPT 5","input":1.07,"output":8.5,"cachedRead":0.107,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":9.57,"costMultiplier":21.267,"rateMultiplier":21.267},
  {"tableName":"Zen","name":"GPT 5 Codex","input":1.07,"output":8.5,"cachedRead":0.107,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":9.57,"costMultiplier":21.267,"rateMultiplier":21.267},
  {"tableName":"Zen","name":"GPT 5 Nano","input":0.05,"output":0.4,"cachedRead":0.005,"cachedWrite":null,"monthlyLimitUsd":null,"valueMultiple":null,"planCostRatio":null,"blendedPerMTok":0.45,"costMultiplier":1,"rateMultiplier":1},
];

/** Go 计划价（USD/月），Go 侧 valueMultiple 的分母。Zen 按量付费没有计划价。 */
export const GO_PLAN_PRICE_USD = 10;

/** Go 计划：目录 id（含 ID 映射表命中与显式别名）规范化 key → 倍率数据。只收录
 *  匹配上目录 id 的定价 key；页面上没有目录归属的行（多数 Claude/GPT/Grok/Gemini、
 *  免费行等）不在这里 —— 按名字查不到就返回 null，不猜。 */
const RATE_INDEX_GO = {
  beamfree: {"blendedPerMTok":0,"monthlyLimitUsd":null,"tokenPrices":{"input":"free","output":"free","cachedRead":"free","cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":0,"rateMultiplier":0},
  claudehaiku55: {"blendedPerMTok":0.6,"monthlyLimitUsd":15,"tokenPrices":{"input":0.1,"output":0.5,"cachedRead":0.01,"cachedWrite":0.125},"valueMultiple":1.5,"planCostRatio":0.667,"costMultiplier":2,"rateMultiplier":0.667},
  deepseekv41flash: {"blendedPerMTok":0.75,"monthlyLimitUsd":80,"tokenPrices":{"input":0.15,"output":0.6,"cachedRead":0.003,"cachedWrite":null},"valueMultiple":8,"planCostRatio":0.125,"costMultiplier":2.5,"rateMultiplier":0.125},
  deepseekv4pro: {"blendedPerMTok":2.64,"monthlyLimitUsd":15,"tokenPrices":{"input":0.66,"output":1.98,"cachedRead":0.022,"cachedWrite":null},"valueMultiple":1.5,"planCostRatio":0.667,"costMultiplier":8.8,"rateMultiplier":0.667},
  gemini4argon: {"blendedPerMTok":12,"monthlyLimitUsd":30,"tokenPrices":{"input":2,"output":10,"cachedRead":0.1,"cachedWrite":null},"valueMultiple":3,"planCostRatio":0.333,"costMultiplier":40,"rateMultiplier":0.333},
  glm52: {"blendedPerMTok":5.8,"monthlyLimitUsd":60,"tokenPrices":{"input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null},"valueMultiple":6,"planCostRatio":0.167,"costMultiplier":19.333,"rateMultiplier":0.167},
  glm53: {"blendedPerMTok":5.8,"monthlyLimitUsd":15,"tokenPrices":{"input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null},"valueMultiple":1.5,"planCostRatio":0.667,"costMultiplier":19.333,"rateMultiplier":0.667},
  glm53flash: {"blendedPerMTok":0.65,"monthlyLimitUsd":60,"tokenPrices":{"input":0.15,"output":0.5,"cachedRead":0.03,"cachedWrite":null},"valueMultiple":6,"planCostRatio":0.167,"costMultiplier":2.167,"rateMultiplier":0.167},
  gpt56luna: {"blendedPerMTok":1.4,"monthlyLimitUsd":15,"tokenPrices":{"input":0.2,"output":1.2,"cachedRead":0.02,"cachedWrite":0.25},"valueMultiple":1.5,"planCostRatio":0.667,"costMultiplier":4.667,"rateMultiplier":0.667},
  gpt6luna: {"blendedPerMTok":0.6,"monthlyLimitUsd":15,"tokenPrices":{"input":0.1,"output":0.5,"cachedRead":0.01,"cachedWrite":0.125},"valueMultiple":1.5,"planCostRatio":0.667,"costMultiplier":2,"rateMultiplier":0.667},
  grok47: {"blendedPerMTok":8,"monthlyLimitUsd":15,"tokenPrices":{"input":2,"output":6,"cachedRead":0.5,"cachedWrite":null},"valueMultiple":1.5,"planCostRatio":0.667,"costMultiplier":26.667,"rateMultiplier":0.667},
  hy3: {"blendedPerMTok":0.72,"monthlyLimitUsd":60,"tokenPrices":{"input":0.14,"output":0.58,"cachedRead":0.035,"cachedWrite":null},"valueMultiple":6,"planCostRatio":0.167,"costMultiplier":2.4,"rateMultiplier":0.167},
  hy4preview: {"blendedPerMTok":3.335,"monthlyLimitUsd":30,"tokenPrices":{"input":0.834,"output":2.501,"cachedRead":0.042,"cachedWrite":null},"valueMultiple":3,"planCostRatio":0.333,"costMultiplier":11.117,"rateMultiplier":0.333},
  icemancontributorfree: {"blendedPerMTok":0,"monthlyLimitUsd":null,"tokenPrices":{"input":"free","output":"free","cachedRead":"free","cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":0,"rateMultiplier":0},
  kimik27code: {"blendedPerMTok":4.95,"monthlyLimitUsd":60,"tokenPrices":{"input":0.95,"output":4,"cachedRead":0.19,"cachedWrite":null},"valueMultiple":6,"planCostRatio":0.167,"costMultiplier":16.5,"rateMultiplier":0.167},
  kimik3: {"blendedPerMTok":18,"monthlyLimitUsd":15,"tokenPrices":{"input":3,"output":15,"cachedRead":0.3,"cachedWrite":3},"valueMultiple":1.5,"planCostRatio":0.667,"costMultiplier":60,"rateMultiplier":0.667},
  kimik31pro: {"blendedPerMTok":12,"monthlyLimitUsd":15,"tokenPrices":{"input":2,"output":10,"cachedRead":0.2,"cachedWrite":2},"valueMultiple":1.5,"planCostRatio":0.667,"costMultiplier":40,"rateMultiplier":0.667},
  longcat20: {"blendedPerMTok":1.5,"monthlyLimitUsd":60,"tokenPrices":{"input":0.3,"output":1.2,"cachedRead":0.006,"cachedWrite":null},"valueMultiple":6,"planCostRatio":0.167,"costMultiplier":5,"rateMultiplier":0.167},
  mimov25: {"blendedPerMTok":0.42,"monthlyLimitUsd":60,"tokenPrices":{"input":0.14,"output":0.28,"cachedRead":0.0028,"cachedWrite":null},"valueMultiple":6,"planCostRatio":0.167,"costMultiplier":1.4,"rateMultiplier":0.167},
  mimov25pro: {"blendedPerMTok":1.305,"monthlyLimitUsd":15,"tokenPrices":{"input":0.435,"output":0.87,"cachedRead":0.003625,"cachedWrite":null},"valueMultiple":1.5,"planCostRatio":0.667,"costMultiplier":4.35,"rateMultiplier":0.667},
  mimov26flash: {"blendedPerMTok":0.42,"monthlyLimitUsd":60,"tokenPrices":{"input":0.14,"output":0.28,"cachedRead":0.0028,"cachedWrite":null},"valueMultiple":6,"planCostRatio":0.167,"costMultiplier":1.4,"rateMultiplier":0.167},
  mimov26pro: {"blendedPerMTok":1.305,"monthlyLimitUsd":15,"tokenPrices":{"input":0.435,"output":0.87,"cachedRead":0.003625,"cachedWrite":null},"valueMultiple":1.5,"planCostRatio":0.667,"costMultiplier":4.35,"rateMultiplier":0.667},
  minimaxm3: {"blendedPerMTok":1.5,"monthlyLimitUsd":60,"tokenPrices":{"input":0.3,"output":1.2,"cachedRead":0.06,"cachedWrite":null},"valueMultiple":6,"planCostRatio":0.167,"costMultiplier":5,"rateMultiplier":0.167},
  minimaxm31flash: {"blendedPerMTok":0.75,"monthlyLimitUsd":20,"tokenPrices":{"input":0.15,"output":0.6,"cachedRead":0.015,"cachedWrite":null},"valueMultiple":2,"planCostRatio":0.5,"costMultiplier":2.5,"rateMultiplier":0.5},
  musespark12contributor: {"blendedPerMTok":0.3,"monthlyLimitUsd":60,"tokenPrices":{"input":0.1,"output":0.2,"cachedRead":0.002,"cachedWrite":null},"valueMultiple":6,"planCostRatio":0.167,"costMultiplier":1,"rateMultiplier":0.167},
  musespark13contributor: {"blendedPerMTok":0.3,"monthlyLimitUsd":60,"tokenPrices":{"input":0.1,"output":0.2,"cachedRead":0.002,"cachedWrite":null},"valueMultiple":6,"planCostRatio":0.167,"costMultiplier":1,"rateMultiplier":0.167},
  qwen37plus: {"blendedPerMTok":2,"monthlyLimitUsd":60,"tokenPrices":{"input":0.4,"output":1.6,"cachedRead":0.04,"cachedWrite":0.5},"valueMultiple":6,"planCostRatio":0.167,"costMultiplier":6.667,"rateMultiplier":0.167},
  qwen38flash: {"blendedPerMTok":0.62,"monthlyLimitUsd":30,"tokenPrices":{"input":0.15,"output":0.47,"cachedRead":0.016,"cachedWrite":0.2},"valueMultiple":3,"planCostRatio":0.333,"costMultiplier":2.067,"rateMultiplier":0.333},
  qwen38max: {"blendedPerMTok":8,"monthlyLimitUsd":15,"tokenPrices":{"input":2,"output":6,"cachedRead":0.25,"cachedWrite":2.5},"valueMultiple":1.5,"planCostRatio":0.667,"costMultiplier":26.667,"rateMultiplier":0.667},
  step5preview: {"blendedPerMTok":3.7,"monthlyLimitUsd":15,"tokenPrices":{"input":1,"output":2.7,"cachedRead":0.1,"cachedWrite":null},"valueMultiple":1.5,"planCostRatio":0.667,"costMultiplier":12.333,"rateMultiplier":0.667},
};

/** Zen（按量付费）：同上口径，倍率按 Zen 自己的定价表与 reference 计算。 */
const RATE_INDEX_ZEN = {
  beamfree: {"blendedPerMTok":0,"monthlyLimitUsd":null,"tokenPrices":{"input":"free","output":"free","cachedRead":"free","cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":0,"rateMultiplier":0},
  bigpickle: {"blendedPerMTok":0,"monthlyLimitUsd":null,"tokenPrices":{"input":"free","output":"free","cachedRead":"free","cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":0,"rateMultiplier":0},
  claudefable5: {"blendedPerMTok":60,"monthlyLimitUsd":null,"tokenPrices":{"input":10,"output":50,"cachedRead":1,"cachedWrite":12.5},"valueMultiple":null,"planCostRatio":null,"costMultiplier":133.333,"rateMultiplier":133.333},
  claudefable51: {"blendedPerMTok":60,"monthlyLimitUsd":null,"tokenPrices":{"input":10,"output":50,"cachedRead":0.25,"cachedWrite":12.5},"valueMultiple":null,"planCostRatio":null,"costMultiplier":133.333,"rateMultiplier":133.333},
  claudehaiku45: {"blendedPerMTok":6,"monthlyLimitUsd":null,"tokenPrices":{"input":1,"output":5,"cachedRead":0.1,"cachedWrite":1.25},"valueMultiple":null,"planCostRatio":null,"costMultiplier":13.333,"rateMultiplier":13.333},
  claudehaiku55: {"blendedPerMTok":0.6,"monthlyLimitUsd":null,"tokenPrices":{"input":0.1,"output":0.5,"cachedRead":0.01,"cachedWrite":0.125},"valueMultiple":null,"planCostRatio":null,"costMultiplier":1.333,"rateMultiplier":1.333},
  claudeopus45: {"blendedPerMTok":30,"monthlyLimitUsd":null,"tokenPrices":{"input":5,"output":25,"cachedRead":0.5,"cachedWrite":6.25},"valueMultiple":null,"planCostRatio":null,"costMultiplier":66.667,"rateMultiplier":66.667},
  claudeopus46: {"blendedPerMTok":30,"monthlyLimitUsd":null,"tokenPrices":{"input":5,"output":25,"cachedRead":0.5,"cachedWrite":6.25},"valueMultiple":null,"planCostRatio":null,"costMultiplier":66.667,"rateMultiplier":66.667},
  claudeopus47: {"blendedPerMTok":30,"monthlyLimitUsd":null,"tokenPrices":{"input":5,"output":25,"cachedRead":0.5,"cachedWrite":6.25},"valueMultiple":null,"planCostRatio":null,"costMultiplier":66.667,"rateMultiplier":66.667},
  claudeopus48: {"blendedPerMTok":30,"monthlyLimitUsd":null,"tokenPrices":{"input":5,"output":25,"cachedRead":0.5,"cachedWrite":6.25},"valueMultiple":null,"planCostRatio":null,"costMultiplier":66.667,"rateMultiplier":66.667},
  claudeopus5: {"blendedPerMTok":30,"monthlyLimitUsd":null,"tokenPrices":{"input":5,"output":25,"cachedRead":0.5,"cachedWrite":6.25},"valueMultiple":null,"planCostRatio":null,"costMultiplier":66.667,"rateMultiplier":66.667},
  claudeopus55: {"blendedPerMTok":24,"monthlyLimitUsd":null,"tokenPrices":{"input":4,"output":20,"cachedRead":0.2,"cachedWrite":5},"valueMultiple":null,"planCostRatio":null,"costMultiplier":53.333,"rateMultiplier":53.333},
  claudesonnet45: {"blendedPerMTok":18,"monthlyLimitUsd":null,"tokenPrices":{"input":3,"output":15,"cachedRead":0.3,"cachedWrite":3.75},"valueMultiple":null,"planCostRatio":null,"costMultiplier":40,"rateMultiplier":40},
  claudesonnet46: {"blendedPerMTok":18,"monthlyLimitUsd":null,"tokenPrices":{"input":3,"output":15,"cachedRead":0.3,"cachedWrite":3.75},"valueMultiple":null,"planCostRatio":null,"costMultiplier":40,"rateMultiplier":40},
  claudesonnet5: {"blendedPerMTok":12,"monthlyLimitUsd":null,"tokenPrices":{"input":2,"output":10,"cachedRead":0.2,"cachedWrite":2.5},"valueMultiple":null,"planCostRatio":null,"costMultiplier":26.667,"rateMultiplier":26.667},
  claudesonnet55: {"blendedPerMTok":12,"monthlyLimitUsd":null,"tokenPrices":{"input":2,"output":10,"cachedRead":0.2,"cachedWrite":2.5},"valueMultiple":null,"planCostRatio":null,"costMultiplier":26.667,"rateMultiplier":26.667},
  deepseekv41flash: {"blendedPerMTok":1.5,"monthlyLimitUsd":null,"tokenPrices":{"input":0.3,"output":1.2,"cachedRead":0.006,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":3.333,"rateMultiplier":3.333},
  deepseekv41flashfree: {"blendedPerMTok":0,"monthlyLimitUsd":null,"tokenPrices":{"input":"free","output":"free","cachedRead":"free","cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":0,"rateMultiplier":0},
  deepseekv4pro: {"blendedPerMTok":5.22,"monthlyLimitUsd":null,"tokenPrices":{"input":1.74,"output":3.48,"cachedRead":0.145,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":11.6,"rateMultiplier":11.6},
  flint40bfree: {"blendedPerMTok":0,"monthlyLimitUsd":null,"tokenPrices":{"input":"free","output":"free","cachedRead":"free","cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":0,"rateMultiplier":0},
  gemini31pro: {"blendedPerMTok":14,"monthlyLimitUsd":null,"tokenPrices":{"input":2,"output":12,"cachedRead":0.2,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":31.111,"rateMultiplier":31.111},
  gemini35flash: {"blendedPerMTok":10.5,"monthlyLimitUsd":null,"tokenPrices":{"input":1.5,"output":9,"cachedRead":0.15,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":23.333,"rateMultiplier":23.333},
  gemini35flashlite: {"blendedPerMTok":2.8,"monthlyLimitUsd":null,"tokenPrices":{"input":0.3,"output":2.5,"cachedRead":0.03,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":6.222,"rateMultiplier":6.222},
  gemini36flash: {"blendedPerMTok":9,"monthlyLimitUsd":null,"tokenPrices":{"input":1.5,"output":7.5,"cachedRead":0.15,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":20,"rateMultiplier":20},
  gemini37flash: {"blendedPerMTok":9,"monthlyLimitUsd":null,"tokenPrices":{"input":1.5,"output":7.5,"cachedRead":0.15,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":20,"rateMultiplier":20},
  gemini38flash: {"blendedPerMTok":9,"monthlyLimitUsd":null,"tokenPrices":{"input":1.5,"output":7.5,"cachedRead":0.15,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":20,"rateMultiplier":20},
  gemini3flash: {"blendedPerMTok":3.5,"monthlyLimitUsd":null,"tokenPrices":{"input":0.5,"output":3,"cachedRead":0.05,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":7.778,"rateMultiplier":7.778},
  gemini4argon: {"blendedPerMTok":12,"monthlyLimitUsd":null,"tokenPrices":{"input":2,"output":10,"cachedRead":0.1,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":26.667,"rateMultiplier":26.667},
  glm5: {"blendedPerMTok":4.2,"monthlyLimitUsd":null,"tokenPrices":{"input":1,"output":3.2,"cachedRead":0.2,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":9.333,"rateMultiplier":9.333},
  glm51: {"blendedPerMTok":5.8,"monthlyLimitUsd":null,"tokenPrices":{"input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":12.889,"rateMultiplier":12.889},
  glm52: {"blendedPerMTok":5.8,"monthlyLimitUsd":null,"tokenPrices":{"input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":12.889,"rateMultiplier":12.889},
  glm53: {"blendedPerMTok":5.8,"monthlyLimitUsd":null,"tokenPrices":{"input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":12.889,"rateMultiplier":12.889},
  glm53flash: {"blendedPerMTok":0.65,"monthlyLimitUsd":null,"tokenPrices":{"input":0.15,"output":0.5,"cachedRead":0.03,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":1.444,"rateMultiplier":1.444},
  glm53flashfree: {"blendedPerMTok":0,"monthlyLimitUsd":null,"tokenPrices":{"input":"free","output":"free","cachedRead":"free","cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":0,"rateMultiplier":0},
  gpt5: {"blendedPerMTok":9.57,"monthlyLimitUsd":null,"tokenPrices":{"input":1.07,"output":8.5,"cachedRead":0.107,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":21.267,"rateMultiplier":21.267},
  gpt51: {"blendedPerMTok":9.57,"monthlyLimitUsd":null,"tokenPrices":{"input":1.07,"output":8.5,"cachedRead":0.107,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":21.267,"rateMultiplier":21.267},
  gpt51codex: {"blendedPerMTok":9.57,"monthlyLimitUsd":null,"tokenPrices":{"input":1.07,"output":8.5,"cachedRead":0.107,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":21.267,"rateMultiplier":21.267},
  gpt51codexmax: {"blendedPerMTok":11.25,"monthlyLimitUsd":null,"tokenPrices":{"input":1.25,"output":10,"cachedRead":0.125,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":25,"rateMultiplier":25},
  gpt51codexmini: {"blendedPerMTok":2.25,"monthlyLimitUsd":null,"tokenPrices":{"input":0.25,"output":2,"cachedRead":0.025,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":5,"rateMultiplier":5},
  gpt52: {"blendedPerMTok":15.75,"monthlyLimitUsd":null,"tokenPrices":{"input":1.75,"output":14,"cachedRead":0.175,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":35,"rateMultiplier":35},
  gpt52codex: {"blendedPerMTok":15.75,"monthlyLimitUsd":null,"tokenPrices":{"input":1.75,"output":14,"cachedRead":0.175,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":35,"rateMultiplier":35},
  gpt53codex: {"blendedPerMTok":15.75,"monthlyLimitUsd":null,"tokenPrices":{"input":1.75,"output":14,"cachedRead":0.175,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":35,"rateMultiplier":35},
  gpt53codexspark: {"blendedPerMTok":15.75,"monthlyLimitUsd":null,"tokenPrices":{"input":1.75,"output":14,"cachedRead":0.175,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":35,"rateMultiplier":35},
  gpt54: {"blendedPerMTok":17.5,"monthlyLimitUsd":null,"tokenPrices":{"input":2.5,"output":15,"cachedRead":0.25,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":38.889,"rateMultiplier":38.889},
  gpt54mini: {"blendedPerMTok":5.25,"monthlyLimitUsd":null,"tokenPrices":{"input":0.75,"output":4.5,"cachedRead":0.075,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":11.667,"rateMultiplier":11.667},
  gpt54nano: {"blendedPerMTok":1.45,"monthlyLimitUsd":null,"tokenPrices":{"input":0.2,"output":1.25,"cachedRead":0.02,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":3.222,"rateMultiplier":3.222},
  gpt54pro: {"blendedPerMTok":210,"monthlyLimitUsd":null,"tokenPrices":{"input":30,"output":180,"cachedRead":30,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":466.667,"rateMultiplier":466.667},
  gpt55: {"blendedPerMTok":35,"monthlyLimitUsd":null,"tokenPrices":{"input":5,"output":30,"cachedRead":0.5,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":77.778,"rateMultiplier":77.778},
  gpt55pro: {"blendedPerMTok":210,"monthlyLimitUsd":null,"tokenPrices":{"input":30,"output":180,"cachedRead":30,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":466.667,"rateMultiplier":466.667},
  gpt56luna: {"blendedPerMTok":1.4,"monthlyLimitUsd":null,"tokenPrices":{"input":0.2,"output":1.2,"cachedRead":0.02,"cachedWrite":0.25},"valueMultiple":null,"planCostRatio":null,"costMultiplier":3.111,"rateMultiplier":3.111},
  gpt56sol: {"blendedPerMTok":24,"monthlyLimitUsd":null,"tokenPrices":{"input":4,"output":20,"cachedRead":0.4,"cachedWrite":5},"valueMultiple":null,"planCostRatio":null,"costMultiplier":53.333,"rateMultiplier":53.333},
  gpt56terra: {"blendedPerMTok":14,"monthlyLimitUsd":null,"tokenPrices":{"input":2,"output":12,"cachedRead":0.2,"cachedWrite":2.5},"valueMultiple":null,"planCostRatio":null,"costMultiplier":31.111,"rateMultiplier":31.111},
  gpt5codex: {"blendedPerMTok":9.57,"monthlyLimitUsd":null,"tokenPrices":{"input":1.07,"output":8.5,"cachedRead":0.107,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":21.267,"rateMultiplier":21.267},
  gpt5nano: {"blendedPerMTok":0.45,"monthlyLimitUsd":null,"tokenPrices":{"input":0.05,"output":0.4,"cachedRead":0.005,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":1,"rateMultiplier":1},
  gpt61sol: {"blendedPerMTok":12,"monthlyLimitUsd":null,"tokenPrices":{"input":2,"output":10,"cachedRead":0.1,"cachedWrite":2.5},"valueMultiple":null,"planCostRatio":null,"costMultiplier":26.667,"rateMultiplier":26.667},
  gpt6astra: {"blendedPerMTok":60,"monthlyLimitUsd":null,"tokenPrices":{"input":10,"output":50,"cachedRead":1,"cachedWrite":12.5},"valueMultiple":null,"planCostRatio":null,"costMultiplier":133.333,"rateMultiplier":133.333},
  gpt6luna: {"blendedPerMTok":0.6,"monthlyLimitUsd":null,"tokenPrices":{"input":0.1,"output":0.5,"cachedRead":0.01,"cachedWrite":0.125},"valueMultiple":null,"planCostRatio":null,"costMultiplier":1.333,"rateMultiplier":1.333},
  gpt6sol: {"blendedPerMTok":12,"monthlyLimitUsd":null,"tokenPrices":{"input":2,"output":10,"cachedRead":0.2,"cachedWrite":2.5},"valueMultiple":null,"planCostRatio":null,"costMultiplier":26.667,"rateMultiplier":26.667},
  grok45: {"blendedPerMTok":8,"monthlyLimitUsd":null,"tokenPrices":{"input":2,"output":6,"cachedRead":0.3,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":17.778,"rateMultiplier":17.778},
  grok46: {"blendedPerMTok":8,"monthlyLimitUsd":null,"tokenPrices":{"input":2,"output":6,"cachedRead":0.5,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":17.778,"rateMultiplier":17.778},
  grok47: {"blendedPerMTok":8,"monthlyLimitUsd":null,"tokenPrices":{"input":2,"output":6,"cachedRead":0.5,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":17.778,"rateMultiplier":17.778},
  grokbuild01: {"blendedPerMTok":3,"monthlyLimitUsd":null,"tokenPrices":{"input":1,"output":2,"cachedRead":0.2,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":6.667,"rateMultiplier":6.667},
  jev113: {"blendedPerMTok":0,"monthlyLimitUsd":null,"tokenPrices":{"input":0.042,"output":"free","cachedRead":null,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":0,"rateMultiplier":0},
  jev113free: {"blendedPerMTok":0,"monthlyLimitUsd":null,"tokenPrices":{"input":"free","output":"free","cachedRead":null,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":0,"rateMultiplier":0},
  kimik25: {"blendedPerMTok":3.6,"monthlyLimitUsd":null,"tokenPrices":{"input":0.6,"output":3,"cachedRead":0.1,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":8,"rateMultiplier":8},
  kimik26: {"blendedPerMTok":4.95,"monthlyLimitUsd":null,"tokenPrices":{"input":0.95,"output":4,"cachedRead":0.16,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":11,"rateMultiplier":11},
  kimik27code: {"blendedPerMTok":4.95,"monthlyLimitUsd":null,"tokenPrices":{"input":0.95,"output":4,"cachedRead":0.19,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":11,"rateMultiplier":11},
  kimik3: {"blendedPerMTok":18,"monthlyLimitUsd":null,"tokenPrices":{"input":3,"output":15,"cachedRead":0.3,"cachedWrite":3},"valueMultiple":null,"planCostRatio":null,"costMultiplier":40,"rateMultiplier":40},
  mimov26flashfree: {"blendedPerMTok":0,"monthlyLimitUsd":null,"tokenPrices":{"input":"free","output":"free","cachedRead":"free","cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":0,"rateMultiplier":0},
  minimaxm25: {"blendedPerMTok":1.5,"monthlyLimitUsd":null,"tokenPrices":{"input":0.3,"output":1.2,"cachedRead":0.06,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":3.333,"rateMultiplier":3.333},
  minimaxm27: {"blendedPerMTok":1.5,"monthlyLimitUsd":null,"tokenPrices":{"input":0.3,"output":1.2,"cachedRead":0.06,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":3.333,"rateMultiplier":3.333},
  minimaxm3: {"blendedPerMTok":1.5,"monthlyLimitUsd":null,"tokenPrices":{"input":0.3,"output":1.2,"cachedRead":0.06,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":3.333,"rateMultiplier":3.333},
  mistrallarge4: {"blendedPerMTok":2.77,"monthlyLimitUsd":null,"tokenPrices":{"input":0.68,"output":2.09,"cachedRead":0.07,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":6.156,"rateMultiplier":6.156},
  musespark12: {"blendedPerMTok":5.5,"monthlyLimitUsd":null,"tokenPrices":{"input":1.25,"output":4.25,"cachedRead":0.15,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":12.222,"rateMultiplier":12.222},
  musespark13: {"blendedPerMTok":5.5,"monthlyLimitUsd":null,"tokenPrices":{"input":1.25,"output":4.25,"cachedRead":0.15,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":12.222,"rateMultiplier":12.222},
  musewonder10: {"blendedPerMTok":24,"monthlyLimitUsd":null,"tokenPrices":{"input":4,"output":20,"cachedRead":0.2,"cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":53.333,"rateMultiplier":53.333},
  nemotron35lightningfree: {"blendedPerMTok":0,"monthlyLimitUsd":null,"tokenPrices":{"input":"free","output":"free","cachedRead":"free","cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":0,"rateMultiplier":0},
  nemotron35supervlfree: {"blendedPerMTok":0,"monthlyLimitUsd":null,"tokenPrices":{"input":"free","output":"free","cachedRead":"free","cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":0,"rateMultiplier":0},
  nemotron3ultrafree: {"blendedPerMTok":0,"monthlyLimitUsd":null,"tokenPrices":{"input":"free","output":"free","cachedRead":"free","cachedWrite":null},"valueMultiple":null,"planCostRatio":null,"costMultiplier":0,"rateMultiplier":0},
  qwen35plus: {"blendedPerMTok":1.4,"monthlyLimitUsd":null,"tokenPrices":{"input":0.2,"output":1.2,"cachedRead":0.02,"cachedWrite":0.25},"valueMultiple":null,"planCostRatio":null,"costMultiplier":3.111,"rateMultiplier":3.111},
  qwen36plus: {"blendedPerMTok":3.5,"monthlyLimitUsd":null,"tokenPrices":{"input":0.5,"output":3,"cachedRead":0.05,"cachedWrite":0.625},"valueMultiple":null,"planCostRatio":null,"costMultiplier":7.778,"rateMultiplier":7.778},
  qwen38flash: {"blendedPerMTok":0.62,"monthlyLimitUsd":null,"tokenPrices":{"input":0.15,"output":0.47,"cachedRead":0.016,"cachedWrite":0.2},"valueMultiple":null,"planCostRatio":null,"costMultiplier":1.378,"rateMultiplier":1.378},
  qwen38max: {"blendedPerMTok":8,"monthlyLimitUsd":null,"tokenPrices":{"input":2,"output":6,"cachedRead":0.25,"cachedWrite":2.5},"valueMultiple":null,"planCostRatio":null,"costMultiplier":17.778,"rateMultiplier":17.778},
};

const ALIASES_GO = {
  deepseekflash: "deepseekv41flash",
};

const ALIASES_ZEN = {

};

/** gateway/opencode-pricing.js 的离线兜底从这里按计划取查找表。 */
export const OPENCODE_PLAN_RATE_INDEX = { go: RATE_INDEX_GO, zen: RATE_INDEX_ZEN };
export const OPENCODE_PLAN_ALIASES = { go: ALIASES_GO, zen: ALIASES_ZEN };

/** 规范化：去括号限定词（如 "(Off-Peak)"、"（≤ 256K tokens）"）、转小写、只留 a-z0-9。 */
function normalizeModelKey(value) {
  return String(value)
    .replace(/（[^）]*）/g, " ")
    .replace(/\([^)]*\)/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function lookup(rateIndex, aliases, modelIdOrName) {
  if (typeof modelIdOrName !== "string") return null;
  const key = normalizeModelKey(modelIdOrName);
  if (!key) return null;
  const rate = rateIndex[key] ?? rateIndex[aliases[key]];
  return rate ? { ...rate } : null;
}

/**
 * 按目录 id 或人类显示名查 OpenCode **Go** 计划的倍率。
 * @returns {{ rateMultiplier: number, monthlyLimitUsd: number|null, valueMultiple: number|null, blendedPerMTok: number } | null}
 */
export function opencodeRateFor(modelIdOrName) {
  return lookup(RATE_INDEX_GO, ALIASES_GO, modelIdOrName);
}

/**
 * 按目录 id 或人类显示名查 OpenCode **Zen**（按量付费）的倍率。
 * @returns {{ rateMultiplier: number, monthlyLimitUsd: number|null, valueMultiple: number|null, blendedPerMTok: number } | null}
 */
export function opencodeZenRateFor(modelIdOrName) {
  return lookup(RATE_INDEX_ZEN, ALIASES_ZEN, modelIdOrName);
}
