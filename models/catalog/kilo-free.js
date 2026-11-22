/**
 * kilo-free —— 模型表（Kilo AI 公共网关的免费池）。
 *
 * ── 这张表是**种子**，不是权威清单
 *   权威清单在上游 `GET /api/v1/models` 的 `isFree: true` 子集里，由
 *   `server/services/model-refresh-service.js::fetchKiloModels()` 在刷新时整表替换
 *   （`applyDynamicProviderModels`）。这里放的是 2026-11-22 的实测快照，作用是：
 *   ① 首次安装、还没刷新过时目录不是空的；
 *   ② 上游临时不可达时仍有可用的兜底（配合记忆里的「live 优先 + 内置兜底」口径）。
 *
 * ── 维护规则
 *   刷新后如果发现这里的 id 与上游对不上，**以刷新结果为准**，不要手改这张表去
 *   「修正」——它是兜底，不是事实来源。上游下掉某模型时，这里的残留只会在
 *   「上游不可达 + 用户点开」时表现为一次 4xx，不会污染正常路径。
 */
export const kiloFreeModels = [
  { id: "kilo-auto/free", name: "Kilo Auto (免费)", ctx: 256000 },
  { id: "inclusionai/ling-3.2-flash:free", name: "Ling 3.2 Flash (免费)", ctx: 1048576 },
  { id: "baidu/ernie-5.5-flash-preview:free", name: "ERNIE 5.5 Flash Preview (免费)", ctx: 1024000 },
  { id: "liquid/lfm-3-1.7b:free", name: "LFM 3 1.7B (免费)", ctx: 262144 },
  { id: "particle-ai/particle-1:free", name: "Particle 1 (免费)", ctx: 1048576 },
  { id: "recursive/flint-v1.0:free", name: "Flint v1.0 (免费)", ctx: 262144 },
  { id: "nvidia/nemotron-3.5-super-vl:free", name: "Nemotron 3.5 Super VL (免费)", ctx: 1000000 },
  { id: "nvidia/nemotron-3.5-lightning:free", name: "Nemotron 3.5 Lightning (免费)", ctx: 1000000 },
  { id: "nvidia/nemotron-3-ultra-550b-a55b:free", name: "Nemotron 3 Ultra 550B (免费)", ctx: 1000000 },
  { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", name: "Nemotron 3 Nano Omni 30B (免费)", ctx: 256000 },
  { id: "openrouter/free", name: "OpenRouter Free (免费)" },
  { id: "reflection/beam-free", name: "Beam (免费)", ctx: 1048576 },
  { id: "stealth/glyph-cluster", name: "Glyph Cluster (免费)", ctx: 256000 },
];
