/**
 * Noise 通道内层 protobuf 编解码（零依赖）。
 *
 * ── schema 来源 ──────────────────────────────────────────────
 * 从 muse.ai 前端 bundle 里内嵌的 FileDescriptorProto 解出来的，不是猜的：
 *   _muse/3aa1ubc3zj58w.js  → noise_envelope.proto  (package hatch.noise)
 *                           → noise_transport.proto (package ingress_rev_proxy)
 * 解码结果见 `_muse/proto/schema_final.txt`。
 *
 * noise_envelope.proto
 *   message ServiceRequest  { ServiceType service = 1; bytes payload = 2; }
 *   message ServiceResponse { bytes payload = 1; }
 *   message ServiceFrame    { int64 stream_id = 1;
 *                             oneof kind {
 *                               ApplicationRequest  request    = 2;
 *                               ApplicationResponse response   = 3;
 *                               BodyChunk           body_chunk = 4;
 *                               Reset               reset      = 5; } }
 *   message Header          { string key = 1; string value = 2; }
 *   message ApplicationRequest  { string verb = 1; string path = 2;
 *                                 repeated Header headers = 3;
 *                                 bytes body = 4; bool end_body = 5; }
 *   message ApplicationResponse { int32 status = 1; repeated Header headers = 2;
 *                                 bytes body = 3; bool end_body = 4; }
 *   message BodyChunk       { bytes data = 1; bool end_body = 2; }
 *   message Reset           { Reset.Code code = 1; string reason = 2; }
 *   enum ServiceType { SERVICE_DAEMON=0, SERVICE_SENTINEL=1, SERVICE_VAULT=2,
 *                      SERVICE_AUTHD=3, SERVICE_SSH_ACCESS=4 }
 *
 * noise_transport.proto
 *   message NoiseTransportFrame { int64 chunk_id = 1; uint32 chunk_index = 2;
 *                                 uint32 total_chunks = 3; bytes payload = 4; }
 *
 * ── 为什么手写 ──────────────────────────────────────────────
 * 只有 9 个消息、字段全在 1..5，引 protobufjs 要带运行时和 .proto 加载，
 * 而这里每个字段的号/类型都已固定。手写 varint + 长度前缀就够，也彻底避开
 * 「optional/oneof 的 presence 语义」在通用库里的隐式差异。
 */

/* ------------------------------ 基础编码 ------------------------------ */

/** varint 编码（Number/BigInt 均可）。 */
export function writeVarint(value) {
  let v = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  const out = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return Buffer.from(out);
}

/** 读 varint，返回 [值(BigInt), 新游标]。 */
export function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let i = offset;
  for (;;) {
    if (i >= buf.length) throw new Error("protobuf: varint 越界");
    const byte = buf[i++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7n;
    if (shift > 63n) throw new Error("protobuf: varint 过长");
  }
  return [result, i];
}

/** 字段键：wire type 固定（0=varint, 2=长度前缀）。 */
function tag(fieldNumber, wireType) {
  return writeVarint((fieldNumber << 3) | wireType);
}

/** 长度前缀字段（string/bytes/嵌套 message）。 */
function lengthDelimited(fieldNumber, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([tag(fieldNumber, 2), writeVarint(body.length), body]);
}

/** varint 字段。0 也要写 —— proto3 optional 有显式 presence，前端就依赖这点。 */
function varintField(fieldNumber, value) {
  return Buffer.concat([tag(fieldNumber, 0), writeVarint(value)]);
}

/* ------------------------------ 解码辅助 ------------------------------ */

/** 遍历消息字段，回调 (fieldNumber, wireType, value, rawStart, rawEnd)。 */
export function walkFields(buf, onField) {
  let i = 0;
  while (i < buf.length) {
    const [key, afterKey] = readVarint(buf, i);
    const fieldNumber = Number(key >> 3n);
    const wireType = Number(key & 0x07n);
    i = afterKey;
    if (wireType === 0) {
      const [value, next] = readVarint(buf, i);
      onField(fieldNumber, wireType, value, i, next);
      i = next;
    } else if (wireType === 2) {
      const [len, afterLen] = readVarint(buf, i);
      const end = afterLen + Number(len);
      if (end > buf.length) throw new Error("protobuf: 长度前缀越界");
      onField(fieldNumber, wireType, buf.subarray(afterLen, end), afterLen, end);
      i = end;
    } else if (wireType === 5) {
      onField(fieldNumber, wireType, buf.subarray(i, i + 4), i, i + 4);
      i += 4;
    } else if (wireType === 1) {
      onField(fieldNumber, wireType, buf.subarray(i, i + 8), i, i + 8);
      i += 8;
    } else {
      throw new Error(`protobuf: 不支持的 wire type ${wireType}`);
    }
  }
}

/* ------------------------------ 枚举 ------------------------------ */

/** enum ServiceType（与前端 `W` 映射一致）。 */
export const SERVICE = Object.freeze({
  daemon: 0,
  sentinel: 1,
  vault: 2,
  authd: 3,
  ssh_access: 4,
});

/** enum Reset.Code。 */
export const RESET_CODE = Object.freeze({
  CODE_UNSPECIFIED: 0,
  CANCELLED: 1,
  TIMEOUT: 2,
  PROTOCOL_ERROR: 3,
  REFUSED_STREAM: 4,
  INTERNAL_ERROR: 5,
  SERVICE_UNAVAILABLE: 6,
});

/* ------------------------------ 消息编码 ------------------------------ */

/** Header { key=1, value=2 } */
export function encodeHeader({ key, value }) {
  return Buffer.concat([
    key ? lengthDelimited(1, Buffer.from(String(key), "utf8")) : Buffer.alloc(0),
    value != null ? lengthDelimited(2, Buffer.from(String(value), "utf8")) : Buffer.alloc(0),
  ]);
}

/** ApplicationRequest { verb=1, path=2, headers=3*, body=4, end_body=5 } */
export function encodeApplicationRequest({ verb, path, headers = [], body = null, endBody = true }) {
  const parts = [
    verb ? lengthDelimited(1, Buffer.from(String(verb), "utf8")) : Buffer.alloc(0),
    path ? lengthDelimited(2, Buffer.from(String(path), "utf8")) : Buffer.alloc(0),
  ];
  for (const h of headers) parts.push(lengthDelimited(3, encodeHeader(h)));
  if (body) parts.push(lengthDelimited(4, body));
  // end_body 是 proto3 optional bool：false 也写，保持显式 presence
  parts.push(varintField(5, endBody ? 1 : 0));
  return Buffer.concat(parts);
}

/** BodyChunk { data=1, end_body=2 } */
export function encodeBodyChunk({ data, endBody = false }) {
  return Buffer.concat([
    data ? lengthDelimited(1, data) : Buffer.alloc(0),
    varintField(2, endBody ? 1 : 0),
  ]);
}

/** Reset { code=1, reason=2 } */
export function encodeReset({ code = RESET_CODE.CANCELLED, reason = "" }) {
  return Buffer.concat([
    varintField(1, code),
    reason ? lengthDelimited(2, Buffer.from(reason, "utf8")) : Buffer.alloc(0),
  ]);
}

/**
 * ServiceFrame { stream_id=1, oneof kind { request=2 | body_chunk=4 | reset=5 } }
 * `kind` 必须是 request / bodyChunk / reset 之一（response 是服务端方向）。
 */
export function encodeServiceFrame({ streamId, kind, value }) {
  const parts = [varintField(1, streamId)];
  if (kind === "request") parts.push(lengthDelimited(2, value));
  else if (kind === "bodyChunk") parts.push(lengthDelimited(4, value));
  else if (kind === "reset") parts.push(lengthDelimited(5, value));
  else throw new Error(`ServiceFrame: 未知 kind ${kind}`);
  return Buffer.concat(parts);
}

/** ServiceRequest { service=1, payload=2 } */
export function encodeServiceRequest({ service, payload }) {
  return Buffer.concat([varintField(1, service), lengthDelimited(2, payload)]);
}

/**
 * NoiseTransportFrame { chunk_id=1, chunk_index=2, total_chunks=3, payload=4 }
 * 四个字段都是 proto3 optional，全部显式写。
 */
export function encodeTransportFrame({ chunkId, chunkIndex, totalChunks, payload }) {
  return Buffer.concat([
    varintField(1, chunkId),
    varintField(2, chunkIndex),
    varintField(3, totalChunks),
    lengthDelimited(4, payload),
  ]);
}

/* ------------------------------ 消息解码 ------------------------------ */

function decodeHeaders(buf) {
  const out = [];
  walkFields(buf, (f, w, v) => {
    if (f !== 3 || w !== 2) return;
    let key = "";
    let value = "";
    walkFields(v, (f2, w2, v2) => {
      if (w2 !== 2) return;
      if (f2 === 1) key = v2.toString("utf8");
      else if (f2 === 2) value = v2.toString("utf8");
    });
    out.push({ key, value });
  });
  return out;
}

/** ApplicationResponse { status=1, headers=2*, body=3, end_body=4 } */
export function decodeApplicationResponse(buf) {
  let status = 0;
  let headers = [];
  let body = Buffer.alloc(0);
  let endBody = false;
  walkFields(buf, (f, w, v) => {
    if (f === 1 && w === 0) status = Number(v);
    else if (f === 2 && w === 2) headers = headers.concat(decodeHeadersInline(v));
    else if (f === 3 && w === 2) body = v;
    else if (f === 4 && w === 0) endBody = v !== 0n;
  });
  return { status, headers, body, endBody };
}

function decodeHeadersInline(buf) {
  let key = "";
  let value = "";
  walkFields(buf, (f, w, v) => {
    if (w !== 2) return;
    if (f === 1) key = v.toString("utf8");
    else if (f === 2) value = v.toString("utf8");
  });
  return [{ key, value }];
}

/** BodyChunk { data=1, end_body=2 } */
export function decodeBodyChunk(buf) {
  let data = Buffer.alloc(0);
  let endBody = false;
  walkFields(buf, (f, w, v) => {
    if (f === 1 && w === 2) data = v;
    else if (f === 2 && w === 0) endBody = v !== 0n;
  });
  return { data, endBody };
}

/** Reset { code=1, reason=2 } */
export function decodeReset(buf) {
  let code = 0;
  let reason = "";
  walkFields(buf, (f, w, v) => {
    if (f === 1 && w === 0) code = Number(v);
    else if (f === 2 && w === 2) reason = v.toString("utf8");
  });
  return { code, reason };
}

/**
 * ServiceResponse { payload=1 }  （服务端方向的外层信封）
 * 返回 payload 原始字节，供再解 ServiceFrame。
 */
export function decodeServiceResponse(buf) {
  let payload = Buffer.alloc(0);
  walkFields(buf, (f, w, v) => {
    if (f === 1 && w === 2) payload = v;
  });
  return payload;
}

/**
 * ServiceFrame 解码（服务端方向）。
 * 返回 { streamId, kind, value }，kind ∈ response / bodyChunk / reset。
 */
export function decodeServiceFrame(buf) {
  let streamId = 0n;
  let kind = null;
  let value = null;
  walkFields(buf, (f, w, v) => {
    if (f === 1 && w === 0) streamId = v;
    else if (f === 2 && w === 2) { kind = "request"; value = v; }
    else if (f === 3 && w === 2) { kind = "response"; value = v; }
    else if (f === 4 && w === 2) { kind = "bodyChunk"; value = v; }
    else if (f === 5 && w === 2) { kind = "reset"; value = v; }
  });
  if (!kind) return { streamId, kind: null, value: null };
  if (kind === "response") return { streamId, kind, value: decodeApplicationResponse(value) };
  if (kind === "bodyChunk") return { streamId, kind, value: decodeBodyChunk(value) };
  return { streamId, kind, value: decodeReset(value) };
}

/** NoiseTransportFrame 解码：{ chunkId, chunkIndex, totalChunks, payload } */
export function decodeTransportFrame(buf) {
  let chunkId = 0n;
  let chunkIndex = 0;
  let totalChunks = 0;
  let payload = Buffer.alloc(0);
  walkFields(buf, (f, w, v) => {
    if (f === 1 && w === 0) chunkId = v;
    else if (f === 2 && w === 0) chunkIndex = Number(v);
    else if (f === 3 && w === 0) totalChunks = Number(v);
    else if (f === 4 && w === 2) payload = v;
  });
  return { chunkId, chunkIndex, totalChunks, payload };
}
