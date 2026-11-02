import { createHash, randomBytes, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";

/**
 * Devin（Codeium exa 后端）Connect-RPC protobuf wire 编解码。
 *
 * 上游端点：POST https://server.codeium.com/exa.api_server_pb.ApiServerService/GetChatMessage
 * Content-Type: application/connect+proto；请求/响应都是 5 字节 Connect 信封
 * （1 字节 flag + 4 字节大端长度）包 protobuf 载荷。响应可能 gzip 压缩
 * （flag 0x01），结尾是 flag 0x02 的 trailer 帧。
 *
 * 结构对照 research/cpa/internal/runtime/executor/helps/devin_wire.go 逐字段核对。
 */

// ── protobuf 原语 ──────────────────────────────────────────────

export function appendVarint(bytes, value) {
  let v = BigInt(value);
  const out = [...bytes];
  for (;;) {
    const byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v === 0n) {
      out.push(byte);
      return out;
    }
    out.push(byte | 0x80);
  }
}

export function appendTag(bytes, fieldNumber, wireType) {
  return appendVarint(bytes, (fieldNumber << 3) | wireType);
}

export function appendBytesField(bytes, fieldNumber, payload) {
  let out = appendTag(bytes, fieldNumber, 2);
  out = appendVarint(out, payload.length);
  return [...out, ...payload];
}

export function appendStringField(bytes, fieldNumber, text) {
  return appendBytesField(bytes, fieldNumber, Buffer.from(String(text), "utf8"));
}

export function appendVarintField(bytes, fieldNumber, value) {
  let out = appendTag(bytes, fieldNumber, 0);
  return appendVarint(out, value);
}

export function appendFixed64Field(bytes, fieldNumber, bigintValue) {
  let out = appendTag(bytes, fieldNumber, 1);
  let v = BigInt(bigintValue);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(v);
  return [...out, ...buf];
}

// ── 解析（只读我们关心的字段，未知字段跳过）──────────────────

/** 通用 protobuf 读游标：返回 [{ fieldNumber, wireType, value }]，value 按类型给。 */
export function parseProtoFields(buffer) {
  const fields = [];
  let pos = 0;
  while (pos < buffer.length) {
    const tag = readVarint(buffer, pos);
    pos = tag.pos;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (fieldNumber === 0) break;
    if (wireType === 0) {
      const v = readVarint(buffer, pos);
      pos = v.pos;
      fields.push({ fieldNumber, wireType, value: v.value });
    } else if (wireType === 1) {
      fields.push({ fieldNumber, wireType, value: buffer.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wireType === 2) {
      const len = readVarint(buffer, pos);
      pos = len.pos;
      const size = Number(len.value);
      fields.push({ fieldNumber, wireType, value: buffer.subarray(pos, pos + size) });
      pos += size;
    } else if (wireType === 5) {
      fields.push({ fieldNumber, wireType, value: buffer.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      throw new Error(`devin-wire: 不支持的 wire type ${wireType}`);
    }
  }
  return fields;
}

function readVarint(buffer, pos) {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    if (pos >= buffer.length) throw new Error("devin-wire: varint 越界");
    const byte = buffer[pos];
    pos += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, pos };
    shift += 7n;
    if (shift > 63n) throw new Error("devin-wire: varint 过长");
  }
}

// ── Connect 信封 ──────────────────────────────────────────────

export const CONNECT_FLAG_DATA = 0x00;
export const CONNECT_FLAG_COMPRESSED = 0x01;
export const CONNECT_FLAG_END_STREAM = 0x02;

export function wrapConnectEnvelope(payload) {
  const header = Buffer.alloc(5);
  header.writeUInt8(CONNECT_FLAG_DATA, 0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

/**
 * 从流式 chunk 缓冲里取出一帧。返回 { frame, rest }；frame 为 null 表示还不够。
 * flag 0x01 的帧自动 gunzip。
 */
export function readConnectFrame(buffer) {
  if (buffer.length < 5) return { frame: null, rest: buffer };
  const flag = buffer.readUInt8(0);
  const length = buffer.readUInt32BE(1);
  if (buffer.length < 5 + length) return { frame: null, rest: buffer };
  let payload = buffer.subarray(5, 5 + length);
  if (flag & CONNECT_FLAG_COMPRESSED) payload = gunzipSync(payload);
  return { frame: { flag, payload }, rest: buffer.subarray(5 + length) };
}

// ── 请求编码 ──────────────────────────────────────────────────

export const DEVIN_CLIENT_NAME = "chisel";
export const DEVIN_CLIENT_VERSION = "3000.10.21";
const DEVIN_FINGERPRINT_HEX_LEN = 732;

/** 732 位十六进制设备指纹（CPA 与原生 devin-cli 同长）。 */
export function generateDevinFingerprint(seed = "") {
  if (!seed) return randomBytes(DEVIN_FINGERPRINT_HEX_LEN / 2).toString("hex");
  let out = "";
  let counter = 0;
  while (out.length < DEVIN_FINGERPRINT_HEX_LEN) {
    out += createHash("sha256").update(`${seed}-${counter}`).digest("hex");
    counter += 1;
  }
  return out.slice(0, DEVIN_FINGERPRINT_HEX_LEN);
}

/** Field 1 ClientMetadata：身份 + 会话 token + 指纹。 */
export function buildClientMetadata(sessionToken, deviceSeed, osName = "darwin") {
  let bytes = [];
  bytes = appendStringField(bytes, 1, DEVIN_CLIENT_NAME);
  bytes = appendStringField(bytes, 2, DEVIN_CLIENT_VERSION);
  bytes = appendStringField(bytes, 3, sessionToken);
  bytes = appendStringField(bytes, 4, "en");
  bytes = appendStringField(bytes, 5, osName);
  bytes = appendStringField(bytes, 7, DEVIN_CLIENT_VERSION);
  bytes = appendStringField(bytes, 12, DEVIN_CLIENT_NAME);
  bytes = appendStringField(bytes, 31, generateDevinFingerprint(deviceSeed));
  return Buffer.from(bytes);
}

/**
 * Field 3 的单条历史（DevinPrompt）。
 * source: 1=user, 2=assistant, 4=tool 结果。
 */
export function buildPrompt({ messageID, source = 1, content = "", toolCalls = [], toolCallID = "", images = [] }) {
  let bytes = [];
  bytes = appendStringField(bytes, 1, messageID || randomUUID());
  bytes = appendVarintField(bytes, 2, source);
  bytes = appendStringField(bytes, 3, content);
  for (const call of toolCalls) {
    let tc = [];
    if (call.id) tc = appendStringField(tc, 1, call.id);
    if (call.name) tc = appendStringField(tc, 2, call.name);
    if (call.arguments) tc = appendStringField(tc, 3, call.arguments);
    bytes = appendBytesField(bytes, 6, Buffer.from(tc));
  }
  if (toolCallID) bytes = appendStringField(bytes, 7, toolCallID);
  for (const img of images) {
    if (!img?.data) continue;
    let im = appendStringField([], 1, img.data);
    im = appendStringField(im, 2, img.mimeType || "image/png");
    bytes = appendBytesField(bytes, 10, Buffer.from(im));
  }
  return Buffer.from(bytes);
}

/** 单个工具定义（Field 10）。parameters 是 JSON schema 明文。 */
export function buildTool({ name, description = "", parameters = "" }) {
  let bytes = [];
  bytes = appendStringField(bytes, 1, name);
  if (description) bytes = appendStringField(bytes, 2, description);
  if (parameters) bytes = appendStringField(bytes, 3, Buffer.from(String(parameters), "utf8"));
  return Buffer.from(bytes);
}

/**
 * GetChatMessageRequest 全量编码。
 * 字段布局与 CPA BuildDevinGetChatMessageRequest 一一对应：
 *   1 ClientMetadata / 2 system / 3 repeated prompts / 7 固定 5 /
 *   8 采样配置 / 10 repeated tools / 15 会话元数据 / 16 cascadeID / 20 固定 1 / 21 模型 UID
 */
export function buildGetChatMessageRequest({
  sessionToken,
  deviceSeed = "",
  chatModelUID,
  systemPrompt = "",
  prompts = [],
  tools = [],
  temperature,
  maxTokens = 128000,
  sessionID = "",
  cascadeID = "",
  turnIndex = 0,
  osName = "darwin",
}) {
  if (!sessionID) sessionID = randomUUID();
  if (!cascadeID) cascadeID = sessionID;
  let req = [];
  req = appendBytesField(req, 1, buildClientMetadata(sessionToken, deviceSeed, osName));
  if (systemPrompt) req = appendStringField(req, 2, systemPrompt);
  for (const prompt of prompts) {
    req = appendBytesField(req, 3, buildPrompt(prompt));
  }
  req = appendVarintField(req, 7, 5);

  let f8 = [];
  f8 = appendVarintField(f8, 1, 1);
  f8 = appendVarintField(f8, 2, maxTokens);
  f8 = appendVarintField(f8, 3, 400);
  const temp = Number.isFinite(temperature) ? temperature : 1.0;
  f8 = appendFixed64Field(f8, 5, float64Bits(temp));
  f8 = appendVarintField(f8, 7, 40);
  f8 = appendFixed64Field(f8, 8, float64Bits(0.95));
  req = appendBytesField(req, 8, Buffer.from(f8));

  for (const tool of tools) {
    if (!tool?.name) continue;
    req = appendBytesField(req, 10, buildTool(tool));
  }

  // Field 15：sessionID + 轮次序号（0 省略）+ 固定 4 + 末条为 user 时补 14
  let f15 = [];
  f15 = appendStringField(f15, 1, sessionID);
  if (turnIndex > 0) f15 = appendVarintField(f15, 2, turnIndex);
  f15 = appendVarintField(f15, 3, 4);
  const lastPrompt = prompts[prompts.length - 1];
  const prevPrompt = prompts[prompts.length - 2];
  if (lastPrompt && (lastPrompt.source ?? 1) === 1) {
    if (turnIndex === 0 || !prevPrompt || (prevPrompt.source ?? 1) !== 1) {
      f15 = appendVarintField(f15, 4, 14);
    }
  }
  req = appendBytesField(req, 15, Buffer.from(f15));

  req = appendStringField(req, 16, cascadeID);
  req = appendVarintField(req, 20, 1);
  req = appendStringField(req, 21, chatModelUID);
  return Buffer.from(req);
}

function float64Bits(value) {
  const buf = Buffer.alloc(8);
  buf.writeDoubleLE(value);
  return buf.readBigUInt64LE(0);
}

// ── 响应帧解析 ────────────────────────────────────────────────

/**
 * 解析单个响应 protobuf 帧（ChatMessageResponse）。
 * 字段：1 outputID / 3 文本增量 / 4 deltaTokens / 5 stopReason (2|4=stop, 10=tool_calls) /
 * 6 工具调用增量 / 7 usage / 9 思考增量 / 17 messageID
 */
export function parseDevinFrame(payload) {
  const result = {
    outputID: "",
    contentText: "",
    thinkingText: "",
    stopReason: 0,
    deltaTokens: 0,
    toolCallDeltas: [],
    usage: null,
    messageID: "",
  };
  const texts = [];
  const thinkings = [];
  for (const field of parseProtoFields(Buffer.from(payload))) {
    switch (field.fieldNumber) {
      case 1:
        result.outputID = field.value.toString("utf8");
        break;
      case 3:
        texts.push(field.value.toString("utf8"));
        break;
      case 4:
        result.deltaTokens = Number(field.value);
        break;
      case 5:
        result.stopReason = Number(field.value);
        break;
      case 6: {
        const delta = parseToolCallDelta(field.value);
        if (delta) result.toolCallDeltas.push(delta);
        break;
      }
      case 7:
        result.usage = parseUsageField(field.value);
        break;
      case 9:
        thinkings.push(field.value.toString("utf8"));
        break;
      case 17:
        result.messageID = field.value.toString("utf8");
        break;
      default:
        break;
    }
  }
  result.contentText = texts.join("");
  result.thinkingText = thinkings.join("");
  return result;
}

function parseToolCallDelta(data) {
  const tc = { id: "", name: "", arguments: "" };
  for (const field of parseProtoFields(Buffer.from(data))) {
    if (field.fieldNumber === 1) tc.id = field.value.toString("utf8");
    else if (field.fieldNumber === 2) tc.name = field.value.toString("utf8");
    else if (field.fieldNumber === 3) tc.arguments = field.value.toString("utf8");
  }
  return tc;
}

/** usage 子消息：2 prompt / 3 completion / 4 cache write / 5 cache read / 6 status。 */
export function parseUsageField(data) {
  const usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 };
  for (const field of parseProtoFields(Buffer.from(data))) {
    const v = Number(field.value);
    if (field.fieldNumber === 2) usage.promptTokens += v;
    else if (field.fieldNumber === 3) usage.completionTokens = v;
    else if (field.fieldNumber === 4) usage.cacheWriteTokens += v;
    else if (field.fieldNumber === 5) usage.cachedTokens = v;
  }
  return usage;
}

/** trailer 帧（flag 0x02）里的 JSON：HTTP 状态与错误信息。 */
export function parseConnectTrailer(payload) {
  try {
    return JSON.parse(Buffer.from(payload).toString("utf8"));
  } catch {
    return {};
  }
}
