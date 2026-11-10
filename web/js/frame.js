/**
 * 页面框架（骨架 / 错误态）的块序列。
 *
 * ── 为什么单独一个模块 ──────────────────────────────────────
 * router.js 要用它渲染加载骨架，各 pages 要用它渲染错误态框架。
 * 如果放 router.js，pages 反向 import router 就成环了（router 已 import pages）。
 *
 * ── 这些数字从哪来 ──────────────────────────────────────────
 * 全部来自 13 页「有数据时」的实测块位置（1440×900，见 .cache/skeleton-measure.json）：
 *   · 数据带 13/13 页都是 h=108、top=24
 *   · 块间 gap 绝大多数 24px
 *   · 少数页在工具条与面板之间还有中间块：
 *       accounts   tabs 44 / bar-note-row 35
 *       models     bar 47 / model-tagbar 52
 *       overview   ov-grid 231
 *       lab        section-head 22
 *   · logs 的 bar→strip gap 是 40px 而不是 24
 *
 * 格式：[marginTop, height]，height 为 null 表示「面板位」（按首屏剩余空间算）。
 */
export const FRAME = {
  overview: [[24, 108], [24, 41], [24, 231], [24, null]],
  accounts: [[24, 108], [24, 41], [8, 35], [18, 44], [24, null]],
  relays: [[24, 108], [24, 41], [24, null]],
  models: [[24, 108], [24, 53], [24, 47], [24, 52], [24, null]],
  groups: [[24, 108], [24, 37], [24, null]],
  logs: [[24, 44], [40, 108], [24, null]],
  "tasks-schedule": [[24, 108], [24, null]],
  "tasks-logs": [[24, 108], [24, 47], [24, null]],
  "system-logs": [[24, 108], [24, 47], [24, null]],
  apikeys: [[24, 108], [24, null]],
  quotas: [[24, 108], [24, 47], [24, null]],
  lab: [[24, 108], [24, 22], [37, null]],
  settings: [[24, 108], [24, null]],
};

/** #view（.shell-content）自带 padding-top: 24px，第一块不能再加 margin。 */
const VIEW_PAD_TOP = 24;
/** 顶栏高度；面板位按「视口高 - 顶栏 - 面板 top」填满首屏。 */
const TOPBAR_H = 64;

/**
 * 生成骨架 HTML（加载态）。
 * 每块是 shimmer 动画块，用于「数据还没到」的等待期。
 */
export function skeletonHtml(name) {
  return frameHtml(name, { mode: "skeleton" });
}

/**
 * 生成错误态框架 HTML：同样的块序列，但不带 shimmer，
 * 最后一块（面板位）里放错误提示。
 *
 * ── 为什么错误态要保留框架 ──────────────────────────────────
 * 实测（API 全 500）9 页塌成 333-347px，只剩「一条错误 + 大片空白」：
 *   overview 333 / models 347 / groups 347 / logs 347
 *   tasks-schedule 347 / tasks-logs 347 / quotas 347 / lab 347 / settings 347
 * 347px = 顶栏 64 + 内容区 padding 40 + 一条错误文字。
 * 用户看到的是「这页坏了」，连「这页本来有什么」都看不出来。
 * 对照：accounts 664 / relays 906 / system-logs 970 / apikeys 685 —— 它们
 * 保留了数据带和工具条，那才是正确行为。
 *
 * ── 两条并行规则（不要混淆）────────────────────────────────
 * ① 整页数据加载失败（本函数处理的场景）
 *    → 数据带/工具条只画虚线占位块，不渲染任何数值。
 *    原因：「账号 — 覆盖 — 个渠道」这样一排未知值会诱导用户以为
 *    「数据在、只是值缺失」，于是去等数据、去重试单个查询；
 *    而虚线占位 + 错误标题 + 重试按钮的语义是「这次加载整体失败，请重试」。
 *    两种表达里后者更诚实。
 *
 * ② 部分字段失败（如某一个接口 500，其它正常）
 *    → 数据带照常渲染，失败的那一格值用 "—" 而不是 0。
 *    原因：0 会被读成「真的是 0」；"—" 明确表示「未知」。
 *    这类场景不走本函数，由各页自己的字段兜底值处理。
 *
 * @param {string} name 路由名
 * @param {string} innerHtml 放在面板位里的错误提示（通常是 emptyState 的输出）
 */
export function errorFrameHtml(name, innerHtml) {
  return frameHtml(name, { mode: "error", inner: innerHtml });
}

function frameHtml(name, { mode, inner = "" }) {
  const spec = FRAME[name];
  if (!spec) return inner; // 没登记的页面退回原样，不强行套框架

  const vh = window.innerHeight || 900;
  let top = 0; // 相对 .sk/.frame 顶部的累积偏移（不含 view 的 padding）
  const parts = [];

  spec.forEach(([mt, h], i) => {
    const actualMt = i === 0 ? 0 : mt;
    top += actualMt;
    const blockTopInView = VIEW_PAD_TOP + top;

    if (h === null) {
      const panelH = Math.max(280, vh - TOPBAR_H - blockTopInView);
      if (mode === "skeleton") {
        parts.push(`<div style="margin-top:${actualMt}px;height:${panelH}px"></div>`);
      } else {
        // 错误态：面板位里装错误提示。高度仍按首屏剩余，保证页面不塌。
        // 内层用一个可滚动的容器，错误文案长时不会溢出。
        parts.push(
          `<div class="frame-panel" style="margin-top:${actualMt}px;min-height:${panelH}px">${inner}</div>`
        );
      }
    } else {
      parts.push(`<div style="margin-top:${actualMt}px;height:${h}px"></div>`);
      top += h;
    }
  });

  const cls = mode === "skeleton" ? "sk" : "frame";
  return `<div class="${cls}" data-frame="${name}">${parts.join("")}</div>`;
}
