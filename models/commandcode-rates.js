/**
 * 本文件由 scripts/scrape-commandcode-rates.mjs 自动生成 —— **不要手改**。
 * 数据源：https://commandcode.ai/models 定价表（解析/计算逻辑在
 * gateway/commandcode-pricing.js，与运行时实时抓取共用同一实现）。
 * 重新生成：node scripts/scrape-commandcode-rates.mjs
 * 运行时刷新优先实时抓取同一页面；本文件是**离线兜底**，不是唯一数据源。
 *
 * 倍率定义（沿用仓库既有约定：rateMultiplier: 0 = 免费，数值越大越贵）：
 *  1. blendedPerMTok = Input + Output（每 1M tokens，1:1 等权；Cache 不计入）；
 *  2. 页面把 Input/Output 标为 Free 的模型 → rateMultiplier: 0；
 *  3. reference = 全部付费模型 blendedPerMTok 的最小值；
 *  4. rateMultiplier = blendedPerMTok / reference（最便宜付费模型恰为 1）。
 * ids 是 models/catalog/commandcode.js 内置目录中命中该定价行的模型 id
 * （生成时按显示名规范化匹配），供离线按 id 查找。
 */

/** 页面定价行原样数据（合并去重后；分档价取 blended 最低档）。 */
export const COMMANDCODE_RATE_ROWS = [
  {"slug":"ling-3-1-flash-1019-free","name":"Ling 3.1 Flash 1019 Free Until 16:00 UTC on November 3","free":true,"input":0,"output":0,"cachedRead":0,"cachedWrite":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"slug":"gpt-6-1-terra","name":"GPT-6.1 Terra","free":false,"input":1,"output":5,"cachedRead":0.05,"cachedWrite":1.25,"blendedPerMTok":6,"costMultiplier":142.857,"rateMultiplier":142.857},
  {"slug":"kimi-k3-1-pro","name":"Kimi K3.1 Pro","free":false,"input":2,"output":10,"cachedRead":0.2,"cachedWrite":null,"blendedPerMTok":12,"costMultiplier":285.714,"rateMultiplier":285.714},
  {"slug":"ornith-1-5-122b","name":"Ornith 1.5 122B","free":false,"input":0.16,"output":0.64,"cachedRead":0.02,"cachedWrite":null,"blendedPerMTok":0.8,"costMultiplier":19.048,"rateMultiplier":19.048},
  {"slug":"minimax-m3-1-flash","name":"MiniMax M3.1 Flash","free":false,"input":0.15,"output":0.6,"cachedRead":0.015,"cachedWrite":null,"blendedPerMTok":0.75,"costMultiplier":17.857,"rateMultiplier":17.857},
  {"slug":"beam-free","name":"Beam 1.0 Free","free":true,"input":0,"output":0,"cachedRead":0,"cachedWrite":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"slug":"muse-spark-open","name":"Muse Spark Open","free":false,"input":1.25,"output":4.25,"cachedRead":0.15,"cachedWrite":null,"blendedPerMTok":5.5,"costMultiplier":130.952,"rateMultiplier":130.952},
  {"slug":"nemotron-3-5-super-vl","name":"Nemotron 3.5 Super VL","free":false,"input":0.2,"output":0.5,"cachedRead":0.04,"cachedWrite":null,"blendedPerMTok":0.7,"costMultiplier":16.667,"rateMultiplier":16.667},
  {"slug":"jev-1-14-0","name":"Jev 1.14.0 Decision model · headless (cmd -p) and Provider API only, not in /model","free":false,"input":0.042,"output":0,"cachedRead":0,"cachedWrite":null,"blendedPerMTok":0.042,"costMultiplier":1,"rateMultiplier":1},
  {"slug":"ling-3-1-flash","name":"Ling 3.1 Flash","free":false,"input":0.3,"output":0.9,"cachedRead":0.06,"cachedWrite":null,"blendedPerMTok":1.2,"costMultiplier":28.571,"rateMultiplier":28.571},
  {"slug":"gemini-4-argon","name":"Gemini 4 Argon","free":false,"input":2,"output":10,"cachedRead":0.1,"cachedWrite":null,"blendedPerMTok":12,"costMultiplier":285.714,"rateMultiplier":285.714},
  {"slug":"muse-wonder-1-0","name":"Muse Wonder","free":false,"input":4,"output":20,"cachedRead":0.2,"cachedWrite":null,"blendedPerMTok":24,"costMultiplier":571.429,"rateMultiplier":571.429},
  {"slug":"claude-haiku-5-5","name":"Claude Haiku 5.5","free":false,"input":0.1,"output":0.5,"cachedRead":0.01,"cachedWrite":0.125,"blendedPerMTok":0.6,"costMultiplier":14.286,"rateMultiplier":14.286},
  {"slug":"glyph-cluster-free","name":"Glyph Cluster Free","free":true,"input":0,"output":0,"cachedRead":0,"cachedWrite":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"slug":"mistral-large-4","name":"Mistral Large 4","free":false,"input":1.36,"output":4.18,"cachedRead":0.14,"cachedWrite":null,"blendedPerMTok":5.54,"costMultiplier":131.905,"rateMultiplier":131.905},
  {"slug":"gpt-6-1-sol","name":"GPT-6.1 Sol","free":false,"input":2,"output":10,"cachedRead":0.1,"cachedWrite":2.5,"blendedPerMTok":12,"costMultiplier":285.714,"rateMultiplier":285.714},
  {"slug":"claude-sonnet-5-5","name":"Claude Sonnet 5.5","free":false,"input":2,"output":10,"cachedRead":0.1,"cachedWrite":2.5,"blendedPerMTok":12,"costMultiplier":285.714,"rateMultiplier":285.714},
  {"slug":"deepseek-v4-1-flash-fast","name":"DeepSeek V4.1 Flash Fast (latest) Off-peak shown (17h/day) · peak $0.32 / $1.16 01–04 &amp; 06–10 UTC, Mon–Fri","free":false,"input":0.16,"output":0.58,"cachedRead":0.016,"cachedWrite":null,"blendedPerMTok":0.74,"costMultiplier":17.619,"rateMultiplier":17.619},
  {"slug":"gpt-6-luna","name":"GPT-6 Luna","free":false,"input":0.1,"output":0.5,"cachedRead":0.01,"cachedWrite":0.125,"blendedPerMTok":0.6,"costMultiplier":14.286,"rateMultiplier":14.286},
  {"slug":"gpt-6-sol","name":"GPT-6 Sol","free":false,"input":2,"output":10,"cachedRead":0.2,"cachedWrite":2.5,"blendedPerMTok":12,"costMultiplier":285.714,"rateMultiplier":285.714},
  {"slug":"qwen3-8-max-prime","name":"Qwen 3.8 Max Prime","free":false,"input":4,"output":12,"cachedRead":0.5,"cachedWrite":5,"blendedPerMTok":16,"costMultiplier":380.952,"rateMultiplier":380.952},
  {"slug":"claude-opus-5-5","name":"Claude Opus 5.5","free":false,"input":4,"output":20,"cachedRead":0.2,"cachedWrite":5,"blendedPerMTok":24,"costMultiplier":571.429,"rateMultiplier":571.429},
  {"slug":"jev","name":"Jev Decision model · headless (cmd -p) and Provider API only, not in /model","free":false,"input":0.042,"output":0,"cachedRead":0,"cachedWrite":null,"blendedPerMTok":0.042,"costMultiplier":1,"rateMultiplier":1},
  {"slug":"mimo-v2-6-flash","name":"MiMo V2.6 Flash","free":false,"input":0.14,"output":0.28,"cachedRead":0.0028,"cachedWrite":null,"blendedPerMTok":0.42,"costMultiplier":10,"rateMultiplier":10},
  {"slug":"mimo-v2-6-pro","name":"MiMo V2.6 Pro","free":false,"input":0.435,"output":0.87,"cachedRead":0.0036,"cachedWrite":null,"blendedPerMTok":1.305,"costMultiplier":31.071,"rateMultiplier":31.071},
  {"slug":"mimo-v2-6-pro-ultraspeed","name":"MiMo V2.6 Pro UltraSpeed","free":false,"input":4.35,"output":8.7,"cachedRead":0.036,"cachedWrite":null,"blendedPerMTok":13.05,"costMultiplier":310.714,"rateMultiplier":310.714},
  {"slug":"grok-4-7","name":"Grok 4.7","free":false,"input":2,"output":6,"cachedRead":0.5,"cachedWrite":null,"blendedPerMTok":8,"costMultiplier":190.476,"rateMultiplier":190.476},
  {"slug":"step-5-preview","name":"Step 5 Preview","free":false,"input":1,"output":2.7,"cachedRead":0.05,"cachedWrite":null,"blendedPerMTok":3.7,"costMultiplier":88.095,"rateMultiplier":88.095},
  {"slug":"glm-5-3-flashx","name":"GLM-5.3 FlashX","free":false,"input":0.37,"output":1.25,"cachedRead":0.075,"cachedWrite":null,"blendedPerMTok":1.62,"costMultiplier":38.571,"rateMultiplier":38.571},
  {"slug":"qwen3-8-omni-flash","name":"Qwen 3.8 Omni Flash","free":false,"input":0.15,"output":0.47,"cachedRead":0.016,"cachedWrite":null,"blendedPerMTok":0.62,"costMultiplier":14.762,"rateMultiplier":14.762},
  {"slug":"deepseek-v4-1-flash","name":"DeepSeek V4.1 Flash (latest) Off-peak shown (17h/day) · peak $0.30 / $1.20 01–04 &amp; 06–10 UTC, Mon–Fri","free":false,"input":0.15,"output":0.6,"cachedRead":0.003,"cachedWrite":null,"blendedPerMTok":0.75,"costMultiplier":17.857,"rateMultiplier":17.857},
  {"slug":"gpt-6-astra","name":"GPT-6 Astra","free":false,"input":10,"output":50,"cachedRead":1,"cachedWrite":12.5,"blendedPerMTok":60,"costMultiplier":1428.571,"rateMultiplier":1428.571},
  {"slug":"gemini-3-8-flash","name":"Gemini 3.8 Flash","free":false,"input":1.5,"output":7.5,"cachedRead":0.15,"cachedWrite":null,"blendedPerMTok":9,"costMultiplier":214.286,"rateMultiplier":214.286},
  {"slug":"muse-spark-1-3","name":"Muse Spark 1.3","free":false,"input":1.25,"output":4.25,"cachedRead":0.15,"cachedWrite":null,"blendedPerMTok":5.5,"costMultiplier":130.952,"rateMultiplier":130.952},
  {"slug":"muse-spark-1-3-contributor","name":"Muse Spark 1.3 Contributor","free":false,"input":0.1,"output":0.2,"cachedRead":0.002,"cachedWrite":null,"blendedPerMTok":0.3,"costMultiplier":7.143,"rateMultiplier":7.143},
  {"slug":"qwen3-8-max-0902","name":"Qwen 3.8 Max 0902","free":false,"input":2,"output":6,"cachedRead":0.25,"cachedWrite":null,"blendedPerMTok":8,"costMultiplier":190.476,"rateMultiplier":190.476},
  {"slug":"claude-fable-5-1","name":"Claude Fable 5.1","free":false,"input":10,"output":50,"cachedRead":0.25,"cachedWrite":12.5,"blendedPerMTok":60,"costMultiplier":1428.571,"rateMultiplier":1428.571},
  {"slug":"hy4-preview","name":"Tencent Hy4 Preview","free":false,"input":0.834,"output":2.501,"cachedRead":0.042,"cachedWrite":null,"blendedPerMTok":3.335,"costMultiplier":79.405,"rateMultiplier":79.405},
  {"slug":"glm-5-3-flash","name":"GLM-5.3 Flash","free":false,"input":0.15,"output":0.5,"cachedRead":0.03,"cachedWrite":null,"blendedPerMTok":0.65,"costMultiplier":15.476,"rateMultiplier":15.476},
  {"slug":"longcat-2-0","name":"LongCat 2.0","free":false,"input":0.3,"output":1.2,"cachedRead":0.006,"cachedWrite":null,"blendedPerMTok":1.5,"costMultiplier":35.714,"rateMultiplier":35.714},
  {"slug":"qwen3-8-flash","name":"Qwen 3.8 Flash","free":false,"input":0.16,"output":0.47,"cachedRead":0.016,"cachedWrite":null,"blendedPerMTok":0.63,"costMultiplier":15,"rateMultiplier":15},
  {"slug":"deepseek-v4-flash-fast","name":"DeepSeek V4 Flash Fast","free":false,"input":0.28,"output":0.56,"cachedRead":0.07,"cachedWrite":null,"blendedPerMTok":0.84,"costMultiplier":20,"rateMultiplier":20},
  {"slug":"deepseek-v4-flash-vision-exp","name":"DeepSeek V4 Flash Vision (exp) Off-peak shown (17h/day) · peak $0.30 / $1.20 01–04 &amp; 06–10 UTC, Mon–Fri","free":false,"input":0.15,"output":0.6,"cachedRead":0.003,"cachedWrite":null,"blendedPerMTok":0.75,"costMultiplier":17.857,"rateMultiplier":17.857},
  {"slug":"glm-5-3","name":"GLM-5.3","free":false,"input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null,"blendedPerMTok":5.8,"costMultiplier":138.095,"rateMultiplier":138.095},
  {"slug":"qwen3-8-27b","name":"Qwen 3.8 27B","free":false,"input":0.4,"output":3,"cachedRead":0.04,"cachedWrite":null,"blendedPerMTok":3.4,"costMultiplier":80.952,"rateMultiplier":80.952},
  {"slug":"deepseek-v4-pro","name":"DeepSeek V4 Pro (latest) Off-peak shown (17h/day) · peak $1.32 / $3.96 01–04 &amp; 06–10 UTC, Mon–Fri","free":false,"input":0.66,"output":1.98,"cachedRead":0.022,"cachedWrite":null,"blendedPerMTok":2.64,"costMultiplier":62.857,"rateMultiplier":62.857,"ids":["deepseek/deepseek-v4-pro"]},
  {"slug":"gemini-3-7-flash","name":"Gemini 3.7 Flash","free":false,"input":1.5,"output":7.5,"cachedRead":0.15,"cachedWrite":0.08334,"blendedPerMTok":9,"costMultiplier":214.286,"rateMultiplier":214.286},
  {"slug":"grok-4-6","name":"Grok 4.6","free":false,"input":2,"output":6,"cachedRead":0.5,"cachedWrite":null,"blendedPerMTok":8,"costMultiplier":190.476,"rateMultiplier":190.476},
  {"slug":"muse-spark-1-2","name":"Muse Spark 1.2","free":false,"input":1.25,"output":4.25,"cachedRead":0.15,"cachedWrite":null,"blendedPerMTok":5.5,"costMultiplier":130.952,"rateMultiplier":130.952},
  {"slug":"muse-spark-1-2-contributor","name":"Muse Spark 1.2 Contributor","free":false,"input":0.1,"output":0.2,"cachedRead":0.002,"cachedWrite":null,"blendedPerMTok":0.3,"costMultiplier":7.143,"rateMultiplier":7.143},
  {"slug":"qwen3-8-max","name":"Qwen 3.8 Max","free":false,"input":2,"output":6,"cachedRead":0.25,"cachedWrite":2.5,"blendedPerMTok":8,"costMultiplier":190.476,"rateMultiplier":190.476},
  {"slug":"deepseek-v4-flash","name":"DeepSeek V4 Flash (latest) Off-peak shown (17h/day) · peak $0.30 / $1.20 01–04 &amp; 06–10 UTC, Mon–Fri","free":false,"input":0.15,"output":0.6,"cachedRead":0.003,"cachedWrite":null,"blendedPerMTok":0.75,"costMultiplier":17.857,"rateMultiplier":17.857,"ids":["deepseek/deepseek-v4-flash"]},
  {"slug":"inkling-small","name":"Inkling Small","free":false,"input":0.5,"output":1.2,"cachedRead":0.1,"cachedWrite":null,"blendedPerMTok":1.7,"costMultiplier":40.476,"rateMultiplier":40.476},
  {"slug":"claude-opus-5","name":"Claude Opus 5","free":false,"input":5,"output":25,"cachedRead":0.5,"cachedWrite":6.25,"blendedPerMTok":30,"costMultiplier":714.286,"rateMultiplier":714.286},
  {"slug":"gemini-3-5-flash-lite","name":"Gemini 3.5 Flash Lite","free":false,"input":0.3,"output":2.5,"cachedRead":0.03,"cachedWrite":null,"blendedPerMTok":2.8,"costMultiplier":66.667,"rateMultiplier":66.667},
  {"slug":"gemini-3-6-flash","name":"Gemini 3.6 Flash","free":false,"input":1.5,"output":7.5,"cachedRead":0.15,"cachedWrite":null,"blendedPerMTok":9,"costMultiplier":214.286,"rateMultiplier":214.286},
  {"slug":"laguna-s-2-1-free","name":"Laguna S 2.1 Free","free":true,"input":0,"output":0,"cachedRead":0,"cachedWrite":null,"blendedPerMTok":0,"costMultiplier":0,"rateMultiplier":0},
  {"slug":"inkling","name":"Inkling","free":false,"input":1,"output":4.05,"cachedRead":0.17,"cachedWrite":null,"blendedPerMTok":5.05,"costMultiplier":120.238,"rateMultiplier":120.238},
  {"slug":"kimi-k3","name":"Kimi K3","free":false,"input":3,"output":15,"cachedRead":0.3,"cachedWrite":null,"blendedPerMTok":18,"costMultiplier":428.571,"rateMultiplier":428.571},
  {"slug":"muse-spark-1-1","name":"Muse Spark 1.1","free":false,"input":1.25,"output":4.25,"cachedRead":0.15,"cachedWrite":null,"blendedPerMTok":5.5,"costMultiplier":130.952,"rateMultiplier":130.952},
  {"slug":"gpt-5-6-luna","name":"GPT-5.6 Luna","free":false,"input":0.2,"output":1.2,"cachedRead":0.02,"cachedWrite":0.25,"blendedPerMTok":1.4,"costMultiplier":33.333,"rateMultiplier":33.333},
  {"slug":"gpt-5-6-sol","name":"GPT-5.6 Sol","free":false,"input":5,"output":30,"cachedRead":0.5,"cachedWrite":6.25,"blendedPerMTok":35,"costMultiplier":833.333,"rateMultiplier":833.333},
  {"slug":"gpt-5-6-terra","name":"GPT-5.6 Terra","free":false,"input":2,"output":12,"cachedRead":0.2,"cachedWrite":2.5,"blendedPerMTok":14,"costMultiplier":333.333,"rateMultiplier":333.333},
  {"slug":"grok-4-5","name":"Grok 4.5","free":false,"input":2,"output":6,"cachedRead":0.5,"cachedWrite":null,"blendedPerMTok":8,"costMultiplier":190.476,"rateMultiplier":190.476},
  {"slug":"tencent-hy3","name":"Tencent Hy3","free":false,"input":0.14,"output":0.58,"cachedRead":0.035,"cachedWrite":null,"blendedPerMTok":0.72,"costMultiplier":17.143,"rateMultiplier":17.143},
  {"slug":"claude-sonnet-5","name":"Claude Sonnet 5","free":false,"input":2,"output":10,"cachedRead":0.2,"cachedWrite":2.5,"blendedPerMTok":12,"costMultiplier":285.714,"rateMultiplier":285.714},
  {"slug":"glm-5-2-fast","name":"GLM-5.2 Fast","free":false,"input":3,"output":10.25,"cachedRead":0.5,"cachedWrite":null,"blendedPerMTok":13.25,"costMultiplier":315.476,"rateMultiplier":315.476},
  {"slug":"fugu-ultra","name":"Fugu Ultra","free":false,"input":5,"output":30,"cachedRead":0.5,"cachedWrite":null,"blendedPerMTok":35,"costMultiplier":833.333,"rateMultiplier":833.333},
  {"slug":"glm-5-2","name":"GLM-5.2","free":false,"input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null,"blendedPerMTok":5.8,"costMultiplier":138.095,"rateMultiplier":138.095},
  {"slug":"kimi-k2-7-code-highspeed","name":"Kimi K2.7 Code HighSpeed","free":false,"input":1.9,"output":8,"cachedRead":0.38,"cachedWrite":null,"blendedPerMTok":9.9,"costMultiplier":235.714,"rateMultiplier":235.714},
  {"slug":"kimi-k2-7-code","name":"Kimi K2.7 Code","free":false,"input":0.95,"output":4,"cachedRead":0.19,"cachedWrite":null,"blendedPerMTok":4.95,"costMultiplier":117.857,"rateMultiplier":117.857},
  {"slug":"claude-fable-5","name":"Claude Fable 5","free":false,"input":10,"output":50,"cachedRead":1,"cachedWrite":12.5,"blendedPerMTok":60,"costMultiplier":1428.571,"rateMultiplier":1428.571},
  {"slug":"nemotron-3-ultra-550b-a55b","name":"Nemotron 3 Ultra","free":false,"input":0.6,"output":2.4,"cachedRead":0.12,"cachedWrite":null,"blendedPerMTok":3,"costMultiplier":71.429,"rateMultiplier":71.429},
  {"slug":"minimax-m3","name":"MiniMax M3 -50%","free":false,"input":0.3,"output":1.2,"cachedRead":0.06,"cachedWrite":null,"blendedPerMTok":1.5,"costMultiplier":35.714,"rateMultiplier":35.714,"ids":["MiniMaxAI/MiniMax-M3"]},
  {"slug":"qwen3-7-plus","name":"Qwen 3.7 Plus","free":false,"input":0.4,"output":1.6,"cachedRead":0.08,"cachedWrite":0.5,"blendedPerMTok":2,"costMultiplier":47.619,"rateMultiplier":47.619},
  {"slug":"step-3-7-flash","name":"Step 3.7 Flash","free":false,"input":0.2,"output":1.15,"cachedRead":0.04,"cachedWrite":null,"blendedPerMTok":1.35,"costMultiplier":32.143,"rateMultiplier":32.143,"ids":["stepfun/Step-3.7-Flash"]},
  {"slug":"claude-opus-4-8","name":"Claude Opus 4.8","free":false,"input":5,"output":25,"cachedRead":0.5,"cachedWrite":6.25,"blendedPerMTok":30,"costMultiplier":714.286,"rateMultiplier":714.286,"ids":["claude-opus-4-8"]},
  {"slug":"qwen3-7-max","name":"Qwen 3.7 Max","free":false,"input":2.5,"output":7.5,"cachedRead":0.5,"cachedWrite":3.13,"blendedPerMTok":10,"costMultiplier":238.095,"rateMultiplier":238.095,"ids":["Qwen/Qwen3.7-Max"]},
  {"slug":"gemini-3-5-flash","name":"Gemini 3.5 Flash","free":false,"input":1.5,"output":9,"cachedRead":0.15,"cachedWrite":null,"blendedPerMTok":10.5,"costMultiplier":250,"rateMultiplier":250,"ids":["google/gemini-3.5-flash"]},
  {"slug":"gemini-3-1-flash-lite","name":"Gemini 3.1 Flash Lite","free":false,"input":0.25,"output":1.5,"cachedRead":0.03,"cachedWrite":null,"blendedPerMTok":1.75,"costMultiplier":41.667,"rateMultiplier":41.667,"ids":["google/gemini-3.1-flash-lite"]},
  {"slug":"step-3-5-flash","name":"Step 3.5 Flash","free":false,"input":0.09,"output":0.3,"cachedRead":0.02,"cachedWrite":null,"blendedPerMTok":0.39,"costMultiplier":9.286,"rateMultiplier":9.286,"ids":["stepfun/Step-3.5-Flash"]},
  {"slug":"glm-5-1","name":"GLM-5.1","free":false,"input":1.4,"output":4.4,"cachedRead":0.26,"cachedWrite":null,"blendedPerMTok":5.8,"costMultiplier":138.095,"rateMultiplier":138.095,"ids":["zai-org/GLM-5.1"]},
  {"slug":"gpt-5-5","name":"GPT-5.5","free":false,"input":5,"output":30,"cachedRead":0.5,"cachedWrite":null,"blendedPerMTok":35,"costMultiplier":833.333,"rateMultiplier":833.333,"ids":["gpt-5.5"]},
  {"slug":"minimax-m2-7","name":"MiniMax M2.7","free":false,"input":0.3,"output":1.2,"cachedRead":0.06,"cachedWrite":null,"blendedPerMTok":1.5,"costMultiplier":35.714,"rateMultiplier":35.714,"ids":["MiniMaxAI/MiniMax-M2.7"]},
  {"slug":"qwen3-6-max-preview","name":"Qwen 3.6 Max Preview","free":false,"input":1.3,"output":7.8,"cachedRead":0.26,"cachedWrite":1.63,"blendedPerMTok":9.1,"costMultiplier":216.667,"rateMultiplier":216.667,"ids":["Qwen/Qwen3.6-Max-Preview"]},
  {"slug":"qwen3-6-plus","name":"Qwen 3.6 Plus","free":false,"input":0.5,"output":3,"cachedRead":0.1,"cachedWrite":null,"blendedPerMTok":3.5,"costMultiplier":83.333,"rateMultiplier":83.333,"ids":["Qwen/Qwen3.6-Plus"]},
  {"slug":"kimi-k2-6","name":"Kimi K2.6","free":false,"input":0.95,"output":4,"cachedRead":0.16,"cachedWrite":null,"blendedPerMTok":4.95,"costMultiplier":117.857,"rateMultiplier":117.857,"ids":["moonshotai/Kimi-K2.6"]},
  {"slug":"claude-opus-4-7","name":"Claude Opus 4.7","free":false,"input":5,"output":25,"cachedRead":0.5,"cachedWrite":6.25,"blendedPerMTok":30,"costMultiplier":714.286,"rateMultiplier":714.286,"ids":["claude-opus-4-7"]},
  {"slug":"gpt-5-4-mini","name":"GPT-5.4 Mini","free":false,"input":0.75,"output":4.5,"cachedRead":0.075,"cachedWrite":null,"blendedPerMTok":5.25,"costMultiplier":125,"rateMultiplier":125,"ids":["gpt-5.4-mini"]},
  {"slug":"glm-5","name":"GLM-5","free":false,"input":1,"output":3.2,"cachedRead":0.2,"cachedWrite":null,"blendedPerMTok":4.2,"costMultiplier":100,"rateMultiplier":100,"ids":["zai-org/GLM-5"]},
  {"slug":"gpt-5-3-codex","name":"GPT-5.3 Codex","free":false,"input":2,"output":8,"cachedRead":0.5,"cachedWrite":null,"blendedPerMTok":10,"costMultiplier":238.095,"rateMultiplier":238.095,"ids":["gpt-5.3-codex"]},
  {"slug":"gpt-5-4","name":"GPT-5.4","free":false,"input":2.5,"output":15,"cachedRead":0.25,"cachedWrite":null,"blendedPerMTok":17.5,"costMultiplier":416.667,"rateMultiplier":416.667,"ids":["gpt-5.4"]},
  {"slug":"kimi-k2-5","name":"Kimi K2.5","free":false,"input":0.6,"output":3,"cachedRead":0.1,"cachedWrite":null,"blendedPerMTok":3.6,"costMultiplier":85.714,"rateMultiplier":85.714,"ids":["moonshotai/Kimi-K2.5"]},
  {"slug":"minimax-m2-5","name":"MiniMax M2.5","free":false,"input":0.3,"output":1.2,"cachedRead":0.03,"cachedWrite":null,"blendedPerMTok":1.5,"costMultiplier":35.714,"rateMultiplier":35.714,"ids":["MiniMaxAI/MiniMax-M2.5"]},
  {"slug":"claude-haiku-4-5","name":"Claude Haiku 4.5","free":false,"input":1,"output":5,"cachedRead":0.1,"cachedWrite":1.25,"blendedPerMTok":6,"costMultiplier":142.857,"rateMultiplier":142.857,"ids":["claude-haiku-4-5-20251001"]},
  {"slug":"claude-sonnet-4-6","name":"Claude Sonnet 4.6","free":false,"input":3,"output":15,"cachedRead":0.3,"cachedWrite":3.75,"blendedPerMTok":18,"costMultiplier":428.571,"rateMultiplier":428.571,"ids":["claude-sonnet-4-6"]},
];

/** 规范化：转小写、只留 a-z0-9（slug / 显示名 / 目录 id 共用同一键空间）。 */
function normalizeModelKey(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** 查找表：slug / 显示名（含基名）/ 目录 id 显式别名 → 倍率数据（离线兜底）。 */
const RATE_INDEX = (() => {
  const index = {};
  for (const row of COMMANDCODE_RATE_ROWS) {
    const value = {
      blendedPerMTok: row.blendedPerMTok,
      costMultiplier: row.costMultiplier,
      rateMultiplier: row.rateMultiplier,
      free: row.free,
      tokenPrices: {
        input: row.input,
        output: row.output,
        cachedRead: row.cachedRead,
        cachedWrite: row.cachedWrite,
      },
    };
    for (const key of [row.slug, row.name, ...(row.ids || [])]) {
      const k = normalizeModelKey(key);
      if (k && index[k] === undefined) index[k] = value;
    }
  }
  return index;
})();

/**
 * 按目录 id / 显示名 / slug 查 Command Code 的倍率（离线兜底口径）。
 * @returns {{ rateMultiplier: number, costMultiplier: number, blendedPerMTok: number, free: boolean, tokenPrices: object } | null}
 */
export function commandcodeRateFor(modelIdOrName) {
  const key = normalizeModelKey(modelIdOrName);
  if (!key) return null;
  const rate = RATE_INDEX[key];
  return rate ? { ...rate, tokenPrices: { ...rate.tokenPrices } } : null;
}
