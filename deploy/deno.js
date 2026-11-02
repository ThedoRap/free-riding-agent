import { denoMainSource } from "../templates/index.js";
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
 * Deno Deploy 适配器（设计 §5.3；
 *
 * 步骤枚举：create-app → deploy-code → poll-revision（失败路径 cleanup-delete-app）。
 * RELAY_TOKEN 生成期嵌入 main.ts 源码（§4.2 注，弃用 app config env 注入路径）。
 * 409 → 「名称已存在」失败，不清理（app 是既存资源）。
 */

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_API_BASE = "https://api.deno.com/v2";

export async function deployDeno({
  credentials,
  name,
  apiBaseUrl = DEFAULT_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sleepFn = defaultSleep,
  onEvent,
} = {}) {
  const emit = createStepEmitter(onEvent);
  const token = String(credentials?.token || "").trim();
  const orgDomain = String(credentials?.orgDomain || "").trim();
  if (!token || !orgDomain) throw new DeployError("deno", "缺少 token 或 orgDomain");

  const relayToken = generateToken();
  const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  const deleteApp = async () => {
    await deployFetch(`${apiBaseUrl}/apps/${appId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {});
  };

  // 1. 建应用
  emit("create-app", "running", "创建 Deno Deploy 应用");
  let appId;
  try {
    const createAppRes = await deployFetch(`${apiBaseUrl}/apps`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        slug: name,
        labels: { "custom.kind": "codebuddy-gateway-relay" },
        config: { install: "deno install", runtime: { type: "dynamic", entrypoint: "main.ts" } },
      }),
    });
    if (!createAppRes.ok) {
      if (createAppRes.status === 409) {
        emit("create-app", "failed", "应用名已存在");
        throw new DeployError("deno", `应用 "${name}" 已存在，请换一个名称`, { status: 409 });
      }
      const msg = await platformErrorMessage(createAppRes, "创建应用失败");
      emit("create-app", "failed", "创建 Deno Deploy 应用失败");
      throw new DeployError("deno", msg, { status: createAppRes.status });
    }
    const app = await createAppRes.json();
    appId = app.id;
    emit("create-app", "done", "应用已创建");
  } catch (err) {
    if (!(err instanceof DeployError)) emit("create-app", "failed", "创建 Deno Deploy 应用失败");
    throw err;
  }

  // 2. 部署 main.ts（失败 → DELETE app 清理）
  emit("deploy-code", "running", "上传部署代码");
  let revisionId;
  try {
    const deployRes = await deployFetch(`${apiBaseUrl}/apps/${appId}/deploy`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        assets: {
          "main.ts": { kind: "file", content: denoMainSource(relayToken), encoding: "utf-8" },
        },
      }),
    });
    if (!deployRes.ok) {
      const msg = await platformErrorMessage(deployRes, "部署代码失败");
      emit("deploy-code", "failed", "部署代码失败");
      emit("cleanup-delete-app", "warn", "清理失败应用");
      await deleteApp();
      emit("cleanup-delete-app", "done", "已清理失败应用");
      throw new DeployError("deno", msg, { status: deployRes.status });
    }
    const revision = await deployRes.json();
    revisionId = revision.id;
    emit("deploy-code", "done", "代码已上传");
  } catch (err) {
    if (!(err instanceof DeployError)) {
      emit("deploy-code", "failed", "部署代码失败");
      emit("cleanup-delete-app", "warn", "清理失败应用");
      await deleteApp();
      emit("cleanup-delete-app", "done", "已清理失败应用");
    }
    throw err;
  }

  // 3. 轮询 revision（failed/超时 → DELETE app 清理）
  emit("poll-revision", "running", "轮询版本状态");
  try {
    await pollUntil({
      platform: "deno",
      intervalMs: 2000,
      deadlineMs: timeoutMs,
      sleepFn,
      fn: async () => {
        const res = await deployFetch(`${apiBaseUrl}/revisions/${revisionId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) return { done: false };
        const data = await res.json();
        if (data.status === "succeeded") return { done: true, value: data };
        if (data.status !== "queued" && data.status !== "building") {
          throw new DeployError("deno", `部署失败，版本状态：${data.status}`, { status: res.status });
        }
        return { done: false };
      },
    });
    emit("poll-revision", "done", "版本部署成功");
  } catch (err) {
    emit("poll-revision", "failed", err.code === "timeout" ? "轮询超时" : "版本状态异常");
    emit("cleanup-delete-app", "warn", "清理失败应用");
    await deleteApp();
    emit("cleanup-delete-app", "done", "已清理失败应用");
    throw err;
  }

  // 4. 拼 URL（无 API 调用）
  const orgSlug = orgDomain.split(".")[0];
  const url = `https://${name}.${orgSlug}.deno.net`;
  return {
    relayId: null,
    url,
    token: relayToken,
    platformRef: { deno: { appId } },
  };
}

export async function purgeDeno({ credentials, platformRef }) {
  const token = credentials?.token;
  const appId = platformRef?.deno?.appId;
  if (!token || !appId) return { purged: false, reason: "缺少远端清理凭证" };
  const res = await deployFetch(`https://api.deno.com/v2/apps/${appId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  return { purged: res.ok };
}
