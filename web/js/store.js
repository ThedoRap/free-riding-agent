/**
 * store.js — 页面状态容器（闭包实现，无框架）。
 */

export function createStore(initial = {}) {
  let state = { ...initial };
  const subscribers = new Set();

  function get() {
    return state;
  }

  /** 浅合并 patch 并通知订阅者 */
  function set(patch) {
    state = { ...state, ...patch };
    subscribers.forEach((fn) => {
      try {
        fn(state);
      } catch (err) {
        // 不静默吞掉：订阅者就是页面的渲染函数，它抛错意味着这一页白屏或
        // 永远停在骨架屏。「分组管理打不开」就是这类渲染期 ReferenceError
        // 被吞掉后完全无迹可循的后果 —— 只能靠人肉读代码猜。
        reportRenderError(err);
      }
    });
  }

  /** 渲染失败上报：控制台留证 + 派发事件（由 main.js 显示可关闭的提示条）。 */
  function reportRenderError(err) {
    try {
      console.error("[render]", err);
    } catch {
      // 控制台不可用
    }
    try {
      if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
        window.dispatchEvent(new CustomEvent("app:render-error", {
          detail: { message: String(err?.message || err).slice(0, 300) },
        }));
      }
    } catch {
      // 派发失败不影响其它订阅者
    }
  }

  /**
   * 只写状态、**不通知订阅者**。
   *
   * 用途：首屏把多个数据源一起取回来后想只渲染一次时，先 setSilent 攒状态，
   * 最后由调用方手动渲染。若用 set，每次都会触发订阅者里的整页 innerHTML
   * 重建 —— 用户在重建瞬间的点击会落在被丢弃的旧 DOM 上（表现为「点了没反应」，
   * 且是概率性的）。2026-10-28 中继页「添加中继按钮有概率点不开」即此。
   */
  function setSilent(patch) {
    state = { ...state, ...patch };
  }

  function subscribe(fn) {
    subscribers.add(fn);
    return () => subscribers.delete(fn);
  }

  return { get, set, setSilent, subscribe };
}
