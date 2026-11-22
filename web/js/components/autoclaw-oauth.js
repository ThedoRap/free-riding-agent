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

const state = {
  flowId: "", authUrl: "", vendor: "zai", loading: false,
  // 阿里云滑块拿到的参数（primeAutoclawCaptcha 的回调写入）
  captchaParam: "", captchaError: "",
  /** 拿到 param 的时刻。阿里云 verifyParam 实际 TTL 约 2 分钟，过期即 630014。 */
  captchaParamAt: 0,
  // 重绘回调：SDK 从外部回调进来时拿不到调用方作用域，只能存这里
  pendingRerender: null,
  // 防重复提交（SDK 可能连续回调；每次提交都会新开浏览器标签）
  submitting: false,
};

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
 * 初始化内嵌滑块（在**卡片渲染后**调用，不是在点击时）。
 *
 * ★ 2026-11-22 三修（用户实测两症状：「弹出立马消失」+「抱歉,审核失败」）
 *
 *   两个症状是**同一个根因：同一张卡被 init 了两次**。
 *     ① 卡片渲染后 prime → SDK 绑定按钮；
 *     ② 用户点击 → SDK 弹窗（正确）；
 *     ③ 同一次点击也进了 startAutoclawOauth → 它内部又调 prime
 *        → 第二次 initAliyunCaptcha → SDK 销毁重建弹窗 → 「弹出立马消失」；
 *     ④ 弹窗被销毁时滑块没真正完成 → SDK 用空/旧 param 回调
 *        → 上游回 630014「审核失败」。
 *
 *   所以：渲染后 init（让 SDK 接管按钮）**且**同元素绝不重复 init。
 *   两条都必须成立 —— 少前一条就永远不弹，少后一条就弹了立刻消失。
 *
 * @returns {Promise<boolean>} true = SDK 已就绪并接管了按钮
 */
/**
 * 已 init 过的按钮元素。
 *
 * ★ 幂等判据必须是「**这个元素**是否 init 过」，不是全局布尔：
 *   卡片重绘会换掉元素（监听随之失效，必须允许重新 init），
 *   而同一元素被重复 init 会让 SDK 销毁并重建弹窗
 *   —— 那正是用户看到的「点了一下，滑块弹出立马消失」。
 *   WeakSet 按元素记，元素被 GC 后自动出集合，不会泄漏。
 */
const primedButtons = new WeakSet();

export async function primeAutoclawCaptcha() {
  const button = document.getElementById("acl-captcha-btn");
  // 返回 false 会让调用方重试（wire 的 primeCaptchaIfNeeded 最多 5 次）。
  // 这条路径上「元素还没进 DOM」是最常见的假失败，不要当成「SDK 坏了」。
  if (!button) return false;
  if (primedButtons.has(button)) return true;   // 同一元素：已 init 过，绝不再 init

  const sdkOk = await loadAliyunCaptchaSdk();
  if (!sdkOk) return false;
  let cfg;
  try {
    cfg = await autoclawCaptchaConfig();
  } catch {
    return false;
  }
  // 异步期间卡片可能已重绘：重新取一次；换了元素就接着用新元素
  const fresh = document.getElementById("acl-captcha-btn");
  if (!fresh) return false;
  if (primedButtons.has(fresh)) return true;
  try {
    window.initAliyunCaptcha({
      SceneId: cfg.sceneId,
      prefix: cfg.prefix,
      // ★ `region` 必须传（2026-11-22，经审查修正过表述）。
      //
      //   早先这里写的因果链「缺 region → mask 停在 aliyunCaptcha-hidden → 永不显示」
      //   **被受控实验证伪**（独立审查做了三组 A/B：带/不带 region 行为一致，
      //   都能在 ~1.5s 弹出并稳定显示）。所以那套说法不成立，已删除。
      //
      //   但 region 仍然**必须传**，理由是它在 SDK 里是真实参数：
      //     · 参与请求签名（`f = … + i.region`）；
      //     · 决定 API endpoint 池选择（`"ga" === region` 有显式分支）；
      //     · 有独立的 `regionError` 校验文案，缺省值 `"cn"`。
      //   我们的 config 返回 `"ga"`（海外），不传就会落到默认的 `"cn"` 去签名
      //   —— 这正是可能触发上游 630014「审核失败」的地方。
      region: cfg.region,
      mode: "popup",
      element: "#acl-captcha-element",
      button: "#acl-captcha-btn",
      captchaVerifyCallback: (param) => {
        // ★ 只**存**参数，不在这里发起请求 —— 这里拿不到 vendor 等上下文。
        //   存好后由用户的点击（同一次点击的后续）继续。
        state.captchaParam = String(param || "");
        state.captchaParamAt = Date.now();
        state.captchaError = "";
        // 参数到手后自动继续（用户点的是「验证并获取授权链接」，语义上
        // 他期望一步到位，不该再让他点第二次）。
        void continueAfterCaptcha();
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
    primedButtons.add(fresh);
    return true;
  } catch {
    return false;
  }
}

/**
 * 滑块通过后的续跑：用存好的 param 申请授权链接。
 *
 * 用 `state.pendingRerender` 记住重绘回调 —— 因为 captchaVerifyCallback
 * 是 SDK 从外部调进来的，拿不到调用方作用域。
 */
/** 阿里云 verifyParam 的实际有效期（后端注释记录约 2 分钟）。取 100 秒留余量。 */
const CAPTCHA_PARAM_TTL_MS = 100_000;

/**
 * 取一枚**仍然有效**的已有 param；过期就丢弃。
 *
 * ★ 2026-11-22 修（审查 P1-1）：原来 `if (state.captchaParam)` 无条件复用。
 *   后果：用户过完滑块 → 提交失败/关弹层 → 2 分钟后（或换个账号）再点按钮，
 *   代码会**不等新滑块**直接拿 2 分钟前的死参数提交 → 上游回 630014，
 *   而用户根本没滑，看到「点了就失败」。这与修 630014 的目标正好相反。
 */
function takeFreshCaptchaParam() {
  const param = state.captchaParam;
  if (!param) return "";
  if (Date.now() - state.captchaParamAt > CAPTCHA_PARAM_TTL_MS) {
    // 过期：清掉并让调用方走正常滑块流程
    state.captchaParam = "";
    state.captchaParamAt = 0;
    return "";
  }
  return param;
}

async function continueAfterCaptcha() {
  const param = takeFreshCaptchaParam();
  if (!param) return;
  // 防抖：SDK 可能连续回调两次（重试时），而每次提交都会让上游发一个新的
  // 授权链接、并打开一个浏览器标签 —— 用户会莫名多出一堆窗口。
  if (state.submitting) return;
  state.submitting = true;
  try {
    const onRerender = state.pendingRerender;
    await submitAutoclawOauth(param, state.vendor || "zai", onRerender, legacyDom());
  } finally {
    state.submitting = false;
  }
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
  // 记住重绘回调：滑块通过是 SDK 从外部回调进来的，拿不到这里的作用域
  state.pendingRerender = onRerender;

  // ★★ 这里**不再调 primeAutoclawCaptcha**（2026-11-22 三修的关键）。
  //
  //   滑块由**卡片渲染后**的 prime 初始化，SDK 自己接管了按钮点击 ——
  //   用户这一次点击会直接触发 SDK 弹窗，不需要我们做任何事。
  //   若在这里再调 prime，会对同一元素二次 init → SDK 销毁重建弹窗
  //   → 用户看到「弹出立马消失」，且滑块没真正完成 → 上游 630014 审核失败。
  //
  //   这里只负责两件与滑块无关的事：
  //     ① 记住 vendor 与重绘回调（滑块通过后 SDK 从外部回调进来，需要它们）；
  //     ② 若已有 param（上次过完滑块但提交失败）就直接续跑，别让他再滑一次。

  // 只在「刚拿到的 param 还没过期」时才复用；过期就等新滑块
  const freshParam = takeFreshCaptchaParam();
  if (freshParam) {
    return submitAutoclawOauth(freshParam, vendor, onRerender, dom);
  }

  // 确认滑块确实挂上了（只**查询**状态，不 init）。
  // 没挂上说明 SDK/配置加载失败 —— 引导到手工路径，而不是静默什么都不发生。
  const button = document.getElementById("acl-captcha-btn");
  if (!button) {
    setStatus("卡片还没就绪，请稍后重试", "failed", dom);
    return "fallback";
  }
  setStatus("已弹出滑块验证，请完成验证…", "", dom);
  return "ok";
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
    // ★ 成功后立刻清掉 param：阿里云 verifyParam **一次性**，同一枚再提交必 630014。
    //   不清的话，用户下一次点「重新打开登录页」会静默复用死参数直接失败。
    state.captchaParam = "";
    state.captchaParamAt = 0;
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
