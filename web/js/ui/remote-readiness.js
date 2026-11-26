/**
 * 「网页内登录（远程浏览器）」能力缓存（登录体验批 W）。
 *
 * ── 为什么要有这一层，而不是在卡片里直接 fetch
 *   ① **只查一次**：DuMate 卡的每次状态推送（登录轮询、切标签页）都会整卡重渲染，
 *      卡片渲染是同步纯函数。若在那里发请求，一次登录能打出几十个
 *      `GET /api/accounts/remote/capabilities`。
 *      所以「渲染」只读缓存（`remoteReadinessOf()`），真正的请求由接入层
 *      （auth-modal-wire 的 primeRemoteReadiness）在卡片打开时踢一次。
 *   ② **失败即「不支持」**：查询失败、响应缺字段、字段类型不对 —— 一律归一成
 *      `{ ok: false, code: "unknown" }`，卡片据此显示「服务器暂不支持网页内登录」
 *      并默认选中「粘贴 Cookie」。查询失败绝不能让登录卡报错（那样用户连
 *      Cookie 都粘不了）。
 *   ③ **两种数据源同形**：服务端 `GET /api/accounts/remote/capabilities` 返回
 *      `{ readiness: { ok, code, browser, display }, providers: [...] }`；
 *      前端只关心 readiness 的 ok / code，其余原样留着供排障。
 */

import { apiGet } from "../core/api.js";

/** 归一后的能力形状：{ ok: boolean, code: string|null, ...原始字段 } */
let cached = null;
/** 在飞请求（并发渲染只发一次） */
let inflight = null;

/** 查询失败 / 响应形状不认识时的统一结果（卡片按「不支持」处理）。 */
export const UNKNOWN_READINESS = Object.freeze({ ok: false, code: "unknown" });

/**
 * 把能力接口的响应归一成 `{ ok, code }`。
 *
 * 容错点（都是真实可能的形态）：
 *   · `apiGet` 已经把信封剥成 data —— 传进来是 `{ readiness, providers }`
 *   · 但测试 / 将来别的调用方也可能直接传 readiness 本身
 *   · 完全拿不到 readiness（接口 404、老网关）→ unknown
 */
export function normalizeReadiness(raw) {
  const source = raw && typeof raw === "object" ? (raw.readiness ?? raw) : null;
  if (!source || typeof source !== "object") return { ...UNKNOWN_READINESS };
  if (source.ok === true) return { ok: true, code: null };
  const code = source.code == null ? "" : String(source.code).trim();
  return { ...source, ok: false, code: code || UNKNOWN_READINESS.code };
}

/** 同步读缓存：卡片渲染用。没查过返回 null（卡片显示「正在检查…」）。 */
export function remoteReadinessOf() {
  return cached;
}

/** 直接写缓存（测试 / 接入层拿到结果后回填）。 */
export function setRemoteReadiness(readiness) {
  cached = readiness ? normalizeReadiness(readiness) : null;
  return cached;
}

/** 清空缓存（测试用；也供将来「设置里改完再查一次」）。 */
export function resetRemoteReadiness() {
  cached = null;
  inflight = null;
}

/**
 * 查一次能力（带缓存与单飞）。
 *
 * ★ 失败也进缓存：否则每次重渲染都会重发请求，登录卡会持续打一个报错的接口。
 *   代价是「本次页面生命周期内不再重试」—— 要重试就 `resetRemoteReadiness()`
 *   后重新打开卡片；管理员开关这种低频变更不值得为它加轮询。
 *
 * @param {{apiGet?: Function}} [deps] 测试注入
 * @returns {Promise<{ok:boolean, code:string|null}>}
 */
export function ensureRemoteReadiness({ apiGet: get = apiGet } = {}) {
  if (cached) return Promise.resolve(cached);
  if (inflight) return inflight;
  // 同步发起（不在 then 里延后一拍）：调用方紧接着就能看到「已发出」，单飞语义才可断言。
  // get 同步抛错也要归一成 unknown —— 所以包一层 try。
  let request;
  try {
    request = Promise.resolve(get("/api/accounts/remote/capabilities"));
  } catch {
    request = Promise.reject(new Error("capabilities 请求未能发起"));
  }
  inflight = request
    .then((data) => {
      cached = normalizeReadiness(data);
      return cached;
    })
    .catch(() => {
      cached = { ...UNKNOWN_READINESS };
      return cached;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}
