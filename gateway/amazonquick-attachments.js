/**
 * Amazon Quick 图片附件投递（官方三步流程）。
 *
 * ── 移植来源（逐字对齐，参考实现是 ground truth）
 *   抽图：internal/prompt/convert.go:64-158（ExtractMessageContent / parseImageURL）。
 *   取图与去重：internal/server/openai.go:723-770（uploadImages）。
 *   三步投递：internal/quick/client.go:650-930
 *     · ① UploadAttachment（client.go:652-716）
 *     · ② waitAttachmentDLP（client.go:741-807）
 *     · ③ deliverAttachmentToSession + parseDeliveredAttachmentPath（client.go:809-923）
 *
 * ── 为什么必须三步
 *   Quick 云端 agent 不能在对话帧里看图片字节：官方客户端先把图片上传到租户、
 *   等安全扫描（DLP）通过，再把附件「投递」进该 thread 的会话；对话帧里只带
 *   附件元数据（path / attachmentId / size / mimeType / contentSha256）。
 *   少做后两步，模型知道「有张图」但读不到内容。
 *
 * ── 本仓的有意添加（参考实现没有，任务书明确允许的两道保护上限）
 *   · MAX_IMAGE_BYTES：单张 data URI 解码后超过 10MB 直接拒绝（code = "image_too_large"）；
 *   · MAX_IMAGES：单条请求最多 32 张（超过抛 code = "too_many_images"，由 chat 层映射 413）。
 *   远程图片的 10MB 读取上限与参考实现一致（io.LimitReader(resp.Body, 10<<20)）。
 *
 * ── 出网通道
 *   fetchFn（上传 / 扫描 / 投递）默认 directFetch（生产等价于本仓「登录作用域 →
 *   上游作用域 → safe-fetch 校验」的通道，chat 层按 quota-service 的写法显式
 *   解析 loginFetchByRelayId 后传入）。
 *   fetchImage（取远程图片）默认 safeFetch：这是**本仓的 SSRF 防线**，禁止私网 /
 *   回环 / 元数据地址。聊天走 WS，附件走 HTTP，两者出口可能不同（中继只撑 HTTP）。
 */

import { createHash, randomUUID } from "node:crypto";
import { logWarn } from "./logbuf.js";
import { directFetch } from "../net/direct-fetch.js";
import { safeFetch } from "../net/safe-fetch.js";

/** 本仓保护上限：单张 data URI 解码后 ≤ 10MB（有意添加，见文件头）。 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** 本仓保护上限：单条请求最多 32 张（有意添加，见文件头）。 */
export const MAX_IMAGES = 32;

/** 远程图片取回超时（参考 openai.go 的 s.imgHTTP 15s）。 */
const IMAGE_FETCH_TIMEOUT_MS = 15_000;

/** 三步投递的响应读取上限（与 Go 的 LimitReader 逐字一致）。 */
const UPLOAD_RESPONSE_LIMIT = 1 << 20;
const DLP_RESPONSE_LIMIT = 256 << 10;
const DELIVERY_RESPONSE_LIMIT = 1 << 20;

/** DLP 轮询参数（client.go:751-799）。 */
const DLP_MAX_ATTEMPTS = 30;
const DLP_DEADLINE_MS = 15_000;
const DLP_FAST_INTERVAL_MS = 300;
const DLP_SLOW_INTERVAL_MS = 500;

/** 远程图片取回后按内容嗅探 mime 的支持集合（Go http.DetectContentType 的图像子集）。 */
const IMAGE_MAGIC = Object.freeze({
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  jpeg: Buffer.from([0xff, 0xd8, 0xff]),
  gif87: Buffer.from("GIF87a", "ascii"),
  gif89: Buffer.from("GIF89a", "ascii"),
  webp: Buffer.from("WEBP", "ascii"),
  bmp: Buffer.from([0x42, 0x4d]),
  tiffLE: Buffer.from([0x49, 0x49, 0x2a, 0x00]),
  tiffBE: Buffer.from([0x4d, 0x4d, 0x00, 0x2a]),
});

/* ══════════════════════════════════════════════════════════════
 * 抽图（convert.go:64-158）
 * ══════════════════════════════════════════════════════════════ */

/**
 * image_url / input_image 的值取法（convert.go:48-62 的 extractImageURLValue）。
 * 字符串 → trim；{url} 对象 → trim；否则回落到内容块自己的 url 字段（trim）。
 */
function extractImageURLValue(raw, fallbackUrl) {
  if (raw !== undefined && raw !== null) {
    if (typeof raw === "string") {
      const t = raw.trim();
      if (t !== "") return t;
    } else if (typeof raw === "object" && !Array.isArray(raw)) {
      const u = raw.url;
      if (typeof u === "string" && u.trim() !== "") return u.trim();
    }
  }
  return String(fallbackUrl == null ? "" : fallbackUrl).trim();
}

/**
 * 严格 base64 解码（对应 Go 的 StdEncoding → RawStdEncoding 两次尝试）。
 *
 * Go 的 DecodeString 先按标准字母表（要求 4 的倍数与正确填充），失败再用无填充
 * 变体。JS 的 Buffer.from(..., "base64") 会把垃圾字符静默丢掉，所以这里先用
 * 正则校验字符集（任务书口径：[A-Za-z0-9+/]，末尾至多两个 =），并补上长度 /
 * 填充位置校验，保证「非法 base64 被跳过」而不是被宽松解码成半张图。
 *
 * @param {string} text
 * @returns {Buffer|null} 非法返回 null
 */
function strictBase64Decode(text) {
  // Go 的 base64 DecodeString 会忽略 \r 与 \n（encoding/base64 文档），其余字符一律非法。
  const s = String(text).trim().replace(/[\r\n]/g, "");
  if (/[^A-Za-z0-9+/=]/.test(s)) return null;
  const m = /^([A-Za-z0-9+/]*)(=*)$/.exec(s);
  if (!m) return null;
  const core = m[1];
  const pad = m[2];
  if (pad.length > 2) return null;
  if (pad.length > 0) {
    // 标准字母表：总长必须是 4 的倍数，且填充数量与核心长度匹配
    if (s.length % 4 !== 0) return null;
    const rem = core.length % 4;
    if (pad.length === 1 && rem !== 3) return null;
    if (pad.length === 2 && rem !== 2) return null;
  } else if (core.length % 4 === 1) {
    // 无填充变体：长度 ≡ 1 (mod 4) 是非法编码
    return null;
  }
  return Buffer.from(s, "base64");
}

/**
 * 解析一个图片 URL（convert.go:112-157 的 parseImageURL，逐字）。
 *
 * 计数器**先自增**（解析失败也占号，因此文件名序号可能不连续）。
 *   · data: → 解出 mime 与严格 base64 字节，文件名 image-<序号>.<ext>；
 *   · http(s):// → 只记 URL，此刻不取；
 *   · 其它 → 跳过。
 *
 * @param {string} rawURL
 * @param {{value:number}} counter 可变计数器
 * @returns {{name:string, mimeType?:string, data?:Buffer, url?:string}|null}
 */
function parseImageURL(rawURL, counter) {
  counter.value += 1;
  const idx = counter.value;
  const raw = String(rawURL);
  if (raw.startsWith("data:")) {
    const comma = raw.indexOf(",");
    if (comma < 0) return null;
    const meta = raw.slice(5, comma);
    const dataPart = raw.slice(comma + 1);
    let mime = "image/png";
    const semi = meta.indexOf(";");
    if (semi > 0) {
      mime = meta.slice(0, semi);
    } else if (meta !== "" && !meta.includes("base64")) {
      mime = meta;
    }
    const decoded = strictBase64Decode(dataPart);
    if (!decoded) return null;
    if (decoded.length > MAX_IMAGE_BYTES) {
      const err = new Error(`单张图片解码后 ${decoded.length} 字节，超过 ${MAX_IMAGE_BYTES} 字节上限`);
      err.code = "image_too_large";
      throw err;
    }
    let ext = "png";
    switch (mime.toLowerCase()) {
      case "image/jpeg":
      case "image/jpg":
        ext = "jpg";
        break;
      case "image/webp":
        ext = "webp";
        break;
      case "image/gif":
        ext = "gif";
        break;
      default:
        break;
    }
    return { name: `image-${idx}.${ext}`, mimeType: mime, data: decoded };
  }
  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    return { name: `image-${idx}.png`, url: raw };
  }
  return null;
}

/**
 * 从 OpenAI messages 里收集全部图片（convert.go:64-110，含历史消息，按出现顺序）。
 *
 * 文本拼接口径不在这里改：convertMessages 仍按原来的 extractMessageContent 走，
 * 本函数只负责图片（任务 B 要求「在 convertMessages 之外单独收集」）。
 *
 * @param {Array} messages
 * @returns {{images:Array<{name:string, mimeType?:string, data?:Buffer, url?:string}>,
 *           counter:number}} counter = parseImageURL 的最终计数
 */
export function collectQuickImages(messages) {
  const counter = { value: 0 };
  const images = [];
  const push = (img) => {
    images.push(img);
    if (images.length > MAX_IMAGES) {
      const err = new Error(`单条请求最多允许 ${MAX_IMAGES} 张图片（实际 ${images.length} 张）`);
      err.code = "too_many_images";
      throw err;
    }
  };

  if (!Array.isArray(messages)) return { images, counter: counter.value };
  for (const msg of messages) {
    const content = msg?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const type = String(part.type || "");
      switch (type) {
        case "image_url":
        case "input_image": {
          const u = extractImageURLValue(part.image_url, part.url);
          if (u === "") break;
          const img = parseImageURL(u, counter);
          if (img) push(img);
          break;
        }
        case "image": {
          const source = part.source;
          if (!source || typeof source !== "object") break;
          const sourceType = String(source.type ?? "");
          if (sourceType.toLowerCase() === "base64" && source.data != null && source.data !== "") {
            const mediaType = String(source.media_type ?? "").trim() || "image/png";
            const img = parseImageURL(`data:${mediaType};base64,${source.data}`, counter);
            if (img) push(img);
          } else {
            const u = String(source.url ?? "").trim();
            if (u !== "") {
              const img = parseImageURL(u, counter);
              if (img) push(img);
            }
          }
          break;
        }
        default:
          break;
      }
    }
  }
  return { images, counter: counter.value };
}

/* ══════════════════════════════════════════════════════════════
 * 通用工具
 * ══════════════════════════════════════════════════════════════ */

function tenantBase(tenantUrl) {
  const tenant = String(tenantUrl || "").trim().replace(/\/+$/, "");
  if (!tenant) throw new Error("该 Amazon Quick 账号缺少 tenant_url（meta.tenantUrl）");
  return tenant;
}

function authError(status, body) {
  const err = new Error(`quick auth error (${status}): ${body}`);
  err.code = "credential_invalid";
  err.status = status;
  err.authRejected = true;
  return err;
}

function canceledError() {
  const err = new Error("请求已取消");
  err.code = "context_canceled";
  return err;
}

/** Go 的 truncate(s, max)：超过上限时截断并追加 "..."（按字节计）。 */
function truncateBytes(value, max) {
  const s = String(value == null ? "" : value);
  if (Buffer.byteLength(s, "utf8") <= max) return s;
  const cut = Buffer.from(s, "utf8").subarray(0, max).toString("utf8");
  return `${cut}...`;
}

/** Go 的 strField（staging.go:502-522）：按给定键顺序取第一个非空字符串，嵌套对象取 message/error/detail/reason。 */
function strField(obj, ...keys) {
  if (!obj || typeof obj !== "object") return "";
  for (const key of keys) {
    const v = obj[key];
    if (v === undefined || v === null) continue;
    if (typeof v === "string") {
      const t = v.trim();
      if (t !== "") return t;
    } else if (typeof v === "object" && !Array.isArray(v)) {
      const inner = strField(v, "message", "error", "detail", "reason");
      if (inner !== "") return inner;
    }
  }
  return "";
}

/** Go 的 toInt（client.go:589-605）：只认 JSON 数字（float64/int64/int/json.Number），
 *  字符串等其它类型一律 0（Go 的 json.Unmarshal 到 map[string]any 只会产出数字）。 */
function toInt(value) {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0;
}

/** Go 的 url.PathEscape（encodePathSegment 模式）：只保留 `A-Za-z0-9-_.~` 与
 *  `$&+:=@`，其余（含 `/ ; , ?`）按 UTF-8 字节百分号编码。threadId 是 UUID 时等价原样。 */
function goPathEscape(value) {
  let out = "";
  for (const ch of String(value)) {
    const cp = ch.codePointAt(0);
    const alnum = (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a);
    if (alnum || ch === "-" || ch === "_" || ch === "." || ch === "~") {
      out += ch;
      continue;
    }
    if (ch === "$" || ch === "&" || ch === "+" || ch === ":" || ch === "=" || ch === "@") {
      out += ch;
      continue;
    }
    for (const b of Buffer.from(ch, "utf8")) {
      out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

/**
 * 结合多个 AbortSignal（客户端取消 + 取图 15s 超时）。
 * @returns {{signal:AbortSignal|null, dispose:()=>void}} 用完必须 dispose（移除监听）
 */
function combineSignals(...signals) {
  const list = signals.filter(Boolean);
  if (list.length === 0) return { signal: null, dispose: () => {} };
  if (list.length === 1) return { signal: list[0], dispose: () => {} };
  if (typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any(list), dispose: () => {} };
  }
  // 旧 Node（无 AbortSignal.any）：手工组合，dispose 时摘掉监听器
  const controller = new AbortController();
  const onAbort = () => controller.abort(list.find((s) => s.aborted)?.reason);
  const targets = [];
  for (const s of list) {
    if (s.aborted) {
      onAbort();
      break;
    }
    s.addEventListener("abort", onAbort, { once: true });
    targets.push(s);
  }
  return {
    signal: controller.signal,
    dispose: () => {
      for (const s of targets) s.removeEventListener("abort", onAbort);
    },
  };
}

/** 读取响应体，最多 maxBytes（对应 Go 的 io.LimitReader + io.ReadAll）。 */
async function readLimitedBytes(res, maxBytes) {
  const body = res?.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks = [];
    let size = 0;
    let truncated = false;
    while (size < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      const take = Math.min(buf.length, maxBytes - size);
      if (take > 0) {
        chunks.push(buf.subarray(0, take));
        size += take;
      }
      if (take < buf.length) {
        truncated = true;
        break;
      }
    }
    if (truncated || size >= maxBytes) {
      try { await reader.cancel(); } catch { /* 已经结束 */ }
    }
    return Buffer.concat(chunks, size);
  }
  if (typeof res?.arrayBuffer === "function") {
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.subarray(0, Math.min(buf.length, maxBytes));
  }
  if (typeof res?.text === "function") {
    const buf = Buffer.from(await res.text(), "utf8");
    return buf.subarray(0, Math.min(buf.length, maxBytes));
  }
  throw new Error("上游响应没有可读取的 body");
}

async function readLimitedText(res, maxBytes) {
  return (await readLimitedBytes(res, maxBytes)).toString("utf8");
}

function traceHeaders(accessToken, extra = {}) {
  return {
    Authorization: `Bearer ${accessToken}`,
    "x-amzn-qs-internal-trace-id": randomUUID(),
    ...extra,
  };
}

/** 远程图片的 mime 嗅探（Go http.DetectContentType 的图像子集）。 */
function sniffImageMime(data) {
  if (data.length >= 8 && data.subarray(0, 8).equals(IMAGE_MAGIC.png)) return "image/png";
  if (data.length >= 3 && data.subarray(0, 3).equals(IMAGE_MAGIC.jpeg)) return "image/jpeg";
  if (data.length >= 6 && (data.subarray(0, 6).equals(IMAGE_MAGIC.gif87) || data.subarray(0, 6).equals(IMAGE_MAGIC.gif89))) {
    return "image/gif";
  }
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).equals(IMAGE_MAGIC.webp)) {
    return "image/webp";
  }
  if (data.length >= 2 && data.subarray(0, 2).equals(IMAGE_MAGIC.bmp)) return "image/bmp";
  if (data.length >= 4 && (data.subarray(0, 4).equals(IMAGE_MAGIC.tiffLE) || data.subarray(0, 4).equals(IMAGE_MAGIC.tiffBE))) {
    return "image/tiff";
  }
  return "application/octet-stream";
}

/** 默认 sleep（可被 signal 取消）。 */
function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(canceledError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(canceledError());
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

/* ══════════════════════════════════════════════════════════════
 * 三步投递
 * ══════════════════════════════════════════════════════════════ */

/**
 * ① 上传原始字节（client.go:652-716 的 UploadAttachment，逐字）。
 *
 * POST {tenant}/integration/quick-work/upload-attachment?contentLength=..&contentType=..&name=..
 * 头：Content-Type: application/octet-stream / Authorization: Bearer / trace-id（每次新 uuid）。
 *
 * @param {object} p
 * @param {string} p.tenantUrl
 * @param {string} p.accessToken
 * @param {string} p.name
 * @param {string} [p.mimeType]
 * @param {Buffer} p.data
 * @param {Function} [p.fetchFn]
 * @param {AbortSignal} [p.signal]
 * @returns {Promise<{type:string, name:string, size:number, mimeType:string,
 *                     attachmentId:string, contentSha256:string}>}
 */
export async function uploadQuickImage({
  tenantUrl, accessToken, name, mimeType, data, fetchFn = directFetch, signal = null,
}) {
  const tenant = tenantBase(tenantUrl);
  const fileName = name || "image.png";
  const mime = mimeType || "application/octet-stream";
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
  const shaHex = createHash("sha256").update(bytes).digest("hex");

  const query = new URLSearchParams();
  // 顺序照 Go url.Values.Encode()：键按字母序（contentLength → contentType → name）
  query.set("contentLength", String(bytes.length));
  query.set("contentType", mime);
  query.set("name", fileName);
  const endpoint = `${tenant}/integration/quick-work/upload-attachment?${query.toString()}`;

  const res = await fetchFn(endpoint, {
    method: "POST",
    headers: traceHeaders(accessToken, { "Content-Type": "application/octet-stream" }),
    body: bytes,
    signal,
  });
  const raw = await readLimitedText(res, UPLOAD_RESPONSE_LIMIT);
  const status = Number(res.status);
  if (status === 401 || status === 403) throw authError(status, raw);
  if (status < 200 || status >= 300) {
    throw new Error(`upload-attachment failed (${status}): ${truncateBytes(raw, 300)}`);
  }
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  const attachmentId = typeof parsed?.attachmentId === "string" ? parsed.attachmentId : "";
  if (!attachmentId) {
    throw new Error(`upload-attachment returned no attachmentId: ${truncateBytes(raw, 200)}`);
  }
  return {
    type: mime.toLowerCase().startsWith("image/") ? "image" : "file",
    name: fileName,
    size: bytes.length,
    mimeType: mime,
    attachmentId,
    contentSha256: shaHex,
  };
}

/**
 * ② 等安全扫描（client.go:741-807 的 waitAttachmentDLP，逐字）。
 *
 * GET {tenant}/integration/quick-work/attachment-dlp-status?attachmentId=..
 * 最多 30 次、总期限 15 秒；间隔按 Go 的 `attempt >= 4 → 500ms`（前 4 次 300ms ——
 * 任务书正文写的「前 5 次 300ms」与 client.go:796-799 差一位，以 Go 为准）。
 * 放行条件：dlpJobStatus ∈ {COMPLETED, SKIPPED, NOT_APPLICABLE} 且
 * policyAction ∈ {空, ALLOW, WARN}。
 *
 * @param {object} p
 * @param {string} p.tenantUrl
 * @param {string} p.accessToken
 * @param {string} p.attachmentId
 * @param {Function} [p.fetchFn]
 * @param {(ms:number, signal?:AbortSignal)=>Promise<void>} [p.sleep]
 * @param {()=>number} [p.now]
 * @param {AbortSignal} [p.signal]
 * @returns {Promise<void>}
 */
export async function waitQuickAttachmentDlp({
  tenantUrl, accessToken, attachmentId, fetchFn = directFetch,
  sleep = defaultSleep, now = Date.now, signal = null,
}) {
  const tenant = tenantBase(tenantUrl);
  if (!attachmentId) throw new Error("attachment-dlp-status 缺 attachmentId");
  const query = new URLSearchParams({ attachmentId });
  const endpoint = `${tenant}/integration/quick-work/attachment-dlp-status?${query.toString()}`;
  const deadline = now() + DLP_DEADLINE_MS;

  for (let attempt = 0; attempt < DLP_MAX_ATTEMPTS; attempt += 1) {
    if (signal?.aborted) throw canceledError();
    const res = await fetchFn(endpoint, {
      method: "GET",
      headers: traceHeaders(accessToken),
      signal,
    });
    const raw = await readLimitedText(res, DLP_RESPONSE_LIMIT);
    const status = Number(res.status);
    if (status === 401 || status === 403) throw authError(status, raw);
    if (status < 200 || status >= 300) {
      throw new Error(`attachment-dlp-status failed (${status}): ${truncateBytes(raw, 240)}`);
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch (err) {
      throw new Error(`attachment-dlp-status invalid JSON: ${err?.message || err}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`attachment-dlp-status invalid JSON: 响应不是 JSON 对象`);
    }
    const jobStatus = strField(parsed, "dlpJobStatus", "DlpJobStatus").toUpperCase();
    const action = strField(parsed, "policyAction", "PolicyAction").toUpperCase();
    if (jobStatus === "COMPLETED" || jobStatus === "SKIPPED" || jobStatus === "NOT_APPLICABLE") {
      if (action === "" || action === "ALLOW" || action === "WARN") return;
      const policyMsg = strField(parsed, "dlpPolicyMessage", "policyMessage")
        || `attachment blocked by AWS Quick DLP policy (${action})`;
      throw new Error(policyMsg);
    }
    if (jobStatus === "FAILED" || jobStatus === "ERROR") {
      throw new Error(`attachment DLP scan failed (${jobStatus})`);
    }
    if (now() > deadline) throw new Error("attachment DLP scan timed out");
    const delay = attempt >= 4 ? DLP_SLOW_INTERVAL_MS : DLP_FAST_INTERVAL_MS;
    await sleep(delay, signal);
    if (signal?.aborted) throw canceledError();
  }
  throw new Error("attachment DLP scan did not complete");
}

/**
 * ③ 把附件投递进会话（client.go:809-874 的 deliverAttachmentToSession，逐字）。
 *
 * POST {tenant}/integration/quick-work/qbs-event，信封照 client.go:810-824。
 * 网络错误 / 5xx 只重试一次（最多 2 次）；401 / 403 立即抛鉴权错误。
 *
 * @param {object} p
 * @param {string} p.tenantUrl
 * @param {string} p.accessToken
 * @param {string} p.surfaceType
 * @param {string} p.threadId
 * @param {string} p.attachmentId
 * @param {Function} [p.fetchFn]
 * @param {AbortSignal} [p.signal]
 * @returns {Promise<string>} 服务端路径（files/upload/...）
 */
export async function deliverQuickAttachment({
  tenantUrl, accessToken, surfaceType, threadId, attachmentId, fetchFn = directFetch, signal = null,
}) {
  const tenant = tenantBase(tenantUrl);
  const envelope = {
    eventType: "invokeAgent",
    eventBody: {
      invokeAgent: {
        path: `files/upload/${goPathEscape(threadId)}`,
        queryParams: { _method: "POST", surfaceType },
        body: { attachmentId },
      },
    },
  };
  const rawBody = JSON.stringify(envelope);
  let lastErr = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal?.aborted) throw canceledError();
    let res;
    try {
      res = await fetchFn(`${tenant}/integration/quick-work/qbs-event`, {
        method: "POST",
        headers: traceHeaders(accessToken, { "Content-Type": "application/json" }),
        body: rawBody,
        signal,
      });
    } catch (err) {
      lastErr = err;
      continue;
    }
    let raw;
    try {
      raw = await readLimitedText(res, DELIVERY_RESPONSE_LIMIT);
    } catch (err) {
      lastErr = err;
      continue;
    }
    const status = Number(res.status);
    if (status === 401 || status === 403) throw authError(status, raw);
    if (status >= 500 && attempt === 0) {
      lastErr = new Error(`files/upload failed (${status}): ${truncateBytes(raw, 240)}`);
      continue;
    }
    if (status < 200 || status >= 300) {
      throw new Error(`files/upload failed (${status}): ${truncateBytes(raw, 240)}`);
    }
    return parseDeliveredAttachmentPath(raw);
  }
  if (lastErr) throw lastErr;
  throw new Error("files/upload delivery failed");
}

/**
 * 解服务端投递响应里的路径（client.go:876-923 的 parseDeliveredAttachmentPath，逐字）。
 *
 * 分支：
 *   errorMessage 非空 → files/upload rejected: <msg>
 *   eventResponse.invokeAgentResponse（字符串再 JSON 解一层）
 *   对象 type === "api_response" 且 status >= 400 → files/upload api_response error (...)
 *   object body 是字符串 → 再解一层
 *   path / files[0].path → 返回
 *   error / message 非空 → files/upload error: <msg>
 *   都没有 → files/upload did not return a path: <正文前 240 字>
 *
 * @param {Buffer|string} raw
 * @returns {string}
 */
export function parseDeliveredAttachmentPath(raw) {
  let outer;
  try {
    outer = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw));
  } catch (err) {
    throw new Error(`files/upload invalid JSON: ${err?.message || err}`);
  }
  if (!outer || typeof outer !== "object" || Array.isArray(outer)) {
    throw new Error(`files/upload invalid JSON: 响应不是 JSON 对象`);
  }
  const em = strField(outer, "errorMessage");
  if (em !== "") throw new Error(`files/upload rejected: ${em}`);

  let inner = outer;
  const er = outer.eventResponse;
  if (er && typeof er === "object" && !Array.isArray(er)
    && Object.prototype.hasOwnProperty.call(er, "invokeAgentResponse")
    && er.invokeAgentResponse !== null && er.invokeAgentResponse !== undefined) {
    inner = er.invokeAgentResponse;
  }
  if (typeof inner === "string") {
    try {
      const parsed = JSON.parse(inner);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) inner = parsed;
    } catch { /* 保持字符串：后面按没有 path 处理 */ }
  }
  if (inner && typeof inner === "object" && !Array.isArray(inner)) {
    if (inner.type === "api_response") {
      const st = toInt(inner.status);
      if (st >= 400) {
        throw new Error(`files/upload api_response error (${st}): ${truncateBytes(strField(inner, "body", "error", "message"), 240)}`);
      }
      if (typeof inner.body === "string") {
        try {
          const parsed = JSON.parse(inner.body);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) inner = parsed;
        } catch { /* 保持原对象 */ }
      }
    }
    const p = strField(inner, "path");
    if (p !== "") return p;
    if (Array.isArray(inner.files) && inner.files.length > 0) {
      const f0 = inner.files[0];
      if (f0 && typeof f0 === "object" && !Array.isArray(f0)) {
        const fp = strField(f0, "path");
        if (fp !== "") return fp;
      }
    }
    const errStr = strField(inner, "error", "message");
    if (errStr !== "") throw new Error(`files/upload error: ${errStr}`);
  }
  const rawText = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
  throw new Error(`files/upload did not return a path: ${truncateBytes(rawText, 240)}`);
}

/* ══════════════════════════════════════════════════════════════
 * 取图 + 去重 + 逐张投递（openai.go:723-770 的 uploadImages）
 * ══════════════════════════════════════════════════════════════ */

/**
 * 把抽出来的图片逐张上传并投递，返回可放进对话帧的 attachments。
 *
 * 失败口径（照参考实现）：
 *   · 鉴权错误（401 / 403）**立即抛出**（chat 层映射 401，上游强刷后重试一次）；
 *   · 取图失败 / 非 2xx / 空内容 / 上传扫描投递的其它错误 → 只告警、带着已成功
 *     的附件继续（全部失败时模型在看不到图的情况下照常作答，这是参考实现的有意取舍）；
 *     每次失败都 logWarn 一条，说明哪张图为什么没传上去。
 *   · 客户端取消（signal）→ 抛 code = "context_canceled"（等待循环里生效）。
 *
 * @param {object} p
 * @param {string} p.tenantUrl
 * @param {string} p.accessToken
 * @param {string} p.surfaceType
 * @param {string} p.threadId
 * @param {Array<{name:string,mimeType?:string,data?:Buffer,url?:string}>} p.images
 * @param {Function} [p.fetchFn] 上传 / 扫描 / 投递通道（chat 层传登录作用域通道）
 * @param {Function} [p.fetchImage] 远程图片通道（默认 safeFetch，本仓 SSRF 防线）
 * @param {(ms:number, signal?:AbortSignal)=>Promise<void>} [p.sleep]
 * @param {()=>number} [p.now]
 * @param {AbortSignal} [p.signal]
 * @returns {Promise<Array<object>>} Attachment[]
 */
export async function uploadQuickImages({
  tenantUrl, accessToken, surfaceType, threadId, images,
  fetchFn = directFetch,
  fetchImage = (url, init) => safeFetch(url, init),
  sleep = defaultSleep,
  now = Date.now,
  signal = null,
}) {
  const tenant = tenantBase(tenantUrl);
  const list = Array.isArray(images) ? images : [];
  if (list.length === 0) return [];
  if (!String(threadId || "").trim()) throw new Error("上传附件需要先确定 threadId");
  const out = [];
  const seenSha = new Set();

  const warn = (img, reason) => {
    logWarn("amazonquick", `附件 ${img?.name || "-"} 未上传：${reason}`);
  };

  for (const img of list) {
    if (signal?.aborted) throw canceledError();
    let data = Buffer.isBuffer(img?.data) ? img.data : null;
    let mimeType = String(img?.mimeType || "").trim();
    // 参考 openai.go:733：有 URL 且没有数据 → GET 取回。
    if ((data === null || data.length === 0) && String(img?.url || "") !== "") {
      const combined = combineSignals(signal, AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS));
      try {
        let res;
        try {
          res = await fetchImage(img.url, {
            method: "GET",
            signal: combined.signal,
          });
        } catch (err) {
          warn(img, `取图失败：${err?.message || err}`);
          continue;
        }
        const status = Number(res?.status);
        if (status < 200 || status >= 300) {
          warn(img, `取图失败：HTTP ${status}`);
          continue;
        }
        try {
          data = await readLimitedBytes(res, MAX_IMAGE_BYTES);
        } catch (err) {
          warn(img, `取图失败：${err?.message || err}`);
          continue;
        }
        if (data.length === 0) {
          warn(img, "取图失败：响应为空");
          continue;
        }
        if (mimeType === "") {
          const headerMime = typeof res?.headers?.get === "function" ? res.headers.get("content-type") : null;
          mimeType = String(headerMime ?? "").trim();
        }
        if (mimeType === "") mimeType = sniffImageMime(data);
      } finally {
        combined.dispose();
      }
    }
    if (data === null || data.length === 0) {
      warn(img, "图片内容为空");
      continue;
    }
    const shaHex = createHash("sha256").update(data).digest("hex");
    if (seenSha.has(shaHex)) continue;
    seenSha.add(shaHex);

    try {
      const att = await uploadQuickImage({
        tenantUrl: tenant,
        accessToken,
        name: img.name,
        mimeType,
        data,
        fetchFn,
        signal,
      });
      await waitQuickAttachmentDlp({
        tenantUrl: tenant,
        accessToken,
        attachmentId: att.attachmentId,
        fetchFn,
        sleep,
        now,
        signal,
      });
      const path = await deliverQuickAttachment({
        tenantUrl: tenant,
        accessToken,
        surfaceType,
        threadId,
        attachmentId: att.attachmentId,
        fetchFn,
        signal,
      });
      att.path = path;
      out.push({
        type: att.type,
        name: att.name,
        size: att.size,
        mimeType: att.mimeType,
        path: att.path,
        attachmentId: att.attachmentId,
        contentSha256: att.contentSha256,
      });
    } catch (err) {
      if (err?.code === "credential_invalid" || err?.code === "context_canceled") throw err;
      warn(img, err?.message || String(err));
    }
  }
  return out;
}
