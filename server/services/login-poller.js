import { importAccount } from "./accounts-service.js";
import { logInfo, logWarn } from "../../gateway/logbuf.js";
import { currentLoginRelayId } from "../../net/login-scope.js";

/**
 * ZCode：登录后立刻领取免费套餐，再按领取结果补建套餐账号。
 *
 * ── 为什么是「先领再查」（2026-11-04）──────────────────────────
 * 上游的 billing/preview 会列出**当前可领**的套餐（俗称"领鸡蛋"），
 * 领完这些套餐才会出现在 billing/balance 的 planDetails 里。
 * 所以顺序必须是：领取 → 重查套餐 → 展开账号记录。
 * 反过来（先查后领）会导致刚领到的套餐这次登录看不到。
 *
 * ── 为什么对「没有套餐」的账号也要领 ───────────────────────────
 * zcodeClaimTask 内部会先查 billing/current：若套餐仍在期就返回
 * 「无需领取」；否则走 preview → claim。没有套餐的账号正是走后一条路，
 * 所以无条件调用它即可覆盖两种情况，无需在这里判断。
 *
 * 本函数只在登录流程内调用，失败由调用方吞掉并记日志，不影响登录结果。
 */
async function claimAndExpandZcodePlans(imported, state) {
  if (!Array.isArray(imported) || imported.length === 0) return;
  // 只处理 zcode 家族；其它渠道直接返回
  if (!String(imported[0]?.provider || "").startsWith("zcode")) return;

  // ── 取 Coding Plan JWT（2026-11-04）────────────────────────────
  // Z.AI 登录成功后 access_token 会被**兑换成平台 API Key**（x-api-key，
  // 见 accounts/login-flows.js 的 exchangeZaiApiKey 分支）。而
  // zcodeClaimTask / zcodeQuota 内部第一件事就是
  //   if (String(token).split(".").length !== 3) return { status: "skipped" }
  // —— 用 API Key 去领只会空转。
  //
  // JWT 现在存在主账号 meta.planToken（不单独建账号，见 login-flows 的注释）。
  // 兜底：套餐账号的 accessToken 本身就是 JWT（login-flows 展开时写入），
  // 老账号里也可能有。
  const primary = imported[0];
  const planToken = String(primary?.meta?.planToken || "").trim()
    || (imported.find((a) => String(a?.accessToken || "").split(".").length === 3)?.accessToken ?? "");
  if (!planToken) {
    // 纯 API Key 账号（BigModel 手动导入等）：既领不了也查不到套餐，
    // 如实记一条日志，不要静默跳过让人以为已处理。
    logInfo("zcode", "登录后跳过领取：账号没有 Coding Plan JWT（API Key 通道不支持套餐领取）");
    return;
  }
  const meta = { ...(primary.meta || {}) };

  const { zcodeClaimTask } = await import("../../accounts/tasks.js");
  const claim = await zcodeClaimTask(planToken, meta);
  logInfo("zcode", `登录后领取：${claim?.status || "?"} ${claim?.message || ""}`.trim());

  // 领取后重查套餐：把新领到的套餐补成账号记录
  const { zcodeQuota } = await import("./quota-service.js");
  let planDetails = [];
  try {
    const quota = await zcodeQuota(primary, planToken);
    planDetails = Array.isArray(quota?.planDetails) ? quota.planDetails : [];
  } catch (err) {
    logWarn("zcode", `登录后重查套餐失败：${err?.message || err}`);
    return;
  }

  // 已存在的 provider 不重复建（登录流程建过主账号 + 已知套餐）
  const existing = new Set(imported.map((a) => a.provider));
  // 只补建真正的「套餐型」渠道；zcode-zai / zcode-bigmodel 是平台入口，
  // 登录流程已经建过，不该因为套餐列表里出现同名项而重复。
  const PLAN_PROVIDERS = new Set(["zcode-start-plan", "zcode-offpeak", "zcode-highspeed"]);

  // ── 库里已有的账号要复用，不能重复建（2026-11-04）───────────────
  // importAccount 是 read→append→write，没有「同 provider 去重」——
  // 只有 replaceId / 重登标记才走更新分支。若不做这层检查，
  // 用户每重登一次就会多出一条同套餐账号（1 个号变成 4 条、8 条…）。
  // 判据：同一 provider + 同一 userId（zcode 家族的身份键）。
  const { readAccounts } = await import("../../accounts/store.js");
  let stored = [];
  try {
    stored = await readAccounts();
  } catch {
    stored = [];
  }
  const userId = String(meta.userId || "").trim();
  const knownByProvider = new Map();
  for (const acc of stored) {
    if (!String(acc.provider || "").startsWith("zcode")) continue;
    // 有 userId 时必须同号；没有就只按 provider 判（单账号部署下的保守处理）
    const accUserId = String(acc.meta?.userId || "").trim();
    if (userId && accUserId && accUserId !== userId) continue;
    if (!knownByProvider.has(acc.provider)) knownByProvider.set(acc.provider, acc.id);
  }

  for (const detail of planDetails) {
    const provider = String(detail?.providerId || "");
    if (!provider || existing.has(provider)) continue;
    if (!PLAN_PROVIDERS.has(provider)) continue;
    // 库里已有同号同套餐 → 原地更新（replaceId），不新建。
    // 这正是「重登不该产生重复账号」的关键一步。
    const reuseId = knownByProvider.get(provider) || null;
    try {
      const created = await importAccount(
        {
          provider,
          accessToken: primary.accessToken,
          refreshToken: null,
          expiresIn: 86400,
          label: reuseId
            ? undefined // 复用时不改用户改过的备注
            : `${primary.label || "ZCode"} · ${detail.name || provider}`,
          relayId: state?.relayId ?? undefined,
          meta: {
            ...meta,
            authStyle: "bearer",
            planName: detail.name || provider,
            planEndpoint: detail.endpoint || null,
            loginVia: "zcode-post-claim",
          },
        },
        reuseId ? { replaceId: reuseId } : {},
      );
      imported.push(created);
      existing.add(provider);
      logInfo("zcode", `登录后${reuseId ? "更新" : "补建"}套餐账号：${detail.name || provider}`);
    } catch (err) {
      logWarn("zcode", `补建套餐账号失败（${provider}）：${err?.message || err}`);
    }
  }
}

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
        // ── ZCode：登录成功后立即领免费套餐（2026-11-04）─────────────
        // 用户要求「不管账号有没有套餐都要帮我领取，领取完再获取他有几种套餐」。
        //
        // 为什么放在这里而不是注册成定时任务：
        //   zcodeClaimTask 只在**账号已存在**时才会被定时器跑到，新登录的账号
        //   要等下一次调度；而领取本身是「领新套餐」的行为，登录当刻最该做。
        //   两者不冲突：定时任务继续兜底每日领取，这里只做登录后的即时补领。
        //
        // 领取完再重查套餐：领到的免费套餐会出现在 planDetails 里，此时新建
        // 对应账号记录，用户登录完就能直接看到「这个号现在有几个套餐」。
        try {
          await claimAndExpandZcodePlans(imported, state);
        } catch (err) {
          // 领取失败不影响登录结果，只在日志留痕
          logWarn("zcode", `登录后领取免费套餐失败：${err?.message || err}`);
        }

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
      // ★ 扫码型渠道（豆包）会在轮询里**自动换新码**：把新二维码与到期时刻带出去，
      //   弹层才能把图换掉、显示倒计时（见 gateway/doubao-work.js 的 refreshQr）。
      //   其它渠道不带这两个字段 → 行为与以前完全一致。
      if (result?.qrUrl) state.qrUrl = result.qrUrl;
      if (result?.expiresAt) state.expiresAt = result.expiresAt;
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
