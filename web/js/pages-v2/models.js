/**
 * 模型目录页（pages-v2，C4 批 2）
 *
 * ── 页面类型：**混合型**（列表 + 分组 CRUD）
 *   列表：7 格数据带 + 按渠道折叠分组的模型表格 + 标签筛选 + 排序 + 搜索
 *   表单：手动汇聚分组（建成员 → 保存 → PUT/POST /api/groups）
 *
 * ── 纯函数已抽到 web/js/models-utils.js（可用 Node 单测）
 *   isFreeModel / hasRate / TAG_DEFS / modelTagKeys / sortModels /
 *   rateCoverage / matches / providerOptions / ratesSourceText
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

import { apiGet, apiPost, apiPut, apiDelete, errorMessage } from "../core/api.js";
import { esc, copyText } from "../dom.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { channelLogo } from "../channel-logos.js";
import { confirmModal, openModal } from "../components/modal.js";
import { familyMeta, providerTag, emptyState, loadingBlock, rateBadge } from "../ui.js";
import {
  isFreeModel, hasRate, TAG_DEFS, modelTagKeys, sortModels, rateCoverage, matches, providerOptions, ratesSourceText,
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
  groupDraft: { id: null, name: "", strategy: "sticky", members: [] },
  groupProvider: "",
  groupModel: "",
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
 */
export function sectionRefreshButton(family, inFlight = inFlightSectionRefresh) {
  const channels = family.channels || [];
  const provider = channels.find((c) => c.provider && !String(c.provider).startsWith("ch-"))?.provider || null;
  if (!provider) return "";
  return `<button class="btn btn--sm btn--ghost" type="button" data-refresh-channel-provider="${esc(provider)}" ${
    inFlight.has(provider) ? "disabled" : ""
  } title="只刷新该渠道的上游模型目录（按渠道 provider 调用，不做全量）">${icon("refresh", 13)} 刷新</button>`;
}

function groupPanel() {
  const options = providerOptions(state.data);
  const providerId = state.groupProvider || options[0]?.provider || "";
  const current = options.find((o) => o.provider === providerId);
  const modelId = state.groupModel || current?.models?.[0]?.id || "";
  const memberChips = state.groupDraft.members
    .map((member, index) => `<span class="tag">${esc(member.provider)}/${esc(member.model)}<button type="button" data-group-remove-member="${index}" style="border:0;background:transparent;color:inherit;padding:0 0 0 5px;cursor:pointer">×</button></span>`)
    .join("");
  const groups = state.groups.length === 0
    ? `<p class="tiny muted">还没有手动分组。示例：把 CodeBuddy CN 的 glm-5.3 和 ZCode Z.AI 的 GLM-5.3 放进同一个分组，对外直接用 glm-5.3 这个模型名调用。</p>`
    : `<div class="credit-block" style="gap:var(--space-2)">${state.groups.map((group) => `<div class="card" style="padding:var(--space-3)">
        <div class="row" style="justify-content:space-between;align-items:flex-start;gap:var(--space-3)">
          <div style="min-width:0">
            <div class="row" style="gap:var(--space-2);flex-wrap:wrap">
              <span class="field-row__text mono">group/${esc(group.name)}</span>
              <span class="tag">${esc(group.strategy === "round_robin" ? "轮询" : "粘性")}</span>
              <span class="tag">${group.members.length} 个成员</span>
            </div>
            <div class="row" style="gap:var(--space-1);flex-wrap:wrap;margin-top:var(--space-1)">
              ${group.members.map((m) => `<span class="tag">${esc(m.provider)}/${esc(m.model)}</span>`).join("")}
            </div>
          </div>
          <div class="row" style="gap:var(--space-2);flex:0 0 auto">
            <button class="btn btn--sm btn--ghost" type="button" data-group-edit="${esc(group.id)}">编辑</button>
            <button class="btn btn--sm btn--danger" type="button" data-group-delete="${esc(group.id)}">删除</button>
          </div>
        </div>
      </div>`).join("")}</div>`;

  return `<section class="card">
    <header class="card__head">
      <div class="card__titles">
        <div class="card__title">手动汇聚分组（${state.groups.length}）</div>
        <div class="card__desc">不会自动合并渠道。必须在这里手动添加成员；保存后在下方「已创建的分组」里编辑或删除。</div>
      </div>
      <div class="card__actions">
        <button class="btn btn--sm btn--ghost" type="button" data-group-new>${icon("plus", 13)} 新建分组</button>
      </div>
    </header>
    <div class="card__body">
      <p class="tiny muted" style="margin-bottom:var(--space-3)">步骤：填分组名 → 选择渠道和模型 → 点「添加成员」（可重复添加不同渠道）→ 保存分组。</p>
      <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(200px,1fr))">
        ${fieldRow({ label: "分组名", id: "group-name", control: `<input class="input" id="group-name" type="text" value="${esc(state.groupDraft.name)}" placeholder="glm-5.3" autocomplete="off">` })}
        ${fieldRow({ label: "策略", id: "group-strategy", control: `<select class="select" id="group-strategy">
          <option value="sticky" ${state.groupDraft.strategy === "sticky" ? "selected" : ""}>sticky · 会话跟随，失败才切</option>
          <option value="round_robin" ${state.groupDraft.strategy === "round_robin" ? "selected" : ""}>round_robin · 每次轮换成员</option>
        </select>` })}
        <div class="field-row">
          <div class="field-row__label"><span class="field-row__text">成员</span></div>
          <div class="field-row__control"><div class="row" style="gap:var(--space-1);flex-wrap:wrap;min-height:38px;align-items:center">${memberChips || '<span class="tiny muted">尚未添加</span>'}</div></div>
        </div>
      </div>
      <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(200px,1fr));margin-top:var(--space-3)">
        ${fieldRow({ label: "渠道", id: "group-provider", control: `<select class="select" id="group-provider">${options.map((o) => `<option value="${esc(o.provider)}" ${o.provider === providerId ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select>` })}
        ${fieldRow({ label: "模型", id: "group-model", control: `<select class="select" id="group-model">${(current?.models || []).map((m) => `<option value="${esc(m.id)}" ${m.id === modelId ? "selected" : ""}>${esc(m.name)}（${esc(m.id)}）</option>`).join("")}</select>` })}
        <div class="field-row">
          <div class="field-row__label"><span class="field-row__text">&nbsp;</span></div>
          <div class="field-row__control"><button class="btn btn--sm btn--ghost" type="button" data-group-add-member>${icon("plus", 13)} 添加成员</button></div>
        </div>
      </div>
      <div class="form-actions">
        <button class="btn btn--md btn--primary" type="button" data-group-save>${icon("check", 14)} 保存分组</button>
        ${state.groupDraft.id ? `<button class="btn btn--md btn--ghost" type="button" data-group-new>取消编辑</button>` : ""}
      </div>
      <div class="card__title" style="margin-top:var(--space-4);font-size:var(--font-md)">已创建的分组</div>
      ${groups}
    </div>
  </section>`;
}

function fieldRow({ label, hint, id, control }) {
  return `<div class="field-row" data-field="${esc(id || "")}">
    <div class="field-row__label">
      <label class="field-row__text" for="${esc(id || "")}">${esc(label)}</label>
      ${hint ? `<span class="field-row__hint">${esc(hint)}</span>` : ""}
    </div>
    <div class="field-row__control">${control}</div>
  </div>`;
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
              return `${channelLogo(c.family || fam, 14)}<span class="mdl-ch-name">${esc(c.label || c.provider)}</span>`;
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
                   详见 app.css「组件 25/26」注释块。 */ ""}
            ${channelLogo(p.id, 20)}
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
    const [data, groupsData] = await Promise.all([
      apiGet("/api/models"),
      apiGet("/api/groups").catch(() => ({ groups: [] })),
    ]);
    state.data = data;
    state.groups = groupsData?.groups || [];
    state.loading = false;
    state.error = null;
  } catch (err) {
    state.loading = false;
    state.error = errorMessage(err);
  }
}

async function saveGroup() {
  const name = container?.querySelector("#group-name")?.value.trim() || state.groupDraft.name;
  const strategy = container?.querySelector("#group-strategy")?.value || "sticky";
  const members = state.groupDraft.members;
  if (!name || members.length === 0) {
    toast.error("请填写分组名并至少添加一个成员");
    return;
  }
  try {
    if (state.groupDraft.id) {
      await apiPut(`/api/groups/${state.groupDraft.id}`, { name, strategy, members });
    } else {
      await apiPost("/api/groups", { name, strategy, members });
    }
    toast.success("分组已保存");
    state.groupDraft = { id: null, name: "", strategy: "sticky", members: [] };
    state.groupProvider = "";
    state.groupModel = "";
    await load();
    paint();
  } catch (err) {
    toast.error(errorMessage(err));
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
    const el = e.target.closest(
      "[data-act], [data-model-tag], [data-model-tag-clear], [data-fold-provider], [data-fold-all], " +
      "[data-model-tab], [data-model-channel], [data-refresh-models], [data-refresh-channel-provider], " +
      "[data-copy-model], [data-group-new], [data-group-edit], [data-group-delete], [data-group-add-member], " +
      "[data-group-remove-member], [data-group-save]"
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

    // ── 分组 CRUD
    if (el.dataset.groupNew !== undefined) {
      state.groupDraft = { id: null, name: "", strategy: "sticky", members: [] };
      state.groupProvider = "";
      state.groupModel = "";
      paint();
      return;
    }
    if (el.dataset.groupEdit) {
      const group = state.groups.find((g) => g.id === el.dataset.groupEdit);
      if (!group) return;
      state.groupDraft = { id: group.id, name: group.name, strategy: group.strategy, members: [...group.members] };
      state.groupProvider = group.members[0]?.provider || "";
      state.groupModel = group.members[0]?.model || "";
      paint();
      return;
    }
    if (el.dataset.groupDelete) {
      const ok = await confirmModal({ title: "删除分组", message: "删除后 group/名称 将不可用。", confirmText: "删除", danger: true });
      if (!ok) return;
      try {
        await apiDelete(`/api/groups/${el.dataset.groupDelete}`);
        toast.success("分组已删除");
        await load();
        paint();
      } catch (err) {
        toast.error(errorMessage(err));
      }
      return;
    }
    if (el.dataset.groupAddMember !== undefined) {
      const provider = container.querySelector("#group-provider")?.value;
      const model = container.querySelector("#group-model")?.value;
      if (!provider || !model) { toast.error("请选择渠道和模型"); return; }
      const draft = state.groupDraft;
      if (draft.members.some((m) => m.provider === provider && m.model === model)) {
        toast.error("该成员已在分组中");
        return;
      }
      const name = container.querySelector("#group-name")?.value || draft.name;
      const strategy = container.querySelector("#group-strategy")?.value || draft.strategy;
      state.groupDraft = { ...draft, name, strategy, members: [...draft.members, { provider, model }] };
      paint();
      return;
    }
    if (el.dataset.groupRemoveMember) {
      const draft = state.groupDraft;
      const name = container.querySelector("#group-name")?.value || draft.name;
      const strategy = container.querySelector("#group-strategy")?.value || draft.strategy;
      const index = Number(el.dataset.groupRemoveMember);
      state.groupDraft = { ...draft, name, strategy, members: draft.members.filter((_m, i) => i !== index) };
      paint();
      return;
    }
    if (el.dataset.groupSave !== undefined) { await saveGroup(); return; }
  }, sig);

  target.addEventListener("change", (e) => {
    if (e.target.id === "model-sort") {
      state.sortBy = e.target.value || "default";
      paint();
      return;
    }
    if (e.target.id === "group-provider") {
      const draft = state.groupDraft;
      const name = container.querySelector("#group-name")?.value || draft.name;
      const strategy = container.querySelector("#group-strategy")?.value || draft.strategy;
      const option = providerOptions(state.data).find((o) => o.provider === e.target.value);
      state.groupDraft = { ...draft, name, strategy };
      state.groupProvider = e.target.value;
      state.groupModel = option?.models?.[0]?.id || "";
      paint();
      return;
    }
    if (e.target.id === "group-model") {
      const draft = state.groupDraft;
      const name = container.querySelector("#group-name")?.value || draft.name;
      const strategy = container.querySelector("#group-strategy")?.value || draft.strategy;
      state.groupDraft = { ...draft, name, strategy };
      state.groupModel = e.target.value;
      paint();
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
