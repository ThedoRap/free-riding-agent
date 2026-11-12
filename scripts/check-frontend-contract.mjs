#!/usr/bin/env node
/**
 * 前端契约校验：把 tests/*.test.js 里「读 web/ 源码 + 正则断言」的契约抽出来，
 * 对当前 web/ 源码逐条校验。
 *
 * ── 为什么要这个（task-15 阶段 1a 前置）
 * 418 个测试里有 12 个会 readFileSync 读 web/ 下的文件，用正则断言某些具体字符串
 * 必须存在（或必须不存在）。前端全面重写时，这些是「不能忘的契约」。
 * 靠人肉对照必然漏，所以做成脚本，每改一个文件就跑一次。
 *
 * ── 关键设计 1：正则从测试文件里解析，不复制
 * 如果脚本里写一份正则副本，测试改了脚本不会跟着改，就会出现「两份真相」。
 *
 * ── 关键设计 2：变量绑定按位置解析（修掉的第一个 bug）
 * 同一个测试文件里常见这种写法：
 *     const src = read("gateway/trae.js");
 *     assert.match(src, /function applyTraeIdentity\(/);
 *     ...
 *     const src = read("web/js/pages/accounts.js");   ← 同名变量，后者覆盖
 *     assert.match(src, /defs.sort/);
 * 如果只保留「最后一次绑定」，前面的断言会被错配到 accounts.js 上 ——
 * 我第一次跑就得到 11 条假失败。所以这里记录每次绑定**所在的位置**，
 * 解析 assert 时取「该位置之前、最近一次绑定」。
 *
 * ── 关键设计 3：动态值不猜，标 SKIP（修掉的第二个 bug）
 *     consoleSrc.includes(`"${status}"`)   ← status 是循环变量
 * 静态解析无法知道 ${status} 会变成什么，硬转义会得到永不匹配的正则 →
 * 假失败。这种情况标 SKIP 并在汇总里如实报「N 条无法静态校验」。
 *
 * ── 关键设计 4：动态值用白名单逐个值校验（修掉的第三个 bug）
 * 上一步只是「不报假失败」，但那 3 个状态字符串**是真契约**：
 * console-pages.js 漏掉任何一个，用户会看到「配置异常」色。停在 SKIP 等于没检。
 * 所以加 KNOWN_DYNAMIC 白名单：把测试里那个循环的字面量数组照抄过来，
 * 逐值用 includes() 校验。SKIP 因此归零。
 *
 * ⚠ 白名单和测试里的数组会不同步 —— 这是已知的、可接受的代价：
 * 如果测试改了数组，这里会漏检（但不会假失败）。所以白名单每条都注明
 * 「抄自 tests/xxx.test.js 的哪个变量」，改测试时能顺着找到这里。
 *
 * ── 用法
 *   node scripts/check-frontend-contract.mjs
 *   node scripts/check-frontend-contract.mjs --verbose
 *   node scripts/check-frontend-contract.mjs --json
 *
 * ── 退出码
 *   0 = 无 FAIL（SKIP 不计失败）
 *   1 = 有 FAIL 或文件缺失
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// ⚠ Windows 上 `new URL(...).pathname` 会给出百分号编码路径（中文目录变成 %E7%99%BD…），
// 必须用 fileURLToPath。这是「用错度量对象」的又一个变体：
// pathname 返回的是 URL 编码串，不是文件系统路径。
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TESTS_DIR = join(ROOT, "tests");

/**
 * 动态值的显式白名单。
 *
 * ── 为什么需要它
 * 测试里用循环变量断言字符串时（`includes(`"${status}"`)`），静态解析无法
 * 得到具体值。停在 SKIP 等于「知道有契约但没检」，所以这里把循环的字面量
 * 数组照抄过来，逐值校验。
 *
 * ── 每条的 values 从哪来（改测试时顺着这里找）
 *   zcode-borrow.test.js:87
 *     for (const status of ["quota-exhausted", "inactive", "unconfirmed"]) {
 *       assert.ok(consoleSrc.includes(`"${status}"`), …)
 * 语义：console-pages.js 必须认识这三个状态，否则界面显示成「配置异常」色。
 *
 * ── 为什么没有 "${p}" 那条
 * 那是 zcode-plans.test.js:87 的 `poller.includes(`"${p}"`)`，其中 poller 读的是
 * server/services/login-poller.js —— **后端文件，不是前端契约**，本脚本不管。
 * （第一版把它也记成 SKIP，虚增了 SKIP 数量；见 collectContracts 里的注释。）
 */
const KNOWN_DYNAMIC = [
  {
    source: "zcode-borrow.test.js:87",
    // ★ C4 批 4：console-pages.js 已拆成 console-utils.js + 三个独立页。
    //   状态分组口径唯一来源是 console-utils.js 的 statusGroup()。
    webFile: "web/js/console-utils.js",
    // 断言形态是 includes(`"${status}"`)，即「文件里出现 "值"（带双引号）」
    wrap: (v) => `"${v}"`,
    values: ["quota-exhausted", "inactive", "unconfirmed"],
    note: "三个任务状态必须被 console-utils.js 的 statusGroup 认识，否则显示成「配置异常」色",
  },
];

/**
 * ══════════════════════════════════════════════════════════════
 * 契约基线 —— 显式声明，不从「上次跑的值」推断。
 * ══════════════════════════════════════════════════════════════
 *
 * ── 为什么写死在脚本里，不从文件读
 * 如果从文件读，「删测试 + 改基线文件」可以一次做完 → 契约变少不会暴露。
 * 写死在脚本里，契约减少时必须改这个常量 → **这个动作本身是「有人要看一眼」的门槛**。
 *
 * ── 什么时候更新
 * 契约正常增长时（新增测试断言、或产品侧新增契约）→ 手动改这里的数字，
 * commit message 写明「契约 49 → N」，并说明为什么增长。
 *
 * ── 为什么用 Object.freeze
 * 防止运行时被改（有人可能写 BASELINE.parsed = 30 让检查通过）。
 *
 * ── 三个判据（全部在 run() 里执行）
 *  A  parsed < BASELINE.parsed → exit 1「解析数下降」+ 列出缺失的契约
 *  B  passed < BASELINE.passed → exit 1「通过数下降」+ 列出失败的契约
 *  C  parsed !== passed        → 打印不一致（不 exit 1，只警告）
 *     ★ C 的理由：契约增长了但新契约失败 → 应该被看到，
 *       不该因为「总数都 ≥ 基线」而静默。
 * ══════════════════════════════════════════════════════════════
 */
const BASELINE = Object.freeze({
  parsed: 52,     // tests/*.test.js 里解析到的前端契约总数
  passed: 52,     // 其中通过的条数
});

const argv = process.argv.slice(2);
const VERBOSE = argv.includes("--verbose") || argv.includes("-v");
const JSON_OUT = argv.includes("--json");

// ════════════════════════════════════════════════════════════
// 一、文件变量绑定（带位置）
// ════════════════════════════════════════════════════════════

/**
 * 扫描测试源码，收集所有 `const X = <read …>` 绑定。
 * 返回 [{ name, path, idx }]，idx 是绑定声明在源码中的字符位置。
 * 只收 `web/` 下的路径（其他文件（gateway/server/store）不是前端契约）。
 */
function collectBindings(src) {
  const out = [];

  // const X = readFileSync(new URL("../<path>", import.meta.url)…)
  const reA = /const\s+([A-Za-z_$][\w$]*)\s*=\s*readFileSync\s*\(\s*new URL\s*\(\s*"([^"]+)"\s*,\s*import\.meta\.url\s*\)/g;
  for (const m of src.matchAll(reA)) {
    const p = m[2].replace(/^\.\.\//, "");
    if (p.startsWith("web/")) out.push({ name: m[1], path: p, idx: m.index });
  }

  // const X = read("<path>")   （read = helper）
  const reB = /const\s+([A-Za-z_$][\w$]*)\s*=\s*read\s*\(\s*"([^"]+)"\s*\)/g;
  for (const m of src.matchAll(reB)) {
    if (m[2].startsWith("web/")) out.push({ name: m[1], path: m[2], idx: m.index });
  }

  // const X = readFileSync(join(root, "<path>"))
  const reC = /const\s+([A-Za-z_$][\w$]*)\s*=\s*readFileSync\s*\(\s*join\s*\(\s*root\s*,\s*"([^"]+)"\s*\)/g;
  for (const m of src.matchAll(reC)) {
    if (m[2].startsWith("web/")) out.push({ name: m[1], path: m[2], idx: m.index });
  }

  // ★ C4 批 4 新增：变量名不叫 readFileSync 的等价写法
  //   const X = loadFile(new URL("../<path>", import.meta.url)…)
  const reD = /const\s+([A-Za-z_$][\w$]*)\s*=\s*(?!readFileSync\b)[A-Za-z_$][\w$]*\s*\(\s*new URL\s*\(\s*"([^"]+)"\s*,\s*import\.meta\.url\s*\)/g;
  for (const m of src.matchAll(reD)) {
    const p = m[2].replace(/^\.\.\//, "");
    if (p.startsWith("web/")) out.push({ name: m[1], path: p, idx: m.index });
  }

  return out.sort((a, b) => a.idx - b.idx);
}

/** 取「在 atIdx 之前最近一次」对该变量的 web 绑定；没有则 null。 */
function resolveBinding(bindings, name, atIdx) {
  let hit = null;
  for (const b of bindings) {
    if (b.name !== name) continue;
    if (b.idx > atIdx) break;
    hit = b;
  }
  return hit;
}

// ════════════════════════════════════════════════════════════
// 二、轻量 tokenizer：把 assert.*(...) 的实参按顶层逗号切开
// ════════════════════════════════════════════════════════════

const isSpace = (c) => c === " " || c === "\n" || c === "\t" || c === "\r";

function splitArgs(src, startIdx) {
  const args = [];
  let depth = 0;
  let cur = "";
  let i = startIdx;
  let prev = "(";

  while (i < src.length) {
    const c = src[i];

    // 字符串 / 模板字面量
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      cur += c; i++;
      while (i < src.length) {
        const d = src[i];
        cur += d;
        if (d === "\\") { cur += src[i + 1] ?? ""; i += 2; continue; }
        if (d === q) { i++; break; }
        i++;
      }
      prev = q;
      continue;
    }

    // 正则字面量（前面是运算符/括号/逗号 => 是正则而非除号）
    if (c === "/" && /[(!&|?:=,+*<>[{-]/.test(prev)) {
      cur += c; i++;
      let inClass = false;
      while (i < src.length) {
        const d = src[i];
        cur += d;
        if (d === "\\") { cur += src[i + 1] ?? ""; i += 2; continue; }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) { i++; break; }
        i++;
      }
      while (i < src.length && /[a-z]/.test(src[i])) { cur += src[i]; i++; }
      prev = "/";
      continue;
    }

    if (c === "(" || c === "[" || c === "{") { depth++; cur += c; i++; prev = c; continue; }
    if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) { args.push(cur.trim()); return { args, endIdx: i }; }
      depth--; cur += c; i++; prev = c; continue;
    }
    if (c === "," && depth === 0) { args.push(cur.trim()); cur = ""; i++; prev = ","; continue; }

    cur += c;
    if (!isSpace(c)) prev = c;
    i++;
  }
  args.push(cur.trim());
  return { args, endIdx: i };
}

/** 解析 `/<src>/<flags>` 字面量。 */
function parseLiteral(text, start = 0) {
  if (text[start] !== "/") return null;
  let i = start + 1;
  let inClass = false;
  let src = "";
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") { src += c + (text[i + 1] ?? ""); i += 2; continue; }
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      i++;
      let flags = "";
      while (i < text.length && /[a-z]/.test(text[i])) { flags += text[i]; i++; }
      return { source: src, flags, endIdx: i };
    }
    src += c;
    i++;
  }
  return null;
}

/**
 * 解析一个断言表达式，得到 { source, flags, negative, testedVar, skipReason }。
 * 无法静态确定时返回 skipReason（例如模板里含 ${}）。
 */
function parseAssertExpr(expr) {
  if (!expr) return null;

  // 纯正则
  if (expr.startsWith("/")) {
    const lit = parseLiteral(expr, 0);
    if (lit && lit.endIdx === expr.length) {
      return { source: lit.source, flags: lit.flags, negative: false, testedVar: null };
    }
  }

  // /re/flags.test(VAR)  可带前导 !
  const re = /^(!)?\s*(\/(?:[^/\\]|\\.|\[[^\]]*\])*\/[a-z]*)\s*\.test\s*\(\s*([A-Za-z_$][\w$]*)\s*\)$/.exec(expr);
  if (re) {
    const lit = parseLiteral(re[2], 0);
    if (!lit) return null;
    return { source: lit.source, flags: lit.flags, negative: !!re[1], testedVar: re[3] };
  }

  // VAR.includes("…") 或 VAR.includes(`…`)
  const inc = /^([A-Za-z_$][\w$]*)\s*\.includes\s*\(\s*(?:"([^"]*)"|`([^`]*)`)\s*\)$/.exec(expr);
  if (inc) {
    const raw = inc[2] !== undefined ? inc[2] : inc[3];
    // 含 ${…} 说明是动态值 → 静态不可校验。
    // ⚠ 必须带上 testedVar，否则上层 `if (!info.testedVar) continue;` 会把它当
    //   「不是变量断言」直接丢掉 —— 那样这条契约会**静默消失**，看起来很绿其实漏了。
    //   （我在自查时踩到过：33/33 PASS 但这条根本没进统计。）
    if (/\$\{/.test(raw)) {
      return { testedVar: inc[1], skipReason: `includes() 的实参含模板插值（动态值），静态不可校验：${raw.slice(0, 60)}` };
    }
    const esc = raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return { source: esc, flags: "", negative: false, testedVar: inc[1] };
  }

  return null;
}

// ════════════════════════════════════════════════════════════
// 三、收集契约
// ════════════════════════════════════════════════════════════

/** 字符偏移 → 行号（1-based）。报错里用「文件:行」标识契约，人能对照。 */
function lineAt(src, idx) {
  let n = 1;
  for (let i = 0; i < idx && i < src.length; i++) if (src[i] === "\n") n++;
  return n;
}

/** 契约的稳定标识：文件:行 + 正则 + 方向 */
function contractId(c) {
  return `${c.file}:${c.line ?? "?"}  ${c.negative ? "不应匹配" : "应匹配"} ${c.regex ?? "?"}`;
}

function collectContracts() {
  const contracts = [];
  const files = readdirSync(TESTS_DIR).filter((f) => f.endsWith(".test.js"));

  for (const file of files) {
    const src = readFileSync(join(TESTS_DIR, file), "utf8").replace(/\r\n/g, "\n");
    const bindings = collectBindings(src);
    if (!bindings.length) continue;

    const calls = ["assert.match", "assert.doesNotMatch", "assert.ok"];
    for (const call of calls) {
      let from = 0;
      while (true) {
        const idx = src.indexOf(`${call}(`, from);
        if (idx < 0) break;
        from = idx + call.length + 1;

        const { args } = splitArgs(src, idx + call.length + 1);
        if (!args.length) continue;

        let testedVar = null;
        let info = null;

        if (call === "assert.match" || call === "assert.doesNotMatch") {
          testedVar = args[0];
          info = parseAssertExpr(args[1]);
          if (!info) continue;
          if (call === "assert.doesNotMatch") info.negative = true;
        } else {
          // assert.ok(...)
          info = parseAssertExpr(args[0]);
          if (!info) continue;
          if (!info.testedVar) continue;   // 形如 assert.ok(at > 0)
          testedVar = info.testedVar;
          // assert.ok(!/re/.test(X)) → negative 已由 parseAssertExpr 解析
        }

        if (info.skipReason) {
          // ⚠ 顺序很重要：先确认「这个变量是不是 web 文件」，再记 SKIP。
          // 反过来会怎样：zcode-plans.test.js 里 `poller` 读的是
          //   server/services/login-poller.js —— 那是后端文件，不是前端契约。
          // 但我第一版在这里无条件 push SKIP（path: null），于是它被算成
          // 「一条无法静态校验的前端契约」，虚增了 SKIP 数量。
          // 正确做法：解析不到 web 绑定就直接忽略，连 SKIP 都不记。
          const bindingSkip = resolveBinding(bindings, info.testedVar, idx);
          if (!bindingSkip) continue;
          contracts.push({
            file, at: idx, line: lineAt(src, idx), path: bindingSkip.path, varName: info.testedVar,
            status: "SKIP", detail: info.skipReason, regex: "（动态，见白名单）", negative: false,
          });
          continue;
        }

        const binding = resolveBinding(bindings, testedVar, idx);
        if (!binding) continue;   // 该位置的变量不是 web 文件 → 不是前端契约

        contracts.push({
          file, at: idx, line: lineAt(src, idx), path: binding.path, varName: testedVar,
          regex: `/${info.source}/${info.flags}`,
          source: info.source, flags: info.flags, negative: info.negative,
        });
      }
    }
  }

  // 去重（同一 file+path+regex+negative 可能被多次捕获）
  const uniq = [];
  const seen = new Set();
  for (const c of contracts) {
    const key = `${c.file}|${c.path}|${c.regex}|${c.negative}|${c.status}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniq.push(c);
  }
  return uniq;
}

// ════════════════════════════════════════════════════════════
// 四、执行
// ════════════════════════════════════════════════════════════

function run() {
  // ── 本仓库不跟踪 tests/（见 .gitignore 的「永久排除：测试文件与测试产物」）
  // 所以新克隆的仓库里没有 tests/，这个脚本无法工作。
  // 不把它当成错误：打印一条说明并按 0 退出，否则 `npm run check` 在新克隆上必然红。
  // 本地开发时 tests/ 一定在，脚本才是有效的护栏。
  if (!existsSync(TESTS_DIR)) {
    console.log("前端契约校验：tests/ 目录不存在 —— 本仓库不跟踪测试源码，跳过。");
    console.log("（这个脚本是本地开发护栏：重写前端时每改一个文件跑一次，确认 33 条契约没断。）");
    process.exit(0);
  }

  const contracts = collectContracts();

  // ── 把白名单里的动态值展开成普通契约（逐值校验），并移除同一文件的 SKIP
  const whitelisted = [];
  for (const w of KNOWN_DYNAMIC) {
    for (const v of w.values) {
      const needle = w.wrap(v);
      whitelisted.push({
        file: w.source,
        path: w.webFile,
        varName: "(白名单)",
        regex: `"${needle}"（字面量 contains）`,
        kind: "contains",       // 用 includes 而不是 RegExp，避免转义问题
        needle,
        negative: false,
        status: undefined,
        detail: w.note,
      });
    }
  }
  // 白名单覆盖了某文件的动态断言后，该文件的 SKIP 不再展示（已变成真检查）
  const whitelistedFiles = new Set(KNOWN_DYNAMIC.map((w) => w.webFile));
  const skipped = contracts.filter((c) => c.status === "SKIP" && !whitelistedFiles.has(c.path));
  const normal = contracts.filter((c) => c.status !== "SKIP");

  const results = [];
  const cache = new Map();

  const readWeb = (path) => {
    if (!cache.has(path)) {
      const abs = join(ROOT, path);
      cache.set(path, existsSync(abs) ? readFileSync(abs, "utf8").replace(/\r\n/g, "\n") : null);
    }
    return cache.get(path);
  };

  // ① 常规契约（正则）
  for (const c of normal) {
    const abs = join(ROOT, c.path);
    if (!existsSync(abs)) {
      results.push({ ...c, status: "MISSING_FILE", detail: `文件不存在: ${c.path}` });
      continue;
    }
    const content = readWeb(c.path);

    let re;
    try { re = new RegExp(c.source, c.flags); } catch (e) {
      results.push({ ...c, status: "BAD_REGEX", detail: `RegExp 构造失败: ${e.message}` });
      continue;
    }

    const matched = re.test(content);
    const ok = c.negative ? !matched : matched;

    results.push({
      ...c,
      status: ok ? "PASS" : "FAIL",
      detail: ok
        ? (c.negative ? "（反向）源码中确实没有" : "源码中存在")
        : (c.negative ? "源码中出现了不该出现的写法" : "源码中缺少该字符串"),
    });
  }

  // ② 白名单展开的逐值契约（contains）
  for (const c of whitelisted) {
    const content = readWeb(c.path);
    if (content === null) {
      results.push({ ...c, status: "MISSING_FILE", detail: `文件不存在: ${c.path}` });
      continue;
    }
    const ok = content.includes(c.needle);
    results.push({
      ...c,
      status: ok ? "PASS" : "FAIL",
      detail: ok ? "源码中存在" : `源码中缺少 ${c.needle}`,
    });
  }

  // ③ 未被白名单覆盖的 SKIP（保留展示，需人工确认）
  for (const c of skipped) results.push(c);


  const parsed = results.length;                                   // 解析到的契约总数
  const pass = results.filter((r) => r.status === "PASS").length;
  const fail = results.filter((r) => r.status === "FAIL").length;
  const skip = results.filter((r) => r.status === "SKIP").length;
  const broken = results.filter((r) => r.status === "MISSING_FILE" || r.status === "BAD_REGEX").length;

  // ════════════════════════════════════════════════════════════
  // 基线自检（三条判据）
  // ════════════════════════════════════════════════════════════
  const baselineProblems = [];

  // 判据 A：解析数不能少于基线
  if (parsed < BASELINE.parsed) {
    const missing = parsed;   // 具体缺哪条无法直接知道（少了解析结果本身就缺了信息）
    baselineProblems.push({
      type: "解析数下降",
      detail: `基线 ${BASELINE.parsed} 条 → 当前 ${parsed} 条（少 ${BASELINE.parsed - parsed} 条）`,
      hint: "两种原因：\n" +
        "        ① 测试文件被删/改（tests/ 不跟踪，本地可能是误删）\n" +
        "        ② 解析正则写坏（collectContracts 认不出新写法）\n" +
        "        若确认是「契约真的减少了」（产品功能下线导致测试删除），\n" +
        "        需要**手动改 BASELINE 常量**并写进 commit message —— 这个动作本身是门槛。\n" +
        "        当前解析到的契约：" + results.map((r) => "\n          " + contractId(r)).join(""),
    });
  }

  // 判据 B：通过数不能少于基线
  if (pass < BASELINE.passed) {
    const failed = results.filter((r) => r.status !== "PASS" && r.status !== "SKIP");
    baselineProblems.push({
      type: "通过数下降",
      detail: `基线 ${BASELINE.passed} 条 → 当前 ${pass} 条（少 ${BASELINE.passed - pass} 条）`,
      hint: "未通过的契约：\n" +
        failed.map((r) => `          [${r.status}] ${contractId(r)}  ← ${r.detail}`).join("\n"),
    });
  }

  // 判据 C：解析数 ≠ 通过数 → 有契约解析到但没通过（即使总数都 ≥ 基线也要看到）
  const inconsistent = parsed !== pass && pass >= BASELINE.passed && parsed >= BASELINE.parsed;

  if (JSON_OUT) {
    console.log(JSON.stringify({
      baseline: { parsed: BASELINE.parsed, passed: BASELINE.passed },
      parsed, pass, fail, skip, broken,
      baselineOk: baselineProblems.length === 0,
      results: results.map((r) => ({
        testFile: r.file, webFile: r.path, regex: r.regex,
        negative: r.negative, status: r.status, detail: r.detail,
      })),
    }, null, 2));
  } else {
    console.log("前端契约校验（正则从 tests/*.test.js 解析，不复制）");
    console.log("─".repeat(78));
    if (VERBOSE) {
      for (const r of results) {
        const icon = r.status === "PASS" ? "✓" : r.status === "FAIL" ? "✗" : "·";
        console.log(`${icon} ${r.status.padEnd(13)} ${r.path ?? "（非 web 契约）"}`);
        console.log(`    ${r.negative ? "不应匹配" : "应匹配"} ${r.regex}`);
        console.log(`    ${r.detail}    ← ${r.file}`);
      }
      console.log("─".repeat(78));
    }
    console.log(`通过 ${pass} / ${results.length}${skip ? `（另 ${skip} 条无法静态校验）` : ""}${broken ? `，${broken} 条异常` : ""}`);

    // ── 基线自检结论（always 打印，证明基线检查真的在跑）
    if (baselineProblems.length) {
      for (const p of baselineProblems) {
        console.log("");
        console.log(`★ 基线自检失败 —— ${p.type}`);
        console.log(`  ${p.detail}`);
        console.log(`  ★ ${p.hint}`);
      }
    } else if (inconsistent) {
      // 判据 C：不失败，但要看到
      const notPassed = results.filter((r) => r.status !== "PASS");
      console.log(`\n⚠ 基线自检通过（解析 ${parsed} ≥ ${BASELINE.parsed}、通过 ${pass} ≥ ${BASELINE.passed}），`);
      console.log(`  但有 ${notPassed.length} 条契约解析到却未通过（总数不下降所以不阻断）：`);
      for (const r of notPassed) console.log(`    [${r.status}] ${contractId(r)}`);
    } else {
      console.log(`基线自检：解析 ${parsed}/${BASELINE.parsed} · 通过 ${pass}/${BASELINE.passed} ✓`);
    }
    if (fail) {
      console.log("\n失败明细：");
      for (const r of results.filter((x) => x.status === "FAIL")) {
        console.log(`  ✗ ${r.path}`);
        console.log(`    ${r.negative ? "不应出现" : "应有"} ${r.regex}`);
        console.log(`    ← ${r.file}`);
      }
    }
    if (skip) {
      console.log("\n无法静态校验（需人工确认）：");
      for (const r of results.filter((x) => x.status === "SKIP")) {
        console.log(`  · ${r.path ?? "?"} — ${r.detail}`);
      }
    }
    const bad = results.filter((x) => x.status === "MISSING_FILE" || x.status === "BAD_REGEX");
    if (bad.length) {
      console.log("\n异常：");
      for (const r of bad) console.log(`  ! ${r.status} ${r.path} — ${r.detail}`);
    }
  }

  process.exit(fail > 0 || broken > 0 || baselineProblems.length > 0 ? 1 : 0);
}

run();
