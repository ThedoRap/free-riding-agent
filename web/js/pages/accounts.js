import { errorFrameHtml } from "../frame.js";
import { esc, on, copyText, safeOpenUrl } from "../dom.js";
import { apiGet, apiPost, apiPut, apiDelete, subscribeSse } from "../api.js";
import { toast } from "../toast.js";
import { icon } from "../icons.js";
import { channelLogo } from "../channel-logos.js";
import { tokenBadge, accountStatusPill } from "../components/status-pill.js";
import { renderOAuthCard, renderImportCard, transition } from "../components/oauth-flow.js";
import { openModal, closeModal, confirmModal } from "../components/modal.js";
import { closeRemotePanel } from "../components/remote-login.js";
import { renderBaiduQrCard, startBaiduQr, stopBaiduQr, isBaiduQrActive, baiduQrBody, baiduQrPoints } from "../components/baidu-qr.js";
import { renderMonkeycodeLoginCard, submitMonkeycodeLogin, switchMonkeycodeTab, sendMonkeycodeSms, submitMonkeycodeSmsLogin, startMonkeycodeWechat } from "../components/monkeycode-login.js";
import { renderOrcatermLoginCard, sendOrcatermSms, verifyOrcatermSms, switchOrcatermTab, startOrcatermQr, submitOrcatermEmail } from "../components/orcaterm-login.js";
import { renderTeleagent189Card, sendTeleagent189Sms, submitTeleagent189Login, openTeleagentAuthorize, submitTeleagent189Callback } from "../components/teleagent-login.js";
import { startHuaweiQr, stopHuaweiQr } from "../components/huawei-qr.js";
import { renderBaiduSmsCard, sendBaiduSms, verifyBaiduSms, chooseBaiduSecondCard, stopBaiduSms, baiduSmsBody, baiduSmsPoints } from "../components/baidu-sms.js";
import { loginShell, loginMethodTabs, loginStatus, loginPoints, setLoginRelayOptions, currentLoginRelayId, IMPORT_RELAY_SELECT_ID } from "../components/login-ui.js";
import {
  renderOfficeAceCard,
  startOfficeAceFlow,
  stopOfficeAceLogin,
  completeOfficeAceWithCallback,
} from "../components/officeace-login.js";
import {
  renderPasteOAuthCard,
  startPasteOAuth,
  completePasteOAuth,
  stopPasteOAuth,
} from "../components/paste-oauth.js";
import {
  renderClineDeviceCard,
  startClineDevice,
  stopClineDeviceLogin,
} from "../components/cline-login.js";
import {
  renderAutoclawOauthCard,
  startAutoclawOauth,
  completeAutoclawOauth,
  stopAutoclawOauth,
} from "../components/autoclaw-oauth.js";
import { createStore } from "../store.js";
import {
  providerMeta,
  familyMeta,
  providerTag,
  familyTag,
  emptyState,
  loadingBlock,
  formatDateTime,
  percent,
  errorMessage,
  creditHeadline,
  museWebCreditBlock,
  quotaBars,
} from "../ui.js";

/**
 * 账号页：每个 family 一张卡（渠道定义见下方 FAMILIES）。
 * 登录形态因渠道而异：OAuth / 设备码 / 短信 / 扫码 / Cookie 粘贴 / API Key 导入。
 * 本页只按 FAMILIES 的声明渲染，不针对某个渠道写死文案。
 */

const FAMILIES = {
  codebuddy: {
    label: "CodeBuddy",
    channels: [
      { provider: "codebuddy-cn", label: "CN" },
      { provider: "codebuddy-intl", label: "International" },
    ],
    oauth: true,
  },
  zcode: {
    label: "ZCode",
    // ── 只保留 BigModel / Z.AI 两个登录入口（2026-11-04）─────────────
    // 原来 5 个渠道各登录一次（BigModel / Z.AI / Start Plan / Idle / Highspeed），
    // 但后三个是**同一个账号可能持有的套餐**，不是独立平台：
    //   · 一次 Z.AI 授权拿到的 Coding Plan JWT 就能查该账号全部套餐
    //   · 按套餐分别登录会得到一个账号被拆成 5 条记录，且用户根本不知道该选哪个
    // 现在：选平台登录 → 自动发现该账号持有的所有套餐 → 各生成一个账号记录
    // （由 accounts/login-flows.js 的展开逻辑完成）。
    channels: [
      { provider: "zcode-bigmodel", label: "智谱 BigModel" },
      { provider: "zcode-zai", label: "Z.AI" },
    ],
    oauth: false,
    tokenLabel: "API Key / OAuth token",
    placeholder: "粘贴 Z.AI 或 BigModel API Key，或点下方按钮走 OAuth 登录",
    note: "登录后自动识别该账号持有的全部套餐（Start Plan / Idle / Highspeed 等），无需按套餐分别登录。登录成功时会立即尝试领取一次免费套餐；每日自动领取需在「任务计划」里勾选 zcodeClaim。",
  },
  loomy: {
    label: "Loomy",
    channels: [{ provider: "loomy", label: "Loomy" }],
    oauth: false,
    tokenLabel: "session",
    placeholder: "粘贴 Loomy 32 位 session",
    hideRefresh: true,
    note: "支持短信验证码 / 微信扫码 / 密码登录，也可直接粘贴 session。",
    login: "loomy",
  },
  minimax: {
    label: "MiniMax",
    channels: [{ provider: "minimax", label: "MiniMax Code" }],
    oauth: false,
    tokenLabel: "access_token",
    placeholder: "粘贴 MiniMax access_token",
    note: "支持官方设备码登录，也可手动粘贴 token。",
    login: "minimax",
  },
  catpaw: {
    label: "CatPaw",
    channels: [{ provider: "catpaw", label: "CatPaw" }],
    oauth: false,
    tokenLabel: "token",
    placeholder: "粘贴 CatPaw passport token",
    note: "Passport 登录；任务为新人注册奖励 / 活动领取，不是每日签到。",
    login: "catpaw",
  },
  xiaohuanxiong: {
    label: "小浣熊",
    channels: [{ provider: "xiaohuanxiong", label: "小浣熊" }],
    oauth: false,
    tokenLabel: "access_token",
    placeholder: "粘贴小浣熊 access_token（JWT）",
    note: "支持网页授权码登录，也可粘贴 access_token / refresh_token。",
    login: "xiaohuanxiong",
  },
  trae: {
    label: "Trae Work",
    // 国内版 / 国际版两个通道（与 qoder 同构）。
    // 端点由 gateway/trae.js::traeRegionConfig 按 provider id 分家：
    //   trae      → trae-api-cn.mchost.guru / www.trae.cn / stable_cn
    //   trae-intl → core-normal.trae.ai  / www.trae.ai / stable_intl
    channels: [
      { provider: "trae", label: "国内版" },
      { provider: "trae-intl", label: "国际版" },
    ],
    oauth: false,
    tokenLabel: "accessToken",
    placeholder: "粘贴 Trae accessToken（Cloud-IDE-JWT）",
    note: "国内版走 trae.cn，国际版走 trae.ai；两者凭据不通用。支持官方登录回调链接换取凭证，也可粘贴 auth 文件中的 accessToken。",
    login: "trae",
  },
  qoder: {
    label: "Qoder",
    channels: [
      { provider: "qoder-cn", label: "国内版" },
      { provider: "qoder-intl", label: "国际版" },
    ],
    oauth: false,
    tokenLabel: "access_token / PAT",
    placeholder: "粘贴 Qoder access_token 或 pt- 开头的 PAT",
    note: "内置 COSY 签名推理；支持设备授权登录、PAT 导入、每日签到与活动领取。",
    login: "qoder",
  },
  dumate: {
    label: "DuMate",
    // 2026-10-22 开放（用户要求）。注意：浏览器登录（/api/accounts/dumate/start）依赖
    // 本机 Edge/Chrome，Linux 无图形界面的服务器上会直接报「未找到 Edge / Chrome」。
    // 服务器部署请走「粘贴 Cookie」通道，见 note。
    channels: [{ provider: "dumate", label: "百度搭子" }],
    oauth: false,
    tokenLabel: "Cookie",
    placeholder: "粘贴 dumate.baidu.com 完整 Cookie（至少含 BDUSS）",
    hideRefresh: true,
    note: "推荐在本机浏览器登录 dumate.baidu.com 后，从 /api/dumate/* 请求复制完整 Cookie（不是 document.cookie）。除 BDUSS 外还需 BCE/CAS 会话 Cookie；网关会按官方 H5 流程同步并用 token/get 校验。",
  },
  teleagent: {
    label: "TeleAgent",
    channels: [{ provider: "teleagent", label: "天翼 AI" }],
    oauth: false,
    tokenLabel: "JWT",
    placeholder: "粘贴 TeleAgent JWT（X-Token）",
    note: "天翼账号统一登录（open.e.189.cn）：浏览器换取一次登录会话，之后发码与提交全部走 HTTP、自动换取 JWT。该渠道当前只有短信验证码入口。",
    login: "teleagent",
  },
  cline: {
    label: "Cline",
    channels: [
      { provider: "cline-free", label: "Free" },
      { provider: "cline-pass", label: "Pass" },
    ],
    oauth: false,
    tokenLabel: "accessToken",
    placeholder: "粘贴 Cline accessToken（通常以 workos: 开头）",
    note: "Cline Free / Pass 使用同一 accessToken；Free 池模型免费，Pass 需要订阅。",
  },
  autoclaw: {
    label: "AutoClaw",
    channels: [
      { provider: "autoclaw-cn", label: "CN" },
      { provider: "autoclaw-global", label: "Global" },
    ],
    oauth: false,
    tokenLabel: "accessToken",
    placeholder: "粘贴 AutoClaw accessToken（CN 也可用手机验证码登录）",
    deviceIdField: true,
    note: "CN 支持手机验证码登录；Global 需手动导入 accessToken。",
    login: "autoclaw",
  },
  kuku: {
    label: "KukuAI",
    channels: [{ provider: "kuku", label: "百度文库" }],
    oauth: false,
    tokenLabel: "Cookie",
    placeholder: "粘贴 kuku.baidu.com 完整 Cookie（含 BDUSS / STOKEN / BAIDUID）",
    hideRefresh: true,
    note: "请粘贴 kuku.baidu.com 的完整 Cookie（含 BDUSS / BAIDUID / genflowpro STOKEN）。DuMate/BCE 的 Cookie 与 KukuAI 业务会话不通用。",
  },
  monkeycode: {
    label: "MonkeyCode",
    channels: [
      { provider: "monkeycode", label: "国内版" },
      { provider: "monkeycode-intl", label: "国际版" },
    ],
    oauth: false,
    tokenLabel: "Session",
    placeholder: "粘贴 monkeycode_ai_session 的值",
    hideRefresh: true,
    note: "session 有效期 30 天且无 refresh。上游用 WebSocket 承载任务流；建任务需要 image_id（新账号无历史任务时需手填）。",
  },
  accio: {
    label: "Accio",
    channels: [
      { provider: "accio", label: "国际版" },
      { provider: "accio-cn", label: "国内版" },
    ],
    oauth: false,
    tokenLabel: "Token",
    placeholder: "粘贴 Accio access token",
    note: "推理走阿里 Phoenix 网关的 ADK 信封（Gemini 风格），token 放在 body 里而不是 Authorization。",
  },
  codearts: {
    label: "CodeArts",
    channels: [{ provider: "codearts", label: "华为云" }],
    oauth: false,
    tokenLabel: "凭据 JSON",
    placeholder: "粘贴 CodeArts 登录换到的凭据 JSON（含 AK/SK/STS、PKCE verifier、DPoP 私钥）",
    hideRefresh: true,
    note: "每个请求用 SDK-HMAC-SHA256 签名，并先占会话槽（每账号 3 路并发）。凭据整块存放在账号里，网关自动续期。",
  },
  antigravity: {
    label: "Antigravity",
    channels: [{ provider: "antigravity", label: "Google" }],
    oauth: false,
    tokenLabel: "refresh_token",
    placeholder: "粘贴 Google OAuth refresh_token",
    hideRefresh: true,
    note: "推理走 Cloud Code Assist（v1internal 通道，只有 Gemini 系）。access_token 只活一小时，refresh_token 才是长期主凭证——丢了只能重新授权。",
  },
  officeace: {
    label: "OfficeAce",
    channels: [{ provider: "officeace", label: "华为云果办" }],
    oauth: false,
    tokenLabel: "凭据",
    placeholder: "model_app_key||model_app_secret@https://模型网关基址/v2",
    hideRefresh: true,
    note: "上游本身 OpenAI 兼容，鉴权是 Basic。只导入网关凭据即可聊天；要查配额还需控制面临时凭据（AK/SK）。",
  },
  orcaterm: {
    label: "OrcaTerm",
    channels: [{ provider: "orcaterm", label: "腾讯云遨驰" }],
    oauth: false,
    tokenLabel: "JWT",
    placeholder: "粘贴 OrcaTerm 的 oauth_access_token（JWT）",
    note: "对话是「建会话 → SSE」两步。JWT 约 2 小时，网关用 OAuthRefreshToken 自动续期。",
  },
  codex: {
    label: "Codex",
    channels: [{ provider: "codex", label: "ChatGPT" }],
    oauth: false,
    tokenLabel: "token",
    placeholder: "粘贴 SIWC 登录得到的 access_token",
    note: "ChatGPT 订阅（Sign in with ChatGPT）。支持粘贴回调链接登录与 token 导入；上游是 Responses 协议。",
    login: "cpa-codex",
  },
  claude: {
    label: "Claude",
    channels: [{ provider: "claude", label: "Claude Code" }],
    oauth: false,
    tokenLabel: "token",
    placeholder: "粘贴 Claude Code OAuth access_token",
    note: "Claude Code 订阅 OAuth。支持粘贴回调链接登录与 token 导入；refresh_token 自动续期。",
    login: "cpa-claude",
  },
  grok: {
    label: "Grok",
    channels: [{ provider: "grok", label: "xAI" }],
    oauth: false,
    tokenLabel: "token",
    placeholder: "粘贴 xAI OAuth access_token",
    note: "xAI Grok CLI 订阅。支持设备码登录（服务器友好）与 token 导入；上游是 Responses 协议。",
    login: "cpa-grok",
  },
  kimicode: {
    label: "KimiCode",
    channels: [{ provider: "kimicode", label: "Kimi Code 订阅" }],
    oauth: false,
    tokenLabel: "token",
    placeholder: "粘贴 Kimi Code OAuth access_token",
    note: "Kimi Code 订阅（逆向自 Kimi Code 桌面端 v1.2.0）。支持设备码登录与 token 导入；上游是 Anthropic 兼容 /coding/v1/messages。",
    login: "cpa-kimicode",
  },
  kimiwork: {
    label: "KimiWork",
    channels: [{ provider: "kimiwork", label: "Kimi 桌面账号" }],
    oauth: false,
    tokenLabel: "access_token",
    placeholder: "粘贴 Kimi 桌面账号 access_token（兜底；正常走短信登录）",
    note: "Kimi 桌面端账号体系（逆向自 Kimi.exe）：手机验证码登录，自动换 coding apiKey，上游 Anthropic /coding/v1/messages。",
    login: "kimiwork",
  },
  muse: {
    label: "Muse",
    channels: [{ provider: "muse", label: "Meta" }],
    oauth: false,
    tokenLabel: "token",
    placeholder: "粘贴 Muse API key 或 dca: 开头的 DCA token",
    note: "Meta Muse Build 订阅。设备码登录后自动换取长期 API key；上游是 Responses 协议。",
    login: "cpa-muse",
  },
  museweb: {
    label: "MuseWeb",
    channels: [{ provider: "museweb", label: "Meta 网页端" }],
    oauth: false,
    tokenLabel: "Cookie",
    placeholder: "粘贴 muse.ai 完整 Cookie（也可用下面的邮箱验证码登录）",
    note: "muse.ai 网页端。推荐用邮箱验证码登录（点「邮箱登录」）；也可粘贴完整 Cookie。登录后网关自动解析 VM 并换 Noise 通道凭据，对话全程在 Noise_XX 加密通道内。",
    emailLogin: true,
  },
  devin: {
    label: "Devin",
    channels: [{ provider: "devin", label: "Devin" }],
    oauth: false,
    tokenLabel: "session token",
    placeholder: "粘贴 devin-session-token$ 开头的会话 token",
    hideRefresh: true,
    note: "Devin 订阅（Codeium exa 后端，Connect-RPC protobuf 链路）。登录走官方 headless 手工授权码形态，session token 长效无 refresh。",
    login: "cpa-devin",
  },
  ollama: {
    label: "Ollama",
    channels: [{ provider: "ollama", label: "Cloud" }],
    oauth: false,
    tokenLabel: "API Key",
    placeholder: "粘贴 Ollama Cloud API Key",
    apiKeyOnly: true,
    note: "聊天走官方 OpenAI 兼容接口；套餐页通过 /api/balance 展示云端额度。API Key 在 ollama.com/settings/keys 创建。",
  },
  opencode: {
    label: "OpenCode",
    channels: [
      { provider: "opencode-zen", label: "Zen" },
      { provider: "opencode-go", label: "Go" },
    ],
    oauth: false,
    tokenLabel: "API Key",
    placeholder: "粘贴 OpenCode API Key",
    apiKeyOnly: true,
    note: "Zen 为按量计费，Go 为订阅制；同一个 API Key 可以分别导入两个渠道。",
  },
  opendesign: {
    label: "OpenDesign",
    channels: [{ provider: "opendesign", label: "Cloud" }],
    oauth: false,
    tokenLabel: "API Key",
    placeholder: "粘贴 sk-amr- 开头的 API Key",
    apiKeyOnly: true,
    note: "聊天走 https://amr-link.open-design.ai/v1（OpenAI 兼容）。额度/套餐到期需要控制台 Cookie：登录 open-design.ai/cloud 后 F12 → Network → 任一 amr-api 请求 → 复制整条 Cookie 填到账号卡「控制台 Cookie」；workspaceId 可留空，网关会用 /workspaces/current 自动取。API Key 官方不支持查额度（issue #8674）。",
  },
  commandcode: {
    label: "Command Code",
    channels: [{ provider: "commandcode", label: "Command Code" }],
    oauth: false,
    tokenLabel: "API Key",
    placeholder: "粘贴 user_ 开头的 API Key",
    note: "上游是 NDJSON 流（HTTP 恒 200，错误在流内）。会按 key 派生稳定设备指纹并做一次预请求。套餐倍率随订阅档位自动从官方文档抓取。",
  },
  custom: {
    label: "自定义渠道",
    channels: [{ provider: "custom", label: "Custom" }],
    oauth: false,
    custom: true,
    note: "接入任意 OpenAI / Anthropic 兼容的第三方网关。",
  },
};

const store = createStore({
  accounts: [],
  relays: [],
  settings: null,
  customChannels: [],
  // 自定义渠道表单草稿：null 表示新增态；有值时回填为编辑态
  channelDraft: null,
  quotas: [],
  loading: true,
  // 最近一次 refresh() 的失败原因；null 表示没有错误。
  // refresh 成功时会被清成 null，否则「刷新前失败、刷新后成功」会一直显示错误框架。
  error: null,
  // 默认 `__all__`：首屏给全部账号。旧默认是 "codebuddy"，用户只接别的渠道时
  // 首屏白屏（实测 599 个账号里全是 opencode/ollama，codebuddy 一个都没有）。
  activeFamily: "__all__",
  // 必须跟着 activeFamily 一起清空。这里曾残留 "codebuddy-cn"：家庭视图已是
  // 「全部渠道」，而 provider 仍指向 codebuddy，于是所有按 activeProvider 取作用域
  // 的操作（探测、登录、批量任务）都落在一个没有账号的渠道上，表现为「点了没反应」。
  activeProvider: null,
  // 当前展开的账号 id（表格行内展开，一次只开一个；null 表示全收起）
  expandedAccount: null,
  // 分页：604 个账号全渲染实测 #view.scrollHeight = 27132px（30 屏），比
  // 改造前的卡片墙还长 16 倍。分页而不是虚拟滚动 —— 虚拟滚动会让 Ctrl+F
  // 失效、行内展开状态难管，且审计抓不到视口外元素。每页 50 行约 2200px。
  page: 1,
  pageSize: 50,
  flows: {},
  usages: {},
  busy: {},
  logins: {},
});

let container = null;
let unsubscribe = null;
let flowSubs = new Map();
let loginTimers = new Map();
let loginTabs = new Map();
let refreshHandler = null;
/**
 * 「添加账号」弹层 B（该渠道的登录 / 导入表单）。
 * { overlay, close, family, provider }
 *
 * 为什么需要它（task-12）：登录流程会轮询更新 store.flows / store.logins，
 * 页面通过 store.subscribe 重渲染 #view，但弹层 B 的 DOM 在 #modal-root 里、
 * 是独立子树，不会跟着更新 —— 扫码状态/设备码/登录结果都会「卡住不动」。
 * 所以 subscribe 里要同时刷新它（见 rerenderAuthModal）。
 */
let authModal = null;
/**
 * 事件监听回收器。
 *
 * #view 是复用的同一个 DOM 节点，而 bind() 每次进页面都会往 container 上挂一批
 * 监听器。此前 on() 的返回值（disposer）被整体丢弃，destroy() 只清空引用，
 * 于是每进出一次页面就多叠一层监听：点一次「添加渠道」会发 N 次 POST，
 * 线上因此出现过同一渠道被创建两次（createdAt 相差 26ms、key 完全相同）。
 * 用一个 AbortController 统一持有，destroy() 时一次性断开。
 */
let bindController = null;

function familyOf(account) {
  return account.family || (account.provider?.startsWith("codebuddy") ? "codebuddy" : account.provider);
}

/**
 * 取某个渠道（family）的配置。
 *
 * ── 为什么要能显式指定 family（task-12）──────────────────────
 * 原来只有 activeFamilyConfig()，永远读 store 里当前选中的渠道。
 * task-12 要把「添加账号」全流程放进弹层：用户在弹层里点 Ollama 时，
 * 页面本身不切到 Ollama（不点 chip），但弹层里要渲染「Ollama 的登录/导入表单」。
 * 如果表单仍然读 activeFamilyConfig()，它会渲染成「当前页面渠道」的表单，
 * 而不是用户点选的那个 —— 所以 loginCard / authSection 都要能接收显式 family。
 */
function familyConfig(name) {
  return FAMILIES[name] || FAMILIES.codebuddy;
}

function activeFamilyConfig() {
  return familyConfig(store.get().activeFamily);
}

function activeProvider() {
  return store.get().activeProvider;
}

function usageTotal(a, s) {
  return s.usages[a.id]?.quotas?.["Total Points"] || a.lastUsage?.totalPoints || null;
}

function quotaForAccount(a, s) {
  return (s.quotas || []).find((item) => item.id === a.id) || null;
}

/**
 * 账号积分展示：与积分页共用同一套口径与组件，两页数字与进度条方向必然一致。
 *
 * 优先用 /api/quotas 的归一结果（creditSummary，所有渠道同一算法）；
 * 只有 codebuddy 的 /api/accounts/:id/usage 那份 Total Points 兜底——
 * 它和 Total Points 同源，仍属同一口径。
 */
function usageBlock(a, s) {
  const quota = quotaForAccount(a, s);
  if (quota?.creditSummary) {
    if (quota.creditSummary.displayKind === "museweb") return museWebCreditBlock(quota.creditSummary);
    return quotaBars(quota) || `<div class="credit-block">${creditHeadline(quota.creditSummary)}</div>`;
  }
  if (quota?.error) {
    return `<div class="usage-wrap"><div class="usage-top"><span>用量</span><span class="error-text">${esc(quota.error)}</span></div></div>`;
  }
  if (quota?.note) {
    return `<div class="usage-wrap"><div class="usage-top"><span>用量</span><span class="muted">${esc(quota.note)}</span></div></div>`;
  }
  const total = usageTotal(a, s);
  if (total) {
    const used = Math.min(Math.max(0, Number(total.used) || 0), Number(total.total) || 0);
    return `<div class="credit-block">${creditHeadline({
      remaining: Math.max(0, (Number(total.total) || 0) - used),
      total: Number(total.total) || 0,
      used,
      hasTotal: (Number(total.total) || 0) > 0,
    })}</div>`;
  }
  return `<div class="usage-wrap">
    <div class="usage-top"><span>用量</span><span>尚未查询</span></div>
    <div class="usage-track"><div class="usage-fill" style="width:0%"></div></div>
  </div>`;
}

function relayOptions(selected) {
  const relays = store.get().relays.filter((r) => r.enabled && !r.mock);
  return [
    `<option value="">全局中继 / 直连</option>`,
    ...relays.map((r) => `<option value="${esc(r.id)}" ${selected === r.id ? "selected" : ""}>${esc(r.name)}（${esc(r.type)}）</option>`),
  ].join("");
}

/**
 * 出口 IP 选择器：从所选中继的 IP 池里选，也允许保留自定义值。
 *
 * 此前只给一个空文本框，用户必须自己去中继页复制 IP 再粘回来，
 * 既容易打错也不知道有哪些可选。现在按已绑定的中继列出其 IP 池；
 * 仍保留「自定义」入口，兼容未加入池但已配在网卡上的地址。
 */
function relayIpSelect(account, relays, { forModal = false } = {}) {
  const relay = (relays || []).find((r) => r.id === account.relayId);
  const pool = Array.isArray(relay?.ips) ? relay.ips : [];
  const current = String(account.relayIp || "");
  // 编辑弹窗用固定 id（由保存逻辑读取）；卡片内用 data 属性（事件委托）
  const attrs = forModal ? `id="edit-account-ip"` : `data-bind-ip-select="${esc(account.id)}"`;
  const textAttrs = forModal ? `id="edit-account-ip"` : `data-bind-ip="${esc(account.id)}"`;
  // 中继未选或无 IP 池时退回文本输入
  if (!relay || pool.length === 0) {
    return `<input type="text" ${textAttrs} value="${esc(current)}" placeholder="留空 = 默认">`;
  }
  // 池里存的是 CIDR（203.0.113.10/32），展示时去掉 /32
  const options = pool.map((cidr) => String(cidr).replace(/\/32$/, ""));
  const inPool = options.includes(current);
  return `<select ${attrs}>
    <option value="" ${current === "" ? "selected" : ""}>默认出口</option>
    ${options.map((ip) => `<option value="${esc(ip)}" ${current === ip ? "selected" : ""}>${esc(ip)}</option>`).join("")}
    ${!inPool && current ? `<option value="${esc(current)}" selected>${esc(current)}（自定义）</option>` : ""}
  </select>`;
}


/**
 * 该账号是否存在可执行的自动任务 → 决定要不要显示「任务」按钮。
 *
 * 判据来自服务端下发的 taskDefinitions（唯一权威），不再在前端维护
 * 渠道白名单。旧实现是硬编码数组，codearts / officeace 的任务早就
 * 实现并进了调度器，但数组里没有 → 界面上没有按钮
 * （用户报「CodeArts 缺少任务按钮」，同一类问题此前在任务勾选面板也犯过）。
 */
function hasTasksForProvider(provider, s) {
  const catalog = Array.isArray(s.settings?.taskDefinitions) ? s.settings.taskDefinitions : [];
  if (catalog.length === 0) {
    // settings 还没加载完：宁可先不显示，避免出现「点了没反应」的按钮
    return false;
  }
  return catalog.some((def) => !def.hidden && Array.isArray(def.providers) && def.providers.includes(provider));
}


/**
 * OpenCode Go 套餐选择（仅 opencode-go 账号卡渲染）。
 * 三档共用同一个 API Key 与真实 usage 端点，差异只在套餐档位：
 * meta.opencodePlan 决定 quota-service 输出的套餐标签
 *（OpenCode Go / Go Plus / Go Teams）。保存后立即刷新用量。
 */
const OPENCODE_PLAN_OPTIONS = [
  { value: "go", label: "OpenCode Go" },
  { value: "go-plus", label: "OpenCode Go Plus" },
  { value: "go-teams", label: "OpenCode Go Teams" },
];

function opencodePlanSelect(account) {
  if (account.provider !== "opencode-go") return "";
  const current = account.opencodePlan || "go";
  return `<span class="muted" style="font-size:10.5px">套餐</span>
    <select data-opencode-plan="${esc(account.id)}" style="width:auto;min-width:150px;min-height:30px;padding:4px 28px 4px 8px;font-size:11px">
      ${OPENCODE_PLAN_OPTIONS.map((opt) => `<option value="${esc(opt.value)}" ${current === opt.value ? "selected" : ""}>${esc(opt.label)}</option>`).join("")}
    </select>`;
}

function openDesignSessionRow(account) {
  if (account.provider !== "opendesign") return "";
  return `<div class="account-meta" style="margin-top:8px;align-items:center;gap:6px;flex-wrap:wrap">
    <span class="muted" style="font-size:10.5px">控制台 Cookie</span>
    <input type="password" data-od-session="${esc(account.id)}" placeholder="${account.odSessionSet ? "已填写（留空不修改）" : "粘贴 F12 里的 Cookie（查额度用，可留空）"}" autocomplete="off" style="width:300px;min-height:30px;font-size:11px;padding:4px 8px">
    <span class="muted" style="font-size:10.5px">workspaceId</span>
    <input type="text" data-od-workspace="${esc(account.id)}" value="${esc(account.odWorkspaceId || "")}" placeholder="留空自动取 current" autocomplete="off" style="width:180px;min-height:30px;font-size:11px;padding:4px 8px">
    <button type="button" class="btn btn-sm" data-od-save="${esc(account.id)}">保存</button>
    ${account.odSessionSet ? "" : `<span class="muted" style="font-size:10.5px">额度需控制台 Cookie；API Key 官方暂不支持（issue #8674）</span>`}
  </div>`;
}

/**
 * 渠道筛选条（task-4 重构：取代原来的 28 张卡片墙）。
 *
 * ── 为什么换掉卡片墙 ────────────────────────────────────────
 * 旧结构是「28 张 provider 卡片 → 点一张 → 再点渠道 tab → 才看到账号」。
 * 用户要看「我有哪些账号」得点三次，且首屏全是空渠道卡片（大多数用户
 * 只接了 3–5 个渠道）。改成横向 chip：一眼看全部渠道 + 各自账号数，
 * 点一次就切过去。`data-family-tab` 保留，事件委托照旧生效。
 */
function providerBar(s) {
  // ── 这里曾经有 bug：第二项解构出来的 cfg 上并没有 id 字段 ──────────
  // FILTER 原本写的是 `([, cfg]) => !cfg.hidden && (cfg.custom || ...)`，
  // 然后用 `cfg.id` 去和账号的 family 比对。但 FAMILIES 的 32 个条目
  // 全部没有定义 id —— 渠道标识就是 Object.entries 的第一项（map key）。
  // 于是 `familyOf(a) === cfg.id` 恒等于 `familyOf(a) === undefined` → 恒 false，
  // 所有非自定义渠道都进不了 chip 条。
  // 实测后果（2924px 真实点击）：992 个账号（opencode 200 / ollama 792）
  // 时 chip 只有「全部」+「自定义渠道」两个，两个真实渠道一个都不显示。
  // 修复：解构第一项为 id，用它比对。
  const visible = Object.entries(FAMILIES).filter(
    ([id, cfg]) => !cfg.hidden && (cfg.custom || s.accounts.some((a) => familyOf(a) === id) || id === s.activeFamily)
  );
  const total = s.accounts.length;
  const allOn = s.activeFamily === "__all__";
  const chips = visible.map(([id, cfg]) => {
    const n = cfg.custom ? s.customChannels.length : s.accounts.filter((a) => familyOf(a) === id).length;
    const on = id === s.activeFamily;
    // chip 里加渠道 logo。
    // 改前 chip 只有文字「Ollama / OpenCode」，用户原话「根本不知道那个是那个」——
    // 渠道名是英文缩写（Ollama / OpenCode / ZCode）时尤其难分辨，
    // 而同一批渠道在下面的 .provider-card 里是有 logo 的（channelLogo(id, 24)），
    // 只有 chip 条漏了。
    // 尺寸 14：.chip 高度 32px（≤720px 时 44px）、padding 左右各 12px，
    // 14px logo + gap 8px + 文字，实测宽度增幅约 22px/chip，4 个 chip 不换行。
    return `<button type="button" class="chip ${on ? "is-on" : ""}" data-family-tab="${esc(id)}" aria-pressed="${on ? "true" : "false"}">
      ${channelLogo(id, 14)}<span class="chip-label">${esc(cfg.label)}</span><span class="chip-count">${n}</span>
    </button>`;
  }).join("");
  return `<div class="bar">
    <span class="bar-label">渠道</span>
    <button type="button" class="chip ${allOn ? "is-on" : ""}" data-family-tab="__all__" aria-pressed="${allOn ? "true" : "false"}">
      ${/* 「全部」不是某个渠道，没有专属 logo，用 layers（叠层）表达「汇总」语义，
             与侧栏「分组」入口的图标同源，用户不会误读成某个具体渠道。
             尺寸 18：渠道 chip 用的是 channelLogo(id, 14)，它返回的 .channel-logo
             盒子是 size+14=28px（内含 5px padding，可见图形 18px）。
             这里如果只给 14px，视觉上会比渠道 logo 小一半 —— 实测就是这样，
             所以取 18px 对齐「可见图形」的尺寸。 */ ""}
      ${icon("layers", 18)}<span class="chip-label">全部</span><span class="chip-count">${total}</span>
    </button>
    ${chips}
    <span class="bar-spacer"></span>
    ${allOn
      ? /* 「添加账号」入口。
           改前没有这个按钮：添加入口藏在各渠道卡内部（展开后的登录卡），
           用户在「全部」视图里找不到「怎么加一个新渠道的账号」。
           只在「全部」视图出现 —— 选中具体渠道时，那个渠道的登录入口
           已经在下方 authSection 里，不需要这个总入口。 */
        `<button type="button" class="btn-x is-sm is-primary" data-act="open-catalog">${icon("plus", 12)} 添加账号</button>`
      : ""}
    <span class="acc-total num">${total} 个账号</span>
  </div>
  ${/* 说明行紧贴筛选条：原来它是 .stack 的独立子项，父级 gap(s4=16)
       与自身 margin-bottom(s3=12) 叠加，实测上方空 36px、下方空 30px，
       中间夹一条高度仅 35px 的说明文字，读起来与上下两块都脱节。
       收进 .bar 内部的下一行（用 .bar-note 的 margin-top 控制），
       gap 只来自一处。 */ ""}
  ${allOn
    ? `<div class="bar-note-row"><p class="bar-note">${icon("info", 12)} 选择具体渠道后可配置登录方式与定时任务</p></div>`
    : ""}`;
}

/**
 * 渠道墙（旧实现，保留给「自定义渠道」等需要看全部入口的场景）。
 *
 * 主列表已经改用 providerBar + 表格；这张墙只在没有账号时会渲染一次，
 * 让用户能看到「支持哪些渠道」。有账号时不再铺满首屏。
 */
/**
 * 到期时间的展示文案。
 *
 * `expiresAt` 是**本地估算**，不是上游承诺。所以三档分开说，不能让用户以为
 * 「本地时间过了 = 这个号废了」：
 *   上游确认可用（探测到 /models 有返回）  → 只报时间，不报警
 *   本地过期但没探过                      → 明说「本地估算」，提示可探测
 *   上游明确拒绝                          → 才说真正过期
 */
function expiryText(a) {
  if (!a.expiresAt) return `<span class="acc-exp">无到期时间</span>`;
  const when = esc(formatDateTime(a.expiresAt));
  const probeOk = a.lastProbe?.ok === true;
  const rejected = a.lastProbe?.ok === false && a.lastProbe?.authRejected;

  if (probeOk && a.locallyExpired) {
    // 上游刚确认可用：本地时间只是估算偏了，说清楚别让人误判
    return `<span class="acc-exp" title="本地估算已到期，但上游仍接受该凭据">本地估算 ${when}（上游确认可用）</span>`;
  }
  if (rejected) {
    return `<span class="acc-exp is-bad">上游已拒绝 ${when}</span>`;
  }
  if (a.locallyExpired) {
    return `<span class="acc-exp is-warn" title="本地估算已到期，尚未向上游确认；不代表示效">本地估算 ${when}（待确认）</span>`;
  }
  return `<span class="acc-exp">估算到期 ${when}</span>`;
}

/** 账号卡（旧实现，保留给自定义渠道的紧凑展示与兼容调用点） */
function accountCard(a, s) {
  const family = familyOf(a);
  const meta = providerMeta(a.provider);
  const familyMetaInfo = familyMeta(family);
  const busy = s.busy[a.id];
  const usage = s.usages[a.id];
  return `<div class="account-card" data-account-row="${esc(a.id)}">
    ${channelLogo(family, 22)}
    <div class="account-main">
      <div class="account-top">
        <span class="account-name">${esc(a.label) || "未命名账号"}</span>
        ${family === a.provider ? providerTag(a.provider) : `${familyTag(family)}${providerTag(a.provider)}`}
        ${accountStatusPill(a.status, { locallyExpired: a.locallyExpired, probe: a.lastProbe })}
        ${a.refreshable ? "" : `<span class="tag">不可续期</span>`}
      </div>
      <div class="account-meta">
        ${tokenBadge(a.accessTokenTail)}
        ${expiryText(a)}
        ${usage?.plan ? `<span>套餐 ${esc(usage.plan)}</span>` : ""}
        ${a.lastTasks?.checkin ? `<span>签到 ${esc(a.lastTasks.checkin.message || a.lastTasks.checkin.status)}</span>` : ""}
        ${a.lastTasks?.compensation ? `<span>领取 ${esc(a.lastTasks.compensation.status)}</span>` : ""}
        ${a.lastTasks?.intlActive ? `<span>活跃 ${esc(a.lastTasks.intlActive.status)}</span>` : ""}
        ${a.lastTasks?.minimaxSignin ? `<span>签到 ${esc(a.lastTasks.minimaxSignin.message || a.lastTasks.minimaxSignin.status)}</span>` : ""}
        ${a.lastTasks?.zcodeClaim ? `<span>领取 ${esc(a.lastTasks.zcodeClaim.message || a.lastTasks.zcodeClaim.status)}</span>` : ""}
        ${a.lastTasks?.xhxCheckin ? `<span>签到 ${esc(a.lastTasks.xhxCheckin.message || a.lastTasks.xhxCheckin.status)}</span>` : ""}
        ${a.lastTasks?.traeCheckin ? `<span>签到 ${esc(a.lastTasks.traeCheckin.message || a.lastTasks.traeCheckin.status)}</span>` : ""}
        ${a.lastTasks?.qoderTasks ? `<span>签到 ${esc(a.lastTasks.qoderTasks.message || a.lastTasks.qoderTasks.status)}</span>` : ""}
        ${a.lastTasks?.teleagentCheckin ? `<span>签到 ${esc(a.lastTasks.teleagentCheckin.message || a.lastTasks.teleagentCheckin.status)}</span>` : ""}
        ${a.lastTasks?.autoclawCheckin ? `<span>签到 ${esc(a.lastTasks.autoclawCheckin.message || a.lastTasks.autoclawCheckin.status)}</span>` : ""}
        ${a.lastRefreshError ? `<span class="error-text" title="${esc(a.lastRefreshError.message)}">自动续期失败：${esc(a.lastRefreshError.message)}</span>` : ""}
      </div>
      ${usageBlock(a, s)}
      ${opencodePlanSelect(a) ? `<div class="account-meta" style="margin-top:8px;align-items:center">${opencodePlanSelect(a)}</div>` : ""}
      ${openDesignSessionRow(a)}
      <div class="account-meta" style="margin-top:8px;align-items:center">
        <span class="muted" style="font-size:10.5px">中继</span>
        <select data-bind-relay="${esc(a.id)}" style="width:auto;min-width:150px;min-height:30px;padding:4px 28px 4px 8px;font-size:11px">
          ${relayOptions(a.relayId)}
        </select>
        <span class="muted" style="font-size:10.5px">出口 IP</span>
        ${relayIpSelect(a, s.relays)}
      </div>
    </div>
    <div class="account-side">
      ${hasTasksForProvider(a.provider, s) ? `<button type="button" class="btn btn-sm" data-run-tasks="${esc(a.id)}" ${busy === "tasks" ? "disabled" : ""}>
        ${icon("sparkles", 13)} 任务
      </button>` : ""}
      ${family !== "custom" ? `<button type="button" class="btn btn-sm" data-usage="${esc(a.id)}" ${busy === "usage" ? "disabled" : ""}>
        ${icon("activity", 13)} ${usage || quotaForAccount(a, s) ? "刷新用量" : "查询用量"}
      </button>` : ""}
      <button type="button" class="btn btn-sm" data-account-logs="${esc(a.id)}" title="查看该账号最近的调用记录">
        ${icon("activity", 13)} 查询
      </button>
      <button type="button" class="btn btn-sm" data-edit-account="${esc(a.id)}">${icon("edit", 13)} 编辑</button>
      <button type="button" class="btn btn-sm" data-relogin="${esc(a.id)}" title="重新登录该账号：完成后原地更新凭据，保留备注与绑定">
        ${icon("key", 13)} 重登
      </button>
      ${a.refreshable ? `<button type="button" class="btn btn-sm" data-refresh="${esc(a.id)}" ${busy === "refresh" ? "disabled" : ""}>
        ${icon("refresh", 13)} 刷新
      </button>` : ""}
      <button type="button" class="btn btn-sm btn-danger" data-delete="${esc(a.id)}" ${busy === "delete" ? "disabled" : ""}>
        ${icon("trash", 13)} 删除
      </button>
    </div>
  </div>`;
}

/**
 * 账号状态 → 徽标。
 *
 * 表格里原来只按 `a.status` 查表，但 status 现在有三档新的语义
 * （valid / expired / unknown），旧的 map 里根本没有 expired 与 valid，
 * 于是一律落进 `status || "未知"` —— 表格会把「已过期」显示成「expired」，
 * 把「有效」显示成「valid」，中文全丢。
 *
 * 这里的文案必须与 accountStatusPill 一致，否则卡片和表格对同一个账号
 * 给出两种说法。
 */
function statusBadge(status, { locallyExpired = false, probe = null } = {}) {
  const map = {
    valid: ["is-ok", "有效"],
    healthy: ["is-ok", "正常"],
    expired: ["is-bad", "已过期"],
    credential_invalid: ["is-bad", "凭据失效"],
    cooldown: ["is-warn", "冷却中"],
    unknown: ["is-warn", "待确认"],
  };
  const [tone, text] = map[status] || ["is-muted", status || "未知"];
  let title = "";
  if (status === "unknown") title = "本地估算已到期，尚未向上游确认";
  else if (status === "valid" && locallyExpired) title = "本地估算已到期，但上游确认仍可用";
  else if (status === "valid" && probe?.models) title = `上游返回 ${probe.models} 个模型`;
  const attr = title ? ` title="${esc(title)}"` : "";
  return `<span class="bdg is-plain ${tone}"${attr}>${esc(text)}</span>`;
}

/** 从 usage/quota 里取一个 0–100 的百分比，没有就返回 null */
function usagePercent(a, s) {
  const u = s.usages[a.id];
  const q = quotaForAccount(a, s);
  const pct = u?.usedPercent ?? q?.usedPercent ?? q?.percent;
  return Number.isFinite(Number(pct)) ? Math.max(0, Math.min(100, Number(pct))) : null;
}

/**
 * 账号表的一行 + 行内展开（task-4 重构）。
 *
 * 旧 accountCard 把「额度、任务、中继、出口 IP、7 个操作按钮」全塞进一张卡，
 * 一屏只放得下 2 个账号。现在主行只留 4 项（名称/渠道/状态/额度），其余收进
 * 展开区 —— 点主行展开。`data-account-row` 与所有按钮上的 data-* 全部保留，
 * 事件委托（`off("click", "[data-edit-account]" ...)` 等）不受影响。
 */
function accountRow(a, s) {
  const family = familyOf(a);
  const meta = providerMeta(a.provider);
  const usage = s.usages[a.id];
  const pct = usagePercent(a, s);
  const open = s.expandedAccount === a.id;
  const busy = s.busy[a.id];
  const metaBits = [];
  if (meta?.label) metaBits.push(esc(meta.label));
  if (a.accessTokenTail) metaBits.push(`<span class="num">${esc(a.accessTokenTail)}</span>`);

  return `<tr class="is-clickable ${open ? "is-active" : ""}" data-account-row="${esc(a.id)}" data-account-toggle="${esc(a.id)}" aria-expanded="${open ? "true" : "false"}">
    <td>
      <div class="acc-name">${esc(a.label) || "未命名账号"}</div>
      <div class="acc-sub">${metaBits.join(" · ") || "—"}</div>
    </td>
    ${/* 渠道列只显示 family（如 OpenCode）。
          原来这里渲染 `family · provider`（OpenCode · OpenCode Zen），
          但 provider 名已经出现在左侧账号列的副行（metaBits 里的 meta.label），
          两列在说同一件事。实测渠道列因此需要 183px，简化后约 90px。
          完整 provider 仍可从账号列副行和展开区看到。 */ ""}
    <td class="acc-fam">${familyMeta(family).label}</td>
    <td>${statusBadge(a.status, { locallyExpired: a.locallyExpired, probe: a.lastProbe })}</td>
    <td class="col-num acc-quota">
      ${pct === null
        ? `<span class="acc-none">—</span>`
        : `<div class="meter-row"><div class="meter"><div class="meter-fill ${pct >= 90 ? "is-bad" : pct >= 70 ? "is-warn" : ""}" style="width:${pct}%"></div></div><span class="num">${Math.round(pct)}%</span></div>`}
    </td>
    <td class="col-num acc-expand">${open ? "▾" : "▸"}</td>
  </tr>
  ${open ? `<tr class="acc-detail"><td colspan="5"><div class="acc-detail-body">
    <div class="acc-detail-meta">
      ${tokenBadge(a.accessTokenTail)}
      ${expiryText(a)}
      ${usage?.plan ? `<span>套餐 ${esc(usage.plan)}</span>` : ""}
      ${a.refreshable ? "" : `<span class="bdg is-plain is-muted">不可续期</span>`}
      ${a.lastRefreshError ? `<span class="error-text">续期失败：${esc(a.lastRefreshError.message)}</span>` : ""}
    </div>
    ${usageBlock(a, s)}
    ${opencodePlanSelect(a) ? `<div class="acc-detail-row">${opencodePlanSelect(a)}</div>` : ""}
    ${openDesignSessionRow(a)}
    <div class="acc-detail-row">
      <span class="acc-detail-k">中继</span>
      <select data-bind-relay="${esc(a.id)}" style="width:auto;min-width:150px">
        ${relayOptions(a.relayId)}
      </select>
      <span class="acc-detail-k">出口 IP</span>
      ${relayIpSelect(a, s.relays)}
    </div>
    <div class="acc-detail-actions">
      ${hasTasksForProvider(a.provider, s) ? `<button type="button" class="btn-x is-sm" data-run-tasks="${esc(a.id)}" ${busy === "tasks" ? "disabled" : ""}>${icon("sparkles", 12)} 任务</button>` : ""}
      ${family !== "custom" ? `<button type="button" class="btn-x is-sm" data-usage="${esc(a.id)}" ${busy === "usage" ? "disabled" : ""}>${icon("activity", 12)} ${usage || quotaForAccount(a, s) ? "刷新用量" : "查询用量"}</button>` : ""}
      <button type="button" class="btn-x is-sm" data-account-logs="${esc(a.id)}">${icon("activity", 12)} 调用记录</button>
      <button type="button" class="btn-x is-sm" data-edit-account="${esc(a.id)}">${icon("edit", 12)} 编辑</button>
      <button type="button" class="btn-x is-sm" data-relogin="${esc(a.id)}">${icon("key", 12)} 重登</button>
      ${a.refreshable ? `<button type="button" class="btn-x is-sm" data-refresh="${esc(a.id)}" ${busy === "refresh" ? "disabled" : ""}>${icon("refresh", 12)} 刷新</button>` : ""}
      <button type="button" class="btn-x is-sm is-danger" data-delete="${esc(a.id)}" ${busy === "delete" ? "disabled" : ""}>${icon("trash", 12)} 删除</button>
    </div>
  </div></td></tr>` : ""}`;
}

/**
 * 渠道墙：每个渠道一张卡片，用**渠道 logo** 而不是首字母缩写。
 *
 * 此前这里是 `PROVIDER_CARD_SHORT` 里的两个字母（CB / ZC / LO…）。问题是那张表
 * 经常忘了随渠道扩充而更新，缺项时退回 `meta.short.slice(0,3)` —— 渠道墙与账号卡
 * 便出现「CMD」「ORC」这类临时缩写，和旁边的官方图标完全不是一套观感，用户看到
 * 的就是「每个渠道样式都不一样」。现在直接复用账号卡同款的 `channelLogo()`：
 * 有官方图标就显示图标、没有就按品牌色画几何图形，与列表里的观感一致。
 *
 * 计数为 0 时不显示数字：一排「0」没有信息量，反而把 logo 挤到视觉次位。
 */
/**
 * 渠道目录墙（弹层专用）：只有「声明卡」形态，不含登录表单。
 *
 * ── 为什么和 providerWall 分开 ──────────────────────────────
 * providerWall() 在「账号数为 0 的新手引导」场景里用，卡片里除了 logo/名称
 * 还可能带渠道专属的说明。而弹层只需要「有哪些渠道可选」这一个信息，
 * 每张卡统一 180×112（实测尺寸）。
 *
 * 关键：弹层里**不放**已有账号的完整功能卡 —— 实测那种卡高 740px
 * （含登录表单、操作按钮），32 张放进弹层会变成需要滚动的大块，
 * 而且「选渠道」这个动作不需要看到该渠道的账号详情。
 * 登录表单留在主页的渠道视图里（选中渠道后下方 authSection 会出现）。
 */
function catalogWallHtml(s) {
  const visible = Object.entries(FAMILIES).filter(([, cfg]) => !cfg.hidden);
  return `<div class="provider-catalog"><div class="provider-wall">${visible.map(([id, cfg]) => {
    const items = s.accounts.filter((a) => familyOf(a) === id);
    const count = cfg.custom ? s.customChannels.length : items.length;
    let detail;
    if (cfg.custom) detail = `${s.customChannels.length} 个自定义渠道`;
    else if (items.length === 0) detail = "未添加账号";
    else detail = `${items.length} 个账号`;
    return `<button type="button" class="provider-card" data-family-tab="${esc(id)}">
      <div class="provider-card-top">
        ${channelLogo(id, 24)}
        ${count ? `<span class="provider-card-count">${count}</span>` : ""}
      </div>
      <div class="provider-card-name">${esc(cfg.label)}</div>
      <div class="provider-card-meta">${esc(detail)}</div>
    </button>`;
  }).join("")}</div></div>`;
}
/**
 * 「添加账号」弹层 A：渠道目录。
 *
 * task-12：点完渠道后不再「关弹层 + 页面切渠道」，而是直接开弹层 B。
 * 页面 activeFamily / activeProvider 保持不动 —— 用户没点 chip 就不该被切走。
 */
function openCatalogModal() {
  const modal = openModal(catalogWallHtml(store.get()), {
    title: "添加账号",
    subtitle: "选择一个渠道，下一步在该渠道的弹层里登录或导入凭据",
  });
  // 弹层内的点击用 modal.overlay 上的监听（不进 off() 的委托：
  // 这里要读 event.target 找最近的渠道卡，且只作用于本弹层实例）
  modal.overlay.addEventListener("click", (ev) => {
    const card = ev.target.closest("[data-family-tab]");
    if (!card) return;
    const family = card.dataset.familyTab;
    const cfg = FAMILIES[family];
    if (!cfg) return;
    closeModal(); // 关弹层 A
    openAuthModal(family, cfg.channels?.[0]?.provider ?? null);
  });
}

/**
 * 「添加账号」弹层 B：该渠道的登录 / 导入表单。
 *
 * ── 为什么必须单独维护 authModal 引用 ───────────────────────
 * 登录流程（扫码 / 设备码 / SMS）会轮询写 store.logins / store.flows，
 * 页面靠 store.subscribe 重渲染 #view。但弹层 B 的 DOM 在 #modal-root 里，
 * 是独立子树，不会跟着重渲染 —— 用户会看到「二维码一直不动 / 状态卡在等待」。
 * 所以 render() 的 subscribe 里要调 rerenderAuthModal() 同步刷新它。
 *
 * ── 页面不切 activeFamily ────────────────────────────────
 * 弹层 B 渲染的是「用户点选的那个渠道」（显式传 family/provider 给 authSection），
 * 页面本身仍停在原视图。用户想看该渠道的账号列表，自己点 chip 即可。
 */
function openAuthModal(family, provider) {
  const cfg = FAMILIES[family];
  if (!cfg) return;
  const pv = provider || cfg.channels?.[0]?.provider || null;
  const label = cfg.label || family;
  const modal = openModal(
    '<div class="auth-modal-body" data-auth-modal-body>' + authSection(store.get(), family, pv) + "</div>",
    {
      title: "添加 " + label + " 账号",
      subtitle: "登录或手动导入凭据；关闭弹层后本页账号列表不受影响",
      onClose: () => {
        if (authModal && authModal.overlay === modal.overlay) authModal = null;
      },
    }
  );
  authModal = { overlay: modal.overlay, close: modal.close, family, provider: pv };
}

/**
 * 弹层 B 随 store 状态刷新，并保留用户已输入的内容。
 *
 * ── 保存 / 恢复输入是必须的 ─────────────────────────────────
 * 登录轮询大约每 2 秒 set 一次 store。如果直接 innerHTML 重渲染，
 * 用户刚粘贴进去的 token / 手机号 / 验证码会被清空 —— 每 2 秒清一次，
 * 表单根本没法填。所以按「id 或 data-import-field」做键保存再写回。
 *
 * 键的取值规则与 import 提交处理保持一致（那里也是按 data-import-field 读值），
 * 所以恢复后提交仍然能取到用户输入。
 *
 * ── 焦点也要恢复 ─────────────────────────────────────────
 * 只恢复 value 不恢复焦点的话，用户输入到一半会突然失焦，
 * 后续按键落到 body 上。这里记住 activeElement 的键并重新聚焦到末尾。
 */
function rerenderAuthModal() {
  if (!authModal) return;
  const ov = authModal.overlay;
  // 弹层已被关掉（DOM 不在文档里）→ 清理引用
  if (!ov || !document.body.contains(ov)) {
    authModal = null;
    return;
  }
  const body = ov.querySelector("[data-auth-modal-body]");
  if (!body) return;

  const saved = new Map();
  body.querySelectorAll("input, textarea, select").forEach((el) => {
    const key = el.id || el.dataset.importField || el.name;
    if (!key) return;
    saved.set(key, el.type === "checkbox" || el.type === "radio" ? el.checked : el.value);
  });
  const activeKey = (() => {
    const a = document.activeElement;
    if (!a || !body.contains(a)) return null;
    return a.id || a.dataset?.importField || a.name || null;
  })();

  body.innerHTML = authSection(store.get(), authModal.family, authModal.provider);

  body.querySelectorAll("input, textarea, select").forEach((el) => {
    const key = el.id || el.dataset.importField || el.name;
    if (!key || !saved.has(key)) return;
    const v = saved.get(key);
    if (el.type === "checkbox" || el.type === "radio") el.checked = v;
    else el.value = v;
  });

  if (activeKey) {
    const esc = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(activeKey) : activeKey.replace(/["\\]/g, "\\$&");
    const el = body.querySelector(
      '#' + esc + ', [data-import-field="' + esc + '"], [name="' + esc + '"]'
    );
    if (el && typeof el.focus === "function") {
      const len = el.value ? el.value.length : 0;
      el.focus({ preventScroll: true });
      if (len > 0 && typeof el.setSelectionRange === "function") {
        try {
          el.setSelectionRange(len, len);
        } catch {
          /* number / email 等类型不支持 setSelectionRange */
        }
      }
    }
  }
}

function providerWall(s) {
  // hidden: true 的渠道（未充分测试）不在渠道墙展示；已有账号仍可通过隐藏前的 tab 配置保留
  const visible = Object.entries(FAMILIES).filter(([, cfg]) => !cfg.hidden);
  return `<div class="provider-wall">${visible.map(([id, cfg]) => {
    const items = s.accounts.filter((a) => familyOf(a) === id);
    const bad = items.filter((a) => a.status === "credential_invalid").length;
    const enabled = items.filter((a) => a.enabled !== false).length;
    let detail;
    if (cfg.custom) {
      detail = `${s.customChannels.length} 个渠道`;
    } else if (items.length === 0) {
      detail = "未添加账号";
    } else {
      detail = `${items.length} 个账号 · ${enabled} 启用${bad ? ` · ${bad} 异常` : ""}`;
    }
    const count = cfg.custom ? s.customChannels.length : items.length;
    return `<button type="button" class="provider-card ${id === s.activeFamily ? "active" : ""}" data-family-tab="${esc(id)}">
      <div class="provider-card-top">
        ${channelLogo(id, 24)}
        ${count ? `<span class="provider-card-count">${count}</span>` : ""}
      </div>
      <div class="provider-card-name">${esc(cfg.label)}</div>
      <div class="provider-card-meta">${esc(detail)}</div>
    </button>`;
  }).join("")}</div>`;
}

function channelTabs(s) {
  const cfg = activeFamilyConfig();
  if (cfg.channels.length <= 1) return "";
  return `<div class="tabs" style="margin-top:-6px">${cfg.channels.map((channel) => {
    const count = s.accounts.filter((a) => a.provider === channel.provider).length;
    return `<button type="button" class="tab ${channel.provider === s.activeProvider ? "active" : ""}" data-channel-tab="${esc(channel.provider)}">${esc(channel.label)}<span class="tab-count">${count}</span></button>`;
  }).join("")}</div>`;
}

/**
 * 登录状态 → 统一状态行的色调。
 *
 * 集中在这里，避免每个渠道各自映射一遍（先前 `oauth-status-pending` 与
 * `is-warn` 两套命名并存，同一个含义在两个渠道下颜色不同）。
 */
function loginToneOf(status) {
  switch (status) {
    case "pending": return "pending";
    case "success": return "success";
    case "failed":
    case "timeout": return "failed";
    case "needs-bind": return "warn";
    default: return "";
  }
}

/**
 * 登录卡（按 family 分支渲染 20+ 种不同登录方式）。
 *
 * ── task-12：family 可显式传入 ───────────────────────────────
 * 原实现第一行是 `const family = s.activeFamily`，只能渲染当前页面渠道的登录卡。
 * task-12 弹层 B 需要渲染「用户点选的渠道」，而页面 activeFamily 不变，
 * 所以加了第三个参数 familyOverride。不传时行为完全不变。
 */
function loginCard(s, provider, familyOverride) {
  const family = familyOverride || s.activeFamily;
  // cfg 用于取渠道的 channels 表（如 zcode 的 provider 中文名）。
  // 这里必须按 family 取，不能按 store 的 activeFamily —— 否则弹层里
  // 点 Ollama 却按当前页面的 codebuddy 配置渲染。
  const cfg = familyConfig(family);
  const login = s.logins[provider] || {};
  const statusText = login.status === "pending"
    ? (login.message || "等待浏览器授权…")
    : login.status === "failed"
      ? (login.message || "登录失败")
      : login.status === "success"
        ? (login.message || "登录成功，账号已保存")
        : login.status === "needs-bind"
          ? (login.message || "该微信还未绑定手机号")
          : "";
  const urlBlock = login.authUrl
    ? `<div class="auth-url-row">
        <code class="auth-url">${esc(login.authUrl)}</code>
        <button type="button" class="btn btn-sm" data-copy-login-url="${esc(provider)}">${icon("copy", 13)} 复制链接</button>
        <a class="btn btn-sm" href="${esc(login.authUrl)}" target="_blank" rel="noopener noreferrer">${icon("external", 13)} 打开</a>
      </div>
      <p class="form-hint">授权页已尝试在新标签自动打开。浏览器不允许网页强制指定无痕窗口；多账号隔离请复制链接到无痕窗口。</p>`
    : "";
  if (family === "zcode") {
    // ── 导入目标渠道（2026-11-04 审计 P1 修复）──────────────────────
    // 登录标签只剩 BigModel / Z.AI 两个平台入口，"套餐渠道"不再作为独立 tab。
    // 但手动导入套餐 JWT 仍然是有效需求（比如从别处已有 JWT、不想重新授权），
    // 所以给导入区一个**目标渠道下拉**，而不是靠 provider 反推 isPlan
    // （那样 isPlan 恒 false，套餐导入入口就成死代码了）。
    const providerChannel = cfg.channels.find((channel) => channel.provider === provider)?.label || provider;
    const importTargets = [
      { value: provider, label: `${providerChannel}（平台）`, plan: false },
      { value: "zcode-start-plan", label: "Start Plan（免费套餐）", plan: true },
      { value: "zcode-offpeak", label: "Idle（闲时套餐）", plan: true },
      { value: "zcode-highspeed", label: "Highspeed（加速卡）", plan: true },
    ];
    const importOptions = importTargets
      .map((t) => `<option value="${esc(t.value)}"${t.value === provider ? " selected" : ""}>${esc(t.label)}</option>`)
      .join("");
    return loginShell({
      title: `ZCode · ${providerChannel}`,
      desc: "先授权登录（完成后自动识别并导入该账号持有的全部套餐），也可直接粘贴凭据导入",
      method: "link",
      body: `${statusText ? loginStatus(statusText, loginToneOf(login.status)) : ""}
        <button type="button" class="btn btn-primary btn-block" data-login-provider="${esc(provider)}" ${login.status === "pending" ? "disabled" : ""}>
          ${icon("external", 15)} ${login.status === "pending" ? "等待授权…" : `登录 ${providerChannel}`}
        </button>
        ${urlBlock}
        <div class="form-row" style="margin-top:12px">
          <label>导入目标渠道</label>
          <select id="zcode-import-target">${importOptions}</select>
          <p class="form-hint">平台入口用 API Key；三个套餐渠道用 Coding Plan JWT（三段点分）。</p>
        </div>
        <div class="form-row">
          <label>凭据</label>
          <input type="text" id="zcode-apikey" placeholder="${provider === "zcode-bigmodel" ? "平台 API Key 形如 {key}.{secret}；套餐则粘贴三段式 JWT" : "Z.AI Key 形如 {key}.{secret}；套餐则粘贴三段式 JWT"}">
        </div>
        <button type="button" class="btn btn-block" data-zcode-apikey="${esc(provider)}">${icon("key", 14)} 导入</button>
        ${loginPoints([
          "官方 CLI 轮询登录，无需手动复制 code",
          "登录成功后自动识别全部套餐并分别入池",
          "套餐推理与余额查询使用 Coding Plan JWT",
          "BigModel 的 OAuth token 只能查信息，推理须用平台 API Key",
        ])}`,
    });
  }
  if (family === "minimax") {
    return loginShell({
      title: "MiniMax · 设备码登录",
      desc: "官方 OAuth 设备码，浏览器完成授权后自动入池",
      method: "device",
      body: `
        <button type="button" class="btn btn-primary btn-block" data-login-provider="minimax" ${login.status === "pending" ? "disabled" : ""}>
          ${icon("external", 15)} ${login.status === "pending" ? "等待授权…" : "发起 MiniMax 设备码登录"}
        </button>
        <button type="button" class="btn btn-block" data-minimax-web ${login.status === "pending" ? "disabled" : ""}>
          ${icon("terminal", 15)} 网页登录（本机受控浏览器读取 _token）
        </button>
        ${urlBlock}
        ${loginStatus(statusText, loginToneOf(login.status))}
        ${loginPoints([
          "设备码 + PKCE，无需本机客户端",
          "支持 refresh_token 自动续期",
          "可手动粘贴 access_token 兜底",
          "网页登录需网关所在机器装有 Edge / Chrome（服务器部署建议本机运行时使用）",
        ])}`,
    });
  }
  if (family === "catpaw") {
    return loginShell({
      title: "CatPaw · 授权登录",
      desc: "浏览器完成授权后自动入池；额度/领取为新人奖励与活动",
      method: "link",
      body: `
        <button type="button" class="btn btn-primary btn-block" data-login-provider="catpaw" ${login.status === "pending" ? "disabled" : ""}>
          ${icon("external", 15)} ${login.status === "pending" ? "等待授权…" : "发起 CatPaw 登录"}
        </button>
        ${urlBlock}
        ${loginStatus(statusText, loginToneOf(login.status))}
        ${loginPoints([
          "Passport OAuth + poll-token，无需本机客户端",
          "登录后可执行新人奖励 / 活动领取",
          "暂未接入 CatPaw 聊天链路",
        ])}`,
    });
  }
  if (family === "xiaohuanxiong") {
    // 统一走 loopback 回调（见 gateway/xiaohuanxiong.js startXiaohuanxiongLogin 的注释）：
    // 网关与浏览器同机 → 本机回调口自动收到 code；跨机 → 浏览器打不开该地址，
    // 但地址栏保留完整链接，复制粘贴即可。两条路共用同一份授权 URL。
    return loginShell({
      title: "小浣熊 · 网页授权登录",
      desc: "浏览器登录并确认授权后，把跳转到的地址粘回来自动换 token 入池",
      method: "link",
      body: `
        <button type="button" class="btn btn-primary btn-block" data-login-provider="xiaohuanxiong" ${login.status === "pending" ? "disabled" : ""}>
          ${icon("external", 15)} ${login.authUrl ? "重新生成授权链接" : "发起小浣熊登录"}
        </button>
        ${urlBlock}
        ${loginStatus(statusText, loginToneOf(login.status))}
        <div class="form-row"><label>回调链接</label><input type="text" id="xhx-callback" placeholder="http://127.0.0.1:端口/auth/callback?authorization_code=...&state=..."></div>
        <button type="button" class="btn btn-block" data-xhx-complete>${icon("check", 14)} 完成登录</button>
        ${loginPoints([
          "<strong>先在授权页点「登录并继续」完成登录</strong>，再确认授权（授权页要求先登录，未登录会跳转登录页）",
          "授权后浏览器会跳到 <code>http://127.0.0.1:端口/auth/callback?...</code>；本机部署会自动完成，显示「无法访问此网站」也正常",
          "跨机器部署：把<strong>那时</strong>地址栏里的整条链接复制到上面粘贴（粘登录页/授权页链接会明确提示还没走完）",
          "同一枚授权码只能换一次；失败就重新发起一轮",
        ])}`,
    });
  }
  if (family === "trae") {
    return loginShell({
      title: "Trae Work · 回调登录",
      desc: "登录后复制 127.0.0.1 回调链接，服务端换取凭证",
      method: "link",
      body: `
        <button type="button" class="btn btn-primary btn-block" data-login-provider="trae" ${login.status === "pending" ? "disabled" : ""}>
          ${icon("external", 15)} 生成 Trae 登录链接
        </button>
        ${urlBlock}
        <div class="form-row"><label>回调链接</label><input type="text" id="trae-callback" placeholder="http://127.0.0.1:18080/authorize?refreshToken=..."></div>
        <button type="button" class="btn btn-block" data-trae-complete>${icon("check", 14)} 完成登录</button>
        ${loginStatus(statusText, loginToneOf(login.status))}
        ${loginPoints([
          "浏览器跳转到 127.0.0.1 打不开属正常，复制地址栏即可",
          "需要 refreshToken 或 userJwt.Token",
          "登录后自动生成稳定 machine/device id",
        ])}`,
    });
  }
  if (family === "qoder") {
    const realm = provider === "qoder-intl" ? "国际版" : "国内版";
    return loginShell({
      title: `Qoder ${realm} · 设备授权登录`,
      desc: "设备授权登录，或导入 pt- 开头的 PAT",
      method: "device",
      body: `
        <button type="button" class="btn btn-primary btn-block" data-login-provider="${esc(provider)}" ${login.status === "pending" ? "disabled" : ""}>
          ${icon("external", 15)} ${login.status === "pending" ? "等待授权…" : "发起 Qoder 登录"}
        </button>
        ${urlBlock}
        <div class="form-row"><label>PAT（可选）</label><input type="text" id="qoder-pat" placeholder="pt-..."></div>
        <button type="button" class="btn btn-block" data-qoder-pat>${icon("key", 14)} 导入 PAT</button>
        ${loginStatus(statusText, loginToneOf(login.status))}
        ${loginPoints([
          "推理走官方 COSY 签名链路",
          "支持每日签到与活动奖励领取",
          "国内版与国际版账号、模型分别独立",
        ])}`,
    });
  }
  if (family === "codex" || family === "claude" || family === "devin") {
    // CPA 粘贴式登录三兄弟：codex/claude 粘回调链接，devin 粘页面显示的授权码
    const meta = {
      codex: { title: "Codex · ChatGPT 登录", desc: "Sign in with ChatGPT，登录后把回调链接粘回来", placeholder: "http://127.0.0.1:1455/auth/callback?code=...&state=...&client_id=..." },
      claude: { title: "Claude · Claude Code 登录", desc: "Claude Code OAuth，登录后把回调链接粘回来", placeholder: "http://localhost:54545/callback?code=...&state=..." },
      devin: { title: "Devin · 授权码登录", desc: "官方 headless 形态，登录页直接显示授权码", placeholder: "粘贴页面显示的授权码，或带 code 的完整链接" },
    }[family];
    const isDevin = family === "devin";
    return loginShell({
      title: meta.title,
      desc: meta.desc,
      method: "link",
      body: `
        <div class="form-row"><label>登录出网通道</label><select id="cpa-login-relay">${relayOptions(store.get().logins?.[provider]?.relayId)}</select></div>
        <button type="button" class="btn btn-primary btn-block" data-login-provider="${esc(provider)}" ${login.status === "pending" ? "disabled" : ""}>
          ${icon("external", 15)} 发起登录
        </button>
        ${urlBlock}
        <div class="form-row"><label>${isDevin ? "授权码" : "回调链接"}</label><input type="text" id="cpa-callback" placeholder="${esc(meta.placeholder)}"></div>
        <button type="button" class="btn btn-block" data-cpa-complete>${icon("check", 14)} 完成登录</button>
        ${loginStatus(statusText, loginToneOf(login.status))}
        ${loginPoints(
          isDevin
            ? [
                "登录完成后页面会显示一段授权码（或跳到带 code 的链接）",
                "把授权码或整条链接粘到上面即可入池",
                "session token 长效，无 refresh token",
                "被墙端点请选中继，账号会记住这次的选择",
              ]
            : [
                "浏览器跳到 <code>127.0.0.1</code> 打不开属正常，复制地址栏整条链接",
                `${family === "codex" ? "回调里的 <code>client_id</code> 会一并保存，续期必需" : "PKCE verifier 只在网关内存里，链接被截获也换不出 token"}`,
                "也可以直接粘贴 token 兜底导入",
                "被墙端点请选中继，账号会记住这次的选择",
              ]
        )}`,
    });
  }
  if (family === "grok" || family === "kimicode" || family === "muse") {
    // CPA 设备码登录三兄弟：RFC 8628，网关后台轮询，用户任意设备输码即可
    const meta = {
      grok: { title: "Grok · 设备码登录", desc: "xAI Grok CLI 订阅，任意设备打开授权页输码", verify: "https://accounts.x.ai/device" },
      kimicode: { title: "KimiCode · 设备码登录", desc: "Kimi Code 订阅，任意设备打开授权页输码", verify: "https://auth.kimi.com/device" },
      muse: { title: "Muse · 设备码登录", desc: "Meta Muse 订阅，登录后网关自动换长期 API key", verify: "https://auth.meta.com/device" },
    }[family];
    const codeBlock = login.userCode
      ? `<div class="device-code-box"><div class="device-code-label">在授权页输入这个设备码</div><div class="device-code-value">${esc(login.userCode)}</div></div>`
      : "";
    return loginShell({
      title: meta.title,
      desc: meta.desc,
      method: "device",
      body: `
        <div class="form-row"><label>登录出网通道</label><select id="cpa-login-relay">${relayOptions(null)}</select></div>
        <button type="button" class="btn btn-primary btn-block" data-login-provider="${esc(provider)}" ${login.status === "pending" ? "disabled" : ""}>
          ${icon("key", 15)} ${login.status === "pending" ? "等待授权…" : "发起设备码登录"}
        </button>
        ${codeBlock}
        ${urlBlock}
        ${loginStatus(statusText, loginToneOf(login.status))}
        ${loginPoints([
          "设备码轮询在服务端执行，浏览器切走也不会中断",
          "授权完成后账号自动入池",
          family === "muse" ? "Muse 登录后自动换取长期 API key，DCA token 留作续期" : "refresh_token 由网关自动续期",
          "x.ai / meta.com 国内直连不通：必须选一个中继，账号会记住这次的选择",
          "也可以直接粘贴 token 兜底导入",
        ])}`,
    });
  }
  if (family === "dumate" || family === "kuku") {
    // 百度通行证两种纯 HTTP 登录方式（扫码 / 短信）收进**同一张卡片**，
    // 用顶部分段控件切换 —— 与 Loomy 的三方式切换同一套交互。
    // 此前 DuMate 是两张并列卡片、Kuku 也是两张，唯独这两家不用 tab，
    // 放在一起看就像另一套设计。
    //
    // 注意：这里只返回**登录卡本身**（不套 auth-grid）——外层的 authSection
    // 已经用 auth-grid 把它和右侧的「手动导入」卡片并排了。
    // 短信排前、默认短信：用户主要用短信，扫码是备选（2026-10-26 用户要求）。
    const mode = login.mode === "qr" ? "qr" : "sms";
    const heading = family === "kuku" ? "KukuAI" : "DuMate";
    return loginShell({
      title: `${heading} · 百度账号登录`,
      desc: "纯 HTTP 直连：按各渠道官方登录页完成通行证与业务会话建立；也可粘贴对应站点的完整 Cookie",
      method: mode,
      // 三条属性缺一不可：baidu-qr.js 的 repaint/setStatus 按
      // [data-baidu-provider] 找卡片，baidu-sms.js 的发送/校验处理器按
      // [data-bdsms-provider] 找表单。此前合并卡只挂 data-bd-multi，两个
      // 组件都寻址失败 —— 点「生成二维码」请求发了但界面永不更新，点
      // 「发送验证码」处理器直接 TypeError，表现就是「点了没反应」。
      attrs: `data-bd-multi="${esc(provider)}" data-baidu-provider="${esc(provider)}" data-bdsms-provider="${esc(provider)}"`,
      body: `${loginMethodTabs([
        { id: "sms", label: "短信验证码" },
        { id: "qr", label: "扫码" },
      ], mode, "data-bd-mode")}
      <div data-bd-pane="sms" ${mode === "sms" ? "" : "hidden"}>${baiduSmsBody(provider)}</div>
      <div data-bd-pane="qr" ${mode === "qr" ? "" : "hidden"}>${baiduQrBody(provider, { active: isBaiduQrActive(provider) })}</div>
      <div data-bd-points>${loginPoints(mode === "qr" ? baiduQrPoints(provider) : baiduSmsPoints(provider))}</div>
      <p class="form-hint" style="margin:0">粘贴 Cookie 时，请在本机浏览器打开 <code>${family === "kuku" ? "https://kuku.baidu.com/" : "https://dumate.baidu.com/app"}</code> 登录，F12 → 网络 → 选择该站点的 API 请求 → 复制完整 Cookie 请求头（不要只复制 <code>document.cookie</code>）。DuMate 还需 BCE/CAS 会话 Cookie；KukuAI 需 genflowpro STOKEN。</p>`,
    });
  }
  if (family === "museweb") {
    // MuseWeb：邮箱验证码登录（纯 HTTP）。上游是 Meta 账号体系，
    // 验证码邮件来自 notification@email.meta.com。
    const otpPane = `<div class="form-row"><label>邮箱</label><input type="email" id="museweb-email" value="${esc(login.email || "")}" placeholder="you@example.com" autocomplete="username"></div>
      <button type="button" class="btn btn-primary btn-block" data-museweb-otp-send>${icon("link", 14)} 发送验证码</button>
      <div class="form-row" style="margin-top:10px;${login.flowId ? "" : "display:none"}" id="museweb-code-row"><label>验证码</label><input type="text" id="museweb-code" placeholder="邮箱里的 6 位验证码" autocomplete="one-time-code" inputmode="numeric"></div>
      <button type="button" class="btn btn-secondary btn-block" data-museweb-otp-verify ${login.flowId ? "" : "hidden"}>${icon("check", 14)} 登录并加入账号池</button>
      <p class="form-hint">验证码会发到该邮箱（主题形如 <code>Use code 123456 to log in</code>）。登录成功后网关会立刻解析 VM 并换取 Noise 通道凭据。</p>`;
    return loginShell({
      title: "MuseWeb · 登录",
      desc: "邮箱验证码登录（纯 HTTP），登录后自动解析 VM 并建 Noise 通道",
      method: "otp",
      body: `${otpPane}
      ${loginStatus(statusText, loginToneOf(login.status))}
      ${loginPoints([
        "纯 HTTP 登录：send-otp → 邮箱收码 → confirm-otp，全程无需浏览器",
        "登录成功即解析 /api/session 拿 vm_id，再换 /api/hatch/token",
        "对话走 Noise_XX 加密通道，鉴权用 auth_token（不是 Cookie 头）",
      ])}`,
    });
  }
  if (family === "kimiwork") {
    const mode = login.mode || "qr";
    const smsPane = `<div class="form-row"><label>手机号</label><input type="text" id="kimiwork-phone" value="${esc(login.phone || "")}" placeholder="11 位手机号" autocomplete="username"></div>
      <button type="button" class="btn btn-primary btn-block" data-kimiwork-sms-send>${icon("link", 14)} 发送验证码</button>
      <div class="form-row" style="margin-top:10px;${login.flowId && mode === "sms" ? "" : "display:none"}" id="kimiwork-code-row"><label>验证码</label><input type="text" id="kimiwork-code" placeholder="数字验证码" autocomplete="one-time-code"></div>
      <button type="button" class="btn btn-secondary btn-block" data-kimiwork-sms-verify ${login.flowId && mode === "sms" ? "" : "hidden"}>${icon("check", 14)} 登录并加入账号池</button>
      <p class="form-hint">发送验证码需通过网易易盾人机校验：点「发送验证码」后通常无感直接通过；被风控时滑块会就地弹出，拖一下即可，全程不走浏览器窗口。</p>`;
    const qrPane = `<button type="button" class="btn btn-primary btn-block" data-kimiwork-qr-start ${login.status === "pending" && mode === "qr" ? "disabled" : ""}>${icon("zap", 14)} ${login.flowId ? "刷新二维码" : "生成扫码二维码"}</button>
      ${login.flowId && mode === "qr" ? `<div style="display:flex;justify-content:center;margin:12px 0"><img src="/api/accounts/kimiwork/qr/image?flowId=${esc(login.flowId)}" alt="Kimi 扫码登录二维码" width="200" height="200" style="border-radius:12px;background:#fff;padding:8px"></div><p class="form-hint" style="text-align:center">用 <strong>Kimi App</strong> 或 <strong>微信</strong> 扫码，在手机上确认登录</p>` : ""}`;
    return loginShell({
      title: "KimiWork · 登录",
      desc: "扫码 / HTTP 短信登录（面板内过易盾），登录后自动换 coding apiKey 入池",
      method: mode,
      body: `${loginMethodTabs([
        { id: "qr", label: "扫码登录" },
        { id: "sms", label: "短信验证码" },
      ], mode, "data-kimiwork-mode")}
      ${mode === "sms" ? smsPane : qrPane}
      ${loginStatus(statusText, loginToneOf(login.status))}
      ${loginPoints([
        "短信登录纯 HTTP 直连：易盾 validate 由面板内嵌 SDK 产出（无感直过 / 滑块就地拖）",
        "登录后自动用 CreateModelAPIKey 换 coding apiKey",
        "上游与 Kimi Code 同网关：api.kimi.com/coding/v1/messages",
      ])}`,
    });
  }
  if (family === "autoclaw") {
    if (provider === "autoclaw-global") {
      // 国际版的官方主登录方式就是 Zai / Google OAuth（手机表单在海外构建里
      // 被死代码消除了）。此前这里写「Global 暂不提供网页 OAuth」是错的。
      return renderAutoclawOauthCard();
    }
    return loginShell({
      title: "AutoClaw CN · 短信登录",
      desc: "发送短信验证码，登录后自动入池",
      method: "sms",
      body: `
        <div class="form-row"><label>手机号</label><input type="text" id="autoclaw-phone" value="${esc(login.phone || "")}" placeholder="11 位手机号" autocomplete="username"></div>
        <button type="button" class="btn btn-secondary btn-block" data-autoclaw-sms-send>${icon("link", 14)} 发送验证码</button>
        <div class="form-row" style="margin-top:10px"><label>验证码</label><input type="text" id="autoclaw-code" placeholder="数字验证码" autocomplete="one-time-code"></div>
        <button type="button" class="btn btn-primary btn-block" data-autoclaw-sms-verify>${icon("check", 14)} 登录并加入账号池</button>
        ${loginStatus(statusText, loginToneOf(login.status))}
        ${loginPoints([
          "CN 通道使用手机号 + 短信验证码登录",
          "登录后自动保存 access_token / refresh_token / device_id",
          "也可在右侧手动粘贴 accessToken 兜底",
        ])}`,
    });
  }
  if (family === "loomy") {
    const mode = login.mode || "sms";
    const smsPane = `<div class="form-row"><label>手机号</label><input type="text" id="loomy-sms-phone" value="${esc(login.phone || "")}" placeholder="13800000000" autocomplete="username"></div>
      <button type="button" class="btn btn-secondary btn-block" data-loomy-sms-send>${icon("link", 14)} 发送验证码</button>
      <div class="form-row" style="margin-top:10px"><label>验证码</label><input type="text" id="loomy-sms-code" placeholder="6 位验证码" autocomplete="one-time-code"></div>
      <button type="button" class="btn btn-primary btn-block" data-loomy-sms-verify>${icon("check", 14)} 登录并加入账号池</button>
      ${login.msgid ? `<p class="form-hint">验证码已发送，请查看手机短信。</p>` : ""}`;
    const pwdPane = `<div class="form-row"><label>手机号</label><input type="text" id="loomy-phone" placeholder="13800000000" autocomplete="username"></div>
      <div class="form-row"><label>密码</label><input type="password" id="loomy-password" placeholder="讯飞账号密码" autocomplete="current-password"></div>
      <button type="button" class="btn btn-primary btn-block" data-loomy-login>${icon("lock", 14)} 登录 Loomy</button>`;
    const wxPane = `<button type="button" class="btn btn-primary btn-block" data-loomy-wechat-start ${login.status === "pending" ? "disabled" : ""}>${icon("external", 14)} ${login.qrUrl ? "刷新二维码" : "生成微信二维码"}</button>
      ${login.qrUrl ? `<div style="display:flex;justify-content:center;margin:12px 0"><img src="${esc(login.qrUrl)}" alt="微信登录二维码" width="180" height="180" style="border-radius:12px;background:#fff;padding:8px"></div>` : ""}
      ${login.status === "needs-bind" ? `<div class="form-row"><label>绑定手机号</label><input type="text" id="loomy-wx-phone" value="${esc(login.phone || "")}" placeholder="13800000000"></div>
        <button type="button" class="btn btn-secondary btn-block" data-loomy-wx-send>${icon("link", 14)} 发送绑定验证码</button>
        <div class="form-row" style="margin-top:10px"><label>验证码</label><input type="text" id="loomy-wx-code" placeholder="6 位验证码"></div>
        <button type="button" class="btn btn-primary btn-block" data-loomy-wx-submit>${icon("check", 14)} 完成绑定并登录</button>` : ""}`;
    return loginShell({
      title: "Loomy · 自动登录",
      desc: "短信验证码 / 微信扫码 / 密码，登录后自动入池",
      method: mode,
      body: `${loginMethodTabs([
        { id: "sms", label: "短信验证码" },
        { id: "password", label: "密码登录" },
        { id: "wechat", label: "微信扫码" },
      ], mode, "data-loomy-mode")}
      ${mode === "sms" ? smsPane : mode === "password" ? pwdPane : wxPane}
      ${loginStatus(statusText, loginToneOf(login.status))}
      ${loginPoints([
        "登录态约 14 天，到期重新登录",
        "已内置官方客户端签名常量，无需额外配置",
        "也可直接粘贴 session 兜底",
      ])}`,
    });
  }
  // 其余渠道：凡是服务端登记了「网页内登录」画像的，一律给出登录窗口入口，
  // 而不是只让用户粘贴 Cookie。粘贴导入仍在右侧卡片里保留（兜底）。
  // MonkeyCode 走邮箱密码 + 服务端 PoW 求解，也不需要浏览器
  if (provider === "monkeycode" || provider === "monkeycode-intl") {
    return renderMonkeycodeLoginCard(provider);
  }
  // OrcaTerm：腾讯云四种登录方式均为纯 HTTP
  if (provider === "orcaterm") {
    return renderOrcatermLoginCard();
  }
  // TeleAgent：天翼账号统一登录（open.e.189.cn）HTTP 登录。
  // 不再走「授权页 + 回调」——回调地址不在上游白名单，授权页会直接判不可用。
  if (provider === "teleagent") {
    return renderTeleagent189Card(provider);
  }
  // CodeArts / OfficeAce：华为云 authui 扫码（纯 HTTP，不受 Furion 与图形验证码影响）
  if (provider === "officeace") {
    // OfficeAce 是唯一能纯 HTTP 走完 OAuth 的一家：回调在云端、服务端轮询取码
    return renderOfficeAceCard();
  }
  // Accio / CodeArts / Antigravity：回调指向本机，照 Trae 的做法用「授权链接 + 粘贴回调」
  if (provider === "accio" || provider === "accio-cn" || provider === "codearts" || provider === "antigravity") {
    return renderPasteOAuthCard(provider);
  }
  // Cline：标准设备码（WorkOS RFC 8628），不需要回调端口
  if (provider === "cline-free" || provider === "cline-pass") {
    return renderClineDeviceCard(provider);
  }
  // 所有需要登录的渠道都已在上面的分支里覆盖，且全部是纯 HTTP。
  // 这里不再有「打开浏览器窗口」的兜底 —— 那个入口是「只能粘贴 Cookie」时代的
  // 遗留，留着只会让用户以为还得靠浏览器。
  return "";
}

/** 重登模式提示条：登录卡上方常驻，直到登录成功或手动取消。 */
function reloginBanner(s, provider) {
  const target = s.logins[provider]?.reloginFor;
  if (!target) return "";
  const labelText = target.label ? `「${esc(target.label)}」` : "";
  return `<div class="relogin-banner">
    ${icon("key", 14)}
    <span>重登模式：本次登录完成后，将<strong>原地更新</strong>${labelText}该账号的凭据（保留备注 / 中继绑定 / 启停状态）。</span>
    <button type="button" class="btn btn-sm" data-relogin-cancel="${esc(provider)}">取消</button>
  </div>`;
}

/**
 * 登录 + 导入区（登录卡 / OAuth 卡 / 导入卡）。
 *
 * ── task-12：支持显式指定 family/provider ────────────────────
 * 原来只能按 store 里当前选中的渠道渲染。task-12 把「添加账号」全流程移进弹层后，
 * 弹层 B 渲染的是「用户点选的那个渠道」，而页面 activeFamily 不跟着变
 * （除非用户自己点 chip）。所以这里必须接收显式的 family / provider。
 *
 * 不传参时行为完全不变（默认读 store），页面内调用（单渠道视图）不受影响。
 *
 * @param {object} s         store 状态
 * @param {string} [familyOverride]   渠道 key（如 "ollama"）；不传则用 s.activeFamily
 * @param {string} [providerOverride] provider id；不传则用 s.activeProvider
 */
function authSection(s, familyOverride, providerOverride) {
  const family = familyOverride || s.activeFamily;
  const cfg = familyConfig(family);
  const provider = providerOverride || activeProvider();
  const providerInfo = providerMeta(provider);
  const flow = s.flows[provider];
  // loginCard 内部按 family 分支渲染不同登录方式（zcode/minimax/qoder/codex… 共 20+ 处），
  // 原来它自己读 s.activeFamily。改为把 family 显式传进去，避免弹层场景渲染错渠道的卡。
  const banner = reloginBanner(s, provider);
  // OpenDesign：导入时就可一并填控制台 Cookie / workspaceId（额度查询用），
  // 否则用户得先导入再回账号卡补填。都是可选项，不影响聊天。
  const importCfg = provider === "opendesign"
    ? {
        ...cfg,
        extraFields: `
          <div class="form-row">
            <label for="import-od-session">控制台 Cookie（可选，查额度用）</label>
            <textarea id="import-od-session" rows="2" data-import-field="odSession" placeholder="登录 open-design.ai/cloud 后 F12 → Request Headers → Cookie 整段粘贴；不填也能聊天" aria-label="控制台 Cookie（可选，查额度用）"></textarea>
          </div>
          <div class="form-row">
            <label for="import-od-workspace">workspaceId（可选）</label>
            <input id="import-od-workspace" type="text" data-import-field="odWorkspaceId" placeholder="留空自动取 workspaces/current" aria-label="workspaceId（可选）">
          </div>`,
      }
    : cfg;
  if (cfg.oauth) {
    return `${banner}<div class="auth-grid">
      ${renderOAuthCard(provider, providerInfo.label, flow)}
      ${renderImportCard(provider, providerInfo.label, importCfg)}
    </div>`;
  }
  return `${banner}<div class="auth-grid">
    ${loginCard(s, provider, family)}
    ${renderImportCard(provider, providerInfo.label, importCfg)}
  </div>`;
}

/**
 * 任务面板：列出「当前渠道有哪些可配置的自动任务」。
 *
 * ── 数据来源：服务端下发的 taskDefinitions ──────────────────
 * 这里原先是一串手写 if-else（每个 family 各 push 一次），与后端
 * `server/services/task-definitions.js` 是两份独立数据，加任务时经常只改一边：
 *   · kuku / loomy / codearts / officeace 的签到任务早已实现并进了调度器，
 *     但手写列表里没有对应分支 → 界面上根本没有那个复选框，
 *     用户看到的是「这个渠道好像没任务」。
 *   · 各条目的 defaultTime 是手抄的，与后端默认值逐渐对不上。
 *
 * 现在只按服务端给的目录渲染，用 `def.providers` 决定当前渠道显示哪些任务。
 * 前端不再保存第二份任务清单。
 */
function taskPanel(s) {
  const auto = s.settings?.autoTasks || {};
  const times = s.settings?.autoTaskTimes || {};
  const provider = s.activeProvider;
  const catalog = Array.isArray(s.settings?.taskDefinitions) ? s.settings.taskDefinitions : [];
  // 按 provider 过滤：同一渠道的多个 provider（codebuddy-cn/intl、qoder-cn/intl…）
  // 各自显示自己的任务，与后端 def.providers 的语义完全一致。
  const defs = catalog
    .filter((def) => Array.isArray(def.providers) && def.providers.includes(provider))
    // ── 排序：先按渠道分组，组内再按时间 ──────────────────────────
    // 用户反馈（2026-11）「任务计划看起来太乱，同一个渠道的连到一起」。
    //
    // 排序（用户 2026-11 要求）：**按名称排序**。
    //   · 上一版是先按渠道分组、组内按时间 —— 用户看下来仍觉得乱，
    //     明确要求直接按任务名称排。
    //   · 名称前缀本来就是渠道名（「CodeBuddy CN 每日签到」「小浣熊每日积分」…），
    //     所以按名称排序后同渠道的任务自然连在一起。
    //   · 中文用 zh-Hans-CN 排序规则，数字/英文按字典序，结果稳定可预期。
    //   · 名称完全相同时回落 key，保证顺序唯一、不会因排序不稳定而跳动。
    defs.sort((a, b) => {
      const byLabel = String(a.label || a.key).localeCompare(String(b.label || b.key), "zh-Hans-CN");
      if (byLabel !== 0) return byLabel;
      return String(a.key).localeCompare(String(b.key));
    });
  if (defs.length === 0) return "";
  const rows = defs.map((def) => `<div class="task-schedule-row">
    <label class="task-schedule-toggle">
      <input type="checkbox" data-task-auto="${esc(def.key)}" ${auto[def.key] ? "checked" : ""}> ${esc(def.label)}
    </label>
    ${def.arrivalDriven || def.key === "workbuddyTravel"
      ? `<span class="task-schedule-time">读取上游返回时间，到点自动领取并再派出；日上限或无 Buddy 当天停止，其余失败延后 10 分钟</span>`
      : `<label class="task-schedule-time">每天
        <input type="time" value="${esc(times[def.key] || def.defaultTime)}" data-task-time="${esc(def.key)}" aria-label="${esc(def.label)}执行时间">
      </label>`}
  </div>`).join("");
  return `<section class="panel">
    <div class="panel-head">
      <div><div class="panel-title">任务与自动执行</div><div class="panel-desc">普通任务按设定时间执行；猫猫旅行按每个账号的上游到家时间自动执行。</div></div>
      <button type="button" class="btn btn-sm" data-run-family-tasks>${icon("sparkles", 13)} 立即执行</button>
    </div>
    <div class="panel-body">
      <div class="task-schedule-list">${rows}</div>
      <p class="form-hint" style="margin-top:10px">勾选即保存开关，时间修改后立即生效；「立即执行」只跑当前渠道的账号，不受计划时间限制。</p>
    </div>
  </section>`;
}

/**
 * 自定义渠道管理：列表 + 添加/编辑表单。
 *
 * 表单同时承担「新增」与「编辑」：编辑时顶部标题与按钮文案切换，
 * 并把已有配置回填进字段（已保存密钥以明文只读框展示，保存时沿用原值）。
 * 这与上游的 Add/Edit Compatible 弹窗是同一套交互，只是这里内嵌在页面里。
 */
/**
 * 自定义渠道管理面板（只含「已接入的渠道」）。
 *
 * ── 为什么拆成两个函数（task-10 阶段 2）──────────────────────
 * 原来 customChannelPanel() 一次返回「列表 + 新增表单」两块。
 * 切到「自定义渠道」chip 时整个视图是「32 张渠道卡墙 + 一堆 .account-card」，
 * 与账号表视图完全不像同一个应用。
 *
 * 拆开后：
 *   customChannelsPanel(s)  只有「已接入的自定义渠道」—— 空态或表格
 *   customChannelForm(s)    新增 / 编辑表单
 *
 * 列表用 .tbl 表格（与 .acc-tbl 同构），不再用 .account-card 卡片堆。
 * 这样「自定义渠道」视图与「全部账号」视图是同一套视觉语言。
 */
function customChannelsPanel(s) {
  const table = s.customChannels.length === 0
    ? `<div class="pnl-body">${emptyState({
      iconName: "plug",
      title: "还没有自定义渠道",
      text: "接入任意 OpenAI / Anthropic 兼容的第三方网关，填 Base URL 即可。",
    })}</div>`
    : `<div class="tbl-wrap"><table class="tbl">
        <thead><tr><th>渠道名</th><th>类型</th><th>Base URL</th><th class="col-num">模型</th><th class="col-num"></th></tr></thead>
        <tbody>${s.customChannels.map((ch) => {
      const kindLabel = ch.kind === "image" ? "生图" : ch.kind === "search" ? "搜索" : (ch.protocol === "anthropic" ? "Anthropic 兼容" : "OpenAI 兼容");
      return `<tr>
            <td>${esc(ch.name)}${ch.apiKeySet ? ` <span class="token-badge">${ch.apiKeyCount > 1 ? `${ch.apiKeyCount} 把密钥` : `••••${esc(ch.apiKeyTail)}`}</span>` : ` <span class="tag">无密钥</span>`}</td>
            <td>${esc(kindLabel)}</td>
            <td class="col-mono">${esc(ch.baseUrl)}</td>
            <td class="col-num">${(ch.models || []).length || "—"}</td>
            <td class="col-num"><div class="rl-actions">
              <button type="button" class="btn btn-sm" data-edit-channel="${esc(ch.id)}">${icon("edit", 13)} 编辑</button>
              <button type="button" class="btn btn-sm btn-danger" data-delete-channel="${esc(ch.id)}">${icon("trash", 13)} 删除</button>
            </div></td>
          </tr>`;
    }).join("")}</tbody>
      </table></div>`;

  return `<section class="pnl">
    <div class="pnl-head">
      <div>
        <div class="pnl-title">已接入的自定义渠道（${s.customChannels.length}）</div>
        <div class="pnl-desc">对话：custom/&lt;渠道id&gt;/&lt;模型id&gt; · 生图：POST /v1/images/generations · 搜索：POST/GET /v1/search</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button type="button" class="btn btn-sm" data-new-channel="anthropic">${icon("plus", 13)} 添加 Anthropic 兼容</button>
        <button type="button" class="btn btn-sm" data-new-channel="openai">${icon("plus", 13)} 添加 OpenAI 兼容</button>
        <button type="button" class="btn btn-sm" data-new-channel="openai" data-new-kind="image">${icon("plus", 13)} 添加生图渠道</button>
        <button type="button" class="btn btn-sm" data-new-channel="openai" data-new-kind="search">${icon("plus", 13)} 添加搜索渠道</button>
      </div>
    </div>
    ${table}
  </section>`;
}

/**
 * 自定义渠道新增 / 编辑表单（原来内联在 customChannelPanel 的第二个面板里）。
 */
function customChannelForm(s) {
  // 这几个变量原来定义在 customChannelPanel 的开头，拆分后必须在这里重新声明，
  // 否则是隐式全局（严格模式下直接 ReferenceError）。
  const draft = s.channelDraft || null;
  const isEdit = Boolean(draft?.id);
  const editing = isEdit ? draft : null;
  const kind = draft?.kind || "chat";
  const protocol = draft?.protocol || "openai";
  const auth = draft?.auth || "bearer";
  const isAnthropic = protocol === "anthropic";
  const title = editing ? `编辑自定义渠道 · ${editing.name}` : "新增自定义渠道";
  const descByKind = {
    chat: isAnthropic
      ? "Anthropic Messages 兼容：Base URL 填到 /v1 即可，系统会自动追加 /messages。"
      : "OpenAI Chat Completions 兼容：Base URL 填到 /v1 即可，系统会自动追加 /chat/completions。",
    image: "生图：Base URL 填到 /v1，默认追加 /images/generations；上游路径不同时在「端点路径」里覆盖。",
    search: "搜索：请求与响应原样透传，按上游文档填 Base URL、端点路径与鉴权头（如 Tavily 用 /search）。",
  };
  const desc = descByKind[kind] || descByKind.chat;
  const endpointPlaceholder = kind === "image" ? "/images/generations（可留空）" : kind === "search" ? "/search（可留空）" : "留空按协议自动追加";
  
  return `
      <div class="panel-head"><div><div class="panel-title">${esc(title)}</div><div class="panel-desc">${esc(desc)}</div></div></div>
      <div class="panel-body">
        <div class="grid grid-2">
          <div class="form-row"><label>渠道名</label><input id="ch-name" type="text" value="${esc(editing?.name || "")}" placeholder="my-gateway" autocomplete="off"></div>
          <div class="form-row"><label>渠道类型</label><select id="ch-kind">
            <option value="chat" ${kind === "chat" ? "selected" : ""}>对话（chat completions / messages）</option>
            <option value="image" ${kind === "image" ? "selected" : ""}>生图（images/generations）</option>
            <option value="search" ${kind === "search" ? "selected" : ""}>搜索（search）</option>
          </select></div>
          <div class="form-row"><label>Base URL</label><input id="ch-base" type="url" value="${esc(editing?.baseUrl || "")}" placeholder="${isAnthropic ? "https://api.anthropic.com/v1" : kind === "search" ? "https://api.tavily.com" : "https://api.openai.com/v1"}" autocomplete="off"></div>
          <div class="form-row"><label>端点路径（可选）</label><input id="ch-endpoint" type="text" value="${esc(editing?.endpoint || "")}" placeholder="${esc(endpointPlaceholder)}" autocomplete="off">
            <p class="form-hint">留空按类型默认：对话 /chat/completions 或 /messages、生图 /images/generations、搜索 /search。</p>
          </div>
          <div class="form-row"><label>鉴权头</label><select id="ch-auth">
            <option value="bearer" ${auth === "bearer" ? "selected" : ""}>Authorization: Bearer</option>
            <option value="x-api-key" ${auth === "x-api-key" ? "selected" : ""}>x-api-key</option>
            <option value="custom" ${auth === "custom" ? "selected" : ""}>自定义头名</option>
          </select></div>
          <div class="form-row"><label>自定义头名（auth=自定义头名时必填）</label><input id="ch-auth-header" type="text" value="${esc(editing?.authHeader || "")}" placeholder="X-Subscription-Token" autocomplete="off"></div>
          <div class="form-row"><label>出网通道</label><select id="ch-relay">${relayOptions(editing?.relayId || null)}</select>
            <p class="form-hint">第三方网关在墙外时选中继；留空则跟随设置页的全局默认中继。</p>
          </div>
        </div>
        <div class="form-row" style="margin-top:10px">
          <label>API Keys（一个渠道可配置多把，按顺序尝试，失败自动换下一把）</label>
          <div id="ch-keys">${channelKeyRows(editing)}</div>
          <button type="button" class="btn btn-sm" data-add-channel-key style="margin-top:8px">${icon("plus", 12)} 添加一个 key</button>
        </div>
        <div class="form-row" style="margin-top:10px">
          <label>模型 id（逗号分隔${kind === "chat" ? "，对话渠道必填" : "，可留空"}）</label>
          <div style="display:flex;gap:8px;align-items:flex-start">
            <input id="ch-models" type="text" style="flex:1" value="${esc((editing?.models || []).join(","))}" placeholder="gpt-4o-mini,claude-sonnet-4-5" autocomplete="off">
            <button type="button" class="btn" data-fetch-models ${editing ? `data-fetch-id="${esc(editing.id)}"` : ""}>${icon("refresh", 13)} 拉取模型</button>
          </div>
          <p class="form-hint" id="ch-models-hint">点「拉取模型」从上游 /models 自动读取；上游不支持时会提示你手动填写。生图 / 搜索渠道可留空。</p>
        </div>
        <div style="display:flex;gap:9px;margin-top:14px">
          <button type="button" class="btn btn-primary" data-create-channel>${icon("check", 14)} ${editing ? "保存修改" : "添加渠道"}</button>
          ${editing ? `<button type="button" class="btn" data-cancel-channel>取消编辑</button>` : ""}
        </div>
      </div>
    </section>
  `;
}

/**
 * 收集表单里的密钥行。
 * 已保存的行可读取明文；提交时仍用 keep:true + 尾号让服务端沿用原值，避免重复写入。
 * 新填入的行带明文 apiKey。
 */
function collectChannelKeys(root) {
  const out = [];
  for (const row of root.querySelectorAll("[data-key-row]")) {
    const label = row.querySelector(".channel-key-label")?.value.trim() || "";
    const input = row.querySelector(".channel-key-input")?.value.trim() || "";
    const keepTail = row.dataset.keyKeep;
    if (keepTail) out.push({ keep: true, apiKeyTail: keepTail, label });
    else if (input) out.push({ apiKey: input, label });
  }
  return out;
}

/**
 * 密钥行：已保存的 Key 以明文只读框展示，随时可读取复制；新增的一行一个输入框。
 * 编辑时保留的行带 data-key-keep + 尾号，保存时按尾号沿用原密钥。
 *
 * 每一行都带「测试」按钮：多 key 场景下最怕的是不知道哪把失效，
 * 只测第一把无法定位。测试走 /api/custom-channels/test-key，
 * 由服务端用该 key 真实请求一次上游（保存的行传尾号定位，新行传输入的明文）。
 */
function channelKeyRows(editing) {
  const saved = Array.isArray(editing?.apiKeys) ? editing.apiKeys : [];
  const rows = saved.map((k, index) => `<div class="channel-key-row" data-key-row data-key-keep="${esc(k.apiKeyTail)}">
      <input type="text" class="channel-key-input" value="${esc(k.apiKey || "")}" placeholder="未保存明文" readonly title="明文 Key，可随时读取复制">
      <input type="text" class="channel-key-label" data-key-label="${index}" value="${esc(k.label || "")}" placeholder="备注（可选）" autocomplete="off">
      <button type="button" class="btn btn-sm" data-test-key title="用这把 key 实测上游">测试</button>
      <button type="button" class="btn btn-sm btn-danger" data-remove-key="${esc(k.apiKeyTail)}" title="移除该密钥">×</button>
    </div>`).join("");
  const blank = editing ? "" : `<div class="channel-key-row" data-key-row>
      <input type="password" class="channel-key-input" placeholder="sk-...（可选，多个 Key 可逐个添加）" autocomplete="off">
      <input type="text" class="channel-key-label" placeholder="备注（可选）" autocomplete="off">
      <button type="button" class="btn btn-sm" data-test-key title="用这把 key 实测上游">测试</button>
    </div>`;
  return rows + blank;
}

/**
 * 数据带（7 格）。
 *
 * ── 为什么单独抽出来（task-10 阶段 2/3）──────────────────────
 * 改前这 7 格内联在 view() 的默认分支里，所以只有「全部 / 单渠道」视图有，
 * 自定义渠道与 qoder 两个分支各自 return，整个顶部结构都不渲染。
 *
 * 计数口径也改了：改前 7 格全部用全局 s.accounts 算，
 * 于是选中一个 0 账号的渠道时，数据带「账号 997」而列表「0 行」——
 * 同一屏两个互相矛盾的数字，用户无法判断「我是筛出了一批，还是这个渠道真没账号」。
 * 现在 base 是**当前筛选后**的集合，7 格全部跟随筛选；
 * 全局总数只在副行出现（「筛选后 · 共 997」），两个数字永远对得上。
 */
function dataStrip(base, { total, isAll }) {
  const famN = new Set(base.map((a) => familyOf(a))).size;
  const enabledN = base.filter((a) => a.enabled !== false).length;
  const badN = base.filter((a) => a.status === "credential_invalid").length;
  const refreshableN = base.filter((a) => a.refreshable).length;
  const soonExpireN = base.filter((a) => {
    if (!a.expiresAt) return false;
    const ms = new Date(a.expiresAt).getTime() - Date.now();
    return ms > 0 && ms < 7 * 24 * 3600 * 1000;
  }).length;
  const probeFailN = base.filter((a) => a.lastProbe && a.lastProbe.ok === false).length;
  const unknownN = base.filter((a) => a.status === "unknown").length;
  // 副行交代「这一格的数字是什么范围」：
  //   全部视图 → 覆盖几个渠道
  //   筛选视图 → 筛选后 N 个 / 全部共 M 个
  const scope = isAll ? `覆盖 ${famN} 个渠道` : `筛选后 · 共 ${total}`;

  return `<div class="strip">
    <div class="strip-cell">
      <div class="strip-label">账号</div>
      <div class="strip-value">${base.length}</div>
      <div class="strip-sub">${scope}</div>
    </div>
    <div class="strip-cell">
      <div class="strip-label">启用</div>
      <div class="strip-value">${enabledN}</div>
      <div class="strip-sub">已关闭 ${base.length - enabledN}</div>
    </div>
    <div class="strip-cell">
      <div class="strip-label">异常</div>
      <div class="strip-value ${badN ? "is-bad" : ""}">${badN}</div>
      <div class="strip-sub">${badN ? "需重新登录" : "全部正常"}</div>
    </div>
    <div class="strip-cell">
      <div class="strip-label">可刷新</div>
      <div class="strip-value">${refreshableN}</div>
      <div class="strip-sub">支持自动续期</div>
    </div>
    <div class="strip-cell">
      <div class="strip-label">即将过期</div>
      <div class="strip-value ${soonExpireN ? "is-warn" : ""}">${soonExpireN}</div>
      <div class="strip-sub">7 天内</div>
    </div>
    <div class="strip-cell">
      <div class="strip-label">已拒绝</div>
      <div class="strip-value ${probeFailN ? "is-bad" : ""}">${probeFailN}</div>
      <div class="strip-sub">${probeFailN ? "上游明确拒绝" : "无拒绝"}</div>
    </div>
    <div class="strip-cell">
      <div class="strip-label">待确认</div>
      <div class="strip-value ${unknownN ? "is-warn" : ""}">${unknownN}</div>
      <div class="strip-sub">未探测过</div>
    </div>
  </div>`;
}


function view(s) {
  // 请求失败且没有任何数据时，显示错误框架而不是「还没有账号」。
  if (s.error && !s.accounts.length) {
    return errorFrameHtml("accounts", emptyState({
      iconName: "alert",
      title: "账号数据加载失败",
      text: s.error,
      action: `<button type="button" class="btn btn-primary" data-act="reload">${icon("refresh", 14)} 重试</button>`,
    }));
  }
  const isAll = s.activeFamily === "__all__";
  const cfg = isAll ? null : activeFamilyConfig();
  const family = s.activeFamily;
  const provider = s.activeProvider;
  // 默认视图 = **全部账号**（task-4）。旧逻辑是「只显示 activeFamily 的账号」，
  // 而 activeFamily 默认写死 codebuddy —— 用户只接了 OpenCode/Ollama 时首屏
  // 永远空白，看起来像「没有账号」。现在 `__all__` 是默认态，点渠道 chip 才过滤。
  const familyFilter = isAll ? null : s.activeFamily;
  const list = familyFilter === null
    ? s.accounts
    : s.accounts.filter((a) => familyOf(a) === familyFilter && (!cfg?.channels?.length || cfg.channels.length <= 1 || a.provider === provider));
  const all = s.accounts;
  // ── 分页（task-4 修正）──────────────────────────────────────
  // 604 个账号全渲染实测 #view.scrollHeight = 27132px（30 屏），比原来的卡片墙
  // 还长 16 倍 —— 这是把「难找」换成了「无限长」，属于退步。改成每页 50 行：
  // 50 行 × 44px ≈ 2200px，3 屏内。渠道筛选后通常只剩几十行，分页器自动隐藏。
  const pageSize = s.pageSize || 50;
  const totalPages = Math.max(1, Math.ceil(list.length / pageSize));
  const page = Math.min(Math.max(1, s.page || 1), totalPages);
  const pageStart = (page - 1) * pageSize;
  const pageList = list.slice(pageStart, pageStart + pageSize);

  // ══ 统一顶部：所有视图（全部 / 单渠道 / 自定义 / qoder）共用 ══
  // 改前这四条是四个独立的 return，每条自带完整页面结构（含自己的顶部）。
  // 实测后果（task-10）：点「自定义渠道」后 chip 条 0 个、数据带 0 格，
  // 用户失去「我在哪 / 有多少账号」的锚点。
  // 现在只有 main 不同，header 恒定。
  //
  // 数据带的 base 是**筛选后**的 list（不是全局 all），
  // 所以「账号 N」永远等于列表里的账号数 —— 同一屏不会出现两个矛盾数字。
  const header = `${dataStrip(list, { total: all.length, isAll })}${providerBar(s)}${channelTabs(s)}`;

  // ══ 主内容区：账号表（全部 / 单渠道共用）══
  const accountTablePanel = `<section class="pnl">
      <div class="pnl-head">
        <div>
          <div class="pnl-title">账号列表</div>
          <div class="pnl-desc">${list.length
            ? `共 ${list.length} 个账号${totalPages > 1 ? ` · 第 ${pageStart + 1}–${pageStart + pageList.length} 行` : ""} · 点行展开详情`
            : "登录或导入后显示在这里"}</div>
        </div>
        <div style="display:flex;gap:var(--s2)">
          <button type="button" class="btn-x is-sm" data-probe-accounts title="拉一次上游模型列表，按有没有返回内容判断凭据是否还有效">${icon("search", 12)} 探测凭据</button>
          <button type="button" class="btn-x is-sm" data-refresh-statuses>${icon("activity", 12)} 刷新状态</button>
          <button type="button" class="btn-x is-sm" data-act="reload">${icon("refresh", 12)} 刷新列表</button>
          <a class="btn-x is-sm" href="#/groups">${icon("layers", 12)} 分组</a>
        </div>
      </div>
      ${/* 顶部也要给页码信息：50 行 = 2.8 屏，滚到中途必须知道自己在哪一页 */ ""}
      ${list.length && totalPages > 1
        ? `<div class="pager-top">
             <span class="pg-total num">第 ${pageStart + 1}–${pageStart + pageList.length} / 共 ${list.length}</span>
             <span class="bar-spacer"></span>
             <span class="pg-total">第 <span class="num">${page}</span> / ${totalPages} 页</span>
           </div>`
        : ""}
      ${s.loading && s.accounts.length === 0
        ? `<div class="pnl-body">${loadingBlock(3)}</div>`
        : list.length === 0
          ? `<div class="pnl-body">${emptyState({
              iconName: "users",
              title: "还没有账号",
              // task-12：登录/导入表单已全部移进「添加账号」弹层，
              // 页面上不再有「上方的浏览器登录」区域 —— 文案必须指向那个按钮。
              text: `点上方「添加账号」，选 ${isAll ? "渠道" : cfg.label} 后登录或导入凭据。`,
              action: `<button type="button" class="btn btn-primary" data-act="open-catalog">${icon("plus", 14)} 添加账号</button>`,
            })}</div>`
          : `<div class="tbl-wrap"><table class="tbl acc-tbl">
              <thead><tr>
                <th>账号</th><th>渠道</th><th>状态</th><th class="col-num acc-quota">额度</th><th class="col-num"></th>
              </tr></thead>
              <tbody>${pageList.map((a) => accountRow(a, s)).join("")}</tbody>
            </table></div>
    ${pager(page, totalPages, list.length)}`}
    </section>`;

  let main;
  if (isAll) {
    // 全部渠道：只放账号表。
    // 不渲染登录卡与任务面板 —— 它们绑定某个具体 provider 的登录流程，
    // 混合视图里既没有语义（登录哪家？）又白占 860px（实测 424 + 439px）。
    main = accountTablePanel;
  } else if (cfg?.custom) {
    // 自定义渠道：渠道管理（空态 / 表格两态）+ 新增编辑表单。
    // 注意：这 ≠「添加账号」。这里是「新增一个自定义渠道（填 Base URL）」的管理面，
    // 不是登录/导入某个渠道的账号，所以留在页面上、不进弹层。
    main = `${customChannelsPanel(s)}${customChannelForm(s)}`;
  } else if (cfg?.qoderInfo) {
    // Qoder：说明 + 账号表。
    // task-12：原 main 里嵌了 authSection，登录表单也移进「添加账号」弹层；
    // 这里只留说明和列表，与单渠道视图保持一致。
    main = `<section class="pnl">
      <div class="pnl-head"><div><div class="pnl-title">Qoder</div><div class="pnl-desc">${esc(cfg.note || "")}</div></div></div>
    </section>${accountTablePanel}`;
  } else {
    // 单渠道：账号表 + 任务面板。
    // task-12：**不再拼 authSection** —— 用户原话「账号选择那个的时候只展示账号列表」。
    // 登录/导入表单已全部搬进「添加账号」弹层（openAuthModal）。
    // taskPanel 保留：它属于「这个渠道的配置」（自动任务），不是「添加账号」的一环。
    main = `${accountTablePanel}${taskPanel(s)}`;
  }

  return `<div class="stack">${header}${main}</div>`;
}

/**
 * 分页器：页码 + 跳页 + 总数。
 * 只有一页时整体不渲染（渠道筛选后通常就一页，多一个控件都是噪音）。
 * 按钮全部用 data-* 委托，不改任何既有绑定。
 */
function pager(page, totalPages, total) {
  if (totalPages <= 1) return "";
  const btn = (p, label, disabled) =>
    `<button type="button" class="pg-btn ${p === page ? "is-on" : ""}" data-page="${p}" ${disabled ? "disabled" : ""} aria-label="${label}">${
      p === page ? `<span class="num">${p}</span>` : `<span class="num">${p}</span>`
    }</button>`;
  const nums = [];
  const push = (p) => nums.push(btn(p, `第 ${p} 页`, false));
  const ellipsis = () => nums.push(`<span class="pg-gap">…</span>`);
  const window = 5;
  let start = Math.max(1, page - Math.floor(window / 2));
  let end = Math.min(totalPages, start + window - 1);
  start = Math.max(1, end - window + 1);
  if (start > 1) { push(1); if (start > 2) ellipsis(); }
  for (let p = start; p <= end; p++) push(p);
  if (end < totalPages) { if (end < totalPages - 1) ellipsis(); push(totalPages); }

  // 分页器：页码 + 跳页 + 总数。样式见 §3.16。
  return `<div class="pager">
    <button type="button" class="pg-btn" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""} aria-label="上一页">上一页</button>
    ${nums.join("")}
    <button type="button" class="pg-btn" data-page="${page + 1}" ${page >= totalPages ? "disabled" : ""} aria-label="下一页">下一页</button>
    <span class="bar-spacer"></span>
    <label class="pg-jump">
      跳到 <input class="inp pg-input" type="number" min="1" max="${totalPages}" value="${page}" data-page-jump aria-label="跳转到指定页"> / ${totalPages} 页
    </label>
    <span class="pg-total num">${total} 条</span>
  </div>`;
}

async function refresh() {
  try {
    const [accountsData, relaysData, settings, channelsData, quotasData] = await Promise.all([
      apiGet("/api/accounts"),
      apiGet("/api/relays"),
      apiGet("/api/settings").catch(() => null),
      apiGet("/api/custom-channels").catch(() => ({ channels: [] })),
      apiGet("/api/quotas").catch(() => ({ quotas: [] })),
    ]);
    store.set({
      accounts: accountsData.accounts || [],
      relays: relaysData.relays || [],
      settings,
      customChannels: channelsData.channels || [],
      quotas: quotasData.quotas || [],
      loading: false,
      // 成功后必须清掉上一次的错误，否则「先失败后成功」会一直挂着错误框架
      error: null,
    });
  } catch (err) {
    // 必须把错误写进 state。
    // 改前只 set({ loading: false })，view() 拿到的还是空 accounts 数组，
    // 于是渲染成「还没有账号 / 导入一个渠道凭据」—— 用户会以为真的没有账号，
    // 而不是「请求失败了」。实测 API 全 500 时就是这个表现。
    store.set({ loading: false, error: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

function setBusy(id, value) {
  const busy = { ...store.get().busy };
  if (value) busy[id] = value;
  else delete busy[id];
  store.set({ busy });
}

function startOAuthFlow(providerId) {
  const currentFlow = store.get().flows[providerId];
  if (currentFlow?.state === "pending" && currentFlow.authUrl) {
    const tab = openPendingLoginTab(providerId);
    navigateLoginTab(tab, currentFlow.authUrl);
    toast.info("登录已在进行中，请继续在打开页面完成授权");
    return;
  }
  const loginTab = openPendingLoginTab(providerId);
  if (!loginTab) toast.error("浏览器拦截了自动打开，请点下方「打开授权页」按钮");
  apiPost("/api/accounts/oauth/start", { provider: providerId, relayId: cpaLoginRelayId() })
    .then((data) => {
      const flows = { ...store.get().flows };
      flows[providerId] = { state: "pending", authUrl: data.authUrl, message: "等待用户在浏览器完成登录…" };
      store.set({ flows });
      if (!navigateLoginTab(loginTab, data.authUrl)) {
        closePendingLoginTab(providerId, loginTab);
        if (data.authUrl) toast.error("自动跳转失败，请点下方「打开授权页」按钮");
      }

      if (flowSubs.has(providerId)) flowSubs.get(providerId).abort();
      let sub = null;
      sub = subscribeSse(`/api/accounts/oauth/${data.flowId}`, {
        onEvent: (eventName, evtData) => {
          const currentFlow = store.get().flows[providerId] || {};
          // 终态事件只处理一次：SSE 断线重连会回放 finalEvent，重复处理会导致
          // 「登录成功，账号已保存」连续弹很多次。
          if (["success", "failed", "timeout"].includes(eventName) && currentFlow.state === eventName) return;
          const next = transition(currentFlow.state || "pending", eventName, evtData || {});
          const nextFlows = { ...store.get().flows };
          if (eventName === "success") {
            // CodeBuddy 等 SSE 登录与 pollLogin 一样：成功即回到初始卡片，
            // 不保留旧授权地址，下一账号可直接重新获取新地址。
            delete nextFlows[providerId];
          } else {
            nextFlows[providerId] = { ...currentFlow, ...next, authUrl: currentFlow.authUrl };
          }
          store.set({ flows: nextFlows });
          if (eventName === "success") {
            sub?.abort();
            flowSubs.delete(providerId);
            loginTabs.delete(providerId);
            toast.success(next.message);
            refresh();
          } else if (eventName === "failed" || eventName === "timeout") {
            sub?.abort();
            flowSubs.delete(providerId);
            loginTabs.delete(providerId);
            toast.error(next.message);
          }
        },
        onError: (err) => {
          if (err?.status === 401) toast.error("需要网关 API Key");
        },
      });
      flowSubs.set(providerId, sub);
    })
    .catch((err) => {
      closePendingLoginTab(providerId, loginTab);
      toast.error(errorMessage(err));
    });
}

function openEditAccount(id) {
  const account = store.get().accounts.find((a) => a.id === id);
  if (!account) {
    toast.error("账号不存在");
    return;
  }
  // ZCode 通道支持把已登录账号的 OAuth token 覆盖成平台 API Key。
  // BigModel 的 OAuth token 只能查信息，推理必须用 API Key，而 OAuth 登录
  // 只会把 token 发回来，所以必须留一个改写凭据的入口。
  const isZcode = String(account.provider || "").startsWith("zcode-");
  const apiKeyRow = isZcode
    ? `<div class="form-row">
         <label>API Key</label>
         <input id="edit-account-token" type="text" maxlength="4096" placeholder="粘贴${account.provider === "zcode-bigmodel" ? "智谱开放平台" : " Z.AI"} Key，留空则不修改">
       </div>
       <p class="form-hint">当前凭据：${account.authStyle === "x-api-key" ? "API Key" : "OAuth token"}（${esc(account.accessTokenTail || "")}）。${account.provider === "zcode-bigmodel" ? "BigModel 的 OAuth token 无法推理，需填平台 API Key。" : ""}</p>`
    : "";
  const modal = openModal(
    `<div class="form-row"><label>备注名</label><input id="edit-account-label" type="text" maxlength="64" value="${esc(account.label || "")}" data-autofocus></div>
     <div class="form-row"><label>启用</label><label style="display:flex;align-items:center;gap:8px;font-size:12px"><input id="edit-account-enabled" type="checkbox" ${account.enabled !== false ? "checked" : ""}> 参与调度</label></div>
     <div class="form-row"><label>中继</label><select id="edit-account-relay">${relayOptions(account.relayId)}</select></div>
     <div class="form-row"><label>出口 IP</label>${relayIpSelect(account, store.get().relays, { forModal: true })}</div>
     ${apiKeyRow}
     <div class="modal-actions">
       <button type="button" class="btn" data-act="cancel">取消</button>
       <button type="button" class="btn btn-primary" data-act="save-account">保存</button>
     </div>`,
    { title: "编辑账号", subtitle: `${account.providerLabel || account.provider} · ${account.accessTokenTail || ""}` }
  );
  modal.overlay.addEventListener("click", async (event) => {
    if (event.target.closest("[data-act='cancel']")) {
      closeModal();
      return;
    }
    if (!event.target.closest("[data-act='save-account']")) return;
    const label = modal.overlay.querySelector("#edit-account-label")?.value.trim() || "";
    const enabled = Boolean(modal.overlay.querySelector("#edit-account-enabled")?.checked);
    const relayId = modal.overlay.querySelector("#edit-account-relay")?.value || null;
    const relayIp = modal.overlay.querySelector("#edit-account-ip")?.value.trim() || null;
    const accessToken = modal.overlay.querySelector("#edit-account-token")?.value.trim() || "";
    try {
      await apiPut(`/api/accounts/${id}`, {
        label,
        enabled,
        relayId,
        relayIp,
        ...(accessToken ? { accessToken, authStyle: "x-api-key" } : {}),
      });
      closeModal();
      toast.success(accessToken ? "账号与 API Key 已更新" : "账号已更新");
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
}

async function handleUsage(id) {
  setBusy(id, "usage");
  try {
    // 统一刷新 /api/quotas：这是与积分页同一个数据源，两页因此看到同一份数字。
    // （此前 codebuddy 走 /api/accounts/:id/usage、其余走 /api/quotas，
    //  同一账号在两页取的是不同接口、不同时刻的数据，数字自然对不上。）
    const data = await apiGet("/api/quotas");
    store.set({ quotas: data.quotas || [] });
    const account = store.get().accounts.find((item) => item.id === id);
    if (account && familyOf(account) === "codebuddy") {
      // codebuddy 的 Total Points 另有一份落盘快照（lastUsage），顺手更新保持一致
      const usage = await apiGet(`/api/accounts/${id}/usage`).catch(() => null);
      if (usage) store.set({ usages: { ...store.get().usages, [id]: usage } });
    }
    toast.success("用量已更新");
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    setBusy(id, null);
  }
}

async function handleRefresh(id) {
  setBusy(id, "refresh");
  try {
    await apiPost(`/api/accounts/${id}/refresh`, {});
    toast.success("token 已刷新");
    await refresh();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    setBusy(id, null);
  }
}

async function handleTasks(id) {
  setBusy(id, "tasks");
  try {
    const data = await apiPost("/api/tasks/run", { accountId: id });
    const result = data?.results?.[0]?.tasks || {};
    const labels = Object.values(result).map((item) => item?.message || item?.status).filter(Boolean);
    toast.success(labels.length ? `任务完成：${labels.join("；")}` : "任务完成");
    await refresh();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    setBusy(id, null);
  }
}

async function handleDelete(id) {
  const ok = await confirmModal({
    title: "删除账号",
    message: "确定删除该账号？凭据将从本机移除，且无法恢复。",
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  setBusy(id, "delete");
  try {
    await apiDelete(`/api/accounts/${id}`);
    toast.success("账号已删除");
    await refresh();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    setBusy(id, null);
  }
}

// 登录成功后自动重置登录卡的延时。提示停留足够看清「登录成功」，
// 之后把状态行/授权链接清掉——不用手动刷新页面就能直接登录第二个号。
const LOGIN_SUCCESS_RESET_MS = 2500;
const loginResetTimers = new Map();

/**
 * 账号「查询」弹窗：展示该账号最近的调用记录。
 *
 * 数据源是请求日志（/api/logs?accountId=…），与日志页同一份明细；
 * 只读展示最近 50 条 + 汇总，不提供翻页（要看全量请去日志页按账号筛选）。
 */
async function openAccountLogsModal(accountId) {
  const s = store.get();
  const account = s.accounts.find((a) => a.id === accountId);
  const modal = openModal(
    `<div id="account-logs-body" class="muted">加载中…</div>`,
    {
      title: `调用记录 · ${account?.label || "未命名账号"}`,
      subtitle: `${providerMeta(account?.provider)?.label || account?.provider || ""} · 最近 50 条`,
    }
  );
  const body = modal.overlay.querySelector("#account-logs-body");
  try {
    const data = await apiGet(`/api/logs?accountId=${encodeURIComponent(accountId)}&limit=50`);
    const logs = data?.logs || [];
    if (logs.length === 0) {
      body.innerHTML = `<div class="empty"><div class="empty-title">该账号最近没有调用记录</div></div>`;
      return;
    }
    const okCount = logs.filter((r) => Number(r.status) >= 200 && Number(r.status) < 300).length;
    const failCount = logs.length - okCount;
    const inTok = logs.reduce((sum, r) => sum + (Number(r.promptTokens) || 0), 0);
    const outTok = logs.reduce((sum, r) => sum + (Number(r.completionTokens) || 0), 0);
    body.classList.remove("muted");
    body.innerHTML = `
      <div class="stat-grid" style="margin-bottom:12px">
        <div class="stat-card"><div class="stat-label">请求</div><div class="stat-value">${logs.length}</div></div>
        <div class="stat-card"><div class="stat-label">成功</div><div class="stat-value">${okCount}</div></div>
        <div class="stat-card"><div class="stat-label">失败</div><div class="stat-value ${failCount > 0 ? "error-text" : ""}">${failCount}</div></div>
        <div class="stat-card"><div class="stat-label">tokens（入/出）</div><div class="stat-value" style="font-size:15px">${inTok} / ${outTok}</div></div>
      </div>
      <div style="overflow-x:auto">
        <table class="table table-compact">
          <thead><tr><th>时间</th><th>模型</th><th>状态</th><th>耗时</th><th>tokens</th><th>错误</th></tr></thead>
          <tbody>
            ${logs.map((row) => {
              const n = Number(row.status);
              const tone = n >= 200 && n < 300 ? "pill-healthy" : n >= 500 ? "pill-unreachable" : "pill-misconfigured";
              return `<tr>
                <td class="nowrap muted" style="font-size:10.5px">${esc(formatDateTime(row.ts))}</td>
                <td style="font-size:11px">${esc(row.model || "—")}</td>
                <td><span class="pill ${tone}">${esc(row.status ?? "—")}</span></td>
                <td class="mono" style="font-size:10.5px">${row.latencyMs != null ? `${esc(row.latencyMs)} ms` : "—"}</td>
                <td class="mono" style="font-size:10.5px">${row.promptTokens != null || row.completionTokens != null ? `${esc(row.promptTokens ?? "—")} / ${esc(row.completionTokens ?? "—")}` : "—"}</td>
                <td class="muted" style="font-size:10.5px;max-width:260px;word-break:break-word">${esc(row.error || "")}</td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>
      <p class="form-hint">完整历史请到「日志」页查看（支持按渠道 / 时间筛选）。</p>`;
  } catch (err) {
    body.innerHTML = `<div class="error-text">${esc(errorMessage(err))}</div>`;
  }
}

function setLogin(provider, patch) {
  const logins = { ...store.get().logins };
  const next = { ...(logins[provider] || {}), ...patch };
  // 成功后立即回到可再次登录的初始卡片。原先依赖 2.5 秒定时器复位，
  // 授权期间原页面处于后台时定时器会被浏览器节流，回来仍卡在旧授权链接。
  // 成功反馈由 toast 承担，卡片本身不再保留 authUrl / flowId。
  if (patch.status === "success") {
    if (loginResetTimers.has(provider)) clearTimeout(loginResetTimers.get(provider));
    loginResetTimers.delete(provider);
    logins[provider] = {
      ...(next.mode ? { mode: next.mode } : {}),
      status: "",
      message: "",
      authUrl: null,
      flowId: null,
      qrUrl: null,
      userCode: null,
      reloginFor: null,
    };
    store.set({ logins });
    return;
  }
  logins[provider] = next;
  store.set({ logins });
}

/**
 * 重登：标记目标账号后切到对应渠道页。下一次该渠道任意登录方式完成时，
 * 服务端 importAccount 会原地替换该账号凭据（保留 id/备注/中继绑定）。
 */
async function startRelogin(accountId) {
  try {
    const target = await apiPost(`/api/accounts/${accountId}/relogin`, {});
    const account = store.get().accounts.find((a) => a.id === accountId);
    setLogin(target.provider, {
      reloginFor: { id: accountId, label: target.label || account?.label || "" },
      status: "",
      message: "",
    });
    // 切到该账号的渠道页，让登录卡直接可见（FAMILIES 以 family id 为键）
    const entry = Object.entries(FAMILIES).find(([, cfg]) =>
      cfg.channels.some((ch) => ch.provider === target.provider)
    );
    if (entry) store.set({ activeFamily: entry[0], activeProvider: target.provider });
    toast.info("重登模式已开启：完成登录后将更新该账号凭据");
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

async function cancelRelogin(provider) {
  try {
    await apiPost("/api/accounts/relogin/cancel", { provider });
  } catch {
    // 服务端标记本就 15 分钟过期；取消失败不打断 UI
  }
  setLogin(provider, { reloginFor: null });
}

/**
 * 在点击事件内同步打开空白页，异步拿到授权 URL 后再跳转，避免被弹窗拦截。
 * 浏览器不允许网页指定「无痕窗口」；需要无痕请手动把链接复制到无痕窗口。
 */
function openPendingLoginTab(provider) {
  // 同一个 provider 复用已打开的登录标签，避免每点一次就多弹一个页面。
  const existing = provider ? loginTabs.get(provider) : null;
  if (existing && !existing.closed) {
    try {
      existing.focus();
    } catch {
      // 被浏览器限制时忽略
    }
    return existing;
  }
  try {
    const win = window.open("about:blank", "_blank");
    if (!win) return null;
    if (provider) loginTabs.set(provider, win);
    try {
      win.document.title = "正在跳转登录…";
      win.document.body.textContent = "正在跳转登录…";
    } catch {
      // 跨进程/被限制时忽略
    }
    return win;
  } catch {
    return null;
  }
}

function closePendingLoginTab(provider, win) {
  loginTabs.delete(provider);
  if (!win || win.closed) return;
  try {
    if (win.location.href === "about:blank") win.close();
  } catch {
    // 已跳到跨域授权页时不能读取 location，也不应强行关闭
  }
}

function navigateLoginTab(win, authUrl) {
  if (!win || win.closed) return false;
  try {
    const url = new URL(authUrl);
    if (url.protocol !== "https:") return false;
    win.location.replace(url.toString());
    return true;
  } catch {
    return false;
  }
}

/** 「登录窗口开在服务器上」的渠道：不能在前端开标签页（否则弹的是用户本机浏览器）。 */
function isServerWindowLogin(provider) {
  return provider === "dumate";
}

async function startProviderLogin(provider) {
  const current = store.get().logins[provider];
  if (current?.status === "pending" && current.authUrl) {
    // 服务器窗口型：重复点击只提示，不开本机标签页
    if (isServerWindowLogin(provider) || current.serverWindow) {
      toast.info("登录窗口在服务器上，请用 VNC 查看，或改用「粘贴 Cookie」");
      return;
    }
    const tab = openPendingLoginTab(provider);
    navigateLoginTab(tab, current.authUrl);
    toast.info("登录已在进行中，请继续在打开页面完成授权");
    return;
  }
  const serverWindow = isServerWindowLogin(provider);
  // 服务器窗口型登录不预先开标签页：窗口由服务端在 Xvfb 里创建，
  // 用户本机看不到也不该看到任何页面。
  const loginTab = serverWindow ? null : openPendingLoginTab(provider);
  if (!serverWindow && !loginTab) toast.error("浏览器拦截了自动打开，请点下方「打开」按钮");
  try {
    let data;
    // 登录出网通道：所有渠道统一携带（网关按 relayId 把整个登录流程改走中继）
    const relayId = cpaLoginRelayId();
    if (provider === "dumate") {
      data = await apiPost("/api/accounts/dumate/start", { relayId });
    } else if (provider === "teleagent") {
      data = await apiPost("/api/accounts/teleagent/start", { relayId });
    } else if (provider === "xiaohuanxiong") {
      data = await apiPost("/api/accounts/xiaohuanxiong/start", { relayId });
    } else if (provider === "trae" || provider === "trae-intl") {
      // provider 决定区域：trae → 国内（www.trae.cn），trae-intl → 国际（www.trae.ai）
      data = await apiPost("/api/accounts/trae/start", { relayId, provider });
    } else if (provider === "qoder-cn" || provider === "qoder-intl") {
      data = await apiPost("/api/accounts/qoder/start", {
        realm: provider === "qoder-intl" ? "intl" : "cn",
        relayId,
      });
    } else if (provider.startsWith("zcode-")) {
      data = await apiPost("/api/accounts/zcode/start", { kind: provider, relayId });
    } else if (provider === "catpaw") {
      data = await apiPost("/api/accounts/catpaw/start", { relayId });
    } else if (["codex", "claude", "grok", "kimicode", "muse", "devin"].includes(provider)) {
      // CPA 六渠道：codex/claude/devin 粘贴式（start 只发链接），grok/kimi/muse
      // 设备码（start 返回 userCode，轮询在服务端跑，这里只读结果）。
      // relayId：登录出网通道（被墙的 auth.x.ai / auth.meta.com 经中继）。
      data = await apiPost("/api/accounts/cpa/start", { provider, relayId });
    } else {
      data = await apiPost("/api/accounts/minimax/start", { relayId });
    }
    setLogin(provider, {
      status: "pending",
      authUrl: data.authUrl,
      flowId: data.flowId,
      // 服务器部署走 desktop 手动粘贴；本机部署走 idea 自动回调。UI 据此决定
      // 是否渲染回调粘贴框（见 xiaohuanxiong 授权卡片）。
      mode: data.mode || null,
      // 设备码渠道：把 userCode 亮出来，用户在授权页输这个码
      ...(data.userCode ? { userCode: data.userCode } : {}),
      // 登录出网通道：发起时选定，complete 阶段回传（服务端按 flowId 绑定）
      ...(provider === "codex" || provider === "claude" || provider === "grok" || provider === "kimicode" || provider === "muse" || provider === "devin"
        ? { relayId: cpaLoginRelayId() }
        : {}),
      // Dumate 的浏览器窗口开在**服务器**上（Xvfb 虚拟屏幕），不在用户本机：
      // 这里绝不能把 authUrl 推给前端浏览器，否则用户看到的是自己电脑上打开的
      // 百度登录页，而服务器那个真正会被抓 Cookie 的窗口他根本看不见。
      serverWindow: provider === "dumate",
      message: provider === "dumate"
        ? "登录窗口已在服务器上打开。请用 SSH 隧道 + VNC 查看并操作（ssh -L 5901:127.0.0.1:5901 root@服务器），或改用「粘贴 Cookie」"
        : provider === "xiaohuanxiong"
          ? data.autoCallback
            ? "等待浏览器自动回调…"
            : "登录后把回调链接粘回下方"
          : provider === "trae"
            ? "登录后复制 127.0.0.1 回调链接"
            : ["codex", "claude", "devin"].includes(provider)
              ? "登录后把回调链接（或授权码）粘回下方"
              : ["grok", "kimicode", "muse"].includes(provider)
                ? "在授权页输入设备码，网关后台自动轮询"
                : "等待浏览器授权…",
    });
    // 服务器端窗口型登录（Dumate）：不打开本机标签页
    if (data.serverWindow || provider === "dumate") return;
    if (!navigateLoginTab(loginTab, data.authUrl)) {
      closePendingLoginTab(provider, loginTab);
      if (data.authUrl) toast.error("自动跳转失败，请点下方「打开」按钮");
    }
    // 手动粘贴模式没有服务端待办状态可轮询，由用户提交链接触发（见 completeXhxLoginFlow）。
    if (data.autoCallback === false) return;
    if (
      provider === "qoder-cn" ||
      provider === "qoder-intl" ||
      provider.startsWith("zcode-") ||
      provider === "catpaw" ||
      provider === "minimax" ||
      provider === "xiaohuanxiong" ||
      provider === "dumate" ||
      provider === "teleagent" ||
      provider === "grok" ||
      provider === "kimicode" ||
      provider === "muse"
    ) {
      pollLogin(provider, data.flowId);
    }
  } catch (err) {
    closePendingLoginTab(provider, loginTab);
    setLogin(provider, { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

/** 由 provider id 反查 family（accounts 页的 familyOf 只吃账号对象）。 */
function familyOfProvider(provider) {
  for (const [family, cfg] of Object.entries(FAMILIES)) {
    if (family === provider) return family;
    if (cfg.channels?.some((channel) => channel.provider === provider)) return family;
  }
  return provider;
}

/** 小浣熊手动粘贴回调链接换取凭证（服务器部署的唯一可行路径）。 */
async function completeXhxLoginFlow() {
  const provider = "xiaohuanxiong";
  const callbackUrl = container.querySelector("#xhx-callback")?.value.trim();
  if (!callbackUrl) {
    toast.error("请粘贴小浣熊回调链接");
    return;
  }
  try {
    setLogin(provider, { status: "pending", message: "正在换取凭证…" });
    await apiPost("/api/accounts/xiaohuanxiong/exchange", { callbackUrl, relayId: cpaLoginRelayId() });
    setLogin(provider, { status: "success", message: "登录成功" });
    toast.success("小浣熊账号已添加");
    await refresh();
  } catch (err) {
    setLogin(provider, { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

async function completeTraeLoginFlow() {
  const provider = "trae";
  const callbackUrl = container.querySelector("#trae-callback")?.value.trim();
  const flowId = store.get().logins[provider]?.flowId;
  if (!callbackUrl) {
    toast.error("请粘贴 Trae 回调链接");
    return;
  }
  try {
    setLogin(provider, { status: "pending", message: "正在换取凭证…" });
    await apiPost("/api/accounts/trae/complete", { flowId, callbackUrl, relayId: cpaLoginRelayId() });
    setLogin(provider, { status: "success", message: "登录成功" });
    toast.success("Trae 账号已添加");
    await refresh();
  } catch (err) {
    setLogin(provider, { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

/** 登录卡片上的「登录出网通道」选择器当前值（CPA 六渠道用）。 */
function cpaLoginRelayId() {
  // 统一走 login-ui 的取值函数：直接在页面里查选择器 id 会在
  // 导入卡换用独立 id 后失配（2026-11-04 审计 P1）
  return currentLoginRelayId();
}

/** CPA 粘贴式登录完成（codex 粘回调链接 / claude 粘回调链接 / devin 粘授权码）。 */
async function completeCpaLoginFlow() {
  const provider = activeProvider();
  if (!["codex", "claude", "devin"].includes(provider)) return;
  const callbackUrl = container.querySelector("#cpa-callback")?.value.trim();
  if (!callbackUrl) {
    toast.error(provider === "devin" ? "请粘贴 Devin 授权码" : "请粘贴回调链接");
    return;
  }
  const flowId = store.get().logins[provider]?.flowId;
  try {
    setLogin(provider, { status: "pending", message: "正在换取凭证…" });
    // relayId：优先读卡片选择器当前值（complete 前还能改），缺失退回 start 时记下的
    await apiPost("/api/accounts/cpa/complete", {
      provider, flowId, callbackUrl,
      relayId: cpaLoginRelayId() || store.get().logins[provider]?.relayId || "",
    });
    setLogin(provider, { status: "success", message: "登录成功" });
    toast.success("账号已添加");
    await refresh();
  } catch (err) {
    setLogin(provider, { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

async function importQoderPat() {
  const provider = activeProvider();
  const pat = container.querySelector("#qoder-pat")?.value.trim();
  if (!pat) {
    toast.error("请输入 pt- 开头的 PAT");
    return;
  }
  try {
    setLogin(provider, { status: "pending", message: "正在导入 PAT…" });
    await apiPost("/api/accounts/qoder/pat", {
      pat,
      realm: provider === "qoder-intl" ? "intl" : "cn",
      relayId: cpaLoginRelayId(),
    });
    setLogin(provider, { status: "success", message: "PAT 导入成功" });
    toast.success("Qoder 账号已添加");
    await refresh();
  } catch (err) {
    setLogin(provider, { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

async function importZcodeApiKey(provider) {
  // 目标渠道从下拉框读（2026-11-04）：登录 tab 只剩平台入口，
  // 套餐渠道不再有独立 tab，但手动导入套餐 JWT 仍是有效需求。
  const fallback = provider || activeProvider();
  const target = container.querySelector("#zcode-import-target")?.value || fallback;
  const apiKey = container.querySelector("#zcode-apikey")?.value.trim();
  const isPlan = ["zcode-start-plan", "zcode-offpeak", "zcode-highspeed"].includes(target);
  if (!apiKey) {
    toast.error(isPlan ? "请粘贴 Coding Plan JWT" : "请粘贴 API Key");
    return;
  }
  // 凭据形态与目标渠道必须匹配，否则会存进一条永远 401 的账号
  const isJwt = String(apiKey).split(".").length === 3;
  if (isPlan && !isJwt) {
    toast.error("套餐渠道需要 Coding Plan JWT（三段点分），当前粘贴的不像 JWT");
    return;
  }
  if (!isPlan && isJwt) {
    toast.error("平台入口需要 API Key（形如 {key}.{secret}），套餐 JWT 请把目标渠道切到套餐");
    return;
  }
  try {
    setLogin(target, { status: "pending", message: isPlan ? "正在导入套餐 JWT…" : "正在导入 API Key…" });
    await apiPost("/api/accounts", {
      provider: target,
      accessToken: apiKey,
      relayId: cpaLoginRelayId(),
      label: `${target === "zcode-bigmodel" ? "BigModel" : target === "zcode-zai" ? "Z.AI" : target} ${isPlan ? "JWT" : "API Key"}`,
      // 套餐平面必须使用 Bearer JWT；只有 API Key 通道标 x-api-key。
      meta: { authStyle: isPlan ? "bearer" : "x-api-key", loginVia: isPlan ? "manual-plan-jwt" : "manual-apikey" },
    });
    setLogin(target, { status: "success", message: isPlan ? "套餐 JWT 导入成功" : "API Key 导入成功" });
    toast.success(isPlan ? "ZCode 套餐账号已添加" : "ZCode API Key 账号已添加");
    await refresh();
  } catch (err) {
    setLogin(target, { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

function pollLogin(provider, flowId, web = false) {
  if (loginTimers.has(provider)) clearTimeout(loginTimers.get(provider));
  const tick = async () => {
    try {
      const path = provider === "qoder-cn" || provider === "qoder-intl"
        ? `/api/accounts/qoder/poll/${encodeURIComponent(flowId)}`
        : provider.startsWith("zcode-")
          ? `/api/accounts/zcode/${encodeURIComponent(flowId)}`
          : provider === "catpaw"
            ? `/api/accounts/catpaw/${encodeURIComponent(flowId)}`
            : provider === "loomy"
              ? `/api/accounts/loomy/wechat/${encodeURIComponent(flowId)}`
              : provider === "xiaohuanxiong"
                ? `/api/accounts/xiaohuanxiong/${encodeURIComponent(flowId)}`
                : provider === "dumate"
                  ? `/api/accounts/dumate/${encodeURIComponent(flowId)}`
                  : provider === "teleagent"
                    ? `/api/accounts/teleagent/${encodeURIComponent(flowId)}`
                    : provider === "grok" || provider === "kimicode" || provider === "muse"
                      ? `/api/accounts/cpa/${encodeURIComponent(flowId)}`
                      : provider === "kimiwork"
                        ? `/api/accounts/kimiwork/qr/${encodeURIComponent(flowId)}`
                      : provider === "minimax" && web
                        ? `/api/accounts/minimax/web/${encodeURIComponent(flowId)}`
                        : `/api/accounts/minimax/${encodeURIComponent(flowId)}`;
      const data = await apiGet(path);
      if (data.status === "success") {
        loginTabs.delete(provider);
        setLogin(provider, { status: "success", message: data.message || "登录成功，账号已保存" });
        toast.success(data.message || "登录成功");
        await refresh();
        return;
      }
      if (data.status === "needs-bind") {
        setLogin(provider, {
          status: "needs-bind",
          message: data.message || "该微信还未绑定手机号",
          flowId,
          rcode: data.rcode,
        });
        return;
      }
      setLogin(provider, { status: "pending", message: data.message || "等待浏览器授权…" });
      loginTimers.set(provider, setTimeout(tick, 2000));
    } catch (err) {
      loginTabs.delete(provider);
      setLogin(provider, { status: "failed", message: errorMessage(err) });
      toast.error(errorMessage(err));
    }
  };
  loginTimers.set(provider, setTimeout(tick, 2000));
}

async function startLoomyLogin() {
  const phone = container.querySelector("#loomy-phone")?.value.trim();
  const password = container.querySelector("#loomy-password")?.value || "";
  if (!phone || !password) {
    toast.error("请输入 Loomy 手机号与密码");
    return;
  }
  try {
    setLogin("loomy", { status: "pending", message: "正在登录…" });
    await apiPost("/api/accounts/loomy/login", { phone, password, relayId: cpaLoginRelayId() });
    setLogin("loomy", { status: "success", message: "登录成功" });
    toast.success("Loomy 登录成功");
    await refresh();
  } catch (err) {
    setLogin("loomy", { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

async function sendLoomySms() {
  const phone = container.querySelector("#loomy-sms-phone")?.value.trim();
  if (!phone) {
    toast.error("请输入手机号");
    return;
  }
  try {
    const data = await apiPost("/api/accounts/loomy/sms/send", { phone, relayId: cpaLoginRelayId() });
    setLogin("loomy", { status: "pending", message: "验证码已发送", msgid: data.msgid, phone });
    toast.success("验证码已发送");
  } catch (err) {
    setLogin("loomy", { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

async function verifyLoomySmsCode() {
  const login = store.get().logins.loomy || {};
  const phone = container.querySelector("#loomy-sms-phone")?.value.trim() || login.phone;
  const code = container.querySelector("#loomy-sms-code")?.value.trim();
  if (!phone || !code) {
    toast.error("请输入手机号和验证码");
    return;
  }
  if (!login.msgid) {
    toast.error("请先发送验证码");
    return;
  }
  try {
    setLogin("loomy", { status: "pending", message: "正在登录…", phone });
    await apiPost("/api/accounts/loomy/sms/verify", { phone, code, msgid: login.msgid, relayId: cpaLoginRelayId() });
    setLogin("loomy", { status: "success", message: "登录成功，账号已保存" });
    toast.success("Loomy 登录成功");
    await refresh();
  } catch (err) {
    setLogin("loomy", { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

async function startLoomyWechat() {
  try {
    setLogin("loomy", { mode: "wechat", status: "pending", message: "正在生成二维码…", qrUrl: null });
    const data = await apiPost("/api/accounts/loomy/wechat/start", { relayId: cpaLoginRelayId() });
    setLogin("loomy", {
      mode: "wechat",
      status: "pending",
      message: "等待扫码…",
      qrUrl: data.qrUrl,
      flowId: data.flowId,
    });
    pollLogin("loomy", data.flowId);
  } catch (err) {
    setLogin("loomy", { mode: "wechat", status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

async function sendLoomyBindCode() {
  const login = store.get().logins.loomy || {};
  const phone = container.querySelector("#loomy-wx-phone")?.value.trim();
  if (!phone) {
    toast.error("请输入手机号");
    return;
  }
  try {
    const data = await apiPost("/api/accounts/loomy/wechat/bind/send", {
      flowId: login.flowId,
      phone,
      relayId: cpaLoginRelayId() || login.relayId || "",
    });
    setLogin("loomy", { ...login, phone, msgid: data.msgid, message: "绑定验证码已发送" });
    toast.success("验证码已发送");
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

async function submitLoomyBind() {
  const login = store.get().logins.loomy || {};
  const phone = container.querySelector("#loomy-wx-phone")?.value.trim() || login.phone;
  const code = container.querySelector("#loomy-wx-code")?.value.trim();
  if (!phone || !code) {
    toast.error("请输入手机号和验证码");
    return;
  }
  try {
    setLogin("loomy", { ...login, status: "pending", message: "正在完成绑定…", phone });
    await apiPost("/api/accounts/loomy/wechat/bind/submit", {
      flowId: login.flowId,
      phone,
      code,
      relayId: cpaLoginRelayId() || login.relayId || "",
    });
    setLogin("loomy", { status: "success", message: "登录成功，账号已保存" });
    toast.success("Loomy 登录成功");
    await refresh();
  } catch (err) {
    setLogin("loomy", { ...login, status: "needs-bind", message: errorMessage(err), phone });
    toast.error(errorMessage(err));
  }
}

async function startMiniMaxWeb() {
  if (store.get().logins.minimax?.status === "pending") {
    toast.info("MiniMax 登录正在进行中");
    return;
  }
  setLogin("minimax", { status: "pending", message: "正在打开受控浏览器…", web: true });
  try {
    const data = await apiPost("/api/accounts/minimax/web/start", { relayId: cpaLoginRelayId() });
    setLogin("minimax", {
      status: "pending",
      message: "请在浏览器窗口完成登录",
      authUrl: data.authUrl,
      flowId: data.flowId,
      web: true,
    });
    pollLogin("minimax", data.flowId, true);
  } catch (err) {
    setLogin("minimax", { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

async function startKimiworkQr() {
  try {
    setLogin("kimiwork", { mode: "qr", status: "pending", message: "正在生成二维码…", flowId: null });
    const data = await apiPost("/api/accounts/kimiwork/qr/start", { relayId: cpaLoginRelayId() });
    setLogin("kimiwork", {
      mode: "qr",
      status: "pending",
      message: "等待扫码…",
      flowId: data.flowId,
    });
    pollLogin("kimiwork", data.flowId);
  } catch (err) {
    setLogin("kimiwork", { mode: "qr", status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

// ── KimiWork 面板内易盾桥 ────────────────────────────────────────
// SendVerifyCode 必带易盾 validate（缺则 20101）。validate 只能由易盾 SDK 在真实
// 浏览器里算出——面板页本身就是真实浏览器，所以把官方 SDK 原样搬进来跑：
// 网络层 shim 把 SDK 的请求改写到网关的易盾透明代理（referer 改写为 kimi.com），
// SDK 代码一字节不改。无感直过；被风控时滑块就地弹出，拖完继续。
const KIMIWORK_CAPTCHA_ID = "2752f01d87dc45948de1a1e0ac2b7160";
let kwYidun = null;

function kimiworkRewriteUrl(u) {
  try {
    const abs = new URL(u, location.href);
    if (/^(c\.dun\.163\.com|c-v6\.dun\.163\.com|c\.dun\.163yun\.com|cstaticdun(?:-v6|1)?\.126\.net|ir-sdk\.dun\.163(?:yun)?\.com|da\.dun\.163\.com)$/.test(abs.hostname)) {
      return `/api/accounts/kimiwork/captcha/${abs.hostname}${abs.pathname}${abs.search}`;
    }
  } catch { /* 相对地址等交给原逻辑 */ }
  return u;
}

function installKimiworkNetworkShim() {
  if (window.__kwYidunShim) return;
  window.__kwYidunShim = true;
  const scriptDesc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, "src");
  Object.defineProperty(HTMLScriptElement.prototype, "src", {
    set(v) { scriptDesc.set.call(this, kimiworkRewriteUrl(String(v))); },
    get() { return scriptDesc.get.call(this); },
    configurable: true,
  });
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    return origOpen.call(this, method, kimiworkRewriteUrl(String(url)), ...rest);
  };
  const origFetch = window.fetch?.bind(window);
  if (origFetch) window.fetch = (input, init) => origFetch(typeof input === "string" ? kimiworkRewriteUrl(input) : input, init);
}

function ensureKimiworkCaptcha() {
  // 实测（REVERSE.md §8.7/§8.8）：instance.verify() 直调只在 **mode:"bind" + intellisense(无感)**
  // 下被允许（popup 模式调用直接抛 "verify function could only be invoked in intellisense
  // and mode is bind"）；bind 的"点击自动校验"则不生效（点击到达也不发 check）。
  // 因此：mode 用 bind，bindElement 挂一个用户永远点不到的隐藏按钮（SDK 自动触发
  // 形同虚设），真正触发靠「发送验证码」处理器里显式调 verify()。
  if (kwYidun) return kwYidun.ready;
  installKimiworkNetworkShim();
  // 挑战弹层容器：固定悬浮在视口下方居中（平时为空不可见，出滑块时就地弹出）
  let box = document.getElementById("kimiwork-captcha-box");
  if (!box) {
    box = document.createElement("div");
    box.id = "kimiwork-captcha-box";
    box.style.cssText = "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483000;max-width:340px";
    document.body.appendChild(box);
  }
  // bindElement：屏外隐藏按钮（display:none 会让部分弹层不渲染，用位移）
  let bindHost = document.getElementById("kimiwork-captcha-bindhost");
  if (!bindHost) {
    bindHost = document.createElement("div");
    bindHost.id = "kimiwork-captcha-bindhost";
    bindHost.style.cssText = "position:fixed;left:-9999px;top:0;width:1px;height:1px;overflow:hidden";
    const bindBtn = document.createElement("button");
    bindBtn.type = "button";
    bindHost.appendChild(bindBtn);
    document.body.appendChild(bindHost);
  }

  const state = { instance: null, waiter: null, lastResult: null, lastAt: 0 };
  const onVerify = (err, data) => {
    const result = err || !data?.validate
      ? { ok: false, message: err?.message || "人机校验未通过，请重试" }
      : { ok: true, validate: data.validate, genTime: Math.floor(Date.now() / 1000) };
    state.lastResult = result;
    state.lastAt = Date.now();
    if (state.waiter) {
      state.waiter(result);
      state.waiter = null;
    }
  };

  const ready = new Promise((resolve, reject) => {
    const start = () => {
      window.initNECaptchaWithFallback(
        {
          captchaId: KIMIWORK_CAPTCHA_ID,
          mode: "bind",
          element: box,
          bindElement: document.querySelector("#kimiwork-captcha-bindhost button"),
          language: "zh-CN",
          onVerify,
        },
        (instance) => {
          state.instance = instance;
          resolve({
            instance,
            // 触发一次校验（无感 → 失败弹滑块），返回 onVerify 结果。
            // onProgress：滑块弹出/消失时回调，让外层把状态文案说清楚，避免"卡住"错觉。
            verify: (onProgress) => {
              const report = (msg) => { try { onProgress && onProgress(msg); } catch { /* UI 异常不影响校验 */ } };
              let sliderWatch = null;
              try {
                state.lastResult = null;
                state.instance.verify();
              } catch (err) {
                return Promise.resolve({ ok: false, message: `人机校验触发失败：${err?.message || err}` });
              }
              // 每 800ms 看一眼：滑块出现 → 提示拖动；结束/超时停止监视
              sliderWatch = setInterval(() => {
                const slider = document.querySelector(".yidun_slider, .yidun_btn");
                if (slider) report("滑块已弹出，请拖动完成验证（约 3 分钟内有效）");
              }, 800);
              return new Promise((r) => {
                state.waiter = (value) => {
                  clearInterval(sliderWatch);
                  r(value);
                };
                setTimeout(() => {
                  if (state.waiter) {
                    const fn = state.waiter;
                    state.waiter = null;
                    fn({ ok: false, message: "人机校验超时，请重试" });
                  }
                }, 3 * 60_000);
              });
            },
          });
        },
        (err) => reject(new Error(`易盾组件初始化失败：${err?.message || "unknown"}`)),
      );
    };
    if (window.initNECaptchaWithFallback) start();
    else {
      const loader = document.createElement("script");
      loader.src = "/assets/vendors/yidun-captcha.js";
      loader.onload = start;
      loader.onerror = () => reject(new Error("易盾 SDK 加载失败（/assets/vendors/yidun-captcha.js）"));
      document.head.appendChild(loader);
    }
  });
  kwYidun = { ready };
  return ready;
}

/**
 * MuseWeb：发送邮箱验证码。
 *
 * 登录走纯 HTTP（不用浏览器）：POST /api/accounts/museweb/otp/send →
 * 上游 /api/auth/native/send-otp。成功后把邮箱记进 login 状态，
 * 供 verify 复用（避免用户重复输入）。
 */
async function sendMusewebOtp() {
  const email = container.querySelector("#museweb-email")?.value.trim();
  if (!email) { toast.error("请填写邮箱"); return; }
  setLogin("museweb", { email, status: "pending", message: "正在发送验证码…", flowId: null });
  try {
    await apiPost("/api/accounts/museweb/otp/send", { email, relayId: cpaLoginRelayId() });
    setLogin("museweb", {
      email,
      status: "pending",
      message: `验证码已发送到 ${email}，请查收邮件并填入下方`,
      flowId: `otp-${email}`,
    });
    toast.success("验证码已发送");
  } catch (err) {
    setLogin("museweb", { email, status: "failed", message: errorMessage(err), flowId: null });
    toast.error(errorMessage(err));
  }
}

/** MuseWeb：提交邮箱验证码完成登录。 */
async function verifyMusewebOtp() {
  const state = store.get().logins.museweb || {};
  const email = container.querySelector("#museweb-email")?.value.trim() || state.email || "";
  const code = container.querySelector("#museweb-code")?.value.trim();
  if (!email) { toast.error("请填写邮箱"); return; }
  if (!code) { toast.error("请填写验证码"); return; }
  setLogin("museweb", { ...state, email, status: "pending", message: "正在校验验证码…" });
  try {
    const data = await apiPost("/api/accounts/museweb/otp/verify", { email, code, relayId: cpaLoginRelayId() });
    const vm = data?.vmId;
    const warn = data?.provisionError;
    setLogin("museweb", {
      email,
      status: "success",
      message: vm ? `登录成功，已绑定 VM ${vm.slice(0, 8)}…` : (warn ? `登录成功（VM 解析待补：${warn}）` : "登录成功"),
      flowId: null,
    });
    toast.success("MuseWeb 账号已添加");
    await refresh();
  } catch (err) {
    setLogin("museweb", { email, status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

async function sendKimiworkSms() {
  const phone = container.querySelector("#kimiwork-phone")?.value.trim();
  if (!phone) {
    toast.error("请输入手机号");
    return;
  }
  try {
    setLogin("kimiwork", { mode: "sms", status: "pending", message: "正在通过人机校验（被风控时会弹滑块）…", flowId: null });
    const captcha = await ensureKimiworkCaptcha();
    // 直调 instance.verify()：无感校验 → 失败就地弹滑块，onVerify 回传 validate
    const v = await captcha.verify((msg) => {
      setLogin("kimiwork", { mode: "sms", status: "pending", message: msg, flowId: null });
    });
    if (!v.ok) {
      setLogin("kimiwork", { mode: "sms", status: "failed", message: v.message });
      return;
    }
    await apiPost("/api/accounts/kimiwork/sms/send", {
      phone,
      captcha: { captcha_id: KIMIWORK_CAPTCHA_ID, validate: v.validate, gen_time: v.genTime },
      relayId: cpaLoginRelayId(),
    });
    setLogin("kimiwork", { mode: "sms", status: "pending", message: "验证码已发送，请填写后登录", phone, flowId: "sms" });
    const row = container.querySelector("#kimiwork-code-row");
    if (row) row.style.display = "";
    const vbtn = container.querySelector("[data-kimiwork-sms-verify]");
    if (vbtn) vbtn.hidden = false;
    toast.success("验证码已发送");
  } catch (err) {
    setLogin("kimiwork", { mode: "sms", status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

async function verifyKimiworkSmsCode() {
  const login = store.get().logins["kimiwork"] || {};
  const phone = container.querySelector("#kimiwork-phone")?.value.trim() || login.phone;
  const code = container.querySelector("#kimiwork-code")?.value.trim();
  if (!phone || !code) {
    toast.error("请输入手机号和验证码");
    return;
  }
  try {
    setLogin("kimiwork", { mode: "sms", status: "pending", message: "正在登录…", phone });
    await apiPost("/api/accounts/kimiwork/sms/verify", { phone, code, relayId: cpaLoginRelayId() });
    setLogin("kimiwork", { mode: "sms", status: "success", message: "登录成功，账号已保存", phone });
    toast.success("KimiWork 登录成功");
    await refresh();
  } catch (err) {
    setLogin("kimiwork", { mode: "sms", status: "failed", message: errorMessage(err), phone });
    toast.error(errorMessage(err));
  }
}

async function sendAutoclawSms() {
  const phone = container.querySelector("#autoclaw-phone")?.value.trim();
  if (!phone) {
    toast.error("请输入手机号");
    return;
  }
  try {
    const res = await apiPost("/api/accounts/autoclaw/sms/send", { phone, relayId: cpaLoginRelayId() });
    // 上游把验证码会话绑定在 device_id 上：send 与 verify 必须同一个值，
    // send 的响应里带回来、verify 原样带回（login.rs 同一手法）。
    setLogin("autoclaw-cn", { status: "pending", message: "验证码已发送", phone, autoclawDeviceId: res?.deviceId || "" });
    toast.success("验证码已发送");
  } catch (err) {
    setLogin("autoclaw-cn", { status: "failed", message: errorMessage(err) });
    toast.error(errorMessage(err));
  }
}

async function verifyAutoclawSmsCode() {
  const login = store.get().logins["autoclaw-cn"] || {};
  const phone = container.querySelector("#autoclaw-phone")?.value.trim() || login.phone;
  const code = container.querySelector("#autoclaw-code")?.value.trim();
  if (!phone || !code) {
    toast.error("请输入手机号和验证码");
    return;
  }
  try {
    setLogin("autoclaw-cn", { status: "pending", message: "正在登录…", phone });
    await apiPost("/api/accounts/autoclaw/sms/verify", { phone, code, deviceId: login.autoclawDeviceId || undefined, relayId: cpaLoginRelayId() });
    setLogin("autoclaw-cn", { status: "success", message: "登录成功，账号已保存", phone });
    toast.success("AutoClaw 登录成功");
    await refresh();
  } catch (err) {
    setLogin("autoclaw-cn", { status: "failed", message: errorMessage(err), phone });
    toast.error(errorMessage(err));
  }
}

function bind() {
  // 每次挂载都新建一个 controller：上一次的监听器在 destroy() 时已断开，
  // 这里再兜一层，确保即使 bind 被重复调用也不会叠加。
  bindController?.abort();
  bindController = new AbortController();
  const __sig = { signal: bindController.signal };
  // 局部包装：本函数内所有绑定都自动挂到页面级 signal 上，destroy() 一并断开。
  //
  // ── task-12：委托根同时扩到 #modal-root ──────────────────
  // 「添加账号」全流程移进弹层后，登录/导入表单在 #modal-root 里。
  // #modal-root 是 body 的直接子节点，而 #view 在 .app > .main 里 ——
  // 两者不是父子关系（实测 view.contains(modalRoot) === false），
  // 而 dom.js 的 on() 有 `container.contains(target)` 守卫，
  // 所以挂在 #view 上的委托收不到弹层里的点击 —— 所有按钮都会失效。
  // 这里对每个绑定同时挂一份到 #modal-root，100+ 个调用点不用改。
  // 不绑 document：会和其他页面的选择器互相干扰，绑 modal-root 精确。
  const modalRoot = () => document.getElementById("modal-root");
  const off = (type, selector, handler) => {
    const dispose = on(container, type, selector, handler, __sig);
    const mr = modalRoot();
    if (mr) on(mr, type, selector, handler, __sig);
    return dispose;
  };
  off("click", "[data-family-tab]", (_e, el) => {
    const family = el.dataset.familyTab;
    // `__all__` 是「全部账号」伪视图，不是 FAMILIES 的 key，要单独放行
    if (family === "__all__") {
      store.set({ activeFamily: "__all__", activeProvider: null, expandedAccount: null, page: 1 });
      return;
    }
    const cfg = FAMILIES[family];
    if (!cfg) return;
    // 切渠道要回到第 1 页，否则停在第 7 页却只剩 30 行会看到空表
    store.set({ activeFamily: family, activeProvider: cfg.channels[0].provider, expandedAccount: null, page: 1 });
  });
  // 「添加账号」→ 渠道目录弹层 A → 点渠道 → 弹层 B（该渠道的登录/导入表单）。
  //
  // ── task-12：全流程走弹层 ─────────────────────────────────
  // 改前：点「添加账号」→ 弹层 A 选渠道 → 关弹层 + 页面切到该渠道视图，
  //       登录表单在页面底部（实测距页面顶 2515px，视口 900 → 要滚 2415px）。
  //       用户原话「添加账号都弹窗了 就别只弹一半了」指的就是这个。
  // 改后：弹层 A 选渠道 → 关弹层 A → 直接开弹层 B，内容是该渠道的 authSection。
  //       页面 activeFamily / activeProvider 不变（除非用户自己点 chip）。
  //
  // 弹层 A 里只放「声明卡」形态（180×112），不放完整功能卡 ——
  // 实测已有账号的渠道卡高 740px（含登录表单/操作按钮），32 张放进弹层会变成滚动大块。
  off("click", "[data-act='open-catalog']", () => {
    openCatalogModal();
  });
  // 分页
  off("click", "[data-page]", (_e, el) => {    const p = Number(el.dataset.page);
    if (!Number.isFinite(p) || p < 1) return;
    store.set({ page: p, expandedAccount: null });
    const main = document.querySelector("#view");
    if (main) main.scrollIntoView({ block: "start", behavior: "instant" });
  });
  off("change", "[data-page-jump]", (_e, el) => {
    const p = Number(el.value);
    const total = Number(el.max) || 1;
    if (!Number.isFinite(p)) return;
    store.set({ page: Math.min(Math.max(1, Math.round(p)), total), expandedAccount: null });
  });
  // 表格行点击展开/收起。绑定在 tr 上，但行内按钮（编辑/删除/刷新…）也会冒泡到这里，
  // 所以先判断点击目标是否落在交互控件里 —— 落在里面就交给各自的处理函数。
  off("click", "[data-account-toggle]", (event, el) => {
    if (event.target.closest("button, a, select, input, textarea, label")) return;
    const id = el.dataset.accountToggle;
    const cur = store.get().expandedAccount;
    store.set({ expandedAccount: cur === id ? null : id });
  });
  off("click", "[data-goto-custom]", () => {
    store.set({ activeFamily: "custom", activeProvider: "custom" });
  });
  off("click", "[data-channel-tab]", (_e, el) => {
    store.set({ activeProvider: el.dataset.channelTab });
  });
  off("click", "[data-act='reload']", () => refresh());
  off("click", "[data-refresh-statuses]", async (_e, el) => {
    el.disabled = true;
    try {
      const data = await apiPost("/api/accounts/maintenance", {});
      toast.success(`已检查 ${data.checked} 个临期账号，续期 ${data.updated} 个`);
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      el.disabled = false;
    }
  });
  // 探测凭据：拉一次上游 /models，按「有没有返回内容」判断还能不能用。
  // 与「刷新状态」（续期 token）是两件事 —— 有些渠道没有 refresh_token，
  // 只能靠上游的实际响应来确认凭据是否还有效。
  off("click", "[data-probe-accounts]", async (_e, el) => {
    el.disabled = true;
    try {
      const provider = store.get().activeProvider;
      const scoped = provider && provider !== "__all__" ? { provider } : {};
      const data = await apiPost("/api/accounts/probe", { ...scoped, force: true });
      const ok = data.results.filter((r) => r.ok === true).length;
      const rejected = data.results.filter((r) => r.ok === false).length;
      const unknown = data.results.filter((r) => r.ok == null).length;
      if (data.probed === 0 && !data.queued) {
        toast.info("没有需要探测的账号（该渠道没有模型列表接口，或账号都还有效）");
      } else {
        const parts = [`探测 ${data.probed} 个：可用 ${ok} · 已拒绝 ${rejected} · 无法确认 ${unknown}`];
        if (data.queued) parts.push(`其余 ${data.queued} 个在后台继续`);
        toast.success(parts.join("，"));
        // 后台还在跑，稍后再拉一次让状态跟上
        if (data.queued) {
          setTimeout(() => { refresh().catch(() => {}); }, 8000);
          setTimeout(() => { refresh().catch(() => {}); }, 20000);
        }
      }
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      el.disabled = false;
    }
  });
  off("click", "[data-edit-account]", (_e, el) => openEditAccount(el.dataset.editAccount));
  off("click", "[data-relogin]", (_e, el) => startRelogin(el.dataset.relogin));
  off("click", "[data-relogin-cancel]", (_e, el) => cancelRelogin(el.dataset.reloginCancel));
  off("click", "[data-oauth-start]", (_e, el) => startOAuthFlow(el.dataset.oauthStart));
  off("click", "[data-login-provider]", (_e, el) => startProviderLogin(el.dataset.loginProvider));
  // 注：这里曾绑过「打开浏览器登录窗口」（data-remote-login）。现在所有渠道的
  // 登录都是纯 HTTP（扫码 / 短信 / 设备码 / 授权链接 / 粘贴凭据），界面上已无
  // 该入口，绑定随之移除。
  // 百度扫码登录（DuMate / KukuAI）：纯 HTTP，无浏览器进程
  off("click", "[data-baidu-start]", (_e, el) => startBaiduQr(el.dataset.baiduStart, () => refresh()));
  off("click", "[data-baidu-restart]", (_e, el) => startBaiduQr(el.dataset.baiduRestart, () => refresh()));
  // MonkeyCode 邮箱密码登录（服务端算 PoW，无浏览器）
  off("click", "[data-mc-submit]", (_e, el) => submitMonkeycodeLogin(el.dataset.mcSubmit, () => refresh()));
  off("click", "[data-mc-tab]", (_e, el) => switchMonkeycodeTab("monkeycode", el.dataset.mcTab));
  off("click", "[data-mc-sms-send]", () => sendMonkeycodeSms());
  off("click", "[data-mc-sms-submit]", () => submitMonkeycodeSmsLogin(() => refresh()));
  off("click", "[data-mc-wechat-start]", () => startMonkeycodeWechat(() => refresh()));
  // OrcaTerm 腾讯云登录（扫码 / 邮箱 / 短信，无浏览器）
  off("click", "[data-orca-tab]", (_e, el) => switchOrcatermTab(el.dataset.orcaTab));
  off("click", "[data-orca-qr-start]", (_e, el) => startOrcatermQr(el.dataset.orcaQrStart, () => refresh()));
  off("click", "[data-orca-email-submit]", () => submitOrcatermEmail(() => refresh()));
  off("click", "[data-orca-send]", () => sendOrcatermSms());
  off("click", "[data-orca-verify]", () => verifyOrcatermSms(() => refresh()));
  // TeleAgent：天翼账号统一登录（B 方案：短信验证 + 授权页）
  off("click", "[data-ta-send]", () => sendTeleagent189Sms("teleagent"));
  // 第一步成功后要重渲染卡片，露出「第二步 · 授权并粘回链接」
  off("click", "[data-ta-login]", () => submitTeleagent189Login("teleagent", () => refresh()));
  off("click", "[data-ta-open-auth]", () => openTeleagentAuthorize("teleagent"));
  off("click", "[data-ta-complete]", () => submitTeleagent189Callback("teleagent", () => refresh()));
  // 华为云扫码（CodeArts / OfficeAce）：纯 HTTP
  off("click", "[data-hw-start]", (_e, el) => startHuaweiQr(el.dataset.hwStart, () => refresh()));
  off("click", "[data-hw-restart]", (_e, el) => startHuaweiQr(el.dataset.hwRestart, () => refresh()));
  // 百度通行证短信登录（sig 服务端算，图形码透传）
  off("click", "[data-bdsms-send]", (_e, el) => sendBaiduSms(el.closest("[data-bdsms-provider]").dataset.bdsmsProvider));
  off("click", "[data-bdsms-verify]", (_e, el) => verifyBaiduSms(el.closest("[data-bdsms-provider]").dataset.bdsmsProvider, () => refresh()));
  off("click", "[data-bdsms-captcha-img]", (_e, el) => {
    // 点击图码刷新一张
    const provider = el.closest("[data-bdsms-provider]")?.dataset.bdsmsProvider;
    if (provider) sendBaiduSms(provider);
  });
  // 400704：手机号关联多个百度账号，选中即登录入池
  off("click", "[data-bdsms-choose]", (_e, el) => {
    const provider = el.closest("[data-bdsms-provider]")?.dataset.bdsmsProvider;
    if (provider) chooseBaiduSecondCard(provider, el.dataset.bdsmsChoose);
  });
  // OfficeAce 纯 HTTP OAuth
  off("click", "[data-oa-start]", () => startOfficeAceFlow(() => refresh()));
  off("click", "[data-oa-open]", (_e, el) => {
    const url = el.closest("[data-oa-card]")?.querySelector("[data-oa-url]")?.value;
    if (url) window.open(url, "_blank", "noopener,noreferrer");
  });
  // 云端没回传授权码时，用粘贴回来的回调链接完成登录
  off("click", "[data-oa-complete]", () => completeOfficeAceWithCallback());
  off("click", "[data-oa-cancel]", () => {
    stopOfficeAceLogin();
    refresh();
  });
  // 粘贴式 OAuth（Accio / CodeArts，照 Trae 做法）
  off("click", "[data-paste-start]", (_e, el) => startPasteOAuth(el.dataset.pasteStart, () => refresh()));
  off("click", "[data-paste-copy]", async (_e, el) => {
    const url = el.closest("[data-paste-provider]")?.querySelector(".auth-url")?.textContent?.trim();
    if (url) {
      await copyText(url);
      toast.success("授权链接已复制");
    }
  });
  off("click", "[data-paste-complete]", (_e, el) =>
    completePasteOAuth(el.dataset.pasteComplete, () => refresh())
  );
  // Cline 设备码（WorkOS RFC 8628）
  off("click", "[data-cline-start]", (_e, el) =>
    startClineDevice(el.dataset.clineStart, () => refresh(), () => refresh())
  );
  off("click", "[data-cline-copy]", async (_e, el) => {
    const code = el.closest("[data-cline-provider]")?.querySelector(".device-code-value")?.textContent?.trim();
    if (code) {
      await copyText(code);
      toast.success("设备码已复制");
    }
  });
  off("click", "[data-cline-cancel]", (_e, el) => {
    stopClineDeviceLogin(el.dataset.clineCancel);
    refresh();
  });
  // AutoClaw 国际版 OAuth（Zai / Google）
  off("click", "[data-acl-start]", () => startAutoclawOauth(() => refresh()));
  off("click", "[data-acl-complete]", () => completeAutoclawOauth(() => refresh()));
  off("click", "[data-loomy-login]", () => startLoomyLogin());
  off("click", "[data-loomy-mode]", (_e, el) => {
    setLogin("loomy", { mode: el.dataset.loomyMode });
  });
  // 百度账号登录方式切换（扫码 / 短信）：DuMate 与 KukuAI 共用同一张卡片。
  //
  // 在这里直接切 DOM 的显隐而不走 setLogin + 整页重绘：重绘会把正在进行的
  // 扫码轮询状态（二维码图、进度文案）连带刷新掉，用户切一下方式再切回来
  // 就得重新生成二维码。分段控件只影响「显示哪个 pane」，两条流程各自独立，
  // 不需要重建卡片。
  off("click", "[data-bd-mode]", (_e, el) => {
    const card = el.closest("[data-bd-multi]");
    if (!card) return;
    const mode = el.dataset.bdMode;
    for (const tab of card.querySelectorAll("[data-bd-mode]")) {
      tab.classList.toggle("active", tab.dataset.bdMode === mode);
      tab.setAttribute("aria-selected", String(tab.dataset.bdMode === mode));
    }
    for (const pane of card.querySelectorAll("[data-bd-pane]")) {
      pane.hidden = pane.dataset.bdPane !== mode;
    }
    // 记住选择：下次进页面仍然停在用户上次用的方式
    const provider = card.dataset.bdMulti;
    // 要点列表跟 pane 一起换，别停在上一个方式的说明上
    if (provider) {
      const points = card.querySelector("[data-bd-points]");
      if (points) {
        points.innerHTML = mode === "qr" ? baiduQrPoints(provider) : baiduSmsPoints(provider);
      }
      setLogin(provider, { mode });
    }
  });
  off("click", "[data-minimax-web]", () => startMiniMaxWeb());
  off("click", "[data-kimiwork-qr-start]", () => startKimiworkQr());
  off("click", "[data-kimiwork-mode]", (_e, el) => {
    setLogin("kimiwork", { mode: el.dataset.kimiworkMode, status: "idle", message: "", flowId: null });
  });
  off("click", "[data-kimiwork-sms-send]", () => sendKimiworkSms());
  off("click", "[data-kimiwork-sms-verify]", () => verifyKimiworkSmsCode());
  off("click", "[data-museweb-otp-send]", () => sendMusewebOtp());
  off("click", "[data-museweb-otp-verify]", () => verifyMusewebOtp());
  off("click", "[data-autoclaw-sms-send]", () => sendAutoclawSms());
  off("click", "[data-autoclaw-sms-verify]", () => verifyAutoclawSmsCode());
  off("click", "[data-loomy-sms-send]", () => sendLoomySms());
  off("click", "[data-loomy-sms-verify]", () => verifyLoomySmsCode());
  off("click", "[data-loomy-wechat-start]", () => startLoomyWechat());
  off("click", "[data-loomy-wx-send]", () => sendLoomyBindCode());
  off("click", "[data-loomy-wx-submit]", () => submitLoomyBind());
  off("click", "[data-trae-complete]", () => completeTraeLoginFlow());
  off("click", "[data-xhx-complete]", () => completeXhxLoginFlow());
  off("click", "[data-cpa-complete]", () => completeCpaLoginFlow());
  off("click", "[data-qoder-pat]", () => importQoderPat());
  off("click", "[data-account-logs]", (_e, el) => openAccountLogsModal(el.dataset.accountLogs));
  off("click", "[data-zcode-apikey]", (_e, el) => importZcodeApiKey(el.dataset.zcodeApikey));
  off("click", "[data-copy-login-url]", async (_e, el) => {
    const login = store.get().logins[el.dataset.copyLoginUrl];
    if (login?.authUrl && (await copyText(login.authUrl))) toast.success("已复制登录链接");
  });
  off("click", "[data-open-login-url]", (_e, el) => {
    const login = store.get().logins[el.dataset.openLoginUrl];
    if (login?.authUrl && !safeOpenUrl(login.authUrl)) toast.error("链接协议不安全");
  });
  off("click", "[data-copy-auth-url]", async (_e, el) => {
    const flow = store.get().flows[el.dataset.copyAuthUrl];
    if (flow?.authUrl && (await copyText(flow.authUrl))) toast.success("已复制登录链接");
  });
  off("click", "[data-open-auth-url]", (_e, el) => {
    const flow = store.get().flows[el.dataset.openAuthUrl];
    if (flow?.authUrl && !safeOpenUrl(flow.authUrl)) toast.error("链接协议不安全");
  });
  off("click", "[data-import-submit]", async (_e, el) => {
    const provider = el.dataset.importSubmit;
    const card = el.closest(`[data-provider="${provider}"]`);
    const accessToken = card.querySelector('[data-import-field="accessToken"]').value.trim();
    const refreshToken = card.querySelector('[data-import-field="refreshToken"]')?.value.trim();
    const deviceId = card.querySelector('[data-import-field="deviceId"]')?.value.trim();
    // OpenDesign 导入卡附带的额度凭据（都可选）
    const odSession = card.querySelector('[data-import-field="odSession"]')?.value.trim() || "";
    const odWorkspaceId = card.querySelector('[data-import-field="odWorkspaceId"]')?.value.trim() || "";
    const label = card.querySelector('[data-import-field="label"]').value.trim();
    const apiKeyOnly = FAMILIES[familyOfProvider(provider)]?.apiKeyOnly === true;
    if (!accessToken) {
      toast.error("凭据不能为空");
      return;
    }
    el.disabled = true;
    try {
      await apiPost("/api/accounts", {
        provider,
        accessToken,
        refreshToken: refreshToken || undefined,
        label: label || undefined,
        // 出网通道：优先读导入卡自己的选择器；用户没动过就回落到登录卡的值
        // （两张卡并排显示，同一渠道的登录与导入理应共用同一条通道）。
        //
        // 导入不只是写本地文件 —— dumate / kuku / museweb 三个渠道会在导入时
        // 实际发网校验 Cookie（warmup / token 三元组 / Noise 凭据），被墙时
        // 必须经中继，否则报错看起来像「Cookie 无效」。
        relayId: currentLoginRelayId(IMPORT_RELAY_SELECT_ID) || cpaLoginRelayId(),
        ...((deviceId || apiKeyOnly || odSession || odWorkspaceId) ? {
          meta: {
            ...(deviceId ? { deviceId } : {}),
            ...(apiKeyOnly ? { authStyle: "x-api-key", loginVia: "manual-apikey" } : {}),
            ...(odSession ? { session: odSession } : {}),
            ...(odWorkspaceId ? { workspaceId: odWorkspaceId } : {}),
          },
        } : {}),
      });
      toast.success("账号已导入");
      // 清空导入表单，方便紧接着导入第二个号（无需刷新页面）
      for (const field of card.querySelectorAll("[data-import-field]")) field.value = "";
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      el.disabled = false;
    }
  });
  off("change", "[data-task-auto]", async (_e, el) => {
    const key = el.dataset.taskAuto;
    const auto = { ...(store.get().settings?.autoTasks || {}) };
    auto[key] = el.checked;
    try {
      const settings = await apiPut("/api/settings", { autoTasks: auto });
      store.set({ settings });
      toast.success(el.checked ? "已开启自动任务" : "已关闭自动任务");
    } catch (err) {
      el.checked = !el.checked;
      toast.error(errorMessage(err));
    }
  });
  off("change", "[data-task-time]", async (_e, el) => {
    const key = el.dataset.taskTime;
    const previous = store.get().settings?.autoTaskTimes?.[key];
    try {
      const settings = await apiPut("/api/settings", { autoTaskTimes: { [key]: el.value } });
      store.set({ settings });
      toast.success(`已设置为每天 ${el.value}`);
    } catch (err) {
      el.value = previous || el.value;
      toast.error(errorMessage(err));
    }
  });
  off("click", "[data-run-family-tasks]", async (_e, el) => {
    el.disabled = true;
    try {
      const data = await apiPost("/api/tasks/run", { providers: [store.get().activeProvider] });
      const count = data?.results?.length || 0;
      toast.success(`已执行 ${count} 个账号的任务`);
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      el.disabled = false;
    }
  });
  // 新增：按协议进入表单（对应 上游的两个「添加兼容」按钮）。
  // 必须整体替换草稿（不带 id），否则会残留上一轮的编辑态。
  off("click", "[data-new-channel]", (_e, el) => {
    const kind = el.dataset.newKind === "image" || el.dataset.newKind === "search" ? el.dataset.newKind : "chat";
    store.set({
      channelDraft: {
        id: null,
        name: "",
        baseUrl: "",
        protocol: el.dataset.newChannel || "openai",
        // 生图 / 搜索渠道的 protocol 不参与路由，只用于表单回显
        kind,
        endpoint: "",
        auth: "bearer",
        authHeader: "",
        models: [],
      },
    });
  });
  // 编辑：回填已有配置（密钥以明文只读框展示，落盘仍保持加密）
  off("click", "[data-edit-channel]", (_e, el) => {
    const ch = store.get().customChannels.find((c) => c.id === el.dataset.editChannel);
    if (!ch) return;
    store.set({
      channelDraft: {
        id: ch.id,
        name: ch.name,
        baseUrl: ch.baseUrl,
        protocol: ch.protocol,
        kind: ch.kind || "chat",
        endpoint: ch.endpoint || "",
        auth: ch.auth,
        authHeader: ch.authHeader || "",
        apiKeySet: ch.apiKeySet,
        apiKeyTail: ch.apiKeyTail,
        apiKeys: Array.isArray(ch.apiKeys) ? ch.apiKeys : [],
        models: [...(ch.models || [])],
      },
    });
    container.querySelector("#ch-name")?.scrollIntoView({ behavior: "smooth", block: "center" });
  });
  off("click", "[data-cancel-channel]", () => store.set({ channelDraft: null }));
  // 多密钥：追加一行 / 移除一行（移除只删 DOM 行，保存时按剩余行提交）
  off("click", "[data-add-channel-key]", () => {
    const list = container.querySelector("#ch-keys");
    if (!list) return;
    const row = document.createElement("div");
    row.className = "channel-key-row";
    row.dataset.keyRow = "";
    row.innerHTML = `<input type="password" class="channel-key-input" placeholder="sk-..." autocomplete="off">
      <input type="text" class="channel-key-label" placeholder="备注（可选）" autocomplete="off">
      <button type="button" class="btn btn-sm btn-danger" data-remove-key="" title="移除该密钥">×</button>`;
    list.appendChild(row);
    row.querySelector(".channel-key-input")?.focus();
  });
  off("click", "[data-remove-key]", (_e, el) => {
    el.closest("[data-key-row]")?.remove();
  });
  // 测试单把 key：多 key 渠道最怕不知道哪把失效，所以每行一个测试按钮。
  // 已保存的 key 用尾号定位服务端原值；新输入的直接传明文。
  off("click", "[data-test-key]", async (_e, el) => {
    const row = el.closest("[data-key-row]");
    if (!row) return;
    const draft = store.get().channelDraft || {};
    const kind = container.querySelector("#ch-kind")?.value || draft.kind || "chat";
    if (kind !== "chat") {
      toast.error(kind === "image"
        ? "生图渠道请用 POST /v1/images/generations 实测（测试按钮只适用于对话渠道）"
        : "搜索渠道请用 POST /v1/search 实测（测试按钮只适用于对话渠道）");
      return;
    }
    const baseUrl = container.querySelector("#ch-base")?.value.trim();
    const auth = container.querySelector("#ch-auth")?.value;
    const keepTail = row.dataset.keyKeep || "";
    const typed = row.querySelector(".channel-key-input")?.value.trim() || "";
    if (!keepTail && !typed) {
      toast.error("这行还没有填写 key");
      return;
    }
    if (!baseUrl) {
      toast.error("请先填写 Base URL");
      return;
    }
    const original = el.textContent;
    el.disabled = true;
    el.textContent = "测试中…";
    try {
      const data = await apiPost("/api/custom-channels/test-key", {
        ...(draft.id ? { id: draft.id } : {}),
        baseUrl,
        protocol: draft.protocol || "openai",
        auth,
        // 与该渠道聊天用同一条出网通道，否则「测试通过但聊天连不上」
        relayId: container.querySelector("#ch-relay")?.value || "",
        // 已保存的 key 用尾号精确定位；新输入的传明文
        ...(keepTail ? { apiKeyTail: keepTail } : { apiKey: typed }),
      });
      if (data.ok) {
        toast.success(keepTail ? `••••${keepTail} 可用${data.models ? `（${data.models} 个模型）` : ""}` : "该 key 可用");
        el.textContent = "可用";
      } else {
        toast.error(`测试失败：${data.error || "未知原因"}`);
        el.textContent = "失败";
      }
    } catch (err) {
      toast.error(errorMessage(err));
      el.textContent = "失败";
    } finally {
      el.disabled = false;
      // 3 秒后恢复按钮原文，便于重复测试
      setTimeout(() => { el.textContent = original; }, 3000);
    }
  });
  // 拉取模型：优先用已保存渠道的存储配置（前端拿不到明文 key）
  off("click", "[data-fetch-models]", async (_e, el) => {
    const draft = store.get().channelDraft || {};
    const baseUrl = container.querySelector("#ch-base")?.value.trim();
    const auth = container.querySelector("#ch-auth")?.value;
    const apiKey = collectChannelKeys(container).find((k) => k.apiKey)?.apiKey || "";
    const hint = container.querySelector("#ch-models-hint");
    if (!baseUrl) {
      toast.error("请先填写 Base URL");
      return;
    }
    el.disabled = true;
    if (hint) hint.textContent = "正在从上游拉取模型列表…";
    try {
      const data = await apiPost("/api/custom-channels/models", {
        ...(draft.id ? { id: draft.id } : {}),
        baseUrl,
        protocol: draft.protocol || "openai",
        auth,
        // 与聊天同一条出网通道：被墙的网关只有经中继才能拉到目录
        relayId: container.querySelector("#ch-relay")?.value || "",
        ...(apiKey ? { apiKey } : {}),
      });
      if (data.ok && Array.isArray(data.models)) {
        const input = container.querySelector("#ch-models");
        if (input) input.value = data.models.join(",");
        if (hint) hint.textContent = `已拉取 ${data.models.length} 个模型，可按需增删后保存。`;
        toast.success(`已拉取 ${data.models.length} 个模型`);
      } else {
        const reason = data.error || "上游未返回模型";
        if (hint) hint.textContent = `${reason}。可手动填写模型 id。`;
        toast.error(reason);
      }
    } catch (err) {
      const msg = errorMessage(err);
      if (hint) hint.textContent = `${msg}。可手动填写模型 id。`;
      toast.error(msg);
    } finally {
      el.disabled = false;
    }
  });
  off("click", "[data-create-channel]", async (_e, el) => {
    const draft = store.get().channelDraft;
    const name = container.querySelector("#ch-name")?.value.trim();
    const baseUrl = container.querySelector("#ch-base")?.value.trim();
    const kind = container.querySelector("#ch-kind")?.value || "chat";
    const endpoint = container.querySelector("#ch-endpoint")?.value.trim() || "";
    const auth = container.querySelector("#ch-auth")?.value;
    const authHeader = container.querySelector("#ch-auth-header")?.value.trim() || "";
    const apiKeys = collectChannelKeys(container);
    const models = (container.querySelector("#ch-models")?.value || "").split(",").map((m) => m.trim()).filter(Boolean);
    // 对话渠道必须填模型（路由按 model 命中）；生图 / 搜索渠道可留空，按首个同类渠道兜底
    if (!name || !baseUrl || (kind === "chat" && models.length === 0)) {
      toast.error(kind === "chat"
        ? "请填写渠道名、Base URL 和模型 id（可点「拉取模型」自动获取）"
        : "请填写渠道名与 Base URL");
      return;
    }
    if (auth === "custom" && !authHeader) {
      toast.error("鉴权头选「自定义头名」时必须填写头名，例如 X-Subscription-Token");
      return;
    }
    el.disabled = true;
    try {
      // 出网通道：空值表示不单独绑定（跟随全局默认中继 / 直连）
      const relayId = container.querySelector("#ch-relay")?.value || "";
      const common = { name, baseUrl, kind, endpoint, auth, authHeader, models, relayId };
      if (draft?.id) {
        // 编辑：整组密钥一起提交；保留的行用 keep 标记（前端没有明文）
        await apiPut(`/api/custom-channels/${draft.id}`, {
          ...common, protocol: draft.protocol, apiKeys,
        });
        toast.success("自定义渠道已更新");
      } else {
        const protocol = draft?.protocol || "openai";
        await apiPost("/api/custom-channels", {
          ...common, protocol,
          apiKeys: apiKeys.filter((k) => k.apiKey),
        });
        toast.success("自定义渠道已添加");
      }
      store.set({ channelDraft: null });
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      el.disabled = false;
    }
  });
  off("click", "[data-delete-channel]", async (_e, el) => {
    const ok = await confirmModal({ title: "删除自定义渠道", message: "使用该渠道的客户端会立即失效。", confirmText: "删除", danger: true });
    if (!ok) return;
    try {
      await apiDelete(`/api/custom-channels/${el.dataset.deleteChannel}`);
      toast.success("渠道已删除");
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
  off("click", "[data-usage]", (_e, el) => handleUsage(el.dataset.usage));
  off("click", "[data-run-tasks]", (_e, el) => handleTasks(el.dataset.runTasks));
  off("click", "[data-refresh]", (_e, el) => handleRefresh(el.dataset.refresh));
  off("click", "[data-delete]", (_e, el) => handleDelete(el.dataset.delete));
  // OpenCode Go 套餐选择：保存后立即刷新用量（quota-service 按新档位出标签）。
  // 防重复触发：保存期间禁用本卡其它套餐选择器，完成后恢复并刷新用量。
  off("change", "[data-opencode-plan]", async (_e, el) => {
    const id = el.dataset.opencodePlan;
    const plan = el.value;
    const selectors = [...container.querySelectorAll("[data-opencode-plan]")];
    selectors.forEach((sel) => { if (sel !== el) sel.disabled = true; });
    try {
      await apiPut(`/api/accounts/${id}`, { opencodePlan: plan });
      toast.success(`套餐已切换为 ${OPENCODE_PLAN_OPTIONS.find((opt) => opt.value === plan)?.label || plan}，正在刷新用量…`);
      await handleUsage(id);
    } catch (err) {
      toast.error(errorMessage(err));
      el.value = store.get().accounts.find((a) => a.id === id)?.opencodePlan || "go";
    } finally {
      selectors.forEach((sel) => { sel.disabled = false; });
    }
  });
  // OpenDesign 控制键 / workspaceId：保存后刷新用量（额度走控制台接口）
  off("click", "[data-od-save]", async (_e, el) => {
    const id = el.dataset.odSave;
    const account = store.get().accounts.find((a) => a.id === id);
    const sessionEl = container.querySelector(`[data-od-session="${id}"]`);
    const wsEl = container.querySelector(`[data-od-workspace="${id}"]`);
    const patch = {};
    // 留空表示不修改控制键（避免每次保存都要重填）
    if (sessionEl?.value.trim()) patch.odSession = sessionEl.value.trim();
    // 只有用户真的改了 workspaceId 才提交：否则「只改控制键」的保存会把现值清空
    const nextWs = wsEl?.value.trim() || "";
    if (nextWs !== (account?.odWorkspaceId || "")) patch.odWorkspaceId = nextWs;
    if (Object.keys(patch).length === 0) {
      toast.error("没有需要保存的改动");
      return;
    }
    try {
      await apiPut(`/api/accounts/${id}`, patch);
      toast.success("OpenDesign 控制键已保存，正在刷新用量…");
      await handleUsage(id);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
  off("change", "[data-bind-relay]", async (_e, el) => {
    const id = el.dataset.bindRelay;
    try {
      await apiPut(`/api/accounts/${id}`, { relayId: el.value || null });
      toast.success(el.value ? "已绑定中继" : "已恢复全局中继");
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
  off("change", "[data-bind-ip]", async (_e, el) => {
    const id = el.dataset.bindIp;
    try {
      await apiPut(`/api/accounts/${id}`, { relayIp: el.value.trim() || null });
      toast.success(el.value.trim() ? "已绑定出口 IP" : "已清除出口 IP");
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
  // 出口 IP 下拉（中继已配 IP 池时）—— 与文本框同一语义，只是选项来自池
  off("change", "[data-bind-ip-select]", async (_e, el) => {
    const id = el.dataset.bindIpSelect;
    try {
      await apiPut(`/api/accounts/${id}`, { relayIp: el.value || null });
      toast.success(el.value ? `已绑定出口 ${el.value}` : "已恢复默认出口");
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
}

export async function render(target) {
  container = target;
  unsubscribe = store.subscribe(() => {
    // 登录出网通道选项随中继状态刷新；loginShell 渲染每张登录卡时读取
    setLoginRelayOptions(relayOptions(null));
    if (container) container.innerHTML = view(store.get());
    // task-12：「添加账号」弹层 B 在 #modal-root 里，是 #view 的独立子树，
    // 上面的 container.innerHTML 刷不到它。登录轮询（扫码/设备码/SMS）
    // 靠 store 更新推进状态，不跟着刷新的话用户会看到「二维码不动、状态卡住」。
    rerenderAuthModal();
  });
  setLoginRelayOptions(relayOptions(null));
  bind();
  container.innerHTML = view(store.get());
  refreshHandler = () => refresh();
  document.addEventListener("app:refresh", refreshHandler);
  await refresh();
  setLoginRelayOptions(relayOptions(null));
}

export function destroy() {
  // 远程登录弹窗持有服务器的浏览器会话：离开页面必须收掉轮询，
  // 否则画面会继续拉、窗口会一直挂在服务器上。
  closeRemotePanel({ cancel: true });
  // task-12：离开账号页时把「添加账号」弹层关掉。
  // 弹层 DOM 在 #modal-root（不在 #view 里），切页不会自动清掉它；
  // 而它引用的是本页闭包里的 store，留着就是悬空 UI。
  if (authModal) {
    try { authModal.close(); } catch { /* 弹层可能已被手动关闭 */ }
    authModal = null;
  }
  stopBaiduQr();
  stopHuaweiQr();
  stopBaiduSms();
  stopOfficeAceLogin();
  stopPasteOAuth();
  stopClineDeviceLogin();
  stopAutoclawOauth();
  flowSubs.forEach((sub) => sub.abort());
  flowSubs.clear();
  loginTimers.forEach((timer) => clearTimeout(timer));
  loginTimers.clear();
  loginTabs.clear();
  loginResetTimers.forEach((timer) => clearTimeout(timer));
  loginResetTimers.clear();
  // 断开本页挂载的全部事件监听：#view 是复用 DOM，不在这里解绑就会随每次
  // 进出页面层层叠加，重复触发写请求（重复创建渠道的根因）。
  bindController?.abort();
  bindController = null;
  if (refreshHandler) document.removeEventListener("app:refresh", refreshHandler);
  refreshHandler = null;
  if (unsubscribe) unsubscribe();
  unsubscribe = null;
  container = null;
}
