/**
 * Playwright 实测：Amazon Quick 登录卡在真实网关上的渲染与请求接线。
 *
 * ── 为什么必须真浏览器
 *   本仓踩过三次「渲染了但没接线」：卡片 HTML 正确、后端端点 curl 通，
 *   但按钮点击没有落到 handler。静态检查（check-modal-smoke）只能证明
 *   「卡上有 data-act 且 wire 里有同名分支」，证明不了「点下去真的发出请求」。
 *   本脚本打开真实 #/accounts，点开该渠道的登录卡，拦截网络请求，
 *   逐个按钮验 URL / 方法 / 请求体（含 relayId 是否带上）。
 *
 * ── 用法（网关需先起在隔离数据目录 + 非常用端口）
 *   FREELOAD_GATEWAY_HOME=<临时目录> node bin/cli.js serve --port 18771
 *   node scripts/amazonquick-playwright-check.mjs --base http://127.0.0.1:18771
 *
 * 退出码：0 全过；1 有 FAIL；2 环境不可用（没浏览器 / 网关没起）。
 */

import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

const ARGS = process.argv.slice(2);
const BASE = (ARGS.find((a) => a.startsWith("--base=")) || "").split("=")[1]
  || "http://127.0.0.1:18771";
const CHROME = (ARGS.find((a) => a.startsWith("--chrome=")) || "").split("=")[1]
  || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";

const fails = [];
const pass = [];
const fail = (name, detail) => fails.push({ name, detail });
const ok = (name, detail = "") => pass.push({ name, detail });

function findBrowser() {
  for (const p of [CHROME, EDGE]) {
    try {
      if (existsSync(p)) return p;
    } catch {
      /* 忽略 */
    }
  }
  return null;
}

async function main() {
  const executablePath = findBrowser();
  if (!executablePath) {
    console.error("★ 找不到 Chrome / Edge，无法做浏览器实测");
    process.exit(2);
  }
  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
  } catch (err) {
    console.error(`★ 浏览器启动失败：${err.message}`);
    process.exit(2);
  }
  const ctx = await browser.newContext({ viewport: { width: 1680, height: 1000 } });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));

  const requests = [];
  page.on("request", (req) => {
    const url = req.url();
    if (url.includes("/api/accounts/amazonquick/")) {
      let body = null;
      try {
        body = req.postData() ? JSON.parse(req.postData()) : null;
      } catch {
        body = req.postData();
      }
      requests.push({ method: req.method(), url, body });
    }
  });

  // 网络请求替身：只替「会出网」的两个端点，避免真打 AWS。
  // discover 不出网（网关只拼链接），让它真实返回。
  await page.route("**/api/accounts/amazonquick/start", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        data: {
          state: "st-playwright",
          authUrl: "https://oidc.us-east-1.amazonaws.com/authorize?client_id=cid&state=st-playwright",
          redirectUri: "http://127.0.0.1:18080/oauth/callback",
          region: "us-east-1",
          issuerUrl: "https://identitycenter.amazonaws.com/ssoins-pw",
          scopes: ["quicksight:read_write"],
          tenantUrl: "https://pw-cell.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev",
          callbackPort: 18080,
          expiresInSec: 600,
        },
      }),
    });
  });
  await page.route("**/api/accounts/amazonquick/complete", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        data: {
          account: { id: "acct-pw", provider: "amazonquick", label: "", family: "amazonquick" },
          added: ["acct-pw"],
          updated: [],
          usageOk: true,
          usageNote: "",
        },
      }),
    });
  });

  await page.goto(`${BASE}/#/accounts`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1200);

  // ① 点「添加账号」→ 目录
  const addBtn = page.locator('[data-act="open-catalog"]').first();
  if (await addBtn.count() === 0) {
    fail("① 添加账号入口", "账号页没有 [data-act=open-catalog] 按钮");
  } else {
    await addBtn.click();
    await page.waitForTimeout(400);
    ok("① 添加账号入口", "点开目录");
  }

  // ② 目录里能找到 Amazon Quick 卡
  const catalogCard = page.locator('[data-act="pick-family"][data-family="amazonquick"]').first();
  if (await catalogCard.count() === 0) {
    fail("② 目录含 Amazon Quick", "目录墙里找不到 data-family=amazonquick 的卡");
  } else {
    await catalogCard.click();
    await page.waitForTimeout(400);
    ok("② 目录含 Amazon Quick", "点开进入登录卡");
  }

  // ③ 登录卡渲染：三步 + 四个入口
  const cardHtml = await page.locator('[data-aq-card]').first().innerHTML().catch(() => "");
  if (!cardHtml) {
    fail("③ 登录卡渲染", "找不到 [data-aq-card]（卡没渲染出来）");
  } else {
    const checks = [
      ["① 获取官方发现链接", /① 获取官方发现链接/],
      ["发现回调输入框", /data-aq-discovery-callback/],
      ["② 生成授权链接", /② 生成授权链接/],
      ["授权回调输入框", /data-aq-callback/],
      ["③ 完成登录", /③ 完成登录/],
      ["JSON 导入入口", /data-aq-json-input/],
      ["步骤条三步", /step-list/],
    ];
    let missing = 0;
    for (const [name, re] of checks) {
      if (!re.test(cardHtml)) {
        fail("③ 登录卡渲染", `缺 ${name}`);
        missing += 1;
      }
    }
    if (missing === 0) ok("③ 登录卡渲染", "三步 + 导入入口齐全");
  }

  // ③b 带关闭按钮/取消入口，避免弹层关不掉
  const cancelCount = await page.locator('[data-aq-card] [data-act="login-cancel"]').count();
  if (cancelCount === 0) {
    // 卡上没有取消时，弹层顶栏的关闭按钮仍可用；这里只记录不算失败
    ok("③b 取消/关闭", "卡上无 login-cancel 按钮（由弹层顶栏关闭兜底）");
  } else {
    ok("③b 取消/关闭", "卡上有 login-cancel");
  }

  // ④ 点「获取官方发现链接」→ 必须真的发出 POST /amazonquick/discover
  requests.length = 0;
  const discoverBtn = page.locator('[data-aq-discover]').first();
  if (await discoverBtn.count() === 0) {
    fail("④ 发现按钮接线", "卡上没有 data-aq-discover 按钮");
  } else {
    await discoverBtn.click();
    await page.waitForTimeout(900);
    const hit = requests.find((r) => r.url.endsWith("/amazonquick/discover"));
    if (!hit) {
      fail("④ 发现按钮接线", `点按钮后没有发出 /amazonquick/discover（实际：${requests.map((r) => r.url).join(", ") || "无"}）`);
    } else {
      ok("④ 发现按钮接线", `POST ${hit.url.replace(BASE, "")}`);
      // discover 请求体必须带 callbackPort（页面默认 18080）
      if (!hit.body || Number(hit.body.callbackPort) === 0) {
        fail("④b 发现请求体", "请求体缺 callbackPort");
      } else {
        ok("④b 发现请求体", `callbackPort=${hit.body.callbackPort}`);
      }
      if (Object.hasOwn(hit.body || {}, "relayId")) {
        ok("④c 中继字段", `relayId=${JSON.stringify(hit.body.relayId)}`);
      } else {
        fail("④c 中继字段", "请求体没有 relayId 字段（选择器选了也不生效）");
      }
    }
  }

  // ④d 选中继后必须把它的 id 带进请求体（选择器不是装饰）
  const relaySelect = page.locator("#login-relay-select").first();
  const relayOptions = await relaySelect.locator("option").count().catch(() => 0);
  if (relayOptions > 1) {
    const targetValue = await relaySelect.locator("option").nth(1).getAttribute("value");
    if (targetValue) {
      await relaySelect.selectOption(targetValue);
      requests.length = 0;
      await page.locator('[data-aq-discover]').first().click();
      await page.waitForTimeout(800);
      const hit = requests.find((r) => r.url.endsWith("/amazonquick/discover"));
      if (!hit) fail("④d 中继选择生效", "选中继后再点按钮没有发出请求");
      else if (hit.body?.relayId !== targetValue) {
        fail("④d 中继选择生效", `选择器选了 ${targetValue}，请求里是 ${JSON.stringify(hit.body?.relayId)}`);
      } else {
        ok("④d 中继选择生效", `relayId=${targetValue} 已带到请求体`);
      }
    }
  } else {
    ok("④d 中继选择生效", "隔离数据目录里没有中继可选（中继字段已在 ④c 验过存在）");
  }

  // ⑤ 粘贴发现回调并点「解析并继续」→ POST /amazonquick/start（替身返回授权链接）
  await page.waitForTimeout(300);
  const discoveryInput = page.locator('[data-aq-discovery-callback]').first();
  if (await discoveryInput.count() === 0) {
    fail("⑤ 发现回调输入框", "找不到 data-aq-discovery-callback");
  } else {
    await discoveryInput.fill(
      "http://127.0.0.1:18080/cb?tenantUrl=https%3A%2F%2Fpw-cell.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev&idcInstanceId=ssoins-pw&idcRegion=us-east-1",
    );
    requests.length = 0;
    const parseBtn = page.locator('[data-aq-discovery-submit]').first();
    await parseBtn.click();
    await page.waitForTimeout(900);
    const hit = requests.find((r) => r.url.endsWith("/amazonquick/start"));
    if (!hit) {
      fail("⑤ 解析并继续接线", "没有发出 /amazonquick/start（粘的链接白粘）");
    } else {
      ok("⑤ 解析并继续接线", `POST ${hit.url.replace(BASE, "")}`);
      if (!hit.body?.discoveryCallbackUrl) fail("⑤b start 请求体", "缺 discoveryCallbackUrl");
      else ok("⑤b start 请求体", "带 discoveryCallbackUrl");
      if (Object.hasOwn(hit.body || {}, "relayId")) ok("⑤c 中继字段", `relayId=${JSON.stringify(hit.body.relayId)}`);
      else fail("⑤c 中继字段", "start 请求体没有 relayId");
    }
  }

  // ⑥ 重绘后链接行出现（patchLoginState 生效）：
  //   卡上此时应有两行链接（发现链接 + 授权链接）。断言「存在一条含 authorize 的」，
  //   不能只看 .first()（那是发现链接，它一直在）。
  const urlTexts = await page.locator('[data-aq-card] code.auth-url').allTextContents().catch(() => []);
  if (!urlTexts.some((t) => t.includes("authorize"))) {
    fail("⑥ 重绘保留授权链接", `重绘后授权链接行丢了（实际：${JSON.stringify(urlTexts)}）`);
  } else {
    ok("⑥ 重绘保留授权链接", "patchLoginState 生效（发现链接 + 授权链接两行都在）");
  }

  // ⑦ 填回调并完成 → POST /amazonquick/complete，请求体含 state + redirectUrl
  const cbInput = page.locator('[data-aq-callback]').first();
  if (await cbInput.count() === 0) {
    fail("⑦ 回调输入框", "找不到 data-aq-callback");
  } else {
    await cbInput.fill("http://127.0.0.1:18080/oauth/callback?code=code-pw&state=st-playwright");
    requests.length = 0;
    const completeBtn = page.locator('[data-aq-complete]').first();
    await completeBtn.click();
    await page.waitForTimeout(1200);
    const hit = requests.find((r) => r.url.endsWith("/amazonquick/complete"));
    if (!hit) {
      fail("⑦ 完成登录接线", "没有发出 /amazonquick/complete");
    } else {
      ok("⑦ 完成登录接线", `POST ${hit.url.replace(BASE, "")}`);
      if (hit.body?.state !== "st-playwright") fail("⑦b complete 请求体", `state=${JSON.stringify(hit.body?.state)}`);
      else ok("⑦b complete 请求体", "state 正确");
      if (!String(hit.body?.redirectUrl || "").includes("code=code-pw")) fail("⑦c complete 请求体", "缺 redirectUrl");
      else ok("⑦c complete 请求体", "redirectUrl 正确");
    }
  }

  // ⚠️ ⑦ 的成功路径会 onSuccess → closeModal()，卡已经关了。
  //   ⑧ 必须重新打开弹层（走目录 → 选渠道），否则找不到卡片。
  await page.locator('[data-act="open-catalog"]').first().click();
  await page.waitForTimeout(400);
  await page.locator('[data-act="pick-family"][data-family="amazonquick"]').first().click();
  await page.waitForTimeout(400);

  // ⑧ JSON 导入入口可展开、可提交（替身不拦 import，这里改为拦掉）
  await page.route("**/api/accounts/amazonquick/import", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, data: { added: ["acct-import-pw"], updated: [], accounts: [] } }),
    });
  });
  const jsonToggle = page.locator("[data-aq-json] summary").first();
  if (await jsonToggle.count() === 0) {
    fail("⑧ JSON 导入入口", "找不到 [data-aq-json] summary");
  } else {
    await jsonToggle.click();
    await page.waitForTimeout(200);
    const jsonInput = page.locator("[data-aq-json-input]").first();
    if (await jsonInput.count() === 0) {
      fail("⑧ JSON 导入入口", "展开后没有 textarea");
    } else {
      await jsonInput.fill(JSON.stringify({
        tenant_url: "https://pw-import.dp.appintegrations.us-west-2.prod.plato.ai.aws.dev",
        // 占位值：check-staged.mjs 的「明文令牌/密钥」规则要求值里带
        // PLACEHOLDER / example 这类占位关键词，否则 ≥12 字符的字面量会被拦。
        // 这里只是「导入入口能不能接上」的桩数据，不参与任何鉴权。
        access_token: "example-pw-import-token",
        client_id: "cid-pw",
        client_secret: "csec-pw",
        external_id: "ext-pw",
      }));
      requests.length = 0;
      await page.locator('[data-aq-json-import]').first().click();
      await page.waitForTimeout(900);
      const hit = requests.find((r) => r.url.endsWith("/amazonquick/import"));
      if (!hit) fail("⑧ JSON 导入接线", "没有发出 /amazonquick/import");
      else if (!hit.body?.payload) fail("⑧b import 请求体", "缺 payload");
      else ok("⑧ JSON 导入接线", `POST ${hit.url.replace(BASE, "")}（payload 已带）`);
    }
  }

  // ⑨ 页面无 JS 异常
  if (pageErrors.length) fail("⑨ 页面无异常", pageErrors.slice(0, 4).join(" · "));
  else ok("⑨ 页面无异常", "无 pageerror");

  await browser.close();
  console.log("Amazon Quick 登录卡 Playwright 实测");
  console.log("=".repeat(60));
  for (const p of pass) console.log(`  ✓ ${p.name}${p.detail ? ` —— ${p.detail}` : ""}`);
  for (const f of fails) console.log(`  ★ ${f.name} —— ${f.detail}`);
  console.log("");
  if (fails.length === 0) {
    console.log(`全部通过：${pass.length}/${pass.length}`);
    process.exit(0);
  }
  console.log(`失败 ${fails.length} 项`);
  process.exit(1);
}

main().catch((err) => {
  console.error(`★ 执行异常：${err?.stack || err}`);
  process.exit(2);
});
