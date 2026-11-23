import { $ } from "../dom.js";
import { icon } from "../icons.js";

/**
 * modal.js — 弹层。支持标题、ESC、遮罩点击、焦点圈定。
 */

// 弹层栈：允许弹层叠弹层（例：编辑 API Key 里再开「选择分组」）——
// 此前是单例，openModal 会先 closeModal 把父弹层整个关掉，导致
// 「取消全部模型 → 选分组 → 保存」流程里的编辑弹窗凭空消失。
const stack = [];

/**
 * @param {string} html 弹层正文
 * @param {object} [opts]
 * @param {string} [opts.title]
 * @param {string} [opts.subtitle]
 * @param {"sm"|"md"|"lg"|"auth"} [opts.size="md"]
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
  let submitHandler = onSubmit;  const root = document.getElementById("modal-root");
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  // 尺寸档位挂在 .modal 上，靠 .modal--* 覆盖默认 width
  const sizeClass = size && size !== "md" ? ` modal--${size}` : " modal--md";
  overlay.innerHTML = `
    <div class="modal${sizeClass}" role="dialog" aria-modal="true" aria-label="${title || "对话框"}">
      <div class="modal-header">
        <div class="modal-header__text">
          <div class="modal-title">${onBack ? `<button type="button" class="modal-back" data-act="back" aria-label="返回上一级">${icon("arrowLeft", 16)}</button>` : ""}${title || ""}</div>
          ${subtitle ? `<div class="modal-sub">${subtitle}</div>` : ""}
        </div>
        <button type="button" class="modal-close" data-act="close" aria-label="关闭">${icon("x", 16)}</button>
      </div>
      <div class="modal-body">${html}</div>
    </div>`;
  root.appendChild(overlay);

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
    const idx = stack.indexOf(entry);
    if (idx >= 0) stack.splice(idx, 1);
    overlay.remove();
    document.removeEventListener("keydown", keyHandler);
    if (onClose) onClose();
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
      const focusables = overlay.querySelectorAll("button:not(:disabled), input, select, textarea, a[href]");
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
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
  overlay.addEventListener("click", (event) => {
    // 返回：只调回调，不关闭弹层（由调用方决定换回什么内容）
    if (event.target.closest("[data-act='back']")) {
      onBack?.();
      return;
    }
    if (event.target === overlay) {
      /**
       * 点遮罩关闭 —— dismissable:false 时禁用。
       * ★ 只屏蔽「遮罩」这一条路径；× 与调用方的 close() 仍可用。
       *   否则一次性明文 Key 弹层被误点时彻底丢失。
       */
      if (dismissable) close();
      return;
    }
    if (event.target.closest("[data-act='close']")) close();
  });

  stack.push(entry);
  /**
   * 初始焦点。
   * dismissable:false 的弹层**不把焦点放 × 上** —— 用户敲回车会直接关掉
   * 一次性明文 Key。优先 [data-autofocus]（通常是「复制」），其次首个按钮。
   */
  const autoFocus = overlay.querySelector("[data-autofocus]")
    || (dismissable ? overlay.querySelector(".modal-close") : overlay.querySelector(".modal-body button, .modal-body input"));
  if (autoFocus) autoFocus.focus();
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
    const finish = (value) => {
      if (settled) return;
      settled = true;
      closeModal();
      resolve(value);
    };
    const modal = openModal(
      `<p class="modal-message">${message}</p>
       <div class="modal-actions">
         <button type="button" class="btn" data-act="cancel"${danger ? " data-autofocus" : ""}>取消</button>
         <button type="button" class="btn ${danger ? "btn-danger" : "btn-primary"}" data-act="ok"${danger ? "" : " data-autofocus"}>${confirmText}</button>
       </div>`,
      { title, onClose: () => finish(false) }
    );
    modal.overlay.addEventListener("click", (event) => {
      const act = event.target.closest("[data-act]")?.dataset.act;
      if (act === "ok") finish(true);
      if (act === "cancel") finish(false);
    });
  });
}
