import { redact } from "../util/redact.js";
import { readConfig } from "../config/settings-store.js";

/**
 * 进程唯一环形日志缓冲（设计 §7.5 第 7 条）。
 * 统一条目 schema：{ seq, ts, level: "info|warn|error", source, message, meta? }
 * source ∈ gateway | deploy | probe | oauth | api；message 经 redact。
 * 全进程（网关审计 + 部署/probe/OAuth/API 错误）写同一份缓冲。
 *
 * 日志只存在内存，不写 JSONL。容量同时受 2000 条上限和保存时长约束；
 * seq 单调递增，前端用 since=<末条 seq> 建 SSE，重连不重复灌历史。
 */

const MAX = 2000;
const DEFAULT_RETENTION_HOURS = 24;
const PRUNE_INTERVAL_MS = 60_000;
let retentionMs = DEFAULT_RETENTION_HOURS * 60 * 60_000;
let lastPruneAt = 0;
let seqCounter = 0;
const entries = [];
const listeners = new Set();

/** 清理超过保存时长的条目；无法解析时间的条目保留，避免误删。 */
export function pruneSystemLogs(now = Date.now(), force = false) {
  if (retentionMs <= 0) return 0;
  if (!force && now - lastPruneAt < PRUNE_INTERVAL_MS) return 0;
  lastPruneAt = now;
  const cutoff = now - retentionMs;
  const kept = entries.filter((entry) => {
    const at = Date.parse(entry.ts);
    return !Number.isFinite(at) || at >= cutoff;
  });
  const dropped = entries.length - kept.length;
  if (dropped > 0) entries.splice(0, entries.length, ...kept);
  return dropped;
}

export function setSystemLogRetentionHours(hours) {
  const value = Number(hours);
  retentionMs = Number.isFinite(value) && value >= 0 ? value * 60 * 60_000 : DEFAULT_RETENTION_HOURS * 60 * 60_000;
  lastPruneAt = 0;
  pruneSystemLogs(Date.now(), true);
}

export function systemLogRetentionHours() {
  return retentionMs / (60 * 60_000);
}

// 模块加载时恢复设置；保存设置时 settings-service 也会显式调用 setter，立即生效。
readConfig()
  .then((config) => setSystemLogRetentionHours(config.systemLogRetentionHours ?? DEFAULT_RETENTION_HOURS))
  .catch(() => {});
const retentionTimer = setInterval(() => pruneSystemLogs(), PRUNE_INTERVAL_MS);
retentionTimer.unref();

export function log(level, source, message, meta = undefined) {
  pruneSystemLogs();
  const entry = {
    seq: ++seqCounter,
    ts: new Date().toISOString(),
    level,
    source,
    message: redact(String(message || "")),
  };
  if (meta && typeof meta === "object") entry.meta = meta;
  entries.push(entry);
  while (entries.length > MAX) entries.shift();
  // 订阅者抛错不能影响写日志的一方（日志失败不该打断业务）
  for (const fn of listeners) {
    try {
      fn(entry);
    } catch {
      // 单个订阅者异常不影响其它订阅者，也不影响本次 log() 的返回值
    }
  }
  return entry;
}

export const logInfo = (source, message, meta) => log("info", source, message, meta);
export const logWarn = (source, message, meta) => log("warn", source, message, meta);
export const logError = (source, message, meta) => log("error", source, message, meta);

/** GET /api/status 的 recentErrors：level=error 的最近 10 条 */
export function recentErrors(limit = 10) {
  pruneSystemLogs();
  return entries.filter((e) => e.level === "error").slice(-limit);
}

/** 测试断言用：全缓冲只读视图 */
export function snapshot() {
  pruneSystemLogs();
  return [...entries];
}

/** 只取 seq 大于 sinceSeq 的条目（SSE 增量补发用）。 */
export function snapshotSince(sinceSeq = 0) {
  pruneSystemLogs();
  const since = Number(sinceSeq) || 0;
  return entries.filter((entry) => entry.seq > since);
}

/** 当前最大 seq；前端用它作为 since 游标。 */
export function latestSeq() {
  return seqCounter;
}

/** 实时订阅（SSE 推送源）。返回退订函数。 */
export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 测试用清空 */
export function clearForTest() {
  entries.length = 0;
  listeners.clear();
  seqCounter = 0;
  lastPruneAt = 0;
}
