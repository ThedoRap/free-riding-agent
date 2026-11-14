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
// ── 2026-11-06 实测补充（本表的扩充依据）
//   云端网关（dumate-svc /gateway/apis/v1，网页凭证）接受这批**内部路由名**并全部 200：
//     kimi-k31 / glm-53 / glm-53-flash / deepseek-v4-pro / deepseek-v41-flash / qwen38-flash
//   注意这是「压缩拼写」：点号形式（deepseek-v4.1-flash / glm-5.3）一律 404
//   「model does not exist」。社区常见写法见文件末尾的**别名条目**（请求会被自动映射）。
//   另有自动三档 dm-auto-model/text.L0|L1|L2（模型名即档位）与视觉 model-mm。
//
//   ★ 名字来源：10router 的 dumate registry（另一份网页凭证实现的实测清单）与本渠道
//     2026-11-06 的 7 名实测结果一致；上游**没有**列表接口可查，所以这里只能是静态表。
//   ★ 窗口/输出上限标注为「社区实测」：上游不返回元数据，各模型上限并不相同
//     （实测 393216~2000000 不等），超限时 400 错误体会给出该模型的真实范围。
//     填 1M/128K 是保守口径，宁可让用户少填也别让他一开始就撞 400。
//
// ★★ 自动三档的 id 内含斜杠（dm-auto-model/text.L0）：
//    我们的 resolveModel 只按**第一个**斜杠切 provider 前缀，所以裸写
//    `dm-auto-model/text.L0` 会被当成「provider=dm-auto-model」而解析失败（404）。
//    正确写法必须带渠道前缀：`dumate/dm-auto-model/text.L0`（或放进手动分组）。
export const dumateModels = [
  // ── 原有 3 个（2026-10-27 逐个实调 200，保留不动）────────────────
  {
    id: "model-text",
    name: "DuMate 文本模型",
    desc: "默认对话模型；真实后端 deepseek-v4.1-flash-low-latency（2026-11 响应头 X-Dumate-Gw-Realmodel 实测）",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
  },
  {
    id: "glm-5",
    name: "GLM-5",
    desc: "真实后端 glm-5.2（2026-11 响应头实测）",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
  },
  { id: "model-artifact-validate", name: "DuMate Artifact Validate", desc: "产物校验" },

  // ── 云端内部路由名（2026-11-06 实测全部 200）────────────────────
  // 点号写法（deepseek-v4.1-flash / glm-5.3）上游 404，所以 id 必须是压缩拼写。
  {
    id: "deepseek-v41-flash",
    name: "DeepSeek V4.1 Flash",
    desc: "低延迟档；注意上游 id 是压缩拼写 v41（不是 v4.1）",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
  },
  {
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    desc: "Pro 档（社区把 deepseek-v4.1 也指向它；本渠道已做别名映射）",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
  },
  {
    id: "kimi-k31",
    name: "Kimi K3.1 Pro",
    desc: "上游 id 是压缩拼写 k31（不是 k3.1）",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
  },
  {
    id: "glm-53",
    name: "GLM-5.3",
    desc: "上游 id 是压缩拼写 glm-53（不是 glm-5.3）",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
  },
  {
    id: "glm-53-flash",
    name: "GLM-5.3 Flash",
    desc: "轻量档；上游 id 是压缩拼写 glm-53-flash",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
  },
  {
    id: "qwen38-flash",
    name: "Qwen 3.8 Flash",
    desc: "上游 id 是压缩拼写 qwen38-flash（不是 qwen-3.8-flash）",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
  },

  // ── 自动三档（dm-auto-model/text.L0|L1|L2，模型名即档位）──────────
  // ★ 调用时必须带渠道前缀 `dumate/`（id 内含斜杠，见文件头说明）。
  {
    id: "dm-auto-model/text.L0",
    name: "DuMate Auto L0",
    desc: "自动档 L0（最快）；必须写成 dumate/dm-auto-model/text.L0",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
  },
  {
    id: "dm-auto-model/text.L1",
    name: "DuMate Auto L1",
    desc: "自动档 L1（均衡，后端实测为 kimi-k3）；必须写成 dumate/dm-auto-model/text.L1",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
  },
  {
    id: "dm-auto-model/text.L2",
    name: "DuMate Auto L2",
    desc: "自动档 L2（最强，后端实测为 qwen3.8-max）；必须写成 dumate/dm-auto-model/text.L2",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
  },

  // ── 视觉 ────────────────────────────────────────────────────
  {
    id: "model-mm",
    name: "DuMate 视觉模型",
    desc: "多模态（mm 命名空间）；图片理解走这里",
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    supportsImages: true,
  },

  // ── 社区写法别名（防止按直觉填名吃 404）──────────────────────────
  // 这些 id 上游并不存在：gateway/dumate.js 的 MODEL_ALIASES 会把请求自动映射到
  // 真实路由名。放在目录里的原因：resolveModel 对裸 id 要求「目录里存在」，
  // 不在目录里的话用户连网关都到不了（直接 404 model not found）。
  //
  // ★ 只登记**不会把既有裸写法搞坏**的别名：
  //   resolveModel 对裸 id 要求「全局唯一命中」，与别的渠道同名会返回 null（404）。
  //   逐条判定（实测）：
  //     · deepseek-v4.1 / qwen-3.8-flash —— 全仓唯一，安全 ✔
  //     · glm-5.3 —— 已在 12 个渠道（autoclaw-cn/global、catpaw、codebuddy-cn/intl、
  //       cline-pass、kuku、officeace、opencode-go/zen、orcaterm、trae、doubao-work），
  //       裸写**本来**就是 null（多渠道同名），再加一份不改变裸写结果；
  //       它带来的是 `dumate/glm-5.3` 可用 ✔
  //     · kimi-k3.1-pro —— doubao-work 目录里**已有同名模型**，裸写原本唯一命中它；
  //       若在这里再登记一份就变成「多渠道同名」→ 把原本能用的裸写法搞成 404。
  //       故**故意不登记**，dumate 侧请用 kimi-k31（名称已标为「Kimi K3.1 Pro」）。
  //   （kimi-k3.1-pro 的映射仍保留在 gateway 的 MODEL_ALIASES 里：万一经手动分组
  //     把该名字送进 dumate 通道，网关层仍能纠正，不会直接 404。）
  { id: "deepseek-v4.1", name: "DeepSeek V4.1（别名）", desc: "社区写法 → 自动映射到 deepseek-v4-pro" },
  { id: "glm-5.3", name: "GLM-5.3（别名）", desc: "社区写法 → 自动映射到 glm-53；裸写与其它渠道同名，请带 dumate/ 前缀" },
  { id: "qwen-3.8-flash", name: "Qwen 3.8 Flash（别名）", desc: "社区写法 → 自动映射到 qwen38-flash" },
];
