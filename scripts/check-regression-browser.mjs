/**
 * 回归护栏检查 · 浏览器档（不进 CI，需 preview server + Chrome）
 *
 * ── 为什么单独一个文件
 *   CI 环境不一定有 Chrome（这轮多次因为「本地有 Chrome 但 CI 未必」绕过）
 *   → 默认档零浏览器依赖
 *   → 浏览器档单独开关，且不在 npm run check 里启用
 *
 * ── 退出码
 *   0 全过 · 1 有违规 · 2 无法执行（找不到 Chrome / 连不上 preview server）
 *
 * ── 覆盖
 *   fold   每个 details[open=false] 的子元素 height === 0（G5b 行为断言）
 *   rows   首屏可见行数 === 页面结构上限（G8）
 *   site   全站一致性：7 页 × 3 视口，内容宽 === 视口 − 244
 */

import { chromium } from "playwright-core";
import { existsSync } from "node:fs";

const BASE = process.env.PREVIEW_URL || "http://127.0.0.1:8799";
const CHROME = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";

if (!existsSync(CHROME)) {
  console.error(`○ 无法执行：找不到 Chrome（${CHROME}）`);
  console.error("  用 CHROME_PATH 环境变量指定，或跳过浏览器档。");
  process.exit(2);
}

const results = [];
const pass = (id, name, detail = "") => results.push({ id, name, ok: true, detail });
const fail = (id, name, detail = "") => results.push({ id, name, ok: false, detail });
const cannot = (id, name, detail = "") => results.push({ id, name, ok: null, detail });

// ── 探测 preview server
let browser;
try {
  browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const probe = await browser.newContext();
  const p = await probe.newPage();
  const res = await p.goto(`${BASE}/index.html`, { timeout: 8000 }).catch(() => null);
  await probe.close();
  if (!res) throw new Error("连不上");
} catch (err) {
  if (browser) await browser.close();
  console.error(`○ 无法执行：连不上 preview server（${BASE}）`);
  console.error("  先跑：npx serve web -l 8799   或   node scripts/preview.mjs");
  process.exit(2);
}

const PAGES = ["overview", "accounts", "apikeys", "quotas", "relays", "models", "groups", "logs", "lab", "settings"];
const VIEWPORTS = [
  { name: "1440", width: 1440, height: 900 },
  { name: "1920", width: 1920, height: 1080 },
  { name: "390", width: 390, height: 844 },
];

const MOCK = {
  "/api/accounts": { accounts: Array.from({ length: 60 }, (_, i) => ({ id: `a${i}`, label: `账号 ${i}`, provider: "codebuddy-cn", family: "codebuddy", enabled: true, status: "valid" })) },
  "/api/relays": { relays: Array.from({ length: 13 }, (_, i) => ({ id: `r${i}`, name: `relay-${i}`, type: "custom", url: `https://r${i}.example.com`, enabled: true, lastTest: { ok: true, status: "healthy" }, ips: [] })) },
  "/api/api-keys": { keys: [{ id: "k1", name: "k", tail: "ab", models: ["*"], enabled: true }] },
  "/api/groups": { groups: [{ id: "g1", name: "glm-5.3", strategy: "sticky", enabled: true, members: [{ provider: "codebuddy-cn", model: "glm-5.3", weight: 1 }] }] },
  "/api/quotas": { quotas: Array.from({ length: 60 }, (_, i) => ({ family: "codebuddy", label: `A${i}`, provider: "codebuddy-cn", quotas: { "Total Points": { total: 500, used: 50 } } })) },
  "/api/models": {
    total: 4, byProvider: { codebuddy: 4 },
    providers: [{ id: "codebuddy", label: "CodeBuddy", channels: [{ provider: "codebuddy-cn", label: "国内版" }], models: [
      { id: "m1", fullId: "cb/m1", name: "M1", rateMultiplier: 1, channels: [{ provider: "codebuddy-cn", label: "国内版", family: "codebuddy" }] },
    ] }],
  },
  "/api/logs": { logs: Array.from({ length: 50 }, (_, i) => ({ ts: new Date().toISOString(), protocol: "openai", model: "glm-5.3", family: "codebuddy", provider: "codebuddy-cn", status: 200, latencyMs: 2000, ttfbMs: 300, completionTokens: 100, promptTokens: 50, error: "" })), total: 120 },
  "/api/logs/stats": { totals: { requests: 120, success: 90, failed: 30, promptTokens: 6000, completionTokens: 12000, cachedTokens: 0, totalTokens: 18000 }, byProvider: [{ provider: "codebuddy-cn", totalTokens: 18000 }], byGroup: [{ group: "unknown", totalTokens: 18000 }], byKey: [{ keyId: "k1", keyName: "k", totalTokens: 18000 }], families: [{ family: "codebuddy", count: 120 }] },
  "/api/logs/report": { startDate: "2026-11-06", endDate: "2026-11-12", totals: { requests: 91, success: 84, failed: 7, totalTokens: 11900 }, streak: 7, cacheHitRate: 12.5, topModel: "glm-5.3", dailyTrend: [{ date: "2026-11-06", requests: 10, success: 9, failed: 1, tokens: 1500 }], heatmap: [{ date: "2026-11-06", requests: 10, tokens: 1500 }] },
  "/api/settings": { rtkEnabled: true, cavemanEnabled: false, cavemanLevel: "full", ponytailEnabled: false, ponytailLevel: "full", purgeEnabled: false, purgeRedteamKeys: [], purgeJailbreakKeys: [], purgeInject: "", purgeInjectByModel: {}, purgeSuppressedModels: [] },
};

async function openPage(route, vp) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 160)));
  await page.route("**/api/**", async (r) => {
    const url = r.request().url();
    const key = Object.keys(MOCK).find((k) => url.includes(k));
    await r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, data: key ? MOCK[key] : {} }) });
  });
  await page.goto(`${BASE}/index.html#/${route}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(900);
  return { ctx, page, errs };
}

// ══════ fold：折叠子元素 height === 0
{
  let bad = [];
  let checked = 0;
  for (const route of PAGES) {
    const { ctx, page, errs } = await openPage(route, VIEWPORTS[0]);
    const r = await page.evaluate(() => {
      const out = [];
      for (const d of document.querySelectorAll("#view details")) {
        if (d.open) continue;
        for (const child of d.children) {
          if (child.tagName === "SUMMARY") continue;
          const cs = getComputedStyle(child);
          out.push({ cls: String(child.className).slice(0, 30), display: cs.display, h: Math.round(child.getBoundingClientRect().height) });
        }
      }
      return out;
    });
    for (const c of r) {
      checked++;
      if (!(c.display === "none" || c.h === 0)) bad.push(`${route}: .${c.cls} display=${c.display} h=${c.h}`);
    }
    await ctx.close();
    void errs;
  }
  if (bad.length) fail("fold", "折叠子元素 height === 0", bad.slice(0, 4).join(" · "));
  else pass("fold", "折叠子元素 height === 0", `检查 ${checked} 个折叠子元素，全部真隐藏`);
}

// ══════ rows：首屏行数 === 页面上限
{
  const rows = [];
  for (const route of PAGES) {
    const { ctx, page } = await openPage(route, VIEWPORTS[0]);
    const r = await page.evaluate(() => {
      const view = document.querySelector("#view");
      if (!view) return null;
      const trs = [...view.querySelectorAll("table.dt tbody tr, table.tbl tbody tr")];
      if (!trs.length) return null;
      const firstRect = trs[0].getBoundingClientRect();
      const rowH = firstRect.height;
      const tableTop = Math.round(firstRect.top);

      // ★ 只用「完全可见」：top >= 0 且 bottom <= 视口高。
      //   旧版判定是 top < innerHeight && bottom > 0 —— 会把「只露 6.7px 的
      //   最后一行」也算成可见，导致「实际 12 > 上限 11」的假象（实测 accounts/relays）。
      const fullyVisible = trs.filter((tr) => {
        const b = tr.getBoundingClientRect();
        return b.top >= 0 && b.bottom <= innerHeight;
      }).length;
      const withPartial = trs.filter((tr) => {
        const b = tr.getBoundingClientRect();
        return b.top < innerHeight && b.bottom > 0;
      }).length;

      // 结构上限 = 视口内还能完整放下几行；数据量不足时取数据量
      const structMax = rowH ? Math.floor((innerHeight - tableTop) / rowH) : 0;
      const max = Math.min(structMax, trs.length);
      return {
        fullyVisible, withPartial, max, structMax,
        rowCount: trs.length, rowH: Math.round(rowH), tableTop,
      };
    });
    if (r && r.max > 0) rows.push({ route, ...r });
    await ctx.close();
  }
  const bad = rows.filter((r) => r.fullyVisible !== r.max);
  const overflow = rows.filter((r) => r.withPartial > r.structMax + 1);
  if (bad.length || overflow.length) {
    fail("rows", "首屏完全可见行数 === min(数据量, 结构上限)",
      [...bad.map((b) => `${b.route} 完全可见${b.fullyVisible}≠上限${b.max}`),
       ...overflow.map((o) => `${o.route} 含部分${o.withPartial}>结构上限${o.structMax}+1`)].join(" · "));
  } else {
    pass("rows", "首屏完全可见行数 === min(数据量, 结构上限)",
      rows.map((r) => `${r.route} ${r.fullyVisible}/${r.max}(结构${r.structMax}/数据${r.rowCount}/行高${r.rowH}/表顶${r.tableTop})`).join(" · ") || "无表格页");
  }
}

// ══════ site：全站一致性
{
  const widths = [];
  for (const vp of VIEWPORTS) {
    for (const route of PAGES) {
      const { ctx, page } = await openPage(route, vp);
      const w = await page.evaluate(() => {
        const v = document.querySelector("#view");
        return { w: v ? Math.round(v.getBoundingClientRect().width) : null, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
      });
      widths.push({ vp: vp.name, route, ...w });
      await ctx.close();
    }
  }
  const bad = [];
  for (const vp of VIEWPORTS) {
    const set = [...new Set(widths.filter((x) => x.vp === vp.name && x.w).map((x) => x.w))];
    // ★ 桌面（≥1024）：内容宽 = 视口 − 侧栏 244
    //   移动（<1024）：侧栏是抽屉不占位 → 内容宽 = 视口
    const expect = vp.width >= 1024 ? vp.width - 244 : vp.width;
    if (set.length !== 1 || set[0] !== expect) bad.push(`${vp.name}: ${set.join(",")}（期望 ${expect}）`);
  }
  const overflow = widths.filter((x) => x.overflow > 0);
  if (overflow.length) bad.push(`溢出: ${overflow.map((x) => `${x.route}@${x.vp}`).join(",")}`);
  if (bad.length) fail("site", "全站一致性", bad.slice(0, 3).join(" · "));
  else pass("site", "全站一致性", `${PAGES.length} 页 × ${VIEWPORTS.length} 视口，宽度全部等于「视口 − 244」`);
}

await browser.close();

console.log("回归护栏检查 · 浏览器档");
console.log("=".repeat(78));
for (const r of results) {
  const mark = r.ok === true ? "✓" : r.ok === false ? "★" : "○";
  console.log(`  ${mark} ${r.id.padEnd(8)} ${r.name.padEnd(26)} ${r.detail}`);
}
const failed = results.filter((r) => r.ok === false);
const cannots = results.filter((r) => r.ok === null);
console.log("");
console.log(`通过 ${results.filter((r) => r.ok === true).length} · 失败 ${failed.length} · 无法执行 ${cannots.length}`);
if (failed.length) process.exit(1);
if (cannots.length) process.exit(2);
console.log("\n✓ 全过");
process.exit(0);
