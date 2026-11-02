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

const pool = []; // { value, bornAt }
let solving = null; // 进行中的求解 Promise（并发去重）

function nowMs() {
  return Date.now();
}

/** 取出一枚未过期的 token（FIFO）。 */
function takeFresh() {
  while (pool.length > 0) {
    const t = pool.shift();
    if (nowMs() - t.bornAt < TOKEN_TTL_MS) return t.value;
  }
  return null;
}

/** 跑一次子进程求解，成功返回 verifyParam。 */
function solveOnce() {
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

    execFile(
      process.execPath,
      args,
      { cwd: HERE, timeout: SOLVE_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true },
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
 * 取一枚 verifyParam。有缓存直接返回；没有则求解（并发共享同一次）。
 * @returns {Promise<string|null>} 失败返回 null，调用方按无验证码继续
 */
export async function getVerifyParam() {
  if (pool.length < POOL_MAX && !solving) {
    solving = solveOnce()
      .then((value) => {
        if (value) pool.push({ value, bornAt: nowMs() });
        return value;
      })
      .finally(() => { solving = null; });
  }
  const fresh = takeFresh();
  if (fresh) return fresh;
  const value = await (solving || Promise.resolve(null));
  if (value) return takeFresh() || value;
  return null;
}

/** 预热：启动后后台先解一枚，让首个真实请求不必等。 */
export function warmCaptchaPool() {
  if (process.env.CAPTCHA_WARMUP === "0") return;
  setTimeout(() => { getVerifyParam().catch(() => {}); }, 5_000).unref?.();
}

/** 供测试与排障：清空池。 */
export function clearCaptchaPool() {
  pool.length = 0;
}

export const CAPTCHA_HEADER = "X-Aliyun-Captcha-Verify-Param";
export const CAPTCHA_REGION_HEADER = "X-Aliyun-Captcha-Verify-Region";
export { SCENE_ID, REGION, PREFIX };
