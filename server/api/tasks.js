import { runAllTasks, taskStatus, getTaskSchedule } from "../services/tasks-service.js";

/** GET /api/tasks */
export async function statusHandler() {
  return { ok: true, data: { accounts: await taskStatus() } };
}

/** GET /api/tasks/schedule */
export async function scheduleHandler() {
  return {
    ok: true,
    data: { tasks: await getTaskSchedule(), serverTime: new Date().toISOString() },
  };
}

/** POST /api/tasks/run { accountId?, tasks? } */
export async function runHandler(body) {
  const tasks = Array.isArray(body?.tasks) ? body.tasks : null;
  try {
    const results = await runAllTasks({
      accountId: body?.accountId ? String(body.accountId) : null,
      tasks,
      providers: Array.isArray(body?.providers) ? body.providers.map(String) : null,
    });
    return { ok: true, data: { results } };
  } catch (err) {
    if (err.code === "task_busy") {
      return { status: 409, body: { ok: false, error: { code: "task_busy", message: err.message } } };
    }
    throw err;
  }
}
