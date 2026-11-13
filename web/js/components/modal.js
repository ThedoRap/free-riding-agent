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
 */
export function openModal(html, { title = "", subtitle = "", onClose, size = "md" } = {}) {
  const root = document.getElementById("modal-root");
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  // 尺寸档位挂在 .modal 上，靠 .modal--* 覆盖默认 width
  const sizeClass = size && size !== "md" ? ` modal--${size}` : " modal--md";
  overlay.innerHTML = `
    <div class="modal${sizeClass}" role="dialog" aria-modal="true" aria-label="${title || "对话框"}">
      <div class="modal-header">
        <div>
          <div class="modal-title">${title || ""}</div>
          ${subtitle ? `<div class="modal-sub">${subtitle}</div>` : ""}
        </div>
        <button type="button" class="modal-close" data-act="close" aria-label="关闭">${icon("x", 16)}</button>
      </div>
      <div class="modal-body">${html}</div>
    </div>`;
  root.appendChild(overlay);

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
    if (event.key === "Escape") {
      event.preventDefault();
      close();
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
    if (event.target === overlay) close();
    if (event.target.closest("[data-act='close']")) close();
  });

  stack.push(entry);
  const autoFocus = overlay.querySelector("[data-autofocus]") || overlay.querySelector(".modal-close");
  if (autoFocus) autoFocus.focus();
  return { overlay, close };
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

/** 确认弹层（不使用 window.confirm）。 */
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
         <button type="button" class="btn" data-act="cancel">取消</button>
         <button type="button" class="btn ${danger ? "btn-danger" : "btn-primary"}" data-act="ok" data-autofocus>${confirmText}</button>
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
