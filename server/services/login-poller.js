import { importAccount } from "./accounts-service.js";
import { logInfo, logWarn } from "../../gateway/logbuf.js";
import { currentLoginRelayId } from "../../net/login-scope.js";

/**
 * 登录轮询放到服务端执行。
 *
 * 浏览器后台标签会把 setTimeout 节流到分钟级；用户切到授权页后，页面里的
 * 2 秒轮询会停摆，导致「授权完成但账号一直不入池」。服务端定时器不受这个
 * 限制，授权完成后立即导入账号，前端只需读取结果。
 */

const jobs = new Map(); // flowId -> { status, account, message, attempts, startedAt, done }
const timers = new Map();
const RESULT_TTL_MS = 5 * 60 * 1000;

function nextDelay(ms) {
  const value = Number(ms) || 3000;
  return process.env.NODE_ENV === "test" ? Math.max(5, value) : Math.max(1000, value);
}

function finish(flowId, state, patch) {
  Object.assign(state, patch, { done: true });
  jobs.set(flowId, state);
  const timer = timers.get(flowId);
  if (timer) clearTimeout(timer);
  timers.delete(flowId);
  const cleanup = setTimeout(() => {
    if (jobs.get(flowId) === state) jobs.delete(flowId);
  }, RESULT_TTL_MS);
  cleanup.unref?.();
}

export function startLoginPolling({
  flowId,
  poll,
  intervalMs = 3000,
  timeoutMs = 10 * 60 * 1000,
  label = "登录",
}) {
  const state = {
    status: "pending",
    account: null,
    message: "等待浏览器授权…",
    attempts: 0,
    startedAt: Date.now(),
    done: false,
    // 把「登录时选的中继」固化进轮询状态（2026-11-04）。
    //
    // 为什么不用作用域自动继承：本函数由 handler 在作用域内调用，setTimeout 会
    // 继承上下文（已由 tests/relay-scope-timer.test.js 验证），理论上够用。
    // 但这条链路跨了「HTTP 请求 → 定时器 → 异步 importAccount」三段，任何一处
    // 被改成 unref/跨请求调用都会静默丢掉 relayId，表现为「登录时选了中继，
    // 账号却是直连」。显式记一份，落盘时优先用它，比依赖隐式继承稳。
    relayId: currentLoginRelayId() ?? null,
  };
  jobs.set(flowId, state);

  const tick = async () => {
    if (Date.now() - state.startedAt > timeoutMs) {
      finish(flowId, state, { status: "failed", message: "登录超时，请重新发起" });
      logWarn("oauth", `${label} 登录超时`);
      return;
    }
    try {
      state.attempts += 1;
      const result = await poll(flowId);
      if (result?.status === "success" || result?.status === "ready") {
        // ZCode 一次授权会返回 API Key 主账号 + 实际持有的多个套餐账号。
        // 必须顺序写：importAccount 是 read→append→write，并发会互相覆盖。
        const inputs = Array.isArray(result.accounts) && result.accounts.length
          ? result.accounts
          : [result.account || result];
        const imported = [];
        for (const input of inputs) {
          // 优先级：轮询结果自带 relayId（渠道显式指定）> start 时记下的选项。
          // 不依赖作用域在定时器里的隐式继承——跨三段异步后任何一处改动都可能丢。
          const merged = input?.relayId !== undefined
            ? input
            : { ...input, relayId: state.relayId ?? undefined };
          imported.push(await importAccount(merged));
        }
        const account = imported[0];
        finish(flowId, state, {
          status: "success",
          account,
          accounts: imported,
          message: imported.length > 1 ? `登录成功，已保存 ${imported.length} 个渠道账号` : "登录成功，账号已保存",
        });
        logInfo("oauth", `${label} 登录成功`);
        return;
      }
      if (result?.status === "needs-bind") {
        state.status = "needs-bind";
        state.data = result;
        state.message = result.message || "需要绑定手机号";
        const timer = timers.get(flowId);
        if (timer) clearTimeout(timer);
        timers.delete(flowId);
        return;
      }
      state.message = result?.message || "等待浏览器授权…";
    } catch (err) {
      const message = err.message || "登录失败";
      state.failures = (state.failures || 0) + 1;
      // 网络抖动不立刻判死；授权被拒绝/超时/字段缺失这类终态错误直接失败。
      const terminal = /拒绝|取消|超时|expired|denied|缺少|invalid|未返回/i.test(message);
      if (!terminal && state.failures < 3) {
        state.message = `等待授权（网络重试 ${state.failures}/3）`;
      } else {
        finish(flowId, state, { status: "failed", message });
        logWarn("oauth", `${label} 登录失败：${message}`);
        return;
      }
    }
    timers.set(flowId, setTimeout(tick, nextDelay(intervalMs)));
  };

  timers.set(flowId, setTimeout(tick, nextDelay(intervalMs)));
  return state;
}

export function getLoginPollingResult(flowId) {
  return jobs.get(flowId) || null;
}

/** 需要二次绑定（如微信未绑手机号）时，绑定完成后由调用方主动收尾。 */
export async function completeLoginPolling(flowId, accountInput) {
  const state = jobs.get(flowId);
  if (!state) {
    const err = new Error("登录会话不存在或已过期");
    err.code = "not_found";
    throw err;
  }
  // 同 startLoginPolling 的注释：显式带上登录时选的中继，不依赖作用域继承。
  const merged = accountInput?.relayId !== undefined
    ? accountInput
    : { ...accountInput, relayId: state.relayId ?? undefined };
  const account = await importAccount(merged);
  finish(flowId, state, {
    status: "success",
    account,
    message: "登录成功，账号已保存",
    data: null,
  });
  return account;
}

export function cancelLoginPolling(flowId) {
  const timer = timers.get(flowId);
  if (timer) clearTimeout(timer);
  timers.delete(flowId);
  jobs.delete(flowId);
}
