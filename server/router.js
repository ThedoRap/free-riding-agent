/**
 * 纯函数路由表（console-frontend-design §2）：method+path 模式 → handler（含 :id 参数提取）。
 */

/** 注册路由：addRoute("GET", "/api/relays/:id", fn) */
export function createRouter() {
  const routes = [];

  function addRoute(method, pattern, handler) {
    const keys = [];
    const regexText = pattern
      .split("/")
      .map((seg) => {
        if (seg.startsWith(":")) {
          keys.push(seg.slice(1));
          return "([^/]+)";
        }
        return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      })
      .join("/");
    routes.push({ method, pattern, regex: new RegExp(`^${regexText}$`), keys, handler });
  }

  /** 匹配。返回 { handler, params } 或 null */
  function match(method, pathname) {
    for (const route of routes) {
      if (route.method !== method) continue;
      const m = route.regex.exec(pathname);
      if (!m) continue;
      const params = {};
      route.keys.forEach((key, i) => {
        params[key] = decodeURIComponent(m[i + 1]);
      });
      return { handler: route.handler, params, pattern: route.pattern };
    }
    return null;
  }

  return { addRoute, match, routes };
}
