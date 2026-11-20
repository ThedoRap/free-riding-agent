import { promises as fs } from "node:fs";
import { join } from "node:path";
import { gatewayDir, readJsonStrict, writeJsonAtomic, withLock } from "./fs-common.js";
import { logWarn } from "../gateway/logbuf.js";

/**
 * 积分消耗按天累计（2026-11-20，用户要「额度管理加个使用积分统计，统计今天各渠道分别用了多少积分」）。
 *
 * ── 为什么需要这个新 store
 *   系统原本**没有任何积分消耗历史**：`account.lastUsage` 只存「最后一次查询的
 *   used/total」快照，查一次覆盖一次；请求日志只记 tokens，不记积分。
 *   所以在既有数据上做不出「今天各渠道用了多少」——只能往前采集。
 *
 * ── 两种采集方式并存（用户确认「两者结合」）
 *   ① **快照差分**：渠道额度查询返回绝对剩余积分时，记当天该账号的
 *      「首次余额」与「最新余额」，消耗 = 首次 − 最新。这是唯一能对齐
 *      「用户在上游面板看到的积分」的口径。
 *   ② **token 累加**：渠道没有积分口径（只报百分比）时，按请求落地的 tokens
 *      累加。**单位就是 token，不是积分** —— 读取侧分成两组、绝不与积分相加。
 *
 * ── ★ 快照必须按「账号」维度存，不能只按 family
 *   第一版只按 family 存一个槽。实测后果（审查复现）：同一 family 的两个账号
 *   余额 5000 与 300、当天都没有真实消耗，却算出 4700 的「消耗」——
 *   那是「账号 A 的余额减账号 B 的余额」。这在本机真实数据上是必然结果：
 *   9 个 family 含多个 provider，同一 provider 多账号更是常态（实测 2105 个
 *   ollama 账号），而且 `queryAllQuotas` 用 Promise.all 并发写，
 *   latest 由「最后完成的那个账号」决定，连顺序都不可预测。
 *   所以槽位键是 `family → accountId`，读取时按 family 汇总各账号的消耗。
 *
 * ── 快照差分的两个语义缺陷（如实标注，不假装精确）
 *   1. **当天首次查询之前的消耗看不到**：first 是「今天第一次查询到的余额」。
 *      上午用了、下午才打开额度页，上午那部分不在 today 里。
 *      跨天也不衔接昨天 latest（23:59 → 00:01 之间的消耗会丢）。
 *      这是快照法的固有代价 —— 只能靠更频繁的查询缩小窗口。
 *   2. **余额回升**（dailyReset 渠道零点回满 / 充值 / 换号）→ 差分失效。
 *      读取侧计 0 并标记 suspicious，不做负数（负消耗画进饼图无法解释）。
 */

const RETENTION_DAYS = 400;

/** 本地时区 YYYY-MM-DD（与 request-log / daily-stats 同一口径，不用 UTC）。 */
export function localDayKey(input = Date.now()) {
  const d = input instanceof Date ? input : new Date(input);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

const FILE = (day) => join(gatewayDir(), `credit-daily-${day}.json`);

/**
 * 一天的数据形状：
 * {
 *   version: 2,
 *   day: "2026-11-20",
 *   // 快照：family → accountId → { first, latest, firstAt, latestAt, dailyReset? }
 *   snapshots: { loomy: { "acc-1": {...}, "acc-2": {...} } },
 *   // token 累加：family → { tokens, requests }
 *   tokens: { trae: { tokens: 120000, requests: 34 } }
 * }
 *
 * version 1（已废弃，只在开发机上存在过）的形状是 families{family:{snapshot,tokens}}。
 * 读到 v1 数据时按「单账号」迁移：snapshot 当作 accountId="__legacy__"。
 */
function emptyDay(day) {
  return { version: 2, day, snapshots: {}, tokens: {} };
}

/**
 * 进程内缓存：day → data。
 *
 * ★ 缓存的是 **loading promise** 而不是结果对象 —— 修冷缓存竞态。
 *   第一版是 `if (cache.has(day)) return cache.get(day)` 然后 await 读文件再
 *   `cache.set`：这中间隔着一次 IO，期间并发的其它调用者都看到「未缓存」，
 *   各自读文件、各自 set、各自改**不同的对象**，增量互相覆盖。
 *   实测（审查复现）：进程重启后并发 50 次各记 100 tokens → 只剩 100。
 *   而「重启后第一批并发」正是常态：queryAllQuotas 用 Promise.all 并发写。
 *   改成缓存 promise 后，所有并发调用者拿到的是同一个对象。
 */
const dayCache = new Map();

async function loadDay(day) {
  if (dayCache.has(day)) return dayCache.get(day);
  const promise = (async () => {
    let raw = null;
    try {
      raw = await readJsonStrict(FILE(day));
    } catch (err) {
      // 损坏不该让统计整页 500 —— 从空表起步，原文件留待下次写入覆盖。
      logWarn("credit", `积分日表读取失败（将从空表起步）：${err?.message || err}`);
    }
    return migrateDay(raw, day);
  })();
  dayCache.set(day, promise);
  // 读失败也要把 promise 留在缓存里：否则每次调用都重试读一个坏文件。
  // 但要让 rejection 不冒泡成 unhandled，这里接一个空 catch 供后续 await 使用。
  promise.catch(() => {});
  return promise;
}

/** 把磁盘上的数据归一成 v2 形状（含 v1 迁移）。 */
function migrateDay(raw, day) {
  if (!raw || typeof raw !== "object") return emptyDay(day);

  // v2：原样（补齐缺字段）
  if (raw.version === 2 || raw.snapshots || raw.tokens) {
    const out = emptyDay(day);
    if (raw.snapshots && typeof raw.snapshots === "object") {
      for (const [family, accounts] of Object.entries(raw.snapshots)) {
        if (!accounts || typeof accounts !== "object") continue;
        out.snapshots[family] = { ...accounts };
      }
    }
    if (raw.tokens && typeof raw.tokens === "object") {
      for (const [family, slot] of Object.entries(raw.tokens)) {
        if (!slot || typeof slot !== "object") continue;
        out.tokens[family] = {
          tokens: Number(slot.tokens) || 0,
          requests: Number(slot.requests) || 0,
        };
      }
    }
    return out;
  }

  // v1 迁移：families{family:{snapshot,tokens}} → snapshots/tokens
  // 快照无法拆回账号维度，塞进一个哨兵 id；当天之后的新查询会按真账号写入，
  // 哨兵那份只会贡献「一条额外的账号消耗」，不会污染其它账号。
  const out = emptyDay(day);
  if (raw.families && typeof raw.families === "object") {
    for (const [family, slot] of Object.entries(raw.families)) {
      if (!slot || typeof slot !== "object") continue;
      if (slot.snapshot && Number.isFinite(Number(slot.snapshot.first))) {
        out.snapshots[family] = {
          __legacy__: {
            first: Number(slot.snapshot.first),
            latest: Number(slot.snapshot.latest),
            firstAt: slot.snapshot.firstAt || null,
            latestAt: slot.snapshot.latestAt || null,
            ...(slot.snapshot.dailyReset ? { dailyReset: true } : {}),
          },
        };
      }
      const tk = Number(slot.tokens) || 0;
      if (tk > 0) out.tokens[family] = { tokens: tk, requests: Number(slot.requests) || 0 };
    }
  }
  return out;
}

/**
 * 写盘：**节流批量**，不做「每记一条就全量写一次」。
 *
 * ── 为什么必须节流（审查实测的写放大）
 *   第一版每次 record 都 `withLock + writeJsonAtomic` 全量写，实测 3.1ms/次。
 *   而 `queryAllQuotas` 是在 Promise.all 里逐账号 await 的 —— 本机 2633 个账号
 *   一次刷新 ≈ 8 秒串行落盘，直接拖慢 /api/quotas（用户能感觉到的卡顿）。
 *
 * ── 做法
 *   · dirtyDays 收集「有改动待落盘」的日期
 *   · 每 3 秒（或显式 flush）把 dirty 的日期各写一次，写的是**当时的完整快照**
 *   · `readCreditDay` / `readCreditRange` 读取前先 flush，保证「读到的就是当前状态」
 *
 * ── 代价（如实说明）
 *   · 进程崩溃或被 kill 时最多丢 3 秒的累计 —— 对「按天统计今日消耗」
 *     这个粒度可接受（丢的只是增量，不是整天）
 *   · **本仓库目前没有进程退出钩子**（`flushDailyStats` 等同类函数也一样没有）。
 *     正常 `systemctl restart` 走 SIGTERM 时，最后 ≤3 秒的改动会丢。
 *     若将来要补，挂载点是 bin/cli.js 的关闭路径 —— 那时这里再加调用，
 *     不要只改注释假装已经有了。
 */
const dirtyDays = new Set();
const FLUSH_INTERVAL_MS = 3000;
let flushTimer = null;
let flushing = null;

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushCreditDaily().catch(() => {});
  }, FLUSH_INTERVAL_MS);
  // Node 进程不该被这个定时器吊住（服务关闭时能正常退出）
  if (typeof flushTimer.unref === "function") flushTimer.unref();
}

async function writeOneDay(day) {
  const promise = dayCache.get(day);
  if (!promise) return;
  const data = await promise.catch(() => null);
  if (!data) return;
  try {
    await withLock(`credit-daily-${day}.json`, () => writeJsonAtomic(FILE(day), data));
  } catch (err) {
    logWarn("credit", `积分日表落盘失败：${err?.message || err}`);
  }
}

/** 立即把所有待落盘日期写一次（进程退出 / 测试 / API 读取前用）。 */
export async function flushCreditDaily() {
  if (flushing) return flushing;
  flushing = (async () => {
    const days = [...dirtyDays];
    dirtyDays.clear();
    for (const day of days) await writeOneDay(day);
  })().finally(() => { flushing = null; });
  return flushing;
}

/** 标记某天有改动待写。 */
function markDirty(day) {
  dirtyDays.add(day);
  scheduleFlush();
}

/**
 * 记录一次**额度快照**（来自渠道额度查询）。
 *
 * 只有拿到「绝对积分」时才该调用。调用方（quota-service）负责判断：
 *   · 百分比口径（percentMode）→ remaining 是 0..100 的比例，不是积分
 *   · 单位不是积分（USD / 词元 / tokens）→ 差分出来不是积分
 *   · 空 quotas 的兜底 remaining=0 → 写进去只会制造「0 消耗」噪音
 *
 * @param {string} family 渠道 id
 * @param {string} accountId 账号 id（**必须传**：同 family 多账号各自独立）
 * @param {number} remaining 当前剩余积分
 * @param {object} [opts]
 * @param {number} [opts.now]
 * @param {boolean} [opts.dailyReset] 该渠道是「每日刷新额度」型（Loomy）
 */
export async function recordCreditSnapshot(family, accountId, remaining, { now = Date.now(), dailyReset = false } = {}) {
  const fam = String(family || "");
  const acc = String(accountId || "");
  const value = Number(remaining);
  // 没有 accountId 直接拒绝：按 family 混写正是 P0-1 的根因。
  // 宁可少记一条，也不要制造假消耗。
  if (!fam || !acc || !Number.isFinite(value)) return null;

  const day = localDayKey(now);
  const data = await loadDay(day);
  const bucket = data.snapshots[fam] || (data.snapshots[fam] = {});
  const at = new Date(now).toISOString();
  const slot = bucket[acc];

  if (!slot) {
    // 当天第一次见到这个账号：这就是它今天的基准点
    bucket[acc] = { first: value, latest: value, firstAt: at, latestAt: at };
    if (dailyReset) bucket[acc].dailyReset = true;
  } else {
    slot.latest = value;
    slot.latestAt = at;
    if (dailyReset) slot.dailyReset = true;
  }
  markDirty(day);
  return { day, family: fam, accountId: acc, snapshot: bucket[acc] };
}

/**
 * 记录一次**请求的 token 用量**（兜底口径）。
 *
 * 单位是 token，**不是积分**。读取侧把它和快照分成两组，绝不相加。
 * 有积分口径的渠道也会走到这里（写路径无法可靠判断渠道类型），
 * 但读取侧 `familySpend()` 的优先级是「快照 > token」且两者不相加，
 * 所以多记一份 tokens 只会在没有快照的日期当兜底。
 *
 * @param {string} family
 * @param {object} opts
 * @param {number} opts.tokens 本次请求的 token 数（prompt+completion）
 * @param {number} [opts.now]
 */
export async function recordCreditTokens(family, { tokens, now = Date.now() } = {}) {
  const fam = String(family || "");
  const tk = Number(tokens);
  if (!fam || !Number.isFinite(tk) || tk <= 0) return null;
  const day = localDayKey(now);
  const data = await loadDay(day);
  const slot = data.tokens[fam] || (data.tokens[fam] = { tokens: 0, requests: 0 });
  slot.tokens += tk;
  slot.requests += 1;
  markDirty(day);
  return { day, family: fam, tokens: slot.tokens };
}

/**
 * 读某一天（深拷贝，防止调用方改到缓存）。
 *
 * ★ 先 flush：写入是节流的（最多滞后 3 秒），而本函数的语义是
 *   「拿到当前的完整状态」。测试与外部脚本会依赖这一点，
 *   不 flush 的话刚 record 的数据看起来像丢了。
 */
export async function readCreditDay(day = localDayKey()) {
  await flushCreditDaily().catch(() => {});
  const data = await loadDay(day);
  return JSON.parse(JSON.stringify(data));
}

/** 读区间（缺日返回空表，不抛错）。 */
export async function readCreditRange(fromDay, toDay) {
  const out = [];
  const cursor = new Date(`${fromDay}T00:00:00`);
  const end = new Date(`${toDay}T00:00:00`);
  if (Number.isNaN(cursor.getTime()) || Number.isNaN(end.getTime())) return out;
  let guard = 0;
  while (cursor <= end && guard < 1000) {
    out.push(await readCreditDay(localDayKey(cursor)));
    cursor.setDate(cursor.getDate() + 1);
    guard += 1;
  }
  return out;
}

/**
 * 清理超期日文件。
 * 在 /api/credit-stats 的每次调用里按天节流跑一次（而不是只在 all 时）——
 * 只看「全部」的用户不该是唯一会触发清理的人。
 */
let lastPruneDay = null;
export async function pruneCreditDays(now = Date.now()) {
  const today = localDayKey(now);
  if (lastPruneDay === today) return 0;
  lastPruneDay = today;
  const cutoff = localDayKey(now - RETENTION_DAYS * 24 * 60 * 60_000);
  let removed = 0;
  try {
    const names = await fs.readdir(gatewayDir());
    for (const name of names) {
      const m = /^credit-daily-(\d{4}-\d{2}-\d{2})\.json$/.exec(name);
      if (!m) continue;
      if (m[1] < cutoff) {
        await fs.unlink(join(gatewayDir(), name)).catch(() => {});
        dayCache.delete(m[1]);
        removed += 1;
      }
    }
  } catch { /* 目录读不到就跳过，不影响统计 */ }
  return removed;
}

/** 测试用：清空进程内缓存。 */
export function resetCreditCacheForTest() {
  dayCache.clear();
  lastPruneDay = null;
}

export const CREDIT_RETENTION_DAYS = RETENTION_DAYS;
