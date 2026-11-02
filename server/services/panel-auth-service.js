import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { readConfig, writeConfig } from "../../config/settings-store.js";

/**
 * 面板账号密码登录：scrypt 密码哈希 + HMAC 签名会话 Cookie。
 * 只保护管理台 /api/*；/v1/* 仍使用网关 API Key。
 */

const COOKIE = "fwg_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function hashPanelPassword(password, salt) {
  return scryptSync(String(password), salt, 32).toString("hex");
}

export function generatePanelSecret() {
  return randomBytes(32).toString("base64url");
}

function panelConfig(config) {
  const p = config.panelAuth && typeof config.panelAuth === "object" ? config.panelAuth : {};
  return {
    enabled: p.enabled === true,
    username: p.username || "admin",
    salt: p.salt || null,
    passwordHash: p.passwordHash || null,
    secret: p.secret || null,
  };
}

export async function getPanelAuth() {
  const config = await readConfig();
  return panelConfig(config);
}

export async function panelStatus(cookieHeader) {
  const config = await readConfig();
  const p = panelConfig(config);
  return {
    enabled: p.enabled,
    username: p.username,
    authenticated: !p.enabled || verifySessionCookie(cookieHeader, p),
  };
}

export async function loginPanel(username, password) {
  const config = await readConfig();
  const p = panelConfig(config);
  if (!p.enabled) return { ok: true, token: null };
  // 用户名不匹配也执行一次同代价的 scrypt（对固定盐），消除
  // 「错误用户名秒回 / 错误密码慢回」的用户名枚举时序差。
  const knownUser = String(username || "") === p.username;
  const salt = knownUser && p.salt ? p.salt : "0".repeat(32);
  const candidate = hashPanelPassword(password, salt);
  const expected = knownUser && p.passwordHash ? p.passwordHash : candidate; // 恒长度兜底
  const a = Buffer.from(candidate, "hex");
  const b = Buffer.from(expected, "hex");
  const ok = a.length === b.length && timingSafeEqual(a, b);
  if (!knownUser || !p.passwordHash || !ok) return { ok: false };
  return { ok: true, token: signSession(p) };
}

export function parseCookie(cookieHeader, name = COOKIE) {
  const header = String(cookieHeader || "");
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function signSession(p) {
  const expiry = Date.now() + SESSION_TTL_MS;
  const payload = `${Buffer.from(p.username, "utf8").toString("base64url")}.${expiry}`;
  const sig = createHmac("sha256", p.secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifySessionCookie(cookieHeader, p) {
  if (!p.enabled) return true;
  if (!p.secret) return false;
  const token = parseCookie(cookieHeader);
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [userB64, expiry, sig] = parts;
  const payload = `${userB64}.${expiry}`;
  const expected = createHmac("sha256", p.secret).update(payload).digest("base64url");
  // 恒时比较签名：sha256 归一到定长再 timingSafeEqual，避免逐字符短路
  const sigOk = timingSafeEqual(
    createHash("sha256").update(sig, "utf8").digest(),
    createHash("sha256").update(expected, "utf8").digest()
  );
  if (!sigOk) return false;
  if (Number(expiry) <= Date.now()) return false;
  try {
    return Buffer.from(userB64, "base64url").toString("utf8") === p.username;
  } catch {
    return false;
  }
}

export function sessionCookie(token) {
  return `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
}

export function clearSessionCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

/** 在 settings 保存时调用：更新用户名/密码/开关，生成 secret。 */
export function applyPanelAuthPatch(existing, patch) {
  const current = existing && typeof existing === "object" ? { ...existing } : {};
  if (patch.username !== undefined) {
    const username = String(patch.username || "").trim();
    if (!/^[A-Za-z0-9_.@-]{1,64}$/.test(username)) {
      const err = new Error("面板用户名须匹配 [A-Za-z0-9_.@-]{1,64}");
      err.code = "validation_failed";
      throw err;
    }
    current.username = username;
  }
  if (patch.password !== undefined && String(patch.password).length > 0) {
    const password = String(patch.password);
    if (password.length < 8) {
      const err = new Error("面板密码至少 8 位");
      err.code = "validation_failed";
      throw err;
    }
    current.salt = randomBytes(16).toString("hex");
    current.passwordHash = hashPanelPassword(password, current.salt);
  }
  if (!current.secret) current.secret = generatePanelSecret();
  if (patch.enabled !== undefined) current.enabled = patch.enabled === true;
  return current;
}

export async function ensurePanelSecret() {
  const config = await readConfig();
  const p = panelConfig(config);
  if (!p.secret) {
    await writeConfig({ ...config, panelAuth: { ...config.panelAuth, secret: generatePanelSecret() } });
  }
}
