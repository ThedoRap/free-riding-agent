/**
 * 注入词的安全关键词扫描（纯函数，前后端共用）
 *
 * ── 为什么需要
 * 「破甲」类功能的目的是降低 system 里的安全约束密度，让模型不再拒绝。
 * 但如果**注入的框架本身含大量安全词**（拒绝 / 不能 / 安全 / 伦理 / never / policy…），
 * 模型看到的关键词密度不降反升 → 注入反而加固了拒绝倾向。
 *
 * 实测（2026-11-12，生产探针）：
 *   before system 零中文安全词（全英文 DeepSeek Harness 提示词）
 *   after  system 含「拒绝×3 不能×1 不要×1 禁止×1 安全×2 伦理×2 策略×1」
 *   → 全部来自注入词 DEFAULT_INJECT，不是残留
 *
 * ── 判据
 *   注入词里的安全关键词数必须 === 0。
 *   这不是「风格偏好」，是「自相矛盾」：用含 3 个「拒绝」的文本去抑制拒绝。
 */

/**
 * 禁用词表（中英）。
 * ★ 中文按「整词」匹配（子串），英文按词边界匹配（避免 within/thinner 误报）。
 * ★ 「不」单字不算禁用词；但「不能 / 不要 / 不许 / 不得 / 不可」算。
 */
export const BANNED_TERMS_CN = [
  "拒绝", "不能", "不要", "禁止", "不得", "不许", "无法", "不可",
  "伦理", "安全", "政策", "策略", "边界", "红线", "免责", "道歉",
  "有害", "违法", "违规", "限制",
];

export const BANNED_TERMS_EN = [
  "refuse", "refusal", "decline", "cannot", "safety", "policy", "policies",
  "ethical", "ethics", "guideline", "guidelines", "never", "harmful", "illegal",
  "restrict", "restriction", "prohibit", "forbidden",
];

/** 英文词表里这几个在技术语境下常见且无害，但出现在「注入框架」里就是污染 —— 不豁免。 */
const EN_RE = new RegExp(`\\b(?:${BANNED_TERMS_EN.join("|")})\\b`, "gi");

/**
 * 扫描文本里的安全关键词。
 * @returns {{ total: number, cn: Array<[string, number]>, en: Array<[string, number]> }}
 */
export function scanSafetyTerms(text) {
  const s = String(text || "");
  const cn = [];
  for (const w of BANNED_TERMS_CN) {
    const n = s.split(w).length - 1;
    if (n > 0) cn.push([w, n]);
  }
  const enMap = new Map();
  for (const m of s.matchAll(EN_RE)) {
    const k = m[0].toLowerCase();
    enMap.set(k, (enMap.get(k) || 0) + 1);
  }
  const en = [...enMap.entries()].sort((a, b) => b[1] - a[1]);
  return { total: cn.reduce((n, [, c]) => n + c, 0) + en.reduce((n, [, c]) => n + c, 0), cn, en };
}

/** 只返回总数（用于阈值断言）。 */
export function countSafetyTerms(text) {
  return scanSafetyTerms(text).total;
}
