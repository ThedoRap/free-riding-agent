import { createPublicKey, publicEncrypt, constants } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";

/**
 * 天翼账号统一登录（open.e.189.cn）—— TeleAgent / 天翼 AI 的底层登录。
 *
 * ── 拓扑（2026-11 实测）────────────────────────────────────
 * `www.teleai.com.cn/master-auth` 页面里的登录框**不是天翼自己的**，而是 iframe
 * 加载的 `open.e.189.cn/api/logbox/separate/web/index.html?appId=9393352539`。
 * 真正的登录动作全部发生在这个 iframe 上：
 *
 *   1. 会话：iframe 的 URL 上带 `lt`（176 位 hex）与 `reqid`（32 位 hex）。
 *      这两个值**由服务端签发并与会话绑定**，脱离该会话直接请求会得到
 *      `22001 非正确来源`。
 *   2. 头名必须是**全小写** `lt` / `reqid`。写成 `reqId` 会被判非正确来源
 *      （实测：小写 → 正常返回 appConf；驼峰 → 22001）。
 *   3. 加密：`encryptConf.do` 给出 1024 位公钥与前缀 `pre = "{NRP}"`。
 *      手机号/密码的密文是 **RSA/_PKCS1 的 hex**（不是 base64），再加前缀。
 *
 * ── 已验证到哪一步 ────────────────────────────────────────
 *   ✓ appConf.do / encryptConf.do
 *   ✓ sendSmsCode.do：`{NRP}` + hex(RSA(手机号))
 *     → 号码格式通过；若需滑块返回 `20101 行为验证码错误`
 *   ✓ loginSubmit.do：短信与密码共用，靠 `dynamicCheck` 区分
 *     （`"TRUE"` = 短信登录；空 = 密码登录）
 *   ✗ 该 appId(9393352539) 的 iframe 里**没有密码登录 Tab**
 *     （只有 `#tab-sms` / `#tab-qr`，`#j-psw-box` 是 display:none），
 *     所以「账号密码登录」在这个渠道下不可达 —— 保留实现但默认不走。
 */

const ORIGIN = "https://open.e.189.cn";
const APP_KEY = "9393352539";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const TIMEOUT_MS = 20_000;

/** 默认公钥（encryptConf.do 返回；运行时仍会重新拉取，这里只作兜底）。 */
const FALLBACK_PUB_KEY =
  "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCZLyV4gHNDUGJMZoOcYauxmNEsKrc0TlLeBEVVIIQNzG4WqjimceOj5R9ETwDeeSN3yejAKLGHgx83lyy2wBjvnbfm/nLObyWwQD/09CmpZdxoFYCH6rdDjRpwZOZ2nXSZpgkZXoOBkfNXNxnN74aXtho2dqBynTw3NFTWyQl8BQIDAQAB";

/**
 * RSA 加密成 **hex**。
 *
 * 天翼前端用的是 JSEncrypt，它 `encrypt()` 的返回值是十六进制串；
 * 用 base64 会被判「手机号码格式不对」（实测：base64 → 20107；hex → 通关）。
 */
export function rsaHex(value, pubKey = FALLBACK_PUB_KEY) {
  const body = String(pubKey || "").replace(/-----[^-]+-----|\s+/g, "");
  const pem = `-----BEGIN PUBLIC KEY-----\n${body.match(/.{1,64}/g)?.join("\n") || body}\n-----END PUBLIC KEY-----`;
  const key = createPublicKey(pem);
  return publicEncrypt(
    { key, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(String(value), "utf8")
  ).toString("hex");
}

/** 会话：lt + reqid。由浏览器阶段取得，见 captureLoginSession。 */
const sessions = new Map(); // sessionId → { lt, reqid, createdAt, pubKey }
const SESSION_TTL_MS = 8 * 60_000;

function sweep() {
  const now = Date.now();
  for (const [k, v] of sessions) {
    if (now - v.createdAt > SESSION_TTL_MS) sessions.delete(k);
  }
}

function form(obj) {
  return new URLSearchParams(obj).toString();
}

/** 统一 POST：头名必须全小写 lt / reqid。 */
async function post(path, body, { lt = "", reqid = "", cookie = "" } = {}) {
  const res = await directFetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": UA,
      Origin: ORIGIN,
      Referer: `${ORIGIN}/api/logbox/separate/web/index.html?appId=${APP_KEY}&lt=${lt}&reqid=${reqid}`,
      Accept: "application/json, text/javascript, */*; q=0.01",
      "X-Requested-With": "XMLHttpRequest",
      ...(lt ? { lt } : {}),
      ...(reqid ? { reqid } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, text, json };
}

/**
 * 注册一个会话（lt / reqid）。
 *
 * 正常情况下用 `createLoginSession()` 自动获取；这个函数保留给
 * 「自动获取失败、用户手工贴链接」的兜底路径。
 */
export function registerLoginSession({ lt, reqid, pubKey = "", pre = "" }) {
  sweep();
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  sessions.set(id, {
    lt: String(lt || ""),
    reqid: String(reqid || ""),
    pubKey: String(pubKey || ""),
    pre: String(pre || "{NRP}"),
    createdAt: Date.now(),
  });
  return id;
}

// ══════════════════════════════════════════════════════════════
// 自动建立登录会话（纯 HTTP，不需要浏览器、不需要用户复制链接）
//
// ── 之前为什么没做成 ──────────────────────────────────────
// `getOpenLoginUrl` 的 `redirectUri` 必须和浏览器**逐字一致**，包括
// 结尾的 `&client_id=` 以及另外两个查询参数 `type=1&clientId=`。
// 少任何一个，上游都返回
//   /api/account/unifyAccountLogout.do?...   ← 登出 URL，拿不到 lt
// 而不是
//   /api/logbox/oauth2/separate/unifyAccountLogin.do?...  ← 登录 URL
// 我一开始就是少了这几个参数，误判成「纯 HTTP 拿不到 lt」。
//
// ── 实测链路（2026-11 验证）──────────────────────────────
//   ① GET  www.teleai.com.cn/teleai-api/upms/public/auth/getOpenLoginUrl
//        ?openType=TYID&redirectUri=<逐字> &type=1&clientId=
//        → { code:"10980001", data:"https://open.e.189.cn/…/unifyAccountLogin.do?…" }
//   ② GET  unifyAccountLogin.do（redirect: manual）
//        → 302 Location: /api/logbox/separate/web/index.html?appId=…&lt=<176位>&reqid=<32位>
//     lt / reqid 就在这一跳的 Location 里，一条 HTTP 请求就够。
// ══════════════════════════════════════════════════════════════

/** 天翼登录页在 teleai 侧的固定参数（少一个都会拿到 logout URL）。 */
const TELEAI_REDIRECT_URI =
  "https://www.teleai.com.cn/transfer?redirect_uri=https%3A%2F%2Fwww.teleai.com.cn%2F&client_id=";
const TELEAI_START_URL =
  "https://www.teleai.com.cn/teleai-api/upms/public/auth/getOpenLoginUrl" +
  `?openType=TYID&redirectUri=${encodeURIComponent(TELEAI_REDIRECT_URI)}&type=1&clientId=`;

/** 从任意 URL 里抽 lt / reqid（大小写两种 reqid 都认）。 */
function extractSession(url) {
  try {
    const u = new URL(url, ORIGIN);
    return {
      lt: String(u.searchParams.get("lt") || "").trim(),
      reqid: String(u.searchParams.get("reqid") || u.searchParams.get("reqId") || "").trim(),
    };
  } catch {
    return { lt: "", reqid: "" };
  }
}

/**
 * 自动建立登录会话。
 *
 * @returns {Promise<string>} sessionId
 */
export async function createLoginSession() {
  // ① 向 teleai 要统一登录地址
  const startRes = await directFetch(TELEAI_START_URL, {
    headers: { "User-Agent": UA, Accept: "application/json, text/plain, */*" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const startText = await startRes.text();
  let loginUrl = "";
  try {
    const j = JSON.parse(startText);
    loginUrl = typeof j?.data === "string" ? j.data : (j?.data?.url || "");
  } catch {
    // 上游偶尔直接返回裸 URL
    loginUrl = /^https?:\/\//.test(startText.trim()) ? startText.trim() : "";
  }
  if (!loginUrl) {
    throw new Error("无法获取天翼登录地址（上游未返回登录 URL）");
  }
  // 拿到的若是 logout URL，说明参数还是不对——直接报出来，别静默失败
  if (/unifyAccountLogout/.test(loginUrl)) {
    throw new Error("上游返回了登出地址而非登录地址（redirectUri 参数不被接受）");
  }

  // ② 跟随这一跳，lt / reqid 在 302 的 Location 里
  const hop = await directFetch(loginUrl, {
    headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml" },
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const location = hop.headers.get("location") || "";
  let { lt, reqid } = extractSession(location);

  // 兜底：有的链路直接返回 HTML，lt 写在脚本/链接里
  if (!lt || !reqid) {
    const html = await hop.text().catch(() => "");
    const m1 = html.match(/[?&]lt=([A-F0-9]{32,})/i);
    const m2 = html.match(/[?&]reqid=([a-f0-9]{32})/i);
    if (m1) lt = m1[1];
    if (m2) reqid = m2[1];
  }
  if (!lt || !reqid) {
    throw new Error("上游未下发登录会话（lt/reqid 缺失）");
  }

  const sessionId = registerLoginSession({ lt, reqid });
  // 顺手把公钥与前缀也拉好，后续发码直接用
  await fetchEncryptConf(sessionId).catch(() => {});
  return sessionId;
}

function requireSession(sessionId) {
  sweep();
  const s = sessions.get(sessionId);
  if (!s) throw new Error("登录会话不存在或已过期，请重新开始");
  return s;
}

/** 读取会话原始字段（诊断用：看 lt/reqid/pubKey/pre 当前值）。 */
export function getSessionRaw(sessionId) {
  const s = sessions.get(sessionId);
  if (!s) return null;
  return { ...s };
}

/** 拉取加密配置（公钥 + 前缀）。 */
export async function fetchEncryptConf(sessionId) {
  const s = requireSession(sessionId);
  const r = await post("/api/logbox/config/encryptConf.do", form({ appId: APP_KEY }), s);
  const data = r.json?.data || {};
  if (data.pubKey) s.pubKey = data.pubKey;
  if (data.pre) s.pre = data.pre;
  return { pubKey: s.pubKey || FALLBACK_PUB_KEY, pre: s.pre || "{NRP}", upSmsOn: data.upSmsOn };
}

/** 是否需要滑块验证码。返回 true 表示必须提供 captchaToken。 */
/**
 * 是否需要行为验证码（滑块）。
 *
 * ── 0 / 1 的含义（逆向 App.js 的 m() 函数确认）──────────────
 *   m = function() {
 *     $.ajax("/api/logbox/oauth2/smsNeedcaptcha.do", ..., success: function(e) {
 *       if (0 === parseInt(e)) { h = 0; g(...) }   // h=0 → 走易盾滑块
 *       if (1 === parseInt(e)) { h = 1; g(...) }   // h=1 → 直接发码
 *     })
 *   }
 *   g = function() {
 *     0 === h ? Object(p["a"])(appKey, "TRUE", ...)   // 加载 eCaptchjs.initNECaptcha
 *             : f()                                    // 直接 sendSmsCode
 *   }
 *
 * 也就是说 **0 = 需要滑块，1 = 不需要**。旧实现写成 `=== "1"` 才返回 true，
 * 语义正好反了 —— 明明需要滑块却当成不需要，于是 sendSmsCode 直接报
 * 20101「行为验证码错误」。
 */
export async function smsNeedsCaptcha(sessionId, phone) {
  const s = requireSession(sessionId);
  const { pubKey, pre } = await fetchEncryptConf(sessionId);
  const mobile = `${pre}${rsaHex(phone, pubKey)}`;
  const r = await post("/api/logbox/oauth2/smsNeedcaptcha.do", form({ mobile, appKey: APP_KEY }), s);
  const value = String(r.text).trim();
  // 0 → 需要滑块；1 → 不需要。取不到也按「需要」处理（宁可提示，不要盲发）
  return value !== "1";
}

/**
 * 发送短信验证码。
 *
 * @returns {Promise<{ok:boolean, needCaptcha?:boolean, message:string}>}
 */
export async function sendSmsCode(sessionId, phone, { captchaToken = "", validateCode = "", captchaType = "" } = {}) {
  const s = requireSession(sessionId);
  const { pubKey, pre } = await fetchEncryptConf(sessionId);
  const mobile = `${pre}${rsaHex(phone, pubKey)}`;

  // 先问一次「这个号要不要滑块」。要就直接回明确结论，
  // 不去打 sendSmsCode 换一个含糊的 20101。
  if (!captchaToken && !validateCode) {
    try {
      const need = await post("/api/logbox/oauth2/smsNeedcaptcha.do", form({ mobile, appKey: APP_KEY }), s);
      if (String(need.text).trim() !== "1") {
        return {
          ok: false,
          needCaptcha: true,
          message: "该号码需要完成行为验证码（滑块）才能发送短信；天翼滑块由网易易盾提供，网关无法自动通过",
        };
      }
    } catch {
      // 查询失败就继续按原流程发，交给下面的 20101 兜底
    }
  }

  const r = await post(
    "/api/logbox/oauth2/web/sendSmsCode.do",
    form({
      version: "v2.0",
      mobile,
      appKey: APP_KEY,
      captchaType,
      captchaToken,
      validateCode,
    }),
    s
  );

  const code = Number(r.json?.result);
  if (code === 0) return { ok: true, message: "验证码已发送" };
  // 20101 行为验证码错误：需要滑块
  if (code === 20101) {
    return {
      ok: false,
      needCaptcha: true,
      message: "需要完成行为验证码（滑块）后重试；天翼滑块由网易易盾提供，网关无法自动通过",
    };
  }
  const map = {
    20107: "手机号格式不正确",
    20100: "请求参数不正确",
    20103: "验证码发送过于频繁，请稍后再试",
    20104: "验证码发送次数过多，请 24 小时后重试",
    51129: "验证码发送次数过多，请 24 小时后重试",
  };
  return { ok: false, message: map[code] || r.json?.msg || "验证码发送失败" };
}

/**
 * 提交登录（短信与密码共用同一个接口）。
 *
 * @param {object} opts
 * @param {"sms"|"password"} opts.mode
 */
export async function submitLogin(sessionId, { mode, phone, code, password }) {
  const s = requireSession(sessionId);
  const { pubKey, pre } = await fetchEncryptConf(sessionId);

  // appConf 提供 pageKey / accountType / clientType / returnUrl 等必填项
  const conf = await post("/api/logbox/oauth2/appConf.do", form({ version: "2.0", appKey: APP_KEY }), s);
  const cfg = conf.json?.data;
  if (!cfg) throw new Error(conf.json?.msg || "获取登录配置失败（会话可能已过期）");

  const isSms = mode === "sms";
  const r = await post(
    "/api/logbox/oauth2/loginSubmit.do",
    form({
      version: "v2.0",
      apToken: "",
      appKey: cfg.appKey || APP_KEY,
      pageKey: cfg.pageKey || "",
      accountType: cfg.accountType || "02",
      // 短信登录：userName=手机号；密码登录：userName=账号
      userName: `${pre}${rsaHex(phone, pubKey)}`,
      epd: `${pre}${rsaHex(isSms ? code : password, pubKey)}`,
      captchaType: "",
      validateCode: "",
      // 短信登录时，验证码既要作为 epd（RSA 加密后的动态密码），
      // 也会被某些版本拿去读明文 smsValidateCode。原来这里写成
      // `isSms ? "" : ""`（两端都是空串），等于永远传空 —— 虽然实测
      // 靠 epd + dynamicCheck 就能登录成功，但字段语义明显写错了，一并修正。
      smsValidateCode: isSms ? String(code || "") : "",
      captchaToken: "",
      returnUrl: encodeURIComponent(cfg.returnUrl || ""),
      mailSuffix: cfg.mailSuffix || "",
      // "TRUE" = 短信登录；空 = 密码登录
      dynamicCheck: isSms ? "TRUE" : "",
      clientType: String(cfg.clientType || "10010"),
      cb_SaveName: "1",
      isOauth2: cfg.isOauth2 ?? "",
      state: cfg.state || "",
      paramId: cfg.paramId || "",
      // ── callbackType=message 必传 ──────────────────────────────
      // 天翼登录页的 loginSuccessFn 有两个分支：
      //   if (t && "message" === t.callbackType) {
      //     // postMessage 给父窗口，data = { appId, paras, sign }   ← sign 从这里来
      //   } else {
      //     location.href = toUrl;                                  ← 只带 paras，没有 sign
      //   }
      // 不传 callbackType 就走 else 分支，toUrl 里**只有 paras 没有 sign**，
      // 而 teleai 的 /transfer 页面要求 appId && paras && sign 三者齐备
      // 才会去换票 —— 于是永远换不到 code。
      callbackType: "message",
    }),
    s
  );

  const result = Number(r.json?.result);
  if (result !== 0) {
    const map = {
      "-20099": "登录页已过期，请重新开始登录",
      "-20299": "登录请求被拒绝（可能缺少行为验证码或会话已失效）",
      "-20001": "账号或密码错误",
      "-20002": "验证码错误",
      51177: "动态密码不正确（短信验证码错误或已过期）",
    };
    throw new Error(map[String(result)] || r.json?.msg || "登录失败");
  }
  // 成功后响应里到底有什么字段？上游不同版本给过 toUrl / redirectUrl /
  // redirect_url / location / data 等。之前只认 toUrl，字段名一变就报
  // 「跳转地址里没有 code」，所以这里把所有可能的字段名都兜一遍。
  const json = r.json || {};
  const data = json?.data && typeof json.data === "object" ? json.data : {};
  const toUrl = String(
    json.toUrl ||
      json.to_url ||
      json.redirectUrl ||
      json.redirect_url ||
      json.location ||
      json.url ||
      data.toUrl ||
      data.url ||
      ""
  ).trim();
  // 有的版本直接把 code 放在响应里，不必再跳转
  const directCode = String(json.code || json.authorization_code || data.code || "").trim();
  return {
    toUrl,
    directCode,
    // 诊断用：把整个响应体带上（含字段名），便于排查字段变更
    raw: json,
    message: json?.msg || "登录成功",
  };
}

export const TELEAGENT_189 = {
  origin: ORIGIN,
  appKey: APP_KEY,
  indexUrl: `${ORIGIN}/api/logbox/separate/web/index.html?appId=${APP_KEY}`,
};

/**
 * 探测当前会话的滑块是否已经通过。
 *
 * ── 为什么是「探测」而不是「取 token」────────────────────────
 * 天翼的滑块（captch.min.js）在**浏览器里**完成，通过后它自己拿着
 * `{captchaType, token, validate}` 去调 sendSmsCode —— token 既不落
 * 任何可读位置，也无法跨域从 iframe 里读出来。
 *
 * 换个思路：滑块结果绑定在会话上。用户在弹窗里拖完滑块后，
 * 网关拿同一个会话再发一次码，上游就认为「这个会话已通过验证」。
 * 用一次 sendSmsCode 当探针：
 *   · result 0      → 通过，且码已发出（直接返回成功，省一次点击）
 *   · result 20101  → 还没通过
 *
 * @returns {Promise<{passed:boolean, sent?:boolean, message:string}>}
 */
export async function probeCaptchaPassed(sessionId, phone) {
  const s = requireSession(sessionId);
  const { pubKey, pre } = await fetchEncryptConf(sessionId);
  const mobile = `${pre}${rsaHex(phone, pubKey)}`;
  const r = await post(
    "/api/logbox/oauth2/web/sendSmsCode.do",
    form({ version: "v2.0", mobile, appKey: APP_KEY, captchaType: "", captchaToken: "", validateCode: "" }),
    s
  );
  const code = Number(r.json?.result);
  if (code === 0) return { passed: true, sent: true, message: "验证码已发送" };
  if (code === 20101) return { passed: false, message: "滑块尚未通过" };
  return { passed: false, message: r.json?.msg || "验证码发送失败" };
}
