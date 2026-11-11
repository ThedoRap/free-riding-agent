/**
 * 账号页 C1（pages-v2，task-15 阶段 C）
 *
 * ── C1 范围（Lead 重新划的）
 *   ① 表格层：family-tab / page / page-jump / account-toggle / goto-custom / channel-tab（6 个）
 *   ② 行操作：13 个 data-*（4 无条件 + 6 条件显示）
 *   ③ 页级操作：probe-accounts / refresh-statuses / reload（3 个）
 *   不含：弹层入口、登录流程、custom CRUD（归 C2）、taskPanel（归 C2）
 *
 * ── 从旧代码搬来的逻辑（语义不变，只换 store → 本地 state）
 *   handleUsage    L2192-2212 → 统一刷 /api/quotas + codebuddy 额外取 /usage
 *   handleTasks    L2227-2240 → POST /api/tasks/run
 *   handleRefresh  L2214-2225 → POST /api/accounts/:id/refresh
 *   handleDelete   L2242-2260 → confirmModal + DELETE /api/accounts/:id
 *   probe          L3288-3315 → POST /api/accounts/probe
 *   refreshStatuses L3273-3284 → POST /api/accounts/maintenance
 *
 * ── 6 条条件显示（旧代码实测，逐条实现）
 *   run-tasks     hasTasksForProvider(a.provider, s)   L871
 *   usage         family !== "custom"                 L872
 *   refresh       a.refreshable                       L876  ★ 本地全 false → 0 处出现
 *   opencode-plan a.provider === "opencode-go"        L582
 *   OpenDesign    a.provider === "opendesign"         L591
 *   其余 4 个      无条件                              L873-877
 *
 * ── C1 未接的三项（显式提示，不静默）
 *   data-account-logs / data-edit-account / data-relogin → C2 接
 */

import { apiGet, apiPost, apiPut, apiDelete, errorMessage } from "../core/api.js";
import { esc } from "../dom.js";
import { toast } from "../toast.js";
import { FAMILIES, providerMeta, CUSTOM_FAMILIES } from "../data/channels.js";
import { groupQuotaRows } from "../quota-group.js";
import { confirmModal } from "../components/modal.js";

const PAGE_SIZE = 50;

const state = {
  accounts: [],
  relays: [],
  settings: null,
  quotas: [],
  usages: {},
  activeFamily: "__all__",
  activeProvider: null,
  expandedAccount: null,
  page: 1,
  busy: {},
  loading: true,
  error: null,
};

let container = null;
/** 本页所有监听挂在这个 controller 上，destroy 时一次 abort 全清。 */
let bindAbort = null;

// ════════════════════════════════════════════════════════════
// 工具
// ════════════════════════════════════════════════════════════

function familyOf(a) {
  return a?.family || providerMeta(a?.provider)?.family || a?.provider || "";
}

function familyLabel(fam) {
  return FAMILIES[fam]?.label || providerMeta(fam)?.familyLabel || fam;
}

/** 旧 L560-567：settings.taskDefinitions 里该 provider 是否出现 */
function hasTasksForProvider(provider, s) {
  const catalog = Array.isArray(s.settings?.taskDefinitions) ? s.settings.taskDefinitions : [];
  if (catalog.length === 0) return false;
  return catalog.some((def) => !def.hidden && Array.isArray(def.providers) && def.providers.includes(provider));
}

function quotaForAccount(a, s) {
  return (s.quotas || []).find((q) => q.id === a.id) || null;
}

/** 额度已用百分比（无分母时返回 null） */
function usagePercent(a, s) {
  const q = quotaForAccount(a, s);
  if (!q) return null;
  const quotas = q.quotas || {};
  let total = 0;
  let used = 0;
  for (const [name, v] of Object.entries(quotas)) {
    if (name === "Total Points" || name === "累计消耗") continue;
    if (!v) continue;
    const t = Number(v.total);
    if (Number.isFinite(t) && t > 0) { total += t; used += Math.max(0, Number(v.used) || 0); }
  }
  if (total <= 0) return null;
  return Math.min(100, Math.round(used / total * 100));
}

function setBusy(id, key) {
  if (key) state.busy[id] = key;
  else delete state.busy[id];
}

// ════════════════════════════════════════════════════════════
// 数据
// ════════════════════════════════════════════════════════════
async function load() {
  try {
    const [accountsData, relaysData, settings, quotasData] = await Promise.all([
      apiGet("/api/accounts"),
      apiGet("/api/relays"),
      apiGet("/api/settings").catch(() => null),
      apiGet("/api/quotas").catch(() => ({ quotas: [] })),
    ]);
    state.accounts = accountsData?.accounts || [];
    state.relays = relaysData?.relays || [];
    state.settings = settings;
    state.quotas = quotasData?.quotas || [];
    state.loading = false;
    state.error = null;
    paint();
  } catch (err) {
    state.loading = false;
    state.error = errorMessage(err);
    paint();
    toast.error(state.error);
  }
}

// ════════════════════════════════════════════════════════════
// 行操作
// ════════════════════════════════════════════════════════════

async function handleUsage(id) {
  setBusy(id, "usage");
  paint();
  try {
    const data = await apiGet("/api/quotas");
    state.quotas = data?.quotas || [];
    const acc = state.accounts.find((x) => x.id === id);
    if (acc && familyOf(acc) === "codebuddy") {
      const usage = await apiGet(`/api/accounts/${id}/usage`).catch(() => null);
      if (usage) state.usages[id] = usage;
    }
    toast.success("用量已更新");
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    setBusy(id, null);
    paint();
  }
}

async function handleTasks(id) {
  setBusy(id, "tasks");
  paint();
  try {
    const data = await apiPost("/api/tasks/run", { accountId: id });
    const result = data?.results?.[0]?.tasks || {};
    const labels = Object.values(result).map((x) => x?.message || x?.status).filter(Boolean);
    toast.success(labels.length ? `任务完成：${labels.join("；")}` : "任务完成");
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    setBusy(id, null);
    paint();
  }
}

async function handleRefresh(id) {
  setBusy(id, "refresh");
  paint();
  try {
    await apiPost(`/api/accounts/${id}/refresh`, {});
    toast.success("token 已刷新");
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    setBusy(id, null);
    paint();
  }
}

async function handleDelete(id) {
  const ok = await confirmModal({
    title: "删除账号",
    message: "确定删除该账号？凭据将从本机移除，且无法恢复。",
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  setBusy(id, "delete");
  paint();
  try {
    await apiDelete(`/api/accounts/${id}`);
    toast.success("账号已删除");
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    setBusy(id, null);
    paint();
  }
}

async function saveOpencodePlan(id, plan, el) {
  const selectors = [...(container?.querySelectorAll("[data-opencode-plan]") || [])];
  selectors.forEach((s) => { if (s !== el) s.disabled = true; });
  try {
    await apiPut(`/api/accounts/${id}`, { opencodePlan: plan });
    toast.success(`套餐已切换为 ${plan}，正在刷新用量…`);
    await handleUsage(id);
  } catch (err) {
    toast.error(errorMessage(err));
    el.value = state.accounts.find((a) => a.id === id)?.opencodePlan || "go";
  } finally {
    selectors.forEach((s) => { s.disabled = false; });
  }
}

async function saveOdSession(id) {
  const sessionEl = container?.querySelector(`[data-od-session="${id}"]`);
  const wsEl = container?.querySelector(`[data-od-workspace="${id}"]`);
  const patch = {};
  if (sessionEl) patch.odSession = sessionEl.value.trim();
  if (wsEl) patch.odWorkspaceId = wsEl.value.trim();
  try {
    await apiPut(`/api/accounts/${id}`, patch);
    toast.success("已保存，正在刷新用量…");
    await handleUsage(id);
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

async function bindRelay(id, relayId) {
  try {
    await apiPut(`/api/accounts/${id}`, { relayId: relayId || null });
    toast.success("中继已更新");
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

async function bindIp(id, ip) {
  try {
    await apiPut(`/api/accounts/${id}`, { relayIp: ip || null });
    toast.success("出口 IP 已更新");
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

// ════════════════════════════════════════════════════════════
// 页级操作
// ════════════════════════════════════════════════════════════

async function probeAccounts(el) {
  el.disabled = true;
  try {
    const provider = state.activeProvider;
    const scoped = provider && provider !== "__all__" ? { provider } : {};
    const data = await apiPost("/api/accounts/probe", { ...scoped, force: true });
    const results = data?.results || [];
    const ok = results.filter((r) => r.ok === true).length;
    const rejected = results.filter((r) => r.ok === false).length;
    const unknown = results.filter((r) => r.ok == null).length;
    if (data.probed === 0 && !data.queued) {
      toast.info("没有需要探测的账号（该渠道没有模型列表接口，或账号都还有效）");
    } else {
      const parts = [`探测 ${data.probed} 个：可用 ${ok} · 已拒绝 ${rejected} · 无法确认 ${unknown}`];
      if (data.queued) parts.push(`其余 ${data.queued} 个在后台继续`);
      toast.success(parts.join("，"));
      if (data.queued) {
        setTimeout(() => load().catch(() => {}), 8000);
        setTimeout(() => load().catch(() => {}), 20000);
      }
    }
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    el.disabled = false;
  }
}

async function refreshStatuses(el) {
  el.disabled = true;
  try {
    const data = await apiPost("/api/accounts/maintenance", {});
    toast.success(`已检查 ${data.checked} 个临期账号，续期 ${data.updated} 个`);
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    el.disabled = false;
  }
}

// ════════════════════════════════════════════════════════════
// 渲染
// ════════════════════════════════════════════════════════════

function dataStrip(list) {
  const famN = new Set(list.map((a) => familyOf(a))).size;
  const enabledN = list.filter((a) => a.enabled !== false).length;
  const badN = list.filter((a) => a.status === "credential_invalid").length;
  const refreshableN = list.filter((a) => a.refreshable).length;
  const soonExpireN = list.filter((a) => {
    if (!a.expiresAt) return false;
    const ms = new Date(a.expiresAt).getTime() - Date.now();
    return ms > 0 && ms < 7 * 24 * 3600 * 1000;
  }).length;
  const probeFailN = list.filter((a) => a.lastProbe && a.lastProbe.ok === false).length;
  const unknownN = list.filter((a) => a.status === "unknown").length;

  const cell = (label, value, sub, tone = "") => `<div class="strip__cell">
    <div class="strip__label">${esc(label)}</div>
    <div class="strip__value ${tone}">${esc(String(value))}</div>
    <div class="strip__sub" title="${esc(sub)}">${esc(sub)}</div>
  </div>`;

  return `<div class="strip">
    ${cell("账号", list.length, `覆盖 ${famN} 个渠道`, "is-primary")}
    ${cell("启用", enabledN, `已关闭 ${list.length - enabledN}`, "strip__value--secondary")}
    ${cell("凭据失效", badN, badN ? "需重新登录" : "全部正常", badN ? "strip__value--secondary is-bad" : "strip__value--secondary")}
    ${cell("可刷新", refreshableN, "支持自动续期", "strip__value--secondary")}
    ${cell("即将过期", soonExpireN, "7 天内", soonExpireN ? "strip__value--secondary is-warn" : "strip__value--secondary")}
    ${cell("已拒绝", probeFailN, probeFailN ? "上游明确拒绝" : "无拒绝", "strip__value--secondary")}
    ${cell("待确认", unknownN, "未探测过", unknownN ? "strip__value--secondary is-warn" : "strip__value--secondary")}
  </div>`;
}

function chips(s) {
  const visible = Object.entries(FAMILIES).filter(
    ([id, cfg]) => !cfg.hidden && (cfg.custom || s.accounts.some((a) => familyOf(a) === id) || id === s.activeFamily)
  );
  const allOn = s.activeFamily === "__all__";
  return `<div class="row" style="gap:var(--space-2)">
    <span class="tiny muted">渠道</span>
    <button class="chip${allOn ? " is-on" : ""}" type="button" aria-pressed="${allOn}" data-family-tab="__all__">
      <span class="chip__count">${s.accounts.length}</span><span>全部</span>
    </button>
    ${visible.map(([id, cfg]) => {
      const n = cfg.custom ? 0 : s.accounts.filter((a) => familyOf(a) === id).length;
      const on = id === s.activeFamily;
      return `<button class="chip${on ? " is-on" : ""}" type="button" aria-pressed="${on}" data-family-tab="${esc(id)}">
        <span class="chip__count">${n}</span><span>${esc(cfg.label)}</span>
      </button>`;
    }).join("")}
    <span class="bar-spacer"></span>
    <span class="tiny muted num">${s.accounts.length} 个账号</span>
  </div>`;
}

function channelTabs(s) {
  const cfg = FAMILIES[s.activeFamily];
  if (!cfg || cfg.channels.length <= 1) return "";
  return `<div class="row" style="gap:var(--space-2)" role="tablist">
    ${cfg.channels.map((c) => {
      const n = s.accounts.filter((a) => a.provider === c.provider).length;
      const on = c.provider === s.activeProvider;
      return `<button class="chip${on ? " is-on" : ""}" type="button" role="tab" aria-selected="${on}" data-channel-tab="${esc(c.provider)}">
        <span class="chip__count">${n}</span><span>${esc(c.label)}</span>
      </button>`;
    }).join("")}
  </div>`;
}

function statusBadge(a) {
  const map = {
    credential_invalid: ["凭据失效", "badge--danger"],
    unknown: ["待确认", "badge--warning"],
    valid: ["正常", "badge--success"],
  };
  const [text, cls] = map[a.status] || ["未知", ""];
  return `<span class="badge ${cls}">${esc(text)}</span>`;
}

function detailControls(a, s) {
  const relays = (s.relays || []).filter((r) => r.enabled && !r.mock);
  const relayOpts = [`<option value="">直连</option>`]
    .concat(relays.map((r) => `<option value="${esc(r.id)}"${a.relayId === r.id ? " selected" : ""}>${esc(r.name)}</option>`))
    .join("");
  const ipOpts = [`<option value="">不使用固定 IP</option>`,
    a.relayIp ? `<option value="${esc(a.relayIp)}" selected>${esc(a.relayIp)}</option>` : ""].join("");

  const planRow = a.provider === "opencode-go" ? `
    <label class="ctrl"><span class="ctrl__k">套餐</span>
      <select class="select ctrl__select" data-opencode-plan="${esc(a.id)}" style="max-width:170px">
        ${["go", "go-plus", "go-teams"].map((p) => `<option value="${p}"${(a.opencodePlan || "go") === p ? " selected" : ""}>${p}</option>`).join("")}
      </select>
    </label>` : "";

  const odRow = a.provider === "opendesign" ? `
    <label class="ctrl ctrl--wide"><span class="ctrl__k">控制台 Cookie</span>
      <input class="input ctrl__input" type="password" data-od-session="${esc(a.id)}" value="${esc(a.odSession || "")}" placeholder="可选，查额度用" style="max-width:220px">
      <input class="input ctrl__input" type="text" data-od-workspace="${esc(a.id)}" value="${esc(a.odWorkspaceId || "")}" placeholder="workspaceId（可选）" style="max-width:170px">
      <button class="btn btn--sm" type="button" data-od-save="${esc(a.id)}">保存</button>
    </label>` : "";

  return `<div class="acc-detail__controls">
    <label class="ctrl"><span class="ctrl__k">中继</span>
      <select class="select ctrl__select" data-bind-relay="${esc(a.id)}" style="max-width:190px">${relayOpts}</select>
    </label>
    <label class="ctrl"><span class="ctrl__k">出口 IP</span>
      <select class="select ctrl__select" data-bind-ip-select="${esc(a.id)}" style="max-width:160px">${ipOpts}</select>
      <input class="input ctrl__input" type="text" data-bind-ip="${esc(a.id)}" value="${esc(a.relayIp || "")}" placeholder="或手输 IP" style="max-width:130px">
    </label>
    ${planRow}
    ${odRow}
  </div>`;
}

function detailActions(a, s) {
  const busy = state.busy[a.id];
  const fam = familyOf(a);
  const acts = [];

  if (hasTasksForProvider(a.provider, s)) {
    acts.push(`<button class="btn btn--sm btn--ghost act-secondary" type="button" data-run-tasks="${esc(a.id)}" ${busy === "tasks" ? "disabled" : ""}>任务</button>`);
  }
  if (fam !== "custom" && !CUSTOM_FAMILIES.has(fam)) {
    const hasQuota = quotaForAccount(a, s) || state.usages[a.id];
    acts.push(`<button class="btn btn--sm btn--ghost act-secondary" type="button" data-usage="${esc(a.id)}" ${busy === "usage" ? "disabled" : ""}>${hasQuota ? "刷新用量" : "查询用量"}</button>`);
  }
  acts.push(`<button class="btn btn--sm btn--ghost act-secondary" type="button" data-account-logs="${esc(a.id)}">调用记录</button>`);
  if (a.refreshable) {
    acts.push(`<button class="btn btn--sm btn--ghost act-secondary" type="button" data-refresh="${esc(a.id)}" ${busy === "refresh" ? "disabled" : ""} title="重新获取该账号的 access token">刷新凭据</button>`);
  }

  acts.push(`<button class="btn btn--sm act-main" type="button" data-edit-account="${esc(a.id)}">编辑</button>`);
  acts.push(`<button class="btn btn--sm act-main" type="button" data-relogin="${esc(a.id)}">重登</button>`);
  acts.push(`<button class="btn btn--sm btn--danger act-main" type="button" data-delete="${esc(a.id)}" ${busy === "delete" ? "disabled" : ""}>删除</button>`);

  return `<div class="acc-detail__actions">${acts.join("")}</div>`;
}

function usageHtml(q, s) {
  if (!q) return `<div class="tiny muted">尚未查询用量</div>`;
  if (q.error) return `<div class="tiny" style="color:var(--color-danger)">用量读取失败：${esc(q.error)}</div>`;
  const quotas = q.quotas || {};
  if (Object.keys(quotas).length === 0) return `<div class="tiny muted">尚未查询用量</div>`;

  const rows = Object.entries(quotas)
    .filter(([name, v]) => name !== "Total Points" && name !== "累计消耗" && v && (Number(v.total) > 0 || v.balance != null || v.percent))
    .map(([name, v]) => ({ name, q: v }));
  const { singles, batches } = groupQuotaRows(rows);

  const bar = (name, v) => {
    const t = Number(v.total) || 0;
    const used = Math.max(0, Number(v.used) || 0);
    const pct = v.percent ? Math.max(0, 100 - used) : (t > 0 ? Math.round((t - used) / t * 100) : 0);
    return `<div class="quota-row"><span class="quota-row__k">${esc(name)}</span><div class="meter" style="width:100px"><div class="meter-fill${pct <= 10 ? " is-bad" : pct <= 30 ? " is-warn" : ""}" style="width:${pct}%"></div></div><span class="num tiny">${pct}%</span></div>`;
  };

  return `<div class="quota-bars">
    ${batches.map((b) => `<div class="quota-row"><span class="quota-row__k">${esc(b.label)} ×${b.count}</span><span class="num tiny">${b.used === null ? `${b.count} 项 · 已用满 ${b.fullCount} 项` : `合计 ${b.total * b.count} · 已用 ${b.used}`}</span></div>`).join("")}
    ${singles.slice(0, 6).map((x) => bar(x.name, x.q)).join("")}
    ${singles.length > 6 ? `<details class="quota-more"><summary>另有 ${singles.length - 6} 项额度</summary></details>` : ""}
  </div>`;
}

function accountRow(a, s) {
  const fam = familyOf(a);
  const meta = providerMeta(a.provider);
  const open = s.expandedAccount === a.id;
  const pct = usagePercent(a, s);
  const q = quotaForAccount(a, s);

  const mainRow = `<tr class="is-clickable${open ? " is-active" : ""}" data-account-row="${esc(a.id)}" data-account-toggle="${esc(a.id)}" aria-expanded="${open}">
    <td>
      <div class="acc-name">${esc(a.label) || "未命名账号"}</div>
      <div class="acc-sub">${esc(meta?.label || a.providerLabel || a.provider)}${a.accessTokenTail ? ` · <span class="num">${esc(a.accessTokenTail)}</span>` : ""}</div>
    </td>
    <td class="acc-fam">${esc(familyLabel(fam))}</td>
    <td>${statusBadge(a)}</td>
    <td class="col-num">
      ${pct === null
        ? `<span class="muted">—</span>`
        : `<div class="meter-row"><div class="meter"><div class="meter-fill${pct >= 90 ? " is-bad" : pct >= 70 ? " is-warn" : ""}" style="width:${pct}%"></div></div><span class="num">${pct}%</span></div>`}
    </td>
    <td class="col-num muted">${open ? "▾" : "▸"}</td>
  </tr>`;

  if (!open) return mainRow;

  const metaBits = [
    a.accessTokenTail ? `<span class="tag">${esc(a.accessTokenTail)}</span>` : "",
    a.expiresAt ? `<span class="tiny muted">到期 ${esc(String(a.expiresAt).slice(0, 10))}</span>` : `<span class="tiny muted">无到期时间</span>`,
    q?.plan ? `<span class="tiny muted">套餐 ${esc(q.plan)}</span>` : "",
    a.refreshable ? "" : `<span class="tag">不可续期</span>`,
    a.lastRefreshError ? `<span class="tiny" style="color:var(--color-danger)">续期失败：${esc(a.lastRefreshError.message)}</span>` : "",
  ].filter(Boolean).join(" ");

  return `${mainRow}
  <tr><td colspan="5" style="padding:0">
    <div class="acc-detail">
      <div class="acc-detail__meta">${metaBits}</div>
      <div class="acc-detail__usage">${usageHtml(q, s)}</div>
      ${detailControls(a, s)}
      ${detailActions(a, s)}
    </div>
  </td></tr>`;
}

function pager(page, totalPages, total) {
  if (totalPages <= 1) return "";
  const btns = [];
  const push = (p) => btns.push(`<button class="pg-btn${p === page ? " is-on" : ""}" type="button" data-page="${p}" aria-label="第 ${p} 页"><span class="num">${p}</span></button>`);
  let start = Math.max(1, page - 2);
  let end = Math.min(totalPages, start + 4);
  start = Math.max(1, end - 4);
  if (start > 1) { push(1); if (start > 2) btns.push(`<span class="pg-gap">…</span>`); }
  for (let p = start; p <= end; p++) push(p);
  if (end < totalPages) { if (end < totalPages - 1) btns.push(`<span class="pg-gap">…</span>`); push(totalPages); }

  return `<div class="pager">
    <button class="pg-btn" type="button" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""} aria-label="上一页">上一页</button>
    ${btns.join("")}
    <button class="pg-btn" type="button" data-page="${page + 1}" ${page >= totalPages ? "disabled" : ""} aria-label="下一页">下一页</button>
    <span class="bar-spacer"></span>
    <label class="pg-jump">跳到 <input class="input pg-input" type="number" min="1" max="${totalPages}" value="${page}" data-page-jump aria-label="跳转到指定页"> / ${totalPages} 页</label>
    <span class="pg-total num">${total} 条</span>
  </div>`;
}

function view() {
  if (state.loading && state.accounts.length === 0) {
    return `<div class="page">
      <div class="card"><div class="card__body">
        ${[0, 1, 2, 3].map(() => `<div class="sk-row"><div class="sk sk--circle"></div><div class="sk sk--line"></div></div>`).join("")}
      </div></div>
    </div>`;
  }
  if (state.error && state.accounts.length === 0) {
    return `<div class="page">
      <div class="error">
        <div class="error__title">账号数据加载失败</div>
        <div class="error__text">${esc(state.error)}</div>
        <button class="btn btn--md btn--primary" type="button" data-act="reload">重试</button>
      </div>
    </div>`;
  }

  const isAll = state.activeFamily === "__all__";
  const cfg = isAll ? null : FAMILIES[state.activeFamily];
  const list = isAll
    ? state.accounts
    : state.accounts.filter((a) => familyOf(a) === state.activeFamily && (!cfg?.channels?.length || cfg.channels.length <= 1 || a.provider === state.activeProvider));

  const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  const page = Math.min(Math.max(1, state.page), totalPages);
  const pageStart = (page - 1) * PAGE_SIZE;
  const pageList = list.slice(pageStart, pageStart + PAGE_SIZE);

  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">账号</h1>
      <p class="page-head__desc">共 ${list.length} 个账号 · 覆盖 ${new Set(list.map((a) => familyOf(a))).size} 个渠道 · 第 ${pageStart + 1}–${pageStart + pageList.length} 行</p>
    </div>
    <div class="page-head__actions">
      <button class="btn btn--md btn--ghost" type="button" data-refresh-statuses>刷新状态</button>
      <button class="btn btn--md btn--ghost" type="button" data-probe-accounts title="拉一次上游模型列表，按有没有返回内容判断凭据是否还有效">探测凭据</button>
      <button class="btn btn--md btn--ghost btn--hide-sm" type="button" data-act="reload">刷新列表</button>
      <button class="btn btn--md btn--primary" type="button" data-act="open-catalog">添加账号</button>
    </div>
  </header>

  ${dataStrip(list)}
  ${chips(state)}
  ${channelTabs(state)}

  <section class="card">
    <div class="card__body--table">
      <div class="dt-wrap" style="border:0;border-radius:0">
        <table class="dt acc-dt">
          <thead><tr>
            <th>账号</th><th>渠道</th><th>状态</th><th class="col-num">额度</th><th class="col-num"></th>
          </tr></thead>
          <tbody>${pageList.map((a) => accountRow(a, state)).join("")}</tbody>
        </table>
      </div>
    </div>
    <footer class="card__foot" style="justify-content:center">${pager(page, totalPages, list.length)}</footer>
  </section>
</div>`;
}

function paint() {
  if (container) container.innerHTML = view();
}

// ════════════════════════════════════════════════════════════
// 生命周期
// ════════════════════════════════════════════════════════════

export const meta = {
  title: "账号",
  subtitle: "管理各 provider 账号、渠道与登录",
  eyebrow: "IDENTITIES",
};

export async function render(target) {
  container = target;
  state.loading = true;
  state.error = null;
  paint();

  // ── 事件委托：每次 render 重建，destroy 时一次 abort 全清
  //   ★ 原来的 `let bound = false` + `if (!bound)` 有两个问题：
  //     ① 模块级布尔不随页面生命周期清 → 上一页的 listener 永不移除
  //        （#view 是跨页复用的共享 DOM 元素）→ 跨页累积
  //     ② bound 置 true 后永远不再重新绑定 → 第二次 render 页面点了没反应
  //   改成「每次 render 先 abort 旧的、再建新的」，幂等。
  bindAbort?.abort();
  bindAbort = new AbortController();
  const sig = { signal: bindAbort.signal };

  target.addEventListener("click", async (e) => {
      // 行展开：行内交互控件不触发
      const toggle = e.target.closest("[data-account-toggle]");
      if (toggle && !e.target.closest("button, a, select, input, textarea, label")) {
        const id = toggle.dataset.accountToggle;
        state.expandedAccount = state.expandedAccount === id ? null : id;
        paint();
        return;
      }

      const el = e.target.closest(
        "[data-family-tab], [data-channel-tab], [data-page], [data-act], [data-usage], [data-run-tasks], [data-refresh], [data-delete], [data-edit-account], [data-relogin], [data-account-logs], [data-od-save], [data-refresh-statuses], [data-probe-accounts]"
      );
      if (!el) return;

      if (el.dataset.familyTab !== undefined) {
        state.activeFamily = el.dataset.familyTab;
        state.activeProvider = null;
        state.page = 1;
        state.expandedAccount = null;
        paint();
        return;
      }
      if (el.dataset.channelTab) { state.activeProvider = el.dataset.channelTab; state.page = 1; paint(); return; }
      if (el.dataset.page !== undefined) { state.page = Math.min(Math.max(1, Number(el.dataset.page)), 99999); paint(); return; }
      if (el.dataset.act === "reload") { await load(); return; }
      if (el.dataset.refreshStatuses !== undefined) { await refreshStatuses(el); return; }
      if (el.dataset.probeAccounts !== undefined) { await probeAccounts(el); return; }
      if (el.dataset.usage) { await handleUsage(el.dataset.usage); return; }
      if (el.dataset.runTasks) { await handleTasks(el.dataset.runTasks); return; }
      if (el.dataset.refresh) { await handleRefresh(el.dataset.refresh); return; }
      if (el.dataset.delete) { await handleDelete(el.dataset.delete); return; }
      if (el.dataset.odSave) { await saveOdSession(el.dataset.odSave); return; }
      // C1 未接的三个（显式提示，不静默）
      if (el.dataset.accountLogs) { toast.info("调用记录：C2 接入"); return; }
      if (el.dataset.editAccount) { toast.info("编辑：C2 接入"); return; }
      if (el.dataset.relogin) { toast.info("重登：C2 接入"); return; }
  }, sig);

  target.addEventListener("change", async (e) => {
      const plan = e.target.closest("[data-opencode-plan]");
      if (plan) { await saveOpencodePlan(plan.dataset.opencodePlan, plan.value, plan); return; }
      const relay = e.target.closest("[data-bind-relay]");
      if (relay) { await bindRelay(relay.dataset.bindRelay, relay.value); return; }
      const ipSel = e.target.closest("[data-bind-ip-select]");
      if (ipSel) {
        const textEl = container?.querySelector(`[data-bind-ip="${ipSel.dataset.bindIpSelect}"]`);
        if (textEl) textEl.value = ipSel.value;
        await bindIp(ipSel.dataset.bindIpSelect, ipSel.value);
        return;
      }
      const ipText = e.target.closest("[data-bind-ip]");
      if (ipText) { await bindIp(ipText.dataset.bindIp, ipText.value); return; }
      const jump = e.target.closest("[data-page-jump]");
      if (jump) { state.page = Math.min(Math.max(1, Number(jump.value) || 1), 99999); paint(); return; }
  }, sig);

  await load();
}

export function destroy() {
  // 一次 abort 清掉 click / change 等所有挂在该 signal 上的监听
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  container = null;
}
