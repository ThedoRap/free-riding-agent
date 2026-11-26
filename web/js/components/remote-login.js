import { apiGet, apiPost, apiBlob } from "../api.js";
import { openModal, closeModal } from "./modal.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { currentLoginRelayId } from "./login-ui.js";

/**
 * 原生登录面板。
 *
 * 比「整屏浏览器窗口」更贴合真实意图：用户要的是「扫码」或「填手机号收验证码」，
 * 而不是操纵一台远端浏览器。服务端负责扫描登录页并把控件描述成结构化数据
 * （gateway/remote-login.js 的 scanPanelScript），这里渲染成本地表单，
 * 用户操作再写回真实 DOM。
 *
 * 浏览器始终在服务器上跑着（它持有会话、执行风控 JS），这里只是一层投影，
 * 所以随时可以「切换到完整浏览器画面」兜底 —— 遇到没被识别出来的控件
 * （滑块、图形验证码、第三方跳转）时用户仍能自己点。
 */

/** 面板与画面之间轮询间隔。面板只在操作后重扫，平时慢一点。 */
const PANEL_INTERVAL_MS = 2600;
const FRAME_INTERVAL_MS = 300;

let session = null;

export function isRemotePanelOpen() {
  return Boolean(session);
}

export function closeRemotePanel({ cancel = false } = {}) {
  if (!session) return;
  const current = session;
  session = null;
  current.stopped = true;
  if (current.panelTimer) clearTimeout(current.panelTimer);
  if (current.frameTimer) clearTimeout(current.frameTimer);
  if (current.statusTimer) clearTimeout(current.statusTimer);
  if (current.qrObjectUrl) URL.revokeObjectURL(current.qrObjectUrl);
  if (current.frameObjectUrl) URL.revokeObjectURL(current.frameObjectUrl);
  current.qrObjectUrl = null;
  current.frameObjectUrl = null;
  if (cancel && current.flowId) {
    apiPost("/api/accounts/remote/cancel", { flowId: current.flowId }).catch(() => {});
  }
  /**
   * ★ 登录体验批 W：关「自己这一层」，不能用全局 closeModal()。
   *
   * ── 修的缺陷（叠层后才暴露）
   *   本面板现在会叠在「添加账号」登录弹层**之上**。原来这里调 closeModal()
   *   （= 关栈顶）——而关闭动作如果是用户点了面板的 × / 遮罩触发的，
   *   modal.js 的 close() **已经**把本层从栈里摘掉了，此刻的栈顶就是下面那个
   *   登录弹层 → 一次 × 把两层一起关掉，用户刚配好的渠道也丢了。
   *   改成关 openModal 返回给自己那个 handle，只关这一层，与栈里位置无关。
   */
  if (current.modal && typeof current.modal.close === "function") current.modal.close();
  else closeModal();
  // 通知接入方（DuMate 卡据此把「登录进行中…」复位，并把焦点还给「开始登录」）。
  // 成功退出走 onSuccess（见 handleState 的 finished 标记），不重复触发 onClosed。
  if (!current.finished) {
    try { current.onClosed?.(); } catch { /* 回调异常不能挡住关闭 */ }
  }
}

/**
 * 打开登录面板。
 * @param {object} opts
 *   provider  —— 渠道 id
 *   label     —— 展示名
 *   mode      —— "form"（原生表单，默认）| "browser"（完整画面）
 *   onSuccess —— 入池成功回调
 *   onClosed  —— 面板退出回调（用户取消 / × / 失败退出都会调；成功时不调 ——
 *                走 onSuccess，避免「成功」与「什么都没发生」两条路混在一起）
 */
export async function openRemoteLogin({ provider, label, mode = "form", onSuccess, onClosed }) {
  closeRemotePanel();

  const state = {
    provider,
    label,
    mode: mode === "browser" ? "browser" : "form",
    flowId: null,
    stopped: false,
    panelTimer: null,
    frameTimer: null,
    statusTimer: null,
    qrObjectUrl: null,
    frameObjectUrl: null,
    inflightFrame: false,
    inflightPanel: false,
    qrIndex: 0,
    qrFingerprint: "",
    width: 1180,
    height: 760,
    panel: null,
    onSuccess,
    onClosed,
    lastMessage: "",
  };
  session = state;

  const modal = openModal(renderShell(state), {
    title: `${label} · 登录`,
    subtitle: "在面板里扫码或填表即可；识别不到的控件可切换到完整浏览器画面",
    onClose: () => {
      /**
       * 面板被关掉（× / 遮罩 / Esc）→ 统一走 closeRemotePanel({ cancel: true })：
       * 停轮询、撤销二维码 objectURL、通知服务端取消会话、复位卡片。
       *
       * 两个来源都会到这里，且都是幂等的：
       *   · 用户在面板里点 × / 遮罩 / Esc —— modal.js 关这一层后调本回调；
       *   · 我们自己调 closeRemotePanel()（卡上的「取消」、父弹层被关掉）——
       *     那条路先清 session 再调 modal.close()，本回调进来时 session 已是 null，
       *     函数第一行就返回，不会重复通知服务端。
       */
      closeRemotePanel({ cancel: true });
    },
  });
  state.modal = modal;
  state.overlay = modal.overlay;
  wire(state);

  try {
    const data = await apiPost("/api/accounts/remote/start", {
      provider,
      // 远程浏览器跑在服务器上，登录页本身常常在墙外（Google/华为云等），
      // 因此这条链路也需要「登录出网通道」。此前未带 relayId，选择器是装饰。
      relayId: currentLoginRelayId(),
    });
    if (state.stopped) {
      apiPost("/api/accounts/remote/cancel", { flowId: data.flowId }).catch(() => {});
      return;
    }
    state.flowId = data.flowId;
    state.width = data.width || state.width;
    state.height = data.height || state.height;
    setStatus(state, data.message || "请在下方完成登录");
    if (state.mode === "browser") startFramePump(state);
    pollPanel(state);
    pollStatus(state);
  } catch (err) {
    setStatus(state, err?.message || "无法启动登录会话", "failed");
    toast.error(err?.message || "无法启动登录会话");
  }
}

function renderShell(state) {
  return `<div class="native-login">
    <div class="native-login-tabs">
      <button type="button" class="tab ${state.mode === "form" ? "active" : ""}" data-nl-mode="form">扫码 / 表单登录</button>
      <button type="button" class="tab ${state.mode === "browser" ? "active" : ""}" data-nl-mode="browser">完整浏览器画面</button>
    </div>
    <div class="native-login-pane" data-nl-pane="form">
      <div class="native-login-body" data-nl-form>
        <div class="native-login-loading">正在解析登录页…</div>
      </div>
    </div>
    <div class="native-login-pane" data-nl-pane="browser" ${state.mode === "browser" ? "" : "hidden"}>
      <div class="remote-login-bar">
        <span class="remote-login-dot" aria-hidden="true"></span>
        <span class="remote-login-url" data-nl-url>正在连接服务器浏览器…</span>
        <button type="button" class="btn btn-sm" data-nl-reload-title="刷新">${icon("refresh", 13)}</button>
      </div>
      <div class="remote-login-screen" data-nl-screen tabindex="0" role="application" aria-label="登录窗口，可直接点击与输入">
        <div class="remote-login-placeholder" data-nl-placeholder>正在启动浏览器…</div>
        <img data-nl-image alt="" draggable="false" style="display:none">
      </div>
      <p class="remote-login-hint">画面在服务器上真实运行；可直接点击、输入中文（输入法上屏后自动发送）。</p>
    </div>
    <p class="native-login-status" data-nl-status>正在启动登录会话…</p>
    <div class="native-login-actions">
      <button type="button" class="btn btn-sm" data-nl-finish>${icon("check", 13)} 我已登录，提取凭据</button>
      <button type="button" class="btn btn-sm" data-nl-refresh-panel>${icon("refresh", 13)} 重新识别表单</button>
      <button type="button" class="btn btn-sm" data-nl-cancel>${icon("x", 13)} 取消</button>
    </div>
  </div>`;
}

/** 切换「原生表单 / 完整浏览器画面」两个 pane。 */
function switchPane(state, next) {
  const overlay = state.overlay;
  if (!overlay) return;
  const target = next === "browser" ? "browser" : "form";
  state.mode = target;
  overlay.querySelectorAll("[data-nl-mode]").forEach((other) => {
    other.classList.toggle("active", other.dataset.nlMode === target);
  });
  const formPane = overlay.querySelector("[data-nl-pane='form']");
  const browserPane = overlay.querySelector("[data-nl-pane='browser']");
  if (formPane) formPane.hidden = target !== "form";
  if (browserPane) browserPane.hidden = target !== "browser";
  if (target === "browser") startFramePump(state);
  else stopFramePump(state);
}

function wire(state) {
  const overlay = state.overlay;
  if (!overlay) return;

  overlay.querySelectorAll("[data-nl-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      switchPane(state, btn.dataset.nlMode === "browser" ? "browser" : "form");
    });
  });

  overlay.querySelector("[data-nl-refresh-panel]")?.addEventListener("click", () => {
    refreshPanel(state, { force: true });
  });
  // 风控挑战卡片上的按钮：手动切到画面（自动切换被用户切回来后还能再进）
  overlay.addEventListener("click", (event) => {
    if (event.target.closest("[data-nl-goto-browser]")) {
      switchPane(state, "browser");
    }
  });
  overlay.querySelector("[data-nl-reload-title]")?.addEventListener("click", () => {
    sendInput(state, { type: "reload" });
  });
  overlay.querySelector("[data-nl-finish]")?.addEventListener("click", async () => {
    if (!state.flowId) return;
    try {
      setStatus(state, "正在提取凭据…");
      const data = await apiPost("/api/accounts/remote/finish", { flowId: state.flowId });
      handleState(state, data);
    } catch (err) {
      setStatus(state, err?.message || "提取失败", "failed");
      toast.error(err?.message || "提取失败");
    }
  });
  overlay.querySelector("[data-nl-cancel]")?.addEventListener("click", () => {
    closeRemotePanel({ cancel: true });
  });

  wireBrowserPane(state);
}

/** 完整画面模式的鼠标/键盘转发（与 remote-login.js 弹窗同逻辑）。 */
function wireBrowserPane(state) {
  const overlay = state.overlay;
  const screen = overlay.querySelector("[data-nl-screen]");
  const image = overlay.querySelector("[data-nl-image]");
  if (!screen || !image) return;

  const toPage = (event) => {
    const rect = image.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = ((event.clientX - rect.left) / rect.width) * state.width;
    const y = ((event.clientY - rect.top) / rect.height) * state.height;
    if (x < 0 || y < 0 || x > state.width || y > state.height) return null;
    return { x: Math.round(x), y: Math.round(y) };
  };

  screen.addEventListener("click", (event) => {
    const point = toPage(event);
    if (!point) return;
    screen.focus();
    sendInput(state, { type: "click", ...point });
  });
  screen.addEventListener(
    "wheel",
    (event) => {
      const point = toPage(event);
      if (!point) return;
      event.preventDefault();
      sendInput(state, { type: "scroll", ...point, deltaY: event.deltaY });
    },
    { passive: false }
  );

  const PASS = new Set(["Enter", "Tab", "Backspace", "Escape", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]);
  screen.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (PASS.has(event.key)) {
      event.preventDefault();
      sendInput(state, { type: "key", key: event.key });
      return;
    }
    if (event.isComposing || event.key === "Process") return;
    if (event.key.length === 1) {
      event.preventDefault();
      sendInput(state, { type: "type", text: event.key });
    }
  });
  screen.addEventListener("compositionend", (event) => {
    const text = String(event.data || "");
    if (text) sendInput(state, { type: "type", text });
  });
  screen.addEventListener("paste", (event) => {
    const text = event.clipboardData?.getData("text") || "";
    if (!text) return;
    event.preventDefault();
    sendInput(state, { type: "type", text });
  });
}

// ── 原生表单 ────────────────────────────────────────────────────────────

/**
 * 渲染扫描结果。
 *
 * 二维码用 <img src="…/qr?flowId=…"> 会带上不出鉴权头，所以走 apiBlob +
 * objectURL（与画面帧同一套做法）。
 */
function renderForm(state, panel) {
  const holder = state.overlay?.querySelector("[data-nl-form]");
  if (!holder) return;

  const qr = panel?.qr || [];
  const fields = panel?.fields || [];
  const actions = panel?.actions || [];
  const challenge = panel?.challenge || null;
  const notices = panel?.notices || [];

  // 检测到风控挑战（滑块/图形验证码/punish 页）时，**自动切到完整浏览器画面**。
  //
  // 这类验证的存在意义就是「证明操作者是人」，算法层面绕不过去；把它原样
  // 交给用户是唯一诚实的做法。浏览器本来就跑在服务器上，用户在画面里拖的
  // 就是真滑块、填的就是真图形码，通过后页面自己继续走。
  if (challenge) {
    const label = challenge.kind === "slider"
      ? "需要拖动滑块验证"
      : challenge.kind === "punish"
        ? "触发了风控校验"
        : challenge.kind === "image"
          ? "需要填写图形验证码"
          : "需要人工验证";
    holder.innerHTML = `<div class="native-login-challenge">
      <div class="native-login-challenge-head">${icon("shield", 16)} <b>${esc(label)}</b></div>
      <p>这类验证必须由人来完成，已自动切到「完整浏览器画面」。请直接在下面的窗口里拖动滑块 / 填写验证码，完成后会自动继续。</p>
      ${challenge.hint ? `<p class="muted">页面提示：${esc(challenge.hint)}</p>` : ""}
      <button type="button" class="btn btn-primary" data-nl-goto-browser>${icon("external", 14)} 前往窗口操作</button>
    </div>`;
    // 自动切换只做一次，避免用户在「表单」页里手动切回来时被反复弹走
    if (!state.autoSwitchedForChallenge) {
      state.autoSwitchedForChallenge = true;
      switchPane(state, "browser");
    }
    return;
  }
  // 挑战解除后允许下次再触发自动切换
  state.autoSwitchedForChallenge = false;

  if (qr.length === 0 && fields.length === 0) {
    holder.innerHTML = `<div class="native-login-empty">
      <p>${icon("info", 14)} 还没有识别到可填写的登录控件。</p>
      <p class="muted">这个页面可能还没跳到登录表单，或控件在跨域 iframe 里。可以：</p>
      <ul class="auth-points">
        <li>等几秒后点「重新识别表单」</li>
        <li>切到「完整浏览器画面」自己操作</li>
      </ul>
    </div>`;
    return;
  }

  const qrBlock = qr.length
    ? `<div class="native-login-qr">
        <div class="native-login-qr-box">
          <img data-nl-qr alt="登录二维码" draggable="false">
          <div class="native-login-qr-hint">用手机扫码登录</div>
        </div>
        ${qr.length > 1 ? `<div class="native-login-qr-pick">${qr.map((q, i) => `<button type="button" class="btn btn-sm ${i === state.qrIndex ? "btn-primary" : ""}" data-nl-qr-pick="${i}">二维码 ${i + 1}</button>`).join("")}</div>` : ""}
      </div>`
    : "";

  const fieldBlock = fields.length
    ? `<div class="native-login-fields">${fields.map((field) => {
        const label = esc(field.label || "输入");
        const common = `data-nl-field="${field.idx}" data-nl-selector="${esc(field.selector)}" data-nl-frame="${Number(field.frameIndex) || 0}" data-nl-role="${esc(field.role)}"`;
        const input = field.role === "password"
          ? `<input type="password" autocomplete="current-password" ${common} placeholder="${label}">`
          : `<input type="text" inputmode="${field.role === "phone" ? "tel" : field.role === "code" ? "numeric" : "text"}"
              ${field.role === "phone" ? 'autocomplete="username"' : field.role === "code" ? 'autocomplete="one-time-code"' : 'autocomplete="off"'}
              ${field.maxlength ? `maxlength="${Number(field.maxlength)}"` : ""} ${common} placeholder="${label}">`;
        return `<div class="form-row"><label>${label}</label>${input}</div>`;
      }).join("")}</div>`
    : "";

  const actionBlock = actions.length
    ? `<div class="native-login-btns">${actions.map((action) => {
        const cls = action.kind === "submit" ? "btn btn-primary" : "btn";
        return `<button type="button" class="${cls}" data-nl-action="${action.idx}" data-nl-selector="${esc(action.selector)}" data-nl-frame="${Number(action.frameIndex) || 0}" data-nl-kind="${esc(action.kind)}" ${action.disabled ? "disabled" : ""}>${esc(action.text)}</button>`;
      }).join("")}</div>`
    : "";

  const noticeBlock = notices.length
    ? `<div class="native-login-notices">${notices.map((text) => `<p>${esc(text)}</p>`).join("")}</div>`
    : "";

  holder.innerHTML = `${qrBlock}${fieldBlock}${actionBlock}${noticeBlock}`;

  // 字段值：服务端扫到的现值回填（验证码框被页面自己填过时能看到）
  for (const field of fields) {
    const input = holder.querySelector(`[data-nl-field="${field.idx}"]`);
    if (input && field.value) input.value = field.value;
  }

  holder.querySelectorAll("[data-nl-qr-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.qrIndex = Number(btn.dataset.nlQrPick) || 0;
      state.qrFingerprint = "";
      renderForm(state, state.panel);
    });
  });

  // 输入：本地即时反馈，失焦或回车时写回页面
  holder.querySelectorAll("[data-nl-field]").forEach((input) => {
    const push = () => {
      const value = input.value;
      if (value === input.dataset.nlSent) return;
      input.dataset.nlSent = value;
      submitAction(state, { type: "fill", selector: input.dataset.nlSelector, frameIndex: Number(input.dataset.nlFrame) || 0, value }, { quiet: true });
    };
    input.addEventListener("change", push);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        push();
      }
    });
  });

  holder.querySelectorAll("[data-nl-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      submitAction(state, { type: "click", selector: btn.dataset.nlSelector, frameIndex: Number(btn.dataset.nlFrame) || 0 }, { refresh: true });
    });
  });

  loadQr(state);
}

/** 拉二维码图（objectURL）。同一二维码不重复拉。 */
function loadQr(state) {
  const img = state.overlay?.querySelector("[data-nl-qr]");
  const panel = state.panel;
  const target = panel?.qr?.[state.qrIndex];
  if (!img || !target) return;
  const fingerprint = `${state.flowId}:${target.selector}:${target.width}`;
  if (fingerprint === state.qrFingerprint && state.qrObjectUrl) return;
  state.qrFingerprint = fingerprint;
  apiBlob(`/api/accounts/remote/qr?flowId=${encodeURIComponent(state.flowId)}&index=${state.qrIndex}`)
    .then((blob) => {
      if (state.stopped) return;
      const next = URL.createObjectURL(blob);
      img.src = next;
      img.hidden = false;
      if (state.qrObjectUrl) URL.revokeObjectURL(state.qrObjectUrl);
      state.qrObjectUrl = next;
    })
    .catch(() => {
      img.hidden = true;
    });
}

/** 把操作写回页面；返回的面板是新扫描结果，直接重绘。 */
async function submitAction(state, action, { quiet = false, refresh = false } = {}) {
  if (!state.flowId || state.stopped) return;
  try {
    const data = await apiPost("/api/accounts/remote/act", { flowId: state.flowId, action });
    if (state.stopped) return;
    if (data?.panel) {
      state.panel = data.panel;
      renderForm(state, data.panel);
    }
    if (!quiet) setStatus(state, `已执行「${action.type === "fill" ? "填写" : data?.text || "点击"}」`);
    if (refresh) await refreshPanel(state, { force: true });
  } catch (err) {
    setStatus(state, err?.message || "操作失败", "failed");
    if (!quiet) toast.error(err?.message || "操作失败");
  }
}

/** 轮询面板：页面自己变化（切 Tab、弹层）时也能跟上。 */
function pollPanel(state) {
  if (state.stopped || !state.flowId) return;
  const tick = async () => {
    if (state.stopped || !state.flowId) return;
    await refreshPanel(state);
    if (!state.stopped) state.panelTimer = setTimeout(tick, PANEL_INTERVAL_MS);
  };
  state.panelTimer = setTimeout(tick, 600);
}

async function refreshPanel(state, { force = false } = {}) {
  if (!state.flowId || state.stopped) return;
  if (state.inflightPanel) return;
  state.inflightPanel = true;
  try {
    const panel = await apiGet(`/api/accounts/remote/panel?flowId=${encodeURIComponent(state.flowId)}`);
    if (state.stopped || !panel) return;
    const changed = panelSignature(panel) !== panelSignature(state.panel);
    state.panel = panel;
    // 只在结构变化时重绘：否则正在输入时会被刷掉光标
    if (changed || force) renderForm(state, panel);
  } catch (err) {
    if (err?.status === 404) {
      setStatus(state, "登录会话已过期，请重新发起", "failed");
      state.stopped = true;
    }
  } finally {
    state.inflightPanel = false;
  }
}

/** 结构指纹：忽略输入框现值，只在控件集合变化时重绘。 */
function panelSignature(panel) {
  if (!panel) return "";
  return JSON.stringify({
    qr: (panel.qr || []).map((item) => item.selector),
    fields: (panel.fields || []).map((item) => `${item.selector}:${item.label}`),
    actions: (panel.actions || []).map((item) => `${item.text}:${item.disabled ? 1 : 0}`),
    notices: panel.notices || [],
  });
}

// ── 完整画面 ────────────────────────────────────────────────────────────

function startFramePump(state) {
  if (state.frameTimer || state.stopped) return;
  const tick = async () => {
    if (state.stopped || state.mode !== "browser") {
      state.frameTimer = null;
      return;
    }
    if (!state.inflightFrame && state.flowId) {
      state.inflightFrame = true;
      try {
        const blob = await apiBlob(`/api/accounts/remote/frame?flowId=${encodeURIComponent(state.flowId)}`);
        if (!state.stopped && blob.size > 0) {
          const img = state.overlay?.querySelector("[data-nl-image]");
          const ph = state.overlay?.querySelector("[data-nl-placeholder]");
          if (img) {
            const next = URL.createObjectURL(blob);
            img.src = next;
            img.style.display = "block";
            if (ph) ph.style.display = "none";
            if (state.frameObjectUrl) URL.revokeObjectURL(state.frameObjectUrl);
            state.frameObjectUrl = next;
          }
        }
      } catch (err) {
        if (err?.status === 404) state.stopped = true;
      } finally {
        state.inflightFrame = false;
      }
    }
    if (!state.stopped && state.mode === "browser") state.frameTimer = setTimeout(tick, FRAME_INTERVAL_MS);
  };
  state.frameTimer = setTimeout(tick, 60);
}

function stopFramePump(state) {
  if (state.frameTimer) clearTimeout(state.frameTimer);
  state.frameTimer = null;
}

const inputFailures = new WeakMap();
function sendInput(state, event) {
  if (!state.flowId || state.stopped) return;
  apiPost("/api/accounts/remote/input", { flowId: state.flowId, event }).catch((err) => {
    const count = (inputFailures.get(state) || 0) + 1;
    inputFailures.set(state, count);
    if (count === 1) setStatus(state, err?.message || "输入没有送达，稍后重试", "warn");
  });
}

// ── 状态 ────────────────────────────────────────────────────────────────

function pollStatus(state) {
  if (state.stopped || !state.flowId) return;
  const tick = async () => {
    if (state.stopped || !state.flowId) return;
    try {
      const data = await apiGet(`/api/accounts/remote/status?flowId=${encodeURIComponent(state.flowId)}`);
      if (state.stopped) return;
      handleState(state, data);
      if (state.stopped) return;
    } catch (err) {
      if (err?.status === 404) {
        setStatus(state, "登录会话已过期，请重新发起", "failed");
        state.stopped = true;
        return;
      }
    }
    if (!state.stopped) state.statusTimer = setTimeout(tick, 1300);
  };
  state.statusTimer = setTimeout(tick, 900);
}

function handleState(state, data) {
  if (!data) return;
  const urlEl = state.overlay?.querySelector("[data-nl-url]");
  if (urlEl && data.url) {
    urlEl.textContent = data.url;
    urlEl.title = data.url;
  }
  if (data.status === "success") {
    setStatus(state, data.message || "登录成功，账号已入池", "success");
    state.stopped = true;
    // 成功退出：closeRemotePanel 不再回调 onClosed（那条路是「没登成功就关掉了」）
    state.finished = true;
    toast.success(`${state.label} 账号已加入账号池`);
    const done = state.onSuccess;
    setTimeout(() => {
      closeRemotePanel();
      if (done) done(data.account);
    }, 700);
    return;
  }
  if (data.status === "failed") {
    setStatus(state, data.message || "登录失败", "failed");
    state.stopped = true;
    return;
  }
  if (data.message && data.message !== state.lastMessage) {
    state.lastMessage = data.message;
    setStatus(state, data.message);
  }
}

function setStatus(state, message, tone = "") {
  const el = state.overlay?.querySelector("[data-nl-status]");
  if (!el) return;
  el.textContent = message || "";
  el.className = `native-login-status${tone ? ` is-${tone}` : ""}`;
}
