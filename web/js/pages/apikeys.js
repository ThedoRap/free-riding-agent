import { errorFrameHtml } from "../frame.js";
import { esc, on, copyText } from "../dom.js";
import { apiGet, apiPost, apiPut, apiDelete } from "../api.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { createStore } from "../store.js";
import { openModal, confirmModal } from "../components/modal.js";
import { emptyState, loadingBlock, errorMessage } from "../ui.js";

/**
 * Key 管理页（#/apikeys）：从设置页拆出（2026-10-27）。
 * API Key 的创建 / 启停 / 重置 / 编辑分组限制 / 删除。
 */

const store = createStore({
  apiKeys: [],
  groups: [],
  loading: true,
  // 最近一次 refresh() 的失败原因；成功时清回 null
  error: null,
});

let container = null;
let unsubscribe = null;
let refreshHandler = null;

function view(s) {
  if (s.loading) {
    return `<div class="pnl"><div class="pnl-body">${loadingBlock(4)}</div></div>`;
  }
  // 请求失败且没有任何 Key 时显示错误框架，而不是「还没有 API Key」。
  if (s.error && !(s.apiKeys || []).length) {
    return errorFrameHtml("apikeys", emptyState({
      iconName: "alert",
      title: "API Key 加载失败",
      text: s.error,
      action: `<button type="button" class="btn btn-primary" data-act="reload">${icon("refresh", 14)} 重试</button>`,
    }));
  }
  const keys = s.apiKeys || [];
  const enabledN = keys.filter((k) => k.enabled !== false).length;
  const restrictedN = keys.filter((k) => !(k.models || []).includes("*")).length;
  return `<div class="stack">
    <div class="strip">
      <div class="strip-cell">
        <div class="strip-label">API Key</div>
        <div class="strip-value">${keys.length}</div>
        <div class="strip-sub">客户端鉴权</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">启用</div>
        <div class="strip-value">${enabledN}</div>
        <div class="strip-sub">已停用 ${keys.length - enabledN}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">限制模型</div>
        <div class="strip-value">${restrictedN}</div>
        <div class="strip-sub">${keys.length - restrictedN} 个全部放行</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">鉴权</div>
        <div class="strip-value" style="font-size:var(--fs-h2)">${keys.length ? "已启用" : "未配置"}</div>
        <div class="strip-sub">/v1/* 请求头</div>
      </div>
    </div>

    <section class="pnl">
      <div class="pnl-head">
        <div>
          <div class="pnl-title">API Keys</div>
          <div class="pnl-desc">用于 <code>/v1/*</code> 客户端鉴权 · 服务端只保存哈希与尾号，完整 Key 只在创建时显示一次</div>
        </div>
      </div>
      ${keys.length === 0
        ? `<div class="pnl-body">${emptyState({
          iconName: "key",
          title: "还没有 API Key",
          text: "创建后客户端使用 Authorization: Bearer sk-fgw-… 调用 /v1/* 接口。",
        })}</div>`
        : `<div class="tbl-wrap"><table class="tbl key-tbl">
            <thead><tr><th>名称</th><th>Key</th><th>模型范围</th><th>状态</th><th></th></tr></thead>
            <tbody>${keys.map((key) => `<tr>
              <td class="akey-name">${esc(key.name)}</td>
              <td class="col-mono">••••${esc(key.tail)}</td>
              <td class="akey-models">${(key.models || []).includes("*") ? `<span class="bdg is-plain is-muted">全部模型</span>` : (key.models || []).map((m) => `<span class="bdg is-plain">${esc(m)}</span>`).join(" ")}</td>
              <td><label class="switch" title="${key.enabled ? "已启用" : "已停用"}">
                <input type="checkbox" data-key-toggle="${esc(key.id)}" ${key.enabled ? "checked" : ""} aria-label="启用或停用 ${esc(key.name)}">
                <span class="slider"></span>
              </label></td>
              <td><div class="rl-actions">
                ${key.key
                  ? `<button type="button" class="icon-x" data-key-reveal="${esc(key.id)}" title="查看完整 Key" aria-label="查看 ${esc(key.name)} 的完整 Key">${icon("search", 13)}</button>`
                  : `<button type="button" class="icon-x" data-key-rotate="${esc(key.id)}" title="旧 Key 无明文留存，重置生成新密钥" aria-label="重置 ${esc(key.name)} 的 Key">${icon("refresh", 13)}</button>`}
                <button type="button" class="icon-x" data-key-edit="${esc(key.id)}" title="编辑名称与模型限制" aria-label="编辑 ${esc(key.name)}">${icon("edit", 13)}</button>
                <button type="button" class="icon-x is-danger" data-key-delete="${esc(key.id)}" aria-label="删除 ${esc(key.name)}">${icon("trash", 13)}</button>
              </div></td>
            </tr>`).join("")}</tbody>
          </table></div>`}
    </section>

    <section class="pnl">
      <div class="pnl-head">
        <div><div class="pnl-title">创建 Key</div><div class="pnl-desc">名称用于识别；Key 可自定义或留空随机生成</div></div>
      </div>
      <div class="pnl-body">
        <div class="grid grid-2">
          <div class="form-row"><label for="api-key-name">名称</label><input class="inp" id="api-key-name" type="text" placeholder="例如：claude-code" autocomplete="off" aria-label="Key 名称"></div>
          <div class="form-row"><label for="api-key-custom">Key（留空随机生成）</label>
            <input class="inp" id="api-key-custom" type="text" placeholder="sk-fgw-…（可自定义，8-128 位字母数字-_）" autocomplete="off" spellcheck="false" aria-label="自定义 Key（留空随机生成）">
          </div>
        </div>
        <div class="form-row" style="margin-top:var(--s3)">
          <label class="akey-check">
            <input type="checkbox" id="api-key-allow-all" checked> 允许调用全部模型（不按分组限制）
          </label>
          <div id="api-key-group-block" style="margin-top:var(--s2)">
            <button type="button" class="btn-x is-sm" data-act="pick-models">${icon("search", 12)} 选择分组</button>
            <span class="mdl-none" id="api-key-models-preview" style="margin-left:var(--s2)">全部模型（不限制）</span>
          </div>
          <p class="form-hint">取消勾选后可按分组限制调用范围；一个分组都不选 = 该 Key 无法调用任何模型。</p>
        </div>
        <button type="button" class="btn-x is-primary" style="margin-top:var(--s3)" data-act="create-api-key">${icon("plus", 14)} 创建 API Key</button>
      </div>
    </section>
  </div>`;
}

async function refresh() {
  try {
    // 不能给每个请求单独 .catch(() => 空结构) —— 那样 Promise.all 永远不抛错，
    // 下面的 catch 分支形同虚设，API 500 时会静默渲染成「还没有 API Key」。
    // groups 是辅助数据，它失败不该让整页报错，所以只给它兜底。
    const [keysData, groupsData] = await Promise.all([
      apiGet("/api/api-keys"),
      apiGet("/api/groups").catch(() => ({ groups: [] })),
    ]);
    store.set({
      apiKeys: keysData.keys || [],
      groups: groupsData.groups || [],
      loading: false,
      error: null,
    });
  } catch (err) {
    store.set({ loading: false, error: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

// 创建表单的模型限制状态（勾选「全部模型」= ["*"]；否则按所选分组）
const apiKeyCreate = { allowAll: true, picked: [] };

function syncApiKeyPreview() {
  const preview = container.querySelector("#api-key-models-preview");
  if (preview) preview.textContent = apiKeyCreate.allowAll ? "全部模型（不限制）" : apiKeyCreate.picked.join(", ") || "未选择（将无法调用任何模型）";
}

function showCreatedKey(key) {
  const modal = openModal(
    `<p class="modal-message">请立即复制并妥善保存。关闭后无法再次查看完整 Key。</p>
     <code class="auth-url" style="display:block">${esc(key)}</code>
     <div class="modal-actions">
       <button type="button" class="btn" data-copy-created-key>${icon("copy", 13)} 复制</button>
       <button type="button" class="btn btn-primary" data-act="close">关闭</button>
     </div>`,
    { title: "API Key 已创建" }
  );
  modal.overlay.addEventListener("click", async (event) => {
    if (event.target.closest("[data-copy-created-key]")) {
      if (await copyText(key)) toast.success("已复制 API Key");
    }
  });
}

function pickerRows(rows, sectionKey) {
  return rows.map((row) => `<label class="model-picker-row" data-picker-row>
    <input type="checkbox" data-model-pick="${esc(row.value)}" data-picker-section="${esc(sectionKey)}">
    <span class="model-picker-name">${esc(row.label)}</span>
    <span class="model-picker-meta mono">${esc(row.meta)}</span>
  </label>`).join("");
}

function openModelPicker({ initial = [], onConfirm = null, title = "选择分组限制" } = {}) {
  const s = store.get();
  const groups = (s.groups || []).map((group) => ({
    value: group.name,
    label: group.name,
    meta: `分组 · ${group.members.length} 个成员`,
  }));
  if (groups.length === 0) {
    toast.error("还没有手动分组，请先到「分组管理」创建");
    return null;
  }
  const selection = new Set(initial);
  const html = `<div class="model-picker">
    <div class="model-picker-search">
      ${icon("search", 15)}
      <input type="search" id="model-picker-search" placeholder="搜索分组…" autocomplete="off" data-autofocus>
    </div>
    <div class="model-picker-toolbar">
      <button type="button" class="btn btn-sm" data-picker-all>${icon("check", 12)} 全选</button>
      <button type="button" class="btn btn-sm" data-picker-none>清空</button>
    </div>
    <div class="model-picker-list">
      <div class="model-picker-section">手动分组（${groups.length}）</div>
      ${pickerRows(groups, "group")}
    </div>
    <div class="model-picker-foot">
      <span class="muted" data-picker-count></span>
      <button type="button" class="btn btn-primary btn-sm" data-picker-confirm>确定</button>
    </div>
  </div>`;
  const modal = openModal(html, { title, subtitle: "可多选分组；该 Key 只能调用所选分组" });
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
  });

  overlay.addEventListener("input", (event) => {
    if (event.target.id !== "model-picker-search") return;
    const query = event.target.value.trim().toLowerCase();
    for (const row of overlay.querySelectorAll("[data-picker-row]")) {
      const text = row.textContent.toLowerCase();
      row.style.display = !query || text.includes(query) ? "" : "none";
    }
  });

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
  });
  return modal;
}

/** 编辑 API Key：弹窗改名称 + 重选分组限制。
 *
 * 「全部模型」是一个独立状态（服务端存 ["*"]），不能和「未选择任何分组」混淆：
 *   - 当前是全部 → 打开时保持「全部」，除非用户主动改成按分组限制
 *   - 当前按分组 → 回填已选分组，勾选状态在弹窗间保持
 */
function editApiKey(id) {
  const key = store.get().apiKeys.find((k) => k.id === id);
  if (!key) return;
  const allGroups = (store.get().groups || []).map((g) => g.name);
  // 已有配置里可能有分组被删掉了，只保留仍存在的，避免保存时报错
  const currentModels = key.models.includes("*")
    ? []
    : key.models.filter((m) => allGroups.includes(m));
  let allowAll = key.models.includes("*");
  let picked = currentModels;

  const previewText = () => (allowAll ? "全部模型（不限制）" : picked.join(", ") || "未选择");

  const html = `<div style="display:flex;flex-direction:column;gap:10px">
    <div class="form-row"><label>名称</label><input id="key-edit-name" type="text" value="${esc(key.name)}" autocomplete="off"></div>
    <div class="form-row">
      <label style="display:flex;align-items:center;gap:8px;font-size:12px;margin-bottom:8px">
        <input type="checkbox" id="key-edit-allow-all" ${allowAll ? "checked" : ""}> 允许调用全部模型（不按分组限制）
      </label>
      <div id="key-edit-group-block" style="${allowAll ? "opacity:.45;pointer-events:none" : ""}">
        <button type="button" class="btn btn-sm" id="key-edit-pick">${icon("search", 13)} 选择分组</button>
        <div class="muted" id="key-edit-models-preview" style="font-size:11px;margin-top:6px">${esc(previewText())}</div>
      </div>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn" data-act="close">取消</button>
      <button type="button" class="btn btn-primary" data-modal-confirm data-autofocus>保存</button>
    </div>
  </div>`;
  const modal = openModal(html, { title: `编辑 API Key · ${key.name}` });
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
  });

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
  });

  overlay.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-modal-confirm]");
    if (!btn) return;
    const name = overlay.querySelector("#key-edit-name")?.value.trim() || key.name;
    try {
      const models = allowAll ? ["*"] : picked;
      await apiPut(`/api/api-keys/${id}`, { name, models });
      toast.success(`Key 已更新（${allowAll ? "全部模型" : `${picked.length} 个分组`}）`);
      modal.close();
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
}

async function createApiKey() {
  const name = container.querySelector("#api-key-name")?.value.trim();
  const customKey = container.querySelector("#api-key-custom")?.value.trim();
  if (!name) {
    toast.error("请填写 Key 名称");
    return;
  }
  const models = apiKeyCreate.allowAll ? ["*"] : [...apiKeyCreate.picked];
  try {
    const data = await apiPost("/api/api-keys", { name, models, key: customKey || undefined });
    apiKeyCreate.picked = [];
    apiKeyCreate.allowAll = true;
    const nameInput = container.querySelector("#api-key-name");
    if (nameInput) nameInput.value = "";
    const keyInput = container.querySelector("#api-key-custom");
    if (keyInput) keyInput.value = "";
    showCreatedKey(data.key);
    await refresh();
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

/** 重置旧 Key：换新密钥（旧密钥立即失效），名称/分组/开关保留。 */
async function rotateApiKey(id) {
  const key = store.get().apiKeys.find((k) => k.id === id);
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
    await refresh();
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

/** 查看 Key 明文（自建网关落盘，可随时回看；legacy 无明文提示重建）。 */
function revealApiKey(id) {
  const key = store.get().apiKeys.find((k) => k.id === id);
  if (!key) return;
  if (!key.key) {
    toast.error("该 Key 创建于明文留存功能之前，无法回显，请删除后重建");
    return;
  }
  const modal = openModal(
    `<code class="auth-url" style="display:block;word-break:break-all">${esc(key.key)}</code>
     <div class="modal-actions">
       <button type="button" class="btn" data-copy-reveal-key>${icon("copy", 13)} 复制</button>
       <button type="button" class="btn btn-primary" data-act="close">关闭</button>
     </div>`,
    { title: `API Key · ${key.name}` }
  );
  modal.overlay.addEventListener("click", async (event) => {
    if (event.target.closest("[data-copy-reveal-key]")) {
      if (await copyText(key.key)) toast.success("已复制 API Key");
    }
  });
}

async function deleteApiKey(id) {
  const ok = await confirmModal({ title: "删除 API Key", message: "使用该 Key 的客户端将立即失效。", confirmText: "删除", danger: true });
  if (!ok) return;
  try {
    await apiDelete(`/api/api-keys/${id}`);
    toast.success("API Key 已删除");
    await refresh();
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

function bind() {
  on(container, "change", "#api-key-allow-all", (_e, el) => {
    apiKeyCreate.allowAll = el.checked;
    const block = container.querySelector("#api-key-group-block");
    if (block) {
      block.style.opacity = el.checked ? "0.45" : "";
      block.style.pointerEvents = el.checked ? "none" : "";
    }
    syncApiKeyPreview();
  });
  // 错误态的「重试」按钮。
  // 少这一个监听器时：错误态渲染出了 data-act="reload" 的按钮，
  // 但点击后没有任何请求发出（实测点后请求数 = 0），
  // 用户只能刷新整页。其它 11 页的状态视图都有这条绑定，唯独这里漏了。
  on(container, "click", "[data-act='reload']", () => refresh());
  on(container, "click", "[data-act='pick-models']", () => {
    if (apiKeyCreate.allowAll) return;
    openModelPicker({
      initial: apiKeyCreate.picked,
      title: "选择分组限制",
      onConfirm: (selected) => {
        apiKeyCreate.picked = selected;
        syncApiKeyPreview();
      },
    });
  });
  on(container, "click", "[data-act='create-api-key']", () => createApiKey());
  on(container, "click", "[data-key-reveal]", (_e, el) => revealApiKey(el.dataset.keyReveal));
  on(container, "click", "[data-key-rotate]", (_e, el) => rotateApiKey(el.dataset.keyRotate));
  on(container, "click", "[data-key-edit]", (_e, el) => editApiKey(el.dataset.keyEdit));
  on(container, "click", "[data-key-delete]", (_e, el) => deleteApiKey(el.dataset.keyDelete));
  on(container, "change", "[data-key-toggle]", async (_e, el) => {
    try {
      await apiPut(`/api/api-keys/${el.dataset.keyToggle}/enabled`, { enabled: el.checked });
      toast.success(el.checked ? "Key 已启用" : "Key 已停用");
    } catch (err) {
      toast.error(errorMessage(err));
      el.checked = !el.checked;
    }
  });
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
