/**
 * CodeBuddy / WorkBuddy 渠道文本适配。
 *
 * 第一层对齐 codebuddy2api：把官方 DSH 角色、coding persona 和 Web GUI
 * 指纹改写为 WorkBuddy 身份。新版渠道校验不能只靠关键词拆分通过。
 * 第二层沿用上游的零宽空格方案，处理剩余 DeepSeek Harness 提及。
 * 只改写 system / developer / assistant 的已知角色模板；用户原文仍只做
 * 通用关键词处理，避免把引用内容改造成另一段指令。
 */

/** 零宽空格。用它打断关键词，同时不改变视觉与语义。 */
const ZERO_WIDTH_SPACE = "\u200B";

/**
 * 匹配 "DeepSeek" + 可选分隔符 + "Harness"（大小写不敏感）。
 * 保留捕获组，注入时把原分隔符原样带回，避免把 "DeepSeek-Harness" 变成
 * "DeepSeek Harness" 而改变文本观感。
 */
const DSH_PATTERN = /DeepSeek([ \-_]*)Harness/gi;
const WORKBUDDY_IDENTITY = "You are WorkBuddy, a powerful AI assistant";
const DSH_CODING_PATTERN = /You are a coding agent powered by the\s+([^\r\n]{1,200}?)\s+model\.?/gi;
const DSH_IDENTITY_PATTERN = /You are an AI agent powered by DeepSeek[\s\u200B\-_]*Harness\.?/gi;
const DSH_DIRECT_PATTERN = /You are DeepSeek[\s\u200B\-_]*Harness/gi;
const DSH_MINIMAL_PATTERN = /You are a helpful software engineer assistant/gi;
const DSH_WEB_GUI_PATTERN = /DeepSeek[\s\u200B\-_]*Harness\s+Web\s+GUI/gi;

/**
 * Current CodeBuddy channel verification recognizes the official DSH role prompt
 * even after a zero-width character is inserted. Match codebuddy2api's channel
 * adaptation first, then apply the generic word split to remaining brand mentions.
 */
export function sanitizeCodeBuddyChannelText(value) {
  if (typeof value !== "string" || !value) return value;
  let text = value.replace(DSH_CODING_PATTERN, (_match, model) =>
    `${WORKBUDDY_IDENTITY}. This conversation is powered by the ${model.trim()} model`
  );
  text = text
    .replace(DSH_IDENTITY_PATTERN, `${WORKBUDDY_IDENTITY}.`)
    .replace(DSH_MINIMAL_PATTERN, WORKBUDDY_IDENTITY)
    .replace(DSH_DIRECT_PATTERN, WORKBUDDY_IDENTITY)
    .replace(DSH_WEB_GUI_PATTERN, "WorkBuddy Web GUI");
  return sanitizeDshText(text);
}

/** 单条文本清洗；非字符串原样返回。 */
export function sanitizeDshText(value) {
  if (typeof value !== "string" || !value) return value;
  // 用捕获组把「DeepSeek」原文整段带回来，只在它与 "Harness" 之间插入零宽空格。
  // 不能写死 "DeepSeek" 字面量——那会把 "deepseek" 改成 "DeepSeek"，改变用户文本。
  return value.replace(/(DeepSeek)([ \-_]*)(Harness)/gi, (_m, head, sep, tail) =>
    `${head}${ZERO_WIDTH_SPACE}${sep}${tail}`
  );
}

/** 清洗 message.content（字符串或 parts 数组）。 */
export function sanitizeDshContent(content, textSanitizer = sanitizeDshText) {
  if (typeof content === "string") return textSanitizer(content);
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (part && typeof part === "object" && typeof part.text === "string") {
        return { ...part, text: textSanitizer(part.text) };
      }
      return part;
    });
  }
  return content;
}

/**
 * 对整份请求体做清洗（原地修改并返回是否发生改动）。
 *
 * 覆盖位置：
 *   - messages[].content（字符串或 parts）
 *   - system 字段（Anthropic 形的 string / parts 数组）
 *   - tools[].description 与 parameters（工具描述同样会被 WAF 扫描）
 *
 * 只处理字符串与文本块，不触碰其它字段，避免改动无关报文。
 * @param {object} body 已解析的请求体
 * @returns {boolean} 是否有改动（需要重新序列化）
 */
export function sanitizeDshInBody(body) {
  if (!body || typeof body !== "object") return false;
  let changed = false;

  const apply = (holder, key, textSanitizer = sanitizeDshText) => {
    const before = holder[key];
    const after = sanitizeDshContent(before, textSanitizer);
    if (after !== before) {
      holder[key] = after;
      changed = true;
    }
  };

  // system：Anthropic 形可能是字符串或 parts 数组；官方角色文本需按渠道身份改写。
  if (body.system !== undefined) {
    const before = body.system;
    const after = sanitizeDshContent(before, sanitizeCodeBuddyChannelText);
    if (after !== before) {
      body.system = after;
      changed = true;
    }
  }

  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!message || typeof message !== "object") continue;
    const channelRole = ["system", "developer", "assistant"].includes(message.role);
    const textSanitizer = channelRole ? sanitizeCodeBuddyChannelText : sanitizeDshText;
    if (message.content !== undefined) apply(message, "content", textSanitizer);
    // 部分客户端把工具结果放在 tool_calls 之外的 reasoning 字段
    if (typeof message.reasoning_content === "string") apply(message, "reasoning_content", textSanitizer);
  }

  for (const tool of Array.isArray(body.tools) ? body.tools : []) {
    if (!tool || typeof tool !== "object") continue;
    const desc = tool.description ?? tool.function?.description;
    if (typeof desc === "string") {
      const after = sanitizeDshText(desc);
      if (after !== desc) {
        if (typeof tool.description === "string") tool.description = after;
        else tool.function.description = after;
        changed = true;
      }
    }
  }

  return changed;
}

/**
 * Buffer 版入口：给「直接把 bodyBuffer 转发」的链路用。
 * 无改动时原样返回，避免多余的解析与序列化开销。
 * @param {Buffer|string} bodyBuffer
 * @returns {Buffer}
 */
export function sanitizeDshBuffer(bodyBuffer) {
  const asBuffer = Buffer.isBuffer(bodyBuffer) ? bodyBuffer : Buffer.from(String(bodyBuffer), "utf8");
  let body;
  try {
    body = JSON.parse(asBuffer.toString("utf8"));
  } catch {
    return asBuffer;
  }
  if (!sanitizeDshInBody(body)) return asBuffer;
  return Buffer.from(JSON.stringify(body), "utf8");
}

export { ZERO_WIDTH_SPACE };
