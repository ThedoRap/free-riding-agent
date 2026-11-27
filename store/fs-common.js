import { promises as fs } from "node:fs";
import { join, dirname } from "node:path";
import { homedir, platform } from "node:os";
import { randomBytes } from "node:crypto";

/**
 * 三存储文件共用写入纪律（设计 §6.3）：
 * 0600（Windows 尽力而为）、tmp+rename 原子写、损坏不覆盖、进程内互斥 + 文件锁。
 */

/** 测试进程无 override 时拒绝回落 —— 错误码（调用方可按码识别）。 */
export const GATEWAY_HOME_REQUIRED_IN_TEST = "GATEWAY_HOME_REQUIRED_IN_TEST";

/**
 * 数据目录解析（全仓库唯一）。优先级：
 *   FREELOAD_GATEWAY_HOME（当前名） > CODEBUDDY_GATEWAY_HOME（旧名）
 *   都没有 → 生产进程回落 `~/.freeload-agent`；**测试进程拒绝回落**。
 *
 * ── 测试进程为什么拒绝回落
 *   2026-11-27 之前测试两次把夹具写进线上数据的活副本 `~/.freeload-agent`：
 *   一次是脚本忘了带 FREELOAD_GATEWAY_HOME；一次是测试 teardown 先 `delete`
 *   了环境变量，3 秒节流的落盘定时器晚触发 → 这里回落到真实目录。
 *   外部工具层（NODE_OPTIONS=--import 的离线守卫）管不到不加载它的子进程，
 *   所以产品自己也要拒绝。
 *
 * ── 判据（三条同时成立才抛）
 *   ① 两个 override 变量都为空（空串等于没设）；
 *   ② 测试进程：`NODE_TEST_CONTEXT` 以 `child` 开头（`node --test` 的每个测试
 *      文件子进程；Node 18/20 是 `"child"`，Node 22+ 实测是 `"child-v8"` /
 *      `"child-process"`，所以按前缀判而不是全等）**或** `NODE_ENV === "test"`
 *      （仓库既有约定，见 gateway/request-log.js、gateway/dumate-login.js、
 *      server/services/login-poller.js）；
 *   ③ 没有显式放行 `FREELOAD_GATEWAY_ALLOW_FALLBACK=1`（**只认字符串 "1"**：
 *      `true` / `yes` / `on` / `TRUE` 都不放行）。
 *   生产进程（NODE_ENV=production 或未设、NODE_TEST_CONTEXT 未设）行为不变。
 *
 * ── 已知窗口：`--test-isolation=none` 下这条判据会退化
 *   本机实测（Node v24.19.0）：默认 isolation 与 `--test-isolation=process`
 *   的子进程里 `NODE_TEST_CONTEXT` 都是 `"child-v8"`；而
 *   `--experimental-test-isolation=none` 时它是 **null**。
 *   那一档只剩 `NODE_ENV === "test"` 一条腿，而 135 个测试文件里 111 个不设它
 *   → 守卫对那一档失效（还有工具层 NODE_OPTIONS 离线守卫兜底，但产品侧不保证）。
 *   **不要用 isolation=none 跑全量**；`npm test` 用默认 isolation，不受影响。
 *
 * ── 放行开关只给「专门验证默认目录回落本身」的测试用
 *   普通测试请调用 tests/_helpers/tmp-home.mjs 的 setupTmpHome()，不要放行。
 *   读路径同样经过本函数：测试去读真实数据目录同样是隐患，这是有意的。
 */
export function gatewayDir() {
  // 存储根覆盖（测试隔离 / 自定义部署位置）。
  // FREELOAD_GATEWAY_HOME 是当前名字；CODEBUDDY_GATEWAY_HOME 是旧名，保留兼容。
  const override = process.env.FREELOAD_GATEWAY_HOME || process.env.CODEBUDDY_GATEWAY_HOME;
  if (override) return override;

  // Node 18/20 的测试子进程是 NODE_TEST_CONTEXT="child"；Node 22+ 实测是
  // "child-v8" / "child-process"（--test-isolation 各取值）。用前缀判，
  // 否则升级 Node 后守卫会静默失效（本批实测踩到过：全等判断下一个用例都没抛）。
  const testContext = process.env.NODE_TEST_CONTEXT || "";
  const isTestProcess = testContext.startsWith("child") || process.env.NODE_ENV === "test";
  const allowFallback = process.env.FREELOAD_GATEWAY_ALLOW_FALLBACK === "1";
  if (isTestProcess && !allowFallback) {
    const fallback = join(homedir(), ".freeload-agent");
    const err = new Error(
      "测试进程没有设置 FREELOAD_GATEWAY_HOME（或旧名 CODEBUDDY_GATEWAY_HOME），" +
        `为防止把测试数据写进真实数据目录（${fallback}），已拒绝回落到默认目录。` +
        "修法：在测试文件里调用 tests/_helpers/tmp-home.mjs 的 setupTmpHome()；" +
        "如果这个测试本身就是要验证「默认目录回落」，显式设置 FREELOAD_GATEWAY_ALLOW_FALLBACK=1 放行。" +
        `（判据：NODE_TEST_CONTEXT 以 "child" 开头，或 NODE_ENV === "test"；` +
        `本进程 NODE_TEST_CONTEXT=${JSON.stringify(process.env.NODE_TEST_CONTEXT ?? null)}，` +
        `NODE_ENV=${JSON.stringify(process.env.NODE_ENV ?? null)}）`,
    );
    err.code = GATEWAY_HOME_REQUIRED_IN_TEST;
    throw err;
  }
  return join(homedir(), ".freeload-agent");
}

/** 读锁（跨进程 file lock，stale >30s 接管） */
class FileLock {
  constructor(fileKey) {
    this.path = `${join(gatewayDir(), fileKey)}.lock`;
    this.acquired = false;
  }

  async acquire() {
    for (let i = 0; i < 100; i++) {
      try {
        const handle = await fs.open(this.path, "wx");
        await handle.close();
        this.acquired = true;
        return;
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
        try {
          const stat = await fs.stat(this.path);
          if (Date.now() - stat.mtimeMs > 30_000) {
            await fs.unlink(this.path).catch(() => {});
            continue; // stale，立即重试
          }
        } catch {
          continue; // 刚被释放
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    // 接管（避免死锁）
    await fs.open(this.path, "w").then((h) => h.close()).catch(() => {});
    this.acquired = true;
  }

  async release() {
    if (this.acquired) await fs.unlink(this.path).catch(() => {});
    this.acquired = false;
  }
}

/** 进程内互斥 + 跨进程文件锁，串行执行 fn */
const mutexes = new Map();

export async function withLock(fileKey, fn) {
  if (!mutexes.has(fileKey)) mutexes.set(fileKey, Promise.resolve());
  const prev = mutexes.get(fileKey);
  let release;
  const gate = new Promise((r) => (release = r));
  mutexes.set(fileKey, prev.then(() => gate));
  const lock = new FileLock(fileKey);
  await prev.catch(() => {});
  try {
    await ensureDir();
    await lock.acquire();
    return await fn();
  } finally {
    await lock.release().catch(() => {});
    release();
  }
}

export async function ensureDir() {
  const dir = gatewayDir();
  await fs.mkdir(dir, { recursive: true });
  await restrictDirPermissions(dir);
  return dir;
}

async function restrictDirPermissions(dir) {
  if (platform() === "win32") return; // Windows 尽力而为，跳过（测试按平台跳过权限断言）
  await fs.chmod(dir, 0o700).catch(() => {});
}

export async function restrictFilePermissions(filePath) {
  if (platform() === "win32") return;
  await fs.chmod(filePath, 0o600).catch(() => {});
}

/** 原子读 JSON。损坏 → 抛 StoreCorruptError（不自动覆盖，防数据丢失）。 */
export async function readJsonStrict(filePath) {
  let text;
  try {
    text = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new StoreCorruptError(filePath);
  }
}

export class StoreCorruptError extends Error {
  constructor(filePath) {
    super(`存储文件损坏（JSON 解析失败），已中止以防数据覆盖：${filePath}`);
    this.name = "StoreCorruptError";
    this.code = "store_corrupt";
  }
}

/** 原子写 JSON：tmp → rename；写后限制权限。 */
export async function writeJsonAtomic(filePath, data) {
  await ensureDir();
  const tmp = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
  const text = JSON.stringify(data, null, 2);
  await fs.writeFile(tmp, text, "utf8");
  await restrictFilePermissions(tmp);
  await fs.rename(tmp, filePath);
}

export { dirname };
