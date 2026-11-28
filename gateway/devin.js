import { randomUUID } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import {
  buildGetChatMessageRequest,
  parseDevinFrame,
  readConnectFrame,
  parseConnectTrailer,
  CONNECT_FLAG_END_STREAM,
} from "./devin-wire.js";

/**
 * Devin 适配器。
 *
 * Devin 的推理后端是 Codeium exa 服务（server.codeium.com），走 Connect-RPC
 * protobuf 协议（GET chat message），不是任何 JSON API —— 这是 CPA 全家最重的
 * 一条 wire（devin-wire.js 是它的 JS 移植）。鉴权是登录换来的 session token
 * （devin-session-token$<jwt>），按 `Basic <token>-<token>` 放 Authorization。
 *
 * 请求映射：system → Field 2；user→source 1、assistant→source 2、tool→source 4；
 * 每请求一个新 session（sessionID=cascadeID，turnIndex 0）。
 * 响应帧：文本增量在 Field 3、思考在 Field 9、工具调用增量在 Field 6、
 * usage 在 Field 7、stopReason 10 表示 tool_calls 收尾。
 */

const DEVIN_SERVER = "https://server.codeium.com";
const DEVIN_CHAT_PATH = "/exa.api_server_pb.ApiServerService/GetChatMessage";
const DEVIN_DEFAULT_MODEL = "swe-2";

/** 模型 UID：devin/ 前缀剥掉；带 -high/-max 等档位后缀的直接透传（CPA 同语义）。 */
export function resolveDevinModelUID(modelId) {
  let model = String(modelId || "").trim().replace(/^devin\//i, "");
  if (!model) return DEVIN_DEFAULT_MODEL;
  if (/-high$|-max$|-low$|-none$/i.test(model)) return model;
  // 带 thinking 档位的模型默认 high（与 CPA NormalizeThinkingLevel 的默认一致）
  return `${model}-high`;
}

/** OpenAI messages → Devin prompts（含工具调用/工具结果/images）。 */
export function buildDevinPrompts(messages) {
  const prompts = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = message?.role;
    if (role === "system" || role === "developer") continue; // system 走 Field 2
    if (role === "assistant") {
      const toolCalls = [];
      for (const call of Array.isArray(message?.tool_calls) ? message.tool_calls : []) {
        if (call?.type !== "function" && !call?.function) continue;
        toolCalls.push({
          id: String(call.id || ""),
          name: String(call.function?.name || call.name || ""),
          arguments: String(call.function?.arguments ?? call.arguments ?? "{}"),
        });
      }
      const content = flattenText(message?.content);
      if (content || toolCalls.length) {
        prompts.push({ source: 2, content, toolCalls });
      }
      continue;
    }
    if (role === "tool") {
      prompts.push({
        source: 4,
        content: flattenText(message?.content) || "",
        toolCallID: String(message.tool_call_id || ""),
      });
      continue;
    }
    // user（含图片）
    const images = [];
    if (Array.isArray(message?.content)) {
      for (const part of message.content) {
        const url = part?.type === "image_url" ? part.image_url?.url : "";
        const match = typeof url === "string" ? url.match(/^data:([^;]+);base64,(.+)$/s) : null;
        if (match) images.push({ mimeType: match[1], data: match[2] });
      }
    }
    const content = flattenText(message?.content);
    if (content || images.length) prompts.push({ source: 1, content, images });
  }
  return prompts;
}

function flattenText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((p) => p?.type === "text" && p.text).map((p) => p.text).join("\n");
  }
  return "";
}

/** chat tools → Devin 工具表（parameters 保持 JSON 明文）。 */
function buildDevinTools(chatTools) {
  const tools = [];
  for (const tool of Array.isArray(chatTools) ? chatTools : []) {
    const fn = tool?.type === "function" ? tool.function || tool : null;
    if (!fn?.name) continue;
    tools.push({
      name: String(fn.name),
      description: String(fn.description || ""),
      parameters: fn.parameters ? JSON.stringify(fn.parameters) : "",
    });
  }
  return tools;
}

export async function callDevinChat({ token, meta = {}, bodyBuffer, modelId }) {
  let chatBody;
  try {
    chatBody = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  if (!token) throw new Error("Devin 账号缺少 session token，请重新登录");

  const systemText = (Array.isArray(chatBody?.messages) ? chatBody.messages : [])
    .filter((m) => m?.role === "system" || m?.role === "developer")
    .map((m) => flattenText(m.content))
    .filter(Boolean)
    .join("\n\n");

  const sessionID = randomUUID();
  const request = buildGetChatMessageRequest({
    sessionToken: token,
    deviceSeed: String(meta.deviceSeed || ""),
    chatModelUID: resolveDevinModelUID(modelId),
    systemPrompt: systemText,
    prompts: buildDevinPrompts(chatBody?.messages),
    tools: buildDevinTools(chatBody?.tools),
    temperature: chatBody?.temperature,
    maxTokens: Number(chatBody?.max_completion_tokens ?? chatBody?.max_tokens) || 128000,
    sessionID,
    cascadeID: sessionID,
    turnIndex: 0,
  });

  const res = await directFetch(`${DEVIN_SERVER}${DEVIN_CHAT_PATH}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/connect+proto",
      "Connect-Protocol-Version": "1",
      Accept: "*/*",
      "Sentry-Trace": `${randomBytes(16).toString("hex")}-${randomBytes(8).toString("hex")}-1`,
      Authorization: `Basic ${token}-${token}`,
      "User-Agent": "devin-cli/3000.10.21",
    },
    body: new Uint8Array(request),
    signal: AbortSignal.timeout(300_000),
  });
  // 非 2xx 原样返回：编排层靠状态码驱动冷却换号（Devin 无 refresh 可重试）
  if (!res.ok) return res;
  return devinFramesToOpenAI(res.body, String(modelId || ""));
}

/**
 * Connect 流帧 → OpenAI chat SSE。
 * 工具调用增量按 (id, name) 归组累积；id 缺省时并入最后一个工具调用。
 */
function devinFramesToOpenAI(resBody, model) {
  const encoder = new TextEncoder();
  const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta, finish = null, usage = null) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    })}\n\n`;

  const reader = resBody.getReader();
  let cancelled = false;
  const stream = new ReadableStream({
    async start(controller) {
      let buffer = Buffer.alloc(0);
      let finished = false;
      let announcedRole = false;
      let sawToolCall = false;
      let usageOut = null;
      const toolGroups = new Map(); // key → { callId, name, args, index }
      let toolSeq = 0;

      const emit = (text) => {
        if (!cancelled) controller.enqueue(encoder.encode(text));
      };
      const ensureRole = () => {
        if (!announcedRole) {
          announcedRole = true;
          emit(chunk({ role: "assistant", content: "" }));
        }
      };
      const finishNow = (reason) => {
        if (finished || cancelled) return;
        finished = true;
        ensureRole();
        emit(chunk({}, reason || (sawToolCall ? "tool_calls" : "stop"), usageOut || undefined));
        emit("data: [DONE]\n\n");
      };

      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done || cancelled) break;
          buffer = Buffer.concat([buffer, Buffer.from(value)]);
          for (;;) {
            const { frame, rest } = readConnectFrame(buffer);
            if (!frame) break;
            buffer = rest;
            if (frame.flag & CONNECT_FLAG_END_STREAM) {
              const trailer = parseConnectTrailer(frame.payload);
              const code = Number(trailer?.code ?? 0);
              if (code !== 0) {
                ensureRole();
                emit(chunk({ content: `\n[Devin 错误] ${trailer?.message || `code=${code}`}` }, "stop"));
                finishNow(null);
                break;
              }
              continue;
            }
            const result = parseDevinFrame(frame.payload);
            if (result.thinkingText) {
              ensureRole();
              emit(chunk({ reasoning_content: result.thinkingText }));
            }
            if (result.contentText) {
              ensureRole();
              emit(chunk({ content: result.contentText }));
            }
            for (const delta of result.toolCallDeltas) {
              if (!delta.name && !delta.arguments && !delta.id) continue;
              sawToolCall = true;
              const key = delta.id || delta.name || `seq-${toolSeq}`;
              let group = toolGroups.get(key);
              if (!group) {
                group = {
                  callId: delta.id || `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
                  name: delta.name,
                  args: "",
                  index: toolSeq,
                };
                toolSeq += 1;
                toolGroups.set(key, group);
                ensureRole();
                emit(chunk({
                  tool_calls: [{
                    index: group.index,
                    id: group.callId,
                    type: "function",
                    function: { name: group.name, arguments: "" },
                  }],
                }));
              }
              if (delta.arguments) {
                group.args += delta.arguments;
                emit(chunk({
                  tool_calls: [{ index: group.index, function: { arguments: delta.arguments } }],
                }));
              }
            }
            if (result.usage && (result.usage.promptTokens || result.usage.completionTokens)) {
              usageOut = {
                prompt_tokens: result.usage.promptTokens,
                completion_tokens: result.usage.completionTokens,
                total_tokens: result.usage.promptTokens + result.usage.completionTokens,
              };
            }
            if ([2, 4, 10].includes(result.stopReason) && !finished) {
              finishNow(result.stopReason === 10 ? "tool_calls" : "stop");
              break;
            }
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
