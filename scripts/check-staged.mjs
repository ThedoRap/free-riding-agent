import { execFileSync } from "node:child_process";

/**
 * 提交前硬检查：只检查已暂存内容。
 * 排除规则同时存在于 .gitignore；本脚本防止 git add -f 或历史已跟踪文件绕过。
 */

const staged = execFileSync("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMR"], {
  encoding: "utf8",
  maxBuffer: 20 * 1024 * 1024,
}).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

const blockedPathRules = [
  { label: "工程产物/IDE/缓存", re: /(^|\/)(?:node_modules|dist|build|coverage|\.idea|\.vscode|\.zcode|\.mimosa|\.cache)(\/|$)/i },
  { label: "测试文件/测试产物", re: /(^|\/)(?:tests?|__tests__|web-test|test-results|playwright-report)(\/|$)/i },
  { label: "测试文件", re: /(^|\/)[^/]+\.(?:test|spec)\.[^/]+$/i },
  { label: "敏感文件", re: /(^|\/)(?:\.env(?:\..*)?|keyring|accounts\.json|credentials\.json|secrets\.json|id_rsa|id_ed25519)$/i },
  { label: "密钥/日志/运行数据", re: /\.(?:pem|key|p12|pfx|log|tmp|bak|jsonl|sqlite|sqlite3)$/i },
];

const violations = [];
for (const file of staged) {
  const rule = blockedPathRules.find((item) => item.re.test(file));
  if (rule) violations.push(`${file} 〔${rule.label}〕`);
}

// 只扫描新增行，避免历史注释中的示例配置误报；匹配高置信度的真实凭据形态。
const diff = execFileSync("git", ["diff", "--cached", "--no-color", "-U0", "--", "."], {
  encoding: "utf8",
  maxBuffer: 50 * 1024 * 1024,
});
const added = diff.split(/\r?\n/).filter((line) => line.startsWith("+") && !line.startsWith("+++"));
const secretPatterns = [
  { label: "私钥内容", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/i },
  { label: "JWT", re: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { label: "API Key", re: /\bsk-(?:fgw-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: "明文密码", re: /(?<![A-Za-z0-9_-])(?:password|passwd|pwd)\s*[:=]\s*["'](?!["'])(?!.*(?:process\.env|TARGET|PLACEHOLDER|YOUR_|example|dummy|redacted))[^"']{8,}["']/i },
  { label: "明文令牌/密钥", re: /(?<![A-Za-z0-9_-])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)\s*[:=]\s*["'](?!["'])(?!.*(?:process\.env|TARGET|PLACEHOLDER|YOUR_|example|dummy|redacted))[^"']{12,}["']/i },
];
for (const line of added) {
  for (const pattern of secretPatterns) {
    if (pattern.re.test(line)) {
      violations.push(`新增内容疑似包含${pattern.label}：${line.slice(0, 160)}`);
      break;
    }
  }
}

if (violations.length) {
  console.error("提交前检查未通过：");
  for (const item of violations) console.error(`  - ${item}`);
  console.error("请移出暂存区或清理敏感内容；不要绕过检查。");
  process.exit(1);
}
console.log(`提交前检查通过：${staged.length} 个暂存文件，无工程/测试/敏感文件。`);
