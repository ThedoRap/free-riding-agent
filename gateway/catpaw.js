/**
 * CatPaw（美团妙手）聊天适配器 —— 桌面端 turn 协议实现。
 *
 * ── 协议（2026-10-22 实测坐实，替换旧的 nocode 轮询方案）─────────
 * 上游是一套**有状态会话协议**，一次客户端请求展开为多个上游请求：
 *
 *   全新会话    round(全量)  → event(running) → turn(SSE) → event(completed)
 *   长会话新轮  round(增量)  → event(running) → turn(SSE) → event(completed)
 *   工具续接    （不 round）  →                turn(tool 结果) → …
 *
 * ── 为什么放弃旧方案（nocode.cn/api/chat/create + agent-stream + 轮询 history）
 *   · 上游会自己跑完沙箱循环（调 list_dir/read_file 读它自己的 Vite 模板项目），
 *     工具结果回不到客户端 → 用户看到「只答一句就结束」；
 *   · 只能靠「抢在它自执行前截走调用」这种依赖时序的补救，成功率不稳；
 *   · prompt 折叠成单条文本，还有约 64K 字符硬上限。
 *
 * 新协议把工具**结构化声明**（toolConfigs）交给上游，实测返回的就是客户端
 * 工具名与客户端格式参数（toolName="Glob"、toolParams={"pattern":"*"}），
 * 不需要名字翻译、不需要路径改写、不需要提示词注入，也没有长度上限。
 *
 * ── 三条硬约束（上游行为，违反会卡死会话）───────────────────────
 *   1. 每轮结束必须 event(completed)，否则会话停在上游「执行中」状态，
 *      下一轮 round 被拒（"会话正在执行中，无法创建新轮次"）。
 *      例外：本轮返回工具调用时**不报** completed —— 该轮在上游语义里尚未
 *      结束，客户端马上会带 tool 结果回来续接。
 *   2. turn 的 SSE 必须消费到服务端关闭连接（message.finished=true ≠ 结束）。
 *   3. 同一会话已有流式请求在跑 → 新请求走独立 conversation。
 */

import { createHash, randomUUID } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { logWarn } from "./logbuf.js";
import {
  CATPAW_BASE_URL,
  CatPawProtocolError,
  TurnDiff,
  catalogStale,
  catpawHeaders,
  extractSystemPrompt,
  normalizeStatus,
  parseToolChoiceMode,
  parseTurnEvent,
  resolveModelType,
  selectToolConfigs,
  setRemoteModelTypes,
  toToolConfigs,
  toUpstreamMessages,
  unwrapApiData,
  usageFromContextInfo,
} from "./catpaw-protocol.js";

export { CatPawProtocolError } from "./catpaw-protocol.js";
export { MODEL_TYPES, resolveModelType } from "./catpaw-protocol.js";

/** turn 的 SSE 总超时（长回答不能被短超时掐断）。 */
const TURN_TIMEOUT_MS = 300_000;
/** round / event 这类控制类往返的超时。 */
const CONTROL_TIMEOUT_MS = 30_000;
/** 会话粘性 TTL。 */
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 200;

/**
 * 会话状态：同一客户端会话复用同一 conversationId。
 * 上游按 conversationId 维持上下文，工具续接也必须落在同一会话上。
 */
const sessions = new Map();

export function __clearCatpawSessions() {
  sessions.clear();
}

function pruneSessions() {
  if (sessions.size <= MAX_SESSIONS) return;
  const entries = [...sessions.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  for (const [key] of entries.slice(0, sessions.size - MAX_SESSIONS)) sessions.delete(key);
}

/** 会话粘性键：优先 conversation_id，否则 system + 首条 user 的哈希。 */
function sessionKeyFrom(body) {
  if (typeof body?.conversation_id === "string" && body.conversation_id) return `c:${body.conversation_id}`;
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const system = extractSystemPrompt(messages) || "";
  const firstUser = messages.find((m) => m?.role === "user");
  const userText = firstUser ? messageTextOf(firstUser) : "";
  if (!system && !userText) return null;
  return `h:${hashKey(`${system}\n${userText}`)}`;
}

const hashKey = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 24);

function messageTextOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((p) => p?.type === "text").map((p) => p.text || "").join("\n");
  return "";
}

/** 该会话是否已在冷却/TTL 过期。 */
function liveSession(key) {
  if (!key) return null;
  const session = sessions.get(key);
  if (!session) return null;
  if (Date.now() - session.updatedAt > SESSION_TTL_MS) {
    sessions.delete(key);
    return null;
  }
  return session;
}

function rememberSession(key, patch) {
  if (!key) return;
  sessions.set(key, { ...(sessions.get(key) || {}), ...patch, updatedAt: Date.now() });
  pruneSessions();
}

/** 一次上游 POST，返回解包后的 data；非 2xx 或 success:false 抛协议错误。 */
async function postJson(path, { token, uid, body, signal, timeoutMs = CONTROL_TIMEOUT_MS }) {
  const res = await directFetch(`${CATPAW_BASE_URL}${path}`, {
    method: "POST",
    headers: catpawHeaders(token, uid, "application/json"),
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const detail = json?.msg || json?.message || text.slice(0, 300) || `HTTP ${res.status}`;
    throw new CatPawProtocolError(String(detail), {
      status: normalizeStatus(res.status),
      code: typeof json?.code === "number" ? json.code : null,
      unifyCode: typeof json?.unifyCode === "number" ? json.unifyCode : null,
    });
  }
  return unwrapApiData(json);
}

/** round：提交消息。 */
async function submitRound({ token, uid, conversationId, messages, modelType, systemPrompt, signal }) {
  const body = {
    conversationId,
    source: "CatX",
    messages,
    modelType,
    mode: "CATX_APP",
    permissionMode: "unsafeBypassPermissions",
    toolVersion: "2.0.2",
  };
  if (systemPrompt) body.systemPromptContext = { systemPromptOverride: systemPrompt };
  return postJson("/api/agent/conversation/round", { token, uid, body, signal });
}

/** event：状态回报（running / completed / failed / canceled）。 */
async function reportEvent({ token, uid, conversationId, status, error, signal }) {
  const data = { status };
  if (error) {
    data.failReason = error.message || String(error);
    if (error.code != null) data.failCode = error.code;
    if (error.unifyCode != null) data.unifyCode = error.unifyCode;
  }
  return postJson("/api/agent/conversation/event", {
    token,
    uid,
    body: { conversationId, eventType: "conversation", data },
    signal,
  });
}

/**
 * 终态上报（吞掉失败）。
 * 上报失败不该把已经成功的轮次变成失败——客户端已经拿到完整回答。
 */
async function reportTerminal({ token, uid, conversationId, status, error }) {
  if (!conversationId) return;
  try {
    await reportEvent({ token, uid, conversationId, status, error, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    logWarn("catpaw", `终态 ${status} 上报失败：${String(e?.message || e).slice(0, 160)}`);
  }
}

/** turn/stop：打断进行中的轮次（尽力而为，失败只记日志）。 */
async function stopTurn({ token, uid, conversationId, turnRequestId }) {
  if (!conversationId || !turnRequestId) return;
  try {
    await postJson("/api/agent/conversation/turn/stop", {
      token,
      uid,
      body: { conversationId, turnRequestId },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    logWarn("catpaw", `turn/stop 失败：${String(e?.message || e).slice(0, 160)}`);
  }
}

/**
 * 拉取远程模型目录（模型名 → modelType）。
 * 失败不影响请求：静态表兜底，只记日志。
 */
export async function refreshCatpawCatalog({ token, uid, signal } = {}) {
  try {
    const data = await postJson("/api/agent/maas/model-types", {
      token,
      uid,
      body: { tenant: "CatDesk", scene: "CATX_APP", env: "EXTERNAL" },
      signal,
    });
    const items = Array.isArray(data) ? data : [];
    const map = {};
    for (const item of items) {
      const name = item?.modelTypeName || item?.description;
      const id = item?.modelTypeId ?? item?.catPawModelType;
      if (name && id != null) map[String(name)] = Number(id);
    }
    if (Object.keys(map).length) setRemoteModelTypes(map);
    return map;
  } catch (e) {
    logWarn("catpaw", `模型目录拉取失败：${String(e?.message || e).slice(0, 160)}`);
    return null;
  }
}

/** 把本轮 SSE 结果组装成 OpenAI 增量帧。 */
function sseChunk({ id, model, delta = {}, finish = null, usage = null }) {
  return `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  })}\n\n`;
}

/**
 * 主入口：OpenAI 请求 → CatPaw turn 协议 → OpenAI SSE Response。
 *
 * 工具场景要在流外先拿到完整结果（上游失败时还没有提交 HTTP 200，
 * upstream.js 能换号重试）；若在流内抛，状态码已定 200，客户端只会收到
 * 一个 0-token 的假成功。
 */
export async function callCatpawChat({ token, uid, bodyBuffer, modelId, signal }) {
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new CatPawProtocolError("请求体不是合法 JSON", { status: 400 });
  }

  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const systemPrompt = extractSystemPrompt(messages);
  const upstreamMessages = toUpstreamMessages(messages);
  if (!upstreamMessages.length) throw new CatPawProtocolError("请求缺少可用的消息内容", { status: 400 });

  // 工具：结构化声明，不再做提示词注入 / 名字翻译 / 路径改写
  const allToolConfigs = toToolConfigs(body?.tools);
  const choice = parseToolChoiceMode(body?.tool_choice);
  const toolConfigs = selectToolConfigs(allToolConfigs, choice);

  const requested = modelId || body.model || "auto";
  const { modelType, displayName } = resolveModelType(requested);
  const model = displayName || requested;

  // 目录过期时后台刷新（不阻塞本次请求）
  if (catalogStale()) {
    refreshCatpawCatalog({ token, uid }).catch(() => {});
  }

  // 会话键必须带账号身份：粘性账号冷却/分组故障转移换号后，同一会话若复用
  // 旧账号创建的 conversationId，工具续接会落到另一个账号的上游会话——
  // 轻则协议错乱，重则上下文跨账号泄露。token 变化（续期）同样开新会话，
  // 代价只是丢一轮上游侧上下文，隔离优先。
  const baseSessionKey = sessionKeyFrom(body);
  const sessionKey = baseSessionKey
    ? `${baseSessionKey}:a${hashKey(String(token))}`
    : null;
  const session = liveSession(sessionKey);

  // ── 轮次判定 ─────────────────────────────────────────────
  // 规则 1：历史末尾是 assistant(tool_calls) + tool 结果 → 工具续接（同一会话，不 round）
  // 规则 2：有活跃会话 → 长会话新轮次（复用 conversationId，round 提交全量）
  // 规则 3：其余 → 全新会话
  const waitingToolResult = upstreamMessages[upstreamMessages.length - 1]?.type === "tool";
  const continuation = waitingToolResult && session?.conversationId ? session : null;

  let conversationId = continuation?.conversationId || session?.conversationId || randomUUID();
  const isContinuation = Boolean(continuation);
  const isNewSession = !isContinuation && !session?.conversationId;

  const turnRequestId = randomUUID();
  const startedAt = Date.now();

  // ── 建会话 / 提交消息 ─────────────────────────────────────
  if (isContinuation) {
    // 工具续接：直接把 tool 结果作为本轮消息提交，不重复 round、不重复 event(running)
    logWarn("catpaw", `工具续接 conversationId=${conversationId.slice(0, 8)}`);
  } else {
    if (isNewSession) conversationId = randomUUID();
    try {
      await submitRound({
        token,
        uid,
        conversationId,
        messages: upstreamMessages,
        modelType,
        systemPrompt,
        signal,
      });
    } catch (err) {
      // 「会话正在执行中」自愈：注册表可能因进程重启/TTL 丢过状态，旧轮次没人
      // 停得掉。此时换全新会话全量重提，让本次请求能走通。
      if (/执行中/.test(String(err?.message || ""))) {
        logWarn("catpaw", `会话占用中，改用全新会话重试`);
        conversationId = randomUUID();
        await submitRound({
          token,
          uid,
          conversationId,
          messages: upstreamMessages,
          modelType,
          systemPrompt,
          signal,
        });
      } else {
        throw err;
      }
    }
    // event(running)：工具续接时不重复上报
    await reportEvent({ token, uid, conversationId, status: "running", signal });
  }

  const turnMessage = upstreamMessages[upstreamMessages.length - 1];

  // ── turn：SSE ────────────────────────────────────────────
  const turnBody = {
    conversationId,
    turnRequestId,
    source: "CatX",
    action: "turn",
    message: turnMessage,
    modelType,
    mode: "CATX_APP",
    permissionMode: "unsafeBypassPermissions",
    toolVersion: "2.0.2",
  };
  // 工具续接与普通轮次都要下发工具集：模型需要知道还能继续调哪些工具
  if (toolConfigs.length) {
    turnBody.toolConfigs = toolConfigs;
    turnBody.availableTools = toolConfigs.map((t) => t.name);
  }
  if (systemPrompt && !isContinuation) {
    turnBody.systemPromptContext = { systemPromptOverride: systemPrompt };
  }

  const response = await directFetch(`${CATPAW_BASE_URL}/api/agent/conversation/turn`, {
    method: "POST",
    headers: catpawHeaders(token, uid, "text/event-stream"),
    body: JSON.stringify(turnBody),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TURN_TIMEOUT_MS)]) : AbortSignal.timeout(TURN_TIMEOUT_MS),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const detail = text.trim().slice(0, 300) || `HTTP ${response.status}`;
    await reportTerminal({ token, uid, conversationId, status: "failed", error: { message: detail } });
    throw new CatPawProtocolError(`上游 turn HTTP ${response.status}：${detail}`, {
      status: normalizeStatus(response.status),
    });
  }
  if (!response.body) {
    throw new CatPawProtocolError("上游 turn 未返回响应体");
  }

  // ── 消费 SSE 到底 ────────────────────────────────────────
  // 上游每个事件的 text/reasoningContent/toolParams 都是「到目前为止的全部内容」，
  // 必须做后缀差分；且必须读到连接关闭（finished=true ≠ 流结束）。
  const diff = new TurnDiff();
  let usage = null;
  let turnError = null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf("data:")) >= 0) {
        const end = buffer.indexOf("\n\n", index);
        if (end < 0) break;
        const payload = buffer.slice(index + 5, end).trim();
        buffer = buffer.slice(end + 2);
        const parsed = parseTurnEvent(payload);
        if (!parsed) continue;
        if (parsed.error) {
          turnError = parsed.error;
          break;
        }
        diff.consume(parsed.message);
        const frameUsage = usageFromContextInfo(parsed.contextInfo);
        if (frameUsage) usage = frameUsage;
      }
      if (turnError) break;
    }
  } catch (err) {
    if (signal?.aborted) {
      await stopTurn({ token, uid, conversationId, turnRequestId });
      await reportTerminal({ token, uid, conversationId, status: "canceled" });
      throw new CatPawProtocolError("客户端已断开", { status: 499 });
    }
    turnError = err;
  } finally {
    reader.releaseLock?.();
  }

  if (turnError) {
    await reportTerminal({
      token,
      uid,
      conversationId,
      status: "failed",
      error: turnError instanceof CatPawProtocolError ? turnError : { message: String(turnError?.message || turnError) },
    });
    throw turnError instanceof CatPawProtocolError
      ? turnError
      : new CatPawProtocolError(String(turnError?.message || turnError));
  }

  const calls = diff.toolCalls();
  const hasCalls = calls.length > 0;

  // ── 终态上报 ─────────────────────────────────────────────
  if (hasCalls) {
    // 返回工具调用时该轮在上游语义里尚未结束（客户端马上带 tool 结果续接），
    // 报 completed 会让后续续接失败。
    await stopTurn({ token, uid, conversationId, turnRequestId });
  } else {
    await reportTerminal({ token, uid, conversationId, status: "completed" });
  }

  rememberSession(sessionKey, {
    conversationId,
    lastTurnRequestId: turnRequestId,
    hasToolCalls: hasCalls,
  });

  // ── 组装 OpenAI SSE ──────────────────────────────────────
  const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const encoder = new TextEncoder();
  const finish = hasCalls ? "tool_calls" : "stop";

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sseChunk({ id, model, delta: { role: "assistant", content: "" } })));
      if (diff.reasoning) {
        controller.enqueue(encoder.encode(sseChunk({ id, model, delta: { reasoning_content: diff.reasoning } })));
      }
      if (diff.text) {
        const CHUNK = 24;
        for (let i = 0; i < diff.text.length; i += CHUNK) {
          controller.enqueue(encoder.encode(sseChunk({ id, model, delta: { content: diff.text.slice(i, i + CHUNK) } })));
        }
      }
      calls.forEach((call, index) => {
        controller.enqueue(encoder.encode(sseChunk({
          id,
          model,
          delta: {
            tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: "" } }],
          },
        })));
        if (call.arguments) {
          controller.enqueue(encoder.encode(sseChunk({
            id,
            model,
            delta: { tool_calls: [{ index, function: { arguments: call.arguments } }] },
          })));
        }
      });
      controller.enqueue(encoder.encode(sseChunk({
        id,
        model,
        delta: {},
        finish,
        usage: usage
          ? {
            prompt_tokens: usage.prompt_tokens,
            completion_tokens: usage.completion_tokens,
            total_tokens: usage.total_tokens,
            // 缓存命中量：网关的缓存命中率统计靠这个字段
            prompt_tokens_details: { cached_tokens: usage.cached_tokens || 0 },
            ...(usage.cache_creation_tokens ? { cache_creation_tokens: usage.cache_creation_tokens } : {}),
          }
          : null,
      })));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });

  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}
