/**
 * 调用记录页（pages-v2，C4 批 3）
 *
 * ── 页面类型：**列表型 + 统计型**（Lead 确认；不是「终端型」——
 *    无 xterm / 无行流渲染 / 无前端 SSE。system-logs 才是终端型，在 console-pages.js）
 *
 * ── 从旧实现逐函数搬（语义不变，只换 store → 本地 state）
 * ── 函数地图（按出现顺序；★ = 有历史修复，改动前先读函数内注释）
 *   presetRange        今天的日期快捷区间
 *   statusClass        2xx / 4xx / 5xx / other
 *   statusBadge
 *   keyLabel           调用方 key 展示
 *   accountLabel
 *   genMsOf            ★ 四条守卫（生成段可计算性：缺字段 / gen<=0 / gen<50ms / 速度>500）
 *   speedOf            ★ 生成段口径优先，算不出时回退总体吞吐
 *   speedIsFallback    ★ 该行是否用的回退口径（渲染层据此加 ~）
 *   fmtSpeed
 *   fmtDuration        ★ 秒/毫秒自适应
 *   fmtNum
 *   statsCard
 *   fmtRate
 *   rowHtml            ★ 表格行（速度列 / 耗时两行 / 错误列 title+ellipsis / col-num 对齐）
 *   tallyRows          ★ 加权平均速度（含回退标记）
 *   buildHeatGrid      ★ 365 天热力图几何与分档（周对齐 + 唯一值排名）
 *   usageSection       数据带 7 格 + 筛选行 + 3 饼图 + 明细表 + 历史趋势 + 热力图
 *   logsFilterBar
 *   providerLabelOf    三种粒度 id 依次试
 *   providerNameOf
 *   pieChart           ★ SVG 手绘环形图（不引图表库）
 *   totalPages / pageList / pagerHtml
 *   familyTabs         按请求量降序，前 8 个 + 「更多」下拉
 *   view
 *   filterParams       ★ 列表/统计/报表共用同一份（口径一致的前提）
 *   syncAutoTimer      15 秒静默刷新
 *
 * ── 3 个端点
 *   GET /api/logs?limit&offset&family&group&keyId&statusClass&model&from&to
 *   GET /api/logs/stats?<同 filterParams>
 *   GET /api/logs/report?<同 filterParams>
 *   ★ 统计/报表与列表**共用同一份 filterParams**（口径一致的前提）
 *
 * ── ★ 统计与列表的口径（Lead 的判据）
 *   ① 无筛选时：统计卡「请求」=== 列表 total（不是当前页行数）
 *   ② 有筛选时：统计卡「请求」=== 该筛选下的 total
 *   ③ 翻页时：统计卡「请求」**不变**（它是全量）
 */

import { apiGet, errorMessage } from "../core/api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import {
  familyMeta, PROVIDER_META, FAMILY_META, formatDateTime,
} from "../ui.js";

const PAGE_SIZES = [50, 100, 200];
/** 速度守卫：生成时长 < 50ms 时首包抖动主导，不计算（与后端 gateway/request-log.js 同口径） */
const SPEED_MIN_GEN_MS = 50;
/**
 * 速度上限：超过这个值说明「生成段」不可信，退回总体吞吐。
 *
 * ── 为什么需要（用户报「速度有时候显示 7000 t/s」）
 *   取样：`GET /api/logs?limit=200&offset=0`（生产网关 2026-11-18 05:36 前后
 *   最近 200 条）。该批次里 `lat - ttfb >= 50ms` 的样本有 49 条算出 > 500 t/s，
 *   最高 21278 t/s。（分布属于那次取样，不是长期统计；复核请用同一份日志重跑。）
 *   逐条看过原始数据后确认根因：
 *
 *     out=227 lat=5205 ttfb=5109 → gen=96ms → 2364 t/s
 *     promptTokens=783577 cachedTokens=783488（缓存命中 99.99%）
 *
 *   不是数据错：ttfb 那 5.1 秒几乎全花在 78 万 token 的 prefill 上，
 *   上游随后把 227 个 token **一次性**塞进少数几个 chunk 发完（96ms）。
 *   于是 ct/(lat-ttfb) 数学上成立，但它测的是「最后一个 chunk 的到达间隔」，
 *   不是逐 token 的生成速率 —— 对一个用户问「这个渠道多快」毫无意义。
 *
 *   gen < 50ms 的旧守卫拦不住这类：96ms 远大于 50ms。
 *   按输出量分桶统计也证实了这一点（各桶虚高比例相近），
 *   所以判据只能是「算出来的值在物理上不可能」而不是「样本多小」。
 *
 * ── 为什么取 500
 *   主流推理服务单流稳态输出普遍在 20~150 t/s；本地小模型极限约 300 t/s。
 *   超过 500 t/s 的单流基本都来自「一次性吐完」，不是真实吞吐。
 *   这类样本退回总体吞吐（ct/lat），数值偏低但与相对快慢仍然可比。
 */
const SPEED_MAX_PLAUSIBLE = 500;

/**
 * ★ 四条守卫（与后端逐条对齐，任一条不满足都返回 null → 走总体吞吐回退）：
 *   ① completionTokens / latencyMs / ttfbMs 任一缺失（上游不报 usage）
 *   ② latencyMs - ttfbMs <= 0（样本异常，会算出负速度）
 *   ③ 生成时长 < 50ms（首包抖动主导，实测 out=5/gen=10ms 会得出 500 tok/s 的虚高值）
 *   ④ 算出的速度 > 500 t/s（上游一次性吐完，见 SPEED_MAX_PLAUSIBLE）
 */
function genMsOf(row) {
  const ct = Number(row?.completionTokens);
  const lat = Number(row?.latencyMs);
  const ttfb = Number(row?.ttfbMs);
  if (!Number.isFinite(ct) || ct <= 0) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(ttfb)) return null;
  const gen = lat - ttfb;
  if (!Number.isFinite(gen) || gen <= 0 || gen < SPEED_MIN_GEN_MS) return null;
  // ④ 物理上限：一次性吐完的样本退回总体吞吐
  if ((ct / gen) * 1000 > SPEED_MAX_PLAUSIBLE) return null;
  return gen;
}
/** 渠道标签最多平铺 8 个，其余收进「更多」下拉 */
const VISIBLE_TABS = 8;

const state = {
  logs: [],
  total: 0,
  loading: true,
  error: null,
  family: "all",
  group: "all",
  keyId: "all",
  statusClass: "all",
  model: "",
  // 时间范围（YYYY-MM-DD，空串表示不限）。按业务时区由服务端换算后比较。
  from: "",
  to: "",
  datePreset: "all",
  page: 1,
  pageSize: 50,
  stats: null,
  report: null,
  families: [],
  auto: false,
  /**
   * ★ 方案 B：用量统计详情默认折叠（数据带留在外面）。
   * 记住用户的选择（localStorage），否则用户展开一次、翻页又收起 → 反复操作。
   */
  statsOpen: readStatsOpen(),
  /**
   * ★ 2026-11-17：自动刷新勾选状态持久化 + 上次刷新时间。
   *   用户反馈「勾选后不生效」——机制其实在跑（每 15s 发三个请求），但：
   *     ① 勾选不落盘，切页回来 / 重绘一次就丢了；
   *     ② 没有任何「刚刚刷新过」的可见反馈，看着像死住了；
   *     ③ 定时重绘会重建 DOM，把用户展开的明细 <details> 又收起。
   *   三条一起修：状态存 localStorage、折叠头显示「N 秒前刷新」、paint 时保留 sub 折叠态。
   */
  auto: readAuto(),
  lastRefreshedAt: 0,
};

const STATS_OPEN_KEY = "fwg-logs-stats-open";
const AUTO_KEY = "fwg-logs-auto";

function readAuto() {
  try {
    return localStorage.getItem(AUTO_KEY) === "1";
  } catch {
    return false;
  }
}

function writeAuto(on) {
  try {
    localStorage.setItem(AUTO_KEY, on ? "1" : "0");
  } catch { /* 静默跳过 */ }
}

function readStatsOpen() {
  try {
    return localStorage.getItem(STATS_OPEN_KEY) === "1";
  } catch {
    return false;   // localStorage 不可用（隐私模式）→ 默认折叠
  }
}

function writeStatsOpen(open) {
  try {
    localStorage.setItem(STATS_OPEN_KEY, open ? "1" : "0");
  } catch { /* 静默跳过 */ }
}

let container = null;
let bindAbort = null;
let searchDebounce = null;
let autoTimer = null;
let tickTimer = null;

// ════════════════════════════════════════════════════════════
// 工具（旧 L51-245 逐字）
// ════════════════════════════════════════════════════════════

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
    case "today": return { from: fmt(today), to: fmt(today) };
    case "yesterday": { const y = daysAgo(1); return { from: fmt(y), to: fmt(y) }; }
    case "7d": return { from: fmt(daysAgo(6)), to: fmt(today) };
    case "30d": return { from: fmt(daysAgo(29)), to: fmt(today) };
    default: return { from: "", to: "" };
  }
}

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

/** 账号展示：优先用户备注（label），否则 provider，否则 id 尾号。 */
function accountLabel(row) {
  if (row.accountLabel) return row.accountLabel;
  if (row.provider) return row.provider;
  if (row.accountId) return String(row.accountId).slice(0, 14);
  return "—";
}

/**
 * ★ 输出速度（tok/s）。
 *
 * ── 两种口径，优先「纯生成速度」
 *   ① 主口径（生成段）：completionTokens / (latencyMs - ttfbMs) × 1000
 *      减掉首字节等待 —— ttfb 是「等上游开始吐字」的时间，不产出 token。
 *      生产实测最极端一例（deepseek-v4.1-flash，lat=6714 / ttfb=5727 / out=121）：
 *        排除首字节 122.59 tok/s，含首字节 18.02 tok/s —— 差 6.8 倍。
 *
 *   ② 回退口径（总体吞吐）：gen 段算不出来时，用 completionTokens / latencyMs × 1000
 *      什么时候算不出来：上游把整段响应**一次性吐完**（第一个 chunk 就是全部内容），
 *      于是 ttfb ≈ latency，gen ≈ 0，主口径恒为 null。
 *
 *      ★ 这不是罕见边界：生产实测 AutoClaw（智谱 GLM）47 次请求里 **36 次（77%）
 *      ttfb≈lat**，全被主口径判成「无速度」—— 用户看到的就是「AutoClaw 渠道
 *      调用记录里没有速度」。对比 codebuddy 450 次只有 2 次这样。
 *      回退口径虽然把等待时间也算进去（数值偏低），但**相对快慢仍然可比**，
 *      比一片「—」有用得多。
 *
 * ── 怎么让用户知道口径不同
 *   回退值时**渲染层**（rowHtml 的速度列 / tallyRows 的汇总列）会给数字加 `~` 前缀，
 *   并在同一格子的 title 里写明「含首包等待的总体吞吐」。
 *   fmtSpeed 本身只做数字格式化、不加前缀 —— 前缀是口径标记，属于渲染职责。
 *   不静默混用两种口径：同一个数字列里两种含义，用户没法比较。
 */
function speedOf(row) {
  const gen = genMsOf(row);
  if (gen != null) return Number(row.completionTokens) / gen * 1000;
  // 回退：总量 / 总耗时。同样要求 ct>0、lat>0，避免 0/0 与负值。
  const ct = Number(row?.completionTokens);
  const lat = Number(row?.latencyMs);
  if (!Number.isFinite(ct) || ct <= 0) return null;
  if (!Number.isFinite(lat) || lat <= 0) return null;
  return ct / lat * 1000;
}

/** 该行的速度是不是回退口径（含首包等待）。UI 据此加标记与 tooltip。 */
function speedIsFallback(row) {
  return genMsOf(row) == null && speedOf(row) != null;
}

function fmtSpeed(v) {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  return `${Number(v).toFixed(1)}`;
}

/** 秒/毫秒自适应：日志里既有 120ms 也有 26000ms，统一按 ms 会变成「26000 ms」。 */
function fmtDuration(ms) {
  if (ms == null) return "—";
  const n = Number(ms);
  if (!Number.isFinite(n)) return "—";
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
}

/**
 * 数值缩写。
 * ★ 2026-11-17：补 B / T 两档。此前只有 M 一档，token 累计到 1e10 以上时
 *   会显示成「45446.08M」「59483.61M」—— 图例里这一列撑走半个宽度，
 *   名称被挤到只剩省略号（1440 宽下 23 条图例有 15 条显示成「…」）。
 *   现在 45446.08M → 45.45B，一行放得下。
 */
function fmtNum(value) {
  const n = Number(value) || 0;
  if (n >= 1e12) return `${(n / 1e12).toFixed(2)}T`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function statsCard(label, value, hint = "") {
  return `<div class="card" style="padding:var(--space-3)">
    <div class="tiny muted">${esc(label)}</div>
    <div class="field-row__text" style="font-size:var(--font-lg)">${esc(value)}</div>
    ${hint ? `<div class="tiny muted">${esc(hint)}</div>` : ""}
  </div>`;
}

/** 命中率展示：后端无输入量时返回 null（不显示 0%，避免与「没有缓存」混淆）。 */
function fmtRate(rate) {
  if (rate == null || !Number.isFinite(Number(rate))) return "—";
  return `${Number(rate).toFixed(1)}%`;
}

function rowHtml(row) {
  const family = row.family || "";
  const meta = family ? familyMeta(family) : { label: "—" };
  // 自定义渠道的 provider 是 `ch-<hash>`，显示出来对用户没有意义：
  // 有 channelName（用户自己起的渠道名）就用它，否则该位置留空。
  const channelText = family === "custom" ? (row.channelName || "") : (row.provider || "");
  const speed = speedOf(row);
  return `<tr>
    <td class="nowrap muted tiny">${esc(formatDateTime(row.ts))}</td>
    <td><span class="tag">${esc(row.protocol || "openai")}</span></td>
    <td>
      <div class="tiny">${esc(row.model || "—")}${row.thinkingLevel ? ` <span class="tag" title="思考强度">💭${esc(row.thinkingLevel)}</span>` : ""}</div>
      <div class="tiny muted">${esc(meta.label)}${channelText ? ` · ${esc(channelText)}` : ""}${row.groupName ? ` · 分组 ${esc(row.groupName)}` : ""}</div>
    </td>
    <td>
      <div class="tiny">${esc(keyLabel(row))}</div>
      ${row.apiKeyId ? `<div class="tiny muted mono">${esc(String(row.apiKeyId).slice(0, 12))}</div>` : ""}
    </td>
    <td>
      <div class="tiny">${esc(accountLabel(row))}</div>
      ${row.accountId ? `<div class="tiny muted mono">${esc(String(row.accountId).slice(0, 12))}</div>` : ""}
    </td>
    <td class="mono tiny">${esc(row.relayId ? String(row.relayId).slice(0, 12) : "直连")}${row.relayIp ? `<div class="muted">${esc(row.relayIp)}</div>` : ""}</td>
    <td>${statusBadge(row.status)}</td>
    ${/* ★ 耗时列两行：主行总耗时 + 副行首字节（历史修复 ⑤）。
         col-num 必须与表头一致（表头「耗时/速度/tokens」都是 col-num 右对齐）；
         此前只有表头带、单元格没带 → 表头右对齐、内容左对齐，整块看起来错位。 */ ""}
    <td class="mono tiny col-num">${esc(fmtDuration(row.latencyMs))}<div class="muted" style="font-size:9.5px">首字 ${esc(fmtDuration(row.ttfbMs))}</div></td>
    <td class="mono tiny logs-speed col-num" title="${speed == null
      ? "无足够数据（缺 usage / 首字节，生成时长过短，或上游一次性吐完导致速度超出物理上限）"
      : speedIsFallback(row)
        // ★ 回退口径必须显式说明，否则用户会把两种含义不同的数字放在一起比
        ? `含首包等待的总体吞吐（${esc(fmtDuration(row.latencyMs))} 总耗时）：上游一次性吐完整段响应，无法拆分生成段`
        : `${esc(fmtDuration(genMsOf(row)))} 生成 ${esc(row.completionTokens)} tokens`}">${speedIsFallback(row) ? '<span class="muted">~</span>' : ""}${esc(fmtSpeed(speed))}${speed == null ? "" : '<span class="muted" style="font-size:9.5px"> t/s</span>'}</td>
    <td class="mono tiny col-num">${row.promptTokens != null || row.completionTokens != null
      ? `${esc(row.promptTokens ?? "—")} / ${esc(row.completionTokens ?? "—")}${
          Number(row.cachedTokens) > 0 ? `<div class="muted" style="font-size:9.5px">缓存 ${esc(fmtNum(row.cachedTokens))}</div>` : ""
        }`
      : "—"}</td>
    ${/* ★ 错误列（历史修复 ④）：title 全文 + CSS ellipsis（不换行，否则 50 行会撑成上百行） */ ""}
    <td class="logs-err" title="${esc(row.error || "")}">${esc(row.error || "")}</td>
  </tr>`;
}

const TALLY_HEAD = `<tr><th>名称</th><th>请求</th><th>成功</th><th>失败</th><th>输入 tokens</th><th>输出 tokens</th><th class="col-num">输出速度</th><th>缓存命中</th><th>命中率</th><th>合计</th></tr>`;

/**
 * ★ 加权平均速度：后端算的是 ∑completionTokens / ∑genMs × 1000（不是各行 tok/s 的算术平均）。
 * 这里只负责展示后端给的 tokensPerSec，title 里写明样本数。
 */
function tallyRows(list, nameOf) {
  return list
    .map((item) => `<tr>
      <td class="tiny">${esc(nameOf(item))}</td>
      <td class="mono">${fmtNum(item.requests)}</td>
      <td class="mono">${fmtNum(item.success)}</td>
      <td class="mono">${fmtNum(item.failed)}</td>
      <td class="mono">${fmtNum(item.promptTokens)}</td>
      <td class="mono">${fmtNum(item.completionTokens)}</td>
      <td class="mono col-num" title="${item.speedSamples
        ? `${esc(item.speedSamples)} 条样本的加权平均${item.speedFallback ? "（含首包等待的总体吞吐：该组样本全部是上游一次性吐完，无法拆分生成段）" : ""}`
        : "没有可参与计算的样本"}">${item.speedFallback ? '<span class="muted">~</span>' : ""}${esc(fmtSpeed(item.tokensPerSec))}${item.tokensPerSec == null ? "" : '<span class="muted" style="font-size:9.5px"> t/s</span>'}</td>
      <td class="mono">${fmtNum(item.cachedTokens)}</td>
      <td class="mono">${esc(fmtRate(item.cacheHitRate))}</td>
      <td class="mono">${fmtNum(item.totalTokens)}</td>
    </tr>`)
    .join("");
}

/**
 * 渠道 id → 可读名。
 * 日志里的 `provider` 列可能是**三种粒度**的 id，必须依次试：
 *   1. provider id（`codebuddy-cn`）→ PROVIDER_META
 *   2. family id（`loomy` / `trae`）→ FAMILY_META
 *   3. 自定义渠道（`ch-xxxx`）→ 「自定义渠道」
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

function providerNameOf(item) {
  const id = String(item?.provider || "");
  const isCustom = id.startsWith("ch-") || id === "custom";
  if (isCustom && item?.channelName) return item.channelName;
  return providerLabelOf(id);
}

/**
 * 饼图（SVG 手绘，不引图表库）。
 * 占比按 `field`（默认 totalTokens）算：用户关心的是「额度花在哪」。
 * 全部为 0 时返回空串 —— 画一个全是 0 的圆环会被读成「都差不多」。
 *
 * @param {object} [opts.unit] 单位标签，默认 tokens（调用记录页）。
 *   额度页的积分饼图传 { center: "总积分", suffix: " 积分" } ——
 *   否则圆环中心会写「总 tokens」而数字其实是积分。标签说谎比没标签更糟。
 *
 * ★ 2026-11-26（UI-1）：新增三项可选参数，全部有默认值 → 调用记录页行为不变：
 *   · `colorOf(item)`  分类色档位（默认按扇区顺序 0..7）。额度页必须传
 *                      familyColorIndex，否则同一个渠道「今天」与「近 7 天」
 *                      会因为排序变化而换色，用户无法把图例与明细对上。
 *   · `legend`         是否渲染图例。额度页的圆环只是总览，明细由下面的
 *                      排行行承担，图例在这里是重复信息（也正是旧版把卡片
 *                      挤成 300px 竖条的原因之一）。
 *   · `centerTop` / `centerBottom`  圆环中心显示什么（默认「总量 + 数字」）。
 *                      额度页写占比最大的渠道名 + 占比。
 */
export function pieChart(items, nameOf, {
  size = 168, thickness = 30, field = "totalTokens", clickable = false,
  kind = "provider", filterOf = (item) => item?.provider,
  unit = { center: "总 tokens", suffix: " tokens" },
  colorOf = null, legend = true, centerTop = "", centerBottom = "",
} = {}) {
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
  // ★ 返工 P1-2：色板扩到 10 档（与 app.css 的 .tone-0 … .tone-9 对应）。
  //   调用记录页不传 colorOf → 仍按扇区顺序 0..9 轮转（与旧版前 8 个完全一致）。
  // ★ UI-2 E4：本常量必须等于 ui.js 的 FAMILY_TONE_COUNT（= 色板档数）。
  //   两处各写一个数字，色板扩档时必然漏掉一处 → 第 11 个渠道拿到不存在的 .tone-10。
  //   tests/ui2-misc.test.js 有一条断言把两者钉在一起。
  const TONES = 10;
  /** 扇区档位：调用方给了 colorOf 就用它（同一渠道固定色），否则按顺序。 */
  const toneOf = (entry, index) => (colorOf && entry.item ? Number(colorOf(entry.item)) % TONES : index % TONES);

  let angle = -Math.PI / 2;
  const slices = shown.map((entry, index) => {
    const sweep = (entry.value / total) * Math.PI * 2;
    const from = angle;
    const to = angle + sweep;
    angle = to;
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
      ? `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx} ${cy + r} A ${r} ${r} 0 1 1 ${cx} ${cy - r}`
        + ` Z M ${cx} ${cy - inner} A ${inner} ${inner} 0 1 0 ${cx} ${cy + inner} A ${inner} ${inner} 0 1 0 ${cx} ${cy - inner} Z`
      : `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`
        + ` L ${ix1.toFixed(2)} ${iy1.toFixed(2)} A ${inner} ${inner} 0 ${large} 0 ${ix2.toFixed(2)} ${iy2.toFixed(2)} Z`;
    const pct = ((entry.value / total) * 100).toFixed(1);
    const filterKey = clickable && entry.item ? String(filterOf(entry.item) ?? "") : "";
    return `<path d="${path}" class="pie-slice tone-${toneOf(entry, index)}" fill-rule="evenodd"
        ${filterKey ? `data-pie-filter="${esc(filterKey)}" data-pie-kind="${esc(kind)}"` : ""}
        data-pie-hit="${esc(entry.label)}|${fmtNum(entry.value)}|${pct}">
        <title>${esc(entry.label)}：${fmtNum(entry.value)}${esc(unit.suffix)}（${pct}%）</title>
      </path>`;
  }).join("");

  const legendHtml = shown.map((entry, index) => {
    const pct = ((entry.value / total) * 100).toFixed(1);
    const filterKey = clickable && entry.item ? String(filterOf(entry.item) ?? "") : "";
    return `<div class="pie-legend-row"${filterKey ? ` data-pie-filter="${esc(filterKey)}" data-pie-kind="${esc(kind)}"` : ""}>
      <span class="pie-dot tone-${toneOf(entry, index)}"></span>
      <span class="pie-legend-name" title="${esc(entry.label)}">${esc(entry.label)}</span>
      <span class="pie-legend-pct">${pct}%</span>
      <span class="pie-legend-val num">${fmtNum(entry.value)}</span>
    </div>`;
  }).join("");

  // 中心文字：默认沿用旧行为（单位名 + 总量数字，基线 cy-4 / cy+14）。
  // 额度页的小圆环传了 centerTop/centerBottom，字号更大，需要拉开基线间距
  // （实测 12px + 20px 两行在 128px 里按旧基线会重叠 5px）。
  const topText = centerTop || unit.center;
  const bottomText = centerBottom || fmtNum(total);
  const topDy = centerTop ? 10 : 4;
  const bottomDy = centerBottom ? 16 : 14;
  return `<div class="pie-wrap">
    <svg class="pie" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" role="img" aria-label="用量占比">
      ${slices}
      ${topText ? `<text x="${cx}" y="${cy - topDy}" text-anchor="middle" class="pie-center-top">${esc(topText)}</text>` : ""}
      ${bottomText ? `<text x="${cx}" y="${cy + bottomDy}" text-anchor="middle" class="pie-center-bottom">${esc(bottomText)}</text>` : ""}
    </svg>
    ${legend ? `<div class="pie-legend">${legendHtml}</div>` : ""}
  </div>`;
}

function totalPages() {
  return Math.max(1, Math.ceil((state.total || 0) / state.pageSize));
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

function pagerHtml() {
  const total = totalPages();
  if (total <= 1) return "";
  const btn = (page, label, { disabled = false, active = false } = {}) =>
    `<button type="button" class="btn btn--sm ${active ? "btn--primary" : "btn--ghost"}" data-log-page="${page}" ${disabled ? "disabled" : ""}>${label}</button>`;
  const items = pageList(state.page, total).map((p) =>
    p === "…" ? `<span class="tiny muted" style="padding:0 2px">…</span>` : btn(p, String(p), { active: p === state.page })
  );
  const from = (state.page - 1) * state.pageSize + 1;
  const to = Math.min(state.page * state.pageSize, state.total);
  return `<div class="row" style="gap:var(--space-2);flex-wrap:wrap;margin-top:var(--space-3)">
    <span class="tiny muted">第 ${from}–${to} 条 / 共 ${state.total} 条</span>
    <div class="row" style="gap:var(--space-1);margin-left:auto">
      ${btn(state.page - 1, "‹", { disabled: state.page <= 1 })}
      ${items.join("")}
      ${btn(state.page + 1, "›", { disabled: state.page >= total })}
      <select class="select" id="log-page-size" style="width:auto;min-width:88px;margin-left:6px">
        ${PAGE_SIZES.map((n) => `<option value="${n}" ${state.pageSize === n ? "selected" : ""}>${n} 条/页</option>`).join("")}
      </select>
    </div>
  </div>`;
}

/**
 * 渠道筛选标签：由服务端返回的「日志中出现过的 family」动态生成。
 * 排序与收纳：按请求量降序 → 常用渠道永远最左；「未知」固定最后；前 8 个展示，其余进「更多」。
 */
function familyTabs() {
  const list = (state.families || []).filter((item) => item.family !== "unknown");
  const unknown = (state.families || []).find((item) => item.family === "unknown");
  const sorted = [...list].sort((a, b) => {
    const byCount = (Number(b.count) || 0) - (Number(a.count) || 0);
    if (byCount !== 0) return byCount;
    return String(a.family).localeCompare(String(b.family));
  });
  if (unknown) sorted.push(unknown);

  const all = sorted.map((item) => ({
    id: item.family,
    label: item.family === "unknown" ? "未知" : item.label || familyMeta(item.family).label || item.family,
    count: item.count,
    custom: String(item.family).startsWith("custom:"),
  }));

  // 当前选中的渠道必须在可见列表里，否则用户切到「更多」里的项后标签会消失
  const pinned = all.filter((t) => t.id === state.family);
  const rest = all.filter((t) => t.id !== state.family);
  const visible = [...pinned, ...rest].slice(0, VISIBLE_TABS);
  const overflow = all.filter((t) => !visible.some((v) => v.id === t.id));

  const renderTab = (tab) =>
    `<button type="button" class="chip${state.family === tab.id ? " is-on" : ""}" data-log-family="${esc(tab.id)}" title="${esc(tab.label)}${tab.count ? `：${tab.count} 条` : ""}"><span>${esc(tab.label)}</span>${tab.count ? `<span class="tiny muted">${tab.count}</span>` : ""}</button>`;

  const more = overflow.length
    ? `<select class="select" data-log-family-select title="更多渠道" style="width:auto">
        <option value="">更多（${overflow.length}）</option>
        ${overflow.map((t) => `<option value="${esc(t.id)}" ${state.family === t.id ? "selected" : ""}>${esc(t.label)}${t.count ? ` (${t.count})` : ""}</option>`).join("")}
      </select>`
    : "";

  const allTab = `<button type="button" class="chip${state.family === "all" ? " is-on" : ""}" data-log-family="all" title="全部：${state.total || 0} 条">全部</button>`;
  return allTab + visible.map(renderTab).join("") + more;
}

function logsFilterBar() {
  const selectedKeyLabel = state.stats?.byKey?.find((item) => item.keyId === state.keyId)?.keyName || state.keyId;
  return `<div class="row" style="gap:var(--space-2);flex-wrap:wrap;align-items:center">
    <select class="select" id="log-status" style="width:auto;min-width:120px">
      <option value="all" ${state.statusClass === "all" ? "selected" : ""}>全部状态</option>
      <option value="2xx" ${state.statusClass === "2xx" ? "selected" : ""}>成功 2xx</option>
      <option value="4xx" ${state.statusClass === "4xx" ? "selected" : ""}>客户端 4xx</option>
      <option value="5xx" ${state.statusClass === "5xx" ? "selected" : ""}>服务端 5xx</option>
    </select>
    <div class="search-box">
      ${icon("search", 15)}
      <input class="input" type="search" id="log-search" placeholder="按模型过滤…" value="${esc(state.model)}" autocomplete="off" aria-label="按模型过滤调用记录">
    </div>
    <div class="row" style="gap:var(--space-2);align-items:center;flex-wrap:wrap">
      <input class="input" type="date" id="log-from" value="${esc(state.from)}" title="开始日期（含）" style="width:auto">
      <span class="tiny muted">至</span>
      <input class="input" type="date" id="log-to" value="${esc(state.to)}" title="结束日期（含）" style="width:auto">
      <div class="row" style="gap:var(--space-1);flex-wrap:wrap">
        ${[["today", "今天"], ["yesterday", "昨天"], ["7d", "近 7 天"], ["30d", "近 30 天"], ["all", "全部"]]
          .map(([key, label]) => `<button type="button" class="chip${state.datePreset === key ? " is-on" : ""}" data-date-preset="${key}">${label}</button>`)
          .join("")}
      </div>
    </div>
    ${state.group !== "all" ? `<button type="button" class="chip is-on" data-log-clear-group title="取消分组筛选">分组：${esc(state.group === "unknown" ? "未分组" : state.group)} ×</button>` : ""}
    ${state.keyId !== "all" ? `<button type="button" class="chip is-on" data-log-clear-key title="取消 API Key 筛选">Key：${esc(selectedKeyLabel)} ×</button>` : ""}
    ${/* ★ 2026-11-17：勾选框加「上次刷新」时间提示 —— 之前勾了没有任何可见反馈，
           用户以为没生效。15 秒一轮，显示相对时间让用户知道它真的在跑。 */ ""}
    <label class="auto-refresh" title="每 15 秒静默刷新列表与统计（不影响你正在输入的筛选）">
      <input type="checkbox" data-log-auto ${state.auto ? "checked" : ""}>
      <span>自动刷新</span>
      ${state.auto && state.lastRefreshedAt
        ? `<span class="auto-refresh__hint" data-auto-hint>${esc(relativeTime(state.lastRefreshedAt))}刷新</span>`
        : state.auto ? `<span class="auto-refresh__hint" data-auto-hint>等待首次刷新</span>` : ""}
    </label>
  </div>`;
}

/** 相对时间：「刚刚 / 12 秒前 / 3 分钟前」。自动刷新的 15s 一轮用它给用户可见反馈。 */
function relativeTime(ts) {
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 3) return "刚刚";
  if (sec < 60) return `${sec} 秒前`;
  return `${Math.floor(sec / 60)} 分钟前`;
}

/**
 * 365 天热力图几何 + 分档（纯函数，便于单测）。
 *
 * ── 为什么不在后端算（2026-11-17 用户反馈后重做）
 *   `buildHeatmap()` 只保证「365 条、日期递增」，它不该关心排版。网格从**周几**开始、
 *   前导补几个空格、月份标签落在哪一列，全是渲染职责。
 *
 * ── 两个必须修的点
 *   ① **周对齐**：原来从 today-364 顺排进 `grid-auto-flow: column` 的 7 行网格，
 *      第一格不是周一 → 每跨一列星期就漂一格，用户没法按「某行=周几」读。
 *      现在按 getDay() 补前导空格，行号恒等于星期（周一为第 0 行，中国习惯）。
 *   ② **分档**：原来 lv = n / maxHeat 的线性比值。一天尖峰（实测 4200 vs 常规 600）
 *      会把其余所有天压到 lv1 —— 图上是一整片同色，被读成「显示这么点」。
 *      改成**非零日的唯一值排名**映射到 4 档：与分布形状无关，尖峰不再吃掉对比度。
 *
 * @param {Array<{date:string, requests:number, tokens:number}>} heatmap 日期递增
 * @param {{startWeekday?: 0|1}} [opts] 0 = 周日开头（GitHub），1 = 周一开头（默认）
 */
export function buildHeatGrid(heatmap, opts = {}) {
  const startWeekday = opts.startWeekday ?? 1;
  const list = Array.isArray(heatmap) ? heatmap : [];

  // ── 分档：唯一值排名 → lv1..lv4
  const uniq = [...new Set(list.filter((d) => Number(d.requests) > 0).map((d) => Number(d.requests)))].sort((a, b) => a - b);
  const levelOfValue = new Map();
  if (uniq.length === 1) {
    // 只有一种非零值：没有可比对象，给中高档 —— 否则「有数据」和「空白天」分不出来
    levelOfValue.set(uniq[0], 3);
  } else if (uniq.length > 1) {
    uniq.forEach((value, index) => {
      const lv = 1 + Math.round((index / (uniq.length - 1)) * 3);
      levelOfValue.set(value, Math.min(4, lv));
    });
  }

  const rowOf = (dateKey) => {
    const d = new Date(`${dateKey}T00:00:00`);
    if (Number.isNaN(d.getTime())) return 0;
    // 周一=0 … 周日=6
    return startWeekday === 1 ? (d.getDay() + 6) % 7 : d.getDay();
  };

  const cells = [];
  const first = list[0];
  const lead = first ? rowOf(first.date) : 0;
  for (let i = 0; i < lead; i += 1) cells.push({ date: null, requests: 0, tokens: 0, level: 0 });
  for (const day of list) {
    const requests = Number(day.requests) || 0;
    cells.push({
      date: day.date,
      requests,
      tokens: Number(day.tokens) || 0,
      level: requests > 0 ? levelOfValue.get(requests) || 1 : 0,
    });
  }
  // 末尾补齐最后一列（7 格一整列），否则末列缺格看着像渲染失败
  while (cells.length % 7 !== 0) cells.push({ date: null, requests: 0, tokens: 0, level: 0 });

  const weeks = cells.length / 7;

  // ── 月份标签：某列的第一天换月就在该列打标；相邻标签至少隔 3 列，避免文字重叠
  const monthLabels = [];
  let lastMonth = -1;
  let lastLabelWeek = -99;
  for (let w = 0; w < weeks; w += 1) {
    const column = cells.slice(w * 7, w * 7 + 7).find((c) => c.date);
    if (!column) continue;
    const month = Number(column.date.slice(5, 7));
    if (month !== lastMonth) {
      if (w - lastLabelWeek >= 3 || lastMonth === -1) {
        monthLabels.push({ week: w, label: `${month}月` });
        lastLabelWeek = w;
      }
      lastMonth = month;
    }
  }

  return { cells, weeks, monthLabels, maxRequests: Math.max(0, ...list.map((d) => Number(d.requests) || 0)), activeDays: list.filter((d) => Number(d.requests) > 0).length };
}

function usageSection() {
  const stats = state.stats;
  const report = state.report;
  const t = stats?.totals || {};
  const rt = report?.totals || {};
  const successRate = t.requests > 0 ? ((t.success / t.requests) * 100).toFixed(1) : "0.0";
  const reportSuccessRate = rt.requests > 0 ? ((rt.success / rt.requests) * 100).toFixed(1) : "0.0";

  const table = (title, list, nameOf) => `<div>
      ${list.length === 0
        ? `<div class="tiny muted" style="padding:var(--space-2) 0">暂无数据</div>`
        : `<div class="dt-wrap"><table class="dt table-compact">
            <thead>${TALLY_HEAD}</thead>
            <tbody>${tallyRows(list, nameOf)}</tbody>
          </table></div>`}
    </div>`;

  // 有饼图时表格折叠进 details：饼图回答「谁占大头」，表格回答「具体多少」
  // ★ 2026-11-17：三条折叠项原来用浏览器原生 marker（三角贴着文字、无内边距、
  //   标题还少了「明细」前的空格），在卡片里显得脏。现在给 chevron 图标 +
  //   统一行高 + 右侧计数徽标，三条视觉一致。
  const tableLazy = (title, list, nameOf, kind = "") => (list.length === 0
    ? `<details class="stats-sub">
        <summary>${icon("chevronRight", 13)}<span class="stats-sub__label">${esc(title)}</span><span class="badge">0 项</span></summary>
        ${table(title, list, nameOf)}
      </details>`
    : `<details class="stats-sub"${kind ? ` data-stats-sub="${esc(kind)}"` : ""}>
        <summary>${icon("chevronRight", 13)}<span class="stats-sub__label">${esc(title)}</span><span class="badge">${list.length} 项</span></summary>
        ${table(title, list, nameOf)}
      </details>`);

  // ★ 2026-11-17：size 168 → 132。三图并排时每张卡只有 ~358px 宽，
  //   168px 的饼图吃掉一半，图例只剩 152px，长名称全被省略号截掉。
  //   132px 仍能放下「总 tokens + 数值」两行，且图例拿到 ~188px。
  const providerPie = pieChart(stats?.byProvider || [], providerNameOf, { clickable: true, size: 96, thickness: 18 });
  const groupPie = pieChart(stats?.byGroup || [], (item) => item.group || "未分组", {
    clickable: true, kind: "group", size: 96, thickness: 18, filterOf: (item) => item.group || "unknown",
  });
  const keyPie = pieChart(stats?.byKey || [], (item) => item.keyName || item.keyId, {
    clickable: true, kind: "key", size: 96, thickness: 18, filterOf: (item) => item.keyId || "unknown",
  });

  // ── 历史区间：趋势柱 + 热力图 ──
  const trend = report?.dailyTrend || [];
  const heatmap = report?.heatmap || [];
  const maxDay = Math.max(1, ...trend.map((d) => d.requests));
  const bars = trend.map((d) => {
    const h = Math.max(2, Math.round((d.requests / maxDay) * 56));
    const tone = d.failed > 0 && d.success === 0 ? "var(--color-danger)" : d.requests > 0 ? "var(--color-accent)" : "var(--color-line)";
    return `<div class="trend-bar" style="height:${h}px;width:6px;background:${tone};border-radius:2px 2px 0 0" title="${esc(d.date)}：${d.requests} 请求 / ${fmtNum(d.tokens)} tokens"></div>`;
  }).join("");

  // ★ 2026-11-17 重做热力图（用户反馈「显示这么点、颜色怪」）。
  //   原来的两个毛病：
  //     ① 分档按 maxHeat 线性比值 → 一天尖峰把其余各天全压到 lv1，整片同色；
  //     ② buildHeatmap 从 today-364 顺排、不做周对齐 → 网格第一行不是周一，
  //        星期每跨列漂移，读起来像散点而不是日历。
  //   现在：
  //     ① 分档改用「非零日的分位数」，对长尾分布稳定（GitHub 贡献图同思路）；
  //     ② 前端补齐前导空位，使首列以周一开头、末列为本周，行=星期几恒定。
  const grid = buildHeatGrid(heatmap);
  const cells = grid.cells.map((c) => (c.date
    ? `<span class="heat-cell${c.level ? ` lv${c.level}` : ""}" title="${esc(c.date)}：${c.requests} 请求 / ${fmtNum(c.tokens)} tokens"></span>`
    : `<span class="heat-cell is-blank" aria-hidden="true"></span>`)).join("");

  if (!stats && !report) {
    // 筛选行常驻（它驱动下方请求记录列表），统计区空数据时也不消失
    // ★ 单根节点契约（G5b）：外层 div 包住，避免拼接返回
    return `<div data-block="stats"><section class="card">
      <div class="card__body">
        ${logsFilterBar()}
        <p class="tiny muted" style="margin-top:var(--space-2)">当前筛选下暂无用量数据。</p>
      </div>
    </section></div>`;
  }

  const cell = (label, value, sub, tone = "") => `<div class="strip__cell">
    <div class="strip__label">${esc(label)}</div>
    <div class="strip__value ${tone}">${value}</div>
    <div class="strip__sub">${esc(sub)}</div>
  </div>`;

  const stripHtml = `<div class="strip">
    ${cell("请求", fmtNum(t.requests), `成功 ${fmtNum(t.success)} · 失败 ${fmtNum(t.failed)}`, "is-primary")}
    ${cell("成功率", `${successRate}%`, t.requests ? "当前筛选" : "无请求", `strip__value--secondary${Number(successRate) < 95 && t.requests ? " is-warn" : ""}`)}
    ${cell("失败", fmtNum(t.failed), t.failed ? "下方筛失败可查" : "无失败", `strip__value--secondary${t.failed ? " is-bad" : ""}`)}
    ${cell("输入 tokens", fmtNum(t.promptTokens), t.cachedTokens ? `缓存命中 ${fmtNum(t.cachedTokens)}` : "无缓存数据", "strip__value--secondary")}
    ${cell("输出 tokens", fmtNum(t.completionTokens), stats?.recordsWithCache ? `${stats.recordsWithCache} 条有命中` : "上游未报缓存", "strip__value--secondary")}
    ${cell("缓存命中率", fmtRate(stats?.cacheHitRate ?? t.cacheHitRate), "cached / prompt", "strip__value--secondary")}
    ${cell("总 tokens", fmtNum(t.totalTokens), "入 + 出", "strip__value--secondary")}
  </div>`;

  // ★ 方案 B（Lead 定）：数据带留在外面，只折叠「饼图 + 明细 + 统计卡 + 趋势 + 热力」。
  // ★★ 另外把「用量统计」的 header 去掉（Lead 第二批要求）：它的信息已由
  //    page-head 的统计摘要 + 折叠头摘要承担，省 61px 给首屏。
  //    省掉后 section 只剩：筛选行 + 折叠头(summary) + 折叠内容。
  const summary = `用量统计 · ${fmtNum(t.requests)} 请求 · ${successRate}% 成功${t.failed ? ` · ${fmtNum(t.failed)} 失败` : ""}`;
  return `<div data-block="stats">
    ${stripHtml}
    <section class="card">
    ${stats?.recordsWithoutUsage ? `<div class="card__body"><span class="badge" title="部分上游 SSE 不返回 usage（如 loomy），这些请求不计 token">${esc(stats.recordsWithoutUsage)} 条无 usage</span></div>` : ""}
    <div class="card__body">
      ${logsFilterBar()}
    </div>
    <details class="stats-fold" data-stats-fold ${state.statsOpen ? "open" : ""}>
      <summary class="card__body" data-stats-summary>${icon("chevronRight", 14)}<span class="stats-fold__label">${esc(summary)}</span><span class="tiny muted">展开看详情</span></summary>
    <div class="card__body stats-body">
      ${/* ★ 2026-11-17 三改：整块重排成 2 个紧凑分区。
             用户反馈「该紧凑的还是紧凑没解决丑的问题」，实测原高度 1083px：
               饼图 230 + 明细折叠 110 + 分隔 1 + 历史头 20 + 统计卡 80 + 趋势 81 + 热力 183
             主要浪费：
               ① 三张饼图各占一整行高度的卡片，图例只用了下半部分；
               ② 三条明细折叠各自 32px 行高 + 8px 间距，占 110px 而内容只有三行字；
               ③ 六张统计卡 flex-wrap 高度参差（80/64 混杂，右边还空一截）；
               ④ 趋势与热力图各占一行，纵向堆叠。
             现在：饼图与明细折叠左右并排（.stats-charts），趋势与热力图并排
             （.stats-trend-row），统计卡改 CSS grid 等宽等高。 */ ""}
      ${providerPie || groupPie || keyPie
        ? `<div class="stats-charts">
            <div class="pie-grid">
              ${providerPie ? `<div class="pie-card"><div class="pie-card__title">按渠道<span class="tiny muted">token 占比</span></div>${providerPie}</div>` : ""}
              ${groupPie ? `<div class="pie-card"><div class="pie-card__title">按分组<span class="tiny muted">token 占比</span></div>${groupPie}</div>` : ""}
              ${keyPie ? `<div class="pie-card"><div class="pie-card__title">按 API Key<span class="tiny muted">token 占比</span></div>${keyPie}</div>` : ""}
            </div>
            <div class="stats-subs">
              ${tableLazy("按 API Key", stats.byKey || [], (item) => item.keyName || item.keyId, "key")}
              ${tableLazy("按渠道", stats.byProvider || [], providerNameOf, "provider")}
              ${tableLazy("按分组", stats.byGroup || [], (item) => item.group || "未分组", "group")}
            </div>
          </div>`
        : `<div class="stats-subs">
            ${tableLazy("按 API Key", stats.byKey || [], (item) => item.keyName || item.keyId, "key")}
            ${tableLazy("按渠道", stats.byProvider || [], providerNameOf, "provider")}
            ${tableLazy("按分组", stats.byGroup || [], (item) => item.group || "未分组", "group")}
          </div>`}

      ${report ? `
      <div class="stats-divider"></div>
      <div class="row" style="gap:var(--space-2);align-items:center;margin-bottom:var(--space-2)">
        <span class="badge">历史趋势</span>
        <span class="tiny muted">${esc(report.startDate)} ~ ${esc(report.endDate)} · 跟随同一时间筛选 · 按日聚合</span>
      </div>
      <div class="stats-tiles">
        ${statsCard("请求数", fmtNum(rt.requests), `成功 ${fmtNum(rt.success)} · 失败 ${fmtNum(rt.failed)}`)}
        ${statsCard("成功率", `${reportSuccessRate}%`)}
        ${statsCard("总 tokens", fmtNum(rt.totalTokens))}
        ${statsCard("连续使用", `${report.streak || 0} 天`, "今天没请求不算断")}
        ${statsCard("缓存命中率", fmtRate(report.cacheHitRate), "按区间内 cached/prompt")}
        ${statsCard("主力模型", report.topModel || "—")}
      </div>
      <div class="stats-trend-row">
        <div class="stats-chart-block">
          <div class="stats-chart-block__title">按日趋势</div>
          ${trend.length ? `<div class="trend-bars">${bars}</div>` : `<div class="tiny muted">这个区间还没有记录</div>`}
        </div>
      </div>
      <div class="stats-chart-block stats-heat-block">
        <div class="stats-chart-block__title">
          365 天活跃热力图
          <span class="tiny muted">${grid.maxRequests > 0
            ? `${grid.activeDays} 天有请求 · 单日最高 ${fmtNum(grid.maxRequests)} 请求`
            : "近一年没有记录"}</span>
        </div>
        ${/* ★ GitHub 风格「7 行 × N 列」+ 周对齐 + 月份标尺。
               格子由 buildHeatGrid() 按 getDay() 补前导空格，行=周几恒定；
               左侧标 一/三/五，顶部标月份，深浅由 .heat-cell.lv* 决定。
               ★ 热力图独占整行（不进 stats-trend-row）：用户要求「全屏显示」，
                 并排时只能拿到 2/3 宽度、格子被压到 10px。 */ ""}
        <div class="heat-wrap">
          <div class="heat-weekdays" aria-hidden="true">
            ${["一", "", "三", "", "五", "", "日"].map((d) => `<span>${d}</span>`).join("")}
          </div>
          <div class="heat-body">
            <div class="heat-canvas" style="--weeks:${grid.weeks}">
              <div class="heat-months" aria-hidden="true">
                ${grid.monthLabels.map((m) => `<span style="grid-column:${m.week + 1}">${m.label}</span>`).join("")}
              </div>
              <div class="heat-grid">${cells}</div>
            </div>
          </div>
          <div class="heat-legend">
            <span class="tiny muted">少</span>
            <span class="heat-cell"></span>
            <span class="heat-cell lv1"></span>
            <span class="heat-cell lv2"></span>
            <span class="heat-cell lv3"></span>
            <span class="heat-cell lv4"></span>
            <span class="tiny muted">多</span>
          </div>
        </div>
      </div>
      ` : ""}
    </div>
    </details>
  </section>
  </div>`;
}

function view() {
  if (state.loading && state.logs.length === 0) {
    return `<div class="page"><div class="card"><div class="card__body">${[0, 1, 2, 3, 4].map(() => `<div class="sk-row"><div class="sk sk--circle"></div><div class="sk sk--line"></div></div>`).join("")}</div></div></div>`;
  }
  if (state.error && state.logs.length === 0) {
    return `<div class="page">
      <div class="error">
        <div class="error__title">日志加载失败</div>
        <div class="error__text">${esc(state.error)}</div>
        <button class="btn btn--md btn--primary" type="button" data-act="reload">${icon("refresh", 14)} 重试</button>
      </div>
    </div>`;
  }

  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">调用记录</h1>
      <p class="page-head__desc">JSONL 日志的只读视图（不含提示词 / 响应正文 / 凭据）</p>
    </div>
    <div class="page-head__actions">
      <span class="badge num" data-log-total>${state.total} 条</span>
      <button class="btn btn--md btn--ghost" type="button" data-act="reload">${icon("refresh", 13)} 刷新</button>
    </div>
  </header>

  <div class="row" style="gap:var(--space-1);flex-wrap:wrap">${familyTabs()}</div>

  ${usageSection()}

  ${/* ★ Lead 第二批要求：省掉「请求记录」的 section header（61px），
       「请求记录」这个词并进 page-head 的标题语义（本页就是记录页），
       只把「120 条」徽标移到 page-head 右侧。表格直接作为 section 首个子级。 */ ""}
  <section class="card" data-block="records">
    ${state.logs.length === 0
      ? `<div class="card__body">
          <div class="empty">
            <div class="empty__icon" aria-hidden="true">${icon("activity", 22)}</div>
            <div class="empty__title">暂无记录</div>
            <div class="empty__text">发起一次 /v1/chat/completions 或 /v1/messages 请求后，这里会出现耗时、状态和账号信息。</div>
          </div>
        </div>`
      : `<div class="card__body--table${state.loading ? " is-loading" : ""}">
          ${state.loading ? `<div class="dt-loading" role="status" aria-live="polite">加载中…</div>` : ""}
          <div class="dt-wrap" style="border:0;border-radius:0">
            <table class="dt logs-tbl">
              <thead><tr>
                <th>时间</th><th>协议</th><th>模型 / 渠道</th><th>API Key</th><th>账号</th><th>中继</th>
                <th>状态</th><th class="col-num">耗时</th><th class="col-num">速度</th><th class="col-num">tokens 入/出</th><th>错误</th>
              </tr></thead>
              <tbody>${state.logs.map(rowHtml).join("")}</tbody>
            </table>
          </div>
        </div>
        <div class="card__foot">${pagerHtml()}</div>`}
  </section>
</div>`;
}

function paint() {
  if (!container) return;
  // 搜索框焦点保持（innerHTML 重建会让输入框失焦）
  const active = document.activeElement;
  const searchWasFocused = active && active.id === "log-search";
  const caret = searchWasFocused ? active.selectionStart : 0;
  // ★ 子折叠展开态跨重绘保留（见 captureSubs 注释）
  captureSubs();
  container.innerHTML = view();
  restoreSubs();
  if (searchWasFocused) {
    const next = container.querySelector("#log-search");
    if (next) {
      next.focus();
      const pos = Math.min(caret, next.value.length);
      next.setSelectionRange(pos, pos);
    }
  }
}

// ════════════════════════════════════════════════════════════
// 数据
// ════════════════════════════════════════════════════════════

/** 当前筛选参数（统计与列表**共用同一份**，保证口径一致） */
function filterParams() {
  const p = new URLSearchParams();
  if (state.family !== "all") p.set("family", state.family);
  if (state.group !== "all") p.set("group", state.group);
  if (state.keyId !== "all") p.set("keyId", state.keyId);
  if (state.statusClass !== "all") p.set("statusClass", state.statusClass);
  if (state.model) p.set("model", state.model);
  // 时间范围同时作用于列表与统计
  if (state.from) p.set("from", state.from);
  if (state.to) p.set("to", state.to);
  return p;
}

async function load() {
  const offset = (state.page - 1) * state.pageSize;
  const fp = filterParams();
  const params = new URLSearchParams(fp);
  params.set("limit", String(state.pageSize));
  params.set("offset", String(offset));
  try {
    const [data, stats, report] = await Promise.all([
      apiGet(`/api/logs?${params.toString()}`),
      apiGet(`/api/logs/stats?${fp.toString()}`).catch(() => null),
      // 报表跟随同一个时间区间（from/to 优先于 range）：明细/统计/历史三处一个时间轴
      apiGet(`/api/logs/report?${fp.toString()}`).catch(() => null),
    ]);
    state.logs = data?.logs || [];
    state.total = data?.total || 0;
    state.loading = false;
    state.error = null;
    state.stats = stats;
    state.report = report;
    state.families = stats?.families || [];
    // ★ 自动刷新的可见反馈：「N 秒前刷新」由这个时间戳算出
    state.lastRefreshedAt = Date.now();
    // 数据收缩后当前页可能越界，拉回最后一页
    state.page = Math.min(state.page, Math.max(1, Math.ceil((data?.total || 0) / state.pageSize)));
  } catch (err) {
    state.loading = false;
    state.error = errorMessage(err);
    // 旧实现这里 toast.error；新页保持同样行为
    const { toast } = await import("../toast.js");
    toast.error(errorMessage(err));
  }
}

function syncAutoTimer(sig) {
  if (autoTimer) {
    clearInterval(autoTimer);
    autoTimer = null;
  }
  if (container && state.auto) {
    autoTimer = setInterval(() => {
      // 用户正在输入筛选时跳过，避免打字被打断
      const active = document.activeElement;
      if (active && (active.id === "log-search" || active.id === "log-from" || active.id === "log-to")) return;
      load().then(paint);
    }, 15_000);
  }
}

/**
 * ★ 2026-11-17：子折叠（按 Key/渠道/分组明细）的展开态跨重绘保留。
 *   定时刷新每 15 秒重建一次 innerHTML，若不记录，用户刚展开的表格会被收起 ——
 *   这是「自动刷新勾了但好像没用」之外的另一半体感问题。
 */
let openSubs = new Set();

function captureSubs() {
  if (!container) return;
  openSubs = new Set(
    [...container.querySelectorAll("details.stats-sub[open]")].map((d) => d.dataset.statsSub).filter(Boolean)
  );
}

function restoreSubs() {
  if (!container || openSubs.size === 0) return;
  for (const el of container.querySelectorAll("details.stats-sub")) {
    if (el.dataset.statsSub && openSubs.has(el.dataset.statsSub)) el.open = true;
  }
}

// ════════════════════════════════════════════════════════════
// 生命周期
// ════════════════════════════════════════════════════════════

export const meta = {
  title: "调用记录",
  subtitle: "JSONL 日志的只读视图（不含提示词 / 响应正文）",
  eyebrow: "LOGS",
};

export async function render(target) {
  container = target;
  state.loading = true;
  state.error = null;
  paint();

  bindAbort?.abort();
  bindAbort = new AbortController();
  const sig = { signal: bindAbort.signal };

  target.addEventListener("click", async (e) => {
    // ★ 方案 B：折叠头被点 → 记住状态（原生 <details> 自己负责开合）
    if (e.target.closest("[data-stats-summary]")) {
      const details = container.querySelector("[data-stats-fold]");
      // click 在 toggle 之前触发，所以下次状态是 !open
      if (details) {
        state.statsOpen = !details.open;
        writeStatsOpen(state.statsOpen);
      }
      return;
    }

    const el = e.target.closest(
      "[data-act], [data-log-family], [data-date-preset], [data-pie-filter], [data-log-clear-group], [data-log-clear-key], [data-log-page]"
    );
    if (!el) return;

    if (el.dataset.act === "reload") { state.loading = true; paint(); await load(); paint(); return; }
    // 切渠道 = 新过滤，回第 1 页并立即重拉
    if (el.dataset.logFamily) {
      state.family = el.dataset.logFamily;
      state.page = 1;
      state.loading = true;
      paint();
      await load();
      paint();
      return;
    }
    // 快捷日期
    if (el.dataset.datePreset) {
      const preset = el.dataset.datePreset;
      const range = presetRange(preset);
      // 先置 loading：否则立刻用旧数据重绘一次，用户看到「表格没变」以为没生效
      Object.assign(state, range, { datePreset: preset, page: 1, loading: true });
      paint();
      await load();
      paint();
      return;
    }
    // 饼图扇区/图例点击 = 按渠道、分组或 API Key 筛选（再点一次取消）
    if (el.dataset.pieFilter !== undefined) {
      const kind = el.dataset.pieKind || "provider";
      const stateKey = kind === "group" ? "group" : kind === "key" ? "keyId" : "family";
      const value = el.dataset.pieFilter;
      state[stateKey] = state[stateKey] === value ? "all" : value;
      state.page = 1;
      state.loading = true;
      paint();
      await load();
      paint();
      return;
    }
    if (el.dataset.logClearGroup !== undefined) {
      state.group = "all"; state.page = 1; state.loading = true; paint();
      await load(); paint(); return;
    }
    if (el.dataset.logClearKey !== undefined) {
      state.keyId = "all"; state.page = 1; state.loading = true; paint();
      await load(); paint(); return;
    }
    // 翻页
    if (el.dataset.logPage) {
      const page = Number(el.dataset.logPage);
      if (!Number.isFinite(page) || page < 1 || page === state.page) return;
      state.page = page;
      /**
       * ★ 2026-11-21：翻页也要置 loading。
       *   同函数的切渠道 / 切区间 / 清分组等分支都有 `state.loading = true`，
       *   只有翻页漏了 —— 点「下一页」后表格内容**原地不动**（还是上一页数据），
       *   几秒后突然整批换掉；网络慢时像没点中，容易连点。
       */
      state.loading = true;
      paint();
      await load();
      paint();
      return;
    }
  }, sig);

  target.addEventListener("change", async (e) => {
    if (e.target.id === "log-status") {
      state.statusClass = e.target.value; state.page = 1; state.loading = true; paint();
      await load(); paint(); return;
    }
    if (e.target.dataset.logFamilySelect !== undefined) {
      if (!e.target.value) return;
      state.family = e.target.value; state.page = 1; state.loading = true; paint();
      await load(); paint(); return;
    }
    if (e.target.id === "log-page-size") {
      state.pageSize = Number(e.target.value) || 50; state.page = 1; paint();
      await load(); paint(); return;
    }
    if (e.target.dataset.logAuto !== undefined) {
      state.auto = e.target.checked;
      writeAuto(state.auto);
      // 立刻重绘一次：让「等待首次刷新 / N 秒前刷新」提示立刻出现
      syncAutoTimer(sig);
      paint();
      return;
    }
  }, sig);

  target.addEventListener("input", async (e) => {
    // 时间范围：手动改日期后清掉预设高亮（用户已脱离快捷选项）
    if (e.target.id === "log-from") {
      state.from = e.target.value || ""; state.datePreset = ""; state.page = 1; state.loading = true; paint();
      await load(); paint(); return;
    }
    if (e.target.id === "log-to") {
      state.to = e.target.value || ""; state.datePreset = ""; state.page = 1; state.loading = true; paint();
      await load(); paint(); return;
    }
    // 模型搜索防抖后回第 1 页重新拉取
    if (e.target.id === "log-search") {
      state.model = e.target.value;
      if (searchDebounce) clearTimeout(searchDebounce);
      searchDebounce = setTimeout(async () => {
        state.page = 1;
        await load();
        paint();
      }, 350);
    }
  }, sig);

  target.addEventListener("toggle", (e) => {
    // <details> 的 toggle 事件不冒泡，用 capture 在 container 上接住
    const el = e.target;
    if (el?.matches?.("[data-stats-fold]")) {
      state.statsOpen = el.open;
      writeStatsOpen(el.open);
      return;
    }
    // ★ 子折叠：记录展开态，供 paint() 还原
    if (el?.matches?.("details.stats-sub")) {
      const kind = el.dataset.statsSub;
      if (kind) {
        if (el.open) openSubs.add(kind);
        else openSubs.delete(kind);
      }
    }
  }, { capture: true, signal: bindAbort.signal });

  // ★ 自动刷新的「N 秒前刷新」需要每秒重算（15s 一轮，秒级刷新才看得出在跑）
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = setInterval(() => {
    const hint = container?.querySelector("[data-auto-hint]");
    if (!hint || !state.auto || !state.lastRefreshedAt) return;
    hint.textContent = `${relativeTime(state.lastRefreshedAt)}刷新`;
  }, 1000);

  syncAutoTimer(sig);
  await load();
  paint();
}

export function destroy() {
  if (autoTimer) clearInterval(autoTimer);
  autoTimer = null;
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = null;
  openSubs = new Set();
  if (searchDebounce) clearTimeout(searchDebounce);
  searchDebounce = null;
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  container = null;
}

// 供验收脚本直接调用的纯函数
export { genMsOf, speedOf, fmtDuration, fmtSpeed, presetRange, statusClass, providerLabelOf, relativeTime };
