# DuMate 桌面端 (D:\DuMate\DuMate.exe) 逆向笔记

> 逆向对象：DuMate.exe（Electron，app.asar 98MB，2026-10-23 build）。
> 好消息：桌面端是**未混淆 TS 编译产物**（build-ts-electron/，语义化文件名），直接可读。
> 本笔记聚焦登录/凭证链路——用于修复网关 DuMate 渠道登录（2026-10-25）。

## 1. 关键结论（对网关渠道的影响）

1. **H5 域名已迁移**：`www.dumate.cn/*` 301 → `dumate.baidu.com/*`（app.config enterprise.apiBaseUrl 与 H5 bundle 双重确认）。API 端点 `/api/dumate/app/token/get` 等两域同后端，旧域仍代理但应迁移。
2. **登录没有 OAuth**：桌面端登录 = Electron WebContentsView 加载 BCE 控制台登录页（`https://login.bce.baidu.com/?from=oa_dumate&redirect=https%3A%2F%2Fconsole.bce.baidu.com%2F`），成功跳转白名单 `https://console.bce.baidu.com/` 后**抓取 session 全量 Cookie**（LoginCoordinator.completeLogin → `cookieStore.get({})`）存加密 store。凭据本质就是 Cookie，与网关现行范式一致。BCE/Passport 无面向第三方的 OAuth/设备码。
3. **会话有效性判据**：H5 的 tokenProvider 调 `GET {页面域}/api/dumate/app/token/get`（Cookie 鉴权）换 Bearer token；拿到 token 才算会话可用。`bce-long-term-sessionid` 只是 console 会话 Cookie 之一，**不是** token/get 的必要条件（BDUSS 才是核心）。
4. **服务端调用形状**（H5 dispatch 客户端逐字）：
   - `Authorization: Bearer <token>`（token/get 产物，50 分钟级时效）
   - `X-Dumate-Device-Id`、可选 `X-Dumate-Prd-Source: enterprise`
   - dispatch 路径前缀 `{dispatchBaseURL}/dispatch/clawguard/*`、`/dispatch/scheduler/*`，dispatchBaseURL=`https://dumate-svc.baidu.com`
5. **桌面聊天不走 H5 直连**：agent/聊天跑在本地 `dumate-main-server`（Go 二进制）+ opencode + opencode-router 栈，模型调用在二进制内。网关渠道的 `/gateway/apis/v1/chat/completions`（OpenAI 兼容直连）仍是有效旁路。
6. 企业版（LOGIN_TYPE_ENTERPRISE）另有 `dumate_enterprise_sessionid` Cookie 与 `/api/dumate-enterprise/app/v1/user_token`，与个人版不同 API 前缀——网关渠道只接个人版。

## 2. 基址清单（app.config.js 逐字）

| 名称 | 值 |
|---|---|
| bceConsole.loginUrl | `https://login.bce.baidu.com/?from=oa_dumate&redirect=https%3A%2F%2Fconsole.bce.baidu.com%2F` |
| bceConsole.loginSuccessUrls | `['https://console.bce.baidu.com/']` |
| bceConsole.apiBaseUrl | `https://console.bce.baidu.com` |
| bceConsole.dispatchUrl | `https://dumate-svc.baidu.com` |
| deskMainGatewayDomain | `https://dumate-svc.baidu.com`（env DUMATE_DESKMAIN_GATEWAY_DOMAIN 可覆盖） |
| enterprise.apiBaseUrl | `https://www.dumate.cn`（H5 实际已跟 301 走新域） |

## 3. 网关渠道修复（2026-10-25 落地）

- `gateway/dumate.js`：WEB_BASE → `https://dumate.baidu.com`，token/get 双域回落（新域 5xx/网络错→旧域；401 直接判 cookie 无效；成功记忆活跃域）
- `gateway/dumate-login.js`：
  - 登录 URL 对齐桌面端逐字（from=oa_dumate）
  - 判据放宽：BDUSS 一到即用 token/get 实测验证（不再硬等 bce-long-term-sessionid）
  - 验证失败原因写进轮询 message（此前静默重试到超时——「登录好像不能用」的体验根因）
- 前端/文案：粘贴 Cookie 指引改 dumate.baidu.com（只需含 BDUSS）
- 测试：tests/unit/dumate.test.js（双域回落 5 用例）

## 4. OAuth 问题的最终答复

不可行——不是实现问题，是**上游没有这种登录方式**：桌面端自己就是网页 Cookie 范式；login.bce.baidu.com 无第三方 OAuth 端点；H5 bundle 中的"OAuth"字样只出现在企业 UUAP/ugate 流（`aigate-cli quick --token=<idpAccessToken>`，企业内网身份体系，不适用个人账号）。个人账号可用路径只有两条：受控浏览器窗口抓 Cookie / 手动粘贴 Cookie。

## 5. 百度通行证纯 HTTP 登录协议（2026-10-26 二次逆向，已落地网关）

> 背景：面板的扫码/短信登录点击无反应，一层原因是前端合并卡缺寻址属性；另一层是
> 通行证协议已变，旧 gateway 全链路失效。本轮抓 BCE 登录页 SPA
> （console-login-frontend/1.0.610.1）→ wrapper.js → 登录模块 `loginv5_bf939ca.js`
> （ppui-static-pc.cdn.bcebos.com）→ `wappass.baidu.com/static/waplib/moonshad.js`
> 逐层逆向，全部实测验证。正式结论同日 REA 复核（evidence
> `ev_b45bcf0b6f53f2bbe0922077956fa1d5b8ac61dc02ec9ddcb6b225f315acfd67`，5 个
> auth 模块解析：桌面端无原生扫码/短信实现，登录=网页 Cookie 捕获，个人账号
> 登录方式清单不变）。

### 5.1 扫码链路

- `GET /v2/api/getqrcode?lp=pc&qrloginfrom=pc&gid=<gid>`：页面不带 tpl；**gid 必须
  有且全程一致**（getqrcode/unicast/换票同 gid），否则 unicast 立即回
  `errno=-1`（信道错误），带对 gid+tpl 才是 30 秒长轮询、等待态回 `{"errno":1}`。
- 轮询 `GET /channel/unicast?channel_id=<sign>&gid=<gid>&tpl=bceplat`：确认后回
  `channel_v`（内嵌 JSON 字符串 `{v,u,status}`；旧协议叫 `channel`，两者都收）。
- 换票**已换代**：`GET /v3/login/main/qrbdusslogin?v=<token>&u=<channel_v.u>&loginVersion=v5&qrcode=1&tpl=<tpl>`（`u` 已是编码值勿再编码）；旧 `/v3/login?channel=` 保留为回落。302 链种 BDUSS/STOKEN。

### 5.2 短信链路（senddpass）

- 会话：`GET /v2/api/?getapi` 取 bdstoken。**首调必坏**——token 恒为英文错误串
  `the fisrt two args should be string type:0,1!`，第二次起才是 32hex 真 token；
  参数用页面驼峰形状 `class=login&loginVersion=v5&gid=&loginType=basicLogin&apiver=v3&tt=&token=&tpl=bceplat&subpro=`，
  **不要**带 lang/time/traceid/旧小写 loginversion（实测带 sig 杂参反而拿不到）。
  响应里 `loginrecord` 是单引号键（非法 JSON），解析要正则兜底。
- `GET /v2/api/senddpass` 参数（页面 `_sendVcode` 逐字）：
  `gid, username, countrycode, bdstoken, tpl, loginVersion=v5, flag_code=0, client, mkey,
  moonshad=md5(手机号+"Moonshadow") 做单次字母替换(o→ow,d→do,a→ad,h→ha,s→sh,n→ns,m→mo),
  supportdv=1, dv=""` **加上** moonshadV3 字段组（见 5.3）。
  实测矩阵：moonshad+字段组 → **errno=0 发送成功**；只有 moonshad → errno=18
  带回 `vcodestr+vcodesign`；errno=17 频繁；isslide=1 → 滑块风控。
- 图形验证码：`GET /cgi-bin/genimage?<vcodestr>` —— token **必须**用 senddpass
  回的 vcodestr（随机 token 已 400 死绝）。重发时加
  `vcodesign + vcodestr + verifycode` 三参。
- 登录 `POST /v2/api/?login`：`password` 字段就是短信验证码（loginv5 模板里
  smsVerifyCode 的 name="password"），加 `token(bdstoken)/isPhone/safeflg/
  ppui_logintime/logLoginType` + moonshadV3 字段组；成功判据 `errInfo.no==0`
  （login 用 errInfo.no，senddpass 用 errno，别混）。

### 5.3 moonshadV3 字段组（waplib/moonshad.js）

请求上不再是单个 `moonshad=<sig>`，而是合并 `{time, alg:"v3", sig, elapsed, shaOne}`：

- AES key 不再来自 cap/init 的 tk，而是**硬编码 5 选 1 按天轮换**：
  `v=(unix/86400)%5` → `moonshad5moonsh2 / moonshad3moonsh0 / moonshad8moonsh6 /
  moonshad0moonsh1 / moonshad1moonsh9`。
- sig = **双重 base64**（`Base64(AES.toString())`，AES-ECB-PKCS7-128，明文=
  weave(逐字符交织 md5(sortedParams), screen 位映射)）；官方单层 base64 实测也收，
  网关按页面双层对齐。payload = 参数副本 + alg + time（剔除 sig/traceid/callback/
  elapsed/shaOne）。
- shaOne = 反复 `sha1(md5(String(a)))` 从 a=Date.now() 直到前缀 "00"（40 hex）。
- 官方脚本存档 `protocol/baidu-passport/moonshad-reference.js`，网关移植在
  `gateway/baidu-sig.js`（`makeMoonshadV3`），单测
  `tests/unit/baidu-moonshad-v3.test.js` 直接加载官方脚本做逐字节比对锁定——
  上游换 key 表/算法时该测试第一个报警。

### 5.4 网关与前端落点（2026-10-26）

- `gateway/baidu-qr.js`：gid 一致 + unicast gid/tpl + channel_v 解析 + qrbdusslogin。
- `gateway/baidu-login.js`：JSONP 解包 `({...})`、getapi 双调、senddpass 新形状、
  genimage 用 vcodestr、?login errInfo 判据。
- `web/js/pages/accounts.js`：DuMate/KukuAI 合并登录卡补
  `data-baidu-provider`/`data-bdsms-provider` 寻址属性（此前点「生成二维码」请求
  发出但界面永不更新、点「发送验证码」处理器 TypeError——用户报的「点击没反应」
  即此）；短信 tab 排到扫码前并默认短信；tab 切换同步要点列表。
- e2e 实测（本机直连）：会话建立 ✓、senddpass errno=18 → genimage 出 PNG ✓、
  二维码 PNG + 首轮 poll pending ✓（`probe-gateway-e2e.mjs`）。

