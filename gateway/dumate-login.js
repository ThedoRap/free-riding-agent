import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright-core";
import { gatewayDir } from "../store/fs-common.js";

/**
 * DuMate 网页登录：打开受控 Edge/Chrome 窗口，用户在窗口里登录百度账号，
 * 网关轮询浏览器 cookie；BDUSS 一到就用 token/get 实测验证（通过即入池，
 * 不再硬等 bce-long-term-sessionid——逆向 DuMate.exe 桌面端确认它登录成功后
 * 抓的是全量 cookie，验证才是唯一可信判据）。
 */

// 桌面端 app.config bceConsole.loginUrl 逐字（from=oa_dumate 会影响登录页布局与后端埋点口径）
const LOGIN_URL = "https://login.bce.baidu.com/?from=oa_dumate&redirect=" +
  encodeURIComponent("https://console.bce.baidu.com/");
const SETTLE_URLS = [
  "https://console.bce.baidu.com/",
  "https://console.bce.baidu.com/ai/#/app/dumate/overview",
];

const BROWSER_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/microsoft-edge",
];

const flows = new Map();
let activeContext = null;
// startDumateWebLogin 在 goto 重试期间向用户提示进展（流程对象尚未建好）。
let flowPreMessage = null;

/**
 * 是否有可用的图形显示。
 *
 * Linux 服务器通常没有 `DISPLAY`。没有它时 Chromium 的 `headless: false` 会直接
 * 启动失败（报 "Missing X server or $DISPLAY"）——这跟「没装浏览器」是两种完全
 * 不同的故障，提示必须区分开。
 *
 * 虚拟屏幕（Xvfb）由**部署层**提供并常驻（`deploy/dumate-browser-setup.sh`），
 * 网关自己不起子进程：进程生命周期不该绑在一次登录上，且从应用里 spawn
 * 外部二进制会平白扩大命令执行面。
 */
function hasDisplay() {
  if (process.platform !== "linux") return true;
  const display = String(process.env.DISPLAY || "").trim();
  if (!display) return false;
  // `:99` 这类本地屏幕：还要确认 socket 真在（避免 DISPLAY 设了但 Xvfb 没跑）
  if (/^:[0-9]{1,4}$/.test(display)) return existsSync(`/tmp/.X11-unix/X${display.slice(1)}`);
  return true;
}

function findBrowser() {
  if (process.env.DUMATE_BROWSER_PATH && existsSync(process.env.DUMATE_BROWSER_PATH)) {
    return process.env.DUMATE_BROWSER_PATH;
  }
  return BROWSER_CANDIDATES.find((path) => existsSync(path)) || null;
}

/**
 * 登录环境评估：告诉调用方「为什么打不开窗口、该怎么走」。
 *
 * 两条可用路径：
 *   1. 服务器已配好虚拟屏幕 + VNC（跑一次 `deploy/dumate-browser-setup.sh`）
 *      → 窗口能开，用户在 VNC 里操作；
 *   2. 否则用「粘贴 Cookie」——在本机浏览器登录后复制 Cookie，可见可控。
 */
export function dumateLoginReadiness() {
  const browser = findBrowser();
  if (!browser) {
    return {
      ok: false,
      code: "dumate_browser_missing",
      message: "未找到 Chrome / Chromium（可设置 DUMATE_BROWSER_PATH 指定路径）",
    };
  }
  if (!hasDisplay()) {
    return {
      ok: false,
      code: "dumate_no_display",
      browser,
      message:
        "服务器没有可用的图形显示（DISPLAY 为空或 Xvfb 未运行），登录窗口无法显示与操作。推荐用「粘贴 Cookie」：在本机浏览器登录 dumate.baidu.com，从开发者工具复制含 BDUSS 的 Cookie。若要在服务器上开登录窗口，请先执行 deploy/dumate-browser-setup.sh 配置虚拟屏幕与 VNC。",
    };
  }
  return { ok: true, browser, display: String(process.env.DISPLAY || "") };
}

/**
 * 把 cookie 列表拼成请求串。
 * - requireAll=true（宽松判据）：只要 BDUSS 在就拼——逆向结论是 token/get 才是
 *   会话有效性的唯一判据，bce-long-term-sessionid 是否存在不该挡登录。
 * - requireAll=false（严格判据）：BDUSS + bce-long-term-sessionid 双全才拼，
 *   供后台 settle 阶段判断「console 会话是否已种全」。
 */
function cookieString(cookies, { requireAll = false } = {}) {
  const pick = (name) => {
    let best = null;
    for (const cookie of cookies) {
      if (cookie.name !== name || !cookie.value) continue;
      if (!best || (cookie.domain || "").length > (best.domain || "").length) best = cookie;
    }
    return best;
  };
  if (!pick("BDUSS")) return null;
  if (requireAll && !pick("bce-long-term-sessionid")) return null;
  const byName = new Map();
  for (const cookie of cookies) {
    if (!cookie.value) continue;
    const prev = byName.get(cookie.name);
    if (!prev || (cookie.domain || "").length > (prev.domain || "").length) byName.set(cookie.name, cookie);
  }
  return [...byName.values()].map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}

async function cleanupFlow(flow) {
  if (flow.timer) clearInterval(flow.timer);
  flow.timer = null;
  const context = flow.context;
  flow.context = null;
  if (context) {
    await context.close().catch(() => {});
  }
  const dir = flow.profileDir;
  flow.profileDir = null;
  if (dir) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows 下浏览器文件句柄释放可能稍慢，残留目录由下次启动时清理
    }
  }
  if (activeContext === context) activeContext = null;
}

/** 清掉上次异常退出留下的临时浏览器 profile。 */
function cleanupStaleProfiles() {
  const tmp = join(gatewayDir(), "tmp");
  if (!existsSync(tmp)) return;
  try {
    for (const name of readdirSync(tmp)) {
      if (!name.startsWith("dumate-login-")) continue;
      const dir = join(tmp, name);
      try {
        if (Date.now() - statSync(dir).mtimeMs > 60 * 60_000) {
          rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        }
      } catch {
        // 单个目录清理失败不影响登录
      }
    }
  } catch {
    // tmp 目录不可读时忽略
  }
}

export async function startDumateWebLogin() {
  if (activeContext) {
    // 上一次流程可能已失联（前端丢失 flowId / 轮询已停但窗口还开着）。
    // 窗口已死 → 静默回收后重开；窗口还活着且有 pending 流程 → 返回原 flowId
    // 让前端继续轮询，而不是永远卡在「已有登录窗口进行中」。
    const pending = [...flows.values()].find(
      (flow) => flow.context === activeContext && flow.status === "pending"
    );
    if (pending) {
      return {
        flowId: pending.id,
        authUrl: LOGIN_URL,
        browser: findBrowser(),
        reused: true,
        message: "已有登录窗口，请继续在已打开的浏览器里完成百度登录",
      };
    }
    // 无对应 pending 流程（异常状态）→ 强制回收旧窗口后重开
    await activeContext.close().catch(() => {});
    if (activeContext === null) {
      // context.close 触发的 close 事件已清位
    } else {
      activeContext = null;
    }
  }
  // 环境评估：把「没装浏览器」与「有浏览器但没有图形显示」区分开
  const readiness = dumateLoginReadiness();
  if (!readiness.ok) {
    const err = new Error(readiness.message);
    err.code = readiness.code;
    throw err;
  }
  const executablePath = readiness.browser;

  cleanupStaleProfiles();
  const flowId = `dm-${randomBytes(8).toString("hex")}`;
  const profileDir = join(gatewayDir(), "tmp", `dumate-login-${Date.now()}-${randomBytes(3).toString("hex")}`);
  mkdirSync(profileDir, { recursive: true });
  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath,
    headless: false,
    viewport: null,
    args: ["--start-maximized", "--no-first-run", "--no-default-browser-check"],
  });
  activeContext = context;
  const page = context.pages()[0] || (await context.newPage());
  await page
    .goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 60000 })
    .catch(async (err) => {
      // goto 失败（网络/超时/窗口被手动关掉）不该留下一个停在空白页的窗口：
      // 再试一次直连主站，仍失败则报错并回收，而不是让用户对着一动不动的窗口等。
      flowPreMessage = `打开登录页失败（${err?.message || "unknown"}），正在重试…`;
      await page.goto("https://dumate.baidu.com/", { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
    });

  const flow = {
    id: flowId,
    context,
    profileDir,
    createdAt: Date.now(),
    status: "pending",
    cookie: null,
    message: flowPreMessage || "请在弹出的浏览器窗口完成百度登录",
    timer: null,
    navigated: false,
  };
  flowPreMessage = null;
  flows.set(flowId, flow);

  context.on("close", () => {
    if (flow.status === "pending") {
      flow.status = "failed";
      flow.message = "登录窗口已关闭";
    }
    flow.context = null;
    if (activeContext === context) activeContext = null;
    if (flow.timer) clearInterval(flow.timer);
    flow.timer = null;
  });

  flow.timer = setInterval(async () => {
    if (!flow.context) return;
    if (Date.now() - flow.createdAt > 5 * 60_000) {
      flow.status = "failed";
      flow.message = "登录超时，请重新发起";
      await cleanupFlow(flow);
      return;
    }
    if (flow.verifying) return;
    try {
      const cookies = await flow.context.cookies();
      // 宽松判据先试：BDUSS 在就实测 token/get（console 会话没种全也经常能过）
      const value = cookieString(cookies);
      if (value) {
        flow.verifying = true;
        flow.message = "已获取百度登录态，正在验证 DuMate 会话…";
        const verified = await verifyDumateCookie(value);
        if (verified.ok) {
          flow.cookie = value;
          flow.status = "ready";
          flow.message = "登录成功，已获取 Cookie";
          await cleanupFlow(flow);
          return;
        }
        // 验证不通过：把上游原因亮给用户（此前静默重试到超时，用户只能干等）
        flow.verifying = false;
        const reason = verified.reason ? `（${verified.reason}）` : "";
        const settled = Boolean(cookieString(cookies, { requireAll: true }));
        flow.message = settled
          ? `会话验证未通过${reason}，可能是账号风控或订阅未开通，将自动重试`
          : `百度已登录${reason}，正在建立控制台会话…`;
      }
      const hasBduss = cookies.some((cookie) => cookie.name === "BDUSS" && cookie.value);
      if (hasBduss && !flow.navigated) {
        flow.navigated = true;
        flow.message = "已登录，正在建立控制台会话…";
        await settleConsole(flow);
      } else if (hasBduss && flow.navigated && Date.now() - (flow.lastSettleAt || 0) > 20_000) {
        // 首次 settle 后 20s 仍没拿到完整 cookie：百度风控/慢跳转会让单次跳转失败，
        // 定期重试建立 console 会话，直到超时为止。
        flow.lastSettleAt = Date.now();
        await settleConsole(flow);
      }
    } catch {
      // 浏览器关闭后由 close 事件收尾
    }
  }, 1500);
  flow.timer.unref?.();

  return { flowId, authUrl: LOGIN_URL, browser: executablePath };
}

/** 在登录窗口里依次访问 console 域，把 bce-long-term-sessionid 等会话 cookie 种下来。 */
async function settleConsole(flow) {
  flow.message = "已登录，正在建立控制台会话…";
  const pages = flow.context.pages();
  const target = pages[pages.length - 1];
  if (!target) return;
  for (const url of SETTLE_URLS) {
    await target.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
  }
}

/**
 * 用候选 cookie 直接调 token/get，验证它能换到 DuMate 会话 token。
 * 返回 {ok, reason}：reason 带上游错误文案（登录已过期 / 风控 / 网络失败），
 * 供轮询层展示给用户——这是判断「登录为什么卡住」的唯一真实信号。
 */
async function verifyDumateCookie(cookie) {
  try {
    const { getDumateToken } = await import("./dumate.js");
    const token = await getDumateToken(cookie, { force: true });
    return { ok: Boolean(token), reason: "" };
  } catch (err) {
    return { ok: false, reason: (err && err.message) || "未知错误" };
  }
}

export async function pollDumateWebLogin(flowId) {
  const flow = flows.get(flowId);
  if (!flow) throw new Error("DuMate 登录流程不存在或已过期");
  if (flow.status === "ready" && flow.cookie) {
    const cookie = flow.cookie;
    flows.delete(flowId);
    await cleanupFlow(flow);
    return {
      status: "ready",
      account: {
        provider: "dumate",
        accessToken: cookie,
        refreshToken: null,
        expiresIn: 30 * 24 * 3600,
        label: "DuMate",
        meta: { loginVia: "web-browser" },
      },
    };
  }
  if (flow.status === "failed") {
    flows.delete(flowId);
    await cleanupFlow(flow);
    throw new Error(flow.message || "DuMate 登录失败");
  }
  return { status: "pending", message: flow.message };
}

export async function cancelDumateWebLogin(flowId) {
  const flow = flows.get(flowId);
  if (!flow) return false;
  flows.delete(flowId);
  await cleanupFlow(flow);
  return true;
}

/**
 * 测试钩子：往 flows 表里放一条假流程（不启动浏览器）。
 *
 * ── 为什么需要（审查 P2-5）
 *   取消路径的行为断言必须验证「服务端流程真的被清掉」。生产代码里 flows 只由
 *   startDumateWebLogin 写入（要真起 Playwright），测试里造不出来。这里提供一个
 *   只写内存表、不碰浏览器的登记入口，让 `dumateCancelHandler` 可以用真实副作用
 *   断言 —— 比 grep handler 源码里有没有 cancelDumateWebLogin 字样硬。
 *
 * 只在 NODE_ENV=test 下可用（生产误调会抛错，避免被当成功能入口）。
 */
export function __testSeedDumateFlow(flowId) {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("__testSeedDumateFlow 仅在 NODE_ENV=test 下可用");
  }
  flows.set(String(flowId), {
    id: String(flowId),
    context: null,
    profileDir: null,
    createdAt: Date.now(),
    status: "pending",
    message: "测试流程",
    timer: null,
    navigated: false,
  });
}

/** 测试钩子：当前 flows 表里的流程数。 */
export function __testDumateFlowCount() {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("__testDumateFlowCount 仅在 NODE_ENV=test 下可用");
  }
  return flows.size;
}
