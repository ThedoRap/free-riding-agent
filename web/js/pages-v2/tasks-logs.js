/**
 * 任务执行日志页（pages-v2，C4 批 4）
 *
 * ── 页面类型：**纯列表型**
 *   判据：
 *     ① 首屏行数 === min(数据量, 结构上限)
 *     ② 筛选：provider / task / status / trigger 四条件组合 → 行数变化 + 请求参数正确
 *     ③ 分页：上一页 / 下一页 / 每页条数
 *     ④ 行渲染：时间 / 触发 / 任务·渠道 / 账号 / 状态 / 积分 / 耗时 / 信息
 *
 * ── 从 console-pages.js 拆出（原工厂 mode="logs"）
 *   logsSection   L227-329（103 行）
 *   logRow        L89-104（16 行，表格行）
 *   共用 refresh / syncAutoTimer / view / bind
 *
 * ── 端点
 *   GET /api/console?limit=300（三页同源，本页只取 logs + schedule）
 *
 * ── ★ 一个历史坑（旧 L253-256 注释）
 *   累计耗时字段是 `latencyMs`（gateway/task-log.js 的 sanitize），不是 `elapsedMs`。
 *   曾写成 elapsedMs → 数据带「累计耗时」恒为 0，而表格那列用 latencyMs 是对的
 *   → 只有总计错、明细对，很难一眼看出。这里保留原字段名并写断言。
 */

import { apiGet, errorMessage } from "../core/api.js";
import { esc, copyText, flashCopied } from "../dom.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { openModal } from "../components/modal.js";
import { statusGroup, taskLabel, triggerLabel, matches } from "../console-utils.js";
// ★ UI-3b H1：账号列走全站唯一脱敏实现；数字列用正文字体 + tabular-nums（基座 .num）。
import { maskIdentifier } from "../ui.js";

const PAGE_SIZES = [20, 50, 100];
const AUTO_REFRESH_MS = 15000;

const state = {
  logs: [],
  schedule: [],
  loading: true,
  error: null,
  provider: "all",
  task: "all",
  status: "all",
  trigger: "all",
  page: 1,
  pageSize: 20,
  auto: false,
  updatedAt: "",
};

let container = null;
let bindAbort = null;
let autoTimer = null;
let renderedRows = [];

// ════════════════════════════════════════════════════════════
// 行渲染（旧 logRow L89-104）
// ════════════════════════════════════════════════════════════

/**
 * 状态标签的**视觉档位**（UI-3b H2）。
 *
 * `statusTone()` 给出的 pill 色调是「四组互不相同」，用在账号状态上是必要的；
 * 但任务日志一屏几十行、绝大多数是 done —— 一片绿底反而把真正的失败淹掉。
 * 所以这里只在**本页**把 tone 收敛成三档视觉：
 *   failed  → 危险色（唯一的强信号）
 *   skipped / other → 中性偏灰
 *   success（done / ok / signed）→ 安静的中性标签（.badge.is-quiet）
 * 分组口径本身仍走 console-utils 的 statusGroup（与筛选、数据带同源），不另立一套。
 */
function statusTag(status) {
  const g = statusGroup(status);
  const text = esc(status || g);
  if (g === "failed") return `<span class="badge badge--danger">${text}</span>`;
  if (g === "success") return `<span class="badge is-quiet" title="执行成功">${text}</span>`;
  if (g === "skipped") return `<span class="badge is-quiet" title="已跳过">${text}</span>`;
  return `<span class="badge is-quiet">${text}</span>`;
}

function logRow(row, schedule, idx) {
  const g = statusGroup(row.status);
  return `<tr data-log-row="${esc(String(row.id ?? row.ts ?? ""))}" data-tlog-idx="${idx}" tabindex="0" class="is-${esc(g)}" title="点击查看任务执行详情">
    <td class="tiny nowrap tlog-time num">${esc(String(row.ts || "").slice(0, 19).replace("T", " "))}</td>
    <td><span class="tag tlog-trigger">${esc(triggerLabel(row.trigger))}</span></td>
    <td class="tlog-task-cell">
      <div class="tlog-task" title="${esc(taskLabel(row.task, schedule))}">${esc(taskLabel(row.task, schedule))}</div>
      <div class="tlog-provider" title="${esc(row.provider || "")}">${esc(row.provider || "—")}</div>
    </td>
    <td class="tlog-acct-cell" title="${esc(row.accountId || "")}"><div class="tlog-acct">${esc(maskIdentifier(row.accountLabel || row.accountId || "", { empty: "—" }))}</div></td>
    <td>${statusTag(row.status)}</td>
    <td class="col-num num">${row.points != null ? esc(String(row.points)) : "—"}</td>
    <td class="col-num num">${row.latencyMs != null ? `${esc(String(row.latencyMs))}ms` : "—"}</td>
    <td class="tlog-msg-cell" title="${esc(row.message || row.error || "")}"><div class="tlog-msg">${esc(row.message || row.error || "")}</div></td>
  </tr>`;
}

function openTaskLogDetailModal(row) {
  if (!row) return;
  const label = taskLabel(row.task, state.schedule);
  const msg = String(row.message || row.error || "");
  const timeText = String(row.ts || "").slice(0, 19).replace("T", " ") || "—";
  const accountMasked = maskIdentifier(row.accountLabel || row.accountId || "", { empty: "—" });
  const detailItems = [
    ["执行时间", timeText, true],
    ["触发方式", triggerLabel(row.trigger), false],
    ["任务标识", row.task || "—", true],
    ["渠道", row.provider || "—", true],
    ["账号", row.accountId ? `${accountMasked} (${row.accountId})` : accountMasked, true],
    ["积分变化", row.points != null ? String(row.points) : "—", true],
    ["耗时", row.latencyMs != null ? `${row.latencyMs}ms` : "—", true],
    ["原始状态", String(row.status || "—"), true],
  ];
  const modal = openModal(
    `<div class="logs-detail-head">
      <div class="logs-detail-model">${esc(label)}</div>
      ${statusTag(row.status)}
    </div>
    <div class="logs-detail-grid">
      ${detailItems.map(([k, v, isMono]) => `<div class="logs-detail-item"><div class="logs-detail-k">${esc(k)}</div><div class="logs-detail-v${isMono ? " mono num" : ""}">${esc(v)}</div></div>`).join("")}
    </div>
    ${msg ? `<div class="logs-detail-err" style="margin-top:var(--space-4)">
      <div class="logs-detail-err__head">
        <span>返回信息</span>
        <button type="button" class="btn btn--sm btn--ghost" data-copy-tlog-msg>${icon("copy", 13)} 复制</button>
      </div>
      <pre class="logs-detail-err__pre">${esc(msg)}</pre>
    </div>` : ""}`,
    {
      title: "任务执行详情",
      subtitle: `${label} · ${timeText}`,
      size: "md",
    }
  );
  modal.overlay.querySelector("[data-copy-tlog-msg]")?.addEventListener("click", async (event) => {
    const btn = event.currentTarget;
    if (await copyText(msg)) {
      flashCopied(btn);
      toast.success("已复制任务日志信息");
    }
  });
}

// ════════════════════════════════════════════════════════════
// 视图
// ════════════════════════════════════════════════════════════

function filteredLogs() {
  // ★ matches() 的契约是 s.statusClass（与 console-utils 的单测一致），
  //   而本页 state 字段名是 status → 必须显式映射，否则状态筛选永远不生效。
  return state.logs.filter((row) => matches(row, {
    provider: state.provider,
    task: state.task,
    trigger: state.trigger,
    statusClass: state.status,
  }));
}

function totalPages(n) {
  return Math.max(1, Math.ceil(n / state.pageSize));
}

function view() {
  if (state.loading && state.logs.length === 0) {
    return `<div class="page"><div class="card"><div class="card__body">${[0, 1, 2, 3, 4].map(() => `<div class="sk-row"><div class="sk sk--circle"></div><div class="sk sk--line"></div></div>`).join("")}</div></div></div>`;
  }
  if (state.error && state.logs.length === 0) {
    return `<div class="page">
      <div class="error">
        <div class="error__title">加载失败</div>
        <div class="error__text">${esc(state.error)}</div>
        <button class="btn btn--md btn--primary" type="button" data-act="reload">${icon("refresh", 14)} 重试</button>
      </div>
    </div>`;
  }

  const allLogs = filteredLogs();
  const pages = totalPages(allLogs.length);
  const page = Math.min(Math.max(1, state.page), pages);
  const pageLogs = allLogs.slice((page - 1) * state.pageSize, page * state.pageSize);
  renderedRows = pageLogs;

  const providers = [...new Set(state.logs.map((r) => r.provider).filter(Boolean))].sort();
  const tasks = [...new Set(state.logs.map((r) => r.task).filter(Boolean))].sort();

  // ── 数据带 5 格
  const okN = allLogs.filter((r) => statusGroup(r.status) === "success").length;
  const failN = allLogs.filter((r) => statusGroup(r.status) === "failed").length;
  const skipN = allLogs.filter((r) => statusGroup(r.status) === "skipped").length;
  // ★ 字段名是 latencyMs（见 gateway/task-log.js 的 sanitize），不是 elapsedMs
  const totalMs = allLogs.reduce((n, r) => n + (Number(r.latencyMs) || 0), 0);
  const timedN = allLogs.filter((r) => Number(r.latencyMs) > 0).length;
  const execN = okN + failN;
  const okRate = execN ? ((okN / execN) * 100).toFixed(0) : null;

  const cell = (label, value, sub, tone = "") => `<div class="strip__cell">
    <div class="strip__label">${esc(label)}</div>
    <div class="strip__value ${tone}">${value}</div>
    <div class="strip__sub" title="${esc(sub)}">${esc(sub)}</div>
  </div>`;

  const select = (id, options, value) => `<select class="select" id="${id}">${options
    .map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(value) ? "selected" : ""}>${esc(o.label)}</option>`)
    .join("")}</select>`;

  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">任务日志</h1>
      <p class="page-head__desc">记录定时与手动任务的渠道、账号、状态与耗时 · 每页 ${state.pageSize} 条</p>
    </div>
    <div class="page-head__actions">
      <span class="tlog-updated">更新于 ${esc(String(state.updatedAt).slice(11, 19) || "—")}</span>
      <button class="btn btn--md btn--ghost" type="button" data-act="reload">${icon("refresh", 13)} 刷新</button>
    </div>
  </header>

  ${/* ★ UI-3b H4：数据带 5 格按文法（主值走基座格式化，副行单行 + title）。 */ ""}
  <div class="strip">
    ${cell("记录", String(allLogs.length), `最近 ${state.logs.length} 条已载入`, "is-primary")}
    ${cell("成功", String(okN), execN ? `执行成功率 ${okRate}%` : "当前筛选", "strip__value--secondary")}
    ${cell("失败", String(failN), failN ? "需排查" : "无失败", failN ? "strip__value--secondary is-bad" : "strip__value--secondary")}
    ${cell("跳过", String(skipN), "已签到 / 条件不满足", "strip__value--secondary")}
    ${cell("累计耗时", `${(totalMs / 1000).toFixed(1)}s`, timedN ? `均 ${Math.round(totalMs / timedN)}ms（按执行计）` : "—", "strip__value--secondary")}
  </div>

  ${/* ★ UI-3b H4：四个下拉 + 自动刷新排成一条等高的筛选条（旧版靠 .row 的
         内联 gap 拼，勾选框比下拉矮 4px、基线不齐）。 */ ""}
  <div class="tlog-toolbar">
    ${select("console-provider", [{ value: "all", label: "全部渠道" }, ...providers.map((p) => ({ value: p, label: p }))], state.provider)}
    ${select("console-task", [{ value: "all", label: "全部任务" }, ...tasks.map((t) => ({ value: t, label: taskLabel(t, state.schedule) }))], state.task)}
    ${select("console-status", [
      { value: "all", label: "全部状态" },
      { value: "success", label: "成功 / 已签到" },
      { value: "failed", label: "失败" },
      { value: "skipped", label: "跳过" },
      { value: "other", label: "其他" },
    ], state.status)}
    ${select("console-trigger", [
      { value: "all", label: "全部触发" },
      { value: "scheduled", label: "定时任务" },
      { value: "manual", label: "手动执行" },
    ], state.trigger)}
    <label class="auto-refresh tlog-toolbar__auto">
      <input type="checkbox" data-console-auto ${state.auto ? "checked" : ""} aria-label="自动刷新任务日志">
      <span>自动刷新</span>
    </label>
  </div>

  <section class="card" data-block="logs">
    <header class="card__head">
      <div class="card__titles">
        <div class="card__title">任务执行日志</div>
        <div class="card__desc">${allLogs.length} 条（当前筛选） · 每页 ${state.pageSize} 条</div>
      </div>
    </header>
    ${pageLogs.length === 0
      ? `<div class="card__body"><div class="empty">
          <div class="empty__icon" aria-hidden="true">${icon("activity", 22)}</div>
          <div class="empty__title">暂无任务记录</div>
          <div class="empty__text">在账号页点击「任务」或等待定时任务执行后，这里会显示每个渠道的结果。</div>
        </div></div>`
      : `<div class="card__body--table">
          <div class="dt-wrap">
            <table class="dt tlog-tbl">
              <colgroup>
                <col class="col-time"><col class="col-trigger"><col class="col-task">
                <col class="col-acct"><col class="col-status"><col class="col-points">
                <col class="col-lat"><col class="col-msg">
              </colgroup>
              <thead><tr>
                <th>时间</th><th>触发</th><th>任务 / 渠道</th><th>账号</th><th>状态</th>
                <th class="col-num">积分</th><th class="col-num">耗时</th><th>信息</th>
              </tr></thead>
              <tbody>${pageLogs.map((row, idx) => logRow(row, state.schedule, idx)).join("")}</tbody>
            </table>
          </div>
        </div>`}
    ${allLogs.length > state.pageSize ? `<div class="card__foot">
      <div class="row tlog-foot-row" style="gap:var(--space-2);align-items:center;flex-wrap:wrap">
        <button class="btn btn--sm btn--ghost" type="button" data-console-page="prev" ${page <= 1 ? "disabled" : ""} aria-label="上一页">上一页</button>
        <span class="tiny muted tlog-pager">第 <span class="num">${page}</span> / ${pages} 页 · 共 <span class="num">${allLogs.length}</span> 条</span>
        <button class="btn btn--sm btn--ghost" type="button" data-console-page="next" ${page >= pages ? "disabled" : ""} aria-label="下一页">下一页</button>
        <select class="select" id="console-page-size" style="width:auto;margin-left:auto">
          ${PAGE_SIZES.map((n) => `<option value="${n}" ${state.pageSize === n ? "selected" : ""}>${n} 条/页</option>`).join("")}
        </select>
      </div>
    </div>` : ""}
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
    state.logs = data?.logs || [];
    state.schedule = data?.schedule || [];
    state.updatedAt = data?.serverTime || new Date().toISOString();
    state.loading = false;
    state.error = null;
  } catch (err) {
    state.loading = false;
    state.error = errorMessage(err);
    if (!silent) toast.error(errorMessage(err));
  }
}

function syncAutoTimer(sig) {
  if (autoTimer) clearInterval(autoTimer);
  autoTimer = null;
  if (!state.auto) return;
  autoTimer = setInterval(() => { load(true).then(paint); }, AUTO_REFRESH_MS);
  void sig;
}

// ════════════════════════════════════════════════════════════
// 生命周期
// ════════════════════════════════════════════════════════════

export const meta = {
  title: "任务日志",
  subtitle: "记录定时与手动任务的渠道、账号、状态与耗时",
  eyebrow: "TASKS / LOGS",
};

export async function render(target) {
  container = target;
  state.loading = true;
  paint();

  bindAbort?.abort();
  bindAbort = new AbortController();
  const sig = { signal: bindAbort.signal };

  target.addEventListener("click", async (e) => {
    if (e.target.closest("[data-act='reload']")) { state.loading = true; paint(); await load(); paint(); return; }
    const pg = e.target.closest("[data-console-page]");
    if (pg) {
      const dir = pg.dataset.consolePage;
      const pages = totalPages(filteredLogs().length);
      state.page = dir === "prev" ? Math.max(1, state.page - 1) : Math.min(pages, state.page + 1);
      paint();
      return;
    }
    const rowEl = e.target.closest("tr[data-tlog-idx]");
    if (rowEl && !e.target.closest("button, a, input, select") && !window.getSelection?.()?.toString()) {
      const row = renderedRows[Number(rowEl.dataset.tlogIdx)];
      if (row) openTaskLogDetailModal(row);
    }
  }, sig);

  target.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const rowEl = e.target.closest("tr[data-tlog-idx]");
    if (!rowEl || e.target !== rowEl) return;
    const row = renderedRows[Number(rowEl.dataset.tlogIdx)];
    if (row) {
      e.preventDefault();
      openTaskLogDetailModal(row);
    }
  }, sig);

  target.addEventListener("change", (e) => {
    const id = e.target.id;
    if (id === "console-provider") { state.provider = e.target.value; state.page = 1; paint(); return; }
    if (id === "console-task") { state.task = e.target.value; state.page = 1; paint(); return; }
    if (id === "console-status") { state.status = e.target.value; state.page = 1; paint(); return; }
    if (id === "console-trigger") { state.trigger = e.target.value; state.page = 1; paint(); return; }
    if (id === "console-page-size") { state.pageSize = Number(e.target.value) || 20; state.page = 1; paint(); return; }
    if (e.target.dataset.consoleAuto !== undefined) {
      state.auto = e.target.checked;
      syncAutoTimer(sig);
    }
  }, sig);

  // 筛选变化后行数可能小于当前页 → 拉回最后一页
  await load();
  paint();
}

export function destroy() {
  if (autoTimer) clearInterval(autoTimer);
  autoTimer = null;
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  renderedRows = [];
  container = null;
}

export { filteredLogs };
