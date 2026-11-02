import { importAccount } from "./accounts-service.js";
import { logInfo, logWarn } from "../../gateway/logbuf.js";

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
        const input = result.account || result;
        const account = await importAccount(input);
        finish(flowId, state, {
          status: "success",
          account,
          message: "登录成功，账号已保存",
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
  const account = await importAccount(accountInput);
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
