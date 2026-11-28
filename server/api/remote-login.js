import {
  startRemoteLogin,
  remoteLoginState,
  remoteLoginFrame,
  remoteLoginInput,
  remoteLoginFinish,
  cancelRemoteLogin,
  remoteLoginReadiness,
  remoteCapableProviders,
  remoteLoginPanel,
  remoteLoginQrImage,
  remoteLoginAct,
  handleOAuthCallback,
} from "../../gateway/remote-login.js";
import { logWarn } from "../../gateway/logbuf.js";
import { randomBytes } from "node:crypto";
export { baiduBrowserProxyHandler } from "../../gateway/baidu-browser-proxy.js";

/** 网页内远程浏览器登录的 REST 端点（见 gateway/remote-login.js 模块头）。 */

/** POST /api/accounts/remote/start { provider } */
export async function startHandler(params, ctx, body) {
  const provider = String(body?.provider || "").trim();
  if (!provider) return err(422, "validation_failed", "provider 必填");
  try {
    const data = await startRemoteLogin({ provider, port: ctx?.port || 8790 });
    return { ok: true, data };
  } catch (e) {
    if (e?.code === "unsupported") return err(422, "unsupported_provider", e.message);
    if (e?.code === "no_display" || e?.code === "browser_missing") {
      return err(501, e.code, `${e.message}。可改用「粘贴凭据」导入，或在服务器上执行 deploy/dumate-browser-setup.sh 配置虚拟屏幕。`);
    }
    return err(502, "remote_login_failed", e.message || "无法启动网页内登录");
  }
}

/** GET /api/accounts/remote/status?flowId= */
export async function statusHandler(params, ctx, body, req, res, searchParams) {
  const flowId = String(searchParams?.get("flowId") || "").trim();
  if (!flowId) return err(422, "validation_failed", "flowId 必填");
  const state = remoteLoginState(flowId);
  if (!state) return err(404, "login_flow_expired", "登录会话不存在或已过期");
  return { ok: true, data: state };
}

/**
 * GET /api/accounts/remote/frame?flowId=
 * 直接写 JPEG（不走 JSON 信封）。画面里可能含账号信息，因此这条路由
 * 与其它 API 一样受 guard（同源 + 网关 key/面板会话）保护。
 */
export async function frameHandler(params, ctx, body, req, res, searchParams) {
  const flowId = String(searchParams?.get("flowId") || "").trim();
  if (!flowId) {
    res.writeHead(422, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: { code: "validation_failed", message: "flowId 必填" } }));
    return true;
  }
  const frame = await remoteLoginFrame(flowId);
  if (!frame) {
    res.writeHead(404, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: false, error: { code: "login_flow_expired", message: "登录会话不存在或已过期" } }));
    return true;
  }
  res.writeHead(200, {
    "content-type": "image/jpeg",
    "content-length": String(frame.length),
    // 画面逐帧变化，任何缓存都会让用户看到过期画面
    "cache-control": "no-store, no-cache, must-revalidate",
    "x-content-type-options": "nosniff",
  });
  res.end(frame);
  return true;
}

/** POST /api/accounts/remote/input { flowId, event } */
export async function inputHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  const event = body?.event;
  if (!flowId || !event || typeof event !== "object") {
    return err(422, "validation_failed", "flowId 与 event 必填");
  }
  try {
    const data = await remoteLoginInput(flowId, event);
    return { ok: true, data };
  } catch (e) {
    if (e?.code === "not_found") return err(404, "login_flow_expired", e.message);
    if (/地址不被允许/.test(e.message || "")) return err(400, "validation_failed", e.message);
    return err(400, "remote_input_failed", e.message || "输入回放失败");
  }
}

/** POST /api/accounts/remote/finish { flowId } */
export async function finishHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  if (!flowId) return err(422, "validation_failed", "flowId 必填");
  try {
    const data = await remoteLoginFinish(flowId);
    return { ok: true, data };
  } catch (e) {
    if (e?.code === "not_found") return err(404, "login_flow_expired", e.message);
    return err(400, "remote_login_failed", e.message || "提取凭据失败");
  }
}

/** POST /api/accounts/remote/cancel { flowId } */
export async function cancelHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  if (!flowId) return err(422, "validation_failed", "flowId 必填");
  await cancelRemoteLogin(flowId);
  return { ok: true, data: { cancelled: true } };
}

async function importMonkeycodeAccount(provider, session, loginVia, label) {
  const { verifyMonkeycodeSession, discoverMonkeycodeImageId } = await import("../../gateway/monkeycode.js");
  let effective = { ...session };
  if (provider === "monkeycode" && session.cookieName === "baizhi_session") {
    const { monkeycodeAccountBase, monkeycodeBase, bridgeMonkeycodeSession } = await import("../../gateway/monkeycode-login.js");
    const accountBase = monkeycodeAccountBase();
    // 先验百智会话，再桥接兑换 MonkeyCode 会话；模型/聊天只使用后者。
    await verifyMonkeycodeSession(provider, session.cookie, { cookieName: "baizhi_session", baseUrl: accountBase });
    effective = await bridgeMonkeycodeSession(accountBase, monkeycodeBase(provider), session.cookie);
  }
  const cookieName = effective.cookieName || "monkeycode_ai_session";
  const info = await verifyMonkeycodeSession(provider, effective.cookie, { cookieName });
  const imageId = await discoverMonkeycodeImageId(provider, info.session, { cookieName }).catch(() => "");
  const { importAccount } = await import("../services/accounts-service.js");
  return importAccount({
    provider,
    accessToken: info.session,
    refreshToken: null,
    expiresIn: 30 * 24 * 3600,
    label: info.name || label,
    meta: {
      loginVia,
      sessionCookieName: cookieName,
      userId: info.userId || "",
      ...(imageId ? { imageId } : {}),
    },
  });
}

/**
 * POST /api/accounts/monkeycode/login { provider, email, password }
 * 纯 HTTP 邮箱密码登录：@cap.js 的工作量证明在服务端算（见 gateway/monkeycode-login.js）。
 */
export async function monkeycodeLoginHandler(params, ctx, body) {
  const provider = String(body?.provider || "monkeycode").trim();
  if (provider !== "monkeycode" && provider !== "monkeycode-intl") {
    return err(422, "unsupported_provider", "该渠道不支持邮箱密码登录");
  }
  const email = String(body?.email || "").trim();
  const password = String(body?.password || "");
  if (!email || !password) return err(422, "validation_failed", "邮箱与密码必填");
  try {
    const { monkeycodePasswordLogin, monkeycodeBase } = await import("../../gateway/monkeycode-login.js");
    const base = monkeycodeBase(provider);
    const { cookie, email: accountEmail } = await monkeycodePasswordLogin(base, email, password);
    const account = await importMonkeycodeAccount(provider, { cookie, cookieName: "monkeycode_ai_session" }, "password", accountEmail);
    return { ok: true, data: { account } };
  } catch (e) {
    const message = e?.message || "MonkeyCode 登录失败";
    // 账号密码错用 401（前端据此提示「检查账号密码」而不是「服务异常」）；
    // 验证码问题用 502，因为它不是用户输入造成的。
    if (e?.code === "invalid_credentials" || /邮箱或密码|认证失败|invalid|incorrect/i.test(message)) {
      return err(401, "invalid_credentials", message);
    }
    return err(502, "monkeycode_login_failed", message);
  }
}

/** 国内版短信发码。 */
export async function monkeycodePhoneSendHandler(params, ctx, body) {
  const phone = String(body?.phone || "").trim();
  try {
    const { monkeycodePhoneSendCode, monkeycodeAccountBase } = await import("../../gateway/monkeycode-login.js");
    const result = await monkeycodePhoneSendCode(monkeycodeAccountBase(), phone);
    return { ok: true, data: result };
  } catch (e) {
    return err(502, "monkeycode_sms_failed", e.message || "短信发送失败");
  }
}

/** 国内版短信验证码登录并入池。 */
export async function monkeycodePhoneLoginHandler(params, ctx, body) {
  const phone = String(body?.phone || "").trim();
  const code = String(body?.code || "").trim();
  if (!phone || !code) return err(422, "validation_failed", "手机号与短信验证码必填");
  try {
    const { monkeycodePhoneLogin, monkeycodeAccountBase } = await import("../../gateway/monkeycode-login.js");
    const session = await monkeycodePhoneLogin(monkeycodeAccountBase(), phone, code);
    const account = await importMonkeycodeAccount("monkeycode", session, "phone", phone);
    return { ok: true, data: { account } };
  } catch (e) {
    return err(502, "monkeycode_login_failed", e.message || "短信登录失败");
  }
}

/** 国内版微信扫码开始。 */
export async function monkeycodeWechatStartHandler() {
  try {
    const { startMonkeycodeWechatLogin, monkeycodeAccountBase } = await import("../../gateway/monkeycode-login.js");
    const result = await startMonkeycodeWechatLogin(monkeycodeAccountBase());
    return { ok: true, data: result };
  } catch (e) {
    return err(502, "monkeycode_wechat_failed", e.message || "微信扫码初始化失败");
  }
}

/** 国内版微信扫码轮询；成功后入池。 */
export async function monkeycodeWechatPollHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  if (!flowId) return err(422, "validation_failed", "flowId 必填");
  try {
    const { pollMonkeycodeWechatLogin } = await import("../../gateway/monkeycode-login.js");
    const result = await pollMonkeycodeWechatLogin(flowId);
    if (result.status !== "ok") return { ok: true, data: result };
    const account = await importMonkeycodeAccount("monkeycode", result, "wechat", "微信用户");
    return { ok: true, data: { status: "ok", account } };
  } catch (e) {
    return err(502, "monkeycode_wechat_failed", e.message || "微信扫码登录失败");
  }
}

// ── 腾讯云短信登录（纯 HTTP，OrcaTerm 用） ───────────────────────────────
//
// 之前 OrcaTerm 只能走浏览器：cloud.tencent.com 首屏是一段混淆 JS 反爬。
// 逆向下来那是「让客户端算个数」的 cookie 挑战，可以纯 HTTP 过
// （见 gateway/tencent-tst.js），之后 auth-api 的发码/验码都是普通 JSON 接口。

/** POST /api/accounts/tencent/sms/send { phone } */
export async function tencentSmsSendHandler(params, ctx, body) {
  const phone = String(body?.phone || "").trim();
  if (!phone) return err(422, "validation_failed", "手机号必填");
  try {
    const { tencentSendSmsCode } = await import("../../gateway/tencent-login.js");
    const data = await tencentSendSmsCode(phone);
    return { ok: true, data };
  } catch (e) {
    if (e?.code === "phone_not_registered") return err(422, "phone_not_registered", e.message);
    if (/格式不正确/.test(e?.message || "")) return err(422, "validation_failed", e.message);
    return err(502, "tencent_sms_failed", e.message || "验证码发送失败");
  }
}

/** POST /api/accounts/tencent/sms/verify { phone, code } */
export async function tencentSmsVerifyHandler(params, ctx, body) {
  const phone = String(body?.phone || "").trim();
  const code = String(body?.code || "").trim();
  if (!phone || !code) return err(422, "validation_failed", "手机号与验证码必填");
  try {
    const { tencentLoginWithSmsCode } = await import("../../gateway/tencent-login.js");
    const session = await tencentLoginWithSmsCode(phone, code);
    const account = await importTencentSession(session, "sms", phone);
    return { ok: true, data: { account } };
  } catch (e) {
    if (e?.code === "invalid_code") return err(400, "invalid_code", e.message);
    if (/未授权|开通/.test(e?.message || "")) return err(422, "orcaterm_not_enabled", e.message);
    return err(502, "tencent_login_failed", e.message || "登录失败");
  }
}

async function importTencentSession(session, loginVia, fallbackLabel) {
  const { exchangeTencentCookieForOrcaterm } = await import("../../gateway/tencent-login.js");
  const credential = await exchangeTencentCookieForOrcaterm(session);
  const { importAccount } = await import("../services/accounts-service.js");
  return importAccount({
    provider: "orcaterm",
    accessToken: credential.accessToken,
    refreshToken: null,
    expiresIn: credential.expiresIn,
    label: credential.nickname || `腾讯云 ${session.uin || fallbackLabel}`,
    meta: {
      loginVia,
      userId: credential.userId || "",
      ownerUin: credential.ownerUin || "",
    },
  });
}

/** POST /api/accounts/tencent/email/login { mail, password } */
export async function tencentEmailLoginHandler(params, ctx, body) {
  const mail = String(body?.mail || "").trim();
  const password = String(body?.password || "");
  if (!mail || !password) return err(422, "validation_failed", "邮箱与密码必填");
  try {
    const { tencentLoginWithEmail } = await import("../../gateway/tencent-login.js");
    const session = await tencentLoginWithEmail(mail, password);
    const account = await importTencentSession(session, "email", mail);
    return { ok: true, data: { account } };
  } catch (e) {
    if (["invalid_credentials", "validation_failed"].includes(e?.code)) {
      return err(400, e.code, e.message);
    }
    if (["captcha_required", "email_activation_required", "login_limited"].includes(e?.code)) {
      return err(422, e.code, e.message);
    }
    if (/未授权|开通/.test(e?.message || "")) return err(422, "orcaterm_not_enabled", e.message);
    return err(502, "tencent_login_failed", e.message || "邮箱登录失败");
  }
}

/** POST /api/accounts/tencent/wechat/start */
export async function tencentWechatStartHandler() {
  try {
    const { startTencentWechatLogin } = await import("../../gateway/tencent-login.js");
    return { ok: true, data: await startTencentWechatLogin() };
  } catch (e) {
    return err(502, "tencent_wechat_failed", e.message || "微信扫码初始化失败");
  }
}

/** POST /api/accounts/tencent/wechat/poll { flowId } */
export async function tencentWechatPollHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  if (!flowId) return err(422, "validation_failed", "flowId 必填");
  try {
    const { pollTencentWechatLogin } = await import("../../gateway/tencent-login.js");
    const result = await pollTencentWechatLogin(flowId);
    if (result.status !== "ok") return { ok: true, data: result };
    const account = await importTencentSession(result, "wechat", "微信用户");
    return { ok: true, data: { status: "ok", account } };
  } catch (e) {
    if (/未授权|开通/.test(e?.message || "")) return err(422, "orcaterm_not_enabled", e.message);
    return err(502, "tencent_wechat_failed", e.message || "微信扫码登录失败");
  }
}

/** POST /api/accounts/tencent/wework/start */
export async function tencentWeworkStartHandler() {
  try {
    const { startTencentWeworkLogin } = await import("../../gateway/tencent-login.js");
    return { ok: true, data: await startTencentWeworkLogin() };
  } catch (e) {
    return err(502, "tencent_wework_failed", e.message || "企业微信扫码初始化失败");
  }
}

/** POST /api/accounts/tencent/wework/poll { flowId } */
export async function tencentWeworkPollHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  if (!flowId) return err(422, "validation_failed", "flowId 必填");
  try {
    const { pollTencentWeworkLogin } = await import("../../gateway/tencent-login.js");
    const result = await pollTencentWeworkLogin(flowId);
    if (result.status !== "ok") return { ok: true, data: result };
    const account = await importTencentSession(result, "wework", "企业微信用户");
    return { ok: true, data: { status: "ok", account } };
  } catch (e) {
    if (/未授权|开通/.test(e?.message || "")) return err(422, "orcaterm_not_enabled", e.message);
    return err(502, "tencent_wework_failed", e.message || "企业微信扫码登录失败");
  }
}

// ── 华为云扫码登录（纯 HTTP，CodeArts / OfficeAce 用） ────────────────────
//
// 华为云 authui 的 Furion 行为风控与图形验证码只拦「账号密码/短信」提交，
// 扫码是 qrcode + qrcode/status 两个普通 JSON 接口，不受影响 —— 也就是说
// 「拿到华为云门户会话」这一步可以完全纯 HTTP。
//
// ⚠️ 但门户会话不等于渠道凭据：CodeArts 要的是一次 OAuth/PKCE + DPoP 授权换来的
// 临时 AK/SK/STS，而那个授权页是纯前端 JS 应用（804 字节的壳，靠前端路由渲染，
// 没有服务端重定向），服务端无法替它完成。所以本接口只负责「扫码登录门户」，
// 是否继续走应用授权由前端明确告知用户，绝不谎报成「账号已可用」。

/** POST /api/accounts/huawei/qr/start { provider } */
export async function huaweiQrStartHandler(params, ctx, body) {
  const provider = String(body?.provider || "").trim();
  if (!["codearts", "officeace"].includes(provider)) {
    return err(422, "unsupported_provider", "该渠道不支持华为云扫码登录");
  }
  try {
    const { startHuaweiQrLogin } = await import("../../gateway/huawei-login.js");
    const data = await startHuaweiQrLogin();
    return { ok: true, data: { ...data, provider } };
  } catch (e) {
    return err(502, "huawei_qr_failed", e.message || "华为云二维码获取失败");
  }
}

/** POST /api/accounts/huawei/qr/poll { flowId, provider } */
export async function huaweiQrPollHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  const provider = String(body?.provider || "").trim();
  if (!flowId) return err(422, "validation_failed", "flowId 必填");
  try {
    const { pollHuaweiQrLogin, huaweiSessionFromQr, forgetHuaweiFlow } = await import(
      "../../gateway/huawei-login.js"
    );
    const result = await pollHuaweiQrLogin(flowId);
    if (result.status !== "ready") return { ok: true, data: { status: "pending", message: result.message } };

    const session = await huaweiSessionFromQr(flowId);
    forgetHuaweiFlow(flowId);

    // 只回报「门户会话已建立」这个事实。CodeArts 的凭据还需应用授权，
    // 这里不入池（存进去也调不通），由前端引导用户走最后一步。
    return {
      ok: true,
      data: {
        status: "portal-ready",
        provider,
        message: "华为云账号已登录，还需完成一次应用授权才能拿到调用凭据。",
        portalCookieTail: String(session.cookie || "").slice(-8),
      },
    };
  } catch (e) {
    return err(400, "huawei_qr_failed", e.message || "扫码登录失败");
  }
}

// ── OfficeAce 纯 HTTP OAuth（服务端轮询，零浏览器） ───────────────────────
//
// 授权回调页在云端、不往本机跳，所以只要轮询 /v1/claw/auth/code 就能取码。
// 上游约束。

/** POST /api/accounts/officeace/login/start */
export async function officeAceStartHandler() {
  try {
    const { startOfficeAceLogin } = await import("../../gateway/officeace-login.js");
    const data = await startOfficeAceLogin();
    return { ok: true, data };
  } catch (e) {
    return err(502, "officeace_login_failed", e.message || "无法发起 OfficeAce 登录");
  }
}

/** POST /api/accounts/officeace/login/poll { flowId } */
export async function officeAcePollHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  if (!flowId) return err(422, "validation_failed", "flowId 必填");
  try {
    const { pollOfficeAceLogin } = await import("../../gateway/officeace-login.js");
    const result = await pollOfficeAceLogin(flowId);
    if (result.status !== "ready") {
      // needsPaste：云端没回传 code（上游 /auth/callback 自己 500），
      // 前端据此展开「粘贴回调链接」输入框。
      return {
        ok: true,
        data: { status: "pending", message: result.message, needsPaste: result.needsPaste === true },
      };
    }
    return { ok: true, data: await importOfficeAceAccount(flowId, result.credential) };
  } catch (e) {
    if (e?.code === "no_flow") return err(404, "login_flow_expired", e.message);
    if (e?.code === "expired") return err(400, "login_expired", e.message);
    return err(400, "officeace_login_failed", e.message || "OfficeAce 登录失败");
  }
}

/**
 * POST /api/accounts/officeace/login/complete { flowId, callbackUrl }
 *
 * 云端轮询拿不到码时的正路：用户从浏览器地址栏复制
 * `…/v1/claw/auth/callback?code=…&state=…` 粘回来，服务端用发起时保存的
 * PKCE verifier 换 token（不依赖云端存码）。
 */
export async function officeAceCompleteHandler(params, ctx, body, deps = {}) {
  const flowId = String(body?.flowId || "").trim();
  const callbackUrl = String(body?.callbackUrl || "").trim();
  if (!flowId) return err(422, "validation_failed", "flowId 必填");
  if (!callbackUrl) return err(422, "validation_failed", "请粘贴授权后浏览器地址栏里的整条链接");
  // deps.complete / deps.importAccount / deps.logger 仅测试注入（默认真实实现）：
  // 「上游 400 invalid authorization code → 用户看到人话」必须是行为断言，
  // 而不是 grep handler 源码里有没有 loginExchangeErrorText（审查 P1-2 / P2-5）。
  const complete = typeof deps.complete === "function"
    ? deps.complete
    : async (fid, cb) => (await import("../../gateway/officeace-login.js")).completeOfficeAceLoginWithCallbackUrl(fid, cb);
  const importAccount = typeof deps.importAccount === "function"
    ? deps.importAccount
    : (fid, cred) => importOfficeAceAccount(fid, cred);
  const logger = typeof deps.logger === "function" ? deps.logger : undefined;
  try {
    const result = await complete(flowId, callbackUrl);
    return { ok: true, data: await importAccount(flowId, result.credential) };
  } catch (e) {
    if (e?.code === "no_flow") return err(404, "login_flow_expired", e.message);
    if (e?.code === "expired") return err(400, "login_expired", e.message);
    // ★ 审查 P1-2：这里此前直接把 e.message 原样返回，线上形态是
    //   「换取临时凭据失败（HTTP 400）：invalid authorization code」——
    //   loginExchangeErrorText 里预留的 officeace 分支成了死代码。
    //   现在与其它 complete handler 同口径：
    //     · 终态输入错误（这条链接不是授权结果 / 没有 code / state 不匹配）原样放行
    //       —— 那些话本身就是用户下一步该做什么；
    //     · 其余（上游拒绝换码 / 字段缺失）翻成「授权码无效或已过期（上游 …），请重新授权」。
    //   两条分支都落脱敏日志（审查 P0-1）。
    const message = String(e?.message || "");
    const { logAndDescribeExchangeError, logLoginFailure, isNetworkFailure } =
      await import("../../gateway/login-error-text.js");
    const { describeLoginFailure, statusFromError } = await import("../services/login-error.js");
    const relayId = String(body?.relayId || "");
    const host = "sts.cn-north-4.myhuaweicloud.com";
    if (/已取消|已过期|链接里|请粘贴|请确认复制|不是授权|不会走完|还没走完|没有 code|无法解析|不匹配|会话不存在|请重新发起/i.test(message)) {
      logLoginFailure({
        scope: "login", provider: "officeace", stage: "complete", host,
        relayName: await relayNameOfForLog(relayId), error: e, status: statusFromError(e),
        ...(logger ? { logger } : {}),
      });
      return err(400, "officeace_login_failed", message || "OfficeAce 登录失败");
    }
    const friendly = isNetworkFailure(e, { status: statusFromError(e) })
      ? await describeLoginFailure(e, { relayId, host, provider: "officeace", stage: "complete", ...(logger ? { logger } : {}) })
      : logAndDescribeExchangeError("officeace", message, "login", logger);
    return err(400, "officeace_login_failed", friendly);
  }
}

/** 把凭据落成账号：轮询与粘贴两条路共用，避免两处口径分叉。 */
async function importOfficeAceAccount(flowId, credential) {
  const cred = credential || {};
  const { forgetOfficeAceFlow } = await import("../../gateway/officeace-login.js");
  forgetOfficeAceFlow(flowId);
  // 聊天用的是不过期的 model_app_key/secret；临时 AK/SK 用来续期与查配额
  const token = `${cred.modelAppKey}||${cred.modelAppSecret}${cred.baseUrl ? `@${cred.baseUrl}` : ""}`;
  const { importAccount } = await import("../services/accounts-service.js");
  const account = await importAccount({
    provider: "officeace",
    accessToken: token,
    refreshToken: cred.refreshToken || null,
    expiresIn: 365 * 24 * 3600,
    label: `OfficeAce ${String(cred.principalId || cred.accountId || "").slice(-8)}`.trim(),
    meta: {
      loginVia: "oauth",
      baseUrl: cred.baseUrl || "",
      accessKeyId: cred.accessKeyId || "",
      secretAccessKey: cred.secretAccessKey || "",
      securityToken: cred.securityToken || "",
      projectId: cred.projectId || "",
      expiresAt: cred.expiresAt || "",
      dpopKeyPair: cred.dpopKeyPair || null,
    },
  });
  return { status: "success", account };
}

// ── 百度通行证短信 / 账号密码登录（纯 HTTP） ──────────────────────────────
//
// sig 用 tk 做 AES key（算法见 gateway/baidu-sig.js），图形验证码透传给用户填。

/** POST /api/accounts/baidu/login/start */
export async function baiduLoginStartHandler(params, ctx, body) {
  const provider = String(body?.provider || "").trim();
  if (!["dumate", "kuku"].includes(provider)) return err(422, "unsupported_provider", "provider 不合法");
  try {
    const { startBaiduSession } = await import("../../gateway/baidu-login.js");
    const data = await startBaiduSession(
      provider,
      String(body?.fuid || "").trim(),
      String(body?.screen || "").trim(),
      String(body?.userAgent || "").trim(),
      String(body?.sdkSession || "").trim()
    );
    return { ok: true, data };
  } catch (e) {
    return err(502, "baidu_session_failed", e.message || "无法建立百度登录会话");
  }
}

/** GET /api/accounts/baidu/login/captcha?sessionId= → PNG */
export async function baiduCaptchaHandler(params, ctx, body, req, res, searchParams) {
  const sessionId = String(searchParams?.get("sessionId") || "").trim();
  if (!sessionId) {
    res.writeHead(422, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: { code: "validation_failed", message: "sessionId 必填" } }));
    return true;
  }
  try {
    const { baiduCaptchaImage } = await import("../../gateway/baidu-login.js");
    const { buffer } = await baiduCaptchaImage(sessionId);
    res.writeHead(200, {
      "content-type": "image/png",
      "content-length": String(buffer.length),
      "cache-control": "no-store, no-cache, must-revalidate",
      "x-content-type-options": "nosniff",
    });
    res.end(buffer);
    return true;
  } catch (e) {
    res.writeHead(404, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: false, error: { code: e?.code || "captcha_failed", message: e.message } }));
    return true;
  }
}

/** POST /api/accounts/baidu/login/sms/send { sessionId, phone, verifyCode? } */
export async function baiduSmsSendHandler(params, ctx, body) {
  const sessionId = String(body?.sessionId || "").trim();
  const phone = String(body?.phone || "").trim();
  if (!sessionId || !phone) return err(422, "validation_failed", "sessionId 与手机号必填");
  try {
    const { setBaiduVerifyCode, baiduSendSmsCode } = await import("../../gateway/baidu-login.js");
    if (body?.verifyCode) setBaiduVerifyCode(sessionId, body.verifyCode);
    const proof = Object.fromEntries(["fuid", "ds", "tk", "s", "k", "dv", "screen", "userAgent", "sdkSession"].map((key) => [key, String(body?.[key] || "")]));
    const data = await baiduSendSmsCode(sessionId, phone, proof);
    return { ok: true, data };
  } catch (e) {
    if (e?.code === "no_session") return err(404, "login_flow_expired", e.message);
    if (/格式不正确/.test(e?.message || "")) return err(422, "validation_failed", e.message);
    if (e?.code === "rate_limited") return err(429, "rate_limited", e.message);
    return err(502, "baidu_sms_failed", e.message || "短信发送失败");
  }
}

/** POST /api/accounts/baidu/login/sms/verify { sessionId, phone, code, provider } */
export async function baiduSmsVerifyHandler(params, ctx, body) {
  const sessionId = String(body?.sessionId || "").trim();
  const phone = String(body?.phone || "").trim();
  const code = String(body?.code || "").trim();
  const provider = String(body?.provider || "dumate").trim();
  if (!sessionId || !phone || !code) return err(422, "validation_failed", "sessionId / 手机号 / 验证码必填");
  if (!["dumate", "kuku"].includes(provider)) return err(422, "unsupported_provider", "provider 不合法");
  try {
    const { baiduLoginWithSms, forgetBaiduSession } = await import("../../gateway/baidu-login.js");
    const result = await baiduLoginWithSms(sessionId, phone, code, provider);
    // err_no=400704/400706：手机号关联多个百度账号——直接把账号列表带回去让用户选
    if (result?.needAccountSelect) {
      const mod = await import("../../gateway/baidu-login.js");
      const accounts = await mod.baiduSecondCardList(sessionId, provider).catch(() => ({ users: [] }));
      return { ok: true, data: { needAccountSelect: true, sessionId, provider, message: result.message, users: accounts.users } };
    }
    let { cookie } = result;

    // 必须真的换到渠道会话才算成功
    if (provider === "dumate") {
      const { getDumateToken } = await import("../../gateway/dumate.js");
      const { warmupDumateSession } = await import("../../gateway/dumate-warmup.js");
      cookie = await warmupDumateSession(cookie);
      await getDumateToken(cookie, { force: true });
    } else {
      const { ensureTokenTriple } = await import("../../gateway/kuku.js");
      await ensureTokenTriple(cookie, { force: true });
    }
    forgetBaiduSession(sessionId);
    const { importAccount } = await import("../services/accounts-service.js");
    const account = await importAccount({
      provider,
      accessToken: cookie,
      refreshToken: null,
      expiresIn: 30 * 24 * 3600,
      label: provider === "dumate" ? "DuMate" : "KukuAI",
      meta: { loginVia: "baidu-sms" },
    });
    return { ok: true, data: { account } };
  } catch (e) {
    if (e?.code === "no_session") return err(404, "login_flow_expired", e.message);
    if (e?.code === "need_verify_code") return err(400, "need_verify_code", e.message);
    return err(400, "baidu_login_failed", e.message || "登录失败");
  }
}

/** POST /api/accounts/baidu/login/accounts { sessionId } —— 400704 关联账号列表 */
export async function baiduSecondCardListHandler(params, ctx, body) {
  const sessionId = String(body?.sessionId || "").trim();
  const provider = String(body?.provider || "dumate").trim();
  if (!sessionId) return err(422, "validation_failed", "sessionId 必填");
  if (!["dumate", "kuku"].includes(provider)) return err(422, "unsupported_provider", "provider 不合法");
  try {
    const { baiduSecondCardList } = await import("../../gateway/baidu-login.js");
    const data = await baiduSecondCardList(sessionId, provider);
    return { ok: true, data };
  } catch (e) {
    if (e?.code === "no_session") return err(404, "login_flow_expired", e.message);
    return err(502, "baidu_secondcard_failed", e.message || "关联账号列表获取失败");
  }
}

/** POST /api/accounts/baidu/login/choose { sessionId, seckey, provider } —— 选中关联账号完成登录 */
export async function baiduSecondCardChooseHandler(params, ctx, body) {
  const sessionId = String(body?.sessionId || "").trim();
  const seckey = body?.seckey;
  const provider = String(body?.provider || "dumate").trim();
  if (!sessionId || seckey === undefined || seckey === null || seckey === "") {
    return err(422, "validation_failed", "sessionId 与 seckey 必填");
  }
  if (!["dumate", "kuku"].includes(provider)) return err(422, "unsupported_provider", "provider 不合法");
  try {
    const { baiduSecondCardChoose, forgetBaiduSession } = await import("../../gateway/baidu-login.js");
    let { cookie } = await baiduSecondCardChoose(sessionId, seckey, provider);
    if (provider === "dumate") {
      const { getDumateToken } = await import("../../gateway/dumate.js");
      const { warmupDumateSession } = await import("../../gateway/dumate-warmup.js");
      cookie = await warmupDumateSession(cookie);
      await getDumateToken(cookie, { force: true });
    } else {
      const { ensureTokenTriple } = await import("../../gateway/kuku.js");
      await ensureTokenTriple(cookie, { force: true });
    }
    forgetBaiduSession(sessionId);
    const { importAccount } = await import("../services/accounts-service.js");
    const account = await importAccount({
      provider,
      accessToken: cookie,
      refreshToken: null,
      expiresIn: 30 * 24 * 3600,
      label: provider === "dumate" ? "DuMate" : "KukuAI",
      meta: { loginVia: "baidu-sms-secondcard" },
    });
    return { ok: true, data: { account } };
  } catch (e) {
    if (e?.code === "no_session") return err(404, "login_flow_expired", e.message);
    return err(400, "baidu_login_failed", e.message || "关联账号登录失败");
  }
}

// ── 粘贴式 OAuth 登录（Accio / CodeArts，照 Trae 的做法） ─────────────────
//
// 这两家回调都指向 127.0.0.1，服务器部署下自动回调到不了网关。做法与 Trae
// 一致：让浏览器跳到本机端口（页面打不开是正常的），用户把地址栏里的完整
// 链接粘回面板，网关从中取 code/state 换凭证。

/**
 * POST /api/accounts/paste-oauth/start { provider, relayId? }
 *
 * relayId 用于「登录出网通道」：Accio / CodeArts / Antigravity 的授权页都在
 * 墙外（Google OAuth、阿里 ICBU、华为云），国内服务器直连不通，必须经中继。
 * 这里把 relayId 绑到本次登录流程，由 gateway/paste-oauth.js 内部用
 * runWithLoginFetch 包住整个换取凭证过程。
 */
export async function pasteOAuthStartHandler(params, ctx, body, deps = {}) {
  const provider = String(body?.provider || "").trim();
  if (!["accio", "accio-cn", "codearts", "antigravity"].includes(provider)) {
    return err(422, "unsupported_provider", "该渠道不支持粘贴式 OAuth 登录");
  }
  const relayId = String(body?.relayId || "").trim();
  // deps.start / deps.logger 仅测试注入（默认真实实现）：
  // 「start 失败是否说人话 + 是否落日志」必须是行为断言。
  const start = typeof deps.start === "function"
    ? deps.start
    : async (p) => {
      const mod = await import("../../gateway/paste-oauth.js");
      return p === "codearts"
        ? mod.startCodeartsPasteLogin({ relayId })
        : p === "antigravity"
          ? mod.startAntigravityPasteLogin({ relayId })
          : mod.startAccioPasteLogin(p, { relayId });
    };
  const logger = typeof deps.logger === "function" ? deps.logger : undefined;
  try {
    const data = await start(provider);
    return { ok: true, data };
  } catch (e) {
    // ★ 登录修复批 L1 + 审查 P0-1：网络层失败说人话（中继前 / 中继后两句不同），
    //   同时把原始错误（脱敏后）落进日志 —— 用户只看到一句话，
    //   排障时要能在「系统日志」里看到渠道 / 出口 / host / errno / 上游报文。
    const { loginFailure, loginHostOf } = await import("../services/login-error.js");
    return await loginFailure(e, {
      code: "paste_oauth_failed",
      relayId,
      host: loginHostOf(provider),
      provider,
      stage: "start",
      ...(logger ? { logger } : {}),
    });
  }
}

/**
 * POST /api/accounts/paste-oauth/complete { provider, flowId, callbackUrl }
 *
 * 注意：这里**不接收** relayId。出网通道在 start 阶段已随 flowId 记入
 * gateway/paste-oauth.js 的 pending 表，complete 从表里取——这样即使前端
 * 中途改了选择器，也不会出现「授权链接是 A 通道生成、换码却走 B 通道」的
 * 不一致（Antigravity 的 redirect_uri 与中继出口绑定，混用会换码失败）。
 * 前端即便多传一个 relayId 也一律忽略。
 */
export async function pasteOAuthCompleteHandler(params, ctx, body, deps = {}) {
  const provider = String(body?.provider || "").trim();
  const flowId = String(body?.flowId || "").trim();
  const callbackUrl = String(body?.callbackUrl || "").trim();
  if (!callbackUrl) return err(422, "validation_failed", "请粘贴回调链接");
  const logger = typeof deps.logger === "function" ? deps.logger : undefined;
  // deps.complete（complete / importAccount）仅测试注入：complete 的网络失败分支
  // 也要有行为断言（审查 P0-1 的四处入口之一）。
  const injectComplete = typeof deps.complete === "function" ? deps.complete : null;
  try {
    const mod = await import("../../gateway/paste-oauth.js");
    const { importAccount } = await import("../services/accounts-service.js");
    if (injectComplete) return await injectComplete(provider);

    if (provider === "codearts") {
      const result = await mod.completeCodeartsPasteLogin(flowId, callbackUrl);
      const cred = result.credential;
      const expiresMs = Date.parse(cred.expiresAt);
      const expiresIn = Number.isFinite(expiresMs)
        ? Math.max(60, Math.floor((expiresMs - Date.now()) / 1000))
        : 24 * 3600;
      const account = await importAccount({
        provider: "codearts",
        accessToken: JSON.stringify(cred),
        refreshToken: cred.refreshToken || null,
        expiresIn,
        label: cred.userName || "CodeArts",
        meta: {
          loginVia: result.viaTicket ? "paste-oauth-ticket" : "paste-oauth",
          codeartsCredential: cred,
          // ticket 通道没有 refresh token，界面上要提示「约 1 小时后需重登」
          ...(result.viaTicket ? { noRefresh: true } : {}),
        },
      });
      return {
        ok: true,
        data: {
          account,
          warning: result.viaTicket
            ? "本次经 ticket 通道登录，没有 refresh token，凭据约 1 小时后失效，需要重新登录。"
            : "",
        },
      };
    }

    // Antigravity（Google OAuth）
    if (provider === "antigravity") {
      const result = await mod.completeAntigravityPasteLogin(flowId, callbackUrl);
      const account = await importAccount({
        provider: "antigravity",
        accessToken: result.accessToken,
        refreshToken: result.refreshToken,
        expiresIn: result.expiresIn,
        label: "Antigravity",
        meta: { loginVia: "paste-oauth" },
      });
      return { ok: true, data: { account } };
    }

    // Accio
    if (provider !== "accio" && provider !== "accio-cn") {
      return err(422, "unsupported_provider", "provider 不合法");
    }
    const result = await mod.completeAccioPasteLogin(flowId, callbackUrl);
    const account = await importAccount({
      provider: result.providerId,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken || null,
      expiresIn: result.expiresIn,
      label: "Accio",
      // 换码响应里的 userId / utdid / sgcookie 一并入库；上游没给设备号时
      // importAccount 为新账号生成 desktop-<uuid>（见 accounts-service）。
      meta: {
        loginVia: "paste-oauth",
        ...(result.userId ? { userId: result.userId } : {}),
        ...(result.utdid ? { utdid: result.utdid } : {}),
        ...(result.sgcookie ? { sgcookie: result.sgcookie } : {}),
      },
    });
    return { ok: true, data: { account } };
  } catch (e) {
    // ★ 登录修复批 L7 + L1，审查 P0-1 补齐日志：先辨「用户可自行修正的输入问题」
    //   （原样给用户），再辨网络层失败（说连不到哪个 host），最后才按渠道翻译换码拒绝。
    //   三条分支都要落一条脱敏日志 —— 否则线上只剩「授权码无效」这种结论，
    //   看不到上游到底回了什么。
    const { logAndDescribeExchangeError, logLoginFailure } = await import("../../gateway/login-error-text.js");
    const message = String(e?.message || "");
    const { describeLoginFailure, loginHostOf, statusFromError } = await import("../services/login-error.js");
    const relayId = (await import("../../gateway/paste-oauth.js")).relayIdOfPasteLogin(flowId);
    const host = loginHostOf(provider);
    if (/已取消|已过期|链接里|请粘贴|请确认复制|不属于|被拒绝|没有 code|没有授权码|无法解析|不匹配|会话不存在|超时/i.test(message)) {
      // 终态输入错误：文案本身就是给用户的行动指引，原样返回；但仍留日志
      logLoginFailure({
        scope: "login", provider, stage: "complete", host, relayName: await relayNameOfForLog(relayId),
        error: e, status: statusFromError(e), ...(logger ? { logger } : {}),
      });
      return err(400, "paste_oauth_failed", message || "登录失败");
    }
    // 网络层失败（按 errno / code 判定，不用关键词猜；见 isNetworkFailure）
    const { isNetworkFailure } = await import("../../gateway/login-error-text.js");
    const friendly = isNetworkFailure(e, { status: statusFromError(e) })
      // 出网通道以 start 阶段为准（本接口不收 relayId），从 pending 表里取，
      // 这样「经中继「X」连不到」那半句能说出真实的中继名。
      ? await describeLoginFailure(e, { host, relayId, provider, stage: "complete", ...(logger ? { logger } : {}) })
      : logAndDescribeExchangeError(provider, message, "login", logger);
    return err(400, "paste_oauth_failed", friendly);
  }
}

/** 日志用：relayId → 中继名（拿不到就不写名字，不编造）。 */
async function relayNameOfForLog(relayId) {
  if (!relayId) return "";
  try {
    const { relayNameOf } = await import("../services/login-error.js");
    return await relayNameOf(relayId);
  } catch {
    return "";
  }
}

// ── Cline 设备授权登录（WorkOS RFC 8628，纯 HTTP） ────────────────────────
//
// 标准设备码流程：服务端要设备码 → 用户在任意设备打开授权页输码 → 服务端轮询。
// 不需要回调端口、不需要拦截域名、不需要自定义协议，服务器部署下完全可用。

/** POST /api/accounts/cline/device/start */
export async function clineDeviceStartHandler() {
  try {
    const { startClineDeviceLogin } = await import("../../gateway/cline-login.js");
    return { ok: true, data: await startClineDeviceLogin() };
  } catch (e) {
    return err(502, "cline_device_failed", e.message || "无法发起 Cline 设备授权");
  }
}

/** POST /api/accounts/cline/device/poll { flowId } */
export async function clineDevicePollHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  if (!flowId) return err(422, "validation_failed", "flowId 必填");
  try {
    const { pollClineDeviceLogin, forgetClineFlow } = await import("../../gateway/cline-login.js");
    const result = await pollClineDeviceLogin(flowId);
    if (result.status !== "success") return { ok: true, data: { status: "pending", message: result.message } };
    forgetClineFlow(flowId);
    const { importAccount } = await import("../services/accounts-service.js");
    const account = await importAccount(result.account);
    return { ok: true, data: { status: "success", account } };
  } catch (e) {
    if (e?.code === "no_flow") return err(404, "login_flow_expired", e.message);
    if (e?.code === "expired" || e?.code === "denied") return err(400, "cline_device_failed", e.message);
    return err(400, "cline_device_failed", e.message || "设备授权失败");
  }
}

// ── AutoClaw 国际版 OAuth（Zai / Google） ────────────────────────────────
//
// 国际版的官方主登录方式就是这两个 OAuth（手机表单在海外构建里被移除）。
// 第②步强制阿里云验证码，交给用户在浏览器里过；网关只做服务端的 ②③ 两跳。

/** GET /api/accounts/autoclaw/oauth/config?provider= */
export async function autoclawOauthConfigHandler(params, ctx, body, req, res, searchParams) {
  const provider = String(searchParams?.get("provider") || "autoclaw-global").trim();
  if (provider === "autoclaw-cn") {
    return err(400, "oauth_not_supported", "国内版不走 OAuth：它的官方登录方式是手机验证码");
  }
  try {
    const { autoclawOauthConfig } = await import("../../gateway/autoclaw.js");
    return { ok: true, data: await autoclawOauthConfig(provider) };
  } catch (e) {
    return err(502, "autoclaw_oauth_failed", e.message || "无法读取 OAuth 配置");
  }
}

/** POST /api/accounts/autoclaw/oauth/start { provider, vendor, captchaParam } */
export async function autoclawOauthStartHandler(params, ctx, body) {
  const provider = String(body?.provider || "autoclaw-global").trim();
  const vendor = String(body?.vendor || "zai").trim();
  const captchaParam = String(body?.captchaParam || "").trim();
  if (!captchaParam) return err(422, "captcha_required", "请先完成阿里云验证码，并把拿到的参数填进来");
  try {
    const { startAutoclawOauth } = await import("../../gateway/autoclaw.js");
    const data = await startAutoclawOauth(provider, vendor, captchaParam);
    return { ok: true, data };
  } catch (e) {
    return err(502, "autoclaw_oauth_failed", e.message || "无法获取授权地址");
  }
}

/** POST /api/accounts/autoclaw/oauth/complete { flowId, callbackUrl } */
export async function autoclawOauthCompleteHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  const callbackUrl = String(body?.callbackUrl || "").trim();
  if (!flowId || !callbackUrl) return err(422, "validation_failed", "flowId 与回调链接必填");
  try {
    const { completeAutoclawOauth, forgetAutoclawOauth } = await import("../../gateway/autoclaw.js");
    const accountInput = await completeAutoclawOauth(flowId, callbackUrl);
    forgetAutoclawOauth(flowId);
    const { importAccount } = await import("../services/accounts-service.js");
    const account = await importAccount(accountInput);
    return { ok: true, data: { account } };
  } catch (e) {
    return err(400, "autoclaw_oauth_failed", e.message || "AutoClaw 登录失败");
  }
}

// ── LobsterAI（有道龙虾）登录 ────────────────────────────────────────────
//
// 两步式（与 AutoClaw / OfficeAce 同一手法，因为回调落在**用户本机**
// 127.0.0.1:{port}/auth/callback，网关收不到）：
//   ① start  → 生成 uuid/firstKeyfrom + state，返回 portal 登录 URL
//   ② complete → 用户把地址栏整条回调链接粘回来 → 取 `code` → exchange
//      （回调里的授权码参数名是 `code`；历史构建用过 `authCode`，后端两种都认）
//
// ★ 这里**不选端口**：portal 会校验 redirect_uri 必须是
//   `http://127.0.0.1:{port}/auth/callback` 形态，但那个端口不需要真的监听 ——
//   用户是在浏览器里看到回调（页面打不开是正常的，与 AutoClaw 一致）。
//   所以固定一个官方客户端登记过的端口即可，不需要在本机起 http.Server，
//   也就不需要开放任何本地端口（这一点比参考实现的「起本地回调服务器」更保守）。

/** 未完成登录的流程：flowId → { uuid, firstKeyfrom, state, createdAt }。只在内存。 */
const lobsteraiPending = new Map();
/**
 * 登录流程有效期：30 分钟。
 *
 * ★ 2026-11-25 从 10 分钟提到 30 分钟（线上缺陷 F6：「完成登录」点不了）。
 *   用户走的是「打开登录页 → 在有道登录（可能要注册 / 收短信验证码）→ 复制回调
 *   链接 → 粘回面板」。10 分钟对「首次注册 + 收验证码」太紧，超时后即使用户手里
 *   的链接仍然有效，后端也换不出凭证。30 分钟与前端 sessionStorage 的恢复窗口一致。
 */
const LOBSTERAI_FLOW_TTL_MS = 30 * 60_000;

/**
 * 测试注入缝：换票 / 版本号用的 fetch。
 *
 * 生产路径不设置 → `directFetch`（原行为）。测试里换成桩，才能离线断言
 * 「拿到 state 就能换票并入库」而不用真连 lobsterai.youdao.com。
 * 形状照抄本仓既有做法（gateway/amazonquick.js 的 __setIdentityProbeOpenSocketForTest
 * 与 server/services/amazonquick-login-service.js 的 __setOAuthSessionClockForTest）：
 * 默认 null，传非函数即复位。
 */
let lobsteraiFetchForTest = null;

/** 仅供测试：注入换票 fetch（传 null 复位）。生产代码不得调用。 */
export function __setLobsteraiFetchForTest(fn) {
  lobsteraiFetchForTest = typeof fn === "function" ? fn : null;
}

/**
 * 本地回调端口。
 *
 * ★ 2026-11-22 更正（独立审查 P2-3 抓到我编造的依据）：
 *   第一版注释写「官方客户端登记的端口（portal 的 redirect_uri 白名单）」，**是假的**。
 *   审查员下载 portal 前端 chunk 实证：校验函数只要求
 *   `protocol === "http:" && hostname === "127.0.0.1" && pathname === "/auth/callback" && 有 port`
 *   —— **任何端口都行，没有白名单**，参考实现用的就是随机端口。
 *
 *   那为什么还固定一个值？为了让**提示文案**（"回调跳到 localhost:xxxx"）稳定、
 *   用户能对上号。选 53682 只是取个高位不常用的值，无特殊含义。
 *   反正我们**不监听**这个端口（回调落在用户本机，网关可能在远端），
 *   端口号只要合法即可。
 */
const LOBSTERAI_CALLBACK_PORT = 53682;

function sweepLobsteraiPending() {
  const now = Date.now();
  for (const [key, item] of lobsteraiPending) {
    if (now - item.createdAt > LOBSTERAI_FLOW_TTL_MS) lobsteraiPending.delete(key);
  }
}

/** POST /api/accounts/lobsterai/start —— 返回 portal 登录 URL */
export async function lobsteraiStartHandler(params, ctx, body) {
  try {
    const { createLobsteraiLoginSession, buildLobsteraiLoginUrl } = await import("../../gateway/lobsterai.js");
    const { randomBytes } = await import("node:crypto");
    sweepLobsteraiPending();
    const session = createLobsteraiLoginSession();
    const state = randomBytes(16).toString("hex");
    const loginUrl = buildLobsteraiLoginUrl(LOBSTERAI_CALLBACK_PORT, state);
    const flowId = `lb-${randomBytes(6).toString("hex")}`;
    lobsteraiPending.set(flowId, { ...session, state, createdAt: Date.now() });
    return { ok: true, data: { flowId, loginUrl, callbackPort: LOBSTERAI_CALLBACK_PORT } };
  } catch (e) {
    return err(500, "lobsterai_start_failed", e.message || "无法发起 LobsterAI 登录");
  }
}

/**
 * POST /api/accounts/lobsterai/complete { flowId?, callbackUrl }
 *
 * 回调链接形如 `http://127.0.0.1:53682/auth/callback?code=...&state=...`
 * 也接受 `authCode=`（上游不同构建用过两种字段名，后端一直兼容）。
 *
 * ── flowId 为什么变成可选（2026-11-25，线上缺陷 F6）
 *   原来只按 flowId 找登录流程，而 flowId 只存在于**面板页面的内存**里：
 *   用户刷新页面 / 换标签页打开面板后，手里那条有效的回调链接就既点不了、
 *   后端也换不出来。回调链接里本来就带着 `state`（发起时生成、原样带回），
 *   所以这里用 `state` 在 pending 表里兜底查找 —— 查找顺序：
 *     ① 有 flowId 且表里有 → 用它；
 *     ② 否则用回调里的 `state` 找 `item.state === state` 的那一条；
 *     ③ 都找不到 → 400 flow_not_found，文案说清下一步。
 *   流程只存内存（网关重启即清），文案里已如实说明 —— 不做落盘持久化。
 */
export async function lobsteraiCompleteHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  const callbackUrl = String(body?.callbackUrl || "").trim();
  // flowId 已变为可选：只有「两条都没给」才算必填缺失；缺链接时如实要链接
  // （只给 flowId 也换不出票 —— 凭据只能从回调链接里的 code 来）。
  if (!callbackUrl) {
    return flowId
      ? err(422, "validation_failed", "请粘贴回调链接")
      : err(422, "validation_failed", "flowId 与回调链接必填");
  }

  // 从整条 URL 里取授权码与 state。用 URL 解析而不是正则，链接里有 hash/编码也能处理。
  let authCode = "";
  let stateInCallback = "";
  try {
    const url = new URL(callbackUrl);
    authCode = url.searchParams.get("authCode") || url.searchParams.get("code") || "";
    stateInCallback = url.searchParams.get("state") || "";
  } catch {
    // 不是合法 URL：退化成「用户直接粘了 authCode」的情况
    authCode = callbackUrl;
  }
  if (!authCode) return err(422, "validation_failed", "回调链接里没有 authCode，请确认粘的是完整的地址栏链接");

  sweepLobsteraiPending();
  let pending = flowId ? lobsteraiPending.get(flowId) : null;
  if (!pending && stateInCallback) {
    for (const item of lobsteraiPending.values()) {
      if (item.state === stateInCallback) { pending = item; break; }
    }
  }
  if (!pending) {
    return err(
      400,
      "flow_not_found",
      "没找到这次登录：可能已超过 30 分钟，或网关重启过。请重新点「打开登录页」发起登录，再粘贴新的回调链接",
    );
  }
  if (stateInCallback && pending.state && stateInCallback !== pending.state) {
    return err(400, "state_mismatch", "回调的 state 与本次登录不匹配，请重新发起登录");
  }

  try {
    const { exchangeLobsteraiAuthCode, lobsteraiClientVersion } = await import("../../gateway/lobsterai.js");
    const { directFetch } = await import("../../net/direct-fetch.js");
    // 测试注入缝优先；生产恒为 directFetch（见 __setLobsteraiFetchForTest）
    const fetchFn = lobsteraiFetchForTest || directFetch;
    const version = await lobsteraiClientVersion(fetchFn);
    const cred = await exchangeLobsteraiAuthCode(authCode, pending, version, fetchFn);
    // 用 state 兜底找到的条目也要按它自己的 key 删除（之前只删请求里的 flowId）
    const foundFlowId = flowId && lobsteraiPending.get(flowId) === pending
      ? flowId
      : [...lobsteraiPending.entries()].find(([, item]) => item === pending)?.[0];
    if (foundFlowId) lobsteraiPending.delete(foundFlowId);

    const { importAccount } = await import("../services/accounts-service.js");
    const account = await importAccount({
      provider: "lobsterai",
      accessToken: cred.accessToken,
      refreshToken: cred.refreshToken || null,
      label: cred.nickname || cred.uid || "LobsterAI",
      // ★ uuid / firstKeyfrom / latestKeyfrom 必须落 meta：
      //   续期时要用，丢了就只能重新登录（见 gateway/lobsterai.js 文件头）。
      meta: {
        uuid: pending.uuid,
        firstKeyfrom: pending.firstKeyfrom,
        latestKeyfrom: cred.latestKeyfrom,
        uid: cred.uid || "",
        userId: cred.userId || "",
        nickname: cred.nickname || "",
      },
      ...(cred.expiresAt ? { expiresAt: cred.expiresAt } : {}),
    });
    return { ok: true, data: { account } };
  } catch (e) {
    return err(400, "lobsterai_login_failed", e.message || "LobsterAI 登录失败");
  }
}

// ── Capy（capy.ai）登录 ──────────────────────────────────────────────────
//
// 参考实现的「浏览器登录」是在**网关所在机器**弹 Chrome 并用 CDP 读 cookie。
// 本仓网关跑在远端服务器上，弹不出窗口给用户看 —— 所以改成：
//   ① start    → 返回 capy.ai/sign-in，面板新开窗口让用户登录
//   ② complete → 用户从 DevTools 复制 Clerk 的 `__client` cookie 粘回面板
// 后面的校验、取组织、注册设备、起隧道全部自动，与参考实现一致。
//
// ★ 拿到 cookie 不等于登录成功：Clerk 在未登录时也会下发**匿名** `__client`。
//   所以 complete 必须真的去换票并调 /app/me，换不出 active session 就拒绝。

const capyPending = new Map();
const CAPY_FLOW_TTL_MS = 10 * 60_000;

function sweepCapyPending() {
  const now = Date.now();
  for (const [key, item] of capyPending) {
    if (now - item.createdAt > CAPY_FLOW_TTL_MS) capyPending.delete(key);
  }
}

/** POST /api/accounts/capy/start —— 返回登录页地址 */
export async function capyStartHandler() {
  sweepCapyPending();
  const flowId = `cy-${randomBytes(6).toString("hex")}`;
  capyPending.set(flowId, { createdAt: Date.now() });
  return { ok: true, data: { flowId, loginUrl: "https://capy.ai/sign-in" } };
}

/**
 * POST /api/accounts/capy/complete { flowId, clientCookie }
 *
 * 校验链：换票 → /app/me → 组织 → 注册设备 → 模型（必须有免费广告模型）→ 落库 → 起 daemon。
 * 任一步失败都明确报错，不落「半个账号」。
 */
export async function capyCompleteHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  let cookie = String(body?.clientCookie || "").trim();
  if (!flowId || !cookie) return err(422, "validation_failed", "flowId 与 __client cookie 必填");

  sweepCapyPending();
  if (!capyPending.has(flowId)) return err(400, "flow_expired", "这次登录已取消或已过期（超过 10 分钟），请重新发起");

  // 容错：用户可能把整段 `__client=xxx; ...` 或带其它 cookie 的串粘进来
  if (cookie.includes("=") || cookie.includes(";")) {
    const m = cookie.match(/(?:^|[;\s])__client=([^;\s]+)/);
    cookie = m ? m[1] : "";
    if (!cookie) return err(422, "validation_failed", "粘贴的内容里找不到 __client cookie");
  }
  cookie = decodeURIComponent(cookie);

  try {
    const { directFetch } = await import("../../net/direct-fetch.js");
    const {
      createCapySession,
      capyMe,
      capyOrganizations,
      capyEnrollDevice,
      capyModels,
      isFirstPartyModel,
      CAPY,
    } = await import("../../gateway/capy.js");
    const session = createCapySession({ cookie, fetchFn: directFetch });
    const signal = AbortSignal.timeout(45_000);

    const me = await capyMe(session, signal);
    const orgs = await capyOrganizations(session, signal);
    if (orgs.length === 0) return err(400, "no_org", "该 Capy 账号下没有组织");
    const org = orgs[0];

    const allModels = await capyModels(session, org.id, { freeOnly: false, signal });
    const free = allModels.filter(isFirstPartyModel);
    if (free.length === 0) {
      const regionBlocked = allModels.some((m) => m?.ads === true && m?.unavailable === "region");
      if (regionBlocked) {
        return err(
          400,
          "capy_region_blocked",
          "Capy 免费广告模型在当前出口地区不可用（region 限制）：请在「登录出网通道」选择美国等支持的境外中继节点后重试",
        );
      }
      return err(400, "no_free_model", "该账号没有可用的免费广告模型（Capy 可能调整了免费策略）");
    }
    const device = await capyEnrollDevice(session, { hostname: "freeload-gateway", org: org.id, signal });

    const { importAccount } = await import("../services/accounts-service.js");
    const account = await importAccount({
      provider: "capy",
      accessToken: cookie,
      label: String(me?.email || me?.name || me?.id || "Capy").slice(0, 64),
      meta: {
        orgId: org.id,
        orgName: org.name,
        userId: String(me?.id || ""),
        email: String(me?.email || ""),
        deviceId: device.deviceId,
        deviceToken: device.token,
        machineId: device.machineId,
        loginVia: "cookie",
        freeModels: free.map((m) => m.id).slice(0, 32),
      },
    });
    capyPending.delete(flowId);

    // 起 daemon + 自举模板线程。失败不影响「账号已登录」这个事实 ——
    // 面板会显示 daemonState.lastError，网关重启时 startAll 会再试。
    // ★ 只传 id：`account` 是 importAccount 的 API 返回值（没有 oauth/meta），
    //   startForAccount 会按 id 从库里重读完整记录（审查 P0-2）。
    const daemon = await import("../services/capy-daemon-service.js");
    const daemonUp = await daemon.startForAccount({ id: account.id, provider: "capy" });

    // 如实回报隧道状态：起不来就说没起来，不能让前端显示「隧道已建立」
    return {
      ok: true,
      data: {
        account,
        org: org.name,
        freeModels: free.length,
        signInUrl: CAPY.signInUrl,
        daemonStarted: Boolean(daemonUp),
      },
    };
  } catch (e) {
    const msg = e?.message || "Capy 登录失败";
    if (/活跃的 Clerk 会话/.test(msg)) return err(401, "not_signed_in", `${msg}：请确认已在浏览器里完成 Capy 登录，再重新复制 __client`);
    return err(400, "capy_login_failed", msg);
  }
}

// ── CPA 六渠道登录（Codex / Claude / Grok / Kimi / Muse / Devin） ─────────
//
// 三种形态（accounts/cpa-login.js）：
//   · 粘贴回调 URL：codex / claude（PKCE 授权链接指向 127.0.0.1，用户粘回地址栏）
//   · 粘贴 code：devin（官方 headless 形态，登录页直接显示授权码）
//   · 设备码轮询：grok / kimicode / muse（RFC 8628，前台手动触发 poll）

const CPA_PASTE_PROVIDERS = ["codex", "claude", "devin"];
const CPA_DEVICE_PROVIDERS = ["grok", "kimicode", "muse"];

/** POST /api/accounts/cpa/start { provider, relayId? } —— relayId 绑定到本次登录流程（被墙的 OAuth 端点经中继出海） */
export async function cpaStartHandler(params, ctx, body, deps = {}) {
  const provider = String(body?.provider || "").trim();
  const relayId = String(body?.relayId || "").trim();
  if (![...CPA_PASTE_PROVIDERS, ...CPA_DEVICE_PROVIDERS].includes(provider)) {
    return err(422, "unsupported_provider", "该渠道不支持 CPA 登录");
  }
  const logger = typeof deps.logger === "function" ? deps.logger : undefined;
  try {
    const mod = await import("../../accounts/cpa-login.js");
    const starters = {
      codex: mod.startCodexPasteLogin,
      claude: mod.startClaudePasteLogin,
      devin: mod.startDevinLogin,
      grok: mod.startGrokDeviceLogin,
      kimicode: mod.startKimiDeviceLogin,
      muse: mod.startMuseDeviceLogin,
    };
    const data = await (typeof deps.start === "function"
      ? deps.start(provider)
      : starters[provider]({ relayId }));
    // 设备码渠道由**服务端**后台轮询（浏览器标签页休眠会停摆，服务器定时器不受限）；
    // 前端只通过 GET /api/accounts/cpa/:flowId 读结果。
    if (CPA_DEVICE_PROVIDERS.includes(provider)) {
      const { startLoginPolling } = await import("../services/login-poller.js");
      const polls = {
        grok: mod.pollGrokDeviceLogin,
        kimicode: mod.pollKimiDeviceLogin,
        muse: mod.pollMuseDeviceLogin,
      };
      startLoginPolling({
        flowId: data.flowId,
        poll: () => polls[provider](data.flowId),
        intervalMs: data.intervalMs || 5000,
        label: `CPA ${provider}`,
      });
    }
    return { ok: true, data: { ...data, provider } };
  } catch (e) {
    // ★ 登录修复批 L1：网络层失败 / 上游 403+HTML 要说人话（「直连连不到 auth.x.ai，
    //   请在『登录出网通道』选一条中继」），而不是把 `fetch failed` 或整页 Cloudflare
    //   拦截页塞给用户。原始报文保留在日志里（见 login-error.js）。
    const { loginFailure, loginHostOf } = await import("../services/login-error.js");
    return await loginFailure(e, {
      code: "cpa_login_failed",
      relayId,
      host: loginHostOf(provider),
      provider,
      stage: "start",
      ...(logger ? { logger } : {}),
    });
  }
}

/** GET /api/accounts/cpa/:flowId —— 设备码渠道的服务端轮询结果 */
export async function cpaPollResultHandler(params) {
  const { getLoginPollingResult } = await import("../services/login-poller.js");
  const result = getLoginPollingResult(params.flowId);
  if (!result) return err(404, "login_flow_expired", "登录流程不存在或已过期，请重新发起");
  if (result.status === "success") return { ok: true, data: { status: "success", account: result.account } };
  if (result.status === "failed") return err(400, "cpa_login_failed", result.message || "设备授权失败");
  return { ok: true, data: { status: "pending", message: result.message || "等待用户在授权页确认…" } };
}

/** POST /api/accounts/cpa/complete { provider, flowId, callbackUrl } —— 粘贴形态（codex/claude/devin） */
export async function cpaCompleteHandler(params, ctx, body, deps = {}) {
  const provider = String(body?.provider || "").trim();
  const flowId = String(body?.flowId || "").trim();
  const callbackUrl = String(body?.callbackUrl || "").trim();
  if (!callbackUrl) return err(422, "validation_failed", "请粘贴回调链接或授权码");
  if (!CPA_PASTE_PROVIDERS.includes(provider)) {
    return err(422, "unsupported_provider", "该渠道不走粘贴式登录");
  }
  const logger = typeof deps.logger === "function" ? deps.logger : undefined;
  try {
    const mod = await import("../../accounts/cpa-login.js");
    const completers = {
      codex: mod.completeCodexPasteLogin,
      claude: mod.completeClaudePasteLogin,
      devin: mod.completeDevinLogin,
    };
    // deps.complete 仅测试注入：complete 的三条失败分支（输入错误 / 网络 / 换码拒绝）
    // 要有行为断言（审查 P0-1 的第四处入口）。
    const result = await (typeof deps.complete === "function"
      ? deps.complete(provider)
      : completers[provider](flowId, callbackUrl));
    const { importAccount } = await import("../services/accounts-service.js");
    const account = await importAccount({
      provider: result.providerId,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken || null,
      expiresIn: result.expiresIn || undefined,
      relayId: result.relayId || null,
      meta: { loginVia: "cpa-paste", ...(result.meta || {}) },
    });
    return { ok: true, data: { account } };
  } catch (e) {
    // ★ 登录修复批 L7 + 审查 P0-1：换码失败的文案统一走纯函数（不把上游 JSON /
    //   内部术语原样甩给用户）。区间判断：终态语义类（「已取消 / 已过期 / 链接里没有」）
    //   原样保留 —— 那些本身就是给用户看的行动指引；只有上游拒绝 / 字段缺失
    //   才翻成「授权码无效或已过期」。三条分支都落脱敏日志。
    const message = String(e?.message || "");
    const { logAndDescribeExchangeError, logLoginFailure, isNetworkFailure } =
      await import("../../gateway/login-error-text.js");
    const { describeLoginFailure, loginHostOf, statusFromError } = await import("../services/login-error.js");
    const host = loginHostOf(provider);
    const relayId = String(body?.relayId || "");
    if (/已取消|已过期|链接里|请粘贴|请确认复制|不属于|被拒绝/.test(message)) {
      logLoginFailure({
        scope: "login", provider, stage: "complete", host,
        relayName: await relayNameOfForLog(relayId), error: e, status: statusFromError(e),
        ...(logger ? { logger } : {}),
      });
      return err(400, "cpa_login_failed", message || "登录失败");
    }
    // 网络层失败按 errno / code 判定（不用关键词猜，见 isNetworkFailure）
    const friendly = isNetworkFailure(e, { status: statusFromError(e) })
      ? await describeLoginFailure(e, { relayId, host, provider, stage: "complete", ...(logger ? { logger } : {}) })
      : logAndDescribeExchangeError(provider, message, "login", logger);
    return err(400, "cpa_login_failed", friendly);
  }
}

/** POST /api/accounts/cpa/poll { provider, flowId } —— 设备码形态（grok/kimi/muse），前台手动触发 */
export async function cpaPollHandler(params, ctx, body) {
  const provider = String(body?.provider || "").trim();
  const flowId = String(body?.flowId || "").trim();
  if (!CPA_DEVICE_PROVIDERS.includes(provider)) {
    return err(422, "unsupported_provider", "该渠道不走设备码登录");
  }
  try {
    const mod = await import("../../accounts/cpa-login.js");
    const polls = { grok: mod.pollGrokDeviceLogin, kimicode: mod.pollKimiDeviceLogin, muse: mod.pollMuseDeviceLogin };
    const result = await polls[provider](flowId);
    if (result.status !== "success") {
      return { ok: true, data: { status: "pending", message: result.message || "等待用户在授权页确认…" } };
    }
    mod.forgetCpaLogin(flowId);
    const { importAccount } = await import("../services/accounts-service.js");
    const account = await importAccount({
      ...result.account,
      meta: { loginVia: "cpa-device", ...(result.account.meta || {}) },
    });
    return { ok: true, data: { status: "success", account } };
  } catch (e) {
    return err(400, "cpa_login_failed", e.message || "设备授权失败");
  }
}

/** GET /api/accounts/remote/capabilities */
export async function capabilitiesHandler() {
  return { ok: true, data: { readiness: remoteLoginReadiness(), providers: remoteCapableProviders() } };
}

// ── 百度通行证扫码登录（纯 HTTP，不起浏览器） ────────────────────────────
//
// DuMate 与 KukuAI 的登录态都是百度通行证 Cookie，而通行证有公开的扫码
// HTTP 协议。这条链路完全不需要浏览器进程：既没有 Chromium 常驻，也没有
// 截屏推送，用户只看到一张二维码图。

/** POST /api/accounts/baidu/start { provider } */
export async function baiduStartHandler(params, ctx, body) {
  const provider = String(body?.provider || "").trim();
  if (provider !== "dumate" && provider !== "kuku") {
    return err(422, "unsupported_provider", "该渠道不支持百度扫码登录");
  }
  try {
    const { startBaiduQrLogin } = await import("../../gateway/baidu-qr.js");
    const proof = Object.fromEntries(["fuid", "screen", "userAgent", "sdkSession"].map((key) => [key, String(body?.[key] || "")]));
    const data = await startBaiduQrLogin(provider, proof);
    return { ok: true, data: { ...data, provider } };
  } catch (e) {
    return err(502, "baidu_qr_failed", e.message || "二维码获取失败");
  }
}

/** GET /api/accounts/baidu/qr?flowId= —— 直接透传上游 PNG */
export async function baiduQrHandler(params, ctx, body, req, res, searchParams) {
  const flowId = String(searchParams?.get("flowId") || "").trim();
  if (!flowId) {
    res.writeHead(422, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: { code: "validation_failed", message: "flowId 必填" } }));
    return true;
  }
  try {
    const { baiduQrImage } = await import("../../gateway/baidu-qr.js");
    const png = await baiduQrImage(flowId);
    res.writeHead(200, {
      "content-type": "image/png",
      "content-length": String(png.length),
      // 二维码带一次性 sign，任何缓存都可能把过期图给用户
      "cache-control": "no-store, no-cache, must-revalidate",
      "x-content-type-options": "nosniff",
    });
    res.end(png);
    return true;
  } catch (e) {
    const status = e?.code === "not_found" ? 404 : 502;
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: false, error: { code: e?.code || "qr_failed", message: e.message || "二维码读取失败" } }));
    return true;
  }
}

/**
 * POST /api/accounts/baidu/poll { flowId, provider }
 * 轮询扫码结果；已确认时直接把账号导入池子。
 */
export async function baiduPollHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  const provider = String(body?.provider || "").trim();
  if (!flowId) return err(422, "validation_failed", "flowId 必填");
  if (provider !== "dumate" && provider !== "kuku") {
    return err(422, "unsupported_provider", "provider 不合法");
  }
  try {
    const { pollBaiduQrLogin, forgetBaiduFlow } = await import("../../gateway/baidu-qr.js");
    const result = await pollBaiduQrLogin(flowId, provider);
    if (result.status !== "ready") return { ok: true, data: { status: "pending", message: result.message } };

    let cookie = result.account?.cookie || "";
    if (provider === "dumate") {
      const { getDumateToken } = await import("../../gateway/dumate.js");
      const { warmupDumateSession } = await import("../../gateway/dumate-warmup.js");
      cookie = await warmupDumateSession(cookie);
      await getDumateToken(cookie, { force: true });
    } else {
      const { ensureTokenTriple, effectiveKukuCookie } = await import("../../gateway/kuku.js");
      await ensureTokenTriple(cookie, { force: true });
      cookie = effectiveKukuCookie(cookie);
    }
    const { importAccount } = await import("../services/accounts-service.js");
    const account = await importAccount({
      provider,
      accessToken: cookie,
      refreshToken: null,
      expiresIn: 30 * 24 * 3600,
      label: provider === "dumate" ? "DuMate" : "KukuAI",
      meta: { loginVia: "baidu-qr" },
    });
    forgetBaiduFlow(flowId);
    return { ok: true, data: { status: "success", account } };
  } catch (e) {
    // 上游校验未过（例如 Kuku 需要 genflowpro 作用域的 STOKEN）
    if (e?.code === "validation_failed") return err(400, "validation_failed", e.message);
    return err(400, "baidu_login_failed", e.message || "扫码登录失败");
  }
}

/**
 * GET /api/accounts/remote/panel?flowId=
 * 把登录页拆成原生控件（二维码 / 输入框 / 按钮 / 提示），供前端渲染表单。
 */
export async function panelHandler(params, ctx, body, req, res, searchParams) {
  const flowId = String(searchParams?.get("flowId") || "").trim();
  if (!flowId) return err(422, "validation_failed", "flowId 必填");
  try {
    const data = await remoteLoginPanel(flowId);
    return { ok: true, data: data || { qr: [], fields: [], actions: [], notices: [] } };
  } catch (e) {
    if (e?.code === "not_found") return err(404, "login_flow_expired", e.message);
    return err(502, "panel_scan_failed", e.message || "登录页解析失败");
  }
}

/**
 * GET /api/accounts/remote/qr?flowId=&index=
 * 直接返回二维码 PNG。跨域图片 fetch 会被 CORS 挡掉，所以走元素截图。
 */
export async function qrHandler(params, ctx, body, req, res, searchParams) {
  const flowId = String(searchParams?.get("flowId") || "").trim();
  const index = Number(searchParams?.get("index") || 0);
  if (!flowId) {
    res.writeHead(422, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: { code: "validation_failed", message: "flowId 必填" } }));
    return true;
  }
  try {
    const png = await remoteLoginQrImage(flowId, Number.isFinite(index) ? index : 0);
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
    res.end(JSON.stringify({ ok: false, error: { code: e?.code || "qr_failed", message: e.message || "二维码读取失败" } }));
    return true;
  }
}

/**
 * POST /api/accounts/remote/act { flowId, action }
 * 原生控件的操作（填输入框 / 点击按钮），写回真实 DOM。
 */
export async function actHandler(params, ctx, body) {
  const flowId = String(body?.flowId || "").trim();
  const action = body?.action;
  if (!flowId || !action || typeof action !== "object") {
    return err(422, "validation_failed", "flowId 与 action 必填");
  }
  if (!["fill", "click", "select"].includes(String(action.type || ""))) {
    return err(422, "validation_failed", "action.type 只支持 fill / click / select");
  }
  try {
    const data = await remoteLoginAct(flowId, action);
    return { ok: true, data };
  } catch (e) {
    if (e?.code === "not_found") return err(404, "login_flow_expired", e.message);
    return err(400, "remote_action_failed", e.message || "操作失败");
  }
}

/**
 * 处理上游 OAuth 302 回来的授权码（浏览器与网关同机，所以能落到这里）。
 * 路径由各渠道的 redirect_uri 决定，必须在 /api 之外注册（授权页按原样回跳）。
 */
export async function oauthCallbackHandler(pathName, searchParams, res) {
  try {
    const state = await handleOAuthCallback({ pathName, query: searchParams });
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(renderResultPage(true, state?.account?.label || "账号"));
    return true;
  } catch (e) {
    logWarn("login", `OAuth 回调处理失败：${e?.message || e}`);
    res.writeHead(400, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(renderResultPage(false, e?.message || "授权回调处理失败"));
    return true;
  }
}

/** 浏览器里看到的落地页：纯文本 + 一句提示，不留任何凭据。 */
function renderResultPage(ok, detail) {
  const title = ok ? "授权完成" : "授权失败";
  const body = ok
    ? `账号「${escapeHtml(detail)}」已加入网关。可以关闭这个标签页，回到面板继续。`
    : `上游回调处理失败：${escapeHtml(detail)}`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0f1115;color:#e6e9ef;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}main{text-align:center;max-width:32rem;padding:0 1.5rem}h1{font-size:1.25rem;margin:0 0 .75rem}p{color:#9aa4b2;line-height:1.7;margin:0}</style>
</head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

// ── Amazon Quick（AWS sso-oidc 三段式粘贴 PKCE）────────────────────────────
//
// 三段（对应参考实现的 /admin/oauth/discover /start /callback）：
//   ① discover → 官方发现链接（qwSurface），用户浏览器登录后把 127.0.0.1 地址粘回
//   ② start    → 解析 tenant/issuer/region → 注册 OIDC client → 授权链接
//   ③ complete → 粘贴 http://127.0.0.1:18080/oauth/callback?code=…&state=… → 换 token 入池
//
// ★ 为什么全部靠粘贴：AWS sso-oidc 只接受本机回环 redirect_uri，网关在远端
//   服务器上收不到（见 gateway/amazonquick-login.js 文件头）。
// ★ relayId：discover 只是拼链接（不出网），start / complete / import 都会出网，
//   必须把面板选的通道带上。http-server 只对「请求体里有 relayId」自动包作用域，
//   而 complete 的 relayId 来自会话表（前端可能没带），所以编排层内部再包一次。

/**
 * POST /api/accounts/amazonquick/discover { callbackPort? }
 * 只拼链接，不出网。callbackPort 必须在 1024–65535（oauth_admin.go:191-193）。
 */
export async function amazonquickDiscoverHandler(params, ctx, body) {
  try {
    const { discoverQuick } = await import("../services/amazonquick-login-service.js");
    return { ok: true, data: discoverQuick({ callbackPort: body?.callbackPort ?? body?.callback_port }) };
  } catch (e) {
    if (e?.code === "invalid_callback_port") return err(422, e.code, e.message);
    return err(500, "amazonquick_discover_failed", e?.message || "无法生成发现链接");
  }
}

/**
 * POST /api/accounts/amazonquick/start
 * { discoveryCallbackUrl?, tenantUrl?, region?, issuerUrl?, scopes?, callbackPort?, relayId? }
 *
 * 分场景报错（本仓惯例，不让用户对着「失败」猜）：
 *   · 发现回调里是 error → invalid_discovery_url（带上游原话）
 *   · 没给 tenant 且池里也没有 → invalid_tenant_url
 *   · issuer 不是 https → invalid_issuer_url
 *   · client/register 失败 → 502 + 上游原文
 */
export async function amazonquickStartHandler(params, ctx, body) {
  const { startQuickOAuth } = await import("../services/amazonquick-login-service.js");
  try {
    const data = await startQuickOAuth({
      tenantUrl: body?.tenantUrl,
      discoveryCallbackUrl: body?.discoveryCallbackUrl,
      region: body?.region,
      issuerUrl: body?.issuerUrl,
      scopes: body?.scopes,
      callbackPort: body?.callbackPort ?? body?.callback_port,
      relayId: body?.relayId,
    });
    return { ok: true, data };
  } catch (e) {
    const code = e?.code || "amazonquick_start_failed";
    if (code === "invalid_callback_port" || code === "invalid_issuer_url"
      || code === "invalid_discovery_url" || code === "invalid_tenant_url") {
      return err(422, code, e.message);
    }
    // 注册失败（上游拒 / 网络不通）按 502：与其它渠道的 start 一致
    return err(502, "amazonquick_register_failed", e?.message || "注册 OIDC 客户端失败");
  }
}

/**
 * POST /api/accounts/amazonquick/complete { state, redirectUrl, code?, tenantUrl? }
 *
 * 状态码映射（oauth_admin.go:424-446）：
 *   缺 state / 回调 state 不匹配 → 400（参考实现 missing_state 与
 *     oauth_state_mismatch 都回 StatusBadRequest）；回调里带 error 也回 400；
 *   缺 code / 回调链接无法解析 → 400（参考实现 oauth_admin.go:393 与 :429
 *     同样回 StatusBadRequest）；
 *   未找到 → 404 oauth_session_not_found；过期 → 410 oauth_session_expired；
 *   正在换码 → 409 oauth_session_in_flight。
 *   前端只按 error.code 与 message 展示（web/js/components/amazonquick-login.js），
 *   不读状态码，所以这处对齐参考实现不影响面板行为。
 */
export async function amazonquickCompleteHandler(params, ctx, body) {
  const { completeQuickOAuth } = await import("../services/amazonquick-login-service.js");
  try {
    const data = await completeQuickOAuth({
      state: body?.state,
      redirectUrl: body?.redirectUrl ?? body?.callbackUrl ?? body?.redirect_url,
      code: body?.code,
      tenantUrl: body?.tenantUrl,
      relayId: body?.relayId,
    });
    return { ok: true, data };
  } catch (e) {
    const code = e?.code || "amazonquick_login_failed";
    const status = code === "oauth_session_not_found" ? 404
      : code === "oauth_session_expired" ? 410
        : code === "oauth_session_in_flight" ? 409
          : (code === "missing_state" || code === "oauth_state_mismatch"
            || code === "oauth_callback_error" || code === "missing_code"
            || code === "invalid_callback_url") ? 400
              : code === "save_account_failed" ? 500
                : 502;
    return err(status, code, e?.message || "Amazon Quick 登录失败");
  }
}

/**
 * POST /api/accounts/amazonquick/import { payload, relayId? }
 *
 * payload 支持 quick2api accounts.json 的三种形态（单对象 / 数组 / {accounts:[]}）。
 * 账号里的 client_secret 经 metaForStorage 加密后才落盘（见 gateway/amazonquick-login.js）。
 */
export async function amazonquickImportHandler(params, ctx, body) {
  const { importQuickAccounts } = await import("../services/amazonquick-login-service.js");
  try {
    const data = await importQuickAccounts({
      payload: body?.payload,
      relayId: body?.relayId,
    });
    return { ok: true, data };
  } catch (e) {
    const message = e?.message || "Amazon Quick 账号导入失败";
    if (e?.code === "empty_accounts") return err(422, "empty_accounts", "JSON 里没有任何账号");
    // 解析类错误：把「哪个账号缺什么」原样给前端（参考实现同口径）
    return err(422, e?.code || "invalid_accounts_json", message);
  }
}

function err(status, code, message) {
  return { status, body: { ok: false, error: { code, message } } };
}
