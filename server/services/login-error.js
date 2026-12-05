import { getRelay } from "../../store/relays-store.js";
import { loginNetworkErrorText, hostNameOf, logLoginFailure } from "../../gateway/login-error-text.js";
import { logWarn } from "../../gateway/logbuf.js";

/**
 * 登录接口失败文案的「统一出口」（登录修复批 L1 第 3 条；审查 P0-1 补齐日志）。
 *
 * ── 为什么放在服务端
 *   前端不知道这次请求到底走没走中继、也不知道中继叫什么名字；这些信息只在
 *   handler 的请求体（relayId）与 store 里。前端自己猜文案必然猜错（选没选中继
 *   决定了两句完全不同的修法）。所以映射在这里做，前端只显示后端给的那一句。
 *
 * ── 原始文案去哪了
 *   写进日志（本文件的 `describeLoginFailure` 内部调用 gateway/login-error-text.js 的
 *   `logLoginFailure`；`loginFailure` 只是它的返回体包装）。每条包含：渠道、失败阶段、
 *   出口（中继名 / 直连）、目标 host、errno / code、HTTP 状态、脱敏后的消息前 400 字。
 *   脱敏规则见 `sanitizeErrorForLog`：整页 HTML 只留 `<title>`；URL 查询串、
 *   `code=` / `state=` / `token` / `cookie` 等（`=` 与 JSON 冒号两种写法）一律抹掉。
 *   用户可见的仍然只有 `describeLoginFailure` 给出的那一句人话。
 */

/** 从抛出的错误里尽力取上游 HTTP 状态（很多抛错处把状态写进了 message）。 */
export function statusFromError(error) {
  if (typeof error?.status === "number") return error.status;
  const m = /HTTP\s+(\d{3})/.exec(String(error?.message || error || ""));
  return m ? Number(m[1]) : null;
}

/** relayId → 中继显示名（找不到 / 空 → 空串，表示直连）。 */
export async function relayNameOf(relayId) {
  const id = String(relayId || "").trim();
  if (!id) return "";
  try {
    const relay = await getRelay(id);
    return relay?.name || relay?.id || "";
  } catch {
    return "";
  }
}

/**
 * 各渠道登录时真正会连的上游 host（用于「连不到 <host>」这句话里的 <host>）。
 * 只覆盖登录换票 / 设备码那一跳；取不到就退回「上游」。
 */
export const LOGIN_ENDPOINT_HOSTS = {
  codex: "auth.openai.com",
  claude: "platform.claude.com",
  grok: "auth.x.ai",
  kimicode: "auth.kimi.com",
  muse: "auth.meta.com",
  devin: "api.devin.ai",
  accio: "phoenix-gw.alibaba.com",
  "accio-cn": "phoenix-gw.alibaba.com",
  codearts: "sts.cn-north-4.myhuaweicloud.com",
  antigravity: "oauth2.googleapis.com",
  officeace: "sts.cn-north-4.myhuaweicloud.com",
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）。国内版/国际版登录与会话刷新都打
  //   各自站点的开放平台域，失败文案要说得出「连不到 platform.stepfun.com/.ai」。
  "stepcode-cn": "platform.stepfun.com",
  "stepcode-intl": "platform.stepfun.ai",
};

/** 取某渠道登录端点的 host（未知渠道 → 空串）。 */
export function loginHostOf(provider) {
  return LOGIN_ENDPOINT_HOSTS[String(provider || "").trim()] || "";
}

/**
 * 把登录接口的失败翻译成人话，**并落一条脱敏日志**。
 *
 * @param {unknown} error
 * @param {object} [opts]
 * @param {string} [opts.url]      这次请求的目标（取 host 用）
 * @param {string} [opts.relayId]  本次登录选中的中继（空 = 直连）
 * @param {string} [opts.host]     已知目标 host 时可直接给（优先于 url）
 * @param {string} [opts.provider] 渠道 id（写进日志）
 * @param {string} [opts.stage]    失败阶段（start / complete / poll，写进日志）
 * @param {string} [opts.scope]    日志来源（默认 "login"）
 * @param {(source:string,message:string)=>void} [opts.logger] 注入 logger（测试用）
 * @returns {Promise<string>}
 */
export async function describeLoginFailure(
  error,
  { url = "", relayId = "", host = "", provider = "", stage = "", scope = "login", logger = logWarn } = {},
) {
  const target = host || hostNameOf(url);
  const relayName = await relayNameOf(relayId);
  const status = statusFromError(error);
  // 上游报文通常已拼进 message（cpa-login / device code 的抛错处这么写的），
  // 用它判定 403+HTML；不整页回显（loginNetworkErrorText 只输出固定一句）。
  const body = String(error?.message || "");
  const text = loginNetworkErrorText({ host: target, relayName, status, body, error });
  // ★ 审查 P0-1：原始错误必须留下排障痕迹（脱敏后），否则线上只剩一句人话。
  logLoginFailure({ scope, provider, stage, host: target, relayName, error, status, logger });
  return text;
}

/**
 * 生成 handler 的错误返回体（与各 api 文件里的 err() 形状一致）。
 * 只给「登录类」接口用 —— 其它接口的失败语义不同，不要套用。
 *
 * 内部走 describeLoginFailure，因此**调用它就会落一条脱敏日志**；
 * 四个 start/complete 失败入口都走这里，不需要各自再写一遍 logWarn。
 */
export async function loginFailure(
  error,
  { code = "login_failed", status = 502, url = "", relayId = "", host = "", provider = "", stage = "", logger = logWarn } = {},
) {
  const message = await describeLoginFailure(error, { url, relayId, host, provider, stage, logger });
  return { status, body: { ok: false, error: { code, message } } };
}
