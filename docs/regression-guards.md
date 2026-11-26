# 回归护栏清单

> 每次重写一个页面，**先读它那一节，逐条硬断言**。
> 这些是「历史上修过、重写时容易回归」的问题 —— **不是「建议」，是「必须验」**。

## 用途与格式

**每条五要素，缺任何一要素都不算合格条目**：

| 要素 | 说明 |
|---|---|
| **现象** | 修之前长什么样（用户视角） |
| **根因** | 为什么会这样（代码视角） |
| **修法** | 当时的改动（可复现） |
| **断言** | 怎么验（**可执行**，不是「看一眼」） |
| **commit** | 可追溯（哪个提交修的） |

**★ 第六要素：执行位置。**
文档里写「断言 X」，如果没写「在哪执行」，它就只是**描述**，不是**护栏**。
下一个人看到它，还是不知道该跑什么 —— 要么去翻一次性探针脚本（可能已删），要么重新写一遍（可能写错）。

> 🔵 **回归断言必须指向「执行位置」。**
> 判据：每条断言后面必须跟 `执行位置：文件::检查id`。

**执行位置速查**：

| 检查 | 命令 | 依赖 |
|---|---|---|
| G5b 单根节点 | `node scripts/check-regression.mjs` | 无（静态） |
| G5/G7 可疑用法 | `node scripts/check-regression.mjs` | 无（静态，仅告警） |
| details 折叠 CSS | `node scripts/check-regression.mjs` | 无（静态，仅告警） |
| 纯函数 models/logs/groups/lab | `node scripts/check-regression.mjs` | 无（import 模块） |
| 折叠子元素 height 0 | `node scripts/check-regression-browser.mjs` | preview + Chrome |
| 首屏行数按页面上限 | `node scripts/check-regression-browser.mjs` | preview + Chrome |
| 全站一致性 | `node scripts/check-regression-browser.mjs` | preview + Chrome |
| 页面生命周期 | `node scripts/check-page-lifecycle.mjs` | 无 |
| 前端契约 | `node scripts/check-frontend-contract.mjs` | 无 |
| demo CSS | `node scripts/check-demo-css.mjs` | 无 |

**退出码约定（三档，不能混）**：
```
0 全过 · 1 有违规 · 2 无法执行（找不到文件 / import 失败 / 连不上服务 / 没 Chrome）
```
> 「无法执行」必须单独一个码 —— 无法执行 ≠ 没有问题。
> 如果找不到文件就报 1，会让人以为「查过了，有 bug」；实际是「根本没查成」。

**不在本文档里的条目 = 没有人验过 = 重写时会静默回归。**

---

## models（3 条，全部已硬断言）

### ① 折叠头必须 32px（不是 34px）

- **现象**：渠道分组折叠头比设计高 2px，整行视觉偏胖
- **根因**：`channelLogo(family, 20)` 返回 `size + 14 = 34px` 的盒子，把 `min-height: 32px` 的折叠头撑到 34
- **修法**：`.mdl-fold .channel-logo { --logo-size: 30px !important; }` + `.mdl-fold .channel-logo.has-image { padding: 4px; }`
  （盒 30 / padding 4 / border 1 → 图标 20px；盒 30 < min-height 32 → 头回到 32）
  ★ `--logo-size` 必须 `!important`：`channelLogo()` 把它写在元素内联 style 上
- **断言**：`document.querySelectorAll("[data-fold-provider]")` 每个的 `getBoundingClientRect().height === 32`
- **commit**：68cd042（task-13）；C4 批 2 复核（fcdd029）
- **执行位置**：迁移时 models 验收脚本「② 三个已知问题硬断言」；`node scripts/check-regression-browser.mjs::fold`（折叠高度类）

### ② 图标必须 20×20（不是 22）

- **现象**：加 logo 后图标比设计大一号，与标题字重不匹配
- **根因**：`.channel-logo.has-image` 是 `box-sizing: border-box`，图标实际尺寸 = 盒 − 2×padding − 2×border；盒 34 / padding 5 / border 1 → 图标 22px
- **修法**：同上（盒压到 30 + padding 4）→ 图标回到 20px
- **断言**：折叠头内 `img` 或 `.channel-logo > span[aria-hidden]` 的 `getBoundingClientRect()` 为 `20 × 20`
- **commit**：68cd042

### ③ 单渠道行有 logo，多渠道行纯文本

- **现象**：一行模型挂在多个渠道时，两个 logo 挤在 266px 的列里，比纯文本更难读
- **根因**：只想给「单渠道行」加图标，但判断条件漏了 / 用了 `channels.length >= 1`
- **修法**：`list.length === 1` 才渲染 `channelLogo(fam, 14)` + `.mdl-ch-name`；否则 `channels.join(" / ")` 纯文本
- **断言**：
  - `td.mdl-ch` 中「有 `.channel-logo` 且有 `.mdl-ch-name`」的行数 > 0
  - `td.mdl-ch` 中「无 `.channel-logo` 且文本含 `/`」的行数 > 0
  - 渠道列 logo 盒 `getBoundingClientRect().width === 28`（size 14 + 14）
- **commit**：68cd042（task-13 批 3a）

---

## relays（1 条）

### ① Clash 面板的 5 个 id 位于弹层内，初始 DOM 不存在是正常的

- **现象**：若断言 `clash-sub-name` 等 id 在首屏存在，会误报「组件坏了」
- **根因**：`clash-panel.js` 的 `clashPanelHtml()` 只产出面板外壳 + `[data-clash-body]`；
  5 个 id（`clash-sub-name` / `clash-sub-url` / `clash-sub-ua` / `clash-node-name` / `clash-node-yaml`）
  在「新增订阅 / 新增节点」弹层里，弹层打开前不存在
- **修法**：断言只认 `[data-clash-body]` 容器存在 + 点击转发可用（`handleClashClick`）
- **断言**：`document.querySelector("#view [data-clash-body]")` 非空；点击面板内按钮时请求发出
- **commit**：3ee15a5（C4 批 2）
- **执行位置**：迁移时 relays 验收脚本「② Clash 面板契约」

---

## groups（1 条）

### ① providerOptions 必须在 groupForm / groupList 各自作用域内取

- **现象**：页面永远停在骨架屏，看起来像「打不开」——没有任何错误提示
- **根因**：`groupList` 引用了 `groupForm` 里的同名局部变量 → `ReferenceError`；
  而 `store.subscribe` 会**静默吞掉订阅者异常** → 渲染从未完成
- **修法**：两个函数各自 `const options = providerOptions(s.data)`（不跨函数引用）
- **断言**：分组列表渲染出卡片（`[data-group-card]` 数量 > 0）**且** 表单渲染出（`[data-group-save]` 存在）**且** `pageerror` 数量 = 0
- **commit**：bae5285（C4 批 3）
- **执行位置**：迁移时 groups 验收脚本「② 历史修复① providerOptions 作用域」

### ② draftFromForm 直接读权重输入框

- **现象**：改完成员权重后**不点别处**直接点保存，权重丢失（保存的还是旧值）
- **根因**：`change` 事件在 blur 时才触发；用户点保存时 `change` 可能还没派发 → state 里是旧权重
- **修法**：`draftFromForm()` 直接 `container.querySelector('[data-member-weight="i"]').value` 读 DOM
- **断言**：编辑分组 → 改权重输入框 value（**不派发 change**）→ 点保存 → `PUT body.members[].weight` 等于新值
- **commit**：bae5285（C4 批 3）

### ③ 拖拽监听绑在 container，不绑 `.group-member-list`

- **现象**：拖拽排序在首次进入时能用，任何一次重绘后就完全没反应
- **根因**：`store.set()` 会整体重绘 `innerHTML` → 绑在 `.group-member-list` 上的监听器
  还挂在**已丢弃的旧节点**上
- **修法**：监听绑在 `container`（事件委托 + `closest("[data-member-row]")`）
- **断言**：
  - 编辑分组 → 切渠道 → 添加成员（触发重绘）→ 点「下移」→ 成员顺序真的交换
  - 重绘后 `dispatch dragstart` → 行拿到 `dragging` class
- **commit**：bae5285（C4 批 3）

### ④ 自定义渠道显示「自定义 · 名字」，不暴露 `ch-xxx`

- **现象**：渠道列显示 `ch-a1b2c3d4` 这种内部 id，用户无法辨认
- **根因**：自定义渠道的 `provider` 就是 `ch-<hash>`；直接用 provider 渲染
- **修法**：`isCustom = String(channel.provider).startsWith("ch-")` → `` `自定义 · ${channel.label || family.label}` ``
- **断言**：页面文本包含「自定义 · <渠道名>」**且** 不包含原始 `ch-xxx`
- **commit**：bae5285（C4 批 3）

### ⑤ 表单有「动态选项」时，渲染后必须把实际选中值写回 state

- **现象**：`<select>` 显示 A，但 state 里是空 → 不同代码路径读不同源，行为不一致
- **根因**：`groupForm` 渲染时 `providerId = state.groupProvider || options[0]?.provider`，
  DOM 落到 `options[0]` 而 `state.groupProvider` 仍是 `""`；
  「添加成员」读 DOM、`draftFromForm` 读 state
- **修法**：`groupForm` 渲染后 `if (state.groupProvider !== providerId) state.groupProvider = providerId;`
  （model 同理）；`addMember` 时再以 DOM 为准同步一次
- **断言**：渲染后 `state.groupProvider === select.value`；切渠道 → 添加成员 → 成员的 provider 等于切后的值
- **commit**：bae5285（C4 批 3）

---

## logs（5 条，全部已硬断言 —— C4 批 3）

> 执行位置：`tests/logs-utils.test.js`（纯函数部分）+ `node scripts/check-regression.mjs::pure:logs`（CI 档）

### ① 速度列 = `completionTokens / (latencyMs - ttfbMs) × 1000`（排除首字节）

- **现象**：速度显示 18 tok/s，实际 122 tok/s —— 差 6.8 倍（实测 deepseek-v4.1-flash：lat=6714 / ttfb=5727 / out=121）
- **根因**：用 `latencyMs` 当分母，把「等上游开始吐字」的时间也算进生成时长
- **修法**：`genMsOf(row) = latencyMs - ttfbMs`，`speedOf(row) = completionTokens / genMs × 1000`
- **断言**：`lat=6714/ttfb=5727/out=121` → 速度 ≈ 122.59（不是 18.02）
  + **对照组**：断言排除首字节与含首字节差 6 倍以上（锁「为什么必须排除」而非某个数字）
- **执行位置**：`tests/logs-utils.test.js` · `node scripts/check-regression.mjs::pure:logs`
- **commit**：待填

### ② 聚合速度用加权平均（∑tokens / ∑genMs），不是算术平均

- **现象**：汇总行的「输出速度」与逐行速度对不上，且偏差随样本量增大
- **根因**：对每行的 `tok/s` 求算术平均；短请求（少量 token、极短时长）的虚高值权重大
- **修法**：`∑completionTokens / ∑genMs × 1000`
- **断言**：两行样本（例如 10 tok/100ms 与 100 tok/1000ms）→ 聚合速度 = 110/1100×1000 = 100，不是 (100+100)/2 = 100
  　（构造偏差更明显的样本：5 tok/60ms=83.3 与 500 tok/2000ms=250 → 加权 505/2060×1000=245.1，算术平均 166.7）
- **commit**：待填

### ③ 三条守卫：任一不满足都显示「—」

- **现象**：出现 `500 tok/s` 这种虚高值，或负数速度
- **根因**：缺字段时 `undefined` 参与运算；`latencyMs - ttfbMs` 可能 ≤ 0；生成时长极短时首包抖动主导
- **修法**（`genMsOf` 三条守卫）：
  1. `completionTokens / latencyMs / ttfbMs` 任一为 `null`/`undefined` → `null`
  2. `gen <= 0` → `null`
  3. `gen < 50ms`（`SPEED_MIN_GEN_MS`）→ `null`；`completionTokens <= 0` → `null`
- **断言**：四条样本 — `{ct:null}` / `{lat:100,ttfb:200}` / `{ct:5,lat:60,ttfb:50}`（gen=10 < 50）/ `{ct:0,...}` → 全部 `speedOf() === null`，渲染「—」
- **commit**：待填

### ④ 错误列有 `title` + ellipsis

- **现象**：错误文本被单元格边界硬裁（`overflow: visible` 会溢出到相邻列），**没有 title**，用户看不到完整错误
- **根因**：`.logs-err` 缺 `title` 属性 + `overflow`/`text-overflow` 未设
- **修法**：`<td class="logs-err" title="...">`；CSS `overflow: hidden; text-overflow: ellipsis; white-space: nowrap`
- **断言**：`td.logs-err` 的 `title` 非空且等于 cell 文本；`getComputedStyle(td).textOverflow === "ellipsis"`
- **commit**：task-13 批 3b（待填具体 hash）
- **执行位置**：`node scripts/check-regression-browser.mjs`（DOM 侧）+ 迁移时 logs 验收脚本「⑤ 历史修复 DOM 侧断言」

### ⑤ 耗时列是两行（主行 "8.0s" + 副行 "首字 1.2s"）

- **现象**：单行只显示总耗时，看不出「首字节等了多久」
- **根因**：只渲染 `fmtDuration(latencyMs)`
- **修法**：主行 `fmtDuration(latencyMs)`，副行 `首字 ${fmtDuration(ttfbMs)}`
- **断言**：耗时单元格文本匹配 `/\d+\.\d+s|\d+ms/` **且** 含「首字」；单元格内元素数为 2（主行 + 副行 div）
- **commit**：待填

---

## lab（5 条，全部已硬断言 —— C4 批 3）

> 执行位置：`node scripts/check-regression.mjs::pure:lab`（purgeState 三态 8 条，CI 档）
> 　 DOM 侧：`scripts/check-regression-browser.mjs`（折叠）+ 迁移时的 lab 验收脚本（① ② ③ ⑤）

### ① 数据带「已开启」不再是 "1 / 4"，而是 "1 项" + sub 列名字

- **现象**：数据带显示 `1 / 4`，用户不知道「4」是什么
- **根因**：数据带格把「已开启数 / 总数」当分子分母显示
- **修法**：主值改为 `{n} 项`，`sub` 列出已开启项的名字
- **断言**：该格 `.strip__value` 文本匹配 `/^\d+ 项$/`；`.strip__sub` 非空且不等于总数说明
- **commit**：5648919（task-13）
- **执行位置**：迁移时 lab 验收脚本「④ 数据带四格语义」

### ② Token 节省器格是「开 M/3」（M = RTK/Caveman/Ponytail 开了几个）

> ★ 2026-11-27（UI-3a E1）：数据带不再有「Token 节省器」格 —— 开关状态移进了
> 卡片头部的状态 chip（`data-saver-chip`，文案「已开启 M/3 / 已关闭」，
> 由 `lab.js::saverChipText` 单一来源给出）。断言对象从 `.strip__value`
> 改为 `[data-saver-chip]`，判据不变（M = 三个子开关打开数）。

- **现象**：显示「已启用」但没有说明 3 个子开关里开了几个
- **根因**：把三个子开关当一个布尔值
- **修法**：主值 `开 {M}/3`，M = 三个开关中打开的个数
- **断言**：`.strip__value` 匹配 `/^开 [0-3]\/3$/`；切换某个子开关后 M 递增/递减 1
- **commit**：5648919

### ③ Caveman 关闭时 sub 不含「等级」二字

> ★ 2026-11-27（UI-3a E3）：等级选择器仍留在 Caveman 行里，关闭时 `disabled`
> 并加一句「开启后可选」，不再把等级写进任何副行 —— 原判据（关闭时全文不出现
> 「等级 N」）依然成立，只是检查面从数据带副行换成了该行的控件区。

- **现象**：Caveman 关闭时仍在 sub 里显示「等级 N」，用户以为还有等级在生效
- **根因**：sub 文案无条件拼了等级信息
- **修法**：`cavemanEnabled ? \`等级 ${lv}\` : "未启用"`
- **断言**：关闭 Caveman → 该格 `.strip__sub` **不包含**「等级」；开启 → 包含
- **commit**：5648919

### ④ 徽标三态

- **现象**：三种不同状态显示成同一个徽标，用户无法区分「没配」「配了但名单空」「配了但不生效」
- **根因**：只判了 `enabled`
- **修法**：三态 —
  - 默认关闭：无徽标（或「已关闭」）
  - **已启用 · N 个 Key**：`enabled && keys.length > 0`
  - **已启用但名单空 · 不生效**：`enabled && keys.length === 0`
- **断言**：三种输入各渲染一次，徽标文本分别为 `""`/`已启用 · 2 个 Key`/`已启用但名单空 · 不生效`
- **commit**：5648919

### ⑤ 保存失败时复选框回滚

- **现象**：保存失败后复选框仍是勾上的状态，用户以为已保存
- **根因**：`catch` 里只 `toast.error`，没有把 checkbox 恢复
- **修法**：`catch { el.checked = !el.checked; toast.error(...) }`
- **断言**：mock `PUT /api/settings` 返回 500 → 点保存 → 复选框 `checked` 回到点击前的值
- **commit**：5648919

---

## 跨页通用护栏（不属某一页，但每页都要验）

### G1 表单有动态选项时，渲染后把实际选中值写回 state

见 [groups ⑤](#⑤-表单有动态选项时渲染后必须把实际选中值写回-state)。
**适用**：`lab`（多个 select）、`console-pages`（若有 select）。

### G2 选择器必须唯一指向目标元素 —— 不能只用 class

- **现象**：断言读到的不是目标元素（本案读到「序号」而不是「模型 id」）
- **根因**：一行里两个 `.mono`（序号 + 模型 id），`querySelector(".mono")` 命中第一个
- **修法**：加父容器限定 `.field-row__text .mono`
- **断言**：写选择器前先数「这个选择器在目标行里匹配几个元素」；> 1 就必须加限定
- **出处**：C4 批 3 groups 验收脚本修 4

### G3 元素存在性断言必须写明「在什么状态下」

- **现象**：断言弹层里的元素「必须存在」→ 误报组件坏了
- **根因**：元素在弹层内，弹层打开前不存在
- **修法**：断言容器（`[data-clash-body]`）存在 + 点击后元素出现
- **出处**：见 relays ①

### G4 一致性判据必须「同条件内比较」

- **现象**：把 1440 与 1920 的页面宽度放同一个集合比 → 报「不一致」
- **根因**：跨视口混比；正确判据是「每视口内所有页面宽度 = 视口 − 侧栏 244」
- **修法**：按视口分组，各自断言
- **出处**：C4 批 2 全站一致性对照

### G5 定位区块必须用专属 data 属性，不能用 `querySelectorAll(...)[N]`

- **现象**：折叠正确生效，但量到「折叠后 section 仍 2368px」→ 误判缺陷，白花一整轮
- **根因**：`usageSection()` 返回 `` `${stripHtml}<section>` `` —— **一个函数产出两个顶层节点**；
  `querySelectorAll("section.card")[0]` 是「用量统计」，`[1]` 是「请求记录」，
  而代码里一直量的是 `[1]`
- **修法**：区块用专属属性定位（`[data-stats-fold]` / `[data-log-total]` / `[data-group-card]`），
  不用 index 取 nth
- **断言**：验收脚本里 `querySelectorAll(...)[N]` 出现次数 = 0（静态检查可选）
- **出处**：C4 批 3 logs 方案 B

### G5b 视图函数不允许返回多个根节点（拼接返回）

- **现象**：任何「取第 N 个 section」的代码都会错，而且错得看不出来 ——
  它看起来像「一个 section」，实际是两个
- **根因**：`` `${headerHtml}<section>…</section>` `` 这种拼接返回，破坏「一块 = 一个根节点」契约
- **修法**：多块时给明确容器 `<section data-block="stats">…</section>`，
  或让调用方显式分开插值；**不允许函数内部拼接多个顶层节点返回**
- **断言**：视图函数（`view*` / `*Section` / `*Panel`）返回的字符串，
  用 `DOMParser` 解析后 `body.children.length === 1`
- **出处**：Lead 在 C4 批 3 追加的硬规则

### G6 静态统计标签配对前必须去注释

- **现象**：`<details>` 开标签 3 个 vs 闭标签 2 个，误判「标签未闭合」
- **根因**：注释里写了字面量 `// 有饼图时表格折叠进 <details>：…`，被正则统计进去
- **修法**：统计前先剥掉 `//` 行注释与 `/* */` 块注释；
  或干脆**不在注释里写字面量标签**（本次两种都做了）
- **断言**：标签配对脚本先过一遍 `stripComments()` 再计数
- **出处**：C4 批 3 logs 方案 B

### G7 数「视觉行数」不能用 `children.length`

- **现象**：把自己的正确结构判成缺陷（`children.length === 2` 期望 vs 实际 1）
- **根因**：`childNodes` 含文本节点，`children` 只含元素节点；
  「主行是文本 + 副行是 div」时 `children.length === 1` 才是两行
- **修法**：数视觉行用 `getClientRects().length`，或用 `childNodes` 并筛类型；
  断言里写清「1 个文本行 + 1 个元素行」
- **断言**：涉及「几行」的断言必须写明用的哪个 API
- **出处**：C4 批 3 logs 耗时列

### G8 首屏可见行数判据必须按「页面结构上限」算，不能用统一数字

- **现象**：logs 页头部（数据带 + 筛选行）必需，结构上限 6–8 行；
  用「≥10」判它 = 永久假阴性
- **根因**：「≥10 行」只在「数据量足够 + 头部紧凑」同时成立时可能
- **修法**：`上限 = ⌊(视口高 − 表格顶部) ÷ 行高⌋`，
  判据 = 可见行数 === 该页上限（并报出上限的计算过程）
- **断言**：验收输出必须打印 `视口 900 − 表格顶 X ÷ 行高 Y = N 行（上限）`
- **出处**：C4 批 3 logs（Lead 定）

### G9 改了前端就必须提**入口版本戳的序号**（同一天第二次改也算）

- **现象**：2026-11-27 UI-3a 改了 10 个前端文件，`main.js?v=` / `app.css?v=` 还是当天的
  `-1`；所有静态检查全绿，但已访问过的浏览器会继续用缓存的旧脚本 / 旧样式，
  用户看不到新页面（「改了前端却没变化」）
- **根因**：`check-regression.mjs::entry-stamp` 只比对**日期**（`戳日期 >= 最近 web/js 提交日期`），
  同一天第二次改前端、忘了把 `-1` 提到 `-2` 时它恒成立 → 抓不到
- **修法**：判据写进提交前钩子 `scripts/check-staged.mjs`（纯函数在
  `scripts/lib/entry-stamp.mjs`）：
  · 暂存区里有 `web/js/**` / `web/assets/**` / `web/index.html` 的改动 →
    暂存的 `index.html` 里 `main.js?v=` 必须**严格大于** HEAD 里的戳
    （先比 `YYYYMMDD`、再比 `-N` 序号）
  · 没有前端改动 → 不要求提戳（改文档 / 后端 / 测试不逼人动戳）
  · 拿不到 HEAD（首提交）→ 只校验戳格式；戳不可解析 → 跳过不猜
  · 放了前端改动却没 `git add web/index.html` → 拦下（提了就得一起 add）
- **断言**：`tests/entry-stamp-bump.test.js`（16 条：纯函数性质 + 一次性临时 git 仓库里
  真跑 `check-staged.mjs` 的四条端到端：该拦的拦 / 提了放行 / 非前端不拦 / 无暂存通过）
- **变异**：把 `cmp > 0` 改成 `cmp >= 0`（同戳放行）→ 「该拦的拦」两条转红；
  把 `hasFrontendChanges` 改成恒 true → 「非前端不拦」转红
- **出处**：UI-3a 第一轮审查 P2-7

---

## 如何新增一条

1. 复制上面任一条目的五要素模板
2. **断言必须是可执行的**（DOM 查询 / 请求拦截 / 纯函数单测），不能是「看一眼」
3. **commit 必须填**（找不到就写「待填」并单独追查）
4. 若该条属于某页，追加到该页小节；若跨页，追加到「跨页通用护栏」
