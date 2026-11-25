/**
 * 多模式登录卡的「模式 → DOM」同步（2026-11-25）
 *
 * ── 为什么单独一个模块
 *   `login-mode` 分支原先只在 ui/auth-modal-wire.js 里内联三段循环（tab 高亮、
 *   mc pane、orca pane），**漏了 footer 的主动作按钮** —— 于是用户点「微信扫码」
 *   后 pane 切过去了，底部却仍是邮箱模式的「登录」，「获取微信二维码」按钮
 *   （按 flow.mode 只渲染当前模式那一个）永远不出现。扫码/短信登录完全不可用。
 *
 *   现在构造器把每个模式的主动作都渲染出来、非当前模式的带 `hidden` + 模式标记
 *   （`data-mc-foot` / `data-orca-foot`，见 ui/auth-builders.js），本模块负责在
 *   切模式时同步这三样东西。抽成可导入的纯函数有两个理由：
 *     ① wire 里那一段不再和 pane 循环各写一套（少一处漂移点）；
 *     ② 测试可以拿最小假 DOM 直接验证切换行为，不必起浏览器。
 *
 * ── 约定
 *   · 只改 DOM，不改状态、不发请求、不重渲染整卡 → 用户已填的输入不会丢。
 *   · hidden 一律用 dom.show(el, visible)（写 el.hidden），不写行内 display
 *     （app.css 有 `[hidden] { display: none !important; }`，行内 display 会打架）。
 *   · 找不到卡 / mode 为空 → 返回 false（调用方按「没同步」处理，不静默当成功）。
 *
 * @param {Element|null} card 卡根（带 data-mc-provider 或 data-orca-card）
 * @param {string} mode 目标模式（email|wechat|wework|password|sms）
 * @param {object} dom  DOM 访问层（components/dom-adapter.js 的接口）
 * @returns {boolean} 是否真的同步了（card 存在且 footer 至少命中一个按钮）
 */
export function syncModeDom(card, mode, dom) {
  if (!card || !mode) return false;

  // ① tab 高亮：mc 与 orca 两种标签键并存（构造器各自输出 data-mc-tab / data-orca-tab）
  for (const tab of card.querySelectorAll("[data-mc-tab], [data-orca-tab]")) {
    const tabMode = dom.data(tab, "mcTab") ?? dom.data(tab, "orcaTab");
    const on = tabMode === mode;
    dom.toggleClass(tab, "is-on", on);
    dom.setAttr(tab, "aria-selected", on ? "true" : "false");
  }

  // ② pane：两个包装属性名不同（data-mc-pane / data-orca-pane），各扫一遍
  for (const pane of card.querySelectorAll("[data-mc-pane]")) dom.show(pane, dom.data(pane, "mcPane") === mode);
  for (const pane of card.querySelectorAll("[data-orca-pane]")) dom.show(pane, dom.data(pane, "orcaPane") === mode);

  // ③ footer 主动作：每个 mode 恰好一个可见（其余 hidden）
  let footCount = 0;
  for (const btn of card.querySelectorAll("[data-mc-foot], [data-orca-foot]")) {
    const footMode = dom.data(btn, "mcFoot") ?? dom.data(btn, "orcaFoot");
    dom.show(btn, footMode === mode);
    footCount += 1;
  }
  return footCount > 0;
}
