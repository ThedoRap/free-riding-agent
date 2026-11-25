/**
 * Amazon Quick 超大请求的分段上下文规划（staging）。
 *
 * ── 移植来源
 *   逐段移植参考实现 quick2api internal/quick/staging.go:10-496 的常量、
 *   measureUserMessageInnerBytes、PlanTurnFrames、splitSuffixForInlineCP、
 *   alignUTF8Ceil / alignUTF8Floor、preferNewlineCut。判定条件、指令文本、分段
 *   文案、错误文案全部逐字对齐；本文件不新增行为。
 *   执行侧（同一 thread 上按序发段、吞掉非末段事件、session_delete 只发一次）
 *   在 gateway/amazonquick.js::executeQuickTurn，对应 client.go:259-470。
 *
 * ── 为什么要分段
 *   Quick 单条 user_message 的内层 JSON 超过约 65KB 就会被上游以 FrameTooLarge
 *   拒绝（SNCS 接受 ~64,992 字节、超过 ~65,392 字节必拒）。agent 类客户端的系统
 *   提示动辄几十 KB，不分段就不可用。参考实现取 63,000 字节作保守上限，留约
 *   2KB 余量；超出则把上下文切成若干「part」在同一个 thread_id 上依次发送，
 *   非末段只让模型回 OK，末段才要求正式回答。
 *
 * ── ★ 所有长度与下标都是 UTF-8 字节
 *   Go 的 len(s)/s[i:j] 都是字节；本文件一律在 Buffer 上切片、对齐、找换行，
 *   切完再 toString("utf8")。**不用 JS 字符串下标** —— 一个 emoji 是 4 字节但
 *   length=2，按字符下标算会同时算错「是否超限」和「切点是否落在字符中间」。
 *   对齐规则照 Go 的 utf8.RuneStart：非续字节（(b & 0xC0) !== 0x80）才是字符起点。
 *
 * ── 末帧 custom_prompt 的取舍（照 staging.go:108-187）
 *   Quick 的 custom_prompt 是系统槽位，不受用户消息侧 prompt-attack 护栏扫描；
 *   所以优先把完整 CP 留在末帧，只把放不下的前缀当「reference notes」分段发送。
 *   完整 CP 放不下（连 128 字节正文余量都不够）时：
 *     ① 工具定义单独放得下 → 以 tool inline CP 为底，正文用 stageableSystemBody；
 *     ② 否则以 compact CP 为底，正文用 stageableCustomBody；
 *     再把正文最大的、能并进末帧 CP 的后缀（base + "\n\n" + suffix）留在末帧。
 *   末帧 CP 自身仍超限 → 退回 defaultCompactFallback，正文全量分段。
 */

import { Buffer } from "node:buffer";
import { buildUserMessageFrame } from "./amazonquick.js";
import { marshalAIDPInner } from "./amazonquick-eventstream.js";

/** 参考 staging.go:14：一帧内层 JSON 的保守字节上限（上游约 65KB 拒收，留约 2KB 余量）。 */
export const MaxInnerUserMessageBytes = 63_000;

/** 参考 staging.go:20：末帧留下正文的最小字节预算。 */
export const MinFinalTextHeadroom = 128;

/** 参考 staging.go:24：自动分段回合数上限（约 900KB UTF-8，约 Claude 200K token 窗口）。 */
export const MaxStagedTurns = 16;

/** 参考 staging.go:26，逐字：分段回合的系统指令（非末段 custom_prompt）。 */
export const STAGING_SYSTEM_DIRECTIVE =
  "[Direct API Mode] Do NOT invoke any AWS Quick built-in tools. Acknowledge each incoming part briefly with 'OK' and wait for the final part.";

/** 参考 staging.go:27，逐字：末帧 CP 放不下时的兜底紧凑提示。 */
export const DEFAULT_COMPACT_FALLBACK =
  "[Direct API Mode] Use the reference notes and context from earlier parts of this conversation. Do NOT invoke any built-in AWS Quick workspace, file, code, browser, memory, search, or connector tools.";

/** 测长时固定使用的 thread_id（参考 staging.go:76 的 sampleUUID）。 */
const SAMPLE_UUID = "00000000-0000-4000-8000-000000000000";

/** 分段文案模板（参考 staging.go:112-116，逐字）。 */
const FINAL_PREFIX_SAMPLE = "Part 99 of 99 (final part). Please respond now based on all parts above.\n\n";
const REF_PREFIX_SAMPLE = "Part 99 of 99 (reference notes). Please reply with 'OK' and wait for the next part.\n\n";
const CONV_PREFIX_SAMPLE = "Part 99 of 99 (conversation context). Please reply with 'OK' and wait for the next part.\n\n";
const ATT_PREFIX_SAMPLE = "Part 99 of 99 (attached files). Please reply with 'OK' and wait for the next part.\n\n";
const ATT_ONLY_BODY = "Attached files for this conversation are included with this part.";

/**
 * 上下文超出分段能力（结构照参考 staging.go:30-37 的 ContextOverflowError）。
 * code 固定 "context_overflow"：chat 层据此回 400 context_length_exceeded。
 */
export class ContextOverflowError extends Error {
  constructor(message) {
    super(message);
    this.name = "ContextOverflowError";
    this.code = "context_overflow";
  }
}

function overflow(message) {
  return new ContextOverflowError(message);
}

/* ══════════════════════════════════════════════════════════════
 * 字节级 UTF-8 工具（参考 staging.go:457-496）
 * ══════════════════════════════════════════════════════════════ */

/** 该字节是否是 UTF-8 字符起点（Go utf8.RuneStart：非续字节 0b10xxxxxx）。 */
function isRuneStartByte(byte) {
  return (byte & 0xc0) !== 0x80;
}

/** 对齐到 >= idx 的最近字符起点（参考 staging.go:457-468）。 */
function alignUtf8CeilBuf(buf, idx) {
  if (idx <= 0) return 0;
  if (idx >= buf.length) return buf.length;
  while (idx < buf.length && !isRuneStartByte(buf[idx])) idx += 1;
  return idx;
}

/** 对齐到 <= idx 的最近字符起点（参考 staging.go:470-478）。 */
function alignUtf8FloorBuf(buf, idx) {
  if (idx >= buf.length) return buf.length;
  while (idx > 0 && !isRuneStartByte(buf[idx])) idx -= 1;
  return idx;
}

/** [start, end) 内最后一个 byte 的位置；没有返回 -1（strings.LastIndexByte 语义）。 */
function lastIndexByteInRange(buf, byte, start, end) {
  for (let i = end - 1; i >= start; i -= 1) {
    if (buf[i] === byte) return i;
  }
  return -1;
}

/** [start, end) 内第一个 byte 的位置；没有返回 -1（strings.IndexByte 语义）。 */
function indexByteInRange(buf, byte, start, end) {
  for (let i = start; i < end; i += 1) {
    if (buf[i] === byte) return i;
  }
  return -1;
}

/**
 * 尽量在换行后切分（参考 staging.go:480-496）。
 * 在 maxCut 前 maxCut/6（上限 4096）字节的窗口里找最后一个 '\n'，找到就返回到它之后；
 * 否则原样返回 maxCut。返回值是**字节下标**。
 */
function preferNewlineCutBuf(buf, maxCut) {
  if (maxCut <= 0 || maxCut >= buf.length) return maxCut;
  let window = Math.floor(maxCut / 6);
  if (window > 4096) window = 4096;
  const minCut = Math.max(1, maxCut - window);
  const nl = lastIndexByteInRange(buf, 0x0a, minCut, maxCut);
  if (nl >= 0) return nl + 1;
  return maxCut;
}

/** 字符串版的 alignUtf8Ceil（导出给单测；下标是 UTF-8 字节下标）。 */
export function alignUtf8Ceil(s, idx) {
  return alignUtf8CeilBuf(Buffer.from(String(s == null ? "" : s), "utf8"), idx);
}

/** 字符串版的 alignUtf8Floor（导出给单测；下标是 UTF-8 字节下标）。 */
export function alignUtf8Floor(s, idx) {
  return alignUtf8FloorBuf(Buffer.from(String(s == null ? "" : s), "utf8"), idx);
}

/** 字符串版的 preferNewlineCut（导出给单测；返回值是 UTF-8 字节下标）。 */
export function preferNewlineCut(s, maxCut) {
  return preferNewlineCutBuf(Buffer.from(String(s == null ? "" : s), "utf8"), maxCut);
}

/** 字符串按 UTF-8 字节 trim；返回 Buffer（Go strings.TrimSpace 的边界语义）。 */
function trimToBuf(value) {
  return Buffer.from(String(value == null ? "" : value).trim(), "utf8");
}

/* ══════════════════════════════════════════════════════════════
 * 测长
 * ══════════════════════════════════════════════════════════════ */

/**
 * 一帧 user_message 的内层 JSON 字节数（参考 staging.go:78-85）。
 * thread_id 固定用 sampleUUID（不影响长度），便于与真实帧的字节上限比较。
 *
 * @param {string} surfaceType
 * @param {string} agentMode
 * @param {string} thinkingEffort
 * @param {string} customPrompt
 * @param {string} text
 * @param {Array<object>|null} [attachments]
 * @returns {number} UTF-8 字节数
 */
export function measureUserMessageInnerBytes(
  surfaceType, agentMode, thinkingEffort, customPrompt, text, attachments = null,
) {
  const frame = buildUserMessageFrame({
    threadId: SAMPLE_UUID,
    surfaceType,
    agentMode,
    thinkingEffort,
    customPrompt,
    text,
    attachments,
  });
  return marshalAIDPInner(frame).length;
}

/* ══════════════════════════════════════════════════════════════
 * 规划
 * ══════════════════════════════════════════════════════════════ */

/**
 * 把 req 规划成 1..16 个顺序回合（参考 staging.go:87-404 的 PlanTurnFrames）。
 *
 * @param {object} req
 * @param {string} req.text 用户正文
 * @param {string} [req.customPrompt] 完整 custom_prompt（现有拼装结果）
 * @param {string} [req.thinkingEffort]
 * @param {Array<object>|null} [req.attachments] 不透明对象数组（本批测试用假对象）
 * @param {string} [req.compactCustomPrompt]
 * @param {string} [req.toolInlineCustomPrompt]
 * @param {string} [req.stageableSystemBody]
 * @param {string} [req.stageableCustomBody]
 * @param {string} surfaceType
 * @param {string} agentMode
 * @param {number} [maxInnerBytes] <= 0 时取 MaxInnerUserMessageBytes
 * @returns {{turns:Array<{text:string,customPrompt:string,thinkingEffort:string,
 *            attachments:Array<object>|null,isStaging:boolean}>,
 *           singleSize:number}}
 * @throws {ContextOverflowError} 超过 16 段 / 单段都放不下 / 元数据或附件超限
 */
export function planTurnFrames(req, surfaceType, agentMode = "", maxInnerBytes = MaxInnerUserMessageBytes) {
  const request = req || {};
  const text = String(request.text == null ? "" : request.text);
  const customPrompt = String(request.customPrompt == null ? "" : request.customPrompt);
  const thinkingEffort = request.thinkingEffort == null ? "" : request.thinkingEffort;
  const attachments = Array.isArray(request.attachments) && request.attachments.length > 0
    ? request.attachments
    : null;
  let limit = Number.isFinite(Number(maxInnerBytes)) ? Math.trunc(Number(maxInnerBytes)) : 0;
  if (limit <= 0) limit = MaxInnerUserMessageBytes;

  const singleSize = measureUserMessageInnerBytes(
    surfaceType, agentMode, thinkingEffort, customPrompt, text, attachments,
  );
  if (singleSize <= limit) {
    return {
      turns: [{
        text,
        customPrompt,
        thinkingEffort,
        attachments,
        isStaging: false,
      }],
      singleSize,
    };
  }

  // 参考 staging.go:118-131：附件挂在第一个分段回合（用 tiny stagingSystemDirective），
  // Quick 会跨回合保留 Turn 0 的附件，这样图片不会抢末帧 custom_prompt 的字节预算。
  const stageAttachmentsOnFirst = attachments !== null;
  if (stageAttachmentsOnFirst) {
    const attOverhead = measureUserMessageInnerBytes(
      surfaceType,
      agentMode,
      "low",
      STAGING_SYSTEM_DIRECTIVE,
      ATT_PREFIX_SAMPLE + ATT_ONLY_BODY,
      attachments,
    );
    if (attOverhead > limit) {
      throw overflow(`request attachments exceed Amazon Quick's ${limit}-byte frame limit (${attOverhead} bytes)`);
    }
  }

  // 参考 staging.go:132-187：末帧 CP 的取舍。
  let keepCustomPromptInline = false;
  let finalCP = String(request.compactCustomPrompt == null ? "" : request.compactCustomPrompt).trim();
  if (finalCP === "") finalCP = DEFAULT_COMPACT_FALLBACK;
  let stageBody = null;

  if (customPrompt === "") {
    keepCustomPromptInline = true;
    finalCP = "";
  } else {
    const probeSize = measureUserMessageInnerBytes(
      surfaceType,
      agentMode,
      thinkingEffort,
      customPrompt,
      FINAL_PREFIX_SAMPLE + "a".repeat(MinFinalTextHeadroom),
      null,
    );
    if (probeSize <= limit) {
      keepCustomPromptInline = true;
      finalCP = customPrompt;
    } else {
      let baseCP = finalCP;
      let candidateBody = trimToBuf(request.stageableCustomBody);
      if (candidateBody.length === 0) candidateBody = Buffer.from(customPrompt, "utf8");
      const toolCP = String(request.toolInlineCustomPrompt == null ? "" : request.toolInlineCustomPrompt).trim();
      if (toolCP !== "") {
        const toolSize = measureUserMessageInnerBytes(
          surfaceType,
          agentMode,
          thinkingEffort,
          toolCP,
          FINAL_PREFIX_SAMPLE + "a".repeat(MinFinalTextHeadroom),
          null,
        );
        if (toolSize <= limit) {
          baseCP = toolCP;
          candidateBody = trimToBuf(request.stageableSystemBody);
        }
      }
      const split = splitSuffixForInlineCpBytes(
        baseCP,
        candidateBody,
        surfaceType,
        agentMode,
        thinkingEffort,
        FINAL_PREFIX_SAMPLE,
        limit,
      );
      stageBody = split.prefix;
      finalCP = split.finalCP;
    }
  }

  // 参考 staging.go:169-187：末帧 CP 自身不能超限。
  let finalOverhead = measureUserMessageInnerBytes(
    surfaceType,
    agentMode,
    thinkingEffort,
    finalCP,
    FINAL_PREFIX_SAMPLE,
    null,
  );
  if (finalOverhead + MinFinalTextHeadroom > limit) {
    keepCustomPromptInline = false;
    finalCP = DEFAULT_COMPACT_FALLBACK;
    stageBody = trimToBuf(request.stageableCustomBody);
    if (stageBody.length === 0) stageBody = Buffer.from(customPrompt, "utf8");
    finalOverhead = measureUserMessageInnerBytes(
      surfaceType,
      agentMode,
      thinkingEffort,
      finalCP,
      FINAL_PREFIX_SAMPLE,
      null,
    );
    if (finalOverhead + MinFinalTextHeadroom > limit) {
      throw overflow(`request metadata exceed Amazon Quick's ${limit}-byte frame limit (${finalOverhead} bytes)`);
    }
  }

  /** @type {Array<{kind:"attachments"|"reference"|"conversation", body:Buffer}>} */
  const parts = [];

  /** 第一段的附件（参考 staging.go:195-200）。 */
  const attachmentsForNextPart = () => (stageAttachmentsOnFirst && parts.length === 0 ? attachments : null);

  /**
   * 把 src 按「放进一帧」的上限切成若干段（参考 staging.go:203-252）。
   * 每次测长在 Buffer 切片上做，切点对齐 UTF-8 字符起点。
   */
  const sliceForFrame = (src, kind, cp, effort, prefixTpl, frameLimit) => {
    let rem = src;
    while (rem.length > 0) {
      const currentAtts = attachmentsForNextPart();
      const fits = (n) => measureUserMessageInnerBytes(
        surfaceType,
        agentMode,
        effort,
        cp,
        prefixTpl + rem.subarray(0, n).toString("utf8"),
        currentAtts,
      ) <= frameLimit;
      if (fits(rem.length)) {
        parts.push({ kind, body: rem });
        break;
      }
      let lo = 1;
      let hi = rem.length;
      let best = 0;
      while (lo <= hi) {
        const mid = lo + Math.floor((hi - lo) / 2);
        const cut = alignUtf8FloorBuf(rem, mid);
        if (cut === 0) {
          lo = mid + 1;
          continue;
        }
        if (fits(cut)) {
          best = cut;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (best === 0) {
        if (currentAtts !== null) {
          // 附件几乎独占了 Turn 0：给它们一个独立的第一段。
          parts.push({ kind: "attachments", body: Buffer.from(ATT_ONLY_BODY, "utf8") });
          if (parts.length >= MaxStagedTurns) {
            throw overflow(`prompt is too large (${singleSize} bytes; exceeds maximum ${MaxStagedTurns} staged context parts)`);
          }
          continue;
        }
        throw overflow("unable to fit prompt chunk within Amazon Quick frame size limit");
      }
      const cut = preferNewlineCutBuf(rem, best);
      if (cut <= 0) throw overflow("unable to advance prompt chunk split within frame size limit");
      parts.push({ kind, body: rem.subarray(0, cut) });
      rem = rem.subarray(cut);
      if (parts.length >= MaxStagedTurns) {
        throw overflow(`prompt is too large (${singleSize} bytes; exceeds maximum ${MaxStagedTurns} staged context parts)`);
      }
    }
  };

  // 参考 staging.go:254-259：完整 CP 放不下时只把放不下的前缀当 reference notes 分段。
  if (!keepCustomPromptInline && stageBody !== null && stageBody.length > 0) {
    sliceForFrame(stageBody, "reference", STAGING_SYSTEM_DIRECTIVE, "low", REF_PREFIX_SAMPLE, limit);
  }

  // 参考 staging.go:261-355：正文切段（每段 + 末帧 finalCP 都必须 <= limit）。
  if (text === "") {
    if (stageAttachmentsOnFirst && parts.length === 0) {
      parts.push({ kind: "attachments", body: Buffer.from(ATT_ONLY_BODY, "utf8") });
    }
    parts.push({ kind: "conversation", body: Buffer.from("Continue.", "utf8") });
  } else {
    const textBuf = Buffer.from(text, "utf8");
    // 整段正文 + finalCP 放得下（附件另算，单独第一段）→ 直接作末段。
    if (measureUserMessageInnerBytes(
      surfaceType, agentMode, thinkingEffort, finalCP, FINAL_PREFIX_SAMPLE + text, null,
    ) <= limit) {
      if (stageAttachmentsOnFirst && parts.length === 0) {
        parts.push({ kind: "attachments", body: Buffer.from(ATT_ONLY_BODY, "utf8") });
      }
      parts.push({ kind: "conversation", body: textBuf });
    } else {
      let rem = textBuf;
      while (rem.length > 0) {
        if (parts.length > 0 || !stageAttachmentsOnFirst) {
          if (measureUserMessageInnerBytes(
            surfaceType,
            agentMode,
            thinkingEffort,
            finalCP,
            FINAL_PREFIX_SAMPLE + rem.toString("utf8"),
            null,
          ) <= limit) {
            parts.push({ kind: "conversation", body: rem });
            break;
          }
        }
        const currentAtts = attachmentsForNextPart();
        const fits = (n) => measureUserMessageInnerBytes(
          surfaceType,
          agentMode,
          "low",
          STAGING_SYSTEM_DIRECTIVE,
          CONV_PREFIX_SAMPLE + rem.subarray(0, n).toString("utf8"),
          currentAtts,
        ) <= limit;
        let lo = 1;
        let hi = rem.length;
        let best = 0;
        while (lo <= hi) {
          const mid = lo + Math.floor((hi - lo) / 2);
          const cut = alignUtf8FloorBuf(rem, mid);
          if (cut === 0) {
            lo = mid + 1;
            continue;
          }
          if (fits(cut)) {
            best = cut;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (best === 0) {
          if (currentAtts !== null) {
            parts.push({ kind: "attachments", body: Buffer.from(ATT_ONLY_BODY, "utf8") });
            if (parts.length >= MaxStagedTurns) {
              throw overflow(`prompt is too large (${singleSize} bytes; exceeds maximum ${MaxStagedTurns} staged context parts)`);
            }
            continue;
          }
          throw overflow("unable to fit conversation chunk within Amazon Quick frame size limit");
        }
        let cut;
        if (best === rem.length) {
          // 剩余正文整段能放进一个分段：改找「能放进末帧的最大后缀」起点，
          // 让整轮恰好再多一段完成（参考 staging.go:314-342）。
          let tailLo = 1;
          let tailHi = rem.length;
          let bestStart = rem.length;
          while (tailLo <= tailHi) {
            const mid = tailLo + Math.floor((tailHi - tailLo) / 2);
            const start = alignUtf8CeilBuf(rem, rem.length - mid);
            if (start >= rem.length) {
              tailHi = mid - 1;
              continue;
            }
            const size = measureUserMessageInnerBytes(
              surfaceType,
              agentMode,
              thinkingEffort,
              finalCP,
              FINAL_PREFIX_SAMPLE + rem.subarray(start).toString("utf8"),
              null,
            );
            if (size <= limit) {
              bestStart = start;
              tailLo = mid + 1;
            } else {
              tailHi = mid - 1;
            }
          }
          if (bestStart >= rem.length) {
            // 连最小后缀都放不进末帧（边界情形）：折半兜底。
            bestStart = alignUtf8FloorBuf(rem, Math.floor(rem.length / 2));
          } else {
            // 后缀里 512 字节内有换行就后移到换行后（后缀仍放得下，见 staging.go:338-340）。
            const nl = indexByteInRange(rem, 0x0a, bestStart, rem.length);
            const rel = nl >= 0 ? nl - bestStart : -1;
            if (rel >= 0 && bestStart + rel + 1 < rem.length && rel <= 512) {
              bestStart = bestStart + rel + 1;
            }
          }
          cut = bestStart;
        } else {
          cut = preferNewlineCutBuf(rem, best);
        }
        if (cut <= 0) throw overflow("unable to advance staged conversation split within frame size limit");
        parts.push({ kind: "conversation", body: rem.subarray(0, cut) });
        rem = rem.subarray(cut);
        if (parts.length >= MaxStagedTurns) {
          throw overflow(`prompt is too large (${singleSize} bytes; exceeds maximum ${MaxStagedTurns} staged context parts)`);
        }
      }
    }
  }

  // 参考 staging.go:357-359：例如 reference 已占满 16 段、正文再追加一段的情形。
  if (parts.length > MaxStagedTurns) {
    throw overflow(`prompt is too large (${singleSize} bytes; requires ${parts.length} staged parts, limit is ${MaxStagedTurns})`);
  }

  const total = parts.length;
  const turns = [];
  for (let i = 0; i < total; i += 1) {
    const partNum = i + 1;
    const isFinal = i === total - 1;
    const turnAtts = i === 0 && stageAttachmentsOnFirst ? attachments : null;
    const body = parts[i].body.toString("utf8");
    if (!isFinal) {
      let label = "conversation context";
      if (parts[i].kind === "reference") label = "reference notes";
      else if (parts[i].kind === "attachments") label = "attached files";
      turns.push({
        text: `Part ${partNum} of ${total} (${label}). Please reply with 'OK' and wait for the next part.\n\n${body}`,
        customPrompt: STAGING_SYSTEM_DIRECTIVE,
        thinkingEffort: "low",
        attachments: turnAtts,
        isStaging: true,
      });
    } else {
      turns.push({
        text: `Part ${partNum} of ${total} (final part). Please respond now based on all parts above.\n\n${body}`,
        customPrompt: finalCP,
        thinkingEffort,
        attachments: turnAtts,
        isStaging: false,
      });
    }
  }
  return { turns, singleSize };
}

/**
 * 把 body 最大的、能与 baseCP 一起放进末帧 CP 的后缀并进去（参考 staging.go:406-456）。
 *
 * 末帧 = custom_prompt(baseCP + "\n\n" + suffix) + 128 字节正文余量，必须 <= limit。
 * 放入后窗口 1024 字节内有换行就后移到换行后（避免把一行正文切两半的感觉）。
 *
 * @param {string} baseCP
 * @param {string|Buffer} body
 * @param {string} surfaceType
 * @param {string} agentMode
 * @param {string} thinkingEffort
 * @param {string} finalPrefixSample
 * @param {number} limit
 * @returns {{prefix:Buffer, finalCP:string}}
 */
function splitSuffixForInlineCpBytes(
  baseCP, body, surfaceType, agentMode, thinkingEffort, finalPrefixSample, limit,
) {
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(String(body == null ? "" : body), "utf8");
  const trimmed = trimToBuf(bodyBuf.toString("utf8"));
  if (trimmed.length === 0) return { prefix: Buffer.alloc(0), finalCP: baseCP };
  const joinCP = (suffix) => (baseCP === "" ? suffix : `${baseCP}\n\n${suffix}`);
  const fits = (start) => measureUserMessageInnerBytes(
    surfaceType,
    agentMode,
    thinkingEffort,
    joinCP(trimmed.subarray(start).toString("utf8")),
    finalPrefixSample + "a".repeat(MinFinalTextHeadroom),
    null,
  ) <= limit;

  if (fits(0)) return { prefix: Buffer.alloc(0), finalCP: joinCP(trimmed.toString("utf8")) };

  let lo = 1;
  let hi = trimmed.length;
  let bestStart = trimmed.length;
  while (lo <= hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const start = alignUtf8CeilBuf(trimmed, trimmed.length - mid);
    if (start >= trimmed.length) {
      hi = mid - 1;
      continue;
    }
    if (fits(start)) {
      bestStart = start;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (bestStart >= trimmed.length) return { prefix: trimmed, finalCP: baseCP };

  const nl = indexByteInRange(trimmed, 0x0a, bestStart, trimmed.length);
  if (nl >= 0) {
    const rel = nl - bestStart;
    if (rel <= 1024 && bestStart + rel + 1 < trimmed.length) bestStart = bestStart + rel + 1;
  }

  const prefixText = trimmed.subarray(0, bestStart).toString("utf8").trim();
  const suffixText = trimmed.subarray(bestStart).toString("utf8").trim();
  if (suffixText === "") return { prefix: trimmed, finalCP: baseCP };
  return { prefix: Buffer.from(prefixText, "utf8"), finalCP: joinCP(suffixText) };
}

/**
 * 字符串版的 splitSuffixForInlineCp（导出给单测）。
 * @returns {{prefix:string, finalCP:string}}
 */
export function splitSuffixForInlineCp(
  baseCP, body, surfaceType, agentMode, thinkingEffort, finalPrefixSample, maxInnerBytes,
) {
  const result = splitSuffixForInlineCpBytes(
    baseCP, body, surfaceType, agentMode, thinkingEffort, finalPrefixSample, maxInnerBytes,
  );
  return { prefix: result.prefix.toString("utf8"), finalCP: result.finalCP };
}
