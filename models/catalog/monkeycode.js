/**
 * monkeycode —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// MonkeyCode：目录 id 是 `{provider}/{model}`（provider 为空退化成 model），
// 与参考实现 toOpenAIModelId 同形态。id 与「发什么给上游」是两回事——建任务
// 用的 model_id 是目录条目的 UUID，由 gateway/monkeycode.js 反查目录得到，
// 所以适配器首次对话前会拉一次远程目录（静态表只是无账号时的占位）。
export const monkeycodeModels = [
  { id: "openai/gpt-5.5", name: "GPT-5.5" },
  { id: "openai/gpt-5.4", name: "GPT-5.4" },
  { id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
  { id: "anthropic/claude-opus-4-8", name: "Claude Opus 4.8" },
  { id: "deepseek/deepseek-v4-flash", name: "DeepSeek V4 Flash" },
  { id: "Qwen/Qwen3.7-Max", name: "Qwen 3.7 Max" },
];
