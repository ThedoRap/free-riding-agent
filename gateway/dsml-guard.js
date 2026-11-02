/**
 * DSML 出站守卫（流式响应层）。
 *
 * ── 问题现场 ─────────────────────────────────────────────────
 * DeepSeek Harness（DSH）客户端报「模型把工具调用当纯文本输出」，正文形如：
 *   `<|DSML|tool_calls> <|DSML|invoke name="pwsh"> <|DSML|parameter …>`
 * DSML 是 DeepSeek 服务端的**内部**工具调用标记。官方 harness 直连官方端点时
 * 该标记由服务端解析、绝不外泄；但第三方转换层（本网关聚合的 loomy 等渠道后端
 * 是 DeepSeek 模型经自有转换器出流）在偶发失效时，会把本该解析掉的 DSML 帧
 * 当成正文 delta 吐出来。request-log 不落响应正文，历史排查只能靠用户截图。
 *
 * ── 为什么修在流式出站而不是入站 ────────────────────────────
 * · 污染源是**上游响应**，入站侧无从预防；请求里的 DSML 文本（用户引用坏输出
 *   请求修复）是合法数据，必须原样透传，改动会破坏用户内容。
 * · 客户端（DSH/ZCode 等）按 OpenAI/Anthropic 帧协议解析 tool_calls；DSML 文本
 *   帧对它们是无法执行的死文本，直接呈现给用户 → 截图里的乱码块。
 *
 * ── 处理策略 ─────────────────────────────────────────────────
 * 1. 识别：正文 delta 聚合窗口里出现 DSML 帧结构
 *    （`<|DSML|` … `</|DSML|>`）或孤立的开标记（跨 chunk 场景）。
 * 2. 抑制：把命中窗口内的 delta.content **整体吞掉**，不让死标记流向客户端。
 *    这是有损处理：泄漏帧里可能裹着一句本该执行的命令，但那条命令从未经过
 *    客户端工具协议，执行不了；吞掉后客户端只看到该轮正文为空 + finish，
 *    DSH 会按「空回复」重试或继续会话，好过把乱码块钉在对话历史里
 *    （钉进历史会自增强：后续轮次学着继续输出 DSML 文本，见探针39）。
 * 3. 观测：每次命中写 system-log（gateway 源，含渠道/模型），可在面板日志页
 *    直接看到泄漏频次与渠道分布——这是本次排查最缺的数据。
 *
 * 工具调用不受影响：正常 tool_calls delta 走协议字段，与 DSML 文本帧无关；
 * 只有「该走协议的内容被塞进 content」这一失效形态会被拦。
 */

/** DSML 帧标记的最小识别单元。两种出现形态都要拦：
 *  1. 完整帧：`<|DSML|tool_calls> … </|DSML|tool_calls>`（常见于一次性吐整块）
 *  2. 开标记：`<|DSML|invoke …>`（跨 chunk 分片时只出现开头） */
const DSML_OPEN_RE = /<\|DSML\|/;

/** 跨 chunk 的半开标记：`<|DSML` 截到 chunk 尾部时的前缀形态。
 *  判定用 startsWith 家族而不是正则回溯，避免半标记误吞正常 `<` 文本。 */
const DSML_PARTIAL_PREFIXES = ["<|DS", "<|DSM", "<|DSML", "<|DSML|"];
/** 半闭合标记前缀：`</|DS…` 同样要留尾判定。 */
const DSML_PARTIAL_CLOSE = ["</|DS", "</|DSM", "</|DSML", "</|DSML|"];

/** 合法提及豁免：用户/系统文本里讨论 DSML（如「什么是 DSML」）不该被吞。
 *  帧形态必然带 `<|` 管道围栏；裸词「DSML」只出现在探针的诱导测试里，
 *  真实泄漏一律带 `<|DSML|` 字面。豁免逻辑因此内建在 DSML_OPEN_RE 里。 */

/**
 * 逐渠道流式过滤器。挂在 inbound 透传循环里，按上游 chunk 解析 SSE 帧，
 * 重写 `choices[].delta.content`。
 *
 * 用法：
 *   const guard = createDsmlStreamGuard();
 *   // 透传循环里:
 *   const out = guard.push(chunkText);   // 返回改写后的文本（可能为空串）
 *   // 流结束:
 *   const summary = guard.summary();      // { leaked, suppressedBytes }
 *
 * 设计约束：
 *   - **字节透明**：无泄漏的流必须逐字节原样返回（含不完整 UTF-8 序列），
 *     所以内部按「文本帧重组」而非逐字符扫描；未命中时直接返回原 chunk。
 *   - **零正则热路径**：只有 delta.content 非空时才做一次 indexOf 级检查。
 *   - **跨 chunk 安全**：开标记可能被 chunk 边界切开（`<|DS` + `ML|…`），
 *     scrubContent 的 pendingPartial 状态会吞下半标记并在下一 chunk 拼接判定。
 */


export function createDsmlStreamGuard({ source = "", model = "" } = {}) {
  let leaked = false;
  let suppressedBytes = 0;
  // 抑制状态机：0 = 正常透传；n>0 = 剩余需吞掉的深度（嵌套 DSML 帧计数）
  let suppressDepth = 0;
  // 帧间残留缓冲（跨 chunk 的 `<|DS…` 半标记 / `</|DS…` 半闭合）
  let carry = "";

  /** 单帧 delta.content 的 DSML 处理，返回改写后的 content。 */
  function scrubContent(text) {
    if (!text) return text;
    if (!DSML_OPEN_RE.test(text)) {
      // 无完整开标记：仍需处理「抑制中」与「半标记挂起」两种状态
      if (suppressDepth > 0) {
        const closeAt = text.indexOf("</|DSML|");
        if (closeAt === -1) {
          suppressedBytes += Buffer.byteLength(text);
          return "";
        }
        const end = text.indexOf(">", closeAt);
        suppressedBytes += Buffer.byteLength(end >= 0 ? text.slice(0, end + 1) : text);
        suppressDepth = 0;
        return end >= 0 ? text.slice(end + 1) : "";
      }
      // 半开/半闭合标记挂起：先吞半标记本身，等下一 chunk 拼出完整判定
      if (pendingPartial) {
        const p = pendingPartial;
        pendingPartial = "";
        // 半标记之后若是闭合帧的前半，继续等；否则整个挂起片段按泄漏吞掉
        // （真实流里 `<|DS` 之后再无 `<|DSML|` 闭合的情况只出现在泄漏帧中）
        suppressedBytes += Buffer.byteLength(p);
        if (DSML_PARTIAL_CLOSE.some((pre) => text.startsWith(pre))) {
          pendingPartial = text;
          return "";
        }
        const joined = p + text;
        if (DSML_OPEN_RE.test(joined)) {
          leaked = true;
          suppressDepth = 1;
          suppressedBytes += Buffer.byteLength(joined);
          return "";
        }
        // 拼出来不是 DSML：原文返还（误留半标记的正常 `<` 文本）
        return joined;
      }
      for (const pre of DSML_PARTIAL_PREFIXES) {
        if (text.endsWith(pre)) {
          pendingPartial = pre;
          return text.slice(0, -pre.length);
        }
      }
      return text;
    }
    // 命中完整开标记：若此前有半标记挂起，一并吞掉（前缀是它的一部分）
    if (pendingPartial) {
      suppressedBytes += Buffer.byteLength(pendingPartial);
      pendingPartial = "";
    }
    // DSML 帧从不承载用户可读正文，吞到流结束或闭合标记——
    // 比逐帧配对更稳（转换器失效时闭合也可能丢）。
    leaked = true;
    suppressDepth = 1;
    suppressedBytes += Buffer.byteLength(text);
    return "";
  }

  // 半标记挂起缓冲（scrubContent 的跨 chunk 状态）
  let pendingPartial = "";

  return {
    /** 喂入一个上游 chunk（文本），返回改写后的文本。 */
    push(chunkText) {
      if (
        suppressDepth === 0 &&
        !pendingPartial &&
        !DSML_OPEN_RE.test(String(chunkText)) &&
        !DSML_PARTIAL_PREFIXES.some((pre) => String(chunkText).includes(pre))
      ) {
        // 快路径：无泄漏迹象，原样返回（保持字节透明）
        return chunkText;
      }
      const joined = carry + chunkText;
      carry = "";
      // SSE 帧级处理：逐 data: 行解析 delta.content 并改写
      const lines = joined.split("\n");
      const outLines = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith("data:") && !trimmed.includes("[DONE]")) {
          const payload = trimmed.slice(5).trim();
          try {
            const obj = JSON.parse(payload);
            const choice = obj?.choices?.[0];
            if (choice?.delta && typeof choice.delta.content === "string") {
              const scrubbed = scrubContent(choice.delta.content);
              if (scrubbed !== choice.delta.content) {
                choice.delta.content = scrubbed;
                // content 空了且无其它字段：整帧照发（保持 SSE 节奏），客户端无感
                outLines.push("data: " + JSON.stringify(obj));
                continue;
              }
            }
          } catch {
            // 非 JSON 帧（异常流）：原文透传，不做 DSML 处理
          }
        }
        outLines.push(line);
      }
      return outLines.join("\n");
    },

    /** 流结束时的残留冲刷。 */
    flush() {
      let out = "";
      if (carry) {
        out += carry;
        carry = "";
      }
      if (pendingPartial) {
        // 流结束还挂着半标记：按泄漏吞掉（半标记永不属于正常正文）
        suppressedBytes += Buffer.byteLength(pendingPartial);
        if (!suppressDepth) leaked = true;
        pendingPartial = "";
      }
      return out;
    },

    /** 观测汇总。leaked=true 时调用方应写一条 system-log。 */
    summary() {
      return { leaked, suppressedBytes };
    },
  };
}

/** 非流式聚合体兜底：对聚合后的 message.content 做同样的识别与置空。
 *  返回 { content, leaked }；leaked 时调用方决定是否记日志。 */
export function scrubDsmlFromContent(content) {
  if (typeof content !== "string" || !content || !DSML_OPEN_RE.test(content)) {
    return { content, leaked: false };
  }
  return { content: "", leaked: true };
}
