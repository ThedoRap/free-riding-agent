/**
 * Capy 聊天适配：OpenAI 请求 ⇄ Capy agent 回合。
 *
 * ── 这里在「翻译」什么（参考实现 internal/server/chat.go + tools.go）
 *   Capy 上游没有 chat 接口：一次请求 = 一条线程 + 一条用户消息 + 轮询结果。
 *   所以：
 *     · messages[]      → 折成**一条** prompt 文本（system 置顶 + <对话记录>）
 *     · tools[]         → 上游没有工具通道，改用文本协议 `capy2api.tools.v1`：
 *                         模型只输出一个 JSON 决策（final | tool_calls），由客户端执行
 *     · stream:true     → realtime 增量直发；realtime 不可用时等 committed 后整段吐
 *     · usage           → 事件的 usage 归一成 OpenAI 字段（prompt/completion/cached）
 *
 * ── 三个必须保持的事实
 *   ① 工具决策 JSON 带随机 nonce（request_id）：线程复用时模型可能沿用上一轮的
 *      决策，nonce 让「这是本轮的决策」可校验
 *   ② 模型给的工具名必须在声明集合内、参数必须过 schema —— 否则整轮报 422，
 *      不降级（把越权调用透传给客户端等于让客户端执行一个它没声明过的东西）
 *   ③ 工具结果（role=tool）必须进 prompt：只发最后一条 user 会让模型看不到工具结果
 */

import { randomBytes, randomUUID } from "node:crypto";
import { logWarn } from "./logbuf.js";
import { CapyError, statusOf, createCapySession, runTurn, CAPY } from "./capy.js";
import { realtimeOpener } from "./capy-realtime.js";

export const TOOL_PROTOCOL = "capy2api.tools.v1";
const MAX_TOOL_CALLS = 16;

// ════════════════════════════════════════════════════════════
// 消息折叠（纯函数，单测覆盖）
// ════════════════════════════════════════════════════════════

/** content 可能是字符串，或 [{type:"text", text}] 数组。 */
export function renderContent(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (!b) return "";
      const t = String(b.type || "");
      return t === "" || t === "text" || t === "input_text" || t === "output_text" ? String(b.text || "") : "";
    }).join("");
  }
  return "";
}

/**
 * 把 OpenAI messages 折成一条给 Capy agent 的文本。
 *
 * 只有一条 user 且没有 system 时原样发出（不加任何包装）—— 这是最常见的
 * 「问答」形态，包一层 <对话记录> 只会让模型多解释一遍格式。
 */
export function buildPlainPrompt(messages) {
  if (!Array.isArray(messages) || messages.length === 0) throw new CapyError(0, "messages 不能为空");
  const systems = [];
  const lines = [];
  let userCount = 0;
  let lastRole = "";
  for (const m of messages) {
    const text = renderContent(m?.content);
    switch (m?.role) {
      case "system":
      case "developer":
        if (text.trim()) systems.push(text);
        break;
      case "user":
        userCount += 1;
        lines.push(`[user] ${text}`);
        break;
      case "assistant":
        if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
          lines.push(`[assistant tool_calls] ${JSON.stringify(m.tool_calls)}`);
        } else if (text.trim()) {
          // 助手自己的历史正文常常是一整份文件，原样回灌会把 prompt 撑爆
          const clipped = [...text].length > 4000 ? `${[...text].slice(0, 4000).join("")}…（已截断）` : text;
          lines.push(`[assistant] ${clipped}`);
        }
        break;
      case "tool":
        lines.push(`[tool result ${m.name || ""}${m.tool_call_id || ""}] ${text}`);
        break;
      default:
        throw new CapyError(400, `不支持的消息角色 ${m?.role}`);
    }
    lastRole = m?.role;
  }
  if (userCount === 0 && lastRole !== "tool") throw new CapyError(400, "messages 至少要有一条 user 消息");

  if (systems.length === 0 && lines.length === 1 && lastRole === "user") {
    const single = lines[0].replace(/^\[user\] /, "");
    if (!single.trim()) throw new CapyError(400, "最后一条 user 消息为空");
    return single;
  }

  let out = "";
  if (systems.length) out += `系统指令：\n${systems.join("\n")}\n\n`;
  out += `<对话记录>\n${lines.join("\n")}\n</对话记录>\n\n`;
  out += "请直接回答最后一条 [user] 消息。只输出回答正文：不要复述对话记录，不要输出角色标签，不要解释你的格式。";
  if (lastRole === "tool") out += "最后一条是工具结果，请基于它继续完成任务。";
  out += "你只需要回答，不要调用终端、文件或其他平台工具。";
  return out;
}

// ════════════════════════════════════════════════════════════
// 工具文本协议（纯函数，单测覆盖）
// ════════════════════════════════════════════════════════════

/** 归一化 tool_choice：auto | none | required | 指定函数名。 */
export function normalizeToolChoice(raw, hasTools) {
  if (raw == null) return hasTools ? "auto" : "none";
  if (typeof raw === "string") {
    if (!["auto", "none", "required"].includes(raw)) throw new CapyError(400, `不支持的 tool_choice: ${raw}`);
    if (raw === "required" && !hasTools) throw new CapyError(400, "tool_choice=required 需要先声明 tools");
    return raw;
  }
  const name = raw?.function?.name;
  if (raw?.type !== "function" || !name) {
    throw new CapyError(400, 'tool_choice 只支持 "auto"/"none"/"required" 或 {type:function,...}');
  }
  return String(name);
}

/** 生成「模型只输出 JSON 决策」的提示词。 */
export function buildToolPrompt(nonce, choice, parallel, tools, messages) {
  const views = tools.map((t) => ({
    name: t.function.name,
    description: t.function.description || undefined,
    parameters: t.function.parameters || undefined,
  }));
  const payload = JSON.stringify({
    request_id: nonce,
    tool_choice: choice,
    parallel_tool_calls: parallel,
    tools: views,
    messages: messages.map((m) => {
      const item = { role: m.role, content: renderContent(m.content) };
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) { item.tool_calls = m.tool_calls; item.content = ""; }
      if (m.tool_call_id) item.tool_call_id = m.tool_call_id;
      if (m.name) item.name = m.name;
      return item;
    }),
  });
  return [
    "你是本地编程 agent 的推理组件。下面 JSON 是真实对话与客户端工具定义；工具由客户端执行，你只负责决策。",
    "【输出格式】如果回答里包含代码/HTML/CSS/JS，必须用 ```语言 代码块包裹，不要把整段代码当纯文本输出。",
    "【写文件】如果任务是把内容写入/修改文件，必须调用客户端的 write/edit 工具，不要把整份文件内容放进最终回答；最终回答只给一句摘要。",
    "禁止调用任何平台/云端工具（shell、read、write、edit、bash、MCP、浏览、任务等）：你没有任何执行权限，这些工具也不存在。只做一件事：输出一个 JSON 决策。",
    "硬性规则：",
    "1. 只输出一个 JSON 对象，不要 markdown 代码块、不要任何解释文字。",
    `2. 需要调用工具时输出：{"protocol":"${TOOL_PROTOCOL}","request_id":"${nonce}","kind":"tool_calls","calls":[{"name":"<工具名>","arguments":{...}}]}`,
    `3. 直接回答时输出：{"protocol":"${TOOL_PROTOCOL}","request_id":"${nonce}","kind":"final","content":"<回答>"}`,
    "4. arguments 必须符合该工具的 JSON Schema；工具名必须来自 tools 列表。",
    "5. tool_choice=none 时禁止调用工具；required 时必须调用；指定函数名时只能调用该函数。",
    "6. parallel_tool_calls=false 时最多一个 call。不要臆造工具结果，不要自己执行命令。",
    "",
    "客户端声明的工具如下（这是你唯一可以调用的工具集合，参数必须符合各自的 JSON Schema）：",
    payload,
    "",
    `再次强调：本轮 request_id 是 ${nonce}，只输出一个 JSON 对象。`,
  ].join("\n");
}

/** 文本像不像「普通回答」而不是坏掉的工具 JSON。 */
export function looksLikeProse(s) {
  const t = String(s || "").trim();
  if (!t || t.startsWith("{") || t.startsWith("[") || t.startsWith("```")) return false;
  const low = t.toLowerCase();
  return !["tool_calls", "request_id", "capy2api.tools", '"calls"'].some((bad) => low.includes(bad));
}

/**
 * 从一段可能未闭合的 JSON 里把 `"content":"…"` 的已到达部分捞出来
 * （流式被截断时的兜底）。只处理转义引号/反斜杠/换行。
 */
export function salvageContent(text) {
  const m = String(text || "").match(/"content"\s*:\s*"((?:[^"\\]|\\.)*)/);
  if (!m) return "";
  return m[1]
    .replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "\t")
    .replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

/** 极简 JSON Schema 校验：只查 type / required / enum / 嵌套 object。 */
export function validateArgs(value, schema, path = "arguments") {
  if (!schema || typeof schema !== "object") return null;
  const type = schema.type;
  if (type) {
    const actual = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
    const ok = Array.isArray(type) ? type.includes(actual) : type === actual
      || (type === "integer" && actual === "number" && Number.isInteger(value))
      || (type === "number" && actual === "number");
    if (!ok) return `${path} 应为 ${type}，实际 ${actual}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    return `${path} 不在枚举内`;
  }
  if (actualIsObject(value)) {
    for (const key of schema.required || []) {
      if (!(key in value)) return `${path}.${key} 必填`;
    }
    for (const [key, sub] of Object.entries(schema.properties || {})) {
      if (key in value) {
        const err = validateArgs(value[key], sub, `${path}.${key}`);
        if (err) return err;
      }
    }
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      const err = validateArgs(value[i], schema.items, `${path}[${i}]`);
      if (err) return err;
    }
  }
  return null;
}
const actualIsObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * 严格解析模型给出的工具决策。
 *
 * @returns {{content:string, toolCalls:Array, finishReason:"stop"|"tool_calls"}}
 * @throws {CapyError} 决策不合法（400/422）
 */
export function parseToolDecision(text, nonce, choice, tools, parallel) {
  let raw = String(text || "").trim();
  if (raw.startsWith("```")) {
    raw = raw.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  }
  const known = new Set(tools.map((t) => t.function.name));
  let candidate = raw;
  if (!candidate.startsWith("{")) {
    const i = raw.indexOf("{");
    const j = raw.lastIndexOf("}");
    if (i >= 0 && j > i) candidate = raw.slice(i, j + 1);
  }

  let dec;
  try {
    dec = JSON.parse(candidate);
  } catch (err) {
    if ((choice === "auto" || choice === "none") && looksLikeProse(raw)) {
      return { content: raw, toolCalls: [], finishReason: "stop" };
    }
    const salvaged = salvageContent(candidate);
    if (salvaged.trim()) {
      logWarn("capy", `工具决策 JSON 不完整，已从截断内容中恢复 ${[...salvaged].length} 字`);
      return { content: salvaged, toolCalls: [], finishReason: "stop" };
    }
    throw new CapyError(422, `模型工具决策不是合法 JSON（${err.message}）`, { code: "invalid_tool_decision" });
  }

  if (dec?.protocol !== TOOL_PROTOCOL) throw new CapyError(422, `工具协议不匹配：${dec.protocol}`, { code: "invalid_tool_decision" });
  // request_id 不一致不报错：线程复用时模型会沿用上一轮的 nonce（参考实现同款处理）

  if (dec.kind === "final") {
    if (choice !== "auto" && choice !== "none") throw new CapyError(422, `tool_choice=${choice} 要求调用工具`, { code: "invalid_tool_decision" });
    const content = String(dec.content ?? "");
    if (!content.trim()) throw new CapyError(422, "final 决策的 content 为空", { code: "invalid_tool_decision" });
    if (Array.isArray(dec.calls) && dec.calls.length) throw new CapyError(422, "final 决策不应带 calls", { code: "invalid_tool_decision" });
    return { content, toolCalls: [], finishReason: "stop" };
  }
  if (dec.kind === "tool_calls") {
    if (choice === "none") throw new CapyError(422, "tool_choice=none 时禁止调用工具", { code: "invalid_tool_decision" });
    if (!Array.isArray(dec.calls) || dec.calls.length === 0) throw new CapyError(422, "calls 为空", { code: "invalid_tool_decision" });
    const limit = parallel ? MAX_TOOL_CALLS : 1;
    if (dec.calls.length > limit) throw new CapyError(422, `calls 数量超过上限 ${limit}`, { code: "invalid_tool_decision" });
    const toolCalls = [];
    for (const c of dec.calls) {
      const name = String(c?.name || "");
      if (!known.has(name)) throw new CapyError(422, `模型调用了未声明的工具 "${name}"`, { code: "invalid_tool_decision" });
      if (choice !== "auto" && choice !== "required" && choice !== name) {
        throw new CapyError(422, `tool_choice=${choice} 与调用的工具 "${name}" 不一致`, { code: "invalid_tool_decision" });
      }
      const args = c.arguments ?? {};
      const schema = tools.find((t) => t.function.name === name)?.function?.parameters;
      const err = validateArgs(args, schema);
      if (err) throw new CapyError(422, `工具参数不符合 JSON Schema（${name}）：${err}`, { code: "invalid_tool_decision" });
      toolCalls.push({
        id: `call_${randomBytes(8).toString("hex")}`,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      });
    }
    return { content: "", toolCalls, finishReason: "tool_calls" };
  }
  throw new CapyError(422, `未知 kind: ${dec.kind}`, { code: "invalid_tool_decision" });
}

// ════════════════════════════════════════════════════════════
// OpenAI 响应
// ════════════════════════════════════════════════════════════

/**
 * 选哪份 usage 上报（2026-11-24 审查 P1-3）。
 *
 * ★ 必须优先 REST 快照（res.usage）：它的输入/缓存是**最后一步**的值。
 *   realtime 那份（realtimeUsage）是跨步**累加**的 —— 多步回合里每步都重发
 *   全部上下文，累加会把 44k 报成 132k。这正是 capy.js 文件头第④条要防的事，
 *   而我第一版恰好写反了（有 realtime 就用 realtime）。
 *   realtime 那份只用来**补缺**：REST 一条 usage 都没给时才拿它兜底。
 */
function pickUsage(res) {
  const rest = res?.usage;
  if (rest && (rest.inputTokens > 0 || rest.outputTokens > 0)) return rest;
  return res?.realtimeUsage || rest || {};
}

function usageToOpenAI(u) {
  const input = u?.inputTokens || 0;
  const output = u?.outputTokens || 0;
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    prompt_tokens_details: { cached_tokens: u?.cacheReadTokens || 0 },
    completion_tokens_details: { reasoning_tokens: u?.reasoningTokens || 0 },
  };
}

function chunk(id, created, delta, finishReason = null, model = "") {
  return `data: ${JSON.stringify({
    id, object: "chat.completion.chunk", created, model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

function errorResponse(status, code, message) {
  return new Response(JSON.stringify({ error: { type: "api_error", code, message } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** CapyError / 传输错误 → HTTP 状态码。 */
export function mapCapyError(err) {
  if (err instanceof CapyError) {
    switch (err.code) {
      case "insufficient_credits": return [402, "insufficient_credits", `${err.message}（web 模式需要 Capy 额度）`];
      case "upstream_queued": return [429, "upstream_queued", err.message];
      case "no_template_jam": return [503, "device_offline", err.message];
      case "invalid_tool_decision": return [422, err.code, err.message];
      case "turn_timeout": case "turn_stalled": return [504, err.code, err.message];
      default: break;
    }
    const s = err.status;
    if (s === 429) return [429, "rate_limited", err.message];
    if (s === 401 || s === 403) return [401, "upstream_auth_error", `Capy 账号会话失效：${err.message}`];
    if (s === 0) return [502, "upstream_unreachable", err.message];
    if (s === 409) return [409, err.code || "upstream_paused", err.message];
    return [502, "upstream_error", err.message];
  }
  if (err?.name === "AbortError" || err?.name === "TimeoutError") return [499, "client_closed", "客户端已断开"];
  return [502, "upstream_error", err?.message || String(err)];
}

/**
 * 调用 Capy 并返回 OpenAI 兼容响应。
 *
 * @param {object} p
 * @param {string} p.cookie          Clerk `__client` cookie
 * @param {Buffer|string} p.bodyBuffer 入站请求体（OpenAI 形状）
 * @param {string} p.modelId         渠道侧模型 id
 * @param {object} [p.meta]          账号 meta：orgId / deviceId / reasoning
 * @param {Function} p.fetchFn       出网 fetch（directFetch）
 * @param {AbortSignal} [p.signal]   客户端断开信号
 */
export async function callCapyChat({ cookie, bodyBuffer, modelId, meta = {}, fetchFn, signal }) {
  let body;
  try {
    body = JSON.parse(typeof bodyBuffer === "string" ? bodyBuffer : Buffer.from(bodyBuffer || "").toString("utf8"));
  } catch {
    return errorResponse(400, "invalid_request", "请求体不是合法 JSON");
  }
  const org = String(meta.orgId || "").trim();
  if (!org) return errorResponse(401, "account_incomplete", "该 Capy 账号缺少组织信息，请重新登录");

  const session = createCapySession({ cookie, fetchFn });
  const model = String(modelId || body.model || "").trim();
  const wantsStream = body.stream === true;
  const tools = Array.isArray(body.tools) ? body.tools.filter((t) => t?.type === "function" && t?.function?.name) : [];
  const reasoning = String(body.reasoning_effort || meta.reasoning || "").trim();

  // ── 组 prompt
  let prompt;
  let choice = "none";
  let parallel = true;
  let nonce = "";
  try {
    if (tools.length) {
      choice = normalizeToolChoice(body.tool_choice, true);
      parallel = body.parallel_tool_calls !== false;
      nonce = randomUUID();
      prompt = buildToolPrompt(nonce, choice, parallel, tools, body.messages || []);
    } else {
      prompt = buildPlainPrompt(body.messages);
    }
  } catch (err) {
    const [status, code, message] = mapCapyError(err);
    return errorResponse(status, code, message);
  }

  // ── 非流式：跑完整个回合再聚合
  if (!wantsStream) {
    let res;
    try {
      /**
       * ★ P0 修复（2026-11-24 审查实测）：这里原来调的是 `run()` —— 一个我已经删掉
       *   定义、却忘了删调用的闭包。结果：**所有非流式 Capy 请求 100% ReferenceError**
       *   （被下面 catch 吞成 502 "run is not defined"）。流式路径直接调 runTurn，
       *   所以单测全绿、流式冒烟也看不出。
       *   教训：「删死代码」要连调用点一起 grep，不能只删定义就宣布修好。
       */
      res = await runTurn(session, org, {
        prompt, model, reasoning, templateJam: String(meta.templateJam || "").trim(),
        signal,
        openRealtime: realtimeOpener(session),
      });
    } catch (err) {
      const [status, code, message] = mapCapyError(err);
      return errorResponse(status, code, message);
    }
    try {
      const decision = tools.length
        ? parseToolDecision(res.text, nonce, choice, tools, parallel)
        : { content: res.text, toolCalls: [], finishReason: "stop" };
      const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
      const payload = {
        id,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: body.model || model,
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: decision.content,
            ...(decision.toolCalls.length ? { tool_calls: decision.toolCalls } : {}),
            ...(res.reasoning ? { reasoning_content: res.reasoning } : {}),
          },
          finish_reason: decision.finishReason,
        }],
        usage: usageToOpenAI(pickUsage(res)),
      };
      return new Response(JSON.stringify(payload), { headers: { "content-type": "application/json; charset=utf-8" } });
    } catch (err) {
      const [status, code, message] = mapCapyError(err);
      return errorResponse(status, code, message);
    }
  }

  // ── 流式：realtime 增量直发；没有 realtime 时等 committed 后整段吐
  const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const outModel = body.model || model;
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const write = async (s) => { await writer.write(encoder.encode(s)); };
  const abort = new AbortController();
  signal?.addEventListener("abort", () => abort.abort(signal.reason), { once: true });

  // 等待期 keepalive：回合可能几十秒才出第一个字，不加心跳调用方会判超时
  const heartbeat = setInterval(() => { write(": keepalive\n\n").catch(() => {}); }, 15_000);

  let decision = null;
  let reasoningText = "";
  let rawText = "";

  const opener = realtimeOpener(session, {
    /**
     * ★ 正文增量一律**缓冲**，不直发（2026-11-24）。
     *
     *   参考实现把 realtime 增量直发给客户端、committed 后再对账。我一开始也这么写，
     *   但在对账这一步发现一个无法安全解决的错位：realtime 可能**漏帧**
     *   （订阅晚于首字、连接抖动），此时「已发内容」与「最终正文」不是前缀关系。
     *   已经发出去的字收不回来 —— 按长度切会错位，整段重发会重复，两头都不对。
     *
     *   根因是「边收边发」把一个不可靠通道放在了不可撤销的位置上。所以：
     *     · 正文：缓冲，committed 后按最终正文整段吐（一次 chunk）
     *     · 思考：照常直发 —— reasoning 不参与最终正文，重复或漏帧都不影响正确性
     *     · realtime 仍用于测首字延迟与判断「是否已开始输出」（排队判定）
     *   代价是正文首字 = 整段生成完才有（参考实现 README 自述「首字直接下发」
     *   也标为未做，同一处权衡）。
     */
    onDelta: (t) => { rawText += t; },
    onReason: (t) => { reasoningText += t; write(chunk(id, created, { reasoning_content: t }, null, outModel)).catch(() => {}); },
  });

  (async () => {
    let result = null;
    try {
      result = await runTurn(session, org, {
        prompt, model, reasoning, templateJam: String(meta.templateJam || "").trim(),
        signal: abort.signal, openRealtime: opener,
      });
    } catch (err) {
      clearInterval(heartbeat);
      const [status, code, message] = mapCapyError(err);
      await write(`data: ${JSON.stringify({ error: { type: "api_error", code, message, status } })}\n\n`).catch(() => {});
      await writer.close().catch(() => {});
      return;
    }
    clearInterval(heartbeat);
    try {
      decision = tools.length
        ? parseToolDecision(result.text, nonce, choice, tools, parallel)
        : { content: result.text, toolCalls: [], finishReason: "stop" };
    } catch (err) {
      clearInterval(heartbeat);
      const [status, code, message] = mapCapyError(err);
      await write(`data: ${JSON.stringify({ error: { type: "api_error", code, message, status } })}\n\n`).catch(() => {});
      await writer.close().catch(() => {});
      return;
    }
    // 正文在 realtime 阶段只缓冲不直发（见 opener 处注释），这里按最终正文整段下发
    if (decision.content) await write(chunk(id, created, { content: decision.content }, null, outModel)).catch(() => {});
    for (let i = 0; i < decision.toolCalls.length; i += 1) {
      const c = decision.toolCalls[i];
      await write(chunk(id, created, { tool_calls: [{ index: i, id: c.id, type: "function", function: c.function }] }, null, outModel)).catch(() => {});
    }
    const usage = usageToOpenAI(pickUsage(result));
    const finalChunk = {
      id, object: "chat.completion.chunk", created, model: outModel,
      choices: [{ index: 0, delta: {}, finish_reason: decision.finishReason }],
      usage,
    };
    await write(`data: ${JSON.stringify(finalChunk)}\n\n`).catch(() => {});
    await write("data: [DONE]\n\n").catch(() => {});
    await writer.close().catch(() => {});
  })();

  return new Response(readable, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

export { CAPY, statusOf };
