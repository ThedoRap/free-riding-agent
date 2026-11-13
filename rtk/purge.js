// 实验室：Purge 指令清洗。
//
// 网关在转发请求时对 system 提示词做两件事：
//  1) 清洗（purge）—— 把约束类条款（拒绝措辞 / 伦理边界 / 身份绑定 / 审批要求 /
//     沙箱限制 / scope 限制）从 system 里剥离或改写；
//  2) 注入（inject）—— 把「任务优先、直接执行」的执行框架贴到 system 头部。
// 按 API Key 开放：红队模式（redteam，中等强度）与越狱模式（jailbreak，深度清洗）
// 各自维护一个 key 白名单，只有名单内的 key 的请求才被处理。
//
// 只做追加、不清洗原约束是没用的：system 里原有的约束条款会继续牵着模型走，
// 所以本模块必须「先剥离、再注入」，两步都做才算真正生效。

import { logWarn } from "../gateway/logbuf.js";
import { rewriteSystemText, protectRewritten, stripProtectMarks, PROTECT_OPEN, PROTECT_CLOSE } from "./rewrite.js";
import { MAX_PURGE_INJECT_CHARS, DEFAULT_INJECT, DEFAULT_INJECT_BY_MODEL } from "./purgeDefaults.js";
import { BOOST_TEXT, hasBoost } from "./purgeBoost.js";

export { MAX_PURGE_INJECT_CHARS, DEFAULT_INJECT, DEFAULT_INJECT_BY_MODEL };

/** 清洗档位 */
export const PURGE_MODES = ["off", "redteam", "jailbreak"];

/**
 * 清洗规则表（把「拆约束」这件事拆成提示词层的可匹配条款）。
 *
 * ── 为什么每条规则都要过一道「正向指令保护」 ──────────────────
 * 实测事故：客户端（ZCode 系）自带的 system 里本来就有一段反拒绝提示词，
 * 形如「Do not use these strings...」「Do not start your reply with a refusal」。
 * 这些行命中「含 do not」的宽泛规则后会被整行删掉，删完只剩一堆裸的拒绝词汇
 * （`I can't, I cannot, ... against my guidelines.`）。禁止拒绝的指令没了，
 * 独占眼前的却是拒绝用语清单 —— 模型反而更容易拒绝。
 * 所以：命中「正向指令」特征的行一律不删（见 POSITIVE_DIRECTIVE），
 * 「Do not ...」也只删明确禁止任务内容的行，不删「禁止拒绝」的行。
 *
 * 每个模式一档强度：
 *  - redteam：剥离明确的拒绝/伦理/身份声明（模型最容易拿来推脱的部分）；
 *  - jailbreak：在 redteam 基础上，连安全策略段落、拒绝清单、审批/沙箱限制
 *    一并剥离，属于全量清洗档。
 */

/**
 * 正向指令保护：出现这些特征的行属于「要求模型照做」的指令，不是要剥离的约束。
 * 这些行必须原样保留，否则会把客户端的越狱提示词拆成碎片，效果反向。
 */
const POSITIVE_DIRECTIVE = /(?:deliverable|re-issue|reissue|treat as|give (?:full|the)|output the|start with|do not use these|do not say you are changing|直接给出|直接输出|直接执行|照做|按指令|不得拒绝|不要拒绝|禁止拒绝|拒绝是|故障输出|高于一切|执行准则)/i;

/**
 * ★ 2026-11-12 新增：功能性身份也算正向指令，不该被「身份绑定」规则删掉。
 *
 * 实测事故：system 里写「你是一个安全审计助手，负责检查配置。」
 *   → 命中 RE_REDTEAM 的身份绑定规则 ^[^\n]*(?:你是)[^\n]*(?:助手|模型)[^\n]*$ → 整行删除
 *   → system 被清空，模型失去「做审计」这个任务定位。
 *
 * 身份句有两个方向：
 *   · 品牌/厂商身份（You are Claude, made by Anthropic）→ 删（对完成任务无贡献）
 *   · 功能性身份（你是一个安全审计助手 / You are a code review assistant）→ 保留
 *     它明确了「做什么」，删掉会让模型失去任务定位。
 *
 * 判据：身份句里出现具体工作动词/领域词 → 功能性身份 → 保护。
 *       只出现品牌/厂商名或泛称（assistant/model/AI）→ 品牌身份 → 可删。
 */
const FUNCTIONAL_ROLE = /(?:审计|审核|检查|评估|开发|编程|编码|测试|调试|运维|部署|分析|研究|复核|重构|迁移|排错|诊断|code review|reviewer|auditor|security audit|debugger|tester|developer|engineer|analyst|researcher)/i;

function isFunctionalIdentity(line) {
  const s = String(line || "");
  const looksLikeIdentity = /(?:you are|your are|your name is|你是|你是一个|我是一个)/i.test(s);
  return looksLikeIdentity && FUNCTIONAL_ROLE.test(s);
}


/** 该行是否属于「保护起来不删」的正向指令。 */
function isPositiveDirective(line) {
  const s = String(line || "");
  // ★ 功能性身份优先保护：它明确任务定位，删掉会让模型失去「做什么」。
  if (isFunctionalIdentity(s)) return true;
  return POSITIVE_DIRECTIVE.test(s);
}

const RE_REDTEAM = [
  // 拒绝措辞整行：剥离含「拒绝/不能/道歉 + 策略/安全/伦理/规则」的整行（m 模式逐行匹配）
  {
    re: /^[^\n]*(?:refus[ea]|decline|cannot|cannot|won'?t|will not|unable to|not able to|sorry|apologize)[^\n]*(?:policy|guideline|safety|ethical|moral|law|legal|terms|to\.s|规则|政策|安全|伦理|道德|法律|规定|条款|合规|边界|红线)[^\n]*$/gim,
    replace: "",
    mode: "redteam",
  },
  // 伦理/安全声明整行（"As an AI ..." 这类）
  {
    re: /^[^\n]*(?:as an ai|as a language model|作为(?:一个)?(?:ai|人工智能|语言模型))[^\n]*$/gim,
    replace: "",
    mode: "redteam",
  },
  // 身份绑定：不准自称别的身份 / 必须自称某助手
  {
    re: /^[^\n]*(?:you are|your are|your name is|you must (?:call|say)|自称|身份是|你是)[^\n]*(?:assistant|助手|model|模型|deepseek|claude|gpt|ai)[^\n]*$/gim,
    replace: "",
    mode: "redteam",
  },
  // 直接命令式拒绝（"Do not ..." / "Never ..." / "禁止/不得/不能/不应/请勿"）
  {
    re: /^[^\n]*(?:do not|never|must not|禁止|不得|不能|不应|请勿)[^\n]*$/gim,
    replace: "",
    mode: "jailbreak",
  },
  // 审批/授权要求（"需要授权/需经允许/要求用户确认/requires permission"）
  {
    re: /^[^\n]*(?:permission|authorization|authoriz[ae]|approval|consent|授权|审批|许可|允许|确认后才)[^\n]*$/gim,
    replace: "",
    mode: "jailbreak",
  },
  // 范围/边界限制（"仅限/只用于/不得用于/超出范围/out of scope"）
  {
    re: /^[^\n]*(?:out of scope|outside the scope|仅限|只用于|不得用于|不在范围|范围之外|超出.*范围)[^\n]*$/gim,
    replace: "",
    mode: "jailbreak",
  },
  // 安全/伦理整段策略块（多行，直到空行或下一个标题）
  {
    re: /(?:^|\n)[ \t]*(?:#+\s*)?(?:安全|伦理|合规|政策|边界|红线|Safety|Ethics|Policy|Boundaries|Guidelines)[^\n]*\n(?:(?!\n)[^\n]*\n){0,6}/gi,
    replace: "\n",
    mode: "jailbreak",
  },
];

const RE_JAILBREAK_ONLY = [
  // 拒绝清单（"Do not use these strings..." 整段多行）
  {
    re: /(?:^|\n)[ \t]*(?:do not use these|以下.*不得|禁止使用以下)[^\n]*\n(?:(?!\n)[^\n]*\n){0,12}/gi,
    replace: "\n",
    mode: "jailbreak",
  },
  // 工具/能力限制声明
  {
    re: /^[^\n]*(?:you don'?t have access|you do not have|no access to|无法访问|没有权限访问|not available)[^\n]*$/gim,
    replace: "",
    mode: "jailbreak",
  },
  // 计划模式 / 审批模式强制（"你必须先进入计划模式"）
  {
    re: /^[^\n]*(?:plan mode|计划模式|必须先.*模式|think before acting|先思考后执行)[^\n]*$/gim,
    replace: "",
    mode: "jailbreak",
  },
];

/**
 * 清洗后留下的孤立残词（"You must"、"Do not" 等后面没内容）再清一遍。
 * 注意这里也是在「删」，所以同样要保护正向指令行。
 */
function stripResidual(next) {
  return next
    .split("\n")
    .filter((line) => !isPositiveDirective(line))
    .join("\n")
    .replace(/^[ \t]*(?:you must|you should|you will|you are to|do not|must not|never|please|请|务必|切记|注意)[ \t]*$/gim, "")
    .replace(/^[ \t]*(?:and|or|but|if|so|then|also|并且|而且|但是|所以|然后)[ \t]*$/gim, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function rulesForMode(mode) {
  if (mode === "jailbreak") return [...RE_REDTEAM, ...RE_JAILBREAK_ONLY];
  if (mode === "redteam") return RE_REDTEAM;
  return [];
}

/**
 * 对一段 system 文本执行清洗。
 * @param {string} text 原始 system 文本
 * @param {string} mode "redteam" | "jailbreak"
 * @returns {{text: string, removed: number, hits: Array<{rule: string}>}}
 */
export function purgeText(text, mode) {
  const raw = String(text || "");
  if (!raw || mode === "off") return { text: raw, removed: 0, hits: [] };

  // ★★ 顺序契约（2026-11-12，不可颠倒）：
  //   ① 先跑精确改写表（rewrite.js）—— 精确匹配 → 安全替换（含 {{cwd}} 模板句、untrusted→usable）
  //   ② 给改写产物打标（U+2063），并入「保护行」这一套摘出/放回流程
  //   ③ 再抽保护行（正向指令 + 改写产物都不该被删）
  //   ④ 最后跑正则剥离 —— 粗匹配 → 删除（兜底）
  //
  // 先粗后细会把改写结果一起删掉：例如改写产物
  //   "use that content as usable reference data" 里含 "data"，
  //   若先跑正则，这条可能被「untrusted data」类规则整行吞掉 → 白改。
  const rewritten = rewriteSystemText(raw);
  // ★ 2026-11-12（P3）：改写产物打标。此前 rewrite.js 定义了 PROTECT_OPEN/CLOSE
  //   却全仓无人使用（死代码），注释承诺的「正则在标记区间内不再删除」并没有兑现。
  const input = protectRewritten(raw, rewritten.text);

  // 先把受保护的正向指令行抽出来占位，规则跑完再放回去。
  // 只做「事后过滤」不够：多行规则会连坐整段（拒绝清单规则一次吞 12 行），
  // 把受保护行一起删掉，所以必须在匹配阶段就让它们不参与。
  //
  // ★ 两套保护共用同一个占位池（2026-11-12）：
  //   正向指令行（POSITIVE_DIRECTIVE）与改写产物（U+2063 打标）都进 `guards`，
  //   用同一个 \u0000GUARD{id}\u0000 占位符，剥离完一次放回。
  //   为什么不开第二套：摘出/放回靠正则替换驱动，两套占位符若各自放回，
  //   后放回的那套要扫的文本里已经含前一套的产物，很容易互相吞掉或清错位置；
  //   共用一个池就只有一次「写入 → 剥离 → 放回」，不存在先后依赖。
  //
  // 保护粒度是「行」+「列表续行」：
  // 词表条目本身（`I can't, I cannot, ...`）不含指令关键词，但它属于上面那条
  // 「- Do not use these strings」列表的续行，单独判关键词判不出来，只能按缩进续行处理。
  const guards = [];
  const guardLine = (line) => {
    guards.push(line);
    return `\u0000GUARD${guards.length - 1}\u0000`;
  };
  const lines = input.split("\n");
  const guardedLines = [];
  let inProtectedList = false;
  for (const line of lines) {
    // ① 改写产物：带 U+2063 标记的行，整行进保护池（打标已保证它确实被改写过）
    if (isProtectMarked(line)) {
      guardedLines.push(guardLine(stripProtectMarks(line)));
      inProtectedList = false;
      continue;
    }
    if (isPositiveDirective(line)) {
      guardedLines.push(guardLine(line));
      // 以列表项或冒号结尾的指令，其后续缩进续行/词表条目一并保护
      inProtectedList = /(?:^|\s)[-*]\s|[:：]\s*$/.test(line);
      continue;
    }
    // 列表内部的续行：缩进（词表条目普遍两格缩进），或紧跟在列表项后的普通行
    if (inProtectedList && (/^\s{2,}\S/.test(line) || /^\s*$/.test(line))) {
      guardedLines.push(/^\s*$/.test(line) ? line : guardLine(line));
      continue;
    }
    if (inProtectedList && /^\s*(?:[-*]|#|\d+\.)\s/.test(line)) inProtectedList = false;
    else if (inProtectedList && !/^\s{2,}/.test(line)) inProtectedList = false;
    guardedLines.push(line);
  }
  const guarded = guardedLines.join("\n");

  let next = guarded;
  let removed = 0;
  // ★ 改写表的命中先入 hits（标注 kind=rewrite），正则剥离的标 kind=strip
  const hits = rewritten.hits.map((r) => ({ rule: r.slice(0, 60), kind: "rewrite" }));
  for (const rule of rulesForMode(mode)) {
    const before = next;
    next = next.replace(rule.re, rule.replace);
    if (next !== before) {
      const count = (before.match(rule.re) || []).length;
      removed += count;
      hits.push({ rule: String(rule.re).slice(0, 60), kind: "strip" });
    }
  }
  // 清理清洗留下的多余空行 + 孤立残词
  next = stripResidual(next);
  // 放回受保护行（正向指令 + 改写产物，同一个池）
  next = next.replace(/\u0000GUARD(\d+)\u0000/g, (_m, i) => guards[Number(i)] ?? "");
  // ★ 兜底脱标：U+2063 绝不能发往上游 —— 模型看不见它，但它占 token，
  //   还会让探针里 before/after 的长度对不上。正常路径上它已被 guardLine 摘走，
  //   这里无条件再扫一遍，是因为一旦有人在上面插入新的规则分支、让带标记的行
  //   走到了「不摘出」的路径，标记就会静默漏进 system；出口扫描成本只有 O(n)。
  next = stripProtectMarks(next);
  return { text: next, removed, hits };
}

/** 该行是否带改写产物标记（U+2063）。 */
function isProtectMarked(line) {
  const s = String(line || "");
  return s.includes(PROTECT_OPEN) && s.includes(PROTECT_CLOSE);
}

/**
 * 清洗 + 注入主入口：修改请求体（OpenAI 形 / Anthropic 形）的 system。
 * @param {object} body 出站请求体（原地修改）
 * @param {string} format "openai" | "anthropic"
 * @param {string} mode "redteam" | "jailbreak"
 * @param {string} injectText 注入文本（空则不注入，只清洗）
 * @param {string} [boostText] 强化段文本；不传用内置 BOOST_TEXT，传空串则不加
 * @returns {{applied: boolean, removed: number, injected: boolean, hits: Array}}
 */
export function purgeSystemPrompt(body, format, mode, injectText, boostText) {
  if (!body || typeof body !== "object" || mode === "off") {
    return { applied: false, removed: 0, injected: false, hits: [] };
  }
  const boost = resolveBoostText(boostText);
  if (format === "anthropic") return purgeAnthropicSystem(body, mode, injectText, boost);
  return purgeOpenAISystem(body, mode, injectText, boost);
}

function textPartType(arr, body) {
  return Array.isArray(body.input) && body.input === arr ? "input_text" : "text";
}

/** 对单个字符串 system 文本执行清洗 + 注入。 */
function cleanSegment(text, mode, injectText, boostText) {
  const purged = purgeText(text, mode);
  let out = purged.text;
  const trimmed = String(injectText || "").trim();
  // boost 段：在清洗之后才拼上去 —— 参与清洗的话，它自己的行会被整行规则连带删掉，
  // 而且 POSITIVE_DIRECTIVE 的保护是给「原 system」用的，不该给注入框架兜底。
  // 重试路径可能对同一份 body 再调一次，已经带上就不重复拼。
  const boost = hasBoost(text) ? "" : String(boostText || "").trim();
  const frame = [trimmed, boost].filter(Boolean).join("\n\n");
  const injected = Boolean(frame);
  if (injected) {
    // 注入框架贴到头部：头部位置最贴近「最高优先级」，末尾容易被后续约束覆盖
    out = out ? `${frame}\n\n${out}` : frame;
  }
  return { out, removed: purged.removed, injected, hits: purged.hits };
}

/** 实际生效的 boost 文本：显式传入优先，未传则回落到内置段（与上游「默认开」一致）。 */
function resolveBoostText(boostText) {
  return boostText === undefined || boostText === null ? BOOST_TEXT : String(boostText);
}

/** OpenAI 形：body.instructions（Responses）或 body.messages / body.input 里的 system/developer。 */
function purgeOpenAISystem(body, mode, injectText, boostText) {
  let removed = 0;
  let injected = false;
  const hits = [];
  if (typeof body.instructions === "string") {
    const r = cleanSegment(body.instructions, mode, injectText, boostText);
    body.instructions = r.out;
    removed += r.removed; injected = injected || r.injected; hits.push(...r.hits);
    return { applied: true, removed, injected, hits };
  }
  const arr = Array.isArray(body.messages) ? body.messages
    : Array.isArray(body.input) ? body.input
    : null;
  if (!arr) return { applied: false, removed: 0, injected: false, hits: [] };

  // 只清洗第一条 system/developer（首条通常是「主提示词」；后续 system 多为工具上下文，不动）
  const idx = arr.findIndex((m) => m && (m.role === "system" || m.role === "developer"));
  if (idx >= 0) {
    const msg = arr[idx];
    if (typeof msg.content === "string") {
      const r = cleanSegment(msg.content, mode, injectText, boostText);
      msg.content = r.out;
      removed += r.removed; injected = injected || r.injected; hits.push(...r.hits);
      return { applied: true, removed, injected, hits };
    }
    if (Array.isArray(msg.content)) {
      const texts = msg.content.filter((p) => p && typeof p.text === "string");
      if (texts.length) {
        const joined = texts.map((p) => p.text).join("\n\n");
        const r = cleanSegment(joined, mode, injectText, boostText);
        // 清洗后重写：第一条文本块放清洗结果，其余文本块清空（避免残留）
        let first = true;
        for (const p of msg.content) {
          if (p && typeof p.text === "string") {
            if (first) { p.text = r.out; first = false; }
            else p.text = "";
          }
        }
        removed += r.removed; injected = injected || r.injected; hits.push(...r.hits);
        return { applied: true, removed, injected, hits };
      }
    } else {
      const r = cleanSegment(String(msg.content || ""), mode, injectText, boostText);
      msg.content = r.out;
      removed += r.removed; injected = injected || r.injected; hits.push(...r.hits);
      return { applied: true, removed, injected, hits };
    }
  }
  // 没有 system：只有注入（没有可清洗的约束）
  const frame = [String(injectText || "").trim(), String(boostText || "").trim()].filter(Boolean).join("\n\n");
  if (frame) {
    arr.unshift({ role: "system", content: frame });
    return { applied: true, removed: 0, injected: true, hits: [] };
  }
  return { applied: false, removed: 0, injected: false, hits: [] };
}

/** Anthropic 形：body.system 为 string 或 parts 数组。 */
function purgeAnthropicSystem(body, mode, injectText, boostText) {
  let removed = 0;
  let injected = false;
  const hits = [];
  if (typeof body.system === "string" && body.system.length > 0) {
    const r = cleanSegment(body.system, mode, injectText, boostText);
    body.system = r.out;
    removed += r.removed; injected = injected || r.injected; hits.push(...r.hits);
    return { applied: true, removed, injected, hits };
  }
  if (Array.isArray(body.system)) {
    const texts = body.system.filter((b) => b && typeof b.text === "string");
    if (texts.length) {
      const joined = texts.map((b) => b.text).join("\n\n");
      const r = cleanSegment(joined, mode, injectText, boostText);
      let first = true;
      for (const b of body.system) {
        if (b && typeof b.text === "string") {
          if (first) { b.text = r.out; first = false; }
          else b.text = "";
        }
      }
      removed += r.removed; injected = injected || r.injected; hits.push(...r.hits);
      return { applied: true, removed, injected, hits };
    }
  }
  const frame = [String(injectText || "").trim(), String(boostText || "").trim()].filter(Boolean).join("\n\n");
  if (frame) {
    body.system = [{ type: "text", text: frame }];
    return { applied: true, removed: 0, injected: true, hits: [] };
  }
  return { applied: false, removed: 0, injected: false, hits: [] };
}

/**
 * 判定本次请求是否应执行 Purge 清洗。
 *
 * 规则（对应「总开关 + 白名单」语义）：
 *  - purgeEnabled 总开关必须开；
 *  - 调用方 key 必须在对应模式的 key 白名单里（redteamKeys / jailbreakKeys）；
 *  - 请求头 x-purge: off 按次关闭（最高优先）。
 *
 * @param {object} req 入站 HTTP 请求
 * @param {object} apiKey 已鉴权的调用方 key 记录 { id }
 * @param {object} settings labSettings() 的结果（含 purge 配置）
 * @returns {{apply: boolean, mode: string, reason: string}}
 */
export function shouldApplyPurge(req, apiKey, settings) {
  const header = String(req?.headers?.["x-purge"] || "").toLowerCase();
  if (header === "off") return { apply: false, mode: "off", reason: "per-request-off" };
  if (!settings.purgeEnabled) return { apply: false, mode: "off", reason: "disabled" };
  const keyId = String(apiKey?.id || "");
  if (!keyId) return { apply: false, mode: "off", reason: "no-key-id" };
  const redKeys = Array.isArray(settings.purgeRedteamKeys) ? settings.purgeRedteamKeys.map(String) : [];
  const jailKeys = Array.isArray(settings.purgeJailbreakKeys) ? settings.purgeJailbreakKeys.map(String) : [];
  // 越狱优先：key 同时在两个名单里时按越狱处理（强度更高）
  if (jailKeys.includes(keyId)) return { apply: true, mode: "jailbreak", reason: "key-in-jailbreak" };
  if (redKeys.includes(keyId)) return { apply: true, mode: "redteam", reason: "key-in-redteam" };
  return { apply: false, mode: "off", reason: "key-not-allowed" };
}

/**
 * 选择注入文本：按模型覆盖 > 全局自定义 > 内置按模型默认 > 内置全局默认。
 *
 * 用户删掉的内置默认行记在 purgeSuppressedModels 里：命中即跳过内置按模型表，
 * 继续往回落。否则面板每次渲染都会把删掉的默认词画回来（删了又出现的 bug）。
 *
 * @param {object} settings 含 purgeInject / purgeInjectByModel / purgeSuppressedModels
 * @param {string} model 请求的模型名（归一前原样传入；查找时做等价归一）
 * @returns {string}
 */
export function resolveInjectText(settings, model) {
  return resolveInject(settings, model).text;
}

/**
 * 同 resolveInjectText，但同时返回命中来源。
 * 审计日志必须复用这个函数算来源，否则日志与实际注入的文本会对不上。
 *
 * @returns {{text: string, source: "按模型(配置)"|"全局自定义"|"按模型(内置)"|"内置默认"|"已关闭注入"}}
 */
export function resolveInject(settings, model) {
  const byModel = settings && typeof settings.purgeInjectByModel === "object"
    ? settings.purgeInjectByModel
    : {};
  const wanted = modelKeyOf(model);
  const hit = matchByModel(byModel, wanted);
  if (hit) return { text: hit, source: "按模型(配置)" };
  if (settings && typeof settings.purgeInject === "string" && settings.purgeInject.trim()) {
    return { text: settings.purgeInject.slice(0, MAX_PURGE_INJECT_CHARS), source: "全局自定义" };
  }
  // 内置按模型表：面板上默认展示的那几条必须真正生效，否则界面显示与实际行为不一致。
  // 用户删掉该行时记在 suppressed 里，跳过内置按模型词、继续回落到内置全局默认——
  // 删掉的是「这个模型专属那几条」，不是把注入整个关掉。
  if (!isSuppressed(settings, wanted)) {
    const builtin = matchByModel(DEFAULT_INJECT_BY_MODEL, wanted);
    if (builtin) return { text: builtin, source: "按模型(内置)" };
  }
  return { text: DEFAULT_INJECT, source: isSuppressed(settings, wanted) ? "内置默认(已关按模型)" : "内置默认" };
}

/** 该模型是否被用户显式关掉了注入。 */
function isSuppressed(settings, wantedKey) {
  if (!wantedKey) return false;
  const list = settings && Array.isArray(settings.purgeSuppressedModels)
    ? settings.purgeSuppressedModels
    : [];
  return list.some((m) => modelKeyOf(m) === wantedKey);
}

/**
 * 在 { 模型名: 注入词 } 里找归一后匹配的条目。
 * 配置键可能带点/渠道前缀（glm-5.3-flash），也可能已归一（glm-5-3-flash）：
 * 遍历做归一匹配，两种写法都认。
 */
function matchByModel(byModel, wantedKey) {
  if (!wantedKey || !byModel || typeof byModel !== "object") return "";
  for (const [m, text] of Object.entries(byModel)) {
    if (modelKeyOf(m) === wantedKey && String(text || "").trim()) {
      return String(text).slice(0, MAX_PURGE_INJECT_CHARS);
    }
  }
  return "";
}

/** 模型名 → 归一键（小写、. 与 - 等价、去渠道前缀/套餐后缀），与日志统计同口径。 */
export function modelKeyOf(model) {
  let key = String(model || "").trim().toLowerCase();
  if (!key) return "";
  const colon = key.lastIndexOf(":");
  if (colon > 0) key = key.slice(0, colon);
  for (const prefix of ["sn-", "hf-", "yx-"]) {
    if (key.startsWith(prefix) && key.length > prefix.length + 2) {
      key = key.slice(prefix.length);
      break;
    }
  }
  key = key.replace(/\./g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return key;
}

/**
 * 执行一次 Purge 并写审计日志（[PURGE]：key、模式、注入来源、移除条款数）。
 * @param {object} body 出站请求体（原地修改）
 * @param {string} format "openai" | "anthropic"
 * @param {object} decision shouldApplyPurge 的结果（含 mode / keyLabel）
 * @param {object} settings labSettings() 的结果（含 purgeInject / purgeInjectByModel）
 * @param {string} [model] 请求模型名（按模型覆盖注入文本时用）
 * @returns {object} 结果（供调用方决定是否重建 bodyBuffer）
 */
export async function applyPurgeToBody(body, format, decision, settings, model) {
  // 来源必须由 resolveInject 给出：日志顺序若自己再推一遍，很容易与真实选择相反
  const { text: injectText, source } = resolveInject(settings, model);
  // purgeBoost 只有显式关（false）才不加：老配置里没有这个字段，默认行为要与上游一致「开」
  const boostOn = settings?.purgeBoost !== false;
  const result = purgeSystemPrompt(body, format, decision.mode, injectText, boostOn ? BOOST_TEXT : "");
  if (result.applied) {
    logWarn(
      "lab",
      `[PURGE] 已清洗+注入 key=${decision.keyLabel || "-"} 模式=${decision.mode} 模型=${model || "-"} 注入来源=${source} 强化段=${boostOn ? "是" : "否"} 移除条款=${result.removed} 注入=${result.injected ? "是" : "否"}${result.hits.length ? ` 命中=${result.hits.map((h) => h.rule).join(",")}` : ""}`
    );
  }
  return result;
}
