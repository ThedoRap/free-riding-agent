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
 *
 * ── UI-2 B6：摘要的排版
 *   旧版是一整段等宽字体胶囊 `group/xxx 20 成员`，20 个分组挤成四行，
 *   每个胶囊里「group/」前缀 + 「成员」二字占了一半宽度，看不出重点。
 *   现在：正文字体、`分组名 ×N`、最多两行（超出折叠成「展开全部（N）」）。
 *   仍是只读 —— 折叠只是 CSS/HTML 的 <details>，不新增任何写操作。
 */
const GROUP_PREVIEW_LIMIT = 12;

function groupPanel() {
  const total = state.groups.length;
  const chip = (group) => `<span class="gpsum__chip" title="${esc(group.members.map((m) => `${m.provider}/${m.model}`).join("\n"))}">
      <span class="gpsum__name">${esc(group.name)}</span>
      <span class="gpsum__count">×${group.members.length}</span>
      ${group.enabled === false ? `<span class="gpsum__off">已禁用</span>` : ""}
    </span>`;
  const head = state.groups.slice(0, GROUP_PREVIEW_LIMIT);
  const tail = state.groups.slice(GROUP_PREVIEW_LIMIT);
  const rows = total === 0
    ? `<p class="gpsum__empty">还没有手动分组。到「分组管理」页把多个渠道的同一个模型汇成一个分组，对外直接用分组名调用。</p>`
    : `<div class="gpsum">${head.map(chip).join("")}</div>
       ${tail.length ? `<details class="gpsum-more">
         <summary>展开全部（<span class="num">${total}</span>）</summary>
         <div class="gpsum">${tail.map(chip).join("")}</div>
       </details>` : ""}`;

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

/**
 * 折叠行里的模型预览（UI-2 B1）。
 *
 * ── 为什么要有
 *   19 个渠道全部折叠时，首屏一个模型名都看不见 —— 用户没法从「CodeBuddy 32 个模型」
 *   判断这一组里有没有自己要找的那个，只能逐个点开再收起。
 *   现在折叠头后面跟最多 8 个模型名胶囊 + `+N`：一行看完每个渠道都提供什么。
 *
 * 取的是**当前排序下的前 8 个**（与展开后表格第一屏一致，不另排一套顺序）。
 *
 * ★ 宽度不够时由 `trimPreviews` 从尾部**隐藏**胶囊（并把数补进 +N），
 *   而不是把胶囊里的文字截成省略号 —— 「文字截断 0」是布局体检的硬指标，
 *   而按字符估算宽度会在不同字体/缩放下失准。
 *
 * @param {object[]} models 已排序的模型数组
 * @param {number} [limit=8]
 * @returns {{shown: string[], more: number}} shown 为模型显示名
 */
export function modelPreview(models, limit = 8) {
  const list = Array.isArray(models) ? models : [];
  const shown = list.slice(0, Math.max(0, limit)).map((m) => String(m?.name || m?.id || ""));
  return { shown, more: Math.max(0, list.length - shown.length) };
}

/** 折叠头预览最多摆几颗胶囊（超出进 +N）。 */
export const PREVIEW_LIMIT = 8;

/**
 * 「前 n 颗」里最多能完整放下几颗（UI-2 B1 的纯函数内核）。
 *
 * ── 为什么要有这个纯函数（审查 P1-2 的直接产物）
 *   旧实现是在已裁剪的 DOM 上继续 `.remove()`：**不可逆、也不是幂等的**。
 *   只要第一次量的时候宽度是错的（样式表晚到 300ms、字体未就绪），
 *   裁掉的胶囊就再也回不来了，直到页面重绘/resize 才自愈。
 *   现在把「放得下几颗」这一判断抽成纯函数，DOM 层每次都以**完整列表**为基准重算，
 *   于是「先窄后宽」再跑一次会自己长回来。
 *
 * 从上限往下找第一个放得下的 n —— 而不是从小往上加：
 *   判断「溢出与否」只需一次比较，且不必假设宽度随 n 单调（换行/字体边界会让它不单调）。
 *
 * @param {number} limit               最多几颗（= 已渲染的胶囊数）
 * @param {number} available           可用宽度（px）
 * @param {(n:number)=>number} widthOf 显示前 n 颗时这一行的实际占宽（px）
 * @returns {number} 0..limit
 */
export function fitPreview(limit, available, widthOf) {
  const max = Math.max(0, Math.floor(Number(limit) || 0));
  if (!(Number(available) > 0)) return 0;
  for (let n = max; n >= 0; n -= 1) {
    if (Number(widthOf(n)) <= Number(available)) return n;
  }
  return 0;
}

/**
 * 把一颗预览的胶囊数量收敛到当前宽度能放下的值（幂等）。
 *
 * ── 与旧实现的三点不同（全是审查 P1-2 指出的）
 *   ① 用 `hidden` 而不是 `.remove()`：完整列表一直留在 DOM 里，
 *      宽度变大时可以原样长回来 —— 这就是「幂等」。
 *   ② 每次都**先全部显示**再量：测量基准永远是完整列表，不是在已裁剪的结果上继续删。
 *   ③ 宽度由调用方传进来（`measureAll`），便于单测注入「先窄后宽」的宽度序列。
 *
 * @param {HTMLElement} pv  `.mdl-preview` 元素
 * @returns {{shown:number, more:number}} 本次收敛后的结果
 */
export function applyPreviewTrim(pv) {
  if (!pv) return { shown: 0, more: 0 };
  const chips = [...pv.querySelectorAll(".mdl-preview__chip")];
  const moreEl = pv.querySelector(".mdl-preview__more");
  if (!chips.length) return { shown: 0, more: 0 };
  const total = Number(pv.dataset.total || 0) || chips.length;
  const limit = Math.min(chips.length, PREVIEW_LIMIT);

  /** 把前 n 颗设为可见、其余隐藏，并同步 +N 文案；返回此刻的实际占宽。 */
  const showN = (n) => {
    chips.forEach((chip, i) => {
      // 第 limit 颗之后本来就不渲染，这里统一按完整列表处理
      chip.hidden = i >= n;
    });
    if (moreEl) {
      const more = Math.max(0, total - n);
      moreEl.textContent = `+${more}`;
      moreEl.hidden = more <= 0;
    }
    return pv.scrollWidth;
  };

  // 基准测量：先全部显示（`+N` 的宽度会随 n 变，所以每个 n 都重新量）
  chips.forEach((chip) => { chip.hidden = false; });
  const available = pv.clientWidth;
  const shown = fitPreview(limit, available, showN);
  // 落到最终状态（showN 的副作用即 DOM 状态）
  showN(shown);
  return { shown, more: Math.max(0, total - shown) };
}

/** 对一棵树里所有折叠头预览各跑一次（幂等，可反复调用）。 */
function trimPreviews(root = container) {
  if (!root || typeof root.querySelectorAll !== "function") return;
  for (const pv of root.querySelectorAll(".mdl-preview")) applyPreviewTrim(pv);
}

/**
 * 当前是否存在「会缩小结果集」的筛选条件（UI-2 B2）。
 *
 * 三件事都算：搜索词、标签多选、渠道子标签。任一存在 → 有匹配模型的分区
 * 一律按展开渲染（但不改 `state.collapsedProviders`，条件清空后用户原来的
 * 折叠状态自然恢复）。
 */
export function hasActiveFilter(s = state) {
  return String(s.query || "").trim().length > 0
    || (Array.isArray(s.activeTags) && s.activeTags.length > 0)
    || (s.activeChannel && s.activeChannel !== "all");
}

/**
 * 某分区此刻是否渲染为折叠。
 *
 * @param {string} pid          分区（family）id
 * @param {string[]|null} raw   state.collapsedProviders
 * @param {boolean} filterActive 是否有筛选条件
 */
export function sectionCollapsed(pid, raw, filterActive) {
  // ★ 有筛选条件时**不动 state**，只在渲染时按展开算 —— 这样「全部折叠」按钮
  //   之后仍然照旧工作，条件清空后回到用户自己设置的折叠状态。
  if (filterActive) return false;
  if (Array.isArray(raw)) return raw.includes(pid);
  return true;   // null = 全部折叠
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
    // ★ UI-2 B4：计数用正文字色（不再 12px 灰字），选中态带勾 —— 让这一行
    //   一眼看上去就是「能点的筛选器」，而不是一排静止的说明标签。
    return `<button class="chip tagfilter${on ? " is-on" : ""}" type="button" data-model-tag="${esc(def.key)}" aria-pressed="${on ? "true" : "false"}" title="${on ? "取消「" : "按「"}${esc(def.label)}${on ? "」筛选" : "」筛选"}">
      ${on ? `<span class="tagfilter__check" aria-hidden="true">${icon("check", 12)}</span>` : ""}
      <span>${esc(def.label)}</span>
      <span class="tagfilter__count">${count}</span>
    </button>`;
  }).join("");
  const activeTagLabels = activeTags.map((key) => {
    const def = TAG_DEFS.find((d) => d.key === key);
    return def ? def.label : key;
  });
  const tagBarHtml = `<div class="tagbar">
      <span class="tagbar__label">${icon("filter", 13)} 标签</span>
      ${tagChips}
      ${activeTags.length
        ? `<span class="tagbar__status" role="status">
             已选 <span class="num">${activeTags.length}</span> 项
             <span class="tagbar__picked">${activeTagLabels.map((label) => esc(label)).join(" · ")}</span>
             <button class="btn btn--sm btn--ghost" type="button" data-model-tag-clear>${icon("x", 12)} 清除</button>
           </span>`
        : `<span class="tagbar__hint">可多选，同时满足</span>`}
    </div>`;

  const sortOptions = [
    ["default", "默认顺序"],
    ["rate-asc", "倍率：低 → 高"],
    ["rate-desc", "倍率：高 → 低"],
    ["name", "名称 A→Z"],
  ];
  const sortHtml = `<label class="sortfield" title="每个渠道内部各自排序">${icon("sort", 13)}<select class="select" id="model-sort">${sortOptions
    .map(([value, label]) => `<option value="${value}" ${state.sortBy === value ? "selected" : ""}>${esc(label)}</option>`)
    .join("")}</select></label>`;

  const tabHtml = tabs.map((t) => {
    // data.total / data.byProvider 可能缺失（后端在空结果时省略字段），
    // 原写法会让 tab 计数渲染成字符串 "undefined"（实测「全部undefined」）。
    const count = t.id === "all" ? (data.total ?? 0) : (data.byProvider?.[t.id] ?? 0);
    // ★ UI-2 D：计数改走 .chip__count（sans + tabular-nums + min-width 24px）——
    //   账号页的渠道 chip 早就是这套；模型页此前用 .tiny.muted，单个数字只有 7px 宽，
    //   布局体检每次都记「过小元素」，而且它正是这个筛选入口上唯一的信息。
    return `<button class="chip${state.activeProvider === t.id ? " is-on" : ""}" type="button" data-model-tab="${esc(t.id)}">${esc(t.label)}<span class="chip__count">${count}</span></button>`;
  }).join("");

  const channelTabHtml = activeFamily && (activeFamily.channels || []).length > 1
    ? [
        `<button class="chip${activeChannel === "all" ? " is-on" : ""}" type="button" data-model-channel="all">全部<span class="chip__count">${activeFamily.models.length}</span></button>`,
        ...activeFamily.channels.map((channel) => {
          const count = activeFamily.models.filter((m) => (m.channels || []).some((c) => c.provider === channel.provider)).length;
          return `<button class="chip${activeChannel === channel.provider ? " is-on" : ""}" type="button" data-model-channel="${esc(channel.provider)}">${esc(channel.label)}<span class="chip__count">${count}</span></button>`;
        }),
      ].join("")
    : "";

  const collapsedRaw = state.collapsedProviders;
  const filterActive = hasActiveFilter(state);
  const isCollapsed = (pid) => sectionCollapsed(pid, collapsedRaw, filterActive);

  const sections = visible
    .filter((p) => p.models.length > 0)
    .map((p) => {
      const base = familyMeta(p.id);
      const meta = p.label ? { ...base, label: p.label } : base;
      const collapsedNow = isCollapsed(p.id);
      const rows = p.models.map((m) => {
        const rate = hasRate(m) ? `${Number(m.rateMultiplier)}x` : "—";
        const tagDefs = modelTagKeys(m)
          .map((k) => TAG_DEFS.find((d) => d.key === k))
          .filter(Boolean);
        // ★ UI-2 B7：标签最多 2 个 + `+N`（3 个胶囊会把标签列挤成两行）
        const shownTags = tagDefs.slice(0, 2);
        const tags = shownTags.map((d) => `<span class="tag">${esc(d.label)}</span>`).join("")
          + (tagDefs.length > shownTags.length ? `<span class="tag tag-more" title="${esc(tagDefs.slice(2).map((d) => d.label).join("、"))}">+${tagDefs.length - shownTags.length}</span>` : "");
        const channels = (m.channels || []).map((c) => esc(c.label || c.provider)).join(" / ");
        return `<tr class="mdl-row">
          <td>
            <div class="mdl-title" title="${esc(m.name || m.id)}">${esc(m.name || m.id)}</div>
            <div class="mdl-id" title="${esc(m.fullId)}">${esc(m.fullId)}</div>
          </td>
          <td class="col-num mdl-rate"><span class="num">${esc(rate)}</span></td>
          <td class="mdl-tags">${tags || `<span class="mdl-none">—</span>`}</td>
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

      // ★ UI-2 B1：折叠行后面跟最多 8 个模型名胶囊 + `+N`（取当前排序前 8 个）。
      //   胶囊在一行内；放不下时由 paint() 的 trimPreviews 从尾部整颗移除并把数
      //   补进 +N（不在胶囊内部截文字 —— 文字截断是布局体检的硬指标）。
      const preview = collapsedNow ? modelPreview(p.models, 8) : null;
      const previewHtml = preview && preview.shown.length
        ? `<span class="mdl-preview" data-total="${p.models.length}" aria-hidden="true">${preview.shown.map((name) => `<span class="mdl-preview__chip" title="${esc(name)}">${esc(name)}</span>`).join("")}<span class="mdl-preview__more"${preview.more > 0 ? "" : " hidden"}>+${preview.more}</span></span>`
        : "";

      return `<section class="card" data-model-section="${esc(p.id)}">
        <header class="card__head">
          <div class="mdl-head">
            <button class="disclosure" type="button" data-fold-provider="${esc(p.id)}" aria-expanded="${collapsedNow ? "false" : "true"}">
              ${/* ★ UI-2 D：折叠箭头换成 icon 系统的 chevron（与额度页分组头同一语言）。
                     旧写法是裸字符 ▸/▾：12px 宽、和字体不一致、布局体检每次都记「过小元素」，
                     而且它和行尾的 .acc-chevron 说的是同一件事却长得不一样。
                     统一用 chevronRight + CSS 的 rotate(90deg)（.disclosure[aria-expanded=true]）——
                     收起时朝右、展开时朝下，与旧字符的语义一致。 */ ""}
              <span class="disclosure__caret" aria-hidden="true">${icon("chevronRight", 16)}</span>
              ${/* ★ 已知问题 ②：图标 20×20（channelLogo 的 size 参数传 20）。
                     盒 = size+14 = 34px，会撑高折叠头 → CSS 用 --logo-size:30px 压回 30px。
                     详见 app.css「组件 25/26」注释块。
                     ★ 2026-11-20：第三参数传 p.icon —— 自定义渠道的用户上传图标
                     （后端 models-service 的 modelsPayloadWithCustom 传下来，
                     内置渠道恒为 undefined → 走原有内置图片/几何图形路径）。 */ ""}
              ${channelLogo(p.id, 20, p.icon || null)}
              <span class="disclosure__title">${esc(meta.label)}</span>
              <span class="badge">${p.models.length} 个模型</span>
            </button>
            ${previewHtml}
          </div>
          <div class="card__actions">${sectionRefreshButton(p)}</div>
        </header>
        ${collapsedNow ? "" : `<div class="card__body--table"><div class="dt-wrap" style="border:0;border-radius:0">
          <table class="dt mdl-tbl">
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
    ${cell("渠道", String(visible.filter((p) => p.models.length > 0).length), "个渠道有模型", "strip__value--secondary")}
    ${cell("免费", String(freeN), "倍率 0", "strip__value--secondary")}
    ${/* ★ UI-2 B5：去掉了「已筛选」格（信息在标签行里重复），「高价」为 0 时用中性色 */ ""}
    ${cell("高价", String(priceyN), "倍率 ≥10", priceyN ? "strip__value--secondary is-warn" : "strip__value--secondary")}
    ${cell("Anthropic", String(anthropicN), "可用 /v1/messages", "strip__value--secondary")}
    ${cell("倍率覆盖", `${coverage.total ? Math.round((coverage.known / coverage.total) * 100) : 0}%`, `${coverage.known}/${coverage.total}`, "strip__value--secondary")}
  </div>

  <div class="row" role="tablist" style="gap:var(--space-1);flex-wrap:wrap">${tabHtml}</div>

  ${/* ★ UI-2 B3：工具栏收成一行 —— 搜索框（≤420px）+ 排序（内容宽）+ 标签筛选。
         旧版搜索框 flex:1 横跨整行、排序图标贴着搜索框右边缘、标签行另起一段，
         三件筛选工具被拆成三行。窄屏（<1100px）时这一行自动换行。 */ ""}
  <div class="mdl-toolbar">
    <div class="search-box mdl-toolbar__search">${icon("search", 14)}<input class="input" type="search" id="model-search" placeholder="搜索模型 id 或名称…" value="${esc(state.query)}" autocomplete="off" aria-label="搜索模型 id 或名称"></div>
    ${sortHtml}
    <span class="mdl-toolbar__divider" aria-hidden="true"></span>
    ${tagBarHtml}
  </div>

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

/**
 * 挂在每个折叠头上的尺寸观察器（UI-2 B1 / 审查 P1-2）。
 *
 * ── 修的是什么（审查可确定性复现）
 *   旧实现只在 paint() 之后量一次，resize 是唯一的重算触发点。
 *   当样式表 / 字体晚到（本机复现：`/assets/app.css` 延迟 300ms），
 *   paint 时页面还没有最终布局 → 按错误宽度裁完就再也不动了：
 *   CSS 生效后实测 `scrollWidth 2136 vs clientWidth 621`、8 颗胶囊全被挤爆，
 *   一直留到下一次重绘/resize。
 *
 * ── 怎么修
 *   ① `ResizeObserver` 盯每个 `.mdl-preview` 的宽度：只要宽度变了就重算。
 *      （`applyPreviewTrim` 是幂等的，多触发几次没有代价。）
 *   ② 首帧之后补两枪：`document.fonts.ready`（字体度量变了宽度就变）
 *      与一次 `requestAnimationFrame` 的双帧（样式表刚应用、布局还没稳的那一帧）。
 *   ③ `destroy()` 里 disconnect —— 与页面生命周期同一条规矩（见 check-page-lifecycle）。
 *
 * 观察器拿不到（老浏览器 / 测试环境没有该 API）时就退化成「paint 时量一次 + resize 再量」，
 * 不会因为缺 API 而整页报错。
 */
let previewObserver = null;

function ensurePreviewObserver() {
  if (typeof ResizeObserver !== "function") return;
  if (!previewObserver) {
    previewObserver = new ResizeObserver((entries) => {
      // 只重算尺寸真的变了的那些（entry.target 就是 .mdl-preview 本身）
      for (const entry of entries) {
        if (entry.target?.isConnected) applyPreviewTrim(entry.target);
      }
    });
  }
}

/** 重新把观察器绑到当前 DOM 的每个折叠头预览上（paint 之后调用）。 */
function observePreviews() {
  if (!previewObserver || !container) return;
  previewObserver.disconnect();
  for (const pv of container.querySelectorAll(".mdl-preview")) previewObserver.observe(pv);
}

/** 首帧之后的补救重算：字体就绪 + 样式应用后的下一帧（两次，覆盖「样式晚到」）。 */
function settlePreviews() {
  const run = () => { if (container) trimPreviews(); };
  if (typeof document !== "undefined" && document.fonts?.ready?.then) {
    document.fonts.ready.then(run).catch(() => {});
  }
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => { run(); requestAnimationFrame(run); });
  }
}

function paint() {
  if (!container) return;
  // ★ 搜索框焦点保持（旧实现 renderView 的核心逻辑）：
  //   innerHTML 重建会让输入框失焦，用户打一个字就断。
  const active = document.activeElement;
  const searchWasFocused = active && active.id === "model-search";
  const caret = searchWasFocused ? active.selectionStart : 0;
  container.innerHTML = view();
  // 预览胶囊按真实宽度回收（见 applyPreviewTrim 的注释：不靠字符数估算）
  ensurePreviewObserver();
  trimPreviews();
  observePreviews();
  settlePreviews();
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

  // 窗口变窄后预览胶囊要重新回收（否则 1440 下放得下的 8 个在 1280 下会溢出）
  // 窗口变窄后预览胶囊要重新回收（ResizeObserver 已经覆盖折叠头本身的变化，
  // 这一条兜住「观察器不可用」的环境，以及容器宽度变化但折叠头宽度没变的情形）
  window.addEventListener("resize", () => trimPreviews(), sig);

  await load();
  paint();
}

export function destroy() {
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  // ★ 页面卸载时必须断开尺寸观察器（与 check-page-lifecycle 的规矩一致：
  //   跨页累积的监听/观察器是同一个 BUG 家族）。
  previewObserver?.disconnect();
  container = null;
}
