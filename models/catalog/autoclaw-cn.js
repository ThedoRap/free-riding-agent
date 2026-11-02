/**
 * autoclawcn —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// AutoClaw 模型路由表（2026-10-22 按上游实际客户端核对）。
// 上游按 `X-Request-Model` 的**路由前缀**选计费通道（zaicoding_ = Coding Plan、
// zai_ = 普通），body.model 必须是剥掉前缀的 id——这里列的 id 是客户端可选项，
// 前缀在 gateway/autoclaw.js 的 resolveAutoclawRoute 里补。
// 去掉了 `openclaw` / `openclaw/default`：它们不是合法路由 ID 形态（合法是 `x_yyy`，
// 即必须带下划线），上游模型选择器里也不存在这两项。
export const autoclawCnModels = [
  { id: "glm-5.3", name: "GLM-5.3" },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash" },
  { id: "zai_auto", name: "ZAI Auto" },
  { id: "zai_auto-fast", name: "ZAI Auto Fast" },
  { id: "zai_glm-5.3-flash", name: "ZAI GLM-5.3-Flash" },
  { id: "zaicoding_glm-5.3", name: "ZAI Coding GLM-5.3" },
  { id: "tdpsk_deepseek-v4-flash-202605", name: "DeepSeek-V4-Flash" },
  { id: "tdpsk_deepseek-v4-pro-202606", name: "DeepSeek-V4-Pro" },
];
