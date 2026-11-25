import {
  listAccounts,
  importAccount,
  updateAccount,
  deleteAccount,
  refreshAccount,
  accountUsage,
  startOAuthFlow,
  getFlow,
  runOAuthFlowPolling,
  setReloginMark,
  clearReloginMark,
} from "../services/accounts-service.js";
import { openSse } from "../sse.js";
import { logWarn } from "../../gateway/logbuf.js";
import { refreshExpiringAccounts } from "../services/account-maintenance.js";
import { probeAccounts } from "../services/account-probe.js";
import { readAccounts } from "../../accounts/store.js";

/** GET /api/accounts */
export async function listHandler() {
  return { ok: true, data: { accounts: await listAccounts() } };
}

/**
 * POST /api/accounts/probe { provider?, force?, limit? }
 *
 * 拉一次上游模型列表来确认凭据到底还有没有效。这是「账号是否过期」的
 * 权威判据：本地 expiresAt 只是估算，不能作为失效依据。
 *
 * 探到「上游返回了内容」→ 状态按有效处理；只有上游明确 401/403 才判失效；
 * 超时/5xx/空列表一律不改状态（避免网络抖动把能用的号踢出选号池）。
 */
export async function probeHandler(body) {
  const providerId = body?.provider ? String(body.provider) : null;
  const force = body?.force === true;
  const limit = Number.isFinite(Number(body?.limit)) ? Number(body.limit) : null;
  try {
    const result = await probeAccounts({ providerId, force, limit });
    return { ok: true, data: result };
  } catch (error) {
    return err(502, "probe_failed", String(error?.message || error));
  }
}

/** POST /api/accounts/maintenance：刷新全部临期/过期账号的 token。 */
export async function maintenanceHandler() {
  // 不传 windowMs，用 account-maintenance 的默认值（24 小时）。
  // 这里曾经硬编码 30 分钟，导致手动刷新时只有半小时内到期的账号会被续，
  // 其余一律跳过 —— 与后台定时任务的窗口不一致，排查时会误以为
  // 「自动续签根本没生效」。
  return { ok: true, data: await refreshExpiringAccounts() };
}

/** POST /api/accounts（手动导入） */
export async function createHandler(body) {
  try {
    // Baidu Cookie 渠道：按官方流程补会话，并通过真实业务接口后才允许入库。
    if (["dumate", "kuku"].includes(body?.provider) && typeof body?.accessToken === "string") {
      const { normalizeBaiduCookie } = await import("../../gateway/baidu-cookie.js");
      const normalized = normalizeBaiduCookie(body.accessToken);
      if (!/(?:^|;\s*)BDUSS=/i.test(normalized)) {
        const error = new Error("Cookie 缺少 BDUSS：请复制目标站点 API 请求的完整 Cookie 请求头");
        error.code = "validation_failed";
        throw error;
      }
      if (body.provider === "dumate") {
        const { warmupDumateSession } = await import("../../gateway/dumate-warmup.js");
        const { getDumateToken } = await import("../../gateway/dumate.js");
        const warmed = await warmupDumateSession(normalized);
        await getDumateToken(warmed, { force: true });
        body = { ...body, accessToken: warmed };
      } else {
        const { ensureTokenTriple, effectiveKukuCookie } = await import("../../gateway/kuku.js");
        await ensureTokenTriple(normalized, { force: true });
        body = { ...body, accessToken: effectiveKukuCookie(normalized) };
      }
    }
    // 豆包工作模式：纯 Cookie 渠道，采用「形状校验」（必须含 sessionid + sid_tt）。
    // ★ 不做真实发网校验：豆包的额度接口对无效 Cookie 也返回 200，靠它判有效会误判；
    //   真正的有效性在首次聊天/查额度时才暴露（见 gateway/doubao-work.js 的注释）。
    if (body?.provider === "doubao-work" && typeof body?.accessToken === "string") {
      const { normalizeDoubaoWorkCookie } = await import("../../gateway/doubao-work.js");
      const cookie = normalizeDoubaoWorkCookie(body.accessToken);
      body = {
        ...body,
        accessToken: cookie,
        // deviceId / webId 可选，留空时由 Cookie 哈希派生（上游按 device 维度风控）
        meta: {
          ...(body.meta || {}),
          ...(body.meta?.deviceId ? { deviceId: String(body.meta.deviceId).trim() } : {}),
          ...(body.meta?.webId ? { webId: String(body.meta.webId).trim() } : {}),
          loginVia: body.meta?.loginVia || "cookie-import",
        },
      };
    }
    // MuseWeb（muse.ai 网页端）：Cookie 是长效凭据，但对话必须先在网关侧换出
    // Noise 派生凭据（vmId / notaryToken）。导入时就跑一遍，既能校验 Cookie
    // 有效性，也把让续期与 chat 直接可用的字段落进 meta。
    if (body?.provider === "museweb" && typeof body?.accessToken === "string") {
      const { provisionMuseWebCredentials } = await import("../../gateway/museweb.js");
      const cookie = body.accessToken.trim();
      if (!cookie) {
        const error = new Error("Cookie 不能为空");
        error.code = "validation_failed";
        throw error;
      }
      const provisioned = await provisionMuseWebCredentials(cookie);
      // 续签过程本身会轮换 Cookie（Set-Cookie）。落库的必须是**实际使用**的
      // 那份，否则库里留的是续签前、上游可能已作废的旧值。
      const activeCookie = provisioned?.cookie || cookie;
      body = {
        ...body,
        accessToken: activeCookie,
        refreshToken: activeCookie,
        meta: {
          ...(body.meta || {}),
          cookie: activeCookie,
          vmId: provisioned.vmId,
          notaryToken: provisioned.notaryToken || "",
        },
      };
    }
    const record = await importAccount(body || {});
    return { status: 201, body: { ok: true, data: record } };
  } catch (e) {
    if (e.code === "validation_failed") return err(400, "validation_failed", e.message);
    return err(400, "import_failed", e?.message || "导入失败：Cookie 校验未通过，请确认已登录 dumate.baidu.com 后复制完整 Cookie");
  }
}

/** PUT /api/accounts/:id（label / enabled / relayId / relayIp） */
export async function updateHandler(params, body) {
  try {
    const record = await updateAccount(params.id, body || {});
    // Capy：启停开关要同步到设备隧道（禁用 → 关隧道；启用 → 重连）
    if (record?.provider === "capy" && (body?.enabled !== undefined)) {
      void import("../services/capy-daemon-service.js")
        .then((m) => m.syncAfterChange(params.id, { enabled: record.enabled }))
        .catch(() => {});
    }
    return { ok: true, data: record };
  } catch (error) {
    if (error.code === "not_found") return err(404, "not_found", "账号不存在");
    return err(400, "validation_failed", error.message);
  }
}

/** DELETE /api/accounts/:id */
export async function removeHandler(params) {
  const ok = await deleteAccount(params.id);
  if (!ok) return err(404, "not_found", "账号不存在");
  // Capy：删账号必须关隧道，否则云端会一直看到一台「已不存在的设备」在线
  void import("../services/capy-daemon-service.js")
    .then((m) => m.stopForAccount(params.id))
    .catch(() => {});
  return { status: 204, body: null };
}

/** POST /api/accounts/:id/refresh */
export async function refreshHandler(params) {
  try {
    await refreshAccount(params.id);
    return { status: 204, body: null };
  } catch (error) {
    if (error.code === "not_found") return err(404, "not_found", "账号不存在");
    if (error.code === "not_refreshable") return err(422, "not_refreshable", error.message);
    return err(409, "refresh_failed", error.message);
  }
}

/** GET /api/accounts/:id/usage */
export async function usageHandler(params, ctx) {
  try {
    const data = await accountUsage(params.id, { relay: ctx.relay || null });
    return { ok: true, data };
  } catch (error) {
    if (error.code === "not_found") return err(404, "not_found", "账号不存在");
    if (error.code === "credential_invalid") return err(409, "credential_invalid", error.message);
    if (error.code === "usage_unsupported") return err(422, "usage_unsupported", error.message);
    return err(502, "usage_upstream_error", error.message);
  }
}

/** POST /api/accounts/oauth/start */
export async function oauthStartHandler(body) {
  const provider = body?.provider;
  if (provider !== "codebuddy-cn" && provider !== "codebuddy-intl") {
    return err(422, "validation_failed", "provider 必须是 codebuddy-cn 或 codebuddy-intl");
  }
  try {
    const { flowId, authUrl } = await startOAuthFlow(provider);
    return { status: 201, body: { ok: true, data: { flowId, authUrl } } };
  } catch (e) {
    return err(502, "oauth_upstream_error", "上游 state 请求失败");
  }
}

/** GET /api/accounts/oauth/:flowId（SSE，先回放终态再实时轮询） */
export async function oauthPollHandler(params, ctx, req, res) {
  const flow = getFlow(params.flowId);
  if (!flow) {
    res.writeHead(404, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: false, error: { code: "not_found", message: "flow 不存在或已过期" } }));
    return true;
  }
  const sse = openSse(res);
  // 回放终态（前端拿到 flowId 再建连不丢首事件）
  if (flow.finalEvent) {
    sse.send(flow.finalEvent.event, flow.finalEvent.data);
    sse.close();
    return true;
  }
  let closed = false;
  req.on("close", () => {
    closed = true;
  });
  try {
    await runOAuthFlowPolling(params.flowId, {
      onEvent: (evt) => {
        if (!closed) sse.send(evt.event, evt.data);
      },
    });
  } catch (e) {
    logWarn("oauth", "OAuth 轮询异常（flow 终止）");
    if (!closed) sse.send("failed", { message: "轮询异常终止" });
  }
  sse.close();
  return true;
}

/** POST /api/accounts/:id/relogin —— 标记重登：下次该渠道登录完成时原地更新此账号凭据 */
export async function reloginMarkHandler(params) {
  const accounts = await readAccounts();
  const account = accounts.find((a) => a.id === String(params?.id || ""));
  if (!account) return err(404, "not_found", "账号不存在");
  setReloginMark(account.provider, account.id);
  return {
    ok: true,
    data: { provider: account.provider, accountId: account.id, label: account.label || "" },
  };
}

/** POST /api/accounts/relogin/cancel { provider } —— 退出重登模式 */
export async function reloginCancelHandler(body) {
  clearReloginMark(String(body?.provider || ""));
  return { ok: true, data: { cancelled: true } };
}

function err(status, code, message) {
  return { status, body: { ok: false, error: { code, message } } };
}
