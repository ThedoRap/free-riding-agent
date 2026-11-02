import { readTaskLogs } from "../../gateway/task-log.js";
import { snapshot } from "../../gateway/logbuf.js";
import { getTaskSchedule } from "../services/tasks-service.js";
import { readConfig } from "../../config/settings-store.js";

/**
 * GET /api/console?limit=&provider=&status=&task=&trigger=
 *
 * 除任务日志与计划外，还下发**原始配置**（autoTasks / autoTaskTimes）。
 *
 * 为什么必须下发原始配置：保存开关走 PUT /api/settings，而 saveSettings 的
 * normalizeAutoTasks 是「整表重建」——没出现在 patch 里的 key 一律置 false。
 * 前端若拿「当前页展示的任务」拼 patch，隐藏任务（hidden 的任务不进 schedule）
 * 就会被静默关掉。下发原始配置后前端可以整表回传，语义清晰且不丢状态。
 */
export async function consoleHandler(params, ctx, body, req, res, searchParams) {
  const limit = Math.max(1, Math.min(500, Number(searchParams.get("limit")) || 200));
  const [logs, schedule, config] = await Promise.all([
    readTaskLogs({
      limit,
      provider: searchParams.get("provider") || null,
      status: searchParams.get("status") || null,
      task: searchParams.get("task") || null,
      trigger: searchParams.get("trigger") || null,
    }),
    getTaskSchedule(),
    readConfig(),
  ]);
  return {
    ok: true,
    data: {
      logs,
      schedule,
      autoTasks: config.autoTasks || {},
      autoTaskTimes: config.autoTaskTimes || {},
      systemLogs: snapshot().slice(-200).reverse(),
      serverTime: new Date().toISOString(),
    },
  };
}
