import { errorFrameHtml } from "../frame.js";
import { esc, on, copyText } from "../dom.js";
import { apiGet, apiPost, apiPut } from "../api.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { createStore } from "../store.js";
import { formatUptime, emptyState, loadingBlock, errorMessage } from "../ui.js";
import { gatewayOpenAIBaseUrl, isLoopbackBaseUrl } from "../endpoint-url.js";

/**
 * 设置页（#/settings）：面板登录、默认中继、默认 provider、运行信息。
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
    // 错误态保留页面框架（改前裸 panel 让整页塌到 347px）
    return errorFrameHtml("settings", emptyState({
      iconName: "alert",
      title: "设置加载失败",
      text: "无法读取网关设置，请确认服务仍在运行。",
      action: `<button type="button" class="btn btn-primary" data-act="reload">${icon("refresh", 14)} 重试</button>`,
    }));
  }
  const st = s.settings;
  const relayOptions = s.relays
    .filter((r) => r.enabled && !r.mock)
    .map((r) => `<option value="${esc(r.id)}" ${st.defaultRelayId === r.id ? "selected" : ""}>${esc(r.name)} · ${esc(r.type)}</option>`)
    .join("");
  const status = s.status;
  const port = status?.service?.port || 8787;
  // 端点地址按浏览器实际访问的 origin 推导：反代下自动是外网域名，
  // 直连服务器 IP 时就是那个 IP，不再写死 127.0.0.1。
  const openaiBase = gatewayOpenAIBaseUrl(port);
  const showLoopbackHint = isLoopbackBaseUrl(openaiBase) && port;

  // 数据带（task-4 要求每页都有）：表单页的「当前配置状态」本身就是数据。
  // 进来先看这四格，就知道鉴权开没开、面板登录开没开、日志留多久、守卫开没开。
  const authOn = Boolean(st.gatewayApiKeySet);
  const panelOn = Boolean(st.panelAuth?.enabled);
  const retention = st.systemLogRetentionHours ?? 24;
  const guardOn = st.loopGuardEnabled !== false;
  const strip = `<div class="strip">
    <div class="strip-cell">
      <div class="strip-label">/v1/* 鉴权</div>
      <div class="strip-value ${authOn ? "" : "is-bad"}" style="font-size:var(--fs-h2)">${authOn ? "已启用" : "未启用"}</div>
      <div class="strip-sub">${st.gatewayApiKeyHint ? `<code>${esc(st.gatewayApiKeyHint)}</code>` : "Bearer API Key"}</div>
    </div>
    <div class="strip-cell">
      <div class="strip-label">面板登录</div>
      <div class="strip-value" style="font-size:var(--fs-h2)">${panelOn ? "已启用" : "未启用"}</div>
      <div class="strip-sub">${st.panelAuth?.passwordSet ? "密码已设置" : "未设置密码"}</div>
    </div>
    <div class="strip-cell">
      <div class="strip-label">日志保留</div>
      <div class="strip-value">${retention}</div>
      <div class="strip-sub">${Number(retention) === 0 ? "不按时间清理" : "小时"}</div>
    </div>
    <div class="strip-cell">
      <div class="strip-label">循环守卫</div>
      <div class="strip-value" style="font-size:var(--fs-h2)">${guardOn ? "开" : "关"}</div>
      <div class="strip-sub">最多重试 ${st.loopRetryMax ?? 2} 次</div>
    </div>
  </div>`;

  return `<div class="stack">
    ${strip}
    <div class="settings-grid">
    <div class="stack">
      <section class="pnl">
        <div class="pnl-head">
          <div>
            <div class="pnl-title">安全模型</div>
            <div class="pnl-desc">多 API Keys 保护 <code>/v1/*</code>（管理入口在左侧「Key 管理」）；启用面板登录后访问管理台还需要登录会话。服务端只保存哈希与尾号，完整 Key 只在创建时显示一次。</div>
          </div>
        </div>
        <div class="pnl-body is-flush">
      </div>
      </section>

      <section class="pnl">
        <div class="pnl-head">
          <div>
            <div class="pnl-title">面板登录</div>
            <div class="pnl-desc">启用后访问管理台需要用户名密码；<code>/v1/*</code> 仍使用 API Key。</div>
          </div>
        </div>
        <div class="pnl-body is-flush">
        <div class="setting-row">
          <div><div class="setting-label" id="panel-username-label">用户名</div><div class="setting-hint">默认 admin。</div></div>
          <div class="setting-control"><input id="panel-username" type="text" value="${esc(st.panelAuth?.username || "admin")}" autocomplete="username" aria-labelledby="panel-username-label" aria-label="面板登录用户名"></div>
        </div>
        <div class="setting-row">
          <div><div class="setting-label" id="panel-password-label">密码</div><div class="setting-hint">至少 8 位；留空保持不变。</div></div>
          <div class="setting-control"><input id="panel-password" type="password" placeholder="不修改则留空" autocomplete="new-password" aria-labelledby="panel-password-label" aria-label="面板登录密码（留空保持不变）"></div>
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
      </div>
      </section>

      <section class="pnl">
        <div class="pnl-head">
          <div>
            <div class="pnl-title">系统日志</div>
            <div class="pnl-desc">系统日志只保存在内存，最多 2000 条；保存时长到期后自动删除旧条目。设为 0 表示不按时间清理，仍受条数上限约束。</div>
          </div>
        </div>
        <div class="pnl-body is-flush">
        <div class="setting-row">
          <div><div class="setting-label" id="setting-system-log-retention-label">保存时长（小时）</div><div class="setting-hint">默认 24 小时，最长 8760 小时。</div></div>
          <div class="setting-control"><input id="setting-system-log-retention" type="number" min="0" max="8760" step="1" value="${esc(st.systemLogRetentionHours ?? 24)}" aria-labelledby="setting-system-log-retention-label" aria-label="系统日志保存时长（小时）"></div>
        </div>
      </div>
      </section>

      <section class="pnl">
        <div class="pnl-head">
          <div>
            <div class="pnl-title">路由</div>
            <div class="pnl-desc">设置默认中继与默认 provider；未指定时按账号可用性自动选择。</div>
          </div>
        </div>
        <div class="pnl-body is-flush">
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
            <div class="setting-label">输出复读守卫</div>
            <div class="setting-hint">上游模型偶发复读（同一段文字连续重复）时提前截断，避免客户端卡死/空转。判据保守，长分隔线、表格行、日志行不会误伤。</div>
          </div>
          <div class="setting-control">
            <label style="display:flex;align-items:center;gap:8px;font-size:12px">
              <input type="checkbox" id="setting-loop-guard" ${st.loopGuardEnabled !== false ? "checked" : ""}> 启用守卫
            </label>
          </div>
        </div>
        <div class="setting-row">
          <div>
            <div class="setting-label">复读重试次数</div>
            <div class="setting-hint">命中复读后先按扰动参数重发一次再截断；仅对非流式请求生效（流式已向客户端发出内容，重发会拼成两段回答）。每次重试都是一次真实上游消耗，默认 0（只截断）。</div>
          </div>
          <div class="setting-control">
            <select id="setting-loop-retry">
              ${[0, 1, 2].map((n) => `<option value="${n}" ${Number(st.loopRetryCount || 0) === n ? "selected" : ""}>${n}${n === 0 ? " · 只截断" : ` · 重试 ${n} 次`}</option>`).join("")}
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
      </div>
      </section>
    </div>

    <div class="stack">
      <section class="pnl">
        <div class="pnl-head">
          <div>
            <div class="pnl-title">运行信息</div>
          </div>
        </div>
        <div class="pnl-body is-flush">
          <div class="kv-list">
            <div class="kv-row"><span>版本</span><span>v${esc(status?.service?.version || "1.0.0")}</span></div>
            <div class="kv-row"><span>端口</span><span>${esc(port)}</span></div>
            <div class="kv-row"><span>运行时长</span><span>${status ? esc(formatUptime(status.service.uptimeSec)) : "—"}</span></div>
            <div class="kv-row"><span>数据目录</span><span>~/.codebuddy-gateway</span></div>
            <div class="kv-row"><span>中继模式</span><span>${status?.relay?.mode === "relay" ? "中继" : "直连"}</span></div>
          </div>
        </div>
      </section>

      <section class="pnl">
        <div class="pnl-head">
          <div>
            <div class="pnl-title">API 端点</div>
            <div class="pnl-desc">OpenAI 兼容客户端连接地址。按你当前访问面板的地址推导（反向代理下自动跟随域名）。</div>
          </div>
        </div>
        <div class="pnl-body is-flush">
          <div class="kv-list">
            <div class="kv-row"><span>Base URL</span><span>${esc(openaiBase)}</span></div>
            <div class="kv-row"><span>Chat</span><span>POST /v1/chat/completions</span></div>
            <div class="kv-row"><span>Models</span><span>GET /v1/models</span></div>
          </div>
          <button type="button" class="btn btn-secondary btn-block" style="margin-top:14px" data-copy-text="${esc(openaiBase)}">
            ${icon("copy", 14)} 复制 Base URL
          </button>
        </div>
      </section>
    </div>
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
  const loopGuardEnabled = Boolean(container.querySelector("#setting-loop-guard")?.checked);
  const loopRetryCount = Number(container.querySelector("#setting-loop-retry")?.value || 0);
  const systemLogRetentionRaw = container.querySelector("#setting-system-log-retention")?.value ?? "24";
  // Token 节省器（RTK / Caveman / Ponytail）已迁到「实验室」页，此处不再提交，
  // 避免用 undefined 覆盖掉用户在实验室里保存的配置。
  const panelUsername = container.querySelector("#panel-username")?.value.trim() || "admin";
  const panelPassword = container.querySelector("#panel-password")?.value || "";
  const panelEnabled = Boolean(container.querySelector("#panel-enabled")?.checked);
  const body = {
    defaultRelayId,
    defaultProvider,
    groupOnly,
    loopGuardEnabled,
    loopRetryCount,
    systemLogRetentionHours: systemLogRetentionRaw === "" ? 24 : Number(systemLogRetentionRaw),
    panelAuth: { enabled: panelEnabled, username: panelUsername },
  };
  if (panelPassword) body.panelAuth.password = panelPassword;
  store.set({ saving: true });
  try {
    const settings = await apiPut("/api/settings", body);
    store.set({ settings, saving: false });
    toast.success("设置已保存");
  } catch (err) {
    store.set({ saving: false });
    toast.error(errorMessage(err));
  }
}

function bind() {
  on(container, "click", "[data-act='reload']", () => refresh());
  on(container, "click", "[data-act='save']", () => save());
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
