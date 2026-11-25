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
 * ── label 的语义分类（已定案，改 label 前先看这里）
 *
 * 【区域类】统一为「国内版 / 国际版」，共 6 个渠道：
 *   codebuddy   国内版 / 国际版     （原 CN / International，2026-11 统一）
 *   autoclaw    国内版 / 国际版     （原 CN / Global，2026-11 统一）
 *   trae        国内版 / 国际版
 *   qoder       国内版 / 国际版
 *   monkeycode  国内版 / 国际版
 *   accio       国内版 / 国际版     （顺序也调成国内在前，与其他渠道一致）
 *
 * 【档位类】保持原样 —— Free / Pass 是产品档位，不是区域：
 *   cline       Free / Pass
 *
 * 【子品牌类】保持原样 —— Zen / Go 是子品牌，不是区域：
 *   opencode    Zen / Go
 *
 * 为什么不把档位类也「统一」成「免费版/付费版」：
 * 那是改语义不是改风格 —— Free/Pass 是上游产品的官方名字。
 * 下一个人看到「Free/Pass 没统一」时，不应以为是漏改。
 */

/** 47 个 provider 的扁平清单，每项带所属渠道 */
export const PROVIDERS = [
  { family: "codebuddy", familyLabel: "CodeBuddy", provider: "codebuddy-cn", label: "国内版", oauth: true },
  { family: "codebuddy", familyLabel: "CodeBuddy", provider: "codebuddy-intl", label: "国际版", oauth: true },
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
  // 豆包「工作模式」：扫码（Passport get_qrcode）+ 粘贴 Cookie 双方式。
  // 扫码走登录卡（qr-poll），Cookie 走弹层自动并排的导入卡 —— 见 auth-modal.js。
  // ★ 上游出码带 sign / a_bogus 三层签名，能出码但 App 确认环节可能失败，
  //   所以 Cookie 导入保留为等价入口，失败文案也会引导到它。
  { family: "doubao", familyLabel: "豆包工作", provider: "doubao-work", label: "Doubao Work" },
  { family: "teleagent", familyLabel: "TeleAgent", provider: "teleagent", label: "天翼 AI" },
  { family: "cline", familyLabel: "Cline", provider: "cline-free", label: "Free" },
  { family: "cline", familyLabel: "Cline", provider: "cline-pass", label: "Pass" },
  { family: "autoclaw", familyLabel: "AutoClaw", provider: "autoclaw-cn", label: "国内版" },
  { family: "autoclaw", familyLabel: "AutoClaw", provider: "autoclaw-global", label: "国际版" },
  { family: "kuku", familyLabel: "KukuAI", provider: "kuku", label: "百度文库" },
  { family: "monkeycode", familyLabel: "MonkeyCode", provider: "monkeycode", label: "国内版" },
  { family: "monkeycode", familyLabel: "MonkeyCode", provider: "monkeycode-intl", label: "国际版" },
  { family: "accio", familyLabel: "Accio", provider: "accio-cn", label: "国内版" },
  { family: "accio", familyLabel: "Accio", provider: "accio", label: "国际版" },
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
  // ★ 2026-11-22 新增免密钥渠道：无账号、无 Key、无登录（无需登录卡）。
  //   family 与后端 models/catalog.js 的 FAMILIES 保持一致：
  //   opencode-zen-free 独立成家族（与 opencode 有 2 个同名免费 id，合并会混淆额度池），
  //   kilo 是新家族。
  //   notice 是**前端展示文案**（账号卡/弹层要显示），与后端渠道常量的
  //   privacyNotice/quotaNotice 同义；后端那份供 API 消费，这份供渲染。
  //   两处都写是刻意的：前端不该为了显示一句提示去等一次 API 往返。
  {
    family: "opencode-zen-free", familyLabel: "OpenCode Zen 免费", provider: "opencode-zen-free", label: "Free",
    notice: "免费额度按出口 IP 计算，429 表示该出口的窗口已满：换中继/代理或等待窗口刷新即可恢复。",
  },
  {
    family: "kilo", familyLabel: "Kilo", provider: "kilo-free", label: "Free",
    notice: "Kilo 免费池由上游公共网关提供，prompt 可能被记录用于改进其服务。请勿发送敏感内容。",
  },
  { family: "opendesign", familyLabel: "OpenDesign", provider: "opendesign", label: "Cloud" },
  // ★ 2026-11-22：LobsterAI（有道龙虾）—— 账号渠道，走 portal 登录
  { family: "lobsterai", familyLabel: "LobsterAI（有道）", provider: "lobsterai", label: "有道" },
  // ★ 2026-11-24：Capy（capy.ai）—— 账号渠道，粘贴 Clerk __client cookie；广告赞助免费模型。
  { family: "capy", familyLabel: "Capy", provider: "capy", label: "广告赞助" },
  // ★ 2026-11-24：Amazon Quick（AWS sso-oidc 三段式粘贴 PKCE）。
  //   notice 必须如实说明三件用户在别处查不到的事：
  //   ① 登录要在浏览器完成一次 AWS 登录（本机回环回调，靠粘贴链接回来）；
  //   ② 对话是 WebSocket 长连接 → 只支持直连或 SOCKS5 中继，HTTP 中继会明确报错；
  //   ③ 额度查询走普通 HTTP，但每账号 tenant 域名含随机 cell 段、进不了中继白名单，
  //      绑 HTTP 中继时额度查询也会失败（审查实测上游回 400 invalid target）。
  {
    family: "amazonquick", familyLabel: "Amazon Quick", provider: "amazonquick", label: "AWS",
    notice: "登录需在浏览器完成一次 AWS 登录（回调落在 127.0.0.1，靠粘贴链接回来）。"
      + "对话走 WebSocket 长连接：出网只支持直连或 SOCKS5 中继，绑 HTTP 中继会明确报错；"
      + "额度查询虽走普通 HTTP，但你的 tenant 域名含随机 cell 段、不在中继白名单里，"
      + "绑 HTTP 中继时也会失败（400 invalid target）——建议用 SOCKS5 中继或直连。",
  },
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

/**
 * 免密钥渠道：无账号、无 Key、无登录，**不需要任何用户操作**就能用。
 *
 * ★ 2026-11-22 新增（与 accounts/providers/*.js 的 `keyless: true` 对齐）。
 *
 * 为什么单开一个集合而不是塞进 API_KEY_ONLY：
 *   API_KEY_ONLY 的语义是「要粘贴 API Key」（ollama / opendesign / commandcode…），
 *   卡面文案是「填入 Key」。免密钥渠道连 Key 都不要 —— 归进去会让用户以为
 *   要去找一个根本不存在的 Key。两者在 UI 上的正确处置都是「不显示登录卡」，
 *   但**原因不同**，混用会让下一处改动的语义判断出错。
 *
 * 增删渠道时与后端 `keylessProviderIds()` 保持同步：后端靠渠道常量派生，
 * 前端靠这份清单；pure:keyless 护栏会校验后端一侧，前端这条由渠道页验收覆盖。
 */
export const KEYLESS_PROVIDERS = new Set(["kilo-free", "opencode-zen-free"]);

/** 47 provider 的 id 清单（顺序即声明顺序，用于遍历/校验） */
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
  if (KEYLESS_PROVIDERS.has(provider)) return false; // 免密钥：无需任何操作
  if (!providerMeta(provider)) return false;
  return !API_KEY_ONLY.has(provider);
}
