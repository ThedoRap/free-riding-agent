/**
 * Capy 设备守护进程的生命周期：每个 Capy 账号一条隧道连接 + 模板线程自举。
 *
 * ── 为什么需要这个服务
 *   thread 模式（免费、不依赖桌面端）需要账号里有**一条设备线程**当模板。
 *   没装过桌面端的账号一条都没有。闭环做法：
 *     登录 → 注册设备 → 起 daemon 扮演设备 → daemon ready 后用 device 模式
 *     建一条根线程（此时设备「在线」所以能建）→ 这条根线程成为模板 →
 *     之后每个请求从它派生子线程。
 *
 * ── 生命周期（进程内单例 Map：accountId → daemon）
 *   · 登录完成（capyCompleteHandler）→ startForAccount
 *   · 网关启动（http-server）→ 对所有已启用的 capy 账号 startForAccount
 *   · 账号被禁用 / 删除 → stopForAccount（关隧道；云端会看到设备下线）
 *   · 隧道断线 → daemon 自己 3 秒重连（见 capy-device.js）
 *
 * ── 状态落 meta.daemonState（面板可读）
 *   { online, lastError, sessions, templateJam, bootstrappedAt }
 *   用 mergeAccountMetaFields 合并写（锁内，不覆盖其它字段）。
 *
 * ── 自举只做一次、且可重试
 *   ready 回调里检查账号是否已有模板：有 → 记下 id；没有 → 建。
 *   建失败只记日志，下一次 ready（重连后）会再试 —— 不在失败路径上抛错，
 *   否则一条自举失败会把隧道也带断。
 */

import { logInfo, logWarn } from "../../gateway/logbuf.js";
import { createCapySession, capyEnrollDevice, createDeviceJam, ensureTemplateJam, invalidateTemplate, CapyError, CAPY, DEVICE_WORKSPACE_ROOT } from "../../gateway/capy.js";
import { startDeviceDaemon } from "../../gateway/capy-device.js";
import { readAccounts, keyringKey, openOAuth, mergeAccountMetaFields } from "../../accounts/store.js";
import { directFetch } from "../../net/direct-fetch.js";
import { loginFetchByRelayId } from "../../net/login-scope.js";

/** 自举用的兜底模型：账号还没拉过模型目录时用它（参考实现 README 的实测 id）。 */
const CAPY_FALLBACK_MODEL = "deepseek/deepseek-v4.1-flash-ads";

const daemons = new Map();   // accountId → { stop, status }
const bootstrapping = new Set();

/** 账号凭据 → session（`__client` cookie 在 oauth.accessToken 里）。 */
async function sessionOf(account) {
  const cookie = openOAuth(keyringKey(), account.oauth)?.accessToken || "";
  if (!cookie) return null;
  const relayFetchFn = account.relayId ? await loginFetchByRelayId(account.relayId) : null;
  return { session: createCapySession({ cookie, fetchFn: relayFetchFn || directFetch }), cookie };
}

async function writeState(accountId, patch) {
  try {
    await mergeAccountMetaFields(accountId, { daemonState: { ...(await currentState(accountId)), ...patch } });
  } catch (err) {
    logWarn("capy", `写 daemon 状态失败（${accountId}）：${err?.message || err}`);
  }
}

async function currentState(accountId) {
  const acc = (await readAccounts()).find((a) => a.id === accountId);
  return acc?.meta?.daemonState || {};
}

/**
 * 模板线程自举：账号里没有设备根线程时建一条。
 *
 * ★ 必须在 daemon online 时调用 —— device 模式建线程要求设备在线。
 * ★ 用「只发 init、不追问」的最小消息，建完即闲置；它永远不会被删
 *   （thread 模式只删子线程）。
 */
async function bootstrapTemplate(account, session) {
  const org = String(account.meta?.orgId || "").trim();
  const deviceId = String(account.meta?.deviceId || "").trim();
  if (!org || !deviceId) return;
  if (bootstrapping.has(account.id)) return;
  bootstrapping.add(account.id);
  try {
    invalidateTemplate(org);
    // 先看现在有没有（可能上次已经建过，或用户自己在桌面端开过）
    const existing = await ensureTemplateJam(session, org).catch((err) => (err?.code === "no_template_jam" ? "" : Promise.reject(err)));
    if (existing) {
      await writeState(account.id, { templateJam: existing });
      return;
    }
    const model = String(account.meta?.bootstrapModel || CAPY_FALLBACK_MODEL);
    logInfo("capy", `账号 ${account.id.slice(0, 12)} 没有设备线程，自举一条当模板…`);
    const jamId = await createDeviceJam(session, org, {
      deviceId,
      model,
      message: "init",
      title: "freeload-gateway template",
      signal: AbortSignal.timeout(30_000),
    });
    invalidateTemplate(org);
    await writeState(account.id, { templateJam: jamId, bootstrappedAt: new Date().toISOString() });
    logInfo("capy", `模板线程就绪：${jamId}`);
  } catch (err) {
    logWarn("capy", `自举模板线程失败（下次隧道就绪时重试）：${err?.message || err}`);
    await writeState(account.id, { lastError: `自举失败：${err?.message || err}` });
  } finally {
    bootstrapping.delete(account.id);
  }
}

/**
 * 为一个账号拉起 daemon（已存在则先停旧的 —— 凭据可能更新过）。
 * 缺设备凭据时先注册一台设备再起。
 *
 * @param {object} accountOrRef 只要有 `id`（和 `provider`）即可 —— 完整记录会从库里重读。
 *   ★ 2026-11-24 审查 P0-2：调用方（登录端点）传进来的是 `importAccount()` 的返回值，
 *   那是 `accountForApi()` 形状 —— **没有 oauth、没有 meta**。第一版直接拿它用，
 *   `sessionOf()` 取不到 cookie → daemon 从来没起过，而前端显示「隧道已建立」。
 *   现在一律按 id 从 `readAccounts()` 重读完整记录，不再信任入参里的凭据字段。
 */
export async function startForAccount(accountOrRef) {
  if (accountOrRef?.provider !== "capy" || !accountOrRef?.id) return null;
  const accountId = String(accountOrRef.id);
  stopForAccount(accountId);
  const account = (await readAccounts().catch(() => [])).find((a) => a.id === accountId);
  if (!account) {
    await writeState(accountId, { online: false, lastError: "账号不存在" });
    return null;
  }
  const made = await sessionOf(account);
  if (!made) {
    await writeState(accountId, { online: false, lastError: "缺少 __client 凭据" });
    return null;
  }
  let meta = account.meta || {};
  // 没有设备凭据（手工导入的账号可能没有）：注册一台
  if (!meta.deviceToken || !meta.deviceId) {
    try {
      const d = await capyEnrollDevice(made.session, { hostname: "freeload-gateway", org: String(meta.orgId || "").trim() });
      /**
       * ★ 键名必须统一（审查 P0-2 第二处）：enroll 返回的是 `{ deviceId, token, machineId }`，
       *   而下面读的是 `meta.deviceToken`。第一版 `meta = { ...meta, ...d }` 把 `token`
       *   原样并进去 → `meta.deviceToken` 仍是空 → 过不了校验直接 return。
       *   落库与内存用同一组键名，别让一个 `token`/`deviceToken` 的拼写差拆掉整条链。
       */
      const deviceFields = { deviceId: d.deviceId, deviceToken: d.token, machineId: d.machineId };
      await mergeAccountMetaFields(accountId, deviceFields);
      meta = { ...meta, ...deviceFields };
      logInfo("capy", `账号 ${accountId.slice(0, 12)} 已注册设备 ${d.deviceId}`);
    } catch (err) {
      await writeState(accountId, { online: false, lastError: `注册设备失败：${err?.message || err}` });
      return null;
    }
  }
  const org = String(meta.orgId || "").trim();
  const token = String(meta.deviceToken || "").trim();
  const deviceId = String(meta.deviceId || "").trim();
  if (!org || !token || !deviceId) {
    await writeState(accountId, { online: false, lastError: "账号缺少 orgId / deviceId / deviceToken，请重新登录" });
    return null;
  }

  try {
    const daemon = startDeviceDaemon({
      token,
      deviceId,
      hostname: "freeload-gateway",
      workspace: DEVICE_WORKSPACE_ROOT,   // 与 createDeviceJam 的 root 同源
      onReady: () => {
        writeState(accountId, { online: true, lastError: "" }).catch(() => {});
        // 自举不 await：onReady 在 WS 消息回调里，不能让建线程阻塞隧道的心跳
        // account 是上面从库里重读的完整记录；meta 已含 enroll 后补齐的设备字段（若有）
        const fresh = { ...account, meta };
        void bootstrapTemplate(fresh, made.session);
      },
    });
    daemons.set(accountId, daemon);
    logInfo("capy", `设备守护进程已启动：账号 ${accountId.slice(0, 12)} 设备 ${deviceId}`);
    return daemon;
  } catch (err) {
    await writeState(accountId, { online: false, lastError: `启动守护进程失败：${err?.message || err}` });
    return null;
  }
}

export function stopForAccount(accountId) {
  const d = daemons.get(accountId);
  if (!d) return false;
  try { d.stop(); } catch { /* 已停止 */ }
  daemons.delete(accountId);
  return true;
}

/** 网关启动：对所有已启用的 capy 账号拉起守护进程。 */
export async function startAll() {
  const accounts = await readAccounts().catch(() => []);
  const list = accounts.filter((a) => a.provider === "capy" && a.enabled !== false);
  if (list.length === 0) return;
  logInfo("capy", `启动时拉起 ${list.length} 个 Capy 设备守护进程`);
  for (const acc of list) {
    await startForAccount(acc);
  }
}

/** 账号启用/禁用/删除后的同步：禁用或删除 → 停隧道；启用 → 起隧道。 */
export async function syncAfterChange(accountId, { enabled }) {
  if (enabled === false) {
    stopForAccount(accountId);
    return;
  }
  const acc = (await readAccounts()).find((a) => a.id === accountId);
  if (acc?.provider === "capy" && acc.enabled !== false) await startForAccount(acc);
}

/** 面板/额度页读取的守护进程状态。 */
export function daemonStatusOf(accountId) {
  return daemons.get(accountId)?.status?.() || null;
}

export { CAPY, CapyError };
