import { readAccounts, writeAccounts, keyringKey, openOAuth, applyRefreshResult } from "../../accounts/store.js";
import { providerMeta } from "../../accounts/providers.js";
import { refreshToken, refreshMeta } from "../../accounts/refresh.js";
import { isTokenExpired } from "../../accounts/selection.js";
import {
  checkinCn,
  claimCompensationCn,
  probeIntl,
  minimaxSignin,
  xiaohuanxiongCheckinTask,
  xiaohuanxiongDesktopRewardTask,
  loomyCheckinTask,
  officeAceCheckinTask,
  officeAceTrialTask,
  traeCheckinTask,
  qoderTasks,
  zcodeClaimTask,
  dumateCheckinTask,
  doubaoWorkCheckinTask,
  doubaoWorkAutoTasksTask,
  teleagentCheckinTask,
  autoclawCheckinTask,
  kukuCheckinTask,
  codeartsCheckinTask,
} from "../../accounts/tasks.js";
import { catpawTasks } from "../../accounts/login-flows.js";
import { logInfo, logWarn } from "../../gateway/logbuf.js";
import { appendTaskLog } from "../../gateway/task-log.js";
import { readConfig } from "../../config/settings-store.js";
import { readSchedulerState, markTaskRun } from "../../store/task-scheduler-store.js";
import { readWorkbuddyTravelState, updateWorkbuddyTravelAccount } from "../../store/workbuddy-travel-scheduler-store.js";
import { loginFetchByRelayId, runWithLoginFetch } from "../../net/login-scope.js";
import {
  TASK_DEFINITIONS,
  defaultTaskTimes,
  isLegacyDefaultTime,
  normalizeTaskTime,
  timeToMinutes,
} from "./task-definitions.js";
// ★ 默认时刻常量来自 settings-service（它拥有这个配置项）。
//   这里静态 import 会让 settings-service 整个模块（含 panel-auth-service / rtk/*）
//   在调度器加载时就被拉起 —— 那是既有的事实（本文件早已依赖它），
//   而 runModelRefreshAutoTick 里的 `import("./settings-service.js")` 只是模块缓存命中。
//   已验证：settings-service 的依赖链不引用 tasks-service，无循环依赖。
import { DEFAULT_MODEL_REFRESH_TIME } from "./settings-service.js";

/**
 * 账号任务服务：按 provider family/channel 分派签到、领取、活跃会话。
 * 任务结果写入 account.lastTasks，供 UI 展示；串行执行，避免同时打上游。
 */

let running = false;

/** 统一任务结果里的积分字段，并把积分补进消息（账号卡/控制台共用）。 */
export function normalizeTaskResult(value) {
  const rawPoints = Number(value?.points ?? value?.rewardPoints ?? value?.reward_points);
  const points = Number.isFinite(rawPoints) && rawPoints > 0 ? rawPoints : null;
  let message = value?.message || value?.status || "";
  if (points != null && !/积分/.test(message)) message = `${message} +${points} 积分`;
  if (points != null && value && typeof value === "object") value.message = message;
  return { value, points, message };
}

async function ensureToken(account, accounts) {
  const oauth = openOAuth(keyringKey(), account.oauth);
  if (isTokenExpired(account.oauth) && oauth.refreshToken) {
    const refreshed = await refreshToken(account.provider, oauth.refreshToken, undefined, refreshMeta(account, oauth.accessToken));
    if (refreshed) {
      // oauth 与 metaPatch 必须一起落：CodeArts 的凭据块在 meta 里，只写 oauth
      // 会留下已被消费的旧 refresh token → 下次刷新 STS5.1806。
      applyRefreshResult(account, refreshed);
      // refreshToken 的网络往返期间，其它账号可能已被并发写过（维护服务 /
      // 请求路径 401 强刷）。旧快照整写会把它们冲掉——重读后只合并本账号。
      const latest = await readAccounts();
      const target = latest.find((a) => a.id === account.id);
      if (target) {
        target.oauth = account.oauth;
        if (account.meta) target.meta = account.meta;
        if (account.status === "valid") target.status = "valid";
        await writeAccounts(latest);
      }
      return refreshed.accessToken;
    }
  }
  return oauth.accessToken;
}

function workbuddyUid(token, meta = {}) {
  const direct = String(meta.uid || meta.userId || "");
  if (direct) return direct;
  try {
    const part = String(token).split(".")[1];
    if (!part) return "";
    const claims = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return String(claims.sub || claims.uid || claims.user_id || "");
  } catch {
    return "";
  }
}

export async function runTasksForAccount(account, options = {}) {
  const fetchFn = await loginFetchByRelayId(account.relayId);
  return runWithLoginFetch(fetchFn, () => runTasksForAccountScoped(account, options), account.relayId || null);
}

async function runTasksForAccountScoped(account, { tasks = null, trigger = "manual" } = {}) {
  const meta = providerMeta(account.provider);
  const family = meta?.family;
  const wanted = tasks ? new Set(tasks) : null;
  const result = { accountId: account.id, provider: account.provider, tasks: {} };
  const label = account.label || "";

  const logTask = (task, status, message, latencyMs, error = "", points = null) =>
    appendTaskLog({
      trigger,
      accountId: account.id,
      provider: account.provider,
      family,
      label,
      task,
      status,
      message,
      latencyMs,
      error,
      points,
    });

  /**
   * 任务失败时判断「是不是登录态失效」，是就自动续期并重试一次。
   *
   * ── 为什么要这样（2026-11-05）────────────────────────────────
   * 用户反馈「AutoClaw 又不自动续签，每次都需要手动刷新」。
   *
   * 实测数据：3 个 autoclaw 账号签到全部返回 `AutoClaw Invalid token`，
   * 但用各自的 refresh_token 调续期接口**三个全部成功**。也就是说续期能力
   * 一直是好的，只是**从没被触发**。
   *
   * 根因：任务链路的 runTask 只把失败原样记进日志，完全没有
   * `credential_invalid` 分支。续期只在两条路径上发生：
   *   1. 选号时判断 token 临期（isTokenExpired）——但账号本地 expiresAt
   *      记的是 28 天后，上游却提前作废了，本地判断「还很有效」
   *   2. 用户手动点刷新
   * 所以「每天自动签到」在 token 被上游提前作废后必然一直失败，
   * 直到用户手动刷一次。这不是「没做自动续期」，是「没接上」。
   *
   * 判据用三种形态，覆盖各渠道的不同表达：
   *   · 返回值 status === "credential_invalid"（任务自己判定）
   *   · 抛出的错误 code === "credential_invalid"（AutoclawAuthError 等）
   *   · 文案含登录态失效关键词（上游只给一句话、没给结构化码时兜底）
   */
  const looksLikeAuthLost = (value, err) => {
    if (err?.code === "credential_invalid") return true;
    if (value?.status === "credential_invalid") return true;
    const text = String(value?.message || err?.message || "");
    // 注意 (?!时间)：上游也会说「token 过期时间还有 3 天」这种正常文案，
    // 不能当成失效。失效的措辞通常是「token 已过期 / token 过期了 / ...失效」。
    return /invalid token|登录态已失效|登录已失效|登录已过期|token\s*(已)?过期(?!时间)|unauthorized|请重新登录/i.test(text);
  };

  /**
   * 本次任务执行内是否已经续期过。
   *
   * 一个账号可能挂多个任务（如 codebuddy 的 checkin + compensation）。
   * 若每个任务失败都各续一次：①重复打上游 ②部分渠道会**轮换 refresh_token**
   * （旧值作废），第二次拿快照里的旧 rt 去刷必然失败。
   * 所以按账号维度记住已续期的结果，后续任务直接复用。
   */
  let renewedCredential = null; // { accessToken } | null

  /** 用账号自己的 refresh_token 续期，成功则写回库并返回新 accessToken。 */
  const renewAccountToken = async (target) => {
    if (!target) return null;
    // 本账号本轮已续过期：直接复用，不重复打上游
    if (renewedCredential?.accessToken) return renewedCredential.accessToken;
    try {
      const oauth = openOAuth(keyringKey(), target.oauth) || {};
      // refreshMeta 会把明文 accessToken 带进续期材料（部分渠道靠它换新）
      const meta = { ...refreshMeta(target, oauth.accessToken), ...(target.meta || {}) };
      const next = await refreshToken(
        target.provider,
        oauth.refreshToken || null,
        undefined,
        meta,
      );
      if (!next?.accessToken) return null;
      // 写回账号库：与「手动刷新」走同一条落盘路径，避免两套语义
      const accounts = await readAccounts();
      const live = accounts.find((a) => a.id === target.id);
      if (live) {
        applyRefreshResult(live, next);
        await writeAccounts(accounts);
        // 同步本地快照：后续任务再续期时用的是新的 refresh_token，
        // 否则会拿已被轮换作废的旧值去刷。
        target.oauth = live.oauth;
        if (live.meta) target.meta = live.meta;
      }
      renewedCredential = { accessToken: next.accessToken };
      logInfo("tasks", `任务前自动续期成功：${target.provider}/${target.label || target.id.slice(0, 8)}`);
      return next.accessToken;
    } catch (err) {
      logWarn("tasks", `任务前自动续期失败（${target.provider}）：${err?.message || err}`);
      return null;
    }
  };

  const runTask = async (task, fn) => {
    const startedAt = Date.now();
    /** 记一次结果并返回（成功/失败共用）。 */
    const settle = async (value) => {
      const status = value?.status || (value?.ok === false ? "failed" : "ok");
      const normalized = normalizeTaskResult(value);
      await logTask(task, status, normalized.message, Date.now() - startedAt, "", normalized.points);
      return value;
    };
    const failWith = async (message) => {
      await logTask(task, "failed", message, Date.now() - startedAt, message);
      return { status: "failed", message };
    };

    /**
     * 跑一次；若判定为登录态失效，自动续期后**再用新 token 重跑一次**。
     *
     * 重跑不需要改各任务的签名：任务函数通过闭包引用外层的 `token`，
     * 续期成功后我们把 `token` 重新赋值，它们自然拿到新的。
     * 每任务最多重跑一次（续期后仍失效就如实报错，避免打转）。
     */
    const runOnce = async () => {
      let value;
      try {
        value = await fn();
      } catch (err) {
        if (!looksLikeAuthLost(null, err)) throw err;
        // 抛错形态的登录态失效（AutoclawAuthError 等）
        const fresh = await renewAccountToken(target);
        if (!fresh) throw err;
        token = fresh;
        value = await fn();
        return { value, renewed: true };
      }
      if (!looksLikeAuthLost(value, null)) return { value, renewed: false };
      const fresh = await renewAccountToken(target);
      if (!fresh) return { value, renewed: false };
      token = fresh;
      return { value: await fn(), renewed: true };
    };

    try {
      const { value } = await runOnce();
      return await settle(value);
    } catch (err) {
      return await failWith(err?.message || String(err));
    }
  };

  const taskFamilies = new Set([
    "codebuddy",
    "catpaw",
    "minimax",
    "zcode",
    "xiaohuanxiong",
    "trae",
    "qoder",
    "dumate", "loomy", "officeace",
    "doubao",
    "teleagent",
    "autoclaw",
    "kuku",
    "codearts",
    // ★ 2026-11-22 修（审查 P0-1）：这里漏加 = lobsterai 的签到分支**永不可达**。
    //   本 Set 是门卫：不在其中的 family 直接 return「该 provider 暂无任务」，
    //   而下方的 `else if (family === "lobsterai")` 在门卫**之后**。
    //   ★ 这是「静态断言全绿、运行时死路」的典型：护栏只 grep
    //   `family === "lobsterai"` 这个字符串存在，分支不可达照样全绿。
    //   新增任何任务分支时，**必须同时把这个 family 加进本 Set**。
    "lobsterai",
  ]);
  if (!taskFamilies.has(family)) {
    result.tasks.skipped = { status: "skipped", message: "该 provider 暂无任务" };
    await logTask("skipped", "skipped", result.tasks.skipped.message, 0);
    return result;
  }

  const accounts = await readAccounts();
  const target = accounts.find((a) => a.id === account.id);
  if (!target) {
    result.tasks.error = { status: "failed", message: "账号不存在" };
    await logTask("error", "failed", result.tasks.error.message, 0);
    return result;
  }
  // 用 let：登录态失效时会自动续期并把新 token 写回这里，
  // 后续任务通过闭包拿到的是最新值（见 runTask 的 autoRenewAndRetry）。
  let token = await ensureToken(target, accounts);
  if (!token) {
    result.tasks.error = { status: "failed", message: "凭据不可用" };
    await logTask("error", "failed", result.tasks.error.message, 0);
    return result;
  }

  if (family === "catpaw") {
    if (!wanted || wanted.has("catpaw")) {
      result.tasks.catpaw = await runTask("catpaw", () => catpawTasks(token));
    }
  } else if (family === "minimax") {
    if (!wanted || wanted.has("minimaxSignin")) {
      result.tasks.minimaxSignin = await runTask("minimaxSignin", () => minimaxSignin(token));
    }
  } else if (family === "zcode") {
    if (!wanted || wanted.has("zcodeClaim")) {
      result.tasks.zcodeClaim = await runTask("zcodeClaim", () => zcodeClaimTask(token, target.meta || {}));
    }
  } else if (family === "xiaohuanxiong") {
    if (!wanted || wanted.has("xhxCheckin")) {
      result.tasks.xhxCheckin = await runTask("xhxCheckin", () => xiaohuanxiongCheckinTask(token));
    }
    // 桌面端登录奖励：以前只在显式点名 xhxDesktopReward 时才跑（`wanted && …`），
    // 于是默认的每日任务是**从来不会去领**的 —— 这跟「桌面端首次登录会送」的
    // 实际机制对不上。领取动作本身只是带桌面 UA 请求一次 setting_info，
    // 成本极低且按天幂等，所以改为和签到一样默认执行。
    if (!wanted || wanted.has("xhxDesktopReward")) {
      result.tasks.xhxDesktopReward = await runTask("xhxDesktopReward", () => xiaohuanxiongDesktopRewardTask(token));
    }
  } else if (family === "loomy") {
    // Loomy 的「签到」= 每日首次登录刷新赠送积分（上游没有独立签到接口）。
    if (!wanted || wanted.has("loomyCheckin")) {
      result.tasks.loomyCheckin = await runTask("loomyCheckin", () =>
        loomyCheckinTask(token, target.meta || {})
      );
    }
  } else if (family === "officeace") {
    // 带上 accountId：401 自愈换新临时凭据后要写回这个账号，否则网关重启
    // 又拿旧的 securityToken 去打、立刻 401（表现为「用一段时间就到期」）。
    const oaMeta = { ...(target.meta || {}), accountId: account.id };
    if (!wanted || wanted.has("officeaceCheckin")) {
      result.tasks.officeaceCheckin = await runTask("officeaceCheckin", () =>
        officeAceCheckinTask(token, oaMeta)
      );
    }
    // 个人体验版（首次登录赠送）：客户端 ensureTrialActivated 的服务端等价动作。
    // 已开通时幂等返回 already，不会重复下单。
    if (!wanted || wanted.has("officeaceTrial")) {
      result.tasks.officeaceTrial = await runTask("officeaceTrial", () =>
        officeAceTrialTask(token, oaMeta)
      );
    }
  } else if (family === "trae") {
    if (!wanted || wanted.has("traeCheckin")) {
      result.tasks.traeCheckin = await runTask("traeCheckin", () => traeCheckinTask(token, target.meta || {}));
    }
  } else if (family === "qoder") {
    if (!wanted || wanted.has("qoderTasks")) {
      result.tasks.qoderTasks = await runTask("qoderTasks", () => qoderTasks(token, target.meta || {}));
    }
  } else if (family === "dumate") {
    if (!wanted || wanted.has("dumateCheckin")) {
      result.tasks.dumateCheckin = await runTask("dumateCheckin", () => dumateCheckinTask(token));
    }
  } else if (family === "doubao") {
    if (!wanted || wanted.has("doubaoWorkCheckin")) {
      result.tasks.doubaoWorkCheckin = await runTask("doubaoWorkCheckin", () =>
        doubaoWorkCheckinTask(token, target.meta || {})
      );
    }
    if (!wanted || wanted.has("doubaoWorkAutoTasks")) {
      result.tasks.doubaoWorkAutoTasks = await runTask("doubaoWorkAutoTasks", () =>
        doubaoWorkAutoTasksTask(token, target.meta || {})
      );
    }
  } else if (family === "autoclaw") {
    if (!wanted || wanted.has("autoclawCheckin")) {
      result.tasks.autoclawCheckin = await runTask("autoclawCheckin", () =>
        autoclawCheckinTask(target.provider, token, target.meta || {})
      );
    }
  } else if (family === "teleagent") {
    if (!wanted || wanted.has("teleagentCheckin")) {
      result.tasks.teleagentCheckin = await runTask("teleagentCheckin", () =>
        teleagentCheckinTask(token, target.meta || {})
      );
    }
  } else if (family === "kuku") {
    if (!wanted || wanted.has("kukuCheckin")) {
      // accountId：签到前的 STOKEN 自愈结果要写回账号（否则重启后每次签到都重换）
      result.tasks.kukuCheckin = await runTask("kukuCheckin", () =>
        kukuCheckinTask(token, { accountId: target.id })
      );
    }
  } else if (family === "lobsterai") {
    // ★ 2026-11-22 新增：LobsterAI 每日签到（三步链 slot → context → check_in）。
    //   结果状态要如实区分：claimed / already / inactive / failed ——
    //   「今天已领」与「真出错」不能混为一谈，否则排障时会误判。
    if (!wanted || wanted.has("lobsteraiCheckin")) {
      result.tasks.lobsteraiCheckin = await runTask("lobsteraiCheckin", async () => {
        const { claimLobsteraiCheckin } = await import("../../gateway/lobsterai.js");
        const { directFetch } = await import("../../net/direct-fetch.js");
        const out = await claimLobsteraiCheckin(token, directFetch);
        if (out.status === "failed") throw new Error(out.message || "签到失败");
        return {
          status: out.status,
          message: out.message,
          ...(out.credits !== undefined ? { points: out.credits } : {}),
        };
      });
    }
  } else if (family === "codearts") {
    if (!wanted || wanted.has("codeartsWelfare")) {
      result.tasks.codeartsWelfare = await runTask("codeartsWelfare", () =>
        codeartsCheckinTask(token, target.meta || {})
      );
    }
  } else if (meta.channel === "cn") {
    if (!wanted || wanted.has("checkin")) {
      result.tasks.checkin = await runTask("checkin", () => checkinCn(token));
    }
    if (!wanted || wanted.has("compensation")) {
      result.tasks.compensation = await runTask("compensation", () => claimCompensationCn(token));
    }
    // ── 成长任务 / 猫猫旅行 / 开盒 也默认执行 ────────────────────
    // 用户反馈（2026-11）：「任务按钮只触发签到，其他不触发，正常应顺序触发全部」。
    //
    // 根因：这三个原来写的是 `if (wanted && wanted.has(...))` —— 只有调用方
    // **显式点名**才跑。而前端「立即执行」只传 `{ providers: [...] }`、不传 tasks，
    // 于是 wanted = null，三个任务全部被跳过，只跑了 checkin + compensation。
    // 定时调度同理（runAllTasks 不带 tasks）。
    //
    // 改成与上面两个一致：`!wanted || wanted.has(...)`。语义变为
    //   · 不点名（null）→ 全跑（手动「立即执行」与每日调度都属于这种情况）
    //   · 点名时 → 只跑被点到的
    // 三个任务内部本来就有幂等与前置检查（缺 uid 会 skipped、奖励已领会 no-op、
    // 旅行按上游到家时间判定），全跑不会造成重复领取。
    if (!wanted || wanted.has("workbuddyGrowth")) {
      result.tasks.workbuddyGrowth = await runTask("workbuddyGrowth", async () => {
        const { runWorkbuddyGrowth } = await import("../../gateway/workbuddy-growth.js");
        // uid 是事件里的 userId。账号 meta 里通常没有它 —— 实测它在 accessToken
        // 的 JWT `sub` 里（形如 uuid），meta 有就优先用 meta。
        let uid = String((target.meta && (target.meta.uid || target.meta.userId)) || "");
        if (!uid) {
          try {
            const part = String(token).split(".")[1];
            if (part) {
              const claims = JSON.parse(
                Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")
              );
              uid = String(claims.sub || claims.uid || claims.user_id || "");
            }
          } catch {
            uid = "";
          }
        }
        if (!uid) return { status: "skipped", message: "账号缺少 uid（JWT sub），无法构造事件身份" };
        const r = await runWorkbuddyGrowth(token, uid, {
          // 昵称/登录域进事件指纹
          nick: String((target.meta && (target.meta.nickname || target.meta.name)) || target.label || ""),
          domain: String((target.meta && target.meta.domain) || "copilot.tencent.com"),
        // 已完成奖励先补领；其余已映射任务全部按 accept→完成→claim 跑完。
        // 仅未知动态专家保留单轮 5 个硬顶，不再用 maxTasks=12 截断任务列表。
        });
        return {
          status: r.claimed > 0 ? "claimed" : "no-op",
          message: `候选 ${r.candidates} 个，领到 ${r.claimed} 个（+${r.credit} credit / +${r.energy} energy）`,
          points: r.credit || null,
          details: r.details,
        };
      });
    }
    if (!wanted || wanted.has("workbuddyTravel")) {
      result.tasks.workbuddyTravel = await runTask("workbuddyTravel", async () => {
        const { runWorkbuddyTravel } = await import("../../gateway/workbuddy-buddy.js");
        const uid = workbuddyUid(token, target.meta || {});
        if (!uid) return { status: "skipped", message: "账号缺少 uid（JWT sub），无法派出猫猫" };
        const r = await runWorkbuddyTravel(token, uid, {
          nick: String((target.meta && (target.meta.nickname || target.meta.name)) || target.label || ""),
          domain: String((target.meta && target.meta.domain) || "copilot.tencent.com"),
        });
        return { status: r.outcome, message: r.message, points: r.credit || null, details: r };
      });
    }
    if (!wanted || wanted.has("workbuddyGacha")) {
      result.tasks.workbuddyGacha = await runTask("workbuddyGacha", async () => {
        const { runWorkbuddyGacha } = await import("../../gateway/workbuddy-buddy.js");
        const uid = workbuddyUid(token, target.meta || {});
        if (!uid) return { status: "skipped", message: "账号缺少 uid（JWT sub），无法开盒" };
        const r = await runWorkbuddyGacha(token, uid, {
          nick: String((target.meta && (target.meta.nickname || target.meta.name)) || target.label || ""),
          domain: String((target.meta && target.meta.domain) || "copilot.tencent.com"),
        });
        return { status: r.outcome, message: r.message, points: r.credit || null, details: r };
      });
    }
  } else if (meta.channel === "intl") {
    if (!wanted || wanted.has("intlActive")) {
      result.tasks.intlActive = await runTask("intlActive", () => probeIntl(token, target.meta || {}));
    }
  }

  const latest = await readAccounts();
  const stored = latest.find((a) => a.id === account.id);
  if (stored) {
    // 顺序必须「旧值在前、新值在后」：原实现把 checkedAt 放在展开旧 lastTasks 之前，
    // 旧记录里的 checkedAt 会把刚写的时间覆盖回去，于是账号页永远显示第一次任务的时间
    // （线上实测：任务天天跑成功，UI 一直停在 10-18，用户据此以为签到没生效）。
    stored.lastTasks = {
      ...(stored.lastTasks || {}),
      ...result.tasks,
      checkedAt: new Date().toISOString(),
    };
    await writeAccounts(latest);
  }
  return result;
}

export async function runAllTasks({
  accountId = null,
  tasks = null,
  providers = null,
  trigger = "manual",
} = {}) {
  if (running) {
    const err = new Error("任务正在执行中");
    err.code = "task_busy";
    throw err;
  }
  running = true;
  try {
    const accounts = await readAccounts();
    const selected = accounts.filter((account) => {
      if (accountId && account.id !== accountId) return false;
      if (providers && !providers.includes(account.provider)) return false;
      return true;
    });
    const results = [];
    for (const account of selected) {
      try {
        results.push(await runTasksForAccount(account, { tasks, trigger }));
      } catch (err) {
        results.push({ accountId: account.id, provider: account.provider, error: err.message || String(err) });
      }
    }
    logInfo("tasks", `任务执行完成：${results.length} 个账号`);
    return results;
  } finally {
    running = false;
  }
}

export async function taskStatus() {
  const accounts = await readAccounts();
  return accounts.map((account) => ({
    id: account.id,
    provider: account.provider,
    label: account.label || "",
    lastTasks: account.lastTasks || null,
  }));
}

/** 当前自动任务计划：包含开关、每日时间与最近一次执行日期。 */
export async function getTaskSchedule() {
  const [config, state] = await Promise.all([readConfig(), readSchedulerState()]);
  const auto = config.autoTasks || {};
  const configuredTimes = config.autoTaskTimes || {};
  const defaults = defaultTaskTimes();
  // hidden 任务（渠道未充分测试）不展示；已存配置仍会被调度器正常执行
  //
  // ── 排序：按渠道家族分组，组内按执行时间 ────────────────────────
  // 用户反复要求「同一个渠道的排一起」，此前一直没做对：
  //   · 直接返回 TASK_DEFINITIONS 原序 —— 顺序取决于数组怎么写，
  //     task-definitions.js 里 CodeBuddy 的 7 个任务被拆在首尾
  //     （签到/补偿/活跃在开头，成长任务/猫猫旅行/Buddy 开盒在末尾），
  //     页面上就分成两段，中间夹着别的渠道。
  //   · 只按 label 排 —— 任务名的中文排序会打乱分组，
  //     「CodeBuddy CN 每日签到」和「CodeBuddy CN 成长任务」之间仍会插进别家。
  //
  // 现在用后端本来就下发的 family 字段分组（task-definitions.js 每条都带），
  // 组内按时间升序；arrivalDriven 的任务没有固定时间，排到组末。
  return TASK_DEFINITIONS.filter((task) => !task.hidden)
    .map((task) => ({
      key: task.key,
      label: task.label,
      providers: task.providers,
      // family 供前端分组展示与排序；缺失时回落首个 provider
      family: task.family || task.providers?.[0] || "",
      familyLabel: task.familyLabel || "",
      enabled: auto[task.key] === true,
      time: task.arrivalDriven ? null : resolveTaskTime(task.key, configuredTimes[task.key], defaults),
      ...(task.arrivalDriven ? { arrivalDriven: true } : {}),
      lastRun: state.runs[task.key] || null,
    }))
    .sort(compareScheduledTasks);
}

/**
 * 任务计划排序：渠道家族 → 执行时间 → 名称。
 *
 * 三级比较保证结果稳定：同 family 的任务必然连续，不会因为排序不稳定而跳动。
 * arrivalDriven 的任务没有固定执行时间（等上游返回），排到所属渠道的最后。
 */
function compareScheduledTasks(a, b) {
  const fa = String(a.family || "");
  const fb = String(b.family || "");
  if (fa !== fb) return fa.localeCompare(fb);

  const ta = a.arrivalDriven ? "99:99" : String(a.time || "99:99");
  const tb = b.arrivalDriven ? "99:99" : String(b.time || "99:99");
  if (ta !== tb) return ta.localeCompare(tb);

  return String(a.label || a.key).localeCompare(String(b.label || b.key), "zh-Hans-CN");
}

/**
 * 解析某个任务的实际执行时间。
 *
 * 必须和设置页 getSettings() 用同一套迁移规则：库里存着旧默认值（08:00 起）时视为
 * 「用户没改过」，改用新默认（00:10 起）。原实现只有 getSettings 走了迁移，
 * 调度器直接读原始配置——于是界面显示 00:10、实际 08:10 才跑，两边长期不一致
 * （线上实测：用户按 00:10 设了「凌晨开始」，实际每天早上八点才签到）。
 */
function resolveTaskTime(key, configured, defaults) {
  const time = normalizeTaskTime(configured);
  if (!time) return defaults[key];
  if (isLegacyDefaultTime(key, time)) return defaults[key];
  return time;
}

/**
 * 计划任务按「业务时区」判定，而不是服务器本地时区。
 *
 * 为什么必须这样：云服务器默认是 UTC。此前用 `getHours()` 取服务器本地时间，
 * 于是配置里的 00:10 实际在 UTC 00:10 触发 —— 对应北京时间 08:10，
 * 用户看到的就是「明明设成凌晨，却还是早上八点跑」。
 *
 * 默认按 Asia/Shanghai（用户配置时的心智时区），可用环境变量
 * TASK_TIMEZONE 覆盖（例：部署在 UTC 服务器但希望按 JST 跑）。
 */
const SCHEDULE_TIMEZONE = process.env.TASK_TIMEZONE || "Asia/Shanghai";

/** 取指定时区下的 { dateKey, minutes }。 */
export function scheduleClock(date = new Date(), timeZone = SCHEDULE_TIMEZONE) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(date);
  } catch {
    // 非法时区名：退回服务器本地时间，保证调度不至于完全停止
    const pad = (v) => String(v).padStart(2, "0");
    return {
      dateKey: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
      minutes: date.getHours() * 60 + date.getMinutes(),
    };
  }
  const get = (type) => parts.find((p) => p.type === type)?.value || "00";
  // Intl 在部分环境把 24 点表示为 "24"，归一到 0
  const hour = Number(get("hour")) % 24;
  return {
    dateKey: `${get("year")}-${get("month")}-${get("day")}`,
    minutes: hour * 60 + Number(get("minute")),
  };
}

function localDateString(date = new Date()) {
  return scheduleClock(date).dateKey;
}

const TRAVEL_RETRY_MS = 10 * 60_000;

/**
 * 猫猫旅行按每个账号自己的 arrive_at 驱动，不使用每日固定时刻。
 * 启动后先校准一次；失败只把该账号延后十分钟；达到日上限后次日自动恢复。
 */
export async function runWorkbuddyTravelAutoTick(now = new Date(), { run = runAllTasks } = {}) {
  const [config, state, accounts] = await Promise.all([
    readConfig(),
    readWorkbuddyTravelState(),
    readAccounts(),
  ]);
  if (config.autoTasks?.workbuddyTravel !== true) return [];
  const today = scheduleClock(now).dateKey;
  const nowMs = now.getTime();
  const due = accounts.filter((account) => {
    if (account.provider !== "codebuddy-cn" || account.enabled === false) return false;
    const scheduled = state.accounts[account.id];
    if (!scheduled) return true;
    if (scheduled.stoppedDate === today) return false;
    return !Number.isFinite(Number(scheduled.nextAt)) || Number(scheduled.nextAt) <= nowMs;
  });

  const ran = [];
  for (const account of due) {
    let results;
    try {
      results = await run({
        accountId: account.id,
        tasks: ["workbuddyTravel"],
        trigger: "travel-auto",
      });
    } catch (err) {
      if (err.code === "task_busy") break;
      const message = err.message || String(err);
      const noActiveBuddy = /no\s+active\s+buddy/i.test(message);
      await updateWorkbuddyTravelAccount(account.id, {
        nextAt: noActiveBuddy ? null : nowMs + TRAVEL_RETRY_MS,
        stoppedDate: noActiveBuddy ? today : null,
        lastError: message,
      });
      ran.push({ key: "workbuddyTravel", accountId: account.id, outcome: noActiveBuddy ? "no-active-buddy" : "failed", nextAt: noActiveBuddy ? null : nowMs + TRAVEL_RETRY_MS });
      continue;
    }

    const task = results?.[0]?.tasks?.workbuddyTravel;
    const details = task?.details || {};
    const message = String(task?.message || results?.[0]?.error || "旅行任务未返回结果");
    const dailyLimit = details.dailyLimitReached === true || /今日旅行次数已达上限|旅行次数已达上限/.test(message);
    const noActiveBuddy = details.noActiveBuddy === true || /no\s+active\s+buddy/i.test(message);
    const stopToday = dailyLimit || noActiveBuddy;
    const arrivalSeconds = Number(details.arriveAt);
    const arriveAtMs = Number.isFinite(arrivalSeconds) && arrivalSeconds > 0 ? arrivalSeconds * 1000 : null;
    const failed = !task || task.status === "failed" || details.outcome === "failed";
    // 日上限与 no active buddy 都停到明天；其它失败才十分钟后重试。
    const nextAt = stopToday ? null : (arriveAtMs || nowMs + TRAVEL_RETRY_MS);
    await updateWorkbuddyTravelAccount(account.id, {
      nextAt,
      stoppedDate: stopToday ? today : null,
      retryCount: failed ? Number(state.accounts[account.id]?.retryCount || 0) + 1 : 0,
      lastMessage: message,
      lastError: failed ? message : "",
    });
    ran.push({
      key: "workbuddyTravel",
      accountId: account.id,
      outcome: dailyLimit ? "daily-limit" : noActiveBuddy ? "no-active-buddy" : failed ? "failed" : task.status,
      nextAt,
    });
  }
  return ran;
}

/**
 * 固定时刻任务每天执行一次；旅行另按上游到家时间驱动。
 * 「今天」与「现在几点」都按 SCHEDULE_TIMEZONE 计算（默认 Asia/Shanghai）。
 */
export async function runSchedulerTick(now = new Date()) {
  const [config, state] = await Promise.all([readConfig(), readSchedulerState()]);
  const auto = config.autoTasks || {};
  const configuredTimes = config.autoTaskTimes || {};
  const defaults = defaultTaskTimes();
  const clock = scheduleClock(now);
  const today = clock.dateKey;
  const nowMinutes = clock.minutes;
  const due = [];

  for (const task of TASK_DEFINITIONS) {
    if (task.key === "workbuddyTravel") continue;
    if (auto[task.key] !== true) continue;
    const time = resolveTaskTime(task.key, configuredTimes[task.key], defaults);
    if (nowMinutes < timeToMinutes(time)) continue;
    if (state.runs[task.key] === today) continue;
    due.push({ task, time });
  }

  const ran = await runWorkbuddyTravelAutoTick(now);
  // 上游模型定时刷新：与 autoTasks 分开处理（全局操作，无账号维度）
  await runModelRefreshAutoTick(config, clock, ran);
  for (const { task, time } of due) {
    try {
      const results = await runAllTasks({
        tasks: [task.key],
        providers: task.providers,
        trigger: "scheduled",
      });
      await markTaskRun(task.key, today);
      ran.push({ key: task.key, time, accounts: results.length });
      await appendTaskLog({
        trigger: "scheduled",
        task: task.key,
        status: "scheduled",
        message: `计划 ${time} 触发，执行 ${results.length} 个账号`,
      });
      logInfo("tasks", `定时任务 ${task.label} 执行完成：${results.length} 个账号`);
    } catch (err) {
      if (err.code === "task_busy") {
        logWarn("tasks", `定时任务 ${task.label} 推迟：另一个任务正在执行`);
        await appendTaskLog({
          trigger: "scheduled",
          task: task.key,
          status: "deferred",
          message: "另一个任务正在执行，稍后重试",
        });
        break;
      }
      logWarn("tasks", `定时任务 ${task.label} 失败：${err.message || err}`);
      await markTaskRun(task.key, today);
      await appendTaskLog({
        trigger: "scheduled",
        task: task.key,
        status: "failed",
        message: err.message || String(err),
      });
    }
  }
  return ran;
}

let schedulerTimer = null;
let schedulerKick = null;

/**
 * 上游模型定时刷新（2026-11-18，用户需求「模型列表能不能设置个时间每天定时刷新上游模型」）。
 *
 * ── 为什么独立于 autoTasks
 *   TASK_DEFINITIONS 里的每个任务都是「按 provider 遍历账号」执行（签到/领积分），
 *   而刷新模型是**全局的**：refreshAllModels 自己扫所有渠道，没有账号维度。
 *   塞进去会让 runAllTasks 拿到空 providers，语义和错误处理都不对。
 *
 * ── 幂等
 *   用 config.modelRefreshLastRun（YYYY-MM-DD）记录最近一次自动执行的日期，
 *   与 task-scheduler.json 的 runs 同一思路：进程重启不会同一天重复刷。
 *   写回 config 用 saveSettings，避免直接碰配置文件。
 *
 * ── 失败处理
 *   上游个别渠道刷新失败不该让整轮失败 —— refreshAllModels 内部已经逐渠道
 *   收集结果，这里只记日志。失败时**不写 lastRun**，让下一次 tick 重试。
 */
/**
 * 模型刷新正在执行（防重入）。
 *
 * ── 为什么必须有（2026-11-18 审查 P1）
 *   scheduler 是裸 setInterval(60_000)，`run()` 没有「上一轮还没跑完」的守卫；
 *   而 refreshAllModels **串行扫全部渠道**，单渠道超时 20~30s，渠道一多一轮就
 *   超过 60s。于是下一个 tick 时三道闸门全过（lastRun 还没写）→ 并发堆叠
 *   多轮全量刷新，上游被打成筛子。手动「刷新上游」按钮也没有与定时互斥。
 *
 *   加一个模块级 in-flight 标志：这一轮没结束，下一轮直接跳过。
 *   注意不能用「跳过并记账」的方式 —— 那种写法在慢成功路径下仍会重叠。
 */
let modelRefreshInFlight = false;

/**
 * 失败退避：连续失败时不要每分钟重试。
 *
 * ── 为什么要退避（同一轮审查）
 *   原设计「全部失败不写 lastRun，下一分钟重试」在**瞬时**故障下是对的，
 *   但两类**永久性**失败会被无限重试：①该渠道唯一账号被禁用（正是本次新加的
 *   功能）→ 拿不到凭据 → ok:false；②unsupported 的内置渠道永远 skipped。
 *   叠加起来就是「每分钟一次全量刷新 + 每分钟一条 failed task-log」，
 *   task-log.jsonl 还没有轮转。实测最坏情况：一整天的日志风暴。
 *
 *   策略：连续失败 N 次后放弃当天（写 lastRun 消费配额），次日再试。
 *   瞬时故障通常 1~2 次内恢复，不会误杀。
 */
const MODEL_REFRESH_MAX_ATTEMPTS = 3;
let modelRefreshFailStreak = 0;

async function runModelRefreshAutoTick(config, clock, ran) {
  if (config.modelRefreshEnabled !== true) return;
  const time = normalizeTaskTime(config.modelRefreshTime) || DEFAULT_MODEL_REFRESH_TIME;
  if (clock.minutes < timeToMinutes(time)) return;
  if (config.modelRefreshLastRun === clock.dateKey) return;
  // 防重入：上一轮（可能超过一个 tick）还没结束
  if (modelRefreshInFlight) return;

  modelRefreshInFlight = true;
  try {
    const { refreshAllModels } = await import("./model-refresh-service.js");
    const results = await refreshAllModels({});
    // 「跳过」不算失败（unsupported 渠道本来就不支持动态刷新），
    // 否则内置渠道多的部署会永远 okCount===0，天天进失败分支。
    const attempted = results.filter((r) => r && !r.skipped);
    const okCount = attempted.filter((r) => r.ok !== false).length;
    const realFailed = attempted.filter((r) => r.ok === false);

    const allFailed = attempted.length > 0 && okCount === 0;
    if (allFailed) {
      modelRefreshFailStreak += 1;
      const giveUp = modelRefreshFailStreak >= MODEL_REFRESH_MAX_ATTEMPTS;
      logWarn("tasks", `上游模型定时刷新全部失败（${realFailed.length} 个渠道），第 ${modelRefreshFailStreak}/${MODEL_REFRESH_MAX_ATTEMPTS} 次${giveUp ? "，今天不再重试" : "，稍后重试"}`);
      await appendTaskLog({
        trigger: "scheduled",
        task: "modelRefresh",
        status: "failed",
        message: `计划 ${time} 触发，${realFailed.length} 个渠道全部失败（第 ${modelRefreshFailStreak} 次${giveUp ? "，已放弃今日" : ""}）：${realFailed.slice(0, 3).map((r) => r.provider).join(", ")}`,
      });
      if (giveUp) {
        // 消费掉今天的配额，避免每分钟重试到午夜
        const { saveSettings } = await import("./settings-service.js");
        await saveSettings({ modelRefreshLastRun: clock.dateKey });
        modelRefreshFailStreak = 0;
      }
      return;
    }

    modelRefreshFailStreak = 0;
    const { saveSettings } = await import("./settings-service.js");
    await saveSettings({ modelRefreshLastRun: clock.dateKey });
    ran.push({ key: "modelRefresh", time, accounts: 0, providers: okCount });
    await appendTaskLog({
      trigger: "scheduled",
      task: "modelRefresh",
      status: "scheduled",
      message: `计划 ${time} 触发，刷新 ${okCount} 个渠道${realFailed.length ? `（${realFailed.length} 个失败）` : ""}`,
    });
    logInfo("tasks", `上游模型定时刷新完成：${okCount} 个渠道成功${realFailed.length ? `，${realFailed.length} 个失败` : ""}`);
  } catch (err) {
    /**
     * ★ 2026-11-18 审查补：catch 路径也要有放弃上限。
     *
     * per-channel 失败会进 results 不 throw，所以常规故障已被上面的退避覆盖；
     * 但**持续性抛错**（accounts.json 结构损坏、磁盘故障导致 saveSettings 反复失败）
     * 会每分钟重试 + 每分钟一条日志，没有当日上限。
     * 这里复用同一计数器与上限：达到后消费当天配额，次日再试。
     */
    modelRefreshFailStreak += 1;
    const giveUp = modelRefreshFailStreak >= MODEL_REFRESH_MAX_ATTEMPTS;
    logWarn("tasks", `上游模型定时刷新失败（第 ${modelRefreshFailStreak}/${MODEL_REFRESH_MAX_ATTEMPTS} 次${giveUp ? "，今天不再重试" : ""}）：${err.message || err}`);
    await appendTaskLog({
      trigger: "scheduled",
      task: "modelRefresh",
      status: "failed",
      message: `${err.message || String(err)}（第 ${modelRefreshFailStreak} 次${giveUp ? "，已放弃今日" : ""}）`,
    });
    if (giveUp) {
      try {
        const { saveSettings } = await import("./settings-service.js");
        await saveSettings({ modelRefreshLastRun: clock.dateKey });
      } catch (saveErr) {
        // 连落盘都失败：记一条，但不再抛（否则 finally 之后的拒绝会被 setInterval 吞掉）
        logWarn("tasks", `模型定时刷新放弃标记落盘失败：${saveErr.message || saveErr}`);
      }
      modelRefreshFailStreak = 0;
    }
  } finally {
    modelRefreshInFlight = false;
  }
}

/**
 * 后台调度器：每分钟检查计划；只有 autoTasks 有任一项开启时才执行。
 * 默认关闭，避免在用户不知情时产生上游请求。
 */
export function startTaskScheduler({ tickMs = 60_000, initialDelayMs = 5_000 } = {}) {
  if (schedulerTimer) return schedulerTimer;
  const run = () => {
    runSchedulerTick().catch((err) => {
      logWarn("tasks", `定时任务检查失败：${err.message || err}`);
    });
  };
  schedulerTimer = setInterval(run, tickMs);
  schedulerTimer.unref?.();
  schedulerKick = setTimeout(run, initialDelayMs);
  schedulerKick.unref?.();
  return schedulerTimer;
}
