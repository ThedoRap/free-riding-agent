import { promises as fs } from "node:fs";
import { join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 静态文件服务（console-frontend-design §2）：web/ 服务根、MIME 表、
 * Cache-Control、路径穿越防护（resolve 后必须仍在 web/ 内——硬约束 9）。
 */

const WEB_ROOT = fileURLToPath(new URL("../web/", import.meta.url));

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

/** 路径穿越防护：normalize + 解析后必须位于服务根内 */
export function isPathInsideRoot(rootPath, candidate) {
  const resolvedRoot = normalize(rootPath + sep);
  const resolved = normalize(candidate);
  return resolved.startsWith(resolvedRoot);
}

/**
 * 给 JS 里的相对 import 打版本戳 —— **按目标文件自己的 mtime**，不是按父文件的。
 *
 * ── 为什么必须按目标文件（2026-11-17 事故）
 *   原来的写法用**当前文件**的 mtime 当戳：
 *     a.js (mtime=100) 里写 `import "./login-ui.js"` → 改写为 `./login-ui.js?v=<100>`
 *     c.js (mtime=200) 里写 `import "./login-ui.js"` → 改写为 `./login-ui.js?v=<200>`
 *   同一个 login-ui.js 就有了两个不同 URL，浏览器按 **URL** 缓存模块实例
 *   → **同一模块被实例化两次**，各自持有独立的模块级变量。
 *
 *   实测后果（本次排查）：login-ui.js 被加载成 3 个实例
 *     /js/components/login-ui.js?v=mwkd0mff
 *     /js/components/login-ui.js?v=mwjct52h
 *     /js/components/login-ui.js?v=mwjcsx5l
 *   accounts.js 调 setLoginRelayOptions() 写进实例 A，
 *   而弹层渲染走的是实例 B → 中继选择器永远渲染不出来（relaySelectHtml 恒空）。
 *   同类隐患：任何「用模块级变量做跨模块通信」的地方都会静默失效。
 *
 *   改成按**目标文件** mtime 取戳后，任何父模块引用同一个文件都会得到同一个戳，
 *   模块实例必然唯一。mtime 变化仍然会换 URL，缓存失效能力不变。
 *
 * ── 目标文件不存在时怎么办
 *   保留裸路径不改写（宁可让浏览器自己 404，也不伪造一个戳掩盖真实错误）。
 */
async function stampRelativeImports(text, fromFile) {
  const re = /(\bfrom\s*|\bimport\s*\(\s*)(["'])(\.\.?\/[^"']+?\.m?js)\2/g;
  const specs = new Set();
  for (const m of text.matchAll(re)) specs.add(m[3]);
  if (specs.size === 0) return text;

  const { dirname, resolve } = await import("node:path");
  const stamps = new Map();
  for (const spec of specs) {
    const target = resolve(dirname(fromFile), spec);
    // 穿越防护同样适用于 import 目标：只允许 web/ 内
    if (!isPathInsideRoot(WEB_ROOT, target)) continue;
    const st = await fs.stat(target).catch(() => null);
    if (st) stamps.set(spec, Math.floor(st.mtimeMs).toString(36));
  }
  if (stamps.size === 0) return text;

  return text.replace(re, (whole, head, quote, spec) => {
    const stamp = stamps.get(spec);
    return stamp ? `${head}${quote}${spec}?v=${stamp}${quote}` : whole;
  });
}

export async function serveStatic(req, res, urlPath) {
  let relative = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  let candidate;
  try {
    candidate = join(WEB_ROOT, relative);
  } catch {
    return notFound(res);
  }
  if (!isPathInsideRoot(WEB_ROOT, candidate)) {
    return notFound(res); // 穿越防护：../ 一律 404
  }
  try {
    const stat = await fs.stat(candidate);
    if (stat.isDirectory()) {
      candidate = join(candidate, "index.html");
      await fs.stat(candidate); // 不存在则落到 catch
    }
    const ext = candidate.slice(candidate.lastIndexOf(".")).toLowerCase();
    const mime = MIME[ext] || "application/octet-stream";
    let body = await fs.readFile(candidate);
    // ── JS 模块：给相对 import 打上版本戳 ──────────────────────────
    // 原生 ES 模块按 **URL** 缓存实例。index.html 的 <script> 带了 `?v=`，
    // 但 main.js → router.js → pages/accounts.js 这条链是裸相对路径，
    // 浏览器会命中磁盘缓存里的旧模块 —— 改了 accounts.js 界面却不变、
    // 点击无反应，就是这个原因。
    //
    // 修法：返回 JS 时把 `from "./x.js"` / `import("./x.js")` 改写为
    // `?v=<文件 mtime>`。mtime 一变 URL 就变，浏览器必须重新拉。
    // 只动相对路径（`./` / `../`），不动裸包名与绝对 URL。
    if (ext === ".js" || ext === ".mjs") {
      const text = body.toString("utf8");
      const stamped = await stampRelativeImports(text, candidate);
      if (stamped !== text) body = Buffer.from(stamped, "utf8");
    }
    res.writeHead(200, {
      "content-type": mime,
      // ── 静态资源一律不缓存 ──────────────────────────────────────
      // 这里曾经只写了 no-store。问题在于：ES 模块的 import 图（
      // main.js → router.js → pages/accounts.js）每一级都按 **URL** 缓存，
      // 而 `?v=` 只加在 index.html 的 <script> 上，内部 import 全是裸路径。
      // 结果是改了 accounts.js 之后，浏览器仍拿旧的模块实例 ——
      // 表现就是「界面上看不到新加的通道」「点了没反应」。
      //
      // no-store 已经能阻止新缓存，但对**改动之前**就已落盘的副本无效。
      // 同时给 no-cache + must-revalidate + max-age=0，让任何中间层
      // （浏览器磁盘缓存、公司代理）都必须回源校验。
      "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
      pragma: "no-cache",
      expires: "0",
      "x-content-type-options": "nosniff",
    });
    res.end(body);
    return true;
  } catch {
    return notFound(res);
  }
}

function notFound(res) {
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end("404 Not Found");
  return false;
}
