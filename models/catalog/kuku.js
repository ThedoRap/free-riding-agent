/**
 * kuku —— 模型表（从 models/catalog.js 拆出）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// KukuAI（百度文库）：模型 id 就是上游 model_name；未知模型名上游会静默降级，
// 适配器里显式回退 auto。
//
// ── 倍率 / 显示名 / 备注来源 ──────────────────────────────
// 2026-10-27 实拉 `GET /wenchain/genflowpro/model/list` 拿到每项的
// `cost_ratio`（"0.16x" / "3.60x" / ""）、`display_name`、`description`、
// `vip_type`。这张静态表是**首次刷新前的兜底**，口径与上游一致；
// 点一次「刷新模型」会被 gateway/kuku.js parseModelList 的结果整体替换。
// auto 的 cost_ratio 上游给空串 → 保持 undefined，前端显示「倍率未公布」。
export const kukuModels = [
  { id: "auto", name: "Auto" },
  { id: "gateway-deepseek-v4.1-flash-volcengine", name: "DeepSeek-V4.1-Flash", rateMultiplier: 0.16 },
  { id: "gateway-deepseek-v4-pro-tencent", name: "DeepSeek-V4-Pro", rateMultiplier: 0.41, desc: "日常任务首选" },
  { id: "gateway-deepseek-v4-flash-tencent", name: "DeepSeek-V4-Flash", rateMultiplier: 0.15, desc: "夜间折扣" },
  { id: "gateway-glm-5.3-flash", name: "GLM-5.3-Flash", rateMultiplier: 0.07 },
  { id: "glm-5.3", name: "GLM-5.3", rateMultiplier: 0.77, desc: "会员优先", vipOnly: true },
  { id: "gateway-glm-5.2", name: "GLM-5.2", rateMultiplier: 0.67, desc: "复杂任务优秀" },
  { id: "gateway-glm-5.1-kuaishou", name: "GLM-5.1", rateMultiplier: 0.56 },
  { id: "ernie-5.1", name: "文心 5.1", rateMultiplier: 0.53, desc: "中文旗舰" },
  { id: "ms-kimi-k3", name: "Kimi-K3", rateMultiplier: 3.6, desc: "会员优先", vipOnly: true },
  { id: "gateway-kimi-k2.7-code-tencent", name: "Kimi-K2.7-Code", rateMultiplier: 0.58 },
  { id: "gateway-kimi-k2.6", name: "Kimi-K2.6", rateMultiplier: 0.56 },
  { id: "ali-minimax/minimax-m3", name: "MiniMax-M3", rateMultiplier: 0.35 },
];
