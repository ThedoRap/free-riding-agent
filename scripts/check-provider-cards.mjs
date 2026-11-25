#!/usr/bin/env node
/**
 * 41 provider 卡片可达性检查
 *
 * ── 这个脚本存在的唯一理由
 * 旧的 `loginCard` 有两层分派（family 层 16 分支 + provider 层 8 分支），末尾 `return ""` 兜底。
 * 于是「漏实现某个 provider」不会报错，只会静默显示「只有导入卡」。
 * 更隐蔽的是：`openAuthModal(family, cfg.channels[0].provider)` 写死第一个 provider，
 * 而 `authSection` 内部没有 provider 切换控件 —— 9 个多 provider 渠道的第 2 个 provider
 * 在「添加账号」弹层里根本选不到，且没有任何提示。
 *
 * 这类缺陷前三类验证都抓不到：
 *   ui-audit    查「已有元素是否合理」，不查「该有的元素是否存在」
 *   node --test 查「代码是否符合契约」，不查「功能是否可达」
 *   截图        查「页面看起来对不对」，不查「某条路径能否走通」
 * 所以单独做这一层：路径可达性。
 *
 * ── 用法
 *   node scripts/check-provider-cards.mjs --base http://127.0.0.1:8799 --mode old
 *   node scripts/check-provider-cards.mjs --base http://127.0.0.1:8799 --mode demo
 *   node scripts/check-provider-cards.mjs --base ... --json
 *
 * ── 判定四类（Lead 定）
 *   ✓ 达标
 *   ✗ 无任何入口        （既无登录 UI 也无导入卡 —— 致命）
 *   ✗ 多provider未暴露  （渠道有多个 provider，弹层里选不到该 provider —— 功能缺失）
 *   ⚠ 标记与事实不一致  （事实是仅导入，但 FAMILIES 未标 apiKeyOnly）
 *
 * ── 退出码
 *   0 = 无 ✗
 *   1 = 有 ✗（⚠ 不算失败）
 */
import { chromium } from "playwright-core";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// ══════ CLI 参数 ══════
const argv = process.argv.slice(2);
const getArg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const BASE = getArg("base", "http://127.0.0.1:8799");
const MODE = getArg("mode", "demo");   // 只支持 demo（见下方 --mode old 的处理）
const JSON_OUT = argv.includes("--json");
const OUT = getArg("out", "");
const CHROME = getArg("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe");

// ══════════════════════════════════════════════════════════
// ★ --mode old 已删除（C3，2026-11）
// ──────────────────────────────────────────────────────────
// 删 pages/accounts.js 后，「旧实现」这个被测对象不存在了。
// 如果保留分支，--mode old 会永远 exit 2（页面打不开），而没人知道为什么。
// 所以：显式报「旧实现已删除」并 exit 2（工具失败，不是产品缺陷）。
if (MODE === "old") {
  console.error("★ 旧的 --mode old 已删除（C3 完成时移除）");
  console.error("");
  console.error("  原因：web/js/pages/accounts.js 已在 C3 删除，");
  console.error("        ROUTES.accounts.impl 指向 pages-v2/accounts.js。");
  console.error("        「旧实现」不再是被测对象，保留分支只会永远 exit 2。");
  console.error("");
  console.error("  现在只有 --mode demo（真实 #/accounts 页面 + 弹层）。用法：");
  console.error("    node scripts/check-provider-cards.mjs --base http://127.0.0.1:8799 --mode demo");
  console.error("");
  console.error("  ★ 这是工具失败（exit 2），不是产品缺陷（exit 1）。");
  process.exit(2);
}
if (MODE !== "demo") {
  console.error(`★ 未知 mode="${MODE}"（只支持 demo）`);
  process.exit(2);
}

// ══════════════════════════════════════════════════════════
// 登录可用分派表（静态读取，不点页面）
// ──────────────────────────────────────────────────────────
// ★ 为什么需要这一列
//   「卡片可达」只验渲染（有 data-card-kind / 有 login-start 按钮）。
//   实测教训：codebuddy-cn 卡片可达 ✓，但它一度不在任何分派表中
//   → 点「登录」只 toast「暂未接入」，是功能缺失，而旧检查报「✓ 达标」。
//   → 指标名与判据必须写明「验的是哪一层」。
//
// 判定来源（三处，取自代码事实）：
//   ① FLOW_MODULES 的 key（ui/auth-modal-wire.js）—— 11 个精细流程
//   ② START_ENDPOINTS 的 key（accounts/login-actions.js）—— 17 个通用调度
//   ③ wire 里显式的 provider === "..." 分支 —— 多步端点 / 独立组件
// ══════════════════════════════════════════════════════════
const WIRE_SRC = existsSync(join(ROOT, "web/js/ui/auth-modal-wire.js"))
  ? readFileSync(join(ROOT, "web/js/ui/auth-modal-wire.js"), "utf8").replace(/\r\n/g, "\n")
  : "";
const ACTIONS_SRC = existsSync(join(ROOT, "web/js/accounts/login-actions.js"))
  ? readFileSync(join(ROOT, "web/js/accounts/login-actions.js"), "utf8").replace(/\r\n/g, "\n")
  : "";

/** 从源码块里抓 key（形如 key: () => … 或 key: { path: … }） */
function keysOf(src, startMark, endMark) {
  if (!src) return [];
  const a = src.indexOf(startMark);
  if (a < 0) return [];
  const b = endMark ? src.indexOf(endMark, a) : -1;
  const seg = src.slice(a, b > 0 ? b : a + 4000);
  return [...new Set([...seg.matchAll(/["']?([a-z0-9-]+)["']?\s*:\s*(?:\(\)\s*=>|\{)/g)].map((m) => m[1]))];
}

const FLOW_KEYS = keysOf(WIRE_SRC, "const FLOW_MODULES = {", "};");
const ENDPOINT_KEYS = keysOf(ACTIONS_SRC, "export const START_ENDPOINTS = Object.freeze({", "});");
const OAUTH_PROVIDERS = ["codebuddy-cn", "codebuddy-intl"];
const KEYLESS_PROVIDERS = ["kilo-free", "opencode-zen-free"];
// wire 里的显式 provider 分支（多步 / 独立组件）
const EXPLICIT = [...new Set([...WIRE_SRC.matchAll(/provider\s*===\s*"([a-z0-9-]+)"/g)].map((m) => m[1]))];

/**
 * 该 provider 是否「登录可用」。
 * @returns {"ok" | "n/a" | "missing"}  n/a = apiKeyOnly（只走导入）
 */
function loginAvailableOf(provider, apiKeyOnly) {
  // custom 是「渠道管理」不是「添加账号」，没有登录流程也不该有
  if (provider === "custom") return "excluded";
  // 免密钥渠道（kilo-free / opencode-zen-free）没有登录也不该有：账号由
  // cli/serve.js 启动时自动补位，用户不需要任何操作。与 apiKeyOnly 同为 n/a，
  // 但要分开判 —— 它们连 Key 都不要，不是「只支持导入」。
  if (KEYLESS_PROVIDERS.includes(provider)) return "n/a";
  if (apiKeyOnly) return "n/a";
  if (FLOW_KEYS.includes(provider)) return "ok";
  if (ENDPOINT_KEYS.includes(provider)) return "ok";
  if (OAUTH_PROVIDERS.includes(provider)) return "ok";
  if (EXPLICIT.includes(provider)) return "ok";
  return "missing";
}

// ══════ 从旧代码提取 FAMILIES（family → providers + 标记）
// 新 demo 也复用这份清单：它是一个「声明」，不是「从 DOM 猜」。
// ★ 数据源要跟「被验证的页面」一致：
//   old  模式 → 旧 accounts.js 的 FAMILIES（旧页面的真实标记，基线才有意义）
//   demo 模式 → 新 web/js/data/channels.js（新页面的真实标记）
// 用旧标记判新页面会得出「新页面标记不一致」的错误结论。
let famSeg;
if (MODE === "demo") {
  const DATA = readFileSync(join(ROOT, "web/js/data/channels.js"), "utf8").replace(/\r\n/g, "\n");
  // 新文件是扁平数组，逐条 provider 转成旧 FAMILIES 段同构的文本以便复用下面的解析
  // ★ 2026-11-24：原正则要求四个字段在**同一行**，于是多行书写的条目
  //   （kilo / opencode-zen-free / amazonquick 这类带 notice 的对象）会被整条漏掉
  //   —— 护栏「provider 总数」因此少算 3 个，基线一改就误报「总数下降」。
  //   改成允许字段之间有换行与任意空白（对象体内不含嵌套对象，用 [^{}]* 足够）。
  const rows = [...DATA.matchAll(
    /{[^{}]*?family:\s*"([^"]+)"[^{}]*?familyLabel:\s*"([^"]+)"[^{}]*?provider:\s*"([^"]+)"[^{}]*?label:\s*"([^"]+)"[^{}]*?}/g,
  )];
  const byFam = new Map();
  for (const m of rows) {
    if (!byFam.has(m[1])) byFam.set(m[1], { label: m[2], chans: [] });
    const rec = byFam.get(m[1]);
    rec.chans.push(`{ provider: "${m[3]}", label: "${m[4]}" }`);
  }
  const keyOnly = new Set(["ollama", "opencode-zen", "opencode-go", "opendesign", "commandcode"]);
  famSeg = [...byFam.entries()].map(([fam, v]) => {
    const apiKeyOnly = v.chans.length > 0 && v.chans.every((c) => [...keyOnly].some((k) => c.includes(`"${k}"`)));
    return `  ${fam}: {\n    label: "${v.label}",\n    channels: [${v.chans.join(", ")}],\n    ${apiKeyOnly ? "apiKeyOnly: true," : ""}\n    ${fam === "custom" ? "custom: true," : ""}\n  },`;
  }).join("\n");
} else {
  // ★ C3：旧 pages/accounts.js 已删除，这条分支是死代码。
  //   保留它会在删文件后 readFileSync 抛 ENOENT（看起来像工具坏了）。
  //   MODE 现在只有 demo，永远走不到这里；显式报错以免将来有人重新引入 old 模式。
  console.error("★ 内部错误：MODE 不是 demo 却走到了「读旧 FAMILIES」分支");
  console.error("   旧 pages/accounts.js 已在 C3 删除。这不该发生，请报 bug。");
  process.exit(2);
}

const FAMILIES = [];
{
  const re = /^  ([a-zA-Z0-9_-]+): \{$/gm;
  const keys = [];
  let m;
  while ((m = re.exec(famSeg)) !== null) keys.push({ key: m[1], idx: m.index });
  for (let i = 0; i < keys.length; i++) {
    const from = keys[i].idx;
    const to = i + 1 < keys.length ? keys[i + 1].idx : famSeg.length;
    const seg = famSeg.slice(from, to);
    FAMILIES.push({
      family: keys[i].key,
      label: (/label:\s*"([^"]+)"/.exec(seg) || [])[1] || keys[i].key,
      providers: [...seg.matchAll(/provider:\s*"([^"]+)"/g)].map((x) => x[1]),
      providerLabels: [...seg.matchAll(/provider:\s*"([^"]+)"\s*,\s*label:\s*"([^"]+)"/g)].map((x) => ({ provider: x[1], label: x[2] })),
      apiKeyOnly: /apiKeyOnly:\s*true/.test(seg),
      custom: /custom:\s*true/.test(seg),
      hidden: /hidden:\s*true/.test(seg),
    });
  }
}

// commandcode 事实是仅导入，但 FAMILIES 未标记。脚本按「事实 > 标记」判定，
// 并在 ⚠ 里报出这个不一致（Lead 定的规则：修标记，不保留特例）。
const FACT_APIKEY_ONLY = new Set(["ollama", "opencode-zen", "opencode-go", "opendesign", "commandcode"]);

const LOGIN_BTN_RE = /登录|授权|扫码|二维码|发送验证码|获取验证码|获取设备码|开始|打开|继续|生成微信二维码|刷新二维码/;

// ══════ 打开弹层 + 量弹层 B ══════
async function openCatalog(page) {
  return page.evaluate(() => {
    const b = document.querySelector('[data-act="open-catalog"]');
    if (!b) return false;
    b.click();
    return true;
  });
}

async function pickFamily(page, family) {
  if (MODE === "demo") {
    // demo 页暴露了 window.__demo.pickFamily —— 直接切，不依赖点击时序
    const ok = await page.evaluate((fam) => {
      if (typeof window.__demo?.pickFamily !== "function") return false;
      window.__demo.pickFamily(fam);
      return true;
    }, family);
    await page.waitForTimeout(250);
    return { clicked: ok };
  }
  const opened = await openCatalog(page);
  if (!opened) return { err: "open-catalog 按钮未找到" };
  await page.waitForTimeout(350);
  const clicked = await page.evaluate((fam) => {
    const card = document.querySelector(`#modal-root .provider-card[data-family-tab="${fam}"]`);
    if (!card) return false;
    card.click();
    return true;
  }, family);
  await page.waitForTimeout(650);
  return { clicked };
}

async function measureBody(page) {
  return page.evaluate((reSrc) => {
    const root = document.querySelector("#modal-root");
    // demo 页：内容在 #auth-body 里（外面是 [data-auth-modal-body] 包装）
    // 旧页：内容直接是 [data-auth-modal-body] 本身
    const body = root?.querySelector("[data-auth-modal]") || root?.querySelector("[data-auth-modal-body]") || root;
    if (!body) return { empty: true };
    const re = new RegExp(reSrc);
    // 旧页：.auth-card.login-card + [data-import-submit]
    // 新 demo：data-card-kind="login|import" + data-act="login-start|import-submit"
    // 两套都要认 —— 否则「换了锚点」会被读成「功能缺失」。
    const loginCards =
      body.querySelectorAll(".auth-card.login-card").length +
      body.querySelectorAll('[data-card-kind="login"]').length;
    const importForms =
      body.querySelectorAll("[data-import-submit]").length +
      body.querySelectorAll('[data-card-kind="import"]').length +
      body.querySelectorAll('[data-act="import-submit"]').length;
    const loginBtns = [...body.querySelectorAll("button")].filter((b) => {
      if (b.disabled) return false;
      if (b.dataset.act === "login-start") return true;   // 新代码：锚点优先
      return re.test((b.textContent || "").trim());        // 旧代码：按文案兜底
    }).length;
    // 旧页用 [data-channel-tab]，新 demo 用 data-act="pick-provider"
    // ★ 注意：querySelectorAll 返回 NodeList，必须先展开成数组才能 .map ——
    //   直接 x.map 会抛 TypeError，而且它跑在 page.evaluate 里，node --check 查不出。
    const channelTabs = [
      ...[...body.querySelectorAll("[data-channel-tab]")].map((t) => ({ id: t.dataset.channelTab, label: (t.textContent || "").trim() })),
      ...[...body.querySelectorAll('[data-act="pick-provider"]')].map((t) => ({ id: t.dataset.provider, label: (t.textContent || "").trim() })),
    ];
    const keylessCards = body.querySelectorAll('[data-card-kind="keyless"]').length;
    return { empty: false, loginCards, importForms, loginBtns, channelTabs, keylessCards };
  }, LOGIN_BTN_RE.source);
}

async function closeModal(page) {
  await page.evaluate(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const root = document.querySelector("#modal-root");
    if (root) root.innerHTML = "";
  });
  await page.waitForTimeout(220);
}

async function measureProviderInModal(page, family, provider) {
  const tabs = await page.evaluate((p) => {
    const tab = document.querySelector(`#modal-root [data-channel-tab="${p}"]`)
      || document.querySelector(`#modal-root [data-act="pick-provider"][data-provider="${p}"]`);
    if (!tab) return false;
    tab.click();
    return true;
  }, provider);
  await page.waitForTimeout(500);
  const m = await measureBody(page);
  return { tabFound: tabs, ...m };
}

/**
 * ══════════════════════════════════════════════════════════════
 * 基线 —— 显式声明，不从「上次跑的值」推断。
 * ══════════════════════════════════════════════════════════════
 *
 * 为什么写死：这个脚本的失效模式是「整体崩了」（41 → 0），不是「单条误报」。
 * 造静态 HTML 快照 fixtures 会过期（channels.js 加 provider 后快照不更新 → 假失败），
 * 所以用基线：provider 总数减少 / 可达数减少时必须手动改这个常量。
 *
 * provider 正常增长时（channels.js 新增渠道）→ 手动改这里的数字，
 * commit message 写明「provider 41 → N」，并说明为什么增长。
 * ══════════════════════════════════════════════════════════════
 */
const BASELINE = Object.freeze({
  providers: 47,     // FAMILIES 展开后的 provider 总数（不含 hidden）—— 与 MODE 无关
                     // ★ 2026-11-24：41 → 47（+2 免密钥、+LobsterAI、+Capy、+Amazon Quick 等；
                     //   以 web/js/data/channels.js 的 PROVIDERS 实际条数为准）
  // ★ reachable 必须按 MODE 分开，否则会在我方引入假阳性：
  //   实测 --mode old → ok=31（9 个「多 provider 未暴露」+ 1 个「标记不一致」
  //   是旧 pages/accounts.js 的已知缺陷，见 task-13 的旧基线 ✓31 / ✗9 / ⚠1）。
  //   若两个模式共用一个 41，old 模式必然报「可达数下降」，
  //   而那不是产品退化 —— 会驱使人去查一个不存在的问题。
  //   这正是本 commit 要防的「假阳性」，只是换了个位置。
  reachableByMode: Object.freeze({
    // ★ C3：old 基线已随旧实现一起删除（删了被测对象，基线就失去意义）
    demo: 47,
  }),
});

/** 退出码语义 */
const EXIT_OK = 0;          // 全部达标
const EXIT_PRODUCT = 1;     // 产品有缺陷
const EXIT_TOOL = 2;        // 工具失败（不是产品问题）

// ══════ 主流程 ══════
async function run() {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await ctx.newPage();
  const pageErrs = [];
  page.on("pageerror", (e) => pageErrs.push(e.message));
  await page.addInitScript(() => { try { localStorage.setItem("fwg-theme", "light"); } catch {} });

  const url = MODE === "demo" ? `${BASE}/auth-demo.html?theme=light` : `${BASE}/#/accounts`;

  // ── 加载阶段：两段都要能失败并被区分，不能静默吞掉
  //   ① 导航（page.goto）—— 连不上 / 超时
  //   ② 内容就绪（waitForSelector / waitForFunction）—— 连上了但页面没渲染好
  //   ★ 原代码只在 ② 处 `.catch(() => {})` 把超时吞掉后继续执行 →
  //     每个 family 的 pickFamily 都 picked.clicked = false
  //     → 47 行全「✗ 无任何入口」→ exit 1 → **误诊为产品缺陷**。
  //     这是假阳性：人看到 47 个 ✗ 会去改好的代码。
  const loadTimeout = MODE === "old" ? 90000 : 20000;
  let navErr = null;
  let waitErr = null;

  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: Math.max(30000, loadTimeout) });
  } catch (e) {
    navErr = e.message.split("\n")[0];
  }

  let loadOk = false;
  if (!navErr) {
    loadOk = MODE === "old"
      ? await page.waitForSelector("#view .acc-tbl, #view .provider-wall, #view .empty", { timeout: loadTimeout })
          .then(() => true).catch((e) => { waitErr = e.message.split("\n")[0]; return false; })
      : await page.waitForFunction(() => typeof window.__demo?.pickFamily === "function", { timeout: loadTimeout })
          .then(() => true).catch((e) => { waitErr = e.message.split("\n")[0]; return false; });
  }

  if (!loadOk) {
    console.error("★ 工具失败 —— 页面未能加载（这不是产品缺陷）");
    console.error(`   阶段: ${navErr ? "① 导航失败" : "② 内容就绪失败"}`);
    console.error(`   模式=${MODE}  地址=${url}  超时=${loadTimeout}ms`);
    if (navErr) console.error(`   导航错误: ${navErr}`);
    if (waitErr) console.error(`   内容错误: ${waitErr}`);
    if (pageErrs.length) console.error(`   页面错误 ${pageErrs.length} 条: ${pageErrs.slice(0, 3).join(" | ")}`);
    console.error("   请先确认：① BASE 服务在跑  ② 页面能打开  ③ CHROME 路径正确  ④ MODE 选对");
    console.error("   ★ 这是工具失败，退出码 2；产品缺陷才是退出码 1。不要据此改产品代码。");
    console.error("   ★ 人工升级路径：如果确认服务在跑、页面能手动打开、CHROME 路径正确，");
    console.error("     但仍然全部不可达，请人工打开页面看一眼 —— 可能是产品真的坏了（罕见但可能）。");
    console.error("     这种情况请先人工确认，再决定是否改产品代码（改完把结论写进 commit message）。");
    await ctx.close();
    await browser.close();
    process.exit(EXIT_TOOL);
  }
  await page.waitForTimeout(MODE === "old" ? 3000 : 400);

  const rows = [];
  for (const f of FAMILIES) {
    if (f.hidden) continue;
    const picked = await pickFamily(page, f.family);
    if (picked.err || !picked.clicked) {
      rows.push({ family: f.family, provider: f.providers[0], err: picked.err || "渠道卡未找到", verdict: "✗ 无任何入口" });
      await closeModal(page);
      continue;
    }

    const first = await measureBody(page);
    const tabCount = (first.channelTabs || []).length;

    for (let i = 0; i < f.providers.length; i++) {
      const provider = f.providers[i];
      let m;
      if (i === 0) {
        m = { tabFound: f.providers.length > 1, ...first };
      } else {
        m = await measureProviderInModal(page, f.family, provider);
      }

      const hasLoginUi = (m.loginCards || 0) >= 1 || (m.loginBtns || 0) >= 1;
      const hasImport = (m.importForms || 0) >= 1;
      // ★ 2026-11-24：免密钥渠道（kilo-free / opencode-zen-free）既没有登录卡也没有
      //   导入卡 —— 弹层给的是一张「开箱即用」说明卡（data-card-kind="keyless"，
      //   auth-modal.js 的 KEYLESS_PROVIDERS 分支）。原先这里不认它，判成
      //   「✗ 无任何入口」；两个渠道一直存在但这条检查在它们身上是假阳性。
      const hasKeylessCard = (m.keylessCards || 0) >= 1;
      const factApiKeyOnly = FACT_APIKEY_ONLY.has(provider);
      const markedApiKeyOnly = f.apiKeyOnly;

      // ── 四类判定
      let verdict;
      if (f.custom) {
        verdict = "✓ 达标";
      } else if (!hasLoginUi && !hasImport && !hasKeylessCard) {
        verdict = "✗ 无任何入口";
      } else if (f.providers.length > 1 && tabCount !== f.providers.length) {
        // 多 provider 但弹层里 tab 数不足 → 该 provider 选不到
        verdict = i > 0 ? "✗ 多provider未暴露" : "✓ 达标";
      } else if (factApiKeyOnly && !markedApiKeyOnly) {
        verdict = "⚠ 标记与事实不一致";
      } else {
        verdict = "✓ 达标";
      }

      const loginAvail = loginAvailableOf(provider, factApiKeyOnly);

      rows.push({
        provider,
        family: f.family,
        familyLabel: f.label,
        loginCards: m.loginCards || 0,
        importForms: m.importForms || 0,
        loginBtns: m.loginBtns || 0,
        tabCount,
        tabFound: m.tabFound,
        markedApiKeyOnly,
        factApiKeyOnly,
        verdict,
        loginAvail,
        note: f.providers.length > 1 ? `弹层 tab ${tabCount}/${f.providers.length}` : "",
      });
    }
    await closeModal(page);
  }

  await ctx.close();
  await browser.close();

  // ══════ 汇总输出 ══════
  const total = rows.length;
  const ok = rows.filter((r) => r.verdict === "✓ 达标").length;
  const noEntry = rows.filter((r) => r.verdict === "✗ 无任何入口").length;
  const notExposed = rows.filter((r) => r.verdict === "✗ 多provider未暴露").length;
  const mismatched = rows.filter((r) => r.verdict === "⚠ 标记与事实不一致").length;
  // ★ 三层指标必须分开报（Lead 拍板的判据）
  const apiKeyOnlyRows = rows.filter((r) => r.factApiKeyOnly);
  // ★ custom 不是 provider（它是「渠道管理」页，没有登录流程也不该有）
  //   把它算进「登录可用」分母会造成永久假阴性。
  const loginRows = rows.filter((r) => !r.factApiKeyOnly && r.provider !== "custom");
  const cardOkRows = rows.filter((r) => r.verdict !== "✗ 无任何入口");
  const loginOk = loginRows.filter((r) => r.loginAvail === "ok").length;
  const loginMissing = loginRows.filter((r) => r.loginAvail === "missing");
  // 「卡片可达 ✓ 但登录可用 ✗ 且非 apiKeyOnly」= 功能缺失（不是通过）
  const functionalGap = loginMissing.filter((r) => cardOkRows.includes(r));

  // ── 假阳性兜底：全部 ✗ 不可能是真实产品状态
  //   ★ 即使加载阶段那条漏了，这条也能兜住。
  if (total > 0 && ok === 0) {
    console.error("★ 疑似工具失败 —— " + total + " 个 provider 全部不达标");
    console.error("   47 个渠道同时缺入口不是真实的产品状态。这是假阳性。");
    console.error("   请检查：MODE 选对了吗？页面加载完成了吗？页面错误见上。");
    if (pageErrs.length) console.error(`   页面错误 ${pageErrs.length} 条: ${pageErrs.slice(0, 3).join(" | ")}`);
    console.error("   ★ 人工升级路径：如果确认服务在跑、页面能手动打开、CHROME 路径正确，");
    console.error("     但 N 个 provider 仍然全部不达标，请人工打开页面逐一看 ——");
    console.error("     可能是产品真的坏了（罕见但可能）。这种情况先人工确认，再决定改不改产品代码。");
    await ctx.close();
    await browser.close();
    process.exit(EXIT_TOOL);
  }

  // ── 基线自检（两条判据）
  const baselineProblems = [];
  if (total < BASELINE.providers) {
    baselineProblems.push({
      type: "provider 总数下降",
      detail: `基线 ${BASELINE.providers} 个 → 当前 ${total} 个（少 ${BASELINE.providers - total} 个）`,
      hint: "两种原因：\n" +
        "        ① channels.js 的 FAMILIES 被改（渠道被删或 hidden 变多）\n" +
        "        ② 解析逻辑写坏（FAMILIES 展开不对）\n" +
        "        若确认是「渠道真的减少了」，需要**手动改 BASELINE 常量**并写进 commit message。",
    });
  }
  const baselineReachable = BASELINE.reachableByMode[MODE];
  if (baselineReachable == null) {
    baselineProblems.push({
      type: "基线未定义该 MODE",
      detail: `BASELINE.reachableByMode 里没有 mode="${MODE}" 的基线值`,
      hint: "新增 MODE 时必须同步加基线（写死在脚本里，不从上次跑的值推断）。",
    });
  } else if (ok < baselineReachable) {
    const notOk = rows.filter((r) => r.verdict !== "✓ 达标");
    baselineProblems.push({
      type: "可达数下降",
      detail: `基线 ${baselineReachable} 个 → 当前 ${ok} 个（少 ${baselineReachable - ok} 个）`,
      hint: "未达标的 provider：\n" +
        notOk.map((r) => `          ${String(r.provider).padEnd(22)} ${r.verdict}  ${r.err || r.note || ""}`).join("\n"),
    });
  }

  if (JSON_OUT) {
    console.log(JSON.stringify({
      mode: MODE, base: BASE,
      baseline: { providers: BASELINE.providers, reachable: BASELINE.reachableByMode[MODE], mode: MODE },
      total, ok, noEntry, notExposed, mismatched,
      cardOk: cardOkRows.length, loginOk, loginTotal: loginRows.length,
      apiKeyOnlyTotal: apiKeyOnlyRows.length, functionalGap: functionalGap.map((r) => r.provider),
      baselineOk: baselineProblems.length === 0,
      rows, pageErrs,
    }, null, 1));
  } else {
    console.log(`provider 卡片可达性检查  mode=${MODE}  base=${BASE}`);
    console.log("─".repeat(104));
    console.log("provider              family         卡片可达  登录可用  登录卡 导入卡 弹层tab  判定");
    for (const r of rows) {
      const cardOk = r.verdict === "✓ 达标" ? "✓" : "✗";
      const loginCell = r.loginAvail === "ok" ? "✓" : (r.loginAvail === "n/a" ? "n/a" : (r.loginAvail === "excluded" ? "—" : "✗"));
      const tab = r.tabCount != null ? `${r.tabFound && r.tabCount ? "✓" : r.tabCount > 1 ? "?" : "-"}${r.note ? " " + r.note : ""}` : "-";
      console.log(
        `${String(r.provider).padEnd(21)} ${String(r.family).padEnd(15)} ${cardOk.padStart(8)} ${loginCell.padStart(9)} ${String(r.loginCards ?? "-").padStart(7)} ${String(r.importForms ?? "-").padStart(7)} ${String(tab).padStart(10)}  ${r.verdict}`
      );
    }
    console.log("─".repeat(104));
    console.log(`provider ${total} 个：✓ 卡片可达 ${ok}   ✗ 无入口 ${noEntry}   ✗ 多provider未暴露 ${notExposed}   ⚠ 标记不一致 ${mismatched}`);
    console.log("");
    console.log("★ 三层指标（必须分开读，不能把它们合并成「通过」）：");
    console.log(`  ① 卡片可达（验渲染：有 data-card-kind 元素）        ${cardOkRows.length} / ${total}`);
    console.log(`  ② 登录可用（验流程：在分派表里有对应分支）          ${loginOk} / ${loginRows.length}（apiKeyOnly ${apiKeyOnlyRows.length} 个标 n/a）`);
    console.log(`  ③ 导入可用（apiKeyOnly 渠道必须有 importCard）      ${apiKeyOnlyRows.filter((r) => r.importForms > 0).length} / ${apiKeyOnlyRows.length}`);
    if (functionalGap.length) {
      console.log("");
      console.log("★ 功能缺失（卡片可达 ✓ 但登录可用 ✗，且不是 apiKeyOnly）：");
      for (const r of functionalGap) console.log(`    ${String(r.provider).padEnd(20)} 有入口但点了没有流程 —— 这是功能缺失，不是通过`);
    }
    if (baselineProblems.length) {
      for (const p of baselineProblems) {
        console.log("");
        console.log(`★ 基线自检失败 —— ${p.type}`);
        console.log(`  ${p.detail}`);
        console.log(`  ★ ${p.hint}`);
      }
    } else {
      console.log(`基线自检：provider ${total}/${BASELINE.providers} · 可达 ${ok}/${BASELINE.reachableByMode[MODE]} ✓（mode=${MODE}）`);
    }
    if (pageErrs.length) console.log(`页面错误 ${pageErrs.length} 条: ${pageErrs.slice(0, 3).join(" | ")}`);

    const bad = rows.filter((r) => r.verdict.startsWith("✗"));
    if (bad.length) {
      console.log("\n失败明细：");
      for (const r of bad) console.log(`  ${String(r.provider).padEnd(20)} ${r.verdict}  ${r.err || r.note || ""}`);
    }
    const warn = rows.filter((r) => r.verdict.startsWith("⚠"));
    if (warn.length) {
      console.log("\n需修标记（功能可用，但标记与事实不一致）：");
      for (const r of warn) console.log(`  ${String(r.provider).padEnd(20)} 事实 apiKeyOnly，FAMILIES(${r.family}) 未标记`);
    }
  }

  if (OUT) writeFileSync(OUT, JSON.stringify({ mode: MODE, base: BASE, total, ok, noEntry, notExposed, mismatched, rows }, null, 1), "utf8");

  // ★ 总判据（Lead 拍板）：
  //   任一 provider「卡片可达 ✓ 但登录可用 ✗ 且非 apiKeyOnly」→ exit 1
  process.exit(
    noEntry > 0 || notExposed > 0 || baselineProblems.length > 0 || functionalGap.length > 0
      ? EXIT_PRODUCT
      : EXIT_OK
  );
}

run().catch((e) => {
  console.error(`★ 工具失败（不是产品缺陷）: ${e.message}`);
  process.exit(EXIT_TOOL);
});
