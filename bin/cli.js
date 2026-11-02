#!/usr/bin/env node
import { runRelayDeploy } from "../cli/relay-deploy.js";
import { runRelayAdd, runRelayList, runRelayTest, runRelayRemove } from "../cli/relay-manage.js";
import { runRelayVpsInstall, runRelayVpsIpAdd, runRelayVpsIpDel, runRelayVpsIps } from "../cli/relay-vps.js";
import { runServe } from "../cli/serve.js";
import { runLogin } from "../cli/login.js";
import { runTest, runUsage } from "../cli/diag.js";

/**
 * CLI 入口（设计 §3）：解析全局 flags 与子命令分发。
 * 退出码约定：0 成功；1 运行失败；2 参数/配置错误；130 中断。
 */

const HELP = `白嫖 Agent 网关 —— 42 个 AI 订阅渠道聚合（OpenAI + Anthropic 双协议）

用法：
  freeload-agent-gateway serve [--port <port>] [--host <host>] [--relay <id>]
      启动网关与管理台（同进程同端口；默认 127.0.0.1:8787）
  freeload-agent-gateway login <cn|intl> [--no-open]
      发起 CodeBuddy OAuth 登录（浏览器授权 + 自动轮询）
  freeload-agent-gateway relay add --url <url> [--token <token>] [--name <name>]
      登记自定义中继（已有外部中继）
  freeload-agent-gateway relay vps install --host <ip> --user <user> --password <ssh-password> [--iface eth0] [--port 8788]
      在自己的 VPS 上安装 Python 中继（需 python3 + root/免密 sudo）
  freeload-agent-gateway relay vps ip-add <relayId> <ip>/32
      给 VPS 网卡增加出口 IP，并加入中继白名单
  freeload-agent-gateway relay vps ip-del <relayId> <ip>/32
  freeload-agent-gateway relay vps ips <relayId>
  freeload-agent-gateway relay deploy cloudflare --account-id <id> --api-token <token> [--name <name>]
  freeload-agent-gateway relay deploy vercel --token <token> [--name <name>]
  freeload-agent-gateway relay deploy deno --token <token> --org-domain <domain> [--name <name>]
  freeload-agent-gateway relay list
  freeload-agent-gateway relay test <id>
  freeload-agent-gateway relay remove <id> [--purge]
  freeload-agent-gateway test [--relay <id>]     网关自检（config/accounts/relay/upstream）
  freeload-agent-gateway usage [--account <id>] [--relay <id>] [--json]

环境变量：
  GATEWAY_API_KEY        网关 API Key（未配置时 /v1/* 拒绝服务）
  CODEBUDDY_RELAY        默认中继（id 或 https:// URL）
  CODEBUDDY_RELAY_TOKEN  CODEBUDDY_RELAY 为 URL 时的中继 token
  CLOUDFLARE_API_TOKEN / VERCEL_TOKEN / DENO_DEPLOY_TOKEN
                         各平台部署 token（flag 优先于 env）
`;

async function main() {
  const args = process.argv.slice(2);
  const stdout = (line) => process.stdout.write(line + "\n");
  const stderr = (line) => process.stderr.write(line + "\n");
  const io = { stdout, stderr, exitCode: 0 };

  const [command, subcommand, ...rest] = args;

  if (!command || command === "--help" || command === "-h" || command === "help") {
    stdout(HELP);
    process.exit(0);
  }

  let code = 0;
  try {
    if (command === "serve") {
      code = (await runServe(args.slice(1), io)) || 0;
    } else if (command === "login") {
      code = (await runLogin(args.slice(1), io)) || 0;
    } else if (command === "relay") {
      if (subcommand === "deploy") {
        code = (await runRelayDeploy(rest[0], rest.slice(1), io)) || 0;
      } else if (subcommand === "add") {
        code = (await runRelayAdd(rest, io)) || 0;
      } else if (subcommand === "vps") {
        const vpsCommand = rest[0];
        const vpsArgs = rest.slice(1);
        if (vpsCommand === "install") code = (await runRelayVpsInstall(vpsArgs, io)) || 0;
        else if (vpsCommand === "ip-add") code = (await runRelayVpsIpAdd(vpsArgs, io)) || 0;
        else if (vpsCommand === "ip-del") code = (await runRelayVpsIpDel(vpsArgs, io)) || 0;
        else if (vpsCommand === "ips") code = (await runRelayVpsIps(vpsArgs, io)) || 0;
        else {
          stderr("用法：relay vps install|ip-add|ip-del|ips ...");
          code = 2;
        }
      } else if (subcommand === "list") {
        code = (await runRelayList(rest, io)) || 0;
      } else if (subcommand === "test") {
        code = (await runRelayTest(rest, io)) || 0;
      } else if (subcommand === "remove") {
        code = (await runRelayRemove(rest, io)) || 0;
      } else {
        stderr("用法：relay deploy <cloudflare|vercel|deno> | list | test <id> | remove <id>");
        code = 2;
      }
    } else if (command === "test") {
      code = (await runTest(args.slice(1), io)) || 0;
    } else if (command === "usage") {
      code = (await runUsage(args.slice(1), io)) || 0;
    } else {
      stderr(`未知命令：${command}（--help 查看用法）`);
      code = 2;
    }
  } catch (err) {
    stderr(`错误：${String(err.message || err).slice(0, 300)}`);
    code = 1;
  }
  process.exit(code);
}

main().catch((err) => {
  process.stderr.write(`致命错误：${String(err.message || err)}\n`);
  process.exit(1);
});
