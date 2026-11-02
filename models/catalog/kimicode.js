/**
 * kimicode —— 模型表（KimiCode / Kimi For Coding 订阅）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// 2026-10-30 线上 GET /coding/v1/models 实测兜底；刷新后保留同名字段与协议。
export const kimicodeModels = [
  { id: "kimi-for-coding", name: "K2.8 Preview", format: "anthropic" },
  { id: "kimi-for-coding-highspeed", name: "K2.7 Code Highspeed", format: "anthropic" },
  { id: "k3", name: "K3", format: "anthropic" },
  { id: "k3-256k", name: "K3-256k", format: "anthropic" },
  { id: "k3.1-pro", name: "K3.1 Pro", format: "anthropic" },
  { id: "k3.1-pro-highspeed", name: "K3.1 Pro Highspeed 2x Usage Cost", format: "anthropic" },
];
