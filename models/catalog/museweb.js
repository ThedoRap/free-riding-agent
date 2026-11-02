/**
 * museweb —— muse.ai 网页端模型表。
 *
 * 当前网页端只暴露 Muse Spark。不要混入 Muse 官方 API 渠道的 wonder / 版本化模型 id；
 * 网页端对话由 VM 自动选择模型，这里的 id 只用于网关路由与对外展示。
 */
export const musewebModels = [
  { id: "muse-spark", name: "Muse Spark" },
];
