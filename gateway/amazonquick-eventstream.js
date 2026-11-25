/**
 * Amazon Quick（AWS AIDP / SNCS）EventStream 二进制编解码。
 *
 * ── 移植来源
 *   参考实现 quick2api internal/quick/eventstream.go（逐字移植；本文件每个函数
 *   头注释都标了对应行号）。
 *
 * ── 两层封装
 *   ① 外层：AWS EventStream 二进制消息
 *        [totalLen u32][headersLen u32][preludeCrc u32][headers][payload][messageCrc u32]
 *      headers 是「名字 + 类型字节 + 长度 + 值」的紧凑序列，":message-type" 为
 *      error/exception 时带上 ":error-code" / ":exception-type" / ":error-message"。
 *   ② 应用层：JSON 信封
 *        出站 {"eventType":"rawInputEvent","payload":{"payload":"<base64(inner JSON)>"}}
 *        入站 {"payload":"<base64(inner JSON)>"}（外层 `:event-type` 必须是
 *        `rawOutputEvent`，否则视为保活帧丢弃）。
 *
 * ── 为什么自带 CRC32（不用 zlib.crc32）
 *   `zlib.crc32` 是 Node 22.2 才加的 API，而 package.json 声明 engines.node >= 18、
 *   生产机是 Node 20 —— 用了就是「本地能跑、生产启动即 TypeError」。
 *   这里用标准 IEEE 多项式 0xEDB88320 的查表实现（与 Go hash/crc32.ChecksumIEEE
 *   逐位等价，单元测试用 "123456789" → 0xCBF43926 钉住）。
 *
 * ── 一个 WS 二进制帧里可能有多条消息
 *   解码器按字节流工作：一帧里有多条就全部取出，跨帧断开的消息留缓冲区等后续
 *   字节（参考实现 eventstream.go:87-140 的 EventStreamDecoder）。
 */

const HV_BOOL_TRUE = 0;
const HV_BOOL_FALSE = 1;
const HV_BYTE = 2;
const HV_SHORT = 3;
const HV_INT = 4;
const HV_LONG = 5;
const HV_BYTES = 6;
const HV_STRING = 7;
const HV_TIMESTAMP = 8;
const HV_UUID = 9;

/** 单条 EventStream 消息上限（参考 eventstream.go:24）。 */
export const MAX_EVENT_STREAM_MESSAGE_SIZE = 16 * 1024 * 1024;

/** CRC32 查表（IEEE 多项式 0xEDB88320，与 zlib/Go ChecksumIEEE 同值）。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/**
 * IEEE CRC32（参考 eventstream.go:106/115/300 用的 crc32.ChecksumIEEE）。
 * @param {Buffer|Uint8Array} buf
 * @returns {number} 无符号 32 位
 */
export function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 编码一条 AWS EventStream 消息（参考 eventstream.go:284-305）。
 *
 * 参考实现的入参是 map[string]string，**只能编码字符串头**（类型字节固定 7）；
 * 这里保持一致：值一律按字符串编码（非字符串请调用方自己转）。
 *
 * @param {Record<string,string>|Map<string,string>} headers
 * @param {Buffer|Uint8Array|string} payload
 * @returns {Buffer}
 */
export function encodeEventStreamMessage(headers, payload = Buffer.alloc(0)) {
  const entries = headers instanceof Map ? [...headers.entries()] : Object.entries(headers || {});
  const parts = [];
  for (const [name, value] of entries) {
    const nameBuf = Buffer.from(String(name), "utf8");
    const valueBuf = Buffer.from(String(value), "utf8");
    if (nameBuf.length > 0xff) throw new Error(`EventStream 头名超过 255 字节：${name}`);
    if (valueBuf.length > 0xffff) throw new Error(`EventStream 头值超过 65535 字节：${name}`);
    const head = Buffer.alloc(1 + nameBuf.length + 1 + 2);
    head.writeUInt8(nameBuf.length, 0);
    nameBuf.copy(head, 1);
    head.writeUInt8(HV_STRING, 1 + nameBuf.length);
    head.writeUInt16BE(valueBuf.length, 2 + nameBuf.length);
    parts.push(head, valueBuf);
  }
  const headerBytes = Buffer.concat(parts);
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || "");
  const totalLen = 12 + headerBytes.length + body.length + 4;
  const msg = Buffer.alloc(totalLen);
  msg.writeUInt32BE(totalLen, 0);
  msg.writeUInt32BE(headerBytes.length, 4);
  msg.writeUInt32BE(crc32(msg.subarray(0, 8)), 8);
  headerBytes.copy(msg, 12);
  body.copy(msg, 12 + headerBytes.length);
  msg.writeUInt32BE(crc32(msg.subarray(0, totalLen - 4)), totalLen - 4);
  return msg;
}

/**
 * 解析 EventStream headers（参考 eventstream.go:142-225，逐字照抄其边界判定）。
 *
 * ★ 参考实现里 `if j+nl >= n { break }` 是它自己的边界写法（把「名字正好顶到
 *   末尾」也算截断），这里不「顺手修正」—— 解码结果必须与参考实现一致。
 *
 * @returns {Record<string, string|number|boolean|Buffer>}
 */
export function parseEventStreamHeaders(b) {
  const hdrs = {};
  let j = 0;
  const n = b.length;
  while (j < n) {
    const nl = b[j];
    j += 1;
    if (j + nl >= n) break;
    const name = b.subarray(j, j + nl).toString("utf8");
    j += nl;
    if (j >= n) break;
    const vt = b[j];
    j += 1;
    switch (vt) {
      case HV_BOOL_TRUE:
        hdrs[name] = true;
        break;
      case HV_BOOL_FALSE:
        hdrs[name] = false;
        break;
      case HV_BYTE:
        if (j + 1 > n) return hdrs;
        hdrs[name] = b[j];
        j += 1;
        break;
      case HV_SHORT:
        if (j + 2 > n) return hdrs;
        hdrs[name] = b.readUInt16BE(j);
        j += 2;
        break;
      case HV_INT:
        if (j + 4 > n) return hdrs;
        hdrs[name] = b.readUInt32BE(j);
        j += 4;
        break;
      case HV_LONG:
      case HV_TIMESTAMP:
        if (j + 8 > n) return hdrs;
        // Go 侧是 uint64；时间戳/长度都在安全整数范围内，按 Number 读出
        hdrs[name] = Number(b.readBigUInt64BE(j));
        j += 8;
        break;
      case HV_BYTES: {
        if (j + 2 > n) return hdrs;
        const bl = b.readUInt16BE(j);
        j += 2;
        if (j + bl > n) return hdrs;
        hdrs[name] = Buffer.from(b.subarray(j, j + bl));
        j += bl;
        break;
      }
      case HV_STRING: {
        if (j + 2 > n) return hdrs;
        const vl = b.readUInt16BE(j);
        j += 2;
        if (j + vl > n) return hdrs;
        hdrs[name] = b.subarray(j, j + vl).toString("utf8");
        j += vl;
        break;
      }
      case HV_UUID:
        if (j + 16 > n) return hdrs;
        hdrs[name] = Buffer.from(b.subarray(j, j + 16));
        j += 16;
        break;
      default:
        return hdrs;
    }
  }
  return hdrs;
}

/** 读字符串头；非字符串一律当空（参考 eventstream.go:227-234）。 */
export function headerString(headers, key) {
  const v = headers?.[key];
  return typeof v === "string" ? v : "";
}

/**
 * 字节流解码器：feed 进来的分片可能含 0 条、1 条或多条消息（参考 eventstream.go:81-140）。
 */
export class EventStreamDecoder {
  constructor() {
    this.buf = Buffer.alloc(0);
  }

  /**
   * @param {Buffer|Uint8Array} chunk
   * @returns {Array<{headers: Record<string, any>, payload: Buffer}>}
   */
  feed(chunk) {
    if (chunk && chunk.length > 0) {
      this.buf = Buffer.concat([this.buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    }
    const out = [];
    const n = this.buf.length;
    let pos = 0;
    while (pos + 16 <= n) {
      const totalLen = this.buf.readUInt32BE(pos);
      if (totalLen < 16 || totalLen > MAX_EVENT_STREAM_MESSAGE_SIZE) {
        // 长度头本身不可信：逐字节前移重新找同步点（参考实现同款）
        pos += 1;
        continue;
      }
      if (pos + totalLen > n) break;
      const headersLen = this.buf.readUInt32BE(pos + 4);
      const preludeCRC = this.buf.readUInt32BE(pos + 8);
      if (crc32(this.buf.subarray(pos, pos + 8)) !== preludeCRC) {
        pos += 1;
        continue;
      }
      if (12 + headersLen + 4 > totalLen) {
        pos += 1;
        continue;
      }
      const msgCRC = this.buf.readUInt32BE(pos + totalLen - 4);
      if (crc32(this.buf.subarray(pos, pos + totalLen - 4)) !== msgCRC) {
        pos += totalLen;
        continue;
      }
      const headers = parseEventStreamHeaders(this.buf.subarray(pos + 12, pos + 12 + headersLen));
      const payload = Buffer.from(this.buf.subarray(pos + 12 + headersLen, pos + totalLen - 4));
      out.push({ headers, payload });
      pos += totalLen;
    }
    if (pos > 0) {
      this.buf = pos < n ? Buffer.from(this.buf.subarray(pos)) : Buffer.alloc(0);
    }
    return out;
  }
}

/**
 * 严格 base64（StdEncoding）判定：Go 的 DecodeString 拒绝非法字符与坏填充，
 * Node 的 Buffer.from(…, "base64") 则是「跳过非法字符」的宽松实现，直接用会把
 * 参考实现里「解不开就忽略这一帧」变成「解出半截垃圾」。所以先按字母表+长度校验。
 */
function decodeBase64Strict(text) {
  if (typeof text !== "string" || text.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  return Buffer.from(text, "base64");
}

/**
 * 解一条 EventStream 消息为应用层帧（参考 eventstream.go:236-282）。
 *
 * @returns {{isError:boolean, errorCode:string, errorMsg:string, rawJson:Buffer|null}|null}
 *   null = 保活帧 / 非 rawOutputEvent / 内层 base64 解不开 —— 都应忽略。
 */
export function decodeAIDPEvent(msg) {
  const mt = headerString(msg?.headers, ":message-type");
  if (mt === "error" || mt === "exception") {
    let code = headerString(msg.headers, ":error-code");
    if (!code) code = headerString(msg.headers, ":exception-type");
    if (!code) code = mt;
    let emsg = headerString(msg.headers, ":error-message");
    if (!emsg && msg.payload?.length > 0) {
      try {
        const m = JSON.parse(msg.payload.toString("utf8"));
        if (m && typeof m === "object") {
          if (typeof m.message === "string" && m.message) emsg = m.message;
          else if (typeof m.Message === "string" && m.Message) emsg = m.Message;
        }
      } catch {
        // 不是 JSON：下面回落到原始字节
      }
      if (!emsg) emsg = msg.payload.toString("utf8");
    }
    return { isError: true, errorCode: code, errorMsg: emsg, rawJson: null };
  }
  if (headerString(msg.headers, ":event-type") !== "rawOutputEvent" || !msg.payload?.length) {
    return null;
  }
  let outer;
  try {
    outer = JSON.parse(msg.payload.toString("utf8"));
  } catch {
    return null;
  }
  if (!outer || typeof outer.payload !== "string" || !outer.payload) return null;
  const decoded = decodeBase64Strict(outer.payload);
  if (!decoded) return null;
  return { isError: false, errorCode: "", errorMsg: "", rawJson: decoded };
}

/**
 * 序列化内层 Quick JSON（参考 eventstream.go:54-64）。
 *
 * Go 侧显式 SetEscapeHTML(false)，避免 `<` `>` `&` 被转成 \u003c 等、把 XML/HTML
 * 代码块撑大 6 倍。JS 的 JSON.stringify 本来就不转义这三个字符，且不追加换行
 * （Go 侧要 TrimSuffix 掉 Encoder 的 "\n"）—— 两边字节形态一致。
 */
export function marshalAIDPInner(inner) {
  return Buffer.from(JSON.stringify(inner), "utf8");
}

/**
 * 把内层帧包成 rawInputEvent 信封（参考 eventstream.go:66-79）。
 * @returns {Buffer} 外层 JSON 字节（直接作为 WS 二进制帧 payload 发送）
 */
export function encodeAIDPFrame(inner) {
  const innerBytes = marshalAIDPInner(inner);
  const envelope = {
    eventType: "rawInputEvent",
    payload: { payload: innerBytes.toString("base64") },
  };
  return Buffer.from(JSON.stringify(envelope), "utf8");
}

/** 错误帧的展示文案（参考 eventstream.go:307-312）。 */
export function frameErrorString(frame) {
  if (!frame?.errorMsg) return `[${frame?.errorCode || ""}]`;
  return `[${frame.errorCode}] ${frame.errorMsg}`;
}
