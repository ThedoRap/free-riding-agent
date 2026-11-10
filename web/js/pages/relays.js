import { errorFrameHtml } from "../frame.js";
import { esc, on, copyText, safeOpenUrl } from "../dom.js";
import { apiGet, apiPost, apiPut, apiDelete, subscribeSse } from "../api.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { tokenBadge, statusPill, mockBadge } from "../components/status-pill.js";
import { renderDeployModal, renderDeploySteps, renderDeployOutcome } from "../components/deploy-progress.js";
import { confirmModal, openModal, closeModal } from "../components/modal.js";
import { createStore } from "../store.js";
import { platformLogo, platformMeta, platformTag, emptyState, loadingBlock, errorMessage } from "../ui.js";
import { clashPanelHtml, handleClashClick } from "../components/clash-panel.js";

/**
 * 中继页（#/relays，2026-10-27 重排）：
 *   · 主体是**中继列表**（紧凑行：平台 / 名称 / URL / 状态 / 操作）
 *   · 右上角「添加中继」下拉选类型 → 弹窗填参（VPS / 自定义 HTTP / SOCKS5 /
 *     Cloudflare / Vercel / Deno），不再把四套表单平铺在页面上
 */

const store = createStore({ relays: [], loading: true, clashHtml: "", error: null });

let container = null;
let unsubscribe = null;
let deploySubscription = null;
let refreshHandler = null;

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

/** 「添加中继」下拉里的类型清单。 */
const ADD_TYPES = [
  { id: "vps", label: "VPS 中继（SSH 自动安装）", desc: "在自己的服务器上安装 Python 转发器" },
  { id: "custom", label: "自定义 HTTP 中继", desc: "已支持 x-relay-target 协议的外部中继" },
  { id: "socks", label: "SOCKS5 代理", desc: "socks5:// 直连出网，支持用户名密码" },
  ...DEPLOY_CARDS.map((c) => ({ id: c.platform, label: `部署 ${platformMeta(c.platform).label}`, desc: c.desc })),
];

function fieldRowsHtml(fields) {
  return fields.map((f) => `<div class="form-row">
    <label>${esc(f.label)}</label>
    <input type="${esc(f.type)}" data-add-field="${esc(f.key)}"
      placeholder="${esc(f.placeholder || "")}" value="${esc(f.value || "")}" autocomplete="off" spellcheck="false">
  </div>`).join("");
}

/** 添加中继弹窗：按类型渲染对应字段；提交走各自原有 API。 */
function openAddRelayModal(type) {
  const meta = platformMeta(type);
  if (type === "vps") {
    const html = `<div class="grid grid-2">
      <div class="form-row"><label>名称</label><input data-add-field="name" type="text" placeholder="vps-relay" autocomplete="off"></div>
      <div class="form-row"><label>VPS Host / IP</label><input data-add-field="host" type="text" placeholder="203.0.113.10" autocomplete="off"></div>
      <div class="form-row"><label>SSH 用户</label><input data-add-field="user" type="text" placeholder="root" value="root" autocomplete="off"></div>
      <div class="form-row"><label>SSH 密码</label><input data-add-field="password" type="password" placeholder="VPS 登录密码" autocomplete="new-password"></div>
      <div class="form-row"><label>SSH 端口</label><input data-add-field="sshPort" type="number" value="22" min="1" max="65535"></div>
      <div class="form-row"><label>中继端口</label><input data-add-field="port" type="number" value="8788" min="1" max="65535"></div>
      <div class="form-row"><label>网卡名（用于 IP 池）</label><input data-add-field="iface" type="text" placeholder="eth0" autocomplete="off"></div>
    </div>
    <p class="muted" style="margin-top:8px;font-size:10.5px">需要 python3、root 或免密 sudo、SSH 密码登录；安装后需在云厂商安全组放行中继端口。</p>
    <div class="modal-actions" style="margin-top:12px">
      <button type="button" class="btn" data-act="close">取消</button>
      <button type="button" class="btn btn-primary" data-add-vps-install data-autofocus>${icon("rocket", 14)} 安装</button>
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
      try {
        await apiPost("/api/relays/vps/install", body);
        closeModal();
        toast.success("VPS 中继安装完成");
        await refresh();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    });
    return;
  }

  if (type === "custom" || type === "socks") {
    const isSocks = type === "socks";
    const html = `<div class="form-row"><label>名称</label><input data-add-field="name" type="text" placeholder="${isSocks ? "my-socks-proxy" : "my-http-relay"}" autocomplete="off"></div>
      <div class="form-row"><label>${isSocks ? "SOCKS5 地址" : "中继 URL"}</label>
        <input data-add-field="url" type="text" placeholder="${isSocks ? "socks5://user:pass@1.2.3.4:1080" : "https://relay.example.com"}" autocomplete="off" spellcheck="false"></div>
      ${isSocks
        ? `<p class="muted" style="font-size:11px">支持用户名密码鉴权（写在 URL 里）；域名解析默认交给代理端（等同 socks5h）。聊天/登录出站会经此代理直连目标，不使用 x-relay 协议。</p>`
        : `<div class="form-row"><label>共享 Token（可选）</label><input data-add-field="token" type="password" placeholder="RELAY_TOKEN" autocomplete="off"></div>
           <p class="muted" style="font-size:11px">外部中继需支持 x-relay-target / x-relay-path 协议头。</p>`}
    <div class="modal-actions" style="margin-top:12px">
      <button type="button" class="btn" data-act="close">取消</button>
      <button type="button" class="btn btn-primary" data-add-confirm data-autofocus>添加</button>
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
        await refresh();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    });
    return;
  }

  // Cloudflare / Vercel / Deno：凭据 → 走平台部署流
  const card = DEPLOY_CARDS.find((c) => c.platform === type);
  if (!card) return;
  const html = `<div class="form-row"><label>名称</label><input data-add-field="name" type="text" placeholder="relay-name" autocomplete="off"></div>
    ${fieldRowsHtml(card.fields)}
    <p class="muted" style="margin-top:8px;font-size:10.5px">凭据仅用于当次部署请求，不会写入本地文件或日志。</p>
    <div class="modal-actions" style="margin-top:12px">
      <button type="button" class="btn" data-act="close">取消</button>
      <button type="button" class="btn btn-primary" data-add-deploy="${esc(type)}" data-autofocus>${icon("rocket", 14)} 部署</button>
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
  });
}

/**
 * 中继表的一行（task-4：卡片行 → 表格行）。
 *
 * 旧 relayRow 把整行做成一个带 border/radius 的「卡片」，行内还堆了
 * 内联 style（`padding:11px 14px;border:1px solid;border-radius:11px`）。
 * 表格化后：地址、类型、状态、出口 IP 数、操作各占一列，行高统一 44。
 * 所有 data-* 原样保留（复制/启停/测试/编辑/删除/VPS IP 增删）。
 */
function relayRow(r) {
  const meta = platformMeta(r.type);
  const socks = isSocksDisplay(r);
  const urlLabel = socks ? "SOCKS5 隧道" : r.url;
  const ips = Array.isArray(r.ips) ? r.ips : [];
  return `<tr data-relay-row="${esc(r.id)}">
    <td class="rl-name">
      <div class="rl-title">${esc(r.name)}${mockBadge(r.mock)}</div>
      <div class="rl-url" title="${esc(socks ? maskSocks(r.url) : r.url)}">${esc(socks ? maskSocks(r.url) : r.url)}</div>
    </td>
    <td class="rl-type">${platformTag(r.type)}</td>
    <td>${statusPill(r.lastTest)}${r.enabled ? "" : ` <span class="bdg is-plain is-muted">已停用</span>`}</td>
    <td class="col-num rl-ips">${r.type === "vps" ? `<span class="num">${ips.length}</span>` : `<span class="mdl-none">—</span>`}</td>
    <td>
      <div class="rl-actions">
        ${!socks ? `<button type="button" class="icon-x" data-copy-url="${esc(r.url)}" title="复制 URL" aria-label="复制中继 ${esc(r.name || r.id)} 的 URL">${icon("copy", 13)}</button>` : ""}
        <button type="button" class="btn-x is-sm" data-test="${esc(r.id)}">${icon("activity", 12)} 测试</button>
        <label class="switch" title="${r.enabled ? "已启用" : "已停用"}">
          <input type="checkbox" data-enabled-toggle="${esc(r.id)}" ${r.enabled ? "checked" : ""} aria-label="${r.enabled ? "停用" : "启用"}中继 ${esc(r.name || r.id)}">
          <span class="slider"></span>
        </label>
        <button type="button" class="icon-x" data-relay-edit="${esc(r.id)}" title="编辑" aria-label="编辑中继 ${esc(r.name || r.id)}">${icon("edit", 13)}</button>
        <button type="button" class="icon-x is-danger" data-relay-delete="${esc(r.id)}" title="删除" aria-label="删除中继 ${esc(r.name || r.id)}">${icon("trash", 13)}</button>
      </div>
    </td>
  </tr>
  ${r.type === "vps" ? `<tr class="rl-detail"><td colspan="5">
    <div class="rl-ip-pool">
      <span class="rl-ip-label">出口 IP 池</span>
      ${ips.map((ip) => `<span class="bdg is-plain">${esc(ip)}<button type="button" class="rl-ip-x" data-vps-ip-remove="${esc(r.id)}" data-ip="${esc(ip)}" title="删除此 IP" aria-label="删除出口 IP ${esc(ip)}">×</button></span>`).join("")}
      ${ips.length === 0 ? `<span class="mdl-none">暂无</span>` : ""}
      <input class="inp rl-ip-input" data-vps-ip-input="${esc(r.id)}" placeholder="203.0.113.10/32" aria-label="新增出口 IP">
      <button type="button" class="btn-x is-sm" data-vps-ip-add="${esc(r.id)}">${icon("plus", 12)} 添加 IP</button>
    </div>
  </td></tr>` : ""}`;
}

function isSocksDisplay(r) {
  return r.type === "socks" || /^socks5h?:\/\//i.test(r.url || "");
}

/** SOCKS 地址脱敏：隐藏 user:pass 部分。 */
function maskSocks(url) {
  return String(url || "").replace(/^(socks5h?:\/\/)[^/@]+@/, "$1***@");
}

function view(s) {
  // 请求失败且没有任何中继时显示错误框架，而不是「还没有中继」。
  if (s.error && !(s.relays || []).length) {
    return errorFrameHtml("relays", emptyState({
      iconName: "alert",
      title: "中继数据加载失败",
      text: s.error,
      action: `<button type="button" class="btn btn-primary" data-act="reload">${icon("refresh", 14)} 重试</button>`,
    }));
  }
  const relays = s.relays || [];
  const enabledN = relays.filter((r) => r.enabled !== false).length;
  const okN = relays.filter((r) => r.lastTest?.ok).length;
  const badN = relays.filter((r) => r.lastTest && !r.lastTest.ok).length;
  return `<div class="stack">
    <div class="strip">
      <div class="strip-cell">
        <div class="strip-label">中继</div>
        <div class="strip-value">${relays.length}</div>
        <div class="strip-sub">出网通道</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">启用</div>
        <div class="strip-value">${enabledN}</div>
        <div class="strip-sub">已停用 ${relays.length - enabledN}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">连通</div>
        <div class="strip-value ${badN ? "is-warn" : ""}">${okN}</div>
        <div class="strip-sub">${badN ? `${badN} 个失败` : relays.some((r) => r.lastTest) ? "全部正常" : "未测试"}</div>
      </div>
      <div class="strip-cell">
        <div class="strip-label">出口 IP</div>
        <div class="strip-value">${relays.reduce((n, r) => n + (Array.isArray(r.ips) ? r.ips.length : 0), 0)}</div>
        <div class="strip-sub">VPS 池合计</div>
      </div>
    </div>

    <div class="bar">
      <span class="bar-label">操作</span>
      <button type="button" class="btn-x is-sm" data-act="reload">${icon("refresh", 12)} 刷新</button>
      <span class="bar-spacer"></span>
      <div style="position:relative">
        <button type="button" class="btn-x is-primary" data-add-relay-toggle>${icon("plus", 14)} 添加中继</button>
        <div id="add-relay-menu" class="add-relay-menu" hidden>
          ${ADD_TYPES.map((t) => `<button type="button" class="add-relay-menu-item" data-add-relay-type="${esc(t.id)}">
            <span class="add-relay-menu-label">${esc(t.label)}</span>
            <span class="add-relay-menu-desc">${esc(t.desc)}</span>
          </button>`).join("")}
        </div>
      </div>
    </div>

    <section class="pnl">
      <div class="pnl-head">
        <div>
          <div class="pnl-title">中继列表</div>
          <div class="pnl-desc">${relays.length ? `共 ${relays.length} 个中继 · 可测试连通性并在设置/账号中绑定` : "点「添加中继」创建第一个出网通道"}</div>
        </div>
      </div>
      ${s.loading && relays.length === 0
        ? `<div class="pnl-body">${loadingBlock(2)}</div>`
        : relays.length === 0
          ? `<div class="pnl-body">${emptyState({
              iconName: "rocket",
              title: "还没有中继",
              text: "点右上角「添加中继」选择类型创建；SOCKS5 可填任何标准代理。",
            })}</div>`
          : `<div class="tbl-wrap"><table class="tbl rl-tbl">
              <thead><tr>
                <th>名称 / 地址</th><th>类型</th><th>状态</th><th class="col-num">出口 IP</th><th>操作</th>
              </tr></thead>
              <tbody>${relays.map(relayRow).join("")}</tbody>
            </table></div>`}
    </section>
    ${s.clashHtml || ""}
  </div>`;
}

async function refresh() {
  try {
    const data = await apiGet("/api/relays");
    store.set({ relays: data.relays || [], loading: false, error: null });
  } catch (err) {
    // 必须把错误写进 state：改前只 set({ loading:false })，view() 拿空数组
    // 渲染成「还没有中继」，用户会以为真没有中继而不是请求失败。
    store.set({ loading: false, error: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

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
  });

  const renderBody = () => {
    if (!bodyEl()) return;
    bodyEl().innerHTML = `${renderDeploySteps(events)}${renderDeployOutcome(events)}`;
  };

  const finish = (ok, message) => {
    if (finished) return;
    finished = true;
    if (deploySubscription) deploySubscription.abort();
    deploySubscription = null;
    refresh();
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

function bind() {
  // Clash 面板的交互：面板挂在 [data-clash-body] 内，直接用原始 event.target
  // 判断归属（on() 的 closest(selector) 对 "*" 会漏掉目标自身，这里不用它）。
  container.addEventListener("click", async (event) => {
    const body = event.target.closest?.("[data-clash-body]");
    if (!body) return;
    await handleClashClick(event, event.target);
  });
  on(container, "click", "[data-add-relay-toggle]", () => {
    const menu = container.querySelector("#add-relay-menu");
    if (menu) menu.hidden = !menu.hidden;
  });
  on(container, "click", "[data-add-relay-type]", (_e, el) => {
    const menu = container.querySelector("#add-relay-menu");
    if (menu) menu.hidden = true;
    openAddRelayModal(el.dataset.addRelayType);
  });
  on(container, "click", "[data-vps-ip-add]", async (_e, el) => {
    const id = el.dataset.vpsIpAdd;
    const input = container.querySelector(`[data-vps-ip-input="${id}"]`);
    const ip = input?.value.trim();
    if (!ip) {
      toast.error("请输入 IP/CIDR");
      return;
    }
    try {
      await apiPost(`/api/relays/${id}/ips`, { ip });
      toast.success("出口 IP 已添加");
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
  on(container, "click", "[data-vps-ip-remove]", async (_e, el) => {
    const id = el.dataset.vpsIpRemove;
    const ip = el.dataset.ip;
    try {
      await apiDelete(`/api/relays/${id}/ips`, { ip });
      toast.success("出口 IP 已删除");
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
  on(container, "click", "[data-act='reload']", () => refresh());
  on(container, "click", "[data-test]", async (_e, el) => {
    const id = el.dataset.test;
    el.disabled = true;
    try {
      const result = await apiPost(`/api/relays/${id}/test`, {});
      const label = result.status === "healthy" ? "健康" : result.status === "misconfigured" ? "配置异常" : "不可达";
      toast.success(`测试完成：${label}${result.httpStatus ? `（HTTP ${result.httpStatus}）` : ""}`);
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      el.disabled = false;
    }
  });
  on(container, "change", "[data-enabled-toggle]", async (_e, el) => {
    const id = el.dataset.enabledToggle;
    try {
      await apiPut(`/api/relays/${id}/enabled`, { enabled: el.checked });
      toast.success(el.checked ? "已启用" : "已停用");
    } catch (err) {
      toast.error(errorMessage(err));
      el.checked = !el.checked;
    }
  });
  on(container, "click", "[data-relay-edit]", (_e, el) => {
    const id = el.dataset.relayEdit;
    const relay = store.get().relays.find((r) => r.id === id);
    if (!relay) return;
    const isSocks = isSocksDisplay(relay);
    const modal = openModal(
      `<div class="form-row"><label>名称</label><input id="relay-edit-name" type="text" maxlength="60" value="${esc(relay.name || "")}" data-autofocus></div>
       <div class="form-row"><label>${isSocks ? "SOCKS5 地址" : "中继 URL"}</label><input id="relay-edit-url" type="text" value="${esc(relay.url || "")}" placeholder="${isSocks ? "socks5://user:pass@1.2.3.4:1080" : "https://relay.example.com"}"></div>
       ${isSocks ? "" : `<div class="form-row"><label>共享 Token</label><input id="relay-edit-token" type="password" placeholder="留空表示保持不变"></div>`}
       <div class="form-row"><label>备注</label><input id="relay-edit-note" type="text" maxlength="200" value="${esc(relay.note || "")}" placeholder="可选"></div>
       <div class="modal-actions">
         <button type="button" class="btn" data-act="cancel">取消</button>
         <button type="button" class="btn btn-primary" data-act="save-relay">保存</button>
       </div>`,
      { title: "编辑中继", subtitle: platformMeta(relay.type).label }
    );
    modal.overlay.addEventListener("click", async (event) => {
      if (event.target.closest("[data-act='cancel']")) {
        closeModal();
        return;
      }
      if (!event.target.closest("[data-act='save-relay']")) return;
      const name = modal.overlay.querySelector("#relay-edit-name")?.value.trim() || "";
      const url = modal.overlay.querySelector("#relay-edit-url")?.value.trim() || "";
      const token = modal.overlay.querySelector("#relay-edit-token")?.value.trim() || "";
      const note = modal.overlay.querySelector("#relay-edit-note")?.value.trim() || "";
      if (!name) {
        toast.error("名称不能为空");
        return;
      }
      // Token 留空表示「不改」：不发这个字段，避免把已有 Token 清掉
      const patch = { name, url, note };
      if (token) patch.token = token;
      try {
        await apiPut(`/api/relays/${id}`, patch);
        closeModal();
        toast.success("中继已更新");
        await refresh();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    });
  });
  on(container, "click", "[data-relay-delete]", async (_e, el) => {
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
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
  on(container, "click", "[data-copy-url]", async (_e, el) => {
    if (await copyText(el.dataset.copyUrl)) toast.success("已复制中继 URL");
  });
  on(container, "click", "[data-open-url]", (_e, el) => {
    if (!safeOpenUrl(el.dataset.openUrl)) toast.error("链接协议不安全");
  });
  // 点空白处收起添加菜单
  document.addEventListener("click", closeAddMenuOnOutside);
}

function closeAddMenuOnOutside(event) {
  if (!container) return;
  const menu = container.querySelector("#add-relay-menu");
  if (!menu || menu.hidden) return;
  if (event.target.closest("#add-relay-menu") || event.target.closest("[data-add-relay-toggle]")) return;
  menu.hidden = true;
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

  // 两个数据源**并行**取完再一起渲染，而不是分两次 store.set。
  //
  // ── 为什么要改（2026-10-28 用户报「添加中继按钮有概率点不开」）──
  // 原先 `await refresh()` 之后又 `await loadClashPanel()`，两次 store.set
  // 各触发一次**整页 innerHTML 重建**。用户点「添加中继」的瞬间若正好撞上第二次
  // 重建，菜单在旧 DOM 里打开、随即被新 DOM 覆盖 —— 表现就是「点了没反应」，
  // 且是概率性的（取决于 Clash 面板的网络往返快慢）。
  // 现在只渲染一次，从根上消掉这个时间窗。
  await Promise.all([refresh(), loadClashPanel({ silent: true })]);
  if (container) container.innerHTML = view(store.get());
}

/**
 * 加载 Clash 面板 HTML（失败时降级为一行提示，不抛）。
 *
 * `silent: true` 只写 store 不触发重绘 —— 首屏由 render() 统一渲染；
 * 后续用户操作（更新订阅/增删）才需要单独重绘面板内容区。
 */
async function loadClashPanel({ silent = false } = {}) {
  try {
    const html = await clashPanelHtml();
    if (silent) store.setSilent({ clashHtml: html });
    else store.set({ clashHtml: html });
  } catch (err) {
    if (silent) {
      store.setSilent({
        clashHtml: `<section class="panel"><div class="panel-head"><div><div class="panel-title">Clash 订阅 → 中继</div><div class="panel-desc">加载失败：${esc(errorMessage(err))}</div></div></div></section>`,
      });
      return;
    }
    store.set({
      clashHtml: `<section class="panel"><div class="panel-head"><div><div class="panel-title">Clash 订阅 → 中继</div><div class="panel-desc">加载失败：${esc(errorMessage(err))}</div></div></div></section>`,
    });
  }
}

export function destroy() {
  document.removeEventListener("click", closeAddMenuOnOutside);
  if (deploySubscription) deploySubscription.abort();
  deploySubscription = null;
  if (refreshHandler) document.removeEventListener("app:refresh", refreshHandler);
  refreshHandler = null;
  if (unsubscribe) unsubscribe();
  unsubscribe = null;
  container = null;
}
