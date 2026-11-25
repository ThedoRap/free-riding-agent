import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { connectMuseNoise, request } from "../net/muse-noise-client.js";
import { fetchMuseWebNoiseToken, provisionMuseWebCredentials, renewMuseWebForAccount, renewMuseWebSession } from "./museweb.js";
import { logWarn } from "./logbuf.js";
import { loginFetchByRelayId, runWithLoginFetch } from "../net/login-scope.js";

const connectionCache = new Map();
const connectionPending = new Map();
const CHAT_CAPABILITIES = ["chat_cancel", "delta_stream", "custom_reactions", "custom_reactions_facebook_thumbs_up_v1"];

/**
 * 默认的 Cookie 轮换落盘：只换凭据，不重置到期时间。
 *
 * 聊天路径拿到的是续签后的 Cookie，后台维护任务此刻可能也在写同一个账号，
 * 所以必须按 id 走 `commitRefreshedCredential` 的锁内读—改—写，不能在调用方
 * 手里拿旧快照 writeAccounts（会把并发写覆盖掉）。
 */
export async function persistMuseWebCookie(accountId, cookie) {
  const value = String(cookie || "").trim();
  const id = String(accountId || "").trim();
  if (!id || !value) return false;
  const { commitRefreshedCredential } = await import("../accounts/store.js");
  return commitRefreshedCredential(
    id,
    { accessToken: value, refreshToken: value, metaPatch: { cookie: value } },
    { keepExpiry: true },
  );
}

export async function ensureMuseWebConnection(account, meta, {
  connect = connectMuseNoise,
  tokenFetcher = fetchMuseWebNoiseToken,
  renewer = renewMuseWebSession,
  persistCookie = persistMuseWebCookie,
  forceRenew = false,
} = {}) {
  const key = account?.id || meta?.vmId || "default";
  // forceRenew = 502 重试的「再唤醒一次」：必须丢掉缓存连接，否则缓存命中时
  // 直接返回活连接，续签与唤醒根本不会发生（M1 复审实测到的问题）。
  if (forceRenew) dropMuseWebConnection(key);
  const cached = connectionCache.get(key);
  if (cached && cached.ws && !cached.ws.closed) return cached;
  const pending = connectionPending.get(key);
  if (pending) return pending;

  const promise = (async () => {
    let cookie = String(meta?.cookie || "").trim();
    if (!cookie) throw new Error("MuseWeb 账号缺少 Cookie");
    // 建连接前先续签：/api/session 会用 Set-Cookie 轮换 hatch_sess / hatch_gw，
    // 旧值在下一次请求后可能已失效。同 Cookie 的并发合并 + 10 分钟复用，轮换后落盘。
    //
    // 失败处理照参考实现：只有 401（credential_invalid）把错误抛给上层走
    // 重新登录流程；其余（403 出口受限、网络抖动、未分配工作区）只记日志并
    // 沿用最新 Cookie 继续，因为对话本身可能仍然可用。
    try {
      const renewed = await renewMuseWebForAccount(account?.id, cookie, {
        force: forceRenew,
        renewer,
        onRotated: (next) => persistCookie(account?.id, next),
      });
      if (renewed?.cookie) cookie = renewed.cookie;
    } catch (err) {
      // 401 响应也可能带 Set-Cookie（续签先收 Cookie 再判状态）。若下发了新值，
      // 必须在上抛前回写：这可能是唯一能救回会话的凭据，丢了就只能重新登录。
      const rotatedCookie = String(err?.cookie || "").trim();
      if (err?.code === "credential_invalid") {
        if (rotatedCookie && rotatedCookie !== cookie) {
          try {
            const committed = await persistCookie(account?.id, rotatedCookie);
            if (committed === false) {
              // 与前一条同义告警（museweb.js 续签轮换路径）区分来源：401 回写。
              logWarn("gateway", "MuseWeb Cookie 轮换回写失败：账号不存在或未写入（401 回写）");
            }
          } catch (e) {
            logWarn("gateway", `MuseWeb Cookie 轮换回写失败：${e?.message || e}（401 回写）`);
          }
        }
        throw err;
      }
      // 其它失败：响应里的新 Cookie 优先，没有就沿用原值。
      //
      // 这是**有意偏离**参考实现：参考实现在这条路径沿用调用方手里的旧 Cookie。
      // 理由：本仓在判状态（throw）之前就已经收下了 Set-Cookie，轮换后的新值就在
      // err.cookie 里，是比旧值更新且大概率仍可用的凭据；丢掉它再拿旧值去建连
      // 只会再吃一次 401。
      if (rotatedCookie) cookie = rotatedCookie;
      logWarn("gateway", `MuseWeb 续签失败，沿用最新 Cookie 继续：${err?.message || err}`);
    }
    let vmId = String(meta?.vmId || "").trim();
    if (!vmId) {
      const p = await provisionMuseWebCredentials(cookie, { accountId: account?.id || "" });
      vmId = p.vmId;
      if (p.cookie) cookie = p.cookie;
    }
    let socks = null;
    if (account?.relayId) {
      try {
        const { getRelay } = await import("../store/relays-store.js");
        const relay = await getRelay(account.relayId);
        if (relay?.enabled !== false && relay.type === "socks") socks = relay.url;
      } catch {
        // 中继不可读时按直连处理，错误会在连接层显形。
      }
    }
    const token = await tokenFetcher(cookie, vmId);
    const conn = await connect({ vmId, cookie, authToken: token, socks });
    if (connectionPending.get(key) !== promise) {
      try { conn.ws.close(); } catch { /* ignore */ }
      throw new Error("MuseWeb 连接已取消");
    }
    conn.accountKey = key;
    connectionCache.set(key, conn);
    return conn;
  })();
  connectionPending.set(key, promise);
  try {
    return await promise;
  } finally {
    if (connectionPending.get(key) === promise) connectionPending.delete(key);
  }
}

export function dropMuseWebConnection(accountId) {
  const pending = connectionPending.get(accountId);
  if (pending) {
    connectionPending.delete(accountId);
    pending.then((conn) => { try { conn.ws.close(); } catch { /* ignore */ } }).catch(() => {});
  }
  const conn = connectionCache.get(accountId);
  if (conn) {
    try { conn.ws.close(); } catch { /* ignore */ }
    connectionCache.delete(accountId);
  }
}

/**
 * 取消路径关连接：缓存里的那条交给 `dropMuseWebConnection`（顺带清缓存），
 * 未入缓存的连接（测试注入 / 刚被丢弃的那条）自己关。两条分支都只 close 一次。
 */
function closeMuseWebConnection(conn) {
  const key = conn?.accountKey;
  const cached = key ? connectionCache.get(key) : null;
  dropMuseWebConnection(key);
  if (cached !== conn && conn?.ws && !conn.ws.closed) {
    try { conn.ws.close(); } catch { /* ignore */ }
  }
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (typeof part === "string") return part;
    return part?.text || part?.content || "";
  }).filter(Boolean).join("\n");
}

function parseToolArguments(value) {
  if (typeof value !== "string") return value || {};
  try { return JSON.parse(value); } catch { return value; }
}

/** OpenAI 消息与工具声明 → 官方 items / hidden_prompt。 */
export function buildMuseWebPrompt(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  const system = messages.filter((m) => m?.role === "system").map((m) => contentText(m.content)).filter(Boolean);
  const text = messages.filter((m) => m && m.role !== "system").map((m) => {
    if (m.role === "tool") {
      const name = m.name || m.tool_call_id || "unknown";
      return `[Tool result: ${name}]\n${contentText(m.content) || "(empty)"}`;
    }
    const base = contentText(m.content);
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = m.tool_calls.map((call) => ({
        name: call?.function?.name,
        arguments: parseToolArguments(call?.function?.arguments),
      }));
      return `${base}${base ? "\n" : ""}[Assistant tool call]\n${JSON.stringify(calls)}`;
    }
    return base;
  }).filter(Boolean).join("\n\n");

  const choice = body?.tool_choice;
  const disabled = choice === "none" || choice?.type === "none";
  const named = typeof choice === "object" && choice ? String(choice.function?.name || choice.name || "") : "";
  const required = !disabled && (choice === "required" || Boolean(named) || choice?.type === "function" || choice?.type === "tool" || choice?.type === "any");
  const declarations = disabled ? [] : tools.map((tool) => ({
    name: tool?.function?.name,
    description: tool?.function?.description || "",
    parameters: tool?.function?.parameters || { type: "object", properties: {} },
  })).filter((tool) => tool.name && (!named || tool.name === named));
  let toolPrompt = "";
  if (declarations.length) {
    toolPrompt = [
      "You can use the following client tools. Their JSON schemas are included below.",
      JSON.stringify(declarations),
      "For tasks covered by these client tools, do not use built-in/server-side tools, browsing, native weather, or your own knowledge. The declared client tool is the only acceptable source of tool results.",
      required ? "You must call a client tool when it can answer the request. Never answer the underlying question directly." : "Call a client tool when it is useful.",
      "When calling a tool, output ONLY one JSON object with no markdown or surrounding text:",
      '{"tool_call":{"name":"tool_name","arguments":{}}}',
      "Use only declared tool names. arguments must be a JSON object. After a tool result is supplied, answer normally.",
    ].join("\n\n");
  }
  return {
    text: [toolPrompt, text].filter(Boolean).join("\n\n"),
    hiddenPrompt: system.join("\n\n"),
    tools: declarations.map((tool) => tool.name),
  };
}

/**
 * 先订阅 main，再发布正文。两条请求在同一个 Noise 连接上按 streamId 并发，
 * 读到 delta.message_done 即完成，避免把长订阅当普通 REST 等待关闭。
 *
 * 增量解析：订阅体按分片喂给 StringDecoder，半行留在缓冲里；多字节字符被
 * 切在两次分片之间时也不会乱码。每个完整行 trim 后是合法 JSON 才回调 onEvent，
 * 非 JSON 行忽略。返回值仍带完整 events（带工具的路径与结束判定要用）。
 */
export async function sendMuseWebMessage(conn, { text, hiddenPrompt = "", onEvent = null, signal = null }) {
  if (!String(text || "").trim()) throw new Error("MuseWeb 需要至少一条 user 消息");
  const sub = startMuseWebSubscription(conn, { onEvent, signal });
  await awaitSubscriptionSent(sub.promise, sub.sent);
  const published = await publishMuseWebMessage(conn, {
    text, hiddenPrompt, signal,
  });
  if (published.status < 200 || published.status >= 300) {
    return { status: published.status, events: [], raw: published.body.toString("utf8") };
  }
  const subscribed = await sub.promise;
  sub.sink.end();
  return { status: subscribed.status, events: sub.sink.events, raw: subscribed.body.toString("utf8") };
}

/**
 * 增量 ndjson 解析器（StringDecoder 版）。
 *
 * `push` 只处理完整行；`end` 处理请求结束时缓冲里剩下的半行（stopWhen 命中时
 * 最后一行的 '\n' 可能还没到）。
 */
function createNdjsonSink(onEvent) {
  const decoder = new StringDecoder("utf8");
  const events = [];
  let buffer = "";
  const emitLine = (line) => {
    const s = line.trim();
    if (!s) return;
    let event;
    try { event = JSON.parse(s); } catch { return; /* 非 JSON 行忽略 */ }
    events.push(event);
    if (typeof onEvent === "function") onEvent(event);
  };
  return {
    events,
    push(chunk) {
      buffer += decoder.write(chunk);
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        emitLine(line);
        nl = buffer.indexOf("\n");
      }
    },
    end() {
      const rest = buffer + decoder.end();
      buffer = "";
      if (!rest.trim()) return;
      // 正常只可能剩一行（无换行）；防御性按行拆开，与 push 的规则一致。
      for (const line of rest.split("\n")) emitLine(line);
    },
  };
}

function startMuseWebSubscription(conn, { onEvent = null, signal = null } = {}) {
  let notifySent;
  const sent = new Promise((resolve) => { notifySent = resolve; });
  const sink = createNdjsonSink(onEvent);
  const promise = request(conn, {
    service: "daemon",
    method: "POST",
    path: "/chat/subscribe",
    headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
    body: Buffer.from(JSON.stringify({ capabilities: CHAT_CAPABILITIES }), "utf8"),
    timeoutMs: 300_000,
    stopWhen: (raw) => raw.includes('"event":"delta.message_done"'),
    onBodyChunk: (chunk) => sink.push(chunk),
    onSent: () => notifySent(),
    signal,
  });
  promise.catch(() => {});
  return { promise, sent, sink };
}

/** 等订阅请求真正写进 WS；若订阅在发送前就结束/失败，按失败处理。 */
async function awaitSubscriptionSent(promise, sent) {
  await Promise.race([
    sent,
    promise.then(
      () => { throw new Error("MuseWeb 订阅在发送前提前结束"); },
      (err) => { throw err; },
    ),
  ]);
}

function publishMuseWebMessage(conn, { text, hiddenPrompt = "", signal = null }) {
  const body = {
    items: [{ type: "text", text }],
    ...(hiddenPrompt ? { hidden_prompt: hiddenPrompt } : {}),
  };
  return request(conn, {
    service: "daemon",
    method: "POST",
    path: "/chat/stream",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: Buffer.from(JSON.stringify(body), "utf8"),
    timeoutMs: 60_000,
    signal,
  });
}

function toolCallFromEvents(events, allowedNames) {
  const text = events.filter((ev) => ev?.event === "delta.text_append")
    .map((ev) => typeof ev?.payload?.text === "string" ? ev.payload.text : "")
    .join("")
    .trim();
  if (!text || allowedNames.length === 0) return null;
  let candidate = text;
  const fenced = candidate.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) candidate = fenced[1].trim();
  let parsed;
  try { parsed = JSON.parse(candidate); } catch { return null; }
  const raw = parsed?.tool_call || (Array.isArray(parsed?.tool_calls) ? parsed.tool_calls[0] : null);
  const name = String(raw?.name || "").trim();
  if (!allowedNames.includes(name)) return null;
  let args = raw?.arguments ?? raw?.args ?? {};
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { return null; }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  return {
    id: `call_museweb_${randomUUID()}`,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

/**
 * OpenAI SSE 分片构造器。流式路径与「攒完再发」路径共用这一份字段形状，
 * 不要在别处另写一份。
 *
 * 不发 usage：MuseWeb 事件里 usage 的形状没有实测样本，不编数字
 *（待真号抓包后补 `usage` 字段）。
 */
function createSseChunk(model) {
  const created = Math.floor(Date.now() / 1000);
  return (delta, finishReason = null) => ({
    id: "chatcmpl-museweb",
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
}

/** Muse 事件流 → OpenAI SSE；声明了工具时识别约束 JSON 工具调用。 */
export function eventsToOpenAIStream(events, model, { tools = [] } = {}) {
  const toolCall = toolCallFromEvents(events, tools);
  const chunks = [];
  const sseChunk = createSseChunk(model);
  if (!toolCall) {
    for (const ev of events) {
      if (ev?.event !== "delta.text_append") continue;
      const text = ev?.payload?.text;
      if (typeof text !== "string" || !text.length) continue;
      chunks.push(sseChunk({ content: text }));
    }
  } else {
    chunks.push(sseChunk({ tool_calls: [{ index: 0, ...toolCall }] }));
  }
  const done = events.some((ev) => ev?.event === "delta.message_done");
  chunks.push(sseChunk({}, toolCall ? "tool_calls" : (done ? "stop" : "length")));
  return chunks;
}

const SSE_HEADERS = { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" };

function jsonError(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * 真流式路径：`delta.text_append` 到一条就下发一条。
 *
 * 边界（与现有非流式行为对齐）：
 * · 还没向客户端发过任何分片就失败 → 返回 JSON 错误 Response（状态码与旧路径
 *   同一取值），而不是 200 SSE；
 * · 已经发过分片 → 按 OpenAI 错误帧 `data: {"error":{...}}` + `[DONE]` 收尾；
 * · `cancel()`（客户端断开）→ 关闭整条 Noise 连接；随之失败的订阅请求属于
 *   主动取消，直接吞掉，不再往外发错误帧。
 */
async function streamMuseWebReply({ conn, send, text, hiddenPrompt, model }) {
  const encoder = new TextEncoder();
  const sseChunk = createSseChunk(model);
  const queued = [];
  let controller = null;
  let closed = false;
  let cancelled = false;
  let sawText = false;
  let sawDone = false;
  let resolveFirstText = null;
  const firstText = new Promise((resolve) => { resolveFirstText = resolve; });

  const pushRaw = (textPart) => {
    if (closed) return;
    if (controller) controller.enqueue(encoder.encode(textPart));
    else queued.push(textPart);
  };
  const pushChunk = (delta, finishReason = null) => pushRaw(`data: ${JSON.stringify(sseChunk(delta, finishReason))}\n\n`);
  const pushDone = () => pushRaw("data: [DONE]\n\n");
  const closeStream = () => {
    if (closed) return;
    closed = true;
    if (controller) {
      try { controller.close(); } catch { /* 已关闭 */ }
    }
  };
  const pushUpstreamError = (message) => {
    pushRaw(`data: ${JSON.stringify({ error: { message, type: "upstream_error", code: "museweb_stream_failed" } })}\n\n`);
    pushDone();
    closeStream();
  };

  const abort = new AbortController();
  const onEvent = (ev) => {
    if (cancelled) return;
    if (ev?.event === "delta.message_done") {
      sawDone = true;
      return;
    }
    if (ev?.event !== "delta.text_append") return;
    const delta = typeof ev?.payload?.text === "string" ? ev.payload.text : "";
    if (!delta.length) return;
    if (!sawText) {
      sawText = true;
      // OpenAI 惯例：首个文本增量前先给 role 分片。
      pushChunk({ role: "assistant", content: "" });
      resolveFirstText();
    }
    pushChunk({ content: delta });
  };

  const sending = (async () => {
    try {
      return { result: await send(conn, { text, hiddenPrompt, onEvent, signal: abort.signal }) };
    } catch (error) {
      return { error };
    }
  })();

  const stream = new ReadableStream({
    start(c) {
      controller = c;
      for (const part of queued.splice(0)) c.enqueue(encoder.encode(part));
    },
    cancel() {
      // 客户端断开：先标记再断连接，随后到达的失败一律吞掉。
      cancelled = true;
      closed = true;
      abort.abort();
      closeMuseWebConnection(conn);
    },
  });

  const first = await Promise.race([
    firstText.then(() => ({ kind: "text" })),
    sending.then((outcome) => ({ kind: outcome.error ? "error" : "end", ...outcome })),
  ]);

  if (first.kind === "text") {
    sending.then((outcome) => {
      if (cancelled || closed) return;
      if (outcome.error) {
        closeMuseWebConnection(conn);
        pushUpstreamError(`MuseWeb 上游中途失败：${outcome.error?.message || outcome.error}`);
        return;
      }
      if (outcome.result.status < 200 || outcome.result.status >= 300) {
        closeMuseWebConnection(conn);
        pushUpstreamError(`MuseWeb 上游 ${outcome.result.status}`);
        return;
      }
      pushChunk({}, sawDone ? "stop" : "length");
      pushDone();
      closeStream();
    });
    return new Response(stream, { status: 200, headers: SSE_HEADERS });
  }

  if (first.kind === "error") {
    closeMuseWebConnection(conn);
    return jsonError(502, { error: { message: first.error?.message || String(first.error) } });
  }

  const result = first.result;
  if (result.status < 200 || result.status >= 300) {
    closeMuseWebConnection(conn);
    return jsonError(result.status, {
      error: { message: `MuseWeb 上游 ${result.status}`, detail: result.raw?.slice(0, 500) },
    });
  }
  // 订阅在首个文本增量之前就结束（只有 message_done / 无正文）：走共用的
  // 「攒完再解析」分片构造，输出与旧路径一致。
  const chunks = eventsToOpenAIStream(result.events, model);
  for (const chunk of chunks) pushRaw(`data: ${JSON.stringify(chunk)}\n\n`);
  pushDone();
  closeStream();
  return new Response(stream, { status: 200, headers: SSE_HEADERS });
}

/**
 * 会话编排：建连接 → 发消息 → SSE。
 *
 * `sleep` 可注入（默认 setTimeout）：502 重试的等待时长是冷 VM 启动的关键参数，
 * 测试必须能断言实际等了多少毫秒，而不是真的等 3 秒 / 6 秒。
 * 其余注入点（`ensureConnection` / `send`）用于测试重试次数与 `forceRenew` 透传。
 */
export async function callMuseWebChatScoped({
  account,
  meta = {},
  bodyBuffer,
  modelId,
  ensureConnection = ensureMuseWebConnection,
  connect = connectMuseNoise,
  tokenFetcher = fetchMuseWebNoiseToken,
  renewer = renewMuseWebSession,
  persistCookie = persistMuseWebCookie,
  send = sendMuseWebMessage,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  let body;
  try { body = JSON.parse(bodyBuffer.toString("utf8")); } catch { throw new Error("请求体不是合法 JSON"); }
  const { text, hiddenPrompt, tools } = buildMuseWebPrompt(body);

  let conn;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // 重试时强制续签（= 重新唤醒一次 VM）：上一次失败很可能就是 VM 还没起来。
      conn = await ensureConnection(account, meta, {
        connect,
        tokenFetcher,
        renewer,
        persistCookie,
        forceRenew: attempt > 0,
      });
      break;
    } catch (err) {
      dropMuseWebConnection(account?.id || meta?.vmId);
      if (attempt < 2 && (err?.status === 502 || /WS 升级失败（HTTP 502）/.test(String(err?.message || "")))) {
        // 冷 VM 启动需要几秒：0.75s / 1.5s 大概率在 VM 起来前就重试完了。
        await sleep(attempt === 0 ? 3_000 : 6_000);
        continue;
      }
      return new Response(JSON.stringify({ error: { message: err.message } }), {
        status: err.status || 502,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  const model = String(modelId || "muse-spark");

  // 带工具声明的流式请求不能逐条下发正文：工具调用是约束 JSON，流出去会把
  // `{"tool_call":…}` 直接漏给用户。这类请求（以及非流式请求）维持
  // 「攒完 → 一次性解析」的旧路径，输出与改动前逐字节一致。
  const streaming = body?.stream === true && tools.length === 0;
  const sendOptions = { text, hiddenPrompt };
  if (streaming) return streamMuseWebReply({ conn, send, text, hiddenPrompt, model });

  let result;
  try {
    result = await send(conn, sendOptions);
  } catch (err) {
    dropMuseWebConnection(conn.accountKey);
    return new Response(JSON.stringify({ error: { message: err.message } }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (result.status < 200 || result.status >= 300) {
    dropMuseWebConnection(conn.accountKey);
    return new Response(JSON.stringify({ error: { message: `MuseWeb 上游 ${result.status}`, detail: result.raw?.slice(0, 500) } }), {
      status: result.status,
      headers: { "Content-Type": "application/json" },
    });
  }

  const chunks = eventsToOpenAIStream(result.events, model, { tools });
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(c)}\n\n`));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: SSE_HEADERS,
  });
}

export async function callMuseWebChat(options) {
  const relayFetch = await loginFetchByRelayId(options.account?.relayId);
  return runWithLoginFetch(relayFetch, () => callMuseWebChatScoped(options));
}
