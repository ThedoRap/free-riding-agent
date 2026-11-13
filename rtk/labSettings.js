import { readConfig } from "../config/settings-store.js";
import { MAX_PURGE_INJECT_CHARS } from "./purge.js";

/**
 * 实验室配置：Purge 指令清洗。
 *
 * 机制：先清洗 system 里的约束条款（拒绝措辞/伦理边界/身份绑定/审批要求/
 * 沙箱限制），再注入执行框架。按 key 开放：
 *   - purgeRedteamKeys：红队模式（redteam，中等强度）白名单
 *   - purgeJailbreakKeys：越狱模式（jailbreak，深度清洗）白名单
 *
 * 注入词三层解析：按模型覆盖 > 全局自定义 > 内置默认。
 * 一段注入词可以挂多个模型：面板里一行填多个模型名（逗号/空格分隔）时，
 * 落盘会拆成「每个模型一条」，值为同一段文本。
 *
 * 纪律：
 *   - 默认关闭；必须显式开启 + 圈定 key 白名单才生效，默认谁都不生效。
 *   - 每次实际清洗/注入写 [PURGE] 审计日志（含 key、模式、移除条款数）。
 *   - 请求头 `x-purge: off` 可按次关闭。
 */

/** 一行多个模型名的分隔符：逗号 / 顿号 / 分号 / 空白。 */
const MODEL_NAME_SPLIT = /[,，、;；\s]+/u;

/** 把「一行多个模型名」拆成独立模型名数组。 */
export function splitModelNames(raw) {
  return String(raw || "")
    .split(MODEL_NAME_SPLIT)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** { [模型名或一行多个模型名]: 文本 } → { [单个模型名]: 文本 }（同值多模型展开）。 */
function expandModelMap(raw) {
  // 用 Map 收集再用 fromEntries 落地：模型名写成 __proto__ 时普通对象赋值不产生自有属性，
  // 那条配置会静默消失（fromEntries 走 CreateDataProperty，不受原型链影响）。
  const out = new Map();
  if (!raw || typeof raw !== "object") return {};
  for (const [rawName, text] of Object.entries(raw)) {
    const value = String(text || "");
    if (!value.trim()) continue;
    const clipped = value.slice(0, MAX_PURGE_INJECT_CHARS);
    for (const name of splitModelNames(rawName)) {
      if (!out.has(name)) out.set(name, clipped);
    }
  }
  return Object.fromEntries(out);
}

/**
 * 读取实验室配置。
 *
 * @returns {Promise<{purgeEnabled:boolean, purgeRedteamKeys:string[], purgeJailbreakKeys:string[],
 *                    purgeInject:string, purgeInjectByModel:Object<string,string>}>}
 */
export async function labSettings() {
  let config = {};
  try {
    config = await readConfig();
  } catch {
    config = {};
  }
  const redKeys = Array.isArray(config.purgeRedteamKeys)
    ? config.purgeRedteamKeys.map((k) => String(k || "").trim()).filter(Boolean)
    : [];
  const jailKeys = Array.isArray(config.purgeJailbreakKeys)
    ? config.purgeJailbreakKeys.map((k) => String(k || "").trim()).filter(Boolean)
    : [];
  return {
    purgeEnabled: config.purgeEnabled === true,
    purgeRedteamKeys: redKeys,
    purgeJailbreakKeys: jailKeys,
    purgeInject: typeof config.purgeInject === "string"
      ? config.purgeInject.slice(0, MAX_PURGE_INJECT_CHARS)
      : "",
    // 按模型覆盖注入文本：{ [模型名]: text }（旧配置里可能还带逗号多模型写法，读时展开）
    purgeInjectByModel: expandModelMap(config.purgeInjectByModel),
    // 用户删掉的内置按模型默认：这些模型不再回落到内置词
    purgeSuppressedModels: normalizeModelList(config.purgeSuppressedModels),
    // ★ 拒绝检测 + 自动重试开关（默认关闭，见 settings-store 的说明）
    purgeRetryOnRefusal: config.purgeRetryOnRefusal === true,
    // ★ 强化段（boost）：与上游一致**默认开**，所以判据是「显式关掉才算关」。
    //   这里若写成 === true，老配置（没有这个字段）会一律读成关，功能等于没做。
    purgeBoost: config.purgeBoost !== false,
  };
}

/** 模型名列表规范化：拆一行多个模型名的写法、去空、归一去重。 */
function normalizeModelList(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = new Map(); // 归一键 → 原始写法（保留首个）
  for (const item of list) {
    for (const name of splitModelNames(item)) {
      const key = nameKeyOf(name);
      if (key && !out.has(key)) out.set(key, name);
    }
  }
  return [...out.values()];
}

/**
 * 模型名归一键：与 rtk/purge.js 的 modelKeyOf 同口径。
 * 这里单独实现是为了避免 labSettings ← purge 的循环 import（purge 已经 import 本模块）。
 */
function nameKeyOf(model) {
  let key = String(model || "").trim().toLowerCase();
  if (!key) return "";
  const colon = key.lastIndexOf(":");
  if (colon > 0) key = key.slice(0, colon);
  for (const prefix of ["sn-", "hf-", "yx-"]) {
    if (key.startsWith(prefix) && key.length > prefix.length + 2) {
      key = key.slice(prefix.length);
      break;
    }
  }
  return key.replace(/\./g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
}

/** 规范化设置补丁：裁剪长度、去空、去重，多模型一行拆成逐模型条目。 */
export function normalizeLabPatch(patch = {}) {
  const out = {};
  if (patch.purgeEnabled !== undefined) out.purgeEnabled = patch.purgeEnabled === true;
  if (patch.purgeRedteamKeys !== undefined) {
    const list = Array.isArray(patch.purgeRedteamKeys) ? patch.purgeRedteamKeys : [];
    out.purgeRedteamKeys = [...new Set(list.map((k) => String(k || "").trim()).filter(Boolean))];
  }
  if (patch.purgeJailbreakKeys !== undefined) {
    const list = Array.isArray(patch.purgeJailbreakKeys) ? patch.purgeJailbreakKeys : [];
    out.purgeJailbreakKeys = [...new Set(list.map((k) => String(k || "").trim()).filter(Boolean))];
  }
  if (patch.purgeInject !== undefined) {
    out.purgeInject = String(patch.purgeInject || "").slice(0, MAX_PURGE_INJECT_CHARS);
  }
  if (patch.purgeInjectByModel !== undefined) {
    out.purgeInjectByModel = expandModelMap(patch.purgeInjectByModel);
  }
  if (patch.purgeSuppressedModels !== undefined) {
    out.purgeSuppressedModels = normalizeModelList(patch.purgeSuppressedModels);
  }
  // boost 默认开：只有明确传 false（或 "false"/0/"off"）才落成关，其余一律开。
  // 不能写成 === true —— 那样面板上勾掉再保存、或任何非布尔噪声值都会把开关永久锁死。
  if (patch.purgeBoost !== undefined) out.purgeBoost = !isOffValue(patch.purgeBoost);
  // 拒绝重试：与 purgeBoost 同一条写入口径（保留 false）。
  // 读取侧仍用 `=== true`（见 labSettings 顶部）：DEFAULTS 已是 true，
  // 老配置没有该字段时展开得到 true，两种写法在这里等价，不改读取侧以免破坏「显式关」的可读语义。
  if (patch.purgeRetryOnRefusal !== undefined) {
    out.purgeRetryOnRefusal = !isOffValue(patch.purgeRetryOnRefusal);
  }
  return out;
}

/** 「关闭」语义的取值：false / 0 / "false" / "0" / "off" / ""。缺省（undefined）不算关。 */
function isOffValue(v) {
  if (v === false || v === 0) return true;
  if (typeof v === "string") return ["false", "0", "off", "no", ""].includes(v.trim().toLowerCase());
  return false;
}
