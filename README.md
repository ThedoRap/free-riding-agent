# 白嫖 Agent 网关（Freeload Agent Gateway）

把多个 AI 订阅客户端与免费池的**可用额度**聚合成一套统一的 OpenAI / Anthropic 兼容 API。

单进程 Node.js 服务（≥ 18），轻量运行时（无重型 Web 框架，管理台零构建原生 ES 模块），同端口同时承载 Web 管理台、`/api/*`（控制面）与 `/v1/*`（数据面）。

- **规模**：51 个前端渠道目录条目（含自定义渠道）/ 53 个后端注册 provider / 47 张模型表 / 41 个支持实时拉取上游模型 / 24 项自动任务 / 13 个管理台页面，全部通过协议逆向实现。
- **扩展阅读**：日常启动、登录、分组、额度与 API 调用见 [使用指南](./USAGE.md)；设计细节见 [docs/](./docs/)。

## 目录

- [界面预览](#界面预览)
- [架构与核心特性](#架构与核心特性)
- [支持的渠道](#支持的渠道)
- [快速开始](#快速开始)
- [协议与模型](#协议与模型)
- [管理台](#管理台)
- [中继与代理](#中继与代理)
- [自动任务与调用记录](#自动任务与调用记录)
- [部署与运维](#部署与运维)
- [CLI](#cli)
- [环境变量](#环境变量)
- [本地数据与测试](#本地数据与测试)
- [已知限制](#已知限制)

---

## 界面预览

> 全渠道接入弹窗、实时额度聚合、分片调用记录、错峰定时任务与执行日志一目了然（支持浅色/深色双主题与宽屏自适应）：

<p align="center">
  <img src="./docs/images/accounts-channels.jpg" alt="添加账号与全渠道目录" width="96%" />
  <br />
  <sub>账号管理：全渠道分类选择与搜索弹窗（纯 HTTP / 扫码 / 短信 / OAuth / 回调粘贴 / Cookie / 免密钥免费池 / 自定义渠道）</sub>
</p>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/images/credits.png" alt="额度管理与积分汇总" /><br />
      <sub><b>额度管理</b>：多渠道积分汇总、周期剩余进度条与到期统计</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/images/request-log.jpg" alt="调用记录与统计" /><br />
      <sub><b>调用记录</b>：按天分片检索、成功率 / Token / 缓存命中率统计</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/images/schedule.jpg" alt="任务计划与批量错峰调度" /><br />
      <sub><b>任务计划</b>：24 项自动签到/成长/旅行/额度活动任务，支持批量错峰与单次执行</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/images/task-log.jpg" alt="任务执行日志" /><br />
      <sub><b>任务日志</b>：实时追踪定时与手动任务状态、积分收益与耗时</sub>
    </td>
  </tr>
</table>

---

## 架构与核心特性

这个项目的核心难点不是「转发 HTTP」，而是把各家客户端私有的**登录态**、**长连接/二进制协议**与**选号容错调度**还原成可编程的统一接口。

```mermaid
flowchart TB
    subgraph clients["客户端"]
        C1["OpenAI SDK<br/>/v1/chat/completions"]
        C2["Claude Code<br/>/v1/messages"]
        C3["任意 HTTP Client<br/>/v1/images · /v1/search"]
    end

    subgraph gw["网关进程（单 Node 进程）"]
        direction TB
        AUTH["鉴权<br/>server/guard.js<br/>多 API Key 模型白名单 / 面板 Cookie"]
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
            S2["按天分片 JSONL<br/>request-log / task-log"]
        end
    end

    subgraph net["出站 net/ + relays/"]
        N1["直连<br/>direct-fetch"]
        N2["云中继<br/>Cloudflare / Vercel / Deno / VPS"]
        N3["SOCKS5 / Clash<br/>mihomo 节点池 / 出口 IP 池"]
    end

    subgraph up["上游 51 个渠道条目（53 个后端 Provider）"]
        direction LR
        U1["OpenAI / Anthropic 兼容<br/>CodeBuddy · ZCode · Loomy · Claude<br/>OpenCode · AutoClaw · Cline · Kilo …"]
        U2["私有与长连接协议<br/>Trae SOLO · Qoder COSY · Devin Protobuf<br/>Capy 双 WS 隧道 · Amazon Quick EventStream"]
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

**核心特性**：

- **双协议 + 生图与搜索**：支持 `/v1/chat/completions`、`/v1/messages`（含 `count_tokens`、`thinking`、`tool_use`）、`/v1/images/generations`、`/v1/images/edits` 与 `/v1/search`；HTTP 放开长思考连接超时（`requestTimeout = 0`，单回合支持 30 分钟内持续思考生成）并在客户端断开时联动中止上游。
- **选号、粘性与容错**：按额度到期紧迫度 + 三重粘性调度；401 自动续期后原地重试，402/429 按渠道重置语义冷却，5xx 退避换号，400 确定性错误不触发全局冷却。
- **纯 HTTP 优先的凭据接入**：登录态以 AES-256-GCM + scrypt 密钥加密落盘；大部分渠道走纯 HTTP/OAuth 链路（无需浏览器），仅极少数行为滑块或网页兜底场景按需启用 Xvfb + CDP 受控浏览器。
- **手动模型分组**：不自动合并同名模型；可在管理台按成员顺序、权重（1–100）与 `sticky` / `round_robin` / `weighted` 策略手工组池。
- **网络隔离与中继托管**：通过 `login-scope`、`relay-scope` 与 `directFetchStrict` 严格隔离登录、推理与续期出网路径（OAuth 续期永远直连上游）；内置云中继、VPS SSH 一键安装、出口 IP 池与 Clash（mihomo）节点托管。

---

## 支持的渠道

前端目录共 **51 个条目**（含自定义渠道；后端 `PROVIDERS` 注册 53 项），全部支持聊天与模型调用。下面按**接入路径与登录方式**分类整理，每个渠道不重复罗列。

### 1. 纯 HTTP 扫码 / 短信 / 账密（主路径，不起浏览器）

| 渠道 | 登录方式与入口 | 协议 / 关键实现 |
|---|---|---|
| **DuMate** | 百度通行证扫码（`getqrcode` 长轮询）/ 短信（含图形验证码与 400704 关联账号选择）/ 兜底远程浏览器 / 粘贴 Cookie | OpenAI 兼容云端网关，聊天强制流式 |
| **KukuAI** | 同上（与 DuMate 共用百度扫码/短信模块） | 自有协议 `kuku-engine` |
| **CodeArts** | 华为云 `authui/qrcode` + `qrcode/status` 轮询（校验发起 IP） | 自有协议，三源模型目录 |
| **OfficeAce** | 华为云扫码 / 华为云 IM 登录 | V11-HMAC-SHA256 签名 |
| **OrcaTerm** | 腾讯云 `auth-api`（扫码 / 短信 / 邮箱密码 / 微信 / 企业微信） | Bearer，JWT 解码判断过期 |
| **MonkeyCode 国内 / 国际** | 邮箱 + 密码（Node 内秒解 `@cap.js` SHA-256 工作量证明） | WebSocket 任务流 → ACP 事件转 SSE |
| **AutoClaw CN / Global** | CN：手机短信验证码（RSA 加密手机号 + 设备 id）；Global：粘贴 token | OpenAI 兼容 `/autoclaw-proxy/.../v1/chat/completions` |
| **Loomy** | 讯飞短信（`msgid` 会话）/ 微信扫码长轮询 / 密码 / 粘贴 32 位 session（内置官方签名，可用环境变量覆盖） | OpenAI 兼容 |
| **KimiWork** | 短信验证码（可选服务端 Chromium 人工过易盾滑块）或扫码登录 → `CreateModelAPIKey` | Anthropic `/coding/v1/messages` |

### 2. OAuth 设备码 / 授权回调 / 粘贴链接

| 渠道 | 登录链路 | 协议 / 关键实现 |
|---|---|---|
| **CodeBuddy CN / International** | 浏览器 OAuth / CLI `login` / 粘贴 token | OpenAI 兼容 + `X-Conversation-*` 身份头 + 成长/开盒/猫猫旅行任务 |
| **Codex（ChatGPT）** | SIWC 浏览器授权 → 粘贴 `127.0.0.1` 回调整段链接（保存 `client_id` 供续期） | Responses API ↔ Chat 桥接 |
| **Claude（Claude Code）** | Claude Code OAuth → 粘贴回调链接或 token | Anthropic 原生 `/v1/messages` |
| **Grok（xAI）** | OAuth 设备码服务端轮询 | Responses API |
| **Muse / MuseWeb** | Muse：设备码轮询换长期 API key（DCA 留作续期）；MuseWeb：邮箱 OTP / 网页 Cookie | Responses API / 网页端协议 |
| **Devin** | headless 授权码粘贴（长效 session） | Connect-RPC 二进制 protobuf（`gateway/devin-wire.js`） |
| **KimiCode** | 独立 OAuth 设备码轮询（内置桌面端身份头） | Anthropic `/coding/v1/messages` + beta/Response 分路 |
| **Cline Free / Pass** | WorkOS AuthKit RFC 8628 设备码，或粘贴 `workos:` token | OpenAI 兼容 `/api/v1/chat/completions` |
| **Trae Work 国内 / 国际** | 授权页 → 粘贴 `127.0.0.1:18080/authorize` 回调；刷新走 `ExchangeToken` | SOLO 自定义 SSE → OpenAI SSE |
| **Qoder 国内 / 国际** | 设备授权登录或导入 `pt-` PAT | COSY 签名，`/algo/api/v2` |
| **小浣熊（商汤）** | 网页授权码 → 本机回调自动收码，或粘贴 token | OpenAI 兼容 |
| **TeleAgent（天翼 AI）** | 天翼网页授权 `cowork/auth` → 本机回调换 JWT（需配 `TELEAGENT_UPSTREAM_KEY` 或 `TELEAGENT_TOKEN`） | OpenAI 兼容 |
| **ZCode（5 档独立渠道）** | 官方 CLI 轮询登录，或粘贴 API Key | Anthropic 兼容；含 `zai` / `bigmodel` / `start-plan` / `highspeed` / `offpeak` 五套独立基址与鉴权 |
| **Accio 国际 / 国内** | 阿里 ICBU 授权码 + 回调粘贴 | 自有 ADK 帧协议（含 `thoughtSignature` 往返） |
| **AntiGravity** | Google OAuth 2.0 授权回调（固定 `prod` project） | 自有协议 |
| **CatPaw** | Passport OAuth / 粘贴 token | nocode 两段式 + history 轮询转 SSE |
| **MiniMax** | 设备码登录 / 受控 Edge-Chrome 抓 `_token` / 粘贴 token | OpenAI 兼容 |
| **LobsterAI** | 官方 Portal 网页登录后粘贴回调链接或授权码 | `/api/proxy/v1/chat/completions` 裸 SSE + 每日签到 |
| **Amazon Quick（AWS AIDP）** | 三段式粘贴 PKCE（发现 → 授权 → 回调）或导入凭证 | AWS EventStream 二进制帧 WebSocket 转 OpenAI / Anthropic |
| **StepCode 国内 / 国际** | 阶跃星辰桌面端官方 CLI 登录：网关给出授权链接 → 浏览器登录阶跃账号并点授权 → 服务端轮询入池（`platform.stepfun.com` / `platform.stepfun.ai`） | 模型凭据是登录换回的 api_key（永不过期、不可刷新）；额度/活动用的账号会话（access JWT 约 30 分钟）存 `meta.oasis`，可在账号页手动刷新——**不进自动维护队列**；对话走 Step Plan OpenAI SSE（桌面端请求头 + 思考档位归一 + StepCode 排队协议，见 `gateway/stepcode.js`）；模型目录可动态刷新（`GET {apiBase}/v1/models`）；额度走 `GET {apiBase}/v1/usage`（套餐 / 5 小时与周窗口 / 订阅与加油包额度），活动额度（「鸡蛋」）走 Dashboard RPC 的 `ListMyCreditGrants`；两条路径都会在调用前按需刷新账号会话（`ensureStepcodeSession`）；活动额度**仅国内站、需实名、限量分时段**，在任务计划里勾选「StepCode 额度活动（鸡蛋）领取」后自动领取（含按 `next_slot_at` 的场次盯守） |

### 3. Cookie / 隧道 / Key 导入 / 免密钥与自定义渠道

| 渠道 | 接入方式 | 协议 / 说明 |
|---|---|---|
| **Capy（capy.ai）** | 粘贴 Clerk `__client` Cookie（限区需先在弹窗选境外中继） | 自动注册设备 + 纯文本设备隧道 + 实时 WS（25s ping / 40s JWT 续票）+ `capy2api.tools.v1`；支持 3 个零消耗一方模型：`deepseek/deepseek-v4.1-flash-ads`、`zai/glm-5.3-flash-ads`、`particle/particle-1` |
| **Doubao Work（豆包工作模式）** | 粘贴网页登录 Cookie | `brief_list` 实时模型表 + SSE + 每日签到/权益自动领 |
| **OpenCode Zen / Go** | 粘贴 API Key（按量计费 Zen / 订阅 Go 双通道） | OpenAI 兼容 + Anthropic 兼容双路 |
| **OpenDesign（Cloud）** | 粘贴 `sk-amr-…` Key（可选填控制台 Cookie / `vela_ctrl_…` 查额度） | `https://amr-link.open-design.ai/v1`，同步官方倍率（0.27–4x） |
| **Ollama Cloud** | 粘贴 Cloud API Key | OpenAI 兼容，支持 `/api/tags` 与 `/api/balance` |
| **Command Code** | 粘贴 API Key | 官方 CLI 协议头 + NDJSON 流 |
| **Kilo Free / OpenCode Zen Free** | **免密钥免费池**（无账号、无 Key，启动即自动就绪） | 实时同步上游免费目录并参与选号 |
| **自定义渠道** | 填写 Base URL、多把 Key、渠道类型（`chat` / `image` / `search`）、自定义鉴权头与可选中继 | OpenAI / Anthropic / 生图 / 搜索透传 |

### 能力矩阵

| 能力 | 覆盖渠道 |
|---|---|
| **自动续期（24 个）** | `minimax`, `xiaohuanxiong`, `cline-free/pass`, `autoclaw-cn/global`, `trae/trae-intl`, `qoder-cn/intl`, `accio/accio-cn`, `codearts`, `antigravity`, `orcaterm`, `codex`, `claude`, `grok`, `kimicode`, `muse`, `kimiwork`, `officeace`, `museweb`, `lobsterai` |
| **手动 / 按需刷新（1 个）** | `stepcode-cn/intl`：模型 key 永不过期、不可刷新；**账号会话不进自动维护队列**（access JWT 仅 30 分钟，进队列等于每 25 分钟刷一次），可在账号页手动刷新；额度 / 活动调用前由 `gateway/stepcode.js::ensureStepcodeSession` 按需刷新（距过期 ≤300 秒才刷，同一账号并发只刷一次） |
| **重登续期（3 个）** | `loomy`, `monkeycode`, `monkeycode-intl`（无可用 refresh 端点，过期需重登） |
| **自动任务（24 项）** | `autoclaw-cn/global`, `catpaw`, `codearts`, `codebuddy-cn/intl`, `doubao-work`, `dumate`, `kuku`, `lobsterai`, `loomy`, `minimax`, `officeace`, `qoder-cn/intl`, `stepcode-cn/intl`, `teleagent`, `trae`, `xiaohuanxiong`, `zcode` 全 5 档 |
| **额度 / 状态查询** | `codebuddy`, `catpaw`, `loomy`, `trae`, `opencode`, `qoder`, `opendesign`, `ollama`, `lobsterai`, `autoclaw`, `doubao-work` 等内置用量接口，`stepcode-cn/intl` 的套餐额度 + 活动额度（「鸡蛋」），以及 Capy 设备/模型在线状态 |
| **免密钥免费池** | `kilo-free`, `opencode-zen-free`（零账号开箱即用） |

---

## 快速开始

```bash
git clone https://github.com/ThedoRap/free-riding-agent.git
cd free-riding-agent
npm install

# 必配网关 API Key（至少 16 字符），否则 /v1/* 返回 503 gateway_unconfigured
export GATEWAY_API_KEY="$(openssl rand -hex 24)"

node bin/cli.js serve --port 8787 --host 127.0.0.1
```

打开管理台：`http://127.0.0.1:8787/`

**首次启动三件事**：
1. 在「设置」或环境变量确认 `GATEWAY_API_KEY`（也可以在「Key 管理」建多把受限 Key）。
2. 若需对外开放，务必在「设置 → 面板登录」设定用户名（默认 `admin`）与密码并勾选启用。
3. 在「账号」页点击右上角添加账号（免密钥池 `Kilo` / `OpenCode Zen 免费` 无需登录即可直接调用）。详细登录步骤也可命令行执行 `node bin/cli.js login cn|intl` 或查阅 [USAGE.md](./USAGE.md)。

### 调用示例

```bash
# OpenAI Chat Completions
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

## 协议与模型

### 统一入站端点

鉴权支持 `Authorization: Bearer <GATEWAY_API_KEY>`、`x-api-key: <key>` 或 `x-gateway-api-key`。

| 端点 | 协议 | 说明 |
|---|---|---|
| `POST /v1/chat/completions` | OpenAI | 流式 / 非流式（非流式由网关聚合 SSE） |
| `POST /v1/messages` | Anthropic | 支持 system、tools、`tool_use`/`tool_result`、thinking、流式 |
| `POST /v1/messages/count_tokens` | Anthropic | 估算输入 token，供客户端做上下文预算 |
| `POST /v1/images/generations` | OpenAI 形状 | 转发到 `kind=image` 的自定义渠道 |
| `POST /v1/images/edits` | OpenAI 形状 | multipart 原始字节与 boundary 透传 |
| `POST` / `GET /v1/search` | 原样透传 | JSON 或查询串透传（可通过 `?channel=ch-xxx` 指定搜索渠道） |
| `GET /v1/models` | OpenAI 形状 | 返回聚合模型、channels、倍率与分组元数据 |
| `GET /teleagent/callback` · `/auth/callback` | OAuth 回调 | 接收本机回环授权回调 |

<details>
<summary><b>模型寻址前缀与短别名速查（点击展开）</b></summary>

模型调用统一写作 `<前缀>/<模型 id>`（`models/catalog.js::PREFIX_ALIASES`）；手动分组与唯一模型也支持裸 id：

| 渠道 | 前缀 / 短别名 |
|---|---|
| CodeBuddy | `codebuddy-cn` / `cbcn` / `cn`，`codebuddy-intl` / `cbai` / `intl` |
| ZCode | `zcode-zai` / `zai`，`zcode-bigmodel` / `bigmodel`，`zcode-start-plan` / `spar` / `start-plan`，`zcode-offpeak` / `zidle` / `offpeak`，`zcode-highspeed` / `zfast` / `highspeed` |
| Loomy / MiniMax / CatPaw | `loomy`，`minimax`，`catpaw` |
| 小浣熊 / Trae / Qoder | `xiaohuanxiong` / `xhx`，`trae` / `trae-intl`，`qoder-cn` / `qdcn` / `qoder-intl` / `qdintl` |
| DuMate / KukuAI / TeleAgent | `dumate`，`kuku`，`teleagent` / `ta` |
| AutoClaw / 豆包工作模式 | `autoclaw-cn` / `accn`，`autoclaw-global` / `acg`，`doubao-work` / `dbw` |
| Cline / OpenCode / Ollama | `cline-free` / `clfree`，`cline-pass` / `clpass`，`opencode-zen` / `ocz`，`opencode-go` / `ocg`，`ollama` |
| MonkeyCode / Command Code | `monkeycode` / `mkcn`，`monkeycode-intl` / `mkintl`，`commandcode` / `cc` |
| Accio / CodeArts / Antigravity / OfficeAce / OrcaTerm | `accio` / `accio-cn`，`codearts` / `ca`，`antigravity` / `ag`，`officeace` / `oa`，`orcaterm` / `ot` |
| Codex / Claude / Grok / Devin | `codex` / `cx`，`claude` / `cl`，`grok`，`devin` |
| StepCode | `stepcode-cn` / `scn`，`stepcode-intl` / `sci`（家族前缀 `stepcode`） |
| KimiCode / KimiWork / Muse | `kimicode` / `kimi` / `km` / `kc`，`kimiwork` / `kw`，`muse` / `mu`，`museweb` |
| Capy / LobsterAI / Amazon Quick | `capy`，`lobsterai`，`amazonquick` |
| OpenDesign / 免密钥免费池 | `opendesign`，`kilo-free`，`opencode-zen-free` |
| 自定义渠道 / 手动分组 | `custom/<channelId>/<model>`；`<分组名>` 或 `group/<分组名>` |

</details>

### 手动模型分组

多渠道同名模型默认保持独立，**不会自动合并**。需要跨渠道高可用时，在「分组管理」手动添加成员，对外直接用分组名调用：

- 支持成员顺序、权重（1–100）与三种调度策略：`sticky`（默认，会话锁账号+成员）、`round_robin`（按权重轮换）、`weighted`（每次按权重随机）。
- 分组卡片「测试」按钮会对每个成员发 `max_tokens=1` 最小探针并逐行展示状态与耗时。
- 设置页开启「仅暴露手动配置的模型」后，`/v1/models` 与入站调用只放行手动分组，其余返回 `404 model_not_found`。

### 上游模型动态刷新 & 后台自动续期

- **动态模型刷新**：**37 个渠道**接入了实时目录拉取，可在「模型」页全量刷新、按渠道单独刷新或设定每天定时自动刷新；刷新请求自动继承「账号绑定中继 → 全局默认中继 → 直连」。
- **后台状态维护**：后台每 10 分钟检查一次账号，对临近或已过期且可续期的账号提前 refresh，自动恢复 `credential_invalid` 状态；也可在账号页点击「刷新状态」立即执行。

### 生图与搜索透传

在自定义渠道创建 `kind=image` 或 `kind=search` 条目后可直接通过 `/v1/images/*`、`/v1/search` 透传调用（`endpoints` 可覆盖默认路径，鉴权支持 `bearer` / `x-api-key` / 自定义头名如 `X-Subscription-Token`；若 Key 配置了模型白名单，未带 `model` 的搜索/改图请求需放行 `custom/<渠道id>` 或 `*`）。

```bash
# 生图（OpenAI 兼容）
curl http://127.0.0.1:8787/v1/images/generations \
  -H "Authorization: Bearer $GATEWAY_API_KEY" -H "content-type: application/json" \
  -d '{"model":"gpt-image-1","prompt":"一只赛博朋克风格的猫","size":"1024x1024"}'

# 搜索（Tavily / Brave 风格均支持，GET 或 POST 原样透传）
curl "http://127.0.0.1:8787/v1/search?q=anthropic&count=5" \
  -H "Authorization: Bearer $GATEWAY_API_KEY"
```

### 输出复读守卫

针对部分模型偶发的长循环复读，网关在出站前检查尾部周期性重复（≥60 字符连续重复 ≥10 次且含句子标点与字符多样性），命中后流式立即收尾（`finish_reason=length`）、非流式截断或按设置页「复读重试次数（0–2）」扰动 `temperature` 重试一次。可通过请求头 `x-loop-guard: off` 或配置 `loopGuardEnabled: false` 关闭。

---

## 管理台

管理台由同一个 Node 进程在 `/` 提供，共 **13 个页面**，原生 ES 模块无构建，支持浅色/深色主题切换与 `Ctrl+K` 全局快捷跳转：

| 页面 | 核心功能 |
|---|---|
| **总览** | 运行状态、账号/模型/中继统计、快捷入口与最近错误 |
| **账号** | 47 类渠道条目与自定义渠道 CRUD；内置纯 HTTP / OAuth / 扫码 / 短信 / Cookie / 远程浏览器登录、状态刷新、单号任务与中继/IP 绑定 |
| **中继** | Cloudflare / Vercel / Deno、自定义 URL、Clash 订阅托管（mihomo SOCKS5）、VPS SSH 一键安装、IP 池与健康探测 |
| **模型** | 48 张模型表与动态目录、渠道徽章、倍率、标签搜索、单渠道/全量刷新与每日定时刷新 |
| **分组管理** | 新建/编辑手动跨渠道模型分组、排序权重、调度策略与逐渠道实时测试 |
| **调用记录** | 按天分片检索（family / 状态 / 模型 / 日期范围）、详情弹窗、用量统计与 365 天热力图 |
| **额度管理** | 按 provider 聚合余额、套餐包、额度窗口、到期日与 Capy 设备在线状态；支持一键刷新 |
| **任务计划** | 24 项自动任务的开关、错峰/统一执行时间配置与手动立即触发 |
| **任务日志** | `task-log.jsonl` 执行记录查询（状态 / 收益积分 / 耗时 / 触发方式）与详情弹窗 |
| **系统日志** | 进程内环形缓冲 SSE 实时日志流与关键字/级别过滤 |
| **Key 管理** | 多 API Key 创建（落盘仅存 sha256 哈希与尾号）及逐 Key 允许模型白名单 |
| **实验室** | 对话与提示词策略测试调试 |
| **设置** | 网关密钥、默认中继/provider、面板登录（scrypt 哈希 + 7 天 HMAC Cookie + 每分钟 10 次 IP 限速）、复读重试、`仅暴露手动模型` 等开关 |

---

## 中继与代理

- **三种云中继**：支持一键部署 Cloudflare Worker、Vercel Edge Function、Deno Deploy，或直接添加自定义 HTTP 中继（协议头 `x-relay-target` / `x-relay-path` / `x-relay-token` / `x-relay-ip`）。
- **Clash 订阅托管（SOCKS5 节点池）**：在「中继」页导入 Clash 订阅，由内置 `mihomo` 托管生成本地 SOCKS5 节点供选区使用（如 Capy 限区登录、模型刷新、自定义渠道或 Amazon Quick WS）。
- **VPS SSH 自动安装与出口 IP 池**：通过 SSH 密码在远端部署 Python 标准库转发器，密码以 AES-256-GCM 加密存为 `vps.passwordEnc`；支持用 `relay vps ip-add/ips/ip-del` 管理多出口 IP（`x-relay-ip` 指定 `localAddress`）。
- **账号级绑定与出网安全边界**：
  - 优先使用账号绑定中继，否则回落全局默认中继；登录弹窗支持先选择「登录出网通道」。
  - 中继目标域名白名单集中在 `templates/target-policy.js` 与 `templates/vps-relay.py` 维护（严防任意开放代理）；`net/safe-fetch.js` 拒绝 localhost、回环、私有、链路本地与保留地址。
  - **OAuth `state`/`token`/`refresh` 永远通过 `directFetchStrict` 直连上游，不经过 HTTP 中继。**

---

## 自动任务与调用记录

### 自动任务（24 项）

调度器每分钟检查一次（按 `TASK_TIMEZONE`，默认 `Asia/Shanghai`），每日每个任务仅自动执行一次，状态落盘 `task-scheduler.json`（重启不重跑）；支持一键错峰排班或账号页单号立即执行。

| 类别 | 任务与渠道 | 实现要点 |
|---|---|---|
| **每日签到 / 积分** | CodeBuddy CN（签到 + 补偿/礼包）、MiniMax、CatPaw（新人奖励/活动）、小浣熊（每日积分 + 桌面端登录奖励增量）、Trae Work、Qoder CN/Intl（`CLAIM_BENEFIT`）、DuMate、豆包工作模式（签到 + 每日权益）、TeleAgent、AutoClaw CN/Global、KukuAI、LobsterAI（三步链 `slot → context → check_in`）、CodeArts（活动交付）、OfficeAce | 严格区分「今日已签（already）」「无可用活动（inactive）」「真失败（failed）」，遇登录失效自动续期后原地重试 |
| **活跃 / 刷新 / 领套餐** | CodeBuddy International（每日活跃）、ZCode 5 档通用（`billing/preview → claim`）、Loomy（`points/first-login` 刷新赠送积分） | ZCode 遇人机验证会明确提示 |
| **CodeBuddy CN 进阶任务** | 成长任务（模拟客户端行为事件点亮 17 项任务树）、Buddy 开盒、猫猫旅行（按上游到家时间自动领取并再派出） | 猫猫旅行由独立调度状态 `workbuddy-travel-scheduler.json` 精准触发 |
| **StepCode 额度活动（鸡蛋）** | 国内 / 国际两个变体登记同一任务；活动额度仅国内 Step Plan 开放、需实名、限量分时段 | 每日默认 01:50 跑一次；**每日排班与场次盯守受小时上限（查询 ≤6 / 领取 ≤40）约束**，手动「立即执行」计入同一计数但不被上限拦截（保底 4 次尝试，仍受单轮 maxAttempts 约束）；`next_slot_at` 在 65 秒内时用精确定时器在开抢时刻触发（`server_time` 偏移修正）；每账号每小时查询 ≤6 次、领取尝试 ≤40 次，定时器登记在模块级 Map 可整体清理 |

> 无签到接口的渠道（Accio / Capy / Amazon Quick / Kilo Free / OpenCode Zen Free / CPA 五渠道）不设任务。

### 调用记录（按天分片）

每次 `/v1/chat/completions` 与 `/v1/messages` 请求都会将元数据追加到 `~/.freeload-agent/request-log-YYYY-MM-DD.jsonl`（**不记录提示词、响应正文与任何凭据**）。按天分片配合进程内缓存可避免全量读盘解析，清理过期日志直接删除旧分片文件；从旧版单文件 `request-log.jsonl` 升级时会自动迁移并归档为 `.migrated`。

---

## 部署与运维

### 运行环境要求

| 项 | 要求 | 说明 |
|---|---|---|
| Node.js | **≥ 18** | 建议 20 / 22 LTS |
| 内存 / 磁盘 | 128 MB+ / 100 MB+ | 常驻约 60–120 MB；无数据库，全量 JSON/JSONL 存储 |
| 浏览器 | **可选** | 仅 KimiWork 滑块、MiniMax 网页登录与「受控浏览器兜底」需要 Chromium + Xvfb |

### systemd 常驻示例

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
ExecStart=/usr/bin/node bin/cli.js serve --port 8790 --host 127.0.0.1
Restart=always
RestartSec=5
Environment=NODE_ENV=production
Environment=GATEWAY_API_KEY=改成你自己的32位随机串
Environment=TASK_TIMEZONE=Asia/Shanghai

[Install]
WantedBy=multi-user.target
```

> 进程内系统日志写内存环形缓冲，不进入 `journald`，请通过管理台「系统日志」或 `/api/system-logs/snapshot` 查看。

### 反向代理（Nginx / Caddy）

对外暴露建议绑定 `127.0.0.1` 后挂反代，**务必关闭 SSE 缓冲并放宽超时**（支撑长思考生成）：

```nginx
# Nginx关键片段
location / {
    proxy_pass http://127.0.0.1:8790;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_cache off;
    proxy_set_header Connection "";
    proxy_read_timeout 1800s;
    proxy_send_timeout 1800s;
    proxy_set_header Host              $host;
    proxy_set_header X-Real-IP         $remote_addr;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

```caddyfile
# Caddy 等价配置
ai.example.com {
    reverse_proxy 127.0.0.1:8790 {
        flush_interval -1
    }
}
```

### Docker 最小示例

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production PORT=8787 HOST=0.0.0.0 FREELOAD_GATEWAY_HOME=/data
EXPOSE 8787
VOLUME /data
CMD ["node", "bin/cli.js", "serve", "--host", "0.0.0.0", "--port", "8787"]
```

### 升级、备份与排查

- **升级**：`git pull && npm install && sudo systemctl restart freeload-gateway`（数据目录保留不覆盖）。
- **备份**：`tar czf gateway-backup-$(date +%F).tar.gz -C ~/.freeload-agent .`（核心是 `keyring` 与 `accounts.json`，丢失 `keyring` 将无法解密已存 token）。

| 常见现象 | 原因与处理 |
|---|---|
| `503 gateway_unconfigured` | 未配置 `GATEWAY_API_KEY` |
| 流式回答卡住 | 反代未关缓冲（Nginx `proxy_buffering off` / Caddy `flush_interval -1`） |
| 深度思考长回合中断 | 检查反代 `proxy_read_timeout`（建议 ≥ `1800s`）或客户端自身超时（客户端先断记为 `499 client_aborted`） |
| Capy 登录限区或模型为空 | 在「登录出网通道」选中美国等支持地区节点后完成登录，刷新模型会自动沿用该中继 |
| 远程登录窗口打不开 | 未装 Chromium / Xvfb，可安装依赖或优先使用纯 HTTP / Token 导入 |
| 账号全部 503 | 账号处于冷却或额度耗尽，查看「账号」页冷却倒计时 |
| 容器重启丢账号 | 未持久化挂载 `/data`（`FREELOAD_GATEWAY_HOME`） |

---

## CLI

```bash
node bin/cli.js serve [--port 8787] [--host 127.0.0.1] [--relay <id>]
node bin/cli.js login <cn|intl> [--no-open]
node bin/cli.js relay add --url <url> [--token <token>] [--name <name>]
node bin/cli.js relay deploy cloudflare --account-id <id> --api-token <token> [--name <name>]
node bin/cli.js relay deploy vercel --token <token> [--name <name>]
node bin/cli.js relay deploy deno --token <token> --org-domain <domain> [--name <name>]
node bin/cli.js relay vps install --host 203.0.113.10 --user root --password '<pass>' [--iface eth0] [--port 8788]
node bin/cli.js relay vps ip-add|ip-del|ips <relayId> [203.0.113.20/32]
node bin/cli.js relay list|test <id>|remove <id>
node bin/cli.js test [--relay <id>]
node bin/cli.js usage [--account <id>] [--relay <id>] [--json]
```

---

## 环境变量

全部可选。最常用的 6 个：

| 变量 | 作用 |
|---|---|
| `GATEWAY_API_KEY` | `/v1/*` 鉴权 Key（未配置时拒绝服务） |
| `PORT` / `HOST` | 监听端口与地址（默认 `127.0.0.1:8787`） |
| `FREELOAD_GATEWAY_HOME` | 数据目录覆盖（默认 `~/.freeload-agent`，兼容旧名 `CODEBUDDY_GATEWAY_HOME`） |
| `TASK_TIMEZONE` | 自动任务调度时区（默认 `Asia/Shanghai`） |
| `MAX_BODY_MB` | 入站请求体大小上限 |
| `FIRST_BYTE_TIMEOUT_MS` | 上游首字节超时 |

<details>
<summary><b>按能力分组的其余环境变量（点击展开）</b></summary>

| 类别 | 变量 |
|---|---|
| 中继 | `CODEBUDDY_RELAY` `CODEBUDDY_RELAY_TOKEN` `CLOUDFLARE_API_TOKEN` `VERCEL_TOKEN` `DENO_DEPLOY_TOKEN` `GW_MIHOMO_BIN` |
| 日志 | `REQUEST_LOG_MAX_LINES` `REQUEST_LOG_RETENTION_DAYS` `REQUEST_LOG_CACHE_ROWS` |
| 浏览器路径 | `REMOTE_BROWSER_PATH` `DUMATE_BROWSER_PATH` `KIMIWORK_BROWSER_PATH` `MINIMAX_BROWSER_PATH` `REMOTE_LOGIN_DISABLED` `DISPLAY` |
| 验证码求解 | `CAPTCHA_PREFIX` `CAPTCHA_REGION` `CAPTCHA_SCENE_ID` `CAPTCHA_SOLVE_TIMEOUT_MS` `CAPTCHA_TOKEN_TTL_MS` `CAPTCHA_WARMUP` |
| CodeBuddy / Command Code | `CC_API_BASE` `CC_VERSION` `CC_CLI_ENVIRONMENT` `CC_DEVICE_PROJECT_DIR` `CC_FINGERPRINT_SALT` `COMMANDCODE_*` |
| Trae / Qoder / KimiCode | `TRAE_AGENT_HOST` `TRAE_AGENT_HOST_INTL` `QODER_QUEUE_BUDGET_SECS` `QODER_QUEUE_MAX_ROUNDS` `KIMI_CODE_BASE_URL` `KIMI_CODE_OAUTH_HOST` `KIMI_OAUTH_HOST` |
| Loomy / TeleAgent | `LOOMY_AK_ID` `LOOMY_AK_SECRET` `LOOMY_INTEGRATION_BASE` `TELEAGENT_UPSTREAM_KEY` `TELEAGENT_TOKEN` `TELEAGENT_DEVICE_ID` `TELEAGENT_INSTALL_ID` `TELEAGENT_PUBLIC_URL` |
| 其它上游与实验室 | `ACCIO_*` `ANTIGRAVITY_CLIENT_*` `CLINE_WORKOS_CLIENT_ID` `MINIMAX_*` `OFFICEACE_REGION` `ORCATERM_*` `TENCENT_*` `MC_DESKTOP_*` `WORKBUDDY_WEB_BASE_URL` `BAIDU_LOGIN_SESSIONS_FILE` `PURGE_PROBE_*` `MOCK_DEMO` |

</details>

---

## 本地数据与测试

### 数据目录与结构

默认落盘在 `~/.freeload-agent/`（接口与页面均只显示 token 尾号；拒绝非白名单外部 URL 与内网地址防 SSRF）：

- `keyring`（0600 加密主密钥）与 `accounts.json`（AES-256-GCM 加密凭据）
- `config.json`（API Key 哈希、默认配置与任务计划）
- `groups.json`（手动模型分组与权重）
- `relays.json`（中继、VPS 加密元数据、IP 池）与 `clash-subscriptions.json`
- `request-log-YYYY-MM-DD.jsonl`、`task-log.jsonl`、`task-scheduler.json`、`workbuddy-travel-scheduler.json`

```text
free-riding-agent/
├── bin/cli.js            # CLI 入口
├── cli/                  # serve / login / relay / vps / diag
├── accounts/             # 注册表、登录、续期、用量、任务、选号（providers/ 53 个常量文件）
├── models/               # 目录、分组与动态刷新（catalog/ 47 个文件共 47 张表）
├── protocol/             # OpenAI ↔ Anthropic 请求/响应/SSE 转换与渠道逆向笔记
├── gateway/              # 数据面主干 upstream.js（3000+ 行）+ 各渠道适配器（~56k 行）
├── net/ · relays/        # direct-fetch / safe-fetch / login-scope / relay-scope / mihomo / 客户端
├── store/                # AES-256-GCM + scrypt 存储与 JSONL 分片管理
├── deploy/ · templates/  # 云中继与 VPS 部署器、目标白名单策略
├── server/               # HTTP 服务、/api/* 控制面、鉴权、定时调度
└── web/                  # 13 个管理台页面，原生 ES 模块，无框架
```

### 测试

```bash
npm test                     # 全部单元与端到端回归测试（不打真实上游）
npm run check:regression     # 23 项纯函数 / 布局 / 版本戳 / 护栏检查
npm run check:staged         # 提交前检查（防误加测试/工程/敏感/基础设施信息）
npm run check                # 前端契约 + CSS + 生命周期 + 回归总检
```

---

## 已知限制

- **Capy（capy.ai）**：需使用支持地区的出口节点；设备隧道有意采用**纯文本虚拟策略**（拒绝云端读写/bash 越权，仅响应 `context_scan` / `volume_*` / `worktree_ensure` 等建线程所需握手），工具调用通过 `capy2api.tools.v1` 交回客户端。
- **Amazon Quick**：数据面使用 AWS EventStream WebSocket，不能走纯 HTTP 中继（支持直连或 SOCKS5）。
- **免密钥免费池（Kilo Free / OpenCode Zen Free）**：依赖公共匿名额度，受上游全局限流与可用率波动影响。
- **OpenDesign 额度查询**：上游未对 API Key 开放 `/v1/usage`，需额外填写网页 Cookie 或 `vela_ctrl_…` 控制键才能查询套餐余量。
- **StepCode 活动额度**：仅国内站（`platform.stepfun.com`）的 Step Plan 账号可见；需完成实名认证；活动限量、按场次放量，「本批尚未开抢 / 本批额度已领完」属正常状态；账号会话（access JWT）失效后额度页会明确提示需重新登录。
- **CPA 五渠道深度特性**：`Codex / Claude / Grok / Muse / Devin` 主链路已完备，上游暂无独立余额/签到接口；未覆盖 Codex 思考回放缓存、Claude 设备指纹伪装、Grok `cli-chat-proxy` 备用通道与 Devin `user_status`。
- **AutoClaw / TeleAgent 特殊条件**：AutoClaw 账号所在区域若未开放官方 HTTP 代理，服务端会返回 404/405/406；TeleAgent 聊天依赖环境变量 `TELEAGENT_UPSTREAM_KEY`（或 `TELEAGENT_TOKEN`）。
- **受控浏览器兜底**：仅在使用远程浏览器窗口 / KimiWork 易盾滑块 / MiniMax 网页抓取时需要在宿主机安装 Chromium + Xvfb（`DISPLAY`）。
- **VPS 中继与 Windows**：VPS 中继要求远端具备 `python3` 与公网 SSH；Windows 文件权限位为尽力而为。
