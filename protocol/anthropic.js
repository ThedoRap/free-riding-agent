/**
 * Anthropic Messages ↔ OpenAI Chat Completions 转换。
 *
 * 两条使用路径：
 * 1. 入站 /v1/messages：Anthropic 请求 → OpenAI 请求；上游 OpenAI SSE/JSON → Anthropic 响应。
 * 2. ZCode 等 Anthropic 格式上游：OpenAI 请求 → Anthropic 请求；上游 Anthropic SSE/JSON → OpenAI。
 */

import { randomUUID } from "node:crypto";
import { readCacheTokens, toAnthropicInputUsage, totalInputTokens } from "../gateway/cache-usage.js";

const STOP_TO_ANTHROPIC = {
  stop: "end_turn",
  length: "max_tokens",
  tool_calls: "tool_use",
  content_filter: "end_turn",
};
const STOP_TO_OPENAI = {
  end_turn: "stop",
  stop_sequence: "stop",
  max_tokens: "length",
  tool_use: "tool_calls",
};

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  if (content == null) return "";
  return String(content);
}

/**
 * Anthropic 的 cache_control（前缀缓存断点）在往返转换中的保留。
 *
 * Anthropic 形上游（z.ai / bigmodel / minimax 等）**必须**看到 cache_control 标记
 * 才会启用前缀缓存：没有标记就每轮把完整上下文按原价全量重算，这是「后台 token
 * 暴涨、缓存命中率为零」的根因。入站 /v1/messages 是 Anthropic 形，出站若也是
 * Anthropic 形，请求会走 Anthropic→OpenAI→Anthropic 的完整往返——中间的 OpenAI
 * 内部形态不支持 cache_control，此前的实现直接把标记拍平丢弃。
 *
 * 这里给内部 OpenAI 形态的文本块附加一个非标准 `cache_control` 字段来承载断点：
 * 发给 Anthropic 上游前由 openAIToAnthropicRequest 还原；发给 OpenAI 形上游前
 * 必须由 stripCacheControl 清掉（OpenAI 形上游自动做前缀缓存，不认该字段，
 * 严格上游会因未知字段拒参）。
 */

/** 文本块 → 内部形态；仅在原文带 cache_control 时附加该字段，尽量少改报文。 */
function toInternalTextPart(text, cacheControl) {
  const part = { type: "text", text };
  if (cacheControl) part.cache_control = cacheControl;
  return part;
}

/**
 * Anthropic 的 system（string 或 parts 数组）→ 内部形态。
 * 数组且任一块带 cache_control 时返回 parts 数组（保留断点），否则返回拼接字符串。
 */
function systemToInternal(system) {
  if (!Array.isArray(system)) return textOf(system);
  const hasBreakpoint = system.some((part) => part && typeof part === "object" && part.cache_control);
  if (!hasBreakpoint) return textOf(system);
  const parts = system
    .filter((part) => part && typeof part === "object" && typeof part.text === "string" && part.text)
    .map((part) => toInternalTextPart(part.text, part.cache_control));
  return parts.length > 0 ? parts : textOf(system);
}

/** 工具定义上的 cache_control（Anthropic 常把断点打在最后一个工具上）。 */
function toolCacheControl(tool) {
  return tool && typeof tool === "object" ? tool.cache_control : null;
}

/** 内部文本块 → Anthropic 文本块；仅在携带断点时附加 cache_control。 */
function internalTextPartToAnthropic(part) {
  const block = { type: "text", text: part.text || "" };
  if (part.cache_control) block.cache_control = part.cache_control;
  return block;
}

/**
 * 从内部 OpenAI 形请求体里清掉 cache_control 承载字段。
 *
 * 发给 Anthropic 形上游前由 openAIToAnthropicRequest 还原断点；而发给 **OpenAI 形**
 * 上游前必须清掉——OpenAI 协议里没有这个字段（缓存是上游自动做的），
 * 严格的兼容上游会因未知字段直接 400。
 *
 * 顺带把「纯文本 parts 数组」收拢回字符串：内部形态为了承载断点会把正文切成数组，
 * 而 OpenAI 形上游此前收到的一直是字符串。收拢后这些上游看到的报文形态与改动前
 * 完全一致，把行为变化的面积压到零（含图片的数组保持数组，那本来就是多模态形态）。
 *
 * @param {object} body 已解析的 OpenAI 形请求体
 * @returns {boolean} 是否发生了改动（需要重新序列化）
 */
export function stripCacheControl(body) {
  let changed = false;
  /** 纯文本 parts 数组 → 拼接字符串；含非文本块（图片等）则保持数组。 */
  const collapse = (holder) => {
    const blocks = holder.content;
    if (!Array.isArray(blocks) || blocks.length === 0) return;
    if (!blocks.every((b) => b && typeof b === "object" && b.type === "text")) return;
    holder.content = blocks.map((b) => b.text || "").join("\n");
    changed = true;
  };
  const cleanBlocks = (blocks) => {
    let removed = false;
    for (const block of blocks) {
      if (block && typeof block === "object" && "cache_control" in block) {
        delete block.cache_control;
        changed = true;
        removed = true;
      }
    }
    return removed;
  };
  const cleanList = (list) => {
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      // DSH/pi-ai 声明了 reasoningEfforts 的模型会把 system 发成 role:"developer"
      //（OpenAI o 系风格）。多数 OpenAI 兼容上游只认 system，原样转发会 400
      //（见 dsh #843 的火山引擎案例）——出站统一归一成 system。
      if (item.role === "developer") {
        item.role = "system";
        changed = true;
      }
      if ("cache_control" in item) {
        delete item.cache_control;
        changed = true;
      }
      // reasoning_content / reasoning_signature 是内部形态为「思考块往返」
      // 新增的承载字段（Anthropic 形出站由 openAIToAnthropicRequest 消费）。
      // OpenAI 形上游不认它们——DeepSeek 系甚至会因输入带 reasoning_content
      // 直接 400——发给 OpenAI 形上游前必须剥掉，保持与旧版完全一致的报文。
      if ("reasoning_content" in item || "reasoning_signature" in item) {
        delete item.reasoning_content;
        delete item.reasoning_signature;
        changed = true;
      }
      // 仅当这一组 parts 确实承载过内部 cache_control 时才收拢回字符串形态：
      // 客户原本就发数组（多模态 / 原生 parts）的报文必须原样保留。
      if (Array.isArray(item.content) && cleanBlocks(item.content)) collapse(item);
      if (Array.isArray(item.tool_calls)) cleanList(item.tool_calls);
    }
  };
  if (!body || typeof body !== "object") return false;
  if (Array.isArray(body.messages)) cleanList(body.messages);
  if (Array.isArray(body.tools)) cleanList(body.tools);
  // 思考等级透传（所有 OpenAI 形渠道）：把内部承载的等级翻译成 OpenAI 标准
  // 字段 reasoning_effort（low/medium/high…，DSH/ZCode 的档位值原样），显式的
  // 开/关翻译成 GLM 风格 thinking:{type}。客户端自己发的同名字段优先，不覆盖。
  // x_anthropic_thinking / output_config 是内部承载字段，翻译完剥掉。
  const carrier = body.x_anthropic_thinking && typeof body.x_anthropic_thinking === "object"
    ? body.x_anthropic_thinking
    : null;
  const cfg = body.output_config && typeof body.output_config === "object" ? body.output_config : null;
  const effort = cfg && typeof cfg.effort === "string" && cfg.effort.trim() ? cfg.effort.trim().slice(0, 16) : null;
  if (effort && body.reasoning_effort === undefined) {
    body.reasoning_effort = effort;
    changed = true;
  }
  if (carrier && body.thinking === undefined) {
    const on = carrier.type === "enabled" || carrier.enabled === true;
    const off = carrier.type === "disabled" || carrier.type === "off" || carrier.enabled === false;
    if (on || off) {
      body.thinking = { type: on ? "enabled" : "disabled" };
      changed = true;
    }
  } else if (!carrier && body.thinking === undefined
    && typeof body.reasoning_effort === "string" && body.reasoning_effort.toLowerCase() === "off") {
    // OpenAI 形客户端选了 off 档：GLM 风格 thinking:{type:"disabled"} 让关思考生效
    body.thinking = { type: "disabled" };
    changed = true;
  }
  if ("x_anthropic_thinking" in body) {
    delete body.x_anthropic_thinking;
    changed = true;
  }
  if ("output_config" in body) {
    delete body.output_config;
    changed = true;
  }
  return changed;
}

/**
 * stripCacheControl 的 Buffer 版：给「直接把 bodyBuffer 转发给 OpenAI 形上游」的
 * 各适配器（catpaw / xiaohuanxiong / trae / qoder 等）统一兜底，确保内部承载字段
 * 不会泄露到不认它的 OpenAI 兼容上游。无需改动时原样返回，避免多余序列化。
 *
 * @param {Buffer|string} bodyBuffer
 * @returns {Buffer} 清理后的 Buffer
 */
export function stripCacheControlBuffer(bodyBuffer) {
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    return Buffer.isBuffer(bodyBuffer) ? bodyBuffer : Buffer.from(String(bodyBuffer), "utf8");
  }
  if (!stripCacheControl(body)) {
    return Buffer.isBuffer(bodyBuffer) ? bodyBuffer : Buffer.from(String(bodyBuffer), "utf8");
  }
  return Buffer.from(JSON.stringify(body), "utf8");
}

export function anthropicToOpenAIRequest(req, { forceStream = false } = {}) {
  const messages = [];
  const system = req?.system;
  if (system) messages.push({ role: "system", content: systemToInternal(system) });

  for (const message of req?.messages || []) {
    if (!message || typeof message !== "object") continue;
    const role = message.role === "assistant" ? "assistant" : "user";
    const content = message.content;
    if (typeof content === "string") {
      messages.push({ role, content });
      continue;
    }
    if (!Array.isArray(content)) continue;

    const texts = [];
    const textParts = []; // 与 texts 同序；仅当块带 cache_control 时用于保住缓存断点
    let hasTextCacheControl = false;
    const imageContent = [];
    const toolCalls = [];
    const toolResults = [];
    let thinkingText = "";
    let thinkingSignature = "";
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text") {
        const text = String(block.text ?? "");
        texts.push(text);
        if (block.cache_control) {
          hasTextCacheControl = true;
          textParts.push(toInternalTextPart(text, block.cache_control));
        } else {
          textParts.push({ type: "text", text });
        }
      }
      else if (block.type === "thinking") {
        // 思考模式上游（GLM/zai 等）多轮要求把 assistant 的 thinking 原样带回，
        // 否则整请求被拒（"content[].thinking must be passed back to the API"）。
        // 此前这里直接丢弃：单轮正常，第二轮起必炸。文本折进 reasoning_content，
        // signature 暂存在非标准字段里，出站 Anthropic 形时还原。
        const piece = String(block.thinking ?? "");
        if (piece) thinkingText += (thinkingText ? "\n" : "") + piece;
        if (typeof block.signature === "string" && block.signature && !thinkingSignature) {
          thinkingSignature = block.signature;
        }
      }
      else if (block.type === "tool_use") {
        // 客户端可能把 input 序列化成字符串回放（见 normalizeToolUseInput 注释）。
        // 直接 JSON.stringify(字符串) 会得到双重编码的 arguments（"\"{}\""），
        // 严格上游解析失败即丢弃该 tool_call，后面的 tool 消息成了孤儿 → 400。
        let input = block.input;
        if (typeof input === "string") {
          try {
            input = JSON.parse(input);
          } catch {
            input = {};
          }
        }
        if (!input || typeof input !== "object") input = {};
        const toolCall = {
          id: block.id || `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
          type: "function",
          function: {
            name: block.name || "",
            arguments: JSON.stringify(input),
          },
        };
        if (block.cache_control) toolCall.cache_control = block.cache_control;
        toolCalls.push(toolCall);
      } else if (block.type === "tool_result") {
        const toolResult = {
          role: "tool",
          tool_call_id: block.tool_use_id || "",
          content: textOf(block.content),
        };
        if (block.cache_control) toolResult.cache_control = block.cache_control;
        toolResults.push(toolResult);
      } else if (block.type === "image" && block.source?.type === "base64") {
        imageContent.push({
          type: "image_url",
          image_url: {
            url: `data:${block.source.media_type || "image/png"};base64,${block.source.data}`,
          },
        });
      }
    }

    // tool 结果必须先于同轮文本：assistant(tool_calls) 之后若先出现 user(text)
    // 再出现 tool 结果，严格的 OpenAI 兼容上游（如 CodeBuddy 11148）判配对断裂
    // 拒绝整个请求。toolResult 消息先 push，同轮的文本/图片用户消息排其后。
    if (role === "user" && toolResults.length > 0) {
      messages.push(...toolResults);
    }
    if (texts.length > 0 || imageContent.length > 0 || toolCalls.length > 0
      || (role === "assistant" && thinkingText)) {
      const text = texts.filter(Boolean).join("\n");
      // 仅当文本块真的带 cache_control 时才切成 parts 数组（尽量不改报文形态）；
      // 其余情况维持原来的「字符串正文」形态，下游逻辑零感知。
      const textBlocks = hasTextCacheControl
        ? textParts.filter((part) => part.text)
        : (text ? [{ type: "text", text }] : []);
      const content =
        imageContent.length > 0
          ? [...textBlocks, ...imageContent]
          : hasTextCacheControl
            ? (textBlocks.length > 0 ? textBlocks : null)
            : text || null;
      const outMessage = { role, content };
      if (toolCalls.length > 0) outMessage.tool_calls = toolCalls;
      if (role === "assistant" && thinkingText) {
        outMessage.reasoning_content = thinkingText;
        if (thinkingSignature) outMessage.reasoning_signature = thinkingSignature;
      }
      if (outMessage.content !== null || outMessage.tool_calls || outMessage.reasoning_content) messages.push(outMessage);
    }
    if (role === "assistant") {
      // Anthropic 语义里 tool_result 只出现在 user 轮；assistant 轮出现时（异常历史）
      // 保底按原顺序 append，不在 assistant 消息之前插入 role:tool。
      messages.push(...toolResults);
    }
  }

  const out = {
    model: req?.model,
    messages,
    stream: forceStream || req?.stream === true,
  };
  if (req?.max_tokens != null) out.max_tokens = req.max_tokens;
  if (req?.temperature != null) out.temperature = req.temperature;
  if (req?.top_p != null) out.top_p = req.top_p;
  if (req?.stop_sequences?.length) out.stop = req.stop_sequences;
  // 思考强度配置（thinking.budget_tokens 等）：经内部承载字段带给 Anthropic 形
  // 出站还原；此前往返直接丢弃，客户端设置的思考预算从未到达上游。
  if (req?.thinking && typeof req.thinking === "object") out.x_anthropic_thinking = req.thinking;
  // output_config.effort（ZCode CLI 等的「思考等级」开关所在）：z.ai/bigmodel 的
  // Anthropic 端点原生支持；此前同样在往返中丢失。内部形态顶层透传，OpenAI 形
  // 上游出站前由 stripCacheControl 剥掉（没有证据表明兼容上游接受未知顶层字段）。
  if (req?.output_config && typeof req.output_config === "object") out.output_config = req.output_config;

  if (Array.isArray(req?.tools) && req.tools.length > 0) {
    out.tools = req.tools
      .filter((tool) => tool && tool.name)
      .map((tool) => {
        const entry = {
          type: "function",
          function: {
            name: tool.name,
            description: tool.description || "",
            parameters: tool.input_schema || { type: "object", properties: {} },
          },
        };
        const cc = toolCacheControl(tool);
        if (cc) entry.cache_control = cc;
        return entry;
      });
  }
  const choice = req?.tool_choice;
  if (choice && typeof choice === "object") {
    if (choice.type === "auto") out.tool_choice = "auto";
    else if (choice.type === "any") out.tool_choice = "required";
    else if (choice.type === "tool" && choice.name) {
      out.tool_choice = { type: "function", function: { name: choice.name } };
    }
  }
  return out;
}

export function openAIToAnthropicRequest(req, { forceStream = false, applyCacheControl = false, cacheUserId = "" } = {}) {
  const systemParts = [];
  const messages = [];

  for (const message of req?.messages || []) {
    if (!message || typeof message !== "object") continue;
    if (message.role === "system" || message.role === "developer") {
      // 内部形态可能是字符串，也可能是带 cache_control 的文本块数组（见 systemToInternal）。
      if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part?.type === "text" && part.text) systemParts.push(internalTextPartToAnthropic(part));
        }
      } else {
        const text = textOf(message.content);
        if (text) systemParts.push({ type: "text", text });
      }
      continue;
    }
    if (message.role === "tool") {
      // Kimi agent-gw 对空串 content 同报 Field required（见 fillToolResultContent 注释）：
      // 重建路径空结果也要给 "(empty)" 占位。
      const text = textOf(message.content);
      const toolResult = {
        type: "tool_result",
        tool_use_id: message.tool_call_id || "",
        content: text === "" ? "(empty)" : text,
      };
      if (message.cache_control) toolResult.cache_control = message.cache_control;
      messages.push({ role: "user", content: [toolResult] });
      continue;
    }
    if (message.role === "assistant") {
      const blocks = [];
      if (typeof message.reasoning_content === "string" && message.reasoning_content) {
        // 入站带来的原 signature 经 reasoning_signature 承载；拿不到时退空串
        //（GLM/zai 校验的是 thinking 块存在，signature 空串可过）。
        blocks.push({
          type: "thinking",
          thinking: message.reasoning_content,
          signature: typeof message.reasoning_signature === "string" ? message.reasoning_signature : "",
        });
      }
      if (typeof message.content === "string" && message.content) {
        blocks.push({ type: "text", text: message.content });
      } else if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part?.type === "text" && part.text) blocks.push(internalTextPartToAnthropic(part));
        }
      }
      for (const call of message.tool_calls || []) {
        let input = {};
        try {
          input = JSON.parse(call.function?.arguments || "{}");
        } catch {
          input = {};
        }
        const toolUse = {
          type: "tool_use",
          id: call.id || `toolu_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
          name: call.function?.name || "",
          input,
        };
        if (call.cache_control) toolUse.cache_control = call.cache_control;
        blocks.push(toolUse);
      }
      if (blocks.length > 0) messages.push({ role: "assistant", content: blocks });
      continue;
    }
    if (typeof message.content === "string") {
      messages.push({ role: "user", content: message.content });
    } else if (Array.isArray(message.content)) {
      const blocks = [];
      for (const part of message.content) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "text") blocks.push(internalTextPartToAnthropic(part));
        else if (part.type === "image_url") {
          const url = part.image_url?.url || "";
          const match = url.match(/^data:([^;]+);base64,(.*)$/);
          if (match) {
            blocks.push({
              type: "image",
              source: { type: "base64", media_type: match[1], data: match[2] },
            });
          }
        }
      }
      if (blocks.length > 0) messages.push({ role: "user", content: blocks });
    }
  }

  const out = {
    model: req?.model,
    max_tokens: req?.max_tokens ?? 4096,
    messages,
    stream: forceStream || req?.stream === true,
  };
  if (systemParts.length > 0) {
    // 有断点时必须以 parts 数组出站：Anthropic 只在块级 cache_control 上认前缀缓存，
    // 拍平成字符串会把断点连同缓存一起丢掉。
    out.system = systemParts.some((part) => part.cache_control)
      ? systemParts
      : systemParts.map((part) => part.text).join("\n\n");
  }
  if (req?.temperature != null) out.temperature = req.temperature;
  if (req?.top_p != null) out.top_p = req.top_p;
  if (req?.stop != null) out.stop_sequences = Array.isArray(req.stop) ? req.stop : [req.stop];
  // 还原入站携带的思考强度配置（anthropicToOpenAIRequest 存进 x_anthropic_thinking）
  if (req?.x_anthropic_thinking && typeof req.x_anthropic_thinking === "object") {
    out.thinking = req.x_anthropic_thinking;
  } else if (String(req?.reasoning_effort || "").toLowerCase() === "off") {
    // OpenAI 形客户端显式关思考（DSH 的 off 档）：GLM 默认开思考，不转发
    // disabled 的话用户「关不掉」——只映射 off，其它档位交给上游默认思考。
    out.thinking = { type: "disabled" };
  }
  // 思考等级（effort）原样带回：z.ai/bigmodel Anthropic 端点认 output_config.effort。
  // OpenAI 形客户端的 reasoning_effort 同样翻译到这里（off 已在上面映射 disabled）。
  if (req?.output_config && typeof req.output_config === "object") {
    out.output_config = req.output_config;
  } else if (typeof req?.reasoning_effort === "string" && req.reasoning_effort.trim()
    && req.reasoning_effort.toLowerCase() !== "off") {
    out.output_config = { effort: req.reasoning_effort.trim().slice(0, 16) };
  }
  if (Array.isArray(req?.tools) && req.tools.length > 0) {
    out.tools = req.tools
      .filter((tool) => tool?.function?.name)
      .map((tool) => {
        const entry = {
          name: tool.function.name,
          description: tool.function.description || "",
          input_schema: tool.function.parameters || { type: "object", properties: {} },
        };
        if (tool.cache_control) entry.cache_control = tool.cache_control;
        return entry;
      });
  }
  const choice = req?.tool_choice;
  if (choice === "auto") out.tool_choice = { type: "auto" };
  else if (choice === "required") out.tool_choice = { type: "any" };
  else if (choice && typeof choice === "object" && choice.function?.name) {
    out.tool_choice = { type: "tool", name: choice.function.name };
  }
  if (applyCacheControl) applyAnthropicCacheControl(out, { userId: cacheUserId });
  return out;
}

/**
 * Anthropic 出站缓存断点：**先清除所有非 system 消息上的 cache_control，
 * 再给最后一条非 system 消息的最后一个块打一个 `{type:"ephemeral"}`**。
 *
 * 这是 ZCode 客户端 `kLa` 的逐字语义（bundle 内 `kLa` → `xLa` + `ojo`）：
 *   function kLa(e,t){ xLa(e);                       // 清掉所有非 system 断点
 *     let n = ojo(e, e.length-1); if(n===undefined) return;
 *     let o = t.skipCacheWrite ? ojo(e,n-1) : n;     // 可选：往前躲一条
 *     if(o===undefined) return;
 *     e[o] = {...e[o], cacheControl:{type:"ephemeral"}}; return o; }
 *   function ojo(e,t){ for(let n=Math.min(t,e.length-1); n>=0; n--) if(e[n]?.role!=="system") return n; }
 *   function xLa(e){ for(let t=0;t<e.length;t++){ let n=e[t];
 *     if(n.role==="system"||!n.cacheControl) continue; delete n.cacheControl; ... } }
 *
 * ── 为什么「清掉旧断点」是关键 ──────────────────────────────
 * 入站报文里客户端原本打的断点（常在历史中段）经网关 OpenAI 往返后位置已失效，
 * 但它们**依然会被原样转发上去**。Anthropic 形上游一轮只允许有限个断点，
 * 且缓存命中按「到断点为止的最长前缀」算——保留了一批位置错乱的旧断点后，
 * 新打的尾部断点前缀里夹着错位标记，上游按那些标记切分缓存块，
 * 于是每次都建出不重合的块：实测命中率 0~37% 且呈随机形态。
 * 清干净后只留一个「到当前末尾」的断点，前缀逐轮单调增长，命中才稳定。
 *
 * system 断点（由网关按 stable/dynamic 分段时打的）**不在此清除范围内**——
 * ZCode 的 `xLa` 也明确跳过 role==="system" 的条目。
 *
 * 同时注入 `metadata.user_id`：上游按它做缓存分区，缺失时命中率退化成随机。
 */
/**
 * 补齐 tool_result.content 缺失/空（透传路径专用）。
 *
 * Anthropic 官方语义里 tool_result.content 可选（空结果省略），但 Kimi 两套网关
 * 都拒收（2026-10-27 实测矩阵）：
 *   - agent-gw.kimi.com（kimiwork）：缺失 **和空串** 都 400
 *     `messages.N.content.M.tool_result.content: Field required`（Pydantic 对
 *     `content: str` 的缺失与空串同报 "Field required"）
 *   - api.kimi.com（kimi）：缺失 400（笼统 "Invalid request Error"），空串可过
 * 占位 `"(empty)"` 两端都 200（与上游实测 * tool_result_parts 的空结果兜底同值）。
 * 客户端（ZCode 等）发空工具结果时不带 content —— 出站前统一补齐；
 * 字节差异仅限该块本身，不影响前缀缓存命中。
 */
export function fillToolResultContent(anthropicBody) {
  const messages = Array.isArray(anthropicBody?.messages) ? anthropicBody.messages : null;
  if (!messages) return anthropicBody;
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block && typeof block === "object" && block.type === "tool_result"
        && (block.content === undefined || block.content === null || block.content === "")) {
        block.content = "(empty)";
      }
    }
  }
  return anthropicBody;
}

/**
 * 归一 tool_use.input 为对象（透传路径专用，与 fillToolResultContent 同位调用）。
 *
 * api.kimi.com /coding/v1/messages（kimicode）2026-10-30 直连实测矩阵：
 *   input 为对象 / 缺省 / null → 200；input 为**字符串**（哪怕 "{}"、""）→ 400
 *   笼统 "Invalid request Error"（与缺 tool_result.content 同一条笼统文案）。
 * 部分客户端回放 assistant 历史时会把 input 序列化成字符串（线上实锤：
 * ZCode 3.16.3 ai/6.0.193 会话跨渠道换上游续聊，首个请求即 400）。字符串
 * input 对官方 Anthropic API 同样非法，出站统一归一：能 parse 出对象就用之，
 * 否则给 {}；对象/null 一律不动，字节零漂移不影响前缀缓存。
 */
export function normalizeToolUseInput(anthropicBody) {
  const messages = Array.isArray(anthropicBody?.messages) ? anthropicBody.messages : null;
  if (!messages) return anthropicBody;
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!block || typeof block !== "object" || block.type !== "tool_use") continue;
      if (typeof block.input !== "string") continue;
      let parsed = null;
      try {
        parsed = JSON.parse(block.input);
      } catch {
        parsed = null;
      }
      block.input = parsed && typeof parsed === "object" ? parsed : {};
    }
  }
  return anthropicBody;
}

/**
 * 剔除孤儿 tool_result（透传路径专用，与 fillToolResultContent 同位调用）。
 *
 * 客户端裁剪/压缩历史（Claude Code microcompact 等）可能把 assistant 的 tool_use
 * 裁掉、却保留后面的 tool_result。官方 Anthropic API 容忍它，Kimi 两套网关都拒：
 *   - api.kimi.com（kimicode）：400 笼统 "Invalid request Error"、
 *     `tool_call_id is not found`（2026-10-30 线上 k3.1-pro 实锤）
 *   - agent-gw.kimi.com（kimiwork）：同样按 Pydantic 严格校验
 * 判定：tool_result.tool_use_id 在它**之前**的消息里找不到对应 tool_use 即孤儿
 * （同一消息内 tool_use 先于 tool_result 也算匹配到）。剔除后若消息内容清空：
 * 最后一条消息替换为占位 text（空 user 轮会被严格上游拒），其余整条删除。
 */
export function stripOrphanToolResults(anthropicBody) {
  const messages = Array.isArray(anthropicBody?.messages) ? anthropicBody.messages : null;
  if (!messages) return anthropicBody;
  // 每个 tool_use_id 的首次出现位置（消息序号）
  const firstToolUseAt = new Map();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block && typeof block === "object" && block.type === "tool_use" && block.id
        && !firstToolUseAt.has(block.id)) {
        firstToolUseAt.set(block.id, i);
      }
    }
  }
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) continue;
    const before = msg.content.length;
    msg.content = msg.content.filter((block) => {
      if (!block || typeof block !== "object" || block.type !== "tool_result") return true;
      const at = firstToolUseAt.get(block.tool_use_id);
      return at !== undefined && at <= i;
    });
    if (msg.content.length === before) continue;
    if (msg.content.length === 0) {
      if (i === messages.length - 1) {
        msg.content = [{ type: "text", text: "(empty)" }];
      } else {
        messages.splice(i, 1);
        i -= 1;
      }
    }
  }
  return anthropicBody;
}

export function applyAnthropicCacheControl(anthropicBody, { userId = "", skipCacheWrite = false } = {}) {
  const EPHEMERAL = { type: "ephemeral" };
  const messages = Array.isArray(anthropicBody?.messages) ? anthropicBody.messages : null;
  if (messages && messages.length > 0) {
    // ① 清除所有非 system 消息上的既有断点（对齐 ZCode xLa）。
    for (const msg of messages) {
      if (!msg || typeof msg !== "object") continue;
      if (msg.role === "system") continue;
      if ("cache_control" in msg) delete msg.cache_control;
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block && typeof block === "object" && "cache_control" in block) delete block.cache_control;
        }
      }
    }
    // ② 末尾找最后一条非 system 消息（对齐 ZCode ojo）。
    const pick = (from) => {
      for (let i = Math.min(from, messages.length - 1); i >= 0; i--) {
        const m = messages[i];
        if (m && typeof m === "object" && m.role !== "system") return i;
      }
      return -1;
    };
    const last = pick(messages.length - 1);
    const target = last < 0 ? -1 : (skipCacheWrite ? pick(last - 1) : last);
    if (target >= 0) {
      const msg = messages[target];
      if (typeof msg.content === "string") {
        msg.content = [{ type: "text", text: msg.content, cache_control: EPHEMERAL }];
      } else if (Array.isArray(msg.content) && msg.content.length > 0) {
        const li = msg.content.length - 1;
        const block = msg.content[li];
        if (block && typeof block === "object") msg.content[li] = { ...block, cache_control: EPHEMERAL };
      } else {
        // 空内容（极少见）：退回到消息级 cache_control，形状与 Anthropic 兼容
        msg.cache_control = EPHEMERAL;
      }
    }
  }
  const uid = String(userId || "").trim();
  if (uid) {
    const existing = anthropicBody.metadata && typeof anthropicBody.metadata === "object" ? anthropicBody.metadata : {};
    anthropicBody.metadata = { ...existing, user_id: uid };
  }
  return anthropicBody;
}

/**
 * 给 system 打「稳定前缀」断点，对齐 ZCode 的 `assembleSystemMessages`。
 *
 * ZCode 把 system 拆成三段并且只在**后两段**打断点：
 *   cli_prefix（无断点）→ stable（cacheControl）→ dynamic（cacheControl）
 * 三段各自是独立字符串，因此上游会建两块缓存：一块到 stable 结束，一块到 dynamic 结束。
 * 网关拿到的 system 通常是单个字符串或若干 parts，无法复现三段切分，
 * 但可以复现「到 system 末尾」那一个断点——它覆盖的是整个 system 前缀，
 * 也就是每轮完全不变、最值得缓存的那部分。
 *
 * 只在 messages 尚未携带任何 system 级断点时补，避免与调用方自己分好段的
 * 断点重复（Anthropic 一轮最多 4 个断点，重复会挤掉尾部那个）。
 */
export function applySystemCacheControl(anthropicBody) {
  const EPHEMERAL = { type: "ephemeral" };
  const system = anthropicBody?.system;
  if (typeof system === "string") {
    if (!system) return anthropicBody;
    anthropicBody.system = [{ type: "text", text: system, cache_control: EPHEMERAL }];
    return anthropicBody;
  }
  if (Array.isArray(system) && system.length > 0) {
    if (system.some((p) => p && typeof p === "object" && p.cache_control)) return anthropicBody;
    const li = system.length - 1;
    const block = system[li];
    if (block && typeof block === "object" && typeof block.text === "string" && block.text) {
      system[li] = { ...block, cache_control: EPHEMERAL };
    }
  }
  return anthropicBody;
}

export function openAIToAnthropicResponse(openai, fallbackModel = "") {
  const choice = openai?.choices?.[0] || {};
  const message = choice.message || {};
  const content = [];
  if (message.reasoning_content) {
    content.push({ type: "thinking", thinking: message.reasoning_content, signature: "" });
  }
  if (typeof message.content === "string" && message.content) {
    content.push({ type: "text", text: message.content });
  }
  for (const call of message.tool_calls || []) {
    let input = {};
    try {
      input = JSON.parse(call.function?.arguments || "{}");
    } catch {
      input = {};
    }
    content.push({
      type: "tool_use",
      id: call.id || `toolu_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
      name: call.function?.name || "",
      input,
    });
  }
  const usage = openai?.usage || {};
  const cache = readCacheTokens(usage);
  return {
    id: openai?.id || `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
    type: "message",
    role: "assistant",
    model: openai?.model || fallbackModel,
    content,
    stop_reason: STOP_TO_ANTHROPIC[choice.finish_reason] || "end_turn",
    stop_sequence: null,
    usage: {
      ...toAnthropicInputUsage(usage.prompt_tokens, cache.cachedTokens, cache.cacheCreationTokens),
      output_tokens: usage.completion_tokens || 0,
    },
  };
}

export function anthropicToOpenAIResponse(anthropic, fallbackModel = "") {
  const content = Array.isArray(anthropic?.content) ? anthropic.content : [];
  let text = "";
  let reasoning = "";
  const toolCalls = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") text += block.text || "";
    else if (block.type === "thinking") reasoning += block.thinking || "";
    else if (block.type === "tool_use") {
      toolCalls.push({
        id: block.id || `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
        type: "function",
        function: { name: block.name || "", arguments: JSON.stringify(block.input || {}) },
      });
    }
  }
  const message = { role: "assistant", content: text || (toolCalls.length ? null : "") };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls;
  const usage = anthropic?.usage || {};
  // Anthropic 的 input_tokens 不含缓存；转成 OpenAI 口径时折回 prompt_tokens（含缓存），
  // 并把命中/写入量放进标准 details 字段，供下游统计读取。
  const cacheRead = Number(usage.cache_read_input_tokens) || 0;
  const cacheCreation = Number(usage.cache_creation_input_tokens) || 0;
  const inputTokens = totalInputTokens(usage);
  const outputTokens = Number(usage.output_tokens) || 0;
  const details = {};
  if (cacheRead > 0) details.cached_tokens = cacheRead;
  if (cacheCreation > 0) details.cache_creation_tokens = cacheCreation;
  return {
    id: anthropic?.id || `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: anthropic?.model || fallbackModel,
    choices: [{
      index: 0,
      message,
      finish_reason: STOP_TO_OPENAI[anthropic?.stop_reason] || "stop",
    }],
    ...(usage
      ? {
          usage: {
            prompt_tokens: inputTokens,
            completion_tokens: outputTokens,
            total_tokens: inputTokens + outputTokens,
            ...(Object.keys(details).length > 0 ? { prompt_tokens_details: details } : {}),
          },
        }
      : {}),
  };
}

/** 解析 SSE 文本块为事件列表（容忍跨 chunk 的半行）。 */
export class SseBuffer {
  constructor() {
    this.buffer = "";
  }

  push(text) {
    this.buffer += text;
    const events = [];
    let idx;
    while ((idx = this.buffer.indexOf("\n\n")) !== -1) {
      const raw = this.buffer.slice(0, idx).replace(/\r/g, "");
      this.buffer = this.buffer.slice(idx + 2);
      const event = { event: "message", data: null, id: null };
      const dataLines = [];
      for (const line of raw.split("\n")) {
        if (line.startsWith("event:")) event.event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        else if (line.startsWith("id:")) event.id = line.slice(3).trim();
      }
      if (dataLines.length > 0) {
        const textData = dataLines.join("\n");
        try {
          event.data = JSON.parse(textData);
        } catch {
          event.data = textData;
        }
      }
      events.push(event);
    }
    return events;
  }

  end() {
    const rest = this.buffer.trim();
    this.buffer = "";
    if (!rest) return [];
    return this.push(`${rest}\n\n`);
  }
}

function sse(event, data, id) {
  const lines = [];
  if (id != null) lines.push(`id: ${id}`);
  if (event) lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join("\n")}\n\n`;
}

/** OpenAI SSE → Anthropic SSE（入站 /v1/messages）。 */
export class OpenAIToAnthropicStream {
  constructor(model) {
    this.model = model;
    this.id = `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    this.started = false;
    this.finished = false;
    this.currentBlock = null;
    this.nextIndex = 0;
    this.toolBlocks = new Map();
    this.usage = { input_tokens: 0, output_tokens: 0 };
    // 缓存断点与命中量：内部累积用（客户端可见的 usage 在 end() 里补报）
    this.cachedTokens = 0;
    this.cacheCreationTokens = 0;
    // 上游是否真的报过 usage。区分「报了个 0」与「压根没报」——
    // 调用方据此记 null 而不是 0，否则统计会把「未知」当成「零消耗」，静默少算。
    this.sawUsage = false;
    this.stopReason = "end_turn";
    this.buffer = new SseBuffer();
  }

  start() {
    if (this.started) return "";
    this.started = true;
    return sse("message_start", {
      type: "message_start",
      message: {
        id: this.id,
        type: "message",
        role: "assistant",
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  closeBlock() {
    if (!this.currentBlock) return "";
    const out = sse("content_block_stop", { type: "content_block_stop", index: this.currentBlock.index });
    this.currentBlock = null;
    return out;
  }

  openTextOrThinking(kind) {
    const index = this.nextIndex++;
    this.currentBlock = { index, kind };
    return sse("content_block_start", {
      type: "content_block_start",
      index,
      content_block: kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" },
    });
  }

  push(text) {
    let out = this.start();
    for (const event of this.buffer.push(text)) {
      const data = event.data;
      if (!data || typeof data !== "object") continue;
      // 专用渠道（catpaw 等）在 HTTP 200 流内发错误帧：转成 Anthropic error 事件
      // 透传给客户端，而不是被当成无 choices 的普通帧静默丢弃 → 空回复假成功。
      if (data.error && !data.choices) {
        this.stopReason = "end_turn";
        out += sse("error", { type: "error", error: data.error });
        continue;
      }
      if (data.usage) {
        this.sawUsage = true;
        this.usage.input_tokens = data.usage.prompt_tokens ?? this.usage.input_tokens;
        this.usage.output_tokens = data.usage.completion_tokens ?? this.usage.output_tokens;
        // 缓存命中/写入量：上游在末帧随 usage 一起给，此前完全没读，
        // 于是日志与客户端都看不到「缓存有没有生效」。
        const cache = readCacheTokens(data.usage);
        if (cache.cachedTokens > 0) this.cachedTokens = cache.cachedTokens;
        if (cache.cacheCreationTokens > 0) this.cacheCreationTokens = cache.cacheCreationTokens;
      }
      const choice = data.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta || {};

      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        if (!this.currentBlock || this.currentBlock.kind !== "thinking") {
          out += this.closeBlock();
          out += this.openTextOrThinking("thinking");
        }
        out += sse("content_block_delta", {
          type: "content_block_delta",
          index: this.currentBlock.index,
          delta: { type: "thinking_delta", thinking: delta.reasoning_content },
        });
      }

      if (typeof delta.content === "string" && delta.content) {
        if (!this.currentBlock || this.currentBlock.kind !== "text") {
          out += this.closeBlock();
          out += this.openTextOrThinking("text");
        }
        out += sse("content_block_delta", {
          type: "content_block_delta",
          index: this.currentBlock.index,
          delta: { type: "text_delta", text: delta.content },
        });
      }

      for (const call of delta.tool_calls || []) {
        const key = call.index ?? 0;
        let block = this.toolBlocks.get(key);
        if (!block) {
          out += this.closeBlock();
          const index = this.nextIndex++;
          block = {
            index,
            id: call.id || `toolu_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
            name: call.function?.name || "",
          };
          this.toolBlocks.set(key, block);
          this.currentBlock = { index, kind: "tool", key };
          out += sse("content_block_start", {
            type: "content_block_start",
            index,
            content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
          });
        }
        const args = call.function?.arguments;
        if (typeof args === "string" && args) {
          out += sse("content_block_delta", {
            type: "content_block_delta",
            index: block.index,
            delta: { type: "input_json_delta", partial_json: args },
          });
        }
      }

      if (choice.finish_reason) {
        this.stopReason = STOP_TO_ANTHROPIC[choice.finish_reason] || "end_turn";
      }
    }
    return out;
  }

  end() {
    if (this.finished) return "";
    this.finished = true;
    // 先把 buffer 里没被 \n\n 终结的残留帧冲出来。
    // 上游最后一帧（带 usage 的那帧）后面常常没有空行，若不 flush 就永远不解析，
    // sawUsage 会一直是 false —— 表现为「上游明明报了 usage，日志却记 null」。
    let out = "";
    const tail = String(this.buffer?.buffer || "").trim();
    if (tail) {
      this.buffer.buffer = "";
      out += this.push(`${tail}\n\n`);
    }
    out += this.closeBlock();
    // message_start 必须在首字节前发出，那时还不知道 input_tokens（上游末帧才给），
    // 所以它只能带 0。真实值在 message_delta 里补齐 —— 与 Anthropic 官方语义一致
    // （该事件是累积量，客户端取最新一次），也与本文件 AnthropicToOpenAIStream 的
    // 做法对称。此前 message_delta 只带 output_tokens，input_tokens 永远是 0，
    // 客户端据此算不出上下文体积和缓存命中率。
    out += sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: this.stopReason, stop_sequence: null },
      usage: {
        ...toAnthropicInputUsage(this.usage.input_tokens, this.cachedTokens, this.cacheCreationTokens),
        output_tokens: this.usage.output_tokens,
      },
    });
    out += sse("message_stop", { type: "message_stop" });
    return out;
  }
}

/** Anthropic SSE → OpenAI SSE（ZCode 等 Anthropic 格式上游）。 */
export class AnthropicToOpenAIStream {
  constructor(model) {
    this.model = model;
    this.id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    this.created = Math.floor(Date.now() / 1000);
    this.buffer = new SseBuffer();
    this.started = false;
    this.toolIndex = 0;
    this.finished = false;
    this.inputTokens = 0;
    this.cachedTokens = 0;
    this.cacheCreationTokens = 0;
  }

  chunk(delta, finishReason = null, usage = null) {
    return `data: ${JSON.stringify({
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(usage ? { usage } : {}),
    })}\n\n`;
  }

  push(text) {
    let out = "";
    if (!this.started) {
      this.started = true;
      out += this.chunk({ role: "assistant", content: "" });
    }
    for (const event of this.buffer.push(text)) {
      const data = event.data;
      if (!data || typeof data !== "object") continue;
      if (event.event === "message_start") {
        this.id = data.message?.id || this.id;
        this.model = data.message?.model || this.model;
        const startUsage = data.message?.usage || {};
        // Anthropic 的 input_tokens 不含缓存，另有两项缓存字段；合成总量时都要算进来。
        this.inputTokens = totalInputTokens(startUsage);
        const cache = readCacheTokens(startUsage);
        this.cachedTokens = cache.cachedTokens;
        this.cacheCreationTokens = cache.cacheCreationTokens;
      } else if (event.event === "content_block_start") {
        const block = data.content_block || {};
        if (block.type === "tool_use") {
          out += this.chunk({
            tool_calls: [{
              index: this.toolIndex,
              id: block.id || "",
              type: "function",
              function: { name: block.name || "", arguments: "" },
            }],
          });
          this.toolIndex += 1;
        }
      } else if (event.event === "content_block_delta") {
        const delta = data.delta || {};
        if (delta.type === "text_delta" && delta.text) {
          out += this.chunk({ content: delta.text });
        } else if (delta.type === "thinking_delta" && delta.thinking) {
          out += this.chunk({ reasoning_content: delta.thinking });
        } else if (delta.type === "input_json_delta" && delta.partial_json) {
          out += this.chunk({
            tool_calls: [{
              index: Math.max(0, this.toolIndex - 1),
              function: { arguments: delta.partial_json },
            }],
          });
        }
      } else if (event.event === "message_delta") {
        const reason = STOP_TO_OPENAI[data.delta?.stop_reason] || "stop";
        const output = data.usage?.output_tokens || 0;
        // 部分上游把缓存量与真实输入放在末帧 message_delta（官方语义是累积量），
        // 这里一并合并，避免只在 message_start 读过就丢掉后到的值。
        const deltaUsage = data.usage || {};
        const deltaInput = totalInputTokens(deltaUsage);
        if (deltaInput > 0) {
          this.inputTokens = deltaInput;
          const cache = readCacheTokens(deltaUsage);
          this.cachedTokens = cache.cachedTokens;
          this.cacheCreationTokens = cache.cacheCreationTokens;
        }
        const details = {};
        if (this.cachedTokens > 0) details.cached_tokens = this.cachedTokens;
        if (this.cacheCreationTokens > 0) details.cache_creation_tokens = this.cacheCreationTokens;
        out += this.chunk({}, reason, {
          prompt_tokens: this.inputTokens,
          completion_tokens: output,
          total_tokens: this.inputTokens + output,
          ...(Object.keys(details).length > 0 ? { prompt_tokens_details: details } : {}),
        });
      } else if (event.event === "message_stop") {
        out += "data: [DONE]\n\n";
        this.finished = true;
      } else if (event.event === "error") {
        out += `data: ${JSON.stringify({ error: data.error || data })}\n\n`;
      }
    }
    return out;
  }

  end() {
    if (this.finished) return "";
    this.finished = true;
    return "data: [DONE]\n\n";
  }
}
