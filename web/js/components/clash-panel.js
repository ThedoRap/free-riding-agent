import { esc, on } from "../dom.js";
import { apiGet, apiPost, apiPut, apiDelete } from "../api.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { confirmModal, openModal } from "../components/modal.js";
import { createStore } from "../store.js";
import { emptyState, errorMessage, maskSubscriptionUrl } from "../ui.js";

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
 *
 * ── UI-3a B3/B4
 *   · mihomo 状态从一长串行内文字拆成 chip：运行状态 / pid / 节点数 / 端口段
 *   · 订阅地址**默认脱敏**（`?token=…`、`/sub/<token>` 显示前 4 位 + `…`），
 *     行内给「显示 / 隐藏」与「复制」两个按钮；「显示」只是本页 DOM 状态，
 *     不写任何存储（刷新页面即回到脱敏态）。
 *   · 更新时间 12px。
 */

const store = createStore({
  data: null,
  loading: true,
  error: null,
  busy: false,
});

let container = null;
let rootEl = null;

/**
 * 哪些订阅地址被临时显示为明文（本页内存态）。
 * 不落 sessionStorage / localStorage —— 任务书 B4 明确「显示是前端临时的，不写任何存储」。
 * 用 Set 保存订阅 id。
 *
 * ── 生命周期（审查 P1-2 裁定）
 *   · **停留本页期间的列表刷新不收起**：用户正看着 / 准备复制时，一次
 *     refresh / 更新订阅就把它重新盖住是反直觉的（同一批 id 稳定，Set 自然保留）。
 *   · **离开中继页立即恢复脱敏**：resetReveals() 由中继页 destroy() 调用。
 *     否则「打开过明文 → 切去别的页 → 回来」仍是明文，等于把「临时显示」
 *     变成了跨页面的持久状态。
 */
const revealedSubs = new Set();

/** 清空「临时显示」态（中继页 destroy 时调用；不落任何存储，纯内存）。 */
export function resetReveals() {
  revealedSubs.clear();
}

async function refresh() {
  try {
    const data = await apiGet("/api/relays/clash");
    store.set({ data, loading: false, error: null });
  } catch (err) {
    store.set({ loading: false, error: errorMessage(err) });
  }
}

/** mihomo 状态 chip 组（B3）。未知 / 未运行时只给一个状态 chip，不编造 pid。 */
function mihomoChips(m) {
  if (!m) return `<span class="badge">未知</span>`;
  if (!m.running) return `<span class="badge badge--danger">未运行</span>`;
  return [
    `<span class="badge badge--success">运行中</span>`,
    m.pid != null ? `<span class="chip chip--readonly"><span>pid</span><span class="chip__count mono">${esc(String(m.pid))}</span></span>` : "",
    m.appliedCount != null ? `<span class="chip chip--readonly"><span>节点</span><span class="chip__count">${esc(String(m.appliedCount))}</span></span>` : "",
  ].filter(Boolean).join("");
}

function subscriptionRow(sub) {
  const lf = sub.lastFetch;
  const status = !lf
    ? `<span class="badge">未更新</span>`
    : lf.status === "ok"
      ? `<span class="badge badge--success">${esc(lf.nodeCount)} 节点</span>`
      : `<span class="badge badge--danger" title="${esc(lf.error || "")}">失败</span>`;
  const shown = revealedSubs.has(String(sub.id));
  const displayUrl = shown ? String(sub.url || "") : maskSubscriptionUrl(sub.url);
  return `<div class="relay-row" data-sub-row="${esc(sub.id)}">
    <div class="relay-row__main">
      <div class="relay-row__title">
        <strong>${esc(sub.name)}</strong>
        ${sub.enabled === false ? `<span class="tag">已停用</span>` : ""}
        ${status}
        <span class="tag">UA ${esc(sub.userAgent || "")}</span>
      </div>
      <div class="relay-row__url">
        <span class="mono" title="${esc(displayUrl)}">${esc(displayUrl)}</span>
        <button type="button" class="btn btn--sm btn--ghost" data-sub-reveal="${esc(sub.id)}"
          aria-pressed="${shown ? "true" : "false"}" title="${shown ? "隐藏订阅地址" : "显示完整订阅地址"}"
          aria-label="${shown ? "隐藏" : "显示"}订阅 ${esc(sub.name || sub.id)} 的地址">${shown ? "隐藏" : "显示"}</button>
        <button type="button" class="btn btn--sm btn--ghost" data-sub-copy="${esc(sub.id)}"
          title="复制订阅地址" aria-label="复制订阅 ${esc(sub.name || sub.id)} 的地址">${icon("copy", 14)}</button>
      </div>
      ${lf?.error ? `<div class="relay-row__error">${esc(lf.error)}</div>` : ""}
      ${lf?.at ? `<div class="relay-row__meta">上次更新 ${esc(new Date(lf.at).toLocaleString())}</div>` : ""}
    </div>
    <div class="relay-row__actions">
      <button type="button" class="btn btn--sm btn--ghost" data-sub-toggle="${esc(sub.id)}" title="启用 / 停用">${sub.enabled === false ? "启用" : "停用"}</button>
      <button type="button" class="btn btn--sm btn--ghost is-danger-hover" data-sub-del="${esc(sub.id)}" title="删除" aria-label="删除订阅 ${esc(sub.name || sub.id)}">${icon("trash", 14)}</button>
    </div>
  </div>`;
}

function manualNodeRow(entry) {
  const n = entry.node || {};
  return `<div class="relay-row" data-node-row="${esc(entry.id)}">
    <div class="relay-row__main">
      <div class="relay-row__title">
        <strong>${esc(entry.name)}</strong>
        <span class="tag">${esc(n.type || "?")}</span>
        <span class="tag mono">${esc(n.server || "")}:${esc(n.port || "")}</span>
      </div>
    </div>
    <div class="relay-row__actions">
      <button type="button" class="btn btn--sm btn--ghost is-danger-hover" data-node-del="${esc(entry.id)}" title="删除" aria-label="删除节点 ${esc(entry.name || entry.id)}">${icon("trash", 14)}</button>
    </div>
  </div>`;
}

function viewContent(s) {
  if (s.loading && !s.data) return `<div class="panel-body">${emptyState({ iconName: "refresh", title: "加载中…", text: "" })}</div>`;
  if (s.error && !s.data) {
    return `<div class="panel-body">${emptyState({
      iconName: "alert",
      title: "加载失败",
      text: s.error,
      action: `<button type="button" class="btn btn--primary" data-clash-reload>重试</button>`,
    })}</div>`;
  }
  const d = s.data || { subscriptions: [], manualNodes: [], relays: [], mihomo: {} };
  const subs = d.subscriptions || [];
  const nodes = d.manualNodes || [];
  const relayCount = (d.relays || []).length;
  const m = d.mihomo || {};

  return `<div class="panel-body clash-body">
    <div class="clash-status">
      <span class="clash-status__name">mihomo</span>
      <span class="clash-status__chips">${mihomoChips(m)}</span>
      <span class="chip chip--readonly" title="端口段起点：每个节点占一个端口">
        <span>端口段</span><span class="chip__count mono">${esc(String(m.portBase ?? "—"))}+</span>
      </span>
      ${m.binary
        ? `<span class="mono clash-status__bin" title="${esc(m.binary)}">${esc(m.binary)}</span>`
        : `<span class="clash-status__bin">未配置二进制</span>`}
      <span class="clash-status__right">
        <span class="clash-status__count">已产出 ${esc(String(relayCount))} 条 clash-* 中继</span>
        <button type="button" class="btn btn--sm btn--primary" data-clash-refresh ${s.busy ? "disabled" : ""}>
          ${icon("refresh", 13)} ${s.busy ? "更新中…" : "更新订阅"}
        </button>
      </span>
    </div>

    <div class="clash-section">
      <div class="clash-section__head">
        <strong>Clash 订阅（${subs.length}）</strong>
        <span class="clash-section__spacer"></span>
        <button type="button" class="btn btn--sm btn--ghost" data-clash-add-sub>${icon("plus", 13)} 添加订阅</button>
      </div>
      <p class="clash-section__hint">订阅里的每个节点会生成一条 <code>clash-&lt;节点名&gt;</code> SOCKS 中继。改完订阅后点「更新订阅」应用。</p>
      <div class="clash-rows">
        ${subs.length === 0
          ? `<div class="clash-empty">还没有订阅。点「添加订阅」粘贴 Clash 订阅地址。</div>`
          : subs.map(subscriptionRow).join("")}
      </div>
    </div>

    <div class="clash-section">
      <div class="clash-section__head">
        <strong>手动节点（${nodes.length}）</strong>
        <span class="clash-section__spacer"></span>
        <button type="button" class="btn btn--sm btn--ghost" data-clash-add-node>${icon("plus", 13)} 添加节点</button>
      </div>
      ${/* UI-3a B5：空态与说明收成一行（原来是「说明一段 + 还没有手动节点」两行）。 */ ""}
      ${nodes.length === 0
        ? `<div class="clash-empty">还没有手动节点。点「添加节点」粘贴 Clash 的 YAML 片段（支持 ss / vmess / vless / trojan / hysteria2 等 mihomo 协议）。</div>`
        : `<p class="clash-section__hint">粘贴 Clash 的 YAML 片段（<code>- name: … type: … server: …</code>）即可，支持 ss / vmess / vless / trojan / hysteria2 等 mihomo 支持的协议。</p>
      <div class="clash-rows">${nodes.map(manualNodeRow).join("")}</div>`}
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
      <p class="muted tiny" style="margin:0">很多订阅站按 UA 决定返回 Clash YAML 还是 base64；返回格式不对时先改这里（常见：clash.meta / ClashForWindows/0.20.39）。</p>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px">
        <button type="button" class="btn" data-clash-cancel>取消</button>
        <button type="button" class="btn btn--primary" data-clash-sub-save>添加</button>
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
      <div class="form-row"><label>节点 YAML</label><textarea id="clash-node-yaml" rows="9" placeholder="- name: 我的节点&#10;  type: ss&#10;  server: 1.2.3.4&#10;  port: 8388&#10;  cipher: aes-128-gcm&#10;  password: xxx" class="textarea mono" style="font-size:var(--font-xs)"></textarea></div>
      <p class="muted tiny" style="margin:0">直接粘贴 Clash 配置里 <code>proxies:</code> 下的那一段（含或不含开头的 <code>-</code> 都行）。</p>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px">
        <button type="button" class="btn" data-clash-cancel>取消</button>
        <button type="button" class="btn btn--primary" data-clash-node-save>添加</button>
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
  const subReveal = el.closest("[data-sub-reveal]");
  if (subReveal) {
    const id = String(subReveal.dataset.subReveal);
    if (revealedSubs.has(id)) revealedSubs.delete(id);
    else revealedSubs.add(id);
    rerender();
    return true;
  }
  const subCopy = el.closest("[data-sub-copy]");
  if (subCopy) {
    const id = String(subCopy.dataset.subCopy);
    const sub = (store.get().data?.subscriptions || []).find((x) => String(x.id) === id);
    if (!sub?.url) return true;
    const { copyText } = await import("../dom.js");
    if (await copyText(sub.url)) toast.success("已复制订阅地址");
    else toast.error("浏览器拒绝了剪贴板写入");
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

/**
 * 当前 store 数据对应的面板 HTML（**同步**，不发请求）。
 *
 * 中继页的 paint() 是全量 innerHTML 重绘；如果它复用首次拿到的字符串，
 * 「显示订阅地址」这类纯前端态会在下一次重绘里被冲掉（审查 P1-2 的实测现象：
 * 点「刷新」后地址又变回脱敏）。所以重绘时用这个函数按 store 现算，
 * 让揭示态与列表数据同源于一处。
 */
export function clashPanelCurrentHtml() {
  return clashPanelShell();
}

/** 供中继页渲染外壳用。 */
export function clashPanelShell() {
  return `<section class="card clash-card">
    <header class="card__head">
      <div class="card__titles">
        <div class="card__title">Clash 订阅 → 中继</div>
        <div class="card__desc">导入 Clash 订阅，每个节点自动变成一条 SOCKS 中继（vless / REALITY / hysteria2 等协议由 mihomo 终结）。</div>
      </div>
    </header>
    <div data-clash-body>${viewContent(store.get())}</div>
  </section>`;
}
