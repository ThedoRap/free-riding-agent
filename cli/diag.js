import { readConfig } from "../config/settings-store.js";
import { readAccounts, openOAuth, keyringKey, validateKeyring } from "../accounts/store.js";
import { isTokenExpired } from "../accounts/selection.js";
import { refreshToken } from "../accounts/refresh.js";
import { resolveRelayOption, relayFlagFrom } from "./relay-option.js";
import { queryUsage } from "../accounts/usage.js";
import { tokenTail } from "../util/token.js";

/**
 * test / usage 子命令（设计 §3.7 / §3.8）。
 */

export async function runTest(args, io) {
  const { stdout } = io;
  const relayFlag = relayFlagFrom(args);
  const lines = [];

  // 1. config
  const config = await readConfig();
  const keyOk = !config.gatewayApiKeyHash || config.gatewayApiKeyHash.length === 64;
  lines.push(["config", keyOk ? "PASS" : "FAIL", "config.json 可读" + (config.gatewayApiKeyHash ? "，key 哈希合法" : "")]);

  // 2. accounts
  let accountsLine = "SKIP";
  if (validateKeyring()) {
    const accounts = await readAccounts().catch(() => []);
    if (accounts.length === 0) {
      accountsLine = "SKIP";
    } else {
      let hasValid = false;
      for (const account of accounts) {
        const oauth = openOAuth(keyringKey(), account.oauth);
        if (!isTokenExpired(account.oauth)) {
          hasValid = true;
        } else if (oauth.refreshToken) {
          const refreshed = await refreshToken(account.provider, oauth.refreshToken);
          if (refreshed) hasValid = true;
        }
        if (hasValid) break;
      }
      accountsLine = hasValid ? "PASS" : "FAIL";
    }
  } else {
    accountsLine = "FAIL";
  }
  lines.push(["accounts", accountsLine, `共 ${(await readAccounts().catch(() => [])).length} 个账号`]);

  // 3. relay
  const relayResolution = await resolveRelayOption(relayFlag, io);
  if (relayFlag || process.env.CODEBUDDY_RELAY) {
    if (relayResolution.mode !== "relay") {
      lines.push(["relay", "FAIL", relayResolution.exitCode === 2 ? "中继不可用" : "未知"]);
    } else {
      const { probeRelay } = await import("../relays/probe.js");
      const result = await probeRelay(relayResolution.relay);
      lines.push(["relay", result.status === "healthy" ? "PASS" : "FAIL", result.status]);
    }
  } else {
    lines.push(["relay", "SKIP", "未配置中继（直连模式）"]);
  }

  // 4. upstream（usage 端点链路）
  const accounts = await readAccounts().catch(() => []);
  if (accounts.length === 0) {
    lines.push(["upstream", "SKIP", "无账号"]);
  } else {
    const account = accounts[0];
    const oauth = openOAuth(keyringKey(), account.oauth);
    const relay = relayResolution.mode === "relay" ? relayResolution.relay : null;
    const result = await queryUsage(account.provider, oauth.accessToken, { relay });
    if (result.ok) {
      lines.push(["upstream", "PASS", `链路通（${account.provider}）`]);
    } else if (result.reason === "credential_invalid") {
      lines.push(["upstream", "FAIL", "账号失效（401）"]);
    } else {
      lines.push(["upstream", "PASS-WARN", `链路已通（${result.message}）`]);
    }
  }

  let failed = false;
  for (const [name, verdict, detail] of lines) {
    stdout(`${verdict.padEnd(9)} ${name.padEnd(10)} ${detail}`);
    if (verdict === "FAIL") failed = true;
  }
  return failed ? 1 : 0;
}

export async function runUsage(args, io) {
  const { stdout } = io;
  const relayFlag = relayFlagFrom(args);
  const jsonMode = args.includes("--json");
  const accountFlagIdx = args.indexOf("--account");
  const accountFilter = accountFlagIdx >= 0 ? args[accountFlagIdx + 1] : null;

  const accounts = await readAccounts().catch(() => []);
  if (accounts.length === 0) {
    stdout("无账号。请先在管理台导入或 OAuth 登录。");
    return 1;
  }
  const relayResolution = await resolveRelayOption(relayFlag, io);
  if (relayResolution.exitCode === 2) return 2;
  const relay = relayResolution.mode === "relay" ? relayResolution.relay : null;

  const targets = accountFilter ? accounts.filter((a) => a.id === accountFilter) : accounts;
  if (targets.length === 0) {
    stdout(`未找到账号：${accountFilter}`);
    return 2;
  }

  let anyFail = false;
  const jsonOut = [];
  for (const account of targets) {
    let oauth = openOAuth(keyringKey(), account.oauth);
    // 过期先自动 refresh 一次
    if (isTokenExpired(account.oauth) && oauth.refreshToken) {
      const refreshed = await refreshToken(account.provider, oauth.refreshToken);
      if (refreshed) oauth = { ...oauth, accessToken: refreshed.accessToken };
    }
    const result = await queryUsage(account.provider, oauth.accessToken, { relay });
    if (!result.ok) {
      anyFail = true;
      if (jsonMode) {
        jsonOut.push({ id: account.id, provider: account.provider, error: result.message });
      } else {
        stdout(`${account.id}  ${account.provider}  token 尾号 ${tokenTail(oauth.accessToken) || "-"}  ${result.reason === "credential_invalid" ? "credential_invalid" : result.message}`);
      }
      continue;
    }
    if (jsonMode) {
      jsonOut.push({ id: account.id, provider: account.provider, checkedAt: result.checkedAt, quotas: result.quotas });
    } else {
      stdout(`${account.id}  ${account.provider}  token 尾号 ${tokenTail(oauth.accessToken) || "-"}`);
      for (const [name, q] of Object.entries(result.quotas)) {
        stdout(`    ${name}：${q.used} / ${q.total}${q.resetAt ? `（重置于 ${q.resetAt.slice(0, 16).replace("T", " ")}）` : ""}`);
      }
    }
  }
  if (jsonMode) stdout(JSON.stringify(jsonOut, null, 2));
  return anyFail ? 1 : 0;
}
