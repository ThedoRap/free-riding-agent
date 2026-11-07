/**
 * OpenDesign 上游响应归一化（2026-11-07）。
 *
 * 为什么需要：OpenDesign（amr-link）的 SSE 有两处不符合 OpenAI 规范，且**偶发**：
 *   ① tool_calls[].index 从 **1** 开始（实测：第一个调用是 index:1，第二个 index:2）；
 *   ② 后续增量帧里的 function.name 是 **null**（规范要求省略或字符串）。
 * DSH 等客户端按「index 从 0 起 / 第一个 index 即第 0 槽」累积参数，于是把两次调用的
 * arguments 拼进同一个缓冲，得到 `{"file_path":"a.txt"}{"file_path":"b.txt"}` →
 * 工具层报 "Unexpected non-whitespace character after JSON"。
 *
 * 处理策略：**无条件重写**，不依赖「本次是否触发」。出站前把每一帧的 tool_calls
 * 重新编号为「本响应内 0 起递增」，并删掉 null 的 name/id：
 *   · 用 id 作为映射键（最稳，覆盖 index 跳号 / 换序）；
 *   · 无 id 时用 `idx:<index>` 兜底（覆盖「同一调用跨帧不带 id」的常态）。
 * 这样客户端无论上游怎么发，拿到的都是标准形状。
 */

/** 逐帧流式归一化器。 */
export function createOpenDesignToolCallNormalizer() {
  // 两个映射都要：上游**只在首帧给 id**，后续增量帧只有 index。
  // 只按 id 做键的话，后续帧会被当成新调用、另起一个 slot（正是拼接的根因之一）。
  const slotById = new Map();
  const slotByIndex = new Map();
  let nextSlot = 0;

  const resolveSlot = (tc) => {
    const id = typeof tc.id === "string" && tc.id ? tc.id : "";
    const rawIndex = tc.index;
    // ① 有 id 且见过 → 直接复用
    if (id && slotById.has(id)) {
      const slot = slotById.get(id);
      if (rawIndex !== undefined && rawIndex !== null) slotByIndex.set(String(rawIndex), slot);
      return slot;
    }
    // ② 无 id（或首次见该 id）但原 index 已映射到某 slot → 复用
    if (rawIndex !== undefined && rawIndex !== null && slotByIndex.has(String(rawIndex))) {
      const slot = slotByIndex.get(String(rawIndex));
      if (id) slotById.set(id, slot);
      return slot;
    }
    // ③ 新调用
    const slot = nextSlot++;
    if (id) slotById.set(id, slot);
    if (rawIndex !== undefined && rawIndex !== null) slotByIndex.set(String(rawIndex), slot);
    return slot;
  };

  const normalizeCall = (tc) => {
    if (!tc || typeof tc !== "object") return tc;
    const slot = resolveSlot(tc);
    const out = { ...tc, index: slot };
    // null 字段会覆盖客户端已累积的值（函数名变 null 后有些客户端会另起一个 buffer）
    if (out.id === null || out.id === undefined) delete out.id;
    if (out.type === null || out.type === undefined) delete out.type;
    if (out.function && typeof out.function === "object") {
      const fn = { ...out.function };
      if (fn.name === null || fn.name === undefined) delete fn.name;
      if (fn.arguments === null || fn.arguments === undefined) fn.arguments = fn.arguments ?? "";
      out.function = fn;
    }
    return out;
  };

  return {
    /** 处理一行 SSE；返回改写后的行（非 data 帧原样返回）。 */
    line(line) {
      if (!line.startsWith("data:")) return line;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") return line;
      let obj;
      try {
        obj = JSON.parse(payload);
      } catch {
        return line;
      }
      const tcs = obj?.choices?.[0]?.delta?.tool_calls;
      if (!Array.isArray(tcs) || tcs.length === 0) return line;
      obj.choices[0].delta.tool_calls = tcs.map(normalizeCall);
      return `data: ${JSON.stringify(obj)}`;
    },
    /** 统计（便于日志/测试）。 */
    stats() {
      return { slots: nextSlot };
    },
  };
}

/**
 * 流式归一化：把上游 SSE 流包成新的流，逐行改写 tool_calls。
 * 保留原有 \n / \r\n / 空行结构（SSE 靠空行分帧，不能丢）。
 */
export function normalizeOpenDesignStream(body) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const normalizer = createOpenDesignToolCallNormalizer();
  let buffer = "";
  return body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n")) !== -1) {
          let line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          const hadCr = line.endsWith("\r");
          if (hadCr) line = line.slice(0, -1);
          controller.enqueue(encoder.encode(`${normalizer.line(line)}${hadCr ? "\r" : ""}\n`));
        }
      },
      flush(controller) {
        if (buffer) controller.enqueue(encoder.encode(normalizer.line(buffer)));
      },
    })
  );
}

/**
 * 非流式归一化：一次性 JSON 响应里的 tool_calls 数组（Anthropic 形上游经
 * normalizeAnthropicUpstream 后也是 OpenAI 形，所以这里统一处理）。
 */
export function normalizeOpenDesignJson(json) {
  const tcs = json?.choices?.[0]?.message?.tool_calls;
  if (!Array.isArray(tcs) || tcs.length === 0) return json;
  const normalizer = createOpenDesignToolCallNormalizer();
  // 非流式是完整数组，重编号即可（顺序保持上游原序）
  const rewritten = tcs.map((tc, i) => {
    const out = { ...tc, index: i };
    if (out.id === null || out.id === undefined) delete out.id;
    if (out.function && typeof out.function === "object") {
      const fn = { ...out.function };
      if (fn.name === null || fn.name === undefined) delete fn.name;
      out.function = fn;
    }
    return out;
  });
  return { ...json, choices: [{ ...json.choices[0], message: { ...json.choices[0].message, tool_calls: rewritten } }] };
}

/**
 * 统一入口：给 upstream.js 的 opendesign 分支用。
 * 流式包流，非流式改写 JSON（content-type 不含 text/event-stream 时按 JSON 处理）。
 */
export async function wrapOpenDesignResponse(res) {
  if (!res || !res.body) return res;
  const contentType = String(res.headers.get("content-type") || "");
  if (contentType.includes("application/json")) {
    // 非流式：整包读出来改写再返回新 Response。
    // 不能用「展开 res + 覆盖 json()」——展开会丢 text()/arrayBuffer() 等原型方法，
    // 上游调用方（aggregateSseToNonStream）正好读的是 text()。
    let text;
    try {
      text = await res.text();
    } catch {
      return res;
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      // 不是合法 JSON（错误页等）：原样回填，别吞掉内容
      return new Response(text, { status: res.status, headers: res.headers });
    }
    return new Response(JSON.stringify(normalizeOpenDesignJson(json)), {
      status: res.status,
      headers: res.headers,
    });
  }
  if (!res.ok) return res;
  return new Response(normalizeOpenDesignStream(res.body), {
    status: res.status,
    headers: res.headers,
  });
}
