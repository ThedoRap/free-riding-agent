/**
 * 渠道 logo。
 *
 * ── 数据来源 ─────────────────────────────────────────────
 * `web/assets/providers/*.png` 取自上游实测 `上游/ui/assets/providers/`
 * 的官方图标（39 个，含各家真实品牌图形）。上游实测 本身用 `icon: 'xxx.png'`
 * 引用这些文件。
 *
 * ── 为什么还要 SVG 兜底 ───────────────────────────────────
 * 新增渠道可能没有对应图片（上游实测 目录里也不全），此时按「品牌色 + 几何图形」
 * 现画一个，而不是退化成首字母——首字母在
 * CodeBuddy / CatPaw / Cline / CommandCode 之间几乎无法区分。
 */

/**
 * 渠道 → 图片文件（**含扩展名**）。
 *
 * ── 图标来源 ─────────────────────────────────────────────
 * png 来自上游实测；xai/kimi/meta 三张
 * 单色 SVG 取自 上游（router-for-me/上游）assets/logo/；
 * devin 取自 devin.ai 官网 favicon（48×48 PNG）。
 *
 * ── SVG 为什么用 mask 而不是 <img> ───────────────────────
 * xai/kimi/meta 的 SVG 是 fill="currentColor" 的单色图形——放进 <img> 时
 * currentColor 解析为黑色，深色主题下几乎不可见。改用 CSS mask 渲染：
 * 形状来自 SVG 的 alpha 通道，颜色用容器已有的 --logo-color（品牌色），
 * 与几何兜底图形同一套配色行为。
 *
 * 没有官方图标的渠道不要写在这里（会 404 后回退几何图形）。
 */
const IMAGE = {
  codebuddy: "workbuddy.png",
  zcode: "zcode.png",
  loomy: "loomy.png",
  minimax: "minimax.png",
  catpaw: "catpaw.png",
  xiaohuanxiong: "raccoon.png",
  trae: "trae.png",
  qoder: "qoder.png",
  cline: "cline.png",
  autoclaw: "autoclaw.png",
  opencode: "opencode-go.png",
  // OpenDesign 官方 logo（r.open-design.ai 下载的 SVG，单色 #202020 → 走 mask 跟随品牌色）
  opendesign: "opendesign.svg",
  kuku: "kuku.png",
  monkeycode: "monkeycode.png",
  commandcode: "commandcode.png",
  accio: "accio.png",
  codearts: "codearts.png",
  antigravity: "antigravity.png",
  officeace: "officeace.png",
  orcaterm: "orcaterm.png",
  // DuMate 的图标取自官方门户导航图（原图 528×152 横版：左侧方形图标 + 右侧「百度搭子」
  // 字样）。只裁了左侧图标部分（x 5–144 / y 13–143，补成 140×140 正方形）：
  // 横版图直接塞进 22px 方形槽位会被压成一条看不清的细条，所以必须裁。
  dumate: "dumate.png",
  // 豆包工作模式：官方彩色 PNG。豆包 logo 是纯蓝（#1664FF 系）实心图形，
  // 深色主题下自带白底衬（.channel-logo.has-image 的 background 就是 rgba(255,255,255,.9)），
  // 不需要像单色 SVG 那样走 mask。
  doubao: "doubao-work.png",
  // TeleAgent 的官方图是 142×26 的横版 SVG（盾形图标 + 「中国电信」字样 + 域名），
  // 且内部嵌了 4 张 base64 PNG。这里只取盾形图标本身、栅格化成 256×256 透明底 PNG：
  // 直接放原 SVG 的话，横版比例在 22px 方形槽位里会被压扁，而且 65KB 的体积
  // 对一个 22px 图标毫无必要。透明底比白底更好——深色主题下不会出现一块白方块。
  teleagent: "teleagent.png",
  // CPA 六渠道：codex/claude 有现成官方图（openai / anthropic）；
  // grok/kimicode/muse/devin 的图标取自 上游 与 devin.ai（见文件头说明）。
  codex: "openai.png",
  claude: "anthropic.png",
  grok: "xai.svg",
  // kimicode/kimiwork：2026-10-25 用户提供彩色 PNG（kimi 官方 logo），不再走单色 mask
  kimicode: "kimi.png",
  kimiwork: "kimi.png",
  muse: "meta.svg",
  // MuseWeb：用户提供的水晶小人（原图 1600×1600 白底）。已抠成透明底并缩到 256×256
  // （原图 1.4MB，对 22px 图标毫无必要；白底在深色主题下会变成一块白方块）。
  museweb: "museweb.png",
  devin: "devin.png",
  ollama: "ollama-local.png",
};

const BRAND = {
  codebuddy: "#4f8cff",
  zcode: "#a78bfa",
  loomy: "#f472b6",
  minimax: "#f59e0b",
  catpaw: "#fb923c",
  xiaohuanxiong: "#22d3ee",
  trae: "#34d399",
  qoder: "#60a5fa",
  cline: "#818cf8",
  autoclaw: "#f87171",
  teleagent: "#38bdf8",
  dumate: "#fbbf24",
  doubao: "#1664ff",
  opencode: "#94a3b8",
  opendesign: "#7c8cf8",
  kuku: "#60a5fa",
  monkeycode: "#a3e635",
  commandcode: "#c084fc",
  accio: "#ff6a00",
  codearts: "#ef4444",
  antigravity: "#4285f4",
  officeace: "#e11d48",
  orcaterm: "#0ea5e9",
  custom: "#94a3b8",
  // CPA 六渠道的品牌色
  codex: "#10a37f",
  claude: "#d97757",
  grok: "#64748b",
  kimicode: "#2dd4bf",
  kimiwork: "#14b8a6",
  muse: "#0866ff",
  museweb: "#c9d4f0",
  devin: "#8b5cf6",
  ollama: "#111827",
};

/** 各渠道的几何兜底图形（24×24）。 */
const GLYPH = {
  dumate: '<rect x="3.5" y="6" width="11" height="8" rx="2.4" fill="none" stroke="currentColor" stroke-width="1.7"/><rect x="10.5" y="11" width="10" height="7" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.7" opacity=".75"/>',
  custom: '<path d="M9 4v4M15 4v4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M12 17v3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
};

/** 图片资源的基础路径（相对站点根）。 */
const ASSET_BASE = "assets/providers";

/**
 * 渠道 logo 标记。
 * 优先用官方图片；没有图片时退化到「品牌色 + 几何图形」的 SVG。
 *
 * @param {string} family 渠道 family id
 * @param {number} size 期望尺寸（像素）
 */
export function channelLogo(family, size = 22) {
  const file = IMAGE[family];
  const box = size + 14;
  if (file) {
    // 单色 SVG 走 mask：颜色跟随品牌色（<img> 里 currentColor 会变黑，深色主题不可见）
    if (file.endsWith(".svg")) {
      const color = BRAND[family] || BRAND.custom;
      const url = `${ASSET_BASE}/${file}`;
      // 单引号：这个字符串要嵌进 style="…" 双引号属性里，双引号会把属性截断
      const mask = `url('${url}') center / contain no-repeat`;
      return `<span class="channel-logo has-image" style="--logo-size:${box}px;--logo-color:${color}">`
        + `<span aria-hidden="true" style="display:block;width:${size}px;height:${size}px;`
        + `background-color:currentColor;-webkit-mask:${mask};mask:${mask}"></span>`
        + `</span>`;
    }
    return `<span class="channel-logo has-image" style="--logo-size:${box}px">`
      + `<img src="${ASSET_BASE}/${file}" alt="" width="${size}" height="${size}" loading="lazy" `
      + `onerror="this.parentNode.classList.remove('has-image');this.remove()">`
      + `</span>`;
  }
  const color = BRAND[family] || BRAND.custom;
  const glyph = GLYPH[family] || GLYPH.custom;
  return `<span class="channel-logo" style="--logo-color:${color};width:${box}px;height:${box}px">`
    + `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">${glyph}</svg>`
    + `</span>`;
}

/** 渠道品牌色（图表等处复用）。 */
export function channelColor(family) {
  return BRAND[family] || BRAND.custom;
}

export const CHANNEL_BRANDS = BRAND;
