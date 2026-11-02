/**
 * dumate —— 模型表（从 models/catalog.js 拆出）。
 * 修改此文件只影响该渠道模型；新增渠道在 models/catalog/index.js 注册。
 */
// 百度搭子（DuMate）：**上游没有模型列表接口**。
//
// 2026-10-27 线上实测（见 gateway/dumate.js dumateModels 的注释）：网关只注册了
// `/apis/v1/chat/completions`，所有 `/apis/*/models`、`/api/dumate/*/model/list`
// 一律 404 `api not registered`；传不存在的 model 也只报 invalid_model、不列候选。
//
// 这三个 id 是逐个实调 200 验证过的（model-text / glm-5 / model-artifact-validate），
// 所以这里保留静态表。上游一旦开放列表接口，只改 gateway/dumate.js 即可。
export const dumateModels = [
  { id: "model-text", name: "DuMate 文本模型", desc: "默认对话模型" },
  { id: "glm-5", name: "GLM-5" },
  { id: "model-artifact-validate", name: "DuMate Artifact Validate", desc: "产物校验" },
];
