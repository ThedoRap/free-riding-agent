import { $ } from "./dom.js";
import { render as renderOverview, destroy as destroyOverview } from "./pages/overview.js";
import { render as renderAccounts, destroy as destroyAccounts } from "./pages/accounts.js";
import { render as renderRelays, destroy as destroyRelays } from "./pages/relays.js";
import { render as renderModels, destroy as destroyModels } from "./pages/models.js";
import { render as renderGroups, destroy as destroyGroups } from "./pages/groups.js";
import { render as renderLogs, destroy as destroyLogs } from "./pages/logs.js";
import { createConsolePage } from "./pages/console-pages.js";
import { render as renderApiKeys, destroy as destroyApiKeys } from "./pages/apikeys.js";
import { render as renderQuotas, destroy as destroyQuotas } from "./pages/quotas.js";
import { render as renderSettings, destroy as destroySettings } from "./pages/settings.js";
import { render as renderLab, destroy as destroyLab } from "./pages/lab.js";

/**
 * 加载骨架的块序列：[marginTop, height]（单位 px）。
 *
 * 为什么是这些数字：全部来自 13 页「有数据时」的实测块位置（1440×900），
 * 不是估算。数据带 13/13 页都是 h=108 / top=24；块间 gap 绝大多数 24px；
 * 少数页在工具条与面板之间还有中间块（accounts 的 tabs 44、
 * models 的 model-tagbar 52、overview 的 ov-grid 231、lab 的 section-head 22），
 * logs 的 bar→strip gap 是 40px 而不是 24。
 *
 * 面板位（最后一块）的 height 由 buildSkeleton() 动态算：
 * 视口高 - 顶栏 64 - 面板 top，精确填满首屏。
 * 不按真实面板高度做 —— accounts 真实面板 2206px（899 账号），
 * 做 2206px 骨架没有意义，用户看到骨架时只需要知道「内容快来了」。
 */
const SKELETON = {
  overview: [[24, 108], [24, 41], [24, 231], [24, null]],
  accounts: [[24, 108], [24, 41], [8, 35], [18, 44], [24, null]],
  relays: [[24, 108], [24, 41], [24, null]],
  models: [[24, 108], [24, 53], [24, 47], [24, 52], [24, null]],
  groups: [[24, 108], [24, 37], [24, null]],
  logs: [[24, 44], [40, 108], [24, null]],
  "tasks-schedule": [[24, 108], [24, null]],
  "tasks-logs": [[24, 108], [24, 47], [24, null]],
  "system-logs": [[24, 108], [24, 47], [24, null]],
  apikeys: [[24, 108], [24, null]],
  quotas: [[24, 108], [24, 47], [24, null]],
  lab: [[24, 108], [24, 22], [37, null]],
  settings: [[24, 108], [24, null]],
};

/** 生成骨架 HTML。面板位（height 为 null 的那块）按首屏剩余空间算。 */
export function buildSkeleton(name) {
  const spec = SKELETON[name];
  if (!spec) return "";
  // #view（.shell-content）自带 padding-top: 24px，所以第一块不能再吃
  // margin-top —— 否则 24(padding) + 24(margin) = 48，整条骨架向下偏 24px。
  // 实测过这个偏差：真实 strip top=24，而骨架首块 top=48。
  // SKELETON 里的第一个 24 表示「距 view 内容区顶 24px」，由 padding 提供，
  // 因此渲染时首块 margin-top 取 0，其余块按 spec 里的 gap 值走。
  const VIEW_PAD_TOP = 24;
  let top = 0; // 相对 .sk 顶部的累积偏移（不含 view 的 padding）
  const parts = [];
  spec.forEach(([mt, h], i) => {
    const actualMt = i === 0 ? 0 : mt;
    top += actualMt;
    const blockTopInView = VIEW_PAD_TOP + top;
    if (h === null) {
      // 面板位：填满首屏（顶栏 64px）
      const vh = window.innerHeight || 900;
      const panelH = Math.max(280, vh - 64 - blockTopInView);
      parts.push(`<div style="margin-top:${actualMt}px;height:${panelH}px"></div>`);
    } else {
      parts.push(`<div style="margin-top:${actualMt}px;height:${h}px"></div>`);
      top += h;
    }
  });
  return `<div class="sk" data-sk="${name}">${parts.join("")}</div>`;
}


/**
 * hash 路由：页面静态注册；切页先 destroy 再挂载。
 * 控制台三页共用同一个数据引擎实例组（2026-10-27 从单一控制台页拆出）。
 */

const consoleSchedule = createConsolePage("schedule");
const consoleLogs = createConsolePage("logs");
const consoleSystem = createConsolePage("system");

const ROUTES = {
  overview: {
    render: renderOverview,
    destroy: destroyOverview,
    title: "总览",
    subtitle: "网关运行状态与快捷入口",
    eyebrow: "WORKSPACE",
  },
  accounts: {
    render: renderAccounts,
    destroy: destroyAccounts,
    title: "账号",
    subtitle: "管理各 provider 账号、渠道与登录",
    eyebrow: "IDENTITIES",
  },
  relays: {
    render: renderRelays,
    destroy: destroyRelays,
    title: "中继",
    subtitle: "VPS / Cloudflare / Vercel / SOCKS 出网通道",
    eyebrow: "RELAYS",
  },
  models: {
    render: renderModels,
    destroy: destroyModels,
    title: "模型",
    subtitle: "渠道独立模型目录；跨渠道请用分组管理",
    eyebrow: "CATALOG",
  },
  groups: {
    render: renderGroups,
    destroy: destroyGroups,
    title: "模型分组",
    subtitle: "手动汇聚不同渠道的模型",
    eyebrow: "GROUPS",
  },
  logs: {
    render: renderLogs,
    destroy: destroyLogs,
    title: "调用记录",
    subtitle: "请求耗时、渠道、账号与状态",
    eyebrow: "REQUEST LOG",
  },
  "tasks-schedule": {
    render: consoleSchedule.render,
    destroy: consoleSchedule.destroy,
    title: "任务计划",
    subtitle: "各渠道定时任务的执行时间与开启状态",
    eyebrow: "SCHEDULE",
  },
  "tasks-logs": {
    render: consoleLogs.render,
    destroy: consoleLogs.destroy,
    title: "任务日志",
    subtitle: "定时与手动任务的执行结果",
    eyebrow: "TASK LOG",
  },
  "system-logs": {
    render: consoleSystem.render,
    destroy: consoleSystem.destroy,
    title: "系统日志",
    subtitle: "网关、任务、OAuth 与 API 的进程事件",
    eyebrow: "SYSTEM",
  },
  apikeys: {
    render: renderApiKeys,
    destroy: destroyApiKeys,
    title: "Key 管理",
    subtitle: "创建与管理 /v1/* 客户端鉴权 API Key",
    eyebrow: "API KEYS",
  },
  quotas: {
    render: renderQuotas,
    destroy: destroyQuotas,
    title: "额度管理",
    subtitle: "各渠道余额、套餐与额度窗口",
    eyebrow: "CREDITS",
  },
  lab: {
    render: renderLab,
    destroy: destroyLab,
    title: "实验室",
    subtitle: "Token 节省器与 Purge 指令清洗（实验性）",
    eyebrow: "LAB",
  },
  settings: {
    render: renderSettings,
    destroy: destroySettings,
    title: "设置",
    subtitle: "网关安全与默认路由",
    eyebrow: "SETTINGS",
  },
};

let current = null;
let currentName = null;

export function parseHash() {
  const hash = window.location.hash || "#/overview";
  const name = hash.replace(/^#\//, "").split("?")[0] || "overview";
  return ROUTES[name] ? name : "overview";
}

function setHeading(meta) {
  const title = $("#page-title");
  const subtitle = $("#page-subtitle");
  const eyebrow = $("#page-eyebrow");
  if (title) title.textContent = meta.title;
  if (subtitle) subtitle.textContent = meta.subtitle;
  if (eyebrow) eyebrow.textContent = meta.eyebrow;
  document.title = `${meta.title} · 白嫖 Agent 网关`;
}

export async function navigate() {
  const name = parseHash();
  if (name === currentName) return;
  if (current && typeof current.destroy === "function") current.destroy();
  currentName = name;
  const route = ROUTES[name];
  current = route;
  setHeading(route);
  // 把当前路由写到 <html data-route>，供 CSS 按页面类型调整内容宽度：
  // 数据页（accounts/models/logs/quotas/relays）用 1920，表单页（settings/lab）用 1200。
  // 不用 :has(th:nth-child(n)) 按列数探测 —— 那种写法会随页面改版静默失效。
  document.documentElement.setAttribute("data-route", name);
  document.querySelectorAll("[data-nav]").forEach((a) => {
    // 用 .is-on 而不是 .active：导航项类名在 task-4 从 .nav-item 改成 .shell-navitem，
    // 配套的选中态样式是 .shell-navitem.is-on（左 2px 实线 + 轻微底色）。
    // 原来这里加的是 .active —— CSS 里只有旧的 .nav-item.active，早已失效，
    // 导致桌面端和移动端的「当前页高亮」都不显示。
    // .is-on 是本项目表示「选中态」的统一类名（chip / pg-btn 同用）。
    a.classList.toggle("is-on", a.dataset.nav === name);
    if (a.dataset.nav === name) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  const view = $("#view");
  // 先挂骨架再 await。
  // 实测：API 挂起时 #view 在 100..4000ms 全程 innerHTML.length=0、children=0
  // —— 因为各页 render 都是 async 且首个 await 之前不写 DOM。
  // 所以骨架会一直显示到数据回来，不会被提前覆盖。
  view.innerHTML = buildSkeleton(name);
  await route.render(view);
}

export function start() {
  window.addEventListener("hashchange", () => {
    navigate();
  });
  navigate();
}

export function refreshCurrent() {
  document.dispatchEvent(new CustomEvent("app:refresh"));
}
