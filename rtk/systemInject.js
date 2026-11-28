// 共享的 system 提示词注入器：把一段指令追加进最终请求体的 system 消息。
//
// 只有两种形态——OpenAI 形（body.messages / body.instructions）与 Anthropic 形（body.system）。
// 上游依赖的 Gemini / Kiro / Vertex 等分支本网关不产生，故不移植。

const SEP = "\n\n";

/**
 * 按 SEP 分段追加：若该段已整体存在则不再叠加，
 * 保证重试或两个注入器同时启用时天然幂等（不做子串匹配，避免误判）。
 */
function appendSegment(content, prompt) {
  const base = typeof content === "string" ? content : "";
  if (!base) return prompt;
  if (base.split(SEP).includes(prompt)) return base;
  return `${base}${SEP}${prompt}`;
}

/**
 * 把 prompt 注入请求体的 system 位置。
 * @param {object} body 出站请求体（会被原地修改）
 * @param {string} format "anthropic" 走 body.system；其余按 OpenAI 形处理
 * @param {string} prompt 提示词文本
 * @returns {boolean} 是否实际写入
 */
export function injectSystemPrompt(body, format, prompt) {
  if (!body || typeof body !== "object" || !prompt) return false;
  if (format === "anthropic") return injectAnthropicSystem(body, prompt);
  return injectOpenAISystem(body, prompt);
}

/** 数组 parts 的 part 类型随形态而定：Responses 的 input[] 用 input_text，
 * Chat Completions 的 messages[] 只认 text —— 用错会被严格上游判 400。 */
function textPartType(arr, body) {
  return Array.isArray(body.input) && body.input === arr ? "input_text" : "text";
}

/** OpenAI 形：body.instructions（Responses API）或 body.messages 里的 system/developer。 */
function injectOpenAISystem(body, prompt) {
  if (typeof body.instructions === "string") {
    body.instructions = body.instructions ? `${body.instructions}${SEP}${prompt}` : prompt;
    return true;
  }
  const arr = Array.isArray(body.messages) ? body.messages
    : Array.isArray(body.input) ? body.input
    : null;
  if (!arr) return false;

  const idx = arr.findIndex((m) => m && (m.role === "system" || m.role === "developer"));
  if (idx >= 0) {
    const msg = arr[idx];
    if (typeof msg.content === "string") {
      msg.content = appendSegment(msg.content, prompt);
    } else if (Array.isArray(msg.content)) {
      msg.content.push({ type: textPartType(arr, body), text: prompt });
    } else {
      msg.content = prompt;
    }
    return true;
  }
  arr.unshift({ role: "system", content: prompt });
  return true;
}

/** Anthropic 形：body.system 为 string 或 parts 数组。
 * 数组形态优先追加到最后一个带 cache_control 的文本块尾部（保留断点且绝不插到首块 Purge 框架之前）。 */
function injectAnthropicSystem(body, prompt) {
  if (typeof body.system === "string" && body.system.length > 0) {
    body.system = appendSegment(body.system, prompt);
    return true;
  }
  if (Array.isArray(body.system)) {
    let lastCacheIdx = -1;
    for (let i = body.system.length - 1; i >= 0; i--) {
      if (body.system[i]?.cache_control) { lastCacheIdx = i; break; }
    }
    if (lastCacheIdx >= 0) {
      const target = body.system[lastCacheIdx];
      if (target && typeof target.text === "string") {
        target.text = appendSegment(target.text, prompt);
      } else {
        body.system.splice(lastCacheIdx, 0, { type: "text", text: prompt });
      }
      return true;
    }
    body.system.push({ type: "text", text: prompt });
    return true;
  }
  body.system = prompt;
  return true;
}
