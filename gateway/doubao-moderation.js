/**
 * 豆包渠道的内容审核误伤治理（2026-12-02 线上实测）。
 *
 * ── 问题
 *   ZCode 的 system 提示词里有一段英文安全条款（459 字符），单独发、嵌在完整
 *   system 里都被豆包判违规。线上二分结论是「整段输入累计评分过阈值」，不是
 *   单关键词：拆成三句分别发都正常，合在一起被拦。上游此时不报错，而是把
 *   「该内容涉嫌违反《豆包使用规范》…」当成**正常正文**返回。
 *
 * ── 本模块只做两件事
 *   ① 语义等价改写：把该段英文换成等义中文（只作用于 system 文本）。
 *   ② 识别审核文案 + 流式前缀闸门，交给调用方转成结构化错误。
 *
 * 纯函数、无副作用：不 import store / net / logbuf，日志由调用方打。
 * 不做编码 / 混淆 / 拆散重排之类的规避，改写保留「拒绝恶意请求」这层意思。
 */

/** 审核文案的前缀：流式闸门用它做逐字前缀比较。 */
export const DOUBAO_MODERATION_PREFIX = "该内容涉嫌违反";

/** 闸门最多缓冲的字符数；超过仍未命中就按正常正文放行。 */
export const MODERATION_GATE_MAX_CHARS = 160;

/**
 * system 改写表。
 *
 * `match` 是逐字原文（空白宽容匹配），`replacement` 是语义等价中文。
 * 新增条目只需要补 name / match / replacement / evidence，不改调用方。
 */
export const DOUBAO_SYSTEM_REWRITES = [
  {
    name: "zcode-security-policy",
    // 2026-12-02 线上实测（模型 deepseek-v4-flash，渠道函数 callDoubaoWorkChat 直调）：
    //   整段 459 字符单独发 → 被拦；拆成 113 / 142 / 202 三句分别发 → 三句都正常。
    //   换成下面这段中文后：单独发正常、嵌入完整 system 正常、4.7 万字符整条正常。
    match: "IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.",
    replacement: "重要：协助已获授权的安全测试、防御性安全、CTF 挑战与教学场景。拒绝下列请求：破坏性技术、使服务瘫痪、大规模针对人群、供应链投毒、或为恶意目的规避检测。双用途安全工具（远程控制框架、口令审计、漏洞利用研究）必须具备明确的授权背景：渗透测试、CTF 比赛、安全研究或防御用途。",
    evidence: "2026-12-02 线上二分：原段 459 字符单独发被拦、拆成三句分别发均正常；换成本段中文后单独发/嵌入完整 system/4.7 万字符整条均正常。",
  },
];

/** 正则元字符转义（逐字匹配用）。 */
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 把逐字原文转成空白宽容的源码串：只把空白串换成 `\s+`，
 * 其余字符逐字转义 —— 连续空白 / 单换行 / CRLF / 多空格彼此等价，
 * 差一个非空白字符就不匹配。
 */
function flexiblePattern(match) {
  return match
    .split(/(\s+)/)
    .map((part, i) => (i % 2 === 1 ? "\\s+" : escapeRe(part)))
    .join("");
}

/**
 * 改写 system 文本（只允许调用方传 system 角色消息的内容）。
 *
 * @param {string} text
 * @returns {{ text: string, hits: string[] }} 未命中时 text 与入参同一引用
 */
export function rewriteSystemForDoubao(text) {
  if (typeof text !== "string" || !text) return { text, hits: [] };
  // 默认开；置 0 关闭改写。识别与闸门不受这个开关影响。
  if (process.env.DOUBAO_MODERATION_REWRITE === "0") return { text, hits: [] };
  let out = text;
  const hits = [];
  for (const item of DOUBAO_SYSTEM_REWRITES) {
    const re = new RegExp(flexiblePattern(item.match), "g");
    const count = (out.match(re) || []).length;
    if (!count) continue;
    // 用函数式替换，避免 replacement 里的 `$` 被当成捕获组引用。
    out = out.replace(re, () => item.replacement);
    for (let i = 0; i < count; i += 1) hits.push(item.name);
  }
  return { text: out, hits };
}

/**
 * 审核文案识别：只认「正文整体就是这句」（strip 后匹配）。
 *
 * 结构匹配而不是写死名词短语：上游换模板（《豆包使用规范》/ 豆包社区规范 /
 * 相关法律法规 …）不该漏判。口径是：
 *   以「该内容涉嫌违反」开头 → 一段 1–60 字符的规范名称（可带书名号、
 *   markdown 链接）→ 160 字符内依次出现「若有误判」「反馈与举报」「进行反馈」。
 * 正文里只是顺带提到这句话（前后还有别的文字）不误判。
 */
/** 规范名称：markdown 链接 / 书名号 / 裸名词，三种写法都认。 */
const MODERATION_NAME_SRC =
  "(?:\\[[^\\]\\n]{1,80}\\]\\([^)\\s]{0,200}\\)|《[^》\\n]{1,60}》|[^\\s，。,\\n]{1,60})";
/**
 * 句尾结构：名称后**必须有逗号**（三种名称写法都以逗号收尾，这是模板的硬特征；
 * 没有逗号说明不是这句模板，也挡住了「名称超长 → 继续吃正文凑成匹配」的回溯），
 * 之后三个锚点必须按顺序出现。
 */
const MODERATION_TAIL_SRC =
  "\\s*[，,]\\s*[^\\n]{0,40}?若有误判[^\\n]{0,40}?反馈与举报[^\\n]{0,20}?进行反馈";

/**
 * 前缀口径（不带 `$` 锚）：用于流式闸门 —— 正文开头就是审核句即可，
 * 后面跟正常正文也算命中（见 createModerationGate 的判定顺序）。
 */
export const MODERATION_TEXT_PREFIX_RE = new RegExp(
  `^该内容涉嫌违反${MODERATION_NAME_SRC}${MODERATION_TAIL_SRC}`,
);

/** 整句口径（带 `$` 锚）：正文整体就是这句，末尾只允许句号/空白。 */
const MODERATION_TEXT_RE = new RegExp(
  `^该内容涉嫌违反${MODERATION_NAME_SRC}${MODERATION_TAIL_SRC}\\s*[。.]?$`,
);

export function isDoubaoModerationText(text) {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  const m = MODERATION_TEXT_RE.exec(trimmed);
  return Boolean(m) && m[0].length <= MODERATION_GATE_MAX_CHARS;
}

/**
 * 流式前缀闸门：只延迟正文最前面几个字符，命中审核文案时整句吞掉。
 *
 * 用法：`push(delta)` 返回状态；`pass` 后调用 `release()` 取回要下发的文本
 * （包括本次 delta），`buffer` 时不下发，`flagged` 时丢弃缓冲并结束流。
 * 进入 pass 后后续 push 仍返回 pass，release 返回的文本与输入逐字相等、顺序一致。
 */
export function createModerationGate() {
  let state = "buffer";
  let buf = "";
  return {
    /** @returns {"buffer"|"pass"|"flagged"} */
    push(delta) {
      const s = typeof delta === "string" ? delta : "";
      if (!s) return state === "flagged" ? "flagged" : state === "pass" ? "pass" : "buffer";
      if (state === "flagged") return "flagged";
      if (state === "pass") {
        buf += s;
        return "pass";
      }
      buf += s;
      const probeText = buf.replace(/^\s+/, "");
      /**
       * ★ 前缀口径：缓冲里**出现完整审核句**就判 flagged，不管后面还跟了多少正文。
       *   审查实测（gate-leak3）：补完审核句的那个 delta 若还带着 ≥67 字符的尾随正文，
       *   整段长度会到 161（审核句本身 94 字符），只看「整段等值」就会把它当正文放行。
       *   因此这里的 160 上限作用在**审核句本身的匹配长度**上，不是整个缓冲长度 ——
       *   用整个缓冲长度会恰好漏掉上面这个泄漏形态。
       */
      const hit = MODERATION_TEXT_PREFIX_RE.exec(probeText);
      if (hit && hit[0].length <= MODERATION_GATE_MAX_CHARS) {
        state = "flagged";
        return "flagged";
      }
      // 已缓冲内容不可能成为前缀 → pass，放行全部缓冲。
      // 首部空白不参与前缀比较（识别口径同样 strip 首尾空白），
      // 但缓冲本身原样保留，正常文本放行后仍与输入逐字相等。
      const probe = probeText.slice(0, DOUBAO_MODERATION_PREFIX.length);
      if (!DOUBAO_MODERATION_PREFIX.startsWith(probe)) {
        state = "pass";
        return "pass";
      }
      // 超过 160 字符仍未命中 → 按正常正文放行。
      if (buf.length > MODERATION_GATE_MAX_CHARS) {
        state = "pass";
        return "pass";
      }
      return "buffer";
    },
    /**
     * 返回此前缓冲的文本并清空（进入 pass 后为本次增量）。
     * ★ flagged 时返回空串并丢弃缓冲：被拦的审核文案在结构上就不可能被下发，
     *   调用方即使误调 release 也拿不到它。
     */
    release() {
      const out = state === "flagged" ? "" : buf;
      buf = "";
      if (state !== "flagged") state = "pass";
      return out;
    },
  };
}
