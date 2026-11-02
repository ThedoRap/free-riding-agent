import { relayId } from "../util/id.js";
import { generateToken, tokenTail } from "../util/token.js";
import { deployCloudflare } from "../deploy/cloudflare.js";
import { deployVercel } from "../deploy/vercel.js";
import { deployDeno } from "../deploy/deno.js";
import { upsertRelay } from "../store/relays-store.js";

/**
 * relay deploy <platform>（设计 §3.1–3.3）：参数解析 + 编排。
 * CLI 路径不传 onEvent（进度走 stdout 文案）；凭证只从 flag（内存）或环境变量读。
 */

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;

export function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const value = args[i + 1];
      flags[key] = value && !value.startsWith("--") ? value : true;
      if (value && !value.startsWith("--")) i++;
    }
  }
  return flags;
}

function normalizeName(rawName) {
  const name = (rawName || `relay-${Date.now().toString(36)}`).toLowerCase();
  if (!NAME_RE.test(name)) {
    return { error: "name 须匹配 [a-z0-9][a-z0-9-]{0,59}（小写）" };
  }
  return { name };
}

export async function runRelayDeploy(platform, args, { stdout, stderr }) {
  const flags = parseFlags(args);

  // token 优先读 env，flag 覆盖 env（§10 第 2 条）
  const envToken =
    platform === "cloudflare"
      ? process.env.CLOUDFLARE_API_TOKEN
      : platform === "vercel"
        ? process.env.VERCEL_TOKEN
        : process.env.DENO_DEPLOY_TOKEN;

  let credentials;
  if (platform === "cloudflare") {
    const accountIdFlag = flags["account-id"];
    if (!accountIdFlag || typeof accountIdFlag !== "string" || !/^[0-9a-f]{32}$/i.test(accountIdFlag)) {
      stderr("用法：relay deploy cloudflare --account-id <id> --api-token <token> --name <name>");
      return 2;
    }
    const apiToken = flags["api-token"] !== undefined && typeof flags["api-token"] === "string" ? flags["api-token"] : envToken;
    if (!apiToken) {
      stderr("缺少 --api-token（或 CLOUDFLARE_API_TOKEN 环境变量）");
      return 2;
    }
    credentials = { accountId: accountIdFlag, apiToken };
  } else if (platform === "vercel") {
    const token = flags.token !== undefined && typeof flags.token === "string" ? flags.token : envToken;
    if (!token) {
      stderr("用法：relay deploy vercel --token <token> --name <name>");
      return 2;
    }
    credentials = { token };
  } else if (platform === "deno") {
    const token = flags.token !== undefined && typeof flags.token === "string" ? flags.token : envToken;
    const orgDomain = flags["org-domain"];
    if (!token) {
      stderr("缺少 --token（或 DENO_DEPLOY_TOKEN 环境变量）");
      return 2;
    }
    if (!orgDomain || typeof orgDomain !== "string" || !/^[a-z0-9][a-z0-9-]*\.(deno\.com|deno\.net)$/.test(orgDomain)) {
      stderr("缺少 --org-domain（形如 myteam.deno.com）");
      return 2;
    }
    credentials = { token, orgDomain };
  } else {
    stderr(`未知平台：${platform}（支持 cloudflare / vercel / deno）`);
    return 2;
  }

  const nameResult = normalizeName(typeof flags.name === "string" ? flags.name : undefined);
  if (nameResult.error) {
    stderr(nameResult.error);
    return 2;
  }
  const name = nameResult.name;

  const timeoutMs = typeof flags["timeout-ms"] === "string" ? Number(flags["timeout-ms"]) : undefined;

  stdout(`开始部署 ${platform} 中继：${name} …`);
  try {
    const adapters = {
      cloudflare: deployCloudflare,
      vercel: deployVercel,
      deno: deployDeno,
    };
    const result = await adapters[platform]({
      credentials,
      name,
      ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
    });
    const record = {
      id: relayId(),
      name,
      type: platform,
      url: result.url,
      token: result.token,
      platformRef: result.platformRef || null,
      createdAt: new Date().toISOString(),
      enabled: true,
      mock: false,
      lastTest: null,
    };
    await upsertRelay(record);
    stdout(`部署成功`);
    stdout(`  id：${record.id}`);
    stdout(`  url：${record.url}`);
    stdout(`  token：${tokenTail(record.token)}（已打码，完整值存于 relays.json）`);
    if (platform === "vercel" && result.envWarning && result.envWarning.failed) {
      stdout(`  提示：RELAY_TOKEN env 写入失败，请在 Vercel 项目设置手动配置`);
    }
    return 0;
  } catch (err) {
    stderr(`部署失败：${String(err.message || err).slice(0, 300)}`);
    return 1;
  }
}
