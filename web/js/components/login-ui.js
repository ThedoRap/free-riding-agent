import { esc } from "../dom.js";
import { legacyDom } from "./dom-adapter.js";
import { icon } from "../icons.js";

/**
 * 登录区共享外壳与原子组件。
 *
 * ── 为什么需要这个模块 ──────────────────────────────────────
 * 登录卡片此前是每个渠道各写一份：`auth-card` / `auth-head` / `auth-icon` /
 * `auth-title` / `auth-desc` / `auth-body` / `auth-points` 这套类名到处复制，
 * 图标各自挑（zap / lock / key / terminal / external…），状态行还分裂成两套类名
 * （`oauth-status` 与 `baidu-qr-status`，字号、对齐、配色都不同）。结果是同一个
 * 页面上并排的两张卡片，读者一眼就知道「不是一套东西」——用户的原话是
 * 「每个类似账号样式都不一样」。
 *
 * 这里把「外壳 + 标题 + 状态行 + 登录方式选择」收敛成一套：
 *   · 所有渠道都通过 `loginShell()` 生成卡片，图标与标题结构必然一致
 *   · 所有状态行都用 `loginStatus()`，配色统一由 `.login-status` 管
 *   · 一个渠道有多个登录方式时，一律用 `loginMethodTabs()` 顶部分段控件，
 *     而不是有的用 tab、有的并列两张卡片
 *
 * 依赖方向：本模块只依赖 `icons.js`（纯函数表，无副作用、无反向依赖），
 * 因此不存在循环引用。
 */

/**
 * 登录方式的语义图标与默认文案。
 *
 * 图标按**登录方式**选（扫码 / 短信 / 密码 / 设备码 / 链接 / 凭据），而不是按渠道选。
 * 这样「扫码登录」这个动作在任何渠道下都是同一个图标，用户扫一眼就知道该把手机
 * 拿出来，不必先读标题。
 */
export const LOGIN_METHODS = {
  qr: { icon: "zap", label: "扫码登录" },
  sms: { icon: "phone", label: "短信验证码" },
  password: { icon: "lock", label: "账号密码" },
  device: { icon: "key", label: "设备码" },
  link: { icon: "external", label: "授权链接" },
  token: { icon: "key", label: "粘贴凭据" },
  cookie: { icon: "lock", label: "粘贴 Cookie" },
};

/** 取登录方式元信息（未知方式退化到 token）。 */
export function methodMeta(method) {
  return LOGIN_METHODS[method] || LOGIN_METHODS.token;
}

/**
 * 登录出网通道选择器（2026-10-27）：
 * 所有渠道登录卡顶部统一出现，把 relayId 随 start/complete 请求带给网关；
 * 网关侧用 AsyncLocalStorage 把整个登录流程的出网请求改走该中继。
 * HTML 由 accounts 页注入（依赖渠道中继列表状态），本模块只负责渲染位置。
 */
let relaySelectHtml = "";
export function setLoginRelayOptions(html) {
  relaySelectHtml = html || "";
}

/**
 * 中继记录列表（登录修复批 L1）：卡片打开时要判「有没有新鲜健康的中继」，
 * 光有 <option> 文本不够（拿不到 lastTest / enabled / mock）。
 * 与 relaySelectHtml 同源注入（同一处调用同步两者，避免分叉）。
 */
let loginRelays = [];
export function setLoginRelays(list) {
  loginRelays = Array.isArray(list) ? list : [];
}
export function getLoginRelays() {
  return loginRelays;
}

/** 登录卡上「出网通道」选择器的 id（全页唯一，导入卡用另一个）。 */
export const LOGIN_RELAY_SELECT_ID = "login-relay-select";

/** 导入卡上「出网通道」选择器的 id。 */
export const IMPORT_RELAY_SELECT_ID = "import-relay-select";

/**
 * 渲染「登录出网通道」这一行的 HTML（供任何卡片模板复用）。
 *
 * ★ 2026-11-17：抽成公共函数的理由。
 *   新弹层的卡走 auth-card.js::loginCardShell，旧组件走本文件::loginShell，
 *   两套模板各写一份中继行 → 迁移时只给旧模板加了、新模板漏了，于是
 *   「添加账号」这条最常走的路径（新模板）**从头到尾没有中继选择器**
 *   （用户报「添加账号不能指定节点了」）。现在两边都调这个函数，
 *   要漏就一起漏，不会再出现「一套有一套没有」。
 *
 * @param {string} [selectId] 选择器 id（登录卡 / 导入卡用不同 id，避免同页重复）
 * @returns {string} 没有可选值时返回空串（不渲染空下拉）
 */
export function relayRowHtml(selectId = LOGIN_RELAY_SELECT_ID) {
  if (!relaySelectHtml) return "";
  // ★ 2026-11-17：选择器必须带 class="select"。
  //   此前这里是裸 `<select>`，没有任何样式类 —— app.css 里 .select 定义了完整的
  //   边框/圆角/高度/hover/focus，但这条规则靠 class 命中，裸标签完全不匹配，
  //   于是渲染成浏览器原生下拉（灰色 3D 内凹边框 + 直角 + 无主题色），
  //   在一张全是设计系统控件的卡片里格格不入（用户截图指出）。
  //   同时 label 补 for，点文字也能聚焦到选择器。
  return `<div class="form-row">
    <label for="${esc(selectId)}">登录出网通道</label>
    <select class="select" id="${esc(selectId)}">${relaySelectHtml}</select>
    <p class="relay-note" data-relay-note hidden></p>
  </div>`;
}

/**
 * 读取「登录出网通道」选择器的当前值。
 *
 * ── 为什么必须有这个导出（2026-11-04）──────────────────────────
 * 网关侧的统一拦截器（server/http-server.js:593）只认**请求体里的 relayId**：
 *   `if (isAccountsApi && Object.hasOwn(body, "relayId"))`
 *   → 整个 handler 跑在 runWithLoginFetch 作用域里，所有 directFetch 走中继。
 *
 * 也就是说：选择器渲染出来 ≠ 生效。前端每个登录动作都必须显式把 relayId
 * 塞进请求体。此前 accounts.js 的主登录路径都带了，但 8 个独立组件
 * （cline / huawei / officeace / autoclaw / baidu-qr / baidu-sms /
 * monkeycode / orcaterm）各自手写 apiPost 时全都没带 —— 那些卡片上的
 * 「登录出网通道」是纯装饰，选了等于没选。统一从这里取值，避免再次分叉。
 *
 * ── 为什么需要 selectId 参数（2026-11-04 审计 P1）─────────────────
 * 认证区会**并排渲染两张卡**：登录卡（loginShell）+ 导入卡（renderImportCard
 * 也走 loginShell）。两者都用同一个 id 时页面上出现两个同 id 的 select，
 * `querySelector` 只命中第一个 —— 用户在导入卡上改选择器会被静默忽略，
 * 导入实际用的是登录卡的值。给导入卡一个独立 id，各读各的。
 */
export function currentLoginRelayId(selectId = LOGIN_RELAY_SELECT_ID, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  try {
    return dom.value(dom.get(`#${selectId}`)) || "";
  } catch {
    return "";
  }
}

/**
 * 统一的登录卡片外壳。
 *
 * @param {object} opts
 * @param {string} opts.title     卡片标题（形如「KukuAI · 扫码登录」）
 * @param {string} opts.desc      一句话说明（可含「百度文库」这类归属信息，但不进标题）
 * @param {string} [opts.method]  登录方式，决定图标（qr/sms/password/device/link/token/cookie）
 * @param {string} [opts.iconName] 显式指定图标，覆盖 method 推导
 * @param {string} opts.body      卡片正文 HTML
 * @param {string} [opts.attrs]   附加在卡片根节点的属性（如 data-baidu-provider="kuku"）
 * @param {boolean} [opts.noRelay] 不渲染「登录出网通道」选择器（如粘贴 Cookie 卡）
 * @param {string} [opts.relaySelectId] 选择器 id，默认 `login-relay-select`
 */
export function loginShell({ title, desc = "", method = "token", iconName = "", body = "", attrs = "", noRelay = false, relaySelectId = "" }) {
  const glyph = iconName || methodMeta(method).icon;
  const selectId = relaySelectId || LOGIN_RELAY_SELECT_ID;
  const relayRow = noRelay ? "" : relayRowHtml(selectId);
  return `<div class="auth-card login-card" ${attrs}>
    <div class="auth-head">
      <span class="auth-icon">${icon(glyph, 18)}</span>
      <div>
        <div class="auth-title">${esc(title)}</div>
        ${desc ? `<div class="auth-desc">${esc(desc)}</div>` : ""}
      </div>
    </div>
    <div class="auth-body">${relayRow}${body}</div>
  </div>`;
}

/**
 * 统一的登录方式分段控件。
 *
 * 多方式渠道一律用这个，不再出现「有的渠道两个 tab、有的渠道两张并列卡片」。
 * 只给一个方式时不渲染 —— 一个 tab 的分段控件没有意义，还白占一行。
 *
 * @param {Array<{id: string, label: string, method?: string}>} methods
 * @param {string} active 当前选中的 id
 * @param {string} attr   点击时携带的属性名（如 data-loomy-mode）
 */
export function loginMethodTabs(methods, active, attr) {
  if (!Array.isArray(methods) || methods.length <= 1) return "";
  return `<div class="login-methods" role="tablist">${methods.map((m) => {
    const glyph = methodMeta(m.method || m.id).icon;
    const on = m.id === active;
    return `<button type="button" role="tab" aria-selected="${on}"
      class="login-method ${on ? "active" : ""}" ${attr}="${esc(m.id)}">
      ${icon(glyph, 14)}<span>${esc(m.label)}</span>
    </button>`;
  }).join("")}</div>`;
}

/**
 * 统一的状态行。
 *
 * 取代此前并存的 `oauth-status`（flex + clock 图标 + 4 种状态类）与
 * `baidu-qr-status`（居中 + 3 种状态类）。两者字号、对齐、配色都不同，
 * 同页并排会明显看出不是一套。
 *
 * @param {string} text  状态文字；空则返回空串（不占位、不留空白）
 * @param {string} tone  pending | success | failed | warn | ""（中性）
 * @param {string} [attrs] 附加属性，用于运行时定位（如 hidden data-orca-status）
 */
export function loginStatus(text, tone = "", attrs = "") {
  const cls = `login-status${tone ? ` is-${tone}` : ""}`;
  // 有 attrs 时即使文字为空也要输出节点：运行时需要一个可写的容器。
  // 这种节点默认 hidden，由 setStatus 负责显隐。
  if (!text) {
    if (!attrs) return "";
    return `<p class="${cls}" ${attrs} hidden></p>`;
  }
  return `<p class="${cls}" ${attrs}>${esc(text)}</p>`;
}

/**
 * 卡片底部的要点列表。
 * @param {Array<string>} points 允许含少量 HTML（<code> / <strong>），调用方保证安全
 */
export function loginPoints(points) {
  if (!Array.isArray(points) || points.length === 0) return "";
  return `<ul class="auth-points">${points.map((p) => `<li>${p}</li>`).join("")}</ul>`;
}
