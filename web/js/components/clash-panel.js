import { esc, on } from "../dom.js";
import { apiGet, apiPost, apiPut, apiDelete } from "../api.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { confirmModal, openModal } from "../components/modal.js";
import { createStore } from "../store.js";
import { emptyState, errorMessage } from "../ui.js";

/**
 * Clash 订阅面板（中继页内的独立区块）。
 *
 * ── 为什么订阅与中继分开两块 UI ──────────────────────────────
 * 「订阅」是**来源**，「中继」是**产物**：一次更新会把订阅里的每个节点变成一条
 * `clash-*` 中继。把两者混在一张列表里，用户会以为删掉中继就等于删掉了节点，
 * 下次更新又全回来了。所以这里是「订阅/手动节点 → 一键更新 → 产物在中继列表」。
 *
 * ── 为什么不自动刷新 ────────────────────────────────────────
 * 每次更新都要重启 mihomo（进程级），用户连续改几条配置时自动触发会互相打架。
 * 明确给一个「更新订阅」按钮，语义清晰也便于排查。
 */

const store = createStore({
  data: null,
  loading: true,
  error: null,
  busy: false,
});

let container = null;
let rootEl = null;

async function refresh() {
  try {
    const data = await apiGet("/api/relays/clash");
    store.set({ data, loading: false, error: null });
  } catch (err) {
    store.set({ loading: false, error: errorMessage(err) });
  }
}

/** mihomo 状态徽章。 */
function mihomoBadge(m) {
  if (!m) return `<span class="pill pill-unknown">未知</span>`;
  if (m.running) {
    return `<span class="pill pill-healthy">运行中 · pid ${esc(m.pid)} · ${esc(m.appliedCount)} 节点</span>`;
  }
  return `<span class="pill pill-unreachable">未运行</span>`;
}

function subscriptionRow(sub) {
  const lf = sub.lastFetch;
  const status = !lf
    ? `<span class="pill pill-unknown">未更新</span>`
    : lf.status === "ok"
      ? `<span class="pill pill-healthy">${esc(lf.nodeCount)} 节点</span>`
      : `<span class="pill pill-unreachable" title="${esc(lf.error || "")}">失败</span>`;
  return `<div class="relay-row" data-sub-row="${esc(sub.id)}">
    <div style="flex:1;min-width:0">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <strong>${esc(sub.name)}</strong>
        ${sub.enabled === false ? `<span class="tag">已停用</span>` : ""}
        ${status}
        <span class="tag">UA ${esc(sub.userAgent || "")}</span>
      </div>
      <div class="muted mono" style="font-size:11px;word-break:break-all;margin-top:3px">${esc(sub.url)}</div>
      ${lf?.error ? `<div class="muted" style="font-size:11px;color:var(--danger,#f87171);margin-top:3px">${esc(lf.error)}</div>` : ""}
      ${lf?.at ? `<div class="muted" style="font-size:10.5px;margin-top:2px">上次更新 ${esc(new Date(lf.at).toLocaleString())}</div>` : ""}
    </div>
    <div style="display:flex;gap:6px;flex-shrink:0">
      <button type="button" class="btn btn-sm" data-sub-toggle="${esc(sub.id)}" title="启用/停用">${sub.enabled === false ? "启用" : "停用"}</button>
      <button type="button" class="btn btn-sm btn-danger" data-sub-del="${esc(sub.id)}" title="删除" aria-label="删除订阅 ${esc(sub.name || sub.id)}">${icon("trash", 12)}</button>
    </div>
  </div>`;
}

function manualNodeRow(entry) {
  const n = entry.node || {};
  return `<div class="relay-row" data-node-row="${esc(entry.id)}">
    <div style="flex:1;min-width:0">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <strong>${esc(entry.name)}</strong>
        <span class="tag">${esc(n.type || "?")}</span>
        <span class="tag mono">${esc(n.server || "")}:${esc(n.port || "")}</span>
      </div>
    </div>
    <button type="button" class="btn btn-sm btn-danger" data-node-del="${esc(entry.id)}" title="删除" aria-label="删除节点 ${esc(entry.name || entry.id)}">${icon("trash", 12)}</button>
  </div>`;
}

function viewContent(s) {
  if (s.loading && !s.data) return `<div class="panel-body">${emptyState({ iconName: "refresh", title: "加载中…", text: "" })}</div>`;
  if (s.error && !s.data) {
    return `<div class="panel-body">${emptyState({
      iconName: "alert",
      title: "加载失败",
      text: s.error,
      action: `<button type="button" class="btn btn-primary" data-clash-reload>重试</button>`,
    })}</div>`;
  }
  const d = s.data || { subscriptions: [], manualNodes: [], relays: [], mihomo: {} };
  const subs = d.subscriptions || [];
  const nodes = d.manualNodes || [];
  const relayCount = (d.relays || []).length;

  return `<div class="panel-body" style="display:flex;flex-direction:column;gap:14px">
    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 12px;border:1px solid var(--border);border-radius:10px;background:rgba(255,255,255,.02)">
      <span style="font-size:11.5px;font-weight:600">mihomo</span>
      ${mihomoBadge(d.mihomo)}
      <span class="muted" style="font-size:11px">端口段 ${esc(d.mihomo?.portBase ?? "-")}+ · 二进制 ${esc(d.mihomo?.binary || "-")}</span>
      <span style="flex:1"></span>
      <span class="muted" style="font-size:11px">已产出 ${relayCount} 条 clash-* 中继</span>
      <button type="button" class="btn btn-sm btn-primary" data-clash-refresh ${s.busy ? "disabled" : ""}>
        ${icon("refresh", 13)} ${s.busy ? "更新中…" : "更新订阅"}
      </button>
    </div>

    <div>
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:7px">
        <strong style="font-size:12px">Clash 订阅（${subs.length}）</strong>
        <span style="flex:1"></span>
        <button type="button" class="btn btn-sm" data-clash-add-sub>${icon("plus", 13)} 添加订阅</button>
      </div>
      <p class="muted" style="font-size:11px;margin:0 0 8px">订阅里的每个节点会生成一条 <code>clash-&lt;节点名&gt;</code> SOCKS 中继。改完订阅后点「更新订阅」应用。</p>
      <div style="display:flex;flex-direction:column;gap:7px">
        ${subs.length === 0
          ? `<div class="muted" style="font-size:11.5px;padding:9px 0">还没有订阅。点「添加订阅」粘贴 Clash 订阅地址。</div>`
          : subs.map(subscriptionRow).join("")}
      </div>
    </div>

    <div>
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:7px">
        <strong style="font-size:12px">手动节点（${nodes.length}）</strong>
        <span style="flex:1"></span>
        <button type="button" class="btn btn-sm" data-clash-add-node>${icon("plus", 13)} 添加节点</button>
      </div>
      <p class="muted" style="font-size:11px;margin:0 0 8px">不订阅整套、只想加单个节点时用。粘贴 Clash 的 YAML 片段（<code>- name: … type: … server: …</code>）即可，支持 ss / vmess / vless / trojan / hysteria2 等 mihomo 支持的协议。</p>
      <div style="display:flex;flex-direction:column;gap:7px">
        ${nodes.length === 0
          ? `<div class="muted" style="font-size:11.5px;padding:9px 0">还没有手动节点。</div>`
          : nodes.map(manualNodeRow).join("")}
      </div>
    </div>
  </div>`;
}

/** 添加订阅弹窗（沿用仓库既有形态：openModal 返回 handle，自己绑按钮）。 */
function openAddSubscription() {
  const modal = openModal(
    `<div class="grid" style="gap:10px">
      <div class="form-row"><label>名称</label><input id="clash-sub-name" type="text" placeholder="我的机场" autocomplete="off"></div>
      <div class="form-row"><label>订阅地址</label><input id="clash-sub-url" type="text" placeholder="https://example.com/sub?token=..." autocomplete="off" spellcheck="false"></div>
      <div class="form-row"><label>User-Agent</label><input id="clash-sub-ua" type="text" value="clash.meta" autocomplete="off"></div>
      <p class="muted" style="font-size:11px;margin:0">很多订阅站按 UA 决定返回 Clash YAML 还是 base64；返回格式不对时先改这里（常见：clash.meta / ClashForWindows/0.20.39）。</p>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px">
        <button type="button" class="btn" data-clash-cancel>取消</button>
        <button type="button" class="btn btn-primary" data-clash-sub-save>添加</button>
      </div>
    </div>`,
    { title: "添加 Clash 订阅" }
  );
  modal.overlay.addEventListener("click", async (event) => {
    if (event.target.closest("[data-clash-cancel]")) {
      modal.close();
      return;
    }
    if (!event.target.closest("[data-clash-sub-save]")) return;
    const get = (sel) => modal.overlay.querySelector(sel)?.value.trim() || "";
    const url = get("#clash-sub-url");
    if (!url) {
      toast.error("订阅地址必填");
      return;
    }
    try {
      await apiPost("/api/relays/clash/subscriptions", {
        name: get("#clash-sub-name"),
        url,
        userAgent: get("#clash-sub-ua"),
      });
      modal.close();
      toast.success("订阅已添加，点「更新订阅」生效");
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
}

/** 添加手动节点弹窗（粘贴 YAML 片段）。 */
function openAddNode() {
  const modal = openModal(
    `<div class="grid" style="gap:10px">
      <div class="form-row"><label>名称（可选）</label><input id="clash-node-name" type="text" placeholder="留空则用节点名" autocomplete="off"></div>
      <div class="form-row"><label>节点 YAML</label><textarea id="clash-node-yaml" rows="9" placeholder="- name: 我的节点&#10;  type: ss&#10;  server: 1.2.3.4&#10;  port: 8388&#10;  cipher: aes-128-gcm&#10;  password: xxx" style="font-family:monospace;font-size:11.5px"></textarea></div>
      <p class="muted" style="font-size:11px;margin:0">直接粘贴 Clash 配置里 <code>proxies:</code> 下的那一段（含或不含开头的 <code>-</code> 都行）。</p>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px">
        <button type="button" class="btn" data-clash-cancel>取消</button>
        <button type="button" class="btn btn-primary" data-clash-node-save>添加</button>
      </div>
    </div>`,
    { title: "添加手动节点" }
  );
  modal.overlay.addEventListener("click", async (event) => {
    if (event.target.closest("[data-clash-cancel]")) {
      modal.close();
      return;
    }
    if (!event.target.closest("[data-clash-node-save]")) return;
    const get = (sel) => modal.overlay.querySelector(sel)?.value || "";
    const yaml = get("#clash-node-yaml").trim();
    if (!yaml) {
      toast.error("请粘贴节点 YAML");
      return;
    }
    try {
      await apiPost("/api/relays/clash/nodes", { name: get("#clash-node-name").trim(), yaml });
      modal.close();
      toast.success("节点已添加，点「更新订阅」生效");
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
}

/** 更新订阅（唯一会改动运行态的入口）。 */
async function doRefresh(btn) {
  if (btn) btn.disabled = true;
  store.set({ busy: true });
  try {
    const res = await apiPost("/api/relays/clash/refresh", {});
    if (res?.ok === false) {
      toast.error(res.error?.message || "更新失败");
    } else {
      const r = res?.relays || {};
      toast.success(`已更新：${(res?.assignments || []).length} 个节点（新增 ${r.created?.length || 0} / 更新 ${r.updated?.length || 0} / 移除 ${r.removed?.length || 0}）`);
    }
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    store.set({ busy: false });
    await refresh();
  }
}

/**
 * 中继页调用：加载一次数据并返回**纯 HTML**（不自持状态、不自订阅）。
 *
 * ── 为什么不做成自持状态的 mount ────────────────────────────
 * 中继页的渲染模型是「store 变 → innerHTML 全量重绘」。如果这个面板自己
 * subscribe 再局部刷新，会和父级重绘互相打断（监听器层层叠加、内容闪烁）。
 * 所以这里只提供 render(html) + handleClick(事件)，由中继页统一驱动。
 */
export async function clashPanelHtml() {
  await refresh();
  return clashPanelShell();
}

/** 处理面板内的点击；返回 true 表示已消费该事件。 */
export async function handleClashClick(event, el) {
  if (!el) return false;
  if (el.closest("[data-clash-reload]")) {
    await refresh();
    rerender();
    return true;
  }
  if (el.closest("[data-clash-refresh]")) {
    await doRefresh(el.closest("[data-clash-refresh]"));
    return true;
  }
  if (el.closest("[data-clash-add-sub]")) {
    openAddSubscription();
    return true;
  }
  if (el.closest("[data-clash-add-node]")) {
    openAddNode();
    return true;
  }
  const subDel = el.closest("[data-sub-del]");
  if (subDel) {
    const ok = await confirmModal({
      title: "删除订阅",
      message: "删除这个订阅？已产出的中继不会自动消失（可在中继列表里删）。",
      confirmText: "删除",
      danger: true,
    });
    if (!ok) return true;
    try {
      await apiDelete(`/api/relays/clash/subscriptions/${subDel.dataset.subDel}`);
      toast.success("已删除");
      await refresh();
      rerender();
    } catch (err) {
      toast.error(errorMessage(err));
    }
    return true;
  }
  const subToggle = el.closest("[data-sub-toggle]");
  if (subToggle) {
    const id = subToggle.dataset.subToggle;
    const cur = (store.get().data?.subscriptions || []).find((x) => x.id === id);
    if (!cur) return true;
    try {
      await apiPut(`/api/relays/clash/subscriptions/${id}`, { enabled: cur.enabled === false });
      await refresh();
      rerender();
    } catch (err) {
      toast.error(errorMessage(err));
    }
    return true;
  }
  const nodeDel = el.closest("[data-node-del]");
  if (nodeDel) {
    const ok = await confirmModal({
      title: "删除节点",
      message: "删除这个手动节点？",
      confirmText: "删除",
      danger: true,
    });
    if (!ok) return true;
    try {
      await apiDelete(`/api/relays/clash/nodes/${nodeDel.dataset.nodeDel}`);
      toast.success("已删除");
      await refresh();
      rerender();
    } catch (err) {
      toast.error(errorMessage(err));
    }
    return true;
  }
  return false;
}

/** 原地刷新面板内容区（保留滚动位置由父级负责）。 */
function rerender() {
  const body = document.querySelector("[data-clash-body]");
  if (body) body.innerHTML = viewContent(store.get());
}

/** 供中继页渲染外壳用。 */
export function clashPanelShell() {
  return `<section class="panel">
    <div class="panel-head">
      <div>
        <div class="panel-title">Clash 订阅 → 中继</div>
        <div class="panel-desc">导入 Clash 订阅，每个节点自动变成一条 SOCKS 中继（vless / REALITY / hysteria2 等协议由 mihomo 终结）。</div>
      </div>
    </div>
    <div data-clash-body>${viewContent(store.get())}</div>
  </section>`;
}
