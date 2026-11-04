/**
 * 上游「额度耗尽」语义标记（2026-11-04）。
 *
 * ── 为什么单独一个模块 ──────────────────────────────────────
 * 各渠道适配器（accio / commandcode / …）需要给响应打标记，而编排层
 * （gateway/upstream.js）需要读标记。但 upstream.js 本来就 import 这些
 * 适配器 —— 如果适配器反过来 import upstream.js，就形成循环依赖。
 * 所以把常量和打标记的工具放在这个无依赖的叶模块里，两边都引它。
 *
 * ── 要解决的语义混淆 ────────────────────────────────────────
 * 上游的 429 在不同渠道含义完全不同：
 *   · 真·限流：几十秒后恢复 → 按 retry-after 冷却
 *   · 额度用完：锁到明天/月底 → 冷 60 秒再试必然还是失败
 *
 * 适配器在归一状态码时把两者都变成了 429，编排层只能靠渠道白名单猜。
 * 实测已确认至少两家会误判（accio 的 quota、commandcode 的 402→429），
 * 导致编排层拿额度耗尽的号反复重试。适配器比编排层更懂上游那句话，
 * 所以由它显式标注。
 */

export const QUOTA_EXHAUSTED_HEADER = "x-gateway-quota-exhausted";

/**
 * 给响应打上「额度耗尽」标记。
 *
 * fetch 返回的 Response 头是 immutable，直接 set 会抛 TypeError，
 * 这时重建一个带额外头的 Response。
 */
export function markQuotaExhausted(response) {
  if (!response || !response.headers) return response;
  try {
    response.headers.set(QUOTA_EXHAUSTED_HEADER, "1");
    return response;
  } catch {
    // fetch 返回的 Response 头是 immutable，重建一个带额外头的。
    // 重建本身也可能失败（body 已被消费时 new Response 会抛），
    // 这时退回原响应——标记丢了但请求还能继续，不能因为这个把主流程打断。
    try {
      const headers = new Headers(response.headers);
      headers.set(QUOTA_EXHAUSTED_HEADER, "1");
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } catch {
      return response;
    }
  }
}

/** 读标记：响应头或抛出的 error 对象上均可。 */
export function isQuotaExhausted(res, err = null) {
  if (res?.headers?.get?.(QUOTA_EXHAUSTED_HEADER) === "1") return true;
  return err?.quotaExhausted === true;
}
