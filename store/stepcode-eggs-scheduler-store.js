import { join } from "node:path";
import { promises as fsp } from "node:fs";
import { randomBytes } from "node:crypto";
import { gatewayDir, readJsonStrict, withLock, ensureDir } from "./fs-common.js";
import { logWarn } from "../gateway/logbuf.js";

/**
 * StepCode 额度活动（鸡蛋）：每个账号独立的场次盯守状态。
 *
 * 字段：
 *   nextAt            下一次场次的毫秒时刻（上游 next_slot_at 经 server_time 偏移修正）
 *   stoppedDate       「今天不用再查」的本地日期
 *   lastQueryAt       最近一次状态查询的毫秒时刻（10 分钟节流）
 *   lastMessage / lastStatus
 *   countersHourKey   计数所属小时窗（YYYY-MM-DDTHH，SCHEDULE_TIMEZONE）
 *   queriesThisHour / attemptsThisHour
 *
 * ── 与 workbuddy-travel-scheduler-store 的重复代码
 *   两者的锁内读改写骨架相同，但**字段与业务语义没有共性**（旅行是
 *   nextAt/retryCount/stoppedDate，本文件是小时计数 + 场次）—— 抽一个
 *   通用 `updateJsonStateAccount(file, id, patch)` helper 会把两边的业务键
 *   搬进通用层，反而更难读。按审查 P2-2 的「抽不动的写明原因」处理：
 *   只复用 fs-common 的锁与原子写（已是公共层），不另造抽象。
 *
 * ── 损坏降级（P2-2）
 *   `readJsonStrict` 对损坏 JSON 抛 StoreCorruptError；盯守状态是**可重建的
 *   缓存**（下一轮 tick 从 accounts + 上游重新算），损坏时降级为空状态 + 一条
 *   warn，不能把整个调度器拖死。
 */

export const STEPCODE_EGGS_STATE_FILE = () => join(gatewayDir(), "stepcode-eggs-scheduler.json");

/**
 * 原子写 + EPERM/EBUSY 有界重试（复审 P1-A）。
 *
 * 为什么只在本文件做：共享的 `store/fs-common.js::writeJsonAtomic` 是**所有
 * 存储**的共用原语，改它超出本批范围。而盯守状态是高频写的缓存，Windows 上
 * `rename` 偶发 EPERM 会让状态静默丢失（后台任务 catch 吞掉 → 测试等不到）。
 * 这里做 5 次 × 25ms 退避，只重试 EPERM/EBUSY/EACCES；其它错误原样抛。
 * 重试耗尽 → 一条 warn + 抛出（调用方记失败，不无限重试）。
 */
let stepcodeEggsWriteImpl = null;

/**
 * 原子写实现（可由测试替身包装）：`writeImpl(filePath, text)`。
 * 生产 = tmp + rename（带重试）；测试可注入「前 N 次抛 EPERM」的替身。
 * 重试只针对 EPERM/EBUSY/EACCES；其它错误立即抛出。
 */
async function writeStepcodeEggsStateAtomic(data) {
  const filePath = STEPCODE_EGGS_STATE_FILE();
  const text = JSON.stringify(data, null, 2);
  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      if (stepcodeEggsWriteImpl) {
        // 替身负责「真实写 + 注入失败」（测试用临时目录落盘）
        await stepcodeEggsWriteImpl(filePath, text);
      } else {
        // ★ 第四轮（复审 P2-5）：① 失败分支必须清掉自己的 tmp（否则一次失败写会
        //   留下最多 5 个 .tmp 残留）；② 落盘前对齐共享 writeJsonAtomic 的 0600
        //   权限口径（POSIX；Windows 上 chmod 是 no-op，与共享实现同款）。
        const tmp = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
        try {
          await ensureDir();
          await fsp.writeFile(tmp, text, "utf8");
          await fsp.chmod(tmp, 0o600).catch(() => {});
          await fsp.rename(tmp, filePath);
        } catch (err) {
          await fsp.unlink(tmp).catch(() => {});
          throw err;
        }
      }
      return;
    } catch (err) {
      lastError = err;
      if (err?.code !== "EPERM" && err?.code !== "EBUSY" && err?.code !== "EACCES") throw err;
      // ★ 第四轮（复审 P2-1）：退避定时器**不要** unref。25ms 的有界等待不会
      //   吊住进程；而 unref 会在「没有别的 handle」的短命进程（CLI / 一次性
      //   脚本 / 测试）里让进程直接以 unsettled top-level await 退出，重试被
      //   静默放弃、写入根本没发生（审查员探针实测）。
      if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  logWarn("tasks", `StepCode 盯守状态写入失败（rename 已重试 5 次）：${lastError?.message || lastError}`);
  throw lastError || new Error("StepCode 盯守状态写入失败");
}

/**
 * 仅供测试：替换写入器（模拟 rename 偶发 EPERM / 永久失败）。
 * 传入函数接收 `(filePath, text)`，应以真实原子写落盘（测试里用
 * 临时目录），失败时抛带 `code` 的错误。
 */
export function __setStepcodeEggsWriterForTest(fn) {
  if (process.env.NODE_ENV !== "test") throw new Error("__setStepcodeEggsWriterForTest 仅在 NODE_ENV=test 下可用");
  stepcodeEggsWriteImpl = fn || null;
}

export async function readStepcodeEggsState() {
  let data = null;
  try {
    data = await readJsonStrict(STEPCODE_EGGS_STATE_FILE());
  } catch (err) {
    // 损坏 → 空状态（可重建）；其它 IO 错误也降级，绝不能掀掉调度 tick
    logWarn("tasks", `StepCode 盯守状态不可读，已按空状态继续：${err?.message || err}`);
    data = null;
  }
  const accounts = data && typeof data.accounts === "object" && data.accounts ? data.accounts : {};
  return { accounts: { ...accounts } };
}

export async function updateStepcodeEggsAccount(accountId, patch) {
  await withLock("stepcode-eggs-scheduler.json", async () => {
    const state = await readStepcodeEggsState();
    state.accounts[accountId] = {
      ...(state.accounts[accountId] || {}),
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    await writeStepcodeEggsStateAtomic({
      version: 1,
      accounts: state.accounts,
    });
  });
}

/**
 * 锁内「读最新行 → mutate(row) → 合并 patch」。
 * `mutate` 返回 `{ patch, result, drop }`；`drop === true` 表示不落盘（例如
 * 预留额度为 0）。返回 `{ result, patch, applied }`。
 */
export async function updateStepcodeEggsAccountLocked(accountId, mutate) {
  return withLock("stepcode-eggs-scheduler.json", async () => {
    const state = await readStepcodeEggsState();
    const row = state.accounts[accountId] || {};
    const outcome = await mutate({ ...row });
    if (!outcome || outcome.drop === true) {
      return { result: outcome?.result, patch: null, applied: false };
    }
    state.accounts[accountId] = {
      ...row,
      ...(outcome.patch || {}),
      updatedAt: new Date().toISOString(),
    };
    await writeStepcodeEggsStateAtomic({
      version: 1,
      accounts: state.accounts,
    });
    return { result: outcome.result, patch: outcome.patch || {}, applied: true };
  });
}
