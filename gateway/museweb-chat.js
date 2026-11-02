import { randomUUID } from "node:crypto";
import { connectMuseNoise, request } from "../net/muse-noise-client.js";
import { fetchMuseWebNoiseToken, provisionMuseWebCredentials } from "./museweb.js";
import { loginFetchByRelayId, runWithLoginFetch } from "../net/login-scope.js";

const connectionCache = new Map();
const connectionPending = new Map();
const CHAT_CAPABILITIES = ["chat_cancel", "delta_stream", "custom_reactions", "custom_reactions_facebook_thumbs_up_v1"];

export async function ensureMuseWebConnection(account, meta, { connect = connectMuseNoise, tokenFetcher = fetchMuseWebNoiseToken } = {}) {
  const key = account?.id || meta?.vmId || "default";
  const cached = connectionCache.get(key);
  if (cached && cached.ws && !cached.ws.closed) return cached;
  const pending = connectionPending.get(key);
  if (pending) return pending;

  const promise = (async () => {
    const cookie = String(meta?.cookie || "").trim();
    if (!cookie) throw new Error("MuseWeb 账号缺少 Cookie");
    let vmId = String(meta?.vmId || "").trim();
    if (!vmId) {
      const p = await provisionMuseWebCredentials(cookie);
      vmId = p.vmId;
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
 */
export async function sendMuseWebMessage(conn, { text, hiddenPrompt = "" }) {
  if (!String(text || "").trim()) throw new Error("MuseWeb 需要至少一条 user 消息");
  let notifySent;
  const subscribedSent = new Promise((resolve) => { notifySent = resolve; });
  const subscribedPromise = request(conn, {
    service: "daemon",
    method: "POST",
    path: "/chat/subscribe",
    headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
    body: Buffer.from(JSON.stringify({ capabilities: CHAT_CAPABILITIES }), "utf8"),
    timeoutMs: 300_000,
    stopWhen: (raw) => raw.includes('"event":"delta.message_done"'),
    onSent: () => notifySent(),
  });
  subscribedPromise.catch(() => {});
  await Promise.race([
    subscribedSent,
    subscribedPromise.then(
      () => { throw new Error("MuseWeb 订阅在发送前提前结束"); },
      (err) => { throw err; },
    ),
  ]);

  const body = {
    items: [{ type: "text", text }],
    ...(hiddenPrompt ? { hidden_prompt: hiddenPrompt } : {}),
  };
  const published = await request(conn, {
    service: "daemon",
    method: "POST",
    path: "/chat/stream",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: Buffer.from(JSON.stringify(body), "utf8"),
    timeoutMs: 60_000,
  });
  if (published.status < 200 || published.status >= 300) {
    return { status: published.status, events: [], raw: published.body.toString("utf8") };
  }
  const subscribed = await subscribedPromise;
  const raw = subscribed.body.toString("utf8");
  const events = [];
  for (const line of raw.split("\n")) {
    const s = line.trim();
    if (!s) continue;
    try { events.push(JSON.parse(s)); } catch { /* 非 JSON 行忽略 */ }
  }
  return { status: subscribed.status, events, raw };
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

/** Muse 事件流 → OpenAI SSE；声明了工具时识别约束 JSON 工具调用。 */
export function eventsToOpenAIStream(events, model, { tools = [] } = {}) {
  const toolCall = toolCallFromEvents(events, tools);
  const chunks = [];
  const created = Math.floor(Date.now() / 1000);
  if (!toolCall) {
    for (const ev of events) {
      if (ev?.event !== "delta.text_append") continue;
      const text = ev?.payload?.text;
      if (typeof text !== "string" || !text.length) continue;
      chunks.push({
        id: "chatcmpl-museweb",
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
      });
    }
  } else {
    chunks.push({
      id: "chatcmpl-museweb",
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...toolCall }] }, finish_reason: null }],
    });
  }
  const done = events.some((ev) => ev?.event === "delta.message_done");
  chunks.push({
    id: "chatcmpl-museweb",
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: toolCall ? "tool_calls" : (done ? "stop" : "length") }],
  });
  return chunks;
}

async function callMuseWebChatScoped({ account, meta = {}, bodyBuffer, modelId }) {
  let body;
  try { body = JSON.parse(bodyBuffer.toString("utf8")); } catch { throw new Error("请求体不是合法 JSON"); }
  const { text, hiddenPrompt, tools } = buildMuseWebPrompt(body);

  let conn;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      conn = await ensureMuseWebConnection(account, meta);
      break;
    } catch (err) {
      dropMuseWebConnection(account?.id || meta?.vmId);
      if (attempt < 2 && (err?.status === 502 || /WS 升级失败（HTTP 502）/.test(String(err?.message || "")))) {
        await new Promise((resolve) => setTimeout(resolve, 750 * (attempt + 1)));
        continue;
      }
      return new Response(JSON.stringify({ error: { message: err.message } }), {
        status: err.status || 502,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  let result;
  try {
    result = await sendMuseWebMessage(conn, { text, hiddenPrompt });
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

  const model = String(modelId || "muse-spark");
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
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
  });
}

export async function callMuseWebChat(options) {
  const relayFetch = await loginFetchByRelayId(options.account?.relayId);
  return runWithLoginFetch(relayFetch, () => callMuseWebChatScoped(options));
}
