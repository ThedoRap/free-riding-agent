const KUKU_ORIGIN = "https://kuku.baidu.com";
const BCE_LOGIN_ORIGIN = "https://login.bce.baidu.com";

/** Provider-specific passport configuration copied from the current official pages. */
export function baiduProviderConfig(provider) {
  if (provider === "kuku") {
    return {
      provider,
      tpl: "genflowpro",
      warmupUrl: `${KUKU_ORIGIN}/`,
      referer: `${KUKU_ORIGIN}/`,
      u: `${KUKU_ORIGIN}/`,
      staticPage: `${KUKU_ORIGIN}/m-static/pc-genflow-pro/thirdparty/pass_v3_jump.html`,
    };
  }
  if (provider === "dumate") {
    // BCE's Ym() builds this postlogin URL. Going straight to console.bce.baidu.com
    // skips creation of the CAS session required by DuMate token/get.
    const u = `${BCE_LOGIN_ORIGIN}/postlogin?_timeStamp=${Date.now()}&from=dumate&activate=true&redirect=${encodeURIComponent("https://console.bce.baidu.com")}`;
    return {
      provider,
      tpl: "bceplat",
      warmupUrl: `${BCE_LOGIN_ORIGIN}/?passport_phone=true&from=dumate&loginScene=dumate`,
      referer: `${BCE_LOGIN_ORIGIN}/`,
      u,
      staticPage: `${BCE_LOGIN_ORIGIN}/v3Jump.html`,
    };
  }
  throw new Error(`不支持的百度登录渠道：${provider || "未指定"}`);
}
