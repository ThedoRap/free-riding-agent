/**
 * lobsterai —— 模型表（LobsterAI 有道）。
 *
 * ── 这是**种子表**，不是权威清单
 *   权威清单在 `GET /api/models/available`（Bearer + 客户端能力头），由
 *   `gateway/lobsterai.js::lobsteraiModels()` 在刷新时整表替换。
 *   这里放参考实现记录的 19 条实测快照（2026-08 拉取），作用：
 *   ① 首次登录前模型页不为空；
 *   ② 上游不可达时仍有兜底。
 *
 * ── 上下文窗口刻意不写
 *   参考实现那 19 条的 `contextWindow` 全部填 131072，而它自己的注释说明那是
 *   「对齐 deepseek-v4 系后统一填的估计值，不是逐个实测」，且实测远端多数返回
 *   1000000。既然两边都不是权威值，这里干脆不写 —— 让上游刷新带真值，
 *   种子表不制造第二个假数据源。
 */
export const lobsteraiCatalogModels = [
  { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
  { id: "MiniMax-M3", name: "MiniMax M3" },
  { id: "MiniMax-M2.7", name: "MiniMax M2.7" },
  { id: "qwen3.7-max", name: "Qwen3.7 Max" },
  { id: "qwen3.7-plus", name: "Qwen3.7 Plus" },
  { id: "qwen3.6-plus", name: "Qwen3.6 Plus" },
  { id: "qwen3.5-plus-2026-04-20", name: "Qwen3.5 Plus (2026-04-20)" },
  { id: "kimi-k2.7-code", name: "Kimi K2.7 Code" },
  { id: "kimi-k2.7-code-highspeed", name: "Kimi K2.7 Code Highspeed" },
  { id: "kimi-k2.6", name: "Kimi K2.6" },
  { id: "kimi-k2.5", name: "Kimi K2.5" },
  { id: "doubao-seed-2-1-pro-260628", name: "Doubao Seed 2.1 Pro" },
  { id: "doubao-seed-2-1-turbo-260628", name: "Doubao Seed 2.1 Turbo" },
  { id: "doubao-seed-2-0-code-preview-260215", name: "Doubao Seed 2.0 Code Preview" },
  { id: "glm-5.2", name: "GLM 5.2" },
  { id: "glm-5.1", name: "GLM 5.1" },
  { id: "glm-5v-turbo", name: "GLM 5V Turbo" },
  { id: "glm-5", name: "GLM 5" },
];
