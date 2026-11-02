import { promises as fs } from "node:fs";
import { join } from "node:path";
import { gatewayDir, ensureDir } from "../store/fs-common.js";
import { redact } from "../util/redact.js";

/**
 * 任务日志：JSONL 追加写，记录定时/手动任务的执行结果。
 * 字段：ts, trigger, accountId, provider, family, label, task, status, message, latencyMs, error。
 * 不记录任何凭据或上游响应正文。
 */

const LOG_FILE = () => join(gatewayDir(), "task-log.jsonl");
const MAX_MESSAGE = 300;
const MAX_READ_LINES = 5000;

function clean(value) {
  return redact(String(value || "")).slice(0, MAX_MESSAGE);
}

function sanitize(entry) {
  return {
    ts: entry.ts || new Date().toISOString(),
    trigger: clean(entry.trigger || "manual"),
    accountId: entry.accountId ? String(entry.accountId).slice(0, 64) : null,
    provider: entry.provider ? String(entry.provider).slice(0, 64) : null,
    family: entry.family ? String(entry.family).slice(0, 64) : null,
    label: entry.label ? clean(entry.label) : "",
    task: entry.task ? String(entry.task).slice(0, 64) : "unknown",
    status: entry.status ? String(entry.status).slice(0, 64) : "unknown",
    message: clean(entry.message),
    latencyMs: Number.isFinite(Number(entry.latencyMs)) ? Number(entry.latencyMs) : null,
    points: Number.isFinite(Number(entry.points)) && Number(entry.points) > 0 ? Number(entry.points) : null,
    error: entry.error ? clean(entry.error) : "",
  };
}

export async function appendTaskLog(entry) {
  try {
    await ensureDir();
    await fs.appendFile(LOG_FILE(), `${JSON.stringify(sanitize(entry))}\n`, "utf8");
  } catch {
    // 日志失败不影响任务本身
  }
}

export async function readTaskLogs({
  limit = 200,
  provider = null,
  status = null,
  task = null,
  trigger = null,
} = {}) {
  let text;
  try {
    text = await fs.readFile(LOG_FILE(), "utf8");
  } catch {
    return [];
  }
  const lines = text.split(/\r?\n/).filter(Boolean).slice(-MAX_READ_LINES);
  const rows = [];
  for (let i = lines.length - 1; i >= 0 && rows.length < limit; i--) {
    let row;
    try {
      row = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (provider && row.provider !== provider) continue;
    if (status && row.status !== status) continue;
    if (task && row.task !== task) continue;
    if (trigger && row.trigger !== trigger) continue;
    rows.push(row);
  }
  return rows;
}

export const TASK_LOG_PATH = LOG_FILE;
