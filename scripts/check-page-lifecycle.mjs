#!/usr/bin/env node
/**
 * 页面生命周期护栏（check-page-lifecycle.mjs）
 *
 * ── 为什么需要它（坑 ㊲「注释不会被执行」）
 * 跨页 listener 累积这个 BUG 出现三次（overview / settings / accounts，105ad3f + 44ea6b4）。
 * 三次都是同一个模式：`if (!bound)` / `dataset.bound` 守卫 → listener 永不移除。
 *
 * 现在「不累积」的正确性依赖两条**隐式不变量**：
 *   ① router.navigate 一定先 current.destroy() 再 impl.render()
 *   ② 每页每次 render 都新建 controller、destroy 时 abort
 * 写在注释里没人看 → 做成脚本。
 *
 * ── 判据（五条，全部对「去掉注释后的代码」生效 —— 坑 ㊳ 的反向应用）
 *   ① 有模块级 `let bindAbort`（或等价命名）
 *   ② render() 里：先 abort 旧的 + new AbortController()，且早于第一个 addEventListener
 *   ③ destroy() 里出现 `bindAbort.abort()`
 *   ④ 代码里不出现 `if (!bound)` / `dataset.bound =` 这类「只绑一次」守卫
 *   ⑤ 所有 addEventListener 都带第 3 个参数（signal）
 *
 * ★ 为什么 ④ 必须去注释：overview.js / accounts.js 的注释里**故意**写了
 *   `dataset.bound` 解释「为什么不能用它」。不去注释就会误报。
 *
 * ── ★ 内置自检（无条件执行，无开关）
 * 在此之前，这个护栏自己失效过两次而没人知道：
 *   坑 1：⑤ 按「行」判 → 4 处合规的多行调用全报违规（假警报）
 *   坑 2：反向测试的 fixture 变异没生效 → 测的是原文件，当然通过
 * 两次都是「护栏失效但报通过」。所以现在启动时无条件先跑 fixtures：
 *   good/ → 必须 0 违规，否则打印「护栏误报」并 exit 1
 *   bad/  → 每条规则必须报，否则打印「护栏漏报」并 exit 1
 *   两者都过 → 才查真实工作区
 * 没有 --self-test / --skip-fixtures：自检是护栏的一部分，不是可选项。
 * （理由：可选的开关 = 不会被执行 —— ㊲ 的同类）
 *
 * ── 用法
 *   node scripts/check-page-lifecycle.mjs
 *   node scripts/check-page-lifecycle.mjs --verbose
 *   node scripts/check-page-lifecycle.mjs --self-test-only   只跑自检（调试用）
 *
 * ── 退出码
 *   0 = 自检通过且工作区全部合规
 *   1 = 自检失败 或 工作区有违规
 */
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** git 二进制名。可用 CHECK_GIT_BIN 覆盖 —— 只为让「git 不可用」这条错误路径可被真实测试。 */
const GIT_BIN = process.env.CHECK_GIT_BIN || "git";
const PAGES_V2 = process.env.PAGES_V2_DIR
  ? join(ROOT, process.env.PAGES_V2_DIR)
  : join(ROOT, "web", "js", "pages-v2");

const FIXTURES = join(ROOT, "scripts", "guards", "fixtures", "lifecycle");
const GOOD_DIR = join(FIXTURES, "good");
const EDGE_DIR = join(FIXTURES, "edge");
const BAD_DIR = join(FIXTURES, "bad");
// 文件名不带前导下划线：.gitignore 有 `_*` 规则（挡临时/备份文件），
// 带下划线会被静默忽略 → fixtures 缺文件 → 自检反而报「夹具缺失」。
const EXPECTED = join(BAD_DIR, "expected.json");

const VERBOSE = process.argv.includes("--verbose") || process.argv.includes("-v");
const SELF_ONLY = process.argv.includes("--self-test-only");

/**
 * 去注释 —— 直接复用 regression-lib 的词法感知实现。
 *
 * ★ 2026-11-23：本文件原来自带一份「块注释正则 + 行注释」的朴素版本。
 *   它会被**字符串字面量里的** `/*` 骗到：apikeys.js 的
 *   `"/v1/* 请求头"` 让剥离器从那里一路吃到下一个 `*` 加斜杠，
 *   把后面 300 多行（含 `export async function render`）整段吞掉 →
 *   护栏报出「apikeys.js 未找到 export function render」的**假违规**，
 *   而我当时改的只是文案与一个 dismissable 参数。
 *
 *   regression-lib.mjs 的注释里写着同一个坑（G6 第一次就踩过），
 *   只是这个脚本没跟着换。护栏自己的 bug 变成假阳性，比不检查更糟 ——
 *   它会教人去改本来正确的代码。两份实现合一，此后只有一处需要维护。
 */
import { stripComments } from "./lib/regression-lib.mjs";

/** 抽函数体（花括号配对） */
function fnBody(src, name) {
  const re = new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\s*\\(`, "m");
  const m = re.exec(src);
  if (!m) return null;
  const start = src.indexOf("{", m.index);
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return { body: src.slice(start + 1, i), startLine: src.slice(0, start).split("\n").length };
    }
  }
  return null;
}

/**
 * ★ 核心检查函数：给定「一组文件的源码」，返回违规列表。
 * 抽成纯函数是为了自检能直接喂 fixtures，不必改环境变量绕路。
 */
function checkSources(sources) {
  const violations = [];
  // file = 该源码的文件名（fixtures 或真实工作区都用文件名标识）
  const report = (file, rule, detail) => violations.push({ file, rule, detail });

  for (const { name, raw } of sources) {
    const src = stripComments(raw);

    // ① 模块级 bindAbort
    const hasModuleAbort = /^\s*let\s+(bindAbort|pageAbort|lifecycleAbort)\s*=/m.test(src);
    if (!hasModuleAbort) report(name, "① 模块级 bindAbort", "缺少 `let bindAbort = null;`");
    const acName = (/(?:let|var|const)\s+(bindAbort|pageAbort|lifecycleAbort)\s*=/m.exec(src) || [])[1] || "bindAbort";

    // ② render
    const render = fnBody(src, "render");
    if (!render) {
      report(name, "② render 存在", "未找到 export function render");
    } else {
      const body = render.body;
      const hasAbortOld = new RegExp(`${acName}\\?\\.abort\\(\\)`).test(body);
      const hasNewAc = /new AbortController\(\)/.test(body);
      if (!hasAbortOld) report(name, "②a render 里 abort 旧 controller", `未找到 \`${acName}?.abort()\``);
      if (!hasNewAc) report(name, "②b render 里新建 controller", "未找到 `new AbortController()`");

      const acIdx = Math.max(body.search(new RegExp(`${acName}\\?\\.abort\\(\\)`)), body.search(/new AbortController\(\)/));
      const firstAdd = body.search(/addEventListener\s*\(/);
      if (firstAdd >= 0 && acIdx >= 0 && acIdx > firstAdd) {
        const line = render.startLine + body.slice(0, firstAdd).split("\n").length - 1;
        report(name, "②c 新建 controller 必须早于第一个 addEventListener", `第 ~${line} 行的 addEventListener 早于 controller 创建`);
      }

      // ④ 只绑一次的守卫
      if (/if\s*\(\s*!\s*bound\s*\)/.test(body)) report(name, "④ 禁止 if (!bound) 守卫", "render 里出现 `if (!bound)`");
      if (/dataset\s*\.\s*bound\s*=/.test(body)) report(name, "④ 禁止 dataset.bound 标记", "render 里出现 `dataset.bound =`");
      if (/if\s*\(\s*!?\s*\w+\.dataset\s*\.\s*bound\s*\)/.test(body)) report(name, "④ 禁止 dataset.bound 守卫", "render 里读取 `dataset.bound`");
    }

    // ③ destroy
    const destroy = fnBody(src, "destroy");
    if (!destroy) {
      report(name, "③ destroy 存在", "未找到 export function destroy");
    } else if (!new RegExp(`${acName}`).test(destroy.body) || !/\.abort\(\)/.test(destroy.body)) {
      report(name, "③ destroy 里 abort controller", `未找到 \`${acName}.abort()\``);
    }

    // ⑤ addEventListener 必须带第 3 个参数（按「括号配对的完整调用」判，不按行）
    {
      const re = /addEventListener\s*\(/g;
      let m;
      while ((m = re.exec(src)) !== null) {
        const openIdx = m.index + m[0].length - 1;
        let depth = 0;
        let commas = 0;
        let closeIdx = -1;
        for (let k = openIdx; k < src.length; k++) {
          const c = src[k];
          if (c === "(" || c === "[" || c === "{") depth++;
          else if (c === ")" || c === "]" || c === "}") {
            depth--;
            if (depth === 0) { closeIdx = k; break; }
          } else if (c === "," && depth === 1) commas++;
        }
        if (closeIdx < 0) break;
        const lineNo = src.slice(0, m.index).split("\n").length;
        if (commas < 2) {
          const preview = src.slice(m.index, Math.min(m.index + 70, src.length)).replace(/\s+/g, " ");
          report(name, "⑤ addEventListener 必须带 signal", `第 ${lineNo} 行（顶层参数 ${commas + 1} 个）: ${preview}`);
        }
        re.lastIndex = closeIdx;
      }
    }
  }
  return violations;
}

/** 读一个目录下的所有 .js 源码 */
function readDir(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".js"))
    .map((f) => ({ name: f, raw: readFileSync(join(dir, f), "utf8") }));
}

/** 抽出违规的「规则编号」（① ②a ②b ②c ③ ④ ⑤） */
function ruleIdOf(rule) {
  return String(rule).split(" ")[0];
}

// ════════════════════════════════════════════════════════════
// 自检（无条件执行）
// ════════════════════════════════════════════════════════════
/**
 * fixtures 必须全部被 git 跟踪。
 * ★ 为什么单独查这个：.gitignore 已静默挡掉 4 次运行时必需文件
 *   （data/、check-*.mjs、protocol/*、_expected.json）。
 *   本地开发时文件在磁盘上、自检通过；别人克隆后文件不在 →
 *   自检报「夹具缺失」——而那个报错会被读成「护栏坏了」，不是「gitignore 挡了文件」。
 */
function checkFixturesTracked() {
  try {
    const tracked = execFileSync(GIT_BIN, ["ls-files", "scripts/guards/fixtures"], {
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
    // prefix 必须与 FIXTURES 的真实相对路径一致，否则报错里会丢一段目录
    const FIXTURES_REL = relative(ROOT, FIXTURES).replace(/\\/g, "/");
    walk(FIXTURES, FIXTURES_REL);

    return { error: null, missing: onDisk.filter((f) => !tracked.includes(f)) };
  } catch (e) {
    // ★ 「无法执行」不能表达成「没有问题」——
    //   以前这里 return null，上层 `if (untracked && untracked.length)` 会把它
    //   当成「没发现未跟踪文件」→ 静默通过。这是最危险的失败模式。
    console.error(`[checkFixturesTracked] 执行失败：${e.message}`);
    return { error: e.message, missing: [] };
  }
}

function selfTest() {
  const problems = [];

  // ── fixtures 必须被 git 跟踪（.gitignore 已静默挡过 4 次运行时必需文件）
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
      detail: `以下文件在磁盘上存在，但不在 git 里（克隆后自检会报「夹具缺失」）：\n` +
        tracked.missing.map((f) => `        ${f}`).join("\n"),
      hint: "两种原因：\n" +
        "        ① 刚新增的 fixture 还没 git add —— 先暂存再跑（ls-files 看的是索引）；\n" +
        "        ② .gitignore 匹配了它们（常见：`_*` 挡下划线开头的文件、\n" +
        "           `tests/` 挡 fixtures 里的测试样本）—— 加 `!路径` 豁免。",
    });
  }

  // ── good：必须 0 违规
  if (!existsSync(GOOD_DIR)) {
    problems.push({ type: "夹具缺失", detail: `找不到 ${relative(ROOT, GOOD_DIR)}` });
    return { problems, goodCount: 0, badCount: 0 };
  }
  const good = readDir(GOOD_DIR);
  const goodViolations = checkSources(good);
  if (goodViolations.length) {
    problems.push({
      type: "护栏误报",
      detail: `在已知正确的 ${good.length} 个样本上报告了 ${goodViolations.length} 处违规：\n` +
        goodViolations.map((v) => `        [${v.rule}] ${v.file} — ${v.detail}`).join("\n"),
      hint: "这是护栏的问题，不是产品的问题。请先修护栏判据，不要去改产品代码。",
    });
  }

  // ── edge：容易误报的正确样本，必须 0 报错
  let edgeCount = 0;
  if (existsSync(EDGE_DIR)) {
    const edge = readDir(EDGE_DIR);
    edgeCount = edge.length;
    const edgeViolations = checkSources(edge);
    if (edgeViolations.length) {
      problems.push({
        type: "护栏误报（边界情况）",
        detail: `在 ${edge.length} 个边界样本上报告了 ${edgeViolations.length} 处违规：\n` +
          edgeViolations.map((v) => `        [${v.rule}] ${v.file} — ${v.detail}`).join("\n"),
        hint: "这些样本是「容易误报的正确代码」（如多行 addEventListener、注释里提及被禁字面量）。\n" +
          "       护栏判据在边界上过宽 —— 这是护栏的问题，不是产品的问题。",
      });
    }
  }

  // ── bad：每条规则必须报
  if (!existsSync(BAD_DIR) || !existsSync(EXPECTED)) {
    problems.push({ type: "夹具缺失", detail: "bad/ 或 expected.json 不存在" });
    return { problems, goodCount: good.length, edgeCount, badCount: 0 };
  }
  const expected = JSON.parse(readFileSync(EXPECTED, "utf8"));
  const badFiles = Object.keys(expected);
  let caught = 0;
  const missed = [];
  for (const f of badFiles) {
    const path = join(BAD_DIR, f);
    if (!existsSync(path)) {
      missed.push({ file: f, want: expected[f], got: "（文件不存在）" });
      continue;
    }
    const one = [{ name: f, raw: readFileSync(path, "utf8") }];
    const vs = checkSources(one);
    const got = vs.map((v) => ruleIdOf(v.rule));
    const ok = got.includes(expected[f]);
    if (ok) caught++;
    else missed.push({ file: f, want: expected[f], got: got.length ? got.join(",") : "（无任何违规）" });
  }
  if (missed.length) {
    problems.push({
      type: "护栏漏报",
      detail: `以下违规样本没被抓到：\n` +
        missed.map((m) => `        ${m.file} 期望报 ${m.want}，实际 ${m.got}`).join("\n"),
      hint: "这是护栏的问题，不是产品的问题。请先修护栏判据（或检查 fixture 变异是否生效）。",
    });
  }

  return { problems, goodCount: good.length, edgeCount, badCount: caught };
}

// ════════════════════════════════════════════════════════════
// 主流程
// ════════════════════════════════════════════════════════════
console.log("页面生命周期护栏（pages-v2/*.js）");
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

console.log(`自检：good ${st.goodCount}/${st.goodCount} 通过   edge ${st.edgeCount}/${st.edgeCount} 通过   bad ${st.badCount}/${st.badCount} 抓到`);
console.log("");

if (SELF_ONLY) {
  console.log("（--self-test-only：自检通过，跳过工作区检查）");
  process.exit(0);
}

const files = readDir(PAGES_V2);
console.log(`检查 ${files.length} 个文件：${files.map((f) => f.name).join(", ")}`);
console.log("");

const violations = checkSources(files);

if (VERBOSE) {
  for (const f of files) {
    const ok = !violations.some((v) => v.file === f.name);
    console.log(`  ${f.name} ${ok ? "✓" : "★ 有违规"}`);
  }
  console.log("");
}

if (!violations.length) {
  console.log(`✓ 全部合规：${files.length} 个页面都满足「每次 render 新建 controller + destroy abort」`);
  process.exit(0);
}

console.log(`★ ${violations.length} 处违规：`);
const byFile = {};
for (const v of violations) (byFile[v.file] = byFile[v.file] || []).push(v);
for (const [file, vs] of Object.entries(byFile)) {
  console.log(`\n  web/js/pages-v2/${file}`);
  for (const v of vs) console.log(`    [${v.rule}] ${v.detail}`);
}
if (VERBOSE) {
  console.log("\n修法：与 overview.js 的模式逐行一致 ——");
  console.log("  let bindAbort = null;");
  console.log("  render():  bindAbort?.abort(); bindAbort = new AbortController(); const sig = { signal: bindAbort.signal };");
  console.log("             target.addEventListener(\"click\", handler, sig);");
  console.log("  destroy(): if (bindAbort) { bindAbort.abort(); bindAbort = null; }");
}
process.exit(1);
