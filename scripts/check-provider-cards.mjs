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
const MODE = getArg("mode", "old");   // old | demo
const JSON_OUT = argv.includes("--json");
const OUT = getArg("out", "");
const CHROME = getArg("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe");

// ══════ 从旧代码提取 FAMILIES（family → providers + 标记）
// 新 demo 也复用这份清单：它是一个「声明」，不是「从 DOM 猜」。
const ACC_PATH = join(ROOT, "web/js/pages/accounts.js");
const ACC = readFileSync(ACC_PATH, "utf8").replace(/\r\n/g, "\n");
const famStart = ACC.indexOf("const FAMILIES");
const famEnd = ACC.indexOf("\nconst ", famStart + 20);
const famSeg = ACC.slice(famStart, famEnd > 0 ? famEnd : famStart + 20000);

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
    const body = root?.querySelector("[data-auth-modal-body]") || root;
    if (!body) return { empty: true };
    const re = new RegExp(reSrc);
    const loginCards = body.querySelectorAll(".auth-card.login-card").length;
    const importForms = body.querySelectorAll("[data-import-submit]").length;
    const loginBtns = [...body.querySelectorAll("button")].filter((b) => re.test((b.textContent || "").trim()) && !b.disabled).length;
    const channelTabs = [...body.querySelectorAll("[data-channel-tab]")].map((t) => ({
      id: t.dataset.channelTab,
      label: (t.textContent || "").replace(/\d+$/, "").trim(),
    }));
    return { empty: false, loginCards, importForms, loginBtns, channelTabs };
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
    const tab = document.querySelector(`#modal-root [data-channel-tab="${p}"]`);
    if (!tab) return false;
    tab.click();
    return true;
  }, provider);
  await page.waitForTimeout(500);
  const m = await measureBody(page);
  return { tabFound: tabs, ...m };
}

// ══════ 主流程 ══════
async function run() {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await ctx.newPage();
  const pageErrs = [];
  page.on("pageerror", (e) => pageErrs.push(e.message));
  await page.addInitScript(() => { try { localStorage.setItem("fwg-theme", "light"); } catch {} });

  const url = MODE === "demo" ? `${BASE}/preview.html?theme=light` : `${BASE}/#/accounts`;
  await page.goto(url, { waitUntil: "domcontentloaded" });
  if (MODE === "old") {
    await page.waitForSelector("#view .acc-tbl, #view .provider-wall, #view .empty", { timeout: 90000 }).catch(() => {});
    await page.waitForTimeout(3000);
  } else {
    await page.waitForTimeout(2000);
  }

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
      const factApiKeyOnly = FACT_APIKEY_ONLY.has(provider);
      const markedApiKeyOnly = f.apiKeyOnly;

      // ── 四类判定
      let verdict;
      if (f.custom) {
        verdict = "✓ 达标";
      } else if (!hasLoginUi && !hasImport) {
        verdict = "✗ 无任何入口";
      } else if (f.providers.length > 1 && tabCount !== f.providers.length) {
        // 多 provider 但弹层里 tab 数不足 → 该 provider 选不到
        verdict = i > 0 ? "✗ 多provider未暴露" : "✓ 达标";
      } else if (factApiKeyOnly && !markedApiKeyOnly) {
        verdict = "⚠ 标记与事实不一致";
      } else {
        verdict = "✓ 达标";
      }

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

  if (JSON_OUT) {
    console.log(JSON.stringify({ mode: MODE, base: BASE, total, ok, noEntry, notExposed, mismatched, rows, pageErrs }, null, 1));
  } else {
    console.log(`provider 卡片可达性检查  mode=${MODE}  base=${BASE}`);
    console.log("─".repeat(104));
    console.log("provider              family         登录卡 导入卡 登录按钮 弹层tab  判定");
    for (const r of rows) {
      const tab = r.tabCount != null ? `${r.tabFound && r.tabCount ? "✓" : r.tabCount > 1 ? "?" : "-"}${r.note ? " " + r.note : ""}` : "-";
      console.log(
        `${String(r.provider).padEnd(21)} ${String(r.family).padEnd(15)} ${String(r.loginCards ?? "-").padStart(5)} ${String(r.importForms ?? "-").padStart(6)} ${String(r.loginBtns ?? "-").padStart(8)} ${String(tab).padStart(10)}  ${r.verdict}`
      );
    }
    console.log("─".repeat(104));
    console.log(`provider ${total} 个：✓ ${ok}   ✗ 无入口 ${noEntry}   ✗ 多provider未暴露 ${notExposed}   ⚠ 标记不一致 ${mismatched}`);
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

  process.exit(noEntry > 0 || notExposed > 0 ? 1 : 0);
}

run().catch((e) => {
  console.error(`脚本失败: ${e.message}`);
  process.exit(2);
});
