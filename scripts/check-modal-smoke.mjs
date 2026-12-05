#!/usr/bin/env node
/**
 * 登录弹层冒烟（无浏览器）—— 逐 provider 真实渲染卡片并断言结构契约。
 *
 * ── 为什么需要它
 * 静态读代码只能发现「看起来对」。已发生两次线上反馈都属于「看起来对但点上去不对」：
 *   · Loomy 三模式卡点 tab 没反应（卡没有 data-mc-provider / data-orca-card 外壳，
 *     wire 的 login-mode 分支找不到它 → 静默无操作）
 *   · 小浣熊/豆包卡渲染「生成二维码」，但后端根本不是扫码链路
 * 本脚本把「卡 → 按钮 → 分派落点 → pane 切换 → 输入框 id」这条链子逐条断言出来。
 *
 * ── 运行（已挂 npm run check，也可单独跑）
 *   node scripts/check-modal-smoke.mjs                # 全部 provider
 *   node scripts/check-modal-smoke.mjs --provider=loomy
 *   node scripts/check-modal-smoke.mjs --verbose      # 打印每张卡的 act 清单
 * 退出码：0 = 全绿；1 = 有 FAIL。
 *
 * ── 手段
 *  1. 直接 import 真实的 `loginCardFor(provider, flow)`（纯字符串生成，Node 可跑），
 *     对每个 provider × 每个关键 flow 状态渲染一次。**断言的是真实产物**，不是复制的模板。
 *  2. 从 wire 源码静态提取「act 白名单」与「每个 provider 分支里处理了哪些 act」，
 *     与卡上实际输出的 data-act 求交集 —— 交集为空即「按钮没有落点」。
 *  3. pane/tab 一致性：每个 tab 的 data-mode 必须有同名 pane，且恰好一个 pane 可见。
 *  4. login-actions.js 里所有 `#id` 选择器必须有卡真的输出该 id（防「读不到输入框」）。
 *  5. 卡型与后端链路：EXPECTED_KIND 表（人工审计结论）锁死，防止回归。
 *  6-9. ④⑦⑧⑨ 是「视觉契约」断言：DOM 完全正确、HTML 断言看不见的那类缺陷
 *     （卡内 ghost 认不出是按钮 / 卡头被 space-between 顶到两端 / 标题描述被默认 margin 撑开）。
 */

import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { stripComments } from "./lib/regression-lib.mjs";

import { loginCardFor, allLoginProviders, cardKindOf } from "../web/js/ui/auth-builders.js";
import { providerMeta, API_KEY_ONLY, CUSTOM_FAMILIES } from "../web/js/data/channels.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ARGS = process.argv.slice(2);
const VERBOSE = ARGS.includes("--verbose");
const ONLY = (ARGS.find((a) => a.startsWith("--provider=")) || "").split("=")[1] || "";

const WIRE_SRC = readFileSync(join(ROOT, "web/js/ui/auth-modal-wire.js"), "utf8");
const ACTIONS_SRC = readFileSync(join(ROOT, "web/js/accounts/login-actions.js"), "utf8");
const APP_CSS_SRC = readFileSync(join(ROOT, "web/assets/app.css"), "utf8");
/**
 * 剥掉注释后的 wire 源码（仓库护栏的既定做法，见 scripts/lib/regression-lib.mjs）。
 * ④c 的「调用必须在 login-mode 分支体内」只能对剥完注释的代码做结构断言：
 * 在全文里 grep `syncModeDom(` 既会被注释命中，也抓不住「调用被挪出分支」。
 */
const WIRE_CODE = stripComments(WIRE_SRC).replace(/\r\n/g, "\n");

/**
 * ④c 的 wire 侧判据：`syncModeDom(card, mode, dom)` 必须真的在
 * `if (act === "login-mode") {` 分支体内被调用。
 *
 * 之前是 `new RegExp("syncModeDom\\(").test(WIRE_SRC)` —— 全文 grep：
 * 调用点被挪出 login-mode 分支（按钮又变回死的）时照样绿，甚至注释掉调用
 * 只留一行注释也能绿。现在先剥注释、再按花括号配对取分支体，片段里必须
 * 出现实参为 `(card, mode, dom)` 的调用。
 */
const LOGIN_MODE_BRANCH_HEADER = 'if (act === "login-mode") {';
const loginModeBranch = branchBodyOf(WIRE_CODE, LOGIN_MODE_BRANCH_HEADER);
const syncModeDomProblem = loginModeBranch.error
  ? `wire 里找不到 ${LOGIN_MODE_BRANCH_HEADER} 分支：${loginModeBranch.error}`
  : !loginModeBranch.body.includes("syncModeDom(")
    ? "wire 的 login-mode 分支体内没有 syncModeDom( 调用 —— 点 tab 后底部按钮不会跟着切换"
    : !/syncModeDom\(\s*card\s*,\s*mode\s*,\s*dom\s*\)/.test(loginModeBranch.body)
      ? "wire 的 login-mode 分支体内 syncModeDom 实参不是 (card, mode, dom) —— 切错对象等于没切换"
      : null;

const fails = [];
const warns = [];
const fail = (provider, rule, detail) => fails.push({ provider, rule, detail });
const warn = (provider, rule, detail) => warns.push({ provider, rule, detail });

// ════════════════════════════════════════════════════════════
// 1. 从 wire 源码提取分派信息
// ════════════════════════════════════════════════════════════

/** act 白名单（wire 的 click 监听里那句 `if (![...].includes(act)) return;`） */
function extractActWhitelist(src) {
  const m = src.match(/if\s*\(!\[([^\]]*)\]\.includes\(act\)\)\s*return;/);
  if (!m) return null;
  return m[1].split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
}

/** 在整份 wire 源码里，所有 `provider === "X"` / `.includes("X")` 的 provider 名 */
function extractProviderNames(src) {
  const out = new Set();
  for (const m of src.matchAll(/provider\s*===\s*"([a-z0-9-]+)"/g)) out.add(m[1]);
  for (const m of src.matchAll(/\[\s*"([a-z0-9-]+)"\s*[,\]]/g)) out.add(m[1]);
  for (const m of src.matchAll(/provider\.startsWith\("([a-z0-9-]+)"\)/g)) out.add(m[1]);
  return out;
}

/**
 * 取某个 `if (… ) {` 的分支体（不含外层花括号），用于「调用必须在分支体内」这类
 * 结构断言。用真正的花括号配对，跳过字符串 / 模板 / 正则字面量 —— 只按缩进找
 * 结束行的话，重新格式化过的文件会让护栏误判（也挡不住把调用挪到分支外）。
 *
 * @param {string} src        已剥注释的源码（见 WIRE_CODE）
 * @param {string} header     分支头，含结尾的 `{`（如 `if (act === "login-mode") {`）
 * @returns {{body:string}|{error:string}}
 */
function branchBodyOf(src, header) {
  const at = src.indexOf(header);
  if (at < 0) return { error: `源码里找不到分支头 ${header}` };
  if (src.indexOf(header, at + header.length) >= 0) return { error: `分支头 ${header} 出现多次，无法唯一定位` };
  const openIndex = at + header.length - 1; // header 结尾就是 "{"
  const n = src.length;
  /** 模式栈：code / sq / dq / tpl / tplExpr / regex；注释已在 WIRE_CODE 剥掉，这里再兜一层 */
  const modes = ["code"];
  const top = () => modes[modes.length - 1];
  const braceDepth = []; // 每层 tplExpr 内 `{` 的深度（与 modes 里的 tplExpr 一一对应）
  let depth = 0;
  let i = openIndex;
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    const mode = top();
    if (mode === "code" || mode === "tplExpr") {
      if (c === "/" && c2 === "/") { modes.push("line"); i += 2; continue; }
      if (c === "/" && c2 === "*") { modes.push("block"); i += 2; continue; }
      if (c === "'") { modes.push("sq"); i++; continue; }
      if (c === '"') { modes.push("dq"); i++; continue; }
      if (c === "\u0060") { modes.push("tpl"); i++; continue; }
      if (mode === "tplExpr") {
        if (c === "{") { braceDepth[braceDepth.length - 1] += 1; depth += 1; i++; continue; }
        if (c === "}") {
          if (braceDepth[braceDepth.length - 1] === 0) { modes.pop(); braceDepth.pop(); i++; continue; }
          braceDepth[braceDepth.length - 1] -= 1; depth -= 1; i++; continue;
        }
      }
      if (c === "{") { depth += 1; i++; continue; }
      if (c === "}") {
        depth -= 1;
        if (depth === 0) return { body: src.slice(openIndex + 1, i) };
        if (depth < 0) return { error: `分支头 ${header} 的花括号不配对（提前遇到多余的 }）` };
        i++; continue;
      }
      if (c === "/") {
        // 正则字面量的起始启发式，与 regression-lib 的 stripComments 同口径
        const prev = src.slice(0, i).trimEnd().slice(-1);
        if (prev === "" || /[\n(,=:[!&|?{};]/.test(prev)) { modes.push("regex"); i++; continue; }
      }
      i++; continue;
    }
    if (mode === "line") { if (c === "\n") modes.pop(); i++; continue; }
    if (mode === "block") { if (c === "*" && c2 === "/") { modes.pop(); i += 2; continue; } i++; continue; }
    if (mode === "sq" || mode === "dq") {
      if (c === "\\") { i += 2; continue; }
      if ((mode === "sq" && c === "'") || (mode === "dq" && c === '"')) modes.pop();
      i++; continue;
    }
    if (mode === "tpl") {
      if (c === "\\") { i += 2; continue; }
      if (c === "\u0060") { modes.pop(); i++; continue; }
      if (c === "$" && c2 === "{") { modes.push("tplExpr"); braceDepth.push(0); i += 2; continue; }
      i++; continue;
    }
    if (mode === "regex") {
      if (c === "\\") { i += 2; continue; }
      if (c === "/") modes.pop();
      i++; continue;
    }
    i++;
  }
  return { error: `分支头 ${header} 的花括号在文件结束前没有闭合（depth=${depth}）` };
}

/**
 * 每个 provider 的专属分支里处理了哪些 act。
 * 做法：定位 `provider === "X"`，取其后 1500 字符窗口，在该窗口里抓 `act === "Y"`。
 * 窗口法会有少量漏抓（分支很长时），此时会退化成 WARN（见断言 C），不会误报成 FAIL。
 */
function extractActsByProvider(src) {
  const map = new Map();
  for (const m of src.matchAll(/provider\s*===\s*"([a-z0-9-]+)"/g)) {
    const name = m[1];
    const win = src.slice(m.index, m.index + 1500);
    const acts = new Set();
    for (const a of win.matchAll(/act\s*===\s*"([a-z0-9-]+)"/g)) acts.add(a[1]);
    if (!map.has(name)) map.set(name, new Set());
    for (const a of acts) map.get(name).add(a);
  }
  return map;
}

/**
 * 「数组 includes」形态的分支：`if (["accio", "accio-cn", …].includes(provider)) { … act === "x" … }`
 *
 * ★ 为什么必须单独抓：paste-oauth 那四家（accio / accio-cn / antigravity / codearts）
 *   在 wire 里**不是** `provider === "X"` 形式分派的，只认后者的提取会漏掉它们整段，
 *   于是 `login-complete` 被报成「落点待确认」（r3 之前那批 WARN 就是它）。
 *   窗口取 400 字符：paste-oauth 段本身约 150 字符，窗口再大就会吃到下一个分支的 act
 *   （那只会让检查更宽松、更接近掩盖问题，所以刻意收窄）。
 */
function extractActsFromIncludes(src) {
  const map = new Map();
  for (const m of src.matchAll(/\[([^\]]+)\]\.includes\(provider\)/g)) {
    const names = [...m[1].matchAll(/"([a-z0-9-]+)"/g)].map((x) => x[1]);
    if (!names.length) continue;
    const win = src.slice(m.index, m.index + 400);
    const acts = new Set([...win.matchAll(/act\s*===\s*"([a-z0-9-]+)"/g)].map((x) => x[1]));
    for (const n of names) {
      if (!map.has(n)) map.set(n, new Set());
      for (const a of acts) map.get(n).add(a);
    }
  }
  return map;
}

/** 合并两种提取方式：某 provider 的 act 只要被任一条分支证实即可 */
function mergeActMaps(...maps) {
  const out = new Map();
  for (const m of maps) {
    for (const [k, v] of m) {
      if (!out.has(k)) out.set(k, new Set());
      for (const a of v) out.get(k).add(a);
    }
  }
  return out;
}

/** FLOW_MODULES 的键：这些 provider 的落点在**动态加载的组件**里（不是 wire 的 provider 分支） */
function extractFlowModuleProviders(src) {
  const m = src.match(/const FLOW_MODULES = \{([\s\S]*?)\n\};/);
  if (!m) return new Set();
  const out = new Set();
  for (const x of m[1].matchAll(/^\s*"?([a-z0-9-]+)"?\s*:/gm)) out.add(x[1]);
  return out;
}

const ACT_WHITELIST = extractActWhitelist(WIRE_SRC);
const WIRE_PROVIDERS = extractProviderNames(WIRE_SRC);
const FLOW_MODULE_PROVIDERS = extractFlowModuleProviders(WIRE_SRC);
const ACTS_BY_PROVIDER = mergeActMaps(
  extractActsByProvider(WIRE_SRC),
  extractActsFromIncludes(WIRE_SRC),
);

/** ③ 的验证统计（便于复核「WARN 是被证实了还是被跳过了」） */
const actVerified = { providerBranch: 0, global: 0, includesOrGeneric: 0 };

/**
 * 全局（与 provider 无关）的 act 落点。
 * 每条都对应 wire 里一段不依赖 provider 的处理，附出处以便复核。
 */
const GLOBAL_ACTS = new Map([
  ["login-start", "A 类 isOauthProvider / B 类 kuku·cline / C 类多步 / 通用 startProviderLogin"],
  ["login-mode", "wire 顶部 login-mode 分支（kimiwork/loomy 走状态，mc/orca 走 DOM）"],
  ["import-submit", "wire 的通用导入分支"],
  ["login-cancel", "wire 的通用取消分支"],
  ["copy-device-code", "wire 的通用复制设备码分支"],
  // ★ 2026-12-04：StepCode 卡的「复制授权链接」—— 同样是 wire 里的纯剪贴板动作，
  //   与 provider 无关（复制对象取当前 flow 的 authUrl）。
  ["copy-auth-url", "wire 的通用复制授权链接分支"],
]);

/** wire 里确实提到过（任意位置）的 act —— 用于区分「漏写分支」与「拼错 act 名」 */
function actMentionedAnywhere(act) {
  return new RegExp(`"${act}"`).test(WIRE_SRC);
}

// ════════════════════════════════════════════════════════════
// 2. 卡型 ↔ 后端链路（人工审计结论，锁死防回归）
//    证据：server/api/login.js + remote-login.js 的 start 端点与 gateway/*.js
// ════════════════════════════════════════════════════════════
const EXPECTED_KIND = {
  "codebuddy-cn": "oauth",
  "codebuddy-intl": "oauth",
  codex: "oauth",
  claude: "oauth",
  devin: "oauth",
  "xiaohuanxiong": "oauth",          // authUrl + loopback 回调，非扫码（gw/xiaohuanxiong.js:473-476）
  "grok": "device-code",
  kimicode: "device-code",
  muse: "device-code",
  "cline-free": "device-code",
  "cline-pass": "device-code",
  minimax: "device-code",            // startMiniMaxLogin（官方设备码）
  "doubao-work": "qr-poll",          // Passport get_qrcode
  orcaterm: "orcaterm",              // 邮箱/微信/企业微信
  kimiwork: "kimiwork",              // 扫码 + 短信
  "autoclaw-cn": "sms-otp",
  "autoclaw-global": "autoclaw",
  monkeycode: "monkeycode",
  "monkeycode-intl": "monkeycode-intl",
  teleagent: "teleagent",
  accio: "paste-oauth",
  "accio-cn": "paste-oauth",
  codearts: "paste-oauth",
  antigravity: "paste-oauth",
  officeace: "officeace-v2",
  loomy: "loomy",
  "zcode-bigmodel": "platform",
  "zcode-zai": "platform",
  "qoder-cn": "platform",
  "qoder-intl": "platform",
  trae: "platform",
  "trae-intl": "platform",
  catpaw: "platform",
  // ★ 登录修复批 L6：dumate 改用专用卡（服务器浏览器 + 粘贴 Cookie 切换 + 关闭窗口）
  dumate: "dumate",
  // ★ 登录修复批 L4：kuku 改用百度扫码卡（扫码 + 短信两个标签页）。
  //   原先走 platform 卡，卡上没有 data-baidu-* 槽位 → 点了生成二维码也画不出来。
  kuku: "baidu",
  // museweb：cardKindOf 返回 platform，但 loginCardFor 有**显式分支**把它渲染成
  // 邮箱 OTP 卡（#museweb-email / #museweb-code）。所以这里按 cardKindOf 的真实值断言，
  // 另外用内容断言确认它确实是 OTP 卡（见下方 ①b）。
  museweb: "platform",
  // ★ 2026-11-24：Amazon Quick —— 三段式粘贴 PKCE。
  //   锁死「卡型 ↔ 后端链路」：必须是专用 amazonquick 卡（三步 + JSON 导入入口），
  //   不能退化成 generic 兜底卡。后端链路见 server/api/remote-login.js 的
  //   amazonquickDiscover/Start/Complete/ImportHandler。
  amazonquick: "amazonquick",
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）—— 浏览器授权 + 网关轮询。
  //   锁死卡型为专用 stepcode 卡（打开授权链接 + 等待，无设备码占位），
  //   后端链路见 server/api/login.js::stepcodeStartHandler / stepcodePollHandler。
  "stepcode-cn": "stepcode",
  "stepcode-intl": "stepcode",
};

// ════════════════════════════════════════════════════════════
// 3. HTML 小工具
// ════════════════════════════════════════════════════════════
const attrAll = (html, name) =>
  [...html.matchAll(new RegExp(`\\b${name}(?:="([^"]*)")?`, "g"))].map((m) => m[1] ?? "");
const actsIn = (html) => attrAll(html, "data-act").filter(Boolean);
const hasAttr = (html, name) => new RegExp(`\\b${name}(?:[="\\s>])`).test(html);
const idsIn = (html) => [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);

/**
 * 基础 flow 状态（与卡型无关的那些）。
 * ★ 刻意**不**在这里塞 mode：每张多模式卡只认识**它自己**的 mode 集
 *   （monkeycode 是 password/sms/wechat，orcaterm 是 email/wechat/wework）。
 *   给 orcaterm 喂 mode="password" 会让它所有 pane 都 hidden →
 *   报出「可见 pane=0 / 无主按钮」这种**假 FAIL**（首跑 r2 的 ②③ 就是这个问题）。
 *   真正的 mode 列表由 statesFor() 从该卡渲染出的 tab 里读出来。
 */
const BASE_STATES = [
  { label: "空", flow: {} },
  { label: "pending", flow: { status: "pending", message: "等待扫码…" } },
  { label: "failed", flow: { status: "failed", message: "上游拒绝", tone: "danger" } },
  { label: "failed+qr", flow: { status: "failed", message: "失败", tone: "danger", qrUrl: "data:image/png;base64,AAAA" } },
  { label: "pending+qr", flow: { status: "pending", message: "等待扫码…", qrUrl: "data:image/png;base64,AAAA" } },
  { label: "pending+code", flow: { status: "pending", message: "在授权页输入设备码", userCode: "WDJB-MJHT" } },
  { label: "success", flow: { status: "success", message: "登录成功", step: 2, tone: "success" } },
  // ★ sent：buildSmsOtp 的「验证码输入框 + 验证并登录」由 flow.sent 门控
  { label: "sent", flow: { sent: true } },
  { label: "sent+pending", flow: { sent: true, status: "pending", message: "验证码已发送" } },
];

/**
 * 该 provider 要测的全部状态 = 基础状态 + **它自己的** 每个 mode（含 sent 组合）。
 * mode 列表从真实的 tab（data-act="login-mode" 的 data-mode）读出来，
 * 这样也顺带验了「卡里声明的 mode 能被自己的渲染逻辑识别」。
 */
function statesFor(provider) {
  const probe = loginCardFor(provider, {});
  const modeList = [...new Set(
    [...probe.matchAll(/data-act="login-mode"[^>]*data-mode="([^"]+)"/g)].map((m) => m[1]),
  )];
  const extra = [];
  for (const m of modeList) {
    extra.push({ label: `mode=${m}`, flow: { mode: m } });
    extra.push({ label: `mode=${m}+sent`, flow: { mode: m, sent: true } });
  }
  /**
   * ★ 登录体验批 W：DuMate 卡的形态由「网页内登录能力」决定（三页 / 两页），
   *   而能力默认是 null（没查过）→ 上面的 probe 只覆盖到两页形态。
   *   这里把三种能力状态（可用 / 三种不可用 code / 查询失败）各渲染一遍，
   *   让 ②⑤⑦ 这些通用规则也吃到第一页（「开始登录」主按钮、取消 ghost）。
   *   形态本身的断言在 ⑬。
   */
  if (provider === "dumate") {
    extra.push({ label: "remote=ok", flow: { remoteReadiness: { ok: true, code: null } } });
    extra.push({ label: "remote=ok+open", flow: { remoteReadiness: { ok: true, code: null }, remoteOpen: true } });
    for (const code of ["disabled_by_admin", "browser_missing", "no_display", "unknown"]) {
      extra.push({ label: `remote=${code}`, flow: { remoteReadiness: { ok: false, code } } });
    }
  }
  return { states: [...BASE_STATES, ...extra], modeList };
}

/** 空元素：没有闭合标签，剥离时只删标签本身 */
const VOID_TAGS = new Set(["img", "input", "br", "hr", "meta", "link", "source", "area", "base", "col", "embed", "track", "wbr"]);

/**
 * 去掉带 hidden 属性的整块元素。
 *
 * ★ 为什么要先剥再数主按钮：多模式卡的**隐藏 pane 里也有一个主按钮**，
 *   用户根本看不到它。首跑 ⑤ 报的 49 处里，loomy / monkeycode / orcaterm
 *   全是这一类 —— 按「可见内容里 ≤1 主按钮」才是用户真实看到的东西。
 */
function stripHiddenBlocks(html) {
  let out = html;
  for (;;) {
    const m = /<([a-z][a-z0-9]*)\b[^>]*\shidden(?=[\s=>])[^>]*>/i.exec(out);
    if (!m) return out;
    const start = m.index;
    const tag = m[1].toLowerCase();
    if (VOID_TAGS.has(tag)) {
      out = out.slice(0, start) + out.slice(start + m[0].length);
      continue;
    }
    const re = new RegExp(`<${tag}\\b|</${tag}>`, "gi");
    re.lastIndex = start;
    let depth = 0;
    let end = -1;
    let mm;
    while ((mm = re.exec(out))) {
      if (mm[0].startsWith("</")) {
        depth -= 1;
        if (depth === 0) { end = mm.index + mm[0].length; break; }
      } else {
        depth += 1;
      }
    }
    if (end < 0) return out;   // 结构异常：放弃剥离，保持原样（宁可少剥离也不要切坏）
    out = out.slice(0, start) + out.slice(end);
  }
}

/**
 * 「tab 走状态驱动、卡内没有 pane」的 provider。
 * 它们点 tab 的行为是「把 mode 落进登录状态 → 整卡重渲染」，
 * 所以 pane 断言（④）不适用；改为断言 wire 里确实有对应的落状态分支。
 */
const STATE_DRIVEN_TAB_PROVIDERS = new Map([
  ["kimiwork", "setKimiworkMode"],
  ["loomy", "setLoomyMode"],
  // ★ 登录修复批 L4：kuku 的「扫码 / 短信」也是按 mode 只渲染一块 pane，
  //   点 tab = setKukuMode 落状态 + 整卡重渲染（与 kimiwork 同形）。
  ["kuku", "setKukuMode"],
  // ★ 登录修复批 L6：dumate 的「服务器浏览器 / 粘贴 Cookie」两模式也是状态驱动型
  ["dumate", "patchLoginState"],
]);

// ════════════════════════════════════════════════════════════
// 4. 逐 provider 断言
// ════════════════════════════════════════════════════════════
const providers = allLoginProviders().filter((p) => !ONLY || p === ONLY);
const renderedIds = new Set();
let totalStates = 0;
const modeSummary = [];
/** 出现过 ghost 按钮的 (provider, flow) —— 供 ⑦ 的 CSS 契约断言与覆盖度复核 */
const ghostUsages = [];

for (const provider of providers) {
  // ① 卡型与后端链路一致
  const kind = cardKindOf(provider);
  const expect = EXPECTED_KIND[provider];
  if (expect && kind !== expect) {
    fail(provider, "① 卡型↔链路", `cardKindOf=${kind}，期望 ${expect}`);
  }

  // ①b 特例：museweb 的卡型虽然是 platform，但 loginCardFor 有显式分支把它渲染成
  //     邮箱 OTP 卡；这里用内容断言把「渲染结果」也钉住（防止有人删掉那个分支后
  //     cardKindOf 仍然「看起来对」）。
  //     ★ 注意断言口径：邮箱输入框在任何状态下都应在；**验证码输入框由 flow.sent 门控**
  //       （与 buildSmsOtp 一致），所以要在 sent 状态下断言，否则是脚本自己误报。
  if (provider === "museweb") {
    const base = loginCardFor(provider, {});
    const afterSend = loginCardFor(provider, { sent: true, status: "pending" });
    if (!/id="museweb-email"/.test(base)) {
      fail(provider, "①b OTP 卡", "museweb 应渲染邮箱输入框（#museweb-email），实际没有");
    }
    if (!/id="museweb-code"/.test(afterSend)) {
      fail(provider, "①b OTP 卡", "museweb 在 sent 状态下应渲染验证码输入框（#museweb-code），实际没有 → 用户无法完成登录");
    }
  }

  // ② 各状态下渲染 + 基础形状（状态集按该卡自己的 mode 展开）
  const { states, modeList } = statesFor(provider);
  totalStates += states.length;
  if (modeList.length) modeSummary.push(`${provider}:${modeList.join("/")}`);
  for (const { label, flow } of states) {
    const html = loginCardFor(provider, flow);

    if (!html || !html.trim()) {
      fail(provider, "② 渲染", `flow=${label} 时卡为空（loginCardFor 返回空串）`);
      continue;
    }
    if (/undefined|null\b|\[object Object\]/.test(html)) {
      fail(provider, "② 渲染", `flow=${label} 的 HTML 里出现 undefined/null/[object Object]`);
    }
    if (!hasAttr(html, "data-card-kind")) {
      fail(provider, "② 渲染", `flow=${label} 缺 data-card-kind`);
    }
    // desc 必须存在且不是含糊占位
    const desc = (html.match(/card__desc">([^<]*)</) || [])[1] || "";
    if (!desc.trim() || desc.trim().length < 8) {
      fail(provider, "② 渲染", `flow=${label} 的 card__desc 过短/为空：「${desc}」`);
    }
    // 按钮层级：**可见区域**内至多一个 primary（隐藏 pane 的按钮用户看不到，不计）
    const visibleHtml = stripHiddenBlocks(html);
    const primaryN = (visibleHtml.match(/btn--primary/g) || []).length;
    if (primaryN > 1) {
      fail(provider, "⑤ 按钮层级", `flow=${label} 可见区域出现 ${primaryN} 个主按钮（应 ≤1）`);
    }
    // 「可见区域没有主按钮」只在**不该没有**的时候提醒：
    //   · 状态驱动型 tab 卡（kimiwork/loomy）跳过；
    //   · 正展示着二维码（qr-frame__img 可见）时，主任务是扫码，帧内的 ghost「刷新」足够 → 跳过。
    const showsQr = /qr-frame__img/.test(visibleHtml);
    if (!/btn--primary/.test(visibleHtml) && actsIn(html).length > 0
        && !STATE_DRIVEN_TAB_PROVIDERS.has(provider) && !showsQr) {
      warn(provider, "⑤ 无主按钮", `flow=${label} 可见区域没有主按钮（可能全被 hidden 包住）`);
    }
    // 「没有按钮」= 用户无路可走（qr-poll 曾整片 actions 为空）
    if (actsIn(html).length === 0) {
      fail(provider, "⑤ 无可用按钮", `flow=${label} 卡上没有任何 data-act 按钮`);
    }

    // ⑦ 记录：可见区域里出现的 ghost 按钮（软断言用 —— 登录卡里的 ghost 必须「一眼能认出」）
    for (const m of visibleHtml.matchAll(/<button[^>]*class="([^"]*btn--ghost[^"]*)"[^>]*>([^<]*)</g)) {
      ghostUsages.push({ provider, flow: label, text: m[2].trim() || "(无文字)" });
    }

    for (const id of idsIn(html)) renderedIds.add(id);

    // ③ 每个按钮都有落点
    for (const act of actsIn(html)) {
      if (!ACT_WHITELIST) {
        warn(provider, "③ 白名单", "无法从 wire 提取 act 白名单（脚本需更新）");
        break;
      }
      if (!ACT_WHITELIST.includes(act)) {
        fail(provider, "③ 按钮无落点", `data-act="${act}" 不在 wire 的 act 白名单里`);
        continue;
      }
      if (GLOBAL_ACTS.has(act)) { actVerified.global += 1; continue; }
      const perProvider = ACTS_BY_PROVIDER.get(provider);
      if (perProvider && perProvider.has(act)) { actVerified.providerBranch += 1; continue; }
      // 走到这里说明该 act 的落点不在「全局」也不在「该 provider 的分支文本」里。
      actVerified.includesOrGeneric += 1;
      if (!ACTIONS_SRC.includes(act) && !actMentionedAnywhere(act)) {
        fail(provider, "③ 按钮无落点", `data-act="${act}" 在 wire 与 login-actions 里都完全没出现（拼错或漏实现）`);
      } else if (WIRE_PROVIDERS.has(provider) || FLOW_MODULE_PROVIDERS.has(provider)) {
        warn(provider, "③ 分支文本未覆盖", `data-act="${act}"：该 provider 有 FLOW_MODULES / 独立分支，但静态窗口法未在其分支文本里看到这个 act（多为窗口截断或间接调用）`);
      } else {
        warn(provider, "③ 依赖通用调度", `data-act="${act}"：由 login-actions 的通用调度（startProviderLogin 等）处理，不在 wire 分支文本里`);
      }
    }

    // ④ tab ↔ pane 一致性
    const tabModes = [...html.matchAll(/data-act="login-mode"[^>]*data-mode="([^"]+)"/g)].map((m) => m[1]);
    if (tabModes.length > 0) {
      // (a) 状态驱动型（kimiwork / loomy）：卡里没有 pane，点 tab = 落状态 + 整卡重渲染。
      //     断言 wire 里确实存在对应的落状态分支（否则又是「点了没反应」）。
      const setter = STATE_DRIVEN_TAB_PROVIDERS.get(provider);
      if (setter) {
        const hasProviderBranch = new RegExp(`provider\\s*===\\s*"${provider}"`).test(WIRE_SRC);
        if (!hasProviderBranch || !WIRE_SRC.includes(setter)) {
          fail(provider, "④ tab 落状态分支", `该卡是状态驱动型（应调 ${setter}），但 wire 里查不到 provider === "${provider}" 分支或该函数名`);
        }
      } else {
        // (b) pane 切换型（monkeycode / orcaterm）：tab 与 pane 必须一一对应，且恰好一个 pane 可见
        const paneAttrs = [...html.matchAll(/data-([a-z0-9]+)-pane(?:="([^"]*)")?/g)]
          .map((m) => ({ key: m[1], value: m[2] ?? "" }));
        const paneValues = paneAttrs.map((p) => p.value);
        for (const mode of tabModes) {
          if (!paneValues.includes(mode)) {
            fail(provider, "④ tab↔pane", `tab data-mode="${mode}" 找不到同名 pane（pane 值：${JSON.stringify(paneValues)}）`);
          }
        }
        for (const v of paneValues) {
          if (!tabModes.includes(v)) {
            fail(provider, "④ tab↔pane", `pane "${v}" 没有对应 tab（tab：${JSON.stringify(tabModes)}）`);
          }
        }
        const visible = [];
        for (const m of html.matchAll(/<div class="[^"]*" data-[a-z0-9]+-pane="([^"]*)"(?:\s+hidden)?[^>]*>/g)) {
          if (!/\bhidden\b/.test(m[0])) visible.push(m[1]);
        }
        if (visible.length !== 1) {
          fail(provider, "④ tab↔pane", `可见 pane 数=${visible.length}（应恰好 1）：${JSON.stringify(visible)}`);
        }
        const onTab = (html.match(/class="chip is-on"[^>]*data-mode="([^"]+)"/) || [])[1];
        if (onTab && visible.length === 1 && visible[0] !== onTab) {
          fail(provider, "④ tab↔pane", `高亮 tab="${onTab}" 与可见 pane="${visible[0]}" 不一致`);
        }
        // pane 型卡必须能被 wire 的 login-mode 分支定位（只认它真正会找的外壳）
        const resolvableByWire = hasAttr(html, "data-mc-provider") || hasAttr(html, "data-orca-card");
        if (!resolvableByWire) {
          fail(provider, "④ tab 卡外壳", "有 login-mode tab 且是 pane 型卡，但卡根既无 data-mc-provider 也无 data-orca-card，wire 的 login-mode 分支无法定位它（点了会静默无反应）");
        }

        /**
         * ④c 底部主动作必须**每个模式都在、且恰好一个可见**（2026-11-25）
         *
         * ── 修的线上缺陷
         *   OrcaTerm 点「微信扫码」后 pane 切过去了，底部却仍是邮箱模式的「登录」——
         *   构造器按 flow.mode 只渲染当前模式的按钮，而 wire 的 login-mode 是轻量切换
         *   （不重渲染），于是「获取微信二维码」永远不出现，扫码/短信登录全不可用。
         *
         * ── 判据（对真实渲染产物，逐 mode）
         *   ① 每个 tab mode 在 footer 里都有恰好一个带模式标记的按钮
         *      （data-mc-foot / data-orca-foot）；
         *   ② 当前 mode 的那个不带 hidden，其余都带；
         *   ③ 剥掉 hidden 块后可见 .btn--primary 恰好 1 个。
         *   同时断言 wire 真的调了 syncModeDom（构造器渲染对了、切换没接上照样是死按钮）。
         */
        const footKey = /data-(orca|mc)-foot="/.exec(html)?.[1];
        if (footKey) {
          const footAttr = `data-${footKey}-foot`;
          if (syncModeDomProblem) {
            fail(provider, "④c 模式按钮切换", syncModeDomProblem);
          }
          for (const mode of tabModes) {
            const oneMode = loginCardFor(provider, { mode });
            const footMarked = [...oneMode.matchAll(new RegExp(`<button[^>]*${footAttr}="([^"]+)"[^>]*>`, "g"))]
              .map((m) => ({ mode: m[1], hidden: /\bhidden\b/.test(m[0]) }));
            const missing = tabModes.filter((m) => !footMarked.some((b) => b.mode === m));
            if (missing.length) {
              fail(provider, "④c 模式按钮切换", `mode=${mode} 的 footer 缺模式按钮：${missing.join(", ")}（点该 tab 后底部没有可点的主动作）`);
            }
            const visibleFoot = footMarked.filter((b) => !b.hidden).map((b) => b.mode);
            if (visibleFoot.length !== 1 || visibleFoot[0] !== mode) {
              fail(provider, "④c 模式按钮切换", `mode=${mode} 的 footer 可见模式按钮=${JSON.stringify(visibleFoot)}（应恰好 1 个且等于 ${mode}）`);
            }
            const visiblePrimaryN = (stripHiddenBlocks(oneMode).match(/btn--primary/g) || []).length;
            if (visiblePrimaryN !== 1) {
              fail(provider, "④c 模式按钮切换", `mode=${mode} 可见区主按钮=${visiblePrimaryN}（应恰好 1）`);
            }
          }
        }
      }
    }
  }

  if (VERBOSE) {
    const html = loginCardFor(provider, {});
    console.log(`  ${provider.padEnd(18)} kind=${String(kind).padEnd(13)} acts=[${[...new Set(actsIn(html))].join(", ")}]`);
  }
}

// ════════════════════════════════════════════════════════════
// ⑦ 软断言：登录卡里的 ghost 按钮必须「一眼能认出是按钮」
//    背景：用户反馈「Loomy 短信登录看不到『获取验证码』按钮」——
//    根因是卡内 ghost 是「透明底 + 透明边框」，在卡片里等于一行灰字，
//    而登录卡里的 ghost 往往是**流程必需的第一步**。
//    修法是在 CSS 里给 `.card--auth .btn--ghost` 补边框（见 app.css 的说明）。
//    断言：只要有任何一张卡渲染出 ghost 按钮，app.css 就必须存在这条让其可辨识的规则；
//    规则被删掉/被改回 transparent 就会在这里失败 —— 防回归。
// ════════════════════════════════════════════════════════════
if (ghostUsages.length > 0) {
  const ruleBlock = (APP_CSS_SRC.match(/\.card--auth\s+\.btn--ghost\s*\{([^}]*)\}/) || [])[1];
  if (!ruleBlock) {
    fail("(css)", "⑦ ghost 可辨识", `${ghostUsages.length} 处登录卡按钮用 btn--ghost，但 app.css 里找不到 .card--auth .btn--ghost 规则（卡内 ghost 会退化成一行灰字）`);
  } else if (/border-color:\s*transparent/.test(ruleBlock)) {
    fail("(css)", "⑦ ghost 可辨识", ".card--auth .btn--ghost 的 border-color 是 transparent → 仍然认不出是按钮");
  }
  const uniq = [...new Set(ghostUsages.map((g) => `${g.provider}「${g.text}」`))];
  console.log(`⑦ ghost 按钮覆盖：${ghostUsages.length} 处（${uniq.length} 种）—— 已由 .card--auth .btn--ghost 的边框规则兜住`);
  if (VERBOSE) for (const g of uniq) console.log(`     ${g}`);
} else {
  warn("(css)", "⑦ ghost 可辨识", "没有任何卡渲染 ghost 按钮（该断言本次未起作用，属正常）");
}

// ════════════════════════════════════════════════════════════
// ⑧ 卡头契约：带 logo 的卡头必须覆盖 .card__head 的 space-between
//    背景：.card__head 原本是 `justify-content: space-between`（给「标题 + 右侧操作」用）。
//    加 logo 时只写了 display/align-items/gap，对齐策略没覆盖 →
//    logo 顶到最左、标题顶到最右，中间一片空白（用户截图反馈「很怪」）。
//    这类「视觉契约」HTML 断言看不到，只能对着 CSS 断言 —— 所以在这里钉住。
// ════════════════════════════════════════════════════════════
{
  const block = (APP_CSS_SRC.match(/\.card__head--with-logo\s*\{([^}]*)\}/) || [])[1];
  if (!block) {
    fail("(css)", "⑧ 卡头对齐", "app.css 里找不到 .card__head--with-logo 规则（带 logo 的卡头会退回 space-between → logo 与标题分居两端）");
  } else if (!/justify-content:\s*flex-start/.test(block)) {
    fail("(css)", "⑧ 卡头对齐", ".card__head--with-logo 没有 justify-content: flex-start → 会被 .card__head 的 space-between 影响，logo 与标题被顶到两端");
  } else {
    console.log("⑧ 卡头对齐：.card__head--with-logo 已覆盖为 flex-start（logo 与标题相邻）");
  }
}

// ════════════════════════════════════════════════════════════
// ⑨ 卡头行距契约：.card__titles 里的 h3/p 必须归零外边距
//    背景：`.card__titles` 的设计是「两行紧贴、只隔 gap: 2px」，但标题是 <h3>、
//    描述是 <p>，都带浏览器默认 margin(1em 0)；折叠后仍留 ~14px 的缝 →
//    加 logo 后 logo 垂直居中正好落进缝里（用户截图反馈「还是很奇怪」）。
//    ★ 只有登录/导入卡用 h3/p（全站其它卡头都是 <div>，本来就无外边距），
//      所以这条规则的作用面就是这组卡 —— 断言它存在，防止被"顺手清理"。
// ════════════════════════════════════════════════════════════
if (/\.card__titles\s*>\s*h3\s*,\s*\n?\.card__titles\s*>\s*p\s*\{[^}]*margin:\s*0/.test(APP_CSS_SRC)
    || /\.card__titles\s*>\s*h3[\s\S]{0,60}margin:\s*0/.test(APP_CSS_SRC)) {
  console.log("⑨ 卡头行距：.card__titles 的 h3/p 已归零外边距（标题与描述紧贴）");
} else {
  fail("(css)", "⑨ 卡头行距", "app.css 没有归零 .card__titles 内 h3/p 的外边距 → 标题与描述会被默认 margin 撑开，logo 会落进缝里");
}

// ════════════════════════════════════════════════════════════
// ⑩ 提示行不许出现「被原样打印的 HTML 标签」
//    背景（2026-11-24 截图实测）：hintBox 对每行做 esc()（XSS 防线，不能关），
//    但 LobsterAI / Capy 的卡往 lines 里传了 "<code>…</code>" → 用户看到的是
//    原样的标签文本。两张卡都中，属于「代码读起来对、渲染出来错」的那类。
//    正确写法是片段语义 {code:"F12"} / {b:"…"}（见 auth-card.js::hintLine）。
//    这条断言在**渲染产物**上找 `&lt;code&gt;` 这类实体 —— 有就说明有人又传了 HTML。
// ════════════════════════════════════════════════════════════
{
  const TAG_ENTITY = /&lt;(code|strong|b|em|kbd|a|br)\b[^&]*&gt;/g;
  const offenders = new Map();
  // 复用 ③ 已算好的 providers（支持 --provider= 过滤）；护栏不缓存渲染产物，
  // 每条规则各调一次 loginCardFor（与 ④⑦⑧ 同款做法）。
  // 覆盖「初始态 + 已拿到链接态」—— 后者才会出现含链接/代码的提示行。
  for (const provider of providers) {
    for (const flow of [{}, { authUrl: "https://example.test/cb", mode: "qr", needAuthorize: true, authorizeUrl: "https://example.test/a" }]) {
      let html;
      try { html = loginCardFor(provider, flow); } catch { continue; }
      for (const m of html.matchAll(/class="hint-box__list">([\s\S]*?)<\/ul>/g)) {
        const bad = m[1].match(TAG_ENTITY) || [];
        if (bad.length) offenders.set(provider, [...new Set([...(offenders.get(provider) || []), ...bad])]);
      }
    }
  }
  if (offenders.size === 0) {
    console.log("⑩ 提示行标签：所有登录卡的 hint-box 里没有被原样打印的 HTML 标签");
  } else {
    for (const [provider, tags] of offenders) {
      fail(provider, "⑩ 提示行标签", `hint-box 里原样打印了 ${tags.join(" ")} —— 改用片段语义 {code:"…"} / {b:"…"}，不要传 HTML 字符串`);
    }
  }
}

// ════════════════════════════════════════════════════════════
// ⑪ 目录产物：结构属性必须真的存在
//    背景（2026-11-24 实测）：catalogHtml 把 ` data-group="owned"` 当 extra
//    拼进了 class 值，产物形如：
//        <div class="channel-wall__group data-group=" owned"">
//    浏览器解析后 data-group 不再是独立属性，bindCatalogSearch 的
//    `[data-group]` 查不到 → 搜索时组标题永远不隐藏。
//    而 `html.includes("data-group")` 这类字符串断言照样能过。
//
//    ★ 为什么不是「检测引号错位」（第一版的错路，注释留着免得再走）
//    词法上 `class="a data-group="` 是一个**合法**的属性（值到下一个引号），
//    坏样本切出来的属性名全是合法的 —— 「引号错位」在词法层不可判定。
//    能判定的是**后果**：期望作为独立属性存在的东西，解析后必须真的在。
//    所以这里断言「组标题是独立元素且带 data-group」，而不是去猜引号。
// ════════════════════════════════════════════════════════════
try {
  const { catalogHtml } = await import("../web/js/ui/auth-modal.js");
  const cat = catalogHtml({ accountsByFamily: { codebuddy: 2, capy: 1 } });
  // 独立属性形态：class 值闭合后，data-group 作为**下一个**属性出现（中间只有空白）
  const groups = [...cat.matchAll(/<div class="channel-wall__group"\s+data-group="([^"]+)">/g)].map((m) => m[1]);
  const want = ["owned", "rest"];
  const missing = want.filter((g) => !groups.includes(g));
  if (missing.length === 0) {
    console.log(`⑪ 目录属性：组标题带独立的 data-group（${groups.join(", ")}）`);
  } else {
    fail("(catalog)", "⑪ 目录属性", `组标题缺少独立属性 data-group=${JSON.stringify(missing)}；实际匹配到 ${JSON.stringify(groups)}。多半是把属性拼进了 class 值（引号错位）`);
  }
  // 搜索框 / 空态 / 根容器：各有 data-* 锚点，被同样手法拼坏就选不到
  for (const sel of ["data-catalog-search", "data-catalog-empty", "data-catalog"]) {
    const ok = new RegExp(`<\\w+[^<>]*\\s${sel}(?=\\s|=|>)`).test(cat);
    if (!ok) fail("(catalog)", "⑪ 目录属性", `缺少独立属性 ${sel}`);
  }
} catch (err) {
  warn("(catalog)", "⑪ 目录属性", `catalogHtml 渲染失败：${err?.message || err}`);
}

// ════════════════════════════════════════════════════════════
// ⑫ KimiWork 发码必须带易盾 validate（渠道契约）
//    背景（2026-11-24 用户实测 REASON_ACCOUNT_CAPTCHA_VERIFY_FAILED）：
//    SendVerifyCode 必带 captcha.validate，validate 只能由面板内嵌的易盾 SDK 产出。
//    C3 迁移删旧 accounts.js 时把「桥」（shim + ensureKimiworkCaptcha + verify）
//    一起删了 —— 后端 kimiworkSendSms(phone, cc, captcha)、透明代理、loader、
//    路由全都在，唯独 sendKimiworkSms 只发 { phone }。短信登录从此 100% 失败，
//    而所有护栏全绿（每一段代码各自都对，只是没连起来）。
//    判据：login-actions 的 sendKimiworkSms 函数体里必须同时出现
//      ① 对 kimiwork-captcha 组件的 import（桥的来源）
//      ② verify( 调用（显式触发，bind 模式自动触发不生效）
//      ③ 发码请求体里带 captcha 字段
//    且桥文件必须存在并导出 ensureKimiworkCaptcha。
// ════════════════════════════════════════════════════════════
{
  const fnBody = (src, name) => {
    const re = new RegExp(`export\\s+async\\s+function\\s+${name}\\s*\\(`);
    const m = re.exec(src);
    if (!m) return "";
    const start = src.indexOf("{", m.index);
    let depth = 0;
    for (let i = start; i < src.length; i += 1) {
      if (src[i] === "{") depth += 1;
      else if (src[i] === "}" && (depth -= 1) === 0) return src.slice(start, i + 1);
    }
    return "";
  };
  // 只在代码态匹配（注释里也提到了 verify / captcha，不剥会假通过）
  const send = stripComments(fnBody(ACTIONS_SRC, "sendKimiworkSms"));
  const bridgePath = join(ROOT, "web/js/components/kimiwork-captcha.js");
  // ★ 桥文件也必须剥注释：它的 JSDoc 里恰好提到了 `mode:"bind"`、
  //   `XMLHttpRequest.prototype.open`、`window.fetch` 等关键词 —— 不剥的话
  //   把实现全删、只留注释也能假通过（与 ⑩ 同一类坑）。
  const bridgeSrc = existsSync(bridgePath) ? stripComments(readFileSync(bridgePath, "utf8")) : "";
  const checks = [
    ["桥文件存在", existsSync(bridgePath)],
    ["桥导出 ensureKimiworkCaptcha", /export\s+function\s+ensureKimiworkCaptcha\b/.test(bridgeSrc)],
    ["桥带网络 shim（script.src / XHR.open / fetch）", /HTMLScriptElement\.prototype,\s*"src"/.test(bridgeSrc) && /XMLHttpRequest\.prototype\.open/.test(bridgeSrc) && /window\.fetch\s*=/.test(bridgeSrc)],
    ["桥用 mode:bind（verify() 只在 bind 下可调）", /mode:\s*"bind"/.test(bridgeSrc)],
    ["sendKimiworkSms 引入桥", /kimiwork-captcha\.js/.test(send)],
    ["sendKimiworkSms 显式调 verify()", /\.verify\(/.test(send)],
    ["发码请求体带 captcha", /captcha:\s*\{/.test(send)],
    // 关弹层清理（2026-11-24 审查 B6）：校验到一半关弹层，滑块挂在 body 上不跟着消失、
    // 挂起的 verify() 不返回 → 重开弹层再点发码静默无响应。这条接线也要钉住。
    ["桥导出 abortKimiworkCaptcha", /export\s+function\s+abortKimiworkCaptcha\b/.test(bridgeSrc)],
    ["stopActiveLogin 调 abortKimiworkCaptcha", /abortKimiworkCaptcha\(\)/.test(stripComments(WIRE_SRC))],
  ];
  const bad = checks.filter(([, ok]) => !ok).map(([n]) => n);
  if (bad.length === 0) {
    console.log(`⑫ KimiWork 易盾契约：${checks.length} 项全部成立（桥在、verify 显式触发、请求带 validate）`);
  } else {
    fail("kimiwork", "⑫ 易盾契约", `缺 ${bad.length} 项：${bad.join(" · ")} —— 短信登录会恒回 20101 REASON_ACCOUNT_CAPTCHA_VERIFY_FAILED`);
  }
}

// ════════════════════════════════════════════════════════════
// ⑬ DuMate 卡 × 「网页内登录」能力状态（登录体验批 W，审查 P1/P2 后更新）
//
// ── 为什么护栏要管这个
//   这张卡的形态**由服务端能力决定**：能力可用时第一页是「网页内登录」+「开始登录」，
//   不可用时这一页消失、默认落到「粘贴 Cookie」并写一行原因。任何一态退化，用户就会
//   看到「点登录没反应」或者「主路径不见了」—— 而 ②⑤⑦ 那些通用规则只看得到其中一种。
//
// ── 断言口径（对真实渲染产物，不 grep 源码）
//   · ok:true  → 三页、默认「网页内登录」、唯一主按钮是 remote-login-start，
//                且**没有**「在服务器上打开登录窗口」这个旧主按钮（避免两条主路径打架）；
//   · 还没查到（readiness=null）→ 也必须是三页且默认 web，主按钮存在但 **disabled**
//                （审查 P1：首帧就在 web 待定态，结果到手只启用不换页）；
//   · 每种不可用 code → 没有 web 页、默认 cookie、原因文案逐字正确（字面量，见下）；
//   · 查询失败（unknown）→ 同「不支持」，且卡片仍是一张合法登录卡（有 data-card-kind）；
//   · remoteOpen → 唯一动作是 remote-login-cancel（防开第二个会话），且没有
//                remote-login-start；**高级方式页也不许再给 login-start**（审查 P2-3）。
// ════════════════════════════════════════════════════════════
{
  const { remoteTabsOf } = await import("../web/js/ui/dumate-remote.js");
  const webCard = loginCardFor("dumate", { remoteReadiness: { ok: true, code: null } });
  const tabsOf = (html) => [...html.matchAll(/data-act="login-mode"[^>]*data-mode="([^"]+)"/g)].map((m) => m[1]);
  const onTabOf = (html) => (html.match(/class="chip is-on"[^>]*data-mode="([^"]+)"/) || [])[1];

  // (a) 可用
  const webTabs = tabsOf(webCard);
  if (webTabs.join(",") !== remoteTabsOf({ ok: true }).map(([id]) => id).join(",")) {
    fail("dumate", "⑬ 网页内登录形态", `ok:true 时标签页应为「网页内登录/粘贴 Cookie/高级方式」，实际 ${JSON.stringify(webTabs)}`);
  }
  if (onTabOf(webCard) !== "web") fail("dumate", "⑬ 网页内登录形态", `ok:true 时默认标签页应为 web，实际 ${onTabOf(webCard)}`);
  if (!/data-act="remote-login-start"/.test(webCard)) fail("dumate", "⑬ 网页内登录形态", "ok:true 时缺少「开始登录」（data-act=remote-login-start）");
  if (/data-act="login-start"/.test(webCard)) fail("dumate", "⑬ 网页内登录形态", "ok:true 时仍渲染旧的「在服务器上打开登录窗口」主按钮 —— 两条主路径打架");
  if (!/class="[^"]*btn--primary[^"]*"[^>]*data-act="remote-login-start"|data-act="remote-login-start"[^>]*class="[^"]*btn--primary/.test(webCard)) {
    fail("dumate", "⑬ 网页内登录形态", "「开始登录」不是主按钮（用户找不到主路径）");
  }
  if (/data-act="remote-login-start"[^>]*\bdisabled\b/.test(webCard)) fail("dumate", "⑬ 网页内登录形态", "ok:true 时「开始登录」不该是禁用的");

  // (a2) 还没查到（首帧）：三页 + 默认 web + 主按钮禁用（审查 P1 的机制）
  //      ★ 这条钉住「首帧不按 cookie 渲染」——否则能力到手那次重绘就是一次换视图，
  //        用户在查询途中切到 cookie 页粘的内容会被掀掉。
  const pendingCard = loginCardFor("dumate", {});
  if (tabsOf(pendingCard).join(",") !== "web,cookie,advanced") {
    fail("dumate", "⑬ 网页内登录形态", `能力未查到时也应是三页（待定态），实际 ${JSON.stringify(tabsOf(pendingCard))}`);
  }
  if (onTabOf(pendingCard) !== "web") fail("dumate", "⑬ 网页内登录形态", `能力未查到时默认页应为 web（待定），实际 ${onTabOf(pendingCard)}`);
  if (!/data-act="remote-login-start"[^>]*\bdisabled\b/.test(pendingCard)) {
    fail("dumate", "⑬ 网页内登录形态", "能力未查到时「开始登录」必须禁用（否则点了会打一个注定失败的 start）");
  }
  if (!/data-remote-checking/.test(pendingCard)) fail("dumate", "⑬ 网页内登录形态", "能力未查到时缺少「正在确认…」说明");
  if (/data-remote-reason/.test(pendingCard)) fail("dumate", "⑬ 网页内登录形态", "能力未查到时不该先写「不支持」（那是污名化）");

  // (b) 四种不可用 code：各自那行原因（**字面量**，不吃常量）+ 没有 web 页 + 默认 cookie
  //      ★ 审查 P2-2：上一版用 REMOTE_REASON_TEXT[code] 去断言渲染产物 = 自证
  //        （文案写错时两边一起错、照样绿）。这里改用独立字面量，文案一改就红。
  const EXPECTED_REASON = {
    disabled_by_admin: "管理员已关闭网页内登录",
    browser_missing: "服务器上没有安装浏览器",
    no_display: "服务器上没有虚拟显示",
    unknown: "服务器暂不支持网页内登录",
  };
  for (const [code, wanted] of Object.entries(EXPECTED_REASON)) {
    const html = loginCardFor("dumate", { remoteReadiness: { ok: false, code } });
    const tabs = tabsOf(html);
    if (tabs.includes("web")) fail("dumate", "⑬ 网页内登录形态", `code=${code} 时不应显示「网页内登录」标签页`);
    if (onTabOf(html) !== "cookie") fail("dumate", "⑬ 网页内登录形态", `code=${code} 时默认标签页应为 cookie，实际 ${onTabOf(html)}`);
    if (!html.includes(wanted)) fail("dumate", "⑬ 网页内登录形态", `code=${code} 时应写清原因「${wanted}」`);
    if (!/class="[^"]*muted tiny[^"]*"[^>]*data-remote-reason|data-remote-reason[^>]*class="[^"]*muted/.test(html)) {
      fail("dumate", "⑬ 网页内登录形态", `code=${code} 的原因行应带 data-remote-reason（12px 灰字）`);
    }
    if (!/data-act="import-submit"/.test(html)) fail("dumate", "⑬ 网页内登录形态", `code=${code} 时「粘贴 Cookie」的导入按钮不见了`);
  }

  // (c) 面板打开中：只有取消，没有第二个「开始登录」
  const openCard = loginCardFor("dumate", { remoteReadiness: { ok: true, code: null }, remoteOpen: true });
  if (!/data-act="remote-login-cancel"/.test(openCard)) fail("dumate", "⑬ 网页内登录形态", "面板打开中应给「取消」（data-act=remote-login-cancel）");
  if (/data-act="remote-login-start"/.test(openCard)) fail("dumate", "⑬ 网页内登录形态", "面板打开中仍给「开始登录」—— 用户会开出第二个会话");
  if (!/登录进行中/.test(openCard)) fail("dumate", "⑬ 网页内登录形态", "面板打开中应显示「登录进行中…」");

  // (c2) 面板打开中的「高级方式」页：不许再给「在服务器上打开登录窗口」（审查 P2-3）
  //      两条开窗路径并存 → 用户在面板开着时又开一个服务器浏览器窗口 = 两个会话。
  const advOpen = loginCardFor("dumate", { remoteReadiness: { ok: true, code: null }, remoteOpen: true, mode: "advanced" });
  if (/data-act="login-start"/.test(advOpen)) {
    fail("dumate", "⑬ 网页内登录形态", "面板打开中「高级方式」页仍给「在服务器上打开登录窗口」—— 会开出第二个会话");
  }
  if (!/data-act="remote-login-cancel"/.test(advOpen)) fail("dumate", "⑬ 网页内登录形态", "面板打开中「高级方式」页必须保留取消入口");
  // 面板没开时这一页的主按钮必须还在（不能为了这条把它整体删掉）
  const advIdle = loginCardFor("dumate", { remoteReadiness: { ok: true, code: null }, mode: "advanced" });
  if (!/data-act="login-start"/.test(advIdle)) {
    fail("dumate", "⑬ 网页内登录形态", "面板没开时「高级方式」页应保留「在服务器上打开登录窗口」");
  }

  // (d) 两个新 act 必须在 wire 的 act 白名单里（否则点了连 dispatch 都进不来）
  for (const act of ["remote-login-start", "remote-login-cancel"]) {
    if (!ACT_WHITELIST || !ACT_WHITELIST.includes(act)) fail("dumate", "⑬ act 白名单", `data-act="${act}" 不在 wire 白名单里 → 按钮是死的`);
  }
  if (fails.filter((f) => f.rule === "⑬ 网页内登录形态" || f.rule === "⑬ act 白名单").length === 0) {
    console.log("⑬ DuMate 网页内登录：可用/待定/四种不可用/打开中（含高级页无第二开窗）—— 全部成立");
  }
}

// ════════════════════════════════════════════════════════════
// 5. login-actions 读的输入框 id 必须真实存在
// ════════════════════════════════════════════════════════════
const actionIds = [...new Set(
  [...ACTIONS_SRC.matchAll(/(?:dom\.get|querySelector|closest)\(\s*"#([a-zA-Z0-9_-]+)"/g)].map((m) => m[1]),
)];
for (const id of actionIds) {
  if (!renderedIds.has(id)) {
    fail("(login-actions)", "⑥ 输入框 id", `login-actions.js 读 #${id}，但 36 张卡里没有任何一张输出这个 id`);
  }
}

// ════════════════════════════════════════════════════════════
// 6. 汇总
// ════════════════════════════════════════════════════════════
console.log(`\n登录弹层冒烟：${providers.length} 个 provider，共 ${totalStates} 次渲染（状态集按每张卡自己的 mode 展开）`);
console.log(`多模式卡：${modeSummary.length ? modeSummary.join("  ") : "（无）"}`);
console.log(`wire act 白名单（${ACT_WHITELIST ? ACT_WHITELIST.length : "?"} 项）：${ACT_WHITELIST ? ACT_WHITELIST.join(", ") : "提取失败"}`);
console.log(`login-actions 读取的输入框 id：${actionIds.length} 个`);
console.log(`③ 落点验证统计：全局 act ${actVerified.global} 处｜provider 分支 ${actVerified.providerBranch} 处｜其余待人工确认 ${actVerified.includesOrGeneric} 处`);
console.log(`FLOW_MODULES 覆盖的 provider：${[...FLOW_MODULE_PROVIDERS].join(", ") || "（无）"}\n`);

if (warns.length) {
  console.log(`—— WARN（需人工确认，不算失败）：${warns.length}`);
  const byKey = new Map();
  for (const w of warns) {
    const k = `${w.provider}｜${w.rule}`;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(w.detail);
  }
  for (const [k, ds] of byKey) console.log(`  ${k} — ${ds.slice(0, 3).join("；")}${ds.length > 3 ? ` …共 ${ds.length}` : ""}`);
  console.log("");
}

if (fails.length) {
  console.log(`★ FAIL：${fails.length}`);
  const byRule = new Map();
  for (const f of fails) {
    if (!byRule.has(f.rule)) byRule.set(f.rule, []);
    byRule.get(f.rule).push(f);
  }
  for (const [rule, list] of byRule) {
    console.log(`\n  [${rule}] ${list.length} 处`);
    for (const f of list) console.log(`    ${String(f.provider).padEnd(18)} ${f.detail}`);
  }
  console.log("");
  process.exit(1);
}

console.log("✓ 全部通过：按钮有落点、tab 能切换、输入框 id 可读、卡型与链路一致。");
process.exit(0);
