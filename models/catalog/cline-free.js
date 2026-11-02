/**
 * clinefree —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// OpenCode Go（opencode.ai/zen/go）：订阅制 API Key，OpenAI 兼容端点。
// 这里只收录支持 /chat/completions 的模型；仅 /responses 的 id 暂不纳入。
// TeleAgent：上游模型名固定为这四个。
export const clineFreeModels = [
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash (免费)" },
  { id: "muse-spark-1.3-contributor", name: "Muse Spark 1.3 (免费)" },
  { id: "solar-pro4", name: "Solar Pro 4 (免费)" },
  { id: "z-ai/glm-5.3-flash", name: "GLM-5.3-Flash (免费)" },
  { id: "poolside/laguna-s-2.1:free", name: "Laguna S 2.1 (免费)" },
];
