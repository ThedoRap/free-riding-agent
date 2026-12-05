/**
 * 目标白名单与 IP 拒绝策略（templates/target-policy.js）。
 *
 * 平台无关纯函数：既被本地 probe / 部署适配器复用，也以文本形式
 * 嵌入三平台中继模板（relay-worker-core.js 渲染时内联本文件的判定逻辑）。
 *
 * 白名单硬编码（硬约束 3）：修改白名单必须重新部署中继。
 *
 * ── 2026-11-04：扩到全渠道聊天 ────────────────────────────────
 * 此前白名单只含 CodeBuddy 三内域 + CPA 六家的**登录**端点，导致「账号绑了
 * 中继但聊天仍直连」（26 个专用通道适配器根本不读中继）与「通用路径绑了中继
 * 也会被 400 invalid target」（12 个渠道的聊天域不在表内）两类问题。
 *
 * 本次把 42 个渠道的**聊天与用量**端点一并放行。原则不变：
 *   · 只放固定域名，无通配、无 IP 字面量；
 *   · 一条记录 = 一个明确的上游端点族，注释写清归属渠道；
 *   · 中继侧仍校验 path / 拒 IP 字面量 / 拒 userinfo，白名单只是第一道闸。
 *
 * 注意：放行域名 ≠ 允许任意转发。中继只能转发到这些 host 的 origin，
 * 且 path 必须是绝对路径；目标侧鉴权仍由各渠道自己的凭据完成。
 */

export const ALLOWED_TARGET_HOSTS = [
  // ── CodeBuddy（腾讯）────────────────────────────────────────
  "copilot.tencent.com",
  "www.codebuddy.ai",
  "www.codebuddy.cn",

  // ── CPA 登录/续期出海域（2026-10-27 起：登录可选中继）────────
  // Grok / Muse / Codex / Claude / Kimi / Devin 的 OAuth 端点
  "auth.x.ai",
  "api.x.ai",
  "auth.meta.com",
  "api.meta.ai",
  "auth.openai.com",
  "platform.claude.com",
  "auth.kimi.com",
  "api.devin.ai",

  // ── 聊天与用量：OpenAI / Anthropic 协议族 ───────────────────
  "api.anthropic.com",            // Claude
  "chatgpt.com",                  // Codex（backend-api/codex）
  "api.kimi.com",                 // KimiCode（/coding/v1/messages）
  "agent-gw.kimi.com",            // KimiWork 模型网关
  "api.cline.bot",                // Cline Free / Pass
  "opencode.ai",                  // OpenCode Zen / Go（含免密钥的 /inference 车道）
  // ★ 2026-11-22：Kilo 免费池（免密钥）。漏加时绑中继的部署聊天全 400 invalid target。
  "ai-gateway.kilo.ai",           // Kilo 免费池（模型清单 + 聊天）
  "ollama.com",                   // Ollama Cloud
  "open.bigmodel.cn",             // ZCode BigModel
  "api.z.ai",                     // ZCode Z.AI
  "zcode.z.ai",                   // ZCode 三档（highspeed / off-peak / plan）
  "agent.minimaxi.com",           // MiniMax
  "account.minimax.cn",           // MiniMax OAuth（续期）
  "token-plan-cn.xiaomimimo.com", // MiMo Plan（国内）
  "token-plan-sgp.xiaomimimo.com", // MiMo Plan（新加坡）
  "token-plan-ams.xiaomimimo.com", // MiMo Plan（欧洲）
  // ★ 2026-12-04：MiniMax 套餐限额 ②（token_plan/remains_percent）。
  //   与 ① 的 agent.minimax.cn 不同域，且它是 minimaxi.com 门户域 ——
  //   整站放行会让中继多出大量与用量无关的面，故在 TARGET_PATH_PREFIXES
  //   收紧到 /backend/account/token_plan（见该表注释）。漏加时绑中继的账号
  //   查额度必 400 invalid target，窗口行永远拿不到。
  "www.minimaxi.com",

  // ── 聊天与用量：各渠道自有协议 ──────────────────────────────
  "kuku.baidu.com",               // KukuAI（百度）
  "dumate-svc.baidu.com",         // DuMate（百度）
  "dumate.baidu.com",
  "www.dumate.cn",
  "www.doubao.com",               // 豆包工作模式（聊天 / 额度 / 签到 / 扫码登录同一域名）
  "accounts.doubao.com",          // 豆包 Passport 旧域名（保留：历史抓包可能仍指向它）
  "agent.teleai.com.cn",          // TeleAgent（天翼）
  "www.teleai.com.cn",
  "loomyad.xunfei.cn",            // Loomy（讯飞）
  "xiaohuanxiong.com",            // 小浣熊
  "www.xiaohuanxiong.com",
  // ★ 2026-11-22：LobsterAI（有道）。三份白名单必须同步（见文件头规则）：
  //   漏加时 directFetch 会透明走中继作用域 → 绑了中继的部署聊天全 400 invalid target。
  "lobsterai-server.youdao.com",  // 聊天 / 续期 / 模型 / 余额
  "lobsterai.youdao.com",         // 登录 portal
  "api-overmind.youdao.com",      // 客户端版本号查询
  "autoglm-acceleration-api.zhipuai.cn", // AutoClaw CN（智谱）
  "autoglm-api.autoglm.ai",       // AutoClaw Global
  "phoenix-gw.alibaba.com",       // Accio
  "www.accio.com",
  "www.accio-ai.com",
  "api.commandcode.ai",           // CommandCode
  "commandcode.ai",
  "gateway.qoder.com.cn",         // Qoder CN
  "api1.qoder.sh",                // Qoder Intl（主 + 双备）
  "api2.qoder.sh",
  "api3.qoder.sh",
  "openapi.qoder.com.cn",
  "openapi.qoder.sh",
  "gateway.qwenwork.cn",           // QwenWork（千问办公）
  "qwenwork.cn",
  "trae-api-cn.mchost.guru",      // Trae CN
  "api5-normal.mchost.guru",
  "core-normal.trae.ai",          // Trae Intl
  "grow-normal.trae.ai",
  "icube-normal.trae.ai",
  "api.trae.cn",
  "api.trae.com.cn",
  "www.trae.cn",
  "www.trae.ai",
  "monkeycode-ai.com",            // MonkeyCode CN
  "monkeycode-ai.net",            // MonkeyCode Intl
  "server.codeium.com",           // Devin
  "ai.catpaw.meituan.com",        // CatPaw（美团）
  "muse.ai",                      // MuseWeb

  // ── 华为云（CodeArts / OfficeAce）────────────────────────────
  "snap-access.cn-north-4.myhuaweicloud.com",   // CodeArts 聊天
  "sts.cn-north-4.myhuaweicloud.com",           // OfficeAce / CodeArts 临时凭据
  "opengw.developer.huaweicloud.com",           // CodeArts 福利网关
  "codearts.huaweicloud.com",

  // ── 腾讯云（OrcaTerm）────────────────────────────────────────
  "api.orcaterm.cloud.tencent.com",
  "orcaterm.cloud.tencent.com",
  "lightai.cloud.tencent.com",

  // ── 任务 / 签到 / 用量链路的额外域名 ──────────────────────────
  //
  // 这条链路走的是**登录作用域**（server/services/tasks-service.js:94 →
  // net/login-scope.js 的 loginFetchByRelayId），与聊天不是同一套机制。
  // 因此聊天白名单覆盖到它们并不会自动生效——必须在这里显式列出，
  // 否则「账号绑了中继后点签到/查用量」会 400 invalid target。
  //
  //   workbuddy：签到（/v2/report）、专家市场 JSON、playbook 静态清单
  "www.workbuddy.cn",
  "static.workbuddy.cn",
  "acc-1258344699.cos.accelerate.myqcloud.com",
  //   minimax：网页登录页（MINIMAX_WEB_URL 的默认值）
  "agent.minimax.cn",
  //   cline：WorkOS 设备码端点
  "api.workos.com",
  //   dumate / kuku：百度通行证与 BCE 控制面（扫码登录、预热）
  "passport.baidu.com",
  "bce.baidu.com",
  //   tencent-tst：腾讯云控制台（TST 票据）
  "cloud.tencent.com",
  //   qoder：官网/控制台（用量与套餐查询）
  "qoder.com",
  "qoder.com.cn",
  //   kimiwork：网页域名（REST 续期打的是 www.kimi.com，见 kimiwork.js:386 注释）
  "www.kimi.com",
  "www.kimi.ai",
  //   catx.nocode.cn：用量/额度查询的第三方网关
  "catx.nocode.cn",

  // ── Antigravity（Google Cloud Code Assist）──────────────────
  // 推理走 v1internal（daily 环境），project 发现走 prod；授权页 accounts.google.com
  // 由用户在浏览器里手动完成，不经过网关出网，故不入表。
  "daily-cloudcode-pa.googleapis.com",
  "cloudcode-pa.googleapis.com",
  "oauth2.googleapis.com",              // Antigravity 续期（access_token 一小时一换）
  "antigravity-hub-auto-updater-974169037036.us-central1.run.app", // Hub 版本 manifest

  // ── Amazon Quick（AWS sso-oidc，2026-11-24）─────────────────
  // 登录：POST /client/register 与 POST /token 打在 `oidc.<region>.amazonaws.com`
  //   （参考实现 login.go:403-440 / :456-493）。续期同样打 /token（store.go:947-1023）。
  //   区域由账号 tenant host 推断，Quick 账号分散在多个 AWS 商业区，所以按
  //   AWS 商业区清单逐一列出（白名单无通配，见文件头「只放固定域名」）。
  // 发现 / issuer 两域由**用户浏览器**访问（网关只把它们拼进链接与注册体），
  //   列入的理由与 Antigravity 的 oauth2.googleapis.com 相同：
  //   「登录作用域内的请求一旦解析到它们也能被选中继放行」。
  "quick.aws.com",                       // 发现入口（qwSurface）
  "identitycenter.amazonaws.com",        // Identity Center issuer
  // ★ 已知限制：Quick 的**聊天与额度**打的是每账号自己的 tenant host
  //   （`<cell>.dp.appintegrations.<region>.prod.plato.ai.aws.dev`，cell 随机）。
  //   白名单不许通配，无法穷举 → 绑 HTTP 中继时额度查询会被中继 400；
  //   聊天走 SOCKS5（不经本白名单）。前端 notice 已如实说明这一限制。
  "oidc.us-east-1.amazonaws.com",
  "oidc.us-east-2.amazonaws.com",
  "oidc.us-west-1.amazonaws.com",
  "oidc.us-west-2.amazonaws.com",
  "oidc.af-south-1.amazonaws.com",
  "oidc.ap-east-1.amazonaws.com",
  "oidc.ap-south-1.amazonaws.com",
  "oidc.ap-south-2.amazonaws.com",
  "oidc.ap-northeast-1.amazonaws.com",
  "oidc.ap-northeast-2.amazonaws.com",
  "oidc.ap-northeast-3.amazonaws.com",
  "oidc.ap-southeast-1.amazonaws.com",
  "oidc.ap-southeast-2.amazonaws.com",
  "oidc.ap-southeast-3.amazonaws.com",
  "oidc.ap-southeast-4.amazonaws.com",
  "oidc.ca-central-1.amazonaws.com",
  "oidc.ca-west-1.amazonaws.com",
  "oidc.eu-central-1.amazonaws.com",
  "oidc.eu-central-2.amazonaws.com",
  "oidc.eu-west-1.amazonaws.com",
  "oidc.eu-west-2.amazonaws.com",
  "oidc.eu-west-3.amazonaws.com",
  "oidc.eu-south-1.amazonaws.com",
  "oidc.eu-south-2.amazonaws.com",
  "oidc.eu-north-1.amazonaws.com",
  "oidc.me-south-1.amazonaws.com",
  "oidc.me-central-1.amazonaws.com",
  "oidc.sa-east-1.amazonaws.com",
  "oidc.il-central-1.amazonaws.com",
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）。平台域（登录握手的 init/poll、
  //   Passport 会话刷新、Dashboard 额度/活动 RPC）与推理域（批 B 的模型目录/对话）。
  //   两个平台域是门户大类域，path 在 TARGET_PATH_PREFIXES 收紧到
  //   /api/stdhttp/v1/cli-login/、/passport/、/api/step.openapi.devcenter.Dashboard/。
  "platform.stepfun.com",
  "platform.stepfun.ai",
  "api.stepfun.com",
  "api.stepfun.ai",
];

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * 高危域名的 **path 前缀约束**。
 *
 * ── 为什么仅靠 host 白名单不够（2026-11-04 审计 P1）─────────────
 * 中继只校验 host，不校验 path。于是「持有 relay token 的人」可以把中继
 * 当作这些域名上**任意路径**的代理。对多数 AI 上游无害（它们只有 API 路径），
 * 但下列域名上存在与聊天无关的敏感面：
 *
 *   · oauth2.googleapis.com  —— Google 全局 token 端点。可被用来借你的出口 IP
 *     做 token 交换/爆破，把中继 IP 拖进 Google 风控名单，反噬你自己的账号。
 *   · chatgpt.com            —— 除 backend-api/codex 外还有 web 会话/设置接口。
 *   · muse.ai / www.trae.cn  —— 整站账号 API（配额、订阅、资料）。
 *
 * 这里对它们收紧到「只放行聊天/续期真正用到的路径前缀」。未列出的域名
 * 维持「整站放行」，因为它们的域名本身就是专用 API。
 *
 * ⚠️ 与白名单同样在部署期固化：改动需重新部署中继。
 */
export const TARGET_PATH_PREFIXES = {
  "oauth2.googleapis.com": ["/token"],
  "chatgpt.com": ["/backend-api/codex"],
  "muse.ai": ["/api/hatch", "/api/session"],
  "www.trae.cn": ["/authorization"],
  // Trae 的 ugHost/oauthHost 承载三类调用，三类都要放，否则绑中继后对应功能 400：
  //   /api/agent/v3/llm_utils_chat —— 聊天代理（trae.js:561）
  //   /trae/api/v1|v2/pay/...      —— 套餐/企业用量（trae.js:96-97）
  //   /api/v1/oauth2/token         —— OAuth 续期（oauthHost，trae.js:602/643）
  "api.trae.cn": ["/api/agent", "/trae/api", "/api/v1/oauth2"],
  "api.trae.com.cn": ["/api/agent", "/trae/api", "/api/v1/oauth2"],
  // www.minimaxi.com —— MiniMax 门户站（账号/订阅/支付面），中继只需要
  // 套餐限额查询这一个前缀（quota-service 的 MINIMAX_REMAINS_URL）。
  "www.minimaxi.com": ["/backend/account/token_plan"],
  // ★ 2026-12-04：StepCode 平台域是门户大类域（登录页、账号中心与开放平台同域），
  //   只放行本渠道真正用到的三个端点族（取证报告 §2.3 / §2.5 / §3.4）。
  //   推理域 api.stepfun.* 只放行 StepPlan 模型族、排队协议与模型详情，
  //   不整站开放（同域还有 /v1/chat 等非本渠道面）。
  "platform.stepfun.com": ["/api/stdhttp/v1/cli-login", "/passport", "/api/step.openapi.devcenter.Dashboard"],
  "platform.stepfun.ai": ["/api/stdhttp/v1/cli-login", "/passport", "/api/step.openapi.devcenter.Dashboard"],
  "api.stepfun.com": ["/step_plan", "/stepcode/v1/queue", "/v1/models"],
  "api.stepfun.ai": ["/step_plan", "/stepcode/v1/queue", "/v1/models"],
};

/**
 * 该 host 是否允许该 path。未配置前缀约束的 host 放行任意绝对路径。
 * path 必须以 / 开头且不带 // 或 \ 前缀（另由 validateRelayPath 保证）。
 */
export function validateTargetPath(hostname, relayPath) {
  const prefixes = TARGET_PATH_PREFIXES[hostname];
  if (!prefixes) return true;
  return prefixes.some((prefix) => relayPath === prefix || relayPath.startsWith(`${prefix}/`) || relayPath.startsWith(`${prefix}?`));
}

/**
 * 校验中继目标（§4.1 第 3 条）。返回 { ok, reason }。
 * 拒绝：非 http/https、白名单外主机、IP 字面量、userinfo（user:pass@）形式。
 */
export function validateRelayTarget(target) {
  if (typeof target !== "string" || target.length === 0) {
    return { ok: false, reason: "missing x-relay-target" };
  }
  let url;
  try {
    url = new URL(target);
  } catch {
    return { ok: false, reason: "invalid target" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "invalid target" };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "invalid target" };
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  // 纵深防御：白名单均为域名，IP 字面量（IPv4/IPv6）一律拒绝
  if (IPV4_RE.test(hostname) || hostname.includes(":")) {
    return { ok: false, reason: "invalid target" };
  }
  if (!ALLOWED_TARGET_HOSTS.includes(hostname)) {
    return { ok: false, reason: "invalid target" };
  }
  return { ok: true, reason: null };
}

/**
 * 校验 x-relay-path：必须以 / 开头，拒绝 // 开头（协议相对 URL）与 \ 绕过。
 * hostname 可选：给了就同时套用高危域的 path 前缀约束。
 */
export function validateRelayPath(relayPath, hostname = null) {
  if (typeof relayPath !== "string" || !relayPath.startsWith("/")) return false;
  if (relayPath.startsWith("//")) return false;
  if (relayPath.startsWith("\\")) return false;
  if (hostname && !validateTargetPath(hostname, relayPath)) return false;
  return true;
}
