import { recentErrors } from "../../gateway/logbuf.js";
import { providerMeta } from "../../accounts/providers.js";

/** GET /api/status（公开只读）——总览聚合（§11.2） */
export function statusHandler(ctx) {
  const { startedAt, port, version, accounts, relayMode } = ctx;
  const byProvider = {};
  const byFamily = {};
  accounts.forEach((a) => {
    byProvider[a.provider] = (byProvider[a.provider] || 0) + 1;
    const family = providerMeta(a.provider)?.family || a.provider;
    byFamily[family] = (byFamily[family] || 0) + 1;
  });
  return {
    ok: true,
    data: {
      service: {
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        version,
        port,
        startedAt: new Date(startedAt).toISOString(),
      },
      accounts: { total: accounts.length, byProvider, byFamily },
      models: ctx.modelsSummary,
      relay: relayMode,
      recentErrors: recentErrors(10),
    },
  };
}
