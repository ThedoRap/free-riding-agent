/**
 * Amazon Quick 工具调用文本协议的流式解析器。
 *
 * ── 移植来源
 *   逐段移植参考实现 quick2api internal/prompt/toolparser.go：
 *   ToolStreamParser（:22-241，含扣留开标签前缀、512KB 上限、畸形体当文本、
 *   空白抑制、markdown fence 容错、parameters 兜底、arguments 字符串解包、
 *   id 缺省 call_+16 位 hex）与 StopFilter（:243-310）。
 *   parseStopSequences 对应 internal/prompt/openai_types.go:222-245。
 *
 * ── 为什么是文本协议
 *   Quick 上游没有原生工具调用。工具清单经 custom_prompt 下发，模型把调用写成
 *   <quick_tool_call>{"name","arguments"}</quick_tool_call>，这里在流里把它
 *   解析成 OpenAI 的 tool_calls 增量。指令文本见 amazonquick-chat.js 的
 *   buildToolSystemDirective（逐字照抄 convert.go:581-606）。
 *
 * ── 一处有意的差异（JSON 序列化口径，产品决定）
 *   Go 的 json.Marshal 对 map 键按字母序、并把 `< > &` 转义成 \u003c 等；
 *   本文件用 JSON.stringify（保持键的插入顺序、不做 HTML 转义）。解析后语义
 *   等价。为了指令文本仍与参考实现逐字一致，工具条目的键按 Go 的字母序构造
 *   （见 amazonquick-chat.js 的 buildToolSystemDirective）。
 */

import { randomBytes } from "node:crypto";

export const TOOL_CALL_OPEN_TAG = "<quick_tool_call>";
export const TOOL_CALL_CLOSE_TAG = "</quick_tool_call>";
/** 未闭合的 <quick_tool_call> 最多缓冲多少字节（参考实现 maxToolBlockBytes）。 */
export const MAX_TOOL_BLOCK_BYTES = 512 * 1024;

/**
 * 返回 s 末尾与 target 前缀匹配的最长长度 k（0 < k < target.length）。
 * 参考实现 toolparser.go:224-235 的 partialSuffixMatch。
 */
export function partialSuffixMatch(s, target) {
  let maxK = target.length - 1;
  if (s.length < maxK) maxK = s.length;
  for (let k = maxK; k > 0; k -= 1) {
    if (s.endsWith(target.slice(0, k))) return k;
  }
  return 0;
}

/** 缺省工具调用 id：call_ + 8 字节随机数的 16 位 hex（参考 newCallID）。 */
function newCallID() {
  return `call_${randomBytes(8).toString("hex")}`;
}

/**
 * 顶层字段按 Go `json.Unmarshal` 到结构体的匹配口径查找（字段名大小写不敏感）。
 *
 * 口径（见参考实现 toolparser.go:154-159 的 struct tag）：
 *   ① 精确匹配（tag 原样）优先 —— 对象里存在 `name` 就用它；
 *   ② 否则取第一个大小写变体（按对象键的出现顺序，即 JSON 文本顺序）；
 *   ③ 都没有 → 视为缺省（null 与缺省同义）。
 *
 * ★ 与 Go 解码器顺序覆盖语义的差异（如实记录）：Go 按出现顺序逐键赋值，
 *   同名字段同时出现时后出现的变体会覆盖前者（`{"name":"f","NAME":"g"}` 在 Go 里
 *   得到 "g"）。本仓按任务书 Q4 的验收口径「精确匹配优先于大小写变体」实现，
 *   因此该样本得到 "f"（tests/amazonquick-staging.test.js 第 12 类钉住）。
 *
 * @param {object} obj JSON.parse 的顶层对象
 * @param {string} tag 结构体 tag（全小写）
 * @returns {{present:boolean, value:unknown}}
 */
function lookupFieldCaseInsensitive(obj, tag) {
  if (Object.prototype.hasOwnProperty.call(obj, tag)) {
    return { present: true, value: obj[tag] };
  }
  const wanted = tag.toLowerCase();
  for (const key of Object.keys(obj)) {
    if (key.toLowerCase() === wanted) return { present: true, value: obj[key] };
  }
  return { present: false, value: undefined };
}

/**
 * 增量分离普通正文与 <quick_tool_call>...</quick_tool_call> 块。
 *
 * calls 元素形状 { index, id, name, argumentsJSON }；argumentsJSON 永远是字符串
 * （OpenAI 的 function.arguments 口径），内部已是紧凑 JSON 文本。
 */
export class ToolStreamParser {
  /**
   * @param {boolean} enabled  false 时全部文本原样透传
   * @param {Set<string>|null} [allowedTools]  非空时只认名单里的工具名
   */
  constructor(enabled, allowedTools = null) {
    this.enabled = Boolean(enabled);
    this.allowedTools = allowedTools || null;
    this.buf = "";
    this.inToolCall = false;
    this.nextIndex = 0;
    this.emittedAny = false;
    this.emittedNonWS = false;
  }

  /**
   * 消费一个文本增量。
   * @param {string} delta
   * @returns {{text:string, calls:Array<{index:number,id:string,name:string,argumentsJSON:string}>}}
   */
  feed(delta) {
    if (!delta) return { text: "", calls: [] };
    if (!this.enabled) return { text: delta, calls: [] };

    this.buf += delta;
    const out = [];
    const calls = [];
    const writeText = (seg) => {
      if (!seg) return;
      if (seg.trim() === "") {
        // 工具调用前后模型常吐的换行：还没输出过任何内容时不留这段空白。
        if (this.emittedAny && !this.emittedNonWS) return;
        out.push(seg);
        return;
      }
      this.emittedNonWS = true;
      out.push(seg);
    };

    for (;;) {
      if (!this.inToolCall) {
        const idx = this.buf.indexOf(TOOL_CALL_OPEN_TAG);
        if (idx >= 0) {
          if (idx > 0) writeText(this.buf.slice(0, idx));
          this.buf = this.buf.slice(idx + TOOL_CALL_OPEN_TAG.length);
          this.inToolCall = true;
          continue;
        }
        // 只扣留末尾可能还长成开标签的那一段，其余立即输出。
        const hold = partialSuffixMatch(this.buf, TOOL_CALL_OPEN_TAG);
        const emitLen = this.buf.length - hold;
        if (emitLen > 0) {
          writeText(this.buf.slice(0, emitLen));
          this.buf = this.buf.slice(emitLen);
        }
        break;
      }

      // 标签内：找闭标签。
      const endIdx = this.buf.indexOf(TOOL_CALL_CLOSE_TAG);
      if (endIdx < 0) {
        // Buffer.byteLength 按 UTF-8 字节算（参考实现的 len() 也是字节）。
        if (Buffer.byteLength(this.buf, "utf8") > MAX_TOOL_BLOCK_BYTES) {
          // 未闭合块超过安全上限：当普通文本原样输出（含开标签）。
          writeText(TOOL_CALL_OPEN_TAG + this.buf);
          this.buf = "";
          this.inToolCall = false;
        }
        break;
      }
      const rawBody = this.buf.slice(0, endIdx);
      this.buf = this.buf.slice(endIdx + TOOL_CALL_CLOSE_TAG.length);
      this.inToolCall = false;

      const tc = this.parseToolCallBody(rawBody);
      if (tc) {
        calls.push(tc);
        this.emittedAny = true;
      } else {
        // 畸形 payload 不静默丢：原样当文本输出。
        writeText(TOOL_CALL_OPEN_TAG + rawBody + TOOL_CALL_CLOSE_TAG);
      }
    }

    return { text: out.join(""), calls };
  }

  /**
   * 流结束时的收尾：仍在标签内则尝试按一次完整调用解析，否则当文本。
   * @returns {{text:string, calls:Array}}
   */
  flush() {
    if (!this.enabled || this.buf === "") return { text: "", calls: [] };
    const rem = this.buf;
    this.buf = "";
    if (this.inToolCall) {
      this.inToolCall = false;
      const tc = this.parseToolCallBody(rem);
      if (tc) {
        this.emittedAny = true;
        return { text: "", calls: [tc] };
      }
      return { text: TOOL_CALL_OPEN_TAG + rem, calls: [] };
    }
    // 已经输出过工具调用、只剩尾部空白时，抑制这段噪声。
    if (this.emittedAny && rem.trim() === "") return { text: "", calls: [] };
    return { text: rem, calls: [] };
  }

  /** 是否解析出过至少一个合法工具调用。 */
  hasToolCalls() {
    return this.emittedAny;
  }

  /**
   * 解析一个 <quick_tool_call> 体内文（参考 toolparser.go:143-221）。
   * @returns {{index:number,id:string,name:string,argumentsJSON:string}|null}
   */
  parseToolCallBody(raw) {
    let body = String(raw == null ? "" : raw).trim();
    // 模型偶尔把 JSON 再包一层 markdown fence：剥掉。
    if (body.startsWith("```")) {
      const nl = body.indexOf("\n");
      if (nl >= 0) body = body.slice(nl + 1);
      body = body.trimEnd();
      if (body.endsWith("```")) body = body.slice(0, -3);
      body = body.trim();
    }
    // 前后夹杂文字时取最外层 {...}。
    const start = body.indexOf("{");
    if (start > 0) {
      const end = body.lastIndexOf("}");
      if (end > start) body = body.slice(start, end + 1);
    }

    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    // 四个顶层键按 Go json.Unmarshal 的口径大小写不敏感查找（见
    // lookupFieldCaseInsensitive 的口径说明）。
    const nameField = lookupFieldCaseInsensitive(parsed, "name");
    const idField = lookupFieldCaseInsensitive(parsed, "id");
    const argsField = lookupFieldCaseInsensitive(parsed, "arguments");
    const paramsField = lookupFieldCaseInsensitive(parsed, "parameters");

    // Go 的 json.Unmarshal 到 struct 时，字段类型不匹配会让整次解析失败
    // （null 例外：按零值处理）。这里保持一致，不做「尽力解读」。
    if (nameField.present && nameField.value !== null && typeof nameField.value !== "string") return null;
    if (idField.present && idField.value !== null && typeof idField.value !== "string") return null;

    const name = typeof nameField.value === "string" ? nameField.value.trim() : "";
    if (name === "") return null;
    if (this.allowedTools && this.allowedTools.size > 0 && !this.allowedTools.has(name)) return null;

    let rawArgs = argsField.value;
    if (!argsField.present || rawArgs === null) rawArgs = paramsField.value;

    let argsJSON = "{}";
    if (rawArgs !== undefined && rawArgs !== null) {
      if (typeof rawArgs === "string") {
        // arguments 已经是 JSON 字符串：合法 JSON 就直接用，否则保留原字符串字面量。
        const trimmed = rawArgs.trim();
        if (trimmed === "") {
          argsJSON = "{}";
        } else if (isJSONText(trimmed)) {
          // 参考实现原样使用这段 JSON 文本（不重新紧凑化）。
          argsJSON = trimmed;
        } else {
          argsJSON = JSON.stringify(rawArgs);
        }
      } else {
        // 对象 / 数组 / 数字等：紧凑序列化（参考实现 json.Marshal(tmp)）。
        // 值来自 JSON.parse，JSON.stringify 不会失败（无循环引用）。
        argsJSON = JSON.stringify(rawArgs);
      }
    }

    let id = typeof idField.value === "string" ? idField.value.trim() : "";
    if (id === "") id = newCallID();
    const index = this.nextIndex;
    this.nextIndex += 1;
    return { index, id, name, argumentsJSON: argsJSON };
  }
}

/** JSON 文本是否可解析（参考 json.Valid）。 */
function isJSONText(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * OpenAI `stop` 的流式过滤器（参考 toolparser.go:243-310 的 StopFilter）。
 *
 * 命中前的内容输出，命中后停止；未命中时扣留末尾可能是某个停止词前缀的部分，
 * 多个停止词之间取最长扣留长度。
 */
export class StopFilter {
  /** @param {string[]} [stops] */
  constructor(stops = []) {
    const clean = [];
    let maxLen = 0;
    for (const s of Array.isArray(stops) ? stops : []) {
      if (typeof s !== "string" || s === "") continue;
      clean.push(s);
      if (s.length > maxLen) maxLen = s.length;
    }
    this.stops = clean;
    this.maxLen = maxLen;
    this.buf = "";
    this.stopped = false;
  }

  /**
   * @param {string} delta
   * @returns {{emit:string, hit:boolean}}
   */
  feed(delta) {
    if (this.stopped) return { emit: "", hit: true };
    if (this.stops.length === 0 || delta === "") return { emit: delta, hit: false };
    this.buf += delta;

    let earliest = -1;
    for (const st of this.stops) {
      const idx = this.buf.indexOf(st);
      if (idx >= 0 && (earliest < 0 || idx < earliest)) earliest = idx;
    }
    if (earliest >= 0) {
      const emit = this.buf.slice(0, earliest);
      this.buf = "";
      this.stopped = true;
      return { emit, hit: true };
    }

    let hold = 0;
    for (const st of this.stops) {
      const k = partialSuffixMatch(this.buf, st);
      if (k > hold) hold = k;
    }
    const emitLen = this.buf.length - hold;
    if (emitLen > 0) {
      const emit = this.buf.slice(0, emitLen);
      this.buf = this.buf.slice(emitLen);
      return { emit, hit: false };
    }
    return { emit: "", hit: false };
  }

  /** 流结束：吐出还扣着的尾巴（已命中则丢弃）。 */
  flush() {
    if (this.stopped || this.buf === "") return "";
    const out = this.buf;
    this.buf = "";
    return out;
  }
}

/**
 * OpenAI `stop` 解析（参考 openai_types.go:222-245）。
 *
 * 与参考实现一致：字符串 → 单元素列表（空串 → 空列表）；数组 → 只接受全是
 * 字符串的数组并去掉空串（混入非字符串元素时 Go 的 unmarshal 会整体失败，
 * 这里同样返回空列表）；其它类型 → 空列表。
 *
 * @param {unknown} raw body.stop 的原始值（已 JSON.parse 过）
 * @returns {string[]}
 */
export function parseStopSequences(raw) {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === "string") return raw !== "" ? [raw] : [];
  if (Array.isArray(raw)) {
    if (raw.some((s) => typeof s !== "string")) return [];
    return raw.filter((s) => s !== "");
  }
  return [];
}
