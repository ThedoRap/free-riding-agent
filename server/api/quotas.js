import { queryAllQuotas } from "../services/quota-service.js";

/** GET /api/quotas */
export async function listHandler() {
  return { ok: true, data: { quotas: await queryAllQuotas() } };
}
