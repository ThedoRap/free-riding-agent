import { join } from "node:path";
import { gatewayDir, readJsonStrict, writeJsonAtomic, withLock } from "./fs-common.js";

/**
 * 定时任务调度状态：记录每个任务 key 最近一次自动执行的本地日期，
 * 防止进程重启后同一天重复签到。
 */

export const SCHEDULER_STATE_FILE = () => join(gatewayDir(), "task-scheduler.json");
const STORAGE_VERSION = 1;

export async function readSchedulerState() {
  const data = await readJsonStrict(SCHEDULER_STATE_FILE());
  const runs = data && typeof data.runs === "object" && data.runs ? data.runs : {};
  return { runs: { ...runs } };
}

export async function markTaskRun(key, date) {
  await withLock("task-scheduler.json", async () => {
    const state = await readSchedulerState();
    state.runs[key] = String(date);
    await writeJsonAtomic(SCHEDULER_STATE_FILE(), {
      version: STORAGE_VERSION,
      runs: state.runs,
    });
  });
}
