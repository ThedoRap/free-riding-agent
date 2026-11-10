import { errorFrameHtml } from "../frame.js";
import { esc, on } from "../dom.js";
import { apiGet } from "../api.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { channelLogo } from "../channel-logos.js";
import { createStore } from "../store.js";
import {
  familyMeta,
  providerTag,
  emptyState,
  loadingBlock,
  errorMessage,
  creditBar,
  creditHeadline,
  museWebCreditBlock,
  quotaBars,
  fmtCredit,
  fmtToken,
  formatDateTime,
} from "../ui.js";

/**
 * 额度管理：**每个渠道（family）合并成一张卡**。
 *
 * 此前是「每个账号一张长卡」——Loomy 十几个账号能拉出一屏卡片，用户反馈
 * 「不应该合成在一起吗」。现在同渠道的所有账号在卡头汇成一行总量
 * （积分类求和；只有百分比的渠道取最紧窗口的剩余比例），组内每个账号
 * 退化为一行摘要。有绝对积分数的渠道显示「剩余 N / 总 M」，
 * 只有百分比的渠道（KimiWork Free / OpenCode / Accio / Antigravity）
 * 统一按「剩余 N%」展示——两种口径不再混在一个数字里。
 */

const store = createStore({
  quotas: [],
  loading: true,
  error: null,
  source: "all",
  collapsed: null,
  // 每个渠道组各自的页码：749 个账号全平铺会到 4.3 屏，改为每页 50 行。
  quotaPages: {},
});
let container = null;
let unsubscribe = null;
let refreshHandler = null;

function fmtNumber(value) {
  return fmtCredit(value);
}

/**
 * 账号积分口径：优先用后端归一后的 creditSummary（所有渠道同一个算法），
 * 后端没给（老数据）时才在本地按「Total Points 优先、否则 credits 当剩余」兜底。
 */
function creditTotals(item) {
  if (item.creditSummary) return item.creditSummary;
  const totalPoints = item.quotas?.["Total Points"];
  const total = Number(totalPoints?.total) || 0;
  if (total > 0) {
    const used = Math.min(Math.max(0, Number(totalPoints?.used) || 0), total);
    return { remaining: Math.max(0, total - used), total, used, hasTotal: true, hasTrueTotal: true, percentMode: false };
  }
  // 兜底路径同样要标 hasTrueTotal:false —— 没有真分母，不能画比例条
  return { remaining: Number(item.credits) || 0, total: 0, used: 0, hasTotal: false, hasTrueTotal: false, percentMode: false };
}

/**
 * 套餐明细：**只显示「开始 / 到期」**。
 *
 * 此前还渲染「模型：…」「调用：https://…」两行，对用户没有信息量：
 * 模型列表在模型页按渠道分组列全了，调用端点属于实现细节。
 *
 * 时间必须走 formatDateTime 转成本地时间：上游给的是 ISO（
 * `2027-08-28T10:00:00.000Z`），直接 esc() 出来就是那一串原始字符串
 * ——用户看到的就是「转换时间输出格式不对」。
 */
function planDetailsBlock(item) {
  const details = Array.isArray(item.planDetails) ? item.planDetails : [];
  if (details.length === 0) return "";
  const date = (value) => (value ? esc(formatDateTime(value)) : "上游未提供");
  return details.map((detail) => `<div class="quota-plan-detail">
    <div><strong>${esc(detail.name)}</strong> <span class="muted">${esc(detail.channel || detail.provider || "")}</span></div>
    <div class="muted">开始 ${date(detail.startedAt)} · 到期 ${date(detail.expiresAt)}</div>
  </div>`).join("");
}

/** 一个账号的一行摘要：剩余 N（积分）/ 剩余 N%（比例）/ 每日配额 / 查询失败 / 备注。 */
function accountLine(item) {
  const name = item.label || "未命名账号";
  if (item.error) {
    return `<div class="quota-account-line"><span>${esc(name)}</span><span class="error-text">${esc(item.error)}</span></div>`;
  }
  const t = creditTotals(item);
  const tag = item.plan ? ` <span class="muted" style="font-size:10.5px">${esc(item.plan)}</span>` : "";
  if (item.creditSummary?.displayKind === "museweb") {
    return `<div class="quota-account-line"><span>${esc(name)}${tag}</span><span>${museWebCreditBlock(item.creditSummary)}</span></div>`;
  }
  // 每日配额渠道（Loomy 每天 5000）：展示「今日剩余 / 日额」，不说「余额」。
  if (t.dailyQuota) {
    const quota = Number(t.dailyQuota.quota) || 0;
    const rem = Math.max(0, Math.min(Number(t.remaining) || 0, quota));
    const pct = quota > 0 ? (rem / quota) * 100 : 0;
    const cls = pct <= 10 ? "error-text" : "";
    return `<div class="quota-account-line"><span>${esc(name)}${tag}</span><span class="${cls}">今日剩余 ${esc(fmtNumber(rem))} / ${esc(fmtNumber(quota))}（${pct.toFixed(0)}%）</span></div>`;
  }
  const bars = `${planDetailsBlock(item)}${quotaBars(item, { maxVisible: 4 })}`;
  if (bars) {
    return `<div class="quota-account-line"><span>${esc(name)}${tag}</span><span>${bars}</span></div>`;
  }
  if (t.percentMode) {
    const pct = Math.max(0, Math.min(100, Number(t.remaining) || 0));
    const cls = pct <= 10 ? "error-text" : "";
    return `<div class="quota-account-line"><span>${esc(name)}${tag}</span><span class="${cls}">剩余 ${pct.toFixed(0)}%</span></div>`;
  }
  // 只报余额的渠道：显示「余额 N」。**0 分也要显示成 0**，不能退化成
  // 「上游未提供余额接口」——那是完全不同的事实（旧实现把两者混为一谈）。
  const hasBalance = item.quotas && Object.values(item.quotas).some((q) => q && q.balance != null);
  if (!t.hasTrueTotal) {
    if (t.remaining > 0 || hasBalance) {
      return `<div class="quota-account-line"><span>${esc(name)}${tag}</span><span class="${t.remaining > 0 ? "" : "error-text"}">余额 ${esc(fmtNumber(t.remaining))}</span></div>`;
    }
    // 真的没有余额字段，也没有任何额度行：这才是「上游未提供余额接口」
    const note = item.note || (item.quotas && Object.keys(item.quotas).length ? "上游未返回可用余额字段" : "上游未提供余额接口");
    return `<div class="quota-account-line"><span>${esc(name)}${tag}</span><span class="muted">${esc(note)}</span></div>`;
  }
  if (t.hasTotal && t.total > 0) {
    const pct = (t.remaining / t.total) * 100;
    const cls = pct <= 10 ? "error-text" : "";
    return `<div class="quota-account-line"><span>${esc(name)}${tag}</span><span class="${cls}">剩余 ${esc(fmtNumber(t.remaining))} / ${esc(fmtNumber(t.total))}</span></div>`;
  }
  return `<div class="quota-account-line"><span>${esc(name)}${tag}</span><span>余额 ${esc(fmtNumber(t.remaining))}</span></div>`;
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
    return `<div class="account-card family-card">
      ${channelLogo(family, 22)}
      <div class="account-main">
        ${valid.length ? museWebCreditBlock(summary) : `<div class="quota-bind-line">暂无额度数据</div>`}
        ${errors ? `<div class="quota-bind-line error-text">${errors} 个账号查询失败</div>` : ""}
        <div class="quota-accounts">${items.map(accountLine).join("")}</div>
      </div>
    </div>`;
  }
  const rows = items.map((item) => ({ item, t: creditTotals(item) }));
  const daily = rows.filter((r) => !r.item.error && r.t.dailyQuota);
  const numeric = rows.filter((r) => !r.item.error && r.t.hasTotal && r.t.hasTrueTotal !== false && !r.t.percentMode && !r.t.dailyQuota);
  const balanceOnly = rows.filter((r) => !r.item.error && !r.t.percentMode && !r.t.dailyQuota && r.t.hasTrueTotal === false);
  const percent = rows.filter((r) => !r.item.error && r.t.percentMode);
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
    <div class="credit-foot muted">上游只返回当前余额，没有总额度，无法计算占比</div>`);
  }
  if (percent.length > 0) {
    parts.push(
      numeric.length > 0 || daily.length > 0 || balanceOnly.length > 0
        ? `<div class="quota-bind-line">另有 ${percent.length} 个比例口径账号 · 最紧窗口剩余 <strong>${minPct.toFixed(0)}%</strong></div>`
        : creditHeadline({ remaining: minPct ?? 0, total: 100, used: 100 - (minPct ?? 0), hasTotal: true, percentMode: true }),
    );
  }
  if (numeric.length === 0 && daily.length === 0 && balanceOnly.length === 0 && percent.length === 0 && errors === 0) {
    parts.push(`<div class="quota-bind-line">暂无额度数据</div>`);
  }
  if (errors > 0) {
    parts.push(`<div class="quota-bind-line error-text">${errors} 个账号查询失败</div>`);
  }
  // 组内账号明细（一行一个），**分页渲染**。
  // 749 个账号全平铺时，单是 OpenCode 组就 3538px（154 行），
  // 整页 3912px / 4.3 屏。渠道折叠只能折叠整组，
  // 用户想看完一个渠道仍要滚 3 屏。改为每页 50 行，
  // 分页器只在超出时出现（与 accounts 页一致的做法）。
  const PER_PAGE = 50;
  const totalPages = Math.max(1, Math.ceil(items.length / PER_PAGE));
  const curPage = Math.min(Math.max(1, s?.quotaPages?.[family] || 1), totalPages);
  const pageItems = totalPages > 1 ? items.slice((curPage - 1) * PER_PAGE, curPage * PER_PAGE) : items;
  parts.push(`<div class="quota-accounts">${pageItems.map(accountLine).join("")}</div>`);
  if (totalPages > 1) {
    parts.push(`<div class="pager quota-pager">
      <button type="button" class="pg-btn" data-quota-page="${esc(family)}" data-quota-page-dir="prev" ${curPage <= 1 ? "disabled" : ""} aria-label="上一页">上一页</button>
      <span class="pg-total">第 <span class="num">${curPage}</span> / ${totalPages} 页 · 共 <span class="num">${items.length}</span> 个账号</span>
      <button type="button" class="pg-btn" data-quota-page="${esc(family)}" data-quota-page-dir="next" ${curPage >= totalPages ? "disabled" : ""} aria-label="下一页">下一页</button>
    </div>`);
  }

  return `<div class="account-card family-card">
    ${channelLogo(family, 22)}
    <div class="account-main">${parts.join("")}</div>
  </div>`;
}

export function aggregateQuotaItems(items) {
  return items.reduce((acc, item) => {
    if (item.error) {
      acc.errors += 1;
      return acc;
    }
    const t = creditTotals(item);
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
    errors: 0,
  });
}

function view(s) {
  if (s.loading && s.quotas.length === 0) {
    return `<div class="stack"><div class="panel"><div class="panel-body">${loadingBlock(4)}</div></div></div>`;
  }
  if (s.error && s.quotas.length === 0) {
    // 错误态保留页面框架（改前裸 panel 让整页塌到 347px）
    return errorFrameHtml("quotas", emptyState({
      iconName: "alert",
      title: "积分数据加载失败",
      text: s.error,
      action: `<button type="button" class="btn btn-primary" data-act="reload">${icon("refresh", 14)} 重试</button>`,
    }));
  }
  const families = [...new Set(s.quotas.map((item) => item.family))];
  const filtered = s.source === "all" ? s.quotas : s.quotas.filter((item) => item.family === s.source);
  // 按渠道归组，**一页全展示**：此前两版分页（按账号 6 个/页、按渠道 6 个/页）
  // 都把同渠道或部分渠道拆得到处都是，用户两次反馈"分卡/分页出问题"。
  // 14 个渠道一页完全放得下，还有折叠按钮兜底，不再分页。
  const groups = new Map();
  for (const item of filtered) {
    if (!groups.has(item.family)) groups.set(item.family, []);
    groups.get(item.family).push(item);
  }
  const pageGroups = [...groups.entries()];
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
  // 只有余额 / 只有百分比时用最紧窗口比例；两者都没有就不画空条。
  const overallPct = agg.total > 0
    ? Math.max(0, Math.min(100, (agg.remain / agg.total) * 100))
    : agg.minPct !== null
      ? agg.minPct
      : null;
  const pctColor = overallPct === null
    ? "var(--muted)"
    : overallPct <= 10 ? "var(--danger)" : overallPct <= 30 ? "var(--warning)" : "var(--success)";
  const sourceOptions = [
    `<option value="all">全部来源（${s.quotas.length}）</option>`,
    ...families.map((family) => {
      const meta = familyMeta(family);
      const count = s.quotas.filter((item) => item.family === family).length;
      return `<option value="${esc(family)}" ${s.source === family ? "selected" : ""}>${esc(meta.label)}（${count}）</option>`;
    }),
  ].join("");
  return `<div class="stack">
    <div class="strip">
      <div class="strip-cell">
        <div class="strip-label">账号</div>
        <div class="strip-value">${filtered.length}</div>
        <div class="strip-sub">当前来源</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">剩余总额</div>
        ${remainEmpty
          ? `<div class="strip-value is-empty" style="font-size:var(--fs-h2)">不可用</div>`
          : `<div class="strip-value" style="color:${pctColor}">${esc(remainLabel)}</div>`}
        <div class="strip-sub">${remainEmpty
          ? (allFailed ? "全部查询失败" : "无额度数据")
          : `${families.length} 个渠道${overallPct !== null ? ` · ${overallPct.toFixed(0)}%` : ""}`}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">渠道</div>
        <div class="strip-value">${families.length}</div>
        <div class="strip-sub">${agg.percentAccounts ? `${agg.percentAccounts} 个按最紧窗口` : agg.balanceAccounts ? `${agg.balanceAccounts} 个仅余额` : "积分类"}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">查询失败</div>
        <div class="strip-value ${agg.errors ? "is-bad" : ""}">${agg.errors}</div>
        <div class="strip-sub">${agg.errors ? (allFailed ? "请检查上游凭据" : "需重试") : "全部成功"}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">可用账号</div>
        <div class="strip-value">${filtered.length - agg.errors}</div>
        <div class="strip-sub">${agg.errors ? `${agg.errors} 个不可查询` : "全部可查询"}</div>
      </div>
    </div>

    <div class="bar">
      <label class="bar-field">来源
        <select id="quota-source" class="inp bar-select">${sourceOptions}</select>
      </label>
      <span class="bar-spacer"></span>
      <button type="button" class="btn-x is-sm" data-act="refresh-quotas">${icon("refresh", 12)} 刷新全部</button>
    </div>

    ${filtered.length === 0
      ? `<div class="pnl"><div class="pnl-body">${emptyState({ iconName: "database", title: "该来源暂无账号", text: "切换来源或添加账号后，这里会显示积分、套餐与额度窗口。" })}</div></div>`
      : [...groups.entries()].map(([family, items]) => {
          const meta = familyMeta(family);
          // collapsed 为 null = 首屏态：只展开第一个分组。
          // 609 个账号的额度卡全展开实测 #view.scrollHeight = 13866px（15 屏），
          // 与 models 同样的问题；只展开首组保证首屏有内容且不无限长。
          const firstFamily = groups.keys().next().value;
          const isCollapsed = s.collapsed === null || s.collapsed === undefined
            ? family !== firstFamily
            : Boolean(s.collapsed?.[family]);
          return `<section class="pnl quota-group">
            <div class="pnl-head">
              <button type="button" class="mdl-fold" data-quota-collapse="${esc(family)}" aria-expanded="${isCollapsed ? "false" : "true"}">
                <span class="mdl-caret" aria-hidden="true">${isCollapsed ? "▸" : "▾"}</span>
                <span class="pnl-title">${esc(meta.label)}</span>
                <span class="bdg is-plain">${items.length} 个账号</span>
                <span class="mdl-hint">${isCollapsed ? "展开" : "收起"}</span>
              </button>
            </div>
            <div ${isCollapsed ? "hidden" : ""}>
              ${familyCard(family, items, s)}
            </div>
          </section>`;
        }).join("")}
  </div>`;
}

async function refresh() {
  try {
    const data = await apiGet("/api/quotas");
    store.set({ quotas: data.quotas || [], loading: false, error: null });
  } catch (err) {
    store.set({ loading: false, error: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

function bind() {
  on(container, "click", "[data-act='reload']", () => refresh());
  on(container, "click", "[data-act='refresh-quotas']", async (_e, el) => {
    el.disabled = true;
    el.innerHTML = `${icon("refresh", 14)} 刷新中…`;
    await refresh();
    el.disabled = false;
    el.innerHTML = `${icon("refresh", 14)} 刷新全部`;
  });
  on(container, "click", "[data-quota-collapse]", (_e, el) => {
    const family = el.dataset.quotaCollapse;
    const s = store.get();
    // collapsed 为 null 表示「只展开首组」，点任意组头时先物化成显式集合
    // （除首组外全部折叠），再 toggle 目标组，否则点首组会变成全折叠。
    const groups = [...container.querySelectorAll("[data-quota-collapse]")].map((b) => b.dataset.quotaCollapse);
    const first = groups[0];
    const base = s.collapsed && typeof s.collapsed === "object"
      ? { ...s.collapsed }
      : Object.fromEntries(groups.filter((g) => g !== first).map((g) => [g, true]));
    base[family] = !base[family];
    store.set({ collapsed: base });
  });
  on(container, "click", "[data-quota-page]", (_e, el) => {
    const family = el.dataset.quotaPage;
    const dir = el.dataset.quotaPageDir;
    const s = store.get();
    const cur = s.quotaPages?.[family] || 1;
    const next = Math.max(1, cur + (dir === "next" ? 1 : -1));
    store.set({ quotaPages: { ...(s.quotaPages || {}), [family]: next } });
  });
  on(container, "change", "#quota-source", (_e, el) => {
    // 换来源时重置页码，否则会停在上一来源的第 N 页而在新来源里显示空
    store.set({ source: el.value || "all", quotaPages: {} });
  });
}

export async function render(target) {
  container = target;
  unsubscribe = store.subscribe(() => {
    if (container) container.innerHTML = view(store.get());
  });
  bind();
  container.innerHTML = view(store.get());
  // 顶部刷新按钮由视图内的按钮触发
  refreshHandler = () => refresh();
  document.addEventListener("app:refresh", refreshHandler);
  await refresh();
}

export function destroy() {
  if (refreshHandler) document.removeEventListener("app:refresh", refreshHandler);
  refreshHandler = null;
  if (unsubscribe) unsubscribe();
  unsubscribe = null;
  container = null;
}
