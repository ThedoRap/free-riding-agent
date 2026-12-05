/**
 * 登录卡的构造器表（9 个 provider 各自「选哪些 primitives + 什么文案」）
 *
 * ── 关键约束（Lead 定）
 * ① 每张卡有 data-card-kind="login"
 * ② 登录类按钮统一 data-act="login-start"，文案各不相同
 *    （cline 是「获取设备码」—— 文案会变，锚点不会，脚本判定用锚点）
 * ③ 禁止出现旧层 class（btn-x / pnl / auth-card / login-card / acc-tbl / strip-cell）
 *    —— 旧层允许 btn（新设计语言也有 .btn，见下方 OLD_CLASSES 说明）
 *
 * ── 覆盖范围
 * 32 个需要登录卡的 provider，来自 channels.js 的 needsLoginCard()。
 * 这里给 9 类典型形态各一个构造器 + 一个默认兜底构造器：
 *   兜底构造器不是 `return ""`，而是显式的「通用 OAuth 卡」——
 *   它保证任何 provider 至少有一张可点的卡，不会静默缺失。
 */

import {
  loginCardShell,
  qrFrame,
  codeDisplay,
  inputRow,
  stepList,
  statusLine,
  hintBox,
  primaryBtn,
  ghostBtn,
  copyBtn,
  openLink,
  ACT_LOGIN_START,
} from "./auth-card.js";
import { FAMILIES, API_KEY_ONLY, CUSTOM_FAMILIES, providerMeta, needsLoginCard, KEYLESS_PROVIDERS } from "../data/channels.js";
import { esc } from "../dom.js";
import { channelLogo } from "../channel-logos.js";
import { FLOW_STEPS } from "../flows/state.js";
// 登录修复批 L4：KukuAI 的百度扫码卡直接复用两个已有组件的正文
// （只取正文串，组件外壳仍由本文件的 loginCardShell 统一）。
import { baiduQrBody } from "../components/baidu-qr.js";
import { baiduSmsBody } from "../components/baidu-sms.js";
// 登录体验批 W：DuMate 卡的「网页内登录」——能力判定 / 标签页 / 原因文案都来自这里
// （纯函数，卡片渲染只读缓存，不发请求）。
import { remoteReadinessOf } from "./remote-readiness.js";
import { remoteReasonOf, remoteTabsOf, remoteEntryMode, remoteStatusOf } from "./dumate-remote.js";

/** 「浏览器登录 + 粘贴」三步（LobsterAI 粘回调链接 / Capy 粘 cookie 共用）。
 *  ★ 从 FLOW_STEPS 取而不是在这里再写一份字面量：步骤文案是状态机的一部分，
 *    卡片与 reduceFlow 必须看到同一组，否则「当前步」会对不上。 */
const BROWSER_PASTE_STEPS = FLOW_STEPS["browser-paste"].steps;
// ★ 2026-11-24 补：buildLobsterai 的链接行用了 icon("external") 但本文件从未 import
//   —— 它只在 flow.authUrl 非空时才执行，所以首次渲染不报错，**点完「打开登录页」
//   重绘时必抛 ReferenceError**，整张卡崩掉。存量缺陷，接入 Capy 时照抄才暴露。
import { icon } from "../icons.js";

/** 按 provider 取「显示名」：渠道名 · provider label（多 provider 渠道才加 label） */
function displayName(provider) {
  const meta = providerMeta(provider);
  if (!meta) return provider;
  const fam = FAMILIES[meta.family];
  const multi = fam && fam.channels.length > 1;
  return multi ? `${meta.familyLabel} · ${meta.label}` : meta.familyLabel;
}

// ════════════════════════════════════════════════════════════
// 9 类典型形态的构造器
// ════════════════════════════════════════════════════════════

/**
 * ① OAuth 跳转（服务端轮询 / 粘贴回调两类）
 *   codex / claude / devin / grok / kimicode / muse / codebuddy-cn|intl
 *
 * 见下方 buildOAuth 的状态字段契约。
 */
/**
 * ① OAuth 跳转 + 粘贴回调（codex / claude / devin / grok / kimicode / muse / codebuddy-cn|intl）
 *
 * ── 状态字段契约（★ 审计 P1-1）
 *   flow.status 是**机器态枚举**："" | "pending" | "success" | "failed"；
 *   flow.message 才是给人看的中文文案。
 *   旧实现把 flow.status（枚举）当文案塞进 statusLine，成功/失败/等待全显示成
 *   「pending / success / failed」这种英文单词 —— 状态行等于没做本地化，
 *   而且 isDone/isFailed 用中文正则去匹配枚举，永远匹配不到。
 *   现在：文案取 message，语气取 status/tone，两者分开。
 */
function buildOAuth({ provider, flow = {} }) {
  const name = displayName(provider);
  const hasAuthUrl = Boolean(flow.authUrl);
  const statusText = String(flow.message || "");
  const isFailed = flow.status === "failed" || flow.tone === "danger";
  const isDone = flow.status === "success" || flow.tone === "success";
  const step = Number.isFinite(flow.step)
    ? flow.step
    : (isDone ? 2 : hasAuthUrl ? 1 : 0);
  const tone = isFailed ? "danger" : isDone ? "success" : "pending";

  // ★ CodeBuddy 的链路是「服务端轮询」：POST /oauth/start 建 flow → 服务端
  //   runOAuthFlowPolling 自己 pollUntilToken → SSE 推终态。
  //   所以它**不需要**用户粘贴回调（后端也没有 paste-callback 端点）。
  //   原来这张卡对所有 provider 一律渲染「回调链接 + 用回调链接完成」，
  //   而 dispatch 的 OAuth 分支只认 login-start —— 那个「完成」按钮点了
  //   永远没有任何反应，卡也永远停在初始步，正是「粘着一样」的观感来源。
  //   这类服务端轮询渠道改成只显示进度/状态，不再假装能粘贴。
  const isServerPolled = SERVER_POLLED_OAUTH.has(provider);
  if (isServerPolled) {
    // ★ 已完成的卡：不再给「打开 / 重新打开授权页」。
    //   用户报「已经登录成功为什么还是重新打开授权页」——
    //   授权链接是一次性的、flow 已经跑完，再摆一个「重新打开授权页」当主按钮
    //   等于让用户以为刚才那次没生效。已完成时主按钮换成「完成并关闭」，
    //   副按钮才是「再登录一次」（明确的、有副作用的重新发起）。
    //   status 由 login-actions 的 SSE 成功分支写入（同时清掉 authUrl/flowId），
    //   这里不自己判 authUrl 是否为空 —— 那是上游契约，不能二次猜测。
    if (isDone) {
      return loginCardShell({
        title: `${name} · 授权登录`,
        desc: "授权已完成，账号已加入账号池",
        kind: "login",
        body: `${stepList(["打开授权页", "在浏览器完成授权", "等待网关入池"], 2)}
          ${statusLine({ text: statusText || "登录成功，账号已入池", tone: "success" })}
          ${hintBox({ lines: [
            "凭据已保存，可以直接关闭本窗口",
            "需要更换账号时，点下方「再登录一次」重新发起授权",
          ] })}`,
        actions: `${primaryBtn("完成并关闭", "login-cancel", `data-provider="${provider}"`)}
          ${ghostBtn("再登录一次", "login-start", `data-provider="${provider}"`)}`,
      });
    }
    return loginCardShell({
      title: `${name} · 授权登录`,
      desc: "在打开的页面完成授权，网关会自动接收结果",
      kind: "login",
      body: `${stepList(["打开授权页", "在浏览器完成授权", "等待网关入池"], step)}
        ${hasAuthUrl ? openLink("打开授权页", flow.authUrl, `data-provider="${provider}"`) : ""}
        ${statusText ? statusLine({ text: statusText, tone }) : ""}
        ${hintBox({ lines: [
          "授权完成后本卡会自动变成「登录成功」，无需回来操作",
          "浏览器拦掉弹窗时，点上方的「打开授权页」即可",
        ] })}`,
      actions: `${primaryBtn(hasAuthUrl ? "重新打开授权页" : "打开授权页", "login-start", `data-provider="${provider}"`)}`,
    });
  }

  // ★ 两步式按钮分级（与 buildSmsOtp / buildPasteOAuth / buildOfficeAceV2 同一规则）：
  //   同一时刻只允许**一个**主按钮，且主按钮指向「当前该做的那一步」。
  //   旧实现里「用回调链接完成」恒为 primary，于是在「还没拿到 authUrl」和
  //   「success 无 authUrl」这些状态下会出现两个 btn--primary
  //   （冒烟脚本 ⑤ 抓到的 claude / devin）。
  const openBtn = hasAuthUrl
    ? ghostBtn("重新打开授权页", "login-start", `data-provider="${provider}"`)
    : primaryBtn("打开授权页", "login-start", `data-provider="${provider}"`);
  // 拿到授权链接后，用户的「当前该做的那步」变成粘贴回调 → 完成按钮升为主按钮
  const completeBtn = hasAuthUrl
    ? primaryBtn("用回调链接完成", "login-complete", `data-provider="${provider}"`)
    : ghostBtn("用回调链接完成", "login-complete", `data-provider="${provider}"`);
  return loginCardShell({
    title: `${name} · 授权登录`,
    desc: "在浏览器完成授权后，把回调链接粘回来",
    kind: "login",
    body: `${stepList(["打开授权页", "完成授权", "粘贴回调链接"], step)}
      ${hasAuthUrl ? openLink("打开授权页", flow.authUrl, `data-provider="${provider}"`) : ""}
      ${statusText ? statusLine({ text: statusText, tone }) : ""}
      ${inputRow({
        id: `oauth-callback-${provider}`,
        label: "回调链接",
        placeholder: "粘贴浏览器地址栏里的完整链接",
        autocomplete: "off",
      })}
      ${hintBox({ lines: ["授权链接一次有效，过期请重新获取", "回调链接包含授权码，请勿分享"] })}`,
    actions: `${openBtn}
      ${completeBtn}`,
  });
}

/**
 * 「服务端轮询、无需粘贴回调」的 OAuth 渠道。
 * codebuddy-cn / codebuddy-intl：server/api/accounts.js 的 oauthStartHandler 只收这两个。
 * xiaohuanxiong：gateway/xiaohuanxiong.js 的登录返回 `mode: "loopback"`
 *   （本机回环回调，网关自己收 code），配合 `/api/accounts/xiaohuanxiong/exchange`
 *   兜底，因此卡片只需要「打开授权页 + 等待入池」，不需要粘贴框。
 */
const SERVER_POLLED_OAUTH = new Set(["codebuddy-cn", "codebuddy-intl", "xiaohuanxiong"]);

/**
 * 登录状态 → 状态行 HTML（审计要求：status 是枚举、message 才是文案）。
 *
 * ★ 全仓登录卡共用这一处，避免各构造器又各写一遍「flow.status 当 statusLine 文案」。
 *   flow.status: "" | "pending" | "success" | "failed"（机器态）
 *   flow.message: 给人看的中文文案
 *   老调用方可能只塞了 status 字符串（历史遗留），这里做一次兼容：
 *   当 status 不是已知枚举时，把它当文案用。
 */
const STATUS_ENUM = new Set(["pending", "success", "failed", "needs-bind", "", undefined, null]);

function authStatusLine(flow = {}) {
  const statusRaw = flow.status;
  const known = STATUS_ENUM.has(statusRaw);
  const text = String(flow.message || (known ? "" : statusRaw) || "");
  if (!text) return "";
  const tone = flow.status === "failed" || flow.tone === "danger"
    ? "danger"
    : flow.status === "success" || flow.tone === "success"
      ? "success"
      : "pending";
  return statusLine({ text, tone });
}

/**
 * 从授权链接里解出设备码（`?user_code=XXXX-YYYY`）。
 *
 * ── 为什么需要（登录修复批 L1 第 4 条）
 *   MiniMax 的 `/minimax/start` 只回 `authUrl`（=上游的 verification_uri_complete），
 *   并不单独返回 userCode。设备码卡原先因此在 `codeDisplay` 里显示孤零零的
 *   「设备码 —」——看起来像没取到码。实际上码就在链接的查询串里。
 *   解出来就显示；解不出（上游改了参数名）时由卡片改成一句说明，同样不留破折号。
 */
export function userCodeFromUrl(url) {
  const text = String(url || "").trim();
  if (!text) return "";
  try {
    const parsed = new URL(text);
    for (const key of ["user_code", "userCode", "usercode", "code"]) {
      const value = String(parsed.searchParams.get(key) || "").trim();
      if (value) return value;
    }
  } catch {
    // 不是完整 URL：尝试用宽松正则从查询串里取（粘贴/截断的链接）
    const m = /[?&](?:user_code|userCode|usercode)=([^&#\s]+)/.exec(text);
    if (m) return decodeURIComponent(m[1]);
  }
  return "";
}

/** ② 设备码（cline / 类似 RFC 8628 的流程） */
function buildDeviceCode({ provider, flow = {} }) {
  const name = displayName(provider);
  // ★ 授权页地址优先取 verificationUri；后端实际回的是 authUrl（startProviderLogin
  //   把它写进状态了），所以必须双源兜底 —— 否则设备码卡只有一串码、没有可点的链接。
  //   用 authUrl 兜底不需要改后端（审计 P1-N1 方案②）。
  const verifyUrl = flow.verificationUri || flow.verificationUriComplete || flow.authUrl || "";
  // ★ 登录修复批 L1：接口没单独给 userCode 时，从授权链接里解出来（MiniMax 就是这样）
  const userCode = String(flow.userCode || "").trim() || userCodeFromUrl(verifyUrl);
  return loginCardShell({
    title: `${name} · 设备码登录`,
    // desc 分叉：已有设备码 → 讲「接下来做什么」；还没有码 → 讲「点按钮后会怎样」
    // （后者更准确：设备码就在授权页链接里，用户不需要自己抄码再输）
    desc: userCode
      ? "点「获取设备码」→ 在打开的授权页输入设备码并确认 → 网关自动完成登录（无需回调端口，服务器部署可用）"
      : "开始后打开授权页即可完成确认，设备码已包含在链接中；网关自动完成登录（无需回调端口）",
    kind: "login",
    body: `${userCode
      ? codeDisplay({
        label: "设备码",
        code: userCode,
        copyAction: copyBtn("复制代码", "copy-device-code"),
      })
      // 解不出码时不显示「设备码 —」，改成一句说明（破折号看起来像取码失败）
      : `<p class="code-display-note">设备码已含在授权链接里，无需手动输入：点下面「打开授权页」按页面提示确认即可。</p>`}
      ${stepList(["获取设备码", "浏览器授权", "等待入池"], flow.step ?? 0)}
      ${verifyUrl ? openLink("打开授权页", verifyUrl) : ""}
      ${authStatusLine(flow)}
      ${hintBox({ lines: ["代码 5 分钟内有效", "确认后网关自动轮询入池，无需回来点按钮"] })}`,
    actions: `${primaryBtn("获取设备码", "login-start", `data-provider="${provider}"`)}
      ${userCode ? ghostBtn("取消", "login-cancel", `data-provider="${provider}"`) : ""}`,
  });
}

/** ③ 扫码 + 轮询（doubao-work / xiaohuanxiong 曾用 / orcaterm 另有专用卡） */
function buildQrPoll({ provider, flow = {} }) {
  const name = displayName(provider);
  // ★ 必须始终留一条「重新发起」的主动作。
  //   旧实现：`actions: flow.qrUrl ? "" : primaryBtn("生成二维码")` —— 一旦有二维码，
  //   底部按钮区就空了；轮询失败时 qrUrl 仍在 → 用户看到「失败」却**没有任何主按钮**，
  //   只有二维码框里一个小小的 ghost「刷新二维码」，于是反馈「重新登录按钮不见了」。
  const failed = flow.status === "failed" || flow.tone === "danger";
  const hasQr = Boolean(flow.qrUrl);
  /**
   * ★ 二维码倒计时（2026-11-14 实测：豆包上游一张码只活 60 秒）。
   *
   * 为什么必须显示：上一轮这条链路没有倒计时、也没有自动换码，用户从看到码到掏出手机扫
   * 往往超过 1 分钟 → 必拿 expired → 反馈「扫码登录不行」。现在网关会在过期时自动换新码
   * （见 gateway/doubao-work.js 的 refreshQr），卡上再把剩余秒数说出来，用户既知道要快，
   * 也知道**不用点重试**（码会自己换）。
   */
  const leftSec = hasQr && flow.expiresAt ? Math.max(0, Math.round((flow.expiresAt - Date.now()) / 1000)) : null;
  const hint = hasQr
    ? (leftSec != null ? `扫码后在手机上确认 · 本张码约剩 ${leftSec} 秒，过期自动换新` : "扫码后在手机上确认")
    : "点下方按钮生成二维码";
  return loginCardShell({
    title: `${name} · 扫码登录`,
    desc: hasQr
      ? "用手机 App 扫码并在手机上确认；二维码过期会自动换新，不用点重试"
      : "点下方按钮生成二维码，再用手机 App 扫码确认",
    kind: "login",
    body: `${qrFrame({
      src: flow.qrUrl,
      alt: `${name} 登录二维码`,
      hint,
      // 失败时不再给帧内 ghost（避免与底部主按钮重复）；进行中才提供「刷新二维码」
      refreshAction: hasQr && !failed ? ghostBtn("刷新二维码", "login-start", `data-provider="${provider}"`) : "",
    })}
      ${authStatusLine(flow)}
      ${flow.needsBind ? inputRow({
        id: `bind-phone-${provider}`,
        label: "绑定手机号",
        placeholder: "13800000000",
        inputmode: "tel",
      }) : ""}`,
    // 失败 → 「重新生成二维码」；无码 → 「生成二维码」；进行中（已有码）→ 交给帧内 ghost，不重复
    actions: (!hasQr || failed)
      ? primaryBtn(failed ? "重新生成二维码" : "生成二维码", "login-start", `data-provider="${provider}"`)
      : "",
  });
}

/** ④ 短信验证码（loomy / autoclaw / kimiwork / monkeycode…） */
function buildSmsOtp({ provider, flow = {}, phoneAnchor = "", codeAnchor = "", statusAnchor = "", phoneId = "", codeId = "", phoneLabel = "手机号", phoneType = "tel", placeholder = "13800000000" }) {
  const name = displayName(provider);
  // ★ phoneAnchor / codeAnchor / statusAnchor：某些 provider 的流程函数按旧锚点取值
  //   （autoclaw-cn 的 sendAutoclawSms 查 [data-acl-phone]）。
  //   传了就带锚点，不传等于原行为 —— 对其它使用者零影响。
  return loginCardShell({
    title: `${name} · 短信验证`,
    desc: "先发验证码，再填手机号与验证码",
    kind: "login",
    attrs: `data-sms-provider="${esc(provider)}"`,
    body: `${stepList(["填手机号", "获取验证码", "验证并登录"], flow.step ?? 0)}
      ${aInput({
        id: phoneId || `sms-phone-${provider}`,
        anchor: phoneAnchor || undefined,
        label: phoneLabel,
        placeholder,
        type: phoneType,
        inputmode: phoneType === "email" ? "" : "tel",
        autocomplete: "username",
      })}
      ${flow.sent ? aInput({
        id: codeId || `sms-code-${provider}`,
        anchor: codeAnchor || undefined,
        label: "验证码",
        placeholder: "6 位验证码",
        inputmode: "numeric",
        autocomplete: "one-time-code",
      }) : ""}
      ${statusAnchor ? aStatus({ anchor: statusAnchor, text: flow.message || "" }) : authStatusLine(flow)}`,
    actions: `${flow.sent
      ? `${primaryBtn("验证并登录", ACT_LOGIN_START, `data-provider="${provider}" data-step="login-complete"`)}
         ${ghostBtn("重新发送", "sms-send", `data-provider="${provider}"`)}`
      : primaryBtn("发送验证码", ACT_LOGIN_START, `data-provider="${provider}" data-step="sms-send"`)}`,
  });
}

/** ⑤ 粘贴式 OAuth（accio / codearts / antigravity —— 回调指向本机） */
function buildPasteOAuth({ provider, flow = {} }) {
  const name = displayName(provider);
  // ★ 三个锚点（paste-provider / paste-callback / paste-status）
  //   旧选器形如 [data-paste-provider="accio"]（带 provider 值），
  //   所以锚点承载「键名」，值由 data-auth-provider 承载 →
  //   映射表一条通配规则即可覆盖全部 [data-KEY="V"] 形态。
  return loginCardShell({
    title: `${name} · 粘贴授权码`,
    desc: "点「打开授权页」在浏览器完成登录；回调会跳到一个打不开的本机地址，把地址栏整段链接粘回下面即可",
    kind: "login",
    attrs: `data-paste-provider="${esc(provider)}"`,
    body: `<div></div>
      ${aInput({
      id: `paste-code-${provider}`,
      anchor: "paste-callback", anchorVal: provider,
      label: "授权码 / 回调链接",
      placeholder: "粘贴 code 或完整回调链接",
      autocomplete: "off",
      provider,
    })}
      ${aStatus({ anchor: "paste-status", anchorVal: provider })}
      ${hintBox({ lines: ["授权页在浏览器打开后会跳转到本机地址", "把地址栏内容整段粘回来即可"] })}`,
    actions: `${aBtn("打开授权页", ACT_LOGIN_START, { anchor: "paste-start", provider })}
      ${aBtn("用授权码完成", "login-complete", { anchor: "paste-complete", provider, tone: "ghost" })}`,
  });
}

/**
 * ㉑ kimiwork：扫码 + 短信 双模式（原来错映射到 qr-poll，只有扫码、且没有短信入口）
 *
 * ── 为什么单独写一个构造器
 *   kimiwork 是唯一「扫码 / 短信」两条真实链路都通的渠道：
 *     qr   → login-actions.startKimiworkQr（后端 /kimiwork/qr/start + 轮询）
 *     sms  → login-actions.sendKimiworkSms / verifyKimiworkSms
 *   dispatch 层（auth-modal-wire.js 的 click 分派里 `provider === "kimiwork"` 段）
 *   已经按 data-act 分别处理 login-start / sms-send / sms-submit，所以卡里必须
 *   同时存在这三类锚点。
 *   只挂 qr-poll 时短信链路在弹层里根本没入口 —— 用户只能扫码，扫不了就卡死。
 *
 * ── 扫码模式的三个状态要分开渲染
 *   无 qrUrl  → 占位框 + 「生成二维码」主按钮
 *   有 qrUrl  → <img> + 「刷新二维码」
 *   status    → 状态行（等待扫码 / 已扫码待确认 / 失败原因）
 */
function buildKimiwork({ provider, flow = {} }) {
  const name = displayName(provider);
  const mode = flow.mode === "sms" ? "sms" : "qr";
  const tabs = `<div class="mode-strip" role="tablist" aria-label="选择登录方式">
  ${[["qr", "扫码登录"], ["sms", "短信验证"]].map(([id, label]) => `<button type="button"
    class="chip${id === mode ? " is-on" : ""}" role="tab"
    aria-selected="${id === mode ? "true" : "false"}"
    data-act="login-mode" data-mode="${id}" data-kw-tab="${id}">${esc(label)}</button>`).join("")}
</div>`;

  // ★ qrText 兜底（审计 P2-4）
  //   正常情况下后端会返回 qrUrl（网关自绘 PNG），但上游改版 / 反向代理挡掉
  //   /qr/image 时只剩 qrText。原实现把 qrText 写进登录状态却没有任何渲染方，
  //   等于死字段。这里在「有 qrText 没 qrUrl」时把它渲染出来，用户还能用别的
  //   工具生成二维码，比空白占位强。
  //   ★ 不给复制按钮：dispatch 里 `copy` / `copy-qr-text` 都没有落点
  //     （auth-modal-wire.js 的 click 分派里 `if (act === "copy") return;` 早退），
  //     挂上去又是一个点了没反应的按钮。
  //     文本本身可选中复制，codeDisplay 已用等宽字体 + break 友好的容器。
  const qrFallback = !flow.qrUrl && flow.qrText
    ? `<div class="qr-text-fallback">${codeDisplay({ label: "二维码内容", code: flow.qrText })}</div>`
    : "";
  const qrBody = `${qrFrame({
    src: flow.qrUrl,
    alt: `${name} 登录二维码`,
    hint: flow.qrUrl
      ? "用 Kimi App 或微信扫码，然后在手机上确认"
      : flow.qrText
        ? "上游未返回图片，请复制下方内容自行生成二维码"
        : "点下方按钮生成二维码",
    refreshAction: flow.qrUrl ? ghostBtn("刷新二维码", "login-start", `data-provider="${provider}"`) : "",
  })}${qrFallback}`;

  // 短信模式：锚点 id 与 sendKimiworkSms / verifyKimiworkSms 读取的选择器一致
  // （#kimiwork-phone / #kimiwork-code，读取点在 login-actions.js::sendKimiworkSms /
  //  verifyKimiworkSms 里对这两个 id 的 dom.get）
  const smsBody = `${inputRow({
    id: "kimiwork-phone",
    label: "手机号",
    placeholder: "13800000000",
    type: "tel",
    inputmode: "tel",
  })}
  ${inputRow({
    id: "kimiwork-code",
    label: "短信验证码",
    placeholder: "6 位数字",
    inputmode: "numeric",
  })}`;

  // 短信模式的主次按 flow.sent 排（与 buildLoomy 同一规则）：
  //   未发码 → 「发送验证码」primary；已发码 → 「验证并登录」primary + 「重新发送验证码」ghost。
  //   两个按钮始终都在（不隐藏），避免「手上已有验证码却找不到验证入口」。
  const smsSent = flow.sent === true;
  const actions = mode === "qr"
    ? (flow.qrUrl ? "" : primaryBtn("生成二维码", "login-start", `data-provider="${provider}"`))
    : (smsSent
      ? `${primaryBtn("验证并登录", "sms-submit", `data-provider="${provider}"`)}
       ${ghostBtn("重新发送验证码", "sms-send", `data-provider="${provider}"`)}`
      : `${primaryBtn("发送验证码", "sms-send", `data-provider="${provider}"`)}
       ${ghostBtn("验证并登录", "sms-submit", `data-provider="${provider}"`)}`);

  // ★ 状态字段契约同 buildOAuth（审计 P1-2）：flow.status 是枚举
  //   （"" | "pending" | "success" | "failed"），flow.message 才是文案。
  //   原来 statusLine 读 flow.status，于是「等待扫码…/已扫码，请在手机上确认」
  //   这些真正有用的提示永远不显示，状态行只会出现 "pending" 这种英文枚举。
  //   统一走 authStatusLine，三张卡（qr-poll / device-code / kimiwork）行为一致。
  return loginCardShell({
    title: `${name} · 登录`,
    desc: "扫码或短信验证均可；短信链路被风控时会要求浏览器辅助过滑块",
    kind: "login",
    attrs: `data-kimiwork-mode="${esc(mode)}"`,
    body: `${tabs}
      ${mode === "qr" ? qrBody : smsBody}
      ${authStatusLine(flow)}`,
    actions,
  });
}

/**
 * platform 卡的 per-provider desc。
 *
 * ★ 为什么必须分开写：这八家共用「浏览器登录 + 导入凭据」的卡壳，但**登录方式并不相同**，
 *   统一文案「登录后自动发现该账号持有的全部套餐」只对 zcode 成立 ——
 *   对 catpaw（Passport 授权 + 回环回调）、trae（把 127.0.0.1 回调链接粘回）、
 *   qoder（授权页选账号）、dumate（服务器上的受控浏览器窗口）都是错的，
 *   用户照着 desc 操作会卡住。desc 只讲「怎么完成登录、要点是什么」，不讲内部实现。
 *   证据：各自 start 端点的返回形态见 server/api/login.js 与 accounts/login-flows.js。
 */
const PLATFORM_DESC = {
  // zcode：官方 CLI 轮询登录，登录后列出账号持有的全部套餐（唯一符合通用文案的渠道）
  "zcode-bigmodel": "浏览器完成登录，网关轮询入池，并自动列出该账号持有的全部套餐",
  "zcode-zai": "浏览器完成登录，网关轮询入池，并自动列出该账号持有的全部套餐",
  // qoder：授权页选择账号（/device/selectAccounts），另有 pt- PAT 导入
  "qoder-cn": "打开 Qoder 授权页并选择账号完成登录；也可直接导入 pt- 开头的 PAT",
  "qoder-intl": "打开 Qoder 授权页并选择账号完成登录；也可直接导入 pt- 开头的 PAT",
  // trae：授权完成后浏览器跳到 127.0.0.1:18080，需要把那条链接粘回来
  "trae": "打开授权页登录，完成后把浏览器地址栏里的 127.0.0.1 回调链接粘回下方",
  "trae-intl": "打开授权页登录，完成后把浏览器地址栏里的 127.0.0.1 回调链接粘回下方",
  // catpaw：Passport 授权页 + 本机回环回调（127.0.0.1:37890），网关自动收码
  "catpaw": "打开 CatPaw 授权页完成登录，网关自动接收回调；也可直接粘贴凭据",
  // dumate：登录窗口开在**服务器**上（受控浏览器），需 SSH 隧道 + VNC 或改用粘贴 Cookie
  "dumate": "登录窗口开在服务器上（需 SSH 隧道 + VNC 操作），或改用下方「粘贴 Cookie」导入",
  // kuku 已不走本卡（登录修复批 L4：改用 buildBaiduLogin 的扫码 + 短信双标签页）
  "kuku": "百度扫码登录（用百度 App 扫码确认），或改用短信验证码",
};

function platformDescOf(provider) {
  return PLATFORM_DESC[provider] || "在浏览器完成登录；也可在下方直接粘贴凭据";
}

/**
 * ⑧ 平台登录卡（zcode 的 BigModel / Z.AI，qoder 国内/国际，trae，catpaw，dumate，kuku）
 *
 * ★ 2026-11-14 修：这张卡原来还带一个 `#platform-token-<provider>` 输入框和一个
 *   「导入 Key」按钮（act=login-complete），但两者**都没有落点**：
 *     · `#platform-token-*` 全仓无人读取（grep 只命中这里自己）；
 *     · `login-complete` 对这 8 家没有 provider 级处理 → 掉进通用调度
 *       → 对 zcode/qoder/trae/catpaw/dumate 会**重新发起一次登录**（误导），
 *         对 kuku 则弹「该渠道的登录流程暂未接入弹层」。
 *   即「粘了 Key、点了导入，结果又开了一次登录」。而真正能导入的那张卡
 *   （authModalHtml 自动并排的 fallback import 卡）本来就在旁边。
 *   所以这里删掉重复且失效的输入框与按钮，只保留唯一的浏览器登录主动作，
 *   并在提示里明确指向旁边的导入卡。
 */
function buildPlatformChoice({ provider, flow = {} }) {
  const name = displayName(provider);
  return loginCardShell({
    title: `${name} · 登录`,
    // desc 按渠道写准（见 PLATFORM_DESC 的说明：八家共用卡壳但登录方式不同）
    desc: platformDescOf(provider),
    kind: "login",
    body: `${authStatusLine(flow)}
      ${hintBox({ lines: [
        // ★ 2026-11-17：删掉了「要直接粘贴 API Key / token 导入，请用旁边的
        //   『或手动粘贴凭据』卡」。兜底导入卡已收窄到「纯 API-Key 渠道 + doubao-work」，
        //   这 9 个 platform 渠道（zcode-bigmodel / zcode-zai / catpaw / trae / trae-intl /
        //   qoder-cn / qoder-intl / dumate / kuku）已经没有那张卡，留着就是死链指引。
        "浏览器登录成功后会自动发现该账号持有的全部套餐",
      ] })}`,
    actions: `${primaryBtn("浏览器登录", "login-start", `data-provider="${provider}"`)}`,
  });
}

/**
 * ㉒ kuku：百度通行证「扫码 + 短信」两个标签页（登录修复批 L4）
 *
 * ── 修的线上缺陷
 *   KukuAI 卡原先走 buildPlatformChoice：文案写「百度扫码登录 · 弹窗内出码」，
 *   卡上却只有一个「浏览器登录」按钮，**没有 data-baidu-* 槽位**。用户点下去
 *   `POST baidu/start → 200`（有 qrUrl）、`GET baidu/qr → 200` 都成功，页面上
 *   却没有任何二维码 —— 等于这个渠道在面板上登不了。
 *
 * ── 做法（对齐 DuMate 的百度扫码卡）
 *   两个标签页**按模式渲染当前那一块**（与 kimiwork / loomy 同一套状态驱动：
 *   点 tab → setKukuMode 落状态 → 整卡重渲染，见 wire 的 login-mode 分支）：
 *     · 扫码页 = baidu-qr.js 的槽位（二维码 / 倒计时 / 刷新 / 轮询状态）
 *     · 短信页 = baidu-sms.js 的表单（不点发送，只保证表单与分派正确）
 */
function buildBaiduLogin({ provider, flow = {} }) {
  const name = displayName(provider);
  const mode = flow.mode === "sms" ? "sms" : "qr";
  const on = (id) => (id === mode ? "true" : "false");
  const tabs = `<div class="mode-strip" role="tablist" aria-label="选择登录方式">
  ${[["qr", "扫码登录"], ["sms", "短信验证码"]].map(([id, label]) => `<button type="button"
    class="chip${id === mode ? " is-on" : ""}" role="tab"
    aria-selected="${on(id)}"
    data-act="login-mode" data-mode="${id}">${esc(label)}</button>`).join("")}
</div>`;
  const pane = mode === "sms"
    ? `<div class="baidu-pane" data-bdsms-provider="${esc(provider)}">${baiduSmsBody(provider)}</div>`
    // active: true 时组件读取自己的 flows 状态：有流程 → 码/倒计时/状态；
    // 没流程 → 占位 + 「生成二维码」。切到短信再切回来也能接上未结束的扫码流程。
    : `<div class="baidu-pane">${baiduQrBody(provider, { active: true })}</div>`;
  return loginCardShell({
    title: `${name} · 登录`,
    desc: "百度扫码登录（用百度 App 扫码确认），或改用短信验证码",
    kind: "login",
    attrs: `data-baidu-provider="${esc(provider)}" data-kuku-mode="${esc(mode)}"`,
    body: `${tabs}
      ${pane}
      ${authStatusLine(flow)}`,
    // 主动作在 pane 内（扫码页的「生成 / 刷新二维码」、短信页的「发送 / 登录」）。
    // 底部只在登录进行中给一个「取消」——不重复主按钮。
    actions: flow.status === "pending" ? ghostBtn("取消", "login-cancel", `data-provider="${provider}"`) : "",
  });
}

/**
 * ㉓ dumate：**网页内登录（远程浏览器）**为主路径（登录体验批 W，承接 L6）
 *
 * ── L6 之后仍然错在哪（本批修的）
 *   L6 把「服务器浏览器 + 粘贴 Cookie」做成两个标签页、并如实写了「大多数情况请
 *   改用粘贴 Cookie」。但「服务器浏览器」这条路要有 SSH 隧道 + VNC 才能看、才能点
 *   —— 面板用户里绝大多数没有；而「粘贴 Cookie」要求用户自己从浏览器里抠 Cookie。
 *   仓库里其实**早就有**一套完整的网页内登录（components/remote-login.js +
 *   gateway/remote-login.js 的 scanPanelScript：浏览器跑在服务器上，登录页被扫描成
 *   结构化表单投影回面板），只是没有任何登录卡调用它。
 *
 * ── 现在的三页（只有当服务器**真的能用**网页内登录时才有第一页）
 *   ① 网页内登录 —— 主按钮「开始登录」→ 打开远程面板（data-act="remote-login-start"）；
 *      面板开着时这一页变成「登录进行中…」+ 取消（防开出第二个会话）
 *   ② 粘贴 Cookie —— 原样保留（服务器上永远可用的一条路）
 *   ③ 高级方式（服务器浏览器）—— L6 那套内容与「关闭服务器上的登录窗口」原样搬进来
 *
 * ── 能力不可用时
 *   不渲染第一页、默认选中「粘贴 Cookie」，并在卡里写一行 12px 灰字说明原因
 *   （文案与判定在 ui/dumate-remote.js 里，测试直接断言那一份）。
 */
function buildDumate({ provider, flow = {} }) {
  const name = displayName(provider);
  /**
   * 能力：卡片是同步纯函数，所以这里**只读缓存**（ui/remote-readiness.js）。
   * 真正的请求由接入层在卡片打开时踢一次（wire 的 primeRemoteReadiness）；
   * flow.remoteReadiness 是显式覆盖（护栏 / 测试用它逐种状态渲染）。
   *
   * ★ 三态而不是两态（审查 P1）：
   *   "pending"     —— 还没查到 → 第一页渲染成**待定态**（主按钮禁用），用户不会被
   *                    在查询途中从一页掀到另一页；结果到手只做「同页启用」。
   *   "ready"       —— 可用 → 正常的「开始登录」。
   *   "unavailable" —— 确定不可用 → 撤掉第一页、默认粘贴 Cookie、写原因。
   */
  const readiness = flow.remoteReadiness === undefined ? remoteReadinessOf() : flow.remoteReadiness;
  const status = remoteStatusOf(readiness);
  const available = status === "ready";
  const mode = remoteEntryMode(flow, readiness);
  const reason = remoteReasonOf(readiness);
  // 「服务器上的旧登录窗口正开着」只属于第三页（高级方式）
  const pending = flow.status === "pending" || flow.serverWindow === true;
  const remoteOpen = flow.remoteOpen === true;

  const tabs = `<div class="mode-strip" role="tablist" aria-label="选择登录方式">
      ${remoteTabsOf(readiness).map(([id, label]) => `<button type="button"
        class="chip${id === mode ? " is-on" : ""}" role="tab" aria-selected="${id === mode ? "true" : "false"}"
        data-act="login-mode" data-mode="${esc(id)}">${esc(label)}</button>`).join("")}
    </div>
    ${status === "unavailable" && reason ? `<p class="muted tiny" data-remote-reason>${esc(reason)}</p>` : ""}`;

  /**
   * 第一页（网页内登录）。三种形态：
   *   进行中 → 「登录进行中…」
   *   待定   → 「正在确认服务器是否支持…」（按钮禁用，见 actions）
   *   可用   → 正常说明
   */
  let webPane;
  if (remoteOpen) {
    webPane = `<p class="status-line status-line--pending" data-remote-status>登录进行中…（登录面板已打开，完成后账号会自动入池）</p>
       <p class="muted tiny">要重新开始请先点下方「取消」——同一时刻只允许一个登录会话。</p>`;
  } else if (status === "pending") {
    webPane = `<p class="muted tiny" data-remote-checking>正在确认服务器是否支持网页内登录…（不阻塞：也可以直接用「粘贴 Cookie」）</p>`;
  } else {
    webPane = `<p class="muted tiny">登录窗口在服务器上打开，你直接在这个面板里扫码 / 操作（面板会把登录页扫成本地表单；遇到滑块或图形验证码可以切到完整浏览器画面自己点），不需要 SSH 隧道或 VNC。</p>`;
  }

  const cookiePane = `<p class="muted tiny">在本机浏览器登录 dumate.baidu.com 后，F12 → Network → 任一请求 → Request Headers，复制含 <code>BDUSS</code> 与 <code>bce-long-term-sessionid</code> 的整段 Cookie，粘到下方输入框并点「导入」。这是服务器部署下最省事的入池方式。</p>
        <div class="auth-slot" data-dumate-cookie-slot>
          <textarea class="textarea" id="dumate-cookie-${esc(provider)}" data-import-field="accessToken" rows="3" placeholder="BDUSS=…; bce-long-term-sessionid=…; （整段 Cookie）"></textarea>
        </div>`;

  // ★ 第三页就是 L6 的整块内容，逐字搬过来（文案不变）
  const advancedPane = `${pending
    ? `<p class="status-line status-line--pending" data-dumate-status>登录窗口已在服务器上打开。请用 SSH 隧道 + VNC 查看并操作（ssh -L 5901:127.0.0.1:5901 root@服务器）；完成后会自动入池。</p>`
    : `<p class="muted tiny">点下方「在服务器上打开登录窗口」后，需要在服务器上有一个可见的浏览器窗口（SSH 隧道 + VNC）。</p>`}
        ${hintBox({ lines: [
          "窗口开在服务器上：没有 SSH 隧道 + VNC 就看不见、也操作不了",
          "大多数情况请点上方「粘贴 Cookie」，那条路不需要服务器有图形界面",
          "关掉窗口用卡底的「关闭服务器上的登录窗口」（否则要等 5 分钟超时）",
        ]})}`;

  const pane = mode === "web" ? webPane : mode === "advanced" ? advancedPane : cookiePane;

  let actions;
  /**
   * 「登录进行中…」+ 取消（面板开着时）。
   *
   * ★ 不只挂在 web 页上：面板盖住卡片时用户点不到标签页，但只要状态与界面不同步
   *   （例如重新打开卡片、卡片被重绘到另一页），就必须仍然有一个「取消」入口 ——
   *   否则唯一能停掉服务器会话的东西消失了，用户只能等 TTL。
   */
  const busyBlock = remoteOpen
    ? `<span class="muted tiny" data-remote-busy>登录进行中…</span>${ghostBtn("取消", "remote-login-cancel", `data-provider="${provider}"`)}`
    : "";
  if (mode === "web") {
    if (remoteOpen) {
      // 面板开着时这一页**只有**取消：不给第二个「开始登录」，服务端同一时刻只允许一个会话
      actions = busyBlock;
    } else if (status === "pending") {
      // 待定态：主按钮在但禁用（用户看得见路、点不动），查询到手后同页启用
      actions = `<button type="button" class="btn btn--lg btn--primary auth-action" data-act="remote-login-start" data-provider="${provider}" disabled aria-busy="true">正在确认…</button>`;
    } else {
      actions = primaryBtn("开始登录", "remote-login-start", `data-provider="${provider}"`);
    }
  } else if (mode === "advanced") {
    /**
     * ★ 面板开着时不再给「在服务器上打开登录窗口」（审查 P2-3）：
     *   两条开窗路径并存，用户能在面板开着时又去开服务器浏览器窗口 → 两个会话。
     *   这一页保留「关闭服务器上的登录窗口」（那是 L6 原有的关闭路径，与面板无关）
     *   和「取消」。
     */
    const main = pending
      ? ghostBtn("关闭服务器上的登录窗口", "dumate-cancel", `data-provider="${provider}"`)
      : (remoteOpen
        ? ""
        : primaryBtn("在服务器上打开登录窗口", "login-start", `data-provider="${provider}"`));
    actions = main + busyBlock;
  } else {
    actions = primaryBtn("导入 Cookie", "import-submit", `data-provider="${provider}" data-import-provider="${provider}"`) + busyBlock;
  }

  return loginCardShell({
    title: `${name} · 登录`,
    desc: available
      ? "登录窗口开在服务器上，直接在面板里扫码 / 操作即可，不需要 SSH 隧道"
      : status === "pending"
        ? "登录窗口开在服务器上；正在确认服务器是否支持网页内登录"
        : "窗口开在服务器上：需要 SSH 隧道 + VNC 才能操作。大多数情况请用「粘贴 Cookie」",
    kind: "login",
    attrs: `data-provider="${esc(provider)}" data-dumate-mode="${esc(mode)}"`,
    body: `${tabs}
      ${pane}
    `,
    actions,
  });
}

/** ⑨ 通用兜底（不是 `return ""`，是显式的通用卡 —— 保证任何 provider 都有一张卡） */
function buildQwenwork({ provider, flow = {} }) {
  const name = displayName(provider);
  const hasAuthUrl = Boolean(flow.authUrl);
  const isDone = flow.status === "success" || flow.tone === "success";
  const isPending = flow.status === "pending";
  const step = Number.isFinite(flow.step) ? flow.step : (isDone ? 2 : hasAuthUrl ? 1 : 0);

  if (isDone) {
    return loginCardShell({
      title: `${name} · 授权登录`,
      desc: "授权已完成，账号已加入账号池",
      kind: "login",
      body: `${stepList(["打开授权页", "浏览器完成登录", "等待网关入池"], 2)}
        ${authStatusLine(flow)}
        ${hintBox({ lines: ["凭据已保存，可以直接关闭本窗口", "需要更换账号时，点下方「再登录一次」重新发起授权"] })}`,
      actions: `${primaryBtn("完成并关闭", "login-cancel", `data-provider="${provider}"`)}
        ${ghostBtn("再登录一次", "login-start", `data-provider="${provider}"`)}`,
    });
  }

  return loginCardShell({
    title: `${name} · 授权登录`,
    desc: "在浏览器完成千问办公登录，网关自动轮询入池（无需复制回调链接）",
    kind: "login",
    body: `${stepList(["打开授权页", "浏览器完成登录", "等待网关入池"], step)}
      ${hasAuthUrl ? openLink("打开授权页", flow.authUrl, `data-provider="${provider}"`) : ""}
      ${authStatusLine(flow)}
      ${hintBox({ lines: [
        "授权完成后浏览器会尝试跳转 qwenwork-cn://，提示打不开是正常现象",
        "凭证由服务端自动轮询入池，无需回来粘贴任何内容",
      ] })}`,
    actions: `${primaryBtn(hasAuthUrl ? "重新打开授权页" : "打开授权页", "login-start", `data-provider="${provider}"`)}
      ${isPending ? ghostBtn("取消", "login-cancel", `data-provider="${provider}"`) : ""}`,
  });
}

/**
 * ⑩ StepCode（阶跃星辰桌面端）—— 浏览器授权 + 网关轮询。
 *
 * 与 qwenwork 卡同型（「打开链接 + 等待」），但没有用户码，所以不渲染
 * codeDisplay 占位；也没有粘贴框（完成后由服务端 poller 入池）。
 * 任务书 4.16 要求「能点开授权链接、能复制链接、有等待状态」：
 *   · 「打开授权页」= openLink（原生 <a target=_blank>）；
 *   · 「复制授权链接」= data-act="copy-auth-url"（wire 里与 copy-device-code
 *     同款的剪贴板分支，复制对象是当前 flow 的 authUrl）；
 *   · 等待状态 = statusLine / 步骤条。
 * 复制按钮恒渲染（act 始终有落点）；还没拿到链接时 wire 的处理器会明确提示
 * 「授权链接还没生成，请先点打开授权页」，不会假装复制成功。
 */
function buildStepcode({ provider, flow = {} }) {
  const name = displayName(provider);
  const hasAuthUrl = Boolean(flow.authUrl);
  const isDone = flow.status === "success" || flow.tone === "success";
  const isFailed = flow.status === "failed" || flow.tone === "danger";
  const isPending = flow.status === "pending";
  const step = Number.isFinite(flow.step) ? flow.step : (isDone ? 2 : hasAuthUrl ? 1 : 0);
  const site = provider === "stepcode-intl" ? "国际站" : "国内站";

  if (isDone) {
    return loginCardShell({
      title: `${name} · 授权登录`,
      desc: "授权已完成，账号已加入账号池",
      kind: "login",
      body: `${stepList(["打开授权页", "浏览器登录并授权", "等待网关入池"], 2)}
        ${authStatusLine(flow)}
        ${hintBox({ lines: ["凭据已保存，可以直接关闭本窗口", "需要更换账号时，点下方「再登录一次」重新发起授权"] })}`,
      actions: `${primaryBtn("完成并关闭", "login-cancel", `data-provider="${provider}"`)}
        ${ghostBtn("再登录一次", "login-start", `data-provider="${provider}"`)}`,
    });
  }

  return loginCardShell({
    title: `${name} · 授权登录`,
    // 两站账号不通用 —— 这句必须说，否则用户在国际版卡上登录国内账号会白等。
    desc: `在浏览器里登录阶跃账号（${site}）并点击授权，完成后本页会自动完成；国内版与国际版账号不通用`,
    kind: "login",
    body: `${stepList(["打开授权页", "浏览器登录并授权", "等待网关入池"], step)}
      ${hasAuthUrl ? openLink("打开授权页", flow.authUrl, `data-provider="${provider}"`) : ""}
      ${ghostBtn("复制授权链接", "copy-auth-url", `data-provider="${provider}"`)}
      ${hasAuthUrl ? `<p class="form-hint">授权链接可粘贴到无痕窗口打开（多账号隔离用）</p>` : ""}
      ${isFailed ? statusLine({ text: String(flow.message || "授权失败，请重新发起"), tone: "danger" }) : authStatusLine(flow)}
      ${hintBox({ lines: [
        "授权链接一次有效，过期请重新发起",
        "全程由网关后台轮询，无需回来粘贴任何内容",
      ] })}`,
    actions: `${primaryBtn(isFailed ? "重新发起" : hasAuthUrl ? "重新打开授权页" : "打开授权页", "login-start", `data-provider="${provider}"`)}
      ${isPending ? ghostBtn("取消", "login-cancel", `data-provider="${provider}"`) : ""}`,
  });
}

function buildGeneric({ provider, flow = {} }) {
  const name = displayName(provider);
  return loginCardShell({
    title: `${name} · 登录`,
    // ★ 2026-11-17：desc 原来写「要直接粘贴凭据请用旁边的导入卡」，那张卡已删，指引同步去掉
    desc: "点「开始登录」走该渠道的浏览器 / 扫码流程",
    kind: "login",
    body: `${authStatusLine(flow)}
      ${hintBox({ lines: [
        "这张卡是兜底：该渠道没有专属登录卡，流程由通用调度按 provider 决定",
      ] })}`,
    // ★ 原「用凭据完成」act=login-complete 同样没有落点（会掉进通用调度）→ 删掉，
    //   只留唯一的 login-start 主动作。
    actions: `${primaryBtn("开始登录", "login-start", `data-provider="${provider}"`)}`,
  });
}

// 6 个专用 builder（C2b-2 commit 1 的主体）
// 放在 buildGeneric 之后（专用构造器集中区，便于对照）

/** ⑩ monkeycode 国内版：密码 / 短信 / 微信扫码 三模式（旧组件 12 项元素） */
function buildMonkeycode({ provider, flow = {} }) {
  const name = displayName(provider);
  const mode = flow.mode || "password";
  const modes = [
    { id: "password", label: "邮箱密码" },
    { id: "sms", label: "手机短信" },
    { id: "wechat", label: "微信扫码" },
  ];
  const tabs = `<div class="mode-strip" role="tablist">
  ${modes.map((m) => `<button type="button" class="chip${m.id === mode ? " is-on" : ""}"
    role="tab" aria-selected="${m.id === mode ? "true" : "false"}"
    data-act="login-mode" data-mode="${esc(m.id)}" data-mc-tab="${esc(m.id)}">${esc(m.label)}</button>`).join("")}
</div>`;

  const panePassword = aBox({
    anchor: "mc-pane", anchorVal: "password", cls: "auth-pane", hidden: mode !== "password",
    inner: `${aInput({ id: `mc-email-${provider}`, anchor: "mc-email", label: "邮箱", placeholder: "you@example.com", type: "email", autocomplete: "username", provider })}
      ${aInput({ id: `mc-password-${provider}`, anchor: "mc-password", label: "密码", placeholder: "账号密码", type: "password", autocomplete: "current-password", provider })}
      ${aStatus({ anchor: "mc-status" })}`,
  });

  const paneSms = aBox({
    anchor: "mc-pane", anchorVal: "sms", cls: "auth-pane", hidden: mode !== "sms",
    inner: `${aInput({ id: `mc-phone-${provider}`, anchor: "mc-phone", label: "手机号", placeholder: "11 位手机号", inputmode: "tel", autocomplete: "tel", provider })}
      ${aBtn("发送短信验证码", "sms-send", { anchor: "mc-sms-send", provider, tone: "ghost" })}
      ${aInput({ id: `mc-sms-code-${provider}`, anchor: "mc-sms-code", label: "短信验证码", placeholder: "6 位验证码", inputmode: "numeric", provider })}
      ${aStatus({ anchor: "mc-sms-status" })}`,
  });

  const paneWechat = aBox({
    anchor: "mc-pane", anchorVal: "wechat", cls: "auth-pane", hidden: mode !== "wechat",
    inner: `${aQr({ anchorWrap: "mc-qr-wrap", anchorImg: "mc-qr", hint: "扫码后在微信里确认登录" })}
      ${aStatus({ anchor: "mc-wechat-status" })}`,
  });

  /**
   * ★ footer：**三个模式的主动作全部渲染**，非当前模式的带 hidden（2026-11-25）
   *
   * 原先只渲染当前 mode 的那一个，靠整卡重渲染换按钮；而 wire 的 login-mode
   * 分支是「轻量切换」（只切 tab 高亮 + pane 的 hidden，不重渲染）→ 点「短信」或
   * 「微信扫码」后底部始终是密码模式的「登录并加入账号池」，扫码/短信的主动作
   * 永远不出现（用户实测：微信扫码完全不可用）。
   *
   * 现在每个按钮带 data-mc-foot 模式标记，wire 的 login-mode 分支按标记切 hidden
   * （见 ui/auth-modal-wire.js::syncModeDom）→ 每个 mode 恰好一个可见主按钮。
   *
   * ★ 锚点必须留在对应按钮上（这三个锚点是在跑的流程真读的）：
   *   mc-submit        ← monkeycode-login.js::submitMonkeycodeLogin 密码登录期间禁用/恢复按钮
   *   mc-sms-submit    ← monkeycode-login.js::submitMonkeycodeSmsLogin 短信验证期间禁用/恢复
   *   mc-wechat-start  ← （本轮保留绑定；扫码流程自身用模块级 wechatBusy 守卫，不读该锚点）
   *   这些查找都发生在**各自模式内**，而 footer 在对应模式下恰好携带对应锚点 → 不会落空；
   *   即便落空也不崩：dom-adapter.js 的 setDisabled 有 null 保护。
   */
  const foot = (id) => `data-mc-foot="${id}"${id === mode ? "" : " hidden"}`;
  const footerActions = [
    aBtn("登录并加入账号池", ACT_LOGIN_START, { anchor: "mc-submit", provider, mode: "password", extra: foot("password") }),
    aBtn("验证并加入账号池", "sms-submit", { anchor: "mc-sms-submit", provider, mode: "sms", extra: foot("sms") }),
    aBtn("获取微信二维码", "wechat-start", { anchor: "mc-wechat-start", provider, mode: "wechat", extra: foot("wechat") }),
  ].join("");

  return loginCardShell({
    title: `${name} · 登录`,
    desc: "支持邮箱密码、手机短信和微信扫码；验证码由服务端自动完成",
    kind: "login",
    attrs: `data-mc-provider="${esc(provider)}"`,
    body: `${tabs}
      ${panePassword}
      ${paneSms}
      ${paneWechat}
      ${hintBox({ lines: ["登录态有效期 30 天，且上游不提供续期，过期需重新登录", "登录成功会自动发现 imageId（无历史任务的账号需手动补）"] })}`,
    actions: footerActions,
  });
}

/** ⑪ monkeycode 国际版：只有邮箱密码 */
function buildMonkeycodeIntl({ provider, flow = {} }) {
  const name = displayName(provider);
  return loginCardShell({
    title: `${name} · 邮箱登录`,
    desc: "使用邮箱和密码登录；验证码由服务端自动完成",
    kind: "login",
    attrs: `data-mc-provider="${esc(provider)}"`,
    body: `${aInput({ id: `mc-email-${provider}`, anchor: "mc-email", label: "邮箱", placeholder: "you@example.com", type: "email", autocomplete: "username", provider })}
      ${aInput({ id: `mc-password-${provider}`, anchor: "mc-password", label: "密码", placeholder: "账号密码", type: "password", autocomplete: "current-password", provider })}
      ${aStatus({ anchor: "mc-status" })}`,
    actions: `${aBtn("登录并加入账号池", ACT_LOGIN_START, { anchor: "mc-submit", provider })}`,
  });
}

/** ⑫ teleagent：短信验证 + 授权回调两步（旧组件 8 项元素） */
function buildTeleagent({ provider, flow = {} }) {
  const name = displayName(provider);
  return loginCardShell({
    title: `${name} · 天翼账号登录`,
    desc: "天翼短信验证 → 走一次授权页 → 粘贴回调链接换取 JWT",
    kind: "login",
    attrs: `data-ta-card="${esc(provider)}"`,
    body: `${aInput({ id: `ta-phone-${provider}`, anchor: "ta-phone", label: "手机号", placeholder: "11 位手机号", inputmode: "tel", autocomplete: "username", provider })}
      ${aBtn("发送验证码", "sms-send", { anchor: "ta-send", provider, tone: "ghost" })}
      ${aInput({ id: `ta-code-${provider}`, anchor: "ta-code", label: "短信验证码", placeholder: "6 位验证码", inputmode: "numeric", autocomplete: "one-time-code", provider })}
      ${aBtn("验证天翼账号", ACT_LOGIN_START, { anchor: "ta-login", provider, step: "login" })}
      ${aStatus({ anchor: "ta-status" })}
      ${flow.needAuthorize
        ? `${aBtn("打开授权页", "open-auth", { anchor: "ta-open-auth", provider, tone: "ghost" })}
           ${aInput({ id: `ta-callback-${provider}`, anchor: "ta-callback", label: "回调链接（第二步）", placeholder: "粘贴含 code=… 的回调链接", type: "url", provider })}
           ${aBtn("用这条链接完成登录", "login-complete", { anchor: "ta-complete", provider })}
           ${aStatus({ anchor: "ta-auth-status" })}`
        : aStatus({ anchor: "ta-auth-status" })}
      ${hintBox({ lines: ["登录会话由网关自动建立，无需复制会话链接", "天翼短信登录只验证账号；TeleAgent 的 JWT 需再走一次授权页"] })}`,
  });
}

/** ⑬ autoclaw-global：vendor 下拉 + 阿里云验证码参数 + 授权回调（旧组件 6 项） */
function buildAutoclaw({ provider, flow = {} }) {
  const name = displayName(provider);
  return loginCardShell({
    title: `${name} · 授权登录`,
    desc: "先过一次阿里云验证码，把参数复制回来；再黏回调链接",
    kind: "login",
    attrs: `data-acl-oauth`,
    body: `${aSelect({
      id: `acl-vendor-${provider}`, anchor: "acl-vendor", provider,
      options: `<option value="zai">Zai</option><option value="google">Google</option>`,
    })}
      ${/* ★ 2026-11-22 修（用户实测：滑块不弹）：
           这个按钮必须是阿里云 SDK 的挂载点。SDK 的 element/button 选项要的是
           选择器，我们传 `#acl-captcha-btn`；按钮没有这个 id 时 initAliyunCaptcha
           **静默失败**（不抛错、不弹窗），用户看到「请在弹窗中完成滑块验证…」
           然后什么也没发生。
           注意：弹层渲染的是**本文件**的 buildAutoclaw，components/autoclaw-oauth.js
           的卡片不在弹层路径上 —— 上次只改了那个组件，所以完全没生效。 */ ""}
      ${aBtn("验证并获取授权链接", ACT_LOGIN_START, { anchor: "acl-start", provider, step: "oauth-start", extra: 'id="acl-captcha-btn"' })}
      <!-- 阿里云 SDK 的 slide 容器：popup 模式下 SDK 自己往这里插滑块 -->
      <div id="acl-captcha-element"></div>
      <details class="form-details">
        <summary class="tiny muted">验证码组件加载失败？手工填写参数</summary>
        <div class="form-row" style="margin-top:8px">
          ${aInput({ id: `acl-captcha-${provider}`, anchor: "acl-captcha", label: "阿里云验证码参数", placeholder: "ali_captcha_verify_param", provider })}
        </div>
        ${aBtn("用手工参数获取授权链接", "start-manual", { anchor: "acl-start-manual", provider, tone: "ghost" })}
      </details>
      ${aInput({ id: `acl-callback-${provider}`, anchor: "acl-callback", label: "回调链接", placeholder: "粘贴地址栏整条链接", type: "url", provider })}
      ${aBtn("用这条链接完成登录", "login-complete", { anchor: "acl-complete", provider, tone: "ghost" })}
      ${aStatus({ anchor: "acl-status" })}
      ${hintBox({ lines: ["点按钮会弹出阿里云滑块，验证通过后自动继续", "回调跳到 localhost:18432（打不开是正常的），把地址栏整条链接粘回来"] })}`,
  });
}

/**
 * ⑬b lobsterai（LobsterAI 有道）：portal 登录 + 粘贴回调链接。
 *
 * ── 两步，与 AutoClaw 同一手法
 *   ① 点「打开登录页」→ 网关生成 uuid/firstKeyfrom + state，返回 portal 地址；
 *   ② 用户在浏览器登录完成后，地址栏停在
 *      `http://127.0.0.1:53682/auth/callback?code=...&state=...`
 *      （**页面打不开是正常的** —— 那个端口我们没监听，也不需要监听）；
 *      把整条链接粘回来完成登录。
 *      （授权码参数名是 `code`；历史构建用过 `authCode`，后端两种都认。）
 *
 * ── 为什么不在网关起本地回调服务器
 *   参考实现的做法是在本机起 http.Server 收 code。但在这里没必要：
 *   回调落在**用户自己电脑**的 127.0.0.1，而网关可能跑在远端服务器上
 *   （我们线上就是），根本收不到。粘贴链接两条路都通，且不需要开放端口。
 */
function buildLobsterai({ provider, flow = {} }) {
  const name = displayName(provider);
  const hasUrl = Boolean(flow?.authUrl);
  const step = Number(flow?.step) || (hasUrl ? 1 : 0);
  return loginCardShell({
    title: `${name} · 授权登录`,
    desc: "打开有道登录页完成授权，把回调链接粘回来",
    kind: "login",
    attrs: `data-lb-card`,
    // ★ tone 必须是 "primary" 而不是 ""：aBtn 的判据是 `tone === "primary"`，
    //   空串会落到 ghost 分支 → 主 CTA 长得像次要按钮，与全站其它渠道不一致
    //   （check-modal-smoke 的「无主按钮」WARN 就是这条，第三轮审查实测 9 条全为它）。
    // ★ 2026-11-24：步骤驱动 —— 第 1 步「打开登录页」是主按钮；开页后它降为 ghost、
    //   「完成登录」升为 primary。原来两个按钮权重固定，与流程顺序矛盾。
    body: `${stepList(BROWSER_PASTE_STEPS, step)}
      ${hasUrl
        ? `<div class="auth-step-row auth-url-row auth-url-row--inline">
            <code class="auth-url" title="${esc(flow.authUrl)}">${esc(flow.authUrl)}</code>
            ${aBtn("重新打开", ACT_LOGIN_START, { anchor: "lb-start", provider, step: "oauth-start", tone: "ghost" })}
          </div>`
        : aBtn("打开登录页", ACT_LOGIN_START, { anchor: "lb-start", provider, step: "oauth-start", tone: "primary" })}
      <div class="auth-step-row">
        ${aInput({ id: `lb-callback-${provider}`, anchor: "lb-callback", label: "回调链接", placeholder: "粘贴地址栏整条链接（含 code=…）", type: "url", provider })}
        ${aBtn("完成登录", "login-complete", { anchor: "lb-complete", provider, tone: hasUrl ? "primary" : "ghost" })}
      </div>
      ${aStatus({ anchor: "lb-status" })}
      ${hintBox({ lines: [
        ["回调跳到 ", { code: "localhost:53682" }, "（", { b: "打不开是正常的" }, "），把地址栏整条链接粘回来"],
        // ★ 2026-11-25（线上缺陷 F6）：按钮不再由页面内存里的 flowId 门控 ——
        //   刷新页面后组件内存没了，但服务端会按回调链接里的 state 找回登录流程。
        //   这句提示就是为了让用户敢在这种情况下直接粘链接点按钮。
        "刷新过页面也能完成：直接粘回调链接点『完成登录』（30 分钟内有效）",
        "登录页可能需要有道账号；授权码一次有效，过期请重新获取",
      ]})}`,
  });
}

/**
 * ⑬c capy（Capy）：浏览器登录 + 粘贴 Clerk `__client` cookie。
 *
 * ── 两步
 *   ① 点「打开登录页」→ 面板新开 capy.ai/sign-in，用户用 Google/邮箱登录；
 *   ② 登录后从 DevTools（Application → Cookies → capy.ai）复制 `__client` 的值粘回来。
 *
 * ── 为什么不是参考实现的「自动抓 cookie」
 *   参考实现在**网关所在机器**弹 Chrome 并用 CDP 读 cookie；本仓网关跑在远端
 *   服务器上，弹不出窗口给用户看。粘贴 cookie 是同一件事的手动版。
 *
 * ── 粘回来之后网关自动完成（用户不需要装桌面端）
 *   校验 Clerk 会话 → 取组织 → 注册设备 → 起设备隧道 → 自举一条模板线程。
 *   这一步可能要十几秒（注册设备 + 建隧道），按钮文案要如实说明。
 */
function buildCapy({ provider, flow = {} }) {
  const name = displayName(provider);
  const hasUrl = Boolean(flow?.authUrl);
  const step = Number(flow?.step) || (hasUrl ? 1 : 0);
  return loginCardShell({
    title: `${name} · 登录`,
    desc: "在浏览器登录 Capy，把 Clerk 的 __client cookie 粘回来",
    kind: "login",
    attrs: `data-cy-card`,
    body: `${stepList(BROWSER_PASTE_STEPS, step)}
      ${hasUrl
        ? `<div class="auth-step-row auth-url-row auth-url-row--inline">
            <code class="auth-url" title="${esc(flow.authUrl)}">${esc(flow.authUrl)}</code>
            ${aBtn("重新打开", ACT_LOGIN_START, { anchor: "cy-start", provider, step: "cookie-start", tone: "ghost" })}
          </div>`
        : aBtn("打开登录页", ACT_LOGIN_START, { anchor: "cy-start", provider, step: "cookie-start", tone: "primary" })}
      <div class="auth-step-row">
        ${aInput({ id: `cy-cookie-${provider}`, anchor: "cy-cookie", label: "__client cookie", placeholder: "粘贴 __client 的值", type: "text", provider })}
        ${aBtn("完成登录", "login-complete", { anchor: "cy-complete", provider, tone: hasUrl ? "primary" : "ghost" })}
      </div>
      ${aStatus({ anchor: "cy-status" })}
      ${hintBox({ lines: [
        ["登录后按 ", { kbd: "F12" }, " → Application → Cookies → ", { code: "https://capy.ai" }, "，找到 ", { code: "__client" }, "，复制它的", { b: "值" }],

        ["只复制 ", { code: "__client" }, " 这一个就够；整段 Cookie 头粘进来也会自动识别"],
        ["完成后网关会自动注册设备并建立隧道（约十几秒），", { b: "不需要安装 Capy 桌面端" }],
      ]})}`,
  });
}

/**
 * ⑬d amazonquick（Amazon Quick / AWS sso-oidc）：三段式粘贴 PKCE。
 *
 * ── 三步（对应参考实现 /admin/oauth/discover → /start → /callback）
 *   ① 点「获取官方发现链接」→ 浏览器打开 quick.aws.com 登录，跳到 127.0.0.1，
 *      把整条地址粘回第 1 个输入框；
 *   ② 点「生成授权链接」→ 面板展示/打开 AWS 授权页，登录后跳到
 *      http://127.0.0.1:18080/oauth/callback?code=…&state=…；
 *   ③ 把那条地址粘回第 2 个输入框 → 换 token 入池。
 *
 * ── 为什么是「粘链接」
 *   AWS sso-oidc 只接受 http://127.0.0.1:<port>/oauth/callback 这种本机回环回调；
 *   网关跑在服务器上，浏览器的 127.0.0.1 是用户自己的电脑，服务器收不到。
 *   与 LobsterAI / Capio / CodeArts 完全同一处境（见 gateway/paste-oauth.js 文件头）。
 *
 * ── flow 的字段契约
 *   flow.discoveryUrl  发现链接（① 成功后写入）
 *   flow.discovered    发现回调是否已解析成功（② 的按钮由它门控）
 *   flow.discoveryHint 解析结果摘要（"tenant=… · region=…"），给用户对号用
 *   flow.authUrl       授权链接（② 成功后写入）
 *   flow.callbackPort  回环端口（默认 18080，仅用于文案）
 *   flow.jsonOpen      「导入 quick2api 账号 JSON」是否展开
 *   flow.step          0..3 当前步（驱动 stepList）
 */
function buildAmazonquick({ provider, flow = {} }) {
  const name = displayName(provider);
  const hasDiscovery = Boolean(flow?.discoveryUrl);
  const discovered = flow?.discovered === true;
  const hasAuth = Boolean(flow?.authUrl);
  const jsonOpen = flow?.jsonOpen === true;
  const step = Number(flow?.step) || 0;
  const port = Number(flow?.callbackPort) || 18080;
  /**
   * 主按钮权重（可见区域至多一个 primary，见 check-modal-smoke ⑤）：
   *   ① 还没生成发现链接 → 「获取发现链接」是唯一 primary；
   *   ② 已生成链接、还没解析 → 「解析并继续」升为 primary；
   *   ③ 已解析、还没授权链接 → 「生成授权链接」primary；
   *   ④ 已有授权链接 → 「完成登录」primary。
   */
  const discoverTone = !hasDiscovery && !discovered && !hasAuth ? "primary" : "ghost";
  const parseTone = hasDiscovery && !discovered && !hasAuth ? "primary" : "ghost";
  const authorizeTone = discovered && !hasAuth ? "primary" : "ghost";
  const completeTone = hasAuth ? "primary" : "ghost";
  return loginCardShell({
    title: `${name} · 授权登录`,
    desc: "在浏览器完成一次 AWS 登录，把两条 127.0.0.1 链接依次粘回来",
    kind: "login",
    attrs: `data-aq-card`,
    body: `${stepList(["获取发现链接", "生成授权链接", "粘贴回调完成"], step)}

      <div class="auth-step-row">
        ${hasDiscovery
          ? `<div class="auth-url-row auth-url-row--inline">
              <code class="auth-url" title="${esc(flow.discoveryUrl)}">${esc(flow.discoveryUrl)}</code>
              ${aBtn("重新获取", "login-start", { anchor: "aq-discover", provider, step: "discover", tone: "ghost" })}
            </div>`
          : aBtn("① 获取官方发现链接", "login-start", { anchor: "aq-discover", provider, step: "discover", tone: discoverTone })}
      </div>
      <div class="auth-step-row">
        ${aInput({ id: `aq-discovery-${provider}`, anchor: "aq-discovery-callback", label: "发现回调链接", placeholder: `http://127.0.0.1:${port}/…?tenant_url=…（登录后浏览器跳到的那条）`, type: "url", provider })}
        ${aBtn("解析并继续", "discovery-submit", { anchor: "aq-discovery-submit", provider, tone: parseTone })}
      </div>
      ${discovered
        ? `<p class="muted tiny" data-aq-discovered>已识别：${esc(flow.discoveryHint || "")}</p>`
        : ""}

      <div class="auth-step-row${discovered ? "" : " is-pending"}">
        ${hasAuth
          ? `<div class="auth-url-row auth-url-row--inline">
              <code class="auth-url" title="${esc(flow.authUrl)}">${esc(flow.authUrl)}</code>
              ${aBtn("重新生成", "login-start", { anchor: "aq-start", provider, step: "authorize", tone: "ghost" })}
            </div>`
          : aBtn("② 生成授权链接", "login-start", { anchor: "aq-start", provider, step: "authorize", tone: authorizeTone, extra: discovered ? "" : "disabled aria-disabled=\"true\"" })}
      </div>
      <div class="auth-step-row${hasAuth ? "" : " is-pending"}">
        ${aInput({ id: `aq-callback-${provider}`, anchor: "aq-callback", label: "授权回调链接", placeholder: `http://127.0.0.1:${port}/oauth/callback?code=…&state=…`, type: "url", provider })}
        ${aBtn("③ 完成登录", "login-complete", { anchor: "aq-complete", provider, tone: completeTone, extra: hasAuth ? "" : "disabled aria-disabled=\"true\"" })}
      </div>
      ${aStatus({ anchor: "aq-status" })}
      ${hintBox({ lines: [
        ["两步都会跳到 ", { code: `127.0.0.1:${port}` }, "（", { b: "页面打不开是正常的" }, "），复制那时地址栏里的整条链接"],
        ["授权链接一次有效；若 AWS 提示 session expired，请点「重新生成」并在新标签页重新登录"],
        ["对话是 WebSocket 长连接：出网只支持直连或 ", { b: "SOCKS5" }, " 中继（绑 HTTP 中继会明确报错）"],
        ["额度查询走普通 HTTP，但每账号 tenant 域名含随机 cell 段、不在中继白名单里：绑 HTTP 中继时额度也会查不到（400 invalid target）——建议用 SOCKS5 中继或直连"],
      ]})}

      <details class="auth-json-import" data-aq-json ${jsonOpen ? "open" : ""}>
        <summary>导入 quick2api 账号 JSON</summary>
        <p class="muted tiny">支持单账号对象、账号数组，或完整 accounts.json（形如 {"accounts":[…]}）。client_secret 会加密后保存。</p>
        <textarea class="textarea" id="aq-json-${provider}" data-aq-json-input rows="5" placeholder='{"tenant_url":"https://…","access_token":"…","refresh_token":"…","client_id":"…","client_secret":"…"}'></textarea>
        <div class="auth-step-row">
          ${aBtn("导入", "json-import", { anchor: "aq-json-import", provider, tone: "ghost" })}
        </div>
      </details>`,
  });
}

/**
 * ⑭ officeace：授权链接 + 粘贴回调链接（登录修复批 L5）
 *
 * ── 修的线上缺陷（run-officeace-1.png 实拍）
 *   ① 点「发起登录」后卡里同时出现内层组件的「打开 / 用这条链接完成登录 / 取消」
 *      和外层通用卡的「发起登录 / 用这条链接完成登录 / 取消」—— 同名动作各有 2 个；
 *   ② 刚点完就红字「云端返回里没有授权码…」。
 *
 *   实际上自动回调在上游侧是坏的（gateway/officeace-login.js:189-232 有线上实测
 *   记录：云端 /auth/callback 自己 500，码没进 state 表，轮询必然 404）。
 *   **粘贴链接才是主路径**，而且它是通的。
 *
 * ── 现在
 *   · 每个动作只保留一个入口，全部由本卡输出（组件只负责状态文本与 slot 重绘，
 *     不再自己渲染按钮 —— 见 components/officeace-login.js）；
 *   · 明确写成两步：① 打开授权页登录 → ② 把跳转后地址栏的整条链接粘到这里 → 完成；
 *   · 「云端自动回调不可用」降为一句灰色说明（muted tiny），初始态不出现红色报错；
 *   · 轮询拿到授权码自动完成的路径保留（后端 officeAcePollHandler → importOfficeAceAccount）。
 */
function buildOfficeAceV2({ provider, flow = {} }) {
  const name = displayName(provider);
  const active = Boolean(flow.authUrl);
  const authUrl = String(flow.authUrl || "");
  return loginCardShell({
    title: `${name} · 授权登录`,
    desc: "打开授权页登录华为云，然后把跳转后地址栏的整条链接粘回来完成",
    kind: "login",
    attrs: `data-oa-card`,
    body: `${active
      ? `<ol class="step-list" aria-label="登录步骤">
          <li class="step-list__item is-done"><span class="step-list__idx">1</span><span class="step-list__text">在授权页完成登录</span></li>
          <li class="step-list__item is-current"><span class="step-list__idx">2</span><span class="step-list__text">粘贴跳转后的整条链接</span></li>
        </ol>
        <div class="auth-url-row auth-url-row--inline">
          <code class="auth-url" title="${esc(authUrl)}">${esc(authUrl)}</code>
          ${aBtn("打开授权页", "login-start", { anchor: "oa-open", provider, tone: "ghost" })}
        </div>`
      : `<p class="muted tiny">第 1 步：点下方「发起登录」打开华为云授权页并完成登录。</p>`}
      ${aBox({
        anchor: "oa-slot", provider, cls: "auth-slot",
        inner: `${aInput({
          id: `oa-callback-${provider}`,
          anchor: "oa-callback",
          label: "第 2 步：回调链接（含 code= 与 state=）",
          placeholder: "https://agentarts…/v1/claw/auth/callback?code=…&state=…",
          type: "url",
          provider,
        })}
        ${aStatus({
          anchor: "oa-status",
          text: String(flow.message || ""),
          tone: flow.status === "failed" ? "danger" : flow.status === "success" ? "success" : "pending",
        })}`,
      })}
      <p class="muted tiny" data-oa-auto-note>云端自动回调在上游侧不可用，请以粘贴链接为准（网关拿到链接后会自己换凭据）。</p>`,
    // 动作唯一化：发起 / 完成 / 取消各一个，都只在本卡出现。
    // 已发起时「打开授权页」在正文里（指向那条链接），底部不再重复一个「重新发起」——
    // 否则同一个动作（login-start）会在底部和正文各出现一次（线上正是这么重复的）。
    actions: `${active
      ? ""
      : aBtn("发起登录", ACT_LOGIN_START, { anchor: "oa-start", provider })}
      ${aBtn("用这条链接完成登录", "login-complete", { anchor: "oa-complete", provider, tone: active ? "primary" : "ghost" })}
      ${aBtn("取消", "cancel", { anchor: "oa-cancel", provider, tone: "ghost" })}`,
  });
}

/** ⑮ orcaterm：邮箱密码 + 微信/企业微信扫码 + 模式 tab（旧组件 9 项） */
/** ⑯ loomy：密码 / 短信 / 微信扫码 三模式（沿用旧 accounts 页的三模式登录交互，旧实现已随 C3 删除） */
function buildLoomy({ provider, flow = {} }) {
  const name = displayName(provider);
  const mode = flow.mode || "password";
  const modes = [
    { id: "password", label: "手机号密码" },
    { id: "sms", label: "短信验证码" },
    { id: "wechat", label: "微信扫码" },
  ];
  const tabs = `<div class="mode-strip" role="tablist">
  ${modes.map((m) => `<button type="button" class="chip${m.id === mode ? " is-on" : ""}"
    role="tab" aria-selected="${m.id === mode ? "true" : "false"}"
    data-act="login-mode" data-mode="${esc(m.id)}">${esc(m.label)}</button>`).join("")}
</div>`;

  const panePassword = aBox({
    anchor: "loomy-pane", anchorVal: "password", cls: "auth-pane", hidden: mode !== "password",
    inner: `${aInput({ id: "loomy-phone", label: "手机号", placeholder: "11 位手机号", inputmode: "tel", autocomplete: "username" })}
      ${aInput({ id: "loomy-password", label: "密码", placeholder: "Loomy 密码", type: "password", autocomplete: "current-password" })}`,
  });

  // ★ 短信 pane 只留输入 + 辅助动作（发送验证码）；**提交动作**去 footer（见下方 primary）。
  //   辅助动作是「本模式的第一步」，要有辨识度 → 用 ghost（卡内 ghost 已带边框，见 app.css），
  //   不再与提交动作抢 primary。文案随 flow.sent 在「发送 / 重新发送」之间切换。
  const smsSent = flow.sent === true;
  const paneSms = aBox({
    anchor: "loomy-pane", anchorVal: "sms", cls: "auth-pane", hidden: mode !== "sms",
    inner: `${aInput({ id: "loomy-sms-phone", label: "手机号", placeholder: "11 位手机号", inputmode: "tel", autocomplete: "username" })}
      ${aBtn(smsSent ? "重新发送验证码" : "发送验证码", "sms-send", { provider, tone: "ghost" })}
      ${aInput({ id: "loomy-sms-code", label: "验证码", placeholder: "6 位验证码", inputmode: "numeric", autocomplete: "one-time-code" })}`,
  });

  const paneWechat = aBox({
    anchor: "loomy-pane", anchorVal: "wechat", cls: "auth-pane", hidden: mode !== "wechat",
    inner: `${aQr({ anchorWrap: "loomy-qr-wrap", anchorImg: "loomy-qr", src: flow.qrUrl || "", hint: "扫码后在微信里确认登录" })}`,
  });

  const status = aStatus({ anchor: "loomy-status", text: flow.message || "", tone: flow.status === "failed" ? "danger" : "pending" });

  /**
   * ★ footer：按当前 mode 放该模式的**主动作**（2026-11-14 打磨 item ①）
   *
   * 为什么要搬：这张卡的按钮原先散在三个 pane 里，于是**没有 footer**；
   * 而并排的导入卡（以及其他所有登录卡：oauth / device-code / paste-oauth / officeace…）
   * 都在 footer 里放主动作。同一个弹层里左右两张卡「一个底部有操作条、一个没有」，
   * 解剖不一致，并排看就是「怪」。
   *
   * 搬动前提（已逐条核对）：
   *   ① 流程函数按 `data-act` + `.auth-modal` 包裹层上的 `data-provider` 取作用域，
   *      不依赖按钮在哪个 pane → 搬到 footer 照样命中；
   *   ② 这三个按钮本来就没有旧锚点属性（只有 data-act / data-provider / data-step / data-mode），
   *      所以不存在「旧组件按锚点找不到按钮」的风险；
   *   ③ 主按钮唯一性：一个 mode 只放一个 primary，body 里只剩 ghost 辅助动作。
   */
  const footerAction = mode === "sms"
    ? primaryBtn("验证并登录", "sms-submit", `data-provider="${provider}" data-step="sms-verify" data-mode="sms"`)
    : mode === "wechat"
      ? primaryBtn("获取微信二维码", "wechat-start", `data-provider="${provider}" data-mode="wechat"`)
      : primaryBtn("登录 Loomy", ACT_LOGIN_START, `data-provider="${provider}" data-step="password" data-mode="password"`);

  return loginCardShell({
    title: `${name} · 登录`,
    desc: "手机号密码 / 短信验证码 / 微信扫码",
    kind: "login",
    attrs: `data-loomy-card`,
    body: `${tabs}
      ${panePassword}
      ${paneSms}
      ${paneWechat}
      ${status}
      ${hintBox({ lines: ["扫码后若提示未绑定手机号，按提示补一步绑定即可", "登录态由网关保存，无需重复登录"] })}`,
    actions: footerAction,
  });
}

function buildOrcaterm({ provider, flow = {} }) {
  const name = displayName(provider);
  const mode = flow.mode || "email";
  const tabs = `<div class="mode-strip" role="tablist">
  ${[{ id: "email", label: "邮箱密码" }, { id: "wechat", label: "微信扫码" }, { id: "wework", label: "企业微信" }].map((m) => `<button type="button" class="chip${m.id === mode ? " is-on" : ""}"
    role="tab" aria-selected="${m.id === mode ? "true" : "false"}"
    data-act="login-mode" data-mode="${esc(m.id)}" data-orca-tab="${esc(m.id)}">${esc(m.label)}</button>`).join("")}
</div>`;

  /**
   * ★ footer：按 mode 放主动作（与 loomy / monkeycode 同一套路，2026-11-14 打磨 item ①）
   * 这张卡原先**完全没有 footer**（三个 pane 各带自己的 primary），与并排的导入卡解剖不一致。
   *
   * 锚点必须随按钮搬 —— 这三个都是 orcaterm-login.js 在跑的流程真读的：
   *   orca-email-submit        ← orcaterm-login.js::submitOrcatermEmail 邮箱登录期间禁用/恢复
   *   orca-qr-start="wechat"   ← orcaterm-login.js::startOrcatermQr 扫码期间禁用/恢复（**按值取**）
   *   orca-qr-start="wework"   ← 同上
   * 查找都发生在各自模式内，footer 在对应模式下恰好携带对应锚点 → 不会落空。
   *
   * ★ 留在 pane 内不动的是「内容」而非「动作」：
   *   data-orca-qr-wrap / data-orca-qr / data-orca-qr-status（三者都按值取 wechat|wework）
   *   以及邮箱流程读的 data-orca-email / data-orca-password / data-orca-email-status。
   *
   * ★ 2026-11-25：改为**三个按钮全渲染**、非当前 mode 的带 hidden，每个按钮带
   *   data-orca-foot 模式标记。原因：wire 的 login-mode 分支只做轻量切换（pane 的
   *   hidden + tab 高亮），不重渲染卡片 —— 旧写法只渲染当前 mode 的按钮，于是点
   *   「微信扫码」后底部还是邮箱模式的「登录」，二维码按钮永远不出现。
   */
  const foot = (id) => `data-orca-foot="${id}"${id === mode ? "" : " hidden"}`;
  const footerActions = [
    aBtn("获取微信二维码", "qr-start", { anchor: "orca-qr-start", anchorVal: "wechat", mode: "wechat", extra: foot("wechat") }),
    aBtn("获取企业微信二维码", "qr-start", { anchor: "orca-qr-start", anchorVal: "wework", mode: "wework", extra: foot("wework") }),
    aBtn("登录", ACT_LOGIN_START, { anchor: "orca-email-submit", provider, step: "email-login", mode: "email", extra: foot("email") }),
  ].join("");

  return loginCardShell({
    title: `${name} · 登录`,
    desc: "邮箱密码 / 微信扫码 / 企业微信扫码",
    kind: "login",
    attrs: `data-orca-card`,
    body: `${tabs}
      ${aBox({
        anchor: "orca-pane", anchorVal: "email", cls: "auth-pane", hidden: mode !== "email",
        inner: `${aInput({ id: `orca-email-${provider}`, anchor: "orca-email", label: "邮箱", placeholder: "you@example.com", type: "email", provider })}
          ${aInput({ id: `orca-password-${provider}`, anchor: "orca-password", label: "密码", placeholder: "账号密码", type: "password", provider })}
          ${aStatus({ anchor: "orca-email-status" })}`,
      })}
      ${aBox({
        anchor: "orca-pane", anchorVal: "wechat", cls: "auth-pane", hidden: mode !== "wechat",
        inner: `${aQr({ anchorWrap: "orca-qr-wrap", anchorWrapVal: "wechat", anchorImg: "orca-qr", anchorImgVal: "wechat", hint: "扫码后在手机上确认" })}
          ${aStatus({ anchor: "orca-qr-status", anchorVal: "wechat" })}`,
      })}
      ${aBox({
        anchor: "orca-pane", anchorVal: "wework", cls: "auth-pane", hidden: mode !== "wework",
        inner: `${aQr({ anchorWrap: "orca-qr-wrap", anchorWrapVal: "wework", anchorImg: "orca-qr", anchorImgVal: "wework", hint: "扫码后在手机上确认" })}
          ${aStatus({ anchor: "orca-qr-status", anchorVal: "wework" })}`,
      })}
      ${hintBox({ lines: ["JWT 约 2 小时，网关会自动续期", "腾讯云已下线手机号验证码登录，故不提供该入口"] })}`,
    actions: footerActions,
  });
}

// ════════════════════════════════════════════════════════════
// 带「旧锚点」的 primitives（C2b-2）
// ════════════════════════════════════════════════════════════
// 为什么需要 data-auth-anchor
//   旧组件的流程函数读 [data-mc-email] / [data-ta-phone] / [data-acl-status] 这类
//   固定 data-*。新卡的视觉是新设计语言，但 DOM 契约必须能被旧选择器找到。
//   两种做法：
//     a) 每条旧选择器手工映射到新 id（38 条硬编码，易漏、易错配）
//     b) 用统一的 data-auth-anchor 承载旧锚点，映射表一条通配规则覆盖全部
//   选 b —— 锚点是「数据」，映射是「一条规则」，不会漏。
//
// 为什么同时带 data-auth-provider
//   防止「多张卡同时在 DOM 里」时查到别的卡（Lead 提的风险）。

function aInput({ id, anchor, anchorVal, label, placeholder = "", type = "text", value = "", autocomplete = "", inputmode = "", provider = "" }) {
  const a = anchor ? (anchorVal !== undefined ? `data-${anchor}="${esc(anchorVal)}"` : `data-${anchor}`) : "";
  return inputRow({ id, label, placeholder, type, value, autocomplete, inputmode })
    .replace('<input class="input', `<input ${a} class="input`);
}

function aBtn(text, act, opts = {}) {
  const { anchor = "", anchorVal, provider = "", step = "", mode = "", extra = "", tone = "primary" } = opts;
  const a = anchor ? (anchorVal !== undefined ? `data-${anchor}="${esc(anchorVal)}"` : `data-${anchor}`) : "";
  const st = step ? `data-step="${esc(step)}"` : "";
  const md = mode ? `data-mode="${esc(mode)}"` : "";
  const pr = provider ? `data-provider="${esc(provider)}"` : "";
  const cls = tone === "primary" ? "btn btn--lg btn--primary" : "btn btn--md btn--ghost";
  return `<button type="button" class="${cls} auth-action" data-act="${esc(act)}" ${a} ${st} ${md} ${pr} ${extra}>${esc(text)}</button>`;
}

/** 状态行（带字面旧 data-*）：旧组件靠它写文本 + 改 className */
function aStatus({ anchor, anchorVal, text = "", tone = "pending" }) {
  const a = anchorVal !== undefined ? `data-${anchor}="${esc(anchorVal)}"` : `data-${anchor}`;
  if (!text) {
    return `<p class="status-line status-line--${esc(tone)}" ${a} role="status" hidden><span class="status-line__dot" aria-hidden="true"></span></p>`;
  }
  return `<p class="status-line status-line--${esc(tone)}" ${a} role="status"><span class="status-line__dot" aria-hidden="true"></span>${esc(text)}</p>`;
}

/** 容器（pane / slot / 卡根），带字面旧 data-* */
function aBox({ anchor, anchorVal, inner = "", cls = "", hidden = false, attrs = "" }) {
  const a = anchorVal !== undefined ? `data-${anchor}="${esc(anchorVal)}"` : `data-${anchor}`;
  return `<div class="${cls}" ${a} ${hidden ? "hidden" : ""} ${attrs}>${inner}</div>`;
}

/** 下拉，带字面旧 data-* */
function aSelect({ id, anchor, anchorVal, options }) {
  const a = anchorVal !== undefined ? `data-${anchor}="${esc(anchorVal)}"` : `data-${anchor}`;
  return `<select class="select" id="${esc(id)}" ${a}>${options}</select>`;
}

/** 二维码框（wrap + img 两块，旧组件分别查） */
function aQr({ anchorWrap, anchorWrapVal, anchorImg, anchorImgVal, src = "", hint = "" }) {
  const aw = anchorWrapVal !== undefined ? `data-${anchorWrap}="${esc(anchorWrapVal)}"` : `data-${anchorWrap}`;
  const ai = anchorImgVal !== undefined ? `data-${anchorImg}="${esc(anchorImgVal)}"` : `data-${anchorImg}`;
  return `<div class="qr-frame">
  <div class="qr-frame__box" ${aw}${src ? "" : " hidden"}>
    <img class="qr-frame__img" ${ai} ${src ? `src="${esc(src)}"` : ""} alt="登录二维码">
  </div>
  ${hint ? `<p class="tiny muted" style="margin-top:var(--space-1)">${esc(hint)}</p>` : ""}
</div>`;
}

/** 卡根标记：旧组件用它判「卡是否存在」（hidden 不影响 querySelector） */
function aCardRoot(anchor, anchorVal) {
  const a = anchorVal !== undefined ? `data-${anchor}="${esc(anchorVal)}"` : `data-${anchor}`;
  return `<div ${a} hidden></div>`;
}

// ════════════════════════════════════════════════════════════
// 32 个需要登录卡的 provider → 构造器映射
// ════════════════════════════════════════════════════════════

const KIND_BY_PROVIDER = {
  lobsterai: "lobsterai",
  capy: "capy",
  // ★ 2026-11-24：Amazon Quick 三段式粘贴 PKCE（发现 → 授权 → 回调）
  amazonquick: "amazonquick",
  // ① OAuth 跳转 + 粘贴回调
  "codebuddy-cn": "oauth", "codebuddy-intl": "oauth",
  "codex": "oauth", "claude": "oauth", "devin": "oauth",
  // ★ grok / kimicode / muse 是 **设备码** 渠道（server/api/remote-login.js 的
  //   CPA_DEVICE_PROVIDERS），后端 /cpa/complete 明确拒绝它们。
  //   原来映射成 "oauth"（粘贴回调卡），卡上的「用回调链接完成」不仅没落点，
  //   连语义都不对 —— 它们根本不产生回调链接，只产生设备码 + 授权页。
  //   改用 device-code 卡：设备码 + 「打开授权页」+ 服务端后台轮询结果。
  //   （审计 P2-5，选「并入正确的卡式样」方案：这三家没有粘贴式端点可接。）
  "grok": "device-code", "kimicode": "device-code", "muse": "device-code",
  // ② 设备码
  "cline-free": "device-code", "cline-pass": "device-code",
  // ③ 扫码轮询
  "orcaterm": "orcaterm",
  // ★ 小浣熊不是扫码渠道：gateway/xiaohuanxiong.js::startXiaohuanxiongLogin 返回的是
  //   `{ flowId, authUrl, mode: "loopback" }` —— 浏览器授权 + 本机回环回调，
  //   全程不产生二维码。原来映射成 qr-poll，卡上显示「生成二维码」，
  //   用户点下去拿到的是一个授权链接（无码可扫）→ 正是「你叫人生成什么二维码」的来源。
  //   改走 oauth 的服务端轮询式卡（打开授权页 → 等待网关入池），见 SERVER_POLLED_OAUTH。
  "xiaohuanxiong": "oauth",
  // minimax 走设备码/浏览器登录（/api/accounts/minimax/start 与 /minimax/web/start），
  // 同样不是扫码 → 不放在 qr-poll 里，见下方注释与 device-code 映射。
  "minimax": "device-code",
  // 豆包工作模式：扫码（Passport get_qrcode）+ 粘贴 Cookie 双方式。
  // 扫码走 qr-poll 卡（二维码 + 生成/刷新），Cookie 那条由弹层的「导入卡」
  // 承担 —— authModalHtml 对非 API_KEY_ONLY 渠道会自动补一张 fallback import 卡，
  // 两者并排就是「扫码 或 粘贴 Cookie」两种加号方式（详见 auth-modal.js 的说明）。
  "doubao-work": "qr-poll",
  // kimiwork 走专用双模式卡（扫码 + 短信），不再借用 qr-poll：
  //   qr-poll 只有扫码，短信链路的 sms-send / sms-submit 锚点在卡里没有落脚点。
  "kimiwork": "kimiwork",
  // ④ 短信验证
  "autoclaw-cn": "sms-otp", "autoclaw-global": "autoclaw",
  "monkeycode": "monkeycode", "monkeycode-intl": "monkeycode-intl",
  "teleagent": "teleagent",
  // ⑤ 粘贴式 OAuth
  "accio": "paste-oauth", "accio-cn": "paste-oauth",
  "codearts": "paste-oauth", "antigravity": "paste-oauth",
  // ⑥ OfficeAce（V2 补 slot 容器）
  "officeace": "officeace-v2",
  // ⑦ 多模式
  "loomy": "loomy",
  // ⑧ 平台二选一
  "zcode-bigmodel": "platform", "zcode-zai": "platform",
  "qoder-cn": "platform", "qoder-intl": "platform",
  qwenwork: "qwenwork",
  "trae": "platform", "trae-intl": "platform",
  "catpaw": "platform",
  // 登录修复批 L6：dumate 走专用卡（服务器浏览器 + 粘贴 Cookie 切换 + 关闭窗口）
  "dumate": "dumate",
  // 登录修复批 L4：kuku 改用百度扫码卡（platform 卡没有二维码槽位，点了没码可扫）
  "kuku": "baidu",
  "museweb": "platform",
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）—— 打开授权链接 + 服务端轮询，
  //   无设备码/用户码（不要显示用户码占位）。
  "stepcode-cn": "stepcode",
  "stepcode-intl": "stepcode",
};

const BUILDERS = {
  oauth: buildOAuth,
  loomy: buildLoomy,
  "device-code": buildDeviceCode,
  "qr-poll": buildQrPoll,
  "sms-otp": buildSmsOtp,
  "paste-oauth": buildPasteOAuth,
  "officeace-v2": buildOfficeAceV2,
  // 登录修复批 L4：kuku 走百度扫码卡（原先 platform 那套没有二维码槽位）
  baidu: buildBaiduLogin,
  dumate: buildDumate,
  platform: buildPlatformChoice,
  qwenwork: buildQwenwork,
  generic: buildGeneric,
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）浏览器授权卡
  stepcode: buildStepcode,
  // C2b-2：6 个专用 builder（元素齐 + 带旧锚点）
  monkeycode: buildMonkeycode,
  "monkeycode-intl": buildMonkeycodeIntl,
  teleagent: buildTeleagent,
  autoclaw: buildAutoclaw,
  lobsterai: buildLobsterai,
  capy: buildCapy,
  amazonquick: buildAmazonquick,
  orcaterm: buildOrcaterm,
  kimiwork: buildKimiwork,
};

/**
 * 取某 provider 的登录卡 HTML。
 *
 * ★ 关键：查不到构造器时走 buildGeneric（一张通用卡），
 *   **不返回空字符串** —— 旧代码 `return ""` 把「漏实现」伪装成「该 provider 没登录流程」。
 */
export function loginCardFor(provider, flow = {}) {
  if (CUSTOM_FAMILIES.has(provider)) return "";
  // ★ 2026-11-22：免密钥渠道不显示登录卡（它们不需要任何用户操作）。
  //
  // ⚠️ 这里刻意**不**写成 `if (!needsLoginCard(provider)) return "";` ——
  //   needsLoginCard 对「完全未知的 provider」返回 false（因为 !providerMeta），
  //   套上去会把「未知渠道」也判成无卡，而本函数的约定是**查不到构造器就走
  //   buildGeneric 兜底、不返回空**（见上方注释：return "" 会把「漏实现」
  //   伪装成「该 provider 没登录流程」）。实测这条改动直接让 4 个测试红。
  //   所以只显式排除已知的「无需操作」类别，未知渠道继续走 generic。
  if (KEYLESS_PROVIDERS.has(provider)) return "";
  if (API_KEY_ONLY.has(provider)) return "";   // 由 importCard 负责
  const kind = KIND_BY_PROVIDER[provider] || "generic";
  const builder = BUILDERS[kind] || buildGeneric;
  let html;
  // ★ autoclaw-cn 的流程函数按旧锚点取值（sendAutoclawSms 查 [data-acl-phone]）
  if (provider === "autoclaw-cn") {
    html = buildSmsOtp({ provider, flow, phoneAnchor: "acl-phone", codeAnchor: "acl-code", statusAnchor: "acl-status" });
  // museweb 是邮箱验证码（不是手机）：复用 sms-otp 卡形态，但换 id / label / type
  // 流程函数读 #museweb-email / #museweb-code（旧实现的选择器）
  } else if (provider === "museweb") {
    html = buildSmsOtp({
      provider, flow,
      phoneId: "museweb-email", codeId: "museweb-code",
      phoneLabel: "邮箱", phoneType: "email", placeholder: "you@example.com",
    });
  } else {
    html = builder({ provider, flow });
  }
  return withCardLogo(html, provider);
}

/**
 * 给登录卡头部补渠道 logo。
 *
 * ★ 为什么在出口做后处理、而不是逐个构造器传参：
 *   这里挂着 20+ 个构造器（buildOAuth / buildSmsOtp / buildLoomy / buildOrcaterm…），
 *   挨个加参数既容易漏、也会让后面的新增构造器忘加。出口统一替换
 *   `<header class="card__head">` 一处即可全卡生效，且对返回 "" 的 provider 天然无副作用。
 */
function withCardLogo(html, provider) {
  if (!html) return html;
  const logo = channelLogo(providerMeta(provider)?.family || provider, 26);
  // ★ 用函数替换而不是字符串：String.replace 的替换串里 `$&` / `$'` / `$1`
  //   是特殊序列，logo 的 HTML 一旦带 `$` 就会被当成捕获引用解析错。
  return html.replace(
    '<header class="card__head">',
    () => `<header class="card__head card__head--with-logo">${logo}`,
  );
}

/** 该 provider 是否走 generic（用于验收：generic 也应该能渲染，不是漏实现） */
export function cardKindOf(provider) {
  if (CUSTOM_FAMILIES.has(provider)) return "custom";
  if (KEYLESS_PROVIDERS.has(provider)) return "keyless";
  if (API_KEY_ONLY.has(provider)) return "import";
  return KIND_BY_PROVIDER[provider] || "generic";
}

/** 供测试/验收用：所有需要登录卡的 provider 都能渲染出非空 HTML */
export function allLoginProviders() {
  const out = [];
  for (const [fam, cfg] of Object.entries(FAMILIES)) {
    if (cfg.custom) continue;
    for (const ch of cfg.channels) {
      // ★ 走 needsLoginCard 单一判据（同 loginCardFor），免除免密钥渠道
      if (!needsLoginCard(ch.provider)) continue;
      out.push(ch.provider);
    }
  }
  return out;
}
