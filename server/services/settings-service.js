import { readConfig, writeConfig, hashApiKey, gatewayAuthEnabled, enabledApiKeyCount } from "../../config/settings-store.js";
import { tokenTail } from "../../util/token.js";
import { readRelays } from "../../store/relays-store.js";
import { applyPanelAuthPatch } from "./panel-auth-service.js";
import { TASK_KEYS, defaultTaskTimes, normalizeTaskTime, isLegacyDefaultTime } from "./task-definitions.js";
import { normalizeCavemanLevel } from "../../rtk/cavemanPrompts.js";
import { normalizePonytailLevel } from "../../rtk/ponytailPrompt.js";
import { normalizeLabPatch } from "../../rtk/labSettings.js";
import { MAX_PURGE_INJECT_CHARS } from "../../rtk/purge.js";
import { setSystemLogRetentionHours } from "../../gateway/logbuf.js";

const DEFAULT_SYSTEM_LOG_RETENTION_HOURS = 24;
/** 上游模型定时刷新的默认时刻：凌晨 3:30，避开 00:10~01:30 的签到高峰。 */
export const DEFAULT_MODEL_REFRESH_TIME = "03:30";
/** 复读重试上限：再多也不划算（每次重试都是一次真实上游消耗）。 */
export const MAX_LOOP_RETRY_COUNT = 2;

function normalizeLoopRetryCount(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(MAX_LOOP_RETRY_COUNT, Math.floor(n));
}

/**
 * settings-service（console-frontend-design §2）：config.json 读写（原子写，同后端 store 纪律）。
 * gatewayApiKey 落盘只存 sha256 哈希 + 尾号 hint（明文永不落盘）。
 */

/**
 * 把一份「任务开关」对象规范化成落盘形态。
 *
 * ── 为什么必须从 TASK_KEYS 派生，而不是逐个手写 ─────────────
 * 这里原先是一张手写的 12 键白名单。任务定义早已扩到 17 个，多出来的
 * kukuCheckin / loomyCheckin / codeartsWelfare / officeaceCheckin /
 * workbuddyGrowth **在这道白名单里被静默丢弃** —— 用户在界面上勾了「成长任务」，
 * 界面提示「已开启」，但存盘时这个键直接消失，刷新后复选框回到未勾选。
 * 表现就是「勾选无效」，而接口返回 200、没有任何报错，极难排查。
 *
 * 白名单本身仍要保留（不能让客户端往 config 里塞任意键），但**成员必须由
 * 任务定义派生**：新增任务时只改 task-definitions.js 一处，这里自动跟上。
 * 值统一归一成布尔，避免存进字符串 "true"/1 这类形态后调度侧判定不一致。
 */
function normalizeAutoTasks(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const out = {};
  for (const key of TASK_KEYS) out[key] = source[key] === true;
  return out;
}

export async function getSettings() {
  const config = await readConfig();
  const autoTasks = config.autoTasks || {};
  const configuredTimes = config.autoTaskTimes || {};
  const autoTaskTimes = defaultTaskTimes();
  for (const key of TASK_KEYS) {
    const time = normalizeTaskTime(configuredTimes[key]);
    if (!time) continue;
    // 旧默认值（08:00 起）视为「用户没改过」，直接采用新的默认时间；
    // 其余值按用户自定义原样保留。
    if (isLegacyDefaultTime(key, time)) continue;
    autoTaskTimes[key] = time;
  }
  // ── 鉴权状态（2026-11-14 修复：首页误报「未启用」）
  // 原来只看 config.gatewayApiKeyHash，于是「在 API Keys 页建的 Key」不进判定，
  // 首页显示「未启用 / /v1/* 不校验 Key」—— 而数据面其实是校验的（http-server
  // 的 hasGatewayKey 含多 Key），服务又常绑在公网，误报会让人以为在裸奔。
  // 这里统一成数据面口径（env key / config 哈希 / 任一启用的多 Key）。
  const envKey = process.env.GATEWAY_API_KEY || null;
  const envKeySet = Boolean(envKey);
  const legacyKeySet = Boolean(config.gatewayApiKeyHash);
  const apiKeyCount = enabledApiKeyCount(config);
  return {
    // 语义已扩为「数据面鉴权是否启用」（含多 Key 与 env key），见 config/settings-store.js
    // ★ 这是 /v1/* 数据面口径，**不代表**管理 API（/api/*）已受保护：
    //   多 Key 是发给客户端的，不能访问控制面；没有单一网关密钥时 /api/* 只靠
    //   面板登录会话或回环限制（见 server/http-server.js 的 unconfiguredAccessGate）。
    //   首页「鉴权」一栏是数据面状态，读成「管理台已上锁」是误读。
    gatewayApiKeySet: gatewayAuthEnabled(config, envKey),
    gatewayApiKeyHint: legacyKeySet ? `****${config.gatewayApiKeyHint || ""}` : null,
    // 新增字段（只加不删，向后兼容）：env key 是否生效、以及可管理的已启用 Key 数量。
    // authKeyCount 只数「面板里能看到的 Key」（legacy + 多 Key），env key 单独用布尔表达，
    // 否则首页会显示一个 API Keys 页里根本不存在的数量。
    gatewayEnvKeySet: envKeySet,
    authKeyCount: apiKeyCount + (legacyKeySet ? 1 : 0),
    defaultRelayId: config.defaultRelayId || null,
    defaultProvider: config.defaultProvider || "auto",
    groupOnly: config.groupOnly === true,
    systemLogRetentionHours: Number.isFinite(Number(config.systemLogRetentionHours)) && Number(config.systemLogRetentionHours) >= 0
      ? Number(config.systemLogRetentionHours)
      : DEFAULT_SYSTEM_LOG_RETENTION_HOURS,
    rtkEnabled: config.rtkEnabled !== false,
    // 输出复读守卫（默认开）与命中后的重试次数（默认 0 = 只截断不重试）
    loopGuardEnabled: config.loopGuardEnabled !== false,
    loopRetryCount: normalizeLoopRetryCount(config.loopRetryCount),
    loopRetryMax: MAX_LOOP_RETRY_COUNT,
    cavemanEnabled: config.cavemanEnabled === true,
    cavemanLevel: normalizeCavemanLevel(config.cavemanLevel),
    ponytailEnabled: config.ponytailEnabled === true,
    ponytailLevel: normalizePonytailLevel(config.ponytailLevel),
    // 实验室：Purge 指令清洗（按 key 开放红队/越狱）
    purgeEnabled: config.purgeEnabled === true,
    purgeRedteamKeys: Array.isArray(config.purgeRedteamKeys) ? config.purgeRedteamKeys.map(String) : [],
    purgeJailbreakKeys: Array.isArray(config.purgeJailbreakKeys) ? config.purgeJailbreakKeys.map(String) : [],
    purgeInject: typeof config.purgeInject === "string" ? config.purgeInject : "",
    purgeInjectMaxChars: MAX_PURGE_INJECT_CHARS,
    // 强化段默认开：面板的复选框必须与网关读到的值同源，否则又会出现「显示关了其实开着」
    purgeBoost: config.purgeBoost !== false,
    // 拒绝重试默认开（2026-11-12 P4）：同上，面板必须拿到真实值
    purgeRetryOnRefusal: config.purgeRetryOnRefusal !== false,
    // 与网关同样展开/裁剪（旧配置里可能是一行多个模型名），面板看到的就是实际生效的
    purgeInjectByModel: normalizeLabPatch({
      purgeInjectByModel: config.purgeInjectByModel,
    }).purgeInjectByModel || {},
    // 用户删掉的内置按模型默认：面板据此不再把该行画回来
    purgeSuppressedModels: normalizeLabPatch({
      purgeSuppressedModels: config.purgeSuppressedModels,
    }).purgeSuppressedModels || [],
    // Loomy 签名常量已内置（accounts/loomy-constants.js），不再对外暴露
    // 「是否已配置」——那个字段只服务于已删除的设置页输入框，也没有写入口了。
    // 旧版本遗留的加密文件仍会被 loomySigningKey / loomyCredentials 读到（兼容
    // 既有部署），要清掉手动删 ~/.codebuddy-gateway/loomy-auth.json 即可。
    // 由 TASK_KEYS 派生：新增任务不必再改这里（见 normalizeAutoTasks 的说明）
    autoTasks: normalizeAutoTasks(autoTasks),
    autoTaskTimes,
    // 上游模型定时刷新（2026-11-18）：与 autoTasks 分开，因为它是全局操作而非按账号任务
    modelRefreshEnabled: config.modelRefreshEnabled === true,
    modelRefreshTime: normalizeTaskTime(config.modelRefreshTime) || DEFAULT_MODEL_REFRESH_TIME,
    modelRefreshLastRun: typeof config.modelRefreshLastRun === "string" ? config.modelRefreshLastRun : null,
    panelAuth: {
      enabled: Boolean(config.panelAuth?.enabled),
      username: config.panelAuth?.username || "admin",
      passwordSet: Boolean(config.panelAuth?.passwordHash),
    },
  };
}

/**
 * 保存设置。返回 { updated }；defaultRelayId 校验失败抛 {code:"validation_failed"}。
 */
export async function saveSettings(patch) {
  const config = await readConfig();
  const next = { ...config };

  if (patch.gatewayApiKey !== undefined && patch.gatewayApiKey !== null && String(patch.gatewayApiKey).length > 0) {
    const key = String(patch.gatewayApiKey);
    // §8.3：长度 ≥16、仅 [A-Za-z0-9_-]（base64url 形态）
    if (key.length < 16 || !/^[A-Za-z0-9_-]+$/.test(key)) {
      const err = new Error("gatewayApiKey 长度须 ≥16 且仅含字母数字下划线连字符");
      err.code = "validation_failed";
      throw err;
    }
    next.gatewayApiKeyHash = hashApiKey(key);
    next.gatewayApiKeyHint = tokenTail(key);
  }

  if (patch.defaultRelayId !== undefined) {
    if (patch.defaultRelayId === null || patch.defaultRelayId === "") {
      next.defaultRelayId = null;
    } else {
      const relays = await readRelays();
      const relay = relays.find((r) => r.id === patch.defaultRelayId);
      if (!relay || relay.enabled === false) {
        const err = new Error("defaultRelayId 必须指向存在且启用的中继");
        err.code = "validation_failed";
        throw err;
      }
      next.defaultRelayId = patch.defaultRelayId;
    }
  }

  if (patch.defaultProvider !== undefined) {
    const p = String(patch.defaultProvider);
    const allowed = [
      "auto", "cn", "intl",
      "codebuddy", "codebuddy-cn", "codebuddy-intl",
      "zcode", "zcode-zai", "zcode-bigmodel",
      "zcode-start-plan", "zcode-offpeak", "zcode-highspeed", "loomy", "minimax",
      "catpaw", "xiaohuanxiong", "trae", "qoder", "qoder-cn", "qoder-intl", "dumate", "teleagent",
      "doubao", "doubao-work",
      "autoclaw", "autoclaw-cn", "autoclaw-global",
      "cline", "cline-free", "cline-pass",
      "opencode", "opencode-zen", "opencode-go", "opendesign", "mimo", "mimo-plan",
    ];
    if (!allowed.includes(p)) {
      const err = new Error("defaultProvider 必须是受支持的 family 或其渠道");
      err.code = "validation_failed";
      throw err;
    }
    next.defaultProvider = p;
  }

  if (patch.groupOnly !== undefined) {
    next.groupOnly = patch.groupOnly === true;
  }

  if (patch.systemLogRetentionHours !== undefined) {
    const hours = Number(patch.systemLogRetentionHours);
    if (!Number.isFinite(hours) || hours < 0 || hours > 8760) {
      const err = new Error("systemLogRetentionHours 必须是 0–8760 之间的数字");
      err.code = "validation_failed";
      throw err;
    }
    next.systemLogRetentionHours = hours;
  }

  // RTK Token 节省器开关（
  if (patch.rtkEnabled !== undefined) {
    next.rtkEnabled = patch.rtkEnabled === true;
  }

  // 输出复读守卫：开关 + 命中后的重试次数（0 = 只截断，1~2 = 截断前先重试）
  if (patch.loopGuardEnabled !== undefined) {
    next.loopGuardEnabled = patch.loopGuardEnabled === true;
  }
  if (patch.loopRetryCount !== undefined) {
    const n = Number(patch.loopRetryCount);
    // 必须是整数：0.5 这种会被 floor 成 0 落盘，与报错文案「整数」不符
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > MAX_LOOP_RETRY_COUNT) {
      const err = new Error(`loopRetryCount 必须是 0–${MAX_LOOP_RETRY_COUNT} 之间的整数`);
      err.code = "validation_failed";
      throw err;
    }
    next.loopRetryCount = n;
  }

  // 输出侧节省器（提示词注入）：caveman 压缩输出文字，ponytail 压制过度建码。
  // 档位做合法性校验，未知值回落到默认档而非报错（前端旧值兼容）。
  if (patch.cavemanEnabled !== undefined) next.cavemanEnabled = patch.cavemanEnabled === true;
  if (patch.cavemanLevel !== undefined) next.cavemanLevel = normalizeCavemanLevel(patch.cavemanLevel);
  if (patch.ponytailEnabled !== undefined) next.ponytailEnabled = patch.ponytailEnabled === true;
  if (patch.ponytailLevel !== undefined) next.ponytailLevel = normalizePonytailLevel(patch.ponytailLevel);

  // 实验室：Purge 指令清洗（清洗 + 注入，按 key 开放红队/越狱）
  Object.assign(next, normalizeLabPatch({
    purgeEnabled: patch.purgeEnabled,
    purgeRedteamKeys: patch.purgeRedteamKeys,
    purgeJailbreakKeys: patch.purgeJailbreakKeys,
    purgeInject: patch.purgeInject,
    purgeInjectByModel: patch.purgeInjectByModel,
    purgeSuppressedModels: patch.purgeSuppressedModels,
    purgeBoost: patch.purgeBoost,
    purgeRetryOnRefusal: patch.purgeRetryOnRefusal,
  }));

  // Loomy 签名常量的写入通道已随设置页入口一并移除（2026-11-04）：
  // 常量内置在 accounts/loomy-constants.js，不再允许从面板覆盖。
  // 旧版本遗留的加密文件仍可被 loomySigningKey 读到（兼容既有部署），
  // 但那只是历史数据，不是配置项 —— 因此这里既不写也不清。
  // 若确实要清掉旧文件，手动删 ~/.codebuddy-gateway/loomy-auth.json 即可。

  if (patch.autoTasks !== undefined && patch.autoTasks !== null) {
    if (typeof patch.autoTasks !== "object") {
      const err = new Error("autoTasks 必须是对象");
      err.code = "validation_failed";
      throw err;
    }
    next.autoTasks = normalizeAutoTasks(patch.autoTasks);
  }

  if (patch.autoTaskTimes !== undefined && patch.autoTaskTimes !== null) {
    if (typeof patch.autoTaskTimes !== "object" || Array.isArray(patch.autoTaskTimes)) {
      const err = new Error("autoTaskTimes 必须是对象");
      err.code = "validation_failed";
      throw err;
    }
    const times = defaultTaskTimes();
    const current = config.autoTaskTimes || {};
    for (const key of TASK_KEYS) {
      const currentTime = normalizeTaskTime(current[key]);
      if (currentTime) times[key] = currentTime;
    }
    for (const [key, value] of Object.entries(patch.autoTaskTimes)) {
      if (!TASK_KEYS.includes(key)) continue;
      const time = normalizeTaskTime(value);
      if (!time) {
        const err = new Error(`autoTaskTimes.${key} 必须是 HH:MM`);
        err.code = "validation_failed";
        throw err;
      }
      times[key] = time;
    }
    next.autoTaskTimes = times;
  }

  /**
   * 上游模型定时刷新（2026-11-18 新增）。
   *
   * ── 为什么不复用 autoTasks
   *   `autoTasks` 的每个任务都是**按 provider 遍历账号**执行的（签到、领积分…），
   *   而刷新模型是**全局操作**（refreshAllModels 扫所有渠道），没有账号维度。
   *   塞进 TASK_DEFINITIONS 会让 runAllTasks 拿一个空 providers 去跑，语义错位。
   *
   * ── 字段
   *   modelRefreshEnabled  boolean  开关（默认关，避免用户不知情时打上游）
   *   modelRefreshTime     "HH:MM"  每天的执行时刻（默认 03:30，避开签到高峰）
   *   modelRefreshLastRun  "YYYY-MM-DD"  最近一次自动执行的日期，由调度器写
   *                                      （防进程重启后同一天重复刷）
   */
  if (patch.modelRefreshEnabled !== undefined) {
    next.modelRefreshEnabled = patch.modelRefreshEnabled === true;
  }
  if (patch.modelRefreshTime !== undefined) {
    const time = normalizeTaskTime(patch.modelRefreshTime);
    if (!time) {
      const err = new Error("modelRefreshTime 必须是 HH:MM");
      err.code = "validation_failed";
      throw err;
    }
    next.modelRefreshTime = time;
  }
  // modelRefreshLastRun 由调度器内部写入（不是用户配置项），
  // 但仍要走 saveSettings 以便统一落盘与锁；只接受 YYYY-MM-DD。
  if (patch.modelRefreshLastRun !== undefined) {
    const v = patch.modelRefreshLastRun;
    if (v !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) {
      const err = new Error("modelRefreshLastRun 必须是 YYYY-MM-DD 或 null");
      err.code = "validation_failed";
      throw err;
    }
    next.modelRefreshLastRun = v === null ? null : String(v);
  }

  if (patch.panelAuth !== undefined && patch.panelAuth !== null) {
    next.panelAuth = applyPanelAuthPatch(config.panelAuth, patch.panelAuth);
    if (next.panelAuth.enabled && !next.panelAuth.passwordHash) {
      const err = new Error("启用面板登录前必须设置密码");
      err.code = "validation_failed";
      throw err;
    }
  }

  await writeConfig(next);
  setSystemLogRetentionHours(next.systemLogRetentionHours ?? DEFAULT_SYSTEM_LOG_RETENTION_HOURS);
  return getSettings();
}
