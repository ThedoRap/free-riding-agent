/**
 * DOM 访问层（task-15 阶段 C2a）
 *
 * ── 为什么需要它
 * components/ 下 7 个登录组件把「视觉渲染」和「流程逻辑」混在一起：
 * 流程函数直接 `document.querySelector(...)` 读输入、`.textContent =` 写状态、
 * `addEventListener` 绑事件。要换视觉（新设计语言）就得连流程一起重写。
 *
 * 加一层 dom 接口后：流程函数只依赖 dom.*，视觉由调用方注入：
 *   · 旧页面（pages/accounts.js）不传 ctx → 走 legacyDom()，行为与改造前逐行等价
 *   · 新页面（pages-v2/accounts.js）传 ctx.dom = 自己的实现 → 写的是新 DOM/新 class
 *
 * ── 接口设计依据（实测统计 7 个组件的 DOM 访问形态）
 * 对 8 个文件 grep `document.querySelector|innerHTML|textContent|hidden|classList|value|addEventListener`：
 *   get          22 处（含作用域查询 card?.querySelector）
 *   value 读      10 处
 *   value 写       2 处（清空 password 输入框）
 *   setText        8 处（status 行）
 *   setHTML        2 处（officeace 往 slot 插卡片）
 *   show           6 处（el.hidden = !x）
 *   toggleClass    4 处（tab 的 active）
 *   getAll         2 处（querySelectorAll 遍历 pane/tab）
 *   data 读        2 处（button.dataset.mcTab）
 *   on             1 处（组件内部绑事件）
 * → 11 个方法。比最初设想的 7 个多，因为「作用域查询 / 批量取元素 / 写 innerHTML / 读写 value」在实测里都真实存在。
 *
 * ── 关键约束
 * ① `legacyDom()` 必须与改造前的行为**逐行等价** —— 否则「不传 ctx 时旧页面仍能跑」不成立。
 * ② 元素可为 null（旧代码大量 `?.` / `|| ""`），所有方法必须对 null 安全。
 * ③ 不做任何「顺手增强」（如自动 trim、自动转义）—— 那会改变行为。
 */

/**
 * 旧行为适配器：直接操作真实 DOM，语义与改造前完全一致。
 * @param {Document|Element} root 查询根（默认 document）
 */
export function legacyDom(root = document) {
  const q = (sel, scope) => (scope || root).querySelector(sel);
  return {
    /** 按选择器取元素；scope 给定时在该元素内查（对应旧代码 `card?.querySelector(...)`） */
    get: (sel, scope) => q(sel, scope),
    /** 取全部匹配元素（返回真数组，旧代码用 for...of 遍历 NodeList） */
    getAll: (sel, scope) => [...(scope || root).querySelectorAll(sel)],
    /** 读输入值；元素不存在返回 ""（对应旧代码 `el?.value.trim() || ""` 的取默认部分） */
    value: (el) => (el ? el.value : ""),
    /** 写输入值（对应旧代码 `passwordInput.value = ""`） */
    setValue: (el, v) => { if (el) el.value = v; },
    /** 写文本（对应旧代码 `el.textContent = message || ""`） */
    setText: (el, txt) => { if (el) el.textContent = txt; },
    /** 写 HTML（对应旧代码 `slot.innerHTML = ...`） */
    setHTML: (el, html) => { if (el) el.innerHTML = html; },
    /** 显示/隐藏（对应旧代码 `el.hidden = !text`） */
    show: (el, visible) => { if (el) el.hidden = !visible; },
    /** 切换类（对应旧代码 `button.classList.toggle("active", on)`） */
    toggleClass: (el, cls, on) => { if (el) el.classList.toggle(cls, on); },
    /** 读 data-*（对应旧代码 `button.dataset.mcTab`） */
    data: (el, key) => (el ? el.dataset[key] : undefined),
    /** 绑事件（对应旧代码 `el.addEventListener(...)`） */
    on: (el, type, fn) => { if (el) el.addEventListener(type, fn); },
    /** 聚焦（暂无使用者；保留接口以免后续改造时再改签名） */
    focus: (el) => { if (el && typeof el.focus === "function") el.focus(); },
    /**
     * 设按钮禁用态（对应旧代码 `if (button) button.disabled = true`）。
     * ★ 实测 10 处 —— 只统计 DOM 增删会漏掉「按钮忙碌态」，那是可见的交互反馈。
     */
    setDisabled: (el, disabled) => { if (el) el.disabled = !!disabled; },
    /** 设属性（对应旧代码 `image.src = data.qrDataUrl`；二维码图片唯一用途） */
    setAttr: (el, key, value) => { if (el) el.setAttribute(key, value); },
    /**
     * 整体设置 className（对应旧代码 `status.className = `login-status is-xxx``）。
     * ★ 实测 7 处。它与 toggleClass 语义不同：整体替换而非增删一个类 ——
     *   旧代码用「整体替换」保证状态行不会残留上一次的 tone 类。
     */
    setClassName: (el, cls) => { if (el) el.className = cls; },
  };
}

/**
 * 录制/比对用的探针适配器。
 *
 * 与 legacyDom 做**同样的 DOM 操作**，但把每次操作记进 `recorder`，
 * 用于「改造前 vs 改造后 调用序列是否一致」的等价性比对。
 *
 * ★ 为什么需要它（Lead 定的验收方式）：
 *   7 个组件的流程本地无上游，无法行为比对；
 *   但可以「录下改造前的调用序列，改造后比对序列」——
 *   这证明「流程走向没变」，比「人看一眼说没变」硬。
 *
 * @param {Document|Element} root
 * @param {{push: (op: object) => void}} recorder
 */
export function spyDom(root, recorder) {
  const dom = legacyDom(root);
  const rec = (op, extra = {}) => recorder.push({ op, ...extra });
  // 元素 → 稳定路径（用 fake dom 分配的 _path；真 DOM 上退化为选择器字符串）
  const pathOf = (el) => (el && el.__path ? el.__path : String(el));

  return {
    get: (sel, scope) => { const el = dom.get(sel, scope); rec("get", { sel, scopePath: scope ? pathOf(scope) : null, hit: !!el }); return el; },
    getAll: (sel, scope) => { const els = dom.getAll(sel, scope); rec("getAll", { sel, scopePath: scope ? pathOf(scope) : null, count: els.length }); return els; },
    value: (el) => { const v = dom.value(el); rec("value", { path: pathOf(el), value: v }); return v; },
    setValue: (el, v) => { rec("setValue", { path: pathOf(el), value: v }); dom.setValue(el, v); },
    setText: (el, txt) => { rec("setText", { path: pathOf(el), text: txt }); dom.setText(el, txt); },
    setHTML: (el, html) => { rec("setHTML", { path: pathOf(el), html }); dom.setHTML(el, html); },
    show: (el, visible) => { rec("show", { path: pathOf(el), visible }); dom.show(el, visible); },
    toggleClass: (el, cls, on) => { rec("toggleClass", { path: pathOf(el), cls, on }); dom.toggleClass(el, cls, on); },
    data: (el, key) => { const v = dom.data(el, key); rec("data", { path: pathOf(el), key, value: v }); return v; },
    on: (el, type) => { rec("on", { path: pathOf(el), type }); dom.on(el, type, () => {}); },
    focus: (el) => { rec("focus", { path: pathOf(el) }); dom.focus(el); },
    setDisabled: (el, disabled) => { rec("setDisabled", { path: pathOf(el), disabled }); dom.setDisabled(el, disabled); },
    setAttr: (el, key, value) => { rec("setAttr", { path: pathOf(el), key, value }); dom.setAttr(el, key, value); },
    setClassName: (el, cls) => { rec("setClassName", { path: pathOf(el), cls }); dom.setClassName(el, cls); },
  };
}
