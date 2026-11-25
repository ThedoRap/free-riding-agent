/**
 * Amazon Quick 聊天适配：OpenAI Chat 请求 ⇄ Quick 回合。
 *
 * ── 移植来源
 *   消息转换：参考 quick2api internal/prompt/convert.go:159-471（Convert 的无工具路径
 *   与 repackMessagesForTranscript）、content 抽取 :64-110。
 *   响应行为：internal/server/openai.go 的 serveSSE :820-1104 与 serveNonStreaming
 *   :1106-1250（delta.content / delta.reasoning_content / finish_reason / usage /
 *   空回答判定），usage 归一 :782-820（toOpenAIUsage）。
 *   错误 → 状态码：本仓 gateway/upstream.js 对 special 通道的分支语义（见下）。
 *
 * ── 外层形状跟本仓，不跟参考实现
 *   参考实现自己就是 HTTP server（直接写 ResponseWriter）。本仓的适配器只返回
 *   一个 `Response`，由 gateway/upstream.js 交给 inbound-server / messages-server，
 *   再经 protocol/anthropic.js 转成 Anthropic 形态。因此这里**统一**输出 OpenAI
 *   chat.completion(.chunk) 形状：Anthropic 入站由转换层消费，用量统计读 usage。
 *
 * ── 错误 → HTTP 状态（先看 upstream.js 的语义再定）
 *   · auth_error（ExpiredToken/UnauthorizedAccess/AccessDenied…）→ 401：
 *     upstream.js 的 401 分支会「强制续期 + 同账号重试一次」，失败才换号。
 *   · rate_limited → 429（不带额度标记）：按 retry-after（缺省 60s）冷却该号。
 *   · usage_blocked → 429 + x-gateway-quota-exhausted 标记：upstream.js 的
 *     isQuotaExhaustion429 认这个头，冷却到该号额度重置时刻。
 *   · guardrail_blocked / frame_too_large → 400 + x-refused：upstream.js 的
 *     refused 分支直接抛错、不换号不重试（重试没有意义，且换号只会让下一个号
 *     也吃同一份内容）。
 *   · delivery_failure / service_overloaded / stream_interrupted / 超时 → 502：
 *     5xx 分支冷却 60s 并换下一个号。
 *   · 客户端主动断开 → 499（upstream.js 对 499 不换号）。
 *
 * ── 本批明确不支持（返回 400 + 稳定 error code，不静默忽略）
 *   · tools / tool_choice / functions / function_call（工具文本协议后续批次）
 *   · 图片等内容块（附件投递后续批次）
 *   · response_format、stop（过滤与 JSON 模式后续批次；静默忽略会让客户端
 *     以为拿到了 JSON / 以为输出会在 stop 处截断）
 */

import { randomUUID } from "node:crypto";
import { logInfo, logWarn } from "./logbuf.js";
import { executeQuickTurn, DEFAULT_SURFACE_TYPE, WsTransportError } from "./amazonquick.js";
import {
  resolveAmazonQuickModel,
  quickReasoningEffort,
} from "../models/amazonquick.js";
import { markQuotaExhausted } from "./quota-marker.js";

/** 稳定错误码（客户端/日志据此识别，不随文案变化）。 */
export const AMQ_ERROR_CODES = Object.freeze({
  tools: "amazonquick_tools_unsupported",
  image: "amazonquick_image_unsupported",
  responseFormat: "amazonquick_response_format_unsupported",
  stop: "amazonquick_stop_unsupported",
  invalidJson: "invalid_request",
  accountIncomplete: "account_incomplete",
  noModel: "model_not_found",
  guardrail: "content_filter",
  frameTooLarge: "frame_too_large",
});

const NO_TOOL_DIRECTIVE =
  "[Direct API Mode] Respond directly as the assistant defined below. Do NOT invoke any built-in AWS Quick workspace, file, code, browser, memory, search, or connector tools; reply directly with text only.";

/* ══════════════════════════════════════════════════════════════
 * 消息转换（纯函数，单测覆盖）
 * ══════════════════════════════════════════════════════════════ */

/**
 * 抽取一条消息的文本与图片（参考 convert.go:64-110）。
 *
 * image_url / input_image / image 三类块都会被识别出来 —— 本批不支持附件，
 * 调用方据此返回 400（而不是静默丢弃，那会让模型「看不见图」却照常作答）。
 *
 * @returns {{text:string, images:number}} images = 图片块个数
 */
export function extractMessageContent(rawContent) {
  if (rawContent === undefined || rawContent === null) return { text: "", images: 0 };
  if (typeof rawContent === "string") return { text: rawContent, images: 0 };
  if (!Array.isArray(rawContent)) return { text: String(rawContent).trim(), images: 0 };
  const texts = [];
  let images = 0;
  for (const part of rawContent) {
    if (!part || typeof part !== "object") continue;
    switch (String(part.type || "")) {
      case "text":
      case "input_text":
      case "output_text":
        if (typeof part.text === "string" && part.text) texts.push(part.text);
        break;
      case "image_url":
      case "input_image":
      case "image":
        images += 1;
        break;
      default:
        break;
    }
  }
  return { text: texts.join("\n"), images };
}

/** Go 的 %q 在纯 ASCII/常见转义下的等价写法（名字里出现引号时两边的转义一致）。 */
function goQuote(value) {
  return JSON.stringify(String(value ?? ""));
}

/**
 * 把 role:tool 结果排回它触发的 assistant.tool_calls 之后（参考 convert.go:410-471）。
 *
 * 为什么需要：并行工具结果之间常夹着 developer/system 通知（图片缩放说明等），
 * 原序渲染会让模型看到「结果 A → 通知 → 结果 B」，误以为这条通知也属于 A。
 */
export function repackMessagesForTranscript(messages) {
  if (!Array.isArray(messages) || messages.length < 3) return messages || [];
  const out = [];
  let changed = false;
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    const role = String(msg?.role || "").trim().toLowerCase();
    const toolCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
    if (role !== "assistant" || toolCalls.length === 0) {
      out.push(msg);
      i += 1;
      continue;
    }
    const want = new Set();
    for (const tc of toolCalls) {
      if (tc?.id) want.add(tc.id);
    }
    out.push(msg);
    i += 1;
    if (want.size === 0) continue;
    const results = [];
    const between = [];
    let sawNonTool = false;
    while (i < messages.length) {
      const nextRole = String(messages[i]?.role || "").trim().toLowerCase();
      if (nextRole === "tool") {
        if (!want.has(messages[i]?.tool_call_id)) break;
        results.push(messages[i]);
        if (sawNonTool) changed = true;
        i += 1;
        continue;
      }
      if (results.length === 0) break;
      if (nextRole === "assistant" && Array.isArray(messages[i]?.tool_calls) && messages[i].tool_calls.length > 0) break;
      between.push(messages[i]);
      sawNonTool = true;
      i += 1;
    }
    out.push(...results, ...between);
  }
  return changed ? out : messages;
}

/** tool_call 的 arguments 字段：字符串就原样，对象就序列化（参考 ToolCallFunction.UnmarshalJSON）。 */
function renderToolArguments(args) {
  if (typeof args === "string") return args;
  return args === null ? "" : JSON.stringify(args);
}

/**
 * OpenAI messages → Quick 的 custom_prompt + text（参考 convert.go:159-407 的无工具路径）。
 *
 * @param {Array} messages
 * @returns {{customPrompt:string, text:string}}
 * @throws {Error & {code:string}} 结构不合法（没有 messages / 图片块）
 */
export function convertMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    const err = new Error("messages 不能为空");
    err.code = AMQ_ERROR_CODES.invalidJson;
    throw err;
  }

  // ① 前导 system/developer 折进 custom_prompt（convert.go:179-195）
  const leadingSystems = [];
  let idx = 0;
  while (idx < messages.length) {
    const role = String(messages[idx]?.role || "").trim().toLowerCase();
    if (role !== "system" && role !== "developer") break;
    const { text } = extractMessageContent(messages[idx]?.content);
    if (text.trim()) leadingSystems.push(text);
    idx += 1;
  }
  const rest = repackMessagesForTranscript(messages.slice(idx));

  // 图片块：本批不支持，明确报错（见文件头）
  for (const msg of messages) {
    if (extractMessageContent(msg?.content).images > 0) {
      const err = new Error("Amazon Quick 渠道本批暂不支持图片内容（image_url / image 块）；请改用纯文本请求");
      err.code = AMQ_ERROR_CODES.image;
      throw err;
    }
  }

  // ② custom_prompt：无工具模式下只有一条固定指令 + 前导 system（convert.go:211-221）
  const cpParts = [NO_TOOL_DIRECTIVE];
  if (leadingSystems.length > 0) cpParts.push(leadingSystems.join("\n\n"));
  const customPrompt = cpParts.join("\n\n");

  // ③ 单条 user 且无工具调用：原样作为 text（convert.go:257-274）
  const only = rest.length === 1 ? rest[0] : null;
  const onlyHasToolCalls = Array.isArray(only?.tool_calls) && only.tool_calls.length > 0;
  if (only && String(only.role || "").toLowerCase() === "user" && !onlyHasToolCalls && only.function_call == null) {
    let { text } = extractMessageContent(only.content);
    if (!text.trim()) text = "Continue.";
    return { customPrompt, text };
  }

  // ④ 多轮 / 预填 / 工具结果：拼成 transcript（convert.go:275-395）
  const toolCallIdToName = new Map();
  for (const msg of rest) {
    if (String(msg?.role || "").trim().toLowerCase() !== "assistant") continue;
    for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
      const name = String(tc?.function?.name || "").trim();
      if (tc?.id && name) toolCallIdToName.set(tc.id, name);
    }
  }

  const lines = [];
  lines.push("Below is the full conversation transcript so far. Respond ONLY as the assistant for the next turn without echoing wrapper tags.");
  lines.push("");
  lines.push("<conversation>");
  for (const msg of rest) {
    const role = String(msg?.role || "").trim().toLowerCase();
    const { text } = extractMessageContent(msg?.content);
    const name = String(msg?.name || "");
    switch (role) {
      case "system":
      case "developer":
        lines.push("<system_note>");
        lines.push(text);
        lines.push("</system_note>");
        break;
      case "user":
        lines.push(name ? `<turn role="user" name=${goQuote(name)}>` : '<turn role="user">');
        lines.push(text);
        lines.push("</turn>");
        break;
      case "assistant": {
        lines.push(name ? `<turn role="assistant" name=${goQuote(name)}>` : '<turn role="assistant">');
        if (text) {
          lines.push(text);
        }
        for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
          const fnName = String(tc?.function?.name || "").trim();
          if (!fnName) continue;
          const call = { id: tc.id || "", name: fnName, arguments: renderToolArguments(tc.function?.arguments) };
          lines.push("<quick_tool_call>");
          lines.push(JSON.stringify(call));
          lines.push("</quick_tool_call>");
        }
        if (msg.function_call && String(msg.function_call.name || "").trim()) {
          const call = {
            name: String(msg.function_call.name).trim(),
            arguments: renderToolArguments(msg.function_call.arguments),
          };
          lines.push("<quick_tool_call>");
          lines.push(JSON.stringify(call));
          lines.push("</quick_tool_call>");
        }
        lines.push("</turn>");
        break;
      }
      case "tool":
      case "function": {
        let fnName = String(msg?.name || "").trim();
        const callId = String(msg?.tool_call_id || "");
        if (!fnName && callId) fnName = toolCallIdToName.get(callId) || "";
        if (callId && fnName) lines.push(`<tool_result tool_call_id=${goQuote(callId)} name=${goQuote(fnName)}>`);
        else if (callId) lines.push(`<tool_result tool_call_id=${goQuote(callId)}>`);
        else if (fnName) lines.push(`<tool_result name=${goQuote(fnName)}>`);
        else lines.push("<tool_result>");
        lines.push(text);
        lines.push("</tool_result>");
        break;
      }
      default:
        lines.push(`<turn role=${goQuote(role)}>`);
        lines.push(text);
        lines.push("</turn>");
        break;
    }
  }
  lines.push("</conversation>");

  const last = rest[rest.length - 1];
  const lastIsAssistantPrefill = last
    && String(last.role || "").toLowerCase() === "assistant"
    && !(Array.isArray(last.tool_calls) && last.tool_calls.length > 0)
    && last.function_call == null;
  if (lastIsAssistantPrefill) {
    lines.push("");
    lines.push("Continue seamlessly from the end of the final assistant turn above. Do NOT repeat text already written in that final assistant turn, and do NOT wrap your reply in <turn> tags.");
  } else {
    lines.push("");
    lines.push("Respond now as the assistant. Do NOT wrap your reply in <turn> tags.");
  }

  return { customPrompt, text: lines.join("\n") };
}

/* ══════════════════════════════════════════════════════════════
 * usage / 错误映射
 * ══════════════════════════════════════════════════════════════ */

/**
 * Quick TurnUsage → OpenAI usage（参考 openai.go:782-820，逐字算法）。
 *
 * prompt = input + cache_read + cache_write；若上游三项都是 0 但 total > output，
 * 用 total - output 反推。缓存读取量同时写三个常见字段（OpenAI / Anthropic /
 * DeepSeek 口径），本仓 cache-usage.js 与 protocol/anthropic.js 都认。
 */
export function toOpenAIUsage(usage) {
  if (!usage) return null;
  const input = Number(usage.input_tokens) || 0;
  const output = Number(usage.output_tokens) || 0;
  const cacheRead = Number(usage.cache_read_tokens) || 0;
  const cacheWrite = Number(usage.cache_write_tokens) || 0;
  const total = Number(usage.total_tokens) || 0;
  let promptTokens = input + cacheRead + cacheWrite;
  if (promptTokens === 0 && total > output) promptTokens = total - output;
  const out = {
    prompt_tokens: promptTokens,
    completion_tokens: output,
    total_tokens: promptTokens + output,
  };
  if (cacheRead > 0) {
    out.prompt_tokens_details = { cached_tokens: cacheRead };
    out.cache_read_input_tokens = cacheRead;
    out.prompt_cache_hit_tokens = cacheRead;
  }
  if (cacheWrite > 0) out.cache_creation_input_tokens = cacheWrite;
  return out;
}

function jsonError(status, code, message, headers = {}) {
  return new Response(JSON.stringify({ error: { type: "api_error", code, message } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

/**
 * 回合错误事件 → HTTP 响应（状态语义见文件头）。
 *
 * 判据用 `event.kind` 而不是 `errorCode`：归一函数（staging.go:597-626）只在
 * code 为空时才把 usage/throttle 类错误改写成规范 code，非空时保留上游原文
 * （例如 usage_limit / ThrottlingException）。按 kind 分流才不会因为上游用了
 * 别的同义词而落进 502 换号分支。
 *
 * @param {object|null} error runQuickTurn 的错误事件（null = 空回答）
 * @param {{emitted:boolean, usage:object|null}} ctx
 */
export function quickErrorResponse(error, { emitted = false } = {}) {
  if (!error) {
    return jsonError(502, "empty_stream", "Amazon Quick 上游没有输出任何内容");
  }
  const kind = error.kind || "error";
  const code = error.errorCode || "upstream_error";
  const message = error.errorMsg || `Amazon Quick 上游错误（${code}）`;
  switch (kind) {
    case "usage_blocked":
      // 额度类：429 + 额度标记（upstream.js 会冷却到该号额度重置时刻）
      return markQuotaExhausted(jsonError(429, "upstream_quota", message));
    case "rate_limited":
      return jsonError(429, "upstream_rate_limited", message);
    case "guardrail_blocked":
      // 内容拦截：别换号（下一个号也会拦同一份内容）
      return jsonError(400, AMQ_ERROR_CODES.guardrail, message, { "x-refused": "guardrail_blocked" });
    default:
      break;
  }
  switch (code) {
    case "auth_error":
      return jsonError(401, "upstream_auth", `Amazon Quick 账号鉴权失败：${message}`);
    case "frame_too_large":
      // 请求体级别确定性失败：别换号
      return jsonError(400, AMQ_ERROR_CODES.frameTooLarge, message, { "x-refused": "frame_too_large" });
    case "context_overflow":
      return jsonError(400, "context_length_exceeded", message);
    case "context_canceled":
      return jsonError(499, "client_closed", emitted ? "客户端已断开" : "请求已取消");
    case "stream_idle_timeout":
      return jsonError(504, code, message);
    case "stream_closed":
    case "delivery_failure":
    default:
      // 可重试类与其余未知错误：502（upstream.js 的 5xx 分支会冷却并换号）
      return jsonError(502, code, message);
  }
}

/* ══════════════════════════════════════════════════════════════
 * 入口
 * ══════════════════════════════════════════════════════════════ */

function sseChunk({ id, created, model, delta, finishReason = null, usage = null, choices }) {
  const payload = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: choices || [{ index: 0, delta: delta || {}, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** 心跳注释：等待上游期间每 15s 一次（参考 config.go SSEKeepAliveSec 默认 15）。 */
const SSE_KEEPALIVE_MS = 15_000;

/**
 * 调用 Amazon Quick 并返回 OpenAI 兼容响应（流式 / 非流式）。
 *
 * @param {object} p
 * @param {string} p.token 账号 access token
 * @param {Buffer|string} p.bodyBuffer 入站请求体（OpenAI 形状，已剥内部承载字段）
 * @param {string} p.modelId 渠道侧模型 id（调用方已按本仓目录解析）
 * @param {object} [p.meta] 账号 meta：tenantUrl / surfaceType
 * @param {object|null} [p.account] 本仓账号记录（WS 出网要读 relayId）
 * @param {AbortSignal} [p.signal]
 * @param {Buffer|string|null} [p.rawBodyBuffer] 剥离前的原始入站体：Anthropic 形
 *   入站的 thinking.budget_tokens 只在这里（x_anthropic_thinking），
 *   剥离后被抹成 `{type:"enabled"}`。只用于 effort 解析。
 * @param {(args:object)=>Promise<object>} [p.openSocket] 单测注入的 WS 拨号实现
 */
export async function callAmazonQuickChat({
  token, bodyBuffer, modelId, meta = {}, account = null, signal, openSocket = null, rawBodyBuffer = null,
}) {
  let body;
  try {
    body = JSON.parse(typeof bodyBuffer === "string" ? bodyBuffer : Buffer.from(bodyBuffer || "").toString("utf8"));
  } catch {
    return jsonError(400, AMQ_ERROR_CODES.invalidJson, "请求体不是合法 JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonError(400, AMQ_ERROR_CODES.invalidJson, "请求体必须是 JSON 对象");
  }

  const tenantUrl = String(meta.tenantUrl || "").trim();
  if (!tenantUrl) {
    return jsonError(401, AMQ_ERROR_CODES.accountIncomplete, "该 Amazon Quick 账号缺少 tenant_url（meta.tenantUrl），请补齐账号信息");
  }
  if (!token) {
    return jsonError(401, AMQ_ERROR_CODES.accountIncomplete, "该 Amazon Quick 账号缺少 access token，请补齐账号信息");
  }

  // ── 本批不支持的能力：明确 400（不静默忽略）
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const functions = Array.isArray(body.functions) ? body.functions : [];
  if (tools.length > 0 || functions.length > 0
    || (body.tool_choice !== undefined && body.tool_choice !== null)
    || (body.function_call !== undefined && body.function_call !== null)) {
    return jsonError(400, AMQ_ERROR_CODES.tools,
      "Amazon Quick 渠道本批暂不支持工具调用（tools / tool_choice / functions / function_call）；请移除这些参数后重试。静默忽略会让客户端误以为模型可以选择调用工具。");
  }
  if (body.response_format && body.response_format.type && body.response_format.type !== "text") {
    return jsonError(400, AMQ_ERROR_CODES.responseFormat,
      `Amazon Quick 渠道本批暂不支持 response_format（${body.response_format.type}）；请改用提示词约束输出格式。`);
  }
  const stops = Array.isArray(body.stop) ? body.stop.filter((s) => typeof s === "string" && s) : (typeof body.stop === "string" && body.stop ? [body.stop] : []);
  if (stops.length > 0) {
    return jsonError(400, AMQ_ERROR_CODES.stop,
      "Amazon Quick 渠道本批暂不支持 stop 停止序列；请改用提示词约束输出，或移除 stop 参数。");
  }

  // ── 模型 / 思考强度
  const reasoningRaw = quickReasoningEffort(body, rawBodyBuffer);
  const target = resolveAmazonQuickModel(modelId || body.model, reasoningRaw);
  if (!target) {
    return jsonError(404, AMQ_ERROR_CODES.noModel, `Amazon Quick 不认识的模型：${modelId || body.model}`);
  }

  // ── 消息 → custom_prompt + text
  let converted;
  try {
    converted = convertMessages(body.messages);
  } catch (err) {
    if (err?.code === AMQ_ERROR_CODES.image) return jsonError(400, AMQ_ERROR_CODES.image, err.message);
    return jsonError(400, err?.code || AMQ_ERROR_CODES.invalidJson, err?.message || "请求体不合法");
  }

  const surfaceType = String(meta.surfaceType || "").trim() || DEFAULT_SURFACE_TYPE;
  const wantsStream = body.stream === true;
  const includeUsage = body.stream_options?.include_usage === true;
  const outModel = String(body.model || modelId || target.canonicalId);
  const chatId = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);

  logInfo("amazonquick",
    `回合开始 model=${target.canonicalId} agent_mode=${target.agentMode} effort=${target.thinkingEffort}`
    + ` stream=${wantsStream} text=${converted.text.length}B cp=${converted.customPrompt.length}B`);

  const turnArgs = {
    tenantUrl,
    accessToken: token,
    surfaceType,
    agentMode: target.agentMode,
    thinkingEffort: target.thinkingEffort,
    customPrompt: converted.customPrompt,
    text: converted.text,
    account,
    signal: signal || null,
    openSocket,
  };

  if (!wantsStream) {
    const result = await executeQuickTurn(turnArgs).catch((err) => ({ fatal: err }));
    if (result.fatal) return fatalTransportResponse(result.fatal);
    if (result.error) {
      return quickErrorResponse(result.error, { emitted: false });
    }
    const content = String(result.text || "");
    if (!content && !(result.usage && result.usage.output_tokens > 0)) {
      return quickErrorResponse(null, { emitted: false });
    }
    const usage = toOpenAIUsage(result.usage);
    const payload = {
      id: chatId,
      object: "chat.completion",
      created,
      model: outModel,
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content,
          refusal: null,
          // 参考 openai.go:1253：思考内容挂在 reasoning_content（OpenAI 兼容惯例）
          ...(result.reasoningText ? { reasoning_content: result.reasoningText } : {}),
        },
        logprobs: null,
        finish_reason: "stop",
      }],
      ...(usage ? { usage } : {}),
    };
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }

  // ── 流式：增量直发（Quick 本身就是增量协议，没有对账问题）
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const state = {
    emitted: false,
    roleSent: false,
    usage: null,
    closed: false,
    verdict: null,
    resolveVerdict: null,
  };
  const verdict = new Promise((resolve) => { state.resolveVerdict = resolve; });
  const settle = (value) => {
    if (state.verdict) return;
    state.verdict = value;
    state.resolveVerdict(value);
  };

  const write = async (text) => {
    if (state.closed) return;
    try {
      await writer.write(encoder.encode(text));
    } catch {
      state.closed = true;
    }
  };
  const writeDelta = async (delta, finishReason = null) => {
    if (!state.roleSent) {
      state.roleSent = true;
      delta = { role: "assistant", ...delta };
    }
    await write(sseChunk({ id: chatId, created, model: outModel, delta, finishReason }));
  };

  // 等待期心跳：参考实现在首字前每 15s 写 `: keep-alive`（openai.go:975-982）
  let heartbeatTimer = null;
  let verifierTimer = null;
  const stopHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };
  heartbeatTimer = setInterval(() => {
    // 既有输出后仍继续保活（长思考期间客户端也不会判超时）
    void write(": keep-alive\n\n");
  }, SSE_KEEPALIVE_MS);
  if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();

  const emitPromise = (async () => {
    const result = await executeQuickTurn({
      ...turnArgs,
      onEvent: async (ev) => {
        if (ev.kind === "thinking_delta" && ev.text) {
          state.emitted = true;
          settle({ type: "output" });
          await writeDelta({ reasoning_content: ev.text });
          return;
        }
        if (ev.kind === "text_delta" && ev.text) {
          state.emitted = true;
          settle({ type: "output" });
          await writeDelta({ content: ev.text });
          return;
        }
        if (ev.kind === "turn_usage") {
          state.usage = ev.usage || null;
          return;
        }
        if (ev.kind === "tool_start") {
          // 仅调试：上游内置工具被调用（本批自动拒绝审批，不向客户端暴露 tool_calls）
          logInfo("amazonquick", `上游请求内置工具：${ev.toolName || "-"}（已自动拒绝）`);
        }
      },
    }).catch((err) => ({ fatal: err }));

    if (result.fatal) {
      stopHeartbeat();
      settle({ type: "fatal", error: result.fatal });
      return;
    }

    const usage = toOpenAIUsage(state.usage || result.usage);
    if (result.error) {
      stopHeartbeat();
      if (!state.emitted) {
        settle({ type: "error", error: result.error });
        return;
      }
      // 已经有输出：状态码收不回来了，只能走 SSE 错误帧（参考 openai.go:1088-1099）
      await write(`data: ${JSON.stringify({ error: { type: "api_error", code: result.error.errorCode || "upstream_error", message: result.error.errorMsg || "" } })}\n\n`);
      await write("data: [DONE]\n\n");
      state.closed = true;
      try { await writer.close(); } catch { /* 已关闭 */ }
      settle({ type: "done" });
      return;
    }

    if (!state.emitted) {
      stopHeartbeat();
      settle({ type: "empty" });
      return;
    }

    stopHeartbeat();
    if (usage) {
      /**
       * ★ 与本仓其它渠道（capy-chat.js:521-527）一致：usage 挂在收尾帧上**总是**带。
       *   参考实现只在 stream_options.include_usage 时才报 usage，但本仓的 Anthropic
       *   入站转换层（protocol/anthropic.js::OpenAIToAnthropicStream）与用量嗅探
       *   （gateway/inbound-server.js::createUsageSniffer）都从任意帧的 usage 读，
       *   Anthropic 客户端也不会发 include_usage —— 只在 include_usage 时报，
       *   Anthropic 侧就永远拿不到 token 数。
       *   include_usage 时**额外**再发一帧 reference 形态的 usage-only 帧（choices 为空）。
       */
      await write(sseChunk({ id: chatId, created, model: outModel, delta: {}, finishReason: "stop", usage }));
    } else {
      await writeDelta({}, "stop");
    }
    if (includeUsage && usage) {
      // 参考 openai.go:1099-1103：usage 帧只有 usage、choices 为空
      await write(sseChunk({ id: chatId, created, model: outModel, choices: [], usage }));
    }
    await write("data: [DONE]\n\n");
    state.closed = true;
    try { await writer.close(); } catch { /* 已关闭 */ }
    settle({ type: "done" });
  })().catch((err) => {
    // 兜底：任何未预期异常都不能变成 unhandledRejection 把进程打挂。
    stopHeartbeat();
    logWarn("amazonquick", `流式响应写失败：${err?.message || err}`);
    state.closed = true;
    try { void writer.close(); } catch { /* 已关闭 */ }
    settle({ type: "fatal", error: err });
  });

  // 首个判定（首字 / 错误 / 空回答 / 心跳已写）决定 HTTP 状态；15s 后仍无判定时
  // 返回 SSE（此时心跳注释已经写出，无法再改状态码 —— 与参考实现 ensureHeaders 同语义）
  const keepaliveGate = new Promise((resolve) => {
    verifierTimer = setTimeout(() => resolve({ type: "keepalive" }), SSE_KEEPALIVE_MS);
  });
  const decision = await Promise.race([verdict, keepaliveGate]);
  if (verifierTimer) clearTimeout(verifierTimer);

  // 判定为错误/空回答时已经把若干心跳注释写进了 TransformStream（没人读，
  // 客户端拿到的是下面这个错误 Response）。关掉写端释放资源，避免悬挂。
  const discardStream = () => {
    state.closed = true;
    try { void writer.close(); } catch { /* 已关闭 */ }
  };
  if (decision.type === "error") {
    discardStream();
    return quickErrorResponse(decision.error, { emitted: false });
  }
  if (decision.type === "fatal") {
    discardStream();
    return fatalTransportResponse(decision.error);
  }
  if (decision.type === "empty") {
    discardStream();
    return quickErrorResponse(null, { emitted: false });
  }

  // 流式响应已确定：写端由后台任务 emitPromise 继续持有（不 await，让它与读端并行）
  return new Response(readable, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

/** 传输层致命错误（拨号/握手/中继不可用）：502 交编排层换号。 */
function fatalTransportResponse(err) {
  if (err instanceof WsTransportError) {
    // 中继配置问题：换号可能换到另一个号（它可能没绑中继），所以按 502 换号，
    // 但文案要说清是配置问题，不要把用户引到「账号失效」的方向。
    logWarn("amazonquick", `WS 出网不可用：${err.message}`);
    return jsonError(502, "amazonquick_relay_unsupported", err.message);
  }
  const status = Number(err?.status) || 0;
  if (status === 401 || status === 403) {
    return jsonError(401, "upstream_auth", `Amazon Quick WS 握手被拒（HTTP ${status}）：${err?.message || err}`);
  }
  logWarn("amazonquick", `WS 传输失败：${err?.message || err}`);
  return jsonError(502, "amazonquick_transport_error", err?.message || String(err));
}
