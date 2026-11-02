/**
 * codearts —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// CodeArts（华为云）：目录来自三个源（agent / builtin / benefit）按账号实拉，
// **没有静态兜底** —— trial 账号的 agent detail 会 200 但完全没有 gpts.models，
// 硬编码兜底会广告出一批「列出来但一调就 400」的幽灵模型（参考实现 §3.4 的坑）。
// 这里只放 fixture 实证存在的 benefit 源模型作为「无账号时的占位」，登录账号后
// 由目录刷新按账号覆盖。
export const codeartsModels = [
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash (福利)" },
  { id: "deepseek-v4-flash-0731", name: "DeepSeek-V4-Flash (福利)" },
  { id: "deepseek-v4-pro-0813", name: "DeepSeek-V4-Pro (福利)" },
  { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash (福利)" },
];
