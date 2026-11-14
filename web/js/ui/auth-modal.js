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
import { FAMILIES, providersOf, API_KEY_ONLY, CUSTOM_FAMILIES, providerMeta } from "../data/channels.js";
import { loginCardFor, cardKindOf } from "../ui/auth-builders.js";
import { importCard } from "../ui/auth-card.js";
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
 */
export function catalogHtml() {
  const rows = Object.entries(FAMILIES)
    .filter(([, cfg]) => !cfg.hidden)
    .map(([family, cfg]) => {
      const count = providersOf(family).length;
      const countText = count > 1 ? `${count} 个通道` : "1 个通道";
      return `<button type="button" class="channel-card" data-act="pick-family" data-family="${esc(family)}">
        ${channelLogo(family, 24)}
        <span class="channel-card__text">
          <span class="channel-card__name">${esc(cfg.label)}</span>
          <span class="channel-card__meta">${esc(countText)}</span>
        </span>
      </button>`;
    })
    .join("");
  return `<div class="channel-wall">${rows}</div>`;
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
  } else if (API_KEY_ONLY.has(active)) {
    const meta = providerMeta(active);
    // ★ 豆包工作模式不是「API Key」而是「整段 Cookie」：
    //   卡片文案必须说清粘贴什么，否则用户会去豆包后台找并不存在的 API Key。
    const isCookie = COOKIE_IMPORT_PROVIDERS.has(active);
    card = importCard({
      title: isCookie ? `${meta?.familyLabel || active} · 导入 Cookie` : `${meta?.familyLabel || active} · 导入 API Key`,
      desc: isCookie
        ? "粘贴完整 Cookie（F12 → Network → 任一 doubao.com 请求 → Request Headers → Cookie 整段复制）"
        : "该渠道只支持粘贴 API Key 导入，没有浏览器登录流程",
      provider: active,
      tokenLabel: isCookie ? "Cookie" : "API Key",
      placeholder: isCookie
        ? "sessionid=...; sid_tt=...; ttwid=...; s_v_web_id=...; odin_tt=...; passport_csrf_token=..."
        : "粘贴 API Key",
      apiKeyOnly: true,
      extraFields: importExtraFieldsOf(active),
    });
  } else {
    card = loginCardFor(active, flow);
  }

  // 双卡布局（登录卡 + 导入卡兜底），与旧页面 auth-grid 语义一致但用新组件
  // ★ 豆包工作模式靠这张兜底卡提供「第二种加号方式」（扫码 / 粘贴 Cookie）：
  //   它的登录卡是扫码（qr-poll），凭据形态是整段 Cookie，所以文案按 Cookie 定制。
  const fallbackIsCookie = COOKIE_IMPORT_PROVIDERS.has(active);
  // ★ 1c：扫码失败时把「粘贴 Cookie」这张卡**提到推荐位**。
  //   上游风控拒绝无签名扫码（豆包 Passport 三层签名）时，扫码这条基本走不通，
  //   用户此刻最需要的是「换一条路」的明确指路，而不是自己去理解失败文案。
  const qrFailed = flow?.status === "failed";
  // ★ 用途区分（2026-11-14 打磨）：从「重新登录」进来的弹层，第二张卡的语义不是「添加账号」
  //   而是「用凭据更新这个账号」→ 文案换口径、并隐藏「备注名」（重登不该改名）。
  const isRelogin = options?.purpose === "relogin";
  const fallbackImport = (!API_KEY_ONLY.has(active) && !CUSTOM_FAMILIES.has(family))
    ? importCard({
      title: fallbackIsCookie
        ? (qrFailed
          ? "推荐：粘贴 Cookie 导入"
          : (isRelogin ? "或用 Cookie 更新凭据" : "或粘贴 Cookie 导入"))
        : (isRelogin ? "或用凭据更新这个账号" : "或手动粘贴凭据"),
      desc: fallbackIsCookie
        ? (qrFailed
          ? "扫码被上游风控拒绝时改用这条：登录 www.doubao.com 后，F12 → Network → 任一请求 → Request Headers → 复制整段 Cookie"
          : "扫码确认失败时用这条：登录 www.doubao.com 后，F12 → Network → 任一请求 → Request Headers → 复制整段 Cookie")
        : (isRelogin
          ? `粘贴新的 accessToken / Cookie，保存后覆盖这个 ${esc(providerMeta(active)?.familyLabel || active)} 账号的凭据（不会新建账号）`
          : "登录流程走不通时，可直接粘贴 accessToken / Cookie"),
      provider: active,
      tokenLabel: fallbackIsCookie ? "Cookie" : "accessToken",
      placeholder: fallbackIsCookie
        ? "sessionid=...; sid_tt=...; ttwid=...; s_v_web_id=...; odin_tt=...; passport_csrf_token=..."
        : "粘贴凭据",
      // 重登场景不需要备注名（改名走账号行的「编辑」）
      hideLabel: isRelogin,
      extraFields: importExtraFieldsOf(active),
    })
    : "";

  const cardCount = fallbackImport ? 2 : 1;
  return `<div class="auth-modal" data-auth-modal data-family="${esc(family)}" data-provider="${esc(active)}">
  ${tabs}
  <div class="auth-grid" data-cards="${cardCount}">
    ${card}
    ${fallbackImport}
  </div>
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
