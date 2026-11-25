/**
 * Amazon Quick 模型解析：「模型名 → agent_mode / thinking_effort」。
 *
 * ── 移植来源
 *   参考实现 quick2api internal/models/models.go（LookupCatalog 95-103、
 *   NormalizeReasoningEffort 113-131、BudgetToEffort 133-147、Resolve 149-258）。
 *   effort 的五路取值（reasoning_effort / reasoningEffort / reasoning / thinking /
 *   extra_body.*）来自 internal/prompt/openai_types.go:122-156。
 *
 * ── 为什么还要本文件（目录已在 models/catalog/amazonquick.js）
 *   目录条目是**展示表**（/api/models 只白名单转发展示字段）；这里是**路由**用的
 *   纯函数与规范 id 表。六个模型 id → 模式的映射只有目录那**一份**，本文件从目录
 *   读 agentMode/thinkingEffort，不再手抄一遍。
 *
 * ── 三条解析路径的优先级（参考 README「动态调整思考强度与模型别名」）
 *   显式请求参数（reasoning_effort / reasoning / thinking / extra_body）
 *     > 模型名后缀（(high) / -thinking / -max …）
 *     > 目录里的模型默认值。
 *   注意：显式参数**只覆盖 effort，不改 agent_mode 与 canonical id** ——
 *   参考实现的行为就是如此（models.go:171-174、:248-250），例如
 *   `quick-opus-5.5-thinking` + `reasoning_effort:"none"` → smart + off，
 *   canonical 仍是 thinking 那一条。
 */

import { amazonquickModels } from "./catalog/amazonquick.js";

/** 六个规范模型（目录条目的路由视图；参考 models.go:20-93）。 */
export const AMAZONQUICK_MODEL_SPECS = amazonquickModels;

/** 按规范 id 查表（大小写不敏感，参考 models.go:95-103）。 */
export function lookupAmazonQuickModel(canonicalId) {
  const key = String(canonicalId || "").trim().toLowerCase();
  if (!key) return null;
  return AMAZONQUICK_MODEL_SPECS.find((spec) => spec.id.toLowerCase() === key) || null;
}

/**
 * OpenAI reasoning_effort → Quick thinking_effort（参考 models.go:113-131，逐字）。
 * @returns {{ok:boolean, effort:string}} ok=false 表示「没给/不认识」，调用方保留原值
 */
export function normalizeReasoningEffort(raw) {
  switch (String(raw == null ? "" : raw).trim().toLowerCase()) {
    case "":
      return { ok: false, effort: "" };
    case "none":
    case "off":
    case "disabled":
    case "false":
    case "0":
      return { ok: true, effort: "off" };
    case "minimal":
    case "low":
      return { ok: true, effort: "low" };
    case "medium":
    case "med":
      return { ok: true, effort: "medium" };
    case "high":
      return { ok: true, effort: "high" };
    case "max":
    case "xhigh":
    case "very_high":
      return { ok: true, effort: "max" };
    default:
      return { ok: false, effort: "" };
  }
}

/** thinking budget → Quick thinking_effort（参考 models.go:133-147，逐字）。 */
export function budgetToEffort(budget) {
  const n = Number(budget);
  if (!Number.isFinite(n) || n <= 0) return "off";
  if (n <= 4096) return "low";
  if (n <= 16384) return "medium";
  if (n <= 32768) return "high";
  return "max";
}

/** Go 里 `json.Unmarshal(raw, &v)` 只有在类型匹配时才算命中；这里显式判型。 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** `json.RawMessage` 语义：undefined / null / 空串都算「没给」。 */
function rawValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || trimmed === "null") return null;
    // 调用方可能把 body 里的 JSON 字符串原样递进来（如 "{\"effort\":\"high\"}"）
    if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  return value;
}

/**
 * OpenRouter/Responses 风格 `reasoning`（参考 openai_types.go:45-80，逐字）。
 * @returns {string} 已归一化的 effort 原语（可能是 "off"/"high"/预算映射结果），"" = 没给
 */
export function parseReasoningValue(raw) {
  const value = rawValue(raw);
  if (value === null) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "boolean") return value ? "high" : "off";
  if (isPlainObject(value)) {
    const effort = typeof value.effort === "string" ? value.effort.trim() : "";
    if (effort) return effort;
    if (typeof value.enabled === "boolean") {
      if (!value.enabled) return "off";
      if (Number.isFinite(Number(value.max_tokens)) && value.max_tokens != null) {
        return budgetToEffort(Number(value.max_tokens));
      }
      return "high";
    }
    if (Number.isFinite(Number(value.max_tokens)) && value.max_tokens != null) {
      return budgetToEffort(Number(value.max_tokens));
    }
  }
  return "";
}

/**
 * Anthropic/DeepSeek 风格 `thinking`（参考 openai_types.go:82-118，逐字）。
 * @returns {string} 已归一化的 effort 原语，"" = 没给
 */
export function parseThinkingValue(raw) {
  const value = rawValue(raw);
  if (value === null) return "";
  if (typeof value === "boolean") return value ? "high" : "off";
  if (typeof value === "string") {
    switch (value.trim().toLowerCase()) {
      case "disabled":
      case "none":
      case "off":
      case "false":
        return "off";
      case "enabled":
      case "adaptive":
      case "true":
        return "high";
      default:
        return value.trim();
    }
  }
  if (isPlainObject(value)) {
    const type = typeof value.type === "string" ? value.type.trim().toLowerCase() : "";
    if (type === "disabled" || type === "none" || type === "off") return "off";
    if (type === "enabled" || type === "adaptive") {
      if (Number.isFinite(Number(value.budget_tokens)) && value.budget_tokens != null) {
        return budgetToEffort(Number(value.budget_tokens));
      }
      return "high";
    }
  }
  return "";
}

/**
 * 从 OpenAI 形请求体取出思考强度指令（参考 openai_types.go:120-156）。
 *
 * 五路取值固定顺序：reasoning_effort → reasoningEffort → reasoning →
 * thinking → extra_body.{reasoning_effort,reasoningEffort,reasoning,thinking}。
 * 前一命中即返回，后面的不参与比较（参考实现同款短路）。
 *
 * @param {object} body
 * @returns {string} 归一化前的原语（"" = 没给）
 */
export function effectiveReasoningEffort(body) {
  if (!isPlainObject(body)) return "";
  const direct = typeof body.reasoning_effort === "string" ? body.reasoning_effort.trim() : "";
  if (direct) return direct;
  const camel = typeof body.reasoningEffort === "string" ? body.reasoningEffort.trim() : "";
  if (camel) return camel;
  const viaReasoning = parseReasoningValue(body.reasoning);
  if (viaReasoning) return viaReasoning;
  const viaThinking = parseThinkingValue(body.thinking);
  if (viaThinking) return viaThinking;
  const extra = isPlainObject(body.extra_body) ? body.extra_body : null;
  if (extra) {
    for (const key of ["reasoning_effort", "reasoningEffort"]) {
      const value = typeof extra[key] === "string" ? extra[key].trim() : "";
      if (value) return value;
    }
    if (extra.reasoning !== undefined) {
      const eff = parseReasoningValue(extra.reasoning);
      if (eff) return eff;
    }
    if (extra.thinking !== undefined) {
      const eff = parseThinkingValue(extra.thinking);
      if (eff) return eff;
    }
  }
  return "";
}

/**
 * Amazon Quick 专用的 effort 取值：优先读**剥离前**的原始请求体里的
 * `x_anthropic_thinking`。
 *
 * ── 为什么需要这个函数（2026-11-24 第 1 批审查 P2）
 *   Anthropic 形入站经 protocol/anthropic.js 的 anthropicToOpenAIRequest 变成
 *   OpenAI 形时，`thinking:{type:"enabled",budget_tokens:12000}` 被存进内部承载
 *   字段 `x_anthropic_thinking`（:343）。而 gateway/upstream.js 在把请求交给任何
 *   **非 Anthropic 形**上游（含本渠道的专用适配器）之前会调
 *   stripCacheControlBuffer，那里把 carrier 翻译成 GLM 风格
 *   `thinking:{type:"enabled"}` 并**丢掉 budget**（protocol/anthropic.js:165-171）。
 *   于是本渠道的 budget→effort 映射（budgetToEffort）在 Anthropic 形入站下
 *   永远走不到：预算 12000 应是 medium，实际落成 high。
 *
 * ── 为什么不去改全局转换语义
 *   stripCacheControl 是十几个 OpenAI 形渠道共用的入口。给它保留 budget 会让那些
 *   上游收到它们本来没见过的字段（严格上游直接 400），或者改变它们现有的
 *   「enabled → high」行为 —— 那属于动别人的语义。所以这里只让**本渠道**在
 *   剥离前多拿一份原始体，由本文件自己读 carrier；其它渠道的报文一个字节不变。
 *
 * @param {object} strippedBody 已剥离承载字段的请求体（适配器手里那份）
 * @param {Buffer|string|null} rawBodyBuffer 剥离前的原始请求体（可为空）
 * @returns {string} 归一化前的 effort 原语（"" = 没给）
 */
export function quickReasoningEffort(strippedBody, rawBodyBuffer) {
  if (rawBodyBuffer) {
    let raw = null;
    try {
      raw = JSON.parse(Buffer.isBuffer(rawBodyBuffer) ? rawBodyBuffer.toString("utf8") : String(rawBodyBuffer));
    } catch {
      raw = null;
    }
    const carrier = raw && isPlainObject(raw.x_anthropic_thinking) ? raw.x_anthropic_thinking : null;
    if (carrier) {
      const eff = parseThinkingValue(carrier);
      if (eff) return eff;
    }
  }
  return effectiveReasoningEffort(strippedBody);
}

/** 参考 models.go:158 的前缀表（按顺序各剥一次，与 Go 的 TrimPrefix 循环等价）。 */
const MODEL_PREFIXES = ["amazon-quick/", "quick/", "[quick]-", "[aws]-"];

/** 参考 models.go:192-206 的连字符后缀表（保持原顺序）。 */
const EFFORT_SUFFIXES = [
  { suffix: "-thinking", effort: "high" },
  { suffix: "-xhigh", effort: "max" },
  { suffix: "-max", effort: "max" },
  { suffix: "-high", effort: "high" },
  { suffix: "-medium", effort: "medium" },
  { suffix: "-med", effort: "medium" },
  { suffix: "-low", effort: "low" },
  { suffix: "-minimal", effort: "low" },
  { suffix: "-none", effort: "off" },
  { suffix: "-off", effort: "off" },
];

/**
 * 入站模型名 → Quick 路由目标（参考 models.go:149-258，逐字）。
 *
 * @param {string} modelName 客户端原始模型名（允许带前缀/后缀）
 * @param {string} [reasoningEffort] 已从请求体取出的思考强度原语
 * @returns {{requestedModel:string, canonicalId:string, agentMode:string, thinkingEffort:string}|null}
 *   null = 认不出（参考实现此时回 400 Unsupported model）
 */
export function resolveAmazonQuickModel(modelName, reasoningEffort = "") {
  let raw = String(modelName == null ? "" : modelName).trim();
  if (!raw) raw = "quick-sonnet-5.5";
  let norm = raw.toLowerCase();

  for (const prefix of MODEL_PREFIXES) {
    if (norm.startsWith(prefix)) norm = norm.slice(prefix.length);
  }

  // 1) 规范 id 精确匹配：模型默认值直接生效（显式参数只覆盖 effort）
  const exact = AMAZONQUICK_MODEL_SPECS.find((spec) => spec.id.toLowerCase() === norm);
  if (exact) {
    const target = {
      requestedModel: raw,
      canonicalId: exact.id,
      agentMode: exact.agentMode,
      thinkingEffort: exact.thinkingEffort,
    };
    const explicit = normalizeReasoningEffort(reasoningEffort);
    if (explicit.ok) target.thinkingEffort = explicit.effort;
    return target;
  }

  // 2) 后缀解析：括号后缀优先，其次连字符后缀
  let effort = "off";
  let hasSuffixEffort = false;
  if (norm.endsWith(")")) {
    const open = norm.lastIndexOf("(");
    if (open > 0) {
      const inner = norm.slice(open + 1, norm.length - 1);
      const parsed = normalizeReasoningEffort(inner);
      if (parsed.ok) {
        norm = norm.slice(0, open).trim();
        effort = parsed.effort;
        hasSuffixEffort = true;
      }
    }
  }
  if (!hasSuffixEffort) {
    for (const item of EFFORT_SUFFIXES) {
      if (norm.endsWith(item.suffix)) {
        norm = norm.slice(0, norm.length - item.suffix.length);
        effort = item.effort;
        hasSuffixEffort = true;
        break;
      }
    }
  }

  // 3) 关键字匹配
  let agentMode;
  let canonicalId;
  if (norm === "fast" || norm === "quick-fast" || norm.includes("haiku")) {
    agentMode = "fast";
    canonicalId = "quick-haiku-5.5";
  } else if (norm === "balanced" || norm === "quick-balanced" || norm.includes("sonnet")) {
    agentMode = "balanced";
    canonicalId = hasSuffixEffort && effort !== "off" ? "quick-sonnet-5.5-thinking" : "quick-sonnet-5.5";
  } else if (norm === "smart" || norm === "quick-smart" || norm.includes("opus")) {
    agentMode = "smart";
    if (effort === "max") canonicalId = "quick-opus-5.5-max";
    else if (effort === "off") canonicalId = "quick-opus-5.5";
    else canonicalId = "quick-opus-5.5-thinking";
  } else if (norm === "advanced" || norm === "quick-advanced") {
    // 参考 models.go:238-243：advanced 不在目录里（隐藏模式），未指定后缀时默认 high
    agentMode = "advanced";
    canonicalId = "quick-advanced";
    if (!hasSuffixEffort) effort = "high";
  } else {
    return null;
  }

  const explicit = normalizeReasoningEffort(reasoningEffort);
  if (explicit.ok) effort = explicit.effort;

  return { requestedModel: raw, canonicalId, agentMode, thinkingEffort: effort };
}
