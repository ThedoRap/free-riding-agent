#!/usr/bin/env node
/**
 * 找出「类名在 JS 里被使用、styles.css 有定义、但 app.css 没有定义」的规则。
 *
 * ── 为什么需要这个脚本（2026-11-14）
 * 前端有两套互斥的样式表（web/js/router.js 的 syncRouteCss）：
 *   旧设计语言页 → /assets/styles.css
 *   已迁移页     → /assets/app.css
 * 两套表各自完整。问题是：某个组件类**只在 styles.css 定义**、而使用它的页面
 * 已经是「已迁移页」（加载 app.css）时，这条规则就静默失效 —— 页面不报错、
 * 不白屏，只是「少了一部分样式」，肉眼极难发现。
 *
 * 已经因此踩过两次（都是线上反馈后才找到）：
 *   ① `.term-*`（系统日志页）—— 时间列与来源贴在一起：`.term-line` 没有 flex/gap，
 *      三个 span 之间没有空白字符，于是 `06:27:41gateway[RTK] …` 首尾相接。
 *   ② `#nav-close`（侧栏）—— 抽屉关闭按钮的「桌面端隐藏」失效，品牌 logo 旁边
 *      多出一个来历不明的 ×。
 * 两次都不是「写错样式」，而是「写对了样式但写在不会被加载的那份表里」。
 *
 * ── 用法
 *   node scripts/find-missing-app-css.mjs           # 只列「styles.css 有、app.css 没有」
 *   node scripts/find-missing-app-css.mjs --all     # 附带「两份表都没有」的类（多半是动态拼接）
 *   node scripts/find-missing-app-css.mjs --json     # 机器可读
 *
 * ── 判定口径与已知误报
 *   · 扫描范围：web/js/**\/*.js（**不只** pages-v2 —— 弹层/组件在 ui/ 与 components/ 下，
 *     它们渲染进的是 app.css 页面，漏扫会漏报）。
 *   · 提取方式：正则近似（class="…"、classList.*("…")、querySelector(".x")、
 *     getElementById("x")、querySelector("#x")、closest(".x")）。
 *   · 误报来源：模板字符串里的动态片段（如 `lv-${level}` → 取出 "lv-"）、
 *     纯动态拼接的类名。脚本会过滤以 `-` 结尾与含 `${` 的 token；
 *     剩下的仍建议人工过一眼再补规则。
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// ★ Windows + 非 ASCII 路径（如中文目录名）：URL.pathname 会把中文百分号编码，
//   必须 decodeURI 还原，否则 readFileSync 直接 ENOENT。
const ROOT = decodeURI(new URL("..", import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, "$1");
const WEB = join(ROOT, "web");
const APP_CSS = join(WEB, "assets", "app.css");
const OLD_CSS = join(WEB, "assets", "styles.css");
const JS_DIR = join(WEB, "js");

const ARGS = new Set(process.argv.slice(2));

/** 去掉 CSS 注释（不影响选择器提取，但能避免把注释里的示例类名当成定义）。 */
function stripCssComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, " ");
}

/** 从 CSS 文本里取所有类名 / id 名（近似：任何 `.name` / `#name` 形态）。 */
function collectCssNames(src) {
  const css = stripCssComments(src);
  const classes = new Set();
  const ids = new Set();
  for (const m of css.matchAll(/\.(-?[A-Za-z_][\w-]*)/g)) classes.add(m[1]);
  for (const m of css.matchAll(/#(-?[A-Za-z_][\w-]*)/g)) ids.add(m[1]);
  return { classes, ids };
}

/** 递归收集 JS 文件。 */
function listJsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...listJsFiles(p));
    else if (name.endsWith(".js")) out.push(p);
  }
  return out;
}

function addToken(map, token, file) {
  const t = String(token).trim();
  if (!t) return;
  // 过滤动态拼接产物与占位符（见文件头「已知误报」）
  if (t.endsWith("-") || t.includes("${") || t.includes("{")) return;
  if (!/^-?[A-Za-z_][\w-]*$/.test(t)) return;
  if (!map.has(t)) map.set(t, new Set());
  map.get(t).add(file);
}

/** 从单个 JS 文件里抽取「被使用」的类名与 id。 */
function collectUsed(src, relFile, usedClasses, usedIds) {
  // class="a b c" / :class 之类
  for (const m of src.matchAll(/class(?:Name)?\s*=\s*["'`]([^"'`]*)["'`]/g)) {
    for (const tok of m[1].split(/\s+/)) addToken(usedClasses, tok, relFile);
  }
  // classList.add/remove/toggle/contains("a", "b")
  for (const m of src.matchAll(/classList\s*\.\s*(?:add|remove|toggle|contains)\s*\(([^)]*)\)/g)) {
    for (const lit of m[1].matchAll(/["'`]([^"'`]+)["'`]/g)) addToken(usedClasses, lit[1], relFile);
  }
  // querySelector/querySelectorAll/closest(".x") / ("#x")
  for (const m of src.matchAll(/(?:querySelector(?:All)?|closest|matches)\s*\(\s*["'`]([^"'`]+)["'`]/g)) {
    for (const sel of m[1].matchAll(/\.(-?[A-Za-z_][\w-]*)/g)) addToken(usedClasses, sel[1], relFile);
    for (const sel of m[1].matchAll(/#(-?[A-Za-z_][\w-]*)/g)) addToken(usedIds, sel[1], relFile);
  }
  // getElementById("x")
  for (const m of src.matchAll(/getElementById\s*\(\s*["'`]([^"'`]+)["'`]/g)) {
    addToken(usedIds, m[1], relFile);
  }
}

// ── 执行 ────────────────────────────────────────────────────

const appCss = collectCssNames(readFileSync(APP_CSS, "utf8"));
const oldCss = collectCssNames(readFileSync(OLD_CSS, "utf8"));

const usedClasses = new Map();
const usedIds = new Map();
for (const file of listJsFiles(JS_DIR)) {
  collectUsed(readFileSync(file, "utf8"), relative(ROOT, file).replace(/\\/g, "/"), usedClasses, usedIds);
}

/**
 * 已知例外：**确认过「不需要补」**的类名，从报告与退出码里排除。
 *
 * 不排除它们的话，本脚本一挂进 `npm run check` 就永远是红的 —— 而红的检查等于没有检查。
 * 每一条都必须写清「为什么不补」，否则下次有人会当成漏项又去补一遍。
 */
const KNOWN_EXCEPTIONS = new Map([
  // frame.js 是独立预览页，不走 router.js 的两套 CSS 切换（不在 app.css 页面上渲染）
  ["frame-panel", "frame.js 独立预览页，不加载 app.css"],
  // styles.css 里只有 `.btn .icon` / `.search-box .icon` 这类**组合**选择器，
  // 没有裸 `.icon` 规则；icons.js 输出的 <svg class="icon"> 形状由 svg 自身属性决定
  ["icon", "styles.css 只有组合选择器（.btn .icon），无裸规则可搬"],
]);

/** 「用过 + styles.css 有 + app.css 没有」= 静默失效 */
function missing(used, oldSet, appSet) {
  const rows = [];
  for (const [name, files] of used) {
    if (appSet.has(name)) continue;
    if (!oldSet.has(name)) continue;
    if (KNOWN_EXCEPTIONS.has(name)) continue;   // 见上方「已知例外」
    rows.push({ name, files: [...files].sort() });
  }
  return rows.sort((a, b) => b.files.length - a.files.length || a.name.localeCompare(b.name));
}

/** 「用过但两份表都没有」= 可能是动态拼接，也可能是真的缺件 */
function absentEverywhere(used, oldSet, appSet) {
  const rows = [];
  for (const [name, files] of used) {
    if (appSet.has(name) || oldSet.has(name)) continue;
    rows.push({ name, files: [...files].sort() });
  }
  return rows.sort((a, b) => b.files.length - a.files.length || a.name.localeCompare(b.name));
}

const out = {
  missingInApp: {
    classes: missing(usedClasses, oldCss.classes, appCss.classes),
    ids: missing(usedIds, oldCss.ids, appCss.ids),
  },
  absentEverywhere: {
    classes: absentEverywhere(usedClasses, oldCss.classes, appCss.classes),
    ids: absentEverywhere(usedIds, oldCss.ids, appCss.ids),
  },
};

if (ARGS.has("--json")) {
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.missingInApp.classes.length + out.missingInApp.ids.length > 0 ? 1 : 0);
}

console.log("styles.css 有定义、JS 在用、但 app.css 缺失（= 已迁移页面上静默失效）");
console.log("");

const show = (title, rows) => {
  console.log(`── ${title}：${rows.length} 项`);
  if (rows.length === 0) {
    console.log("   （无）");
    console.log("");
    return;
  }
  for (const r of rows) {
    console.log(`   ${r.name}`);
    for (const f of r.files.slice(0, 6)) console.log(`       ${f}`);
    if (r.files.length > 6) console.log(`       …共 ${r.files.length} 个文件`);
  }
  console.log("");
};

show("类（需把规则从 styles.css 补进 app.css）", out.missingInApp.classes);
show("id（同上）", out.missingInApp.ids);

if (ARGS.has("--all")) {
  console.log("── 两份表都没有（多半是动态拼接，建议人工过一眼）");
  show("类", out.absentEverywhere.classes);
  show("id", out.absentEverywhere.ids);
}

const n = out.missingInApp.classes.length + out.missingInApp.ids.length;
console.log(`（已知例外 ${KNOWN_EXCEPTIONS.size} 项已排除：${[...KNOWN_EXCEPTIONS.keys()].join(", ")} —— 见脚本内 KNOWN_EXCEPTIONS 的说明）`);
console.log(n === 0
  ? "✓ 没有「styles.css 有、app.css 没有」的类/id"
  : `★ 共 ${n} 项需要补进 app.css（补法与 #nav-close / .term-* 相同）`);
process.exit(n > 0 ? 1 : 0);
