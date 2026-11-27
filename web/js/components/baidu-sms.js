import { apiPost, apiBlob } from "../api.js";
import { withGatewayAuth } from "../core/api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, loginPoints, currentLoginRelayId } from "./login-ui.js";

/**
 * 百度通行证短信验证码登录卡片（DuMate / KukuAI）。
 *
 * 纯 HTTP：服务端按渠道建立会话（gid / bdstoken），并生成官方页面要求的
 * moonshad / moonshadV3 风控字段。百度在发码前可能要求填一张图形验证码 ——
 * 这里**不破解**，而是把图片原样显示给用户填，与在官网页面上操作完全一致。
 */

const sessions = new Map(); // provider → state
let captchaObjectUrl = null;
let fingerprintPromise = null;
let mkdClientsPromise = null;
let mkdClientsProvider = "";
const BAIDU_AK = "1e3f2dd1c81f2075171a547893391274";

function rewriteBaiduSdkUrl(value) {
  const url = new URL(String(value), window.location.href);
  const isCap = url.hostname === "passport.baidu.com" && (url.pathname === "/viewlog" || url.pathname.startsWith("/cap/"));
  const isXlab = url.hostname === "xlab.baidu.com" && url.pathname === "/jnmq";
  if (!isCap && !isXlab) return String(value);
  return `/api/accounts/baidu/browser-proxy?provider=${encodeURIComponent(window.__baiduSdkProvider || "dumate")}&sdkSession=${encodeURIComponent(window.__baiduSdkSession)}&url=${encodeURIComponent(url.href)}`;
}

/**
 * 给一个已被改写的 SDK 请求算头：同源才补网关鉴权头。
 *
 * ── 为什么需要（批 K，2026-11-27）
 *   shim 把百度 SDK 的 `/viewlog`、`/cap/*` 改写到本网关的
 *   `/api/accounts/baidu/browser-proxy`。控制面守卫只认 `Authorization: Bearer`
 *   （或面板会话 cookie）。面板登录形态下 cookie 同源自动带上还能过；
 *   「只用环境变量 GATEWAY_API_KEY」的形态下 SDK 不会带任何凭据 → 401。
 *   SDK 代码不能改，只能在改写处补头。
 *
 * ── 返工（审查 P2-1 / 第 4 条）
 *   · 合并基必须尊重 fetch 规范：**init.headers 优先于 Request.headers**。
 *     原实现只在 Request 分支拿 `input.headers` 当基，把调用方的 init.headers
 *     整体丢掉（无密钥的 A/B 实测：SDK 发的 X-Init-H 被换成 X-Req-H）。
 *   · 只在同源时补（withGatewayAuth）——改写目标是本网关，但把「同源才带」
 *     做成单点，将来 rewrite 规则写错也不会把密钥发给外域。
 *
 * ★ 没有可补的鉴权头时返回 `null`：调用方必须**原样转发**（连 init 引用都不换），
 *   这样「面板登录形态 / 未登录」与改前逐字段一致（返工 P2-1 的 A/B 断言）。
 *
 * @param {string} target 改写后的目标地址（用于同源判定）
 * @param {HeadersInit} [base] 调用方自己的头（必须先保留）
 * @returns {Headers|null}
 */
function proxyAuthHeaders(target, base) {
  const merged = new Headers(base || undefined);
  const auth = withGatewayAuth(target, Object.fromEntries(merged.entries()));
  const hasAuth = Object.keys(auth).some((key) => key.toLowerCase() === "authorization");
  if (!hasAuth) return null;
  return new Headers(auth);
}

function installBaiduSdkProxy(provider) {
  window.__baiduSdkProvider = provider;
  if (!window.__baiduSdkSession) {
    window.__baiduSdkSession = window.crypto?.randomUUID?.() || `bd-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
  if (window.__baiduSdkProxyInstalled) return;
  window.__baiduSdkProxyInstalled = true;
  const originalFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (typeof input === "string" || input instanceof URL) {
      const rewritten = rewriteBaiduSdkUrl(input);
      if (rewritten === String(input)) return originalFetch(input, init);
      const headers = proxyAuthHeaders(rewritten, init?.headers);
      return originalFetch(rewritten, headers ? { ...init, headers } : init);
    }
    if (input instanceof Request) {
      const rewritten = rewriteBaiduSdkUrl(input.url);
      if (rewritten !== input.url) {
        // ★ fetch(request, init) 的规范是 init.headers **覆盖** request.headers；
        //   改前是 `originalFetch(new Request(rewritten, input), init)` —— 也就是
        //   「有 init.headers 就只用它，没有才用 Request 自带的」。这里保持同一优先级：
        //     有 init.headers → 以它为基（叠鉴权头）
        //     无 init.headers → 以 input.headers 为基（叠鉴权头）
        const base = init?.headers !== undefined ? init.headers : input.headers;
        const headers = proxyAuthHeaders(rewritten, base);
        const nextRequest = new Request(rewritten, input);
        return headers ? originalFetch(nextRequest, { ...init, headers }) : originalFetch(nextRequest, init);
      }
    }
    return originalFetch(input, init);
  };
  const originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...args) {
    const rewritten = rewriteBaiduSdkUrl(url);
    const result = originalOpen.call(this, method, rewritten, ...args);
    // open 之后才能 setRequestHeader；只有真被改写到 /api/* 时才补。
    // ★ 这是**真实路径**：百度 SDK 走 jQuery 的 XHR / JSONP（审查探针实测
    //   cap/init、check?a=1 都是 XHR），只在 fetch 分支补头等于没补。
    if (rewritten !== String(url)) {
      const headers = proxyAuthHeaders(rewritten, undefined);
      if (headers) {
        for (const [key, value] of headers.entries()) {
          try {
            this.setRequestHeader(key, value);
          } catch { /* 已发送等异常：忽略，SDK 自己的行为不受影响 */ }
        }
      }
    }
    return result;
  };
  const descriptor = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, "src");
  if (descriptor?.set) {
    Object.defineProperty(HTMLScriptElement.prototype, "src", {
      ...descriptor,
      set(value) {
        descriptor.set.call(this, rewriteBaiduSdkUrl(value));
      },
    });
  }
  const originalSetAttribute = HTMLScriptElement.prototype.setAttribute;
  HTMLScriptElement.prototype.setAttribute = function (name, value) {
    return originalSetAttribute.call(this, name, name.toLowerCase() === "src" ? rewriteBaiduSdkUrl(value) : value);
  };
}

function loadVendor(src, ready) {
  if (ready()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = false;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`百度登录组件加载失败：${src}`));
    document.head.appendChild(script);
  });
}

function withTimeout(promise, label, ms = 25000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 初始化超时`)), ms)),
  ]);
}

async function loadBaiduFuid() {
  if (!fingerprintPromise) {
    fingerprintPromise = (async () => {
      await loadVendor("/assets/vendors/baidu-fingerprint.js", () => typeof window.passFingerPrint === "function");
      const value = window.passFingerPrint?.() || {};
      const fuid = String(value.fuid || "");
      if (!/^[0-9a-f]{32}$/i.test(fuid)) throw new Error("百度指纹组件未返回有效 fuid");
      return fuid;
    })();
    fingerprintPromise.catch(() => {
      fingerprintPromise = null;
    });
  }
  return fingerprintPromise;
}

async function loadMkdClients(provider) {
  installBaiduSdkProxy(provider);
  if (mkdClientsProvider !== provider) {
    mkdClientsProvider = provider;
    mkdClientsPromise = null;
  }
  if (!mkdClientsPromise) {
    mkdClientsPromise = (async () => {
      await loadVendor("/assets/vendors/baidu-dv.js", () => Boolean(window.LG_DV_ARG?.dvjsInput));
      await loadVendor("/assets/vendors/baidu-mkd.js", () => Boolean(window.PassMachine?.mkd));
      await loadVendor("/assets/vendors/baidu-mkd-v2.js", () => Boolean(window.sdkMachine));
      let mkdReady;
      let v2Ready;
      let mkdReject;
      let v2Reject;
      const mkdReadyPromise = new Promise((resolve, reject) => {
        mkdReady = resolve;
        mkdReject = reject;
      });
      const v2ReadyPromise = new Promise((resolve, reject) => {
        v2Ready = resolve;
        v2Reject = reject;
      });
      const mkd = new window.PassMachine.mkd({
        maskModule: true,
        ak: BAIDU_AK,
        verifySuccessFn: () => {},
        closeFn: () => {},
        initApiSuccessFn: () => mkdReady(),
        initApiErrorFn: (error) => mkdReject(new Error(error?.msg || "百度人机校验初始化失败")),
      });
      const v2 = new window.sdkMachine({
        ak: BAIDU_AK,
        deviceType: "wap",
        hasClose: true,
        scene: "login",
        verifySuccessFn: () => {},
        errorFn: (error) => v2Reject(new Error(error?.message || "百度人机校验 v2 初始化失败")),
        closeEvent: () => true,
        initApiSuccessFn: () => v2Ready(),
      });
      await Promise.all([withTimeout(mkdReadyPromise, "百度人机校验"), withTimeout(v2ReadyPromise, "百度人机校验 v2")]);
      return { mkd, v2 };
    })();
    mkdClientsPromise.catch(() => {
      mkdClientsPromise = null;
    });
  }
  return mkdClientsPromise;
}

export async function loadBaiduLoginProof(provider) {
  const [fuid, clients] = await Promise.all([loadBaiduFuid(), loadMkdClients(provider)]);
  const [legacy, current] = await Promise.all([
    new Promise((resolve) => clients.mkd.postData(resolve)),
    clients.v2.getDataAsync(),
  ]);
  let dv = "";
  for (let attempt = 0; attempt < 50 && !dv; attempt += 1) {
    dv = String(window.LG_DV_ARG?.dvjsInput || "");
    if (!dv) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const proof = {
    fuid,
    ds: String(legacy?.ds || ""),
    tk: String(legacy?.tk || ""),
    s: String(current?.ds || ""),
    k: String(current?.tk || ""),
    dv,
    screen: `${window.screen.width}${window.screen.height}`,
    userAgent: window.navigator.userAgent,
    sdkSession: window.__baiduSdkSession,
  };
  if (Object.values(proof).some((value) => !value)) {
    throw new Error("百度人机校验组件未返回完整参数，请刷新页面后重试");
  }
  return proof;
}

function currentOf(provider) {
  return sessions.get(provider) || null;
}

export function stopBaiduSms(provider) {
  const key = provider;
  const state = sessions.get(key);
  if (state) {
    state.stopped = true;
    if (state.timer) clearTimeout(state.timer);
    sessions.delete(key);
  }
  if (captchaObjectUrl) {
    URL.revokeObjectURL(captchaObjectUrl);
    captchaObjectUrl = null;
  }
}

export function isBaiduSmsActive(provider) {
  const state = sessions.get(provider);
  return Boolean(state && !state.stopped);
}

/** 短信登录的正文（不含卡片外壳），供「多方式合并成一张卡」复用。 */
export function baiduSmsBody(provider) {
  if (typeof window !== "undefined") {
    installBaiduSdkProxy(provider);
    loadMkdClients(provider).catch(() => {});
  }
  const state = currentOf(provider);
  return `
      <div class="form-row"><label>手机号</label>
        <input type="tel" data-bdsms-phone value="${esc(state?.phone || "")}" placeholder="11 位手机号" autocomplete="username">
      </div>
      <div data-bdsms-captcha hidden>
        <div class="form-row"><label>图形验证码</label>
          <div style="display:flex;gap:8px;align-items:center">
            <img data-bdsms-captcha-img alt="图形验证码" style="height:38px;border-radius:6px;background:#fff;cursor:pointer" title="点击刷新">
            <input type="text" data-bdsms-captcha-code placeholder="图中字符" style="flex:1" autocomplete="off" maxlength="6">
          </div>
        </div>
      </div>
      <button type="button" class="btn btn-secondary btn-block" data-act="sms-send" data-provider="${esc(provider)}" data-bdsms-send>
        ${icon("link", 14)} ${state?.sent ? "重新发送验证码" : "发送验证码"}
      </button>
      <div class="form-row" style="margin-top:10px"><label>短信验证码</label>
        <input type="text" inputmode="numeric" data-bdsms-code placeholder="短信验证码" autocomplete="one-time-code">
      </div>
      <button type="button" class="btn btn-primary btn-block" data-act="sms-submit" data-provider="${esc(provider)}" data-bdsms-verify>${icon("check", 14)} 登录并加入账号池</button>
      <div data-bdsms-accounts hidden style="display:flex;flex-direction:column;gap:8px"></div>
      ${loginStatus("", "", "data-bdsms-status")}`;
}

/** 短信方式的要点列表。 */
export function baiduSmsPoints(provider) {
  const isDuMate = provider === "dumate";
  return [
    "签名与模板按当前渠道官方登录页生成（KukuAI=genflowpro，DuMate=bceplat）",
    "若要求图形验证码，直接填图里字符即可（不需打开浏览器）",
    isDuMate
      ? "登录后会完成 BCE postlogin 与 CAS 同步，再用 DuMate token/get 校验"
      : "KukuAI 使用 genflowpro 模板建立业务会话，不混用 DuMate/BCE Cookie",
  ];
}

export function renderBaiduSmsCard(provider) {
  const isDuMate = provider === "dumate";
  return loginShell({
    title: isDuMate ? "DuMate · 短信登录" : "KukuAI · 短信登录",
    desc: "手机号 + 短信验证码，服务端直连百度通行证（不需要浏览器）",
    method: "sms",
    attrs: `data-bdsms-provider="${esc(provider)}"`,
    body: `${baiduSmsBody(provider)}${loginPoints(baiduSmsPoints(provider))}`,
  });
}

function setStatus(provider, message, tone = "") {
  const state = currentOf(provider);
  if (state) state.message = message;
  const el = document.querySelector(`[data-bdsms-provider="${provider}"] [data-bdsms-status]`);
  if (!el) return;
  el.hidden = !message;
  el.textContent = message || "";
  el.className = `login-status${tone ? ` is-${tone}` : ""}`;
}

async function ensureSession(provider, fuid = "", screen = "", userAgent = "", sdkSession = "") {
  let state = currentOf(provider);
  if (state && !state.stopped && state.sessionId) return state;
  state = { provider, sessionId: null, stopped: false, sent: false, phone: "", message: "" };
  sessions.set(provider, state);
  const relayId = currentLoginRelayId();
  const data = await apiPost("/api/accounts/baidu/login/start", { provider, fuid, screen, userAgent, sdkSession, relayId });
  if (state.stopped) return null;
  state.relayId = relayId;
  state.sessionId = data.sessionId;
  return state;
}

/** 显示（或刷新）图形验证码。 */
async function showCaptcha(provider) {
  const state = await ensureSession(provider);
  if (!state) return;
  const box = document.querySelector(`[data-bdsms-provider="${provider}"] [data-bdsms-captcha]`);
  const img = document.querySelector(`[data-bdsms-provider="${provider}"] [data-bdsms-captcha-img]`);
  if (!box || !img) return;
  try {
    const blob = await apiBlob(`/api/accounts/baidu/login/captcha?sessionId=${encodeURIComponent(state.sessionId)}`);
    const next = URL.createObjectURL(blob);
    img.src = next;
    if (captchaObjectUrl) URL.revokeObjectURL(captchaObjectUrl);
    captchaObjectUrl = next;
    box.hidden = false;
  } catch (err) {
    setStatus(provider, `图形验证码获取失败：${err?.message || ""}`, "warn");
  }
}

export async function sendBaiduSms(provider) {
  const card = document.querySelector(`[data-bdsms-provider="${provider}"]`);
  const phone = card?.querySelector("[data-bdsms-phone]")?.value.trim() || "";
  if (!/^1[3-9]\d{9}$/.test(phone)) {
    toast.error("请填写正确的 11 位手机号");
    return;
  }
  setStatus(provider, "正在通过本机人机校验并发送验证码…");
  try {
    const proof = await loadBaiduLoginProof(provider);
    const state = await ensureSession(provider, proof.fuid, proof.screen, proof.userAgent, proof.sdkSession);
    if (!state) return;
    state.phone = phone;
    const verifyCode = card?.querySelector("[data-bdsms-captcha-code]")?.value.trim() || "";
    const data = await apiPost("/api/accounts/baidu/login/sms/send", {
      sessionId: state.sessionId,
      phone,
      ...proof,
      ...(verifyCode ? { verifyCode } : {}),
      relayId: state.relayId || currentLoginRelayId(),
    });
    if (data?.needVerifyCode) {
      // 上游要求图形码：展示图片，让用户填完再点一次发送
      await showCaptcha(provider);
      setStatus(provider, "请填入图中的字符，然后再次点击发送", "warn");
      return;
    }
    state.sent = true;
    setStatus(provider, data?.message || "验证码已发送", "success");
    toast.success("验证码已发送，请查收短信");
  } catch (err) {
    const message = err?.message || "发送失败";
    if (/图形验证码|verify.?code|vcode/i.test(message)) {
      await showCaptcha(provider);
      setStatus(provider, "请填入图中的字符，然后再次点击发送", "warn");
      return;
    }
    setStatus(provider, message, "failed");
    toast.error(message);
  }
}

export async function verifyBaiduSms(provider, onSuccess) {
  const card = document.querySelector(`[data-bdsms-provider="${provider}"]`);
  const phone = card?.querySelector("[data-bdsms-phone]")?.value.trim() || "";
  const code = card?.querySelector("[data-bdsms-code]")?.value.trim() || "";
  const verifyCode = card?.querySelector("[data-bdsms-captcha-code]")?.value.trim() || "";
  if (!phone || !code) {
    toast.error("请填写手机号与短信验证码");
    return;
  }
  const state = currentOf(provider);
  if (!state?.sessionId) {
    toast.error("请先发送验证码");
    return;
  }
  setStatus(provider, "正在校验并登录…");
  try {
    const data = await apiPost("/api/accounts/baidu/login/sms/verify", {
      sessionId: state.sessionId,
      phone,
      code,
      provider,
      ...(verifyCode ? { verifyCode } : {}),
      relayId: state.relayId || currentLoginRelayId(),
    });
    // err_no=400704：手机号关联多个百度账号 —— 就地渲染账号选择
    if (data?.needAccountSelect) {
      state.onSuccess = onSuccess;
      renderAccountPicker(provider, data.users || []);
      setStatus(provider, data.message || "该手机号关联了多个百度账号，请选择", "warn");
      if ((data.users || []).length === 0) {
        toast.error("该手机号关联了多个百度账号，但列表获取失败，请稍后重试");
      }
      return;
    }
    setStatus(provider, "登录成功，账号已入池", "success");
    toast.success(`${provider === "dumate" ? "DuMate" : "KukuAI"} 账号已加入账号池`);
    stopBaiduSms(provider);
    if (onSuccess) onSuccess(data?.account);
  } catch (err) {
    setStatus(provider, err?.message || "登录失败", "failed");
    toast.error(err?.message || "登录失败");
  }
}

/** 400704 二选一：把关联账号渲染成按钮列表（选中即完成登录入池）。 */
function renderAccountPicker(provider, users) {
  const card = document.querySelector(`[data-bdsms-provider="${provider}"]`);
  if (!card) return;
  const slot = card.querySelector("[data-bdsms-accounts]");
  if (!slot) return;
  slot.hidden = false;
  slot.innerHTML = users
    .map((u) => {
      const name = u.displayname || `账号 ${u.seckey}`;
      const recent = Number(u.recentLogin) ? "（上次登录）" : "";
      return `<button type="button" class="btn btn-secondary btn-block" data-bdsms-choose="${esc(String(u.seckey))}">
        ${icon("check", 13)} 使用账号：${esc(name)}${recent}
      </button>`;
    })
    .join("");
}

/** 用户选中关联账号 → 完成登录入池。 */
export async function chooseBaiduSecondCard(provider, seckey) {
  const state = currentOf(provider);
  if (!state?.sessionId) {
    toast.error("登录会话已失效，请重新发送验证码");
    return;
  }
  setStatus(provider, "正在登录选中的账号…");
  try {
    const data = await apiPost("/api/accounts/baidu/login/choose", {
      sessionId: state.sessionId,
      seckey,
      provider,
      relayId: state.relayId || currentLoginRelayId(),
    });
    setStatus(provider, "登录成功，账号已入池", "success");
    toast.success(`${provider === "dumate" ? "DuMate" : "KukuAI"} 账号已加入账号池`);
    const done = state.onSuccess;
    stopBaiduSms(provider);
    if (done) done(data?.account);
  } catch (err) {
    setStatus(provider, err?.message || "关联账号登录失败", "failed");
    toast.error(err?.message || "关联账号登录失败");
  }
}
