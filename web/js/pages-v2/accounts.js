/**
 * 账号页 C1（pages-v2，task-15 阶段 C）
 *
 * ── C1 范围（Lead 重新划的）
 *   ① 表格层：family-tab / page / page-jump / account-toggle / goto-custom / channel-tab（6 个）
 *   ② 行操作：15 个 data-*（4 无条件 + 6 条件显示 + 2 新增）
 *      ★ 2026-11-14 新增：data-relogin（重新登录）与 data-edit-account（编辑备注名）
 *   ③ 页级操作：probe-accounts / refresh-statuses / reload（3 个）
 *   C2b-2 已加：弹层入口（data-act="open-catalog" → 目录 → 登录卡 → 7 组件流程分发）
 *   C2b-3 已加：taskPanel（data-task-auto / data-task-time / data-run-family-tasks 3 个）
 *   C2b-4 已加：custom CRUD（9 个）
 *
 * ── 从旧代码搬来的逻辑（语义不变，只换 store → 本地 state）
 *   handleUsage    L2192-2212 → 统一刷 /api/quotas + codebuddy 额外取 /usage
 *   handleTasks    L2227-2240 → POST /api/tasks/run
 *   handleRefresh  L2214-2225 → POST /api/accounts/:id/refresh
 *   handleDelete   L2242-2260 → confirmModal + DELETE /api/accounts/:id
 *   probe          L3288-3315 → POST /api/accounts/probe
 *   refreshStatuses L3273-3284 → POST /api/accounts/maintenance
 *
 * ── 6 条条件显示（旧代码实测，逐条实现）
 *   run-tasks     hasTasksForProvider(a.provider, s)   L871
 *   usage         family !== "custom"                 L872
 *   refresh       a.refreshable                       L876  ★ 本地全 false → 0 处出现
 *   opencode-plan a.provider === "opencode-go"        L582
 *   OpenDesign    a.provider === "opendesign"         L591
 *   其余 4 个      无条件                              L873-877
 *
 * ── C1 三项的现状（2026-11-14 复核）
 *   ★ C3 曾把 data-account-logs / data-edit-account / data-relogin 三个按钮整体移除
 *     （「渲染了但功能未接」= 假功能，比按钮不存在更糟）。现按需求方要求补回两项：
 *       · data-edit-account —— 已接：弹小弹层改备注名 → PUT /api/accounts/:id { label }
 *       · data-relogin      —— 已接：打重登标记 → 直接打开该渠道登录弹层 → 凭据写回原账号
 *       · data-account-logs —— 仍不做（日志页已有全局视图，需求方已确认）
 */

import { apiGet, apiPost, apiPut, apiDelete, errorMessage } from "../core/api.js";
import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { toast } from "../toast.js";
import { FAMILIES, PROVIDERS, providerMeta, CUSTOM_FAMILIES, needsLoginCard, KEYLESS_PROVIDERS } from "../data/channels.js";
import { channelLogo } from "../channel-logos.js";
import { groupQuotaRows } from "../quota-group.js";
import { quotaRemainPercent, quotaPercentIsWindowBasis, quotaRowView, fmtPercent, maskIdentifier, emptyState, flagField, requiredMark } from "../ui.js";
import { loginStateOf } from "../accounts/login-actions.js";
import { setLoginRelayOptions, setLoginRelays } from "../components/login-ui.js";
import { relayOptionsHtml as relayOptionsHtmlFrom } from "../components/relay-health.js";
import { confirmModal, openModal } from "../components/modal.js";
import { openCatalog, openAuthModalFor } from "../ui/auth-modal-wire.js";

const PAGE_SIZE = 50;

const state = {
  accounts: [],
  relays: [],
  settings: null,
  quotas: [],
  quotasError: null,      // 额度接口最后一次失败的原因（null = 正常）
  quotasFetchedAt: null,  // 最后一次成功拉到额度的时间
  usages: {},
  customChannels: [],
  channelDraft: null,
  activeFamily: "__all__",
  activeProvider: null,
  expandedAccount: null,
  page: 1,
  busy: {},
  loading: true,
  error: null,
};

let container = null;
/** 本页所有监听挂在这个 controller 上，destroy 时一次 abort 全清。 */
let bindAbort = null;

/**
 * 当前正在进行的「重新登录」会话（同一 provider 只允许一个）。
 * 存在的理由见 handleRelogin 的注释：重登标记按 provider 索引，
 * 同时开两个同 provider 的弹层会导致标记交叉、凭据写错账号。
 * 页面 destroy 时不需要额外清理 —— 弹层本身会随页面卸载一起消失。
 */
let reloginSession = null;

// ════════════════════════════════════════════════════════════
// 工具
// ════════════════════════════════════════════════════════════

function familyOf(a) {
  return a?.family || providerMeta(a?.provider)?.family || a?.provider || "";
}

/** 各渠道（family）已有账号数 —— 给「添加账号」目录做「已有账号」置顶与计数用。 */
function countByFamily(list) {
  const out = {};
  for (const a of list || []) {
    const fam = familyOf(a);
    if (fam) out[fam] = (out[fam] || 0) + 1;
  }
  return out;
}

function familyLabel(fam) {
  return FAMILIES[fam]?.label || providerMeta(fam)?.familyLabel || fam;
}

/** 旧 L560-567：settings.taskDefinitions 里该 provider 是否出现 */
function hasTasksForProvider(provider, s) {
  const catalog = Array.isArray(s.settings?.taskDefinitions) ? s.settings.taskDefinitions : [];
  if (catalog.length === 0) return false;
  return catalog.some((def) => !def.hidden && Array.isArray(def.providers) && def.providers.includes(provider));
}

function quotaForAccount(a, s) {
  return (s.quotas || []).find((q) => q.id === a.id) || null;
}

/**
 * 「登录出网通道」下拉的选项 HTML。
 *
 * ★ 2026-11-17 修复：这段曾经整段丢失。
 *   旧实现 web/js/pages/accounts.js 在 render() 里调 `setLoginRelayOptions(relayOptions(null))`，
 *   把中继列表注入 login-ui 的模块级变量，loginShell 渲染每张登录卡时读它。
 *   C3 迁移到 pages-v2 时这个调用**没带过来**（全仓 grep setLoginRelayOptions 零调用），
 *   于是 relaySelectHtml 恒为空串 → 登录卡上的「登录出网通道」**根本不渲染**
 *   → currentLoginRelayId() 恒返回 "" → 所有登录请求都不带 relayId，
 *   走全局中继/直连。用户看到的就是「添加账号不能指定节点了」。
 *
 * @param {string|null} selected 当前选中项（账号重登时可用账号已绑定的中继）
 */
function relayOptionsHtml(selected = null) {
  const relays = (state.relays || []).filter((r) => r.enabled && !r.mock);
  // ★ 登录修复批 L3：选项里带可见标记（「（不通）」/「（未检测）」），
  //   用户选之前就知道这条中继近期能不能用。不删除不可用的（可手动试）。
  return relayOptionsHtmlFrom(relays, selected);
}

/**
 * 把中继选项推给 login-ui（登录卡渲染时读）。
 * 必须在每次「登录卡可能被打开」之前调用：页面首次渲染、以及每次 load() 之后
 * （中继可能刚被增删改）。
 *
 * ★ 登录修复批 L1：同时注入中继记录（不是只有 option 文本）——卡片打开时
 *   要判「有没有新鲜健康的中继」来决定是否替需要出海的渠道自动选中一条。
 */
function syncRelayOptions(selected = null) {
  const relays = state.relays || [];
  setLoginRelayOptions(relayOptionsHtml(selected));
  setLoginRelays(relays);
}

/**
 * 额度剩余百分比（无分母时返回 null）。
 *
 * ── 为什么不再自己遍历 quotas 求和
 *   本函数此前把 quotas 里**每一行**的 total/used 相加，而额度页用的是
 *   后端 `summarizeQuota` 的口径（批次型全加、窗口型取最紧、余额型不算比例）。
 *   两页各写一套，必然对不上 —— 实测同一账号：
 *     · CodeBuddy 53~77 个 Bonus Pack（多数已用满）：账号页 66%，额度页 0%
 *     · Trae 主包用满但另一包还剩 200：            账号页 84%，额度页 100%
 *     · 只报余额的渠道（CatPaw/AutoClaw/Accio）：  账号页 0%， 额度页 100%
 *   现在统一走 ui.js::quotaRemainPercent（额度页同源），方向也统一成**剩余**比例，
 *   进度条越短越危险。
 */
function usagePercent(a, s) {
  return quotaRemainPercent(quotaForAccount(a, s));
}

/** 字段行：label（含说明）+ 控件（与 settings.js 的同名实现一致） */
function fieldRow({ label, hint, id, control, required = false }) {
  return `<div class="field-row" data-field="${esc(id || "")}">
    <div class="field-row__label">
      <label class="field-row__text" for="${esc(id || "")}">${esc(label)}${required ? requiredMark() : ""}</label>
      ${hint ? `<span class="field-row__hint">${esc(hint)}</span>` : ""}
    </div>
    <div class="field-row__control">${control}</div>
  </div>`;
}

function setBusy(id, key) {
  if (key) state.busy[id] = key;
  else delete state.busy[id];
}

// ════════════════════════════════════════════════════════════
// 数据
// ════════════════════════════════════════════════════════════
/**
 * 拉账号列表（+ 中继 / 设置 / 自定义渠道）并**立刻重绘**。
 *
 * ★ 为什么不在这里等 /api/quotas
 *   那个端点是**逐账号去上游查额度**（quota-service::queryAllQuotas），慢得很：
 *   本地 2199 个号实测 9.1s，线上 56 个号 1.5–4.3s。它曾经和账号列表挤在同一个
 *   Promise.all 里 → paint() 被它拖住 → 「改完备注名 / 加完账号，页面一动不动」，
 *   用户以为没刷新就去按 F5（而 F5 之后数据其实早就是新的了）。
 *   现在列表先出来（几百毫秒），额度回来再补一次重绘（见 loadQuotas）。
 */
async function load() {
  try {
    const [accountsData, relaysData, settings, channelsData] = await Promise.all([
      apiGet("/api/accounts"),
      apiGet("/api/relays"),
      apiGet("/api/settings").catch(() => null),
      apiGet("/api/custom-channels").catch(() => ({ channels: [] })),
    ]);
    // 重载前后对比 id 集合：新导入的账号要主动翻到它所在的页（见 revealNewAccounts）
    const prevIds = new Set(state.accounts.map((a) => a.id));
    state.accounts = accountsData?.accounts || [];
    state.relays = relaysData?.relays || [];
    state.settings = settings;
    state.customChannels = channelsData?.channels || [];
    state.loading = false;
    state.error = null;
    // 中继列表可能刚变（增删改）：刷新后立刻同步给登录卡，否则登录卡上的
    // 「登录出网通道」还是上一次的候选集（新加的中继选不到）。
    syncRelayOptions();
    revealNewAccounts(prevIds);
    paint();
  } catch (err) {
    state.loading = false;
    state.error = errorMessage(err);
    paint();
    toast.error(state.error);
    return;
  }
  // 额度不 await：慢接口不该挡住列表；失败就保留上一次的值（不闪成「—」）
  loadQuotas();
}

/** 额度（逐账号查上游）：单独跑，回来再补一次重绘。同一时刻只允许一个在飞。 */
let quotasInFlight = null;
function loadQuotas() {
  if (quotasInFlight) return quotasInFlight;
  quotasInFlight = (async () => {
    try {
      const data = await apiGet("/api/quotas");
      state.quotas = data?.quotas || [];
      state.quotasError = null;
      state.quotasFetchedAt = Date.now();
      paint();
    } catch (err) {
      /**
       * ★ 2026-11-21：失败要留痕，不能完全静默。
       *
       * ── 原来
       *   空 catch +「静默保留旧值」。额度接口一直失败时，列表照常显示，
       *   但额度列是**很久以前的旧数据**，页面没有任何提示 ——
       *   用户会对着过期的百分比做判断（额度页同接口失败是有错误态的）。
       *
       * ── 现在
       *   记下错误与时间，在额度列头显示一个弱提示（不弹 toast：
       *   一屏几十个号全失败会刷屏，账号列表本身仍可用）。
       */
      state.quotasError = errorMessage(err);
      paint();
    } finally {
      quotasInFlight = null;
    }
  })();
  return quotasInFlight;
}

/**
 * 新导入的账号主动翻到它那一页。
 *
 * 为什么需要：导入是 `accounts.push(record)` 追加到 accounts.json 末尾
 * （accounts-service.js:348）。改排序之前，列表按数组原序分页 → 新号必然落在
 * **最后一页**，用户点「添加账号」→ 登录成功 → 回第 1 页什么都看不到，
 * 体感就是「没刷新」。
 *
 * ★ 2026-11-20 加渠道聚拢排序后，「新号在最后一页」这个前提不再成立 ——
 *   它会落在**所属渠道组内**的某个位置（同 family 内按导入顺序，所以组内仍是最后）。
 *   但本函数依然必要且逻辑不变：无论排在哪一页，都要把页码挪到它真实所在的那页。
 *   所以定位用的是**排序后**的可见列表（visibleAccounts），而不是数组下标 ——
 *   两者排序后已不同，用数组下标会算到错的页。
 *
 * @param {Set<string>} prevIds 重载前的账号 id（首次加载时为空集，不做跳转）
 */
function revealNewAccounts(prevIds) {
  if (prevIds.size === 0) return;
  const added = state.accounts.filter((a) => !prevIds.has(a.id));
  if (added.length === 0) return; // 重登/改备注：id 不变，原地更新即可
  const target = added[added.length - 1];
  // 当前渠道筛选会把它藏起来时先退回「全部」，否则跳页也看不见
  if (state.activeFamily !== "__all__" && state.activeFamily !== familyOf(target)) {
    state.activeFamily = "__all__";
    state.activeProvider = null;
  }
  const idx = visibleAccounts(state).findIndex((a) => a.id === target.id);
  if (idx >= 0) state.page = Math.floor(idx / PAGE_SIZE) + 1;
}

// ════════════════════════════════════════════════════════════
// 行操作
// ════════════════════════════════════════════════════════════

async function handleUsage(id) {
  setBusy(id, "usage");
  paint();
  try {
    const data = await apiGet("/api/quotas");
    state.quotas = data?.quotas || [];
    const acc = state.accounts.find((x) => x.id === id);
    if (acc && familyOf(acc) === "codebuddy") {
      const usage = await apiGet(`/api/accounts/${id}/usage`).catch(() => null);
      if (usage) state.usages[id] = usage;
    }
    toast.success("用量已更新");
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    setBusy(id, null);
    paint();
  }
}

async function handleTasks(id) {
  setBusy(id, "tasks");
  paint();
  try {
    const data = await apiPost("/api/tasks/run", { accountId: id });
    const result = data?.results?.[0]?.tasks || {};
    const labels = Object.values(result).map((x) => x?.message || x?.status).filter(Boolean);
    toast.success(labels.length ? `任务完成：${labels.join("；")}` : "任务完成");
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    setBusy(id, null);
    paint();
  }
}

async function handleRefresh(id) {
  setBusy(id, "refresh");
  paint();
  try {
    await apiPost(`/api/accounts/${id}/refresh`, {});
    toast.success("token 已刷新");
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    setBusy(id, null);
    paint();
  }
}

async function handleDelete(id) {
  const ok = await confirmModal({
    title: "删除账号",
    message: "确定删除该账号？凭据将从本机移除，且无法恢复。",
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  setBusy(id, "delete");
  paint();
  try {
    await apiDelete(`/api/accounts/${id}`);
    toast.success("账号已删除");
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    setBusy(id, null);
    paint();
  }
}

/**
 * 「重新登录」：打开该账号所属渠道的登录弹层，登录成功把新凭据写回**这个账号**。
 *
 * ── 为什么不会产生重复账号
 *   `POST /api/accounts/:id/relogin` 会打上「重登标记」（provider → accountId，15 分钟有效）。
 *   `importAccount()` 在写库前消费该标记，取到 accountId 就当 replaceId 用
 *   （accounts-service.js:325 `const targetId = replaceId || peekReloginMark(provider)`），
 *   于是新凭据覆盖老账号的记录（label / 中继绑定 / 任务配置都保留），不新建。
 *   两条入池路径都吃这个标记：弹层登录卡（login-poller → importAccount）
 *   与粘贴凭据导入卡（POST /api/accounts → importAccount）。
 *   ★ 2026-11-17：粘贴凭据兜底卡已收窄 —— 只给「纯 API-Key 渠道 + doubao-work」
 *     渲染（`web/js/ui/auth-modal.js` 的 fallbackIsCookie）。其余渠道重登只能走登录卡，
 *     这条标记对它们而言只有登录卡一条消费路径。
 *
 * ── 为什么关弹层要撤销标记
 *   标记在 15 分钟内有效。用户点开弹层又关掉（没登完）时若不撤销，
 *   接下来该渠道**任何一次正常添加账号**的登录都会被判成重登，
 *   把新号的凭据写进这个老账号（用户会看到「刚加的号不见了」）。所以关闭时撤销。
 *
 * ── 为什么同一 provider 只允许一个重登弹层（审计 P3-1）
 *   重登标记的键是 **provider**，不是账号 id。若同 provider 停了两个重登弹层
 *   （行按钮在下一次 paint 前还没 disabled，连点两次；或同渠道两个账号先后点开），
 *   标记会被后一次覆盖/交叉消费 → 新号凭据写进上一个账号。所以开新的之前先关旧的，
 *   并且**等旧的撤销落地**再打新标记（否则旧弹层的 cancel 可能晚于新的 /relogin 到达，
 *   把刚打上的标记清掉 → 重登退化成「新建账号」）。
 */
async function handleRelogin(id) {
  const a = state.accounts.find((x) => x.id === id);
  if (!a) return;
  const provider = a.provider;
  const fam = familyOf(a);
  if (!needsLoginCard(provider)) {
    // 防御：没有登录卡的渠道重登无意义 → 如实提示，不静默。
    // ★ 2026-11-22：免密钥渠道（Kilo / Zen 免费）也走到这里，但它们的正确说法
    //   不是「粘贴凭据导入」—— 它们**根本不需要凭据**。两句混用会让用户
    //   去翻一个根本不存在的 Key。
    toast.info(
      KEYLESS_PROVIDERS.has(provider)
        ? "该渠道是免密钥免费池，不需要登录或凭据，开箱即用"
        : "该渠道只支持粘贴凭据导入，没有可重走的登录流程；请用「编辑」旁的导入卡或重新添加账号"
    );
    return;
  }

  // 同一 provider 已有重登弹层在开 → 先关掉它，并等它的标记撤销落地（见上方注释）
  if (reloginSession && reloginSession.provider === provider) {
    const prev = reloginSession;
    reloginSession = null;
    prev.handle?.close();                       // 触发它的 onClose → 撤销旧标记
    await prev.closed.catch(() => {});          // 等撤销完成，再打新标记
  }

  try {
    await apiPost(`/api/accounts/${id}/relogin`, {});
  } catch (err) {
    toast.error(errorMessage(err));
    return;
  }
  setBusy(id, "relogin");
  // ★ 重登时预选中该账号已绑定的中继：用户点「重新登录」通常就是要用同一条出网
  //   通道再走一遍（换 IP 会被上游判成新设备）。不预选的话每次都得手动再选一次，
  //   而漏选会静默走全局中继/直连 —— 这是「重登后老账号被判失效」的常见来源。
  //   这里必须放在 openAuthModalFor 之前：loginShell 在渲染那一刻读模块级选项表。
  syncRelayOptions(a.relayId || null);
  paint();

  let resolveClosed;
  const session = {
    provider,
    accountId: id,
    handle: null,
    succeeded: false,
    closed: new Promise((r) => { resolveClosed = r; }),
  };
  session.handle = openAuthModalFor(fam, provider, {
    title: "重新登录",
    onLogin: async () => {
      session.succeeded = true;
      toast.success("登录成功，凭据已写回该账号");
      await load();
    },
    // ★ 审计 P1-1：login-actions 的多数成功路径只调 onRefresh（不调 onLogin），
    //   所以必须单独接一条「只刷新列表」的通道，否则这些渠道登录成功后列表不更新。
    //   这条通道刻意不发 toast、也不直接置 succeeded：它也会在「中途状态变化」时被调到
    //   （cline 的 onRerender），无条件置位会把「中途」当「成功」。
    //   ★ 但必须把「确实成功了」这一事实带进来 —— 否则 OAuth/扫码这些只走
    //     onRefresh 的渠道成功后，关弹层时仍会打 /relogin/cancel 撤掉重登标记，
    //     用户下一次登录就被判成「新建账号」而不是写回本账号。
    //     判据用登录状态本身（login-actions 的终态是 status==="success"），
    //     不用回调次数猜。
    onListRefresh: async () => {
      const st = loginStateOf(provider) || {};
      if (st.status === "success") session.succeeded = true;
      await load();
    },
    onClose: async () => {
      try {
        if (reloginSession === session) reloginSession = null;
        setBusy(session.accountId, null);
        // ★ 清掉重登时做的中继预选（handleRelogin 里 syncRelayOptions(a.relayId)）。
        //   不清的话，这个账号绑定的中继会泄漏到同页下一次「添加账号」的弹层上 ——
        //   用户不留神就把**新账号**绑到了**别的账号**的出网通道（换节点登录会被
        //   上游判成新设备）。取消路径与成功路径都要清。
        syncRelayOptions();
        paint();
        if (session.succeeded) return;
        try {
          await apiPost("/api/accounts/relogin/cancel", { provider });
        } catch { /* 取消失败无害：标记 30 分钟后自然过期 */ }
      } finally {
        // 必须放 finally：异常路径也要放行等待方，否则 handleRelogin 会永久挂住
        resolveClosed();
      }
    },
  });
  reloginSession = session;
}

/** 「编辑」：改备注名（后端 PUT /api/accounts/:id 支持 label，上限 64 字）。 */
async function handleEditAccount(id) {
  const a = state.accounts.find((x) => x.id === id);
  if (!a) return;
  const handle = openModal(
    `<div class="field-row">
       <div class="field-row__label">
         <label class="field-row__text" for="acc-label-input">备注名</label>
         <span class="field-row__hint">最多 64 字；留空则列表里显示「未命名账号」</span>
       </div>
       <div class="field-row__control">
         <input class="input" id="acc-label-input" type="text" maxlength="64" value="${esc(a.label || "")}" data-autofocus>
       </div>
     </div>
     <div class="modal-actions">
       <button type="button" class="btn" data-act="cancel">取消</button>
       <button type="button" class="btn btn-primary" data-act="save">保存</button>
     </div>`,
    { title: `编辑账号 · ${a.label || a.provider}`, size: "sm" },
  );
  // ★ 生命周期护栏：addEventListener 必须带 signal（页面销毁时随 bindAbort 一起断开）
  // ★ 审计 P2：加 in-flight 标志。Enter 提交与按钮提交共用这个 save()，
  //   保存中若再按回车会发第二个 PUT（同 payload、幂等），虽无害但会重复 toast + 重复 load()。
  let saving = false;
  const save = async () => {
    if (saving) return;
    saving = true;
    const label = String(handle.overlay.querySelector("#acc-label-input")?.value ?? "").trim();
    const saveBtn = handle.overlay.querySelector('[data-act="save"]');
    if (saveBtn) saveBtn.disabled = true;
    try {
      await apiPut(`/api/accounts/${id}`, { label });
      toast.success("备注名已保存");
      handle.close();
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
      if (saveBtn) saveBtn.disabled = false;
    } finally {
      saving = false;
    }
  };
  handle.overlay.addEventListener("click", async (e) => {
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "cancel") { handle.close(); return; }
    if (act === "save") await save();
  }, { signal: bindAbort?.signal });
  // 输入框是 data-autofocus（打开即可打字）→ 回车提交是用户预期，不该逼人去点按钮
  handle.overlay.addEventListener("keydown", async (e) => {
    if (e.key === "Enter" && e.target?.id === "acc-label-input") { e.preventDefault(); await save(); }
  }, { signal: bindAbort?.signal });
}

async function saveOpencodePlan(id, plan, el) {
  const selectors = [...(container?.querySelectorAll("[data-opencode-plan]") || [])];
  selectors.forEach((s) => { if (s !== el) s.disabled = true; });
  try {
    await apiPut(`/api/accounts/${id}`, { opencodePlan: plan });
    toast.success(`套餐已切换为 ${plan}，正在刷新用量…`);
    await handleUsage(id);
  } catch (err) {
    toast.error(errorMessage(err));
    el.value = state.accounts.find((a) => a.id === id)?.opencodePlan || "go";
  } finally {
    selectors.forEach((s) => { s.disabled = false; });
  }
}

/**
 * 保存 OpenDesign 的控制台 Cookie / workspaceId。
 *
 * ★ 2026-11-21：提交前要和「服务端当前值」比对，识别「被重绘冲空」的情况。
 *
 * ── 原来会怎样（审查实测）
 *   这两个输入框的值只活在 DOM 里。展开账号 → 粘贴 Cookie → 中途任何一次
 *   paint（点「查询用量」、后台 loadQuotas 返回）→ 输入框被打回 **旧值/空**
 *   → 此时点「保存」→ 以空串 PUT → **把服务端原本存好的 Cookie 覆盖删除**。
 *   用户没做任何"清空"动作，凭据却没了，而且界面上看是"保存成功"。
 *
 * ── 修法
 *   值是空、但 state 里原本有值 → 判定为"输入被冲掉"，弹危险确认框。
 *   用户点「仍然清空」才真的提交 —— 「确实想清空」的路径没被堵死，
 *   但「没打算清空却被静默删掉」这条路走不通了。
 */
async function saveOdSession(id) {
  const sessionEl = container?.querySelector(`[data-od-session="${id}"]`);
  const wsEl = container?.querySelector(`[data-od-workspace="${id}"]`);
  const patch = {};
  if (sessionEl) patch.odSession = sessionEl.value.trim();
  if (wsEl) patch.odWorkspaceId = wsEl.value.trim();

  // ① 防「重绘冲空 → 保存即删除」
  const acc = state.accounts.find((x) => x.id === id);
  const hadSession = acc?.odSessionSet === true;
  const nowEmpty = patch.odSession === "" || patch.odSession === undefined;
  if (hadSession && nowEmpty) {
    const ok = await confirmModal({
      title: "Cookie 将为空",
      message: "这个账号原本已保存控制台 Cookie，但输入框现在是空的（可能是页面刷新把它冲掉了）。"
        + "继续保存会删除服务端已存的 Cookie，额度查询会失效。确定要清空吗？",
      confirmText: "仍然清空",
      danger: true,
    });
    if (!ok) return;
  }

  try {
    await apiPut(`/api/accounts/${id}`, patch);
    toast.success("已保存，正在刷新用量…");
    await handleUsage(id);
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

async function bindRelay(id, relayId) {
  try {
    await apiPut(`/api/accounts/${id}`, { relayId: relayId || null });
    toast.success("中继已更新");
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

async function bindIp(id, ip) {
  try {
    await apiPut(`/api/accounts/${id}`, { relayIp: ip || null });
    toast.success("出口 IP 已更新");
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

/**
 * 启用 / 关闭单个账号（2026-11-18）。
 *
 * ── 为什么需要（用户报「账号管理能不能整个启用关闭某个账号」）
 *   后端 `updateAccount` 从第一天就支持 `patch.enabled`，账号数据带里也在统计
 *   「启用 N / 已关闭 M」，但界面上从来没有开关 —— 只能删掉再重新登录，
 *   或者去改 accounts.json。这是「数据与统计都有、就差一个入口」的典型缺口。
 *
 * ── 关闭的语义（与 listEnabledAccounts 对齐）
 *   关掉后该账号不参与选号、不接请求，但**保留凭据与额度数据**：
 *   再打开就立刻可用，不需要重新登录。这和「删除」是两件事。
 */
async function toggleAccountEnabled(input) {
  const id = input.dataset.accountEnable;
  const next = input.checked;
  input.disabled = true;
  const label = container?.querySelector(`[data-account-enable-label="${CSS.escape(id)}"]`);
  try {
    await apiPut(`/api/accounts/${id}`, { enabled: next });
    /**
     * ★ 2026-11-18 修（用户报「我要禁用某个指定的账号好像无法禁用」）。
     *
     * 原实现只改 DOM（标签文字 / 行 class），**没有回写 state.accounts**。
     * 后果：任何一次 paint()（切渠道、翻页、展开别的账号）都会拿旧的
     * `a.enabled === true` 重新渲染 → 开关弹回「启用中」，用户以为没生效；
     * 数据带里「启用 N / 已关闭 M」也一直不变。
     *
     * 现在先写回 state（paint 的数据源），再只更新受影响的那几处 DOM，
     * 仍然不整页重绘 —— 整页重绘会把用户展开的详情收起来。
     */
    const target = state.accounts.find((a) => a.id === id);
    if (target) target.enabled = next;
    if (label) {
      label.textContent = next ? "启用中" : "已关闭";
      label.classList.toggle("muted", !next);
    }
    input.closest(".ctrl")?.setAttribute("title", next
      ? "启用中：参与选号与轮换"
      : "已关闭：不参与选号，不接任何请求");
    const row = container?.querySelector(`[data-account-row="${CSS.escape(id)}"]`);
    row?.classList.toggle("is-disabled", !next);
    // 名称前的灰点也要跟着变，否则切渠道再回来会和行样式对不上
    const nameEl = row?.querySelector(".acc-name");
    if (nameEl) {
      const dot = nameEl.querySelector(".acc-off-dot");
      if (!next && !dot) nameEl.insertAdjacentHTML("afterbegin", '<span class="acc-off-dot" title="已关闭：不参与选号"></span>');
      else if (next && dot) dot.remove();
    }
    refreshEnabledStrip();
    toast.success(next ? "已启用：该账号重新参与选号" : "已关闭：该账号不再接请求（凭据保留）");
  } catch (err) {
    // 失败要把开关拨回去，否则界面与后端不一致
    input.checked = !next;
    toast.error(errorMessage(err));
  } finally {
    input.disabled = false;
  }
}

/**
 * 只重算数据带里的「账号 / 启用」两格。
 *
 * toggleAccountEnabled 刻意不整页重绘（会收起展开的详情），但「已关闭 N 个」
 * 必须跟着变，否则用户改完看不到任何汇总反馈，会怀疑操作没生效。
 *
 * ── ★ 2026-11-18 审查修：口径必须与 dataStrip 调用处一致
 *   dataStrip 收到的是 **visibleAccounts(state)**（当前渠道/筛选后的列表，
 *   见 view() 里 `const list = visibleAccounts(state)` → `${dataStrip(list)}`）。
 *   第一版这里用 `state.accounts`（全量）—— 于是在某个渠道 tab 下切开关时，
 *   数据带会从「3 个账号 / 2 启用」瞬间跳成全局的「27 / 25」，与页头
 *   「共 3 个账号」直接矛盾。修复前只是数字不动，修复后反而显示错值。
 *
 * ── 为什么按 label 文本定位而不是 cells[0]/cells[1]
 *   下标依赖 dataStrip() 的格子顺序，顺序一变就静默写错格（且没有任何报错）。
 *   按 `.strip__label` 的文案定位，新增/重排格子都不会张冠李戴。
 */
function refreshEnabledStrip() {
  const strip = container?.querySelector(".strip");
  if (!strip) return;
  const list = visibleAccounts(state);          // 与 dataStrip 同源
  const total = list.length;
  const enabled = list.filter((a) => a.enabled !== false).length;
  const famCount = new Set(list.map((a) => familyOf(a))).size;

  const cellByLabel = (label) => [...strip.querySelectorAll(".strip__cell")]
    .find((cell) => (cell.querySelector(".strip__label")?.textContent || "").trim() === label);
  const setCell = (label, value, sub) => {
    const cell = cellByLabel(label);
    if (!cell) return;
    const v = cell.querySelector(".strip__value");
    const s = cell.querySelector(".strip__sub");
    if (v) v.textContent = String(value);
    if (s) { s.textContent = sub; s.title = sub; }
  };
  setCell("账号", total, `覆盖 ${famCount} 个渠道`);
  setCell("启用", enabled, `已关闭 ${total - enabled}`);
}

// ════════════════════════════════════════════════════════════
// 任务面板（C2b-3，从旧 taskPanel L1595-1640 搬）
// ════════════════════════════════════════════════════════════
/**
 * 该 provider 的任务定义（按名称排序，与旧实现一致）。
 * 旧实现的排序理由：名称前缀就是渠道名，按名称排序后同渠道自然连在一起。
 */
function taskDefsFor(provider, s) {
  const catalog = Array.isArray(s.settings?.taskDefinitions) ? s.settings.taskDefinitions : [];
  const defs = catalog
    .filter((def) => Array.isArray(def.providers) && def.providers.includes(provider));
  defs.sort((a, b) => {
    const byLabel = String(a.label || a.key).localeCompare(String(b.label || b.key), "zh-Hans-CN");
    if (byLabel !== 0) return byLabel;
    return String(a.key).localeCompare(String(b.key));
  });
  return defs;
}

/** 任务面板（仅在单渠道视图显示） */
function taskPanel(s) {
  const defs = taskDefsFor(s.activeProvider, s);
  if (defs.length === 0) return "";
  const auto = s.settings?.autoTasks || {};
  const times = s.settings?.autoTaskTimes || {};

  const rows = defs.map((def) => `<div class="field-row">
    <div class="field-row__label">
      <label class="field-row__text" for="task-auto-${esc(def.key)}">${esc(def.label)}</label>
      ${def.arrivalDriven || def.key === "workbuddyTravel"
        ? `<span class="field-row__hint">读取上游返回时间，到点自动领取并再派出；日上限或无 Buddy 当天停止，其余失败延后 10 分钟</span>`
        : ""}
    </div>
    <div class="field-row__control">
      ${def.arrivalDriven || def.key === "workbuddyTravel"
        ? ""
        : `<input class="input" type="time" value="${esc(times[def.key] || def.defaultTime)}" data-task-time="${esc(def.key)}" aria-label="${esc(def.label)}执行时间">`}
      <label class="switch" style="margin-left:var(--space-3)">
        <input type="checkbox" id="task-auto-${esc(def.key)}" data-task-auto="${esc(def.key)}" ${auto[def.key] ? "checked" : ""}>
        <span class="switch__track"></span>
      </label>
    </div>
  </div>`).join("");

  return `<section class="card">
    <header class="card__head">
      <div class="card__titles">
        <div class="card__title">任务与自动执行</div>
        <div class="card__desc">普通任务按设定时间执行；猫猫旅行按每个账号的上游到家时间自动执行。</div>
      </div>
      <div class="card__actions">
        <button type="button" class="btn btn--md btn--ghost" data-run-family-tasks>${icon("sparkles", 13)} 立即执行</button>
      </div>
    </header>
    <div class="card__body">
      ${rows}
      <p class="tiny muted" style="margin-top:var(--space-2)">勾选即保存开关，时间修改后立即生效；「立即执行」只跑当前渠道的账号，不受计划时间限制。</p>
    </div>
  </section>`;
}

/** 自动任务开关：勾选即保存（旧 L3521-3533） */
async function toggleAutoTask(el) {
  const key = el.dataset.taskAuto;
  const auto = { ...(state.settings?.autoTasks || {}) };
  auto[key] = el.checked;
  try {
    const settings = await apiPut("/api/settings", { autoTasks: auto });
    state.settings = settings;
    toast.success(el.checked ? "已开启自动任务" : "已关闭自动任务");
  } catch (err) {
    el.checked = !el.checked;
    toast.error(errorMessage(err));
  }
}

/** 任务执行时间：改完立即保存（旧 L3534-3545） */
async function setAutoTaskTime(el) {
  const key = el.dataset.taskTime;
  const previous = state.settings?.autoTaskTimes?.[key];
  try {
    const settings = await apiPut("/api/settings", { autoTaskTimes: { [key]: el.value } });
    state.settings = settings;
    toast.success(`已设置为每天 ${el.value}`);
  } catch (err) {
    el.value = previous || el.value;
    toast.error(errorMessage(err));
  }
}

/** 立即执行当前渠道的任务（旧 L3546-3558） */
async function runFamilyTasks(el) {
  return withBusyLabel(el, "执行中…", async () => {
    try {
      const data = await apiPost("/api/tasks/run", { providers: [state.activeProvider] });
      const count = data?.results?.length || 0;
      toast.success(`已执行 ${count} 个账号的任务`);
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
}

// ════════════════════════════════════════════════════════════
// 自定义渠道 CRUD（C2b-4，从旧 customChannelsPanel / customChannelForm 搬）
// ════════════════════════════════════════════════════════════

/** 中继下拉（旧 relayOptions L515-521） */
function relayOptions(selected) {
  const relays = (state.relays || []).filter((r) => r.enabled && !r.mock);
  return [
    `<option value="">全局中继 / 直连</option>`,
    ...relays.map((r) => `<option value="${esc(r.id)}" ${selected === r.id ? "selected" : ""}>${esc(r.name)}（${esc(r.type)}）</option>`),
  ].join("");
}

/** 密钥行（旧 channelKeyRows L1800-1814） */
function channelKeyRows(editing) {
  const saved = Array.isArray(editing?.apiKeys) ? editing.apiKeys : [];
  const rows = saved.map((k, index) => `<div class="channel-key-row" data-key-row data-key-keep="${esc(k.apiKeyTail)}">
      <input class="input channel-key-input" type="text" value="${esc(k.apiKey || "")}" placeholder="未保存明文" readonly title="明文 Key，可随时读取复制">
      <input class="input channel-key-label" type="text" data-key-label="${index}" value="${esc(k.label || "")}" placeholder="备注（可选）" autocomplete="off">
      <button type="button" class="btn btn--sm btn--ghost" data-test-key title="用这把 key 实测上游">测试</button>
      <button type="button" class="btn btn--sm btn--danger" data-remove-key="${esc(k.apiKeyTail)}" title="移除该密钥">×</button>
    </div>`).join("");
  const blank = editing ? "" : `<div class="channel-key-row" data-key-row>
      <input class="input channel-key-input" type="password" placeholder="sk-...（可选，多个 Key 可逐个添加）" autocomplete="off">
      <input class="input channel-key-label" type="text" placeholder="备注（可选）" autocomplete="off">
      <button type="button" class="btn btn--sm btn--ghost" data-test-key title="用这把 key 实测上游">测试</button>
    </div>`;
  return rows + blank;
}

/** 收集表单密钥行（旧 collectChannelKeys L1780-1790） */
function collectChannelKeys(root) {
  const out = [];
  for (const row of root.querySelectorAll("[data-key-row]")) {
    const label = row.querySelector(".channel-key-label")?.value.trim() || "";
    const input = row.querySelector(".channel-key-input")?.value.trim() || "";
    const keepTail = row.dataset.keyKeep;
    if (keepTail) out.push({ keep: true, apiKeyTail: keepTail, label });
    else if (input) out.push({ apiKey: input, label });
  }
  return out;
}

/** 渠道列表（旧 customChannelsPanel L1664-1703） */
function customChannelsPanel(s) {
  const empty = s.customChannels.length === 0;
  const header = `<header class="card__head">
    <div class="card__titles">
      <div class="card__title">已接入的自定义渠道（${s.customChannels.length}）</div>
      <div class="card__desc">对话：custom/&lt;渠道id&gt;/&lt;模型id&gt; · 生图：POST /v1/images/generations · 搜索：POST/GET /v1/search</div>
    </div>
    <div class="card__actions">
      <button type="button" class="btn btn--sm btn--ghost" data-new-channel="anthropic">${icon("plus", 13)} 添加 Anthropic 兼容</button>
      <button type="button" class="btn btn--sm btn--ghost" data-new-channel="openai">${icon("plus", 13)} 添加 OpenAI 兼容</button>
      <button type="button" class="btn btn--sm btn--ghost" data-new-channel="openai" data-new-kind="image">${icon("plus", 13)} 添加生图渠道</button>
      <button type="button" class="btn btn--sm btn--ghost" data-new-channel="openai" data-new-kind="search">${icon("plus", 13)} 添加搜索渠道</button>
    </div>
  </header>`;

  if (empty) {
    return `<section class="card">
  ${header}
  <div class="card__body">
    <div class="empty">
      <div class="empty__icon" aria-hidden="true">${icon("plug", 22)}</div>
      <div class="empty__title">还没有自定义渠道</div>
      <div class="empty__text">接入任意 OpenAI / Anthropic 兼容的第三方网关，填 Base URL 即可。</div>
    </div>
  </div>
</section>`;
  }

  const rows = s.customChannels.map((ch) => {
    const kindLabel = ch.kind === "image" ? "生图" : ch.kind === "search" ? "搜索" : (ch.protocol === "anthropic" ? "Anthropic 兼容" : "OpenAI 兼容");
    return `<tr>
      <td><div class="acc-cell">${channelLogo(ch.id, 18, ch.icon || null)}<div class="acc-cell__text">${esc(ch.name)}${ch.apiKeySet ? ` <span class="badge">${ch.apiKeyCount > 1 ? `${ch.apiKeyCount} 把密钥` : `••••${esc(ch.apiKeyTail)}`}</span>` : ` <span class="tag">无密钥</span>`}</div></div></td>
      <td>${esc(kindLabel)}</td>
      <td class="mono">${esc(ch.baseUrl)}</td>
      <td class="col-num">${(ch.models || []).length || "—"}</td>
      <td class="col-num"><div class="row" style="gap:var(--space-2);justify-content:flex-end">
        <button type="button" class="btn btn--sm btn--ghost" data-edit-channel="${esc(ch.id)}">${icon("edit", 13)} 编辑</button>
        <button type="button" class="btn btn--sm btn--danger" data-delete-channel="${esc(ch.id)}">${icon("trash", 13)} 删除</button>
      </div></td>
    </tr>`;
  }).join("");

  return `<section class="card">
  ${header}
  <div class="card__body--table">
    <div class="dt-wrap" style="border:0;border-radius:0">
      <table class="dt">
        <thead><tr><th>渠道名</th><th>类型</th><th>Base URL</th><th class="col-num">模型</th><th class="col-num"></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </div>
</section>`;
}

/** 新增 / 编辑表单（旧 customChannelForm L1708-1773） */
function customChannelForm(s) {
  const draft = s.channelDraft || null;
  /**
   * ★ 2026-11-21：没有 draft 就不渲染表单。
   *
   * ── 修的是什么
   *   原来本函数**无条件**渲染整个表单（各字段用 `draft?.kind || "chat"` 兜底），
   *   于是「取消」只能把 state.channelDraft 置空 —— 表单照样挂在列表下方，
   *   用户看到的是「点了取消但表单还在」。
   *   实测：新建态点取消后 #ch-name 仍然存在，和点击前一样。
   *
   * ── 语义
   *   draft 存在 = 用户正在新增或编辑 → 渲染表单
   *   draft 为 null = 没有进行中的编辑 → 不渲染（列表页只显示渠道表）
   */
  if (!draft) return "";
  const isEdit = Boolean(draft?.id);
  const editing = isEdit ? draft : null;
  const kind = draft?.kind || "chat";
  const protocol = draft?.protocol || "openai";
  const auth = draft?.auth || "bearer";
  const isAnthropic = protocol === "anthropic";
  const title = editing ? `编辑自定义渠道 · ${editing.name}` : "新增自定义渠道";
  const descByKind = {
    chat: isAnthropic
      ? "Anthropic Messages 兼容：Base URL 填到 /v1 即可，系统会自动追加 /messages。"
      : "OpenAI Chat Completions 兼容：Base URL 填到 /v1 即可，系统会自动追加 /chat/completions。",
    image: "生图：Base URL 填到 /v1，默认追加 /images/generations；上游路径不同时在「端点路径」里覆盖。",
    search: "搜索：请求与响应原样透传，按上游文档填 Base URL、端点路径与鉴权头（如 Tavily 用 /search）。",
  };
  const desc = descByKind[kind] || descByKind.chat;
  const endpointPlaceholder = kind === "image" ? "/images/generations（可留空）" : kind === "search" ? "/search（可留空）" : "留空按协议自动追加";

  return `<section class="card">
  <header class="card__head">
    <div class="card__titles">
      <div class="card__title">${esc(title)}</div>
      <div class="card__desc">${esc(desc)}</div>
    </div>
  </header>
  <div class="card__body">
    ${fieldRow({ label: "渠道名", id: "ch-name", required: true, control: `<input class="input" id="ch-name" type="text" data-ch-draft="name" value="${esc(draft?.name || "")}" placeholder="my-gateway" autocomplete="off">` })}
    ${/* ★ 2026-11-20：渠道图标上传（用户报「自定义渠道能不能手动上传icon」）。
           图标存在渠道自身（custom-channels.json 的 icon 字段，base64 data URL），
           随渠道一起增删改，不产生需要单独清理的文件。选中后由 readIconFile
           在浏览器里裁剪压缩到 128×128 再提交 —— 服务端还卡 256KB 兜底。 */ ""}
    <div class="field-row" data-icon-row>
      <div class="field-row__label">
        <span class="field-row__text">渠道图标</span>
        <span class="field-row__hint">可选。PNG / JPG / WebP，建议方形；会自动缩到 128×128。</span>
      </div>
      <div class="field-row__control">
        <div class="row" style="gap:var(--space-2);align-items:center;flex-wrap:wrap">
          <span data-icon-preview>${channelLogo("custom", 18, draft?.icon || null)}</span>
          <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" id="ch-icon-file" style="display:none">
          <button type="button" class="btn btn--sm btn--ghost" data-pick-icon>${icon("plus", 12)} 选择图片</button>
          ${/* 可见性必须与预览/取值同口径（draft?.icon）。
                 原来读 editing?.icon —— 新建态 editing 恒 null，于是「新建时选好图
                 → 触发一次重绘」后预览还在、清除按钮却消失了，用户没法撤掉这张图。
                 审查实测确认过这个不一致。 */ ""}
          <button type="button" class="btn btn--sm btn--ghost" data-clear-icon ${draft?.icon ? "" : "hidden"}>清除</button>
          <span class="tiny muted" data-icon-status></span>
        </div>
        ${/* 实际提交的 data URL。用 hidden input 而不是模块变量：
               表单重绘（paint）会重建 DOM，模块变量反而更容易与界面不同步。 */ ""}
        ${/* 值取 draft.icon 而不是 editing?.icon：editing 只在编辑态非 null，
               新建态会被打回空值 —— 那样「刚选好图 → 页面重绘」就丢图。
               见 setDraftIcon：选图/清除都同步写 state.channelDraft.icon。 */ ""}
        <input type="hidden" id="ch-icon" value="${esc(draft?.icon || "")}">
      </div>
    </div>
    ${fieldRow({ label: "渠道类型", id: "ch-kind", control: `<select class="select" id="ch-kind" data-ch-draft="kind">
      <option value="chat" ${kind === "chat" ? "selected" : ""}>对话（chat completions / messages）</option>
      <option value="image" ${kind === "image" ? "selected" : ""}>生图（images/generations）</option>
      <option value="search" ${kind === "search" ? "selected" : ""}>搜索（search）</option>
    </select>` })}
    ${fieldRow({ label: "Base URL", id: "ch-base", control: `<input class="input" id="ch-base" type="url" data-ch-draft="baseUrl" value="${esc(draft?.baseUrl || "")}" placeholder="${isAnthropic ? "https://api.anthropic.com/v1" : kind === "search" ? "https://api.tavily.com" : "https://api.openai.com/v1"}" autocomplete="off">` })}
    ${fieldRow({ label: "端点路径（可选）", hint: "留空按类型默认：对话 /chat/completions 或 /messages、生图 /images/generations、搜索 /search。", id: "ch-endpoint", control: `<input class="input" id="ch-endpoint" type="text" data-ch-draft="endpoint" value="${esc(draft?.endpoint || "")}" placeholder="${esc(endpointPlaceholder)}" autocomplete="off">` })}
    ${fieldRow({ label: "鉴权头", id: "ch-auth", control: `<select class="select" id="ch-auth" data-ch-draft="auth">
      <option value="bearer" ${auth === "bearer" ? "selected" : ""}>Authorization: Bearer</option>
      <option value="x-api-key" ${auth === "x-api-key" ? "selected" : ""}>x-api-key</option>
      <option value="custom" ${auth === "custom" ? "selected" : ""}>自定义头名</option>
    </select>` })}
    ${fieldRow({ label: "自定义头名", hint: "auth=自定义头名时必填", id: "ch-auth-header", control: `<input class="input" id="ch-auth-header" type="text" data-ch-draft="authHeader" value="${esc(draft?.authHeader || "")}" placeholder="X-Subscription-Token" autocomplete="off">` })}
    ${/* ★ 2026-11-21：渲染源改读 draft?.relayId。
           原来只读 editing?.relayId —— 新建态 editing 恒 null，于是
           「选中继 → 任何一次 paint」都弹回「直连」，保存时读被弹回的 DOM，
           用户选的中继被**静默丢掉**（审查实测 R4.3/R4.5c）。 */ ""}
    ${fieldRow({ label: "出网通道", hint: "第三方网关在墙外时选中继；留空则跟随设置页的全局默认中继。", id: "ch-relay", control: `<select class="select" id="ch-relay" data-ch-draft="relayId">${relayOptions(draft?.relayId || null)}</select>` })}

    <div class="field-row">
      <div class="field-row__label">
        <span class="field-row__text">API Keys</span>
        <span class="field-row__hint">一个渠道可配置多把，按顺序尝试，失败自动换下一把</span>
      </div>
      <div class="field-row__control">
        <div id="ch-keys">${channelKeyRows(editing)}</div>
        <button type="button" class="btn btn--sm btn--ghost" data-add-channel-key style="margin-top:var(--space-2)">${icon("plus", 12)} 添加一个 key</button>
      </div>
    </div>

    <div class="field-row">
      <div class="field-row__label">
        <span class="field-row__text">模型 id</span>
        <span class="field-row__hint">逗号分隔${kind === "chat" ? "，对话渠道必填" : "，可留空"}</span>
      </div>
      <div class="field-row__control">
        <div class="row" style="gap:var(--space-2);flex-wrap:nowrap">
          <input class="input" id="ch-models" type="text" data-ch-draft="models" style="flex:1;min-width:0" value="${esc(modelsDraftText(draft?.models))}" placeholder="gpt-4o-mini,claude-sonnet-4-5" autocomplete="off">
          <button type="button" class="btn btn--sm btn--ghost" data-fetch-models ${editing ? `data-fetch-id="${esc(editing.id)}"` : ""}>${icon("refresh", 13)} 拉取模型</button>
        </div>
        <p class="tiny muted" id="ch-models-hint" style="margin-top:var(--space-1)">点「拉取模型」从上游 /models 自动读取；上游不支持时会提示你手动填写。生图 / 搜索渠道可留空。</p>
      </div>
    </div>

    <div class="form-actions">
      <button type="button" class="btn btn--md btn--primary" data-create-channel>${icon("check", 14)} ${editing ? "保存修改" : "添加渠道"}</button>
      ${/* ★ 2026-11-21：新建态也要能取消。
             原来取消按钮只在 editing（有 id）时渲染 —— 点开「添加 Anthropic 兼容」
             后表单永久挂在列表下方，不想填了没有任何出口，只能切页签或
             硬着头皮保存一条垃圾渠道（用户报「没有取消」的同类问题）。 */ ""}
      <button type="button" class="btn btn--md btn--ghost" data-cancel-channel>${editing ? "取消编辑" : "取消"}</button>
    </div>
  </div>
</section>`;
}

// ════════════════════════════════════════════════════════════
// 自定义渠道 CRUD handler（C2b-4，从旧 L3561-3771 搬）
// ════════════════════════════════════════════════════════════

/** 新建草稿（旧 L3561-3577）：必须整体替换，否则残留上一轮编辑态 */
function newChannelDraft(el) {
  const kind = el.dataset.newKind === "image" || el.dataset.newKind === "search" ? el.dataset.newKind : "chat";
  state.channelDraft = {
    id: null,
    name: "",
    baseUrl: "",
    protocol: el.dataset.newChannel || "openai",
    kind,
    endpoint: "",
    auth: "bearer",
    authHeader: "",
    models: [],
    // 新建时没有图标；字段在场保持 draft 形状一致（渲染时 null 与 "" 等价）
    icon: "",
    // 新建时默认「直连」（空串）。字段缺席时渲染结果相同（undefined / "" 都落到「直连」），
    // 在场只是让 draft 的形状对所有字段一致 —— 调试时不用怀疑「这个字段到底存不存在」。
    relayId: "",
  };
  paint();
}

/** 编辑回填（旧 L3579-3598） */
function editChannelDraft(id) {
  const ch = state.customChannels.find((c) => c.id === id);
  if (!ch) return;
  state.channelDraft = {
    id: ch.id,
    name: ch.name,
    baseUrl: ch.baseUrl,
    protocol: ch.protocol,
    kind: ch.kind || "chat",
    endpoint: ch.endpoint || "",
    auth: ch.auth,
    authHeader: ch.authHeader || "",
    apiKeySet: ch.apiKeySet,
    apiKeyTail: ch.apiKeyTail,
    apiKeys: Array.isArray(ch.apiKeys) ? ch.apiKeys : [],
    models: [...(ch.models || [])],
    // 图标（data URL）：编辑时回填，让预览直接显示当前图片
    icon: ch.icon || "",
    /**
     * ★ 2026-11-21：必须回填 relayId。
     *   漏了它的话，编辑一个已绑定中继的渠道时表单显示「直连」，
     *   用户不动它直接保存 → 已存的中继被剥掉（审查实测 R4.6a）。
     */
    relayId: ch.relayId || "",
  };
  paint();
  container?.querySelector("#ch-name")?.scrollIntoView({ behavior: "smooth", block: "center" });
}

/**
 * 读取用户选的图标文件，在**浏览器里**裁剪压缩成 128×128 PNG data URL。
 *
 * ── 为什么必须在客户端压
 *   用户从相册随手选一张常常是 1–4MB 的照片。服务端硬限 256KB，
 *   不压就直接 422「图标过大」—— 让用户自己去缩图是不合理的。
 *   128×128 已经远超界面上最大 32px 盒的需求（4x 屏也只到 128）。
 *
 * ── 为什么用 <img> + objectURL 而不是 createImageBitmap
 *   两者对 PNG/JPG 都能解码，但 `createImageBitmap` **不支持 SVG**（传 SVG blob
 *   会报 "The source image could not be decoded."），而本函数需要让用户传的
 *   SVG 也能被光栅化成 PNG（见下方 SVG 说明）。用 <img> 一条路径同时覆盖
 *   位图与矢量，不必按 MIME 分支。
 *   ★ 曾经这里写过「createImageBitmap 对正常 PNG 也解码失败」—— 那是错的，
 *     当时的复现用的是我自己造的损坏 PNG，不是 createImageBitmap 的兼容性问题。
 *     审查实测 createImageBitmap 对标准 PNG 完全正常。这里按真实理由记录。
 *
 * ── 为什么白名单里没有 SVG
 *   SVG 是能内嵌 <script> 的 XML 文档。虽然 <img src> 里不执行脚本，
 *   但同一个 data URL 一旦被别处（<object>/直接打开）使用就有风险。
 *   服务端 normalizeIcon 同样拒绝 SVG —— 前后端口径一致。
 *   用户传 SVG 时这里能被 <img> 解码并光栅化成 PNG，仍能正常出图标。
 *
 * @param {File} file
 * @returns {Promise<string>} data:image/png;base64,…（失败时抛可读错误）
 */
async function readIconFile(file) {
  if (!file) throw new Error("没有选择文件");
  const SIZE = 128;
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("这张图片读不出来，请换 PNG / JPG / WebP"));
      el.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = SIZE;
    canvas.height = SIZE;
    const ctx = canvas.getContext("2d");
    // 正方形画布 + contain 缩放：长宽比不同的图居中留白，不拉伸变形
    const scale = Math.min(SIZE / img.naturalWidth, SIZE / img.naturalHeight);
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, Math.round((SIZE - w) / 2), Math.round((SIZE - h) / 2), w, h);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 选择图标文件（弹文件选择框） */
function pickIconFile() {
  container?.querySelector("#ch-icon-file")?.click();
}

/**
 * 把表单字段同步进 draft（state.channelDraft）。
 *
 * ── 为什么必须做（2026-11-21 修）
 *   表单字段此前只存在于 DOM：`paint()` 用 draft 重绘，而 draft 里没有用户
 *   刚打的字 → **输入被整表冲掉**。触发它的事件用户完全无法预料：
 *     · 后台 /api/quotas 返回（实测 1.5–9 秒窗口，打字时几乎必然撞上）
 *     · 点一下渠道筛选 chip、展开任一账号行、对任何账号做操作
 *   实测场景：正在填「渠道名 / Base URL / 模型 id」→ 表单瞬间清空。
 *   这是本页最严重的可用性缺陷（丢的是用户已经打进去的内容）。
 *
 * ── 做法
 *   · `input` 事件委托到 document（表单是 paint 重建的，不能直接绑在元素上）
 *   · 只同步「有 name 标记的表单字段」，用 data-ch-draft="字段名" 声明
 *     —— 不靠 id 猜，避免新增字段时忘了映射
 *   · 图标走 setDraftIcon（它是 hidden input + 压缩后的 data URL，逻辑不同）
 */
function setDraftField(field, value) {
  if (!state.channelDraft || !field) return;
  state.channelDraft[field] = value;
}

/** 图标单独一个入口：它是压缩后的 data URL，走 hidden input 而不是文本字段。 */
function setDraftIcon(value) {
  if (state.channelDraft) state.channelDraft.icon = value;
}

/**
 * draft.models 有两种形态，渲染成输入框文本时要都认：
 *   · 数组 —— newChannelDraft / editChannelDraft 初始化的形状
 *   · 字符串 —— 用户正在输入时 input 事件写回的原始文本（保留 "a," 这种中间态）
 * 只认数组会让「打字打到一半触发重绘」时逗号消失（split 再 join 会吃掉尾随逗号）。
 */
function modelsDraftText(models) {
  if (Array.isArray(models)) return models.join(",");
  if (typeof models === "string") return models;
  return "";
}

/** 文件选定后压缩 + 更新预览与 hidden input */
async function handleIconFileChange(input) {
  const file = input.files?.[0];
  if (!file) return;
  const status = container?.querySelector("[data-icon-status]");
  const preview = container?.querySelector("[data-icon-preview]");
  const hidden = container?.querySelector("#ch-icon");
  const clearBtn = container?.querySelector("[data-clear-icon]");
  if (status) status.textContent = "正在处理图片…";
  try {
    const dataUrl = await readIconFile(file);
    if (hidden) hidden.value = dataUrl;
    setDraftIcon(dataUrl);
    if (preview) preview.innerHTML = channelLogo("custom", 18, dataUrl);
    if (clearBtn) clearBtn.hidden = false;
    if (status) {
      const kb = Math.round(dataUrl.length / 1024);
      status.textContent = `已就绪（约 ${kb}KB）`;
    }
    // 成功也要清空 input：否则用户想换回**同一张**图时不会再触发 change
    //（浏览器对同值 file input 不去重发事件）。清除按钮另有自己的 reset。
    input.value = "";
  } catch (err) {
    // 失败同样要回滚 input，理由同上
    input.value = "";
    if (status) status.textContent = "";
    toast.error(errorMessage(err));
  }
}

/** 清除图标（回落内置几何图形） */
function clearIcon() {
  const preview = container?.querySelector("[data-icon-preview]");
  const hidden = container?.querySelector("#ch-icon");
  const clearBtn = container?.querySelector("[data-clear-icon]");
  const status = container?.querySelector("[data-icon-status]");
  if (hidden) hidden.value = "";
  setDraftIcon("");          // 同步 draft，重绘后不会把刚清除的图又画回来
  if (preview) preview.innerHTML = channelLogo("custom", 18, null);
  if (clearBtn) clearBtn.hidden = true;
  if (status) status.textContent = "";
  const fileInput = container?.querySelector("#ch-icon-file");
  if (fileInput) fileInput.value = "";
}

/** 追加密钥行（旧 L3602-3613） */
function addChannelKeyRow() {
  const list = container?.querySelector("#ch-keys");
  if (!list) return;
  const row = document.createElement("div");
  row.className = "channel-key-row";
  row.dataset.keyRow = "";
  row.innerHTML = `<input class="input channel-key-input" type="password" placeholder="sk-..." autocomplete="off">
    <input class="input channel-key-label" type="text" placeholder="备注（可选）" autocomplete="off">
    <button type="button" class="btn btn--sm btn--danger" data-remove-key="" title="移除该密钥">×</button>`;
  list.appendChild(row);
  row.querySelector(".channel-key-input")?.focus();
}

/** 移除密钥行（旧 L3614-3616） */
function removeChannelKeyRow(el) {
  el.closest("[data-key-row]")?.remove();
}

/** 测试单把 key（旧 L3619-3671） */
async function testChannelKey(el) {
  const row = el.closest("[data-key-row]");
  if (!row) return;
  const draft = state.channelDraft || {};
  const kind = container?.querySelector("#ch-kind")?.value || draft.kind || "chat";
  if (kind !== "chat") {
    toast.error(kind === "image"
      ? "生图渠道请用 POST /v1/images/generations 实测（测试按钮只适用于对话渠道）"
      : "搜索渠道请用 POST /v1/search 实测（测试按钮只适用于对话渠道）");
    return;
  }
  const baseUrl = container?.querySelector("#ch-base")?.value.trim();
  const auth = container?.querySelector("#ch-auth")?.value;
  const authHeader = container?.querySelector("#ch-auth-header")?.value.trim() || "";
  const keepTail = row.dataset.keyKeep || "";
  const typed = row.querySelector(".channel-key-input")?.value.trim() || "";
  if (!keepTail && !typed) {
    toast.error("这行还没有填写 key");
    return;
  }
  if (!baseUrl) {
    toast.error("请先填写 Base URL");
    flagField("#ch-base");
    return;
  }
  const original = el.textContent;
  el.disabled = true;
  el.textContent = "测试中…";
  try {
    const data = await apiPost("/api/custom-channels/test-key", {
      ...(draft.id ? { id: draft.id } : {}),
      baseUrl,
      protocol: draft.protocol || "openai",
      auth,
      ...(authHeader ? { authHeader } : {}),
      relayId: container?.querySelector("#ch-relay")?.value || "",
      ...(keepTail ? { apiKeyTail: keepTail } : { apiKey: typed }),
    });
    if (data.ok) {
      toast.success(keepTail ? `••••${keepTail} 可用${data.models ? `（${data.models} 个模型）` : ""}` : "该 key 可用");
      el.textContent = "可用";
    } else {
      toast.error(`测试失败：${data.error || "未知原因"}`);
      el.textContent = "失败";
    }
  } catch (err) {
    toast.error(errorMessage(err));
    el.textContent = "失败";
  } finally {
    el.disabled = false;
    setTimeout(() => { el.textContent = original; }, 3000);
  }
}

/** 拉取模型（旧 L3673-3712） */
async function fetchChannelModels(el) {
  const draft = state.channelDraft || {};
  const baseUrl = container?.querySelector("#ch-base")?.value.trim();
  const auth = container?.querySelector("#ch-auth")?.value;
  const authHeader = container?.querySelector("#ch-auth-header")?.value.trim() || "";
  const apiKey = collectChannelKeys(container).find((k) => k.apiKey)?.apiKey || "";
  const hint = container?.querySelector("#ch-models-hint");
  if (!baseUrl) {
    toast.error("请先填写 Base URL");
    flagField("#ch-base");
    return;
  }
  el.disabled = true;
  if (hint) hint.textContent = "正在从上游拉取模型列表…";
  try {
    const data = await apiPost("/api/custom-channels/models", {
      ...(draft.id ? { id: draft.id } : {}),
      baseUrl,
      protocol: draft.protocol || "openai",
      auth,
      ...(authHeader ? { authHeader } : {}),
      relayId: container?.querySelector("#ch-relay")?.value || "",
      ...(apiKey ? { apiKey } : {}),
    });
    if (data.ok && Array.isArray(data.models)) {
      const input = container?.querySelector("#ch-models");
      const text = data.models.join(",");
      if (input) input.value = text;
      /**
       * ★ 2026-11-21：程序化赋值必须同步写 draft。
       *
       * input.value = ... **不会触发 input 事件**，所以那套「打字写回 draft」
       * 的委托不会覆盖到这里。不写 draft 的话，拉取成功后任何一次 paint
       * 都会把结果冲回旧值 —— 而「拉取模型」正是这个字段的主用路径
       * （审查实测：拉到 fetched-a,fetched-b，paint 后回退成旧的 "m1,"）。
       */
      setDraftField("models", text);
      if (hint) hint.textContent = `已拉取 ${data.models.length} 个模型，可按需增删后保存。`;
      toast.success(`已拉取 ${data.models.length} 个模型`);
    } else {
      const reason = data.error || "上游未返回模型";
      if (hint) hint.textContent = `${reason}。可手动填写模型 id。`;
      toast.error(reason);
    }
  } catch (err) {
    const msg = errorMessage(err);
    if (hint) hint.textContent = `${msg}。可手动填写模型 id。`;
    toast.error(msg);
  } finally {
    el.disabled = false;
  }
}

/** 保存渠道（旧 L3713-3760） */
async function saveChannel(el) {
  const draft = state.channelDraft;
  const name = container?.querySelector("#ch-name")?.value.trim();
  const baseUrl = container?.querySelector("#ch-base")?.value.trim();
  const kind = container?.querySelector("#ch-kind")?.value || "chat";
  const endpoint = container?.querySelector("#ch-endpoint")?.value.trim() || "";
  const auth = container?.querySelector("#ch-auth")?.value;
  const authHeader = container?.querySelector("#ch-auth-header")?.value.trim() || "";
  const apiKeys = collectChannelKeys(container);
  const models = (container?.querySelector("#ch-models")?.value || "").split(",").map((m) => m.trim()).filter(Boolean);
  if (!name || !baseUrl || (kind === "chat" && models.length === 0)) {
    toast.error(kind === "chat"
      ? "请填写渠道名、Base URL 和模型 id（可点「拉取模型」自动获取）"
      : "请填写渠道名与 Base URL");
    return;
  }
  if (auth === "custom" && !authHeader) {
    toast.error("鉴权头选「自定义头名」时必须填写头名，例如 X-Subscription-Token");
    return;
  }
  el.disabled = true;
  try {
    const relayId = container?.querySelector("#ch-relay")?.value || "";
    // 图标：取 hidden input 的当前值（用户刚上传/清除后的真实状态）。
    // 空串表示清除 —— 后端 updateCustomChannel 收到 "" 会 normalizeIcon 成 null。
    const icon = container?.querySelector("#ch-icon")?.value ?? "";
    const common = { name, baseUrl, kind, endpoint, auth, authHeader, models, relayId, icon };
    if (draft?.id) {
      await apiPut(`/api/custom-channels/${draft.id}`, {
        ...common, protocol: draft.protocol, apiKeys,
      });
      toast.success("自定义渠道已更新");
    } else {
      const protocol = draft?.protocol || "openai";
      await apiPost("/api/custom-channels", {
        ...common, protocol,
        apiKeys: apiKeys.filter((k) => k.apiKey),
      });
      toast.success("自定义渠道已添加");
    }
    state.channelDraft = null;
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  } finally {
    el.disabled = false;
  }
}

/** 删除渠道（旧 L3761-3771） */
async function deleteChannel(id) {
  const ok = await confirmModal({ title: "删除自定义渠道", message: "使用该渠道的客户端会立即失效。", confirmText: "删除", danger: true });
  if (!ok) return;
  try {
    await apiDelete(`/api/custom-channels/${id}`);
    toast.success("渠道已删除");
    await load();
  } catch (err) {
    toast.error(errorMessage(err));
  }
}

// ════════════════════════════════════════════════════════════
// 页级操作
// ════════════════════════════════════════════════════════════

/**
 * 长操作的「进行中文案」包装（2026-11-21）。
 *
 * ── 修的是什么（审查实测）
 *   探测凭据 / 刷新状态 / 立即执行这几处只做了 `el.disabled = true`，
 *   文案不变。探测几十个账号要几秒到几十秒，期间用户不知道是在跑还是死了，
 *   容易再点一次（虽然被 disabled 挡住，但体感是「卡住」）。
 *
 * ── 做法
 *   点下去立刻换成「XX 中…」并禁用，结束后无论如何都还原原文案
 *   （用 finally，异常路径也不留一个卡住的按钮）。
 */
async function withBusyLabel(el, busyText, fn) {
  if (!el) return fn();
  const idle = el.innerHTML;
  el.disabled = true;
  el.textContent = busyText;
  try {
    return await fn();
  } finally {
    // 成功路径可能已经 paint 重建了 DOM（旧节点已脱离文档）——
    // 这种情况下改 it 也没有副作用，保留判断只为可读性
    el.innerHTML = idle;
    el.disabled = false;
  }
}

async function probeAccounts(el) {
  return withBusyLabel(el, "探测中…", async () => {
    try {
    const provider = state.activeProvider;
    const scoped = provider && provider !== "__all__" ? { provider } : {};
    const data = await apiPost("/api/accounts/probe", { ...scoped, force: true });
    const results = data?.results || [];
    const ok = results.filter((r) => r.ok === true).length;
    const rejected = results.filter((r) => r.ok === false).length;
    const unknown = results.filter((r) => r.ok == null).length;
    if (data.probed === 0 && !data.queued) {
      toast.info("没有需要探测的账号（该渠道没有模型列表接口，或账号都还有效）");
    } else {
      const parts = [`探测 ${data.probed} 个：可用 ${ok} · 已拒绝 ${rejected} · 无法确认 ${unknown}`];
      if (data.queued) parts.push(`其余 ${data.queued} 个在后台继续`);
      toast.success(parts.join("，"));
      if (data.queued) {
        setTimeout(() => load().catch(() => {}), 8000);
        setTimeout(() => load().catch(() => {}), 20000);
      }
    }
    await load();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
}

async function refreshStatuses(el) {
  return withBusyLabel(el, "刷新中…", async () => {
    try {
      const data = await apiPost("/api/accounts/maintenance", {});
      toast.success(`已检查 ${data.checked} 个临期账号，续期 ${data.updated} 个`);
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  });
}

// ════════════════════════════════════════════════════════════
// 渲染
// ════════════════════════════════════════════════════════════

/**
 * 顶部数据带（UI-2 A6）。
 *
 * ── 为什么拆成两行
 *   7 格挤在一行时（旧版 `minmax(150px,1fr)` 在 1121px 里正好排 7 列）每格只有
 *   158px 可用、12px 的说明文字频繁被 ellipsis 截断；而「已拒绝 / 待确认」这两个
 *   异常指标和「账号 / 启用」这类总量指标混在同一行，读的人也分不出主次。
 *   现在按文法拆成「总量 5 格」+「异常 2 格」两行，格子数与数字口径都不变。
 */
function dataStrip(list) {
  const famN = new Set(list.map((a) => familyOf(a))).size;
  const enabledN = list.filter((a) => a.enabled !== false).length;
  const badN = list.filter((a) => a.status === "credential_invalid").length;
  const refreshableN = list.filter((a) => a.refreshable).length;
  const soonExpireN = list.filter((a) => {
    if (!a.expiresAt) return false;
    const ms = new Date(a.expiresAt).getTime() - Date.now();
    return ms > 0 && ms < 7 * 24 * 3600 * 1000;
  }).length;
  const probeFailN = list.filter((a) => a.lastProbe && a.lastProbe.ok === false).length;
  const unknownN = list.filter((a) => a.status === "unknown").length;

  const cell = (label, value, sub, tone = "") => `<div class="strip__cell">
    <div class="strip__label">${esc(label)}</div>
    <div class="strip__value ${tone}">${esc(String(value))}</div>
    <div class="strip__sub" title="${esc(sub)}">${esc(sub)}</div>
  </div>`;

  return `<div class="strip-stack">
    <div class="strip">
      ${cell("账号", list.length, `覆盖 ${famN} 个渠道`, "is-primary")}
      ${cell("启用", enabledN, `已关闭 ${list.length - enabledN}`, "strip__value--secondary")}
      ${cell("凭据失效", badN, badN ? "需重新登录" : "全部正常", badN ? "strip__value--secondary is-bad" : "strip__value--secondary")}
      ${cell("可刷新", refreshableN, "支持自动续期", "strip__value--secondary")}
      ${cell("即将过期", soonExpireN, "7 天内", soonExpireN ? "strip__value--secondary is-warn" : "strip__value--secondary")}
    </div>
    <div class="strip">
      ${cell("已拒绝", probeFailN, probeFailN ? "上游明确拒绝" : "无拒绝", "strip__value--secondary")}
      ${cell("待确认", unknownN, "未探测过", unknownN ? "strip__value--secondary is-warn" : "strip__value--secondary")}
    </div>
  </div>`;
}

function chips(s) {
  const visible = Object.entries(FAMILIES).filter(
    ([id, cfg]) => !cfg.hidden && (cfg.custom || s.accounts.some((a) => familyOf(a) === id) || id === s.activeFamily)
  );
  const allOn = s.activeFamily === "__all__";
  return `<div class="row" style="gap:var(--space-2)">
    <span class="tiny muted">渠道</span>
    <button class="chip${allOn ? " is-on" : ""}" type="button" aria-pressed="${allOn}" data-family-tab="__all__">
      <span class="chip__count">${s.accounts.length}</span><span>全部</span>
    </button>
    ${visible.map(([id, cfg]) => {
      /**
       * 计数口径按 chip 的含义分两种：
       *   · 普通渠道 —— 该渠道下的**账号数**（点进去能看到几个号）
       *   · 自定义渠道 —— **渠道数**，即已接入的几条自定义渠道
       *
       * ★ 2026-11-20 修（用户报「自定义渠道明明有三个 他显示是0」）。
       *   这里原来是写死的 `cfg.custom ? 0 : ...` —— 理由是「自定义渠道没有账号」。
       *   事实对（自定义渠道确实不落在 accounts.json），但把「没有账号」显示成 0
       *   是答非所问：用户接入了三条自定义渠道，看到 chip 上写 0，以为没保存成功。
       *   chip 是**筛选入口**，数字应当表示「点进去能看到几条」——自定义页签下
       *   看到的就是那三条渠道的模型，所以这里数渠道。
       */
      const n = cfg.custom
        ? s.customChannels.length
        : s.accounts.filter((a) => familyOf(a) === id).length;
      const on = id === s.activeFamily;
      return `<button class="chip${on ? " is-on" : ""}" type="button" aria-pressed="${on}" data-family-tab="${esc(id)}" title="${cfg.custom ? `${n} 条自定义渠道` : `${n} 个账号`}">
        <span class="chip__count">${n}</span><span>${esc(cfg.label)}</span>
      </button>`;
    }).join("")}
    <span class="bar-spacer"></span>
    <span class="tiny muted num">${s.accounts.length} 个账号</span>
  </div>`;
}

function channelTabs(s) {
  const cfg = FAMILIES[s.activeFamily];
  if (!cfg || cfg.channels.length <= 1) return "";
  // ★ 高亮必须与 visibleAccounts 用**同一个**兜底值，否则会出现
  //   「列表有账号、但没有任何标签高亮」的错位（activeProvider 还是 null）。
  const active = s.activeProvider || defaultChannelOf(s.activeFamily, s.accounts);
  return `<div class="row" style="gap:var(--space-2)" role="tablist">
    ${cfg.channels.map((c) => {
      const n = s.accounts.filter((a) => a.provider === c.provider).length;
      const on = c.provider === active;
      return `<button class="chip${on ? " is-on" : ""}" type="button" role="tab" aria-selected="${on}" data-channel-tab="${esc(c.provider)}">
        <span class="chip__count">${n}</span><span>${esc(c.label)}</span>
      </button>`;
    }).join("")}
  </div>`;
}

/**
 * 状态标签（UI-2 A3）。
 *
 * ── 为什么「正常」不再绿底
 *   线上 62 行账号里 56 行都是「正常」，绿底标签在每一行重复 → 真正要看的
 *   异常（凭据失效 4 / 需重登 / 待确认 6）被一片绿色淹没。现在：
 *     · 正常 → 安静的中性描边标签（.badge 默认色，不加语义底色）
 *     · 异常 → 语义色软底（danger / warning），一眼能扫出来
 *   判定口径**完全不变**：仍然只看 `a.status`（credential_invalid / unknown / valid），
 *   由后端 accounts-service.accountStatusFor 计算，这里不新增任何推导。
 */
function statusBadge(a) {
  const map = {
    credential_invalid: ["凭据失效", "badge--danger"],
    unknown: ["待确认", "badge--warning"],
    valid: ["正常", ""],
  };
  const [text, cls] = map[a.status] || ["未知", ""];
  return `<span class="badge${cls ? ` ${cls}` : " is-quiet"}">${esc(text)}</span>`;
}

/**
 * 额度列没有占比时的原因短句（UI-2 A5）。
 *
 * ── 为什么要写出来
 *   旧实现只渲染一个「—」，原因藏在 `title` 里 —— 不悬停就不知道是「上游没有
 *   额度接口」还是「查询失败了」。三种情况对用户意味着完全不同的下一步：
 *     免密钥渠道   → 没有可查的额度接口（正常，不用管）
 *     只返回余额   → 有额度数字但没有分母，算不出占比（正常）
 *     查询失败     → 需要去看错误（异常）
 *   所以失败一律用警告色，并把完整错误放进 title。
 *
 * @returns {{text: string, cls: string, title: string}}
 */
export function quotaCellReason(q) {
  if (!q) return { text: "", cls: "", title: "" };
  if (q.error) return { text: "查询失败", cls: "is-warn", title: String(q.error) };
  if (q.noteOnly) return { text: "无额度接口", cls: "", title: q.note || "免密钥渠道：上游不提供额度接口，可用性以实际调用为准" };
  return { text: "仅返回余额", cls: "", title: "该渠道上游只返回当前余额，没有总额度，无法计算占比" };
}

/**
 * 渠道分组头（UI-2 A1，只在「全部账号」视图出现）。
 *
 * 右侧异常摘要**只在大于 0 时出现**：一屏 24 行同渠道账号，
 * 每行都写「0 个异常」等于噪音。
 *
 * @param {string} family  渠道 id
 * @param {object[]} rows  本组在本页的账号（已排序 + 已分页）
 */
function familyGroupRow(family, rows) {
  const label = familyLabel(family);
  const needRelogin = rows.filter((a) => a.status === "credential_invalid").length;
  const soonExpire = rows.filter((a) => {
    if (!a.expiresAt) return false;
    const ms = new Date(a.expiresAt).getTime() - Date.now();
    return ms > 0 && ms < 7 * 24 * 3600 * 1000;
  }).length;
  const disabled = rows.filter((a) => a.enabled === false).length;
  const bits = [];
  if (needRelogin) bits.push(`<span class="acc-group__flag is-bad">需重登 <span class="num">${needRelogin}</span></span>`);
  if (soonExpire) bits.push(`<span class="acc-group__flag is-warn">即将过期 <span class="num">${soonExpire}</span></span>`);
  if (disabled) bits.push(`<span class="acc-group__flag">已关闭 <span class="num">${disabled}</span></span>`);
  return `<tr class="acc-group-row" data-acc-group="${esc(family)}">
    <td colspan="4">
      <div class="acc-group">
        ${channelLogo(family, 16)}
        <span class="acc-group__name">${esc(label)}</span>
        <span class="acc-group__count">${rows.length} 个账号</span>
        <span class="bar-spacer"></span>
        ${bits.join("")}
      </div>
    </td>
  </tr>`;
}

function detailControls(a, s) {
  const relays = (s.relays || []).filter((r) => r.enabled && !r.mock);
  const relayOpts = [`<option value="">直连</option>`]
    .concat(relays.map((r) => `<option value="${esc(r.id)}"${a.relayId === r.id ? " selected" : ""}>${esc(r.name)}</option>`))
    .join("");
  const ipOpts = [`<option value="">不使用固定 IP</option>`,
    a.relayIp ? `<option value="${esc(a.relayIp)}" selected>${esc(a.relayIp)}</option>` : ""].join("");

  const planRow = a.provider === "opencode-go" ? `
    <label class="ctrl"><span class="ctrl__k">套餐</span>
      <select class="select ctrl__select" data-opencode-plan="${esc(a.id)}" style="max-width:170px">
        ${["go", "go-plus", "go-teams"].map((p) => `<option value="${p}"${(a.opencodePlan || "go") === p ? " selected" : ""}>${p}</option>`).join("")}
      </select>
    </label>` : "";

  const odRow = a.provider === "opendesign" ? `
    <label class="ctrl ctrl--wide"><span class="ctrl__k">控制台 Cookie</span>
      <input class="input ctrl__input" type="password" data-od-session="${esc(a.id)}" value="${esc(a.odSession || "")}" placeholder="可选，查额度用" style="max-width:220px">
      <input class="input ctrl__input" type="text" data-od-workspace="${esc(a.id)}" value="${esc(a.odWorkspaceId || "")}" placeholder="workspaceId（可选）" style="max-width:170px">
      <button class="btn btn--sm" type="button" data-od-save="${esc(a.id)}">保存</button>
    </label>` : "";

  return `<div class="acc-detail__controls">
    ${/* ★ 2026-11-18：启用开关（用户报「账号管理能不能整个启用关闭某个账号」）。
           后端 PUT /api/accounts/:id 早就支持 { enabled }，前端一直没有入口 ——
           数据带里甚至已在统计「已关闭 N 个」，却没有办法去关。
           关掉后该账号被 listEnabledAccounts 过滤，不再参与选号、不接请求。 */ ""}
    <label class="ctrl" title="${a.enabled === false ? "已关闭：不参与选号，不接任何请求" : "启用中：参与选号与轮换"}">
      <span class="ctrl__k">状态</span>
      <span class="switch">
        <input type="checkbox" data-account-enable="${esc(a.id)}" ${a.enabled === false ? "" : "checked"}>
        <span class="switch__track"></span>
      </span>
      <span class="tiny ${a.enabled === false ? "muted" : ""}" data-account-enable-label="${esc(a.id)}">${a.enabled === false ? "已关闭" : "启用中"}</span>
    </label>
    <label class="ctrl"><span class="ctrl__k">中继</span>
      <select class="select ctrl__select" data-bind-relay="${esc(a.id)}" style="max-width:190px">${relayOpts}</select>
    </label>
    <label class="ctrl"><span class="ctrl__k">出口 IP</span>
      <select class="select ctrl__select" data-bind-ip-select="${esc(a.id)}" style="max-width:160px">${ipOpts}</select>
      <input class="input ctrl__input" type="text" data-bind-ip="${esc(a.id)}" value="${esc(a.relayIp || "")}" placeholder="或手输 IP" style="max-width:130px">
    </label>
    ${planRow}
    ${odRow}
  </div>`;
}

function detailActions(a, s) {
  const busy = state.busy[a.id];
  const fam = familyOf(a);
  const acts = [];

  if (hasTasksForProvider(a.provider, s)) {
    acts.push(`<button class="btn btn--sm btn--ghost act-secondary" type="button" data-run-tasks="${esc(a.id)}" ${busy === "tasks" ? "disabled" : ""}>任务</button>`);
  }
  if (fam !== "custom" && !CUSTOM_FAMILIES.has(fam)) {
    const hasQuota = quotaForAccount(a, s) || state.usages[a.id];
    acts.push(`<button class="btn btn--sm btn--ghost act-secondary" type="button" data-usage="${esc(a.id)}" ${busy === "usage" ? "disabled" : ""}>${hasQuota ? "刷新用量" : "查询用量"}</button>`);
  }
  if (a.refreshable) {
    acts.push(`<button class="btn btn--sm btn--ghost act-secondary" type="button" data-refresh="${esc(a.id)}" ${busy === "refresh" ? "disabled" : ""} title="重新获取该账号的 access token">刷新凭据</button>`);
  }

  // ── 重新登录（2026-11-14 接上；旧页 startRelogin + reloginBanner 的等价物）
  //   与「刷新凭据」并存：refreshable 的渠道只需续期（轻），但续期端点失效、
  //   账号被踢、或上游改了登录协议时，只能重走一次完整登录（重）。
  //   ★ 失效账号突出显示：status === credential_invalid 时给 primary 样式。
  const needsRelogin = a.status === "credential_invalid";
  if (fam !== "custom" && !CUSTOM_FAMILIES.has(fam) && needsLoginCard(a.provider)) {
    acts.push(`<button class="btn btn--sm ${needsRelogin ? "btn--primary" : "btn--ghost"} act-secondary" type="button" data-relogin="${esc(a.id)}" ${busy === "relogin" ? "disabled" : ""} title="${needsRelogin
      ? "凭据已失效：重走一次该渠道登录，新凭据写回本账号"
      : "重走一次该渠道登录流程，新凭据写回本账号（不会新建重复账号）"}">重新登录</button>`);
  }

  // ── 编辑备注名（旧页 openEditAccount 的等价物；后端 PUT /api/accounts/:id 早已支持 label）
  acts.push(`<button class="btn btn--sm btn--ghost act-secondary" type="button" data-edit-account="${esc(a.id)}" ${busy === "edit" ? "disabled" : ""} title="修改备注名">编辑</button>`);

  // ★ 「渲染了但功能未接」的按钮一律不留（假功能比按钮不存在更糟）。当前状态：
  //   · 调用记录 —— 仍未接（日志页已有全局视图，需求方已确认不做）
  //   · 编辑     —— 已接（data-edit-account → PUT /api/accounts/:id { label }）
  //   · 重登     —— 已接（data-relogin → POST /api/accounts/:id/relogin + 打开该渠道登录弹层）
  acts.push(`<button class="btn btn--sm btn--danger act-main" type="button" data-delete="${esc(a.id)}" ${busy === "delete" ? "disabled" : ""}>删除</button>`);

  return `<div class="acc-detail__actions">${acts.join("")}</div>`;
}

/**
 * 一条额度明细（UI-2 E3）：**与额度页同一份口径实现**。
 *
 * 抽成模块级函数是为了让它可以被单测直接调用（验收要求「每个新函数至少一次变异」）。
 * 口径全部来自 `ui.js::quotaRowView`：
 *   · pct === null（纯余额 / 占比未知）→ 不画条，只给数值
 *   · 有分母 → 条长 = 剩余比例，阈值 ≤10 危险 / ≤30 警告
 */
export function usageRowHtml(name, v) {
  const view = quotaRowView({ name, q: v });
  const tone = view.tone === "danger" ? "is-bad" : view.tone === "warn" ? "is-warn" : "";
  const track = view.bar
    ? `<div class="meter" style="width:100px"><div class="meter-fill${tone ? ` ${tone}` : ""}" style="width:${view.pct}%"></div></div><span class="num tiny">${esc(fmtPercent(view.pct))}</span>`
    : `<span class="num tiny">${esc(view.value)}</span>`;
  return `<div class="quota-row"><span class="quota-row__k">${esc(view.label)}</span>${track}</div>`;
}

function usageHtml(q, s) {
  if (!q) return `<div class="tiny muted">尚未查询用量</div>`;
  if (q.error) return `<div class="tiny" style="color:var(--color-danger)">用量读取失败：${esc(q.error)}</div>`;
  // 说明型账号（免密钥渠道）：上游没有额度接口，只有一句说明。
  // 不能落到下面的「quotas 为空 → 尚未查询用量」——那会让人以为还没查过。
  if (q.noteOnly) return `<div class="tiny muted">${esc(q.note || "上游未提供余额接口")}</div>`;
  const quotas = q.quotas || {};
  if (Object.keys(quotas).length === 0) return `<div class="tiny muted">尚未查询用量</div>`;

  const rows = Object.entries(quotas)
    .filter(([name, v]) => name !== "Total Points" && name !== "累计消耗" && v && (Number(v.total) > 0 || v.balance != null || v.percent))
    .map(([name, v]) => ({ name, q: v }));
  const { singles, batches } = groupQuotaRows(rows);

  /**
   * 单行额度：**与额度页同一份口径实现**（UI-2 E3）。
   *
   * ── 修的是什么
   *   这里此前自己算「余额型 / 占比未知 / 有分母」三态（旧 creditBar 的等价重写），
   *   而额度页走 `quotaRowView`。两份算法都「看起来对」，但线上实测的差异是：
   *   只报余额的行（CatPaw / AutoClaw / Accio）在这里仍会画一条满格条 ——
   *   用户看到的正是「进度条好像永远都是百分百」。
   *   现在统一取 `quotaRowView` 的 { value, pct, tone, bar }：
   *     · pct === null（纯余额 / 占比未知）→ **不画条**，只给数值
   *     · 有分母 → 条长 = 剩余比例，阈值 ≤10 危险 / ≤30 警告（与额度页一致）
   *   行序列（排序 + 折叠）仍由下面的 remainRatio / sortedSingles 决定，未改动。
   */
  const bar = (name, v) => usageRowHtml(name, v);

  // ── 单条排序：**还有额度的排前面，已用尽的沉底** ──────────────────
  // ★ 用户报「全是百分之 0 的积分」（2026-11-16，第三个同类问题）：
  //   CodeBuddy 一个账号 63 项额度，上游按发放顺序返回，**先发的先耗尽**。
  //   于是 slice(0,6) 取到的头 6 项全是 used == total 的历史包，
  //   整块明细满屏 0%，而账号实际还剩 8414 分（在后面的 Bonus Pack 里）。
  //   数据没错、总口径也对（账号行显示 77%），但明细的阅读顺序在撒谎。
  //   排序键：剩余比例降序 → 有余额的先出现；同比例时保持原顺序（稳定）。
  const remainRatio = (v) => {
    const total = Number(v.total) || 0;
    const used = Math.max(0, Number(v.used) || 0);
    if (v.percent) return Math.max(0, (100 - used) / 100);
    if (total <= 0) return v.balance != null ? 1 : 0;   // 纯余额：视为有额度
    return Math.max(0, Math.min(1, (total - used) / total));
  };
  const sortedSingles = [...singles].sort((a, b) => remainRatio(b.q) - remainRatio(a.q));

  return `<div class="quota-bars">
    ${batches.map((b) => `<div class="quota-row"><span class="quota-row__k">${esc(b.label)} ×${b.count}</span><span class="num tiny">${b.used === null ? `${b.count} 项 · 已用满 ${b.fullCount} 项` : `合计 ${b.total * b.count} · 已用 ${b.used}`}</span></div>`).join("")}
    ${sortedSingles.slice(0, 6).map((x) => bar(x.name, x.q)).join("")}
    ${/* ★ 2026-11-21：折叠区必须装真正的内容。
           原来这里只有 <summary>，details 里空无一物 —— 点开是一个空盒子，
           「另有 N 项额度」成了纯装饰的假入口（审查 P2-1 指出）。
           现在把第 7 项之后的额度行渲染进来，展开就能看到清单。 */ ""}
    ${sortedSingles.length > 6
      ? `<details class="quota-more"><summary>另有 ${sortedSingles.length - 6} 项额度（按剩余比例降序，已用尽的排在最后）</summary>${sortedSingles.slice(6).map((x) => bar(x.name, x.q)).join("")}</details>`
      : ""}
  </div>`;
}

/**
 * 账号表的空态（2026-11-21）。
 *
 * ── 修的是什么（审查实测）
 *   0 账号 / 筛选后为空时，表格只剩表头，tbody 一片空白：
 *   首次部署的用户看不到「点『添加账号』开始」的指引；
 *   多 provider 渠道下点一个计数为 0 的 provider tab 也是同样一片空白。
 *   其它 12 个页面都有空态，只有账号页漏了。
 *
 * ── 两种情况必须分开说
 *   ① 全库没有任何账号 → 引导去「添加账号」
 *   ② 当前筛选下没有账号 → 引导切回「全部」或换个渠道
 *   写成同一句会让第二种情况的用户以为账号丢了。
 */
/**
 * 额度数据「有多旧」的描述（2026-11-21）。
 *
 * 只写「显示的是旧数据」不够 —— 用户要知道是 1 分钟前的还是昨天的，
 * 才能判断能不能信。`state.quotasFetchedAt` 就是为这个而存的
 * （审查指出它当时只写不读，是死字段）。
 */
function quotaStaleText() {
  const at = state.quotasFetchedAt;
  if (!at) return "旧数据";
  const min = Math.floor((Date.now() - at) / 60000);
  if (min < 1) return "刚才的数据";
  if (min < 60) return `${min} 分钟前的数据`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前的数据`;
  return `${Math.floor(hr / 24)} 天前的数据`;
}

function accountsEmptyState(s) {
  const isAll = s.activeFamily === "__all__";
  if (isAll && s.accounts.length === 0) {
    return emptyState({
      iconName: "users",
      title: "还没有任何账号",
      text: "点右上角「添加账号」选择渠道并登录，账号会自动入池。",
    });
  }
  const fam = isAll ? "" : `「${familyLabel(s.activeFamily)}」`;
  return emptyState({
    iconName: "search",
    title: `当前筛选下没有账号`,
    text: `渠道${fam}下还没有账号。可以切换到「全部」，或直接添加一个该渠道的账号。`,
  });
}

function accountRow(a, s) {
  const fam = familyOf(a);
  const meta = providerMeta(a.provider);
  const open = s.expandedAccount === a.id;
  const pct = usagePercent(a, s);
  const q = quotaForAccount(a, s);
  // 混装账号（MiniMax 有套餐 / KimiCode 加油包）的进度条是**窗口**口径，
  // 额度页主数字是积分余额 —— title 不能再说「与额度页同一口径」（不实）。
  const pctTitle = pct === null ? "" : quotaPercentIsWindowBasis(q)
    ? `套餐窗口剩余 ${pct}%（积分余额见额度页）`
    : `剩余 ${pct}%（与额度页同一口径）`;

  // ★ 2026-11-18：已关闭的账号行名称前置灰点。
  // ★ 2026-11-26（UI-2 A4）：不再整行降透明度 —— 旧版 `tr.is-disabled > td {
  //   opacity:.55 }` 连账号名和状态一起变淡，关掉的账号反而更读不清。
  //   现在只靠「灰点 + 中性『已关闭』标签」表达，内容保持原对比度。
  const disabled = a.enabled === false;
  const reason = pct === null ? quotaCellReason(q) : null;
  const mainRow = `<tr class="is-clickable${open ? " is-active" : ""}${disabled ? " is-disabled" : ""}" data-account-row="${esc(a.id)}" data-account-toggle="${esc(a.id)}" aria-expanded="${open}">
    <td>
      ${/* ★ 2026-11-20：账号列加渠道 logo（用户报「只看名字区分太难了」）。
             账号名大多是自动生成的（未命名账号 / 手机尾号 /邮箱前缀），同一个人挂了
             好几个渠道时，一屏几十行在文字上几乎无差别 —— 颜色+图形是最快的定位锚点。
             size 18 → 32px 盒，正好塞进 44px 行高（两行文字约 33px），不撑高。
             单色 SVG 走 mask 跟随品牌色，缺图渠道退化成品牌色几何图形，均见 channel-logos.js。 */ ""}
      <div class="acc-cell">
        ${channelLogo(fam, 18)}
        <div class="acc-cell__text">
          ${/* ★ 2026-11-26（UI-2 A2）：主标题脱敏，完整值留在 title；
                 展开后的详情里显示完整值（见下面的 acc-detail__meta）。
                 手机号 / 十六进制 ID / 邮箱前缀此前直接当主标题印在表上。 */ ""}
          <div class="acc-name" title="${esc(a.label || "未命名账号")}">${disabled ? '<span class="acc-off-dot" title="已关闭：不参与选号"></span>' : ""}${esc(maskIdentifier(a.label, { empty: "未命名账号" }))}</div>
          <div class="acc-sub" title="${esc([meta?.label || a.providerLabel || a.provider, a.accessTokenTail].filter(Boolean).join(" · "))}">${esc(meta?.label || a.providerLabel || a.provider)}${a.accessTokenTail ? ` · <span class="num mono">${esc(a.accessTokenTail)}</span>` : ""}</div>
        </div>
      </div>
    </td>
    <td>${statusBadge(a)}${disabled ? `<span class="badge is-quiet acc-off-tag">已关闭</span>` : ""}</td>
    <td class="col-num">
      ${pct === null
        ? (reason.text
          ? `<span class="acc-reason${reason.cls ? ` ${reason.cls}` : ""}" title="${esc(reason.title)}">${esc(reason.text)}</span>`
          : `<span class="muted">—</span>`)
        : `<div class="meter-row" title="${esc(pctTitle)}"><div class="meter"><div class="meter-fill${pct <= 10 ? " is-bad" : pct <= 30 ? " is-warn" : ""}" style="width:${pct}%"></div></div><span class="num">${fmtPercent(pct)}</span></div>`}
    </td>
    <td class="col-num acc-chevron" aria-hidden="true">${icon(open ? "chevronDown" : "chevronRight", 14)}</td>
  </tr>`;

  if (!open) return mainRow;

  const metaBits = [
    // ★ UI-2 A2：详情里给完整账号名（管理视图要核对 / 复制），主列表才脱敏。
    `<span class="acc-detail__full" title="完整账号名">${esc(a.label || "未命名账号")}</span>`,
    a.accessTokenTail ? `<span class="tag">${esc(a.accessTokenTail)}</span>` : "",
    a.expiresAt ? `<span class="tiny muted">到期 ${esc(String(a.expiresAt).slice(0, 10))}</span>` : `<span class="tiny muted">无到期时间</span>`,
    q?.plan
      // 「无套餐」本身已是完整短语：再拼「套餐 无套餐」读起来像病句（审查 P1-1）。
      ? `<span class="tiny muted">${q.plan === "无套餐" ? esc(q.plan) : `套餐 ${esc(q.plan)}`}</span>`
      : "",
    a.refreshable ? "" : `<span class="tag">不可续期</span>`,
    a.lastRefreshError ? `<span class="tiny is-bad">续期失败：${esc(a.lastRefreshError.message)}</span>` : "",
  ].filter(Boolean).join(" ");

  return `${mainRow}
  <tr><td colspan="4" style="padding:0">
    <div class="acc-detail">
      <div class="acc-detail__meta">${metaBits}</div>
      <div class="acc-detail__usage">${usageHtml(q, s)}</div>
      ${detailControls(a, s)}
      ${detailActions(a, s)}
    </div>
  </td></tr>`;
}

function pager(page, totalPages, total) {
  if (totalPages <= 1) return "";
  const btns = [];
  const push = (p) => btns.push(`<button class="pg-btn${p === page ? " is-on" : ""}" type="button" data-page="${p}" aria-label="第 ${p} 页"><span class="num">${p}</span></button>`);
  let start = Math.max(1, page - 2);
  let end = Math.min(totalPages, start + 4);
  start = Math.max(1, end - 4);
  if (start > 1) { push(1); if (start > 2) btns.push(`<span class="pg-gap">…</span>`); }
  for (let p = start; p <= end; p++) push(p);
  if (end < totalPages) { if (end < totalPages - 1) btns.push(`<span class="pg-gap">…</span>`); push(totalPages); }

  return `<div class="pager">
    <button class="pg-btn" type="button" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""} aria-label="上一页">上一页</button>
    ${btns.join("")}
    <button class="pg-btn" type="button" data-page="${page + 1}" ${page >= totalPages ? "disabled" : ""} aria-label="下一页">下一页</button>
    <span class="bar-spacer"></span>
    <label class="pg-jump">跳到 <input class="input pg-input" type="number" min="1" max="${totalPages}" value="${page}" data-page-jump aria-label="跳转到指定页"> / ${totalPages} 页</label>
    <span class="pg-total num">${total} 条</span>
  </div>`;
}

/**
 * 多 provider 渠道（codebuddy 的国内版/国际版、zcode 的 5 个供应商等）默认选中哪个。
 *
 * ── 为什么需要（用户报「比如 codebuddy 他不是有国内版跟国际版吗
 *   默认选择第一个国际版 不然我点进去没账号啊」）
 *   `state.activeProvider` 初始是 `null`，切渠道时也被重置成 `null`，
 *   而 visibleAccounts 的判据是 `a.provider === s.activeProvider` ——
 *   `null` 不等于任何 provider，于是**所有多 provider 渠道点进去都是空列表**。
 *   用户看到的「没账号」不是数据丢了，是筛选把全部账号都排除了。
 *
 * ── 选谁
 *   优先「**真的还有账号**」的那个 provider，而不是机械取渠道数组第一个：
 *     · codebuddy 数组顺序是 [国内版, 国际版]，但账号可能只在国际版 →
 *       取国内版会让用户继续看到空列表（等于没修）；
 *     · 账号全在该渠道下唯一的 provider 时，取哪个都一样。
 *   多个都有账号时按 `cfg.channels` 的声明顺序（面板上从左到右的显示顺序），
 *   行为可预测。一个都没有时退回第一个，让标签高亮与列表（空）保持一致。
 */
function defaultChannelOf(family, accounts = []) {
  const cfg = FAMILIES[family];
  const channels = cfg?.channels || [];
  if (channels.length === 0) return null;
  const withAccounts = channels.find((c) => accounts.some((a) => a.provider === c.provider));
  return (withAccounts || channels[0]).provider;
}

/**
 * family / provider 的声明顺序（= 渠道 chips 从左到右的顺序）。
 *
 * 排序时用「声明顺序」而不是名称或数量：名称排序会让 Codex/Claude 这些
 * 英文渠道全部挤到最前，而用户实际是按面板上的渠道顺序建立心智的；
 * 按账号数排序则每次增删账号都会让整页顺序跳动，同一行下一次就换位置。
 */
const FAMILY_ORDER = (() => {
  const out = new Map();
  for (const p of PROVIDERS) if (!out.has(p.family)) out.set(p.family, out.size);
  return out;
})();
const PROVIDER_ORDER = new Map(PROVIDERS.map((p, i) => [p.provider, i]));
/** 不在 PROVIDERS 里的渠道（自定义 provider / 历史遗留）统一排在最后 */
const RANK_UNKNOWN = 1e6;

/**
 * 同渠道的账号连续排在一起（2026-11-20，用户报「同一个渠道的最好连续排序到一起」）。
 *
 * ── 为什么需要在渲染层排序，而不是改 accounts.json 的存储顺序
 *   账号数组是**导入顺序**（accounts-service.js 的 push 追加）。用户几十个号、
 *   十几个渠道随机混在一起后，同一个渠道的号散落在整张表里：想对比
 *   「两个 CodeBuddy 号的额度差多少」得靠翻页找，而翻页时又记不住刚才看到哪。
 *   存储顺序不能动 —— 选号/轮换/导入去重都按数组原序取「最老/最新」，
 *   在那里排序会静默改变路由行为。排序只发生在展示层。
 *
 * ── 排序键（2026-11-20 第二轮加了第 ② 级）
 *   ① family（渠道）按 FAMILIES/PROVIDERS 的声明顺序 —— 与面板上渠道 chips 同序，
 *      可预测，且渠道增删不会让已有渠道整体挪位；
 *   ② 同渠道内**已禁用的沉底**（用户报「被禁用的账号放在这个渠道最下面，
 *      这样视觉效果会更好」）—— 启用的在前、禁用的一律垫在该渠道组末尾；
 *   ③ 同启用态内按 provider 声明顺序（codebuddy 国内版 → 国际版）；
 *   ④ 最后按**原数组下标**（稳定键）：同渠道同 provider 同启用态的账号保持导入顺序，
 *      否则每次刷新顺序都在变，「刚才那个号」就再也找不到。
 *   未知渠道排在最后，彼此之间按 family 名排序，仍然连续。
 *
 *   ── 「禁用沉底」为什么放在 provider 之前（而不是每个 provider 各自沉底）
 *     用户说的「这个渠道」指的是列表里按 family 聚成的那一组（渠道列显示的就是
 *     family 名，chips 也按 family 筛）。若放在 provider 之后，多 provider 渠道会变成
 *     「国内版启用 → 国内版禁用 → 国际版启用 → 国际版禁用」——禁用号夹在两组之间，
 *     仍不是「这个渠道最下面」。放在 provider 之前才是「整组末尾」。
 *     代价：混合视图下同 family 内会出现「国际版启用号排在国内版禁用号之前」，
 *     这与「先把能用的排前面」的诉求一致，不是错位。
 *
 *   ── 渠道组本身的位置不变（用户确认口径）
 *     某个渠道的账号**全部**禁用时，该组仍待在它 declaration 顺序的位置，
 *     不会整组跳到列表最后 —— 位置可预测优先于「空的/全禁用的组沉底」。
 *
 * ── 为什么 export
 *   scripts/check-regression.mjs 的纯函数档直接调它做性质测试（同渠道连续、
 *   排序确定、不改输入、禁用沉底、未知渠道兜底）。不导出就只能靠静态正则断言，
 *   而「排序比较器里有没有 family 主键」这种语义无法用正则可靠锁住。
 */
export function sortByFamily(list) {
  return list
    .map((a, i) => ({ a, i, fam: familyOf(a), off: a?.enabled === false ? 1 : 0 }))
    .sort((x, y) => {
      const fx = FAMILY_ORDER.has(x.fam) ? FAMILY_ORDER.get(x.fam) : RANK_UNKNOWN;
      const fy = FAMILY_ORDER.has(y.fam) ? FAMILY_ORDER.get(y.fam) : RANK_UNKNOWN;
      if (fx !== fy) return fx - fy;
      // 未知渠道：都是 RANK_UNKNOWN，再按名字聚拢（同名渠道仍然连续）
      if (fx === RANK_UNKNOWN && x.fam !== y.fam) return x.fam.localeCompare(y.fam);
      // ② 组内禁用沉底（见上方说明：必须在 provider 之前才是「整组末尾」）
      if (x.off !== y.off) return x.off - y.off;
      // ③ provider 声明顺序
      const px = PROVIDER_ORDER.has(x.a.provider) ? PROVIDER_ORDER.get(x.a.provider) : RANK_UNKNOWN;
      const py = PROVIDER_ORDER.has(y.a.provider) ? PROVIDER_ORDER.get(y.a.provider) : RANK_UNKNOWN;
      if (px !== py) return px - py;
      if (px === RANK_UNKNOWN && x.a.provider !== y.a.provider) return String(x.a.provider).localeCompare(String(y.a.provider));
      // ④ 稳定键：原数组下标
      return x.i - y.i;
    })
    .map((x) => x.a);
}

/** 当前筛选下的账号列表（view 与 revealNewAccounts 共用，避免两处口径漂移） */
function visibleAccounts(s) {
  if (s.activeFamily === "__all__") return sortByFamily(s.accounts);
  const cfg = FAMILIES[s.activeFamily];
  // ★ 2026-11-18：多 provider 渠道在 activeProvider 为空时按「有账号的那个」兜底，
  //   不再把整个列表过滤空（见 defaultChannelOf 的注释）。
  const provider = s.activeProvider || defaultChannelOf(s.activeFamily, s.accounts);
  return sortByFamily(s.accounts.filter(
    (a) => familyOf(a) === s.activeFamily
      && (!cfg?.channels?.length || cfg.channels.length <= 1 || a.provider === provider),
  ));
}

/**
 * 一页账号行 → 表格行 HTML（UI-2 A1：全部视图里按渠道插分组头）。
 *
 * ── 分组头为什么按「本页上一行」判断
 *   分页后同一渠道的账号可能横跨两页：第 1 页末尾是 CodeBuddy、第 2 页开头还是
 *   CodeBuddy。若只在「全量列表里第一次出现」插头，第 2 页就完全没有组头，用户
 *   翻页后失去上下文。所以判据是「本页上一行的 family 与当前行不同（或本页第一行）」，
 *   组头的计数 / 异常摘要仍按**当前筛选范围内的整组**算（不是只算本页那几行）。
 *
 * @param {object[]} pageList 当前页的行（已排序）
 * @param {object[]} scoped   当前筛选范围内的全部行（供组头计数）
 * @param {boolean} isAll     是否「全部账号」视图（只有这里才插组头）
 * @param {object} [s]        页面状态（默认模块 state；显式传入便于单测）
 */
export function accountTableRows(pageList, scoped, isAll, s = state) {
  if (pageList.length === 0) return "";
  const byFamily = new Map();
  if (isAll) {
    for (const a of scoped) {
      const fam = familyOf(a);
      if (!byFamily.has(fam)) byFamily.set(fam, []);
      byFamily.get(fam).push(a);
    }
  }
  const out = [];
  let prevFamily = null;
  for (const a of pageList) {
    const fam = familyOf(a);
    if (isAll && fam !== prevFamily) out.push(familyGroupRow(fam, byFamily.get(fam) || [a]));
    prevFamily = fam;
    out.push(accountRow(a, s));
  }
  return out.join("");
}

function view() {
  if (state.loading && state.accounts.length === 0) {
    return `<div class="page">
      <div class="card"><div class="card__body">
        ${[0, 1, 2, 3].map(() => `<div class="sk-row"><div class="sk sk--circle"></div><div class="sk sk--line"></div></div>`).join("")}
      </div></div>
    </div>`;
  }
  if (state.error && state.accounts.length === 0) {
    return `<div class="page">
      <div class="error">
        <div class="error__title">账号数据加载失败</div>
        <div class="error__text">${esc(state.error)}</div>
        <button class="btn btn--md btn--primary" type="button" data-act="reload">重试</button>
      </div>
    </div>`;
  }

  const isAll = state.activeFamily === "__all__";
  const cfg = isAll ? null : FAMILIES[state.activeFamily];
  const list = visibleAccounts(state);

  const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  const page = Math.min(Math.max(1, state.page), totalPages);
  const pageStart = (page - 1) * PAGE_SIZE;
  const pageList = list.slice(pageStart, pageStart + PAGE_SIZE);

  return `<div class="page">
  <header class="page-head">
    <div class="page-head__text">
      <h1 class="page-head__title">账号</h1>
      <p class="page-head__desc">共 ${list.length} 个账号 · 覆盖 ${new Set(list.map((a) => familyOf(a))).size} 个渠道 · 第 ${pageStart + 1}–${pageStart + pageList.length} 行</p>
    </div>
    <div class="page-head__actions">
      <button class="btn btn--md btn--ghost" type="button" data-refresh-statuses>刷新状态</button>
      <button class="btn btn--md btn--ghost" type="button" data-probe-accounts title="拉一次上游模型列表，按有没有返回内容判断凭据是否还有效">探测凭据</button>
      <button class="btn btn--md btn--ghost btn--hide-sm" type="button" data-act="reload">刷新列表</button>
      <button class="btn btn--md btn--primary" type="button" data-act="open-catalog">添加账号</button>
    </div>
  </header>

  ${dataStrip(list)}
  ${chips(state)}
  ${channelTabs(state)}

  <section class="card">
    <div class="card__body--table">
      <div class="dt-wrap" style="border:0;border-radius:0">
        <table class="dt acc-dt">
          <thead><tr>
            <th>账号</th><th>状态</th>
            <th class="col-num">额度${state.quotasError
              ? `<span class="tiny" style="color:var(--color-warning);font-weight:normal" title="${esc(state.quotasError)}">（刷新失败，显示的是${quotaStaleText()}）</span>`
              : ""}</th>
            <th class="col-num"></th>
          </tr></thead>
          <tbody>${pageList.length === 0
            ? `<tr><td colspan="4" style="padding:var(--space-6) var(--space-3)">${accountsEmptyState(state)}</td></tr>`
            : accountTableRows(pageList, list, isAll)}</tbody>
        </table>
      </div>
    </div>
    <footer class="card__foot" style="justify-content:center">${pager(page, totalPages, list.length)}</footer>
  </section>

  ${isAll || cfg?.custom ? "" : taskPanel(state)}
  ${cfg?.custom ? customChannelsPanel(state) + customChannelForm(state) : ""}
</div>`;
}

function paint() {
  if (container) container.innerHTML = view();
}

// ════════════════════════════════════════════════════════════
// 生命周期
// ════════════════════════════════════════════════════════════

export const meta = {
  title: "账号",
  subtitle: "管理各 provider 账号、渠道与登录",
  eyebrow: "IDENTITIES",
};

export async function render(target) {
  container = target;
  state.loading = true;
  state.error = null;
  paint();

  // ★ 登录卡的中继选项必须在「可能打开登录弹层」之前就位：
  //   用户点「添加账号」→ 目录 → 登录卡，走的是事件委托，中间不会经过 load()。
  //   首帧这里先同步一次空的（state.relays 还没拉到），随后 load() 成功后会再同步。
  syncRelayOptions();

  // ── 事件委托：每次 render 重建，destroy 时一次 abort 全清
  //   ★ 原来的 `let bound = false` + `if (!bound)` 有两个问题：
  //     ① 模块级布尔不随页面生命周期清 → 上一页的 listener 永不移除
  //        （#view 是跨页复用的共享 DOM 元素）→ 跨页累积
  //     ② bound 置 true 后永远不再重新绑定 → 第二次 render 页面点了没反应
  //   改成「每次 render 先 abort 旧的、再建新的」，幂等。
  bindAbort?.abort();
  bindAbort = new AbortController();
  const sig = { signal: bindAbort.signal };

  target.addEventListener("click", async (e) => {
      // 行展开：行内交互控件不触发
      const toggle = e.target.closest("[data-account-toggle]");
      if (toggle && !e.target.closest("button, a, select, input, textarea, label")) {
        const id = toggle.dataset.accountToggle;
        state.expandedAccount = state.expandedAccount === id ? null : id;
        paint();
        return;
      }

      const el = e.target.closest(
        "[data-family-tab], [data-channel-tab], [data-page], [data-act], [data-usage], [data-run-tasks], [data-refresh], [data-delete], [data-od-save], [data-refresh-statuses], [data-probe-accounts], " +
        "[data-relogin], [data-edit-account], " +
        "[data-run-family-tasks], [data-new-channel], [data-edit-channel], [data-cancel-channel], [data-add-channel-key], [data-remove-key], [data-test-key], [data-fetch-models], [data-create-channel], [data-delete-channel], " +
        "[data-pick-icon], [data-clear-icon]"
      );
      if (!el) return;

      if (el.dataset.familyTab !== undefined) {
        state.activeFamily = el.dataset.familyTab;
        state.activeProvider = null;
        state.page = 1;
        state.expandedAccount = null;
        paint();
        return;
      }
      if (el.dataset.channelTab) { state.activeProvider = el.dataset.channelTab; state.page = 1; paint(); return; }
      if (el.dataset.page !== undefined) { state.page = Math.min(Math.max(1, Number(el.dataset.page)), 99999); paint(); return; }
      if (el.dataset.act === "reload") { await load(); return; }
      if (el.dataset.act === "open-catalog") {
        openCatalog({
          onLogin: async () => { await load(); },
          // 见 handleRelogin 里的同名字段：这是「多数流程只调 onRefresh」那条通道的落点
          onListRefresh: async () => { await load(); },
          // 各渠道已有账号数 → 目录里「已有账号」置顶 + 卡上显示账号数
          accountsByFamily: countByFamily(state.accounts),
        });
        return;
      }
      if (el.dataset.refreshStatuses !== undefined) { await refreshStatuses(el); return; }
      if (el.dataset.probeAccounts !== undefined) { await probeAccounts(el); return; }
      if (el.dataset.usage) { await handleUsage(el.dataset.usage); return; }
      if (el.dataset.runTasks) { await handleTasks(el.dataset.runTasks); return; }
      if (el.dataset.refresh) { await handleRefresh(el.dataset.refresh); return; }
      if (el.dataset.delete) { await handleDelete(el.dataset.delete); return; }
      if (el.dataset.relogin) { await handleRelogin(el.dataset.relogin); return; }
      if (el.dataset.editAccount) { await handleEditAccount(el.dataset.editAccount); return; }
      if (el.dataset.odSave) { await saveOdSession(el.dataset.odSave); return; }

      // ── C2b-3 任务面板
      if (el.dataset.runFamilyTasks !== undefined) { await runFamilyTasks(el); return; }

      // ── C2b-4 自定义渠道 CRUD（9 个）
      if (el.dataset.newChannel !== undefined) { newChannelDraft(el); return; }
      if (el.dataset.editChannel) { editChannelDraft(el.dataset.editChannel); return; }
      if (el.dataset.cancelChannel !== undefined) { state.channelDraft = null; paint(); return; }
      if (el.dataset.addChannelKey !== undefined) { addChannelKeyRow(); return; }
      // ★ 2026-11-20：自定义渠道图标上传 / 清除
      if (el.dataset.pickIcon !== undefined) { pickIconFile(); return; }
      if (el.dataset.clearIcon !== undefined) { clearIcon(); return; }
      if (el.dataset.removeKey !== undefined) { removeChannelKeyRow(el); return; }
      if (el.dataset.testKey !== undefined) { await testChannelKey(el); return; }
      if (el.dataset.fetchModels !== undefined) { await fetchChannelModels(el); return; }
      if (el.dataset.createChannel !== undefined) { await saveChannel(el); return; }
      if (el.dataset.deleteChannel) { await deleteChannel(el.dataset.deleteChannel); return; }

      // C1 三项现状：调用记录仍未接（不做，日志页有全局视图）；
      //   编辑 / 重登已于 2026-11-14 接上（见 detailActions 的注释）
  }, sig);

  /**
   * ★ 2026-11-21：自定义渠道表单的输入实时写回 draft。
   *
   * 没有这段，任何一次 paint()（后台 /api/quotas 返回、点筛选 chip、展开账号行…）
   * 都会用 draft 重绘表单，把用户已经打进去的内容清空。
   * 用事件委托而不是逐元素绑定 —— 表单本身是 paint 重建的，绑定会随 DOM 一起丢。
   */
  target.addEventListener("input", (e) => {
    const field = e.target?.dataset?.chDraft;
    if (!field) return;
    // models 在 draft 里是数组（saveChannel 会再 split 一次表单值），
    // 这里存原始字符串、渲染时按 join(",") 还原 —— 存数组会在每个按键都重建，
    // 用户打逗号时中间态（"a,"）会被吃掉。
    setDraftField(field, e.target.value);
  }, sig);

  target.addEventListener("change", async (e) => {
      /**
       * ★ 2026-11-21：select 类字段（渠道类型 / 鉴权头 / 出网通道）写回 draft。
       *
       * ── 为什么 select 要单独一段（虽然它也会触发 input）
       *   实测确认：浏览器的 `<select>` 变更**同时**触发 input 与 change，
       *   所以上面那条 input 委托其实已能覆盖它。这里再写一遍是**冗余但无害**的
       *   双写 —— 保留的理由是：不依赖「input 是否在所有浏览器/所有控件上
       *   都送 select」这一行为细节（Safari 旧版曾有差异），change 是
       *   select 的规范事件，用它兜底更稳。
       *   ★ 上一版注释写成「select 只触发 change、不触发 input」是错的
       *     （审查实测 PROBE 证实 input 也会触发），已改正。
       */
      const draftField = e.target?.dataset?.chDraft;
      if (draftField) { setDraftField(draftField, e.target.value); return; }
      if (e.target?.id === "ch-icon-file") { await handleIconFileChange(e.target); return; }
      // ── C2b-3 任务面板（2 个）
      const taskAuto = e.target.closest("[data-task-auto]");
      if (taskAuto) { await toggleAutoTask(taskAuto); return; }
      const taskTime = e.target.closest("[data-task-time]");
      if (taskTime) { await setAutoTaskTime(taskTime); return; }

      const plan = e.target.closest("[data-opencode-plan]");
      if (plan) { await saveOpencodePlan(plan.dataset.opencodePlan, plan.value, plan); return; }
      // ★ 2026-11-18：账号启用 / 关闭（详情控件区的 switch）
      const enableToggle = e.target.closest("[data-account-enable]");
      if (enableToggle) { await toggleAccountEnabled(enableToggle); return; }
      const relay = e.target.closest("[data-bind-relay]");
      if (relay) { await bindRelay(relay.dataset.bindRelay, relay.value); return; }
      const ipSel = e.target.closest("[data-bind-ip-select]");
      if (ipSel) {
        const textEl = container?.querySelector(`[data-bind-ip="${ipSel.dataset.bindIpSelect}"]`);
        if (textEl) textEl.value = ipSel.value;
        await bindIp(ipSel.dataset.bindIpSelect, ipSel.value);
        return;
      }
      const ipText = e.target.closest("[data-bind-ip]");
      if (ipText) { await bindIp(ipText.dataset.bindIp, ipText.value); return; }
      const jump = e.target.closest("[data-page-jump]");
      if (jump) { state.page = Math.min(Math.max(1, Number(jump.value) || 1), 99999); paint(); return; }
  }, sig);

  await load();
}

export function destroy() {
  // 一次 abort 清掉 click / change 等所有挂在该 signal 上的监听
  if (bindAbort) { bindAbort.abort(); bindAbort = null; }
  container = null;
}
