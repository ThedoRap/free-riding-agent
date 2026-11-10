import { errorFrameHtml } from "../frame.js";
import { esc } from "../dom.js";
import { apiGet } from "../api.js";
import { createStore } from "../store.js";
import { icon } from "../icons.js";
import { formatUptime, emptyState, loadingBlock } from "../ui.js";
import { gatewayOpenAIBaseUrl } from "../endpoint-url.js";

/**
 * 总览页（#/overview）
 *
 * ── 重构要点（task-4）────────────────────────────────────────
 * 1. 删掉 hero 大卡：渐变底 + 光斑 orb + 27px 标题，占了 320px 竖向空间，
 *    却没承载任何一个「数字」。仪表盘的第一屏应该先给数据。
 * 2. 用**数据带**（.strip）取代它：4 个指标横排，数字等宽右对齐。
 * 3. 快捷操作从 4 张卡片改成一行按钮 —— 它是入口，不是内容。
 * 4. 接入信息与最近错误并排两栏，都是「键值/列表」，用紧凑行而非大面板。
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
  if (!d || !d.service) return { key: "down", label: "未知", tone: "is-warn", detail: "未取到状态" };
  const errors = Array.isArray(d.recentErrors) ? d.recentErrors : [];
  const recent = errors.filter((e) => {
    const t = Date.parse(e?.ts);
    return Number.isFinite(t) && t <= now && now - t <= DEGRADED_WINDOW_MS;
  });
  if (recent.length) {
    return {
      key: "degraded",
      label: "有错误",
      tone: "is-warn",
      detail: `最近 5 分钟 ${recent.length} 条`,
    };
  }
  return { key: "healthy", label: "在线", tone: "", detail: formatUptime(d.service?.uptimeSec) };
}

/**
 * 「鉴权」一行：显示**实际状态**，不再写「Bearer GATEWAY_API_KEY（如已配置）」。
 *
 * 那句含糊文案有两个毛病：一是「如已配置」把不确定性丢给用户；二是它挂的
 * 判据是 `d.service.version`（只要有版本号就成立），和鉴权开没开毫无关系。
 *
 * 真实来源是 /api/settings 的 gatewayApiKeySet / gatewayApiKeyHint。
 * hint 已由服务端拼成 `****<尾号>`，这里直接展示，不再补「尾号」二字。
 */
function authState(settings) {
  if (!settings) return { text: "读取失败", tone: "is-warn" };
  if (settings.gatewayApiKeySet) {
    return { text: "已启用", hint: settings.gatewayApiKeyHint || "", tone: "is-ok" };
  }
  return { text: "未启用", hint: "/v1/* 不校验 Key", tone: "is-bad" };
}

/** 数据带单元格：标签 11 / 数值 28 等宽右对齐 / 辅助 11 */
function stripCell({ label, value, sub, tone }) {
  return `<div class="strip-cell">
    <div class="strip-label">${esc(label)}</div>
    <div class="strip-value ${tone || ""}">${esc(String(value))}</div>
    <div class="strip-sub">${esc(sub || "")}</div>
  </div>`;
}

function view(s) {
  if (s.loading && !s.status) {
    return `<div class="stack"><div class="pnl"><div class="pnl-body">${loadingBlock(4)}</div></div></div>`;
  }
  if (s.error && !s.status) {
    // 错误态保留页面框架（改前裸 pnl 让整页塌到 333px）。
    // overview 的框架含数据带位 + 工具条位 + ov-grid 位，与正常态一致。
    return errorFrameHtml("overview", emptyState({
      iconName: "alert",
      title: "无法连接网关",
      text: s.error,
      action: `<button type="button" class="btn-x is-primary" data-act="retry">重试</button>`,
    }));
  }
  const d = s.status;
  if (!d) return "";

  const openaiBase = gatewayOpenAIBaseUrl(d.service?.port);
  const relay = d.relay || {};
  const activeRelay = relay.activeRelay;
  const errors = d.recentErrors || [];
  const health = serviceHealth(d);
  const auth = authState(s.settings);
  const familyCount = Object.keys(d.accounts?.byFamily || {}).length;
  const modelProviderCount = Object.keys(d.models?.byProvider || {}).length;
  const relayCount = s.relays.length;
  const modelTotal = d.models?.total || 0;

  return `<div class="stack">
    <div class="strip">
      ${/* 全部字段加兜底：/api/status 返回 data 缺字段时，
             可选链能防崩溃但会让 undefined 直接渲染到界面
             （实测会出现「账号 undefined」「端口 undefined」「vundefined」）。 */ ""}
      ${stripCell({ label: "账号", value: d.accounts?.total ?? "—", sub: `覆盖 ${familyCount} 个渠道` })}
      ${stripCell({ label: "模型", value: modelTotal, sub: `来自 ${modelProviderCount} 个渠道` })}
      ${stripCell({ label: "中继", value: relayCount, sub: activeRelay ? activeRelay.name : "默认直连" })}
      ${stripCell({ label: "服务", value: health.label, sub: health.detail, tone: health.tone })}
      ${stripCell({ label: "端口", value: d.service?.port ?? "—", sub: d.service?.version ? `v${d.service.version}` : "—" })}
    </div>

    <div class="bar">
      <a class="btn-x is-primary" href="#/accounts">${icon("plus", 14)} 添加账号</a>
      <a class="btn-x" href="#/accounts">${icon("key", 14)} 导入渠道</a>
      <a class="btn-x" href="#/relays">${icon("rocket", 14)} 部署中继</a>
      <a class="btn-x" href="#/models">${icon("layers", 14)} 浏览模型</a>
    </div>

    <div class="ov-grid">
      <section class="pnl">
        <div class="pnl-head">
          <div>
            <div class="pnl-title">接入信息</div>
            <div class="pnl-desc">客户端用 OpenAI 兼容协议连接本网关</div>
          </div>
          <button type="button" class="btn-x is-sm" data-copy-text="${esc(openaiBase)}">${icon("copy", 13)} 复制端点</button>
        </div>
        <div class="pnl-body is-flush">
          <div class="kv">
            <div class="kv-k">OpenAI Base URL</div>
            <div class="kv-v num">${esc(openaiBase)}</div>
            <div class="kv-k">OpenAI Chat</div>
            <div class="kv-v">POST /v1/chat/completions</div>
            <div class="kv-k">Anthropic Messages</div>
            <div class="kv-v">POST /v1/messages</div>
            <div class="kv-k">Models</div>
            <div class="kv-v">GET /v1/models</div>
            <div class="kv-k">鉴权</div>
            <div class="kv-v">
              <span class="bdg ${auth.tone} is-plain">${esc(auth.text)}</span>
              ${auth.hint ? `<span class="kv-hint">${auth.hint === "/v1/* 不校验 Key" ? esc(auth.hint) : `<code>${esc(auth.hint)}</code>`}</span>` : ""}
            </div>
          </div>
        </div>
      </section>

      <section class="pnl">
        <div class="pnl-head">
          <div>
            <div class="pnl-title">最近错误</div>
            <div class="pnl-desc">网关环形日志（最近 10 条）</div>
          </div>
          <span class="bdg is-plain is-muted">${errors.length ? `${errors.length} 条` : "无"}</span>
        </div>
        <div class="pnl-body is-flush">
          ${/* 空态用统一的 emptyState 组件（原来是一行 .empty-x 裸文案）。
                 与 accounts/logs 等页的空态表达保持一致：
                 图标 + 标题 + 一句说明，用户一眼能认出「这里是空的，不是坏了」。 */ ""}
          ${errors.length === 0
            ? emptyState({
              iconName: "check",
              title: "最近没有记录到错误",
              text: "网关环形日志里最近 10 条都是空的，说明这段时间没有报错。",
            })
            : `<div class="err-list">${errors.map((e) => `<div class="err-row">
                <span class="err-time num">${esc(String(e.ts || "").slice(11, 19))}</span>
                <span class="bdg is-plain is-muted">${esc(e.source || "api")}</span>
                <span class="err-msg">${esc(e.message || "")}</span>
              </div>`).join("")}</div>`}
        </div>
      </section>
    </div>
  </div>`;
}

async function refresh() {
  try {
    // /api/settings 只用 gatewayApiKeySet / gatewayApiKeyHint 判断鉴权是否启用。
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
