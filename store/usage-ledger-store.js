import { join } from "node:path";
import { gatewayDir, readJsonStrict, writeJsonAtomic, withLock } from "./fs-common.js";

/**
 * 累计消耗缓存（Loomy / 小浣熊 等只报余额的渠道）。
 *
 * 为什么需要缓存：这两个渠道上游**不提供总额度**，只能靠翻消费流水累加出「已用」。
 * 而 Loomy 的分页被服务端锁死在每页 20 条（实测传 page_size=100/500 都只返回 20），
 * 849 条记录要翻 43 页——每次刷新页面都做一遍是不可接受的。
 *
 * 策略：只增不减地增量累加。
 *   - 存 `lastLedgerId`（最近一次见到的记录 id）与 `spent`（累计消耗）
 *   - 下次从第 1 页开始翻，遇到已见过的 id 即停，只把新记录累加进去
 *   - 配合 TTL 避免频繁翻页；TTL 内直接返回缓存值
 *
 * 不保存任何凭据，只存计数与游标。
 */

const FILE = () => join(gatewayDir(), "usage-ledger.json");
const SCHEMA_VERSION = 1;

/** 缓存有效期：默认 10 分钟。翻页成本高，太短没意义。 */
const TTL_MS = 10 * 60_000;

/** 单次刷新最多翻多少页，防上游异常时无限循环。 */
export const MAX_PAGES = 60;
/** Loomy 服务端锁死的每页条数。 */
export const LOOMY_PAGE_SIZE = 20;

async function readAll() {
  // readJsonStrict 在文件损坏时会抛 StoreCorruptError（有意设计：防止静默覆盖
  // 用户数据）。但这是**缓存**，损坏时应该降级为「无缓存」继续服务，
  // 而不是让整个积分页 500。此处吞掉异常并原样保留文件，交由下次写入覆盖。
  let data;
  try {
    data = await readJsonStrict(FILE());
  } catch {
    return { version: SCHEMA_VERSION, entries: {} };
  }
  if (!data || typeof data !== "object") return { version: SCHEMA_VERSION, entries: {} };
  if (!data.entries || typeof data.entries !== "object") return { version: SCHEMA_VERSION, entries: {} };
  return { version: SCHEMA_VERSION, entries: data.entries };
}

/**
 * 读取某个账号的累计消耗缓存。
 * @param {string} accountId
 * @param {number} [now]
 * @returns {{spent:number, lastLedgerId:string|null, updatedAt:string|null, fresh:boolean}|null}
 */
export async function readLedgerCache(accountId, now = Date.now()) {
  const all = await readAll();
  const entry = all.entries[String(accountId)];
  if (!entry || typeof entry !== "object") return null;
  const updatedAt = entry.updatedAt ? new Date(entry.updatedAt).getTime() : NaN;
  const fresh = Number.isFinite(updatedAt) && now - updatedAt < TTL_MS;
  return {
    spent: Number(entry.spent) || 0,
    lastLedgerId: entry.lastLedgerId || null,
    updatedAt: entry.updatedAt || null,
    fresh,
  };
}

/**
 * 写入累计消耗（只允许单调不减：新值小于旧值时保留旧值，
 * 防止上游短暂返回不全导致累计数回退）。
 */
export async function writeLedgerCache(accountId, { spent, lastLedgerId }) {
  await withLock("usage-ledger.json", async () => {
    const all = await readAll();
    const key = String(accountId);
    const prev = all.entries[key] || {};
    const prevSpent = Number(prev.spent) || 0;
    const nextSpent = Math.max(prevSpent, Number(spent) || 0);
    all.entries[key] = {
      spent: nextSpent,
      lastLedgerId: lastLedgerId || prev.lastLedgerId || null,
      updatedAt: new Date().toISOString(),
    };
    await writeJsonAtomic(FILE(), { version: SCHEMA_VERSION, entries: all.entries });
  });
}

/** 供测试与排障：清掉某账号缓存（不传则全清）。 */
export async function clearLedgerCache(accountId = null) {
  await withLock("usage-ledger.json", async () => {
    if (accountId == null) {
      await writeJsonAtomic(FILE(), { version: SCHEMA_VERSION, entries: {} });
      return;
    }
    const all = await readAll();
    delete all.entries[String(accountId)];
    await writeJsonAtomic(FILE(), { version: SCHEMA_VERSION, entries: all.entries });
  });
}

export const LEDGER_TTL_MS = TTL_MS;
