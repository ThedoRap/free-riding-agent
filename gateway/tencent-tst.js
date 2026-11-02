import { directFetch } from "../net/direct-fetch.js";
import { checkOutboundUrl } from "../net/safe-fetch.js";
import { logWarn } from "./logbuf.js";

/**
 * 腾讯云 `__tst_status` 反爬挑战求解（纯 HTTP，不启浏览器、不执行外部代码）。
 *
 * ── 它是什么 ────────────────────────────────────────────────
 * cloud.tencent.com 的首屏不是页面，而是一段混淆 JS：算出两个值写进
 * `document.cookie` 再 reload，服务端校验这对 cookie 才给真内容。
 *
 * 本质是「让客户端算个数」，**不是行为风控**（不采集鼠标轨迹/设备指纹），
 * 所以可以纯 HTTP 过。但**常量每次请求都不同**（实测两次：2283503338 与
 * 3546071937），写死任何值下一小时就失效 —— 因此这里按当期脚本**解析**出
 * 常量再算，不写死、也不执行它。
 *
 * ── 为什么不 eval / vm ──────────────────────────────────────
 * 那段代码来自外部站点。即使放进沙箱，动态执行外部输入本身就是一条注入面
 * （沙箱逃逸、原型污染、定时器滥用都要逐一防）。而这个脚本要做的运算其实
 * 只有「三个数相加」和「字符串拼接」，完全可以静态解析出来 —— 不做动态
 * 执行，就不存在这条攻击面。
 *
 * ── 算法（2026-10 逆向，逐行核对）────────────────────────────
 *   var _0x49a6 = [名字表]                       // 11 项
 *   (function(){ ... })(_0x49a6, 0x147)          // 左旋 0x147 次
 *   var e = { WTKkN:2283503338, bOYDu:..., wyeCN:..., ... }
 *   t = 0; t += e[名字0]; t += e[名字1]; t += e[名字3]
 *   document.cookie = "__tst_status=" + t + "#;"
 *   document.cookie = "EO_Bot_Ssid=" + <case"3" 里那个数>
 *
 * 名字表被旋转后，`_0x649a("0x0")` 之类的调用会指向不同的键名 —— 所以键名
 * 也必须跟着解析，不能假定 WTKkN 永远是第一个。
 */

const LOGIN_URL = "https://cloud.tencent.com/login";
/** 最多跟随几轮「挑战 → 重算」。 */
const MAX_ROUNDS = 3;

/** 把数组左旋 n 次（等价于 arr[n % len:] + arr[:n % len]）。 */
function rotateLeft(list, times) {
  const len = list.length;
  if (len === 0) return [];
  const shift = ((times % len) + len) % len;
  return [...list.slice(shift), ...list.slice(0, shift)];
}

/**
 * 静态解析挑战脚本，算出它想写进 cookie 的两个值。
 *
 * 只做「读常量 + 加法 + 拼字符串」，不执行脚本中的任何代码。
 * @param {string} script 页面内联脚本
 * @returns {{name: string, value: string}[]}
 */
export function solveTencentChallengeScript(script) {
  const text = String(script || "");

  // 1) 名字表
  const arrayMatch = text.match(/_0x[0-9a-f]+\s*=\s*(\[[\s\S]*?\])\s*;/i);
  if (!arrayMatch) throw new Error("挑战脚本结构变化：未找到名字表");
  let names;
  try {
    names = JSON.parse(arrayMatch[1]);
  } catch {
    throw new Error("挑战脚本结构变化：名字表不是合法 JSON 数组");
  }
  if (!Array.isArray(names) || names.length === 0) {
    throw new Error("挑战脚本结构变化：名字表为空");
  }

  // 2) 旋转次数（IIFE 的第二个实参）
  const rotateMatch = text.match(/\)\s*\(\s*_0x[0-9a-f]+\s*,\s*(0x[0-9a-f]+|\d+)\s*\)/i);
  const rotations = rotateMatch ? Number(rotateMatch[1]) : 0;
  const rotated = rotateLeft(names, Number.isFinite(rotations) ? rotations : 0);

  // 3) 常量对象：{ NAME:number, NAME:number, ... }（同名函数项会被跳过）
  const constants = new Map();
  for (const item of text.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*(\d{1,20})\b/g)) {
    // 只收「键在名字表里」的项，避免把别处的数字误当常量
    if (!rotated.includes(item[1])) continue;
    if (!constants.has(item[1])) constants.set(item[1], Number(item[2]));
  }
  if (constants.size === 0) throw new Error("挑战脚本结构变化：未找到数值常量");

  // 4) 被求和的键：脚本里 `t += e[_0x649a("0x0")]` 这种调用顺序
  //    这里按「名字表下标」取，因为旋转后键名会变。
  const sumIndices = [0, 1, 3];
  let total = 0;
  const used = [];
  for (const index of sumIndices) {
    const key = rotated[index];
    const value = constants.get(key);
    if (!Number.isFinite(value)) {
      throw new Error(`挑战脚本结构变化：下标 ${index}（${key}）不是数值常量`);
    }
    total += value;
    used.push(`${key}=${value}`);
  }

  // 5) EO_Bot_Ssid：case "3" 里加的那个数
  const sidMatch = text.match(/case\s*"3"[\s\S]{0,120}?\(\s*t\s*,\s*(\d{1,20})\s*\)/);
  if (!sidMatch) throw new Error("挑战脚本结构变化：未找到 EO_Bot_Ssid 常量");
  const sid = Number(sidMatch[1]);

  logWarn("login", `腾讯云挑战已解析：${used.join(" + ")} = ${total}；sid=${sid}`);

  // 与页面写法一致：__tst_status 值以 # 结尾
  return [
    { name: "__tst_status", value: `${total}#` },
    { name: "EO_Bot_Ssid", value: String(sid) },
  ];
}

/** 从 HTML 里抠出挑战脚本（页面只有这一处 script）。 */
function extractChallengeScript(html) {
  const text = String(html || "");
  const match = text.match(/<script[^>]*>([\s\S]*?)<\/script>/i);
  if (!match) return null;
  const script = match[1].trim();
  // 只认「真的在解挑战」的脚本，避免把普通页面脚本当挑战处理
  if (!script || !script.includes("__tst_status")) return null;
  return script;
}

/**
 * 拿到通过挑战后的 cookie 串。
 *
 * 与浏览器行为一致：请求页面 → 若回的是挑战页就解析出 cookie →
 * 带上它重发 → 直到拿到真页面。
 *
 * @returns {Promise<{cookie: string, html: string}>}
 */
export async function solveTencentChallenge({ url = LOGIN_URL } = {}) {
  const check = checkOutboundUrl(url, { allowPrivateBypass: true });
  if (!check.ok) throw new Error(`地址不被允许：${check.reason}`);

  const jar = new Map();
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const cookieHeader = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await directFetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
    });
    // 上游 Set-Cookie 一并收下（挑战之外的会话 cookie）
    for (const raw of res.headers.getSetCookie?.() || []) {
      const pair = String(raw).split(";")[0];
      const at = pair.indexOf("=");
      if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
    const html = await res.text();

    const script = extractChallengeScript(html);
    if (!script) {
      return {
        cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; "),
        html,
      };
    }

    let cookies;
    try {
      cookies = solveTencentChallengeScript(script);
    } catch (err) {
      logWarn("login", `腾讯云挑战解析失败：${err?.message || err}`);
      throw err;
    }
    for (const { name, value } of cookies) jar.set(name, value);
  }

  // 轮数用尽仍在挑战：如实报错，绝不把挑战页当成功
  throw new Error(`腾讯云反爬挑战未通过（已重试 ${MAX_ROUNDS} 次）`);
}
