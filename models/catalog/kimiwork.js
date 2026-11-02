/**
 * kimiwork —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// KimiWork（Kimi 桌面账号）：coding 网关可选项（逆向自 Kimi.exe，见
// protocol/kimi-desktop/REVERSE.md；k2p6-agent 是桌面 agent 默认模型）。
export const kimiworkModels = [
  // 2026-10-25 DescribeKimiWorkConfig 实测目录（旧 k2p6/k2p5 已从服务端下线）
  // format: anthropic —— 上游是 api.kimi.com/coding/v1/messages（Anthropic Messages），
  // 缺这个标记调度层按 openai 形出站（剥掉 cache_control 承载字段、不归一响应）。
  { id: "k3d1-agent", name: "K3.1 Pro", format: "anthropic" },
  { id: "k2d8-preview", name: "K2.8 Preview", format: "anthropic" },
];
