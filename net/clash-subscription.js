import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Clash 订阅 YAML 解析（零依赖）。
 *
 * ── 为什么自己写解析器，而不是引 yaml 库 ────────────────────
 * 订阅里的 `proxies:` 段是**结构极其规整**的 Clash 配置子集：每项以 `  - ` 起头，
 * 键值都是 `key: value`，嵌套只有一层（reality-opts / ws-opts / headers 等）。
 * 为这点语法引一个完整 YAML 解析器（含锚点/多文档/流式样式）不值得，而且
 * 订阅常带 BOM/CRLF/注释，通用库反而更容易在边缘处给出意外结果。
 *
 * ── 本解析器的边界（刻意保守）────────────────────────────────
 *   · 只解析 `proxies:` 段；proxy-groups / rules / 其它段一律忽略
 *   · 支持嵌套一层（缩进 4 空格的子键），再深不支持（Clash 订阅没有）
 *   · 值去引号；`{...}` 流式映射按顶层逗号切成键值对（reality-opts 就是这种）
 *   · 解析不出来的行**跳过并记录警告**，绝不让一行坏数据毁掉整份订阅
 *   · **不校验协议字段完整性** —— 那是 mihomo 的事；我们只负责搬运
 *     （漏字段导致节点连不上时会由连通性测试显形，而不是这里假装能判断）
 */

/** 去掉行尾注释 —— 只在引号外遇到的 ` #` 才算注释（节点名里带 # 很常见）。 */
function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) return line.slice(0, i);
    }
  }
  return line;
}

/** 去值两端引号（单/双都去；不做转义还原 —— 节点名里极少有转义引号）。 */
function unquote(raw) {
  const text = String(raw ?? "").trim();
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return text.slice(1, -1);
    }
  }
  return text;
}

/** 标量类型推断：true/false/null/数字/字符串。 */
function scalar(raw) {
  const text = unquote(raw);
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "null" || text === "~") return null;
  if (/^-?\d+$/.test(text)) return Number(text);
  if (/^-?\d+\.\d+$/.test(text)) return Number(text);
  return text;
}

/** 流式映射 `{ a: 'b', c: 1 }` → 对象。只切顶层逗号（引号内不算）。 */
export function parseInlineMap(text) {
  const inner = String(text || "").trim().replace(/^\{/, "").replace(/\}$/, "");
  const out = {};
  const parts = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  for (const ch of inner) {
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    if (ch === "," && !inSingle && !inDouble) {
      parts.push(buf);
      buf = "";
    } else buf += ch;
  }
  if (buf.trim()) parts.push(buf);
  for (const part of parts) {
    const idx = part.indexOf(":");
    if (idx <= 0) continue;
    const key = unquote(part.slice(0, idx)).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    out[key] = value.startsWith("{") ? parseInlineMap(value) : scalar(value);
  }
  return out;
}

/** 数组项 `- a` / `[a, b]` → 数组 */
function parseArrayInline(raw) {
  const text = String(raw || "").trim();
  if (!text.startsWith("[")) return null;
  const inner = text.replace(/^\[/, "").replace(/\]$/, "");
  if (!inner.trim()) return [];
  const out = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  for (const ch of inner) {
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    if (ch === "," && !inSingle && !inDouble) {
      out.push(scalar(buf));
      buf = "";
    } else buf += ch;
  }
  if (buf.trim()) out.push(scalar(buf));
  return out;
}

/**
 * 解析整份 Clash YAML 里的 `proxies:` 数组。
 *
 * @returns {{ proxies: Array<object>, warnings: string[] }}
 */
export function parseClashProxies(yamlText) {
  const text = String(yamlText || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const warnings = [];

  // 定位 proxies: 段（到下一个顶层键为止）
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^proxies:\s*$/.test(lines[i]) || /^proxies:\s*\[/.test(lines[i])) {
      start = i;
      break;
    }
  }
  if (start < 0) return { proxies: [], warnings: ["没有找到 proxies: 段"] };

  // 顶层键 = 行首无缩进的 `xxx:`
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^[A-Za-z_][\w-]*:\s*/.test(lines[i])) {
      end = i;
      break;
    }
  }

  const block = lines.slice(start + 1, end);
  const proxies = [];
  let current = null;
  let currentIndent = 0;

  const flush = () => {
    if (!current) return;
    if (!current.name) {
      warnings.push(`第 ${current.__line} 行起的节点缺少 name，已跳过`);
    } else if (!current.type) {
      warnings.push(`节点「${current.name}」缺少 type，已跳过`);
    } else {
      // 剔除全部内部记账字段（__line / __children / __lastKey）——
      // 它们绝不能漏进节点对象：这些键会被原样写进 mihomo 配置，
      // mihomo 遇到未知键会拒绝整个配置（`unknown field __lastKey`）。
      const { __line, __children, __lastKey, ...rest } = current;
      // 子对象（reality-opts 等）合并回主对象
      for (const [k, v] of Object.entries(__children || {})) {
        if (v && typeof v === "object" && !Array.isArray(v)) rest[k] = { ...(rest[k] || {}), ...v };
      }
      proxies.push(rest);
    }
    current = null;
  };

  for (let i = 0; i < block.length; i += 1) {
    const rawLine = block[i];
    if (!rawLine.trim()) continue;
    const noComment = stripComment(rawLine);
    if (!noComment.trim()) continue;

    const indent = noComment.length - noComment.trimStart().length;
    const trimmed = noComment.trim();

    // 新节点：`- name: xxx` 或 `-` 起头
    if (trimmed.startsWith("- ")) {
      flush();
      // 内部记账字段用 defineProperty 设成**不可枚举**：这样即便后续逻辑
      // 忘了剔除，也不会漏进 proxies（漏进去会让 mihomo 拒绝整份配置）。
      current = {};
      Object.defineProperty(current, "__line", { value: start + 2 + i, enumerable: false, writable: true });
      Object.defineProperty(current, "__children", { value: {}, enumerable: false, writable: true });
      Object.defineProperty(current, "__lastKey", { value: null, enumerable: false, writable: true });
      currentIndent = indent;
      const restLine = trimmed.slice(2).trim();
      if (restLine) assignKeyValue(current, restLine, warnings);
      continue;
    }

    if (!current) continue;

    // 子层级（缩进 > currentIndent+2）：属于某个嵌套键
    if (indent > currentIndent + 2) {
      const parent = current.__lastKey;
      if (!parent) continue;
      if (!current.__children[parent]) current.__children[parent] = {};
      assignKeyValue(current.__children[parent], trimmed, warnings);
      continue;
    }

    assignKeyValue(current, trimmed, warnings);
  }
  flush();

  return { proxies, warnings };
}

/** 给目标对象赋一个 `key: value`；处理流式映射与数组。 */
function assignKeyValue(target, line, warnings) {
  const idx = line.indexOf(":");
  if (idx <= 0) {
    warnings.push(`无法解析的行：${line.slice(0, 80)}`);
    return;
  }
  const key = unquote(line.slice(0, idx)).trim();
  const rawValue = line.slice(idx + 1).trim();
  if (!key) return;

  if (key in target && key !== "__lastKey" && key !== "__children" && key !== "__line") {
    warnings.push(`重复键 ${key}（后者覆盖前者）`);
  }

  if (rawValue === "") {
    // 可能是嵌套块的开头
    if (target.__children) target.__lastKey = key;
    else target[key] = {};
    return;
  }
  if (rawValue.startsWith("{")) target[key] = parseInlineMap(rawValue);
  else {
    const arr = parseArrayInline(rawValue);
    target[key] = arr !== null ? arr : scalar(rawValue);
  }
  if (target.__children) target.__lastKey = key;
}

/**
 * 节点 → 稳定的中继标识（用于生成 relay 名字/端口）。
 *
 * 用 **name 的规范化结果**而不是下标：订阅更新后节点顺序可能变，用下标会让
 * 「中继 X」悄悄换成另一个节点（出口 IP 静默变更，排查噩梦）。
 */
export function nodeSlug(node) {
  const base = String(node?.name || node?.server || "node")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30);
  return base || "node";
}

/** 节点摘要（给面板展示：协议/服务器/端口，不泄露 uuid 等凭据）。 */
export function describeNode(node) {
  const tls = node?.tls === true || Boolean(node?.["reality-opts"]);
  return {
    name: String(node?.name || ""),
    type: String(node?.type || ""),
    server: String(node?.server || ""),
    port: Number(node?.port) || 0,
    tls,
    reality: Boolean(node?.["reality-opts"]),
    network: String(node?.network || "tcp"),
    flow: String(node?.flow || ""),
  };
}

/**
 * 把用户粘贴的「单节点 YAML 片段」正规化成可被 parseClashProxies 解析的文本。
 *
 * ── 为什么单独抽成函数 ──────────────────────────────────────
 * 这段缩进处理容易写错，且错了以后报错信息很迷惑（「缺少 type」其实是缩进被
 * 拆行了）。抽出来是为了可测：见 tests/unit/clash-subscription.test.js。
 *
 * 输入允许三种形态，都要归一成「一个节点」：
 *   1. 裸键值（无 `-`）：`name: x
  type: ss
  ...`
 *   2. 首行带 `-`：`- name: x
  type: ss
  ...`
 *   3. 已经带 `proxies:` 段头（剥掉段头）
 * 输出统一为：
 *   proxies:
 *     - name: x
 *       type: ss
 *
 * @returns {string} 可直接交给 parseClashProxies 的文本；空输入返回 ""
 */
export function wrapSingleNodeYaml(fragment) {
  const raw = String(fragment ?? "").trim().replace(/^proxies:\s*/i, "");
  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return "";
  const first = lines[0].replace(/^-\s*/, "");
  const rest = lines.slice(1).map((l) => `    ${l.replace(/^-\s*/, "")}`);
  return ["proxies:", `  - ${first}`, ...rest].join("\n");
}
