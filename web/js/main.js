import { start, refreshCurrent, parseHash } from "./router.js";
import { skeletonHtml, errorFrameHtml } from "./frame.js";
import { apiGet, apiPost, setGatewayKey } from "./api.js";
import { openModal, closeModal } from "./components/modal.js";
import { icon } from "./icons.js";
import { formatUptime, errorMessage, emptyState } from "./ui.js";
import { esc } from "./dom.js";
import { toast } from "./toast.js";

/**
 * 入口：鉴权探测 → 启动路由 → 全局刷新与侧栏状态。
 */

function promptGatewayKey() {
  return new Promise((resolve) => {
    let modal = null;
    const submit = () => {
      const input = modal?.overlay.querySelector("#gateway-key-input");
      const value = input ? input.value.trim() : "";
      if (!value) {
        input?.focus();
        return;
      }
      sessionStorage.setItem("gatewayKey", value);
      setGatewayKey(value);
      resolve(true);
      modal?.close();
    };
    modal = openModal(
      `<p class="modal-message">当前网关已启用 API Key 保护。输入 <code>GATEWAY_API_KEY</code> 以访问管理台。</p>
       <div class="form-row">
         <label for="gateway-key-input">Gateway API Key</label>
         <input class="input" type="password" id="gateway-key-input" placeholder="GATEWAY_API_KEY" autocomplete="off" data-autofocus>
       </div>
       <div class="modal-actions">
         <button type="button" class="btn btn--md btn--primary" data-act="submit-key">${icon("lock", 14)} 进入管理台</button>
       </div>`,
      { title: "需要网关 API Key", subtitle: "仅保存在当前浏览器会话", size: "sm", onSubmit: submit, onClose: () => resolve(false) }
    );
    modal.overlay.addEventListener("click", (event) => {
      if (event.target.closest("[data-act='submit-key']")) submit();
    });
    const input = modal.overlay.querySelector("#gateway-key-input");
    if (input) input.focus();
  });
}

async function authProbe() {
  try {
    await apiGet("/api/settings");
    return true;
  } catch (err) {
    if (err.status === 401) return false;
    return true;
  }
}

function setSidebar(state, meta) {
  const dot = document.getElementById("sidebar-dot");
  const stateEl = document.getElementById("sidebar-state");
  const metaEl = document.getElementById("sidebar-meta");
  const global = document.getElementById("global-status");
  if (dot) dot.className = `status-dot ${state === "ok" ? "" : state === "warn" ? "warn" : "bad"}`.trim();
  if (stateEl) stateEl.textContent = state === "ok" ? "服务运行中" : state === "warn" ? "连接不稳定" : "连接中断";
  if (metaEl) metaEl.textContent = meta;
  if (global) {
    global.classList.toggle("is-ok", state === "ok");
    global.classList.toggle("is-warn", state === "warn");
    global.classList.toggle("is-bad", state === "bad");
    global.innerHTML = `<span class="status-dot ${state === "ok" ? "" : state === "warn" ? "warn" : "bad"}"></span><span>${state === "ok" ? "运行中" : state === "warn" ? "待鉴权" : "异常"}</span>`;
  }
}

async function updateSidebarStatus() {
  try {
    const status = await apiGet("/api/status");
    const versionEl = document.getElementById("nav-version");
    if (versionEl) versionEl.textContent = `v${status.service.version}`;
    setSidebar("ok", `运行 ${formatUptime(status.service.uptimeSec)} · 端口 ${status.service.port}`);
  } catch (err) {
    if (err.status === 401) {
      setSidebar("warn", "需要 API Key");
    } else {
      setSidebar("bad", "无法连接网关");
    }
  }
}

function promptPanelLogin() {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `<div class="modal login-modal" role="dialog" aria-modal="true" aria-label="面板登录">
      <div class="login-head">
        <div class="login-logo">${icon("lock", 20)}</div>
        <div class="login-title">白嫖 Agent 网关</div>
        <div class="login-sub">输入面板账号密码继续</div>
      </div>
      <div class="login-body">
        <div class="form-row"><label for="panel-user">用户名</label><input class="input" id="panel-user" type="text" autocomplete="username"></div>
        <div class="form-row"><label for="panel-pass">密码</label><input class="input" id="panel-pass" type="password" autocomplete="current-password"></div>
        <p id="panel-login-error" class="error-text login-error"></p>
        <button type="button" class="btn btn--md btn--primary login-submit" data-panel-login>${icon("lock", 14)} 登录</button>
      </div>
    </div>`;
    document.body.classList.add("modal-open");
    document.getElementById("modal-root").appendChild(overlay);
    const user = overlay.querySelector("#panel-user");
    const pass = overlay.querySelector("#panel-pass");
    const btn = overlay.querySelector("[data-panel-login]");
    const error = overlay.querySelector("#panel-login-error");
    user.focus();
    let submitting = false;
    const submit = async () => {
      if (submitting) return;
      error.textContent = "";
      submitting = true;
      const idleHtml = btn.innerHTML;
      btn.disabled = true;
      btn.textContent = "登录中…";
      try {
        await apiPost("/api/auth/login", { username: user.value.trim(), password: pass.value });
        document.body.classList.remove("modal-open");
        overlay.remove();
        resolve(true);
      } catch (err) {
        error.textContent = err?.message || "登录失败";
        btn.disabled = false;
        btn.innerHTML = idleHtml;
      } finally {
        submitting = false;
      }
    };
    btn.addEventListener("click", submit);
    user.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        if (!pass.value) pass.focus();
        else submit();
      }
    });
    pass.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submit();
      }
    });
  });
}

async function boot() {
  // 最先挂骨架。
  // 为什么不在 router.navigate() 里就够了：navigate() 要等 boot() 跑完
  // （见下方 start()），而 boot() 头两个 await 是 /api/auth/status 与
  // authProbe()。API 慢或挂起时这两个 await 会卡住，navigate() 根本不执行，
  // #view 从 HTML 初始的空标签一直空着 —— 实测挂起 4 秒仍
  // innerHTML.length=0、children=0、viewH=88。
  const bootView = document.getElementById("view");
  if (bootView && !bootView.firstElementChild) {
    bootView.innerHTML = skeletonHtml(parseHash());
  }
  try {
    const panel = await apiGet("/api/auth/status");
    if (panel.enabled && !panel.authenticated) {
      const ok = await promptPanelLogin();
      if (!ok) return;
    }
  } catch {
    // 旧服务或接口不可用时跳过面板登录
  }

  const stored = sessionStorage.getItem("gatewayKey");
  if (stored) setGatewayKey(stored);

  const ok = await authProbe();
  if (!ok) {
    const entered = await promptGatewayKey();
    if (!entered) return;
  }

  start();
  updateSidebarStatus();
  setInterval(updateSidebarStatus, 15000);
  document.addEventListener("app:refresh", updateSidebarStatus);
  // 渲染异常可见化：页面渲染函数抛错时不能只是一片空白/骨架屏。
  // 这类错误此前被 store 静默吞掉，用户只看到「页面打不开」。
  document.addEventListener("app:render-error", (event) => {
    const text = String(event?.detail?.message || "页面渲染失败");
    console.error("[render]", text);
    if (typeof toast?.error === "function") toast.error(`页面渲染失败：${text}`);
  });
}

/**
 * boot() 抛异常时把残留的骨架换成错误态。
 *
 * ── 为什么要区分两种「提前退出」 ────────────────────────────
 * ① 用户主动取消（面板登录取消 / 未填网关密钥）→ 骨架留着
 *    这是「等待中」语义，比一片空白合理，用户知道还没登录。
 * ② boot() 抛异常（网关完全不可达等）→ 骨架必须换成错误提示
 *    否则用户会一直看着 shimmer，以为在加载，实际早就失败了。
 *
 * 只处理 ②：把 #view 里还在的骨架替换成带「重试」的错误面板。
 * 用 errorFrameHtml 保留页面框架，而不是塌成一条错误文字。
 */
function showBootError(err) {
  const view = document.getElementById("view");
  if (!view) return;
  const text = String(err?.message || "无法连接网关");
  console.error("[boot]", text);
  view.innerHTML = errorFrameHtml(
    parseHash(),
    `<div class="frame-error">${emptyState({
      iconName: "alert",
      title: "无法连接网关",
      text,
      action: `<button type="button" class="btn-x is-primary" data-act="boot-retry">重试</button>`,
    })}</div>`
  );
  view.querySelector('[data-act="boot-retry"]')?.addEventListener("click", () => {
    view.innerHTML = skeletonHtml(parseHash());
    boot().catch(showBootError);
  });
}

const CMD_ITEMS = [
  { id: "route:overview", group: "工作台", title: "总览", meta: "#/overview · 运行状态与接入端点", keywords: "overview 总览 首页 status endpoint" },
  { id: "route:accounts", group: "工作台", title: "账号", meta: "#/accounts · 各渠道账号与登录授权", keywords: "accounts 账号 渠道 登录" },
  { id: "route:relays", group: "工作台", title: "中继", meta: "#/relays · VPS / Cloudflare / Vercel / SOCKS / Clash", keywords: "relays 中继 代理 clash" },
  { id: "route:models", group: "工作台", title: "模型", meta: "#/models · 模型目录与计费倍率", keywords: "models 模型 目录" },
  { id: "route:groups", group: "工作台", title: "分组管理", meta: "#/groups · 跨渠道聚合与权重路由", keywords: "groups 分组 路由" },
  { id: "route:logs", group: "观测与任务", title: "调用记录", meta: "#/logs · 请求明细、统计与耗时", keywords: "logs 调用记录 请求 统计" },
  { id: "route:quotas", group: "观测与任务", title: "额度管理", meta: "#/quotas · 账号余额、套餐与用量窗口", keywords: "quotas 额度 余额 积分" },
  { id: "route:tasks-schedule", group: "观测与任务", title: "任务计划", meta: "#/tasks-schedule · 定时执行策略", keywords: "tasks-schedule 任务计划 定时" },
  { id: "route:tasks-logs", group: "观测与任务", title: "任务日志", meta: "#/tasks-logs · 定时与手动任务执行记录", keywords: "tasks-logs 任务日志 签到" },
  { id: "route:system-logs", group: "观测与任务", title: "系统日志", meta: "#/system-logs · 实时控制台日志流", keywords: "system-logs 系统日志 终端" },
  { id: "route:apikeys", group: "安全与配置", title: "Key 管理", meta: "#/apikeys · /v1/* 访问密钥与权限", keywords: "apikeys key 密钥 鉴权" },
  { id: "route:lab", group: "安全与配置", title: "实验室", meta: "#/lab · 实验性策略与白名单", keywords: "lab 实验室 token" },
  { id: "route:settings", group: "安全与配置", title: "设置", meta: "#/settings · 路由策略与面板登录", keywords: "settings 设置 密码 端点" },
  { id: "act:toggle-theme", group: "快捷操作", title: "切换浅色 / 深色主题", meta: "即时切换界面配色主题", keywords: "theme dark light 主题 深色 浅色" },
  { id: "act:refresh", group: "快捷操作", title: "刷新当前页面", meta: "重新拉取当前视图数据", keywords: "refresh reload 刷新" },
];

let cmdModal = null;

function openCommandPalette() {
  if (cmdModal) {
    cmdModal.close();
    return;
  }
  const modal = openModal(
    `<div class="cmd-palette">
      <div class="cmd-search-wrap">
        ${icon("search", 15)}
        <input class="input cmd-search" type="search" placeholder="搜索页面或操作…" autocomplete="off" data-autofocus aria-label="搜索页面或操作">
      </div>
      <div class="cmd-list" role="listbox" aria-label="快捷结果"></div>
    </div>`,
    {
      title: "快速跳转与操作",
      subtitle: "输入页面名称、关键词或操作，↑↓ 选择，回车直达",
      size: "sm",
      onClose: () => {
        if (cmdModal === modal) cmdModal = null;
      },
    }
  );
  cmdModal = modal;

  const input = modal.overlay.querySelector(".cmd-search");
  const listEl = modal.overlay.querySelector(".cmd-list");
  let activeIdx = 0;
  let visible = CMD_ITEMS.slice();

  const runItem = (item) => {
    if (!item) return;
    modal.close();
    if (item.id.startsWith("route:")) {
      const route = item.id.slice(6);
      window.location.hash = `#/${route}`;
    } else if (item.id === "act:toggle-theme") {
      document.getElementById("theme-toggle")?.click();
    } else if (item.id === "act:refresh") {
      document.getElementById("global-refresh")?.click();
    }
  };

  const renderList = () => {
    const q = String(input?.value || "").trim().toLowerCase();
    visible = q
      ? CMD_ITEMS.filter((it) => `${it.title} ${it.group} ${it.meta} ${it.keywords}`.toLowerCase().includes(q))
      : CMD_ITEMS.slice();
    if (visible.length === 0) {
      activeIdx = 0;
      listEl.innerHTML = `<div class="cmd-empty">没有匹配的页面或操作</div>`;
      return;
    }
    if (activeIdx >= visible.length) activeIdx = 0;
    if (activeIdx < 0) activeIdx = visible.length - 1;
    let lastGroup = "";
    const parts = [];
    visible.forEach((item, idx) => {
      if (item.group !== lastGroup) {
        lastGroup = item.group;
        parts.push(`<div class="cmd-group">${esc(lastGroup)}</div>`);
      }
      const isAct = idx === activeIdx;
      parts.push(`<button type="button" class="cmd-item${isAct ? " is-active" : ""}" role="option" aria-selected="${isAct ? "true" : "false"}" data-cmd-idx="${idx}">
        <span class="cmd-item__title">${esc(item.title)}</span>
        <span class="cmd-item__meta">${esc(item.meta)}</span>
      </button>`);
    });
    listEl.innerHTML = parts.join("");
    listEl.querySelector(".cmd-item.is-active")?.scrollIntoView({ block: "nearest" });
  };

  input?.addEventListener("input", () => {
    activeIdx = 0;
    renderList();
  });
  input?.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (visible.length) {
        activeIdx = (activeIdx + 1) % visible.length;
        renderList();
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (visible.length) {
        activeIdx = (activeIdx - 1 + visible.length) % visible.length;
        renderList();
      }
    } else if (event.key === "Enter") {
      if (visible.length) {
        event.preventDefault();
        runItem(visible[activeIdx]);
      }
    }
  });
  listEl?.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-cmd-idx]");
    if (!btn) return;
    runItem(visible[Number(btn.dataset.cmdIdx)]);
  });

  renderList();
  input?.focus();
}

document.addEventListener("DOMContentLoaded", () => {
  const themeToggle = document.getElementById("theme-toggle");
  const moonIcon = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>`;
  const sunIcon = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.9 4.9 1.4 1.4"/><path d="m17.7 17.7 1.4 1.4"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m4.9 19.1 1.4-1.4"/><path d="m17.7 6.3 1.4-1.4"/></svg>`;
  const applyTheme = (theme) => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("fwg-theme", theme);
    } catch {
      // storage may be disabled
    }
    if (themeToggle) themeToggle.innerHTML = theme === "light" ? moonIcon : sunIcon;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "light" ? "#f4f7fb" : "#080a0f");
  };
  applyTheme(document.documentElement.dataset.theme || "light");
  themeToggle?.addEventListener("click", () => {
    applyTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");
  });

  const refreshBtn = document.getElementById("global-refresh");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      refreshBtn.disabled = true;
      refreshBtn.querySelector("svg")?.classList.add("spin");
      refreshCurrent();
      setTimeout(() => {
        refreshBtn.disabled = false;
        refreshBtn.querySelector("svg")?.classList.remove("spin");
      }, 700);
    });
  }

  const cmdBtn = document.getElementById("cmd-palette-btn");
  const cmdKbd = document.getElementById("cmd-palette-kbd");
  if (cmdKbd && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "")) {
    cmdKbd.textContent = "⌘K";
  }
  cmdBtn?.addEventListener("click", () => {
    if (isNavOpen()) setNavOpen(false);
    openCommandPalette();
  });
  // ★ 与 app.css 统一加载门，防止任何其它 modal 打开时误唤出 cmd-palette，也关闭移动端导航
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      if (document.querySelector(".login-modal") || (!cmdModal && document.body.classList.contains("modal-open"))) return;
      event.preventDefault();
      if (isNavOpen()) setNavOpen(false);
      openCommandPalette();
    }
  });

  const backToTop = document.getElementById("back-to-top");
  const syncScrollUi = () => {
    const y = window.scrollY || document.documentElement.scrollTop || 0;
    document.documentElement.classList.toggle("is-scrolled", y > 8);
    if (backToTop) backToTop.hidden = y <= 480;
  };
  window.addEventListener("scroll", syncScrollUi, { passive: true });
  syncScrollUi();
  backToTop?.addEventListener("click", () => {
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
  });
  const navToggle = document.getElementById("mobile-nav-toggle");
  const mainNav = document.getElementById("main-nav");
  const shellSide = document.getElementById("shell-side");
  const navBackdrop = document.getElementById("nav-backdrop");
  // 移动端导航：整个侧栏（.shell-side）作为抽屉滑入/滑出。
  // 原实现把 #main-nav 提到 body 再靠 .nav.is-open 滑入，但 task-4 把类名
  // 从 .sidebar/.nav 改成 .shell-side/.shell-nav 后，CSS 与 restoreMainNav
  // 里的 .sidebar / .sidebar-spacer 都成了不存在的旧类名 —— 打开后 nav 被
  // appendChild 到 body 就再也回不去。侧栏改 position:fixed 后自带层叠上下文，
  // 不再需要「把 nav 提到 body」这一步，所以整段逻辑去掉，只切一个 class。
  const isNavOpen = () => !!shellSide?.classList.contains("is-open");
  const navCloseBtn = document.getElementById("nav-close");
  const setNavOpen = (open) => {
    const wasOpen = isNavOpen();
    shellSide?.classList.toggle("is-open", open);
    navBackdrop?.classList.toggle("is-open", open);
    navToggle?.setAttribute("aria-expanded", String(open));
    navToggle?.setAttribute("aria-label", open ? "关闭导航" : "打开导航");
    document.body.classList.toggle("nav-open", open);
    if (open && !wasOpen) {
      navCloseBtn?.focus({ preventScroll: true });
    } else if (!open && wasOpen && shellSide?.contains(document.activeElement)) {
      navToggle?.focus({ preventScroll: true });
    }
  };
  navToggle?.addEventListener("click", () => setNavOpen(!isNavOpen()));
  navBackdrop?.addEventListener("click", () => setNavOpen(false));
  navCloseBtn?.addEventListener("click", () => setNavOpen(false));
  mainNav?.addEventListener("click", (event) => {
    if (event.target.closest("a")) setNavOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") setNavOpen(false);
  });
  // 与 app.css 的 @media (max-width: 960px) 严格同断点
  window.matchMedia("(min-width: 961px)").addEventListener("change", (event) => {
    if (event.matches) setNavOpen(false);
  });

  boot().catch(showBootError);
});
