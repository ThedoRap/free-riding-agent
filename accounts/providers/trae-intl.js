/**
 * trae-intl —— Trae Work 国际版（trae.ai）。
 *
 * 与 CN 版（`trae`）的差异只有**区域端点**与 `package_type`：
 *
 * | 能力 | CN (`trae`) | 国际 (`trae-intl`) |
 * |---|---|---|
 * | agent       | trae-api-cn.mchost.guru | core-normal.trae.ai |
 * | account     | api.trae.cn             | grow-normal.trae.ai |
 * | iCube       | api.trae.com.cn         | icube-normal.trae.ai |
 * | consoleHost | www.trae.cn             | www.trae.ai |
 * | packageType | stable_cn               | stable_intl |
 *
 * 端点取自国际版客户端 `product.json` 的 `bootConfig.<能力>.trae.normal`；
 * `core-normal.trae.ai` 已实测可达（未鉴权返回的 401 报文与 CN 完全一致，
 * 说明协议同构）。consoleHost 必须分家 —— 拿 CN 域给国际账号登录会在错的
 * 账号体系上授权、走完也不回调。
 *
 * 区域判定集中在 `gateway/trae.js::traeRegionOf()`（按 id 含 intl/global），
 * 这里只声明身份常量，端点不重复写一遍。
 */
export const traeIntl = {
  id: "trae-intl",
  label: "Trae Work 国际版",
  family: "trae",
  channel: "trae-intl",
  host: "core-normal.trae.ai",
  auth: "trae",
  chat: {
    baseUrl: "https://core-normal.trae.ai/api/agent/v3/llm_utils_chat",
    forceStream: true,
    format: "trae",
  },
  headers: {
    Accept: "text/event-stream",
    "User-Agent": "Trae/0.1.52",
  },
};
