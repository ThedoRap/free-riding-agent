import { apiPost, apiGet } from "../api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { loginShell, loginStatus, loginPoints, currentLoginRelayId } from "./login-ui.js";
import { legacyDom } from "./dom-adapter.js";

/**
 * AutoClaw 国际版 OAuth 卡片（Zai / Google）。
 *
 * ── 为什么国际版要单独一张卡 ────────────────────────────────
 * 两个地区的官方登录方式不一样：国内版只有手机验证码，国际版只有 OAuth
 * （它的登录页在海外构建里把手机表单当死代码消除了）。国际版用户大量是用
 * Google / 邮箱注册、没绑手机号的人，给他们手机验证码入口等于给一个必然
 * 失败的按钮。
 *
 * ── 阿里云验证码：★ 2026-11-22 改为**内嵌官方 SDK 自动取参**
 *
 *   第一版让用户「自己在浏览器过一次，再去开发者工具 Network 里找
 *   ali_captcha_verify_param 粘回来」—— 对不熟 F12 的人等于没写，
 *   而且后端早就有 `/api/accounts/autoclaw/oauth/config` 能返回
 *   `scene_id` / `prefix` / `region`（实测拿到 18vhnjxl / sq51tr / ga），
 *   等于「能自动拿却让人手工翻」。
 *
 *   现在的做法（对齐参考实现 raccoon-login-page.ts，也与本仓
 *   「验证码内嵌面板弹出」的既定偏好一致）：
 *     ① 前端调 config 拿 sceneId/prefix
 *     ② 加载阿里云官方脚本 https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js
 *     ③ window.initAliyunCaptcha({ mode: "popup", ... }) 挂到按钮上
 *     ④ 用户过完滑块 → captchaVerifyCallback 拿到 param → 直接调 start
 *   全程不出面板、不需要开发者工具。
 *
 *   ⚠️ 降级路径必须保留：脚本被墙/离线时 initAliyunCaptcha 不存在，
 *      此时回落到「手工粘贴参数」的输入框（隐藏在 details 里）。
 *      不能因为没有网络就让人完全无法登录。
 *
 * ── 回调链接仍需手动粘贴
 *   回调地址是 `http://localhost:18432/auth/callback-{zai|google}`，
 *   那是**用户自己电脑**的 localhost，网关收不到，所以让他把地址栏粘回来
 *   （与 Accio / CodeArts / Trae 同一手法）。这一点没变。
 */

const state = { flowId: "", authUrl: "", vendor: "zai", loading: false };

/** 阿里云验证码 SDK 的 CDN 地址（官方发布）。 */
const ALIYUN_CAPTCHA_SDK = "https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js";

/** 已缓存的 captcha 配置（避免每次点按钮都请求一次 config）。 */
let captchaConfigCache = null;

export function stopAutoclawOauth() {
  state.flowId = "";
  state.authUrl = "";
}

export function renderAutoclawOauthCard() {
  return loginShell({
    title: "AutoClaw 国际版 · 授权登录",
    desc: "Zai / Google 授权；国际版的官方主登录方式，没有手机验证码入口",
    method: "link",
    attrs: "data-acl-oauth",
    body: `
      <div class="form-row"><label>验证方式</label>
        <select class="select" data-acl-vendor>
          <option value="zai" ${state.vendor === "zai" ? "selected" : ""}>Zai 账号</option>
          <option value="google" ${state.vendor === "google" ? "selected" : ""}>Google 账号</option>
        </select>
      </div>
      <!-- ★ 阿里云验证码：SDK 挂到这个按钮上，点它会弹滑块；过完自动拿 param -->
      <button type="button" class="btn btn-primary btn-block" id="acl-captcha-btn" data-acl-start>
        ${icon("check", 14)} 验证并获取授权链接
      </button>
      <p class="form-hint" data-acl-captcha-hint>
        点上面的按钮会弹出阿里云滑块验证；验证通过后自动继续，无需复制任何参数。
      </p>
      <div data-acl-slot>
        ${state.authUrl
          ? `<div class="auth-url-row">
               <code class="auth-url">${esc(state.authUrl)}</code>
               <a class="btn btn-sm" href="${esc(state.authUrl)}" target="_blank" rel="noopener noreferrer">${icon("external", 13)} 打开</a>
             </div>
             <div class="form-row" style="margin-top:10px">
               <label>回调链接（整条粘贴）</label>
               <input type="text" data-acl-callback placeholder="http://localhost:18432/auth/callback-zai?code=...&state=...">
             </div>
             <button type="button" class="btn btn-block" data-acl-complete>${icon("check", 14)} 完成登录</button>`
          : ""}
      </div>
      ${loginStatus("", "", "data-acl-status")}
      <!-- ★ 降级通道：SDK 加载失败（离线 / CDN 被墙）时手填参数。
           默认折叠，不干扰正常流程；但不能删 —— 没有网络也得能登录。 -->
      <details class="form-details">
        <summary class="tiny muted">验证码组件加载失败？手工填写参数</summary>
        <div class="form-row" style="margin-top:8px">
          <label>阿里云验证码参数</label>
          <textarea rows="3" data-acl-captcha placeholder="ali_captcha_verify_param 的值"></textarea>
        </div>
        <button type="button" class="btn btn-block btn-sm" data-acl-start-manual>用手工参数获取授权链接</button>
      </details>
      ${loginPoints([
        "回调跳到 <code>localhost:18432</code>（<strong>打不开是正常的</strong>），把地址栏整条链接粘回来",
        "国内版不走这里：国内版官方登录方式是手机验证码，见 CN 标签页",
      ])}
    `,
  });
}

function setStatus(message, tone = "", dom = legacyDom()) {
  const el = dom.get("[data-acl-status]");
  if (!el) return;
  dom.show(el, !!message);
  dom.setText(el, message || "");
  dom.setClassName(el, `login-status${tone ? ` is-${tone}` : ""}`);
}

/**
 * 加载阿里云验证码官方 SDK（只加载一次）。
 *
 * @returns {Promise<boolean>} true = window.initAliyunCaptcha 可用
 */
export function loadAliyunCaptchaSdk() {
  if (typeof window === "undefined") return Promise.resolve(false);
  if (typeof window.initAliyunCaptcha === "function") return Promise.resolve(true);
  if (window.__aclCaptchaLoading) return window.__aclCaptchaLoading;

  window.__aclCaptchaLoading = new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = ALIYUN_CAPTCHA_SDK;
    script.async = true;
    // 失败就说失败，不吞 —— 上层据此回落到手工填写
    script.onload = () => resolve(typeof window.initAliyunCaptcha === "function");
    script.onerror = () => resolve(false);
    document.head.appendChild(script);
  });
  return window.__aclCaptchaLoading;
}

/**
 * 取验证码配置（sceneId / prefix）。带进程内缓存。
 *
 * 后端 `/api/accounts/autoclaw/oauth/config` 实测返回：
 *   { enabled: true, region: "ga", prefix: "sq51tr", sceneId: "18vhnjxl" }
 */
async function autoclawCaptchaConfig() {
  if (captchaConfigCache) return captchaConfigCache;
  const data = await apiGet("/api/accounts/autoclaw/oauth/config?provider=autoclaw-global");
  if (!data?.sceneId || !data?.prefix) {
    throw new Error("上游没有返回验证码配置（sceneId/prefix）");
  }
  captchaConfigCache = data;
  return data;
}

/**
 * 初始化内嵌滑块，返回一个「等用户过完滑块」的 Promise。
 *
 * 设计要点：
 *   · 每次调用都重新 init：SDK 的实例与元素绑定，复用会让第二次点击无反应。
 *   · 用户关掉弹窗（不给 param）时不能永远挂着 —— popup 模式没有取消回调，
 *     所以这里**不设超时**而是把「拿不到参数」交给调用方的降级路径：
 *     用户关掉弹窗后可以再点一次，或展开 details 手填。
 *   · 参数一到就 resolve，后续流程与「手填」完全一致（同一个 startAutoclawOauth）。
 */
function requestCaptchaParam(cfg, button) {
  return new Promise((resolve, reject) => {
    try {
      window.initAliyunCaptcha({
        SceneId: cfg.sceneId,
        prefix: cfg.prefix,
        mode: "popup",
        element: "#acl-captcha-btn",
        button: "#acl-captcha-btn",
        captchaVerifyCallback: (param) => {
          // 必须返回这个对象，否则 SDK 认为业务校验失败
          resolve(String(param || ""));
          return { captchaResult: true, bizResult: true };
        },
        onBizResultCallback: () => null,
        getInstance: (instance) => {
          window.__aclCaptchaInstance = instance;
          return null;
        },
        slideStyle: { width: 320, height: 40 },
        language: "cn",
      });
      // init 成功但用户可能关掉弹窗 → 不 resolve，让下次点击重新 init
    } catch (err) {
      reject(new Error(`验证码组件初始化失败：${err?.message || err}`));
    }
  });
}

/**
 * 申请授权链接（主入口）。
 *
 * 流程：确认 vendor → 拉配置 + 加载 SDK → 弹滑块 → 拿到 param → 调 /start。
 * SDK 不可用时返回 false，让调用方走手工填写路径。
 *
 * @returns {Promise<"ok"|"fallback">}
 */
export async function startAutoclawOauth(onRerender, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get("[data-acl-oauth]");
  const vendor = dom.value(dom.get("[data-acl-vendor]", card)) || "zai";
  state.vendor = vendor;

  setStatus("正在准备验证码…", "", dom);
  // ① SDK + 配置（任一失败就回落到手填）
  const [sdkOk, cfg] = await Promise.all([
    loadAliyunCaptchaSdk(),
    autoclawCaptchaConfig().catch(() => null),
  ]);
  if (!sdkOk || !cfg) {
    setStatus(
      sdkOk ? "上游未返回验证码配置，请展开下方「手工填写参数」" : "验证码组件加载失败，请展开下方「手工填写参数」",
      "failed", dom,
    );
    return "fallback";
  }

  // ② 弹滑块等参数
  setStatus("请在弹窗中完成滑块验证…", "", dom);
  const button = dom.get("#acl-captcha-btn", card) || document.getElementById("acl-captcha-btn");
  let captchaParam = "";
  try {
    captchaParam = await requestCaptchaParam(cfg, button);
  } catch (err) {
    setStatus(err?.message || "验证码初始化失败", "failed", dom);
    return "fallback";
  }
  if (!captchaParam) {
    setStatus("没有拿到验证码参数，请重试或用手工填写", "failed", dom);
    return "fallback";
  }

  // ③ 与手填路径共用同一段提交流程
  return submitAutoclawOauth(captchaParam, vendor, onRerender, dom);
}

/**
 * 手工参数路径（SDK 不可用或用户主动选择）。
 */
export async function startAutoclawOauthManual(onRerender, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get("[data-acl-oauth]");
  const vendor = dom.value(dom.get("[data-acl-vendor]", card)) || "zai";
  const captchaParam = dom.value(dom.get("[data-acl-captcha]", card)).trim() || "";
  if (!captchaParam) {
    toast.error("请先填入阿里云验证码参数");
    return "fallback";
  }
  return submitAutoclawOauth(captchaParam, vendor, onRerender, dom);
}

/** 两条路径的公共提交段：调 /start，成功就打开授权页。 */
async function submitAutoclawOauth(captchaParam, vendor, onRerender, dom) {
  setStatus("正在向 AutoClaw 申请授权地址…", "", dom);
  try {
    const relayId = currentLoginRelayId();
    const data = await apiPost("/api/accounts/autoclaw/oauth/start", {
      provider: "autoclaw-global",
      vendor,
      captchaParam,
      relayId,
    });
    state.relayId = relayId;
    state.flowId = data.flowId;
    state.authUrl = data.authUrl;
    state.vendor = vendor;
    if (onRerender) onRerender();
    window.open(data.authUrl, "_blank", "noopener,noreferrer");
    toast.info("请在打开的页面完成授权，然后把地址栏链接粘回来");
    return "ok";
  } catch (err) {
    setStatus(err?.message || "获取授权地址失败", "failed", dom);
    toast.error(err?.message || "获取授权地址失败");
    return "ok";
  }
}

export async function completeAutoclawOauth(onSuccess, ctx) {
  const dom = ctx?.dom ?? legacyDom();
  const card = dom.get("[data-acl-oauth]");
  const callbackUrl = dom.value(dom.get("[data-acl-callback]", card)).trim() || "";
  if (!callbackUrl) {
    toast.error("请粘贴浏览器地址栏里的回调链接");
    return;
  }
  setStatus("正在换取凭证…", "", dom);
  try {
    const data = await apiPost("/api/accounts/autoclaw/oauth/complete", {
      flowId: state.flowId,
      callbackUrl,
      relayId: state.relayId || currentLoginRelayId(),
    });
    setStatus("登录成功，账号已入池", "success", dom);
    toast.success("AutoClaw 国际版账号已加入账号池");
    stopAutoclawOauth();
    if (onSuccess) onSuccess(data?.account);
  } catch (err) {
    setStatus(err?.message || "登录失败", "failed", dom);
    toast.error(err?.message || "登录失败");
  }
}
