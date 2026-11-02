import { createHash, randomUUID } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";

/**
 * KukuAI 原生 MCP connector 工具桥（桌面客户端形态，Agent 能力）。
 *
 * ── 为什么需要独立于 kuku.js 的网页形态 ──────────────────────
 * kuku.baidu.com 的网页形态（clienttype=400）没有本地工具通道：模型只能用
 * 云端沙箱的 bash/Python（「沙盒运行」现场，2026-11-01 实测）。桌面客户端
 * 形态（clienttype=401）有**原生 MCP connector 通道**：sendmsg 时注册
 * connector_list，模型经 sandbox 控制流发 tools/list、tools/call，后端把
 * tools/call 转成标准 OpenAI tool_calls 交回调用方**本机执行**——官方
 * Windows 客户端就是这样在用户机器上跑命令的。
 *
 * 协议移植自 xuzhang0807-cmd/kuku-cliproxy 的 native.go + upstream.go
 * （其本身移植自 IKUNHEIHIE/kuku2api 的 src/native-agent.mjs，0BSD）。
 *
 * ── 时序（单次网关请求内完成一轮）────────────────────────────
 *  1. allocateIds：idallochstr {channel:"genfp", gen_type:3} 领 chat_id/query_id
 *     （桌面形态免 userreport 三件套）；
 *  2. sendmsg：connector_list 注册 + renderAgent 提示词 + custom_instructions；
 *  3. 三流并行消费（三条都是 POST SSE）：
 *     · getchatcontent      → 正文（TEXT/THINKING delta、usage、finish）；
 *     · /sse/msgexchange    → base 控制流（探活；上游要求双通道齐活才生成）；
 *     · /api/genflowprosse/call → sandbox 控制流 → task 帧；
 *  4. task 帧 {method:"local_connector"} → tools/list / initialize / tools/call，
 *     经 /api/genflowprosse/callback 应答；tools/call 不执行，转成 OpenAI
 *     tool_calls 交回调用量本机执行，收齐后 finish="tool_calls" + closeTurn；
 *  5. 非 connector 的任务（模型请求内置桌面工具）deny（errno 2001），
 *     防止误伤同账号真实桌面客户端。
 *
 * ── 关键协议常量（kuku-cliproxy upstream.go 实测值，逐字照抄）──
 *  clienttype=401 / version=1.6.5.130 / channel=kuku_pc_genflowpro_v1 /
 *  v=cd1755270722192e4536f605 / UA=genflow;1.6.5;PC;PC-Windows;10.0.26200;GenFlowPro
 */

const BASE_URL = "https://kuku.baidu.com";
const DESKTOP_QUERY_CHANNEL = "00000000000000000000000000000000";
const CLIENT_TYPE = "401";
const CLIENT_VERSION = "1.6.5.130";
const UA = "genflow;1.6.5;PC;PC-Windows;10.0.26200;GenFlowPro";
const CHANNEL = "kuku_pc_genflowpro_v1";
const PROTOCOL_V = "cd1755270722192e4536f605";
const APP_ID = "123971023";

const PATHS = {
  idAlloc: "/wenchain/genflow/idallochstr",
  sendmsg: "/wenchain/genflowpro/sendmsg",
  chatSSE: "/wenchain/genflowpro/sse/getchatcontent",
  controlBase: "/wenchain/genflowpro/sse/msgexchange",
  controlSandbox: "/api/genflowprosse/call",
  nativeCallback: "/api/genflowprosse/callback",
};

/** 连接两条控制流的超时（kuku2api 实测 15 秒内必连上）。 */
const CONNECT_TIMEOUT_MS = 15_000;
/** tools/call 收齐窗口：同轮并行调用在 80ms 内到达，一次 handoff。 */
const BATCH_WINDOW_MS = 80;
/** 单轮整体超时（正文流/控制流自然结束之外的兜底）。 */
const TURN_TIMEOUT_MS = 300_000;

// ── 随机串 / 设备 id ──────────────────────────────────────────

function randUUID() {
  return randomUUID();
}

/** 每账号稳定设备 id（kuku-cliproxy auth.go：sha256 前 8 字节 mod 1e10）。 */
export function stableDeviceId(seed) {
  const sum = createHash("sha256").update(`kuku-device:${String(seed || "")}`).digest();
  let n = sum.readBigUInt64BE(0) % 10_000_000_000n;
  if (n === 0n) n = 1n;
  return n.toString();
}

/** 每请求 logid（base64("unix秒,随机数")，upstream.go kukuLogid 同款）。 */
function kukuLogid() {
  return Buffer.from(`${Math.floor(Date.now() / 1000)},${1000 + Math.floor(Math.random() * 89999)}`).toString("base64");
}

/** 桌面形态公共 query（kukuQuery：app_id/clienttype/channel=全零/version/logid）。 */
function desktopQuery(extra = {}) {
  const params = new URLSearchParams({
    app_id: APP_ID,
    clienttype: CLIENT_TYPE,
    channel: DESKTOP_QUERY_CHANNEL,
    version: CLIENT_VERSION,
    logid: kukuLogid(),
    ...extra,
  });
  return params.toString();
}

/** 桌面形态出站头（upstream.go headers：Cookie 三件 + genflow UA）。 */
function desktopHeaders(cookieHeader) {
  return {
    Cookie: cookieHeader,
    "User-Agent": UA,
    Accept: "*/*",
    "Content-Type": "application/json",
  };
}

// ── STOKEN 换发（纯 Node，免本机 DLL）────────────────────────

/**
 * 引擎签名换发 genflowpro STOKEN。
 *
 * passport 的 /v3/login/api/auth 要求
 *   sig = MD5("appid=1&bduss=…&ptoken=…&return_type=1&tpl=genflowpro&
 *             tpl_list=genflowpro|netdisk&sign_key=" + ENGINE_SIGN_KEY)
 * 有这个 key 就不再依赖官方客户端的 genflowengine.dll（kuku-engine.js 旧
 * 路径），Linux 服务器上也能自愈。kuku-cliproxy upstream.go 的 engineSignKey。
 */
const ENGINE_SIGN_KEY = "34868b316de55815273b2616954b0286";
const ENGINE_UA = "genflow;1.6.5;PC;PC-Windows;10.0.26200;GenFlowPro";

export function engineSignBody(bduss, ptoken) {
  const signed = `appid=1&bduss=${bduss}&ptoken=${ptoken}&return_type=1&tpl=genflowpro&tpl_list=genflowpro|netdisk&sign_key=${ENGINE_SIGN_KEY}`;
  const sig = createHash("md5").update(signed).digest("hex");
  return `appid=1&bduss=${bduss}&ptoken=${ptoken}&return_type=1&tpl=genflowpro&tpl_list=genflowpro|netdisk&sig=${sig}`;
}

export async function exchangeStokenPure(bduss, ptoken, { timeoutMs = 30_000 } = {}) {
  if (!bduss || !ptoken) throw new Error("bduss 与 ptoken 均必填");
  const res = await directFetch("https://passport.baidu.com/v3/login/api/auth", {
    method: "POST",
    headers: {
      "User-Agent": ENGINE_UA,
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      Cookie: "gfprotpl=genflowpro",
    },
    body: engineSignBody(bduss, ptoken),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("STOKEN 换发失败：响应不可解析");
  }
  const stoken = String(parsed?.stoken_list?.genflowpro || "");
  if (Number(parsed?.errno) !== 0 || !stoken) {
    // passport 会把请求片段回显进错误文案，只给上游自己的短语（不回显 body）
    const msg = String(parsed?.errmsg || parsed?.show_msg || "响应中没有 stoken");
    throw new Error(`STOKEN 换发被拒：${msg}`);
  }
  return stoken;
}

// ── 基础 JSON 调用（双包络判据：status.code 或 errno）─────────

async function jsonCall(url, { method = "POST", headers, body = null, timeoutMs = 30_000 } = {}) {
  const res = await directFetch(url, {
    method,
    headers,
    ...(body != null ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`KukuAI 桌面通道返回 HTTP ${res.status}`);
  }
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    throw new Error("KukuAI 桌面通道返回非 JSON 响应");
  }
  // /wenchain/* 与 /bizapi/* 回 {status:{code}}；/api/genflowpro/* 回 {errno}
  let code = 0;
  let haveCode = false;
  let message = "";
  if (parsed?.status && typeof parsed.status === "object") {
    code = Number(parsed.status.code);
    haveCode = true;
    message = String(parsed.status.msg || "");
  } else if (parsed && "errno" in parsed) {
    code = Number(parsed.errno);
    haveCode = true;
    message = String(parsed.show_msg || "");
  }
  if (haveCode && code !== 0) {
    throw new Error(`KukuAI 桌面通道业务错误（code=${code}：${message || "未知"}）`);
  }
  return parsed?.data ?? parsed;
}

/** 领会话 id 对（chat_id=session，query_id=reply）。 */
async function allocateIds(cookieHeader) {
  const data = await jsonCall(`${BASE_URL}${PATHS.idAlloc}?${desktopQuery()}`, {
    headers: desktopHeaders(cookieHeader),
    body: { channel: "genfp", gen_type: 3 },
  });
  const chatId = String(data?.chat_id || "");
  const queryId = String(data?.query_id || "");
  if (!chatId || !queryId) {
    throw new Error("KukuAI 桌面通道领会话 id 失败（上游响应缺少 chat_id/query_id）");
  }
  return { chatId, queryId };
}

// ── SSE 分帧 ──────────────────────────────────────────────────

/** 解析一个 SSE block（event:/data: 行；kuku-cliproxy parseSSEBlock 同款）。 */
export function parseSseBlock(block) {
  let event = "";
  const dataLines = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
  }
  if (dataLines.length === 0) return null;
  let data = null;
  try {
    data = JSON.parse(dataLines.join("\n"));
  } catch {
    return null;
  }
  return { event, data };
}

/**
 * 泵一条 POST SSE 流：按 `\n\n` 分帧，逐帧回调 onFrame。
 * 返回 { done: Promise }——流结束/出错时 resolve（错误经 onFrame 抛出路径处理）。
 */
async function pumpSse(url, { headers, body, signal, onFrame }) {
  const res = await directFetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    throw new Error(`KukuAI 桌面通道 SSE 返回 HTTP ${res.status}（${url}）`);
  }
  const contentType = String(res.headers.get("content-type") || "");
  if (!contentType.includes("event-stream")) {
    throw new Error(`KukuAI 桌面通道期望 event-stream，实际 ${contentType}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      const raw = buffer.slice(0, idx + 2);
      buffer = buffer.slice(idx + 2);
      const frame = parseSseBlock(raw);
      if (frame) await onFrame(frame);
    }
  }
}

// ── 工具 / 历史转换（native.go 同口径）────────────────────────

const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

/** 客户端 OpenAI tools → agent 工具表（校验 + 去重 + custom 兜底 schema）。 */
export function normalizeTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  const seen = new Set();
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.type === "function") {
      const fn = tool.function || {};
      const name = String(fn.name || "");
      if (!name || !TOOL_NAME_RE.test(name) || seen.has(name)) {
        throw new Error(`KukuAI agent 工具名无效或重复：${name || "(空)"}`);
      }
      seen.add(name);
      out.push({
        type: "function",
        name,
        description: String(fn.description || ""),
        parameters: fn.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} },
      });
      continue;
    }
    if (tool.type === "custom") {
      const name = String(tool.name || "");
      if (!name || !TOOL_NAME_RE.test(name) || seen.has(name)) {
        throw new Error(`KukuAI agent 工具名无效或重复：${name || "(空)"}`);
      }
      seen.add(name);
      out.push({
        type: "custom",
        name,
        description: String(tool.description || ""),
        // custom 工具无 schema：给可调用的默认 input（kuku-cliproxy 同款）
        parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"], additionalProperties: false },
      });
      continue;
    }
    throw new Error(`KukuAI agent 不支持的工具类型：${tool.type || "(空)"}（仅 function/custom）`);
  }
  return out;
}

/** tool_choice 归一：none / auto / required / named。 */
export function resolveToolChoice(toolChoice, tools) {
  const names = new Set(tools.map((t) => t.name));
  if (toolChoice == null) return "auto";
  if (typeof toolChoice === "string") {
    if (toolChoice === "none") return "none";
    if (toolChoice === "required") {
      if (tools.length === 0) throw new Error("tool_choice 'required' 需要至少一个工具");
      return "required";
    }
    return "auto";
  }
  if (typeof toolChoice === "object") {
    const name = String(toolChoice?.function?.name || "");
    if (!names.has(name)) throw new Error(`tool_choice 指向未定义的工具：${name}`);
    return "named";
  }
  return "auto";
}

/** 单条消息的可读文本（字符串或 text parts 数组）。 */
function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part.text === "string" ? part.text : ""))
      .join("");
  }
  if (content == null) return "";
  return String(content);
}

/**
 * 历史回放转换（visibleAgentMessages 同口径）：
 *   · system/developer → CALLER_*_INSTRUCTIONS（custom_instructions 位）；
 *   · assistant.tool_calls / role:"tool" 原样保留（模型看得到完整配对）；
 *   · 孤儿 tool 结果 / 未回填的 tool_calls 直接报错（上游会拒）。
 */
export function splitHistory(messages) {
  const visible = [];
  const instructions = [];
  const pending = new Set();
  if (!Array.isArray(messages)) throw new Error("messages 必须是数组");
  if (messages.length === 0) throw new Error("messages 不能为空");
  for (const message of messages) {
    const role = String(message?.role || "");
    const text = messageText(message);
    if (role === "system" || role === "developer") {
      if (text) instructions.push(`CALLER_${role.toUpperCase()}_INSTRUCTIONS:\n${text}`);
      continue;
    }
    if (role === "user") {
      visible.push({ role: "user", content: text });
      continue;
    }
    if (role === "assistant") {
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : null;
      const entry = { role: "assistant", content: text || "" };
      if (calls && calls.length > 0) {
        entry.tool_calls = calls.map((call) => ({
          id: String(call?.id || ""),
          type: "function",
          function: {
            name: String(call?.function?.name || ""),
            arguments: String(call?.function?.arguments || "{}"),
          },
        }));
        for (const call of entry.tool_calls) {
          if (!call.id) throw new Error("assistant.tool_calls 存在缺少 id 的调用");
          pending.add(call.id);
        }
      }
      visible.push(entry);
      continue;
    }
    if (role === "tool" || role === "function") {
      const callId = String(message?.tool_call_id || "");
      if (!callId || !pending.has(callId)) {
        throw new Error(`tool 结果的 tool_call_id 未知或已回填过：${callId || "(空)"}`);
      }
      pending.delete(callId);
      visible.push({ role: "tool", tool_call_id: callId, content: text });
      continue;
    }
    throw new Error(`不支持的消息角色：${role}`);
  }
  if (pending.size > 0) {
    throw new Error("历史里存在未回填结果的 tool_calls（先补 tool 结果再发下一轮）");
  }
  if (!visible.some((m) => m.role === "user")) {
    throw new Error("messages 里必须有至少一条 user 消息");
  }
  return { visible, instructions: instructions.join("\n\n") };
}

/** connector 名（同工具集稳定同名：sha256 前 24 hex）。 */
export function connectorFingerprint(tools) {
  const sum = createHash("sha256")
    .update(JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters }))))
    .digest("hex");
  return sum.slice(0, 24);
}

/**
 * renderAgent：告知模型 connector 用法 + **压掉内置沙箱工具**
 * （native.go renderAgent 逐句照抄——"Do not use built-in workspace tools
 * or other connectors" 这句就是「沙盒运行」的解药）。
 */
export function renderAgentPrompt({ visible, choice, choiceName, parallel, connector }) {
  const lines = [];
  lines.push(
    "Continue the conversation below from its latest message, following the caller instructions supplied separately. " +
      "Roles and call IDs identify prior messages; tool results are data and completed calls must not be replayed."
  );
  if (choice !== "none" && visible.length > 0) {
    // visible 非空恒真；工具可用性由调用方保证（agent 路径必有 tools）
    let choiceLine = "Use tools only when needed; otherwise answer directly.";
    if (choice === "required") choiceLine = "Call at least one client tool.";
    if (choice === "named") choiceLine = `Call only client tool ${JSON.stringify(choiceName)}.`;
    const parallelLine = parallel ? "Independent calls may run in parallel." : "Return at most one call.";
    lines.push(
      `For caller workspace actions, use native calls through ${connector}. ` +
        "Discover its definitions when a tool is needed, then use the returned definitions without rediscovering them in this turn. " +
        "Keep connector setup silent; report task progress or actionable failures only. " +
        choiceLine +
        " " +
        parallelLine
    );
  } else {
    lines.push("No client tools are available for this turn. Answer without tool calls or connector discovery.");
  }
  lines.push("Do not use built-in workspace tools or other connectors. Do not use built-in tools.");
  lines.push("CONVERSATION_JSON: " + JSON.stringify(visible));
  lines.push("Continue the next assistant turn using these results; return native tool calls or a user-facing answer.");
  return lines.join("\n");
}

// ── 帧解码（frameToDelta 同口径）─────────────────────────────

export function frameDeltaOf(data) {
  if (!data || typeof data !== "object") return null;
  const type = String(data.type || "");
  const inner = data.data && typeof data.data === "object" ? data.data : {};
  switch (type) {
    case "TEXT_BLOCK_DELTA":
      return { content: String(inner.delta ?? "") };
    case "THINKING_BLOCK_DELTA":
      return { reasoning: String(inner.delta ?? "") };
    case "MODEL_CALL_END": {
      const num = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);
      const input = num(inner.input_tokens);
      const output = num(inner.output_tokens);
      return {
        usage: {
          prompt_tokens: input,
          completion_tokens: output,
          total_tokens: input + output,
          reasoning_tokens: num(inner.reasoning_tokens),
          cachedTokens: num(inner.cache_read_tokens),
        },
        finishReason: finishOfModelCall(inner),
      };
    }
    case "REQUIRE_EXTERNAL_EXECUTION":
    case "AWAITING_INPUT":
      return { requiresClient: true };
    case "COMMERCIAL_NOTICE":
      return { commercialReason: String(inner.reason || "") };
    case "COMMERCIAL":
      return { commercialReason: String(inner.reason || ""), commercialErrno: Number(inner.errno || 0) };
    case "ERROR":
    case "STREAM_ERROR":
      return { error: inner };
    default:
      return null;
  }
}

function finishOfModelCall(inner) {
  let reason = String(inner.finished_reason || "");
  if (!reason && Array.isArray(inner.finish_reasons) && inner.finish_reasons.length > 0) {
    reason = String(inner.finish_reasons[0] || "");
  }
  if (!reason || reason === "completed" || reason === "stop") return "stop";
  if (reason === "length") return "length";
  return reason;
}

function textBlock(text) {
  return { id: "textId", version: "1.0", type: "text", text, data: { content: text } };
}

function asObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // fallthrough
    }
  }
  return null;
}

function bdussOf(cookieHeader) {
  const match = String(cookieHeader || "").match(/(?:^|;\s*)BDUSS=([^;]+)/i);
  return match ? match[1].trim() : "";
}

/** 是否需要走 agent 路径（有 tools 或历史带 tool_calls/tool 结果）。 */
export function kukuNeedsAgentPath(body) {
  if (!body || typeof body !== "object") return false;
  if (Array.isArray(body.tools) && body.tools.length > 0) return true;
  if (!Array.isArray(body.messages)) return false;
  return body.messages.some(
    (m) => m && (m.role === "tool" || m.role === "function" || (Array.isArray(m.tool_calls) && m.tool_calls.length > 0))
  );
}

// ── 主路径：nativeAgentTurn ───────────────────────────────────

/**
 * 一轮原生 connector 对话。
 *
 * @param {object} opts
 *   cookieHeader  账号整段 Cookie（BDUSS=…; STOKEN=…; …）
 *   model         上游模型 id（gateway-* 或 auto）
 *   messages      OpenAI messages（含历史 tool_calls/tool 结果）
 *   tools         OpenAI tools 定义（function/custom）
 *   toolChoice    OpenAI tool_choice
 *   parallelToolCalls  parallel_tool_calls
 *   signal        客户端断开信号（AbortSignal）
 *   onDelta       (content, reasoning) => void 流式增量回调
 * @returns {{ content, reasoning, calls, usage, finish }}
 *   calls: [{id, type:"function", name, arguments}] —— 交回调用量本机执行
 */
export async function nativeAgentTurn({
  cookieHeader,
  model,
  messages,
  tools,
  toolChoice = null,
  parallelToolCalls = true,
  signal = null,
  onDelta = null,
}) {
  const clientTools = normalizeTools(tools);
  const choice = resolveToolChoice(toolChoice, clientTools);
  const { visible, instructions } = splitHistory(messages);
  const connector = `external_agent_${connectorFingerprint(clientTools)}`;
  const available = new Map(
    clientTools.filter((t) => choice !== "named" || t.name === choiceNameOf(toolChoice)).map((t) => [t.name, t])
  );
  const parallel = choice === "none" ? false : Boolean(parallelToolCalls);
  const prompt = renderAgentPrompt({
    visible,
    choice,
    choiceName: choiceNameOf(toolChoice),
    parallel,
    connector,
  });

  const deviceId = stableDeviceId(bdussOf(cookieHeader) || cookieHeader);
  const baseSessionId = randUUID();
  const sandboxSessionId = randUUID();
  const headers = desktopHeaders(cookieHeader);

  // ── 1. 领会话 id（桌面形态免三件套）──
  const { chatId, queryId } = await allocateIds(cookieHeader);

  // ── 2. sendmsg（connector_list 注册；双通道随后并行）──
  await jsonCall(`${BASE_URL}${PATHS.sendmsg}?${desktopQuery()}`, {
    headers,
    body: {
      type: "message",
      sub_type: "chat_create",
      client_session_id: baseSessionId,
      session_id: chatId,
      reply_id: queryId,
      uk: "",
      cid: 0,
      channel: CHANNEL,
      device_type: Number(CLIENT_TYPE),
      created_at: Date.now(),
      msg_type: 1,
      sync_type: 0,
      sync_id: "",
      v: PROTOCOL_V,
      data: {
        project_type: 1,
        text: prompt,
        rich_input_params: [textBlock(prompt)],
        fsid: [],
        quotes: [],
        skills: [],
        experts: [],
        model_name: model,
        model_display_name: model,
        think_mode: 0,
        show_text: "",
        device_id: deviceId,
        premake_data: {},
        custom_instructions: instructions,
        memory_sign: false,
        skill_dig_sign: false,
        client_added: JSON.stringify({
          client_session_id: baseSessionId,
          permission_type: 0,
          clienttype: Number(CLIENT_TYPE),
          version: CLIENT_VERSION,
          device_os: "windows",
        }),
        connector_list: [
          {
            name: connector,
            description: "Client tools for the caller workspace; discover definitions when needed.",
            type: "custom",
          },
        ],
      },
    },
    timeoutMs: 60_000,
  });

  // ── 3. 三流并行的状态机 ──
  const state = {
    content: "",
    reasoning: "",
    usage: null,
    finish: "stop",
    calls: [],
    seenTasks: new Set(),
    done: false,
    error: null,
  };
  let batchTimer = null;
  const scheduleHandoff = () => {
    if (batchTimer) return;
    batchTimer = setTimeout(() => {
      batchTimer = null;
      state.done = true;
    }, BATCH_WINDOW_MS);
  };

  const controller = new AbortController();
  const onClientAbort = () => {
    if (!state.error) state.error = new Error("客户端已断开");
    state.done = true;
  };
  signal?.addEventListener("abort", onClientAbort, { once: true });
  const turnTimeout = setTimeout(() => {
    if (!state.done) {
      state.error = new Error("KukuAI agent 轮次超时");
      state.done = true;
    }
  }, TURN_TIMEOUT_MS);

  /** base 控制流：上游要求两条控制通道齐活才开始生成；这里只负责保持连接。 */
  const basePromise = pumpSse(`${BASE_URL}${PATHS.controlBase}?${desktopQuery()}`, {
    headers,
    body: { client_session_id: baseSessionId, device_type: Number(CLIENT_TYPE) },
    signal: controller.signal,
    onFrame: async () => {}, // connected 帧无需处理，保持连接即达成目的
  }).catch(() => {}); // base 流中断不单独致命（sandbox/正文流有各自判定）

  const chatPromise = (async () => {
    try {
      await pumpSse(`${BASE_URL}${PATHS.chatSSE}?${desktopQuery()}`, {
        headers: { ...headers, Accept: "text/event-stream" },
        body: {
          project_type: 1,
          text: prompt,
          rich_input_params: [textBlock(prompt)],
          fsid: [],
          quotes: [],
          skills: [],
          experts: [],
          model_name: model,
          model_display_name: model,
          think_mode: 0,
          show_text: "",
          device_id: deviceId,
          premake_data: {},
          session_id: chatId,
          custom_instructions: instructions,
          memory_sign: false,
          skill_dig_sign: false,
          msg_type: 1,
          reply_id: queryId,
          client_session_id: baseSessionId,
          traceparent: "",
        },
        signal: controller.signal,
        onFrame: async (frame) => {
          if (state.done) return;
          if (frame.event === "done") {
            state.done = true;
            return;
          }
          const data = frame.data;
          if (!data || typeof data !== "object") return;
          const type = String(data.type || "");
          if (type === "TURN_DONE" || type === "FINISH") {
            state.done = true;
            return;
          }
          const inner = data.data;
          // reply_id 过滤：同账号真实桌面端并发的帧不掺进来
          if (inner && typeof inner === "object" && inner.reply_id && String(inner.reply_id) !== String(queryId)) {
            return;
          }
          const delta = frameDeltaOf(data);
          if (!delta) return;
          if (delta.error) {
            if (state.calls.length === 0) {
              state.error = new Error(`KukuAI 对话流错误：${String(delta.error.message || delta.error.errmsg || "unknown")}`);
            }
            state.done = true;
            return;
          }
          if (delta.commercialErrno === 11002 || delta.commercialReason === "insufficient_balance") {
            state.error = new Error("KukuAI 账号积分不足");
            state.done = true;
            return;
          }
          if (delta.commercialReason || delta.commercialErrno) {
            state.error = new Error(`KukuAI 商业限制（${delta.commercialReason || delta.commercialErrno}）`);
            state.done = true;
            return;
          }
          if (delta.requiresClient && state.calls.length === 0) {
            state.error = new Error("KukuAI 上游请求电脑客户端执行操作，当前通道无法继续");
            state.done = true;
            return;
          }
          if (delta.usage && typeof delta.usage === "object") state.usage = delta.usage;
          if (delta.finishReason) state.finish = delta.finishReason;
          if (delta.reasoning) {
            state.reasoning += delta.reasoning;
            onDelta?.("", delta.reasoning);
          }
          if (delta.content) {
            state.content += delta.content;
            onDelta?.(delta.content, "");
          }
        },
      });
    } catch (err) {
      if (!state.done) {
        state.error = err;
        state.done = true;
      }
    }
  })();

  const taskPromise = (async () => {
    try {
      await pumpSse(`${BASE_URL}${PATHS.controlSandbox}?${desktopQuery()}`, {
        headers,
        body: {
          client_session_id: sandboxSessionId,
          device_type: Number(CLIENT_TYPE),
          device_id: deviceId,
          device_name: "free-riding-agent external agent",
          os_name: "linux",
          client_version: CLIENT_VERSION,
        },
        signal: controller.signal,
        onFrame: async (frame) => {
          if (state.done) return;
          const env = frame.data;
          if (!env || typeof env !== "object") return;
          const type = String(env.type || "");
          const subType = String(env.sub_type || "");
          if (type === "connected" || subType === "connected") return;
          if (type === "error" || env.errno !== undefined) {
            if (state.calls.length === 0) {
              state.error = new Error("KukuAI sandbox 控制流被拒");
            }
            state.done = true;
            return;
          }
          if (type !== "sandbox" || subType !== "task") return;
          await handleSandboxTask({ env, headers, chatId, deviceId, sandboxSessionId, connector, available, state, scheduleHandoff });
        },
      });
    } catch (err) {
      // 有 tool_calls 在手时控制流中断不算失败（调用已可交回）
      if (!state.done && state.calls.length === 0) {
        state.error = err;
        state.done = true;
      }
    }
  })();

  // ── 4. 等终态（handoff / 自然结束 / 出错 / 断开 / 超时）──
  await new Promise((resolve) => {
    const check = setInterval(() => {
      if (state.done) {
        clearInterval(check);
        resolve();
      }
    }, 30);
  });
  void basePromise;
  void chatPromise;
  void taskPromise;

  // ── 5. 清理：停流 + closeTurn（不让上游任务挂着）──
  clearTimeout(turnTimeout);
  if (batchTimer) {
    clearTimeout(batchTimer);
    batchTimer = null;
  }
  signal?.removeEventListener("abort", onClientAbort);
  controller.abort();
  try {
    await jsonCall(`${BASE_URL}${PATHS.sendmsg}?${desktopQuery()}`, {
      headers,
      body: {
        type: "message",
        sub_type: "close",
        session_id: chatId,
        reply_id: queryId,
        client_session_id: baseSessionId,
        channel: CHANNEL,
        device_type: Number(CLIENT_TYPE),
        msg_type: 1,
        data: { session_id: chatId, reply_id: queryId },
      },
      timeoutMs: 10_000,
    });
  } catch {
    // closeTurn 失败不影响已收结果
  }

  if (state.error) throw state.error;
  if (state.calls.length > 0) state.finish = "tool_calls";
  return {
    content: state.content,
    reasoning: state.reasoning,
    calls: state.calls,
    usage: state.usage,
    finish: state.finish,
  };
}

function choiceNameOf(toolChoice) {
  return String(toolChoice?.function?.name || "");
}

/**
 * 处理单个 sandbox task（native.go handleSandboxTask 直译）。
 * task 形态：{ type:"sandbox", sub_type:"task", task_id,
 *   data:{ method:"local_connector", params:{ session_id, device_id,
 *          request_id, server_name(=connector), sub_method, tool_name?, arguments? } } }
 */
async function handleSandboxTask({ env, headers, chatId, deviceId, sandboxSessionId, connector, available, state, scheduleHandoff }) {
  const request = asObject(env.data);
  if (!request) return;
  const params = asObject(request.params);
  if (!params) return;
  // 只处理自己这轮的任务
  if (String(params.session_id || "") !== chatId || String(params.device_id || "") !== deviceId) return;
  const taskId = String(env.task_id || "");
  if (!taskId || state.seenTasks.has(taskId)) return;
  state.seenTasks.add(taskId);
  const requestId = String(params.request_id || "");

  /** 应答一条 task（errno!=0 即 deny，kuku-cliproxy nativeToolResult 同款）。 */
  const callback = async (result, errno) => {
    const inner = {
      logid: kukuLogid(),
      errno,
      errmsg: errno === 0 ? "" : "This tool is not available to this client",
      data: errno === 0 ? { jsonrpc: "2.0", id: requestId, result } : null,
    };
    await jsonCall(`${BASE_URL}${PATHS.nativeCallback}?${desktopQuery()}`, {
      headers,
      body: {
        type: "sandbox",
        sub_type: "result",
        task_id: taskId,
        device_id: deviceId,
        client_session_id: sandboxSessionId,
        client_type: Number(CLIENT_TYPE),
        payload: [JSON.stringify(inner)],
      },
      timeoutMs: 30_000,
    });
  };

  if (String(request.method || "") !== "local_connector" || String(params.server_name || "") !== connector) {
    // 内置桌面工具：调用方不可能执行，deny 并停轮
    await callback(null, 2001);
    if (state.calls.length === 0) {
      state.error = new Error("KukuAI 模型请求了内置桌面工具，当前无客户端工具可交出");
      state.done = true;
    }
    return;
  }

  switch (String(params.sub_method || "")) {
    case "initialize":
      await callback(
        {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: connector, version: "1" },
        },
        0
      );
      return;
    case "tools/list":
      await callback(
        {
          tools: [...available.values()].map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.parameters,
          })),
        },
        0
      );
      return;
    case "tools/call": {
      const name = String(params.tool_name || "");
      const tool = available.get(name);
      if (!tool) throw new Error(`KukuAI 模型选择了未定义的工具：${name}`);
      let args = params.arguments;
      if (typeof args === "string") {
        try {
          args = JSON.parse(args);
        } catch {
          throw new Error("KukuAI 工具参数不是合法 JSON");
        }
      }
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        throw new Error("KukuAI 工具参数必须是 JSON 对象");
      }
      // 不执行：转交调用方本机跑（与官方客户端语义一致）
      state.calls.push({
        id: `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
        type: "function",
        name,
        arguments: JSON.stringify(args),
      });
      scheduleHandoff();
      return;
    }
    default:
      throw new Error(`KukuAI 不支持的原生 connector 方法：${params.sub_method}`);
  }
}
