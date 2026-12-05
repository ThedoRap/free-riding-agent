/**
 * 多 provider 模型目录与路由解析（2026-10-27 拆分重构）。
 *
 * 每个渠道的模型表独立在 models/catalog/<渠道名>.js —— 修改/新增一个渠道
 * 只碰一个文件。本文件只做三件事：
 *   ① 汇总各渠道模型为 PROVIDER_MODELS 表（key = provider id，与拆分前逐字一致）
 *   ② FAMILIES 家族定义与 PREFIX_ALIASES 前缀别名
 *   ③ resolveModel / findModel / catalogForApi / applyDynamicProviderModels 等路由逻辑
 *     （逐字未改，所有调用方零改动）
 *
 * 新增渠道的步骤：
 *   1. 新建 models/catalog/<渠道名>.js，导出 <name>Models 数组
 *   2. 在下方 import + PROVIDER_MODELS 表登记
 *   3. FAMILIES 里登记家族与渠道标签（如属新家族）
 *   4. 渠道常量在 accounts/providers/<渠道名>.js（见其 index 说明）
 *
 * 模型对外使用 ；channel 前缀（cbcn/cbai/zai/bigmodel）仍兼容。
 */

import { codebuddyCnModels } from './catalog/codebuddy-cn.js';
import { codebuddyIntlModels } from './catalog/codebuddy-intl.js';
import { zcodeModels } from './catalog/zcode.js';
import { zcodeStartPlanModels } from './catalog/zcode-start-plan.js';
import { zcodeQuotaPlanModels } from './catalog/zcode-quota-plan.js';
import { loomyModels } from './catalog/loomy.js';
import { minimaxModels } from './catalog/minimax.js';
import { catpawModels } from './catalog/catpaw.js';
import { xiaohuanxiongModels } from './catalog/xiaohuanxiong.js';
import { traeModels } from './catalog/trae.js';
import { qoderCnModels } from './catalog/qoder-cn.js';
import { qoderIntlModels } from './catalog/qoder-intl.js';
import { qwenworkModels } from './catalog/qwenwork.js';
import { opencodeGoModels } from './catalog/opencode-go.js';
import { mimoPlanModels } from './catalog/mimo-plan.js';
import { opencodeZenModels } from './catalog/opencode-zen.js';
import { opendesignModels } from './catalog/opendesign.js';
import { dumateModels } from './catalog/dumate.js';
import { doubaoWorkModels } from './catalog/doubao-work.js';
import { teleagentModels } from './catalog/teleagent.js';
import { autoclawCnModels } from './catalog/autoclaw-cn.js';
import { autoclawGlobalModels } from './catalog/autoclaw-global.js';
import { clineFreeModels } from './catalog/cline-free.js';
import { clinePassModels } from './catalog/cline-pass.js';
// 免密钥免费池（2026-11-22）：种子表，运行时由刷新整表替换
import { kiloFreeModels } from './catalog/kilo-free.js';
import { opencodeZenFreeModels } from './catalog/opencode-zen-free.js';
import { kukuModels } from './catalog/kuku.js';
import { monkeycodeModels } from './catalog/monkeycode.js';
import { commandcodeModels } from './catalog/commandcode.js';
import { accioModels } from './catalog/accio.js';
import { codeartsModels } from './catalog/codearts.js';
import { antigravityModels } from './catalog/antigravity.js';
import { officeaceModels } from './catalog/officeace.js';
import { orcatermModels } from './catalog/orcaterm.js';
import { codexModels } from './catalog/codex.js';
import { claudeModels } from './catalog/claude.js';
import { grokModels } from './catalog/grok.js';
import { kimicodeModels } from './catalog/kimicode.js';
import { museModels } from './catalog/muse.js';
import { musewebModels } from './catalog/museweb.js';
import { devinModels } from './catalog/devin.js';
import { kimiworkModels } from './catalog/kimiwork.js';
import { ollamaModels } from './catalog/ollama.js';
// ★ 2026-11-22：LobsterAI（有道）。种子表，刷新时整表替换。
import { lobsteraiCatalogModels } from './catalog/lobsterai.js';
// ★ 2026-11-24：Capy。种子表只有一条，刷新时整表替换。
import { capyCatalogModels } from './catalog/capy.js';
// ★ 2026-11-24：Amazon Quick（AWS AIDP）。静态表 6 条（参考实现 models.go 的 Catalog），
//   上游没有模型列表接口，不参与动态刷新。
import { amazonquickModels } from './catalog/amazonquick.js';
// ★ 2026-12-04：StepCode（阶跃星辰桌面端）。两个变体共用一张静态兜底表
//   （上游模型 id 集合不区分国内外，仅 baseUrl 不同，见取证报告 §4.3）。
import { stepcodeModels } from './catalog/stepcode.js';

export const PROVIDER_MODELS = {
  "codebuddy-cn": codebuddyCnModels,
  "codebuddy-intl": codebuddyIntlModels,
  "zcode-zai": zcodeModels,
  "zcode-bigmodel": zcodeModels,
  "zcode-start-plan": zcodeStartPlanModels,
  "zcode-offpeak": zcodeQuotaPlanModels,
  "zcode-highspeed": zcodeQuotaPlanModels,
  loomy: loomyModels,
  minimax: minimaxModels,
  catpaw: catpawModels,
  xiaohuanxiong: xiaohuanxiongModels,
  trae: traeModels,
  "qoder-cn": qoderCnModels,
  "qoder-intl": qoderIntlModels,
  qwenwork: qwenworkModels,
  "opencode-go": opencodeGoModels,
  "mimo-plan": mimoPlanModels,
  "opencode-zen": opencodeZenModels,
  opendesign: opendesignModels,
  dumate: dumateModels,
  "doubao-work": doubaoWorkModels,
  teleagent: teleagentModels,
  "autoclaw-cn": autoclawCnModels,
  "autoclaw-global": autoclawGlobalModels,
  "cline-free": clineFreeModels,
  "cline-pass": clinePassModels,
  // 免密钥免费池（无账号、无 Key）：种子表，刷新时整表替换
  "kilo-free": kiloFreeModels,
  "opencode-zen-free": opencodeZenFreeModels,
  kuku: kukuModels,
  monkeycode: monkeycodeModels,
  "monkeycode-intl": monkeycodeModels,
  commandcode: commandcodeModels,
  accio: accioModels,
  "accio-cn": accioModels,
  codearts: codeartsModels,
  antigravity: antigravityModels,
  officeace: officeaceModels,
  orcaterm: orcatermModels,
  codex: codexModels,
  claude: claudeModels,
  grok: grokModels,
  kimicode: kimicodeModels,
  muse: museModels,
  museweb: musewebModels,
  devin: devinModels,
  kimiwork: kimiworkModels,
  ollama: ollamaModels,
  lobsterai: lobsteraiCatalogModels,
  capy: capyCatalogModels,
  amazonquick: amazonquickModels,
  // ★ 2026-12-04：StepCode 两个变体指向同一张表（见 SHARED_MODEL_GROUPS）。
  "stepcode-cn": stepcodeModels,
  "stepcode-intl": stepcodeModels,
};

export const FAMILIES = [
  {
    id: "codebuddy",
    label: "CodeBuddy",
    providers: ["codebuddy-cn", "codebuddy-intl"],
    channelLabels: { "codebuddy-cn": "CN", "codebuddy-intl": "International" },
  },
  {
    id: "zcode",
    label: "ZCode",
    providers: ["zcode-zai", "zcode-bigmodel", "zcode-start-plan", "zcode-offpeak", "zcode-highspeed"],
    channelLabels: {
      "zcode-zai": "Z.AI",
      "zcode-bigmodel": "BigModel",
      // 套餐平面：与 API Key 通道是两套独立额度池，端点也不同
      "zcode-start-plan": "Start Plan（免费）",
      "zcode-offpeak": "Idle（闲时）",
      "zcode-highspeed": "Highspeed（加速卡）",
    },
  },
  {
    id: "loomy",
    label: "Loomy",
    providers: ["loomy"],
    channelLabels: { loomy: "Loomy" },
  },
  {
    id: "minimax",
    label: "MiniMax",
    providers: ["minimax"],
    channelLabels: { minimax: "MiniMax Code" },
  },
  {
    id: "catpaw",
    label: "CatPaw",
    // 2026-10-22 开放：改用桌面端真实协议（round → event → turn/toolConfigs）后，
    // 上游直接返回客户端工具名与客户端格式参数，工具执行权真正回到客户端
    // （旧 nocode 轮询方案会让上游自己跑沙箱、只答一句就结束）。模型清单也按
    // 上游 model-types 接口实拉结果对齐。
    providers: ["catpaw"],
    channelLabels: { catpaw: "CatPaw" },
  },
  {
    id: "xiaohuanxiong",
    label: "小浣熊",
    providers: ["xiaohuanxiong"],
    channelLabels: { xiaohuanxiong: "小浣熊" },
  },
  {
    id: "trae",
    label: "Trae Work",
    providers: ["trae", "trae-intl"],
    channelLabels: { trae: "国内版", "trae-intl": "国际版" },
  },
  {
    id: "qoder",
    label: "Qoder",
    providers: ["qoder-cn", "qoder-intl"],
    channelLabels: { "qoder-cn": "国内版", "qoder-intl": "国际版" },
  },
  {
    id: "qwenwork",
    label: "QwenWork",
    providers: ["qwenwork"],
    channelLabels: { qwenwork: "千问办公" },
  },
  {
    id: "cline",
    label: "Cline",
    providers: ["cline-free", "cline-pass"],
    channelLabels: { "cline-free": "Free", "cline-pass": "Pass" },
  },
  {
    id: "autoclaw",
    label: "AutoClaw",
    providers: ["autoclaw-cn", "autoclaw-global"],
    channelLabels: { "autoclaw-cn": "CN", "autoclaw-global": "Global" },
  },
  {
    id: "teleagent",
    label: "TeleAgent",
    providers: ["teleagent"],
    channelLabels: { teleagent: "天翼 AI" },
  },
  {
    id: "dumate",
    label: "DuMate",
    // 2026-10-22 开放：用户要求对外展示（此前因「未充分测试」隐藏）。
    providers: ["dumate"],
    channelLabels: { dumate: "百度搭子" },
  },
  {
    id: "doubao",
    label: "豆包工作",
    // 豆包「工作模式」网页协议：纯 Cookie 渠道，模型由 model_item_key 决定
    providers: ["doubao-work"],
    channelLabels: { "doubao-work": "Doubao Work" },
  },
  {
    id: "opencode",
    label: "OpenCode",
    providers: ["opencode-zen", "opencode-go"],
    channelLabels: { "opencode-zen": "Zen", "opencode-go": "Go" },
  },
  {
    // ★ 2026-11-22 新增：OpenCode Zen 的**匿名免费车道**。
    //
    // 为什么必须独立成家族，不能并进上面的 opencode：
    //   实测 Zen 付费表（55 个 id）与免费表（11 个 id）里有 **2 个同名**：
    //     mimo-v2.6-flash-free、nemotron-3.5-lightning-free
    //   catalogForApi 在同一 family 内按 id 合并（byId），同名会合成一条、
    //   channels 收成两个 —— 但这两个 id 在两条车道上是**不同额度池**
    //   （付费表那条要 Key，免费表那条按 IP 计窗口）。合并展示会让用户
    //   点付费模型的免费条目却打到付费端点，或者反过来。
    //   独立家族后两条车道各自成段，模型页能分别显示"要有 Key"与"免密钥"。
    id: "opencode-zen-free",
    label: "OpenCode Zen 免费",
    providers: ["opencode-zen-free"],
    channelLabels: { "opencode-zen-free": "Free" },
  },
  {
    // ★ 2026-11-22 新增：Kilo AI 公共网关的免费池（免密钥）。
    //   与参考实现（dsh-our-free-model）对齐；端点用 ai-gateway.kilo.ai/api/v1
    //   （参考实现用 api.kilo.ai/api/gateway，实测两者都通，前者是官方文档发布的新址）。
    id: "kilo",
    label: "Kilo",
    providers: ["kilo-free"],
    channelLabels: { "kilo-free": "Free" },
  },
  {
    // ★ 2026-11-22 新增：LobsterAI（有道龙虾）。账号渠道，portal 登录 + authCode 换 token。
    id: "lobsterai",
    label: "LobsterAI",
    providers: ["lobsterai"],
    channelLabels: { lobsterai: "LobsterAI" },
  },
  {
    // ★ 2026-11-24 新增：Capy（capy.ai）。广告赞助免费模型，agent 线程协议。
    id: "capy",
    label: "Capy",
    providers: ["capy"],
    channelLabels: { capy: "广告赞助" },
  },
  {
    id: "opendesign",
    label: "OpenDesign",
    providers: ["opendesign"],
    channelLabels: { "opendesign": "Cloud" },  },
  {
    id: "mimo",
    label: "MiMo Plan",
    providers: ["mimo-plan"],
    channelLabels: { "mimo-plan": "Token Plan" },
  },
  {
    id: "kuku",
    label: "KukuAI",
    providers: ["kuku"],
    channelLabels: { kuku: "百度文库" },
  },
  {
    id: "monkeycode",
    label: "MonkeyCode",
    providers: ["monkeycode", "monkeycode-intl"],
    channelLabels: { monkeycode: "国内版", "monkeycode-intl": "国际版" },
  },
  {
    id: "commandcode",
    label: "Command Code",
    providers: ["commandcode"],
    channelLabels: { commandcode: "Command Code" },
  },
  {
    id: "accio",
    label: "Accio",
    providers: ["accio", "accio-cn"],
    channelLabels: { accio: "国际版", "accio-cn": "国内版" },
  },
  {
    id: "codearts",
    label: "CodeArts",
    providers: ["codearts"],
    channelLabels: { codearts: "华为云" },
  },
  {
    id: "antigravity",
    label: "Antigravity",
    providers: ["antigravity"],
    channelLabels: { antigravity: "Google" },
  },
  {
    id: "officeace",
    label: "OfficeAce",
    providers: ["officeace"],
    channelLabels: { officeace: "华为云果办" },
  },
  {
    id: "orcaterm",
    label: "OrcaTerm",
    providers: ["orcaterm"],
    channelLabels: { orcaterm: "腾讯云遨驰" },
  },
  {
    id: "codex",
    label: "Codex",
    providers: ["codex"],
    channelLabels: { codex: "ChatGPT" },
  },
  {
    id: "claude",
    label: "Claude",
    providers: ["claude"],
    channelLabels: { claude: "Claude Code" },
  },
  {
    id: "grok",
    label: "Grok",
    providers: ["grok"],
    channelLabels: { grok: "xAI" },
  },
  {
    id: "kimicode",
    label: "KimiCode",
    providers: ["kimicode"],
    channelLabels: { kimicode: "Kimi Code 订阅" },
  },
  {
    id: "muse",
    label: "Muse",
    providers: ["muse"],
    channelLabels: { muse: "Meta" },
  },
  {
    id: "museweb",
    label: "MuseWeb",
    providers: ["museweb"],
    channelLabels: { museweb: "Meta 网页端" },
  },
  {
    id: "devin",
    label: "Devin",
    providers: ["devin"],
    channelLabels: { devin: "Devin" },
  },
  {
    id: "kimiwork",
    label: "KimiWork",
    providers: ["kimiwork"],
    channelLabels: { kimiwork: "Kimi 桌面账号" },
  },
  {
    id: "ollama",
    label: "Ollama",
    providers: ["ollama"],
    channelLabels: { ollama: "Cloud" },
  },
  {
    // ★ 2026-11-24 新增：Amazon Quick（AWS AIDP 的 Quick Work 桌面协议）。
    //   账号渠道：每账号自己的 tenant_url（<cell>.dp.appintegrations.<region>.prod.plato.ai.aws.dev），
    //   对话是 WebSocket 二进制帧 + AWS EventStream 两层封装（见 gateway/amazonquick*.js）。
    //   模型 6 条全部静态（上游没有列表接口），不支持动态刷新。
    id: "amazonquick",
    label: "Amazon Quick",
    providers: ["amazonquick"],
    channelLabels: { amazonquick: "Quick" },
  },
  {
    // ★ 2026-12-04 新增：StepCode（阶跃星辰桌面端）。两个站点账号互不相通，
    //   声明顺序国内在前；模型表共用（见 SHARED_MODEL_GROUPS）。登录=浏览器授权+轮询。
    id: "stepcode",
    label: "StepCode",
    providers: ["stepcode-cn", "stepcode-intl"],
    channelLabels: { "stepcode-cn": "国内版", "stepcode-intl": "国际版" },
  },
];

const PROVIDER_TO_FAMILY = Object.fromEntries(
  FAMILIES.flatMap((family) => family.providers.map((provider) => [provider, family.id]))
);

const PREFIX_ALIASES = {
  cb: "codebuddy",
  codebuddy: "codebuddy",
  cbcn: "codebuddy-cn",
  "codebuddy-cn": "codebuddy-cn",
  cn: "codebuddy-cn",
  cbai: "codebuddy-intl",
  "codebuddy-intl": "codebuddy-intl",
  intl: "codebuddy-intl",
  zcode: "zcode",
  zai: "zcode-zai",
  "zcode-zai": "zcode-zai",
  bigmodel: "zcode-bigmodel",
  "zcode-bigmodel": "zcode-bigmodel",
  // 套餐平面前缀（与 API Key 通道额度独立）
  spar: "zcode-start-plan",
  "zcode-start-plan": "zcode-start-plan",
  "start-plan": "zcode-start-plan",
  zidle: "zcode-offpeak",
  "zcode-offpeak": "zcode-offpeak",
  offpeak: "zcode-offpeak",
  zfast: "zcode-highspeed",
  "zcode-highspeed": "zcode-highspeed",
  highspeed: "zcode-highspeed",
  loomy: "loomy",
  minimax: "minimax",
  catpaw: "catpaw",
  xhx: "xiaohuanxiong",
  xiaohuanxiong: "xiaohuanxiong",
  trae: "trae",
  qoder: "qoder",
  "qoder-cn": "qoder-cn",
  qdcn: "qoder-cn",
  "qoder-intl": "qoder-intl",
  qdintl: "qoder-intl",
  qwenwork: "qwenwork",
  qwen: "qwenwork",
  qw: "qwenwork",
  dumate: "dumate",
  "doubao-work": "doubao-work",
  doubao: "doubao-work",
  dbw: "doubao-work",
  teleagent: "teleagent",
  ta: "teleagent",
  cline: "cline",
  "cline-free": "cline-free",
  clfree: "cline-free",
  "cline-pass": "cline-pass",
  clpass: "cline-pass",
  autoclaw: "autoclaw",
  ac: "autoclaw",
  "autoclaw-cn": "autoclaw-cn",
  accn: "autoclaw-cn",
  "autoclaw-global": "autoclaw-global",
  acg: "autoclaw-global",
  opencode: "opencode",
  "opencode-go": "opencode-go",
  ocg: "opencode-go",
  mimo: "mimo-plan",
  "mimo-plan": "mimo-plan",
  "opencode-zen": "opencode-zen",
  ocz: "opencode-zen",
  kuku: "kuku",
  monkeycode: "monkeycode",
  mkcn: "monkeycode",
  "monkeycode-intl": "monkeycode-intl",
  mkintl: "monkeycode-intl",
  commandcode: "commandcode",
  cc: "commandcode",
  accio: "accio",
  "accio-cn": "accio-cn",
  codearts: "codearts",
  ca: "codearts",
  antigravity: "antigravity",
  ag: "antigravity",
  officeace: "officeace",
  oa: "officeace",
  orcaterm: "orcaterm",
  ot: "orcaterm",
  codex: "codex",
  cx: "codex",
  claude: "claude",
  cl: "claude",
  grok: "grok",
  kimicode: "kimicode",
  kimi: "kimicode",
  km: "kimicode",
  kc: "kimicode",
  muse: "muse",
  mu: "muse",
  devin: "devin",
  kimiwork: "kimiwork",
  kw: "kimiwork",
  dv: "devin",
  ollama: "ollama",
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）。写法与 codebuddy 一致：
  //   家族前缀 + 两变体的 id / 短别名（国内在前）。
  stepcode: "stepcode",
  scn: "stepcode-cn",
  "stepcode-cn": "stepcode-cn",
  sci: "stepcode-intl",
  "stepcode-intl": "stepcode-intl",
};

/**
 * 上游动态目录里的「自动选路」条目：`auto` / `Auto` / `zai_auto` / `auto-fast` 等。
 *
 * 这类条目不是具体模型，选中后由上游自己决定用哪个，目录里排一堆只会和真正的
 * 模型混在一起（用户反馈「获取最新里面好像把 auto 模型都获取了」）。
 * 只在**动态刷新**这一层过滤：静态表里的 auto 是各渠道刻意保留的入口，不动它。
 */
const DYNAMIC_AUTO_ID_RE = /^(?:[a-z0-9_-]*[_-])?auto(?:[_-][a-z0-9-]*)?$/i;

function isDynamicAutoModel(model) {
  const id = String(model?.id || "").trim();
  if (!id) return false;
  // 只认以 auto 开头/结尾的整段标识，避免误伤 `autoclaw-xxx` 这类真实模型名
  const tail = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
  return DYNAMIC_AUTO_ID_RE.test(tail) && /(^|[-_/])auto($|[-_])/i.test(tail);
}

/**
 * 共享同一份模型表的 provider 组（`accio` 与 `accio-cn` 就是同一份上游目录）。
 *
 * 刷新时必须**一起替换**：只给其中一个赋值，另一个仍指向旧数组，
 * 后续两边各自刷新就会把同一份目录累加成两份（实测 42 条变 76 条、
 * 37 组重名）。
 */
const SHARED_MODEL_GROUPS = [
  ["accio", "accio-cn"],
  ["monkeycode", "monkeycode-intl"],
  // ★ 2026-12-04：StepCode 两变体共用同一张静态表（上游模型 id 不区分国内外，§4.3）。
  ["stepcode-cn", "stepcode-intl"],
];

/** 找出与 providerId 共享模型表的全部 provider。 */
function sharedGroupOf(providerId) {
  const group = SHARED_MODEL_GROUPS.find((ids) => ids.includes(providerId));
  return group ? group.filter((id) => PROVIDER_MODELS[id]) : [providerId];
}

/** 用上游刷新结果替换某个 provider 的模型表（进程内生效并持久化）。 */
export function applyDynamicProviderModels(providerId, models) {
  if (!PROVIDER_MODELS[providerId] || !Array.isArray(models) || models.length === 0) return false;
  const cleaned = models.filter((model) => !isDynamicAutoModel(model));
  // 全被过滤掉时保留原表，不要把一个渠道刷成空目录
  if (cleaned.length === 0) return false;
  const mapped = cleaned.map((model) => ({
    id: String(model.id),
    name: String(model.name || model.id),
    ...(model.format ? { format: model.format } : {}),
    ...(model.betaApi === true ? { betaApi: true } : {}),
    ...(model.rateMultiplier !== undefined && model.rateMultiplier !== null
      ? { rateMultiplier: Number(model.rateMultiplier) }
      : {}),
    ...(model.planCostRatio !== undefined && model.planCostRatio !== null
      ? { planCostRatio: Number(model.planCostRatio) }
      : {}),
    ...(model.costMultiplier !== undefined && model.costMultiplier !== null
      ? { costMultiplier: Number(model.costMultiplier) }
      : {}),
    ...(model.valueMultiple !== undefined && model.valueMultiple !== null
      ? { valueMultiple: Number(model.valueMultiple) }
      : {}),
    ...(model.monthlyLimitUsd !== undefined && model.monthlyLimitUsd !== null
      ? { monthlyLimitUsd: Number(model.monthlyLimitUsd) }
      : {}),
    ...(model.tokenPrices ? { tokenPrices: model.tokenPrices } : {}),
    // 上游给的补充信息（KukuAI 的 description / vip_type 等）。
    // 不带上就在刷新后丢失，面板会退回「只有裸 id」的状态。
    ...(model.desc ? { desc: String(model.desc) } : {}),
    ...(model.vipOnly ? { vipOnly: true } : {}),
    ...(model.paidTier ? { paidTier: true } : {}),
    // 「夜间免费」窗口：模型页会渲染徽章（web/js/pages/models.js::modelCard）。
    // 此前白名单不保留它 —— codebuddy 静态表写了 nightFree，**刷新一次就丢**，
    // 徽章消失。凡是 UI 读的字段都必须在这里保留，否则刷新等于降级。
    ...(model.nightFree ? { nightFree: model.nightFree } : {}),
    // 免费标记与上下文窗口：monkeycode / accio 的上游会给（见各自 mapModelEntry）。
    ...(model.isFree !== undefined ? { isFree: Boolean(model.isFree) } : {}),
    ...(model.contextWindow > 0 ? { contextWindow: Number(model.contextWindow) } : {}),
    ...(model.maxInputTokens > 0 ? { maxInputTokens: Number(model.maxInputTokens) } : {}),
    ...(model.maxOutputTokens > 0 ? { maxOutputTokens: Number(model.maxOutputTokens) } : {}),
    ...(model.supportsImages ? { supportsImages: true } : {}),
    // 思考能力：按上游声明原样保留。**已知的跨渠道可见变化**（批 B 审查 P2-6 / 复审 P2-A）：
    // accio / accio-cn（gateway/accio.js:1625）与 kimicode（gateway/kimi-coding.js:201）
    // 的 refresher 本来就产出 supportsReasoning，此前被这张白名单丢掉；现在它们刷新一次后
    // /api/models 会多出该字段。启动态静态表逐字节不变（只有声明过的条目才带它）；
    // StepCode 靠它透出 enable_reason。
    ...(model.supportsReasoning ? { supportsReasoning: true } : {}),
    // 思考档位：StepCode 的 `/api/models` 刷新结果带它（gateway/stepcode.js）。
    // 字段名用 reasoningEfforts（字符串 effort 数组）；豆包那边同义的展示字段是
    // 「数字档位」语义（[3,4,5]），与字符串 effort 不能同名混用，故不复用那个名字。
    // 静态表 models/catalog/stepcode.js 已用它做快照，刷新后整表替换不能丢。
    ...(Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length
      ? { reasoningEfforts: model.reasoningEfforts.map((level) => String(level)) }
      : {}),
    ...(model.subPriority ? { subPriority: true } : {}),
    ...(model.accessLevel ? { accessLevel: String(model.accessLevel) } : {}),
    ...(model.locked === true ? { locked: true } : {}),
  }));
  // 共享模型表的渠道（accio / accio-cn）必须一起替换，
  // 否则两边各自刷新会把同一份目录累加成两份（实测 42 → 76、37 组重名）。
  for (const id of sharedGroupOf(providerId)) {
    PROVIDER_MODELS[id] = mapped;
  }
  return true;
}

/** 启动时把持久化的动态模型合并进目录。 */
export async function loadDynamicModels() {
  try {
    const { readDynamicModels } = await import("../store/dynamic-models-store.js");
    const data = await readDynamicModels();
    for (const [providerId, entry] of Object.entries(data.providers || {})) {
      applyDynamicProviderModels(providerId, entry?.models || []);
    }
  } catch {
    // 动态目录损坏时继续使用静态目录
  }
  // accio 的 upstreamKey/档位/落点不进动态目录存储，重启后单独重建
  try {
    const { rebuildAccioModelMeta } = await import("../gateway/accio.js");
    await rebuildAccioModelMeta();
  } catch {
    // accio 模块不可用时保持静态表兜底
  }
}

function findModel(providerId, modelId) {
  return (PROVIDER_MODELS[providerId] || []).find(
    (model) => model.id === modelId || model.id.toLowerCase() === String(modelId).toLowerCase()
  );
}

/**
 * 对外模型列表：不做任何自动跨渠道合并。每个渠道的模型都是独立条目，
 * 需要用「模型分组」手动汇聚后才能跨渠道调用。
 * 例：codebuddy-cn/glm-5.3 与 codebuddy-intl/glm-5.3 是两个模型。
 *
 * @param {object} [opts]
 * @param {Set<string>|null} [opts.activeProviders]
 *   只输出**这些渠道**的模型（通常是「有可用账号」的渠道集合）。传 null 不过滤
 *   ——默认不过滤是为了让路由解析与既有调用方（resolveModel / 测试）行为不变，
 *   过滤是**展示层**的决定，由调用方按自己的「账号口径」传入。
 *
 *   为什么要过滤：没有账号的渠道列出来只会误导 —— 对着它发请求必定 503
 *   「暂无可用账号」。模型列表应当只展示**现在真的能用的**渠道。
 */
export function catalogForApi({ activeProviders = null } = {}) {
  // hidden: true 的 family 不对外（公开 /api/models、管理台模型库）展示；
  // 路由解析（resolveModel/findModel）仍保留，手动分组里引用的成员不受影响。
  const providers = FAMILIES.filter((family) => !family.hidden).map((family) => {
    // 家族内部按渠道过滤：只要有一个渠道有账号，家族就还在，但只列那个渠道的模型
    //（同家族的另一个渠道没账号时不该跟着一起露脸）。
    const providerIds = activeProviders
      ? family.providers.filter((providerId) => activeProviders.has(providerId))
      : family.providers;
    const models = [];
    // 同一 family 的多个渠道共用一份目录（accio / accio-cn 就是同一份上游目录，
    // monkeycode / monkeycode-intl 同理）。逐渠道 push 会把同一模型列两遍
    //（实测 39 条变 76 条、37 组重名）。这里按模型 id 合并：同一 id 只留一条，
    // 渠道信息收进 channels 数组 —— 面板本来就是按 channels 展示「哪些渠道提供」。
    const byId = new Map();
    for (const providerId of providerIds) {
      for (const model of PROVIDER_MODELS[providerId] || []) {
        const key = String(model.id || "").toLowerCase();
        if (!key) continue;
        const channel = {
          provider: providerId,
          channel: family.channelLabels[providerId] || providerId,
          rateMultiplier: model.rateMultiplier,
          planCostRatio: model.planCostRatio,
          costMultiplier: model.costMultiplier,
          valueMultiple: model.valueMultiple,
          monthlyLimitUsd: model.monthlyLimitUsd,
          tokenPrices: model.tokenPrices,
          paidTier: model.paidTier,
          nightFree: model.nightFree,
          ...(model.desc ? { desc: model.desc } : {}),
          ...(model.vipOnly ? { vipOnly: true } : {}),
          ...(model.accessLevel ? { accessLevel: model.accessLevel } : {}),
          ...(model.locked === true ? { locked: true } : {}),
        };
        const existing = byId.get(key);
        if (existing) {
          // 同一模型在多个渠道都有：只补一条渠道记录，不重复整条模型
          if (!existing.channels.some((c) => c.provider === providerId)) {
            existing.channels.push(channel);
          }
          continue;
        }
        byId.set(key, {
          id: model.id,
          fullId: `${providerId}/${model.id}`,
          name: model.name,
          channels: [channel],
          ...(model.format ? { format: model.format } : {}),
          ...(model.betaApi === true ? { betaApi: true } : {}),
          ...(model.rateMultiplier !== undefined ? { rateMultiplier: model.rateMultiplier } : {}),
          ...(model.planCostRatio !== undefined ? { planCostRatio: model.planCostRatio } : {}),
          ...(model.costMultiplier !== undefined ? { costMultiplier: model.costMultiplier } : {}),
          ...(model.valueMultiple !== undefined ? { valueMultiple: model.valueMultiple } : {}),
          ...(model.monthlyLimitUsd !== undefined ? { monthlyLimitUsd: model.monthlyLimitUsd } : {}),
          ...(model.tokenPrices ? { tokenPrices: model.tokenPrices } : {}),
          ...(model.paidTier ? { paidTier: true } : {}),
          ...(model.nightFree ? { nightFree: model.nightFree } : {}),
          ...(model.subPriority ? { subPriority: true } : {}),
          ...(model.desc ? { desc: model.desc } : {}),
          ...(model.vipOnly ? { vipOnly: true } : {}),
          ...(model.accessLevel ? { accessLevel: model.accessLevel } : {}),
          ...(model.locked === true ? { locked: true } : {}),
          ...(model.isFree !== undefined ? { isFree: Boolean(model.isFree) } : {}),
          // ★ 窗口 / 输出上限 / 视觉：**静态**条目此前被这段白名单丢掉（只有动态刷新
          //   那条白名单保留，见上方 applyDynamicProviderModels）。于是静态表里写了的
          //   渠道（如 dumate 手写的 contextWindow）对外看不到 —— 与「凡是 UI/客户端
          //   要读的字段都必须保留」同一类缺陷。这里补齐，两条路径口径一致。
          ...(model.contextWindow > 0 ? { contextWindow: Number(model.contextWindow) } : {}),
          ...(model.maxInputTokens > 0 ? { maxInputTokens: Number(model.maxInputTokens) } : {}),
          ...(model.maxOutputTokens > 0 ? { maxOutputTokens: Number(model.maxOutputTokens) } : {}),
          ...(model.supportsImages ? { supportsImages: true } : {}),
          // 思考能力与档位：与 applyDynamicProviderModels 同一口径（动态刷新后
          // 不丢字段；静态表里 StepCode 的 reasoningEfforts 也经这里露出）。
          // 已知跨渠道变化（批 B 审查 P2-6 / 复审 P2-A）：accio / accio-cn 与 kimicode
          // 刷新后此处会多出 supportsReasoning（它们本来的刷新产物就带该字段），
          // 未刷新的静态表不受影响。
          ...(model.supportsReasoning ? { supportsReasoning: true } : {}),
          ...(Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length
            ? { reasoningEfforts: model.reasoningEfforts.map((level) => String(level)) }
            : {}),
        });
      }
    }
    return {
      id: family.id,
      label: family.label,
      channels: providerIds.map((providerId) => ({
        provider: providerId,
        label: family.channelLabels[providerId] || providerId,
      })),
      models: [...byId.values()],
    };
  })
    // 过滤开启时，没有可用渠道的家族直接不输出（而不是留一个空分区）
    .filter((family) => (activeProviders ? family.models.length > 0 : true));

  const total = providers.reduce((sum, provider) => sum + provider.models.length, 0);
  return {
    providers,
    total,
    byProvider: Object.fromEntries(providers.map((provider) => [provider.id, provider.models.length])),
  };
}

function resolved(providerId, model) {
  return {
    family: PROVIDER_TO_FAMILY[providerId],
    providerIds: [providerId],
    provider: providerId,
    modelId: model.id,
    fullId: `${providerId}/${model.id}`,
    format: model.format || "openai",
    ...(model.betaApi === true ? { betaApi: true } : {}),
  };
}

/**
 * 解析入站 model（只解析到单一渠道，不做自动汇聚）：
 * - cbcn/glm-5.3、codebuddy-cn/glm-5.3（渠道钉死）
 * - zcode-zai/GLM-5.3、loomy/spark-x
 * - 家族前缀 / 裸 id 只有在**唯一渠道**匹配时才可用；多渠道同名必须用渠道前缀
 *   或 manual group（group/<名称>）。
 */
export function resolveModel(modelInput, defaultProvider = "auto") {
  const raw = String(modelInput || "").trim();
  if (!raw) return null;

  const slash = raw.indexOf("/");
  let prefix = null;
  let modelId = raw;
  if (slash > 0) {
    prefix = raw.slice(0, slash);
    modelId = raw.slice(slash + 1);
  }

  const target = prefix ? PREFIX_ALIASES[prefix] || prefix : null;

  if (target) {
    if (PROVIDER_MODELS[target]) {
      const model = findModel(target, modelId);
      return model ? resolved(target, model) : null;
    }
    if (FAMILIES.some((family) => family.id === target)) {
      const family = FAMILIES.find((f) => f.id === target);
      const matches = family.providers
        .map((providerId) => ({ providerId, model: findModel(providerId, modelId) }))
        .filter((item) => item.model);
      // 多渠道同名 → 拒绝自动聚合，必须手动建组或使用渠道前缀。
      if (matches.length !== 1) return null;
      return resolved(matches[0].providerId, matches[0].model);
    }
    return null;
  }

  // 裸 id：默认 provider 钉死时只在该渠道解析；否则要求全局唯一。
  const preferred = PREFIX_ALIASES[defaultProvider] || defaultProvider;
  if (preferred && PROVIDER_MODELS[preferred]) {
    const model = findModel(preferred, modelId);
    if (model) return resolved(preferred, model);
  }
  // 家族级默认（设置页允许 codebuddy / zcode / qoder / opencode 等）：
  // 与「家族前缀」同语义——家族内唯一命中即解析；家族内多渠道同名仍拒绝
  // （跨渠道聚合必须手动建组）。此前这里不认家族 id，家族默认退化成全局
  // 唯一查找：一旦模型在其它家族也有同名，直接 404，「聚合」承诺落空。
  const preferredFamily = preferred ? FAMILIES.find((f) => f.id === preferred) : null;
  if (preferredFamily) {
    const matches = preferredFamily.providers
      .map((providerId) => ({ providerId, model: findModel(providerId, modelId) }))
      .filter((item) => item.model);
    if (matches.length === 1) return resolved(matches[0].providerId, matches[0].model);
    if (matches.length > 1) return null;
  }
  const all = [];
  for (const family of FAMILIES) {
    for (const providerId of family.providers) {
      const model = findModel(providerId, modelId);
      if (model) all.push({ providerId, model });
    }
  }
  if (all.length !== 1) return null;
  return resolved(all[0].providerId, all[0].model);
}

/** 渠道展示名（UI / 日志用）。 */
export function channelLabel(providerId) {
  for (const family of FAMILIES) {
    if (family.channelLabels[providerId]) return family.channelLabels[providerId];
  }
  return providerId;
}
