import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright-core";
import { gatewayDir } from "../store/fs-common.js";

/**
 * MiniMax 网页登录：打开受控 Edge/Chrome，用户在页面完成登录后
 * 从 localStorage 读取 `_token`（JWT），关闭浏览器并自动入池。
 */

const LOGIN_URL = process.env.MINIMAX_WEB_URL || "https://agent.minimax.cn/";
const BROWSER_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/microsoft-edge",
];

const flows = new Map();
let activeContext = null;

function findBrowser() {
  if (process.env.MINIMAX_BROWSER_PATH && existsSync(process.env.MINIMAX_BROWSER_PATH)) {
    return process.env.MINIMAX_BROWSER_PATH;
  }
  return BROWSER_CANDIDATES.find((path) => existsSync(path)) || null;
}

function isJwt(value) {
  return typeof value === "string" && /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(value.trim());
}

function tokenFromStorage(storage) {
  if (!storage || typeof storage !== "object") return null;
  for (const key of ["_token", "token", "access_token", "accessToken"]) {
    const value = storage[key];
    if (isJwt(value)) return value.trim();
    if (typeof value === "string" && value.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(value);
        const nested = parsed?.access_token || parsed?.accessToken || parsed?.token;
        if (isJwt(nested)) return nested.trim();
      } catch {
        // 忽略非 JSON
      }
    }
  }
  for (const value of Object.values(storage)) {
    if (isJwt(value)) return value.trim();
  }
  return null;
}

function cleanupStaleProfiles() {
  const tmp = join(gatewayDir(), "tmp");
  if (!existsSync(tmp)) return;
  try {
    for (const name of readdirSync(tmp)) {
      if (!name.startsWith("minimax-login-")) continue;
      const dir = join(tmp, name);
      try {
        if (Date.now() - statSync(dir).mtimeMs > 60 * 60_000) {
          rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        }
      } catch {
        // 忽略单个目录
      }
    }
  } catch {
    // 忽略 tmp 不可读
  }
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
      // 下次启动时清理
    }
  }
  if (activeContext === context) activeContext = null;
}

export async function startMiniMaxWebLogin() {
  if (activeContext) {
    // 上一次流程可能已失联（前端丢失 flowId / 轮询已停但窗口还开着）。
    // 窗口还活着且有 pending 流程 → 返回原 flowId 让前端继续轮询；
    // 否则强制回收旧窗口后重开，而不是永远卡在「已有登录窗口进行中」。
    const pending = [...flows.values()].find(
      (flow) => flow.context === activeContext && flow.status === "pending"
    );
    if (pending) {
      return {
        flowId: pending.id,
        authUrl: LOGIN_URL,
        browser: findBrowser(),
        reused: true,
        message: "已有登录窗口，请继续在已打开的浏览器里完成 MiniMax 登录",
      };
    }
    await activeContext.close().catch(() => {});
    if (activeContext) activeContext = null;
  }
  const executablePath = findBrowser();
  if (!executablePath) {
    const err = new Error("未找到 Edge / Chrome，可设置 MINIMAX_BROWSER_PATH 指定浏览器");
    err.code = "minimax_browser_missing";
    throw err;
  }

  cleanupStaleProfiles();
  const flowId = `mmw-${randomBytes(8).toString("hex")}`;
  const profileDir = join(
    gatewayDir(),
    "tmp",
    `minimax-login-${Date.now()}-${randomBytes(3).toString("hex")}`
  );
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

  const flow = {
    id: flowId,
    context,
    profileDir,
    createdAt: Date.now(),
    status: "pending",
    token: null,
    message: "请在浏览器窗口完成 MiniMax 登录",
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

  flow.timer = setInterval(async () => {
    if (!flow.context) return;
    if (Date.now() - flow.createdAt > 5 * 60_000) {
      flow.status = "failed";
      flow.message = "登录超时，请重新发起";
      await cleanupFlow(flow);
      return;
    }
    try {
      const pages = flow.context.pages();
      for (const target of pages) {
        const storage = await target.evaluate(() => {
          const out = {};
          for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key) out[key] = localStorage.getItem(key);
          }
          return out;
        }).catch(() => null);
        const token = tokenFromStorage(storage);
        if (token) {
          flow.token = token;
          flow.status = "ready";
          flow.message = "登录成功，已获取 MiniMax token";
          await cleanupFlow(flow);
          return;
        }
      }
    } catch {
      // 浏览器关闭后由 close 事件收尾
    }
  }, 1500);
  flow.timer.unref?.();

  return { flowId, authUrl: LOGIN_URL, browser: executablePath };
}

export async function pollMiniMaxWebLogin(flowId) {
  const flow = flows.get(flowId);
  if (!flow) throw new Error("MiniMax 登录流程不存在或已过期");
  if (flow.status === "ready" && flow.token) {
    const token = flow.token;
    flows.delete(flowId);
    await cleanupFlow(flow);
    let expiresIn = 24 * 3600;
    try {
      const payload = JSON.parse(Buffer.from(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
      const exp = Number(payload?.exp);
      if (Number.isFinite(exp)) expiresIn = Math.max(60, exp - Math.floor(Date.now() / 1000));
    } catch {
      // 用默认有效期
    }
    return {
      status: "ready",
      account: {
        provider: "minimax",
        accessToken: token,
        refreshToken: null,
        expiresIn,
        label: "MiniMax Web",
        meta: { loginVia: "web-browser" },
      },
    };
  }
  if (flow.status === "failed") {
    flows.delete(flowId);
    await cleanupFlow(flow);
    throw new Error(flow.message || "MiniMax 登录失败");
  }
  return { status: "pending", message: flow.message };
}

export async function cancelMiniMaxWebLogin(flowId) {
  const flow = flows.get(flowId);
  if (!flow) return false;
  flows.delete(flowId);
  await cleanupFlow(flow);
  return true;
}
