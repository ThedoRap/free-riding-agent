# 迁移方案：三页接入 + 13 页骨架 + 切换策略

> 只读方案。本文件不含任何代码改动，供确认后再动手。
>
> 采集时间基线：`da70596`（弹层 B 宽度修正之后）
> 事实来源：`scripts/` 下的只读采集脚本，不是凭记忆。

---

## 一、现状事实（先看清楚再定方案）

### 1.1 新旧代码规模

| | 文件数 | 行数 |
|---|---|---|
| **新代码**（`js/ui/` `js/data/` `js/flows/` + 独立页） | 7 | 约 3,100 |
| **旧代码**（`js/pages/` `js/components/` + 顶层 12 个） | 41 | **15,967** |

**新/旧比例约 1:5。** 这不是「再补一点」的量，是「还有 5 倍工作量」。

### 1.2 13 页覆盖现状

| 页面 | 新 demo | 旧文件行数 | 备注 |
|---|---|---|---|
| overview | ✓ | 239 | 已验设计语言 |
| accounts | ✓（步骤 1/2） | **3,903** | 步骤 3 的登录卡已单独做完，但**尚未拼进整页** |
| settings | ✓ | 360 | |
| relays | ✗ | 632 | |
| models | ✗ | 844 | |
| groups | ✗ | 566 | |
| logs | ✗ | 908 | |
| tasks-schedule | ✗ | 891 | **与 console-pages 共用** |
| tasks-logs | ✗ | 891 | 同上 |
| system-logs | ✗ | 891 | 同上 |
| apikeys | ✗ | 482 | 同上 |
| quotas | ✗ | 523 | 同上 |
| lab | ✗ | 1,086 | |

**关键：`console-pages.js`（891 行）用 `createConsolePage` 一个工厂覆盖 5 页**（tasks-schedule / tasks-logs / system-logs / apikeys / quotas）。所以「10 页待做」实际是 **7 个独立页面 + 1 个工厂（含 5 页配置）**。

### 1.3 旧前端入口结构

```
web/index.html (149 行)
  ├── #shell-side        侧栏（13 个 .shell-navitem，data-nav 属性）
  ├── .shell-top         顶栏（#page-eyebrow / #page-title / #page-subtitle 由 router 写）
  ├── #view              main 容器（class="shell-content"）
  ├── #modal-root
  ├── #toast-root
  └── /js/main.js?v=20261109-ds1   ← 唯一入口

web/js/main.js (268 行)
web/js/router.js (181 行)
  ROUTES = { overview: { render, destroy, title, subtitle, eyebrow }, ... }
```

**路由表结构**：每页一个对象，含 `render` / `destroy` / `title` / `subtitle` / `eyebrow`。**没有 `path` 字段**——路由 key 就是 hash 路径。

### 1.4 测试对新代码的依赖（切页时会断的地方）

**59 个测试文件，23 处直接读 `web/` 源码，涉及 10 个文件**：

```
web/assets/app.css                    ← 我加过 CSS 断言（二维码 160×160）
web/js/components/login-ui.js         ← 4 条契约（LOGIN_RELAY_SELECT_ID 等）
web/js/components/oauth-flow.js       ← 2 条契约（options.extraFields / relaySelectId）
web/js/components/paste-oauth.js      ← 1 条（relayId: selectedRelayId()）
web/js/endpoint-url.js                ← 3 条（location?.origin 等）
web/js/icons.js                       ← 1 条（opendesign: { label: "OpenDesign"）
web/js/pages/accounts.js              ← 11 条（含 id="ch-relay"、data-od-session 等）
web/js/pages/console-pages.js         ← 1 条（三个状态字符串）
web/js/pages/overview.js              ← 2 条（gatewayOpenAIBaseUrl、无 127.0.0.1）
web/js/pages/settings.js              ← 4 条（setting-loop-retry / loop-guard 等）
```

**这是方案必须回答的第二个问题**：删旧代码 = 断 23 条测试契约。

---

## 二、三个必须回答的问题

### 2.1 路由怎么分配？（旧页面怎么办）

**方案：不共存。按页面逐个替换，同一个 hash 路径前后指向不同实现。**

```
#/accounts
  切换前 → ROUTES.accounts.render = renderAccounts（旧 pages/accounts.js）
  切换后 → ROUTES.accounts.render = renderAccountsNew（新 pages-v2/accounts.js）
```

**理由**：
- 若新旧用不同 hash（`#/accounts` vs `#/accounts-next`），**两套页面并存 = 又回到「灰度」**
- 用户看到的是同一个 `#/accounts`，实现换了但入口不变 —— **这才叫「直接替换」**

**具体做法**：`router.js` 的 `ROUTES` 表里每页加一个 `impl` 字段（`"old" | "new"`），切换时改这一行。

### 2.2 切换粒度：一次切三页，还是逐页切？

**方案：逐页切，一次一页。**

**理由**：
```
① 一次切三页 → 出问题要同时回滚三页，定位困难
② 逐页切 → 每页独立验证（41/41、首屏行数、六项数字），失败只回滚一页
③ git 就是回滚机制 —— 不需要保留旧代码做「备份」
```

**但有一个例外**：`accounts` 是 3,903 行、含 41 provider 登录卡，**它的切换必须分两步**：
```
accounts-a：切换「账号表 + 展开行 + 分页」（步骤 1/2 的成果）
accounts-b：切换「添加账号弹层 + 登录卡」（步骤 3 的成果）
```
**中间态**：新账号表 + 旧弹层（弹层仍用 `openAuthModal` 的旧实现）。**这是唯一允许的短暂「新旧混用」，因为它同一个页面内的两个区域，不涉及路由层。**

### 2.3 旧代码什么时候删？

**方案：每切一页删一页对应的旧文件。**

```
切 overview  → 删 pages/overview.js（239 行）
切 accounts  → 删 pages/accounts.js（3,903 行）
切 settings  → 删 pages/settings.js（360 行）
切 console 工厂→ 删 pages/console-pages.js（891 行）
...
```

**理由**：
```
① 代码库永不出现「两套 accounts 页并存」
② git 提供回滚（revert 那个 commit 就恢复旧文件）
③ 保留旧代码 = 下次改动时不知道该改哪一份（这是「灰度」的慢性病）
```

### 2.4 回滚方案

**git revert 就是回滚。** 每页切换是一个独立 commit（含「新文件 + 改 router 一行 + 删旧文件」），
出问题 `git revert <sha>` 即恢复。

**但有一个前提**：**删旧文件前必须先让 23 条契约测试不再依赖它。** 见第三节。

---

## 三、测试契约的处理（这是方案里最硬的一块）

**23 处契约读 `web/` 源码，其中 17 处读的是「将被删的旧文件」**：

| 文件 | 契约数 | 切页后 |
|---|---|---|
| `pages/accounts.js` | 11 | **会断** |
| `pages/settings.js` | 4 | **会断** |
| `pages/overview.js` | 2 | **会断** |
| `pages/console-pages.js` | 1 | **会断** |
| `components/login-ui.js` | 4 | 若沿用 → 不断 |
| `components/oauth-flow.js` | 2 | 若沿用 → 不断 |
| `components/paste-oauth.js` | 1 | 若沿用 → 不断 |
| `endpoint-url.js` / `icons.js` / `app.css` | 5 | 沿用 → 不断 |

### 3.1 三条处理策略（需你选）

**策略 A：新代码照旧满足契约（推荐）**
```
新页面里保留契约要求的字符串：
  · id="ch-relay" / data-od-session / data-od-save（accounts）
  · setting-loop-retry / setting-loop-guard（settings）
  · gatewayOpenAIBaseUrl（overview + settings）
  · 三个状态字符串（console-pages）
→ 测试一行不改，契约继续有效
代价：新代码要带上这些「历史锚点」，即使设计上想改名
```

**策略 B：改测试（同步更新契约）**
```
切一页 → 改那一页对应的契约断言（新选择器 / 新 id）
代价：每切一页要改 1–4 条测试；契约的含义从「旧锚点」变成「新锚点」
风险：改测试 = 可能把「测试适配实现」误当成「实现通过测试」
```

**策略 C：保留旧文件只用于契约（不删）**
```
切页面 → 旧文件保留，但不再被 router 引用
代价：代码库长期有两套（正是我们要避免的）
```

**我推荐 A**，理由：
```
① 那些 id / data-* 是**产品契约**（`#ch-relay` 是「自定义渠道的出网通道选择器」，
   测试锁住的是「这个功能存在」，不是「这个 class 名」）
② 新页面上保留同样的 id 不违反设计语言（id 不是视觉）
③ 测试零改动 = 契约在切换前后都有效 = 真正的「行为等价」证明
```

### 3.2 但策略 A 有一个例外

`pages/accounts.js` 的 11 条契约里有 3 条**不是 id，而是「代码片段」**：
```
/apiPost("/api/accounts", {…relayId: currentLoginRelayId(IMPORT_RELAY_SELECT_ID) || cpaLoginRelayId()})
/ZCODE_PLAN_PROVIDERS = new Set([...])
/if (rawIsJwt) {/
```

**这 3 条锁的是「实现细节」而非「产品契约」。** 新代码重构后这两段逻辑会搬到 `flows/` 或 `data/` 里，**断言必须跟着搬到新文件**。

**所以真正的策略是 A+B 混合**：
```
· 「产品契约」（id / data-* / 状态字符串）→ 策略 A（新代码保留）
· 「实现细节」（正则代码片段）→ 策略 B（断言跟着逻辑搬到新文件）
```

---

## 四、13 页骨架（新代码的目录结构）

### 4.1 目录

```
web/js/
  core/            新增：api / store / router / dom / toast 的新版
  data/
    channels.js    已有（41 provider）
  flows/
    state.js       已有（9 类流程状态机）
  ui/
    auth-card.js   已有（模板 + 6 primitives）
    auth-builders.js 已有（9 类构造器）
    auth-modal.js  已有（弹层 B）
    page-head.js   新增（第 12 组组件的 JS 版）
    strip.js       新增（数据带）
    card.js        新增（卡片 / 表单行 / 分组标题）
    table.js       新增（账号表 / 日志表通用）
    chip.js        新增（渠道筛选）
    pager.js       新增（分页器）
    state.js       新增（空态 / 骨架 / 错误态）
  pages-v2/        新增：13 页
    overview.js  accounts.js  settings.js  relays.js  models.js
    groups.js    logs.js      lab.js       console-pages.js
```

**为什么 `pages-v2/` 而不是直接 `pages/`**：
```
① 切换期间两套并存（这是唯一允许并存的阶段，因为切换是逐页的）
② 全部切完后 `pages/` 删空 → `pages-v2/` 改名 `pages/`（一次 git mv，不产生新内容）
```

### 4.2 每页的骨架（统一 4 段）

```js
// pages-v2/<page>.js
export const meta = { title, subtitle, eyebrow };   // 供 router 显示
export function render(target) { /* 渲染 */ }
export function destroy() { /* 清理定时器 / 订阅 */ }
```

**与旧 `router.js` 的 `ROUTES` 结构兼容**（旧的是 `{ render, destroy, title, subtitle, eyebrow }`），
所以切换时 router 只需改一个字段。

### 4.3 剩余 10 页的工作量估算

| 页 | 旧行数 | 新预估 | 依据 |
|---|---|---|---|
| relays | 632 | ~450 | 中继 CRUD + 部署进度（`deploy-progress.js` 97 行要搬） |
| models | 844 | ~550 | 折叠列表 + 模型目录 |
| groups | 566 | ~400 | 分组 CRUD |
| logs | 908 | ~600 | 双表 + 统计 + `<details>` |
| console-pages ×5 | 891 | ~650 | 工厂 + 5 页配置 |
| lab | 1,086 | ~750 | 4 个开关组 + 注入配置 |
| **合计** | **4,927** | **~3,400** | |

**加上三页的接入层（~400 行）和新 core（~500 行），总量约 4,300 行。**

---

## 五、执行顺序（建议）

```
阶段 A：core 层 + 三页接入（不动 router 之外的旧文件）
  A1  web/js/core/          api / store / dom / toast / router 新版
  A2  pages-v2/overview.js  接入真实数据
  A3  router.js 加 impl 字段，overview 切 new
  A4  验证：13 项数字 + ui-audit 65 条 + 首屏行数
  A5  删 pages/overview.js

阶段 B：settings（最简单，验证切换流程）
  B1  pages-v2/settings.js
  B2  切 router + 删旧文件
  B3  验证

阶段 C：accounts（最难，分两步）
  C1  账号表 + 展开行（步骤 1/2）→ 切 router 的 accounts-a
  C2  添加账号弹层 + 登录卡（步骤 3）→ 拼进整页
  C3  验证 41/41 + 9/9 + 首屏行数
  C4  删 pages/accounts.js + 搬迁 3 条实现细节契约

阶段 D：剩余 7 页 + console 工厂（每页一 commit，抽样审）
  D1 relays  D2 models  D3 groups  D4 logs
  D5 console-pages（5 页一次，因为是一个工厂）
  D6 lab

阶段 E：收尾
  E1  pages-v2 → pages（git mv）
  E2  删 components/ 里已被 flows/ 替代的文件
  E3  整体回归：442+ 测试 + ui-audit 65 条 + check-provider-cards
```

---

## 六、风险与对策

| 风险 | 概率 | 对策 |
|---|---|---|
| `accounts` 切换后 41/41 掉到 39/41 | 中 | 每次切换后跑 `check-provider-cards --mode demo`（新页）+ `--mode old`（对照） |
| 23 条契约测试在切页后变红 | **高** | 按第三节策略 A+B 区分处理；每次切页后跑 `npm run check:frontend` |
| 新 core 与旧 core 行为不一致（如 `apiGet` 的错误处理） | 中 | 新 core 先只新增文件，不改旧 `api.js`；切换时逐页对照 |
| `console-pages` 工厂重构后 5 页行为不一致 | 中 | 一页一页切（工厂支持 `impl` 逐页开关），不是一次切 5 页 |
| 切换期间用户看到「半新半旧」 | **必然** | 逐页切换，每页内部一致；跨页风格差异可接受（同一套设计语言） |
| 删旧文件后无法对比 | 低 | git 提供历史；对照用 `.cache/` 快照 |

---

## 七、需要你确认的四点

```
① 策略选择：测试契约用「A 保留产品锚点 + B 搬迁实现细节断言」，确认？
② 目录名：新页面放 pages-v2/（全部切完后 git mv 成 pages/），确认？
③ 切换粒度：逐页切、每切一页删一页旧文件，确认？
④ accounts 分两步切（账号表 / 弹层），确认？
```

**另外一件想请你定**：
```
阶段 D 的 7 页，你要不要「每页都出方案再动手」？
还是「按阶段 A–C 已验证的语言直接做，每 1-2 页一 commit，你抽样审」？
```
**我倾向后者** —— 阶段 A–C 会把设计语言和切换流程都验住，D 阶段是同语言复制。
