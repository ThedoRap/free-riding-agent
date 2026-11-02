import { cloudflareWorkerSource } from "../templates/index.js";
import { generateToken } from "../util/token.js";
import {
  createStepEmitter,
  deployFetch,
  platformErrorMessage,
  DeployError,
} from "./common.js";

/**
 * Cloudflare 部署适配器（设计 §5.1；
 *
 * 签名（§5.0 统一契约）：
 * deployCloudflare({ credentials:{accountId, apiToken}, name, apiBaseUrl?, timeoutMs?, sleepFn?, onEvent? })
 *   → { relayId, url, platformRef }；失败抛 DeployError（终态 error 事件先于抛出发射）。
 * 步骤枚举：upload-script → enable-subdomain → fetch-subdomain（失败路径 rollback-delete）。
 */

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";

export async function deployCloudflare({
  credentials,
  name,
  apiBaseUrl = DEFAULT_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sleepFn,
  onEvent,
} = {}) {
  const emit = createStepEmitter(onEvent);
  const accountId = String(credentials?.accountId || "").trim();
  const apiToken = String(credentials?.apiToken || "").trim();
  if (!accountId || !apiToken) {
    throw new DeployError("cloudflare", "缺少 accountId 或 apiToken");
  }

  const relayToken = generateToken(); // 部署时生成 RELAY_TOKEN（硬约束 3④）
  const scriptUrl = `${apiBaseUrl}/accounts/${accountId}/workers/scripts/${name}`;
  const authHeaders = { Authorization: `Bearer ${apiToken}` };

  // 1. 上传 Worker（multipart：index.js + metadata，含 RELAY_TOKEN secret_text 绑定）
  emit("upload-script", "running", "上传 Worker");
  const formData = new FormData();
  formData.append(
    "index.js",
    new Blob([cloudflareWorkerSource()], { type: "application/javascript+module" }),
    "index.js"
  );
  formData.append(
    "metadata",
    new Blob(
      [
        JSON.stringify({
          main_module: "index.js",
          compatibility_date: "2024-03-20",
          bindings: [{ type: "secret_text", name: "RELAY_TOKEN", text: relayToken }],
          observability: { enabled: true },
        }),
      ],
      { type: "application/json" }
    ),
    "metadata.json"
  );

  let uploadOk = false;
  try {
    const uploadRes = await deployFetch(scriptUrl, {
      method: "PUT",
      headers: authHeaders,
      body: formData,
    });
    if (!uploadRes.ok) {
      const msg = await platformErrorMessage(uploadRes, "上传 Worker 失败");
      emit("upload-script", "failed", "上传 Worker 失败");
      throw new DeployError("cloudflare", msg, { status: uploadRes.status });
    }
    uploadOk = true;
    emit("upload-script", "done", "Worker 上传完成");
  } catch (err) {
    if (!(err instanceof DeployError)) emit("upload-script", "failed", "上传 Worker 失败");
    throw err;
  }

  const failWithRollback = async (message, status) => {
    emit("rollback-delete", "warn", "回滚删除 Worker");
    try {
      await deployFetch(scriptUrl, { method: "DELETE", headers: authHeaders });
      emit("rollback-delete", "done", "已回滚删除 Worker");
    } catch {
      emit("rollback-delete", "failed", "回滚失败，请手动删除残留脚本");
    }
    throw new DeployError("cloudflare", message, { status });
  };

  // 2. 启用 workers.dev 子域（失败仅警告，与参考 route.js:100-104 一致）
  let enableOk = true;
  emit("enable-subdomain", "running", "启用 workers.dev 子域");
  try {
    const enableRes = await deployFetch(`${scriptUrl}/subdomain`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    if (!enableRes.ok) {
      enableOk = false;
      emit("enable-subdomain", "warn", "子域启用失败（仅警告，继续）");
    } else {
      emit("enable-subdomain", "done", "子域已启用");
    }
  } catch {
    enableOk = false;
    emit("enable-subdomain", "warn", "子域启用失败（仅警告，继续）");
  }

  // 3. 取 workers.dev 子域 → 拼最终 URL
  emit("fetch-subdomain", "running", "查询 workers.dev 子域");
  const deadline = Date.now() + Math.max(timeoutMs, 1000);
  let subdomain = null;
  while (Date.now() < deadline) {
    try {
      const res = await deployFetch(`${apiBaseUrl}/accounts/${accountId}/workers/subdomain`, {
        method: "GET",
        headers: { ...authHeaders, "Content-Type": "application/json" },
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.result?.subdomain) {
          subdomain = data.result.subdomain;
          break;
        }
      }
    } catch {
      // 重试直到 deadline（GET 类 1 次语义放宽为短窗重试，§8.1）
    }
    if (sleepFn) await sleepFn(1000);
  }

  if (!subdomain) {
    await failWithRollback(
      "已上传 Worker 但获取 workers.dev 子域失败，请确认已在 Cloudflare 后台开通 workers.dev 子域",
      null
    );
  }
  emit("fetch-subdomain", "done", "子域查询完成");

  const url = `https://${name}.${subdomain}.workers.dev`;
  return {
    relayId: null, // 由调用层（CLI/relay-service）生成并落盘
    url,
    token: relayToken,
    platformRef: { cloudflare: { accountId, scriptName: name } },
    uploadOk,
    enableSubdomainOk: enableOk,
  };
}

/** relay remove --purge 的远端清理（§5.4） */
export async function purgeCloudflare({ credentials, platformRef }) {
  const accountId = credentials?.accountId || platformRef?.cloudflare?.accountId;
  const scriptName = platformRef?.cloudflare?.scriptName;
  const apiToken = credentials?.apiToken;
  if (!accountId || !scriptName || !apiToken) return { purged: false, reason: "缺少远端清理凭证" };
  const res = await deployFetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${scriptName}`,
    { method: "DELETE", headers: { Authorization: `Bearer ${apiToken}` } }
  );
  return { purged: res.ok, status: res.status };
}
