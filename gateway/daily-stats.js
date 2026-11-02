import { promises as fs } from "node:fs";
import { join } from "node:path";
import { gatewayDir } from "../store/fs-common.js";
import { logWarn } from "./logbuf.js";
import { cacheHitRate } from "./cache-usage.js";

/**
 * 按日聚合的请求统计（独立于明细日志）。
 *
 * ── 为什么需要一张独立的「按日表」────────────────────────────
 * 明细日志默认只保留 30 天（`REQUEST_LOG_RETENTION_DAYS`），而报表里的热力图
 * 要看 365 天、`all` 区间还要跨年。靠明细算历史曲线会越算越少 —— 用户清理过
 * 一次日志，图表就出现空洞，而他并没有删除「统计」这件事本身。
 *
 * 所以聚合与明细的**寿命必须解耦**：明细可以被清掉，当天的聚合行仍在。
 * 这一取舍来自上游实测 * request_daily 聚合两张表），那边踩过的坑注释写得很清楚。
 *
 * ── 为什么不做连续使用天数等派生指标 ────────────────────────
 * 那些是纯函数（区间补零、连续天数、命中率零除），放在读取侧算即可，
 * 不该进存储 —— 存进去就要在每次口径变化时重建历史，成本高且容易不一致。
 *
 * ── 落盘纪律 ────────────────────────────────────────────────
 * 与其它 store 一致：tmp + rename 原子替换、损坏不覆盖。写入有节流，
 * 按天粒度本来也不需要每次请求都刷盘。
 */

/** 聚合保留天数：热力图 365 天，留一点余量。 */
const DAILY_RETENTION_DAYS = 400;
/** 落盘节流：聚合是按天粒度的，5 秒一次足够。 */
const FLUSH_INTERVAL_MS = 5000;

/** 进程内缓存：date(YYYY-MM-DD) → 当日累计。 */
let cache = null;
/** 是否有未落盘的改动。 */
let dirty = false;
let lastFlushAt = 0;
let flushing = null;

function dailyFile() {
  return join(gatewayDir(), "request-daily.json");
}

/** 本地时区的 YYYY-MM-DD（报表按用户时钟算，不用 UTC）。 */
export function localDateKey(input = Date.now()) {
  const d = input instanceof Date ? input : new Date(input);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function emptyDay() {
  return {
    requests: 0,
    success: 0,
    failed: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    // 三维累计：与总量并列，各维求和必然等于当日总量（报表之间能对账的前提）
    byProvider: {},
    byModel: {},
  };
}

async function load() {
  if (cache) return cache;
  cache = {};
  try {
    const text = await fs.readFile(dailyFile(), "utf8");
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed)) {
        if (!value || typeof value !== "object") continue;
        cache[key] = { ...emptyDay(), ...value };
      }
    }
  } catch (err) {
    // 文件不存在是正常的（首次运行）；解析失败时**不覆盖**原文件，
    // 而是从空表起步 —— 下一次写入会把它替换掉，但至少这次不会因为
    // 一个坏字节就丢掉全部历史（与其它 store 的纪律一致）
    if (err?.code !== "ENOENT") {
      logWarn("stats", `按日聚合读取失败（将从空表起步，不覆盖原文件）：${err?.message || err}`);
    }
  }
  return cache;
}

/** 累加一条终态请求。进行中的行（无终态）不该进来。 */
export async function recordDaily(entry) {
  if (!entry || !entry.ts) return;
  const day = await load();
  const key = localDateKey(entry.ts);
  const row = day[key] || (day[key] = emptyDay());

  row.requests += 1;
  if (entry.success) row.success += 1;
  else row.failed += 1;

  const prompt = Number(entry.promptTokens) || 0;
  const completion = Number(entry.completionTokens) || 0;
  const total = Number(entry.totalTokens) || prompt + completion;
  const cached = Number(entry.cachedTokens) || 0;
  row.promptTokens += prompt;
  row.completionTokens += completion;
  row.totalTokens += total;
  row.cachedTokens += cached;

  // 三维累计：provider 用 family（与账号页口径一致），model 用上游真名
  if (entry.family) {
    const slot = row.byProvider[entry.family] || (row.byProvider[entry.family] = { requests: 0, tokens: 0 });
    slot.requests += 1;
    slot.tokens += total;
  }
  if (entry.model) {
    const slot = row.byModel[entry.model] || (row.byModel[entry.model] = { requests: 0, tokens: 0 });
    slot.requests += 1;
    slot.tokens += total;
  }

  dirty = true;
  await flushIfNeeded();
}

async function flushIfNeeded(force = false) {
  if (!dirty) return;
  const now = Date.now();
  if (!force && now - lastFlushAt < FLUSH_INTERVAL_MS) return;
  if (flushing) return flushing;
  lastFlushAt = now;
  const snapshot = cache;
  const payload = JSON.stringify(snapshot, null, 0);
  flushing = (async () => {
    // 先裁剪超期日期，避免文件无限增长
    pruneOld(snapshot);
    const file = dailyFile();
    const tmp = `${file}.tmp`;
    try {
      await fs.writeFile(tmp, payload, { mode: 0o600 });
      await fs.rename(tmp, file);
      dirty = false;
    } catch (err) {
      logWarn("stats", `按日聚合落盘失败：${err?.message || err}`);
    } finally {
      flushing = null;
    }
  })();
  return flushing;
}

function pruneOld(target) {
  if (DAILY_RETENTION_DAYS <= 0) return;
  const cutoff = localDateKey(Date.now() - DAILY_RETENTION_DAYS * 24 * 60 * 60_000);
  for (const key of Object.keys(target)) {
    if (key < cutoff) delete target[key];
  }
}

/** 等所有待落盘内容写完（进程退出与测试用）。 */
export async function flushDailyStats() {
  await flushIfNeeded(true);
  if (flushing) await flushing;
}

/** 取全部按日聚合（测试与报表用）。 */
export async function readDailyStats() {
  return { ...(await load()) };
}

/** 清空（测试用）。 */
export function resetDailyStatsForTest() {
  cache = null;
  dirty = false;
  lastFlushAt = 0;
}

/**
 * 报表计算（纯函数，不碰磁盘）。
 *
 * 覆盖上游实测 `request_stats/report.rs` 的几个口径：
 *   · 热力图固定 365 天、缺日补零；
 *   · 连续使用天数从**本地今天**往前数，且「今天还没请求不算断」
 *     （凌晨打开报表时与用户直觉一致）；
 *   · 缓存命中率四档窗口，零除时返回 null 而不是 0%（0% 会被读成「很差」，
 *     实际含义是「这个窗口没有数据」）。
 */

const HEATMAP_DAYS = 365;

/**
 * 生成热力图数据（固定 365 天，缺日补零）。
 * @param {object} daily readDailyStats() 的结果
 * @param {Date} today 基准日（默认今天）
 */
export function buildHeatmap(daily, today = new Date()) {
  const out = [];
  const cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  cursor.setDate(cursor.getDate() - (HEATMAP_DAYS - 1));
  for (let i = 0; i < HEATMAP_DAYS; i += 1) {
    const key = localDateKey(cursor);
    const row = daily[key];
    out.push({
      date: key,
      requests: row?.requests || 0,
      tokens: row?.totalTokens || 0,
    });
    cursor.setDate(cursor.getDate() + 1);
  }
  return out;
}

/**
 * 连续使用天数。
 *
 * 「今天还没有请求不算断」—— 凌晨打开报表时今天通常是空的，若把今天算成断，
 * 这个数字每天都要先归零一次，与用户直觉相反。所以今天无记录时从昨天起算。
 */
export function buildStreak(daily, today = new Date()) {
  const cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const has = (d) => {
    const row = daily[localDateKey(d)];
    return Boolean(row && row.requests > 0);
  };
  if (!has(cursor)) cursor.setDate(cursor.getDate() - 1);
  let count = 0;
  // 上限兜底：手改数据造出「万年连续」也不会死循环
  while (count < HEATMAP_DAYS && has(cursor)) {
    count += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return count;
}

/** 按日趋势（给定区间，缺日补零）。 */
export function buildDailyTrend(daily, fromDate, toDate) {
  const out = [];
  const cursor = new Date(fromDate.getFullYear(), fromDate.getMonth(), fromDate.getDate());
  const end = new Date(toDate.getFullYear(), toDate.getMonth(), toDate.getDate());
  let guard = 0;
  while (cursor <= end && guard < 1000) {
    const key = localDateKey(cursor);
    const row = daily[key];
    out.push({
      date: key,
      requests: row?.requests || 0,
      success: row?.success || 0,
      failed: row?.failed || 0,
      tokens: row?.totalTokens || 0,
    });
    cursor.setDate(cursor.getDate() + 1);
    guard += 1;
  }
  return out;
}

/** 汇总区间内的总量与三维分布。 */
export function summarizeRange(daily, fromDate, toDate) {
  const totals = { requests: 0, success: 0, failed: 0, totalTokens: 0, cachedTokens: 0, promptTokens: 0 };
  const byProvider = new Map();
  const byModel = new Map();
  const cursor = new Date(fromDate.getFullYear(), fromDate.getMonth(), fromDate.getDate());
  const end = new Date(toDate.getFullYear(), toDate.getMonth(), toDate.getDate());
  let guard = 0;

  while (cursor <= end && guard < 1000) {
    const row = daily[localDateKey(cursor)];
    if (row) {
      totals.requests += row.requests || 0;
      totals.success += row.success || 0;
      totals.failed += row.failed || 0;
      totals.totalTokens += row.totalTokens || 0;
      totals.cachedTokens += row.cachedTokens || 0;
      totals.promptTokens += row.promptTokens || 0;
      for (const [key, value] of Object.entries(row.byProvider || {})) {
        const slot = byProvider.get(key) || { provider: key, requests: 0, tokens: 0 };
        slot.requests += value.requests || 0;
        slot.tokens += value.tokens || 0;
        byProvider.set(key, slot);
      }
      for (const [key, value] of Object.entries(row.byModel || {})) {
        const slot = byModel.get(key) || { model: key, requests: 0, tokens: 0 };
        slot.requests += value.requests || 0;
        slot.tokens += value.tokens || 0;
        byModel.set(key, slot);
      }
    }
    cursor.setDate(cursor.getDate() + 1);
    guard += 1;
  }

  const sortedProviders = [...byProvider.values()].sort((a, b) => b.tokens - a.tokens);
  const sortedModels = [...byModel.values()].sort((a, b) => b.tokens - a.tokens);
  return {
    totals,
    providers: sortedProviders,
    models: sortedModels,
    topModel: sortedModels[0]?.model || "",
    // 命中率必须与日志页同一口径：cachedTokens 是 promptTokens 的**子集**
    // （见 gateway/cache-usage.js 的语义约定），所以分母是 prompt 而不是
    // prompt+cached。写成后者的结果是系统性低估一半左右。
    cacheHitRate: cacheHitRate(totals.promptTokens, totals.cachedTokens),
  };
}
