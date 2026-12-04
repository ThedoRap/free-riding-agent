import { join } from "node:path";
import { gatewayDir, readJsonStrict, writeJsonAtomic, withLock, StoreCorruptError } from "./fs-common.js";
import { readAccounts, migrateProviderId } from "../accounts/store.js";
import { readCustomChannels } from "./custom-channels-store.js";
import { pruneApiKeyModels } from "../server/services/api-key-service.js";

/**
 * 手动模型分组：把不同 provider/channel 的模型聚合成一个对外模型名。
 * 例：group "glm-5.3" = [{provider:"codebuddy-cn", model:"glm-5.3"}, {provider:"zcode-zai", model:"GLM-5.3"}]
 *
 * 策略：
 * - sticky（默认）：会话绑定一个成员+账号；首次按顺序/权重选择，失败才切下一个。
 * - round_robin：按成员顺序轮换，权重决定每个成员在一个轮次里出现的次数。
 * - weighted：每次请求按权重随机选择，不做会话绑定。
 *
 * 成员数组顺序就是配置顺序；weight 取值 1..100。
 */

export const GROUPS_FILE = () => join(gatewayDir(), "groups.json");
const STORAGE_VERSION = 1;
const MAX_WEIGHT = 100;

export function normalizeGroupWeight(value) {
  const weight = Math.round(Number(value));
  if (!Number.isFinite(weight)) return 1;
  return Math.min(MAX_WEIGHT, Math.max(1, weight));
}

export function normalizeGroup(raw) {
  if (!raw || typeof raw !== "object") return null;
  const members = Array.isArray(raw.members)
    ? raw.members
        .filter((m) => m && typeof m.provider === "string" && typeof m.model === "string")
        .map((m, index) => ({
          // provider id 归一（`kimi` → `kimicode`，2026-10-30 重命名）：
          // 这里是 groups.json 的唯一读写入口，必须在这里迁移。否则旧成员
          // 会在两处精确等值比较上失配：
          //   · pruneGroupsWithoutAccounts 用 accounts 的 provider 集合过滤成员
          //     → 落盘还是 "kimi" 的成员被**静默删除**；
          //   · gateway/upstream.js 按 `a.provider === member.provider` 选账号
          //     → 匹配不到，分组调用 503「暂无可用账号」。
          provider: migrateProviderId(m.provider),
          model: m.model,
          weight: normalizeGroupWeight(m.weight),
          order: index,
        }))
    : [];
  const strategy =
    raw.strategy === "round_robin" || raw.strategy === "weighted" ? raw.strategy : "sticky";
  return {
    id: String(raw.id || ""),
    name: String(raw.name || ""),
    strategy,
    members,
    // 启用开关（2026-10-27）：默认 true；禁用的分组对聊天入站不可见（findGroup 跳过）
    enabled: raw.enabled !== false,
    // 到期优先：缺省启用；关闭时只按 strategy/weight 选择。
    expiryPriority: raw.expiryPriority !== false,
    createdAt: raw.createdAt || null,
    updatedAt: raw.updatedAt || null,
  };
}

export async function readGroups() {
  const filePath = GROUPS_FILE();
  const data = await readJsonStrict(filePath);
  if (data == null) return [];
  if (!Array.isArray(data.groups)) throw new StoreCorruptError(filePath);
  const version = typeof data.version === "number" ? data.version : 1;
  if (version > STORAGE_VERSION) {
    const err = new Error(`groups.json version ${version} 高于当前支持版本，请升级`);
    err.code = "store_version_too_new";
    throw err;
  }
  return data.groups.map(normalizeGroup).filter(Boolean);
}

/** 只删除账号记录或自定义渠道已不存在的成员；停用或临时凭据失效不删配置。 */
export async function pruneGroupsWithoutAccounts() {
  const [accounts, customChannels] = await Promise.all([readAccounts(), readCustomChannels()]);
  const providersWithAccounts = new Set(accounts.map((account) => account.provider));
  const customChannelIds = new Set(customChannels.map((channel) => channel.id));
  const removedGroupNames = [];
  const pruned = await withLock("groups.json", async () => {
    const groups = await readGroups();
    const updatedAt = new Date().toISOString();
    let changed = false;
    const nextGroups = [];
    for (const group of groups) {
      const members = group.members.filter((member) => providersWithAccounts.has(member.provider) || customChannelIds.has(member.provider));
      if (members.length !== group.members.length) changed = true;
      if (members.length === 0) {
        changed = true;
        if (group.name) removedGroupNames.push(group.name);
        continue;
      }
      nextGroups.push(members.length === group.members.length
        ? group
        : { ...group, members: members.map((member, order) => ({ ...member, order })), updatedAt });
    }
    if (groups.some((group) => group.members.length > 0 && !nextGroups.some((item) => item.id === group.id))) changed = true;
    if (changed) await writeJsonAtomic(GROUPS_FILE(), { version: STORAGE_VERSION, groups: nextGroups });
    return nextGroups;
  });
  if (removedGroupNames.length > 0) {
    await pruneApiKeyModels({ groupNames: removedGroupNames });
  }
  return pruned;
}

export async function writeGroups(groups) {
  await withLock("groups.json", async () => {
    await writeJsonAtomic(GROUPS_FILE(), { version: STORAGE_VERSION, groups });
  });
}

export async function findGroup(nameOrId) {
  const groups = await readGroups();
  const key = String(nameOrId || "").replace(/^group\//, "");
  // 禁用的分组对聊天入站不可见：找到匹配但不启用时按不存在处理（404 模型不存在）
  return groups.find((g) => (g.id === key || g.name === key) && g.enabled !== false) || null;
}

/** 启用/禁用分组（只动 enabled 位，不校验成员）。 */
export async function setGroupEnabled(id, enabled) {
  const groups = await readGroups();
  const group = groups.find((g) => g.id === id || g.name === id);
  if (!group) return null;
  group.enabled = enabled === true;
  group.updatedAt = new Date().toISOString();
  await writeGroups(groups);
  return group;
}

export async function setGroupExpiryPriority(id, enabled) {
  const groups = await readGroups();
  const group = groups.find((g) => g.id === id || g.name === id);
  if (!group) return null;
  group.expiryPriority = enabled === true;
  group.updatedAt = new Date().toISOString();
  await writeGroups(groups);
  return group;
}

export async function upsertGroup(group) {
  const groups = await readGroups();
  const idx = groups.findIndex((g) => g.id === group.id || g.name === group.name);
  if (idx >= 0) groups[idx] = { ...groups[idx], ...group, updatedAt: new Date().toISOString() };
  else groups.push(group);
  await writeGroups(groups);
  return group;
}

export async function removeGroup(idOrName) {
  const groups = await readGroups();
  const key = String(idOrName || "").replace(/^group\//, "");
  const removedNames = groups.filter((g) => g.id === key || g.name === key).map((g) => g.name).filter(Boolean);
  const next = groups.filter((g) => g.id !== key && g.name !== key);
  await writeGroups(next);
  if (removedNames.length > 0) {
    await pruneApiKeyModels({ groupNames: removedNames });
  }
  return next.length !== groups.length;
}
