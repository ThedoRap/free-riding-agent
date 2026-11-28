/**
 * 系统日志页（pages-v2，C4 批 4）
 *
 * ── 页面类型：**终端型**（SSE 实时行流）
 *   判据：
 *     ① 终端行渲染：推送 N 条 → DOM 里有 N 行
 *     ② 实时推送开关：断开 → 不再有新行；重连 → 恢复
 *     ③ ★ 暂停：暂停 → 新行**入队但不上屏**（计数仍增加）→ 恢复 → 队列 flush 出来
 *     ④ 级别过滤：选 error → 只有 error；选 warn → warn + error
 *     ⑤ 跟随底部：滚到底 → 新行自动滚；滚到中间 → 新行不打断
 *     ⑥ 清空：点清空 → 0 行，且之后新行正常
 *
 * ── 从 console-pages.js 拆出（原工厂 mode="system"）
 *   systemShell         L333-394（62 行）
 *   termLineHtml        L396-404（9 行）
 *   levelMatches        L407-412（6 行）→ 已移至 console-utils.js（含 fatal 修正）
 *   termEls / setTermStatus / updateTermEmpty / updateTermCounters
 *   redrawTerminal / scrollTermToBottom / termAtBottom
 *   scheduleTermFlush / pushTermEntry / startTerminal / systemHandlers
 *
 * ── 端点
 *   SSE /api/system-logs/events?since=0   （since=0 让服务端补发环形缓冲历史，最多 2000 条）
 *
 * ── ★ 关键设计（旧注释保留）
 *   ① termHistory = 已渲染的完整窗口（切换筛选时按它重绘）
 *      termQueue   = 待渲染队列（每帧批量 flush 一次）
 *      ★ 重绘必须用 termHistory，不能用 termQueue —— 后者 flush 后是空的，会清空白
 *   ② 一次事件循环最多刷一帧：建连补发历史时可能一次进来上千条，逐条 innerHTML 会卡主线程
 *   ③ ★ 暂停：新行**入 pausedQueue 但不渲染**（termTotalSeen 仍 +1），
 *      点「继续」时才并入 termQueue 刷出来。队列有 TERM_PAUSE_MAX 上限，
 *      攒满后丢最旧的（新日志更有价值）。按钮显示「继续 (N)」。
 *   ④ 空态文案随连接状态变化：connecting/offline → 「等待日志…」；live 且 0 行 → 「暂无系统日志」
 *   ⑤ scroll 事件不冒泡，必须 capture 才能在容器上捕获内部终端窗口的滚动
 */

import { subscribeSse } from "../core/api.js";
import { esc, copyText } from "../dom.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { levelMatches } from "../console-utils.js";

const TERM_MAX_LINES = 4000;
const TERM_STICK_PX = 48;
/**
 * 暂停期间最多攒多少行。
 * ★ 为什么要有上限：暂停是「我先看清楚这段、别再刷」，不是「缓存无限流」。
 *   不设上限的话，用户把页面晾一晚上（SSE 一直推），内存跟着日志量线性涨。
 *   攒满后丢最旧的 —— 与 termHistory 的裁剪方向一致（新日志更有价值）。
 */
const TERM_PAUSE_MAX = 2000;
const SSE_URL = "/api/system-logs/events?since=0";

const state = {
  level: "all",
  query: "",
  follow: true,
  paused: false,
};

function entryMatches(entry) {
  if (!levelMatches(entry.level, state.level)) return false;
  if (!state.query) return true;
  const hay = `${entry.source || ""} ${entry.level || ""} ${entry.message || ""}`.toLowerCase();
  return hay.includes(state.query.toLowerCase());
}

let container = null;
let bindAbort = null;

/** 已渲染进 DOM 的完整窗口（切换筛选时按它重绘） */
let termHistory = [];
/** 待渲染队列（每帧批量 flush 一次） */
let termQueue = [];
/** 暂停期间攒下的行（恢复时并入 termQueue，有上限） */
let pausedQueue = [];
let termSubscription = null;
let termFlushQueued = false;
/** 本会话累计收到的条数（暂停也计数） */
let termTotalSeen = 0;

// ════════════════════════════════════════════════════════════
// DOM 引用与状态
// ════════════════════════════════════════════════════════════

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

/**
 * 连接状态 → 文案 + class。
 * ★ 空态文案随连接状态变化：「连接中」和「已连接但还没有日志」是两件事，
 *   用同一句「等待日志…」会让用户分不清是「连不上」还是「真的没有日志」。
 */
function setTermStatus(connState, text) {
  const els = termEls();
  if (!els?.status) return;
  els.status.classList.toggle("is-live", connState === "live");
  els.status.classList.toggle("is-offline", connState === "offline");
  if (els.statusText) els.statusText.textContent = text;
  updateTermEmpty(connState);
}

function updateTermEmpty(connState) {
  const els = termEls();
  if (!els?.body) return;
  const empty = els.body.querySelector(".term-empty");
  if (!empty) return;   // 已有日志行，不干预
  const connecting = connState === "connecting" || connState === "offline" || connState === undefined;
  empty.textContent = connecting ? "等待日志…" : "暂无系统日志";
}

/**
 * 更新「N 行 / 共 M 行」计数与数据带 4 格。
 * N 必须数 DOM —— 缓冲会被 flush 清空。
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
 * 日志时间戳 → 本地 HH:MM:SS（带毫秒可选）。
 *
 * ★ 不能再用 `String(ts).slice(11, 19)`：
 *   后端 logbuf.js 写的是 `new Date().toISOString()`，即 UTC 的
 *   `2026-11-14T05:14:12.123Z`。直接 slice(11,19) 得到的是 **UTC 时分秒**，
 *   在 UTC+8 下比用户看到的墙上时钟早 8 小时 —— 时间列既对不上，看起来也乱。
 *   这里走 Date 解析后按本地时区补零输出，非 ISO / 非法值回退原样截取。
 */
function formatLogTime(ts) {
  const raw = String(ts || "");
  if (!raw) return "--:--:--";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    // 上游可能已经是 `YYYY-MM-DD HH:MM:SS` 这种本地串。
    // ★ 正则必须带否定前瞻 (?!\d)：截到毫秒时形如 `05:14:12.123`，
    //   不带前瞻也能匹配前 8 位，但遇到 `105:14:123` 这类畸形串会错位取段；
    //   加 (?!\d) 保证匹配到的是完整、不被后续数字延续的时间段。
    const m = raw.match(/(\d{2}:\d{2}:\d{2})(?!\d)/);
    return m ? m[1] : raw;
  }
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * 一行日志：时间 / 来源 / 级别 / 正文。
 *
 * ★ UI-3b I2：旧模板只有三列（时间 / 来源 / 正文），级别只体现在正文颜色上；
 *   用户在 2000 行里找不到「这一行是什么级别」。现在拆成**四列对齐**：
 *   时间 8ch、来源 12ch、级别 5ch、正文自动换行。级别用颜色区分（沿用原有
 *   配色语义：warn 黄、error 红、其余中性），同时保留 `lv-*` class 与
 *   `data-level` 钩子（updateTermCounters 按它统计 warn / error 数量）。
 *
 * ★ 行为红线（不变）：本函数只负责「一行长什么样」。批量 flush、4000 行裁剪、
 *   全历史窗口重绘、暂停队列、向上翻取消跟随 —— 一概没动（见文件头注释）。
 */
function termLineHtml(entry) {
  const level = String(entry.level || "info");
  const time = formatLogTime(entry.ts);
  const source = String(entry.source || "system");
  // title 保留完整来源名：CSS 上 source 列定宽 12ch，超长名会被省略号裁掉，
  // 悬停能看到全文（否则不同渠道的前缀都一样，截断后无法区分）。
  return `<div class="term-line lv-${esc(level)}" data-level="${esc(level)}" data-source="${esc(source)}">`
    + `<span class="term-time" title="${esc(String(entry.ts || ""))}">${esc(time)}</span>`
    + `<span class="term-source" title="${esc(source)}">${esc(source)}</span>`
    + `<span class="term-level" title="级别 ${esc(level)}">${esc(level)}</span>`
    + `<span class="term-msg">${esc(entry.message || "")}</span>`
    + `</div>`;
}

function scrollTermToBottom() {
  const els = termEls();
  if (!els?.body) return;
  els.body.scrollTop = els.body.scrollHeight;
}

/** 是否已滚到底部（粘性跟随判定） */
function termAtBottom() {
  const els = termEls();
  if (!els?.body) return true;
  const { scrollTop, scrollHeight, clientHeight } = els.body;
  return scrollHeight - scrollTop - clientHeight <= TERM_STICK_PX;
}

/**
 * 整体重绘（切换级别筛选 / 清屏时用）。
 * ★ 数据源必须是 termHistory，不能是 termQueue —— 后者 flush 后是空的。
 */
function redrawTerminal() {
  const els = termEls();
  if (!els?.body) return;
  if (termHistory.length === 0) {
    els.body.innerHTML = `<div class="term-empty">等待日志…</div>`;
    updateTermCounters();
    return;
  }
  const visible = termHistory.filter(entryMatches);
  els.body.innerHTML = visible.length === 0
    ? `<div class="term-empty">当前筛选下没有日志。</div>`
    : visible.map(termLineHtml).join("");
  updateTermCounters();
  if (state.follow) scrollTermToBottom();
}

/**
 * 追加式渲染：一次事件循环里最多刷一帧。
 * 建连补发历史时可能一次进来上千条，逐条 innerHTML 拼接会卡住主线程。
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

    const visible = pending.filter(entryMatches);
    if (visible.length > 0) {
      const empty = els.body.querySelector(".term-empty");
      if (empty) empty.remove();
      const stick = state.follow && termAtBottom();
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

/**
 * ★ 暂停：入队但不上屏，恢复时一次性 flush。
 *
 * ── 2026-11-23 修的是什么
 *   本页头部注释与验收清单都写着「暂停 → 新行**入队但我并不上屏**（计数仍增加）
 *   → 恢复 → 队列 flush 出来」，但实现是 `if (state.paused) return;` ——
 *   直接丢弃。用户暂停 3 秒再恢复，中间那批日志**永远看不到了**，
 *   而「共 N 行」的数字又把它算进去了：数字说收到了、屏幕上找不到。
 *
 *   现在按文档语义实现，并给队列加 TERM_PAUSE_MAX 上限（见常量注释）。
 */
function pushTermEntry(entry) {
  termTotalSeen += 1;
  if (state.paused) {
    pausedQueue.push(entry);
    const overflow = pausedQueue.length - TERM_PAUSE_MAX;
    if (overflow > 0) pausedQueue.splice(0, overflow);
    /**
     * 按钮上的「继续 (N)」必须跟着涨，否则用户看不出暂停期间有没有新日志。
     * ★ 但**不能每条都改 DOM**：高频日志下这是每行一次 textContent 写入 +
     *   一次 classList 操作。这里复用已有的「每帧最多刷一次」节流器。
     */
    schedulePauseBadge();
    updateTermCounters();
    return;
  }
  termQueue.push(entry);
  scheduleTermFlush();
}

/** 与 scheduleTermFlush 同一个节流思路：一帧最多更新一次按钮。 */
let pauseBadgeQueued = false;
function schedulePauseBadge() {
  if (pauseBadgeQueued) return;
  pauseBadgeQueued = true;
  const run = () => {
    pauseBadgeQueued = false;
    refreshPauseButton();
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
  else setTimeout(run, 16);
}

/**
 * 暂停按钮的唯一实现：文案、高亮、攒下的条数都在这里。
 *
 * ★ 2026-11-23（审查 P1）：上一版这里是一段无操作死分支 ——
 *   `text.textContent = paused ? "继续" : "暂停";` 之后又跟着
 *   `if (!paused) text.textContent = "暂停";`（重复赋同一个值），
 *   而上方注释写着「有攒下来的行时把数量写在按钮上」，
 *   实际全页没有任何地方显示暂停期间攒了多少条。
 *   注释描述了一个不存在的功能，比没有功能更糟。
 *
 * 现在的语义：暂停中显示「继续 (N)」，N = pausedQueue.length；
 * 没有攒下任何行时只显示「继续」（不留一个突兀的「(0)」）。
 * 每次入队/恢复/清屏都要调它 —— 单一来源，避免两处各写一套文案。
 */
function refreshPauseButton() {
  const els = termEls();
  const btn = container?.querySelector("[data-term-pause]");
  if (btn) btn.classList.toggle("btn--primary", state.paused);
  if (!els?.pauseText) return;
  if (!state.paused) {
    els.pauseText.textContent = "暂停";
    return;
  }
  const n = pausedQueue.length;
  els.pauseText.textContent = n > 0 ? `继续 (${n})` : "继续";
}

/** 恢复时把暂停期间攒下的行倒进正式队列。 */
function flushPausedQueue() {
  if (pausedQueue.length === 0) return;
  termQueue.push(...pausedQueue);
  pausedQueue = [];
  scheduleTermFlush();
}

// ════════════════════════════════════════════════════════════
// 视图
// ════════════════════════════════════════════════════════════

function systemShell() {
  // 数据带的计数由 pushTermEntry / updateTermCounters 在运行时更新，初始值均为 0
  const cell = (label, sub, attr) => `<div class="strip__cell">
    <div class="strip__label">${esc(label)}</div>
    <div class="strip__value strip__value--secondary num" ${attr}>0</div>
    <div class="strip__sub" title="${esc(sub)}">${esc(sub)}</div>
  </div>`;

  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">系统日志</h1>
      <p class="page-head__desc">进程内网关、任务、OAuth、部署与 API 事件；实时追加，可向上滚动查看历史</p>
    </div>
  </header>

  ${/* ★ UI-3b I1：数据带 4 格按文法（主值 22px + 副行单行 + title）。 */ ""}
  <div class="strip">
    ${cell("总行数", "本会话累计", "data-stat-total")}
    ${cell("当前可见", "受级别筛选", "data-stat-visible")}
    ${cell("警告", "level=warn", "data-stat-warn")}
    ${cell("错误", "level=error", "data-stat-error")}
  </div>

  ${/* ★ UI-3b I1/I3：工具条一行等高对齐；行数计数推到右侧（12px）。
         每个控件的 id / data-* 钩子保持原样（行为测试与冒烟脚本都认它们）。 */ ""}
  <div class="term-toolbar">
    <select class="select term-toolbar__level" id="term-level">
      <option value="all">全部级别</option>
      <option value="warn">警告 + 错误</option>
      <option value="error">仅错误</option>
    </select>
    <input class="input term-toolbar__search" id="term-search" type="search" value="${esc(state.query)}" placeholder="过滤来源或关键词…" aria-label="过滤系统日志">
    <label class="term-toolbar__follow">
      <input type="checkbox" id="term-follow" checked aria-label="自动滚动到最新日志"> 自动滚动
    </label>
    <button class="btn btn--sm btn--ghost" type="button" data-term-pause>${icon("activity", 12)} <span data-term-pause-text>暂停</span></button>
    <button class="btn btn--sm btn--ghost" type="button" data-term-clear>${icon("trash", 12)} 清屏</button>
    <span class="term-toolbar__spacer"></span>
    <span class="term-toolbar__count num"><span data-term-count>0</span> 行可见 · 共 <span data-term-total>0</span> 行</span>
  </div>

  <section class="card" data-block="terminal">
    <div class="card__body">
      <div class="term">
        <div class="term-head">
          <span class="term-lights" aria-hidden="true">
            <span class="term-light term-light--red"></span>
            <span class="term-light term-light--amber"></span>
            <span class="term-light term-light--green"></span>
          </span>
          <span class="term-title">freeload-gateway · system log</span>
          <span class="term-status" data-term-status><span data-term-status-text>连接中</span></span>
        </div>
        <div class="term-body" data-term-body role="log" aria-live="polite">
          <div class="term-empty">等待日志…</div>
        </div>
      </div>
    </div>
  </section>
</div>`;
}

function paint() {
  if (container) container.innerHTML = systemShell();
}

// ════════════════════════════════════════════════════════════
// SSE 订阅
// ════════════════════════════════════════════════════════════

function startTerminal() {
  if (termSubscription) termSubscription.abort();
  setTermStatus("connecting", "连接中");
  // since=0：让服务端把环形缓冲里的历史一次性补发（最多 2000 条）
  termSubscription = subscribeSse(SSE_URL, {
    onOpen: () => setTermStatus("live", "实时"),
    onEvent: (eventName, data) => {
      if (eventName === "log" && data && typeof data === "object") pushTermEntry(data);
    },
    onError: () => setTermStatus("offline", "已断开，重连中"),
  });
}

// ════════════════════════════════════════════════════════════
// 生命周期
// ════════════════════════════════════════════════════════════

export const meta = {
  title: "系统日志",
  subtitle: "进程内网关、任务、OAuth、部署与 API 事件（实时追加）",
  eyebrow: "SYSTEM LOGS",
};

export async function render(target) {
  container = target;
  // 每次进入重置会话状态
  termHistory = [];
  termQueue = [];
  pausedQueue = [];
  termTotalSeen = 0;
  termFlushQueued = false;
  /**
   * ★ 必须和 termFlushQueued 一起重置。
   *   两个都是「一帧最多做一次」的 rAF 节流标志。如果页面在 rAF 回调
   *   执行前被切走（destroy 不重置它），标志会永久停在 true ——
   *   下次进页面时「继续 (N)」的计数再也不更新，而且没有任何报错。
   *   这是「修 A 暴露 B」的典型：新增一个节流器就多了一个要清的状态。
   */
  pauseBadgeQueued = false;
  state.paused = false;
  state.query = "";

  bindAbort?.abort();
  bindAbort = new AbortController();
  const sig = { signal: bindAbort.signal };

  paint();
  redrawTerminal();

  target.addEventListener("input", (e) => {
    if (e.target.id === "term-search") {
      state.query = e.target.value.trim();
      redrawTerminal();
    }
  }, sig);

  target.addEventListener("change", (e) => {
    if (e.target.id === "term-level") {
      state.level = e.target.value;
      redrawTerminal();
      return;
    }
    if (e.target.id === "term-follow") {
      state.follow = e.target.checked;
      if (state.follow) scrollTermToBottom();
    }
  }, sig);

  target.addEventListener("click", async (e) => {
    if (e.target.closest("[data-term-pause]")) {
      state.paused = !state.paused;
      if (state.paused) {
        setTermStatus("idle", "已暂停（新日志先攒着，点继续显示）");
      } else {
        setTermStatus("live", "实时");
        flushPausedQueue();   // ★ 恢复时才把这批倒出来，见 pushTermEntry
      }
      // ★ 按钮文案随攒下的条数变化，统一由 refreshPauseButton 一处实现
      refreshPauseButton();
      return;
    }
    if (e.target.closest("[data-term-clear]")) {
      termHistory = [];
      termQueue = [];
      pausedQueue = [];
      termTotalSeen = 0;
      refreshPauseButton();
      redrawTerminal();
      return;
    }
    const line = e.target.closest(".term-line");
    if (line && !window.getSelection?.()?.toString()) {
      const time = line.querySelector(".term-time")?.textContent || "";
      const source = line.querySelector(".term-source")?.textContent || "";
      const level = line.querySelector(".term-level")?.textContent || "";
      const msg = line.querySelector(".term-msg")?.textContent || "";
      if (await copyText(`[${time}] [${source}] [${level}] ${msg}`)) {
        toast.info("已复制该行日志");
      }
    }
  }, sig);

  // ★ 用户往上翻看历史 → 取消自动滚动；滚回底部 → 自动恢复跟随。
  //   scroll 事件不冒泡，必须 capture 才能在容器上捕获内部终端窗口的滚动。
  target.addEventListener("scroll", () => {
    const follow = container?.querySelector("#term-follow");
    if (!follow) return;
    const atBottom = termAtBottom();
    if (follow.checked === atBottom) return;
    follow.checked = atBottom;
    state.follow = atBottom;
  }, { capture: true, signal: bindAbort.signal });

  startTerminal();
}

export function destroy() {
  if (termSubscription) termSubscription.abort();
  termSubscription = null;
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  termHistory = [];
  termQueue = [];
  pausedQueue = [];
  termTotalSeen = 0;
  termFlushQueued = false;
  pauseBadgeQueued = false;   // 同 render：rAF 节流标志必须一起清，见那里的注释
  state.paused = false;
  state.query = "";
  container = null;
}

// 供验收脚本调用的内部状态读取
export function __termDebug() {
  return { history: termHistory.length, queue: termQueue.length, paused: state.paused, pausedQueue: pausedQueue.length, totalSeen: termTotalSeen, level: state.level };
}
