/**
 * stepcode —— 阶跃星辰 StepCode 桌面端静态模型表（国内版与国际版共用）。
 *
 * 出处（逐条标注，取证报告 §4.2 / §4.4；官方文档 WEB-REF §2.2 的 step-5）：
 *   · step-5            官方文档（WEB-REF §2.2）、桌面端 PROMOTED_DEFAULT_MODEL
 *   · step-5-preview    桌面端预设；国际版 contextWindow 为 1024e3（§4.2）
 *   · step-3.7-flash    桌面端预设（thinking: off:null low/medium/high）
 *   · step-3.5-flash    桌面端预设（medium 为 null → 只有 low/high）
 *   · step-3.5-flash-2603 桌面端预设（medium 为 null → 只有 low/high）
 *   · step-router-v1    桌面端预设（路由模型，无 reasoning 档位）
 *
 * 字段名对齐 models/catalog/mimo-plan.js 等现有表（id / name / contextWindow /
 * maxOutputTokens）。reasoningEfforts 是上游 reasoning_effort_support_list 的
 * 静态快照（§4.4 的 STEP_EFFORT_LEVELS 子集），批 B 接动态刷新后整表替换。
 *
 * 成本/倍率上游未公布 → 不填倍率字段（面板显示「未公布」是正确的，不许编造）。
 */
export const stepcodeModels = [
  { id: "step-5", name: "Step 5", contextWindow: 1_024_000, maxOutputTokens: 64_000, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "step-5-preview", name: "Step 5 Preview", contextWindow: 1_000_000, maxOutputTokens: 65_536, reasoningEfforts: ["low", "medium", "high"] },
  { id: "step-3.7-flash", name: "Step 3.7 Flash", contextWindow: 256_000, maxOutputTokens: 256_000, reasoningEfforts: ["low", "medium", "high"] },
  { id: "step-3.5-flash", name: "Step 3.5 Flash", contextWindow: 256_000, maxOutputTokens: 256_000, reasoningEfforts: ["low", "high"] },
  { id: "step-3.5-flash-2603", name: "Step 3.5 Flash 2603", contextWindow: 256_000, maxOutputTokens: 256_000, reasoningEfforts: ["low", "high"] },
  { id: "step-router-v1", name: "Step Router v1", contextWindow: 256_000, maxOutputTokens: 256_000 },
];
