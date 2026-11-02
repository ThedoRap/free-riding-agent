/**
 * 脱敏：单点实现（CLI 输出 / 日志 / API 响应共用，禁止各自手写截取）。
 *
 * - redactToken(value)：任意敏感值 → "****abcd" 尾号形（值短于 8 位时全遮）。
 * - redact(text)：文本中过滤 Authorization/Bearer/token 形态的值。
 */
export function redactToken(value) {
  if (typeof value !== "string" || value.length === 0) return "****";
  if (value.length <= 8) return "****";
  return `****${value.slice(-4)}`;
}

const SENSITIVE_PATTERNS = [
  // Authorization: Bearer xxx / Authorization: Basic xxx
  /(authorization\s*:\s*)(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi,
  // Bearer xxx（独立出现）
  /\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // x-relay-token: xxx / x-api-key: xxx 等头形态
  /((?:x-)?(?:relay-)?(?:api-)?token\s*:\s*)[^\s,;"]+/gi,
  // token=xxx / token":"xxx / refreshToken":"xxx 等 query/json 键值形态
  /((?:access[-_]?token|refresh[-_]?token|api[-_]?token|token|key|secret)"?\s*[:=]\s*"?)[A-Za-z0-9._~+/=-]{8,}/gi,
];

export function redact(text) {
  if (typeof text !== "string") return "";
  let out = text;
  for (const pattern of SENSITIVE_PATTERNS) {
    out = out.replace(pattern, (_m, prefix) => `${prefix}****`);
  }
  return out;
}
