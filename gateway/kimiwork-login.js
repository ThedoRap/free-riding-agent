import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { gatewayDir } from "../store/fs-common.js";
import { kimiworkTokenLifetimeSeconds } from "./kimiwork.js";

/**
 * KimiWork 浏览器辅助短信登录。
 *
 * ── 为什么必须开真浏览器 ────────────────────────────────────
 * SendVerifyCode 要求携带网易易盾 validate 令牌（Connect 错误 20101）。
 * 官方页面加载即以无感模式（api/v3/get type=5）起易盾，真实环境静默通过；
 * 探针实测：Node 直发必 20101，受控 Edge 里无感校验失败后还会降级成滑块
 * （api/v3/get type=2）。validate 由易盾 SDK 的加密行为数据生成，无法在
 * Node 侧伪造。因此在受控窗口里让用户真实操作 —— 无感在真实浏览器里
 * 自动过，网关从网络层截 LoginWithSMS 响应拿 token 对，等于官方桌面端
 * 「嵌网页登录」的同款做法。
 *
 * 同时兼容窗口里发生的任何登录方式（微信扫码回调等）：凡 auth.kimi.com
 * 响应带 access_token 即捕获，device_id 从该请求的 x-msh-device-id 头取，
 * 保证账号凭据与登录设备一致。
 */

const LOGIN_URL = "https://www.kimi.com/";
const FLOW_TTL_MS = 10 * 60_000;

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

function hasDisplay() {
  if (process.platform !== "linux") return true;
  const display = String(process.env.DISPLAY || "").trim();
  if (!display) return false;
  if (/^:[0-9]{1,4}$/.test(display)) return existsSync(`/tmp/.X11-unix/X${display.slice(1)}`);
  return true;
}

function findBrowser() {
  if (process.env.KIMIWORK_BROWSER_PATH && existsSync(process.env.KIMIWORK_BROWSER_PATH)) {
    return process.env.KIMIWORK_BROWSER_PATH;
  }
  return BROWSER_CANDIDATES.find((path) => existsSync(path)) || null;
}

export function kimiworkBrowserLoginReadiness() {
  const browser = findBrowser();
  if (!browser) {
    return {
      ok: false,
      code: "kimiwork_browser_missing",
      message: "未找到 Chrome / Edge（可设置 KIMIWORK_BROWSER_PATH 指定路径）",
    };
  }
  if (!hasDisplay()) {
    return {
      ok: false,
      code: "kimiwork_no_display",
      browser,
      message:
        "服务器没有可用的图形显示（DISPLAY 为空或 Xvfb 未运行），登录窗口无法显示与操作。推荐用「二维码登录」：在网关前端展示二维码，用 Kimi App / 微信扫码即可入池。",
    };
  }
  return { ok: true, browser, display: String(process.env.DISPLAY || "") };
}

async function cleanupFlow(flow) {
  if (flow.timer) clearInterval(flow.timer);
  flow.timer = null;
  const context = flow.context;
  flow.context = null;
  if (context) await context.close().catch(() => {});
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

function cleanupStaleProfiles() {
  const tmp = join(gatewayDir(), "tmp");
  if (!existsSync(tmp)) return;
  try {
    for (const name of readdirSync(tmp)) {
      if (!name.startsWith("kimiwork-login-")) continue;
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

/** 从 Connect-JSON 响应里挖 token 对；没有 access_token 返回 null。 */
function extractTokens(bodyText) {
  if (!bodyText || bodyText.length > 64_000) return null;
  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    return null;
  }
  const accessToken = String(data?.access_token || "");
  if (!accessToken) return null;
  return {
    accessToken,
    refreshToken: String(data?.refresh_token || "") || null,
    userId: String(data?.user_id || ""),
  };
}

export async function startKimiworkBrowserLogin() {
  if (activeContext) {
    const pending = [...flows.values()].find(
      (flow) => flow.context === activeContext && flow.status === "pending"
    );
    if (pending) {
      return {
        flowId: pending.id,
        authUrl: LOGIN_URL,
        browser: findBrowser(),
        reused: true,
        message: "已有登录窗口，请继续在已打开的浏览器里完成短信登录",
      };
    }
    await activeContext.close().catch(() => {});
    activeContext = null;
  }
  const readiness = kimiworkBrowserLoginReadiness();
  if (!readiness.ok) {
    const err = new Error(readiness.message);
    err.code = readiness.code;
    throw err;
  }
  const executablePath = readiness.browser;

  // playwright-core 懒加载：服务器没装这个依赖时网照常启动，只有真用
  // 浏览器兜底登录才会报「缺依赖」（主通道是面板内嵌易盾的纯 HTTP 登录）。
  let chromium;
  try {
    ({ chromium } = await import("playwright-core"));
  } catch {
    const err = new Error("playwright-core 未安装（npm i playwright-core）——浏览器兜底登录不可用，请用「二维码登录」");
    err.code = "kimiwork_browser_missing";
    throw err;
  }

  cleanupStaleProfiles();
  const flowId = `kw-${randomBytes(8).toString("hex")}`;
  const profileDir = join(gatewayDir(), "tmp", `kimiwork-login-${Date.now()}-${randomBytes(3).toString("hex")}`);
  mkdirSync(profileDir, { recursive: true });
  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath,
    headless: false,
    viewport: null,
    args: ["--start-maximized", "--no-first-run", "--no-default-browser-check"],
  });
  activeContext = context;
  const page = context.pages()[0] || (await context.newPage());
  await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});

  // 自动打开登录弹窗（真实点击，与普通用户一致）；失败不打断——用户可手动点。
  page
    .waitForTimeout(4000)
    .then(async () => {
      const btn = page.locator("button", { hasText: /^登录$/ }).first();
      await btn.click({ timeout: 5000 }).catch(() => {});
    })
    .catch(() => {});

  const flow = {
    id: flowId,
    context,
    profileDir,
    createdAt: Date.now(),
    status: "pending",
    captured: null,
    message: "请在弹出的浏览器窗口完成手机号短信登录（验证码发送的人机校验会在窗口内自动通过）",
    timer: null,
  };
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

  // 网络层捕获：auth.kimi.com 的 Connect 响应带 access_token 即为登录成功。
  // 只在捕获未完成时读 body，避免轮询类响应的白耗。
  context.on("response", async (res) => {
    if (flow.captured || flow.status !== "pending") return;
    try {
      const url = res.url();
      if (!/auth\.kimi\.com/.test(url)) return;
      const tokens = extractTokens(await res.text());
      if (!tokens) return;
      const deviceId = String(res.request().headers()["x-msh-device-id"] || "").trim();
      flow.captured = { ...tokens, deviceId };
      flow.message = "已捕获登录凭据，正在换取模型 API Key…";
    } catch {
      // body 读取失败（连接中断等）由后续请求兜底
    }
  });

  flow.timer = setInterval(async () => {
    if (!flow.context) return;
    if (flow.verifying) return;
    if (Date.now() - flow.createdAt > FLOW_TTL_MS) {
      flow.status = "failed";
      flow.message = "登录超时，请重新发起";
      await cleanupFlow(flow);
      return;
    }
    if (!flow.captured) return;
    flow.verifying = true;
    const { deviceId } = flow.captured;
    const meta = { deviceId, loginVia: "browser-sms", userId: flow.captured.userId };
    let modelApiKey = "";
    try {
      const { kimiworkCreateApiKey } = await import("./kimiwork.js");
      modelApiKey = await kimiworkCreateApiKey(flow.captured.accessToken, meta);
    } catch {
      // 与 QR 路径一致：换钥失败不阻断入池，聊天首呼懒换
    }
    flow.account = {
      provider: "kimiwork",
      accessToken: flow.captured.accessToken,
      refreshToken: flow.captured.refreshToken,
      // 与 kimiwork.js 同口径：access token 是 JWT 时按 exp 算寿命（不是写死 24h）
      expiresIn: kimiworkTokenLifetimeSeconds(flow.captured.accessToken),
      label: "KimiWork 短信",
      meta: modelApiKey ? { ...meta, modelApiKey } : meta,
    };
    flow.status = "ready";
    flow.message = "登录成功";
    await cleanupFlow(flow);
  }, 1200);
  flow.timer.unref?.();

  return { flowId, authUrl: LOGIN_URL, browser: executablePath };
}

export async function pollKimiworkBrowserLogin(flowId) {
  const flow = flows.get(String(flowId || ""));
  if (!flow) throw new Error("KimiWork 登录流程不存在或已过期");
  if (flow.status === "ready" && flow.account) {
    const account = flow.account;
    flows.delete(flowId);
    return { status: "success", account };
  }
  if (flow.status === "failed") {
    flows.delete(flowId);
    throw new Error(flow.message || "KimiWork 登录失败");
  }
  return { status: "pending", message: flow.message };
}

export async function cancelKimiworkBrowserLogin(flowId) {
  const flow = flows.get(String(flowId || ""));
  if (!flow) return false;
  flows.delete(flowId);
  await cleanupFlow(flow);
  return true;
}
