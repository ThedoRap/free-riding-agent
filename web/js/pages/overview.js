import { esc } from "../dom.js";
import { apiGet } from "../api.js";
import { createStore } from "../store.js";
import { icon } from "../icons.js";
import { formatUptime, statCard, emptyState, loadingBlock } from "../ui.js";
import { gatewayOpenAIBaseUrl } from "../endpoint-url.js";

/**
 * 总览页（#/overview）：服务状态、账号/模型/中继统计、快捷入口、最近错误。
 */

const store = createStore({ status: null, relays: [], settings: null, loading: true, error: null });
let pollTimer = null;
let unsubscribe = null;
let container = null;
let refreshHandler = null;

/**
 * 服务健康判定。
 *
 * 原来写的是 `d.service.uptimeSec >= 0 ? "在线" : "未知"` —— uptimeSec 恒为非负数，
 * 于是这一格**永远是「在线」**，等于没有状态。现在按真实信号分三档：
 *   · down     取不到 /api/status（refresh 里已经有 error 分支，这里兜底）
 *   · degraded 最近 5 分钟内有错误记录
 *   · healthy  其余
 * 阈值取 5 分钟而不是「最近 10 条里有没有错误」：环形日志里的旧错误不该让
 * 一个新启动的网关一直显示异常。
 */
const DEGRADED_WINDOW_MS = 5 * 60_000;

function serviceHealth(d, now = Date.now()) {
  if (!d || !d.service) return { key: "down", label: "未知", tone: "amber", detail: "未取到状态" };
  const errors = Array.isArray(d.recentErrors) ? d.recentErrors : [];
  const recent = errors.filter((e) => {
    const t = Date.parse(e?.ts);
    return Number.isFinite(t) && now - t <= DEGRADED_WINDOW_MS;
  });
  if (recent.length) {
    return {
      key: "degraded",
      label: "有错误",
      tone: "amber",
      detail: `最近 5 分钟 ${recent.length} 条错误`,
    };
  }
  return { key: "healthy", label: "在线", tone: "green", detail: `启动于 ${esc(d.service.startedAt || "—")}` };
}

/**
 * 「鉴权」一行：显示**实际状态**，不再写「Bearer GATEWAY_API_KEY（如已配置）」。
 *
 * 那句含糊文案有两个毛病：一是「如已配置」把不确定性丢给用户；二是它挂的
 * 判据是 `d.service.version`（只要有版本号就成立），和鉴权开没开毫无关系。
 *
 * 真实来源是 /api/settings 的 gatewayApiKeySet / gatewayApiKeyHint：
 *   · 已设置 → 显示 Bearer + Key 尾号（服务端只存哈希与尾号，前端拿不到明文）
 *   · 未设置 → 明确告警：/v1/* 当前不校验 Key，任何能访问端口的人都能调用
 */
function authText(settings) {
  if (!settings) return `<span class="kv-warn">读取设置失败，无法确认鉴权状态</span>`;
  if (settings.gatewayApiKeySet) {
    // hint 由服务端拼成 `****<尾号>`（settings-service.js），这里直接展示，
    // 不要再补「尾号」二字 —— 否则会读成「尾号 ****abcd」的双重掩码观感。
    const hint = settings.gatewayApiKeyHint ? ` · <code>${esc(settings.gatewayApiKeyHint)}</code>` : "";
    return `<span class="kv-ok">Bearer 已启用${hint}</span>`;
  }
  return `<span class="kv-warn">未启用 · /v1/* 不校验 API Key</span>`;
}

function view(s) {
  if (s.loading && !s.status) {
    return `<div class="page-stack"><div class="panel"><div class="panel-body">${loadingBlock(4)}</div></div></div>`;
  }
  if (s.error && !s.status) {
    return `<div class="panel"><div class="panel-body">${emptyState({
      iconName: "alert",
      title: "无法连接网关",
      text: s.error,
      action: `<button type="button" class="btn btn-primary" data-act="retry">${icon("refresh", 14)} 重试</button>`,
    })}</div></div>`;
  }
  const d = s.status;
  if (!d) return "";
  // 端点地址跟随浏览器访问的 origin：反代走域名、直连走 IP，不写死 127.0.0.1
  const openaiBase = gatewayOpenAIBaseUrl(d.service?.port);
  const relay = d.relay || {};
  const activeRelay = relay.activeRelay;
  const errors = d.recentErrors || [];
  const health = serviceHealth(d);
  const settings = s.settings;
  const cnCount = d.accounts.byFamily?.codebuddy ?? d.accounts.byProvider["codebuddy-cn"] ?? 0;
  const zcCount = d.accounts.byFamily?.zcode || 0;
  const relayCount = s.relays.length;
  const modelTotal = d.models?.total || 0;
  const familyCount = Object.keys(d.accounts.byFamily || {}).length;
  const modelProviderCount = Object.keys(d.models?.byProvider || {}).length;

  return `<div class="page-stack">
    <section class="hero">
      <div class="hero-main">
        <div class="hero-kicker"><span class="status-dot"></span> GATEWAY ONLINE</div>
        <h2 class="hero-title">白嫖 Agent 网关 <span>运行正常</span></h2>
        <p class="hero-sub">统一接入 ${familyCount || "20+"} 个渠道（CodeBuddy / ZCode / Loomy / DuMate / TeleAgent / KimiWork / Cline / Qoder …），提供 OpenAI / Anthropic 双协议端点，并支持多平台中继与出口 IP 绑定。</p>
        <div class="hero-actions" style="margin-top:18px">
          <a class="btn btn-primary btn-lg" href="#/accounts">${icon("plus", 16)} 添加账号</a>
          <a class="btn btn-lg" href="#/relays">${icon("rocket", 16)} 部署中继</a>
        </div>
        <div class="hero-meta">
          <span class="hero-meta-item">运行 ${formatUptime(d.service.uptimeSec)}</span>
          <span class="hero-meta-item">端口 <b>${esc(d.service.port)}</b></span>
          <span class="hero-meta-item">v${esc(d.service.version)}</span>
        </div>
      </div>
      <div class="hero-orb"></div>
    </section>

    <div class="stat-grid">
      ${statCard({ iconName: "users", tone: "", value: d.accounts.total, label: "已连接账号", sub: `覆盖 ${familyCount} 个渠道${cnCount ? ` · CodeBuddy ${cnCount}` : ""}${zcCount ? ` · ZCode ${zcCount}` : ""}` })}
      ${statCard({ iconName: "layers", tone: "purple", value: modelTotal, label: "可用模型", sub: `来自 ${modelProviderCount} 个 provider` })}
      ${statCard({ iconName: "rocket", tone: "green", value: relayCount, label: "已部署中继", sub: activeRelay ? `当前：${activeRelay.name}` : "默认直连" })}
      ${statCard({ iconName: "activity", tone: health.tone, value: health.label, label: "服务状态", sub: health.detail })}
    </div>

    <div class="grid grid-2">
      <section class="panel">
        <div class="panel-head">
          <div><div class="panel-title">快捷操作</div><div class="panel-desc">常用入口，一步直达</div></div>
        </div>
        <div class="panel-body">
          <div class="quick-grid">
            <a class="quick-card" href="#/accounts">${icon("users", 18)}<div><div class="quick-title">添加渠道账号</div><div class="quick-desc">20+ 渠道 · 登录 / API Key / Cookie</div></div></a>
            <a class="quick-card" href="#/accounts">${icon("key", 18)}<div><div class="quick-title">导入其他渠道</div><div class="quick-desc">API Key / Cookie / 浏览器登录</div></div></a>
            <a class="quick-card" href="#/relays">${icon("rocket", 18)}<div><div class="quick-title">部署中继</div><div class="quick-desc">Cloudflare / Vercel / Deno</div></div></a>
            <a class="quick-card" href="#/models">${icon("layers", 18)}<div><div class="quick-title">浏览模型</div><div class="quick-desc">${modelTotal} 个渠道独立模型，跨渠道请建分组</div></div></a>
          </div>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <div><div class="panel-title">最近错误</div><div class="panel-desc">来自网关环形日志（最近 10 条）</div></div>
          <span class="tag">${errors.length ? `${errors.length} 条` : "无"}</span>
        </div>
        <div class="panel-body">
          ${errors.length === 0
            ? emptyState({ iconName: "check", title: "运行平稳", text: "最近没有记录到错误。" })
            : `<div class="error-list">${errors.map((e) => `<div class="error-item">
                <span class="error-time">${esc(String(e.ts || "").slice(11, 19))}</span>
                <span class="error-source">${esc(e.source || "api")}</span>
                <span class="error-message">${esc(e.message || "")}</span>
              </div>`).join("")}</div>`}
        </div>
      </section>
    </div>

    <section class="panel">
      <div class="panel-head">
        <div><div class="panel-title">接入信息</div><div class="panel-desc">客户端使用 OpenAI 兼容协议连接本网关（地址按当前访问地址推导）</div></div>
        <button type="button" class="btn btn-sm" data-copy-text="${esc(openaiBase)}">${icon("copy", 13)} 复制端点</button>
      </div>
      <div class="panel-body">
        <div class="kv-list">
          <div class="kv-row"><span>OpenAI Base URL</span><span>${esc(openaiBase)}</span></div>
          <div class="kv-row"><span>OpenAI Chat</span><span>POST /v1/chat/completions</span></div>
          <div class="kv-row"><span>Anthropic Messages</span><span>POST /v1/messages</span></div>
          <div class="kv-row"><span>Models</span><span>GET /v1/models</span></div>
          <div class="kv-row"><span>鉴权</span><span>${authText(settings)}</span></div>
        </div>
      </div>
    </section>
  </div>`;
}

async function refresh() {
  try {
    // /api/settings 只用 gatewayApiKeySet / gatewayApiKeyHint 两个字段判断鉴权是否启用。
    // 与 status/relays 并行取，不额外增加一次串行等待。
    const [status, relaysData, settings] = await Promise.all([
      apiGet("/api/status"),
      apiGet("/api/relays"),
      apiGet("/api/settings").catch(() => null),
    ]);
    store.set({ status, relays: relaysData.relays || [], settings, loading: false, error: null });
  } catch (err) {
    store.set({ loading: false, error: err.message });
  }
}

function bind() {
  container.addEventListener("click", (event) => {
    if (event.target.closest("[data-act='retry']")) refresh();
  });
  container.addEventListener("click", async (event) => {
    const copyEl = event.target.closest("[data-copy-text]");
    if (!copyEl) return;
    const { copyText } = await import("../dom.js");
    if (await copyText(copyEl.dataset.copyText)) {
      const { toast } = await import("../toast.js");
      toast.success("已复制端点");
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
  pollTimer = setInterval(refresh, 8000);
}

export function destroy() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  if (refreshHandler) document.removeEventListener("app:refresh", refreshHandler);
  refreshHandler = null;
  if (unsubscribe) unsubscribe();
  unsubscribe = null;
  container = null;
}
