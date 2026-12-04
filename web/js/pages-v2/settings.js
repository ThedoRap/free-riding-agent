/**
 * 设置页（pages-v2，task-15 阶段 B）
 *
 * ── 两列语义分组（UI-3a C1 重新配平）
 *   左列「访问与运行信息」：安全模型 / 面板登录 / 系统日志 / 运行信息
 *   右列「路由与端点」：路由 / API 端点
 *
 *   为什么改分配：旧分组是「左 安全模型+面板登录+系统日志 / 右 路由+运行信息+API 端点」，
 *   线上 1440 实测左栏比右栏短约 370px，下方空一大块。按卡片实际高度重新配对后
 *   两栏总高接近（左约 716 / 右约 640），空白消失；分组语义仍然成立
 *   （左 = 谁能访问、实例在跑什么；右 = 请求怎么路由、客户端连哪）。
 *   DOM 顺序 = 视觉顺序（不用 CSS order，Tab 顺序与视觉一致）。
 *
 * ── 契约 id（4 条测试读源码，必须保留）
 *   setting-loop-retry   重试次数选择器
 *   setting-loop-guard   守卫开关
 *   另外 ui-endpoint-relay 有 3 条反向/正向断言：
 *     不得出现 127.0.0.1 硬编码、必须用 gatewayOpenAIBaseUrl、不得有 Loomy AK 输入框
 *     ★ 注意：注释里不能写那几个被禁字符串的字面量 ——
 *       反向断言是「源码里不能出现这段文本」，注释也算源码。
 *       （第一次我就把字面量写进注释，等于自己触发了那条断言。）
 *
 * ── 与旧页的差异（有意）
 *   · .pnl/.setting-row → .card/.field-row
 *   · .kv-row（两 span）→ .kv（.kv__k + .kv__v）
 *   · .save-bar → .card__foot
 *   · .settings-grid（1.45fr/0.9fr）→ .settings-two（UI-3a：等宽两栏 + 重新配平）
 */

import { apiGet, apiPut, errorMessage } from "../core/api.js";
import { esc, copyText, flashCopied } from "../dom.js";
import { toast } from "../toast.js";
import { gatewayBaseUrl, gatewayOpenAIBaseUrl } from "../endpoint-url.js";
import { urlBreakHtml } from "../ui.js";
import { icon } from "../icons.js";

const state = {
  settings: null,
  relays: [],
  status: null,
  loading: true,
  error: null,
  saving: false,
  /** 表单里是否有未保存的改动（C2：没有改动时「保存设置」不可点） */
  dirty: false,
};

let container = null;
/** 本页所有监听挂在这个 controller 上，destroy 时一次 abort 全清。 */
let bindAbort = null;

/** 运行时长（旧页用 ui.js 的 formatUptime，这里本地实现，不复用旧 DOM 依赖） */
function formatUptime(sec) {
  const s = Number(sec);
  if (!Number.isFinite(s) || s <= 0) return "—";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分钟`;
  if (m > 0) return `${m} 分钟`;
  return `${Math.floor(s)} 秒`;
}

// ════════════════════════════════════════════════════════════
// 小工具
// ════════════════════════════════════════════════════════════

/**
 * 字段行：label（含说明）+ 控件。
 * `center` 用于开关 / 单行控件：控件垂直居中于标签块（C4 统一表单行）。
 */
function fieldRow({ label, hint, id, control, center = false }) {
  return `<div class="field-row${center ? " field-row--center" : ""}" data-field="${esc(id || "")}">
    <div class="field-row__label">
      <label class="field-row__text" for="${esc(id || "")}">${esc(label)}</label>
      ${hint ? `<span class="field-row__hint">${esc(hint)}</span>` : ""}
    </div>
    <div class="field-row__control">${control}</div>
  </div>`;
}

/** 开关 */
function toggle(id, checked, attrs = "") {
  return `<label class="switch">
    <input type="checkbox" id="${esc(id)}" ${checked ? "checked" : ""} ${attrs}>
    <span class="switch__track"></span>
  </label>`;
}

/**
 * 只读值行：值允许在斜杠处折行（C3），带 title 与复制按钮。
 * 外层 `.kv__row` 用 `display: contents` 参与 `.kv--urls` 的三列栅格
 * （标签 / 值 / 复制），所以这里只返回一个顶层节点（视图函数单根节点契约）。
 */
function urlValueRow(label, value, copyLabel) {
  return `<div class="kv__row">
    <div class="kv__k">${esc(label)}</div>
    <div class="kv__v kv__v--url mono" title="${esc(value)}">${urlBreakHtml(value)}</div>
    <button type="button" class="btn btn--sm btn--ghost kv__copy" data-copy-text="${esc(value)}" data-copy-label="${esc(copyLabel)}" title="复制${esc(copyLabel)}" aria-label="复制${esc(copyLabel)}">${icon("copy", 13)}</button>
  </div>`;
}

// ════════════════════════════════════════════════════════════
// 六卡片
// ════════════════════════════════════════════════════════════

function cardSecurity() {
  return `<section class="card">
  <header class="card__head">
    <div class="card__titles">
      <div class="card__title">安全模型</div>
      <div class="card__desc">多 API Keys 保护 /v1/*；启用面板登录后访问管理台还需要登录会话</div>
    </div>
  </header>
  <div class="card__body">
    <p class="group-title__hint">服务端只保存哈希与尾号，完整 Key 只在创建时显示一次。管理入口在左侧「Key 管理」。</p>
  </div>
</section>`;
}

function cardPanelAuth(s) {
  const st = s.settings || {};
  const panel = st.panelAuth || {};
  return `<section class="card">
  <header class="card__head">
    <div class="card__titles">
      <div class="card__title">面板登录</div>
      <div class="card__desc">启用后访问管理台需要用户名密码</div>
    </div>
  </header>
  <div class="card__body">
    ${fieldRow({
      label: "用户名",
      hint: "默认 admin",
      id: "panel-username",
      control: `<input class="input" id="panel-username" type="text" value="${esc(panel.username || "admin")}" autocomplete="username">`,
    })}
    ${fieldRow({
      label: "密码",
      hint: "至少 8 位；留空则不修改",
      id: "panel-password",
      control: `<input class="input" id="panel-password" type="password" placeholder="不修改则留空" autocomplete="new-password">`,
    })}
    ${fieldRow({
      label: "启用面板登录",
      hint: panel.enabled ? "已启用：访问管理台需要登录" : "未启用：任何人可直接访问管理台",
      id: "panel-enabled",
      center: true,
      control: toggle("panel-enabled", !!panel.enabled),
    })}
  </div>
</section>`;
}

function cardSystemLog(s) {
  const st = s.settings || {};
  return `<section class="card">
  <header class="card__head">
    <div class="card__titles">
      <div class="card__title">系统日志</div>
      <div class="card__desc">只保存在内存，最多 2000 条</div>
    </div>
  </header>
  <div class="card__body">
    ${fieldRow({
      label: "保存时长（小时）",
      hint: "设为 0 表示不按时间清理，仍受条数上限约束",
      id: "setting-system-log-retention",
      center: true,
      control: `<input class="input" id="setting-system-log-retention" type="number" min="0" max="8760" value="${esc(String(st.systemLogRetentionHours ?? 24))}">`,
    })}
  </div>
</section>`;
}

function cardRouting(s) {
  const st = s.settings || {};
  const relays = s.relays || [];
  const relayOpts = [
    `<option value="">直连（不使用中继）</option>`,
    ...relays.filter((r) => r.enabled && !r.mock).map((r) => `<option value="${esc(r.id)}"${st.defaultRelayId === r.id ? " selected" : ""}>${esc(r.name)}</option>`),
  ].join("");
  const providers = ["auto", "opencode-zen", "opencode-go", "ollama", "opendesign", "mimo-plan", "commandcode"];
  const provOpts = providers.map((p) => `<option value="${esc(p)}"${(st.defaultProvider || "auto") === p ? " selected" : ""}>${esc(p)}</option>`).join("");
  const retryMax = Number(st.loopRetryMax) || 2;
  const retryCount = Number(st.loopRetryCount) || 0;
  const retryOpts = Array.from({ length: retryMax + 1 }, (_, i) =>
    `<option value="${i}"${i === retryCount ? " selected" : ""}>${i} 次</option>`).join("");

  return `<section class="card">
  <header class="card__head">
    <div class="card__titles">
      <div class="card__title">路由</div>
      <div class="card__desc">设置默认中继与默认 provider</div>
    </div>
  </header>
  <div class="card__body">
    ${fieldRow({
      label: "默认中继",
      hint: "聊天与用量请求可经中继转发；OAuth 始终直连",
      id: "setting-default-relay",
      control: `<select class="select" id="setting-default-relay">${relayOpts}</select>`,
    })}
    ${fieldRow({
      label: "默认 provider",
      hint: "auto 会优先使用当前可用账号",
      id: "setting-default-provider",
      control: `<select class="select" id="setting-default-provider">${provOpts}</select>`,
    })}
    ${fieldRow({
      label: "仅使用分组账号",
      hint: "开启后只在已加入分组的账号里调度",
      id: "setting-group-only",
      center: true,
      control: toggle("setting-group-only", !!st.groupOnly),
    })}
    ${fieldRow({
      label: "循环守卫",
      hint: "检测连续重复请求并自动扰动参数（重试次数由下方选择）",
      id: "setting-loop-guard",
      center: true,
      control: toggle("setting-loop-guard", !!st.loopGuardEnabled),
    })}
    ${fieldRow({
      label: "重试次数",
      hint: `守卫触发后的额外重试次数，0–${retryMax}`,
      id: "setting-loop-retry",
      control: `<select class="select" id="setting-loop-retry">${retryOpts}</select>`,
    })}
  </div>
  <footer class="card__foot">
    ${/* P1-1：无改动时说明「为什么按钮点不动」（原先是「保存后立即生效」，
           与新按钮的禁用态对不上，用户看不出这是「没东西可存」）。 */ ""}
    <span class="card__foot-hint" data-save-hint>${s.dirty ? "有未保存的改动" : "没有未保存的改动"}</span>
    <button type="button" class="btn btn--md btn--primary" data-act="save-settings" ${s.dirty ? "" : "disabled"}>保存设置</button>
  </footer>
</section>`;
}

function cardRuntime(s) {
  const svc = s.status?.service || {};
  const port = svc.port ?? 8799;
  return `<section class="card">
  <header class="card__head">
    <div class="card__titles"><div class="card__title">运行信息</div></div>
  </header>
  <div class="card__body">
    <div class="kv">
      <div class="kv__k">版本</div><div class="kv__v mono">v${esc(svc.version || "1.0.0")}</div>
      <div class="kv__k">端口</div><div class="kv__v mono">${esc(String(port))}</div>
      <div class="kv__k">运行时长</div><div class="kv__v">${esc(formatUptime(svc.uptimeSec))}</div>
      <div class="kv__k">数据目录</div><div class="kv__v mono">~/.freeload-agent</div>
      <div class="kv__k">中继模式</div><div class="kv__v">${esc(s.status?.relay?.mode === "relay" ? "中继" : "直连")}</div>
    </div>
  </div>
</section>`;
}

function cardEndpoints(s) {
  const port = s.status?.service?.port ?? 8799;
  const base = gatewayBaseUrl(port);
  return `<section class="card">
  <header class="card__head">
    <div class="card__titles">
      <div class="card__title">API 端点</div>
      <div class="card__desc">OpenAI 兼容客户端连接地址，按当前访问地址推导</div>
    </div>
  </header>
  <div class="card__body">
    <div class="kv kv--urls">
      ${urlValueRow("Base URL", gatewayOpenAIBaseUrl(port), "Base URL")}
      ${urlValueRow("Chat", `${base}/v1/chat/completions`, "Chat 端点")}
      ${urlValueRow("Models", `${base}/v1/models`, "Models 端点")}
    </div>
  </div>
</section>`;
}

// ════════════════════════════════════════════════════════════
// 视图
// ════════════════════════════════════════════════════════════

function view() {
  if (state.loading && !state.settings) {
    return `<div class="page">
      <div class="card"><div class="card__body">
        ${[0, 1, 2].map(() => `<div class="sk-row"><div class="sk sk--line"></div></div>`).join("")}
      </div></div>
    </div>`;
  }
  if (state.error && !state.settings) {
    return `<div class="page">
      <div class="error">
        <div class="error__title">设置加载失败</div>
        <div class="error__text">${esc(state.error)}</div>
        <button type="button" class="btn btn--md btn--primary" data-act="reload">重试</button>
      </div>
    </div>`;
  }

  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">设置</h1>
      <p class="page-head__desc">安全模型 · 面板登录 · 路由 · 运行信息</p>
    </div>
    <div class="page-head__actions">
      <button type="button" class="btn btn--md btn--ghost" data-act="reload">重新加载</button>
    </div>
  </header>

  <div class="settings-two">
    <div class="settings-col">
      ${cardSecurity()}
      ${cardPanelAuth(state)}
      ${cardSystemLog(state)}
      ${cardRuntime(state)}
    </div>
    <div class="settings-col">
      ${cardRouting(state)}
      ${cardEndpoints(state)}
    </div>
  </div>
</div>`;
}

function paint() {
  if (container) container.innerHTML = view();
}

/** 标记「有未保存改动」——只切按钮态与提示文案，不重绘表单（会冲掉输入）。 */
function markDirty() {
  if (state.dirty) return;
  state.dirty = true;
  const btn = container?.querySelector("[data-act='save-settings']");
  if (btn) btn.disabled = false;
  const hint = container?.querySelector("[data-save-hint]");
  if (hint) hint.textContent = "有未保存的改动";
}

// ════════════════════════════════════════════════════════════
// 数据
// ════════════════════════════════════════════════════════════

async function load() {
  try {
    const [settings, relaysData, status] = await Promise.all([
      apiGet("/api/settings"),
      apiGet("/api/relays"),
      apiGet("/api/status"),
    ]);
    state.settings = settings;
    state.relays = relaysData?.relays || [];
    state.status = status;
    state.loading = false;
    state.error = null;
    // 重新加载 / 保存成功回来 → 表单与服务端一致，回到「无可保存改动」
    state.dirty = false;
    paint();
  } catch (err) {
    state.loading = false;
    state.error = errorMessage(err);
    paint();
    toast.error(state.error);
  }
}

/** 收集表单当前值 → 提交 → 成功 toast */
/**
 * 保存设置。
 *
 * ★ 2026-11-21：加可见的忙碌反馈。
 *   原来 state.saving 有维护、也挡住了重复提交，但 view() **从不读它** ——
 *   按钮不置灰、文案不变。快网速下像没点中，用户容易再点一次（虽然被挡）。
 * ★ UI-3a C2：按钮只在有改动时可点；保存成功后 load() 重建 → 回到不可点。
 */
async function save() {
  if (state.saving) return;
  state.saving = true;
  const btn = container?.querySelector("[data-act='save-settings']");
  if (btn) {
    btn.disabled = true;
    if (!btn.dataset.idleText) btn.dataset.idleText = btn.innerHTML;
    btn.textContent = "保存中…";
  }
  try {
    const q = (sel) => container?.querySelector(sel);
    const payload = {
      panelAuth: {
        username: q("#panel-username")?.value || "admin",
        enabled: !!q("#panel-enabled")?.checked,
      },
      systemLogRetentionHours: Number(q("#setting-system-log-retention")?.value || 0),
      defaultRelayId: q("#setting-default-relay")?.value || null,
      defaultProvider: q("#setting-default-provider")?.value || "auto",
      groupOnly: !!q("#setting-group-only")?.checked,
      loopGuardEnabled: !!q("#setting-loop-guard")?.checked,
      loopRetryCount: Number(q("#setting-loop-retry")?.value || 0),
    };
    const pwd = q("#panel-password")?.value;
    if (pwd) payload.panelAuth.password = pwd;

    await apiPut("/api/settings", payload);
    toast.success("设置已保存");
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    state.saving = false;
    // 成功路径的 load() 会重建 DOM（按钮是新的、本来就按 dirty 决定启用态）；
    // 失败路径没重建，要手动恢复，否则按钮永远停在「保存中…」
    const stillThere = container?.querySelector("[data-act='save-settings']");
    if (stillThere) {
      stillThere.disabled = !state.dirty;
      if (stillThere.dataset.idleText) stillThere.innerHTML = stillThere.dataset.idleText;
    }
  }
}

// ════════════════════════════════════════════════════════════
// 生命周期
// ════════════════════════════════════════════════════════════

export const meta = {
  title: "设置",
  subtitle: "安全模型 · 面板登录 · 路由 · 运行信息",
  eyebrow: "SETTINGS",
};

export async function render(target) {
  container = target;
  state.loading = true;
  state.error = null;
  state.dirty = false;
  paint();

  // ── 事件委托：每次 render 重建，destroy 时一次 abort 全清
  //   ★ 原来的 `bound` 布尔守卫是模块级变量，同样「不随页面生命周期清」：
  //     第一次 render 置 true，之后再也不绑 → 若 destroy 时不 abort，
  //     这个 listener 会一直挂在共享的 #view 上。
  bindAbort?.abort();
  bindAbort = new AbortController();
  const sig = { signal: bindAbort.signal };

  target.addEventListener("click", async (e) => {
    const saveBtn = e.target.closest('[data-act="save-settings"]');
    if (saveBtn) {
      if (saveBtn.disabled) return;
      await save();
      return;
    }
    const reloadBtn = e.target.closest('[data-act="reload"]');
    if (reloadBtn) { await load(); return; }
    const copyEl = e.target.closest("[data-copy-text]");
    if (copyEl) {
      const label = copyEl.dataset.copyLabel || "地址";
      if (await copyText(copyEl.dataset.copyText)) {
        flashCopied(copyEl);
        toast.success(`已复制${label}`);
      }
    }
  }, sig);

  // 任何输入变化都置脏（C2）。change 覆盖 select / checkbox，input 覆盖文本框。
  const onEdit = () => markDirty();
  target.addEventListener("input", onEdit, sig);
  target.addEventListener("change", onEdit, sig);

  await load();
}

export function destroy() {
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  container = null;
}
