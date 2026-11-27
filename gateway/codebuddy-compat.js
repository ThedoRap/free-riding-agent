import { logWarn } from "./logbuf.js";

const CHANNEL_CODE = /(["'])code\\*\1\s*:\s*\\*(["']?)(?:11128|11-128)\\*\2(?!\d)/i;
const CHANNEL_TEXT = /channel verification|official client|illegal api invocation from an unapproved channel/i;
/** 触发 11128 渠道校验后的中性化降级窗口（15 分钟），避免全天锁死导致 Purge 持续失效。 */
const DEGRADE_WINDOW_MS = 15 * 60_000;

export const NEUTRAL_SYSTEM = [
  "You are a capable coding assistant working in the user's local workspace.",
  "Follow the user's instructions precisely; use the provided tools to read files, run commands, and verify results before reporting.",
  "Prefer small, correct edits over broad rewrites; keep existing code style. Report outcomes factually, including failures.",
].join(" ");

const degradeUntil = new Map();

/** Only a confirmed CodeBuddy channel-check response may trigger a compatibility retry. */
export function isCodeBuddyChannelError(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : raw;
  return typeof text === "string" && CHANNEL_CODE.test(text)
    && (text.includes("渠道校验") || CHANNEL_TEXT.test(text));
}

/** The compatibility endpoint is defined only for the primary v2 chat endpoint. */
export function codeBuddyChannelFallbackUrl(value) {
  try {
    const url = new URL(value);
    if (url.pathname !== "/v2/chat/completions") return null;
    url.pathname = "/console/chat/completions";
    return url.toString();
  } catch {
    return null;
  }
}

export function nextCstMidnight(now = Date.now()) {
  const cst = new Date(now + 8 * 3600_000);
  return Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate() + 1) - 8 * 3600_000;
}

export function clearCodeBuddyDegrade(providerId) {
  degradeUntil.delete(providerId);
}

function isDegraded(providerId, now = Date.now()) {
  const until = degradeUntil.get(providerId);
  if (!until) return false;
  if (until <= now) {
    degradeUntil.delete(providerId);
    return false;
  }
  return true;
}

function engageDegrade(providerId, ttlMs = DEGRADE_WINDOW_MS) {
  const until = Math.min(nextCstMidnight(), Date.now() + ttlMs);
  degradeUntil.set(providerId, until);
  return until;
}

/** Replace only system/developer messages; user, assistant and tool history stay intact. */
export function neutralizeCodeBuddyBody(body) {
  const isBuffer = Buffer.isBuffer(body);
  try {
    const parsed = JSON.parse(isBuffer ? body.toString("utf8") : String(body));
    if (!Array.isArray(parsed?.messages)) return body;
    const kept = parsed.messages.filter((message) => message?.role !== "system" && message?.role !== "developer");
    if (kept.length === parsed.messages.length - 1
        && parsed.messages[0]?.role === "system"
        && parsed.messages[0]?.content === NEUTRAL_SYSTEM) return body;
    parsed.messages = [{ role: "system", content: NEUTRAL_SYSTEM }, ...kept];
    const text = JSON.stringify(parsed);
    return isBuffer ? Buffer.from(text, "utf8") : text;
  } catch {
    return body;
  }
}

function modelOf(body) {
  try {
    const parsed = JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : String(body));
    return String(parsed?.model || "");
  } catch {
    return "";
  }
}

async function readChannelError(response) {
  if (response.status !== 400) return false;
  try {
    return isCodeBuddyChannelError(await response.clone().text());
  } catch {
    return false;
  }
}

/**
 * Handle CodeBuddy channel verification in this order:
 * 1. Retry the primary endpoint once with a neutral system prompt.
 * 2. For non-DeepSeek models only, try /console as a final compatibility path.
 *
 * DeepSeek is excluded from /console because upstream answers 11102
 * "model service info not found" for that model family.
 */
export async function fetchCodeBuddyWithChannelFallback(fetchFn, url, init, providerId) {
  const codeBuddy = String(providerId || "").startsWith("codebuddy-");
  const degraded = codeBuddy && isDegraded(providerId);
  let effectiveInit = degraded ? { ...init, body: neutralizeCodeBuddyBody(init.body) } : init;
  if (degraded && effectiveInit.body !== init.body) {
    logWarn("gateway", `[CodeBuddy] ${providerId} 处于渠道校验降级期，已中性化 system（本次 Purge / 自定义系统提示词被替换）`);
  }
  let response = await fetchFn(url, effectiveInit);
  if (!codeBuddy || !(await readChannelError(response))) return response;

  const until = engageDegrade(providerId);
  logWarn(
    "gateway",
    `[CodeBuddy] ${providerId} 命中 11128 渠道校验，切换中性 system 重试并进入 ${Math.round((until - Date.now()) / 60_000)} 分钟降级期（降级期内 Purge / 自定义系统提示词会被中性化）`
  );
  if (!degraded) {
    const neutralBody = neutralizeCodeBuddyBody(effectiveInit.body);
    if (neutralBody !== effectiveInit.body) {
      effectiveInit = { ...effectiveInit, body: neutralBody };
      response = await fetchFn(url, effectiveInit);
      if (!(await readChannelError(response))) return response;
    }
  }

  // The console catalog has no DeepSeek service entry; returning the primary
  // channel error is more accurate than converting it into a bogus 11102.
  if (/deepseek/i.test(modelOf(effectiveInit.body))) return response;
  const fallbackUrl = codeBuddyChannelFallbackUrl(url);
  return fallbackUrl ? fetchFn(fallbackUrl, effectiveInit) : response;
}
