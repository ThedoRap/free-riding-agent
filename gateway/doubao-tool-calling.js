import crypto from "node:crypto";
import { rewriteSystemForDoubao } from "./doubao-moderation.js";

/**
 * 豆包渠道的文本仿真工具循环（OpenAI tools → 提示词注入 → <tool_call> 解析）。
 *
 * 移植自 xingluoyuankong/doubao2api tool_calling.py（wang 已验证实现，Apache 2.0）。
 * 豆包聊天上游没有原生 tool_calls 通道，文本仿真是唯一可用的工具循环方式：
 * 调用方（Claude Code 等）发 OpenAI tools 声明，本模块把工具定义注入提示词，
 * 解析模型输出的 <tool_call> 块翻译回标准 tool_calls，调用方执行后以 role=tool
 * 回传，循环继续（客户端驱动的标准 OpenAI 循环）。
 */

export const TOOL_MAX_ROUNDS_DEFAULT = 5;
export const MAX_PROMPT_CHARS = 70000;
export const MAX_TOOL_RESULT_CHARS = 12000;

const TOOL_SYSTEM_PROMPT = `你是一个工具调用助手。你的工具是**外部工具**（由外部系统执行后把结果回传给你），与平台内置的联网搜索/文件创建/沙箱/文档能力完全无关——禁止使用内置联网搜索，禁止使用平台内置文件能力，禁止生成 /home/user/ 之类的平台沙箱路径，禁止声称「已创建/已写入/已完成」。你无法真实执行任何操作。

## 可用工具
{tool_definitions}

## 调用格式（严格遵守，arguments 必须是合法 JSON 对象）
<tool_call>
{"name": "工具名", "arguments": {"参数名": "参数值"}}
</tool_call>
{example}

**禁止的输出**：<tool_call>路径内容</tool_call>、<tool_call>{"path": ...}</tool_call>（缺 name 字段）、缺闭合标签、输出裸路径文本——这些全部无效。

多个工具可并行调用（输出多个<tool_call>块）。

## 规则
1. 必须使用上面列出的**精确工具名**，不要用别名或猜测的名字
2. 参数必须严格匹配工具签名中的字段名（!为必填，?为可选），路径用调用方给出的相对路径
3. 需要调用工具时**只输出<tool_call>块**（完整 JSON 含 name 与 arguments，带闭合标签），不加任何解释文字
4. 不需要工具时直接用自然语言回答`;

/** 用第一个工具的 name+第一个必填参数构造一条调用示例（教格式防劣化）。 */
function buildCallExample(tools) {
  const tool = (tools || []).find((t) => t?.type === "function" && t.function?.name);
  if (!tool) return "";
  const params = tool.function.parameters?.properties || {};
  const required = tool.function.parameters?.required || [];
  const args = {};
  for (const [k] of Object.entries(params).slice(0, 3)) {
    const schema = params[k] || {};
    args[k] = schema.type === "number" || schema.type === "integer" ? 1
      : schema.type === "boolean" ? true
      : `<${k}>`;
  }
  if (!Object.keys(args).length) args.input = "<参数>";
  return `示例：\n<tool_call>\n${JSON.stringify({ name: tool.function.name, arguments: args })}\n</tool_call>`;
}

const TOOL_RESULT_TEMPLATE = "[工具调用结果]\n{name} 返回：{content}";

/** OpenAI tools 数组 → 压缩 TS-like 签名（≤12 个全展开参数签名）。 */
/** >12 个工具时的核心工具识别（写入/执行/检索类优先展示——Agent 客户端
 *  动辄声明数百工具，全量描述会把任务稀释；2026-11-16 实测 384 工具下模型
 *  对「生成 SVG」走平台内置心智零调用）。 */
const CORE_TOOL_RE = /^(write|create|edit|read|bash|glob|grep|search|web_?search|web_?fetch|fetch|todo|list|apply|multi_?edit|notebook)/i;
export function formatToolsForPrompt(tools) {
  const fns = (tools || []).filter((t) => t && t.type === "function" && t.function?.name);
  const lines = [];
  if (fns.length <= 12) {
    for (const tool of fns) {
      const func = tool.function;
      const desc = func.description || "";
      const sig = compressParams(func.parameters);
      const shortDesc = desc.length > 120 ? desc.slice(0, 120) + "..." : desc;
      lines.push(`- ${func.name}${sig}: ${shortDesc}`);
    }
    return lines.join("\n");
  }
  // >12：核心区（带签名+短描述）+ 名字区（纯名字，同样可调用）
  const core = fns.filter((t) => CORE_TOOL_RE.test(t.function.name)).slice(0, 20);
  const coreNames = new Set(core.map((t) => t.function.name));
  const rest = fns.filter((t) => !coreNames.has(t.function.name));
  if (core.length) {
    lines.push("### 优先使用（核心工具）");
    for (const tool of core) {
      const func = tool.function;
      const desc = func.description || "";
      const sig = compressParams(func.parameters);
      const shortDesc = desc.length > 80 ? desc.slice(0, 80) + "..." : desc;
      lines.push(`- ${func.name}${sig}: ${shortDesc}`);
    }
  }
  if (rest.length) {
    lines.push("### 其余可用工具（仅名字，同样可调用）");
    for (let i = 0; i < rest.length; i += 8) {
      lines.push(rest.slice(i, i + 8).map((t) => t.function.name).join(" · "));
    }
  }
  return lines.join("\n");
}

/** 产物交付指令：任务要求生成图片/SVG/文件/代码且工具集里有写入类工具时，
 *  强制「调工具交付」心智——豆包对生成类任务默认走平台内置文生图/文件能力
 *  （纯文本通道拿不到产物，模型还自以为完成了）。 */
const ARTIFACT_TASK_RE = /(画|做|生成|创建|制作|写|保存|输出)[^\n]{0,24}(图|SVG|图片|图像|插画|海报|文件|文档|代码|脚本|网页|HTML|页面|表格|PPT|演示)/i;
const WRITE_TOOL_RE = /^(write|create_file|write_file|write_to_file|edit|apply|save|notebook_edit)/i;
export function buildArtifactDirective(tools, taskText) {
  const hasWrite = (tools || []).some((t) => t?.type === "function" && WRITE_TOOL_RE.test(t.function?.name || ""));
  if (!hasWrite || !ARTIFACT_TASK_RE.test(taskText || "")) return "";
  return `## 本任务的产物交付要求（最高优先级）
你没有内置的图片生成/文件创建/沙箱能力。这个任务要求产出图片/SVG/文件/代码，唯一正确的做法是**调用上面列出的写入类工具**（如 Write/write_file/edit），把完整成品内容作为工具参数传入。禁止：只在正文里描述画面或内容、声称「已生成/生成完成/已绘制/见图」、走任何内置生成能力。回复必须是：简短结论 + <tool_call> 调用写入工具。`;
}

/** 产物任务 few-shot：一对 [user]/[assistant] 示例（用真实写入工具名与真实参数名），
 *  插在 system 之后、真实历史之前——教格式更教「产物=调工具」心智。 */
export function buildArtifactFewshot(tools) {
  const tool = (tools || []).find((t) => t?.type === "function" && WRITE_TOOL_RE.test(t.function?.name || ""));
  if (!tool) return null;
  const name = tool.function.name;
  const props = tool.function.parameters?.properties || {};
  const pathKey = ["file_path", "path", "filename", "file"].find((k) => props[k]) || "file_path";
  const contentKey = ["content", "body", "data"].find((k) => props[k]) || "content";
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><circle cx="100" cy="100" r="80" fill="red"/></svg>';
  const call = { name, arguments: {} };
  call.arguments[pathKey] = "red-circle.svg";
  call.arguments[contentKey] = svg;
  return [
    "[user]: 画一张SVG图片：一个红色圆形，保存为 red-circle.svg",
    `[assistant]: <tool_call>\n${JSON.stringify(call)}\n</tool_call>`,
  ];
}

function compressParams(params) {
  if (!params || typeof params !== "object") return "()";
  const props = params.properties || {};
  const required = new Set(params.required || []);
  const parts = Object.entries(props).map(([name, schema]) => {
    const t = (schema && (schema.type || (schema.anyOf || []).map((x) => x?.type).filter(Boolean).join("|"))) || "any";
    return `${name}${required.has(name) ? "!" : "?"}: ${t}`;
  });
  return `(${parts.join(", ")})`;
}

/** 完整工具 system prompt（含与实际工具对齐的调用示例）。 */
export function buildToolSystemPrompt(tools) {
  return TOOL_SYSTEM_PROMPT
    .replace("{tool_definitions}", formatToolsForPrompt(tools))
    .replace("{example}", buildCallExample(tools));
}

// ── <tool_call> 解析（容错四层：official → partial → bare JSON → legacy invoke）──
const TOOL_CALL_RE = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
const TOOL_CALL_PARTIAL_RE = /(\{[^{}]*"name"[^{}]*"arguments"[\s\S]*?\}\s*)\s*<\/tool_call>/g;
const TOOL_CALL_JSON_RE = /(\{\s*"name"\s*:\s*"[^"]+"\s*,\s*"arguments"\s*:\s*\{[\s\S]*?\}\s*\})/g;
const TOOL_CALLS_RE = /<tool_calls>\s*([\s\S]*?)\s*<\/tool_calls>/;
const INVOKE_RE = /<invoke\s+name="([^"]+)">\s*([\s\S]*?)\s*<\/invoke>/g;
const PARAM_RE = /<parameter\s+name="([^"]+)">([\s\S]*?)<\/parameter>/g;

function tryParseJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}

/** JSON 字符串字面量内的原始控制字符（模型直出的真实换行）转义为合法 \\n。 */
function escapeRawControls(s) {
  let out = "";
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (ch === "\\") { out += ch + (s[i + 1] ?? ""); i++; continue; }
      if (ch === '"') { inStr = false; out += ch; continue; }
      if (ch === "\n") { out += "\\n"; continue; }
      if (ch === "\r") { out += "\\r"; continue; }
      if (ch === "\t") { out += "\\t"; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') inStr = true;
    out += ch;
  }
  return out;
}

/** 宽松 JSON 解析：①原样 ②转义字符串内控制字符 ③再修未加引号的 key。 */
function lenientJsonParse(s) {
  let obj = tryParseJson(s);
  if (obj) return obj;
  const esc = escapeRawControls(s);
  obj = tryParseJson(esc);
  if (obj) return obj;
  obj = tryParseJson(esc.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, '$1"$2"$3'));
  return obj;
}

/** 从 s 开头的 `{` 起做引号感知的平衡花括号扫描，返回完整 JSON 子串；未平衡返回 null。 */
function extractBalancedJson(s) {
  const start = s.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

function normalizeArgs(a) {
  if (a && typeof a === "object") return JSON.stringify(a);
  if (typeof a === "string") return a;
  return JSON.stringify(a ?? {});
}

function pushCall(toolCalls, name, args) {
  if (!name || typeof name !== "string") return;
  toolCalls.push({
    id: `call_${crypto.randomBytes(12).toString("hex")}`,
    type: "function",
    function: { name, arguments: normalizeArgs(args) },
  });
}

/** 解析模型输出里的 <tool_call> 块 → OpenAI tool_calls 数组；无则 null。
 *  tools 可选：模型丢 name 时从 JSON 尾串/单工具场景推断补全。 */
export function parseToolCallsXml(text, tools = null) {
  const fnNames = (tools || []).map((t) => t?.function?.name).filter(Boolean);
  const soleName = fnNames.length === 1 ? fnNames[0] : null;
  /** JSON 内无 name 时的补全链：JSON 尾串里出现的函数名 → 单工具推断。 */
  const resolveName = (obj, tail = "") => {
    if (obj.name) return obj.name;
    const inTail = fnNames.find((n) => tail.includes(n));
    return inTail || soleName || null;
  };
  const toolCalls = [];
  // ① 官方格式（整段捕获 + 宽松解析，嵌套参数/字符串内真实换行均可）
  for (const m of text.matchAll(TOOL_CALL_RE)) {
    const jsonStr = m[1].trim();
    const obj = lenientJsonParse(jsonStr);
    if (!obj || typeof obj !== "object") continue;
    const name = resolveName(obj, jsonStr);
    if (name) pushCall(toolCalls, name, obj.arguments ?? obj);
  }
  if (toolCalls.length) return toolCalls;
  // ①b 开标签后裸 JSON（模型丢闭合标签 </tool_call> 很常见）——平衡扫描提取
  for (const m of text.matchAll(/<tool_call>/g)) {
    const rest = text.slice(m.index + OPEN_TAG.length);
    const extracted = extractBalancedJson(rest);
    if (!extracted) continue;
    const obj = lenientJsonParse(extracted);
    if (!obj || typeof obj !== "object") continue;
    const tail = rest.slice(rest.indexOf(extracted) + extracted.length);
    const name = resolveName(obj, tail);
    if (name) pushCall(toolCalls, name, obj.arguments ?? obj);
  }
  if (toolCalls.length) return toolCalls;
  // ② 缺起始标签（截断/思考模式常见）
  if (text.includes("</tool_call>")) {
    for (const m of text.matchAll(TOOL_CALL_PARTIAL_RE)) {
      const obj = lenientJsonParse(m[1].trim());
      if (!obj || typeof obj !== "object") continue;
      const name = resolveName(obj, m[1]);
      if (name) pushCall(toolCalls, name, obj.arguments ?? {});
    }
    if (toolCalls.length) return toolCalls;
  }
  // ③ 无标签的 name+arguments JSON
  for (const m of text.matchAll(TOOL_CALL_JSON_RE)) {
    const obj = lenientJsonParse(m[1].trim());
    if (obj && typeof obj === "object" && (obj.name || soleName) && obj.arguments !== undefined) {
      pushCall(toolCalls, obj.name || soleName, obj.arguments);
    }
  }
  if (toolCalls.length) return toolCalls;
  // ④ legacy <tool_calls><invoke> 格式
  const legacy = text.match(TOOL_CALLS_RE);
  if (legacy) {
    for (const im of legacy[1].matchAll(INVOKE_RE)) {
      const args = {};
      for (const pm of im[2].matchAll(PARAM_RE)) args[pm[1]] = pm[2].trim();
      pushCall(toolCalls, im[1], args);
    }
    if (toolCalls.length) return toolCalls;
  }
  return null;
}

/** tool_choice → 提示词指令（auto/none → ""）。 */
export function toolChoiceInstruction(toolChoice, tools) {
  if (toolChoice === undefined || toolChoice === null || toolChoice === "auto") return "";
  if (toolChoice === "none") return "";
  if (toolChoice === "required") return "你必须现在调用至少一个工具，不要只用文字回答。";
  let name = null;
  if (toolChoice && typeof toolChoice === "object") {
    name = toolChoice.function?.name || toolChoice.name;
  }
  if (name) {
    const valid = new Set((tools || []).map((t) => t?.function?.name).filter(Boolean));
    if (valid.has(name)) return `你必须现在调用工具 ${name}，不要调用别的工具，不要只用文字回答。`;
  }
  return "";
}

/** 过滤不在调用方 tools 里的工具名（模型编造的工具不得到达客户端）。 */
export function filterToolCalls(toolCalls, tools) {
  if (!toolCalls) return null;
  const valid = new Set((tools || []).map((t) => t?.function?.name).filter(Boolean));
  const kept = toolCalls.filter((tc) => valid.has(tc?.function?.name));
  return kept.length ? kept : null;
}

/** 去掉正文里的 <tool_call> 块（解析成功后正文只留可见文本，压掉残留空行）。
 *  模型常丢闭合标签——残留开标签到串尾的内容一并去掉（此时 tool_calls 已结构化交付）。 */
export function stripToolCallBlocks(text) {
  let out = text
    .replace(/<tool_call>\s*[\s\S]*?\s*<\/tool_call>/g, "")
    .replace(/<tool_calls>\s*[\s\S]*?\s*<\/tool_calls>/g, "");
  if (out.includes("<tool_call>")) out = out.slice(0, out.indexOf("<tool_call>"));
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/** 检测模型输出在 tool_call 中间被截断。 */
export function detectTruncatedToolCall(text) {
  const opens = (text.match(/<tool_call>/g) || []).length;
  const closes = (text.match(/<\/tool_call>/g) || []).length;
  if (opens > closes) return true;
  const stripped = text.trimEnd();
  return stripped.endsWith("{") || stripped.endsWith('{"') || stripped.endsWith('"name"');
}

const OPEN_TAG = "<tool_call>";
const CLOSE_TAG = "</tool_call>";

/**
 * 流式 <tool_call> 块过滤器（CatPaw 同构思路）：增量文本进来，块外正文
 * 直接下发，块内容缓冲不外发；流结束后取回全部完整块与残留正文。
 * 跨 chunk 边界安全：块外扣住可能是不完整起始标签的尾部（最多 10 字符）。
 */
export function createToolCallStreamFilter() {
  let state = "outside";
  let buf = "";
  const blocks = [];
  return {
    /** 输入增量文本，返回应下发给客户端的正文部分。 */
    push(text) {
      if (!text) return "";
      buf += text;
      let out = "";
      for (;;) {
        if (state === "outside") {
          const idx = buf.indexOf(OPEN_TAG);
          if (idx >= 0) {
            out += buf.slice(0, idx);
            buf = buf.slice(idx + OPEN_TAG.length);
            state = "inside";
            continue;
          }
          // 尾部可能是被拆开的 "<tool_c…" —— 扣住末尾 10 字符待下一帧
          const safe = Math.max(0, buf.length - (OPEN_TAG.length - 1));
          out += buf.slice(0, safe);
          buf = buf.slice(safe);
          break;
        }
        const idx = buf.indexOf(CLOSE_TAG);
        if (idx >= 0) {
          blocks.push(buf.slice(0, idx));
          buf = buf.slice(idx + CLOSE_TAG.length);
          state = "outside";
          continue;
        }
        break; // 块内未闭合，全部扣住
      }
      return out;
    },
    /** 流结束：返回残留正文 tail 与收齐的块 blocks。 */
    finish() {
      let tail = "";
      if (state === "inside") { blocks.push(buf); } else { tail = buf; }
      buf = "";
      return { tail, blocks: blocks.slice() };
    },
  };
}

/** 截断续接 prompt（取原输出尾部作锚点）。 */
export function buildContinuationPrompt(originalOutput, maxAnchor = 2000) {
  const anchor = originalOutput.length > maxAnchor ? originalOutput.slice(-maxAnchor) : originalOutput;
  return `你的上一次回复在输出过程中被截断了。以下是你上次输出的末尾部分：\n---\n${anchor}\n---\n请从中断点继续输出，不要重复已输出的内容。`;
}

/** OpenAI tool_calls 重建为 <tool_call> XML（历史上下文用）。 */
export function reconstructToolCallsXml(toolCalls) {
  const parts = [];
  for (const tc of toolCalls || []) {
    const func = tc.function || {};
    let args = {};
    try { args = JSON.parse(func.arguments || "{}"); } catch { args = {}; }
    parts.push(`<tool_call>\n${JSON.stringify({ name: func.name, arguments: args })}\n</tool_call>`);
  }
  return parts.join("\n");
}

function truncateToolResult(content, maxChars = MAX_TOOL_RESULT_CHARS) {
  return content.length > maxChars ? content.slice(0, maxChars) + "…(截断)" : content;
}

/** content 归一为纯文本：字符串原样；内部 parts 数组（messages-server 的
 *  systemToInternal/文本块形状 {type:'text',text}）join 取 text；其余 JSON 化。
 *  此前 system 的 parts 数组被模板字符串化成 "[object Object]"——384 工具的
 *  ZCode 会话里整个 system 提示词变垃圾（2026-11-16 实测根因）。 */
function contentToText(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (p == null) return "";
        if (typeof p === "string") return p;
        if (typeof p.text === "string") return p.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (typeof content === "object") return JSON.stringify(content);
  return String(content);
}

function joinLen(parts) {
  return parts.join("\n\n").length;
}

/** 超预算时丢最旧的消息段（首条 user=原始任务永不丢，末尾两条保留）。 */
function dropOldRounds(parts, maxChars) {
  const firstUserIdx = parts.findIndex((p) => p.startsWith("[user]:"));
  const keptFlags = parts.map(() => true);
  let size = joinLen(parts);
  let i = 0;
  let dropped = 0;
  while (size > maxChars && i < parts.length - 2) {
    if (i === firstUserIdx) { i++; continue; }
    size -= parts[i].length;
    keptFlags[i] = false;
    dropped++;
    i++;
  }
  return { parts: parts.filter((_, j) => keptFlags[j]), dropped };
}

/**
 * OpenAI messages（含 tools/tool 结果）→ 纯文本 prompt。
 * - 注入工具 system prompt（保留调用方原 system）
 * - assistant.tool_calls 重建为 <tool_call> XML
 * - role:tool 结果 → 可读文本
 * - 超过 maxChars 丢最旧段（首条 user=原始任务尽量保留）
 */
export function convertMessagesWithTools(messages, tools, maxToolRounds = TOOL_MAX_ROUNDS_DEFAULT, maxChars = MAX_PROMPT_CHARS, fewshotParts = null) {
  const toolSystem = buildToolSystemPrompt(tools);
  const parts = [];
  let firstUserMsg = null;
  let injected = false;
  const systemRewrites = [];

  for (const msg of messages || []) {
    const role = msg?.role || "";
    const content = msg?.content ?? "";
    if (role === "system") {
      const sysText = contentToText(content);
      if (sysText) {
        // 只改 system 文本：豆包会把这句英文安全条款整段判违规（见 doubao-moderation.js）。
        // user / tool / assistant 一律不经过这里。
        const rewritten = rewriteSystemForDoubao(sysText);
        if (rewritten.hits.length) systemRewrites.push(...rewritten.hits);
        parts.push(`[system]: ${rewritten.text}\n\n${toolSystem}`);
        injected = true;
      }
      continue;
    }
    if (role === "tool") {
      const name = msg.name || "unknown_tool";
      const c = contentToText(content);
      parts.push(TOOL_RESULT_TEMPLATE.replace("{name}", name).replace("{content}", truncateToolResult(c)));
      continue;
    }
    if (role === "assistant") {
      if (msg.tool_calls?.length) {
        parts.push(`[assistant]: ${reconstructToolCallsXml(msg.tool_calls)}`);
      } else {
        const text = contentToText(content);
        if (text) parts.push(`[assistant]: ${text}`);
      }
      continue;
    }
    if (role === "user") {
      const text = contentToText(content);
      if (text) {
        if (firstUserMsg === null) firstUserMsg = text;
        parts.push(`[user]: ${text}`);
      }
    }
  }

  // 调用方没发 system 消息时，工具提示词独立前置（否则模型完全不知道工具协议）
  if (!injected) parts.unshift(`[system]: ${toolSystem}`);

  // few-shot 示例插在首个 system 段之后、真实历史之前（python 版同款位置）
  if (Array.isArray(fewshotParts) && fewshotParts.length) {
    parts.splice(parts[0]?.startsWith("[system]:") ? 1 : 0, 0, ...fewshotParts);
  }

  let finalParts = parts;
  let dropped = 0;
  if (joinLen(parts) > maxChars && parts.length > 2) {
    const t = dropOldRounds(parts, maxChars);
    finalParts = t.parts;
    dropped = t.dropped;
  }

  const prompt = finalParts.join("\n\n");
  return { prompt, dropped, currentTask: firstUserMsg || "", systemRewrites };
}
