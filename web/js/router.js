import { $ } from "./dom.js";
// 骨架 / 错误态框架的块序列放在 frame.js：
// 既给这里的加载骨架用，也给各页的错误态用。放 router.js 会形成循环依赖
// （router 已 import pages，pages 再 import router 就成环）。
import { skeletonHtml } from "./frame.js";
import { closeAllModals } from "./components/modal.js";
import * as overviewNew from "./pages-v2/overview.js";
import * as accountsNew from "./pages-v2/accounts.js";
import * as relaysNew from "./pages-v2/relays.js";
import * as modelsNew from "./pages-v2/models.js";
import * as groupsNew from "./pages-v2/groups.js";
import * as tasksLogsNew from "./pages-v2/tasks-logs.js";
import * as tasksScheduleNew from "./pages-v2/tasks-schedule.js";
import * as systemLogsNew from "./pages-v2/system-logs.js";
import * as logsNew from "./pages-v2/logs.js";
import * as apiKeysNew from "./pages-v2/apikeys.js";
import * as quotasNew from "./pages-v2/quotas.js";
import * as settingsNew from "./pages-v2/settings.js";
import * as labNew from "./pages-v2/lab.js";

/**
 * hash 路由：页面静态注册；切页先 destroy 再挂载。
 * 控制台三页共用同一个数据引擎实例组（2026-10-27 从单一控制台页拆出）。
 */


/** 新旧两套样式表路径（迁移期按 impl 互斥加载）
 *  ★ 两者都要带版本号：styles.css 一直有（20261109-ds1），app.css 此前**没有**，
 *    于是改动 app.css 后，已访问过的浏览器会继续用缓存里的旧文件 ——
 *    「改了 CSS 但页面上没变」的经典假象。2026-11-14 修 .term-* 时补上版本号。 */
const STYLE_OLD = "/assets/styles.css?v=20261109-ds1";
// ★ 每次改 app.css 都必须提这个版本号，否则已访问过的浏览器会继续用缓存的旧 CSS，
//   「改了但页面没变」。本次（-9）对应：
//     · .card--auth .auth-pane 补 flex 间距（用户反馈「手机号输入框与发送验证码按钮连着」：
//       旧规则挂在 .auth-body 祖先上，新卡没有该类 → 从未命中）
//     · 卡内 ghost 按钮补边框，且高度/字号与主按钮统一
//     · 卡 body 内的动作按钮与输入框同宽
//     · .card__head--with-logo 覆盖 justify-content + .card__titles 内 h3/p 归零外边距
// ★ 每次改 app.css 都必须提这个版本号，否则已访问过的浏览器会继续用缓存的旧 CSS，
//   「改了但页面没变」。本次（-11）对应：
//     · 补 .tone-0 ~ .tone-7 图表色板（此前完全不存在 → 饼图扇区实心黑）
//       浅色/深色主题各一套；tone-7 用玫瑰粉以与 tone-3 紫拉开 ΔE（7.1 → 40+）
//     · .heat-cell.lv1~lv4 在浅色主题下补四档绿（原来被 html[data-theme] 高优先级压平成一色）
//     · 新增 .heat-grid：热力图从 flex-wrap 散点改为列优先 7 行网格
// ★ 本次（-12）对应「用量统计打磨」：
//     · 热力图重做：周对齐网格 + 星期/月份坐标轴（.heat-wrap/.heat-weekdays/.heat-months）、
//       圆角 6→2px、空白天基线降到 --color-line-subtle、分档改唯一值排名（JS 的 buildHeatGrid）
//     · 三饼图改 .pie-grid 卡片网格（.pie-card），图例改四列对齐网格（.pie-legend-row）
//     · 明细折叠改 .stats-sub（chevron 图标 + 32px 行高 + 计数徽标），替换原生 marker
//     · 新增 .auto-refresh（自动刷新勾选胶囊 + 「N 秒前刷新」提示）
// ★ 本次（-13）对应「用量统计三改 + 额度窗口统一」：
//     · 用量统计重排：.stats-charts（饼图与明细并排）/ .stats-tiles（统计卡网格）/
//       .stats-trend-row（趋势与热力图并排）；热力图去掉 14px 上限改为铺满整行
//     · 饼图卡改三列 + 饼图与图例上下排列（图例拿到整卡宽度）
//     · .tag-primary：额度页主口径标记
// ★ 本次（-20261120-1）对应「账号列表加渠道 logo」：
//     · 新增 .acc-cell / .acc-cell__text（logo + 两行文字的横排容器）
//     · .acc-name/.acc-sub/.acc-fam 补 ellipsis，并给 .acc-dt 改 table-layout:fixed
//       （auto 布局下 ellipsis 不生效，长备注名会把表格撑到 1651px）
// ★ 本次（-20261121-1）对应「另有 N 项额度点不开」：
//     · .quota-more 补 :not([open]) 显式收起规则（子元素 display:flex
//       覆盖了 UA 的 details 隐藏规则 → 收起时仍几何占位，看着像点不动）
//     · .hint-box__more / .disclosure-panel 补同款规则（护栏要求每个
//       details 类都有，顺手把剩下两处告警清零）
// ★ 本次（-20261121-2）对应「交互打磨第 1 批」：
//     · 新增 .modal-back（弹层标题左侧的「返回上一级」按钮，
//       添加账号弹层的渠道目录 ⇄ 登录卡之间双向走）
// ★ 本次（-20261125-1）对应「Amazon Quick 登录卡的 JSON 导入折叠块」：
//     · 新增 .auth-json-import / .auth-json-import > summary（及 hover /
//       ::-webkit-details-marker / 内含 .textarea 的间距）；按 details 不变量
//       带 `:not([open]) > *:not(summary)` 收起规则
// ★ 本次（-20261126-1）对应「UI-1 设计基座 + 额度页重做」：
//     · 字号档位重排（正文 13 / 说明下限 12 / 11px 只给大写微标签）
//     · .num 与 .mono 拆开（数值用 sans + tabular-nums，等宽只给技术串）
//     · 数据带主值允许换行（不再 ellipsis 截断）、副行换 ink-2
//     · 新增额度页组件组：.qmeter / .qgroup__* / .qsum / .qcard / .qgrid /
//       .use-* / .qnote
// ★ 本次（-20261127-1，UI-2 账号 / 模型 / 分组三页 + 审查 P1/P2 返工）：
//     · 组件 23 整块：.acc-group* / .mdl-preview* / .mdl-toolbar / .tagbar /
//       .mdl-tbl / .gpsum* / .gcard* / .gform* / .test-row* / .badge.is-quiet
//     · 成员标签 .gcard__member 显式正文字体（不变 .tag 的全局等宽）
//     · .mdl-preview__chip[hidden] 显式 display:none（隐藏驱动裁剪）
//   ★ 与 web/index.html 的 main.js?v= 同步提到同一串 —— 两个入口戳必须一起走，
//     否则会出现「新 JS + 旧 CSS」或反之（server/static.js 的 no-cache 只兜网关这一层，
//     反代忽略 no-cache 时仍会拿到旧样式）。
// ★ 本次（-20261127-2，UI-3a 总览 / 中继 / 设置 / Key 管理 / 实验室五页）：
//     · 组件 24 整块：.endpoint-* / .strip__status / .strip__dot / .relays-tbl* /
//       .relay-* / .clash-* / .settings-two 改 auto-fit / .kv__row / .apikeys-tbl /
//       .key-tail / .lab-help / .key-chips / .key-chip*
//     · 对比度校正：.badge--success 浅色文字、chip 选中态文字
//     · .field-row--stack 修成真正的单列栅格（原 flex-direction 对 grid 无效）
//     · .field-required 星号改伪元素（消除 6px 过小元素）
//   ★ 与 index.html 的 main.js?v=20261127-2 同戳。
// ★ 本次（-20261127-3，批 K 网关密钥通道修复，未改 CSS）：
//     · core/api.js 的取值键统一为 sessionStorage["gatewayKey"]、请求头改 Bearer
//     · 改的是 JS，但两个入口戳必须一起走（新 JS + 旧 CSS 同属错配形态）
// ★ 本次（-20261128-2，宽屏表格比例、账号 7 格一体化、记录详情弹窗与视觉交互打磨）：
//     · 1520px+ 五张定宽表按比例自适应铺满，消灭宽屏右侧空白；账号 7 格数据带单行合并
//     · 调用记录 4 档预算自适应 + 点击/键盘回车查看详情弹窗；弹窗防误关/叠层 inert/移动端 Bottom Sheet
//     · 与 index.html 的 main.js?v=20261128-2 同戳。
// ★ 本次（-20261128-4，Capy 登录中继修复）：
//     · capy-login.js 提交完成登录请求时携带 currentLoginRelayId()
//     · 与 index.html 的 main.js?v=20261128-4 同戳。
// ★ 本次（-20261128-6，自定义渠道拉取模型与刷新支持中继及自定义鉴权头）：
//     · web/js/pages-v2/accounts.js 拉取模型 / 测试 Key 提交 authHeader
//     · 与 index.html 的 main.js?v=20261128-6 同戳。
// ★ 本次（-20261129-1，对齐 LobsterAI 渠道展示名，去掉括号后缀）：
//     · web/js/data/channels.js & web/js/icons.js 统一使用 LobsterAI
//     · 与 index.html 的 main.js?v=20261129-1 同戳。
// ★ 本次（-20261129-2，新增 QwenWork 渠道与官方图标）：
//     · web/js/data/channels.js、icons.js、channel-logos.js、auth-builders.js、login-actions.js
//     · 与 index.html 的 main.js?v=20261129-2 同戳。
// ★ 本次（-20261204-1，MiniMax 套餐限额）：
//     · 额度页仅余额卡补渲染百分比窗口行（web/js/pages-v2/quotas.js）
//     · 与 index.html 的 main.js?v=20261204-1 同戳。
// ★ 本次（-20261204-4，新增 StepCode 渠道（阶跃星辰桌面端）与官方图标）：
//     · web/js/data/channels.js、icons.js、channel-logos.js（stepcode.png）、
//       auth-builders.js（浏览器授权 + 轮询卡）、login-actions.js（start/poll 接线）
//     · 与 index.html 的 main.js?v=20261204-4 同戳。
const STYLE_NEW = "/assets/app.css?v=20261205-1";

const ROUTES = {
  overview: {
    // 迁移完成：旧 pages/overview.js 已删，直接指向新实现
    render: overviewNew.render,
    destroy: overviewNew.destroy,
    title: "总览",
    subtitle: "网关运行状态与快捷入口",
    eyebrow: "WORKSPACE",
  },
  accounts: {
    // 迁移完成：旧 pages/accounts.js 已删，直接指向新实现（C3，2026-11）
    render: accountsNew.render,
    destroy: accountsNew.destroy,
    title: "账号",
    subtitle: "管理各 provider 账号、渠道与登录",
    eyebrow: "IDENTITIES",
  },
  relays: {
    // 迁移完成：旧 pages/relays.js 已删，直接指向新实现（C4 批 2，2026-11）
    render: relaysNew.render,
    destroy: relaysNew.destroy,
    title: "中继",
    subtitle: "VPS / Cloudflare / Vercel / SOCKS 出网通道",
    eyebrow: "RELAYS",
  },
  models: {
    // 迁移完成：旧 pages/models.js 已删，直接指向新实现（C4 批 2，2026-11）
    render: modelsNew.render,
    destroy: modelsNew.destroy,
    title: "模型",
    subtitle: "渠道独立模型目录；跨渠道请用分组管理",
    eyebrow: "CATALOG",
  },
  groups: {
    // 迁移完成：旧 pages/groups.js 已删，直接指向新实现（C4 批 3，2026-11）
    render: groupsNew.render,
    destroy: groupsNew.destroy,
    title: "模型分组",
    subtitle: "手动汇聚不同渠道的模型",
    eyebrow: "GROUPS",
  },
  logs: {
    // 迁移完成：旧 pages/logs.js 已删，直接指向新实现（C4 批 3，2026-11）
    render: logsNew.render,
    destroy: logsNew.destroy,
    title: "调用记录",
    subtitle: "请求耗时、渠道、账号与状态",
    eyebrow: "REQUEST LOG",
  },
  "tasks-schedule": {
    // 迁移完成：C4 批 4 拆出独立页（列表 + 表单型）
    render: tasksScheduleNew.render,
    destroy: tasksScheduleNew.destroy,
    title: "任务计划",
    subtitle: "各渠道定时任务的执行时间与开启状态",
    eyebrow: "SCHEDULE",
  },
  "tasks-logs": {
    // 迁移完成：C4 批 4 拆出独立页（纯列表型）
    render: tasksLogsNew.render,
    destroy: tasksLogsNew.destroy,
    title: "任务日志",
    subtitle: "定时与手动任务的执行结果",
    eyebrow: "TASK LOG",
  },
  "system-logs": {
    // 迁移完成：C4 批 4 拆出独立页（终端型）
    render: systemLogsNew.render,
    destroy: systemLogsNew.destroy,
    title: "系统日志",
    subtitle: "网关、任务、OAuth 与 API 的进程事件",
    eyebrow: "SYSTEM",
  },
  apikeys: {
    // 迁移完成：旧 pages/apikeys.js 已删，直接指向新实现（C4 批 1，2026-11）
    render: apiKeysNew.render,
    destroy: apiKeysNew.destroy,
    title: "Key 管理",
    subtitle: "创建与管理 /v1/* 客户端鉴权 API Key",
    eyebrow: "API KEYS",
  },
  quotas: {
    // 迁移完成：旧 pages/quotas.js 已删，直接指向新实现（C4 批 1，2026-11）
    render: quotasNew.render,
    destroy: quotasNew.destroy,
    title: "额度管理",
    subtitle: "各渠道余额、套餐与额度窗口",
    eyebrow: "CREDITS",
  },
  lab: {
    // 迁移完成：旧 pages/lab.js 已删，直接指向新实现（C4 批 3，2026-11）
    render: labNew.render,
    destroy: labNew.destroy,
    title: "实验室",
    subtitle: "Token 节省器与 Purge 指令清洗（实验性）",
    eyebrow: "LAB",
  },
  settings: {
    // 迁移完成：旧 pages/settings.js 已删，直接指向新实现
    render: settingsNew.render,
    destroy: settingsNew.destroy,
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

/**
 * 按 impl 挂载对应的样式表。
 *
 * 新旧两套 CSS 不能同时加载：styles.css 与 app.css 都定义了 .btn / .card /
 * .chip / .strip 等同名 class，同时加载会让后加载的覆盖前者 ——
 * 切一页就影响其余 12 页的外观。所以互斥。
 */
function syncRouteCss(implName) {
  const want = implName === "new" ? `${STYLE_NEW}` : `${STYLE_OLD}`;
  // ★ 优先「接管」index.html 里已有的那个 stylesheet link，而不是新建第二个。
  //   第一版找不到 data-route-css 就新建 → 实测 old 页加载 2 个 styles.css、
  //   new 页加载 styles.css + app.css（两套并存，违反「互斥」原则）。
  let link = document.querySelector("link[data-route-css]");
  if (!link) {
    const existing = [...document.querySelectorAll('link[rel="stylesheet"]')]
      .find((l) => l.href.includes(STYLE_OLD) || l.href.includes(STYLE_NEW));
    if (existing) {
      existing.dataset.routeCss = "1";
      link = existing;
    }
  }
  if (!link) {
    // ★ 拿不到 link 时必须抛错，不能静默用旧 CSS 继续跑：
    //   静默 → 新页面套旧样式（全错但不报错）；throw → 立刻知道机制失效。
    //   这与「return "" 兜底会把漏实现伪装成没有登录流程」是同一类问题。
    throw new Error("[router] 找不到可接管的 stylesheet link，无法按 impl 切换 CSS");
  }
  if (!link.href.includes(want)) link.href = want;
  // 不变量：任何时刻只应有一个由本机制管理的 route CSS
  const managed = document.querySelectorAll("link[data-route-css]");
  if (managed.length !== 1) {
    throw new Error(`[router] route CSS link 数量应为 1，实际 ${managed.length}`);
  }
}

export async function navigate() {
  const name = parseHash();
  if (name === currentName) return;
  /**
   * ★ 2026-11-21：切页前关掉所有弹层。
   *
   * ── 修的是什么（审查实测的「僵尸弹层」）
   *   #modal-root 在 #view 之外，跨页存活；而这里只 destroy 页面、不清弹层栈。
   *   现象：打开弹层后按浏览器后退 / 点侧边栏 → 页面切走了，弹层还浮在新页面上；
   *   更糟的是页面 destroy 时 abort 了 bindAbort，弹层里绑在该 signal 上的
   *   「保存 / 取消」监听一起失效 —— 编辑备注名的弹层只剩 × 能关。
   *   重登弹层还挂着未发的 /relogin/cancel（该渠道下一次登录会被误判成重登）。
   *
   * ── 为什么放在 destroy 之前
   *   弹层的 onClose 可能还要碰页面级资源（撤销重登标记、detach 登录接线），
   *   这些应该在页面还活着时完成。
   */
  closeAllModals();
  if (current && typeof current.destroy === "function") current.destroy();
  currentName = name;
  const route = ROUTES[name];
  // 按 impl 字段解析实际实现：支持未加 impl 的页（直接 { render, destroy }）
  // 迁移期字段：impls 存在的页按 impl 切换；已迁完的页直接用自身
  const implName = route.impls ? (route.impl === "new" && route.impls.new ? "new" : "old") : "old";
  const impl = route.impls ? (route.impls[implName] || route.impls.old) : route;
  current = impl;
  // 新旧两套 CSS 变量体系互不兼容 → 按 impl 互斥加载
  // ★ 已迁完的页（无 impls）也要走 syncRouteCss("new")，否则会挂回旧 CSS
  // 迁移期名单：已迁完的页用新 CSS，其余仍用旧 CSS。
  // 名单随逐页迁移增长；13 页全迁完后删掉这套机制、index.html 直接引 app.css。
  const MIGRATED = new Set(["overview", "settings", "accounts", "apikeys", "quotas", "relays", "models", "groups", "logs", "lab", "tasks-schedule", "tasks-logs", "system-logs"]);
  syncRouteCss(MIGRATED.has(name) || route.impls ? "new" : "old");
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
  view.innerHTML = skeletonHtml(name);
  await impl.render(view);

  /**
   * ★ 2026-11-21：切页回到页首。
   *
   * ── 修的是什么（审查实测）
   *   在调用记录 / 账号列表这类长页滚到底部，再点侧边栏切到短页，
   *   视口停在底部（浏览器按新内容高度 clamp）—— 每次切页都要手动滚回顶部。
   *   而用户的心智是「点开一个新页面＝从顶部开始看」。
   *
   * ── 为什么放在 render 之后
   *   render 期间页面高度可能还是骨架屏的高度，提前滚会滚错位置。
   *   渲染完成后再归零，此时内容已经撑开。
   */
  /**
   * ★ 2026-11-23：`behavior:"instant"` 在 Chrome < 121 会抛 TypeError
   *   （那时 ScrollBehavior 只有 auto / smooth，未知枚举值直接 invalid）。
   *   抛错点在 navigate() 的尾部、没被 try 包住 → 整个切页中断在半路。
   *
   * ── 关于 fallback 的正确性（审查纠错）
   *   我最初在注释里写「两参 scrollTo(0,0) 等价于 instant，且不受
   *   CSS scroll-behavior 影响」—— 这句是**错的**。按 CSSOM View 规范，
   *   两参形式的 behavior 默认是 "auto"，而 auto 的定义正是「跟随滚动容器
   *   的 CSS scroll-behavior」。所以一旦将来有人给 html 加
   *   `scroll-behavior:smooth`，这个 fallback 就会变成平滑滚动。
   *
   *   本仓现状没问题（app.css / styles.css / index.html 都没有该规则，
   *   已 grep 确认），所以这里只在 fallback 里临时把内联样式压成 auto，
   *   保证无论样式表怎么写都是瞬时归零。用完恢复，不留副作用。
   */
  try {
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  } catch {
    const root = document.documentElement;
    const prev = root.style.scrollBehavior;
    root.style.scrollBehavior = "auto";
    window.scrollTo(0, 0);
    root.style.scrollBehavior = prev;
  }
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
