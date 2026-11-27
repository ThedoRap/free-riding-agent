import { icon } from "./icons.js";

/**
 * toast.js — 右上角通知。textContent 渲染，天然防注入。
 *
 * ★ 2026-11-23：三条体验补丁。
 *   ① **同文去重**：轮询 / 自动刷新失败时同一个错误每 15 秒弹一次，
 *      几轮之后右上角堆满三行一模一样的字，把真正的其它通知挤下去。
 *      现在相同的 kind + 文案在存活期内只保留一条（重复触发只重置倒计时）。
 *   ② **堆叠上限**：最多同时 4 条，超出的从最旧的开始退场。
 *      原来是无限追加 —— 批量操作里逐项失败能堆到几十条，盖住整个右半屏。
 *   ③ **按时长自适应**：短提示 3.4s，长文案按字数延长（上限 8s）。
 *      原来一律 3400ms，带 HTTP 报文的长错误还没读完就消失了。
 */

let root = null;

/** 正在显示的通知（按插入顺序），用于去重与上限淘汰 */
const live = [];
const MAX_TOASTS = 4;

function ensureRoot() {
  if (!root) root = document.getElementById("toast-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "toast-root";
    document.body.appendChild(root);
  }
  return root;
}

/** 文案越长停留越久（3.4s 起，最多 8s）。 */
function durationFor(message) {
  const len = String(message ?? "").length;
  if (len <= 24) return 3400;
  return Math.min(8000, 3400 + (len - 24) * 60);
}

/** 让某条通知退场（幂等：已标记过退场的直接返回）。 */
function dismiss(item) {
  if (!item || item.dataset.leaving === "1") return;
  item.dataset.leaving = "1";
  const idx = live.indexOf(item);
  if (idx >= 0) live.splice(idx, 1);
  item.classList.add("toast-out");
  setTimeout(() => item.remove(), 280);
}

function show(kind, message) {
  const text0 = String(message ?? "");
  const host = ensureRoot();

  // ① 同文去重：相同 kind + 文案已在屏上 → 重置它的倒计时，不新增一条
  const dup = live.find((el) => el.dataset.kind === kind && el.dataset.text === text0);
  if (dup) {
    clearTimeout(Number(dup.dataset.timer));
    const t = setTimeout(() => dismiss(dup), durationFor(text0));
    dup.dataset.timer = String(t);
    return;
  }

  const item = document.createElement("div");
  item.className = `toast toast-${kind}`;
  item.setAttribute("role", kind === "error" ? "alert" : "status");
  item.setAttribute("title", "点击关闭");
  item.dataset.kind = kind;
  item.dataset.text = text0;

  const iconEl = document.createElement("span");
  iconEl.className = "toast-icon";
  // info 用中立图标：它既不是成功也不是失败，用打勾会读成「操作成功」
  iconEl.innerHTML =
    kind === "error" ? icon("alert", 16) : kind === "info" ? icon("info", 16) : icon("check", 16);

  const text = document.createElement("span");
  text.className = "toast-text";
  text.textContent = text0;

  item.append(iconEl, text);
  host.appendChild(item);
  live.push(item);

  // ② 堆叠上限：超出后从最旧的开始退场
  while (live.length > MAX_TOASTS) dismiss(live[0]);

  // ③ 自适应停留时长；悬停暂停、点击立即关闭
  const scheduleHide = () => {
    clearTimeout(Number(item.dataset.timer));
    const timer = setTimeout(() => dismiss(item), durationFor(text0));
    item.dataset.timer = String(timer);
  };
  item.addEventListener("mouseenter", () => clearTimeout(Number(item.dataset.timer)));
  item.addEventListener("mouseleave", scheduleHide);
  item.addEventListener("click", () => {
    clearTimeout(Number(item.dataset.timer));
    dismiss(item);
  });
  scheduleHide();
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
