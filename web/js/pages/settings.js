import { esc, on, copyText } from "../dom.js";
import { apiGet, apiPost, apiPut } from "../api.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { createStore } from "../store.js";
import { formatUptime, emptyState, loadingBlock, errorMessage } from "../ui.js";

/**
 * 设置页（#/settings）：面板登录、Loomy 签名、默认中继、默认 provider、运行信息。
 * API Key 管理已拆到独立页（#/apikeys，2026-10-27）。
 */

const store = createStore({
  settings: null,
  relays: [],
  status: null,
  loading: true,
  saving: false,
});

let container = null;
let unsubscribe = null;
let refreshHandler = null;

function view(s) {
  if (s.loading && !s.settings) {
    return `<div class="panel"><div class="panel-body">${loadingBlock(4)}</div></div>`;
  }
  if (!s.settings) {
    return `<div class="panel"><div class="panel-body">${emptyState({
      iconName: "alert",
      title: "设置加载失败",
      text: "无法读取网关设置，请确认服务仍在运行。",
      action: `<button type="button" class="btn btn-primary" data-act="reload">${icon("refresh", 14)} 重试</button>`,
    })}</div></div>`;
  }
  const st = s.settings;
  const relayOptions = s.relays
    .filter((r) => r.enabled && !r.mock)
    .map((r) => `<option value="${esc(r.id)}" ${st.defaultRelayId === r.id ? "selected" : ""}>${esc(r.name)} · ${esc(r.type)}</option>`)
    .join("");
  const status = s.status;
  const port = status?.service?.port || 8787;

  return `<div class="settings-grid">
    <div class="page-stack">
      <section class="panel settings-card">
        <h3>安全模型</h3>
        <p>多 API Keys 保护 <code>/v1/*</code>（管理入口在左侧「Key 管理」）；启用面板登录后访问管理台还需要登录会话。服务端只保存哈希与尾号，完整 Key 只在创建时显示一次。</p>
      </section>

      <section class="panel settings-card">
        <h3>Loomy 登录签名</h3>
        <p>Loomy 登录已内置官方客户端的公开签名常量，通常无需填写。只有需要覆盖上游常量时才填写；自定义值只保存在本机加密文件，页面不会回显。</p>
        <div class="setting-row">
          <div><div class="setting-label">AK ID</div><div class="setting-hint">${st.loomyAkSet ? "已配置自定义常量。" : "使用内置客户端常量。"}</div></div>
          <div class="setting-control"><input id="loomy-ak-id" type="text" placeholder="留空使用内置常量" autocomplete="off"></div>
        </div>
        <div class="setting-row">
          <div><div class="setting-label">AK Secret</div><div class="setting-hint">与 AK ID 同时填写才会保存。</div></div>
          <div class="setting-control"><input id="loomy-ak-secret" type="password" placeholder="留空使用内置常量" autocomplete="new-password"></div>
        </div>
        ${st.loomyAkSet ? `<div class="setting-row"><div><div class="setting-label">清除</div><div class="setting-hint">删除本机保存的 Loomy 签名常量。</div></div><div class="setting-control"><button type="button" class="btn btn-sm" data-act="loomy-ak-clear">清除 AK/SK</button></div></div>` : ""}
      </section>

      <section class="panel settings-card">
        <h3>面板登录</h3>
        <p>启用后访问管理台需要用户名密码；<code>/v1/*</code> 仍使用 API Key。</p>
        <div class="setting-row">
          <div><div class="setting-label">用户名</div><div class="setting-hint">默认 admin。</div></div>
          <div class="setting-control"><input id="panel-username" type="text" value="${esc(st.panelAuth?.username || "admin")}" autocomplete="username"></div>
        </div>
        <div class="setting-row">
          <div><div class="setting-label">密码</div><div class="setting-hint">至少 8 位；留空保持不变。</div></div>
          <div class="setting-control"><input id="panel-password" type="password" placeholder="不修改则留空" autocomplete="new-password"></div>
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">启用面板登录</div>
            <div class="setting-hint">${st.panelAuth?.passwordSet ? "密码已设置。" : "尚未设置密码，启用前需先设置。"}</div>
          </div>
          <div class="setting-control">
            <label style="display:flex;align-items:center;gap:8px;font-size:12px">
              <input type="checkbox" id="panel-enabled" ${st.panelAuth?.enabled ? "checked" : ""}> 启用
            </label>
            ${st.panelAuth?.enabled ? `<button type="button" class="btn btn-sm" data-act="panel-logout">退出面板登录</button>` : ""}
          </div>
        </div>
      </section>

      <section class="panel settings-card">
        <h3>系统日志</h3>
        <p>系统日志只保存在内存，最多 2000 条；保存时长到期后自动删除旧条目。设为 0 表示不按时间清理，仍受条数上限约束。</p>
        <div class="setting-row">
          <div><div class="setting-label">保存时长（小时）</div><div class="setting-hint">默认 24 小时，最长 8760 小时。</div></div>
          <div class="setting-control"><input id="setting-system-log-retention" type="number" min="0" max="8760" step="1" value="${esc(st.systemLogRetentionHours ?? 24)}"></div>
        </div>
      </section>

      <section class="panel settings-card">
        <h3>路由</h3>
        <p>设置默认中继与默认 provider；未指定时按账号可用性自动选择。</p>
        <div class="setting-row">
          <div>
            <div class="setting-label">默认中继</div>
            <div class="setting-hint">聊天与用量请求可经中继转发；OAuth 始终直连。</div>
          </div>
          <div class="setting-control">
            <select id="setting-default-relay">
              <option value="">直连（不使用中继）</option>
              ${relayOptions}
            </select>
          </div>
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">默认 provider</div>
            <div class="setting-hint">auto 会优先使用当前可用账号。</div>
          </div>
          <div class="setting-control">
            <select id="setting-default-provider">
              <option value="auto" ${st.defaultProvider === "auto" ? "selected" : ""}>auto · 自动选择</option>
              <option value="codebuddy" ${st.defaultProvider === "codebuddy" ? "selected" : ""}>codebuddy · CN + International 聚合</option>
              <option value="codebuddy-cn" ${st.defaultProvider === "codebuddy-cn" || st.defaultProvider === "cn" ? "selected" : ""}>codebuddy-cn · 仅 CN</option>
              <option value="codebuddy-intl" ${st.defaultProvider === "codebuddy-intl" || st.defaultProvider === "intl" ? "selected" : ""}>codebuddy-intl · 仅 International</option>
              <option value="zcode" ${st.defaultProvider === "zcode" ? "selected" : ""}>zcode · Z.AI + BigModel</option>
              <option value="zcode-zai" ${st.defaultProvider === "zcode-zai" ? "selected" : ""}>zcode-zai · Z.AI</option>
              <option value="zcode-bigmodel" ${st.defaultProvider === "zcode-bigmodel" ? "selected" : ""}>zcode-bigmodel · 智谱</option>
              <option value="loomy" ${st.defaultProvider === "loomy" ? "selected" : ""}>loomy · 讯飞 Loomy</option>
              <option value="minimax" ${st.defaultProvider === "minimax" ? "selected" : ""}>minimax · MiniMax Code</option>
              <option value="xiaohuanxiong" ${st.defaultProvider === "xiaohuanxiong" ? "selected" : ""}>xiaohuanxiong · 商汤小浣熊</option>
              <option value="trae" ${st.defaultProvider === "trae" ? "selected" : ""}>trae · Trae Work (SOLO)</option>
              <option value="qoder" ${st.defaultProvider === "qoder" ? "selected" : ""}>qoder · 国内 + 国际聚合</option>
              <option value="qoder-cn" ${st.defaultProvider === "qoder-cn" ? "selected" : ""}>qoder-cn · 国内版</option>
              <option value="qoder-intl" ${st.defaultProvider === "qoder-intl" ? "selected" : ""}>qoder-intl · 国际版</option>
              <option value="opencode" ${st.defaultProvider === "opencode" ? "selected" : ""}>opencode · Zen + Go</option>
              <option value="opencode-zen" ${st.defaultProvider === "opencode-zen" ? "selected" : ""}>opencode-zen · Zen</option>
              <option value="opencode-go" ${st.defaultProvider === "opencode-go" ? "selected" : ""}>opencode-go · Go</option>
            </select>
          </div>
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">仅暴露手动配置的模型</div>
            <div class="setting-hint">开启后公开 API 只显示/允许调用手动模型分组，隐藏内置模型目录与自定义渠道。管理台建组不受影响。</div>
          </div>
          <div class="setting-control">
            <label style="display:flex;align-items:center;gap:8px;font-size:12px">
              <input type="checkbox" id="setting-group-only" ${st.groupOnly ? "checked" : ""}> 仅手动分组
            </label>
          </div>
        </div>
        <div class="save-bar">
          <span class="save-note">保存后立即生效，无需重启。</span>
          <button type="button" class="btn btn-primary" data-act="save" ${s.saving ? "disabled" : ""}>
            ${icon(s.saving ? "refresh" : "check", 14)} ${s.saving ? "保存中…" : "保存设置"}
          </button>
        </div>
      </section>
    </div>

    <div class="page-stack">
      <section class="panel settings-card">
        <h3>运行信息</h3>
        <div class="kv-list" style="margin-top:14px">
          <div class="kv-row"><span>版本</span><span>v${esc(status?.service?.version || "1.0.0")}</span></div>
          <div class="kv-row"><span>端口</span><span>${esc(port)}</span></div>
          <div class="kv-row"><span>运行时长</span><span>${status ? esc(formatUptime(status.service.uptimeSec)) : "—"}</span></div>
          <div class="kv-row"><span>数据目录</span><span>~/.codebuddy-gateway</span></div>
          <div class="kv-row"><span>中继模式</span><span>${status?.relay?.mode === "relay" ? "中继" : "直连"}</span></div>
        </div>
      </section>

      <section class="panel settings-card">
        <h3>API 端点</h3>
        <p>OpenAI 兼容客户端连接地址。</p>
        <div class="kv-list" style="margin-top:14px">
          <div class="kv-row"><span>Base URL</span><span>http://127.0.0.1:${esc(port)}/v1</span></div>
          <div class="kv-row"><span>Chat</span><span>POST /v1/chat/completions</span></div>
          <div class="kv-row"><span>Models</span><span>GET /v1/models</span></div>
        </div>
        <button type="button" class="btn btn-secondary btn-block" style="margin-top:14px" data-copy-text="http://127.0.0.1:${esc(port)}/v1">
          ${icon("copy", 14)} 复制 Base URL
        </button>
      </section>
    </div>
  </div>`;
}

async function refresh() {
  try {
    const [settings, relaysData, status] = await Promise.all([
      apiGet("/api/settings"),
      apiGet("/api/relays"),
      apiGet("/api/status"),
    ]);
    store.set({
      settings,
      relays: relaysData.relays || [],
      status,
      loading: false,
    });
  } catch (err) {
    store.set({ loading: false });
    toast.error(errorMessage(err));
  }
}

async function save() {
  const defaultRelayId = container.querySelector("#setting-default-relay").value || null;
  const defaultProvider = container.querySelector("#setting-default-provider").value;
  const groupOnly = Boolean(container.querySelector("#setting-group-only")?.checked);
  const systemLogRetentionRaw = container.querySelector("#setting-system-log-retention")?.value ?? "24";
  // Token 节省器（RTK / Caveman / Ponytail）已迁到「实验室」页，此处不再提交，
  // 避免用 undefined 覆盖掉用户在实验室里保存的配置。
  const panelUsername = container.querySelector("#panel-username")?.value.trim() || "admin";
  const panelPassword = container.querySelector("#panel-password")?.value || "";
  const panelEnabled = Boolean(container.querySelector("#panel-enabled")?.checked);
  const loomyAkId = container.querySelector("#loomy-ak-id")?.value.trim() || "";
  const loomyAkSecret = container.querySelector("#loomy-ak-secret")?.value.trim() || "";
  const body = {
    defaultRelayId,
    defaultProvider,
    groupOnly,
    systemLogRetentionHours: systemLogRetentionRaw === "" ? 24 : Number(systemLogRetentionRaw),
    panelAuth: { enabled: panelEnabled, username: panelUsername },
  };
  if (panelPassword) body.panelAuth.password = panelPassword;
  if (loomyAkId || loomyAkSecret) {
    body.loomyAkId = loomyAkId;
    body.loomyAkSecret = loomyAkSecret;
  }
  store.set({ saving: true });
  try {
    const settings = await apiPut("/api/settings", body);
    store.set({ settings, saving: false });
    const loomyIdInput = container.querySelector("#loomy-ak-id");
    const loomySecretInput = container.querySelector("#loomy-ak-secret");
    if (loomyIdInput) loomyIdInput.value = "";
    if (loomySecretInput) loomySecretInput.value = "";
    toast.success("设置已保存");
  } catch (err) {
    store.set({ saving: false });
    toast.error(errorMessage(err));
  }
}

function bind() {
  on(container, "click", "[data-act='reload']", () => refresh());
  on(container, "click", "[data-act='save']", () => save());
  on(container, "click", "[data-act='loomy-ak-clear']", async () => {
    try {
      const settings = await apiPut("/api/settings", { loomyAkClear: true });
      store.set({ settings });
      toast.success("已清除 Loomy AK/SK");
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
  on(container, "click", "[data-act='panel-logout']", async () => {
    try {
      await apiPost("/api/auth/logout", {});
      window.location.reload();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
  on(container, "click", "[data-copy-text]", async (_e, el) => {
    if (await copyText(el.dataset.copyText)) toast.success("已复制 Base URL");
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
