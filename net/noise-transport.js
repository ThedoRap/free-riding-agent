import { randomBytes } from "node:crypto";
import { concat } from "./noise-xx.js";
import {
  encodeTransportFrame, decodeTransportFrame,
  encodeServiceRequest, decodeServiceResponse,
  encodeServiceFrame, decodeServiceFrame,
  encodeApplicationRequest, encodeBodyChunk, encodeReset,
  SERVICE,
} from "./noise-proto.js";

/**
 * Noise 通道内层：把 HTTP 请求塞进 Noise 通道。
 *
 * ── 逐字移植自 muse.ai 前端 `3aa1ubc3zj58w.js` 的 `NoiseTransport` ────
 *
 * 发送方向（三层封装）：
 *   ServiceFrame{stream_id, request=ApplicationRequest{verb,path,headers,body,end_body}}
 *     ↓ 序列化
 *   ServiceRequest{service, payload}
 *     ↓ 序列化
 *   NoiseTransportFrame{chunk_id, chunk_index, total_chunks, payload}   ← 每块一份
 *     ↓ 每块单独 AEAD（ad = 空，即 Noise 的 encryptWithAd(H) H=空数组）
 *   WebSocket 二进制帧
 *
 * ── 分块常量（前端硬编码，不要改）──────────────────────────────
 *   CHUNK = 65489 字节；最多 256 块；chunk_id 用 64 位随机数（两块 Uint32 拼）；
 *   chunk_index 从 0 起；total_chunks 是该消息的块数。
 *
 * ── 接收方向 ────────────────────────────────────────────────
 *   WS 帧 → AEAD 解密 → NoiseTransportFrame → ServiceResponse{payload}
 *   → ServiceFrame → { response | bodyChunk | reset }
 *
 * ── 关于 zstd ───────────────────────────────────────────────
 * 前端的 zstd 只是**响应体**的可选解压（服务端按 Accept-Encoding 决定），
 * 通道/分帧本身不压缩。所以这里默认不声明 zstd，压缩路径交给调用方按
 * content-encoding 处理（Node 24 自带 zlib.zstdDecompressSync）。
 */

const MAX_CHUNK = 65489;
const MAX_CHUNKS = 256;
const EMPTY_AD = new Uint8Array(0);

/** 前端 `function(...)` 里的 64 位随机 chunk_id：两块 uint32 拼成大端 64 位。 */
function randomChunkId() {
  const buf = randomBytes(8);
  return buf.readBigUInt64BE(0);
}

/** 把一段字节切成 NoiseTransportFrame 数组（前端同名逻辑，含 256 块上限校验）。 */
export function frameChunks(payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const total = Math.max(1, Math.ceil(body.length / MAX_CHUNK));
  if (total > MAX_CHUNKS) {
    throw new Error(`payload too large for noise framing (${body.length} bytes, ${total} chunks > ${MAX_CHUNKS})`);
  }
  const chunkId = randomChunkId();
  if (body.length === 0) {
    return [encodeTransportFrame({ chunkId, chunkIndex: 0, totalChunks: 1, payload: Buffer.alloc(0) })];
  }
  const frames = [];
  for (let i = 0; i < total; i += 1) {
    const start = i * MAX_CHUNK;
    const slice = body.subarray(start, Math.min(start + MAX_CHUNK, body.length));
    frames.push(encodeTransportFrame({ chunkId, chunkIndex: i, totalChunks: total, payload: slice }));
  }
  return frames;
}

/**
 * Noise 通道上的 HTTP 客户端（对应前端 `NoiseTransport`）。
 *
 * `send` / `recv` 是 NoiseXX.split() 出来的两个 CipherState。
 */
export class NoiseTransport {
  #send;
  #recv;
  #nextStreamId = 1n;
  #dead = false;

  constructor(send, recv) {
    this.#send = send;
    this.#recv = recv;
  }

  #assertAlive() {
    if (this.#dead) throw new Error("NoiseTransport: dead after prior failure");
  }

  /** 内层 ServiceFrame → 加密后的 WS 二进制帧数组。 */
  async #encryptServiceFrame(service, frameBytes) {
    const serviceRequest = encodeServiceRequest({ service, payload: frameBytes });
    const wire = frameChunks(serviceRequest);
    const out = [];
    for (const chunk of wire) out.push(await this.#send.encryptWithAd(EMPTY_AD, chunk));
    return out;
  }

  /**
   * 一次性 HTTP 请求（end_body=true，无后续 bodyChunk）。
   * 返回 { streamId, frames }。
   */
  async encryptHttpRequest({ service = "daemon", httpMethod, path, headers = [], body = null }) {
    this.#assertAlive();
    try {
      const streamId = this.#nextStreamId++;
      const request = encodeApplicationRequest({
        verb: httpMethod,
        path,
        headers,
        body: body ? (Buffer.isBuffer(body) ? body : Buffer.from(body)) : null,
        endBody: true,
      });
      const frame = encodeServiceFrame({ streamId, kind: "request", value: request });
      const serviceType = SERVICE[service];
      if (serviceType == null) throw new Error(`未知 service: ${service}`);
      return { streamId, frames: await this.#encryptServiceFrame(serviceType, frame) };
    } catch (err) {
      this.#dead = true;
      throw err;
    }
  }

  /** 流式请求的开头（end_body=false），后续用 encryptBodyChunk 追加。 */
  async startStreamRequest({ service = "daemon", httpMethod, path, headers = [] }) {
    this.#assertAlive();
    try {
      const streamId = this.#nextStreamId++;
      const request = encodeApplicationRequest({
        verb: httpMethod,
        path,
        headers,
        body: null,
        endBody: false,
      });
      const frame = encodeServiceFrame({ streamId, kind: "request", value: request });
      const serviceType = SERVICE[service];
      if (serviceType == null) throw new Error(`未知 service: ${service}`);
      return { streamId, frames: await this.#encryptServiceFrame(serviceType, frame) };
    } catch (err) {
      this.#dead = true;
      throw err;
    }
  }

  /** 追加一段请求体。 */
  async encryptBodyChunk({ service = "daemon", streamId, data, endBody = false }) {
    this.#assertAlive();
    try {
      const chunk = encodeBodyChunk({ data: Buffer.isBuffer(data) ? data : Buffer.from(data), endBody });
      const frame = encodeServiceFrame({ streamId, kind: "bodyChunk", value: chunk });
      const serviceType = SERVICE[service];
      if (serviceType == null) throw new Error(`未知 service: ${service}`);
      return this.#encryptServiceFrame(serviceType, frame);
    } catch (err) {
      this.#dead = true;
      throw err;
    }
  }

  /** 取消一个流。 */
  async encryptReset({ service = "daemon", streamId, reason = "" }) {
    this.#assertAlive();
    try {
      const reset = encodeReset({ reason });
      const frame = encodeServiceFrame({ streamId, kind: "reset", value: reset });
      const serviceType = SERVICE[service];
      if (serviceType == null) throw new Error(`未知 service: ${service}`);
      return this.#encryptServiceFrame(serviceType, frame);
    } catch (err) {
      this.#dead = true;
      throw err;
    }
  }

  /**
   * 解密一个 WS 帧。
   * 返回 { case: "response", streamId, response } |
   *      { case: "bodyChunk", streamId, data, endBody } |
   *      { case: "reset", streamId, reset } | null
   *
   * ── 三层剥壳（2026-10-28 用真实服务端字节逐字段确认）───────────
   *   WS 帧 → AEAD 解密 → NoiseTransportFrame{chunk_id,chunk_index,total_chunks,payload}
   *         → ServiceResponse{payload} → ServiceFrame{stream_id, response|body_chunk|reset}
   *
   * 早先这里漏了第一层（直接把解密结果当 ServiceResponse），于是
   * NoiseTransportFrame 的 chunk_id=1 被误读成 ServiceResponse.payload 的长度前缀，
   * 报「长度前缀越界 / 不支持的 wire type」。三层必须逐层剥。
   */
  async decryptFrame(ciphertext) {
    this.#assertAlive();
    try {
      const plain = await this.#recv.decryptWithAd(EMPTY_AD, ciphertext);
      // ① TransportFrame —— 必须真的像一层 TransportFrame（payload=4 / total_chunks=3）
      const transportFrame = decodeTransportFrame(plain);
      if (!transportFrame.payload || transportFrame.payload.length === 0) {
        // 少了这一层时 payload 会是空，静默返回 null 会把「协议错位」伪装成「空帧」，
        // 让后续逻辑一直等到超时。这里直接失败，暴露问题。
        throw new Error("NoiseTransport: 帧缺少 TransportFrame 层（payload 为空）");
      }
      const serviceBytes = transportFrame.payload;
      // ② ServiceResponse{payload}
      const payload = decodeServiceResponse(serviceBytes);
      if (payload.length === 0) throw new Error("empty ServiceResponse payload");
      // ③ ServiceFrame
      const frame = decodeServiceFrame(payload);
      switch (frame.kind) {
        case "response": return { case: "response", streamId: frame.streamId, response: frame.value };
        case "bodyChunk": return { case: "bodyChunk", streamId: frame.streamId, data: frame.value.data, endBody: frame.value.endBody };
        case "reset": return { case: "reset", streamId: frame.streamId, reset: frame.value };
        case "request": throw new Error("NoiseTransport: unexpected request frame from server");
        default: return null;
      }
    } catch (err) {
      this.#dead = true;
      throw err;
    }
  }
}

/** 把 {key,value} 对象转成 Header 数组（保持插入顺序）。 */
export function headersFromObject(obj) {
  const out = [];
  for (const [key, value] of Object.entries(obj || {})) {
    if (value == null) continue;
    if (Array.isArray(value)) for (const v of value) out.push({ key, value: String(v) });
    else out.push({ key, value: String(value) });
  }
  return out;
}

/** 响应头数组 → { 小写键: 值 }（重复键合并成数组）。 */
export function headersToObject(headers) {
  const out = {};
  for (const { key, value } of headers || []) {
    const k = String(key).toLowerCase();
    if (out[k] == null) out[k] = value;
    else if (Array.isArray(out[k])) out[k].push(value);
    else out[k] = [out[k], value];
  }
  return out;
}

export { concat };
