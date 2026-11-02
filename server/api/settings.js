import { getSettings, saveSettings } from "../services/settings-service.js";
import { TASK_DEFINITIONS } from "../services/task-definitions.js";

/**
 * GET /api/settings
 *
 * 附带下发的 `taskDefinitions` 是**只读**的任务目录，供账号页渲染任务勾选列表。
 *
 * ── 为什么由服务端下发，而不是前端自己维护一份 ──────────────
 * 前端原先抄了一份任务列表，于是同一件事有两个数据源，加任务时经常只改一边：
 * 签到任务已经实现了、也进了调度器，但界面上没有那个复选框（用户以为「这个渠道
 * 没任务」）；把手的默认执行时间也会逐渐与后端默认值对不上。
 * 现在前端只按这份目录渲染，`providers` 字段决定「当前渠道显示哪些任务」，
 * 加任务只需改 task-definitions.js 一处。
 */
export async function getHandler() {
  return { ok: true, data: { ...(await getSettings()), taskDefinitions: TASK_DEFINITIONS } };
}

/** PUT /api/settings */
export async function putHandler(body) {
  try {
    const data = await saveSettings(body || {});
    // 响应必须带 taskDefinitions：前端拿到后整包 store.set({settings})，缺了它
    // 账号页的 taskPanel 会因目录为空而消失（用户报「勾选后卡片闪一下就没了」）。
    // GET / PUT 两个口子的形状必须一致。
    return { ok: true, data: { ...data, taskDefinitions: TASK_DEFINITIONS } };
  } catch (err) {
    if (err?.code === "validation_failed") {
      return {
        status: 422,
        body: { ok: false, error: { code: "validation_failed", message: err.message } },
      };
    }
    throw err;
  }
}
