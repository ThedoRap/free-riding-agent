/**
 * 模型分组页（pages-v2，C4 批 3）
 *
 * ── 页面类型：**混合型**（分组列表 + 成员管理 CRUD）
 *   列表：4 格数据带 + 已创建的分组卡片（启用/到期优先开关 + 测试/编辑/删除）
 *   表单：分组名 / 策略 / 成员列表（拖拽+权重） / 渠道+模型选择 / 保存
 *
 * ── 从旧实现逐函数搬（语义不变，只换 store → 本地 state）
 *   providerOptions   L32-50   渠道→模型选项（自定义渠道显示「自定义 · 名字」）
 *   memberWeight      L52-55   权重钳制 1..100
 *   channelLabelOf    L63-68   provider id → 可读名（ch-xxx 不直接显示）
 *   groupRateLabel    L70-74   倍率标签（未公布 → 「倍率未公布」）
 *   memberRows        L76-96   成员行（拖拽手柄 + 序号 + 权重 + 上移/下移/移除）
 *   groupForm         L98-134  表单（含 3 种策略）
 *   groupList         L136-171 已建分组卡片
 *   view              L173-220 4 格数据带 + 操作条 + 表单 + 列表
 *   refresh           L222-233 GET /api/models + GET /api/groups
 *   draftFromForm     L236-250 ★ 把表单值并回草稿（避免丢未 blur 的权重）
 *   saveGroup         L252-274
 *   testGroup         L289-312 ★ 弹层逐渠道测试
 *   bindDragSort      L433-545 ★ 桌面 HTML5 drag + 触屏长按 300ms
 *
 * ── 7 个端点
 *   GET    /api/models                       渠道→模型选项
 *   GET    /api/groups                       分组列表
 *   POST   /api/groups                       新建
 *   PUT    /api/groups/:id                   编辑
 *   DELETE /api/groups/:id                   删除
 *   POST   /api/groups/:id/test              逐渠道测试
 *   PUT    /api/groups/:id/enabled           启用/禁用
 *   PUT    /api/groups/:id/expiry-priority   到期优先
 *
 * ── ★ 历史修复（重写时容易回归）
 *   ① providerOptions 必须在本函数作用域内取（旧 L141 注释：groupForm 里的同名变量
 *      不在此作用域，直接引用会 ReferenceError → store.subscribe 静默吞异常 →
 *      页面永远停在骨架屏「打不开」）
 *   ② draftFromForm 直接读权重输入框（避免改完权重立刻保存时丢失未 blur 的值）
 *   ③ 拖拽监听绑在 container 上（store.set 整体重绘 innerHTML，绑在
 *      .group-member-list 上重绘后监听器还挂在旧节点 → 拖拽毫无反应）
 *   ④ 自定义渠道显示「自定义 · 名字」而不是 ch-xxx
 */

import { apiGet, apiPost, apiPut, apiDelete, errorMessage } from "../core/api.js";
import { esc, copyText } from "../dom.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { openModal, confirmModal } from "../components/modal.js";
import { flagField, requiredMark } from "../ui.js";

const state = {
  data: null,
  groups: [],
  loading: true,
  error: null,
  groupDraft: { id: null, name: "", strategy: "sticky", members: [] },
  groupProvider: "",
  groupModel: "",
  /**
   * 新建表单是否展开（UI-2 C6）。
   *   · 首屏默认收起 —— 19 个分组的老用户每次进页都要先滚过 ~400px 的空表单
   *   · 点「新建分组」→ 展开并把焦点放到名称输入框
   *   · 点「编辑」某一组 → 展开并填好（编辑语义不变，原来就是展开的）
   *   · 一个分组都没有 → 默认展开（首次使用的人需要看到引导）
   */
  formOpen: false,
};

let container = null;
let bindAbort = null;
/** 拖拽监听只绑一次（container 复用） */
let dragBound = false;

// ════════════════════════════════════════════════════════════
// 工具（旧 L32-96 逐字）
// ════════════════════════════════════════════════════════════

export function providerOptions(data) {
  const out = [];
  const seen = new Set();
  for (const family of data?.providers || []) {
    for (const channel of family.channels || []) {
      if (seen.has(channel.provider)) continue;
      seen.add(channel.provider);
      const models = (family.models || [])
        .filter((m) => (m.channels || []).some((c) => c.provider === channel.provider))
        .map((m) => {
          const own = (m.channels || []).find((c) => c.provider === channel.provider);
          return { id: m.id, name: m.name, rateMultiplier: own?.rateMultiplier ?? m.rateMultiplier };
        });
      const isCustom = String(channel.provider || "").startsWith("ch-");
      out.push({ provider: channel.provider, label: isCustom ? `自定义 · ${channel.label || family.label}` : `${family.label} · ${channel.label}`, models });
    }
  }
  return out;
}

function memberWeight(member) {
  const weight = Math.round(Number(member?.weight));
  return Number.isFinite(weight) ? Math.min(100, Math.max(1, weight)) : 1;
}

/**
 * provider id → 可读名。
 * 自定义渠道的 provider 就是 `ch-<hash>`，直接显示对用户毫无意义。
 */
function channelLabelOf(provider, options) {
  const hit = (options || []).find((o) => o.provider === provider);
  if (hit) return hit.label;
  return String(provider || "未知渠道");
}

function groupRateLabel(model) {
  if (model?.rateMultiplier === undefined || model?.rateMultiplier === null || model?.rateMultiplier === "") return "倍率未公布";
  const rate = Number(model.rateMultiplier);
  return Number.isFinite(rate) ? `${rate}x` : "倍率未公布";
}

export function memberRows(members, options) {
  if (members.length === 0) {
    return `<div class="gform__empty">还没有成员，请在下方选择渠道和模型后添加。</div>`;
  }
  return members.map((member, index) => {
    const model = options.find((option) => option.provider === member.provider)?.models.find((item) => item.id === member.model);
    // ★ UI-2 C3：成员行用正文字体（旧版整行等宽，像一段代码）。等宽只留给
    //   模型 id，而且只在显示名与 id 不同时才额外印一遍 —— 否则同一个串写两遍。
    const display = model?.name || member.model;
    const idBit = model?.name && model.name !== member.model ? ` <span class="mono gform__mid">${esc(member.model)}</span>` : "";
    return `<div class="gform__member" draggable="true" data-member-row="${index}">
      <span class="gform__grip" title="长按拖拽排序">⋮⋮</span>
      <span class="gform__idx">#${index + 1}</span>
      <span class="gform__mname">${esc(channelLabelOf(member.provider, options))} / ${esc(display)}${idBit}</span>
      <span class="tag" title="该渠道模型的计费倍率">${esc(groupRateLabel(model))}</span>
      <label class="gform__weight">权重
        <input class="input" type="number" min="1" max="100" step="1" value="${memberWeight(member)}" data-member-weight="${index}" aria-label="成员权重">
      </label>
      <span class="row" style="gap:var(--space-1);flex:0 0 auto">
        <button class="btn btn--sm btn--ghost" type="button" data-member-up="${index}" ${index === 0 ? "disabled" : ""} title="上移">↑</button>
        <button class="btn btn--sm btn--ghost" type="button" data-member-down="${index}" ${index === members.length - 1 ? "disabled" : ""} title="下移">↓</button>
        <button class="btn btn--sm btn--danger" type="button" data-group-remove-member="${index}" title="移除">×</button>
      </span>
    </div>`;
  }).join("");
}

function fieldRow({ label, hint, id, control, required = false }) {
  return `<div class="field-row" data-field="${esc(id || "")}">
    <div class="field-row__label">
      <label class="field-row__text" for="${esc(id || "")}">${esc(label)}${required ? requiredMark() : ""}</label>
      ${hint ? `<span class="field-row__hint">${esc(hint)}</span>` : ""}
    </div>
    <div class="field-row__control">${control}</div>
  </div>`;
}

// ════════════════════════════════════════════════════════════
// 视图
// ════════════════════════════════════════════════════════════

/**
 * 新建 / 编辑表单此刻是否展开（UI-2 C6，纯函数，便于单测）。
 *
 *   编辑中          → 展开（要能改）
 *   用户点了新建     → 展开
 *   一个分组都没有   → 展开（首次使用的人需要看到引导，否则页面只有一个空列表）
 *   其余             → 收起（19 个分组的老用户不该每次进页先滚过一张空表单）
 */
export function formShouldOpen({ editing = false, formOpen = false, groupCount = 0 } = {}) {
  return Boolean(editing) || Boolean(formOpen) || groupCount === 0;
}

function groupForm() {
  // ★ 历史修复 ①：options 必须在本函数作用域内取
  const options = providerOptions(state.data);
  const providerId = state.groupProvider || options[0]?.provider || "";
  const current = options.find((o) => o.provider === providerId);
  const modelId = state.groupModel || current?.models?.[0]?.id || "";
  // ★★ 修复：把「实际渲染出的 provider / model」写回 state。
  //    否则 state.groupProvider 为 "" 时，DOM 显示 options[0] 而 state 不知道，
  //    后续「添加成员」读 DOM 值、draftFromForm 读 state —— 两边不一致。
  if (state.groupProvider !== providerId) state.groupProvider = providerId;
  if (state.groupModel !== modelId) state.groupModel = modelId;
  const editing = Boolean(state.groupDraft.id);
  // UI-2 C6：默认收起；编辑中 / 一个分组都没有 / 用户主动展开 时才渲染表单。
  const open = formShouldOpen({ editing, formOpen: state.formOpen, groupCount: state.groups.length });
  const title = editing ? "编辑分组" : "新建分组";
  const desc = open
    ? "可选择有可用账号的内置渠道或已启用的自定义渠道；已删除的来源会自动从分组移除。"
    : (editing
      ? `正在编辑「${state.groupDraft.name || "未命名"}」`
      : "点右上角「新建分组」展开表单") + "。分组名本身就是调用入口（如 deepseek-v4.1-flash），无需 group/ 前缀。";
  const closeBtn = open && !editing
    ? `<button class="btn btn--sm btn--ghost" type="button" data-group-form-close>收起</button>`
    : "";
  const body = open ? groupFormBody(options, providerId, modelId, current) : "";
  return `<section class="card gform${open ? " is-open" : ""}">
    <header class="card__head">
      <div class="card__titles">
        <div class="card__title">${title}</div>
        <div class="card__desc">${esc(desc)}</div>
      </div>
      <div class="card__actions">
        ${closeBtn}
        <a class="btn btn--sm btn--ghost" href="#/models">${icon("arrowRight", 13)} 返回模型目录</a>
      </div>
    </header>
    ${body}
  </section>`;
}

/**
 * 表单主体（UI-2 C6：紧凑两行）。
 *
 * 抽成独立函数不只是为了短 —— 静态护栏 G5b 要求「视图函数返回单根节点」，
 * 而嵌套三层模板（${open ? `...${fieldRow({control: `...`})}...`}）会让它的
 * 花括号配对判错、报成 4 个顶层节点。拆出来之后每个 return 都是一个根节点。
 */
function groupFormBody(options, providerId, modelId, current) {
  const nameRow = fieldRow({
    label: "分组名",
    id: "group-name",
    required: true,
    control: `<input class="input" id="group-name" type="text" value="${esc(state.groupDraft.name)}" placeholder="glm-5.3" autocomplete="off" aria-label="分组名">`,
  });
  const strategyOpts = [
    ["sticky", "sticky · 会话跟随，按权重选首选"],
    ["round_robin", "round_robin · 顺序轮换，权重决定占比"],
    ["weighted", "weighted · 每次按权重随机"],
  ].map(([value, label]) => `<option value="${value}" ${state.groupDraft.strategy === value ? "selected" : ""}>${label}</option>`).join("");
  const strategyRow = fieldRow({
    label: "策略",
    id: "group-strategy",
    control: `<select class="select" id="group-strategy">${strategyOpts}</select>`,
  });
  const providerOpts = options.map((o) => `<option value="${esc(o.provider)}" ${o.provider === providerId ? "selected" : ""}>${esc(o.label)}</option>`).join("");
  const modelOpts = (current?.models || []).map((m) => `<option value="${esc(m.id)}" ${m.id === modelId ? "selected" : ""}>${esc(m.name)}（${esc(m.id)} · ${esc(groupRateLabel(m))}）</option>`).join("");
  const cancelEditing = state.groupDraft.id
    ? `<button class="btn btn--md btn--ghost" type="button" data-group-new>取消编辑</button>`
    : `<button class="btn btn--md btn--ghost" type="button" data-group-form-close>收起表单</button>`;
  return `<div class="card__body">
      <div class="gform__row">
        ${nameRow}
        ${strategyRow}
      </div>
      <div class="gform__row gform__row--members">
        <div class="field-row">
          <div class="field-row__label">
            <span class="field-row__text">成员顺序与权重</span>
            <span class="field-row__hint">开启到期优先后，严格按账号到期时间选号，失败或耗尽才切换；相同到期时间按成员顺序，不做随机轮转。权重仅在关闭到期优先时生效。</span>
          </div>
          <div class="field-row__control"><div class="group-member-list">${memberRows(state.groupDraft.members, options)}</div></div>
        </div>
      </div>
      <div class="gform__row">
        ${fieldRow({ label: "渠道", id: "group-provider", control: `<select class="select" id="group-provider">${providerOpts}</select>` })}
        ${fieldRow({ label: "模型", id: "group-model", control: `<select class="select" id="group-model">${modelOpts}</select>` })}
        <div class="field-row gform__add">
          <div class="field-row__control"><button class="btn btn--sm btn--ghost" type="button" data-group-add-member>${icon("plus", 13)} 添加成员</button></div>
        </div>
      </div>
      <div class="form-actions">
        <button class="btn btn--md btn--primary" type="button" data-group-save>${icon("check", 14)} 保存分组</button>
        ${cancelEditing}
      </div>
    </div>`;
}

/**
 * 一个成员标签的各个部件（UI-2 C3）。
 *
 * ── 为什么拆成「部件」而不是一句话
 *   审查 P1-1：标签此前用 `.tag` 的**全局等宽字体**渲染（`.tag { font-family: var(--font-mono) }`），
 *   一整颗 `#1 CodeBuddy · CN / deepseek-v4.1-flash` 读起来像代码；而且文案里写的是
 *   **模型 id** 而不是模型显示名。任务书 C3 的原话是「序号 + 渠道显示名 / 模型显示名」，
 *   等宽**只留给模型 id**（显示名与 id 相同就不用等宽）。
 *   所以这里把「渠道显示名 / 模型显示名 / 模型 id / 权重」分开返回，
 *   由调用方决定哪些片段挂等宽类、哪些不挂；`title` 保留完整 provider / model id 原文。
 *
 * @returns {{index, channel, display, id, showId, weightText, title}}
 *   display  模型显示名（元数据取不到时退回 id）
 *   showId   显示名 ≠ id —— 只有这时才需要把 id 用等宽补一遍（与表单成员行同一规则）
 */
export function memberTagParts(member, index, options) {
  const model = (options || [])
    .find((option) => option.provider === member.provider)
    ?.models?.find((item) => item.id === member.model);
  const display = String(model?.name || member.model || "");
  const weight = memberWeight(member);
  return {
    index: index + 1,
    channel: channelLabelOf(member.provider, options),
    display,
    id: String(member.model || ""),
    showId: display !== String(member.model || ""),
    weightText: weight !== 1 ? `×${weight}` : "",
    title: `${member.provider} / ${member.model}`,
  };
}

/**
 * 一个成员标签的纯文本（UI-2 C3）。
 *
 * 格式：`#1 CodeBuddy · CN / deepseek-v4.1-flash ×2`
 *   · 权重等于 1 时不显示 `×1` —— 那是默认值，19 个分组几乎每条都带一个
 *     「×1」，把真正非默认的权重淹没了。
 *   · 模型段用**显示名**（取不到才退回 id）；id 本身的等宽呈现由
 *     `memberTagParts` 的 `showId` 决定，见 groupList 的渲染。
 */
export function memberTagText(member, index, options) {
  const parts = memberTagParts(member, index, options);
  return `#${parts.index} ${parts.channel} / ${parts.display}${parts.weightText ? ` ${parts.weightText}` : ""}`;
}

/**
 * 一个成员标签的 HTML（UI-2 C3 / 审查 P1-1）。
 *
 * ── 为什么必须是一个独立可测的函数
 *   字体这件事在源码里「看起来对」是没用的（审查正是用 computed style 抓到
 *   `.tag` 的等宽覆盖）。所以把「用哪个类」抽出来，测试能直接断言：
 *   标签不带 `.tag`、带 `.gcard__member`，且只有真需要照抄的 id 才带 `.mono` 那一族。
 *
 * 类约定（样式在 app.css 组件 23）：
 *   .gcard__member      容器：**正文字体**（显式 font-family，不继承 .tag 的等宽）
 *   .gcard__member-idx  序号
 *   .gcard__member-name 渠道显示名 / 模型显示名
 *   .gcard__member-mid  模型 id（等宽）—— 只有显示名 ≠ id 时才出现
 *   .gcard__member-w    权重（非 1 才出现）
 */
export function memberTagHtml(member, index, options) {
  const p = memberTagParts(member, index, options);
  return `<span class="gcard__member" title="${esc(p.title)}"><span class="gcard__member-idx">#${p.index}</span> <span class="gcard__member-name">${esc(p.channel)} / ${esc(p.display)}</span>${p.showId ? ` <span class="gcard__member-mid">${esc(p.id)}</span>` : ""}${p.weightText ? ` <span class="gcard__member-w">${esc(p.weightText)}</span>` : ""}</span>`;
}

function groupList() {
  // ★ 历史修复 ①：这份 options 必须在本函数里取（不能引用 groupForm 的同名变量）
  const options = providerOptions(state.data);
  if (state.groups.length === 0) {
    return `<section class="card"><div class="card__body">
      <div class="empty">
        <div class="empty__icon" aria-hidden="true">${icon("layers", 22)}</div>
        <div class="empty__title">还没有手动分组</div>
        <div class="empty__text">示例：把 CodeBuddy CN 的 glm-5.3 和 ZCode Z.AI 的 GLM-5.3 放进同一个分组，对外直接用 glm-5.3 这个模型名调用。</div>
      </div>
    </div></section>`;
  }
  return `<section class="card">
    <header class="card__head">
      <div class="card__titles">
        <div class="card__title">已创建的分组（${state.groups.length}）</div>
        <div class="card__desc">分组名本身就是调用入口（如 <code>deepseek-v4.1-flash</code>），无需 <code>group/</code> 前缀。禁用的分组对聊天接口不可见。</div>
      </div>
    </header>
    <div class="card__body">
      <div class="glist">${state.groups.map((group) => {
        const off = group.enabled === false;
        // ★ UI-2 C1：两列不换行 —— 左列内容（min-width:0，可截断），右列操作固定
        //   最小宽度。所有卡片的开关 / 按钮落在同一个 x 位置。
        return `<div class="gcard${off ? " is-off" : ""}" data-group-card="${esc(group.id)}">
          <div class="gcard__main">
            <div class="gcard__title">
              ${off ? '<span class="gcard__dot" title="已禁用：聊天接口不可调用"></span>' : ""}
              <span class="gcard__name">${esc(group.name)}</span>
              <button class="gcard__copy btn btn--sm btn--ghost" type="button" data-copy-group="${esc(group.name)}" title="复制分组名" aria-label="复制分组名 ${esc(group.name)}">${icon("copy", 13)}</button>
              <span class="tag">${esc(group.strategy === "round_robin" ? "轮询" : group.strategy === "weighted" ? "权重随机" : "粘性")}</span>
              <span class="tag">${group.members.length} 个成员</span>
              ${off ? `<span class="badge is-quiet">已禁用</span>` : ""}
            </div>
            <div class="gcard__members">
              ${group.members.map((m, index) => memberTagHtml(m, index, options)).join("")}
            </div>
          </div>
          <div class="gcard__side">
            <label class="gcard__switch" title="优先消耗快到期的积分；关闭后只按策略与权重选择">
              <span class="gcard__switch-k">到期优先</span>
              <span class="switch">
                <input type="checkbox" data-group-expiry-priority="${esc(group.id)}" ${group.expiryPriority === false ? "" : "checked"} aria-label="到期优先">
                <span class="switch__track"></span>
              </span>
            </label>
            <label class="gcard__switch" title="${off ? "已禁用：聊天接口不可调用" : "已启用"}">
              <span class="gcard__switch-k">启用</span>
              <span class="switch">
                <input type="checkbox" data-group-toggle="${esc(group.id)}" ${off ? "" : "checked"} aria-label="启用分组">
                <span class="switch__track"></span>
              </span>
            </label>
            <span class="gcard__btns">
              <button class="btn btn--sm btn--ghost" type="button" data-group-test="${esc(group.id)}">${icon("activity", 13)} 测试</button>
              <button class="btn btn--sm btn--ghost" type="button" data-group-edit="${esc(group.id)}">编辑</button>
              <button class="btn btn--sm btn--danger" type="button" data-group-delete="${esc(group.id)}">删除</button>
            </span>
          </div>
        </div>`;
      }).join("")}</div>
    </div>
  </section>`;
}

function view() {
  if (state.loading && !state.data) {
    return `<div class="page"><div class="card"><div class="card__body">${[0, 1, 2, 3].map(() => `<div class="sk-row"><div class="sk sk--circle"></div><div class="sk sk--line"></div></div>`).join("")}</div></div></div>`;
  }
  if (state.error && !state.data) {
    return `<div class="page">
      <div class="error">
        <div class="error__title">分组数据加载失败</div>
        <div class="error__text">${esc(state.error)}</div>
        <button class="btn btn--md btn--primary" type="button" data-act="reload">${icon("refresh", 14)} 重试</button>
      </div>
    </div>`;
  }
  const options = providerOptions(state.data);
  const cell = (label, value, sub, tone = "") => `<div class="strip__cell">
    <div class="strip__label">${esc(label)}</div>
    <div class="strip__value ${tone}">${value}</div>
    <div class="strip__sub">${esc(sub)}</div>
  </div>`;
  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">分组</h1>
      <p class="page-head__desc">手动汇聚跨渠道模型，用一个分组名对外调用</p>
    </div>
    <div class="page-head__actions">
      <button class="btn btn--md btn--primary" type="button" data-group-new>${icon("plus", 12)} 新建分组</button>
    </div>
  </header>

  <div class="strip">
    ${cell("分组", String(state.groups.length), "个手动创建的分组", "is-primary")}
    ${cell("启用", String(state.groups.filter((g) => g.enabled !== false).length), `已禁用 ${state.groups.filter((g) => g.enabled === false).length} 个`, "strip__value--secondary")}
    ${cell("成员", String(state.groups.reduce((n, g) => n + (g.members?.length || 0), 0)), "条成员记录", "strip__value--secondary")}
    ${cell("可选来源", String(options.length), "个有账号的渠道", "strip__value--secondary")}
  </div>

  ${groupForm()}
  ${groupList()}
</div>`;
}

function paint() {
  if (container) container.innerHTML = view();
}

/** 把焦点放进新建表单的名称输入框（UI-2 C6）。框不存在时什么都不做（收起态）。 */
function focusNameInput() {
  const el = container?.querySelector("#group-name");
  if (!el) return;
  try {
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "center", behavior: "smooth" });
  } catch {
    el.focus();
  }
}

// ════════════════════════════════════════════════════════════
// 数据
// ════════════════════════════════════════════════════════════

async function load() {
  try {
    const [data, groupsData] = await Promise.all([apiGet("/api/models"), apiGet("/api/groups")]);
    state.data = data;
    state.groups = groupsData?.groups || [];
    state.loading = false;
    state.error = null;
  } catch (err) {
    state.loading = false;
    state.error = errorMessage(err);
    toast.error(errorMessage(err));
  }
}

/**
 * ★ 历史修复 ②：把当前表单里的名称/策略/权重并回草稿。
 * 直接读取权重输入框，避免用户改完权重立刻点保存/排序时丢失未 blur 的值。
 */
function draftFromForm() {
  const draft = state.groupDraft;
  const members = draft.members.map((member, index) => {
    const input = container?.querySelector(`[data-member-weight="${index}"]`);
    const weight = Math.min(100, Math.max(1, Math.round(Number(input?.value)) || memberWeight(member)));
    return { ...member, weight };
  });
  return {
    ...draft,
    name: container?.querySelector("#group-name")?.value ?? draft.name,
    strategy: container?.querySelector("#group-strategy")?.value || draft.strategy,
    members,
  };
}

/**
 * 保存分组。
 *
 * ★ 2026-11-21：加 in-flight 保护。
 *   原来没有：新建分组时双击「保存分组」会 POST 两次 → 两个同名分组先后入库、
 *   两条成功 toast，用户得手动删一个（审查实测）。POST 不是幂等创建。
 */
let savingGroup = false;
async function saveGroup() {
  if (savingGroup) return;
  const draft = draftFromForm();
  const name = draft.name.trim();
  const strategy = draft.strategy;
  const members = draft.members;
  if (!name || members.length === 0) {
    /**
     * ★ 2026-11-23：分两种错说清楚，并把人送到出错的地方。
     *   原来两种情况共用一句「请填写分组名并至少添加一个成员」——
     *   名字已填、只是没加成员时，用户会反复检查那个填好的名字框。
     */
    if (!name) {
      toast.error("请填写分组名");
      flagField("#group-name");
    } else {
      toast.error("请先添加至少一个成员（选好渠道和模型后点「添加成员」）");
      flagField("#group-provider");
    }
    return;
  }
  savingGroup = true;
  const saveBtn = container?.querySelector("[data-group-save]");
  if (saveBtn) saveBtn.disabled = true;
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
    // 新建成功后收起表单（保存的落点回到列表）；一个分组都没有时才保持展开
    state.formOpen = false;
    await load();
    paint();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    savingGroup = false;
    // 失败路径没重绘，要手动恢复按钮（成功路径 paint() 已重建）
    const stillThere = container?.querySelector("[data-group-save]");
    if (stillThere) stillThere.disabled = false;
  }
}

/**
 * 测试结果的一行（UI-2 C8）。
 *
 * 语义色：成功绿 / 失败红（原来的 pill 只是中性灰）；耗时走 `.num`（tabular-nums，
 * 一列数字上下对齐才看得出谁慢）；模型 id 才用等宽。
 */
function testResultRow(result) {
  const tone = result.ok ? "pill-healthy" : "pill-unreachable";
  return `<tr>
    <td><span class="num">#${Number(result.order) + 1}</span></td>
    <td><span class="test-row__model">${esc(result.provider)} / <span class="mono">${esc(result.model)}</span></span></td>
    <td class="num">×${esc(result.weight ?? 1)}</td>
    <td class="mono tiny">${result.accountId ? esc(String(result.accountId).slice(0, 12)) : (result.label ? "" : "—")}${result.label ? `<div class="muted">${esc(result.label)}</div>` : ""}</td>
    <td><span class="pill ${tone}"><span class="test-row__dot" aria-hidden="true"></span>${esc(result.status)}</span></td>
    <td class="num tiny">${result.latencyMs != null ? `${esc(result.latencyMs)} ms` : "—"}</td>
    <td class="tiny" style="max-width:220px;word-break:break-word">${esc(result.error || "")}</td>
  </tr>`;
}

/**
 * 测试分组：逐渠道发一次 max_tokens=1 的请求。
 *
 * ★ 2026-11-21：加防重入。
 *   原来连点会开多个测试弹层、并发发多轮请求（审查实测）。
 *   本页其它写操作都有 in-flight 保护，这条漏了。
 */
let testingGroupId = null;
async function testGroup(id) {
  if (testingGroupId) return;   // 已有一个测试在跑，忽略重复点击
  const group = state.groups.find((item) => item.id === id);
  if (!group) {
    toast.error("分组不存在");
    return;
  }
  /**
   * ★ 2026-11-23：先开弹层、再上锁。
   *   原来 `testingGroupId = id` 写在 openModal 之前 —— 万一 openModal 抛错
   *   （容器不存在、HTML 拼接炸掉），锁永远不释放，本页「测试分组」从此
   *   静默失效（点了什么都不发生，连报错都没有）。现在锁只覆盖真正的请求区间。
   */
  const modal = openModal(
    `<p class="tiny muted">正在测试 ${group.members.length} 个渠道，每个渠道发送一次 max_tokens=1 的请求…</p>`,
    { title: `测试分组 · ${group.name}`, subtitle: "逐渠道检查可达性与鉴权" }
  );
  testingGroupId = id;
  const body = modal.overlay.querySelector(".modal-body");
  try {
    const data = await apiPost(`/api/groups/${id}/test`, {});
    const results = data?.results || [];
    const okCount = results.filter((item) => item.ok).length;
    body.innerHTML = `<div class="row" style="gap:var(--space-3)"><span class="tiny">成功 ${okCount} / ${results.length}</span><span class="tiny muted">测试时间 ${esc(String(data?.testedAt || "").slice(11, 19))}</span></div>
      <div class="dt-wrap" style="margin-top:var(--space-3)"><table class="dt">
        <thead><tr><th>顺序</th><th>渠道 / 模型</th><th>权重</th><th>账号</th><th>状态</th><th>耗时</th><th>错误</th></tr></thead>
        <tbody>${results.map(testResultRow).join("")}</tbody>
      </table></div>`;
  } catch (err) {
    body.innerHTML = `<p class="tiny" style="color:var(--color-danger)">${esc(errorMessage(err))}</p>`;
  } finally {
    // 无论成败都要放行下一次测试（否则一次失败后按钮永久失效）
    testingGroupId = null;
  }
}

// ════════════════════════════════════════════════════════════
// 拖拽排序（旧 L433-545）—— ★ 历史修复 ③：监听绑在 container（整体重绘后仍生效）
// ════════════════════════════════════════════════════════════

function bindDragSort(sig) {
  if (!container || dragBound) return;
  dragBound = true;

  const list = () => container.querySelector(".group-member-list");
  const rows = () => (list() ? [...list().querySelectorAll("[data-member-row]")] : []);
  const rowOf = (target) => (target && target.closest ? target.closest("[data-member-row]") : null);
  const move = (from, to) => {
    const draft = draftFromForm();
    if (from === to || from < 0 || to < 0 || from >= draft.members.length || to >= draft.members.length) return;
    const members = [...draft.members];
    const [picked] = members.splice(from, 1);
    members.splice(to, 0, picked);
    state.groupDraft = { ...draft, members };
    paint();
  };

  // 桌面端：HTML5 drag
  let dragIndex = -1;
  container.addEventListener("dragstart", (e) => {
    const row = rowOf(e.target);
    if (!row) return;
    dragIndex = Number(row.dataset.memberRow);
    row.classList.add("dragging");
    try { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", String(dragIndex)); } catch { /* 忽略 */ }
  }, sig);
  container.addEventListener("dragover", (e) => {
    const row = rowOf(e.target);
    if (!row || dragIndex < 0) return;
    e.preventDefault();
    const to = Number(row.dataset.memberRow);
    if (to !== dragIndex) {
      rows().forEach((r) => r.classList.remove("drag-over"));
      row.classList.add("drag-over");
    }
  }, sig);
  container.addEventListener("drop", (e) => {
    const row = rowOf(e.target);
    if (!row && dragIndex < 0) return;
    e.preventDefault();
    if (row && dragIndex >= 0) move(dragIndex, Number(row.dataset.memberRow));
    dragIndex = -1;
    rows().forEach((r) => r.classList.remove("drag-over", "dragging"));
  }, sig);
  container.addEventListener("dragend", () => {
    dragIndex = -1;
    rows().forEach((r) => r.classList.remove("drag-over", "dragging"));
  }, sig);

  // 触屏端：长按 300ms 启动，跟随手指，松手落位
  let touch = null;
  container.addEventListener("touchstart", (e) => {
    const row = rowOf(e.target);
    if (!row) return;
    if (e.target.closest("input,button,label,select")) return;
    const t = e.touches[0];
    touch = {
      index: Number(row.dataset.memberRow), row, startY: t.clientY, started: false, overIndex: null,
      timer: setTimeout(() => {
        if (!touch) return;
        touch.started = true;
        touch.row.classList.add("dragging");
        if (navigator.vibrate) navigator.vibrate(30);
      }, 300),
    };
  }, { passive: true, ...sig });
  container.addEventListener("touchmove", (e) => {
    if (!touch) return;
    const t = e.touches[0];
    if (!touch.started) {
      if (Math.abs(t.clientY - touch.startY) > 10) { clearTimeout(touch.timer); touch = null; }
      return;
    }
    e.preventDefault();
    const over = document.elementFromPoint(t.clientX, t.clientY);
    const row = rowOf(over);
    rows().forEach((r) => r.classList.remove("drag-over"));
    if (row && row !== touch.row) row.classList.add("drag-over");
    touch.overIndex = row ? Number(row.dataset.memberRow) : null;
  }, { passive: false, ...sig });
  const finishTouch = () => {
    if (!touch) return;
    clearTimeout(touch.timer);
    if (touch.started && touch.overIndex != null) move(touch.index, touch.overIndex);
    rows().forEach((r) => r.classList.remove("drag-over", "dragging"));
    touch = null;
  };
  container.addEventListener("touchend", finishTouch, { passive: true, ...sig });
  container.addEventListener("touchcancel", finishTouch, { passive: true, ...sig });
}

// ════════════════════════════════════════════════════════════
// 生命周期
// ════════════════════════════════════════════════════════════

export const meta = {
  title: "分组",
  subtitle: "手动汇聚跨渠道模型，用一个分组名对外调用",
  eyebrow: "GROUPS",
};

export async function render(target) {
  container = target;
  state.loading = true;
  state.error = null;
  // ★ UI-2 C6：每次进页都从收起态开始（老用户 19 个分组，不需要先滚过一个空表单）
  state.formOpen = false;
  state.groupDraft = { id: null, name: "", strategy: "sticky", members: [] };
  // 每次 render 重置拖拽绑定标记（bindAbort 已清掉旧监听）
  dragBound = false;
  paint();

  bindAbort?.abort();
  bindAbort = new AbortController();
  const sig = { signal: bindAbort.signal };

  target.addEventListener("click", async (e) => {
    const el = e.target.closest(
      "[data-act], [data-group-new], [data-group-edit], [data-group-delete], [data-group-test], " +
      "[data-group-add-member], [data-group-remove-member], [data-member-up], [data-member-down], [data-group-save], " +
      "[data-group-form-close], [data-copy-group]"
    );
    if (!el) return;

    if (el.dataset.act === "reload") { await load(); paint(); return; }
    if (el.dataset.groupNew !== undefined) {
      // 同一个 data-group-new 有两个入口：页头「新建分组」与编辑态的「取消编辑」。
      // 取消编辑时表单本来就该收起，所以按「刚才是不是在编辑」决定 formOpen。
      const wasEditing = Boolean(state.groupDraft.id);
      state.groupDraft = { id: null, name: "", strategy: "sticky", members: [] };
      state.groupProvider = "";
      state.groupModel = "";
      // ★ UI-2 C6：点「新建分组」→ 展开表单并把焦点放进名称输入框
      //   （用户不用再滚动 + 找框；这也是「新建」这个动作的自然落点）。
      state.formOpen = !wasEditing;
      paint();
      if (!wasEditing) focusNameInput();
      return;
    }
    // ★ UI-2 C6：收起表单（只在「新建」态出现；编辑态用「取消编辑」）
    if (el.dataset.groupFormClose !== undefined) {
      state.formOpen = false;
      state.groupDraft = { id: null, name: "", strategy: "sticky", members: [] };
      paint();
      return;
    }
    // ★ UI-2 C4：复制分组名（分组名就是调用时用的模型名，用户要贴到别处）
    if (el.dataset.copyGroup !== undefined) {
      if (await copyText(el.dataset.copyGroup)) toast.success("已复制分组名");
      else toast.error("复制失败：浏览器拒绝了剪贴板访问");
      return;
    }
    if (el.dataset.groupEdit) {
      const group = state.groups.find((g) => g.id === el.dataset.groupEdit);
      if (!group) return;
      state.groupDraft = { id: group.id, name: group.name, strategy: group.strategy, members: [...group.members] };
      state.groupProvider = group.members[0]?.provider || "";
      state.groupModel = group.members[0]?.model || "";
      state.formOpen = true;
      paint();
      return;
    }
    if (el.dataset.groupDelete) {
      const ok = await confirmModal({ title: "删除分组", message: "删除后该分组名将不可再调用。", confirmText: "删除", danger: true });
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
    if (el.dataset.groupTest) { await testGroup(el.dataset.groupTest); return; }
    if (el.dataset.groupAddMember !== undefined) {
      // ★ 以 DOM 为准同步 state（paint 可能已改过 select 的选中项）
      const provider = container.querySelector("#group-provider")?.value;
      const model = container.querySelector("#group-model")?.value;
      state.groupProvider = provider || state.groupProvider;
      state.groupModel = model || state.groupModel;
      if (!provider || !model) { toast.error("请选择渠道和模型"); flagField("#group-provider"); return; }
      const draft = draftFromForm();
      if (draft.members.some((m) => m.provider === provider && m.model === model)) {
        toast.error("该成员已在分组中");
        return;
      }
      state.groupDraft = { ...draft, members: [...draft.members, { provider, model, weight: 1 }] };
      paint();
      return;
    }
    if (el.dataset.groupRemoveMember) {
      const draft = draftFromForm();
      const index = Number(el.dataset.groupRemoveMember);
      state.groupDraft = { ...draft, members: draft.members.filter((_m, i) => i !== index) };
      paint();
      return;
    }
    if (el.dataset.memberUp) {
      const draft = draftFromForm();
      const index = Number(el.dataset.memberUp);
      if (index <= 0 || index >= draft.members.length) return;
      const members = [...draft.members];
      [members[index - 1], members[index]] = [members[index], members[index - 1]];
      state.groupDraft = { ...draft, members };
      paint();
      return;
    }
    if (el.dataset.memberDown) {
      const draft = draftFromForm();
      const index = Number(el.dataset.memberDown);
      if (index < 0 || index >= draft.members.length - 1) return;
      const members = [...draft.members];
      [members[index + 1], members[index]] = [members[index], members[index + 1]];
      state.groupDraft = { ...draft, members };
      paint();
      return;
    }
    if (el.dataset.groupSave !== undefined) { await saveGroup(); return; }
  }, sig);

  /**
   * 分组名回车 = 保存分组。
   * ★ 2026-11-23：这是本页唯一的必填文本框，也是表单的「自然终点」。
   *   用户填完名字回车（而不是挪去点「保存分组」）是标准预期。
   */
  target.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter") return;
    if (e.target?.id !== "group-name") return;
    e.preventDefault();
    await saveGroup();
  }, sig);

  target.addEventListener("change", async (e) => {
    if (e.target.dataset.groupToggle) {
      const el = e.target;
      try {
        await apiPut(`/api/groups/${el.dataset.groupToggle}/enabled`, { enabled: el.checked });
        toast.success(el.checked ? "分组已启用" : "分组已禁用（聊天接口不可调用）");
        await load();
        paint();
      } catch (err) {
        toast.error(errorMessage(err));
        el.checked = !el.checked;
      }
      return;
    }
    if (e.target.dataset.groupExpiryPriority) {
      const el = e.target;
      try {
        await apiPut(`/api/groups/${el.dataset.groupExpiryPriority}/expiry-priority`, { enabled: el.checked });
        toast.success(el.checked ? "已启用到期优先" : "已关闭到期优先（按策略与权重）");
        await load();
        paint();
      } catch (err) {
        toast.error(errorMessage(err));
        el.checked = !el.checked;
      }
      return;
    }
    if (e.target.id === "group-provider") {
      const draft = draftFromForm();
      const option = providerOptions(state.data).find((o) => o.provider === e.target.value);
      state.groupDraft = draft;
      state.groupProvider = e.target.value;
      state.groupModel = option?.models?.[0]?.id || "";
      paint();
      return;
    }
    if (e.target.id === "group-model") {
      state.groupDraft = draftFromForm();
      state.groupModel = e.target.value;
      paint();
      return;
    }
    if (e.target.dataset.memberWeight !== undefined) {
      const draft = draftFromForm();
      const index = Number(e.target.dataset.memberWeight);
      const weight = Math.min(100, Math.max(1, Math.round(Number(e.target.value)) || 1));
      state.groupDraft = { ...draft, members: draft.members.map((m, i) => (i === index ? { ...m, weight } : m)) };
      paint();
      return;
    }
  }, sig);

  await load();
  paint();
  bindDragSort(sig);
}

export function destroy() {
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  dragBound = false;
  container = null;
}
