import { createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync } from "node:crypto";

/**
 * Noise_XX_25519_AESGCM_SHA256 —— 照 muse.ai 前端实现（`3aa1ubc3zj58w.js`）逐段复刻。
 *
 * ── 为什么要自己实现 ────────────────────────────────────────
 * muse.ai 的对话不跑普通 WSS，而是跑 Noise 通道（见 [[reference-muse-channel]]）。
 * 协议栈：Noise_XX 握手 → 通道内建 HTTP 语义 → protobuf 分帧 → zstd。
 * Node 生态没有可直接用的 Noise_XX 库（ssh 那套是另一套协议），所以按前端代码复刻。
 *
 * ── 与规范 Noise 的一致性 ────────────────────────────────────
 * 前端用的是**标准** Noise_XX（RFC 式），不是魔改：
 *   · protocol name = "Noise_XX_25519_AESGCM_SHA256"（32 字节，不足补零当初始 h）
 *   · h = SHA256(protocolName || 0x00*pad)，ck = h
 *   · mixHash / mixKey / encryptAndHash / decryptAndHash / split 都是标准语义
 *   · HKDF 用 HMAC-SHA256，两次输出（temp_k1, temp_k2）
 *   · nonce = 12 字节，**大端**，写在第 4..11 字节（前 4 字节恒 0）—— 前端 `b()` 的实现
 *
 * ── XX 消息布局（前端实测，含"最小长度"校验）──────────────────
 *   msg1: e                          (32B 临时公钥)          + AEAD(payload)
 *   msg2: e(32) | ee→AEAD(s,16)      (必须 ≥ 96B，前端硬校验) + AEAD(payload)
 *   msg3: AEAD(s,48) | se→AEAD     + AEAD(payload)
 */

const PROTOCOL_NAME = "Noise_XX_25519_AESGCM_SHA256";
const HASHLEN = 32;
const MAXNONCE = 0xffffffffffffffffn;

/** 拼接若干 Uint8Array（前端 `i.f`）。 */
export function concat(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** uint64 → 12 字节 nonce（前端 `b()`：大端写在偏移 4，前 4 字节保持 0）。 */
export function encodeNonce(n) {
  const buf = Buffer.alloc(12);
  const big = BigInt(n);
  buf.writeBigUInt64BE(big, 4);
  return buf;
}

/** 时间常数清零（前端 `m()`，这里只做 best-effort；JS 无法保证）。 */
export function wipe(buf) {
  if (buf && typeof buf.fill === "function") buf.fill(0);
  return buf;
}

/**
 * HMAC-SHA256。
 * 注意前端通过 crypto.subtle 的 HMAC + HKDF 组合实现；这里是等价的标准实现。
 */
function hmac(key, data) {
  return new Uint8Array(createHmac("sha256", key).update(data).digest());
}

/**
 * HKDF（两次/三次输出）—— 前端 `A(key, ikm, n)`：
 *   temp = HMAC(key, ikm)              ← 注意：这是 Noise 规范的 HKDF 简写形式
 *   out1 = HMAC(temp, 0x01)
 *   out2 = HMAC(temp, out1 || 0x02)
 *   out3 = HMAC(temp, out2 || 0x03)
 * 标准 Noise 用 RFC5869 的 HKDF（HMAC(salt, ikm) 作 PRK），两者在这个用法下等价。
 */
export function hkdf(key, ikm, count = 2) {
  const temp = hmac(key, ikm);
  const out1 = hmac(temp, new Uint8Array([1]));
  const out2 = hmac(temp, concat(out1, new Uint8Array([2])));
  if (count === 2) return [out1, out2];
  const out3 = hmac(temp, concat(out2, new Uint8Array([3])));
  return [out1, out2, out3];
}

function sha256(data) {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

/** X25519 标量乘法，返回 32 字节共享密钥（前端 `w(priv, pub)`）。 */
export function dh(privateKeyObj, publicKeyBytes) {
  const pub = createPublicKey({
    key: { kty: "OKP", crv: "X25519", x: Buffer.from(publicKeyBytes).toString("base64url") },
    format: "jwk",
  });
  const secret = diffieHellman({ privateKey: privateKeyObj, publicKey: pub });
  return new Uint8Array(secret);
}

/** 生成 X25519 密钥对：{ privateKey(KeyObject), publicKeyBytes(32B) }。 */
export function generateX25519() {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const jwk = publicKey.export({ format: "jwk" });
  const raw = new Uint8Array(Buffer.from(jwk.x, "base64url"));
  return { privateKey, publicKeyBytes: raw };
}

/** AES-256-GCM 加密（前端 `CipherState.encryptWithAd`）。 */
export function aeadEncrypt(key, nonce, ad, plaintext) {
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(nonce));
  if (ad && ad.length) cipher.setAAD(Buffer.from(ad));
  const enc = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
  return new Uint8Array(Buffer.concat([enc, cipher.getAuthTag()]));
}

/** AES-256-GCM 解密（前端 `CipherState.decryptWithAd`）。 */
export function aeadDecrypt(key, nonce, ad, ciphertext) {
  const data = Buffer.from(ciphertext);
  if (data.length < 16) throw new Error(`Noise: ciphertext too short (${data.length})`);
  const body = data.subarray(0, data.length - 16);
  const tag = data.subarray(data.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(nonce));
  if (ad && ad.length) decipher.setAAD(Buffer.from(ad));
  decipher.setAuthTag(tag);
  return new Uint8Array(Buffer.concat([decipher.update(body), decipher.final()]));
}

/** CipherState：key + 单调递增 nonce（与前端 `E` 类同语义）。 */
class CipherState {
  constructor(key = null) {
    this.key = key;
    this.n = 0n;
  }

  hasKey() {
    return this.key != null;
  }

  encryptWithAd(ad, plaintext) {
    if (!this.hasKey()) return new Uint8Array(plaintext);
    if (this.n > MAXNONCE) throw new Error("CipherState: nonce exhausted");
    const out = aeadEncrypt(this.key, encodeNonce(this.n), ad, plaintext);
    this.n += 1n;
    return out;
  }

  decryptWithAd(ad, ciphertext) {
    if (!this.hasKey()) return new Uint8Array(ciphertext);
    if (this.n > MAXNONCE) throw new Error("CipherState: nonce exhausted");
    const out = aeadDecrypt(this.key, encodeNonce(this.n), ad, ciphertext);
    this.n += 1n;
    return out;
  }
}

/** SymmetricState：ck + h + CipherState（前端 `k` 类）。 */
class SymmetricState {
  constructor() {
    this.ck = new Uint8Array(HASHLEN);
    this.h = new Uint8Array(HASHLEN);
    this.cs = new CipherState(null);
  }

  initialize() {
    // 前端：把 protocol name 塞进 32B 缓冲（不足补 0），h = 该缓冲，ck = h
    const nameBytes = new TextEncoder().encode(PROTOCOL_NAME);
    const padded = new Uint8Array(HASHLEN);
    padded.set(nameBytes.subarray(0, HASHLEN));
    this.h = new Uint8Array(padded);
    this.ck = new Uint8Array(this.h);
    this.mixHash(new Uint8Array(0));
  }

  mixHash(data) {
    this.h = sha256(concat(this.h, data));
  }

  mixKey(ikm) {
    const [ck, tempK] = hkdf(this.ck, ikm, 2);
    wipe(this.ck);
    this.ck = ck;
    this.cs = new CipherState(tempK);
  }

  encryptAndHash(plaintext) {
    const ct = this.cs.encryptWithAd(this.h, plaintext);
    this.mixHash(ct);
    return ct;
  }

  decryptAndHash(ciphertext) {
    const pt = this.cs.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return pt;
  }

  split() {
    const [k1, k2] = hkdf(this.ck, new Uint8Array(0), 2);
    wipe(this.ck);
    wipe(this.h);
    return [new CipherState(k1), new CipherState(k2)];
  }

  handshakeHash() {
    return new Uint8Array(this.h);
  }
}

/**
 * Noise XX 握手（发起方 = 浏览器/我们；响应方 = VM 网关）。
 *
 * 状态机与前端 `class{#v}` 一致：0=未初始化 1=可写 msg1 2=等 msg2 3=可写 msg3 4=完成。
 */
export class NoiseXX {
  constructor() {
    this.ss = new SymmetricState();
    this.eLocal = null; // 我方临时密钥
    this.reLocal = null; // 我方静态密钥
    this.reRemote = null; // 对端临时公钥
    this.rsRemote = null; // 对端静态公钥
    this.phase = 0;
  }

  initialize() {
    if (this.phase !== 0) throw new Error(`NoiseXX: initialize in phase ${this.phase}`);
    this.ss.initialize();
    this.phase = 1;
  }

  /** msg1: → e  (+ AEAD(payload)) */
  writeMessage1(payload = new Uint8Array(0)) {
    if (this.phase !== 1) throw new Error(`NoiseXX: writeMessage1 in phase ${this.phase}`);
    this.eLocal = generateX25519();
    this.ss.mixHash(this.eLocal.publicKeyBytes);
    const enc = this.ss.encryptAndHash(payload);
    this.phase = 2;
    return concat(this.eLocal.publicKeyBytes, enc);
  }

  /** msg2: ← e, ee, s, es  (+ AEAD(payload)) */
  readMessage2(message) {
    if (this.phase !== 2) throw new Error(`NoiseXX: readMessage2 in phase ${this.phase}`);
    if (message.length < 96) throw new Error(`NoiseXX: message 2 too short (${message.length} < 96)`);
    let off = 0;
    this.reRemote = new Uint8Array(message.subarray(off, off + 32));
    this.ss.mixHash(this.reRemote);
    off += 32;

    // ee
    const ee = dh(this.eLocal.privateKey, this.reRemote);
    this.ss.mixKey(ee);
    wipe(ee);

    // s（加密的 32B 静态公钥 + 16B tag = 48）
    this.rsRemote = this.ss.decryptAndHash(message.subarray(off, off + 48));
    off += 48;

    // es
    const es = dh(this.eLocal.privateKey, this.rsRemote);
    this.ss.mixKey(es);
    wipe(es);

    const payload = this.ss.decryptAndHash(message.subarray(off));
    this.phase = 3;
    return payload;
  }

  /** msg3: → s, se  (+ AEAD(payload)) */
  writeMessage3(payload = new Uint8Array(0)) {
    if (this.phase !== 3) throw new Error(`NoiseXX: writeMessage3 in phase ${this.phase}`);
    this.reLocal = generateX25519();
    const encStatic = this.ss.encryptAndHash(this.reLocal.publicKeyBytes);
    const se = dh(this.reLocal.privateKey, this.reRemote);
    this.ss.mixKey(se);
    wipe(se);
    const encPayload = this.ss.encryptAndHash(payload);
    this.phase = 4;
    return concat(encStatic, encPayload);
  }

  /** 完成握手，返回 [发送 CipherState, 接收 CipherState]（发起方顺序）。 */
  split() {
    if (this.phase !== 4) throw new Error(`NoiseXX: split in phase ${this.phase}`);
    return this.ss.split();
  }
}
