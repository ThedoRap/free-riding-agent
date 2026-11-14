# 账号页（accounts）功能对照表

> 生成方式：全部数字来自实测脚本，不是人工估算。
> 生成时间：C3 完成时（2026-11）。C3 后清理过一轮「假功能」（见第四节）。

## 一句话结论

**三层指标分开看，任何一层不达标都不算完成：**

| 指标 | 判据 | 结果 |
|---|---|---|
| ① 卡片可达 | 验**渲染**：每个 provider 的弹层卡有 `data-card-kind` 元素 | **41 / 41** |
| ② 登录可用 | 验**流程**：每个非 apiKeyOnly provider 在登录分派表里有对应分支 | **35 / 35** |
| ③ 导入可用 | apiKeyOnly 渠道必须有 importCard（含 OpenDesign 的 Cookie / workspaceId） | **5 / 5** |

★ 为什么必须分三层：

```
旧检查只报「41/41 provider 可达」，读的人（包括审计）理解成「登录可用」。
实测反例：codebuddy-cn 卡片可达 ✓，但它一度不在任何登录分派表里
          → 点「登录」只 toast「暂未接入」= 功能缺失，而检查报「通过」。
```

指标名描述了「测了什么」，读者却推断成「交付了什么」——
所以每个指标必须写清「验的是哪一层 + 什么情况不算通过」。

## 一、键覆盖（旧页面的 data-* 委托键 → 新页面）

```
旧 data-* 委托键      97 个（99 条 off() 委托去重）
新页面命中           32 个
缺                   65 个
```

### 命中的 32 个（按功能分组）

| 组 | 键 | 归属 |
|---|---|---|
| 表格层 6 | `family-tab` / `channel-tab` / `page` / `page-jump` / `account-toggle` / `od-save` | C1 |
| 行操作 15 | `usage` / `run-tasks` / `refresh` / `delete` / `edit-account` / `relogin` / `account-logs` / `bind-relay` / `bind-ip` / `bind-ip-select` / `opencode-plan` … | C1 |
| 页级 3 | `probe-accounts` / `refresh-statuses` / `act=reload` / `act=open-catalog` | C1 + C2b-2 |
| 任务面板 3 | `task-auto` / `task-time` / `run-family-tasks` | C2b-3 |
| 自定义渠道 9 | `new-channel` / `edit-channel` / `cancel-channel` / `add-channel-key` / `remove-key` / `test-key` / `fetch-models` / `create-channel` / `delete-channel` | C2b-4 |

### 缺的 65 个的逐项归属

| 类别 | 个数 | 说明 |
|---|---|---|
| **登录流程键** | 59 | **不该按「键」验收**。新设计里由 `ui/auth-builders.js` 的构造器生成，锚点是 `data-act="login-start"` + `data-step` + `provider`。等价验收标准是下方「② 登录可用 35/35」 |
| 其它 | 5 | 逐项说明见下表 |
| 死代码 | 1 | `data-goto-custom` |

#### 5 个「其它」键的逐项说明

| 键 | 旧实现有渲染点？ | 归属 |
|---|---|---|
| `autoclaw-sms-send` / `autoclaw-sms-verify` | 是（autoclaw-cn 的短信两步） | ✅ C3 已搬入 `login-actions`，卡上以 `data-act=sms-send/sms-submit` + provider 分派覆盖 |
| `museweb-otp-send` / `museweb-otp-verify` | 是（museweb 邮箱验证码） | ✅ 同上 |
| `relogin-cancel` | 是（`reloginBanner`） | ✅ **已接（2026-11-14）**：重登流程接上后，关闭未完成的重登弹层会 `POST /api/accounts/relogin/cancel` 撤销重登标记（避免 15 分钟内该渠道正常登录被误判成重登）。入口见第四节 |

#### 死代码确认

`data-goto-custom`：

```
旧文件里只出现 1 处（handler 本身）：off("click", "[data-goto-custom]", …)
没有任何渲染点 → 用户永远点不到 → 无法触发
进入 custom 视图的真实路径是 data-family-tab="custom" 的 chip
（FAMILIES.custom 让 chip 必然渲染，新页面 C1 的 chips() 用同一条件）
```

## 二、provider 三层指标（逐 provider）

| provider | 类型 | 卡片可达 | 登录可用 | 实际请求 |
|---|---|---|---|---|
| `codebuddy-cn` | login | ✓ | ✓ | `/api/accounts/oauth/start` |
| `codebuddy-intl` | login | ✓ | ✓ | `/api/accounts/oauth/start` |
| `zcode-bigmodel` | login | ✓ | ✓ | `/api/accounts/zcode/start` |
| `zcode-zai` | login | ✓ | ✓ | `/api/accounts/zcode/start` |
| `loomy` | login | ✓ | ✓ | `/api/accounts/loomy/login` |
| `minimax` | login | ✓ | ✓ | `/api/accounts/minimax/start` |
| `catpaw` | login | ✓ | ✓ | `/api/accounts/catpaw/start` |
| `xiaohuanxiong` | login | ✓ | ✓ | `/api/accounts/xiaohuanxiong/start` |
| `trae` | login | ✓ | ✓ | `/api/accounts/trae/start` |
| `trae-intl` | login | ✓ | ✓ | `/api/accounts/trae/start` |
| `qoder-cn` | login | ✓ | ✓ | `/api/accounts/qoder/start` |
| `qoder-intl` | login | ✓ | ✓ | `/api/accounts/qoder/start` |
| `dumate` | login | ✓ | ✓ | `/api/accounts/dumate/start` |
| `teleagent` | login | ✓ | ✓ | `/api/accounts/teleagent/189/session` |
| `cline-free` | login | ✓ | ✓ | `/api/accounts/cline/device/start` |
| `cline-pass` | login | ✓ | ✓ | `/api/accounts/cline/device/start` |
| `kuku` | login | ✓ | ✓ | `/api/accounts/baidu/start` |
| `monkeycode` | login | ✓ | ✓ | `/api/accounts/monkeycode/login` |
| `monkeycode-intl` | login | ✓ | ✓ | `/api/accounts/monkeycode/login` |
| `accio-cn` | login | ✓ | ✓ | `/api/accounts/paste-oauth/start` |
| `accio` | login | ✓ | ✓ | `/api/accounts/paste-oauth/start` |
| `codearts` | login | ✓ | ✓ | `/api/accounts/paste-oauth/start` |
| `antigravity` | login | ✓ | ✓ | `/api/accounts/paste-oauth/start` |
| `officeace` | login | ✓ | ✓ | `/api/accounts/officeace/login/start` |
| `orcaterm` | login | ✓ | ✓ | `/api/accounts/tencent/email/login` |
| `codex` | login | ✓ | ✓ | `/api/accounts/cpa/start` |
| `claude` | login | ✓ | ✓ | `/api/accounts/cpa/start` |
| `grok` | login | ✓ | ✓ | `/api/accounts/cpa/start` |
| `kimicode` | login | ✓ | ✓ | `/api/accounts/cpa/start` |
| `kimiwork` | login | ✓ | ✓ | `/api/accounts/kimiwork/qr/start` |
| `muse` | login | ✓ | ✓ | `/api/accounts/cpa/start` |
| `museweb` | login | ✓ | ✓ | `/api/accounts/museweb/otp/send` |
| `devin` | login | ✓ | ✓ | `/api/accounts/cpa/start` |
| `ollama` | apiKeyOnly | ✓ | n/a | — |
| `opencode-zen` | apiKeyOnly | ✓ | n/a | — |
| `opencode-go` | apiKeyOnly | ✓ | n/a | — |
| `opendesign` | apiKeyOnly | ✓ | n/a | — |
| `commandcode` | apiKeyOnly | ✓ | n/a | — |

## 三、真实请求（逐 provider 点了「登录」实际发出的请求）

验证方式：真实浏览器（`index.html`）→ 打开弹层 → 点 `data-act="login-start"`
→ 拦截 fetch → 断言发出了带该 provider 语义的请求。

| provider | 类型 | 卡片可达 | 登录可用 | 实际请求 |
|---|---|---|---|---|
| `codebuddy-cn` | login | ✓ | ✓ | `/api/accounts/oauth/start` |
| `codebuddy-intl` | login | ✓ | ✓ | `/api/accounts/oauth/start` |
| `zcode-bigmodel` | login | ✓ | ✓ | `/api/accounts/zcode/start` |
| `zcode-zai` | login | ✓ | ✓ | `/api/accounts/zcode/start` |
| `loomy` | login | ✓ | ✓ | `/api/accounts/loomy/login` |
| `minimax` | login | ✓ | ✓ | `/api/accounts/minimax/start` |
| `catpaw` | login | ✓ | ✓ | `/api/accounts/catpaw/start` |
| `xiaohuanxiong` | login | ✓ | ✓ | `/api/accounts/xiaohuanxiong/start` |
| `trae` | login | ✓ | ✓ | `/api/accounts/trae/start` |
| `trae-intl` | login | ✓ | ✓ | `/api/accounts/trae/start` |
| `qoder-cn` | login | ✓ | ✓ | `/api/accounts/qoder/start` |
| `qoder-intl` | login | ✓ | ✓ | `/api/accounts/qoder/start` |
| `dumate` | login | ✓ | ✓ | `/api/accounts/dumate/start` |
| `teleagent` | login | ✓ | ✓ | `/api/accounts/teleagent/189/session` |
| `cline-free` | login | ✓ | ✓ | `/api/accounts/cline/device/start` |
| `cline-pass` | login | ✓ | ✓ | `/api/accounts/cline/device/start` |
| `kuku` | login | ✓ | ✓ | `/api/accounts/baidu/start` |
| `monkeycode` | login | ✓ | ✓ | `/api/accounts/monkeycode/login` |
| `monkeycode-intl` | login | ✓ | ✓ | `/api/accounts/monkeycode/login` |
| `accio-cn` | login | ✓ | ✓ | `/api/accounts/paste-oauth/start` |
| `accio` | login | ✓ | ✓ | `/api/accounts/paste-oauth/start` |
| `codearts` | login | ✓ | ✓ | `/api/accounts/paste-oauth/start` |
| `antigravity` | login | ✓ | ✓ | `/api/accounts/paste-oauth/start` |
| `officeace` | login | ✓ | ✓ | `/api/accounts/officeace/login/start` |
| `orcaterm` | login | ✓ | ✓ | `/api/accounts/tencent/email/login` |
| `codex` | login | ✓ | ✓ | `/api/accounts/cpa/start` |
| `claude` | login | ✓ | ✓ | `/api/accounts/cpa/start` |
| `grok` | login | ✓ | ✓ | `/api/accounts/cpa/start` |
| `kimicode` | login | ✓ | ✓ | `/api/accounts/cpa/start` |
| `kimiwork` | login | ✓ | ✓ | `/api/accounts/kimiwork/qr/start` |
| `muse` | login | ✓ | ✓ | `/api/accounts/cpa/start` |
| `museweb` | login | ✓ | ✓ | `/api/accounts/museweb/otp/send` |
| `devin` | login | ✓ | ✓ | `/api/accounts/cpa/start` |
| `ollama` | apiKeyOnly | ✓ | n/a | — |
| `opencode-zen` | apiKeyOnly | ✓ | n/a | — |
| `opencode-go` | apiKeyOnly | ✓ | n/a | — |
| `opendesign` | apiKeyOnly | ✓ | n/a | — |
| `commandcode` | apiKeyOnly | ✓ | n/a | — |

## 四、行操作：已接入 / 仍未接（2026-11-14 复核）

| 项 | 旧页面功能 | 现状 |
|---|---|---|
| 调用记录 | `data-account-logs` → 展开行内查看该账号的调用日志 | ❌ **仍未接**：新页没有行内日志面板，调用记录在「调用记录」页有全局视图（按时间/渠道/状态筛选），行内视图确认不做 |
| 编辑账号 | `data-edit-account` → 弹层改备注名 | ✅ **已接入**（2026-11-14）：`data-edit-account` → `handleEditAccount()` 弹小弹层改备注名 → `PUT /api/accounts/:id { label }`（后端接口本就存在）。旧页还能改中继/出口 IP/启停，新页把它们放在展开行的控件区（`detailControls`）里，功能未缺 |
| 重登 | `data-relogin` → 原地更新凭据（保留备注 / 中继 / 启停） | ✅ **已接入**（2026-11-14）：`data-relogin` → `handleRelogin()` 先 `POST /api/accounts/:id/relogin` 打重登标记，再直接打开该渠道的登录弹层（`openAuthModalFor`）；登录成功后 `importAccount` 消费标记、按 `replaceId` **原地覆盖**该账号凭据（label / 中继绑定 / 任务配置保留），不新建账号。凭据失效（`status === "credential_invalid"`）时该按钮用 `btn--primary` 突出显示；未完成就关弹层会撤销标记 |

### 为什么这两项现在能接上，而不像当初那样「移除按钮」

当初（C1–C3）这三项是**渲染了按钮但没接线**，点了弹 `toast.info("重登：C2b-2 接入")` —— 「假功能」比按钮不存在更糟：
```
按钮不存在  → 用户知道「这里没有这个功能」
按钮存在但点了弹一句「C2b-2 接入」→ 用户以为「功能坏了 / 我不懂 C2b-2 是什么」
```
而「C2b-2 接入」是内部开发代号，对用户不存在。

当时移除按钮是对的（界面上不留假功能）。2026-11-14 按需求方要求把**编辑**与**重登**真正接上（后端接口 `PUT /api/accounts/:id` 与 `POST /api/accounts/:id/relogin` + 重登标记机制本来就在，缺的只是前端入口），因此恢复这两个按钮 —— **这次不是占位，是完整链路**。
**调用记录仍不做**：它需要行内日志面板，而日志页已有全局视图（需求方确认）。

★ 原则不变：**界面与文档必须一致，且一致的方式是「都诚实」** —— 未接的写在这里、不在界面上留按钮；接上的就从这里移走（上表用 ✅/❌ 标出当前状态，便于对照）。

### 怎么验证这两项（无浏览器也能做的部分）

```
node scripts/check-accounts-actions.mjs   # 行操作契约：每个渲染出的按钮都有分派落点 + 这两项已渲染已接线
```
该脚本会逐按钮核对「模板渲染的 data-* 属性 ↔ 源码里真实读取的 dataset 键 / 分派选择器列表」，并把 `relogin` / `edit-account` 作为硬断言（缺任一侧即失败）。

## 五、视觉 / 布局实测

```
宽度 × 主题       水平溢出  首屏可见行  区块重叠  文字溢出  控制台错误
1440 × light      0         10          0         0         0
1440 × dark       0         10          0         0         0
1920 × light      0         14          0         0         0
1920 × dark       0         14          0         0         0
2924 × light      0         25          0         0         0
2924 × dark       0         25          0         0         0
390  × light      0          1          0         0         0
390  × dark       0          1          0         0         0
```

★ 首屏行数判据按视口分档：

```
桌面（≥1120）：≥10 行 —— 实测最小 10（1440 视口，DoD ⑧ 达标）
移动（≤720） ：≥1 行  —— 实测 1

为什么移动不是 10：390×844 里页头 118px + 数据带 346px + chips 44px = 508px，
占视口 60%；表格 rows 高 44px，剩 336px 最多 7 行，且表格在 720px min-width 里横滚。
「≥10 行」在 390 下物理上不可能，把它当判据会产生永久假阴性。
```

## 六、证据强度声明（必读）

本表的三层指标里：

```
① 卡片可达   = 真实浏览器 DOM 查询（强）
② 登录可用   = 静态查分派表 + 真实浏览器点一遍断言发了请求（强）
③ 导入可用   = 静态查 importCard + 真实浏览器点一遍断言 body 逐字段正确（强）
```

**但「登录成功」本身没有端到端验证** —— 需要真实上游（OAuth 跳转 / 设备码 / 短信 / 扫码）。

所以：

```
「登录可用」证明           = 点了会发正确的请求（URL + body 正确）
「登录可用」不证明         = 真实上游能登录成功
```

两者是不同层次的证据。**任何「功能已完善」的说法都必须带上这一句。**

## 七、复现方式

```bash
# 三层指标
node scripts/check-provider-cards.mjs --mode demo --base http://127.0.0.1:8799

# 视觉 / 布局（四宽度两主题）
#   （C3 的 ui-audit 脚本为一次性探针，未入库；判据见上表）

# 全量测试
node --test
```