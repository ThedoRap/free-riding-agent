/**
 * DOM 兼容层（C2b-2 commit 2）
 *
 * ── 这是什么
 * 7 个登录组件的流程函数读「旧锚点」：
 *   document.querySelector('[data-mc-email]')
 *   document.querySelector('[data-mc-provider="monkeycode"]')
 * 而新弹层的卡用「新锚点」：
 *   [data-auth-anchor="mc-email"][data-auth-provider="monkeycode"]
 *
 * 这层把旧选择器翻译成新选择器，组件源码一行不改（138 条基线不变）。
 *
 * ── ★ 最终方案：auth-builders 直接带上字面旧 data-* 属性
 *   第一版设计是「新锚点 + 翻译规则」，跑映射验证时暴露出两个硬问题：
 *     ① [data-KEY="VALUE"] 的 VALUE 不一定是 provider
 *        （[data-orca-qr-start="wechat"] 的 VALUE 是 kind），
 *        把 VALUE 当 provider 写进 [data-auth-provider] 会错配。
 *     ② 组件读 dom.data(el, "mcTab") —— 那是**任意 dataset 键**，
 *        新锚点方案给不了这种键。
 *   改法：auth-builders 的卡直接输出字面旧属性
 *     （data-mc-email / data-mc-provider="monkeycode" / data-mc-tab="sms" …）
 *   于是：
 *     · 旧选择器**原样命中**，不需要翻译
 *     · dom.data(el, "mcTab") 直接能读
 *     · [data-KEY="VALUE"] 精确匹配，不会跨卡误查
 *   本文件只剩 CLASS_MAP 一件事（组件写 login-status is-success，
 *   新设计语言的类名是 status-line status-line--success）。
 *
 * ── 保留 translateSelector 的原因
 *   不作为主路径，但保留 + 单测，因为：
 *     · 如果将来某个组件改用「新锚点 + 翻译」路线，这是现成的工具
 *     · 它的规则本身已修正（VALUE 拼进锚点，不再假设语义）
 *
 * ── 翻译规则（4 条，覆盖全部 [data-*] 形态）
 *   ① [data-KEY]                    → [data-auth-anchor="KEY"]
 *   ② [data-KEY="VALUE"]            → [data-auth-anchor="KEY-VALUE"]
 *   ③ [data-A="V1"] [data-B="V2"]   → 两个 ② 串联（作用域查询）
 *   ④ #id / .class / 其它            → 原样
 *
 * ── class 翻译
 *   组件写 dom.setClassName(el, "login-status is-success")
 *   → 翻译成 "status-line status-line--success"（新设计语言的 class）
 */

import { legacyDom } from "../components/dom-adapter.js";

/** class 映射：旧设计语言的类名 → 新设计语言的类名 */
export const CLASS_MAP = Object.freeze({
  "login-status": "status-line status-line--pending",
  "login-status is-success": "status-line status-line--success",
  "login-status is-failed": "status-line status-line--danger",
  "login-status is-warn": "status-line status-line--warning",
  "login-status is-pending": "status-line status-line--pending",
});

/**
 * 把旧选择器翻译成新选择器。
 *
 * 支持：
 *   [data-k]                  → [data-auth-anchor="k"]
 *   [data-k="v"]              → [data-auth-anchor="k"][data-auth-provider="v"]
 *   [data-a="x"] [data-b="y"] → [data-auth-anchor="a"][data-auth-provider="x"] [data-auth-anchor="b"][data-auth-provider="y"]
 *   #id / .class / 其它        → 原样
 *
 * ★ 不做「猜测」：翻译不出来就原样返回（会在真实 DOM 里查不到 → 暴露问题，
 *   而不是静默改成一个「看起来能用」的选择器）。
 */
export function translateSelector(sel) {
  if (!sel || typeof sel !== "string") return sel;
  const trimmed = sel.trim();
  if (!trimmed) return trimmed;

  // 已含 data-auth-anchor 的已是新形态 → 原样
  if (trimmed.includes("data-auth-anchor")) return trimmed;

  // 纯 #id / .class / 复合 → 原样
  if (!trimmed.includes("[data-")) return trimmed;

  // 按空白切成「选择器段」（[data-a="x"] [data-b="y"] → 两段）
  const parts = trimmed.split(/\s+/).filter(Boolean);
  const out = parts.map((part) => {
    // [data-KEY="VALUE"] → [data-auth-anchor="KEY-VALUE"]
    // ★ VALUE 的语义不一定是 provider：
    //   [data-paste-provider="accio"] 的 V 是 provider，
    //   [data-orca-qr-start="wechat"] 的 V 是 kind。
    //   把 V 拼进锚点字符串里，就不需要区分语义 —— 一条规则通吃。
    const withVal = /^\[data-([a-z0-9-]+)=["']([^"']*)["']\]$/i.exec(part);
    if (withVal) {
      return `[data-auth-anchor="${withVal[1]}-${withVal[2]}"]`;
    }
    // [data-KEY]
    const bare = /^\[data-([a-z0-9-]+)\]$/i.exec(part);
    if (bare) {
      return `[data-auth-anchor="${bare[1]}"]`;
    }
    // 其它形态（含复合属性、:not 等）→ 原样保留（不猜）
    return part;
  });
  return out.join(" ");
}

/**
 * 兼容适配器：组件源码不传 ctx 时用它（旧页面仍走 legacyDom），
 * 新弹层传 `adapterDom()`。
 *
 * @param {{root?: Document|Element, legacy?: boolean}} [opts]
 */
export function adapterDom(opts = {}) {
  const root = opts.root || document;
  const base = legacyDom(root);
  // ★ 默认不翻译选择器。
  //   实测教训：如果无脑翻译，已经正确的字面选择器会被改成
  //   [data-auth-anchor="mc-provider-monkeycode"]，而卡上只有
  //   data-mc-provider="monkeycode" → card = null → 流程函数第一句就 return，
  //   表现为「点了没反应、也没有提示」（最坏的一类故障）。
  const doTranslate = opts.translate === true;

  return {
    ...base,
    get: (sel, scope) => base.get(doTranslate ? translateSelector(sel) : sel, scope),
    getAll: (sel, scope) => base.getAll(doTranslate ? translateSelector(sel) : sel, scope),
    setClassName: (el, cls) => base.setClassName(el, CLASS_MAP[cls] ?? cls),
  };
}
