/**
 * mimo-plan —— 小米 MiMo Token Plan 默认模型目录（静态兜底，刷新时由 /v1/models 同步）。
 */
export const mimoPlanModels = [
  { id: "mimo-v2.6-pro", name: "MiMo V2.6 Pro", contextWindow: 1_000_000, maxOutput: 128_000 },
  { id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash", contextWindow: 1_000_000, maxOutput: 128_000 },
  { id: "mimo-v2.6-pro-ultraspeed", name: "MiMo V2.6 Pro UltraSpeed", contextWindow: 1_000_000, maxOutput: 128_000 },
];
