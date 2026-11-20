import { catalogForApi } from "../../models/catalog.js";
import { readCustomChannels } from "../../store/custom-channels-store.js";
import { readAccounts } from "../../accounts/store.js";
import { listEnabledAccounts } from "../../accounts/selection.js";

/**
 * models-service（console-frontend-design §2）：两套目录（编译为 JSON 只读资产，无上游调用）。
 * 自定义渠道作为独立 family 追加，供分组页把它们选为成员。
 */

/**
 * 「现在真的能用」的渠道集合 —— 即存在**可用账号**的 provider。
 *
 * 可用 = 启用的、且未被判 credential_invalid 的账号（与选号逻辑同口径，
 * 直接复用 listEnabledAccounts，避免两处各写一份判定）。
 */
export async function activeProviderSet() {
  const accounts = await readAccounts().catch(() => []);
  return new Set(listEnabledAccounts(accounts).map((a) => a.provider));
}

/**
 * 模型目录（**只含有可用账号的渠道**）。
 *
 * ── 为什么必须过滤 ──────────────────────────────────────────
 * 没有账号的渠道列出来只会误导：照着它发请求必定 503「暂无可用账号」。
 * 此前把全部内置渠道连同静态兜底表一起列出，用户看到的是「一堆用不了的模型」。
 * 过滤后，列表即「当前可调用的集合」。
 */
export async function modelsPayload({ activeProviders = null } = {}) {
  const active = activeProviders || (await activeProviderSet());
  const payload = catalogForApi({ activeProviders: active });
  const total = payload.providers.reduce((sum, p) => sum + p.models.length, 0);
  return {
    providers: payload.providers,
    total,
    byProvider: Object.fromEntries(payload.providers.map((p) => [p.id, p.models.length])),
  };
}

/**
 * 同上，但额外挂上已启用的自定义渠道。
 *
 * ── 每个自定义渠道是**独立 family**（2026-10-28 改）──────────
 * 原先所有自定义渠道挤在一个 id 为 `custom` 的 family 里，模型页只有一个
 * 「自定义渠道」分区，多渠道的模型混在一起、认不出也**过滤不了**
 *（模型页的渠道 tab 只对「同 family 内多 channel」渲染）。现在一个渠道一个 family
 *（family.id = channel.id、label = 渠道名），每个自定义渠道都有自己的分区与 tab，
 * 与内置渠道的展示方式一致。
 */
export async function modelsPayloadWithCustom(opts = {}) {
  const payload = await modelsPayload(opts);
  const channels = (await readCustomChannels().catch(() => []))
    .filter((channel) => channel.enabled !== false && channel.models.length > 0);
  if (channels.length === 0) return payload;
  const families = channels.map((channel) => ({
    id: channel.id,
    label: channel.name || channel.id,
    channels: [{
      provider: channel.id,
      label: channel.name || channel.id,
      protocol: channel.protocol,
    }],
    // 用户上传的图标（data URL）。模型页的渠道分区头用它代替内置几何图形
    // —— 自定义渠道的 family id 是 `ch-xxxx`，内置 logo 表里必然没有，
    // 不传这个字段就永远显示蓝色扳手兜底（用户报「自定义渠道能不能手动上传icon」）。
    icon: channel.icon || null,
    models: channel.models.map((id) => ({
      id,
      fullId: `custom/${channel.id}/${id}`,
      name: id,
      channels: [{ provider: channel.id, channel: channel.name || channel.id }],
    })),
  }));
  const customTotal = families.reduce((sum, f) => sum + f.models.length, 0);
  return {
    ...payload,
    providers: [...payload.providers, ...families],
    total: payload.total + customTotal,
    byProvider: {
      ...payload.byProvider,
      ...Object.fromEntries(families.map((f) => [f.id, f.models.length])),
    },
  };
}
