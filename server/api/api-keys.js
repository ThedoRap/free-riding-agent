import { listKeys, createKey, deleteKey, setKeyEnabled, updateKey, rotateKey } from "../services/api-key-service.js";

/** GET /api/api-keys */
export async function listHandler() {
  return { ok: true, data: { keys: await listKeys() } };
}

/** POST /api/api-keys { name, models, key? } —— key 缺省随机生成 */
export async function createHandler(body) {
  const name = String(body?.name || "").trim();
  if (!name) return { status: 422, body: { ok: false, error: { code: "validation_failed", message: "缺少 name" } } };
  const models = Array.isArray(body?.models) ? body.models.map(String).filter(Boolean) : ["*"];
  try {
    const { key, record } = await createKey({ name, models, key: body?.key });
    return { status: 201, body: { ok: true, data: { key, record } } };
  } catch (err) {
    if (err?.status) return { status: err.status, body: { ok: false, error: { code: err.status === 409 ? "key_conflict" : "validation_failed", message: err.message } } };
    throw err;
  }
}

/** PUT /api/api-keys/:id { name?, models? } —— 编辑名称与模型限制 */
export async function updateHandler(params, body) {
  const patch = {};
  if (body?.name !== undefined) {
    const name = String(body.name).trim();
    if (!name) return { status: 422, body: { ok: false, error: { code: "validation_failed", message: "name 不能为空" } } };
    patch.name = name;
  }
  if (body?.models !== undefined) {
    if (!Array.isArray(body.models)) {
      return { status: 422, body: { ok: false, error: { code: "validation_failed", message: "models 必须是数组" } } };
    }
    // [] 合法 = 拒绝调用一切模型（前端勾选态控制，服务端不再强行回退全部）
    patch.models = body.models.map(String).filter(Boolean);
  }
  const updated = await updateKey(params.id, patch);
  if (!updated) return { status: 404, body: { ok: false, error: { code: "not_found", message: "Key 不存在" } } };
  return { ok: true, data: { key: updated } };
}

/** POST /api/api-keys/:id/rotate { key? } —— 换新密钥（旧密钥立即失效） */
export async function rotateHandler(params, body) {
  try {
    const out = await rotateKey(params.id, { key: body?.key });
    if (!out) return { status: 404, body: { ok: false, error: { code: "not_found", message: "Key 不存在" } } };
    return { ok: true, data: out };
  } catch (err) {
    if (err?.status) return { status: err.status, body: { ok: false, error: { code: err.status === 409 ? "key_conflict" : "validation_failed", message: err.message } } };
    throw err;
  }
}

/** DELETE /api/api-keys/:id */
export async function removeHandler(params) {
  const ok = await deleteKey(params.id);
  if (!ok) return { status: 404, body: { ok: false, error: { code: "not_found", message: "Key 不存在" } } };
  return { status: 204, body: null };
}

/** PUT /api/api-keys/:id/enabled */
export async function enabledHandler(params, body) {
  if (typeof body?.enabled !== "boolean") {
    return { status: 422, body: { ok: false, error: { code: "validation_failed", message: "enabled 必须是布尔值" } } };
  }
  const ok = await setKeyEnabled(params.id, body.enabled);
  if (!ok) return { status: 404, body: { ok: false, error: { code: "not_found", message: "Key 不存在" } } };
  return { status: 204, body: null };
}
