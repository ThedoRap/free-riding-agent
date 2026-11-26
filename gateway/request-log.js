import { promises as fs } from "node:fs";
import { join } from "node:path";
import { gatewayDir, ensureDir } from "../store/fs-common.js";
import { cacheHitRate } from "./cache-usage.js";

/**
 * 请求日志：JSONL 追加写，只记录元数据（不含提示词/响应正文/凭据）。
 * 字段：id, ts, protocol, family, provider, model, accountId, relayId, relayIp,
 *       status, latencyMs, ttfbMs, promptTokens, completionTokens,
 *       cachedTokens, cacheCreationTokens, error, clientIp, userAgent。
 *
 * cachedTokens / cacheCreationTokens 是 promptTokens 的子集，记上游报的缓存命中与写入量；
 * 上游没报缓存时记 0（与 promptTokens 的 null 语义不同：null = 整条 usage 缺失）。
 */

const LOG_FILE = () => join(gatewayDir(), "request-log.jsonl");
const MAX_MESSAGE = 300;

/**
 * 按天分片存储。
 *
 * ── 为什么必须分片 ──────────────────────────────────────────
 * 原来所有记录都追加进 `request-log.jsonl`。实测线上 3.4 万行 / 18.9MB 时，
 * 一次列表查询要 **289ms**、统计要 **377ms** —— 因为每次都要
 * `readFile` 整个文件 → `split` 出几万行 → 逐行 `JSON.parse`。
 * 而调用记录页会同时打列表与统计两个接口，**同一份文件被完整读解析两遍**，
 * 每次刷新约 670ms 花在重复劳动上。这就是「卡」的来源。
 *
 * 按天分片后：
 *   · 查「最近 N 条」只读最近少数几个分片（多数查询只碰 1 个文件）；
 *   · 带时间范围的查询按日期直接定位分片，不扫描全量；
 *   · 当天那个分片是唯一被追加写的文件，其余只读。
 *
 * 文件命名 `request-log-YYYY-MM-DD.jsonl`。**兼容旧文件**：启动后若发现
 * 旧的 `request-log.jsonl` 仍存在，会被当作「最早的那一片」继续参与查询
 * （见 `listShards`），不需要迁移脚本、也不会丢历史。
 */
/**
 * 分片文件名。
 *
 * 入参是记录里的 `ts`（ISO 串）。**必须先归一成 YYYY-MM-DD 再拼名字**：
 * 直接把 ISO 串拼进去会得到 `request-log-2026-10-23T09:15:00.000Z.jsonl`，
 * 名字里带冒号和点，既不匹配查询用的分片正则（等于写进去读不出来），
 * 在部分文件系统上还是非法字符。
 */
function shardFileFor(ts) {
  return join(gatewayDir(), `request-log-${localDayKey(ts || Date.now())}.jsonl`);
}

/** 本地日期键 YYYY-MM-DD（分片按用户时区切，不按 UTC）。 */
function localDayKey(input) {
  const d = input instanceof Date ? input : new Date(input);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 日期键加减天数（用于把时间范围放宽一天，抵消时区日界差）。 */
function shiftDay(dayKey, delta) {
  const m = String(dayKey || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return dayKey;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  d.setDate(d.getDate() + delta);
  return localDayKey(d);
}

/**
 * 单次读取的最大行数。
 *
 * 此前写死 5000，线上日志长到 1.1 万条后，列表与统计都只能看到最近一半，
 * 早期日期筛选还会直接查空 —— 用户看到的就是「用量只记 5000 条」。
 * 现在改为可配置，默认放宽到 20 万行，需要时可用 REQUEST_LOG_MAX_LINES 调整；
 * 设为 0 表示不限。
 */
const MAX_READ_LINES = (() => {
  const raw = Number(process.env.REQUEST_LOG_MAX_LINES);
  if (Number.isFinite(raw) && raw >= 0) return raw; // 0 = 不限
  return 200_000;
})();

/**
 * 解析结果缓存：文件路径 → { mtimeMs, size, rows }。
 *
 * 为什么要有：列表与统计要的是**同一份数据**，但它们是两个 HTTP 请求，
 * 各自调一次 `loadMatched`。缓存后第二次直接命中，省掉一整轮读盘 + 解析。
 * 失效判据用 mtime + size：当天分片在写入时会变，变了就重解析；
 * 历史分片不会再变，命中率接近 100%。
 *
 * ── 为什么按「行数预算」而不是「文件个数」────
 * 一开始按文件个数限制（8 个）。但一次查询（无日期筛选时）会**顺序读全部
 * 分片**，而只按文件个数限流在顺序扫描下是灾难：读完 20 个分片后，缓存里留下的
 * 是最旧的 8 个，最新的全被挤掉了；下一次查询又从最新开始，于是**全部未命中**、
 * 重新解析一遍。实测这会让「列表+统计」比改造前的单文件还慢（520ms vs 272ms）。
 *
 * 分片之后每个缓存单元本来就小得多（一天流量，而不是 30 天全量），所以
 * 按「总行数 / 总字节」限预算才合理：既能容纳一次完整扫描的工作集，又不会被
 * 单日暴涨的数据撑爆内存。
 *
 * ── 逐出顺序：**按分片日期从旧到新**，不是按插入顺序（审查 P2-3）────
 * 这里踩过一个坑：早期实现是「Map 头 = 最久未访问」，看起来像标准 LRU。但
 * 该类查询（`loadMatched` / `latestSuccessfulCallAt`）都是**从最新分片往旧扫**，
 * 于是本次扫描里第一个被插入的恰恰是**最新、最该留在缓存里的那个分片** ——
 * 预算一超，它第一个被逐出；下一轮又从它开始、又全量重解析，退化成「每轮
 * 冷启动」。对滚动增长的当天分片更糟（它每写一行就失效一次）。
 *
 * 现在的口径：逐出时挑**日期最早**的条目（文件名里的 YYYY-MM-DD；旧单文件
 * `request-log.jsonl` 视为最早）。这与「最新分片是热数据」的业务事实一致：
 * 预算不够时宁可丢掉 30 天前的历史分片。
 */
const SHARD_CACHE_MAX_ROWS = (() => {
  const raw = Number(process.env.REQUEST_LOG_CACHE_ROWS);
  if (Number.isFinite(raw) && raw > 0) return raw;
  // 默认覆盖「一次完整扫描的工作集」：至少两倍读取上限，且不低于 20 万行。
  return Math.max(200_000, MAX_READ_LINES * 2);
})();
/**
 * 缓存内存上限（按分片文件字节数近似；JSON 解析后的对象开销约为原文的 3–5 倍，
 * 这里按原文计是因为它是唯一稳定可得的口径，倍数写进默认值里消化）。
 *
 * 默认 256MB 原文 ≈ 解析后数百 MB —— 超过它说明日志规模已经远超「一次扫描」
 * 的合理工作集，此时应丢弃历史分片而不是继续吃内存。
 */
const SHARD_CACHE_MAX_BYTES = (() => {
  const raw = Number(process.env.REQUEST_LOG_CACHE_BYTES);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return 256 * 1024 * 1024;
})();
/** 文件个数上限（防御性兜底：极小分片也不至于堆积成千上万个条目）。 */
const SHARD_CACHE_MAX_FILES = 256;
/**
 * 运行时预算（默认即上面三条；测试可临时收窄，见
 * `setRequestLogCacheLimitsForTest`）。
 */
const cacheLimits = {
  rows: SHARD_CACHE_MAX_ROWS,
  bytes: SHARD_CACHE_MAX_BYTES,
  files: SHARD_CACHE_MAX_FILES,
};
const shardCache = new Map(); // path → { mtimeMs, size, rows }
let shardCacheRows = 0; // 当前缓存的总行数（与 Map 同步维护）
let shardCacheBytes = 0; // 当前缓存的分片原文总字节（同上）
// 分片**重解析**次数（缓存未命中的读）。测试用它证明「热分片不会每轮重解析」。
let shardReadCount = 0;
// 分片**读文件**次数（含被预筛提前跳过的那些）；热路径应恒为 0。
let shardFileReadCount = 0;

/**
 * 分片 × 账号索引：回答「这一片里有没有这个 accountId」，用来**免掉读文件**。
 *
 * ── 为什么需要它（复审 P1 的第二层）────────────────────────
 * 只做「先查 rows 缓存」还不够：**不含目标账号的分片永远不会进 rows 缓存**
 * （预筛跳过解析），于是热重扫时这些分片仍要读一次文件做子串判断 —— 复审实测
 * 8 个账号全 miss 每轮要读 8×N 次数 MB 的文件（2206ms）。
 *
 * 分两级记录（详见 `indexRecordMiss` 的注释）：
 *   · `negative`：读过后确认**不含**某账号 → 同一账号下次零 I/O；
 *   · `positive`：该片的 accountId 全集（子串命中时建，或被 ≥2 个账号问过时建）
 *     → 此后**所有**账号对该片都零 I/O。
 *
 * 体量与 rows 缓存分开计（只存 id 串），按分片日期从旧到新淘汰。
 */
const shardIndex = new Map(); // path → { mtimeMs, size, positive: Set|null, negative: Set<string> }
const SHARD_INDEX_MAX_FILES = SHARD_CACHE_MAX_FILES;
const ACCOUNT_ID_KEY = '"accountId":"';

/**
 * 从分片原文里抽出出现过的 accountId；抽不准（截断 / 含转义）返回 null。
 *
 * 用 `indexOf` 而不是正则：这是对整片（MB 级）文本的扫描，正则引擎的逐字符
 * 处理比纯 C++ 的 indexOf 慢得多。且它**只在子串命中、或该片已被 ≥2 个账号
 * 问过时才调用**（见 `latestSuccessfulCallAt`），不在单账号冷扫的主成本路径上。
 *
 * 生产 accountId 是 24 位十六进制（randomUUID 去横线），不会出现引号/反斜杠。
 */
function accountIdsInRaw(raw) {
  const ids = new Set();
  let from = 0;
  for (;;) {
    const at = raw.indexOf(ACCOUNT_ID_KEY, from);
    if (at < 0) return ids;
    const start = at + ACCOUNT_ID_KEY.length;
    const end = raw.indexOf('"', start);
    if (end < 0) return null;
    if (end > start && raw.charCodeAt(end - 1) === 92 /* backslash */) return null;
    const value = raw.slice(start, end);
    if (value) ids.add(value);
    from = end + 1;
  }
}

/**
 * 分片 × 账号的**增量**索引。
 *   · `positive`：该片出现过哪些 accountId（只在对该片做过一次子串命中后建立，是权威全集）；
 *   · `negative`：已知**不**含哪些 accountId（一次子串判断就能记下，成本≈一次 includes）；
 *   · `asked`：这一片被哪些 accountId 问过（≥2 个才值得建 positive 全集）。
 *
 * ── 为什么不做「每片一读就建全量索引」（同机 A/B 已否掉）───────
 * 一上来就对每片提取全部 accountId 会让单账号冷扫多付约 20-25%
 * （同机 185→227ms / 31 片）：那是在 includes 之外又扫一遍全文、为每行分配
 * 一次子串。维护任务一轮通常只问 1 个账号，这笔投入纯亏。所以：
 *   · 第 1 个账号：readFile + includes，不命中就记一条「这片不含我」（≈0 成本）；
 *   · 第 2 个账号：仍需读一遍，但顺带建 positive 全集（一次性投入）；
 *   · 第 3 个起：零 I/O。
 * 复审 P1 的两个目标都达成：**热路径不读文件**、单账号冷扫不退化。
 */
function indexEntry(path, stat) {
  const hit = shardIndex.get(path);
  if (!hit) return null;
  if (hit.mtimeMs !== stat.mtimeMs || hit.size !== stat.size) {
    shardIndex.delete(path);
    return null;
  }
  return hit;
}

/** 查询结果：true=确认含 / false=确认不含 / null=不知道（需读文件）。 */
function indexHasAccount(path, stat, id) {
  const hit = indexEntry(path, stat);
  if (!hit) return null;
  if (hit.positive) return hit.positive.has(id);
  if (hit.negative.has(id)) return false;
  return null;
}

/**
 * 记一条「读过了、结果是不含」。
 *
 * 顺带累计**被问过的不同账号数**：当同一片被 2 个以上账号问过时，再提取该片的
 * accountId 全集（一次性投入 ≈1.4ms/片），此后所有账号对该片零 I/O。
 *
 * ── 为什么不在第一次读就提取（复审 P1 的取舍）───────────────
 * 提取要为每行分配一次子串，比 `includes` 贵约 20-25%（同机 185→227ms/31 片）。
 * 维护任务一轮通常只问 1 个账号时这是纯亏；问 2 个以上时才回本。所以：
 *   第 1 个账号：readFile + includes（冷扫保持上一轮改善后的量级）；
 *   第 2 个账号：readFile + 提取全集（一次投入）；
 *   第 3 个起：零 I/O。
 */
function indexRecordMiss(path, stat, id) {
  const entry = indexTouch(path, stat);
  entry.negative.add(id);
  entry.asked.add(id);
  return entry;
}

/** 该片已被 ≥2 个账号问过、且还没有全集 → true（调用方据此提取并回填）。 */
function indexWantsFullSet(entry) {
  return Boolean(entry) && !entry.positive && entry.asked.size >= 2;
}

function indexRecordPositive(path, stat, ids) {
  const entry = indexTouch(path, stat);
  entry.positive = ids;
  entry.negative.clear(); // positive 是权威全集，否定记录全部作废
  entry.asked.clear();
}

/** 取（必要时新建）索引条目，并按分片日期从旧到新做容量淘汰。 */
function indexTouch(path, stat) {
  const existing = indexEntry(path, stat);
  if (existing) return existing;
  const entry = { mtimeMs: stat.mtimeMs, size: stat.size, positive: null, negative: new Set(), asked: new Set() };
  shardIndex.set(path, entry);
  while (shardIndex.size > SHARD_INDEX_MAX_FILES && shardIndex.size > 1) {
    let victim = null;
    let victimKey = null;
    for (const key of shardIndex.keys()) {
      const orderKey = shardOrderKey(key);
      if (victim === null || orderKey < victimKey) {
        victim = key;
        victimKey = orderKey;
      }
    }
    if (victim === null) break;
    shardIndex.delete(victim);
  }
  return entry;
}

/** 仅测试用：收窄/还原缓存预算，并清空缓存。 */
export function setRequestLogCacheLimitsForTest({ rows, bytes, files } = {}) {
  cacheLimits.rows = Number.isFinite(rows) && rows > 0 ? rows : SHARD_CACHE_MAX_ROWS;
  cacheLimits.bytes = Number.isFinite(bytes) && bytes > 0 ? bytes : SHARD_CACHE_MAX_BYTES;
  cacheLimits.files = Number.isFinite(files) && files > 0 ? files : SHARD_CACHE_MAX_FILES;
  clearRequestLogCache();
}

/** 分片的排序键：文件名里的日期；旧单文件视为最早（`""`）。 */
function shardOrderKey(path) {
  const m = String(path).match(/request-log-(\d{4}-\d{2}-\d{2})\.jsonl$/);
  return m ? m[1] : "";
}

/** 从缓存里移除一个条目，并同步扣减两个预算。 */
function cacheRemove(path) {
  const hit = shardCache.get(path);
  if (!hit) return;
  shardCacheRows -= hit.rows.length;
  shardCacheBytes -= hit.size || 0;
  shardCache.delete(path);
}

function cacheGet(path, stat) {
  const hit = shardCache.get(path);
  if (!hit) return null;
  if (hit.mtimeMs !== stat.mtimeMs || hit.size !== stat.size) {
    // 文件变了：旧条目作废（行数与字节一起扣）
    cacheRemove(path);
    return null;
  }
  // 访问序修正：命中后挪到末尾，保证「最久未访问」仍在 Map 头部
  // （逐出优先用日期序，这一挪只服务于同日期条目之间的近似 LRU）。
  shardCache.delete(path);
  shardCache.set(path, hit);
  return hit.rows;
}

function cacheSet(path, stat, rows) {
  cacheRemove(path);
  shardCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, rows });
  shardCacheRows += rows.length;
  shardCacheBytes += stat.size || 0;
  // 淘汰：按**分片日期从旧到新**丢（同日期再按插入序），直到回到预算内。
  // 这与「最新分片是热数据」的业务事实一致：预算不够时宁可丢掉 30 天前的历史。
  // 至少保留 1 个条目 —— 否则一个超过预算的巨大分片会「写进去就被自己挤掉」，
  // 导致每次查询都重解析，比不缓存还糟。
  while (
    (shardCacheRows > cacheLimits.rows
      || shardCacheBytes > cacheLimits.bytes
      || shardCache.size > cacheLimits.files)
    && shardCache.size > 1
  ) {
    let victim = null;
    let victimKey = null;
    for (const key of shardCache.keys()) {
      const orderKey = shardOrderKey(key);
      if (victim === null || orderKey < victimKey) {
        victim = key;
        victimKey = orderKey;
      }
    }
    if (victim === null) break;
    cacheRemove(victim);
  }
}

/** 清缓存（测试与手动清理后调用）。 */
export function clearRequestLogCache() {
  shardCache.clear();
  shardIndex.clear();
  shardCacheRows = 0;
  shardCacheBytes = 0;
  shardReadCount = 0;
  shardFileReadCount = 0;
}

/** 测试用：当前缓存里留下的分片路径与预算占用（不含行内容）。 */
export function requestLogCacheStatsForTest() {
  return {
    paths: [...shardCache.keys()],
    rows: shardCacheRows,
    bytes: shardCacheBytes,
    reads: shardReadCount,
    fileReads: shardFileReadCount,
    indexed: shardIndex.size,
  };
}

/**
 * 列出参与查询的分片（旧文件在前、新分片在后，保证时间序）。
 * 带时间范围时只返回可能命中的分片。
 */
async function listShards({ from = null, to = null } = {}) {
  const dir = gatewayDir();
  let names = [];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const shards = [];
  // 旧单文件：当作最早的一片（不迁移、不丢历史）
  const legacy = join(dir, "request-log.jsonl");
  if (names.includes("request-log.jsonl")) {
    shards.push({ path: legacy, day: null });
  }
  for (const name of names) {
    const m = name.match(/^request-log-(\d{4}-\d{2}-\d{2})\.jsonl$/);
    if (m) shards.push({ path: join(dir, name), day: m[1] });
  }
  shards.sort((a, b) => String(a.day || "").localeCompare(String(b.day || "")));

  const fromDay = from ? String(from).slice(0, 10) : null;
  const toDay = to ? String(to).slice(0, 10) : null;
  return shards.filter((s) => {
    if (!s.day) return true; // 旧文件日期未知，保守纳入
    if (fromDay && s.day < fromDay) return false;
    if (toDay && s.day > toDay) return false;
    return true;
  });
}

/** 从缓存里移除一个文件，并同步扣减行数与字节预算（别名保留给既有调用点）。 */
function cacheDrop(path) {
  cacheRemove(path);
}

/** 读一个分片并解析成行数组（带缓存）。`preloadedText` 调用方已读过原文时传进来，省一次 I/O。 */
async function readShard(path, preloadedText = null) {
  let stat;
  try {
    stat = await fs.stat(path);
  } catch {
    return [];
  }
  const cached = cacheGet(path, stat);
  if (cached) return cached;
  let text;
  if (typeof preloadedText === "string") {
    text = preloadedText;
  } else {
    try {
      text = await fs.readFile(path, "utf8");
    } catch {
      return [];
    }
  }
  shardReadCount += 1; // 缓存未命中的真实重解析次数（测试用于证明热分片不被反复读）
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    try {
      rows.push(normalizeRequestLogRow(JSON.parse(line)));
    } catch {
      // 坏行跳过，不影响其它记录
    }
  }
  cacheSet(path, stat, rows);
  return rows;
}

function normalizeRequestLogProvider(value) {
  return value === "kimi" ? "kimicode" : value;
}

function normalizeRequestLogRow(row) {
  if (!row || typeof row !== "object") return row;
  return {
    ...row,
    ...(row.family ? { family: normalizeRequestLogProvider(row.family) } : {}),
    ...(row.provider ? { provider: normalizeRequestLogProvider(row.provider) } : {}),
  };
}

function sanitize(entry) {
  const out = {};
  for (const [key, value] of Object.entries(entry || {})) {
    if (value === undefined) continue;
    if (key === "error" && typeof value === "string") {
      out[key] = value.replace(/(token|Bearer|key=)[^\s,;]+/gi, "$1****").slice(0, MAX_MESSAGE);
    } else if (typeof value === "string") {
      out[key] = value.slice(0, 500);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * 日志保留策略：按「天数」而不是按「条数」。
 *
 * 按条数限制的问题是容量与流量绑定 —— 高峰期一天就能刷掉几千条，
 * 低峰期又长期占着空间，而且早期日期会突然查不到。
 * 改为按天保留后，容量只由时间决定，行为可预期。
 *
 * 默认保留 30 天，可用 REQUEST_LOG_RETENTION_DAYS 调整（0 = 永久保留）。
 */
const RETENTION_DAYS = (() => {
  const raw = Number(process.env.REQUEST_LOG_RETENTION_DAYS);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return 30;
})();

/** 清理节流：写入很频繁，最多每小时 compact 一次。 */
const COMPACT_INTERVAL_MS = 60 * 60_000;
let lastCompactAt = 0;
let compacting = null;
/** 进行中的后台清理（供 flushRequestLogCompaction 等待）。 */
const pendingCompacts = new Set();

/**
 * 删除超过保留期的记录。
 *
 * 分片之后这件事变得非常便宜：**整片过期就整片删**，不再需要把一个大文件
 * 读进来、逐行判断、再整体重写一遍（旧实现在 18.9MB 时每次都要重写全量）。
 * 删除只对「日期早于保留期」的分片做，当天分片永远不动。
 *
 * 旧的单文件 `request-log.jsonl` 里混着多天数据、无法整片删，仍走逐行过滤
 * 的慢路径（tmp + rename 原子替换）—— 它不会增长，清理几次后就空了。
 *
 * @param {boolean} force 跳过节流（测试与运维手动清理用）
 */
async function compactIfNeeded(force = false) {
  if (RETENTION_DAYS <= 0) return { dropped: 0 }; // 0 = 永久保留
  const now = Date.now();
  if (!force && now - lastCompactAt < COMPACT_INTERVAL_MS) return { dropped: 0 };
  if (compacting) return compacting;
  lastCompactAt = now;
  compacting = (async () => {
    const dir = gatewayDir();
    const cutoff = now - RETENTION_DAYS * 24 * 60 * 60_000;
    const cutoffDay = localDayKey(new Date(cutoff));
    let dropped = 0;

    let names = [];
    try {
      names = await fs.readdir(dir);
    } catch {
      return { dropped: 0 };
    }

    // ① 整片过期 → 直接删文件。分片名里的日期可字符串比较，无需读内容。
    for (const name of names) {
      const m = name.match(/^request-log-(\d{4}-\d{2}-\d{2})\.jsonl$/);
      if (!m) continue;
      if (m[1] >= cutoffDay) continue; // 未过期（含当天）
      try {
        const text = await fs.readFile(join(dir, name), "utf8");
        const count = text.split(/\r?\n/).filter(Boolean).length;
        await fs.unlink(join(dir, name));
        cacheDrop(join(dir, name));
        dropped += count;
      } catch {
        // 删不掉就下次再试，不影响写入
      }
    }

    // ② 旧单文件：多天混在一起，只能逐行过滤后原子替换
    const legacy = join(dir, "request-log.jsonl");
    if (names.includes("request-log.jsonl")) {
      let text = null;
      try {
        text = await fs.readFile(legacy, "utf8");
      } catch {
        text = null;
      }
      if (text !== null) {
        const lines = text.split(/\r?\n/).filter(Boolean);
        const kept = [];
        let legacyDropped = 0;
        for (const line of lines) {
          let ts = null;
          try {
            ts = new Date(JSON.parse(line).ts).getTime();
          } catch {
            kept.push(line); // 坏行保留，避免误删
            continue;
          }
          if (Number.isFinite(ts) && ts < cutoff) legacyDropped += 1;
          else kept.push(line);
        }
        if (legacyDropped > 0) {
          // 用临时文件 + rename 原子替换，避免写到一半崩溃留下半截日志
          const tmp = `${legacy}.${process.pid}.tmp`;
          try {
            await fs.writeFile(tmp, kept.length ? `${kept.join("\n")}\n` : "", "utf8");
            await fs.rename(tmp, legacy);
            cacheDrop(legacy);
            dropped += legacyDropped;
          } catch {
            try { await fs.unlink(tmp); } catch { /* 清理失败可忽略 */ }
          }
        }
      }
    }

    return { dropped };
  })().finally(() => { compacting = null; });
  return compacting;
}

/**
 * 立刻执行一次保留期清理（跳过节流）。
 * 供测试与运维手动触发；正常写入路径走 appendRequest 内部的自动清理。
 * @returns {Promise<{dropped:number}|null>}
 */
export async function compactRequestLogNow() {
  return compactIfNeeded(true);
}

/**
 * 从请求体提取思考档位（调用记录展示用）。
 *
 * 输出**只有一个知识点：档位名**。有效档位就是客户端选择器里的那几个：
 *   off / minimal / low / medium / high / xhigh / max（以及 GLM 的 on / none）
 *
 * 数据来源按优先级：
 * - Anthropic 形：thinking: {type:"enabled", effort|level} → 档位名；
 *   经内部往返的 body 读 x_anthropic_thinking 承载字段。
 * - ZCode CLI：output_config.effort（high/max…）→ 档位名。
 * - OpenAI 形 GLM 风格：thinking: {type:"enabled"} → "on"；disabled/off → "off"。
 * - OpenAI o 系风格：reasoning_effort / thinking_level 字符串原样。
 *
 * ── budget_tokens 为什么不显示 ──────────────────────────────
 * `budget_tokens` 是 Anthropic 协议里的**思考预算**（能用多少 token），
 * 不是档位。网关日志里 99% 的请求都带档位名（effort / reasoning_effort），
 * 客户端界面上也只有档位选择器 —— 把 token 数塞进「思考强度」列，
 * 等于在档位列表里凭空造出 "16k"、"2k" 这种从来不存在的东西。
 * 因此预算只用来**在缺少档位名时反推档位**（见 budgetToLevel），
 * 绝不直接显示。
 */
export function thinkingLabel(body) {
  if (!body || typeof body !== "object") return null;
  const t = body.x_anthropic_thinking && typeof body.x_anthropic_thinking === "object"
    ? body.x_anthropic_thinking
    : (body.thinking && typeof body.thinking === "object" ? body.thinking : null);

  // 档位名按「显式声明优先」的顺序收集，第一个命中的就是答案。
  let effortLevel = "";
  let budgetLevel = "";
  let enabledWithoutLevel = false;
  if (t) {
    const on = t.type === "enabled" || t.enabled === true;
    if (!on && (t.type === "disabled" || t.type === "off" || t.enabled === false)) return "off";
    if (on) {
      enabledWithoutLevel = true;
      // GLM 新协议可能把等级放 thinking.effort / thinking.level
      effortLevel = String(t.effort ?? t.level ?? "").trim();
      budgetLevel = budgetToLevel(Number(t.budget_tokens));
    }
  }
  const cfg = body.output_config && typeof body.output_config === "object" ? body.output_config : null;
  if (!effortLevel && cfg && typeof cfg.effort === "string") {
    effortLevel = cfg.effort.trim();
  }
  if (!effortLevel) {
    const raw = body.thinking_level ?? body.reasoning_effort;
    if (typeof raw === "string") effortLevel = raw.trim();
  }

  if (effortLevel) {
    const label = normalizeLevel(effortLevel);
    // 档位名和预算反推结果不一致时以显式档位为准（预算是给模型的额度，不是强度声明）
    return label || null;
  }
  if (budgetLevel) return budgetLevel;
  if (enabledWithoutLevel) return "on";
  return null;
}

/** 合法档位白名单（与客户端思考强度选择器一致）。 */
const KNOWN_LEVELS = new Set(["off", "none", "minimal", "low", "medium", "high", "xhigh", "max", "on"]);

/** 档位名归一：去空白、限长、小写比对白名单；认不出来就原样保留（不丢用户真实声明）。 */
function normalizeLevel(raw) {
  const value = String(raw || "").trim().slice(0, 16);
  if (!value) return "";
  return KNOWN_LEVELS.has(value.toLowerCase()) ? value.toLowerCase() : value;
}

/**
 * 思考预算 → 档位名（仅在**完全没有**档位名时作为兜底）。
 *
 * 客户端选「Max」时实际发的是 `thinking.budget_tokens = 16384` 且不带 effort
 * （协议层 protocol/anthropic.js 会原样保留 thinking 对象），所以这个表必须
 * 按真实编码标定：16384 就是 max，不能因为「觉得 max 应该更大」就抬到 24000
 * —— 那样选 Max 的请求会被显示成 high（真实踩过）。
 *
 * 阈值与档位选择器一一对应：
 *   minimal < 1k、low 1k–4k、medium 4k–8k、high 8k–16k、max ≥ 16k
 */
function budgetToLevel(budget) {
  if (!Number.isFinite(budget) || budget <= 0) return "";
  if (budget >= 16000) return "max";
  if (budget >= 8000) return "high";
  if (budget >= 4000) return "medium";
  if (budget >= 1000) return "low";
  return "minimal";
}

export async function appendRequest(entry) {
  try {
    await ensureDir();
    const record = sanitize({
      ts: new Date().toISOString(),
      ...entry,
    });
    await fs.appendFile(shardFileFor(record.ts), `${JSON.stringify(record)}\n`, "utf8");
    // 顺带记进按日聚合：明细按 30 天淘汰，而热力图要 365 天历史。
    // 两者寿命必须解耦（见 daily-stats.js 模块头），所以这里显式累加一次。
    // 统计是旁路，失败不该让业务路径变脆 —— 单独 catch 掉。
    const status = Number(record.status);
    if (Number.isFinite(status) && status >= 200) {
      const { recordDaily } = await import("./daily-stats.js");
      await recordDaily({
        ts: record.ts,
        status,
        success: status >= 200 && status < 300,
        family: record.family,
        provider: record.provider,
        model: record.model,
        promptTokens: record.promptTokens,
        completionTokens: record.completionTokens,
        totalTokens: record.totalTokens,
        cachedTokens: record.cachedTokens,
      }).catch(() => {});

      /**
       * 积分统计的 **token 兜底**采集（2026-11-20）。
       *
       * 只给「没有积分口径」的渠道用：它们在额度页只报百分比或什么都不报，
       * 快照差分算不出积分。这里按每次请求的 token 累加，读取侧把它放进
       * **独立的 token 组**（不是积分组），页面上单位如实标「tokens」。
       *
       * ★ 没有「按倍率换算成积分」这一步：本项目没有可信的 tokens→积分 汇率
       *   （各渠道的 rateMultiplier 是相对价，不是积分汇率）。硬换算出来的
       *   数字看着像积分、实际无法与上游面板对账，比不做更糟。
       *
       * 有积分口径的渠道也会走到这里（写路径上无法可靠区分渠道类型），
       * 但读取侧 `familySpend()` 的优先级是「快照 > token」且两者**不相加**，
       * 所以多记一份 tokens 不会让数字虚高，只在没有快照的日期当兜底。
       */
      const tokensForCredit = Number(record.totalTokens)
        || (Number(record.promptTokens) || 0) + (Number(record.completionTokens) || 0);
      if (record.family && tokensForCredit > 0) {
        const { recordCreditTokens } = await import("../store/credit-daily-store.js");
        await recordCreditTokens(record.family, { tokens: tokensForCredit }).catch(() => {});
      }
    }
  } catch {
    // 日志失败不影响请求
  }
  // 顺带清理超期记录（内部有节流，稳态下每小时最多跑一次）。
  // 不阻塞请求，但要登记到 pendingCompacts，便于进程退出/测试收尾时等待 ——
  // 否则清理的临时文件可能落在已被删除的目录里（实测会留下 ENOTEMPTY 残留）。
  scheduleCompact();
}

/** 后台清理：异常吞掉不影响主流程；进行中的 promise 登记以便等待。 */
function scheduleCompact() {
  // 测试环境下不自动跑：清理会重写日志文件，而测试常在 afterEach 里直接
  // rmSync 临时目录，异步清理的临时文件会落在已被删的目录里（ENOTEMPTY）。
  // 测试若需要清理语义，请显式调用 compactRequestLogNow()。
  if (process.env.NODE_ENV === "test") return;
  const promise = compactIfNeeded().catch(() => {});
  pendingCompacts.add(promise);
  promise.finally(() => pendingCompacts.delete(promise));
}

/** 等待所有进行中的后台清理完成（测试收尾与优雅关闭用）。 */
export async function flushRequestLogCompaction() {
  while (pendingCompacts.size > 0) {
    await Promise.allSettled([...pendingCompacts]);
    pendingCompacts.clear();
  }
}

/** 按状态码归类（与前端 statusClass 同口径）。 */
function statusClassOf(status) {
  const n = Number(status);
  if (n >= 200 && n < 300) return "2xx";
  if (n >= 400 && n < 500) return "4xx";
  if (n >= 500) return "5xx";
  return "other";
}

/** 读取并过滤日志（新→旧）。返回匹配行，供分页与统计共用。 */
/**
 * 时间范围过滤支持。
 *
 * 入参是「业务时区的日期」字符串 YYYY-MM-DD（与调度器同一时区约定，
 * 默认 Asia/Shanghai），可选再带 HH:MM。日志里的 ts 是 ISO(UTC)，
 * 因此比较前统一换算到目标时区，避免跨时区算错日界。
 */

/**
 * 时区格式化器缓存。
 *
 * `Intl.DateTimeFormat` 的构造本身很贵（实测每次约 0.1ms 量级）。原实现把它放在
 * `timeKeyInZone` 内部，等于**每一行日志都新建一个格式化器**——3 万行查询就是
 * 3 万次构造，这部分开销甚至超过了读盘与 JSON.parse。按 timeZone 缓存后
 * 每次查询只构造一次（进程存活期间复用）。
 *
 * 注意不能把 formatter 提到模块顶层写死：timeZone 是查询参数，调用方可以传别的时区。
 */
const zoneFormatters = new Map();

function formatterFor(timeZone) {
  let fmt = zoneFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    });
    zoneFormatters.set(timeZone, fmt);
  }
  return fmt;
}

/** 取某时刻在指定时区下的 YYYY-MM-DDTHH:MM（可直接字符串比较）。 */
function timeKeyInZone(isoText, timeZone) {
  const d = new Date(isoText);
  if (Number.isNaN(d.getTime())) return null;
  try {
    const parts = formatterFor(timeZone).formatToParts(d);
    const get = (t) => parts.find((p) => p.type === t)?.value || "00";
    return `${get("year")}-${get("month")}-${get("day")}T${String(Number(get("hour")) % 24).padStart(2, "0")}:${get("minute")}`;
  } catch {
    return d.toISOString().slice(0, 16);
  }
}

/** 规范化用户输入：接受 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM / 带空格的形式。 */
function normalizeBoundary(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const m = raw.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}))?/);
  if (!m) return null;
  return { date: m[1], time: m[2] || null };
}

/**
 * 读取并过滤日志（新→旧）。
 *
 * 逐分片遍历：按时间范围先裁掉不需要的分片，只解析剩下的。
 * 每个分片的解析结果走 `readShard` 的缓存，所以列表与统计**各调一次**
 * 也不会重复解析同一份文件 —— 这是修复「卡」的关键一步。
 *
 * `from`/`to` 只是**粗筛**（按天裁分片，时间范围可能跨时区偏移一天，
 * 所以日期边界上多留一片，见 listShards 的说明）；精确到分钟的过滤仍由
 * 下面的 `timeKeyInZone` 逐行做，语义与改造前完全一致。
 */
async function loadMatched({ family = null, status = null, model = null, statusClass = null, group = null, keyId = null, accountId = null, from = null, to = null, timeZone = "Asia/Shanghai" } = {}) {
  family = normalizeRequestLogProvider(family);
  const fromBound = normalizeBoundary(from);
  const toBound = normalizeBoundary(to);
  // 分片按本地日切，而 from/to 是业务时区的日期，可能差一天 —— 各放宽一天
  const shards = await listShards({
    from: fromBound ? shiftDay(fromBound.date, -1) : null,
    to: toBound ? shiftDay(toBound.date, 1) : null,
  });
  // 从最新分片往旧读；最多读 MAX_READ_LINES 行（够了就不再往前翻）
  //
  // 这里**不能**按「列表只要 N 条」提前收工：调用方要的 `total` 是**匹配总数**，
  // 它同时驱动分页控件与「共 N 条」文案。提前收工会让 total 变成「读到的条数」，
  // 分页立刻算错。真要省，只能省 JSON.parse（按行计数），而实测解析本身就是
  // 主要开销，收益不成正比 —— 不如把预算花在缓存上（见 SHARD_CACHE_MAX_ROWS），
  // 首次解析之后整个数据集都在内存里，重复查询是毫秒级。
  const bucket = [];
  for (let s = shards.length - 1; s >= 0; s--) {
    const rows = await readShard(shards[s].path);
    for (let i = rows.length - 1; i >= 0; i--) bucket.push(rows[i]);
    if (MAX_READ_LINES > 0 && bucket.length >= MAX_READ_LINES) break;
  }
  const slice = MAX_READ_LINES > 0 ? bucket.slice(0, MAX_READ_LINES) : bucket;
  const matched = [];
  for (let i = 0; i < slice.length; i++) {
    const row = slice[i];
    // family 筛选同时兼容三种形态：
    //   · family id（`loomy`）—— 面板 tab 用
    //   · provider id（`codebuddy-cn`）—— 渠道饼图扇区用
    //   · `custom:<渠道名>` —— 自定义渠道拆分后的 key（见 listLoggedFamilies）
    // 最后一种必须按 channelName 精确比，否则所有自定义渠道会混成一条。
    if (family) {
      if (family.startsWith("custom:")) {
        const want = family.slice(7);
        if (row.family !== "custom" || String(row.channelName || "").trim() !== want) continue;
      } else if (row.family !== family && row.provider !== family) {
        continue;
      }
    }
    if (status && String(row.status) !== String(status)) continue;
    if (statusClass && statusClassOf(row.status) !== statusClass) continue;
    if (group) {
      if (group === "unknown") {
        if (row.groupName) continue;
      } else if (row.groupName !== group) continue;
    }
    if (keyId && String(row.apiKeyId || "unknown") !== keyId) continue;
    // 账号维度筛选（账号页「查询」弹窗用）：row.accountId 由入站编排层记录
    if (accountId && String(row.accountId || "") !== String(accountId)) continue;
    if (model && !String(row.model || "").toLowerCase().includes(String(model).toLowerCase())) continue;
    // 时间范围：按目标时区换算后比较；只给日期时，from 取当天 00:00、to 取当天 23:59
    if (fromBound || toBound) {
      const key = timeKeyInZone(row.ts, timeZone);
      if (!key) continue;
      const day = key.slice(0, 10);
      const hhmm = key.slice(11);
      if (fromBound) {
        const bound = fromBound.time || "00:00";
        if (fromBound.time ? key < `${fromBound.date}T${bound}` : day < fromBound.date) continue;
      }
      if (toBound) {
        const bound = toBound.time || "23:59";
        if (toBound.time ? key > `${toBound.date}T${bound}` : day > toBound.date) continue;
      }
    }
    matched.push(row);
  }
  return matched;
}

export async function readRequests({ limit = 100, offset = 0, family = null, status = null, model = null, statusClass = null, group = null, keyId = null, accountId = null, from = null, to = null } = {}) {
  const matched = await loadMatched({ family, status, model, statusClass, group, keyId, accountId, from, to });
  return {
    rows: matched.slice(offset, offset + limit),
    total: matched.length,
  };
}

/**
 * 某账号最近一次**成功**调用（2xx）的时刻 —— N3 顺延估算到期用。
 *
 * ── 数据来源核对的结论（N3 第 1 条要求）─────────────────────
 * 账号上现成的「时间戳」都不够可靠：
 *   · `lastUsage` 只在**额度查询成功**时写（accounts-service.js:568），
 *     一周不查额度就一直是旧值；而且它记的是「查额度」不是「聊天成功」；
 *   · `lastProbe` 是面板探针（拉 /models），同样不是「该账号真的出过请求」；
 *   · `lastTasks` 是签到/任务，同理。
 * 唯一**按账号**逐次记录「上游是否成功」的数据是请求日志（request-log-*.jsonl，
 * `accountId` + `status` + `ts`）。因此以它为准。
 *
 * 只读最近 `days` 天的分片（默认 30 天，与日志保留期一致），从新往旧找第一条
 * 命中的 2xx，找到即返回（不必读完整个文件）。日志不存在 / 读失败 → null。
 *
 * ── 扫描顺序：**先查缓存，再决定要不要读文件**（复审 P1）─────────
 *   ① 分片级：按文件名日期跳过 `days` 天以前的分片（扫描顺序新→旧，遇到太旧的
 *      直接 break，后面的只会更旧）；
 *   ② rows 缓存命中 → 直接扫内存，**不读文件**；
 *   ③ 账号索引已证明「这片不含该账号」→ 直接跳过，**不读文件**；
 *   ④ 只有以上都不成立才 `readFile` 一次：那份文本同时用于子串判断与解析
 *      （`readShard(path, text)`），不重复读。
 *
 * ★ ②③④ 的顺序踩过一次坑（复审 P1 实测）：早期实现是「无条件 readFile 做
 *   子串预筛，然后交给 readShard」，于是**缓存命中也要重读整个分片文件** ——
 *   热重扫从 15ms 退化到 286ms（约 20 倍），8 账号全 miss 从 694ms 到 2206ms。
 *   冷扫的收益（600→255ms）掩盖不了热路径的退化。现在 stat + 两个缓存查在前：
 *   热路径只在内存里查（不碰 I/O），冷路径仍保留子串预筛的收益。
 *
 * @param {string} accountId
 * @param {{ days?: number }} [options]
 * @returns {Promise<{ atMs: number, ts: string } | null>}
 */
export async function latestSuccessfulCallAt(accountId, { days = 30 } = {}) {
  const id = String(accountId || "").trim();
  if (!id) return null;
  const all = await listShards();
  // 从最新分片往旧读；days 天以前的分片不看（值一定更旧，不可能更近）
  const cutoffDay = localDayKey(Date.now() - Math.max(1, Number(days) || 30) * 86_400_000);
  // 行级子串预筛用的 needle：JSON 里 accountId 一定是 `"accountId":"<id>"` 形态，
  // 直接匹配 `"<id>"` 即可（id 是账号主键，不会出现在别的字段里）。
  const needle = `"${id}"`;
  for (let s = all.length - 1; s >= 0; s--) {
    const shard = all[s];
    if (shard.day && shard.day < cutoffDay) break;
    // ① 先 stat + 查两个缓存：
    //    · rows 缓存命中 → 直接扫内存，**完全不读文件**
    //    · 索引已证明「这片不含该账号」→ 直接跳过该片，同样不读文件
    let stat;
    try {
      stat = await fs.stat(shard.path);
    } catch {
      continue;
    }
    let rows = cacheGet(shard.path, stat);
    if (rows) {
      // 已在行缓存：直接扫内存，不碰 I/O
    } else {
      // 索引先回答「这片里有没有我」：已确认不含 → 零 I/O 跳过（热路径的关键）
      if (indexHasAccount(shard.path, stat, id) === false) continue;
      // ② 未命中才读一次原文（子串预筛与解析共用这一份文本，只读一次文件）
      let raw;
      try {
        raw = await fs.readFile(shard.path, "utf8");
        shardFileReadCount += 1;
      } catch {
        continue;
      }
      const hasNeedle = raw.includes(needle);
      if (hasNeedle) {
        // 命中：顺手建该片的 accountId 全集（其它账号对本片也免读），再解析
        const ids = accountIdsInRaw(raw);
        if (ids) indexRecordPositive(shard.path, stat, ids);
        rows = await readShard(shard.path, raw);
      } else {
        // 不含该账号：记一条「这片不含我」，同一账号下次零 I/O；
        // 若同一片已被 ≥2 个账号问过，则建全集（此后所有账号都零 I/O）。
        const entry = indexRecordMiss(shard.path, stat, id);
        if (indexWantsFullSet(entry)) {
          const ids = accountIdsInRaw(raw);
          if (ids) indexRecordPositive(shard.path, stat, ids);
        }
        continue;
      }
    }
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (String(row.accountId || "") !== id) continue;
      const status = Number(row.status);
      if (!Number.isFinite(status) || status < 200 || status >= 300) continue;
      const atMs = Date.parse(String(row.ts || ""));
      if (!Number.isFinite(atMs)) continue;
      return { atMs, ts: String(row.ts) };
    }
  }
  return null;
}

/**
 * 用量统计：对当前过滤条件命中的全部记录做聚合（不受分页影响）。
 * 输出总量（请求数/成功数/tokens）、按 API Key、按渠道、按分组、按模型四张表。
 */
/**
 * 模型统计键：把同一模型的多种写法收敛成一个。
 *
 * ── 为什么必须归一 ──────────────────────────────────────────
 * 同一个模型会以四五种写法进日志，实测样本：
 *     deepseek-v4.1-flash:1017      ← 自定义渠道带套餐后缀
 *     deepseek-v4.1-flash
 *     DeepSeek-V4.1-Flash           ← 大小写不同
 *     sn-deepseek-v4-1-flash        ← 渠道前缀 + 用 - 代替 .
 * 不归一的话饼图会把这个模型拆成四块，每块都很小，看起来像「用量很分散」，
 * 而真相是「一个模型占了绝大部分」。上游实测 * 归组（`model_stat_key`）；我方日志没有记上游真名，只能对显示名做等价归一。
 *
 * ── 归的是什么、不归什么 ────────────────────────────────────
 * 只处理**确定等价**的差异：大小写、分隔符、渠道前缀、套餐后缀。
 * 不猜语义相近（`deepseek-v4-flash` 与 `deepseek-v4.1-flash` 是两个模型，
 * 版本号不同，合了就是错数据）。
 *
 * 返回规范名（用于展示与归组）：全小写、`-` 替代 `.`、去后缀。
 */
export function modelStatKey(model) {
  const raw = String(model || "").trim();
  if (!raw) return "unknown";

  let key = raw.toLowerCase();

  // ① 去自定义渠道的套餐后缀：`deepseek-v4.1-flash:1017` → `deepseek-v4.1-flash`
  //    自定义渠道的调用格式是 custom/<id>/<model>:<suffix>，冒号后是渠道内部编号
  const colon = key.lastIndexOf(":");
  if (colon > 0) key = key.slice(0, colon);

  // ② 去已知的渠道前缀（这些是分组名/中继名，不是模型名的一部分）
  //    只剥一层，且剥完必须还有内容，避免把模型名本身削没
  for (const prefix of ["sn-", "hf-", "yx-"]) {
    if (key.startsWith(prefix) && key.length > prefix.length + 2) {
      key = key.slice(prefix.length);
      break;
    }
  }

  // ③ 分隔符统一：`.` 与 `-` 视为等价（deepseek-v4.1 与 deepseek-v4-1 是同一模型）
  key = key.replace(/\./g, "-");

  // ④ 折叠重复分隔符
  key = key.replace(/-+/g, "-").replace(/^-|-$/g, "");

  return key || "unknown";
}

/**
 * 从一组模型名里为归一后的键挑一个「好看的展示名」。
 *
 * 规则：优先选**首字母大写的原名**（如 `DeepSeek-V4.1-Flash` 比全小写更接近
 * 用户认知），其次选最短的那个。这只是展示层的偏好，不影响归组结果。
 */
function pickDisplayName(names) {
  if (names.length === 0) return "";
  const scored = [...names].sort((a, b) => {
    const aUpper = /[A-Z]/.test(a) ? 1 : 0;
    const bUpper = /[A-Z]/.test(b) ? 1 : 0;
    if (aUpper !== bUpper) return bUpper - aUpper;
    // 同等「好看」时选短的：`glm-5.3-flash` 比 `glm-5.3-flash:1` 更适合展示
    return a.length - b.length;
  });
  return scored[0];
}

/**
 * 输出速度的守卫与累加器（task-13 批 2）。
 *
 * ── 口径 ────────────────────────────────────────────────
 * 生成速度 = completionTokens / (latencyMs - ttfbMs) × 1000，单位 tok/s。
 * **必须减掉首字节等待**：首字节是「等上游开始吐字」的时间，不产出 token。
 * 实测（生产 500 条）最极端一例 deepseek-v4.1-flash：
 *   lat=6714 ttfb=5727 out=121
 *   排除首字节 122.59 tok/s，含首字节 18.02 tok/s —— 差 6.8 倍。
 * 两种口径的全量平均差 51%（模拟 12 条样本），所以只能取排除首字节的那种。
 *
 * ── 五道守卫（缺一条就会算出荒谬值）──────────────────────
 *   ① completionTokens 缺失（上游不报 usage）→ 不计入
 *      （生产 20 万条里 1351 条，占 0.68%）
 *   ② latencyMs / ttfbMs 缺失 → 不计入
 *   ③ latencyMs <= ttfbMs（样本异常，首字节比总耗时还长）→ 不计入
 *      若不过滤会算出负速度（实测 ttfb 超 latency 100ms 时得 -1000 tok/s）
 *   ④ 生成时长 < 50ms（首包抖动主导）→ 不计入
 *      实测 out=5 / gen=10ms → 500 tok/s，虚高十倍
 *   ⑤ 算出的速度 > 500 t/s（上游一次性吐完）→ 不计入，走总体吞吐回退
 *      详见下方 SPEED_MAX_PLAUSIBLE 的注释
 *
 * ── 为什么聚合用加权平均而不是算术平均 ───────────────────
 * 算术平均会让「一次 1 token 的极短请求」和「一次 1 万 token 的长请求」等权，
 * 而用户问「这个渠道多快」问的是「整体产出速率」。
 * 实测构造 1 tok/100ms 与 10000 tok/10000ms 两条：
 *   算术平均 = (10 + 1000)/2 = 505 tok/s
 *   加权平均 = 10001/10100×1000 = 990 tok/s  ← 差近 2 倍
 * 所以这里累加「总 completionTokens」与「总 genMs」，最后一次性相除。
 */
const SPEED_MIN_GEN_MS = 50;
/**
 * 速度物理上限：超过就判为「上游一次性吐完」，退回总体吞吐。
 *
 * ── 为什么加（2026-11-18，用户报「速度有时候显示 7000 t/s」）
 *   取样：`GET /api/logs?limit=200&offset=0`（生产网关，2026-11-18 05:36 前后
 *   的最近 200 条记录）。复算方式：对每条取 ct/(lat-ttfb)*1000。
 *   该批次里 gen >= 50ms 的样本，有 49 条算出 > 500 t/s，最高 21278。
 *   （这两个数是**当时那 200 条的分布**，不是长期统计；要复核请用同一份
 *   日志重跑上面的公式。）
 *
 *   逐条查原始数据后确认不是脏数据，而是口径失效：
 *     out=227 lat=5205 ttfb=5109 gen=96 → 2364 t/s
 *     promptTokens=783577 cachedTokens=783488（缓存命中 99.99%）
 *   ⚠ 这条样本与用户截图里那行（2364.6 t/s）逐字吻合；另一条
 *     out=1298 lat=4907 ttfb=4846 复算得 21278.7，与上面的「最高」一致。
 *   ttfb 那 5.1 秒几乎全花在 78 万 token 的 prefill 上，上游随后把 227 个
 *   token 一次性塞进少数 chunk 发完（96ms）。ct/(lat-ttfb) 于是测的是
 *   「最后一个 chunk 的到达间隔」，不是逐 token 生成速率。
 *   按输出量分桶统计虚高比例相近 → 判据只能是「值在物理上不可能」。
 *
 *   主流服务单流稳态 20~150 t/s，本地小模型极限约 300；500 以上基本都是
 *   一次吐完。这类样本退回总体吞吐（ct/lat），偏低但相对快慢仍可比。
 *
 * ── 已知边界（2026-11-18 审查提出）
 *   回退口径本身**没有上限**。若将来接入真的能跑 500~2000 t/s 的渠道
 *   （Cerebras / Groq 这类），它们会整体被判成「一次性吐完」而降级到总体吞吐，
 *   数值仍然诚实（带 ~ 标记），只是不再反映该渠道的真实优势。
 *   届时需要按渠道配置白名单，而不是继续抬高全局阈值。
 *
 * ⚠ 前端 web/js/pages-v2/logs.js 的 genMsOf 必须与此保持一致。
 */
const SPEED_MAX_PLAUSIBLE = 500;

/** 单条记录的可计算性判定：返回 genMs 或 null。前后端必须用同一套判定。 */
export function generationMs(row) {
  const ct = Number(row?.completionTokens);
  const lat = Number(row?.latencyMs);
  const ttfb = Number(row?.ttfbMs);
  if (!Number.isFinite(ct) || ct <= 0) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(ttfb)) return null;
  const gen = lat - ttfb;
  if (!Number.isFinite(gen) || gen <= 0 || gen < SPEED_MIN_GEN_MS) return null;
  // 物理上限：一次性吐完的样本走回退口径
  if ((ct / gen) * 1000 > SPEED_MAX_PLAUSIBLE) return null;
  return gen;
}

/** 速度累加器：只存「分子和分母」，最后再除，天然就是加权平均。 */
function newSpeedAcc() {
  // 两套分母分开累计：
  //   genMs  —— 纯生成段（首选口径，跨行加权平均）
  //   latMs  —— 总耗时（回退口径，仅当这一组**没有任何**生成段样本时才用）
  // 混在一起累加会让同一组里两种含义的数字相加，得出既不等于生成速度、
  // 也不等于总体吞吐的第三个值。
  return { tokens: 0, genMs: 0, samples: 0, latTokens: 0, latMs: 0, latSamples: 0 };
}
function addSpeed(acc, row) {
  const gen = generationMs(row);
  if (gen != null) {
    acc.tokens += Number(row.completionTokens);
    acc.genMs += gen;
    acc.samples++;
    return;
  }
  // 回退样本：上游一次性吐完整段（ttfb≈lat），生成段算不出来。
  // 生产实测 AutoClaw（智谱 GLM）47 次里 36 次属于这一类 —— 不收进来，
  // 该渠道的汇总速度就永远是空（用户报「AutoClaw 调用记录里没有速度」）。
  const ct = Number(row?.completionTokens);
  const lat = Number(row?.latencyMs);
  if (!Number.isFinite(ct) || ct <= 0) return;
  if (!Number.isFinite(lat) || lat <= 0) return;
  acc.latTokens += ct;
  acc.latMs += lat;
  acc.latSamples++;
}
function finishSpeed(acc) {
  if (acc.samples && acc.genMs) {
    // 保留 2 位小数；genMs 已在守卫里确保 > 0
    return { tokensPerSec: Math.round(acc.tokens / acc.genMs * 1000 * 100) / 100, speedSamples: acc.samples };
  }
  // 这一组完全没有生成段样本 → 用总体吞吐（含首包等待）。
  // 口径只在组内统一，不与「有生成段样本」的组做算术混合。
  if (acc.latSamples && acc.latMs) {
    return {
      tokensPerSec: Math.round(acc.latTokens / acc.latMs * 1000 * 100) / 100,
      speedSamples: acc.latSamples,
      speedFallback: true,
    };
  }
  return { tokensPerSec: null, speedSamples: 0 };
}

/**
 * 对一组请求记录算加权速度（测试与运维脚本用的组合入口）。
 * 等价于 newSpeedAcc → 逐行 addSpeed → finishSpeed。
 */
export function aggregateSpeed(rows) {
  const acc = newSpeedAcc();
  for (const row of rows || []) addSpeed(acc, row);
  return finishSpeed(acc);
}

export async function summarizeRequests({ family = null, status = null, model = null, statusClass = null, group = null, keyId = null, accountId = null, from = null, to = null } = {}) {
  // 统计与列表共用同一套过滤条件（含时间范围），保证「列表看到的」与「汇总算的」是同一批记录
  const matched = await loadMatched({ family, status, model, statusClass, group, keyId, accountId, from, to });
  const totals = {
    requests: 0,
    success: 0,
    failed: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    cacheHitRate: null,
  };
  const totalsSpeed = newSpeedAcc();
  const byKey = new Map();
  const byProvider = new Map();
  const byGroup = new Map();
  const byModel = new Map();

  const newTally = () => ({
    requests: 0,
    success: 0,
    failed: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    cacheHitRate: null,
    // 速度不是简单累加点：存分子（tokens）/ 分母（genMs）/ 样本数，
    // 由 finishSpeed() 统一算出加权平均。不放进 tally 对象本身，
    // 避免它被 spread 到响应里变成三个多余字段。
    speed: newSpeedAcc(),
  });

  for (const row of matched) {
    const ok = statusClassOf(row.status) === "2xx";
    const prompt = Number(row.promptTokens) || 0;
    const completion = Number(row.completionTokens) || 0;
    const cached = Number(row.cachedTokens) || 0;
    const cacheCreation = Number(row.cacheCreationTokens) || 0;
    totals.requests++;
    totals.success += ok ? 1 : 0;
    totals.failed += ok ? 0 : 1;
    totals.promptTokens += prompt;
    totals.completionTokens += completion;
    totals.cachedTokens += cached;
    totals.cacheCreationTokens += cacheCreation;
    addSpeed(totalsSpeed, row);

    // 调用方 key：id 缺失时归到「未知/未鉴权」
    const keyId = row.apiKeyId || "unknown";
    if (!byKey.has(keyId)) byKey.set(keyId, { keyId, keyName: row.apiKeyName || (keyId === "unknown" ? "未识别" : keyId), ...newTally() });
    const keyTally = byKey.get(keyId);
    keyTally.requests++;
    keyTally.success += ok ? 1 : 0;
    keyTally.failed += ok ? 0 : 1;
    keyTally.promptTokens += prompt;
    keyTally.completionTokens += completion;
    keyTally.cachedTokens += cached;
    keyTally.cacheCreationTokens += cacheCreation;
    addSpeed(keyTally.speed, row);
    if (row.apiKeyName && !keyTally.keyName) keyTally.keyName = row.apiKeyName;

    // 渠道：优先 provider，其次分组名，最后直连/未知。
    // channelName 是自定义渠道的用户名（`ch-<hash>` 对用户没意义）：
    // 每个自定义渠道 provider id 不同，饼图按名字拆开后点扇区才能对上。
    const providerKey = row.provider || (row.groupName ? `group:${row.groupName}` : "unknown");
    if (!byProvider.has(providerKey)) byProvider.set(providerKey, { provider: providerKey, channelName: row.channelName || null, ...newTally() });
    const provTally = byProvider.get(providerKey);
    if (!provTally.channelName && row.channelName) provTally.channelName = row.channelName;
    provTally.requests++;
    provTally.success += ok ? 1 : 0;
    provTally.failed += ok ? 0 : 1;
    provTally.promptTokens += prompt;
    provTally.completionTokens += completion;
    provTally.cachedTokens += cached;
    provTally.cacheCreationTokens += cacheCreation;
    addSpeed(provTally.speed, row);

    // 模型：按归一后的键归组（同一模型的多种写法合成一行），
    // 展示名另挑一个「好看的」原始写法，见 modelStatKey 的说明
    const modelKey = modelStatKey(row.model);
    if (!byModel.has(modelKey)) {
      byModel.set(modelKey, { model: modelKey, rawNames: [], ...newTally() });
    }
    const modelTally = byModel.get(modelKey);
    if (row.model && !modelTally.rawNames.includes(row.model)) modelTally.rawNames.push(row.model);
    modelTally.requests++;
    modelTally.success += ok ? 1 : 0;
    modelTally.failed += ok ? 0 : 1;
    modelTally.promptTokens += prompt;
    modelTally.completionTokens += completion;
    modelTally.cachedTokens += cached;
    modelTally.cacheCreationTokens += cacheCreation;
    addSpeed(modelTally.speed, row);

    // 分组：模型太多太杂，用量按调用分组看才有数。没走分组的请求归「未分组」。
    const groupKey = row.groupName || "unknown";
    if (!byGroup.has(groupKey)) byGroup.set(groupKey, { group: row.groupName || null, ...newTally() });
    const groupTally = byGroup.get(groupKey);
    groupTally.requests++;
    groupTally.success += ok ? 1 : 0;
    groupTally.failed += ok ? 0 : 1;
    groupTally.promptTokens += prompt;
    groupTally.completionTokens += completion;
    groupTally.cachedTokens += cached;
    groupTally.cacheCreationTokens += cacheCreation;
    addSpeed(groupTally.speed, row);
  }

  totals.totalTokens = totals.promptTokens + totals.completionTokens;
  totals.cacheHitRate = cacheHitRate(totals.promptTokens, totals.cachedTokens);
  Object.assign(totals, finishSpeed(totalsSpeed));
  const finish = (map) =>
    [...map.values()]
      .map((tally) => {
        const { rawNames, ...rest } = tally;
        // 模型维度：用最好看的原始写法做展示名，同时把等价写法一并带出去
        // （前端 tooltip 里可以说明「它其实还叫过哪些名字」）
        const display = rawNames && rawNames.length
          ? { label: pickDisplayName(rawNames), aliases: rawNames.filter((n) => n !== pickDisplayName(rawNames)) }
          : {};
        // speed 是累加器对象，不直接暴露；换成两个可读字段
        const { speed, ...fields } = rest;
        return {
          ...fields,
          ...display,
          totalTokens: tally.promptTokens + tally.completionTokens,
          cacheHitRate: cacheHitRate(tally.promptTokens, tally.cachedTokens),
          ...finishSpeed(speed || newSpeedAcc()),
        };
      })
      .sort((a, b) => b.requests - a.requests);

  return {
    totals,
    byKey: finish(byKey),
    byProvider: finish(byProvider),
    byGroup: finish(byGroup),
    byModel: finish(byModel),
    // samples 帮助前端说明「token 缺失」：部分上游（如 loomy）SSE 不带 usage
    recordsWithoutUsage: matched.filter((row) => row.promptTokens == null && row.completionTokens == null).length,
    // 有 usage 但确实没有缓存命中（用于区分「没缓存」与「上游不报缓存」）
    recordsWithCache: matched.filter((row) => Number(row.cachedTokens) > 0).length,
  };
}

/**
 * 日志中出现过的渠道（family）清单，按请求数降序。
 * 前端用它动态渲染渠道筛选标签——写死的标签列表会漏掉新增渠道（catpaw 等）。
 * 不受当前筛选条件影响（否则切到某渠道后就看不到其它渠道可选）。
 *
 * 已隐藏的 family（catalog 里 hidden: true，如 CatPaw）不返回：
 * 这些渠道的历史日志仍在，动态列表会把它们重新暴露出来。
 * 隐藏定义只保留在 catalog 一处，这里直接引用，避免前后端各自维护一份名单。
 */
/**
 * 日志中出现过的渠道（family）清单，按请求数降序。
 * 前端用它动态渲染渠道筛选标签——写死的标签列表会漏掉新增渠道（catpaw 等）。
 * 不受当前筛选条件影响（否则切到某渠道后就看不到其它渠道可选）。
 *
 * 注意：这里**不再**按 catalog 的 hidden 标记过滤。
 * hidden 是「模型目录里是否对外展示」的语义（渠道未充分测试），
 * 与「调用记录里有没有这条渠道的日志」是两回事。此前把两者混为一谈，
 * 导致 CatPaw / AutoClaw / TeleAgent / DuMate / Cline 明明有调用记录，
 * 却在日志页的渠道筛选里完全看不到，用户无法按这些渠道过滤。
 */
export async function listLoggedFamilies() {
  const matched = await loadMatched({});
  const counts = new Map();
  const labels = new Map();
  for (const row of matched) {
    // 自定义渠道的 family 统一是 "custom"，必须按 channelName 再拆一层，
    // 否则面板筛选栏只有一条「自定义」，看不到具体是哪个渠道。
    // 拆开的 key 形如 `custom:<渠道名>`，与 logs 页的 filterFamilyKey 对齐。
    const base = row.family || "unknown";
    const name = base === "custom" ? String(row.channelName || "").trim() : "";
    const key = name ? `custom:${name}` : base;
    counts.set(key, (counts.get(key) || 0) + 1);
    if (name && !labels.has(key)) labels.set(key, name);
  }
  return [...counts.entries()]
    .map(([family, count]) => ({ family, count, ...(labels.has(family) ? { label: labels.get(family) } : {}) }))
    .sort((a, b) => b.count - a.count);
}

export const REQUEST_LOG_PATH = LOG_FILE;

/**
 * 一次性迁移：把旧的单文件 `request-log.jsonl` 拆成按天分片。
 *
 * ── 为什么需要迁移（而不是一直兼容读取）────────────────────
 * 查询侧已经能同时读旧文件与分片（见 listShards），所以**不迁移也不会丢数据**。
 * 但保留期的实现决定了一件事：整片过期的分片可以**直接删文件**，而旧单文件
 * 里混着多天数据，只能读进来、逐行判、再整体重写一遍 —— 线上那份 18.9MB 的
 * 文件每次清理都要走这条慢路径，而且永远清不掉（新数据还在往里追加）。
 * 拆开之后清理退化成 unlink，代价从「重写 18.9MB」降到「删几个小文件」。
 *
 * ── 安全性 ────────────────────────────────────────────────
 * · 只处理文件确实存在的情况，其余直接返回（幂等，反复调用无副作用）。
 * · 写入用 append（分片可能已有当天数据，不能覆盖）。
 * · 全部写成功之后才重命名旧文件为 `.migrated`，**不删除**：万一拆分有问题，
 *   原始数据还在原地，可人工回滚。重命名而非删除也保证下一次启动不会再跑一遍。
 * · 单条坏行无法解析出日期 → 归入「今天」分片（宁可放错日期，也不丢记录）。
 */
export async function migrateLegacyRequestLog() {
  const dir = gatewayDir();
  const legacy = join(dir, "request-log.jsonl");
  let text;
  try {
    text = await fs.readFile(legacy, "utf8");
  } catch {
    return { migrated: false, reason: "no_legacy_file" };
  }
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) {
    // 空文件：直接归档，省得每次启动都读一遍
    try {
      await fs.rename(legacy, `${legacy}.migrated`);
    } catch {
      /* 归档失败不影响使用 */
    }
    return { migrated: false, reason: "empty" };
  }

  // 按行归组到各自的日期分片
  const byDay = new Map();
  const unparsed = [];
  for (const line of lines) {
    let day = null;
    try {
      const ts = JSON.parse(line).ts;
      const d = new Date(ts);
      if (!Number.isNaN(d.getTime())) day = localDayKey(d);
    } catch {
      day = null;
    }
    if (day) {
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(line);
    } else {
      unparsed.push(line);
    }
  }
  // 解析不出日期的行归入今天，避免丢记录
  if (unparsed.length > 0) {
    const today = localDayKey(new Date());
    if (!byDay.has(today)) byDay.set(today, []);
    byDay.get(today).push(...unparsed);
  }

  let shards = 0;
  let rows = 0;
  try {
    for (const [day, dayLines] of byDay) {
      // append 而不是 write：该分片可能已经有新数据在写，不能覆盖
      await fs.appendFile(join(dir, `request-log-${day}.jsonl`), `${dayLines.join("\n")}\n`, "utf8");
      shards += 1;
      rows += dayLines.length;
    }
  } catch (err) {
    return { migrated: false, reason: "write_failed", error: err.message };
  }

  // 全部落盘后再归档原文件；失败也不影响（下次启动重试，append 会重复但不会丢）
  try {
    await fs.rename(legacy, `${legacy}.migrated`);
  } catch (err) {
    return { migrated: false, reason: "archive_failed", error: err.message, shards, rows };
  }
  cacheDrop(legacy);
  return { migrated: true, shards, rows };
}
