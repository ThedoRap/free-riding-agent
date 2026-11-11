#!/usr/bin/env node
/**
 * 页面生命周期护栏（check-page-lifecycle.mjs）
 *
 * ── 为什么需要它（坑 ㊲「注释不会被执行」）
 * 跨页 listener 累积这个 BUG 在 overview / settings / accounts 各出现一次
 * （105ad3f 修前两页，44ea6b4 修第三页）。三次都是同一个模式：
 *   `if (!bound)` / `dataset.bound` 守卫 → listener 永不移除 → 跨页累积。
 *
 * 现在「不累积」的正确性依赖两条隐式不变量：
 *   ① router.navigate 一定先 current.destroy() 再 impl.render()
 *   ② 每个页面自己每次 render 都新建 controller、destroy 时 abort
 * 这两条写在注释里没人会看（㊲）。所以做成脚本。
 *
 * ── 判据（逐条，全部对「去掉注释后的代码」生效 —— 坑 ㊳）
 *   ① 有模块级 `let bindAbort`（或等价命名）
 *   ② render() 里：先 `bindAbort?.abort()` + `new AbortController()`，
 *      且这次新建**出现在本函数第一个 addEventListener 之前**
 *   ③ destroy() 里出现 `bindAbort.abort()`
 *   ④ 代码里不出现 `if (!bound)` / `dataset.bound = "1"` 这类「只绑一次」守卫
 *   ⑤ 所有 `addEventListener(` 调用都带第 3 个参数（signal）
 *      —— 否则该监听不被 controller 管理，destroy 时不会被清
 *
 * ★ 为什么 ④ 必须去注释：overview.js / accounts.js 的注释里**故意**写了
 *   `dataset.bound` 解释「为什么不能用它」。不去注释会误报
 *   （这就是 ㊳「反向断言连注释都算源码」的同一类，但方向相反：
 *     这里是「检查不该被注释触发」）。
 *
 * ── 用法
 *   node scripts/check-page-lifecycle.mjs
 *   node scripts/check-page-lifecycle.mjs --verbose
 *   PAGES_V2_DIR=.cache/t574/fixtures/pages-v2 node scripts/check-page-lifecycle.mjs
 *     （反向测试用：指向 fixture 副本，不改仓库真实文件）
 *
 * ── 退出码
 *   0 = 全部合规
 *   1 = 有违规
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// PAGES_V2_DIR 允许反向测试指向 fixture 副本（默认查真实目录）
const PAGES_V2 = process.env.PAGES_V2_DIR
  ? join(ROOT, process.env.PAGES_V2_DIR)
  : join(ROOT, "web", "js", "pages-v2");
const VERBOSE = process.argv.includes("--verbose") || process.argv.includes("-v");

/** 去注释（块注释 + 行注释），保留换行以便报行号 */
function stripComments(src) {
  // 先把块注释替换成等量换行，保持行号不变
  let out = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  // 行注释：只在行内第一个 // 之后（跳过 http:// 这类）
  out = out.split("\n").map((line) => {
    const i = line.indexOf("//");
    if (i < 0) return line;
    // 排除 URL 里的 //
    if (/https?:$/.test(line.slice(0, i).trimEnd()) || /:\/\//.test(line.slice(i - 1, i + 2))) return line;
    return line.slice(0, i);
  }).join("\n");
  return out;
}

/** 抽函数体（从 `export async function NAME(` 或 `export function NAME(` 起，花括号配对） */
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

const violations = [];
const report = (file, rule, detail) => violations.push({ file, rule, detail });

const files = readdirSync(PAGES_V2).filter((f) => f.endsWith(".js"));
console.log("页面生命周期护栏（pages-v2/*.js）");
console.log("─".repeat(74));
console.log(`检查 ${files.length} 个文件：${files.join(", ")}`);
console.log("");

for (const f of files) {
  const path = join(PAGES_V2, f);
  const raw = readFileSync(path, "utf8");
  const src = stripComments(raw);
  const rel = relative(ROOT, path).replace(/\\/g, "/");
  const tag = `  ${f}`;

  // ① 模块级 bindAbort
  const hasModuleAbort = /^\s*let\s+(bindAbort|pageAbort|lifecycleAbort)\s*=/m.test(src);
  if (!hasModuleAbort) report(rel, "① 模块级 bindAbort", "缺少 `let bindAbort = null;`");
  const acName = (/(?:let|var|const)\s+(bindAbort|pageAbort|lifecycleAbort)\s*=/m.exec(src) || [])[1] || "bindAbort";

  // ② render：abort 旧的 + new AbortController，且在第一个 addEventListener 之前
  const render = fnBody(src, "render");
  if (!render) {
    report(rel, "② render 存在", "未找到 export function render");
  } else {
    const body = render.body;
    const hasAbortOld = new RegExp(`${acName}\\?\\.abort\\(\\)`).test(body);
    const hasNewAc = /new AbortController\(\)/.test(body);
    if (!hasAbortOld) report(rel, "②a render 里 abort 旧 controller", `未找到 \`${acName}?.abort()\``);
    if (!hasNewAc) report(rel, "②b render 里新建 controller", "未找到 `new AbortController()`");

    const acIdx = Math.max(body.search(new RegExp(`${acName}\\?\\.abort\\(\\)`)), body.search(/new AbortController\(\)/));
    const firstAdd = body.search(/addEventListener\s*\(/);
    if (firstAdd >= 0 && acIdx >= 0 && acIdx > firstAdd) {
      const line = render.startLine + body.slice(0, firstAdd).split("\n").length - 1;
      report(rel, "②c 新建 controller 必须早于第一个 addEventListener", `第 ~${line} 行的 addEventListener 早于 controller 创建`);
    }

    // ④ 不出现「只绑一次」守卫（在 render 体内）
    if (/if\s*\(\s*!\s*bound\s*\)/.test(body)) report(rel, "④ 禁止 if (!bound) 守卫", "render 里出现 `if (!bound)`");
    if (/dataset\s*\.\s*bound\s*=/.test(body)) report(rel, "④ 禁止 dataset.bound 标记", "render 里出现 `dataset.bound =`");
    if (/if\s*\(\s*!?\s*\w+\.dataset\s*\.\s*bound\s*\)/.test(body)) report(rel, "④ 禁止 dataset.bound 守卫", "render 里读取 `dataset.bound`");
  }

  // ③ destroy：abort
  const destroy = fnBody(src, "destroy");
  if (!destroy) {
    report(rel, "③ destroy 存在", "未找到 export function destroy");
  } else {
    if (!new RegExp(`${acName}`).test(destroy.body) || !/\.abort\(\)/.test(destroy.body)) {
      report(rel, "③ destroy 里 abort controller", `未找到 \`${acName}.abort()\``);
    }
  }

  // ⑤ 所有 addEventListener 都带第 3 个参数（signal）
  //    ★ 必须按「括号配对的完整调用」判，不能按行判 ——
  //      多行调用的 signal 在结尾那一行（}, sig);），按行看会误报。
  //      第一版就是这么把 4 处合规调用全报成违规的。
  //    ★ 这正是「护栏判据错 → 假警报 → 若照它改就把对的改成错的」
  //      （check-demo-css 第一版那次事故的同一类）。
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
        report(rel, "⑤ addEventListener 必须带 signal", `第 ${lineNo} 行（顶层参数 ${commas + 1} 个）: ${preview}`);
      }
      re.lastIndex = closeIdx;
    }
  }

  if (VERBOSE) {
    const ok = !violations.some((v) => v.file === rel);
    console.log(`${tag} ${ok ? "✓" : "★ 有违规"}`);
  }
}

console.log("");
if (!violations.length) {
  console.log(`✓ 全部合规：${files.length} 个页面都满足「每次 render 新建 controller + destroy abort」`);
  process.exit(0);
}

console.log(`★ ${violations.length} 处违规：`);
const byFile = {};
for (const v of violations) (byFile[v.file] = byFile[v.file] || []).push(v);
for (const [file, vs] of Object.entries(byFile)) {
  console.log(`\n  ${file}`);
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
