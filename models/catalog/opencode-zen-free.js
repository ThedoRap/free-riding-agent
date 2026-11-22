/**
 * opencode-zen-free —— 模型表（OpenCode Zen 匿名免费车道）。
 *
 * ── 与 catalog/opencode-zen.js 的关系
 *   同一个模型宇宙，但那条表是**付费端点**（/zen/v1，需 Key），这条是**匿名车道**
 *   （/inference/*，无需 Key）。免费车道只服务带 `-free` 后缀的子集。
 *   两个目录刻意分开：混在一起会让用户在付费渠道里看到免费 id（打过去 401），
 *   或者反过来（免费车道收到付费 id → FreeUsageLimitError 之外的 401）。
 *
 * ── 这是种子表
 *   权威清单由 `fetchOpenCodeZenFreeModels()` 在刷新时整表替换。快照日期 2026-11-22。
 *
 * ── 额度语义（面板要显示）
 *   免费额度**按出口 IP 的窗口制**：一个出口烧完会返回 FreeUsageLimitError，
 *   换中继/代理或等窗口刷新即可恢复。这不是账号失效，不要按失效处理。
 */
export const opencodeZenFreeModels = [
  { id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash (免费)" },
  { id: "mimo-v2.6-flash-free", name: "MiMo V2.6 Flash (免费)" },
  { id: "longcat-2.5-free", name: "LongCat 2.5 (免费)" },
  { id: "iceman-free", name: "Iceman (免费)" },
  { id: "beam-free", name: "Beam (免费)" },
  { id: "flint-40b-free", name: "Flint 40B (免费)" },
  { id: "nemotron-3.5-super-vl-free", name: "Nemotron 3.5 Super VL (免费)" },
  { id: "nemotron-3.5-lightning-free", name: "Nemotron 3.5 Lightning (免费)" },
  { id: "jev-1.13-free", name: "Jev 1.13 (免费)" },
  { id: "hy4-flash-free", name: "HY4 Flash (免费)" },
  { id: "tidepool-alpha-free", name: "Tidepool Alpha (免费)" },
];
