/**
 * doubao —— 豆包工作模式模型表。
 *
 * ★ 上游没有模型列表接口：model_item_key 来自客户端缓存
 *   `_DesktopActionBarBriefListRequestCacheDataV1`（modeSelectData.menuConfV2.mode_list），
 *   不是接口下发（doubao2api README 末注）。
 *   所以这里与 gateway/doubao-work.js 的 DOUBAO_WORK_MODELS 保持同一份静态表 ——
 *   豆包调整模型时两处一起改（模型刷新服务会直接调 doubaoWorkModels()，
 *   本表只给「未拉刷新时的内置目录」用）。
 */
export const doubaoWorkModels = [
  { id: "auto", name: "自动", desc: "model_item_key=9 · 256k · 免费" },
  { id: "doubao-2.1-lite", name: "豆包 2.1 Lite", desc: "model_item_key=seed-lite-7b · 256k · 限时 0.01x" },
  { id: "doubao-2.1-pro", name: "豆包 2.1 Pro", desc: "model_item_key=5 · 256k · 0.65x" },
  { id: "deepseek-v4-flash", name: "DeepSeek V4.1 Flash", desc: "默认模型 · 300k · 限时 0.01x" },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", desc: "300k · 0.46x" },
  { id: "kimi-k3", name: "Kimi K3", desc: "300k · 1.48x" },
  { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", desc: "300k · 0.95x" },
  { id: "kimi-k3.1-pro-fast", name: "Kimi K3.1 Pro 高速", desc: "300k · 1.44x" },
  { id: "glm-5.3", name: "GLM 5.3", desc: "300k · 0.80x · 上游可能返回「出了点问题，请稍后重试」" },
  { id: "glm-5.3-flash", name: "GLM 5.3 Flash", desc: "300k · 0.08x · 同上" },
];
