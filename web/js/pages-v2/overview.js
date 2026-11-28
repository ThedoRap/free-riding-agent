/**
 * 新前端：总览页（pages-v2，task-15 阶段 A）
 *
 * ── 这一页是「新代码第一次跑在真实数据上」
 * 之前所有 demo（preview.html / auth-demo.html）都是 mock。
 * 本页直接 import 新 core/api.js，请求 /api/status、/api/relays、/api/settings。
 *
 * ── 功能对照（逐条来自旧 pages/overview.js 239 行）
 *   ① 服务健康判定（三档 healthy / degraded / down，5 分钟降级窗口）
 *   ② 数据带 5 格：账号 / 模型 / 中继 / 服务 / 端口
 *   ③ 接入信息卡：OpenAI Base URL / Chat / Models / 鉴权状态
 *   ④ 最近错误卡：环形日志最近 10 条，空态用统一组件
 *   ⑤ 8 秒轮询刷新
 *   ⑥ 错误态：请求失败且无数据 → 错误框架 + 重试按钮
 *   ⑦ 字段兜底：/api/status 缺字段时显示「—」而不是 undefined
 *   ⑧ 搜索 / hash 变化时清理定时器
 *
 * ── 与旧页的差异（有意为之）
 *   · 旧页有 .bar 一行 4 个快捷按钮（添加账号 / 导入渠道 / 部署中继 / 浏览模型），
 *     Lead 定案删掉 —— 它们是导航入口，由侧栏承担。
 *   · 旧页用 .pnl / .strip-cell / .bdg，新页用 card / strip__cell / badge。
 */

import { apiGet, errorMessage } from "../core/api.js";
import { esc } from "../dom.js";
import { toast } from "../toast.js";
import { gatewayBaseUrl, gatewayOpenAIBaseUrl } from "../endpoint-url.js";
import { urlBreakHtml } from "../ui.js";
import { icon } from "../icons.js";
// 不 import 旧 ui.js 的 emptyState / formatUptime：
//   ① emptyState 吐的是 .empty-icon（单连字符），app.css 定义的是 .empty__icon（双下划线）
//      → 实测「最近错误」空态渲染成一行灰字，没有图标/标题/说明三件套
//   ② 新页面不复用旧 DOM（迁移原则）
// 这两个纯函数很小，本地实现即可。

// ════════════════════════════════════════════════════════════
// 状态
// ════════════════════════════════════════════════════════════
const state = {
  status: null,
  relays: [],
  settings: null,
  loading: true,
  error: null,
};

let container = null;
let pollTimer = null;
let refreshHandler = null;
/** 本页所有 document / container 上的监听都挂在这个 controller 上，destroy 时一次 abort 全清。 */
let bindAbort = null;

/** 最近 5 分钟内有错误 → degraded。阈值取 5 分钟而不是「最近 10 条里有没有错误」：
 *  环形日志里的旧错误不该让一个新启动的网关一直显示异常。 */
const DEGRADED_WINDOW_MS = 5 * 60_000;

function serviceHealth(d, now = Date.now()) {
  if (!d || !d.service) {
    return { label: "未知", tone: "is-primary is-warn", primaryTone: "is-primary is-warn", detail: "未取到状态" };
  }
  const errors = Array.isArray(d.recentErrors) ? d.recentErrors : [];
  const recent = errors.filter((e) => {
    const t = Date.parse(e?.ts);
    return Number.isFinite(t) && t <= now && now - t <= DEGRADED_WINDOW_MS;
  });
  if (recent.length) {
    return { label: "有错误", tone: "is-primary is-warn", primaryTone: "is-primary is-warn", detail: `最近 5 分钟 ${recent.length} 条` };
  }
  return { label: "在线", tone: "is-primary", primaryTone: "is-primary", detail: formatUptime(d.service?.uptimeSec) };
}

/**
 * 鉴权状态：显示实际状态，不写「如已配置」这种把不确定性丢给用户的文案。
 *
 * ★ 判定源必须与后端数据面口径一致（settings.gatewayApiKeySet 现在是
 *   env key / config 哈希 / 任一启用的多 Key 三者取或，见 settings-service.js）。
 *   原来只看 config.gatewayApiKeyHash，在「API Keys」页建的 Key 不计入，
 *   首页就误报「未启用 / /v1/* 不校验 Key」——实际上鉴权是开着的。
 */
function authState(settings) {
  // 渲染成 chip（不是 badge）：这里只回文本 / 是否启用 / 尾部计数，
  // 语义色由 .chip--auth 承担 —— 不再返回一个没人用的 class 名。
  //
  // `note` 与 `keyText` 分工（审查 P2-1）：
  //   keyText = chip 尾部的计数，永远显示；
  //   note    = 卡片底部那句补充说明，**只在环境变量也参与鉴权时**才有独立价值
  //             （「环境变量 + N 个 Key」解释了为什么 Key 列表里的数量对不上）；
  //             只有 N 个 Key 时它与 chip 纯重复 → 不再渲染。
  //   legacy（没有 authKeyCount 的旧接口）回退到 gatewayApiKeyHint，那时仍显示。
  if (!settings) return { text: "读取失败", note: "", on: false, keyText: "—" };
  const stored = Number(settings.authKeyCount) || 0;
  if (settings.gatewayApiKeySet) {
    const keyText = stored > 0 ? `${stored} Key` : settings.gatewayEnvKeySet ? "环境变量" : "—";
    let note = "";
    if (settings.gatewayEnvKeySet) {
      note = stored > 0 ? `环境变量 + ${stored} 个 Key` : "环境变量";
    } else if (settings.gatewayApiKeyHint && !stored) {
      // 旧接口没有 authKeyCount：hint 是唯一线索，保留
      note = String(settings.gatewayApiKeyHint);
    } else if (!stored) {
      note = "/v1/* 不校验 Key";
    }
    return { text: "已启用", note, on: true, keyText };
  }
  return { text: "未启用", note: "/v1/* 不校验 Key", on: false, keyText: "0 Key" };
}

// ════════════════════════════════════════════════════════════
// 渲染
// ════════════════════════════════════════════════════════════
/** 运行时长：1 天 18 小时 / 42 分钟 / 30 秒 */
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

/**
 * 环形日志时间戳 → 本地 `HH:MM:SS`。
 *
 * ★ 原来是 `String(e.ts || "").slice(11, 19)`：`/api/status` 的 recentErrors
 *   沿用 logbuf.js 的 `new Date().toISOString()`，即 UTC 串。slice 出来的是
 *   **UTC 时分秒**，UTC+8 下比墙上时钟早 8 小时，而且与「系统日志」页各用一套
 *   截取逻辑、容易走偏。这里统一按本地时区补零输出，非法值回退正则截取。
 */
function clockTime(ts) {
  const raw = String(ts || "");
  if (!raw) return "--:--:--";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    const m = raw.match(/(\d{2}:\d{2}:\d{2})(?!\d)/);
    return m ? m[1] : raw;
  }
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * 空态（成功态语义）：**一行**。UI-3a A3 把它从 200px 的三行空盒子收成一行。
 * 用 check 图标而不是「空盒子」——「没有错误」是好消息，不是「没东西」。
 */
function emptyOk(text) {
  return `<div class="empty-inline">
    <span class="empty-inline__icon" aria-hidden="true">${icon("check", 16)}</span>
    <span class="empty-inline__text">${esc(text)}</span>
  </div>`;
}

/**
 * 数据带格。
 *
 * value 允许是 HTML（状态点这类内联标记由调用方拼），与中继 / 实验室页
 * 的同类 helper 口径一致；label / sub 一律纯文本 + esc。
 */
function stripCell({ label, value, sub, tone = "", subTone = "", valueHtml = "" }) {
  const body = valueHtml || esc(String(value ?? "—"));
  return `<div class="strip__cell">
    <div class="strip__label">${esc(label)}</div>
    <div class="strip__value ${tone}">${body}</div>
    <div class="strip__sub ${subTone}" title="${esc(sub || "")}">${esc(sub || "")}</div>
  </div>`;
}

/** 「服务 在线」格：状态点 + 文案（A1）。在线 = 成功色点，有错误 = 警告色，未知 = 中性。 */
function serviceValue(health) {
  const dotTone = health.label === "在线" ? "is-success" : health.label === "有错误" ? "is-warn" : "is-idle";
  return `<span class="strip__status"><span class="strip__dot ${dotTone}" aria-hidden="true"></span>${esc(health.label)}</span>`;
}

/**
 * 接入信息的一行：左侧标签 + 右侧值 + 行尾复制按钮（A2）。
 * `primary` 的那行（Base URL）字号放大一档 —— 它是用户最常抄的一条。
 * `method` 是可选的 HTTP 方法标签：地址给全量 URL（能直接粘贴到客户端），
 * 方法单独用 tag 标出来，避免「复制的内容和看到的文字对不上」。
 */
function endpointRow({ label, value, copyLabel, method = "", primary = false }) {
  return `<div class="endpoint-row">
    <div class="endpoint-row__label">${esc(label)}</div>
    <div class="endpoint-row__value mono${primary ? " endpoint-row__value--primary" : ""}" title="${esc(value)}">${method ? `<span class="tag endpoint-row__method">${esc(method)}</span>` : ""}${urlBreakHtml(value)}</div>
    <button type="button" class="btn btn--sm btn--ghost endpoint-row__copy" data-copy-text="${esc(value)}" data-copy-label="${esc(copyLabel)}" title="复制${esc(copyLabel)}" aria-label="复制${esc(copyLabel)}">${icon("copy", 14)}</button>
  </div>`;
}

function view() {
  if (state.loading && !state.status) {
    return `<div class="page">
      <div class="card"><div class="card__body">
        ${[0, 1, 2, 3].map(() => `<div class="sk-row"><div class="sk sk--circle"></div><div class="sk sk--line"></div></div>`).join("")}
      </div></div>
    </div>`;
  }
  if (state.error && !state.status) {
    return `<div class="page">
      <div class="error">
        <div class="error__title">无法连接网关</div>
        <div class="error__text">${esc(state.error)}</div>
        <button type="button" class="btn btn--md btn--primary" data-act="retry">重试</button>
      </div>
    </div>`;
  }

  const d = state.status;
  if (!d) return "";

  const base = gatewayBaseUrl(d.service?.port);
  const openaiBase = gatewayOpenAIBaseUrl(d.service?.port);
  const relay = d.relay || {};
  const activeRelay = relay.activeRelay;
  const errors = d.recentErrors || [];
  const health = serviceHealth(d);
  const auth = authState(state.settings);
  const familyCount = Object.keys(d.accounts?.byFamily || {}).length;
  const modelProviderCount = Object.keys(d.models?.byProvider || {}).length;
  const relayCount = (state.relays || []).length;
  const keyCount = Number(state.settings?.authKeyCount) || 0;

  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">总览</h1>
      <p class="page-head__desc">${esc(health.label)} · ${d.accounts?.total ?? "—"} 个账号 · ${familyCount} 个渠道</p>
    </div>
    ${/* A4：原来这里有一个「刷新」文字按钮，顶栏刷新图标（#global-refresh）派发的
         app:refresh 走的是同一个 refresh()，同一个动作两个入口 → 去掉。
         错误态需要重试时由错误框里的「重试」按钮承担。 */ ""}
  </header>

  <!-- 数据带：主指标 2 个（账号 = 有多少资源 / 服务 = 是否正常）。
       A1：服务格改为「状态点 + 文案」，与「在线」这一结论的语义一致。 -->
  <div class="strip">
    ${stripCell({ label: "账号", value: d.accounts?.total ?? "—", sub: `覆盖 ${familyCount} 个渠道`, tone: "is-primary", subTone: "is-accent" })}
    ${stripCell({ label: "服务", valueHtml: serviceValue(health), sub: health.detail, tone: health.primaryTone })}
    ${stripCell({ label: "模型", value: d.models?.total ?? "—", sub: `来自 ${modelProviderCount} 个渠道`, tone: "strip__value--secondary" })}
    ${stripCell({ label: "中继", value: relayCount, sub: activeRelay ? activeRelay.name : "默认直连", tone: "strip__value--secondary" })}
    ${stripCell({ label: "端口", value: d.service?.port ?? "—", sub: d.service?.version ? `v${d.service.version}` : "—", tone: "strip__value--secondary" })}
  </div>

  <section class="card">
    <header class="card__head">
      <div class="card__titles">
        <div class="card__title">接入信息</div>
        <div class="card__desc">客户端用 OpenAI 兼容协议连接本网关</div>
      </div>
      <div class="card__actions">
        ${/* A2：鉴权状态与 Key 数量都收进一个 chip，点了去 Key 管理页（原先是只读 badge）。 */ ""}
        <a class="chip chip--auth ${auth.on ? "is-on" : ""}" href="#/apikeys" title="管理 API Key 与鉴权">
          <span>鉴权 ${esc(auth.text)}</span>
          <span class="chip__count">${esc(auth.keyText)}</span>
        </a>
      </div>
    </header>
    <div class="card__body card__body--tight">
      <div class="endpoint-list">
        ${endpointRow({ label: "OpenAI Base URL", value: openaiBase, copyLabel: "Base URL", primary: true })}
        ${endpointRow({ label: "OpenAI Chat", value: `${base}/v1/chat/completions`, copyLabel: "Chat 端点", method: "POST" })}
        ${endpointRow({ label: "Anthropic Messages", value: `${base}/v1/messages`, copyLabel: "Messages 端点", method: "POST" })}
        ${endpointRow({ label: "Models", value: `${base}/v1/models`, copyLabel: "Models 端点", method: "GET" })}
      </div>
      ${/* P2-1（审查）：envKeySet=false 时 hint 就是「N 个 Key」，与右上 chip 纯重复，
             所以只在「环境变量 + N 个 Key」这种有独立含义的组合下才渲染。 */ ""}
      ${auth.note ? `<p class="endpoint-note">${esc(auth.note)}</p>` : ""}
    </div>
  </section>

  <section class="card">
    <header class="card__head">
      <div class="card__titles">
        <div class="card__title">最近错误</div>
        <div class="card__desc">网关环形日志（最近 10 条）</div>
      </div>
      <div class="card__actions"><span class="badge${errors.length ? " badge--warning" : ""}">${errors.length ? `${errors.length} 条` : "无"}</span></div>
    </header>
    <div class="card__body card__body--tight">
      ${errors.length === 0
        ? emptyOk("最近没有错误：过去一段时间的所有请求都成功。")
        : `<div class="err-list">${errors.map((e) => `<div class="err-row">
            <span class="err-time num">${esc(clockTime(e.ts))}</span>
            <span class="badge">${esc(e.source || "api")}</span>
            <span class="err-msg" title="${esc(e.message || "")}">${esc(e.message || "")}</span>
          </div>`).join("")}</div>`}
    </div>
  </section>
</div>`;
}

function paint() {
  if (container) container.innerHTML = view();
}

// ════════════════════════════════════════════════════════════
// 数据
// ════════════════════════════════════════════════════════════
/**
 * 拉取总览数据。
 *
 * @param {object} [opts]
 * @param {boolean} [opts.silent]
 *   轮询触发时传 true：失败**不弹 toast**。
 *   ── 修的是什么（审查实测）
 *     网关不可达时，这个 8 秒轮询会每次都 `toast.error` → 右上角连弹不止。
 *     页面上已有错误框 + 侧栏状态点，足够表达「连不上」；
 *     重复 toast 只会刷屏，且用户无法关闭。
 *   用户主动点「刷新」时不传（要给出即时反馈）。
 */
async function refresh({ silent = false } = {}) {
  try {
    const [status, relaysData, settings] = await Promise.all([
      apiGet("/api/status"),
      apiGet("/api/relays"),
      apiGet("/api/settings").catch(() => null),
    ]);
    state.status = status;
    state.relays = relaysData?.relays || [];
    state.settings = settings;
    state.loading = false;
    state.error = null;   // 成功后必须清掉上次的错误，否则「先失败后成功」会一直挂着错误框
    paint();
  } catch (err) {
    state.loading = false;
    state.error = errorMessage(err);
    paint();
    // 轮询失败不弹 toast（见 refresh 的 silent 说明）
    if (!silent) toast.error(state.error);
  }
}

// ════════════════════════════════════════════════════════════
// 生命周期（与旧 ROUTES 的 render/destroy 契约一致）
// ════════════════════════════════════════════════════════════
export const meta = {
  title: "总览",
  subtitle: "网关运行状态与快捷入口",
  eyebrow: "WORKSPACE",
};

export async function render(target) {
  container = target;
  state.loading = true;
  state.error = null;
  paint();

  // ── 事件委托：每次 render 重建，destroy 时一次 abort 全清
  //   ★ 不用 `dataset.bound` 守卫 —— #view 是跨页复用的共享 DOM 元素，
  //     dataset 标记不随页面生命周期清除 → 上一页的 listener 永不移除
  //     → 两个页面都绑 [data-copy-text] → 点一次弹两条 toast。
  //     实测：overview → settings → 点复制 = ["已复制端点","已复制"] 两条。
  bindAbort?.abort();
  bindAbort = new AbortController();
  const sig = { signal: bindAbort.signal };

  target.addEventListener("click", async (e) => {
    const retry = e.target.closest('[data-act="retry"]');
    if (retry) { await refresh(); return; }
    const copyEl = e.target.closest("[data-copy-text]");
    if (copyEl) {
      const { copyText, flashCopied } = await import("../dom.js");
      const label = copyEl.dataset.copyLabel || "端点";
      if (await copyText(copyEl.dataset.copyText)) {
        flashCopied(copyEl);
        toast.success(`已复制${label}`);
      }
    }
  }, sig);

  refreshHandler = () => refresh();
  document.addEventListener("app:refresh", refreshHandler, sig);
  await refresh();
  pollTimer = setInterval(() => refresh({ silent: true }), 8000);
}

export function destroy() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  refreshHandler = null;
  // 一次 abort 清掉 click / app:refresh 等所有挂在该 signal 上的监听
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  container = null;
}
