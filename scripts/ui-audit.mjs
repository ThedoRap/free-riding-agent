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
  { n: "desktop", w: 1440, h: 900 },
  { n: "tablet", w: 820, h: 1000 },
  { n: "mobile", w: 390, h: 844 },
];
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
      const sel = "a,button,input,select,textarea,[role=button],[tabindex]";
      // 路由容器 main#view（tabindex=-1）不是控件，它没有任何可访问名属正常。
      // 之前把它算进 noName 会逼出一种「给容器加 aria-label 消除告警」的假修法。
      const interactive = [...document.querySelectorAll(sel)]
        .filter((el) => el.offsetParent !== null)
        .filter((el) => !(el.tagName === "MAIN" && el.getAttribute("tabindex") === "-1"));
      const tiny = interactive.filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (r.height < 28 || r.width < 28); }).map(el => ({ tag: el.tagName, cls: (el.className||"").toString().slice(0,50), w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height), text: (el.textContent||"").trim().slice(0,24) }));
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
      return { hOverflow, overflowing, tinyCount: tiny.length, tiny: tiny.slice(0,10), noName: noName.slice(0,8), lowContrastCount: lowContrast.length, lowContrast: lowContrast.slice(0,12), brokenImgs: imgs.slice(0,8), headings: hOrder, scrollH: de.scrollHeight, bodyFont: getComputedStyle(document.body).fontSize, pageMetrics: (() => {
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
  if (r.tinyCount) flags.push(`tiny=${r.tinyCount}`);
  if (r.noName.length) flags.push(`noname=${r.noName.length}`);
  if (r.lowContrastCount) flags.push(`lowContrast=${r.lowContrastCount}`);
  if (r.brokenImgs.length) flags.push(`badImg=${r.brokenImgs.length}`);
  if (r.netErr.length) flags.push(`net=${r.netErr.length}`);
  if (r.pageMetrics?.longPage) flags.push(`LONG=${r.pageMetrics.screens}屏/${r.pageMetrics.contentH}px`);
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
