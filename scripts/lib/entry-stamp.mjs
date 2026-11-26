/**
 * 入口戳（`main.js?v=<YYYYMMDD>-<N>`）的解析与「必须提戳」判定。
 *
 * ── 为什么单独成模块（UI-3a 审查 P2-7 / 返工第 13 条）
 *   `check-regression.mjs::entry-stamp` 只比对**日期**（戳的 YYYYMMDD >= 最近一次
 *   web/js 提交日期）。于是「同一天第二次改前端、忘了把 `-1` 提到 `-2`」它抓不到 ——
 *   2026-11-27 UI-3a 这一批就是这么漏的：改了 10 个前端文件，戳还是当天的 `-1`，
 *   所有静态检查全绿，浏览器却还在用缓存里的旧脚本 / 旧样式。
 *
 *   这里把判据写成纯函数（可单测），由 `scripts/check-staged.mjs` 在提交前调用：
 *   暂存区里有前端改动 → 暂存的 index.html 戳必须**严格大于** HEAD 的戳。
 *   放提交前而不是 check-regression 里，是因为「跨天不提交」是常态：
 *   check-regression 每天都会被跑，不该在还没准备提交时逼人提戳；
 *   而 `git commit` 那一刻正是「这批前端改动要出库」的确定时点。
 */

/** 会被版本戳影响的前端目录 / 文件（改动它们就必须提入口戳）。 */
const FRONTEND_PREFIXES = ["web/js/", "web/assets/"];
const FRONTEND_FILES = ["web/index.html"];

/**
 * 解析 `20261127-2` → `{ date: "20261127", seq: 2 }`；格式不对返回 null。
 * 只接受 8 位日期 + 可选 `-N`（N 是正整数）。
 */
export function parseStamp(text) {
  const m = /^(\d{8})(?:-(\d+))?$/.exec(String(text ?? "").trim());
  if (!m) return null;
  return { date: m[1], seq: m[2] ? Number(m[2]) : 0 };
}

/**
 * 比较两个戳：a > b 返回 1，相等 0，a < b 返回 -1；任一不可解析返回 null
 *（调用方据此决定「无法判断，不拦」）。
 */
export function compareStamps(a, b) {
  const pa = typeof a === "string" ? parseStamp(a) : a;
  const pb = typeof b === "string" ? parseStamp(b) : b;
  if (!pa || !pb) return null;
  if (pa.date !== pb.date) return pa.date > pb.date ? 1 : -1;
  if (pa.seq !== pb.seq) return pa.seq > pb.seq ? 1 : -1;
  return 0;
}

/**
 * 从 index.html 文本里取 `main.js?v=<戳>`；找不到返回 null。
 *
 * 只取到引号 / 空白 / `>` 为止，**不预筛格式** —— 格式是否合法由 parseStamp 判。
 * （先按 `^[0-9]` 筛会让「v=abc」变成「找不到 main.js?v=」，把「格式错」报成
 * 「没写戳」，排查方向跑偏。）
 */
export function extractEntryStamp(html) {
  const m = /main\.js\?v=([^\s"'<>`]+)/.exec(String(html ?? ""));
  return m ? m[1] : null;
}

/** 这批暂存文件里有没有前端改动（= 需要提戳的前提）。 */
export function hasFrontendChanges(stagedFiles) {
  return (stagedFiles || []).some((raw) => {
    const f = String(raw).replace(/\\/g, "/");
    return FRONTEND_FILES.includes(f) || FRONTEND_PREFIXES.some((p) => f.startsWith(p));
  });
}

/**
 * 提交前判据。
 *
 * @param {object} input
 * @param {string[]} input.stagedFiles      暂存的文件（仓库相对路径）
 * @param {string}   [input.headHtml]       HEAD 里 index.html 的内容（首提交时为空）
 * @param {string}   [input.stagedHtml]     暂存区里 index.html 的内容
 * @returns {{skip:boolean, ok:boolean, message:string, headStamp?:string, stagedStamp?:string}}
 *   `skip` = 无从判断（还没有 index.html / 拿不到 HEAD / 戳格式不认识）→ 不拦。
 */
export function checkEntryStampBump({ stagedFiles, headHtml, stagedHtml } = {}) {
  if (!hasFrontendChanges(stagedFiles)) {
    return { skip: true, ok: true, message: "无前端改动，无需提入口戳" };
  }
  const stagedStamp = extractEntryStamp(stagedHtml);
  if (!stagedStamp) {
    return {
      skip: false,
      ok: false,
      message: "暂存区里有前端改动，但暂存的 web/index.html 里找不到 main.js?v=YYYYMMDD-N",
    };
  }
  // 首提交 / HEAD 里没有 index.html：没有可比较的旧戳，只要求戳格式合法
  if (!headHtml) {
    return {
      skip: false,
      ok: Boolean(parseStamp(stagedStamp)),
      message: parseStamp(stagedStamp)
        ? `HEAD 无 index.html，戳格式合法（${stagedStamp}）`
        : `戳格式不合法：${stagedStamp}`,
      stagedStamp,
    };
  }
  const headStamp = extractEntryStamp(headHtml);
  const cmp = headStamp ? compareStamps(stagedStamp, headStamp) : null;
  if (cmp === null) {
    return {
      skip: true,
      ok: true,
      message: `戳无法比较（HEAD=${headStamp ?? "无"} / 暂存=${stagedStamp}），跳过`,
      headStamp: headStamp ?? "",
      stagedStamp,
    };
  }
  if (cmp > 0) {
    return {
      skip: false,
      ok: true,
      message: `入口戳已提升（${headStamp} → ${stagedStamp}）`,
      headStamp,
      stagedStamp,
    };
  }
  return {
    skip: false,
    ok: false,
    message:
      `暂存区里有前端改动，但入口戳没有提升（HEAD=${headStamp} / 暂存=${stagedStamp}）。` +
      `浏览器会继续用缓存的旧脚本/旧样式 —— 请把 web/index.html 的 main.js?v= 提到更大的一版` +
      `（同一天改第二次就把 -N 加一），router.js 的 app.css?v= 同步成同一串。`,
    headStamp,
    stagedStamp,
  };
}
