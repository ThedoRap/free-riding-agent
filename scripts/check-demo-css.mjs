#!/usr/bin/env node
/**
 * demo 页样式归属检查
 *
 * ── 为什么需要这个脚本（坑 ㉝ 已复现 4 次）
 * 「组件级样式只写在 demo 页的 <style> 里，没搬进 app.css」：
 *   第 1 次  overview 缺外壳 + kv + err-list（50 处 tiny）
 *   第 2 次  settings 缺 settings-two / field-row__control / form-actions
 *   第 3 次  accounts 缺 31 个表格/展开行/分页样式
 *   第 4 次  C1 的 .acc-detail 系列
 * 每次症状都是「demo 能看，真实页面缺件」。
 *
 * ── 判据（关键：不是「不许有组件类」，是「组件类必须在 app.css 里有定义」）
 *
 *   ✗ 违规 = demo 页定义了某个组件类，但 app.css 里**没有**同名的规则
 *            → 真实页面加载不到这个样式 → 缺件
 *   ✓ 合规 = demo 页的组件类在 app.css 里都有定义
 *            → 即使有重复，真实页面也拿得到样式（重复可以以后清，但不会缺件）
 *
 * 这个判据比「只允许 .pv- 前缀」更准：它抓的是「真实后果」，不是「命名风格」。
 * 早先我写的版本要求「demo 页只许 .pv- 类」，结果把 `.pv-density-shell`（合规）
 * 也判成违规，还试图自动删除 —— 那次脚本自己把 preview.html 的布局删了。
 * 判据要对齐「真实后果」，不能对齐「命名偏好」。
 *
 * ── 用法
 *   node scripts/check-demo-css.mjs
 *   node scripts/check-demo-css.mjs --verbose
 *
 * ── 退出码
 *   0 = 无「app.css 缺失」的类
 *   1 = 有缺失（列出「哪个文件 / 哪个类」）
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WEB = join(ROOT, "web");
const APP_CSS = join(WEB, "assets", "app.css");
const argv = process.argv.slice(2);
const VERBOSE = argv.includes("--verbose") || argv.includes("-v");

function findHtml(dir) {
  const out = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...findHtml(p));
    else if (/\.html$/i.test(e)) out.push(p);
  }
  return out;
}

function styleBlocks(src) {
  const blocks = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let m;
  while ((m = re.exec(src)) !== null) blocks.push(m[1]);
  return blocks;
}

/**
 * 从 CSS 文本里提取「选择器中的类名」。
 *
 * ★ 必须只取 `{` 之前的部分 —— 声明体里的 `scale(0.6867)` 含 `.6867`，
 *   若把整段当选择器解析会把它当类名（我第一版就这么错的）。
 * 做法：去掉注释 → 按 `{` 切出选择器 → 只在这些片段里匹配 `.cls`。
 */
function classSelectors(cssText) {
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, "");
  const out = new Set();
  for (const m of stripped.matchAll(/([^{}]+)\{/g)) {
    const selText = m[1].trim();
    if (!selText || selText.startsWith("@")) continue;   // at-rule 前缀跳过
    for (const sel of selText.split(",")) {
      for (const cls of sel.matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)/g)) out.add(cls[1]);
    }
  }
  return [...out];
}

/** app.css 里定义了哪些类（同样只取选择器部分） */
function appCssClasses() {
  const css = readFileSync(APP_CSS, "utf8");
  return new Set(classSelectors(css));
}

function run() {
  const appClasses = appCssClasses();
  const files = findHtml(WEB).filter((p) => /demo|preview/i.test(p));
  const violations = [];
  let checkedClasses = 0;
  let duplicated = 0;
  let allowedDemoLayout = 0;

  for (const f of files) {
    const src = readFileSync(f, "utf8");
    const rel = relative(ROOT, f).replace(/\\/g, "/");
    for (const block of styleBlocks(src)) {
      for (const c of classSelectors(block)) {
        checkedClasses++;
        // .pv-* / .demo-* 是 demo 页自己的排版（预览容器、段落标题、色板），
        // 不会在真实页面用到 —— 留在 demo 页是设计如此，不算缺件。
        if (c.startsWith("pv-") || c.startsWith("demo-")) { allowedDemoLayout++; continue; }
        if (appClasses.has(c)) { duplicated++; continue; }
        violations.push({ file: rel, cls: c });
      }
    }
  }

  console.log("demo 页样式归属检查（判定：demo 页里的类必须在 app.css 有定义）");
  console.log("─".repeat(74));
  console.log(`扫描 ${files.length} 个文件 / ${checkedClasses} 个类选择器`);
  console.log(`  demo 页自己的排版（.pv-* / .demo-*，豁免）：${allowedDemoLayout}`);
  console.log(`  app.css 已有定义（重复但无害）：${duplicated}`);
  console.log(`  app.css 缺失（真实页面会缺件）：${violations.length}`);

  if (!violations.length) {
    console.log("\n✓ 无缺件：demo 页用到的组件类在 app.css 里都有定义");
    process.exit(0);
  }

  console.log("\n★ 以下类在 demo 页定义了，但 app.css 里没有 —— 真实页面会缺件：");
  const groups = {};
  for (const v of violations) (groups[v.file] = groups[v.file] || []).push(v.cls);
  for (const [file, clss] of Object.entries(groups)) {
    console.log(`\n  ${file}`);
    for (const c of [...new Set(clss)].sort()) console.log(`    .${c}`);
  }

  if (VERBOSE) {
    console.log("\n修法：把这些规则搬进 web/assets/app.css（组件层），");
    console.log("      demo 页只保留「页面自己的排版」。");
  } else {
    console.log("\n（加 --verbose 看修法说明）");
  }

  process.exit(1);
}

run();
