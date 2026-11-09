// 从 CSS 中删除「所有类名都已无引用」的规则。
//
// coder2 三次尝试失败的根因是**按行号删**：一条规则可能是多选择器组
//   html[data-theme="light"] .panel, .stat-card, .settings-card { ... }
// 死的是 .settings-card，但删掉整条会连带删掉 .panel 的白底 → 浅色主题崩塌。
// 行号删还有第二个问题：删一条后后续所有行号漂移，第二次删就切到别的规则中间。
//
// 正确做法是按字符扫描出每条规则的 [选择器起止, 块起止]，拆开选择器列表，
// 只剔掉死选择器，列表空了才删规则。这样 .panel 活着就保留那条规则，
// 只是少了 .settings-card。
//
// 用法：node scripts/prune-dead-css.mjs [--write]
//   不带 --write 只报告；带 --write 就地改写。

import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, extname } from "node:path";

const CSS_PATH = "web/assets/styles.css";
const SCAN_ROOT = "web";
const WRITE = process.argv.includes("--write");

/* ── 1. 收集「活着的」类名 ─────────────────────────────────────── */

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    // vendors 里是第三方打包产物，其中的类名与本项目样式无关，会污染判定
    if (name === "vendors" || name === "node_modules") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if ([".js", ".mjs", ".html"].includes(extname(name))) out.push(p);
  }
  return out;
}

const sources = walk(SCAN_ROOT).map((f) => readFileSync(f, "utf8"));
const live = new Set();
const dynamicPrefixes = new Set();

for (const src of sources) {
  for (const m of src.matchAll(/class="([^"]*)"/g)) {
    for (const raw of m[1].split(/\s+/)) {
      if (!raw) continue;
      const interp = raw.indexOf("${");
      if (interp === -1) {
        if (/^[A-Za-z][\w-]*$/.test(raw)) live.add(raw);
      } else {
        // "tag tag-${tone}" —— 记下 "tag-" 前缀，整族保留
        const head = raw.slice(0, interp);
        if (head) dynamicPrefixes.add(head);
      }
    }
  }
  for (const m of src.matchAll(/class='([^']*)'/g)) {
    for (const raw of m[1].split(/\s+/)) if (raw && /^[A-Za-z][\w-]*$/.test(raw)) live.add(raw);
  }
  for (const m of src.matchAll(/classList\.(?:add|remove|toggle|contains)\(\s*["']([\w-]+)["']/g)) live.add(m[1]);
  for (const m of src.matchAll(/(?:querySelector|querySelectorAll|closest|matches)\(\s*["'`]\.([\w-]+)/g)) live.add(m[1]);
  for (const m of src.matchAll(/["'`](is-[\w-]+)["'`]/g)) live.add(m[1]);
}

function isLive(cls) {
  if (live.has(cls)) return true;
  for (const p of dynamicPrefixes) if (p && cls.startsWith(p)) return true;
  return false;
}

/* ── 2. 字符级解析：找出每条规则的边界 ─────────────────────────── */

const css = readFileSync(CSS_PATH, "utf8");

/**
 * 扫描 CSS，返回规则列表。
 * 每条规则记：选择器文本的字符区间、块体的字符区间、是否在 @media 内、@ 规则名。
 * 用字符区间而非行号，避免「删一条后行号漂移」。
 */
function parse(css) {
  const rules = [];
  const stack = []; // { type: 'block'|'atrule', name, bodyStart }
  let i = 0;
  let selStart = 0;

  while (i < css.length) {
    const ch = css[i];

    // 注释：跳过
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? css.length : end + 2;
      continue;
    }
    // 字符串：跳过（避免 url("a{b}") 误判）
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < css.length && css[i] !== q) {
        if (css[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }

    if (ch === "{") {
      const selector = css.slice(selStart, i);
      const trimmed = selector.trim();
      const isAt = trimmed.startsWith("@");
      // 找匹配的右括号
      let depth = 1;
      let j = i + 1;
      while (j < css.length && depth > 0) {
        const c = css[j];
        if (c === "/" && css[j + 1] === "*") {
          const e = css.indexOf("*/", j + 2);
          j = e === -1 ? css.length : e + 2;
          continue;
        }
        if (c === '"' || c === "'") {
          const q = c;
          j++;
          while (j < css.length && css[j] !== q) {
            if (css[j] === "\\") j++;
            j++;
          }
          j++;
          continue;
        }
        if (c === "{") depth++;
        else if (c === "}") depth--;
        j++;
      }
      const bodyEnd = j; // 右括号之后

      if (isAt) {
        const name = trimmed.split(/\s/)[0];
        const isContainer = /^@(media|supports|layer|container|scope)\b/.test(name);
        rules.push({ kind: "at", name, start: selStart, bodyStart: i, bodyEnd, container: isContainer });
        if (isContainer) {
          // 进入容器内部继续解析
          stack.push({ atEnd: bodyEnd });
          selStart = i + 1;
          i = i + 1;
          continue;
        }
        // 非容器 @ 规则（@font-face / @keyframes 帧外）整体跳过
        selStart = bodyEnd;
        i = bodyEnd;
        continue;
      }

      rules.push({ kind: "rule", selector: trimmed, start: selStart, bodyStart: i, bodyEnd });
      selStart = bodyEnd;
      i = bodyEnd;
      continue;
    }

    if (ch === "}") {
      // 容器块结束：弹出，重新开始收集选择器
      stack.pop();
      selStart = i + 1;
      i++;
      continue;
    }

    if (ch === ";") {
      // @import / @charset 等无块语句结束
      selStart = i + 1;
      i++;
      continue;
    }

    i++;
  }
  return rules;
}

const rules = parse(css);
const styleRules = rules.filter((r) => r.kind === "rule");

/* ── 3. 判定每条规则的每个选择器 ───────────────────────────────── */

const clsRe = /\.(-?[A-Za-z_][\w-]*)/g;

function splitSelectors(text) {
  const parts = [];
  let buf = "";
  let par = 0;
  for (const ch of text) {
    if (ch === "(" || ch === "[") par++;
    if (ch === ")" || ch === "]") par--;
    if (ch === "," && par === 0) { parts.push(buf); buf = ""; continue; }
    buf += ch;
  }
  parts.push(buf);
  return parts.map((s) => s.trim()).filter(Boolean);
}

/** 选择器是否「彻底无引用」 */
function isDeadSelector(sel) {
  // 伪元素/伪类容器（@keyframes 的 from/to/百分比）不是选择器
  if (/^(from|to|\d+%)$/.test(sel)) return false;
  // :root 等无类名的规则永远保留
  const classes = [...sel.matchAll(clsRe)].map((m) => m[1]);
  if (classes.length === 0) return false;
  return classes.every((c) => !isLive(c));
}

const edits = []; // { from, to, text }

/** 拆分「空白+注释」与「真正的选择器文本」 */
function splitLeadingComments(selRaw) {
  let i = 0;
  while (i < selRaw.length) {
    if (/\s/.test(selRaw[i])) { i++; continue; }
    if (selRaw[i] === "/" && selRaw[i + 1] === "*") {
      const end = selRaw.indexOf("*/", i + 2);
      i = end === -1 ? selRaw.length : end + 2;
      continue;
    }
    break;
  }
  return { prefix: selRaw.slice(0, i), selector: selRaw.slice(i) };
}

for (const rule of styleRules) {
  const selRaw = css.slice(rule.start, rule.bodyStart);
  const { prefix, selector } = splitLeadingComments(selRaw);
  const sels = splitSelectors(selector);
  const dead = sels.filter(isDeadSelector);
  const alive = sels.filter((s) => !isDeadSelector(s));

  if (dead.length === 0) continue;

  // 缩进沿用原选择器首行的
  const indent = (selector.match(/^\s*/) || [""])[0];

  if (alive.length === 0) {
    // 整条删（含它上方的注释与空白，那些是专门写给这条规则的）
    edits.push({ from: rule.start, to: rule.bodyEnd, text: "", kind: "remove", dead });
  } else {
    // 只保留活选择器。注释原样留在前面 —— 它描述的是整个规则，不是单个选择器。
    const rebuilt = `${prefix}${indent}${alive.join(`,\n${indent}`)} `;
    edits.push({ from: rule.start, to: rule.bodyStart, text: rebuilt, kind: "prune", dead, alive });
  }
}

/* ── 4. 应用（从后往前，避免偏移） ─────────────────────────────── */

edits.sort((a, b) => b.from - a.from);
let out = css;
for (const e of edits) {
  out = out.slice(0, e.from) + e.text + out.slice(e.to);
}

/* ── 5. 报告 ───────────────────────────────────────────────────── */

const nRemove = edits.filter((e) => e.kind === "remove").length;
const nPrune = edits.filter((e) => e.kind === "prune").length;

console.log(`规则总数         ${styleRules.length}（另 ${rules.length - styleRules.length} 条 @ 规则）`);
console.log(`  整条可删       ${nRemove}`);
console.log(`  只删部分选择器  ${nPrune}`);
console.log(`  保留           ${styleRules.length - nRemove - nPrune}`);
console.log(`活动类名         ${live.size}（另 ${dynamicPrefixes.size} 个动态前缀族）`);
console.log(`字节             ${css.length} → ${out.length}`);

if (nPrune > 0) {
  console.log("\n部分裁剪（这些是多选择器组，删错就会像 v1 那样浅色主题崩）：");
  for (const e of edits.filter((x) => x.kind === "prune").slice(0, 8)) {
    console.log(`  删 [${e.dead.join(" | ").slice(0, 70)}]`);
    console.log(`   留 [${e.alive.join(" | ").slice(0, 70)}]`);
  }
}

if (WRITE) {
  writeFileSync(CSS_PATH, out, "utf8");
  console.log(`\n已写入 ${CSS_PATH}`);
} else {
  console.log("\n（预演模式，未写入。加 --write 应用）");
}
