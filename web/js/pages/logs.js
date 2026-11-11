import { errorFrameHtml } from "../frame.js";
import { esc, on } from "../dom.js";
import { apiGet } from "../api.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { createStore } from "../store.js";
import {
  familyMeta,
  PROVIDER_META,
  FAMILY_META,
  emptyState,
  loadingBlock,
  formatDateTime,
  errorMessage,
} from "../ui.js";

/**
 * 调用记录页：JSONL 日志的只读视图（不含提示词/响应正文）。
 * 过滤与分页都在服务端完成（/api/logs limit/offset/family/statusClass/model）。
 */

const PAGE_SIZES = [50, 100, 200];

const store = createStore({
  logs: [],
  total: 0,
  loading: true,
  error: null,
  family: "all",
  group: "all",
  keyId: "all",
  statusClass: "all",
  model: "",
  // 时间范围（YYYY-MM-DD，空串表示不限）。按业务时区（默认 Asia/Shanghai）
  // 由服务端换算后比较，避免把 UTC 服务器上的日界算错。
  from: "",
  to: "",
  datePreset: "all",
  page: 1, // 1 起始
  pageSize: 50,
  stats: null,
  // 长期报表（热力图/趋势）：来自按日聚合，与明细的 30 天保留解耦
  report: null,
  families: [],
});

/**
 * 把快捷预设换算成具体日期。
 * 统一按「本地日期」算——浏览器时区即用户视角，与服务端的 Asia/Shanghai 约定一致。
 */
function presetRange(preset) {
  const fmt = (d) => {
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const today = new Date();
  const daysAgo = (n) => {
    const d = new Date(today);
    d.setDate(d.getDate() - n);
    return d;
  };
  switch (preset) {
    case "today":
      return { from: fmt(today), to: fmt(today) };
    case "yesterday": {
      const y = daysAgo(1);
      return { from: fmt(y), to: fmt(y) };
    }
    case "7d":
      return { from: fmt(daysAgo(6)), to: fmt(today) };
    case "30d":
      return { from: fmt(daysAgo(29)), to: fmt(today) };
    default:
      return { from: "", to: "" };
  }
}

let container = null;
let unsubscribe = null;
let refreshHandler = null;
let searchDebounce = null;
let autoTimer = null;

function statusClass(status) {
  const n = Number(status);
  if (n >= 200 && n < 300) return "2xx";
  if (n >= 400 && n < 500) return "4xx";
  if (n >= 500) return "5xx";
  return "other";
}

function statusBadge(status) {
  const cls = statusClass(status);
  const tone = cls === "2xx" ? "pill-healthy" : cls === "4xx" ? "pill-misconfigured" : cls === "5xx" ? "pill-unreachable" : "pill-unknown";
  return `<span class="pill ${tone}">${esc(status ?? "—")}</span>`;
}

/** 调用方 key 展示：优先名称，其次 id；未识别时标明。 */
function keyLabel(row) {
  if (row.apiKeyName) return row.apiKeyName;
  if (row.apiKeyId) return String(row.apiKeyId).slice(0, 14);
  return "未识别";
}

/** 账号展示：优先用户备注（label），否则「provider · id 尾号」，不再只显示内部 id。 */
function accountLabel(row) {
  if (row.accountLabel) return row.accountLabel;
  if (row.provider) return row.provider;
  if (row.accountId) return String(row.accountId).slice(0, 14);
  return "—";
}

function rowHtml(row) {
  const family = row.family || "";
  const meta = family ? familyMeta(family) : { label: "—" };
  // 自定义渠道的 provider 是 `ch-<hash>`，显示出来对用户没有意义：
  // 有 channelName（用户自己起的渠道名）就用它，否则该位置留空。
  const channelText = family === "custom"
    ? (row.channelName || "")
    : (row.provider || "");
  return `<tr>
    <td class="nowrap muted">${esc(formatDateTime(row.ts))}</td>
    <td><span class="tag">${esc(row.protocol || "openai")}</span></td>
    <td>
      <div style="font-size:11.5px;color:var(--text-soft)">${esc(row.model || "—")}${row.thinkingLevel ? ` <span class="tag" title="思考强度">💭${esc(row.thinkingLevel)}</span>` : ""}</div>
      <div class="muted" style="font-size:10px">${esc(meta.label)}${channelText ? ` · ${esc(channelText)}` : ""}${row.groupName ? ` · 分组 ${esc(row.groupName)}` : ""}</div>
    </td>
    <td>
      <div style="font-size:11px">${esc(keyLabel(row))}</div>
      ${row.apiKeyId ? `<div class="muted mono" style="font-size:9.5px">${esc(String(row.apiKeyId).slice(0, 12))}</div>` : ""}
    </td>
    <td>
      <div style="font-size:11px">${esc(accountLabel(row))}</div>
      ${row.accountId ? `<div class="muted mono" style="font-size:9.5px">${esc(String(row.accountId).slice(0, 12))}</div>` : ""}
    </td>
    <td class="mono" style="font-size:10.5px">${esc(row.relayId ? String(row.relayId).slice(0, 12) : "直连")}${row.relayIp ? `<div class="muted">${esc(row.relayIp)}</div>` : ""}</td>
    <td>${statusBadge(row.status)}</td>
    <td class="mono" style="font-size:10.5px">${esc(fmtDuration(row.latencyMs))}<div class="muted" style="font-size:9.5px">首字 ${esc(fmtDuration(row.ttfbMs))}</div></td>
    <td class="mono" style="font-size:10.5px" title="${speedOf(row) == null ? "无足够数据（缺 usage / 首字节，或生成时长过短）" : `${esc(fmtDuration(genMsOf(row)))} 生成 ${esc(row.completionTokens)} tokens`}">${esc(fmtSpeed(speedOf(row)))}${speedOf(row) == null ? "" : '<span class="muted" style="font-size:9.5px"> t/s</span>'}</td>
    <td class="mono" style="font-size:10.5px">${row.promptTokens != null || row.completionTokens != null
      ? `${esc(row.promptTokens ?? "—")} / ${esc(row.completionTokens ?? "—")}${
          Number(row.cachedTokens) > 0 ? `<div class="muted" style="font-size:9.5px">缓存 ${esc(fmtNum(row.cachedTokens))}</div>` : ""
        }`
      : "—"}</td>
    ${/* 错误列（task-13 批 3b）：
          改前 overflow:visible + white-space:nowrap —— 文本比列宽时不换行也不省略，
          实测列宽 239px / scrollWidth 776px / title=null：
          内容直接被单元格边界硬裁（overflow:visible 会溢出到相邻列上方），
          而且没有 title，用户看不到完整错误 —— 「找一条失败请求想看原因」这条路径是断的。
          改后：hover 有 title 全文 + 超宽显示省略号（ellipsis）。
          为什么不改成多行：错误列表里一行一个请求，多行会把 50 行撑成上百行。
          为什么不加「点击展开」：logs 表格没有行展开机制，要新增 rowspan 逻辑，
          收益（看到全文）与 title 重叠，先做最小改动。 */ ""}
    <td class="logs-err" title="${esc(row.error || "")}">${esc(row.error || "")}</td>
  </tr>`;
}

/**
 * 输出速度（tok/s）—— 与后端 gateway/request-log.js 的 generationMs 同一套口径。
 *
 *   speed = completionTokens / (latencyMs - ttfbMs) × 1000
 *
 * 减掉首字节等待：ttfb 是「等上游开始吐字」的时间，不产出 token。
 * 生产实测最极端一例（deepseek-v4.1-flash，lat=6714 / ttfb=5727 / out=121）：
 *   排除首字节 122.59 tok/s，含首字节 18.02 tok/s —— 差 6.8 倍。
 *
 * 三条守卫（与后端逐条对齐，任一条不满足都返回 null → 页面显示「—」）：
 *   ① completionTokens / latencyMs / ttfbMs 任一缺失（上游不报 usage）
 *   ② latencyMs - ttfbMs <= 0（样本异常，会算出负速度）
 *   ③ 生成时长 < 50ms（首包抖动主导，实测 out=5/gen=10ms 会得出 500 tok/s 的虚高值）
 *
 * 前后端口径必须一致：这里改了，gateway/request-log.js 的 generationMs 也要同步。
 */
const SPEED_MIN_GEN_MS = 50;
function genMsOf(row) {
  const ct = row?.completionTokens;
  const lat = row?.latencyMs;
  const ttfb = row?.ttfbMs;
  if (ct == null || lat == null || ttfb == null) return null;
  const gen = Number(lat) - Number(ttfb);
  if (!Number.isFinite(gen) || gen <= 0 || gen < SPEED_MIN_GEN_MS) return null;
  if (!Number.isFinite(Number(ct)) || Number(ct) <= 0) return null;
  return gen;
}
/** 明细行的速度：不能算就返回 null（调用方渲染「—」）。 */
function speedOf(row) {
  const gen = genMsOf(row);
  if (gen == null) return null;
  return Number(row.completionTokens) / gen * 1000;
}
/** 速度展示：一位小数 + 单位；不可算时「—」。 */
function fmtSpeed(v) {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  return `${Number(v).toFixed(1)}`;
}
/**
 * 秒/毫秒自适应：日志里既有 120ms 也有 26000ms，
 * 统一按 ms 显示会变成「26000 ms」这种难读的串。
 */
function fmtDuration(ms) {
  if (ms == null) return "—";
  const n = Number(ms);
  if (!Number.isFinite(n)) return "—";
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
}

/** 数字格式化：万级缩写，避免统计表被长数字撑爆。 */
function fmtNum(value) {
  const n = Number(value) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function statsCard(label, value, hint = "") {
  return `<div class="stat-card">
    <div class="stat-label">${esc(label)}</div>
    <div class="stat-value">${esc(value)}</div>
    ${hint ? `<div class="stat-hint muted">${esc(hint)}</div>` : ""}
  </div>`;
}

/** 命中率展示：后端无输入量时返回 null（不显示 0%，避免与「没有缓存」混淆）。 */
function fmtRate(rate) {
  if (rate == null || !Number.isFinite(Number(rate))) return "—";
  return `${Number(rate).toFixed(1)}%`;
}

const TALLY_HEAD = `<tr><th>名称</th><th>请求</th><th>成功</th><th>失败</th><th>输入 tokens</th><th>输出 tokens</th><th class="col-num">输出速度</th><th>缓存命中</th><th>命中率</th><th>合计</th></tr>`;
function tallyRows(list, nameKey, nameOf) {
  return list
    .map((item) => `<tr>
      <td style="font-size:11.5px">${esc(nameOf(item))}</td>
      <td class="mono">${fmtNum(item.requests)}</td>
      <td class="mono">${fmtNum(item.success)}</td>
      <td class="mono">${fmtNum(item.failed)}</td>
      <td class="mono">${fmtNum(item.promptTokens)}</td>
      <td class="mono">${fmtNum(item.completionTokens)}</td>
      <td class="mono" title="${item.speedSamples ? `${esc(item.speedSamples)} 条样本的加权平均` : "没有可参与计算的样本"}">${esc(fmtSpeed(item.tokensPerSec))}${item.tokensPerSec == null ? "" : '<span class="muted" style="font-size:9.5px"> t/s</span>'}</td>
      <td class="mono">${fmtNum(item.cachedTokens)}</td>
      <td class="mono">${esc(fmtRate(item.cacheHitRate))}</td>
      <td class="mono">${fmtNum(item.totalTokens)}</td>
    </tr>`)
    .join("");
}

/**
 * 用量统计与长期报表（**合并为一个面板**）。
 *
 * ── 为什么是两块而不是合成一组数字 ──────────────────────────
 * 两边的**口径不同**，混在一张卡片里会算错账：
 *   · 「当前筛选」= 明细日志按上方筛选条件（渠道/状态/模型/日期）命中的记录
 *   · 「历史区间」= 按日聚合表（`request-daily.json`），**不吃筛选条件**，
 *     而且明细只留 30 天、聚合留 400 天，所以同一个「请求数」在两个口径下
 *     本来就不是一个数。
 * 合并的目标是省掉「两个大面板 + 两套标题 + 滚两屏」的重复，所以做成
 * 一个面板内的两块，各自标清口径；而不是把两组数字硬凑成一组。
 *
 * ── 分工 ────────────────────────────────────────────────────
 * 当前筛选：回答「我刚才筛出来的这批请求花了多少额度」→ 三张饼图 + 明细表
 * 历史区间：回答「长期趋势如何、有没有断档」→ 趋势柱 + 365 天热力图
 * 区间切换（7d/30d/90d/all）只作用于历史这一块。
 */
function usageSection(s) {
  const stats = s.stats;
  const report = s.report;
  const t = stats?.totals || {};
  const rt = report?.totals || {};
  const successRate = t.requests > 0 ? ((t.success / t.requests) * 100).toFixed(1) : "0.0";
  const reportSuccessRate = rt.requests > 0 ? ((rt.success / rt.requests) * 100).toFixed(1) : "0.0";

  const table = (title, list, nameOf) => `<div class="stats-block">
      <div class="stats-block-title">${esc(title)}</div>
      ${list.length === 0
        ? `<div class="muted" style="font-size:11.5px">暂无数据</div>`
        : `<div style="overflow-x:auto"><table class="table table-compact">
            <thead>${TALLY_HEAD}</thead>
            <tbody>${tallyRows(list, null, nameOf)}</tbody>
          </table></div>`}
    </div>`;

  // 有饼图时表格折叠进 <details>：饼图回答「谁占大头」，表格回答「具体多少」，
  // 默认只展开饼图能让这一屏装得下三张图 + 关键指标
  const tableLazy = (title, list, nameOf) => (list.length === 0
    ? table(title, list, nameOf)
    : `<details class="stats-details">
        <summary>${esc(title)}明细（${list.length} 项）</summary>
        ${table(title, list, nameOf)}
      </details>`);

  const providerPie = pieChart(stats?.byProvider || [], providerNameOf, { clickable: true });
  const groupPie = pieChart(stats?.byGroup || [], (item) => item.group || "未分组", {
    clickable: true,
    kind: "group",
    filterOf: (item) => item.group || "unknown",
  });
  const keyPie = pieChart(stats?.byKey || [], (item) => item.keyName || item.keyId, {
    clickable: true,
    kind: "key",
    filterOf: (item) => item.keyId || "unknown",
  });

  // ── 历史区间：趋势柱 + 热力图 ──
  const trend = report?.dailyTrend || [];
  const heatmap = report?.heatmap || [];
  const maxDay = Math.max(1, ...trend.map((d) => d.requests));
  const bars = trend.map((d) => {
    const h = Math.max(2, Math.round((d.requests / maxDay) * 56));
    const tone = d.failed > 0 && d.success === 0 ? "is-bad" : d.requests > 0 ? "is-ok" : "is-empty";
    return `<div class="trend-bar ${tone}" style="height:${h}px" title="${esc(d.date)}：${d.requests} 请求 / ${fmtNum(d.tokens)} tokens"></div>`;
  }).join("");
  const maxHeat = Math.max(1, ...heatmap.map((d) => d.requests));
  const levelOf = (n) => {
    if (n <= 0) return 0;
    const ratio = n / maxHeat;
    if (ratio > 0.75) return 4;
    if (ratio > 0.5) return 3;
    if (ratio > 0.25) return 2;
    return 1;
  };
  const cells = heatmap.map((d) =>
    `<span class="heat-cell lv${levelOf(d.requests)}" title="${esc(d.date)}：${d.requests} 请求 / ${fmtNum(d.tokens)} tokens"></span>`
  ).join("");

  if (!stats && !report) {
    // 筛选行常驻（它驱动下方请求记录列表），统计区空数据时也不消失
    return `<section class="panel">
      <div class="panel-head">
        <div><div class="panel-title">用量统计</div><div class="panel-desc">统计 / 记录 / 趋势共用同一筛选与时间轴</div></div>
      </div>
      <div class="panel-body">
        ${logsFilterBar(s)}
        <p class="muted" style="font-size:11.5px;margin-top:10px">当前筛选下暂无用量数据。</p>
      </div>
    </section>`;
  }

  // 数据带提到 .stack 直接子级，与其余 12 页结构一致。
  // 原来它被包在 <section class="pnl"> 内部（pnl-head | pnl-body | strip | pnl-body），
  // 是 task-4 迁移时留下的层级错位：数据带是「页级摘要」，
  // 不该塞进「用量统计」这个分析模块里。提到外层后移动端的
  // `.stack > .strip` 2 列网格选择器才能覆盖到这一页。
  const stripHtml = `<div class="strip">
      <div class="strip-cell">
        <div class="strip-label">请求</div>
        <div class="strip-value">${fmtNum(t.requests)}</div>
        <div class="strip-sub">成功 ${fmtNum(t.success)} · 失败 ${fmtNum(t.failed)}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">成功率</div>
        <div class="strip-value ${Number(successRate) < 95 && t.requests ? "is-warn" : ""}">${successRate}%</div>
        <div class="strip-sub">${t.requests ? "当前筛选" : "无请求"}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">失败</div>
        <div class="strip-value ${t.failed ? "is-bad" : ""}">${fmtNum(t.failed)}</div>
        <div class="strip-sub">${t.failed ? "下方筛失败可查" : "无失败"}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">输入 tokens</div>
        <div class="strip-value">${fmtNum(t.promptTokens)}</div>
        <div class="strip-sub">${t.cachedTokens ? `缓存命中 ${fmtNum(t.cachedTokens)}` : "无缓存数据"}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">输出 tokens</div>
        <div class="strip-value">${fmtNum(t.completionTokens)}</div>
        <div class="strip-sub">${stats?.recordsWithCache ? `${stats.recordsWithCache} 条有命中` : "上游未报缓存"}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">缓存命中率</div>
        <div class="strip-value">${fmtRate(stats?.cacheHitRate ?? t.cacheHitRate)}</div>
        <div class="strip-sub">cached / prompt</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">总 tokens</div>
        <div class="strip-value">${fmtNum(t.totalTokens)}</div>
        <div class="strip-sub">入 + 出</div>
      </div>
    </div>`;

  return `${stripHtml}<section class="pnl">
    <div class="pnl-head">
      <div>
        <div class="pnl-title">用量统计</div>
        <div class="pnl-desc">统计 / 请求记录 / 历史趋势共用同一筛选与时间轴 · 历史来自按日聚合（明细清理后仍在）</div>
      </div>
      ${stats?.recordsWithoutUsage ? `<span class="bdg is-plain is-muted" title="部分上游 SSE 不返回 usage（如 loomy），这些请求不计 token">${esc(stats.recordsWithoutUsage)} 条无 usage</span>` : ""}
    </div>
    <div class="pnl-body">
      ${logsFilterBar(s)}
    </div>
    <div class="pnl-body">
      ${providerPie || groupPie || keyPie
        ? `<div class="pie-grid">
            ${providerPie ? `<div class="stats-block"><div class="stats-block-title">按渠道（token 占比）</div>${providerPie}</div>` : ""}
            ${groupPie ? `<div class="stats-block"><div class="stats-block-title">按分组（token 占比）</div>${groupPie}</div>` : ""}
            ${keyPie ? `<div class="stats-block"><div class="stats-block-title">按 API Key（token 占比）</div>${keyPie}</div>` : ""}
          </div>`
        : ""}
      ${tableLazy("按 API Key", stats.byKey || [], (item) => item.keyName || item.keyId)}
      ${tableLazy("按渠道", stats.byProvider || [], providerNameOf)}
      ${tableLazy("按分组", stats.byGroup || [], (item) => item.group || "未分组")}

      ${stats && report ? `<div class="scope-divider"></div>` : ""}

      ${report ? `
      <div class="scope-head">
        <span class="scope-badge scope-badge-history">历史趋势</span>
        <span class="muted" style="font-size:11px">${esc(report.startDate)} ~ ${esc(report.endDate)} · 跟随同一时间筛选 · 按日聚合</span>
      </div>
      <div class="stat-grid stat-grid-auto">
        ${statsCard("请求数", fmtNum(rt.requests), `成功 ${fmtNum(rt.success)} · 失败 ${fmtNum(rt.failed)}`)}
        ${statsCard("成功率", `${reportSuccessRate}%`)}
        ${statsCard("总 tokens", fmtNum(rt.totalTokens))}
        ${statsCard("连续使用", `${report.streak || 0} 天`, "今天没请求不算断")}
        ${statsCard("缓存命中率", fmtRate(report.cacheHitRate), "按区间内 cached/prompt")}
        ${statsCard("主力模型", report.topModel || "—")}
      </div>
      <div class="stats-block">
        <div class="stats-block-title">按日趋势</div>
        ${trend.length ? `<div class="trend-chart">${bars}</div>` : `<div class="muted" style="font-size:11.5px">这个区间还没有记录</div>`}
      </div>
      <div class="stats-block">
        <div class="stats-block-title">365 天活跃热力图</div>
        <div class="heat-map">${cells}</div>
        <div class="heat-legend">
          <span class="muted">少</span>
          ${[0, 1, 2, 3, 4].map((lv) => `<span class="heat-cell lv${lv}"></span>`).join("")}
          <span class="muted">多</span>
        </div>
      </div>
      ` : ""}
    </div>
  </section>`;
}

/** 统计面板内的筛选行（状态 / 模型搜索 / 时间预设与区间 / 自动刷新 / 刷新）。 */
function logsFilterBar(s) {
  const selectedKeyLabel = s.stats?.byKey?.find((item) => item.keyId === s.keyId)?.keyName || s.keyId;
  return `<div class="model-toolbar logs-filter">
    <select id="log-status" style="width:auto;min-width:120px">
      <option value="all" ${s.statusClass === "all" ? "selected" : ""}>全部状态</option>
      <option value="2xx" ${s.statusClass === "2xx" ? "selected" : ""}>成功 2xx</option>
      <option value="4xx" ${s.statusClass === "4xx" ? "selected" : ""}>客户端 4xx</option>
      <option value="5xx" ${s.statusClass === "5xx" ? "selected" : ""}>服务端 5xx</option>
    </select>
    <div class="search-box">
      ${icon("search", 15)}
      <input type="search" id="log-search" placeholder="按模型过滤…" value="${esc(s.model)}" autocomplete="off" aria-label="按模型过滤调用记录">
    </div>
    <div class="date-range">
      <input type="date" id="log-from" value="${esc(s.from)}" title="开始日期（含）">
      <span class="muted">至</span>
      <input type="date" id="log-to" value="${esc(s.to)}" title="结束日期（含）">
      <div class="date-presets">
        ${[["today", "今天"], ["yesterday", "昨天"], ["7d", "近 7 天"], ["30d", "近 30 天"], ["all", "全部"]]
          .map(([key, label]) => `<button type="button" class="tab-chip ${s.datePreset === key ? "active" : ""}" data-date-preset="${key}">${label}</button>`)
          .join("")}
      </div>
    </div>
    ${s.group !== "all" ? `<button type="button" class="tab-chip active" data-log-clear-group title="取消分组筛选">分组：${esc(s.group === "unknown" ? "未分组" : s.group)} ×</button>` : ""}
    ${s.keyId !== "all" ? `<button type="button" class="tab-chip active" data-log-clear-key title="取消 API Key 筛选">Key：${esc(selectedKeyLabel)} ×</button>` : ""}
    <label class="muted" style="display:flex;align-items:center;gap:6px;font-size:11.5px;white-space:nowrap">
      <input type="checkbox" data-log-auto ${s.auto ? "checked" : ""}> 自动刷新
    </label>
    <span class="muted" style="font-size:10.5px;margin-left:auto">更新于 ${esc(String(s.updatedAt || "").slice(11, 19) || "—")}</span>
  </div>`;
}

/**
 * 渠道 id → 可读名。
 *
 * 日志里的 `provider` 列可能是**三种粒度**的 id，必须依次试：
 *   1. provider id（`codebuddy-cn` / `opencode-go` / `zcode-bigmodel`）→ PROVIDER_META
 *   2. family id（`loomy` / `trae` / `xiaohuanxiong`）→ FAMILY_META
 *   3. 自定义渠道（`ch-xxxx`）→ 日志页拿不到渠道列表，退成「自定义渠道」
 * 只查 family 会把 `codebuddy-cn` 原样吐出来 —— 上次就是这么漏的。
 */
function providerLabelOf(provider) {
  const id = String(provider || "");
  if (!id || id === "unknown") return "未识别";
  if (id.startsWith("ch-")) return "自定义渠道";
  const providerEntry = PROVIDER_META[id];
  if (providerEntry?.label) return providerEntry.label;
  const familyEntry = FAMILY_META[id];
  if (familyEntry?.label) return familyEntry.label;
  return id;
}

/**
 * 渠道维度条目 → 可读名：自定义渠道用用户起的名字（`channelName`），
 * 每个渠道一个扇区；其余走 providerLabelOf。
 */
function providerNameOf(item) {
  const id = String(item?.provider || "");
  const isCustom = id.startsWith("ch-") || id === "custom";
  if (isCustom && item?.channelName) return item.channelName;
  return providerLabelOf(id);
}

/**
 * 饼图（SVG 手绘，不引图表库）。
 *
 * ── 为什么自己画而不是引 echarts/chart.js ──────────────────
 * 这里只需要「按 token 占比分扇区 + 悬停读数」，一个环形图不到 60 行代码。
 * 引一个几百 KB 的图表库只为一张饼图，会让管理台首屏变重（这台的服务器还在
 * 跑代理，不该为一张图多加载一份运行时）。
 *
 * ── 口径 ────────────────────────────────────────────────────
 * 占比按 `totalTokens` 算（不是请求数）：用户关心的是「额度花在哪」，
 * 一次请求可能只占很小 token 但次数很多，按次数画会误导。
 * 全部为 0 时返回空串，由调用方显示「暂无数据」—— 画一个全是 0 的圆环
 * 会被读成「都差不多」，实际含义是「没有 token 数据」。
 */
export function pieChart(items, nameOf, { size = 168, thickness = 30, field = "totalTokens", clickable = false, kind = "provider", filterOf = (item) => item?.provider } = {}) {
  const values = items
    .map((item) => ({ item, label: nameOf(item), value: Number(item[field]) || 0 }))
    .filter((entry) => entry.value > 0)
    .sort((a, b) => b.value - a.value);
  const total = values.reduce((acc, entry) => acc + entry.value, 0);
  if (total <= 0) return "";

  // 超过 8 项时把尾部合并成「其他」：图例太长会让图看不清，也让扇区细得点不到
  const MAX = 8;
  let shown = values;
  if (values.length > MAX) {
    const head = values.slice(0, MAX - 1);
    const tail = values.slice(MAX - 1);
    const tailTotal = tail.reduce((acc, entry) => acc + entry.value, 0);
    shown = [...head, { item: null, label: `其他（${tail.length} 项）`, value: tailTotal }];
  }

  const cx = size / 2;
  const cy = size / 2;
  const r = size / 2 - 2;
  const inner = r - thickness;
  const TONES = 8;

  let angle = -Math.PI / 2; // 从 12 点方向开始
  const slices = shown.map((entry, index) => {
    const sweep = (entry.value / total) * Math.PI * 2;
    const from = angle;
    const to = angle + sweep;
    angle = to;
    // 整圆（只有一项）时画两个半圆，否则 arc 的起终点重合会画不出来
    const large = sweep > Math.PI ? 1 : 0;
    const x1 = cx + r * Math.cos(from);
    const y1 = cy + r * Math.sin(from);
    const x2 = cx + r * Math.cos(to);
    const y2 = cy + r * Math.sin(to);
    const ix1 = cx + inner * Math.cos(to);
    const iy1 = cy + inner * Math.sin(to);
    const ix2 = cx + inner * Math.cos(from);
    const iy2 = cy + inner * Math.sin(from);
    const path = shown.length === 1
      // 单项：外圈顺时针一整圈 + 内圈逆时针一整圈（两个半圆拼）
      ? `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx} ${cy + r} A ${r} ${r} 0 1 1 ${cx} ${cy - r}`
        + ` Z M ${cx} ${cy - inner} A ${inner} ${inner} 0 1 0 ${cx} ${cy + inner} A ${inner} ${inner} 0 1 0 ${cx} ${cy - inner} Z`
      : `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`
        + ` L ${ix1.toFixed(2)} ${iy1.toFixed(2)} A ${inner} ${inner} 0 ${large} 0 ${ix2.toFixed(2)} ${iy2.toFixed(2)} Z`;
    const pct = ((entry.value / total) * 100).toFixed(1);
    const filterKey = clickable && entry.item ? String(filterOf(entry.item) ?? "") : "";
    return `<path d="${path}" class="pie-slice tone-${index % TONES}" fill-rule="evenodd"
        ${filterKey ? `data-pie-filter="${esc(filterKey)}" data-pie-kind="${esc(kind)}"` : ""}
        data-pie-hit="${esc(entry.label)}|${fmtNum(entry.value)}|${pct}">
        <title>${esc(entry.label)}：${fmtNum(entry.value)} tokens（${pct}%）</title>
      </path>`;
  }).join("");

  const legend = shown.map((entry, index) => {
    const pct = ((entry.value / total) * 100).toFixed(1);
    const filterKey = clickable && entry.item ? String(filterOf(entry.item) ?? "") : "";
    return `<div class="pie-legend-row"${filterKey ? ` data-pie-filter="${esc(filterKey)}" data-pie-kind="${esc(kind)}"` : ""}>
      <span class="pie-dot tone-${index % TONES}"></span>
      <span class="pie-legend-name" title="${esc(entry.label)}">${esc(entry.label)}</span>
      <span class="pie-legend-pct">${pct}%</span>
      <span class="pie-legend-val mono">${fmtNum(entry.value)}</span>
    </div>`;
  }).join("");

  return `<div class="pie-wrap">
    <svg class="pie" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" role="img" aria-label="用量占比">
      ${slices}
      <text x="${cx}" y="${cy - 4}" text-anchor="middle" class="pie-center-label">总 tokens</text>
      <text x="${cx}" y="${cy + 14}" text-anchor="middle" class="pie-center-value">${fmtNum(total)}</text>
    </svg>
    <div class="pie-legend">${legend}</div>
  </div>`;
}

function totalPages(s) {
  return Math.max(1, Math.ceil((s.total || 0) / s.pageSize));
}

/** 页码序列：始终显示首末页，当前页前后各 1 页，其余用 … 折叠。 */
function pageList(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const set = new Set([1, 2, current - 1, current, current + 1, total - 1, total]);
  const pages = [...set].filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);
  const out = [];
  let prev = 0;
  for (const p of pages) {
    if (p - prev > 1) out.push("…");
    out.push(p);
    prev = p;
  }
  return out;
}

function pagerHtml(s) {
  const total = totalPages(s);
  if (total <= 1) return "";
  const btn = (page, label, { disabled = false, active = false } = {}) =>
    `<button type="button" class="btn btn-sm ${active ? "btn-primary" : ""}" data-log-page="${page}" ${disabled ? "disabled" : ""}>${label}</button>`;
  const items = pageList(s.page, total).map((p) =>
    p === "…" ? `<span class="muted" style="padding:0 2px">…</span>` : btn(p, String(p), { active: p === s.page })
  );
  const from = (s.page - 1) * s.pageSize + 1;
  const to = Math.min(s.page * s.pageSize, s.total);
  return `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px">
    <span class="muted" style="font-size:11px">第 ${from}–${to} 条 / 共 ${s.total} 条</span>
    <div style="display:flex;align-items:center;gap:4px;margin-left:auto">
      ${btn(s.page - 1, "‹", { disabled: s.page <= 1 })}
      ${items.join("")}
      ${btn(s.page + 1, "›", { disabled: s.page >= total })}
      <select id="log-page-size" style="width:auto;min-width:88px;margin-left:6px">
        ${PAGE_SIZES.map((n) => `<option value="${n}" ${s.pageSize === n ? "selected" : ""}>${n} 条/页</option>`).join("")}
      </select>
    </div>
  </div>`;
}

/**
 * 渠道筛选标签：由服务端返回的「日志中出现过的 family」动态生成，
 * 不再写死列表——否则新增渠道（minimax / qoder…）永远不出现在筛选里。
 * 已隐藏渠道（如 CatPaw）由服务端 listLoggedFamilies 按 catalog 的 hidden 剔除，
 * 前端不再维护第二份名单。
 */
/**
 * 渠道筛选标签。
 *
 * 渠道会越来越多（现在已 14+），平铺一长条既占空间又要横向拖。
 * 排序与收纳规则：
 *   1. 按请求量降序 —— 常用渠道永远在最左边
 *   2. 「未知」固定排最后 —— 兜底分组，混在中间打断阅读
 *   3. 前 N 个直接展示，其余收进「更多」下拉 —— 避免无限拉长
 */
const VISIBLE_TABS = 8;

function familyTabs(s) {
  const list = (s.families || []).filter((item) => item.family !== "unknown");
  const unknown = (s.families || []).find((item) => item.family === "unknown");
  const sorted = [...list].sort((a, b) => {
    const byCount = (Number(b.count) || 0) - (Number(a.count) || 0);
    if (byCount !== 0) return byCount;
    return String(a.family).localeCompare(String(b.family));
  });
  if (unknown) sorted.push(unknown);

  const all = sorted.map((item) => ({
    id: item.family,
    // 自定义渠道拆分后的 key 是 `custom:<渠道名>`，服务端会带 label；
    // familyMeta() 认不出这种 key，直接用服务端给的 label。
    label: item.family === "unknown"
      ? "未知"
      : item.label || familyMeta(item.family).label || item.family,
    count: item.count,
    custom: String(item.family).startsWith("custom:"),
  }));

  // 当前选中的渠道必须在可见列表里，否则用户切到「更多」里的项后标签会消失
  const pinned = all.filter((t) => t.id === s.family);
  const rest = all.filter((t) => t.id !== s.family);
  const visible = [...pinned, ...rest].slice(0, VISIBLE_TABS);
  const overflow = all.filter((t) => !visible.some((v) => v.id === t.id));

  // 渠道名可能很长（自定义渠道尤甚），直接铺开会把整行挤爆。
  // 这里不切字符串（中英文宽度差异大，切了也不准），而是加 .tab-label
  // 交给 CSS 的 max-width + ellipsis 截断，完整值放 title。
  const renderTab = (tab) =>
    `<button type="button" class="tab ${s.family === tab.id ? "active" : ""}${tab.custom ? " tab-custom" : ""}" data-log-family="${esc(tab.id)}" title="${esc(tab.label)}${tab.count ? `：${tab.count} 条` : ""}"><span class="tab-label">${esc(tab.label)}</span>${tab.count ? `<span class="tab-count">${tab.count}</span>` : ""}</button>`;

  const more = overflow.length
    ? `<select class="tab-more" data-log-family-select title="更多渠道">
        <option value="">更多（${overflow.length}）</option>
        ${overflow.map((t) => `<option value="${esc(t.id)}" ${s.family === t.id ? "selected" : ""}>${esc(t.label)}${t.count ? ` (${t.count})` : ""}</option>`).join("")}
      </select>`
    : "";

  const allTab = `<button type="button" class="tab ${s.family === "all" ? "active" : ""}" data-log-family="all" title="全部：${s.total || 0} 条">全部</button>`;
  return allTab + visible.map(renderTab).join("") + more;
}

function view(s) {
  if (s.loading && s.logs.length === 0) {
    return `<div class="panel"><div class="panel-body">${loadingBlock(5)}</div></div>`;
  }
  if (s.error && s.logs.length === 0) {
    // 错误态保留页面框架（改前裸 panel 让整页塌到 347px）
    return errorFrameHtml("logs", emptyState({
      iconName: "alert",
      title: "日志加载失败",
      text: s.error,
      action: `<button type="button" class="btn btn-primary" data-act="reload">${icon("refresh", 14)} 重试</button>`,
    }));
  }

  return `<div class="stack">
    <div class="model-toolbar">
      <div class="tabs-scroll"><div class="tabs">${familyTabs(s)}</div></div>
      <button type="button" class="btn btn-sm" data-act="reload">${icon("refresh", 13)} 刷新</button>
    </div>

    ${usageSection(s)}

    <section class="pnl">
      <div class="pnl-head">
        <div><div class="pnl-title">请求记录</div><div class="pnl-desc">与上方统计共用同一筛选 · 只记录元数据，不保存提示词、响应正文或凭据 · 保留最近 30 天</div></div>
        <span class="bdg is-plain num">${s.total} 条</span>
      </div>
      ${s.logs.length === 0
        ? `<div class="pnl-body">${emptyState({ iconName: "activity", title: "暂无记录", text: "发起一次 /v1/chat/completions 或 /v1/messages 请求后，这里会出现耗时、状态和账号信息。" })}</div>`
        : `<div class="tbl-wrap"><table class="tbl logs-tbl">
            <thead><tr>
              <th>时间</th><th>协议</th><th>模型 / 渠道</th><th>API Key</th><th>账号</th><th>中继</th>
              <th>状态</th><th class="col-num">耗时</th><th class="col-num">速度</th><th class="col-num">tokens 入/出</th><th>错误</th>
            </tr></thead>
            <tbody>${s.logs.map(rowHtml).join("")}</tbody>
          </table></div>
          ${pagerHtml(s)}`}
    </section>
  </div>`;
}

async function refresh() {
  const s = store.get();
  const offset = (s.page - 1) * s.pageSize;
  const filterParams = new URLSearchParams();
  if (s.family !== "all") filterParams.set("family", s.family);
  if (s.group !== "all") filterParams.set("group", s.group);
  if (s.keyId !== "all") filterParams.set("keyId", s.keyId);
  if (s.statusClass !== "all") filterParams.set("statusClass", s.statusClass);
  if (s.model) filterParams.set("model", s.model);
  // 时间范围同时作用于列表与统计，保证两处口径一致
  if (s.from) filterParams.set("from", s.from);
  if (s.to) filterParams.set("to", s.to);
  const params = new URLSearchParams(filterParams);
  params.set("limit", String(s.pageSize));
  params.set("offset", String(offset));
  try {
    const [data, stats, report] = await Promise.all([
      apiGet(`/api/logs?${params.toString()}`),
      apiGet(`/api/logs/stats?${filterParams.toString()}`).catch(() => null),
      // 报表跟随同一个时间区间（from/to 优先于 range）：明细/统计/历史三处一个时间轴，
      // 不再有「顶部筛选一套、报表 tabs 另一套」的冲突。
      apiGet(`/api/logs/report?${filterParams.toString()}`).catch(() => null),
    ]);
    store.set({
      logs: data.logs || [],
      total: data.total || 0,
      loading: false,
      error: null,
      stats,
      report,
      families: stats?.families || [],
      // 数据收缩后当前页可能越界，拉回最后一页
      page: Math.min(s.page, Math.max(1, Math.ceil((data.total || 0) / s.pageSize))),
    });
  } catch (err) {
    store.set({ loading: false, error: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

function renderView() {
  if (!container) return;
  const active = document.activeElement;
  const searchWasFocused = active && active.id === "log-search";
  const caret = searchWasFocused ? active.selectionStart : 0;
  container.innerHTML = view(store.get());
  if (searchWasFocused) {
    const next = container.querySelector("#log-search");
    if (next) {
      next.focus();
      const pos = Math.min(caret, next.value.length);
      next.setSelectionRange(pos, pos);
    }
  }
}

function bind() {
  // 切渠道 / 状态 = 新过滤，回第 1 页并立即重拉
  on(container, "click", "[data-log-family]", async (_e, el) => {
    store.set({ family: el.dataset.logFamily, page: 1, loading: true });
    await refresh();
  });
  // 「更多」下拉：收纳超出前 8 个的渠道
  on(container, "change", "[data-log-family-select]", async (_e, el) => {
    if (!el.value) return;
    store.set({ family: el.value, page: 1, loading: true });
    await refresh();
  });
  on(container, "change", "#log-status", async (_e, el) => {
    store.set({ statusClass: el.value, page: 1, loading: true });
    await refresh();
  });
  // 时间范围：手动改日期后清掉预设高亮（用户已脱离快捷选项）
  on(container, "input", "#log-from", async (_e, el) => {
    store.set({ from: el.value || "", datePreset: "", page: 1, loading: true });
    await refresh();
  });
  on(container, "input", "#log-to", async (_e, el) => {
    store.set({ to: el.value || "", datePreset: "", page: 1, loading: true });
    await refresh();
  });
  // 快捷日期：今天 / 昨天 / 近 7 天 / 近 30 天 / 全部
  on(container, "click", "[data-date-preset]", async (_e, el) => {
    const preset = el.dataset.datePreset;
    const range = presetRange(preset);
    // 先置 loading：否则 store.set 会立刻用旧数据重绘一次，
    // 用户看到「表格没变」，以为筛选没生效、还要再点一次刷新。
    store.set({ ...range, datePreset: preset, page: 1, loading: true });
    await refresh();
  });
  // 饼图扇区/图例点击 = 按渠道、分组或 API Key 筛选（再点一次取消）。
  on(container, "click", "[data-pie-filter]", async (_e, el) => {
    const kind = el.dataset.pieKind || "provider";
    const stateKey = kind === "group" ? "group" : kind === "key" ? "keyId" : "family";
    const value = el.dataset.pieFilter;
    const current = store.get()[stateKey];
    const next = current === value ? "all" : value;
    store.set({ [stateKey]: next, page: 1, loading: true });
    await refresh();
  });
  on(container, "click", "[data-log-clear-group]", async () => {
    store.set({ group: "all", page: 1, loading: true });
    await refresh();
  });
  on(container, "click", "[data-log-clear-key]", async () => {
    store.set({ keyId: "all", page: 1, loading: true });
    await refresh();
  });
  // 模型搜索防抖后回第 1 页重新拉取
  on(container, "input", "#log-search", (_e, el) => {
    store.set({ model: el.value });
    if (searchDebounce) clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      store.set({ page: 1 });
      refresh();
    }, 350);
  });
  on(container, "click", "[data-act='reload']", () => refresh());
  // 翻页 / 改页大小只改状态不会自动重拉，必须在提交后显式 refresh()
  on(container, "click", "[data-log-page]", async (_e, el) => {
    const page = Number(el.dataset.logPage);
    if (!Number.isFinite(page) || page < 1 || page === store.get().page) return;
    store.set({ page });
    await refresh();
  });
  on(container, "change", "#log-page-size", async (_e, el) => {
    store.set({ pageSize: Number(el.value) || 50, page: 1 });
    await refresh();
  });
  // 自动刷新：勾选后每 15 秒静默拉一次（此前这个勾选框是装饰品，没绑任何逻辑）
  on(container, "change", "[data-log-auto]", (_e, el) => {
    store.set({ auto: el.checked });
    syncAutoTimer();
  });
}

function syncAutoTimer() {
  if (autoTimer) {
    clearInterval(autoTimer);
    autoTimer = null;
  }
  if (container && store.get().auto) {
    autoTimer = setInterval(() => {
      // 用户正在输入筛选时跳过，避免打字被打断
      const active = document.activeElement;
      if (active && (active.id === "log-search" || active.id === "log-from" || active.id === "log-to")) return;
      refresh();
    }, 15_000);
  }
}

export async function render(target) {
  container = target;
  unsubscribe = store.subscribe(renderView);
  bind();
  renderView();
  refreshHandler = () => refresh();
  document.addEventListener("app:refresh", refreshHandler);
  syncAutoTimer();
  await refresh();
}

export function destroy() {
  if (autoTimer) clearInterval(autoTimer);
  autoTimer = null;
  if (searchDebounce) clearTimeout(searchDebounce);
  searchDebounce = null;
  if (refreshHandler) document.removeEventListener("app:refresh", refreshHandler);
  refreshHandler = null;
  if (unsubscribe) unsubscribe();
  unsubscribe = null;
  container = null;
}
