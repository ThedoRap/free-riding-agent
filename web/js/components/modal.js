import { $, esc } from "../dom.js";
import { icon } from "../icons.js";

/**
 * modal.js — 弹层。支持标题、ESC、遮罩点击、叠层管理、防误关拖拽、焦点圈定、滚动锁定。
 */

// 弹层栈：允许弹层叠弹层（例：编辑 API Key 里再开「选择分组」）——
// 此前是单例，openModal 会先 closeModal 把父弹层整个关掉，导致
// 「取消全部模型 → 选分组 → 保存」流程里的编辑弹窗凭空消失。
const stack = [];

/** 打开弹层时锁住页面滚动，并补偿桌面端滚动条消失造成的宽度抖动。 */
function syncBodyLock() {
  if (typeof document === "undefined") return;
  if (stack.length > 0) {
    if (!document.body.classList.contains("modal-open")) {
      const gap = Math.max(0, window.innerWidth - document.documentElement.clientWidth);
      document.documentElement.style.setProperty("--modal-scrollbar-gap", `${gap}px`);
      document.body.classList.add("modal-open");
    }
  } else {
    document.body.classList.remove("modal-open");
    document.documentElement.style.removeProperty("--modal-scrollbar-gap");
  }
}

/** 同步多层弹层的前后景深、z-index 与 inert 隔离。 */
function syncStackVisuals() {
  for (let i = 0; i < stack.length; i += 1) {
    const item = stack[i];
    const isTop = i === stack.length - 1;
    item.overlay.style.zIndex = String(510 + i * 10);
    item.overlay.classList.toggle("is-nested", i > 0);
    item.overlay.classList.toggle("is-under-stack", !isTop);
    try {
      if (isTop) {
        item.overlay.removeAttribute("inert");
        item.overlay.removeAttribute("aria-hidden");
      } else {
        item.overlay.setAttribute("inert", "");
        item.overlay.setAttribute("aria-hidden", "true");
      }
    } catch { /* 老浏览器不认 inert，无碍 */ }
  }
}

/**
 * @param {string} html 弹层正文
 * @param {object} [opts]
 * @param {string} [opts.title]
 * @param {string} [opts.subtitle]
 * @param {"sm"|"md"|"lg"|"auth"|"auth-1"|"auth-2"|"auth-3"|"auth-4"} [opts.size="md"]
 *   `auth-N` = 登录卡档位带卡数（N 由 authModalHtml 的 data-cards 决定），
 *   开层即终值宽度、不做首帧过渡；纯 "auth" 等价 "auth-1"。
 *   尺寸档位。此前所有弹层都吃 CSS 默认的 560px：
 *     · 登录弹层（渠道 tabs + 登录卡 + 导入卡双列）明显偏窄，桌面端两侧留白；
 *     · 「添加账号」渠道列表 20 多个渠道挤在 560px 里变成很长的一列。
 *   sm=560 / md=800 / lg=1240 / auth=按内容自适应。
 * @param {Function} [opts.onClose]
 * @param {Function|null} [opts.onBack]
 *   传了就渲染「返回」按钮（标题左侧 ←），点它调用本回调、**不关闭弹层**。
 *   用途：一级 → 二级视图（渠道目录 → 该渠道登录卡）需要回到一级，
 *   而不是只能关掉重开（用户报「选择某个渠道后不能返回」）。
 * @param {boolean} [opts.dismissable=true]
 *   false → 点遮罩、按 Esc **都不再关闭**（× 按钮仍可用）。
 *   用途：一次性内容的弹层（新建/重置后的 API Key 明文）。
 *   这些弹层关掉就再也看不到明文了，「点到遮罩外侧」这种手势不该有销毁性。
 * @param {Function|null} [opts.onSubmit]
 *   传了就在弹层内监听回车（焦点在 input 上时，textarea 除外）并调用它。
 *   用途：弹层里只有一个输入框的短表单（备注名、网关 Key），
 *   用户敲完回车是自然预期，不该逼人去挪鼠标点按钮。
 */
export function openModal(html, {
  title = "", subtitle = "", onClose, size = "md", onBack = null,
  dismissable = true, onSubmit = null,
} = {}) {
  /**
   * 回车提交的处理函数。
   * ★ 存在 `submitHandler` 这个间接层（而不是直接用 opts.onSubmit）的原因：
   *   调用方常常要**先**拿到 modal 才能写保存逻辑（保存函数里要读写
   *   modal.overlay 的输入框），而 openModal 已经在构造时返回。
   *   所以返回值多给一个 `onSubmit(fn)`：开层之后再挂，等价于构造时传。
   *   两种写法都能用，内部只有一份实现。
   */
  let submitHandler = onSubmit;
  const root = document.getElementById("modal-root");
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  /**
   * 记住「打开前焦点在哪」，关闭时还回去。
   */
  const opener = document.activeElement;
  const sizeMatch = /^(auth)-([1-4])$/.exec(String(size || ""));
  const sizeClass = sizeMatch
    ? " modal--auth"
    : (size && size !== "md" ? ` modal--${size}` : " modal--md");
  const sizeAttrs = sizeMatch ? ` data-cards="${sizeMatch[2]}"` : "";
  const safeTitle = esc(title || "");
  const safeSub = esc(subtitle || "");
  overlay.innerHTML = `
    <div class="modal${sizeClass}"${sizeAttrs} role="dialog" aria-modal="true" aria-label="${esc(title || "对话框")}">
      <div class="modal-header">
        <div class="modal-header__text">
          <div class="modal-title">${onBack ? `<button type="button" class="modal-back" data-act="back" aria-label="返回上一级">${icon("arrowLeft", 16)}</button>` : ""}${safeTitle}</div>
          ${subtitle ? `<div class="modal-sub">${safeSub}</div>` : ""}
        </div>
        <button type="button" class="modal-close" data-act="close" aria-label="关闭">${icon("x", 16)}</button>
      </div>
      <div class="modal-body">${html}</div>
    </div>`;
  root.appendChild(overlay);

  const shellEl = overlay.querySelector(".modal");
  const bodyEl = overlay.querySelector(".modal-body");
  const updateBodyScrollState = () => {
    if (!shellEl || !bodyEl) return;
    shellEl.classList.toggle("is-body-scrolled", bodyEl.scrollTop > 2);
    shellEl.classList.toggle("has-scroll-bottom", bodyEl.scrollTop + bodyEl.clientHeight < bodyEl.scrollHeight - 2);
  };
  bodyEl?.addEventListener("scroll", updateBodyScrollState, { passive: true });
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(updateBodyScrollState);

  /**
   * 修改标题/副标题（一级 → 二级视图时用）。
   *
   * ★ 为什么需要：进到某个渠道的登录卡后，标题还写着「选择一个渠道」，
   *   用户不知道自己在配哪个渠道（这是「回不去」缺陷的一部分观感）。
   */
  const setHeading = (nextTitle, nextSubtitle = "") => {
    const t = overlay.querySelector(".modal-title");
    const s = overlay.querySelector(".modal-sub");
    if (t) {
      // 保留可能存在的返回按钮（它是 .modal-title 的第一个子节点）
      const back = t.querySelector("[data-act='back']");
      t.innerHTML = "";
      if (back) t.appendChild(back);
      t.appendChild(document.createTextNode(nextTitle || ""));
    }
    if (s) {
      if (nextSubtitle) { s.textContent = nextSubtitle; s.hidden = false; }
      else { s.textContent = ""; s.hidden = true; }
    }
    const shell = overlay.querySelector(".modal");
    if (shell && nextTitle) shell.setAttribute("aria-label", nextTitle);
  };

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    /**
     * ★ 退出动效（2026-11-24）：原来是 overlay.remove() 直接消失 —— 弹窗「啪」地
     *   没了，和进入时的淡入不对称。现在播一个 160ms 的退场（缩小 + 淡出）再移除。
     *
     * ── 顺序很重要：先「逻辑关闭」，再「视觉退场」
     *   ① 立刻从栈里摘掉：否则 160ms 内新开的弹层会被旧层压在下面
     *      （栈顶判定决定谁接 Esc/Tab）；
     *   ② 立刻解绑键盘：退场中的弹层不该再响应 Esc（否则连按两次会关掉下一层）；
     *   ③ 立刻 `inert` + 去掉 aria-modal：屏幕阅读器不该再把一个正在消失的层
     *      当成模态；键盘焦点也不会再落进去；
     *   ④ onClose 立刻调：调用方的清理（撤重登标记、abort 轮询）不该等动画；
     *   ⑤ 动画结束后 remove。动画被打断（切页 closeAllModals）时由
     *      animationend 兜底，另有 240ms 定时器保底 —— 两条路都调 remove，
     *      Element.remove() 幂等，不会出错。
     *
     * ── 为什么用 CSS 动画而不是 Web Animations API
     *   `prefers-reduced-motion` 的处理留在 CSS 里（那里统一把时长归零），
     *   JS 这边不需要知道用户偏好 —— 归零后 animationend 仍会触发。
     */
    const idx = stack.indexOf(entry);
    if (idx >= 0) stack.splice(idx, 1);
    syncStackVisuals();
    syncBodyLock();
    document.removeEventListener("keydown", keyHandler);
    overlay.classList.add("is-closing");
    try {
      overlay.setAttribute("inert", "");
      const shell = overlay.querySelector(".modal");
      shell?.removeAttribute("aria-modal");
    } catch { /* 老浏览器不认 inert，无碍 */ }
    if (onClose) onClose();
    const remove = () => {
      overlay.remove();
      /**
       * 焦点还給触发元素 —— 必须在 overlay 移除**之后**（它还在时内部元素仍是候选）。
       * ★ 三个「不还」的条件，缺一个就会把焦点塞进看不见的地方：
       *   · opener 不是真元素（打开时焦点在 body 上，比如页面加载后自动弹出的登录框）
       *   · opener 已不在文档里（它所在的行被重绘了）
       *   · opener 在一个 inert 的祖先里（叠层场景：它是**父弹窗**里的按钮，
       *     而父弹窗此刻也在关闭）—— 这时还回去等于把焦点丢进一个正在消失的层
       */
      const canRestore = opener && opener !== document.body && typeof opener.isConnected === "boolean"
        && opener.isConnected && !opener.closest("[inert]");
      if (canRestore) {
        try { opener.focus({ preventScroll: true }); } catch { /* 不可聚焦的元素 */ }
      }
    };
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) { remove(); return; }
    const timer = setTimeout(remove, 240);
    /**
     * 只认 overlay 自己那一帧的 animationend。
     * ★ 不能用 `{ once: true }`：退场时 overlay 与子元素 .modal 各播一段 160ms 动画，
     *   谁先结束不确定 —— 子元素先到的话 once 被它消耗，overlay 自己那次就没人接，
     *   只剩 240ms 定时器兜底。改成命中后手动 removeEventListener。
     */
    const onEnd = (event) => {
      if (event.target !== overlay) return;
      overlay.removeEventListener("animationend", onEnd);
      clearTimeout(timer);
      remove();
    };
    overlay.addEventListener("animationend", onEnd);
  };
  const entry = { overlay, close };
  const keyHandler = (event) => {
    /**
     * ★ 2026-11-21：只响应栈顶弹层。
     *
     * ── 修的是什么
     *   每个 openModal 都在 document 上挂自己的 keyHandler，而事件会广播给
     *   **所有**监听器 —— 于是叠两层时按一次 Esc，两层同时 close()。
     *   实测场景：Key 管理 → 编辑 API Key → 点「选择分组」叠开第二层
     *   → 按 Esc 想退回编辑层 → 两层一起关，改了一半的名称/分组全丢。
     *   closeModal() 本来就有栈顶语义，keydown 这条路径漏了。
     *
     * ── 为什么判 stack 末位而不是「overlay 是最上面的 DOM 节点」
     *   stack 就是关闭顺序的唯一真相（closeModal 也用同一个），
     *   两处口径一致才不会出现「Esc 关的层和 closeModal 关的层不是同一层」。
     */
    if (stack[stack.length - 1] !== entry) return;
    if (event.key === "Escape") {
      // dismissable:false 时 Esc 不生效 —— 一次性内容不能被顺手关掉
      if (!dismissable) return;
      event.preventDefault();
      close();
      return;
    }
    if (event.key === "Enter" && submitHandler) {
      /**
       * 回车提交。
       * 排除 textarea（用户在写多行文本，回车是换行）与 button
       * （焦点在按钮上时回车应当触发那个按钮，由浏览器原生处理）。
       */
      const tag = event.target?.tagName;
      if (tag === "TEXTAREA" || tag === "BUTTON") return;
      event.preventDefault();
      submitHandler(event);
      return;
    }
    if (event.key === "Tab") {
      const candidates = [...overlay.querySelectorAll("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex='-1'])")]
        .filter((el) => {
          if (el.hidden || el.closest("[hidden]") || el.tabIndex === -1) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
      if (candidates.length === 0) return;
      const first = candidates[0];
      const last = candidates[candidates.length - 1];
      if (!overlay.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  };
  document.addEventListener("keydown", keyHandler);
  // 防拖拽选字误关：只有 pointerdown 与 click 都落在遮罩本体上才关闭
  let pointerDownOnOverlay = false;
  overlay.addEventListener("pointerdown", (event) => {
    pointerDownOnOverlay = event.target === overlay;
  });
  overlay.addEventListener("click", (event) => {
    const downOnOverlay = pointerDownOnOverlay;
    pointerDownOnOverlay = false;
    // 返回：只调回调，不关闭弹层（由调用方决定换回什么内容）
    if (event.target.closest("[data-act='back']")) {
      onBack?.();
      return;
    }
    if (event.target === overlay) {
      if (dismissable && downOnOverlay) close();
      return;
    }
    if (event.target.closest("[data-act='close']")) close();
  });

  stack.push(entry);
  syncStackVisuals();
  syncBodyLock();
  /**
   * 初始焦点（2026-11-24 重写落点顺序）。
   *
   * ── 原来的问题
   *   兜底是 `.modal-close`（右上角 ×）。「添加账号」弹窗没有任何 data-autofocus，
   *   于是 33 个渠道里用户想选一个，**焦点却在 × 上** —— 键盘用户按回车 = 关掉弹窗。
   *   截图实测确认（a11y 快照：`button "关闭" focused`）。
   *   「默认动作是关闭」对一个选择型弹窗是反的：用户打开它是为了选东西。
   *
   * ── 现在的顺序（从「最可能是用户意图」到「兜底」）
   *   ① [data-autofocus]           —— 调用方显式指定，最高优先
   *   ② 主操作按钮（.btn--primary）—— 表单的「保存/确定」、渠道目录里没有也正常
   *   ③ 搜索框（type=search）      —— 有检索就先让用户打字
   *   ④ 正文里第一个可交互控件     —— 渠道目录 → 第一个渠道；表单 → 第一个输入框
   *   ⑤ × 关闭按钮                 —— 确实没别的可聚焦时才落到这里
   *
   * ── 为什么 ② 排在 ③ 前面
   *   主按钮存在时说明「有一个明确的默认动作」（danger 确认框已把焦点改到取消，
   *   见 confirmModal；普通确认框就是要回车=确定）。搜索框是「辅助手段」。
   *
   * ── dismissable:false 的特殊性
   *   一次性明文 Key 的弹层不能让回车=关闭，所以它**跳过 ⑤**，只在正文里找。
   */
  const bodyScope = ".modal-body ";
  const autoFocus = pickInitialFocus(overlay, { allowClose: dismissable });
  if (autoFocus) {
    // preventScroll：刚打开就把页面滚到弹窗某个控件上，会让背后的布局跳一下
    try { autoFocus.focus({ preventScroll: true }); } catch { autoFocus.focus(); }
  }
  /**
   * onSubmit(fn)：开层之后再挂回车提交。
   * 见函数开头 submitHandler 的注释 —— 调用方常要先用返回的 modal 读输入框，
   * 才能写出保存函数，所以需要一个「后挂」入口。
   * 传 null 可解除（例如进入一个不该回车提交的二级视图）。
   */
  const submit = (fn) => { submitHandler = typeof fn === "function" ? fn : null; };
  return { overlay, close, setHeading, onSubmit: submit };
}

/** 关闭最上层弹层；栈空时兜底清空容器。 */
export function closeModal() {
  const top = stack[stack.length - 1];
  if (top) {
    top.close();
    return;
  }
  const root = document.getElementById("modal-root");
  if (root) root.innerHTML = "";
}

/**
 * 关掉所有弹层（路由切换时调用，2026-11-21）。
 *
 * ── 修的是什么（审查实测的「僵尸弹层」）
 *   `#modal-root` 在 index.html 里位于 `#view` **之外**，跨页存活。
 *   而 `router.navigate()` 只 destroy 页面、不清弹层栈 → 打开弹层后按浏览器
 *   后退/点侧边栏，页面切走了，**弹层还浮在新页面上**。
 *   更糟的是页面 destroy 时 abort 了 bindAbort，弹层里绑在该 signal 上的
 *   「保存/取消」监听一起失效 —— 编辑备注名的弹层就只剩 × 能关。
 *   重登弹层还挂着未发的 /relogin/cancel。
 *
 * ── 为什么从栈顶往下逐个 close（而不是直接清 innerHTML）
 *   每个 close() 都会走自己的 onClose（撤销重登标记、detach 登录接线、
 *   解绑登录轮询…）。直接清 DOM 会跳过这些清理，把「僵尸」变成「幽灵状态」。
 */
export function closeAllModals() {
  // 从栈顶往下关：close() 内部会 splice 自己的 entry，所以每轮都重取栈顶
  let guard = 0;
  while (stack.length > 0 && guard < 20) {
    stack[stack.length - 1].close();
    guard += 1;
  }
  const root = document.getElementById("modal-root");
  if (root && root.childElementCount > 0) root.innerHTML = "";
}

/**
 * 确认弹层（不使用 window.confirm）。
 *
 * ★ 2026-11-21：danger 时默认焦点落在**取消**上。
 *   原来一律 autoFocus 到确认按钮（data-autofocus 写死在 ok 上），
 *   而删除类确认框的确认按钮就是红色「删除」——键盘用户习惯性按回车
 *   会直接把账号/分组/Key 删掉。危险操作的默认动作必须是「不执行」。
 */
export function confirmModal({ title, message, confirmText = "确认", danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    let modal = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      modal?.close();
      resolve(value);
    };
    modal = openModal(
      `<p class="modal-message">${esc(message)}</p>
       <div class="modal-actions">
         <button type="button" class="btn btn--md btn--ghost" data-act="cancel"${danger ? " data-autofocus" : ""}>取消</button>
         <button type="button" class="btn btn--md ${danger ? "btn--danger" : "btn--primary"}" data-act="ok"${danger ? "" : " data-autofocus"}>${esc(confirmText)}</button>
       </div>`,
      { title, size: "sm", onClose: () => finish(false) }
    );
    modal.overlay.addEventListener("click", (event) => {
      const act = event.target.closest("[data-act]")?.dataset.act;
      if (act === "ok") finish(true);
      if (act === "cancel") finish(false);
    });
  });
}

/**
 * 在一个容器里挑「初始焦点应该落在哪」（2026-11-24）。
 *
 * ── 落点顺序（从「最可能是用户意图」到「兜底」）
 *   ① [data-autofocus]            —— 调用方显式指定，最高优先
 *   ② 主操作按钮（.btn--primary） —— 有明确默认动作时就落它
 *      （danger 确认框已把 autofocus 放到「取消」上，由 ① 命中，不会落到红按钮）
 *   ③ 搜索框（type=search）       —— 有检索就先让用户打字
 *   ④ 第一个可交互控件            —— 渠道目录 → 第一个渠道；表单 → 第一个输入框
 *   ⑤ × 关闭按钮                  —— 确实没别的可聚焦时才落到这里
 *
 * ── 为什么 ② 排在 ③ 前面
 *   主按钮存在说明「有一个明确的默认动作」；搜索框是辅助手段。
 *
 * ── allowClose=false（dismissable:false 的弹层）
 *   一次性明文 Key 的弹层不能让回车=关闭，所以跳过 ⑤，只在容器里找。
 *
 * ★ 单一来源：openModal 的初始焦点、auth-modal-wire 换视图后的焦点、
 *   以及任何「内容整体替换后要重新落焦」的场景，都调这一个函数。
 *   两处各写一套选择器必然漂移（本仓已经为「同一个显示两份算法」返工过多次）。
 *
 * ── 原来的问题（为什么要有这条顺序）
 *   兜底曾是 `.modal-close`。「添加账号」弹窗没有任何 data-autofocus，于是
 *   33 个渠道里用户想选一个，**焦点却在 × 上** —— 键盘用户按回车 = 关掉弹窗
 *   （a11y 快照实测：`button "关闭" focused`）。
 *
 * ── 为什么每一级都要「可聚焦」判定（2026-11-24 实测）
 *   第一版命中了标题左侧的「返回」按钮 —— 它在 DOM 里排最前、不是 .modal-close。
 *   但目录态下它是 hidden 的：**隐藏元素不能持焦**，focus() 瞬间又被 blur
 *   （事件日志：`focus→back@229` / `blur←back@229`），焦点最终掉回 <body>。
 *   所以不能只「选中」，得选「选中且此刻真的能聚焦的」：非 disabled、非 hidden、
 *   有尺寸。`.modal-back` 是导航（且在二级才有意义），直接排除在候选之外。
 */
export function pickInitialFocus(container, { allowClose = true } = {}) {
  if (!container) return null;
  /** 此刻真的能持焦：未被 disabled/hidden、渲染出来有尺寸。 */
  const focusable = (el) => {
    if (!el || el.disabled || el.hidden || el.closest("[hidden]")) return false;
    if (el.classList.contains("modal-back") || el.classList.contains("modal-close")) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const first = (sel) => [...container.querySelectorAll(sel)].find(focusable) || null;
  const byPriority =
    first("[data-autofocus]")
    || first(".btn--primary")
    || first('input[type="search"]')
    || first('button, input, select, textarea, a[href]');
  if (byPriority) return byPriority;
  return allowClose ? (container.querySelector(".modal-close") || null) : null;
}

/** 聚焦到容器里的初始落点。preventScroll：别让背后的页面为焦点滚动而跳动。 */
export function focusFirstIn(container, opts) {
  const el = pickInitialFocus(container, opts);
  if (!el) return null;
  try { el.focus({ preventScroll: true }); } catch { el.focus(); }
  return el;
}
