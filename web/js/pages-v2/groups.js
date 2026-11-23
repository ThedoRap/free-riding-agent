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
import { esc } from "../dom.js";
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
    return `<div class="tiny muted">还没有成员，请在下方选择渠道和模型后添加。</div>`;
  }
  return members.map((member, index) => {
    const model = options.find((option) => option.provider === member.provider)?.models.find((item) => item.id === member.model);
    return `<div class="row" draggable="true" data-member-row="${index}" style="gap:var(--space-2);align-items:center;padding:var(--space-2) 0;border-bottom:1px solid var(--color-line-subtle)">
      <span class="tiny muted" style="cursor:grab" title="长按拖拽排序">⋮⋮</span>
      <span class="tiny muted mono">${index + 1}</span>
      <span class="field-row__text" style="flex:1 1 auto;min-width:0">${esc(channelLabelOf(member.provider, options))} / <span class="mono">${esc(member.model)}</span> <span class="tag" title="该渠道模型的计费倍率">${esc(groupRateLabel(model))}</span></span>
      <label class="tiny muted" style="display:inline-flex;align-items:center;gap:var(--space-1);flex:0 0 auto">权重
        <input class="input" type="number" min="1" max="100" step="1" value="${memberWeight(member)}" data-member-weight="${index}" aria-label="成员权重" style="width:70px">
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
  return `<section class="card">
    <header class="card__head">
      <div class="card__titles">
        <div class="card__title">手动汇聚分组</div>
        <div class="card__desc">可选择有可用账号的内置渠道或已启用的自定义渠道；已删除的来源会自动从分组移除。</div>
      </div>
      <div class="card__actions">
        <a class="btn btn--sm btn--ghost" href="#/models">${icon("arrowRight", 13)} 返回模型目录</a>
      </div>
    </header>
    <div class="card__body">
      <p class="tiny muted" style="margin-bottom:var(--space-3)">步骤：填分组名 → 选择渠道和模型 → 点「添加成员」→ 调整顺序/权重 → 保存分组。</p>
      <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(220px,1fr))">
        ${fieldRow({ label: "分组名", id: "group-name", required: true, control: `<input class="input" id="group-name" type="text" value="${esc(state.groupDraft.name)}" placeholder="glm-5.3" autocomplete="off" aria-label="分组名">` })}
        ${fieldRow({ label: "策略", id: "group-strategy", control: `<select class="select" id="group-strategy">
          <option value="sticky" ${state.groupDraft.strategy === "sticky" ? "selected" : ""}>sticky · 会话跟随，按权重选首选</option>
          <option value="round_robin" ${state.groupDraft.strategy === "round_robin" ? "selected" : ""}>round_robin · 顺序轮换，权重决定占比</option>
          <option value="weighted" ${state.groupDraft.strategy === "weighted" ? "selected" : ""}>weighted · 每次按权重随机</option>
        </select>` })}
      </div>
      <div class="field-row">
        <div class="field-row__label">
          <span class="field-row__text">成员顺序与权重</span>
          <span class="field-row__hint">开启到期优先后，严格按账号到期时间选号，失败或耗尽才切换；相同到期时间按成员顺序，不做随机轮转。权重仅在关闭到期优先时生效。</span>
        </div>
        <div class="field-row__control"><div class="group-member-list">${memberRows(state.groupDraft.members, options)}</div></div>
      </div>
      <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(200px,1fr))">
        ${fieldRow({ label: "渠道", id: "group-provider", control: `<select class="select" id="group-provider">${options.map((o) => `<option value="${esc(o.provider)}" ${o.provider === providerId ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select>` })}
        ${fieldRow({ label: "模型", id: "group-model", control: `<select class="select" id="group-model">${(current?.models || []).map((m) => `<option value="${esc(m.id)}" ${m.id === modelId ? "selected" : ""}>${esc(m.name)}（${esc(m.id)} · ${esc(groupRateLabel(m))}）</option>`).join("")}</select>` })}
        <div class="field-row">
          <div class="field-row__label"><span class="field-row__text">&nbsp;</span></div>
          <div class="field-row__control"><button class="btn btn--sm btn--ghost" type="button" data-group-add-member>${icon("plus", 13)} 添加成员</button></div>
        </div>
      </div>
      <div class="form-actions">
        <button class="btn btn--md btn--primary" type="button" data-group-save>${icon("check", 14)} 保存分组</button>
        ${state.groupDraft.id ? `<button class="btn btn--md btn--ghost" type="button" data-group-new>取消编辑</button>` : ""}
      </div>
    </div>
  </section>`;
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
      <div class="credit-block" style="gap:var(--space-2)">${state.groups.map((group) => `<div class="card" style="padding:var(--space-3)${group.enabled === false ? ";opacity:.55" : ""}" data-group-card="${esc(group.id)}">
        <div class="row" style="justify-content:space-between;align-items:flex-start;gap:var(--space-3);flex-wrap:wrap">
          <div style="min-width:0">
            <div class="row" style="gap:var(--space-2);flex-wrap:wrap;align-items:center">
              <span class="field-row__text">${esc(group.name)}</span>
              <span class="tag">${esc(group.strategy === "round_robin" ? "轮询" : group.strategy === "weighted" ? "权重随机" : "粘性")}</span>
              <span class="tag">${group.members.length} 个成员</span>
              ${group.enabled === false ? `<span class="badge">已禁用</span>` : ""}
            </div>
            <div class="row" style="gap:var(--space-1);flex-wrap:wrap;margin-top:var(--space-1)">
              ${group.members.map((m, index) => `<span class="tag">#${index + 1} ${esc(channelLabelOf(m.provider, options))} / ${esc(m.model)} ×${memberWeight(m)}</span>`).join("")}
            </div>
          </div>
          <div class="row" style="gap:var(--space-2);flex:0 0 auto;align-items:center">
            <label class="switch" title="优先消耗快到期的积分；关闭后只按策略与权重选择">
              <input type="checkbox" data-group-expiry-priority="${esc(group.id)}" ${group.expiryPriority === false ? "" : "checked"}>
              <span class="switch__track"></span>
            </label><span class="tiny muted">到期优先</span>
            <label class="switch" title="${group.enabled === false ? "已禁用：聊天接口不可调用" : "已启用"}">
              <input type="checkbox" data-group-toggle="${esc(group.id)}" ${group.enabled === false ? "" : "checked"}>
              <span class="switch__track"></span>
            </label>
            <button class="btn btn--sm btn--ghost" type="button" data-group-test="${esc(group.id)}">${icon("activity", 13)} 测试</button>
            <button class="btn btn--sm btn--ghost" type="button" data-group-edit="${esc(group.id)}">编辑</button>
            <button class="btn btn--sm btn--danger" type="button" data-group-delete="${esc(group.id)}">删除</button>
          </div>
        </div>
      </div>`).join("")}</div>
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
    ${cell("分组", String(state.groups.length), "手动汇聚", "is-primary")}
    ${cell("启用", String(state.groups.filter((g) => g.enabled !== false).length), `已禁用 ${state.groups.filter((g) => g.enabled === false).length}`, "strip__value--secondary")}
    ${cell("成员", String(state.groups.reduce((n, g) => n + (g.members?.length || 0), 0)), "跨渠道条目", "strip__value--secondary")}
    ${cell("可选来源", String(options.length), "有可用账号的渠道", "strip__value--secondary")}
  </div>

  ${groupForm()}
  ${groupList()}
</div>`;
}

function paint() {
  if (container) container.innerHTML = view();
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

function testResultRow(result) {
  const tone = result.ok ? "pill-healthy" : "pill-unreachable";
  return `<tr>
    <td>#${Number(result.order) + 1}</td>
    <td><span class="mono tiny">${esc(result.provider)}/${esc(result.model)}</span></td>
    <td>×${esc(result.weight ?? 1)}</td>
    <td class="mono tiny">${result.accountId ? esc(String(result.accountId).slice(0, 12)) : (result.label ? "" : "—")}${result.label ? `<div class="muted">${esc(result.label)}</div>` : ""}</td>
    <td><span class="pill ${tone}">${esc(result.status)}</span></td>
    <td class="mono tiny">${result.latencyMs != null ? `${esc(result.latencyMs)} ms` : "—"}</td>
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
  // 每次 render 重置拖拽绑定标记（bindAbort 已清掉旧监听）
  dragBound = false;
  paint();

  bindAbort?.abort();
  bindAbort = new AbortController();
  const sig = { signal: bindAbort.signal };

  target.addEventListener("click", async (e) => {
    const el = e.target.closest(
      "[data-act], [data-group-new], [data-group-edit], [data-group-delete], [data-group-test], " +
      "[data-group-add-member], [data-group-remove-member], [data-member-up], [data-member-down], [data-group-save]"
    );
    if (!el) return;

    if (el.dataset.act === "reload") { await load(); paint(); return; }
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
