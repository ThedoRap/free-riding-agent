/**
 * 模型目录页（pages-v2，C4 批 2）
 *
 * ── 页面类型：**列表型**（列表 + 只读分组摘要）
 *   列表：7 格数据带 + 按渠道折叠分组的模型表格 + 标签筛选 + 排序 + 搜索
 *   分组：**只读**展示当前有哪些手动分组，写操作全部在「分组管理」页
 *         （2026-11-18：本页原有的第二套分组 CRUD 已删除，理由见 groupPanel）
 *
 * ── 纯函数已抽到 web/js/models-utils.js（可用 Node 单测）
 *   isFreeModel / hasRate / TAG_DEFS / modelTagKeys / sortModels /
 *   rateCoverage / matches / ratesSourceText
 *
 * ── 三个已知问题（task-13 / 68cd042 修过，重写会回归 → 本页写成硬约束）
 *   ① 折叠头 **32px**：channelLogo(fam, 20) 返回 34px 盒子会把它撑到 34
 *      → CSS 用 --logo-size:30px !important + padding:4px 把盒压到 30（图标仍 20px）
 *      见 app.css「组件 25/26」注释块
 *   ② 图标 **20×20**：channelLogo(p.id, 20)
 *   ③ 渠道列：**单渠道行** logo(size 14 → 28px 盒) + 名称；**多渠道行**纯文本
 *
 * ── 视觉
 *   .pnl → .card / .strip-cell → .strip__cell / .tbl → .dt / .btn-x → .btn
 *   .bdg → .badge / .mdl-fold → .disclosure（新语言已内置 32px 高度）
 */

import { apiGet, apiPost, apiPut, errorMessage } from "../core/api.js";
import { esc, copyText } from "../dom.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { channelLogo } from "../channel-logos.js";
import { openModal } from "../components/modal.js";
import { familyMeta, providerTag, emptyState, loadingBlock, rateBadge } from "../ui.js";
import {
  isFreeModel, hasRate, TAG_DEFS, modelTagKeys, sortModels, rateCoverage, matches, ratesSourceText,
} from "../models-utils.js";

const state = {
  data: null,
  groups: [],
  loading: true,
  error: null,
  activeProvider: "all",
  activeChannel: "all",
  activeTags: [],
  query: "",
  sortBy: "default",
  /**
   * 折叠的渠道（family id 数组）。
   *   null      = **默认全折叠**（只显示组头 + 计数），首屏必然一屏内
   *   []        = 全展开
   *   ['a','b'] = 只折叠这些
   * 为什么默认全折叠：78 个模型全展开实测 #view.scrollHeight = 4156px（4.6 屏）。
   */
  collapsedProviders: null,
  // ▲ 分组草稿字段（groupDraft/groupProvider/groupModel）已于 2026-11-18 移除：
  //   本页不再有分组写操作，唯一入口是分组管理页。
  /** 上游模型定时刷新（2026-11-18）：服务端 /api/settings 的 modelRefresh* 字段 */
  modelRefreshEnabled: false,
  modelRefreshTime: "03:30",
  modelRefreshLastRun: null,
};

let container = null;
let bindAbort = null;
/** 按 provider 记录在途刷新（防重复点击） */
const inFlightSectionRefresh = new Set();

// ════════════════════════════════════════════════════════════
// 视图
// ════════════════════════════════════════════════════════════

function filters(data) {
  const providers = data?.providers || [];
  // 优先用后端给的 label：自定义渠道的 family.id 是内部 id（ch-…），
  // familyMeta 认不出会显示成一串 hex，而后端 label 就是渠道名。
  return [{ id: "all", label: "全部" }, ...providers.map((p) => ({ id: p.id, label: p.label || familyMeta(p.id).label }))];
}

/**
 * 按渠道的「刷新」按钮：只刷**该渠道**，不做全量。
 * 自定义渠道（ch- 前缀）**不渲染**：没有按 provider 的上游目录可刷 ——
 * 不做「点了没反应」的假按钮。
 *
 * ★★ 2026-11-22 修（用户报「点刷新只有 AC-CN 一个渠道被刷新」+「选国际版也是刷 CN」）：
 *
 *   原实现用 `channels.find(...)` **只取第一个** provider → 一个 family 永远
 *   只有一个刷新按钮、且恒绑第一个渠道。对 autoclaw（cn + global）、codebuddy、
 *   opencode 这些多渠道 family，用户点「刷新」只会刷第一个，另一个**永远刷不到**。
 *   而按钮在 section 头部（tab 之外），所以切到哪个 tab 都刷同一个渠道 ——
 *   这就是「选国际版弹出的也是 CN」。
 *
 *   现在：**每个可刷的 provider 各一个按钮**，按钮文案带上渠道标签
 *   （多渠道 family 才带，单渠道保持简洁），用户能明确知道自己在刷哪个。
 *   单渠道 family 行为与之前完全一致（一个按钮、一个 provider）。
 */
export function sectionRefreshButton(family, inFlight = inFlightSectionRefresh) {
  const channels = family.channels || [];
  // 只保留有真实 provider 的（自定义渠道 ch- 前缀没有上游目录可刷）
  const providers = channels
    .map((c) => c.provider)
    .filter((p) => p && !String(p).startsWith("ch-"));
  if (providers.length === 0) return "";
  const multi = providers.length > 1;
  return providers.map((provider) => {
    // 多渠道时把渠道标签带上，否则用户分不清点的是哪个
    const label = multi
      ? (channels.find((c) => c.provider === provider)?.channel || provider)
      : "";
    return `<button class="btn btn--sm btn--ghost" type="button" data-refresh-channel-provider="${esc(provider)}" ${
      inFlight.has(provider) ? "disabled" : ""
    } title="只刷新该渠道的上游模型目录（按渠道 provider 调用，不做全量）">${icon("refresh", 13)} 刷新${label ? ` ${esc(label)}` : ""}</button>`;
  }).join(" ");
}

/**
 * 手动汇聚分组 — **只读摘要**（2026-11-18）。
 *
 * ── 为什么删掉这里的 CRUD（用户报「模型里的手动汇聚分组 不要跟分组管理冲突」）
 *   这一页和「分组管理」页（pages-v2/groups.js）各有一整套新建 / 编辑 / 删除 /
 *   加成员 / 删成员的实现，写的是同一份 `groups.json`。两处并存的实际代价：
 *     · 两份实现必然漂移：分组管理支持启用开关、到期优先开关、成员上下移、
 *       权重、连通性测试；模型页这一套全都没有（成员连顺序都不能调）。
 *       用户在模型页编辑一次，等于把分组降级成一个功能子集。
 *     · 「编辑」的语义在两个页面不一样：模型页覆盖式保存成员列表，
 *       分组管理页带权重和顺序 —— 后者辛苦配的顺序被前者一保存就抹平。
 *     · 同一件事有两个入口，用户不知道该信哪个（本次反馈的直接原因）。
 *
 *   所以数据层不变（都走 /api/groups，后端 updateHandler 是合并式的，安全），
 *   但**界面只留一个管理入口**：本页只展示「当前有哪些分组、各自几个成员」，
 *   所有写操作跳转到分组管理页。想改分组 → 去那一页。
 */
function groupPanel() {
  const total = state.groups.length;
  const rows = total === 0
    ? `<p class="tiny muted">还没有手动分组。到「分组管理」页把多个渠道的同一个模型汇成一个分组，对外直接用分组名调用。</p>`
    : `<div class="row" style="gap:var(--space-2);flex-wrap:wrap">
        ${state.groups.map((group) => `<span class="tag" title="${esc(group.members.map((m) => `${m.provider}/${m.model}`).join("\n"))}">
          group/${esc(group.name)}
          <span class="muted">${group.members.length} 成员</span>
          ${group.enabled === false ? '<span class="muted">· 已禁用</span>' : ""}
        </span>`).join("")}
      </div>`;

  return `<section class="card">
    <header class="card__head">
      <div class="card__titles">
        <div class="card__title">手动汇聚分组（${total}）</div>
        <div class="card__desc">这里只展示结果。新建 / 编辑 / 删除 / 调整成员顺序都在「分组管理」页，避免两处各改一份。</div>
      </div>
      <div class="card__actions">
        <a class="btn btn--sm btn--ghost" href="#/groups">${icon("layers", 13)} 去分组管理</a>
      </div>
    </header>
    <div class="card__body">
      ${rows}
    </div>
  </section>`;
}

function view() {
  if (state.loading && !state.data) {
    return `<div class="page"><div class="card"><div class="card__body">${[0, 1, 2, 3, 4].map(() => `<div class="sk-row"><div class="sk sk--circle"></div><div class="sk sk--line"></div></div>`).join("")}</div></div></div>`;
  }
  if (state.error && !state.data) {
    return `<div class="page">
      <div class="error">
        <div class="error__title">模型目录加载失败</div>
        <div class="error__text">${esc(state.error)}</div>
        <button class="btn btn--md btn--primary" type="button" data-act="reload">${icon("refresh", 14)} 重试</button>
      </div>
    </div>`;
  }
  const data = state.data;
  if (!data) return "";
  const tabs = filters(data);
  // data.providers 可能缺失（/api/models 只返回 { models: [] } 时后端省略该字段）。
  // 原写法直接 .find 会抛 TypeError，整页渲染中断、只剩空面板。
  const providerList = data.providers || [];
  const activeFamily = providerList.find((p) => p.id === state.activeProvider) || null;
  const activeChannel = activeFamily && state.activeChannel !== "all" ? state.activeChannel : "all";
  const providers = providerList.filter((p) => state.activeProvider === "all" || p.id === state.activeProvider);
  const activeTags = state.activeTags || [];

  const visible = providers.map((p) => {
    const kept = (p.models || []).filter((m) => {
      if (activeChannel !== "all" && !(m.channels || []).some((c) => c.provider === activeChannel)) return false;
      // 多选标签 = AND：命中集合必须包含所有选中标签
      if (activeTags.length) {
        const keys = modelTagKeys(m);
        if (!activeTags.every((t) => keys.includes(t))) return false;
      }
      return matches(m, state.query);
    });
    // 排序在**渠道内部**做：不同渠道的倍率不可比（各自基价不同）
    return { ...p, models: sortModels(kept, state.sortBy) };
  });
  const totalVisible = visible.reduce((sum, p) => sum + p.models.length, 0);
  // 倍率覆盖率按「当前可见」算：切到某个渠道就能看到那个渠道的缺口。
  const coverage = rateCoverage(visible.flatMap((p) => p.models));
  const coverageText = coverage.total > 0 ? `倍率 ${coverage.known}/${coverage.total}` : "";

  // 标签计数的统计范围：当前渠道 + 搜索词，但**不含标签条件本身**，
  // 这样多选时每个标签还能显示「再加它会剩几个」。
  const scopeModels = providers
    .flatMap((p) => p.models || [])
    .filter((m) => activeChannel === "all" || (m.channels || []).some((c) => c.provider === activeChannel))
    .filter((m) => matches(m, state.query));

  const tagChips = TAG_DEFS.map((def) => {
    const count = scopeModels.filter((m) => def.match(m)).length;
    if (count === 0 && !activeTags.includes(def.key)) return "";
    const on = activeTags.includes(def.key);
    return `<button class="chip${on ? " is-on" : ""}" type="button" data-model-tag="${esc(def.key)}" aria-pressed="${on ? "true" : "false"}" title="${on ? "取消「" : "按「"}${esc(def.label)}${on ? "」筛选" : "」筛选"}">${esc(def.label)}<span class="tiny muted">${count}</span></button>`;
  }).join("");
  const activeTagLabels = activeTags.map((key) => {
    const def = TAG_DEFS.find((d) => d.key === key);
    return def ? def.label : key;
  });
  const tagBarHtml = `<div class="row" style="gap:var(--space-2);flex-wrap:wrap;align-items:center;padding:var(--space-2) 0">
      <span class="tiny muted" style="display:inline-flex;align-items:center;gap:var(--space-1)">${icon("filter", 13)} 标签筛选</span>
      ${tagChips}
      ${activeTags.length
        ? `<span class="tiny" role="status">
             <span class="muted">已筛</span>
             ${activeTagLabels.map((label) => `<span class="tag tag-active-filter">${esc(label)}</span>`).join("")}
             <button class="btn btn--sm btn--ghost" type="button" data-model-tag-clear>${icon("x", 12)} 清除（${activeTags.length}）</button>
           </span>`
        : `<span class="tiny muted">未筛选 · 点上方标签可多选（同时满足）</span>`}
    </div>`;

  const sortOptions = [
    ["default", "默认顺序"],
    ["rate-asc", "倍率：低 → 高"],
    ["rate-desc", "倍率：高 → 低"],
    ["name", "名称 A→Z"],
  ];
  const sortHtml = `<label class="row" style="gap:var(--space-1)">${icon("sort", 13)}<select class="select" id="model-sort" title="每个渠道内部各自排序">${sortOptions
    .map(([value, label]) => `<option value="${value}" ${state.sortBy === value ? "selected" : ""}>${esc(label)}</option>`)
    .join("")}</select></label>`;

  const tabHtml = tabs.map((t) => {
    // data.total / data.byProvider 可能缺失（后端在空结果时省略字段），
    // 原写法会让 tab 计数渲染成字符串 "undefined"（实测「全部undefined」）。
    const count = t.id === "all" ? (data.total ?? 0) : (data.byProvider?.[t.id] ?? 0);
    return `<button class="chip${state.activeProvider === t.id ? " is-on" : ""}" type="button" data-model-tab="${esc(t.id)}">${esc(t.label)}<span class="tiny muted">${count}</span></button>`;
  }).join("");

  const channelTabHtml = activeFamily && (activeFamily.channels || []).length > 1
    ? [
        `<button class="chip${activeChannel === "all" ? " is-on" : ""}" type="button" data-model-channel="all">全部<span class="tiny muted">${activeFamily.models.length}</span></button>`,
        ...activeFamily.channels.map((channel) => {
          const count = activeFamily.models.filter((m) => (m.channels || []).some((c) => c.provider === channel.provider)).length;
          return `<button class="chip${activeChannel === channel.provider ? " is-on" : ""}" type="button" data-model-channel="${esc(channel.provider)}">${esc(channel.label)}<span class="tiny muted">${count}</span></button>`;
        }),
      ].join("")
    : "";

  const collapsedRaw = state.collapsedProviders;
  const toggleableIds = visible.filter((p) => p.models.length > 0).map((p) => p.id);
  const isCollapsed = (pid) => {
    if (Array.isArray(collapsedRaw)) return collapsedRaw.includes(pid);
    return true;   // null = 全部折叠
  };

  const sections = visible
    .filter((p) => p.models.length > 0)
    .map((p) => {
      const base = familyMeta(p.id);
      const meta = p.label ? { ...base, label: p.label } : base;
      const collapsedNow = isCollapsed(p.id);
      const rows = p.models.map((m) => {
        const rate = hasRate(m) ? `${Number(m.rateMultiplier)}x` : "—";
        const tags = modelTagKeys(m)
          .map((k) => TAG_DEFS.find((d) => d.key === k))
          .filter(Boolean)
          .slice(0, 3)
          .map((d) => `<span class="tag">${esc(d.label)}</span>`)
          .join("");
        const channels = (m.channels || []).map((c) => esc(c.label || c.provider)).join(" / ");
        return `<tr>
          <td>
            <div class="field-row__text" title="${esc(m.name || m.id)}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(m.name || m.id)}</div>
            <div class="tiny muted mono" title="${esc(m.fullId)}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(m.fullId)}</div>
          </td>
          <td class="col-num"><span class="num mono">${esc(rate)}</span></td>
          <td style="white-space:nowrap">${tags || `<span class="tiny muted">—</span>`}</td>
          <td class="mdl-ch">${(() => {
            // ★ 已知问题 ③：单渠道行 logo + 名称；多渠道行保持纯文本
            //   （一行塞两个 logo 会把 266px 的列挤爆，且那时渠道是并列关系，
            //    用「A / B」文本比两个图标更清楚）
            // ★ 已知问题 ②：logo size 14 → 28px 盒，行高 44 不撑高
            const list = m.channels || [];
            if (list.length === 1) {
              const c = list[0];
              const fam = c.family || String(c.provider || "").replace(/-(cn|intl|global|plan|offpeak|start|idle)$/, "");
              // p.icon：自定义渠道的用户图标（该 section 的所有模型都属于这条渠道，
              // 单渠道行直接沿用），内置渠道恒 null → 走原内置路径。
              return `${channelLogo(c.family || fam, 14, p.icon || null)}<span class="mdl-ch-name">${esc(c.label || c.provider)}</span>`;
            }
            return channels || "—";
          })()}</td>
          <td class="col-num">
            <button class="btn btn--sm btn--ghost" type="button" data-copy-model="${esc(m.fullId)}" title="复制模型 id" aria-label="复制模型 id：${esc(m.fullId)}">${icon("copy", 13)}</button>
          </td>
        </tr>`;
      }).join("");

      return `<section class="card" data-model-section="${esc(p.id)}">
        <header class="card__head">
          <button class="disclosure" type="button" data-fold-provider="${esc(p.id)}" aria-expanded="${collapsedNow ? "false" : "true"}">
            <span class="disclosure__caret" aria-hidden="true">${collapsedNow ? "▸" : "▾"}</span>
            ${/* ★ 已知问题 ②：图标 20×20（channelLogo 的 size 参数传 20）。
                   盒 = size+14 = 34px，会撑高折叠头 → CSS 用 --logo-size:30px 压回 30px。
                   详见 app.css「组件 25/26」注释块。
                   ★ 2026-11-20：第三参数传 p.icon —— 自定义渠道的用户上传图标
                   （后端 models-service 的 modelsPayloadWithCustom 传下来，
                   内置渠道恒为 undefined → 走原有内置图片/几何图形路径）。 */ ""}
            ${channelLogo(p.id, 20, p.icon || null)}
            <span class="disclosure__title">${esc(meta.label)}</span>
            <span class="badge">${p.models.length} 个模型</span>
            <span class="tiny muted">${collapsedNow ? "展开" : "收起"}</span>
          </button>
          <div class="card__actions">${sectionRefreshButton(p)}</div>
        </header>
        ${collapsedNow ? "" : `<div class="card__body--table"><div class="dt-wrap" style="border:0;border-radius:0">
          <table class="dt">
            <thead><tr><th>模型</th><th class="col-num">倍率</th><th>标签</th><th>渠道</th><th class="col-num"></th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div></div>`}
      </section>`;
    }).join("");

  // 数据带的 7 个指标
  const allVisibleModels = visible.flatMap((p) => p.models);
  const freeN = allVisibleModels.filter((m) => {
    const r = Number(m.rateMultiplier);
    return Number.isFinite(r) && r === 0;
  }).length;
  const priceyN = allVisibleModels.filter((m) => Number(m.rateMultiplier) >= 10).length;
  const anthropicN = allVisibleModels.filter((m) => m.format === "anthropic").length;

  const cell = (label, value, sub, tone = "") => `<div class="strip__cell">
    <div class="strip__label">${esc(label)}</div>
    <div class="strip__value ${tone}">${value}</div>
    <div class="strip__sub">${esc(sub)}</div>
  </div>`;

  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">模型</h1>
      <p class="page-head__desc">渠道独立模型目录；跨渠道请用分组管理</p>
    </div>
    <div class="page-head__actions">
      <button class="btn btn--md btn--ghost" type="button" data-fold-all="expand">全部展开</button>
      <button class="btn btn--md btn--ghost" type="button" data-fold-all="collapse">全部折叠</button>
      ${/* ★ 2026-11-18：上游模型定时刷新（用户需求「能不能设置个时间每天定时刷新上游模型」）。
             放在「刷新上游」左边：两者是同一件事的手动/自动两种触发方式，
             放一起用户才知道「不点按钮也能每天自动刷」。
             开关 + 时间由服务端 /api/settings 的 modelRefresh* 字段驱动。 */ ""}
      <label class="auto-refresh" title="${state.modelRefreshEnabled
        ? `每天 ${esc(state.modelRefreshTime)} 自动刷新全部渠道的上游模型${state.modelRefreshLastRun ? `（上次自动刷新：${esc(state.modelRefreshLastRun)}）` : ""}`
        : "开启后每天在指定时间自动刷新上游模型"}">
        <input type="checkbox" data-model-refresh-enabled ${state.modelRefreshEnabled ? "checked" : ""}>
        <span>定时刷新</span>
        <input class="input auto-refresh__time" type="time" data-model-refresh-time value="${esc(state.modelRefreshTime)}"
          ${state.modelRefreshEnabled ? "" : "disabled"} aria-label="定时刷新时刻">
        ${/* 「上次自动刷新」放在胶囊里而不是另起一行：它只在开启后才有意义，
               塞进 title 又看不见。有值时显示日期，让用户能确认定时真的在跑。 */ ""}
        ${state.modelRefreshEnabled && state.modelRefreshLastRun
          ? `<span class="auto-refresh__hint" title="最近一次自动刷新上游模型的日期">上次 ${esc(state.modelRefreshLastRun.slice(5))}</span>`
          : ""}
      </label>
      <button class="btn btn--md btn--primary" type="button" data-refresh-models>${icon("refresh", 12)} 刷新上游</button>
    </div>
  </header>

  <div class="strip">
    ${cell("模型", String(totalVisible), coverageText || "—", "is-primary")}
    ${cell("渠道", String(visible.filter((p) => p.models.length > 0).length), "按 provider 分组", "strip__value--secondary")}
    ${cell("免费", String(freeN), "倍率 0", "strip__value--secondary")}
    ${cell("高价", String(priceyN), "倍率 ≥10", priceyN ? "strip__value--secondary is-warn" : "strip__value--secondary")}
    ${cell("Anthropic", String(anthropicN), "可用 /v1/messages", "strip__value--secondary")}
    ${cell("已筛选", String(activeTags.length || 0), activeTags.length ? activeTags.map((k) => TAG_DEFS.find((d) => d.key === k)?.label || k).join(" + ") : "无标签条件", "strip__value--secondary")}
    ${cell("倍率覆盖", `${coverage.total ? Math.round((coverage.known / coverage.total) * 100) : 0}%`, `${coverage.known}/${coverage.total}`, "strip__value--secondary")}
  </div>

  <div class="row" style="gap:var(--space-2);flex-wrap:wrap;align-items:center">
    <div class="row" role="tablist" style="gap:var(--space-1);flex-wrap:wrap">${tabHtml}</div>
    <span class="bar-spacer"></span>
  </div>

  <div class="row" style="gap:var(--space-2);flex-wrap:wrap;align-items:center">
    <div class="search-box">${icon("search", 14)}<input class="input" type="search" id="model-search" placeholder="搜索模型 id 或名称…" value="${esc(state.query)}" autocomplete="off" aria-label="搜索模型 id 或名称"></div>
    ${sortHtml}
  </div>

  ${tagBarHtml}
  ${channelTabHtml ? `<div class="row" role="tablist" style="gap:var(--space-1);flex-wrap:wrap">${channelTabHtml}</div>` : ""}

  ${groupPanel()}

  ${sections || `<section class="card"><div class="card__body">
    <div class="empty">
      <div class="empty__icon" aria-hidden="true">${icon("search", 22)}</div>
      <div class="empty__title">没有匹配的模型</div>
      <div class="empty__text">${state.query ? `没有找到包含「${esc(state.query)}」的模型，换个关键词试试。` : "当前分区暂无模型。"}</div>
    </div>
  </div></section>`}
</div>`;
}

function paint() {
  if (!container) return;
  // ★ 搜索框焦点保持（旧实现 renderView 的核心逻辑）：
  //   innerHTML 重建会让输入框失焦，用户打一个字就断。
  const active = document.activeElement;
  const searchWasFocused = active && active.id === "model-search";
  const caret = searchWasFocused ? active.selectionStart : 0;
  container.innerHTML = view();
  if (searchWasFocused) {
    const next = container.querySelector("#model-search");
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

async function load() {
  try {
    const [data, groupsData, settings] = await Promise.all([
      apiGet("/api/models"),
      apiGet("/api/groups").catch(() => ({ groups: [] })),
      // 定时刷新的开关/时间存在 settings 里；取不到就保持默认（关、03:30）
      apiGet("/api/settings").catch(() => null),
    ]);
    state.data = data;
    state.groups = groupsData?.groups || [];
    if (settings) {
      state.modelRefreshEnabled = settings.modelRefreshEnabled === true;
      state.modelRefreshTime = settings.modelRefreshTime || "03:30";
      state.modelRefreshLastRun = settings.modelRefreshLastRun || null;
    }
    state.loading = false;
    state.error = null;
  } catch (err) {
    state.loading = false;
    state.error = errorMessage(err);
  }
}

/*
 * 分组写操作已于 2026-11-18 从这里移除 —— 唯一入口是「分组管理」页。
 * 保留这段说明是为了让后来者看到「这里曾有第二套 CRUD」以及为什么删掉
 * （见 groupPanel 上方的注释）。数据仍读 /api/groups，只是只读展示。
 */

/**
 * 保存「上游模型定时刷新」的两个字段（2026-11-18）。
 *
 * 只 PUT 变化的那个字段，避免把另一项覆盖成旧值（两个控件可能先后触发）。
 * 成功后同步 state 并重绘，让「定时刷新」胶囊的提示文案立刻更新。
 */
async function saveModelRefresh(patch) {
  try {
    await apiPut("/api/settings", patch);
    if (patch.modelRefreshEnabled !== undefined) state.modelRefreshEnabled = patch.modelRefreshEnabled;
    if (patch.modelRefreshTime !== undefined) state.modelRefreshTime = patch.modelRefreshTime;
    paint();
    if (patch.modelRefreshEnabled !== undefined) {
      toast.success(patch.modelRefreshEnabled
        ? `已开启：每天 ${state.modelRefreshTime} 自动刷新上游模型`
        : "已关闭定时刷新");
    } else {
      toast.success(`定时刷新时间已改为每天 ${state.modelRefreshTime}`);
    }
  } catch (err) {
    toast.error(errorMessage(err));
    // 失败要把控件拨回真实状态
    paint();
  }
}

function showRefreshResults(results) {
  if (!results.length) {
    toast.error("没有可刷新的渠道（需要已添加账号）");
    return;
  }
  const rows = results.map((item) => {
    const skipped = item.skipped === true;
    const tone = skipped ? "pill-unknown" : item.ok ? "pill-healthy" : "pill-unreachable";
    const status = skipped ? "无刷新接口" : item.ok ? "已刷新" : "失败";
    const label = item.name
      ? `<span class="tag tag-cu">自定义 · ${esc(item.name)}</span>`
      : providerTag(item.provider);
    const detail = skipped
      ? item.reason || "继续使用内置目录"
      : item.ok
        ? `已替换目录：${item.count ?? "—"} 个模型${item.removed > 0 ? `，移除 ${item.removed} 个` : ""}${
            item.kept > 0 ? `，保留手工 ${item.kept} 个` : ""
          }${ratesSourceText(item)}`
        : item.error || "刷新失败";
    return `<tr>
      <td>${label}</td>
      <td><span class="pill ${tone}">${status}</span></td>
      <td class="mono">${item.ok ? esc(item.count ?? "—") : "—"}</td>
      <td class="tiny" style="max-width:340px;word-break:break-word">${esc(detail)}</td>
    </tr>`;
  }).join("");
  openModal(
    `<p class="tiny">成功刷新的渠道会用上游最新目录整体替换，已下架的模型会被移除；自定义渠道会保留你手工填过的模型；没有公开模型列表接口的渠道会跳过并保留内置目录。</p>
     <div class="dt-wrap"><table class="dt">
       <thead><tr><th>渠道</th><th>结果</th><th>模型数</th><th>说明</th></tr></thead>
       <tbody>${rows}</tbody>
     </table></div>`,
    { title: "上游模型刷新结果", subtitle: "逐渠道显示刷新、失败与跳过原因；含自定义渠道" }
  );
}

// ════════════════════════════════════════════════════════════
// 生命周期
// ════════════════════════════════════════════════════════════

export const meta = {
  title: "模型",
  subtitle: "渠道独立模型目录；跨渠道请用分组管理",
  eyebrow: "CATALOG",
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
    // ★ 2026-11-18：分组写操作的选择器已移除（唯一入口在分组管理页）。
    const el = e.target.closest(
      "[data-act], [data-model-tag], [data-model-tag-clear], [data-fold-provider], [data-fold-all], " +
      "[data-model-tab], [data-model-channel], [data-refresh-models], [data-refresh-channel-provider], " +
      "[data-copy-model]"
    );
    if (!el) return;

    if (el.dataset.act === "reload") { await load(); paint(); return; }

    // 标签即筛选（多选 = AND）
    if (el.dataset.modelTag) {
      const key = el.dataset.modelTag;
      const current = state.activeTags || [];
      state.activeTags = current.includes(key) ? current.filter((k) => k !== key) : [...current, key];
      paint();
      return;
    }
    if (el.dataset.modelTagClear !== undefined) { state.activeTags = []; paint(); return; }

    // 渠道分组折叠：null = 全部折叠 → 先物化成全部 id 的集合，再 toggle 目标组
    if (el.dataset.foldProvider) {
      const id = el.dataset.foldProvider;
      const raw = state.collapsedProviders;
      const allIds = [...container.querySelectorAll("[data-fold-provider]")].map((b) => b.dataset.foldProvider);
      const cur = new Set(Array.isArray(raw) ? raw : allIds);
      if (cur.has(id)) cur.delete(id);
      else cur.add(id);
      state.collapsedProviders = [...cur];
      paint();
      return;
    }
    if (el.dataset.foldAll) {
      const expand = el.dataset.foldAll === "expand";
      const allIds = [...container.querySelectorAll("[data-fold-provider]")].map((b) => b.dataset.foldProvider);
      state.collapsedProviders = expand ? [] : allIds;
      paint();
      return;
    }

    if (el.dataset.modelTab) {
      state.activeProvider = el.dataset.modelTab;
      state.activeChannel = "all";
      paint();
      return;
    }
    if (el.dataset.modelChannel) { state.activeChannel = el.dataset.modelChannel; paint(); return; }

    // 全量刷新（force=true：OpenCode 定价倍率实时抓取定价页重算）
    if (el.dataset.refreshModels !== undefined) {
      el.disabled = true;
      const original = el.innerHTML;
      el.innerHTML = `${icon("refresh", 14)} 刷新中…`;
      try {
        const data = await apiPost("/api/models/refresh", { force: true });
        showRefreshResults(data?.results || []);
        await load();
        paint();
      } catch (err) {
        toast.error(errorMessage(err));
      } finally {
        el.disabled = false;
        el.innerHTML = original;
      }
      return;
    }

    // 按渠道刷新：按 channel.provider 只刷该渠道（不做全量）
    // 关键是按 provider 而不是 family id 调用 —— 多渠道 family
    // （codebuddy-cn/intl、opencode-zen/go）共用一个 section 标题。
    if (el.dataset.refreshChannelProvider) {
      const provider = el.dataset.refreshChannelProvider;
      if (inFlightSectionRefresh.has(provider)) return;
      inFlightSectionRefresh.add(provider);
      paint();   // 让按钮变 disabled（新 DOM）
      try {
        const data = await apiPost("/api/models/refresh", { provider, force: true });
        showRefreshResults(data?.results || []);
        await load();
        paint();
      } catch (err) {
        toast.error(errorMessage(err));
      } finally {
        inFlightSectionRefresh.delete(provider);
        paint();
      }
      return;
    }

    if (el.dataset.copyModel) {
      if (await copyText(el.dataset.copyModel)) toast.success("已复制模型 id");
      return;
    }

    // ▲ 分组写操作（新建/编辑/删除/加成员/删成员/保存）已于 2026-11-18 移除：
    //   唯一入口是「分组管理」页（pages-v2/groups.js）。本页只读展示分组结果，
    //   页头有「去分组管理」链接。原因见 groupPanel 上方注释。
  }, sig);

  target.addEventListener("change", async (e) => {
    if (e.target.id === "model-sort") {
      state.sortBy = e.target.value || "default";
      paint();
      return;
    }
    // ★ 2026-11-18：定时刷新开关 / 时间
    if (e.target.dataset.modelRefreshEnabled !== undefined) {
      await saveModelRefresh({ modelRefreshEnabled: e.target.checked });
      return;
    }
    if (e.target.dataset.modelRefreshTime !== undefined) {
      await saveModelRefresh({ modelRefreshTime: e.target.value });
      return;
    }
  }, sig);

  target.addEventListener("input", (e) => {
    if (e.target.id !== "model-search") return;
    state.query = e.target.value;
    paint();
  }, sig);

  await load();
  paint();
}

export function destroy() {
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  container = null;
}
