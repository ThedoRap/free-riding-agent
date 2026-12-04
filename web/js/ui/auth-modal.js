/**
 * 弹层 B：添加账号（渠道目录 → 该渠道的登录/导入卡 + provider tab）
 *
 * ── 要解决的两个旧页面缺陷
 * ① `openAuthModal(family, cfg.channels[0].provider)` 写死第一个 provider，
 *    且 `authSection` 内部没有 provider 切换控件 →
 *    9 个多 provider 渠道的第 2 个 provider 在弹层里根本选不到。
 * ② 卡片类型靠 class 区分不可靠（renderImportCard 也带 login-card）→
 *    「数登录卡」数出 2 张。
 *
 * ── 修法
 * ① 弹层 B 内加 provider tab（仅 provider 数 > 1 时显示），文案用 label
 * ② 每张卡带 data-card-kind="login" | "import" | "custom"
 * ③ 登录按钮统一 data-act="login-start"，具体动作由 data-step 区分
 *
 * ── 状态驱动
 * 卡片的「步骤/状态」由 flows/state.js 的纯函数决定，本文件只拼 HTML。
 * 真实 HTTP 与轮询在接入层，本文件不碰。
 */

import { esc } from "../dom.js";
import { FAMILIES, providersOf, API_KEY_ONLY, CUSTOM_FAMILIES, providerMeta, KEYLESS_PROVIDERS } from "../data/channels.js";
import { loginCardFor, cardKindOf } from "../ui/auth-builders.js";
import { importCard } from "../ui/auth-card.js";
// ★ 2026-11-22：免密钥卡也要能选「出网通道」（用户报「不能加中继」，
//   实际是这张说明卡没有入口 —— 白名单与调度层本来就支持）。
import { relayRowHtml } from "../components/login-ui.js";
import { channelLogo } from "../channel-logos.js";

/**
 * 凭据是「整段 Cookie」的导入型 provider。
 *
 * API_KEY_ONLY 只表达「有没有登录流程」，不表达「粘的是什么」。
 * 这两件事在卡片文案上必须分开：让用户去豆包后台找一个并不存在的 API Key，
 * 是纯粹的误导。豆包工作模式的凭据是浏览器 Cookie 串。
 */
export const COOKIE_IMPORT_PROVIDERS = new Set(["doubao-work"]);

/**
 * 渠道目录墙（弹层 A）
 *
 * ★ 必须带渠道 logo：这一墙是用户唯一「认渠道」的地方，纯文字 + 「N 个通道」
 *   在 40 多个渠道里几乎无法快速定位（CodeBuddy / CatPaw / Cline / Command Code
 *   光看名字也难分）。logo 来源就是 channel-logos.js 现有的 family→图片映射，
 *   缺图渠道由 channelLogo() 内部退化成「品牌色 + 几何图形」SVG，
 *   再缺就退到 GLYPH.custom —— 不会出现空白格，也不会塌布局。
 *
 * ── 2026-11-24 重排（截图实测 33 个渠道平铺成墙）
 *   ① 顶部搜索框：按渠道名 / provider id 过滤，输入即筛（不用回车）
 *   ② 「已有账号」的渠道置顶成一组：用户最常做的是「给已有渠道再加一个号」，
 *      它们此前和从没用过的渠道混在一起按声明顺序排
 *   ③ meta 行显示真实账号数（原来只显示「N 个通道」，和用户无关）
 *   ④ 名称不再单行截断：卡宽允许两行，长名（LobsterAI（有道）/ OpenCode Zen 免费）能读全
 *
 * @param {{accountsByFamily?: Object<string, number>}} [opts] 各渠道已有账号数
 */
export function catalogHtml({ accountsByFamily = {} } = {}) {
  const card = ([family, cfg]) => {
    const count = accountsByFamily[family] || 0;
    const providers = providersOf(family).length;
    // meta 行：有账号 → 徽标数字 + 通道数（多通道才写）；无账号 → 只写通道数
    const providerText = providers > 1 ? `${providers} 个通道` : "1 个通道";
    // 徽标是裸数字：单通道时旁边没有「个账号」字样，加 title + aria-label 说明它是什么
    const countTitle = `已有 ${count} 个账号`;
    const meta = count > 0
      ? `<span class="channel-card__count" title="${esc(countTitle)}" aria-label="${esc(countTitle)}">${count}</span>${providers > 1 ? ` · ${providerText}` : ""}`
      : providerText;
    return `<button type="button" class="channel-card${count > 0 ? " has-accounts" : ""}" data-act="pick-family" data-family="${esc(family)}" data-search="${esc(`${cfg.label} ${family} ${providersOf(family).join(" ")}`.toLowerCase())}">
      ${channelLogo(family, 24)}
      <span class="channel-card__text">
        <span class="channel-card__name">${esc(cfg.label)}</span>
        <span class="channel-card__meta">${meta}</span>
      </span>
    </button>`;
  };
  const all = Object.entries(FAMILIES).filter(([, cfg]) => !cfg.hidden);
  const owned = all.filter(([family]) => (accountsByFamily[family] || 0) > 0);
  const rest = all.filter(([family]) => !(accountsByFamily[family] > 0));

  const section = (title, items, group = "") => items.length
    ? `${title ? `<div class="channel-wall__group"${group ? ` data-group="${group}"` : ""}>${title}</div>` : ""}<div class="channel-wall">${items.map(card).join("")}</div>`
    : "";

  return `<div class="catalog" data-catalog>
    <div class="catalog__search">
      <input class="input" type="search" data-catalog-search placeholder="搜索渠道…" aria-label="搜索渠道" autocomplete="off">
    </div>
    ${section("已有账号", owned, "owned")}
    ${section(owned.length ? "其它渠道" : "", rest, "rest")}
    <p class="catalog__empty" data-catalog-empty hidden>没有匹配的渠道</p>
  </div>`;
}

/**
 * provider tab（仅多 provider 渠道显示）
 *
 * ★ 必须有中性标签「渠道」—— 用户看到两个 pill 不知道在切换什么。
 *   不用「选择版本」：zcode 的两个是**平台**（BigModel / Z.AI）、
 *   opencode 的是**子品牌**（Zen / Go），「版本」只对 6 个区域类渠道成立。
 *   「渠道」是唯一对所有 9 个多 provider 渠道都成立的中性词。
 */
export function providerTabsHtml(family, activeProvider) {
  const providers = providersOf(family);
  if (providers.length <= 1) return "";
  const cfg = FAMILIES[family];
  return `<div class="provider-strip" role="tablist" aria-label="选择渠道">
    <span class="provider-strip__label">渠道</span>
    ${providers.map((p) => {
      const label = cfg.channels.find((c) => c.provider === p)?.label || p;
      const on = p === activeProvider;
      return `<button type="button" class="chip${on ? " is-on" : ""}" role="tab"
        aria-selected="${on ? "true" : "false"}"
        data-act="pick-provider" data-family="${esc(family)}" data-provider="${esc(p)}">${esc(label)}</button>`;
    }).join("")}
  </div>`;
}

/**
 * 导入卡的附加字段（按 provider 定制）
 *
 * ★ 只有 OpenDesign 有：它聊天用 API Key，但查额度需要控制台 Cookie。
 *   旧实现在 renderImportCard 的 options.extraFields 里放这两个字段，
 *   这里逐字保留 name —— opendesign.test.js 断言的就是它们。
 */
function importExtraFieldsOf(provider) {
  if (provider !== "opendesign") return "";
  return `<div class="field-row">
    <div class="field-row__label">
      <label class="field-row__text" for="import-od-session-${esc(provider)}">控制台 Cookie</label>
      <span class="field-row__hint">可选，查额度用；不填也能聊天</span>
    </div>
    <div class="field-row__control">
      <textarea class="input" id="import-od-session-${esc(provider)}" rows="2" data-import-field="odSession" placeholder="登录 open-design.ai/cloud 后 F12 → Request Headers → Cookie 整段粘贴"></textarea>
    </div>
  </div>
  <div class="field-row">
    <div class="field-row__label">
      <label class="field-row__text" for="import-od-workspace-${esc(provider)}">workspaceId</label>
      <span class="field-row__hint">可选，留空自动取 workspaces/current</span>
    </div>
    <div class="field-row__control">
      <input class="input" id="import-od-workspace-${esc(provider)}" type="text" data-import-field="odWorkspaceId" placeholder="留空自动取 workspaces/current">
    </div>
  </div>`;
}

/**
 * 弹层 B 的完整内容。
 *
 * @param {string} family
 * @param {string} provider   当前选中的 provider（默认 providers[0]）
 * @param {object} flow       该 provider 的流程状态（flows/state.js 的形状）
 */
/**
 * @param {string} family
 * @param {string} provider
 * @param {object} flow  该 provider 的登录流程状态
 * @param {{ purpose?: "add"|"relogin" }} [options]
 *        purpose="relogin" 时第二张卡是「用凭据更新这个账号」，不是「添加账号」：
 *        文案改口径、并隐藏「备注名」（重登不改名）。见下方 fallbackImport。
 */
export function authModalHtml(family, provider, flow = {}, options = {}) {
  const cfg = FAMILIES[family];
  if (!cfg) {
    // 显式报错，不静默返回空
    return `<div class="card"><div class="card__body"><p class="status-line status-line--danger">未知渠道：${esc(family)}</p></div></div>`;
  }

  const providers = providersOf(family);
  const active = provider && providers.includes(provider) ? provider : providers[0];
  const tabs = providerTabsHtml(family, active);

  let card;
  if (CUSTOM_FAMILIES.has(family)) {
    card = `<article class="card card--auth" data-card-kind="custom">
  <header class="card__head"><div class="card__titles">
    <h3 class="card__title">${esc(cfg.label)}</h3>
    <p class="card__desc">自定义渠道是「渠道管理」，不属于添加账号流程</p>
  </div></header>
  <div class="card__body"><p class="muted tiny">新增/编辑自定义渠道请到左侧「账号 → 自定义渠道」页。</p></div>
</article>`;
  } else if (KEYLESS_PROVIDERS.has(active)) {
    // ★ 2026-11-22 新增：免密钥渠道（Kilo 免费池 / OpenCode Zen 匿名车道）。
    //
    // 这类渠道**不需要任何用户操作**：没有登录、没有 Key、没有扫码。
    // 账号记录由 cli/serve.js 的 ensureKeylessAccounts() 在启动时自动补。
    // 所以弹层里既不能给登录卡（会渲染出「点击登录」按钮但点了没用），
    // 也不能给导入卡（会引导用户去翻一个不存在的 Key）。
    // 正确处置是**一张说明卡**：告诉他这个是开箱即用的，以及代价是什么。
    //
    // 隐私提示取自后端渠道常量（providerMeta.privacyNotice，2026-11-22 接到
    // providerMeta 之前它是死字段）。
    const meta = providerMeta(active);
    // 提示文案的前端来源是 channels.js 的 notice 字段（后端 privacyNotice
    // 同义，供 API 消费）。两处都写是刻意的：渲染不该等一次 API 往返。
    const notice = meta?.notice || "";
    /**
     * 出网通道（中继）。
     *
     * ★ 2026-11-22 用户报「OpenCode Zen 免费渠道和 Kilo 不能加中继？」——
     *   实测确认：这类渠道**本来就能走中继**（`ai-gateway.kilo.ai` 与
     *   `opencode.ai` 都已在三份白名单里，且不在 RELAY_UNSUPPORTED_PROVIDERS），
     *   但弹层这张说明卡**没有任何中继入口**，账号页虽有「出网通道」编辑器
     *   却不明显 → 用户以为不能加。
     *
     *   这里给两层指引：
     *   ① 卡上直接放选择器（改完立即 PUT 到占位账号，无需重新登录）；
     *   ② 附一句「也可在账号页编辑」，因为那条路径对多账号更顺手。
     *
     * 为什么不复用 loginShell 的 relayRow：这张卡不是 loginShell 渲染的
     * （它是纯说明卡，没有登录动作），直接复用 relaySelectHtml 更准确。
     */
    const relayControl = relayRowHtml("keyless-relay-select");
    card = `<article class="card card--auth" data-card-kind="keyless" data-provider="${esc(active)}">
  <header class="card__head"><div class="card__titles">
    <h3 class="card__title">${esc(meta?.familyLabel || active)}</h3>
    <p class="card__desc">免密钥免费渠道 —— 开箱即用，无需登录或填写 Key</p>
  </div></header>
  <div class="card__body">
    <p class="status-line status-line--ok">该渠道已自动就绪，直接在「模型」页选择即可使用。</p>
    <p class="muted tiny">免费额度由上游公共网关提供，可能与其它用户共享，也可能随时收紧。遇到限流换个时间再试即可。</p>
    ${notice ? `<p class="status-line status-line--warn">${esc(notice)}</p>` : ""}
    <div class="form-row" style="margin-top:12px">
      <label>出网通道</label>
      ${relayControl}
      <p class="muted tiny" style="margin-top:6px">上游在墙外或想换出口 IP 时选中继；也可以到「账号」页点该账号的「编辑」修改。</p>
    </div>
    <button type="button" class="btn btn-block btn-sm" data-act="keyless-relay-save" data-provider="${esc(active)}">保存出网通道</button>
  </div>
</article>`;
  } else if (API_KEY_ONLY.has(active)) {
    const meta = providerMeta(active);
    // ★ 2026-11-17：删掉了这里的 isCookie 分支（原注释说「豆包工作模式不是 API Key
    //   而是整段 Cookie」）。那个判断其实恒为 false —— doubao-work **不在**
    //   API_KEY_ONLY 集合里（它有自己的扫码登录卡 + 下方 Cookie 兜底卡），
    //   所以 this 分支只服务真正的纯 API Key 渠道，文案固定即可。
    //   留着那个永不成立的分支会让下一个人以为这里处理 Cookie 渠道。
    card = importCard({
      title: `${meta?.familyLabel || active} · 导入 API Key`,
      desc: "该渠道只支持粘贴 API Key 导入，没有浏览器登录流程",
      provider: active,
      tokenLabel: "API Key",
      placeholder: active === "mimo-plan" ? "粘贴 Token Plan API Key（tp-... 或 ttp-...）" : "粘贴 API Key",
      apiKeyOnly: true,
      extraFields: importExtraFieldsOf(active),
    });
  } else {
    card = loginCardFor(active, flow);
  }

  // 双卡布局（登录卡 + 导入卡兜底）。
  //
  // ★ 2026-11-17 收窄：兜底导入卡只在**真的有第二条路**的渠道上渲染。
  //   此前条件是 `!API_KEY_ONLY.has(active)` —— 只要有登录流程就再渲染一张
  //   「或手动粘贴凭据」，让用户粘 accessToken。审计结果：
  //     · 36 个有登录流程的渠道里，35 个的真实凭据是 OAuth token / 扫码 session，
  //       普通用户**根本拿不到** accessToken —— 这张卡粘了也用不了，纯占版面；
  //     · 只有 doubao-work 是真 Cookie 导入（扫码被上游 Passport 风控拒绝时，
  //       粘贴 Cookie 是唯一还能走通的退路）。
  //   所以现在只给 doubao-work 渲染兜底卡（它的登录卡是扫码，凭据形态是整段 Cookie，
  //   文案按 Cookie 定制）；其余渠道弹层回归单卡。
  const fallbackIsCookie = COOKIE_IMPORT_PROVIDERS.has(active);
  // ★ 扫码失败时把「粘贴 Cookie」这张卡提到推荐位：
  //   上游风控拒绝无签名扫码（豆包 Passport 三层签名）时扫码基本走不通，
  //   用户此刻需要「换一条路」的明确指路，而不是自己去理解失败文案。
  const qrFailed = flow?.status === "failed";
  // ★ 用途区分（2026-11-14 打磨）：从「重新登录」进来的弹层，第二张卡的语义不是「添加账号」
  //   而是「用凭据更新这个账号」→ 文案换口径、并隐藏「备注名」（重登不该改名）。
  const isRelogin = options?.purpose === "relogin";
  const fallbackImport = fallbackIsCookie
    ? importCard({
      title: qrFailed
        ? "推荐：粘贴 Cookie 导入"
        : (isRelogin ? "或用 Cookie 更新凭据" : "或粘贴 Cookie 导入"),
      desc: qrFailed
        ? "扫码被上游风控拒绝时改用这条：登录 www.doubao.com 后，F12 → Network → 任一请求 → Request Headers → 复制整段 Cookie"
        : "扫码确认失败时用这条：登录 www.doubao.com 后，F12 → Network → 任一请求 → Request Headers → 复制整段 Cookie",
      provider: active,
      tokenLabel: "Cookie",
      placeholder: "sessionid=...; sid_tt=...; ttwid=...; s_v_web_id=...; odin_tt=...; passport_csrf_token=...",
      // 重登场景不需要备注名（改名走账号行的「编辑」）
      hideLabel: isRelogin,
      extraFields: importExtraFieldsOf(active),
    })
    : "";

  const cardCount = fallbackImport ? 2 : 1;
  /**
   * 渠道级提示文案（channels.js 的 notice 字段）。
   *
   * ★ 2026-11-24：原先只有 KEYLESS_PROVIDERS 分支消费 meta.notice ——
   *   Amazon Quick 的 notice 写了「登录要在浏览器完成一次 AWS 登录」「对话走
   *   WebSocket，只支持直连或 SOCKS5 中继」，但普通登录卡从不显示它，
   *   用户要自己踩一次 HTTP 中继的报错才知道。这里在弹层出口统一渲染：
   *   除 keyless（它自己那张说明卡已经印了 notice，避免重复）以外，
   *   有 notice 的 provider 都在卡下方带一行警示。
   */
  const providerNotice = KEYLESS_PROVIDERS.has(active) ? "" : (providerMeta(active)?.notice || "");
  return `<div class="auth-modal" data-auth-modal data-family="${esc(family)}" data-provider="${esc(active)}">
  ${tabs}
  <div class="auth-grid" data-cards="${cardCount}">
    ${card}
    ${fallbackImport}
  </div>
  ${providerNotice ? `<p class="status-line status-line--warn auth-modal__notice" data-provider-notice>${esc(providerNotice)}</p>` : ""}
</div>`;
}

/** 该弹层当前应显示的 provider（默认第一个） */
export function defaultProviderOf(family) {
  return providersOf(family)[0] || null;
}

/** 供验收：某渠道的 provider 数 */
export function providerCountOf(family) {
  return providersOf(family).length;
}
