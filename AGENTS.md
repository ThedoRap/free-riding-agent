# 仓库提交准则

## 永久排除以下文件

1. **工程与本地产物**：IDE 配置、构建目录、依赖目录、缓存、日志、临时与备份文件。
2. **测试文件与测试产物**：`tests/`、`test/`、`__tests__/`、`*.test.*`、`*.spec.*`、测试报告和截图。测试仍须在本地运行，但不进入 Git。
3. **敏感文件**：`.env*`、账号库、keyring、私钥、证书密钥、令牌、Cookie、真实密码、请求日志及运行数据库。

规则见 `.gitignore`。即使文件曾被跟踪，或使用 `git add -f`，提交前检查也会拒绝这些文件。不要为了提交而删除或绕过检查。

## 每次提交自动检查

- `npm install` 会通过 `prepare` 自动安装 `pre-commit` 钩子。
- 也可手动执行：`node scripts/install-git-hooks.mjs`。
- 每次 `git commit` 自动运行 `node scripts/check-staged.mjs`。
- 手动复查暂存内容：`npm run check:staged`。
- 检查覆盖暂存文件的**路径分类**和新增内容中的高置信度私钥、JWT、API Key、明文密码与令牌。
- 检查失败时，将对应文件移出暂存区或清理敏感内容后重新提交。

## 提交纪律

- 提交前查看 `git status --short` 与 `git diff --cached`。
- 只暂存本次改动涉及的源码与配置文件，不使用全量强制添加。
- 使用 Conventional Commits；当前仓库沿用中文说明也可以。
