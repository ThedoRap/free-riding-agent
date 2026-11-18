/**
 * 任务计划页（pages-v2，C4 批 4）
 *
 * ── 页面类型：**列表 + 表单型**
 *   判据：
 *     ① 首屏行数 === min(数据量, 结构上限)
 *     ② 批量操作：按序填充 / 统一时间 / 全部开启 / 全部关闭
 *     ③ 启停开关：点一次 → PUT /api/settings + 状态变化
 *     ④ 时间设置：改 HH:MM → 保存 → **body 里是 "HH:MM" 字符串**（不是分钟数）
 *        ★ Lead 说的「断言 body 里是分钟数」与旧实现不符 —— 旧实现存的就是
 *          "HH:MM" 字符串（saveAutoTaskTimes 直接传 el.value）。
 *          实测已确认，本条按实际契约写断言。
 *     ⑤ 单条保存 vs 批量保存的请求数不同（1 vs 1，但 body 里的键数量不同）
 *
 * ── 从 console-pages.js 拆出（原工厂 mode="schedule"）
 *   scheduleSection  L134-223（90 行）
 *   scheduleRow      L108-132（25 行）
 *   scheduleHandlers L520-636（117 行）
 *   toMinutes / fromMinutes → 已在 console-utils.js
 *
 * ── 端点
 *   GET  /api/console?limit=300
 *   PUT  /api/settings              { autoTasks }  或  { autoTaskTimes }
 *   POST /api/tasks/run             { tasks: [key], providers }
 *
 * ── ★ 三个历史口径（旧注释 L489-505）
 *   ① saveAutoTasks 必须基于服务端下发的**原始全表**拼 patch：
 *      normalizeAutoTasks 会整表重建，patch 里没出现的 key 一律置 false
 *      → 直接发 {key: true} 会把其它任务全关掉
 *   ② saveAutoTaskTimes 是**按 key 增量合并**，全表发也安全
 *   ③ 时间输入框不写内联 min-height（否则移动端 44px 规则失效）
 */

import { apiGet, apiPut, apiPost, errorMessage } from "../core/api.js";
import { esc } from "../dom.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { providerTag } from "../ui.js";
import { toMinutes, fromMinutes } from "../console-utils.js";

const AUTO_REFRESH_MS = 15000;

const state = {
  schedule: [],
  autoTasks: {},
  autoTaskTimes: {},
  logs: [],
  loading: true,
  error: null,
  auto: false,
  updatedAt: "",
  saving: false,
};

let container = null;
let bindAbort = null;
let autoTimer = null;

// ════════════════════════════════════════════════════════════
// 行渲染（旧 scheduleRow L108-132）
// ════════════════════════════════════════════════════════════

function scheduleRow(task) {
  return `<tr data-schedule-row="${esc(task.key)}">
    <td>
      <div class="tiny">${esc(task.label)}</div>
      <div class="tiny muted mono">${esc(task.key)}</div>
    </td>
    <td>${(task.providers || []).map((p) => providerTag(p)).join(" ")}</td>
    <td>
      <label class="switch" title="${task.enabled ? "已开启" : "未开启"}">
        <input type="checkbox" data-schedule-enable="${esc(task.key)}" ${task.enabled ? "checked" : ""} aria-label="${esc(task.label)}开关">
        <span class="switch__track"></span>
      </label>
    </td>
    <td>${task.arrivalDriven
      ? `<span class="tiny muted">按上游到家时间自动；失败延后 10 分钟</span>`
      : /* ★ 历史口径③：不写内联 min-height ——
           原内联值 32px 优先级高于任何选择器，让移动端 44px 规则完全失效。 */
        `<input class="input" type="time" data-schedule-time="${esc(task.key)}" value="${esc(task.time)}" aria-label="${esc(task.label)}执行时间" style="width:118px">`}</td>
    <td class="tiny muted mono col-num">${esc(task.lastRun || "—")}</td>
    <td class="col-num">
      <button class="btn btn--sm btn--ghost" type="button" data-schedule-run="${esc(task.key)}" title="立即执行（不受计划时间限制）">${icon("sparkles", 12)} 立即执行</button>
    </td>
  </tr>`;
}

// ════════════════════════════════════════════════════════════
// 视图
// ════════════════════════════════════════════════════════════

function view() {
  if (state.loading && state.schedule.length === 0) {
    return `<div class="page"><div class="card"><div class="card__body">${[0, 1, 2, 3, 4].map(() => `<div class="sk-row"><div class="sk sk--circle"></div><div class="sk sk--line"></div></div>`).join("")}</div></div></div>`;
  }
  if (state.error && state.schedule.length === 0) {
    return `<div class="page">
      <div class="error">
        <div class="error__title">加载失败</div>
        <div class="error__text">${esc(state.error)}</div>
        <button class="btn btn--md btn--primary" type="button" data-act="reload">${icon("refresh", 14)} 重试</button>
      </div>
    </div>`;
  }

  const enabledCount = state.schedule.filter((t) => t.enabled).length;
  const arrivalCount = state.schedule.filter((t) => t.arrivalDriven || t.key === "workbuddyTravel").length;
  const providers = new Set(state.schedule.flatMap((t) => t.providers || []));
  const ranToday = state.schedule.filter((t) => t.lastRun).length;

  const cell = (label, value, sub, tone = "") => `<div class="strip__cell">
    <div class="strip__label">${esc(label)}</div>
    <div class="strip__value ${tone}">${value}</div>
    <div class="strip__sub">${esc(sub)}</div>
  </div>`;

  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">任务计划</h1>
      <p class="page-head__desc">普通任务每天在设定时间执行；猫猫旅行按各账号的上游到家时间自动执行</p>
    </div>
    <div class="page-head__actions">
      <span class="tiny muted">更新于 ${esc(String(state.updatedAt).slice(11, 19) || "—")}</span>
      <button class="btn btn--md btn--ghost" type="button" data-act="reload">${icon("refresh", 13)} 刷新</button>
    </div>
  </header>

  <div class="strip">
    ${cell("任务", String(state.schedule.length), `覆盖 ${providers.size} 个渠道`, "is-primary")}
    ${cell("已开启", String(enabledCount), enabledCount ? `${enabledCount} 个会自动执行` : "未开启任何自动任务", "strip__value--secondary")}
    ${cell("按序执行", String(state.schedule.length - arrivalCount), "按间隔铺开", "strip__value--secondary")}
    ${cell("到家驱动", String(arrivalCount), "触发式", "strip__value--secondary")}
    ${cell("有执行记录", String(ranToday), ranToday ? `${ranToday} 个跑过` : "尚未执行过", "strip__value--secondary")}
  </div>

  <section class="card" data-block="bulk">
    <header class="card__head">
      <div class="card__titles">
        <div class="card__title">批量设置</div>
        <div class="card__desc">一次改完所有任务的时间；也可以直接在下面表格里单独改某一个</div>
      </div>
      <div class="card__actions"><span class="badge num">${enabledCount} / ${state.schedule.length}</span></div>
    </header>
    <div class="card__body">
      <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(260px,1fr))">
        <div class="field-row">
          <div class="field-row__label"><span class="field-row__text">按序填充</span></div>
          <div class="field-row__control">
            <div class="row" style="gap:var(--space-2);align-items:center;flex-wrap:wrap">
              <label class="tiny muted" for="bulk-start">起始</label>
              <input class="input" type="time" id="bulk-start" value="${esc(state.schedule[0]?.time || "00:10")}" aria-label="按序填充的起始时间" style="width:auto">
              <label class="tiny muted" for="bulk-step">间隔</label>
              <input class="input" type="number" id="bulk-step" value="5" min="0" max="180" step="1" aria-label="按序填充的间隔分钟数" style="width:74px">
              <span class="tiny muted">分钟</span>
              <button class="btn btn--sm btn--primary" type="button" data-act="bulk-fill">${icon("clock", 12)} 按顺序铺开</button>
            </div>
          </div>
        </div>
        <div class="field-row">
          <div class="field-row__label"><span class="field-row__text">统一时间</span></div>
          <div class="field-row__control">
            <div class="row" style="gap:var(--space-2);align-items:center;flex-wrap:wrap">
              <label class="tiny muted" for="bulk-same">目标时间</label>
              <input class="input" type="time" id="bulk-same" value="00:10" aria-label="统一设置为该时间">
              <button class="btn btn--sm btn--ghost" type="button" data-act="bulk-same">${icon("check", 12)} 全部设为该时间</button>
            </div>
          </div>
        </div>
        <div class="field-row">
          <div class="field-row__label"><span class="field-row__text">开关</span></div>
          <div class="field-row__control">
            <div class="row" style="gap:var(--space-2)">
              <button class="btn btn--sm btn--ghost" type="button" data-act="bulk-enable">全部开启</button>
              <button class="btn btn--sm btn--ghost" type="button" data-act="bulk-disable">全部关闭</button>
            </div>
          </div>
        </div>
      </div>
      <p class="tiny muted" style="margin-top:var(--space-3)">「按序填充」按上表顺序，从起始时间开始每隔 N 分钟排一个；时间按 TASK_TIMEZONE（默认 Asia/Shanghai）判定。</p>
    </div>
  </section>

  <section class="card" data-block="schedule">
    <header class="card__head">
      <div class="card__titles">
        <div class="card__title">任务计划</div>
        <div class="card__desc">开关与时间改动即时保存。隐藏任务（未在列表中的）保持原有配置不变</div>
      </div>
    </header>
    ${state.schedule.length === 0
      ? `<div class="card__body"><div class="empty">
          <div class="empty__icon" aria-hidden="true">${icon("clock", 22)}</div>
          <div class="empty__title">暂无任务计划</div>
          <div class="empty__text">后端没有可展示的任务定义。</div>
        </div></div>`
      : `<div class="card__body--table">
          <div class="dt-wrap" style="border:0;border-radius:0">
            <table class="dt sch-tbl">
              <thead><tr><th>任务</th><th>目标渠道</th><th>启用</th><th>执行方式 / 每天时间</th><th class="col-num">最近自动执行</th><th class="col-num"></th></tr></thead>
              <tbody>${state.schedule.map(scheduleRow).join("")}</tbody>
            </table>
          </div>
        </div>`}
  </section>
</div>`;
}

function paint() {
  if (container) container.innerHTML = view();
}

// ════════════════════════════════════════════════════════════
// 数据
// ════════════════════════════════════════════════════════════

async function load(silent = false) {
  try {
    const data = await apiGet("/api/console?limit=300");
    state.schedule = data?.schedule || [];
    state.autoTasks = data?.autoTasks || {};
    state.autoTaskTimes = data?.autoTaskTimes || {};
    state.logs = data?.logs || [];
    state.updatedAt = data?.serverTime || new Date().toISOString();
    state.loading = false;
    state.error = null;
  } catch (err) {
    state.loading = false;
    state.error = errorMessage(err);
    if (!silent) toast.error(errorMessage(err));
  }
}

/**
 * ★ 历史口径①：saveAutoTasks 必须基于**服务端原始全表**拼 patch。
 * normalizeAutoTasks 会整表重建 —— patch 里没出现的 key 一律置 false。
 * 直接发 { key: true } 会把其它任务全关掉。
 */
async function saveAutoTasks(patch) {
  const next = { ...(state.autoTasks || {}), ...patch };
  const data = await apiPut("/api/settings", { autoTasks: next });
  state.autoTasks = data?.autoTasks || next;
  await load();
  paint();
  return next;
}

/** ★ 历史口径②：autoTaskTimes 按 key 增量合并，全表发也安全。 */
async function saveAutoTaskTimes(times) {
  const data = await apiPut("/api/settings", { autoTaskTimes: times });
  state.autoTaskTimes = data?.autoTaskTimes || times;
  await load();
  paint();
  return times;
}

function syncAutoTimer() {
  if (autoTimer) clearInterval(autoTimer);
  autoTimer = null;
  if (!state.auto) return;
  autoTimer = setInterval(() => { load(true).then(paint); }, AUTO_REFRESH_MS);
}

// ════════════════════════════════════════════════════════════
// 生命周期
// ════════════════════════════════════════════════════════════

export const meta = {
  title: "任务计划",
  subtitle: "普通任务每天定时执行；猫猫旅行按上游到家时间自动执行",
  eyebrow: "TASKS / SCHEDULE",
};

export async function render(target) {
  container = target;
  state.loading = true;
  paint();

  bindAbort?.abort();
  bindAbort = new AbortController();
  const sig = { signal: bindAbort.signal };

  target.addEventListener("click", async (e) => {
    const el = e.target.closest("[data-act], [data-schedule-run]");
    if (!el) return;
    const act = el.dataset.act;

    if (act === "reload") { state.loading = true; paint(); await load(); paint(); return; }

    // 立即执行
    if (el.dataset.scheduleRun) {
      const key = el.dataset.scheduleRun;
      const task = state.schedule.find((item) => item.key === key);
      if (!task) return;
      el.disabled = true;
      try {
        const data = await apiPost("/api/tasks/run", { tasks: [key], providers: task.providers });
        toast.success(`已执行 ${data?.results?.length || 0} 个账号`);
        await load();
        paint();
      } catch (err) {
        toast.error(errorMessage(err));
      } finally {
        el.disabled = false;
      }
      return;
    }

    // 按序填充
    if (act === "bulk-fill") {
      const start = container.querySelector("#bulk-start")?.value || "00:10";
      const step = Number(container.querySelector("#bulk-step")?.value ?? 5);
      const startMinutes = toMinutes(start);
      if (startMinutes == null) { toast.error("起始时间不合法"); return; }
      if (!Number.isFinite(step) || step < 0) { toast.error("间隔必须是非负整数"); return; }
      const times = {};
      state.schedule.filter((t) => !t.arrivalDriven).forEach((t, i) => {
        times[t.key] = fromMinutes(startMinutes + i * step);
      });
      el.disabled = true;
      try {
        await saveAutoTaskTimes(times);
        toast.success(`已按 ${start} 起每 ${step} 分钟铺开 ${Object.keys(times).length} 个任务`);
      } catch (err) {
        toast.error(errorMessage(err));
      } finally {
        el.disabled = false;
      }
      return;
    }

    // 统一时间
    if (act === "bulk-same") {
      const value = container.querySelector("#bulk-same")?.value;
      if (toMinutes(value) == null) { toast.error("时间不合法"); return; }
      const times = {};
      for (const t of state.schedule) if (!t.arrivalDriven) times[t.key] = value;
      el.disabled = true;
      try {
        await saveAutoTaskTimes(times);
        toast.success(`全部任务已设为 ${value}`);
      } catch (err) {
        toast.error(errorMessage(err));
      } finally {
        el.disabled = false;
      }
      return;
    }

    // 全部开启 / 关闭
    if (act === "bulk-enable" || act === "bulk-disable") {
      const on = act === "bulk-enable";
      const patch = {};
      for (const t of state.schedule) patch[t.key] = on;
      el.disabled = true;
      try {
        await saveAutoTasks(patch);
        toast.success(on ? "已开启全部任务" : "已关闭全部任务");
      } catch (err) {
        toast.error(errorMessage(err));
      } finally {
        el.disabled = false;
      }
      return;
    }
  }, sig);

  target.addEventListener("change", async (e) => {
    // 启停开关
    if (e.target.dataset.scheduleEnable) {
      const el = e.target;
      const key = el.dataset.scheduleEnable;
      try {
        await saveAutoTasks({ [key]: el.checked });
        toast.success(el.checked ? "已开启" : "已关闭");
      } catch (err) {
        el.checked = !el.checked;
        toast.error(errorMessage(err));
      }
      return;
    }
    // 时间设置（★ 存的是 "HH:MM" 字符串，不是分钟数）
    if (e.target.dataset.scheduleTime) {
      const el = e.target;
      const key = el.dataset.scheduleTime;
      const previous = state.autoTaskTimes?.[key];
      try {
        await saveAutoTaskTimes({ [key]: el.value });
        toast.success(`已设为每天 ${el.value}`);
      } catch (err) {
        if (previous) el.value = previous;
        toast.error(errorMessage(err));
      }
    }
  }, sig);

  syncAutoTimer();
  await load();
  paint();
}

export function destroy() {
  if (autoTimer) clearInterval(autoTimer);
  autoTimer = null;
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  container = null;
}
