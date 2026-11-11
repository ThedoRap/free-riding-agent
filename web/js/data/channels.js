/**
 * 渠道与 provider 的元数据（新前端的单一数据源）
 *
 * ── 为什么单独建这个文件，而不是复用旧 accounts.js 里的 FAMILIES
 * 新旧两套 FAMILIES 有两处必须不同：
 *   ① commandcode 要加 apiKeyOnly（旧代码漏标，导致它走 loginCard 的 `return ""`
 *      兜底、被误判成「无登录流程」）
 *   ② 部分 label 文案待统一（见下方 LABEL_REVIEW）
 * 如果复用同一个常量，这两处改动会顺手改到旧页面，而旧页面还在生产跑 ——
 * 那就成了「灰度」，与我们定的「直接替换」相反。
 * 所以新页面从这里 import；旧的继续用 accounts.js 内联的那份；
 * 13 页全部就绪后才删旧的。
 *
 * ── 数据来源
 * 全部从 `web/js/pages/accounts.js` 的 FAMILIES 段（L63–L387）机械提取，
 * 不是手抄。
 *
 * ── LABEL_REVIEW（待 Lead 定文案，此处保持原值不动）
 * 同一个概念（国内 / 国际）在 6 个渠道上有 3 种写法：
 *   codebuddy   CN                 / International
 *   autoclaw    CN                 / Global
 *   trae        国内版              / 国际版
 *   qoder       国内版              / 国际版
 *   monkeycode  国内版              / 国际版
 *   accio       国际版（在前）       / 国内版（在后）   ← 顺序也与其他渠道相反
 * 另外 cline 用 Free / Pass（产品档位，不是区域），opencode 用 Zen / Go（子品牌），
 * 这两组语义不同，不该强行统一。
 */

/** 41 个 provider 的扁平清单，每项带所属渠道 */
export const PROVIDERS = [
  { family: "codebuddy", familyLabel: "CodeBuddy", provider: "codebuddy-cn", label: "CN", oauth: true },
  { family: "codebuddy", familyLabel: "CodeBuddy", provider: "codebuddy-intl", label: "International", oauth: true },
  { family: "zcode", familyLabel: "ZCode", provider: "zcode-bigmodel", label: "智谱 BigModel" },
  { family: "zcode", familyLabel: "ZCode", provider: "zcode-zai", label: "Z.AI" },
  { family: "loomy", familyLabel: "Loomy", provider: "loomy", label: "Loomy" },
  { family: "minimax", familyLabel: "MiniMax", provider: "minimax", label: "MiniMax Code" },
  { family: "catpaw", familyLabel: "CatPaw", provider: "catpaw", label: "CatPaw" },
  { family: "xiaohuanxiong", familyLabel: "小浣熊", provider: "xiaohuanxiong", label: "小浣熊" },
  { family: "trae", familyLabel: "Trae Work", provider: "trae", label: "国内版" },
  { family: "trae", familyLabel: "Trae Work", provider: "trae-intl", label: "国际版" },
  { family: "qoder", familyLabel: "Qoder", provider: "qoder-cn", label: "国内版" },
  { family: "qoder", familyLabel: "Qoder", provider: "qoder-intl", label: "国际版" },
  { family: "dumate", familyLabel: "DuMate", provider: "dumate", label: "百度搭子" },
  { family: "teleagent", familyLabel: "TeleAgent", provider: "teleagent", label: "天翼 AI" },
  { family: "cline", familyLabel: "Cline", provider: "cline-free", label: "Free" },
  { family: "cline", familyLabel: "Cline", provider: "cline-pass", label: "Pass" },
  { family: "autoclaw", familyLabel: "AutoClaw", provider: "autoclaw-cn", label: "CN" },
  { family: "autoclaw", familyLabel: "AutoClaw", provider: "autoclaw-global", label: "Global" },
  { family: "kuku", familyLabel: "KukuAI", provider: "kuku", label: "百度文库" },
  { family: "monkeycode", familyLabel: "MonkeyCode", provider: "monkeycode", label: "国内版" },
  { family: "monkeycode", familyLabel: "MonkeyCode", provider: "monkeycode-intl", label: "国际版" },
  { family: "accio", familyLabel: "Accio", provider: "accio", label: "国际版" },
  { family: "accio", familyLabel: "Accio", provider: "accio-cn", label: "国内版" },
  { family: "codearts", familyLabel: "CodeArts", provider: "codearts", label: "华为云" },
  { family: "antigravity", familyLabel: "Antigravity", provider: "antigravity", label: "Google" },
  { family: "officeace", familyLabel: "OfficeAce", provider: "officeace", label: "华为云果办" },
  { family: "orcaterm", familyLabel: "OrcaTerm", provider: "orcaterm", label: "腾讯云遨驰" },
  { family: "codex", familyLabel: "Codex", provider: "codex", label: "ChatGPT", oauth: true },
  { family: "claude", familyLabel: "Claude", provider: "claude", label: "Claude Code", oauth: true },
  { family: "grok", familyLabel: "Grok", provider: "grok", label: "xAI", oauth: true },
  { family: "kimicode", familyLabel: "KimiCode", provider: "kimicode", label: "Kimi Code 订阅", oauth: true },
  { family: "kimiwork", familyLabel: "KimiWork", provider: "kimiwork", label: "Kimi 桌面账号" },
  { family: "muse", familyLabel: "Muse", provider: "muse", label: "Meta", oauth: true },
  { family: "museweb", familyLabel: "MuseWeb", provider: "museweb", label: "Meta 网页端" },
  { family: "devin", familyLabel: "Devin", provider: "devin", label: "Devin", oauth: true },
  { family: "ollama", familyLabel: "Ollama", provider: "ollama", label: "Cloud" },
  { family: "opencode", familyLabel: "OpenCode", provider: "opencode-zen", label: "Zen" },
  { family: "opencode", familyLabel: "OpenCode", provider: "opencode-go", label: "Go" },
  { family: "opendesign", familyLabel: "OpenDesign", provider: "opendesign", label: "Cloud" },
  { family: "commandcode", familyLabel: "Command Code", provider: "commandcode", label: "Command Code" },
  { family: "custom", familyLabel: "自定义渠道", provider: "custom", label: "Custom" },
];

/**
 * 仅支持「粘贴 API Key 导入」的 provider（无登录流程）。
 *
 * ★ 5 个，不是 4 个：旧代码 FAMILIES 只标了 ollama / opencode / opendesign，
 * 漏了 commandcode。commandcode 的事实行为就是「只有导入卡」（实测无登录按钮），
 * 只是标记缺失让它走 loginCard 的 `return ""` 兜底。
 *
 * 规则：标记与事实不一致时修标记使其一致，不保留特例分支 ——
 * 特例分支是「下次改动会被忘掉」的定时炸弹。
 */
export const API_KEY_ONLY = new Set([
  "ollama",
  "opencode-zen",
  "opencode-go",
  "opendesign",
  "commandcode",
]);

/** 渠道 CRUD（不是「添加账号」，是「渠道管理」）*/
export const CUSTOM_FAMILIES = new Set(["custom"]);

/** 41 provider 的 id 清单（顺序即声明顺序，用于遍历/校验） */
export const PROVIDER_IDS = PROVIDERS.map((p) => p.provider);

/**
 * 按渠道分组的形状：{ [family]: { label, channels: [{provider, label}], apiKeyOnly, custom, oauth } }
 * 与旧 FAMILIES 结构兼容，便于逐字段迁移。
 */
export const FAMILIES = (() => {
  const out = {};
  for (const p of PROVIDERS) {
    if (!out[p.family]) {
      out[p.family] = {
        label: p.familyLabel,
        channels: [],
        apiKeyOnly: true,   // 先假设全部仅导入，下面按 provider 逐个撤销
        custom: CUSTOM_FAMILIES.has(p.family),
        oauth: false,
      };
    }
    const f = out[p.family];
    f.channels.push({ provider: p.provider, label: p.label });
    if (!API_KEY_ONLY.has(p.provider)) f.apiKeyOnly = false;
    if (p.oauth) f.oauth = true;
  }
  return out;
})();

/** 取某 provider 的元数据（找不到返回 null —— 调用方必须显式处理，不允许静默） */
export function providerMeta(provider) {
  return PROVIDERS.find((p) => p.provider === provider) || null;
}

/** 取某渠道的 provider 列表 */
export function providersOf(family) {
  return FAMILIES[family]?.channels?.map((c) => c.provider) || [];
}

/**
 * 某 provider 是否需要登录卡。
 * 与其在渲染时到处判断 `if (family !== "custom" && !apiKeyOnly)`，
 * 不如集中一处 —— 漏判会静默少一张卡。
 */
export function needsLoginCard(provider) {
  if (CUSTOM_FAMILIES.has(provider)) return false;
  if (!providerMeta(provider)) return false;
  return !API_KEY_ONLY.has(provider);
}
