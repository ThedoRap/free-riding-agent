import { deployCloudflare } from "../../deploy/cloudflare.js";
import { deployVercel } from "../../deploy/vercel.js";
import { deployDeno } from "../../deploy/deno.js";
import { relayId, deployId } from "../../util/id.js";
import { upsertRelay, removeRelay, setEnabled as storeSetEnabled, readRelays } from "../../store/relays-store.js";
import { probeRelay } from "../../relays/probe.js";
import { tokenTail } from "../../util/token.js";
import { logError, logInfo } from "../../gateway/logbuf.js";

/**
 * relay-service（console-frontend-design §2）：
 * - 包装 deploy/*（platform+credentials → 事件流；**必须传 onEvent**——真实部署的 UI
 *   步骤流由它驱动，§5.0 契约；事件写入回放缓冲，终态后保留 10 分钟）；
 * - MOCK_DEMO=1 时不调平台 API，自产同 schema 合成 step 流，产物落盘为 mock 记录；
 * - probe 三态包装。
 * 凭据生命周期：请求体 → 本函数局部变量 → 平台 API → 不可达；禁止写任何 store/日志/事件 detail。
 */

const EVENT_TTL_MS = 10 * 60 * 1000;
const STEP_NAMES = {
  cloudflare: ["upload-script", "enable-subdomain", "fetch-subdomain", "rollback-delete"],
  vercel: ["create-deployment", "disable-protection", "poll-ready", "write-env", "cleanup-delete"],
  deno: ["create-app", "deploy-code", "poll-revision", "cleanup-delete-app"],
};

const deployBuffers = new Map(); // deployId → { events: [], done: bool, outcome: null|"result"|"error", createdAt, result }

function gcBuffers() {
  const now = Date.now();
  for (const [key, buf] of deployBuffers) {
    if (buf.done && now - buf.createdAt > EVENT_TTL_MS) deployBuffers.delete(key);
  }
}

function pushEvent(buf, event) {
  buf.events.push(event);
}

function makeEventHandler(buf) {
  return (event) => {
    pushEvent(buf, event);
  };
}

export function getDeployBuffer(idValue) {
  gcBuffers();
  return deployBuffers.get(idValue) || null;
}

/** 部署入口（POST /api/relays 的业务层）。返回 { deployId, events }（202 快照）。 */
export async function startDeployment({ platform, name, credentials }) {
  gcBuffers();
  const idValue = deployId();
  const buf = { events: [], done: false, outcome: null, createdAt: Date.now(), result: null };
  deployBuffers.set(idValue, buf);

  const isMock = process.env.MOCK_DEMO === "1";

  // 异步执行部署（202 立即返回，进度走 SSE）
  (async () => {
    try {
      let deployed;
      if (isMock) {
        deployed = await mockDeploy({ buf, platform, name });
      } else {
        const adapters = {
          cloudflare: deployCloudflare,
          vercel: deployVercel,
          deno: deployDeno,
        };
        const adapter = adapters[platform];
        // 真实部署路径必须传 onEvent（§5.0）——UI 步骤流不依赖 MOCK_DEMO
        deployed = await adapter({
          credentials,
          name,
          onEvent: makeEventHandler(buf),
        });
      }
      // 落盘 relay 记录（RELAY_TOKEN 落盘；API 凭据不落盘）
      const record = {
        id: relayId(),
        name,
        type: platform,
        url: deployed.url,
        token: deployed.token,
        platformRef: deployed.platformRef || null,
        createdAt: new Date().toISOString(),
        enabled: true,
        mock: isMock,
        lastTest: null,
      };
      await upsertRelay(record);
      const resultEvent = { type: "result", relayId: record.id, url: record.url };
      pushEvent(buf, resultEvent);
      buf.done = true;
      buf.outcome = "result";
      buf.result = { relayId: record.id, url: record.url };
      logInfo("deploy", `部署成功：${name}`);
    } catch (err) {
      pushEvent(buf, { type: "error", message: safeDeployMessage(err) });
      buf.done = true;
      buf.outcome = "error";
      logError("deploy", `部署失败：${safeDeployMessage(err)}`);
    }
  })();

  return { deployId: idValue, events: [...buf.events] };
}

/** MOCK_DEMO 合成事件流（同 schema；2s 间隔由 sleep 注入，测试可加速） */
async function mockDeploy({ buf, platform, name }) {
  const steps = (STEP_NAMES[platform] || ["create-app", "deploy-code", "poll-revision"]).filter(
    (s) => !s.startsWith("cleanup") && !s.startsWith("rollback")
  );
  let seq = 0;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const stepName of steps) {
    pushEvent(buf, { type: "step", seq: ++seq, name: stepName, status: "running", detail: "演示部署步骤" });
    await sleep(50); // 演示间隔（快速可观测；不阻塞 UI）
    pushEvent(buf, { type: "step", seq: ++seq, name: stepName, status: "done", detail: "演示步骤完成" });
  }
  return {
    url: `https://${name}.mock.relay.local`, // §11.2：固定保留样式域名，永不解析
    token: null, // mock 记录无真实 RELAY_TOKEN
    platformRef: null,
  };
}

/** 部署错误 → 安全消息（不含凭据与平台原始响应体全文） */
function safeDeployMessage(err) {
  const text = String(err?.message || "部署失败");
  // 凭据字样兜底过滤
  return text.replace(/(token|Bearer)[^\s]*/gi, "****").slice(0, 200);
}

/** 中继列表（存储/API 同构——硬约束 20：字段一一对应，无推导层） */
export async function listRelays() {
  const relays = await readRelays();
  return relays.map((r) => relayForApi(r));
}

export function relayForApi(r) {
  return {
    id: r.id,
    name: r.name,
    type: r.type,
    url: r.url,
    tokenTail: tokenTail(r.token),
    enabled: r.enabled !== false,
    mock: Boolean(r.mock),
    createdAt: r.createdAt,
    ip: r.ip || null,
    interface: r.interface || null,
    ips: Array.isArray(r.ips) ? r.ips : [],
    vps: r.vps || null,
    lastTest: r.lastTest || null,
  };
}

/** 注册自定义中继（用户已有外部中继 URL）；type=socks 为 SOCKS5 代理通道。 */
export async function createCustomRelay({ name, url, token, type = "custom" }) {
  const isSocks = type === "socks";
  const record = {
    id: relayId(),
    name,
    type: isSocks ? "socks" : "custom",
    url: isSocks ? String(url).trim() : String(url).replace(/\/+$/, ""),
    token: token || null,
    platformRef: null,
    createdAt: new Date().toISOString(),
    enabled: true,
    mock: false,
    ip: null,
    interface: null,
    ips: [],
    vps: null,
    lastTest: null,
  };
  await upsertRelay(record);
  return relayForApi(record);
}

export async function testRelay(idValue) {
  const relays = await readRelays();
  const relay = relays.find((r) => r.id === idValue);
  if (!relay) {
    const err = new Error("中继不存在");
    err.code = "not_found";
    throw err;
  }
  const result = await probeRelay(relay); // probe 判定后直接落盘（写入点唯一）
  logInfo("probe", `relay test：${result.status}`);
  return result;
}

export async function setRelayEnabled(idValue, enabled) {
  const ok = await storeSetEnabled(idValue, Boolean(enabled));
  if (!ok) {
    const err = new Error("中继不存在");
    err.code = "not_found";
    throw err;
  }
  return enabled;
}

export async function deleteRelay(idValue) {
  const ok = await removeRelay(idValue);
  if (!ok) {
    const err = new Error("中继不存在");
    err.code = "not_found";
    throw err;
  }
  return true;
}
