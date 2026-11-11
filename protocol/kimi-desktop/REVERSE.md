# Kimi 桌面端 (Kimi.exe) 逆向报告

> 逆向对象：`D:\Kimi\Kimi.exe`（Electron 桌面版，builtAt 2026-10-23T10:53:40Z，gitHead `df4eaf1896`，flavor stable，obfuscated: true）
> 方法：REA 打开 `app.asar`（SHA-256 `2b09c7f8a24de62ca372035ada4901a4d456e770ffcd1ce4108066a6edb8d391`）→ 解包提取 JS → 解 obfuscator.io/soflow 双层字符串混淆 → 从内嵌 base64 FileDescriptorProto 还原全部 API schema。
> 证据：同目录 `evidence-bundle.json`（REA Evidence，140MB）、`proto-descriptors.txt`（141 个 proto 文件完整 schema）、`accountv2-transport.excerpt.txt`。
> 本文件所有字段名/枚举值/路径均为从二进制中逐字提取，非推测。

---

## 0. TL;DR：为什么桌面端套餐消耗暴涨

1. **默认模型是 `k2p6-agent`，默认推理档位是 `max`**（`supportEfforts: [low, high, max]`，`defaultEffort: "max"`，`DEFAULT_DAIMON_MODEL_THINKING_LEVEL = "max"`）——桌面端每一轮对话默认开最高推理。
2. 桌面聊天全部走 **agent 循环**（daimon/KimiCode，Anthropic Messages 协议），一个"回合"= 多次 LLM 调用（思考、工具、子代理、search/fetch 工具各自再触发模型调用），每步都计费。
3. Anthropic 无状态协议：**每步都全量重发 messages**（含系统提示+历史+工具定义），上下文越长 token 烧得越多。
4. 内置搜索/抓取工具（`moonshot_search`/`moonshot_fetch`）走 KimiCode 网关，同样吃套餐。

---

## 1. 进程架构

```
Kimi.exe (Electron)
├── 主进程 out/main/index.js (8.7MB, 混淆)
│     ├── 账号: Connect RPC → auth.kimi.com/api (account.gateway.v1)
│     ├── kimi 网关客户端 → www.kimi.com/apiv2 (claw/config/membership...)
│     └── TokenStore: access_token/refresh_token/anonymous_access_token
├── 渲染进程 out/renderer (混淆) —— 全部经 IPC (kimi-agent:*) 到主进程，不直连云
├── gateway.asar (未混淆) = openclaw 2026.3.13 (Kimi CLI 网关, BYOK 多供应商)
└── daimon-bundle.tar.gz (221MB) = agent 沙盒
      ├── runtime/: cpython-3.12 / git / uv
      └── app/daimon/dist (soflow 混淆) = KimiCode agent runner
            聊天消息经 message-queue → daimon RPC conversations.send/steer/getMessages
            模型调用: provider "daimon-kimi-code" → api.kimi.com/coding/v1 (Anthropic)
```

## 2. 网关与基址（逐字提取）

| 名称 | 基址 | 用途 |
|---|---|---|
| auth(CN) | `https://auth.kimi.com/api` | 登录/验证码/账号 |
| auth(海外) | `https://auth.kimi.ai/api` | 同上 |
| auth(dev) | `https://auth.dev.kimi.team/api`、`https://auth-oversea.dev.kimi.team/api`、`kdm-*-account-gateway.dev.kimi.team` | 内部 |
| kimi | `https://www.kimi.com` + `/apiv2` | 主网关（claw/config/…） |
| file | `https://www.kimi.com` + `/apiv2-files` | 文件 |
| claw | `https://www.kimi.com` + `/api-claw` | claw 网关 |
| code | `https://www.kimi.com` + `/apiv2-coding` | code 网关 |
| oauth | `https://www.kimi.com` + `/api-oauth` | OAuth |
| 海外 API | `https://kimi-oversea.kimi.team/apiv2` | |
| KimiCode(LLM) | `https://api.kimi.com/coding/v1` | daimon 默认模型网关（Anthropic Messages） |
| agent MCP | `https://agent-gw.kimi.com/coding/v1/mcp/` | agent MCP 工具（Bearer `KIMI_AGENT_GW_KEY`） |
| coding BYOK | `https://api.kimi.com/coding/`（UA `claude-code/0.1.0`，模型 `k2p5`） | openclaw kimi-coding API-Key 模式 |
| kimiapps | `https://kimiapps.app.kimi.com`（海外 `kimiapps-global.app.kimi.ai`）+ `/api/login`、`/api/oauth/callback`；authorize `https://auth.kimi.com/api/oauth/authorize`、`https://www.kimi.com/oauth-proxy/authorize`；client_id CN `1a05d2cd-2612-8531-8000-00000ab58fa2` / 海外 `1a06cf50-9242-8104-8000-0000a1f19631` | 第三方应用 OAuth |

主进程网关映射（源码原文）：
`{ kimi:"/apiv2", file:"/apiv2-files", claw:"/api-claw", code:"/apiv2-coding" }`，oauth → `"/api-oauth"`。

## 3. 协议与公共头

- RPC：**Connect RPC**（connect-es），`useBinaryFormat`（`KIMI_CAPTURE=1` 时切 JSON），`jsonOptions.useProtoFieldName=true`。
- 调用形状：`POST {base}/{package}.{Service}/{Method}`，body 为 protobuf（或 JSON）。
- AccountV2 请求超时 15s（`AbortSignal.timeout(15000)`）。

公共请求头（`_0x37f0fd`/`_0x2e1162`/`_0x3f3919` 逐字）：
```
Authorization: Bearer <access_token>          # 登录态；匿名用 anonymous_access_token
x-msh-device-id: <webId>                      # 设备指纹(webId)
x-msh-session-id: <ssid>                      # 会话 id（无则删头）
x-msh-platform: mac | windows | web           # process.platform 映射
x-msh-version: <app version>
R-Timezone: Asia/Shanghai                     # Intl 时区，fallback Asia/Shanghai
X-Language: <locale>                          # 如 zh-CN / en-US
X-Traffic-Id: <traffic id>
```
KimiCode/agent-gw 侧：
```
Authorization: Bearer $KIMI_AGENT_GW_KEY      # agent-gw MCP
x-api-key / credentials.kimiCode.apiKey       # coding 网关
User-Agent: claude-code/0.1.0                 # kimi-coding provider
```

## 4. 登录接口（account.gateway.v1 @ auth.kimi.com/api）

### 4.1 发送短信验证码
`POST https://auth.kimi.com/api/account.gateway.v1.SMSService/SendVerifyCode`
```protobuf
SendVerifyCodeRequest {
  Scene scene = 1;              // SCENE_UNSPECIFIED=0, SCENE_KIMI=1, SCENE_KIMI_PLUS=2, SCENE_SPEECH=3, SCENE_RESEARCH=4；登录传 LOGIN(=SCENE_KIMI)，绑机传 BIND_PHONE
  kimi.common.v1.PhoneNumber phone = 2;   // { string country_code=1; string number=2; }  前导 + 会被剥掉
  kimi.common.v1.Captcha captcha = 3;     // { string captcha_id=1; string validate=2; } 触发风控时必填
}
```
IPC：`kimi-agent:account-v2-send-verify-code`；埋点 step `send_code`（REST 兼容路径 `/user/sms/verify-code`）。

### 4.2 国家码
`POST .../account.gateway.v1.SMSService/ListCountries` → `{ countries[{name,country_code,locale}], default_country }`；IPC `account-v2-list-countries`。

### 4.3 手机号+验证码登录
`POST .../account.gateway.v1.AuthService/LoginWithSMS`
```protobuf
LoginWithSMSRequest  { PhoneNumber phone = 1; string verify_code = 2; }
LoginWithSMSResponse { string access_token = 1; string refresh_token = 2; bool new_user = 3; string user_id = 4; DeactivatingInfo deactivating = 5; }
```
（未注册手机号走此接口自动注册：REST 别名 `/user/register/trial`，埋点 step `verify`。）

### 4.4 其他登录方式（同一 AuthService）
- `LoginWithThirdParty { ThirdPartyCredential{ third_party, code } }`：THIRD_PARTY_WECHAT=1, GOOGLE=2, APPLE=3, HUAWEI=4, EMAIL=5, WORKOS=6
- `LoginWithOneClick { token }`（运营商一键登录）
- 扫码：`CreateLoginQRCode`→`{code}`；`GetLoginQRCodeStatus{code}`→`{status, access_token, refresh_token, user_id}`；`ScanLoginQRCode{code}`；`ConfirmLoginQRCode{code}`
- SSO：`GetSSOAuthorization{identifier,redirect_uri}`→`{authorization_url}`；`LoginWithSSO{code,state}`→tokens
- `BindPhone { third_party, phone, verify_code, wechat_phone_code }`
- IPC：`account-v2-login-with-sms` / `account-v2-login-with-third-party` / `account-v2-qr-create` / `account-v2-qr-status` / `account-v2-logout`

### 4.5 Token 刷新
- RPC：`POST .../account.gateway.v1.AuthService/RefreshToken { refresh_token }` → `{ access_token, refresh_token }`（优先 pb 路由，失败回退 REST）
- REST：`GET {authBase}/auth/token/refresh`，头 `Authorization: Bearer <refresh_token>`、`X-Language` → 响应 `{refresh_token, access_token}`

### 4.6 错误码（账号侧，节选）
`REASON_ACCOUNT_VERIFY_CODE_INVALID=20100, REASON_ACCOUNT_CAPTCHA_VERIFY_FAILED=20101, REASON_ACCOUNT_CODE_FREQUENCY_EXCEEDED=20102, REASON_SMS_REGION_NOT_SUPPORTED=370, REASON_SMS_LIMIT_EXCEEDED=371, REASON_ACCOUNT_PHONE_ALREADY_REGISTERED=21004, REASON_ACCOUNT_PHONE_INVALID=22012, REASON_INVALID_AUTH_TOKEN=100`（全量见 proto-descriptors.txt `common/error/v1/error.proto`）

## 5. 聊天接口

### 5.1 普通会话（kimi.chat.v1）
消息入队（渲染层 IPC）：`kimi-agent:message-queue-create-and-submit` / `message-queue-submit` / `message-queue-command`；主进程 → daimon RPC `conversations.send` / `conversations.steer` / `conversations.getMessages`。
请求 schema（`kimi/chat/v1/chat_request.proto`）：
```protobuf
ChatRequest {
  string chat_id = 1;  string kimiplus_id = 6;  Scenario scenario = 2;
  repeated Tool tools = 3;   // Tool{ type; search; gen_image; name }
  ChatMessage message = 4;   // 消息体（role/content blocks）
  ChatRequestOptions options = 5;  string project_id = 7;
}
ChatRequestOptions {
  LBS lbs=1; string voice_id=2; bool thinking=3; string system_prompt=4;
  SlidesRequestOptions slides=5; KimiClawRequestOptions kimi_claw=6{bot_id}; bool enable_plugin=7;
  ReasoningEffort reasoning_effort=8; ContextLength context_length=9; string model=10;
  ChatArenaConfig arena=11; KimiBotRequestOptions kimi_bot=12{bot_id};
  DesignRequestOptions design=13; DesignSystemRequestOptions design_system=14; Speed speed=15;
}
// 另有 RegenerateMessageRequest{chat_id,message_id,kimiplus_id,message,tools,scenario,options}
//       ContinueChatRequest{chat_id,message_id}
```

### 5.2 chatty 流式协议（kimi.chatty.v1）
`ChattyRequest{ messages[], workflow, options }`；`options` 关键字段：
`search, gen_image, extra, model_headers(map), deep_research, project, include_graph_schema, enable_smooth_output, enable_content_filter, slides, mcp_servers, continue_chatting, agentic, device_toolset, memory, enable_think, tool_mask_patterns, context_variables, enable_plugin, reasoning_effort, chat_id, message_id, enable_select_tools, subagent, context_length, arena, user_profile, kimi_bot`

流式响应 `ChattyStreamResponse{ request_id=1, type=2, metadata=9, start=3, end=4, failed=5, heartbeat=6, model_start=10, model_text=11, model_reasoning=12, model_end=19, search_*(20-23,28,29), tool_detect=13/31, tool_args_delta=14/33, tool_start=30, tool_end=32/39, tool_progress=34, multi_stage(40,41), stage(42,43), history_compaction=50, interaction(60,69), agent(70,79), steer_message=80, context_message=90 }`

EventType 全量（逐字）：
```
EVENT_TYPE_UNSPECIFIED=0, START=1, FAILED=8, END=9, HEARTBEAT=7,
MODEL_START=10, MODEL_REASONING=11, MODEL_TEXT=12, MODEL_END=19,
TOOL_DETECT=13, TOOL_ARGS_DELTA=14, SEARCH_START=20, SEARCH_IN_PROGRESS=21, SEARCH_FAILED=28, SEARCH_END=29,
TOOL_START=30, TOOL_END=39, TOOL_PROGRESS=31, MULTI_STAGE_START=40, MULTI_STAGE_END=41,
STAGE_START=42, STAGE_END=43, HISTORY_COMPACTION=50,
INTERACTION_START=60, INTERACTION_END=69, AGENT_START=70, AGENT_END=79, STEER_MESSAGE=80, CONTEXT_MESSAGE=90
```
Stage：`RESEARCH=1, REPORT=2, OUTLINE=3, PART_REPORT=4, FINAL_REPORT=5, HTML_REPORT=6, CLARIFY=7, THINKING=11, OKC_REACT=21, SUMMARY=31`
状态事件（`kimi.gateway.chat.common.v1`）：`Status{GENERATING=1,FAILED=2,COMPLETED=3,USAGE_EXCEEDED=4,OVERLOADED=5,ASK_USER_QUESTION=6,USER_CANCELED=7}`；`AgentPhase` 与 EventType 同号段。
消息角色：`ROLE_UNSPECIFIED=0, system=1, user=2, assistant=3, tool=4, _input=5`

### 5.3 Agent 实际模型调用（daimon / KimiCode，桌面聊天的真实后端）
- Provider（`c-S6LHZXRR.js` 逐字）：
```js
DEFAULT_DAIMON_KIMI_CODE_MODEL_ID = "daimon-kimi-code"
DEFAULT_DAIMON_KIMI_CODE_MODEL_PROVIDER = { type:"kimi", baseUrl:"https://api.kimi.com/coding/v1", credential:"kimiCode" }
DEFAULT_DAIMON_KIMI_CODE_MODEL_ENTRY = { provider:"daimon-kimi-code", model:"k2p6-agent",
  maxContextSize: 262144, capabilities:["thinking","image_in","video_in"],
  supportEfforts:["low","high","max"], defaultEffort:"max" }
DAIMON_MODEL_THINKING_LEVELS = ["off","low","medium","high","xhigh","max"]   // 默认 max
```
- LLM 端点：Anthropic Messages —— `POST https://api.kimi.com/coding/v1/v1/messages` 按实现拼接（openclaw pi-ai：`${baseUrl}/v1/messages`，baseUrl 以 `/v1` 结尾时去重），SSE 流式；鉴权 `credentials.kimiCode.apiKey`（桌面由登录态换发）。
- 工具端点（`resolveDaimonKimiToolEndpointUrls`）：`{base}/search`、`{base}/fetch`（默认即 `https://api.kimi.com/coding/v1/search|fetch`），key=`KIMI_TOOL_API_KEY` / `credentials.kimiCode.apiKey`；搜索 v3 走 `search.v3.SearchService/SearchSaas`，头 `x-moongate-access-token`。
- MCP：`https://agent-gw.kimi.com/coding/v1/mcp/`，`Authorization: Bearer $KIMI_AGENT_GW_KEY`（由桌面主进程注入 env `KIMI_AGENT_GW_KEY`）。
- 相关 env：`KIMI_TOOL_BASE_URL, KIMI_TOOL_API_KEY, KIMI_TOOL_SEARCH_V3_BASE_URL, KIMI_TOOL_SEARCH_V3_MOONGATE_TOKEN, KIMI_TOOL_SEARCH_AB_PARAMS, KIMI_TOOL_SEARCH_V3_HEADERS, KIMI_AGENT_GW_KEY`；每轮步数 `DAIMON_KIMI_CODE_MAX_STEPS_PER_TURN`（env 可覆盖）。
- bot/网关密钥管理：`kimi.gateway.claw.v1.ClawService` @ `www.kimi.com/apiv2`：`CreateBot/GetBot/ListBots/UpdateBot/DeleteBot/CreateModelAPIKey/GetClawManifest/...`（CreateModelAPIKey 即生成 gw key 的 RPC）。

## 6. 模型列表接口

`POST https://www.kimi.com/apiv2/kimi.gateway.config.v1.ConfigService/GetAvailableModels`
```protobuf
GetAvailableModelsRequest  { Scene scene = 1; }
GetAvailableModelsResponse {
  repeated kimi.config.v1.Model available_models = 1;
  DefaultScenarioConfig default_scenario = 2;   // {tip, scenario, thinking, model}
  string default_agent_model = 3;  string default_chat_model = 4;
  repeated kimi.config.v1.Model more_models = 5;
}
Model {
  Scenario scenario=1; string display_name=2; string description=3; repeated string label=4;
  bool thinking=5; bool legacy=6; string kimi_plus_id=7; AgentMode.Type agent_mode=8;
  file.v1.Preset file_preset=9; string input_placeholder=14; string key=15;
  repeated string switchable_to=16; ReasoningEffortOption[] reasoning_effort_options=17;
  ReasoningEffort default_reasoning_effort=18; string model_id=19;
  ContextLengthOption[] context_length_options=20; ContextLength default_context_length=21;
  string id=22; Membership.Level min_membership_level=23; string greeting=24;
  MoonPhase moon_phase=25; SwarmConfig swarm=26; repeated string legacy_ids=27;
  SpeedOption[] speed_options=28; Speed default_speed=29;
}
```
IPC：`kimi-agent:models-get`、`model-set`、`get-kimi-work-available-models`、`kimi-work-models-get`、`kimi-work-model-set`。
已知模型 ID（客户端硬编码/descriptor 内出现）：`k2p6-agent`（桌面 agent 默认）、`k2p5`、`kimi-k2.5`、`moonshot-v1-128k`。

## 7. 网关接入最小流程（复刻清单）

1. `SMSService/SendVerifyCode`(scene=SCENE_KIMI, phone) → 收短信
2. `AuthService/LoginWithSMS`(phone, verify_code) → `access_token/refresh_token/user_id`
3. 每次请求带上 §3 公共头；401 时 `AuthService/RefreshToken`（或 REST `GET /api/auth/token/refresh`）
4. 模型清单：`ConfigService/GetAvailableModels`（scene 按产品线）
5. 聊天（agent 路线）：用登录态换 `credentials.kimiCode.apiKey` / `KIMI_AGENT_GW_KEY` → Anthropic Messages `POST https://api.kimi.com/coding/v1/v1/messages`（UA `claude-code/0.1.0`，模型 `k2p6-agent`，effort 默认 max）
6. 聊天（chatty 路线）：Connect 流式调 kimi.chatty.v1（服务方法名由运行时 descriptor 构建，proto 消息/事件见 §5.2；桌面端自身走 daimon 路线）

## 8. 未定项（诚实标注）

- `SendVerifyCodeRequest.Scene` 的 `BIND_PHONE` 具体数值未在枚举中捕获（枚举导出到 RESEARCH=4，代码引用存在 `BIND_PHONE` 成员，推测 5，未验证）。
- chatty 的 service typeName 与方法名：proto 只有消息定义，服务注册在运行时由 descriptor 构建，桌面 bundle 中未出现明文（桌面聊天实际不直调 chatty，全部经 daimon → KimiCode）。
- `X-Traffic-Id` 的生成算法未还原（存在性已确认）。
- openclaw BYOK 各供应商（moonshot/qwen/…）常量已在 `model-selection-CU2b7bN6.js`，与账号流无关，未列入。

## 8.5 二维码登录（2026-10-25 补充逆向，已接入渠道）

桌面/网页登录页的「扫码登录」tab 链路（LoginModal-DNIHX3dH.js + kimi-agent chunk 逐字）：
- REST 适配层映射：`POST /user/wx/register_login` → `AuthService/CreateLoginQRCode`（空请求 → `{code}`）；`GET /user/wx/register_login/{id}` → `AuthService/GetLoginQRCodeStatus`
- **二维码内容**：`https://www.kimi.com/wechat/mp/auth?id={code}&device_id={webId}`（overseas 用 kimi.ai）；用 Kimi App / 微信扫码
- 轮询 1200ms；Status 枚举 `PENDING=1 SCANNED=2 EXPIRED=3 SUCCESS=4`，**Connect-JSON 响应里是字符串名**（实测 `{"status":"STATUS_PENDING"}`）
- SUCCESS 时响应直接带 access_token/refresh_token/user_id（免 captcha——SMS 发码 400 的根因是 REASON_ACCOUNT_CAPTCHA_VERIFY_FAILED 极验滑块，code=20101，验证码五件套 captcha_id=2752f01d87dc45948de1a1e0ac2b7160 + captcha_output/gen_time/lot_number/pass_token，网关无法代过）

## 8.6 请求头保真复核（2026-10-25 第二轮）

对 KimiTransport（主进程 Connect 拦截器 _0x2e1162/_0x41dfa0）逐字复核后的完整头族：
- 基础：`x-msh-platform`(mac|windows|web)、`x-msh-version`、`R-Timezone`、`X-Language`
- `x-msh-device-id`：火山 DataFinder webId（**二维码 URL 的 device_id 与 create 请求头是同一个值**，服务端按 device 绑定扫码会话——create 不带/不一致会导致扫码确认异常）
- `x-msh-session-id`：DataFinder ssid（有才带）
- `X-Traffic-Id`：tokenStore.msh_user_id（火山 userId，登录后才有）
- `X-Msh-Shield-Data`：同盾黑盒反爬指纹（getBlackBox；网关无法生成真实值，刻意不发假值）
- **User-Agent**：桌面把 UA 伪装成纯 Chrome（_0x223d38 剥 kimi-desktop/Electron 标记），真实值 `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.7871.250 Safari/537.36`（Chrome 版本从 Kimi.exe 内嵌字符串提取）
- `Connect-Protocol-Version: 1`：connect-es 客户端默认

渠道侧已对齐：UA/Connect-Protocol-Version/device 一致性/空 device 不发头（空值头比不发更易被风控标记）。

## 8.7 短信发码的验证码真相 + 浏览器辅助登录（2026-10-25 第三轮）

受控 Edge 探针（playwright，.probe-v4 同款流程）实测 www.kimi.com 登录弹窗：

1. 页面加载即起易盾：`c.dun.163.com/api/v2/getconf`（bid 2752f01d87dc45948de1a1e0ac2b7160）→ `api/v3/get` 返回 `"type":5,"waitTime":300`（无感模式）
2. 点「发送验证码」→ `api/v3/check`：
   - 真实窗口（预热 profile）→ `{"result":true,...}`？实测一次 **`{"result":false,"validate":""}` 降级**，一次**直接放行**，随后 `SMSService/SendVerifyCode` 返回 **HTTP 200 `{}`**，验证码真实下发
   - Node 裸发 Connect → 恒 20101（REASON_ACCOUNT_CAPTCHA_VERIFY_FAILED）
   - 无感失败后 SDK 自动 `api/v3/get` 拉滑块（`"type":2`，bg.jpg/front.png）——`validate` 必须来自滑块/无感，纯接口无法伪造（行为数据在混淆 SDK 内）
3. 结论：**SendVerifyCode 必带 captcha.validate**；官方客户端"不需要验证码"是易盾无感静默通过，不是没有验证码
4. 落地方案：gateway/kimiwork-login.js 浏览器辅助短信登录（DuMate 模式）——开受控 Edge/Chrome，用户在窗口内真实操作手机号+验证码，网关截 `auth.kimi.com` 响应中任意 `access_token`（兼容 LoginWithSMS / 微信回调），device_id 取该请求 `x-msh-device-id` 头，再 CreateModelAPIKey 入池

## 8.8 面板内嵌易盾 = 纯 HTTP 短信登录（2026-10-25 最终方案）

四个实测结论（受控 Edge + scratch 页 + 生产代理代码）：

1. **bind 模式的"点击自动校验"不生效**（click 到达 bindElement、get(type5) 也发了，但 check 永不出现）；`instance.verify()` 直调立刻走 check
2. `verify()` 在 headless 里也能无感直过（validate 531 字符）→ 失败才自动降级滑块（bg/front 渲染进 element 容器）
3. 易盾按域绑定 captchaId：SDK 从面板 origin 发请求带面板 referer 会被拒 → 前端网络层 shim（script.src setter / XHR.open / fetch 劫持改写）+ 网关透明代理 `GET|POST /api/accounts/kimiwork/captcha/:host/...`（referer 参数与 Referer 头统一改写为 https://www.kimi.com/，host 白名单 c.dun.163.com 等 9 个域，Content-Type 原样透传）
4. validate → `SendVerifyCode {scene, phone, captcha{captcha_id, validate, gen_time}}` → HTTP 200，kimi.common.v1.Captcha 三字段服务端全必填（T2 实验 buf.validate 实证）

5. **模式要求勘误**：`instance.verify()` 只能在 `mode:"bind"` + intellisense 下调用（popup 下抛 "verify function could only be invoked in intellisense and mode is bind"）——面板桥用 bind + 隐藏 bindElement（自动触发本就不生效，形同虚设），显式 verify() 走无感/滑块

生产接线：web/assets/vendors/yidun-captcha.js（官方 loader 原样 vendor）+ accounts.js 内的 shim/桥（popup 模式，滑块弹进固定悬浮容器）→ kimiworkSendSms(phone, cc, captcha) → LoginWithSMS 照旧。E2E 全链路已真发短信验证。

## 9. 套餐与续期接口（2026-10-25 从 descriptor 提取，已接入网关）

proto 文件：kimi/gateway/membership/v2/membership.proto（包名 `kimi.gateway.membership.v2`，descriptor 从桌面 base64 blob 解出）。

- **额度/套餐**：`POST {www.kimi.com}/apiv2/kimi.gateway.membership.v2.MembershipService/GetSubscription`，body `{domain: 1}`
  响应：`{subscription{goods{title,membershipLevel},current_end_time}, balances[]{amount,amount_left,unit,expire_time,display_name}, subscribed, ...}`
  ⚠️ host 必须是 **www.kimi.com/apiv2**（api.kimi.com 404）；access_token 过期报 `invalid user token`
- **余额单位枚举**：UNSPECIFIED=0 / COUNT=1 / CREDIT=2 / CURRENCY=3
- **续期**：`account.gateway.v1.AuthService/RefreshToken`（pb，响应 **camelCase** refreshToken/accessToken）；
  兜底 `GET https://auth.kimi.com/api/auth/token/refresh`，`Authorization: Bearer <refresh_token>`（桌面 doRefreshViaRest 逐字）
- **字段名双形态教训**：Connect-JSON 的 pb 响应走 camelCase，REST 走 snake_case——所有 token 字段读取必须双取
- **refresh_token 真相（2026-10-25 真实验证码抓包）**：LoginWithSMS 响应 = `{accessToken, refreshToken, userId}`（**camelCase**！与桌面 pb 刷新响应同族）。此前"没有 refresh_token"是网关按 snake_case 读字段拿到空——已改双取。桌面端 `_0x274a5e` 校验双 token 齐全才提交 TokenStore，佐证响应必有 refresh_token（refresh JWT exp=+90 天）
- **GetSubscription domain 枚举**（userctx.v1.Membership.Domain）：UNSPECIFIED=0 / KIMI=1 / **KIMI_WORK=2**；buf.validate 规则 `not_in [KIMI]`——必须传 2，传 1 报 invalid_argument
- 实测：Free 账号返回 `{plan:"Free", subscribed:false, balances:[FEATURE_OMNI]}`；续期 RefreshToken 实测换新成功（expiresIn 24h）
- access_token JWT 内含 exp/membership.level，可直接解码判断真实寿命

- **模型目录实测（2026-10-25 13:06）**：`DescribeKimiWorkConfig` 返回 k3d1-agent（display: **K3.1 Pro**，"复杂任务与专业工作兼备，全能旗舰"，SCENARIO_OK_COMPUTER，1M context，默认 effort HIGH）+ k2d8-preview（**K2.8 Preview**）。旧 k2p6-agent/k2p5/kimi-k2.5 已下线。display 字段是 `display.displayName`
- **免费档 balances 形态**：`{feature: FEATURE_OMNI, unit: UNIT_CREDIT, amountUsedRatio: 0, domain: DOMAIN_NEXUS}` —— **无 amount/amount_left 字段**（数值额度仅付费档有），显示须走 usedRatio 或"按订阅额度"
- **RT 轮换实测**：RefreshToken 每次返回**全新 RT**（旧 RT 即刻失效），AT exp=+15 分钟/次。90 天是 RT 本身的绝对有效期，不是"每次刷新后 90 天"

## 9. 复现材料

- 反混淆脚本：`.rea-kimi/deob.js`（obfuscator.io 通用）、`deob2.js`（soflow 变体）、`desc.js`（FileDescriptorProto 提取）、`forcedec.js`（短别名激进解码）
- 反混淆产物：`.rea-kimi/main-index.deob.js`（主进程 8.6MB 全量字符串还原，56861 处）、`.rea-kimi/d2-c-*.js`（daimon chunks）、`.rea-kimi/request-connect.deob.js`
- REA Evidence：`evidence-bundle.json`；asar 清单 `ev_8fb4ed61…`，应用图谱 `ev_90a6a454…`
