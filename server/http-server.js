import { createServer } from "node:http";
import { createRouter } from "./router.js";
import { serveStatic } from "./static.js";
import { guard, apiHeaders, extractCandidateKey } from "./guard.js";
import { handleChatCompletions, createRateLimiter } from "../gateway/inbound-server.js";
import { runWithLoginFetch, loginFetchByRelayId } from "../net/login-scope.js";
import { handleMessages, handleCountTokens, handleModels } from "../gateway/messages-server.js";
import { handleImagesGenerations, handleImagesEdits } from "../gateway/image-server.js";
import { handleSearch } from "../gateway/search-server.js";
import { readConfig, apiKeyConfigured, verifyApiKey } from "../config/settings-store.js";
import { readAccounts } from "../accounts/store.js";
import { readRelays } from "../store/relays-store.js";
import { resolveRelay } from "../relays/registry.js";
import { modelsPayload } from "./services/models-service.js";
import * as accountsApi from "./api/accounts.js";
import * as relaysApi from "./api/relays.js";
import * as clashRelaysApi from "./api/clash-relays.js";
import * as deployEventsApi from "./api/deploy-events.js";
import * as modelsApi from "./api/models.js";
import * as settingsApi from "./api/settings.js";
import * as logsApi from "./api/logs.js";
import * as consoleApi from "./api/console.js";
import * as systemLogsApi from "./api/system-logs-events.js";
import * as tasksApi from "./api/tasks.js";
import * as groupsApi from "./api/groups.js";
import * as authApi from "./api/auth.js";
import * as apiKeysApi from "./api/api-keys.js";
import * as loginApi from "./api/login.js";
import * as quotasApi from "./api/quotas.js";
import * as creditStatsApi from "./api/credit-stats.js";
import * as customChannelsApi from "./api/custom-channels.js";
import { verifySessionCookie } from "./services/panel-auth-service.js";
import { verifyKey, modelAllowed } from "./services/api-key-service.js";
import { startTaskScheduler } from "./services/tasks-service.js";
import { startAccountMaintenance } from "./services/account-maintenance.js";
import { startRelayProbeScheduler } from "../relays/probe-scheduler.js";
import { statusHandler } from "./api/status.js";
import { openSse } from "./sse.js";
import * as remoteLoginApi from "./api/remote-login.js";
import { logError, logInfo, logWarn } from "../gateway/logbuf.js";
import { isClientDisconnect, closeWithoutResponse } from "./client-disconnect.js";

/**
 * 管理台 HTTP 服务（console-frontend-design §2）。
 * **同一个 http.Server** 承载：/（静态）、/api/*、/v1/*（入站代理）——§2 硬规则。
 */

const VERSION = "1.0.1";
const WRITE_METHODS = new Set(["POST", "PUT", "DELETE"]);
/** 上游 OAuth 授权页回跳的路径（与 gateway/remote-login.js 的 redirect_uri 对应）。 */
const OAUTH_CALLBACK_PATHS = new Set(["/auth/callback-accio", "/oauth/callback", "/oauth2callback"]);

/**
 * 注册全部 /api/* 路由（纯函数，无闭包依赖）。
 * 从 createHttpServer 中提出：路由表可被测试直接构建，校验前后端接线是否断裂。
 */
export function registerApiRoutes(router) {
  router.addRoute("GET", "/api/status", (p, ctx) => statusHandler(ctx));
  router.addRoute("GET", "/api/models", () => modelsApi.modelsHandler());
  router.addRoute("POST", "/api/models/refresh", (p, ctx, body) => modelsApi.refreshHandler(body));
  router.addRoute("GET", "/api/accounts", () => accountsApi.listHandler());
  router.addRoute("POST", "/api/accounts", (p, ctx, body) => accountsApi.createHandler(body));
  router.addRoute("POST", "/api/accounts/maintenance", () => accountsApi.maintenanceHandler());
  router.addRoute("POST", "/api/accounts/probe", (p, ctx, body) => accountsApi.probeHandler(body));
  router.addRoute("PUT", "/api/accounts/:id", (p, ctx, body) => accountsApi.updateHandler(p, body));
  router.addRoute("DELETE", "/api/accounts/:id", (p) => accountsApi.removeHandler(p));
  router.addRoute("POST", "/api/accounts/:id/refresh", (p) => accountsApi.refreshHandler(p));
  router.addRoute("GET", "/api/accounts/:id/usage", (p, ctx) => accountsApi.usageHandler(p, ctx));
  router.addRoute("POST", "/api/accounts/oauth/start", (p, ctx, body) => accountsApi.oauthStartHandler(body));
  // 重登：标记目标账号，下一次该渠道登录完成时原地替换凭据（保留备注/绑定）。
  // /relogin/cancel 必须先注册：/api/accounts/:id/relogin 的 :id 段不会与
  // 字面量 relogin 冲突（段数不同），但保持字面量路由在前更直观。
  router.addRoute("POST", "/api/accounts/relogin/cancel", (p, ctx, body) => accountsApi.reloginCancelHandler(body));
  router.addRoute("POST", "/api/accounts/:id/relogin", (p) => accountsApi.reloginMarkHandler(p));
  router.addRoute("GET", "/api/accounts/oauth/:flowId", (p, ctx, body, req, res) =>
    accountsApi.oauthPollHandler(p, ctx, req, res)
  );
  router.addRoute("POST", "/api/accounts/zcode/start", (p, ctx, body) => loginApi.zcodeStartHandler(body));
  router.addRoute("GET", "/api/accounts/zcode/:flowId", (p) => loginApi.zcodePollHandler(p));
  router.addRoute("POST", "/api/accounts/minimax/start", () => loginApi.minimaxStartHandler());
  router.addRoute("GET", "/api/accounts/minimax/:flowId", (p) => loginApi.minimaxPollHandler(p));
  // MiniMax 网页登录（受控 Edge/Chrome 读 _token）是独立于设备码的流程：
  // 路径多一段 web，不会与上面的 :flowId 轮询冲突（段数不同）。
  router.addRoute("POST", "/api/accounts/minimax/web/start", () => loginApi.minimaxWebStartHandler());
  router.addRoute("GET", "/api/accounts/minimax/web/:flowId", (p) => loginApi.minimaxWebPollHandler(p));
  router.addRoute("POST", "/api/accounts/catpaw/start", () => loginApi.catpawStartHandler());
  router.addRoute("GET", "/api/accounts/catpaw/:flowId", (p) => loginApi.catpawPollHandler(p));
  router.addRoute("POST", "/api/accounts/loomy/login", (p, ctx, body) => loginApi.loomyLoginHandler(body));
  // 网页内远程浏览器登录（服务器上跑 headful Chromium，画面/输入经 CDP 转发）。
  // 这条通道让「只能粘贴 Cookie」的渠道也能在面板里点着登录。
  router.addRoute("POST", "/api/accounts/remote/start", (p, ctx, body) => remoteLoginApi.startHandler(p, ctx, body));
  router.addRoute("GET", "/api/accounts/remote/status", (p, ctx, body, req, res, sp) =>
    remoteLoginApi.statusHandler(p, ctx, body, req, res, sp)
  );
  router.addRoute("GET", "/api/accounts/remote/frame", (p, ctx, body, req, res, sp) =>
    remoteLoginApi.frameHandler(p, ctx, body, req, res, sp)
  );
  router.addRoute("POST", "/api/accounts/remote/input", (p, ctx, body) => remoteLoginApi.inputHandler(p, ctx, body));
  router.addRoute("POST", "/api/accounts/remote/finish", (p, ctx, body) => remoteLoginApi.finishHandler(p, ctx, body));
  router.addRoute("POST", "/api/accounts/remote/cancel", (p, ctx, body) => remoteLoginApi.cancelHandler(p, ctx, body));
  router.addRoute("GET", "/api/accounts/remote/capabilities", () => remoteLoginApi.capabilitiesHandler());
  // 原生登录面板：把登录页拆成二维码/输入框/按钮，前端渲染成表单而不是整屏浏览器。
  router.addRoute("GET", "/api/accounts/remote/panel", (p, ctx, body, req, res, sp) =>
    remoteLoginApi.panelHandler(p, ctx, body, req, res, sp)
  );
  router.addRoute("GET", "/api/accounts/remote/qr", (p, ctx, body, req, res, sp) =>
    remoteLoginApi.qrHandler(p, ctx, body, req, res, sp)
  );
  router.addRoute("POST", "/api/accounts/remote/act", (p, ctx, body) => remoteLoginApi.actHandler(p, ctx, body));
  // 百度通行证扫码登录（纯 HTTP，不起浏览器）：DuMate / KukuAI 共用。
  router.addRoute("POST", "/api/accounts/baidu/start", (p, ctx, body) => remoteLoginApi.baiduStartHandler(p, ctx, body));
  router.addRoute("GET", "/api/accounts/baidu/qr", (p, ctx, body, req, res, sp) =>
    remoteLoginApi.baiduQrHandler(p, ctx, body, req, res, sp)
  );
  router.addRoute("POST", "/api/accounts/baidu/poll", (p, ctx, body) => remoteLoginApi.baiduPollHandler(p, ctx, body));
  // MonkeyCode 邮箱密码登录（纯 HTTP，PoW 在服务端算）
  router.addRoute("POST", "/api/accounts/monkeycode/login", (p, ctx, body) =>
    remoteLoginApi.monkeycodeLoginHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/monkeycode/phone/send", (p, ctx, body) =>
    remoteLoginApi.monkeycodePhoneSendHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/monkeycode/phone/login", (p, ctx, body) =>
    remoteLoginApi.monkeycodePhoneLoginHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/monkeycode/wechat/start", (p, ctx, body) =>
    remoteLoginApi.monkeycodeWechatStartHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/monkeycode/wechat/poll", (p, ctx, body) =>
    remoteLoginApi.monkeycodeWechatPollHandler(p, ctx, body)
  );
  // 腾讯云登录（OrcaTerm 用）。短信登录已于 2026-11 下线：
  // 实测腾讯云登录页只有「微信登录 / 邮箱登录」两个 Tab，底部是 微信/企业微信/QQ，
  // sendSmsCodeWithoutLogin 对任何号码（含 19999999999）都返回 PhoneNotSupportLogin。
  // 因此不再注册 /api/accounts/tencent/sms/* 路由。
  router.addRoute("POST", "/api/accounts/tencent/email/login", (p, ctx, body) =>
    remoteLoginApi.tencentEmailLoginHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/tencent/wechat/start", () => remoteLoginApi.tencentWechatStartHandler());
  router.addRoute("POST", "/api/accounts/tencent/wechat/poll", (p, ctx, body) =>
    remoteLoginApi.tencentWechatPollHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/tencent/wework/start", () => remoteLoginApi.tencentWeworkStartHandler());
  router.addRoute("POST", "/api/accounts/tencent/wework/poll", (p, ctx, body) =>
    remoteLoginApi.tencentWeworkPollHandler(p, ctx, body)
  );
  // 华为云扫码登录（纯 HTTP，CodeArts / OfficeAce 用）
  router.addRoute("POST", "/api/accounts/huawei/qr/start", (p, ctx, body) =>
    remoteLoginApi.huaweiQrStartHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/huawei/qr/poll", (p, ctx, body) =>
    remoteLoginApi.huaweiQrPollHandler(p, ctx, body)
  );
  // OfficeAce 纯 HTTP OAuth（服务端轮询取码，零浏览器）
  router.addRoute("POST", "/api/accounts/officeace/login/start", () => remoteLoginApi.officeAceStartHandler());
  router.addRoute("POST", "/api/accounts/officeace/login/poll", (p, ctx, body) =>
    remoteLoginApi.officeAcePollHandler(p, ctx, body)
  );
  // 云端回调接口自身报错、取不到 code 时，用粘贴回来的地址栏链接完成登录
  router.addRoute("POST", "/api/accounts/officeace/login/complete", (p, ctx, body) =>
    remoteLoginApi.officeAceCompleteHandler(p, ctx, body)
  );
  // 百度 SDK 代理：cap/init / viewlog / xlab 的官方来源改写
  router.addRoute("GET", "/api/accounts/baidu/browser-proxy", (p, ctx, body, req, res, sp) =>
    remoteLoginApi.baiduBrowserProxyHandler(p, ctx, body, req, res, sp)
  );
  router.addRoute("POST", "/api/accounts/baidu/browser-proxy", (p, ctx, body, req, res, sp) =>
    remoteLoginApi.baiduBrowserProxyHandler(p, ctx, body, req, res, sp)
  );
  // 百度通行证短信登录（sig 逆向 + 图形码透传）
  router.addRoute("POST", "/api/accounts/baidu/login/start", (p, ctx, body) => remoteLoginApi.baiduLoginStartHandler(p, ctx, body));
  router.addRoute("GET", "/api/accounts/baidu/login/captcha", (p, ctx, body, req, res, sp) =>
    remoteLoginApi.baiduCaptchaHandler(p, ctx, body, req, res, sp)
  );
  router.addRoute("POST", "/api/accounts/baidu/login/sms/send", (p, ctx, body) =>
    remoteLoginApi.baiduSmsSendHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/baidu/login/sms/verify", (p, ctx, body) =>
    remoteLoginApi.baiduSmsVerifyHandler(p, ctx, body)
  );
  // 400704（手机号关联多个百度账号）：列出关联账号 + 登录选中项
  router.addRoute("POST", "/api/accounts/baidu/login/accounts", (p, ctx, body) =>
    remoteLoginApi.baiduSecondCardListHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/baidu/login/choose", (p, ctx, body) =>
    remoteLoginApi.baiduSecondCardChooseHandler(p, ctx, body)
  );
  // 粘贴式 OAuth（Accio / CodeArts，照 Trae 的做法）
  router.addRoute("POST", "/api/accounts/paste-oauth/start", (p, ctx, body) =>
    remoteLoginApi.pasteOAuthStartHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/paste-oauth/complete", (p, ctx, body) =>
    remoteLoginApi.pasteOAuthCompleteHandler(p, ctx, body)
  );
  // Cline 设备授权登录（WorkOS RFC 8628，纯 HTTP）
  router.addRoute("POST", "/api/accounts/cline/device/start", () => remoteLoginApi.clineDeviceStartHandler());
  router.addRoute("POST", "/api/accounts/cline/device/poll", (p, ctx, body) =>
    remoteLoginApi.clineDevicePollHandler(p, ctx, body)
  );
  // AutoClaw 国际版 OAuth（Zai / Google）
  router.addRoute("GET", "/api/accounts/autoclaw/oauth/config", (p, ctx, body, req, res, sp) =>
    remoteLoginApi.autoclawOauthConfigHandler(p, ctx, body, req, res, sp)
  );
  router.addRoute("POST", "/api/accounts/autoclaw/oauth/start", (p, ctx, body) =>
    remoteLoginApi.autoclawOauthStartHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/autoclaw/oauth/complete", (p, ctx, body) =>
    remoteLoginApi.autoclawOauthCompleteHandler(p, ctx, body)
  );
  // LobsterAI（有道龙虾）：portal 登录 + 粘贴回调链接（回调落在用户本机）
  router.addRoute("POST", "/api/accounts/lobsterai/start", (p, ctx, body) =>
    remoteLoginApi.lobsteraiStartHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/lobsterai/complete", (p, ctx, body) =>
    remoteLoginApi.lobsteraiCompleteHandler(p, ctx, body)
  );
  // Capy（capy.ai）：浏览器登录后粘贴 Clerk __client cookie；网关自动注册设备并起隧道
  router.addRoute("POST", "/api/accounts/capy/start", (p, ctx, body) =>
    remoteLoginApi.capyStartHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/capy/complete", (p, ctx, body) =>
    remoteLoginApi.capyCompleteHandler(p, ctx, body)
  );
  // Amazon Quick（AWS sso-oidc 三段式粘贴 PKCE）：发现 → 发起授权 → 粘贴回调完成。
  //   ★ 走 loginApi.* 命名空间（http-server 的既有取法），所以 server/api/login.js
  //     里必须有这四个名字的 re-export —— 只 import 不 re-export 会在运行时变成
  //     `loginApi.amazonquickXxxHandler is not a function`（语法检查与单测都测不出）。
  router.addRoute("POST", "/api/accounts/amazonquick/discover", (p, ctx, body) =>
    loginApi.amazonquickDiscoverHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/amazonquick/start", (p, ctx, body) =>
    loginApi.amazonquickStartHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/amazonquick/complete", (p, ctx, body) =>
    loginApi.amazonquickCompleteHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/amazonquick/import", (p, ctx, body) =>
    loginApi.amazonquickImportHandler(p, ctx, body)
  );
  // CPA 六渠道登录（codex/claude/devin 粘贴式；grok/kimi/muse 设备码）
  router.addRoute("POST", "/api/accounts/cpa/start", (p, ctx, body) =>
    remoteLoginApi.cpaStartHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/cpa/complete", (p, ctx, body) =>
    remoteLoginApi.cpaCompleteHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/cpa/poll", (p, ctx, body) =>
    remoteLoginApi.cpaPollHandler(p, ctx, body)
  );
  router.addRoute("GET", "/api/accounts/cpa/:flowId", (p) => remoteLoginApi.cpaPollResultHandler(p));
  router.addRoute("POST", "/api/accounts/dumate/start", () => loginApi.dumateStartHandler());
  router.addRoute("GET", "/api/accounts/dumate/:flowId", (p) => loginApi.dumatePollHandler(p));
  // 登录修复批 L6：关闭服务器上的 DuMate 登录窗口（关浏览器 + 清临时 profile）
  router.addRoute("POST", "/api/accounts/dumate/cancel", (p, ctx, body) => loginApi.dumateCancelHandler(p, ctx, body));
  router.addRoute("POST", "/api/accounts/teleagent/start", (p, ctx, body, req) =>
    loginApi.teleagentStartHandler(p, ctx, body, req)
  );
  // 粘贴回调链接兜底（上游把浏览器跳到我们对外地址，用户复制回来）
  router.addRoute("POST", "/api/accounts/teleagent/complete", (p, ctx, body) =>
    loginApi.teleagentCompleteHandler(p, ctx, body)
  );
  router.addRoute("GET", "/api/accounts/teleagent/:flowId", (p) => loginApi.teleagentPollHandler(p));
  // ── TeleAgent：天翼账号统一登录（open.e.189.cn）HTTP 登录 ──────────
  // TeleAgent 天翼账号登录（B 方案：短信验证 + 授权页回贴链接）
  //   ① /189/session  自动建会话（getOpenLoginUrl → unifyAccountLogin，纯 HTTP）
  //   ② /189/sms/send 发验证码
  //   ③ /189/login    提交天翼登录 → 返回授权入口（这一步拿不到 JWT）
  //   ④ /189/complete 粘贴 cowork/auth?code=… → 换 JWT 入池
  router.addRoute("POST", "/api/accounts/teleagent/189/session", (p, ctx, body) =>
    loginApi.teleagent189SessionHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/teleagent/189/sms/send", (p, ctx, body) =>
    loginApi.teleagent189SmsSendHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/teleagent/189/login", (p, ctx, body) =>
    loginApi.teleagent189LoginHandler(p, ctx, body)
  );
  // 粘贴授权回调链接 → 换 JWT 入池（B 方案第二步）
  router.addRoute("POST", "/api/accounts/teleagent/189/complete", (p, ctx, body) =>
    loginApi.teleagent189CompleteHandler(p, ctx, body)
  );
  // 探测滑块是否已通过（用户在弹窗里拖完后轮询）
  router.addRoute("POST", "/api/accounts/teleagent/189/captcha/probe", (p, ctx, body) =>
    loginApi.teleagent189CaptchaProbeHandler(p, ctx, body)
  );
  router.addRoute("POST", "/api/accounts/autoclaw/sms/send", (p, ctx, body) => loginApi.autoclawSmsSendHandler(body));  router.addRoute("POST", "/api/accounts/kimiwork/sms/send", (p, ctx, body) => loginApi.kimiworkSmsSendHandler(body));
  router.addRoute("POST", "/api/accounts/museweb/otp/send", (p, ctx, body) => loginApi.musewebOtpSendHandler(body));
  router.addRoute("POST", "/api/accounts/museweb/otp/verify", (p, ctx, body) => loginApi.musewebOtpVerifyHandler(body));  router.addRoute("POST", "/api/accounts/kimiwork/qr/start", () => loginApi.kimiworkQrStartHandler());
  router.addRoute("GET", "/api/accounts/kimiwork/qr/image", (p, ctx, body, req, res, sp) => loginApi.kimiworkQrImageHandler(p, ctx, body, req, res, sp));
  router.addRoute("GET", "/api/accounts/kimiwork/qr/:flowId", (p) => loginApi.kimiworkQrPollHandler(p));
  // 豆包工作模式扫码登录（Passport get_qrcode / check_qrconnect）
  router.addRoute("POST", "/api/accounts/doubao-work/qr/start", () => loginApi.doubaoWorkQrStartHandler());
  router.addRoute("GET", "/api/accounts/doubao-work/qr/:flowId", (p) => loginApi.doubaoWorkQrPollHandler(p));
  router.addRoute("POST", "/api/accounts/kimiwork/browser/start", () => loginApi.kimiworkBrowserStartHandler());
  // 易盾透明代理：SDK 在面板浏览器里跑，请求被 shim 改写到这条同源路径
  router.addRoute("GET", "/api/accounts/kimiwork/captcha/:host/:s1", (p, ctx, body, req, res, sp) => loginApi.kimiworkCaptchaProxyHandler(p, ctx, body, req, res, sp));
  router.addRoute("GET", "/api/accounts/kimiwork/captcha/:host/:s1/:s2", (p, ctx, body, req, res, sp) => loginApi.kimiworkCaptchaProxyHandler(p, ctx, body, req, res, sp));
  router.addRoute("GET", "/api/accounts/kimiwork/captcha/:host/:s1/:s2/:s3", (p, ctx, body, req, res, sp) => loginApi.kimiworkCaptchaProxyHandler(p, ctx, body, req, res, sp));
  router.addRoute("GET", "/api/accounts/kimiwork/captcha/:host/:s1/:s2/:s3/:s4", (p, ctx, body, req, res, sp) => loginApi.kimiworkCaptchaProxyHandler(p, ctx, body, req, res, sp));
  router.addRoute("GET", "/api/accounts/kimiwork/captcha/:host/:s1/:s2/:s3/:s4/:s5", (p, ctx, body, req, res, sp) => loginApi.kimiworkCaptchaProxyHandler(p, ctx, body, req, res, sp));
  router.addRoute("POST", "/api/accounts/kimiwork/captcha/:host/:s1", (p, ctx, body, req, res, sp) => loginApi.kimiworkCaptchaProxyHandler(p, ctx, body, req, res, sp));
  router.addRoute("POST", "/api/accounts/kimiwork/captcha/:host/:s1/:s2", (p, ctx, body, req, res, sp) => loginApi.kimiworkCaptchaProxyHandler(p, ctx, body, req, res, sp));
  router.addRoute("POST", "/api/accounts/kimiwork/captcha/:host/:s1/:s2/:s3", (p, ctx, body, req, res, sp) => loginApi.kimiworkCaptchaProxyHandler(p, ctx, body, req, res, sp));
  router.addRoute("POST", "/api/accounts/kimiwork/captcha/:host/:s1/:s2/:s3/:s4", (p, ctx, body, req, res, sp) => loginApi.kimiworkCaptchaProxyHandler(p, ctx, body, req, res, sp));
  router.addRoute("POST", "/api/accounts/kimiwork/captcha/:host/:s1/:s2/:s3/:s4/:s5", (p, ctx, body, req, res, sp) => loginApi.kimiworkCaptchaProxyHandler(p, ctx, body, req, res, sp));
  router.addRoute("POST", "/api/accounts/kimiwork/sms/verify", (p, ctx, body) => loginApi.kimiworkSmsVerifyHandler(body));
  router.addRoute("POST", "/api/accounts/autoclaw/sms/verify", (p, ctx, body) => loginApi.autoclawSmsVerifyHandler(body));
  router.addRoute("POST", "/api/accounts/loomy/sms/send", (p, ctx, body) => loginApi.loomySmsSendHandler(body));
  router.addRoute("POST", "/api/accounts/loomy/sms/verify", (p, ctx, body) => loginApi.loomySmsVerifyHandler(body));
  router.addRoute("POST", "/api/accounts/loomy/wechat/start", () => loginApi.loomyWechatStartHandler());
  router.addRoute("GET", "/api/accounts/loomy/wechat/:flowId", (p) => loginApi.loomyWechatPollHandler(p));
  router.addRoute("POST", "/api/accounts/loomy/wechat/bind/send", (p, ctx, body) => loginApi.loomyWechatBindSendHandler(body));
  router.addRoute("POST", "/api/accounts/loomy/wechat/bind/submit", (p, ctx, body) => loginApi.loomyWechatBindSubmitHandler(body));
  router.addRoute("POST", "/api/accounts/xiaohuanxiong/start", (p, ctx, body, req) =>
    loginApi.xhxStartHandler(p, ctx, body, req)
  );
  router.addRoute("GET", "/api/accounts/xiaohuanxiong/:flowId", (p) => loginApi.xhxPollHandler(p));
  router.addRoute("POST", "/api/accounts/xiaohuanxiong/exchange", (p, ctx, body) => loginApi.xhxExchangeHandler(body));
  router.addRoute("POST", "/api/accounts/trae/start", (p, ctx, body) => loginApi.traeStartHandler(body));
  router.addRoute("POST", "/api/accounts/trae/complete", (p, ctx, body) => loginApi.traeCompleteHandler(body));
  router.addRoute("POST", "/api/accounts/qoder/start", (p, ctx, body) => loginApi.qoderStartHandler(body));
  router.addRoute("GET", "/api/accounts/qoder/poll/:flowId", (p) => loginApi.qoderPollHandler(p));
  router.addRoute("POST", "/api/accounts/qoder/pat", (p, ctx, body) => loginApi.qoderPatHandler(body));
  router.addRoute("POST", "/api/accounts/qwenwork/start", () => loginApi.qwenworkStartHandler());
  router.addRoute("GET", "/api/accounts/qwenwork/poll/:flowId", (p) => loginApi.qwenworkPollHandler(p));
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）。start 一个端点、provider 决定站点。
  //   字面量路径必须排在 /api/accounts/:id 那批之前（router.js 按注册顺序首个命中）。
  router.addRoute("POST", "/api/accounts/stepcode/start", (p, ctx, body) => loginApi.stepcodeStartHandler(body));
  router.addRoute("GET", "/api/accounts/stepcode/poll/:flowId", (p) => loginApi.stepcodePollHandler(p));
  router.addRoute("GET", "/api/relays", () => relaysApi.listHandler());
  router.addRoute("POST", "/api/relays", (p, ctx, body) => relaysApi.createHandler(body));
  // ── Clash 订阅（必须在 /api/relays/:id 之前注册，否则 "clash" 会被 :id 吃掉）──
  router.addRoute("GET", "/api/relays/clash", () => clashRelaysApi.statusHandler());
  router.addRoute("POST", "/api/relays/clash/refresh", (p, ctx, body) => clashRelaysApi.refreshHandler(body));
  router.addRoute("GET", "/api/relays/clash/preview", () => clashRelaysApi.previewHandler());
  router.addRoute("POST", "/api/relays/clash/subscriptions", (p, ctx, body) =>
    clashRelaysApi.addSubscriptionHandler(body)
  );
  router.addRoute("PUT", "/api/relays/clash/subscriptions/:id", (p, ctx, body) =>
    clashRelaysApi.updateSubscriptionHandler(p, ctx, body)
  );
  router.addRoute("DELETE", "/api/relays/clash/subscriptions/:id", (p) =>
    clashRelaysApi.removeSubscriptionHandler(p)
  );
  router.addRoute("POST", "/api/relays/clash/nodes", (p, ctx, body) =>
    clashRelaysApi.addNodeHandler(body)
  );
  router.addRoute("DELETE", "/api/relays/clash/nodes/:id", (p) => clashRelaysApi.removeNodeHandler(p));
  router.addRoute("PUT", "/api/relays/:id", (p, ctx, body) => relaysApi.updateHandler(p, body));
  router.addRoute("POST", "/api/relays/vps/install", (p, ctx, body) => relaysApi.vpsInstallHandler(body));
  router.addRoute("GET", "/api/relays/:id/ips", (p) => relaysApi.vpsIpsHandler(p));
  router.addRoute("POST", "/api/relays/:id/ips", (p, ctx, body) => relaysApi.vpsIpAddHandler(p, body));
  router.addRoute("DELETE", "/api/relays/:id/ips", (p, ctx, body) => relaysApi.vpsIpRemoveHandler(p, body));
  router.addRoute("GET", "/api/relays/deploy-events", (p, ctx, body, req, res, sp) =>
    deployEventsApi.deployEventsHandler(p, ctx, req, res, sp)
  );
  router.addRoute("GET", "/api/relays/deployments/:deployId", (p) =>
    relaysApi.deploymentSnapshotHandler(p)
  );
  router.addRoute("POST", "/api/relays/:id/test", (p) => relaysApi.testHandler(p));
  router.addRoute("PUT", "/api/relays/:id/enabled", (p, ctx, body) => relaysApi.enabledHandler(p, body));
  router.addRoute("DELETE", "/api/relays/:id", (p) => relaysApi.removeHandler(p));
  router.addRoute("GET", "/api/settings", () => settingsApi.getHandler());
  router.addRoute("PUT", "/api/settings", (p, ctx, body) => settingsApi.putHandler(body));
  router.addRoute("GET", "/api/logs", (p, ctx, body, req, res, sp) => logsApi.logsHandler(p, ctx, body, req, res, sp));
  router.addRoute("GET", "/api/logs/stats", (p, ctx, body, req, res, sp) => logsApi.statsHandler(p, ctx, body, req, res, sp));
  // 长期报表（热力图/趋势/区间汇总）：来自按日聚合，不受明细 30 天保留限制
  router.addRoute("GET", "/api/logs/report", (p, ctx, body, req, res, sp) => logsApi.reportHandler(p, ctx, body, req, res, sp));
  router.addRoute("GET", "/api/console", (p, ctx, body, req, res, sp) => consoleApi.consoleHandler(p, ctx, body, req, res, sp));
  // 系统日志实时流（终端窗口）：SSE 持续推送 + 历史补发
  router.addRoute("GET", "/api/system-logs/events", (p, ctx, body, req, res, sp) =>
    systemLogsApi.systemLogEventsHandler(p, ctx, req, res, sp)
  );
  router.addRoute("GET", "/api/system-logs/snapshot", (p, ctx, body, req, res, sp) =>
    systemLogsApi.systemLogSnapshotHandler(p, ctx, body, req, res, sp)
  );
  router.addRoute("GET", "/api/quotas", () => quotasApi.listHandler());
  // 今日（或区间）各渠道积分消耗：额度页饼图用（2026-11-20）
  // ★ 参数顺序与服务端分派一致：(params, ctx, body, req, res, searchParams)
  //   GET 请求的区间在 URL query 里，取第 6 个参数。
  router.addRoute("GET", "/api/credit-stats", (p, ctx, body, req, res, searchParams) => creditStatsApi.statsHandler({
    range: searchParams?.get?.("range") || "today",
  }));
  router.addRoute("GET", "/api/custom-channels", () => customChannelsApi.listHandler());
  router.addRoute("POST", "/api/custom-channels", (p, ctx, body) => customChannelsApi.createHandler(body));
  router.addRoute("PUT", "/api/custom-channels/:id", (p, ctx, body) => customChannelsApi.updateHandler(p, body));
  router.addRoute("POST", "/api/custom-channels/models", (p, ctx, body) => customChannelsApi.modelsHandler(body));
  router.addRoute("POST", "/api/custom-channels/test-key", (p, ctx, body) => customChannelsApi.testKeyHandler(body));
  router.addRoute("DELETE", "/api/custom-channels/:id", (p) => customChannelsApi.removeHandler(p));
  router.addRoute("GET", "/api/tasks", () => tasksApi.statusHandler());
  router.addRoute("GET", "/api/tasks/schedule", () => tasksApi.scheduleHandler());
  router.addRoute("POST", "/api/tasks/run", (p, ctx, body) => tasksApi.runHandler(body));
  router.addRoute("GET", "/api/groups", () => groupsApi.listHandler());
  router.addRoute("POST", "/api/groups", (p, ctx, body) => groupsApi.createHandler(body));
  router.addRoute("POST", "/api/groups/:id/test", (p) => groupsApi.testHandler(p));
  router.addRoute("PUT", "/api/groups/:id", (p, ctx, body) => groupsApi.updateHandler(p, body));
  router.addRoute("PUT", "/api/groups/:id/enabled", (p, ctx, body) => groupsApi.enabledHandler(p, body));
  router.addRoute("PUT", "/api/groups/:id/expiry-priority", (p, ctx, body) => groupsApi.expiryPriorityHandler(p, body));
  router.addRoute("DELETE", "/api/groups/:id", (p) => groupsApi.removeHandler(p));
  router.addRoute("GET", "/api/auth/status", (p, ctx, body, req) => authApi.statusHandler(p, ctx, body, req));
  router.addRoute("POST", "/api/auth/login", (p, ctx, body, req, res) => authApi.loginHandler(body, req, res));
  router.addRoute("POST", "/api/auth/logout", (p, ctx, body, req, res) => authApi.logoutHandler(p, ctx, body, req, res));
  router.addRoute("GET", "/api/api-keys", () => apiKeysApi.listHandler());
  router.addRoute("POST", "/api/api-keys", (p, ctx, body) => apiKeysApi.createHandler(body));
  router.addRoute("PUT", "/api/api-keys/:id", (p, ctx, body) => apiKeysApi.updateHandler(p, body));
  router.addRoute("DELETE", "/api/api-keys/:id", (p) => apiKeysApi.removeHandler(p));
  router.addRoute("PUT", "/api/api-keys/:id/enabled", (p, ctx, body) => apiKeysApi.enabledHandler(p, body));
  router.addRoute("POST", "/api/api-keys/:id/rotate", (p, ctx, body) => apiKeysApi.rotateHandler(p, body));
}


/**
 * 未持有面板会话时的访问门（纯函数，便于测试）。
 *
 * 控制面只认**单一**网关密钥（env GATEWAY_API_KEY 或 config.gatewayApiKeyHash）；
 * 面板里建的多 API Key 是发给客户端的 `/v1/*` 数据面凭据，出现在管理 API 请求里
 * 一律 401，不获得控制面权限。
 *
 * 完全未配置（无单一网关 key、面板登录未启用）时，管理 API 只允许本机回环访问：
 * 写操作的同源校验挡不住非浏览器客户端（Origin 头可随意伪造），绑到
 * 0.0.0.0 且不配 key 的部署等于把账号池 / 设置暴露给整个网络。
 * /api/status 保持公开（总览不含机密）；面板登录已启用时维持原「必须登录」语义。
 * 返回 { status, body } 表示拦截；null 表示放行。
 */
export function unconfiguredAccessGate(pathname, clientIp, { panelEnabled, hasGatewayKey, presentsMultiKey = false }) {
  if (hasGatewayKey) return null;
  // /api/status 的既有豁免保持原语义（总览不含机密）：面板登录关闭时始终公开
  // （含远程、含请求里带了多 Key）；面板登录启用时与原实现一致，仍需登录。
  if (pathname === "/api/status" && !panelEnabled) return null;
  // 多 Key 只在「没有单一网关密钥」时才可能走到这里；有单一密钥时由下方 guard
  // 校验，多 Key 通不过 verifyApiKey，同样是 401。
  if (presentsMultiKey) {
    return {
      status: 401,
      body: {
        ok: false,
        error: {
          code: "unauthorized",
          message: "多 API Key 属于数据面凭据，不能访问管理 API；请使用面板登录或网关 API Key",
        },
      },
    };
  }
  if (panelEnabled) {
    return {
      status: 401,
      body: { ok: false, error: { code: "unauthorized", message: "需要面板登录或网关 API Key" } },
    };
  }
  const loopback = clientIp === "127.0.0.1" || clientIp === "::1"
    || clientIp === "::ffff:127.0.0.1" || /^::ffff:127\./.test(clientIp);
  if (loopback) return null;
  return {
    status: 403,
    body: {
      ok: false,
      error: {
        code: "remote_requires_auth",
        message: "远程访问管理 API 需要先配置网关 API Key（GATEWAY_API_KEY 或设置页）或启用面板登录",
      },
    },
  };
}

/**
 * 网关启动时恢复 Clash 中继的 mihomo。
 *
 * ⚠️ 这段代码**必须**在 createHttpServer 的启动路径里调用。
 * 曾经把它错放进 gatewayDeps()（每请求才执行）——结果网关重启后 mihomo 一直
 * 没被拉起，而代码「看起来是有的」，排查很久才发现放错了函数。
 * 教训：启动钩子要写在启动路径上，别写在按请求执行的装配函数里。
 */
function restoreManagedMihomo() {
  import("../net/mihomo-manager.js")
    .then((m) => m.ensureManagedMihomoOnBoot())
    .then((r) => {
      if (r?.started) logInfo("relay", `Clash 中继 mihomo 已随网关恢复（pid=${r.pid}，${r.ports} 个端口）`);
      else if (r?.error) logWarn("relay", `Clash 中继 mihomo 恢复跳过：${r.error}`);
      else if (r?.reason === "already-running") logInfo("relay", "Clash 中继 mihomo 已在运行，无需恢复");
    })
    // 不静默吞：恢复失败要能在日志里看到（区分「没触发」与「触发但失败」）。
    .catch((err) => logWarn("relay", `Clash 中继 mihomo 恢复异常：${err?.message || err}`));
}

export function createHttpServer({ port, host }) {
  const startedAt = Date.now();
  const rateLimit = createRateLimiter();

  const router = createRouter();
  registerApiRoutes(router);

  const server = createServer(async (req, res) => {
    const requestUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = requestUrl.pathname;
    try {
      // ---- OAuth 回环回调（浏览器与网关同机时才可达）----
      // 这些路径由上游授权页按 redirect_uri 原样回跳，不能挂在 /api/ 下：
      // 授权页不会带我们的 key，套上 API 鉴权只会 401 掉真实回调。
      if (req.method === "GET" && OAUTH_CALLBACK_PATHS.has(pathname)) {
        await remoteLoginApi.oauthCallbackHandler(pathname, requestUrl.searchParams, res);
        return;
      }
      // ---- TeleAgent 公网回调 ----
      // 它的 redirect_uri 必须是网关对外地址（上游白名单不认 127.0.0.1），
      // 所以回调会打到主端口上，这里转给 gateway/teleagent 记账。
      if (req.method === "GET" && (pathname === "/teleagent/callback" || pathname === "/auth/callback")) {
        const { teleagentCallbackHandler } = await import("../gateway/teleagent.js");
        teleagentCallbackHandler(req, res);
        return;
      }
      // ---- TeleAgent 天翼登录同源代理 ----
      // 滑块结果按会话绑定，跨域 iframe 无效；把 189 的页面与接口
      // 透传到网关域下，用户在弹窗里拖的滑块才能落到网关的会话上。
      // 必须放在 /api/* 之前（否则会被 API 鉴权拦掉）。
      if (pathname.startsWith("/api/accounts/teleagent/189/proxy/")) {
        const { proxyTeleagentLogin } = await import("../gateway/teleagent-login-proxy.js");
        await proxyTeleagentLogin(req, res, pathname, requestUrl.search || "");
        return;
      }
      // ---- /api/* ----
      if (pathname.startsWith("/api/")) {
        await handleApi(req, res, requestUrl, pathname, { router, startedAt, port, rateLimit });
        return;
      }
      // ---- /v1/* 入站代理 ----
      if (pathname.startsWith("/v1/")) {
        const deps = await gatewayDeps();
        deps.rateLimit = rateLimit;
        const defaultProvider = (await readConfig()).defaultProvider || "auto";
        deps.defaultProvider = defaultProvider === "intl"
          ? "codebuddy-intl"
          : defaultProvider === "cn"
            ? "codebuddy-cn"
            : defaultProvider;

        if (req.method === "GET" && pathname === "/v1/models") {
          await handleModels(req, res, deps);
          return;
        }
        if (req.method === "POST" && pathname === "/v1/messages/count_tokens") {
          await handleCountTokens(req, res, deps);
          return;
        }
        if (req.method === "POST" && pathname === "/v1/messages") {
          await handleMessages(req, res, deps);
          return;
        }
        if (req.method === "POST" && pathname === "/v1/chat/completions") {
          await handleChatCompletions(req, res, deps);
          return;
        }
        // 生图 / 搜索：自定义渠道 kind=image / search 的上游落点（2026-11-05）
        if (req.method === "POST" && pathname === "/v1/images/generations") {
          await handleImagesGenerations(req, res, deps);
          return;
        }
        if (req.method === "POST" && pathname === "/v1/images/edits") {
          await handleImagesEdits(req, res, deps);
          return;
        }
        if ((req.method === "POST" || req.method === "GET") && pathname === "/v1/search") {
          await handleSearch(req, res, deps, requestUrl.searchParams);
          return;
        }
        logWarn("api", `入站端点不存在：${req.method} ${pathname}`);
        res.writeHead(404, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: { code: "not_found", message: "端点不存在" } }));
        return;
      }
      // ---- 静态（页面本身不含机密，不做 API 鉴权）----
      if (req.method === "GET" || req.method === "HEAD") {
        await serveStatic(req, res, pathname);
        return;
      }
      res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
      res.end("405 Method Not Allowed");
    } catch (err) {
      if (isClientDisconnect(err, req, res)) {
        logWarn(
          "api",
          `客户端提前断开：${req.method} ${pathname} :: ${err?.name || "Error"}: ${err?.message || err}`
        );
        closeWithoutResponse(res);
        return;
      }
      // 必须把错误本体记下来：只记路径时线上出现「请求处理异常：/v1/chat/completions」
      // 根本无法定位（用户实际反馈过只能看到这一句）。
      // 带上 name/message/stack 首帧 + 请求上下文，才能判断是上游、鉴权还是代码缺陷。
      const firstFrame = String(err?.stack || "")
        .split("\n")
        .find((line) => /\.js:\d+/.test(line))
        ?.trim() || "";
      logError(
        "api",
        `请求处理异常：${req.method} ${pathname} :: ${err?.name || "Error"}: ${err?.message || err}` +
          (firstFrame ? ` @ ${firstFrame}` : "")
      );
      if (!res.headersSent) {
        res.writeHead(500, apiHeaders());
        // 客户端只看得到通用文案；细节进日志，避免把内部堆栈回给调用方
        res.end(JSON.stringify({ ok: false, error: { code: "internal", message: "内部错误" } }));
      } else {
        try {
          res.end();
        } catch {
          // 已断开
        }
      }
    }
  });

  // 长流式回合（例如 20 分钟深度思考）不能被 Node 默认 5 分钟 requestTimeout 强断；
  // 仅保留请求头超时防止慢速攻击。
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;

  async function handleApi(req, res, requestUrl, pathname, ctxInfo) {
    // guard：同源（写 + SSE）与鉴权（GATEWAY_API_KEY / 多 API Key / 面板会话）
    const config = await readConfig();
    const envKey = process.env.GATEWAY_API_KEY || null;
    const isSse = pathname.endsWith("/deploy-events") || pathname.endsWith("/system-logs/events") || /\/oauth\/[^/]+$/.test(pathname);
    const writeOp = WRITE_METHODS.has(req.method);
    const isAuthPath = pathname.startsWith("/api/auth/");
    const panelEnabled = config.panelAuth?.enabled === true;
    const panelAuthenticated = panelEnabled && !isAuthPath
      ? verifySessionCookie(req.headers.cookie, config.panelAuth)
      : false;
    if (!isAuthPath && !panelAuthenticated) {
      // ★ 控制面只认**单一**网关密钥：env GATEWAY_API_KEY 或 config.gatewayApiKeyHash。
      // 面板「API Keys」页建的多 Key 是发给客户端的 /v1/* 数据面凭据，出现在
      // /api/* 请求里一律 401 —— 否则「只建了多 Key」的部署会让整个管理 API
      // （含返回明文 Key 的 /api/api-keys）对公网裸奔。口径与 guard() 的
      // apiKeyConfigured 完全一致。
      const hasGatewayKey = apiKeyConfigured(config, envKey);
      // 仅在「没有单一密钥」时才可能轮到多 Key 判定；有单一密钥时由 guard 校验，
      // 多 Key 过不了 verifyApiKey，同样是 401。
      // 多 Key 的识别要多看一个 x-api-key 通道：数据面客户端用的是它
      // （web/js/core/api.js 也带这个头），漏掉就会把「拿多 Key 打控制面」
      // 误判成纯未配置场景（远程只是 403，回环直接放行）。
      const headerKey = req.headers["x-api-key"] ? String(req.headers["x-api-key"]).trim() : "";
      const candidateKey = extractCandidateKey(req, requestUrl.searchParams) || headerKey || null;
      const presentsMultiKey = !hasGatewayKey && candidateKey != null
        ? Boolean(await verifyKey(candidateKey))
        : false;
      const gate = unconfiguredAccessGate(pathname, String(req.socket?.remoteAddress || ""), {
        panelEnabled,
        hasGatewayKey,
        presentsMultiKey,
      });
      if (gate) {
        res.writeHead(gate.status, apiHeaders());
        res.end(JSON.stringify(gate.body));
        return;
      }
    }
    const block = guard(req, requestUrl.searchParams, {
      writeOp,
      sse: isSse,
      envKey,
      config,
      panelAuthenticated: isAuthPath || panelAuthenticated,
      panelLoginAvailable: panelEnabled,
    });
    if (block) {
      res.writeHead(block.status, apiHeaders());
      res.end(JSON.stringify(block.body));
      return;
    }

    const match = router.match(req.method, pathname);
    if (!match) {
      res.writeHead(404, apiHeaders());
      res.end(JSON.stringify({ ok: false, error: { code: "not_found", message: "接口不存在" } }));
      return;
    }

    // 解析 JSON body（写操作）；Baidu SDK 代理例外：它上游就是表单/JSONP。
    let body = null;
    if (writeOp) {
      try {
        body = pathname === "/api/accounts/baidu/browser-proxy" ? await readTextBody(req) : await readJsonBody(req);
      } catch (err) {
        if (err?.code === "payload_too_large") {
          res.writeHead(413, apiHeaders());
          res.end(JSON.stringify({ ok: false, error: { code: "payload_too_large", message: "请求体超过大小限制" } }));
          return;
        }
        throw err;
      }
      if (body === undefined) {
        res.writeHead(400, apiHeaders());
        res.end(JSON.stringify({ ok: false, error: { code: "bad_request", message: "请求体不是合法 JSON" } }));
        return;
      }
    }

    const ctx = await apiCtx(ctxInfo);

    // 登录/导入流程出网通道（2026-10-27，2026-11-04 扩到 POST /api/accounts）：
    // 请求体带 relayId 时，整个 handler（含它内部启动的轮询、动态 import 的
    // gateway 模块）的所有 directFetch 都改走该中继 —— 一处生效，见 net/login-scope.js。
    //
    // ── 为什么要把 "/api/accounts"（无尾斜杠）也算进来 ──────────────
    // 手动导入 API Key / Cookie 走的就是 `POST /api/accounts`。它不只是写本地
    // 文件：dumate、kuku、museweb 三个渠道在导入时会**实际发网**校验 Cookie
    // （warmupDumateSession / ensureTokenTriple / provisionMuseWebCredentials）。
    // 此前只匹配 "/api/accounts/" 前缀，这条路径落在作用域之外，于是
    // 「导入被墙渠道的 Cookie」必然失败，且报错看起来像 Cookie 无效。
    const isAccountsApi = pathname === "/api/accounts" || pathname.startsWith("/api/accounts/");
    let result;
    if (isAccountsApi && body && typeof body === "object" && Object.hasOwn(body, "relayId")) {
      const loginFetch = await loginFetchByRelayId(body.relayId);
      result = await runWithLoginFetch(
        loginFetch,
        () => match.handler(match.params, ctx, body, req, res, requestUrl.searchParams),
        body.relayId ? String(body.relayId) : null
      );
    } else {
      result = await match.handler(match.params, ctx, body, req, res, requestUrl.searchParams);
    }

    // SSE handler 自行写响应
    if (result === true) return;

    if (result && result.status && result.body !== undefined) {
      const status = result.status;
      if (status === 204 || result.body === null) {
        res.writeHead(status, { "cache-control": "no-store" });
        res.end();
        return;
      }
      res.writeHead(status, apiHeaders());
      res.end(JSON.stringify(result.body));
      return;
    }
    res.writeHead(200, apiHeaders());
    res.end(JSON.stringify(result));
  }

  async function apiCtx(ctxInfo) {
    const accounts = (await readAccounts().catch(() => [])).map((a) => ({
      id: a.id,
      provider: a.provider,
      enabled: a.enabled !== false,
    }));
    // 只统计「有可用账号」的渠道模型数，与模型页展示口径一致
    const models = await modelsPayload();
    const config = await readConfig();
    const relays = await readRelays().catch(() => []);
    const active = relays.find((r) => r.id === config.defaultRelayId);
    const relayMode = {
      mode: active ? "relay" : "direct",
      activeRelay: active ? { id: active.id, name: active.name, url: active.url } : null,
      defaultRelayId: config.defaultRelayId || null,
    };
    return {
      startedAt: ctxInfo.startedAt,
      port: ctxInfo.port,
      version: VERSION,
      accounts,
      modelsSummary: { total: models.total, byProvider: models.byProvider },
      relayMode,
    };
  }

  async function gatewayDeps() {
    const config = await readConfig();
    const envKey = process.env.GATEWAY_API_KEY || null;
    const hasKeys = Boolean(
      envKey ||
      config.gatewayApiKeyHash ||
      (Array.isArray(config.apiKeys) && config.apiKeys.some((key) => key.enabled !== false))
    );
    const authenticate = async (provided) => {
      if (!provided) return null;
      if (envKey && verifyApiKey(provided, {}, envKey)) {
        return { id: "env", name: "env", models: ["*"], enabled: true };
      }
      return verifyKey(provided);
    };
    const accounts = await readAccounts().catch(() => []);
    const relayResolution = await resolveRelay({ config, warn: (m) => logWarn("gateway", m) });
    const { keyringKey } = await import("../accounts/store.js");
    const { applyRefreshedToken } = await import("./services/accounts-service.js");
    return {
      authenticate,
      apiKeyRequired: hasKeys,
      modelAllowed,
      groupOnly: config.groupOnly === true,
      rtkEnabled: config.rtkEnabled !== false,
      // 输出复读守卫（默认开）：上游模型偶发复读时提前截断，见 gateway/loop-guard.js
      loopGuardEnabled: config.loopGuardEnabled !== false,
      // 复读重试次数（0 = 只截断，1–2 = 先扰动重发再截断；仅非流式生效）
      loopRetryCount: Number(config.loopRetryCount) || 0,
      // 输出侧节省器（提示词注入）；未配置时保持关闭
      cavemanEnabled: config.cavemanEnabled === true,
      cavemanLevel: config.cavemanLevel,
      ponytailEnabled: config.ponytailEnabled === true,
      ponytailLevel: config.ponytailLevel,
      accounts,
      keyringKey,
      relay: relayResolution.mode === "relay" ? relayResolution.relay : null,
      persistAccountPatch: applyRefreshedToken,
    };
  }

  startTaskScheduler();
  startAccountMaintenance();
  // 中继健康周期复检（登录修复批 L3）：启动后 1 分钟先跑一轮，之后每 10 分钟。
  // 中继页显示的「健康／不可达」必须来自近期实测；登录卡的自动选中（L1）
  // 只认 10 分钟内且 healthy 的结果。单条探测失败只影响该条。
  startRelayProbeScheduler({
    readRelays,
    onError: (message, err) => logWarn("probe", `${message}：${err?.message || err}`),
  }).start();
  restoreManagedMihomo();
  // Capy 设备守护进程：对已启用的 capy 账号拉起隧道（后台跑，不阻塞启动；
  // 某个账号失败只记到它的 meta.daemonState，不影响其它账号与整个网关）。
  void import("./services/capy-daemon-service.js").then((m) => m.startAll()).catch((err) => {
    logWarn("capy", `启动时拉起 Capy 设备守护进程失败：${err?.message || err}`);
  });
  // 把历史的单文件调用日志拆成按天分片（幂等，只在旧文件存在时动一次）。
  // 不迁移也能查（读侧兼容旧文件），但保留期清理对旧文件必须「整文件重写」，
  // 拆分后才是「删几个小文件」。后台跑，不阻塞启动。
  import("../gateway/request-log.js")
    .then((m) => m.migrateLegacyRequestLog())
    .then((r) => {
      if (r?.migrated) {
        logInfo("gateway", `调用日志已按天拆分：${r.shards} 个分片 / ${r.rows} 条`);
      }
    })
    .catch(() => {});
  // 预热无痕验证预解池：Z.AI JWT 通道首次请求否则要等 10~40 秒做一次真浏览器求解。
  // 用动态 import 避免未装 Chromium 时拖慢/影响主服务启动。
  import("../gateway/captcha.js").then((m) => m.warmCaptchaPool()).catch(() => {});

  return { server, startedAt, version: VERSION, port };
}

const MAX_API_BODY_BYTES = 16 * 1024 * 1024;

async function readTextBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_API_BODY_BYTES) {
      const err = new Error("请求体超过大小限制");
      err.code = "payload_too_large";
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(req) {
  const text = await readTextBody(req);
  if (text.length === 0) return {};
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
