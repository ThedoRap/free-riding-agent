#!/usr/bin/env node
/**
 * 调用序列提取器（C2a-A2）
 *
 * ── 为什么是「静态提取」而不是「执行录制」
 * Lead 给了两种验收机制：① 逐行等价性比对（静态）③ spy dom + spy fetch 执行录制（运行时）。
 *
 * ③ 更强，但对这 7 个组件不可行，三个硬事实：
 *   1. 流程要真实上游（OAuth 跳转 / 设备码 / 短信 / 扫码），本地没有
 *   2. 有几个是长轮询（monkeycode 微信 10 分钟、orcaterm 扫码），要造完整
 *      fake DOM + 可控定时器 + 可编排上游响应
 *   3. 组件 import 了 toast / api / login-ui，这些在调用期就碰 document，
 *      在 Node 里跑要先注入全局 document
 *
 * 所以本工具做 ① —— 它证明「同一组 DOM/fetch 操作，同样的顺序，同样的选择器」。
 * ★ 这是「流程走向 + 取值目标 等价」，不是「行为等价」的完整证明（见坑清单六·㊼）。
 *
 * ── ★ 第一版的一个真缺陷（已修，记下来）
 * 第一版只扫 `export function` 的函数体 → **漏掉所有本地辅助函数里的 DOM 操作**：
 *   monkeycode 的 statusOf(card, sel, text, tone) 里才有 querySelector / hidden /
 *   textContent / className；paste-oauth 的 setStatus、orcaterm 的 statusOf 同理。
 * 后果：基线里 monkeycode 只有 show=2（应为 6+），大部分 setText 全丢了 ——
 *       **基线不完整 → 改造后「序列一致」是假的**。
 *
 * 修法：扫「所有函数体」，只排除 `render*` / `Render*`（那是将被重写的视觉层）。
 *
 * ── 提取什么
 *   get / getAll / value / setValue / setText / setHTML / show / toggleClass
 *   / data / on / fetch
 * 其它 DOM 形态（className 整体赋值）记为 classNameSet。
 *
 * ── 归一化规则
 *   · 选择器字符串原样保留（含模板插值 ${}）
 *   · 变量名归一（作用域 → scope，目标 → target）：改造前后变量可能改名
 *   · 行号不进序列（改造后必然变），只用于对照表
 *   · 函数名只用于分组展示，不进可比序列
 *
 * ── 用法
 *   node scripts/flow-sequence.mjs --record      录基线 → scripts/guards/fixtures/flow-baseline/
 *   node scripts/flow-sequence.mjs --compare     比对当前源码与基线
 *   --verbose 打印逐条明细；--json 输出 JSON
 *
 * ── 退出码  0 一致 / 1 不一致 / 2 用法错误
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const COMPONENTS = join(ROOT, "web", "js", "components");
const BASELINE_DIR = join(ROOT, "scripts", "guards", "fixtures", "flow-baseline");

/** C2a 改造范围（oauth-flow / cline-login 的流程函数不碰 DOM） */
const TARGETS = [
  "monkeycode-login.js",
  "paste-oauth.js",
  "teleagent-login.js",
  "autoclaw-oauth.js",
  "officeace-login.js",
  "orcaterm-login.js",
  "login-ui.js",
];

const argv = process.argv.slice(2);
const MODE = argv.includes("--record") ? "record" : argv.includes("--compare") ? "compare" : null;
const JSON_OUT = argv.includes("--json");
const VERBOSE = argv.includes("--verbose") || argv.includes("-v");

// ════════════════════════════════════════════════════════════
// 函数体切分
// ════════════════════════════════════════════════════════════

/**
 * 找出文件里所有函数（export 与本地），返回 { name, startLine, body }。
 * 只排除 render* / Render*（视觉层，会被重写）。
 */
function functionSpans(src) {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const spans = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/.exec(lines[i]);
    if (!m) continue;
    const name = m[1];
    // 找函数体起止（花括号配对，从本行开始）
    let depth = 0;
    let started = false;
    let endLine = i;
    const bodyLines = [];
    for (let j = i; j < lines.length; j++) {
      const line = lines[j];
      for (const c of line) {
        if (c === "{") { depth++; started = true; }
        else if (c === "}") depth--;
      }
      bodyLines.push(line);
      if (started && depth === 0) { endLine = j; break; }
    }
    spans.push({ name, startLine: i + 1, endLine: endLine + 1, body: bodyLines.join("\n") });
    i = endLine;   // 跳过已消费的行
  }
  return spans;
}

// ════════════════════════════════════════════════════════════
// 操作提取
// ════════════════════════════════════════════════════════════

/**
 * 把「参数变量名当选择器」的情况内联成真实字面量列表。
 *
 * 背景：`statusOf(card, selector, text, tone)` 内部是
 *   `card?.querySelector(selector)` —— 提取到的是变量名 `selector`。
 * 真正的选择器字面量在调用点：`statusOf(card, "[data-mc-status]", ...)`。
 *
 * 第一版直接记 "selector"，基线里看不到真实选择器 →
 * 改造后若换了选择器，序列比对发现不了（这是真漏洞）。
 *
 * 修法：找到该函数的所有调用点，取对应位置的字符串字面量，聚合成
 *   `selector{"[data-mc-status]"|"[data-mc-sms-status]"|...}`
 * 这样「换选择器」会让这个集合变化 → 比对能抓到。
 */
function resolveSelector(src, rawSel, fnName) {
  // 只处理「纯标识符」（不带引号/反引号/点号）
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(rawSel)) return rawSel;

  const spans = functionSpans(src);
  const target = spans.find((s) => s.name === fnName);
  if (!target) return rawSel;

  // 取该函数的参数名列表
  const sig = new RegExp(`(?:async\\s+)?function\\s+${fnName}\\s*\\(([^)]*)\\)`).exec(src);
  if (!sig) return rawSel;
  const params = sig[1].split(",").map((p) => p.trim().replace(/=.*$/, "").trim());
  const idx = params.indexOf(rawSel);
  if (idx < 0) return rawSel;

  // 扫全文找调用点 fnName( ... )，取第 idx 个实参
  const found = new Set();
  const callRe = new RegExp(`\\b${fnName}\\s*\\(`, "g");
  let m;
  while ((m = callRe.exec(src)) !== null) {
    const open = m.index + m[0].length - 1;
    // 跳过函数定义自身（后面跟的是参数声明而非实参）——用「后面紧邻 { 或 ) {」粗判
    let depth = 0;
    let end = -1;
    const args = [];
    let cur = "";
    for (let k = open; k < src.length; k++) {
      const c = src[k];
      if (c === "(" || c === "[" || c === "{") { depth++; if (depth === 1) continue; }
      else if (c === ")" || c === "]" || c === "}") {
        depth--;
        if (depth === 0) { end = k; break; }
      }
      if (c === "," && depth === 1) { args.push(cur.trim()); cur = ""; continue; }
      cur += c;
    }
    if (end < 0) continue;
    const arg = args[idx];
    if (!arg) continue;
    // 只收字面量（双引号 / 单引号 / 反引号，且不含 ${}）
    if (/^["'`][^"'`]*["'`]$/.test(arg) && !arg.includes("${")) found.add(arg);
  }

  if (!found.size) return rawSel;
  return `${rawSel}{${[...found].sort().join("|")}}`;
}

/** 提取一个函数体里的所有 DOM / fetch 操作（按源码顺序） */
function extractOpsFromBody(body, startLine, fnName, src) {
  const ops = [];
  const lines = body.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
    const lineNo = startLine + i;
    const found = [];

    // ── get / getAll
    for (const m of line.matchAll(/(?:document|([A-Za-z0-9_$.?]+))\s*(?:\.|\?\.)\s*querySelector(All)?\s*\(\s*([^,\n]+?)\s*\)/g)) {
      const rawSel = String(m[3]).trim();
      // 作用域/参数变量名（"selector" / "selectId" 等）→ 内联真实字面量
      const resolved = resolveSelector(src, rawSel, fnName);
      found.push({
        at: m.index,
        op: m[2] ? "getAll" : "get",
        sel: resolved,
        selIsVar: resolved !== rawSel,
        scope: m[1] ? "scope" : null,
        line: lineNo,
        fn: fnName,
      });
    }

    // ── className 整体赋值（旧代码 status.className = `login-status ...`）
    for (const m of line.matchAll(/([A-Za-z0-9_$.?]+)\s*(?:\.|\?\.)\s*className\s*=(?!=)/g)) {
      // 排除 `el.className` 出现在模板字符串内部的情况（粗判：前面没有 <）：已由正则限定为赋值
      found.push({ at: m.index, op: "classNameSet", target: "target", line: lineNo, fn: fnName });
    }

    // ── disabled（按钮忙碌态，实测 10 处）
    for (const m of line.matchAll(/([A-Za-z0-9_$.?]+)\s*(?:\.|\?\.)\s*disabled\s*=(?!=)/g)) {
      found.push({ at: m.index, op: "setDisabled", target: "target", line: lineNo, fn: fnName });
    }

    // ── src（二维码图片地址，实测 2 处）
    for (const m of line.matchAll(/([A-Za-z0-9_$.?]+)\s*(?:\.|\?\.)\s*src\s*=(?!=)/g)) {
      found.push({ at: m.index, op: "setAttr", target: "target", key: '"src"', line: lineNo, fn: fnName });
    }

    // ── textContent / innerHTML / hidden / value
    for (const m of line.matchAll(/([A-Za-z0-9_$.?]+)\s*(?:\.|\?\.)\s*(textContent|innerHTML|hidden|value)\s*(=)?/g)) {
      const prop = m[2];
      const isAssign = !!m[3];
      let op;
      if (prop === "textContent") op = isAssign ? "setText" : "textContentRead";
      else if (prop === "innerHTML") op = isAssign ? "setHTML" : "innerHTMLRead";
      else if (prop === "hidden") op = isAssign ? "show" : "hiddenRead";
      else op = isAssign ? "setValue" : "value";
      found.push({ at: m.index, op, target: "target", line: lineNo, fn: fnName });
    }

    // ── toggleClass
    for (const m of line.matchAll(/([A-Za-z0-9_$.?]+)\s*(?:\.|\?\.)\s*classList\s*\.\s*toggle\s*\(\s*([^,\n)]+)/g)) {
      found.push({ at: m.index, op: "toggleClass", target: "target", cls: String(m[2]).trim(), line: lineNo, fn: fnName });
    }

    // ── dataset[key] / dataset.key
    for (const m of line.matchAll(/([A-Za-z0-9_$.?]+)\s*(?:\.|\?\.)\s*dataset\s*\[\s*([^\]]+)\]/g)) {
      found.push({ at: m.index, op: "data", target: "target", key: String(m[2]).trim(), line: lineNo, fn: fnName });
    }
    for (const m of line.matchAll(/([A-Za-z0-9_$.?]+)\s*(?:\.|\?\.)\s*dataset\s*\.\s*([A-Za-z0-9_]+)/g)) {
      found.push({ at: m.index, op: "data", target: "target", key: `"${m[2]}"`, line: lineNo, fn: fnName });
    }

    // ── addEventListener
    for (const m of line.matchAll(/([A-Za-z0-9_$.?]+)\s*(?:\.|\?\.)\s*addEventListener\s*\(/g)) {
      found.push({ at: m.index, op: "on", target: "target", line: lineNo, fn: fnName });
    }

    // ── fetch（apiPost / apiGet / apiPut / apiDelete）+ 原生 fetch(path)
    for (const m of line.matchAll(/api(Post|Get|Put|Delete)\s*\(\s*([`"][^`"]*[`"])/g)) {
      found.push({ at: m.index, op: "fetch", method: m[1].toLowerCase(), path: String(m[2]).trim(), line: lineNo, fn: fnName });
    }

    found.sort((a, b) => a.at - b.at);
    for (const f of found) { delete f.at; ops.push(f); }
  }

  return ops;
}

/**
 * 把改造后的 dom.* 调用**文本归一化**回旧形态，再交给旧形态提取器。
 *
 * ★ 为什么走这条路（前三次失败的原因）
 *   ① 让提取器同时认两种形态 → 重复计数（43 → 53）
 *   ② 用「已消费区间」去重 → 区间吞掉嵌套调用（43 → 46，少了 data(mcTab)）
 *   ③ 逐规则正则重写 → 正则不知道括号配对，dom.show 的 value 里含 dom.data 时切错
 * 根因都是「让一套规则理解两种语法」或「用正则切嵌套调用」。
 *
 * 本方案：从最内层向外重写。每轮找最后一个 dom.<method>(，括号配对取实参，
 * 顶层逗号切分，按映射表重写；重复直到行里没有 dom.*。
 * dom.value(dom.get(...)) 会先重写 dom.get、再重写 dom.value —— 天然正确。
 *
 * ★ 限制：只处理单行调用。多行调用保持原样（改造前后都多行，比对仍一致）。
 */
function normalizeToOldForm(src) {
  if (!/dom\./.test(src)) return src;   // 旧形态源码原样返回（零开销）
  // ★ 必须对整份源码归一化，不能逐行：
  //   dom.setHTML(slot, `<div ...多行模板...`) 是跨行调用，逐行处理匹配不到
  //   → 少 2 条 setHTML（officeace 基线 13 / 当前 11 的根因）。
  return normalizeText(src);
}

/** 整段文本内的 dom.* 调用从内向外重写（跨行安全） */
function normalizeText(text) {
  let out = text;
  let guard = 0;
  const RE_CALL = /\bdom\.([A-Za-z]+)\s*\(/g;
  // ★ 未知方法不能 break 整段：那会让后面的 dom 调用全部漏归一化
  //   （实测 officeace 少了 poll 里那条 get，基线 13 / 当前 12）。
  //   记下跳过的位置，继续处理其它的。
  const skipped = new Set();
  while (guard++ < 300) {
    RE_CALL.lastIndex = 0;
    let target = null;
    let m;
    while ((m = RE_CALL.exec(out)) !== null) {
      if (inStringOrComment(out, m.index)) continue;
      if (skipped.has(m.index)) continue;
      target = { index: m.index, method: m[1], openIdx: m.index + m[0].length - 1 };
    }
    if (!target) break;
    const closeIdx = findMatchParen(out, target.openIdx);
    if (closeIdx < 0) { skipped.add(target.index); continue; }
    const inner = out.slice(target.openIdx + 1, closeIdx);
    const args = splitTopLevel(inner);
    const rewritten = rewrite(target.method, args);
    if (rewritten === null) { skipped.add(target.index); continue; }
    out = out.slice(0, target.index) + rewritten + out.slice(closeIdx + 1);
    skipped.clear();   // 文本已变，旧偏移失效
  }
  return out;
}

/** idx 是否落在字符串 / 模板 / 注释内（跳过源码里的 dom. 文本与注释示例） */
function inStringOrComment(text, idx) {
  let quote = null;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < idx; i++) {
    const c = text[i];
    if (inLine) { if (c === "\n") inLine = false; continue; }
    if (inBlock) { if (c === "*" && text[i + 1] === "/") { inBlock = false; i++; } continue; }
    if (quote) { if (c === quote && text[i - 1] !== "\\") quote = null; continue; }
    if (c === "/" && text[i + 1] === "/") { inLine = true; i++; continue; }
    if (c === "/" && text[i + 1] === "*") { inBlock = true; i++; continue; }
    if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
  }
  return quote !== null || inLine || inBlock;
}
/** 找 openIdx 处 '(' 的配对 ')' */
function findMatchParen(text, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote && text[i - 1] !== "\\") quote = null; continue; }
    if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
    if (c === "(") depth++;
    else if (c === ")") { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/** 按映射表把一次 dom.<method>(args) 重写成旧形态文本；未知方法返回 null */
function rewrite(method, args) {
  switch (method) {
    case "get":      return `${args.length > 1 ? args[1] : "document"}?.querySelector(${args[0]})`;
    case "getAll":   return `${args.length > 1 ? args[1] : "document"}?.querySelectorAll(${args[0]})`;
    case "value":    return `${args[0]}?.value`;
    case "setText":      return `${args[0]}.textContent = ${args[1]}`;
    case "setHTML":      return `${args[0]}.innerHTML = ${args[1]}`;
    case "show":         return `${args[0]}.hidden = ${args[1]}`;
    case "setClassName": return `${args[0]}.className = ${args[1]}`;
    case "setDisabled":  return `${args[0]}.disabled = ${args[1]}`;
    case "setValue":     return `${args[0]}.value = ${args[1]}`;
    case "setAttr":      return `${args[0]}.${stripQuotes(args[1])} = ${args[2]}`;
    case "toggleClass":  return `${args[0]}.classList.toggle(${args[1]}, ${args[2]})`;
    case "data":         return `${args[0]}.dataset[${args[1]}]`;
    case "on":           return `${args[0]}.addEventListener(${args[1]}, ${args[2]})`;
    case "focus":        return `${args[0]}?.focus()`;   // 旧形态，提取器不计入序列（与基线一致）
    default: return null;
  }
}

function stripQuotes(s) {
  const m = /^["'`]([A-Za-z0-9_-]+)["'`]/.exec(String(s).trim());
  return m ? m[1] : String(s).trim();
}

/** 顶层逗号切分（忽略字符串/模板内与嵌套括号内的逗号） */
function splitTopLevel(s) {
  const out = [];
  let depth = 0;
  let cur = "";
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { cur += c; if (c === quote && s[i - 1] !== "\\") quote = null; continue; }
    if (c === '"' || c === "'" || c === "`") { quote = c; cur += c; continue; }
    if (c === "(" || c === "[" || c === "{") { depth++; cur += c; continue; }
    if (c === ")" || c === "]" || c === "}") { depth--; cur += c; continue; }
    if (c === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  out.push(cur.trim());
  return out;
}

function extractOps(rawSrc) {
  // ★ 先归一化：新形态 dom.* → 旧形态文本，然后再用同一套提取规则
  const src = normalizeToOldForm(rawSrc);
  const spans = functionSpans(src);
  const ops = [];
  // 作用域查询的 selector 常量可能来自函数参数（如 statusOf(card, selector, ...)），
  // 源码里是 `card?.querySelector(selector)` —— 提取到的是变量名 "selector"，
  // 而真正的选择器字面量在调用点（statusOf(card, "[data-mc-status]", ...)）。
  // 第一版直接记 "selector"，基线里看不到真实选择器 → 改造后若换了选择器，比对发现不了。
  // 修法：收集函数参数名 → 扫全文找该函数的调用点 → 把字面量参数内联进序列。
  let span;
  for (span of spans) {
    if (/^render|^Render/.test(span.name)) continue;
    ops.push(...extractOpsFromBody(span.body, span.startLine, span.name, src));
  }
  return ops;
}

/**
 * 序列的可比形态：只保留语义字段，去掉行号与函数名。
 * ★ 函数名不进序列 —— 改造后可能把 helper 内联/改名，但「操作顺序」不该变。
 */
function comparable(ops) {
  return ops.map((o) => {
    const base = { op: o.op };
    for (const k of ["sel", "scope", "target", "cls", "key", "method", "path"]) {
      if (o[k] !== undefined) base[k] = o[k];
    }
    return base;
  });
}

// ════════════════════════════════════════════════════════════
// 主流程
// ════════════════════════════════════════════════════════════

function readTargets() {
  return TARGETS.map((f) => ({ file: f, src: readFileSync(join(COMPONENTS, f), "utf8") }));
}

function summarize(ops) {
  const byOp = {};
  for (const o of ops) byOp[o.op] = (byOp[o.op] || 0) + 1;
  return Object.entries(byOp).sort().map(([k, v]) => `${k}=${v}`).join(" ");
}

function runRecord() {
  mkdirSync(BASELINE_DIR, { recursive: true });
  console.log("录制流程操作序列基线（改造前）");
  console.log("─".repeat(78));
  let total = 0;
  for (const { file, src } of readTargets()) {
    const ops = extractOps(src);
    total += ops.length;
    console.log(`  ${file.padEnd(22)} ${String(ops.length).padStart(3)} 条  ${summarize(ops) || "（无）"}`);
    if (VERBOSE) {
      for (const o of ops) {
        const desc = o.sel ? o.sel : o.path ? `${o.method} ${o.path}` : o.key ? `[${o.key}]` : o.cls ? `(${o.cls})` : "";
        console.log(`      L${String(o.line).padStart(3)}  ${o.fn.padEnd(30)} ${o.op.padEnd(14)} ${desc}`);
      }
    }
    writeFileSync(
      join(BASELINE_DIR, file.replace(/\.js$/, ".json")),
      JSON.stringify({ file, count: ops.length, ops }, null, 1) + "\n",
      "utf8"
    );
  }
  console.log("─".repeat(78));
  console.log(`合计 ${total} 条操作，已写入 ${relative(ROOT, BASELINE_DIR).replace(/\\/g, "/")}/`);
  if (JSON_OUT) console.log("（--json 与 --record 同用时不额外输出，基线已在文件里）");
  process.exit(0);
}

function runCompare() {
  console.log("流程操作序列比对（当前源码 vs 基线）");
  console.log("─".repeat(78));
  const problems = [];
  let total = 0;

  for (const { file, src } of readTargets()) {
    const basePath = join(BASELINE_DIR, file.replace(/\.js$/, ".json"));
    if (!existsSync(basePath)) {
      problems.push({ file, type: "基线缺失" });
      console.log(`  ${file.padEnd(22)} ★ 基线缺失（找不到 ${relative(ROOT, basePath)}）`);
      continue;
    }
    const base = JSON.parse(readFileSync(basePath, "utf8"));
    const now = extractOps(src);
    total += now.length;
    const a = comparable(base.ops);
    const b = comparable(now);

    if (JSON.stringify(a) === JSON.stringify(b)) {
      console.log(`  ${file.padEnd(22)} ✓ ${b.length} 条一致`);
      continue;
    }

    const diffs = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) {
        diffs.push({ i, before: a[i] ?? null, after: b[i] ?? null, line: now[i]?.line ?? null });
      }
    }
    problems.push({ file, type: "序列不一致", diffs });
    console.log(`  ${file.padEnd(22)} ★ ${diffs.length} 处不一致（基线 ${a.length} / 当前 ${b.length}）`);
    for (const d of diffs.slice(0, 6)) {
      console.log(`       #${d.i} 前: ${JSON.stringify(d.before)}`);
      console.log(`            后: ${JSON.stringify(d.after)}${d.line ? `  (L${d.line})` : ""}`);
    }
    if (diffs.length > 6) console.log(`       … 另有 ${diffs.length - 6} 处`);
  }

  console.log("─".repeat(78));
  if (!problems.length) {
    console.log(`✓ 全部一致：7 个组件共 ${total} 条 DOM/fetch 操作，序列与基线完全相同`);
    console.log("  证据强度：静态序列等价（流程走向 + 取值目标），非行为等价 —— 见文件头说明");
    process.exit(0);
  }
  console.log(`★ ${problems.length} 个文件有问题：`);
  for (const p of problems) console.log(`  ${p.file} — ${p.type}`);
  process.exit(1);
}

if (MODE === "record") runRecord();
else if (MODE === "compare") runCompare();
else {
  console.error("用法：node scripts/flow-sequence.mjs --record | --compare  [--verbose] [--json]");
  process.exit(2);
}
