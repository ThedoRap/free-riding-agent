import { AsyncLocalStorage } from "node:async_hooks";

/**
 * 上游调用出网通道作用域（2026-11-04）。
 *
 * ── 为什么用 AsyncLocalStorage 而不是改 26 个适配器签名 ──────────────
 * `gateway/` 下的专用通道适配器（antigravity / trae / qoder / codearts /
 * officeace / orcaterm / cline / kuku / monkeycode / commandcode / accio /
 * xiaohuanxiong / dumate / teleagent / autoclaw / kimiwork / catpaw /
 * codex / museweb …）全部直接调用 `directFetch(url, init)`，没有一个接收
 * 中继参数。若逐个加 `account` / `relay` 形参，改动面 = 26 个文件 × 每个
 * 多个调用点，且适配器内部还有跨私有函数的传递，漏一处就是「绑了中继但
 * 某个子请求仍然直连」的隐性 bug。
 *
 * 复用登录流程已有的同一套机制（net/login-scope.js）即可：directFetch
 * 在发出前先查当前异步链路的覆盖通道，命中就走中继。适配器一行不用改，
 * 作用域内所有出站请求（含动态 import 的子模块）自动统一。
 *
 * ── 与 login-scope 的分工与优先级 ───────────────────────────────
 * login-scope   服务「登录流程」（OAuth state/token/refresh），固定直连。
 * relay-scope   服务「聊天与用量」。
 * 两者可以同时存在，优先级在 direct-fetch.js 里显式定义：**登录作用域胜**。
 *   理由：登录流程里有「回环回调型 OAuth」这种必须让网关自己收 302 的场景
 *   （Accio / CodeArts / Antigravity），它的出网语义与聊天不同；且登录的
 *   中继绑定由面板「登录出网通道」单独管，不该被同一次请求里的聊天绑定
 *   劫持。反过来，聊天作用域内不会跑登录，冲突只在「登录后立刻发起一次
 *   用量查询」这类链路上出现，此时按登录优先也符合直觉。
 *
 * ── 本模块不 import direct-fetch ────────────────────────────────
 * direct-fetch 会 import 本模块读作用域；本模块若再 import direct-fetch
 * 就成环。因此这里只做状态存取，通道解析（relayId → relayFetch）在
 * gateway/upstream.js 完成。
 */

const als = new AsyncLocalStorage();

/**
 * 在指定出网通道内执行 fn。
 * @param {((url: string, init?: object) => Promise<Response>) | null} fetchFn
 *        中继 fetcher；null = 直连（作用域存在但不覆盖，用于显式声明「本次不走中继」）。
 * @param {Function} fn 实际执行的上游调用。
 * @param {{ relayId?: string|null, provider?: string }} [meta] 作用域元信息，供日志读取。
 */
export function runWithRelayFetch(fetchFn, fn, meta = {}) {
  return als.run(
    {
      fetchFn: fetchFn || null,
      relayId: meta.relayId ?? null,
      provider: meta.provider || "",
      signal: meta.signal || null,
    },
    fn,
  );
}

/** 当前异步链路的上游出网覆盖通道；未在作用域内返回 null。 */
export function currentUpstreamFetch() {
  return als.getStore()?.fetchFn || null;
}

/** 当前异步链路的客户端/请求中止信号；未在作用域内或未传入时返回 null。 */
export function currentUpstreamSignal() {
  return als.getStore()?.signal || null;
}

/** 当前异步链路绑定的中继 ID；未在作用域内返回 undefined。 */
export function currentUpstreamRelayId() {
  return als.getStore()?.relayId;
}

/** 当前是否身处上游出网作用域（含「显式直连」的空通道作用域）。 */
export function inUpstreamScope() {
  return als.getStore() !== undefined;
}
