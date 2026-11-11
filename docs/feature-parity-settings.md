# 阶段 B 功能对照清单 · settings

> 格式同 overview 的四列：旧功能 / 新实现位置 / 验证方式 / 通过
>
> 旧文件：`web/js/pages/settings.js`（360 行，已删除）
> 新文件：`web/js/pages-v2/settings.js`（394 行）
> 验证脚本：`.cache/t492` 运行时验证 18 项 + `.cache/t483` 五视口 audit + `ui-audit` 65 条

## 一、六卡片（功能结构）

| 旧功能 | 新实现位置 | 验证方式 | 通过 |
|---|---|---|---|
| 安全模型卡（一段说明，无字段） | `cardSecurity()` | 数 `.card` = 6；该卡有 desc 与 hint 段 | ✓ |
| 面板登录卡：用户名 / 密码 / 启用开关（3 行） | `cardPanelAuth()` | 断言 `#panel-username` / `#panel-password` / `#panel-enabled` 三者存在、可见、有 label | ✓ |
| 系统日志卡：保存时长（1 行） | `cardSystemLog()` | 断言 `#setting-system-log-retention` 存在、可见、可交互 | ✓ |
| 路由卡：默认中继 / 默认 provider / 仅分组 / 循环守卫 / 重试次数（5 行） | `cardRouting()` | 5 个 id 逐个断言存在、可见、有 label 与 hint | ✓ |
| 运行信息卡：版本 / 端口 / 运行时长 / 数据目录 / 中继模式（5 行 kv） | `cardRuntime()` | 数 `.kv__k` = 5；`formatUptime` 本地实现 | ✓ |
| API 端点卡：Base URL / Chat / Models（3 行 kv）+ 复制按钮 | `cardEndpoints()` | 3 行 kv + `data-copy-text` 按钮；Base URL 由 `gatewayOpenAIBaseUrl(port)` 推导 | ✓ |

## 二、保存链路（Lead 的三条运行时验证）

| 项 | 验证方式 | 结果 |
|---|---|---|
| 控件存在 | 8 个 id 逐个 `querySelector` | ✓ 全部存在 |
| 控件可见 | `getBoundingClientRect` 宽高 > 0 且 visibility/display 正常 | ✓ 全部可见（200×32 / 44×32 / 319×32） |
| 控件可交互 | `!disabled && !readOnly` | ✓ 全部可交互 |
| 有可见 label | 读 `.field-row__text` 文本 | ✓ 8 个都有（如「重试次数」「循环守卫」） |
| 有说明文字 | 读 `.field-row__hint` 文本 | ✓ 8 个都有 |
| 改值 → 保存 → toast | 改 `#setting-system-log-retention` 24→25，点保存，断言 toast 含「已保存」 | ✓ |
| 真的写进后端 | `GET /api/settings` 断言 `systemLogRetentionHours === 25` | ✓ 24 → 25 |
| 刷新后持久化 | `page.reload` 后读控件 value | ✓ 25（已还原为 24） |

## 三、契约 id（4 条测试读源码）

| 契约 | 类型 | 新页状态 |
|---|---|---|
| `setting-loop-retry` | 正向 `assert.match` | ✓ 有 `id="setting-loop-retry"` |
| `setting-loop-guard` | 正向 `assert.match` | ✓ 有 `id="setting-loop-guard"` |
| 不得出现 `127.0.0.1` 硬编码 | 反向 `assert.ok(!regex)` | ✓ 无（用 `gatewayOpenAIBaseUrl`） |
| 必须用 `gatewayOpenAIBaseUrl` | 正向 `assert.match` | ✓ 有 import 与调用 |
| 不得有 Loomy AK 输入框（2 条） | 反向 `assert.ok(!includes)` | ✓ 无 |

**★ 反向断言连注释也算源码** —— 我第一次在文件头注释里写了那两个被禁字符串的字面量，
等于自己触发了反向断言。已改成描述性说法。

## 四、有意差异

| 项 | 旧 | 新 |
|---|---|---|
| 卡片 | `.pnl` + `.pnl-head` + `.pnl-body`（`is-flush` 二元设计） | `.card` + `.card__head` + `.card__body` |
| 字段行 | `.setting-row` + `.setting-label/.setting-hint/.setting-control` | `.field-row` + `.field-row__label/.field-row__text/.field-row__hint/.field-row__control` |
| kv | `.kv-row`（两个裸 span） | `.kv`（`.kv__k` + `.kv__v`，两列 grid） |
| 保存条 | `.save-bar` | `.card__foot` |
| 两列 | `.settings-grid`（1.45fr / 0.9fr） | `.settings-two`（同比例，新类名） |
| 短横线命名 | `kv-k` / `kv-v` / `empty-icon`（单连字符） | `kv__k` / `kv__v` / `empty__icon`（BEM 双下划线） |

## 五、ui-audit 结果

```
settings 五个视口（wide/fhd/desktop/tablet/mobile）全部 clean：
  tiny 0 / lowContrast 0 / hOverflow 0 / noName 0 / layout 全 0

内容高 1120px（wide/fhd）/ 1153（desktop）/ 1760（tablet）/ 2379（mobile）
屏数 0.78 / 1.04 / 1.28 / 1.76 / 2.82

全站 51/65 clean（余 14 条全是旧页 .switch 债务，TASK-9 已立项）
未归因 tiny 0 处、布局缺陷 0 处
```

## 六、新发现并修掉的缺件（第 2 步 ui-audit 提前跑的价值）

| 缺件 | 症状 | 修法 |
|---|---|---|
| `--color-ink-3` 在 `bg-soft` 上只有 **4.47** | `.card__foot` 背景是 `bg-soft`，那行「保存后立即生效」小字不过 AA（差 0.03） | `#677181` → `#646e7e`（bg-soft 4.67 / bg-page 4.93 / white 5.16，三个底全过） |
| `.settings-two` / `.settings-col` 未定义 | 只写在 `preview.html` 的 `<style>` 里，没搬进 app.css → 真实页面两列塌成单列 | 补进 app.css（组件 16/16） |
| `.field-row__control` 未定义 | 字段行第二列没容器规则 | 补 |
| `.form-actions` 未定义 | API 端点卡的「复制 Base URL」无样式 | 补 |

**★ 前三项正是坑清单 ㉝（静态 demo 验不出缺件）的第二次与第三次复现。**

## 七、验证未覆盖（明确列出）

```
· 面板密码修改（涉及凭据，未在脚本里改）
· 面板登录取值后的重定向（需真实启停）
· 中继下拉的真实切换（本地只有 1 个中继）
· 默认 provider 切换后调度生效（需起请求验证）
```

**这 4 项都是「会改后端状态」的路径，脚本只验证了「保存一次 + 持久化」，未逐项验语义。**
