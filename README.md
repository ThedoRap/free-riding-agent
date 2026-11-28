# 白嫖 Agent 网关（Freeload Agent Gateway）

把多个 AI 订阅客户端与免费池的**可用额度**聚合成一套统一的 OpenAI / Anthropic 兼容 API。

单进程 Node.js 服务（≥ 18），轻量运行时（无重型 Web 框架，管理台零构建原生 ES 模块），同端口同时承载 Web 管理台、`/api/*`（控制面）与 `/v1/*`（数据面）。

- **规模**：47 个前端渠道目录条目（含自定义渠道）/ 49 个后端注册 provider / 48 张模型表（`models/catalog/` 44 个文件）/ 37 个支持实时拉取上游模型 / 23 个自动任务 / 443 个源码脚本约 **13.6 万行** JS，全部通过协议逆向实现。
- **扩展阅读**：日常启动、登录、分组、额度与 API 调用见 [使用指南](./USAGE.md)；更多设计文档见 [docs/](./docs/)。

## 目录

- [技术方向](#技术方向)
- [架构](#架构)
- [支持的渠道](#支持的渠道)
- [网关能力](#网关能力)
- [快速开始](#快速开始)
- [协议与模型](#协议与模型)
- [管理台](#管理台)
- [部署](#部署)
- [中继](#中继)
- [自动任务](#自动任务)
- [调用记录](#调用记录)
- [CLI & 环境变量](#cli)
- [本地数据与安全](#本地数据与安全)
- [项目结构 & 测试](#项目结构)
- [已知限制](#已知限制)

## 技术方向

这个项目的核心难点不是「转发 HTTP」，而是**把各家客户端私有的登录态、长连接会话与工具协议还原成可编程接口**。三件事贯穿全仓：

**① 凭据获取（登录态逆向）**

这 47 个渠道目录条目（含自定义渠道）的登录方式涵盖九类：

| 形态 | 渠道 | 关键实现 |
|---|---|---|
| 手机验证码 | AutoClaw, KimiWork, Loomy, DuMate, KukuAI | 纯 HTTP：手机号加密 + 会话（`lt`/`reqid`/`msgid`）+ 提交；KimiWork 可选用服务端浏览器过易盾滑块 |
| 扫码 | CodeArts, OfficeAce, OrcaTerm, KimiWork, DuMate, KukuAI | 取 `qrcode` → 轮询 `status`（华为云还会校验发起 IP） |
| 设备码 | Grok, Muse, KimiCode, Cline | OAuth Device Flow，轮询换 token；KimiCode 还需桌面端身份头 |
| OAuth 粘贴回调 | Codex, Claude, Devin, AntiGravity, Accio, LobsterAI, Amazon Quick | 浏览器授权后把整条回调链接或授权码粘回面板（`127.0.0.1` 打不开是正常的）；Amazon Quick 支持三段式 PKCE 发现与回调 |
| 网页授权 + 本机回调 | Trae, Qoder, 小浣熊, TeleAgent, ZCode | 构造授权 URL → 本机端口接 code → 换 ticket/JWT |
| 纯 HTTP 协议 | DuMate, KukuAI, CodeArts, OfficeAce, OrcaTerm, MonkeyCode, Cline, Accio, AntiGravity | 直接调公开登录接口，不起浏览器：百度通行证 / 华为云 authui / 腾讯云 auth-api / WorkOS 设备码 / 阿里 ICBU / Google OAuth |
| 受控浏览器（兜底） | DuMate, KukuAI, MonkeyCode, KimiWork, MiniMax | 仅在上面 HTTP 链路被风控挡住时用：Xvfb + CDP 画面转发，人工在弹窗里操作 |
| Cookie / 隧道会话 | Capy, Doubao Work | Capy 粘贴 Clerk `__client` 后自动注册设备并建纯文本 WS 设备隧道；豆包工作模式粘贴 Cookie |
| 免密钥 / Key 导入 | Kilo Free, OpenCode Zen Free, OpenDesign, CodeBuddy, Ollama 等 | 免密钥免费池零账号启动即用；其余渠道支持 Key / Token 直接导入 |

登录态落地后加密存储（`store/`，AES-256-GCM + scrypt 派生密钥），
`accounts/refresh.js` 按渠道能力自动续期：
23 个渠道有原生 refresh 端点，3 个只能重登（`loomy` / `monkeycode` / `monkeycode-intl`），
`orcaterm` 靠 JWT 解码判断过期时间。

**② 协议适配（请求/响应改写）**

上游协议五花八门，网关把它们统一成 OpenAI + Anthropic 双协议：

- `protocol/` — 双协议互转（OpenAI ↔ Anthropic，含 `tool_calls` / `thinking` / cache 字段映射）
- `gateway/<渠道>.js` — 每个渠道一份适配器：请求体整形、SSE/WS 帧解析、usage 归一
- 非标形态举例：Trae 的 SOLO 自定义 SSE、Devin 的 Connect-RPC protobuf、
  Qoder 的 COSY 签名、CodeBuddy 的 `X-Conversation-*` 身份头、
  MonkeyCode 的 WebSocket 任务流、Command Code 的 NDJSON、
  CatPaw 的 nocode 两段式 + history 轮询、
  Capy 的 agent 子线程协议 + 设备/实时双 WS 隧道 + `capy2api.tools.v1` 文本工具协议、
  Amazon Quick 的 AWS EventStream 二进制帧 WebSocket

**③ 可用性调度（选号与容错）**
`gateway/upstream.js` 是数据面核心（3000+ 行）：

- **选号**：按额度到期紧迫度 + 粘性（会话/模型/provider 三重锁定）挑账号
- **容错**：401 自愈（续期后原地重试）、402/429 分型冷却、5xx 退避、400 参数修复重试
- **冷却**：按渠道语义分流（日额度 → 冷却到该号自己的重置时刻；短时限流 → retry-after）
- **出网统一作用域**：通过 `net/login-scope.js`、`net/relay-scope.js` 与 `directFetchStrict` 严格隔离登录、推理、OAuth 续期三条路径（OAuth refresh 永远直连）

## 架构

```mermaid
flowchart TB
    subgraph clients["客户端"]
        C1["OpenAI SDK<br/>/v1/chat/completions"]
        C2["Claude Code<br/>/v1/messages"]
        C3["任意 HTTP client"]
    end

    subgraph gw["网关进程（单 Node 进程）"]
        direction TB
        AUTH["鉴权<br/>server/guard.js<br/>API Key / 面板 Cookie"]
        ROUTE["路由分发<br/>http-server → inbound-server / messages-server"]

        subgraph proto["协议层 protocol/"]
            P1["OpenAI ↔ Anthropic<br/>tool_calls / thinking / cache"]
            P2["Responses 桥<br/>chat ↔ responses"]
        end

        subgraph core["数据面 gateway/upstream.js"]
            direction LR
            SEL["① 选号<br/>selectAccountByUrgency<br/>sticky · round_robin · weighted"]
            STK["② 粘性<br/>sessions + sticky<br/>账号 / 模型 / provider 三重锁定"]
            CALL["③ 上游调用<br/>每渠道一个适配器"]
            ERR["④ 容错<br/>401 自愈 · 402/429 分型冷却<br/>5xx 退避 · 400 参数修复"]
            SEL --> STK --> CALL
            CALL -.失败.-> ERR
            ERR -.换号重试.-> SEL
        end

        subgraph store["存储 store/"]
            S1["AES-256-GCM + scrypt<br/>账号 / Key / 分组"]
            S2["JSONL 日志<br/>request-log / task-log"]
        end
    end

    subgraph net["出站 net/ + relays/"]
        N1["直连<br/>direct-fetch"]
        N2["中继<br/>Cloudflare / Vercel / Deno / VPS"]
        N3["SOCKS / mihomo<br/>出口 IP 池"]
    end

    subgraph up["上游 47 个渠道条目（前端目录口径）"]
        direction LR
        U1["OpenAI 兼容<br/>CodeBuddy · Loomy · OpenCode<br/>AutoClaw · Cline · DuMate …"]
        U2["Anthropic 兼容<br/>Claude · ZCode · MiniMax<br/>KimiCode · KimiWork"]
        U3["自有协议<br/>Trae SOLO SSE · Qoder COSY<br/>Devin Connect-RPC · Command Code NDJSON<br/>MonkeyCode WebSocket · Accio ADK"]
    end

    C1 --> AUTH
    C2 --> AUTH
    C3 --> AUTH
    AUTH --> ROUTE
    ROUTE --> proto
    proto --> core
    core --> net
    net --> up
    core --> store

    style gw fill:#e8f4f8,stroke:#2b6cb0
    style core fill:#fff4e6,stroke:#c05621
    style up fill:#f0fff4,stroke:#2f855a
    style net fill:#faf5ff,stroke:#6b46c1
```

**请求流转**：鉴权 → 协议归一 → 选号（粘性优先）→ 上游适配器 → 出站（直连/中继/代理）→ SSE 回流。
失败时按状态码分型处理：401 先续期原地重试，402/429 按渠道语义冷却（日额度到该号自己的重置点），
5xx 退避换号，400 确定性失败不进全局冷却。


## 支持的渠道

47 个渠道目录条目（`web/js/data/channels.js`，含自定义渠道；后端 `PROVIDERS` 注册 49 项，多出 3 个 ZCode 档位 key、少 1 个 custom），全部支持聊天。下面按**登录方式**分组——这是逆向工作量的分布所在。

### 一、手机短信验证码

| 渠道 | 登录链路 | 协议 |
|---|---|---|
| **AutoClaw CN / Global** | `sms/send` → `sms/verify`（RSA 加密手机号 + 设备 id） | OpenAI 兼容 `/autoclaw-proxy/.../v1/chat/completions` |
| **KimiWork** | `auth.kimi.com` 短信 → `CreateModelAPIKey` 换 coding apiKey | Anthropic `/coding/v1/messages` |
| **Loomy** | 讯飞短信（`msgid` 会话）→ session；也支持微信扫码 / 密码 | OpenAI 兼容 |
| **DuMate** | 百度通行证短信（含图形验证码 + 关联账号选择 400704） | OpenAI 兼容云端网关 |
| **KukuAI** | 百度通行证短信（与 DuMate 共用登录模块） | 自有协议 `kuku-engine` |

KimiWork 的短信链路额外支持「服务端浏览器辅助」——在 Xvfb 里的真 Chromium 中人工过易盾滑块。

### 二、扫码登录

| 渠道 | 登录链路 | 协议 |
|---|---|---|
| **CodeArts（华为云）** | `authui/qrcode` + `qrcode/status` 轮询（`client_key`，校验发起 IP） | 自有协议 |
| **OfficeAce（华为云果办）** | 同上，与 CodeArts 共用 `gateway/huawei-login.js` | V11-HMAC-SHA256 签名 |
| **OrcaTerm（腾讯云）** | 腾讯云 `/connect/qrcode/*` 轮询；也支持短信 / 邮箱密码 / 微信 / 企业微信 | Bearer |
| **KimiWork** | 服务端取二维码 PNG + 轮询（与 Loomy 同款） | 同上 |
| **DuMate / KukuAI** | 百度扫码（`/api/accounts/baidu/qr` 直透上游 PNG） | 同上 |

### 三、设备码（OAuth Device Flow）

| 渠道 | 说明 | 协议 |
|---|---|---|
| **Grok（xAI）** | Grok CLI 订阅设备码 → Responses | Responses API |
| **Muse（Meta）** | 设备码 → 换长期 API key（DCA token 留作续期） | Responses API |
| **KimiCode** | 设备码 + 桌面端身份头（`kimi-code-desktop/1.2.0`、`X-Msh-Platform`） | Anthropic `/coding/v1/messages`，beta/Response 分路 |
| **Cline Free / Pass** | 设备码轮询 → `workos:` accessToken | OpenAI 兼容 `/api/v1/chat/completions` |

### 四、OAuth 授权 + 回调粘贴

| 渠道 | 说明 | 协议 |
|---|---|---|
| **Codex（ChatGPT）** | Sign in with ChatGPT，回调整段粘贴；SIWC 刷新依赖回调里的 `client_id` | Responses API |
| **Claude（Claude Code）** | Claude Code OAuth → Anthropic 原生 | Anthropic `/v1/messages` |
| **Devin** | headless 授权码 | Connect-RPC protobuf（`gateway/devin-wire.js` 手写编解码） |
| **AntiGravity（Google）** | 授权 + project 发现（固定 `prod`） | 自有协议 |
| **Accio 国际版 / 国内版** | 授权码 + 回调 | 自有协议（含 `thoughtSignature` 往返） |

### 五、网页授权 + 本机回调

| 渠道 | 说明 | 协议 |
|---|---|---|
| **Trae Work 国内版 / 国际版** | 授权页 → `127.0.0.1:18080/authorize` 回调 → ExchangeToken | SOLO 自定义 SSE → OpenAI SSE |
| **Qoder 国内版 / 国际版** | 授权流程 + PAT 导入 | COSY 签名，`/algo/api/v2` |
| **小浣熊（商汤）** | 网页授权码 → 回调换 token | OpenAI 兼容 |
| **TeleAgent（天翼 AI）** | 天翼网页授权（`cowork/auth` + UPMS OAuth）→ JWT | OpenAI 兼容 |
| **ZCode（5 个档位）** | 官方 CLI 轮询登录 | Anthropic 兼容 |

ZCode 的 5 个档位是独立渠道（不是同一渠道的模型）：
`zcode-zai`（API Key）、`zcode-bigmodel`（智谱）、`zcode-start-plan`（免费套餐）、
`zcode-highspeed`（加速卡）、`zcode-offpeak`（闲时套餐）——各自不同 baseUrl 与鉴权头。

### 六、纯 HTTP 协议登录（主路径，不起浏览器）

下面这些渠道**全部是纯 HTTP**，只靠公开接口就能登完，不需要 Chromium 进程：

| 渠道 | 登录链路 | 协议 |
|---|---|---|
| **DuMate / KukuAI** | 百度通行证（`gateway/baidu-login.js`）：`getqrcode` 取码 → `channel/unicast` 长轮询等扫码 → `v3/login` 换 Cookie；也支持短信（含图形验证码 + 400704 关联账号选择） | OpenAI 兼容 |
| **CodeArts / OfficeAce** | 华为云 `authui/qrcode` + `qrcode/status`（`gateway/huawei-login.js`）；`status` 会校验发起 IP 与扫码时一致 | 自有协议 / V11-HMAC-SHA256 |
| **OrcaTerm** | 腾讯云 `auth-api`（`gateway/tencent-login.js`）：`?t=<ms>&payload=<JSON>` + JSON body；扫码 / 短信 / 邮箱密码 / 微信 / 企业微信五路 | Bearer |
| **MonkeyCode 国内 / 国际** | 邮箱密码（`gateway/monkeycode-login.js`），含 `@cap.js` 工作量证明（SHA-256 前缀匹配，算力题不是识图题） | WebSocket 任务流 |
| **OfficeAce** | `gateway/officeace-login.js`，走华为云 IM 登录接口 | V11-HMAC-SHA256 |
| **Cline** | WorkOS AuthKit 的 RFC 8628 设备码（`gateway/cline-login.js`） | OpenAI 兼容 |
| **Accio 国际 / 国内** | 阿里 ICBU 授权码（`gateway/accio.js`），登录站 `www.accio.com` / `www.accio-ai.com` | 自有协议（ADK 帧） |
| **AntiGravity** | Google OAuth 2.0 授权链（`gateway/antigravity.js`），`accounts.google.com/o/oauth2/v2/auth` → refresh_token | 自有协议 |
| **MuseWeb** | 邮箱 OTP（`otp/send` + `otp/verify`），或粘贴网页 Cookie | 网页端协议 |

### 七、受控浏览器（兜底）

当 HTTP 链路被风控挡住、或用户已有登录态想直接抓 Cookie 时使用：
服务器上跑 headful Chromium（Xvfb + CDP `Page.captureScreenshot` 推画面、`Input.dispatch*` 回传操作），
画面实时同步到面板弹窗，可直接点击与输入中文。

| 渠道 | 说明 |
|---|---|
| **DuMate / KukuAI / MonkeyCode** | `gateway/remote-login.js` 的 `PROFILES`；登录后按 `cookieRequire` 校验（如 DuMate 需 `BDUSS` + `bce-long-term-sessionid`） |
| **KimiWork** | 短信登录时人工过易盾滑块（`gateway/kimiwork-login.js`）——滑块是行为验证，HTTP 绕不过 |
| **MiniMax** | 受控 Edge/Chrome 读 `localStorage._token`；也支持设备码 |

这些渠道的**主路径都是上面第六类的纯 HTTP**，浏览器只是备选。

### 八、API Key / Token 直接导入

| 渠道 | 说明 | 协议 |
|---|---|---|
| **CodeBuddy CN / International** | 浏览器 OAuth 或粘贴 token；每请求带 `X-Conversation-*` 会话身份头 | OpenAI 兼容 `copilot.tencent.com` |
| **OpenCode Zen / Go** | 按量计费与订阅制两条 Key 通道 | OpenAI 兼容 + Anthropic 兼容双路 |
| **Ollama Cloud** | API Key | OpenAI 兼容，`/api/balance` 查额度 |
| **MonkeyCode 国内 / 国际** | 邮箱密码登录（含 `@cap.js` 工作量证明） | WebSocket 任务流 → ACP 事件翻 OpenAI chunk |
| **Command Code** | API Key | NDJSON 流 |
| **CatPaw（美团妙手）** | Passport OAuth 或粘贴 token | nocode 两段式 + history 轮询转 SSE |
| **LobsterAI（有道龙虾）** | Portal 网页登录 + 粘贴本机回调链接 | `/api/proxy/v1/chat/completions` 裸 SSE + 每日签到 |
| **Capy（capy.ai）** | 粘贴 Clerk `__client`（支持先选中继再完成登录）；自动注册设备 + 纯文本设备隧道 + 自举模板线程 | thread 子线程协议 + 实时 WS（25s ping / 40s JWT 续票）+ `capy2api.tools.v1`（3 个零消耗一方模型：`deepseek-v4.1-flash-ads`、`glm-5.3-flash-ads`、`particle/particle-1`） |
| **Amazon Quick（AWS AIDP）** | 三段式粘贴 PKCE 授权（发现 → 授权 → 回调）或导入凭证 | AWS EventStream 二进制帧 WebSocket 转 OpenAI / Anthropic |
| **Doubao Work（豆包工作模式）** | 粘贴网页 Cookie | `brief_list` 实时模型目录 + SSE 聊天 + 每日签到/权益领取 |
| **Kilo Free / OpenCode Zen Free** | 免密钥免费池：无账号、无 Key，启动自动就绪占位账号 | OpenAI 兼容公共免费池（实时刷新目录） |
| **OpenDesign（Cloud）** | 控制台 API Key（`sk-amr-…`）+ 控制台 Cookie/`vela_ctrl_` 查额度 | `https://amr-link.open-design.ai/v1`（OpenAI 兼容，含官网倍率抓取） |
| **任意自定义渠道** | 填 Base URL + 多把 Key + 可选中继 + 鉴权头（支持 `custom` 自定义头名） | OpenAI / Anthropic 兼容 + 生图 + 搜索透传 |

### 各渠道能力矩阵

| 能力 | 渠道 |
|---|---|
| **自动续期**（23 个） | minimax, xiaohuanxiong, cline-free/pass, autoclaw-cn/global, trae/trae-intl, qoder-cn/intl, accio/accio-cn, codearts, antigravity, orcaterm, codex, claude, grok, kimicode, muse, kimiwork, officeace, museweb |
| **重登续期**（3 个） | loomy, monkeycode, monkeycode-intl（无可用的 refresh 端点，只能重新登录） |
| **签到/自动任务**（23 项） | autoclaw-cn/global, catpaw, codearts, codebuddy-cn/intl, doubao-work, dumate, kuku, lobsterai, loomy, minimax, officeace, qoder-cn/intl, teleagent, trae, xiaohuanxiong, zcode 全 5 档（含 CodeBuddy CN 成长/猫猫旅行/开盒与小浣熊桌面奖励） |
| **额度查询** | codebuddy, catpaw, loomy, trae, opencode, qoder, opendesign, ollama 等内置用量接口，以及 Capy 设备在线/模型状态摘要 |
| **免密钥免费池** | `kilo-free`, `opencode-zen-free`（无需账号与凭据，自动接入目录与选号池） |


## 网关能力

- **OpenAI + Anthropic 双协议**：`/v1/chat/completions`、`/v1/messages`、`/v1/messages/count_tokens`、`/v1/models`、`/v1/images/generations`、`/v1/images/edits`、`/v1/search`，均支持 SSE 流式；HTTP 服务放开长思考连接超时（`requestTimeout = 0`，单回合支持 30 分钟内持续思考生成）并支持客户端断开联动中止上游
- **只允许手动跨渠道聚合**：多渠道同名模型不自动合并；在「模型分组」里手动添加成员后才可跨渠道调用
- **手动模型分组**：把不同渠道的不同模型 id 汇聚成分组名（对外直接用分组名）；支持成员顺序、权重（1–100）、
  `sticky` / `round_robin` / `weighted` 三种策略、到期优先（WorkBuddy 奖励包/限免池）、以及逐渠道测试
- **多 API Key**：每个 Key 可单独限制可用模型（`/v1/models` 与调用均隔离校验）
- **面板登录**：用户名 + 密码（scrypt 哈希 + 签名会话 Cookie + 登录 IP 限速）
- **中继与代理**：Cloudflare / Vercel / Deno、自定义 URL、VPS SSH 自动安装、出口 IP 池、SOCKS5 / Clash（mihomo 订阅托管）、账号级中继与「登录出网通道」绑定
- **调用记录**：按天分片 JSONL 元数据日志 + 用量/热力图汇总 + 行点击详情弹窗
- **控制台日志**：任务执行记录、定时计划与开关配置、进程内实时系统日志（SSE）
- **自动任务**：23 项自动任务（签到 / 补偿 / 套餐领取 / 积分 / 成长任务 / 开盒 / 权益领取）；CodeBuddy 猫猫旅行按每个账号的上游到家时间自动领取与再派出
- **浅色 / 深色主题**：默认浅色，`Ctrl+K` 全局快捷跳转，桌面宽屏自适应 + 移动端底部抽屉弹窗

核心运行时依赖：`ws`、`ssh2`、`qrcode`、`playwright-core`、`puppeteer-core`（见 [package.json](./package.json)，浏览器能力按需动态加载）；Node.js >= 18，单进程同时提供管理台、`/api/*` 与 `/v1/*`。

---

## 快速开始

```bash
git clone <repo-url> free-riding-agent
cd free-riding-agent
npm install
node bin/cli.js serve --port 8787
```

打开管理台：

```
http://127.0.0.1:8787/
```

`/v1/*` 默认没有配置 API Key 时返回 `503 gateway_unconfigured`。在「设置」页或环境变量里配置：

```bash
export GATEWAY_API_KEY="your-key-at-least-16-chars"
```

### 添加账号

- **CodeBuddy**：账号页 → CodeBuddy → CN / International → 浏览器登录或手动导入 token。
- **Loomy**：账号页 → Loomy → 短信验证码 / 微信扫码 / 密码登录，登录后自动入池；也可粘贴 32 位 session。已内置官方客户端签名常量，通常无需配置；需要覆盖时可用 `LOOMY_AK_ID` / `LOOMY_AK_SECRET` 或设置页自定义。
- **MiniMax**：账号页 → MiniMax → 官方设备码登录，或「网页登录」打开受控 Edge/Chrome 读取网页 `_token`，也可粘贴 access_token。
- **ZCode**：账号页 → ZCode → 登录 Z.AI / BigModel（官方 CLI 轮询登录），或粘贴 API Key。
- **小浣熊**：账号页 → 小浣熊 → 发起登录，网关在本机监听回调并自动收取授权码；也可直接粘贴 access_token。
- **Trae Work (SOLO)**：账号页 → Trae Work → 生成登录链接，登录后复制 `http://127.0.0.1:18080/authorize?...` 回调链接完成换取。
- **DuMate / KukuAI / CodeArts / OfficeAce / OrcaTerm / MonkeyCode / Cline / Accio / AntiGravity**：账号页 → 对应渠道 → 选登录方式。**这些渠道默认走纯 HTTP**，不起浏览器：
  - **DuMate / KukuAI**：百度通行证 → 扫码，或手机号 + 短信验证码（含图形验证码；多账号时会让选关联账号）。
  - **CodeArts / OfficeAce**：华为云扫码（用华为云 App 或微信扫）。
  - **OrcaTerm**：腾讯云扫码 / 短信 / 邮箱密码 / 微信 / 企业微信。
  - **MonkeyCode**：邮箱 + 密码（内置 `@cap.js` 工作量证明求解）。
  - **Cline**：设备码。
  - **Accio / AntiGravity**：授权码 / Google OAuth 回调粘贴。
  - 若 HTTP 路径被风控挡住，可退回「打开登录窗口」（受控浏览器兜底），或直接粘贴 Cookie/token。
- **TeleAgent**：账号页 → TeleAgent → 发起登录，浏览器授权后本机回调自动换 JWT；需要服务端配置 `TELEAGENT_UPSTREAM_KEY`（或 `TELEAGENT_TOKEN`），也可手动粘贴 JWT。
- **AutoClaw**：账号页 → AutoClaw → CN 用手机号 + 短信验证码登录；Global 选择 Global 通道，粘贴 accessToken（可选 refresh_token / device_id）。
- **Cline**：账号页 → Cline → 选择 Free / Pass → 粘贴 `workos:` 开头的 accessToken（可填 refresh_token 自动续期）。
- **Qoder**：账号页 → Qoder → 选择国内版/国际版 → 设备授权登录，或导入 `pt-` PAT。
- **OpenCode**：账号页 → OpenCode → 选择 Zen（按量）或 Go（订阅）→ 粘贴 opencode.ai/auth 获取的 API Key。
- **Ollama**：账号页 → Ollama → 粘贴 `ollama.com/settings/keys` 创建的 Cloud API Key；模型可从 `/api/tags` 刷新，套餐页通过 `/api/balance` 查询真实额度。
- **CPA 五渠道**（Codex / Claude / Grok / Muse / Devin）：账号页 → 对应渠道 →
  - **Codex / Claude**：「发起登录」→ 本机浏览器完成授权（浏览器跳到 127.0.0.1 打不开是正常的）→ 把地址栏整条链接粘回「完成登录」。Codex 回调里的 `client_id` 会一并保存（续期必需）。
  - **Grok / Muse**：「发起设备码登录」→ 任意设备打开授权页输入设备码；轮询在服务端执行，浏览器切走也不会中断。Muse 登录后自动换取长期 API key。
  - **Devin**：「发起登录」→ 登录页直接显示授权码 → 粘回面板。session token 长效，无 refresh。
  - 五个渠道都支持直接粘贴 token 兜底导入。
- **KimiCode**：设备码登录（独立实现，不走 CPA）。桌面端身份头已内置，无需配置。
- **CatPaw / MiniMax**：设备码 / Passport 授权登录，或手动粘贴 token；MiniMax 还支持受控浏览器网页登录。
- **KimiWork**：账号页 → KimiWork → 手机号 + 短信验证码（可选「浏览器辅助」在窗口内过易盾滑块），或扫码登录；也可粘贴 cookie。
- **MuseWeb**：账号页 → MuseWeb → 填邮箱收 OTP 验证码，或粘贴 `muse.ai` 网页 Cookie。
- **Command Code**：账号页 → Command Code → 粘贴 API Key。
- **Capy（capy.ai）**：账号页 → Capy → 若部署在受限地区，先在弹窗顶部「登录出网通道」选中美国等境外中继 → 打开 `capy.ai/sign-in` 登录后，按 `F12 → Application → Cookies` 复制 `__client` 粘贴完成登录；网关会自动注册设备、启动纯文本设备隧道并自举模板线程。
- **LobsterAI（有道龙虾）**：账号页 → LobsterAI → 打开官方 Portal 登录后，把回调链接粘回面板即可入池。
- **Amazon Quick**：账号页 → Amazon Quick → 依次点「获取官方发现链接」→ 打开授权页登录 → 粘贴回调链接完成换票（也支持凭证直接导入）。
- **Doubao Work（豆包工作模式）**：账号页 → Doubao → 粘贴网页登录 Cookie 导入。
- **自定义渠道**：账号页 → 自定义渠道，填写渠道类型（对话 / 生图 / 搜索）、Base URL、端点路径、鉴权头（支持自定义头名）、出网中继与模型 id（支持一键拉取上游 `/models` 与逐把测试 Key）。

也可以使用 CLI：

```bash
node bin/cli.js login cn          # CodeBuddy CN OAuth
node bin/cli.js login intl        # CodeBuddy International OAuth
```

---

## 协议与模型

### 端点

| 端点 | 协议 | 说明 |
|---|---|---|
| `POST /v1/chat/completions` | OpenAI | 流式/非流式；非流式由网关聚合 SSE |
| `POST /v1/messages` | Anthropic | 支持 system、tools、`tool_use`/`tool_result`、thinking、流式 |
| `POST /v1/messages/count_tokens` | Anthropic | 估算输入 token，供客户端做上下文预算 |
| `POST /v1/images/generations` | OpenAI 形状 | 生图：转发到 kind=image 的自定义渠道，响应原样返回 |
| `POST /v1/images/edits` | OpenAI 形状 | 改图：multipart 原始字节透传（含 boundary） |
| `POST /v1/search` | 原样透传 | 搜索：JSON 请求原样转发；可用 `?channel=ch-xxx` 指定渠道 |
| `GET /v1/search` | 原样透传 | 搜索：GET 查询串原样转发（去掉网关自用的 `channel`/`model`） |
| `GET /v1/models` | OpenAI 形状 | 返回聚合模型、channels、倍率等元数据 |
| `GET /api/models` | 管理 API | 管理台使用的模型目录 |
| `GET /teleagent/callback` | 回调 | TeleAgent 网页授权回调落地 |
| `GET /auth/callback` | 回调 | 通用 OAuth 回调落地 |

鉴权：`Authorization: Bearer <GATEWAY_API_KEY>`、`x-api-key: <key>` 或 `x-gateway-api-key`。

### 生图与搜索

生图与搜索复用自定义渠道的 baseUrl、多密钥与中继配置，只是把「渠道能力」从对话扩展成三类：

| 渠道类型 | 入站端点 | 上游默认路径 | 选渠道方式 |
|---|---|---|---|
| `chat` | `/v1/chat/completions`、`/v1/messages` | `/chat/completions` 或 `/messages` | 模型 id `custom/<渠道id>/<模型>` |
| `image` | `POST /v1/images/generations`、`POST /v1/images/edits` | `/images/generations`、`/images/edits` | 请求体 `model`（裸 id 或 `custom/<渠道id>/<模型>`），缺省取第一个启用的生图渠道 |
| `search` | `POST` / `GET /v1/search` | `/search` | `?channel=ch-xxx` 或 `?model=`，缺省取第一个启用的搜索渠道 |

要点：

- **端点路径可覆盖**：上游不是 `/search`、`/images/generations` 时，在渠道的「端点路径」里填实际路径（可含查询串）；Base URL 已含该路径时不会重复拼接。
- **鉴权头可自定义**：`bearer` / `x-api-key` / 自定义头名（如 Brave 的 `X-Subscription-Token`）。
- **不做形状转换**：搜索请求与响应原样透传，按上游文档发参数即可；生图 JSON 请求只把 `model` 归一成裸 id，multipart 原样转发。
- **测试按钮只覆盖对话渠道**：生图 / 搜索请直接调用对应端点实测，避免测试时产生计费。
- **API Key 模型白名单**：请求带 `model` 时按该值判定；不带 `model`（典型是搜索、改图 multipart）时按渠道 `custom/<渠道id>` 判定，因此白名单要放行 `custom/<渠道id>` 或 `*`。
- 调用记录同样落盘（`family=custom`，带渠道名与端点），在日志页可见。

```bash
# 生图（OpenAI 兼容）
curl http://127.0.0.1:8787/v1/images/generations \
  -H "Authorization: Bearer $GATEWAY_API_KEY" -H "content-type: application/json" \
  -d '{"model":"gpt-image-1","prompt":"一只赛博朋克风格的猫","size":"1024x1024"}'

# 搜索（Tavily 形状，渠道 endpoint 留空即 /search）
curl http://127.0.0.1:8787/v1/search \
  -H "Authorization: Bearer $GATEWAY_API_KEY" -H "content-type: application/json" \
  -d '{"query":"今天 AI 领域有什么新闻","max_results":5}'

# 搜索（GET 形状，Brave 风格）
curl "http://127.0.0.1:8787/v1/search?q=anthropic&count=5" \
  -H "Authorization: Bearer $GATEWAY_API_KEY"
```

### OpenDesign 渠道

- **聊天**：账号页导入 `sk-amr-…` API Key 即可，端点 `https://amr-link.open-design.ai/v1`（`/chat/completions` 实测 200）。
- **倍率**：`models/catalog/opendesign.js` 按官方「Design Plan 额度扣除倍率」录入（0.27 / 0.5 / 1 / 2 / 4，越大越贵）。
- **模型目录**：可从 `/v1/models` 刷新（14 个模型）。
- **额度与套餐到期**：官方**尚未**提供 API Key 查询接口（issue #8674），`/v1/usage`、`/v1/me` 对 API Key 恒 404。控制台网页走的是 **Cookie 会话**（F12 里可看到 `get-session`、`production?placementKey=vela.web.console…`），桌面端 / CLI 设备授权签发的是 **`vela_ctrl_…` 控制键**（issue #8870）——两种都支持，填在账号卡「控制台 Cookie / 控制键」里即可：
  - 最省事：登录 `open-design.ai/cloud/dashboard` → F12 → Network → 任一 `amr-api.open-design.ai` 请求 → Request Headers → 复制整条 `Cookie:` 后面的值；
  - 或从桌面客户端本地数据里取 `vela_ctrl_…`；
  - workspaceId 可选（URL 里 `/workspaces/<id>/…` 那串），留空会自动取 `workspaces/current`。
  请求走 `GET https://amr-api.open-design.ai/api/v1/workspaces/{id}/billing/coding-plan-usage`，并自动带上浏览器 UA / Origin（该域在 Cloudflare 后面，纯 Node 请求容易被 bot 规则拦）。
- **凭据存放**：控制台 Cookie/控制键存在账号 `meta.session`，与 `meta.cookie` 等既有字段同待遇（明文落盘，勿外泄 accounts.json）。

### 输出复读守卫

上游模型（实测 Loomy 的 `DeepSeek-V4.1-Flash`）偶发进入复读：同一段文字连续重复几十次，一路烧到 `max_tokens` 才停，客户端表现为「卡住/死循环」。网关在出站前做尾部周期性检测：

- 判据保守：结尾处同一段 **≥60 字符**连续重复 **≥10 次**，且该段像句子（含 `。！？` 或 `. `）并具备字符多样性（≥8 种字符）才判定。长分隔线（`---`）、表格行、hexdump 零区、重复日志行都不会被误伤。
- 流式命中：立即停止转发，补一帧 `finish_reason=length` 正常收尾；非流式命中：截断到复读起点并标 `length`。
- 调用记录里该请求带 `error=repetition_loop_truncated`，网关日志有 `[LOOP] 已截断复读输出`。
- **复读重试（可选）**：设置页「复读重试次数」0–2，默认 0（只截断）。命中复读且还有次数时，按扰动参数（`temperature` +0.3，上限 1.0；第二次若已顶到 1.0 则改为 0.95 微调）重发再聚合；重试成功记 `repetition_loop_retried`，重试失败回落截断记 `repetition_loop_retry_failed`。仅对**非流式**请求生效——流式命中时客户端已收到内容，重发会拼成「前半段复读 + 后半段新回答」。
- 关闭方式：请求头 `x-loop-guard: off` 按次关闭，或设置项 `loopGuardEnabled: false` 全局关闭（配置 `~/.freeload-agent/config.json`）。

### 模型寻址

写法是 `<前缀>/<模型 id>`。前缀既可用完整渠道 id，也可用短别名（`models/catalog.js` 的 `PREFIX_ALIASES`）：

| 渠道 | 前缀 / 短别名 |
|---|---|
| CodeBuddy | `codebuddy-cn` / `cbcn` / `cn`，`codebuddy-intl` / `cbai` / `intl` |
| ZCode | `zcode-zai` / `zai`，`zcode-bigmodel` / `bigmodel`，`zcode-start-plan` / `spar` / `start-plan`，`zcode-offpeak` / `zidle` / `offpeak`，`zcode-highspeed` / `zfast` / `highspeed` |
| Loomy | `loomy` |
| MiniMax | `minimax` |
| CatPaw | `catpaw` |
| 小浣熊 | `xiaohuanxiong` / `xhx` |
| Trae | `trae`（国内版）/ `trae-intl`（国际版） |
| Qoder | `qoder-cn` / `qdcn`，`qoder-intl` / `qdintl` |
| DuMate | `dumate` |
| TeleAgent | `teleagent` / `ta` |
| Cline | `cline-free` / `clfree`，`cline-pass` / `clpass` |
| AutoClaw | `autoclaw-cn` / `accn`，`autoclaw-global` / `acg` |
| OpenCode | `opencode-zen` / `ocz`，`opencode-go` / `ocg` |
| KukuAI | `kuku` |
| MonkeyCode | `monkeycode` / `mkcn`，`monkeycode-intl` / `mkintl` |
| Command Code | `commandcode` / `cc` |
| Accio | `accio`（国际版）/ `accio-cn`（国内版） |
| CodeArts / Antigravity / OfficeAce / OrcaTerm | `codearts` / `ca`，`antigravity` / `ag`，`officeace` / `oa`，`orcaterm` / `ot` |
| Codex / Claude / Grok / Devin | `codex` / `cx`，`claude` / `cl`，`grok`，`devin` |
| KimiCode | `kimicode` / `kimi` / `km` / `kc` |
| Muse / MuseWeb | `muse` / `mu`，`museweb` |
| KimiWork | `kimiwork` / `kw` |
| Capy | `capy`（含 `deepseek/deepseek-v4.1-flash-ads`、`zai/glm-5.3-flash-ads`、`particle/particle-1`） |
| LobsterAI / Amazon Quick / Ollama | `lobsterai`，`amazonquick`，`ollama` |
| 豆包工作模式 / OpenDesign | `doubao-work` / `dbw`，`opendesign` |
| 免密钥免费池 | `kilo-free`，`opencode-zen-free` |
| 自定义 | `custom/<channelId>/<model>` |
| 手动分组 | `<分组名>`（唯一跨渠道聚合方式）；`group/<名称>` 为兼容别名 |
| 裸 id | 仅默认 provider 钉死或全局唯一时可用；多渠道同名会拒绝 |

聚合规则：手工分组内的成员按配置顺序与权重调度（`sticky` / `round_robin` / `weighted`），
401/429/402/5xx 自动换号，并对失败账号做冷却；未分组的同名模型不会自动合并。

### 手动模型分组

多渠道同名模型默认保持独立，不会自动合并。需要跨渠道时，在左侧「分组管理」页手动添加成员：

```
deepseek-v4.1-flash = [
  { provider: "codebuddy-cn", model: "deepseek-v4.1-flash" },
  { provider: "opencode-go",  model: "deepseek-v4.1-flash" }
]
```

- 对外调用直接用分组名，例如 `"model": "deepseek-v4.1-flash"`；`group/deepseek-v4.1-flash` 仍然兼容。
- 每个成员可配置**顺序**与**权重**（1–100）。顺序决定失败回退优先级。
- `sticky`（默认）：会话绑定成员 + 账号；首次按权重选择（全部权重为 1 时按配置顺序），失败才切换。
- `round_robin`：按顺序轮换，权重决定一个轮次内的出现次数。
- `weighted`：每次请求按权重随机，不做会话绑定。
- 分组卡片上的「测试」会对每个成员渠道发送一次 `max_tokens=1` 的最小请求，逐行显示状态、耗时与错误。
- 分组会以**裸名称**出现在 `/v1/models` 中，并受 API Key 模型限制约束。
- 设置页可开启「仅暴露手动配置的模型」：公开 API 只列出/允许模型分组；
  内置模型目录仅供管理台建组，自定义渠道也不再暴露。其他模型调用返回 `404 model_not_found`。

### 自动刷新上游模型

「模型」页支持全量「刷新上游」、按渠道单独刷新及**每天定时自动刷新**，目前 **37 个渠道**接入了上游实时目录同步，所有刷新请求自动继承「账号绑定中继 → 全局默认中继 → 直连」：

- **OpenAI / 通用网关类**：OpenCode Zen / Go（自动抓取实时定价倍率并剔除仅 `/responses` 模型）、OpenDesign（含官网倍率抓取）、Kilo Free / OpenCode Zen Free（公共免费池）、Cline Free / Pass（`/ai/cline/recommended-models`）、Loomy（解析 `(xN)` 倍率）、Ollama Cloud（`/api/tags`）、自定义渠道（同步回写并保留手工补充的模型 id）
- **自研 / 私有目录接口**：CodeBuddy CN / International（`/v3/config` 同步 credits 倍率）、Capy（`/app/models` 纳入一方 `Free` 与 `Free with ads` 零消耗模型，自动放行 `particle/particle-1`）、LobsterAI（`/api/models/available` 带能力头）、豆包工作模式（`brief_list`）、小浣熊（`model_catalog`）、Trae Work（`get_detail_param`）、Qoder（COSY 签名 `model/list`）、CatPaw（`model-types`）、AutoClaw、KukuAI、MonkeyCode、Command Code（同步实时定价表）、KimiWork / KimiCode、MiniMax、Accio、OfficeAce、CodeArts（三源目录）、ZCode

只有上游明确不提供公开列表接口的渠道（如 `dumate`）才会跳过并继续使用内置目录。

### 账号状态自动维护

后台每 10 分钟检查一次账号：对即将过期或已过期的 refreshable 账号提前续期，并恢复 `credential_invalid` 账号的 `valid` 状态。账号页的「刷新状态」按钮可立即执行一次检查与续期。

### 调用示例

```bash
# OpenAI
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"cbcn/glm-5.3","messages":[{"role":"user","content":"hi"}]}'

# Anthropic / Claude Code
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
export ANTHROPIC_API_KEY=$GATEWAY_API_KEY
curl "$ANTHROPIC_BASE_URL/v1/messages" \
  -H "x-api-key: $ANTHROPIC_API_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "content-type: application/json" \
  -d '{"model":"cbcn/glm-5.3","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'
```

---

## 管理台

| 页面 | 功能 |
|---|---|
| 总览 | 运行状态、账号/模型/中继统计、快捷入口、最近错误 |
| 账号 | 全部 47 类渠道条目与自定义渠道 CRUD；内置纯 HTTP / OAuth / 设备码 / 扫码 / 短信 / Cookie / 远程浏览器登录、凭据探测、单号任务与中继/IP 绑定 |
| 中继 | Cloudflare / Vercel / Deno、自定义 URL、Clash 订阅托管（mihomo SOCKS5 节点池）、VPS SSH 安装与 IP 池、健康探测 |
| 模型 | 48 张渠道模型表与动态目录、渠道徽章、倍率、标签/关键词搜索、复制模型 id、单渠道/全量刷新、每日定时刷新 |
| 分组管理 | 手动汇聚不同渠道的模型；新建、编辑、删除、成员顺序/权重、`sticky` / `round_robin` / `weighted` 调度与逐渠道测试 |
| 调用记录 | 按天分片浏览与检索（family / 状态 / 模型 / 日期范围）、4 档视口自适应列表、点击详情弹窗、统计汇总与 365 天热力图 |
| 积分管理 | 按 provider 聚合余额、套餐、额度窗口、有效期与 Capy 设备隧道状态；支持一键刷新 |
| 任务计划 | 各渠道自动签到/活跃/成长/开盒/旅行任务的开关、执行时间与手动执行入口 |
| 任务日志 | 落盘 `task-log.jsonl` 的执行记录查询与详情弹窗 |
| 系统日志 | 进程内 SSE 实时日志流与关键字/级别过滤 |
| Key 管理 | 多 API Key 创建、尾号管理与逐 Key 可用模型白名单限制 |
| 实验室 | 测试面板、Purge / 精简提示词策略探测与对话调试 |
| 设置 | 网关密钥、默认中继、默认 provider、面板登录（scrypt + Cookie）、Loomy 签名、输出复读守卫、仅暴露手动分组开关 |

管理台由 `serve` 的同一个 Node 进程在 `/` 提供，原生 HTML/CSS/JS，无构建、无 CDN、深色/浅色双主题（默认浅色）、`Ctrl+K` 全局快捷跳转，PC 宽屏与移动端自适应。

### 面板登录

**默认不启用**——任何人都能打开管理台。对外暴露前务必在「设置 → 面板登录」设置用户名
（默认 `admin`）和密码并勾选启用。启用后访问管理台需要登录。

- 密码用 scrypt 加盐哈希保存；会话是 HMAC 签名 Cookie（7 天）。
- `/v1/*` 仍使用 API Key，不受面板密码影响。
- 启用前必须先设置密码。
- 登录接口有按 IP 限速（每分钟 10 次），防止在线爆破与 scrypt CPU 打满。

### 多 API Key 与模型限制

「设置 → API Keys」可以创建多个 Key：

- 每个 Key 可填写允许的模型，例如 `*`、`codebuddy`、`glm-5.3`、`deepseek-v4.1-flash`（分组裸名）。
- 完整 Key 只在创建时显示一次，落盘只存 sha256 哈希与尾号。
- `/v1/models` 会按 Key 的模型限制过滤；调用未授权模型返回 `403 model_not_allowed`。
- 多 API Key 只保护 `/v1/*`。管理台写操作的同源校验已移除（2026-10-27，反代部署下误伤正常登录）；安全边界由 API Key / 面板登录承担。

### 主题

右上角月亮/太阳按钮切换浅色/深色，选择保存在浏览器 localStorage；默认浅色。

---

## 部署

单进程 Node 服务，无数据库、无外部依赖，只需要 Node.js ≥ 18。

### 运行环境要求

| 项 | 要求 | 说明 |
|---|---|---|
| Node.js | **≥ 18** | 用了原生 `fetch`、`node --test`；建议 20/22 LTS |
| 内存 | 128 MB 起 | 纯转发，常驻约 60–120 MB |
| 磁盘 | 100 MB 起 | `node_modules` 约 40 MB；日志按天分片，可配保留期 |
| 浏览器 | **可选** | 只有「受控浏览器兜底登录」需要 Chromium。库是动态导入的，没装也能正常启动 |
| 数据库 | 不需要 | 全部状态落在 `~/.freeload-agent/` 的 JSON/JSONL |

> 大部分渠道的登录是纯 HTTP，**服务器不需要装浏览器**。只有 KimiWork 的易盾滑块、
> MiniMax 网页登录、以及各渠道的「打开登录窗口」兜底入口会用到 Chromium。

### 方式一：直接运行（最简单）

```bash
git clone <repo-url> free-riding-agent
cd free-riding-agent
npm install

# 生成网关 API Key（至少 16 字符）
export GATEWAY_API_KEY="$(openssl rand -hex 24)"

node bin/cli.js serve --port 8787 --host 127.0.0.1
```

启动后会打印：

```
网关已启动：http://127.0.0.1:8787
管理台：http://127.0.0.1:8787/
入站端点：http://127.0.0.1:8787/v1/chat/completions
中继模式：direct（可用 --relay 或 CODEBUDDY_RELAY 切换）
```

### 方式二：systemd（Linux 常驻）

`/etc/systemd/system/freeload-gateway.service`：

```ini
[Unit]
Description=Freeload Agent Gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=www
WorkingDirectory=/opt/free-riding-agent
# 用绝对路径，避免 systemd 的 PATH 找不到 node
ExecStart=/usr/bin/node bin/cli.js serve --port 8790 --host 127.0.0.1
Restart=always
RestartSec=5
Environment=NODE_ENV=production
Environment=GATEWAY_API_KEY=改成你自己的32位随机串
Environment=TASK_TIMEZONE=Asia/Shanghai

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now freeload-gateway
sudo systemctl status freeload-gateway
sudo journalctl -u freeload-gateway -f
```

> **注意**：进程内的 `logbuf` 只写到内存环形缓冲，**不进 journald**。
> 系统日志请用管理台「系统日志」页，或 `GET /api/system-logs/snapshot`。

### 方式三：反向代理（对外暴露）

绑 `127.0.0.1` 再用 Nginx/Caddy 反代是最稳的做法。**必须先配 `GATEWAY_API_KEY`**，
否则 `/v1/*` 会返回 `503 gateway_unconfigured`。

Nginx：

```nginx
server {
    listen 443 ssl http2;
    server_name ai.example.com;

    ssl_certificate     /etc/letsencrypt/live/ai.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/ai.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8790;
        proxy_http_version 1.1;

        # SSE 必须关缓冲，否则流式回答会卡住
        proxy_buffering off;
        proxy_cache off;
        proxy_set_header Connection "";

        # 长回答 / 深度思考（如 20 分钟推理，网关自身 requestTimeout=0）：读超时按需给足
        proxy_read_timeout 1800s;
        proxy_send_timeout 1800s;

        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Caddy（自动签证书，更省事）：

```caddyfile
ai.example.com {
    reverse_proxy 127.0.0.1:8790 {
        flush_interval -1
    }
}
```

`flush_interval -1` 等价于关闭缓冲，SSE 必需。

### 方式四：Docker

仓库没有内置 Dockerfile，用这个最小可用版本：

```dockerfile
FROM node:22-alpine

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .

ENV NODE_ENV=production
ENV PORT=8787
ENV HOST=0.0.0.0
EXPOSE 8787

# 数据目录挂出来，否则重启丢账号
VOLUME /data
ENV FREELOAD_GATEWAY_HOME=/data

CMD ["node", "bin/cli.js", "serve", "--host", "0.0.0.0", "--port", "8787"]
```

```bash
docker build -t freeload-gateway .
docker run -d --name gateway \
  -p 8787:8787 \
  -v gateway-data:/data \
  -e GATEWAY_API_KEY="你的32位随机串" \
  freeload-gateway
```

需要浏览器兜底登录时，把基础镜像换成 `node:22-bookworm` 并装依赖：

```dockerfile
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium xvfb fonts-noto-cjk && rm -rf /var/lib/apt/lists/*
ENV REMOTE_BROWSER_PATH=/usr/bin/chromium
ENV DISPLAY=:99
```

### 首次启动后要做的三件事

**1. 配 `GATEWAY_API_KEY`**
不配的话 `/v1/*` 全部拒绝。也可以在管理台「Key 管理」页创建多把 Key 并分别限制可用模型。

**2. 启用面板登录**（对外暴露时必做）
默认**不启用**，任何人能打开管理台。去「设置」页：

- 填用户名（默认 `admin`）和密码 → 保存
- 勾上「启用面板登录」

保存后 `config.json` 里只存 scrypt 哈希，不存明文。登录态是 HMAC 签名 Cookie，有效期 7 天。

**3. 加账号**
在「账号」页选渠道 → 走对应的登录流程（详见「支持的渠道」）。
大部分是纯 HTTP，填手机号收验证码或扫码即可。

### 升级

```bash
cd free-riding-agent
git pull
npm install            # 依赖有变时
sudo systemctl restart freeload-gateway
```

数据目录不动，账号和配置都保留。请求日志的历史单文件会在启动时自动拆成按天分片
（原文件归档为 `request-log.jsonl.migrated`，不删除）。

### 备份

只需要备份数据目录：

```bash
tar czf gateway-backup-$(date +%F).tar.gz -C ~/.freeload-agent .
```

关键是 `keyring`（加密密钥）和 `accounts.json`——**丢了 keyring 就解不开 token**，
只能重新登录所有账号。

### 排查

| 现象 | 原因 / 处理 |
|---|---|
| `503 gateway_unconfigured` | 没配 `GATEWAY_API_KEY` |
| 管理台打不开 | 检查 `--host`；非回环地址会警告 |
| 流式回答卡住不动 | 反代没关缓冲。Nginx 加 `proxy_buffering off`；Caddy 加 `flush_interval -1` |
| 登录窗口弹不出来 | 服务器没装 Chromium 或没 Xvfb。装 `chromium` + `xvfb`，或改用纯 HTTP 登录 |
| Capy 登录提示 `region` 限制或模型列表为空 | 在面板「登录出网通道」选中美国等支持地区的中继（如 SOCKS5 节点）后完成登录，刷新模型也会自动沿用该中继 |
| 深度思考长回合中断 | 检查反代 `proxy_read_timeout`（建议 ≥ `1800s`）及客户端自身超时（客户端断开会记为 `499 client_aborted`）；网关默认允许 30 分钟长回合且带 WS 心跳保活 |
| 账号全部 503 | 都在冷却。看「账号」页的冷却倒计时 |
| 重启后账号丢失 | 数据目录没持久化。Docker 要挂 `/data`，或设 `FREELOAD_GATEWAY_HOME` |


## 中继

### 三种云平台

| 平台 | 产物 | 需要 |
|---|---|---|
| Cloudflare | Worker (ES module) | Account ID + Workers Scripts 权限 API Token，workers.dev 子域 |
| Vercel | Edge Function + rewrite | Vercel API Token |
| Deno | Deno Deploy `main.ts` | Deno Deploy Token + Org Domain |

### Clash 订阅托管 / SOCKS5 节点池

支持在管理台「中继」页导入 Clash 订阅，由内置 `mihomo` 托管生成本地 SOCKS5 监听端口（`clash-subscriptions.json`），可直接被「登录出网通道」、账号绑定中继、模型刷新与自定义渠道复用（如 Capy 等限区站点）。

### 自定义中继

已有外部中继时直接登记：

```bash
node bin/cli.js relay add --url https://relay.example.com --token <token> --name my-relay
```

中继需支持 `x-relay-target` / `x-relay-path` / 可选 `x-relay-token` / `x-relay-ip` 协议。

### VPS 中继（SSH 自动安装）

在用户自己的 VPS 上安装 Python 标准库转发器：

```bash
node bin/cli.js relay vps install \
  --host 203.0.113.10 --user root --password 'your-ssh-password' \
  --iface eth0 --port 8788 --name vps-relay
```

要求：远端有 `python3`，使用 SSH 密码登录，root 或免密 `sudo`；安装后需在云厂商安全组放行中继端口。

> 密码只在连接期间使用；落盘时用 AES-256-GCM 加密为 `vps.passwordEnc`，接口不会回显。管理台同样使用密码，不再要求私钥路径。

### 出口 IP 池

```bash
# 在 VPS 网卡上增加 IP，并加入中继白名单
node bin/cli.js relay vps ip-add <relayId> 203.0.113.20/32

# 查看 / 删除
node bin/cli.js relay vps ips <relayId>
node bin/cli.js relay vps ip-del <relayId> 203.0.113.20/32
```

管理台「中继」页也可以安装 VPS、添加/删除 IP。

### 账号级中继与 IP

账号卡片上可以选择「中继」并填写「出口 IP」。请求时：

1. 优先使用账号绑定的中继；否则使用全局默认中继。
2. 如果账号填写了出口 IP，网关发送 `x-relay-ip`，VPS 中继用该 IP 作为 `localAddress` 出站。

OAuth 的 state/token/refresh 永远直连上游，不走中继。

### 安全边界

- 中继目标白名单：`copilot.tencent.com`、`www.codebuddy.ai`、`www.codebuddy.cn`。
- 拒绝 IP 字面量、`userinfo@`、非 http/https、`//` / `\` 开头的 path。
- 支持共享 Token（`x-relay-token`）。
- 出站请求统一经 `net/safe-fetch.js`：拒绝 localhost、环回、私有、链路本地和保留地址。

---

## 自动任务

任务开关和时间在「任务计划」页及「账号」页对应渠道下配置。每个任务可单独设置每天执行时间（`TASK_TIMEZONE` 控制时区），
调度器每分钟检查一次，每个任务每天只自动执行一次。定义在 `server/services/task-definitions.js`，共 23 个：

| # | 任务 | 渠道 | 实现要点 |
|---|---|---|---|
| 1 | 每日签到 | CodeBuddy CN | 上游定点签到接口 |
| 2 | 补偿 / 礼包 | CodeBuddy CN | |
| 3 | 每日活跃 | CodeBuddy International | 带 prompt 建会话即计活跃 |
| 4 | 每日签到 | MiniMax | 读上游面板今日积分，已签到也显示获得积分 |
| 5 | 新人奖励 / 活动 | CatPaw | Passport OAuth 体系 |
| 6 | 套餐领取 / 续签检查 | ZCode（5 档通用） | 先 `billing/preview` → 免验证码 `billing/claim`；要求人机验证时明确返回 |
| 7 | 每日积分 | 小浣熊 | `setting_info`，可选账单入账校验 |
| 8 | 每日签到 | Trae | `checkin_credits/status` + `claim` |
| 9 | 每日签到 / 活动 | Qoder 国内 + 国际 | 活动平台 `CLAIM_BENEFIT` |
| 10 | 每日签到 | DuMate | `points/loginBonusInfo` + `points/loginBonus` |
| 11 | 每日签到 | 豆包工作模式（`doubao-work`） | Cookie 会话签到 |
| 12 | 每日权益自动领 | 豆包工作模式（`doubao-work`） | 自动领取可用每日权益 |
| 13 | 每日签到 | TeleAgent | `checkDayTask` + `checkTask?type=daily_login` |
| 14 | 每日签到 | AutoClaw CN + Global | `autoclaw-task-complete`，`task_id=daily_signin` |
| 15 | 每日积分 | KukuAI | 百度系积分接口 |
| 16 | 每日签到 | LobsterAI（有道龙虾） | 有道账号每日签到 |
| 17 | 每日积分刷新 | Loomy | 无独立签到接口，靠 `POST {integration}/api/v1/points/first-login` 刷新赠送积分 |
| 18 | 每日福利 | CodeArts | `delivery` → `claim` → `confirm` 活动交付 |
| 19 | 每日奖励 | OfficeAce | `POST /v1/subscription/bonus/claim`，上游按天幂等 |
| 20 | 成长任务（模拟客户端事件） | CodeBuddy CN | 按客户端行为事件推进成长任务树并领 Credit |
| 21 | 猫猫旅行领取与再派出 | CodeBuddy CN | 按上游到家时间自动领取并重新派出（`workbuddy-travel-scheduler.json`） |
| 22 | Buddy 开盒 | CodeBuddy CN | 有可用次数与能量时自动开盒 |
| 23 | 桌面端登录奖励 | 小浣熊 | 只算真实增量（`max(0, total - previous)`） |

**没有签到任务的渠道**：Accio、Capy、Amazon Quick、免密钥免费池（`kilo-free` / `opencode-zen-free`），以及 CPA 渠道（Codex / Claude / Grok / Muse / Devin）。

也可以在账号卡片点「任务」手动执行单个账号，手动执行不受计划时间限制。任务结果写入账号的 `lastTasks`，
并追加到 `~/.freeload-agent/task-log.jsonl`，在「控制台日志」页查看执行状态、耗时、触发方式。

定时计划状态保存在 `task-scheduler.json`，进程重启后同一天不会重复自动执行。

> CodeBuddy 有 17 个「成长任务」（建画布 / 用模板 / 用专家等），靠上报客户端行为事件点亮任务树再领 Credit。
> 与签到不是一回事，本网关只实现了签到 / 补偿 / 活跃三项。

## 调用记录

每次 `/v1/chat/completions` 或 `/v1/messages` 请求都会追加一行 JSONL，**按天分片**：

```
~/.freeload-agent/request-log-YYYY-MM-DD.jsonl
```

字段：时间、协议、family/provider、模型、账号、中继/IP、状态、耗时、TTFB、输入/输出 tokens、错误。
**不记录提示词、响应正文或任何凭据。**

分片的原因：原先所有记录都写在单个 `request-log.jsonl` 里，查询要全量读盘 + 逐行解析
（线上 3.4 万行 / 18.9MB 时约 290ms），且列表与统计会各读一遍同一份文件。
分片后按时间范围只读命中的分片、解析结果有进程内缓存（列表与统计共用一份），
保留期清理也从「整文件重读重写」退化为「删掉过期的小文件」。

升级时会自动把历史的单文件拆成按天分片（幂等，只在旧文件存在时跑一次；
原文件归档为 `request-log.jsonl.migrated` 而不删除，便于回滚）。旧文件**不迁移也不丢数据**
—— 查询侧仍然兼容读取它。

管理台「调用记录」页支持按 family、状态码段、模型、日期范围过滤，
并在同一面板中展示「当前筛选的用量统计」与「按日聚合的长期趋势 / 365 天热力图」。

---

## CLI

```bash
node bin/cli.js serve [--port 8787] [--host 127.0.0.1] [--relay <id>]
node bin/cli.js login <cn|intl> [--no-open]
node bin/cli.js relay add --url <url> [--token <token>] [--name <name>]
node bin/cli.js relay deploy cloudflare --account-id <id> --api-token <token> [--name <name>]
node bin/cli.js relay deploy vercel --token <token> [--name <name>]
node bin/cli.js relay deploy deno --token <token> --org-domain <domain> [--name <name>]
node bin/cli.js relay vps install --host <ip> --user <user> --password <password> [--iface eth0] [--port 8788]
node bin/cli.js relay vps ip-add <relayId> <ip>/32
node bin/cli.js relay vps ip-del <relayId> <ip>/32
node bin/cli.js relay vps ips <relayId>
node bin/cli.js relay list
node bin/cli.js relay test <id>
node bin/cli.js relay remove <id>
node bin/cli.js test [--relay <id>]
node bin/cli.js usage [--account <id>] [--relay <id>] [--json]
```

---

## 环境变量

全部可选。最常用的几个：

| 变量 | 作用 |
|---|---|
| `GATEWAY_API_KEY` | `/v1/*` 鉴权 Key；未配置时拒绝服务 |
| `PORT` / `HOST` | 监听地址，默认 `127.0.0.1:8787` |
| `FREELOAD_GATEWAY_HOME` | 数据目录覆盖，默认 `~/.freeload-agent` |
| `TASK_TIMEZONE` | 自动任务时区 |
| `MAX_BODY_MB` | 入站请求体上限 |
| `FIRST_BYTE_TIMEOUT_MS` | 上游首字节超时 |

按能力分组的其余变量：

| 类别 | 变量 |
|---|---|
| 中继 | `CODEBUDDY_RELAY` `CODEBUDDY_RELAY_TOKEN` `CLOUDFLARE_API_TOKEN` `VERCEL_TOKEN` `DENO_DEPLOY_TOKEN` `GW_MIHOMO_BIN` |
| 日志 | `REQUEST_LOG_MAX_LINES` `REQUEST_LOG_RETENTION_DAYS` `REQUEST_LOG_CACHE_ROWS` |
| 浏览器路径 | `REMOTE_BROWSER_PATH` `DUMATE_BROWSER_PATH` `KIMIWORK_BROWSER_PATH` `MINIMAX_BROWSER_PATH` `REMOTE_LOGIN_DISABLED` `DISPLAY` |
| 验证码求解 | `CAPTCHA_PREFIX` `CAPTCHA_REGION` `CAPTCHA_SCENE_ID` `CAPTCHA_SOLVE_TIMEOUT_MS` `CAPTCHA_TOKEN_TTL_MS` `CAPTCHA_WARMUP` |
| CodeBuddy | `CC_API_BASE` `CC_VERSION` `CC_CLI_ENVIRONMENT` `CC_DEVICE_PROJECT_DIR` `CC_FINGERPRINT_SALT` |
| Command Code | `COMMANDCODE_API_BASE` `COMMANDCODE_PROTOCOL_VERSION` `COMMANDCODE_CLI_ENVIRONMENT` `COMMANDCODE_DEVICE_PROJECT_DIR` `COMMANDCODE_FINGERPRINT_SALT` |
| Trae | `TRAE_AGENT_HOST` `TRAE_AGENT_HOST_INTL` |
| Qoder | `QODER_QUEUE_BUDGET_SECS` `QODER_QUEUE_MAX_ROUNDS` |
| KimiCode | `KIMI_CODE_BASE_URL` `KIMI_CODE_OAUTH_HOST` `KIMI_OAUTH_HOST` |
| Loomy | `LOOMY_AK_ID` `LOOMY_AK_SECRET` `LOOMY_INTEGRATION_BASE` |
| TeleAgent | `TELEAGENT_UPSTREAM_KEY` `TELEAGENT_TOKEN` `TELEAGENT_DEVICE_ID` `TELEAGENT_INSTALL_ID` `TELEAGENT_PUBLIC_URL` |
| 其他上游 | `ACCIO_APP_KEY` `ACCIO_GATEWAY_BASE` `ANTIGRAVITY_CLIENT_ID` `ANTIGRAVITY_CLIENT_SECRET` `CLINE_WORKOS_CLIENT_ID` `MINIMAX_AGENT_BASE_URL` `MINIMAX_WEB_URL` `OFFICEACE_REGION` `ORCATERM_API_BASE_URL` `ORCATERM_WEB_BASE_URL` `ORCATERM_LIGHTAI_BASE_URL` `TENCENT_CLOUD_BASE_URL` `TENCENT_WECHAT_LP_BASE_URL` `MC_DESKTOP_BAIZHI_URL` `MC_DESKTOP_WECHAT_LP_BASE` `WORKBUDDY_WEB_BASE_URL` `BAIDU_LOGIN_SESSIONS_FILE` |
| 实验室 | `PURGE_PROBE_DIR` `PURGE_PROBE_KEY` `MOCK_DEMO` |

> `CODEBUDDY_GATEWAY_HOME` 是 `FREELOAD_GATEWAY_HOME` 的旧名，仍然兼容。


## 本地数据与安全

默认目录：`~/.freeload-agent/`

| 文件 | 内容 |
|---|---|
| `accounts.json` | 账号；access/refresh token 使用 AES-256-GCM 加密 |
| `keyring` | 32 字节加密密钥（0600） |
| `relays.json` | 中继记录、Token、VPS SSH 元数据、IP 池 |
| `config.json` | API Key 哈希、默认中继/provider、自动任务开关与执行时间 |
| `request-log-YYYY-MM-DD.jsonl` | 请求元数据日志（按天分片；升级时由单文件迁移而来） |
| `task-log.jsonl` | 任务执行日志（定时/手动、状态、耗时；不含凭据） |
| `task-scheduler.json` | 每个任务最近一次自动执行日期 |
| `workbuddy-travel-scheduler.json` | 每个 CodeBuddy 账号的旅行到家时间、失败重试与当日上限状态 |
| `groups.json` | 手动分组、成员顺序与权重 |

安全策略：

- 默认绑定 `127.0.0.1`；绑定非回环地址时请务必设置 `GATEWAY_API_KEY`。
- `/api/*` 写操作同源校验已移除；配置 Key 后所有 `/api/*` 需要鉴权。
- 页面与 API 只显示 token 尾号；部署凭据只用于当次请求，不落盘。
- 不支持用户自定义上游 baseUrl / 代理，避免 SSRF。

---

## 设计与实现说明

各渠道的协议细节都写在对应适配器的注释里（`gateway/<渠道>.js` 文件头），
包含端点、必需头、签名算法与实测结论。登录链路的逆向笔记见 `protocol/<渠道>/`。

---

## 项目结构

```
free-riding-agent/
├── bin/cli.js
├── cli/                  # serve / login / relay / vps / diag
├── accounts/             # 渠道注册表、登录流程、续期、用量、任务、选号
│   └── providers/        # 49 个渠道常量的元数据（每文件一个，端点/鉴权/聊天格式）
├── models/               # 模型目录、分组、动态刷新
│   └── catalog/          # 44 个按 provider 拆分的模型表文件（PROVIDER_MODELS 共 48 张表）
├── protocol/             # OpenAI ↔ Anthropic 请求/响应/SSE 转换
├── gateway/              # 数据面核心（33k 行）
│   ├── upstream.js       #   选号 + 容错 + 冷却（数据面主干）
│   ├── trae.js           #   各渠道适配器，每个文件一个上游协议
│   └── responses-bridge.js  # OpenAI chat ↔ Responses（Codex/Grok/Muse）
├── net/                  # 出站 HTTP、代理、中继隧道
├── store/                # 加密落盘（AES-256-GCM + scrypt）
├── rtk/                  # 提示词注入/精简框架（实验室功能）
├── deploy/               # cloudflare / vercel / deno / vps 适配器
├── templates/            # 中继源码模板
├── relays/               # 中继客户端、探测、选择
├── server/               # HTTP 入口、/api/*、静态资源、鉴权
└── web/                  # 管理台（13 个页面，原生 ES 模块，无框架）
```

代码规模：443 个跟踪 `.js/.mjs` 脚本约 **13.6 万行**（含 `gateway` 56k / `web` 29k / `server` 15k / `scripts` 13k / `accounts` 6.9k / `rtk` 3.8k / 其余约 12k）。

---

## 测试

```bash
npm test                     # 运行全部单元与端到端回归测试（node --test）
npm run check:regression     # 23 项纯函数 / 布局 / 版本戳 / 护栏检查
npm run check:staged         # 提交前防误加工程/测试/敏感信息校验
npm run check                # 全套前端契约 + CSS + 生命周期 + 回归测试总检
```

测试覆盖：请求变换、SSE/WS 聚合与帧解析、模型路由与分组、账号选号/粘性/冷却/熔断、
token 续期、OAuth 与设备码流程、OpenAI ↔ Anthropic 双向转换、`/v1/messages` 入站、
`/v1/models` 聚合、生图与搜索透传、中继部署/SOCKS5/探测、请求日志分片、静态资源缓存与版本戳一致、渠道续期能力审计。

测试不访问真实上游；真实登录、真实聊天和真实中继部署需要你自己的凭据。

---

## 已知限制

- **Capy（capy.ai）**：需使用支持地区的出口（如在面板「登录出网通道」选择美国 SOCKS5 节点）；设备隧道刻意采用**纯文本虚拟策略**（读写/bash 一律拒绝云端越权操作，仅响应 `context_scan`/`volume_*`/`worktree_ensure` 等建线程所需握手与虚拟工作区校验），工具调用经由 `capy2api.tools.v1` 文本协议交回客户端执行。支持单回合 30 分钟内深度思考与实时 WebSocket 自动续票重连。
- **Amazon Quick**：采用三段式粘贴 PKCE 授权与 AWS EventStream WebSocket；不支持通过仅转发 HTTP 的中继传输 WebSocket。
- **免密钥免费池（Kilo Free / OpenCode Zen Free）**：依赖公共匿名配额，受上游全局限流与波动影响。

- **ZCode**：支持 API Key（Z.AI / BigModel）和官方 CLI 轮询登录。套餐领取会先尝试免验证码直领；被上游要求人机验证时会明确返回，需要在官方客户端完成。
- **Loomy**：支持短信验证码、微信扫码（服务端取二维码并长轮询，已绑手机号直接入池；未绑定时用短信完成绑定）和密码登录；已内置官方客户端签名常量，无需用户配置，也可用 `LOOMY_AK_ID` / `LOOMY_AK_SECRET` 覆盖。也可粘贴 session。微信授权回调域固定为 `loomy.xunfei.cn`，本项目走微信长轮询取 code，不需要浏览器或复制回调链接。
- **MiniMax**：支持官方设备码登录、受控 Edge/Chrome 网页登录（读取 localStorage `_token`）、refresh_token 续期和手动 token 导入；签到会从上游面板读取今日积分，已签到时也会显示获得积分。
- **CatPaw（美团妙手）**：支持 Passport OAuth 登录、手动 token 导入、模型目录动态刷新（`/api/agent/maas/model-types`，同步 `rateMultiplier`）、OpenAI 兼容聊天（nocode 两段式 + history 轮询转 SSE），以及新人注册奖励 / 活动领取 / 余额查询。
- **小浣熊**：支持网页授权码登录、token 导入/刷新、OpenAI 兼容聊天、每日积分领取与余额查询。
- **Trae**：支持回调链接登录、token 导入/ExchangeToken 刷新、SOLO SSE → OpenAI SSE、签到与额度查询。模型刷新使用 `POST /api/ide/v1/get_detail_param`，请求体与官方客户端一致，设备身份采用其 macOS 常量（`0.1.52 / 20260811`）。默认走官方的 work 主机 `api5-normal.mchost.guru`，旧 `trae-api-cn.mchost.guru` 作为网络失败回退；实测上游返回 48 个 config，过滤子 agent / 摘要 / custom_model 占位后得到 27 个可用模型，名称直接使用 `config_name`（避免 display_name 与真实 id 不一致）。聊天也走同一主机的 `/api/agent/v3/llm_utils_chat`。如果两个域名都被本地 DNS / 广告拦截，可用 `TRAE_AGENT_HOST` 指定可正常解析的同协议地址。
- **Qoder**：已移植 COSY 签名推理、设备授权登录、PAT 导入、刷新、每日签到、活动领取与额度查询；模型刷新走 `/algo/api/v2/model/list?Encode=1`，会同步 `price_factor` 倍率。国际版活动列表可能要求官方 UMID 机器身份，部分活动可能不可见。
- **DuMate**：支持网页内远程浏览器登录（服务器上的 Chromium + CDP 画面转发）自动抓 Cookie，也可手动粘贴；聊天强制流式。上游余额走 `/points/quota_overview`。
- **TeleAgent**：支持网页授权 + 本机回调换 JWT、四个 `chat-*` 模型、每日签到；聊天需要 `TELEAGENT_UPSTREAM_KEY`（或 `TELEAGENT_TOKEN`），可选 `TELEAGENT_DEVICE_ID` / `TELEAGENT_INSTALL_ID` 复用桌面客户端设备标识。上游未公开余额接口，积分页会显示说明而不是报错。
- **AutoClaw**：CN 支持手机验证码登录，Global 支持 Token 导入；聊天走官方 OpenAI 兼容代理 `/autoclaw-proxy/proxy/autoclaw/v1/chat/completions`，签到与钱包积分已接入。若账号所在区域未开放 HTTP 代理（上游 404/405/406），网关会返回明确的上游错误；此时仍可使用 autoclaw2api 的沙箱 relay 作为自定义渠道。
- **AutoClaw 模型**：CN 的 `openclaw/default` 含斜杠，调用时使用 `autoclaw-cn/openclaw/default` 或 `accn/openclaw/default`。
- **Cline**：Free / Pass 两个池共用 `workos:` accessToken；模型目录公开接口无需账号，Free 池模型标记为免费；聊天走 OpenAI 兼容 `/api/v1/chat/completions`。余额接口需要先解析 Cline 用户 ID，部分账号可能无法自动查询。
- **其余渠道**：MonkeyCode（任务 WebSocket）、KukuAI、Antigravity、OfficeAce、OrcaTerm、Accio、CodeArts、CommandCode 等使用各自专有协议，均已适配聊天链路。
- **CPA 五渠道**（Codex / Claude / Grok / Muse / Devin；KimiCode 已独立实现）：协议常量（client_id、端点、UA、header 集）与官方客户端逐字段核对，聊天链路已完成；尚未覆盖的只有 CPA 的深度特性（Codex 思考回放缓存、Claude 设备指纹伪装、xAI 的 cli-chat-proxy 备用通道、Devin 的 user_status 配额）。
  · Codex 的 SIWC 刷新必须持有登录回调里签发的 `client_id`（已自动保存在账号 meta），丢了就只能重登。
  · Muse 登录后的聊天凭据是 `muse-code/key` 换出的长期 API key，DCA token 留作续期；只粘 API key 导入的账号没有续期能力。
  · Devin 是 Connect-RPC protobuf 二进制链路（`gateway/devin-wire.js`），session token 长效且无 refresh 接口。
  · Grok 走官方 `api.x.ai/v1/responses`；CPA 的 `cli-chat-proxy.grok.com` 备用通道暂未启用。
  · 这五个渠道上游都不提供独立余额接口，积分页显示说明而不是报错；也没有签到类自动任务。
- **纯 HTTP 登录（首选，不起浏览器）**：能用公开 HTTP 协议登完的渠道就不再依赖浏览器进程。
  · **DuMate / KukuAI**（`gateway/baidu-qr.js`）：百度通行证扫码协议 —— `getqrcode` 拿二维码、`channel/unicast` 长轮询等扫码、`v3/login` 换 Cookie。面板里出现的是一张真二维码，扫完手机上点确认即入池。
  · **MonkeyCode 国内 / 国际**（`gateway/monkeycode-login.js`）：邮箱密码登录。唯一障碍是上游 `@cap.js` 的工作量证明验证码，那是**算力题不是识图题**，算法完全公开（SHA-256 hex 前缀匹配），在 Node 里几秒算完 50 道，无需渲染也无需 wasm。`POST /api/accounts/monkeycode/login` 直接收邮箱密码。
- **网页内远程登录（兜底）**：`gateway/remote-login.js` 在服务器上（Xvfb 虚拟屏幕）跑一个 headful Chromium，用 CDP `Page.captureScreenshot` 推画面、`Input.dispatch*` 回放前端的点击与键盘。用于登录链路本身必须执行页面 JS 的渠道：Cookie 型渠道登录完由服务端**直接读同一个浏览器上下文**的 Cookie；回环回调型 OAuth（Accio / CodeArts / Antigravity）因为浏览器与网关同机，上游 302 回来的 code 能被网关自己收下——这正是「服务器部署自动回调走不通」的根因。需要 `DISPLAY`（部署层用 `deploy/dumate-browser-setup.sh` 提供 Xvfb + x11vnc）；缺失时报错会区分「没装浏览器」与「有浏览器但没图形显示」。`GET /api/accounts/remote/capabilities` 可查当前环境的就绪状态与支持的渠道。
- **曾经的浏览器依赖已消除**：早期版本里 DuMate / KukuAI / CodeArts / OfficeAce / OrcaTerm / Accio / AntiGravity / MonkeyCode 都只能靠受控浏览器登录。后来逐一找到可直连的 HTTP 接口，现在它们的主路径全部是纯 HTTP（见「支持的渠道 · 六」）。仍保留浏览器方案的两处：KimiWork 的易盾滑块（行为验证，HTTP 绕不过），以及各渠道的兜底入口。
- **VPS 中继**：要求远端 Python 3、root 或免密 sudo、SSH 密码登录；不会自动修改防火墙/安全组。SSH 目标必须是公网地址，localhost / 私有 / 保留地址会被拒绝。
- **动态模型刷新**：37 个渠道支持「刷新上游」实时更新并持久落盘动态模型表；上游未提供公开列表接口的少数渠道仍使用 `models/catalog/` 静态清单。
- Windows 文件权限位为尽力而为；token 本身是加密落盘的。
