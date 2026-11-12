# 护栏的适用范围与部署规则

> 这份文档回答两个问题：
> ① 这些 `check-*` 脚本**在哪能跑、在哪不能跑**？
> ② 部署时**什么该删、什么不该删**？

---

## 一、护栏的适用范围

### 1.1 只跑哪些环境

| 脚本 | 开发机（有 git + tests/） | 生产服务器 | 说明 |
|---|---|---|---|
| `node --test` | ✅ | ❌ | 需要 `tests/` 目录（gitignored，不部署） |
| `check-frontend-contract.mjs` | ✅ | ❌ | 从 `tests/*.test.js` 正则解析契约；生产无 tests → 解析数暴跌 |
| `check-page-lifecycle.mjs` | ✅ | ❌ | 自检需要读 `scripts/` 下的 fixture；缺则 exit 2 |
| `check-demo-css.mjs` | ✅ | ❌ | 同上 |
| `check-regression.mjs` | ✅ | ⚠️ 部分 | 「护栏 git 跟踪」检查需要 `.git` → 生产上会 exit 2 |
| `check-regression-browser.mjs` | ✅ | ⚠️ 需 preview | 需要 preview server + Chrome |
| `check-opendesign-import.mjs` | ✅ | ⚠️ 需 preview | 同上 |
| **`smoke-prod.mjs`** | ✅ | ✅ | **★ 唯一设计给生产用的**：只依赖 HTTP + Chrome |

### 1.2 为什么生产上跑护栏会失败（这是预期行为）

实测（部署后在服务器上跑）：

```
check-page-lifecycle   → 「无法执行」自检失败（exit 2）
check-demo-css         → 「无法执行」自检失败（exit 2）
check-frontend         → 基线 52 → 当前 3（少 49 条契约）
```

**原因**：

```
① 生产服务器上没有 .git
   → 「护栏脚本 git 跟踪」自检 exit 2
② 生产服务器上没有 tests/
   → 契约校验解析不到测试断言 → 52 条降到 3 条
```

**这不是 bug，是设计**：

> 🔴 **护栏是本地开发工具，不是生产运行时依赖。**
>
> 如果要在生产验证「页面是否正常」，只跑 `smoke-prod.mjs`。
> 它不依赖 git、不依赖 tests/、不读源码 —— 只用 HTTP + 浏览器打开页面断言。

### 1.3 判据

```
在哪个环境跑什么：
  开发机（改代码前后）  → npm run check（含 check:regression）+ 可选 check:regression:browser
  部署前              → npm run check 全绿
  部署后              → npm run smoke:prod（唯一生产可跑的）
  生产上跑 check-*     → 会报「无法执行」或「契约数下降」，忽略即可
```

---

## 二、部署清理规则

### 2.1 为什么需要「清理」这一步

`git archive` 只打包 **git 跟踪的文件**。所以：

```
本地 git rm web/js/pages/accounts.js
  → tarball 里没有这个文件 ✓
  → 但服务器是 tar xzf（覆盖式解压）
  → 服务器上那个文件**还在** ✗
```

**实测**：13 页迁移完成后，生产上 `web/js/pages/` 仍有 12 个旧 `.js` 文件 ——
router 已不 import 它们（不影响功能），但「以为删了其实没删」，下次 grep 会被误导。

### 2.2 规则：按 git ls-files 差集删，不删未追踪文件

```js
// 正确做法
1. 上传 git ls-files web/ 的清单到服务器
2. 对白名单目录，找出「服务器上有、但清单里没有」的 .js 文件 → 删除
3. 白名单只含「已迁移/已删除」的目录
```

**白名单**（`.tmp-ops/ssh-deploy.mjs` 的 `PRUNE_DIRS`）：

```
web/js/pages          ← 旧实现（已全删）
web/js/pages-v2       ← 新实现（防重命名后残留）
web/js/components
web/js/accounts
web/js/core
web/js/ui
```

**不在白名单**：

```
web/assets/           ← vendors 下有本地文件（不在 git 里），删了整个站点会坏
web/assets/vendors/   ← 第三方库，可能是服务器上单独放的
```

> 🟡 **部署清理必须「按 git 清单做差集」，不能「删整个目录」。**
>
> 本案：`web/js/pages/` 里有 3 个 `.bak-2026-11-02T*` 用户手工备份。
> 删整个目录 = 删掉用户数据。差集只会删「git 追踪过、但现在已不存在」的文件，
> **从未被 git 追踪过的文件（备份、临时产物）一律不动。**

### 2.3 部署后的验证

```js
// 断言「必须不存在的 .js」
for (const dir of ["web/js/pages"]) {
  const cnt = find(dir, "*.js", "! -name *.bak-*").length;
  if (cnt > 0) throw new Error(`${dir} 下仍有 ${cnt} 个 .js`);
}
```

**★ 只断言 `.js`，不断言「目录不存在」**：

```
第一次我断言「目录不存在」→ 失败
原因：目录里还有 3 个 .bak-* 备份（用户手工备份，不该删）
改为：断言 *.js（排除 .bak-*）数量 === 0 ✓
    + 附注「目录内还有 N 个非 .js 文件，未动」
```

### 2.4 判据

```
🟠 「删除文件」在部署时不会自动生效 —— tarball 是覆盖式的。
   判据：任何「删除」的改动，部署后必须显式验证「目标已不存在」。
        不能只验证「新文件存在」。
   并且：验证要精确到「该删的那类文件」，不能宽到「整个目录」，
        否则会误删用户数据。
```
