import { esc } from "../dom.js";

/** token 尾号徽章：完整值永不出现在渲染输出。 */
export function tokenBadge(tail) {
  if (!tail) return `<span class="token-badge" title="未保存 token">无 token</span>`;
  return `<span class="token-badge" title="token 尾号">••••${esc(tail)}</span>`;
}

/** 中继三态胶囊（消费 lastTest.status）。 */
export function statusPill(lastTest) {
  if (!lastTest) return `<span class="pill pill-unknown">未测试</span>`;
  const map = {
    healthy: ["pill-healthy", "健康"],
    misconfigured: ["pill-misconfigured", "配置异常"],
    unreachable: ["pill-unreachable", "不可达"],
  };
  const [cls, text] = map[lastTest.status] || ["pill-unknown", lastTest.status || "未知"];
  const http = lastTest.httpStatus != null ? ` · HTTP ${esc(lastTest.httpStatus)}` : "";
  return `<span class="pill ${cls}" title="最近测试：${esc(lastTest.testedAt || "未知")}">${text}${http}</span>`;
}

export function mockBadge(mock) {
  return mock ? ` <span class="badge-mock">演示</span>` : "";
}

/** 账号状态胶囊。 */
export function accountStatusPill(status) {
  const map = {
    valid: ["pill-healthy", "有效"],
    expired: ["pill-misconfigured", "已过期"],
    credential_invalid: ["pill-unreachable", "凭据失效"],
  };
  const [cls, text] = map[status] || ["pill-unknown", status || "未知"];
  return `<span class="pill ${cls}">${esc(text)}</span>`;
}
