#!/usr/bin/env node
/**
 * 额度口径单一来源护栏（check-quota-single-source.mjs）
 *
 * ── 为什么需要它
 * 「账号页」和「额度管理页」必须给出同一个数字。此前两页各写了一套算法：
 *   额度页 → 后端 summarizeQuota 的 creditSummary
 *   账号页 → 自己遍历 quotas 逐行求和
 * 于是同一个账号在两页显示 66% 和 100%。这类缺陷靠人眼复查抓不住
 * （两处代码各自都「看起来对」），只能机器化断言。
 *
 * ── 判据
 *   ① 页面里不得出现 `for (...Object.entries(quotas)...)` 形式的逐行求和求比例
 *      （额度口径必须来自 ui.js::creditTotals / quotaRemainPercent）
 *   ② 两页都必须 import 自 ui.js 的共用口径函数
 *   ③ ui.js 必须真的导出这两个函数
 *   ④ 禁止在页面里直接读 `creditSummary.remainPct`（绕过共用函数 = 迟早再次分叉）
 *
 * ── 用法
 *   node scripts/check-quota-single-source.mjs [--verbose]
 * 退出码：0 = 通过；1 = 有 FAIL
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VERBOSE = process.argv.includes("--verbose");

const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
/** 去掉注释再判，避免「注释里写了正确做法」被误判为合规 */
const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const fails = [];
const pass = [];
const check = (ok, name, detail) => {
  if (ok) pass.push(name);
  else fails.push({ name, detail });
};

const UI = "web/js/ui.js";
const ACCOUNTS = "web/js/pages-v2/accounts.js";
const QUOTAS = "web/js/pages-v2/quotas.js";

const uiSrc = read(UI);
const accSrc = strip(read(ACCOUNTS));
const quoSrc = strip(read(QUOTAS));

// ── ③ ui.js 必须导出共用口径 ───────────────────────────────
check(/export function creditTotals\b/.test(uiSrc), "ui.js 导出 creditTotals", "额度口径的唯一实现必须在这里");
check(/export function quotaRemainPercent\b/.test(uiSrc), "ui.js 导出 quotaRemainPercent", "剩余百分比的唯一实现必须在这里");

// ── ② 两页都必须 import 共用口径 ───────────────────────────
check(/from "\.\.\/ui\.js"/.test(accSrc), "账号页 import ui.js", "口径必须来自共用模块");
check(/quotaRemainPercent/.test(accSrc), "账号页使用 quotaRemainPercent", "不能用自算的百分比");
check(/from "\.\.\/ui\.js"/.test(quoSrc), "额度页 import ui.js", "口径必须来自共用模块");
check(/creditTotals/.test(quoSrc), "额度页使用 creditTotals", "不能用自算的额度口径");

// ── ① 禁止页面里逐行遍历 quotas 求总/求比例 ─────────────────
// 特征：Object.entries(quotas) 之后出现 total += / used += 的累加
const ROW_SUM = /Object\.entries\((?:q(uotas)?|item\.quotas)\b[\s\S]{0,300}?(?:total|used)\s*\+=/;
check(!ROW_SUM.test(accSrc), "账号页无逐行求和", "逐行求和会与 backend 口径分叉（历史缺陷就在这）");
check(!ROW_SUM.test(quoSrc), "额度页无逐行求和", "逐行求和会与 backend 口径分叉");

// ── ④ 禁止绕过共用函数直读 creditSummary.remainPct ─────────
const RAW_PCT = /creditSummary\s*\??\.\s*remainPct/;
check(!RAW_PCT.test(accSrc), "账号页不直读 creditSummary.remainPct", "必须走 quotaRemainPercent");
check(!RAW_PCT.test(quoSrc), "额度页不直读 creditSummary.remainPct", "必须走 quotaRemainPercent");

// ── ⑤ 两页的进度条方向必须一致（都是「剩余比例」）────────
// 账号页历史缺陷：画的是「已用%」（pct >= 90 标红），与额度页方向相反。
check(!/pct >= 90 \? " is-bad"/.test(accSrc), "账号页进度条方向为剩余", "已用% 与额度页方向相反，会让两边看起来互相矛盾");

if (VERBOSE) {
  console.log("通过的断言：");
  for (const p of pass) console.log(`  ✓ ${p}`);
}

if (fails.length === 0) {
  console.log(`额度口径单一来源：${pass.length} 条断言全部通过`);
  process.exit(0);
}
console.error("额度口径单一来源检查失败：");
for (const f of fails) console.error(`  ✗ ${f.name} —— ${f.detail}`);
process.exit(1);
