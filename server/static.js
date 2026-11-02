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
      const stamp = Math.floor(stat.mtimeMs).toString(36);
      const text = body.toString("utf8");
      const stamped = text.replace(
        /(\bfrom\s*|\bimport\s*\(\s*)(["'])(\.\.?\/[^"']+?\.m?js)\2/g,
        (_m, head, quote, spec) => `${head}${quote}${spec}?v=${stamp}${quote}`
      );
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
