/**
 * 生产冒烟（真打开 13 页，不是查文件）
 *
 * ── 为什么不进 CI
 *   需要一个已部署的运行实例 + Chrome。CI 环境不一定有。
 *
 * ── 用法
 *   PROD_URL=http://113.105.62.16:8790 node scripts/smoke-prod.mjs
 *   PROD_URL=https://gw.example.com node scripts/smoke-prod.mjs --verbose
 *
 * ── 每页断言四件事
 *   ① 无 console 错误 / pageerror
 *   ② 数据带格数正确（每页的「一眼概览」必须渲染出来）
 *   ③ 页面宽度 === 视口 − 244（外壳完整性）
 *   ④ 至少 1 条关键功能链路可用（点一下 → 有可见结果）
 *
 * ── 退出码
 *   0 全过 · 1 有页面失败 · 2 无法执行（没 PROD_URL / 没 Chrome / 打不开站点）
 */

import { chromium } from "playwright-core";
import { existsSync } from "node:fs";

const BASE = process.env.PROD_URL;
const PANEL_USER = process.env.PANEL_USER || "";
const PANEL_PASS = process.env.PANEL_PASS || "";
const CHROME = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const VERBOSE = process.argv.includes("--verbose");
const VIEWPORT = { width: 1440, height: 900 };

if (!BASE) {
  console.error("○ 无法执行：缺少 PROD_URL");
  console.error("  用法：PROD_URL=http://113.105.62.16:8790 node scripts/smoke-prod.mjs");
  process.exit(2);
}
if (!existsSync(CHROME)) {
  console.error(`○ 无法执行：找不到 Chrome（${CHROME}）`);
  process.exit(2);
}

// ── 13 页清单：期望数据带格数 + 关键功能链路
const PAGES = [
  {
    route: "overview", name: "概览", strip: null,
    chain: "概览卡片渲染（无数据带）",
    action: async () => true,
    verify: async (p) => p.evaluate(() => {
      const view = document.querySelector("#view");
      return !!view && (view.querySelectorAll(".card, .page-head__title").length > 0);
    }),
  },
  {
    route: "accounts", name: "账号", strip: 7,
    chain: "点「添加账号」→ 出现渠道选择弹层",
    action: async (p) => p.evaluate(() => {
      const btn = [...document.querySelectorAll("#view button")].find((b) => /添加账号/.test(b.textContent));
      if (!btn) return false;
      btn.click();
      return true;
    }),
    verify: async (p) => p.evaluate(() => !!document.querySelector("#modal-root .modal-overlay, [data-provider-card]")),
  },
  {
    route: "apikeys", name: "API Keys", strip: 4,
    chain: "Key 表格渲染（1 行以上）或空态可见",
    action: async () => true,
    verify: async (p) => p.evaluate(() => !!document.querySelector("#view table.dt tbody tr, #view .empty")),
  },
  {
    route: "quotas", name: "额度", strip: 5,
    // ★ quotas 不是表格型：额度行用 .usage-top 渲染（实测生产 595 个）
    chain: "额度行渲染（.usage-top）或空态",
    action: async () => true,
    verify: async (p) => p.evaluate(() =>
      document.querySelectorAll("#view .usage-top").length > 0 || !!document.querySelector("#view .empty")),
  },
  {
    route: "relays", name: "中继", strip: 4,
    chain: "点「添加中继」→ 菜单展开 6 项",
    action: async (p) => p.evaluate(() => {
      const btn = document.querySelector("#view [data-add-relay-toggle]");
      if (!btn) return false;
      btn.click();
      return true;
    }),
    verify: async (p) => p.evaluate(() => {
      const menu = document.querySelector("#view #add-relay-menu");
      return !!menu && !menu.hidden && menu.querySelectorAll("[data-add-relay-type]").length === 6;
    }),
  },
  {
    // ★ 2026-11-26（UI-2 B5）：数据带从 7 格改为 6 格 —— 去掉了「已筛选」
    //   （标签行里已经写着「已选 n 项」，同一信息出现两次）。期望值必须跟着改，
    //   否则每次冒烟都报「数据带 6 ≠ 7」的假失败。
    route: "models", name: "模型", strip: 6,
    chain: "点「全部展开」→ 出现模型行",
    action: async (p) => p.evaluate(() => {
      const btn = document.querySelector('#view [data-fold-all="expand"]');
      if (!btn) return false;
      btn.click();
      return true;
    }),
    verify: async (p) => p.evaluate(() => document.querySelectorAll("#view table.dt tbody tr").length > 0),
  },
  {
    route: "groups", name: "分组", strip: 4,
    // ★ 2026-11-26（UI-2 C6）：新建表单默认收起（老用户 19 个分组，进去不该先滚过
    //   一个空表单）。所以「表单渲染」的链路要先点一次「新建分组」再断言。
    chain: "点「新建分组」→ 表单展开（含保存按钮）",
    action: async (p) => p.evaluate(() => {
      if (document.querySelector("#view [data-group-save]")) return true;   // 无分组时本就展开
      const btn = document.querySelector("#view [data-group-new]");
      if (!btn) return false;
      btn.click();
      return true;
    }),
    verify: async (p) => p.evaluate(() => !!document.querySelector("#view [data-group-save]")),
  },
  {
    /**
     * ★ 2026-11-27（UI-3b F5）：strip 从 7 改为 5。
     *   数据带按文法重排成「请求 / 成功率 / 失败 / 总 tokens / 缓存命中」5 格
     *   （旧 7 格里「成功 190.6k · 失败 93…」被截断，7 格在 1280 下也排不开）。
     *   口径没变：请求数仍来自 summarizeRequests.totals，只是把
     *   「成功 / 失败」拆到副行与独立格、把「入 / 出 tokens」并进「总 tokens」。
     *   冒烟脚本期望值跟着界面事实更新，不放宽断言。
     */
    route: "logs", name: "调用记录", strip: 5,
    chain: "点折叠头 → 统计详情展开（3 张饼图可见）",
    action: async (p) => p.evaluate(() => {
      const s = document.querySelector("#view [data-stats-summary]");
      if (!s) return false;
      s.click();
      return true;
    }),
    verify: async (p) => p.evaluate(() => [...document.querySelectorAll("#view svg.pie")].some((el) => el.getBoundingClientRect().height > 0)),
  },
  {
    /**
     * ★ 2026-11-23：strip 从 4 改为 7。
     *   2026-11-21「实验室两卡互冲」那一轮把数据带从 4 格扩到 7 格
     *   （已开启 / Token 节省器 / Purge 清洗 / 注入词 / 按模型注入 /
     *   强化段 / 拒绝重试，见 lab.js::stripCells），但这份生产冒烟清单
     *   没跟着改 → 每次跑都报「lab 数据带 7 ≠ 4」的假失败。
     *   冒烟脚本是生产上唯一能跑的护栏，它的期望值过期等于护栏失效。
     * ★ 2026-11-27（UI-3a E1）：strip 从 7 改回 4 —— 数据带只放计数
     *   （已开启 / 安全词 / 覆盖 Key / 按模型注入），开关状态移进各功能区头部
     *   的状态 chip。期望值必须跟着改，否则又是一次「护栏过期」。
     */
    route: "lab", name: "实验室", strip: 4,
    chain: "Purge 徽标渲染（三态之一）",
    action: async () => true,
    verify: async (p) => p.evaluate(() => {
      const badge = document.querySelector("#view [data-purge-badge]");
      return !!badge && /默认关闭|已启用/.test(badge.textContent || "");
    }),
  },
  {
    route: "settings", name: "设置", strip: null,
    chain: "页面渲染（无数据带）",
    action: async () => true,
    verify: async (p) => p.evaluate(() => document.querySelectorAll("#view input, #view select, #view textarea").length > 0),
  },
  {
    route: "tasks-schedule", name: "任务计划", strip: 5,
    chain: "任务表渲染 / 空态",
    action: async () => true,
    verify: async (p) => p.evaluate(() => !!document.querySelector("#view table.sch-tbl tbody tr, #view .empty")),
  },
  {
    route: "tasks-logs", name: "任务日志", strip: 5,
    chain: "日志表渲染 / 空态",
    action: async () => true,
    verify: async (p) => p.evaluate(() => !!document.querySelector("#view table.tlog-tbl tbody tr, #view .empty")),
  },
  {
    route: "system-logs", name: "系统日志", strip: 4,
    chain: "终端连接状态出现（实时 / 已断开）",
    action: async () => true,
    verify: async (p) => p.evaluate(() => {
      const s = document.querySelector("#view [data-term-status-text]");
      return !!s && s.textContent.trim().length > 0;
    }),
  },
];

const results = [];
const log = (...a) => console.log(...a);

let browser;
try {
  browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const probe = await browser.newContext();
  const pp = await probe.newPage();
  const res = await pp.goto(BASE, { timeout: 15000 }).catch(() => null);
  await probe.close();
  if (!res || !res.ok()) throw new Error(`站点无响应（${res ? res.status() : "timeout"}）`);
} catch (err) {
  if (browser) await browser.close();
  console.error(`○ 无法执行：打不开 ${BASE} —— ${err.message}`);
  process.exit(2);
}

/**
 * ★ 生产环境可能开了面板登录（/api/auth/status → enabled:true），
 *   未登录时 boot() 会弹登录框、页面停在骨架屏 —— 冒烟脚本必须先登录。
 * 返回 { ok, note }；未配置 PANEL_USER/PANEL_PASS 时跳过并提示。
 */
async function ensureLogin() {
  if (!PANEL_USER || !PANEL_PASS) {
    const st = await fetch(`${BASE}/api/auth/status`).then((r) => r.json()).catch(() => null);
    const enabled = st?.data?.enabled === true;
    if (enabled) return { ok: false, note: "站点要求面板登录，但未提供 PANEL_USER / PANEL_PASS" };
    return { ok: true, note: "无需登录" };
  }
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: PANEL_USER, password: PANEL_PASS }),
  }).catch((e) => ({ ok: false, statusText: e.message }));
  if (!res.ok) return { ok: false, note: `登录失败 HTTP ${res.status}` };
  return { ok: true, note: "已登录" };
}

const login = await ensureLogin();
log(`登录状态 · ${login.note}`);
// ★ 不在这里退出：没有密码时后面会用「改写 /api/auth/status」的方式跳过 UI 闸门，
//   并在报告里显式标注「面板登录闸门未验证」。
if (!login.ok) {
  log("  → 改用 UI 闸门绕过（仅跳过登录框，不影响 API 与页面渲染断言）");
}

log(`生产冒烟 · ${BASE}`);
log("=".repeat(78));

// ★ 面板登录闸门：有密码就走真登录；没有就把 /api/auth/status 改写为已认证
//   （见上方注释：这是 UI 层闸门，API 不需要它）
const authCookies = [];
let loginBypassed = false;
if (PANEL_USER && PANEL_PASS) {
  const loginCtx = await browser.newContext({ viewport: VIEWPORT });
  const loginPage = await loginCtx.newPage();
  await loginPage.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded" }).catch(() => {});
  const r = await loginPage.evaluate(async ({ u, p }) => {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: u, password: p }),
    });
    return res.ok;
  }, { u: PANEL_USER, p: PANEL_PASS }).catch(() => false);
  if (r) authCookies.push(...(await loginCtx.cookies()));
  await loginCtx.close();
  log(`登录 cookie：${authCookies.length} 个`);
} else {
  loginBypassed = true;
  log("★ 未提供 PANEL_USER/PANEL_PASS → 将改写 /api/auth/status 为已认证以跳过 UI 登录框");
  log("  （面板登录闸门本身**未验证**；API 端点实测不需要它）");
}

for (const spec of PAGES) {
  const ctx = await browser.newContext({ viewport: VIEWPORT });
  if (authCookies.length) await ctx.addCookies(authCookies);
  if (loginBypassed) {
    await ctx.route("**/api/auth/status", async (route) => {
      const res = await route.fetch();
      let body = {};
      try { body = await res.json(); } catch { /* 忽略 */ }
      if (body?.data) body.data.authenticated = true;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    });
  }
  const page = await ctx.newPage();
  const consoleErrs = [];
  const pageErrs = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrs.push(m.text().slice(0, 160)); });
  page.on("pageerror", (e) => pageErrs.push(String(e).slice(0, 160)));

  const row = { route: spec.route, name: spec.name, ok: false, notes: [] };
  try {
    await page.goto(`${BASE}/index.html#/${spec.route}`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => document.querySelector("#view"), { timeout: 20000 }).catch(() => {});
    // ★ 生产 API 比本地慢（accounts 47 条 + 20 渠道、logs 200000 条）：
    //   1. 先等骨架屏消失（.sk 是 boot() 挂的占位）
    //   2. 再等数据带或 page-head 出现（真正渲染完成）
    await page.waitForFunction(
      () => !document.querySelector("#view .sk"),
      { timeout: 30000 }
    ).catch(() => {});
    await page.waitForFunction(
      () => document.querySelector("#view .strip__cell, #view .page-head__title"),
      { timeout: 20000 }
    ).catch(() => {});
    await page.waitForTimeout(900);   // 给图表/后续请求留一点余量

    // ① 错误
    const errTotal = consoleErrs.length + pageErrs.length;
    if (errTotal) row.notes.push(`错误 ${errTotal} 条`);

    // ② 数据带格数
    const strip = await page.evaluate(() => document.querySelectorAll("#view .strip__cell").length);
    if (spec.strip != null) {
      const stripOk = strip === spec.strip;
      if (!stripOk) row.notes.push(`数据带 ${strip} ≠ ${spec.strip}`);
      row.stripOk = stripOk;
    } else {
      row.stripOk = true;
    }

    // ③ 页面宽度 === 视口 − 244
    const width = await page.evaluate(() => Math.round(document.querySelector("#view")?.getBoundingClientRect().width ?? 0));
    const widthOk = width === VIEWPORT.width - 244;
    if (!widthOk) row.notes.push(`宽度 ${width} ≠ ${VIEWPORT.width - 244}`);
    row.widthOk = widthOk;

    // ④ 功能链路（action 只在 page.evaluate 内做纯 DOM 操作，点一次）
    try { await spec.action(page); } catch { /* action 失败由 verify 兜住 */ }
    await page.waitForTimeout(700);
    const chainOk = await spec.verify(page).catch(() => false);
    if (!chainOk) row.notes.push(`功能链路失败：${spec.chain}`);
    row.chainOk = chainOk;

    row.ok = errTotal === 0 && row.stripOk && row.widthOk && chainOk;
    row.consoleErrs = consoleErrs;
    row.pageErrs = pageErrs;
  } catch (err) {
    row.notes.push(`异常：${String(err.message).slice(0, 120)}`);
  } finally {
    await ctx.close();
  }

  results.push(row);
  const mark = row.ok ? "✓" : "★";
  log(`${mark} ${spec.route.padEnd(16)} ${spec.name.padEnd(8)} 带${row.stripOk ? "✓" : "★"} 宽${row.widthOk ? "✓" : "★"} 链路${row.chainOk ? "✓" : "★"} ${row.notes.length ? "— " + row.notes.join(" · ") : ""}`);
  if (VERBOSE && (row.consoleErrs?.length || row.pageErrs?.length)) {
    [...(row.pageErrs || []), ...(row.consoleErrs || [])].slice(0, 3).forEach((e) => log(`      ${e}`));
  }
}

await browser.close();

const failed = results.filter((r) => !r.ok);
log("");
log(`通过 ${results.length - failed.length} / ${results.length}`);
if (failed.length) {
  log("\n★ 失败页面：");
  for (const r of failed) log(`  ${r.route} — ${r.notes.join(" · ")}`);
  process.exit(1);
}
log("\n✓ 生产冒烟通过");
process.exit(0);
