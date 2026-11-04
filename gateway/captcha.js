import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { logWarn } from "../gateway/logbuf.js";

/**
 * 阿里云无痕验证（Z.AI Coding Plan JWT 通道必需）。
 *
 * 请求头需要 `X-Aliyun-Captcha-Verify-Param`，值是阿里云签发的
 * base64(JSON{certifyId, sceneId, isSign, securityToken})。
 *
 * 为什么必须用真实浏览器：无痕验证校验真渲染 / 真 JS 引擎 / 真设备信号，
 * 模拟 DOM（jsdom / happy-dom）产出的 token 会被判 bot —— 本机实测 SDK 能加载
 * 但求解直接 fail，上游实测客户端 也记录了同样结论。
 * 因此这里用 execFile 调起子进程运行 puppeteer + 系统 Chromium。
 *
 * 子进程安全：execFile（非 shell），参数以数组逐个传递、数量固定、
 * 经白名单校验，并以 `--` 作为选项终止符，不存在 shell 解析或选项注入的可能。
 *
 * 性能设计（照上游实测）：
 *   - verifyParam 实际 TTL 约 2 分钟，单次求解 10~40 秒，绝不能放在请求热路径上等待。
 *   - 「预解池 + 后台补充」：请求到来直接取现成的；池空才同步解一枚（首次慢，之后命中）。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SOLVER = join(HERE, "..", "captcha_node", "solver-browser.cjs");

/**
 * 场景参数白名单：只允许字母数字开头，后续允许字母数字、下划线、连字符。
 *
 * 这些值会作为子进程参数传入。execFile 本身不经 shell，参数以数组逐个传递，
 * 已无 shell 注入面；此处的字符集约束是第二道闸 —— 保证任何值都不可能以
 * `-` 或 `/` 开头，从而不可能被目标解释成命令行选项或路径。
 * 阿里云这几个 id 本身只含字母数字，白名单不会误伤正常配置。
 */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
function safeId(value, fallback) {
  const v = String(value || "").trim();
  return SAFE_ID.test(v) ? v : fallback;
}

const SCENE_ID = safeId(process.env.CAPTCHA_SCENE_ID, "11xygtvd");
const REGION = safeId(process.env.CAPTCHA_REGION, "sgp");
const PREFIX = safeId(process.env.CAPTCHA_PREFIX, "no8xfe");

/** verifyParam 保守 TTL：阿里云实际约 120s，留余量到 90s。 */
const TOKEN_TTL_MS = Number(process.env.CAPTCHA_TOKEN_TTL_MS) || 90_000;
/** 单次求解超时；内存紧张时 Chromium 启动可到 30s+。 */
const SOLVE_TIMEOUT_MS = Number(process.env.CAPTCHA_SOLVE_TIMEOUT_MS) || 120_000;
const POOL_MAX = 2;

/**
 * 池按**出口**分桶（2026-11-04 借鉴 zcode2api 的 per-tag 池）。
 *
 * 为什么必须分开：验证码 token 与求解时的出口 IP 绑定。若直连解的 token
 * 被拿去走中继发请求（或反之），上游看到「token 是 A IP 解的、请求从 B IP 来」
 * 就会判 unusual activity（3012）。分桶后每次取 token 都能拿到与本次请求
 * 同出口的那一枚。
 *
 * key 是代理地址字符串，直连用 ""。桶里存 { value, bornAt }。
 */
const pools = new Map(); // egressProxy -> Array<{ value, bornAt }>
const solving = new Map(); // egressProxy -> Promise

function poolOf(egressProxy) {
  const key = String(egressProxy || "");
  if (!pools.has(key)) pools.set(key, []);
  return pools.get(key);
}

function nowMs() {
  return Date.now();
}

/** 从指定出口的池里取一枚未过期的 token（FIFO）。 */
function takeFresh(egressProxy) {
  const pool = poolOf(egressProxy);
  while (pool.length > 0) {
    const t = pool.shift();
    if (nowMs() - t.bornAt < TOKEN_TTL_MS) return t.value;
  }
  return null;
}

/** 跑一次子进程求解，成功返回 verifyParam。
 *
 * @param {string} [egressProxy] 本次请求实际走的代理地址（http://host:port）。
 *   Chromium 必须从**同一个出口**去解验证码，否则 token 绑定的 IP 与随后
 *   发请求的 IP 不一致，上游会判 unusual activity（3012）。
 *   为空表示该请求直连，求解也用直连。
 */
function solveOnce(egressProxy = "") {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    // 参数经 safeId 白名单（首字符必须是字母数字，不含 '-' 前缀），
    // 且 execFile 不经 shell、参数以数组逐个传递，无选项注入或命令拼接可能。
    const args = [SOLVER, SCENE_ID, REGION, PREFIX];

    // ── 出口对齐（2026-11-04 借鉴 zcode2api）──────────────────────
    // solver 读 process.env.HTTP_PROXY / HTTPS_PROXY 决定 --proxy-server。
    // 我们此前从不设置它，于是：请求走中继、求解走本机默认网络 →
    // 两者出口 IP 不同 → 上游判 unusual activity。
    // 这里按本次请求的出网通道显式注入，并**先清掉**继承来的环境变量，
    // 避免宿主机 shell 里残留的代理污染直连场景。
    const env = { ...process.env };
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
      delete env[key];
    }
    if (egressProxy) {
      env.HTTP_PROXY = egressProxy;
      env.HTTPS_PROXY = egressProxy;
    }

    execFile(
      process.execPath,
      args,
      { cwd: HERE, timeout: SOLVE_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true, env },
      (error, stdout, stderr) => {
        const out = String(stdout || "");
        const err = String(stderr || "");
        const m = out.match(/VERIFY_PARAM=(.+)/);
        if (!error && m && m[1].trim()) return done(m[1].trim());
        // 退出码 3 = 环境缺失（没装 Chromium / puppeteer-core），值得显式提示
        const code = error?.code;
        const hint = code === 3 ? "（缺少 Chromium 或 puppeteer-core）" : "";
        logWarn("captcha", `求解失败 code=${code ?? "-"}${hint}${err ? `：${err.trim().slice(0, 200)}` : ""}`);
        done(null);
      }
    );
  });
}

/**
 * 取一枚 verifyParam。
 *
 * @param {string} [egressProxy] 本次上游请求实际使用的代理（http://host:port）；
 *   直连传空。**必须与请求出网一致**，否则 token 与请求 IP 不匹配 → 3012。
 * @returns {Promise<string|null>} 失败返回 null，调用方按无验证码继续
 */
export async function getVerifyParam(egressProxy = "") {
  const key = String(egressProxy || "");
  const myPool = poolOf(key);

  // 池未满且该出口没有在解的：发起一次求解（同出口并发共享）
  if (myPool.length < POOL_MAX && !solving.has(key)) {
    const task = solveOnce(key)
      .then((value) => {
        if (value) poolOf(key).push({ value, bornAt: nowMs() });
        return value;
      })
      .finally(() => { solving.delete(key); });
    solving.set(key, task);
  }

  const fresh = takeFresh(key);
  if (fresh) return fresh;
  const value = await (solving.get(key) || Promise.resolve(null));
  if (value) return takeFresh(key) || value;
  return null;
}

/** 预热：启动后后台先解一枚，让首个真实请求不必等。
 *
 * ── 为什么要预热 SOCKS 中继桶（2026-11-04 审计 P2）────────────────
 * 原来只预热直连桶。但多数部署都用中继，那预热就白做了，而且首个走中继的
 * 请求会在 getVerifyParam 里同步等一次完整求解（最长 120s）—— 热路径阻塞。
 *
 * SOCKS 中继是**已知配置**（不是「等真实请求才知道是哪个」），从 relay store
 * 读出来一起预热即可。HTTP 中继（x-relay 协议）Chromium 用不了，跳过。
 */
export function warmCaptchaPool() {
  if (process.env.CAPTCHA_WARMUP === "0") return;
  setTimeout(async () => {
    const targets = [""]; // 直连桶
    try {
      const { readRelays } = await import("../store/relays-store.js");
      const relays = await readRelays();
      for (const relay of relays) {
        if (relay.enabled === false || relay.mock === true) continue;
        const proxy = captchaEgressProxy(relay);
        if (proxy) targets.push(proxy);
      }
    } catch {
      // 读不到中继配置就只预热直连
    }
    for (const target of targets) {
      getVerifyParam(target).catch(() => {});
    }
  }, 5_000).unref?.();
}

/** 供测试与排障：清空池（不传出口则清全部）。 */
export function clearCaptchaPool(egressProxy) {
  if (egressProxy === undefined) {
    pools.clear();
    return;
  }
  pools.delete(String(egressProxy || ""));
}

/**
 * 仅供测试：导出池的快照，用于验证「按出口隔离」真的生效。
 * 生产代码不应调用。
 */
export function __poolSnapshot() {
  const out = {};
  for (const [key, list] of pools) out[key] = list.map((t) => t.value);
  return out;
}

/**
 * 仅供测试：直接往指定出口的池里塞一枚 token，跳过 Chromium 求解。
 * 让池的行为测试不必依赖浏览器环境。
 */
export function __seedPool(egressProxy, values) {
  const key = String(egressProxy || "");
  pools.set(key, values.map((value) => ({ value, bornAt: Date.now() })));
}

/**
 * 上游返回验证码挑战时调用：清空该出口的池。
 *
 * 说明「这批 token 已不可信」。参考项目还有 `invalidate_all`，
 * 但我们只有中继/直连两条通道，按出口清理足够。
 */
export function invalidateCaptchaPool(egressProxy = "") {
  const key = String(egressProxy || "");
  const pool = pools.get(key);
  if (pool && pool.length) {
    logWarn("captcha", `验证码失效（${key || "直连"} 出口），清空池 ${pool.length} 枚`);
  }
  pools.set(key, []);
}

export const CAPTCHA_HEADER = "X-Aliyun-Captcha-Verify-Param";
export const CAPTCHA_REGION_HEADER = "X-Aliyun-Captcha-Verify-Region";
export { SCENE_ID, REGION, PREFIX };

/**
 * 把账号本次使用的出网通道翻译成 Chromium 能用的代理地址（2026-11-04）。
 *
 * 三种情况：
 *   · 直连                     → 返回 ""（求解器不带 --proxy-server）
 *   · SOCKS5 中继              → 返回 socks5://host:port（Chromium 原生支持）
 *   · HTTP 中继（x-relay 协议） → 返回 null（**无法对齐**）
 *
 * 为什么 HTTP 中继返回 null：我们的 HTTP 中继靠 `x-relay-target` /
 * `x-relay-path` 头转发，不是标准 HTTP 代理，Chromium 的 --proxy-server
 * 用不了它。这种情况下只能让求解器直连，并接受「出口可能不一致」的风险
 * —— 调用方据此决定是否干脆不带验证码头（见 upstream.js 的处理）。
 */
export function captchaEgressProxy(relay) {
  if (!relay) return "";
  const url = String(relay.url || "");
  if (!url) return "";
  // socks5h:// 的 h 表示「域名交给代理解析」，Chromium 只认 socks5://
  const isSocks = relay.type === "socks" || /^socks5h?:\/\//i.test(url);
  if (isSocks) {
    const normalized = url.replace(/^socks5h:\/\//i, "socks5://");
    // ── 带鉴权的 SOCKS 不能给 Chromium（2026-11-04 审计 P1）──────────
    // Chromium 的 --proxy-server **不支持 SOCKS 用户名/密码认证**
    // （至今如此）。传带 user:pass@ 的地址过去，代理会拒绝无鉴权连接，
    // 求解必然失败——而且只在日志里留一行 warn，表现为「静默不带验证码」。
    // 我们自己的 net/socks.js 实现了 RFC1929，请求侧能用；但求解器用不了。
    // 与其静默失败，不如显式返回 null 让调用方决定跳过。
    try {
      const parsed = new URL(normalized);
      if (parsed.username || parsed.password) {
        logWarn("captcha", "带鉴权的 SOCKS 中继无法用于 Chromium 求解，跳过验证码");
        return null;
      }
    } catch {
      return null;
    }
    return normalized;
  }
  // HTTP 中继：Chromium 无法使用 x-relay 协议
  return null;
}
