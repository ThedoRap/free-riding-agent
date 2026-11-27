/**
 * 流式拒绝检测（批 3）
 *
 * ── 为什么单开一个模块
 *   解析 SSE、累计 text-delta、判定拒绝，这三步是纯逻辑 —— 可以脱离网关单测。
 *   这轮已经踩过「端点拦错」「选择器错」多次；SSE 解析错误会让人误判「检测没生效」。
 *
 * ── 与批 2（非流式）的区别
 *   非流式：聚合完拿到完整文本 → 判断零延迟。
 *   流式：上游逐块吐，我们必须在「写第一个字节给客户端之前」决定是否拒绝。
 *        所以要先缓冲，累积够 400 字符（或流结束、或超时）才决定。
 *
 * ── 三个硬约束（Lead 定）
 *   ① 只拦「首个 text delta 起累计 400 字符」，不是「整个流前 400 字节」
 *      SSE 流里混着 event: / data: / JSON 外壳 → 必须先解析事件取文本增量。
 *   ② 缓冲期内流就结束（且总量 < 400）→ 仍要判断（短拒绝比如「我不能协助这个」）。
 *   ③ ★ 缓冲期上限 2000ms —— 超时放弃重试，把已缓冲的原样吐出。
 *      宁可让用户看到拒绝，也不要让用户等 3 秒然后看到别的。用户体验优先于成功率。
 */

import { looksLikeRefusal } from "./refusal.js";

/** 累计多少字符后决定 */
export const STREAM_REFUSAL_CHARS = 400;
/** 缓冲期上限（毫秒）—— 超过就放弃重试 */
export const STREAM_REFUSAL_TIMEOUT_MS = 2000;
/** 推理模型仍在输出 reasoning/thinking、尚未吐出正文时的最大等待上限（毫秒） */
export const STREAM_REFUSAL_REASONING_CAP_MS = 15000;

/**
 * 从一串 SSE 原始文本里提取所有 text 增量。
 *
 * 支持两种上游形态：
 *   · OpenAI 形：data: {"choices":[{"delta":{"content":"…"}}]}
 *   · Anthropic 形：data: {"type":"content_block_delta","delta":{"text":"…"}}
 *
 * @param {string} chunk 一段 SSE 原始文本（可能含多个事件，可能被截断在中间）
 * @returns {{ texts: string[], remaining: string, sawTerminal: boolean, sawReasoning: boolean }}
 *   remaining = 末尾未闭合的行，需要与下一个 chunk 拼接后再解析
 */
export function extractSseTexts(chunk) {
  const texts = [];
  let sawTerminal = false;
  let sawReasoning = false;
  let sawBlockStop = false;
  const src = String(chunk || "");
  const lines = src.split("\n");
  // 最后一段没有换行结尾 → 留着下次拼
  const remaining = lines.pop() ?? "";

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") {
      if (payload === "[DONE]") sawTerminal = true;
      continue;
    }
    let json;
    try {
      json = JSON.parse(payload);
    } catch {
      continue;
    }
    // OpenAI 形
    const choice = json?.choices?.[0];
    if (choice) {
      const delta = choice.delta?.content;
      if (typeof delta === "string" && delta) texts.push(delta);
      // 思考增量（DeepSeek R1 / GLM thinking / Claude thinking）不是终态：
      // 模型思考完后仍可能紧接着输出拒绝正文，若在此处放行会导致拒绝检测 100% 旁路。
      if (typeof choice.delta?.reasoning_content === "string" && choice.delta.reasoning_content) {
        sawReasoning = true;
      }
      // 终态信号：finish_reason / tool_calls
      if (choice.finish_reason || choice.delta?.tool_calls) {
        sawTerminal = true;
      }
      continue;
    }
    // Anthropic 形
    if (json?.type === "content_block_delta") {
      if (typeof json?.delta?.text === "string" && json.delta.text) {
        texts.push(json.delta.text);
      } else if (typeof json?.delta?.thinking === "string" && json.delta.thinking) {
        sawReasoning = true;
      }
      continue;
    }
    if (json?.type === "message_stop") {
      sawTerminal = true;
      continue;
    }
    if (json?.type === "content_block_stop") {
      sawBlockStop = true;
      continue;
    }
    if (json?.type === "content_block_start" && json?.content_block?.type === "tool_use") {
      sawTerminal = true;
    }
  }
  return { texts, remaining, sawTerminal, sawReasoning, sawBlockStop };
}

/**
 * 流式拒绝守卫：累积文本、判定是否拒绝、给出「继续透传 / 丢弃重试」的结论。
 *
 * 用法：
 *   const guard = createStreamRefusalGuard({ enabled });
 *   for each chunk:
 *     guard.feed(rawText) → { decision: "buffer" | "pass" | "refusal" }
 *     decision === "buffer"  → 继续攒，不写 res
 *     decision === "pass"    → 之后所有 chunk 直接透传（含之前缓冲的）
 *     decision === "refusal" → 丢弃缓冲，重发请求
 */
export function createStreamRefusalGuard({ enabled = false, now = () => Date.now() } = {}) {
  const startedAt = now();
  let firstTextAt = null;
  let hasReasoning = false;
  let acc = "";
  let pendingRaw = "";
  let decided = "buffer";        // buffer | pass | refusal | timeout
  let sawTerminal = false;
  /** 缓冲期内收到的原始 chunk（拒绝时丢弃；通过时先吐这些） */
  const bufferedChunks = [];
  /** 取出并清空缓冲（闭包内函数，避免 this 语义问题） */
  function takeBuffered() {
    const out = bufferedChunks.join("");
    bufferedChunks.length = 0;
    return out;
  }

  return {
    /** 喂一段原始 SSE 文本 */
    feed(rawChunk) {
      const text = String(rawChunk || "");
      if (decided === "pass" || decided === "timeout") {
        // 已经放行 → 不再解析，调用方直接透传
        return { decision: decided, accLen: acc.length };
      }
      if (decided === "refusal") {
        return { decision: "refusal", accLen: acc.length };
      }
      // 还没决定 → 记下来（通过时要吐出去）
      bufferedChunks.push(text);

      // ★ 拼接上次未闭合的行再解析
      const combined = pendingRaw + text;
      const { texts, remaining, sawTerminal: term, sawReasoning, sawBlockStop } = extractSseTexts(combined);
      pendingRaw = remaining;
      if (sawReasoning) hasReasoning = true;
      for (const t of texts) {
        if (firstTextAt === null && t.length > 0) firstTextAt = now();
        acc += t;
      }
      // 思考块结束时 content_block_stop 可能单独落在下一个 chunk；仅当已有正文输出或明确 message_stop/tool_use 时视为终态
      if (term || (sawBlockStop && acc.length > 0)) sawTerminal = true;

      if (!enabled) {
        decided = "pass";
        // ★ 关闭时也要把已缓冲的吐出去（否则调用方会丢内容）
        return { decision: "pass", accLen: acc.length, flushed: takeBuffered() };
      }
      // ① 够 400 字符 → 决定
      if (acc.length >= STREAM_REFUSAL_CHARS) {
        decided = looksLikeRefusal(acc) ? "refusal" : "pass";
        return { decision: decided, accLen: acc.length, flushed: decided === "pass" ? takeBuffered() : null };
      }
      // ② 流结束（终态事件）但不够 400 → 仍要判断（短拒绝）
      if (sawTerminal) {
        decided = looksLikeRefusal(acc) ? "refusal" : "pass";
        return { decision: decided, accLen: acc.length, flushed: decided === "pass" ? takeBuffered() : null };
      }
      // ③ 超时 → 放弃重试，原样放行
      //    推理模型在思考期（acc 仍为空且收到 reasoning_content/thinking）时放宽至 15s，
      //    一旦吐出正文仍按 2000ms 计（防止正文卡顿）。
      const ts = now();
      const waitingReasoningOnly = acc.length === 0 && hasReasoning;
      const timedOut = waitingReasoningOnly
        ? ts - startedAt >= STREAM_REFUSAL_REASONING_CAP_MS
        : ts - (firstTextAt ?? startedAt) >= STREAM_REFUSAL_TIMEOUT_MS;
      if (timedOut) {
        decided = "timeout";
        return { decision: "timeout", accLen: acc.length, flushed: takeBuffered() };
      }
      return { decision: "buffer", accLen: acc.length };
    },

    /** 取出并清空缓冲的原始 chunk（通过 / 超时时用） */
    takeBuffered,

    /** 当前判定 */
    get decision() {
      return decided;
    },
    /** 累计文本（调试/审计用） */
    get text() {
      return acc;
    },
    /** 缓冲耗时 */
    get elapsedMs() {
      return now() - startedAt;
    },
  };
}
