import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

/**
 * 临时诊断探针：把 purge 前后的 system 与最后一条用户消息落到文件，用于排查
 * 「某个 Key 明明在白名单里、purge 也报生效，模型正文仍然拒绝」这类问题。
 *
 * 只在设置 PURGE_PROBE_KEY 时生效（值为 Key 名或 Key id 的子串），
 * 不设置就完全是空操作；所有异常吞掉，绝不影响转发。
 */

const PROBE_KEY = () => String(process.env.PURGE_PROBE_KEY || "").trim();
const PROBE_DIR = () => process.env.PURGE_PROBE_DIR || join(homedir(), ".codebuddy-gateway", "purge-probe");

/** 本次请求是否要抓。 */
export function shouldProbe(authLike) {
  const want = PROBE_KEY();
  if (!want) return false;
  const name = String(authLike?.name || "");
  const id = String(authLike?.id || "");
  return name.includes(want) || id.includes(want);
}

/** 提取 system 文本（OpenAI 形 / Anthropic 形都认）。 */
function systemTextOf(body, format) {
  if (!body || typeof body !== "object") return "";
  if (format === "anthropic") {
    if (typeof body.system === "string") return body.system;
    if (Array.isArray(body.system)) {
      return body.system.filter((b) => b && typeof b.text === "string").map((b) => b.text).join("\n\n");
    }
    return "";
  }
  if (typeof body.instructions === "string") return body.instructions;
  const arr = Array.isArray(body.messages) ? body.messages : [];
  return arr.filter((m) => m && (m.role === "system" || m.role === "developer") && typeof m.content === "string")
    .map((m) => m.content).join("\n\n");
}

/** 最后一条用户消息的文本（判断模型到底在回应什么）。 */
function lastUserTextOf(body) {
  const arr = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = arr.length - 1; i >= 0; i--) {
    const m = arr[i];
    if (!m || m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content.map((p) => (p && typeof p.text === "string" ? p.text : `[${p?.type || "?"}]`)).join("\n");
    }
    return "";
  }
  return "";
}

/** 角色序列 + 各段长度，看 system 到底在哪、有多大。 */
function shapeOf(body, format) {
  const arr = Array.isArray(body?.messages) ? body.messages : [];
  return {
    format,
    model: body?.model,
    systemChars: systemTextOf(body, format).length,
    messageCount: arr.length,
    roles: arr.map((m) => {
      const c = typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? "");
      return `${m?.role}:${c.length}`;
    }).slice(0, 40),
  };
}

/**
 * 记录一次抓包。before/after 都是原地修改前后的快照（调用方负责传副本）。
 * purge 结果额外带上 removed/hits，便于对照。
 */
export function probe(authLike, tag, { before, after, format, purgeResult }) {
  if (!shouldProbe(authLike)) return;
  try {
    mkdirSync(PROBE_DIR(), { recursive: true });
    const entry = {
      ts: new Date().toISOString(),
      tag,
      key: { name: authLike?.name, id: authLike?.id },
      purge: purgeResult
        ? { applied: purgeResult.applied, removed: purgeResult.removed, injected: purgeResult.injected }
        : null,
      hits: purgeResult?.hits || [],
      beforeShape: shapeOf(before, format),
      afterShape: shapeOf(after, format),
      beforeSystem: systemTextOf(before, format).slice(0, 8000),
      afterSystem: systemTextOf(after, format).slice(0, 8000),
      lastUser: lastUserTextOf(after || before).slice(0, 2000),
    };
    appendFileSync(join(PROBE_DIR(), "probe.jsonl"), JSON.stringify(entry) + "\n", "utf8");
  } catch {
    // 探针绝不能影响转发
  }
}
