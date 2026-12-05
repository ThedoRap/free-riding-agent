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
  mimo: "mimo.png",
  catpaw: "catpaw.png",
  xiaohuanxiong: "raccoon.png",
  trae: "trae.png",
  qoder: "qoder.png",
  qwenwork: "qwenwork.png",
  cline: "cline.png",
  autoclaw: "autoclaw.png",
  opencode: "opencode-go.png",
  // ★ 2026-11-22：免密钥的 Zen 车道复用 OpenCode 的 logo —— 同为 opencode.ai
  //   的端点，伪造另一个 logo 会让用户以为那是另一家公司。
  "opencode-zen-free": "opencode-go.png",
  // OpenDesign 官方 logo（r.open-design.ai 下载的 SVG，单色 #202020 → 走 mask 跟随品牌色）
  opendesign: "opendesign.svg",
  // ★ 2026-11-22：Kilo 官方 favicon（kilo.ai/favicon/favicon.svg，675 字节）。
  //   ⚠️ 这是**彩色** SVG（黄底 #FFDD00 + 黑色图形），不能走 mask ——
  //   mask 只用 alpha 通道，会把黄底丢掉、只剩一块单色剪影。
  //   所以登记进 COLOR_SVG 集合，让它走 <img> 保留原色。
  kilo: "kilo.svg",
  // ★ 2026-11-22：LobsterAI（有道）官方图标（102×102 PNG，彩色）。
  "lobsterai": "lobsterai.png",
  // ★ 2026-11-28：Capy 官方 favicon（https://capy.ai/favicon.svg）。
  //   使用原版双色 SVG（黑描边 + 白色面部，内含 light/dark 媒体查询），
  //   登记进 COLOR_SVG 走 <img> 原色渲染，避免被单色 mask 压成纯橙色剪影。
  capy: "capy.svg",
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
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）官方图标（128×128 PNG，3321 字节，
  //   取自 .rea-stepcode/stepcode-128.png）。白底圆环图形，深色主题下自带白底衬
    //   （.channel-logo.has-image 的 background 就是 rgba(255,255,255,.9)），
  //   不需要走 mask。
  stepcode: "stepcode.png",
};

/**
 * **彩色** SVG 的集合 —— 这些走 `<img>` 而不是 mask。
 *
 * ── 为什么需要这个清单
 *   下面的渲染逻辑默认「所有 .svg 都是单色、fill=currentColor」，用 mask 上色。
 *   但彩色 SVG（自带背景色/多色图形）走 mask 会丢掉所有颜色 ——
 *   比如 Kilo 的 favicon 是黄底黑字，mask 后只剩一块单色的鱼形剪影。
 *
 * ── 为什么不自动判断
 *   扫描 SVG 源码找硬编码 fill 颜色，规则脆弱（渐变、CSS 变量、内联 style 都漏）。
 *   显式登记更可靠：新增彩色 SVG 时手动加进来，一行的事。
 */
const COLOR_SVG = new Set(["kilo", "capy"]);

const BRAND = {
  codebuddy: "#4f8cff",
  zcode: "#a78bfa",
  loomy: "#f472b6",
  minimax: "#f59e0b",
  mimo: "#ff6900",
  catpaw: "#fb923c",
  xiaohuanxiong: "#22d3ee",
  trae: "#34d399",
  qoder: "#60a5fa",
  qwenwork: "#6366f1",
  cline: "#818cf8",
  autoclaw: "#f87171",
  teleagent: "#38bdf8",
  dumate: "#fbbf24",
  doubao: "#1664ff",
  opencode: "#94a3b8",
  // 免密钥 Zen：同品牌色（同一家的端点）
  "opencode-zen-free": "#94a3b8",
  // Kilo：取自官方 favicon 的黄底（#FFDD00 是它的主色块）。
  // ★ 2026-11-22 更新：已有官方 SVG，不再走几何兜底；此色用于
  //   「图片加载失败」时的回退着色。
  kilo: "#ffdd00",
  // LobsterAI（有道）：有道品牌蓝。
  lobsterai: "#1a6cf5",
  // Capy：品牌主色（官网深色主题的强调色）。
  capy: "#f97316",
  // Amazon Quick / AWS：AWS 主品牌橙（Squid Ink 橙 #FF9900 是 AWS 官方强调色）。
  amazonquick: "#ff9900",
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
  // ★ 2026-12-04：StepCode（阶跃星辰桌面端）。官方图标是白底圆环 + 深色图形，
  //   深色主题下用浅灰当品牌色（图片加载失败退回几何图形时也保持可见）。
  stepcode: "#e8e8e8",
};

/** 各渠道的几何兜底图形（24×24）。 */
const GLYPH = {
  dumate: '<rect x="3.5" y="6" width="11" height="8" rx="2.4" fill="none" stroke="currentColor" stroke-width="1.7"/><rect x="10.5" y="11" width="10" height="7" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.7" opacity=".75"/>',
  /**
   * Amazon Quick：**几何兜底**，不是官方 logo。
   *
   * 本机没有 AWS / Amazon Quick 的官方图形资源（仓库 web/assets/providers/ 里
   * 没有 aws/quick/amazon 相关文件，参考实现 Go 仓库也不带图标），而本轮禁止
   * 联网下载 —— 所以按文件头「没有官方图标就现画几何图形」的约定给一个
   * 可辨识的兜底：方框 + 右下角的「快进」双三角（Quick 的语义）。颜色用 AWS 橙。
   * 将来拿到官方 SVG 时登记进 IMAGE 即可替换（一行）。
   */
  amazonquick: '<rect x="3" y="4" width="12.5" height="16" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M15.5 9.2 22 12l-6.5 2.8z" fill="currentColor" stroke="none"/><path d="M15.5 14.4 22 17.2 15.5 20z" fill="currentColor" stroke="none" opacity=".7"/>',
  custom: '<path d="M9 4v4M15 4v4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M12 17v3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
};

/** 图片资源的基础路径（相对站点根）。 */
const ASSET_BASE = "assets/providers";

/**
 * 属性值转义（只用于自定义图标 data URL）。
 *
 * 为什么不直接复用 dom.js 的 esc：本模块是纯字符串拼接、不 import 别的模块
 * （模型页/额度页/账号页都依赖它，多一层依赖就多一条循环引用的风险）。
 * 这里要覆盖的只有双引号、尖括号、& 三种会破坏属性或标签的字符 ——
 * data URL 的字符集是 base64 + `;:,/`，不含引号尖括号，正常情况是恒等转换。
 */
function escAttr(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * 渠道 logo 标记。
 * 优先用官方图片；没有图片时退化到「品牌色 + 几何图形」的 SVG。
 *
 * @param {string} family 渠道 family id
 * @param {number} size 期望尺寸（像素）
 * @param {string|null} [customIcon] 用户上传的图标（data URL）。
 *   自定义渠道（family 形如 `ch-xxxx`）在「添加/编辑渠道」里可上传，
 *   存在 custom-channels.json 的 `icon` 字段。传了就直接用它渲染 —— 优先于
 *   下面所有内置路径，因为用户明确表达了「我要这个图标」。
 *   ★ 值可能来自历史数据（读取侧不校验），所以这里的 <img onerror> 必须
 *     在失败时退回几何图形，而不是留一块空白。
 */
export function channelLogo(family, size = 22, customIcon = null) {
  const box = size + 14;
  if (customIcon) {
    // 写入路径已按白名单校验（服务端 normalizeIcon 只放行 png/jpeg/gif/webp 的
    // base64 data URL）；但**读取侧不校验**历史值（见上方 JSDoc），所以这里
    // 仍要 escAttr 转义 + onerror 兜底 —— 脏数据渲染失败时退回几何图形，
    // 不会留下一块空白，也不会撑破属性。
    return `<span class="channel-logo has-image" style="--logo-size:${box}px">`
      + `<img src="${escAttr(customIcon)}" alt="" width="${size}" height="${size}" loading="lazy" `
      + `onerror="this.parentNode.classList.remove('has-image');this.remove()">`
      + `</span>`;
  }
  const file = IMAGE[family];
  if (file) {
    // 单色 SVG 走 mask：颜色跟随品牌色（<img> 里 currentColor 会变黑，深色主题不可见）。
    // ★ 彩色 SVG（COLOR_SVG 里登记的）例外 —— 它们自带颜色，走下面的 <img> 分支。
    if (file.endsWith(".svg") && !COLOR_SVG.has(family)) {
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
