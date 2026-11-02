/**
 * 缓存 token 字段的统一读取。
 *
 * 各上游对「命中缓存的输入」用的字段名互不相同，且这个数字此前在网关里
 * 完全没有采集——嗅探器只取 prompt_tokens/completion_tokens，于是缓存命中的
 * 事实一路丢到日志、聚合和前端之外，界面上永远看不到命中率。
 *
 * 语义约定（与 protocol/anthropic.js 的转换保持一致）：
 *   cachedTokens        缓存 **读取** 量（命中），是 promptTokens 的子集
 *   cacheCreationTokens 缓存 **写入** 量，是 promptTokens 的子集
 * 两者都只做「读取」，不改变 prompt 口径；OpenAI 形上游的 prompt_tokens 已含
 * 缓存部分，Anthropic 形上游的 input_tokens 则不含——差异由调用方按各自口径处理。
 */

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/**
 * 从任意形态的 usage 对象里读出缓存读取 / 写入量。
 * @param {object|null|undefined} usage
 * @returns {{cachedTokens:number, cacheCreationTokens:number}}
 */
export function readCacheTokens(usage) {
  if (!usage || typeof usage !== "object") return { cachedTokens: 0, cacheCreationTokens: 0 };
  const cachedTokens =
    num(usage.prompt_tokens_details?.cached_tokens) ||
    num(usage.cached_tokens) ||
    num(usage.cache_read_input_tokens) ||
    num(usage.prompt_cache_hit_tokens) ||      // DeepSeek
    num(usage.cachedContentTokenCount) ||      // Gemini
    num(usage.cacheReadInputTokens) ||
    0;
  const cacheCreationTokens =
    num(usage.cache_creation_input_tokens) ||
    num(usage.prompt_tokens_details?.cache_creation_tokens) ||
    num(usage.cacheCreationInputTokens) ||
    0;
  return { cachedTokens, cacheCreationTokens };
}

/**
 * 把缓存量转成 Anthropic usage 需要的形态。
 *
 * Anthropic 的约定是 input_tokens **不含**缓存读取部分，命中量单独放在
 * cache_read_input_tokens / cache_creation_input_tokens 里；
 * 而 OpenAI 形上游报的 prompt_tokens **已含**缓存。直接照搬会把命中量
 * 算进 input_tokens，客户端据此算出的上下文体积和命中率都会失真。
 *
 * @param {number} promptTokens 上游口径的输入总量（含缓存）
 * @param {number} cachedTokens  缓存读取量
 * @param {number} cacheCreationTokens 缓存写入量
 * @returns {{input_tokens:number, cache_read_input_tokens:number, cache_creation_input_tokens:number}}
 */
export function toAnthropicInputUsage(promptTokens, cachedTokens, cacheCreationTokens) {
  const prompt = num(promptTokens);
  const cached = num(cachedTokens);
  const creation = num(cacheCreationTokens);
  // 缓存量理论上不会超过输入总量；上游偶发不一致时按不超出处理，避免出现负数 input_tokens。
  const billedInput = Math.max(0, prompt - cached - creation);
  const usage = { input_tokens: billedInput };
  if (cached > 0) usage.cache_read_input_tokens = cached;
  if (creation > 0) usage.cache_creation_input_tokens = creation;
  return usage;
}

/** 输入总量 = 非缓存输入 + 缓存读取 + 缓存写入（Anthropic 口径合成总量）。 */
export function totalInputTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  return num(usage.input_tokens) + num(usage.cache_read_input_tokens) + num(usage.cache_creation_input_tokens);
}

/** 命中率（%），分母为输入总量；无输入时返回 null，避免除零与「0%」误导。 */
export function cacheHitRate(promptTokens, cachedTokens) {
  const prompt = num(promptTokens);
  const cached = num(cachedTokens);
  if (prompt <= 0) return null;
  return (cached / prompt) * 100;
}
