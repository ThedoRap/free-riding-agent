/**
 * 输出复读守卫（2026-11-05）。
 *
 * 背景：Loomy 的 DeepSeek-V4.1-Flash 偶发进入复读（同一段文字连续重复几十次，
 * 一路烧到 max_tokens 才停）。网关只是转发，复读本身来自上游模型，但它能把
 * 一次请求从几百 token 放大到 8k+，既慢又费额度，客户端表现就是「卡住/死循环」。
 *
 * 这里在**出站到客户端之前**做尾部周期性检测：只认「结尾处同一段 ≥60 字符、
 * 连续重复 ≥10 次、且该段像句子（含 。！？ 或 ". "）且字符多样」这种病态形态。
 * 长分隔线（---）、表格行、hexdump 零区、重复日志行都不满足句子/多样性条件，
 * 不会被误判；正常散文几乎不可能出现 10 次同段重复。
 * 命中后：流式立刻停发并补一帧 finish_reason=length；非流式直接截断到复读起点。
 *
 * 关闭方式：请求头 `x-loop-guard: off`，或配置 `loopGuardEnabled: false`。
 */

export const LOOP_GUARD_DEFAULTS = Object.freeze({
  // 重复单元下限：小于这个长度的重复（"0"、"---"、"|"）属于正常排版
  minUnit: 60,
  // 重复单元上限：再长的重复交给上游自己收敛，避免误判长段落复用
  maxUnit: 240,
  // 连续重复次数下限
  minRepeats: 10,
  // 单元内不同字符数下限：拦掉 "-"、"0000"、"| --- " 这类单字符/低熵周期串
  minDistinctChars: 8,
  // 单元必须像「句子」：含句子终止符（。！？ 或 ". " / "! " / "? "）。
  // hexdump 的 "..." 零区、表格行、URL 日志行都不含该形态，不会误判。
  requireSentenceBoundary: true,
});

/** 判断一个重复单元是否具备「模型复读」特征（而非排版/数据周期）。 */
function isLoopLikeUnit(segment, { minDistinctChars, requireSentenceBoundary }) {
  // 按 code point 计数：emoji 等代理对在 UTF-16 下会算成 2 个字符，抬高多样性
  if (new Set([...segment]).size < minDistinctChars) return false;
  if (requireSentenceBoundary && !/[。！？]|\.[ \n]|[!?][ \n]|…/.test(segment)) return false;
  return true;
}

function withDefaults(options = {}) {
  return { ...LOOP_GUARD_DEFAULTS, ...options };
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + 1);
  }
  return count;
}

/**
 * 检测文本结尾是否处于复读状态。
 * 返回 { unit, repeats } 或 null。
 *
 * 先用「结尾 minUnit 字符出现次数」做廉价闸门：任何周期 ≥ minUnit 的连续复读，
 * 其结尾 minUnit 片段在窗口内必然出现 ≥ minRepeats 次，闸门不过就无需逐周期扫描。
 */
export function findTailLoop(text, options = {}) {
  const opts = withDefaults(options);
  const { minUnit, maxUnit, minRepeats } = opts;
  const raw = typeof text === "string" ? text : "";
  const n = raw.length;
  if (n < minUnit * minRepeats) return null;

  const windowLen = Math.min(n, maxUnit * minRepeats);
  const window = raw.slice(n - windowLen);
  const gate = window.slice(-minUnit);
  if (countOccurrences(window, gate) < minRepeats) return null;

  const maxTry = Math.min(maxUnit, Math.floor(window.length / minRepeats));
  for (let unit = minUnit; unit <= maxTry; unit++) {
    const segment = window.slice(-unit);
    let repeats = 1;
    let matched = false;
    for (let end = window.length - unit; end >= unit; end -= unit) {
      if (window.slice(end - unit, end) !== segment) break;
      repeats += 1;
      if (repeats >= minRepeats) {
        matched = true;
        break;
      }
    }
    if (!matched) continue;
    // 该周期虽满足长度/次数，但可能是排版周期（分隔线、表格、hexdump、日志行），
    // 换更大周期再试；都不符合特征就按「不是复读」返回。
    if (!isLoopLikeUnit(segment, opts)) continue;
    return { unit, repeats };
  }
  return null;
}

/** 非流式：把复读段整段截掉，保留复读起点之前的内容。 */
export function truncateLoopContent(text, options = {}) {
  const hit = findTailLoop(text, options);
  if (!hit) return { content: text, tripped: false, detail: null };
  // 找复读段真正的起点：从结尾按 unit 步长向前推进，直到不再相同。
  // （findTailLoop 只在 maxUnit*minRepeats 窗口内计数，重复 10 次时它只报 8 次，
  //   直接用 n-unit*repeats 会留下残余复读段。）
  const raw = typeof text === "string" ? text : "";
  const segment = raw.slice(raw.length - hit.unit);
  let start = raw.length - hit.unit;
  let repeats = 1;
  while (start - hit.unit >= 0 && raw.slice(start - hit.unit, start) === segment) {
    start -= hit.unit;
    repeats += 1;
  }
  return { content: raw.slice(0, Math.max(0, start)), tripped: true, detail: { ...hit, repeats } };
}

/**
 * 流式守卫：喂入上游 SSE 文本（OpenAI 形状），累计 delta.content 并检测。
 * push 返回 { tripped, detail }；tripped 后调用方应立即停止转发并补结束帧。
 */
export function createLoopGuard({ enabled = true, options = {} } = {}) {
  const opts = withDefaults(options);
  let content = "";
  let lastChecked = 0;
  let tripped = null;
  let buffer = "";
  let beforeLastPush = 0;

  return {
    push(text) {
      beforeLastPush = content.length;
      if (!enabled || tripped) return { tripped: Boolean(tripped), detail: tripped };
      buffer += typeof text === "string" ? text : "";
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const delta = JSON.parse(payload)?.choices?.[0]?.delta;
          // 只看正文：reasoning_content 的重复不该截断正文输出
          if (delta && typeof delta.content === "string" && delta.content) content += delta.content;
        } catch {
          // 非 JSON 帧（注释/心跳）忽略
        }
      }
      // 每积累一个 minUnit 才做一次检测，避免逐 chunk 全量扫描
      if (content.length - lastChecked >= opts.minUnit) {
        lastChecked = content.length;
        tripped = findTailLoop(content, opts);
      }
      return { tripped: Boolean(tripped), detail: tripped };
    },
    content() {
      return content;
    },
    /** 本次 push 之前的正文长度：用来判断客户端是否已经收到过内容。 */
    contentBeforePush() {
      return beforeLastPush;
    },
    get tripped() {
      return Boolean(tripped);
    },
    detail() {
      return tripped;
    },
  };
}

/** OpenAI SSE 结束帧：给流式客户端一个正常的 finish_reason=length。 */
export function openAiLoopStopFrame() {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] })}\n\ndata: [DONE]\n\n`;
}
