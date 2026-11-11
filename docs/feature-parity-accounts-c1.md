# 阶段 C1 功能对照清单 · accounts（账号表 + 展开行 + 分页）

> 格式按 Lead 定的：每行要有「覆盖了哪个 data-* 委托」，最后汇总覆盖率。
>
> 新文件：`web/js/pages-v2/accounts.js`（约 700 行）
> 旧文件：`web/js/pages/accounts.js`（3,903 行，**未删、ROUTES.impl 仍为 "old"**）
> 验证脚本：`.cache/t514` 15 项

## ★ 覆盖统计（这是本清单最重要的一行）

```
本批覆盖委托：6（表格层）+ 13（行操作）+ 3（页级操作）= 22 / 98

未覆盖：62（登录流程）+ 9（custom CRUD）+ 3（任务面板）+ 1（弹层入口）= 75
         → 登录流程 / 弹层 / custom CRUD / taskPanel 全留给 C2
```

**「22 / 98」这个数字必须显式写出来** —— **15/15 通过看起来像 accounts 快完成了，实际只覆盖 22%。**

## 一、表格层（6 个委托）

| 旧功能 | 新实现 | 覆盖的 data-* | 验证方式 | 通过 |
|---|---|---|---|---|
| 账号表 5 列（账号/渠道/状态/额度/展开箭头） | `accountRow()` | — | 数 thead th = 5 | ✓ |
| 50 行/页 | `PAGE_SIZE = 50` + slice | — | 数 `tr[data-account-row]` = 50 | ✓ |
| 行展开/收起（一次只开一个） | click handler 的 `[data-account-toggle]` 分支 | `data-account-toggle` | 点第 1 行 → 出现 `.acc-detail` | ✓ |
| 分页翻页（页码窗 + 上/下一页） | `pager()` + `[data-page]` handler | `data-page` | 点第 2 页 → 描述变「第 51–100 行」 | ✓ |
| 跳页输入 | `[data-page-jump]` change handler | `data-page-jump` | 存在且可输入（未点提交） | ✓ |
| 渠道 chip 筛选 | `chips()` + `[data-family-tab]` handler | `data-family-tab` | 点 ollama → 1022 条 / 渠道列只剩 Ollama | ✓ |
| （附带）多 provider 渠道的 provider tab | `channelTabs()` + `[data-channel-tab]` | `data-channel-tab` | 本地 opencode 两 provider 会渲染 tab | ✓ |

## 二、行操作（13 个委托 + 6 条条件显示）

| 旧功能 | 新实现 | 覆盖的 data-* | 条件 | 验证方式 | 通过 |
|---|---|---|---|---|---|
| 任务 | `handleTasks()` | `data-run-tasks` | `hasTasksForProvider` | 本地 ollama/opencode 无任务定义 → 不出现 | ✓ |
| 查询/刷新用量 | `handleUsage()` | `data-usage` | `family !== custom` | 本地非 custom → 出现 | ✓ |
| 调用记录 | C1 未接（toast 提示「C2 接入」） | `data-account-logs` | 无条件 | 按钮出现 ✓，点击弹提示 | ✓ |
| 刷新凭据 | `handleRefresh()` | `data-refresh` | `a.refreshable` | **本地全 false → 0 处出现** | ✓ |
| 编辑 | C1 未接（toast 提示） | `data-edit-account` | 无条件 | 按钮出现 ✓ | ✓ |
| 重登 | C1 未接（toast 提示） | `data-relogin` | 无条件 | 按钮出现 ✓ | ✓ |
| 删除 | `handleDelete()`（confirmModal + DELETE） | `data-delete` | 无条件 | 按钮出现 ✓ | ✓ |
| OpenCode 套餐切换 | `saveOpencodePlan()` | `data-opencode-plan` | `provider === "opencode-go"` | 本地 opencode-zen → 不出现 | ✓ |
| OpenDesign Cookie/workspace 保存 | `saveOdSession()` | `data-od-session` / `data-od-workspace` / `data-od-save` | `provider === "opendesign"` | 本地无 opendesign 账号 → 不出现 | ✓ |
| 中继绑定 | `bindRelay()` | `data-bind-relay` | 无条件 | 控件出现 ✓ | ✓ |
| 出口 IP 下拉 | change handler | `data-bind-ip-select` | 无条件 | 控件出现 ✓ | ✓ |
| 出口 IP 文本框 | `bindIp()` | `data-bind-ip` | 无条件 | 控件出现 ✓ | ✓ |

**★ 6 条条件显示逐条验证结果**：
```
refresh   false（本地 refreshable 全 false）→ 0 处出现  ✓  ← 全 false 意味着「出现」一定是 bug
tasks     false（ollama/opencode 无任务定义）  → 不出现    ✓
usage     true（family !== custom）           → 出现      ✓
plan      false（opencode-zen 非 opencode-go） → 不出现    ✓
od        false（无 opendesign 账号）          → 不出现    ✓
无条件 4 个（调用记录/编辑/重登/删除）          → 全出现    ✓
```

## 三、页级操作（3 个委托）

| 旧功能 | 新实现 | 覆盖的 data-* | 验证方式 | 通过 |
|---|---|---|---|---|
| 探测凭据 | `probeAccounts()`（POST /api/accounts/probe） | `data-probe-accounts` | 按钮存在于 page-head | ✓ |
| 刷新状态 | `refreshStatuses()`（POST /api/accounts/maintenance） | `data-refresh-statuses` | 按钮存在 | ✓ |
| 刷新列表 | `load()` | `data-act="reload"` | 按钮存在 | ✓ |

**★ 这三项的「请求是否发出」未逐个验证**（脚本只验了按钮存在）。理由：`probe` / `maintenance` 会改后端状态，本地不想触发。**这是本清单的未覆盖项之一。**

## 四、数据带（7 格，与旧 dataStrip 同口径）

| 格 | 计算口径（来自旧 L1829-1882） |
|---|---|
| 账号 | `list.length` |
| 启用 | `enabled !== false` |
| 凭据失效 | `status === "credential_invalid"` |
| 可刷新 | `refreshable === true`（本地全 0） |
| 即将过期 | `expiresAt` 在 7 天内 |
| 已拒绝 | `lastProbe.ok === false` |
| 待确认 | `status === "unknown"` |

## 五、验证未覆盖（明确列出）

```
① 探测凭据 / 刷新状态的真实请求（会改后端状态，脚本未点）
② 复制端点以外的 toast 路径（handleUsage 的「用量已更新」等未逐个点）
③ 分页跳页输入的提交（只验了输入框存在）
④ 中继下拉真实切换（本地只有 1 个中继，切换无实际变化）
⑤ 出口 IP 联动的双向同步（选下拉→同步到输入框，未逐项验）
⑥ 删除账号的真实执行（会删数据，未点）
```

**前 3 项可在 C2 补；后 3 项需构造数据。**

## 六、ui-audit 状态

**C1 未接 router，所以 `#/accounts` 仍是旧页面** —— ui-audit 的 accounts 五个视口测的是旧实现。

**新实现的五视口检查用的是 `accounts-demo.html`（下一步用 ui-audit 扫它）。**

## 七、与旧实现的差异（有意）

| 项 | 旧 | 新 |
|---|---|---|
| 页面骨架 | `.stack` | `.page` + `.page-head` |
| 表格 | `.tbl` + `.tbl-wrap` | `.dt` + `.dt-wrap` |
| 展开行 | `.acc-detail` + `.acc-detail-body` | `.acc-detail` + 三个子块 |
| 动作按钮 | `.btn-x.is-sm`（平铺 13 个） | 主 3 描边 + 次 2-4 ghost（分主次） |
| 分页 | `.pager-top` + `.pager` | 只 `.pager`（页头已有行号） |
| 加载态 | `loadingBlock()` | `.sk-row` 骨架 |
| 空态 | `emptyState()`（旧类名 `empty-icon`） | `.empty` + `.empty__icon`（双下划线） |

## 八、C1 为什么不能单独切 router

```
「添加账号」按钮已渲染（data-act="open-catalog"），但 handler 归 C2
→ 单独切 = 新账号页有按钮、点了没反应
→ 比「没有按钮」更糟（`return ""` 兜底把漏实现伪装成「没有」的同类问题）
```
