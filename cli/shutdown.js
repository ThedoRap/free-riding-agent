/**
 * 网关关闭流程（可注入依赖，便于单测）。
 *
 * ── 为什么抽出来
 *   关闭逻辑原来是 `cli/serve.js` 里信号回调中的三行内联代码
 *   （`server.close(() => process.exit(0))` + 10 秒强退），没有任何落盘动作：
 *   `systemctl restart` 走 SIGTERM 时，最后 ≤3 秒的积分日表 / ≤5 秒的按日统计
 *   改动会直接丢（见 store/credit-daily-store.js 的「代价」注释）。
 *   而 Windows 上给子进程发 SIGTERM 走不到信号处理函数，端到端测不了 ——
 *   所以流程必须是一个普通函数，信号回调只负责调它。
 *
 * ── 顺序（不可交换）
 *   ① 先起强退定时器 —— flush 卡住也要能退；
 *   ② 逐个 flush 节流写入器（每个单独 try：任一抛错 / reject 都不阻止关闭）；
 *   ③ `server.close()` 等回调（抛错 / 永不回调都不阻止关闭）；
 *   ④ `exit(0)`。
 *
 * `forceExitMs` 到点时直接 `exit(0)`，不再等待 ②③。
 *
 * ── flush 的对象（为什么请求日志压实也算进来）
 *   `flushCreditDaily()` / `flushDailyStats()` 是本进程攒下的增量，必须刷。
 *   请求日志的 `flushRequestLogCompaction()` 也一并调：它**只等已经登记的**
 *   后台压实任务（`pendingCompacts`）跑完，不新起任务 —— 新的压实由
 *   `appendRequest` 走 `scheduleCompact()` 登记，而那段在 `NODE_ENV=test` 下
 *   直接早退。也就是说关闭时它不会去做「重写大文件」的重活，只是把已经在跑的
 *   那一个等完（否则它的临时文件可能落在关闭过程中的目录里）。
 *   它排在最前：压实会重写日志分片，先等完再刷聚合。
 *
 * @param {object} deps
 * @param {{ close: (cb?: (err?: Error) => void) => void }} deps.server
 * @param {Array<() => Promise<unknown>|unknown>} [deps.flushers] 依次调用的落盘函数
 * @param {(code: number) => void} [deps.exit] 退出实现（测试注入）
 * @param {number} [deps.forceExitMs=10_000] 强退等待时长
 * @param {(line: string) => void} [deps.log] 日志（测试注入）
 * @returns {{ shutdown: (signal?: string) => void, done: Promise<{ code: number, forced: boolean }> }}
 *   `shutdown` 幂等（重复信号只执行第一次）；`done` 在 `exit` 被调用时 resolve。
 */
export function createShutdown({
  server,
  flushers = [],
  exit = (code) => process.exit(code),
  forceExitMs = 10_000,
  log = () => {},
} = {}) {
  let started = false;
  let finished = false;
  let forceTimer = null;
  let resolveDone;
  const done = new Promise((resolve) => (resolveDone = resolve));

  const finish = (code, forced) => {
    if (finished) return;
    finished = true;
    if (forceTimer) {
      clearTimeout(forceTimer);
      forceTimer = null;
    }
    try {
      exit(code);
    } finally {
      resolveDone({ code, forced });
    }
  };

  const shutdown = (signal = "shutdown") => {
    if (started) return;
    started = true;
    log(`收到 ${signal}，正在关闭…`);

    // ① 先起强退定时器：即使后面某个 flush 永不 resolve，也能到点退出。
    forceTimer = setTimeout(() => {
      log(`关闭超时（${forceExitMs}ms），强制退出`);
      finish(0, true);
    }, forceExitMs);
    if (typeof forceTimer.unref === "function") forceTimer.unref();

    void (async () => {
      // ② flush：逐个独立 try —— 某个写入器坏了，其余照刷，关闭照走。
      for (const flush of flushers) {
        try {
          await flush();
        } catch (err) {
          log(`关闭时落盘失败（不影响退出）：${err?.message || err}`);
        }
      }
      if (finished) return;

      // ③ 等连接收尾；close 抛错或永不回调都不能卡住关闭（后者由强退兜底）。
      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
        } catch (err) {
          log(`server.close 失败（不影响退出）：${err?.message || err}`);
          resolve();
        }
      });
      if (finished) return;

      // ④ 正常退出。
      finish(0, false);
    })();
  };

  return { shutdown, done };
}
