/**
 * 登录卡的模板 + primitives + 构造器（新设计语言，task-15 步骤 3）
 *
 * ── 为什么必须重写渲染，不复用旧组件的 DOM
 * 用户抱怨的正是「风格不对」。若 9 张登录卡还是旧渲染（btn / auth-card / pnl /
 * login-card 这些旧 class），那「添加账号」——用户最常走的那条路径——
 * 恰恰成了唯一没换成新设计的地方。
 *
 * ── 但状态流转逻辑不重写
 * 那 9 个旧组件的 start / poll / complete 本地没法端到端验证，
 * 动了风险最高、收益最低。它们会抽到 web/js/flows/，本文件只负责 HTML。
 *
 * ── 结构：1 个卡模板 + 6 个 primitives + N 个薄构造器
 * 9 个 provider 各自只是「选哪些 primitives + 什么文案」。
 * 换设计语言时改模板和 primitives，9 个卡一起变。
 */

import { esc } from "../dom.js";
import { providerMeta } from "../data/channels.js";
import { channelLogo } from "../channel-logos.js";
import { relayRowHtml, LOGIN_RELAY_SELECT_ID, IMPORT_RELAY_SELECT_ID } from "../components/login-ui.js";

// ════════════════════════════════════════════════════════════
// 卡模板
// ════════════════════════════════════════════════════════════

/**
 * 新设计语言里唯一的登录卡容器。
 *
 * @param {object} p
 * @param {string} p.title    卡标题
 * @param {string} [p.desc]   一行说明
 * @param {string} p.kind     "login" | "import" | "custom"
 * @param {string} p.body     primitives 拼出的主体
 * @param {string} [p.actions] 底部按钮区
 * @param {string} [p.logo]   渠道 logo（channel-logos.js 的 channelLogo() 产物），可选
 * @param {boolean} [p.noRelay] 关掉「登录出网通道」行（默认渲染）
 * @param {string} [p.relaySelectId] 中继选择器 id（登录卡与导入卡必须不同）
 */
export function loginCardShell({ title, desc = "", kind, body, actions = "", attrs = "", logo = "", noRelay = false, relaySelectId = "" }) {
  // ★ relay 行（2026-11-17 补）：这张模板此前完全没有中继选择器。
  //   而新弹层的「添加账号」全部走这里（loginShell 那套是旧组件，新弹层不用），
  //   于是用户看到的每个登录卡/导入卡都无法指定出口节点 ——
  //   即便 accounts 页把中继选项注入进来了也没地方显示。
  //
  //   默认**渲染**（noRelay 才关）：登录卡的语义就是「要发起一次出网登录」，
  //   每张都该能选节点。加上「默认开」而不是逐个调用方传参，是为了避免
  //   以后再新增 builder 时又漏掉（本 bug 就是这么来的：8 个调用点各写各的）。
  //   没有可用中继时 relayRowHtml() 自己返回空串，不会出现空下拉。
  const relayHtml = noRelay ? "" : relayRowHtml(relaySelectId || LOGIN_RELAY_SELECT_ID);
  // ★ logo 可选：不给就退化成原布局（纯文字标题），已有调用方零影响。
  //   有 logo 时标题区变成「logo + 文字块」两列，见 .card__head--with-logo。
  return `<article class="card card--auth" data-card-kind="${esc(kind)}" ${attrs}>
  <header class="card__head${logo ? " card__head--with-logo" : ""}">
    ${logo}
    <div class="card__titles">
      <h3 class="card__title">${esc(title)}</h3>
      ${desc ? `<p class="card__desc">${esc(desc)}</p>` : ""}
    </div>
  </header>
  <div class="card__body">${relayHtml}${body}</div>
  ${actions ? `<footer class="card__foot card__foot--auth">${actions}</footer>` : ""}
</article>`;
}

// ════════════════════════════════════════════════════════════
// 6 个 primitives（属于设计语言，不属于某个 provider）
// ════════════════════════════════════════════════════════════

/** 二维码框：固定 160×160 + 说明 */
export function qrFrame({ src, alt = "登录二维码", hint = "", refreshAction = "" }) {
  // 尺寸由 .qr-frame__box 保证（CSS 固定 160×160），img / 占位符都填满它。
  // 第一版只给 <img> 写 width/height，没有二维码时占位符会把框塌掉 ——
  // 「有没有图」应该是同一块位置，否则生成二维码前后卡片高度会跳。
  const body = src
    ? `<img class="qr-frame__img" src="${esc(src)}" alt="${esc(alt)}">`
    : `<div class="qr-frame__placeholder" aria-hidden="true">二维码</div>`;
  return `<div class="qr-frame">
  <div class="qr-frame__box">${body}</div>
  ${hint ? `<p class="qr-frame__hint">${esc(hint)}</p>` : ""}
  ${refreshAction}
</div>`;
}

/** 设备码 / 授权码：等宽 + 复制按钮 */
export function codeDisplay({ label = "设备码", code, copyAction = "" }) {
  const shown = code || "—";
  return `<div class="code-display">
  <span class="code-display__label">${esc(label)}</span>
  <code class="code-display__code">${esc(shown)}</code>
  ${copyAction}
</div>`;
}

/** 单行输入：label + input + 错误位 */
export function inputRow({ id, label, placeholder = "", type = "text", value = "", error = "", autocomplete = "", inputmode = "" }) {
  const errId = error ? `${id}-err` : "";
  return `<div class="input-row">
  <label class="input-row__label" for="${esc(id)}">${esc(label)}</label>
  <input class="input${error ? " is-error" : ""}" id="${esc(id)}" type="${esc(type)}"
    ${value ? `value="${esc(value)}"` : ""}
    ${placeholder ? `placeholder="${esc(placeholder)}"` : ""}
    ${autocomplete ? `autocomplete="${esc(autocomplete)}"` : ""}
    ${inputmode ? `inputmode="${esc(inputmode)}"` : ""}
    ${errId ? `aria-invalid="true" aria-describedby="${errId}"` : ""}>
  ${error ? `<p class="input-row__error" id="${errId}">${esc(error)}</p>` : ""}
</div>`;
}

/** 多步指示：1→2→3，当前步高亮 */
export function stepList(steps, current = 0) {
  return `<ol class="step-list" aria-label="登录步骤">
  ${steps.map((s, i) => `<li class="step-list__item${i === current ? " is-current" : ""}${i < current ? " is-done" : ""}">
    <span class="step-list__idx">${i + 1}</span><span class="step-list__text">${esc(s)}</span>
  </li>`).join("")}
</ol>`;
}

/** 状态行：等待中 / 成功 / 失败 */
export function statusLine({ text, tone = "pending" }) {
  return `<p class="status-line status-line--${esc(tone)}" role="status">
  <span class="status-line__dot" aria-hidden="true"></span>${esc(text)}
</p>`;
}

/**
 * 行内片段 → 安全 HTML。
 *
 * ★ 为什么需要这个（2026-11-24 截图实测）
 *   hintBox 对每行做 esc()——这是 XSS 防线，不能关。但 LobsterAI / Capy 的卡片
 *   都往 lines 里传了 "<code>…</code>"，于是用户看到的是**原样的标签文本**
 *   （`<code>F12</code>` 直接印在页面上）。存量缺陷，两张卡都中。
 *
 *   修法不是关转义，而是让调用方表达「这里是代码片段」的**语义**而不是 HTML：
 *     ["登录后按 ", { code: "F12" }, " → 找到 ", { code: "__client" }, " 复制它的", { b: "值" }]
 *   每个片段各自转义后再包标签 —— 既保留强调，又不可能注入。
 *
 * 兼容两种输入：纯字符串行（原样转义）/ 片段数组行。
 */
function hintLine(line) {
  if (typeof line === "string") return esc(line);
  if (!Array.isArray(line)) return esc(String(line ?? ""));
  return line.map((seg) => {
    if (typeof seg === "string") return esc(seg);
    if (seg && typeof seg === "object") {
      if (seg.code !== undefined) return `<code>${esc(seg.code)}</code>`;
      if (seg.b !== undefined) return `<strong>${esc(seg.b)}</strong>`;
      if (seg.kbd !== undefined) return `<kbd>${esc(seg.kbd)}</kbd>`;
    }
    return esc(String(seg ?? ""));
  }).join("");
}

/** 长说明：两行折行 + 可选「查看详情」 */
export function hintBox({ lines, details = "" }) {
  const body = `<ul class="hint-box__list">${lines.map((l) => `<li>${hintLine(l)}</li>`).join("")}</ul>`;
  if (!details) return `<div class="hint-box">${body}</div>`;
  return `<div class="hint-box">${body}<details class="hint-box__more"><summary>查看详情</summary><p>${esc(details)}</p></details></div>`;
}

// ════════════════════════════════════════════════════════════
// 按钮 primitives（登录类统一 data-act="login-start"，文案各不相同）
// ════════════════════════════════════════════════════════════

export const ACT_LOGIN_START = "login-start";

/** 主按钮 */
export function primaryBtn(text, act = ACT_LOGIN_START, attrs = "") {
  return `<button type="button" class="btn btn--lg btn--primary auth-action" data-act="${esc(act)}" ${attrs}>${esc(text)}</button>`;
}

/** 次按钮（ghost） */
export function ghostBtn(text, act, attrs = "") {
  return `<button type="button" class="btn btn--md btn--ghost auth-action" data-act="${esc(act)}" ${attrs}>${esc(text)}</button>`;
}

/** 复制按钮：小图标按钮 */
export function copyBtn(text = "复制", act = "copy", attrs = "") {
  return `<button type="button" class="btn btn--sm auth-copy" data-act="${esc(act)}" ${attrs}>${esc(text)}</button>`;
}

/** 打开外链（授权页）——用 <a> 而非 button，保留原生「新标签」语义 */
export function openLink(text, href, attrs = "") {
  const safeHref = href && /^https?:/i.test(href) ? href : "";
  if (!safeHref) return ghostBtn(text, "open-auth", `${attrs} disabled`);
  return `<a class="btn btn--md btn--ghost auth-action" href="${esc(safeHref)}" target="_blank" rel="noopener noreferrer" ${attrs}>${esc(text)}</a>`;
}

// ════════════════════════════════════════════════════════════
// 导入卡（apiKeyOnly 的 5 个 provider 用这一张）
// ════════════════════════════════════════════════════════════

/**
 * 导入卡：粘贴 API Key → 导入。
 * data-card-kind="import" 让「数卡片」不依赖 class（旧代码 renderImportCard
 * 也带 login-card class，导致「登录卡数出来是 2」）。
 */
export function importCard({
  title,
  desc = "",
  provider,
  tokenLabel = "API Key",
  placeholder = "",
  extraFields = "",
  apiKeyOnly = false,
  hideRefresh = false,
  deviceIdField = false,
  /** 隐藏「备注名」字段：从「重新登录」进来时不需要改名（也不该改） */
  hideLabel = false,
}) {
  // ★ 新旧锚点并存（C3 迁移期要求）
  //   旧锚点：data-provider / data-import-field / data-import-submit
  //           —— 旧组件的 import handler 与测试读它们（DOM 契约，不是视觉）
  //   新锚点：data-act="import-submit" + data-import-provider
  //           —— 新弹层的 dispatch 读它们
  //   ★ 并存依赖「单一接线方」：迁移期只有新弹层在跑，旧 handler 不在页面里，
  //     不会双发 POST。
  const tokenField = `<div class="field-row">
    <div class="field-row__label"><label class="field-row__text" for="import-token-${esc(provider)}">${esc(tokenLabel)}</label></div>
    <div class="field-row__control">
      <textarea class="input" id="import-token-${esc(provider)}" rows="3" data-import-field="accessToken" placeholder="${esc(placeholder || "粘贴凭据")}"></textarea>
    </div>
  </div>`;

  const refreshField = (apiKeyOnly || hideRefresh) ? "" : `<div class="field-row">
    <div class="field-row__label">
      <label class="field-row__text" for="import-refresh-${esc(provider)}">refresh_token</label>
      <span class="field-row__hint">可选，提供后可自动续期</span>
    </div>
    <div class="field-row__control">
      <textarea class="input" id="import-refresh-${esc(provider)}" rows="2" data-import-field="refreshToken" placeholder="粘贴 refresh_token"></textarea>
    </div>
  </div>`;

  const deviceField = deviceIdField ? `<div class="field-row">
    <div class="field-row__label">
      <label class="field-row__text" for="import-device-${esc(provider)}">device_id</label>
      <span class="field-row__hint">可选，AutoClaw 设备 ID，留空自动派生</span>
    </div>
    <div class="field-row__control">
      <input class="input" id="import-device-${esc(provider)}" type="text" data-import-field="deviceId" placeholder="留空自动派生">
    </div>
  </div>` : "";

  const labelField = hideLabel ? "" : `<div class="field-row">
    <div class="field-row__label">
      <label class="field-row__text" for="import-label-${esc(provider)}">备注名</label>
      <span class="field-row__hint">可选</span>
    </div>
    <div class="field-row__control">
      <input class="input" id="import-label-${esc(provider)}" type="text" data-import-field="label" maxlength="64" placeholder="例如：主账号">
    </div>
  </div>`;

  return loginCardShell({
    title,
    desc,
    kind: "import",
    attrs: `data-provider="${esc(provider)}"`,
    logo: channelLogo(providerFamily(provider), 26),
    // ★ 导入卡用独立 id：与登录卡同屏并排时若共用一个 id，
    //   querySelector 只会命中第一个，用户在导入卡上改的选择会被静默忽略。
    relaySelectId: IMPORT_RELAY_SELECT_ID,
    body: `${tokenField}${refreshField}${deviceField}${labelField}${extraFields}`,
    actions: `${primaryBtn("导入", "import-submit", `data-import-provider="${esc(provider)}" data-import-submit="${esc(provider)}"`)}`,
  });
}

/** provider → family（logo 映射表以 family 为键；取不到就用 provider 自身兜底）。 */
function providerFamily(provider) {
  return providerMeta(provider)?.family || provider;
}
