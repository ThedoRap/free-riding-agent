import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { checkEntryStampBump } from "./lib/entry-stamp.mjs";

/**
 * 提交前硬检查。
 *
 * 三道关，缺一不可：
 *   ① 暂存文件的**路径**（工程产物 / 测试 / 凭据文件）
 *   ② 暂存内容的**新增行**（私钥 / JWT / API Key / 明文口令）
 *   ③ 提交信息 + 新增行的**基础设施信息**（公网 IP / 内网段 / 部署路径 / 主机名）
 *   ④ 改了前端就必须提**入口版本戳**（UI-3a 审查 P2-7：同一天改第二次忘了提 -N，
 *      `check-regression` 的 entry-stamp 只比日期，抓不到；那个坑实测发生过）
 *
 * ── 为什么要有第 ③ 关（2026-11-04 事故）──────────────────────────
 * 此前只有 ①②。结果我在 commit message 里写了「已部署到 <公网IP>:/www/...」，
 * 钩子放行，推到了 GitHub。私有仓库也仍然把服务器 IP、中继端口、部署路径
 * 交给了所有协作者，且强推后旧 commit 对象在服务端仍可访问一段时间。
 *
 * 教训：**提交信息与代码注释是同样外发的文本**，之前完全没检查。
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

// ── 第 ③ 关：基础设施信息 ───────────────────────────────────────────
//
// 这些不是"凭据"，但同样不该出现在仓库里：暴露服务器位置、中继端口、
// 部署布局，是攻击面侦察的第一步。提交信息与代码注释都会被推上去。
//
// ── 误伤处理（很关键）────────────────────────────────────────────
// 朴素的「四段数字」正则会命中大量合法内容：
//   · UA 字符串    Chrome/131.0.0.0、Electron/32.0.0
//   · 版本号       3.2.20.18、1.6.5.130
//   · 文档占位     203.0.113.x（RFC 5737）、198.51.100.x、192.0.2.x
//   · 保留段       169.254.x（链路本地，代码里明确引用的云元数据地址）
//   · 公共 DNS     1.1.1.1 / 8.8.8.8
// 前两类靠「前面紧跟字母/斜杠」排除（Chrome/131.0.0.0 的 131 前面是 /）。
const infraPatterns = [
  {
    label: "公网 IPv4",
    re: new RegExp(
      [
        // 前面不能是字母、数字、点、斜杠（排除 UA 版本号 Chrome/131.0.0.0）
        String.raw`(?<![A-Za-z0-9./-])`,
        // 四段数字
        String.raw`(?:\d{1,3}\.){3}\d{1,3}`,
        // 后面不能紧跟数字或点（排除 3.2.20.18 之后的 .1）
        String.raw`(?![\d.])`,
      ].join(""),
      "g",
    ),
    // 逐个匹配后做语义过滤，比一条巨型正则更容易维护与解释
    filter: (m, line, index) => {
      const parts = m.split(".").map(Number);
      const [a, b, c] = parts;
      if (parts.some((p) => p > 255)) return false;

      // ── 版本号排除 ────────────────────────────────────────────
      // 3.2.20.18 / 1.6.5.130 这类是版本号，不是 IP。判据：
      //   · 左侧紧邻 v / version / VERSION / _VERSION / APP_VERSION 等
      //   · 或左侧紧邻引号/等号且右侧同行出现 "version" 字样
      //   · 或首段与次段都很小（≤9）且总长很短 —— 真实公网 IP 极少长这样
      const before = line.slice(Math.max(0, index - 24), index);
      if (/v(?:ersion)?[=:_\s"'`]*$/i.test(before)) return false;
      if (/\b(?:app|client|api|sdk|build|chrome|electron|safari|firefox)[_-]?version[=:_\s"'`]*$/i.test(before)) return false;
      if (a <= 9 && b <= 9 && c <= 99 && m.length <= 11) return false;

      if (a === 0 || a === 127 || a === 255) return false;          // 未指定 / 回环 / 广播
      if (a === 10) return false;                                    // 私网
      if (a === 192 && b === 168) return false;                      // 私网
      if (a === 172 && b >= 16 && b <= 31) return false;             // 私网
      if (a === 169 && b === 254) return false;                      // 链路本地（云元数据，代码里引用正当）
      if (a === 192 && b === 0 && c === 2) return false;             // 192.0.2/24 文档段
      if (a === 198 && (b === 51 || b === 18 || b === 19)) return false;  // 198.51.100/24 / 198.18/15
      if (a === 203 && b === 0) return false;                        // 203.0.113/24
      if (m === "1.1.1.1" || m === "8.8.8.8" || m === "8.8.4.4" || m === "9.9.9.9") return false; // 公共 DNS
      return true;
    },
  },
  { label: "内网/保留网段", re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/ },
  { label: "服务器部署路径", re: /(?:^|[\s"'`])\/(?:www|var\/www|opt|srv|home\/[a-z]+)\/(?:wwwroot|www|backup|gateway|app|deploy)/i },
  { label: "私钥文件路径", re: /\/root\/\.ssh|\.ssh\/id_/i },
];

/**
 * 判断某行是否属于「已被显式标注为占位/示例」的上下文。
 * 允许 <HOST>、TARGET、example.com、your-server 这类写法通过。
 */
function isPlaceholderLine(line) {
  return /<[A-Z_]+>|PLACEHOLDER|YOUR_|example\.(?:com|org|net)|your[-_ ]?(?:server|host|domain|ip)|x\.x\.x\.x|127\.0\.0\.1|localhost/i.test(line);
}

/**
 * 对一行文本跑全部基础设施规则，返回命中的标签列表。
 * 公网 IP 那条用 filter 做语义排除，其余用 test。
 */
function scanInfra(line) {
  const hits = [];
  for (const pattern of infraPatterns) {
    if (pattern.filter) {
      pattern.re.lastIndex = 0;
      let m;
      let found = false;
      while ((m = pattern.re.exec(line)) !== null) {
        if (pattern.filter(m[0], line, m.index)) { found = true; break; }
      }
      if (found) hits.push(pattern.label);
    } else if (pattern.re.test(line)) {
      hits.push(pattern.label);
    }
  }
  return hits;
}

const infraHits = [];
for (const line of added) {
  if (isPlaceholderLine(line)) continue;
  for (const label of scanInfra(line)) {
    infraHits.push(`${label}：${line.slice(0, 140).trim()}`);
  }
}

// 提交信息：git commit 时由 -m / -F 写入。pre-commit 阶段 COMMIT_EDITMSG 已就绪。
// 取非注释行（git 自带的 # 提示），并兼容 merge 场景的 MERGE_MSG。
//
// ── 只在「真的在提交」时校验（2026-11-04）─────────────────────────
// 本脚本有两个入口：
//   · pre-commit 钩子（GIT_INDEX_FILE / 由 git 调用）
//   · 手动 `npm run check:staged`（只想查暂存文件）
// 手动运行时 .git/COMMIT_EDITMSG 里是**上一次提交的旧内容**，
// 拿它当本次信息来校验会产生莫名其妙的失败（比如上次的说明文字里
// 恰好提到某个敏感路径或内网示例地址）。
// 判据：git 调钩子时会设置 GIT_EDITOR 或存在 .git/COMMIT_EDITMSG 且
// 本次进程由 git 拉起。这里用更稳的信号 —— 钩子模式下 git 会传入
// 环境变量 GIT_DIR 未设但 cwd 在仓库内，难以区分。
// 折中：只有文件内容「看起来是本次要提交的」才校验 —— 即带
// 预置提示行（git 会在 COMMIT_EDITMSG 末尾写入以 # 开头的状态提示）。
// 手动跑时该文件通常已是纯旧消息，末尾那些 # 行早被清理。
function readCommitMessage({ requirePromptMarker = true } = {}) {
  let gitDir;
  try {
    gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
  if (!gitDir) return "";
  for (const name of ["COMMIT_EDITMSG", "MERGE_MSG"]) {
    try {
      const text = readFileSync(`${gitDir}/${name}`, "utf8");
      if (!text) continue;
      // git 在准备提交信息时会写入以 "# " 开头的状态提示块；
      // 没有它说明这是上一次提交留下的残骸，不是本次要提交的内容。
      const hasPrompt = /^#\s/m.test(text);
      if (requirePromptMarker && !hasPrompt) continue;
      const body = text
        .split(/\r?\n/)
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n")
        .trim();
      if (body) return body;
    } catch {
      // 文件不存在：继续看下一个
    }
  }
  return "";
}

const message = readCommitMessage();
const messageHits = [];
if (message) {
  for (const line of message.split(/\r?\n/)) {
    if (!line.trim() || isPlaceholderLine(line)) continue;
    for (const label of scanInfra(line)) {
      messageHits.push(`${label}：${line.slice(0, 140).trim()}`);
    }
  }
  // 提交信息里的凭据形态同样要拦
  for (const pattern of secretPatterns) {
    if (pattern.re.test(message)) messageHits.push(`提交信息疑似包含${pattern.label}`);
  }
}

if (messageHits.length) {
  console.error("提交信息包含基础设施/敏感信息，已拒绝：");
  for (const item of messageHits) console.error(`  - ${item}`);
  console.error("");
  console.error("提交信息会随仓库一起公开，同样不能写服务器 IP / 部署路径 / 主机名。");
  console.error("请改成不含定位信息的描述，例如：「已部署到生产环境，备份可回滚」。");
  console.error("（确需保留示例时用 <HOST> / example.com / 192.0.2.1 这类占位写法）");
  process.exit(1);
}

if (infraHits.length) {
  console.error("新增代码/注释包含基础设施信息：");
  for (const item of infraHits) console.error(`  - ${item}`);
  console.error("");
  console.error("如需在文档里举例，请用 <HOST>、example.com、192.0.2.1（RFC 5737 文档段）等占位写法。");
  process.exit(1);
}

if (violations.length) {
  console.error("提交前检查未通过：");
  for (const item of violations) console.error(`  - ${item}`);
  console.error("请移出暂存区或清理敏感内容；不要绕过检查。");
  process.exit(1);
}
// ── 第 ④ 关：改了前端就必须提入口版本戳 ─────────────────────────────
//
// 判据（纯函数在 scripts/lib/entry-stamp.mjs，可单测）：
//   · 暂存区里有 web/js/**、web/assets/** 或 web/index.html 的改动 →
//     暂存的 index.html 里 main.js?v= 的戳必须**严格大于** HEAD 里的戳
//     （先比日期、再比 -N 序号）。app.css?v= 的同戳断言在 tests/ui2-pages.test.js。
//   · 没有暂存前端改动 → 不要求提戳（改文档/后端/测试不会逼人动戳）。
//   · 拿不到 HEAD 版本（首提交 / HEAD 里没有 index.html）→ 只校验戳格式，不拦。
//   · 合并提交：暂存内容就是合并结果，HEAD 是当前分支旧值 —— 判据同样成立
//     （合并进来的那侧如果提过戳，结果戳自然更大；没提就说明确实没提）。
const readIndexHtml = (rev) => {
  try {
    return execFileSync("git", ["show", `${rev}:web/index.html`], {
      encoding: "utf8", maxBuffer: 20 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
};

// 用**暂存区**版本，不是工作区 —— 用户可能 `git add` 之后又改了工作区文件。
// 只暂存了 js 却没 `git add web/index.html` 时，这里拿到的是 HEAD 的旧戳，
// 判定会明确失败（正确行为：提了戳就得一起 add）。
let stagedIndexHtml = "";
try {
  stagedIndexHtml = execFileSync("git", ["show", ":web/index.html"], {
    encoding: "utf8", maxBuffer: 20 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
  });
} catch {
  stagedIndexHtml = "";
}

const stampResult = checkEntryStampBump({
  stagedFiles: staged,
  headHtml: readIndexHtml("HEAD"),
  stagedHtml: stagedIndexHtml,
});

if (!stampResult.ok) {
  console.error("提交前检查未通过：");
  console.error(`  - ${stampResult.message}`);
  console.error("");
  console.error("入口戳不提，已访问过的浏览器会继续用缓存的旧脚本 / 旧样式（改了前端却看不到变化）。");
  console.error("请把 web/index.html 的 main.js?v= 与 web/js/router.js 的 app.css?v= 一起提升到同一串。");
  process.exit(1);
}

console.log(`提交前检查通过：${staged.length} 个暂存文件，无工程/测试/敏感文件，提交信息与新增内容无基础设施泄露。`);
if (!stampResult.skip) console.log(`入口戳：${stampResult.message}`);
