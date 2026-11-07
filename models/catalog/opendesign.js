/**
 * opendesign —— 模型表。
 *
 * 模型 id 来自 `GET https://amr-link.open-design.ai/v1/models`（2026-11-07 实测 14 个）。
 *
 * ── rateMultiplier 口径（2026-11-07，用户确认）────────────────────
 * **每个模型单独算：套餐月费 ÷ 该模型在套餐里分到的额度。**
 * 以 Go（$10/月）为例，官方 pricing 页的「每月使用额度」：
 *   DeepSeek V4.1 Flash Eco  $220 → 10/220 ≈ 0.0455
 *   DeepSeek V4.1 Flash      $120 → 10/120 ≈ 0.0833
 *   多数模型                 $60  → 10/60  ≈ 0.1667
 *   Claude Haiku 5.5 / GLM-5.3 Flash-X  $30 → 10/30 ≈ 0.3333
 *   GPT-6 Luna               $15  → 10/15  ≈ 0.6667
 * 越小越便宜，与仓库约定一致。
 *
 * 注意：model-credits 页上的 0.27× / 1× / 4× 是 Design Plan 额度**扣除倍率**
 * （同一模型扣额度的快慢），不参与本字段。
 *
 * 本表是抓取失败时的兜底；刷新模型时由 gateway/opendesign-pricing.js 实时抓定价页重算。
 */
export const opendesignModels = [
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", rateMultiplier: 0.0833 },
  { id: "deepseek-v4.1-flash-eco", name: "DeepSeek V4.1 Flash Eco", rateMultiplier: 0.0455 },
  { id: "minimax-m3.1-flash", name: "MiniMax M3.1 Flash", rateMultiplier: 0.1667 },
  { id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash", rateMultiplier: 0.1667 },
  { id: "mimo-v2.6-pro", name: "MiMo V2.6 Pro", rateMultiplier: 0.1667 },
  { id: "hy4-preview", name: "Hy4 Preview", rateMultiplier: 0.1667 },
  { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", rateMultiplier: 0.1667 },
  { id: "deepseek-v4-flash-vision-exp", name: "DeepSeek V4 Flash Vision (Exp)", rateMultiplier: 0.1667 },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", rateMultiplier: 0.1667 },
  { id: "glm-5.3-flash", name: "GLM-5.3 Flash", rateMultiplier: 0.1667 },
  { id: "kimi-k2.7-code", name: "Kimi K2.7 Code", rateMultiplier: 0.1667 },
  { id: "claude-haiku-5.5", name: "Claude Haiku 5.5", rateMultiplier: 0.3333 },
  { id: "glm-5.3-flashx", name: "GLM-5.3 Flash-X", rateMultiplier: 0.3333 },
  { id: "gpt-6-luna", name: "GPT-6 Luna", rateMultiplier: 0.6667 },
];
