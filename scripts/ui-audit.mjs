import { chromium } from "playwright-core";
import { writeFileSync } from "node:fs";

/**
 * 管理台 UI 审计：对比度 / 点击目标 / 可访问名 / 横向溢出 / 资源加载。
 *
 * 用法：先起预览服务，再跑
 *   node bin/cli.js serve --port 8799 --host 127.0.0.1
 *   node scripts/ui-audit.mjs [--base http://127.0.0.1:8799] [--out .cache/audit.json]
 *
 * 输出 JSON 报告，并按 视口/路由 打印一行摘要，非 clean 的条目列出缺陷计数。
 */

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const BASE = arg("base", process.env.BASE || "http://127.0.0.1:8799");
const OUT = arg("out", ".cache/audit.json");
const CHROME = arg("chrome", process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe");
const ROUTES = (process.env.ROUTES ||
  "overview,accounts,relays,models,groups,logs,tasks-schedule,tasks-logs,system-logs,apikeys,quotas,lab,settings"
).split(",");
const VIEWS = [
  { n: "wide", w: 2924, h: 1434 },   // 用户真实屏幕；宽屏收窄、数据带排布只在这里能看出来
  { n: "fhd", w: 1920, h: 1080 },
  { n: "desktop", w: 1440, h: 900 },
  { n: "tablet", w: 820, h: 1000 },
  { n: "mobile", w: 390, h: 844 },
];

// ── 已知债务说明 ────────────────────────────────────────────────
// .switch（label 伪装的开关）实测 38x22px，高度 22 < 32 触摸下限。
// 这是既有问题，不是回归；检查器之前查不到是因为选择器里没有 .switch。
// 修法见 TASK-9（::before 透明扩展命中区到 54x32）。
// 判定不用固定基线数字（写过 99，实际 60，数量随渲染时机漂），
// 改用「全部归因」：每个 tiny 项必须能归到 .switch，归不上的才算真问题。
const SWITCH_TINY_NOTE = "待修 TASK-9：::before 扩展命中区到 54x32";

const browser = await chromium.launch({ executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
const report = [];
for (const v of VIEWS) {
  const ctx = await browser.newContext({ viewport: { width: v.w, height: v.h } });
  const page = await ctx.newPage();
  const netErr = [];
  page.on("response", (r) => { if (r.status() >= 400) netErr.push(`${r.status()} ${r.url()}`); });
  page.on("pageerror", (e) => netErr.push(`PAGEERROR ${e.message}`));
  for (const r of ROUTES) {
    await page.goto(`${BASE}/#/${r}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(700);
    const m = await page.evaluate(async () => {
      // ── 对比度：颜色解析与 alpha 合成 ────────────────────────────
      // 早先的实现有两个会产出**假阳性**的缺陷，修掉它们才能把审计数字当证据：
      //
      //  1) 只读 `backgroundColor`，忽略 `backgroundImage`。渐变按钮（如 .btn-primary）
      //     的 backgroundColor 是 transparent，于是向上找到 body/panel 的浅色底，
      //     白字对近白底算出 1.00:1 —— 这不是真缺陷。现在会解析渐变里的色标，
      //     取所有色标中最差的一档来评估（保守取最差，而不是取平均）。
      //  2) 把带 alpha 的 `rgba(...)` 当实色算。`rgba(79,140,255,.12)` 压在白底上
      //     实际接近白，直接算 RGB 会得到离谱的对比度。现在会向上合成到不透明底。
      const parseColor = (str) => {
        if (!str) return null;
        const m = str.match(/^rgba?\(([^)]+)\)$/);
        if (!m) return null;
        const parts = m[1].split(/[,/\s]+/).filter(Boolean).map(Number);
        if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return null;
        return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
      };
      const over = (fg, bg) => ({
        r: fg.r * fg.a + bg.r * (1 - fg.a),
        g: fg.g * fg.a + bg.g * (1 - fg.a),
        b: fg.b * fg.a + bg.b * (1 - fg.a),
        a: 1,
      });
      const lum = ({ r, g, b }) => {
        const ch = [r, g, b].map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
        return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
      };
      const contrast = (fg, bg) => { const a = lum(fg), b = lum(bg); const hi = Math.max(a, b), lo = Math.min(a, b); return (hi + 0.05) / (lo + 0.05); };
      // 渐变里的色标（同时吃 rgb()/rgba()/hex）
      const gradientStops = (image) => {
        if (!image || image === "none") return [];
        const out = [];
        for (const m of image.matchAll(/rgba?\([^)]+\)/g)) { const c = parseColor(m[0]); if (c) out.push(c); }
        for (const m of image.matchAll(/#([0-9a-f]{3,8})\b/gi)) {
          const h = m[1];
          const to = (s) => parseInt(s, 16);
          if (h.length === 3) out.push({ r: to(h[0] + h[0]), g: to(h[1] + h[1]), b: to(h[2] + h[2]), a: 1 });
          else if (h.length === 6) out.push({ r: to(h.slice(0, 2)), g: to(h.slice(2, 4)), b: to(h.slice(4, 6)), a: 1 });
        }
        return out;
      };
      // 元素背后真正看到的底色（合成到不透明）。返回 { color, gradient } ——
      // gradient 非空表示背景是渐变，调用方需要对每个色标各算一次取最差。
      const bgOf = (el) => {
        let n = el;
        let acc = null; // 已合成的不透明结果
        const stack = [];
        while (n && n !== document.documentElement) {
          const cs = getComputedStyle(n);
          stack.push({ color: parseColor(cs.backgroundColor), gradient: gradientStops(cs.backgroundImage) });
          n = n.parentElement;
        }
        stack.push({ color: parseColor(getComputedStyle(document.body).backgroundColor) || { r: 255, g: 255, b: 255, a: 1 }, gradient: [] });
        // 从最底层往上合成
        const base = { r: 255, g: 255, b: 255, a: 1 };
        acc = base;
        for (let i = stack.length - 1; i >= 0; i--) {
          const { color } = stack[i];
          if (color && color.a > 0) acc = over(color, acc);
        }
        // 找最近一层带渐变的祖先作为“该元素实际压在什么上面”
        for (const layer of stack) {
          if (layer.gradient.length) {
            const blended = layer.gradient.map((g) => over({ ...g, a: g.a }, acc));
            return { color: acc, gradient: blended };
          }
        }
        return { color: acc, gradient: null };
      };
      // label.switch 必须进来：它的真实控件是伪装成滑块的 <input type=checkbox>，
      // 而 .switch 本身高 22px，低于 32px 触摸下限 —— 早期选择器只有
      // a/button/input/select/textarea，看不到它（input 被隐藏成 0x0，也被尺寸过滤掉）。
      const sel = "a,button,input,select,textarea,[role=button],[tabindex],label.switch,.switch";
      // 路由容器 main#view（tabindex=-1）不是控件，它没有任何可访问名属正常。
      // 之前把它算进 noName 会逼出一种「给容器加 aria-label 消除告警」的假修法。
      const interactive = [...document.querySelectorAll(sel)]
        .filter((el) => el.offsetParent !== null)
        .filter((el) => !(el.tagName === "MAIN" && el.getAttribute("tabindex") === "-1"));
      // 触摸目标的「有效命中区」= 最近的可点击祖先，不是元素自身尺寸。
      // 实测踩过：input[type=checkbox] 自身 28x28，但被 32px 的 <label> 包裹
      // （CSS: label:has(> input[type=checkbox]) { min-height:32px; cursor:pointer }），
      // 用户点 label 文字也能切换 —— 真实命中区是 32px，按自身尺寸算会误报。
      // 同理 .switch 是 <label> 包 input，也按 label 算。
      const hitBox = (el) => {
        const label = el.closest("label");
        if (label && label !== el) return label.getBoundingClientRect();
        return el.getBoundingClientRect();
      };
      // 真实命中高度：getBoundingClientRect 测不到 ::before 透明扩展区，
      // 所以用 elementFromPoint 沿垂直中线逐像素探测，找到「能落到自己身上」的范围。
      // 这比「元素尺寸」和「假设扩展生效」都可靠 —— 实测过 .mdl-fold 的扩展区
      // 被 .pnl-head 接收（命中祖先而非按钮）的情况，只有真实探测才能区分。
      //
      // 限制：元素不在视口内时 elementFromPoint 恒返回 null，探测会失败。
      // 这种情况回退到「读 ::before 的计算高度」——伪元素扩展是我们自己的规则，
      // 读计算值即可，不需要点击验证。
      const effectiveHeight = (el) => {
        const r = hitBox(el);
        const cx = Math.round(r.x + r.width / 2);
        const inViewport = r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth;
        if (!inViewport) {
          // 不在视口：用「真正承载命中区那个元素」的 ::before 计算高度。
          // 注意必须查 hitBox 的宿主（.switch 内的 input 要看 label.switch 的伪元素，
          // 查 input 自己是 none），否则会把已扩展的元素误判为未扩展。
          const host = el.closest("label") || el;
          const bf = getComputedStyle(host, "::before");
          const expanded = bf.content !== "none" && parseFloat(bf.height) > 0 ? parseFloat(bf.height) : 0;
          const h = Math.max(r.height, expanded);
          return { h: Math.round(h), w: Math.round(r.width), via: "pseudo" };
        }
        let top = r.top, bottom = r.bottom;
        const lb = el.closest("label");
        const inside = (y) => {
          const h = document.elementFromPoint(cx, y);
          if (!h) return false;
          if (h === el || el.contains(h)) return true;
          if (lb && (h === lb || lb.contains(h))) return true;
          return false;
        };
        for (let y = Math.round(r.top) - 1; y > r.top - 30 && y >= 0; y--) { if (inside(y)) top = y; else break; }
        for (let y = Math.round(r.bottom) + 1; y < r.bottom + 30 && y <= window.innerHeight; y++) { if (inside(y)) bottom = y; else break; }
        return { top, bottom, h: Math.round(bottom - top), w: Math.round(r.width), via: "probe" };
      };
      const tiny = interactive.filter(el => {
        const r = hitBox(el);
        if (r.width <= 0 || r.height <= 0) return false;
        if (r.height >= 28 && r.width >= 28) return false;
        // 尺寸不达标再用真实命中探测复核（可能已由 ::before 扩展）
        const eff = effectiveHeight(el);
        return eff.h < 28 || eff.w < 28;
      }).map(el => {
        const r = hitBox(el);
        const own = el.getBoundingClientRect();
        const eff = effectiveHeight(el);
        // ownerCls：记录最近的归属容器（如 .switch 内部的 input 归 .switch）
        // 归因时用它，避免「.switch 的 input 因 cls 为空而被当成未知债务」。
        const owner = el.closest("label.switch") ? "label.switch" : null;
        return {
          tag: el.tagName,
          cls: (el.className || "").toString().slice(0, 50),
          ownerCls: owner,
          w: Math.round(own.width), h: Math.round(own.height),
          hitW: Math.round(r.width), hitH: Math.round(r.height),
          effH: eff.h,
          text: (el.textContent || "").trim().slice(0, 24),
        };
      });
      const noName = interactive
        .filter((el) => !(el.textContent || "").trim())
        .filter((el) => !(el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("aria-labelledby")))
        .filter((el) => !(el.id && document.querySelector(`label[for="${el.id}"]`)))
        .filter((el) => !el.closest("label"))
        .map((el) => ({ tag: el.tagName, type: el.type || "", id: el.id || "", cls: (el.className || "").toString().slice(0, 40) }));
      const textNodes = [...document.querySelectorAll("p,span,div,td,th,li,a,button,label,h1,h2,h3,h4,code,small,strong")].filter(el => { if (el.offsetParent === null) return false; const t = [...el.childNodes].filter(n=>n.nodeType===3).map(n=>n.textContent.trim()).join(""); return t.length > 0 && t.length < 200; });
      const lowContrast = [];
      for (const el of textNodes.slice(0, 1200)) {
        const cs = getComputedStyle(el);
        if (cs.visibility === "hidden" || cs.opacity === "0") continue;
        const fgRaw = parseColor(cs.color);
        if (!fgRaw) continue;
        const bg = bgOf(el);
        try {
          // 前景若是半透明，先压到背景上再算（否则 alpha 会被忽略）
          const fg = bg.gradient
            // 渐变底：取所有色标中最差的一档（保守）
            ? bg.gradient.map((g) => over(fgRaw, g)).reduce((worst, cur) => (contrast(cur, bg.color) < contrast(worst, bg.color) ? cur : worst))
            : over(fgRaw, bg.color);
          const c = bg.gradient
            ? Math.min(...bg.gradient.map((g) => contrast(fg, g)))
            : contrast(fg, bg.color);
          const size = parseFloat(cs.fontSize);
          const bold = (Number(cs.fontWeight) || 400) >= 700;
          const need = size >= 24 || (size >= 18.66 && bold) ? 3 : 4.5;
          if (c < need - 0.05) {
            lowContrast.push({
              c: +c.toFixed(2),
              need,
              size: +size.toFixed(1),
              text: el.textContent.trim().slice(0, 40),
              cls: (el.className || "").toString().slice(0, 40),
              onGradient: !!bg.gradient,
            });
          }
        } catch {}
      }
      const de = document.documentElement;
      const hOverflow = de.scrollWidth - de.clientWidth;
      const overflowing = [...document.querySelectorAll("*")].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > de.clientWidth + 2 || r.left < -2); }).slice(0,12).map(el => ({ tag: el.tagName, cls: (el.className||"").toString().slice(0,50), right: Math.round(el.getBoundingClientRect().right), left: Math.round(el.getBoundingClientRect().left) }));
      // ── 图片健康检查：先等解码，再判定 ──────────────────────────
      // 原来直接读 `naturalWidth`，会把 `loading="lazy"` 且仍在视口外的图判成坏图
      // （complete=false 只是「还没开始加载」，不等于 404）。同一份代码曾三次跑出
      // 16/8/0 三个不同结果，这个指标一度不可信。
      //
      // 修法：采样前把全部 img 强制成 eager 并等 decode()。不能改成「只查视口内」——
      // 那样会漏掉视口外的真 404；也不能把 lazy 改成 eager 写进页面——那是为工具改产品。
      // 强制 eager 只发生在审计页面里，不影响真实加载策略。
      await Promise.all(
        [...document.images].map((i) => {
          i.loading = "eager";
          return i.decode().catch(() => {});
        })
      );
      window.scrollTo(0, document.body.scrollHeight);
      await new Promise((r) => setTimeout(r, 400));
      const imgs = [...document.querySelectorAll("img")]
        .filter((i) => i.naturalWidth === 0)
        .map((i) => ({ src: i.getAttribute("src"), alt: i.hasAttribute("alt") || i.getAttribute("alt") === "" }));
      const hOrder = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")].filter(e=>e.offsetParent!==null).map(e=>({t:e.tagName, txt:e.textContent.trim().slice(0,30)}));

      // ── 布局检查组 ────────────────────────────────────────────────
      // 前 6 项指标（对比度/尺寸/名字/溢出/图片/网络）全部为 0 时，页面依然可能
      // 是坏的：键值被拆成两行、面板空了一半、两栏没生效 —— 这些都不触发任何
      // 已有告警。这里补 6 项「几何」检查，全部基于 getBoundingClientRect() /
      // getComputedStyle() 的真实渲染值，不用「类名存不存在」这类代理指标。
      // ── 布局检查组（全部基于几何特征，不依赖类名）───────────────
      // 设计原则：判据必须是「渲染出来的样子」，不是「类名是不是 .pnl」。
      // 早期版本只查自家类名白名单，换一份通用 HTML 的负例就 8 项漏 6 项。
      const layout = {
        kvSplit: [], panelSparse: [], gridFlat: [], overlap: [],
        truncated: [], gapOutlier: [], wideUnbounded: [], extremeAspect: [],
      };
      const rectOf = (el) => el.getBoundingClientRect();
      const visible = (el) => {
        if (!el || el.offsetParent === null) return false;
        const cs = getComputedStyle(el);
        if (cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) === 0) return false;
        const b = rectOf(el);
        return b.width > 0 && b.height > 0;
      };
      const ownText = (el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim();

      // ① 键值必须同行
      // 判据：键元素（类名含 kv-k / key / label 且短文本）与它的下一个兄弟不在同一水平线。
      // 用「相邻兄弟」这个结构关系而不是固定类名，配合 .kv 家族的类名做补充识别。
      for (const k of document.querySelectorAll(".kv-k, [class*='kv-k'], dt")) {
        if (!visible(k)) continue;
        const v = k.nextElementSibling;
        if (!v || !visible(v)) continue;
        const kb = rectOf(k), vb = rectOf(v);
        const dy = Math.abs(kb.y - vb.y);
        if (dy >= 4) {
          layout.kvSplit.push({ key: (k.textContent || "").trim().slice(0, 24), dy: Math.round(dy), keyH: Math.round(kb.height) });
        }
      }

      // ② 面板内容过空（不依赖类名）
      // 判据：有边框或背景色 + 高>200 + 宽>200 + 无可视图元（img/svg/canvas/table）
      //       + 文字密度极低（每 10000px² 少于 1.5 个字符）
      for (const el of document.querySelectorAll("div,section,article,aside,main")) {
        if (!visible(el)) continue;
        const b = rectOf(el);
        if (b.height < 200 || b.width < 200) continue;
        const cs = getComputedStyle(el);
        const bw = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
        const hasSurface = bw > 0 || cs.backgroundColor !== "rgba(0, 0, 0, 0)";
        if (!hasSurface) continue;
        // 有可视图元就跳过（表格/图表靠行高占位，文字密度天然低）
        if (el.querySelector("img,svg,canvas,video,iframe,table")) continue;
        // 等宽字体的滚动日志区（终端）跳过：每行是短日志片段，
        // 纵向撑满容器，文字密度必然低 —— 那是终端形态本身，不是「面板空」。
        // 实测 wide/system-logs 的 .term 密度 1.46，刚好卡在阈值下，属于误报。
        // 注意等宽字体在 .term 的后代（.term-line）上，.term 自己是 sans-serif，
        // 所以必须搜后代而不是只看自身 computed font。
        const monoTab = [...el.querySelectorAll("*")].slice(0, 20)
          .map((c) => getComputedStyle(c).fontFamily).join(" ");
        if (/mono|consolas|cascadia|courier/i.test(cs.fontFamily + " " + monoTab)) continue;
        // 有滚动条说明内容超出，不算空
        if (el.scrollHeight > b.height + 4) continue;
        const textLen = (el.textContent || "").replace(/\s+/g, "").length;
        const density = textLen / ((b.width * b.height) / 10000);
        if (density < 1.5) {
          layout.panelSparse.push({
            tag: el.tagName.toLowerCase(),
            cls: String(el.className || "").slice(0, 24),
            w: Math.round(b.width), h: Math.round(b.height),
            textLen, density: +density.toFixed(2),
          });
        }
      }

      // ③ 多栏网格塌成单列（不依赖类名）
      // 判据：display:grid 且宽度 > 700（宽屏该有多栏）且解析出 1 列。
      // 例外：某个命中的 @media 规则显式设成单列（响应式设计）。
      const responsiveSingle = (el) => {
        for (const sheet of document.styleSheets) {
          let list;
          try { list = sheet.cssRules; } catch { continue; }
          for (const r of list) {
            if (r.type !== CSSRule.MEDIA_RULE) continue;
            if (!window.matchMedia(r.conditionText).matches) continue;
            for (const inner of r.cssRules) {
              if (!inner.selectorText || !inner.style.gridTemplateColumns) continue;
              let hit = false;
              try { hit = el.matches(inner.selectorText); } catch { continue; }
              if (!hit) continue;
              const tpl = inner.style.gridTemplateColumns;
              let depth = 0, parts = [], cur = "";
              for (const ch of tpl) {
                if (ch === "(") depth++;
                if (ch === ")") depth--;
                if (/\s/.test(ch) && depth === 0) { if (cur) parts.push(cur); cur = ""; continue; }
                cur += ch;
              }
              if (cur) parts.push(cur);
              if (parts.length === 1) return true;
            }
          }
        }
        return false;
      };
      for (const el of document.querySelectorAll("*")) {
        if (!visible(el)) continue;
        const cs = getComputedStyle(el);
        if (cs.display !== "grid" && cs.display !== "inline-grid") continue;
        if (cs.gridTemplateColumns === "none") continue;
        const b = rectOf(el);
        if (b.width < 700) continue;
        const cols = cs.gridTemplateColumns.trim().split(/\s+/).filter(Boolean).length;
        // 只有「有多个子项」才可能是「本该多栏」
        if (el.children.length < 2) continue;
        if (cols < 2 && !responsiveSingle(el)) {
          layout.gridFlat.push({
            tag: el.tagName.toLowerCase(),
            cls: String(el.className || "").slice(0, 30),
            cols, w: Math.round(b.width), tpl: cs.gridTemplateColumns.slice(0, 40),
          });
        }
      }

      // ④ 元素重叠（absolute 也要查）
      // 只跳过「明确的浮层」：z-index >= 100，或类名属于 modal/toast/menu 等。
      const FLOAT_RE = /modal|toast|menu|dropdown|backdrop|overlay|tooltip|popover|sr-only|fixed|sticky/;
      const isFloat = (el) => {
        const cs = getComputedStyle(el);
        if (Number(cs.zIndex) >= 100) return true;
        if (FLOAT_RE.test(String(el.className))) return true;
        if (cs.position === "fixed") return true;
        return false;
      };
      const overlapSeen = new Set();
      for (const parent of document.querySelectorAll("div,section,article,aside,main,header,footer,li")) {
        if (!visible(parent)) continue;
        if (isFloat(parent)) continue;
        // 排除「图标 + 控件」的合法嵌套组合：<svg> 与 <input>/<label> 叠在一起
        // 是 checkbox/select 内嵌图标的常见写法，不是布局错误。
        const isDecorative = (el) => {
          const tag = el.tagName.toLowerCase();
          return tag === "svg" || tag === "path" || tag === "use" || tag === "i"
            || /icon|caret|arrow|chev|check|dot|glyph/.test(String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className));
        };
        const kidsAll = [...parent.children].filter((c) => visible(c) && !isFloat(c));
        const kids = kidsAll.filter((c) => {
          const tag = c.tagName.toLowerCase();
          if (tag === "input" || tag === "select" || tag === "textarea" || tag === "label") {
            // 控件自身与装饰图标重叠是正常的
            if (kidsAll.some((o) => o !== c && isDecorative(o))) return false;
          }
          if (isDecorative(c)) return false;
          return true;
        });
        if (kids.length < 2 || kids.length > 30) continue;
        for (let i = 0; i < kids.length; i++) {
          for (let j = i + 1; j < kids.length; j++) {
            const a = rectOf(kids[i]), c = rectOf(kids[j]);
            // ★ sticky / fixed 元素与滚动内容重叠是设计意图，不是缺陷。
            //   实测：sticky 顶栏（y 0..64）+ 可滚动内容，滚动 155px 后内容上沿到 -91，
            //   两者必然相交 oy=64 —— 任何「sticky 顶栏 + 长页面」都命中。
            //   真正该抓的是「两个 static 元素重叠」。任何一方脱离文档流就跳过。
            const posOf = (el) => getComputedStyle(el).position;
            const pa = posOf(kids[i]), pc = posOf(kids[j]);
            if (pa === "sticky" || pa === "fixed" || pc === "sticky" || pc === "fixed") continue;
            const ox = Math.min(a.right, c.right) - Math.max(a.left, c.left);
            const oy = Math.min(a.bottom, c.bottom) - Math.max(a.top, c.top);
            if (ox > 8 && oy > 8) {
              const clsOf = (el) => (el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className) || el.tagName;
              const k = String(clsOf(kids[i])) + "|" + String(clsOf(kids[j]));
              if (overlapSeen.has(k)) continue;
              overlapSeen.add(k);
              layout.overlap.push({
                a: String(clsOf(kids[i]) || kids[i].tagName).slice(0, 22),
                b: String(clsOf(kids[j]) || kids[j].tagName).slice(0, 22),
                ox: Math.round(ox), oy: Math.round(oy),
              });
            }
          }
        }
      }

      // ⑤a 文本截断：只看元素自身文本节点被切，且没给 title/aria-label
      for (const el of document.querySelectorAll("*")) {
        if (!visible(el)) continue;
        const cs = getComputedStyle(el);
        if (!/hidden|clip/.test(cs.overflowX)) continue;
        if (/auto|scroll/.test(cs.overflowX)) continue;
        if (el.scrollWidth <= el.clientWidth + 2) continue;
        if (el.getAttribute("title") || el.getAttribute("aria-label")) continue;
        const txt = ownText(el);
        if (!txt) continue;
        if (el.querySelector("table,div,section,ul,ol,p,span")) continue;
        layout.truncated.push({
          tag: el.tagName.toLowerCase(),
          cls: String(el.className || "").slice(0, 28),
          sw: el.scrollWidth, cw: el.clientWidth, text: txt.slice(0, 30),
        });
      }

      // ⑤b 单元格溢出：td/th 的内容需求宽 > 可用宽。
      // 与 ⑤a 是**两个不同指标** —— ⑤a 要求 overflow:hidden 且元素只含文本；
      // 而 td 默认 overflow:visible，内容照样可能超出格子（被相邻列压住或裁掉）。
      // 实测踩过：启用列 44px，td.scrollWidth=50 / clientWidth=44，
      // 滑块右侧被切 6px，但当时所有指标都是 0（表头没截断、元素不重叠）。
      // 注意 scrollWidth 含 padding-left 不含 padding-right（CSS 规范行为），
      // 所以判据只能用 scrollWidth vs clientWidth，不能自己加 padding。
      for (const el of document.querySelectorAll("td, th")) {
        if (!visible(el)) continue;
        if (el.scrollWidth <= el.clientWidth) continue;
        layout.cellOverflow = layout.cellOverflow || [];
        layout.cellOverflow.push({
          tag: el.tagName.toLowerCase(),
          cls: String(el.className || "").slice(0, 24),
          row: el.parentElement ? [...el.parentElement.children].indexOf(el) : -1,
          sw: el.scrollWidth, cw: el.clientWidth,
          over: el.scrollWidth - el.clientWidth,
          text: (el.textContent || "").trim().slice(0, 24),
        });
      }

      // ⑤c 极端宽高比：元素高/宽 > 8 且内容很短 —— 通常是 flex 子项被挤到
      // min-content 后文字逐字竖排。这类缺陷不会被截断/溢出/重叠任何一项抓到：
      // 元素自己没溢出（它反而变得很窄）、也没和别人重叠、文字也没被裁。
      //
      // 实测案例：accounts 390px「账号列表」的 .pnl-head 左侧 div 被右侧
      // 330px 的按钮组挤到 21px 宽、374px 高（比例 17.7），
      // 「账号列表」4 字竖排，而当时所有指标都是 0。
      //
      // 判据组合三条一起，避免把侧边栏/图标列这类正常窄高元素算进来：
      //   · 高/宽 > 8
      //   · 直接子元素 <= 2（文本块或「标题+描述」这类）
      //   · 文本长度 1..39（空元素和长列表排除）
      // 排除 SVG 系与媒体元素：它们的比例天然多样（一条竖线图标 ratio 可能 >20）。
      const ASPECT_EXCLUDE = new Set([
        "svg", "path", "circle", "rect", "line", "polyline", "polygon", "g", "use",
        "img", "canvas", "video", "iframe", "input", "select", "textarea", "hr",
      ]);
      for (const el of document.querySelectorAll("#view *, main *, body *")) {
        if (!visible(el)) continue;
        if (ASPECT_EXCLUDE.has(el.tagName.toLowerCase())) continue;
        const b = rectOf(el);
        if (b.width <= 0 || b.height <= 0) continue;
        const ratio = b.height / b.width;
        if (ratio <= 8) continue;
        if (el.children.length > 2) continue;
        const txt = (el.textContent || "").trim();
        if (!txt || txt.length >= 40) continue;
        layout.extremeAspect.push({
          tag: el.tagName.toLowerCase(),
          cls: String(el.className || "").slice(0, 28),
          w: Math.round(b.width), h: Math.round(b.height),
          ratio: +ratio.toFixed(1),
          text: txt.slice(0, 26),
        });
      }

      // ⑥ 间距乱：所有「子项纵向排列」的容器都测（不限类名）
      // 判据：>=3 个子项、x 基本一致（纵向流）、相邻垂直 gap 的标准差 > 8
      //       且存在两种以上非零 gap（0 表示设计上的紧贴）
      const std = (arr) => {
        if (arr.length < 2) return 0;
        const m = arr.reduce((x, y) => x + y, 0) / arr.length;
        return Math.sqrt(arr.reduce((x, y) => x + (y - m) ** 2, 0) / arr.length);
      };
      for (const parent of document.querySelectorAll("div,section,ul,ol,form,nav,article,aside,main")) {
        if (!visible(parent)) continue;
        const pcs = getComputedStyle(parent);
        if (pcs.display === "grid") continue; // 网格由 ③ 负责
        const kids = [...parent.children].filter((c) => visible(c) && !isFloat(c));
        if (kids.length < 3) continue;
        // 纵向流判定：所有子项左边界基本一致
        const lefts = kids.map((c) => Math.round(rectOf(c).left));
        const sameLeft = lefts.every((x) => Math.abs(x - lefts[0]) <= 2);
        if (!sameLeft) continue;
        const gaps = [];
        for (let i = 1; i < kids.length; i++) {
          const prev = rectOf(kids[i - 1]);
          const cur = rectOf(kids[i]);
          gaps.push(Math.round(cur.top - prev.bottom));
        }
        const nz = [...new Set(gaps.filter((g) => g !== 0 && g >= 0))];
        const sd = std(gaps);
        if (sd > 8 && nz.length >= 2) {
          layout.gapOutlier.push({
            tag: parent.tagName.toLowerCase(),
            cls: String(parent.className || "").slice(0, 26),
            gaps: gaps.slice(0, 10), std: +sd.toFixed(1),
          });
        }
      }

      // ⑧ 宽屏未收窄：视口很宽但内容铺满可用宽度
      // 判据：innerWidth > 1800 且内容实际占用的宽度 / innerWidth > 0.9。
      // ── 为什么不找「最大的那个容器」────────────────────────
      // 早期实现去找 `#view` 或「宽度>60%、高度>50% 的 main/div」。
      // 换一份没有 #view 的通用页面就全落空 —— 负例 fixture 里
      // 每个 section 都只有几十像素高，没有任何 div 满足 50% 高度条件。
      // 改成直接量 body 的内容盒：哪怕页面只有几个短 section，
      // body 的 scrollWidth 依然反映「内容铺到多宽」。
      // 判据：视口 > 1800，且**文字内容的实际行宽**铺满视口。
      // ── 为什么不用「最宽的 div」────────────────────────────
      // 最外层容器（.app / #view / body 的直接子节点）本来就该占满，
      // 拿它算 ratio 恒为 1，26 个视口全误报。
      // 真正该收窄的是「承载正文的那一层」。用两种信号判定：
      //   a) 存在 max-width 且该值 < 视口 90% —— 说明已经收窄过
      //   b) 用最长的段落/列表项/表格的实际宽度代表行宽
      if (window.innerWidth > 1800) {
        const vw = document.documentElement.clientWidth || window.innerWidth;
        // a) 找「有 max-width 限制」的内容容器
        let constrained = false;
        for (const el of document.querySelectorAll("body *")) {
          const cs = getComputedStyle(el);
          const mw = cs.maxWidth;
          if (!mw || mw === "none") continue;
          const mwPx = mw.endsWith("px") ? parseFloat(mw) : (mw.endsWith("%") ? (parseFloat(mw) / 100) * vw : null);
          // mwPx <= vw 就算「已经声明了上限」：1920 视口下 max-width:1920px
          // 是**设计意图**（这一档就是这么宽），不是「忘记收窄」。
          // 只有完全没有 max-width、或 max-width 大到等于视口时才继续判定。
          if (mwPx && mwPx <= vw * 1.02) { constrained = true; break; }
        }
        if (!constrained) {
          // b) 量正文行宽：取最长的 p/li/td/h1-h3 的宽度
          let lineW = 0;
          let sample = null;
          for (const el of document.querySelectorAll("p,li,td,h1,h2,h3,article,section")) {
            if (!visible(el)) continue;
            const txt = (el.textContent || "").trim();
            if (txt.length < 20) continue;
            const b = rectOf(el);
            if (b.width > lineW) { lineW = b.width; sample = el; }
          }
          if (lineW === 0) {
            // 页面只有短文本（如负例 fixture）：退回 body 内容盒宽度
            const bodyCs = getComputedStyle(document.body);
            lineW = document.body.getBoundingClientRect().width
              - (parseFloat(bodyCs.paddingLeft) || 0)
              - (parseFloat(bodyCs.paddingRight) || 0);
          }
          const ratio = lineW / vw;
          if (ratio > 0.9) {
            layout.wideUnbounded.push({
              ratio: +ratio.toFixed(2),
              viewport: window.innerWidth,
              lineW: Math.round(lineW),
              sample: sample ? sample.tagName.toLowerCase() : "body",
            });
          }
        }
      }

      layout.counts = {
        kvSplit: layout.kvSplit.length,
        panelSparse: layout.panelSparse.length,
        gridFlat: layout.gridFlat.length,
        overlap: layout.overlap.length,
        truncated: layout.truncated.length,
        cellOverflow: (layout.cellOverflow || []).length,
        extremeAspect: layout.extremeAspect.length,
        gapOutlier: layout.gapOutlier.length,
        wideUnbounded: layout.wideUnbounded.length,
      };
      layout.total = Object.values(layout.counts).reduce((a, b) => a + b, 0);

      return { layout, hOverflow, overflowing, tinyCount: tiny.length, tiny: tiny.slice(0,10), noName: noName.slice(0,8), lowContrastCount: lowContrast.length, lowContrast: lowContrast.slice(0,12), brokenImgs: imgs.slice(0,8), headings: hOrder, scrollH: de.scrollHeight, bodyFont: getComputedStyle(document.body).fontSize, pageMetrics: (() => {
        // ── 内容体量 ────────────────────────────────────────────────
        // 只量 documentElement.scrollHeight 是错的：布局里 main 是独立滚动容器，
        // 而 html 被 overflow:hidden 压住，所以它永远等于视口高 —— 曾据此误判
        // 「78 个模型的表格一屏装下」，实际是 4156px / 4.6 屏。
        // 这里量真正的滚动内容高度，并换算成屏数，让「越改越长」能被自动抓到。
        const view = document.querySelector("#view");
        const scroller = [...document.querySelectorAll("*")].find((e) => {
          const cs = getComputedStyle(e);
          return /(auto|scroll)/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 20;
        });
        const contentH = (view ? view.scrollHeight : 0) || (scroller ? scroller.scrollHeight : 0) || document.body.scrollHeight;
        const screens = +(contentH / window.innerHeight).toFixed(2);
        return {
          contentH,
          screens,
          rows: document.querySelectorAll("tbody tr").length,
          tables: document.querySelectorAll("table").length,
          // 5 屏以上视为「需要滚动才看得完」，标出来供人判断是否要分页/折叠
          longPage: screens > 5,
        };
      })() };
    });
    report.push({ view: v.n, route: r, ...m, netErr: [...new Set(netErr)] });
    netErr.length = 0;
  }
  await ctx.close();
}
await browser.close();
writeFileSync(OUT, JSON.stringify(report, null, 1));
for (const r of report) {
  const flags = [];
  if (r.hOverflow > 1) flags.push(`HOVERFLOW+${r.hOverflow}`);
  // tiny 分两类：.switch 是已知的既有问题（38x22 低于 32 触摸下限），
  // 其余 tiny 才是需要立即处理的。不注释检查、不假装全绿 ——
  // 之前 tiny=0 是因为选择器根本没查 .switch，不是真的没问题。
  const tinySwitch = (r.tiny || []).filter((t) => /switch/.test(t.cls || "") || /switch/.test(t.ownerCls || "")).length;
  const tinyOther = r.tinyCount - tinySwitch;
  if (tinyOther > 0) flags.push(`tiny=${tinyOther}`);
  if (tinySwitch > 0) flags.push(`tiny-switch=${tinySwitch}(已知)`);
  if (r.noName.length) flags.push(`noname=${r.noName.length}`);
  if (r.lowContrastCount) flags.push(`lowContrast=${r.lowContrastCount}`);
  if (r.brokenImgs.length) flags.push(`badImg=${r.brokenImgs.length}`);
  if (r.netErr.length) flags.push(`net=${r.netErr.length}`);
  if (r.pageMetrics?.longPage) flags.push(`LONG=${r.pageMetrics.screens}屏/${r.pageMetrics.contentH}px`);
  // 布局指标独立成一类前缀 LAYOUT:，不与上面 6 个无障碍/资源指标混在一起
  if (r.layout?.total) {
    const c = r.layout.counts;
    const parts = [];
    if (c.kvSplit) parts.push(`kv=${c.kvSplit}`);
    if (c.panelSparse) parts.push(`sparse=${c.panelSparse}`);
    if (c.gridFlat) parts.push(`grid=${c.gridFlat}`);
    if (c.overlap) parts.push(`ovl=${c.overlap}`);
    if (c.truncated) parts.push(`trunc=${c.truncated}`);
    if (c.cellOverflow) parts.push(`cellOvf=${c.cellOverflow}`);
    if (c.extremeAspect) parts.push(`aspect=${c.extremeAspect}`);
    if (c.gapOutlier) parts.push(`gap=${c.gapOutlier}`);
    if (c.wideUnbounded) parts.push(`wide=${c.wideUnbounded}`);
    flags.push(`LAYOUT:${parts.join(",")}`);
  }
  console.log(`${r.view.padEnd(8)} ${r.route.padEnd(16)} ${flags.join(" ") || "clean"}`);
}

// ── 体量汇总 ────────────────────────────────────────────────────
// 单独一段列出最长的页面。UI 缺陷（对比度/尺寸/名字）会回归，页面长度不会自己
// 变好 —— 它只在有人重排结构时改变，所以必须显式看一眼，而不是等用户抱怨"太长"。
const longest = [...report]
  .filter((r) => r.pageMetrics)
  .sort((a, b) => b.pageMetrics.screens - a.pageMetrics.screens)
  .slice(0, 6);
console.log("\n最长页面（屏数 / 内容高 / 行数）:");
for (const r of longest) {
  console.log(
    `  ${(r.view + "/" + r.route).padEnd(24)} ${String(r.pageMetrics.screens).padStart(5)} 屏  ${String(r.pageMetrics.contentH).padStart(7)}px  ${String(r.pageMetrics.rows).padStart(4)} 行${r.pageMetrics.longPage ? "  ← 需分页或折叠" : ""}`
  );
}

// ── 布局缺陷汇总 ────────────────────────────────────────────────
// 独立成段：这些是「无障碍全绿但页面看起来缺胳膊少腿」的那一类缺陷，
// 必须单独看得见，不能被 tiny/noname 的 0 掩盖。
const layoutRows = report.filter((r) => r.layout?.total);
const layoutTotal = report.reduce((s, r) => s + (r.layout?.total || 0), 0);

// ── 已知问题汇总 ────────────────────────────────────────────────
// 把「已归因的已知债务」和「未归因的问题」分开报。
// ── 为什么不用固定基线数字 ──────────────────────────────────
// 先写过 const SWITCH_TINY_KNOWN = 99，结果实际是 60 —— 因为渲染时机不同
// （accounts 页 50 行里没有 switch、quotas 折叠后不渲染），数量会漂。
// 维护一个会过期的数字本身就是新的技术债。
// 改成「全部归因」判据：每个 tiny 项都必须能归到已知债务（.switch），
// 归不上的才算真问题。这样基线自动跟随，只需维护归因规则。
{
  // ownerCls 是采集时记录的「最近归属容器」，用于把 .switch 内部的 input
  // （自身 cls 为空）也归到 .switch 债务上 —— 否则它们会被当成未知 tiny 误报。
  // 实测踩过：38 项 cls 为空的 .switch 内部 input 未被 /switch/ 匹配到。
  const isKnownDebt = (t) =>
    /switch/.test(t.cls || "") ||
    /switch/.test(t.ownerCls || "") ||
    (t.tag === "LABEL" && /switch/.test(t.cls || ""));
  const allTiny = report.flatMap((r) => (r.tiny || []).map((t) => ({ ...t, view: r.view, route: r.route })));
  const knownDebt = allTiny.filter(isKnownDebt);
  const unknownTiny = allTiny.filter((t) => !isKnownDebt(t));

  console.log(`\n已知债务（不计入 clean 判定，但必须能归因）:`);
  if (knownDebt.length) {
    const byRoute = {};
    for (const t of knownDebt) byRoute[t.route] = (byRoute[t.route] || 0) + 1;
    console.log(`  .switch 尺寸 ${knownDebt[0].w}x${knownDebt[0].h} < 32 触摸下限: ${knownDebt.length} 处`);
    console.log(`    按路由: ${Object.entries(byRoute).map(([k, v]) => k + "=" + v).join(" ")}`);
    console.log(`    ${SWITCH_TINY_NOTE}`);
  } else {
    console.log(`  无（.switch 已全部 >= 32px，可以删除本段与 TASK-9）`);
  }
  console.log(`  未归因 tiny: ${unknownTiny.length} 处${unknownTiny.length ? "  ← 需要处理，这是真正的缺陷" : " ✓"}`);
  for (const t of unknownTiny.slice(0, 8)) {
    console.log(`    ${t.view}/${t.route} ${t.tag}.${t.cls} ${t.w}x${t.h} "${(t.text || "").slice(0, 20)}"`);
  }
}

console.log(`\n布局缺陷（独立指标）: 共 ${layoutTotal} 处`);if (!layoutTotal) {
  console.log("  无");
} else {
  const KIND = [
    ["kvSplit", "键值被拆成两行"],
    ["panelSparse", "面板内容过空"],
    ["gridFlat", "多栏网格未生效"],
    ["overlap", "元素重叠"],
    ["truncated", "文本被截断"],
    ["cellOverflow", "单元格内容溢出"],
    ["extremeAspect", "极端宽高比（文字逐字竖排）"],
    ["gapOutlier", "间距不一致"],
    ["wideUnbounded", "宽屏内容未收窄"],
  ];
  for (const [k, label] of KIND) {
    const hits = report.filter((r) => r.layout?.counts?.[k]);
    if (!hits.length) continue;
    console.log(`  ${label}: ${hits.reduce((s, r) => s + r.layout.counts[k], 0)} 处（${hits.length} 个视口/路由）`);
    for (const r of hits.slice(0, 4)) {
      const sample = (r.layout[k] || []).slice(0, 2).map((x) => JSON.stringify(x)).join(" ");
      console.log(`     ${(r.view + "/" + r.route).padEnd(26)} ${sample.slice(0, 130)}`);
    }
  }
}
