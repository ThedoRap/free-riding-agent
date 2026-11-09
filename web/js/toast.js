import { icon } from "./icons.js";

/**
 * toast.js — 右上角通知。textContent 渲染，天然防注入。
 */

let root = null;

function ensureRoot() {
  if (!root) root = document.getElementById("toast-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "toast-root";
    document.body.appendChild(root);
  }
  return root;
}

function show(kind, message) {
  const host = ensureRoot();
  const item = document.createElement("div");
  item.className = `toast toast-${kind}`;
  item.setAttribute("role", kind === "error" ? "alert" : "status");

  const iconEl = document.createElement("span");
  iconEl.className = "toast-icon";
  // info 用中立图标：它既不是成功也不是失败，用打勾会读成「操作成功」
  iconEl.innerHTML =
    kind === "error" ? icon("alert", 16) : kind === "info" ? icon("info", 16) : icon("check", 16);

  const text = document.createElement("span");
  text.className = "toast-text";
  text.textContent = String(message ?? "");

  item.append(iconEl, text);
  host.appendChild(item);
  setTimeout(() => {
    item.classList.add("toast-out");
    setTimeout(() => item.remove(), 280);
  }, 3400);
}

export const toast = {
  success(message) {
    show("success", message);
  },
  error(message) {
    show("error", message);
  },
  /** 中性提示：没有成功/失败之分，只是告诉用户「发生了什么」。 */
  info(message) {
    show("info", message);
  },
};
