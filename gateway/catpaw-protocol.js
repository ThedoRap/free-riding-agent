// CatPaw 上游协议层：模型目录、工具归一化、消息归一化、SSE 累积差分。
//
// ── 为什么重写（2026-10-22）────────────────────────────────────
// 旧实现走 `nocode.cn/api/chat/create` + `agent-stream` + 轮询 history：
//   · 上游会自己跑完整个沙箱循环（调 list_dir/read_file 读它自己的 Vite 模板
//     项目），工具结果回不到客户端，表现为「只答一句就结束」；
//   · 网关只能靠「抢在它自执行前把调用截走」这种依赖时序的补救手段；
//   · prompt 还有约 64K 字符的硬上限。
//
// 新实现改用桌面端真实协议：round（提交消息）→ event(running) → turn（SSE）
// → event(completed)。实测（2026-10-22）：
//   · turn 在 2.2 秒内返回，且直接给出**客户端工具名**与客户端格式参数
//     （如 toolName="Glob"、toolParams={"pattern":"*"}）；
//   · 上游不再跑自己的沙箱工具，工具执行权真正回到客户端；
//   · SSE 是**累积值**（每个事件带「到目前为止的全部内容」），需做后缀差分；
//   · 无 prompt 长度上限问题（内容按结构化消息提交，不再折叠成单条文本）。
//
// 三条硬约束（来自上游行为，违反会卡死会话）：
//   1. 每个轮次结束必须 event(completed)，否则会话停在上游「执行中」，
//      下一轮 round 被拒（"会话正在执行中，无法创建新轮次"）；
//      例外：本轮返回了工具调用时**不报** completed —— 该轮在上游语义里
//      还没结束，客户端马上带 tool 结果回来续接。
//   2. turn 的 SSE 必须消费到服务端关闭连接（message.finished=true ≠ 结束）。
//   3. 同一 session 已有流式请求在跑 → 新请求用独立 conversation。

import { randomUUID } from "node:crypto";

export const CATPAW_BASE_URL = "https://ai.catpaw.meituan.com";
/** 上游 appkey：标识「外部版 CatPaw 客户端」。 */
export const CATPAW_APP_KEY = "fe_com.sankuai.catpaw.external.front";
/** 桌面端客户端版本（X-Agent-Version）。 */
export const CATPAW_CLIENT_VERSION = "1.0.1";
const TOOL_VERSION = "2.0.2";
const MODE = "CATX_APP";
const SOURCE = "CatX";
const PERMISSION_MODE = "unsafeBypassPermissions";

/** 上游 modelType 数字 ID（营销名 → 内部 ID）。**写错不会报错，只会打到别的模型**。 */
export const MODEL_TYPES = {
  auto: 0,
  "LongCat-2.0": 77,
  "glm-5.3": 89,
  "glm-5.3-flash": 91,
  "glm-5.3-flashx": 98,
  "deepseek-v4.1-flash": 97,
  "deepseek-v4-pro": 64,
  "MiniMax-M3": 70,
  "MiniMax-M3.1-Flash": 10002518,
  "kimi-k3": 83,
};

/** 模型名归一化：小写 + 空白/下划线/点 → 连字符（容忍 "GLM 5.3 Flash" 这类变体）。 */
export function normalizeModelName(value) {
  return String(value || "").trim().replace(/[\s_.]+/g, "-").toLowerCase();
}

/** 目录缓存：模型营销名 → modelTypeId。启动时用静态表兜底，拉到远程后覆盖。 */
let remoteModelTypes = null;
let remoteFetchedAt = 0;
const CATALOG_TTL_MS = 15 * 60 * 1000;

export function setRemoteModelTypes(map) {
  if (map && typeof map === "object") {
    remoteModelTypes = { ...(remoteModelTypes || {}), ...map };
    remoteFetchedAt = Date.now();
  }
}

export function remoteModelTypesSnapshot() {
  return { map: remoteModelTypes ? { ...remoteModelTypes } : null, fetchedAt: remoteFetchedAt };
}

export function catalogStale() {
  return !remoteFetchedAt || Date.now() - remoteFetchedAt > CATALOG_TTL_MS;
}

/**
 * 解析模型名 → 上游 modelType。
 * 解析顺序：远程目录 → 静态表 → 纯数字原样用 → auto。
 */
export function resolveModelType(modelName) {
  const raw = String(modelName || "").trim();
  if (!raw) return { modelType: MODEL_TYPES.auto, displayName: "auto" };
  // 已经是数字 ID：原样用（上游按数字识别）
  if (/^\d+$/.test(raw)) return { modelType: Number(raw), displayName: raw };
  const norm = normalizeModelName(raw);
  if (remoteModelTypes) {
    for (const [name, id] of Object.entries(remoteModelTypes)) {
      if (normalizeModelName(name) === norm) return { modelType: Number(id), displayName: name };
    }
  }
  for (const [name, id] of Object.entries(MODEL_TYPES)) {
    if (normalizeModelName(name) === norm) return { modelType: Number(id), displayName: name };
  }
  return { modelType: MODEL_TYPES.auto, displayName: raw };
}

/** 上游协议错误：带上游码，便于终态上报与排查。 */
export class CatPawProtocolError extends Error {
  constructor(message, { status = 502, code = null, unifyCode = null } = {}) {
    super(message);
    this.name = "CatPawProtocolError";
    this.status = status;
    this.code = code;
    this.unifyCode = unifyCode;
  }
}

/** 归一化 HTTP 状态：4xx 原样透传，其余一律 502。 */
export function normalizeStatus(status) {
  const n = Number(status) || 502;
  return n >= 400 && n < 500 ? n : 502;
}

/** 上游请求头（round / event / turn 共用）。 */
export function catpawHeaders(token, uid, accept = "application/json") {
  const headers = {
    accept,
    "content-type": "application/json",
    "M-TRACEID": randomUUID().replace(/-/g, ""),
    "M-APPKEY": CATPAW_APP_KEY,
    "gray-set": "new-agent-sdk",
    enableHeartBeat: "true",
    "X-Agent-Version": CATPAW_CLIENT_VERSION,
  };
  if (token) headers.cookie = `X-Passport-Token=${token}`;
  if (uid) headers["user-uid"] = String(uid);
  return headers;
}

/** 解包上游 `{code, unifyCode, msg, data, success}` 包装。 */
export function unwrapApiData(json) {
  if (!json || typeof json !== "object") return json;
  if (json.success === false || (json.code != null && json.code !== 0)) {
    const message = String(json.msg || json.message || "上游返回失败");
    throw new CatPawProtocolError(message, {
      status: 502,
      code: typeof json.code === "number" ? json.code : null,
      unifyCode: typeof json.unifyCode === "number" ? json.unifyCode : null,
    });
  }
  return json.data !== undefined ? json.data : json;
}

// ---------------------------------------------------------------------------
// 工具归一化：OpenAI tools → 上游 toolConfigs
// ---------------------------------------------------------------------------

const NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * OpenAI `tools` → 上游 `toolConfigs[]`。
 * 字段映射：name→name、description→description（截 8000）、parameters→inputSchema，
 * 外加常量 enable/fromClient = true（客户端工具一律启用）。
 *
 * `strict: true` 直接拒绝：上游没有「强制按 schema 输出」的开关，
 * 声称支持等于骗客户端（客户端以为拿到结构性保证，实际没有）。
 */
export function toToolConfigs(rawTools) {
  if (rawTools == null) return [];
  if (!Array.isArray(rawTools)) throw new CatPawProtocolError("tools 必须是数组", { status: 400 });
  const seen = new Set();
  return rawTools.map((tool, index) => {
    const fn = tool?.type === "function" ? tool.function : tool?.function;
    if (!fn || typeof fn !== "object") {
      throw new CatPawProtocolError(`tools[${index}] 只支持 type=function`, { status: 400 });
    }
    const name = String(fn.name || "");
    if (!NAME_RE.test(name)) {
      throw new CatPawProtocolError(`tools[${index}].function.name 无效`, { status: 400 });
    }
    if (seen.has(name)) {
      throw new CatPawProtocolError(`tools[${index}] 重复的工具名称: ${name}`, { status: 400 });
    }
    seen.add(name);
    if (fn.strict === true) {
      throw new CatPawProtocolError(`tools[${index}].function.strict=true 暂不支持`, { status: 400 });
    }
    const schema = fn.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters)
      ? fn.parameters
      : { type: "object", properties: {} };
    const config = { name, enable: true, inputSchema: schema, fromClient: true };
    if (fn.description) config.description = String(fn.description).slice(0, 8000);
    return config;
  });
}

/** 解析 tool_choice，返回 { mode, function }。 */
export function parseToolChoiceMode(raw) {
  if (raw == null) return { mode: "auto", function: null };
  if (typeof raw === "string") {
    if (raw === "none") return { mode: "none", function: null };
    if (raw === "required") return { mode: "required", function: null };
    return { mode: "auto", function: null };
  }
  if (typeof raw === "object") {
    const name = raw.function?.name;
    if (raw.type === "function" && name) return { mode: "function", function: String(name) };
  }
  return { mode: "auto", function: null };
}

/** 按 tool_choice 选出本轮下发给上游的工具集。 */
export function selectToolConfigs(all, choice) {
  if (choice.mode === "none") return [];
  if (choice.mode === "function") {
    const hit = all.filter((t) => t.name === choice.function);
    if (!hit.length) {
      throw new CatPawProtocolError(`tool_choice 指定的工具不存在: ${choice.function}`, { status: 400 });
    }
    return hit;
  }
  if (choice.mode === "required" && all.length === 0) {
    throw new CatPawProtocolError("tool_choice 要求至少提供一个 function 工具", { status: 400 });
  }
  return all;
}

// ---------------------------------------------------------------------------
// 消息归一化：OpenAI messages → 上游消息数组
// ---------------------------------------------------------------------------

/** 取消息文本（content 可能是字符串或分块数组）。 */
export function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((p) => p?.type === "text").map((p) => p.text || "").join("\n");
  }
  return "";
}

/** 把工具调用参数规范成 JSON 字符串。 */
export function canonicalArgs(value) {
  if (value == null) return "{}";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "{}";
    try {
      JSON.parse(trimmed);
      return trimmed;
    } catch {
      return JSON.stringify({ _raw: trimmed });
    }
  }
  try {
    return JSON.stringify(value);
  } catch {
    return "{}";
  }
}

/**
 * OpenAI messages → 上游消息数组。
 *
 * 上游每条消息形如：
 *   user      { type:"user",      messageId, content:[text|image],  finished }
 *   assistant { type:"assistant", messageId, content:[text|tool_use], finished }
 *   tool      { type:"tool",      messageId, content:[tool_result],  finished }
 *
 * `messageId` 必须非空（上游逐条校验 "messageId 不能为空"），
 * 客户端给了就用它的 id，没给就生成随机 UUID。
 */
export function toUpstreamMessages(messages) {
  const out = [];
  for (const [index, message] of (Array.isArray(messages) ? messages : []).entries()) {
    const messageId = String(message?.messageId || message?.id || "").trim() || randomUUID();
    const role = message?.role;
    if (role === "system" || role === "developer") {
      // system 不进消息列表：它由调用方放进 systemPromptContext
      continue;
    }
    if (role === "user") {
      const text = messageText(message);
      if (!text.trim() && !hasImage(message)) continue;
      out.push({
        type: "user",
        messageId,
        content: userContent(message, text),
        finished: true,
      });
      continue;
    }
    if (role === "assistant") {
      const content = [];
      const text = messageText(message);
      const reasoning = message?.reasoning_content ?? message?.reasoningContent;
      if (typeof reasoning === "string" && reasoning) {
        // reasoningContent 挂在首个 text 块上；没有 text 块就补一个空块承载
        if (text) content.push({ type: "text", text, reasoningContent: reasoning });
        else content.push({ type: "text", text: "", reasoningContent: reasoning });
      } else if (text) {
        content.push({ type: "text", text });
      }
      for (const call of message?.tool_calls || []) {
        const name = call?.function?.name;
        if (!name) continue;
        content.push({
          type: "tool_use",
          toolCallId: String(call.id || randomUUID()),
          toolName: String(name),
          toolParams: canonicalArgs(call?.function?.arguments),
        });
      }
      if (!content.length) continue;
      out.push({ type: "assistant", messageId, content, finished: true });
      continue;
    }
    if (role === "tool") {
      const callId = String(message?.tool_call_id || message?.toolCallId || "").trim();
      if (!callId) {
        throw new CatPawProtocolError(`messages[${index}] tool_call_id 缺失`, { status: 400 });
      }
      out.push({
        type: "tool",
        messageId,
        content: [{
          type: "tool_result",
          toolCallId: callId,
          ...(message?.name ? { toolName: String(message.name) } : {}),
          toolResult: toolResultText(message),
        }],
        finished: true,
      });
      continue;
    }
    // 其它角色忽略（未知角色不该让整个请求失败）
  }
  return out;
}

function hasImage(message) {
  return Array.isArray(message?.content) && message.content.some((p) => p?.type === "image_url" || p?.type === "image");
}

function userContent(message, text) {
  const blocks = [];
  if (text) blocks.push({ type: "text", text });
  for (const part of Array.isArray(message?.content) ? message.content : []) {
    if (part?.type === "image_url" && part.image_url?.url) {
      blocks.push({ type: "image_url", imageUrl: part.image_url.url });
    }
  }
  return blocks.length ? blocks : [{ type: "text", text: "" }];
}

/** tool 结果文本：字符串直用，数组拼接，对象序列化。 */
export function toolResultText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part?.type === "text") return part.text || "";
        try {
          return JSON.stringify(part);
        } catch {
          return "";
        }
      })
      .join("\n");
  }
  if (content && typeof content === "object") {
    try {
      return JSON.stringify(content);
    } catch {
      return "";
    }
  }
  return "";
}

/** 从消息里抽 system 提示词（进 systemPromptContext.systemPromptOverride）。 */
export function extractSystemPrompt(messages) {
  const parts = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role !== "system" && message?.role !== "developer") continue;
    const text = messageText(message);
    if (text.trim()) parts.push(text);
  }
  return parts.length ? parts.join("\n\n") : null;
}

// ---------------------------------------------------------------------------
// SSE 累积差分
// ---------------------------------------------------------------------------

/**
 * 解析一条 SSE data 载荷。
 * 上游 turn 的事件形如 `{"conversationId":…,"message":{…}}`，
 * 也可能是 `{"code":…,"msg":…}` 形式的错误。
 */
export function parseTurnEvent(payload) {
  if (!payload || payload === "[DONE]") return null;
  let json;
  try {
    json = JSON.parse(payload);
  } catch {
    return null;
  }
  if (json.success === false || (json.code != null && json.code !== 0)) {
    return {
      error: new CatPawProtocolError(String(json.msg || "上游返回失败"), {
        code: typeof json.code === "number" ? json.code : null,
        unifyCode: typeof json.unifyCode === "number" ? json.unifyCode : null,
      }),
    };
  }
  const message = json.message || json.data?.message;
  if (!message) return null;
  // usage 挂在事件的**同级** contextInfo 上（实测）：
  //   {message:{…}, contextInfo:{totalUsageTokens, usage:{prompt_tokens, completion_tokens,
  //    total_tokens, cache_write_tokens, cache_read_tokens, credit_cost}}}
  return { message, contextInfo: json.contextInfo || json.data?.contextInfo || null };
}

/**
 * 累积值 → 增量的差分器。
 *
 * 上游每个事件的 text / reasoningContent / toolParams 都是「到目前为止的全部
 * 内容」，而 OpenAI 客户端要的是增量。直接把事件文本当 delta 下发会让客户端
 * 看到重复内容（文本不断翻倍）。
 */
export class TurnDiff {
  constructor() {
    this.text = "";
    this.reasoning = "";
    this.calls = new Map(); // toolCallId → 已下发的参数长度与名字
    this.finished = false;
    this.messageId = null;
    this.status = null;
  }

  /**
   * 消费一条上游消息，返回本次要下发的内容。
   * @returns {{ text: string, reasoning: string, calls: Array<{id,name,delta,first:boolean}>, finished: boolean }}
   */
  consume(message) {
    if (!message) return { text: "", reasoning: "", calls: [], finished: false };
    this.messageId = message.messageId || this.messageId;
    if (message.status != null) this.status = message.status;

    let textDelta = "";
    let reasoningDelta = "";
    const callDeltas = [];

    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === "text") {
        const full = String(block.text || "");
        if (full.length > this.text.length && full.startsWith(this.text)) {
          textDelta += full.slice(this.text.length);
          this.text = full;
        } else if (full !== this.text) {
          // 上游改写/重置了文本（少见）：整体替换，按新值全量下发
          this.text = full;
          textDelta += full;
        }
        const reasoning = block.reasoningContent ?? block.reasoning;
        if (typeof reasoning === "string" && reasoning.length > this.reasoning.length) {
          reasoningDelta += reasoning.slice(this.reasoning.length);
          this.reasoning = reasoning;
        }
      } else if (block?.type === "tool_use") {
        const id = String(block.toolCallId || "");
        if (!id) continue;
        const name = String(block.toolName || "");
        const params = String(block.toolParams || "");
        const prev = this.calls.get(id);
        if (!prev) {
          this.calls.set(id, { name, sent: params });
          callDeltas.push({ id, name, delta: params, first: true });
        } else if (params.length > prev.sent.length && params.startsWith(prev.sent)) {
          const delta = params.slice(prev.sent.length);
          prev.sent = params;
          if (name && name !== prev.name) prev.name = name;
          callDeltas.push({ id, name: prev.name, delta, first: false });
        } else if (params !== prev.sent) {
          // 参数被整体改写：先补完旧值再发新值（保持前缀递增语义）
          const delta = params.slice(prev.sent.length);
          prev.sent = params;
          callDeltas.push({ id, name: prev.name, delta, first: false });
        }
      }
    }

    const finished = message.finished === true;
    this.finished = finished;
    return { text: textDelta, reasoning: reasoningDelta, calls: callDeltas, finished };
  }

  /** 本轮产出的全部工具调用（收尾时用）。 */
  toolCalls() {
    return [...this.calls.entries()].map(([id, v]) => ({ id, name: v.name, arguments: v.sent }));
  }

  hasToolCalls() {
    return this.calls.size > 0;
  }
}

/**
 * 从 turn 事件的 contextInfo 里读 usage。
 *
 * 上游字段（实测 2026-10-22）：
 *   contextInfo.totalUsageTokens —— 会话累计占用
 *   contextInfo.usage.prompt_tokens      —— 本轮增量输入
 *   contextInfo.usage.completion_tokens
 *   contextInfo.usage.total_tokens       —— 等于 totalUsageTokens（累计值）
 *   contextInfo.usage.cache_read_tokens / cache_write_tokens
 *
 * 客户端要的是「本次请求的完整输入」，所以：
 *   prompt_tokens = total - completion（用累计值反推，才是本次真实输入规模）。
 * 直接用上游的 prompt_tokens 会严重低估（实测 138 vs 真实约 23050）。
 */
export function usageFromContextInfo(contextInfo) {
  if (!contextInfo || typeof contextInfo !== "object") return null;
  const u = contextInfo.usage;
  if (!u || typeof u !== "object") return null;
  const completion = Number(u.completion_tokens) || 0;
  const total = Number(contextInfo.totalUsageTokens) || Number(u.total_tokens) || 0;
  let prompt = Number(u.prompt_tokens) || 0;
  if (total > completion) prompt = total - completion;
  const cacheRead = Number(u.cache_read_tokens) || 0;
  const cacheWrite = Number(u.cache_write_tokens) || 0;
  if (prompt <= 0 && completion <= 0) return null;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    cached_tokens: cacheRead,
    cache_creation_tokens: cacheWrite,
  };
}
