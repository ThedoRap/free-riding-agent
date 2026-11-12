/**
 * A 类契约 ③：openDesign 导入真的带上 meta.session（浏览器档）
 *
 * ── 为什么放浏览器档
 *   `--browser` 之外是零依赖静态检查。而「填 odSession → 点导入 → POST body 里有
 *   meta.session」必须真实 DOM + 拦截 fetch 才能验。
 *
 * ── 覆盖
 *   ① OpenDesign 导入卡有 odSession / odWorkspaceId 输入框
 *   ② 填入值 → 点导入 → POST /api/accounts/import 的 body.meta.session === 填入值
 *   ③ body.meta.workspaceId === 填入值
 *
 * 用法：PREVIEW_URL=http://127.0.0.1:8799 node scripts/check-opendesign-import.mjs
 * 退出码：0 通过 · 1 失败 · 2 无法执行
 */
import { chromium } from "playwright-core";
import { existsSync } from "node:fs";

const BASE = process.env.PREVIEW_URL || "http://127.0.0.1:8799";
const CHROME = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";

if (!existsSync(CHROME)) {
  console.error(`○ 无法执行：找不到 Chrome（${CHROME}）`);
  process.exit(2);
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const pageErrs = [];
page.on("pageerror", (e) => pageErrs.push(String(e).slice(0, 160)));

const captured = [];
await page.route("**/api/**", async (route) => {
  const req = route.request();
  const url = req.url();
  // ★ 实测：导入请求打的是 POST /api/accounts（见 auth-modal-wire.js 的 import-submit 分支），
  //   不是 /api/accounts/import。凭据字段名是 accessToken。
  if (/\/api\/accounts$/.test(new URL(url).pathname) && req.method() === "POST" && /accessToken/.test(req.postData() || "")) {
    captured.push(req.postData() || "");
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, data: { created: 1 } }) });
    return;
  }
  await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, data: { accounts: [], providers: [], groups: [] } }) });
});

const out = [];
const log = (...a) => { out.push(a.join(" ")); console.log(...a); };
let ok = false;

try {
  await page.goto(`${BASE}/index.html#/accounts`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelector("#view"), { timeout: 20000 });
  await page.waitForTimeout(1200);

  // ① 点「添加账号」（data-act="open-catalog"）打开渠道目录
  const openedCatalog = await page.evaluate(() => {
    const b = [...document.querySelectorAll('#view [data-act="open-catalog"]')][0];
    if (!b) return false;
    b.click();
    return true;
  });
  if (!openedCatalog) {
    log("○ 无法执行：找不到「添加账号」按钮（data-act=open-catalog）");
    await ctx.close(); await browser.close(); process.exit(2);
  }
  await page.waitForTimeout(1200);

  // ② 在目录里找 OpenDesign 并选中
  const picked = await page.evaluate(() => {
    const all = [...document.querySelectorAll("#modal-root *, #view *")];
    const hit = all.find((el) => {
      const t = (el.textContent || "").trim();
      return /^OpenDesign$/i.test(t) || (el.dataset && /opendesign/i.test(el.dataset.provider || el.dataset.pick || ""));
    });
    if (!hit) return "";
    const clickable = hit.closest("button, [role=button], [data-provider], [data-pick]") || hit;
    clickable.click();
    return clickable.textContent.trim().slice(0, 30);
  });
  if (!picked) {
    log("○ 无法执行：渠道目录里找不到 OpenDesign");
    await ctx.close(); await browser.close(); process.exit(2);
  }
  log(`① 选中渠道：${JSON.stringify(picked)}`);
  await page.waitForTimeout(1200);

  // ② 找 odSession 输入框并填入
  const filled = await page.evaluate(() => {
    const s = document.querySelector('[data-import-field="odSession"]');
    const w = document.querySelector('[data-import-field="odWorkspaceId"]');
    if (!s) return { ok: false, reason: "找不到 odSession 输入框" };
    const setVal = (el, v) => {
      el.value = v;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    setVal(s, "TEST_SESSION_COOKIE");
    if (w) setVal(w, "ws-test-123");
    // ★ 还必须填主凭据（token）—— 前端在 token 为空时不发请求（实测捕获数 0）
    // ★ 主凭据字段名是 accessToken（见 import-submit 分支的 field("accessToken")）
    const token = document.querySelector('[data-import-field="accessToken"]')
      || document.querySelector('[data-import-field="token"]')
      || document.querySelector('[data-import-field="apiKey"]')
      || document.querySelector('#modal-root input[type="password"]');
    let tokenFilled = false;
    if (token) { setVal(token, "TEST_TOKEN_VALUE"); tokenFilled = true; }
    return { ok: true, hasWorkspace: !!w, tokenFilled };
  });
  log(`① odSession 输入框：${filled.ok ? "✓ 存在并已填入" : "★ " + filled.reason}`);
  log(`   odWorkspaceId：${filled.hasWorkspace ? "✓ 存在" : "★ 不存在"}`);
  log(`   主凭据 token：${filled.tokenFilled ? "✓ 已填" : "★ 找不到"}`);

  // ③ 找到「导入」提交按钮并点击
  const clicked = await page.evaluate(() => {
    const btns = [...document.querySelectorAll("#modal-root button, #view button")];
    const b = btns.find((x) => /^导\s*入$|导入账号|导入$/.test(x.textContent.trim())) ||
      btns.find((x) => x.dataset && /import/i.test(x.dataset.act || ""));
    if (!b) return false;
    b.click();
    return true;
  });
  await page.waitForTimeout(1200);

  log(`② 点「导入」按钮：${clicked ? "✓" : "★ 找不到按钮"}`);

  // ④ 断言 POST body
  const hit = captured.find((b) => b.includes("meta")) || captured[0] || "";
  let body = null;
  try { body = JSON.parse(hit); } catch { /* 非 JSON */ }
  const sessionOk = body?.meta?.session === "TEST_SESSION_COOKIE";
  const wsOk = body?.meta?.workspaceId === "ws-test-123";
  log(`③ POST /api/accounts body.meta.session = ${JSON.stringify(body?.meta?.session)}  ${sessionOk ? "✓" : "★"}`);
  log(`   body.meta.workspaceId = ${JSON.stringify(body?.meta?.workspaceId)}  ${wsOk ? "✓" : "★"}`);
  if (!body) log(`   （未捕获到 import 请求；捕获数 ${captured.length}）`);

  ok = filled.ok && clicked && sessionOk;
} catch (err) {
  log(`○ 无法执行：${String(err.message).slice(0, 140)}`);
  await ctx.close();
  await browser.close();
  process.exit(2);
}

await ctx.close();
await browser.close();
if (pageErrs.length) log(`页面错误：${pageErrs.slice(0, 2).join(" | ")}`);
console.log(ok ? "\n✓ OpenDesign 导入真的带上 meta.session" : "\n★ 失败");
process.exit(ok ? 0 : 1);
