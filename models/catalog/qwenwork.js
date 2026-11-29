/**
 * qwenwork —— 千问办公静态兜底模型表（16 个 dumate2api 实测可用档位）。
 * 运行时由 /api/v2/model/list 动态刷新整表替换。
 */
export const qwenworkModels = [
  { id: "pro", name: "高级 (pro)", contextWindow: 1024000, rateMultiplier: 1 },
  { id: "flash", name: "标准 (flash)", contextWindow: 1024000, rateMultiplier: 0.1 },
  { id: "qwen3.8-max-preview", name: "Qwen 3.8 Max Preview", contextWindow: 1024000, rateMultiplier: 1.8 },
  { id: "lite", name: "经济 (lite)", contextWindow: 1024000 },
  { id: "flagship", name: "旗舰 (flagship)", contextWindow: 1024000 },
  { id: "deepseek-flash", name: "DeepSeek Flash", contextWindow: 1024000 },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", contextWindow: 1024000 },
  { id: "glm-5.3", name: "GLM-5.3", contextWindow: 1024000 },
  { id: "glm-5.3-flash", name: "GLM-5.3 Flash", contextWindow: 1024000 },
  { id: "qwen4-max", name: "Qwen 4 Max", contextWindow: 1024000 },
  { id: "qwen3.8-flash", name: "Qwen 3.8 Flash", contextWindow: 1024000 },
  { id: "glm-5.4", name: "GLM-5.4", contextWindow: 1024000 },
  { id: "ling-3.1-flash", name: "Ling 3.1 Flash", contextWindow: 1024000 },
  { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", contextWindow: 1024000 },
  { id: "minimax-m3.1-flash", name: "MiniMax M3.1 Flash", contextWindow: 1024000, rateMultiplier: 0, isFree: true, desc: "免费档位" },
  { id: "step-5-preview", name: "Step 5 Preview", contextWindow: 1024000 },
];
