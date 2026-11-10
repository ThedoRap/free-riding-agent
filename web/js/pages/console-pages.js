import { errorFrameHtml } from "../frame.js";
import { esc, on } from "../dom.js";
import { apiGet, apiPut, apiPost, subscribeSse } from "../api.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { createStore } from "../store.js";
import {
  providerTag,
  familyMeta,
  emptyState,
  loadingBlock,
  formatDateTime,
  errorMessage,
} from "../ui.js";

/**
 * 控制台三页共用引擎（2026-10-27 从单一「控制台日志」页拆出）：
 *   · tasks-schedule（#/tasks-schedule）—— 定时任务计划（批量 + 单项配置）
 *   · tasks-logs    （#/tasks-logs）     —— 任务执行日志
 *   · system-logs   （#/system-logs）    —— 系统日志（终端窗口，SSE 持续输出）
 *
 * 前两页数据同源（GET /api/console），按 mode 渲染对应区块；
 * 系统日志走 GET /api/system-logs/events（SSE）——它是「终端」，需要实时追加，
 * 不能沿用 5 秒轮询（那样丢行且看不出正在发生什么）。
 */

const AUTO_REFRESH_MS = 5000;
/** 终端行缓冲上限：超过后从头丢弃，防止长时间挂机把内存吃满。 */
const TERM_MAX_LINES = 4000;
/** 判定「用户还在底部」的像素容差：小于它才自动跟随最新。 */
const TERM_STICK_PX = 48;

function createStoreFor() {
  return createStore({
    logs: [],
    schedule: [],
    autoTasks: {},
    autoTaskTimes: {},
    systemLogs: [],
    loading: true,
    error: null,
    provider: "all",
    status: "all",
    task: "all",
    trigger: "all",
    auto: true,
    updatedAt: null,
    page: 1,
    pageSize: 50,
  });
}

function statusGroup(status) {
  const value = String(status || "").toLowerCase();
  if (["failed", "error"].includes(value)) return "failed";
  // quota-exhausted（今日名额用完）是正常排队，不是失败；
  // inactive（活动未开启）同理。归入 skipped 用中性色，别标成「配置异常」。
  if (["skipped", "no_account", "deferred", "quota-exhausted", "inactive", "unconfirmed"].includes(value)) return "skipped";
  if (["checked-in", "already", "ok", "success", "claimed", "scheduled"].includes(value)) return "success";
  return "other";
}

function statusTone(status) {
  const group = statusGroup(status);
  if (group === "success") return "pill-healthy";
  if (group === "failed") return "pill-unreachable";
  if (group === "skipped") return "pill-unknown";
  return "pill-misconfigured";
}

function triggerLabel(trigger) {
  if (trigger === "scheduled") return "定时";
  if (trigger === "manual") return "手动";
  return trigger || "—";
}

function taskLabel(key, schedule) {
  return schedule.find((task) => task.key === key)?.label || key;
}

function matches(row, s) {
  if (s.provider !== "all" && row.provider !== s.provider) return false;
  if (s.status !== "all" && statusGroup(row.status) !== s.status) return false;
  if (s.task !== "all" && row.task !== s.task) return false;
  if (s.trigger !== "all" && row.trigger !== s.trigger) return false;
  return true;
}

function logRow(row, schedule) {
  const family = row.family || "";
  return `<tr>
    <td class="nowrap muted">${esc(formatDateTime(row.ts))}</td>
    <td><span class="tag">${esc(triggerLabel(row.trigger))}</span></td>
    <td>
      <div style="font-size:11.5px;color:var(--text-soft)">${esc(taskLabel(row.task, schedule))}</div>
      <div class="muted" style="font-size:10px">${esc(family ? familyMeta(family).label : "")}${row.provider ? ` · ${esc(row.provider)}` : ""}</div>
    </td>
    <td class="mono" style="font-size:10.5px">${esc(String(row.accountId || "—").slice(0, 12))}${row.label ? `<div class="muted">${esc(row.label)}</div>` : ""}</td>
    <td><span class="pill ${statusTone(row.status)}">${esc(row.status || "—")}</span></td>
    <td class="mono" style="font-size:11px;color:${row.points != null ? "var(--success)" : "var(--muted)"}">${row.points != null ? `+${esc(row.points)}` : "—"}</td>
    <td class="mono" style="font-size:10.5px">${row.latencyMs != null ? `${esc(row.latencyMs)} ms` : "—"}</td>
    <td class="muted" style="font-size:10.5px;max-width:300px;word-break:break-word">${esc(row.error || row.message || "")}</td>
  </tr>`;
}

/* ────────────────────────── 任务计划 ────────────────────────── */

function scheduleRow(task) {
  return `<tr data-schedule-row="${esc(task.key)}">
    <td>
      <div style="font-size:12px;color:var(--text)">${esc(task.label)}</div>
      <div class="muted mono" style="font-size:10px">${esc(task.key)}</div>
    </td>
    <td>${task.providers.map((provider) => providerTag(provider)).join(" ")}</td>
    <td>
      <label class="switch" title="${task.enabled ? "已开启" : "未开启"}">
        <input type="checkbox" data-schedule-enable="${esc(task.key)}" ${task.enabled ? "checked" : ""}>
        <span class="slider"></span>
      </label>
    </td>
    <td>${task.arrivalDriven
      ? `<span class="muted" style="font-size:11px">按上游到家时间自动；失败延后 10 分钟</span>`
      : /* 时间输入框：不写内联 min-height。
           原内联值是 32px，优先级高于任何选择器，
           导致移动端 @media 里的 min-height:44px 完全失效
           （实测这 19 个输入框始终是 118x32，而其他 time input 已是 44px）。
           高度交给 styles.css 的移动端规则统一控制。 */
        `<input type="time" data-schedule-time="${esc(task.key)}" value="${esc(task.time)}" aria-label="${esc(task.label)}执行时间" style="width:118px;padding:4px 8px;font-size:12px">`}</td>
    <td class="muted mono" style="font-size:11px">${esc(task.lastRun || "—")}</td>
    <td style="text-align:right"><button type="button" class="btn btn-sm" data-schedule-run="${esc(task.key)}" title="立即执行（不受计划时间限制）">${icon("sparkles", 12)} 立即执行</button></td>
  </tr>`;
}

function scheduleSection(s) {
  const enabledCount = s.schedule.filter((task) => task.enabled).length;
  const arrivalCount = s.schedule.filter((task) => task.arrivalDriven || task.key === "workbuddyTravel").length;
  const providers = new Set(s.schedule.flatMap((t) => t.providers || []));
  const ranToday = s.schedule.filter((t) => t.lastRun).length;
  return `<div class="stack">
    <div class="strip">
      <div class="strip-cell">
        <div class="strip-label">任务</div>
        <div class="strip-value">${s.schedule.length}</div>
        <div class="strip-sub">覆盖 ${providers.size} 个渠道</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">已开启</div>
        <div class="strip-value">${enabledCount}</div>
        <div class="strip-sub">${enabledCount
          ? `${enabledCount} 个会自动执行`
          : "未开启任何自动任务"}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">按序执行</div>
        <div class="strip-value">${s.schedule.length - arrivalCount}</div>
        <div class="strip-sub">按间隔铺开</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">到家驱动</div>
        <div class="strip-value">${arrivalCount}</div>
        <div class="strip-sub">触发式</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">有执行记录</div>
        <div class="strip-value">${ranToday}</div>
        <div class="strip-sub">${ranToday ? `${ranToday} 个跑过` : "尚未执行过"}</div>
      </div>
    </div>

    <section class="pnl">
      <div class="pnl-head">
        <div>
          <div class="pnl-title">批量设置</div>
          <div class="pnl-desc">一次改完所有任务的时间；也可以直接在下面表格里单独改某一个。</div>
        </div>
        <span class="bdg is-plain num">${enabledCount} / ${s.schedule.length}</span>
      </div>
      <div class="pnl-body">
        <div class="schedule-bulk">
          <div class="schedule-bulk-group">
            <span class="schedule-bulk-title">按序填充</span>
            <label for="bulk-start">起始</label>
            <input class="inp" type="time" id="bulk-start" value="${esc(s.schedule[0]?.time || "00:10")}" aria-label="按序填充的起始时间">
            <label for="bulk-step">间隔</label>
            <input class="inp" type="number" id="bulk-step" value="5" min="0" max="180" step="1" aria-label="按序填充的间隔分钟数" style="width:74px">
            <span class="schedule-bulk-unit">分钟</span>
            <button type="button" class="btn-x is-sm is-primary" data-act="bulk-fill">${icon("clock", 12)} 按顺序铺开</button>
          </div>
          <div class="schedule-bulk-group">
            <span class="schedule-bulk-title">统一时间</span>
            <!-- 这一组原来只有一个空 <label> 包着 time 控件，读写全靠 id：
                 既没有可见文案也没有可访问名。补了 label 关联与 aria-label。 -->
            <label for="bulk-same">目标时间</label>
            <input class="inp" type="time" id="bulk-same" value="00:10" aria-label="统一设置为该时间">
            <button type="button" class="btn-x is-sm" data-act="bulk-same">${icon("check", 12)} 全部设为该时间</button>
          </div>
          <div class="schedule-bulk-group">
            <span class="schedule-bulk-title">开关</span>
            <button type="button" class="btn-x is-sm" data-act="bulk-enable">全部开启</button>
            <button type="button" class="btn-x is-sm" data-act="bulk-disable">全部关闭</button>
          </div>
        </div>
        <p class="form-hint" style="margin-top:var(--s3)">「按序填充」按上表顺序，从起始时间开始每隔 N 分钟排一个；时间按 TASK_TIMEZONE（默认 Asia/Shanghai）判定。</p>
      </div>
    </section>

    <section class="pnl">
      <div class="pnl-head">
        <div><div class="pnl-title">任务计划</div><div class="pnl-desc">普通任务每天在设定时间执行；猫猫旅行按各账号的上游到家时间自动执行。</div></div>
        <button type="button" class="btn-x is-sm" data-act="reload">${icon("refresh", 12)} 刷新</button>
      </div>
      ${s.schedule.length === 0
        ? `<div class="pnl-body">${emptyState({ iconName: "clock", title: "暂无任务计划", text: "后端没有可展示的任务定义。" })}</div>`
        : `<div class="tbl-wrap"><table class="tbl sch-tbl">
            <thead><tr><th>任务</th><th>目标渠道</th><th>启用</th><th>执行方式 / 每天时间</th><th class="col-num">最近自动执行</th><th></th></tr></thead>
            <tbody>${s.schedule.map(scheduleRow).join("")}</tbody>
          </table></div>`}
      <div class="pnl-body" style="border-top:1px solid var(--line-color)">
        <p class="form-hint">开关与时间改动即时保存。隐藏任务（未在列表中的）保持原有配置不变。</p>
      </div>
    </section>
  </div>`;
}

/* ────────────────────────── 任务日志 ────────────────────────── */

function logsSection(s) {
  const allLogs = s.logs.filter((row) => matches(row, s));
  const totalPages = Math.max(1, Math.ceil(allLogs.length / s.pageSize));
  const page = Math.min(Math.max(1, s.page), totalPages);
  const logs = allLogs.slice((page - 1) * s.pageSize, page * s.pageSize);
  const providers = [...new Set(s.logs.map((row) => row.provider).filter(Boolean))];
  const tasks = [...new Set(s.logs.map((row) => row.task).filter(Boolean))];
  const statusOptions = [
    ["all", "全部状态"],
    ["success", "成功 / 已签到"],
    ["failed", "失败"],
    ["skipped", "跳过"],
    ["other", "其他"],
  ];
  const providerOptions = ["all", ...providers].map((provider) =>
    `<option value="${esc(provider)}" ${s.provider === provider ? "selected" : ""}>${provider === "all" ? "全部渠道" : esc(provider)}</option>`
  ).join("");
  const taskOptions = ["all", ...tasks].map((task) =>
    `<option value="${esc(task)}" ${s.task === task ? "selected" : ""}>${task === "all" ? "全部任务" : esc(taskLabel(task, s.schedule))}</option>`
  ).join("");
  const statusSelect = statusOptions.map(([value, label]) =>
    `<option value="${value}" ${s.status === value ? "selected" : ""}>${label}</option>`
  ).join("");

  const okN = allLogs.filter((r) => ["ok", "success", "checked-in", "already", "claimed", "scheduled"].includes(r.status)).length;
  const failN = allLogs.filter((r) => r.status === "failed").length;
  // 字段名是 latencyMs（见 gateway/task-log.js 的 sanitize），不是 elapsedMs。
  // 这里曾写成 r.elapsedMs，导致数据带「累计耗时」恒为 0 —— 而表格单元格
  // 那列用的 latencyMs 是对的，所以只有总计错了、明细对，很难一眼看出。
  // skipped 状态的 latencyMs 为 null，按 0 计（它没真正执行）。
  const totalMs = allLogs.reduce((n, r) => n + (Number(r.latencyMs) || 0), 0);
  const timedN = allLogs.filter((r) => Number(r.latencyMs) > 0).length;
  // 跳过数：既不成功也不失败，是「已签到过 / 条件不满足」这类，不该混进失败里
  const skipN = allLogs.length - okN - failN;
  // 成功率分母只算「真跑过」的（成功+失败），跳过的不该拉低成功率
  const execN = okN + failN;
  const okRate = execN ? ((okN / execN) * 100).toFixed(0) : null;

  return `<div class="stack">
    <div class="strip">
      <div class="strip-cell">
        <div class="strip-label">记录</div>
        <div class="strip-value">${allLogs.length}</div>
        <div class="strip-sub">最近 ${s.logs.length} 条已载入</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">成功</div>
        <div class="strip-value">${okN}</div>
        <div class="strip-sub">${execN ? `执行成功率 ${okRate}%` : "当前筛选"}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">失败</div>
        <div class="strip-value ${failN ? "is-bad" : ""}">${failN}</div>
        <div class="strip-sub">${failN ? "需排查" : "无失败"}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">跳过</div>
        <div class="strip-value">${skipN}</div>
        <div class="strip-sub">已签到 / 条件不满足</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">累计耗时</div>
        <div class="strip-value">${(totalMs / 1000).toFixed(1)}s</div>
        <div class="strip-sub">${timedN ? `均 ${Math.round(totalMs / timedN)}ms（按执行计）` : "—"}</div>
      </div>
    </div>

    <div class="bar">
      <select class="inp bar-select" id="console-provider">${providerOptions}</select>
      <select class="inp bar-select" id="console-task">${taskOptions}</select>
      <select class="inp bar-select" id="console-status">${statusSelect}</select>
      <select class="inp bar-select" id="console-trigger">
        <option value="all" ${s.trigger === "all" ? "selected" : ""}>全部触发</option>
        <option value="scheduled" ${s.trigger === "scheduled" ? "selected" : ""}>定时任务</option>
        <option value="manual" ${s.trigger === "manual" ? "selected" : ""}>手动执行</option>
      </select>
      <label class="bar-field">
        <input type="checkbox" data-console-auto ${s.auto ? "checked" : ""} aria-label="自动刷新任务日志"> 自动刷新
      </label>
      <button type="button" class="btn-x is-sm" data-act="reload">${icon("refresh", 12)} 刷新</button>
      <span class="bar-spacer"></span>
      <span class="pg-total">更新于 <span class="num">${esc(String(s.updatedAt || "").slice(11, 19) || "—")}</span></span>
    </div>

    <section class="pnl">
      <div class="pnl-head">
        <div><div class="pnl-title">任务执行日志</div><div class="pnl-desc">记录定时与手动任务的渠道、账号、状态与耗时 · 每页 ${s.pageSize} 条</div></div>
        <span class="bdg is-plain num">${logs.length} 条</span>
      </div>
      ${logs.length === 0
        ? `<div class="pnl-body">${emptyState({ iconName: "activity", title: "暂无任务记录", text: "在账号页点击「任务」或等待定时任务执行后，这里会显示每个渠道的结果。" })}</div>`
        : `<div class="tbl-wrap"><table class="tbl tlog-tbl">
            <thead><tr><th>时间</th><th>触发</th><th>任务 / 渠道</th><th>账号</th><th>状态</th><th class="col-num">积分</th><th class="col-num">耗时</th><th>信息</th></tr></thead>
            <tbody>${logs.map((row) => logRow(row, s.schedule)).join("")}</tbody>
          </table></div>`}
      ${allLogs.length > s.pageSize ? `<div class="pager">
        <button type="button" class="pg-btn" data-console-page="prev" ${page <= 1 ? "disabled" : ""} aria-label="上一页">上一页</button>
        <span class="pg-total">第 <span class="num">${page}</span> / ${totalPages} 页 · 共 <span class="num">${allLogs.length}</span> 条</span>
        <button type="button" class="pg-btn" data-console-page="next" ${page >= totalPages ? "disabled" : ""} aria-label="下一页">下一页</button>
      </div>` : ""}
    </section>
  </div>`;
}

/* ───────────────────── 系统日志（终端窗口） ───────────────────── */

function systemShell() {
  // 系统日志是 SSE 实时流，数据带的计数由 termAppend / termClear 在运行时更新
  // （见 updateTermStats），初始值均为 0。这里给 4 个指标：总行数、可见行数、
  // 警告数、错误数 —— 都是「这个页面现在什么状态」的直接读数。
  return `<div class="stack">
    <div class="strip">
      <div class="strip-cell">
        <div class="strip-label">总行数</div>
        <div class="strip-value" data-stat-total>0</div>
        <div class="strip-sub">本会话累计</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">当前可见</div>
        <div class="strip-value" data-stat-visible>0</div>
        <div class="strip-sub">受级别筛选</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">警告</div>
        <div class="strip-value" data-stat-warn>0</div>
        <div class="strip-sub">level=warn</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">错误</div>
        <div class="strip-value" data-stat-error>0</div>
        <div class="strip-sub">level=error</div>
      </div>
    </div>

    <div class="bar">
      <select class="inp bar-select" id="term-level">
        <option value="all">全部级别</option>
        <option value="warn">警告 + 错误</option>
        <option value="error">仅错误</option>
      </select>
      <label class="bar-field">
        <input type="checkbox" id="term-follow" checked aria-label="自动滚动到最新日志"> 自动滚动
      </label>
      <button type="button" class="btn-x is-sm" data-term-pause>${icon("activity", 12)} <span data-term-pause-text>暂停</span></button>
      <button type="button" class="btn-x is-sm" data-term-clear>${icon("trash", 12)} 清屏</button>
      <span class="bar-spacer"></span>
      <span class="pg-total"><span class="num" data-term-count>0</span> 行可见 · 共 <span class="num" data-term-total>0</span> 行</span>
    </div>

    <section class="pnl">
      <div class="pnl-head">
        <div><div class="pnl-title">系统日志</div><div class="pnl-desc">进程内网关、任务、OAuth、部署与 API 事件；实时追加，可向上滚动查看历史。</div></div>
      </div>
      <div class="pnl-body">
        <div class="term">
          <div class="term-bar">
            <span class="term-dots"><span></span><span></span><span></span></span>
            <span class="term-bar-title">freeload-gateway · system log</span>
            <span class="term-status" data-term-status><span class="term-status-dot"></span><span data-term-status-text>连接中</span></span>
          </div>
          <div class="term-body" data-term-body role="log" aria-live="polite">
            <div class="term-empty">等待日志…</div>
          </div>
        </div>
      </div>
    </section>
  </div>`;
}

function termLineHtml(entry) {
  const level = String(entry.level || "info");
  const time = String(entry.ts || "").slice(11, 19);
  return `<div class="term-line lv-${esc(level)}" data-level="${esc(level)}" data-source="${esc(entry.source || "")}">`
    + `<span class="term-time">${esc(time)}</span>`
    + `<span class="term-source">${esc(entry.source || "system")}</span>`
    + `<span class="term-msg">${esc(entry.message || "")}</span>`
    + `</div>`;
}

/** 按当前级别过滤判断某条是否可见（用于切换筛选时重绘）。 */
function levelMatches(level, filter) {
  const value = String(level || "info");
  if (filter === "error") return value === "error";
  if (filter === "warn") return value === "warn" || value === "error";
  return true;
}

export function createConsolePage(mode) {
  const store = createStoreFor();
  let container = null;
  let unsubscribe = null;
  let refreshHandler = null;
  let autoTimer = null;

  // 终端专用状态（系统日志页）
  // termHistory = 已渲染进 DOM 的完整窗口（供切换筛选时重绘）；
  // termQueue   = 待渲染队列（每帧批量 flush 一次）。
  let termHistory = [];
  let termQueue = [];
  let termSubscription = null;
  let termFlushQueued = false;
  let termPaused = false;
  let termLevel = "all";
  let termFollow = true;
  let termTotalSeen = 0;

  function view(s) {
    if (s.loading && s.logs.length === 0 && s.schedule.length === 0) {
      return `<div class="panel"><div class="panel-body">${loadingBlock(5)}</div></div>`;
    }
    if (s.error && s.logs.length === 0 && s.schedule.length === 0) {
      // 错误态保留页面框架（改前裸 panel 让三页都塌到 347px）。
      // mode 与路由名一一对应：schedule → tasks-schedule，
      // logs → tasks-logs，system → system-logs。
      const frameName = mode === "schedule" ? "tasks-schedule" : mode === "logs" ? "tasks-logs" : "system-logs";
      return errorFrameHtml(frameName, emptyState({
        iconName: "alert",
        title: "加载失败",
        text: s.error,
        action: `<button type="button" class="btn btn-primary" data-act="reload">${icon("refresh", 14)} 重试</button>`,
      }));
    }
    if (mode === "schedule") return scheduleSection(s);
    return logsSection(s);
  }

  async function refresh(silent = false) {
    try {
      const data = await apiGet("/api/console?limit=300");
      store.set({
        logs: data.logs || [],
        schedule: data.schedule || [],
        autoTasks: data.autoTasks || {},
        autoTaskTimes: data.autoTaskTimes || {},
        systemLogs: data.systemLogs || [],
        updatedAt: data.serverTime || new Date().toISOString(),
        loading: false,
        error: null,
      });
    } catch (err) {
      store.set({ loading: false, error: errorMessage(err) });
      if (!silent) toast.error(errorMessage(err));
    }
  }

  function syncAutoTimer() {
    if (autoTimer) clearInterval(autoTimer);
    autoTimer = null;
    if (!store.get().auto) return;
    autoTimer = setInterval(() => refresh(true), AUTO_REFRESH_MS);
  }

  function renderView() {
    if (!container || mode === "system") return;
    container.innerHTML = view(store.get());
  }

  /* ── 任务计划：保存 ───────────────────────────────────────── */

  /**
   * 保存 autoTasks 全表。
   *
   * saveSettings 的 normalizeAutoTasks 会**整表重建**：patch 里没出现的 key
   * 一律置 false。所以这里必须基于后端下发的原始配置拼全表，只覆盖本次要改的
   * 那几项——直接发 {key: true} 会把其它任务全关掉。
   */
  async function saveAutoTasks(patch) {
    const next = { ...(store.get().autoTasks || {}), ...patch };
    const data = await apiPut("/api/settings", { autoTasks: next });
    store.set({ autoTasks: data.autoTasks || next });
    await refresh();
  }

  /** 保存 autoTaskTimes（端口按 key 增量合并，全表发也安全）。 */
  async function saveAutoTaskTimes(times) {
    const data = await apiPut("/api/settings", { autoTaskTimes: times });
    store.set({ autoTaskTimes: data.autoTaskTimes || times });
    await refresh();
  }

  function toMinutes(value) {
    const [h, m] = String(value || "").split(":").map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
    return h * 60 + m;
  }

  function fromMinutes(total) {
    const normalized = ((total % 1440) + 1440) % 1440;
    const h = Math.floor(normalized / 60);
    const m = normalized % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }

  function scheduleHandlers() {
    on(container, "change", "[data-schedule-enable]", async (_e, el) => {
      const key = el.dataset.scheduleEnable;
      try {
        await saveAutoTasks({ [key]: el.checked });
        toast.success(el.checked ? "已开启" : "已关闭");
      } catch (err) {
        el.checked = !el.checked;
        toast.error(errorMessage(err));
      }
    });

    on(container, "change", "[data-schedule-time]", async (_e, el) => {
      const key = el.dataset.scheduleTime;
      const previous = store.get().autoTaskTimes?.[key];
      try {
        await saveAutoTaskTimes({ [key]: el.value });
        toast.success(`已设为每天 ${el.value}`);
      } catch (err) {
        if (previous) el.value = previous;
        toast.error(errorMessage(err));
      }
    });

    on(container, "click", "[data-schedule-run]", async (_e, el) => {
      const key = el.dataset.scheduleRun;
      const task = store.get().schedule.find((item) => item.key === key);
      if (!task) return;
      el.disabled = true;
      try {
        const data = await apiPost("/api/tasks/run", { tasks: [key], providers: task.providers });
        const count = data?.results?.length || 0;
        toast.success(`已执行 ${count} 个账号`);
        await refresh();
      } catch (err) {
        toast.error(errorMessage(err));
      } finally {
        el.disabled = false;
      }
    });

    on(container, "click", "[data-act='bulk-fill']", async (_e, el) => {
      const start = container.querySelector("#bulk-start")?.value || "00:10";
      const step = Number(container.querySelector("#bulk-step")?.value ?? 5);
      const startMinutes = toMinutes(start);
      if (startMinutes == null) {
        toast.error("起始时间不合法");
        return;
      }
      if (!Number.isFinite(step) || step < 0) {
        toast.error("间隔必须是非负整数");
        return;
      }
      const times = {};
      store.get().schedule.filter((task) => !task.arrivalDriven).forEach((task, index) => {
        times[task.key] = fromMinutes(startMinutes + index * step);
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
    });

    on(container, "click", "[data-act='bulk-same']", async (_e, el) => {
      const value = container.querySelector("#bulk-same")?.value;
      if (toMinutes(value) == null) {
        toast.error("时间不合法");
        return;
      }
      const times = {};
      for (const task of store.get().schedule) {
        if (!task.arrivalDriven) times[task.key] = value;
      }
      el.disabled = true;
      try {
        await saveAutoTaskTimes(times);
        toast.success(`全部任务已设为 ${value}`);
      } catch (err) {
        toast.error(errorMessage(err));
      } finally {
        el.disabled = false;
      }
    });

    on(container, "click", "[data-act='bulk-enable']", async (_e, el) => {
      const patch = {};
      for (const task of store.get().schedule) patch[task.key] = true;
      el.disabled = true;
      try {
        await saveAutoTasks(patch);
        toast.success("已开启全部任务");
      } catch (err) {
        toast.error(errorMessage(err));
      } finally {
        el.disabled = false;
      }
    });

    on(container, "click", "[data-act='bulk-disable']", async (_e, el) => {
      const patch = {};
      for (const task of store.get().schedule) patch[task.key] = false;
      el.disabled = true;
      try {
        await saveAutoTasks(patch);
        toast.success("已关闭全部任务");
      } catch (err) {
        toast.error(errorMessage(err));
      } finally {
        el.disabled = false;
      }
    });
  }

  /* ── 系统日志：终端 ───────────────────────────────────────── */

  function termEls() {
    if (!container) return null;
    return {
      body: container.querySelector("[data-term-body]"),
      status: container.querySelector("[data-term-status]"),
      statusText: container.querySelector("[data-term-status-text]"),
      count: container.querySelector("[data-term-count]"),
      total: container.querySelector("[data-term-total]"),
      pauseText: container.querySelector("[data-term-pause-text]"),
    };
  }

  function setTermStatus(state, text) {
    const els = termEls();
    if (!els?.status) return;
    els.status.classList.toggle("is-live", state === "live");
    els.status.classList.toggle("is-offline", state === "offline");
    if (els.statusText) els.statusText.textContent = text;
    // 连接状态变了，空态文案也要跟着变 ——
    // 「连接中」和「已连接但还没有日志」是两件事，用同一句「等待日志…」会让用户
    // 分不清是「连不上」还是「真的没有日志」（实测截图确认过这个歧义）。
    updateTermEmpty(state);
  }

  /**
   * 终端空态文案随连接状态变化。
   *   connecting / offline → 「等待日志…」（还没连上或断了，不能说「暂无」）
   *   live 且 0 行          → 「暂无系统日志」（连上了，就是没有）
   */
  function updateTermEmpty(state) {
    const els = termEls();
    if (!els?.body) return;
    const empty = els.body.querySelector(".term-empty");
    if (!empty) return; // 已有日志行，不干预
    const connecting = state === "connecting" || state === "offline" || state === undefined;
    empty.textContent = connecting ? "等待日志…" : "暂无系统日志";
  }

  /**
   * 更新「N 行 / 共 M 行」计数与数据带。
   * N 必须数 DOM —— 缓冲会被 flush 清空。
   * 数据带的 4 个格子也从同一处统计，避免两套口径漂移。
   */
  function updateTermCounters() {
    const els = termEls();
    const lines = els?.body ? [...els.body.querySelectorAll(".term-line")] : [];
    const visible = lines.length;
    if (els?.count) els.count.textContent = String(visible);
    if (els?.total) els.total.textContent = String(termTotalSeen);
    const setStat = (sel, n) => {
      const el = container?.querySelector(sel);
      if (el) el.textContent = String(n);
    };
    setStat("[data-stat-total]", termTotalSeen);
    setStat("[data-stat-visible]", visible);
    setStat("[data-stat-warn]", lines.filter((l) => l.dataset.level === "warn").length);
    setStat("[data-stat-error]", lines.filter((l) => l.dataset.level === "error").length);
  }

  /**
   * 整体重绘（切换级别筛选 / 清屏时用）。
   *
   * 数据源必须是**全历史窗口 termHistory**，不能是待渲染队列 termQueue
   * ——后者被 flush 清空后就是空的，用它重绘会把终端清空白。
   */
  function redrawTerminal() {
    const els = termEls();
    if (!els?.body) return;
    if (termHistory.length === 0) {
      els.body.innerHTML = `<div class="term-empty">等待日志…</div>`;
      updateTermCounters();
      return;
    }
    const visible = termHistory.filter((entry) => levelMatches(entry.level, termLevel));
    els.body.innerHTML = visible.length === 0
      ? `<div class="term-empty">当前筛选下没有日志。</div>`
      : visible.map(termLineHtml).join("");
    updateTermCounters();
    if (termFollow) scrollTermToBottom();
  }

  function scrollTermToBottom() {
    const els = termEls();
    if (!els?.body) return;
    els.body.scrollTop = els.body.scrollHeight;
  }

  /** 是否已滚到底部（粘性跟随判定）。 */
  function termAtBottom() {
    const els = termEls();
    if (!els?.body) return true;
    const { scrollTop, scrollHeight, clientHeight } = els.body;
    return scrollHeight - scrollTop - clientHeight <= TERM_STICK_PX;
  }

  /**
   * 追加式渲染：一次事件循环里最多刷一帧。
   * 建连补发历史时可能一次进来上千条，逐条 innerHTML 拼接会卡住主线程。
   * 渲染过的条目同时进 termHistory（切换筛选时按它重绘）。
   */
  function scheduleTermFlush() {
    if (termFlushQueued) return;
    termFlushQueued = true;
    const run = () => {
      termFlushQueued = false;
      const els = termEls();
      if (!els?.body) return;
      const pending = termQueue.splice(0, termQueue.length);
      if (pending.length === 0) return;

      // 历史窗口与 DOM 行数同步裁剪，避免长时间挂机把内存/DOM 撑爆
      termHistory.push(...pending);
      const overflow = termHistory.length - TERM_MAX_LINES;
      if (overflow > 0) termHistory.splice(0, overflow);

      const visible = pending.filter((entry) => levelMatches(entry.level, termLevel));
      const empty = els.body.querySelector(".term-empty");
      if (empty) empty.remove();
      if (visible.length > 0) {
        const stick = termFollow && termAtBottom();
        els.body.insertAdjacentHTML("beforeend", visible.map(termLineHtml).join(""));
        let excess = els.body.querySelectorAll(".term-line").length - TERM_MAX_LINES;
        while (excess > 0) {
          const first = els.body.querySelector(".term-line");
          if (!first) break;
          first.remove();
          excess -= 1;
        }
        if (stick) scrollTermToBottom();
      }
      updateTermCounters();
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 16);
  }

  function pushTermEntry(entry) {
    termTotalSeen += 1;
    if (termPaused) {
      // 暂停时不入缓冲，但仍计数——用户能看到「暂停期间还在产生」。
      updateTermCounters();
      return;
    }
    termQueue.push(entry);
    scheduleTermFlush();
  }

  function startTerminal() {
    if (termSubscription) termSubscription.abort();
    setTermStatus("connecting", "连接中");
    // since=0：让服务端把环形缓冲里的历史一次性补发（最多 2000 条）
    termSubscription = subscribeSse("/api/system-logs/events?since=0", {
      onOpen: () => setTermStatus("live", "实时"),
      onEvent: (eventName, data) => {
        if (eventName === "log" && data && typeof data === "object") pushTermEntry(data);
      },
      onError: () => setTermStatus("offline", "已断开，重连中"),
    });
  }

  function systemHandlers() {
    on(container, "change", "#term-level", (_e, el) => {
      termLevel = el.value;
      redrawTerminal();
    });
    on(container, "change", "#term-follow", (_e, el) => {
      termFollow = el.checked;
      if (termFollow) scrollTermToBottom();
    });
    on(container, "click", "[data-term-pause]", (_e, el) => {
      termPaused = !termPaused;
      const text = termEls()?.pauseText;
      if (text) text.textContent = termPaused ? "继续" : "暂停";
      el.classList.toggle("btn-primary", termPaused);
      if (!termPaused) setTermStatus("live", "实时");
      else setTermStatus("idle", "已暂停");
    });
    on(container, "click", "[data-term-clear]", () => {
      termHistory = [];
      termQueue = [];
      termTotalSeen = 0;
      redrawTerminal();
    });
    // 用户往上翻看历史 → 取消自动滚动；滚回底部 → 自动恢复跟随。
    // scroll 事件不冒泡，必须用 capture 才能在容器上捕获到内部终端窗口的滚动。
    on(container, "scroll", "[data-term-body]", () => {
      const follow = container.querySelector("#term-follow");
      if (!follow) return;
      const atBottom = termAtBottom();
      if (follow.checked === atBottom) return;
      follow.checked = atBottom;
      termFollow = atBottom;
    }, { capture: true });
  }

  /* ── 生命周期 ─────────────────────────────────────────────── */

  function bind() {
    on(container, "click", "[data-act='reload']", () => refresh());
    on(container, "click", "[data-console-page]", (_e, el) => {
      const dir = el.dataset.consolePage;
      store.set({ page: dir === "prev" ? store.get().page - 1 : store.get().page + 1 });
    });
    on(container, "change", "#console-provider", (_e, el) => store.set({ provider: el.value, page: 1 }));
    on(container, "change", "#console-task", (_e, el) => store.set({ task: el.value, page: 1 }));
    on(container, "change", "#console-status", (_e, el) => store.set({ status: el.value, page: 1 }));
    on(container, "change", "#console-trigger", (_e, el) => store.set({ trigger: el.value, page: 1 }));
    on(container, "change", "[data-console-auto]", (_e, el) => {
      store.set({ auto: el.checked });
      syncAutoTimer();
    });
    if (mode === "schedule") scheduleHandlers();
    if (mode === "system") systemHandlers();
  }

  return {
    async render(target) {
      container = target;
      if (mode === "system") {
        container.innerHTML = systemShell();
        bind();
        redrawTerminal();
        startTerminal();
        return;
      }
      unsubscribe = store.subscribe(renderView);
      bind();
      renderView();
      refreshHandler = () => refresh();
      document.addEventListener("app:refresh", refreshHandler);
      await refresh();
      syncAutoTimer();
    },
    destroy() {
      if (autoTimer) clearInterval(autoTimer);
      autoTimer = null;
      if (refreshHandler) document.removeEventListener("app:refresh", refreshHandler);
      refreshHandler = null;
      if (unsubscribe) unsubscribe();
      unsubscribe = null;
      if (termSubscription) termSubscription.abort();
      termSubscription = null;
      termHistory = [];
      termQueue = [];
      termTotalSeen = 0;
      termPaused = false;
      termFlushQueued = false;
      container = null;
    },
  };
}
