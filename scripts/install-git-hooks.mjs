import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 安装版本化检查脚本的本地 pre-commit 入口；由 npm prepare 自动执行。 */
let gitDir;
try {
  gitDir = execFileSync("git", ["rev-parse", "--git-dir"], { encoding: "utf8" }).trim();
} catch {
  // npm pack / 仅复制源码等没有 .git 的场景不需要钩子。
  process.exit(0);
}
const hooksDir = join(gitDir, "hooks");
mkdirSync(hooksDir, { recursive: true });
const hookPath = join(hooksDir, "pre-commit");
const marker = "# freeload-agent: managed pre-commit check";
const command = `${marker}\nnode scripts/check-staged.mjs\n`;
if (existsSync(hookPath)) {
  const current = readFileSync(hookPath, "utf8");
  if (!current.includes(marker)) {
    const separator = current.endsWith("\n") || current.length === 0 ? "" : "\n";
    writeFileSync(hookPath, `${current}${separator}${command}`, "utf8");
  }
} else {
  writeFileSync(hookPath, `#!/bin/sh\n${command}`, "utf8");
}
console.log("已安装 pre-commit 自动检查");
