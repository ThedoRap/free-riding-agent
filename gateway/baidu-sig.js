// 复刻百度 moonshad 的 sig 算法（v3），纯 Node 实现，不执行外部 JS。
//
// ⚠️ 关于 MD5 / AES-ECB：**这里用弱算法不是安全措施，而是复刻上游协议**。
// 百度的 senddpass / login 接口要求 sig 由 MD5 + AES-ECB 算出，换成
// SHA-256 / AES-GCM 上游直接判非法。本文件的产物只用于向百度证明「这是它
// 自己的客户端算出来的串」，不承担任何完整性或保密职责；网关自身的凭据
// 加密另有实现（keyring）。Mimosa 对这两行的告警属预期，勿改。
//
// 逆向自 https://wappass.baidu.com/static/waplib/moonshad.js（module 12/13/16）：
//
//   module 13: function(o, r)          // o = 参数对象, r = key
//     e = Object.keys(o).sort()        // 键名排序
//     s = e.map(k => k + "=" + o[k]).join("&")
//     c = md5orHash(s)                 // module 8
//     h = 屏幕宽高的每一位经过替换表 d 映射后拼接
//     return weave(c, h)               // 逐字符交织：c[0]+h[0]+c[1]+h[1]...
//
//   module 12: encryption(t, r, e)
//     n = module13(t, r)               // 上面的交织结果
//     return module11(module15(n, e))  // module15 = AES-ECB-Pkcs7 加密
//
// 替换表 d（数字 → 字母/数字）：a3 b4 c5 d9 e8 f7 g1 h2 i6 j0 k a l b m c n d
//                              o e p f q g r z s y t x u w v v w u x o y p z q
//                              0 s 1 t 2 r 3 h 4 i 5 j 6 k 7 l 8 m 9 n
//
// module 8 是「md5 风格」的散列（文件里被 webpack 打包成独立模块），实际用的是
// 标准 MD5：module 8 的导出被 module 13 当作 c 使用，长度 32 hex。
import { createHash, createCipheriv } from "node:crypto";

/** 屏幕尺寸数字 → 替换字符（顺序即 moonshad 里的 d 表）。 */
const SCREEN_MAP = {
  0: "s", 1: "t", 2: "r", 3: "h", 4: "i", 5: "j", 6: "k", 7: "l", 8: "m", 9: "n",
  a: "3", b: "4", c: "5", d: "9", e: "8", f: "7", g: "1", h: "2", i: "6", j: "0",
  k: "a", l: "b", m: "c", n: "d", o: "e", p: "f", q: "g", r: "z", s: "y", t: "x",
  u: "w", v: "v", w: "u", x: "o", y: "p", z: "q",
};

/**
 * 把一个参数对象按 moonshad 的规则算成待加密串。
 * @param {object} params
 * @param {string} screen "宽+高" 拼成的十进制串，例如 "19201080"
 */
export function buildSigPayload(params, screen = "19201080") {
  const keys = Object.keys(params).sort();
  const pairs = keys.map((key) => `${key}=${params[key]}`).join("&");
  const hashed = createHash("md5").update(pairs, "utf8").digest("hex");
  // 屏幕尺寸逐位映射后拼接
  let mapped = "";
  for (const ch of String(screen)) {
    mapped += SCREEN_MAP[ch] ?? ch;
  }
  // 逐字符交织：长的一方剩余部分接到末尾
  let woven = "";
  const a = hashed;
  const b = mapped;
  const shortLen = Math.min(a.length, b.length);
  for (let i = 0; i < shortLen; i += 1) woven += a[i] + b[i];
  woven += a.length > b.length ? a.slice(shortLen) : b.slice(shortLen);
  return woven;
}

/**
 * AES-ECB-PKCS7 加密，密钥与 CryptoJS 的 `enc.Utf8.parse(key)` 行为一致。
 *
 * CryptoJS 会把字符串 key 按 UTF-8 解成字节，然后按长度选 AES-128/192/256；
 * 长度不合法时它**不报错**而是静默截断/补零（这也是为什么这里的 tk 明明
 * 是 176 个字符却能用）。复刻时必须照做，否则 Node 会直接抛 Invalid key length。
 */
export function aesEcbEncrypt(plain, key) {
  const raw = Buffer.from(String(key), "utf8");
  // 取 16/24/32 中不超过实际长度的最大合法值；不足则右侧补零
  let keyLen = 32;
  if (raw.length < 32) keyLen = raw.length >= 24 ? 24 : 16;
  const keyBuf = Buffer.alloc(keyLen, 0);
  raw.copy(keyBuf, 0, 0, Math.min(raw.length, keyLen));
  const cipher = createCipheriv(`aes-${keyLen * 8}-ecb`, keyBuf, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]).toString("base64");
}

/**
 * 生成 sig（对应 moonshad 的 encryption()）。
 * @param {object} params 参与签名的参数
 * @param {string} secret AES key（moonshadV3 天级 key，见 makeMoonshadV3）
 * @param {string} screen 屏幕尺寸串
 */
export function makeSig(params, secret, screen = "19201080") {
  return aesEcbEncrypt(buildSigPayload(params, screen), secret);
}

// ═══════════════════════════════════════════════════════════════
// moonshadV3（2026-10-26 从 BCE 登录页 loginv5_bf939ca.js + waplib/moonshad.js
// 重新逆向）。与旧 makeSig 的三点差异：
//   1. AES key 不再来自 cap/init 的 tk，而是**硬编码 5 选 1 按天轮换**；
//   2. 请求上不再带 `moonshad=<sig>` 单字段，而是合并一组
//      { time, alg, sig, elapsed, shaOne } 字段（moonshadV3[y](params) 的返回值）；
//   3. 签名 payload = 请求参数副本 + alg:"v3" + time（剔除 sig/traceid/callback/
//      elapsed/shaOne），再走同一套 md5+交织+AES。
// 实测：getapi 带这套字段反而拿不到 token（不带才对）；senddpass 带这套字段
// 才 errno=0。协议细节见 protocol/dumate-desktop/REVERSE.md。
// ═══════════════════════════════════════════════════════════════

/** 按天轮换的 5 个 AES key（顺序 = Object.keys 顺序 = 天序 v=0..4）。 */
const MOONSHAD_V3_KEYS = [
  "moonshad5moonsh2",
  "moonshad3moonsh0",
  "moonshad8moonsh6",
  "moonshad0moonsh1",
  "moonshad1moonsh9",
];

/** 天序选择（与页面 `parseInt(Date.now()/1000/86400)%5` 一致）。 */
export function moonshadV3KeyForNow(now = Date.now()) {
  return MOONSHAD_V3_KEYS[Math.floor(now / 1000 / 86400) % 5];
}

/** 浅拷贝并丢掉 undefined（页面 f 模块的行为；null 保留）。 */
function normalizeParams(params) {
  const out = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** shaOne：反复 sha1(md5(String(a))) 直到以 "00" 开头（页面 d+l 的循环）。 */
function computeShaOne(start) {
  let a = String(start);
  for (let i = 0; i < 10_000; i += 1) {
    const md5hex = createHash("md5").update(a, "utf8").digest("hex");
    a = createHash("sha1").update(md5hex, "utf8").digest("hex");
    if (a.startsWith("00")) return a;
  }
  return a;
}

/**
 * 生成 moonshadV3 附加字段组。
 * @param {object} params 本次请求的完整参数（不含返回的这组字段本身）
 * @param {string} screen 屏幕尺寸串
 * @returns {{time:number, alg:string, sig:string, elapsed:number|string, shaOne:string}}
 */
export function makeMoonshadV3(params, screen = "19201080") {
  const t0 = Date.now();
  const payload = normalizeParams(params);
  payload.alg = "v3";
  payload.time = Math.round(t0 / 1000);
  for (const k of ["sig", "traceid", "callback", "elapsed", "shaOne"]) delete payload[k];
  const sig = makeSig(payload, moonshadV3KeyForNow(t0), screen);
  const shaOne = computeShaOne(t0);
  return {
    time: payload.time,
    alg: payload.alg,
    // 页面的 encryption = Base64(AES.toString())：CryptoJS 的 toString 已经是
    // base64，模块 11 再编码一次 —— 所以 sig 是**双重 base64**（88 字符/48B 密文）。
    // 单层 base64 实测上游也收（errno=0），但为了逐字对齐页面，这里照做两层。
    sig: Buffer.from(sig, "utf8").toString("base64"),
    // 页面语义：构造 shaOne 的耗时（毫秒），恒 0 时按页面 `|| ""` 落空串
    elapsed: Date.now() - t0 || "",
    shaOne,
  };
}

/**
 * senddpass / 确认图码重发用的 `moonshad` 字段：
 * md5(手机号 + "Moonshadow") 后做一串单次字母替换（loginv5.js 原样）。
 * 注意替换是非全局的（每个正则只替换第一处），顺序不能换。
 * @param {string} phone 手机号
 */
export function md5Moonshad(phone) {
  let c = createHash("md5").update(`${phone}Moonshadow`, "utf8").digest("hex");
  c = c.replace(/o/, "ow").replace(/d/, "do").replace(/a/, "ad");
  c = c.replace(/h/, "ha").replace(/s/, "sh").replace(/n/, "ns").replace(/m/, "mo");
  return c;
}
