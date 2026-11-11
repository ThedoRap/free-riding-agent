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
import { FAMILIES, API_KEY_ONLY, CUSTOM_FAMILIES, providerMeta } from "../data/channels.js";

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

/** ① OAuth 跳转 + 粘贴回调（codex / claude / devin / grok / kimicode / muse…） */
function buildOAuth({ provider, flow = {} }) {
  const name = displayName(provider);
  return loginCardShell({
    title: `${name} · 授权登录`,
    desc: "在浏览器完成授权后，把回调链接粘回来",
    kind: "login",
    body: `${stepList(["打开授权页", "完成授权", "粘贴回调链接"], flow.step ?? 0)}
      ${inputRow({
        id: `oauth-callback-${provider}`,
        label: "回调链接",
        placeholder: "粘贴浏览器地址栏里的完整链接",
        autocomplete: "off",
      })}
      ${flow.status ? statusLine({ text: flow.status, tone: flow.tone || "pending" }) : ""}
      ${hintBox({ lines: ["授权链接一次有效，过期请重新获取", "回调链接包含授权码，请勿分享"] })}`,
    actions: `${primaryBtn("打开授权页", "login-start", `data-provider="${provider}"`)}
      ${ghostBtn("用回调链接完成", "login-complete", `data-provider="${provider}"`)}`,
  });
}

/** ② 设备码（cline / 类似 RFC 8628 的流程） */
function buildDeviceCode({ provider, flow = {} }) {
  const name = displayName(provider);
  return loginCardShell({
    title: `${name} · 设备码登录`,
    desc: "不需要回调端口，服务器部署也能用",
    kind: "login",
    body: `${codeDisplay({
      label: "设备码",
      code: flow.userCode,
      copyAction: flow.userCode ? copyBtn("复制代码", "copy-device-code") : "",
    })}
      ${stepList(["获取设备码", "浏览器授权", "等待入池"], flow.step ?? 0)}
      ${flow.verificationUri ? openLink("打开授权页", flow.verificationUri) : ""}
      ${flow.status ? statusLine({ text: flow.status, tone: flow.tone || "pending" }) : ""}
      ${hintBox({ lines: ["代码 5 分钟内有效", "确认后网关自动轮询入池，无需回来点按钮"] })}`,
    actions: `${primaryBtn("获取设备码", "login-start", `data-provider="${provider}"`)}
      ${flow.userCode ? ghostBtn("取消", "login-cancel", `data-provider="${provider}"`) : ""}`,
  });
}

/** ③ 扫码 + 轮询（loomy 微信 / orcaterm / kimiwork / huawei-qr…） */
function buildQrPoll({ provider, flow = {} }) {
  const name = displayName(provider);
  return loginCardShell({
    title: `${name} · 扫码登录`,
    desc: "用手机 App 扫码确认",
    kind: "login",
    body: `${qrFrame({
      src: flow.qrUrl,
      alt: `${name} 登录二维码`,
      hint: flow.qrUrl ? "扫码后在手机上确认" : "点下方按钮生成二维码",
      refreshAction: flow.qrUrl ? ghostBtn("刷新二维码", "login-start", `data-provider="${provider}"`) : "",
    })}
      ${flow.status ? statusLine({ text: flow.status, tone: flow.tone || "pending" }) : ""}
      ${flow.needsBind ? inputRow({
        id: `bind-phone-${provider}`,
        label: "绑定手机号",
        placeholder: "13800000000",
        inputmode: "tel",
      }) : ""}`,
    actions: `${flow.qrUrl ? "" : primaryBtn("生成二维码", "login-start", `data-provider="${provider}"`)}`,
  });
}

/** ④ 短信验证码（loomy / autoclaw / kimiwork / monkeycode…） */
function buildSmsOtp({ provider, flow = {} }) {
  const name = displayName(provider);
  return loginCardShell({
    title: `${name} · 短信验证`,
    desc: "先发验证码，再填手机号与验证码",
    kind: "login",
    body: `${stepList(["填手机号", "获取验证码", "验证并登录"], flow.step ?? 0)}
      ${inputRow({
        id: `sms-phone-${provider}`,
        label: "手机号",
        placeholder: "13800000000",
        inputmode: "tel",
        autocomplete: "username",
      })}
      ${flow.sent ? inputRow({
        id: `sms-code-${provider}`,
        label: "验证码",
        placeholder: "6 位验证码",
        inputmode: "numeric",
        autocomplete: "one-time-code",
      }) : ""}
      ${flow.status ? statusLine({ text: flow.status, tone: flow.tone || "pending" }) : ""}`,
    // 「发送验证码」是该渠道登录的起点 → 带 login-start 锚点；
    // 已发送后「验证并登录」也属于 login-start（同一条路径的下一步）。
    // 具体动作类型用 data-step 区分，锚点保持统一（文案会变，锚点不会）。
    actions: `${flow.sent
      ? `${primaryBtn("验证并登录", ACT_LOGIN_START, `data-provider="${provider}" data-step="login-complete"`)}
         ${ghostBtn("重新发送", "sms-send", `data-provider="${provider}"`)}`
      : primaryBtn("发送验证码", ACT_LOGIN_START, `data-provider="${provider}" data-step="sms-send"`)}`,
  });
}

/** ⑤ 粘贴式 OAuth（accio / codearts / antigravity —— 回调指向本机） */
function buildPasteOAuth({ provider, flow = {} }) {
  const name = displayName(provider);
  return loginCardShell({
    title: `${name} · 粘贴授权码`,
    desc: "回调指向本机，需要手动粘贴 code",
    kind: "login",
    body: `${inputRow({
      id: `paste-code-${provider}`,
      label: "授权码 / 回调链接",
      placeholder: "粘贴 code 或完整回调链接",
      autocomplete: "off",
    })}
      ${flow.status ? statusLine({ text: flow.status, tone: flow.tone || "pending" }) : ""}
      ${hintBox({ lines: ["授权页在浏览器打开后会跳转到本机地址", "把地址栏内容整段粘回来即可"] })}`,
    actions: `${primaryBtn("打开授权页", "login-start", `data-provider="${provider}"`)}
      ${ghostBtn("用授权码完成", "login-complete", `data-provider="${provider}"`)}`,
  });
}

/** ⑥ OfficeAce（OAuth + URL / 卡密二选一） */
function buildOfficeAce({ provider, flow = {} }) {
  const name = displayName(provider);
  return loginCardShell({
    title: `${name} · 授权登录`,
    desc: "粘贴授权 URL 或输入卡密",
    kind: "login",
    body: `${inputRow({
      id: `oa-url-${provider}`,
      label: "授权 URL",
      placeholder: "粘贴授权完成后跳转的地址",
      autocomplete: "off",
    })}
      ${inputRow({
        id: `oa-card-${provider}`,
        label: "或卡密",
        placeholder: "输入卡密（与上方二选一）",
        autocomplete: "off",
      })}
      ${flow.status ? statusLine({ text: flow.status, tone: flow.tone || "pending" }) : ""}`,
    actions: `${primaryBtn("打开授权页", "login-start", `data-provider="${provider}"`)}
      ${ghostBtn("用 URL / 卡密完成", "login-complete", `data-provider="${provider}"`)}`,
  });
}

/** ⑦ 密码 + 短信 / 扫码 多模式（loomy 三模式、kimiwork 双模式） */
function buildMultiMode({ provider, flow = {}, modes = [] }) {
  const name = displayName(provider);
  const active = flow.mode || modes[0]?.id;
  const activeBody = modes.find((m) => m.id === active)?.body || "";
  return loginCardShell({
    title: `${name} · 选择登录方式`,
    desc: modes.map((m) => m.label).join(" / "),
    kind: "login",
    body: `${tabStrip(modes, active, "login-mode")}
      ${activeBody}
      ${flow.status ? statusLine({ text: flow.status, tone: flow.tone || "pending" }) : ""}`,
    // 多模式卡也必须有一个 login-start 锚点：
    // 模式 tab 是「切换方式」，不是「开始登录」，两者不能混用同一个锚点。
    actions: `${primaryBtn("开始登录", ACT_LOGIN_START, `data-provider="${provider}" data-mode="${active}"`)}`,
  });
}

/** ⑧ 平台二选一（zcode 的 BigModel / Z.AI，qoder 国内/国际…） */
function buildPlatformChoice({ provider, flow = {} }) {
  const name = displayName(provider);
  return loginCardShell({
    title: `${name} · 登录`,
    desc: "登录后自动发现该账号持有的全部套餐",
    kind: "login",
    body: `${inputRow({
      id: `platform-token-${provider}`,
      label: "API Key / OAuth token",
      placeholder: "粘贴 Key，或点下方按钮走 OAuth 登录",
      type: "password",
    })}
      ${flow.status ? statusLine({ text: flow.status, tone: flow.tone || "pending" }) : ""}
      ${hintBox({ lines: ["一个账号可能有多个套餐，登录后自动获取", "登录成功时会立即尝试领取一次免费套餐"] })}`,
    actions: `${primaryBtn("浏览器登录", "login-start", `data-provider="${provider}"`)}
      ${ghostBtn("导入 Key", "login-complete", `data-provider="${provider}"`)}`,
  });
}

/** ⑨ 通用兜底（不是 `return ""`，是显式的通用卡 —— 保证任何 provider 都有一张卡） */
function buildGeneric({ provider, flow = {} }) {
  const name = displayName(provider);
  return loginCardShell({
    title: `${name} · 登录`,
    desc: "按该渠道的登录方式完成授权；也可在下方直接粘贴凭据",
    kind: "login",
    body: `${inputRow({
      id: `generic-token-${provider}`,
      label: "凭据",
      placeholder: "粘贴 accessToken / session / Cookie",
      type: "password",
    })}
      ${flow.status ? statusLine({ text: flow.status, tone: flow.tone || "pending" }) : ""}`,
    actions: `${primaryBtn("开始登录", "login-start", `data-provider="${provider}"`)}
      ${ghostBtn("用凭据完成", "login-complete", `data-provider="${provider}"`)}`,
  });
}

/** 模式切换 tab（登录卡内部，不是弹层 B 的 provider tab） */
function tabStrip(items, active, actPrefix) {
  return `<div class="mode-strip" role="tablist">
  ${items.map((m) => `<button type="button" class="chip${m.id === active ? " is-on" : ""}"
    role="tab" aria-selected="${m.id === active ? "true" : "false"}"
    data-act="${esc(actPrefix)}" data-mode="${esc(m.id)}">${esc(m.label)}</button>`).join("")}
</div>`;
}

// ════════════════════════════════════════════════════════════
// 32 个需要登录卡的 provider → 构造器映射
// ════════════════════════════════════════════════════════════

const KIND_BY_PROVIDER = {
  // ① OAuth 跳转 + 粘贴回调
  "codebuddy-cn": "oauth", "codebuddy-intl": "oauth",
  "codex": "oauth", "claude": "oauth", "devin": "oauth",
  "grok": "oauth", "kimicode": "oauth", "muse": "oauth",
  // ② 设备码
  "cline-free": "device-code", "cline-pass": "device-code",
  // ③ 扫码轮询
  "orcaterm": "qr-poll", "kimiwork": "qr-poll",
  "xiaohuanxiong": "qr-poll", "minimax": "qr-poll",
  // ④ 短信验证
  "autoclaw-cn": "sms-otp", "autoclaw-global": "sms-otp",
  "monkeycode": "sms-otp", "monkeycode-intl": "sms-otp",
  "teleagent": "sms-otp",
  // ⑤ 粘贴式 OAuth
  "accio": "paste-oauth", "accio-cn": "paste-oauth",
  "codearts": "paste-oauth", "antigravity": "paste-oauth",
  // ⑥ OfficeAce
  "officeace": "officeace",
  // ⑦ 多模式
  "loomy": "multi-mode",
  // ⑧ 平台二选一
  "zcode-bigmodel": "platform", "zcode-zai": "platform",
  "qoder-cn": "platform", "qoder-intl": "platform",
  "trae": "platform", "trae-intl": "platform",
  "catpaw": "platform", "dumate": "platform", "kuku": "platform",
  "museweb": "platform",
};

const BUILDERS = {
  oauth: buildOAuth,
  "device-code": buildDeviceCode,
  "qr-poll": buildQrPoll,
  "sms-otp": buildSmsOtp,
  "paste-oauth": buildPasteOAuth,
  officeace: buildOfficeAce,
  "multi-mode": buildMultiMode,
  platform: buildPlatformChoice,
  generic: buildGeneric,
};

/**
 * 取某 provider 的登录卡 HTML。
 *
 * ★ 关键：查不到构造器时走 buildGeneric（一张通用卡），
 *   **不返回空字符串** —— 旧代码 `return ""` 把「漏实现」伪装成「该 provider 没登录流程」。
 */
export function loginCardFor(provider, flow = {}) {
  if (CUSTOM_FAMILIES.has(provider)) return "";
  if (API_KEY_ONLY.has(provider)) return "";   // 由 importCard 负责
  const kind = KIND_BY_PROVIDER[provider] || "generic";
  const builder = BUILDERS[kind] || buildGeneric;
  return builder({ provider, flow });
}

/** 该 provider 是否走 generic（用于验收：generic 也应该能渲染，不是漏实现） */
export function cardKindOf(provider) {
  if (CUSTOM_FAMILIES.has(provider)) return "custom";
  if (API_KEY_ONLY.has(provider)) return "import";
  return KIND_BY_PROVIDER[provider] || "generic";
}

/** 登录卡内需要的多模式定义（loomy / kimiwork 这类） */
export function modesFor(provider) {
  if (provider === "loomy") {
    return [
      { id: "sms", label: "短信验证码", body: buildSmsOtp({ provider: "loomy" }).match(/<div class="card__body">([\s\S]*?)<\/div>\s*<footer/)?.[1] || "" },
      { id: "password", label: "密码登录", body: "" },
      { id: "wechat", label: "微信扫码", body: "" },
    ];
  }
  if (provider === "kimiwork") {
    return [
      { id: "sms", label: "短信验证", body: "" },
      { id: "qr", label: "扫码登录", body: "" },
    ];
  }
  return [];
}

/** 供测试/验收用：所有需要登录卡的 provider 都能渲染出非空 HTML */
export function allLoginProviders() {
  const out = [];
  for (const [fam, cfg] of Object.entries(FAMILIES)) {
    if (cfg.custom) continue;
    for (const ch of cfg.channels) {
      if (API_KEY_ONLY.has(ch.provider)) continue;
      out.push(ch.provider);
    }
  }
  return out;
}
