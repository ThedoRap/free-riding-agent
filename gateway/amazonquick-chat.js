/**
 * Amazon Quick 聊天适配：OpenAI Chat 请求 ⇄ Quick 回合。
 *
 * ── 移植来源
 *   消息转换：参考 quick2api internal/prompt/convert.go:159-407（工具指令、tool_choice、
 *   response_format 与 transcript）、:482-571（collectTools / parseToolChoice）、
 *   :573-674（buildToolSystemDirective / parseResponseFormatDirective）、content 抽取
 *   :64-110。
 *   工具文本协议：internal/prompt/toolparser.go（→ gateway/amazonquick-toolparser.js）。
 *   响应行为：internal/server/openai.go 的 serveSSE :821-1109 与 serveNonStreaming
 *   :1112-1277（parser / stopFilter 接线、tool_calls 增量、finish_reason、content=null、
 *   usage 与空回答判定），usage 归一 :782-820（toOpenAIUsage）。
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
 * ── 本批支持 / 仍不支持
 *   · 已支持：tools / tool_choice / functions / function_call（工具清单写进
 *     custom_prompt，模型输出 <quick_tool_call> 文本块，在流里解析成 tool_calls）；
 *     response_format（json_object / json_schema 转成输出格式指令）；
 *     stop（流式与聚合两条路径都按命中位置截断并取消上游）；
 *     图片输入（Q5）：image_url / input_image / image 三类块经官方三步附件投递
 *     （上传 → 等 DLP 扫描 → 投递进会话）后，以附件元数据挂在对话帧第 0 段。
 *     文本仍走 convertMessages；图片在它之外单独收集（gateway/amazonquick-attachments.js）。
 *   · 仍不支持：视频 / 文档等非图片附件。
 *   · 超大请求的分段上下文（staging）在 gateway/amazonquick-staging.js 规划、
 *     gateway/amazonquick.js::executeQuickTurn 执行（Q4）。
 */

import { randomUUID } from "node:crypto";
import { logInfo, logWarn } from "./logbuf.js";
import { executeQuickTurn, DEFAULT_SURFACE_TYPE, WsTransportError } from "./amazonquick.js";
import { collectQuickImages, leadingSystemMessageCount, uploadQuickImages } from "./amazonquick-attachments.js";
import { loginFetchByRelayId } from "../net/login-scope.js";
import {
  resolveAmazonQuickModel,
  quickReasoningEffort,
} from "../models/amazonquick.js";
import { markQuotaExhausted } from "./quota-marker.js";
import {
  TOOL_CALL_OPEN_TAG,
  TOOL_CALL_CLOSE_TAG,
  ToolStreamParser,
  StopFilter,
  parseStopSequences,
} from "./amazonquick-toolparser.js";

/** 稳定错误码（客户端/日志据此识别，不随文案变化）。 */
export const AMQ_ERROR_CODES = Object.freeze({
  invalidJson: "invalid_request",
  accountIncomplete: "account_incomplete",
  noModel: "model_not_found",
  guardrail: "content_filter",
  frameTooLarge: "frame_too_large",
});

const NO_TOOL_DIRECTIVE =
  "[Direct API Mode] Respond directly as the assistant defined below. Do NOT invoke any built-in AWS Quick workspace, file, code, browser, memory, search, or connector tools; reply directly with text only.";

/** 无工具时 compactParts 的提示（参考实现 convert.go:213，逐字；末句比 NO_TOOL_DIRECTIVE 短）。 */
const NO_TOOL_COMPACT_DIRECTIVE =
  "[Direct API Mode] Use the reference notes and context from earlier parts of this conversation. Do NOT invoke any built-in AWS Quick workspace, file, code, browser, memory, search, or connector tools; reply directly with text only.";

/* ══════════════════════════════════════════════════════════════
 * 消息转换（纯函数，单测覆盖）
 * ══════════════════════════════════════════════════════════════ */

/**
 * 抽取一条消息的文本（参考 convert.go:64-110；文本块用 `\n` 连接）。
 *
 * `images` 只是三类图片块的计数，保留给协议单测；
 * 真正抽图与命名在 gateway/amazonquick-attachments.js::collectQuickImages
 * （convertMessages 不改文本拼接口径，图片单独收集）。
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

/**
 * 历史消息里 tool_call 的 arguments（参考 ToolCallFunction.UnmarshalJSON + convert.go:328-345）。
 *
 * 参考实现分两步：
 *   ① UnmarshalJSON 把 arguments 规整成「一段 JSON 文本或空串」——缺省 / JSON
 *      null / 空白 → 空串；JSON 字符串字面量 → 取解出的那层内容；其余保留原文；
 *   ② convert.go 再用 json.Valid 判断这段文本：合法就作为 JSON 对象 / 值内嵌
 *      （`"arguments":{"a":1}`），不合法才作为字符串内嵌。
 * Q1 漏了这一步，合法 JSON 字符串被二次编码成了字符串
 * （`"arguments":"{\"a\":1}"`），模型会把参数当成一个字符串而不是对象。
 *
 * 客户端直接传对象 / 数组 / 数字（不合规范但常见，参考 UnmarshalJSON 的容错）时：
 * null / 空 → `""`；否则原值（渲染成对应 JSON 值）。
 */
function renderToolArguments(args) {
  if (args === undefined || args === null) return "";
  if (typeof args !== "string") return args;
  let text = args.trim();
  if (text === "" || text === "null") return "";
  // ① 只解一层 JSON 字符串字面量（Go 的 json.Unmarshal 到 string 同语义）。
  try {
    const decoded = JSON.parse(text);
    if (typeof decoded === "string") text = decoded;
  } catch { /* 不是合法 JSON：保留原文 */ }
  // ② 合法 JSON → 内嵌为值；否则作为字符串内嵌。
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * 收集工具清单（参考 convert.go:473-503 的 collectTools）。
 *
 * 两种形状都收：OpenAI 的 `{type:"function", function:{…}}` 与 Responses 风格的
 * 扁平 `{name, description, parameters}`；旧式 `functions` 追加在最后。
 * 按 trim 后的 name 去重，空名跳过。
 *
 * @param {object} body OpenAI Chat 请求体
 * @returns {Array<{name:string, description:string, parameters:unknown}>}
 */
export function collectTools(body) {
  const out = [];
  const seen = new Set();
  const add = (fd) => {
    const name = typeof fd?.name === "string" ? fd.name.trim() : "";
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push({
      name,
      description: typeof fd.description === "string" ? fd.description : "",
      parameters: fd.parameters === undefined ? null : fd.parameters,
    });
  };
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  for (const t of tools) {
    if (!t || typeof t !== "object") continue;
    if (t.function && typeof t.function === "object" && String(t.function.name ?? "").trim()) {
      add(t.function);
      continue;
    }
    if (String(t.name ?? "").trim()) add(t);
  }
  const functions = Array.isArray(body?.functions) ? body.functions : [];
  for (const f of functions) {
    if (f && typeof f === "object") add(f);
  }
  return out;
}

/**
 * tool_choice 对象的字段类型校验（模拟 Go json.Unmarshal 到结构体的严格性）。
 *
 * 参考实现把整个对象 Unmarshal 进一个具体结构体：任何一个字段类型不匹配都会让
 * **整次解析失败**，随后返回 auto。JS 的松散读取会「尽力解读」，语义就漂了
 * （例如 `{type:123, function:{name:"x"}}` 在 Go 里是 auto，宽松读取会变成
 * function）。null 在 Go 里等价于缺省，这里同样放行。
 */
function toolChoiceShapeValid(obj) {
  const typeOk = (v) => v === undefined || v === null || typeof v === "string";
  const objOk = (v) => v === undefined || v === null
    || (typeof v === "object" && !Array.isArray(v));
  if (!typeOk(obj.type) || !typeOk(obj.name) || !objOk(obj.function)) return false;
  if (obj.function && !typeOk(obj.function.name)) return false;
  if (!objOk(obj.allowed_tools)) return false;
  if (obj.allowed_tools) {
    if (!typeOk(obj.allowed_tools.mode)) return false;
    const list = obj.allowed_tools.tools;
    if (list !== undefined && list !== null) {
      if (!Array.isArray(list)) return false;
      for (const sel of list) {
        if (!objOk(sel)) return false;
        if (sel && !typeOk(sel.name)) return false;
        if (sel && sel.function !== undefined && sel.function !== null) {
          if (!objOk(sel.function) || !typeOk(sel.function.name)) return false;
        }
      }
    }
  }
  return true;
}

/**
 * 解析 tool_choice / 旧式 function_call（参考 convert.go:505-579 的 parseToolChoice）。
 *
 * @param {unknown} toolChoice body.tool_choice（客户端可能传字符串或对象）
 * @param {unknown} functionCall body.function_call（旧式，仅当 tool_choice 为空时生效）
 * @returns {{mode:"auto"|"none"|"required"|"function", forcedName:string,
 *           allowedSubset:Set<string>|null}}
 */
export function parseToolChoice(toolChoice, functionCall) {
  let src = toolChoice;
  if (src === undefined || src === null) src = functionCall;
  if (src === undefined || src === null) {
    return { mode: "auto", forcedName: "", allowedSubset: null };
  }
  if (typeof src === "string") {
    const s = src.trim().toLowerCase();
    if (s === "none") return { mode: "none", forcedName: "", allowedSubset: null };
    if (s === "required" || s === "any") return { mode: "required", forcedName: "", allowedSubset: null };
    return { mode: "auto", forcedName: "", allowedSubset: null };
  }
  if (typeof src === "object" && !Array.isArray(src)) {
    // Go 的 json.Unmarshal 对类型不匹配的字段会让**整次解析失败**，参考实现因此
    // 落到末尾的 auto。这里对会被解释的字段做同样的严格校验（null 视为缺省）。
    if (!toolChoiceShapeValid(src)) {
      return { mode: "auto", forcedName: "", allowedSubset: null };
    }
    const type = typeof src.type === "string" ? src.type.trim().toLowerCase() : "";
    if (type === "none") return { mode: "none", forcedName: "", allowedSubset: null };
    if (type === "auto") return { mode: "auto", forcedName: "", allowedSubset: null };
    if (type === "required" || type === "any") return { mode: "required", forcedName: "", allowedSubset: null };
    if (type === "allowed_tools" && src.allowed_tools && typeof src.allowed_tools === "object") {
      const subset = new Set();
      const list = Array.isArray(src.allowed_tools.tools) ? src.allowed_tools.tools : [];
      for (const sel of list) {
        if (!sel || typeof sel !== "object") continue;
        let name = typeof sel.name === "string" ? sel.name.trim() : "";
        const fnName = sel.function && typeof sel.function.name === "string" ? sel.function.name.trim() : "";
        if (fnName !== "") name = fnName;
        if (name !== "") subset.add(name);
      }
      const mode = typeof src.allowed_tools.mode === "string"
        ? src.allowed_tools.mode.trim().toLowerCase()
        : "";
      // 空子集且不是 required：等价于不允许调用任何工具。
      if (subset.size === 0 && mode !== "required") {
        return { mode: "none", forcedName: "", allowedSubset: null };
      }
      if (mode === "required") return { mode: "required", forcedName: "", allowedSubset: subset };
      return { mode: "auto", forcedName: "", allowedSubset: subset };
    }
    const fnName = src.function && typeof src.function.name === "string" ? src.function.name.trim() : "";
    if (fnName !== "") return { mode: "function", forcedName: fnName, allowedSubset: null };
    const topName = typeof src.name === "string" ? src.name.trim() : "";
    if (topName !== "") return { mode: "function", forcedName: topName, allowedSubset: null };
  }
  return { mode: "auto", forcedName: "", allowedSubset: null };
}

/** 用 allowed_tools 子集过滤工具清单（参考 convert.go:163-171）。空子集 = 不过滤。 */
export function filterToolsBySubset(tools, subset) {
  if (!subset || subset.size === 0) return tools;
  return tools.filter((t) => subset.has(t.name));
}

/** 工具条目 → 单行 JSON（键序照 Go json.Marshal 的字母序：description/name/parameters）。 */
function toolEntryJSON(tool) {
  const parts = [];
  if (tool.description) parts.push(`"description":${JSON.stringify(tool.description)}`);
  parts.push(`"name":${JSON.stringify(tool.name)}`);
  if (tool.parameters !== undefined && tool.parameters !== null) {
    parts.push(`"parameters":${JSON.stringify(tool.parameters)}`);
  }
  return `{${parts.join(",")}}`;
}

/**
 * 工具指令文本（逐字照抄参考实现 convert.go:581-615 的 buildToolSystemDirective）。
 *
 * ★ JSON 序列化口径（有意为之的差异，产品决定）：
 *   参考实现用 Go 的 json.Marshal —— map 的键按字母序、字符串里的 `< > &`
 *   会被转义成 \u003c / \u003e / \u0026；本仓用 JSON.stringify —— 保持键的插入
 *   顺序、不做 HTML 转义。两者解析后语义等价。为了让**指令文本本身**与参考
 *   实现逐字一致，工具条目的键这里按 Go 的字母序手工拼装（description → name →
 *   parameters），而不是依赖调用方对象的键顺序。测试里对指令文本做逐字比对。
 *
 * 本批同时移植 buildCompactToolReminder / buildToolCatalogOnly（Q4 分段上下文
 * 的末帧 CP 与可分段正文，见下方两个函数）。
 */
export function buildToolSystemDirective(tools) {
  let sb = "";
  sb += "[Direct API Tool-Calling Mode]\n";
  sb += "CRITICAL RULES:\n";
  sb += "1. NEVER invoke any AWS Quick built-in tools (such as run_python, file_read, file_write, file_matches, web_search, kg_search, memory_*, browser_*, acp_*, etc.). Those host tools are DISABLED for this API caller.\n";
  sb += "2. You may ONLY invoke the caller-declared tools listed below by emitting EXACT XML-delimited JSON blocks:\n";
  sb += TOOL_CALL_OPEN_TAG;
  sb += "\n{\"name\": \"<exact_tool_name>\", \"arguments\": {<JSON object matching parameters schema>}}\n";
  sb += TOOL_CALL_CLOSE_TAG;
  sb += "\n";
  sb += "3. You may emit multiple ";
  sb += TOOL_CALL_OPEN_TAG;
  sb += " blocks in one turn for parallel tool calls. When calling tools, STOP IMMEDIATELY after the final ";
  sb += TOOL_CALL_CLOSE_TAG;
  sb += " and NEVER fabricate tool outputs.\n";
  sb += "4. Arguments MUST be valid JSON strictly following the tool's parameter schema.\n";
  sb += "\nDeclared Caller Tools:\n";
  for (const t of tools) sb += `- ${toolEntryJSON(t)}\n`;
  return sb;
}

/**
 * 紧凑工具提醒（逐字照抄参考实现 convert.go:638-654 的 buildCompactToolReminder）。
 *
 * 分段上下文时放进末帧的 compact custom_prompt：只保留规则与 XML 协议，
 * 工具清单本身由前面「reference notes」分段承载。
 */
export function buildCompactToolReminder() {
  let s = "";
  s += "[Direct API Tool-Calling Mode]\n";
  s += "Use the reference notes and declared caller tools provided in earlier parts of this conversation.\n";
  s += "CRITICAL RULES:\n";
  s += "1. NEVER invoke any AWS Quick built-in tools (run_python, file_read, file_write, file_matches, web_search, kg_search, memory_*, browser_*, acp_*, etc.).\n";
  s += "2. Invoke ONLY caller-declared tools using exact XML-delimited JSON blocks:\n";
  s += TOOL_CALL_OPEN_TAG;
  s += "\n{\"name\": \"<exact_tool_name>\", \"arguments\": {<JSON object matching parameters schema>}}\n";
  s += TOOL_CALL_CLOSE_TAG;
  s += "\n3. You may emit multiple ";
  s += TOOL_CALL_OPEN_TAG;
  s += " blocks for parallel calls; stop immediately after the final ";
  s += TOOL_CALL_CLOSE_TAG;
  s += " and NEVER fabricate tool outputs.";
  return s;
}

/**
 * 只有工具清单（逐字照抄参考实现 convert.go:617-636 的 buildToolCatalogOnly）。
 * 分段上下文时作为 stageable 正文的一部分（指令与规则放在末帧或前导分段）。
 */
export function buildToolCatalogOnly(tools) {
  let s = "";
  s += "Declared Caller Tools:\n";
  for (const t of tools) s += `- ${toolEntryJSON(t)}\n`;
  return s;
}

/**
 * response_format → 输出格式指令（参考 convert.go:655-674 的 parseResponseFormatDirective）。
 * 认不出的 type / 结构不合法一律返回空串（不报错）。
 */
export function parseResponseFormatDirective(responseFormat) {
  if (responseFormat === undefined || responseFormat === null) return "";
  if (typeof responseFormat !== "object" || Array.isArray(responseFormat)) return "";
  const type = typeof responseFormat.type === "string" ? responseFormat.type : "";
  if (type === "json_object") {
    return "[Output Format] Respond with a single valid JSON object only, with no surrounding markdown code fences or extra commentary.";
  }
  if (type === "json_schema") {
    // 参考实现把 RawMessage 原样内嵌：字段缺失 → 空串；显式 null → "null"。
    let schema = "";
    if (Object.prototype.hasOwnProperty.call(responseFormat, "json_schema")) {
      schema = JSON.stringify(responseFormat.json_schema ?? null);
    }
    return "[Output Format] Respond with a single valid JSON value strictly conforming to this JSON Schema, with no surrounding markdown fences or extra commentary:\n" + schema;
  }
  return "";
}

/**
 * OpenAI messages → Quick 的 custom_prompt + text（参考 convert.go:159-407）。
 *
 * custom_prompt 的拼接顺序照抄参考实现（缓存友好：静态指令在前、逐轮动态指令在后）：
 *   ① 工具指令（toolMode）或 NO_TOOL_DIRECTIVE
 *   ② 前导 system / developer（合并成一段）
 *   ③ tool_choice 的 REQUIRED / FORCED 指令（仅 toolMode）
 *   ④ response_format 指令
 *
 * 同时返回分段上下文（Q4）要用的四份变体（拼装规则照 convert.go:197-254）：
 *   compactCustomPrompt / toolInlineCustomPrompt / stageableSystemBody / stageableCustomBody。
 *
 * @param {Array} messages
 * @param {object} [opts]
 * @param {Array} [opts.tools] collectTools 的结果（已按 allowed_tools 子集过滤）
 * @param {string|object|null} [opts.toolChoice] 已解析的 mode 字符串，或原始 body.tool_choice
 * @param {string} [opts.forcedName] toolChoice 已经是 "function" 字符串时的工具名
 * @param {unknown} [opts.functionCall] 旧式 body.function_call（toolChoice 未给 mode 时生效）
 * @param {unknown} [opts.responseFormat] body.response_format 原值
 * @param {boolean|undefined} [opts.hasImages] 本次请求是否带了图片（collectQuickImages 的结论）。
 *   只在「单条 user 且文本为空」的回落判定里用：Go 是文本为空**且没有任何图片**
 *   才填 "Continue."（convert.go:259-262），纯图消息的 text 保持空串。
 *   不传时按「没有图片」处理（其它调用点行为不变）。
 * @returns {{customPrompt:string, compactCustomPrompt:string,
 *            toolInlineCustomPrompt:string, stageableSystemBody:string,
 *            stageableCustomBody:string, text:string, toolMode:boolean,
 *            allowedTools:Set<string>}}
 * @throws {Error & {code:string}} 结构不合法（没有 messages）
 */
export function convertMessages(messages, {
  tools = [], toolChoice = null, forcedName = "", functionCall = null, responseFormat = null,
  hasImages = undefined,
} = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    const err = new Error("messages 不能为空");
    err.code = AMQ_ERROR_CODES.invalidJson;
    throw err;
  }

  // toolChoice 允许两种形态：已解析的 mode 字符串（适配器入口路径），或原始
  // body.tool_choice（直接调用本函数时）。参考实现的 Convert 内部会自己调
  // parseToolChoice(req.ToolChoice, req.FunctionCall)，两种入口结果一致。
  const choice = typeof toolChoice === "string"
    ? { mode: toolChoice, forcedName }
    : parseToolChoice(toolChoice, functionCall);

  // ① 前导 system/developer 折进 custom_prompt（convert.go:179-195）
  //   连续段长度的判定与 collectQuickImages 共用 leadingSystemMessageCount
  //   （Go 对这段消息只取文本、丢弃图片，两处必须是同一套口径）。
  const leadingSystems = [];
  const leadingCount = leadingSystemMessageCount(messages);
  for (let idx = 0; idx < leadingCount; idx += 1) {
    const { text } = extractMessageContent(messages[idx]?.content);
    if (text.trim()) leadingSystems.push(text);
  }
  const rest = repackMessagesForTranscript(messages.slice(leadingCount));

  // 图片不再在这里报错：调用方（callAmazonQuickChat）用 collectQuickImages
  // 单独收集并在开回合前完成三步附件投递（见文件头）。

  // ② custom_prompt 与分段上下文用的四份变体（convert.go:198-254）
  const mode = choice.mode;
  const toolMode = Array.isArray(tools) && tools.length > 0 && mode !== "none";
  const toolSet = new Set(tools.map((t) => t.name));
  const cpParts = [];
  /** 末帧候选 CP：工具指令或紧凑提醒 + 前导 system + REQUIRED/FORCED + response_format */
  const compactParts = [];
  /** 工具指令（含完整清单）单独进末帧 CP 时用 */
  const toolInlineParts = [];
  /** 只有「前导 system + 超大 response_format」的可分段系统正文 */
  const stageableSystemParts = [];
  /** 工具清单 + 前导 system + 超大 response_format（全量可分段正文） */
  const stageableParts = [];
  if (toolMode) {
    const toolDir = buildToolSystemDirective(tools);
    cpParts.push(toolDir);
    toolInlineParts.push(toolDir);
    compactParts.push(buildCompactToolReminder());
    stageableParts.push(buildToolCatalogOnly(tools));
  } else {
    cpParts.push(NO_TOOL_DIRECTIVE);
    // 无工具时的 compact 提示（convert.go:211-221 第二句，逐字）
    compactParts.push(NO_TOOL_COMPACT_DIRECTIVE);
  }
  if (leadingSystems.length > 0) {
    const joinedSys = leadingSystems.join("\n\n");
    cpParts.push(joinedSys);
    stageableSystemParts.push(joinedSys);
    stageableParts.push(joinedSys);
  }
  if (toolMode && mode === "required") {
    const d = "[Tool Choice = REQUIRED] You MUST call at least one of the declared caller tools in this turn.";
    cpParts.push(d);
    toolInlineParts.push(d);
    compactParts.push(d);
  } else if (toolMode && mode === "function") {
    const d = `[Tool Choice = FORCED] You MUST call the declared tool named ${goQuote(choice.forcedName)} in this turn.`;
    cpParts.push(d);
    toolInlineParts.push(d);
    compactParts.push(d);
  }
  const rfDirective = parseResponseFormatDirective(responseFormat);
  if (rfDirective !== "") {
    cpParts.push(rfDirective);
    // Go 的 len() 是字节数：> 4000 字节的 response_format 不进末帧 CP，改为可分段正文。
    if (Buffer.byteLength(rfDirective, "utf8") <= 4000) {
      toolInlineParts.push(rfDirective);
      compactParts.push(rfDirective);
    } else {
      stageableSystemParts.push(rfDirective);
      stageableParts.push(rfDirective);
      const rfHint = "[Output Format] Follow the JSON Schema output format from the reference notes above, returning valid JSON only with no markdown fences.";
      toolInlineParts.push(rfHint);
      compactParts.push(rfHint);
    }
  }
  const customPrompt = cpParts.join("\n\n");
  const compactCustomPrompt = compactParts.join("\n\n");
  const toolInlineCustomPrompt = toolInlineParts.join("\n\n");
  const stageableSystemBody = stageableSystemParts.join("\n\n");
  const stageableCustomBody = stageableParts.join("\n\n");

  // allowedTools 与参考实现一致：从**过滤后的**工具列表构建（不在清单里的名字不被接受）。
  // 与 toolMode 无关地始终返回集合（空集与 null 在解析器里等价：都不启用白名单）。
  const result = {
    customPrompt,
    compactCustomPrompt,
    toolInlineCustomPrompt,
    stageableSystemBody,
    stageableCustomBody,
    toolMode,
    allowedTools: toolSet,
  };

  // ③ 单条 user 且无工具调用：原样作为 text（convert.go:257-274）
  const only = rest.length === 1 ? rest[0] : null;
  const onlyHasToolCalls = Array.isArray(only?.tool_calls) && only.tool_calls.length > 0;
  if (only && String(only.role || "").toLowerCase() === "user" && !onlyHasToolCalls && only.function_call == null) {
    let { text } = extractMessageContent(only.content);
    // Go 的回落条件：文本为空**且**这张消息没有任何图片（convert.go:259-262）。
    // 纯图消息在 Go 里 text 保持空串（图片另行上传），不能填 "Continue."。
    if (!text.trim() && hasImages !== true) text = "Continue.";
    return { ...result, text };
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
  } else if (toolMode) {
    // 工具模式下的结尾提示（参考 convert.go:387-392，逐字）
    lines.push("");
    lines.push(`Respond now as the assistant. Either provide your final response directly OR emit one or more ${TOOL_CALL_OPEN_TAG}...${TOOL_CALL_CLOSE_TAG} blocks to invoke caller tools.`);
  } else {
    lines.push("");
    lines.push("Respond now as the assistant. Do NOT wrap your reply in <turn> tags.");
  }

  return { ...result, text: lines.join("\n") };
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

/* ══════════════════════════════════════════════════════════════
 * rate_limited 指数退避（参考 store.go:724-756 的 MarkRateLimited / NoteSuccess）
 * ══════════════════════════════════════════════════════════════ */

/**
 * 每个账号的连续限流计数（参考 auth.Store 的 rateStreak；进程内即可，
 * 冷却的真正执行在上游层 setCooldown）。
 *
 * ★ 与参考实现的口径差异（如实记录）：
 *   参考实现 d = 1min << min(rateStreak, 4)，再封顶 15min（900s，store.go:726-744）；
 *   本仓 retry-after 走 upstream.js::retryAfterMs，那里把 retry-after 封顶在
 *   600s（10 分钟上限）。所以对外发出的秒数再按 600s 收紧：连续第 5 次起是
 *   600s（而不是参考实现的 900s），与上游层实际冷却时长一致。
 */
const RATE_LIMIT_STREAKS = new Map();

/** 参考实现的退避上限（store.go:733 的 15*time.Minute）。 */
const RATE_LIMIT_REFERENCE_MAX_SECONDS = 900;

/** 本仓上游层（upstream.js::retryAfterMs）对 retry-after 的 10 分钟上限。 */
const RATE_LIMIT_WIRE_MAX_SECONDS = 600;

/**
 * 记一次 rate_limited 并返回**实际写进 retry-after** 的秒数（参考 store.go:726-744）。
 * 参考退避：seconds = min(60 << min(streak, 4), 900)；调用后 streak 自增。
 * 本仓再按上游层 600s 上限收紧（见上方差异说明）。
 * @param {string} accountId
 * @returns {number}
 */
export function markQuickRateLimited(accountId) {
  const streak = RATE_LIMIT_STREAKS.get(accountId) || 0;
  const backoff = Math.min(60 << Math.min(streak, 4), RATE_LIMIT_REFERENCE_MAX_SECONDS);
  RATE_LIMIT_STREAKS.set(accountId, streak + 1);
  return Math.min(backoff, RATE_LIMIT_WIRE_MAX_SECONDS);
}

/**
 * 一次回合成功后清零该账号的限流计数（参考 store.go:746-756 的 NoteSuccess）。
 * @param {string} accountId
 */
export function noteQuickTurnSuccess(accountId) {
  if (accountId) RATE_LIMIT_STREAKS.delete(accountId);
}

/** 单测/进程复原用：清空所有计数（不改变生产冷却，只是模块内状态）。 */
export function resetQuickRateLimitStreaks() {
  RATE_LIMIT_STREAKS.clear();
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
 * @param {{emitted:boolean, account:object|null}} ctx
 */
export function quickErrorResponse(error, { emitted = false, account = null } = {}) {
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
    case "rate_limited": {
      // 短时限流：按账号连续次数做指数退避（60→120→240→480→600/900，见上）。
      // 没有 account.id（单测 / 无账号上下文）时不带 retry-after，行为同现状。
      const accountId = String(account?.id || "").trim();
      if (!accountId) return jsonError(429, "upstream_rate_limited", message);
      const seconds = markQuickRateLimited(accountId);
      logInfo("amazonquick", `rate_limited 退避 account=${accountId} seconds=${seconds}`);
      return jsonError(429, "upstream_rate_limited", message, { "retry-after": String(seconds) });
    }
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
 * 把外部 AbortSignal 转发到一个内部 controller。
 *
 * 用途：命中 stop 时网关自己要取消上游（参考 serveSSE/serveNonStreaming 的
 * `cancel()`），同时又不能丢掉客户端自带 signal 的取消语义。返回 detach，
 * 回合结束必须调用 —— 长生命周期的请求级 signal 上不能堆积死监听器。
 */
function linkAbortSignal(external, controller) {
  if (!external) return () => {};
  if (external.aborted) {
    controller.abort(external.reason);
    return () => {};
  }
  const onAbort = () => controller.abort(external.reason);
  external.addEventListener("abort", onAbort, { once: true });
  return () => external.removeEventListener("abort", onAbort);
}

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
 * @param {Function} [p.attachmentFetch] 单测注入的附件 HTTP 通道（上传 / 扫描 / 投递）
 * @param {Function} [p.imageFetch] 单测注入的远程图片通道（默认 safeFetchValidatedRedirects：逐跳校验）
 */
export async function callAmazonQuickChat({
  token, bodyBuffer, modelId, meta = {}, account = null, signal, openSocket = null, rawBodyBuffer = null,
  attachmentFetch = null, imageFetch = null,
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

  // ── 工具与 tool_choice（参考 convert.go:161-177）
  //   allowed_tools 子集非空时先过滤工具列表；tool_choice: none 会关掉工具模式
  //   （此时工具清单不进 custom_prompt，也就不该被解析器接受）。
  const toolChoice = parseToolChoice(body.tool_choice, body.function_call);
  const tools = filterToolsBySubset(collectTools(body), toolChoice.allowedSubset);

  // ── 模型 / 思考强度
  const reasoningRaw = quickReasoningEffort(body, rawBodyBuffer);
  const target = resolveAmazonQuickModel(modelId || body.model, reasoningRaw);
  if (!target) {
    return jsonError(404, AMQ_ERROR_CODES.noModel, `Amazon Quick 不认识的模型：${modelId || body.model}`);
  }

  // ── 图片（Q5）：先抽图再转文本——convertMessages 的单条 user 回落判定需要知道
  //   「有没有图」（Go 是文本为空**且**没有图片才填 Continue.）。
  //   抽图前置还有一层意义：32 张 / 单张 10MB 这类请求级上限在转换之前就拒绝。
  let images = [];
  try {
    images = collectQuickImages(body.messages).images;
  } catch (err) {
    if (err?.code === "too_many_images" || err?.code === "image_too_large") {
      return jsonError(413, err.code, err.message);
    }
    throw err;
  }

  // ── 消息 → custom_prompt + text
  let converted;
  try {
    converted = convertMessages(body.messages, {
      tools,
      toolChoice: body.tool_choice,
      functionCall: body.function_call,
      responseFormat: body.response_format,
      hasImages: images.length > 0,
    });
  } catch (err) {
    return jsonError(400, err?.code || AMQ_ERROR_CODES.invalidJson, err?.message || "请求体不合法");
  }
  const stops = parseStopSequences(body.stop);

  const surfaceType = String(meta.surfaceType || "").trim() || DEFAULT_SURFACE_TYPE;

  // ── 图片输入（Q5）：官方三步附件投递（参考 openai.go:669-692 的时序）
  //   每条请求一个新的 threadId → 先传图（第 ③ 步的 files/upload/<threadId>）
  //   → 再开对话回合；附件作为 attachments 交给 executeQuickTurn 的分段规划。
  //   文本仍由 convertMessages 产出，图片在它之外单独收集（不改文本拼接口径）。
  let attachments = null;
  const threadId = randomUUID();
  if (images.length > 0) {
    // 出网通道：上传 / 扫描 / 投递用与额度查询相同的登录作用域通道
    // （参考 server/services/quota-service.js 的 fetchQuickUsage 调用方式）。
    // 测试通过 attachmentFetch / imageFetch 注入；生产没注入时按账号 relayId 解析，
    // 解析不到就直连（directFetch 内部再走 safe-fetch 校验）。
    const relayFetch = attachmentFetch || await loginFetchByRelayId(account?.relayId);
    // 取远程图片必须走 safe-fetch 的受校验通道（本仓 SSRF 防线，禁止私网 / 回环 /
    // 元数据地址）。聊天走 WS（直连 / SOCKS），附件走 HTTP，两者出口可能不同。
    try {
      attachments = await uploadQuickImages({
        tenantUrl,
        accessToken: token,
        surfaceType,
        threadId,
        images,
        // 未注入时用 attachments.js 的默认实现：fetchFn = directFetch，
        // fetchImage = safeFetchValidatedRedirects（逐跳校验的 SSRF 防线）。
        ...(relayFetch ? { fetchFn: relayFetch } : {}),
        ...(imageFetch ? { fetchImage: imageFetch } : {}),
        signal: signal || null,
      });
    } catch (err) {
      if (err?.code === "credential_invalid") {
        // 鉴权错误走现有 401 路径（upstream.js 强制续期 + 同账号重试一次）。
        return jsonError(401, "upstream_auth", `Amazon Quick 附件上传鉴权失败（HTTP ${err.status || 401}）：${err.message}`);
      }
      if (err?.code === "context_canceled") {
        return quickErrorResponse({ kind: "error", errorCode: "context_canceled", errorMsg: "请求已取消" }, { account });
      }
      // uploadQuickImages 正常只向上抛鉴权 / 取消两种错误（其它失败都告警后继续）。
      // 走到这里说明是契约外的异常：不吞、不假装「无图照常作答」，
      // 交给 gateway/upstream.js 的 502 分支（冷却 + 换号）。
      throw err;
    }
    logInfo("amazonquick", `附件投递完成 thread=${threadId} images=${images.length} attachments=${attachments.length}`);
  }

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
    // 分段上下文（Q4）：末帧 CP 的三份候选与可分段正文（见 convertMessages）
    compactCustomPrompt: converted.compactCustomPrompt,
    toolInlineCustomPrompt: converted.toolInlineCustomPrompt,
    stageableSystemBody: converted.stageableSystemBody,
    stageableCustomBody: converted.stageableCustomBody,
    // 图片附件（Q5）：已投递进会话的附件元数据；threadId 必须与投递时一致。
    attachments,
    threadId,
    account,
    signal: signal || null,
    openSocket,
  };

  /**
   * 一次成功回合后的收尾（参考 openai.go:1108 / :1275 的 store.NoteSuccess）：
   * 清掉该账号的 rate_limited 连续计数。
   *
   * 注意 `context_overflow` 是同步抛出的（不是回合事件）：这里在调用
   * executeQuickTurn 之前就把它接住并映射成 400，避免它变成 502 换号。
   */
  const accountId = String(account?.id || "").trim();
  const noteSuccess = () => {
    if (accountId) noteQuickTurnSuccess(accountId);
  };

  /** 把 executeQuickTurn 的失败（context_overflow / 拨号前校验）翻成回合结果。 */
  const turnPromise = (args) => executeQuickTurn(args).catch((err) => ({ fatal: err }));
  // context_overflow 不是传输层问题：按 400 确定性失败处理（quickErrorResponse 已映射）。
  const fatalOrOverflowResponse = (err) => {
    if (err?.code === "context_overflow") {
      return quickErrorResponse({ kind: "error", errorCode: "context_overflow", errorMsg: err.message }, { account });
    }
    return fatalTransportResponse(err);
  };

  if (!wantsStream) {
    // 非流式：聚合（参考 openai.go:1112-1277 的 serveNonStreaming）。
    // parser / stopFilter 逐事件消费，命中 stop 时取消上游（与本仓取消路径同语义：
    // runQuickTurn 收到 abort 会先发 stop_generation 再收尾）。
    const parser = new ToolStreamParser(converted.toolMode, converted.allowedTools);
    const stopFilter = new StopFilter(stops);
    const abort = new AbortController();
    const detach = linkAbortSignal(signal, abort);
    const contentParts = [];
    const reasoningParts = [];
    const toolCalls = [];
    let hitStop = false;

    const collect = (textOut, calls) => {
      if (textOut) {
        const { emit, hit } = stopFilter.feed(textOut);
        if (emit) contentParts.push(emit);
        if (hit) {
          hitStop = true;
          abort.abort();
          return;
        }
      }
      for (const tc of calls) {
        toolCalls.push({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.argumentsJSON },
        });
      }
    };

    const result = await turnPromise({
      ...turnArgs,
      signal: abort.signal,
      onEvent: (ev) => {
        // 命中 stop 之后不再消费后续事件（参考实现的 goto done）。
        if (hitStop) return;
        if (ev.kind === "thinking_delta" && ev.text) {
          reasoningParts.push(ev.text);
          return;
        }
        if (ev.kind === "text_delta" && ev.text) {
          const { text, calls } = parser.feed(ev.text);
          collect(text, calls);
          return;
        }
        if (ev.kind === "tool_start") {
          logInfo("amazonquick", `上游请求内置工具：${ev.toolName || "-"}（已自动拒绝）`);
        }
      },
    });
    detach();

    // 命中 stop 后上游的错误/断流都不该再影响响应（参考实现命中即 goto done）。
    if (result.fatal && !hitStop) return fatalOrOverflowResponse(result.fatal);
    if (result.error && !hitStop) {
      return quickErrorResponse(result.error, { emitted: false, account });
    }

    // 收尾：解析器残余 + stopFilter 尾巴（参考 openai.go:1226-1231）
    const flushed = parser.flush();
    collect(flushed.text, flushed.calls);
    const tail = stopFilter.flush();
    if (tail) contentParts.push(tail);

    const content = contentParts.join("");
    const reasoningText = reasoningParts.join("");
    if (content === "" && reasoningText === "" && toolCalls.length === 0 && !hitStop) {
      return quickErrorResponse(null, { emitted: false });
    }

    const finishReason = toolCalls.length > 0 ? "tool_calls" : "stop";
    const usage = toOpenAIUsage(result.usage);
    const message = { role: "assistant", refusal: null };
    // 只有工具调用时 content 必须是 null（参考 openai.go:1246-1251）
    message.content = toolCalls.length > 0 && content.trim() === "" ? null : content;
    // 参考 openai.go:1252-1254：思考内容挂在 reasoning_content（OpenAI 兼容惯例）
    if (reasoningText) message.reasoning_content = reasoningText;
    if (toolCalls.length > 0) message.tool_calls = toolCalls;
    const payload = {
      id: chatId,
      object: "chat.completion",
      created,
      model: outModel,
      choices: [{
        index: 0,
        message,
        logprobs: null,
        finish_reason: finishReason,
      }],
      ...(usage ? { usage } : {}),
    };
    // 非流式成功（参考 openai.go:1275 的 NoteSuccess）：清零该账号的限流 streak。
    noteSuccess();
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

  // 工具文本协议与 stop 过滤（参考 openai.go:935-971 的 parser / stopFilter 接线）
  const parser = new ToolStreamParser(converted.toolMode, converted.allowedTools);
  const stopFilter = new StopFilter(stops);
  const abort = new AbortController();
  const detachAbort = linkAbortSignal(signal, abort);
  let hitStop = false;
  let finishReason = "stop";

  /** 把解析器产出（正文 + 完整调用）转成 SSE 帧；命中 stop 时取消上游并返回 true。 */
  const emitParsed = async (textOut, calls) => {
    if (textOut) {
      const { emit, hit } = stopFilter.feed(textOut);
      if (emit) {
        state.emitted = true;
        settle({ type: "output" });
        await writeDelta({ content: emit });
      }
      if (hit) {
        hitStop = true;
        settle({ type: "output" });
        // 参考实现：命中停止词即取消上游（runQuickTurn 的 abort 路径会发 stop_generation）
        abort.abort();
        return true;
      }
    }
    for (const tc of calls) {
      state.emitted = true;
      settle({ type: "output" });
      // 一次性带完整 arguments（参考实现不在流里分片，客户端累积即可）
      await writeDelta({
        tool_calls: [{
          index: tc.index,
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.argumentsJSON },
        }],
      });
    }
    return false;
  };

  const emitPromise = (async () => {
    try {
      const result = await turnPromise({
        ...turnArgs,
        signal: abort.signal,
        onEvent: async (ev) => {
          // 命中 stop 后上游仍在收尾：与参考实现的 goto finalize 同语义，不再吐新内容。
          if (hitStop) return;
          if (ev.kind === "thinking_delta" && ev.text) {
            state.emitted = true;
            settle({ type: "output" });
            await writeDelta({ reasoning_content: ev.text });
            return;
          }
          if (ev.kind === "text_delta" && ev.text) {
            const { text, calls } = parser.feed(ev.text);
            await emitParsed(text, calls);
            return;
          }
          if (ev.kind === "turn_usage") {
            state.usage = ev.usage || null;
            return;
          }
          if (ev.kind === "tool_start") {
            // 上游内置工具：本批自动拒绝审批，且不向客户端暴露为 tool_calls
            logInfo("amazonquick", `上游请求内置工具：${ev.toolName || "-"}（已自动拒绝）`);
          }
        },
      });

      if (result.fatal && !hitStop) {
        stopHeartbeat();
        settle({ type: "fatal", error: result.fatal });
        return;
      }

      const usage = toOpenAIUsage(state.usage || result.usage);
      if (result.error && !hitStop) {
        stopHeartbeat();
        if (!state.emitted) {
          settle({ type: "error", error: result.error });
          return;
        }
        // 已经有输出：状态码收不回来了，只能走 SSE 错误帧（参考 openai.go:1088-1099）。
        // rate_limited 在此**只累计 streak**（markQuickRateLimited），不发 retry-after
        // —— 响应头早已写定，无法再改状态码（Q4 任务书 D 项）。
        const id = String(account?.id || "").trim();
        if ((result.error.kind || "") === "rate_limited" && id) markQuickRateLimited(id);
        await write(`data: ${JSON.stringify({ error: { type: "api_error", code: result.error.errorCode || "upstream_error", message: result.error.errorMsg || "" } })}\n\n`);
        await write("data: [DONE]\n\n");
        state.closed = true;
        try { await writer.close(); } catch { /* 已关闭 */ }
        settle({ type: "done" });
        return;
      }

      // 收尾：解析器残余 + stopFilter 尾巴（参考 openai.go:1072-1078）
      const flushed = parser.flush();
      await emitParsed(flushed.text, flushed.calls);
      const tail = stopFilter.flush();
      if (tail) {
        state.emitted = true;
        await writeDelta({ content: tail });
      }

      if (!state.emitted && !hitStop) {
        stopHeartbeat();
        settle({ type: "empty" });
        return;
      }

      // 参考 openai.go:1089-1091：解析出工具调用且没有被 guardrail 等改写时，
      // finish_reason 必须是 tool_calls。
      if (parser.hasToolCalls() && finishReason === "stop") finishReason = "tool_calls";

      stopHeartbeat();
      // 参考 openai.go:1093-1095：一帧 delta 都没发过（例如首个增量就命中停止词，
      // 或只有 usage）时，先补一个空 content 帧把 role 送出去。
      if (!state.roleSent) await writeDelta({ content: "" });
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
        await write(sseChunk({ id: chatId, created, model: outModel, delta: {}, finishReason, usage }));
      } else {
        await writeDelta({}, finishReason);
      }
      if (includeUsage && usage) {
        // 参考 openai.go:1098-1102：usage 帧只有 usage、choices 为空
        await write(sseChunk({ id: chatId, created, model: outModel, choices: [], usage }));
      }
      await write("data: [DONE]\n\n");
      // 流式成功（参考 openai.go:1108 的 NoteSuccess）：清零该账号的限流 streak。
      // 必须在关闭写端之前清：读端拿到完整 body 时 streak 已复位，不存在竞态。
      noteSuccess();
      state.closed = true;
      try { await writer.close(); } catch { /* 已关闭 */ }
      settle({ type: "done" });
    } finally {
      detachAbort();
    }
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
    return quickErrorResponse(decision.error, { emitted: false, account });
  }
  if (decision.type === "fatal") {
    discardStream();
    return fatalOrOverflowResponse(decision.error);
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
