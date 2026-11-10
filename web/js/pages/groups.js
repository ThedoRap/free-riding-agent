import { errorFrameHtml } from "../frame.js";
import { esc, on } from "../dom.js";
import { apiGet, apiPost, apiPut, apiDelete } from "../api.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { createStore } from "../store.js";
import { openModal, confirmModal } from "../components/modal.js";
import { emptyState, loadingBlock, errorMessage } from "../ui.js";

/**
 * 模型分组（#/groups）：只做手动汇聚。
 * 同名多渠道模型默认独立；这里手动添加成员后才产生可调用的分组名。
 */

const store = createStore({
  data: null,
  groups: [],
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
 * 内置渠道来自已筛出的「有可用账号」目录；自定义渠道由 /api/models 附带，
 * 使用渠道自身保存的密钥，不要求账号体系。
 */
export function providerOptions(data) {
  const out = [];
  const seen = new Set();
  for (const family of data?.providers || []) {
    for (const channel of family.channels || []) {
      if (seen.has(channel.provider)) continue;
      seen.add(channel.provider);
      const models = family.models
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
 *
 * 自定义渠道的 provider 就是 `ch-<hash>`，直接显示对用户毫无意义。
 * 内置渠道同样走这张表（`自定义 · 名字` / `CodeBuddy · CN`），保证两处显示一致。
 */
function channelLabelOf(provider, options) {
  const hit = (options || []).find((o) => o.provider === provider);
  if (hit) return hit.label;
  // 找不到（比如渠道已删除）时退化成 id，但至少标出来源
  return String(provider || "未知渠道");
}

function groupRateLabel(model) {
  if (model?.rateMultiplier === undefined || model?.rateMultiplier === null || model?.rateMultiplier === "") return "倍率未公布";
  const rate = Number(model.rateMultiplier);
  return Number.isFinite(rate) ? `${rate}x` : "倍率未公布";
}

export function memberRows(members, options) {
  if (members.length === 0) {
    return `<div class="muted" style="font-size:12px">还没有成员，请在下方选择渠道和模型后添加。</div>`;
  }
  return members.map((member, index) => {
    const model = options.find((option) => option.provider === member.provider)?.models.find((item) => item.id === member.model);
    return `<div class="group-member-row" draggable="true" data-member-row="${index}">
    <span class="group-member-drag" title="长按拖拽排序">⋮⋮</span>
    <span class="group-member-order">${index + 1}</span>
    <span class="group-member-name">${esc(channelLabelOf(member.provider, options))} / <span class="mono">${esc(member.model)}</span> <span class="tag" title="该渠道模型的计费倍率">${esc(groupRateLabel(model))}</span></span>
    <label class="group-member-weight">权重
      <input type="number" min="1" max="100" step="1" value="${memberWeight(member)}" data-member-weight="${index}" aria-label="成员权重">
    </label>
    <span class="group-member-actions">
      <button type="button" class="btn btn-sm" data-member-up="${index}" ${index === 0 ? "disabled" : ""} title="上移">↑</button>
      <button type="button" class="btn btn-sm" data-member-down="${index}" ${index === members.length - 1 ? "disabled" : ""} title="下移">↓</button>
      <button type="button" class="btn btn-sm btn-danger" data-group-remove-member="${index}" title="移除">×</button>
    </span>
  </div>`;
  }).join("");
}

function groupForm(s) {
  const options = providerOptions(s.data);
  const providerId = s.groupProvider || options[0]?.provider || "";
  const current = options.find((o) => o.provider === providerId);
  const modelId = s.groupModel || current?.models?.[0]?.id || "";
  return `<section class="panel">
    <div class="panel-head">
      <div><div class="panel-title">手动汇聚分组</div><div class="panel-desc">可选择有可用账号的内置渠道或已启用的自定义渠道；已删除的来源会自动从分组移除。</div></div>
      <a class="btn btn-sm" href="#/models">${icon("arrowRight", 13)} 返回模型目录</a>
    </div>
    <div class="panel-body">
      <div class="panel-desc" style="margin-bottom:10px">步骤：填分组名 → 选择渠道和模型 → 点「添加成员」→ 调整顺序/权重 → 保存分组。</div>
      <div class="grid grid-2">
        <div class="form-row"><label for="group-name">分组名</label><input id="group-name" type="text" value="${esc(s.groupDraft.name)}" placeholder="glm-5.3" autocomplete="off" aria-label="分组名"></div>
        <div class="form-row"><label>策略</label><select id="group-strategy">
          <option value="sticky" ${s.groupDraft.strategy === "sticky" ? "selected" : ""}>sticky · 会话跟随，按权重选首选</option>
          <option value="round_robin" ${s.groupDraft.strategy === "round_robin" ? "selected" : ""}>round_robin · 顺序轮换，权重决定占比</option>
          <option value="weighted" ${s.groupDraft.strategy === "weighted" ? "selected" : ""}>weighted · 每次按权重随机</option>
        </select></div>
      </div>
      <div class="form-row" style="margin-top:10px">
        <label>成员顺序与权重</label>
        <div class="group-member-list">${memberRows(s.groupDraft.members, options)}</div>
        <p class="form-hint">开启到期优先后，严格按账号到期时间选号，失败或耗尽才切换；相同到期时间按成员顺序，不做随机轮转。权重仅在关闭到期优先时生效。</p>
      </div>
      <div class="grid grid-3" style="margin-top:10px">
        <div class="form-row"><label>渠道</label><select id="group-provider">${options.map((o) => `<option value="${esc(o.provider)}" ${o.provider === providerId ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select></div>
        <div class="form-row"><label>模型</label><select id="group-model">${(current?.models || []).map((m) => `<option value="${esc(m.id)}" ${m.id === modelId ? "selected" : ""}>${esc(m.name)}（${esc(m.id)} · ${esc(groupRateLabel(m))}）</option>`).join("")}</select></div>
        <div class="form-row"><label>&nbsp;</label><button type="button" class="btn" data-group-add-member>${icon("plus", 13)} 添加成员</button></div>
      </div>
      <div style="display:flex;gap:9px;margin-top:14px">
        <button type="button" class="btn btn-primary" data-group-save>${icon("check", 14)} 保存分组</button>
        ${s.groupDraft.id ? `<button type="button" class="btn" data-group-new>取消编辑</button>` : ""}
      </div>
    </div>
  </section>`;
}

function groupList(s) {
  // 渠道名要按 providerOptions 的映射渲染（自定义渠道显示「自定义 · 名字」而不是
  // ch-xxx）。这份列表必须在本函数里取：groupForm 里的同名变量不在此作用域，
  // 之前直接引用它会让 render 抛 ReferenceError —— store 的 subscribe 会静默
  // 吞掉订阅者异常，页面因此永远停在骨架屏，看起来就是「打不开」。
  const options = providerOptions(s.data);
  if (s.groups.length === 0) {
    return `<div class="panel"><div class="panel-body">${emptyState({
      iconName: "layers",
      title: "还没有手动分组",
      text: "示例：把 CodeBuddy CN 的 glm-5.3 和 ZCode Z.AI 的 GLM-5.3 放进同一个分组，对外直接用 glm-5.3 这个模型名调用。",
    })}</div></div>`;
  }
  return `<section class="panel">
    <div class="panel-head"><div><div class="panel-title">已创建的分组（${s.groups.length}）</div><div class="panel-desc">分组名本身就是调用入口（如 <code>deepseek-v4.1-flash</code>），无需 <code>group/</code> 前缀。禁用的分组对聊天接口不可见。</div></div></div>
    <div class="panel-body"><div style="display:flex;flex-direction:column;gap:8px">${s.groups.map((group) => `<div class="account-card" style="padding:12px 14px;${group.enabled === false ? "opacity:.55" : ""}">
      <div class="account-main">
        <div class="account-top"><span class="account-name">${esc(group.name)}</span><span class="tag">${esc(group.strategy === "round_robin" ? "轮询" : group.strategy === "weighted" ? "权重随机" : "粘性")}</span><span class="tag">${group.members.length} 个成员</span>${group.enabled === false ? `<span class="pill pill-unknown">已禁用</span>` : ""}</div>
        <div class="account-meta">${group.members.map((m, index) => `<span class="tag">#${index + 1} ${esc(channelLabelOf(m.provider, options))} / ${esc(m.model)} ×${memberWeight(m)}</span>`).join("")}</div>
      </div>
      <div class="account-side">
        <label class="switch" title="优先消耗快到期的积分；关闭后只按策略与权重选择">
          <input type="checkbox" data-group-expiry-priority="${esc(group.id)}" ${group.expiryPriority === false ? "" : "checked"}>
          <span class="slider"></span>
        </label><span class="muted" style="font-size:10.5px">到期优先</span>
        <label class="switch" title="${group.enabled === false ? "已禁用：聊天接口不可调用" : "已启用"}">
          <input type="checkbox" data-group-toggle="${esc(group.id)}" ${group.enabled === false ? "" : "checked"}>
          <span class="slider"></span>
        </label>
        <button type="button" class="btn btn-sm" data-group-test="${esc(group.id)}">${icon("activity", 13)} 测试</button>
        <button type="button" class="btn btn-sm" data-group-edit="${esc(group.id)}">编辑</button>
        <button type="button" class="btn btn-sm btn-danger" data-group-delete="${esc(group.id)}">删除</button>
      </div>
    </div>`).join("")}</div></div>
  </section>`;
}

function view(s) {
  if (s.loading && !s.data) {
    return `<div class="panel"><div class="panel-body">${loadingBlock(4)}</div></div>`;
  }
  if (s.error && !s.data) {
    // 错误态保留页面框架（改前裸 panel 让整页塌到 347px）
    return errorFrameHtml("groups", emptyState({
      iconName: "alert",
      title: "分组数据加载失败",
      text: s.error,
      action: `<button type="button" class="btn btn-primary" data-act="reload">${icon("refresh", 14)} 重试</button>`,
    }));
  }
  return `<div class="stack">
    <div class="strip">
      <div class="strip-cell">
        <div class="strip-label">分组</div>
        <div class="strip-value">${s.groups.length}</div>
        <div class="strip-sub">手动汇聚</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">启用</div>
        <div class="strip-value">${s.groups.filter((g) => g.enabled !== false).length}</div>
        <div class="strip-sub">已禁用 ${s.groups.filter((g) => g.enabled === false).length}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">成员</div>
        <div class="strip-value">${s.groups.reduce((n, g) => n + (g.members?.length || 0), 0)}</div>
        <div class="strip-sub">跨渠道条目</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">可选来源</div>
        <div class="strip-value">${providerOptions(s.data).length}</div>
        <div class="strip-sub">有可用账号的渠道</div>
      </div>
    </div>

    <div class="bar">
      <span class="bar-label">操作</span>
      <button type="button" class="btn-x is-sm" data-group-new>${icon("plus", 12)} 新建分组</button>
      <span class="bar-spacer"></span>
      <a class="btn-x is-sm" href="#/models">${icon("arrowRight", 12)} 返回模型目录</a>
    </div>

    ${groupForm(s)}
    ${groupList(s)}
  </div>`;
}

async function refresh() {
  try {
    const [data, groupsData] = await Promise.all([
      apiGet("/api/models"),
      apiGet("/api/groups"),
    ]);
    store.set({ data, groups: groupsData.groups || [], loading: false, error: null });
  } catch (err) {
    store.set({ loading: false, error: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

/** 把当前表单里的名称/策略并回草稿，避免编辑成员时丢失未保存的输入。 */
function draftFromForm() {
  const draft = store.get().groupDraft;
  // 直接读取权重输入框，避免用户改完权重立刻点保存/排序时丢失未 blur 的值。
  const members = draft.members.map((member, index) => {
    const input = container.querySelector(`[data-member-weight="${index}"]`);
    const weight = Math.min(100, Math.max(1, Math.round(Number(input?.value)) || memberWeight(member)));
    return { ...member, weight };
  });
  return {
    ...draft,
    name: container.querySelector("#group-name")?.value ?? draft.name,
    strategy: container.querySelector("#group-strategy")?.value || draft.strategy,
    members,
  };
}

async function saveGroup() {
  const s = store.get();
  const draft = draftFromForm();
  const name = draft.name.trim();
  const strategy = draft.strategy;
  const members = draft.members;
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

function testResultRow(result) {
  const tone = result.ok ? "pill-healthy" : "pill-unreachable";
  return `<tr>
    <td>#${Number(result.order) + 1}</td>
    <td><span class="mono" style="font-size:11px">${esc(result.provider)}/${esc(result.model)}</span></td>
    <td>×${esc(result.weight ?? 1)}</td>
    <td class="mono" style="font-size:10.5px">${result.accountId ? esc(String(result.accountId).slice(0, 12)) : (result.label ? "" : "—")}${result.label ? `<div class="muted">${esc(result.label)}</div>` : ""}</td>
    <td><span class="pill ${tone}">${esc(result.status)}</span></td>
    <td class="mono" style="font-size:10.5px">${result.latencyMs != null ? `${esc(result.latencyMs)} ms` : "—"}</td>
    <td class="muted" style="font-size:10.5px;max-width:220px;word-break:break-word">${esc(result.error || "")}</td>
  </tr>`;
}

async function testGroup(id) {
  const group = store.get().groups.find((item) => item.id === id);
  if (!group) {
    toast.error("分组不存在");
    return;
  }
  const modal = openModal(
    `<p class="muted">正在测试 ${group.members.length} 个渠道，每个渠道发送一次 max_tokens=1 的请求…</p>`,
    { title: `测试分组 · ${group.name}`, subtitle: "逐渠道检查可达性与鉴权" }
  );
  const body = modal.overlay.querySelector(".modal-body");
  try {
    const data = await apiPost(`/api/groups/${id}/test`, {});
    const results = data?.results || [];
    const okCount = results.filter((item) => item.ok).length;
    body.innerHTML = `<div class="account-meta"><span>成功 ${okCount} / ${results.length}</span><span>测试时间 ${esc(String(data?.testedAt || "").slice(11, 19))}</span></div>
      <div style="overflow-x:auto;margin-top:10px"><table class="table">
        <thead><tr><th>顺序</th><th>渠道 / 模型</th><th>权重</th><th>账号</th><th>状态</th><th>耗时</th><th>错误</th></tr></thead>
        <tbody>${results.map(testResultRow).join("")}</tbody>
      </table></div>`;
  } catch (err) {
    body.innerHTML = `<p class="error-text">${esc(errorMessage(err))}</p>`;
  }
}

function bind() {
  on(container, "click", "[data-act='reload']", () => refresh());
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
    const ok = await confirmModal({ title: "删除分组", message: "删除后该分组名将不可再调用。", confirmText: "删除", danger: true });
    if (!ok) return;
    try {
      await apiDelete(`/api/groups/${el.dataset.groupDelete}`);
      toast.success("分组已删除");
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
  on(container, "click", "[data-group-test]", (_e, el) => testGroup(el.dataset.groupTest));
  on(container, "change", "[data-group-toggle]", async (_e, el) => {
    try {
      await apiPut(`/api/groups/${el.dataset.groupToggle}/enabled`, { enabled: el.checked });
      toast.success(el.checked ? "分组已启用" : "分组已禁用（聊天接口不可调用）");
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
      el.checked = !el.checked;
    }
  });
  on(container, "change", "[data-group-expiry-priority]", async (_e, el) => {
    try {
      await apiPut(`/api/groups/${el.dataset.groupExpiryPriority}/expiry-priority`, { enabled: el.checked });
      toast.success(el.checked ? "已启用到期优先" : "已关闭到期优先（按策略与权重）");
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
      el.checked = !el.checked;
    }
  });
  on(container, "change", "#group-provider", (_e, el) => {
    const draft = draftFromForm();
    const option = providerOptions(store.get().data).find((o) => o.provider === el.value);
    store.set({
      groupDraft: draft,
      groupProvider: el.value,
      groupModel: option?.models?.[0]?.id || "",
    });
  });
  on(container, "change", "#group-model", (_e, el) => {
    store.set({ groupDraft: draftFromForm(), groupModel: el.value });
  });
  on(container, "click", "[data-group-add-member]", () => {
    const provider = container.querySelector("#group-provider")?.value;
    const model = container.querySelector("#group-model")?.value;
    if (!provider || !model) {
      toast.error("请选择渠道和模型");
      return;
    }
    const draft = draftFromForm();
    if (draft.members.some((m) => m.provider === provider && m.model === model)) {
      toast.error("该成员已在分组中");
      return;
    }
    store.set({
      groupDraft: { ...draft, members: [...draft.members, { provider, model, weight: 1 }] },
    });
  });
  on(container, "click", "[data-group-remove-member]", (_e, el) => {
    const draft = draftFromForm();
    const index = Number(el.dataset.groupRemoveMember);
    store.set({
      groupDraft: { ...draft, members: draft.members.filter((_member, i) => i !== index) },
    });
  });
  on(container, "change", "[data-member-weight]", (_e, el) => {
    const draft = draftFromForm();
    const index = Number(el.dataset.memberWeight);
    const weight = Math.min(100, Math.max(1, Math.round(Number(el.value)) || 1));
    store.set({
      groupDraft: {
        ...draft,
        members: draft.members.map((member, i) => (i === index ? { ...member, weight } : member)),
      },
    });
  });
  on(container, "click", "[data-member-up]", (_e, el) => {
    const draft = draftFromForm();
    const index = Number(el.dataset.memberUp);
    if (index <= 0 || index >= draft.members.length) return;
    const members = [...draft.members];
    [members[index - 1], members[index]] = [members[index], members[index - 1]];
    store.set({ groupDraft: { ...draft, members } });
  });
  on(container, "click", "[data-member-down]", (_e, el) => {
    const draft = draftFromForm();
    const index = Number(el.dataset.memberDown);
    if (index < 0 || index >= draft.members.length - 1) return;
    const members = [...draft.members];
    [members[index + 1], members[index]] = [members[index], members[index + 1]];
    store.set({ groupDraft: { ...draft, members } });
  });
  on(container, "click", "[data-group-save]", () => saveGroup());
  bindDragSort();
}

/**
 * 成员拖拽排序：桌面端 HTML5 drag；触屏端长按 300ms 进入拖拽（跟随手指，松手落位）。
 *
 * 监听器绑在 container 上做事件委托——store.set() 会整体重绘 innerHTML，
 * 若直接绑在 .group-member-list 节点上，重绘后监听器仍挂在已丢弃的旧节点，
 * 拖拽会毫无反应。因此这里只在首次调用时绑定一次，靠 closest 定位当前行。
 */
function bindDragSort() {
  if (!container || container.dataset.dragBound === "1") return;
  container.dataset.dragBound = "1";

  const list = () => container.querySelector(".group-member-list");
  const rows = () => (list() ? [...list().querySelectorAll("[data-member-row]")] : []);
  const rowOf = (target) => (target && target.closest ? target.closest("[data-member-row]") : null);
  const move = (from, to) => {
    const draft = draftFromForm();
    if (from === to || from < 0 || to < 0 || from >= draft.members.length || to >= draft.members.length) return;
    const members = [...draft.members];
    const [picked] = members.splice(from, 1);
    members.splice(to, 0, picked);
    store.set({ groupDraft: { ...draft, members } });
  };

  // ---- 桌面端：HTML5 drag ----
  let dragIndex = -1;
  container.addEventListener("dragstart", (e) => {
    const row = rowOf(e.target);
    if (!row) return;
    dragIndex = Number(row.dataset.memberRow);
    row.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    try {
      e.dataTransfer.setData("text/plain", String(dragIndex));
    } catch {}
  });
  container.addEventListener("dragover", (e) => {
    const row = rowOf(e.target);
    if (!row || dragIndex < 0) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const to = Number(row.dataset.memberRow);
    if (to !== dragIndex) {
      rows().forEach((r) => r.classList.remove("drag-over"));
      row.classList.add("drag-over");
    }
  });
  container.addEventListener("drop", (e) => {
    const row = rowOf(e.target);
    if (!row && dragIndex < 0) return;
    e.preventDefault();
    if (row && dragIndex >= 0) {
      move(dragIndex, Number(row.dataset.memberRow));
    }
    dragIndex = -1;
    rows().forEach((r) => r.classList.remove("drag-over", "dragging"));
  });
  container.addEventListener("dragend", () => {
    dragIndex = -1;
    rows().forEach((r) => r.classList.remove("drag-over", "dragging"));
  });

  // ---- 触屏端：长按 300ms 启动，跟随手指，松手落位 ----
  let touch = null; // { index, row, startY, started, overIndex, timer }
  container.addEventListener(
    "touchstart",
    (e) => {
      const row = rowOf(e.target);
      if (!row) return;
      if (e.target.closest("input,button,label,select")) return; // 不干扰权重输入/按钮
      const t = e.touches[0];
      touch = {
        index: Number(row.dataset.memberRow),
        row,
        startY: t.clientY,
        started: false,
        overIndex: null,
        timer: setTimeout(() => {
          if (!touch) return;
          touch.started = true;
          touch.row.classList.add("dragging");
          if (navigator.vibrate) navigator.vibrate(30);
        }, 300),
      };
    },
    { passive: true }
  );
  container.addEventListener(
    "touchmove",
    (e) => {
      if (!touch) return;
      const t = e.touches[0];
      if (!touch.started) {
        // 移动超过 10px 取消长按（当作滚动）
        if (Math.abs(t.clientY - touch.startY) > 10) {
          clearTimeout(touch.timer);
          touch = null;
        }
        return;
      }
      e.preventDefault(); // 进入拖拽后阻止页面滚动
      const over = document.elementFromPoint(t.clientX, t.clientY);
      const row = rowOf(over);
      rows().forEach((r) => r.classList.remove("drag-over"));
      if (row && row !== touch.row) row.classList.add("drag-over");
      touch.overIndex = row ? Number(row.dataset.memberRow) : null;
    },
    { passive: false }
  );
  const finishTouch = () => {
    if (!touch) return;
    clearTimeout(touch.timer);
    if (touch.started && touch.overIndex != null) {
      move(touch.index, touch.overIndex);
    }
    rows().forEach((r) => r.classList.remove("drag-over", "dragging"));
    touch = null;
  };
  container.addEventListener("touchend", finishTouch, { passive: true });
  container.addEventListener("touchcancel", finishTouch, { passive: true });
}

export async function render(target) {
  container = target;
  unsubscribe = store.subscribe(() => {
    if (container) container.innerHTML = view(store.get());
  });
  bind();
  container.innerHTML = view(store.get());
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
