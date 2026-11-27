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
  /**
   * ★ 2026-11-23：`auto` 之前是死代码 —— 页面没有勾选框写它，
   *   syncAutoTimer() 永远在第一行 `if (!state.auto) return;` 早退，
   *   于是 AUTO_REFRESH_MS 与整个定时器链路从来没跑过。
   *   本页显示的「最近自动执行」是服务端在别的进程里改的，
   *   停在这个页面上永远看不到变化。现在补上开关（默认开，
   *   与任务日志页的「自动刷新」同名同语义）。
   */
  auto: true,
  updatedAt: "",
  /**
   * 批量设置区的输入（起始时间 / 间隔 / 统一时间）。
   * ★ 原来只活在 DOM 里：任何一次 paint()（保存后、自动刷新、点「立即执行」
   *   回来）都会把用户刚调好的起始时间与间隔重置成默认值。
   *   与 accounts / lab 两页同一个病根：表单即 DOM，paint 即重置。
   */
  bulk: { start: "", step: "5", same: "00:10", mode: "fill" },
  /**
   * 表格每行时间输入的草稿（key → "HH:MM"）。
   *
   * ★ 2026-11-23（审查 P1 的另一半）：行的 `<input type="time">` 原来是纯 DOM 值，
   *   没有任何草稿同步。用户改了 A 行时间、还没失焦就顺手关掉 B 行的开关
   *   （change → saveAutoTasks → paint）→ A 行刚输入的时间被服务端旧值覆盖。
   *   与批量区同一个病根，同一个修法：值先进 state，渲染只读 state。
   */
  rowTimes: {},
};

/** 某行时间输入的显示值：草稿优先于服务端值。 */
function rowTimeOf(task) {
  const draft = state.rowTimes[task.key];
  return draft !== undefined ? draft : task.time;
}

let container = null;
let bindAbort = null;
let autoTimer = null;

// ════════════════════════════════════════════════════════════
// 行渲染（旧 scheduleRow L108-132）
// ════════════════════════════════════════════════════════════

/**
 * 单行任务。
 *
 * ★ UI-3b G1/G3：任务名 13px / 500，任务 id 收成 12px 等宽灰（旧版是 10px 等宽
 *   压在名字下面，行高被撑到 60px）；目标渠道显示**显示名**（providerTag 的
 *   `full` 选项，title 里留内部缩写），多渠道换行；最近自动执行走基座日期格式。
 *
 * ★ 行为红线（不变）：`data-schedule-enable` / `data-schedule-time` /
 *   `data-schedule-run` 三个钩子与它们的取值方式完全保留 —— 请求体的组装
 *   （整表回传 autoTasks / 增量 autoTaskTimes）一行没改，这里只改外观。
 */
function scheduleRow(task) {
  return `<tr data-schedule-row="${esc(task.key)}">
    <td class="sch-name-cell">
      <div class="sch-name" title="${esc(task.label)}">${esc(task.label)}</div>
      <div class="sch-key mono" title="${esc(task.key)}">${esc(task.key)}</div>
    </td>
    <td class="sch-providers">${(task.providers || []).map((p) => providerTag(p, "", { full: true })).join("")}</td>
    <td class="sch-switch">
      <label class="switch" title="${task.enabled ? "已开启" : "未开启"}">
        <input type="checkbox" data-schedule-enable="${esc(task.key)}" ${task.enabled ? "checked" : ""} aria-label="${esc(task.label)}开关">
        <span class="switch__track"></span>
      </label>
    </td>
    <td class="sch-when">${task.arrivalDriven
      ? `<span class="sch-driven">按上游到家时间自动</span><span class="sch-driven__hint">失败延后 10 分钟</span>`
      : /* ★ 历史口径③：不写内联 min-height ——
           原内联值 32px 优先级高于任何选择器，让移动端 44px 规则完全失效。 */
        `<input class="input sch-time" type="time" data-schedule-time="${esc(task.key)}" value="${esc(rowTimeOf(task))}" aria-label="${esc(task.label)}执行时间">`}</td>
    ${/* 显示 `MM-DD`（与调用记录时间列副行同一口径），完整日期进 title —— 截断必配 title */ ""}
    <td class="col-num sch-lastrun num" title="${esc(task.lastRun || "尚未执行")}">${esc(formatRunDay(task.lastRun))}</td>
    <td class="col-num sch-run">
      <button class="btn btn--sm btn--ghost" type="button" data-schedule-run="${esc(task.key)}" title="立即执行（不受计划时间限制）">${icon("sparkles", 12)} 立即执行</button>
    </td>
  </tr>`;
}

/**
 * 「最近自动执行」→ 基座日期格式（`MM-DD`）。
 * 服务端的值是本地日期键 `YYYY-MM-DD`（见 tasks-service.js 的 state.runs）；
 * 带时分秒的旧数据兼容截断，其余原样（不猜）。
 */
function formatRunDay(value) {
  const text = String(value ?? "").trim();
  if (!text) return "—";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (!m) return text;
  return `${m[2]}-${m[3]}`;
}

// ════════════════════════════════════════════════════════════
// 视图
// ════════════════════════════════════════════════════════════

/**
 * 批量设置区的输入值 —— **单一来源**：state.bulk，缺省回落到数据默认值。
 *
 * ★ 为什么不能直接写 `value="${state.schedule[0]?.time || "00:10"}"`：
 *   那样任何一次 paint() 都会把用户刚输入的起始时间冲回默认。
 *   这里保留「用户没碰过 → 跟随第一个任务的时间」的原有体验，
 *   但只要用户改过一次（state.bulk.start 非空），就一直是用户的值。
 */
function bulkStart() {
  return state.bulk.start || state.schedule[0]?.time || "00:10";
}
function bulkStep() {
  return state.bulk.step || "5";
}
function bulkSame() {
  return state.bulk.same || "00:10";
}
function bulkMode() {
  return state.bulk.mode === "same" ? "same" : "fill";
}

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
    <div class="strip__sub" title="${esc(sub)}">${esc(sub)}</div>
  </div>`;

  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">任务计划</h1>
      <p class="page-head__desc">普通任务每天在设定时间执行；猫猫旅行按各账号的上游到家时间自动执行</p>
    </div>
    <div class="page-head__actions">
      <span class="sch-updated">更新于 ${esc(String(state.updatedAt).slice(11, 19) || "—")}</span>
      <label class="sch-auto" title="每 15 秒刷新任务状态">
        <input type="checkbox" data-schedule-auto ${state.auto ? "checked" : ""} aria-label="自动刷新任务计划"> 自动刷新
      </label>
      <button class="btn btn--md btn--ghost" type="button" data-act="reload">${icon("refresh", 13)} 刷新</button>
    </div>
  </header>

  ${/* ★ UI-3b G4：数据带按文法重排（主指标 + 次要值同一条），5 格一行。 */ ""}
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
      ${/* ★ UI-3b G1：旧版是 auto-fit 三列栅格里的三组 field-row，1440 下挤成两行、
             标签与控件不对齐（布局体检报 4 处横向溢出）。
             现在收成「模式选择（单选胶囊）→ 对应输入 → 应用按钮」一条，说明在下方。 */ ""}
      <div class="bulk-bar">
        <div class="bulk-bar__modes" role="radiogroup" aria-label="批量设置方式">
          <button type="button" class="chip bulk-mode${bulkMode() === "fill" ? " is-on" : ""}" role="radio" aria-checked="${bulkMode() === "fill" ? "true" : "false"}" data-bulk-mode="fill" title="从起始时间开始，按间隔分钟依次铺开">${icon("clock", 12)} 按表错开</button>
          <button type="button" class="chip bulk-mode${bulkMode() === "same" ? " is-on" : ""}" role="radio" aria-checked="${bulkMode() === "same" ? "true" : "false"}" data-bulk-mode="same" title="把所有任务设为同一个时间">${icon("check", 12)} 统一时间</button>
        </div>

        <div class="bulk-bar__inputs" data-bulk-panel="fill" ${bulkMode() === "fill" ? "" : "hidden"}>
          <label class="bulk-field" for="bulk-start">
            <span class="bulk-field__label">起始</span>
            <input class="input" type="time" id="bulk-start" data-bulk="start" value="${esc(bulkStart())}" aria-label="按序填充的起始时间">
          </label>
          <label class="bulk-field" for="bulk-step">
            <span class="bulk-field__label">间隔</span>
            <input class="input bulk-field__num" type="number" id="bulk-step" data-bulk="step" value="${esc(bulkStep())}" min="0" max="180" step="1" aria-label="按序填充的间隔分钟数">
            <span class="bulk-field__unit">分钟</span>
          </label>
          <button class="btn btn--sm btn--primary" type="button" data-act="bulk-fill">${icon("clock", 12)} 按顺序铺开</button>
        </div>

        <div class="bulk-bar__inputs" data-bulk-panel="same" ${bulkMode() === "same" ? "" : "hidden"}>
          <label class="bulk-field" for="bulk-same">
            <span class="bulk-field__label">目标时间</span>
            <input class="input" type="time" id="bulk-same" data-bulk="same" value="${esc(bulkSame())}" aria-label="统一设置为该时间">
          </label>
          <button class="btn btn--sm btn--primary" type="button" data-act="bulk-same">${icon("check", 12)} 全部设为该时间</button>
        </div>

        <div class="bulk-bar__switch">
          <button class="btn btn--sm btn--ghost" type="button" data-act="bulk-enable">全部开启</button>
          <button class="btn btn--sm btn--ghost" type="button" data-act="bulk-disable">全部关闭</button>
        </div>
      </div>
      <p class="bulk-hint">「按表错开」按上表顺序，从起始时间开始每隔 N 分钟排一个；时间按 TASK_TIMEZONE（默认 Asia/Shanghai）判定。</p>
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
          ${/* ★ UI-3b G3：行高收紧 + table-layout: fixed + 显式列宽
                 （旧表 auto 布局，任务名与 id 两行把 17 行撑到 1000px+）。 */ ""}
          <div class="dt-wrap sch-scroll">
            <table class="dt sch-tbl">
              <colgroup>
                <col class="col-task"><col class="col-prov"><col class="col-switch">
                <col class="col-when"><col class="col-run"><col class="col-act">
              </colgroup>
              <thead><tr>
                <th>任务</th><th>目标渠道</th><th>启用</th>
                <th>执行方式 / 每天时间</th><th class="col-num">最近自动执行</th><th class="col-num" aria-label="操作"></th>
              </tr></thead>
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
    /**
     * 清掉「已与服务端一致」与「任务已不存在」的草稿。
     * ★ 不清会出两类脏值：① 用户改的时间已提交，草稿却留着，
     *   下次服务端被其它途径改动（例如后台任务自己调了时间），界面还显示旧草稿；
     *   ② 任务被删/改名后 rowTimes 里留下永久不用的键，内存缓慢泄漏。
     */
    const serverTimes = state.autoTaskTimes || {};
    const liveKeys = new Set((state.schedule || []).map((t) => t.key));
    for (const key of Object.keys(state.rowTimes)) {
      if (!liveKeys.has(key) || state.rowTimes[key] === serverTimes[key]) delete state.rowTimes[key];
    }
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

/**
 * 保存时间表。
 * ★ 保存会触发 load()+paint()，所以进入前必须先收批量区输入。
 */
async function saveAutoTaskTimes(times) {
  syncBulkDraft();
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
  autoTimer = setInterval(() => { refreshFromServer(); }, AUTO_REFRESH_MS);
}

/**
 * 判断用户此刻是否正在本页的输入框里打字。
 *
 * ★ 2026-11-23（审查 P1）：整页重绘会**销毁正在编辑的输入框**。
 *   本页有两类可编辑控件：批量设置区的三个输入（已靠 state.bulk + syncBulkDraft
 *   保住「已提交」的值），以及表格每行的 `<input type="time">`（完全没有草稿同步）。
 *   15 秒一到 paint() 一跑：正在改的那行时间被重置成服务端值、半输入内容丢失、
 *   焦点还掉到 body 上。此前 `state.auto` 恒 false，这条路径从未跑过；
 *   把开关接通之后它就成了真实回归。
 *
 * ── 为什么用「焦点是否在容器内」而不是「值有没有变」
 *   用户的心智是「我在打字的时候别动我的东西」。只要焦点在我这页的控件上，
 *   就说明有未提交的编辑意图，这一轮刷新直接跳过（下一轮再来）。
 *   比逐字段比对代价低，也不依赖哪个字段有哪些 data 属性。
 */
function userIsEditing() {
  const active = document.activeElement;
  if (!active || !container) return false;
  if (!container.contains(active)) return false;
  // 只把「真的能编辑」的控件算进来；复选框/按钮被聚焦时重绘无所谓
  const tag = active.tagName;
  if (tag === "INPUT") {
    const type = (active.getAttribute("type") || "text").toLowerCase();
    return type !== "checkbox" && type !== "radio" && type !== "button" && type !== "submit";
  }
  return tag === "SELECT" || tag === "TEXTAREA";
}

/**
 * 自动刷新的入口：静默取数，但**先**把 DOM 里已提交的批量输入收进 state，
 * 且用户正在编辑时只更新数据、不动 DOM。
 */
async function refreshFromServer() {
  if (userIsEditing()) {
    // 正在编辑：只把数据取回来（state.autoTaskTimes 等），不重绘。
    // 下一轮（用户松手之后）会正常重建表格。
    await load(true);
    return;
  }
  syncBulkDraft();
  await load(true);
  paint();
}

/**
 * 把批量设置区的当前输入并回 state。
 * ★ 与 groups.js::draftFromForm 同一个模式：任何会触发 paint() 的动作
 *   （保存、自动刷新、切走前）都必须先把 DOM 值收进 state，否则重绘即丢失。
 */
function syncBulkDraft() {
  const start = container?.querySelector("#bulk-start")?.value;
  const step = container?.querySelector("#bulk-step")?.value;
  const same = container?.querySelector("#bulk-same")?.value;
  if (start) state.bulk.start = start;
  if (step !== undefined && step !== null && step !== "") state.bulk.step = step;
  if (same) state.bulk.same = same;
}

/**
 * ★ UI-3b G1：批量区两种模式的显隐。
 *
 * 纯视觉切换（不改数据、不发请求）：`[data-bulk-panel]` 按 mode 显示，
 * 两个单选胶囊同步 is-on / aria-checked。**不重绘整个页面** —— 重绘会销毁
 * 用户刚敲的时间（与 syncBulkDraft 换来的是同一个后果并已有一层兜底）。
 * 只在这里改 DOM，因此渲染态与点击态同源（渲染时 fill 面板可见、same 隐藏）。
 */
function applyBulkMode(mode) {
  if (!container) return;
  const next = mode === "same" ? "same" : "fill";
  state.bulk.mode = next;
  for (const btn of container.querySelectorAll("[data-bulk-mode]")) {
    const on = btn.dataset.bulkMode === next;
    btn.classList.toggle("is-on", on);
    btn.setAttribute("aria-checked", on ? "true" : "false");
  }
  for (const panel of container.querySelectorAll("[data-bulk-panel]")) {
    panel.hidden = panel.dataset.bulkPanel !== next;
  }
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
  /**
   * ★ 2026-11-23（复审 P2）：换行草稿随页面重置。
   *
   * ── 不清会怎样（复审实测的竞态）
   *   state 是模块级的，destroy 不会清它。用户改 A 行时间（blur 已提交、
   *   单行 PUT 还在途）后立刻点「按顺序铺开」（全表 PUT）；两个 PUT 落盘顺序
   *   反过来时，服务端 A = 铺开值，而 rowTimes.A 仍是旧的用户值 →
   *   `load()` 的清理条件 `草稿 === 服务端值` 不满足 → A 行**永远**显示旧草稿，
   *   连切走再进来都一样。
   * ── 为什么可以无条件清
   *   导航前必然失焦，失焦的 change 已经提交过；未提交的编辑在离开页面时本就该丢。
   */
  state.rowTimes = {};
  paint();

  bindAbort?.abort();
  bindAbort = new AbortController();
  const sig = { signal: bindAbort.signal };

  target.addEventListener("click", async (e) => {
    // ★ UI-3b G1：批量区的「模式选择」只切换显示哪组输入，不发请求、不改数据。
    const modeBtn = e.target.closest("[data-bulk-mode]");
    if (modeBtn) {
      const mode = modeBtn.dataset.bulkMode;
      // 切之前先把当前这组输入收进 state（重绘即丢失，与 syncBulkDraft 同一根因）
      syncBulkDraft();
      applyBulkMode(mode);
      return;
    }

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
      // ★ 先收 DOM → state，再读 state：change 事件已同步过，这里兜一层
      //   （用户填完直接回车/点按钮、change 尚未派发的场景）
      syncBulkDraft();
      const start = bulkStart();
      const step = Number(bulkStep());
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
      syncBulkDraft();
      const value = bulkSame();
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
    // 批量区输入：只记进 state，不触发任何重绘
    if (e.target.dataset.bulk) {
      state.bulk[e.target.dataset.bulk] = e.target.value;
      return;
    }
    // 自动刷新开关（★ 2026-11-23：此前 state.auto 是死代码，没有入口能置 true）
    if (e.target.dataset.scheduleAuto !== undefined) {
      state.auto = e.target.checked;
      syncAutoTimer();
      return;
    }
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
      // 已提交 → 草稿与服务端对齐，之后渲染不必再回落
      state.rowTimes[key] = el.value;
      try {
        await saveAutoTaskTimes({ [key]: el.value });
        toast.success(`已设为每天 ${el.value}`);
      } catch (err) {
        if (previous) el.value = previous;
        delete state.rowTimes[key];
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
