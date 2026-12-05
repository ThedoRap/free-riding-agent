/**
 * icons.js — 内联 SVG 图标库（无外链、无字体，满足零依赖与 CDN 禁令）。
 */

const PATHS = {
  activity: '<path d="M3 12h4l2.5-7 5 14 2.5-7H21"/>',
  alert: '<path d="M10.3 3.9 1.9 18a2 2 0 0 0 1.7 3h16.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  arrowLeft: '<path d="M19 12H5"/><path d="m11 18-6-6 6-6"/>',
  arrowRight: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
  check: '<path d="m20 6-11 11-5-5"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  chevronRight: '<path d="m9 6 6 6-6 6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  cloud: '<path d="M17.5 19H7a5 5 0 1 1 .8-9.9A6 6 0 0 1 19 11.5a3.8 3.8 0 0 1-1.5 7.5Z"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>',
  database: '<ellipse cx="12" cy="5.5" rx="8" ry="3.2"/><path d="M4 5.5v6c0 1.8 3.6 3.2 8 3.2s8-1.4 8-3.2v-6"/><path d="M4 11.5v6c0 1.8 3.6 3.2 8 3.2s8-1.4 8-3.2v-6"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  external: '<path d="M14 4h6v6"/><path d="M20 4 10 14"/><path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/>',
  eye: '<path d="M2.2 12S5.8 5.5 12 5.5 21.8 12 21.8 12 18.2 18.5 12 18.5 2.2 12 2.2 12Z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="m3 3 18 18"/><path d="M10.6 6.1A9.8 9.8 0 0 1 12 6c6.2 0 9.8 6 9.8 6a17 17 0 0 1-3.2 3.9"/><path d="M6.6 6.7A16.7 16.7 0 0 0 2.2 12S5.8 18 12 18a9.6 9.6 0 0 0 4.3-1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/>',
  key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 8.8-8.8"/><path d="m16 7 3 3"/><path d="m19 4 2 2"/>',
  layers: '<path d="m12 2.8 9 5-9 5-9-5 9-5Z"/><path d="m3 12.5 9 5 9-5"/><path d="m3 17.2 9 5 9-5"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.1 0l-2 2a5 5 0 0 0 7.1 7.1l1.1-1.1"/>',
  lock: '<rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  // 手机：用于「短信验证码」这类登录方式的语义图标（见 components/login-ui.js）
  phone: '<rect x="6.5" y="2.5" width="11" height="19" rx="2.6"/><path d="M10.5 18.5h3"/>',
  // 插头：账号页空状态用（此前 icon("plug") 返回空串 → 空状态缺图标）
  plug: '<path d="M9 2v6"/><path d="M15 2v6"/><path d="M6 8h12v3a6 6 0 0 1-6 6 6 6 0 0 1-6-6V8Z"/><path d="M12 17v5"/>',
  refresh: '<path d="M20 6v5h-5"/><path d="M4 18v-5h5"/><path d="M6.1 9a7 7 0 0 1 11.3-2.2L20 11"/><path d="M17.9 15a7 7 0 0 1-11.3 2.2L4 13"/>',
  rocket: '<path d="M4.5 16.5c-1.5 1.3-2 5-2 5s3.7-.5 5-2c.7-.9.7-2.2-.1-3-.8-.8-2-.8-2.9-.1Z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.9A12.8 12.8 0 0 1 21.2 2.8c0 2.4-.8 7.3-5.3 10.2A22 22 0 0 1 12 15Z"/><path d="M9 12H4s.6-3.2 2-4c1.5-.9 5 0 5 0"/><path d="M12 15v5s3.2-.6 4-2c.9-1.5 0-5 0-5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/>',
  // 排序（上下箭头按长度递减）与筛选（漏斗）—— 模型页的排序下拉与标签筛选栏用
  sort: '<path d="M7 4v16"/><path d="m4 17 3 3 3-3"/><path d="M17 20V4"/><path d="m14 7 3-3 3 3"/>',
  filter: '<path d="M3 5h18l-7 8v6l-4-2v-4L3 5Z"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01"/><path d="M7 16.5h.01"/>',
  shield: '<path d="M12 3 20 6v5.5c0 4.7-3.4 8.1-8 9.5-4.6-1.4-8-4.8-8-9.5V6l8-3Z"/><path d="m9 12 2 2 4-4"/>',
  sparkles: '<path d="m12 3 1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6L12 3Z"/><path d="m19 14 .9 2.1L22 17l-2.1.9L19 20l-.9-2.1L16 17l2.1-.9L19 14Z"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3"/><path d="M13 15h4"/>',
  trash: '<path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="m19 6-1 14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1L5 6"/><path d="M10 11v5"/><path d="M14 11v5"/>',
  users: '<path d="M16 21v-1.8a4.2 4.2 0 0 0-4.2-4.2H6.2A4.2 4.2 0 0 0 2 19.2V21"/><circle cx="9" cy="7.6" r="3.6"/><path d="M22 21v-1.8a4.2 4.2 0 0 0-3.1-4.05"/><path d="M16.4 4.15a4.2 4.2 0 0 1 0 7.7"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  zap: '<path d="M13 2 4.5 13.5H11l-1 8.5 9.5-12H13l0-8Z"/>',
};

const PLATFORM_PATHS = {
  cloudflare: '<path d="M17.5 19H7a5 5 0 1 1 .8-9.9A6 6 0 0 1 19 11.5a3.8 3.8 0 0 1-1.5 7.5Z"/>',
  vercel: '<path d="M12 3 22 21H2L12 3Z"/>',
  deno: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3"/><path d="M13 15h4"/>',
  custom: '<path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.1 0l-2 2a5 5 0 0 0 7.1 7.1l1.1-1.1"/>',
};

export function icon(name, size = 18) {
  const path = PATHS[name];
  if (!path) return "";
  return `<svg class="icon" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

export function platformIcon(platform, size = 20) {
  const path = PLATFORM_PATHS[platform] || PLATFORM_PATHS.cloudflare;
  const filled = platform === "vercel";
  return `<svg class="icon" viewBox="0 0 24 24" width="${size}" height="${size}" fill="${filled ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

export const PLATFORM_META = {
  cloudflare: { label: "Cloudflare Relay", short: "Cloudflare", tone: "cloudflare" },
  vercel: { label: "Vercel Relay", short: "Vercel", tone: "vercel" },
  deno: { label: "Deno Relay", short: "Deno", tone: "deno" },
  custom: { label: "自定义中继", short: "Custom", tone: "custom" },
  vps: { label: "VPS 中继", short: "VPS", tone: "custom" },
  socks: { label: "SOCKS5 代理", short: "SOCKS5", tone: "custom" },
};

export const PROVIDER_META = {
  "codebuddy-cn": { label: "CodeBuddy CN", short: "CN", tone: "cn" },
  "codebuddy-intl": { label: "CodeBuddy International", short: "INTL", tone: "intl" },
  "zcode-zai": { label: "ZCode Z.AI", short: "Z.AI", tone: "zc" },
  "zcode-bigmodel": { label: "ZCode BigModel", short: "BIG", tone: "zc" },
  loomy: { label: "Loomy", short: "LOOMY", tone: "lo" },
  minimax: { label: "MiniMax Code", short: "MM", tone: "mm" },
  catpaw: { label: "CatPaw", short: "CAT", tone: "cp" },
  xiaohuanxiong: { label: "小浣熊", short: "XHX", tone: "xh" },
  trae: { label: "Trae Work", short: "TRAE", tone: "tr" },
  custom: { label: "自定义渠道", short: "CUSTOM", tone: "cu" },
  qoder: { label: "Qoder", short: "QODER", tone: "qd" },
  "qoder-cn": { label: "Qoder 国内版", short: "QD-CN", tone: "qd" },
  "qoder-intl": { label: "Qoder 国际版", short: "QD-INTL", tone: "qd" },
  qwenwork: { label: "QwenWork", short: "QW", tone: "qw" },
  dumate: { label: "百度搭子", short: "DM", tone: "dm" },
  "doubao-work": { label: "豆包工作", short: "DB", tone: "db" },
  teleagent: { label: "TeleAgent", short: "TA", tone: "ta" },
  "cline-free": { label: "Cline Free", short: "CL-F", tone: "cl" },
  "cline-pass": { label: "Cline Pass", short: "CL-P", tone: "cl" },
  "autoclaw-cn": { label: "AutoClaw CN", short: "AC-CN", tone: "ac" },
  "autoclaw-global": { label: "AutoClaw Global", short: "AC-GL", tone: "ac" },
  "opencode-go": { label: "OpenCode Go", short: "OCG", tone: "oc" },
  "opencode-zen": { label: "OpenCode Zen", short: "OCZ", tone: "oc" },
  // ★ 2026-11-22：免密钥渠道（独立名称与 tone，避免与付费 OpenCode 混色）。
  //   本文件 L132 明文要求「新增 family 时务必同时补这里」，缺失会让标签
  //   退化成裸 id（用户看到 `opencode-zen-free` 这种内部串）且共用同一 tone。
  "opencode-zen-free": { label: "OpenCode Zen 免费", short: "OCZ-F", tone: "oczf" },
  "kilo-free": { label: "Kilo", short: "KILO", tone: "kl" },
  lobsterai: { label: "LobsterAI", short: "LOBSTER", tone: "lb" },
  capy: { label: "Capy", short: "CAPY", tone: "cp" },
  amazonquick: { label: "Amazon Quick", short: "QUICK", tone: "aq" },
  opendesign: { label: "OpenDesign", short: "OD", tone: "od" },
  "mimo-plan": { label: "MiMo Plan", short: "MIMO", tone: "mi" },
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）。两个变体各一条 + 家族一条。
  "stepcode-cn": { label: "StepCode 国内版", short: "SC-CN", tone: "sc" },
  "stepcode-intl": { label: "StepCode 国际版", short: "SC-INTL", tone: "sc" },
  // 单渠道 family 同名 provider：补齐后 providerTag() 才不会退化成裸 id
  kuku: { label: "KukuAI", short: "KUKU", tone: "kk" },
  monkeycode: { label: "MonkeyCode 国内版", short: "MC-CN", tone: "mkc" },
  "monkeycode-intl": { label: "MonkeyCode 国际版", short: "MC-INTL", tone: "mkc" },
  commandcode: { label: "Command Code", short: "CC", tone: "cmd" },
  accio: { label: "Accio 国际版", short: "ACCIO", tone: "acc" },
  "accio-cn": { label: "Accio 国内版", short: "ACCIO-CN", tone: "acc" },
  codearts: { label: "CodeArts", short: "CA", tone: "ca" },
  antigravity: { label: "Antigravity", short: "AG", tone: "ag" },
  officeace: { label: "OfficeAce", short: "OA", tone: "oa" },
  orcaterm: { label: "OrcaTerm", short: "OT", tone: "ot" },
  // CPA 六渠道（单渠道 family，provider 同名）
  codex: { label: "Codex", short: "CODEX", tone: "cx" },
  claude: { label: "Claude", short: "CLAUDE", tone: "cld" },
  grok: { label: "Grok", short: "GROK", tone: "gk" },
  kimicode: { label: "KimiCode", short: "KIMICODE", tone: "km" },
  kimi: { label: "KimiCode", short: "KIMICODE", tone: "km" },
  muse: { label: "Muse", short: "MUSE", tone: "mu" },
  museweb: { label: "MuseWeb", short: "MUSEWEB", tone: "mu" },
  devin: { label: "Devin", short: "DEVIN", tone: "dv" },
  // KimiWork 与 KimiCode 同属 Kimi 家族但**两套账号体系**，label/short 必须能区分：
  // 缺这一项时 providerTag() 回落到裸 id「kimiwork」，看起来像样式坏了。
  kimiwork: { label: "KimiWork", short: "KIMIWORK", tone: "km" },
  ollama: { label: "Ollama", short: "OLLAMA", tone: "ol" },
};

/**
 * 家族（family）展示元数据。
 *
 * ── 每一项都必须有 label / short / tone ──────────────────────
 * 缺失时会回落到 `{ label: id, short: id, tone: "cb" }`：界面上直接显示内部
 * id（`commandcode`、`orcaterm`），而且**所有缺失项共用一个 tone**，
 * 于是渠道墙上一排标签长得一模一样、只有文字不同 —— 这正是「每个渠道样式
 * 都不一样/显示跟其它不同」的来源之一。新增 family 时务必同时补这里。
 *
 * 命名规范：**不要括号**。渠道的归属信息（如「百度文库」「华为云」）放在
 * 渠道页说明文字里，不塞进名字 —— 名字要能在一排标签里横向对齐。
 */
export const FAMILY_META = {
  codebuddy: { label: "CodeBuddy", short: "CodeBuddy", tone: "cb" },
  zcode: { label: "ZCode", short: "ZCode", tone: "zc" },
  loomy: { label: "Loomy", short: "Loomy", tone: "lo" },
  minimax: { label: "MiniMax", short: "MiniMax", tone: "mm" },
  catpaw: { label: "CatPaw", short: "CatPaw", tone: "cp" },
  xiaohuanxiong: { label: "小浣熊", short: "小浣熊", tone: "xh" },
  trae: { label: "Trae Work", short: "Trae", tone: "tr" },
  custom: { label: "自定义渠道", short: "Custom", tone: "cu" },
  qoder: { label: "Qoder", short: "Qoder", tone: "qd" },
  qwenwork: { label: "QwenWork", short: "QwenWork", tone: "qw" },
  dumate: { label: "DuMate", short: "DuMate", tone: "dm" },
  doubao: { label: "豆包工作", short: "豆包", tone: "db" },
  teleagent: { label: "TeleAgent", short: "TeleAgent", tone: "ta" },
  cline: { label: "Cline", short: "Cline", tone: "cl" },
  autoclaw: { label: "AutoClaw", short: "AutoClaw", tone: "ac" },
  opencode: { label: "OpenCode", short: "OpenCode", tone: "oc" },
  // ★ 2026-11-22：两个新家族各自独立（不并入 opencode，理由见 models/catalog.js）
  "opencode-zen-free": { label: "OpenCode Zen 免费", short: "OCZ-F", tone: "oczf" },
  kilo: { label: "Kilo", short: "Kilo", tone: "kl" },
  lobsterai: { label: "LobsterAI", short: "LobsterAI", tone: "lb" },
  capy: { label: "Capy", short: "Capy", tone: "cp" },
  amazonquick: { label: "Amazon Quick", short: "Quick", tone: "aq" },
  opendesign: { label: "OpenDesign", short: "OpenDesign", tone: "od" },
  mimo: { label: "MiMo Plan", short: "MiMo", tone: "mi" },
  kuku: { label: "KukuAI", short: "KukuAI", tone: "kk" },
  monkeycode: { label: "MonkeyCode", short: "MonkeyCode", tone: "mkc" },
  commandcode: { label: "Command Code", short: "Command", tone: "cmd" },
  accio: { label: "Accio", short: "Accio", tone: "acc" },
  codearts: { label: "CodeArts", short: "CodeArts", tone: "ca" },
  antigravity: { label: "Antigravity", short: "Antigrav", tone: "ag" },
  officeace: { label: "OfficeAce", short: "OfficeAce", tone: "oa" },
  orcaterm: { label: "OrcaTerm", short: "OrcaTerm", tone: "ot" },
  codex: { label: "Codex", short: "Codex", tone: "cx" },
  claude: { label: "Claude", short: "Claude", tone: "cld" },
  grok: { label: "Grok", short: "Grok", tone: "gk" },
  kimicode: { label: "KimiCode", short: "KimiCode", tone: "km" },
  kimi: { label: "KimiCode", short: "KimiCode", tone: "km" },
  muse: { label: "Muse", short: "Muse", tone: "mu" },
  museweb: { label: "MuseWeb", short: "MuseWeb", tone: "mu" },
  devin: { label: "Devin", short: "Devin", tone: "dv" },
  // 与 kimicode（Kimi Code 订阅）区分：KimiWork 是 Kimi 桌面端账号体系
  kimiwork: { label: "KimiWork", short: "KimiWork", tone: "km" },
  ollama: { label: "Ollama", short: "Ollama", tone: "ol" },
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）。tone 新开 sc，不与其它家族混色。
  stepcode: { label: "StepCode", short: "StepCode", tone: "sc" },
};
