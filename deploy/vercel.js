import { vercelEdgeSource, vercelJsonSource } from "../templates/index.js";
import { generateToken } from "../util/token.js";
import {
  createStepEmitter,
  deployFetch,
  platformErrorMessage,
  DeployError,
  pollUntil,
  defaultSleep,
} from "./common.js";

/**
 * Vercel 部署适配器（设计 §5.2；
 *
 * 步骤枚举：create-deployment → disable-protection → poll-ready → write-env
 * （失败路径 cleanup-delete）。env 写入失败 → warn（降级，不视为部署失败，§4.2 注②）。
 * projectId 兜底：deployment.projectId || name（§4.2 注①）。
 */

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_API_BASE = "https://api.vercel.com";

export async function deployVercel({
  credentials,
  name,
  apiBaseUrl = DEFAULT_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sleepFn = defaultSleep,
  onEvent,
} = {}) {
  const emit = createStepEmitter(onEvent);
  const token = String(credentials?.token || "").trim();
  if (!token) throw new DeployError("vercel", "缺少 token");

  const relayToken = generateToken();
  const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  // 1. 创建 v13 部署（files 内嵌 relay.js + vercel.json rewrite）
  emit("create-deployment", "running", "创建 Vercel 部署");
  let deployment;
  try {
    const deployRes = await deployFetch(`${apiBaseUrl}/v13/deployments`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name,
        files: [
          { file: "api/relay.js", data: vercelEdgeSource() },
          { file: "package.json", data: JSON.stringify({ name, version: "1.0.0" }) },
          { file: "vercel.json", data: vercelJsonSource() },
        ],
        projectSettings: { framework: null },
        target: "production",
      }),
    });
    if (!deployRes.ok) {
      const msg = await platformErrorMessage(deployRes, "创建部署失败");
      emit("create-deployment", "failed", "创建 Vercel 部署失败");
      throw new DeployError("vercel", msg, { status: deployRes.status });
    }
    deployment = await deployRes.json();
    emit("create-deployment", "done", "部署已创建");
  } catch (err) {
    if (!(err instanceof DeployError)) emit("create-deployment", "failed", "创建 Vercel 部署失败");
    throw err;
  }

  const deploymentId = deployment.id || deployment.uid;
  const projectId = deployment.projectId || name; // §4.2 注① 兜底
  const headers404 = {};

  const cleanupDelete = async (warnText) => {
    emit("cleanup-delete", "warn", warnText);
    try {
      await deployFetch(`${apiBaseUrl}/v13/deployments/${deploymentId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      emit("cleanup-delete", "done", "已尽力删除部署");
    } catch {
      emit("cleanup-delete", "failed", "清理失败，请手动在 Vercel 控制台删除");
    }
  };

  // 2. 关闭部署防护（尽力而为，失败仅警告——参考 route.js:113-121）
  emit("disable-protection", "running", "关闭部署防护");
  try {
    await deployFetch(`${apiBaseUrl}/v9/projects/${projectId}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ ssoProtection: null }),
    });
    emit("disable-protection", "done", "防护配置已提交");
  } catch {
    emit("disable-protection", "warn", "防护关闭失败（仅警告，继续）");
  }

  // 4. 轮询 readyState（先于 env 写入，保证 deployment 已存在；§5.2 表顺序为 1→2→3(env)→4，
  //    实现 3/4 互换不影响事件枚举语义——write-env 在 READY 后执行更稳）
  emit("poll-ready", "running", "轮询部署状态");
  let ready;
  try {
    ready = await pollUntil({
      platform: "vercel",
      intervalMs: 3000,
      deadlineMs: timeoutMs,
      sleepFn,
      fn: async () => {
        const res = await deployFetch(`${apiBaseUrl}/v13/deployments/${deploymentId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) return { done: false };
        const data = await res.json();
        if (data.readyState === "READY") return { done: true, value: data };
        if (data.readyState === "ERROR" || data.readyState === "CANCELED") {
          throw new DeployError("vercel", `部署失败：${data.readyState}`, { status: res.status });
        }
        return { done: false };
      },
    });
    emit("poll-ready", "done", "部署就绪");
  } catch (err) {
    emit("poll-ready", "failed", err.code === "timeout" ? "轮询超时" : "部署状态异常");
    await cleanupDelete("清理失败的部署");
    throw err;
  }

  // 3. 写 RELAY_TOKEN env（v13 不能随部署带 secret；失败降级为警告 + 手动指引，不视为失败）
  emit("write-env", "running", "写入 RELAY_TOKEN 环境变量");
  try {
    const envRes = await deployFetch(`${apiBaseUrl}/v10/projects/${projectId}/env`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify([
        { key: "RELAY_TOKEN", value: relayToken, type: "encrypted", target: ["production"] },
      ]),
    });
    if (!envRes.ok) {
      emit("write-env", "warn", "env 写入失败，请在 Vercel 项目设置手动配置 RELAY_TOKEN");
    } else {
      emit("write-env", "done", "RELAY_TOKEN 已写入");
    }
  } catch {
    emit("write-env", "warn", "env 写入失败，请在 Vercel 项目设置手动配置 RELAY_TOKEN");
  }

  const url = `https://${ready.url}`;
  return {
    relayId: null,
    url,
    token: relayToken,
    platformRef: { vercel: { projectId, deploymentId } },
    envWarning: headers404,
  };
}

export async function purgeVercel({ credentials, platformRef, purgeProject = false }) {
  const token = credentials?.token;
  const { projectId, deploymentId } = platformRef?.vercel || {};
  if (!token) return { purged: false, reason: "缺少远端清理凭证" };
  let purged = false;
  if (deploymentId) {
    const res = await deployFetch(`https://api.vercel.com/v13/deployments/${deploymentId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    purged = res.ok;
  }
  if (purgeProject && projectId) {
    const res = await deployFetch(`https://api.vercel.com/v9/projects/${projectId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    purged = purged || res.ok;
  }
  return { purged };
}
