#!/usr/bin/env node
/**
 * demo 页样式归属检查（check-demo-css.mjs）
 *
 * ── 判据（抓「真实后果」，不按命名偏好）
 *   违规 = demo 页定义了某个组件类，但 app.css 里**没有**同名规则
 *          → 真实页面加载不到这个样式 → 缺件
 *   合规 = demo 页的组件类在 app.css 里都有定义（重复无害）
 *
 *   ★ 第一版按「命名偏好」判（demo 页的类必须以 .pv- 开头），
 *     结果把合规的 .pv-density-shell 也判成违规，我照它的提示去删 preview.html
 *     的样式，把 preview 自己的布局也删了 → 布局塌了 → 从备份恢复。
 *     判据要对齐「真实后果」，不能对齐「命名偏好」。
 *
 * ── 豁免：.pv-* / .demo-*
 *   ★ 豁免依据不是「.pv- 是 demo 命名空间」（那只是命名约定），
 *     而是**「真实页面里 0 处 .pv-」这个可验证事实**：
 *       grep pv- web/index.html web/js/pages-v2/*.js web/js/router.js web/js/main.js → 0 处
 *     只要这个前提成立，无条件豁免就是安全的。
 *     所以本脚本内置一条常驻检查（checkPvLeak）盯着这个前提：
 *     一旦真实页面出现 .pv-*，立刻报违规 —— 让「前提成立」变成持续验证的约束。
 *
 * ── ★ 内置自检（无条件执行，无开关）
 * 这个护栏自己也失效过：第一版判据按命名偏好 → 假警报 → 破坏性执行。
 * 所以启动时无条件先跑 fixtures 三档：
 *   good/  必须 0 报错（普通正确样本）
 *   edge/  必须 0 报错（容易误报的边界样本）
 *   bad/   每条必须报
 *   外加「fixtures 必须被 git 跟踪」
 * 三者全过 → 才查真实工作区。
 *
 * ── 用法
 *   node scripts/check-demo-css.mjs
 *   node scripts/check-demo-css.mjs --verbose
 *   node scripts/check-demo-css.mjs --self-test-only
 *
 * ── 退出码
 *   0 = 自检通过 且 工作区无缺件 且 无 .pv- 泄漏
 *   1 = 自检失败 / 有缺件 / 有泄漏
 */
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** git 二进制名。可用 CHECK_GIT_BIN 覆盖 —— 只为让「git 不可用」这条错误路径可被真实测试。 */
const GIT_BIN = process.env.CHECK_GIT_BIN || "git";
const WEB = join(ROOT, "web");
const APP_CSS = join(WEB, "assets", "app.css");
const FIXTURES = join(ROOT, "scripts", "guards", "fixtures", "democcss");
const GOOD_DIR = join(FIXTURES, "good");
const EDGE_DIR = join(FIXTURES, "edge");
const BAD_DIR = join(FIXTURES, "bad");
const EXPECTED = join(BAD_DIR, "expected.json");

const VERBOSE = process.argv.includes("--verbose") || process.argv.includes("-v");
const SELF_ONLY = process.argv.includes("--self-test-only");

// ════════════════════════════════════════════════════════════
// 解析
// ════════════════════════════════════════════════════════════

function findHtml(dir) {
  const out = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...findHtml(p));
    else if (/\.html$/i.test(e)) out.push(p);
  }
  return out;
}

/** 从 HTML 里提取所有 <style> 块内容 */
function styleBlocks(src) {
  const blocks = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let m;
  while ((m = re.exec(src)) !== null) blocks.push(m[1]);
  return blocks;
}

/**
 * 从 CSS 文本里提取「选择器中的类名」。
 * ★ 必须只取 `{` 之前的部分 —— 声明体里的 `scale(0.6867)` 含 `.6867`。
 */
function classSelectors(cssText) {
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, "");
  const out = new Set();
  for (const m of stripped.matchAll(/([^{}]+)\{/g)) {
    const selText = m[1].trim();
    if (!selText || selText.startsWith("@")) continue;
    for (const sel of selText.split(",")) {
      for (const cls of sel.matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)/g)) out.add(cls[1]);
    }
  }
  return [...out];
}

/** 是否 demo 页专用命名空间（豁免） */
const isDemoNamespace = (c) => c.startsWith("pv-") || c.startsWith("demo-");

/**
 * ★ 核心：给定 demo 页源码 + app.css 文本，返回缺件列表。
 * 纯函数 —— 自检直接喂 fixtures，不必改环境。
 */
function checkDemoSources(demoSources, appCssText) {
  const appClasses = new Set(classSelectors(appCssText));
  const violations = [];
  const stats = { checked: 0, exempt: 0, duplicated: 0 };

  for (const { name, raw } of demoSources) {
    for (const block of styleBlocks(raw)) {
      for (const c of classSelectors(block)) {
        stats.checked++;
        if (isDemoNamespace(c)) { stats.exempt++; continue; }
        if (appClasses.has(c)) { stats.duplicated++; continue; }
        violations.push({ file: name, cls: c });
      }
    }
  }
  return { violations, stats };
}

// ════════════════════════════════════════════════════════════
// 常驻检查：.pv-* 泄漏到真实页面
// ════════════════════════════════════════════════════════════
/**
 * 「无条件豁免 .pv-*」的安全性前提 = 真实页面里 0 处 .pv-*。
 * 现在成立（实测 0 处），但明天可能有人往 pages-v2 写 .pv-foo
 * → 那时豁免不再安全，而没人会发现。
 * 所以把这个前提做成持续验证的约束。
 */
function checkPvLeak() {
  const targets = [
    join(WEB, "index.html"),
    join(WEB, "js", "router.js"),
    join(WEB, "js", "main.js"),
  ];
  const pagesDir = join(WEB, "js", "pages-v2");
  const hits = [];

  const scan = (path) => {
    if (!existsSync(path)) return;
    const src = readFileSync(path, "utf8");
    // 只查类名形态（.pv-xxx 或 class="... pv-xxx ..."），不查 pv- 出现在普通文本里
    const lines = src.split("\n");
    lines.forEach((line, i) => {
      if (/\bpv-[A-Za-z0-9_-]+/.test(line)) {
        hits.push({ file: relative(ROOT, path).replace(/\\/g, "/"), line: i + 1, text: line.trim().slice(0, 90) });
      }
    });
  };

  for (const t of targets) scan(t);
  if (existsSync(pagesDir)) {
    for (const f of readdirSync(pagesDir).filter((x) => x.endsWith(".js"))) scan(join(pagesDir, f));
  }
  return hits;
}

// ════════════════════════════════════════════════════════════
// fixtures 是否被 git 跟踪
// ════════════════════════════════════════════════════════════
/**
 * ★ 失败必须上报，不能返回 null 让上层当成「没发现问题」。
 *   「无法执行」表达成「没有问题」是最危险的失败模式。
 */
function checkFixturesTracked() {
  try {
    const tracked = execFileSync(GIT_BIN, ["ls-files", "scripts/guards/fixtures/democcss"], {
      encoding: "utf8",
      cwd: ROOT,
    }).split("\n").filter(Boolean);

    const onDisk = [];
    const walk = (dir, prefix) => {
      for (const e of readdirSync(dir)) {
        const p = join(dir, e);
        const rel = `${prefix}/${e}`.replace(/\\/g, "/");
        if (statSync(p).isDirectory()) walk(p, rel);
        else onDisk.push(rel);
      }
    };
    const FIXTURES_REL = relative(ROOT, FIXTURES).replace(/\\/g, "/");
    walk(FIXTURES, FIXTURES_REL);

    const missing = onDisk.filter((f) => !tracked.includes(f));
    return { error: null, missing };
  } catch (e) {
    // ★ 不吞异常：上报给上层，让最终结论变成「失败」而不是「通过」
    console.error(`[checkFixturesTracked] 执行失败：${e.message}`);
    return { error: e.message, missing: [] };
  }
}

// ════════════════════════════════════════════════════════════
// 自检
// ════════════════════════════════════════════════════════════

/** 读一个 fixture 目录：app.css + 所有 html */
function readFixtureDir(dir) {
  const cssPath = join(dir, "app.css");
  if (!existsSync(cssPath)) return null;
  const appCss = readFileSync(cssPath, "utf8");
  const htmls = readdirSync(dir)
    .filter((f) => f.endsWith(".html"))
    .map((f) => ({ name: f, raw: readFileSync(join(dir, f), "utf8") }));
  return { appCss, htmls };
}

function selfTest() {
  const problems = [];

  // ── fixtures 必须被 git 跟踪
  const tracked = checkFixturesTracked();
  if (tracked.error) {
    problems.push({
      type: "fixtures 跟踪检查无法执行",
      detail: `git 调用失败：${tracked.error}`,
      hint: "★ 这是「无法执行」，不是「没有问题」。修好 git 环境后重跑。",
    });
  } else if (tracked.missing.length) {
    problems.push({
      type: "fixtures 未被 git 跟踪",
      detail: "以下文件在磁盘上存在，但不在 git 里（克隆后自检会报「夹具缺失」）：\n" +
        tracked.missing.map((f) => `        ${f}`).join("\n"),
      hint: "两种原因：\n" +
        "        ① 刚新增的 fixture 还没 git add（ls-files 看的是索引）；\n" +
        "        ② .gitignore 匹配了它们（常见：`_*` 挡下划线开头的文件）。加 `!路径` 豁免。",
    });
  }

  // ── good：必须 0 报错
  let goodCount = 0;
  if (!existsSync(GOOD_DIR)) {
    problems.push({ type: "夹具缺失", detail: `找不到 ${relative(ROOT, GOOD_DIR)}` });
  } else {
    const fx = readFixtureDir(GOOD_DIR);
    if (!fx) {
      problems.push({ type: "夹具缺失", detail: "good/ 缺 app.css" });
    } else {
      goodCount = fx.htmls.length;
      const { violations } = checkDemoSources(fx.htmls, fx.appCss);
      if (violations.length) {
        problems.push({
          type: "护栏误报",
          detail: `在已知正确的 ${fx.htmls.length} 个样本上报告了 ${violations.length} 处缺件：\n` +
            violations.map((v) => `        ${v.file} → .${v.cls}`).join("\n"),
          hint: "这是护栏的问题，不是产品的问题。请先修护栏判据，不要去改 demo 页。",
        });
      }
    }
  }

  // ── edge：必须 0 报错（边界情况）
  let edgeCount = 0;
  if (existsSync(EDGE_DIR)) {
    const fx = readFixtureDir(EDGE_DIR);
    if (fx) {
      edgeCount = fx.htmls.length;
      const { violations } = checkDemoSources(fx.htmls, fx.appCss);
      if (violations.length) {
        problems.push({
          type: "护栏误报（边界情况）",
          detail: `在 ${fx.htmls.length} 个边界样本上报告了 ${violations.length} 处缺件：\n` +
            violations.map((v) => `        ${v.file} → .${v.cls}`).join("\n"),
          hint: "这些是「容易误报的正确样本」。护栏判据在边界上过宽 —— 护栏的问题，不是产品的问题。",
        });
      }
    }
  }

  // ── bad：每条必须报
  let badCount = 0;
  let badWanted = 0;
  if (!existsSync(BAD_DIR) || !existsSync(EXPECTED)) {
    problems.push({ type: "夹具缺失", detail: "bad/ 或 expected.json 不存在" });
  } else {
    const expected = JSON.parse(readFileSync(EXPECTED, "utf8"));
    badWanted = Object.keys(expected).length;
    const fx = readFixtureDir(BAD_DIR);
    if (!fx) {
      problems.push({ type: "夹具缺失", detail: "bad/ 缺 app.css" });
    } else {
      const missed = [];
      for (const [file, want] of Object.entries(expected)) {
        const one = fx.htmls.filter((h) => h.name === file);
        if (!one.length) { missed.push({ file, want, got: "（文件不存在）" }); continue; }
        const { violations } = checkDemoSources(one, fx.appCss);
        const got = violations.map((v) => `.${v.cls}`).join(",");
        if (want === "report" && violations.length > 0) badCount++;
        else missed.push({ file, want, got: got || "（无任何缺件）" });
      }
      if (missed.length) {
        problems.push({
          type: "护栏漏报",
          detail: "以下违规样本没被抓到：\n" +
            missed.map((m) => `        ${m.file} 期望 ${m.want}，实际 ${m.got}`).join("\n"),
          hint: "这是护栏的问题，不是产品的问题。请先修护栏判据（或检查 fixture 变异是否生效）。",
        });
      }
    }
  }

  return { problems, goodCount, edgeCount, badCount, badWanted };
}

// ════════════════════════════════════════════════════════════
// 主流程
// ════════════════════════════════════════════════════════════
console.log("demo 页样式归属检查（判定：demo 页里的类必须在 app.css 有定义）");
console.log("─".repeat(74));

const st = selfTest();
if (st.problems.length) {
  console.log("");
  for (const p of st.problems) {
    console.log(`★ 自检失败 —— ${p.type}`);
    console.log(`  ${p.detail}`);
    if (p.hint) console.log(`  ★ ${p.hint}`);
  }
  console.log("");
  console.log("自检失败，不检查真实工作区（避免在护栏本身不可信时给出产品结论）");
  process.exit(1);
}

console.log(`自检：good ${st.goodCount}/${st.goodCount} 通过   edge ${st.edgeCount}/${st.edgeCount} 通过   bad ${st.badCount}/${st.badWanted} 抓到`);
console.log("");

if (SELF_ONLY) {
  console.log("（--self-test-only：自检通过，跳过工作区检查）");
  process.exit(0);
}

// ════════════════════════════════════════════════════════════
// 检查真实 demo 页
// ════════════════════════════════════════════════════════════
const files = findHtml(WEB).filter((p) => /demo|preview/i.test(p));
const appCss = readFileSync(APP_CSS, "utf8");
const demoSources = files.map((f) => ({ name: relative(ROOT, f).replace(/\\/g, "/"), raw: readFileSync(f, "utf8") }));
const { violations, stats } = checkDemoSources(demoSources, appCss);

console.log(`扫描 ${files.length} 个文件 / ${stats.checked} 个类选择器`);
console.log(`  demo 页自己的排版（.pv-* / .demo-*，豁免）：${stats.exempt}`);
console.log(`  app.css 已有定义（重复但无害）：${stats.duplicated}`);
console.log(`  app.css 缺失（真实页面会缺件）：${violations.length}`);

// ── 常驻检查：.pv-* 泄漏
const leaks = checkPvLeak();
console.log(`  .pv-* 泄漏到真实页面：${leaks.length} 处`);

if (!violations.length && !leaks.length) {
  console.log("\n✓ 无缺件：demo 页用到的组件类在 app.css 里都有定义");
  console.log("✓ 无泄漏：真实页面 0 处 .pv-*（豁免的安全前提成立）");
  process.exit(0);
}

if (leaks.length) {
  console.log("\n★ .pv-* 是 demo 页专用命名空间，泄漏到真实页面会让豁免规则失去安全性：");
  for (const l of leaks) console.log(`    ${l.file}:${l.line}  ${l.text}`);
  console.log("  修法：真实页面里不要用 .pv-* —— 换成真实的组件类（或新建一个组件样式）。");
}

if (violations.length) {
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
}

process.exit(1);
