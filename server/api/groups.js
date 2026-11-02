import { randomBytes } from "node:crypto";
import {
  readGroups,
  upsertGroup,
  removeGroup,
  findGroup,
  setGroupEnabled,
  setGroupExpiryPriority,
  normalizeGroupWeight,
  pruneGroupsWithoutAccounts,
} from "../../store/groups-store.js";
import { readAccounts } from "../../accounts/store.js";
import { PROVIDER_MODELS } from "../../models/catalog.js";
import { readCustomChannels } from "../../store/custom-channels-store.js";
import { testGroupMembers } from "../services/group-test-service.js";

/**
 * 手动模型分组 API。
 * body: { name, strategy: "sticky"|"round_robin"|"weighted",
 *         members: [{provider, model, weight}] }
 * members 的数组顺序即配置顺序，weight 取值 1..100。
 * provider 可以是内置 provider id，也可以是自定义渠道 id（ch-xxxx），
 * 后者允许的模型取自该渠道配置的 models 列表。
 */

/** 自定义渠道成员：provider 为渠道 id（ch-…）时返回该渠道，否则 null。 */
function customChannelFor(channels, provider) {
  return channels.find((channel) => channel.id === provider) || null;
}

async function validate(body) {
  const name = String(body?.name || "").trim();
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(name)) return { error: "分组名须匹配 [a-zA-Z0-9._-]{1,64}" };
  const members = Array.isArray(body?.members) ? body.members : [];
  if (members.length === 0) return { error: "至少需要一个成员" };
  const channels = await readCustomChannels();
  const providersWithAccounts = new Set((await readAccounts()).map((account) => account.provider));
  const clean = [];
  const seen = new Set();
  for (const member of members) {
    const provider = String(member?.provider || "");
    const model = String(member?.model || "");
    const channel = customChannelFor(channels, provider);
    if (channel) {
      if (channel.enabled === false) return { error: `自定义渠道 ${channel.name || provider} 已停用，不能加入分组` };
      const hit = channel.models.find((id) => id === model);
      if (!hit) return { error: `自定义渠道 ${channel.name || provider} 没有模型 ${model}` };
      const key = `${provider}/${hit}`;
      if (seen.has(key)) continue;
      seen.add(key);
      clean.push({ provider, model: hit, weight: normalizeGroupWeight(member?.weight) });
      continue;
    }
    if (!PROVIDER_MODELS[provider]) return { error: `未知 provider：${provider}` };
    if (!providersWithAccounts.has(provider)) return { error: `provider ${provider} 没有账号，不能加入分组` };
    const exists = PROVIDER_MODELS[provider].some(
      (m) => m.id === model || m.id.toLowerCase() === model.toLowerCase()
    );
    if (!exists) return { error: `provider ${provider} 没有模型 ${model}` };
    const key = `${provider}/${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push({
      provider,
      model: PROVIDER_MODELS[provider].find((m) => m.id === model || m.id.toLowerCase() === model.toLowerCase()).id,
      weight: normalizeGroupWeight(member?.weight),
    });
  }
  clean.forEach((member, index) => {
    member.order = index;
  });
  const strategy =
    body?.strategy === "round_robin" || body?.strategy === "weighted" ? body.strategy : "sticky";
  return {
    value: {
      name,
      strategy,
      members: clean,
    },
  };
}

export async function listHandler() {
  return { ok: true, data: { groups: await pruneGroupsWithoutAccounts() } };
}

export async function createHandler(body) {
  const checked = await validate(body);
  if (checked.error) return { status: 422, body: { ok: false, error: { code: "validation_failed", message: checked.error } } };
  const groups = await readGroups();
  if (groups.some((g) => g.name === checked.value.name)) {
    return { status: 409, body: { ok: false, error: { code: "already_exists", message: "分组名已存在" } } };
  }
  const group = {
    id: `grp-${randomBytes(8).toString("hex")}`,
    ...checked.value,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await upsertGroup(group);
  return { status: 201, body: { ok: true, data: { group } } };
}

export async function updateHandler(params, body) {
  const checked = await validate(body);
  if (checked.error) return { status: 422, body: { ok: false, error: { code: "validation_failed", message: checked.error } } };
  const groups = await readGroups();
  const existing = groups.find((g) => g.id === params.id);
  if (!existing) return { status: 404, body: { ok: false, error: { code: "not_found", message: "分组不存在" } } };
  if (groups.some((g) => g.id !== params.id && g.name === checked.value.name)) {
    return { status: 409, body: { ok: false, error: { code: "already_exists", message: "分组名已存在" } } };
  }
  const group = { ...existing, ...checked.value, updatedAt: new Date().toISOString() };
  await upsertGroup(group);
  return { ok: true, data: { group } };
}

export async function removeHandler(params) {
  const ok = await removeGroup(params.id);
  if (!ok) return { status: 404, body: { ok: false, error: { code: "not_found", message: "分组不存在" } } };
  return { status: 204, body: null };
}

/** PUT /api/groups/:id/enabled { enabled } —— 启用/禁用分组（禁用后聊天不可调用）。 */
export async function enabledHandler(params, body) {
  const group = await setGroupEnabled(params.id, body?.enabled === true);
  if (!group) return { status: 404, body: { ok: false, error: { code: "not_found", message: "分组不存在" } } };
  return { ok: true, data: { group } };
}

/** PUT /api/groups/:id/expiry-priority { enabled } —— 到期优先开关。 */
export async function expiryPriorityHandler(params, body) {
  const group = await setGroupExpiryPriority(params.id, body?.enabled === true);
  if (!group) return { status: 404, body: { ok: false, error: { code: "not_found", message: "分组不存在" } } };
  return { ok: true, data: { group } };
}

/** POST /api/groups/:id/test：对每个成员渠道发一次最小请求。 */
export async function testHandler(params) {
  const group = await findGroup(params.id);
  if (!group) {
    return { status: 404, body: { ok: false, error: { code: "not_found", message: "分组不存在" } } };
  }
  return { ok: true, data: await testGroupMembers(group) };
}
