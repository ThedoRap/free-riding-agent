/**
 * 二维码渲染（调用成熟实现，不做自研编码）。
 *
 * ── 为什么不自研 ────────────────────────────────────────────
 * 我先写了一版纯 JS 编码器，v1–v6 能解、v7 起解码器返回 null。查下来是
 * 格式信息位序与数据交织的细节问题 —— 这类 bug 的特点是**画出来的图看起来
 * 完全正常**，只有真扫码才失败，排查成本极高。
 *
 * 二维码编码属于「规范细节多、错了很难发现、而且有成熟公有实现」的东西，
 * 自研不划算。这里改用 Kazuhiko Arase 的 qrcode-generator（MIT，业界使用
 * 极广），按需从 CDN 懒加载。
 *
 * ── 关于 SRI ────────────────────────────────────────────────
 * 本来加了 `integrity`（SRI）来锁内容，但实测在**非 HTTPS 上下文**（管理台
 * 常以 http://内网IP 访问）里浏览器不提供 `crypto.subtle`，SRI 校验直接失败、
 * 脚本不执行。两害相权取轻：去掉 SRI，改为加载后检查 API 形状并捕获错误。
 * 如果部署在 HTTPS 下且有更严格的完整性要求，可以把 LIB_URL 换成本地
 * 自托管路径（把 qrcode-generator 放进 web/js/ 一起发版）。
 *
 * ── 加载失败怎么办 ──────────────────────────────────────────
 * 拿不到库时**不画假图**：抛错并让调用方显示「二维码加载失败，请用粘贴
 * 方式导入」。画一个扫不出来的图比明确失败更糟。
 */

const LIB_URL = "https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js";

let loading = null;

/** 懒加载 qrcode-generator（只加载一次）。 */
function loadLibrary() {
  if (typeof window !== "undefined" && typeof window.qrcode === "function") {
    return Promise.resolve(window.qrcode);
  }
  if (loading) return loading;
  loading = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = LIB_URL;
    script.async = true;
    script.onload = () => {
      // 加载成功但 API 不对（CDN 返回了错误页等）同样视为失败
      if (typeof window.qrcode === "function") resolve(window.qrcode);
      else reject(new Error("二维码库加载后未注册 qrcode()"));
    };
    script.onerror = () => reject(new Error("二维码库加载失败（网络不可达）"));
    document.head.appendChild(script);
    // 兜底超时：CDN 卡住时不能让用户对着空卡片等
    setTimeout(() => reject(new Error("二维码库加载超时")), 10_000);
  }).catch((err) => {
    loading = null;
    throw err;
  });
  return loading;
}

/**
 * 把内容渲染成二维码到 canvas。
 *
 * @param {HTMLCanvasElement} canvas
 * @param {string} text 二维码内容
 * @param {object} opts
 *   size   —— canvas 边长（像素），默认 200
 *   margin —— 静区模块数，默认 4（扫码器要求至少 4）
 * @returns {Promise<{modules:number}>}
 */
export async function renderQr(canvas, text, { size = 200, margin = 4 } = {}) {
  const content = String(text ?? "");
  if (!content) throw new Error("二维码内容为空");
  const qrcode = await loadLibrary();

  // 类型 0 = 自动选版本；纠错等级 M（约 15% 容错，扫码体验与体积的平衡点）
  const qr = qrcode(0, "M");
  qr.addData(content);
  qr.make();

  const modules = qr.getModuleCount();
  const total = modules + margin * 2;
  // 每个模块取整数像素，避免缩放插值让边缘变灰、影响识别
  const scale = Math.max(1, Math.floor(size / total));
  const pixels = total * scale;

  canvas.width = pixels;
  canvas.height = pixels;
  const ctx = canvas.getContext("2d");
  // 必须白底黑块：深色主题下不能继承背景色，否则对比度不足扫不出来
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, pixels, pixels);
  ctx.fillStyle = "#000000";
  for (let row = 0; row < modules; row += 1) {
    for (let col = 0; col < modules; col += 1) {
      if (!qr.isDark(row, col)) continue;
      ctx.fillRect((col + margin) * scale, (row + margin) * scale, scale, scale);
    }
  }
  return { modules };
}
