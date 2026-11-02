import { createHash } from "node:crypto";
import { directFetch } from "../net/direct-fetch.js";
import { logInfo, logWarn } from "./logbuf.js";

/**
 * WorkBuddy 成长任务（CodeBuddy 国内版）。
 *
 * 上游约束 * school.rs 的 mini_chat_event；其上游来源是上游实测 task_runner.py 的 M1-M15
 * 实测沉淀）。
 *
 * ── 这到底是什么─────────────────────────────────────────────
 * 上游把「用产品换积分」做成一棵任务树：建画布、用模板、用专家、用技能、
 * 发对话……完成任务送 Credit 与 Energy。任务由上游监测**客户端上报的行为
 * 事件**（/v2/report）点亮，因此用与真实客户端同形状的事件把成就态补齐，
 * 再走真实领奖端点入账。
 *
 * ── 形状纪律（上一版失败的根因）─────────────────────────────
 * 服务端按**形状**归账：eventCode、判据字段、指纹域、甚至 header 的
 * Origin/Referer/UA 都要逐字对齐实测形状——多一个键、少一个键、换一个
 * 事件码，上游都返回 HTTP 200 但**静默丢弃**，任务永远点不亮。
 * 上一版自创了 9 类事件码（skill_actual_use / chat_message_sent /
 * mini_program_chat……），全部被静默丢弃。本版逐字上游约束 * events.rs，不要「顺手统一字段」。
 *
 * ── 端点（三套域，各有各的头与指纹）─────────────────────────
 *   chat 域  https://copilot.tencent.com  任务列表 / accept / claim / 能量 / 领养
 *   billing 域 https://www.codebuddy.cn   常规事件上报 POST /v2/report
 *   web 域    https://www.workbuddy.cn    Library_read 上报 + claim 降级
 *
 * ── 安全取向（与参考一致）────────────────────────────────────
 * 只在用户显式开启任务时执行；不可伪造的任务（真实捐款）直接跳过；
 * 写请求之间有间隔（1200ms），不做无节制的批量刷。
 *
 * ── 动态泛化（2026-10-29，expert_use_* 同类任务）─────────────
 * 精确映射（TASK_SPECS）优先；未命中只对 expert_use_ 前缀且 target=1 的
 * 任务动态解析：jump_url（含 URL 编码 deeplink）/ 任务文本里的 ex_ id 走
 * 市场精确 id 校验；都确认不了再用标题/描述里的书名号/引号名称做市场
 * keyword（市场名与 keyword 有交集才认）。市场查不到就**零上报跳过** ——
 * 绝不拿 DEFAULT/COS 回退表冒充目标（发错专家等于打错靶）。单轮动态
 * 专家数量有硬顶（MAX_DYNAMIC_EXPERTS_PER_RUN，与 maxTasks 取小）。
 */

const CHAT_BASE = "https://copilot.tencent.com";
const BILL_BASE = "https://www.codebuddy.cn";
const WEB_BASE = "https://www.workbuddy.cn";
/** 写动作间隔（上游实测 所有写动作硬性 ≥1s，秒发易触发风控）。 */
const GROWTH_WRITE_GAP_MS = 1200;
/** 上报后等服务端归账再回读的时长。 */
const SETTLE_MS = 1800;
/** 单请求超时（小请求，20s 与计费域同口径）。 */
const REQUEST_TIMEOUT_MS = 20_000;
/** 单轮动态 expert_use_* 任务的硬顶（防未知任务面放大写量；与 maxTasks 取小）。 */
const MAX_DYNAMIC_EXPERTS_PER_RUN = 5;

// 三套 UA（上游实测 实测值，逐字）
const DESKTOP_UA = "WorkBuddy/5.5.6 WorkBuddy/5.5.6 CLI/2.137.1";
const CLI_UA = "CLI/2.63.2 CodeBuddy/2.63.2";
const WEB_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";

// 内置回落表（实测可用值；市场接口抖动时兜底）
const DEFAULT_SCENES = [
  [0, "幻灯片"], [2, "视频生成"], [4, "深度研究"], [6, "文档处理"],
  [8, "数据分析"], [10, "可视化"], [12, "金融服务"], [14, "产品管理"],
];
const DEFAULT_EXPERT_IDS = [
  "ContentCreator", "UiDesigner", "DataAnalyticsReporter",
  "ChinaEcommerceOperationsExpert", "DouyinStrategist", "SalesCoach",
  "BrandGuardian", "XiaohongshuOperationsExpert",
];
const DEFAULT_TEAM_IDS = [
  "CloudOpsTeam", "SoftwareCompany", "TradingAgentTeam",
  "GPTResearcherTeam", "MarketingCampaignTeam",
];
const DEFAULT_SKILL_IDS = [
  ["skill_2096525080079265792", "pptx"],
  ["skill_2096528888507297792", "xlsx"],
  ["skill_2070033533400236032", "qqmusic"],
  ["skill_2095322904487550976", "pdf"],
];
const LIGHTHOUSE_FALLBACK = [["ex_2cvvUZQhDyeJ", "腾讯轻量云专家"]];
const PE_THEME = "theme-tkmw7j";
const PE_THEME_NAME = "和平精英激战金秋";
// COS 静态专家清单（团队专家市场列表很薄，COS 有全量 52 个 team）
//（**仅限 team/固定专家回落路径使用**：动态 expert_use_* 不得拿回退表冒充目标）
const COS_EXPERT_URL =
  "https://acc-1258344699.cos.accelerate.myqcloud.com/workbuddy/expert-marketplace/expert_center.json";
const PLAYBOOK_BASE = "https://static.workbuddy.cn/workbuddy/playbook";
const LIBRARY_DOC_URL = "https://www.workbuddy.cn/space/d/o0KWYeynteVv06UnAZqIFm";
// Buddy 应用承载（实测用企鹅教师助手，同一组事件满足 Buddy_App 与 _QQ）
const BUDDY_APP = ["cb_y5Dy46tPQGGWtueMxXbe", "企鹅教师助手"];
// 开学季活动 id（school_season 事件必带 activityId，否则不关联任务）
const SCHOOL_ACTIVITY_ID = "school_open_day_2026";

/**
 * 任务映射表（task_code → 完成定义）。逐条对照 spec.rs 的 spec_of。
 * 未登记的任务码：expert_use_ 前缀且 target=1 走动态解析（见下方
 * 「动态 expert_use_* 泛化」一节），其余在有实测判据前保守跳过
 * （发错形状的事件不仅点不亮，还可能让那一天的上报被风控计入）。
 */
const TASK_SPECS = {
  create_canvas: { kind: "canvas", target: 1, src: "自造 wbx- 画布 id", needsObject: false },
  template_5: { kind: "template", target: 5, src: "场景 id（scenes 接口）", needsObject: true },
  expert_5: { kind: "expert", target: 5, src: "专家市场 ex_ id", needsObject: true },
  Expert_team_use_3: { kind: "team", target: 3, src: "团队专家 id", needsObject: true },
  skill_1: { kind: "skill", target: 1, src: "技能市场 skillId", needsObject: true },
  automation_1: { kind: "automation", target: 1, src: "rrule 虚拟对象", needsObject: false },
  playbook_prompt: { kind: "playbook", target: 1, src: "灵感案例 id", needsObject: true },
  Expert_lighthouse: { kind: "lighthouse", target: 1, src: "轻量云专家 id", needsObject: true },
  Hp_Appearance: { kind: "skin", target: 1, src: "主题 resourceKey", needsObject: true },
  chat_5: { kind: "chat", target: 5, src: "独立会话（无对象）", needsObject: false },
  "Model_chat_GLM5.2": { kind: "glmchat", target: 1, src: "glm-5.2 模型上下文", needsObject: false },
  // 夜猫子：23:00-08:00 CST 内有效，窗口内最多补 1 次
  black_cat: { kind: "cat", target: 3, src: "glm-5.2 夜猫模式", needsObject: false },
  // 领养链路（report 前置解锁 → agreement → buddy/first → claim）
  first_buddy: { kind: "buddyfirst", target: 1, src: "领养链路（独立处理）", needsObject: false },
  // 桌面指纹 6 连对话事件链
  RichMeow_Chat: { kind: "richmeow", target: 1, src: "桌面指纹对话链", needsObject: false },
  // 桌面指纹五连（Buddy 应用）
  Buddy_App: { kind: "buddy5", target: 1, src: "Buddy 应用五连事件", needsObject: false },
  Buddy_App_QQ: { kind: "buddy5", target: 1, src: "Buddy 应用五连事件", needsObject: false },
  // web 域 web_element_click
  Library_read: { kind: "library", target: 1, src: "资料库介绍点击（web 域）", needsObject: false },
  // 小程序成长任务（任务端点需 X-Client-Platform: miniprogram；事件 mp 身份在 body 指纹里）
  Sequential_Tasks_1: { kind: "minichat", target: 1, src: "小程序对话（无 activityId）", needsObject: false, mp: true },
  Sequential_Tasks_2: { kind: "miniexpert", target: 1, src: "小程序选中专家对话", needsObject: true, mp: true },
  Sequential_Tasks_3: { kind: "minichat", target: 5, src: "小程序对话 ×5", needsObject: false, mp: true },
  Sequential_Tasks_4: { kind: "miniautomation", target: 1, src: "小程序创建定时任务", needsObject: false, mp: true },
  Sequential_Tasks_5: { kind: "miniglmchat", target: 1, src: "小程序 GLM5.2 对话", needsObject: false, mp: true },
  school_season: { kind: "schoolseason", target: 1, src: "校园日活动（mini chat+activityId）", needsObject: false, mp: true },
  WorkBuddy_Valorant: {
    kind: "expert", target: 1, src: "无畏契约拼豆专家", needsObject: true,
    fixedExpert: { id: "ex_xQHHD1u5Jkua", name: "无畏契约拼豆专家", version: "1.2.7", category: "03-GameSpatial" },
  },
  expert_use_maidehao: {
    kind: "expert", target: 1, src: "中国电商运营专家（卖得好）", needsObject: true,
    fixedExpert: { id: "ex_GDl31WahyIH0", name: "卖得好(中国电商运营专家)", version: "1.0.1", category: "05-MarketingGrowth" },
  },
  expert_use_douyinyin: {
    kind: "expert", target: 1, src: "抖音策略师（斗音音）", needsObject: true,
    fixedExpert: { id: "ex_FbY5nlWTqDod", name: "斗音音(抖音策略师)", version: "1.0.2", category: "06-ContentCreative" },
  },
  expert_use_shangjia_xuanchuan: {
    kind: "expert", target: 1, src: "商家宣传页与海报设计师", needsObject: true,
    fixedExpert: { id: "ex_Weo3x2EZuSDm", name: "商家宣传设计师", version: "1.6.0", category: "01-ProductDesign" },
  },
  expert_use_bowangwang: {
    kind: "expert", target: 1, src: "直播电商教练（播旺旺）", needsObject: true,
    fixedExpert: { id: "ex_WZY136wV5aMt", name: "播旺旺(直播电商教练)", version: "1.0.2", category: "05-MarketingGrowth" },
  },
  wb_wechat_oa_subscribe_task: { kind: "subscribetask", target: 1, src: "微信侧关注满 24 小时", needsObject: false },
  // 真实捐款动作，不伪造
  Expert_Philanthropy: { unforgeable: true, reason: "真实捐款动作" },
};

export function growthSpecOf(code) {
  return TASK_SPECS[String(code || "")] || null;
}

// ── 动态 expert_use_* 泛化（精确映射未命中时的唯一放行面）──────

/**
 * 是否允许动态解析：只放行 expert_use_ 前缀且 target=1 的任务。
 * 其余未知任务码一律保守跳过 —— 动态面不随未知任务形状放大。
 */
export function isDynamicExpertTask(code, task) {
  const name = String(code || "");
  if (!name.startsWith("expert_use_")) return false;
  const target = Number(task?.progress?.target);
  return target === 1;
}

/**
 * 从载体文本里抽 ex_ 专家 ID（jump_url / 任务文本 / 标题都算）。
 *
 * deeplink 常被 URL 编码（`ex_` 里的字符、路径分隔符会被转成 %XX），
 * 所以先 decodeURIComponent 再匹配。优先匹配最长的 ex_ 连续段
 * （`ex_` 后接 ID 字符直到非 ID 字符止），无法确认则返回 null。
 */
export function extractExpertId(text) {
  let decoded = String(text || "");
  try {
    // 可能双重编码；解到不再变化为止（最多 3 层）
    for (let i = 0; i < 3; i += 1) {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
  } catch {
    // 非法 % 序列：用未解码原文匹配
  }
  const match = decoded.match(/[?&](?:expertId|expert_id)=(ex_[0-9A-Za-z_]+)/i);
  if (match) return match[1];
  const path = decoded.match(/\/(ex_[0-9A-Za-z_]+)(?:[/?&#]|$)/i);
  if (path) return path[1];
  const fallback = decoded.match(/ex_[0-9A-Za-z_]+/);
  return fallback ? fallback[0] : null;
}

/** 从标题/描述里抽市场 keyword：书名号《》、引号“”「」"" 里的名称。 */
export function extractKeyword(text) {
  const raw = String(text || "");
  const patterns = [
    /《([^《》]{1,40})》/,
    /[「『"“]([^「』"”]{1,40})[」』"”]/,
  ];
  for (const pattern of patterns) {
    const match = raw.match(pattern);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

/** 候选任务字段拼接（jump_url 优先，任务文本兜底）。 */
function taskCandidateText(task) {
  const jump = String(task?.jump_url || task?.jumpUrl || task?.jump_link || "");
  const text = String(
    task?.task_name || task?.title || task?.description || task?.desc || task?.name || ""
  );
  return `${jump}\n${text}`;
}

/**
 * 动态解析一个 expert_use_* 任务的目标专家。
 *
 * 顺序：① 载体文本里的 ex_ ID → 市场按精确 id 校验（id 命中即用实时返回的
 * 元数据，绝不自造）；② ID 无法确认（文本没有 id，或 id 市场查不到）→ 标题/
 * 描述的书名号/引号名称做市场 keyword，结果与 keyword 有交集才认。都确认
 * 不了返回 null —— 调用方零上报跳过，绝不拿 DEFAULT/COS 回退表冒充目标。
 */
export async function resolveDynamicExpert(account, code, task) {
  const candidateText = taskCandidateText(task);
  // ① ex_ ID 精确解析
  const explicitId = extractExpertId(candidateText);
  if (explicitId) {
    const hit = await findMarketExpertById(account, explicitId);
    if (hit) return hit;
    logWarn("growth", `${code}：ex_ id ${explicitId} 市场未命中，降级 keyword 路径`);
  }
  // ② keyword（书名号/引号名称）→ 市场 keyword 查询（live-only，无回退表）
  const keyword = extractKeyword(candidateText);
  if (keyword) {
    const hit = await findMarketExpertByKeyword(account, keyword);
    if (hit) return hit;
    logWarn("growth", `${code}：keyword「${keyword}」市场未命中，跳过`);
  } else if (!explicitId) {
    logWarn("growth", `${code}：无 ex_ id 也无书名号/引号名称，跳过`);
  }
  return null;
}

/**
 * 动态专用市场分页（**只看实时返回**）：复用 /v2/operation-platform/
 * market/expert/list，最多 3 页；不带 COS 补足、不带 DEFAULT 回退 ——
 * 回退表冒充目标会把 expert_actual_use 发到错误专家上。
 */
async function fetchMarketExpertsDynamic(account, keyword, match) {
  for (let page = 1; page <= 3; page += 1) {
    const body = { page, page_size: 50 };
    if (keyword) body.keyword = keyword;
    const call = await chatCall(
      account, "POST", "/v2/operation-platform/market/expert/list", body, [],
    ).catch(() => null);
    if (!call?.ok) return null;
    const experts = Array.isArray(call.data?.experts) ? call.data.experts : [];
    for (const expert of experts) {
      const hit = match(expert);
      if (hit) return hit;
    }
    if (experts.length === 0 || experts.length < 50) return null;
  }
  return null;
}

/** 市场行 → {id, meta}（name/profession/version/categories 全来自实时返回）。 */
function marketRowToEntry(expert, id) {
  return {
    id,
    meta: {
      name: String(expert?.display_name_zh || expert?.profession_zh || ""),
      category: String((Array.isArray(expert?.categories) ? expert.categories[0] : "") || ""),
      expertType: String(expert?.expert_type || "agent"),
      version: String(expert?.version || ""),
      agent_name: String(expert?.agent_name || ""),
    },
  };
}

/** 市场按精确 id 校验（先 get-by-ids，失败再分页比对，避免目标不在前 150 条）。 */
async function findMarketExpertById(account, expertId) {
  const direct = await chatCall(
    account,
    "POST",
    "/v2/operation-platform/market/expert/get-by-ids",
    { expert_ids: [expertId], include_invisible: true },
    [],
  ).catch(() => null);
  if (direct?.ok) {
    const rows = Array.isArray(direct.data?.items)
      ? direct.data.items
      : Array.isArray(direct.data?.experts) ? direct.data.experts : [];
    for (const expert of rows) {
      if (String(expert?.expert_type || "agent") !== "agent") continue;
      const id = String(expert?.expert_id || expert?.source_id || "");
      if (id === expertId) return marketRowToEntry(expert, id);
    }
  }
  return fetchMarketExpertsDynamic(account, expertId, (expert) => {
    if (String(expert?.expert_type || "agent") !== "agent") return null;
    const id = String(expert?.expert_id || expert?.source_id || "");
    return id === expertId ? marketRowToEntry(expert, id) : null;
  });
}

/** 市场按名称 keyword 校验：返回专家名与 keyword 有交集（含包含关系）才认。 */
async function findMarketExpertByKeyword(account, keyword) {
  const needle = keyword.toLowerCase();
  return fetchMarketExpertsDynamic(account, keyword, (expert) => {
    if (String(expert?.expert_type || "agent") !== "agent") return null;
    const id = String(expert?.expert_id || expert?.source_id || "");
    if (!id) return null;
    const fields = [expert?.display_name_zh, expert?.profession_zh, expert?.agent_name]
      .map((value) => String(value || "").trim().toLowerCase())
      .filter(Boolean);
    if (fields.length === 0) return null;
    return fields.some((field) => field.includes(needle) || needle.includes(field))
      ? marketRowToEntry(expert, id)
      : null;
  });
}

// ── 账号上下文 ─────────────────────────────────────────────────

/**
 * 账号上下文（对齐 Rust GrowthAccount）。
 * deriveId 由 uid+盐派生而不是随机：模拟「同一台固定设备」的画像。
 */
export function makeAccount({ uid, token, nick = "", domain = "" }) {
  const ctx = { uid: String(uid || ""), token: String(token || ""), nick: String(nick || ""), domain: String(domain || "") };
  ctx.deriveId = (salt) =>
    createHash("md5").update(`${salt}:${ctx.uid}`).digest("hex");
  return ctx;
}

const nowMs = () => Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 夜猫窗口判定：23:00-08:00（北京时间；上游按 CST 判时段）。 */
export function withinNightWindow() {
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", hour: "numeric", hour12: false }).format(new Date())
  );
  return hour >= 23 || hour < 8;
}

/** 事件会话 id：`wb-run-<ms>-<idx>`（上游实测 同款命名）。 */
function conversation(index) {
  const now = nowMs();
  const cid = `wb-run-${now}-${index}`;
  return { cid, rid: `${cid}-${now}` };
}

// ── 域请求（基础头照抄 task_common._headers 实测形状）──────────

/**
 * 发一次 growth 域请求。
 *
 * 基础头：Authorization Bearer / Accept json / Content-Type json /
 * UA=CLI_UA / Origin=https://www.codebuddy.cn / Referer=…\/ /
 * X-User-Id / X-Domain（账号 domain）。extraHeaders 同名覆盖
 * （桌面通道换 UA 与 X-Domain、web 通道换 Origin/Referer）。
 */
export async function growthRequest(account, method, url, body, extraHeaders = []) {
  const headers = new Map();
  headers.set("Authorization", `Bearer ${account.token}`);
  headers.set("Accept", "application/json");
  headers.set("Content-Type", "application/json");
  headers.set("User-Agent", CLI_UA);
  headers.set("Origin", BILL_BASE);
  headers.set("Referer", `${BILL_BASE}/`);
  if (account.uid) headers.set("X-User-Id", account.uid);
  if (account.domain) headers.set("X-Domain", account.domain);
  for (const [key, value] of extraHeaders) {
    let replaced = false;
    for (const existing of headers.keys()) {
      if (existing.toLowerCase() === key.toLowerCase()) {
        headers.set(existing, value);
        replaced = true;
        break;
      }
    }
    if (!replaced) headers.set(key, value);
  }
  const res = await directFetch(url, {
    method,
    headers: Object.fromEntries(headers),
    ...(body === undefined || body === null ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  const code = json?.code == null ? null : Number(json.code);
  return {
    status: res.status,
    json,
    code,
    msg: String(json?.msg || json?.message || ""),
    // 业务成功：HTTP 2xx 且 code 为 0 或缺省
    ok: res.status >= 200 && res.status < 300 && (code === 0 || code === null),
    data: json?.data || {},
  };
}

const chatCall = (a, method, path, body, headers) =>
  growthRequest(a, method, `${CHAT_BASE}${path}`, body, headers);
const billCall = (a, method, path, body, headers) =>
  growthRequest(a, method, `${BILL_BASE}${path}`, body, headers);
const webCall = (a, method, path, body, headers) =>
  growthRequest(a, method, `${WEB_BASE}${path}`, body, headers);

// ── 三套指纹与专用头 ──────────────────────────────────────────

/** 桌面指纹：注入每个桌面事件，覆盖同名业务键。 */
function desktopFingerprint(account) {
  const now = nowMs();
  return {
    timezone: "Asia/Shanghai", reportDelay: 2000,
    userId: account.uid,
    username: account.nick, userNickname: account.nick,
    product: "SaaS", releaseDate: 1789036585355,
    commit: "5f9692923c93033111c51ad7b003eb80204a9b75",
    ideName: "WorkBuddy", ideType: "WorkBuddy", ideVersion: "5.5.6",
    machineId: account.deriveId("machine"), sessionId: account.deriveId("session"),
    extName: "workbuddy-desktop", extVersion: "5.5.6",
    os: "win32", arch: "x64", osVersion: "10.0.26220",
    cpuCores: 20, memorySize: 24,
    timestamp: now, presentAt: now,
  };
}

/** 小程序公共遥测字段（小程序源码 module 22015 的真实形状）。 */
function mpDeviceFingerprint(account) {
  return {
    ideType: "WorkBuddy_MP", ideVersion: "2.2.8",
    extName: "workbuddy-mp", extVersion: "2.2.8", product: "SaaS",
    os: "android", osVersion: "14", arch: "arm64",
    timezone: "Asia/Shanghai",
    machineId: account.deriveId("machine"),
  };
}

/** chat 域桌面指纹请求头（fork ReportDesktopEvent 同款）。 */
function desktopHeaders(account) {
  return [
    ["Accept", "application/json, text/plain, */*"],
    ["Content-Type", "application/json;charset=UTF-8"],
    ["User-Agent", DESKTOP_UA],
    ["X-Domain", CHAT_BASE],
    ["X-Product", "SaaS"],
    ["X-Request-ID", `${account.deriveId("req")}${nowMs() % 1_000_000}`],
    ["X-User-Id", account.uid],
  ];
}

/** web 域事件请求头（fork ReportWebEvent 同款）。 */
function webEventHeaders(account, pageUrl) {
  return [
    ["Accept", "application/json"],
    ["Content-Type", "application/json"],
    ["x-client-platform", "web"],
    ["Origin", WEB_BASE],
    ["Referer", pageUrl],
    ["User-Agent", WEB_UA],
    ["X-User-Id", account.uid],
    ["X-Domain", WEB_BASE],
  ];
}

/** web 域领奖头（fork ClaimReward 同款，claim web 降级用）。 */
function webClaimHeaders(account) {
  return [
    ["Accept", "application/json, text/plain, */*"],
    ["Content-Type", "application/json"],
    ["Origin", WEB_BASE],
    ["Referer", `${WEB_BASE}/profile/growth-center`],
    ["x-client-platform", "web"],
    ["User-Agent", WEB_UA],
    ["X-User-Id", account.uid],
    ["X-Domain", WEB_BASE],
  ];
}

/** 小程序任务端点头（list / accept / claim 用）。 */
const mpPlatformHeader = (mp) => (mp ? [["X-Client-Platform", "miniprogram"]] : []);

// ── 事件构造器（照抄 events.rs 已验证形状，必带 userId）────────

/**
 * 单个事件构造（kind 分派；index 只用于生成互不相同的会话 id）。
 * 字段集合都是实测形状，**不要顺手加/减键**。
 */
export function buildGrowthEvent(account, kind, object = { id: "", meta: {} }, index = 0) {
  const now = nowMs();
  const { cid, rid } = conversation(index);
  const uid = account.uid;
  const meta = object.meta || {};
  const name = String(meta?.name || "");
  const objectId = String(object.id || "");
  const metaStr = (key, fallback = "") => String(meta?.[key] ?? fallback);

  switch (kind) {
    case "canvas":
      return {
        eventCode: "wbx_design_canvas_task_create", timestamp: now,
        reportDelay: 0, conversationId: cid, requestId: rid,
        source: "summon_keyword", isCustomModel: false, name: "",
        inputLength: 12, id: objectId, cost: 0, isSuccessful: true, userId: uid,
      };
    case "template":
      return {
        eventCode: "agent_task_created_with_template", timestamp: now,
        reportDelay: 0, isCustomModel: true, id: objectId,
        name, requestId: rid, conversationId: cid, userId: uid,
      };
    case "expert":
    case "lighthouse":
      return {
        eventCode: "expert_actual_use", timestamp: now, reportDelay: 0,
        mode: "CLOUD", id: objectId, name: name || objectId,
        expertTitle: name, type: metaStr("category"),
        expertType: metaStr("expertType", "agent"),
        source: "builtin", version: metaStr("version"),
        cost: 0, characterCount: 12, conversationId: cid, requestId: rid,
        messageId: rid, requestModelId: "deepseek-v4-flash",
        requestModelName: "DeepSeek V4 Flash", userId: uid,
      };
    case "team":
      return {
        eventCode: "expert_actual_use", timestamp: now, reportDelay: 0,
        mode: "CLOUD", id: objectId, name: name || objectId,
        expertTitle: name, type: metaStr("category"),
        expertType: "team", source: "builtin",
        version: metaStr("version"),
        cost: 0, characterCount: 12, conversationId: cid, requestId: rid,
        messageId: rid, requestModelId: "deepseek-v4-flash",
        requestModelName: "DeepSeek V4 Flash", userId: uid,
      };
    case "skill":
      return {
        eventCode: "skill_info", timestamp: now, reportDelay: 0,
        skillId: objectId, skillName: name || objectId,
        skillVersion: "", action: "use", conversationId: cid,
        requestId: rid, userId: uid,
      };
    case "automation":
      return {
        eventCode: "automated_task_create_suc", timestamp: now,
        reportDelay: 0, name: "每周五自动生成周报", source: "manually",
        modelId: "deepseek-v4-flash", modelIsThinking: false,
        expertId: "", expertMarketplace: "", connectorIds: "",
        connectorCount: 0, skills: "", skillCount: 0,
        scheduleType: "recurring", pushToWeChat: false, pushToWecomBot: false,
        conversationId: cid, requestId: rid,
        schedule: { type: "recurring", rrule: "FREQ=WEEKLY;BYDAY=FR;BYHOUR=9;BYMINUTE=0" },
        prompt: "每周五自动整理本周工作，生成一份周报。", userId: uid,
      };
    case "playbook": {
      const skills = Array.isArray(meta?.skills) ? meta.skills : [];
      const experts = Array.isArray(meta?.experts) ? meta.experts : [];
      const categories = Array.isArray(meta?.categories) ? meta.categories : [];
      const category = String(categories[0] || "");
      const firstExpert = experts[0] || {};
      return {
        eventCode: "playbook_prompt_send", timestamp: now, reportDelay: 0,
        id: objectId,
        name: String(meta?.title || objectId),
        type: metaStr("artifact_type", "other"),
        promptLength: String(meta?.prompt || "").length,
        isOfficial: 1,
        skills: skills.map((s) => String(s?.skill_id || "")).filter(Boolean).join(","),
        skillNames: skills.map((s) => String(s?.name || "")).filter(Boolean).join(","),
        expertId: String(firstExpert?.expert_id || firstExpert?.id || ""),
        expertName: String(firstExpert?.name || ""),
        categoryId: category, categoryName: "", query: "",
        source: "discover", conversationId: cid, requestId: rid,
        ext1: "discover", userId: uid,
      };
    }
    case "skin":
      return {
        eventCode: "appearance_skin_apply", timestamp: now, reportDelay: 0,
        action: "apply", source: "settings_close", id: objectId,
        vipLevel: metaStr("vipLevel", "free"),
        series: metaStr("series", "craft"),
        type: "unknown", name: name || objectId,
        userId: uid,
      };
    case "chat":
    case "glmchat":
    case "cat": {
      const [modelId, modelName] =
        kind === "chat" ? ["deepseek-v4-flash", "DeepSeek V4 Flash"] : ["glm-5.2", "GLM-5.2"];
      const mode = kind === "cat" ? "night" : "craft";
      return {
        eventCode: "chat_request_send", timestamp: now, reportDelay: 0,
        mode, conversationId: cid, requestId: cid,
        inputLength: 12, requestModelId: modelId, requestModelName: modelName,
        isPlan: false, isAutoExecuteTerminal: false, isAutoModify: false,
        codebaseEnable: false, maxToken: 0, maxSteps: 0, temperature: 0,
        maxRetries: 0, mentionContexts: [], knowledgeId: [],
        knowledgeName: [], codebaseId: "", mentionContextCount: 0,
        command: "", expertId: "", recommendId: "", skillId: "",
        skillCount: 0, totalCount: 0, fileUri: "", presentAt: now,
        traceId: "", rootRequestId: cid, parentConversationId: cid,
        agentName: "default", agentType: "conversation", userId: uid,
      };
    }
    // ── 小程序任务组（mp 指纹在 body 里；不带 X-Client-Platform）──
    case "minichat":
      // Sequential_Tasks_1 判据：mini 指纹 chat_request_send，无 activityId
      return {
        eventCode: "chat_request_send", timestamp: now, reportDelay: 0,
        source: "mini_program", ideName: "wx_app_cloud",
        ideType: "WorkBuddy_MP", extName: "workbuddy-mp",
        extVersion: "2.4.0", mode: "chat",
        conversationId: cid, requestId: cid, inputLength: 12,
        mentionContexts: [], mentionContextCount: 0, userId: uid,
      };
    case "miniexpert":
      // Sequential_Tasks_2 判据：mp 指纹 expert_actual_use（无 conversationId）
      return {
        eventCode: "expert_actual_use", timestamp: now, reportDelay: 0,
        ideName: "wx_app_cloud", ideType: "WorkBuddy_MP",
        extName: "workbuddy-mp", extVersion: "2.2.8", product: "SaaS",
        source: "mini_program", os: "android", osVersion: "14",
        arch: "arm64", timezone: "Asia/Shanghai",
        machineId: account.deriveId("machine"),
        userId: uid, id: objectId, name: objectId,
        expertTitle: name || objectId,
        type: "send_message", characterCount: 12,
        expertType: metaStr("expertType", "agent"),
      };
    case "miniautomation":
      // Sequential_Tasks_4 判据：mp 指纹 automated_task_create_suc
      //（**不带** schedule/rrule 对象 —— 与桌面 automation_1 不同源）
      return {
        eventCode: "automated_task_create_suc", timestamp: now,
        reportDelay: 0, ideName: "wx_app_cloud",
        ideType: "WorkBuddy_MP", ideVersion: "2.2.8",
        extName: "workbuddy-mp", extVersion: "2.2.8", product: "SaaS",
        source: "mini_program", mode: "CLOUD",
        os: "android", osVersion: "14", arch: "arm64",
        timezone: "Asia/Shanghai",
        machineId: account.deriveId("machine"),
        userId: uid, userNickname: account.nick,
        name: "每日读书提醒", skills: "", skillCount: 0,
        scheduleType: "daily",
      };
    case "miniglmchat": {
      // Sequential_Tasks_5 判据：mini 指纹 chat_request_send + 模型上下文
      const event = {
        eventCode: "chat_request_send", timestamp: now, reportDelay: 0,
        ideName: "wx_app_cloud", mode: "chat",
        source: "mini_program",
        conversationId: cid, requestId: cid, inputLength: 12,
        requestModelId: "glm-5.2", requestModelName: "GLM-5.2",
        mentionContexts: [], mentionContextCount: 0,
        command: "", traceId: cid,
        userId: uid,
        ...mpDeviceFingerprint(account),
      };
      return event;
    }
    default:
      return null;
  }
}

/**
 * 桌面端 6 连「成功对话」事件链（点亮 RichMeow_Chat；fork DesktopChatSequence）。
 * 6 个**不同** eventCode 的异构序列，每条注入桌面指纹（覆盖同名业务键）。
 */
function desktopChatSequence(account, conversationId, requestId, messageId) {
  const now = nowMs();
  const events = [
    {
      eventCode: "agent_task_created",
      source: "LOCAL", name: "working", task_target: "local", mode: "craft",
      requestModelId: "fast-model", requestModelName: "fast-model",
      has_repo: false, repo_type: "none", workspace_type: "empty",
      has_connector: false, connector_types: [],
      has_mention: false, mention_types: [],
      has_template: false, action: "", template_name: "",
      has_expert: false, expert_id: "", expert_name: "", expert_industry_id: "",
      has_skill: false, skill_names: [],
      conversationId, messageId,
      buddyId: "", buddyName: "",
    },
    {
      eventCode: "chat_message_send",
      messageId: `${messageId}-assistant`, historyCount: 0,
      isContextTruncated: false, currentStepCount: 1,
      traceId: requestId, rootRequestId: requestId,
      parentConversationId: conversationId,
      agentName: "cli", agentType: "main",
    },
    {
      eventCode: "chat_request_send",
      inputLength: 24, isPlan: false, isAutoExecuteTerminal: false,
      isAutoModify: false, codebaseEnable: false, maxToken: 0,
      maxSteps: 500, temperature: 0, maxRetries: 0,
      mentionContexts: [], knowledgeId: [], knowledgeName: [],
      codebaseId: "", mentionContextCount: 0, command: "",
      recommendId: "", skillId: "", skillCount: 0, totalCount: 0,
      traceId: requestId, rootRequestId: requestId,
      parentConversationId: conversationId,
      agentName: "cli", agentType: "main",
      "codebuddy.session_id": conversationId,
      "codebuddy.conversation_request_id": requestId,
    },
    {
      eventCode: "chat_message_response",
      messageId: `${messageId}-assistant`, responseModelId: "fast-model",
      inputToken: 120, outputToken: 80, totalToken: 200,
      cachedTokens: 0, cachedWriteTokens: 0, cachedMissTokens: 0,
      isSuccessful: true, messageErrorCode: "", finishReason: "stop",
      firstTokenAt: now, traceId: requestId,
      conversationId,
      rootRequestId: requestId, parentConversationId: conversationId,
      agentName: "cli", agentType: "main",
      "codebuddy.session_id": conversationId,
      "codebuddy.conversation_request_id": requestId,
    },
    {
      eventCode: "chat_message_status",
      messageId: `${messageId}-assistant`, messageErrorCode: "0",
      traceId: requestId, rootRequestId: requestId,
      parentConversationId: conversationId,
      agentName: "cli", agentType: "main",
    },
    {
      eventCode: "chat_request_response",
      mode: "craft", toolCallCount: 0,
      inputToken: 120, outputToken: 80, totalToken: 200,
      cachedTokens: 0, cachedWriteTokens: 0, cachedMissTokens: 0,
      isSuccessful: true, messageErrorCode: "", finishReason: "stop",
      rootRequestId: requestId, parentConversationId: conversationId,
    },
  ];
  const fp = desktopFingerprint(account);
  return events.map((event) => ({ ...fp, ...event }));
}

/** 五连「进入 Buddy 应用」事件（点亮 Buddy_App / Buddy_App_QQ）。 */
function desktopBuddy5Sequence(account, buddyId, buddyName) {
  const events = [];
  const push = (code, extra) => events.push({ eventCode: code, mode: "LOCAL", buddyId, buddyName, ...extra });
  push("buddyapp_discover_click", {});
  push("buddyapp_show", { elementId: buddyId, elementName: buddyName, position: 2 });
  push("buddyapp_enter_click", { elementId: buddyId, elementName: buddyName, position: 2, isFirstPage: "1" });
  push("buddyapp_auth_confirm_click", { elementId: buddyId, elementName: buddyName });
  push("buddyapp_bindaccount_skip_click", { elementId: buddyId, elementName: buddyName });
  return events;
}

/**
 * 开学季小程序对话事件（school_season 判据；**必带 activityId**，否则不关联
 * 任务）。逐字照抄 school.rs 的 mini_chat_event（注意 extVersion 是 "SaaS"，
 * 与常规 mp 指纹不同源，别「统一」掉）。
 */
export function schoolMiniChatEvent(account) {
  const now = nowMs();
  const cid = `wbmp-${now}`;
  return {
    eventCode: "chat_request_send", timestamp: now, reportDelay: 0,
    source: "mini_program", ideName: "wx_app_cloud", ideType: "WorkBuddy_MP",
    extName: "workbuddy-mp", extVersion: "SaaS", mode: "chat",
    conversationId: cid, requestId: cid,
    inputLength: 12,
    activityId: SCHOOL_ACTIVITY_ID, mentionContexts: [], mentionContextCount: 0,
    userId: account.uid,
  };
}

// ── 上报通道 ──────────────────────────────────────────────────

/** 桌面事件组上报：chat 域（{chat}/v2/report），桌面指纹已注入事件体。 */
async function reportDesktopEvents(account, events) {
  const call = await growthRequest(account, "POST", `${CHAT_BASE}/v2/report`, events, desktopHeaders(account));
  if (!call.ok) return `桌面事件上报 HTTP ${call.status} code=${call.code}`;
  return null;
}

/** 常规 / MP 事件上报：billing 域（{bill}/v2/report；mp 身份在 body 指纹里）。 */
async function reportRegular(account, event) {
  const call = await billCall(account, "POST", "/v2/report", [event], []);
  if (!call.ok) return `上报 HTTP ${call.status} code=${call.code}`;
  return null;
}

/** 一次常规 chat_request_send 上报（领养前置解锁用）。 */
export async function reportChatSend(account, night) {
  const event = buildGrowthEvent(account, night ? "cat" : "chat", { id: "", meta: {} }, 0);
  return reportRegular(account, event);
}

/** web 域资料库介绍点击（web_element_click）。 */
async function reportWebLibrary(account) {
  const now = nowMs();
  const event = {
    eventCode: "web_element_click", timestamp: now, reportDelay: 0,
    pageURL: LIBRARY_DOC_URL, elementId: "library_doc_intro_click",
    elementName: "WorkBuddy资料库介绍",
    os: "Win32", arch: "", osVersion: "10.0", userAgent: WEB_UA,
    machineId: account.deriveId("webmachine"), userId: account.uid,
    userNickname: account.nick,
  };
  const call = await growthRequest(account, "POST", `${WEB_BASE}/v2/report`, [event], webEventHeaders(account, LIBRARY_DOC_URL));
  if (!call.ok) return `web 事件上报 HTTP ${call.status} code=${call.code}`;
  return null;
}

// ── 对象 id 来源（市场实时拉取 + 内置回落表）──────────────────

async function fetchScenes(account) {
  const call = await chatCall(account, "GET", "/console/as/support/scenes?locale=zh-CN", undefined, []).catch(() => null);
  const out = [];
  if (call?.ok && Array.isArray(call.data?.scenes)) {
    for (const scene of call.data.scenes) {
      if (scene?.id != null) out.push({ id: String(scene.id), meta: { name: String(scene?.name || "") } });
    }
  }
  return out.length ? out : DEFAULT_SCENES.map(([id, name]) => ({ id: String(id), meta: { name } }));
}

async function fetchCosExperts() {
  try {
    const res = await directFetch(COS_EXPERT_URL, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return null;
    const payload = await res.json().catch(() => null);
    return Array.isArray(payload?.experts) ? payload.experts : null;
  } catch {
    return null;
  }
}

/** 专家市场清单（最多 3 页；teamOnly 只留 expert_type=team；keyword 过滤）。 */
async function fetchMarketExperts(account, teamOnly, keyword = null) {
  const out = [];
  const seen = new Set();
  for (let page = 1; page <= 3; page += 1) {
    const body = { page, page_size: 50 };
    if (keyword) body.keyword = keyword;
    const call = await chatCall(account, "POST", "/v2/operation-platform/market/expert/list", body, []).catch(() => null);
    if (!call?.ok) break;
    const experts = Array.isArray(call.data?.experts) ? call.data.experts : [];
    if (experts.length === 0) break;
    for (const expert of experts) {
      const id = String(expert?.expert_id || expert?.source_id || "");
      if (!id || seen.has(id)) continue;
      const expertType = String(expert?.expert_type || "agent");
      if (teamOnly && expertType !== "team") continue;
      seen.add(id);
      out.push({
        id,
        meta: {
          name: String(expert?.display_name_zh || expert?.profession_zh || ""),
          category: String((Array.isArray(expert?.categories) ? expert.categories[0] : "") || ""),
          expertType,
          version: String(expert?.version || ""),
          agent_name: String(expert?.agent_name || ""),
        },
      });
    }
    if (experts.length < 50) break;
  }
  // COS 静态清单补足（团队专家市场列表很薄，COS 有全量 52 个 team）
  const cos = await fetchCosExperts();
  if (cos) {
    for (const expert of cos) {
      const id = String(expert?.id || "");
      const expertType = String(expert?.expertType || "agent");
      if (!id || (teamOnly && expertType !== "team") || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        meta: {
          name: String(expert?.profession?.zh || ""),
          category: String(expert?.categoryId || ""),
          expertType,
          version: "",
        },
      });
    }
  }
  if (out.length === 0) {
    const fallback = teamOnly ? DEFAULT_TEAM_IDS : DEFAULT_EXPERT_IDS;
    return fallback.map((id) => ({
      id,
      meta: { name: "", category: "", expertType: teamOnly ? "team" : "agent", version: "" },
    }));
  }
  return out;
}

async function fetchSkills(account) {
  const call = await chatCall(account, "POST", "/v2/operation-platform/market/skill/list", { page: 1, page_size: 8 }, []).catch(() => null);
  const out = [];
  if (call?.ok && Array.isArray(call.data?.skills)) {
    for (const skill of call.data.skills) {
      if (skill?.skill_id) out.push({ id: String(skill.skill_id), meta: { name: String(skill?.name || "") } });
    }
  }
  return out.length ? out : DEFAULT_SKILL_IDS.map(([id, name]) => ({ id, meta: { name } }));
}

async function fetchPlaybookCases() {
  const out = [];
  try {
    const res = await directFetch(`${PLAYBOOK_BASE}/registry.json`, { signal: AbortSignal.timeout(20_000) });
    if (res.ok) {
      const payload = await res.json().catch(() => null);
      if (Array.isArray(payload?.cases)) {
        for (const item of payload.cases) {
          if (item?.id) {
            out.push({
              id: String(item.id),
              meta: {
                title: String(item?.title || ""),
                artifact_type: String(item?.artifact_type || "other"),
                categories: Array.isArray(item?.categories) ? item.categories : [],
                skills: Array.isArray(item?.skills) ? item.skills : [],
                experts: Array.isArray(item?.experts) ? item.experts : [],
                prompt: String(item?.prompt || ""),
              },
            });
          }
        }
      }
    }
  } catch {
    // 静态 CDN 拉取失败回落内置表
  }
  return out.length ? out : [{
    id: "worker-ledger-freedom-dashboard",
    meta: { title: "打工人小账本", artifact_type: "other", categories: [""], skills: [], experts: [], prompt: "" },
  }];
}

async function fetchLighthouse(account) {
  const out = [];
  for (const keyword of ["lighthouse", "轻量云"]) {
    for (const item of await fetchMarketExperts(account, false, keyword)) {
      const blob = `${item.id.toLowerCase()}${String(item.meta?.name || "").toLowerCase()}${String(item.meta?.agent_name || "").toLowerCase()}`;
      if (["lighthouse", "轻量", "light", "yun"].some((needle) => blob.includes(needle))) {
        out.push(item);
      }
    }
  }
  return out.length ? out : LIGHTHOUSE_FALLBACK.map(([id, name]) => ({ id, meta: { name } }));
}

async function fetchPeTheme(account) {
  const call = await billCall(account, "POST", "/v2/operation-platform/appearance/resources", {
    platform: "client",
    kind: "theme",
    version: "5.5.6",
    lang: "zh-CN",
  }, []).catch(() => null);
  const out = [];
  if (call?.ok && Array.isArray(call.data?.resources)) {
    for (const item of call.data.resources) {
      const name = String(item?.name || "");
      if (!name.includes("和平精英") && !name.toLowerCase().includes("pubg")) continue;
      out.push({
        id: String(item?.id || ""),
        meta: {
          name,
          vipLevel: String(item?.vip_level || ""),
          series: String(item?.series || ""),
          appearance: String(item?.appearance || ""),
        },
      });
    }
  }
  return out.length ? out : [{
    id: PE_THEME,
    meta: { name: PE_THEME_NAME, vipLevel: "free", series: "craft", appearance: "light" },
  }];
}

/**
 * 取上报对象 id（对齐 spec.rs 的 ids_for；offset 用于多轮次避免复用同一对象）。
 * 无载体类 kind 返回空 id 占位。
 */
export async function idsFor(kind, account, need, offset = 0) {
  if (need <= 0) return [];
  const slice = (list) => {
    const seen = new Set();
    const unique = [];
    for (const item of list) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      unique.push(item);
    }
    return unique.slice(offset, offset + need);
  };
  switch (kind) {
    case "canvas": {
      const base = nowMs();
      return Array.from({ length: need }, (_unused, index) => ({
        id: `wbx-canvas-${base + index}`,
        meta: {},
      }));
    }
    case "template": return slice(await fetchScenes(account));
    case "expert": return slice(await fetchMarketExperts(account, false));
    case "team": return slice(await fetchMarketExperts(account, true));
    case "lighthouse": return slice(await fetchLighthouse(account));
    case "skill": return slice(await fetchSkills(account));
    case "playbook": return slice(await fetchPlaybookCases());
    case "skin": return slice(await fetchPeTheme(account));
    case "miniexpert": return slice(await fetchMarketExperts(account, false));
    case "chat":
    case "glmchat":
    case "cat":
    case "automation":
    case "richmeow":
    case "buddy5":
    case "library":
    case "buddyfirst":
    case "minichat":
    case "schoolseason":
    case "miniautomation":
    case "miniglmchat":
      return Array.from({ length: need }, () => ({ id: "", meta: {} }));
    default:
      throw new Error(`未知 kind：${kind}`);
  }
}

// ── 任务端点：列表 / accept / claim / 能量 ─────────────────────

/** growth 任务列表（mp=true 时带小程序头——Sequential_Tasks_* 只在该口径下发）。 */
export async function listTasks(account, mp = false) {
  const call = await chatCall(account, "GET", "/v2/activity/growth/tasks", undefined, mpPlatformHeader(mp));
  if (!call.ok) {
    throw new Error(`任务列表拉取失败（HTTP ${call.status} code=${call.code ?? "-"}）`);
  }
  return Array.isArray(call.data?.tasks) ? call.data.tasks : [];
}

function findTask(tasks, code) {
  return tasks.find((task) => String(task?.task_code || "") === code) || null;
}

/**
 * accept 任务（body {task_codes:[code]}）。
 * 实测存在 HTTP 200 + msg=OK 但未登记的形态，调用方需回读确认（acceptWithVerify）。
 */
async function acceptTask(account, code, mp = false) {
  const call = await chatCall(account, "POST", "/v2/activity/growth/tasks/accept", { task_codes: [code] }, mpPlatformHeader(mp));
  const status = String(call.data?.results?.[0]?.status || call.msg || "");
  return { ok: call.status === 200 && status === "accepted", status };
}

/**
 * 领奖（chat 域，无 body；400 时降级 web 域）。
 * 返回 { result: 1新入账|2已领|0失败, credit, energy, message }。
 */
async function claimTask(account, code, mp = false) {
  const path = `/activity/growth/tasks/${encodeURIComponent(code)}/claim`;
  let call = await chatCall(account, "POST", path, undefined, mpPlatformHeader(mp)).catch((e) => ({ err: String(e?.message || e) }));
  if (call.err) return { result: 0, credit: 0, energy: 0, message: call.err };
  if (call.status === 400) {
    // chat 域 400 → 降级 web 域（部分任务 chat 域一律 400）
    call = await webCall(account, "POST", path, undefined, webClaimHeaders(account)).catch((e) => ({ err: String(e?.message || e) }));
    if (call.err) return { result: 0, credit: 0, energy: 0, message: call.err };
  }
  if (!call.ok) {
    return {
      result: 0, credit: 0, energy: 0,
      message: `claim HTTP ${call.status} code=${call.code ?? "-"} ${call.msg}`,
    };
  }
  const credit = Number(call.data?.credit) || 0;
  const energy = Number(call.data?.energy) || 0;
  if (call.data?.already_claimed === true) {
    return { result: 2, credit, energy, message: `已领取（credit+${credit} energy+${energy}）` };
  }
  return { result: 1, credit, energy, message: `领取成功（credit+${credit} energy+${energy}）` };
}

/** 能量余额（GET /v2/activity/growth/energy → data.balance）。 */
export async function energyBalance(account) {
  const call = await chatCall(account, "GET", "/v2/activity/growth/energy", undefined, []).catch(() => null);
  if (!call?.ok) return null;
  const balance = Number(call.data?.balance);
  return Number.isFinite(balance) ? balance : null;
}

/** 连登天数（GET /activity/growth/streak → data.streak.days）。 */
export async function growthStreak(account) {
  const call = await chatCall(account, "GET", "/activity/growth/streak", undefined, []).catch(() => null);
  if (!call?.ok) return null;
  const days = Number(call.data?.streak?.days);
  return Number.isFinite(days) ? days : null;
}

// ── 点亮分派（按 kind 选择域与事件形状）───────────────────────

/**
 * 分派点亮动作。返回 null 表示本组全部成功，否则失败原因。
 * 域选择是实测沉淀：桌面事件组走 chat 域（发 billing 不点亮）、常规事件走
 * billing 域、web 事件走 web 域、MP 事件走 billing 域的 mp 指纹形状。
 */
async function lightUp(account, code, kind, objects, need) {
  const times = Math.max(need, 1);
  switch (kind) {
    // 桌面 6 连对话链：单组 = 一次对话；一次上报即点亮
    case "richmeow": {
      for (let index = 0; index < times; index += 1) {
        const now = nowMs();
        const conv = `wb-run-rm-${now}-${index}`;
        const req = `wb-run-rm-req-${now}-${index}`;
        const msg = `req-${now}-${index}-user`;
        const error = await reportDesktopEvents(account, desktopChatSequence(account, conv, req, msg));
        if (error) return error;
        await sleep(GROWTH_WRITE_GAP_MS);
      }
      return null;
    }
    // 五连 Buddy 事件；失败降级为单发 buddyapp_enter_click（旧形状兜底）
    case "buddy5": {
      const [buddyId, buddyName] = BUDDY_APP;
      for (let i = 0; i < times; i += 1) {
        const error = await reportDesktopEvents(account, desktopBuddy5Sequence(account, buddyId, buddyName));
        if (error) {
          const single = {
            eventCode: "buddyapp_enter_click", timestamp: nowMs(),
            reportDelay: 0, elementId: buddyId,
            elementName: buddyName, position: 1,
            isFirstPage: "0", userId: account.uid,
          };
          const error2 = await reportDesktopEvents(account, [single]);
          if (error2) return `${error}；降级单发亦失败：${error2}`;
        }
        await sleep(GROWTH_WRITE_GAP_MS);
      }
      return null;
    }
    // web 域单事件（web_element_click）
    case "library": {
      for (let i = 0; i < times; i += 1) {
        const error = await reportWebLibrary(account);
        if (error) return error;
        await sleep(GROWTH_WRITE_GAP_MS);
      }
      return null;
    }
    // MP 事件组：走 billing 域 /v2/report（mp 指纹在 body 里）
    case "minichat":
    case "miniexpert":
    case "miniautomation":
    case "miniglmchat": {
      for (let index = 0; index < times; index += 1) {
        const object = objects[index] || { id: "", meta: {} };
        const event = buildGrowthEvent(account, kind, object, index);
        if (!event) return `未知事件类型 ${kind}`;
        const error = await reportRegular(account, event);
        if (error) return error;
        await sleep(GROWTH_WRITE_GAP_MS);
      }
      return null;
    }
    // school_season：复用 school 构造器（必带 activityId）
    case "schoolseason": {
      for (let i = 0; i < times; i += 1) {
        const error = await reportRegular(account, schoolMiniChatEvent(account));
        if (error) return error;
        await sleep(GROWTH_WRITE_GAP_MS);
      }
      return null;
    }
    // 领养链路不走批量上报（专用路径在 processFirstBuddy）
    case "buddyfirst":
      return null;
    // 其余常规：billing 域逐事件上报
    default: {
      const count = objects.length === 0 ? times : Math.min(objects.length, times);
      for (let index = 0; index < count; index += 1) {
        const object = objects[index] || { id: "", meta: {} };
        const event = buildGrowthEvent(account, kind, object, index);
        if (!event) return `未知事件类型 ${kind}`;
        const error = await reportRegular(account, event);
        if (error) return error;
        if (index + 1 < count) await sleep(GROWTH_WRITE_GAP_MS);
      }
      return null;
    }
  }
}

// ── 领养第一只 Buddy ──────────────────────────────────────────

/**
 * 领养：report（前置解锁）→ agreement → buddy/first。
 * buddy/first 直接发 +300c+8e；门槛未达返回 400 属预期正常态。
 */
export async function adoptBuddy(account) {
  await reportChatSend(account, false).catch(() => {});
  await sleep(1500);
  await chatCall(account, "POST", "/activity/growth/buddy/agreement", { agree: true }, []).catch(() => {});
  await sleep(600);
  const call = await chatCall(account, "POST", "/activity/growth/buddy/first", {}, []).catch((e) => ({ err: String(e?.message || e) }));
  if (call.err) return { ok: false, message: call.err };
  if (call.ok) {
    const credit = Number(call.data?.credit) || 0;
    const energy = Number(call.data?.energy) || 0;
    return { ok: true, message: `领养成功（credit+${credit} energy+${energy}）` };
  }
  if (call.msg.toLowerCase().includes("first_buddy task not completed")) {
    return { ok: false, message: "领养门槛未达（需先完成当日对话量），明天再试" };
  }
  return { ok: false, message: `领养失败（HTTP ${call.status} ${call.msg}）` };
}

// ── 单任务一体流程 ────────────────────────────────────────────

/** accept 并验证登记生效（回读 accept_status 确认；一次重试）。 */
async function acceptWithVerify(account, code, mp) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const { ok, status } = await acceptTask(account, code, mp).catch((e) => ({ ok: false, status: String(e?.message || e) }));
    const after = await listTasks(account, mp)
      .then((tasks) => String(findTask(tasks, code)?.accept_status || ""))
      .catch(() => "");
    const verified = ok && after !== "not_accepted" && after !== "";
    if (verified) return true;
    await sleep(GROWTH_WRITE_GAP_MS);
  }
  return false;
}

async function subscribeTaskStatus(account) {
  const call = await webCall(account, "GET", "/v2/activity/growth/subscribe-task/status", undefined, webClaimHeaders(account));
  if (!call.ok) throw new Error(`公众号任务状态读取失败（HTTP ${call.status} ${call.msg}）`);
  return call.data?.subscribe_task || {};
}

/**
 * 单任务一体流程：accept（带登记验证）→ 按 target 补齐上报 → 回读 → claim。
 *
 * 未登记任务码走动态泛化：只对 expert_use_ 前缀且 target=1 的任务动态解析
 * 目标专家（精确映射未命中时的唯一放行面），其余未知任务保守跳过。
 */
export async function processTask(account, code, task) {
  let spec = growthSpecOf(code);
  const acceptStatus = String(task?.accept_status || "");
  const cur0 = Number(task?.progress?.current) || 0;
  const target0 = Number(task?.progress?.target) || spec?.target || 1;

  if (spec?.unforgeable) {
    return { code, outcome: "skipped", message: `不可伪造（${spec.reason}），跳过`, credit: 0, energy: 0 };
  }
  // 已领/锁定/已完成未领都只需本地状态或 claim，不查市场；动态 spec 也按任务来源选 mp。
  const mp = spec?.dynamic ? Boolean(task?.__sourceMp) : spec ? Boolean(spec.mp) : Boolean(task?.__sourceMp);
  // 已领：跳过（幂等）
  if (acceptStatus === "claimed") {
    return { code, outcome: "already", message: `已领取（${cur0}/${target0}）`, credit: 0, energy: 0 };
  }
  // 未到上线时间（服务端 locked + unlock_at）：accept 会被拒，上报/claim 无意义
  if (task?.locked === true) {
    return { code, outcome: "skipped", message: `未到上线时间（解锁 ${task?.unlock_at || "未知"}）`, credit: 0, energy: 0 };
  }
  // 已完成未领：直接 claim（上一版把这类任务排除了，永远领不到）
  if (cur0 >= target0 || acceptStatus === "completed") {
    const r = await claimTask(account, code, mp);
    return {
      code,
      outcome: r.result === 1 ? "done" : r.result === 2 ? "already" : "failed",
      message: r.message, credit: r.credit, energy: r.energy,
    };
  }

  if (!spec) {
    // 只有确实需要点亮时才解析动态专家，避免已完成任务被市场故障拖住。
    if (isDynamicExpertTask(code, task)) {
      const expert = await resolveDynamicExpert(account, code, task);
      if (!expert) {
        return { code, outcome: "skipped", message: "动态专家解析未确认目标（市场查不到），零上报跳过", credit: 0, energy: 0 };
      }
      spec = {
        kind: "expert", target: 1, src: "动态解析（市场实时返回）", needsObject: true,
        dynamic: true,
        fixedExpert: {
          id: expert.id,
          name: expert.meta?.name || expert.id,
          version: expert.meta?.version || "",
          category: expert.meta?.category || "",
          expertType: expert.meta?.expertType || "agent",
        },
      };
    } else {
      return { code, outcome: "skipped", message: "非映射任务（未经实测沉淀），保守跳过", credit: 0, energy: 0 };
    }
  }
  // 夜猫任务：非窗口期（23:00-08:00 CST）不动
  if (code === "black_cat" && !withinNightWindow()) {
    return { code, outcome: "skipped", message: `非夜猫窗口（23:00-08:00），当前 ${cur0}/${target0}`, credit: 0, energy: 0 };
  }

  if (spec.kind === "subscribetask") {
    const status = await subscribeTaskStatus(account);
    if (status.task_status !== "completed" && status.advanced !== true) {
      const remaining = Number(status.remaining_seconds);
      return {
        code,
        outcome: "skipped",
        message: Number.isFinite(remaining) && remaining > 0
          ? `公众号关注计时中，剩余 ${remaining} 秒`
          : "需微信侧关注「腾讯 WorkBuddy」公众号满 24 小时",
        credit: 0,
        energy: 0,
      };
    }
  }

  // 需要点亮：先 accept（带登记验证——实测存在 200 但未登记的形态）
  if (acceptStatus === "not_accepted" || acceptStatus === "") {
    if (!(await acceptWithVerify(account, code, mp))) {
      return { code, outcome: "failed", message: "accept 未登记生效，本轮跳过待下次", credit: 0, energy: 0 };
    }
  }

  // 需要上报的次数（黑猫窗口内最多补 1 次）
  let need = Math.max(target0 - cur0, 0);
  if (code === "black_cat") need = Math.min(need, 1);

  // 对象 id 来源（固定/动态专家使用已校验档案，避免市场版本漂移）
  let objects = [];
  if (spec.fixedExpert) {
    objects = Array.from({ length: Math.max(need, 1) }, () => ({
      id: spec.fixedExpert.id,
      meta: {
        name: spec.fixedExpert.name,
        version: spec.fixedExpert.version,
        category: spec.fixedExpert.category,
        expertType: spec.fixedExpert.expertType || "agent",
      },
    }));
  } else if (need > 0) {
    try {
      objects = await idsFor(spec.kind, account, need, Math.max(cur0, 0));
    } catch (err) {
      return { code, outcome: "skipped", message: `对象 id 获取失败：${err?.message || err}`, credit: 0, energy: 0 };
    }
  }
  if (need > 0 && objects.length === 0 && spec.needsObject) {
    return { code, outcome: "skipped", message: `${spec.kind} 无可用对象 id，跳过点亮`, credit: 0, energy: 0 };
  }

  const reportError = await lightUp(account, code, spec.kind, objects, need);
  if (reportError) {
    return { code, outcome: "failed", message: `上报失败：${reportError}`, credit: 0, energy: 0 };
  }

  // 服务端归账留时，然后回读（上一版立即 claim，大概率「task not completed」）
  await sleep(SETTLE_MS);
  const after = await listTasks(account, mp).then((tasks) => findTask(tasks, code)).catch(() => null);
  const cur2 = Number(after?.progress?.current) || 0;
  const target2 = Number(after?.progress?.target) || target0;
  const ast2 = String(after?.accept_status || "");

  if (ast2 === "claimed") {
    return { code, outcome: "already", message: `本轮已入账（${cur2}/${target2}）`, credit: 0, energy: 0 };
  }
  if (ast2 === "completed" || cur2 >= target2) {
    const r = await claimTask(account, code, mp);
    return {
      code,
      outcome: r.result === 1 ? "done" : r.result === 2 ? "already" : "failed",
      message: r.message, credit: r.credit, energy: r.energy,
    };
  }
  return { code, outcome: "skipped", message: `上报未达 target（${cur2}/${target2}），待下次`, credit: 0, energy: 0 };
}

/** 领养任务（first_buddy）的一体流程：走领养链路，成功后再 claim。 */
export async function processFirstBuddy(account, task) {
  const acceptStatus = String(task?.accept_status || "");
  const cur = Number(task?.progress?.current) || 0;
  const target = Number(task?.progress?.target) || 1;
  if (acceptStatus === "claimed") {
    return { code: "first_buddy", outcome: "already", message: "已领取", credit: 0, energy: 0 };
  }
  if (cur >= target || acceptStatus === "completed") {
    const r = await claimTask(account, "first_buddy", false);
    return {
      code: "first_buddy",
      outcome: r.result === 1 ? "done" : r.result === 2 ? "already" : "failed",
      message: r.message, credit: r.credit, energy: r.energy,
    };
  }
  if (acceptStatus === "not_accepted" || acceptStatus === "") {
    await acceptWithVerify(account, "first_buddy", false).catch(() => {});
  }
  const { ok, message } = await adoptBuddy(account);
  if (ok) {
    await sleep(GROWTH_WRITE_GAP_MS);
    const r = await claimTask(account, "first_buddy", false);
    if (r.result === 1) {
      return { code: "first_buddy", outcome: "done", message: `${message}；${r.message}`, credit: r.credit, energy: r.energy };
    }
  }
  return {
    code: "first_buddy",
    outcome: ok ? "done" : message.includes("门槛未达") ? "skipped" : "failed",
    message, credit: 0, energy: 0,
  };
}

// ── 对外入口 ──────────────────────────────────────────────────

/**
 * 跑一轮成长任务（对齐上游，
 * 逐任务走 processTask / processFirstBuddy）。
 *
 * @param {string} token  CodeBuddy accessToken
 * @param {string} uid    账号 uid（事件里的 userId）
 * @param {object} opts
 *   nick / domain —— 账号昵称与登录域（X-Domain 头；缺省 copilot.tencent.com）
 *   onlyCodes —— 只处理这些 task_code
 *   maxTasks  —— 单轮最多处理几个任务（缺省不限，与 上游 同口径）
 *   onProgress —— 每个任务完成时回调
 */
export async function runWorkbuddyGrowth(token, uid, {
  nick = "", domain = "copilot.tencent.com", onlyCodes = null, maxTasks = Infinity, onProgress = null,
} = {}) {
  const account = makeAccount({ uid, token, nick, domain });
  const details = [];
  let claimed = 0, credit = 0, energy = 0;

  // 桌面任务与小程序任务是两套口径，都要拉。
  // source 标记保留：动态任务 accept/list/claim 的 X-Client-Platform 头
  // 由 processTask 内按任务的 mp 口径选择（来源标记决定请求口径）。
  const desktopTasks = (await listTasks(account, false).catch(() => []))
    .map((task) => ({ ...task, __sourceMp: false }));
  const mpTasks = (await listTasks(account, true).catch(() => []))
    .map((task) => ({ ...task, __sourceMp: true }));
  const all = [...desktopTasks, ...mpTasks];
  // 同一 code 在两套口径里可能重复出现：去重（保留先出现的 desktop 侧）
  const seen = new Set();
  const readyToClaim = [];
  const candidates = [];
  let dynamicExpertCount = 0;
  for (const task of all) {
    const code = String(task?.task_code || "");
    if (!code || seen.has(code)) continue;
    if (onlyCodes && !onlyCodes.includes(code)) continue;
    const spec = growthSpecOf(code);
    const dynamicExpert = !spec && !spec?.unforgeable && isDynamicExpertTask(code, task);
    if (spec?.unforgeable) continue;
    if (!spec && !dynamicExpert) continue;
    if (String(task?.accept_status || "") === "claimed") continue;
    seen.add(code);

    // 已完成未领取的奖励优先补领，且不占 maxTasks / 动态专家完成名额。
    // 否则列表前 12 个任务一满，后面的「领取奖励」会永远轮不到。
    const current = Number(task?.progress?.current) || 0;
    const target = Number(task?.progress?.target) || spec?.target || 1;
    if (String(task?.accept_status || "") === "completed" || current >= target) {
      readyToClaim.push(task);
      continue;
    }

    if (dynamicExpert) {
      if (dynamicExpertCount >= Math.min(maxTasks, MAX_DYNAMIC_EXPERTS_PER_RUN)) continue;
      dynamicExpertCount += 1;
    }
    candidates.push(task);
    if (candidates.length >= maxTasks) break;
  }
  const ordered = [...readyToClaim, ...candidates];

  for (const task of ordered) {
    const code = String(task.task_code);
    let report;
    try {
      report = code === "first_buddy"
        ? await processFirstBuddy(account, task)
        : await processTask(account, code, task);
    } catch (err) {
      report = { code, outcome: "failed", message: String(err?.message || err), credit: 0, energy: 0 };
    }
    if (report.outcome === "done" || report.outcome === "already") {
      if (report.outcome === "done") {
        claimed += 1;
        credit += report.credit || 0;
        energy += report.energy || 0;
      }
    }
    details.push(report);
    if (onProgress) onProgress(report);
    await sleep(GROWTH_WRITE_GAP_MS);
  }

  logInfo("growth", `成长任务一轮结束：候选 ${ordered.length}（含优先补领 ${readyToClaim.length}），新入账 ${claimed}，+${credit} credit / +${energy} energy`);
  return { listed: all.length, candidates: ordered.length, claimed, credit, energy, details };
}

/** 读能量余额 / 连登天数（给界面显示；兼容旧签名）。 */
export async function growthEnergy(token, uid, opts = {}) {
  const account = makeAccount({ uid, token, nick: opts.nick || "", domain: opts.domain || "copilot.tencent.com" });
  const [balance, streak] = await Promise.all([energyBalance(account), growthStreak(account)]);
  return { balance, streak };
}
