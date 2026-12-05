import {
  startZcodeLogin,
  pollZcodeLogin,
  startMiniMaxLogin,
  pollMiniMaxLogin,
  startCatpawLogin,
  pollCatpawLogin,
  loginLoomy,
  startXiaohuanxiongLogin,
  pollXiaohuanxiongLoginOnce,
  exchangeXiaohuanxiongLogin,
  startTraeLogin,
  completeTraeLogin,
  startQoderLoginFlow,
  pollQoderLoginFlow,
  importQoderPatFlow,
  startQwenworkLoginFlow,
  pollQwenworkLoginFlow,
  startLoomySms,
  verifyLoomySms,
  startLoomyWechatLogin,
  pollLoomyWechatLogin,
  sendLoomyWechatBind,
  verifyLoomyWechatBind,
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）
  startStepcodeLoginFlow,
  pollStepcodeLoginFlow,
} from "../../accounts/login-flows.js";
import { startDumateWebLogin, pollDumateWebLogin } from "../../gateway/dumate-login.js";
import { startMiniMaxWebLogin, pollMiniMaxWebLogin } from "../../gateway/minimax-login.js";
import { startTeleagentLogin, pollTeleagentLogin } from "../../gateway/teleagent.js";
import { autoclawSendSms, autoclawVerifySms } from "../../gateway/autoclaw.js";
import { kimiworkSendSms, kimiworkVerifySms, kimiworkQrStart, kimiworkQrImage, pollKimiworkQr } from "../../gateway/kimiwork.js";
import { startKimiworkBrowserLogin, pollKimiworkBrowserLogin } from "../../gateway/kimiwork-login.js";
import { kimiworkCaptchaProxyHandler } from "../../gateway/kimiwork-captcha.js";
import { doubaoWorkQrStart, pollDoubaoWorkQr } from "../../gateway/doubao-work.js";
import { importAccount } from "../services/accounts-service.js";
import {
  startLoginPolling,
  getLoginPollingResult,
  completeLoginPolling,
} from "../services/login-poller.js";
import { logWarn } from "../../gateway/logbuf.js";

/**
 * POST /api/accounts/zcode/start { kind: "zcode-zai" | "zcode-bigmodel" }
 *
 * 只接受两个**平台**入口（2026-11-04）。套餐渠道（start-plan / offpeak /
 * highspeed）不再是登录目标——它们是同一账号可能持有的套餐，由登录后的
 * 套餐发现自动展开（accounts/login-flows.js + server/services/login-poller.js）。
 * 此前白名单留了 5 个，直连 API 传套餐 kind 会多建一条冗余账号。
 */
export async function zcodeStartHandler(body) {
  const allowed = new Set(["zcode-zai", "zcode-bigmodel"]);
  const kind = allowed.has(body?.kind) ? body.kind : null;
  if (!kind) return err(422, "validation_failed", "kind 必须是 zcode-zai 或 zcode-bigmodel（套餐由登录后自动识别）");
  try {
    const data = await startZcodeLogin(kind);
    startLoginPolling({
      flowId: data.flowId,
      poll: pollZcodeLogin,
      intervalMs: data.intervalMs,
      label: `ZCode ${kind}`,
    });
    return { ok: true, data };
  } catch (e) {
    return err(502, "zcode_login_failed", e.message || "ZCode 登录初始化失败");
  }
}

/** GET /api/accounts/zcode/:flowId */
export async function zcodePollHandler(params) {
  return pollResultHandler(params.flowId, "zcode_login_failed", "ZCode 登录失败");
}

/** POST /api/accounts/minimax/start */
export async function minimaxStartHandler() {
  try {
    const data = await startMiniMaxLogin();
    startLoginPolling({
      flowId: data.flowId,
      poll: pollMiniMaxLogin,
      intervalMs: data.intervalMs,
      label: "MiniMax",
    });
    return { ok: true, data };
  } catch (e) {
    return err(502, "minimax_login_failed", e.message || "MiniMax 登录初始化失败");
  }
}

/** GET /api/accounts/minimax/:flowId */
export async function minimaxPollHandler(params) {
  return pollResultHandler(params.flowId, "minimax_login_failed", "MiniMax 登录失败");
}

/** POST /api/accounts/minimax/web/start（打开受控 Edge/Chrome，登录后读 localStorage _token） */
export async function minimaxWebStartHandler() {
  try {
    const data = await startMiniMaxWebLogin();
    startLoginPolling({
      flowId: data.flowId,
      poll: pollMiniMaxWebLogin,
      intervalMs: 1500,
      label: "MiniMax 网页",
    });
    return { ok: true, data };
  } catch (e) {
    // 与 DuMate 同语义：没装浏览器时给出可操作指引，而不是裸 502。
    if (e?.code === "minimax_browser_missing") {
      return err(501, "minimax_browser_missing", e.message);
    }
    return err(502, "minimax_login_failed", e.message || "MiniMax 网页登录初始化失败");
  }
}

/** GET /api/accounts/minimax/web/:flowId */
export async function minimaxWebPollHandler(params) {
  return pollResultHandler(params.flowId, "minimax_login_failed", "MiniMax 网页登录失败");
}


/** POST /api/accounts/catpaw/start */
export async function catpawStartHandler() {
  try {
    const data = await startCatpawLogin();
    startLoginPolling({
      flowId: data.flowId,
      poll: pollCatpawLogin,
      intervalMs: data.intervalMs,
      label: "CatPaw",
    });
    return { ok: true, data };
  } catch (e) {
    return err(502, "catpaw_login_failed", e.message || "CatPaw 登录初始化失败");
  }
}

/** GET /api/accounts/catpaw/:flowId */
export async function catpawPollHandler(params) {
  return pollResultHandler(params.flowId, "catpaw_login_failed", "CatPaw 登录失败");
}

/** POST /api/accounts/loomy/login { phone, password } */
export async function loomyLoginHandler(body) {
  const phone = String(body?.phone || "").trim();
  const password = String(body?.password || "");
  if (!phone || !password) return err(422, "validation_failed", "phone 与 password 必填");
  try {
    const accountInput = await loginLoomy(phone, password);
    const account = await importAccount(accountInput);
    return { ok: true, data: { account } };
  } catch (e) {
    return err(502, "loomy_login_failed", e.message || "Loomy 登录失败");
  }
}

/** POST /api/accounts/dumate/start（打开受控浏览器登录百度账号） */
export async function dumateStartHandler() {
  try {
    const data = await startDumateWebLogin();
    startLoginPolling({
      flowId: data.flowId,
      poll: pollDumateWebLogin,
      intervalMs: 1500,
      label: "DuMate",
    });
    return { ok: true, data };
  } catch (e) {
    // 服务器（Linux 无图形界面 / 未装浏览器）上这条浏览器登录通道走不通。
    // 原样透传技术错误，用户只会以为登录按钮坏了 —— 明确引导走「粘贴 Cookie」，
    // 那是服务器部署下唯一可行的入池方式。两种故障要分开说：
    //   没装浏览器     → 可以装，或指定 DUMATE_BROWSER_PATH
    //   有浏览器没显示 → 装了也没用（没人能看见并操作窗口），只能粘贴 Cookie
    if (e?.code === "dumate_no_display") {
      return err(501, "dumate_no_display", e.message);
    }
    if (e?.code === "dumate_browser_missing") {
      return err(
        501,
        "dumate_browser_missing",
        "当前服务器没有可用浏览器，无法打开登录窗口。请在本机浏览器登录 dumate.cn，从开发者工具复制包含 BDUSS 与 bce-long-term-sessionid 的 Cookie，用「粘贴 Cookie」方式添加账号。"
      );
    }
    return err(502, "dumate_login_failed", e.message || "DuMate 登录初始化失败");
  }
}

/** GET /api/accounts/dumate/:flowId */
export async function dumatePollHandler(params) {
  return pollResultHandler(params.flowId, "dumate_login_failed", "DuMate 登录失败");
}

/**
 * POST /api/accounts/dumate/cancel { flowId }
 *
 * 登录修复批 L6：DuMate 的「浏览器登录」会把一个受控浏览器窗口开在**服务器**
 * 上（gateway/dumate-login.js 的 playwright 持久化 context）。此前卡上没有任何
 * 取消入口：用户不操作就只能等 5 分钟超时窗口才自己退出；没有 SSH + VNC 的用户
 * 更是完全无法关闭它（甚至看不见）。
 *
 * 这条路由复用 gateway/dumate-login.js 早已实现、但**没有暴露给前端**的
 * cancelDumateWebLogin —— 它关掉浏览器 context 并清掉临时 profile 目录，
 * 与服务端轮询器里的清理是同一个函数（唯一清理口径）。
 * 同时停掉服务端轮询，避免取消后状态又被轮询改回 pending。
 */
export async function dumateCancelHandler(params, ctx, body) {
  const flowId = String(body?.flowId || params?.flowId || "").trim();
  if (!flowId) return err(422, "validation_failed", "flowId 必填");
  try {
    const { cancelDumateWebLogin } = await import("../../gateway/dumate-login.js");
    const { cancelLoginPolling } = await import("../services/login-poller.js");
    cancelLoginPolling(flowId);
    const cancelled = await cancelDumateWebLogin(flowId);
    logWarn("login", `DuMate 登录已取消（flowId=${flowId}，browser=${cancelled ? "closed" : "not-found"}）`);
    // cancelled=false 说明流程已结束（成功 / 超时 / 窗口早被关）：对用户同样是
    // 「已关闭」，不报错，只如实告诉前端状态。
    return { ok: true, data: { cancelled, flowId } };
  } catch (e) {
    return err(502, "dumate_cancel_failed", e.message || "关闭服务器上的登录窗口失败");
  }
}

/** POST /api/accounts/teleagent/start（天翼 AI 网页授权，回调到网关对外地址） */
export async function teleagentStartHandler(params, ctx, body, req) {
  try {
    // 传 req：回调 URL 要用网关的对外地址（TELEAGENT_PUBLIC_URL 或请求 Host 推导）。
    // 上游白名单只认这种形态，回环口会被判「redirectUri 不正确」。
    const data = await startTeleagentLogin({ req });
    startLoginPolling({
      flowId: data.flowId,
      poll: pollTeleagentLogin,
      intervalMs: 1500,
      label: "TeleAgent",
    });
    return { ok: true, data };
  } catch (e) {
    return err(502, "teleagent_login_failed", e.message || "TeleAgent 登录初始化失败");
  }
}

/** POST /api/accounts/teleagent/complete { flowId, callbackUrl } —— 粘贴回调链接兜底 */
export async function teleagentCompleteHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  const callbackUrl = String(body?.callbackUrl || "").trim();
  if (!flowId) return err(422, "validation_failed", "flowId 必填");
  if (!callbackUrl) return err(422, "validation_failed", "请粘贴授权后浏览器地址栏里的整条链接");
  try {
    const { completeTeleagentLoginWithCallbackUrl } = await import("../../gateway/teleagent.js");
    const { importAccount } = await import("../services/accounts-service.js");
    const result = await completeTeleagentLoginWithCallbackUrl(flowId, callbackUrl);
    const account = await importAccount(result.account);
    return { ok: true, data: { status: "success", account } };
  } catch (e) {
    if (e?.code === "no_flow") return err(404, "login_flow_expired", e.message);
    if (e?.code === "expired") return err(400, "login_expired", e.message);
    return err(400, "teleagent_login_failed", e.message || "TeleAgent 登录失败");
  }
}

/** GET /api/accounts/teleagent/:flowId */
export async function teleagentPollHandler(params) {
  return pollResultHandler(params.flowId, "teleagent_login_failed", "TeleAgent 登录失败");
}

// ══════════════════════════════════════════════════════════════
// TeleAgent 短信 / 密码登录（走天翼账号统一登录 open.e.189.cn）
//
// 为什么不再用「授权页跳转 + 回调」：回调地址不在上游白名单，
// 授权页会直接判定不可用。改为像 Loomy 一样的 HTTP 登录。
//
// lt / reqid 由服务端签发并与会话绑定，纯 HTTP 拿不到，所以
// 第一步需要浏览器打开一次登录页把这两个值交出来（sessionId），
// 之后发码与提交全部走 HTTP。
// ══════════════════════════════════════════════════════════════

/**
 * POST /api/accounts/teleagent/189/session
 * body: { loginUrl? , lt?, reqid? }   —— 三个参数都可以不传
 *
 * 建立登录会话。默认**全自动**：服务端走
 *   getOpenLoginUrl → unifyAccountLogin.do(302) → 从 Location 里取 lt/reqid
 * 一条 HTTP 请求链就够，不需要用户打开浏览器、也不需要复制任何链接。
 *
 * 另外两条是兜底（自动获取失败时人工介入）：
 *   · 直接给 lt + reqid
 *   · 给 loginUrl（用户在浏览器打开登录页后复制的地址栏链接）
 */
export async function teleagent189SessionHandler(params, ctx, body) {
  let lt = String(body?.lt || "").trim();
  let reqid = String(body?.reqid || "").trim();

  const rawUrl = String(body?.loginUrl || "").trim();
  if ((!lt || !reqid) && rawUrl) {
    try {
      const u = new URL(rawUrl);
      lt = lt || String(u.searchParams.get("lt") || "").trim();
      reqid = reqid || String(u.searchParams.get("reqid") || u.searchParams.get("reqId") || "").trim();
    } catch {
      return err(422, "validation_failed", "登录链接无法解析，请复制完整地址");
    }
  }

  try {
    // 没手填 → 自动建会话
    if (!lt || !reqid) {
      const { createLoginSession, fetchEncryptConf } = await import("../../gateway/teleagent-189.js");
      const sessionId = await createLoginSession();
      const conf = await fetchEncryptConf(sessionId).catch(() => ({ upSmsOn: undefined, pre: "{NRP}" }));
      return { ok: true, data: { sessionId, upSmsOn: conf.upSmsOn, pre: conf.pre, auto: true } };
    }

    const { registerLoginSession, fetchEncryptConf } = await import("../../gateway/teleagent-189.js");
    const sessionId = registerLoginSession({ lt, reqid });
    const conf = await fetchEncryptConf(sessionId);
    return { ok: true, data: { sessionId, upSmsOn: conf.upSmsOn, pre: conf.pre, auto: false } };
  } catch (e) {
    return err(502, "teleagent_login_failed", e.message || "登录会话初始化失败");
  }
}

/** POST /api/accounts/teleagent/189/sms/need { sessionId, phone } */
export async function teleagent189SmsNeedHandler(params, ctx, body) {
  const sessionId = String(body?.sessionId || "").trim();
  const phone = String(body?.phone || "").trim();
  if (!sessionId || !/^1[3-9]\d{9}$/.test(phone)) return err(422, "validation_failed", "sessionId 与合法手机号必填");
  try {
    const { smsNeedsCaptcha } = await import("../../gateway/teleagent-189.js");
    return { ok: true, data: { needCaptcha: await smsNeedsCaptcha(sessionId, phone) } };
  } catch (e) {
    return err(502, "teleagent_login_failed", e.message || "查询验证码要求失败");
  }
}

/** POST /api/accounts/teleagent/189/sms/send { sessionId, phone, captchaToken, validateCode, captchaType } */
export async function teleagent189SmsSendHandler(params, ctx, body) {
  const sessionId = String(body?.sessionId || "").trim();
  const phone = String(body?.phone || "").trim();
  if (!sessionId || !/^1[3-9]\d{9}$/.test(phone)) return err(422, "validation_failed", "sessionId 与合法手机号必填");
  try {
    const { sendSmsCode } = await import("../../gateway/teleagent-189.js");
    const result = await sendSmsCode(sessionId, phone, {
      captchaToken: String(body?.captchaToken || ""),
      validateCode: String(body?.validateCode || ""),
      captchaType: String(body?.captchaType || ""),
    });
    if (!result.ok) return err(result.needCaptcha ? 428 : 400, result.needCaptcha ? "captcha_required" : "teleagent_sms_failed", result.message);
    return { ok: true, data: result };
  } catch (e) {
    return err(502, "teleagent_login_failed", e.message || "验证码发送失败");
  }
}

/**
 * POST /api/accounts/teleagent/189/login { sessionId, mode, phone, code, password }
 * mode = "sms" | "password"
 */
/**
 * POST /api/accounts/teleagent/189/login { sessionId, mode, phone, code, password }
 *
 * 天翼短信登录（B 方案第一步）。
 *
 * 注意：这一步只验证天翼账号本身，**拿不到 TeleAgent 的 JWT** ——
 * loginSubmit.do 返回的是 teleai 网页登录态（paras/sign），
 * 而 cowork/auth 要的是 UPMS OAuth 授权码，两者不通用。
 * 所以这里成功后返回 `needAuthorize: true` + 授权入口，
 * 由前端引导用户走授权页、把回调链接贴回来（见 /189/complete）。
 */
export async function teleagent189LoginHandler(params, ctx, body) {
  const sessionId = String(body?.sessionId || "").trim();
  const mode = body?.mode === "password" ? "password" : "sms";
  const phone = String(body?.phone || "").trim();
  if (!sessionId) return err(422, "validation_failed", "sessionId 必填");
  if (!phone) return err(422, "validation_failed", "账号（手机号）必填");
  if (mode === "sms" && !String(body?.code || "").trim()) return err(422, "validation_failed", "验证码必填");
  if (mode === "password" && !String(body?.password || "").trim()) return err(422, "validation_failed", "密码必填");
  try {
    const { submitLogin } = await import("../../gateway/teleagent-189.js");
    const { teleagentAuthorizeUrl } = await import("../../gateway/teleagent.js");
    const submitted = await submitLogin(sessionId, {
      mode,
      phone,
      code: String(body?.code || "").trim(),
      password: String(body?.password || ""),
    });
    // 天翼登录成功 → 引导走授权页，之后粘贴 cowork/auth?code=… 完成入池
    return {
      ok: true,
      data: {
        status: "need-authorize",
        needAuthorize: true,
        message: submitted.message || "天翼登录成功",
        authorizeUrl: teleagentAuthorizeUrl(),
        phone,
      },
    };
  } catch (e) {
    return err(400, "teleagent_login_failed", e.message || "TeleAgent 登录失败");
  }
}

/**
 * POST /api/accounts/teleagent/189/captcha/probe { sessionId, phone }
 *
 * 探测滑块是否已通过。用户在弹窗（同源代理页）里拖完滑块后，
 * 前端轮询这个接口；一旦通过，它同时把验证码发出去（省一次点击）。
 */
export async function teleagent189CaptchaProbeHandler(params, ctx, body) {
  const sessionId = String(body?.sessionId || "").trim();
  const phone = String(body?.phone || "").trim();
  if (!sessionId || !/^1[3-9]\d{9}$/.test(phone)) {
    return err(422, "validation_failed", "sessionId 与合法手机号必填");
  }
  try {
    const { probeCaptchaPassed } = await import("../../gateway/teleagent-189.js");
    const result = await probeCaptchaPassed(sessionId, phone);
    return { ok: true, data: result };
  } catch (e) {
    return err(502, "teleagent_login_failed", e.message || "探测失败");
  }
}

/**
 * POST /api/accounts/teleagent/189/complete { callbackUrl, phone? }
 *
 * 粘贴授权回调链接 → 取 OAuth 授权码 → cowork/auth 换 JWT → 入池。
 *
 * 这是 TeleAgent 唯一的入池路径（B 方案第二步）：
 * 用户走完 UPMS 授权页后，地址栏会变成
 *   https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?code=…
 * 整条贴回来即可。
 */
export async function teleagent189CompleteHandler(params, ctx, body) {
  const callbackUrl = String(body?.callbackUrl || "").trim();
  const phone = String(body?.phone || "").trim();
  if (!callbackUrl) {
    return err(422, "validation_failed", "请粘贴授权完成后地址栏里的整条链接");
  }
  try {
    const { teleagentCodeFromCallback, completeTeleagentLoginWithCode } = await import(
      "../../gateway/teleagent.js"
    );
    const { importAccount } = await import("../services/accounts-service.js");
    const code = teleagentCodeFromCallback(callbackUrl);
    const result = await completeTeleagentLoginWithCode(code, { mode: "sms", phone });
    const account = await importAccount(result.account);
    return { ok: true, data: { status: "success", account } };
  } catch (e) {
    return err(400, "teleagent_login_failed", e.message || "TeleAgent 登录失败");
  }
}

/** POST /api/accounts/autoclaw/sms/send { phone } */
export async function autoclawSmsSendHandler(body) {
  try {
    return { ok: true, data: await autoclawSendSms(body?.phone) };
  } catch (e) {
    if (/手机号/.test(e.message || "")) return err(422, "validation_failed", e.message);
    return err(502, "autoclaw_sms_failed", e.message || "AutoClaw 验证码发送失败");
  }
}

/** POST /api/accounts/autoclaw/sms/verify { phone, code, deviceId? } */
export async function autoclawSmsVerifyHandler(body) {
  try {
    const accountInput = await autoclawVerifySms(body?.phone, body?.code, body?.deviceId);
    const account = await importAccount(accountInput);
    return { ok: true, data: { account } };
  } catch (e) {
    return err(400, "autoclaw_login_failed", e.message || "AutoClaw 登录失败");
  }
}

/** POST /api/accounts/kimiwork/sms/send { phone, countryCode? } */
export async function kimiworkSmsSendHandler(body) {
  try {
    return { ok: true, data: await kimiworkSendSms(body?.phone, body?.countryCode, body?.captcha) };
  } catch (e) {
    if (/手机号/.test(e.message || "")) return err(422, "validation_failed", e.message);
    return err(502, "kimiwork_sms_failed", e.message || "KimiWork 验证码发送失败");
  }
}

/** POST /api/accounts/kimiwork/sms/verify { phone, code, countryCode? } */
export async function kimiworkSmsVerifyHandler(body) {
  try {
    const accountInput = await kimiworkVerifySms(body?.phone, body?.code, body?.countryCode);
    const account = await importAccount(accountInput);
    return { ok: true, data: { account } };
  } catch (e) {
    if (e?.code === "credential_invalid") return err(401, "credential_invalid", e.message);
    return err(400, "kimiwork_login_failed", e.message || "KimiWork 登录失败");
  }
}

/** POST /api/accounts/kimiwork/qr/start（二维码登录：服务端轮询，Loomy 同款） */
export async function kimiworkQrStartHandler() {
  try {
    const data = await kimiworkQrStart();
    startLoginPolling({
      flowId: data.flowId,
      poll: pollKimiworkQr,
      intervalMs: 1200, // 渲染层 refetchInterval 逐字
      label: "KimiWork 扫码",
    });
    return { ok: true, data };
  } catch (e) {
    return err(502, "kimiwork_qr_failed", e.message || "KimiWork 二维码生成失败");
  }
}

/** GET /api/accounts/kimiwork/qr/:flowId（二维码 PNG，<img> 直连） */
export async function kimiworkQrImageHandler(params, ctx, body, req, res, searchParams) {
  const flowId = String(searchParams?.get("flowId") || params?.flowId || "").trim();
  if (!flowId) {
    res.writeHead(422, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: { code: "validation_failed", message: "flowId 必填" } }));
    return true;
  }
  try {
    const png = await kimiworkQrImage(flowId);
    res.writeHead(200, {
      "content-type": "image/png",
      "content-length": String(png.length),
      "cache-control": "no-store, no-cache, must-revalidate",
      "x-content-type-options": "nosniff",
    });
    res.end(png);
    return true;
  } catch (e) {
    const status = e?.code === "not_found" ? 404 : 502;
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: false, error: { code: e?.code || "qr_failed", message: e.message || "二维码生成失败" } }));
    return true;
  }
}

/** GET /api/accounts/kimiwork/qr/poll/:flowId */
export async function kimiworkQrPollHandler(params) {
  return pollResultHandler(params.flowId, "kimiwork_qr_failed", "KimiWork 扫码登录失败");
}

/** POST /api/accounts/kimiwork/browser/start（浏览器辅助短信登录：窗口内真实操作过易盾） */
export async function kimiworkBrowserStartHandler() {
  try {
    const data = await startKimiworkBrowserLogin();
    startLoginPolling({
      flowId: data.flowId,
      poll: pollKimiworkBrowserLogin,
      intervalMs: 1200,
      label: "KimiWork 短信",
    });
    return { ok: true, data };
  } catch (e) {
    if (e?.code === "kimiwork_no_display") {
      return err(501, "kimiwork_no_display", e.message);
    }
    if (e?.code === "kimiwork_browser_missing") {
      return err(501, "kimiwork_browser_missing", e.message);
    }
    return err(502, "kimiwork_browser_login_failed", e.message || "KimiWork 浏览器登录初始化失败");
  }
}

/** GET /api/accounts/kimiwork/browser/:flowId */
export async function kimiworkBrowserPollHandler(params) {
  return pollResultHandler(params.flowId, "kimiwork_browser_login_failed", "KimiWork 浏览器登录失败");
}

// 易盾透明代理实现在 gateway/kimiwork-captcha.js，这里 re-export 供 http-server 路由表引用
export { kimiworkCaptchaProxyHandler };

/** GET /api/accounts/doubao-work/qr/:flowId */
export async function doubaoWorkQrPollHandler(params) {
  return pollResultHandler(params.flowId, "doubao_qr_failed", "豆包扫码登录失败，请改用 Cookie 导入");
}

/**
 * POST /api/accounts/doubao-work/qr/start
 *
 * 豆包（Passport）扫码登录：服务端后台轮询 check_qrconnect，confirmed 时
 * 从 Set-Cookie 拼出完整 Cookie 入库（与 kimiwork 同一套 login-poller 机制）。
 * ★ 上游出码带 sign/a_bogus 三层签名，内置参数能出码但 App 确认环节可能失败；
 *   失败文案统一引导用户改用「粘贴 Cookie 导入」。
 */
export async function doubaoWorkQrStartHandler() {
  try {
    const data = await doubaoWorkQrStart();
    startLoginPolling({
      flowId: data.flowId,
      poll: pollDoubaoWorkQr,
      intervalMs: 1500,   // 扫码状态变化快，比 kimiwork 的 1200 略慢一档即可
      label: "豆包工作 扫码",
    });
    return { ok: true, data };
  } catch (e) {
    return err(502, "doubao_qr_failed", e.message || "豆包二维码生成失败");
  }
}

/** POST /api/accounts/loomy/sms/send { phone } */
export async function loomySmsSendHandler(body) {
  try {
    return { ok: true, data: await startLoomySms(body?.phone) };
  } catch (e) {
    return err(502, "loomy_sms_failed", e.message || "Loomy 验证码发送失败");
  }
}

/** POST /api/accounts/loomy/sms/verify { phone, code, msgid } */
export async function loomySmsVerifyHandler(body) {
  try {
    const accountInput = await verifyLoomySms(body?.phone, body?.code, body?.msgid);
    const account = await importAccount(accountInput);
    return { ok: true, data: { account } };
  } catch (e) {
    return err(400, "loomy_sms_failed", e.message || "Loomy 短信登录失败");
  }
}

/** POST /api/accounts/loomy/wechat/start */
export async function loomyWechatStartHandler() {
  try {
    const data = await startLoomyWechatLogin();
    startLoginPolling({
      flowId: data.flowId,
      poll: pollLoomyWechatLogin,
      intervalMs: 500,
      label: "Loomy 微信",
    });
    return { ok: true, data };
  } catch (e) {
    return err(502, "loomy_wechat_failed", e.message || "微信二维码生成失败");
  }
}

/** GET /api/accounts/loomy/wechat/:flowId */
export async function loomyWechatPollHandler(params) {
  return pollResultHandler(params.flowId, "loomy_wechat_failed", "微信登录失败");
}

/** POST /api/accounts/loomy/wechat/bind/send { flowId, phone } */
export async function loomyWechatBindSendHandler(body) {
  try {
    return { ok: true, data: await sendLoomyWechatBind(body?.flowId, body?.phone) };
  } catch (e) {
    return err(400, "loomy_wechat_failed", e.message || "验证码发送失败");
  }
}

/** POST /api/accounts/loomy/wechat/bind/submit { flowId, phone, code } */
export async function loomyWechatBindSubmitHandler(body) {
  try {
    const accountInput = await verifyLoomyWechatBind(body?.flowId, body?.phone, body?.code);
    const account = await completeLoginPolling(body?.flowId, accountInput);
    return { ok: true, data: { status: "success", account } };
  } catch (e) {
    return err(400, "loomy_wechat_failed", e.message || "绑定失败");
  }
}

/**
 * 管理台是否在浏览器本机（回环）上访问。
 *
 * 仅用于展示层判断（是否需要提示「本机可直接自动回调」）。登录流程本身
 * 已统一走 loopback redirect，不再按来源分支 —— 同机自动收、跨机复制粘贴，
 * 共用同一份授权 URL。
 */
function isLoopbackRequest(req) {
  const host = String(req?.headers?.host || "");
  const name = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return name === "127.0.0.1" || name === "localhost" || name === "::1";
}

/** POST /api/accounts/xiaohuanxiong/start */
export async function xhxStartHandler() {
  try {
    // 不再按访问来源分支：唯一可靠的通道是 loopback redirect
    // （授权页会 navigate 到 http://127.0.0.1:PORT/auth/callback?authorization_code=…）。
    // 同机部署时本机回调口直接收到；跨机时浏览器打不开该地址但地址栏保留链接，
    // 用户复制粘回即可 —— 两条路共用同一份 URL，不需要两套参数。
    const data = await startXiaohuanxiongLogin();
    // 同机部署能自动收到 code，所以轮询始终开着（跨机时轮询只会一直 pending，
    // 用户走粘贴通道提交，互不干扰）。
    startLoginPolling({
      flowId: data.flowId,
      poll: pollXiaohuanxiongLoginOnce,
      intervalMs: 1000,
      label: "小浣熊",
    });
    return { ok: true, data };
  } catch (e) {
    return err(502, "xhx_login_failed", e.message || "小浣熊登录初始化失败");
  }
}

/** GET /api/accounts/xiaohuanxiong/:flowId */
export async function xhxPollHandler(params) {
  return pollResultHandler(params.flowId, "xhx_login_failed", "小浣熊登录失败");
}

/** POST /api/accounts/xiaohuanxiong/exchange { callbackUrl | code, state } */
export async function xhxExchangeHandler(body) {
  try {
    const accountInput = await exchangeXiaohuanxiongLogin(body?.callbackUrl || body?.code, body?.state);
    const account = await importAccount(accountInput);
    return { ok: true, data: { account } };
  } catch (e) {
    return err(400, "xhx_login_failed", e.message || "小浣熊登录失败");
  }
}

/** POST /api/accounts/trae/start { callbackPort } */
export async function traeStartHandler(body) {
  try {
    // provider 决定区域：trae（国内 www.trae.cn）或 trae-intl（国际 www.trae.ai）
    return { ok: true, data: await startTraeLogin(body?.callbackPort, body?.provider || "trae") };
  } catch (e) {
    return err(502, "trae_login_failed", e.message || "Trae 登录初始化失败");
  }
}

/** POST /api/accounts/trae/complete { flowId, callbackUrl } */
export async function traeCompleteHandler(body) {
  try {
    const accountInput = await completeTraeLogin(body?.flowId, body?.callbackUrl);
    const account = await importAccount(accountInput);
    return { ok: true, data: { account } };
  } catch (e) {
    return err(400, "trae_login_failed", e.message || "Trae 登录失败");
  }
}

/** POST /api/accounts/qoder/start { realm } */
export async function qoderStartHandler(body) {
  try {
    const data = await startQoderLoginFlow(body?.realm);
    startLoginPolling({
      flowId: data.flowId,
      poll: pollQoderLoginFlow,
      intervalMs: 3000,
      label: `Qoder ${data.realm || "cn"}`,
    });
    return { ok: true, data };
  } catch (e) {
    return err(502, "qoder_login_failed", e.message || "Qoder 登录初始化失败");
  }
}

/** GET /api/accounts/qoder/:flowId */
export async function qoderPollHandler(params) {
  return pollResultHandler(params.flowId, "qoder_login_failed", "Qoder 登录失败");
}

/** POST /api/accounts/qoder/pat { pat, realm } */
export async function qoderPatHandler(body) {
  const pat = String(body?.pat || "").trim();
  if (!pat) return err(422, "validation_failed", "pat 必填");
  try {
    const accountInput = await importQoderPatFlow(pat, body?.realm);
    const account = await importAccount(accountInput);
    return { ok: true, data: { account } };
  } catch (e) {
    return err(400, "qoder_pat_failed", e.message || "Qoder PAT 导入失败");
  }
}

/** POST /api/accounts/qwenwork/start */
export async function qwenworkStartHandler() {
  try {
    const data = await startQwenworkLoginFlow();
    startLoginPolling({
      flowId: data.flowId,
      poll: pollQwenworkLoginFlow,
      intervalMs: 2000,
      label: "QwenWork",
    });
    return { ok: true, data };
  } catch (e) {
    return err(502, "qwenwork_login_failed", e.message || "QwenWork 登录初始化失败");
  }
}

/**
 * POST /api/accounts/stepcode/start { provider: "stepcode-cn" | "stepcode-intl" }
 *
 * 两个变体共用一个端点，provider 决定站点（缺省国内版，照 Trae 的写法）。
 * 只回 flowId / authUrl / intervalMs + 人话 label；pollToken 与上游 flow_id
 * 留在网关内存（见 accounts/login-flows.js::startStepcodeLoginFlow）。
 */
export async function stepcodeStartHandler(body) {
  const provider = String(body?.provider || "stepcode-cn").trim();
  if (provider !== "stepcode-cn" && provider !== "stepcode-intl") {
    return err(400, "validation_failed", "provider 必须是 stepcode-cn 或 stepcode-intl");
  }
  try {
    const data = await startStepcodeLoginFlow(provider);
    startLoginPolling({
      flowId: data.flowId,
      poll: pollStepcodeLoginFlow,
      // 上游 poll_interval_sec 换算后的间隔（1–60 秒）；login-poller 只在测试下会压到 5ms。
      intervalMs: data.intervalMs,
      label: data.label,
    });
    const { label: _label, ...publicData } = data;
    return { ok: true, data: publicData };
  } catch (e) {
    if (e?.code === "validation_failed") return err(400, e.code, e.message);
    return err(502, "stepcode_login_failed", e.message || "StepCode 登录初始化失败");
  }
}

/** GET /api/accounts/stepcode/poll/:flowId */
export async function stepcodePollHandler(params) {
  return pollResultHandler(params.flowId, "stepcode_login_failed", "StepCode 登录失败");
}

/** GET /api/accounts/qwenwork/poll/:flowId */
export async function qwenworkPollHandler(params) {
  return pollResultHandler(params.flowId, "qwenwork_login_failed", "QwenWork 登录失败");
}

/** 读取服务端后台轮询结果；前端只负责展示，不再自己打上游。 */
function pollResultHandler(flowId, errorCode, fallbackMessage) {
  const result = getLoginPollingResult(flowId);
  if (!result) {
    return err(404, "login_flow_expired", "登录流程不存在或已过期，请重新发起");
  }
  if (result.status === "success") {
    return { ok: true, data: { status: "success", account: result.account, accounts: result.accounts || [result.account], message: result.message } };
  }
  if (result.status === "failed") {
    return err(400, errorCode, result.message || fallbackMessage);
  }
  if (result.status === "needs-bind") {
    return {
      ok: true,
      data: {
        status: "needs-bind",
        message: result.message,
        ...(result.data || {}),
      },
    };
  }
  const pending = { status: "pending", message: result.message || "等待浏览器授权…" };
  // ★ 扫码型渠道（豆包）：网关过期后会自动换新码，把新二维码与到期时刻一并透给弹层
  //   —— 否则前端还举着那张已经失效的码，用户扫了必然失败。
  if (result.qrUrl) pending.qrUrl = result.qrUrl;
  if (result.expiresAt) pending.expiresAt = result.expiresAt;
  return { ok: true, data: pending };
}

function err(status, code, message) {
  return { status, body: { ok: false, error: { code, message } } };
}

/**
 * POST /api/accounts/museweb/otp/send { email }
 *
 * MuseWeb（muse.ai 网页端）邮箱验证码登录 —— 第一步：发码。
 * 上游是 Meta 账号体系，验证码邮件来自 notification@email.meta.com。
 */
export async function musewebOtpSendHandler(body) {
  try {
    const { sendMuseWebOtp } = await import("../../gateway/museweb.js");
    const data = await sendMuseWebOtp(body?.email);
    return { ok: true, data };
  } catch (e) {
    if (/邮箱/.test(e.message || "")) return err(422, "validation_failed", e.message);
    return err(502, "museweb_otp_failed", e.message || "MuseWeb 验证码发送失败");
  }
}

/**
 * POST /api/accounts/museweb/otp/verify { email, code }
 *
 * 第二步：校验验证码 → 拿到 Cookie → 立刻解析 vmId 与通道 token 一并入库。
 * 入库前就把派生凭据准备好，这样导入成功后第一次对话不用再额外握手。
 */
export async function musewebOtpVerifyHandler(body) {
  try {
    const { confirmMuseWebOtp, provisionMuseWebCredentials } = await import("../../gateway/museweb.js");
    const login = await confirmMuseWebOtp(body?.email, body?.code);
    // 解析 VM 与通道 token（失败也不阻断入库：可能用户还没打开过 Muse 页）
    let provisioned = null;
    try {
      provisioned = await provisionMuseWebCredentials(login.cookie);
    } catch (e) {
      provisioned = { error: e.message };
    }
    const account = await importAccount({
      provider: "museweb",
      // 续签会轮换 Cookie；provision 失败（provisioned.error）时保持登录拿到的原值。
      accessToken: provisioned?.cookie || login.cookie,
      refreshToken: provisioned?.cookie || login.cookie,
      label: login.email || "MuseWeb",
      meta: {
        cookie: provisioned?.cookie || login.cookie,
        email: login.email || "",
        vmId: provisioned?.vmId || "",
        ...(provisioned?.error ? { lastProvisionError: provisioned.error } : {}),
      },
    });
    return {
      ok: true,
      data: {
        account,
        vmId: provisioned?.vmId || null,
        provisionError: provisioned?.error || null,
      },
    };
  } catch (e) {
    if (e?.code === "credential_invalid" || e?.status === 401) {
      return err(401, "museweb_code_invalid", e.message || "验证码不正确或已过期");
    }
    return err(400, "museweb_login_failed", e.message || "MuseWeb 登录失败");
  }
}

/**
 * Amazon Quick 登录 handler 的 **re-export**（2026-11-24）。
 *
 * ── 为什么必须在这里 re-export，而不是只 import
 *   server/http-server.js 的路由全部通过 `loginApi.*` 命名空间取 handler。
 *   只 `import { x } from "./remote-login.js"` 而不 re-export 时：
 *     · `node --check` 通过（语法没问题）
 *     · 单测通过（测试直接 import remote-login.js）
 *     · 但运行时路由表拿到的是 `undefined` → 调用时
 *       `loginApi.amazonquickStartHandler is not a function` → 500
 *   本仓已踩过这个坑（capy / lobsterai 的接线记录见 remote-login.js 文件头），
 *   所以这里显式透出四个入口。
 */
export {
  amazonquickDiscoverHandler,
  amazonquickStartHandler,
  amazonquickCompleteHandler,
  amazonquickImportHandler,
} from "./remote-login.js";
