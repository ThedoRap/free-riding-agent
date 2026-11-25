import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright-core";
import { gatewayDir } from "../store/fs-common.js";
import { checkOutboundUrl } from "../net/safe-fetch.js";
import { logInfo, logWarn } from "./logbuf.js";

/**
 * 「网页内远程浏览器」登录。
 *
 * ── 为什么需要它 ──────────────────────────────────────────────
 * 服务器部署时前端此前只能「粘贴 Cookie」：登录按钮要么在**用户本机**弹一个
 * 标签页（服务器抓不到那个浏览器的 Cookie），要么干脆打不开窗口。用户要的是
 * 「在面板里点登录，页面里出现一个能操作的浏览器」。
 *
 * 本模块在服务器上（Xvfb 虚拟屏幕）跑一个真正的 headful Chromium，通过 CDP
 * 把画面截成 JPEG 推给前端，并把前端的鼠标/键盘事件回放进去。于是：
 *   · Cookie 型渠道（DuMate / KukuAI / MonkeyCode / OrcaTerm）：登录完直接在
 *     **同一个浏览器上下文**里读 Cookie，不需要用户复制粘贴；
 *   · 回环回调型 OAuth（Accio / CodeArts / Antigravity）：浏览器与网关同机，
 *     `127.0.0.1` 就是网关自己 —— 上游 302 回来的 code 直接被网关收下换 token。
 *     这正是「服务器部署走不通自动回调」的根因，浏览器搬到服务器上就通了。
 *
 * ── 为什么不 headless ────────────────────────────────────────
 * 百度/华为的登录风控会识别 headless。上游实测 （dumate2api）同样用 headful。
 * Xvfb 与 x11vnc 由部署层提供（deploy/dumate-browser-setup.sh），本模块只
 * 消费 `DISPLAY`，不自己起子进程。
 */

/** 画面尺寸：与前端弹窗等比缩放，坐标按图片像素直接回放。 */
const VIEWPORT = { width: 1180, height: 760 };
/** 相邻两次抓帧的最小间隔，避免前端连点时打满 CPU。 */
const FRAME_MIN_INTERVAL_MS = 220;
/** 一次登录的总时限。华为/百度可能要过二次验证，给足 10 分钟。 */
const FLOW_TTL_MS = 10 * 60 * 1000;
/** 上游 OAuth 授权页回跳的路径（与各渠道 redirect_uri 的最后一段对应）。 */
const OAUTH_CALLBACK_PATHS = new Set(["/auth/callback-accio", "/oauth/callback", "/oauth2callback"]);

const BROWSER_CANDIDATES = [
  process.env.REMOTE_BROWSER_PATH,
  process.env.DUMATE_BROWSER_PATH,
  "/bin/chromium",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/local/bin/chromium",
  "/usr/local/bin/google-chrome",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);

function findBrowser() {
  return BROWSER_CANDIDATES.find((path) => {
    try {
      return existsSync(path) && statSync(path).isFile();
    } catch {
      return false;
    }
  }) || null;
}

/**
 * 能否在服务器上开一个「看得见」的浏览器。
 * 与 dumate-login.js 同口径：没装浏览器 / 有浏览器但没图形显示，是两种故障。
 */
/**
 * 浏览器登录是否被管理员显式关闭。
 *
 * 设 `REMOTE_LOGIN_DISABLED=1` 后所有浏览器路径直接拒绝启动：不再有 Xvfb 上的
 * Chromium 常驻、不再推 JPEG 帧。用于「只用纯 HTTP 登录、彻底省资源」的部署。
 * 关掉之后，那些必须跑页面 JS 的渠道（Accio / CodeArts 等）只能靠粘贴凭据。
 */
export function remoteLoginDisabled() {
  return /^(1|true|yes|on)$/i.test(String(process.env.REMOTE_LOGIN_DISABLED || "").trim());
}

export function remoteLoginReadiness() {
  if (remoteLoginDisabled()) {
    return {
      ok: false,
      code: "disabled_by_admin",
      browser: null,
      message: "浏览器登录已在部署配置中关闭（REMOTE_LOGIN_DISABLED=1），请使用纯 HTTP 登录或粘贴凭据",
    };
  }
  const browser = findBrowser();
  if (!browser) {
    return { ok: false, code: "browser_missing", browser: null, message: "未找到 Chromium / Chrome" };
  }
  if (process.platform === "linux") {
    const display = String(process.env.DISPLAY || "").trim();
    if (!display) {
      return { ok: false, code: "no_display", browser, message: "服务器没有图形显示（DISPLAY 为空）" };
    }
    if (/^:[0-9]{1,4}$/.test(display) && !existsSync(`/tmp/.X11-unix/X${display.slice(1)}`)) {
      return { ok: false, code: "no_display", browser, message: `虚拟屏幕 ${display} 未运行` };
    }
  }
  return { ok: true, code: null, browser, display: String(process.env.DISPLAY || "") };
}

// ── Cookie 工具 ───────────────────────────────────────────────────────────

/** 同名 Cookie 取 domain 最长的那个（父域与子域会同时存在）。 */
function pickCookie(cookies, name) {
  let best = null;
  for (const cookie of cookies) {
    if (cookie.name !== name || !cookie.value) continue;
    if (!best || (cookie.domain || "").length > (best.domain || "").length) best = cookie;
  }
  return best;
}

/** 把该浏览器上下文的全部 Cookie 拼成 `a=b; c=d`（同名只留一份）。 */
function cookieHeader(cookies, { require = [] } = {}) {
  for (const name of require) {
    if (!pickCookie(cookies, name)) return null;
  }
  const byName = new Map();
  for (const cookie of cookies) {
    if (!cookie.value) continue;
    const prev = byName.get(cookie.name);
    if (!prev || (cookie.domain || "").length > (prev.domain || "").length) byName.set(cookie.name, cookie);
  }
  return [...byName.values()].map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}

/** 从 JWT 载荷里取字段（OrcaTerm 的 uin 等身份信息藏在 token 里）。 */
function jwtClaims(token) {
  try {
    const part = String(token).split(".")[1];
    if (!part) return {};
    return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch {
    return {};
  }
}

// ── 渠道登录画像 ─────────────────────────────────────────────────────────

/**
 * 每个渠道怎么「在浏览器里登」以及登完怎么取凭据。
 *
 * kind:
 *   · "cookie"   —— 用户在页面里登录，轮询浏览器 Cookie/存储直到能验证通过；
 *   · "oauth"    —— 网关自己拼授权地址，浏览器 302 回 127.0.0.1 由网关收 code；
 *   · "manual"   —— 没有已知登录入口（只能给地址栏让用户自己走），凭据靠扫描。
 */
/**
 * 每个渠道怎么「在浏览器里登」以及登完怎么取凭据。
 *
 * kind:
 *   · "cookie"   —— 用户在页面里登录，轮询浏览器 Cookie/存储直到能验证通过；
 *   · "oauth"    —— 网关自己拼授权地址，浏览器 302 回 127.0.0.1 由网关收 code；
 *   · "storage"  —— 同 cookie，但凭据在 localStorage 里（OrcaTerm 的 JWT）；
 *   · "manual"   —— 没有已知登录入口（只能给地址栏让用户自己走），凭据靠扫描。
 *
 * openSteps（可选）：登录表单不在落地页上，要先在页面里点几下才会出现。
 * 每步是 `{ click: [选择器候选...] }` 或 `{ waitMs }`，按顺序执行；找到第一个
 * 命中的选择器就点它。用选择器候选而不是坐标，因为坐标随视口/字体变化。
 * 这些路径都是 2026-10 在服务器上用真实浏览器逐个点出来的（见各条注释）。
 */
const PROFILES = {
  dumate: {
    label: "DuMate（百度搭子）",
    kind: "cookie",
    // 登录必须落在 passport，再跳到 console 域种下 bce-long-term-sessionid。
    loginUrl:
      "https://login.bce.baidu.com/?redirect=" + encodeURIComponent("https://console.bce.baidu.com/"),
    settleUrls: ["https://console.bce.baidu.com/", "https://console.bce.baidu.com/ai/#/app/dumate/overview"],
    cookieRequire: ["BDUSS", "bce-long-term-sessionid"],
  },
  kuku: {
    label: "KukuAI（百度文库）",
    kind: "cookie",
    loginUrl: "https://kuku.baidu.com/",
    cookieRequire: ["BDUSS", "STOKEN", "BAIDUID"],
    // 首页是工作台，登录框在左下角头像的弹出菜单里。入口是菜单触发器上那个
    // 无文本的 svg 箭头（`button#reka-dropdown-menu-trigger-v-13 > svg.ml-2`）。
    // 点开后是百度通行证表单：手机号/用户名/邮箱 + 密码。
    openSteps: [
      { waitMs: 3000 },
      { click: ["button#reka-dropdown-menu-trigger-v-13 > svg", "button[id^='reka-dropdown-menu-trigger']", "button[id^='reka-dropdown-menu-trigger'] > svg.ml-2"] },
      { waitMs: 2500 },
      // 菜单里可能有「登录」项，有就点掉
      { click: ["[role='menuitem']", "li[role='menuitem']"] },
      { waitMs: 2000 },
    ],
  },
  monkeycode: {
    label: "MonkeyCode 国内版",
    kind: "cookie",
    loginUrl: "https://monkeycode-ai.com/login",
    cookieRequire: ["monkeycode_ai_session"],
    // 登录页默认只给「GitHub / Google」等第三方入口，邮箱密码表单藏在
    // 「Email and Password」这个分组按钮里，要先点开。
    openSteps: [
      { waitMs: 2500 },
      { click: ["button:has-text('Email and Password')", "[class*='group/button']", "text=Email and Password"] },
      { waitMs: 2000 },
    ],
  },
  "monkeycode-intl": {
    label: "MonkeyCode 国际版",
    kind: "cookie",
    loginUrl: "https://monkeycode-ai.net/login",
    cookieRequire: ["monkeycode_ai_session"],
    openSteps: [
      { waitMs: 2500 },
      { click: ["text=Email and Password", "button:has-text('Email and Password')"] },
      { waitMs: 2000 },
    ],
  },
  orcaterm: {
    label: "OrcaTerm（腾讯云）",
    kind: "storage",
    // 登录成功的判据是控制台写入的 ot_session Cookie。localStorage 里的 oauth_access_token 作为旁路。
    cookieRequire: ["ot_session"],
    loginUrl: "https://orcaterm.cloud.tencent.com/terminal",
    // 左下角头像 → 弹出面板里的「立即登录」→ 腾讯云统一登录（表单在跨域
    // iframe 里，扫描器靠 page.frames() 进去）。头像与按钮都没有稳定 id，
    // 用 class 与文本双候选。
    openSteps: [
      { waitMs: 3500 },
      // 先关掉「小程序扫码」提示气泡，它会盖住头像
      { click: [".signin-promo-close", "[class*='bubble'] [class*='close']"] },
      { waitMs: 600 },
      { click: [".orcaterm-header-avatar", ".avatar-inner", ".ot-custom-user-avatar"] },
      { waitMs: 1800 },
      { click: ["span.ot-btn-update-package", ".accsys-control-panel__corner-btn"] },
      { waitMs: 2500 },
    ],
  },
  accio: {
    label: "Accio 国际版",
    kind: "oauth",
    providerId: "accio",
    consentUrl: "https://www.accio.com/",
  },
  "accio-cn": {
    label: "Accio 国内版",
    kind: "oauth",
    providerId: "accio-cn",
    consentUrl: "https://www.accio-ai.com/",
  },
  codearts: {
    label: "CodeArts（华为云）",
    kind: "oauth",
    providerId: "codearts",
    consentUrl: "https://codearts.huaweicloud.com/",
  },
  antigravity: {
    label: "Antigravity（Google）",
    kind: "oauth",
    providerId: "antigravity",
    consentUrl: "https://accounts.google.com/",
  },
  officeace: {
    label: "OfficeAce（华为云果办）",
    kind: "manual",
    consentUrl: "https://www.huaweicloud.com/",
  },
};


export function remoteProfile(provider) {
  const profile = PROFILES[provider];
  return profile ? { provider, ...profile } : null;
}

export function remoteCapableProviders() {
  return Object.keys(PROFILES);
}

// ── 会话管理 ─────────────────────────────────────────────────────────────

const sessions = new Map();
let active = null; // 同一时刻只允许一个：多窗口同时登录会互相覆盖 Cookie

function cleanupStaleProfiles() {
  const tmp = join(gatewayDir(), "tmp");
  if (!existsSync(tmp)) return;
  try {
    for (const name of readdirSync(tmp)) {
      if (!name.startsWith("remote-login-")) continue;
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
    // tmp 不可读时忽略
  }
}

async function teardown(session) {
  if (!session) return;
  session.done = true;
  if (session.timer) clearTimeout(session.timer);
  session.timer = null;
  const context = session.context;
  session.context = null;
  session.page = null;
  session.cdp = null;
  if (context) await context.close().catch(() => {});
  const dir = session.profileDir;
  session.profileDir = null;
  if (dir) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {
      // Windows 上句柄释放慢，残留由下次启动清理
    }
  }
  if (active === session) active = null;
}

function publicState(session) {
  return {
    flowId: session.id,
    provider: session.provider,
    label: session.profile.label,
    kind: session.profile.kind,
    status: session.status,
    message: session.message,
    url: session.currentUrl || session.profile.loginUrl || "",
    title: session.pageTitle || "",
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    account: session.account || null,
    // 前端据此显示「需要人工确认」的按钮（manual / cookie 型都允许手动触发一次校验）
    canFinish: session.status === "pending",
  };
}

/** 起一个受控浏览器并把登录页开好。 */
export async function startRemoteLogin({ provider, port = 8790 } = {}) {
  const profile = PROFILES[provider];
  if (!profile) throw Object.assign(new Error(`渠道 ${provider} 不支持网页内登录`), { code: "unsupported" });

  const readiness = remoteLoginReadiness();
  if (!readiness.ok) {
    throw Object.assign(new Error(readiness.message), { code: readiness.code });
  }

  // 上一个会话还活着就复用（前端刷新/重复点击不该每次重开浏览器）。
  // 但**只复用同一个渠道的**：换了渠道说明用户在登另一个账号，把百度窗口
  // 当成 Accio 授权页返给他只会让人一头雾水。
  if (active && active.status === "pending") {
    if (active.provider === provider) return publicState(active);
    await teardown(active);
  }
  if (active) await teardown(active);

  cleanupStaleProfiles();
  const flowId = `rb-${randomBytes(8).toString("hex")}`;
  const profileDir = join(gatewayDir(), "tmp", `remote-login-${Date.now()}-${randomBytes(3).toString("hex")}`);
  mkdirSync(profileDir, { recursive: true });

  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath: readiness.browser,
    headless: false,
    viewport: VIEWPORT,
    args: ["--no-first-run", "--no-default-browser-check", "--disable-features=Translate", "--window-position=0,0"],
  });
  const page = context.pages()[0] || (await context.newPage());
  await page.setViewportSize(VIEWPORT).catch(() => {});
  // 出站闸门：这个浏览器能被面板那头的用户完全操控，若不设限就成了一条
  // 「用浏览器去打内网」的通道（云元数据 169.254.169.254、同机管理口等）。
  // 唯一的例外是网关自己的回环回调口 —— OAuth 授权页正是要 302 回这里。
  await context.route("**/*", (route) => {
    const requestUrl = route.request().url();
    if (isAllowedBrowserUrl(requestUrl, port)) return route.continue();
    return route.abort("blockedbyclient");
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Page.enable").catch(() => {});

  const session = {
    id: flowId,
    provider,
    profile,
    context,
    page,
    cdp,
    profileDir,
    port,
    createdAt: Date.now(),
    status: "pending",
    message: "正在打开登录页…",
    currentUrl: "",
    account: null,
    frame: null,
    frameAt: 0,
    busy: false,
    timer: null,
    oauth: null,
  };
  sessions.set(flowId, session);
  active = session;

  context.on("close", () => {
    if (session.status === "pending") {
      session.status = "failed";
      session.message = "登录窗口已关闭";
    }
    session.context = null;
    if (active === session) active = null;
  });

  // OAuth 型：先拼授权地址，浏览器直接开到授权页
  let startUrl = profile.loginUrl;
  if (profile.kind === "oauth") {
    const built = await buildOAuthStart(session);
    startUrl = built.authUrl;
    session.oauth = built;
    session.message = "请在下方窗口完成授权，完成后会自动入池";
  } else {
    session.message = profile.kind === "manual"
      ? "在下方窗口里自行打开登录页；登录完成后点「我已登录，提取凭据」"
      : "请在下方窗口里完成登录，成功后会自动入池";
  }

  try {
    await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  } catch {
    // 打不开主站不该留一个空白窗口：提示用户可在地址栏里自行前往
    session.message = "登录页加载失败，可在地址栏里手动输入网址";
  }
  session.currentUrl = page.url();
  // 首页的标题也要读一次：标题没进过状态，前端工具条就会一直空着。
  session.pageTitle = await page.title().catch(() => "");

  // 有些渠道的登录表单不在落地页上，要先点几下才出来（见 PROFILES.openSteps）。
  // 这段必须与建会话同步完成：等前端来点的时候，入口按钮往往已经被自动消失的
  // 提示气泡盖住或替换掉了（OrcaTerm 的头像气泡就是这样）。
  if (Array.isArray(profile.openSteps) && profile.openSteps.length) {
    session.message = "正在打开登录面板…";
    await runOpenSteps(session, profile.openSteps);
  }

  scheduleChecks(session);
  logInfo("login", `网页内登录已启动：${profile.label}（${flowId}）`);
  return publicState(session);
}

/**
 * 执行「打开登录表单」的步骤序列。
 *
 * 每一步是 `{ click: [选择器候选...] }` 或 `{ waitMs }`。选择器候选按顺序试，
 * 第一个命中的点掉；全都没命中就静默继续 —— 这些路径都是对特定站点 DOM
 * 的观察结果，页面改版后必然失效，失效时不该让整个登录流程挂掉，用户仍可
 * 切到「完整浏览器画面」自己点。
 */
async function runOpenSteps(session, steps) {
  for (const step of steps) {
    if (session.done) return;
    if (step.waitMs) {
      await session.page.waitForTimeout(Number(step.waitMs) || 500).catch(() => {});
      continue;
    }
    const selectors = Array.isArray(step.click) ? step.click : [step.click].filter(Boolean);
    for (const selector of selectors) {
      let clicked = false;
      // 选择器可能落在主文档，也可能落在跨域 iframe 里
      for (const frame of session.page.frames()) {
        try {
          const locator = frame.locator(selector).first();
          if (!(await locator.count())) continue;
          await locator.click({ timeout: 4000 });
          clicked = true;
          break;
        } catch {
          // 该 frame 里点不到（不可见/被遮挡/选择器语法不支持）：试下一个候选
        }
      }
      if (clicked) break;
    }
    await session.page.waitForTimeout(400).catch(() => {});
  }
  session.currentUrl = session.page.url();
  session.pageTitle = await session.page.title().catch(() => session.pageTitle || "");
  if (!session.done) session.message = "请在下方完成登录，成功后会自动入池";
}

/** 按渠道拼 OAuth 授权地址（回环地址就是网关自己）。 */
async function buildOAuthStart(session) {
  const provider = session.provider;
  if (provider === "accio" || provider === "accio-cn") {
    const { startAccioLogin } = await import("./accio.js");
    const redirectUri = `http://127.0.0.1:${session.port}/auth/callback-accio`;
    const { state, authUrl } = startAccioLogin(provider, redirectUri);
    return { state, authUrl, redirectUri };
  }
  if (provider === "codearts") {
    const { startCodeartsLogin } = await import("./codearts.js");
    const { ticketId, authUrl } = await startCodeartsLogin(provider, session.port);
    return { ticketId, authUrl, redirectUri: `http://127.0.0.1:${session.port}/oauth/callback` };
  }
  if (provider === "antigravity") {
    const { buildAntigravityAuthUrl } = await import("./antigravity.js");
    const state = randomBytes(16).toString("hex");
    const redirectUri = `http://127.0.0.1:${session.port}/oauth2callback`;
    return { state, authUrl: buildAntigravityAuthUrl(redirectUri, state), redirectUri };
  }
  throw Object.assign(new Error(`渠道 ${provider} 没有 OAuth 登录配置`), { code: "unsupported" });
}

/** 轮询「登录到底成没成」。凭据校验会打网络，用 busy 单飞避免叠加。 */
function scheduleChecks(session) {
  const tick = async () => {
    if (session.done || !session.context) return;
    if (Date.now() - session.createdAt > FLOW_TTL_MS) {
      session.status = "failed";
      session.message = "登录超时（10 分钟），请重新发起";
      await teardown(session);
      return;
    }
    if (!session.busy && session.status === "pending") {
      session.busy = true;
      try {
        await collectOnce(session);
      } catch (err) {
        session.message = err?.message || "登录状态检查失败";
      } finally {
        session.busy = false;
      }
    }
    if (!session.done && session.status === "pending") {
      session.timer = setTimeout(tick, 2500);
      session.timer.unref?.();
    }
  };
  session.timer = setTimeout(tick, 2500);
  session.timer.unref?.();
}

/** 一次凭据采集：cookie 型读 Cookie，storage 型读 localStorage。 */
async function collectOnce(session, { manual = false } = {}) {
  const { profile } = session;
  if (profile.kind === "oauth") {
    // OAuth 由回调端点推进；这里只更新「等待中」文案
    if (session.status === "pending") session.message = "等待浏览器授权完成…";
    return;
  }
  if (profile.kind === "manual") {
    if (!manual) return;
    const credential = await scanStorageCredential(session);
    if (!credential) throw new Error("没有在当前页面找到可用凭据：请确认已登录，或改用粘贴方式导入");
    await finishWithAccount(session, credential);
    return;
  }

  const cookies = await session.context.cookies();
  if (profile.kind === "storage") {
    const credential = await scanStorageCredential(session);
    if (credential) {
      await finishWithAccount(session, credential);
      return;
    }
    // 存储里没有时再看 Cookie（部分控制台把 token 种在 Cookie 里）
    const header = cookieHeader(cookies, { require: profile.cookieRequire || [] });
    if (header) {
      try {
        const credential = await buildCookieAccount(session.provider, header);
        await finishWithAccount(session, credential);
        return;
      } catch (err) {
        session.message = err?.message || "Cookie 校验未通过";
      }
    }
    if (manual) throw new Error(session.message || "尚未登录");
    session.message = session.message || "请在窗口里完成登录";
    return;
  }

  const header = cookieHeader(cookies, { require: profile.cookieRequire || [] });
  if (!header) {
    if (manual) throw new Error("还没有拿到完整登录 Cookie，请先在窗口里登录");
    return;
  }
  // 双 Cookie 齐了不等于能用：真正调一次上游校验通过才入池
  session.message = "已取得登录态，正在校验…";
  const credential = await buildCookieAccount(session.provider, header);
  await finishWithAccount(session, credential);
}

/** Cookie 型渠道：把整段Cookie变成账号输入，并顺手验证一次。 */
async function buildCookieAccount(provider, header) {
  if (provider === "dumate") {
    const { getDumateToken } = await import("./dumate.js");
    await getDumateToken(header, { force: true });
    return {
      provider,
      accessToken: header,
      refreshToken: null,
      expiresIn: 30 * 24 * 3600,
      label: "DuMate",
      meta: { loginVia: "remote-browser" },
    };
  }
  if (provider === "kuku") {
    const { ensureTokenTriple, effectiveKukuCookie } = await import("./kuku.js");
    let warning = "";
    try {
      await ensureTokenTriple(header, { force: true });
    } catch (err) {
      // errno=-6（业务 STOKEN 缺失）时上游约束 // 有效，后续模型刷新/转发会走自愈路径重试换发；其它错误照旧抛出。
      if (err?.code !== "validation_failed") throw err;
      warning = err.message;
    }
    return {
      provider,
      accessToken: effectiveKukuCookie(header),
      refreshToken: null,
      expiresIn: 30 * 24 * 3600,
      label: "KukuAI",
      meta: { loginVia: "remote-browser", ...(warning ? { kukuWarning: warning } : {}) },
    };
  }
  if (provider === "monkeycode" || provider === "monkeycode-intl") {
    const { verifyMonkeycodeSession, discoverMonkeycodeImageId } = await import("./monkeycode.js");
    const cookie = pickCookie(parseCookieHeader(header), "monkeycode_ai_session");
    const session = cookie?.value || "";
    const info = await verifyMonkeycodeSession(provider, session);
    const imageId = await discoverMonkeycodeImageId(provider, session).catch(() => "");
    return {
      provider,
      accessToken: session,
      refreshToken: null,
      expiresIn: 30 * 24 * 3600,
      label: info.name || "MonkeyCode",
      meta: { loginVia: "remote-browser", userId: info.userId || "", ...(imageId ? { imageId } : {}) },
    };
  }
  if (provider === "orcaterm") {
    // Cookie 旁路：ot_session=…（整段 Cookie 头里挑出裸 JWT）
    const cookies = parseCookieHeader(header);
    const otSession = cookies.find((c) => c.name === "ot_session");
    const token = String(otSession?.value || header.trim());
    const { orcatermUserInfo, normalizeOrcatermToken, decodeOrcatermJwt } = await import("./orcaterm.js");
    const jwt = normalizeOrcatermToken(token);
    const claims = decodeOrcatermJwt(jwt);
    // 已过期的当场拒收（等下一轮新 Cookie）
    if (claims?.exp && claims.exp * 1000 <= Date.now()) throw new Error("ot_session 已过期，请在窗口里重新扫码");
    // 打一次 GetUserInfo 真实校验
    const info = await orcatermUserInfo(jwt, claims?.userId || "");
    return {
      provider,
      accessToken: jwt,
      refreshToken: null,
      expiresIn: claims?.exp ? Math.max(60, claims.exp - Math.floor(Date.now() / 1000)) : 2 * 3600,
      label: info.nickname || "OrcaTerm",
      meta: { loginVia: "remote-browser", userId: info.userId },
    };
  }
  throw new Error(`渠道 ${provider} 没有 Cookie 采集器`);
}

/** 把 `a=b; c=d` 解析回 [{name,domain,value}] 形状，复用 pickCookie。 */
function parseCookieHeader(header) {
  return String(header)
    .split(";")
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const at = pair.indexOf("=");
      return at > 0 ? { name: pair.slice(0, at), value: pair.slice(at + 1), domain: "" } : null;
    })
    .filter(Boolean);
}

/**
 * 扫页面存储里像凭据的东西（OrcaTerm 的 oauth_access_token、OfficeAce 的
 * model_app_key/secret）。只读当前页面的 localStorage / sessionStorage。
 */
async function scanStorageCredential(session) {
  if (!session.page) return null;
  let entries = [];
  try {
    entries = await session.page.evaluate(() => {
      const out = [];
      for (const store of [window.localStorage, window.sessionStorage]) {
        try {
          for (let i = 0; i < store.length; i += 1) {
            const key = store.key(i);
            out.push([key, store.getItem(key)]);
          }
        } catch {
          // 存储被禁用
        }
      }
      return out;
    });
  } catch {
    return null;
  }
  const flat = entries.filter(([key, value]) => key && typeof value === "string");
  const find = (patterns) => {
    for (const [key, value] of flat) {
      if (patterns.some((re) => re.test(key)) && value.length >= 16) return { key, value };
    }
    return null;
  };

  if (session.provider === "orcaterm") {
    const hit = find([/oauth_?access_?token/i, /^token$/i, /access_?token/i, /jwt/i]);
    const token = hit?.value || "";
    if (!/^eyJ[\w-]+\.[\w-]+\./.test(token)) return null;
    const claims = jwtClaims(token);
    const userId = String(claims.uin || claims.userId || claims.sub || "").trim()
      || (flat.find(([key]) => /^uin$|^userId$/i.test(key))?.[1] ?? "");
    if (!userId) return null;
    return {
      provider: "orcaterm",
      accessToken: token,
      refreshToken: null,
      expiresIn: 2 * 3600,
      label: claims.nickname || claims.name || "OrcaTerm",
      meta: { loginVia: "remote-browser", userId: String(userId) },
    };
  }

  if (session.provider === "officeace") {
    const key = find([/model_?app_?key/i, /app_?key/i]);
    const secret = find([/model_?app_?secret/i, /app_?secret/i]);
    if (!key || !secret) return null;
    const base = flat.find(([name, value]) => /base_?url/i.test(name) && /^https?:\/\//.test(value))?.[1] || "";
    return {
      provider: "officeace",
      accessToken: `${key.value}||${secret.value}${base ? `@${base}` : ""}`,
      refreshToken: null,
      expiresIn: 365 * 24 * 3600,
      label: "OfficeAce",
      meta: { loginVia: "remote-browser" },
    };
  }
  return null;
}

async function finishWithAccount(session, credential) {
  const { importAccount } = await import("../server/services/accounts-service.js");
  const account = await importAccount(credential);
  session.account = { id: account.id, label: account.label, provider: account.provider };
  session.status = "success";
  session.message = "登录成功，账号已入池";
  logInfo("login", `网页内登录成功：${session.profile.label}`);
  // 成功后留 20 秒让前端读到结果再收窗口
  const closing = setTimeout(() => teardown(session), 20_000);
  closing.unref?.();
}

// ── 对外：状态 / 画面 / 输入 ─────────────────────────────────────────────

export function remoteLoginState(flowId) {
  const session = sessions.get(flowId);
  if (!session) return null;
  return publicState(session);
}

/** 抓一帧 JPEG。带最小间隔与「抓帧失败沿用上一帧」。 */
export async function remoteLoginFrame(flowId) {
  const session = sessions.get(flowId);
  if (!session) return null;
  const now = Date.now();
  if (session.frame && now - session.frameAt < FRAME_MIN_INTERVAL_MS) return session.frame;
  if (!session.cdp) return session.frame;
  try {
    const { data } = await session.cdp.send("Page.captureScreenshot", {
      format: "jpeg",
      quality: 62,
      captureBeyondViewport: false,
      fromSurface: true,
    });
    session.frame = Buffer.from(data, "base64");
    session.frameAt = now;
    if (session.page) {
      const url = session.page.url();
      // 标题只在地址变化时读一次：既让工具条能显示「你在哪个页面」，
      // 也避免每帧多一次 CDP 往返。
      if (url !== session.currentUrl) {
        session.currentUrl = url;
        session.pageTitle = await session.page.title().catch(() => session.pageTitle || "");
      }
    }
  } catch {
    // 页面跳转中/窗口已关：沿上一帧
  }
  return session.frame;
}

const KEY_CODES = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Escape: { code: "Escape", keyCode: 27 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Delete: { code: "Delete", keyCode: 46 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
};

/**
 * 回放前端输入。
 * @param {object} event
 *   { type: "click", x, y, button? } | { type: "type", text }
 *   | { type: "key", key } | { type: "scroll", x, y, deltaY }
 *   | { type: "navigate", url } | { type: "reload" }
 */
export async function remoteLoginInput(flowId, event = {}) {
  const session = sessions.get(flowId);
  if (!session) throw Object.assign(new Error("登录会话不存在或已过期"), { code: "not_found" });
  if (!session.cdp || !session.page) throw new Error("登录窗口已关闭");
  const cdp = session.cdp;

  if (event.type === "click") {
    const x = clamp(Math.round(Number(event.x)), 0, VIEWPORT.width - 1);
    const y = clamp(Math.round(Number(event.y)), 0, VIEWPORT.height - 1);
    const button = event.button === "right" ? "right" : "left";
    const base = { x, y, button, clickCount: 1 };
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...base });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base });
    return { ok: true };
  }
  if (event.type === "type") {
    const text = String(event.text || "").slice(0, 2000);
    if (text) await cdp.send("Input.insertText", { text });
    return { ok: true };
  }
  if (event.type === "key") {
    const spec = KEY_CODES[String(event.key || "")];
    if (!spec) return { ok: false };
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: spec.code,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
      ...(spec.text ? { text: spec.text } : {}),
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: spec.code,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
    });
    return { ok: true };
  }
  if (event.type === "scroll") {
    const x = clamp(Math.round(Number(event.x)), 0, VIEWPORT.width - 1);
    const y = clamp(Math.round(Number(event.y)), 0, VIEWPORT.height - 1);
    const deltaY = clamp(Math.round(Number(event.deltaY)), -2000, 2000);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY });
    return { ok: true };
  }
  if (event.type === "navigate") {
    const url = String(event.url || "").trim();
    const check = checkOutboundUrl(url);
    if (!check.ok) throw new Error(`地址不被允许：${check.reason}`);
    await session.page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
    session.currentUrl = session.page.url();
    session.pageTitle = await session.page.title().catch(() => session.pageTitle || "");
    return { ok: true, url: session.currentUrl };
  }
  if (event.type === "reload") {
    await session.page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
    return { ok: true };
  }
  if (event.type === "back") {
    await session.page.goBack({ waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
    return { ok: true };
  }
  throw new Error(`未知输入类型：${event.type}`);
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * 浏览器请求放行判定。
 *
 * 面板那头的用户可以在这个浏览器里输任意网址，所以每个请求都要过一遍与
 * safe-fetch 同一套的出站判定（localhost / 环回 / 私有 / 链路本地 / 保留段
 * 一律拒绝）。两处例外：
 *   · `data:` / `blob:` / `about:` —— 浏览器内部资源，不产生网络出站；
 *   · 网关自己的回环回调口 `127.0.0.1:<port>` 上的回调路径 —— OAuth 授权页
 *     302 回来必须落到网关自己身上，否则「浏览器搬上服务器」这条路的全部
 *     意义就没了。只放行三个已登记的路径，其余回环地址照拦。
 */
function isAllowedBrowserUrl(rawUrl, port) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol === "data:" || url.protocol === "blob:" || url.protocol === "about:") return true;
  if (!OAUTH_CALLBACK_PATHS.has(url.pathname)) {
    const check = checkOutboundUrl(rawUrl);
    return check.ok;
  }
  const host = url.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (!isLoopback) return false;
  const actualPort = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  return actualPort === Number(port);
}

/** 手动触发一次采集（「我已登录，提取凭据」按钮）。 */
export async function remoteLoginFinish(flowId) {
  const session = sessions.get(flowId);
  if (!session) throw Object.assign(new Error("登录会话不存在或已过期"), { code: "not_found" });
  if (session.status === "success") return publicState(session);
  if (session.status !== "pending") throw new Error(session.message || "登录会话已结束");
  try {
    await collectOnce(session, { manual: true });
  } catch (err) {
    session.message = err?.message || "提取失败";
    throw err;
  }
  return publicState(session);
}

export async function cancelRemoteLogin(flowId) {
  const session = sessions.get(flowId);
  if (!session) return false;
  sessions.delete(flowId);
  await teardown(session);
  return true;
}

// ── 原生登录面板（把登录页拆成二维码 + 表单控件） ───────────────────────
//
// 为什么要这层：让用户看一个整屏浏览器窗口来做「填手机号 + 输验证码」是很怪的
// 交互 —— 他其实只想要二维码扫一下、或者输个手机号收验证码。所以这里扫登录页
// （含 iframe 与 shadow root），把「二维码图形 / 输入框 / 动作按钮」抠成结构化
// 描述；前端据此渲染原生控件，用户的操作再写回真正的 DOM 元素。
//
// 浏览器仍然是唯一的真相来源（它持有会话、执行 JS、跑风控），这里只做「投影」：
//   · 扫描 —— 只读，不改页面；
//   · 写入 —— 用原生 setter + input/change 事件，绕过 React/Vue 的受控组件遮蔽；
//   · 点击 —— 在元素上派发真实鼠标事件序列，与用户手点等效。

/**
 * 在页面上下文里跑的结构化扫描。
 *
 * 遍历所有可达的 frame 与 open shadow root：登录表单经常整个塞在 iframe 里
 * （百度通行证、腾讯云登录），只看顶层文档会一无所获。
 */
function scanPanelScript() {
  const MAX_QR = 4;
  const MAX_FIELDS = 8;
  const MAX_ACTIONS = 10;

  const visible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") return false;
    // 被遮挡/移出视口的一律不当控件
    if (rect.bottom < 0 || rect.right < 0) return false;
    return true;
  };

  /** 给元素算一个稳定定位串；同一文档内可被 querySelector 复现。 */
  const selectorOf = (el) => {
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) return `#${el.id}`;
    for (const attr of ["name", "placeholder", "data-testid", "aria-label"]) {
      const value = el.getAttribute?.(attr);
      if (value && value.length <= 60) {
        return `${el.tagName.toLowerCase()}[${attr}="${CSS.escape(value)}"]`;
      }
    }
    const classes = String(el.className || "").split(/\s+/).filter((c) => c && /^[A-Za-z][\w-]*$/.test(c));
    if (classes.length) return `${el.tagName.toLowerCase()}.${classes[0]}`;
    return el.tagName.toLowerCase();
  };

  /** 收集可达文档：主文档 + 所有同源 iframe + open shadow root。 */
  const collectRoots = () => {
    const roots = [];
    const seen = new Set();
    const walk = (root, depth) => {
      if (!root || seen.has(root) || depth > 4) return;
      seen.add(root);
      roots.push(root);
      let all = [];
      try {
        all = root.querySelectorAll("*");
      } catch {
        all = [];
      }
      for (const el of all) {
        if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
        if (el.tagName === "IFRAME") {
          try {
            if (el.contentDocument) walk(el.contentDocument, depth + 1);
          } catch {
            // 跨域 iframe：读不到内容，跳过
          }
        }
      }
    };
    walk(document, 0);
    return roots;
  };

  const queryAll = (roots, selector) => {
    const out = [];
    for (const root of roots) {
      try {
        for (const el of root.querySelectorAll(selector)) out.push(el);
      } catch {
        // 选择器在该根不可用
      }
    }
    return out;
  };

  const roots = collectRoots();

  // ── 二维码：近正方形的 img / canvas，边长 80~460 ──
  const QR_HINT = /qr|qrcode|erweima|code-img|code_img|scan|ewm/i;
  const qr = [];
  for (const el of queryAll(roots, "img, canvas")) {
    if (qr.length >= MAX_QR) break;
    if (!visible(el)) continue;
    const rect = el.getBoundingClientRect();
    const side = Math.min(rect.width, rect.height);
    if (side < 80 || side > 460) continue;
    if (Math.abs(rect.width - rect.height) > Math.max(12, rect.width * 0.18)) continue;
    const src = el.getAttribute?.("src") || "";
    const hint = `${el.className} ${el.id} ${el.getAttribute?.("alt") || ""} ${src}`;
    // 有语义提示的直接收；没有提示的也收，但排到最后（页面上的装饰方图很多）
    qr.push({
      tag: el.tagName.toLowerCase(),
      selector: selectorOf(el),
      hinted: QR_HINT.test(hint),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    });
  }
  qr.sort((a, b) => Number(b.hinted) - Number(a.hinted));
  const qrOut = qr.slice(0, MAX_QR).map((item, idx) => ({ ...item, idx }));

  // ── 输入框：跳过隐藏/勾选/提交类 ──
  const SKIP_TYPES = new Set(["hidden", "checkbox", "radio", "submit", "button", "file", "image", "range", "color"]);
  const fields = [];
  for (const el of queryAll(roots, "input, textarea")) {
    if (fields.length >= MAX_FIELDS) break;
    if (SKIP_TYPES.has(String(el.type || "").toLowerCase())) continue;
    if (!visible(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 60 || rect.height < 14) continue;
    const name = String(el.getAttribute("name") || "");
    const id = String(el.id || "");
    const placeholder = String(el.getAttribute("placeholder") || "");
    const rawType = String(el.type || "text").toLowerCase();
    const hint = `${name} ${id} ${placeholder}`;
    // 判定顺序有讲究：验证码框在语义上是「输 4~6 位数字」，但上游常把它写成
    // type=tel（Accio 国内版就是 name=verifyCode + type=tel）。若先按 tel 判成
    // 手机号，前端会给它配上 autocomplete=username、不限制位数，用户能填错一整行。
    // 所以「验证码」的关键词判定必须排在 tel 之前。
    let role = "text";
    if (/code|captcha|verify|验证码/i.test(hint)) role = "code";
    else if (rawType === "tel" || /phone|mobile|账号|account/i.test(hint)) role = "phone";
    else if (rawType === "password" || /password|密码/i.test(hint)) role = "password";
    else if (rawType === "email" || /mail/i.test(hint)) role = "email";
    fields.push({
      idx: fields.length,
      role,
      type: rawType,
      label: placeholder || name || id || "输入",
      selector: selectorOf(el),
      maxlength: el.maxLength > 0 ? el.maxLength : 0,
      value: String(el.value || "").slice(0, 120),
    });
  }

  // ── 动作按钮 ──
  //
  // 收候选时只认「最内层」：登录框里常见「输入验证码 获取验证码」这种组合容器，
  // 它整段文案也命中关键词，但真正可点的是里面那个按钮。若把容器当按钮渲染，
  // 用户点到的会是一块死区域（派发的 click 落在容器上，不触发表单逻辑）。
  const ACTION_RE = /发送验证码|获取验证码|重新发送|重发|^登录$|^登 录$|立即登录|确定|提交|下一步|继续|^扫码登录$|二维码登录|切换.*登录|密码登录|验证码登录|忘记密码|^注册$|Continue|Sign in|Log in|Submit|Next/i;
  const textOf = (el) => String(el.innerText || el.value || "").trim().replace(/\s+/g, " ");

  const candidates = [];
  for (const el of queryAll(roots, "button, a, span, div, input[type=submit], [role=button]")) {
    if (!visible(el)) continue;
    const text = textOf(el);
    if (!text || text.length > 20) continue;
    if (!ACTION_RE.test(text)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 24 || rect.height < 12) continue;
    candidates.push({ el, text, area: rect.width * rect.height });
  }

  const actions = [];
  for (const item of candidates) {
    if (actions.length >= MAX_ACTIONS) break;
    // 容器过滤：若内部还有更小的候选，说明它只是外层包裹，跳过
    const hasInner = candidates.some(
      (other) => other !== item && other.area < item.area && item.el.contains(other.el)
    );
    if (hasInner) continue;
    if (actions.some((existing) => existing.text === item.text)) continue;
    // 分类顺序有意义：「登录/注册」这类合并按钮同时含「注册」，若先判 link
    // 就会被降级成次级按钮，视觉上把主操作藏起来。所以主操作先判。
    const kind = /发送验证码|获取验证码|重新发送|重发/.test(item.text)
      ? "send-code"
      : /切换.*登录|密码登录|验证码登录|扫码登录|二维码登录/.test(item.text)
        ? "switch"
        : /^登录$|^登 录$|立即登录|登录\/注册|确定|提交|下一步|继续|Continue|Sign in|Log in|Submit|Next/i.test(item.text)
          ? "submit"
          : /忘记密码|注册/.test(item.text)
            ? "link"
            : "submit";
    actions.push({
      idx: actions.length,
      kind,
      text: item.text,
      selector: selectorOf(item.el),
      disabled: Boolean(item.el.disabled) || item.el.getAttribute("aria-disabled") === "true",
    });
  }

  // ── 页面提示（错误/倒计时/成功）：让面板能显示「请填写手机号」这类反馈 ──
  const notices = [];
  for (const el of queryAll(roots, "[class*=error], [class*=Error], [class*=tip], [class*=Tip], [class*=msg], [class*=Msg], [class*=notice], [class*=Notice], [class*=timer], [class*=Timer]")) {
    if (notices.length >= 6) break;
    if (!visible(el)) continue;
    const text = String(el.innerText || "").trim().replace(/\s+/g, " ");
    if (!text || text.length > 60) continue;
    if (notices.includes(text)) continue;
    notices.push(text);
  }

  // ── 风控挑战检测：滑块 / 图形验证码 / 阿里 punish 页 ──
  //
  // 这类验证「就是让人来证明自己是人」，算法层面绕不过去（阿里 punish、腾讯
  // __tst_status、华为 authui 都是这个性质）。正确的做法不是破解，而是**把它
  // 原样交给用户**：面板检测到挑战就自动切到完整浏览器画面，让用户在真页面里
  // 拖滑块 / 填图形码 —— 浏览器本来就在服务器上跑着，他拖的就是真滑块。
  const challenge = detectChallenge(roots, notices);

  function detectChallenge(allRoots, texts) {
    // punish / x5sec 一并放进文字规则：阿里这套风控不一定渲染成「可见文字」，
    // 但 URL 或容器属性里带着这两个标记时同样说明页面已被拦下，必须交给用户。
    const CHALLENGE_TEXT =
      /安全验证|请填写图中的验证码|请完成下方验证|拖动滑块|滑动验证|拖动下方滑块|完成拼图|请按住滑块|人机验证|验证码错误|安全验证失败|punish|x5sec/i;
    const CHALLENGE_ATTR = /captcha|slider|slide-?verify|geetest|nc_|tcaptcha|punish|x5sec|verify-?box/i;

    // 文字命中直接算
    for (const text of texts) {
      if (CHALLENGE_TEXT.test(text)) {
        return { kind: classifyChallenge(text), hint: text.slice(0, 60) };
      }
    }
    // URL 命中：punish 页常常整体跳转，页面上没有可读文字
    const here = String(location.href || "");
    if (/punish|x5sec/i.test(here)) {
      return { kind: "punish", hint: "页面已被风控拦截，请在窗口里完成校验" };
    }
    // 结构命中：找可见的验证码容器（有尺寸且 class/id 带验证码语义）
    for (const el of queryAll(allRoots, "[class*=captcha], [id*=captcha], [class*=slider], [class*=verify], [id*=verify], [class*=geetest], [class*=tcaptcha]")) {
      if (!visible(el)) continue;
      const rect = el.getBoundingClientRect();
      // 验证码控件通常有实尺寸；排除掉 1px 的追踪像素类元素
      if (rect.width < 60 || rect.height < 20) continue;
      const text = String(el.innerText || "").trim().replace(/\s+/g, " ").slice(0, 60);
      const hint = text || (CHALLENGE_ATTR.test(`${el.className} ${el.id}`) ? "检测到人机验证" : "");
      if (!hint) continue;
      return { kind: classifyChallenge(`${hint} ${el.className} ${el.id}`), hint };
    }
    return null;
  }

  function classifyChallenge(text) {
    if (/滑块|拖动|滑动|拼图/i.test(text)) return "slider";
    if (/punish|x5sec/i.test(text)) return "punish";
    if (/图中的验证码|图形验证码|验证码错误/i.test(text)) return "image";
    return "unknown";
  }

  return { url: location.href, title: document.title, qr: qrOut, fields, actions, notices, challenge, frames: roots.length };
}

/** 扫描一次；返回结构化控件描述（不改页面）。 */
/**
 * 扫描一次；返回结构化控件描述（不改页面）。
 *
 * 遍历**所有 frame**（`page.frames()`），而不是只在主文档里找 iframe：
 * 跨域 iframe 的 `contentDocument` 从父页面取不到，腾讯云 accsys 登录框、
 * 百度通行证都整个塞在跨域 iframe 里。只有 Playwright 的 frame 句柄能进去。
 *
 * 每个控件带上 `frameIndex`：操作时要落到同一个 frame，否则会在主文档里
 * 找不到那个 selector。
 */
async function scanPanel(session) {
  if (!session?.page) return null;
  const frames = session.page.frames();
  const merged = { url: "", title: "", qr: [], fields: [], actions: [], notices: [], challenge: null, frames: frames.length, frameUrls: [] };

  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index];
    let partial = null;
    try {
      partial = await frame.evaluate(scanPanelScript);
    } catch {
      // 已分离的 frame（导航中）或跨进程读不到：跳过
      continue;
    }
    if (!partial) continue;
    merged.frameUrls.push(String(frame.url() || "").slice(0, 120));
    if (index === 0) {
      merged.url = partial.url || "";
      merged.title = partial.title || "";
    }
    for (const item of partial.qr || []) merged.qr.push({ ...item, frameIndex: index });
    for (const item of partial.fields || []) merged.fields.push({ ...item, frameIndex: index });
    for (const item of partial.actions || []) merged.actions.push({ ...item, frameIndex: index });
    for (const item of partial.notices || []) {
      if (!merged.notices.includes(item)) merged.notices.push(item);
    }
    // 任何一个 frame 里出现风控挑战，整页就算「需要人工验证」
    if (!merged.challenge && partial.challenge) merged.challenge = partial.challenge;
    // 主文档的 url/title 优先；其它 frame 只在主文档为空时补
    if (!merged.url) merged.url = partial.url || "";
  }

  // 重新编号：前端按 idx 索引，合并后必须唯一且连续
  merged.qr.forEach((item, i) => { item.idx = i; });
  merged.fields.forEach((item, i) => { item.idx = i; });
  merged.actions.forEach((item, i) => { item.idx = i; });
  merged.qr = merged.qr.slice(0, 4);
  merged.fields = merged.fields.slice(0, 8);
  merged.actions = merged.actions.slice(0, 10);
  merged.notices = merged.notices.slice(0, 6);

  if (!merged.url) merged.url = String(session.currentUrl || "");
  session.panelError = null;
  return merged;
}

export async function remoteLoginPanel(flowId) {
  const session = sessions.get(flowId);
  if (!session) throw Object.assign(new Error("登录会话不存在或已过期"), { code: "not_found" });
  const panel = await scanPanel(session);
  if (panel) session.panel = panel;
  return panel;
}

/** 取二维码图形：元素截图（跨域 img 直接 fetch 会被 CORS 挡掉，截图不受限）。 */
export async function remoteLoginQrImage(flowId, index = 0) {
  const session = sessions.get(flowId);
  if (!session?.page) throw Object.assign(new Error("登录会话不存在或已过期"), { code: "not_found" });
  const panel = session.panel || (await scanPanel(session));
  const target = panel?.qr?.[Number(index)];
  if (!target) throw Object.assign(new Error("当前页面没有二维码"), { code: "not_found" });
  // 二维码常整个在跨域 iframe 里（腾讯云 accsys），必须在它所在的 frame 里取
  const frames = session.page.frames();
  const frame = frames[target.frameIndex] || frames[0];
  const handle = await frame?.$(target.selector);
  if (!handle) throw Object.assign(new Error("二维码已消失，请刷新面板"), { code: "not_found" });
  return handle.screenshot({ type: "png" });
}

/**
 * 写入输入框。
 *
 * 直接 `el.value = x` 对 React/Vue 的受控组件无效（框架下一次渲染会把值抹回去），
 * 所以绕到原型上的原生 setter，再派发 input/change，让框架自己同步状态。
 */
function setValueScript(payload) {
  const { selector, value, index } = payload;
  const roots = [document];
  const seen = new Set();
  const walk = (root, depth) => {
    if (!root || seen.has(root) || depth > 4) return;
    seen.add(root);
    roots.push(root);
    let all = [];
    try {
      all = root.querySelectorAll("*");
    } catch {
      all = [];
    }
    for (const el of all) {
      if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
      if (el.tagName === "IFRAME") {
        try {
          if (el.contentDocument) walk(el.contentDocument, depth + 1);
        } catch {
          // 跨域
        }
      }
    }
  };
  walk(document, 0);

  let matches = [];
  for (const root of roots) {
    try {
      matches = matches.concat([...root.querySelectorAll(selector)]);
    } catch {
      // 选择器在该根不可用
    }
  }
  // 顶层文档优先：iframe 里的同名元素通常是模板残留
  const el = matches[Number(index) || 0] || matches[0];
  if (!el) return { ok: false, reason: "控件已消失，请刷新面板" };

  const tag = el.tagName.toLowerCase();
  const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  el.focus();
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true, value: String(el.value || "").slice(0, 120) };
}

/** 在元素上派发一次真实鼠标事件序列（比 el.click() 更接近手点）。 */
function clickScript(payload) {
  const { selector, index } = payload;
  const roots = [document];
  const seen = new Set();
  const walk = (root, depth) => {
    if (!root || seen.has(root) || depth > 4) return;
    seen.add(root);
    roots.push(root);
    let all = [];
    try {
      all = root.querySelectorAll("*");
    } catch {
      all = [];
    }
    for (const el of all) {
      if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
      if (el.tagName === "IFRAME") {
        try {
          if (el.contentDocument) walk(el.contentDocument, depth + 1);
        } catch {
          // 跨域
        }
      }
    }
  };
  walk(document, 0);

  let matches = [];
  for (const root of roots) {
    try {
      matches = matches.concat([...root.querySelectorAll(selector)]);
    } catch {
      // 选择器在该根不可用
    }
  }
  const el = matches[Number(index) || 0] || matches[0];
  if (!el) return { ok: false, reason: "控件已消失，请刷新面板" };
  el.scrollIntoView({ block: "center", behavior: "instant" });
  const rect = el.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const base = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, view: window };
  el.dispatchEvent(new MouseEvent("mouseover", base));
  el.dispatchEvent(new MouseEvent("mousedown", base));
  el.dispatchEvent(new MouseEvent("mouseup", base));
  el.dispatchEvent(new MouseEvent("click", base));
  if (typeof el.click === "function") {
    try {
      el.click();
    } catch {
      // 某些元素重写了 click 并抛错，前面派发的事件已足够
    }
  }
  return { ok: true, text: String(el.innerText || el.value || "").trim().slice(0, 24) };
}

/**
 * 原生控件的操作入口。
 * @param {object} action
 *   { type: "fill", selector, value, frameIndex } | { type: "click", selector, frameIndex }
 *   | { type: "select" } 走 click 同路径
 *
 * frameIndex 来自面板扫描结果：控件在哪个 frame 里就必须在哪个 frame 里操作
 * （跨域 iframe 的 selector 在主文档里根本不存在）。
 */
export async function remoteLoginAct(flowId, action = {}) {
  const session = sessions.get(flowId);
  if (!session?.page) throw Object.assign(new Error("登录会话不存在或已过期"), { code: "not_found" });
  if (session.status !== "pending") throw new Error(session.message || "登录会话已结束");

  const frameIndex = Number.isFinite(Number(action.frameIndex)) ? Number(action.frameIndex) : 0;
  const frames = session.page.frames();
  const frame = frames[frameIndex] || frames[0];
  if (!frame) throw new Error("登录页面已关闭，请重新发起");
  const selector = String(action.selector || "");
  if (!selector) throw new Error("缺少控件定位串");

  const type = String(action.type || "");
  if (type === "fill") {
    const value = String(action.value ?? "").slice(0, 200);
    const result = await frame.evaluate(setValueScript, { selector, value, index: 0 });
    if (!result.ok) throw new Error(result.reason || "写入失败");
    // 填完顺手重扫一次：验证码输入框常常是「填了手机号才出现」
    await scanPanel(session).then((panel) => {
      if (panel) session.panel = panel;
    });
    return result;
  }
  if (type === "click" || type === "select") {
    const result = await frame.evaluate(clickScript, { selector, index: 0 });
    if (!result.ok) throw new Error(result.reason || "点击失败");
    // 点击常触发跳转/弹层：等一拍再重扫，返回新鲜的面板
    await session.page.waitForTimeout(1200).catch(() => {});
    const panel = await scanPanel(session);
    if (panel) session.panel = panel;
    return { ...result, panel };
  }
  throw new Error(`未知操作类型：${type}`);
}

// ── OAuth 回调（浏览器 302 回 127.0.0.1，由网关自己收 code） ───────────────

/**
 * 处理上游 302 回来的授权码。
 * 按路径分派：/api/accounts/remote/callback/accio（Accio）、
 * /oauth/callback（CodeArts）、/oauth2callback（Antigravity）。
 * 成功返回 HTML（浏览器里看到「授权完成」），失败抛错由调用方写响应。
 */
export async function handleOAuthCallback({ pathName, query }) {
  const code = String(query.get("code") || query.get("authorization_code") || "").trim();
  const state = String(query.get("state") || "").trim();
  const ticketId = String(query.get("ticket_id") || "").trim();

  const target = [...sessions.values()].find((session) => {
    if (session.profile.kind !== "oauth" || session.status !== "pending" || !session.oauth) return false;
    if (pathName === "/auth/callback-accio") return Boolean(session.oauth.state) && session.oauth.state === state;
    if (pathName === "/oauth/callback") return session.oauth.ticketId === ticketId || (!ticketId && Boolean(session.oauth.ticketId));
    if (pathName === "/oauth2callback") return session.oauth.state === state;
    return false;
  });
  if (!target) {
    const err = new Error("没有匹配的登录轮次（可能已过期，请回面板重新发起）");
    err.code = "no_pending";
    throw err;
  }
  if (!code) {
    const err = new Error("回调里没有授权码");
    err.code = "no_code";
    err.session = target;
    throw err;
  }

  const provider = target.provider;
  let credential;
  if (provider === "accio" || provider === "accio-cn") {
    const { exchangeAccioCode } = await import("./accio.js");
    const result = await exchangeAccioCode(state, code);
    // 换码响应里的 userId / utdid / sgcookie 一并落 meta（推理请求头依赖 utdid）；
    // 上游没给设备号时由 importAccount 生成新账号的 desktop-<uuid>。
    credential = {
      provider: result.provider,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken || null,
      expiresIn: result.expiresIn,
      meta: {
        loginVia: "remote-browser",
        ...(result.userId ? { userId: result.userId } : {}),
        ...(result.utdid ? { utdid: result.utdid } : {}),
        ...(result.sgcookie ? { sgcookie: result.sgcookie } : {}),
      },
    };
  } else if (provider === "codearts") {
    const { exchangeCodeartsLogin } = await import("./codearts.js");
    const result = await exchangeCodeartsLogin(target.oauth.ticketId, code, target.oauth.redirectUri);
    // CodeArts 的凭据是一整块（AK/SK/STS + PKCE + DPoP），存进 meta，
    // accessToken 用它的镜像以便 UI 显示尾号。
    credential = {
      provider: "codearts",
      accessToken: JSON.stringify(result.credential),
      refreshToken: result.credential.refreshToken || null,
      expiresIn: Math.max(60, Math.floor((new Date(result.credential.expiresAt).getTime() - Date.now()) / 1000)),
      label: result.credential.userName || "CodeArts",
      meta: { loginVia: "remote-browser", codeartsCredential: result.credential },
    };
  } else if (provider === "antigravity") {
    const { exchangeAntigravityCode } = await import("./antigravity.js");
    const tokens = await exchangeAntigravityCode(code, target.oauth.redirectUri);
    credential = {
      provider: "antigravity",
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken || null,
      expiresIn: tokens.expiresIn,
      label: "Antigravity",
      meta: { loginVia: "remote-browser" },
    };
  } else {
    throw new Error(`渠道 ${provider} 没有换码实现`);
  }

  await finishWithAccount(target, credential);
  return publicState(target);
}
