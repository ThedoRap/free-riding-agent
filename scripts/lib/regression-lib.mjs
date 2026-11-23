/**
 * 回归护栏检查的共用工具（无副作用，可被测试脚本 import）
 */

/**
 * ★ G6：静态统计前必须去注释。
 *
 * ── 为什么不能简单正则（第一版就踩了这个坑）
 * 第一版用「块注释正则」加「行注释正则」两条，结果把**字符串字面量里的**
 * 一个斜杠星号当成了注释开头：
 *   cell("鉴权", ..., "/v1/* 请求头", ...)   ← 那个符号在字符串里
 * 于是从那里一直吃到后面出现的注释闭合符，把 279 行代码整段吞掉
 * → 检查脚本报出「apikeys.js <div> 18/17」等**假违规**
 *
 * 这是「检查脚本自身的 bug 变成假阳性」——和 G6 要防的同一类问题，
 * 只是发生在工具层。修法：懂 JS 词法边界，只在「代码态」删注释，
 * 字符串 / 模板 / 正则字面量里的斜杠一律保留。
 *
 * ★ 2026-11-23 二修：**嵌套模板必须用模式栈**。
 *   上一版把「模板里的 ${…}」写成两个固定模式（tpl ↔ tplExpr）互相切换，
 *   于是 `${cell("x", …, `内层 ${y}`)}` 这种嵌套模板一旦在内层遇到反引号，
 *   就直接跳回 `code` 态 —— 外层模板的剩余部分被当成代码扫描，
 *   里面的 `//` 于是被当成行注释删掉，`if (!bound)` 这类文本就从注释里
 *   漏出来变成假违规（自检夹具 good/accounts.js 首当其冲）。
 *   现在改成真正的栈：进入 `${` 压栈，遇到配对的 `}` 弹栈回上一个模式。
 */
export function stripComments(src) {
  const out = [];
  let i = 0;
  const n = src.length;
  /** 模式栈：栈顶是当前状态。模板表达式里可以再套模板，所以必须是栈。 */
  const modes = ["code"];
  const top = () => modes[modes.length - 1];
  /** 每层 tplExpr 的花括号深度（与 modes 里该层一一对应） */
  const braceDepth = [];

  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    const mode = top();

    if (mode === "code" || mode === "tplExpr") {
      // 两种态的共同点：都在「代码」语义里（tplExpr 是模板里的代码片段）
      if (c === "/" && c2 === "/") { modes.push("line"); i += 2; continue; }
      if (c === "/" && c2 === "*") { modes.push("block"); i += 2; continue; }
      if (c === "'") { modes.push("sq"); out.push(c); i++; continue; }
      if (c === '"') { modes.push("dq"); out.push(c); i++; continue; }
      if (c === "\u0060") { modes.push("tpl"); out.push(c); i++; continue; }
      if (mode === "tplExpr") {
        if (c === "{") { braceDepth[braceDepth.length - 1] += 1; out.push(c); i++; continue; }
        if (c === "}") {
          // 弹回外层模板
          if (braceDepth[braceDepth.length - 1] === 0) {
            modes.pop();
            braceDepth.pop();
            out.push(c);
            i++;
            continue;
          }
          braceDepth[braceDepth.length - 1] -= 1;
          out.push(c); i++; continue;
        }
      }
      if (c === "/") {
        const prev = out.join("").trimEnd().slice(-1);
        if (prev === "" || /[\n(,=:[!&|?{};]/.test(prev)) { modes.push("regex"); out.push(c); i++; continue; }
      }
      out.push(c); i++; continue;
    }

    if (mode === "line") {
      if (c === "\n") { modes.pop(); out.push(c); }
      i++; continue;
    }

    if (mode === "block") {
      if (c === "*" && c2 === "/") { modes.pop(); i += 2; continue; }
      if (c === "\n") out.push("\n");   // 保留行号
      i++; continue;
    }

    if (mode === "sq" || mode === "dq") {
      out.push(c);
      if (c === "\\") { out.push(src[i + 1] ?? ""); i += 2; continue; }
      if ((mode === "sq" && c === "'") || (mode === "dq" && c === '"')) modes.pop();
      i++; continue;
    }

    if (mode === "tpl") {
      out.push(c);
      if (c === "\\") { out.push(src[i + 1] ?? ""); i += 2; continue; }
      if (c === "\u0060") { modes.pop(); i++; continue; }
      if (c === "$" && c2 === "{") { modes.push("tplExpr"); braceDepth.push(0); out.push("{"); i += 2; continue; }
      i++; continue;
    }

    if (mode === "regex") {
      out.push(c);
      if (c === "\\") { out.push(src[i + 1] ?? ""); i += 2; continue; }
      if (c === "/") { modes.pop(); i++; continue; }
      i++; continue;
    }

    out.push(c); i++;
  }
  return out.join("");
}

/**
 * 标签配平检查（只扫**模板字符串字面量内部**的 HTML，不扫注释、不扫正则）。
 *
 * ★ 为什么不能直接对整份源码数标签
 *   1. 注释里的字面量会干扰（G6 已处理）
 *   2. **正则字面量**里也有标签文本，例如
 *        /<textarea class="input" ...><\/textarea>/
 *      它的 `<textarea` 会被算成开标签 → lab.js 报 <textarea> 4/3 假违规
 *   3. 单行内 `<div>…</div>` 与多行混在一起时，纯计数也会失衡
 *
 * 所以改为：抽取所有模板字符串的内容，只在那里面做「栈式配对」。
 */
export function extractTemplateLiterals(src) {
  const out = [];
  let i = 0;
  const n = src.length;
  let mode = "code";
  let tplDepth = 0;
  let nestedDepth = 0;
  let buf = null;

  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];

    if (mode === "code") {
      if (c === "/" && c2 === "/") { mode = "line"; i += 2; continue; }
      if (c === "/" && c2 === "*") { mode = "block"; i += 2; continue; }
      if (c === "'") { mode = "sq"; i++; continue; }
      if (c === '"') { mode = "dq"; i++; continue; }
      if (c === "\u0060") { mode = "tpl"; buf = []; i++; continue; }
      if (c === "/") {
        const prev = out.length ? "" : "";
        void prev;
        mode = "regex"; i++; continue;
      }
      i++; continue;
    }
    if (mode === "line") { if (c === "\n") mode = "code"; i++; continue; }
    if (mode === "block") { if (c === "*" && c2 === "/") { mode = "code"; i += 2; continue; } i++; continue; }
    if (mode === "sq" || mode === "dq") {
      if (c === "\\") { i += 2; continue; }
      if ((mode === "sq" && c === "'") || (mode === "dq" && c === '"')) mode = "code";
      i++; continue;
    }
    if (mode === "regex") {
      if (c === "\\") { i += 2; continue; }
      if (c === "/") mode = "code";
      i++; continue;
    }
    if (mode === "tpl") {
      if (c === "\\") { buf.push(src[i + 1] ?? ""); i += 2; continue; }
      if (c === "\u0060") { out.push(buf.join("")); buf = null; mode = "code"; i++; continue; }
      if (c === "$" && c2 === "{") { tplDepth = 0; mode = "tplExpr"; buf.push(" "); i += 2; continue; }
      buf.push(c); i++; continue;
    }
    if (mode === "tplExpr") {
      if (c === "{") { tplDepth++; i++; continue; }
      if (c === "}") { if (tplDepth === 0) { mode = "tpl"; i++; continue; } tplDepth--; i++; continue; }
      if (c === "'") { mode = "sq"; i++; continue; }
      if (c === '"') { mode = "dq"; i++; continue; }
      if (c === "\u0060") {
        // ★ 嵌套模板（在 ${...} 里）：它属于外层结构，内容要**并进当前 buf**，
        //   不能新建 buf —— 否则内层的 </div> 会被当成「多余的闭合标签」。
        mode = "nestedTpl"; nestedDepth = 0; i++; continue;
      }
      i++; continue;
    }

    if (mode === "nestedTpl") {
      // 内层模板：内容原样并进 buf（包括它的 ${...} 里的代码，替换成空格）
      if (c === "\\") { buf.push(src[i + 1] ?? ""); i += 2; continue; }
      if (c === "\u0060" && nestedDepth === 0) { mode = "tplExpr"; i++; continue; }
      if (c === "$" && c2 === "{") { nestedDepth++; buf.push(" "); i += 2; continue; }
      if (c === "}" && nestedDepth > 0) { nestedDepth--; buf.push(" "); i++; continue; }
      buf.push(c); i++; continue;
    }
    i++;
  }
  return out;
}

/** 对单个模板字面量做栈式标签配对，返回失衡的标签 */
export function findUnbalancedTags(tpl, tags = ["div", "section", "details", "table", "tr", "td", "th", "summary", "textarea", "select", "label"]) {
  const VOID = new Set(["br", "hr", "img", "input", "meta", "link", "source", "area", "base", "col", "embed", "param", "track", "wbr"]);
  const stack = [];
  const bad = [];
  const re = /<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let m;
  while ((m = re.exec(tpl))) {
    const [, slash, tagRaw, , selfClose] = m;
    const tag = tagRaw.toLowerCase();
    if (VOID.has(tag) || selfClose) continue;
    if (!tags.includes(tag)) continue;
    if (!slash) stack.push(tag);
    else {
      const idx = stack.lastIndexOf(tag);
      if (idx < 0) bad.push(`多余的 </${tag}>`);
      else stack.splice(idx, 1);
    }
  }
  for (const t of stack) bad.push(`未闭合 <${t}>`);
  return bad;
}

/** 数模板字符串的顶层 DOM 节点（先剥 ${...}，再按标签配对） */
export function topLevelNodeCount(tpl) {
  let s = "", depth = 0;
  for (let i = 0; i < tpl.length; i++) {
    if (tpl[i] === "$" && tpl[i + 1] === "{") { depth++; i++; s += " "; continue; }
    if (tpl[i] === "}" && depth > 0) { depth--; s += " "; continue; }
    s += depth === 0 ? tpl[i] : " ";
  }
  const VOID = ["br", "hr", "img", "input", "meta", "link", "source", "area", "base", "col", "embed", "param", "track", "wbr"];
  const stack = [];
  let count = 0;
  const re = /<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>/g;
  let m;
  while ((m = re.exec(s))) {
    const [, slash, tag, , selfClose] = m;
    const t = tag.toLowerCase();
    if (VOID.includes(t) || selfClose) { if (!stack.length) count++; continue; }
    if (!slash) { if (!stack.length) count++; stack.push(t); }
    else stack.pop();
  }
  return count;
}
