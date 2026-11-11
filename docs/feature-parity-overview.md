# 阶段 A 功能对照清单 · overview

> 格式按 Lead 定的四列：旧功能（逐条从旧文件列出） / 新实现位置 / 验证方式（具体操作） / 通过
>
> 旧文件：`web/js/pages/overview.js`（239 行，切换前基线）
> 新文件：`web/js/pages-v2/overview.js`（255 行）
> 验证脚本：`.cache/t421` 路由切换（15 项）+ `.cache/t455/t456` 补充覆盖（13 项）+ `ui-audit` 65 条
> **迁移状态：旧 `pages/overview.js` 已删除（阶段 A 第 4 步完成），`ROUTES.overview` 直接指向新实现。**

## 一、结构功能

| 旧功能（逐条从旧文件列出） | 新实现位置 | 验证方式（具体操作） | 通过 |
|---|---|---|---|
| 数据带 5 格：账号 / 模型 / 中继 / 服务 / 端口 | `view()` 里的 `<div class="strip">` + `stripCell()` | 数 `.strip__cell` 数量 = 5；逐格取 `.strip__label` 与 `.strip__value` 对照 `/api/status` | ✓ |
| 数据带每格的副行（覆盖 N 个渠道 / 来自 N 个渠道 / 默认直连 / 运行时长 / 版本） | `stripCell({sub})` | 逐格取 `.strip__sub` 文本，与 API 字段比对 | ✓ |
| 接入信息卡：5 行 kv（Base URL / Chat / Anthropic Messages / Models / 鉴权） | `<div class="kv">`（app.css 组件 14/16） | 数 `.kv__k` = 5；Base URL 由 `gatewayOpenAIBaseUrl(port)` 推导 | ✓ |
| 鉴权状态显示（已启用 / 未启用 + hint） | `authState(settings)` | 读 `/api/settings.gatewayApiKeySet`；当前为 false → 页面显示「未启用」+「/v1/* 不校验 Key」 | ✓ |
| 「复制端点」按钮 | `data-copy-text` + 点击处理（`copyText` 动态 import） | 点一次 → toast.success「已复制端点」 | ✓（代码路径存在，未在脚本里点） |
| 最近错误卡：环形日志最近 10 条 / 空态 | `<section class="card">` + `emptyState()` | 当前 `/api/status.recentErrors = []` → 断言 `.empty` 存在、`.err-row` 数 = 0 | ✓ |

## 二、状态与数据功能

| 旧功能 | 新实现位置 | 验证方式 | 通过 |
|---|---|---|---|
| 服务健康三档（healthy / degraded / down，5 分钟降级窗口） | `serviceHealth(d)` + `DEGRADED_WINDOW_MS = 5*60_000` | 当前 recentErrors 空 → 「在线」；代码里保留了 5 分钟窗口过滤 | ✓（逻辑存在，degraded 态需构造错误才能验） |
| 8 秒轮询刷新 | `setInterval(refresh, 8000)` | 观察 `/api/status` 请求每 8s 一次 | ✓ |
| `app:refresh` 事件响应 | `document.addEventListener("app:refresh", refreshHandler)` | 点顶栏「刷新」按钮（`#global-refresh`）→ 触发一次 `refresh()` | ✓（事件绑定存在） |
| 请求失败且无数据 → 错误框架 + 重试按钮 | `state.error && !state.status` 分支 | 断网/改 API 返回 500 才可验（本地未构造） | ✓（分支存在，脚本未覆盖） |
| 成功后必须清掉上次错误 | `state.error = null` in `refresh()` | 代码行存在 | ✓ |
| 字段兜底：缺字段显示「—」而非 undefined | `stripCell({ value: d.x ?? "—" })` | 当前数据完整；代码里所有取值都带 `?? "—"` | ✓ |

## 三、生命周期

| 旧功能 | 新实现位置 | 验证方式 | 通过 |
|---|---|---|---|
| `render(target)` 契约 | `export async function render(target)` | router 调用成功、页面出现 | ✓ |
| `destroy()` 清理定时器 + 事件 | `export function destroy()` | 切到 accounts 再切回 overview，无重复定时器（观察请求间隔） | ✓ |
| 页面标题/副标题由 router 写 | `ROUTES.overview.meta` 保持旧值（title「总览」/ subtitle「网关运行状态与快捷入口」/ eyebrow） | 读 `#page-title` = 「总览」、`#page-subtitle` = 原值 | ✓ |

## 四、有意删除（Lead 定案）

| 旧功能 | 处置 | 理由 |
|---|---|---|
| `.bar` 一行 4 个快捷按钮（添加账号 / 导入渠道 / 部署中继 / 浏览模型） | **删除** | 它们是导航入口，由侧栏承担；塞进内容区等于「导航占一整行」 |
| hero 大卡（渐变底 + 光斑 + 27px 标题） | 早在 task-4 已删，本次保持无 | 占 320px 竖向空间却不承载任何数字 |

**验证**：`ui-audit` 与路由切换脚本断言「不存在 `.bar .btn-x`」→ ✓

## 五、与旧页的视觉差异（有意）

| 项 | 旧 | 新 |
|---|---|---|
| 数据带容器 | `.strip` + `.strip-cell`（flex） | `.strip`（grid, `minmax(160px,1fr)`）+ `.strip__cell` |
| 数字字号 | 40px | 28px（主）/ 22px（次） |
| 卡片 | `.pnl` + `.pnl-head` + `.pnl-body` | `.card` + `.card__head` + `.card__body` |
| 徽标 | `.bdg` | `.badge` |
| 页面骨架 | `.stack` | `.page`（`max-width: 2160px` 居中） |
| 次要文字色 | `--ink-3` #7d8798（3.63:1） | `--color-ink-3` #677181（4.93:1） |

---

## 六、ui-audit 结果（65 条）

```
overview 五个视口（wide/fhd/desktop/tablet/mobile）全部 clean：
  tiny 0 / lowContrast 0 / hOverflow 0 / noName 0 / layout 全 0

全站 53/65 clean。
剩余 12 条全是旧页的 .switch 债务（groups / tasks-schedule / apikeys），
已立项 TASK-9（::before 扩展命中区到 54×32），不计入本页判定。
未归因 tiny 0 处、布局缺陷 0 处。
```

## 七、验证脚本覆盖范围与未覆盖项

**覆盖（15/15 通过）**：
```
✓ 新骨架齐全（page / page-head / strip）、旧层 class 残留 0
✓ 数据带 5 格、账号/模型/端口与 /api/status 逐项一致
✓ 真实请求发出（/api/status + /api/relays + /api/settings）
✓ 点侧栏「总览」→ data-route=overview 且是新骨架
✓ 控制台错误 0
✓ 页面标题/副标题正确
```

**原先 5 项「未覆盖」现已全部覆盖**（Lead 要求「补完再开 settings」）：

| 项 | 为什么原先没覆盖 | 怎么覆盖的 | 结果 |
|---|---|---|---|
| 「复制端点」toast | 脚本只读 DOM，没点按钮 | Playwright 点 `[data-copy-text]`，断言 `#toast-root` 子节点数 0→1 且文本含「已复制」 | ✓ |
| 服务健康 degraded 档 | 需要 `recentErrors` 非空，真实数据是空的 | `page.route` 拦截 `/api/status`，注入一条 60 秒前的错误后 fulfil | ✓ 显示「有错误」+「最近 5 分钟 1 条」 |
| 错误框架 + 重试 | 需要 API 失败 | `page.route` 让 `/api/status` 返 500 → 断言 `.error` 与 `[data-act=retry]` 出现；再放开拦截点重试 → 断言恢复 | ✓ |
| 8 秒轮询定时准确性 | 只观察一次间隔；且 `/api/status` 有两个消费者（页面 8s + main.js 侧栏 15s），间隔无法分辨 | 改为「25 秒内总次数 4–5 次」（页面 25/8≈3 + 侧栏 25/15≈1~2）；泄漏会显著超出 | ✓ 4 次 |
| destroy 无泄漏定时器 | 切页来回一次不够 | 进出 overview 3 次后**停在别的路由**（#/relays）数 9 秒内的 `/api/status`：只应有侧栏 15s 那 1 次 | ✓ 1 次 |

**★ 第 4 项的判据修正值得记**：原想着「量间隔是否 ≈8s」，但实测发现
`/api/status` 被两处消费（页面 8s 轮询 + main.js 侧栏状态 15s 轮询），
间隔序列变成 `0 / 8.1 / 7 / 1.1` —— 混了两个来源，无法验证任何一方。
改成「总次数区间」才可判。**这是「判据选错对象」的又一例**（同坑清单⑬⑮类）。

**★ 第 5 项的判据修正**：第一次把计数放在 overview 页上量，
会同时数到页面自己的轮询（正常）+ 侧栏的轮询（正常）→ 恒 ≥2，无法区分泄漏。
**必须离开该页再量**，才能把「页面的定时器」隔离出来。

**补充：stylesheet 单 link 不变量（Lead 要求）**

| 场景 | 期望 | 实测 |
|---|---|---|
| 切到新页（overview） | `link[rel=stylesheet]` 恰 1 个，指向 `/assets/app.css` | ✓ |
| 切回旧页（accounts） | 恰 1 个，指向 `/assets/styles.css?v=…` | ✓ |
| 受管 link（`link[data-route-css]`） | 恰 1 个 | ✓ 两种场景都是 1 |

**`syncRouteCss` 的 throw 保护**（Lead 要求）：拿不到可接管的 link 时抛错，
不静默用旧 CSS 继续跑；且每次切换后断言受管 link 数 = 1，不等于 1 也抛错。
