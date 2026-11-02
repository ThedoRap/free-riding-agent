import { spawn } from "node:child_process";
import { startOAuthFlow, runOAuthFlowPolling } from "../server/services/accounts-service.js";

/**
 * CLI 登录：发起 CodeBuddy OAuth，打印授权链接并轮询直到成功。
 * 与 Web 管理台共用 accounts-service 的 flow 实现（OAuth 始终直连上游）。
 */

const PROVIDERS = {
  cn: "codebuddy-cn",
  "codebuddy-cn": "codebuddy-cn",
  intl: "codebuddy-intl",
  "codebuddy-intl": "codebuddy-intl",
};

function openBrowser(url) {
  try {
    let child;
    if (process.platform === "win32") {
      child = spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" });
    } else if (process.platform === "darwin") {
      child = spawn("open", [url], { detached: true, stdio: "ignore" });
    } else {
      child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    }
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function runLogin(args, { stdout, stderr }) {
  const providerArg = args.find((arg) => !arg.startsWith("-"));
  const provider = PROVIDERS[providerArg] || null;
  if (!provider) {
    stderr("用法：login <cn|intl> [--no-open]");
    return 2;
  }
  const noOpen = args.includes("--no-open");

  let flow;
  try {
    flow = await startOAuthFlow(provider);
  } catch (err) {
    stderr(`发起登录失败：${err.message || err}`);
    return 1;
  }

  stdout(`请打开以下链接完成 ${provider === "codebuddy-cn" ? "CodeBuddy CN" : "CodeBuddy International"} 登录：`);
  stdout(flow.authUrl);
  if (!noOpen) {
    const opened = openBrowser(flow.authUrl);
    stdout(opened ? "已尝试用默认浏览器打开。" : "无法自动打开浏览器，请手动复制链接。");
  }
  stdout("等待授权（最长 5 分钟，Ctrl+C 取消）…");

  let finished = false;
  try {
    await runOAuthFlowPolling(flow.flowId, {
      onEvent: (event) => {
        if (event.event === "pending") {
          process.stdout.write(`\r等待授权确认…（第 ${event.data?.attempts || "?"} 次轮询）`);
        } else if (event.event === "success") {
          finished = true;
          process.stdout.write("\r");
          stdout(`登录成功，账号已保存${event.data?.accountId ? `（${event.data.accountId}）` : ""}。`);
        } else if (event.event === "failed") {
          stdout(`登录失败：${event.data?.message || "未知错误"}`);
        } else if (event.event === "timeout") {
          stdout("登录超时（5 分钟），请重试。");
        }
      },
    });
  } catch (err) {
    stderr(`轮询失败：${err.message || err}`);
    return 1;
  }
  return finished ? 0 : 1;
}
