/**
 * dom.js — HTML 转义、选择器、事件委托、复制与安全打开链接。
 * 所有动态插值必须经 esc()（XSS 防线）。
 */

export function esc(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function $(sel, root = document) {
  return root.querySelector(sel);
}

export function $$(sel, root = document) {
  return Array.from(root.querySelectorAll(sel));
}

const listenerBooks = new WeakMap();

/** 事件委托：on(container, "click", "[data-action]", handler, { signal }) */
export function on(container, type, selector, handler, options = {}) {
  if (!container) return () => {};
  const key = `${type}::${selector}::${handler.toString()}`;
  let book = listenerBooks.get(container);
  if (!book) {
    book = new Map();
    listenerBooks.set(container, book);
  }
  const previous = book.get(key);
  if (previous) container.removeEventListener(type, previous.listener, previous.options);
  const listener = (event) => {
    const target = event.target.closest(selector);
    if (target && container.contains(target)) handler(event, target);
  };
  // options.signal：页面级 AbortController。页面容器 DOM 常被复用（如 #view），
  // 同一处理函数重复注册时先移除旧监听，避免每进出一次页面就多叠一层。
  container.addEventListener(type, listener, options);
  book.set(key, { listener, options });
  return () => {
    container.removeEventListener(type, listener, options);
    if (book.get(key)?.listener === listener) book.delete(key);
  };
}

/** 仅允许 https: 链接在新窗口打开（deployUrl / authUrl 等外部数据）。 */
export function safeOpenUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return false;
    window.open(u.toString(), "_blank", "noopener,noreferrer");
    return true;
  } catch {
    return false;
  }
}

export async function copyText(text) {
  const value = String(text ?? "");
  if (!value) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // fall through to legacy path
  }
  try {
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

const copiedStates = new WeakMap();

/** 复制成功后的短暂视觉确认反馈，并在结束后恢复图标与状态类。 */
export function flashCopied(el, { durationMs = 1400 } = {}) {
  if (!el || typeof el.classList === "undefined") return;
  const prev = copiedStates.get(el);
  if (prev?.timer) clearTimeout(prev.timer);
  const iconOnly = el.textContent.trim() === "" && Boolean(el.querySelector("svg"));
  const origHtml = prev?.origHtml ?? (iconOnly ? el.innerHTML : null);
  el.classList.add("is-copied");
  if (iconOnly && origHtml !== null) {
    el.innerHTML = '<svg class="icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m20 6-11 11-5-5"/></svg>';
  }
  const timer = setTimeout(() => {
    el.classList.remove("is-copied");
    if (iconOnly && origHtml !== null && el.isConnected) el.innerHTML = origHtml;
    copiedStates.delete(el);
  }, durationMs);
  copiedStates.set(el, { timer, origHtml });
}
