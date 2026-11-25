/**
 * 额度页（pages-v2，C4 批 1）
 *
 * ── 页面类型：列表型（分组卡 + 组内账号行）
 *   验收：首屏可见行数（桌面 ≥10 / 移动 ≥1）+ 每个操作按钮点一次有副作用
 *   ★ 本页的「行」= 渠道分组卡内的账号行；首屏行数按「账号行」计。
 *
 * ── 从旧实现逐函数搬（语义不变，只换 store → 本地 state）
 *   fmtNumber / creditTotals      L47-65   积分口径（优先后端 creditSummary）
 *   planDetailsBlock              L77-85   套餐明细：只显示开始 / 到期
 *   accountLine                   L88-132  一行账号摘要（6 种口径分支）
 *   familyCard                    L142-277 渠道合并卡（museweb 特例 + 5 类口径求和 + 分页）
 *   aggregateQuotaItems           L279-327 顶部汇总（真分母 / 每日 / 余额 / 百分比分别统计）
 *   view                          L329-455 5 格数据带 + 来源筛选 + 折叠分组
 *   refresh                       L457-465 GET /api/quotas
 *   bind                          L467-501 4 个委托（reload / refresh-quotas / collapse / page / source）
 *
 * ── 视觉
 *   .pnl → .card / .strip-cell → .strip__cell / .btn-x → .btn
 *   ui.js 的 creditHeadline / quotaBars / museWebCreditBlock 保留调用
 *   （它们的 class 已在 app.css 补齐，见「组件 20/22」注释块）
 *
 * ★ 零假功能：所有渲染出的按钮都有 handler（4 个委托 + 分页 + 折叠 + 来源筛选）
 */

import { apiGet, errorMessage } from "../core/api.js";
import { esc } from "../dom.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { channelLogo } from "../channel-logos.js";
import { pieChart } from "./logs.js";
import {
  familyMeta,
  emptyState,
  creditHeadline,
  museWebCreditBlock,
  quotaBars,
  creditTotals,
  quotaRemainPercent,
  fmtCredit,
  fmtToken,
  formatDateTime,
} from "../ui.js";

const PER_PAGE = 50;

const state = {
  quotas: [],
  loading: true,
  error: null,
  source: "all",
  collapsed: null,
  quotaPages: {},
  // ── 积分消耗统计（2026-11-20）
  creditStats: null,     // /api/credit-stats 的 data
  creditRange: "today",  // 区间：与调用记录页同一套 preset
  creditLoading: false,
  creditError: null,
};

let container = null;
let bindAbort = null;

// ════════════════════════════════════════════════════════════
// 积分口径（唯一实现在 ui.js::creditTotals，账号页共用）
// ════════════════════════════════════════════════════════════

function fmtNumber(value) {
  return fmtCredit(value);
}

/**
 * 套餐明细：**只显示「开始 / 到期」**。
 *
 * 时间必须走 formatDateTime 转成本地时间：上游给的是 ISO，直接 esc() 出来
 * 就是那一串原始字符串。
 */
function planDetailsBlock(item) {
  const details = Array.isArray(item.planDetails) ? item.planDetails : [];
  if (details.length === 0) return "";
  const date = (value) => (value ? esc(formatDateTime(value)) : "上游未提供");
  return details.map((detail) => `<div class="credit-note">
    <span class="field-row__text">${esc(detail.name)}</span> <span class="tiny muted">${esc(detail.channel || detail.provider || "")}</span>
    <div class="tiny muted">开始 ${date(detail.startedAt)} · 到期 ${date(detail.expiresAt)}</div>
  </div>`).join("");
}

/**
 * 账号摘要行的**主数字**：统一口径的一行内联版本。
 *
 * 与 creditHeadline 同源（都从 creditTotals 的结果出发），但刻意渲染成
 * 单行文本而不是大数字块 —— 账号摘要行是列表项，高度必须可控。
 * 账号页的「额度」列读的就是同一个 remainPct，两页必然一致。
 */
function headlineInline(t) {
  if (t.displayKind === "museweb") return museWebCreditBlock(t);
  const pctOf = (remain, total) => (Number(total) > 0 ? Math.round((Number(remain) / Number(total)) * 100) : 0);
  const tone = (p) => (p <= 10 ? "color:var(--color-danger)" : p <= 30 ? "color:var(--color-warning)" : "");

  // 每日配额：口径是「今天还剩多少 / 日额」
  if (t.dailyQuota) {
    const quota = Number(t.dailyQuota.quota) || 0;
    const rem = Math.max(0, Math.min(Number(t.remaining) || 0, quota));
    const pct = pctOf(rem, quota);
    return `<span class="tiny" style="${tone(pct)}">今日剩余 ${esc(fmtNumber(rem))} / ${esc(fmtNumber(quota))}（${pct}%）</span>`;
  }
  // 百分比轴：上游只给比例，没有绝对量。
  // ★ 2026-11-17：标出这是哪个窗口（后端主口径 = 周窗口），并把其它窗口一并列出。
  //   三个同类渠道（Ollama / OpenDesign / KimiCode）此前一行显示成
  //   「剩余 2%」「剩余 0%」「剩余 100%」，看不出区别在哪 —— 其实是窗口不同。
  if (t.percentMode) {
    const pct = Math.max(0, Math.min(100, Math.round(Number(t.remaining) || 0)));
    const win = t.primaryWindow || "";
    const others = Array.isArray(t.windows) ? t.windows.filter((w) => w.name !== win) : [];
    const othersText = others.length
      ? ` <span class="tiny muted">（${others.map((w) => {
          const wt = Number(w.total) || 100;
          const wu = Math.min(Math.max(0, Number(w.used) || 0), wt);
          return `${esc(w.name)} ${Math.round(((wt - wu) / wt) * 100)}%`;
        }).join(" · ")}）</span>`
      : "";
    return `<span class="tiny" style="${tone(pct)}">${win ? `${esc(win)}剩余 ` : "剩余 "}${pct}%</span>${othersText}`;
  }
  // 仅余额：没有分母，给余额不给比例（画条只会永远满格）
  if (t.hasTrueTotal === false) {
    return `<span class="tiny">余额 ${esc(fmtNumber(t.remaining))}</span>`;
  }
  // 有真分母：剩余 / 总量 + 比例 —— 与账号页的百分比同源
  const pct = pctOf(t.remaining, t.total);
  return `<span class="tiny" style="${tone(pct)}">剩余 ${esc(fmtNumber(t.remaining))} / ${esc(fmtNumber(t.total))}（${pct}%）</span>`;
}

/** 一个账号的一行摘要：剩余 N（积分）/ 剩余 N%（比例）/ 每日配额 / 查询失败 / 备注。
 *  导出仅为可测试（纯函数，无副作用、不读模块 state）。 */
export function accountLine(item) {
  const name = item.label || "未命名账号";
  if (item.error) {
    return `<div class="usage-top"><span class="field-row__text">${esc(name)}</span><span class="tiny" style="color:var(--color-danger)">${esc(item.error)}</span></div>`;
  }
  const t = creditTotals(item);
  const tag = item.plan ? ` <span class="tiny muted">${esc(item.plan)}</span>` : "";
  // 说明型账号（免密钥渠道）：只有 note，没有额度数字。
  // 必须先于「仅余额」分支 —— 否则 creditTotals 的兜底 remaining=0 会把它
  // 渲染成「余额 0」，那是在撒谎（真实事实是「上游不提供额度接口」）。
  if (item.noteOnly) {
    return `<div class="usage-top"><span class="field-row__text">${esc(name)}${tag}</span><span class="tiny muted">${esc(item.note || "上游未提供余额接口")}</span></div>`;
  }
  if (item.creditSummary?.displayKind === "museweb") {
    return `<div class="usage-top"><span class="field-row__text">${esc(name)}${tag}</span><span>${museWebCreditBlock(item.creditSummary)}</span></div>`;
  }
  // 每日配额渠道（Loomy 每天 5000）：展示「今日剩余 / 日额」，不说「余额」。
  if (t.dailyQuota) {
    const quota = Number(t.dailyQuota.quota) || 0;
    const rem = Math.max(0, Math.min(Number(t.remaining) || 0, quota));
    const pct = quota > 0 ? (rem / quota) * 100 : 0;
    const cls = pct <= 10 ? "color:var(--color-danger)" : "";
    return `<div class="usage-top"><span class="field-row__text">${esc(name)}${tag}</span><span class="tiny" style="${cls}">今日剩余 ${esc(fmtNumber(rem))} / ${esc(fmtNumber(quota))}（${pct.toFixed(0)}%）</span></div>`;
  }
  // ── 主数字：**统一口径**（与账号页同一个函数），再挂明细 ──────────
  // ★ 这里曾经是「有明细就直接渲染明细、不显示总口径」，于是同一账号：
  //     账号页 12%（限时 0 + 永久 764 = 764/6600）
  //     额度页 「限时积分 剩余 0 / 共 2100」
  //   用户读到的第一个数字是 0，自然认为两页对不上（报「还是不一样、显示 0%」）。
  //   明细是**补充信息**，必须排在总口径之后 —— 否则最先看到的是某一行而不是结论。
  // ★ 外层 usage-wrap 包住两段：视图函数必须单根节点（check-regression G5b），
  //   裸返回两个兄弟节点会让调用方拼出的段落结构错位。
  const bars = `${planDetailsBlock(item)}${quotaBars(item, { maxVisible: 4 })}`;
  if (bars) {
    return `<div class="usage-wrap">
      <div class="usage-top"><span class="field-row__text">${esc(name)}${tag}</span><span>${headlineInline(t)}</span></div>
      <div class="usage-detail">${bars}</div>
    </div>`;
  }
  if (t.percentMode) {
    const pct = Math.max(0, Math.min(100, Number(t.remaining) || 0));
    const cls = pct <= 10 ? "color:var(--color-danger)" : "";
    return `<div class="usage-top"><span class="field-row__text">${esc(name)}${tag}</span><span class="tiny" style="${cls}">剩余 ${pct.toFixed(0)}%</span></div>`;
  }
  // 只报余额的渠道：显示「余额 N」。**0 分也要显示成 0**，不能退化成
  // 「上游未提供余额接口」——那是完全不同的事实（旧实现把两者混为一谈）。
  const hasBalance = item.quotas && Object.values(item.quotas).some((q) => q && q.balance != null);
  if (!t.hasTrueTotal) {
    if (t.remaining > 0 || hasBalance) {
      return `<div class="usage-top"><span class="field-row__text">${esc(name)}${tag}</span><span class="tiny" style="${t.remaining > 0 ? "" : "color:var(--color-danger)"}">余额 ${esc(fmtNumber(t.remaining))}</span></div>`;
    }
    const note = item.note || (item.quotas && Object.keys(item.quotas).length ? "上游未返回可用余额字段" : "上游未提供余额接口");
    return `<div class="usage-top"><span class="field-row__text">${esc(name)}${tag}</span><span class="tiny muted">${esc(note)}</span></div>`;
  }
  if (t.hasTotal && t.total > 0) {
    const pct = (t.remaining / t.total) * 100;
    const cls = pct <= 10 ? "color:var(--color-danger)" : "";
    return `<div class="usage-top"><span class="field-row__text">${esc(name)}${tag}</span><span class="tiny" style="${cls}">剩余 ${esc(fmtNumber(t.remaining))} / ${esc(fmtNumber(t.total))}</span></div>`;
  }
  return `<div class="usage-top"><span class="field-row__text">${esc(name)}${tag}</span><span class="tiny">余额 ${esc(fmtNumber(t.remaining))}</span></div>`;
}

/**
 * 渠道合并卡：组内所有账号汇成一个总量口径。
 *   真总额度账号 → remaining/total/used 求和（可算比例）；
 *   每日配额账号 → 日额求和、今日剩余求和（分母固定，可算比例）；
 *   仅余额账号   → 余额求和，**不参与比例**（没有分母，画条只会永远满格）；
 *   百分比轴账号 → 取最紧窗口的剩余比例；
 *   多种并存     → 主数字用额度轴，另起行标注其它口径。
 */
function familyCard(family, items, s) {
  if (family === "museweb") {
    const valid = items.filter((item) => !item.error && item.creditSummary?.displayKind === "museweb");
    let weeklyRemaining = null;
    let weeklyResetAt = null;
    let weeklyNote = null;
    let total = 0;
    let remaining = 0;
    let used = 0;
    let extraNote = "";
    for (const item of valid) {
      const detail = item.creditSummary.museweb;
      const pct = Number(detail.weekly?.remaining);
      if (Number.isFinite(pct)) weeklyRemaining = weeklyRemaining === null ? pct : Math.min(weeklyRemaining, pct);
      weeklyResetAt ||= detail.weekly?.resetAt || null;
      weeklyNote ||= detail.weekly?.note || null;
      const displayValue = Number(detail.extraTokens?.displayValue ?? detail.extraTokens?.remaining) || 0;
      const usedPercent = Number(detail.extraTokens?.usedPercent);
      total += displayValue;
      remaining += displayValue;
      used += Number.isFinite(usedPercent) ? displayValue * usedPercent / 100 : (Number(detail.extraTokens?.used) || 0);
      extraNote ||= detail.extraTokens?.note || "";
    }
    const summary = {
      displayKind: "museweb",
      museweb: {
        weekly: {
          used: weeklyRemaining === null ? null : 100 - weeklyRemaining,
          total: 100,
          remaining: weeklyRemaining,
          resetAt: weeklyResetAt,
          note: weeklyNote,
          percent: true,
        },
        extraTokens: { used, total, remaining, unit: "词元", note: extraNote },
      },
    };
    const errors = items.filter((item) => item.error).length;
    return `<div class="credit-block">
      ${valid.length ? museWebCreditBlock(summary) : `<div class="tiny muted">暂无额度数据</div>`}
      ${errors ? `<div class="tiny" style="color:var(--color-danger)">${errors} 个账号查询失败</div>` : ""}
      <div class="credit-block">${items.map(accountLine).join("")}</div>
    </div>`;
  }
  const rows = items.map((item) => ({ item, t: creditTotals(item) }));
  // 免密钥渠道（kilo-free / opencode-zen-free）返回的是**说明型**结果：
  // credits/quotas 都为空，只有 note。它不属于「仅余额」口径 —— 归进去会让
  // 卡片头算出「0 剩余（余额口径）」，把「上游没有额度接口」显示成「余额 0」。
  const noteOnly = rows.filter((r) => !r.item.error && r.item.noteOnly);
  const daily = rows.filter((r) => !r.item.error && !r.item.noteOnly && r.t.dailyQuota);
  const numeric = rows.filter((r) => !r.item.error && !r.item.noteOnly && r.t.hasTotal && r.t.hasTrueTotal !== false && !r.t.percentMode && !r.t.dailyQuota);
  const balanceOnly = rows.filter((r) => !r.item.error && !r.item.noteOnly && !r.t.percentMode && !r.t.dailyQuota && r.t.hasTrueTotal === false);
  const percent = rows.filter((r) => !r.item.error && !r.item.noteOnly && r.t.percentMode);
  const errors = rows.filter((r) => r.item.error).length;

  let sumRemain = 0;
  let sumTotal = 0;
  let sumUsed = 0;
  for (const r of numeric) {
    sumRemain += Number(r.t.remaining) || 0;
    sumTotal += Number(r.t.total) || 0;
    sumUsed += Number(r.t.used) || 0;
  }
  // 每日配额：日额与今日剩余分别求和，分母是「所有账号的日额之和」
  let dailyRemain = 0;
  let dailyQuota = 0;
  for (const r of daily) {
    const quota = Number(r.t.dailyQuota?.quota) || 0;
    dailyQuota += quota;
    dailyRemain += Math.max(0, Math.min(Number(r.t.remaining) || 0, quota));
  }
  let balanceSum = 0;
  for (const r of balanceOnly) balanceSum += Number(r.t.remaining) || 0;
  let minPct = null;
  for (const r of percent) {
    const pct = Math.max(0, Math.min(100, Number(r.t.remaining) || 0));
    minPct = minPct === null ? pct : Math.min(minPct, pct);
  }

  const parts = [];
  if (numeric.length > 0) {
    parts.push(creditHeadline({ remaining: sumRemain, total: sumTotal, used: sumUsed, hasTotal: true, hasTrueTotal: true }));
  }
  if (daily.length > 0) {
    parts.push(creditHeadline({
      remaining: dailyRemain,
      total: dailyQuota,
      used: Math.max(0, dailyQuota - dailyRemain),
      hasTotal: true,
      hasTrueTotal: true,
      dailyQuota: { quota: dailyQuota, label: "每日积分" },
    }));
  }
  if (balanceOnly.length > 0) {
    // 只有余额：给数字不给条（旧实现画 100% 满格条，用户以为额度没消耗）
    parts.push(`<div class="credit-head">
      <span class="credit-main">${esc(fmtNumber(balanceSum))}</span>
      <span class="credit-unit">剩余积分（余额口径）</span>
    </div>
    <div class="credit-foot">上游只返回当前余额，没有总额度，无法计算占比</div>`);
  }
  if (percent.length > 0) {
    // ★ 2026-11-17：卡片头的百分比口径要带上「主窗口 + 全部窗口」，
    //   与单账号行（accountLine → headlineInline）保持同一套信息量。
    //   原来卡片头只给一个光秃秃的百分比，用户看不出这个渠道是 5 小时窗口
    //   还是周窗口在用尽 —— 而三个同类渠道恰恰就是在这里长得不一样。
    const sample = percent[0].t;
    const wins = Array.isArray(sample.windows) ? sample.windows : [];
    const winSummary = wins.length
      ? ` · ${wins.map((w) => {
          const wt = Number(w.total) || 100;
          const wu = Math.min(Math.max(0, Number(w.used) || 0), wt);
          const pct = Math.round(((wt - wu) / wt) * 100);
          return `${esc(w.name)} ${pct}%`;
        }).join(" · ")}`
      : "";
    parts.push(
      numeric.length > 0 || daily.length > 0 || balanceOnly.length > 0
        ? `<div class="tiny muted">另有 ${percent.length} 个比例口径账号 · 最紧窗口剩余 <strong>${minPct.toFixed(0)}%</strong>${winSummary}</div>`
        : `${creditHeadline({
            remaining: minPct ?? 0,
            total: 100,
            used: 100 - (minPct ?? 0),
            hasTotal: true,
            percentMode: true,
            primaryWindow: sample.primaryWindow,
            windows: wins,
          })}${wins.length ? `<div class="credit-foot">${wins.map((w) => {
            const wt = Number(w.total) || 100;
            const wu = Math.min(Math.max(0, Number(w.used) || 0), wt);
            return `${esc(w.name)} 剩 ${Math.round(((wt - wu) / wt) * 100)}%`;
          }).join(" · ")}</div>` : ""}`,
    );
  }
  if (noteOnly.length > 0) {
    // 说明型账号：没有余额也没有分母，只把「为什么没有额度」说清楚（不打数字）
    parts.push(`<div class="credit-foot">${esc(noteOnly[0].item.note || "上游未提供余额接口")}</div>`);
  }
  if (numeric.length === 0 && daily.length === 0 && balanceOnly.length === 0 && percent.length === 0 && errors === 0 && noteOnly.length === 0) {
    parts.push(`<div class="tiny muted">暂无额度数据</div>`);
  }
  if (errors > 0) {
    parts.push(`<div class="tiny" style="color:var(--color-danger)">${errors} 个账号查询失败</div>`);
  }
  // 组内账号明细（一行一个），**分页渲染**。
  const totalPages = Math.max(1, Math.ceil(items.length / PER_PAGE));
  const curPage = Math.min(Math.max(1, s?.quotaPages?.[family] || 1), totalPages);
  const pageItems = totalPages > 1 ? items.slice((curPage - 1) * PER_PAGE, curPage * PER_PAGE) : items;
  parts.push(`<div class="credit-block">${pageItems.map(accountLine).join("")}</div>`);
  if (totalPages > 1) {
    parts.push(`<div class="pager">
      <button type="button" class="pg-btn" data-quota-page="${esc(family)}" data-quota-page-dir="prev" ${curPage <= 1 ? "disabled" : ""} aria-label="上一页">上一页</button>
      <span class="pg-total">第 <span class="num">${curPage}</span> / ${totalPages} 页 · 共 <span class="num">${items.length}</span> 个账号</span>
      <button type="button" class="pg-btn" data-quota-page="${esc(family)}" data-quota-page-dir="next" ${curPage >= totalPages ? "disabled" : ""} aria-label="下一页">下一页</button>
    </div>`);
  }

  return `<div class="credit-block">
    ${channelLogo(family, 22)}
    <div>${parts.join("")}</div>
  </div>`;
}

export function aggregateQuotaItems(items) {
  return items.reduce((acc, item) => {
    if (item.error) {
      acc.errors += 1;
      return acc;
    }
    const t = creditTotals(item);
    // 说明型账号（免密钥渠道）：没有额度数字，不计入任何额度口径，
    // 否则会被当成「仅余额」把 aggregate 的余额汇总加上一个 0。
    if (item.noteOnly) {
      acc.noteAccounts += 1;
      return acc;
    }
    if (t.displayKind === "museweb") {
      acc.tokenOnly += Number(t.museweb?.extraTokens?.displayValue ?? t.museweb?.extraTokens?.remaining) || 0;
      const pct = Number(t.museweb?.weekly?.remaining);
      if (Number.isFinite(pct)) {
        const bounded = Math.max(0, Math.min(100, pct));
        acc.minPct = acc.minPct === null ? bounded : Math.min(acc.minPct, bounded);
        acc.percentAccounts += 1;
      }
      acc.tokenAccounts += 1;
    } else if (t.dailyQuota) {
      const quota = Number(t.dailyQuota.quota) || 0;
      acc.remain += Math.max(0, Math.min(Number(t.remaining) || 0, quota));
      acc.total += quota;
      acc.accounts += 1;
      acc.dailyAccounts += 1;
    } else if (t.percentMode) {
      const pct = Math.max(0, Math.min(100, Number(t.remaining) || 0));
      acc.minPct = acc.minPct === null ? pct : Math.min(acc.minPct, pct);
      acc.percentAccounts += 1;
    } else if (t.hasTrueTotal !== false && t.hasTotal) {
      acc.remain += Number(t.remaining) || 0;
      acc.total += Number(t.total) || 0;
      acc.accounts += 1;
    } else {
      acc.balanceOnly += Number(t.remaining) || 0;
      acc.balanceAccounts += 1;
    }
    return acc;
  }, {
    remain: 0,
    total: 0,
    accounts: 0,
    minPct: null,
    percentAccounts: 0,
    balanceOnly: 0,
    balanceAccounts: 0,
    dailyAccounts: 0,
    tokenOnly: 0,
    tokenAccounts: 0,
    noteAccounts: 0,
    errors: 0,
  });
}

// ════════════════════════════════════════════════════════════
// 积分消耗统计卡（2026-11-20，用户要「统计今天各渠道分别用了多少积分」的饼图）
// ════════════════════════════════════════════════════════════

/** 区间选项：与调用记录页（logs.js 的 presetRange）**同一套语义**。 */
const CREDIT_RANGES = [
  ["today", "今天"],
  ["yesterday", "昨天"],
  ["7d", "近 7 天"],
  ["30d", "近 30 天"],
  ["all", "全部"],
];

/** 明细行的状态标记：余额回升 / 每日额度渠道。 */
function warnTag(row) {
  if (row.suspicious) {
    return `<span class="tiny" style="color:var(--color-warning)" title="余额比当天首次查询时更高：可能是每日额度刷新、充值，或换了账号">余额回升</span>`;
  }
  if (row.dailyReset) {
    return `<span class="tiny muted" title="该渠道每天刷新额度，零点后会回满">每日额度</span>`;
  }
  return "";
}

/**
 * 积分消耗卡。
 *
 * ── ★ 积分与 token 分两张饼（2026-11-20 一稿的错误）
 *   两类渠道的单位不同：有余额口径的渠道，消耗是**积分**；只有 token 的渠道，
 *   消耗是**token 数**。第一版把两者相加得到 total=166060 ——
 *   这个数既不表示积分也不表示 tokens，是一张无法解释的图。
 *   现在拆成两个区块、两张饼、两个总量，各自独立。
 *
 * ── 三种「没图」的状态必须分开显示（不能都写成 0）
 *   ① 还没有任何数据（没打开过额度页 → 快照未建立）
 *   ② 有数据但确实没消耗（余额没变）
 *   ③ 查询失败
 *   全写「0 积分」会让用户以为统计坏了。
 */
function creditStatsCard(s) {
  const stats = s.creditStats;
  const rangeLabel = CREDIT_RANGES.find(([k]) => k === s.creditRange)?.[1] || "今天";
  const rangeSelect = `<select class="input" style="width:auto" data-credit-range>${CREDIT_RANGES
    .map(([key, label]) => `<option value="${esc(key)}" ${s.creditRange === key ? "selected" : ""}>${esc(label)}</option>`)
    .join("")}</select>`;

  const head = `<header class="card__head">
    <div class="card__titles">
      <div class="card__title">积分消耗（${esc(rangeLabel)}）</div>
      <div class="card__desc">各渠道用了多少积分；只按 token 计费的渠道单独列出，单位是 token。</div>
    </div>
    <div class="card__actions">${rangeSelect}</div>
  </header>`;

  /** 一组渠道的饼图 + 明细行。unit 决定中心文字与后缀，不能混用。 */
  const group = (rows, { title, unitLabel, suffix, center }) => {
    if (!rows.length) return "";
    const chart = pieChart(rows, (row) => row.label || row.family, {
      field: "spent", size: 168, thickness: 30, unit: { center, suffix },
    });
    const detail = rows.map((row) => `<div class="credit-block" style="padding:var(--space-1) 0">
      ${channelLogo(row.family, 18)}
      <div style="flex:1;min-width:0">
        <div class="field-row__text">${esc(row.label || row.family)} ${warnTag(row)}</div>
        <div class="tiny muted">
          消耗 <span class="num">${esc(fmtNumber(row.spent))}</span> ${esc(unitLabel)}
          ${/* 多账号必须标注：首末余额是各账号**求和**，不标会被当成单一账号的轨迹
                 （审查实测：A 5000→4500 + B 100→5000 会显示「5100 → 9500」） */ ""}
          ${row.accountCount > 1 ? ` · ${row.accountCount} 个账号合计` : ""}
          ${row.first !== null && row.first !== undefined
            ? ` · 余额 ${esc(fmtNumber(row.first))} → ${esc(fmtNumber(row.latest))}`
            : ""}
        </div>
      </div>
    </div>`).join("");
    return `<div style="margin-bottom:var(--space-4)">
      <div class="tiny muted" style="margin-bottom:var(--space-2)">${esc(title)}</div>
      ${chart || `<div class="tiny muted">消耗量都太小，画不出占比</div>`}
      <div style="margin-top:var(--space-2)">${detail}</div>
    </div>`;
  };

  const body = (() => {
    if (s.creditLoading && !stats) {
      return `<div class="card__body"><div class="sk-row"><div class="sk sk--circle"></div><div class="sk sk--line"></div></div></div>`;
    }
    if (s.creditError) {
      return `<div class="card__body">
        <div class="tiny" style="color:var(--color-danger)">统计读取失败：${esc(s.creditError)}</div>
        <button class="btn btn--sm btn--ghost" type="button" data-credit-reload style="margin-top:var(--space-2)">重试</button>
      </div>`;
    }
    if (!stats) {
      return `<div class="card__body"><div class="tiny muted">正在读取统计…</div></div>`;
    }
    if (!stats.hasData) {
      return `<div class="card__body">
        <div class="empty">
          <div class="empty__icon" aria-hidden="true">${icon("activity", 22)}</div>
          <div class="empty__title">${esc(rangeLabel)}还没有消耗记录</div>
          <div class="empty__text">消耗靠余额快照的差值算出来，所以要先有两次快照：点「刷新全部」或过一会儿再回来看，数据就会出现。${stats.lastDay ? `最近有数据的一天：${esc(stats.lastDay)}。` : ""}</div>
        </div>
      </div>`;
    }

    const creditRows = stats.credits?.rows || [];
    const tokenRows = stats.tokens?.rows || [];

    const notes = [];
    if (stats.suspiciousFamilies > 0) {
      notes.push(`${stats.suspiciousFamilies} 个渠道余额回升（可能每日刷新/充值），已按 0 计`);
    }
    if (stats.firstDay) notes.push(`数据从 ${stats.firstDay} 起`);
    // ★ 快照法的固有盲区，必须说出来：用户可能对不上上游面板的数字
    notes.push("按余额差计算，当天首次查询之前的消耗不计入");

    return `<div class="card__body">
      <div class="credit-total" style="margin-bottom:var(--space-3)">
        <span class="credit-main">${esc(fmtNumber(stats.credits?.total || 0))}</span>
        <span class="credit-unit">消耗积分（${creditRows.length} 个渠道）</span>
      </div>
      ${group(creditRows, { title: "按积分统计（余额差）", unitLabel: "积分", suffix: " 积分", center: "总积分" })}
      ${group(tokenRows, { title: "按 token 统计（这些渠道没有积分口径，单位是 token）", unitLabel: "tokens", suffix: " tokens", center: "总 tokens" })}
      ${notes.length ? `<p class="tiny muted" style="margin-top:var(--space-2)">${notes.map(esc).join(" · ")}</p>` : ""}
    </div>`;
  })();

  return `<section class="card" data-credit-stats>${head}${body}</section>`;
}

// ════════════════════════════════════════════════════════════
// 视图（旧 L329-455 逐字搬，class 换新设计语言）
// ════════════════════════════════════════════════════════════

function view() {
  if (state.loading && state.quotas.length === 0) {
    return `<div class="page">
      <div class="card"><div class="card__body">
        ${[0, 1, 2, 3].map(() => `<div class="sk-row"><div class="sk sk--circle"></div><div class="sk sk--line"></div></div>`).join("")}
      </div></div>
    </div>`;
  }
  if (state.error && state.quotas.length === 0) {
    return `<div class="page">
      <div class="error">
        <div class="error__title">积分数据加载失败</div>
        <div class="error__text">${esc(state.error)}</div>
        <button class="btn btn--md btn--primary" type="button" data-act="reload">${icon("refresh", 14)} 重试</button>
      </div>
    </div>`;
  }
  const families = [...new Set(state.quotas.map((item) => item.family))];
  const filtered = state.source === "all" ? state.quotas : state.quotas.filter((item) => item.family === state.source);
  // 按渠道归组，**一页全展示**：14 个渠道一页完全放得下，还有折叠按钮兜底，不分页。
  const groups = new Map();
  for (const item of filtered) {
    if (!groups.has(item.family)) groups.set(item.family, []);
    groups.get(item.family).push(item);
  }
  // 顶部汇总：真分母 + 每日配额账号求和；纯余额与比例口径分别单列。
  //
  // 旧实现把「只有余额」的账号也算进 total 分母（余额当分母），于是
  // 这批账号的 used 恒为 0、比例恒 100%，整页汇总条被拉满
  // ——用户看到的就是「进度条好像永远都是百分百」。
  const agg = aggregateQuotaItems(filtered);
  const remainLabel = [
    agg.accounts > 0 ? `${fmtNumber(agg.remain)}${agg.total > 0 ? ` / ${fmtNumber(agg.total)}` : ""}` : null,
    agg.balanceAccounts > 0 ? `余额 ${fmtNumber(agg.balanceOnly)}（${agg.balanceAccounts} 个仅余额渠道）` : null,
    agg.tokenAccounts > 0 ? `永久词元 ${fmtToken(agg.tokenOnly)}` : null,
    agg.minPct !== null ? `最紧 ${agg.minPct.toFixed(0)}%` : null,
  ].filter(Boolean).join(" · ") || "—";
  // 失败态标记：749 个账号全查询失败时（本地环境常见），
  // 「剩余总额 —」是无效信息 —— 显示「不可用 / 全部查询失败」比一个孤立的
  // 短横线明确，用户能立刻判断是「没数据」还是「后端挂了」。
  const allFailed = filtered.length > 0 && agg.errors >= filtered.length;
  const remainEmpty = remainLabel === "—";
  // 汇总进度条：只有存在真分母（额度轴）时才画。
  const overallPct = agg.total > 0
    ? Math.max(0, Math.min(100, (agg.remain / agg.total) * 100))
    : agg.minPct !== null
      ? agg.minPct
      : null;
  const pctColor = overallPct === null
    ? "var(--color-ink-3)"
    : overallPct <= 10 ? "var(--color-danger)" : overallPct <= 30 ? "var(--color-warning)" : "var(--color-success)";
  const sourceOptions = [
    `<option value="all">全部来源（${state.quotas.length}）</option>`,
    ...families.map((family) => {
      const meta = familyMeta(family);
      const count = state.quotas.filter((item) => item.family === family).length;
      return `<option value="${esc(family)}" ${state.source === family ? "selected" : ""}>${esc(meta.label)}（${count}）</option>`;
    }),
  ].join("");

  const cell = (label, value, sub, tone = "") => `<div class="strip__cell">
    <div class="strip__label">${esc(label)}</div>
    <div class="strip__value ${tone}">${value}</div>
    <div class="strip__sub">${esc(sub)}</div>
  </div>`;

  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">额度</h1>
      <p class="page-head__desc">按渠道合并展示积分、套餐与额度窗口</p>
    </div>
    <div class="page-head__actions">
      <button class="btn btn--md btn--ghost" type="button" data-act="refresh-quotas">${icon("refresh", 14)} 刷新全部</button>
    </div>
  </header>

  <div class="strip">
    ${cell("账号", String(filtered.length), "当前来源", "is-primary")}
    ${cell("剩余总额",
      remainEmpty
        ? `<span class="tiny muted">不可用</span>`
        : `<span style="color:${pctColor};font-size:var(--font-lg)">${esc(remainLabel)}</span>`,
      remainEmpty
        ? (allFailed ? "全部查询失败" : agg.noteAccounts ? "免密钥渠道无额度接口" : "无额度数据")
        : `${families.length} 个渠道${overallPct !== null ? ` · ${overallPct.toFixed(0)}%` : ""}`,
      "strip__value--text")}
    ${cell("渠道", String(families.length), agg.percentAccounts ? `${agg.percentAccounts} 个按最紧窗口` : agg.balanceAccounts ? `${agg.balanceAccounts} 个仅余额` : agg.noteAccounts ? `${agg.noteAccounts} 个免密钥（无额度接口）` : "积分类", "strip__value--secondary")}
    ${cell("查询失败", String(agg.errors), agg.errors ? (allFailed ? "请检查上游凭据" : "需重试") : "全部成功", agg.errors ? "strip__value--secondary is-bad" : "strip__value--secondary")}
    ${cell("可用账号", String(filtered.length - agg.errors), agg.errors ? `${agg.errors} 个不可查询` : "全部可查询", "strip__value--secondary")}
  </div>

  ${/* ★ 2026-11-20：积分消耗统计（放在数据带之后、来源筛选之前 ——
         它是「今天花了多少」的概览，逻辑上属于顶部摘要，不是某个渠道的明细） */ ""}
  ${creditStatsCard(state)}

  <div class="bar">
    <label class="tiny muted" for="quota-source">来源</label>
    <select id="quota-source" class="input" style="width:auto">${sourceOptions}</select>
  </div>

  ${filtered.length === 0
    ? `<section class="card"><div class="card__body">
        <div class="empty">
          <div class="empty__icon" aria-hidden="true">${icon("database", 22)}</div>
          <div class="empty__title">该来源暂无账号</div>
          <div class="empty__text">切换来源或添加账号后，这里会显示积分、套餐与额度窗口。</div>
        </div>
      </div></section>`
    : [...groups.entries()].map(([family, items]) => {
        const meta = familyMeta(family);
        // collapsed 为 null = 首屏态：只展开第一个分组。
        // 609 个账号的额度卡全展开实测 13866px（15 屏），只展开首组保证首屏有内容且不无限长。
        const firstFamily = groups.keys().next().value;
        const isCollapsed = state.collapsed === null || state.collapsed === undefined
          ? family !== firstFamily
          : Boolean(state.collapsed?.[family]);
        return `<section class="card quota-group${isCollapsed ? " is-collapsed" : ""}" data-quota-group="${esc(family)}">
          <header class="card__head quota-group__head" data-quota-collapse="${esc(family)}">
            ${channelLogo(family, 20)}
            <button type="button" class="quota-group__toggle" aria-expanded="${isCollapsed ? "false" : "true"}">
              <span class="card__title">${esc(meta.label)}</span>
              <span class="badge">${items.length} 个账号</span>
            </button>
            <span class="quota-group__chevron" aria-hidden="true">${icon(isCollapsed ? "chevronRight" : "chevronDown", 16)}</span>
          </header>
          <div class="card__body" ${isCollapsed ? "hidden" : ""}>
            ${familyCard(family, items, state)}
          </div>
        </section>`;
      }).join("")}
</div>`;
}

function paint() {
  if (container) container.innerHTML = view();
}

async function load() {
  try {
    const data = await apiGet("/api/quotas");
    state.quotas = data?.quotas || [];
    state.loading = false;
    state.error = null;
  } catch (err) {
    state.loading = false;
    state.error = errorMessage(err);
    toast.error(errorMessage(err));
  }
}

/**
 * 拉积分消耗统计（2026-11-20）。
 *
 * ── 为什么不和 /api/quotas 放同一个 Promise.all
 *   /api/quotas 是逐账号打上游（线上实测 1.5–4.3s），而 /api/credit-stats
 *   只读本地按天文件（毫秒级）。绑在一起会让快接口陪慢接口等 ——
 *   这正是账号页踩过的坑（见 accounts.js::load 的注释）。
 *   所以统计单独跑、回来再重绘一次。
 *
 * ── 抓快照的时机
 *   /api/quotas 完成后后端才会写入今天的快照（quota-service 的 recordCreditSnapshot）。
 *   所以统计必须在额度查询**之后**拉，否则「刚刷新的额度」还没进统计。
 */
async function loadCreditStats() {
  if (state.creditLoading) return;
  state.creditLoading = true;
  try {
    const data = await apiGet(`/api/credit-stats?range=${encodeURIComponent(state.creditRange)}`);
    state.creditStats = data || null;
    state.creditError = null;
  } catch (err) {
    // 统计失败不该让额度页报错 —— 额度本身仍是可用的
    state.creditError = errorMessage(err);
  } finally {
    state.creditLoading = false;
    paint();
  }
}

// ════════════════════════════════════════════════════════════
// 生命周期
// ════════════════════════════════════════════════════════════

export const meta = {
  title: "额度",
  subtitle: "按渠道合并展示积分、套餐与额度窗口",
  eyebrow: "QUOTAS",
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
    /**
     * ★ 2026-11-21：选择器补 [data-credit-reload]。
     *
     * 积分消耗卡的错误态有「重试」按钮（data-credit-reload），但它的分派分支
     * 写在下面（`if (el.dataset.creditReload !== undefined)`）—— 而这里的
     * closest 没列它，`el` 恒为 null 直接 return，那条分支**永不可达**。
     * 用户点重试毫无反应，只能绕道点页头「刷新全部」才能恢复（审查实测）。
     */
    const el = e.target.closest("[data-act], [data-quota-collapse], [data-quota-page], [data-credit-reload]");
    if (!el) return;
    if (el.dataset.act === "reload") { await load(); paint(); return; }
    if (el.dataset.act === "refresh-quotas") {
      el.disabled = true;
      const original = el.innerHTML;
      el.innerHTML = `${icon("refresh", 14)} 刷新中…`;
      await load();
      paint();
      // ★ 额度查询完成后后端才写入今天的最新快照 → 统计必须在这之后重拉，
      //   否则饼图仍是刷新前那一刻的余额。
      loadCreditStats();
      // paint 重建了 DOM，原按钮已不在；无需恢复
      return;
    }
    // ★ 2026-11-20：积分统计卡的重试按钮
    if (el.dataset.creditReload !== undefined) {
      state.creditError = null;
      paint();
      await loadCreditStats();
      return;
    }
    if (el.dataset.quotaCollapse) {
      const family = el.dataset.quotaCollapse;
      // collapsed 为 null 表示「只展开首组」，点任意组头时先物化成显式集合
      // （除首组外全部折叠），再 toggle 目标组，否则点首组会变成全折叠。
      const groupKeys = [...container.querySelectorAll("[data-quota-collapse]")].map((b) => b.dataset.quotaCollapse);
      const first = groupKeys[0];
      const base = state.collapsed && typeof state.collapsed === "object"
        ? { ...state.collapsed }
        : Object.fromEntries(groupKeys.filter((g) => g !== first).map((g) => [g, true]));
      base[family] = !base[family];
      state.collapsed = base;
      paint();
      return;
    }
    if (el.dataset.quotaPage) {
      const family = el.dataset.quotaPage;
      const dir = el.dataset.quotaPageDir;
      const cur = state.quotaPages?.[family] || 1;
      const next = Math.max(1, cur + (dir === "next" ? 1 : -1));
      state.quotaPages = { ...(state.quotaPages || {}), [family]: next };
      paint();
      return;
    }
  }, sig);

  target.addEventListener("change", (e) => {
    // ★ 2026-11-20：积分统计的区间切换（与调用记录页同一套 preset）
    if (e.target.hasAttribute?.("data-credit-range")) {
      state.creditRange = e.target.value || "today";
      state.creditStats = null;      // 切换区间时先清空，避免短暂显示旧区间的数字
      state.creditError = null;
      paint();
      loadCreditStats();
      return;
    }
    if (e.target.id !== "quota-source") return;
    // 换来源时重置页码，否则会停在上一来源的第 N 页而在新来源里显示空
    state.source = e.target.value || "all";
    state.quotaPages = {};
    paint();
  }, sig);

  /**
   * 初次加载顺序（2026-11-20）：
   *   ① load()           —— 逐账号查额度（慢，1.5–4.3s），它同时会在后端写入今天的快照
   *   ② loadCreditStats() —— 读本地按天文件（快），必须在 ① 之后才能看到刚写入的快照
   * 反过来先拉统计，第一天会永远显示「还没有数据」。
   */
  await load();
  paint();
  await loadCreditStats();
}

export function destroy() {
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  container = null;
}
