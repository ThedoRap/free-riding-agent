/**
 * codebuddy-cn —— 模型表（从 models/catalog.js 拆出，逐字未改）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
export const codebuddyCnModels = [
    { id: "hy4-preview", name: "Hy4-Preview", rateMultiplier: 0.29, nightFree: { from: 23, to: 8 } },
    { id: "hy3", name: "Hy3", rateMultiplier: 0 },
    { id: "space-bunny", name: "Space-Bunny", rateMultiplier: 0.08 },
    { id: "glm-5v-turbo", name: "GLM-5v-Turbo", rateMultiplier: 0.71 },
    { id: "glm-5.3", name: "GLM-5.3", rateMultiplier: 0.79 },
    { id: "glm-5.3-flash", name: "GLM-5.3-Flash", rateMultiplier: 0.06 },
    { id: "glm-5.3-flashx", name: "GLM-5.3-FlashX", rateMultiplier: 0.14 },
    { id: "glm-5.2", name: "GLM-5.2", rateMultiplier: 0.79 },
    { id: "glm-5.1", name: "GLM-5.1", rateMultiplier: 0.79 },
    { id: "minimax-m3", name: "MiniMax-M3", rateMultiplier: 0.25 },
    { id: "kimi-k3", name: "Kimi-K3", rateMultiplier: 1.62 },
    { id: "kimi-k2.7", name: "Kimi-K2.7-Code", rateMultiplier: 0.57 },
    { id: "kimi-k2.8-preview", name: "Kimi-K2.8-Preview", rateMultiplier: 0.77, subPriority: true },
    { id: "kimi-k2.6", name: "Kimi-K2.6", rateMultiplier: 0.52 },
    { id: "step-5-preview", name: "Step-5-Preview", rateMultiplier: 0.43, subPriority: true },
    { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash", rateMultiplier: 0.11 },
    { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", rateMultiplier: 0.51 },
  
];
