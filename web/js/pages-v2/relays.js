/**
 * 中继页（pages-v2，C4 批 2）
 *
 * ── 页面类型：列表型 + 嵌入独立组件 + SSE 弹层
 *   验收：
 *     · 列表：首屏可见行数（桌面 ≥10 / 移动 ≥1）
 *     · 每个操作按钮点一次有副作用（真实请求）
 *     · 独立组件：Clash 面板的 [data-clash-body] + 5 个 id 都在（组件原样保留）
 *     · SSE 弹层：部署进度能建立连接 + 收到第一条事件
 *
 * ── 从旧实现逐函数搬（语义不变，只换 store → 本地 state）
 *   DEPLOY_CARDS       L27-60   Cloudflare / Vercel / Deno 三种部署平台的字段定义
 *   ADD_TYPES          L63-68   ★ 4 种新增类型：vps / custom / socks / +3 个部署平台
 *   fieldRowsHtml      L70-76
 *   openAddRelayModal  L79-202  ★ 133 行，4 种类型各自的字段与端点
 *   relayRow           L212-247
 *   isSocksDisplay     L249-251
 *   maskSocks          L254-256  SOCKS 地址脱敏（隐藏 user:pass）
 *   view               L258-335  4 格数据带 + 表格 + Clash 面板
 *   refresh            L337-347
 *   openDeployProgressModal L349-427  ★ SSE + 5 秒兜底轮询
 *   bind               L429-566  12 个委托
 *   closeAddMenuOnOutside L568-574
 *   loadClashPanel     L604-620
 *
 * ── 端点清单（10 个）
 *   GET    /api/relays
 *   POST   /api/relays                        （custom / socks / 3 种平台部署）
 *   POST   /api/relays/vps/install            （VPS SSH 安装）
 *   PUT    /api/relays/:id
 *   DELETE /api/relays/:id
 *   PUT    /api/relays/:id/enabled
 *   POST   /api/relays/:id/test
 *   POST   /api/relays/:id/ips                （VPS 出口 IP 添加）
 *   DELETE /api/relays/:id/ips                （VPS 出口 IP 删除）
 *   GET    /api/relays/deployments/:id        （SSE 兜底轮询）
 *   SSE    /api/relays/deploy-events?deployId=
 *
 * ★ Clash 面板原样保留：clash-panel.js 自带 id，本页只插 HTML + 转发点击
 */

import { apiGet, apiPost, apiPut, apiDelete, subscribeSse, errorMessage } from "../core/api.js";
import { esc, copyText, safeOpenUrl } from "../dom.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { statusPill, mockBadge } from "../components/status-pill.js";
import { summarizeRelayHealth } from "../components/relay-health.js";
import { renderDeployModal, renderDeploySteps, renderDeployOutcome } from "../components/deploy-progress.js";
import { confirmModal, openModal, closeModal } from "../components/modal.js";
import { platformLogo, platformMeta, platformTag, emptyState, flagField } from "../ui.js";
import { clashPanelHtml, clashPanelCurrentHtml, handleClashClick, resetReveals } from "../components/clash-panel.js";

const state = {
  relays: [],
  loading: true,
  clashHtml: "",
  /** 面板数据是否已到手（到手后 paint 用实时 HTML，而不是首次那份字符串） */
  clashLive: false,
  error: null,
  addMenuOpen: false,
};

let container = null;
let bindAbort = null;
let deploySubscription = null;

// ════════════════════════════════════════════════════════════
// 平台与类型定义（旧 L27-68 逐字）
// ════════════════════════════════════════════════════════════

const DEPLOY_CARDS = [
  {
    platform: "cloudflare",
    desc: "部署为 Cloudflare Worker，走全球边缘网络",
    fields: [
      { key: "accountId", label: "Account ID", type: "text", placeholder: "32 位十六进制 Account ID" },
      { key: "apiToken", label: "API Token", type: "password", placeholder: "Cloudflare API Token" },
      { key: "projectName", label: "项目名", type: "text", placeholder: "cloudflare-relay", value: "cloudflare-relay" },
    ],
    required: ["accountId", "apiToken"],
    credentials: ["accountId", "apiToken"],
  },
  {
    platform: "vercel",
    desc: "部署为 Vercel Edge Function",
    fields: [
      { key: "token", label: "API Token", type: "password", placeholder: "Vercel API Token" },
      { key: "projectName", label: "项目名", type: "text", placeholder: "vercel-relay", value: "vercel-relay" },
    ],
    required: ["token"],
    credentials: ["token"],
  },
  {
    platform: "deno",
    desc: "部署到 Deno Deploy 并返回域名",
    fields: [
      { key: "token", label: "API Token", type: "password", placeholder: "Deno Deploy Token" },
      { key: "orgDomain", label: "Org Domain", type: "text", placeholder: "myteam.deno.com" },
      { key: "projectName", label: "项目名", type: "text", placeholder: "deno-relay", value: "deno-relay" },
    ],
    required: ["token", "orgDomain"],
    credentials: ["token", "orgDomain"],
  },
];

/** 「添加中继」下拉里的类型清单：3 个自建 + 3 个平台部署 = 6 项。 */
const ADD_TYPES = [
  { id: "vps", label: "VPS 中继（SSH 自动安装）", desc: "在自己的服务器上安装 Python 转发器" },
  { id: "custom", label: "自定义 HTTP 中继", desc: "已支持 x-relay-target 协议的外部中继" },
  { id: "socks", label: "SOCKS5 代理", desc: "socks5:// 直连出网，支持用户名密码" },
  ...DEPLOY_CARDS.map((c) => ({ id: c.platform, label: `部署 ${platformMeta(c.platform).label}`, desc: c.desc })),
];

// ════════════════════════════════════════════════════════════
// 工具
// ════════════════════════════════════════════════════════════

function fieldRow({ label, hint, id, control }) {
  return `<div class="field-row" data-field="${esc(id || "")}">
    <div class="field-row__label">
      <label class="field-row__text" for="${esc(id || "")}">${esc(label)}</label>
      ${hint ? `<span class="field-row__hint">${esc(hint)}</span>` : ""}
    </div>
    <div class="field-row__control">${control}</div>
  </div>`;
}

function fieldRowsHtml(fields) {
  return fields.map((f) => `<div class="field-row">
    <div class="field-row__label"><label class="field-row__text" for="add-${esc(f.key)}-modal">${esc(f.label)}</label></div>
    <div class="field-row__control">
      <input class="input" id="add-${esc(f.key)}-modal" type="${esc(f.type)}" data-add-field="${esc(f.key)}"
        placeholder="${esc(f.placeholder || "")}" value="${esc(f.value || "")}" autocomplete="off" spellcheck="false">
    </div>
  </div>`).join("");
}

function isSocksDisplay(r) {
  return r.type === "socks" || /^socks5h?:\/\//i.test(r.url || "");
}

/** SOCKS 地址脱敏：隐藏 user:pass 部分。 */
function maskSocks(url) {
  return String(url || "").replace(/^(socks5h?:\/\/)[^/@]+@/, "$1***@");
}

// ════════════════════════════════════════════════════════════
// 添加中继弹层（旧 L79-202，4 种类型）
// ════════════════════════════════════════════════════════════

function openAddRelayModal(type) {
  const meta = platformMeta(type);

  // ── ① VPS（SSH 自动安装）
  if (type === "vps") {
    const html = `<div class="grid grid-2">
      <div class="form-row"><label for="add-vps-name">名称</label><input class="input" id="add-vps-name" data-add-field="name" type="text" placeholder="vps-relay" autocomplete="off"></div>
      <div class="form-row"><label for="add-vps-host">VPS Host / IP</label><input class="input" id="add-vps-host" data-add-field="host" type="text" placeholder="203.0.113.10" autocomplete="off"></div>
      <div class="form-row"><label for="add-vps-user">SSH 用户</label><input class="input" id="add-vps-user" data-add-field="user" type="text" placeholder="root" value="root" autocomplete="off"></div>
      <div class="form-row"><label for="add-vps-password">SSH 密码</label><input class="input" id="add-vps-password" data-add-field="password" type="password" placeholder="VPS 登录密码" autocomplete="new-password"></div>
      <div class="form-row"><label for="add-vps-sshport">SSH 端口</label><input class="input" id="add-vps-sshport" data-add-field="sshPort" type="number" value="22" min="1" max="65535"></div>
      <div class="form-row"><label for="add-vps-port">中继端口</label><input class="input" id="add-vps-port" data-add-field="port" type="number" value="8788" min="1" max="65535"></div>
      <div class="form-row"><label for="add-vps-iface">网卡名（用于 IP 池）</label><input class="input" id="add-vps-iface" data-add-field="iface" type="text" placeholder="eth0" autocomplete="off"></div>
    </div>
    <p class="tiny muted" style="margin-top:var(--space-2)">需要 python3、root 或免密 sudo、SSH 密码登录；安装后需在云厂商安全组放行中继端口。</p>
    <p class="tiny" data-vps-install-status hidden style="margin-top:var(--space-2);color:var(--color-accent)"></p>
    <div class="form-actions">
      <button type="button" class="btn btn--md btn--ghost" data-act="close">取消</button>
      <button type="button" class="btn btn--md btn--primary" data-add-vps-install data-autofocus>${icon("rocket", 14)} 安装</button>
    </div>`;
    const modal = openModal(html, { title: "添加中继 · VPS（SSH 自动安装）" });
    modal.overlay.addEventListener("click", async (event) => {
      if (!event.target.closest("[data-add-vps-install]")) return;
      const get = (key) => modal.overlay.querySelector(`[data-add-field="${key}"]`)?.value.trim() || "";
      const body = {
        name: get("name") || undefined,
        host: get("host"),
        user: get("user") || "root",
        password: get("password"),
        sshPort: Number(get("sshPort") || 22),
        port: Number(get("port") || 8788),
        iface: get("iface"),
      };
      if (!body.host || !body.password) {
        toast.error("请填写 VPS Host 与 SSH 密码");
        return;
      }
      /**
       * ★ 2026-11-21：加进度反馈 + 按钮锁。
       *
       * ── 原来会怎样（审查实测）
       *   SSH 连接远程装 Python 是**几十秒级**的操作，但弹窗毫无变化
       *   （无 spinner、无文案、按钮仍可点）→ 用户以为卡死，再点一次 →
       *   两次安装并发。平台部署（Cloudflare 等）有 SSE 进度弹层，这条什么都没有。
       *
       * ── 现在
       *   按钮 disable + 文案「安装中…（最长约 1 分钟）」+ 状态行提示，
       *   让用户知道在等什么、也不要重复点。
       */
      const installBtn = event.target.closest("[data-add-vps-install]");
      const statusEl = modal.overlay.querySelector("[data-vps-install-status]");
      const originalText = installBtn?.innerHTML;
      if (installBtn) { installBtn.disabled = true; installBtn.innerHTML = "安装中…"; }
      if (statusEl) { statusEl.hidden = false; statusEl.textContent = "正在通过 SSH 连接并安装中继（最长约 1 分钟）…"; }
      try {
        await apiPost("/api/relays/vps/install", body);
        closeModal();
        toast.success("VPS 中继安装完成");
        await load();
        paint();
      } catch (err) {
        toast.error(errorMessage(err));
        // 失败要恢复按钮，否则用户改完参数也点不了「安装」
        if (installBtn) { installBtn.disabled = false; installBtn.innerHTML = originalText; }
        if (statusEl) { statusEl.hidden = true; statusEl.textContent = ""; }
      }
    }, bindAbort?.signal ? { signal: bindAbort.signal } : undefined);
    return;
  }

  // ── ② custom / socks（URL 直填）
  if (type === "custom" || type === "socks") {
    const isSocks = type === "socks";
    const html = `<div class="form-row"><label for="add-url-name">名称</label><input class="input" id="add-url-name" data-add-field="name" type="text" placeholder="${isSocks ? "my-socks-proxy" : "my-http-relay"}" autocomplete="off"></div>
      <div class="form-row"><label for="add-url-url">${isSocks ? "SOCKS5 地址" : "中继 URL"}</label>
        <input class="input" id="add-url-url" data-add-field="url" type="text" placeholder="${isSocks ? "socks5://user:pass@1.2.3.4:1080" : "https://relay.example.com"}" autocomplete="off" spellcheck="false"></div>
      ${isSocks
        ? `<p class="tiny muted">支持用户名密码鉴权（写在 URL 里）；域名解析默认交给代理端（等同 socks5h）。聊天/登录出站会经此代理直连目标，不使用 x-relay 协议。</p>`
        : `<div class="form-row"><label for="add-url-token">共享 Token（可选）</label><input class="input" id="add-url-token" data-add-field="token" type="password" placeholder="RELAY_TOKEN" autocomplete="off"></div>
           <p class="tiny muted">外部中继需支持 x-relay-target / x-relay-path 协议头。</p>`}
    <div class="form-actions">
      <button type="button" class="btn btn--md btn--ghost" data-act="close">取消</button>
      <button type="button" class="btn btn--md btn--primary" data-add-confirm data-autofocus>添加</button>
    </div>`;
    const modal = openModal(html, { title: `添加中继 · ${meta.label}` });
    modal.overlay.addEventListener("click", async (event) => {
      if (!event.target.closest("[data-add-confirm]")) return;
      const get = (key) => modal.overlay.querySelector(`[data-add-field="${key}"]`)?.value.trim() || "";
      const url = get("url");
      if (!url) {
        toast.error(isSocks ? "请填写 SOCKS5 地址" : "请填写中继 URL");
        return;
      }
      try {
        if (isSocks) {
          await apiPost("/api/relays", { platform: "socks", name: get("name") || undefined, url });
        } else {
          await apiPost("/api/relays", { platform: "custom", name: get("name") || undefined, url, token: get("token") || undefined });
        }
        closeModal();
        toast.success("中继已添加");
        await load();
        paint();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    }, bindAbort?.signal ? { signal: bindAbort.signal } : undefined);
    return;
  }

  // ── ③ Cloudflare / Vercel / Deno：凭据 → 平台部署流
  const card = DEPLOY_CARDS.find((c) => c.platform === type);
  if (!card) return;
  const html = `<div class="form-row"><label for="add-deploy-name">名称</label><input class="input" id="add-deploy-name" data-add-field="name" type="text" placeholder="relay-name" autocomplete="off"></div>
    ${fieldRowsHtml(card.fields)}
    <p class="tiny muted" style="margin-top:var(--space-2)">凭据仅用于当次部署请求，不会写入本地文件或日志。</p>
    <div class="form-actions">
      <button type="button" class="btn btn--md btn--ghost" data-act="close">取消</button>
      <button type="button" class="btn btn--md btn--primary" data-add-deploy="${esc(type)}" data-autofocus>${icon("rocket", 14)} 部署</button>
    </div>`;
  const modal = openModal(html, { title: `添加中继 · ${meta.label}`, subtitle: card.desc });
  modal.overlay.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-add-deploy]");
    if (!btn) return;
    const values = {};
    modal.overlay.querySelectorAll("[data-add-field]").forEach((input) => {
      values[input.dataset.addField] = input.value.trim();
    });
    for (const field of card.required) {
      if (!values[field]) {
        toast.error("请填写全部必填字段");
        return;
      }
    }
    const name = values.name || `relay-${Date.now().toString(36)}`;
    const credentials = {};
    card.credentials.forEach((key) => {
      credentials[key] = values[key];
    });
    btn.disabled = true;
    try {
      const data = await apiPost("/api/relays", { platform: type, name, credentials });
      closeModal();
      openDeployProgressModal(type, data.deployId, data.events || []);
    } catch (err) {
      toast.error(errorMessage(err));
      btn.disabled = false;
    }
  }, bindAbort?.signal ? { signal: bindAbort.signal } : undefined);
}

// ════════════════════════════════════════════════════════════
// 表格行（旧 L212-247）
// ════════════════════════════════════════════════════════════

function relayRow(r) {
  const socks = isSocksDisplay(r);
  const ips = Array.isArray(r.ips) ? r.ips : [];
  const address = socks ? maskSocks(r.url) : r.url;
  return `<tr data-relay-row="${esc(r.id)}">
    <td class="relay-name-cell">
      <div class="relay-name" title="${esc(r.name)}">${esc(r.name)}${mockBadge(r.mock)}</div>
      <div class="relay-url mono" title="${esc(address || "")}">${esc(address || "—")}</div>
    </td>
    <td class="relay-type-cell">${platformTag(r.type)}</td>
    <td class="relay-status-cell"><div class="relay-status">${statusPill(r.lastTest)}${r.enabled ? "" : `<span class="badge">已停用</span>`}</div></td>
    <td class="col-num relay-ip-cell">${r.type === "vps" ? `<span class="num">${ips.length}</span>` : `<span class="relay-ip-empty">—</span>`}</td>
    <td class="col-num relay-actions-cell">
      <div class="row" style="gap:var(--space-1);justify-content:flex-end">
        ${!socks ? `<button class="btn btn--sm btn--ghost" type="button" data-copy-url="${esc(r.url)}" title="复制 URL" aria-label="复制中继 ${esc(r.name || r.id)} 的 URL">${icon("copy", 14)}</button>` : ""}
        <button class="btn btn--sm btn--ghost" type="button" data-test="${esc(r.id)}" title="测试连通性">${icon("activity", 13)} 测试</button>
        <label class="switch" title="${r.enabled ? "已启用" : "已停用"}">
          <input type="checkbox" data-enabled-toggle="${esc(r.id)}" ${r.enabled ? "checked" : ""} aria-label="${r.enabled ? "停用" : "启用"}中继 ${esc(r.name || r.id)}">
          <span class="switch__track"></span>
        </label>
        <button class="btn btn--sm btn--ghost" type="button" data-relay-edit="${esc(r.id)}" title="编辑" aria-label="编辑中继 ${esc(r.name || r.id)}">${icon("edit", 14)}</button>
        ${/* UI-3a B2：危险按钮统一 ghost，悬停才变危险色（不排一列红框）。 */ ""}
        <button class="btn btn--sm btn--ghost is-danger-hover" type="button" data-relay-delete="${esc(r.id)}" title="删除" aria-label="删除中继 ${esc(r.name || r.id)}">${icon("trash", 14)}</button>
      </div>
    </td>
  </tr>
  ${r.type === "vps" ? `<tr class="relay-ip-row"><td colspan="5" class="relay-ip-row__cell">
    <div class="row" style="gap:var(--space-2);flex-wrap:wrap;align-items:center">
      <span class="relay-url-label">出口 IP 池</span>
      ${ips.map((ip) => `<span class="badge">${esc(ip)}<button type="button" class="btn btn--sm btn--ghost" data-vps-ip-remove="${esc(r.id)}" data-ip="${esc(ip)}" title="删除此 IP" aria-label="删除出口 IP ${esc(ip)}">×</button></span>`).join("")}
      ${ips.length === 0 ? `<span class="relay-url-label">暂无</span>` : ""}
      <input class="input" style="width:180px" data-vps-ip-input="${esc(r.id)}" placeholder="203.0.113.10/32" aria-label="新增出口 IP">
      <button type="button" class="btn btn--sm btn--ghost" data-vps-ip-add="${esc(r.id)}">${icon("plus", 12)} 添加 IP</button>
    </div>
  </td></tr>` : ""}`;
}

// ════════════════════════════════════════════════════════════
// 视图（旧 L258-335）
// ════════════════════════════════════════════════════════════

function view() {
  if (state.error && state.relays.length === 0) {
    return `<div class="page">
      <div class="error">
        <div class="error__title">中继数据加载失败</div>
        <div class="error__text">${esc(state.error)}</div>
        <button class="btn btn--md btn--primary" type="button" data-act="reload">${icon("refresh", 14)} 重试</button>
      </div>
    </div>`;
  }
  const relays = state.relays || [];
  // 汇总口径抽到 components/relay-health.js（唯一实现，且可被行为测试覆盖）：
  // 只统计 lastTest 存在且 status 是已知三态的记录 —— 旧记录缺 status 时
  // 把它算进「失败」会让数字与实际三态对不上（审查 P2-6）。
  const summary = summarizeRelayHealth(relays);
  const enabledN = summary.enabled;
  const okN = summary.ok;
  const badN = summary.bad;
  const ipTotal = relays.reduce((n, r) => n + (Array.isArray(r.ips) ? r.ips.length : 0), 0);

  const cell = (label, value, sub, tone = "") => `<div class="strip__cell" data-strip-label="${esc(label)}">
    <div class="strip__label">${esc(label)}</div>
    <div class="strip__value ${tone}">${value}</div>
    <div class="strip__sub">${esc(sub)}</div>
  </div>`;

  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">中继</h1>
      <p class="page-head__desc">VPS / Cloudflare / Vercel / SOCKS 出网通道</p>
    </div>
    <div class="page-head__actions">
      <button class="btn btn--md btn--ghost" type="button" data-act="reload">${icon("refresh", 12)} 刷新</button>
      <div style="position:relative">
        <button class="btn btn--md btn--primary" type="button" data-add-relay-toggle>${icon("plus", 14)} 添加中继</button>
        <div id="add-relay-menu" style="position:absolute;right:0;top:calc(100% + 4px);z-index:var(--z-popover);min-width:280px;border:1px solid var(--color-line);border-radius:var(--radius-md);background:var(--color-bg-elev);box-shadow:var(--shadow-3);padding:var(--space-1)" ${state.addMenuOpen ? "" : "hidden"}>
          ${ADD_TYPES.map((t) => `<button type="button" class="btn btn--sm btn--ghost" data-add-relay-type="${esc(t.id)}" style="display:flex;flex-direction:column;align-items:flex-start;width:100%;height:auto;padding:var(--space-2)">
            <span class="field-row__text">${esc(t.label)}</span>
            <span class="tiny muted">${esc(t.desc)}</span>
          </button>`).join("")}
        </div>
      </div>
    </div>
  </header>

  <div class="strip">
    ${cell("中继", String(relays.length), "出网通道", "is-primary")}
    ${cell("启用", String(enabledN), `已停用 ${relays.length - enabledN}`, "strip__value--secondary")}
    ${cell("连通", String(okN), badN ? `${badN} 个失败` : (summary.tested ? "全部正常" : "未测试"), badN ? "strip__value--secondary is-warn" : "strip__value--secondary")}
    ${cell("出口 IP", String(ipTotal), "VPS 池合计", "strip__value--secondary")}
  </div>

  <section class="card">
    <header class="card__head">
      <div class="card__titles">
        <div class="card__title">中继列表</div>
        <div class="card__desc">${relays.length ? `共 ${relays.length} 个中继 · 可测试连通性并在设置/账号中绑定` : "点「添加中继」创建第一个出网通道"}</div>
      </div>
    </header>
    ${state.loading && relays.length === 0
      ? `<div class="card__body">${[0, 1].map(() => `<div class="sk-row"><div class="sk sk--circle"></div><div class="sk sk--line"></div></div>`).join("")}</div>`
      : relays.length === 0
        ? `<div class="card__body">
            <div class="empty">
              <div class="empty__icon" aria-hidden="true">${icon("rocket", 22)}</div>
              <div class="empty__title">还没有中继</div>
              <div class="empty__text">点右上角「添加中继」选择类型创建；SOCKS5 可填任何标准代理。</div>
            </div>
          </div>`
        : `<div class="card__body--table">
            <div class="dt-wrap" style="border:0;border-radius:0">
              ${/* UI-3a B1：出口 IP 列在「一个 IP 都没有」时收窄。
                     fixed 布局下所有行必须共用列宽，所以按整表判断而不是按行。 */ ""}
              <table class="dt dt--fixed relays-tbl${ipTotal === 0 ? " relays-tbl--no-ip" : ""}">
                <thead><tr>
                  <th class="col-name">名称 / 地址</th><th class="col-type">类型</th><th class="col-status">状态</th><th class="col-num col-ip">出口 IP</th><th class="col-num col-actions">操作</th>
                </tr></thead>
                <tbody>${relays.map(relayRow).join("")}</tbody>
              </table>
            </div>
          </div>`}
  </section>

  ${state.clashHtml ? (state.clashLive ? clashPanelCurrentHtml() : state.clashHtml) : ""}
</div>`;
}

function paint() {
  if (container) container.innerHTML = view();
}

// ════════════════════════════════════════════════════════════
// 数据
// ════════════════════════════════════════════════════════════

async function load() {
  try {
    const data = await apiGet("/api/relays");
    state.relays = data?.relays || [];
    state.loading = false;
    state.error = null;
  } catch (err) {
    // 必须把错误写进 state：改前只 set({loading:false}) → view() 拿空数组
    // 渲染成「还没有中继」，用户会以为真没有中继而不是请求失败。
    state.loading = false;
    state.error = errorMessage(err);
    toast.error(errorMessage(err));
  }
}

/**
 * 加载 Clash 面板 HTML（失败时降级为一行提示，不抛）。
 * ★ 与原实现的差异：原实现有 silent 模式（只写 store 不重绘）。
 *   这里 load 与 clash 并行取完后**统一 paint 一次**，从根上避免
 *   「两次重绘撞上用户点击 → 菜单看起来点不开」那个概率性 bug。
 */
async function loadClashPanel() {
  try {
    state.clashHtml = await clashPanelHtml();
    // 数据到手 → 之后每次 paint() 都按 store 现算（保住「显示订阅地址」这类前端态）
    state.clashLive = true;
  } catch (err) {
    state.clashLive = false;
    state.clashHtml = `<section class="card"><header class="card__head"><div class="card__titles">
      <div class="card__title">Clash 订阅 → 中继</div>
      <div class="card__desc">加载失败：${esc(errorMessage(err))}</div>
    </div></header></section>`;
  }
}

// ════════════════════════════════════════════════════════════
// 部署进度弹层（旧 L349-427：SSE + 5 秒兜底轮询）
// ════════════════════════════════════════════════════════════

function openDeployProgressModal(platform, deployIdValue, snapshotEvents) {
  const meta = platformMeta(platform);
  const modal = openModal(renderDeployModal(platform, snapshotEvents), {
    title: "部署中继",
    subtitle: `${meta.label} · 部署完成后自动登记到本地`,
    onClose: () => {
      if (deploySubscription) deploySubscription.abort();
      deploySubscription = null;
    },
  });

  const bodyEl = () => modal.overlay.querySelector("#deploy-progress-body");
  let events = [...snapshotEvents];
  let finished = false;

  modal.overlay.addEventListener("click", async (event) => {
    const copyEl = event.target.closest("[data-copy-url]");
    if (copyEl) {
      if (await copyText(copyEl.dataset.copyUrl)) toast.success("已复制中继 URL");
      return;
    }
    const openEl = event.target.closest("[data-open-url]");
    if (openEl && !safeOpenUrl(openEl.dataset.openUrl)) toast.error("链接协议不安全");
  }, bindAbort?.signal ? { signal: bindAbort.signal } : undefined);

  const renderBody = () => {
    if (!bodyEl()) return;
    bodyEl().innerHTML = `${renderDeploySteps(events)}${renderDeployOutcome(events)}`;
  };

  const finish = (ok, message) => {
    if (finished) return;
    finished = true;
    if (deploySubscription) deploySubscription.abort();
    deploySubscription = null;
    load().then(paint);
    if (ok) toast.success(message || "中继部署成功");
    else toast.error(message || "中继部署失败");
  };

  const applyFallbackPolling = async () => {
    try {
      const data = await apiGet(`/api/relays/deployments/${deployIdValue}`);
      events = data.events || events;
      renderBody();
      if (data.done) {
        const outcome = data.outcome || {};
        finish(!outcome.error, outcome.error || "中继部署成功");
      } else {
        setTimeout(applyFallbackPolling, 3000);
      }
    } catch {
      setTimeout(applyFallbackPolling, 3000);
    }
  };

  let gotFirstEvent = false;
  const fallbackTimer = setTimeout(() => {
    if (!gotFirstEvent) {
      if (deploySubscription) deploySubscription.abort();
      deploySubscription = null;
      applyFallbackPolling();
    }
  }, 5000);

  deploySubscription = subscribeSse(`/api/relays/deploy-events?deployId=${encodeURIComponent(deployIdValue)}`, {
    onEvent: (eventName, evtData) => {
      gotFirstEvent = true;
      clearTimeout(fallbackTimer);
      if (eventName === "step") events.push({ type: "step", ...evtData });
      else if (eventName === "result") events.push({ type: "result", ...evtData });
      else if (eventName === "error") events.push({ type: "error", ...evtData });
      renderBody();
      if (eventName === "result") finish(true, "中继部署成功");
      else if (eventName === "error") finish(false, evtData?.message || "中继部署失败");
    },
    onError: () => {},
  });
}

// ════════════════════════════════════════════════════════════
// 生命周期
// ════════════════════════════════════════════════════════════

export const meta = {
  title: "中继",
  subtitle: "VPS / Cloudflare / Vercel / SOCKS 出网通道",
  eyebrow: "RELAYS",
};

export async function render(target) {
  container = target;
  state.loading = true;
  state.error = null;
  paint();

  bindAbort?.abort();
  bindAbort = new AbortController();
  const sig = { signal: bindAbort.signal };

  target.addEventListener("click", async (event) => {
    // Clash 面板的交互：面板挂在 [data-clash-body] 内，用原始 event.target 判断归属
    const clusterBody = event.target.closest?.("[data-clash-body]");
    if (clusterBody) {
      await handleClashClick(event, event.target);
      return;
    }

    const el = event.target.closest(
      "[data-act], [data-add-relay-toggle], [data-add-relay-type], [data-test], [data-relay-edit], [data-relay-delete], " +
      "[data-copy-url], [data-open-url], [data-vps-ip-add], [data-vps-ip-remove]"
    );
    if (!el) return;

    if (el.dataset.act === "reload") { await load(); paint(); return; }
    if (el.dataset.act === "close") { closeModal(); return; }
    if (el.dataset.act === "save-relay") { /* 由编辑弹层内部处理 */ return; }
    if (el.dataset.act === "cancel") { closeModal(); return; }

    if (el.dataset.addRelayToggle !== undefined) {
      state.addMenuOpen = !state.addMenuOpen;
      paint();
      return;
    }
    if (el.dataset.addRelayType) {
      state.addMenuOpen = false;
      paint();
      openAddRelayModal(el.dataset.addRelayType);
      return;
    }
    if (el.dataset.vpsIpAdd) {
      const id = el.dataset.vpsIpAdd;
      const input = container.querySelector(`[data-vps-ip-input="${id}"]`);
      const ip = input?.value.trim();
      if (!ip) { toast.error("请输入 IP/CIDR"); return; }
      try {
        await apiPost(`/api/relays/${id}/ips`, { ip });
        toast.success("出口 IP 已添加");
        await load();
        paint();
      } catch (err) {
        toast.error(errorMessage(err));
      }
      return;
    }
    if (el.dataset.vpsIpRemove) {
      const id = el.dataset.vpsIpRemove;
      const ip = el.dataset.ip;
      try {
        await apiDelete(`/api/relays/${id}/ips`, { ip });
        toast.success("出口 IP 已删除");
        await load();
        paint();
      } catch (err) {
        toast.error(errorMessage(err));
      }
      return;
    }
    if (el.dataset.test) {
      const id = el.dataset.test;
      /**
       * ★ 2026-11-21：加「测试中…」文案（与 accounts 页的 withBusyLabel 同款体验）。
       *   原来只 disable、文案不变 —— 测试一个中继要连上游几秒，
       *   期间用户不知道在跑还是死了。
       */
      const idleText = el.innerHTML;
      el.disabled = true;
      el.textContent = "测试中…";
      try {
        const result = await apiPost(`/api/relays/${id}/test`, {});
        const label = result.status === "healthy" ? "健康" : result.status === "misconfigured" ? "配置异常" : "不可达";
        toast.success(`测试完成：${label}${result.httpStatus ? `（HTTP ${result.httpStatus}）` : ""}`);
        await load();
        paint();
      } catch (err) {
        toast.error(errorMessage(err));
      } finally {
        // 成功路径 paint() 已重建 DOM（旧节点脱离文档，赋值无副作用）；
        // 失败路径要手动还原文案，否则按钮永远停在「测试中…」
        el.innerHTML = idleText;
        el.disabled = false;
      }
      return;
    }
    if (el.dataset.relayEdit) {
      openEditRelayModal(el.dataset.relayEdit);
      return;
    }
    if (el.dataset.relayDelete) {
      const id = el.dataset.relayDelete;
      const ok = await confirmModal({
        title: "删除中继",
        message: "仅删除本地记录；远端资源请用 CLI relay remove --purge 或平台控制台清理。",
        confirmText: "删除",
        danger: true,
      });
      if (!ok) return;
      try {
        await apiDelete(`/api/relays/${id}`);
        toast.success("中继已删除");
        await load();
        paint();
      } catch (err) {
        toast.error(errorMessage(err));
      }
      return;
    }
    if (el.dataset.copyUrl) {
      if (await copyText(el.dataset.copyUrl)) toast.success("已复制中继 URL");
      return;
    }
    if (el.dataset.openUrl) {
      if (!safeOpenUrl(el.dataset.openUrl)) toast.error("链接协议不安全");
      return;
    }
  }, sig);

  target.addEventListener("change", async (event) => {
    const el = event.target.closest("[data-enabled-toggle]");
    if (!el) return;
    const id = el.dataset.enabledToggle;
    /**
     * ★ 2026-11-21 两处修补（与 api-keys 页同款问题）：
     *   ① 加 disable —— 快速连拨两次会发两个相反 PUT，最终状态不确定
     *   ② 成功后刷新数据带的「启用 / 已停用」—— 原来只回写 state，
     *      数字纹丝不动，用户以为没生效
     */
    el.disabled = true;
    try {
      await apiPut(`/api/relays/${id}/enabled`, { enabled: el.checked });
      toast.success(el.checked ? "已启用" : "已停用");
      const relay = state.relays.find((r) => r.id === id);
      if (relay) relay.enabled = el.checked;
      refreshRelayStrip();
    } catch (err) {
      toast.error(errorMessage(err));
      el.checked = !el.checked;
    } finally {
      el.disabled = false;
    }
  }, sig);

  /** 只重算数据带的「启用 / 已停用」（不整页重绘）。 */
  function refreshRelayStrip() {
    const relays = state.relays || [];
    const enabledN = relays.filter((r) => r.enabled !== false).length;
    const cellEl = [...(container?.querySelectorAll("[data-strip-label]") || [])]
      .find((c) => c.dataset.stripLabel === "启用");
    if (!cellEl) return;
    const v = cellEl.querySelector(".strip__value");
    const s = cellEl.querySelector(".strip__sub");
    if (v) v.textContent = String(enabledN);
    if (s) s.textContent = `已停用 ${relays.length - enabledN}`;
  }

  // 点空白处收起添加菜单（用同一 signal，destroy 时一并清）
  target.ownerDocument.addEventListener("click", (event) => {
    if (!container || !state.addMenuOpen) return;
    if (event.target.closest("#add-relay-menu") || event.target.closest("[data-add-relay-toggle]")) return;
    state.addMenuOpen = false;
    paint();
  }, sig);

  await Promise.all([load(), loadClashPanel()]);
  paint();
}

/** 编辑中继弹层（旧 L498-540） */
function openEditRelayModal(id) {
  const relay = state.relays.find((r) => r.id === id);
  if (!relay) return;
  const isSocks = isSocksDisplay(relay);
  const modal = openModal(
    `<div class="form-row"><label for="relay-edit-name">名称</label><input class="input" id="relay-edit-name" type="text" maxlength="60" value="${esc(relay.name || "")}" data-autofocus></div>
     <div class="form-row"><label for="relay-edit-url">${isSocks ? "SOCKS5 地址" : "中继 URL"}</label><input class="input" id="relay-edit-url" type="text" value="${esc(relay.url || "")}" placeholder="${isSocks ? "socks5://user:pass@1.2.3.4:1080" : "https://relay.example.com"}"></div>
     ${isSocks ? "" : `<div class="form-row"><label for="relay-edit-token">共享 Token</label><input class="input" id="relay-edit-token" type="password" placeholder="留空表示保持不变"></div>`}
     <div class="form-row"><label for="relay-edit-note">备注</label><input class="input" id="relay-edit-note" type="text" maxlength="200" value="${esc(relay.note || "")}" placeholder="可选"></div>
     <div class="form-actions">
       <button type="button" class="btn btn--md btn--ghost" data-act="cancel">取消</button>
       <button type="button" class="btn btn--md btn--primary" data-act="save-relay">保存</button>
     </div>`,
    { title: "编辑中继", subtitle: platformMeta(relay.type).label }
  );
  /**
   * 保存逻辑抽成函数，三条入口共用：点「保存」、点「取消」之外的回车、以及
   * 下方 onSubmit 选项。
   * ★ 2026-11-23：这正是 modal.js 新增 onSubmit 的预期用途 ——
   *   四个单行输入框的编辑弹层，用户在哪个框里敲回车都该是「保存」。
   *   抽成一份而不是复制两份，避免参数校验与「Token 留空不改」的语义漂移。
   */
  let saving = false;
  const save = async () => {
    if (saving) return;
    const name = modal.overlay.querySelector("#relay-edit-name")?.value.trim() || "";
    const url = modal.overlay.querySelector("#relay-edit-url")?.value.trim() || "";
    const token = modal.overlay.querySelector("#relay-edit-token")?.value.trim() || "";
    const note = modal.overlay.querySelector("#relay-edit-note")?.value.trim() || "";
    if (!name) {
      toast.error("名称不能为空");
      flagField("#relay-edit-name");
      return;
    }
    // Token 留空表示「不改」：不发这个字段，避免把已有 Token 清掉
    const patch = { name, url, note };
    if (token) patch.token = token;
    saving = true;
    const btn = modal.overlay.querySelector("[data-act='save-relay']");
    if (btn) btn.disabled = true;
    try {
      await apiPut(`/api/relays/${id}`, patch);
      closeModal();
      toast.success("中继已更新");
      await load();
      paint();
    } catch (err) {
      toast.error(errorMessage(err));
      saving = false;
      if (btn) btn.disabled = false;
    }
  };
  modal.onSubmit(save);
  modal.overlay.addEventListener("click", async (event) => {
    if (event.target.closest("[data-act='cancel']")) {
      closeModal();
      return;
    }
    if (!event.target.closest("[data-act='save-relay']")) return;
    await save();
  }, bindAbort?.signal ? { signal: bindAbort.signal } : undefined);
}

export function destroy() {
  if (deploySubscription) deploySubscription.abort();
  deploySubscription = null;
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  state.addMenuOpen = false;
  // ★ 审查 P1-2：离开本页即恢复订阅地址脱敏（停留期间的列表刷新不收起，
  //   见 clash-panel.js::resetReveals 的说明）。
  resetReveals();
  container = null;
}
