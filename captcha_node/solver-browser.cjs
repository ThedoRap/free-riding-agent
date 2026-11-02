// 阿里云无痕验证求解器（真实浏览器：puppeteer-core + 系统 Chromium）。
//
// 为什么必须用真浏览器：
//   阿里云无痕验证（traceless）校验的是真实浏览器环境（真渲染 / 真 JS 引擎 /
//   真设备信号）。用 jsdom / happy-dom 之类模拟 DOM 伪造出来的 token 会被上游
//   按 bot 拒绝——本机实测：SDK 能加载，但 startTracelessVerification 直接回 fail。
//   这一点在上游实测 上游客户端 的 captcha_node 注释里也有同样结论
//   （happy-dom 路线 2026-09 起被风控全拒，仅留作回滚）。
//
// 子进程模型：一进程一解，成功时打印 VERIFY_PARAM=<param> 后退出。
// 用法: node solver-browser.cjs <scene> <region> <prefix>
// 退出码: 0 成功 / 3 环境缺失(无 Chromium 或无 puppeteer-core) / 4 求解失败 / 7 内存不足
//
// 生产踩坑（上游实测 pxed 实测经验，本文件已一并实现）：
//   - 容器内多进程 Chromium 起不来（helper 进程受限），--single-process 是能跑通的形态；
//     偶发闪退由进程内自旋重试兜底。
//   - Chromium 在 Linux 会自设 oom_score_adj=800，内存压力下总是它先被 OOM 杀掉；
//     启动前后把该值压回 0。
//   - 内存紧张时启动耗时可达 30s+，launch 超时给到 90s。

const path = require("node:path");
const fs = require("node:fs");

const [scene, region, prefix] = process.argv.slice(2);
if (!scene) {
  process.stderr.write("usage: solver-browser.cjs <scene> <region> <prefix>\n");
  process.exit(6);
}

const DEBUG = /^(1|true|yes)$/i.test(process.env.CAPTCHA_DEBUG || "");
const dbg = (m) => { if (DEBUG) process.stderr.write(`[captcha] ${m}\n`); };

/** 可用内存（MB）；非 Linux 不设门，返回 Infinity。 */
function memAvailableMB() {
  try {
    const line = fs.readFileSync("/proc/meminfo", "utf8").split("\n").find((l) => l.startsWith("MemAvailable:"));
    return line ? parseInt(line.replace(/\D+/g, ""), 10) : Infinity;
  } catch {
    return Infinity;
  }
}

/** 定位可执行 Chromium：环境变量优先，其次常见路径。 */
function findChromium() {
  const candidates = [
    process.env.CAPTCHA_CHROMIUM_PATH,
    "/usr/local/bin/chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/local/bin/google-chrome",
  ].filter(Boolean);
  for (const c of candidates) {
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch { /* 试下一个 */ }
  }
  return null;
}

// puppeteer-core 自 25.x 起仅提供 ESM 入口：CJS 的 require() 会直接抛
// ERR_REQUIRE_ESM。这里改为动态 import()（CJS 中可用），兼容 23.x 与 25.x。
let puppeteer;
async function loadPuppeteer() {
  if (puppeteer) return puppeteer;
  try {
    puppeteer = await import("puppeteer-core");
  } catch (err) {
    process.stderr.write(`[captcha] puppeteer-core 未安装：${err.message}\n`);
    process.exit(3);
  }
  return puppeteer;
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36";
const PAGE_URL = `file://${path.join(__dirname, "page.html")}`;

/**
 * 启动参数。
 *
 * 关于 --single-process：它只在「容器内 helper 进程受限」的形态下才需要。
 * 但 chrome-headless-shell 与它不兼容 —— 实测开了会在页面求值时崩掉
 * （Protocol error: Target closed）。因此改为按需开启：
 *   设 CAPTCHA_SINGLE_PROCESS=1 才加，默认不加。
 */
function chromeArgs(proxy) {
  const args = [
    "--no-sandbox", "--disable-dev-shm-usage",
    "--disable-blink-features=AutomationControlled",
    "--disable-features=site-per-process",
    "--lang=zh-CN",
    "--disable-gpu", "--disable-software-rasterizer", "--disable-extensions",
    "--disable-background-networking", "--disable-default-apps",
    "--disable-component-update", "--disable-sync", "--no-first-run",
    "--memory-pressure-off", "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    // 阿里云 SDK 需要 WebGL 做设备指纹；新内核把软件 WebGL 回退默认关掉了，
    // 不加这个标志 SDK 拿不到指纹上下文，验证会直接判失败。
    "--enable-unsafe-swiftshader",
  ];
  if (/^(1|true|yes)$/i.test(process.env.CAPTCHA_SINGLE_PROCESS || "")) {
    args.push("--single-process", "--no-zygote", "--renderer-process-limit=1");
  }
  if (proxy) args.push(`--proxy-server=${proxy}`);
  return args;
}

/** 把 oom_score_adj 归零（尽力而为，失败不影响求解）。 */
function clearOomScore(pid) {
  try { fs.writeFileSync(`/proc/${pid}/oom_score_adj`, "0"); } catch { /* 尽力 */ }
}

/** 持续压制 Chromium 的 oom_score_adj，避免它在内存压力下被优先杀掉。 */
function oomWatchdog(pid) {
  clearOomScore(pid);
  const t = setInterval(() => clearOomScore(pid), 150);
  if (t.unref) t.unref();
  return () => clearInterval(t);
}

/** 在真浏览器里跑一次求解。 */
async function solveOnce(executablePath, proxy) {
  dbg(`launch ${executablePath}`);
  const puppeteer = await loadPuppeteer();
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: chromeArgs(proxy),
    defaultViewport: { width: 1280, height: 720 },
    protocolTimeout: 60_000,
    timeout: 90_000,
  });
  const stopWatchdog = oomWatchdog(browser.process() ? browser.process().pid : process.pid);
  try {
    const page = await browser.newPage();
    await page.setUserAgent(UA, {
      architecture: "x86", bitness: "64", mobile: false, model: "",
      platform: "Windows", platformVersion: "10.0.0", wow64: false,
    });
    // 抹掉自动化特征，让环境与真实浏览器一致
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
      Object.defineProperty(navigator, "languages", { get: () => ["zh-CN", "zh", "en"] });
      Object.defineProperty(navigator, "platform", { get: () => "Win32" });
    });
    await page.goto(PAGE_URL, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForFunction("typeof window.initAliyunCaptcha === 'function'", { timeout: 20_000 });
    dbg("SDK ready");

    return await page.evaluate(async (sceneId, regionId, prefixId) => {
      window.AliyunCaptchaConfig = { region: regionId, prefix: prefixId };
      return await new Promise((resolve) => {
        let done = false;
        const finish = (v) => { if (!done) { done = true; resolve(v || null); } };
        try {
          window.initAliyunCaptcha({
            SceneId: sceneId,
            mode: "popup",
            // 注意：不传 language。阿里云 2.0 SDK 只认 "zh" / "en" 这类短码，
            // 传 "zh-CN" 会打印「language参数传入值不合法」并让验证直接失败
            // （实测 verifyResult:false, verifyCode:F001）。省略即用默认中文。
            showErrorTip: false,
            element: "#cap-holder",
            button: "#cap-btn",
            getInstance: (instance) => {
              try { instance.startTracelessVerification(); } catch { finish(null); }
            },
            success: (p) => {
              const v = typeof p === "string" ? p : p && p.captchaVerifyParam;
              finish(v);
            },
            fail: () => finish(null),
            onError: () => finish(null),
          });
        } catch { finish(null); }
        setTimeout(() => finish(null), 20_000);
      });
    }, scene, region, prefix);
  } finally {
    stopWatchdog();
    try { await browser.close(); } catch { /* 退出码不受影响 */ }
  }
}

(async () => {
  clearOomScore(process.pid); // 子进程继承此值
  const executablePath = findChromium();
  if (!executablePath) {
    process.stderr.write("[captcha] 未找到可执行 Chromium（可设 CAPTCHA_CHROMIUM_PATH）\n");
    process.exit(3);
  }
  const proxy = process.env.HTTP_PROXY || process.env.HTTPS_PROXY || "";

  for (let attempt = 1; attempt <= 3; attempt++) {
    if (memAvailableMB() < 500) {
      process.stderr.write(`[captcha] 第 ${attempt}/3 次：可用内存不足 500MB，等待重试\n`);
      await new Promise((r) => setTimeout(r, 8000));
      continue;
    }
    try {
      const param = await solveOnce(executablePath, proxy);
      if (param && String(param).trim()) {
        process.stdout.write(`VERIFY_PARAM=${String(param).trim()}\n`);
        process.exit(0);
      }
      process.stderr.write(`[captcha] 第 ${attempt}/3 次未产出 verifyParam\n`);
    } catch (e) {
      process.stderr.write(`[captcha] 第 ${attempt}/3 次异常: ${(e && e.message) || e}\n`);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  process.exit(4);
})().catch((e) => {
  process.stderr.write(`[captcha] ERR ${(e && e.message) || e}\n`);
  process.exit(5);
});
