# 前端重写交付摘要

> **这份文档回答用户最初的问题**：「页面为什么怪？功能是否完善？怎么证明？」

---

## 一、做了什么

**13 页全部从旧实现迁移到新设计语言**（`web/js/pages/*` → `web/js/pages-v2/*`），
旧实现 **203KB 全部删除**（`web/js/pages/` 目录已清空）。

| 页面 | 新文件 | 类型 | 说明 |
|---|---|---|---|
| overview | `pages-v2/overview.js` | 概览 | 只读卡片 |
| accounts | `pages-v2/accounts.js` | 复杂混合 | 41 provider × 98 委托，最复杂的一页 |
| apikeys | `pages-v2/apikeys.js` | 混合 | 列表 + 创建表单 |
| quotas | `pages-v2/quotas.js` | 列表 | 6 口径分支 |
| relays | `pages-v2/relays.js` | 列表 + 组件 + SSE | Clash 面板原样保留 |
| models | `pages-v2/models.js` | 混合 | 列表 + 分组 CRUD |
| groups | `pages-v2/groups.js` | 混合 | 分组列表 + 成员管理 |
| logs | `pages-v2/logs.js` | 列表 + 统计 | 3 饼图 + 趋势 + 热力 |
| lab | `pages-v2/lab.js` | 配置 | 多面板 + 2 保存条 |
| settings | `pages-v2/settings.js` | 配置 | — |
| tasks-schedule | `pages-v2/tasks-schedule.js` | 列表 + 表单 | 从 891 行工厂拆出 |
| tasks-logs | `pages-v2/tasks-logs.js` | 纯列表 | 同上 |
| system-logs | `pages-v2/system-logs.js` | 终端 | SSE 实时行流 |

**同时抽出的纯函数模块**（可单测）：
```
web/js/models-utils.js     9 个（免费判定 / 排序 / 覆盖率 / 搜索）
web/js/console-utils.js    7 个（状态分组 / 筛选匹配 / 级别过滤 / 时间换算）
web/js/core/api.js         + subscribeSse（SSE 订阅器）
```

---

## 二、怎么验证的（八层）

| 层 | 命令 | 数量 | 验什么 |
|---|---|---|---|
| ① 单元测试 | `node --test` | **565 条** | 含 60+ 纯函数单测（免费判定 / 排序规则 / 速度口径 / 状态分组 / 时间换算 …） |
| ② 产品契约 | `check-frontend-contract.mjs` | **52 条** | 端点路径 / 文案 / DOM 钩子 |
| ③ 页面生命周期 | `check-page-lifecycle.mjs` | **13 页** | 每次 render 新建 controller + destroy abort（拦「listener 跨页累积」） |
| ④ 样式归属 | `check-demo-css.mjs` | 0 缺件 · 0 泄漏 | 拦「组件样式只写在 demo 页」 |
| ⑤ 回归护栏（静态+纯函数） | `check-regression.mjs` | **8 项** | 单根节点 / 可疑用法 / 折叠 CSS / 纯函数 / 护栏 git 跟踪 |
| ⑥ 回归护栏（浏览器） | `check-regression-browser.mjs` | **3 项** | 折叠子元素真隐藏 / 首屏行数 / 全站宽度一致 |
| ⑦ provider 可达性 | `check-provider-cards.mjs` | 卡片 41/41 · 登录 35/35 · 导入 5/5 | 三层指标分列，不混为一谈 |
| ⑧ 生产冒烟 | `smoke-prod.mjs` | **13 / 13** | 无错误 / 数据带格数 / 宽度 / 功能链路 |

**另外两份清单**：
```
docs/regression-guards.md     23 条「历史上修过、重写会回归」的清单（每条五要素 + 执行位置）
docs/verification-pitfalls.md 73 条「怎么验」的方法论坑
```

---

## 三、关键数字

### 3.1 迁移成本

```
总成本  59+ 轮 / 13 类缺口
单页均值 4.5 轮 / 1 缺口
例外    accounts 20+ 轮（自身复杂度：3902 行 / 41 provider / 98 委托）
        logs 9 轮（details 几何未归零 + CSS 回归）
```

### 3.2 缺口分布

| 缺口类型 | 出现次数 | 代表案例 |
|---|---|---|
| CSS 缺失（组件类没在 app.css 里） | 4 | relays 31 个 / models 58 个 / logs `.logs-err` |
| 历史修复回归 | 3 | 折叠头被 logo 撑到 34px / details 几何未归零 ×2 |
| 全局布局缺陷 | 1 | `.main` 缺 flex 规则 → 页面宽度由内容决定 |
| 状态/数据源不一致 | 3 | state/DOM 漂移 / statusClass 字段名 / statusGroup 漏三状态 |
| 假功能按钮 | 1 | accounts 的 3 个按钮已清掉 |

### 3.3 生产验证

```
13 / 13 页：无 console 错误、数据带格数正确、宽度 === 视口 − 244、功能链路可用
部署：app.css 104586 字节 · pages-v2 13 个文件 · pages/ 0 个 .js
```

---

## 四、**不能证明的**（交付诚实度）

> 🔴 下面三件事**没有被验证**。它们在「本地全绿 + 生产冒烟 13/13」之外，
> 需要人工操作或专门的测试环境。

### 4.1 真实上游登录

```
未验证：OAuth 跳转 / 设备码 / 短信验证码 / 扫码登录的**真实成功路径**。
为什么不能自动验：
  · 需要真实账号凭据与真人操作（扫码、收短信）
  · 「登录可用 35/35」证明的是「请求发得对」，不是「上游一定登录成功」
    —— 这个区别在 check-provider-cards 的输出里已分列
需要：每个 provider 人工点一次登录
```

### 4.2 面板登录闸门本身

```
未验证：panelAuth 的登录流程（生产 /api/auth/status → authenticated:false）。
为什么没验：冒烟脚本没有面板密码，改为改写该接口响应跳过 UI 登录框。
影响：冒烟验证的是「登录之后页面是否正常」，不验证「登录本身是否正常」。
需要：用真实面板账号密码走一次登录流程
```

### 4.3 性能

```
未验证：首屏加载时间 / 交互延迟 / 大列表滚动性能。没有做任何量化。
已知量级：accounts 47 条、logs 200000 条、quotas 595 行 —— 但没测耗时。
```

### 4.4 还有一项：跨浏览器

```
未验证：只在 Chrome（Playwright 用的本地 Chrome）上验过。
未测 Safari / Firefox / 移动端真机。
移动端断点只在 Playwright 里改 viewport 模拟过（390×844），不是真机。
```

---

## 五、这次重写和上一次的区别

```
用户第 5 次说「页面丑」时，这次没有继续调样式，而是先量：

  实测 13 页里 8 页混用两套组件系统（.pnl 与 .card 同时存在）
  → 不是「配色不好看」，是「两套设计语言混着用」
  → 用户决定「全部重写」

重写前先建护栏（6 个 check + 73 条坑清单 + 23 条回归护栏），
再迁移 13 页。

如果顺序反过来（先迁完再补护栏），13 页会有多少静默回归无法估计 ——
本轮实测：13 类缺口里有 4 类是「新代码有 bug 但指标全绿」，
它们全靠护栏抓出来。
```

> 🟢 **顺序：先建「能证明它对不对」的机制，再做「让它对」的改动。**
>
> 反过来的代价无法估计 —— 因为你不知道自己破坏了多少东西。
