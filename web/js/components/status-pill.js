import { esc } from "../dom.js";
import { relayTestAgeLabel } from "./relay-health.js";

/** token 尾号徽章：完整值永不出现在渲染输出。 */
export function tokenBadge(tail) {
  if (!tail) return `<span class="token-badge" title="未保存 token">无 token</span>`;
  return `<span class="token-badge" title="token 尾号">••••${esc(tail)}</span>`;
}

/**
 * 中继三态胶囊（消费 lastTest.status）。
 *
 * ★ 2026-11-26（登录修复批 L3）：胶囊旁补检测时间。
 *   此前只显示状态不显示时间，线上实测出现过「健康」实际是几天前的探测结果、
 *   6 条里 5 条当时全不通的情况。超过 30 分钟的结果用警告色并标
 *   「结果可能已过期」——让用户知道这个结论有多可信。
 */
export function statusPill(lastTest, now = Date.now()) {
  if (!lastTest) return `<span class="pill pill-unknown">未测试</span>`;
  const map = {
    healthy: ["pill-healthy", "健康"],
    misconfigured: ["pill-misconfigured", "配置异常"],
    unreachable: ["pill-unreachable", "不可达"],
  };
  const [cls, text] = map[lastTest.status] || ["pill-unknown", lastTest.status || "未知"];
  const http = lastTest.httpStatus != null ? ` · HTTP ${esc(lastTest.httpStatus)}` : "";
  const age = relayTestAgeLabel(lastTest, now);
  const ageHtml = age
    ? `<span class="relay-test-age${age.stale ? " is-stale" : ""}" title="最近测试：${esc(lastTest.testedAt || "未知")}">${esc(age.text)}</span>`
    : "";
  return `<span class="pill ${cls}" title="最近测试：${esc(lastTest.testedAt || "未知")}">${text}${http}</span>${ageHtml}`;
}

export function mockBadge(mock) {
  return mock ? ` <span class="badge-mock">演示</span>` : "";
}

/**
 * 账号状态胶囊。
 *
 * 「已过期」这个说法以前是错的：它只表示**本地估算的 expiresAt 到点了**，
 * 不代表上游不认这个凭据。Loomy / CatPaw 这类渠道的 expiresIn 是本地写死的
 * （14 天 / 72 小时），到期时 session 往往还能用。
 *
 * 现在分三档，只有上游明确拒绝才说「已过期」：
 *   valid              上游确认可用（探过 /models 有内容）
 *   unknown            本地估算过期但没探过 —— 说「待确认」，不冤枉它
 *   expired            探过，上游明确拒绝（401/403）
 *   credential_invalid 凭据被判失效（多次拒绝后才落到这里）
 */
export function accountStatusPill(status, { locallyExpired = false, probe = null } = {}) {
  const map = {
    valid: ["pill-healthy", "有效"],
    expired: ["pill-unreachable", "已过期"],
    credential_invalid: ["pill-unreachable", "凭据失效"],
    unknown: ["pill-unknown", "待确认"],
  };
  const [cls, text] = map[status] || ["pill-unknown", status || "未知"];

  // 悬停解释判据，避免用户猜「凭什么说它过期」
  let title = "";
  if (status === "unknown") {
    title = "本地估算的到期时间已过，但还没向上游确认过。点「探测」验证是否仍可用。";
  } else if (status === "valid" && locallyExpired) {
    title = "本地估算已过期，但上游 /models 正常返回，凭据仍有效。";
  } else if (status === "expired") {
    title = "上游已拒绝该凭据（401/403）。";
  } else if (status === "valid" && probe?.models) {
    title = `上游返回 ${probe.models} 个模型，凭据有效。`;
  }

  const attr = title ? ` title="${esc(title)}"` : "";
  return `<span class="pill ${cls}"${attr}>${esc(text)}</span>`;
}
