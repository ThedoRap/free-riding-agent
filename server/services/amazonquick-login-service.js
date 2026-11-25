/**
 * Amazon Quick 登录编排（发现 / 发起 / 完成 / 导入）+ 账号落盘。
 *
 * ── 分层
 *   协议纯函数与 HTTP 调用在 gateway/amazonquick-login.js（逐字移植）；
 *   本文件只做「会话编排 + 账号库写入 + 尽力探测」，供 server/api/remote-login.js
 *   的薄 handler 调用。这样端点 handler 保持与其它渠道同形，而编排逻辑可被
 *   单测直接驱动（不需要起 HTTP server 也能测完整流程）。
 *
 * ── 出网
 *   handler 拿到的 relayId 必须全程生效：register / exchange / usage / identity
 *   都要在同一个登录作用域里。http-server 只在「请求体带 relayId」时自动包一层，
 *   而 complete 是从会话表里取 relayId（前端可能没带），所以这里显式再包一次
 *   （relayId 为空时不包，避免覆盖外层作用域）。
 *
 * ── 入库去重口径（逐字照参考 auth.UpsertAccountsFile）
 *   命中条件依次为：本仓 id（仅重登标记/显式 replaceId）→ externalId + tenantUrl
 *   → email（大小写不敏感）+ tenantUrl。命中即就地更新（新 token 是权威，
 *   身份字段为空时保留旧值），否则追加。
 */

import { readAccounts, writeAccounts, sealOAuth, keyringKey, openOAuth } from "../../accounts/store.js";
import { accountId } from "../../util/id.js";
import { loginFetchByRelayId, runWithLoginFetch, currentLoginRelayId } from "../../net/login-scope.js";
import { logWarn } from "../../gateway/logbuf.js";
import { peekReloginMark, clearReloginMark } from "./accounts-service.js";
import {
  buildDiscoveryUrl,
  buildAuthorizeUrl,
  createOAuthSessionStore,
  exchangeAuthCode,
  generatePkce,
  inferRegionFromTenantUrl,
  loopbackRedirectUri,
  matchPoolMetaForTenant,
  metaForStorage,
  normalizeCallbackPort,
  oidcBaseForRegion,
  parseDiscoveryCallback,
  parseQuickAccountsJson,
  randomHex,
  registerOidcClient,
  splitOauthScopes,
  upsertQuickAccounts,
  DEFAULT_SOCIAL_DISCOVERY_URL,
  DEFAULT_SOCIAL_ISSUER_URL,
  DEFAULT_DESKTOP_APP_VERSION,
  DEFAULT_SURFACE_TYPE,
  OAUTH_SESSION_TTL_MS,
  CLIENT_SECRET_SEALED_FIELD,
  applyIdentity,
} from "../../gateway/amazonquick-login.js";
import { fetchQuickUsage, parseQuickQuota } from "../../gateway/amazonquick-usage.js";
import { openQuickSession } from "../../gateway/amazonquick.js";
import { directFetch } from "../../net/direct-fetch.js";

/**
 * 进程内登录会话表（oauth_admin.go:47-113）。
 *
 * 时钟经模块变量转发，便于单测把「10 分钟过期」直接跳到过期态而不用真等
 * （生产恒为 Date.now；见 __setOAuthSessionClockForTest）。
 */
let oauthSessionClock = () => Date.now();
const oauthSessions = createOAuthSessionStore({ now: () => oauthSessionClock() });

/** 仅供测试：替换登录会话表的时钟（传 null 还原真实时钟）。生产代码不得调用。 */
export function __setOAuthSessionClockForTest(nowFn) {
  oauthSessionClock = typeof nowFn === "function" ? nowFn : () => Date.now();
}

/**
 * 仅供测试：给身份探测注入 WS 拨号实现（传 null 还原真实拨号）。生产代码不得调用。
 *
 * 默认 null：probeIdentity 调 openQuickSession 时不带 openSocket 参数，走
 * gateway/amazonquick.js 的 dialQuickSocket —— 生产出网路径逐字节不变。
 * 单测用它替换成假上游，避免真拨 tenant host。
 */
let identityProbeOpenSocket = null;
export function __setIdentityProbeOpenSocketForTest(openSocket) {
  identityProbeOpenSocket = typeof openSocket === "function" ? openSocket : null;
}

/** 额度探测超时（oauth_admin.go:513）。 */
const USAGE_PROBE_TIMEOUT_MS = 5_000;
/** 身份探测超时（oauth_admin.go:522）。 */
const IDENTITY_PROBE_TIMEOUT_MS = 6_000;
/** 导入后身份回填的单个超时（oauth_admin.go:604 的 4 秒）。 */
const IMPORT_IDENTITY_PROBE_TIMEOUT_MS = 4_000;

/**
 * 在指定登录出网通道内执行 fn。relayId 为空 → 不建立新作用域
 * （避免把外层已有的登录作用域清成直连，见 net/login-scope.js 的注释）。
 */
async function withLoginRelay(relayId, fn) {
  const id = String(relayId || "").trim();
  if (!id) return fn();
  const fetchFn = await loginFetchByRelayId(id);
  return runWithLoginFetch(fetchFn, fn, id);
}

/** 把任意异常翻成给人看的中文（保持上游原文，不吞）。 */
function describeError(err) {
  return String(err?.message || err || "未知错误");
}

/* ══════════════════════════════════════════════════════════════
 * ① 发现（oauth_admin.go:173-204）
 * ══════════════════════════════════════════════════════════════ */

/**
 * 生成官方发现链接。
 * @returns {{discoveryUrl:string, nonce:string, callbackPort:number, expectedCallback:string}}
 */
export function discoverQuick({ callbackPort } = {}) {
  const port = normalizeCallbackPort(callbackPort);
  if (!port.ok) {
    const err = new Error(port.message);
    err.code = "invalid_callback_port";
    throw err;
  }
  const nonce = randomHex(12);
  const discoveryUrl = buildDiscoveryUrl(DEFAULT_SOCIAL_DISCOVERY_URL, nonce, port.port, DEFAULT_DESKTOP_APP_VERSION);
  return {
    discoveryUrl,
    nonce,
    callbackPort: port.port,
    // 用户浏览器登录后地址栏会停在这个前缀（端口是我们拼的，不监听）
    expectedCallback: `http://127.0.0.1:${port.port}/`,
  };
}

/* ══════════════════════════════════════════════════════════════
 * ② 发起授权（oauth_admin.go:206-363）
 * ══════════════════════════════════════════════════════════════ */

/**
 * 发起一次登录：解析 tenant / issuer / region → 注册 OIDC client → 生成授权 URL。
 *
 * 参考实现里还有一档「桌面端 profiles.json」的 issuer 发现（login.go:298-300），
 * 那是**本机 Amazon Quick Desktop** 的配置目录；网关跑在服务器上，这一档
 * 不可能命中，本实现直接跳过（注释在此，不在代码里留不可达分支）。
 *
 * @returns {Promise<object>} { state, authUrl, redirectUri, region, issuerUrl, scopes,
 *   tenantUrl, callbackPort, expiresInSec }
 */
export async function startQuickOAuth({
  tenantUrl = "",
  discoveryCallbackUrl = "",
  region = "",
  issuerUrl = "",
  scopes = "",
  callbackPort = 0,
  relayId = "",
  surfaceType = DEFAULT_SURFACE_TYPE,
} = {}) {
  const port = normalizeCallbackPort(callbackPort);
  if (!port.ok) {
    const err = new Error(port.message);
    err.code = "invalid_callback_port";
    throw err;
  }
  let tenant = String(tenantUrl || "").trim().replace(/\/+$/, "");
  let reg = String(region || "").trim();
  let issuer = String(issuerUrl || "").trim().replace(/\/+$/, "");

  if (issuer) {
    let parsed = null;
    try {
      parsed = new URL(issuer);
    } catch {
      parsed = null;
    }
    if (!parsed || parsed.protocol !== "https:" || !parsed.host) {
      const err = new Error("issuer_url must be a valid https:// URL.");
      err.code = "invalid_issuer_url";
      throw err;
    }
  }

  // 发现回调优先（oauth_admin.go:243-256）：它带的是账号专属的权威值。
  const discRaw = String(discoveryCallbackUrl || "").trim();
  if (discRaw) {
    let disc;
    try {
      disc = parseDiscoveryCallback(discRaw);
    } catch (err) {
      const e = new Error(describeError(err));
      e.code = "invalid_discovery_url";
      throw e;
    }
    tenant = disc.tenantUrl;
    if (disc.issuerUrl && (!issuer || issuer === DEFAULT_SOCIAL_ISSUER_URL)) issuer = disc.issuerUrl;
    if (disc.region && (!reg || reg === "us-east-1")) reg = disc.region;
  }

  // tenant 缺失时复用池里任一已有 tenant（oauth_admin.go:257-266）
  let pool = [];
  try {
    pool = await readAccounts();
  } catch (err) {
    logWarn("amazonquick", `读取账号池失败（继续手工流程）：${describeError(err)}`);
    pool = [];
  }
  const poolQuick = pool.filter((a) => a?.provider === "amazonquick");
  if (!tenant) {
    const existing = poolQuick.find((a) => String(a.meta?.tenantUrl || "").trim());
    if (existing) tenant = String(existing.meta.tenantUrl).trim().replace(/\/+$/, "");
  }
  let parsedTenant = null;
  try {
    parsedTenant = new URL(tenant);
  } catch {
    parsedTenant = null;
  }
  if (!parsedTenant || parsedTenant.protocol !== "https:" || !parsedTenant.host) {
    const err = new Error("A valid https:// tenant_url (or discovery_callback_url from quick.aws.com) is required.");
    err.code = "invalid_tenant_url";
    throw err;
  }

  const poolMeta = matchPoolMetaForTenant(poolQuick, tenant);
  if (!issuer && poolMeta.issuer) issuer = poolMeta.issuer;
  if (!issuer) {
    // 桌面端 profiles.json 一档在服务器上不存在（见函数头）。参考实现此时回落默认 issuer
    // 并打警告（login.go:302-303），这里同样回落并记日志。
    issuer = DEFAULT_SOCIAL_ISSUER_URL;
    logWarn("amazonquick", `账号池里没有匹配 ${tenant} 的 issuer，回落到默认 ${issuer}`);
  }
  if (!reg && poolMeta.region) reg = poolMeta.region;
  if (!reg) reg = inferRegionFromTenantUrl(tenant);
  if (!reg) reg = "us-east-1";

  const scopeList = splitOauthScopes(scopes);
  const redirectUri = loopbackRedirectUri(port.port);
  const oidcBase = oidcBaseForRegion(reg);
  const state = randomHex(16);

  // 注册 OIDC client 是唯一一次真正出网（oauth_admin.go:316-323）：
  // 25s 超时由 registerOidcClient 内部给；失败如实返回 502 语义。
  const regInfo = await withLoginRelay(relayId, () => registerOidcClient({
    oidcBase,
    issuerUrl: issuer,
    redirectUri,
    scopes: scopeList,
    fetchFn: directFetch,
  }));

  const { verifier, challenge } = generatePkce();
  const authUrl = buildAuthorizeUrl(oidcBase, regInfo.clientId, redirectUri, scopeList, state, challenge);

  const now = Date.now();
  oauthSessions.put({
    state,
    relayId: String(relayId || ""),
    tenantUrl: tenant,
    issuerUrl: issuer,
    region: reg,
    redirectUri,
    oidcBase,
    scopes: scopeList,
    clientId: regInfo.clientId,
    clientSecret: regInfo.clientSecret,
    clientSecretExpiresAt: regInfo.clientSecretExpiresAt,
    codeVerifier: verifier,
    surfaceType,
    createdAt: now,
    expiresAt: now + OAUTH_SESSION_TTL_MS,
  });

  return {
    state,
    authUrl,
    redirectUri,
    region: reg,
    issuerUrl: issuer,
    scopes: scopeList,
    tenantUrl: tenant,
    callbackPort: port.port,
    expiresInSec: Math.round(OAUTH_SESSION_TTL_MS / 1000),
  };
}

/* ══════════════════════════════════════════════════════════════
 * ③ 完成（oauth_admin.go:365-547）
 * ══════════════════════════════════════════════════════════════ */

/**
 * 尽力探测额度（5s）。失败只回原因，不影响登录成功。
 * @returns {Promise<{ok:boolean, note:string}>}
 */
async function probeUsage(account, { relayId, surfaceType }) {
  const timeout = new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timeout: true }), USAGE_PROBE_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();
  });
  try {
    const fetchFn = relayId ? await loginFetchByRelayId(relayId) : null;
    const run = fetchQuickUsage({
      tenantUrl: account.meta?.tenantUrl,
      accessToken: account.__plainAccessToken,
      surfaceType,
      fetchFn: fetchFn || directFetch,
    });
    const result = await Promise.race([
      run.then((raw) => ({ raw })).catch((err) => ({ error: err })),
      timeout,
    ]);
    if (result.timeout) return { ok: false, note: "额度查询超时（5s）" };
    if (result.error) return { ok: false, note: describeError(result.error) };
    const parsed = parseQuickQuota(result.raw);
    if (!parsed) return { ok: false, note: "上游未返回可识别的额度字段" };
    const { buildQuickQuotaResult, quotaExpiryMeta } = await import("./quota-service.js");
    const built = buildQuickQuotaResult(parsed);
    account.meta = {
      ...(account.meta || {}),
      quickUsage: { ...parsed, updatedAt: new Date().toISOString() },
      quotaExpiry: { ...quotaExpiryMeta(built.quotas), remaining: null },
    };
    return { ok: true, note: "" };
  } catch (err) {
    return { ok: false, note: describeError(err) };
  }
}

/**
 * 尽力探测身份（默认 6s；导入路径按参考实现用 4s）：拨一条 WS 等 `connected` 帧的 payload.user。
 * 只在缺 email 时调用（oauth_admin.go:521-525 / :597-609）。
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs] 覆盖默认超时（导入回填按参考实现传 4s）
 */
async function probeIdentity(account, { surfaceType, timeoutMs = IDENTITY_PROBE_TIMEOUT_MS }) {
  let session = null;
  let profile = null;
  const probe = (async () => {
    session = await openQuickSession({
      tenantUrl: account.meta?.tenantUrl,
      accessToken: account.__plainAccessToken,
      surfaceType,
      account,
      onIdentity: (p) => { profile = p; },
      onEvent: null,
      // 测试缝（默认 null）：null 时不传 openSocket，生产走 dialQuickSocket
      ...(identityProbeOpenSocket ? { openSocket: identityProbeOpenSocket } : {}),
    });
    return profile;
  })();
  const timeout = new Promise((resolve) => {
    const timer = setTimeout(() => resolve("__timeout__"), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
  const outcome = await Promise.race([
    probe.then((p) => p || profile || null).catch((err) => err),
    timeout,
  ]);
  try {
    session?.close();
  } catch {
    // 已关闭
  }
  if (outcome === "__timeout__") return { ok: false, note: `身份探测超时（${timeoutMs / 1000}s）` };
  if (outcome instanceof Error) return { ok: false, note: describeError(outcome) };
  if (!outcome) return { ok: false, note: "上游 connected 帧未带回身份信息" };
  if (applyIdentity(account, outcome)) {
    return { ok: true, note: "", profile: outcome };
  }
  return { ok: true, note: "", profile: outcome };
}

/**
 * 用粘贴回来的回调完成登录。
 *
 * 会话语义（oauth_admin.go:433-451）：
 *   · not_found → 404；过期 → 410；正在换码 → 409（由 handler 映射状态码）；
 *   · **失败不删 flow**（release(state, false)）；只有成功才消费。
 *
 * @returns {Promise<{account:object, added:string[], updated:string[], usageOk:boolean, usageNote:string}>}
 * @throws {Error & {code:string}} code ∈ oauth_session_not_found | oauth_session_expired |
 *   oauth_session_in_flight | oauth_callback_error | oauth_state_mismatch |
 *   oauth_exchange_failed | save_account_failed
 */
export async function completeQuickOAuth({
  state = "",
  redirectUrl = "",
  code = "",
  tenantUrl = "",
  relayId = "",
} = {}) {
  let st = String(state || "").trim();
  let ac = String(code || "").trim();
  let overrideTenant = String(tenantUrl || "").trim().replace(/\/+$/, "");

  // 回调链接优先（oauth_admin.go:385-422）：链接里的 state/code/tenant_url 覆盖请求字段。
  const rawRedirect = String(redirectUrl || "").trim();
  if (rawRedirect) {
    let parseTarget = rawRedirect;
    if (!parseTarget.includes("://") && parseTarget.includes("code=")) {
      parseTarget = `http://127.0.0.1/oauth/callback?${parseTarget.startsWith("?") ? parseTarget.slice(1) : parseTarget}`;
    }
    if (parseTarget.includes("://")) {
      let u;
      try {
        u = new URL(parseTarget);
      } catch {
        const err = new Error("无法解析这条回调链接，请复制浏览器地址栏里的完整地址");
        err.code = "invalid_callback_url";
        throw err;
      }
      const q = u.searchParams;
      const errCode = String(q.get("error") || "").trim();
      if (errCode) {
        const desc = String(q.get("error_description") || "").trim();
        const err = new Error(desc ? `${errCode}：${desc}` : errCode);
        err.code = "oauth_callback_error";
        throw err;
      }
      const qState = String(q.get("state") || "").trim();
      if (qState) {
        if (st && st !== qState) {
          const err = new Error("回调链接里的 state 与本次登录不一致：这条链接可能来自更早的一次登录，请重新发起并只粘贴最新链接");
          err.code = "oauth_state_mismatch";
          throw err;
        }
        st = qState;
      }
      const qCode = String(q.get("code") || "").trim();
      if (qCode) ac = qCode;
      const qTenant = String(q.get("tenant_url") || "").trim().replace(/\/+$/, "");
      if (qTenant && !overrideTenant) overrideTenant = qTenant;
    } else if (!ac) {
      // 不是 URL：按「用户直接粘了 code」处理（oauth_admin.go:419-421）
      ac = rawRedirect;
    }
  }

  if (!st) {
    const err = new Error("缺少 state：请先点「生成授权链接」发起登录，再粘贴回调地址");
    err.code = "missing_state";
    throw err;
  }
  if (!ac) {
    const err = new Error("回调链接里没有授权码（code）。请确认复制的是授权完成后的完整地址（形如 http://127.0.0.1:18080/oauth/callback?code=…&state=…）");
    err.code = "missing_code";
    throw err;
  }

  const { session, reason } = oauthSessions.acquire(st);
  if (!session) {
    const err = new Error(reason === "expired"
      ? "这次登录已过期（限 10 分钟），请重新生成授权链接"
      : reason === "in_flight"
        ? "这次登录的换码请求正在处理中，请稍候再试"
        : "找不到这次登录会话（可能已完成或服务重启过），请重新生成授权链接");
    err.code = `oauth_session_${reason}`;
    throw err;
  }

  let consumed = false;
  try {
    // state 与本次会话逐字比对（oauth_admin.go:406-412 已在链接层比过；
    // 裸 code 路径没有链接层，这里补一次）。
    if (st !== session.state) {
      const err = new Error("回调的 state 与本次登录不匹配，请重新发起登录");
      err.code = "oauth_state_mismatch";
      throw err;
    }

    let finalTenant = session.tenantUrl;
    if (overrideTenant) {
      let parsed = null;
      try {
        parsed = new URL(overrideTenant);
      } catch {
        parsed = null;
      }
      if (parsed && parsed.protocol === "https:" && parsed.host) finalTenant = overrideTenant;
    }

    const effRelayId = String(relayId || "").trim() || session.relayId;
    const tok = await withLoginRelay(effRelayId, () => exchangeAuthCode({
      oidcBase: session.oidcBase,
      clientId: session.clientId,
      clientSecret: session.clientSecret,
      redirectUri: session.redirectUri,
      code: ac,
      codeVerifier: session.codeVerifier,
      fetchFn: directFetch,
    }));

    const expiresIn = Number(tok.expiresIn) > 0 ? Number(tok.expiresIn) : 3600;
    const meta = metaForStorage({
      tenantUrl: finalTenant,
      issuerUrl: session.issuerUrl,
      region: session.region,
      clientId: session.clientId,
      clientSecret: session.clientSecret,
      clientSecretExpiresAt: session.clientSecretExpiresAt || undefined,
      surfaceType: session.surfaceType,
    });

    const saved = await persistQuickAccount({
      accessToken: tok.accessToken,
      refreshToken: tok.refreshToken,
      expiresIn,
      meta,
      label: "",
      relayId: effRelayId,
      plainAccessToken: tok.accessToken,
    });

    consumed = true;

    // 尽力探测（oauth_admin.go:510-528）：失败只记 usage_note，不影响登录成功。
    const probeAccount = saved.account;
    probeAccount.__plainAccessToken = tok.accessToken;
    let usageOk = false;
    let usageNote = "";
    const usage = await probeUsage(probeAccount, { relayId: effRelayId, surfaceType: session.surfaceType });
    usageOk = usage.ok;
    usageNote = usage.note;
    if (usageOk && !String(probeAccount.meta?.email || "").trim()) {
      const identity = await probeIdentity(probeAccount, { surfaceType: session.surfaceType });
      if (!identity.ok && !usageNote) usageNote = `身份探测失败：${identity.note}`;
    }
    // 探测结果（identity / quotaExpiry）回写库：只合并本账号的这些字段，
    // 并重读一次避免覆盖并发写入（与 account-maintenance 的写法同源）。
    await persistProbeResult(probeAccount.id, probeAccount.meta);
    delete probeAccount.__plainAccessToken;

    return {
      account: publicAccountShape(probeAccount),
      added: saved.added,
      updated: saved.updated,
      usageOk,
      usageNote,
    };
  } finally {
    oauthSessions.release(st, consumed);
  }
}

/**
 * 落盘一个 Quick 账号（登录 / 导入共用）。
 *
 * @returns {Promise<{account:object, added:string[], updated:string[]}>}
 */
async function persistQuickAccount({
  accessToken, refreshToken, expiresIn, meta, label, relayId, replaceId = "", plainAccessToken = "",
}) {
  const accounts = await readAccounts();
  const boundRelay = relayId !== undefined && relayId !== null && String(relayId).trim() !== ""
    ? String(relayId).trim()
    : (currentLoginRelayId() || "");
  const targetId = String(replaceId || "").trim() || peekReloginMark("amazonquick") || "";

  const oauth = sealOAuth(keyringKey(), {
    accessToken,
    refreshToken: refreshToken || null,
    expiresIn: Number(expiresIn) > 0 ? Number(expiresIn) : 3600,
  });

  if (targetId) {
    const target = accounts.find((a) => a.id === targetId && a.provider === "amazonquick");
    if (target) {
      clearReloginMark("amazonquick");
      target.oauth = oauth;
      const prevMeta = target.meta || {};
      const nextMeta = { ...prevMeta, ...meta };
      // 身份字段没带就保留旧值
      for (const key of ["email", "displayName", "awsAccountId", "externalId"]) {
        if (!String(nextMeta[key] || "").trim() && String(prevMeta[key] || "").trim()) nextMeta[key] = prevMeta[key];
      }
      if (!nextMeta[CLIENT_SECRET_SEALED_FIELD] && prevMeta[CLIENT_SECRET_SEALED_FIELD]) {
        nextMeta[CLIENT_SECRET_SEALED_FIELD] = prevMeta[CLIENT_SECRET_SEALED_FIELD];
      }
      target.meta = nextMeta;
      target.status = "valid";
      delete target.lastRefreshError;
      if (boundRelay) target.relayId = boundRelay;
      if (label && !target.label) target.label = String(label).slice(0, 64);
      await writeAccounts(accounts);
      const saved = accounts.find((a) => a.id === target.id) || target;
      saved.__plainAccessToken = plainAccessToken || accessToken;
      return { account: saved, added: [], updated: [target.id] };
    }
    // 目标已被删除：走正常新建（不当成错误）
  }

  const { accounts: next, added, updated } = upsertQuickAccounts(accounts, [{
    label: label || "",
    oauth,
    relayId: boundRelay || null,
    meta,
  }], { makeId: accountId });
  await writeAccounts(next);
  const id = added[0] || updated[0];
  const saved = next.find((a) => a.id === id);
  if (!saved) {
    const err = new Error("账号已写入但未能读回（账号库异常）");
    err.code = "save_account_failed";
    throw err;
  }
  saved.__plainAccessToken = plainAccessToken || accessToken;
  return { account: saved, added, updated };
}

/** 只把探测出来的 meta 字段合并回最新列表（不覆盖并发写入）。 */
async function persistProbeResult(accountIdValue, metaPatch) {
  if (!accountIdValue || !metaPatch) return;
  try {
    const latest = await readAccounts();
    const target = latest.find((a) => a.id === accountIdValue);
    if (!target) return;
    const prev = target.meta || {};
    const keep = {};
    for (const key of ["quickUsage", "quotaExpiry", "email", "displayName", "awsAccountId", "externalId"]) {
      if (metaPatch[key] !== undefined && JSON.stringify(metaPatch[key]) !== JSON.stringify(prev[key])) {
        keep[key] = metaPatch[key];
      }
    }
    if (Object.keys(keep).length === 0) return;
    target.meta = { ...prev, ...keep };
    await writeAccounts(latest);
  } catch (err) {
    logWarn("amazonquick", `登录后探测结果回写失败（不影响登录）：${describeError(err)}`);
  }
}

/**
 * 返回给前端的账号投影（不含任何密钥）。
 * 与 accounts-service 的 accountForApi 口径一致的最小集合 —— 面板只用它显示
 * 「哪个号、已入池」，完整列表由下一次 /api/accounts 拉取。
 */
export function publicAccountShape(account) {
  return {
    id: account.id,
    provider: account.provider,
    label: account.label || "",
    family: "amazonquick",
    channel: "amazonquick",
    enabled: account.enabled !== false,
    email: account.meta?.email || "",
    displayName: account.meta?.displayName || "",
    tenantUrl: account.meta?.tenantUrl || "",
    region: account.meta?.region || "",
    hasRefreshToken: Boolean(account.oauth?.refreshToken),
    relayId: account.relayId || null,
  };
}

/* ══════════════════════════════════════════════════════════════
 * ④ JSON 导入（oauth_admin.go:549-617）
 * ══════════════════════════════════════════════════════════════ */

/**
 * 导入 quick2api 的 accounts.json。
 *
 * @param {object} p
 * @param {string|object} p.payload  单对象 / 数组 / {accounts:[...]}
 * @param {string} [p.relayId]       统一指定的中继（覆盖条目里的）
 * @returns {Promise<{added:string[], updated:string[], accounts:object[]}>}
 */
export async function importQuickAccounts({ payload, relayId = "" } = {}) {
  const parsed = parseQuickAccountsJson(payload);
  if (parsed.accounts.length === 0) {
    const err = new Error("JSON 里没有任何账号");
    err.code = "empty_accounts";
    throw err;
  }
  const boundRelay = String(relayId || "").trim() || (currentLoginRelayId() || "");
  const key = keyringKey();
  const prepared = parsed.accounts.map((item) => ({
    label: item.label,
    oauth: sealOAuth(key, {
      accessToken: item.accessToken || "",
      refreshToken: item.refreshToken || null,
      // 导入的 access_token_expiry 是绝对秒；已过期也给 60s，让面板显示「临期」
      // 而不是写一个假的长寿命（参考实现直接存绝对时刻，本仓 oauth 只有 expiresIn）。
      expiresIn: item.expiresIn > 0 ? item.expiresIn : 3600,
    }),
    relayId: boundRelay || null,
    meta: metaForStorage(item.meta),
  }));

  const accounts = await readAccounts();
  const { accounts: next, added, updated, results } = upsertQuickAccounts(accounts, prepared, { makeId: accountId });
  await writeAccounts(next);

  // 身份回填（oauth_admin.go:597-609，逐字）：对导入后仍缺 email 的账号尽力探测，
  // 最多前 5 个、每个 4 秒超时；失败/超时不影响导入结果（探测失败只记日志）。
  // 参考实现遍历的是解析后的 incoming（含命中去重后的更新项），并用「库里的实时
  // 账号」判缺 email —— 这里同样按 upsert 的按序结果取库内记录，不只看新增。
  let probed = 0;
  for (let i = 0; i < prepared.length; i += 1) {
    if (probed >= 5) break;
    const mapped = results[i];
    if (!mapped) continue;
    const saved = next.find((a) => a.id === mapped.id);
    if (!saved || saved.enabled === false) continue;
    if (String(saved.meta?.email || "").trim()) continue;
    probed += 1;
    // 探测用的明文 access token 来自导入 JSON（oauth 落盘的是密文，探测要原文）
    const plain = openOAuth(key, saved.oauth).accessToken || "";
    if (!plain) continue;
    saved.__plainAccessToken = plain;
    const identity = await probeIdentity(saved, {
      surfaceType: saved.meta?.surfaceType || DEFAULT_SURFACE_TYPE,
      timeoutMs: IMPORT_IDENTITY_PROBE_TIMEOUT_MS,
    });
    delete saved.__plainAccessToken;
    if (!identity.ok) {
      logWarn("amazonquick", `导入账号身份探测失败（不影响导入）：${identity.note}`);
      continue;
    }
    await persistProbeResult(saved.id, saved.meta);
  }

  const ids = new Set([...added, ...updated]);
  return {
    added,
    updated,
    accounts: next.filter((a) => ids.has(a.id)).map(publicAccountShape),
  };
}
