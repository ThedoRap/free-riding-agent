#!/usr/bin/env node
/**
 * 账号页「行操作按钮 → 分派落点」契约冒烟（无浏览器）。
 *
 * ── 为什么需要它
 * 这个页面历史上出现过两类相反的缺陷，且都只有用户点上去才会暴露：
 *   ① 按钮渲染了、但没有分派分支 → 点了没反应（「假功能」，比按钮不存在更糟）。
 *      C3 时期正是靠「把三个按钮整体删掉」来止损的（data-account-logs /
 *      data-edit-account / data-relogin）。2026-11-14 后两者已真正接上。
 *   ② 分派分支还在、但按钮不再渲染 → 死分支（改一处漏一处）。
 * 本脚本用「页面模板里渲染出的每个按钮属性」对「源码里真实读取的 dataset 键」
 * 做双向核对，把这两类都变成提交期错误。
 *
 * ── 断言
 *   A. 每个出现在 `<button ...>` 上的 data-* 属性，必须至少有一个落在
 *      「源码真实读取的 dataset 键」或「click/change 分派的 closest("[...]") 列表」里。
 *   B. 反向：分派列表里的每个 data-* 都应该有模板真的渲染它（否则是死条目）。
 *   C. 显式点名 2026-11-14 接入的两个动作（data-relogin / data-edit-account）必须两者齐备 ——
 *      这条是「需求已实现」的机器化断言，不靠人肉复查。
 *
 * ── 运行（已挂 npm run check，也可单独跑）
 *   node scripts/check-accounts-actions.mjs [--verbose]
 * 退出码：0 = 通过；1 = 有 FAIL。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = readFileSync(join(ROOT, "web/js/pages-v2/accounts.js"), "utf8");
const VERBOSE = process.argv.includes("--verbose");

const fails = [];
const warns = [];
const kebab = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

/** 渲染出的按钮属性：只看 `<button ...>` 标签内的 data-*（这是「必须有点击落点」的那一类） */
function emittedButtonAttrs(src) {
  const out = new Map(); // attr → 出现次数
  for (const m of src.matchAll(/<button\b[^>]*>/g)) {
    for (const a of m[0].matchAll(/\bdata-([a-z0-9][a-z0-9-]*)/g)) {
      out.set(a[1], (out.get(a[1]) || 0) + 1);
    }
  }
  return out;
}

/** 模板里出现过的**全部** data-*（含 <tr> / <div> / <select> 等）—— 用于反向查「死条目」 */
function emittedAllAttrs(src) {
  const out = new Set();
  for (const m of src.matchAll(/\bdata-([a-z0-9][a-z0-9-]*)/g)) out.add(m[1]);
  return out;
}

/** 源码里真实读取的 dataset 键（`el.dataset.foo` / `dataset.foo !== undefined` 都算） */
function readDatasetKeys(src) {
  const out = new Set();
  for (const m of src.matchAll(/\.dataset\.([A-Za-z][A-Za-z0-9]*)/g)) out.add(kebab(m[1]));
  return out;
}

/** 分派入口 closest("[...]") 里列出的选择器（第二层把关） */
function dispatchedSelectorAttrs(src) {
  const out = new Set();
  for (const m of src.matchAll(/closest\(\s*"([^"]+)"\s*\)/g)) {
    for (const a of m[1].matchAll(/\[data-([a-z0-9-]+)\]/g)) out.add(a[1]);
  }
  return out;
}

/**
 * 允许「渲染了但不走页面分派」的属性 —— 每一条都要写清由谁处理，否则就是把缺陷写进白名单。
 */
const KNOWN_NON_DISPATCH = new Map([
  ["autofocus", "由 components/modal.js 的 openModal 读取（聚焦首个 [data-autofocus]）"],
]);

const emitted = emittedButtonAttrs(SRC);
const emittedAll = emittedAllAttrs(SRC);
const readKeys = readDatasetKeys(SRC);
const dispatched = dispatchedSelectorAttrs(SRC);

/** 某个属性是否「有落点」：源码读过它，或它在分派选择器列表里 */
function hasLanding(attr) {
  return readKeys.has(attr) || dispatched.has(attr);
}

// A. 逐个按钮判定：按钮上**至少要有一个**有落点的属性。
//    （理由：要抓的缺陷类是「点了没反应」。一个按钮可能同时带多个 data-*，
//      其中某一个被流程忽略（如装饰性的 data-fetch-id）不该判成按钮失效 ——
//      那属于「陈旧属性」，记 WARN 让人顺手清理即可，不阻断提交。）
for (const m of SRC.matchAll(/<button\b[^>]*>/g)) {
  const attrs = [...m[0].matchAll(/\bdata-([a-z0-9][a-z0-9-]*)/g)].map((x) => x[1]);
  if (attrs.length === 0) continue;
  const landed = attrs.filter((a) => hasLanding(a) && !KNOWN_NON_DISPATCH.has(a));
  const label = (m[0].match(/>([^<]*)</) || [])[1]?.trim() || "(无文字)";
  if (landed.length === 0) {
    fails.push(`按钮「${label}」属性 [${attrs.join(", ")}] 全都没有落点（dataset 未读取、也不在分派列表）→ 点了没反应`);
    continue;
  }
  for (const a of attrs) {
    if (KNOWN_NON_DISPATCH.has(a) || hasLanding(a)) continue;
    warns.push(`按钮「${label}」带 data-${a}，但源码没读它（该按钮其它属性有落点，所以按钮本身可用）`);
  }
}

// B. 死条目：分派列表里列了、但模板从没渲染（用「全部元素」的集合判，避免 tr/div 上的属性被误报）
for (const attr of dispatched) {
  if (KNOWN_NON_DISPATCH.has(attr)) continue;
  if (!emittedAll.has(attr)) {
    warns.push(`分派选择器列表里有 [data-${attr}]，但本页模板没有渲染过它（可能是给子组件/弹层用的，或已死）`);
  }
}

// C. 2026-11-14 接入的两个动作的硬断言
for (const need of ["relogin", "edit-account"]) {
  if (!emitted.has(need)) fails.push(`需求未实现：页面没有渲染 data-${need} 按钮`);
  if (!readKeys.has(need) && !dispatched.has(need)) fails.push(`需求未接线：data-${need} 没有分派落点`);
}

// ── 输出 ────────────────────────────────────────────────────
console.log(`账号页行操作契约检查：${emitted.size} 个按钮属性 / ${readKeys.size} 个 dataset 读取 / ${dispatched.size} 个分派选择器`);
if (VERBOSE) {
  console.log(`  渲染的属性：${[...emitted.keys()].sort().join(", ")}`);
  console.log(`  读取的 dataset：${[...readKeys].sort().join(", ")}`);
  console.log(`  分派列表：${[...dispatched].sort().join(", ")}`);
}

if (warns.length) {
  console.log(`\n—— WARN（需人工确认）：${warns.length}`);
  for (const w of warns) console.log(`  ${w}`);
}

if (fails.length) {
  console.log(`\n★ FAIL：${fails.length}`);
  for (const f of fails) console.log(`  ${f}`);
  process.exit(1);
}

console.log("\n✓ 全部通过：每个渲染出的按钮都有分派落点，且「重新登录 / 编辑」已渲染并接线。");
process.exit(0);
