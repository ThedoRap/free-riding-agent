/**
 * KimiWork 面板内易盾桥（2026-11-24 自 940ade4 的旧 accounts.js 原样搬回）
 *
 * ── 为什么会有这个文件
 *   SendVerifyCode 必带易盾 validate（缺则 REASON_ACCOUNT_CAPTCHA_VERIFY_FAILED / 20101）。
 *   validate 只能由易盾 SDK 在**真实浏览器**里算出 —— 面板页本身就是真实浏览器，
 *   所以把官方 SDK 原样搬进来跑：网络层 shim 把 SDK 的请求改写到网关的易盾
 *   透明代理（gateway/kimiwork-captcha.js，referer 改写为 kimi.com 以过域绑定），
 *   SDK 代码一字节不改。无感直过；被风控时滑块就地弹出，拖完继续。
 *
 * ── 它为什么曾丢失（这次的根因）
 *   ba65e5b「C3 完成 —— accounts 路由切到 pages-v2 + 删旧实现」把旧 accounts.js
 *   整个删了，这段桥**没有搬进 pages-v2 / login-actions.js**。后端
 *   `kimiworkSendSms(phone, cc, captcha)`、透明代理、loader（vendors/yidun-captcha.js）、
 *   路由全都在 —— 唯独把它们连起来的桥丢了。于是 sendKimiworkSms 只发 { phone }，
 *   validate 永远为空，短信登录从那天起 100% 失败。
 *
 * ── 两个实测结论（REVERSE.md §8.8，照抄不要改）
 *   ① bind 模式的「点击自动校验」不生效（click 到达也不发 check）；
 *      `instance.verify()` 直调立刻走 check。
 *   ② `verify()` 只能在 `mode:"bind"` + intellisense 下调（popup 下抛
 *      "verify function could only be invoked in intellisense and mode is bind"）。
 *   所以：mode 用 bind，bindElement 挂一个用户永远点不到的隐藏按钮，
 *   真正触发靠「发送验证码」处理器里显式调 verify()。
 */

import { withGatewayAuth } from "../core/api.js";

/** captchaId 来自 kimi.com 官方页 getconf 调用（REVERSE.md §8.7）。 */
const KIMIWORK_CAPTCHA_ID = "2752f01d87dc45948de1a1e0ac2b7160";

/** 易盾 SDK 实际会请求的全部主机（与 gateway/kimiwork-captcha.js 的白名单同集）。 */
const YIDUN_HOST_RE = /^(c\.dun\.163\.com|c-v6\.dun\.163\.com|c\.dun\.163yun\.com|cstaticdun(?:-v6|1)?\.126\.net|ir-sdk\.dun\.163(?:yun)?\.com|da\.dun\.163\.com)$/;

/** 一次校验的最长等待（滑块要人来拖）。 */
const VERIFY_TIMEOUT_MS = 3 * 60_000;

let kwYidun = null;

/** 易盾域名 → 走网关透明代理的同源路径；其它地址原样返回。 */
function kimiworkRewriteUrl(u) {
  try {
    const abs = new URL(u, location.href);
    if (YIDUN_HOST_RE.test(abs.hostname)) {
      return `/api/accounts/kimiwork/captcha/${abs.hostname}${abs.pathname}${abs.search}`;
    }
  } catch { /* 相对地址等交给原逻辑 */ }
  return u;
}

/**
 * 给一个已被改写的 SDK 请求算头：只有**同源**才补网关鉴权头。
 *
 * ★ 2026-11-27（批 K）：被改写到 `/api/accounts/kimiwork/captcha/*` 的请求
 *   必须补上网关鉴权头。控制面守卫只认 `Authorization: Bearer` 或面板会话
 *   cookie；「只用环境变量 GATEWAY_API_KEY」的部署下，易盾 SDK 自己不带任何
 *   凭据 → 401，滑块永远出不来。SDK 代码不能改，只能在改写处补头
 *   （query 里放密钥会进访问日志，明确不选）。
 *
 * ★ 返工（审查第 4 条）：同源判定走 core 的 `withGatewayAuth` 单点。
 * ★ 没有可补的头时返回 `null` → 调用方原样转发，与改前逐字段一致。
 *
 * @param {string} target 改写后的目标
 * @param {HeadersInit} [base] 调用方自己的头
 * @returns {Headers|null}
 */
function proxyAuthHeaders(target, base) {
  const merged = new Headers(base || undefined);
  const auth = withGatewayAuth(target, Object.fromEntries(merged.entries()));
  if (!Object.keys(auth).some((key) => key.toLowerCase() === "authorization")) return null;
  return new Headers(auth);
}

/**
 * 网络层 shim：SDK 的三类出站请求都改写到代理。
 * 幂等（按 window 上的标记）。只改写易盾域名的请求，面板自己的 API 一律不受影响。
 */
function installKimiworkNetworkShim() {
  if (window.__kwYidunShim) return;
  window.__kwYidunShim = true;
  const scriptDesc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, "src");
  Object.defineProperty(HTMLScriptElement.prototype, "src", {
    set(v) { scriptDesc.set.call(this, kimiworkRewriteUrl(String(v))); },
    get() { return scriptDesc.get.call(this); },
    configurable: true,
  });
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    const rewritten = kimiworkRewriteUrl(String(url));
    const result = origOpen.call(this, method, rewritten, ...rest);
    // open 之后才允许 setRequestHeader；只在真被改写时补，面板自身请求不受影响。
    // ★ 易盾 SDK 主要走 XHR（审查探针实测），这条才是真实路径。
    if (rewritten !== String(url)) {
      const headers = proxyAuthHeaders(rewritten, undefined);
      if (headers) {
        for (const [key, value] of headers.entries()) {
          try {
            this.setRequestHeader(key, value);
          } catch { /* 忽略：不改变 SDK 原行为 */ }
        }
      }
    }
    return result;
  };
  const origFetch = window.fetch?.bind(window);
  if (origFetch) {
    window.fetch = (input, init) => {
      if (typeof input !== "string") return origFetch(input, init);
      const rewritten = kimiworkRewriteUrl(input);
      if (rewritten === input) return origFetch(input, init);
      const headers = proxyAuthHeaders(rewritten, init?.headers);
      return headers ? origFetch(rewritten, { ...init, headers }) : origFetch(rewritten, init);
    };
  }
}

/**
 * 确保易盾组件已就绪（加载 loader → init → 拿 instance）。重复调用返回同一个 Promise。
 *
 * @returns {Promise<{instance:object, verify:(onProgress?:(msg:string)=>void)=>Promise<{ok:boolean,validate?:string,genTime?:number,message?:string}>}>}
 */
export function ensureKimiworkCaptcha() {
  if (kwYidun) return kwYidun.ready;
  installKimiworkNetworkShim();

  // 挑战弹层容器：固定悬浮在视口下方居中（平时为空不可见，出滑块时就地弹出）
  let box = document.getElementById("kimiwork-captcha-box");
  if (!box) {
    box = document.createElement("div");
    box.id = "kimiwork-captcha-box";
    box.style.cssText = "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483000;max-width:340px";
    document.body.appendChild(box);
  }
  // bindElement：屏外隐藏按钮（display:none 会让部分弹层不渲染，用位移）
  let bindHost = document.getElementById("kimiwork-captcha-bindhost");
  if (!bindHost) {
    bindHost = document.createElement("div");
    bindHost.id = "kimiwork-captcha-bindhost";
    bindHost.style.cssText = "position:fixed;left:-9999px;top:0;width:1px;height:1px;overflow:hidden";
    const bindBtn = document.createElement("button");
    bindBtn.type = "button";
    bindHost.appendChild(bindBtn);
    document.body.appendChild(bindHost);
  }

  const state = { instance: null, waiter: null, lastResult: null, lastAt: 0 };
  const onVerify = (err, data) => {
    const result = err || !data?.validate
      ? { ok: false, message: err?.message || "人机校验未通过，请重试" }
      : { ok: true, validate: data.validate, genTime: Math.floor(Date.now() / 1000) };
    state.lastResult = result;
    state.lastAt = Date.now();
    if (state.waiter) {
      state.waiter(result);
      state.waiter = null;
    }
  };

  const ready = new Promise((resolve, reject) => {
    const start = () => {
      window.initNECaptchaWithFallback(
        {
          captchaId: KIMIWORK_CAPTCHA_ID,
          mode: "bind",
          element: box,
          bindElement: document.querySelector("#kimiwork-captcha-bindhost button"),
          language: "zh-CN",
          onVerify,
        },
        (instance) => {
          state.instance = instance;
          resolve({
            instance,
            /**
             * 触发一次校验（无感 → 失败弹滑块），返回 onVerify 结果。
             * onProgress：滑块弹出/消失时回调，让外层把状态文案说清楚，避免「卡住」错觉。
             */
            verify: (onProgress) => {
              const report = (msg) => { try { onProgress && onProgress(msg); } catch { /* UI 异常不影响校验 */ } };
              let sliderWatch = null;
              try {
                state.lastResult = null;
                // 上次被 abort() 藏起来的容器要恢复，否则滑块永远不显示
                box.hidden = false;
                state.instance.verify();
              } catch (err) {
                return Promise.resolve({ ok: false, message: `人机校验触发失败：${err?.message || err}` });
              }
              // 每 800ms 看一眼：滑块出现 → 提示拖动；结束/超时停止监视
              sliderWatch = setInterval(() => {
                const slider = document.querySelector(".yidun_slider, .yidun_btn");
                if (slider) report("滑块已弹出，请拖动完成验证（约 3 分钟内有效）");
              }, 800);
              return new Promise((r) => {
                state.waiter = (value) => {
                  clearInterval(sliderWatch);
                  r(value);
                };
                setTimeout(() => {
                  if (state.waiter) {
                    const fn = state.waiter;
                    state.waiter = null;
                    fn({ ok: false, message: "人机校验超时，请重试" });
                  }
                }, VERIFY_TIMEOUT_MS);
              });
            },
          });
        },
        (err) => reject(new Error(`易盾组件初始化失败：${err?.message || "unknown"}`)),
      );
    };
    if (window.initNECaptchaWithFallback) start();
    else {
      const loader = document.createElement("script");
      loader.src = "/assets/vendors/yidun-captcha.js";
      loader.onload = start;
      loader.onerror = () => reject(new Error("易盾 SDK 加载失败（/assets/vendors/yidun-captcha.js）"));
      document.head.appendChild(loader);
    }
  });
  /**
   * 中止进行中的校验（关弹层 / 切渠道 / 返回目录时调）。
   *
   * ★ 2026-11-24 审查 B6：弹层化之后，用户可能在校验到一半关掉弹层 ——
   *   滑块挂在 document.body 上不会跟着弹层消失（最长浮 3 分钟），
   *   挂起的 verify() Promise 也不会返回（调用方的 in-flight 守卫一直占着，
   *   重开弹层再点「发送验证码」静默无响应）。
   *   这里主动了结：waiter 以「已取消」返回（它内部会 clearInterval）、藏起滑块。
   *   幂等：没有进行中的校验时什么都不做。
   *   ★ 必须定义在这个闭包里：它要读 state / box（都是 ensureKimiworkCaptcha 的局部变量）。
   */
  const abort = () => {
    if (state.waiter) {
      const fn = state.waiter;
      state.waiter = null;
      fn({ ok: false, message: "人机校验已取消" });
    }
    if (box) box.hidden = true;
  };
  // 失败不缓存：下次点「发送验证码」允许重新尝试（SDK 偶发加载失败不该永久锁死）
  ready.catch(() => { kwYidun = null; });
  kwYidun = { ready, abort };
  return ready;
}

/**
 * 中止进行中的校验（对外的模块级入口，关弹层 / 切渠道 / 返回目录时调）。
 * 桥还没初始化过（或上次 init 失败已清缓存）时是 no-op —— 没有可中止的东西。
 */
export function abortKimiworkCaptcha() {
  try { kwYidun?.abort?.(); } catch { /* 中止失败不影响关弹层 */ }
}
