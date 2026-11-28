import { randomUUID } from "node:crypto";

/**
 * OpenAI Chat Completions ↔ OpenAI Responses 桥。
 *
 * CPA 已适配的渠道里有三个上游是 Responses 协议（不是 chat/completions）：
 *   · Codex  —— https://chatgpt.com/backend-api/codex/responses
 *   · Grok   —— https://api.x.ai/v1/responses
 *   · Muse   —— https://api.meta.ai/v1/responses
 * 网关的内部统一形状是 OpenAI chat，因此两个方向都要翻：
 *   · 请求侧 openAIToResponsesBody：messages/tools → instructions/input/tools
 *   · 响应侧 responsesSseToOpenAI：Responses SSE → chat.completion.chunk SSE
 *
 * 转换只做「语义保真」，不做 CPA 那套思考回放/签名重灌（那是给 CLI 客户端
 * 连续会话用的）；对通用 API 客户端，把文本/工具调用/用量翻对就够。
 */

/** OpenAI chat 请求体 → Responses 请求体。 */
export function openAIToResponsesBody(chatBody) {
  const messages = Array.isArray(chatBody?.messages) ? chatBody.messages : [];
  const instructions = [];
  const input = [];

  for (const message of messages) {
    const role = message?.role;
    if (role === "system" || role === "developer") {
      const text = flattenText(message?.content);
      if (text) instructions.push(text);
      continue;
    }
    if (role === "assistant") {
      const text = flattenText(message?.content);
      if (text) {
        input.push({ role: "assistant", content: [{ type: "output_text", text }] });
      }
      for (const call of Array.isArray(message?.tool_calls) ? message.tool_calls : []) {
        if (call?.type !== "function" && !call?.function) continue;
        input.push({
          type: "function_call",
          call_id: String(call.id || `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`),
          name: String(call.function?.name || call.name || ""),
          arguments: String(call.function?.arguments ?? call.arguments ?? "{}"),
        });
      }
      continue;
    }
    if (role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: String(message.tool_call_id || ""),
        output: flattenText(message?.content) || "",
      });
      continue;
    }
    // user（含多模态 parts）
    const content = message?.content;
    if (typeof content === "string") {
      if (content) input.push({ role: "user", content: [{ type: "input_text", text: content }] });
      continue;
    }
    if (Array.isArray(content)) {
      const parts = [];
      for (const part of content) {
        if (part?.type === "text" && part.text) parts.push({ type: "input_text", text: part.text });
        else if (part?.type === "image_url" && part.image_url?.url) {
          parts.push({ type: "input_image", image_url: part.image_url.url });
        }
      }
      if (parts.length) input.push({ role: "user", content: parts });
    }
  }

  const body = {
    model: String(chatBody?.model || ""),
    input,
    stream: true,
    store: false,
  };
  if (instructions.length) body.instructions = instructions.join("\n\n");

  // 工具：chat 的 {type:"function",function:{...}} 拍平成 Responses 的扁形状
  const tools = [];
  for (const tool of Array.isArray(chatBody?.tools) ? chatBody.tools : []) {
    const fn = tool?.type === "function" ? tool.function || tool : null;
    if (!fn?.name) continue;
    tools.push({
      type: "function",
      name: String(fn.name),
      ...(fn.description ? { description: String(fn.description) } : {}),
      ...(fn.parameters ? { parameters: fn.parameters } : { parameters: { type: "object", properties: {} } }),
    });
  }
  if (tools.length) {
    body.tools = tools;
    const choice = chatBody?.tool_choice;
    if (choice === "auto" || choice === "none" || choice === "required") body.tool_choice = choice;
    else if (choice?.function?.name) body.tool_choice = { type: "function", name: String(choice.function.name) };
    if (chatBody?.parallel_tool_calls !== undefined) body.parallel_tool_calls = Boolean(chatBody.parallel_tool_calls);
  }

  if (chatBody?.temperature !== undefined && chatBody?.temperature !== null) body.temperature = chatBody.temperature;
  if (chatBody?.top_p !== undefined && chatBody?.top_p !== null) body.top_p = chatBody.top_p;
  const maxTokens = chatBody?.max_completion_tokens ?? chatBody?.max_tokens;
  if (maxTokens) body.max_output_tokens = Number(maxTokens);
  const effort = chatBody?.reasoning_effort;
  if (typeof effort === "string" && effort) body.reasoning = { effort };

  return body;
}

function flattenText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((p) => p?.type === "text" && p.text).map((p) => p.text).join("\n");
  }
  return "";
}

/**
 * Responses SSE → OpenAI chat SSE。
 *
 * 关键事件（data.type 或 event: 行，两者都认）：
 *   response.output_text.delta            → content 增量
 *   response.reasoning_text.delta         → reasoning_content 增量
 *     / response.reasoning_summary_text.delta
 *   response.output_item.added (function_call) → 开新工具调用
 *   response.function_call_arguments.delta     → 工具参数增量
 *   response.completed / response.incomplete   → finish + usage
 *   response.failed / error                    → 以错误文案收尾
 */
export function responsesSseToOpenAI(resBody, modelId) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta, finish = null, usage = null) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: String(modelId || ""),
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    })}\n\n`;

  // 工具调用状态：item_id → { callId, name, args, index }
  const toolCalls = new Map();
  let toolSeq = 0;
  let sawToolCall = false;
  let announcedRole = false;

  const reader = resBody.getReader();
  let cancelled = false;
  const stream = new ReadableStream({
    async start(controller) {
      let buffer = "";
      let finished = false;
      const emit = (text) => {
        if (!cancelled) controller.enqueue(encoder.encode(text));
      };
      const ensureRole = () => {
        if (!announcedRole) {
          announcedRole = true;
          emit(chunk({ role: "assistant", content: "" }));
        }
      };
      const finishNow = (reason, usage) => {
        if (finished || cancelled) return;
        finished = true;
        ensureRole();
        emit(chunk({}, reason || (sawToolCall ? "tool_calls" : "stop"), usage || undefined));
        emit("data: [DONE]\n\n");
      };

      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done || cancelled) break;
          buffer += decoder.decode(value, { stream: true });
          let index;
          while ((index = buffer.indexOf("\n\n")) >= 0) {
            const rawEvent = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            const dataLine = rawEvent
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim())
              .join("");
            if (!dataLine || dataLine === "[DONE]") continue;
            let event;
            try {
              event = JSON.parse(dataLine);
            } catch {
              continue;
            }
            const type = String(event?.type || "").replace(/^event:\s*/i, "") || readEventName(rawEvent);
            switch (type) {
              case "response.output_text.delta": {
                if (event?.delta) {
                  ensureRole();
                  emit(chunk({ content: String(event.delta) }));
                }
                break;
              }
              case "response.reasoning_text.delta":
              case "response.reasoning_summary_text.delta":
              case "response.reasoning_summary_part.delta": {
                if (event?.delta) {
                  ensureRole();
                  emit(chunk({ reasoning_content: String(event.delta) }));
                }
                break;
              }
              case "response.output_item.added": {
                const item = event?.item;
                if (item?.type === "function_call") {
                  sawToolCall = true;
                  const callId = String(item.id || `item_${toolSeq}`);
                  toolCalls.set(callId, {
                    callId: String(item.call_id || item.id || `call_${toolSeq}`),
                    name: String(item.name || ""),
                    args: String(item.arguments || ""),
                    index: toolSeq,
                  });
                  toolSeq += 1;
                  ensureRole();
                  emit(chunk({
                    tool_calls: [{
                      index: toolCalls.get(callId).index,
                      id: toolCalls.get(callId).callId,
                      type: "function",
                      function: { name: toolCalls.get(callId).name, arguments: "" },
                    }],
                  }));
                }
                break;
              }
              case "response.function_call_arguments.delta": {
                const key = String(event?.item_id ?? event?.output_index ?? "");
                const state = toolCalls.get(key) || [...toolCalls.values()].find((t) => String(t.index) === key);
                if (state && event?.delta) {
                  state.args += String(event.delta);
                  emit(chunk({
                    tool_calls: [{ index: state.index, function: { arguments: String(event.delta) } }],
                  }));
                }
                break;
              }
              case "response.completed":
              case "response.incomplete": {
                const usage = normalizeResponsesUsage(event?.response?.usage);
                finishNow(event?.type === "response.incomplete" ? "length" : null, usage);
                break;
              }
              case "response.failed": {
                const message = event?.response?.error?.message || "上游返回 response.failed";
                ensureRole();
                emit(chunk({ content: `\n[上游错误] ${message}` }, "stop"));
                finishNow(null);
                break;
              }
              case "error": {
                const message = event?.message || event?.error?.message || "上游流错误";
                ensureRole();
                emit(chunk({ content: `\n[上游错误] ${message}` }, "stop"));
                finishNow(null);
                break;
              }
              default:
                break;
            }
            if (finished) break;
          }
          if (finished) break;
        }
        finishNow(null);
      } catch (err) {
        if (!cancelled) {
          ensureRole();
          emit(chunk({ content: `\n[流错误] ${err.message}` }, "stop"));
          finishNow(null);
        }
      } finally {
        reader.cancel().catch(() => {});
        if (!cancelled) {
          try { controller.close(); } catch {}
        }
      }
    },
    cancel(reason) {
      cancelled = true;
      return reader.cancel(reason).catch(() => {});
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function readEventName(rawEvent) {
  for (const line of rawEvent.split("\n")) {
    if (line.startsWith("event:")) return line.slice(6).trim();
  }
  return "";
}

/** Responses usage → OpenAI usage 形状。 */
function normalizeResponsesUsage(usage) {
  if (!usage) return undefined;
  const input = Number(usage.input_tokens ?? usage.prompt_tokens) || 0;
  const output = Number(usage.output_tokens ?? usage.completion_tokens) || 0;
  const cached = Number(usage.input_tokens_details?.cached_tokens) || 0;
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
  };
}
