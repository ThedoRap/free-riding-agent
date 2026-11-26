import { probeRelay } from "./probe.js";

/**
 * 中继健康周期性复检（登录修复批 L3）。
 *
 * ── 为什么需要它
 *   线上实测：中继页显示「健康 · HTTP 200」的 6 条里只有 1 条真通，显示
 *   「不可达」的两条反而全通。原因是 `relays/probe.js` 只在用户点「测试」
 *   时探测一次并落盘，之后再也不更新 —— 状态可以陈旧到几小时甚至几天。
 *   登录卡要「自动选一条能用的中继」（L1）就必须有一份**可信的近期结果**。
 *
 * ── 做法
 *   服务运行期间每 10 分钟对所有启用中继跑一轮 probeRelay：
 *     · 启动后延迟 1 分钟先跑一轮（不在启动瞬间和部署风暴抢带宽）；
 *     · 错峰启动（每条间隔 staggerMs），并发上限 concurrency；
 *     · 单条 probe 有 timeoutMs 上限；单条失败 / 超时只记该条失败，
 *       绝不阻断同一轮里的其它中继；
 *     · 探测结果仍由 probeRelay 自己落盘（写入点唯一，结构不变）。
 *
 * 本模块的调度与批次执行都接受注入（readRelays / probe / timers / sleep），
 * 因此不触网也能测试「按间隔调用、单个失败不影响其它、并发受控」。
 */

/**
 * 复检间隔（审查 P2-1：从 10 分钟降到 5 分钟）。
 *
 * ── 为什么必须比「新鲜阈值」小得多
 *   阈值与间隔相等时，两轮之间的偏移漂移（前序中继吃了满超时）会让某条中继
 *   先变「不新鲜」最长约一个单条超时（20s）才被下一轮刷新 —— 这段窗口里打开
 *   出海渠道卡会显示误导性的「没有检测到可用的出网通道」。
 *   间隔 5 分钟 + 新鲜 15 分钟 = 3 倍余量，窗口彻底消失；探测成本可忽略
 *   （每条一次 HTTP HEAD 级别的请求，并发 3、错峰 250ms）。
 */
export const RELAY_PROBE_INTERVAL_MS = 5 * 60_000;
export const RELAY_PROBE_INITIAL_DELAY_MS = 60_000;
export const RELAY_PROBE_CONCURRENCY = 3;
export const RELAY_PROBE_STAGGER_MS = 250;
export const RELAY_PROBE_TIMEOUT_MS = 20_000;

/**
 * 探测结果新鲜度上限：登录卡自动选中的判据。
 * = 3 × 复检间隔（15 分钟），保证「上一轮写得稍晚一点」也仍在窗口内。
 * 与 web/js/components/relay-health.js 的 FRESH_MS 同值（改一处必须改另一处）。
 */
export const RELAY_FRESH_MS = 15 * 60_000;
/** 超过这个年龄，面板把结果标成「可能已过期」（与 web/js/components/relay-health.js 同值）。 */
export const RELAY_STALE_MS = 30 * 60_000;

/**
 * lastTest 是否「新鲜且健康」。
 *
 * 判据三件齐：status==="healthy"、testedAt 可解析、age <= freshMs。
 * 缺 testedAt 的旧记录一律视为不新鲜 —— 宁可让用户手动选，也不拿一条
 * 不知道多久以前的结果替用户做主。
 *
 * @param {{status?:string, testedAt?:string|null}|null} lastTest
 * @param {number} [now]
 * @param {{freshMs?:number}} [opts]
 */
export function isRelayTestFresh(lastTest, now = Date.now(), { freshMs = RELAY_FRESH_MS } = {}) {
  if (!lastTest || lastTest.status !== "healthy") return false;
  const at = Date.parse(String(lastTest.testedAt || ""));
  if (!Number.isFinite(at)) return false;
  const age = now - at;
  return age >= 0 && age <= freshMs;
}

/** 在 ms 内完成 promise；超时抛出可识别错误（不残留计时器）。 */
export function withProbeTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`探测超时（>${ms}ms）`);
      err.code = "probe_timeout";
      reject(err);
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * 跑一轮探测。
 *
 * @param {Array<object>} relays 中继记录（enabled:false 的跳过）
 * @param {object} [opts]
 * @param {(relay:object)=>Promise<object>} [opts.probe]
 * @param {number} [opts.concurrency] 同时在飞的探测数上限
 * @param {number} [opts.staggerMs]   每两条之间的最小启动间隔
 * @param {number} [opts.timeoutMs]   单条上限
 * @param {(ms:number)=>Promise<void>} [opts.sleep] 测试可注入
 * @returns {Promise<Array<{id:string, name:string, ok:boolean, result?:object, error?:string}>>}
 */
export async function runProbeRound(relays, {
  probe = (relay) => probeRelay(relay),
  concurrency = RELAY_PROBE_CONCURRENCY,
  staggerMs = RELAY_PROBE_STAGGER_MS,
  timeoutMs = RELAY_PROBE_TIMEOUT_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const enabled = (Array.isArray(relays) ? relays : []).filter((r) => r && r.id && r.enabled !== false);
  const results = new Array(enabled.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), enabled.length);

  const worker = async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= enabled.length) return;
      if (staggerMs > 0) await sleep(staggerMs);
      try {
        const result = await withProbeTimeout(Promise.resolve().then(() => probe(enabled[index])), timeoutMs);
        results[index] = { id: enabled[index].id, name: enabled[index].name || enabled[index].id, ok: true, result };
      } catch (err) {
        // 单条失败只记录，不向上抛：同一轮里的其它中继必须照常完成。
        results[index] = {
          id: enabled[index].id,
          name: enabled[index].name || enabled[index].id,
          ok: false,
          error: err?.message || String(err),
        };
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

/**
 * 启动周期复检。
 *
 * @param {object} opts
 * @param {()=>Promise<Array<object>>} opts.readRelays 每次复检时重读（中继可能刚增删）
 * @param {(relay:object)=>Promise<object>} [opts.probe]
 * @param {object} [opts.timers] setTimeout/setInterval/clearInterval 注入（测试用）
 * @param {(msg:string, err?:unknown)=>void} [opts.onError] 运行失败的上报钩子
 */
export function startRelayProbeScheduler({
  readRelays,
  probe = (relay) => probeRelay(relay),
  intervalMs = RELAY_PROBE_INTERVAL_MS,
  initialDelayMs = RELAY_PROBE_INITIAL_DELAY_MS,
  concurrency = RELAY_PROBE_CONCURRENCY,
  staggerMs = RELAY_PROBE_STAGGER_MS,
  timeoutMs = RELAY_PROBE_TIMEOUT_MS,
  timers = { setTimeout, setInterval, clearTimeout, clearInterval },
  onError = () => {},
} = {}) {
  if (typeof readRelays !== "function") throw new TypeError("readRelays 必须是函数");

  let intervalTimer = null;
  let kickTimer = null;
  let stopped = false;
  let running = false;
  let lastRunAt = null;
  let lastResults = [];

  const run = async () => {
    if (stopped || running) return lastResults;
    running = true;
    try {
      const relays = await readRelays();
      lastResults = await runProbeRound(relays, { probe, concurrency, staggerMs, timeoutMs });
      lastRunAt = Date.now();
      return lastResults;
    } catch (err) {
      // 读存储失败 / 调度异常都只影响这一轮，下一轮继续。
      onError("中继复检失败", err);
      return lastResults;
    } finally {
      running = false;
    }
  };

  return {
    start() {
      if (intervalTimer || kickTimer || stopped) return this;
      kickTimer = timers.setTimeout(run, initialDelayMs);
      kickTimer?.unref?.();
      intervalTimer = timers.setInterval(run, intervalMs);
      intervalTimer?.unref?.();
      return this;
    },
    stop() {
      stopped = true;
      if (kickTimer) timers.clearTimeout(kickTimer);
      if (intervalTimer) timers.clearInterval(intervalTimer);
      kickTimer = null;
      intervalTimer = null;
    },
    runNow: run,
    status() {
      return {
        stopped,
        running,
        lastRunAt: lastRunAt ? new Date(lastRunAt).toISOString() : null,
        lastResults: lastResults.map((r) => ({ id: r.id, ok: r.ok, error: r.error || null })),
        intervalMs,
        initialDelayMs,
      };
    },
  };
}
