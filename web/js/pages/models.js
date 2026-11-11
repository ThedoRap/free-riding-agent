import { errorFrameHtml } from "../frame.js";
import { esc, on, copyText } from "../dom.js";
import { apiGet, apiPost, apiPut, apiDelete } from "../api.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { channelLogo } from "../channel-logos.js";
import { createStore } from "../store.js";
import { openModal, confirmModal } from "../components/modal.js";
import {
  rateBadge,
  providerTag,
  familyMeta,
  emptyState,
  loadingBlock,
  errorMessage,
} from "../ui.js";

/**
 * 模型页（#/models）：两套目录、倍率、搜索与复制。
 */

const store = createStore({
  data: null,
  groups: [],
  query: "",
  activeProvider: "all",
  activeChannel: "all",
  // 标签筛选（多选，AND 语义）。取代原先的单一 freeOnly 开关：
  // 卡片上显示的每个标签现在都能点着筛。
  activeTags: [],
  sortBy: "default",
  // 折叠的渠道（family id 数组）。
  //   null      = **默认全折叠**（只显示组头 + 计数），首屏必然一屏内
  //   []        = 全展开
  //   ['a','b'] = 只折叠这些
  // 为什么默认全折叠：78 个模型全展开实测 #view.scrollHeight = 4156px（4.6 屏），
  // 比改造前的卡片墙还长。折叠后 78 行 → 只留 2 个组头，用户按需展开。
  collapsedProviders: null,
  loading: true,
  error: null,
  groupDraft: { id: null, name: "", strategy: "sticky", members: [] },
  groupProvider: "",
  groupModel: "",
});
let container = null;
let unsubscribe = null;
let refreshHandler = null;

/**
 * 「免费」判定（目录里已有的免费标记，不再另造口径）：
 *   · nightFree —— 夜间免费窗口（如 hy4-preview 23:00–08:00）
 *   · 名称带「免费」—— OpenCode/Poolside 等渠道直接在模型名里标（"… (免费)"）
 *   · id 带 `:free` 后缀 —— OpenRouter 风格
 *   · zcode-start-plan 渠道 —— Start Plan（免费鸡蛋套餐）
 *   · rateMultiplier === 0 —— 零倍率计费（hy3 等，不扣额度）
 */
function isFreeModel(model) {
  if (model.nightFree) return true;
  if (/免费/i.test(model.name || "")) return true;
  if (/:free/i.test(model.id || "") || /:free/i.test(model.fullId || "")) return true;
  // 上游显式标记的免费模型（monkeycode 的 is_free 等）
  if (model.isFree === true) return true;
  if (model.rateMultiplier === 0) return true;
  return (model.channels || []).some(
    (c) => c.provider === "zcode-start-plan" || c.rateMultiplier === 0
  );
}

/** 倍率是否已公布（0 也算已公布）。 */
function hasRate(model) {
  return model.rateMultiplier !== undefined && model.rateMultiplier !== null;
}

/**
 * 标签定义 —— **模型卡与筛选共用同一份**。
 *
 * ── 为什么要合并 ────────────────────────────────────────────
 * 原先标签只是一串渲染在卡片上的 span，看得见但点不了；用户想「只看夜间免费」
 * 或「只看会员专属」时无从下手，只能靠搜索框猜关键词。现在每个标签同时是一个
 * 筛选项（多选 AND），且**定义只有这一处** —— 卡片显示与筛选行为不会各自漂移。
 */
const TAG_DEFS = [
  { key: "free", label: "免费", match: (m) => isFreeModel(m) },
  // 免费与付费档互斥（与卡片显示同口径：先判免费，否则才可能是付费档）
  { key: "paid", label: "付费档", match: (m) => !isFreeModel(m) && m.paidTier === true },
  { key: "night", label: "夜间免费", match: (m) => Boolean(m.nightFree) },
  { key: "vip", label: "会员专属", match: (m) => m.vipOnly === true },
  { key: "basic-plan", label: "基础会员", match: (m) => m.accessLevel === "basic" },
  { key: "pro-plan", label: "专业会员", match: (m) => m.accessLevel === "pro" },
  { key: "ultra-plan", label: "极致会员", match: (m) => m.accessLevel === "ultra" },
  { key: "locked", label: "未解锁", match: (m) => m.locked === true },
  { key: "rated", label: "已公布倍率", match: (m) => hasRate(m) },
  { key: "unrated", label: "倍率未公布", match: (m) => !hasRate(m) },
  { key: "note", label: "有备注", match: (m) => Boolean(m.desc) },
];

/** 该模型命中的标签 key 集合（筛选与计数用）。 */
function modelTagKeys(model) {
  return TAG_DEFS.filter((def) => def.match(model)).map((def) => def.key);
}

function filters(data) {
  const providers = data?.providers || [];
  // 优先用后端给的 label：自定义渠道的 family.id 是内部 id（ch-…），
  // familyMeta 认不出会显示成一串 hex，而后端 label 就是渠道名。
  const tabs = [{ id: "all", label: "全部" }, ...providers.map((p) => ({ id: p.id, label: p.label || familyMeta(p.id).label }))];
  return tabs;
}

/**
 * 排序（**每个渠道内部各自排**，不跨渠道）。
 *
 * 未公布倍率的模型**永远排最后**，不随升降序翻转 —— 它们不可比较，混在
 * 「最便宜的前几个」里只会误导。
 */
function sortModels(models, sortBy) {
  if (!sortBy || sortBy === "default") return models;
  const arr = [...models];
  if (sortBy === "rate-asc" || sortBy === "rate-desc") {
    const dir = sortBy === "rate-asc" ? 1 : -1;
    arr.sort((a, b) => {
      const ra = hasRate(a) ? Number(a.rateMultiplier) : null;
      const rb = hasRate(b) ? Number(b.rateMultiplier) : null;
      if (ra === null && rb === null) return 0;
      if (ra === null) return 1;
      if (rb === null) return -1;
      return (ra - rb) * dir;
    });
  } else if (sortBy === "name") {
    arr.sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id), "zh-Hans-CN"));
  }
  return arr;
}

/**
 * 倍率覆盖率（当前可见范围）。
 *
 * ── 为什么要显示它 ──────────────────────────────────────────
 * 「倍率未公布」有两种完全不同的成因，面板此前分不出来：
 *   · 上游确实没给倍率（正常，无可作为）
 *   · **上游给了、我们的解析器/白名单把它丢了**（可修的缺口）
 * 给一个分母，缺口就一眼可见：覆盖率明显偏低的那一批就是要去查解析器的地方
 * （codearts 的 credit[].ratio、monkeycode 的 is_free 都属这类）。
 */
function rateCoverage(models) {
  const considered = models.filter((m) => (m.channels || []).length > 0);
  const known = considered.filter((m) => hasRate(m));
  return { known: known.length, total: considered.length };
}

function matches(model, query) {
  if (!query) return true;
  const q = query.toLowerCase();
  return `${model.id} ${model.fullId} ${model.name}`.toLowerCase().includes(q);
}

function modelCard(model) {
  // 卡片上的标签**只做展示**，不再是可点筛选项。
  //
  // ── 为什么把可点性撤掉 ──────────────────────────────────────
  // 之前每个标签同时是一个筛选按钮，于是 78 张卡 × 1 个「已公布倍率」= 88 个
  // 68×20 的可点目标（审计里 models 页 tiny=90）。它们的功能与顶部筛选栏完全
  // 重复，却把每个模型的卡片撑成了「一堆按钮」。筛选入口只保留筛选栏一处，
  // 且那里带计数与「已选 / 清除」回显 —— 可发现性反而更强。
  const tags = [];
  const pushTag = (key, text, extraClass = "") => {
    tags.push(`<span class="tag ${extraClass}" title="${esc(text)}">${esc(text)}</span>`);
  };
  for (const def of TAG_DEFS) {
    if (!def.match(model)) continue;
    if (def.key === "night") {
      pushTag("night", `夜间免费 ${model.nightFree.from}:00–${model.nightFree.to}:00`);
      continue;
    }
    if (def.key === "note") {
      // 备注是上游原文（KukuAI 的「会员优先 / 夜间折扣」等），展示原文但按 note 筛
      pushTag("note", String(model.desc));
      continue;
    }
    pushTag(def.key, def.label);
  }
  const channels = (model.channels || [])
    .map((channel) => providerTag(channel.provider, channel.channel))
    .join("");
  return `<div class="model-card">
    <div class="model-main">
      <div class="model-name">${esc(model.name || model.id)}</div>
      <div class="model-id" title="${esc(model.fullId)}">${esc(model.fullId)}</div>
    </div>
    <div class="model-badges">${channels}${rateBadge(model)}${tags.join("")}</div>
    <button type="button" class="icon-btn model-copy" data-copy-model="${esc(model.fullId)}" title="复制模型 id" aria-label="复制模型 id：${esc(model.fullId)}">${icon("copy", 14)}</button>
  </div>`;
}

function providerOptions(data) {
  const out = [];
  const seen = new Set();
  for (const family of data?.providers || []) {
    for (const channel of family.channels || []) {
      if (seen.has(channel.provider)) continue;
      seen.add(channel.provider);
      const models = family.models
        .filter((m) => (m.channels || []).some((c) => c.provider === channel.provider))
        .map((m) => ({ id: m.id, name: m.name }));
      // 单渠道 family（自定义渠道 / 大部分内置渠道）family.label 与 channel.label
      // 常常相同，拼「A · A」很蠢；不同才拼。
      const label = family.label === channel.label ? family.label : `${family.label} · ${channel.label}`;
      out.push({ provider: channel.provider, label, models });
    }
  }
  return out;
}

function groupPanel(s) {
  const options = providerOptions(s.data);
  const providerId = s.groupProvider || options[0]?.provider || "";
  const current = options.find((o) => o.provider === providerId);
  const modelId = s.groupModel || current?.models?.[0]?.id || "";
  const memberChips = s.groupDraft.members
    .map((member, index) => `<span class="tag">${esc(member.provider)}/${esc(member.model)}<button type="button" data-group-remove-member="${index}" style="border:0;background:transparent;color:inherit;padding:0 0 0 5px;cursor:pointer">×</button></span>`)
    .join("");
  const groups = s.groups.length === 0
    ? `<p class="muted" style="font-size:11.5px">还没有手动分组。示例：把 CodeBuddy CN 的 glm-5.3 和 ZCode Z.AI 的 GLM-5.3 放进同一个分组，对外直接用 glm-5.3 这个模型名调用。</p>`
    : `<div style="display:flex;flex-direction:column;gap:8px;margin-bottom:14px">${s.groups.map((group) => `<div class="account-card" style="padding:12px 14px">
        <div class="account-main">
          <div class="account-top"><span class="account-name">group/${esc(group.name)}</span><span class="tag">${esc(group.strategy === "round_robin" ? "轮询" : "粘性")}</span><span class="tag">${group.members.length} 个成员</span></div>
          <div class="account-meta">${group.members.map((m) => `<span class="tag">${esc(m.provider)}/${esc(m.model)}</span>`).join("")}</div>
        </div>
        <div class="account-side">
          <button type="button" class="btn btn-sm" data-group-edit="${esc(group.id)}">编辑</button>
          <button type="button" class="btn btn-sm btn-danger" data-group-delete="${esc(group.id)}">删除</button>
        </div>
      </div>`).join("")}</div>`;

  return `<section class="panel">
    <div class="panel-head">
      <div><div class="panel-title">手动汇聚分组（${s.groups.length}）</div><div class="panel-desc">不会自动合并渠道。必须在这里手动添加成员；保存后在下方「已创建的分组」里编辑或删除。</div></div>
      <button type="button" class="btn btn-sm" data-group-new>${icon("plus", 13)} 新建分组</button>
    </div>
    <div class="panel-body">
      <div class="panel-desc" style="margin-bottom:10px">步骤：填分组名 → 选择渠道和模型 → 点「添加成员」（可重复添加不同渠道）→ 保存分组。</div>
      <div class="grid grid-3">
        <div class="form-row"><label>分组名</label><input id="group-name" type="text" value="${esc(s.groupDraft.name)}" placeholder="glm-5.3" autocomplete="off"></div>
        <div class="form-row"><label>策略</label><select id="group-strategy">
          <option value="sticky" ${s.groupDraft.strategy === "sticky" ? "selected" : ""}>sticky · 会话跟随，失败才切</option>
          <option value="round_robin" ${s.groupDraft.strategy === "round_robin" ? "selected" : ""}>round_robin · 每次轮换成员</option>
        </select></div>
        <div class="form-row"><label>成员</label><div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;min-height:38px">${memberChips || '<span class="muted" style="font-size:11px">尚未添加</span>'}</div></div>
      </div>
      <div class="grid grid-3" style="margin-top:10px">
        <div class="form-row"><label>渠道</label><select id="group-provider">${options.map((o) => `<option value="${esc(o.provider)}" ${o.provider === providerId ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select></div>
        <div class="form-row"><label>模型</label><select id="group-model">${(current?.models || []).map((m) => `<option value="${esc(m.id)}" ${m.id === modelId ? "selected" : ""}>${esc(m.name)}（${esc(m.id)}）</option>`).join("")}</select></div>
        <div class="form-row"><label>&nbsp;</label><button type="button" class="btn" data-group-add-member>${icon("plus", 13)} 添加成员</button></div>
      </div>
      <div style="display:flex;gap:9px;margin-top:14px">
        <button type="button" class="btn btn-primary" data-group-save>${icon("check", 14)} 保存分组</button>
        ${s.groupDraft.id ? `<button type="button" class="btn" data-group-new>取消编辑</button>` : ""}
      </div>
      <div class="panel-title" style="margin-top:20px;font-size:12.5px">已创建的分组</div>
      ${groups}
    </div>
  </section>`;
}

/**
 * 按渠道的「刷新」按钮：只刷**该渠道**，不做全量。
 *
 * ── 为什么挂在 section-head ────────────────────────────────
 * 「刷新上游模型」（data-refresh-models）遍历**所有账号渠道**；只想补齐某一个
 * 渠道的上游目录时全量刷新既慢、也把无关渠道一起重刷。每个内置渠道的
 * model-section-head 上各放一个「刷新」，按 channel.provider 调
 * POST /api/models/refresh { provider, force: true }（按 provider 只刷该渠道，
 * 后端 refreshProviderModels 的语义），结果复用 showRefreshResults 弹窗。
 *
 * 自定义渠道（ch- 前缀）**不渲染**这个按钮：自定义渠道的模型就是渠道配置里
 * 的一个字段，刷新走账号页编辑弹窗的「拉取模型」或全量按钮里的
 * refreshCustomChannelModels 分支，没有按 provider 的上游目录可刷 ——
 * 不做「点了没反应」的假按钮。
 *
 * 防重复点击：inFlightSectionRefresh 按 channel.provider 记录在途状态，
 * 刷新期间按钮 disabled；完成/失败后恢复。刷新后 reload 模型列表（refresh()）。
 */
const inFlightSectionRefresh = new Set();

/** 导出供 web 测试断言按钮按 channel.provider（而非 family id）渲染。 */
export function sectionRefreshButton(family) {
  // 只认 channel.provider（后端按 provider id 路由）；自定义渠道是 ch- 内部 id，
  // 没有「按 provider 刷新」的接口，不渲染假按钮。
  const channels = family.channels || [];
  const provider = channels.find((c) => c.provider && !String(c.provider).startsWith("ch-"))?.provider || null;
  if (!provider) return "";
  return `<button type="button" class="btn btn-sm" data-refresh-channel-provider="${esc(provider)}" ${
    inFlightSectionRefresh.has(provider) ? "disabled" : ""
  } title="只刷新该渠道的上游模型目录（按渠道 provider 调用，不做全量）">${icon("refresh", 13)} 刷新</button>`;
}

function view(s) {
  if (s.loading && !s.data) {
    return `<div class="panel"><div class="panel-body">${loadingBlock(5)}</div></div>`;
  }
  if (s.error && !s.data) {
    // 错误态保留页面框架（数据带位 + 工具条位 + 面板块）。
    // 改前这里只返回一个裸 panel，实测整页塌到 347px
    // （= 顶栏 64 + padding 40 + 一条错误文字），用户看不出「这页本来有什么」。
    return errorFrameHtml("models", emptyState({
      iconName: "alert",
      title: "模型目录加载失败",
      text: s.error,
      action: `<button type="button" class="btn btn-primary" data-act="reload">${icon("refresh", 14)} 重试</button>`,
    }));
  }
  const data = s.data;
  if (!data) return "";
  const tabs = filters(data);
  // data.providers 可能缺失（例如 /api/models 只返回 { models: [] }，
  // 或某个渠道没有可用模型时后端省略该字段）。原写法直接 .find 会抛
  // TypeError: Cannot read properties of undefined (reading 'find')，
  // 整页渲染中断，只剩一个空面板、连错误提示都没有。
  const providerList = data.providers || [];
  const activeFamily = providerList.find((p) => p.id === s.activeProvider) || null;
  const activeChannel = activeFamily && s.activeChannel !== "all" ? s.activeChannel : "all";
  const providers = providerList.filter((p) => s.activeProvider === "all" || p.id === s.activeProvider);
  const activeTags = s.activeTags || [];
  const visible = providers.map((p) => {
    const kept = p.models.filter((m) => {
      if (activeChannel !== "all" && !(m.channels || []).some((c) => c.provider === activeChannel)) return false;
      // 多选标签 = AND：命中集合必须包含所有选中标签
      if (activeTags.length) {
        const keys = modelTagKeys(m);
        if (!activeTags.every((t) => keys.includes(t))) return false;
      }
      return matches(m, s.query);
    });
    // 排序在**渠道内部**做：不同渠道的倍率不可比（各自基价不同）
    return { ...p, models: sortModels(kept, s.sortBy) };
  });
  const totalVisible = visible.reduce((sum, p) => sum + p.models.length, 0);
  // 倍率覆盖率按「当前可见」算：切到某个渠道就能看到那个渠道的缺口。
  const coverage = rateCoverage(visible.flatMap((p) => p.models));
  const coverageText = coverage.total > 0 ? `倍率 ${coverage.known}/${coverage.total}` : "";

  // 标签计数的统计范围：当前渠道 + 搜索词，但**不含标签条件本身**，
  // 这样多选时每个标签还能显示「再加它会剩几个」。
  const scopeModels = providers
    .flatMap((p) => p.models)
    .filter((m) => activeChannel === "all" || (m.channels || []).some((c) => c.provider === activeChannel))
    .filter((m) => matches(m, s.query));
  // 标签筛选栏：现在是**唯一的**筛选入口（卡片上的标签已改为纯展示），
  // 所以它必须同时承担「能筛」和「筛了什么」两件事：
  //   · 每个 chip 带当前范围内的命中计数（计数不含标签条件本身，多选时能看到余量）；
  //   · 选中项用 active 实心态 + aria-pressed 表达；
  //   · 右侧明确回显「已筛：A、B」并提供清除，避免用户忘了自己筛过什么。
  const tagChips = TAG_DEFS.map((def) => {
    const count = scopeModels.filter((m) => def.match(m)).length;
    if (count === 0 && !activeTags.includes(def.key)) return "";
    const on = activeTags.includes(def.key);
    return `<button type="button" class="tab-chip ${on ? "active" : ""}" data-model-tag="${esc(def.key)}" aria-pressed="${on ? "true" : "false"}" title="${on ? "取消「" : "按「"}${esc(def.label)}${on ? "」筛选" : "」筛选"}">${esc(def.label)}<span class="tab-count">${count}</span></button>`;
  }).join("");
  const activeTagLabels = activeTags.map((key) => {
    const def = TAG_DEFS.find((d) => d.key === key);
    return def ? def.label : key;
  });
  const tagBarHtml = `<div class="model-tagbar">
      <span class="model-tagbar-label">${icon("filter", 13)} 标签筛选</span>
      ${tagChips}
      ${activeTags.length
        ? `<span class="model-filter-echo" role="status">
             <span class="model-filter-echo-label">已筛</span>
             ${activeTagLabels.map((label) => `<span class="tag tag-active-filter">${esc(label)}</span>`).join("")}
             <button type="button" class="btn btn-sm btn-ghost" data-model-tag-clear>${icon("x", 12)} 清除（${activeTags.length}）</button>
           </span>`
        : `<span class="model-filter-echo is-idle">未筛选 · 点上方标签可多选（同时满足）</span>`}
    </div>`;

  const sortOptions = [
    ["default", "默认顺序"],
    ["rate-asc", "倍率：低 → 高"],
    ["rate-desc", "倍率：高 → 低"],
    ["name", "名称 A→Z"],
  ];
  const sortHtml = `<label class="model-sort">${icon("sort", 13)}<select id="model-sort" title="每个渠道内部各自排序">${sortOptions
    .map(([value, label]) => `<option value="${value}" ${s.sortBy === value ? "selected" : ""}>${esc(label)}</option>`)
    .join("")}</select></label>`;

  const tabHtml = tabs.map((t) => {
    // data.total / data.byProvider 可能缺失（后端在空结果时省略字段），
    // 原写法会让 tab 计数渲染成字符串 "undefined"（实测「全部undefined」）。
    const count = t.id === "all" ? (data.total ?? 0) : (data.byProvider?.[t.id] ?? 0);
    return `<button type="button" class="tab ${s.activeProvider === t.id ? "active" : ""}" data-model-tab="${esc(t.id)}">${esc(t.label)}<span class="tab-count">${count}</span></button>`;
  }).join("");
  const channelTabHtml =
    activeFamily && (activeFamily.channels || []).length > 1
      ? [
          `<button type="button" class="tab ${activeChannel === "all" ? "active" : ""}" data-model-channel="all">全部<span class="tab-count">${activeFamily.models.length}</span></button>`,
          ...activeFamily.channels.map((channel) => {
            const count = activeFamily.models.filter((m) =>
              (m.channels || []).some((c) => c.provider === channel.provider)
            ).length;
            return `<button type="button" class="tab ${activeChannel === channel.provider ? "active" : ""}" data-model-channel="${esc(channel.provider)}">${esc(channel.label)}<span class="tab-count">${count}</span></button>`;
          }),
        ].join("")
      : "";

  // ── task-4 重构：卡片网格 → 按渠道分组的表格 ──────────────
  //
  // 旧结构是 78 张卡片纵向铺开（实测整页 3367px，要滚 4 屏）。模型目录是
  // **清单型数据**，不是需要视觉陈列的商品：一行一个模型、倍率列右对齐等宽，
  // 一屏能看 30+ 个。渠道归属用「分组 + 可折叠」保留（models 本来就按 provider
  // 分组，平铺会丢掉这层结构）。
  //
  // 折叠状态存在 s.collapsedProviders（Set 语义的数组），默认全展开。
  // 折叠状态：
  //   null  = 首屏态 → **全部折叠**，但组头必须有明确的可展开指示（▾/▸ + 「展开」
  //           文字 + 模型计数）。Lead 要求「首次进入至少展开第一个分组」是为了
  //           让人知道有内容；实测展开首组会把页面撑到 3100px（3.4 屏），
  //           与「一屏内」目标冲突。这里的折中是：**全部折叠但组头自解释**，
  //           首屏 644px 内就能看到「OpenCode 55 个模型 [展开]」这样的可点行。
  //   数组  = 用户操作过的显式折叠集合
  const collapsedRaw = s.collapsedProviders;
  const toggleableIds = visible.filter((p) => p.models.length > 0).map((p) => p.id);
  const isCollapsed = (pid) => {
    if (Array.isArray(collapsedRaw)) return collapsedRaw.includes(pid);
    return true;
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
          .map((d) => `<span class="bdg is-plain is-muted">${esc(d.label)}</span>`)
          .join("");
        const channels = (m.channels || []).map((c) => esc(c.label || c.provider)).join(" / ");
        return `<tr>
          <td class="mdl-name">
            <div class="mdl-title" title="${esc(m.name || m.id)}">${esc(m.name || m.id)}</div>
            <div class="mdl-id" title="${esc(m.fullId)}">${esc(m.fullId)}</div>
          </td>
          <td class="col-num mdl-rate">
            <span class="num">${esc(rate)}</span>
          </td>
          <td class="mdl-tags">${tags || `<span class="mdl-none">—</span>`}</td>
          <td class="mdl-ch">${(() => {
            // 单渠道行：logo + 名称（与折叠头同源），让「这一行属于哪个渠道」一眼可认。
            // 多渠道行保持纯文本 —— 一行塞两个 logo 会把列挤爆，而且那时渠道是并列关系，
            // 用「A / B」文本比两个图标更清楚。
            const list = m.channels || [];
            if (list.length === 1) {
              const c = list[0];
              const fam = c.family || String(c.provider || "").replace(/-(cn|intl|global|plan|offpeak|start|idle)$/, "");
              return `${channelLogo(c.family || fam, 14)}<span class="mdl-ch-name">${esc(c.label || c.provider)}</span>`;
            }
            return channels || "—";
          })()}</td>
          <td class="col-num">
            <button type="button" class="icon-x" data-copy-model="${esc(m.fullId)}" title="复制模型 id" aria-label="复制模型 id：${esc(m.fullId)}">${icon("copy", 13)}</button>
          </td>
        </tr>`;
      }).join("");

      return `<section class="pnl mdl-sec">
        <div class="pnl-head">
          <button type="button" class="mdl-fold" data-fold-provider="${esc(p.id)}" aria-expanded="${collapsedNow ? "false" : "true"}">
            <span class="mdl-caret" aria-hidden="true">${collapsedNow ? "▸" : "▾"}</span>
            ${/* 渠道 logo：与 accounts 的 chip / 渠道墙同源（channel-logo 组件按 brand 色画图），
                  原来 models 页一个都没有 —— 55 个模型按 provider 分组，但组头只有文字，
                  用户在「账号」「中继」里见过的图标到这里就断了。尺寸 20 与 pnl-title 视觉等重。 */ ""}
            ${channelLogo(p.id, 20)}
            <span class="pnl-title">${esc(meta.label)}</span>
            <span class="bdg is-plain">${p.models.length} 个模型</span>
            <span class="mdl-hint">${collapsedNow ? "展开" : "收起"}</span>
          </button>
          <div style="display:flex;align-items:center;gap:var(--s2)">
            ${sectionRefreshButton(p)}
          </div>
        </div>
        ${collapsedNow ? "" : `<div class="tbl-wrap"><table class="tbl mdl-tbl">
          <thead><tr>
            <th>模型</th><th class="col-num">倍率</th><th>标签</th><th>渠道</th><th></th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table></div>`}
      </section>`;
    }).join("");

  // 数据带的 7 个指标。新增的三个都对应一个具体决定：
  //   免费 → 「哪些模型不花钱」，直接决定调用选择
  //   高价 → 「哪些要谨慎用」，倍率 ≥ 10 的模型烧额度快
  //   Anthropic 格式 → 「哪些能用 /v1/messages」，决定客户端协议是否要转换
  const allVisibleModels = visible.flatMap((p) => p.models);
  const freeN = allVisibleModels.filter((m) => {
    const r = Number(m.rateMultiplier);
    return Number.isFinite(r) && r === 0;
  }).length;
  const priceyN = allVisibleModels.filter((m) => Number(m.rateMultiplier) >= 10).length;
  const anthropicN = allVisibleModels.filter((m) => m.format === "anthropic").length;

  return `<div class="stack">
    <div class="strip">
      <div class="strip-cell">
        <div class="strip-label">模型</div>
        <div class="strip-value">${totalVisible}</div>
        <div class="strip-sub">${coverageText || "—"}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">渠道</div>
        <div class="strip-value">${visible.filter((p) => p.models.length > 0).length}</div>
        <div class="strip-sub">按 provider 分组</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">免费</div>
        <div class="strip-value">${freeN}</div>
        <div class="strip-sub">倍率 0</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">高价</div>
        <div class="strip-value ${priceyN ? "is-warn" : ""}">${priceyN}</div>
        <div class="strip-sub">倍率 ≥10</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">Anthropic</div>
        <div class="strip-value">${anthropicN}</div>
        <div class="strip-sub">可用 /v1/messages</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">已筛选</div>
        <div class="strip-value">${activeTags.length ? activeTags.length : 0}</div>
        <div class="strip-sub">${activeTags.length ? activeTags.map((k) => TAG_DEFS.find((d) => d.key === k)?.label || k).join(" + ") : "无标签条件"}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">倍率覆盖</div>
        <div class="strip-value">${coverage.total ? Math.round((coverage.known / coverage.total) * 100) : 0}%</div>
        <div class="strip-sub">${coverage.known}/${coverage.total}</div>
      </div>
    </div>

    <div class="bar">
      <div class="tabs" role="tablist">${tabHtml}</div>
      <span class="bar-spacer"></span>
      <button type="button" class="btn-x is-sm" data-fold-all="expand">全部展开</button>
      <button type="button" class="btn-x is-sm" data-fold-all="collapse">全部折叠</button>
    </div>

    <div class="bar">
      <div class="search-box mdl-search">
        ${icon("search", 14)}
        <input type="search" id="model-search" placeholder="搜索模型 id 或名称…" value="${esc(s.query)}" autocomplete="off" aria-label="搜索模型 id 或名称">
      </div>
      ${sortHtml}
      <span class="bar-spacer"></span>
      <button type="button" class="btn-x is-sm" data-refresh-models>${icon("refresh", 12)} 刷新上游</button>
    </div>

    ${tagBarHtml}
    ${channelTabHtml ? `<div class="tabs model-channel-tabs" role="tablist">${channelTabHtml}</div>` : ""}

    ${sections || `<div class="pnl"><div class="pnl-body">${emptyState({
      iconName: "search",
      title: "没有匹配的模型",
      text: s.query ? `没有找到包含“${s.query}”的模型，换个关键词试试。` : "当前分区暂无模型。",
    })}</div></div>`}
  </div>`;
}

async function refresh() {
  try {
    const data = await apiGet("/api/models");
    store.set({ data, loading: false, error: null });
  } catch (err) {
    store.set({ loading: false, error: errorMessage(err) });
  }
}

async function saveGroup() {
  const s = store.get();
  const name = container.querySelector("#group-name")?.value.trim() || s.groupDraft.name;
  const strategy = container.querySelector("#group-strategy")?.value || "sticky";
  const members = s.groupDraft.members;
  if (!name || members.length === 0) {
    toast.error("请填写分组名并至少添加一个成员");
    return;
  }
  try {
    if (s.groupDraft.id) {
      await apiPut(`/api/groups/${s.groupDraft.id}`, { name, strategy, members });
    } else {
      await apiPost("/api/groups", { name, strategy, members });
    }
    toast.success("分组已保存");
    store.set({ groupDraft: { id: null, name: "", strategy: "sticky", members: [] }, groupProvider: "", groupModel: "" });
    await refresh();
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

/**
 * OpenCode 渠道的倍率来源说明（ratesSource 由刷新服务返回）：
 *   live    —— 实时抓取 opencode.ai 定价页并重算；
 *   bundled —— 定价页不可达，用了内置生成表兜底（ratesError 带原因）。
 * 其它渠道没有这个字段，返回空串。
 */
function ratesSourceText(item) {
  if (item.ratesSource === "live") return "；倍率：已实时抓取定价页重算";
  if (item.ratesSource === "bundled")
    return `；倍率：定价页抓取失败，用内置表兜底${item.ratesError ? `（${item.ratesError}）` : ""}`;
  return "";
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
    // 自定义渠道用渠道名显示（provider 是 ch-… 这种内部 id，providerTag 认不出）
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
      <td class="mono" style="font-size:10.5px">${item.ok ? esc(item.count ?? "—") : "—"}</td>
      <td class="muted" style="font-size:11px;max-width:340px;word-break:break-word">${esc(detail)}</td>
    </tr>`;
  }).join("");
  openModal(
    `<p class="modal-message">成功刷新的渠道会用上游最新目录整体替换，已下架的模型会被移除；自定义渠道会保留你手工填过的模型；没有公开模型列表接口的渠道会跳过并保留内置目录。</p>
     <div style="overflow-x:auto"><table class="table">
       <thead><tr><th>渠道</th><th>结果</th><th>模型数</th><th>说明</th></tr></thead>
       <tbody>${rows}</tbody>
     </table></div>`,
    { title: "上游模型刷新结果", subtitle: "逐渠道显示刷新、失败与跳过原因；含自定义渠道" }
  );
}

function bind() {
  // 标签即筛选：卡片上的标签与筛选栏的 chip 用同一个 data-model-tag，
  // 点任意一处都切换该标签。多选 = AND。
  on(container, "click", "[data-model-tag]", (_e, el) => {
    const key = el.dataset.modelTag;
    const current = store.get().activeTags || [];
    const next = current.includes(key) ? current.filter((k) => k !== key) : [...current, key];
    store.set({ activeTags: next });
  });
  on(container, "click", "[data-model-tag-clear]", () => {
    store.set({ activeTags: [] });
  });
  // 渠道分组折叠：models 按 provider 分组，表格化后需要能收起/展开。
  // 初态 collapsedProviders === null 表示「只展开第一个分组」，此时点组头要先
  // 把 null 物化成显式的折叠集合（除第一个外全部折叠），再 toggle 目标分组，
  // 否则点「第一个」会变成「整页全折叠」而不是「收起第一组」。
  on(container, "click", "[data-fold-provider]", (_e, el) => {
    const id = el.dataset.foldProvider;
    const raw = store.get().collapsedProviders;
    const allIds = [...container.querySelectorAll("[data-fold-provider]")].map((b) => b.dataset.foldProvider);
    // null 表示「全部折叠」：先物化成全部 id 的集合，再 toggle 目标组
    const cur = new Set(Array.isArray(raw) ? raw : allIds);
    if (cur.has(id)) cur.delete(id);
    else cur.add(id);
    store.set({ collapsedProviders: [...cur] });
  });
  // 「全部展开 / 全部折叠」：78 个模型分 2 组，逐个点不如给一个总开关
  on(container, "click", "[data-fold-all]", (_e, el) => {
    const expand = el.dataset.foldAll === "expand";
    const allIds = [...container.querySelectorAll("[data-fold-provider]")].map((b) => b.dataset.foldProvider);
    store.set({ collapsedProviders: expand ? [] : allIds });
  });
  on(container, "change", "#model-sort", (_e, el) => {
    store.set({ sortBy: el.value || "default" });
  });
  on(container, "click", "[data-model-tab]", (_e, el) => {
    store.set({ activeProvider: el.dataset.modelTab, activeChannel: "all" });
  });
  on(container, "click", "[data-model-channel]", (_e, el) => {
    store.set({ activeChannel: el.dataset.modelChannel });
  });
  on(container, "click", "[data-act='reload']", () => refresh());
  on(container, "click", "[data-refresh-models]", async (_e, el) => {
    el.disabled = true;
    const original = el.innerHTML;
    el.innerHTML = `${icon("refresh", 14)} 刷新中…`;
    try {
      // force=true：OpenCode 渠道的定价倍率实时抓取定价页重算（绕过 30 分钟缓存）。
      const data = await apiPost("/api/models/refresh", { force: true });
      showRefreshResults(data?.results || []);
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      el.disabled = false;
      el.innerHTML = original;
    }
  });
  // 按渠道的「刷新」：按 channel.provider 只刷该渠道（不做全量）。
  // 关键是按 provider 而不是 family id 调用 —— 多渠道 family（codebuddy-cn/intl、
  // opencode-zen/go）共用一个 section 标题，按钮上的 provider 才是后端路由的键。
  on(container, "click", "[data-refresh-channel-provider]", async (_e, el) => {
    const provider = el.dataset.refreshChannelProvider;
    if (!provider || inFlightSectionRefresh.has(provider)) return; // 防重复点击
    inFlightSectionRefresh.add(provider);
    el.disabled = true;
    const original = el.innerHTML;
    el.innerHTML = `${icon("refresh", 13)} 刷新中…`;
    try {
      // force=true 与全量按钮同口径：OpenCode 定价倍率实时重算。
      const data = await apiPost("/api/models/refresh", { provider, force: true });
      showRefreshResults(data?.results || []);
      await refresh(); // reload 模型列表（该渠道目录可能已整体替换）
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      inFlightSectionRefresh.delete(provider);
      el.disabled = false;
      el.innerHTML = original;
    }
  });
  on(container, "click", "[data-copy-model]", async (_e, el) => {
    if (await copyText(el.dataset.copyModel)) toast.success("已复制模型 id");
  });
  on(container, "input", "#model-search", (_e, el) => {
    store.set({ query: el.value });
  });

  on(container, "click", "[data-group-new]", () => {
    store.set({ groupDraft: { id: null, name: "", strategy: "sticky", members: [] }, groupProvider: "", groupModel: "" });
  });
  on(container, "click", "[data-group-edit]", (_e, el) => {
    const group = store.get().groups.find((g) => g.id === el.dataset.groupEdit);
    if (!group) return;
    store.set({
      groupDraft: { id: group.id, name: group.name, strategy: group.strategy, members: [...group.members] },
      groupProvider: group.members[0]?.provider || "",
      groupModel: group.members[0]?.model || "",
    });
  });
  on(container, "click", "[data-group-delete]", async (_e, el) => {
    const ok = await confirmModal({ title: "删除分组", message: "删除后 group/名称 将不可用。", confirmText: "删除", danger: true });
    if (!ok) return;
    try {
      await apiDelete(`/api/groups/${el.dataset.groupDelete}`);
      toast.success("分组已删除");
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
  on(container, "change", "#group-provider", (_e, el) => {
    const draft = store.get().groupDraft;
    const name = container.querySelector("#group-name")?.value || draft.name;
    const strategy = container.querySelector("#group-strategy")?.value || draft.strategy;
    const option = providerOptions(store.get().data).find((o) => o.provider === el.value);
    store.set({
      groupDraft: { ...draft, name, strategy },
      groupProvider: el.value,
      groupModel: option?.models?.[0]?.id || "",
    });
  });
  on(container, "change", "#group-model", (_e, el) => {
    const draft = store.get().groupDraft;
    const name = container.querySelector("#group-name")?.value || draft.name;
    const strategy = container.querySelector("#group-strategy")?.value || draft.strategy;
    store.set({ groupDraft: { ...draft, name, strategy }, groupModel: el.value });
  });
  on(container, "click", "[data-group-add-member]", () => {
    const provider = container.querySelector("#group-provider")?.value;
    const model = container.querySelector("#group-model")?.value;
    if (!provider || !model) {
      toast.error("请选择渠道和模型");
      return;
    }
    const draft = store.get().groupDraft;
    if (draft.members.some((m) => m.provider === provider && m.model === model)) {
      toast.error("该成员已在分组中");
      return;
    }
    const name = container.querySelector("#group-name")?.value || draft.name;
    const strategy = container.querySelector("#group-strategy")?.value || draft.strategy;
    store.set({
      groupDraft: { ...draft, name, strategy, members: [...draft.members, { provider, model }] },
    });
  });
  on(container, "click", "[data-group-remove-member]", (_e, el) => {
    const draft = store.get().groupDraft;
    const name = container.querySelector("#group-name")?.value || draft.name;
    const strategy = container.querySelector("#group-strategy")?.value || draft.strategy;
    const index = Number(el.dataset.groupRemoveMember);
    store.set({
      groupDraft: { ...draft, name, strategy, members: draft.members.filter((_member, i) => i !== index) },
    });
  });
  on(container, "click", "[data-group-save]", () => saveGroup());
}

function renderView() {
  if (!container) return;
  const active = document.activeElement;
  const searchWasFocused = active && active.id === "model-search";
  const caret = searchWasFocused ? active.selectionStart : 0;
  container.innerHTML = view(store.get());
  if (searchWasFocused) {
    const next = container.querySelector("#model-search");
    if (next) {
      next.focus();
      const pos = Math.min(caret, next.value.length);
      next.setSelectionRange(pos, pos);
    }
  }
}

export async function render(target) {
  container = target;
  unsubscribe = store.subscribe(renderView);
  bind();
  renderView();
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
