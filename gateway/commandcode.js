import { createHash, randomBytes, randomUUID } from "node:crypto";
import { directFetch, fetchWithHeadersTimeout } from "../net/direct-fetch.js";

/**
 * Command Code（commandcode.ai）网关 —— **无状态**单请求协议，
 * 但响应是 NDJSON（`application/x-ndjson`，一行一个 JSON 事件、
 * 无 `data:` 前缀、HTTP 恒 200、错误在流内）。
 *
 * ── 端点（单一域名 api.commandcode.ai，没有国内/国际两套）────────
 *   POST /alpha/generate            聊天生成（唯一生成入口）
 *   POST /alpha/fingerprint/record  设备指纹上报（每 key 首次 + 每 8h+2h 抖动）
 *   POST /alpha/lifecycle-events    生命周期事件上报（与指纹并行、同频）
 *   GET  /provider/v1/models        模型目录（5 分钟缓存，失败回落内置清单）
 *   GET  /alpha/billing/credits     额度 / 限流窗口（只用来做 key 探活）
 *
 * ── 实测结论（摘自参考实现，必须遵守）──────────────────────────
 *   · 伪装成官方 CLI 的头集合就是协议的一部分，逐字对齐：
 *     - `User-Agent: cli`（**不是** fetch 默认值，每个请求都必须显式覆盖）；
 *     - `x-command-code-version` 报「已实现的协议版本」1.53.1（不是 npm
 *       最新版——版本号瞎跟会变成「自称最新版、却说旧方言」）；
 *     - 指纹预请求与生成请求共用同一张头表（同一账号两种请求来自两种
 *       UA 是可直接观测的破绽）；
 *     - **不发 `x-co-flag`**（不在 CLI 常量表里，发出去是破绽）；
 *     - `x-taste-learning` 是字面量字符串 "false"，不是布尔 false；
 *   · `/alpha/generate` 是 8 键信封 `config, memory, taste, skills,
 *     permissionMode, [threadId], mode, params`：`memory`/`taste`/`skills`
 *     恒为字面 `null`（不是空串、不是省略）；`threadId` 仅当会话标识是
 *     合法 UUID 时插入（非 UUID 整键省略）；`mode` = "agent"；
 *     `permissionMode` = "standard"；
 *   · params 契约：`messages[*].content` **恒为块数组**（字符串会整条丢失）；
 *     `system` 是块数组（非末块补 `\n`）；没有 system 时发**空格占位块**
 *     `[{type:"text",text:" "}]`——缺省会让上游注入约 7.5K token 的默认
 *     提示词并污染对话；`stream` 恒 true（上游只支持流）；`max_tokens =
 *     min(请求值, 200000)`，缺省 64000；`tools` 总是下发（无工具时空数组、
 *     **没有 type 字段**、名字一个都不重写）；`tool_choice` 只有
 *     auto/any/tool：`none` → 清空 tools 且**不下发** tool_choice
 *     （发 none 会被上游 400），`required` → `any`；
 *   · assistant 块次序是硬要求：`[reasoning, text, tool-call]`——CC 在
 *     思考模式下会校验 reasoning 是否随历史回传，丢弃或换序让多轮直接失败；
 *   · `config` 块本地环境字段一律**稳定中性值**（真机发 cwd / 当天日期 /
 *     git 状态；反代发真实目录会暴露宿主，且逐请求变化的字段破坏缓存）。
 *     `date` 是唯一随时间变化的字段（UTC YYYY-MM-DD）；
 *   · 设备指纹是 apiKey 的确定性派生（sha256 打分从候选池挑设备、恒为
 *     同一台机器），**不落盘**也能重启一致；最终哈希用 CLI 根盐
 *     `command-code:device-fingerprint:v1`；派生盐可用
 *     COMMANDCODE_FINGERPRINT_SALT 覆盖（多实例部署必须设同一个值）；
 *   · 指纹预请求 best-effort：任何失败都不影响生成（只告警）；
 *   · NDJSON 错误事件的statusCode取值链：message 里的 `<NNN>` 前缀优先，
 *     其次 error.statusCode，都没有回落 502；402（付费失败）映射 429、
 *     403（权限/风控）映射 401 是有意的下游语义（让下游按限流退避/换账号）；
 *   · 零输出当错误（防下游把空回答记成成功计费）；没有完成信号就 EOF
 *     按「响应被截断」报错，不补 finish_reason。
 *
 * ── 凭据（不写字面量）─────────────────────────────────────────
 * 账号 accessToken 存 `user_` 开头的 API Key（本地形态检查：`user_` 开头、
 * 只含字母数字与 _ -）。没有 refresh：静态 key，上游无续期接口。
 */

const DEFAULT_BASE_URL = "https://api.commandcode.ai";
// 本反代实际实现的 wire 协议版本（对齐 command-code@1.53.1 的方言）
const PROTOCOL_VERSION = "1.53.1";
// 官方 CLI 的 User-Agent 常量（一个字都不能改）
const CLI_USER_AGENT = "cli";
// CLI 环境标识（规格 §3.3 的取舍：旗舰参考对齐 CLI 源码；可经环境变量覆盖）
const CLI_ENVIRONMENT = "cli" === "" ? "" : cliEnvironmentValue();

function cliEnvironmentValue() {
  return (
    String(process.env.COMMANDCODE_CLI_ENVIRONMENT || process.env.CC_CLI_ENVIRONMENT || "").trim() ||
    "production"
  );
}

function baseUrl() {
  return (
    String(process.env.COMMANDCODE_API_BASE || process.env.CC_API_BASE || "").trim().replace(/\/+$/, "") ||
    DEFAULT_BASE_URL
  );
}

function apiUrl(path) {
  return `${baseUrl()}${path}`;
}

const GENERATE_PATH = "/alpha/generate";
const FINGERPRINT_PATH = "/alpha/fingerprint/record";
const LIFECYCLE_PATH = "/alpha/lifecycle-events";
const MODELS_PATH = "/provider/v1/models";
const BILLING_CREDITS_PATH = "/alpha/billing/credits";

// CLI 的根盐（buildMachineFingerprint 的常量 `sb`；参与最终哈希，不可改）
const FP_SALT = "command-code:device-fingerprint:v1";
// 伪造的设备档案：平台 / 架构 / 系统版本（**不读宿主真实平台**）
const DEVICE_PLATFORM = "win32";
const DEVICE_ARCH = "x64";
// Windows 11 23H2 的版本串（与参考实现一致）
const DEVICE_OS_RELEASE = "10.0.22631";
// 伪造的默认项目目录（参考实现的 deviceProjectDir）
const DEFAULT_DEVICE_PROJECT_DIR = "C:\\Users\\dev\\projects\\app";

// 客户端没给模型时的默认值（参考实现的默认模型）
const DEFAULT_MODEL = "deepseek/deepseek-v4-flash";
// max_tokens 缺省值与上限（参考实现 `max_tokens || 64000`、`Math.min(x, 200000)`）
const DEFAULT_MAX_TOKENS = 64_000;
const MAX_TOKENS_CAP = 200_000;
// 会话标识的最小长度（短于 8 字符的值不算会话标识）
const MIN_SESSION_ID_LENGTH = 8;

// API Key 形态：`user_` 开头、只含字母数字与 _ -（唯一的本地校验，零网络；
// sk-xxx 之类在添加时就被拒）
const KEY_PREFIX = "user_";

function isKeyChar(ch) {
  return /[a-zA-Z0-9_-]/.test(ch);
}

/** 形态检查（sk- 直接拒）；日志与报错只露尾 4 位。 */
export function commandcodeShapeOk(key) {
  const rest = String(key || "").trim().slice(KEY_PREFIX.length);
  return String(key || "").trim().startsWith(KEY_PREFIX) && rest.length > 0 && [...rest].every(isKeyChar);
}

function masked(key) {
  const chars = [...String(key || "").trim()];
  if (chars.length <= 12) return `${KEY_PREFIX}…`;
  return `${KEY_PREFIX}…${chars.slice(-4).join("")}`;
}

/** CLI 伪装头（生成 / 指纹 / 生命周期共用同一张头表）。 */
function cliHeaders(apiKey = null) {
  const headers = {
    "User-Agent": CLI_USER_AGENT,
    "x-command-code-version":
      String(process.env.COMMANDCODE_PROTOCOL_VERSION || process.env.CC_VERSION || "").trim() ||
      PROTOCOL_VERSION,
    "x-cli-environment": CLI_ENVIRONMENT,
  };
  if (apiKey) headers.Authorization = `Bearer ${String(apiKey).trim()}`;
  return headers;
}

// ── 设备指纹（apiKey 的确定性派生，恒为同一台机器）──────────────

// CPU 候选表（型号 + 物理核数 + 逻辑处理器数）。threads 才是出网值
// （服务端会交叉核对 cpuCount，CLI 取 os.cpus().length = 逻辑处理器数）；
// 标签必须与参考实现逐字一致（model|cores），否则同一个 key 会挑出不同的设备。
const CPUS = [
  ["12th Gen Intel(R) Core(TM) i7-12650H", 10, 16],
  ["12th Gen Intel(R) Core(TM) i5-12400F", 6, 12],
  ["12th Gen Intel(R) Core(TM) i9-12900K", 16, 24],
  ["13th Gen Intel(R) Core(TM) i7-13700K", 16, 24],
  ["13th Gen Intel(R) Core(TM) i5-13600K", 14, 20],
  ["13th Gen Intel(R) Core(TM) i9-13900K", 24, 32],
  ["Intel(R) Core(TM) Ultra 7 155H", 16, 22],
  ["Intel(R) Core(TM) Ultra 9 285H", 16, 16],
  ["Intel(R) Core(TM) i9-14900K", 24, 32],
  ["Intel(R) Core(TM) i7-14700K", 20, 28],
  ["AMD Ryzen 7 7800X3D", 8, 16],
  ["AMD Ryzen 9 7950X", 16, 32],
  ["AMD Ryzen 5 7600", 6, 12],
  ["AMD Ryzen 9 7900X", 12, 24],
  ["AMD Ryzen 7 5800X3D", 8, 16],
];
const MEMS = [8, 16, 24, 32, 48, 64];
const TIMEZONES = [
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "America/Toronto",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Europe/Moscow",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Asia/Seoul",
  "Asia/Hong_Kong",
  "Australia/Sydney",
  "Pacific/Auckland",
];
const MAC_COUNTS = [2, 3, 4, 5];
const OS_USERS = ["dev", "user", "admin", "coder", "engineer", "work"];
const MAIL_DOMAINS = ["gmail.com", "outlook.com", "qq.com", "163.com"];

// 指纹刷新周期（8 小时）+ 抖动上限（0~2 小时随机）
const INIT_REFRESH_MS = 8 * 60 * 60 * 1000;
const INIT_JITTER_MS = 2 * 60 * 60 * 1000;

function fingerprintSalt() {
  return String(process.env.COMMANDCODE_FINGERPRINT_SALT || process.env.CC_FINGERPRINT_SALT || "").trim();
}

function deviceProjectDir() {
  return (
    String(process.env.COMMANDCODE_DEVICE_PROJECT_DIR || process.env.CC_DEVICE_PROJECT_DIR || "").trim() ||
    DEFAULT_DEVICE_PROJECT_DIR
  );
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest();
}

function hexOf(bytes) {
  return Buffer.from(bytes).toString("hex");
}

/** `sha256("<salt>\0<apiKey>\0<field>")` 的原始 32 字节。 */
function fpDigest(apiKey, field) {
  return sha256(Buffer.concat([Buffer.from(fingerprintSalt(), "utf8"), Buffer.from([0]), Buffer.from(String(apiKey), "utf8"), Buffer.from([0]), Buffer.from(field, "utf8")]));
}

/**
 * 从候选池里确定性挑一项：argmax digest(apiKey, "{field}\0{label}")。
 * 比较是**词典序字节比较**（对齐参考的 Buffer.compare），不是取模——
 * 往池里加候选只影响「新候选恰好胜出」的那部分 key。
 */
function fpPickIndex(apiKey, field, labels) {
  let bestIndex = 0;
  let bestScore = null;
  labels.forEach((label, index) => {
    const score = fpDigest(apiKey, `${field}\0${label}`);
    if (bestScore === null || score.compare(bestScore) > 0) {
      bestScore = score;
      bestIndex = index;
    }
  });
  return bestIndex;
}

/** CLI 的 hashSignal：`sha256(FP_SALT\0小写明文)` 的 hex（空值丢弃）。 */
function fingerprintHash(value) {
  const lowered = String(value || "").trim().toLowerCase();
  if (!lowered) return null;
  return sha256(Buffer.concat([Buffer.from(FP_SALT, "utf8"), Buffer.from([0]), Buffer.from(lowered, "utf8")])).toString("hex");
}

/** 由 apiKey 确定性地派生一整套设备指纹（thumbmark + 15 项组件）。 */
export function commandcodeFingerprint(apiKey) {
  const cpuLabels = CPUS.map(([model, cores]) => `${model}|${cores}`);
  const cpu = CPUS[fpPickIndex(apiKey, "cpu", cpuLabels)];
  const memGiB = MEMS[fpPickIndex(apiKey, "mem", MEMS.map(String))];
  const timezone = TIMEZONES[fpPickIndex(apiKey, "timezone", TIMEZONES)];
  const macCount = MAC_COUNTS[fpPickIndex(apiKey, "macCount", MAC_COUNTS.map(String))];
  const osUser = OS_USERS[fpPickIndex(apiKey, "osUser", OS_USERS)];
  const mailDomain = MAIL_DOMAINS[fpPickIndex(apiKey, "mailDomain", MAIL_DOMAINS)];

  const hexField = (field, bytes) => hexOf(fpDigest(apiKey, field).subarray(0, Math.min(bytes, 32)));
  // Windows MachineGuid 形状：8-4-4-4-12
  const mid = hexField("machineId", 16);
  const machineId =
    mid.length === 32 ? `${mid.slice(0, 8)}-${mid.slice(8, 12)}-${mid.slice(12, 16)}-${mid.slice(16, 20)}-${mid.slice(20, 32)}` : mid;
  const macs = [];
  for (let index = 0; index < Math.max(0, macCount); index++) {
    macs.push(hexOf(fpDigest(apiKey, `mac${index}`).subarray(0, 6)).match(/.{2}/g).join(":"));
  }
  // CLI 对 MAC 去重后排序
  macs.sort();
  const hostname = `DESKTOP-${hexField("hostname", 4).toUpperCase()}`;
  const gitEmail = `${osUser}.${hexField("gitEmail", 3)}@${mailDomain}`;

  // thumbmark：`sha256(FP_SALT + "\0machine\0" + join('|'))`；machineId 非空时
  // 不再拼 hostname / cpuModel（参考实现里 machineId 恒非空，走的就是这一支）
  const thumbSeed = [machineId.trim(), macs.join(",")].filter((value) => value && value.trim());
  const seed = thumbSeed.length > 0 ? thumbSeed.join("|") : "unknown";
  const thumbmark = sha256(
    Buffer.concat([Buffer.from(FP_SALT, "utf8"), Buffer.from("\0machine\0", "utf8"), Buffer.from(seed, "utf8")])
  ).toString("hex");

  // 15 项组件：哈希字段出网（明文只在本函数栈上），明文字段直接给。
  // cpuCount 取 threads（逻辑处理器数）：服务端会交叉核对（见 CPUS 注释）。
  const components = {};
  for (const [key, value] of [
    ["machineIdHash", machineId],
    ["osUserHash", osUser],
    ["hostnameHash", hostname],
    ["gitEmailHash", gitEmail],
  ]) {
    const hashed = fingerprintHash(value);
    if (hashed) components[key] = hashed;
  }
  const macHashes = macs.map((mac) => fingerprintHash(mac)).filter(Boolean);
  if (macHashes.length > 0) components.macHashes = macHashes;
  components.platform = DEVICE_PLATFORM;
  components.arch = DEVICE_ARCH;
  components.osRelease = DEVICE_OS_RELEASE;
  components.cpuModel = cpu[0];
  components.cpuCount = cpu[2];
  components.memGiB = memGiB;
  components.isContainer = false;
  components.timezone = timezone;
  components.runtime = "cli";
  components.collectorVersion = 1;

  return { thumbmark, components };
}

/** CLI 的 slug 规则：整串小写、非字母数字折成 `-`、去首尾 `-`，空则 root。 */
function slugifyProjectPath(path) {
  const out = String(path || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return out || "root";
}

function traceparent() {
  // W3C traceparent（`00-<32hex trace>-<16hex parent>-01`）
  return `00-${randomBytes(16).toString("hex")}-${randomBytes(8).toString("hex")}-01`;
}

// ── 指纹 / 生命周期预请求（每 key 首次 + 每 8h+2h 抖动，best-effort）──

const initStates = new Map(); // keyDigest → { inFlight, nextInitAt }

/**
 * 确保「指纹已上报」。契约（与参考 ensureInitialized 逐条对齐）：
 * 未到期直接返回；有在途上报时直接返回；两条预请求**并行**发出，任何失败
 * 都不影响生成；next_init_at 只在**两条都拿到 HTTP 响应**时推进
 * （传输层失败不推进，下次请求再试）。
 */
export async function ensureCommandcodeInitialized(apiKey) {
  const key = String(apiKey || "").trim();
  if (!key) return;
  const id = createHash("sha256").update(key).digest("hex").slice(0, 32);
  const now = Date.now();
  const state = initStates.get(id) || { inFlight: false, nextInitAt: 0 };
  if (state.inFlight || now < state.nextInitAt) return;
  state.inFlight = true;
  initStates.set(id, state);

  const fingerprint = commandcodeFingerprint(key);
  const headers = { ...cliHeaders(key), "Content-Type": "application/json" };
  const lifecycleBody = {
    // 形状恰为 {eventType, metadata{…}}——15 项组件之外一个字段都不能多
    eventType: "cli_session_exists",
    metadata: {
      // 每次上报一个随机 id（参考同款；它不是聊天会话 id）
      sessionId: `sess_${randomBytes(8).toString("hex")}`,
      cliVersion: cliHeaders()["x-command-code-version"],
      mode: "interactive",
      os: `${DEVICE_PLATFORM}-${DEVICE_ARCH}`,
    },
  };
  const post = (url, body) =>
    directFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).then(
      async (res) => {
        if (!res.ok) console.warn?.(`[CommandCode] 预请求返回 HTTP ${res.status}（不阻塞生成）`);
        return true; // 拿到任何 HTTP 状态都算走完
      },
      (err) => {
        console.warn?.(`[CommandCode] 预请求失败：${err?.message || err}（不阻塞生成）`);
        return false; // 传输层失败不推进节流
      }
    );
  const [fpOk, lcOk] = await Promise.all([
    post(apiUrl(FINGERPRINT_PATH), { thumbmark: fingerprint.thumbmark, components: fingerprint.components }),
    post(apiUrl(LIFECYCLE_PATH), lifecycleBody),
  ]);
  state.inFlight = false;
  if (fpOk && lcOk) {
    // 「两条都拿到了 HTTP 响应」才算这一轮走完；抖动 0~2 小时
    const jitter = Math.floor(Math.random() * (INIT_JITTER_MS + 1));
    state.nextInitAt = Date.now() + INIT_REFRESH_MS + jitter;
  }
}

// ── /alpha/generate 请求构造（8 键信封 + params 改写）───────────

function isWireUuid(value) {
  const parts = String(value || "").split("-");
  if (parts.length !== 5) return false;
  const lengths = [8, 4, 4, 4, 12];
  return parts.every(
    (part, index) => part.length === lengths[index] && /^[0-9a-fA-F]+$/.test(part)
  );
}

function textBlock(text, cacheControl = null) {
  const block = { type: "text", text };
  if (cacheControl) block.cache_control = cacheControl;
  return block;
}

function isTruthy(value) {
  return value === true || (typeof value === "string" && value !== "" && value !== "false") || (typeof value === "object" && value !== null);
}

/** 从 chat 消息里提系统提示（system / developer 都算）→ 块数组。 */
function extractSystemBlocks(messages) {
  const blocks = [];
  for (const message of messages) {
    const role = String(message?.role || "");
    if (role !== "system" && role !== "developer") continue;
    const content = message?.content;
    if (typeof content === "string") {
      if (content) blocks.push(textBlock(content));
    } else if (Array.isArray(content)) {
      for (const part of content) {
        // `text ?? content ?? ""`（两者都认：Anthropic 风格用 content）
        const text = typeof part?.text === "string" ? part.text : typeof part?.content === "string" ? part.content : "";
        const cacheControl = isTruthy(part?.cache_control) ? part.cache_control : null;
        if (!text && !cacheControl) continue;
        blocks.push(textBlock(text, cacheControl));
      }
    } else if (content != null) {
      blocks.push(textBlock(typeof content === "object" ? JSON.stringify(content) : String(content)));
    }
  }
  return blocks;
}

/** 工具的 wire 形态：只有 name / description / input_schema（**没有 type 字段**）。 */
function convertTools(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  return tools.map((tool) => {
    const fn = tool?.function || {};
    const name = String(fn.name || tool?.name || "");
    const description = String(fn.description || tool?.description || "");
    const schema = fn.parameters || tool?.input_schema || { type: "object", properties: {} };
    return { name, description, input_schema: schema };
  });
}

/** chat 的 tool_choice → CC 的 tool_choice（枚举只有 auto / any / tool）。 */
function convertToolChoice(choice) {
  if (typeof choice === "string") {
    const kind = choice.trim();
    if (kind === "none") return { disable: true };
    // `required` → `any`；其余（含 auto）一律 auto——与参考实现同款
    return { value: { type: kind === "required" ? "any" : "auto" } };
  }
  if (choice && typeof choice === "object") {
    const kind = String(choice?.type || "").trim();
    if (kind === "none") return { disable: true };
    if (kind === "function") {
      const name = String(choice?.function?.name || "");
      return { value: { type: "tool", name } };
    }
    // 已是 CC 形态（auto / any / tool）或未知对象：原样下发
    return { value: choice };
  }
  return { value: { type: "auto" } };
}

function dataUrlMime(url) {
  if (!url.startsWith("data:")) return null;
  const rest = url.slice(5);
  const end = rest.search(/[;,]/);
  const mime = end >= 0 ? rest.slice(0, end).trim() : "";
  return mime || null;
}

/** user 消息内容 → 块数组（字符串转单个 text 块；image_url → CC 的 image 块）。 */
function userContent(content) {
  if (typeof content === "string") return [textBlock(content)];
  if (Array.isArray(content)) {
    return content
      .filter((part) => part != null)
      .map((part) => {
        if (part?.type === "image_url") {
          const url = String(part?.image_url?.url || "");
          const block = { type: "image", image: url };
          const mime = dataUrlMime(url);
          if (mime) block.mimeType = mime;
          return block;
        }
        return part;
      });
  }
  if (content != null) {
    return [textBlock(typeof content === "object" ? JSON.stringify(content) : String(content))];
  }
  return [];
}

/** CLI 的 toWireToolOutput：只取文本块、用 \n 拼接。 */
function toolOutputValue(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part?.type === "text")
      .map((part) => String(part?.text || ""))
      .join("\n");
  }
  if (content == null) return "";
  return typeof content === "object" ? JSON.stringify(content) : String(content);
}

/** 非 system 消息 → CC wire 形态（content 恒为块数组）。 */
function convertMessages(messages) {
  // tool_call_id → 工具名 的反查表（tool-result 要回填 toolName；不重命名）
  const toolNames = new Map();
  for (const message of messages) {
    if (String(message?.role) !== "assistant") continue;
    for (const call of Array.isArray(message?.tool_calls) ? message.tool_calls : []) {
      const id = String(call?.id || "");
      if (id) toolNames.set(id, String(call?.function?.name || ""));
    }
  }
  const out = [];
  for (const message of messages) {
    const role = String(message?.role || "");
    if (role === "system" || role === "developer") continue;
    let content;
    if (role === "user") {
      content = userContent(message?.content);
    } else if (role === "assistant") {
      // 次序是硬要求：[reasoning, text, tool-call]——CC 在思考模式下会校验
      // reasoning 是否随历史回传，丢弃或换序会让多轮直接失败
      content = [];
      const reasoning = message?.reasoning_content;
      if (isTruthy(reasoning) && String(reasoning).trim()) {
        content.push({ type: "reasoning", text: String(reasoning) });
      }
      const body = message?.content;
      if (typeof body === "string") {
        if (body) content.push(textBlock(body));
      } else if (Array.isArray(body)) {
        for (const item of body) {
          if (item == null) continue;
          if (item?.type === "text" || item?.type === "reasoning" || item?.type === "tool-call") {
            content.push(item);
          } else {
            content.push(item);
          }
        }
      } else if (body != null) {
        content.push(textBlock(typeof body === "object" ? JSON.stringify(body) : String(body)));
      }
      for (const call of Array.isArray(message?.tool_calls) ? message.tool_calls : []) {
        const callId = String(call?.id || "");
        let input = {};
        const args = call?.function?.arguments;
        if (typeof args === "string") {
          try {
            const parsed = JSON.parse(args);
            input = parsed && typeof parsed === "object" ? parsed : {};
          } catch {
            input = {};
          }
        } else if (args && typeof args === "object") {
          input = args;
        }
        content.push({
          type: "tool-call",
          toolCallId: callId,
          toolName: String(call?.function?.name || ""),
          input,
        });
      }
    } else if (role === "tool") {
      const callId = String(message?.tool_call_id || "");
      const name = toolNames.get(callId) || String(message?.name || "") || "";
      content = [
        {
          type: "tool-result",
          toolCallId: callId,
          toolName: name,
          output: { type: "text", value: toolOutputValue(message?.content) },
        },
      ];
    } else {
      // 未知 role 兜底：归一成 user（CC 对未知 role 会整条拒）
      const raw = message?.content;
      const text = raw == null ? "" : typeof raw === "object" ? JSON.stringify(raw) : String(raw);
      content = [textBlock(text)];
    }
    const wireRole = role === "user" || role === "assistant" || role === "tool" ? role : "user";
    out.push({ role: wireRole, content });
  }
  return out;
}

/**
 * 会话标识：x-session-id → x-claude-code-session-id → session_id 头 →
 * prompt_cache_key（≥8 字符）→ 按请求内容派生 UUID。
 */
function sessionIdOf(apiKey, model, systemBlocks, messages, promptCacheKey, clientHeaders) {
  const fromHeader = (name) => {
    const value = String(clientHeaders?.[name] || "").trim();
    return value.length >= MIN_SESSION_ID_LENGTH ? value : null;
  };
  const headerSession =
    fromHeader("x-session-id") || fromHeader("x-claude-code-session-id") || fromHeader("session_id");
  if (headerSession) return headerSession;
  if (promptCacheKey && promptCacheKey.length >= MIN_SESSION_ID_LENGTH) return promptCacheKey;

  // 按请求内容派生 UUID（sha1 逐块 \0 分隔，前 16 字节置 UUID 版本位）。
  // 只吃「首个非 user 消息之前的连续 user 文本」：多轮对话的历史会不断增长，
  // 取首轮才能让同一场对话一直映射到同一个 id（长会话的缓存前缀因此稳定）。
  const hasher = createHash("sha1");
  hasher.update(Buffer.concat([
    Buffer.from(String(apiKey), "utf8"),
    Buffer.from([0]),
    Buffer.from(String(model), "utf8"),
    Buffer.from([0]),
  ]));
  for (const block of systemBlocks) {
    if (typeof block?.text === "string") {
      hasher.update(Buffer.concat([Buffer.from(block.text, "utf8"), Buffer.from([0])]));
    }
  }
  for (const message of messages) {
    if (String(message?.role) !== "user") break;
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content) {
      if (part?.type !== "text" || typeof part?.text !== "string") continue;
      hasher.update(Buffer.concat([Buffer.from(part.text, "utf8"), Buffer.from([0])]));
    }
  }
  const bytes = hasher.digest().subarray(0, 16);
  const hex = bytes.toString("hex");
  // 置版本位（v4）与变体位，恒为合法 UUID 形态
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  return uuid;
}

function utcDate() {
  return new Date().toISOString().slice(0, 10);
}

function hasCacheControl(block) {
  return isTruthy(block?.cache_control);
}

/**
 * 构造 POST /alpha/generate。
 *
 * 返回 { url, headers, body }。`clientHeaders` 是入站请求头对象（取
 * x-session-id / x-claude-code-session-id / session_id / x-cmd-zdr）。
 */
export function buildCommandcodeRequest(apiKey, body, clientHeaders = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const model =
    String(body?.model || "").trim() || DEFAULT_MODEL;

  // system 块提到顶层 params.system（绝不留在 messages 里）；非末块补 \n
  const systemBlocks = extractSystemBlocks(messages);
  for (let index = 0; index < systemBlocks.length - 1; index++) {
    if (typeof systemBlocks[index].text === "string") {
      systemBlocks[index].text = `${systemBlocks[index].text}\n`;
    }
  }
  // 没有 system 时发空格占位（硬要求，不是美化）：缺省会让上游注入约
  // 7.5K token 的默认提示词并污染对话
  if (systemBlocks.length === 0) {
    systemBlocks.push(textBlock(" "));
  }
  const promptCacheKey = String(body?.prompt_cache_key || "").trim() || null;
  const ccMessages = convertMessages(messages);
  const sessionId = sessionIdOf(apiKey, model, systemBlocks, messages, promptCacheKey, clientHeaders);

  // 缓存断点：客户端打过就保留；否则 prompt_cache_key 落在 system 最后一块
  const hasCacheMarker =
    systemBlocks.some(hasCacheControl) ||
    ccMessages.some(
      (message) => Array.isArray(message?.content) && message.content.some(hasCacheControl)
    );
  if (promptCacheKey && !hasCacheMarker) {
    const last = systemBlocks[systemBlocks.length - 1];
    if (last && !last.cache_control) last.cache_control = { type: "ephemeral" };
  }

  // max_tokens：min(请求值 || 64000, 200000)（max_completion_tokens 作为别名）
  const requestedMax = Number(body?.max_tokens ?? body?.max_completion_tokens);
  const maxTokens = Math.min(
    Number.isFinite(requestedMax) && requestedMax > 0 ? requestedMax : DEFAULT_MAX_TOKENS,
    MAX_TOKENS_CAP
  );

  const params = {
    model,
    messages: ccMessages,
    max_tokens: maxTokens,
    // CC 上游只支持流：非流式由网关自己缓冲 NDJSON 聚合
    stream: true,
    system: systemBlocks,
  };
  if (body?.temperature != null && typeof body.temperature === "number") {
    params.temperature = body.temperature;
  }
  const effort = String(body?.reasoning_effort || "").trim();
  if (effort) params.reasoning_effort = effort;
  // tools 总是下发（无工具时空数组，不是缺键）；没有 type 字段；名字不重写
  let tools = convertTools(body);
  const choice = convertToolChoice(body?.tool_choice);
  if (choice.disable) {
    // none：清空 tools 且不下发 tool_choice（发 none 会被上游 400）
    tools = [];
  } else if (choice.value) {
    params.tool_choice = choice.value;
  }
  params.tools = tools;

  // 8 键信封：config, memory, taste, skills, permissionMode, [threadId], mode, params
  // memory / taste / skills 恒为字面 null（不是空串、不是省略）
  const envelope = {
    config: {
      // 本地环境字段一律稳定中性值（真实目录会暴露宿主；逐请求变化的字段破坏缓存）
      workingDir: deviceProjectDir(),
      date: utcDate(),
      environment: DEVICE_PLATFORM,
      structure: [],
      isGitRepo: false,
      currentBranch: "",
      mainBranch: "",
      gitStatus: "",
      recentCommits: [],
    },
    memory: null,
    taste: null,
    skills: null,
    permissionMode: "standard",
  };
  // threadId 仅当会话标识是合法 UUID 时插入（非 UUID 整键省略）
  if (isWireUuid(sessionId)) envelope.threadId = sessionId;
  envelope.mode = "agent";
  envelope.params = params;

  const headers = {
    "Content-Type": "application/json",
    ...cliHeaders(apiKey),
    "x-project-slug": slugifyProjectPath(deviceProjectDir()),
    // 字面量字符串 "false"，不是布尔 false
    "x-taste-learning": "false",
    "x-session-id": sessionId,
    Authorization: `Bearer ${String(apiKey).trim()}`,
    traceparent: traceparent(),
  };
  // 条件头 x-cmd-zdr: 1（零数据留存；仅当客户端带了 x-cmd-zdr: 1 时下发）
  if (String(clientHeaders?.["x-cmd-zdr"] || "").trim() === "1") {
    headers["x-cmd-zdr"] = "1";
  }
  return { url: apiUrl(GENERATE_PATH), headers, body: envelope };
}

/**
 * 聊天：构造 8 键信封 → POST /alpha/generate（先 best-effort 上报指纹）。
 *
 * 返回 fetch Response（NDJSON 原样透传；OpenAI 转换见 commandcodeNdjsonToOpenAI）。
 */
export async function callCommandcodeChat({ token, bodyBuffer, clientHeaders = null, modelId }) {
  let body;
  try {
    body = JSON.parse(bodyBuffer.toString("utf8"));
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
  const apiKey = String(token || "").trim();
  if (!commandcodeShapeOk(apiKey)) {
    throw new Error(
      `Command Code API Key 形态不对（应为 ${KEY_PREFIX} 开头，当前 ${masked(apiKey)}）：请在 commandcode.ai/studio 重新获取后重新粘贴`
    );
  }
  // 形态不对的模型名就地归一（空值给默认模型）
  if (!body.model) body.model = modelId || DEFAULT_MODEL;
  // 发正式请求前先确保伪装已就位（best-effort：失败只告警，绝不影响生成）
  await ensureCommandcodeInitialized(apiKey);
  const built = buildCommandcodeRequest(apiKey, body, clientHeaders || {});
  const res = await fetchWithHeadersTimeout(built.url, {
    method: "POST",
    headers: built.headers,
    body: JSON.stringify(built.body),
  });
  // /alpha/generate 的 HTTP 层只承载参数级失败；认证/限流/余额都在流内
  if (!res.ok) {
    const status = res.status;
    if (status === 401 || status === 403) {
      throw new Error(`Command Code 登录态已失效或被拒（HTTP ${status}）：请重新粘贴 ${KEY_PREFIX} 开头的 key`);
    }
    const text = await res.text().catch(() => "");
    throw new Error(`Command Code 返回 HTTP ${status}${text ? `：${text.slice(0, 200)}` : ""}`);
  }
  return res;
}

// ── NDJSON → OpenAI chat SSE ─────────────────────────────────

// 上游错误事件 → 下行 (status, error.type)（参考 CC_STATUS_MAP 逐条同款）。
// 402 付费失败映射 429、403 权限/风控映射 401 是有意的下游语义。
function mapCcStatus(status) {
  switch (status) {
    case 400:
    case 422:
      return [400, "invalid_request_error"];
    case 401:
    case 403:
      return [401, "authentication_error"];
    case 402:
      return [429, "rate_limit_error"];
    case 404:
      return [404, "not_found"];
    case 429:
      return [429, "rate_limit_error"];
    case 500:
    case 502:
      return [502, "upstream_error"];
    case 503:
      return [503, "temporarily_unavailable"];
    default:
      return [502, "upstream_error"];
  }
}

// 上游 finishReason → 内部词表（照抄参考 mapFinishReason）。
// length 家族不止 length 一个值：max_output_tokens 与
// model_context_window_exceeded 都是「输出被截断」，折成 stop 等于把半截
// 回答谎报成完整回答。裸 error 与 network/connection/upstream-error 一族
// 并进 upstream_error（可重试的连接失败，不是合法 finish_reason）。
function mapFinishReason(reason) {
  const value = String(reason || "").trim().toLowerCase();
  if (!value) return "stop";
  if (["tool-calls", "tool_calls", "tool_use"].includes(value)) return "tool_calls";
  if (["length", "max_tokens", "max_output_tokens", "model_context_window_exceeded"].includes(value)) {
    return "length";
  }
  if (value === "error") return "upstream_error";
  if (/^(network|connection|upstream)[-_\s]?error$/.test(value)) return "upstream_error";
  return value;
}

// 内部词表 → 真正下发的 finish_reason（照抄参考 toOpenAIFinishReason）。
// pause_turn 在 Chat 侧折 length；不认识的折 stop（上游确实发过 finish）。
function toOpenAIFinishReason(reason) {
  if (reason === "pause_turn") return "length";
  return ["stop", "length", "tool_calls", "content_filter", "function_call"].includes(reason)
    ? reason
    : "stop";
}

// message 里的 `<NNN>` 前缀（参考 parseEmbeddedErrorJSON(message)?.status）
function embeddedStatus(message) {
  const match = String(message || "").trim().match(/^<(\d{3})/);
  return match ? Number(match[1]) : null;
}

// 上游 usage → chat 口径。inputTokens 是总数（含缓存），可直接沿用；
// outputTokens === 0 时清零 input/cached：上游异常时的 0 输出不该产生一笔
// 输入计费（参考同款防误计费规则）。
function normalizedUsage(usage) {
  const numOf = (keys) => {
    for (const key of keys) {
      const value = Number(usage?.[key]);
      if (Number.isFinite(value)) return Math.trunc(value);
    }
    return 0;
  };
  let input = numOf(["inputTokens"]);
  let output = numOf(["outputTokens", "completionTokens"]);
  let cached = numOf(["cachedInputTokens", "cacheReadTokens"]);
  if (output === 0) {
    input = 0;
    cached = 0;
  }
  if (output < 0) {
    output = 0;
    input = 0;
    cached = 0;
  }
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    prompt_tokens_details: { cached_tokens: cached },
  };
}

/**
 * Command Code NDJSON → OpenAI chat SSE（TransformStream）。
 *
 * 事件折法（逐条对照参考 createSseTranslator）：
 *   start/start-step/text-start/text-end/reasoning-start/reasoning-end/
 *   tool-input-start/tool-input-delta/tool-input-end/tool-error/provider-metadata
 *     → 信号，无用户可见内容，忽略
 *   text-delta → delta.content（text 为主、兼容 delta）
 *   reasoning-delta → delta.reasoning_content（只取 text，不读 delta）
 *   tool-call → tool_calls 帧（id/name/arguments 一次给全，整体事件）
 *   finish-step → 记「见过完成信号」+ finishReason/usage（不发帧）
 *   finish → 终态：finish 帧 + usage 帧 + [DONE]
 *   error → 错误帧（+ [DONE]），按 CC_STATUS_MAP 折 error.type
 *
 * 收尾契约：没有完成信号就 EOF 按「响应被截断」报错，不补 finish_reason；
 * 零输出按错误收尾（防下游把空回答记成成功计费）；错误帧前不补 usage 帧
 * （带 usage 且 choices 为空的帧是收尾帧形态，部分客户端据此判定流已结束）。
 */
export function commandcodeNdjsonToOpenAI(stream, model) {
  if (!stream) return stream;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  let tail = "";
  let started = false;
  let finished = false;
  let sawFinish = false;
  let stepFinishReason = null;
  let toolIndex = 0;
  let usage = null;

  const deltaFrame = (delta) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: null }],
    })}\n\n`;

  const start = () => {
    if (started) return "";
    started = true;
    return deltaFrame({ role: "assistant", content: "" });
  };

  const failMessage = (message, kind, status, code = null) => {
    if (finished) return "";
    finished = true;
    const error = { message, type: kind, status };
    if (code) error.code = code;
    const frame = { error };
    if (status === 429) frame.retry_after = 30; // 限流必须带 retry_after（参考同款）
    return `data: ${JSON.stringify(frame)}\n\n`;
  };

  const complete = (reason) => {
    if (finished) return "";
    // 先判连接失败族，再判零输出：provider 报连接失败时「零输出」只是表象
    if (reason === "upstream_error") {
      return failMessage(
        "上游报告连接失败（provider reported an upstream connection failure）",
        "upstream_error",
        502
      );
    }
    if (!started) {
      return failMessage("上游返回空响应（没有任何内容事件）", "rate_limit_error", 429);
    }
    finished = true;
    let out = start();
    out += `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: toOpenAIFinishReason(reason) }],
    })}\n\n`;
    out += `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [],
      usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })}\n\n`;
    out += "data: [DONE]\n\n";
    return out;
  };

  const fail = (event) => {
    if (finished) return "";
    const error = isTruthy(event?.error) ? event.error : null;
    let message = String(error?.message || event?.message || "").trim() || "上游流式返回错误";
    // 状态码取值链：message 里的 <NNN> 前缀优先，其次 error.statusCode，回落 502
    const reported = embeddedStatus(message) ?? Number(error?.statusCode ?? NaN);
    const code = [error?.code, event?.code].find((value) => isTruthy(value));
    const [status, kind] = mapCcStatus(Number.isFinite(reported) ? reported : null);
    return failMessage(message, kind, status, code ? String(code) : null);
  };

  const consume = (event) => {
    if (finished || !event || typeof event !== "object") return "";
    const kind = String(event?.type || "").toLowerCase();
    switch (kind) {
      // 信号类事件：无用户可见内容（与参考的静默列表逐字对齐）
      case "start":
      case "start-step":
      case "text-start":
      case "text-end":
      case "reasoning-start":
      case "reasoning-end":
      case "tool-input-start":
      case "tool-input-delta":
      case "tool-input-end":
      case "tool-error":
      case "provider-metadata":
        return "";
      case "text-delta": {
        const text = String(event?.text ?? event?.delta ?? "");
        if (!text) return "";
        return start() + deltaFrame({ content: text });
      }
      case "reasoning-delta": {
        const text = String(event?.text ?? "");
        if (!text) return "";
        return start() + deltaFrame({ reasoning_content: text });
      }
      case "tool-call": {
        const rawId = String(event?.toolCallId || "");
        const callId = rawId || `call_${randomUUID()}`;
        const name = String(event?.toolName || "");
        const input = event?.input;
        const argumentsText =
          typeof input === "string" ? input : input == null ? "{}" : JSON.stringify(input);
        const index = toolIndex;
        toolIndex += 1;
        return (
          start() +
          deltaFrame({
            tool_calls: [{ index, id: callId, type: "function", function: { name, arguments: argumentsText } }],
          })
        );
      }
      case "finish-step": {
        // 单步结束：只算「见过完成信号」，帧由 finish 或缺席时的 EOF 出
        sawFinish = true;
        const reason = isTruthy(event?.finishReason) ? String(event.finishReason) : "";
        if (reason.trim()) stepFinishReason = mapFinishReason(reason);
        if (event?.usage && typeof event.usage === "object") usage = normalizedUsage(event.usage);
        return "";
      }
      case "finish": {
        sawFinish = true;
        // 参考的取值链：finish-step 的 finishReason 优先，其次 finish 自己的
        let reason;
        if (stepFinishReason) {
          reason = stepFinishReason;
        } else {
          const raw = String(event?.finishReason || "").trim();
          reason = raw ? mapFinishReason(raw) : "stop";
        }
        if (event?.totalUsage && typeof event.totalUsage === "object") usage = normalizedUsage(event.totalUsage);
        else if (event?.usage && typeof event.usage === "object") usage = normalizedUsage(event.usage);
        return complete(reason);
      }
      case "error":
        return fail(event);
      default:
        // 未知事件：忽略（事件词表漂移时上游行为与参考一致地静默）
        return "";
    }
  };

  /** 一行是否要交给解析器（空行 / [DONE] / : 注释行都不是事件）。 */
  const keepLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed === "[DONE]" || trimmed.startsWith(":")) return null;
    return trimmed;
  };

  const consumeLines = (text, emit) => {
    tail += text;
    let index;
    while ((index = tail.indexOf("\n")) >= 0) {
      const line = keepLine(tail.slice(0, index));
      tail = tail.slice(index + 1);
      if (line) {
        try {
          const out = consume(JSON.parse(line));
          if (out) emit(out);
        } catch {
          // 非 JSON 行忽略
        }
      }
      if (finished) return;
    }
  };

  return stream.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        if (finished) return;
        consumeLines(decoder.decode(chunk, { stream: true }), (out) => controller.enqueue(encoder.encode(out)));
      },
      flush(controller) {
        if (finished) return;
        // EOF：冲刷残留半行（上游最后一帧没带收尾换行是真实形态）
        const rest = keepLine(tail);
        tail = "";
        if (rest) {
          try {
            const out = consume(JSON.parse(rest));
            if (out) controller.enqueue(encoder.encode(out));
          } catch {
            // 非 JSON 行忽略
          }
        }
        if (finished) return;
        if (!sawFinish) {
          // 一个完成信号都没有：上游契约里就是「没走完」，不补 finish_reason
          controller.enqueue(
            encoder.encode(
              failMessage("上游流在收到完成事件之前结束（响应被截断）", "upstream_error", 502)
            )
          );
          return;
        }
        const out = complete(stepFinishReason || "stop");
        if (out) controller.enqueue(encoder.encode(out));
      },
    })
  );
}

// ── 模型目录（GET /provider/v1/models，5 分钟缓存 + 内置 26 项兜底）──

// 内置兜底清单（参考实现 MODELS 的逐项复刻：id + 展示名；id 改一个字母就
// 等于换模型，逐字保留）
const FALLBACK_MODELS = [
  ["claude-sonnet-4-6", "Claude Sonnet 4.6"],
  ["claude-opus-4-8", "Claude Opus 4.8"],
  ["claude-opus-4-7", "Claude Opus 4.7"],
  ["claude-haiku-4-5-20251001", "Claude Haiku 4.5"],
  ["gpt-5.5", "GPT-5.5"],
  ["gpt-5.4", "GPT-5.4"],
  ["gpt-5.4-mini", "GPT-5.4 Mini"],
  ["gpt-5.3-codex", "GPT-5.3 Codex"],
  ["deepseek/deepseek-v4-pro", "DeepSeek V4 Pro"],
  ["deepseek/deepseek-v4-flash", "DeepSeek V4 Flash"],
  ["moonshotai/Kimi-K2.6", "Kimi K2.6"],
  ["moonshotai/Kimi-K2.5", "Kimi K2.5"],
  ["zai-org/GLM-5.1", "GLM 5.1"],
  ["zai-org/GLM-5", "GLM 5"],
  ["MiniMaxAI/MiniMax-M3", "MiniMax M3"],
  ["MiniMaxAI/MiniMax-M2.7", "MiniMax M2.7"],
  ["MiniMaxAI/MiniMax-M2.5", "MiniMax M2.5"],
  ["Qwen/Qwen3.6-Max-Preview", "Qwen 3.6 Max Preview"],
  ["Qwen/Qwen3.6-Plus", "Qwen 3.6 Plus"],
  ["Qwen/Qwen3.7-Max", "Qwen 3.7 Max"],
  ["stepfun/Step-3.7-Flash", "Step 3.7 Flash"],
  ["stepfun/Step-3.5-Flash", "Step 3.5 Flash"],
  ["xiaomi/mimo-v2.5-pro", "MiMo V2.5 Pro"],
  ["xiaomi/mimo-v2.5", "MiMo V2.5"],
  ["google/gemini-3.5-flash", "Gemini 3.5 Flash"],
  ["google/gemini-3.1-flash-lite", "Gemini 3.1 Flash Lite"],
];

const CATALOG_TTL_MS = 5 * 60_000;
let catalog = { models: null, fetchedAt: 0 };

/** 图片输入声明：只有规格点名的几支（vision / mimo-v2.5 / kimi-k2.5）。 */
function supportsImages(idValue) {
  const lowered = idValue.toLowerCase();
  return lowered.includes("vision") || lowered.includes("mimo-v2.5") || lowered.includes("kimi-k2.5");
}

function mapCatalogEntry(row) {
  const idValue = String(row?.id || "").trim();
  if (!idValue) return null;
  return {
    id: idValue,
    name: String(row?.name || "").trim() || idValue,
  };
}

/**
 * 模型目录（GET /provider/v1/models）。响应 {data:[…]} 或裸数组。
 * 失败时**保留现有清单**（已拉到的远程清单优先，其次内置兜底）。
 */
export async function commandcodeModels(token) {
  const apiKey = String(token || "").trim();
  if (!commandcodeShapeOk(apiKey)) {
    throw new Error(`Command Code API Key 形态不对（应为 ${KEY_PREFIX} 开头）：请重新粘贴`);
  }
  const res = await directFetch(apiUrl(MODELS_PATH), {
    headers: cliHeaders(apiKey),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Command Code 模型目录返回 HTTP ${res.status}（保留现有清单）`);
  const json = await res.json().catch(() => null);
  const rows = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
  const models = rows.map(mapCatalogEntry).filter(Boolean);
  if (models.length === 0) {
    throw new Error("Command Code 模型目录为空或格式不认识（保留现有清单）");
  }
  catalog = { models, fetchedAt: Date.now() };
  return models;
}

/** 当前模型清单（内存 → 内置兜底；永远非空）。 */
export function commandcodeModelList() {
  if (catalog.models && catalog.models.length > 0) return catalog.models;
  return FALLBACK_MODELS.map(([idValue, name]) => ({ id: idValue, name }));
}

// ── key 探活（GET /alpha/billing/credits）────────────────────

/**
 * key 探活（401/403 即无效）。
 *
 * 为什么用 billing 而不是随便一个需要鉴权的端点：`/alpha/generate` 会把
 * 一次**真实生成**的额度花掉；billing 是只读的额度/滚动窗口查询，对账号
 * 零副作用。
 *
 * 返回 { valid: true } | { valid: false, reason } | { unknown: reason }
 * （判不出来时按可用放行：一次上游抖动不该让用户加不进账号）。
 */
export async function probeCommandcodeKey(rawKey) {
  const apiKey = String(rawKey || "").trim();
  if (!commandcodeShapeOk(apiKey)) {
    return { valid: false, reason: `应以 ${KEY_PREFIX} 开头、只含字母数字与 _ -` };
  }
  try {
    const res = await directFetch(apiUrl(BILLING_CREDITS_PATH), {
      headers: cliHeaders(apiKey),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) return { valid: false, reason: `上游返回 HTTP ${res.status}` };
    if (res.ok) return { valid: true };
    return { unknown: `上游返回 HTTP ${res.status}` };
  } catch (err) {
    return { unknown: `探活请求失败：${err?.message || err}` };
  }
}

// ── 余额 / 套餐倍率（GET /alpha/billing/credits + /alpha/billing/subscriptions）──

const BILLING_SUBSCRIPTIONS_PATH = "/alpha/billing/subscriptions";

/**
 * 套餐倍率表（**支付价 / 额度**，沿用仓库约定「越大越贵」，同 OpenCode 口径）。
 *
 * 数据源是官方文档四个套餐页（docs/plans/go|goat|pro|max）：
 *   · Go      $1/月   → $10 额度（10x multiplier）  → 0.1
 *   · GOAT    $10/月  → $100 额度（10x multiplier） → 0.1
 *   · Pro     $20/月  → $110 额度                   → ≈0.1818
 *   · Max 10x $100/月 → $150 额度                   → ≈0.6667
 *   · Max 20x $200/月 → $300 额度                   → ≈0.6667
 * planId 形态对齐上游 /alpha/billing/subscriptions 的 data.planId；
 * BYOK / Team 档上游不公布价格，倍率保持 null（前端显示未公布）。
 */
const PLAN_MONTHLY_CAPS_FALLBACK = {
  "individual-go": 10,
  "individual-goat": 70,
  "individual-pro": 30,
  "individual-pro-v1": 80,
  "individual-max": 150,
  "individual-ultra": 300,
  "teams-pro": 40,
};

/** planId → { label, pay: 月付价(USD), credits: 月额度(USD) }（文档 2026-11 快照，抓取失败兜底）。 */
const PLAN_RATES_FALLBACK = {
  "individual-go": { label: "Go", pay: 1, credits: 10 },
  "individual-goat": { label: "GOAT", pay: 10, credits: 100 },
  "individual-pro": { label: "Pro", pay: 20, credits: 110 },
  "individual-pro-v1": { label: "Pro (Legacy)", pay: 20, credits: 80 },
  "individual-max": { label: "Max 10x", pay: 100, credits: 150 },
  "individual-ultra": { label: "Max 20x", pay: 200, credits: 300 },
  "individual-provider": { label: "BYOK", pay: null, credits: null },
  "teams-pro": { label: "Team Pro", pay: null, credits: 40 },
};

const PLAN_LABELS_FALLBACK = Object.fromEntries(
  Object.entries(PLAN_RATES_FALLBACK).map(([id, v]) => [id, v.label])
);

/** 文档页抓取缓存（30 分钟；与 OpenCode 定价页抓取同频）。 */
const PLAN_RATES_TTL_MS = 30 * 60_000;
let planRatesCache = { rates: null, fetchedAt: 0, source: "bundled" };

function roundMoney(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 10000) / 10000 : 0;
}

/**
 * 从一个套餐文档页的纯文本里抽「支付价 / 月额度 / 窗口限额」。
 * 页面措辞分两代，都兼容：
 *   · Go：`The Go plan is the $1/month ... Your $1 buys $10 of credits`
 *   · GOAT/Pro/Max：`$10/month | up to $100 of credits`、`$100/month · $150 of credits`
 * 抽不出来返回 null（由兜底表补位）。
 */
function parsePlanPage(text) {
  const t = String(text || "").replace(/\s+/g, " ");
  const price = t.match(/\$(\d+(?:\.\d+)?)\s*\/\s*month/)?.[1];
  const credits =
    t.match(/\$(\d+(?:\.\d+)?)\s*(?:of|in)\s*credits/)?.[1] || null;
  const limits = {
    fiveHour: t.match(/5-hour limit\s*-?\s*(?:up to\s*)?\$(\d+(?:\.\d+)?)/)?.[1],
    weekly: t.match(/Weekly limit\s*-?\s*(?:up to\s*)?\$(\d+(?:\.\d+)?)/)?.[1],
    monthly: t.match(/Monthly limit\s*-?\s*(?:up to\s*)?\$(\d+(?:\.\d+)?)/)?.[1],
  };
  if (price == null || credits == null) return null;
  const pay = Number(price);
  const credit = Number(credits);
  if (!Number.isFinite(pay) || !Number.isFinite(credit) || credit <= 0) return null;
  return {
    label: t.match(/The (\w+) plan is the/i)?.[1] || null,
    pay,
    credits: credit,
    multiplier: Math.round((pay / credit) * 10000) / 10000,
    limits: Object.fromEntries(
      Object.entries(limits).map(([k, v]) => [k, v == null ? null : Number(v)])
    ),
  };
}

async function fetchPlanPageText(url) {
  const res = await directFetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ");
}

/**
 * 实时抓取官方文档四个套餐页，得到各套餐「支付价 / 额度 / 倍率 / 窗口限额」。
 * 任一关键页解析失败就整体回落内置表（抓取是增强，不是依赖）。
 * 返回 { rates: { planId: { label, pay, credits, multiplier, limits } }, source: "live"|"bundled" }。
 */
export async function fetchCommandCodePlanRates() {
  if (planRatesCache.rates && Date.now() - planRatesCache.fetchedAt < PLAN_RATES_TTL_MS) {
    return { rates: planRatesCache.rates, source: planRatesCache.source };
  }
  const rates = {};
  try {
    const pages = [
      ["individual-go", "https://commandcode.ai/docs/plans/go"],
      ["individual-goat", "https://commandcode.ai/docs/plans/goat"],
      ["individual-pro", "https://commandcode.ai/docs/plans/pro"],
      // Max 一页承载两档：Max 10x 取第一组价格；Max 20x 用内置价（同页第二档）
      ["individual-max", "https://commandcode.ai/docs/plans/max"],
    ];
    const results = await Promise.all(
      pages.map(async ([planId, url]) => [planId, parsePlanPage(await fetchPlanPageText(url))])
    );
    for (const [planId, parsed] of results) {
      if (parsed) rates[planId] = parsed;
    }
    if (rates["individual-max"]) {
      const m20 = PLAN_RATES_FALLBACK["individual-ultra"];
      rates["individual-ultra"] = {
        ...rates["individual-max"],
        label: m20.label,
        pay: m20.pay,
        credits: m20.credits,
        multiplier: Math.round((m20.pay / m20.credits) * 10000) / 10000,
        // Max 页只给 10x 的窗口限额（20x 是 10x 的两倍但不逐行列）；置空防误用
        limits: null,
      };
    }
    if (!rates["individual-go"] || !rates["individual-goat"]) throw new Error("关键套餐页解析失败");
  } catch {
    for (const [planId, v] of Object.entries(PLAN_RATES_FALLBACK)) {
      rates[planId] = {
        label: v.label,
        pay: v.pay,
        credits: v.credits,
        multiplier: v.pay && v.credits ? Math.round((v.pay / v.credits) * 10000) / 10000 : null,
        limits: null,
      };
    }
  }
  // 补标签与缺省字段（labels 用内置表；Go 页面解析出的 label 仅作参考）
  for (const [planId, rate] of Object.entries(rates)) {
    rate.label = PLAN_LABELS_FALLBACK[planId] || rate.label || planId.replace(/^individual-/, "");
    if (!Number.isFinite(rate.multiplier) && rate.pay && rate.credits) {
      rate.multiplier = Math.round((rate.pay / rate.credits) * 10000) / 10000;
    }
  }
  planRatesCache = {
    rates,
    source: rates["individual-go"]?.limits?.monthly != null ? "live" : "bundled",
    fetchedAt: Date.now(),
  };
  return { rates: planRatesCache.rates, source: planRatesCache.source };
}

/**
 * Command Code 余额（积分页用）。
 *
 * · GET /alpha/billing/credits：monthlyCredits（剩余，$ 计）、purchasedCredits
 *   （充值额度）、windowLimits.fiveHour / weekly（滚动窗口 cap/used/resetAt）；
 * · GET /alpha/billing/subscriptions：data.planId（套餐）+ currentPeriodEnd（月重置）。
 * 套餐倍率从文档四页抓取（fetchCommandCodePlanRates），随套餐不同自动变化。
 */
export async function commandcodeBalance(rawKey) {
  const apiKey = String(rawKey || "").trim();
  if (!commandcodeShapeOk(apiKey)) {
    return { error: `Command Code API Key 形态不对（应为 ${KEY_PREFIX} 开头）` };
  }
  let creditsData;
  let subData = null;
  try {
    const creditsRes = await directFetch(apiUrl(BILLING_CREDITS_PATH), {
      headers: cliHeaders(apiKey),
      signal: AbortSignal.timeout(10_000),
    });
    if (creditsRes.status === 401 || creditsRes.status === 403) {
      return { error: "Command Code API Key 无效或已过期，请重新粘贴" };
    }
    if (!creditsRes.ok) return { error: `Command Code 额度接口返回 HTTP ${creditsRes.status}` };
    creditsData = await creditsRes.json().catch(() => null);
    if (!creditsData) return { error: "Command Code 额度接口响应不是 JSON" };
    const subRes = await directFetch(apiUrl(BILLING_SUBSCRIPTIONS_PATH), {
      headers: cliHeaders(apiKey),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (subRes?.ok) subData = await subRes.json().catch(() => null);
  } catch (err) {
    return { error: `Command Code 额度查询失败：${err?.message || err}` };
  }

  const planId = subData?.data?.planId || null;
  const currentPeriodEnd = subData?.data?.currentPeriodEnd || null;
  const { rates, source } = await fetchCommandCodePlanRates();
  const rate = (planId && rates[planId]) || null;
  const planLabel =
    rate?.label || (planId ? PLAN_LABELS_FALLBACK[planId] || planId.replace(/^individual-/, "") : "Command Code");

  const windowLimits = creditsData?.windowLimits || {};
  const credits = creditsData?.credits || {};
  const quotas = {};

  // 滚动窗口（5h / 周）——美元计
  for (const [key, name] of [
    ["fiveHour", "5小时窗口"],
    ["weekly", "周窗口"],
  ]) {
    const w = windowLimits[key];
    if (!w || typeof w !== "object") continue;
    const cap = Number(w.cap) || 0;
    const used = roundMoney(w.used);
    quotas[name] = {
      used,
      total: cap,
      remaining: Math.max(0, roundMoney(cap - used)),
      resetAt: w.resetAt || null,
    };
  }

  // 月度额度（订阅主额度）
  if (credits.monthlyCredits != null) {
    const remaining = roundMoney(credits.monthlyCredits);
    const total = Number(credits.monthlyCreditsGranted) || PLAN_MONTHLY_CAPS_FALLBACK[planId] || Math.ceil(remaining) || 10;
    quotas["月度额度"] = {
      used: Math.max(0, roundMoney(total - remaining)),
      total: roundMoney(total),
      remaining,
      resetAt: currentPeriodEnd,
    };
  }

  // 充值额度（永不过期）
  const purchased = Number(credits.purchasedCredits) || 0;
  if (purchased > 0) {
    quotas["充值额度"] = { used: 0, total: roundMoney(purchased), remaining: roundMoney(purchased), resetAt: null };
  }

  return {
    plan: planLabel,
    planId,
    credits: quotas["月度额度"]?.remaining ?? (purchased > 0 ? roundMoney(purchased) : null),
    quotas,
    planCostRatio: rate?.multiplier ?? null,
    note:
      rate?.multiplier != null
        ? `套餐倍率（支付价/额度）：${rate.multiplier}x（$${rate.pay}/月 → $${rate.credits} 额度${rate.limits?.monthly ? `，月上限 $${rate.limits.monthly}` : ""}）· 倍率来源：${source === "live" ? "官方文档实时抓取" : "内置表"}`
        : "该套餐未公开定价，倍率未公布",
  };
}
