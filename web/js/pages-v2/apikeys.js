/**
 * API Keys 页（pages-v2，C4 批 1）
 *
 * ── 页面类型（Lead 的第 ④ 条）
 *   混合型：列表（Key 表格）+ 创建表单（名称 / 自定义 Key / 分组限制）
 *   → 两套验收各跑一遍：
 *     · 列表：首屏可见行数（桌面 ≥10 / 移动 ≥1）+ 每个操作按钮点一次有副作用
 *     · 表单：每个输入项存在 / 有 label / 可交互 + 创建 → toast → 刷新 → 出现在列表
 *
 * ── 从旧实现搬来的逻辑（语义不变，只换 store → 本地 state）
 *   refresh        L128-147  GET /api/api-keys + GET /api/groups（groups 失败兜底）
 *   apiKeyCreate   L150      { allowAll, picked }
 *   syncPreview    L152-155
 *   showCreatedKey L157-172  弹层显示完整 key + 复制
 *   openModelPicker L182-257 搜索 / 全选 / 清空 / 确认
 *   editApiKey     L265-342  弹层改名称 + 重选分组（「全部模型」是独立状态）
 *   createApiKey   L344-365
 *   rotateApiKey   L368-384  confirm + POST rotate + showCreatedKey
 *   revealApiKey   L387-407  弹层显示明文 + 复制（legacy 无明文时提示重建）
 *   deleteApiKey   L409-419  confirm + DELETE
 *   6 个端点全部保留（见下方 ENDPOINTS 说明）
 *
 * ── 视觉
 *   .pnl → .card / .strip-cell → .strip__cell / .tbl → .dt / .btn-x → .btn
 *   switch 结构沿用（.switch + .switch__track 在新设计语言里已有定义）
 *
 * ★ 无假功能：本页所有渲染出的按钮都有 handler，全部端点可达。
 *   （对照 accounts 曾有 3 个占位 toast，这里零个）
 */

import { apiGet, apiPost, apiPut, apiDelete, errorMessage } from "../core/api.js";
import { esc } from "../dom.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { openModal, confirmModal } from "../components/modal.js";
import { copyText } from "../dom.js";
import { flagField, requiredMark, formatDateTime } from "../ui.js";

const state = {
  apiKeys: [],
  groups: [],
  loading: true,
  error: null,
  busy: {},
  /** 环境变量 GATEWAY_API_KEY 是否也生效（面板无法管理它，但它是数据面鉴权的来源之一） */
  envKeySet: false,
};

/** 创建表单的模型限制状态（勾选「全部模型」= ["*"]；否则按所选分组） */
const createState = { allowAll: true, picked: [] };

let container = null;
let bindAbort = null;
/** 当前 render 的 AbortSignal —— 弹层里的监听也用它（destroy 时统一 abort） */
let bindSig = null;

// ════════════════════════════════════════════════════════════
// 工具
// ════════════════════════════════════════════════════════════

function setBusy(id, key) {
  if (key) state.busy[id] = key;
  else delete state.busy[id];
}

/**
 * 字段行（与 settings.js 的同名实现一致）。
 *
 * ★ 2026-11-23：`required` 选项 —— 红星必须写在 `<label>` **内部**。
 *   `.field-row__label` 是 column flex，把红星当兄弟节点会另起一行，
 *   把标签行高撑开（实测视觉上像「两行标签」）。
 */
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
// 数据
// ════════════════════════════════════════════════════════════

async function load() {
  try {
    // 不能给每个请求单独 .catch(() => 空结构) —— 那样 Promise.all 永远不抛错，
    // 下面的 catch 分支形同虚设，API 500 时会静默渲染成「还没有 API Key」。
    // groups 是辅助数据，它失败不该让整页报错，所以只给它兜底。
    const [keysData, groupsData, settingsData] = await Promise.all([
      apiGet("/api/api-keys"),
      apiGet("/api/groups").catch(() => ({ groups: [] })),
      // settings 只用来读鉴权的另一个来源（env key）。失败不该让整页报错，
      // 兜底成「没有 env key」，此时判定退化为「看本页 Key」。
      apiGet("/api/settings").catch(() => null),
    ]);
    state.apiKeys = keysData?.keys || [];
    state.groups = groupsData?.groups || [];
    state.envKeySet = settingsData?.gatewayEnvKeySet === true;
    state.loading = false;
    state.error = null;
  } catch (err) {
    state.loading = false;
    state.error = errorMessage(err);
    toast.error(errorMessage(err));
  }
}

// ════════════════════════════════════════════════════════════
// 视图
// ════════════════════════════════════════════════════════════

function dataStrip(keys) {
  const enabledN = keys.filter((k) => k.enabled !== false).length;
  const restrictedN = keys.filter((k) => !(k.models || []).includes("*")).length;
  // ★ 「鉴权」与首页（overview 的 authState）必须同一口径，否则两页说法打架：
  //   判定 = 有启用的 Key 或环境变量 KEY 生效。原来用 `keys.length`，
  //   会把「全部 Key 都停用」也算成已启用，与首页的「未启用」冲突。
  const authOn = enabledN > 0 || state.envKeySet;
  // ★ 2026-11-21：加 data-strip-label 锚点，供开关切换后局部更新数字（不整页重绘）
  const cell = (label, value, sub, tone = "") => `<div class="strip__cell" data-strip-label="${esc(label)}">
    <div class="strip__label">${esc(label)}</div>
    <div class="strip__value ${tone}">${esc(String(value))}</div>
    <div class="strip__sub">${esc(sub)}</div>
  </div>`;
  return `<div class="strip">
    ${cell("API Key", keys.length, "客户端鉴权", "is-primary")}
    ${cell("启用", enabledN, `已停用 ${keys.length - enabledN}`, "strip__value--secondary")}
    ${cell("限制模型", restrictedN, `${keys.length - restrictedN} 个全部放行`, "strip__value--secondary")}
    ${cell("鉴权", authOn ? "已启用" : "未配置", state.envKeySet ? "含环境变量 Key" : "/v1/* 请求头", "strip__value--text")}
  </div>`;
}

function keysTable(keys) {
  if (keys.length === 0) {
    return `<div class="card__body">
      <div class="empty">
        <div class="empty__icon" aria-hidden="true">${icon("key", 22)}</div>
        <div class="empty__title">还没有 API Key</div>
        <div class="empty__text">创建后客户端使用 Authorization: Bearer sk-fgw-… 调用 /v1/* 接口。</div>
      </div>
    </div>`;
  }
  const rows = keys.map((key) => {
    const busy = state.busy[key.id];
    const modelsCell = (key.models || []).includes("*")
      ? `<span class="badge">全部模型</span>`
      : (key.models || []).map((m) => `<span class="tag">${esc(m)}</span>`).join(" ");
    // UI-3a D2：Key 值默认只显示尾 4 位；「显示」「复制」就放在旁边。
    //   legacy key 没有明文（key.key 为空）→ 用「重置」代替（原有行为）。
    const tail = key.tail ? `••••${esc(key.tail)}` : "••••";
    const keyActions = key.key
      ? `<button class="btn btn--sm btn--ghost" type="button" data-key-reveal="${esc(key.id)}" title="查看完整 Key" aria-label="查看 ${esc(key.name)} 的完整 Key">${icon("eye", 14)}</button>
         <button class="btn btn--sm btn--ghost" type="button" data-key-copy="${esc(key.id)}" title="复制完整 Key" aria-label="复制 ${esc(key.name)} 的完整 Key">${icon("copy", 14)}</button>`
      : `<button class="btn btn--sm btn--ghost" type="button" data-key-rotate="${esc(key.id)}" title="旧 Key 无明文留存，重置生成新密钥" aria-label="重置 ${esc(key.name)} 的 Key">${icon("refresh", 14)}</button>`;
    const created = key.createdAt ? formatDateTime(key.createdAt) : "—";
    return `<tr>
      <td class="key-name-cell">
        <div class="key-name" title="${esc(key.name)}">${esc(key.name)}</div>
        <div class="cell-sub" title="${esc(key.createdAt || "")}">创建于 ${esc(created)}</div>
      </td>
      <td class="key-value-cell">
        <span class="mono key-tail">${tail}</span>
        <span class="key-value-actions">${keyActions}</span>
      </td>
      <td class="key-models-cell">${modelsCell}</td>
      <td class="key-status-cell">
        <label class="switch" title="${key.enabled ? "已启用" : "已停用"}">
          <input type="checkbox" data-key-toggle="${esc(key.id)}" ${key.enabled ? "checked" : ""} aria-label="启用或停用 ${esc(key.name)}">
          <span class="switch__track"></span>
        </label>
      </td>
      <td class="col-num key-actions-cell"><div class="row" style="gap:var(--space-1);justify-content:flex-end">
        <button class="btn btn--sm btn--ghost" type="button" data-key-edit="${esc(key.id)}" title="编辑名称与模型限制" aria-label="编辑 ${esc(key.name)}">${icon("edit", 14)}</button>
        ${/* UI-3a D2：危险动作放行尾，平时是 ghost，悬停才变危险色（不排一列红框）。 */ ""}
        <button class="btn btn--sm btn--ghost is-danger-hover" type="button" data-key-delete="${esc(key.id)}" ${busy === "delete" ? "disabled" : ""} title="删除" aria-label="删除 ${esc(key.name)}">${icon("trash", 14)}</button>
      </div></td>
    </tr>`;
  }).join("");
  return `<div class="card__body--table">
    <div class="dt-wrap" style="border:0;border-radius:0">
      <table class="dt dt--fixed apikeys-tbl">
        <thead><tr><th class="col-name">名称</th><th class="col-key">Key</th><th class="col-models">模型范围</th><th class="col-status">状态</th><th class="col-num col-actions"></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </div>`;
}

function createForm() {
  const preview = createState.allowAll
    ? "全部模型（不限制）"
    : createState.picked.join(", ") || "未选择（将无法调用任何模型）";
  const pickDisabled = createState.allowAll;
  return `<section class="card">
    <header class="card__head">
      <div class="card__titles">
        <div class="card__title">创建 Key</div>
        <div class="card__desc">名称用于识别；Key 可自定义或留空随机生成</div>
      </div>
    </header>
    <div class="card__body">
      ${fieldRow({
        label: "名称",
        id: "api-key-name",
        required: true,
        control: `<input class="input" id="api-key-name" type="text" placeholder="例如：claude-code" autocomplete="off">`,
      })}
      ${fieldRow({
        label: "Key",
        hint: "留空随机生成；可自定义，8-128 位字母数字-_",
        id: "api-key-custom",
        control: `<input class="input" id="api-key-custom" type="text" placeholder="sk-fgw-…" autocomplete="off" spellcheck="false">`,
      })}
      <div class="field-row">
        <div class="field-row__label">
          <label class="field-row__text" for="api-key-allow-all">允许调用全部模型</label>
          <span class="field-row__hint">取消勾选后可按分组限制调用范围；一个分组都不选 = 该 Key 无法调用任何模型</span>
        </div>
        <div class="field-row__control">
          <label class="switch">
            <input type="checkbox" id="api-key-allow-all" ${createState.allowAll ? "checked" : ""} aria-label="允许调用全部模型">
            <span class="switch__track"></span>
          </label>
        </div>
      </div>
      <div class="field-row">
        <div class="field-row__label">
          <span class="field-row__text">模型范围</span>
        </div>
        <div class="field-row__control">
          <div class="row" style="gap:var(--space-2)">
            <button class="btn btn--sm btn--ghost" type="button" data-act="pick-models" ${pickDisabled ? "disabled" : ""}>${icon("search", 12)} 选择分组</button>
            <span class="tiny muted" id="api-key-models-preview">${esc(preview)}</span>
          </div>
        </div>
      </div>
      <div class="form-actions">
        <button class="btn btn--md btn--primary" type="button" data-act="create-api-key">${icon("plus", 14)} 创建 API Key</button>
      </div>
    </div>
  </section>`;
}

function view() {
  if (state.loading) {
    return `<div class="page">
      <div class="card"><div class="card__body">
        ${[0, 1, 2, 3].map(() => `<div class="sk-row"><div class="sk sk--circle"></div><div class="sk sk--line"></div></div>`).join("")}
      </div></div>
    </div>`;
  }
  // 请求失败且没有任何 Key 时显示错误框架，而不是「还没有 API Key」。
  if (state.error && state.apiKeys.length === 0) {
    return `<div class="page">
      <div class="error">
        <div class="error__title">API Key 加载失败</div>
        <div class="error__text">${esc(state.error)}</div>
        <button class="btn btn--md btn--primary" type="button" data-act="reload">${icon("refresh", 14)} 重试</button>
      </div>
    </div>`;
  }
  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">API Keys</h1>
      <p class="page-head__desc">用于 /v1/* 客户端鉴权 · 服务端只保存哈希与尾号，完整 Key 只在创建时显示一次</p>
    </div>
  </header>

  ${dataStrip(state.apiKeys)}

  <section class="card">
    ${keysTable(state.apiKeys)}
  </section>

  ${createForm()}
</div>`;
}

function paint() {
  if (container) container.innerHTML = view();
}

// ════════════════════════════════════════════════════════════
// 弹层：创建后的 Key 展示 / 模型选择 / 编辑
// ════════════════════════════════════════════════════════════

/**
 * 创建 / 重置后展示完整 Key。
 *
 * ★ 2026-11-23：三处修正。
 *   ① 文案原写「关闭后无法再次查看完整 Key」—— 与事实相反：本仓 Key 明文落盘，
 *      列表里的眼睛按钮（revealApiKey）随时能回看。这句话逼用户手抄一遍，
 *      也让人怀疑眼睛按钮是假功能。
 *   ② 加 dismissable:false —— 弹层内容可回看，但「点到遮罩外侧」不该成为
 *      销毁性手势；焦点也因此落在「复制」而不是 ×。
 *   ③ 复制失败原来静默（copyText 返回 false 时什么也不发生），现在明说原因。
 */
function showCreatedKey(key) {
  const modal = openModal(
    `<p class="tiny">建议立即复制。关掉此提示后，仍可在列表里点「查看」随时回看完整 Key。</p>
     <code class="auth-url" style="display:block;word-break:break-all">${esc(key)}</code>
     <div class="form-actions">
       <button type="button" class="btn btn--md btn--ghost" data-copy-created-key data-autofocus>${icon("copy", 13)} 复制</button>
       <button type="button" class="btn btn--md btn--primary" data-act="close">关闭</button>
     </div>`,
    { title: "API Key 已创建", size: "sm", dismissable: false }
  );
  modal.overlay.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-copy-created-key]");
    if (!btn) return;
    if (await copyText(key)) {
      toast.success("已复制 API Key");
      btn.textContent = "已复制";
      setTimeout(() => { btn.innerHTML = `${icon("copy", 13)} 复制`; }, 1600);
    } else {
      toast.error("浏览器拒绝了剪贴板写入，请手动选中上面的 Key 复制");
    }
  }, bindSig || undefined);
}

function pickerRows(rows) {
  return rows.map((row) => `<label style="display:flex;align-items:center;gap:var(--space-2);padding:var(--space-2) 0">
    <input type="checkbox" data-model-pick="${esc(row.value)}">
    <span class="field-row__text">${esc(row.label)}</span>
    <span class="tiny muted mono">${esc(row.meta)}</span>
  </label>`).join("");
}

function openModelPicker({ initial = [], onConfirm = null, title = "选择分组限制" } = {}) {
  const groups = (state.groups || []).map((group) => ({
    value: group.name,
    label: group.name,
    meta: `分组 · ${group.members.length} 个成员`,
  }));
  if (groups.length === 0) {
    toast.error("还没有手动分组，请先到「分组管理」创建");
    return null;
  }
  const selection = new Set(initial);
  const html = `<div>
    <div class="row" style="gap:var(--space-2);margin-bottom:var(--space-3)">
      <input type="search" class="input" id="model-picker-search" placeholder="搜索分组…" autocomplete="off" data-autofocus style="flex:1">
      <button type="button" class="btn btn--sm btn--ghost" data-picker-all>全选</button>
      <button type="button" class="btn btn--sm btn--ghost" data-picker-none>清空</button>
    </div>
    <div style="max-height:320px;overflow-y:auto">
      <div class="tiny muted" style="padding:var(--space-1) 0">手动分组（${groups.length}）</div>
      ${pickerRows(groups)}
    </div>
    <div class="form-actions" style="justify-content:space-between">
      <span class="tiny muted" data-picker-count></span>
      <button type="button" class="btn btn--md btn--primary" data-picker-confirm>确定</button>
    </div>
  </div>`;
  const modal = openModal(html, { title, subtitle: "可多选分组；该 Key 只能调用所选分组", size: "sm" });
  const overlay = modal.overlay;
  const boxes = [...overlay.querySelectorAll("[data-model-pick]")];

  const syncBoxes = () => {
    for (const box of boxes) box.checked = selection.has(box.dataset.modelPick);
    const count = overlay.querySelector("[data-picker-count]");
    if (count) count.textContent = selection.size === 0 ? "未选择（Key 将无法调用任何模型）" : `已选择 ${selection.size} 个分组`;
  };
  syncBoxes();

  overlay.addEventListener("change", (event) => {
    const box = event.target.closest("[data-model-pick]");
    if (!box) return;
    if (box.checked) selection.add(box.dataset.modelPick);
    else selection.delete(box.dataset.modelPick);
    syncBoxes();
  }, bindSig || undefined);

  overlay.addEventListener("input", (event) => {
    if (event.target.id !== "model-picker-search") return;
    const query = event.target.value.trim().toLowerCase();
    for (const row of overlay.querySelectorAll("label[data-picker-row], label")) {
      const box = row.querySelector && row.querySelector("[data-model-pick]");
      if (!box) continue;
      const text = row.textContent.toLowerCase();
      row.style.display = !query || text.includes(query) ? "" : "none";
    }
  }, bindSig || undefined);

  overlay.addEventListener("click", (event) => {
    if (event.target.closest("[data-picker-all]")) {
      for (const row of groups) selection.add(row.value);
      syncBoxes();
      return;
    }
    if (event.target.closest("[data-picker-none]")) {
      selection.clear();
      syncBoxes();
      return;
    }
    if (event.target.closest("[data-picker-confirm]")) {
      if (onConfirm) onConfirm([...selection]);
      modal.close();
    }
  }, bindSig || undefined);
  return modal;
}

/** 编辑 API Key：弹层改名称 + 重选分组限制。
 *
 * 「全部模型」是一个独立状态（服务端存 ["*"]），不能和「未选择任何分组」混淆：
 *   - 当前是全部 → 打开时保持「全部」，除非用户主动改成按分组限制
 *   - 当前按分组 → 回填已选分组，勾选状态在弹窗间保持
 */
function editApiKey(id) {
  const key = state.apiKeys.find((k) => k.id === id);
  if (!key) return;
  const allGroups = (state.groups || []).map((g) => g.name);
  // 已有配置里可能有分组被删掉了，只保留仍存在的，避免保存时报错
  const currentModels = (key.models || []).includes("*")
    ? []
    : (key.models || []).filter((m) => allGroups.includes(m));
  let allowAll = (key.models || []).includes("*");
  let picked = currentModels;

  const previewText = () => (allowAll ? "全部模型（不限制）" : picked.join(", ") || "未选择");

  const html = `<div>
    ${fieldRow({
      label: "名称",
      id: "key-edit-name",
      control: `<input class="input" id="key-edit-name" type="text" value="${esc(key.name)}" autocomplete="off">`,
    })}
    <div class="field-row">
      <div class="field-row__label">
        <label class="field-row__text" for="key-edit-allow-all">允许调用全部模型</label>
      </div>
      <div class="field-row__control">
        <label class="switch">
          <input type="checkbox" id="key-edit-allow-all" ${allowAll ? "checked" : ""}>
          <span class="switch__track"></span>
        </label>
      </div>
    </div>
    <div class="field-row" id="key-edit-group-block" ${allowAll ? 'style="opacity:.45;pointer-events:none"' : ""}>
      <div class="field-row__label"><span class="field-row__text">模型范围</span></div>
      <div class="field-row__control">
        <div class="row" style="gap:var(--space-2)">
          <button type="button" class="btn btn--sm btn--ghost" id="key-edit-pick">${icon("search", 13)} 选择分组</button>
          <span class="tiny muted" id="key-edit-models-preview">${esc(previewText())}</span>
        </div>
      </div>
    </div>
    <div class="form-actions">
      <button type="button" class="btn btn--md btn--ghost" data-act="close">取消</button>
      <button type="button" class="btn btn--md btn--primary" data-modal-confirm data-autofocus>保存</button>
    </div>
  </div>`;
  const modal = openModal(html, { title: `编辑 API Key · ${key.name}`, size: "sm" });
  const overlay = modal.overlay;

  const syncMode = () => {
    const block = overlay.querySelector("#key-edit-group-block");
    const preview = overlay.querySelector("#key-edit-models-preview");
    if (block) {
      block.style.opacity = allowAll ? "0.45" : "";
      block.style.pointerEvents = allowAll ? "none" : "";
    }
    if (preview) preview.textContent = previewText();
  };

  overlay.querySelector("#key-edit-allow-all")?.addEventListener("change", (event) => {
    allowAll = event.target.checked;
    syncMode();
  }, bindSig || undefined);

  overlay.querySelector("#key-edit-pick")?.addEventListener("click", () => {
    openModelPicker({
      initial: picked,
      title: "选择分组限制",
      onConfirm: (selected) => {
        picked = selected;
        if (selected.length > 0 && allowAll) {
          allowAll = false;
          const allBox = overlay.querySelector("#key-edit-allow-all");
          if (allBox) allBox.checked = false;
        }
        syncMode();
      },
    });
  }, bindSig || undefined);

  let savingEdit = false;
  const commitEdit = async () => {
    if (savingEdit) return;
    const btn = overlay.querySelector("[data-modal-confirm]");
    const name = overlay.querySelector("#key-edit-name")?.value.trim() || key.name;
    savingEdit = true;
    if (btn) btn.disabled = true;
    try {
      const models = allowAll ? ["*"] : picked;
      await apiPut(`/api/api-keys/${id}`, { name, models });
      toast.success(`Key 已更新（${allowAll ? "全部模型" : `${picked.length} 个分组`}）`);
      modal.close();
      await load();
      paint();
    } catch (err) {
      toast.error(errorMessage(err));
      if (btn) btn.disabled = false;
    } finally {
      savingEdit = false;
    }
  };
  modal.onSubmit(commitEdit);

  overlay.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-modal-confirm]");
    if (!btn) return;
    await commitEdit();
  }, bindSig || undefined);
}

// ════════════════════════════════════════════════════════════
// 操作
// ════════════════════════════════════════════════════════════

function syncPreview() {
  const preview = container?.querySelector("#api-key-models-preview");
  if (preview) preview.textContent = createState.allowAll ? "全部模型（不限制）" : createState.picked.join(", ") || "未选择（将无法调用任何模型）";
  const btn = container?.querySelector('[data-act="pick-models"]');
  if (btn) btn.disabled = createState.allowAll;
}

/**
 * 创建 API Key。
 *
 * ★ 2026-11-21：加 in-flight 保护。
 *   原来没有：手快双击会 POST 两次 → 生成**两个随机 Key**、两条成功 toast、
 *   两个明文弹窗叠着，列表里还多出一个用户完全不知道的可用 Key（审查实测）。
 *   本页其它写操作有 setBusy 机制，这条路径漏了。
 */
let creatingKey = false;
async function createApiKey() {
  if (creatingKey) return;
  const name = container?.querySelector("#api-key-name")?.value.trim();
  const customKey = container?.querySelector("#api-key-custom")?.value.trim();
  if (!name) {
    toast.error("请填写 Key 名称");
    // 把用户送到那个空框（页面还滚在列表下方时尤其需要）
    flagField("#api-key-name");
    return;
  }
  const models = createState.allowAll ? ["*"] : [...createState.picked];
  creatingKey = true;
  const submitBtn = container?.querySelector("[data-act='create-api-key']");
  if (submitBtn) submitBtn.disabled = true;
  try {
    const data = await apiPost("/api/api-keys", { name, models, key: customKey || undefined });
    createState.picked = [];
    createState.allowAll = true;
    const nameInput = container?.querySelector("#api-key-name");
    if (nameInput) nameInput.value = "";
    const keyInput = container?.querySelector("#api-key-custom");
    if (keyInput) keyInput.value = "";
    showCreatedKey(data.key);
    await load();
    paint();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    creatingKey = false;
    // paint() 成功后已重建 DOM（按钮是新的、本来是启用的）；
    // 失败路径没重绘，要手动恢复，否则按钮永远点不动
    const stillThere = container?.querySelector("[data-act='create-api-key']");
    if (stillThere) stillThere.disabled = false;
  }
}

/** 重置旧 Key：换新密钥（旧密钥立即失效），名称/分组/开关保留。 */
async function rotateApiKey(id) {
  const key = state.apiKeys.find((k) => k.id === id);
  if (!key) return;
  const ok = await confirmModal({
    title: `重置 Key · ${key.name}`,
    message: "将为该 Key 生成新密钥（旧密钥立即失效），名称与模型限制保留。使用旧密钥的客户端需要更新。",
    confirmText: "重置",
  });
  if (!ok) return;
  try {
    const data = await apiPost(`/api/api-keys/${id}/rotate`, {});
    showCreatedKey(data.key);
    await load();
    paint();
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

/** 查看 Key 明文（自建网关落盘，可随时回看；legacy 无明文提示重建）。 */
function revealApiKey(id) {
  const key = state.apiKeys.find((k) => k.id === id);
  if (!key) return;
  if (!key.key) {
    toast.error("该 Key 创建于明文留存功能之前，无法回显，请删除后重建");
    return;
  }
  const modal = openModal(
    `<code class="auth-url" style="display:block;word-break:break-all">${esc(key.key)}</code>
     <div class="form-actions">
       <button type="button" class="btn btn--md btn--ghost" data-copy-reveal-key data-autofocus>${icon("copy", 13)} 复制</button>
       <button type="button" class="btn btn--md btn--primary" data-act="close">关闭</button>
     </div>`,
    { title: `API Key · ${key.name}`, size: "sm", dismissable: false }
  );
  modal.overlay.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-copy-reveal-key]");
    if (!btn) return;
    if (await copyText(key.key)) {
      toast.success("已复制 API Key");
      btn.textContent = "已复制";
      setTimeout(() => { btn.innerHTML = `${icon("copy", 13)} 复制`; }, 1600);
    } else {
      toast.error("浏览器拒绝了剪贴板写入，请手动选中上面的 Key 复制");
    }
  }, bindSig || undefined);
}

/**
 * 复制 Key 明文（UI-3a D2：列表行内直接复制，不打开弹层）。
 * legacy key 没有明文 → 与 reveal 同一句提示，不假装复制成功。
 */
async function copyApiKey(id) {
  const key = state.apiKeys.find((k) => k.id === id);
  if (!key) return;
  if (!key.key) {
    toast.error("该 Key 创建于明文留存功能之前，无法复制，请删除后重建");
    return;
  }
  if (await copyText(key.key)) toast.success("已复制 API Key");
  else toast.error("浏览器拒绝了剪贴板写入，请点「查看」手动复制");
}

async function deleteApiKey(id) {
  const ok = await confirmModal({ title: "删除 API Key", message: "使用该 Key 的客户端将立即失效。", confirmText: "删除", danger: true });
  if (!ok) return;
  try {
    await apiDelete(`/api/api-keys/${id}`);
    toast.success("API Key 已删除");
    await load();
    paint();
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

/**
 * 启用/停用单个 Key。
 *
 * ★ 2026-11-21 两处修补：
 *   ① 加 in-flight 保护 + 控件 disable —— 快速连拨两次会发两个相反的 PUT，
 *      最后落库的是后到者，界面勾选态却可能停在先到的响应上。
 *   ② 成功后刷新数据带的「启用 / 已停用」数字 —— 原来只回写 state，
 *      数据带的数字纹丝不动，用户以为没生效（账号页同类问题早有 refreshEnabledStrip，
 *      这两页没跟上）。
 */
async function toggleApiKey(id, el) {
  el.disabled = true;
  try {
    await apiPut(`/api/api-keys/${id}/enabled`, { enabled: el.checked });
    toast.success(el.checked ? "Key 已启用" : "Key 已停用");
    const key = state.apiKeys.find((k) => k.id === id);
    if (key) key.enabled = el.checked;
    refreshApiKeyStrip();
  } catch (err) {
    toast.error(errorMessage(err));
    el.checked = !el.checked;
  } finally {
    el.disabled = false;
  }
}

/** 只重算数据带的「启用 / 已停用」两格（不整页重绘，避免表格重排）。 */
function refreshApiKeyStrip() {
  const keys = state.apiKeys || [];
  const enabledN = keys.filter((k) => k.enabled !== false).length;
  const setCell = (label, value, sub) => {
    const c = [...(container?.querySelectorAll("[data-strip-label]") || [])]
      .find((el) => el.dataset.stripLabel === label);
    if (!c) return;
    const v = c.querySelector(".strip__value");
    const s = c.querySelector(".strip__sub");
    if (v) v.textContent = String(value);
    if (s) s.textContent = sub;
  };
  setCell("启用", enabledN, `已停用 ${keys.length - enabledN}`);
}

// ════════════════════════════════════════════════════════════
// 生命周期
// ════════════════════════════════════════════════════════════

export const meta = {
  title: "API Keys",
  subtitle: "用于 /v1/* 客户端鉴权",
  eyebrow: "ACCESS",
};

export async function render(target) {
  container = target;
  state.loading = true;
  state.error = null;
  paint();

  bindAbort?.abort();
  bindAbort = new AbortController();
  bindSig = { signal: bindAbort.signal };
  const sig = bindSig;

  target.addEventListener("click", async (e) => {
    const el = e.target.closest(
      "[data-act], [data-key-reveal], [data-key-copy], [data-key-rotate], [data-key-edit], [data-key-delete]"
    );
    if (!el) return;
    if (el.dataset.act === "reload") { await load(); paint(); return; }
    if (el.dataset.act === "pick-models") {
      if (createState.allowAll) return;
      openModelPicker({
        initial: createState.picked,
        title: "选择分组限制",
        onConfirm: (selected) => {
          createState.picked = selected;
          syncPreview();
        },
      });
      return;
    }
    if (el.dataset.act === "create-api-key") { await createApiKey(); return; }
    if (el.dataset.keyReveal) { revealApiKey(el.dataset.keyReveal); return; }
    if (el.dataset.keyCopy) { await copyApiKey(el.dataset.keyCopy); return; }
    if (el.dataset.keyRotate) { await rotateApiKey(el.dataset.keyRotate); return; }
    if (el.dataset.keyEdit) { editApiKey(el.dataset.keyEdit); return; }
    if (el.dataset.keyDelete) { await deleteApiKey(el.dataset.keyDelete); return; }
  }, sig);

  target.addEventListener("change", async (e) => {
    if (e.target.id === "api-key-allow-all") {
      createState.allowAll = e.target.checked;
      syncPreview();
      return;
    }
    const toggle = e.target.closest("[data-key-toggle]");
    if (toggle) { await toggleApiKey(toggle.dataset.keyToggle, toggle); return; }
  }, sig);

  /**
   * 创建表单回车 = 提交。
   * ★ 2026-11-23：两个输入框（名称 / 自定义 Key）都是单行，
   *   回车就是「填完了」，不该逼用户挪去点按钮。
   *   排除「自定义 Key」留空回车 —— 那是合法输入（随机生成），所以照常提交。
   */
  target.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter") return;
    if (e.target?.id !== "api-key-name" && e.target?.id !== "api-key-custom") return;
    e.preventDefault();
    await createApiKey();
  }, sig);

  await load();
  paint();
}

export function destroy() {
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  bindSig = null;
  container = null;
}
