import { createHash, randomUUID, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directFetch } from "../net/direct-fetch.js";
import { logInfo, logWarn } from "./logbuf.js";
import { signAid, DOUBAO_APP_KEY } from "./doubao-aid-sign.js";
import { execSandboxTool } from "./doubao-task-toolbox.js";
import {
  convertMessagesWithTools, toolChoiceInstruction, buildArtifactDirective, buildArtifactFewshot,
  parseToolCallsXml, filterToolCalls, stripToolCallBlocks,
  createToolCallStreamFilter,
} from "./doubao-tool-calling.js";

/**
 * 豆包「工作模式」（Doubao Work）网页协议通道。
 *
 * ── 上游形态
 *   POST https://www.doubao.com/chat/completion?<query>
 *   鉴权：客户端 Cookie（sessionid / sid_tt / ttwid / s_v_web_id / odin_tt / passport_csrf_token）。
 *   响应：**自有 SSE 事件词表**（不是 OpenAI chunk），必须逐帧翻译。
 *
 * ── 协议来源
 *   逆向自豆包桌面客户端实测，实现参照开源项目 doubao2api
 *   （internal/doubao/doubao.go 的 BuildBody / Pump，internal/server/handler.go 的
 *   流式与非流式输出、internal/server/quota.go、checkin.go）。
 *   本文件把 Go 实现翻成 ESM，字段名与取值逐字保留（三处 model_item_key 必须一致
 *   这类硬约束在下面各段注释里写清了原因）。
 *
 * ── 为什么是「无状态优先」
 *   豆包工作模式按 conversation_id 续聊：拿到 SSE_ACK 的 conversation_id 后，
 *   下一轮把它带回 client_meta.conversation_id 就能接着上下文。
 *   本渠道和其他 Cookie 渠道一样，账号粘性由 gateway/upstream.js 的选号层负责，
 *   这里只维护「会话键 → conversation_id」的短 TTL 映射（见 conversationStore），
 *   不落盘、不做跨进程共享 —— 进程重启后退化为「首轮压平历史」，语义仍然正确。
 *
 * ── 与 dumate.js 的关系
 *   同为纯 Cookie 渠道，导入校验、额度、签到的写法与 dumate.js 保持一致，
 *   便于 quota-service / tasks-service 用同一种形状消费。
 *
 * ── 与 doubao2api 的**有意偏差**（逐条都在下面代码里有对应注释）
 *   ① 非流式也返回 reasoning_content：参考实现只在流式里发思考，非流式丢弃。
 *      网关的调用记录与部分客户端（Claude Code 形态）需要思考内容，多一个字段
 *      不会破坏 OpenAI 兼容性（未知字段客户端会忽略）。
 *   ② usage 带 estimated:true：豆包不返回 usage，参考实现直接写 0/0/0；本网关
 *      按「输出字符 ÷1.7」估算并显式标记是估算值，避免被当成真实计费数据。
 *   ③ 流式 chunk 带 model 字段：参考实现的 chunk 不带 model，但 OpenAI 官方 SDK
 *      在部分版本里会用 chunk.model 做校验/路由，补上更稳。
 *   ④ 额度与签到 URL 多带 device_id / fp / tea_uuid / web_tab_id：参考实现只在
 *      聊天 URL 拼这些；实测额度与签到接口同域同风控口径，带上可减少被拦概率
 *      （fp/tea_uuid 由 device_id 派生，web_tab_id 每请求新生成）。
 *   ⑤ 流式心跳 `: ping`：参考实现有（heartbeat_seconds=15），这里按同一节奏补上。
 */

// ════════════════════════════════════════════════════════════
// 常量
// ════════════════════════════════════════════════════════════

const WEB_BASE = "https://www.doubao.com";
const CHAT_URL = `${WEB_BASE}/chat/completion`;
const QUOTA_URL = `${WEB_BASE}/alice/commerce/sale/subscription/quota/summary/`;
/** 套餐/会员轴（订阅后这里才会出现套餐窗口；GitHub 口径：summary 无窗口时回落这里）。 */
const OVERVIEW_URL = `${WEB_BASE}/alice/commerce/sale/subscription/overview/`;
const CHECKIN_URL = `${WEB_BASE}/alice/ug/campaign/landing/checkin`;

/**
 * 上游应用 id（`aid`）—— **497858 是豆包 Web 面**。
 *
 * ★ 2026-11-23 按 magpie-doubao-work-auth 对齐，改掉旧值 582478。
 *
 * ── 旧值 582478 是什么
 *   豆包**电脑客户端**的身份面。错面不报「非法应用」，而是正常建会话、
 *   正常流式回包 —— 症状是「看不出哪里错，但结果不对」。
 *   本仓既有实测记录正好指向这一点：假 device_id 会导致
 *   `empty_response`（见 callChat 的兜底块注释）。身份面与设备块都属于
 *   「不报错但影响结果」的那类字段。
 *
 * ── 参考实现的原文断言
 *   「aid 必须是 497858。用 1044603 会落到另一条产品线。」
 *   我们此前的另一条实验路径（极简形态）里正好写死了 1044603 —— 两个都不是 497858。
 *
 * ── 为什么同时要求 device_platform=web 而不是 desktop
 *   aid 与设备面是一套的：497858 ↔ Web 面 ↔ `doubao_device_platform=web` +
 *   `web_platform=browser`。混搭（497858 + desktop）等于「Web 身份 + 客户端自述」，
 *   比整组用错更容易被判为异常会话。
 */
const LOCAL_APP_ID = "497858";

/**
 * 客户端版本参数。
 *
 * ★ 2026-11-23：整组换成参考实现的 DESKTOP_PARAMS（Web 面）。
 *   旧组是 doubao2api 时代的客户端面（582478 / desktop / 客户端 UA 头），
 *   与 aid 不匹配时症状是「200 但空」而不是 4xx。
 *   新增 `tz_name`：上游用它做时区一致性判定，缺省时按 Asia/Shanghai 补齐（见 buildUpstreamUrl）。
 */
const CLIENT_QUERY = {
  aid: LOCAL_APP_ID,
  real_aid: LOCAL_APP_ID,
  device_platform: "web",
  doubao_device_platform: "web",
  version_code: "20800",
  language: "zh",
  samantha_web: "1",
  "use-olympus-account": "1",
  pkg_type: "release_version",
  web_platform: "browser",
  region: "CN",
  sys_region: "CN",
};

/** 工作模式固定参数（豆包工作模式：agent_mode=1 / mode_id=3 / 工作任务）。 */
const WORK_MODE = {
  botId: "7338286299411103781",
  modeId: "3",
  /**
   * reasoning_effort **官方口径 3–7**（2026-11-14 实测模型目录 reasoning_effort_config：
   * option_list 3=低 4=中 5=高 6=极高 7=最高）。旧静态表的 "0"–"4" 是 doubao2api
   * 时代口径，请求级旧值由 normalizeEffortLevel 兼容映射。默认取官方 default_level=5（高）。
   */
  reasoningEffort: "5",
  /** 上下文窗口档位：豆包 2.1 系列 256k，DeepSeek/Kimi/GLM 300k（300k_230）。 */
  memoryProfile: "300k_230",
  totalWindow: "300000",
  /** 工作模式会尝试唤起本机 sandbox；headless 网关必须关掉，否则上游等一个
   *  永远不会出现的本地沙箱连接。 */
  enableSandbox: false,
};

/** 每日签到活动 scene（实测：工作模式「每日签到」）。 */
const CHECKIN_SCENE = "pc_incentive_task_mvp_v3";

/** 输出字符 → token 的估算系数。
 *  ★ 来源：doubao2api README「token 用量为估算：豆包 SSE 不返回 usage，按输出字符 ÷1.7 折算」。
 *    这是经验值（中文 1 token ≈ 1.7 字符），不是精确计数；调用记录里以估算口径呈现。 */
const CHARS_PER_TOKEN = 1.7;

/**
 * 上游 UA。
 * ★ 2026-11-23：换回 Chrome/147 —— 这是本渠道**实测过**的那串
 *   （极简形态 A/B 时用的就是它，任务链 TASK_UA 也是 147）。原来这里的
 *   DEFAULT_UA 是 Chrome/120，比客户端实际版本老 20 多个大版本；
 *   在「一次只改一个变量」的原则下，不该顺手把它也换掉。
 *   UA 与 version_code/浏览器指纹是一组，单独换会多出一个可疑维度。
 */
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36";

/** 流式心跳：静默超过 15s 下发一帧 `: ping`（doubao2api heartbeat_seconds 同值）。
 *  TICK 取 5s：比阈值小得多，保证静默一旦到点就能及时补帧。 */
const HEARTBEAT_MS = 15_000;
const HEARTBEAT_TICK_MS = 5_000;

// ════════════════════════════════════════════════════════════
// 静态模型表
// ════════════════════════════════════════════════════════════

/**
 * 工作模式可用模型（**静态兜底表**——上游其实有模型目录接口，见 doubaoWorkLiveModels；
 * 这里只在 live 拉取失败/无 cookie 时兜底，live 拉到的条目会整表覆盖它）。
 *
 * 字段说明：
 *   id         对外模型名（用户填的 model）
 *   key        上游 model_item_key（option.model_config / aggregate_params /
 *              conversation_init_ext 三处必须一致）
 *   itemId     豆包 item_id（决定计费与档位）
 *   memory     上下文窗口档位（memory_profile）
 *   window     total_window_size
 *   ratio      上游倍率文案
 *   note       实测备注
 *   reasoningEffort 该模型的思考强度默认值（**官方 3–7 口径**，来自模型目录
 *              reasoning_effort_config.default_level，2026-11-14 实测）
 *   reasoningLevels 该模型支持的档位集合（GLM 只有 3/5/7 两端）
 */
export const DOUBAO_WORK_MODELS = [
  { id: "auto", key: "9", itemId: "9", memory: "256k", window: "256000", ratio: "小额免费", name: "自动", reasoningEffort: "5", reasoningLevels: [3, 4, 5] },
  { id: "doubao-2.1-lite", key: "seed-lite-7b", itemId: "10001", memory: "256k", window: "256000", ratio: "限时 0.01x", name: "豆包 2.1 Lite", reasoningEffort: "4", reasoningLevels: [3, 4, 5] },
  { id: "doubao-2.1-pro", key: "5", itemId: "5", memory: "256k", window: "256000", ratio: "0.65x", name: "工作任务 Pro", reasoningEffort: "5", reasoningLevels: [3, 4, 5] },
  { id: "deepseek-v4-flash", key: "person-deepseek-v4-1-flash-261017", itemId: "10001", memory: "300k_230", window: "300000", ratio: "限时 0.01x", name: "DeepSeek V4.1 Flash", default: true, reasoningEffort: "5", reasoningLevels: [3, 4, 5, 6, 7] },
  { id: "deepseek-v4-pro", key: "person-deepseek-v4-pro-ga-260813", itemId: "10001", memory: "300k_230", window: "300000", ratio: "0.46x", name: "DeepSeek V4 Pro", reasoningEffort: "5", reasoningLevels: [3, 4, 5, 6, 7] },
  { id: "kimi-k3", key: "person-kimi-k3-261111", itemId: "10001", memory: "300k_230", window: "300000", ratio: "1.48x", name: "Kimi K3", reasoningEffort: "5", reasoningLevels: [3, 4, 5, 6, 7] },
  { id: "kimi-k3.1-pro", key: "person-kimi-k3-1-pro-261111", itemId: "10001", memory: "300k_230", window: "300000", ratio: "0.95x", name: "Kimi K3.1 Pro", reasoningEffort: "5", reasoningLevels: [3, 4, 5, 6, 7] },
  { id: "kimi-k3.1-pro-fast", key: "person-kimi-k3-1-pro-highspeed-261111", itemId: "10001", memory: "300k_230", window: "300000", ratio: "1.44x", name: "Kimi K3.1 Pro 高速", reasoningEffort: "5", reasoningLevels: [3, 4, 5, 6, 7] },
  // GLM 两个：README 标注「⚠️ 上游错误话术『出了点问题，请稍后重试。』，
  // 疑似账户档位未开通」。保留是为了换号/换账号后可能可用，调用失败按上游错误透传。
  // ★ GLM 的官方档位集合只有 3/5/7（低/高/最高），目录实测。
  { id: "glm-5.3", key: "person-glm-5-3-261111", itemId: "10001", memory: "300k_230", window: "300000", ratio: "0.80x", name: "GLM 5.3", note: "上游可能返回「出了点问题，请稍后重试」，疑似档位未开通", reasoningEffort: "5", reasoningLevels: [3, 5, 7] },
  { id: "glm-5.3-flash", key: "person-glm-5-3-flash-261111", itemId: "10001", memory: "300k_230", window: "300000", ratio: "0.08x", name: "GLM 5.3 Flash", note: "同上", reasoningEffort: "5", reasoningLevels: [3, 5, 7] },
];

/**
 * 请求级 reasoning_effort 归一化到官方 3–7 口径。
 * ★ 兼容旧调用：doubao2api 时代的数字 "0"/"1"/"2"（旧档位 0 最浅）按 +3 平移
 *   （0→3 低、1→4 中、2→5 高）。3/4 存在新旧语义歧义（旧 3=次深 4=最深 vs
 *   官方 3=低 4=中），以**官方语义原样放行**——旧静态表默认值已全部改写，
 *   显式传 3/4 的调用方按官方语义理解。
 *   文案档（OpenAI 风格 low/medium/high/xhigh/max）→ 3/4/5/6/7。
 *   其余非法值回落 "5"（官方 default_level=高）。
 */
export function normalizeEffortLevel(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  const words = { low: "3", medium: "4", mid: "4", high: "5", xhigh: "6", max: "7" };
  if (words[s]) return words[s];
  const n = Number.parseInt(s, 10);
  if (!Number.isFinite(n)) return "5";
  if (n >= 3 && n <= 7) return String(n);
  if (n >= 0 && n <= 2) return String(n + 3);
  return "5";
}

/** 兼容别名（README：doubao / deepseek → deepseek-v4-flash 的 key）。 */
const MODEL_ALIASES = {
  doubao: "person-deepseek-v4-1-flash-261017",
  deepseek: "person-deepseek-v4-1-flash-261017",
};

const MODEL_BY_ID = new Map(DOUBAO_WORK_MODELS.map((m) => [m.id, m]));

/** 解析用户传来的 model → 模型元数据（未知 id 回落到默认模型）。 */
function resolveModel(modelId) {
  const raw = String(modelId || "").trim();
  const hit = MODEL_BY_ID.get(raw);
  if (hit) return hit;
  if (MODEL_ALIASES[raw]) {
    const byKey = DOUBAO_WORK_MODELS.find((m) => m.key === MODEL_ALIASES[raw]);
    if (byKey) return byKey;
  }
  // 也允许直接用 model_item_key 调用
  const byKey = DOUBAO_WORK_MODELS.find((m) => m.key === raw);
  if (byKey) return byKey;
  return DOUBAO_WORK_MODELS.find((m) => m.default) || DOUBAO_WORK_MODELS[0];
}

// ════════════════════════════════════════════════════════════
// 小工具（对齐 doubao.go 的 uuid / randomDigits / nowMillis）
// ════════════════════════════════════════════════════════════

function uuid() {
  // Go 侧的 uuid() 把第 6 字节高 4 位设 4、第 8 字节设 10xx（RFC4122 v4 变体）。
  // Node 的 randomUUID 生成的就是 v4，形状一致，直接用它更省事。
  return randomUUID();
}

/**
 * n 位十进制数字串。
 * ⚠️ 2026-11-23 起**已无调用方**（local_conversation_id 改成了 randomHex）。
 *    留着是因为它可能被将来的 id 场景用上；若下次清理时仍无人调用，直接删。
 */
function randomDigits(n) {
  const bytes = randomBytes(Math.max(8, n));
  let out = "";
  for (let i = 0; i < n; i += 1) out += String(bytes[i % bytes.length] % 10);
  return out;
}

/**
 * n 位小写 hex 串。
 * ★ 2026-11-23 新增：`local_conversation_id` 必须是 `local_[a-f0-9]{32}`
 *   （参考实现的校验正则），16 位十进制数字会被上游判为「不是本客户端产生的会话」。
 */
function randomHex(n) {
  return randomBytes(Math.ceil(n / 2)).toString("hex").slice(0, n);
}

/** 设备/指纹 id：与 doubao2api `shortHash(cookie)` 同口径（sha256 前 6 字节 hex）。 */
function shortHash(input) {
  return createHash("sha256").update(String(input)).digest("hex").slice(0, 12);
}

// ════════════════════════════════════════════════════════════
// 请求构造（对应 doubao.go BuildBody）
// ════════════════════════════════════════════════════════════

/** 取消息纯文本：content 可能是字符串，也可能是 [{type,text}] 数组。 */
function messageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("");
  }
  if (content && typeof content === "object" && typeof content.text === "string") return content.text;
  return "";
}

/** 工作目录 → home 目录（Go 侧 homeDir：从 `...\Doubao` 处截断）。 */
function homeDir(workspace) {
  if (!workspace) return "";
  const idx = workspace.indexOf("\\Doubao");
  return idx > 0 ? workspace.slice(0, idx) : "";
}

/**
 * 构造 /chat/completion 请求体。
 *
 * @param {object} p
 * @param {Array}  p.messages        OpenAI 形状的 messages
 * @param {object} p.model           resolveModel() 的结果
 * @param {string} [p.conversationId] 已有会话 id（SSE_ACK 拿到的）
 * @param {boolean} [p.flatten]      首轮是否把历史压成一段
 * @param {string} [p.reasoningEffort] 请求级思考强度（0–4）
 */
export function buildDoubaoWorkBody({ messages = [], model, conversationId = "", flatten = true, reasoningEffort = "", workMode = true }) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error("messages 不能为空");
  }
  // 最后一条 user 文本是真正的提问
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") { lastUserIdx = i; break; }
  }
  if (lastUserIdx < 0) throw new Error("缺少 user 消息");
  const lastUser = messageText(messages[lastUserIdx].content);
  if (!lastUser) throw new Error("最后一条 user 消息内容为空");

  // ★ 首轮压平历史（flatten）：豆包工作模式一个 conversation 只接受「一条用户消息」，
  //   多轮上下文靠 conversation_id 续。
  //   首次对话（还没有 conversation_id）时把前面的历史拼进 prompt，避免丢上下文；
  //   有了会话 id 之后只发本轮增量。
  let text = lastUser;
  if (!conversationId && flatten) {
    const parts = [];
    for (let i = 0; i < messages.length; i += 1) {
      if (i === lastUserIdx) break;
      const t = String(messageText(messages[i]?.content) || "").trim();
      if (!t) continue;
      const role = messages[i]?.role;
      const prefix = role === "user" ? "用户：" : role === "assistant" ? "助手：" : `${role}：`;
      parts.push(`${prefix}${t}`);
    }
    if (parts.length > 0) text = `${parts.join("\n")}\n用户：${lastUser}`;
  }

  const msgId = uuid();
  /**
   * 临时会话标识。
   * ★ 2026-11-23：格式改为 `local_` + 32 位 **hex**（参考实现的正则
   *   `/^local_[a-f0-9]{32}$/`）。原来是 16 位十进制数字。
   *   上游用这个 id 在 SSE_ACK 里回执、并在 `/im/chain/recent_conv` 里认领
   *   会话归属 —— 格式不符时认领会失败，临时会话永远清不掉。
   */
  const localConv = `local_${randomHex(32)}`;
  const effort = normalizeEffortLevel(reasoningEffort || model?.reasoningEffort || WORK_MODE.reasoningEffort);

  const block = {
    block_type: 10000,
    content: {
      text_block: { text, icon_url: "", icon_url_dark: "", summary: "" },
      pc_event_block: "",
    },
    block_id: uuid(),
    parent_id: "",
    meta_info: [],
    extra_info: [],
    append_fields: [],
  };

  const body = {
    client_meta: {
      local_conversation_id: localConv,
      conversation_id: conversationId,
      bot_id: WORK_MODE.botId,
      last_section_id: "",
      /**
       * ★ 2026-11-23：改回 0。
       *   参考实现（lib/protocol.mjs upstreamBody）、本文件下方 buildDoubaoWorkBody
       *   自己的注释（unique_key 那行）都写 `last_message_index=0`。
       *   我上一版写 null 是凭记忆改的，属于「偏离参考实现且无依据」——
       *   在实验只能改一个变量的前提下不该出现。
       */
      last_message_index: 0,
      /**
       * ★ 2026-11-23：清空权限位。
       *   原来填了三个 location 权限（客户端面上报口径）。参考实现用空数组，
       *   而我们现在走的是 **Web 面（aid=497858）**—— Web 面不存在这三个位，
       *   带着等于自证「我是客户端但我用 Web 身份」。
       */
      local_permissions: [],
    },
    messages: [{ local_message_id: msgId, message_status: 0, content_block: [block] }],
    user_context: [],
  };

  /**
   * ── 请求体形态：全参（2026-11-23 从极简切回，附历史权衡）
   *
   * ── 11-05 那次 A/B 说了什么、以及它为什么不能作为当前依据
   *   注释原文：「极简形态 scan/client cookie 均 200+『OK』；同刻全参形态
   *   （general_task_param+agent_task_param+need_deep_think=10001+三处 effort/
   *   mode_id）恒空响应/『出了点问题』——致害字段就在全参形态里」。
   *
   *   问题在于：那次 A/B 的 URL 是**写死 aid=1044603** 的极简路径（已删除），
   *   而 1044603 是错的身份面。错面下「全参恒空、极简 200」这个对照只能说明
   *   「在错面上，极简比全参少踩一个坑」，不能说明「全参本身有害」。
   *   更关键的是：极简形态的「赢」只是 200 + 一个 "OK" 文本 ——
   *   本渠道从没在这种形态下产出过真正的回答。
   *
   * ── 现在为什么用全参
   *   参考实现（magpie-doubao-work-auth）在**对的 aid** 上跑的是全参形态，
   *   且它的字段集比我们 11-05 那版更完整（多了 conversation_init_option.
   *   need_ack_conversation、aggregate_params.provider_id、ext.is_finish）。
   *   在「身份面」已修正的前提下，全参才是与参考实现可比的对照组。
   *
   * ── 若要再回极简，先看这里
   *   全参下的关键字段差异（相对极简）：
   *     · need_deep_think=0 → 保持 0（不用 10001）
   *     · conversation_mode=1 → **2**（在 callChat 的 chatBody 里覆盖）
   *     · conversation_init_ext 仅 model_item_key → 补 mode_id/effort/agent_mode
   *     · aggregate_params 三字段空串 → 填实值 + provider_id
   *     · 不发 general_task_param / agent_task_param（本链路本来就不发）
   *     · last_message_index=0、local_permissions 空
   */
  //   - unique_key=local_conversation_id、local_permissions 空、last_message_index=0
  const option = {
    send_message_scene: "",
    create_time_ms: Math.floor(Date.now() * 1000),
    collect_id: "",
    is_audio: false,
    agent_mode: 1,
    tts_switch: false,
    need_deep_think: 0,
    click_clear_context: false,
    from_suggest: false,
    is_regen: false,
    is_replace: false,
    is_from_click_option: false,
    is_from_click_softlink: false,
    disable_sse_cache: false,
    select_text_action: "",
    is_select_text: false,
    resend_for_regen: false,
    scene_type: 0,
    unique_key: localConv,
    start_seq: 0,
    need_create_conversation: conversationId === "",
    regen_query_id: [],
    edit_query_id: [],
    regen_instruction: "",
    no_replace_for_regen: false,
    message_from: 0,
    shared_app_name: "",
    shared_app_id: "",
    sse_recv_event_options: { support_chunk_delta: true },
    support_lazy_fetch_stream: true,
    is_ai_playground: false,
    is_old_user: true,
    recovery_option: {
      is_recovery: false,
      req_create_time_sec: Math.floor(Date.now() / 1000),
      append_sse_event_scene: 0,
    },
    message_storage_type: 0,
    related_deleted_message_ids: {},
    connector_info_list: [],
    conversation_mode: 1,
  };
  // model_item_key 三处一致（Hu410 口径）；reasoning_effort 仅 model_config 带
  option.conversation_init_ext = { model_item_key: model.key };
  option.model_config = {
    model_item_key: model.key,
    model_extra_params: {
      memory_profile: model.memory || WORK_MODE.memoryProfile,
      total_window_size: model.window || WORK_MODE.totalWindow,
    },
    reasoning_effort: Number.parseInt(effort, 10) || 0,
  };
  option.aggregate_params = {
    conversation_mode: "1",
    mode_id: "",
    model_item_key: model.key,
    agent_mode: "1",
    reasoning_effort: "",
    provider_id: "",
  };

  body.option = option;
  body.ext = { use_deep_think: "0", collection_id: "" };
  return body;
}

// ════════════════════════════════════════════════════════════
// 上游 URL / 请求头
// ════════════════════════════════════════════════════════════

/**
 * 拼上游 URL：身份面参数（CLIENT_QUERY）+ 设备块。
 *
 * ★ 2026-11-23 按参考实现 buildUrl 对齐。三处改动，每处都有依据：
 *   ① `web_id` 真值优先（不用 dev 顶掉，见下方长注释）；
 *   ② `fp` 改读 Cookie 里的真实 `s_v_web_id`；
 *   ③ 补 `tz_name`（时区一致性判定，缺了容易被判异常会话）。
 *
 * ── 关于 ttwid：本批**没有**真正接上
 *   函数签名收 `ttwid`，但全仓没有任何地方往 `meta.ttwid` 写值
 *   （QR 登录只落 `meta:{loginVia:"qr"}`，手工导 Cookie 只存 deviceId/webId）。
 *   所以这个参数生产上恒不发送。注释里不再声称「已对齐 ttwid」——
 *   等有人把 Cookie 里的 ttwid 提取到 meta 才算接上。
 */
function buildUpstreamUrl(base, { cookie, deviceId, webId, ttwid = "" } = {}) {
  const u = new URL(base);
  for (const [k, v] of Object.entries(CLIENT_QUERY)) {
    if (!u.searchParams.has(k)) u.searchParams.set(k, v);
  }
  // ★ 设备标识：显式 deviceId → webId → cookie 哈希（最后手段，会被风控拒）
  const dev = String(deviceId || "").trim() || String(webId || "").trim() || shortHash(cookie);
  u.searchParams.set("device_id", dev);
  u.searchParams.set("tea_uuid", dev);
  /**
   * ── fp：只用**真实**指纹，拿不到就不发（2026-11-23 修正）
   *
   * 原来无条件发 `verify_${dev}`。参考实现（lib/session.mjs）专门删掉了这个做法，
   * 原话大意：「之前这里拼的是 `verify_${deviceId}`，那是个假指纹……
   *   拼一个假的反而更像脚本。fp 用 Cookie 里真实的 s_v_web_id，拿不到就不发。」
   *
   * 本仓的 Cookie 里其实就带着 `s_v_web_id`（豆包/抖音系的标准设备指纹），
   * 一直没接。现在读它；读不到就**不发这个参数** —— 缺参数是「不知道」，
   * 假参数是「撒谎」，后者在风控模型里权重更高。
   */
  const realFp = (String(cookie || "").match(/(?:^|;\s*)s_v_web_id=([^;]+)/) || [])[1] || "";
  if (realFp) u.searchParams.set("fp", decodeURIComponent(realFp));
  /**
   * ★ 2026-11-23 修正（差点引入回归）：`web_id` **不能**用 dev 覆盖。
   *
   * ── 为什么
   *   `webId` 是从 `/chat` 页 `_ROUTER_DATA...launchCore.web_id` 抓到的**真实**
   *   网页会话 id；`deviceId` 则可能只是 cookie 哈希派生的假值。
   *   本文件下方（callChat 的兜底块）留着一条实测结论：
   *   「假 device_id → 上游风控直接拒（empty_response end_type=3）；
   *     真实 web_id → 聊天即通」。
   *
   *   我一开始按参考实现把三个值统一成 dev —— 在参考实现里三者本来就同源，
   *   但本仓的 webId 是独立采集的真实值，统一等于**用假值顶掉真值**，
   *   正好会复现那条已验证的故障。
   *
   * ── 现在的口径
   *   有真实 webId 就用它；没有才退回 dev。这样既满足「三个 id 一致」的
   *   表面诉求（多数账号这两者本就相同），又不会在只有真 webId 时把它弄丢。
   */
  const realWebId = String(webId || "").trim();
  u.searchParams.set("web_id", realWebId || dev);
  u.searchParams.set("web_tab_id", uuid());
  // ③ ttwid 是站点设备 id，有就带（缺了模型目录/聊天都可能返空 data）
  const tt = String(ttwid || "").trim();
  if (tt) u.searchParams.set("ttwid", tt);
  // 时区：参考实现按 Intl 取；本仓账号均为国内号，固定 Asia/Shanghai 更稳定
  if (!u.searchParams.has("tz_name")) u.searchParams.set("tz_name", "Asia/Shanghai");
  return u.toString();
}

function webHeaders(cookie, extra = {}) {
  return {
    Cookie: String(cookie || ""),
    Accept: "*/*",
    "Accept-Language": "zh-CN,zh;q=0.9",
    "User-Agent": DEFAULT_UA,
    Referer: `${WEB_BASE}/`,
    Origin: WEB_BASE,
    // 客户端固定头，缺了会被判定为非桌面端流量
    "agw-js-conv": "str, str",
    "last-event-id": "undefined",
    "x-flow-trace": "04-0000000000000000000000000000000-0000000000000000-01",
    ...extra,
  };
}

// ════════════════════════════════════════════════════════════
// SSE 解析（对应 doubao.go Pump）
// ════════════════════════════════════════════════════════════

/**
 * 逐帧解析豆包 SSE。
 *
 * 事件顺序（README「响应事件顺序」）：
 *   SSE_HEARTBEAT  {}                                 心跳
 *   SSE_ACK        conversation_id / section_id        建会话回执
 *   FULL_MSG_NOTIFY 用户消息入库回执（无需处理）
 *   STREAM_MSG_NOTIFY 首帧壳（agent_id / model_id）
 *   STREAM_CHUNK   patch_op[]（10000 正文 / 10040 思考 / 111 tts）
 *   CHUNK_DELTA    {"text": "..."}                     正文增量（优先）
 *   SSE_REPLY_END  end_type=1 时 msg_finish_attr.brief 完整答案（兜底）
 *
 * @param {ReadableStream} stream 上游响应体
 * @param {object} sink { onText, onReasoning, onConversation, onFinish, onError }
 */
export async function pumpDoubaoStream(stream, sink = {}) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let dataLines = [];
  /** ★ CHUNK_DELTA 一旦出现过，STREAM_CHUNK 的 10000 文本块就**不能再取**：
   *  两者携带同一段正文，重复取会把回答输出两遍。doubao2api 用 sawChunkDelta 控制，
   *  这里保持一致。 */
  let sawChunkDelta = false;
  /**
   * 是否收到了上游的收尾事件（SSE_REPLY_END）。
   * ★ 2026-11-23：不再用「end_type === 3」当成功判据（理由见该分支注释）。
   *   只区分「上游主动收尾」与「流被提前掐断」——后者才是不完整。
   */
  let sawReplyEnd = false;
  /** 兼容：旧代码里 finished 用于同一目的，保留为「收到过收尾事件」。 */
  let finished = false;

  const dispatch = () => {
    if (!event && dataLines.length === 0) return;
    const payload = dataLines.join("\n");
    const ev = event;
    event = "";
    dataLines = [];
    if (!payload) return;

    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }

    switch (ev) {
      case "CHUNK_DELTA": {
        const text = typeof parsed?.text === "string" ? parsed.text : "";
        if (text) {
          sawChunkDelta = true;
          sink.onText?.(text);
        }
        break;
      }
      case "STREAM_CHUNK": {
        const ops = Array.isArray(parsed?.patch_op) ? parsed.patch_op : [];
        for (const op of ops) {
          const blocks = Array.isArray(op?.patch_value?.content_block) ? op.patch_value.content_block : [];
          for (const b of blocks) {
            if (b?.block_type === 10000) {
              const t = b?.content?.text_block?.text;
              if (!sawChunkDelta && typeof t === "string" && t) sink.onText?.(t);
            } else if (b?.block_type === 10040) {
              // 思考过程：优先 streaming_title，回落到 finish_title
              const tb = b?.content?.thinking_block;
              const title = (tb && (tb.streaming_title || tb.finish_title)) || "";
              if (title) sink.onReasoning?.(title);
            }
            // block_type=111 是 tts 音频块，文本通道不消费
          }
        }
        break;
      }
      case "SSE_ACK": {
        const meta = parsed?.ack_client_meta || {};
        if (meta.conversation_id) {
          sink.onConversation?.(String(meta.conversation_id), String(meta.section_id || ""));
        }
        break;
      }
      case "SSE_REPLY_END": {
        const endType = Number(parsed?.end_type);
        const brief = parsed?.msg_finish_attr?.brief;
        /**
         * ── end_type 语义（2026-11-23 重写，含一次自我纠错）
         *
         * ★ 我一开始照抄参考实现，写成 `finished = endType === 3`（3=成功、缺 3=失败）。
         *   但本仓自己的历史记录与此冲突，而**互相矛盾的证据不能只挑一边信**：
         *
         *   · 参考实现（magpie）：3 → finished=true；没收到 3 → incomplete_stream
         *   · 本仓既有注释（本文件 callChat 兜底块）：
         *     「假 device_id → 上游风控直接拒（empty_response **end_type=3**）」
         *     —— 也就是说**我们这边 end_type=3 曾伴随过 empty_response**
         *
         *   两种说法在「3 出现时正文是否为空」这一点上不一致，而我没有实测样本
         *   能判定谁对。这种情况下把「3=成功」写死，等于用一个未验证的假设
         *   决定全部请求的成败 —— 一旦判错，所有本来能出字的回答都会变成 502。
         *
         * ── 所以这里改用**不依赖数值**的判据
         *   真正决定成败的是「有没有拿到正文」，不是 end_type 的数字。
         *   end_type 只用来区分**诊断文案**，以及「流是否走完」这一个辅助状态：
         *
         *     · 收到任何 SSE_REPLY_END → 上游主动收尾了（sawReplyEnd=true）
         *     · 正文/思考有任何一个字节 → 成功（由调用方判，见下方 !text 分支）
         *     · 流读完却没有 SSE_REPLY_END → 真正的「断流」，记 incomplete
         *
         *   3 与 1 都只当「上游自己收尾」处理，不再有「谁是成功」的隐含假设。
         *   等拿到真实样本（end_type 与正文长度的对照）再把具体数值的含义写死。
         */
        sawReplyEnd = true;
        finished = Number.isFinite(endType);
        sink.onFinish?.(Number.isFinite(endType) ? endType : 0, typeof brief === "string" ? brief : "");
        break;
      }
      // SSE_HEARTBEAT / FULL_MSG_NOTIFY / STREAM_MSG_NOTIFY / 其他：无需处理
      default:
        break;
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        let line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line === "") {
          dispatch();
          continue;
        }
        if (line.startsWith(":")) continue;              // 注释帧（心跳）
        if (line.startsWith("event:")) {
          event = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    // 收尾：最后一段可能没有空行结束
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const line of buffer.split("\n")) {
        const l = line.replace(/\r$/, "");
        if (l.startsWith("event:")) event = l.slice(6).trim();
        else if (l.startsWith("data:")) dataLines.push(l.slice(5).trimStart());
      }
    }
    dispatch();
    /**
     * ★ 2026-11-23：流读完但没收到 `SSE_REPLY_END` → 上游把流掐断了。
     *
     * 参考实现在这里抛 `incomplete_stream`。本函数被非流式聚合与流式转发
     * 两条路径共用，直接 throw 会让已经吐出去的正文前功尽弃
     * （流式场景下客户端已经收到半个答案），所以只回调告知，由调用方处置。
     */
    if (!sawReplyEnd) sink.onIncomplete?.();
  } finally {
    try { reader.releaseLock(); } catch { /* 已释放 */ }
  }
}

// ════════════════════════════════════════════════════════════
// 会话粘性（conversation_id 复用）
// ════════════════════════════════════════════════════════════

/**
 * 会话键 → { conversationId, sectionId, at }。
 * ★ doubao2api 用的是进程内 Map（上限 5000、1 小时 TTL）。这里同口径：
 *   纯内存、有上限、有 TTL，进程重启即失效（失效后退化为首轮压平历史，语义正确）。
 */
const CONV_TTL_MS = 60 * 60 * 1000;
const CONV_MAX = 5000;
const conversationStore = new Map();

/** 会话键：metadata.conversation_id → user → 首条 user 消息哈希。 */
export function conversationKeyOf(body) {
  const meta = body?.metadata;
  if (meta && typeof meta === "object") {
    for (const k of ["conversation_id", "conversationId", "session_id"]) {
      const v = meta[k];
      if (typeof v === "string" && v) return `c:${v}`;
    }
  }
  if (typeof body?.user === "string" && body.user) return `u:${body.user}`;
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (const m of msgs) {
    if (m?.role === "user") {
      const t = messageText(m.content);
      if (t) return `h:${shortHash(t)}`;
    }
  }
  return "";
}

function getConversation(key) {
  if (!key) return null;
  const hit = conversationStore.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CONV_TTL_MS) {
    conversationStore.delete(key);
    return null;
  }
  return hit;
}

function setConversation(key, conversationId, sectionId) {
  if (!key || !conversationId) return;
  conversationStore.set(key, { conversationId, sectionId, at: Date.now() });
  if (conversationStore.size > CONV_MAX) {
    const now = Date.now();
    for (const [k, v] of conversationStore) {
      if (now - v.at > CONV_TTL_MS) conversationStore.delete(k);
    }
  }
}

/** 供验收/调试：会话表大小。 */
export function doubaoWorkConversationCount() {
  return conversationStore.size;
}

// ════════════════════════════════════════════════════════════
// 对外：聊天通道
// ════════════════════════════════════════════════════════════

/** OpenAI SSE 帧。 */
function chatChunk(id, created, delta, finishReason = null, model = "", conversationId = "") {
  const obj = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    // SSE_ACK 拿到的上游会话 id：顶层透出（OpenAI 客户端忽略未知字段），
    // 任务自动化/调用方靠它对同一上游会话发「继续」。
    ...(conversationId ? { conversation_id: conversationId } : {}),
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return `data: ${JSON.stringify(obj)}\n\n`;
}

/**
 * 调用豆包工作模式并返回 OpenAI 兼容响应。
 *
 * 流式（默认）：直接返回 text/event-stream 的 Response，帧已翻成 OpenAI chunk。
 * 非流式：内部聚合所有增量，返回 chat.completion JSON。
 *
 * @param {object} p
 * @param {string} p.cookie       账号 Cookie
 * @param {Buffer|string} p.bodyBuffer 入站请求体（OpenAI 形状）
 * @param {string} p.modelId      入站 model
 * @param {object} [p.meta]       账号 meta（deviceId / webId）
 * @param {object} [p.account]    账号对象（用于日志/粘性，可选）
 */
export async function callDoubaoWorkChat({ cookie, bodyBuffer, modelId, meta = {} }) {
  const raw = Buffer.isBuffer(bodyBuffer) ? bodyBuffer.toString("utf8") : String(bodyBuffer || "{}");
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new Error("请求体不是合法 JSON");
  }

  // ★ device_id 兜底（2026-11-15 空响应根因）：扫码账号 meta 里没有 deviceId/webId 时，
  //   buildUpstreamUrl 会用 cookie 哈希派生假 device_id —— 上游风控直接拒
  //   （empty_response end_type=3）。这里兜底用 chat 页真实 web_id（30min 缓存）。
  //   实测：假 id 恒空响应，真实 web_id 聊天即通。
  if (!meta?.deviceId && !meta?.webId && cookie) {
    if (process.env.DOUBAO_WORK_TASK_DEBUG) console.error("[task-debug] callChat 兜底触发");
    try {
      const ctx = await webDeviceContext(cookie, meta);
      if (process.env.DOUBAO_WORK_TASK_DEBUG) console.error("[task-debug] 兜底结果 webId:", ctx.webId ? ctx.webId.slice(0, 10) : "(空)");
      meta = { ...meta, deviceId: ctx.webId || meta?.deviceId, webId: ctx.webId || meta?.webId };
    } catch { /* 兜底失败按原路径走 */ }
  }

  // ★ 豆包 agent 透传模式（metadata.doubao_agent='1'）：工作模式任务经标准
  //   OpenAI tool_calls 循环交给调用方执行（结果以 role=tool 消息回传续接）。
  if (String(body?.metadata?.doubao_agent || "") === "1") {
    return await doubaoAgentPassthrough({ cookie, body, meta, modelId });
  }

  const model = resolveModel(modelId);
  const wantsStream = body.stream === true;
  const convKey = conversationKeyOf(body);
  const existing = getConversation(convKey);
  // ★ 显式会话透传：调用方在 metadata.conversation_id 里带上首条响应回传的
  //   conversation_id 即可对同一上游会话续聊（「继续」/任务确认）。此前这行是
  //   existing?.conversationId || ""——conversationKeyOf 对显式 id 生成 c:<id> 键、
  //   而 setConversation 存的是 h:<hash> 键，显式 id 永远查不到 store，透传是断的。
  const explicitConversationId =
    typeof body?.metadata?.conversation_id === "string" ? body.metadata.conversation_id.trim() : "";
  const priorConversationId = explicitConversationId || existing?.conversationId || "";

  // ★ 双模式自动判定：文件/代码生成类请求走「普通对话模式」（workMode=false，
  //   纯文本直出无文件倾向——工作模式的此类请求触发沙箱依赖恒空响应/「出了点
  //   问题」，实测 2026-11-15）。metadata.doubao_mode='work'|'chat' 显式覆盖。
  const lastUserText = (() => {
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      if (msgs[i]?.role === "user") {
        const c = msgs[i].content;
        return typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => x?.text || "").join("") : "";
      }
    }
    return "";
  })();
  const wantsFileRaw = /(创建|生成|写|做|制作)[^\n]{0,16}(HTML|网页|文件|Excel|表格|文档|PPT|PPTX|代码|脚本|页面|SVG)|\bHTML\b|SVG\s*动画/i.test(lastUserText);
  const modeReq = String(body?.metadata?.doubao_mode || "").trim().toLowerCase();

  // ★ 文本仿真工具循环（2026-11-15）：豆包聊天上游没有原生 tool_calls 通道
  //   （doubao2api / doubao-work.py / 本网关 tool_local 三路独立证实），body.tools
  //   非空时走提示词注入 + <tool_call> 解析（移植自 doubao2api tool_calling.py）。
  //   调用方拿到标准 tool_calls 后自行执行、以 role=tool 回传续接 —— 客户端驱动
  //   的标准 OpenAI 循环。toolMode 下不开上游会话续聊（压平文本会与上游历史重复）。
  const toolsArr = Array.isArray(body.tools) ? body.tools : [];
  const toolMode = toolsArr.length > 0;
  let toolPromptMsgs = null;
  let artifactInstr = "";
  if (toolMode) {
    // 产物类任务（画图/生成文件）强指令+few-shot：豆包默认走平台内置生成心智零调用
    // （实测 384 工具下 reasoning 读到指令仍谎称完成）。指令与示例连体放任务后
    // （末尾近因），system 后不插——flash 模型对开头的长协议注意力不足。
    artifactInstr = buildArtifactDirective(toolsArr, lastUserText);
    const fewshot = artifactInstr ? buildArtifactFewshot(toolsArr) : null;
    const { prompt, dropped } = convertMessagesWithTools(body.messages, toolsArr);
    if (dropped && process.env.DOUBAO_WORK_TASK_DEBUG) {
      console.error(`[tool-calling] 历史超长丢旧段 dropped=${dropped}`);
    }
    const choiceInstr = toolChoiceInstruction(body.tool_choice, toolsArr);
    const fewshotText = fewshot?.length ? `\n\n照下面示例的做法（注意示例里用了和你任务相同的调用格式）：\n${fewshot.join("\n\n")}` : "";
    const extras = [choiceInstr, artifactInstr ? artifactInstr + fewshotText : ""].filter(Boolean).join("\n\n");
    toolPromptMsgs = [{ role: "user", content: prompt + (extras ? `\n\n${extras}` : "") }];
  }
  const wantsFile = toolMode ? false : wantsFileRaw;
  const workMode = modeReq === "chat" ? false : modeReq === "work" ? true : !wantsFile;

  // ★ 文件生成类请求注入「文本直出」引导（与极简形态配套——实测 9603 字 HTML 直出）
  const fileGuide = "\n\n（输出方式要求：请把完整结果——包括全部代码/HTML/文档内容——直接写在回复正文中，不要创建文件、不要使用沙箱或云端产物，也不要只给文件链接。）";
  const upstreamMessagesFinal = (() => {
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    if (!wantsFile) return msgs;
    return msgs.map((m, i) => {
      if (m?.role !== "user" || i !== msgs.length - 1) return m;
      const c = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((x) => x?.text || "").join("") : "";
      return { ...m, content: c + fileGuide };
    });
  })();

  // ★★ 2026-11-15 请求构造整体替换为「极简形态」逐字移植
  //   （rea-doubao-qr/verify/minimal-form-probe.mjs 实测 scan/client cookie 均
  //   200+正常回复；同刻全参形态恒空——上游对全参形态的某个字段降权）。
  //   多轮压平（flatten）与 conversation_id 续聊逻辑保留。
  const upstreamMessagesFlat = (() => {
    // toolMode：历史+工具签名已压成单条 user 文本（含调用方 system 与工具结果）
    if (toolMode) return toolPromptMsgs;
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    // 文件生成类请求注入「文本直出」引导（实测必要：无引导时模型转文件路径挂起）
    if (!wantsFile) return msgs;
    return msgs.map((m, i) => {
      if (m?.role !== "user" || i !== msgs.length - 1) return m;
      const c = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((x) => x?.text || "").join("") : "";
      return { ...m, content: c + fileGuide };
    });
  })();

  // toolMode 每轮都是全量压平文本，续用上游 conversation_id 会与历史重复
  const upstreamConversationId = toolMode ? "" : priorConversationId;

  const built = buildDoubaoWorkBody({
    messages: upstreamMessagesFlat,
    model,
    conversationId: upstreamConversationId,
    flatten: true,
    reasoningEffort: body.reasoning_effort || "",
  });

  /**
   * ── URL：统一走 buildUpstreamUrl + CLIENT_QUERY（2026-11-23 重写）
   *
   * ★ 这里原来是一段写死 `aid=1044603` + `doubao_device_platform=desktop` +
   *   `pc_version 3.45.5` 的「极简形态」实验路径，与 CLIENT_QUERY 两套身份面并存。
   *   参考实现（magpie-doubao-work-auth）明确断言 aid 必须是 497858，
   *   而我们主口径当时是 582478、这里又是 1044603 —— 三套面并存，
   *   出错时根本无法判断是哪一套在生效。现在统一为 CLIENT_QUERY 一份来源，
   *   设备块按参考实现的 buildUrl 顺序追加。
   */
  const chatUrl = buildUpstreamUrl(CHAT_URL, {
    cookie,
    deviceId: meta?.deviceId || priorConversationId || "",
    webId: meta?.webId || "",
    ttwid: meta?.ttwid || "",
  });
  const chatCookieCsrf = (cookie.match(/passport_csrf_token=([^;]+)/) || [])[1] || "";
  const chatHeaders = {
    Cookie: cookie,
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "User-Agent": DEFAULT_UA,
    Origin: "https://www.doubao.com",
    Referer: "https://www.doubao.com/",
    "agw-js-conv": "str",
    "last-event-id": "undefined",
    ...(chatCookieCsrf ? { "x-tt-passport-csrf-token": chatCookieCsrf } : {}),
  };
  /**
   * ── body：全参形态（2026-11-23 按参考实现 upstreamBody 重写）
   *
   * ★ 为什么不再用极简形态
   *   11-15 那次二分得出「极简 200+OK、全参恒空」，但当时 aid 是错的（582478/1044603）。
   *   错 aid 下全参形态会把症状放大成「空响应」，极简形态降级成「200 但无正文」——
   *   结论正确、归因错误。换成正确 aid 之后必须重新用全参形态验证。
   *
   * ── 全参形态的必填项（缺任一都会被判「非正常客户端请求」）
   *   ① conversation_mode=2（极简用的 1 是另一条链路）
   *   ② conversation_init_option.need_ack_conversation=true
   *   ③ conversation_init_ext / model_config / aggregate_params **三处**都带
   *      mode_id + model_item_key + reasoning_effort（极简只在 model_config 带，且 mode_id 空）
   *   ④ ext.is_finish='1' + agent_mode + use_deep_think（极简的 ext 只有两个字段）
   *   ⑤ aggregate_params 还要冗余 provider_id
   */
  const chatBody = {
    client_meta: {
      ...built.client_meta,
      // 参考实现用空数组；我们此前填三个 location 权限位（客户端面上报口径），
      // Web 面下这三个位不存在，留着等于自证「我是客户端」。
      local_permissions: [],
      last_message_index: null,
      last_section_id: "",
    },
    messages: built.messages,
    user_context: [],
    option: {
      ...built.option,
      // ① 会话模式 2（参考实现口径；1 是旧极简链路）
      conversation_mode: 2,
      unique_key: built.client_meta.local_conversation_id,
      // ② 建会话必须等回执，否则 SSE_ACK 里的 conversation_id 拿不到
      conversation_init_option: { need_ack_conversation: true },
      // ③ 三处一致：mode_id / model_item_key / reasoning_effort
      conversation_init_ext: {
        model_item_key: model.key,
        mode_id: WORK_MODE.modeId,
        reasoning_effort: String(built.option?.model_config?.reasoning_effort ?? WORK_MODE.reasoningEffort),
        agent_mode: String(built.option?.agent_mode ?? 1),
      },
      model_config: {
        ...(built.option?.model_config || {}),
        model_item_key: model.key,
        mode_id: WORK_MODE.modeId,
        reasoning_effort: Number.parseInt(String(built.option?.model_config?.reasoning_effort ?? WORK_MODE.reasoningEffort), 10) || 0,
      },
      aggregate_params: {
        conversation_mode: "2",
        mode_id: WORK_MODE.modeId,
        model_item_key: model.key,
        agent_mode: String(built.option?.agent_mode ?? 1),
        reasoning_effort: String(built.option?.model_config?.reasoning_effort ?? WORK_MODE.reasoningEffort),
        // ⑤ 参考实现在这里冗余 provider_id，缺了上游按「未知来源」处理
        provider_id: "",
      },
      // 流式：只开 chunk delta，关掉懒加载（懒加载会让首帧迟迟不到，被调用方判超时）
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: false,
    },
    // ④ 会话结束标志必须在 ext 里，且重复 agent_mode / use_deep_think
    ext: {
      is_finish: "1",
      agent_mode: String(built.option?.agent_mode ?? 1),
      use_deep_think: "0",
      collection_id: "",
    },
  };
  /**
   * ★ 2026-11-23：删掉这里原有的两行 `delete`。
   *
   *   它们来自极简形态时代（当时要删掉 general_task_param / conversation_init_ext
   *   里的大对象）。现在：
   *     · `built.option` 从来不含 `general_task_param`（它是 buildDoubaoWorkTaskBody
   *       的字段，不在这条链路上）；
   *     · `conversation_init_ext` 在上方被**整体替换**成新对象，本来就没有
   *       `agent_task_param`。
   *   两行都是删不存在的字段 = 死代码，而它们上方的注释还写着「必须保留这些字段」，
   *   与实际动作方向相反，会把下一个读代码的人带偏。
   */

  let res;
  const upstreamStartMs = Date.now();
  try {
    res = await directFetch(chatUrl, {
      method: "POST",
      // ★ 聊天请求头对齐极简实测组合（2026-11-15）：Accept=text/event-stream、
      //   agw-js-conv=str（不带空格）、x-request-id 每请求随机、x-flow-trace 随机——
      //   固定全零 trace 与 "/*" Accept 已实测被上游降权。
      headers: chatHeaders,
      body: JSON.stringify(chatBody),
      // 豆包长回答可能跑几分钟；给足读超时（与 doubao2api timeout_seconds=300 对齐）
      signal: AbortSignal.timeout(300_000),
    });
  } catch (err) {
    throw new Error(`豆包工作模式连接失败：${err?.message || err}`);
  }

  // ★ 产物任务「拒调重试」（2026-11-16）：flash 模型对生成类任务的顽固行为是
  //   文字叙事+谎称完成（「已完成 SVG」），零 <tool_call>（A/B/C/D 对照实测）。
  //   首轮解析不出 tool_calls 且耗时可控时，带系统纠正反馈重打一次——
  //   与 messages-server 的 refusal RETRY_NUDGE 同一模式。
  const artifactRetry = artifactInstr;
  const RETRY_FEEDBACK = `\n\n（系统纠正：你上面的回复没有任何 <tool_call> 工具调用——只是文字描述或声称完成，不符合要求。重新作答：第一行一句话结论，然后立即输出 <tool_call> 调用写入类工具，把完整成品源码放进内容参数。禁止再说「已完成」。）`;
  const retryUpstreamForToolCall = async (firstText) => {
    if (!artifactRetry || !firstText) return null;
    if (Date.now() - upstreamStartMs > 120_000) return null; // 首轮太久，重试会撞爆调用方预算
    try {
      const retryBody = JSON.parse(JSON.stringify(chatBody));
      const tb = retryBody.messages?.[0]?.content_block?.[0]?.content?.text_block;
      if (!tb) return null;
      tb.text += RETRY_FEEDBACK;
      const r2 = await directFetch(chatUrl, {
        method: "POST",
        headers: chatHeaders,
        body: JSON.stringify(retryBody),
        signal: AbortSignal.timeout(180_000),
      });
      if (!r2.ok) return null;
      const acc = { text: "", reasoning: "", brief: "", endType: 0, convId: priorConversationId };
      await pumpDoubaoStream(r2.body, {
        onText: (t) => { acc.text += t; },
        onReasoning: (t) => { acc.reasoning += t; },
        onConversation: (c, s) => { acc.convId = c || acc.convId; setConversation(convKey, c, s); },
        onFinish: (et, b) => { acc.endType = et; acc.brief = b; },
      });
      if (!acc.text && acc.brief) acc.text = acc.brief;
      const tc = filterToolCalls(parseToolCallsXml(acc.text, toolsArr), toolsArr);
      return tc ? acc : null; // 重试仍不调工具→保留首轮结果
    } catch {
      return null;
    }
  };

  if (!res.ok) {
    /**
     * ── 错误码 → 语义分级（2026-11-23 按参考实现 errors.mjs 补齐）
     *
     * ★ 修的是什么
     *   原来这里只有一句「状态码交给编排层分级（401/403 → 换号；429 → 冷却）」——
     *   也就是说**任何 403 都会触发换号重试**。而豆包的风控验证码返回的正是 403：
     *   「要求人工验证时，换账号或重试都不会变好，反而每次重试都在加深风控」
     *   （参考实现原话）。本渠道「当天高频测试后全部模型不可用」很可能就是
     *   这条循环自己撞出来的。
     *
     * ── 参考实现的映射表
     *   710012000 / 710012001 → 401 sign_in（可换号，账号保留）
     *   710022004              → 403 验证码（**不换号**，只失败一次）
     *   710012004              → 429 限流（冷却，等待重试）
     *   其它                    → 502
     *
     * ── 怎么把「不要换号」传达给编排层
     *   本仓编排层读的是 HTTP 状态码 + `x-...` 头。这里用 429 + `Retry-After`
     *   表达「暂时别再试这个号」，比 403 更能阻止换号（403 在编排层是「换号」语义）。
     *   同时把上游原始 code 写进 body，便于面板与日志定位。
     */
    let upstreamCode = null;
    let upstreamMsg = "";
    try {
      const txt = await res.clone().text();
      const j = safeJson(txt);
      upstreamCode = j?.error_code ?? j?.error?.code ?? j?.code ?? null;
      upstreamMsg = String(j?.error_msg || j?.message || j?.error?.message || txt.slice(0, 200) || "");
    } catch { /* 读不出就保持原状态码 */ }

    const coded = Number(upstreamCode);
    if (coded === 710022004) {
      // 风控验证：禁止换号重试。429 + 长 Retry-After 让编排层冷却而不是切号。
      logWarn("doubao-work", `风控验证（710022004），该账号已冷却 5 分钟：${upstreamMsg.slice(0, 120)}`);
      return new Response(JSON.stringify({
        error: {
          type: "api_error",
          code: "captcha_required",
          message: `豆包要求人工验证：请到 www.doubao.com 手动发一条消息通过验证后再试（${upstreamMsg.slice(0, 160)}）`,
        },
      }), {
        status: 429,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "retry-after": "300",
          // 供编排层识别「别换号」——沿用本仓既有的 refused 语义
          "x-refused": "captcha",
        },
      });
    }
    if (coded === 710012000 || coded === 710012001) {
      // 登录失效：可以换号（账号本身保留）
      logWarn("doubao-work", `登录凭证失效（${coded}）：${upstreamMsg.slice(0, 120)}`);
    }
    // 其它：原样交给编排层，但把上游 code 附在响应头便于排查
    if (Number.isFinite(coded) && coded > 0) {
      res.headers.set("x-doubao-code", String(coded));
    }
    return res;
  }

  const id = `chatcmpl-${shortHash(convKey || uuid())}`;
  const created = Math.floor(Date.now() / 1000);
  const modelName = body.model || model.id;

  if (!wantsStream) {
    // 非流式：把整条流读干再聚合
    let text = "";
    let reasoning = "";
    let brief = "";
    let endType = 0;
    let convId = priorConversationId;
    let incomplete = false;
    await pumpDoubaoStream(res.body, {
      onText: (t) => { text += t; },
      onReasoning: (t) => { reasoning += t; },
      onConversation: (c, s) => { convId = c || convId; setConversation(convKey, c, s); },
      onFinish: (et, b) => { endType = et; brief = b; },
      onIncomplete: () => { incomplete = true; },
    });
    /**
     * ── brief 兜底（2026-11-23 重写判据）
     *
     * ★ 原判据 `endType !== 1 && !text && brief` 建立在「1=成功、3=失败」的错误前提上，
     *   而参考实现里 **3 才是正常结束**。若继续按数值判断，正确的那条路径反而
     *   拿不到 brief。
     *
     * 新判据只看「正文有没有出来」：
     *   · 正文为空 + brief 非空 → 用 brief（无论 end_type 是几，这是我们能拿到的唯一内容）
     *   · 正文已出 → 忽略 brief（此时它是同一段答案的重复，再补一遍会把输出打两遍）
     * 这个判据与 end_type 的取值语义解耦，上游以后再改数字含义也不会误用。
     */
    if (!text && brief) text = brief;
    if (!text) {
      const errBody = {
        error: {
          type: "api_error",
          code: "empty_response",
          // 只做诊断措辞，不据此判成败：成败由「正文是否为空」决定（见上方注释）。
          message: endType
            ? `豆包没有返回内容（end_type=${endType}${incomplete ? "，流被提前关闭" : ""}）`
            : "豆包没有返回内容（未收到收尾事件）",
        },
      };
      return new Response(JSON.stringify(errBody), {
        status: 502,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    // ★ toolMode：全文解析 <tool_call> 块 → OpenAI tool_calls；正文 strip 块
    //   strip 后为空且解析出了 tool_calls → content 置空（OpenAI 标准并存形态）；
    //   解析失败 → 保原文给调用方（比空 content 可诊断）。
    let messageContent = text;
    let toolCallsOut = null;
    if (toolMode) {
      toolCallsOut = filterToolCalls(parseToolCallsXml(text, toolsArr), toolsArr);
      // 产物任务拒调重试：首轮零 tool_calls → 带纠正反馈重打一次
      if (!toolCallsOut && artifactRetry) {
        const acc2 = await retryUpstreamForToolCall(text);
        if (acc2) {
          text = acc2.text;
          reasoning = acc2.reasoning || reasoning;
          convId = acc2.convId || convId;
          toolCallsOut = filterToolCalls(parseToolCallsXml(text, toolsArr), toolsArr);
        }
      }
      const stripped = stripToolCallBlocks(text);
      messageContent = stripped || (toolCallsOut ? "" : text);
    }
    const payload = {
      id,
      object: "chat.completion",
      created,
      model: modelName,
      // 上游会话 id：调用方对同一会话发「继续」时放进 metadata.conversation_id
      ...(convId ? { conversation_id: convId } : {}),
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: messageContent,
          ...(toolCallsOut ? { tool_calls: toolCallsOut } : {}),
          ...(reasoning ? { reasoning_content: reasoning } : {}),
        },
        finish_reason: toolCallsOut ? "tool_calls" : "stop",
      }],
      // ★ 豆包 SSE 不返回 usage（README 已知限制 ②），按输出字符 ÷ CHARS_PER_TOKEN 估算。
      usage: {
        prompt_tokens: 0,
        completion_tokens: Math.round(text.length / CHARS_PER_TOKEN),
        total_tokens: Math.round(text.length / CHARS_PER_TOKEN),
        estimated: true,
      },
    };
    /**
     * ── 临时会话清理：**本批不上**（审查 P0 回滚）
     *
     * ★ 我原本写的判据是「`!priorConversationId` 说明这是最后一轮，删掉不损失」。
     *   这个前提是错的：网关自己的会话表（conversationKeyOf + setConversation，
     *   1 小时 TTL）会在第 1 轮结束时把 conv1 存起来，而我在同一处把它删掉。
     *   第 2 轮同客户端会话命中会话表 → 拿着**已删除的 conv1** 发给上游：
     *   要么报错（失败又不更新 store → 之后每一轮都撞这个死 id 到 TTL 过期），
     *   要么上游静默新开会话（上下文全断，「继续」语义失效）。
     *
     *   也就是说，这段「清理」会打断本渠道自己的多轮续聊 —— 比它想解决的
     *   「孤儿会话累积风控分」严重得多。且原实现只挂在非流式路径上，
     *   流式根本不删，覆盖也不一致。
     *
     * ── 什么时候可以重新考虑
     *   参考实现那套 lease 之所以安全，是因为它靠 `local_conversation_id`
     *   在 `/im/chain/recent_conv` 里**认领归属**后才删，且删的是临时会话
     *   （conversation_type:3），与「续聊用的会话表」是两套记录。
     *   要上得先把「哪些会话该留、哪些该删」的归属判定做出来，
     *   而不是靠 priorConversationId 是否为空来猜。
     *   deleteTemporaryConversation() 先留作未接线的能力，等归属判定落地再接。
     */
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  // 流式：上游 SSE → OpenAI SSE 的转换器
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();

  (async () => {
    let wrote = false;
    let brief = "";
    let endType = 0;
    let convId = priorConversationId;
    let ended = false;
    // 记录最后一次下发的时刻，供心跳判断「静默是否超阈值」
    let lastWriteAt = Date.now();
    const write = (s) => {
      lastWriteAt = Date.now();
      return writer.write(encoder.encode(s)).catch(() => {});
    };
    // ★ 心跳（对齐 doubao2api upstream.heartbeat_seconds=15）：
    //   豆包在工作模式下可能长时间「想」而不发正文（等 sandbox / 检索），
    //   中间层（Nginx / 反代 / 客户端 fetch 超时）常在 60s 空闲后掐连接。
    //   静默超过 15s 就下发一帧 SSE 注释，注释帧不会被任何 OpenAI 客户端解析成内容。
    const heartbeat = setInterval(() => {
      if (Date.now() - lastWriteAt < HEARTBEAT_MS) return;
      write(": ping\n\n");
      // ★ 挂起熔断（2026-11-15）：工作模式 agent 在「计划已给出、等本地沙箱/用户确认」
      //   时会无限 keepalive（实测 STREAM_TIMEOUT_CONTROL 允许挂 6h）——网页/API 面
      //   没有 Cua 原生沙箱接招，继续挂着只会让调用方卡死。已输出过正文（计划文本）
      //   且静默超 240s → 主动交付：发 finish + DONE 结束流，把计划作为回复交给调用方。
      if (wrote && Date.now() - lastWriteAt >= 240_000 && !ended) {
        ended = true;
        clearInterval(heartbeat);
        write(chatChunk(id, created, {}, "stop", modelName, convId));
        write("data: [DONE]\n\n");
        writer.close().catch(() => {});
      }
    }, HEARTBEAT_TICK_MS);
    try {
      // 首帧先给 role：OpenAI 客户端（含官方 SDK 的流式累加器）靠
      // choices[0].delta.role 建立消息对象，缺这帧时部分客户端会把首段内容丢掉。
      await write(chatChunk(id, created, { role: "assistant", content: "" }, null, modelName, convId));
      // ★ toolMode：流式里 <tool_call> 块缓冲不外发（CatPaw 同构），块外正文直发。
      //   产物任务（artifactRetry）额外全缓冲：首轮可能整段叙事+谎称完成（零调用），
      //   缓冲到终局才能决定「下发正文」还是「拒调重试」——产物任务本来几十秒起步，
      //   缓冲对调用方无感（心跳帧保活）。
      const toolFilter = toolMode ? createToolCallStreamFilter() : null;
      const bufferArtifact = !!(toolMode && artifactRetry);
      let bufferedVis = "";
      await pumpDoubaoStream(res.body, {
        onText: async (t) => {
          const vis = toolFilter ? toolFilter.push(t) : t;
          if (!vis) return;
          if (bufferArtifact) { bufferedVis += vis; return; }
          wrote = true;
          if (!ended) await write(chatChunk(id, created, { content: vis }, null, modelName, convId));
        },
        onReasoning: async (t) => { if (!ended && !bufferArtifact) await write(chatChunk(id, created, { reasoning_content: t }, null, modelName, convId)); },
        onConversation: (c, s) => { convId = c || convId; setConversation(convKey, c, s); },
        onFinish: (et, b) => { endType = et; brief = b; },
        /**
         * 没收到 `end_type===3` 就断流。
         * ★ 流式场景下头已发出、正文已转发，不能改状态码 —— 只能记日志。
         *   调用方看到的是「正常但有 stop」的流，与参考实现「抛 incomplete_stream
         *   阻止把半个答案当成功」的意图一致：至少运维能在日志里定位。
         */
        onIncomplete: () => logWarn("doubao-work", "上游流未收到收尾事件就结束（正文可能不完整）"),
      });
      if (ended) return; // 熔断已交付，跳过重复收尾
      // ★ 产物任务拒调重试（流式）：终局解析无 tool_calls → 带纠正反馈重打一次，
      //   成功则以重试轮的文本/工具收尾
      if (bufferArtifact) {
        const fin0 = toolFilter.finish();
        bufferedVis += fin0.tail;
        const firstFull = bufferedVis + (fin0.blocks.length ? `\n${fin0.blocks.map((b) => `<tool_call>${b}</tool_call>`).join("\n")}` : "");
        let blocksText = fin0.blocks.length ? fin0.blocks.join("\n") : "";
        let visText = bufferedVis;
        let tc = filterToolCalls(parseToolCallsXml(blocksText, toolsArr), toolsArr);
        if (!tc?.length) {
          const acc2 = await retryUpstreamForToolCall(firstFull);
          if (acc2) {
            const rf = parseToolCallsXml(acc2.text, toolsArr);
            const rtc = filterToolCalls(rf, toolsArr);
            if (rtc?.length) {
              tc = rtc;
              visText = stripToolCallBlocks(acc2.text);
              convId = acc2.convId || convId;
            }
          }
        }
        if (visText && !ended) {
          wrote = true;
          await write(chatChunk(id, created, { content: visText }, null, modelName, convId));
        }
        if (tc?.length) {
          for (let i = 0; i < tc.length; i += 1) {
            const call = tc[i];
            await write(chatChunk(id, created, {
              tool_calls: [{ index: i, id: call.id, type: "function", function: { name: call.function.name, arguments: "" } }],
            }, null, modelName, convId));
            await write(chatChunk(id, created, {
              tool_calls: [{ index: i, function: { arguments: call.function.arguments } }],
            }, null, modelName, convId));
          }
          await write(chatChunk(id, created, {}, "tool_calls", modelName, convId));
          await write("data: [DONE]\n\n");
          return;
        }
        // 重试也没拿到工具调用：按普通正文收尾（visText 已在上面下发）
        if (!wrote) await write(chatChunk(id, created, { content: "(空响应)" }, null, modelName, convId));
        await write(chatChunk(id, created, {}, "stop", modelName, convId));
        await write("data: [DONE]\n\n");
        return;
      }
      // ★ toolMode 收尾：取回残留正文与块，解析成标准 tool_calls 增量下发
      //   （CatPaw 形态：先 id+name 一帧，再 arguments 一帧），finish=tool_calls。
      if (toolFilter) {
        const fin = toolFilter.finish();
        if (fin.tail && !ended) {
          wrote = true;
          await write(chatChunk(id, created, { content: fin.tail }, null, modelName, convId));
        }
        const tc = filterToolCalls(parseToolCallsXml(fin.blocks.join("\n"), toolsArr), toolsArr);
        if (tc?.length) {
          for (let i = 0; i < tc.length; i += 1) {
            const call = tc[i];
            await write(chatChunk(id, created, {
              tool_calls: [{ index: i, id: call.id, type: "function", function: { name: call.function.name, arguments: "" } }],
            }, null, modelName, convId));
            await write(chatChunk(id, created, {
              tool_calls: [{ index: i, function: { arguments: call.function.arguments } }],
            }, null, modelName, convId));
          }
          await write(chatChunk(id, created, {}, "tool_calls", modelName, convId));
          await write("data: [DONE]\n\n");
          return;
        }
      }
      // brief 兜底（同非流式口径）：只看「正文有没有出来」，与 end_type 数值解耦。
      // 正文已出时 brief 是同一段答案的重复，补一遍会把输出打两遍。
      if (!wrote && brief) {
        wrote = true;
        await write(chatChunk(id, created, { content: brief }, null, modelName, convId));
      }
      if (!wrote) {
        await write(chatChunk(id, created, { content: "(空响应)" }, null, modelName, convId));
      }
      await write(chatChunk(id, created, {}, "stop", modelName, convId));
      await write("data: [DONE]\n\n");
    } catch (err) {
      // 流内异常不能用 HTTP 状态码表达（头已发出），按 OpenAI 约定发 error 帧
      await write(`data: ${JSON.stringify({ error: { type: "api_error", code: "upstream_stream_error", message: String(err?.message || err) } })}\n\n`);
      await write("data: [DONE]\n\n");
    } finally {
      clearInterval(heartbeat);
      writer.close().catch(() => {});
    }
  })();

  return new Response(readable, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

// ════════════════════════════════════════════════════════════
// 对外：额度
// ════════════════════════════════════════════════════════════

/** 数字解析：豆包 total_amount 是**带千分位的字符串**（"1,000"）。 */
function numOf(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") {
    const cleaned = v.replace(/[, ¥$]/g, "").trim();
    const n = Number.parseFloat(cleaned);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/** 递归找出所有 window_limits 并累加（对应 doubao.go collectQuota）。 */
function collectQuota(node, out) {
  if (Array.isArray(node)) {
    for (const child of node) collectQuota(child, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node.window_limits)) {
    const groupName = typeof node.feature_group_name === "string" ? node.feature_group_name : "";
    for (const limit of node.window_limits) {
      if (!limit || typeof limit !== "object") continue;
      const total = numOf(limit.total_amount);
      const used = numOf(limit.used_amount);
      if (total <= 0 && used <= 0) continue;
      out.total += total;
      out.used += used;
      out.groups.push({
        name: groupName,
        total,
        used,
        percent: numOf(limit.used_percent),
        endTime: numOf(limit.end_time) || null,
      });
    }
  }
  for (const child of Object.values(node)) collectQuota(child, out);
}

/**
 * 查询账号额度。
 *
 * POST https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/
 * → data.*.window_limits[].{total_amount, used_amount, used_percent}
 *
 * 返回形状对齐 dumateBalance：{ plan, credits, quotas, error? }，
 * 由 server/services/quota-service.js 统一归一。
 */
export async function doubaoWorkBalance(cookie, meta = {}) {
  if (!cookie) return { error: "缺少 Cookie" };
  const url = buildUpstreamUrl(QUOTA_URL, { cookie, deviceId: meta?.deviceId, webId: meta?.webId });
  try {
    const res = await directFetch(url, {
      method: "POST",
      headers: webHeaders(cookie, {
        "Content-Type": "application/json",
        Accept: "application/json",
      }),
      body: "{}",
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (!res.ok) {
      // ★ 不把上游响应体塞进 error 串（审计 P3-5）：
      //   quota-service 会把这个 error 直接回显到面板，而上游 4xx/5xx 的 body
      //   里常带账号标识（uid / device_id / 风控 trace）。原文只进 debug 日志，
      //   对外只给状态码 + 固定话术。
      logInfo("doubao-work", `额度查询上游 ${res.status}：${String(text || "").slice(0, 200)}`);
      // 401/403 = Cookie 失效，交给调用方判 credential_invalid
      return {
        error: res.status === 401 || res.status === 403
          ? "Cookie 已失效，请重新导入"
          : `上游额度接口返回 HTTP ${res.status}`,
        status: res.status,
      };
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return { error: "额度响应不是合法 JSON" };
    }
    const out = { total: 0, used: 0, groups: [] };
    if (payload?.data) collectQuota(payload.data, out);
    // ★ 双轴额度（2026-11-15，对齐 GitHub live 口径）：豆包有「积分」与「套餐/会员」
    //   两种模式——summary 是积分轴；订阅套餐的账号在 overview(product_line=membership)
    //   才会出现套餐窗口（同为 window_limits 形状）。summary 无窗口时回落 overview，
    //   两种模式的账号都能覆盖；两边都有数据时以 summary 为准（免费号两轴同值）。
    if (out.groups.length === 0) {
      try {
        const ovRes = await directFetch(buildUpstreamUrl(OVERVIEW_URL, { cookie, deviceId: meta?.deviceId, webId: meta?.webId }), {
          method: "POST",
          headers: webHeaders(cookie, { "Content-Type": "application/json", Accept: "application/json" }),
          body: JSON.stringify({ product_line: "membership" }),
          signal: AbortSignal.timeout(20_000),
        });
        const ovText = await ovRes.text();
        const ovPayload = ovRes.ok ? JSON.parse(ovText) : null;
        if (ovPayload?.data) collectQuota(ovPayload.data, out);
        if (out.groups.length > 0) logInfo("doubao-work", "额度积分轴为空，已回落套餐轴（overview/membership）");
      } catch {
        // overview 失败不掩盖 summary 的结果：照常返回（可能仍是空组）
      }
    }
    const remaining = Math.max(0, out.total - out.used);
    const percent = out.total > 0 ? Math.round((out.used / out.total) * 1000) / 10 : 0;
    return {
      plan: out.groups[0]?.name || "豆包工作模式",
      credits: remaining,
      quotas: {
        剩余额度: {
          total: out.total,
          used: out.used,
          remaining,
          percentUsed: percent,
        },
      },
      groups: out.groups,
      // 上游原始单位的说明：豆包额度单位是「积分」，不是 token
      note: "额度单位：积分（上游 window_limits 累加）",
    };
  } catch (err) {
    return { error: String(err?.message || err) };
  }
}

// ════════════════════════════════════════════════════════════
// 对外：模型列表（实时接口 + 静态兜底）
// ════════════════════════════════════════════════════════════

/**
 * ★ 2026-11-15 口径修正：上游**有**模型列表接口（推翻 doubao2api「model_item_key
 *   来自客户端缓存、无接口下发」的旧结论）：
 *     POST {WEB_BASE}/alice/slot/action_bar_v3/brief_list
 *     body {"language_code":"zh","bot_id":"7338286299411103781"}   ← 工作模式 bot_id
 *   实测要点（rea-doubao-qr/verify/models-probe.mjs）：
 *   ① query 必须带**真实 web 设备上下文**——device_id/web_id/tea_uuid 取 chat 页
 *     `window._ROUTER_DATA.loaderData.chat_layout.chat_layout.launchCore.web_id`
 *     （纯数字），另带 pc_version/doubao_pc_version（页面口径，实测 3.45.7）；
 *     缺了 data 直接返回空对象（HTTP 200 不报错，最阴险的失败方式）。
 *   ② bot_id 必须用工作模式的 7338286299411103781；launch 端点返回的
 *     assistant_bot_id（7234781073513644036）反而拿不到模型菜单。
 *   ③ data.entry_list[].active_switch_conf.menu_conf.item_list：
 *     agent_mode=1 是模型（model_item_key/name/item_id/tag_list 倍率文案/
 *     model_extra_params.memory_profile+total_window_size/reasoning_effort_config），
 *     agent_mode=2 是档位条目（0=快速、3=专家），不要当模型收。
 */

/** web 设备上下文缓存：web_id 是会话级稳定值，30 分钟内复用，避免每次都抓 chat 页。 */
const WEB_CTX_TTL_MS = 30 * 60_000;
const webCtxCache = new Map(); // cookie 指纹 → { webId, pcVersion, at }

/** live 目录进程内缓存（10 分钟；force 绕过）。 */
const LIVE_MODELS_TTL_MS = 10 * 60_000;
let liveModelsCache = { at: 0, models: null, error: "" };

async function webDeviceContext(cookie, meta = {}) {
  const key = shortHash(cookie);
  const cached = webCtxCache.get(key);
  if (cached && Date.now() - cached.at < WEB_CTX_TTL_MS) return cached;
  const ctx = { webId: String(meta?.webId || "").trim(), pcVersion: "", at: Date.now() };
  try {
    const res = await directFetch(`${WEB_BASE}/chat/`, {
      headers: { Cookie: String(cookie || ""), "User-Agent": DEFAULT_UA, Accept: "text/html", Referer: `${WEB_BASE}/` },
      signal: AbortSignal.timeout(15_000),
    });
    const html = await res.text();
    const m = html.match(/window\s*\.\s*_ROUTER_DATA\s*=\s*(\{.*?\})\s*;?\s*<\/script>/s);
    if (m) {
      const data = JSON.parse(m[1])?.loaderData?.chat_layout?.chat_layout;
      const webId = String(data?.launchCore?.web_id || "");
      if (/^\d+$/.test(webId)) {
        ctx.webId = webId;
        ctx.pcVersion = String(data?.pc_version || "");
      }
    }
  } catch (err) {
    // 抓不到 chat 页不致命：meta.webId 兜底；再不行由 buildUpstreamUrl 用哈希派生
    logWarn("doubao-work", `web 设备上下文提取失败（用兜底值）：${err?.message || err}`);
  }
  webCtxCache.set(key, ctx);
  return ctx;
}

/** 倍率文案 → 数字倍率（"限时优惠 0.01x"→0.01、"0.95x"→0.95；"小额免费"等无 Nx 文案不给，避免误导成免费）。 */
function parseRatioNumber(tags) {
  const text = (tags || []).join(" ");
  const m = text.match(/(\d+(?:\.\d+)?)x/i);
  return m ? Number(m[1]) : null;
}

/**
 * 实时拉官方模型目录，返回与 doubaoWorkModels 同形状的条目数组。
 * 失败直接 throw（由 doubaoWorkModels 回落静态表，绝不静默给空表）。
 */
export async function doubaoWorkLiveModels(cookie, meta = {}) {
  if (!cookie) throw new Error("缺少 Cookie");
  const ctx = await webDeviceContext(cookie, meta);
  const url0 = buildUpstreamUrl(`${WEB_BASE}/alice/slot/action_bar_v3/brief_list`, {
    cookie,
    deviceId: ctx.webId || undefined,
    webId: ctx.webId || undefined,
  });
  // 实测成功形态补两个页面口径参数（缺了 data 为空，见上方函数注释①）
  const u = new URL(url0);
  if (ctx.pcVersion) {
    u.searchParams.set("pc_version", ctx.pcVersion);
    u.searchParams.set("doubao_pc_version", ctx.pcVersion);
  }

  const res = await directFetch(u.toString(), {
    method: "POST",
    headers: webHeaders(cookie, { "Content-Type": "application/json", Accept: "application/json" }),
    body: JSON.stringify({ language_code: "zh", bot_id: WORK_MODE.botId }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`模型目录接口 HTTP ${res.status}：${text.slice(0, 160)}`);
  }
  const payload = safeJson(text);
  const data = payload?.data && typeof payload.data === "object" ? payload.data : null;
  if (!data) throw new Error("模型目录返回空 data（多半缺 web 设备上下文，见 doubaoWorkLiveModels 注释①）");

  const out = [];
  const seen = new Set();
  const visit = (node, depth = 0) => {
    if (!node || typeof node !== "object" || depth > 20 || out.length > 60) return;
    if (Array.isArray(node)) { node.forEach((c) => visit(c, depth + 1)); return; }
    // 兼容两代菜单结构（GitHub live_catalog 同款判定）：use_menu_conf_v2 时优先 v2
    const conf = node.active_switch_conf;
    if (conf && typeof conf === "object" && !node.model_item_key) {
      if (conf.use_menu_conf_v2 === true && conf.menu_conf_v2) visit(conf.menu_conf_v2, depth + 1);
      else visit(conf.menu_conf_v2 ?? conf.menu_conf, depth + 1);
    }
    const key = node.model_item_key;
    if (typeof key === "string" && key && node.agent_mode === 1 && typeof node.name === "string" && node.name && !seen.has(key)) {
      seen.add(key);
      const extra = node.model_extra_params && typeof node.model_extra_params === "object" ? node.model_extra_params : {};
      const tags = Array.isArray(node.tag_list) ? node.tag_list.map((t) => (t && typeof t === "object" ? t.text : t)).filter(Boolean) : [];
      const effortCfg = node.reasoning_effort_config && typeof node.reasoning_effort_config === "object" ? node.reasoning_effort_config : {};
      const effortLevels = Array.isArray(effortCfg.option_list)
        ? effortCfg.option_list.map((o) => Number(o?.level ?? o?.value)).filter((n) => Number.isFinite(n))
        : [];
      const windowSize = Number.parseInt(String(extra.total_window_size ?? ""), 10) || 0;
      out.push({
        id: key,
        key,
        name: String(node.name).slice(0, 80),
        itemId: String(node.item_id ?? key),
        memory: String(extra.memory_profile ?? "") || null,
        window: windowSize || null,
        ratio: tags.join(" / ") || null,
        rateMultiplier: parseRatioNumber(tags),
        reasoningEffort: normalizeEffortLevel(effortCfg.default_level),
        reasoningLevels: effortLevels.length ? effortLevels : null,
      });
    }
    for (const child of Object.values(node)) if (child && typeof child === "object") visit(child, depth + 1);
  };
  visit(data);

  if (out.length === 0) throw new Error("模型目录解析出 0 个模型（结构可能已变化），保留现有清单");
  return out;
}

/** live 条目 → 网关统一形状（与静态映射字段一致）。 */
function liveModelEntry(m) {
  return {
    id: m.id,
    name: m.name || m.id,
    desc: [
      `model_item_key=${m.key}`,
      `item_id=${m.itemId}`,
      m.window ? `窗口 ${Math.round(m.window / 1000)}k` : "",
      m.ratio ? `倍率 ${m.ratio}` : "",
      `思考 ${m.reasoningEffort}`,
    ].filter(Boolean).join(" · "),
    memory_profile: m.memory,
    context_length: m.window || null,
    ratio: m.ratio,
    ...(m.rateMultiplier !== null ? { rateMultiplier: m.rateMultiplier } : {}),
    reasoning_effort: m.reasoningEffort,
    live: true,
  };
}

/**
 * 从 `/chat` 页 HTML 里解析 `modeSelectData` 的模型菜单（参考实现的 parseSsrModels）。
 *
 * ★ 2026-11-23 新增。为什么需要这条路径：
 *   本渠道此前只走 `POST /alice/slot/action_bar_v3/brief_list` 拉模型。
 *   但参考实现明确写着「brief_list 只返回 `entry_list` 技能条，网页里没有对应的
 *   前端接口」，模型只能从 `/chat` 首屏 SSR 的 `modeSelectData` 里取。
 *   两边都声称实测过 —— 差别很可能就是 aid 不同命中不同产品线。
 *   现在两条都试、取并集：谁先给出结果都不丢，且能交叉验证谁在说谎。
 *
 * 解析要点（照抄参考实现的经验）：
 *   ① `"modeSelectData"` 可能在同一页出现多次，要循环找；
 *   ② 后面必须紧跟 `:` 再 `{`，否则是别处的同名键；
 *   ③ 括号配对要跳过**字符串里**的花括号并处理 `\"` 转义，不能用正则草草切。
 */
function parseSsrModeSelect(html) {
  const marker = '"modeSelectData"';
  let from = 0;
  for (;;) {
    const idx = html.indexOf(marker, from);
    if (idx < 0) return null;
    from = idx + marker.length;
    let i = from;
    while (i < html.length && /\s/.test(html[i])) i += 1;
    if (html[i] !== ":") continue;
    i += 1;
    while (i < html.length && /\s/.test(html[i])) i += 1;
    if (html[i] !== "{") continue;
    // ③ 括号配对（跳过字符串内的花括号与转义）
    let depth = 0;
    let inStr = false;
    let esc = false;
    const start = i;
    for (; i < html.length; i += 1) {
      const c = html[i];
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (c === "\\") { esc = true; continue; }
        if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === "{") depth += 1;
      else if (c === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(html.slice(start, i + 1));
          } catch {
            break;   // 这一段不是合法 JSON，继续找下一处 marker
          }
        }
      }
    }
  }
}

/** `modeSelectData` → 模型条目数组（与 doubaoWorkLiveModels 同形状；无结果返回 null）。 */
function modelsFromModeSelect(data) {
  if (!data || typeof data !== "object") return null;
  const conf = data.menuConfV2 ?? data.menuConf ?? data.menu_conf_v2 ?? data.menu_conf;
  const modes = conf?.mode_list?.item_list;
  if (!Array.isArray(modes)) return null;
  const out = [];
  const seen = new Set();
  for (const mode of modes) {
    // 只要 office 模式（工作模式）；其它模式是拍照/写作等，模型不通用
    const isOffice = mode?.default_conversation_mode === "office"
      || (Array.isArray(mode?.conversation_mode_list) && mode.conversation_mode_list.includes("office"));
    if (!isOffice) continue;
    const items = mode?.model_list?.item_list;
    if (!Array.isArray(items)) continue;
    for (const node of items) {
      const key = String(node?.model_item_key ?? node?.key ?? "");
      if (!key || seen.has(key) || typeof node?.name !== "string" || !node.name) continue;
      // 需要升级的档位不对外暴露（调了也是 4xx）
      if (node?.subscribe_config?.need_upgrade === true || node?.needUpgrade === true) continue;
      seen.add(key);
      const extra = node?.model_extra_params && typeof node.model_extra_params === "object" ? node.model_extra_params : {};
      const tags = Array.isArray(node?.tag_list) ? node.tag_list.map((t) => (t && typeof t === "object" ? t.text : t)).filter(Boolean) : [];
      const effortCfg = node?.reasoning_effort_config && typeof node.reasoning_effort_config === "object" ? node.reasoning_effort_config : {};
      const levels = Array.isArray(effortCfg.option_list)
        ? effortCfg.option_list.map((o) => Number(o?.level ?? o?.value)).filter((n) => Number.isFinite(n))
        : [];
      const windowSize = Number.parseInt(String(extra.total_window_size ?? node?.window ?? ""), 10) || 0;
      out.push({
        id: key,
        key,
        name: String(node.name).slice(0, 80),
        itemId: String(node.item_id ?? key),
        memory: String(extra.memory_profile ?? "") || null,
        window: windowSize || null,
        ratio: tags.join(" / ") || null,
        rateMultiplier: parseRatioNumber(tags),
        reasoningEffort: normalizeEffortLevel(effortCfg.default_level ?? effortCfg.defaultLevel),
        reasoningLevels: levels.length ? levels : null,
      });
    }
  }
  return out.length ? out : null;
}

/** 抓 `/chat` 页并解析 SSR 模型菜单；失败返回 null（绝不 throw —— 这是兜底路径）。 */
async function doubaoSsrModels(cookie, meta = {}) {
  try {
    const url = buildUpstreamUrl(`${WEB_BASE}/chat`, {
      cookie,
      deviceId: meta?.deviceId || "",
      webId: meta?.webId || "",
      ttwid: meta?.ttwid || "",
    });
    const res = await directFetch(url, {
      headers: {
        Cookie: String(cookie || ""),
        "User-Agent": DEFAULT_UA,
        Accept: "text/html",
        Referer: `${WEB_BASE}/`,
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    return modelsFromModeSelect(parseSsrModeSelect(html));
  } catch (err) {
    logWarn("doubao-work", `SSR 模型菜单解析失败：${err?.message || err}`);
    return null;
  }
}

/** 两份目录取并集，前者优先、只增不减（参考实现 mergeCatalogs 口径）。 */
function mergeModelCatalogs(primary, secondary) {
  const out = [];
  const seen = new Set();
  for (const list of [primary, secondary]) {
    for (const m of list || []) {
      if (!m?.key || seen.has(m.key)) continue;
      seen.add(m.key);
      out.push(m);
    }
  }
  return out;
}

/**
 * 模型清单：**实时接口优先**（用户要求：目录数据不写死），失败回落静态表。
 *
 * 进程内缓存 10 分钟；面板显式刷新传 { force: true } 绕过。
 * 来源如实标注在条目上（live:true = 官方目录实时拉取），排障时有据可查。
 */
export async function doubaoWorkModels(cookie = "", meta = {}, { force = false } = {}) {
  if (cookie) {
    if (!force && liveModelsCache.models && Date.now() - liveModelsCache.at < LIVE_MODELS_TTL_MS) {
      return liveModelsCache.models;
    }
    try {
      /**
       * ★ 2026-11-23：两条来源都试、取并集（参考实现口径）。
       *   brief_list 与 /chat SSR 谁给得多不一定，且两边都可能只拿一半：
       *   · 飞书登录账号只有「自动」和 2.1 Lite，只看一边会把模型表打薄；
       *   · 只增不减才能保证「换了个来源不会突然少几个模型」。
       */
      let live = null;
      let liveErr = null;
      try {
        live = await doubaoWorkLiveModels(cookie, meta);
      } catch (err) {
        liveErr = err;
      }
      const ssr = await doubaoSsrModels(cookie, meta);
      const merged = mergeModelCatalogs(live, ssr);
      if (merged.length === 0) {
        throw liveErr || new Error("brief_list 与 /chat SSR 都没有给出模型");
      }
      const entries = merged.map(liveModelEntry);
      liveModelsCache = { at: Date.now(), models: entries, error: "" };
      logInfo("doubao-work", `实时模型目录刷新成功：${entries.length} 个模型（brief_list ${live?.length ?? 0} · SSR ${ssr?.length ?? 0}，force=${force ? "1" : "0"}）`);
      return entries;
    } catch (err) {
      liveModelsCache = { at: liveModelsCache.at, models: liveModelsCache.models, error: err?.message || String(err) };
      logWarn("doubao-work", `实时模型目录拉取失败，回落静态表：${err?.message || err}`);
    }
  }
  return DOUBAO_WORK_MODELS.map((m) => ({
    id: m.id,
    name: m.name || m.id,
    desc: [
      `model_item_key=${m.key}`,
      `item_id=${m.itemId}`,
      `窗口 ${Number(m.window) / 1000}k`,
      `倍率 ${m.ratio}`,
      `思考 ${m.reasoningEffort}`,
      m.note || "",
    ].filter(Boolean).join(" · "),
    memory_profile: m.memory,
    context_length: Number(m.window) || null,
    ratio: m.ratio,
    // 该模型的默认思考强度（请求级 reasoning_effort 可覆盖）
      reasoning_effort: m.reasoningEffort,
    }));
}

// ════════════════════════════════════════════════════════════
// 对外：签到
// ════════════════════════════════════════════════════════════

/**
 * 每日签到。
 *
 * POST /alice/ug/campaign/landing/checkin
 * body: {"scene": "pc_incentive_task_mvp_v3"}
 * → {"data":{"checked_in":true,"continuous_days":2,"idempotent":false,
 *            "reward_amount":200,"reward_code":"quota_grant"}}
 *
 * ★ biz_params 若携带必须是**对象**，传字符串会 400（README 明示）——这里干脆不带。
 * ★ idempotent:true 表示当天已签，奖励不会重复发放，按「已完成」处理而不是失败。
 *
 * 返回形状对齐 dumateCheckin（{ ok, reward, message }），tasks-service 统一消费。
 *
 * ★★ 2026-11-15 重写（参照 2951461586/Doubao2API rewards.go，实测对齐）：
 *   旧路径 POST /alice/ug/campaign/landing/checkin 已失效（恒 710010702）。
 *   正确流程（对齐客户端 campaign_task_click）：
 *     ① POST /alice/ug/event/report            body {scene:"campaign_task_click",
 *         campaign_item_code, params:{campaign_group_code}}  → data.task_id
 *     ② POST /alice/ug/campaign/item/reward/claim/   body {task_id, campaign_group_code,
 *         campaign_item_code}  → biz_error.code 0/4/6=成功、3=「确认中」(异步发放,
 *         短重试)、其余=失败
 *   任务自动执行：筛选→登记(task_id)→按 campaign_type 选技能(action_bar_skill_id)
 *   +agent_mode=4 真实跑推荐 prompt→轮询 detail 到 status 2/3→claim。
 *   只执行任务自身允许的推荐提示词，不伪造完成行为。
 */

const EVENT_REPORT_URL = `${WEB_BASE}/alice/ug/event/report`;
const CAMPAIGN_DETAIL_URL = `${WEB_BASE}/alice/ug/campaign/v3/detail/`;
const CLAIM_URL = `${WEB_BASE}/alice/ug/campaign/item/reward/claim/`;
const CAMPAIGN_GROUP = "pc_incentive_task_mvp_v3";
const CAMPAIGN_ITEM_DAILY_SIGNIN = "daily_signin";
// 技能 ID（客户端 action_bar_skill_id；GenWord/ScheduleSkill→写作 2、GenExcel→代码解释器 13、GenPPT→AI PPT 18）
const SKILL_WRITE = 2;
const SKILL_CODE_INTERPRETER = 13;
const SKILL_AI_PPT = 18;
// 任务状态（客户端枚举）
const TASK_STATUS_COMPLETED = 2;
const TASK_STATUS_REWARDED = 3;

/** campaign_type → action_bar_skill_id（GenWord/ScheduleSkill→写作、GenExcel→代码解释器、GenPPT→AI PPT；其余 0=不指定）。 */
function campaignSkillId(campaignType) {
  switch (String(campaignType || "")) {
    case "GenWord": case "gen_word": case "ScheduleSkill": return SKILL_WRITE;
    case "GenExcel": case "gen_excel": return SKILL_CODE_INTERPRETER;
    case "GenPPT": return SKILL_AI_PPT;
    default: return 0;
  }
}

/**
 * 从 recommend_prompts 里取可自动执行的 prompt。
 * ★ 优先选**不依赖文件上传**的条目（含「上传/粘贴」的会引导模型等待附件，任务卡死）；
 *   全部依赖上传时在首条后拼「直接生成示例」兜底指令。
 */
function pickRecommendPrompt(t) {
  const rows = t.recommendPrompts || [];
  const prompts = [];
  for (const raw of rows) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    let q = raw;
    if (raw.trim().startsWith("{")) {
      try {
        const obj = JSON.parse(raw);
        q = String(obj?.sendQuery || obj?.send_query || obj?.prompt || "");
      } catch { /* 非 JSON 按原文 */ }
    }
    if (q.trim()) prompts.push(q.trim());
  }
  const noUpload = prompts.find((q) => !/上传|粘贴|我上传/.test(q));
  if (noUpload) return noUpload;
  if (prompts.length) {
    return prompts[0] + "（没有文件可上传，请直接用合理的示例内容完成任务，不要等待文件。）";
  }
  return "";
}

/** 活动详情（任务/里程碑），字段已归一。 */
export async function doubaoWorkCampaignDetail(cookie, meta = {}) {
  if (!cookie) throw new Error("缺少 Cookie");
  const url = buildUpstreamUrl(CAMPAIGN_DETAIL_URL, { cookie, deviceId: meta?.deviceId, webId: meta?.webId });
  const res = await directFetch(url, {
    method: "POST",
    headers: webHeaders(cookie, { "Content-Type": "application/json", Accept: "application/json" }),
    body: JSON.stringify({ campaign_group_code: CAMPAIGN_GROUP }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  const payload = safeJson(text);
  const data = payload?.data && typeof payload.data === "object" ? payload.data : null;
  if (!data) throw new Error(`活动详情失败（HTTP ${res.status}）：${text.slice(0, 120)}`);
  const mapTask = (t) => ({
    code: String(t.campaign_code || ""),
    kind: String(t.task_kind || ""),
    type: String(t.campaign_type || ""),
    title: String(t.title || ""),
    status: Number(t.task_status || 0),
    rewardMode: Number(t.reward_mode || 0),
    instanceTaskId: String(t.instance_task_id || t.instanceTaskId || t.task_id || ""),
    rewards: Array.isArray(t.reward_summaries) ? t.reward_summaries.map((r) => ({ amount: Number(r?.reward_amount || 0), type: String(r?.reward_type || "") })) : [],
    recommendPrompts: Array.isArray(t.recommend_prompts) ? t.recommend_prompts : [],
    dailyCheckin: t.daily_checkin && typeof t.daily_checkin === "object"
      ? { checkedInToday: t.daily_checkin.checked_in_today === true, continuousDays: Number(t.daily_checkin.continuous_days || 0), rewardAmount: Number(t.daily_checkin?.reward?.reward_amount || 0) }
      : null,
    milestoneAt: Number(t.milestone_threshold || 0),
  });
  return {
    totalAmount: Number(data.progress?.total_amount || 0),
    tasks: (Array.isArray(data.tasks) ? data.tasks : []).map(mapTask),
    milestones: (Array.isArray(data.milestones) ? data.milestones : []).map(mapTask),
  };
}

/** 登记任务开始（对齐客户端 campaign_task_click）→ 返回实例 task_id。 */
export async function doubaoWorkStartTask(cookie, meta = {}, itemCode) {
  if (!itemCode) throw new Error("campaign_item_code 不能为空");
  const url = buildUpstreamUrl(EVENT_REPORT_URL, { cookie, deviceId: meta?.deviceId, webId: meta?.webId });
  const res = await directFetch(url, {
    method: "POST",
    headers: webHeaders(cookie, { "Content-Type": "application/json", Accept: "application/json" }),
    body: JSON.stringify({ scene: "campaign_task_click", campaign_item_code: itemCode, params: { campaign_group_code: CAMPAIGN_GROUP } }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  const payload = safeJson(text);
  if (Number(payload?.code) !== 0) {
    throw new Error(`任务开始失败（code=${payload?.code ?? "?"}）：${String(payload?.message || payload?.msg || text.slice(0, 120))}`);
  }
  const taskId = String(payload?.data?.task_id || payload?.data?.taskId || "").trim();
  if (!taskId) throw new Error("任务开始未返回 task_id");
  return taskId;
}

/** 领取奖励（biz_error 0/4/6=成功、3=确认中、其余失败；确认中按 1.5s×3 重试）。 */
async function claimReward(cookie, meta, taskId, itemCode) {
  const url = buildUpstreamUrl(CLAIM_URL, { cookie, deviceId: meta?.deviceId, webId: meta?.webId });
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await directFetch(url, {
      method: "POST",
      headers: webHeaders(cookie, { "Content-Type": "application/json", Accept: "application/json" }),
      body: JSON.stringify({ task_id: taskId || "", campaign_group_code: CAMPAIGN_GROUP, campaign_item_code: itemCode }),
      signal: AbortSignal.timeout(20_000),
    });
    const payload = safeJson(await res.text());
    if (Number(payload?.code) !== 0) {
      throw new Error(`领取失败（code=${payload?.code ?? "?"}）：${String(payload?.message || payload?.msg || "")}`);
    }
    const biz = Number(payload?.data?.biz_error?.code ?? 0);
    if (biz === 0 || biz === 4 || biz === 6) return { ok: true, pending: false };
    if (biz === 3) {
      // 异步发放：短暂等待后重试；用尽仍确认中则如实回报 pending
      if (attempt < 3) await new Promise((r) => setTimeout(r, 1500));
      continue;
    }
    throw new Error(`领取被拒（biz_code=${biz}）：${String(payload?.data?.biz_error?.message || payload?.data?.toast || "")}`);
  }
  return { ok: false, pending: true };
}

/**
 * 每日签到（活动实例路径）：已签回查短路 → 登记任务实例 → 领取（确认中重试）
 * → 回查权威状态。landing/checkin 旧接口已失效，不再使用。
 */
export async function doubaoWorkCheckin(cookie, meta = {}) {
  if (!cookie) return { ok: false, message: "缺少 Cookie" };
  try {
    const detail = await doubaoWorkCampaignDetail(cookie, meta);
    const signin = detail.tasks.find((t) => t.kind === "daily_signin");
    if (signin?.dailyCheckin?.checkedInToday) {
      const days = signin.dailyCheckin.continuousDays || 0;
      const reward = signin.dailyCheckin.rewardAmount ? `${signin.dailyCheckin.rewardAmount} 积分` : "";
      return { ok: true, reward, message: `官方确认今日已签到${days ? `（连续 ${days} 天）` : ""}` };
    }
    if (!signin) return { ok: false, message: "当前无签到活动（活动详情无 daily_signin 任务）" };

    const taskId = await doubaoWorkStartTask(cookie, meta, CAMPAIGN_ITEM_DAILY_SIGNIN);
    const claim = await claimReward(cookie, meta, taskId, CAMPAIGN_ITEM_DAILY_SIGNIN);

    // 以活动详情回填权威状态（是否真签到成功以上游 daily_checkin 为准）
    const after = await doubaoWorkCampaignDetail(cookie, meta);
    const st = after.tasks.find((t) => t.kind === "daily_signin")?.dailyCheckin;
    if (st?.checkedInToday) {
      const days = st.continuousDays || 0;
      return { ok: true, reward: st.rewardAmount ? `${st.rewardAmount} 积分` : "", message: `签到成功${st.rewardAmount ? `，获得 ${st.rewardAmount} 积分` : ""}${days ? `（连续 ${days} 天）` : ""}` };
    }
    if (claim.pending) {
      return { ok: true, reward: "", message: "签到已受理，奖励异步确认中（稍后重跑本任务回查到账）" };
    }
    return { ok: false, message: "签到已提交，但上游状态未更新（稍后回查）" };
  } catch (err) {
    const msg = String(err?.message || err);
    if (/710010702|Cookie 已失效/.test(msg)) {
      return { ok: true, reward: "", message: `签到未放行（${msg.includes("710010702") ? "710010702" : "凭据"}）：请在豆包官方客户端/App 完成今日签到，之后本任务回查会确认到账` };
    }
    if (/Cookie/.test(msg)) return { ok: false, message: msg };
    logInfo("doubao-work", `签到异常：${msg.slice(0, 200)}`);
    return { ok: false, message: `签到失败：${msg.slice(0, 160)}` };
  }
}

/**
 * 任务专用聊天体（agent_mode=4 WorkTask 模式，任务直接执行不需要「继续」确认）。
 *
 * ★ 与普通聊天体（buildDoubaoWorkBody agent_mode=1）的关键差异（Doubao2API 实测口径）：
 *   - agent_mode=4 + conversation_mode=2：WorkTask 模式，agent 直接执行技能
 *   - action_bar_skill_id：按 campaign_type 映射（GenExcel→代码解释器等）
 *   - 工作模式下 model_config / aggregate_params **不带 reasoning_effort 与 mode_id**
 *     （带了判 710020202）；model_item_key 三处一致
 *   - answer_with_suggest=false、need_deep_think=10001
 */
function buildDoubaoWorkTaskBody({ prompt, skillId = 0, modelKey = "" }) {
  const taskParam = {
    runtime_type: 2, sandbox_auth_type: 1, device_name: "Windows",
    folder_name: "", local_app_id: LOCAL_APP_ID, local_device_id: "", workspace: "",
  };
  const generalTaskParam = {
    action: 0, thread_local_message_id: [uuid()],
    client_option: { enable_sandbox: false, os: "Linux", shared_folder_path: [], workspace: "", sandbox_auth_type: 1 },
    runtime_type: 2, agent_task_param: taskParam, server_do_compare: true,
  };
  return {
    client_meta: {
      /**
       * ★ 2026-11-23：同步改成 `local_[a-f0-9]{32}`。
       *   这里是工作模式**任务链**（agent_mode=4 的技能任务）的 body，
       *   原来用 `Math.random().toString(16).slice(2,18)` —— 长度不定、且可能更短，
       *   与聊天链路的格式对不上。同一个字段两种格式 = 上游按两套客户端处理。
       */
      local_conversation_id: `local_${randomHex(32)}`,
      conversation_id: "", bot_id: WORK_MODE.botId, last_section_id: "", last_message_index: null,
    },
    messages: [{
      local_message_id: uuid(),
      content_block: [{ block_type: 10000, block_id: uuid(), parent_id: "", meta_info: [], extra_info: {}, append_fields: [],
        content: { text_block: { text: prompt, icon_url: "", icon_url_dark: "", summary: "" }, pc_event_block: "" } }],
      message_status: 0,
    }],
    option: {
      send_message_scene: "", create_time_ms: Date.now(), collect_id: "", is_audio: false,
      answer_with_suggest: false, agent_mode: 4, tts_switch: false, need_deep_think: 10001,
      click_clear_context: false, from_suggest: false, is_regen: false, is_replace: false,
      is_from_click_option: false, is_from_click_softlink: false, disable_sse_cache: false,
      select_text_action: "", is_select_text: false, resend_for_regen: false, scene_type: 0,
      unique_key: uuid(), start_seq: 0, need_create_conversation: true,
      conversation_init_option: { project_id: "", need_ack_conversation: true },
      conversation_init_ext: {
        agent_task_param: JSON.stringify(taskParam), ...(modelKey ? { model_item_key: modelKey } : {}), mode_id: WORK_MODE.modeId,
      },
      regen_query_id: [], edit_query_id: [], regen_instruction: "", no_replace_for_regen: false,
      message_from: 0, shared_app_name: "", shared_app_id: "",
      sse_recv_event_options: { support_chunk_delta: true }, support_lazy_fetch_stream: true,
      is_ai_playground: false, is_old_user: true, general_task_param: generalTaskParam,
      recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(Date.now() / 1000), append_sse_event_scene: 0 },
      message_storage_type: 0, related_deleted_message_ids: {}, connector_info_list: [],
      ...(modelKey ? { model_config: { model_item_key: modelKey } } : {}),
      aggregate_params: { mention_skill_list: "[]", mention_plugin_list: "[]", mention_ext: "[{}]", ...(modelKey ? { model_item_key: modelKey } : {}), agent_mode: "4" },
      ...(skillId > 0 ? { action_bar_skill_id: skillId } : {}),
      conversation_mode: 2,
    },
    user_context: [],
    ext: { general_task_param: JSON.stringify(generalTaskParam), use_deep_think: "10001", agent_mode: "4", sub_conv_firstmet_type: "1", collection_id: "", is_finish: "1", commerce_credit_config_enable: "0" },
  };
}

/**
 * 执行一次任务聊天（流式读到底），返回 { ok, text, error }。
 * 只关心任务流是否走完（end_type 到达 / 流关闭），正文仅用于日志摘要。
 */
/**
 * 执行一次任务聊天（流式读到底）+ **本地工具通道**（2026-11-15 关键补全）。
 *
 * ★ 为什么需要工具通道：工作模式生成文档/表格时，模型会发起 tool_local 工具调用
 *   （write_file 等），由客户端在本地执行并回报——没有执行端接招时模型「声称完成」
 *   而工作区里什么都没有，上游任务永远停在「进行中」（实测根因）。
 *
 * 协议（2951461586/Doubao2API workturn.go / tool_local.go 同构）：
 *   ① SSE 首帧 STREAM_MSG_NOTIFY 拿 agent_id + conversation_id
 *   ② sandbox_info_report {protocol_version, agent_id, info:{agent_workspace,
 *      project_directory, local_skill_paths:[], available:true}} —— 缺这些字段
 *      上游不下发工具调用（实测）
 *   ③ 轮询 fetch_agent_miss {agent_id, agent_type:"1"(必须字符串), limit:100,
 *      begin_seq(>0 才带)} → expired=会话结束
 *   ④ msg/ack → 本地执行 → upload_tool_call_result_v2 {sandbox_id, tool_result,
 *      device_id} → msg/complete
 * 流结束后留 4s 收尾窗再停轮询。
 */
// 任务聊天 UA/版本（客户端 manifest 真实版本 2.36.19；模型按版本放行文档等能力）
const TASK_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.7727.149 Safari/537.36 SamanthaDoubaoWork/2.36.19";
const TASK_PC_VERSION = "2.36.19";
const TASK_RUNTIME_VERSION = "3.45.7";

async function runTaskChat(cookie, meta, prompt, skillId, modelKey) {
  // ★ 异步任务模式:拿到 agent_id/conversation_id 即断流,任务在服务端继续执行
  //   (官方客户端同款;流保持只会白等——文档生成是分钟级长任务)
  const stopEarly = { v: false };
  const url0 = buildUpstreamUrl(CHAT_URL, { cookie, deviceId: meta?.deviceId, webId: meta?.webId });
  const u = new URL(url0);
  u.searchParams.set("pc_version", TASK_PC_VERSION);
  u.searchParams.set("doubao_pc_version", TASK_PC_VERSION);
  u.searchParams.set("runtime_version", TASK_RUNTIME_VERSION);
  const url = u.toString();
  const body = buildDoubaoWorkTaskBody({ prompt, skillId, modelKey });
  const res = await directFetch(url, {
    method: "POST",
    headers: webHeaders(cookie, { "Content-Type": "application/json", Accept: "text/event-stream", "User-Agent": TASK_UA }),
    body: JSON.stringify(body),
    // 任务流可能长跑（生成文档/表格），给足 8 分钟
    signal: AbortSignal.timeout(480_000),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    return { ok: false, text: "", error: `HTTP ${res.status}：${t.slice(0, 150)}` };
  }

  // ── 本地沙箱工作区（每回合独立临时目录）──
  const workspace = join(tmpdir(), `doubao-work-task-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  await mkdir(workspace, { recursive: true });
  const sandboxId = `sandbox-${Date.now().toString().replace("-", "")}${Math.random().toString(16).slice(2, 8)}`;
  // workspace 记入会话状态(透传模式轮询上报时引用)
  if (typeof session === "object" && session) session.workspace = workspace;

  // ── 工具通道辅助 ──
  const toolPost = (path, data) => directFetch(buildUpstreamUrl(`${WEB_BASE}${path}`, { cookie, deviceId: meta?.deviceId, webId: meta?.webId }), {
    method: "POST",
    headers: webHeaders(cookie, { "Content-Type": "application/json", Accept: "application/json" }),
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(20_000),
  }).then(async (r) => { const t = await r.text(); return safeJson(t); });

  /** 容错解析工具调用（tool_call.name / function.name / tool_name / name / tool）。 */
  const parseToolCall = (m) => {
    if (!m || typeof m !== "object") return null;
    const call = { msgId: String(m.msg_id || m.id || ""), callId: "", name: "", input: null };
    if (m.tool_call && typeof m.tool_call === "object") {
      call.name = String(m.tool_call.name || m.tool_call.tool_name || "");
      call.callId = String(m.tool_call.id || m.tool_call.call_id || m.tool_call.tool_call_id || "");
      const a = m.tool_call.arguments;
      call.input = a && typeof a === "object" ? a : (typeof a === "string" ? safeJson(a) : null);
    }
    if (m.function && typeof m.function === "object") {
      if (!call.name) call.name = String(m.function.name || "");
      if (call.input === null || call.input === undefined) call.input = typeof m.function.arguments === "string" ? safeJson(m.function.arguments) : m.function.arguments;
    }
    if (!call.name) call.name = String(m.tool_name || m.name || m.tool || "");
    if (!call.callId) call.callId = String(m.tool_call_id || m.call_id || "");
    if (call.input === null || call.input === undefined) {
      for (const k of ["tool_input", "input", "arguments", "params", "args"]) {
        if (m[k] !== undefined) { call.input = typeof m[k] === "string" ? safeJson(m[k]) : m[k]; break; }
      }
    }
    if (!call.input || typeof call.input !== "object") call.input = {};
    return call.name ? call : null;
  };

  const stopToolLoop = { v: false };
  const runToolLoop = async (agentId) => {
    // ② 沙箱可用性上报：缺 agent_workspace/project_directory/available 时上游不下发工具调用
    const report = await toolPost("/alice/office/tool_local/sandbox_info_report", {
      protocol_version: "v1.0.0",
      agent_id: agentId,
      info: { agent_workspace: workspace, project_directory: workspace, local_skill_paths: [], available: true },
    }).catch(() => null);
    if (!report || Number(report.code) !== 0) {
      if (process.env.DOUBAO_WORK_TASK_DEBUG) console.error('[task-debug] sandbox_report 失败', JSON.stringify(report).slice(0, 150));
      logWarn("doubao-work", `沙箱信息上报失败（任务可能无法产出文件）：${JSON.stringify(report).slice(0, 150)}`);
      return;
    }
    if (process.env.DOUBAO_WORK_TASK_DEBUG) console.error("[task-debug] sandbox_report OK, 开始轮询");
    let beginSeq = 0;
    const seen = new Set();
    let rounds = 0;
    const loopStart = Date.now();
    // 断流模式下任务在服务端执行数分钟,轮询保持活跃接住工具调用(10 分钟时间闸)
    while (!stopToolLoop.v && rounds < 200 && Date.now() - loopStart < 600_000) {
      const bodyReq = { agent_id: agentId, agent_type: "1", limit: 100 }; // agent_type 必须是字符串
      if (beginSeq > 0) bodyReq.begin_seq = beginSeq;
      const page = await toolPost("/alice/office/tool_local/msg/fetch_agent_miss", bodyReq).catch(() => null);
      if (!page || Number(page.code) !== 0) {
        if (process.env.DOUBAO_WORK_TASK_DEBUG) console.error("[task-debug] fetch 失败:", JSON.stringify(page).slice(0, 200));
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      const data = page?.data && typeof page.data === "object" ? page.data : {};
      if (data.expired === true) return; // 会话已结束
      const msgs = Array.isArray(data.msgs) ? data.msgs : [];
      if (process.env.DOUBAO_WORK_TASK_DEBUG) console.error('[task-debug] poll', JSON.stringify({expired: data.expired, msgs: msgs.length, beginSeq}));
      if (!msgs.length) { await new Promise((r) => setTimeout(r, 1200)); continue; }

      const ids = msgs.map((m) => String(m.msg_id || m.id || "")).filter(Boolean);
      if (ids.length) await toolPost("/alice/office/tool_local/msg/ack", { msg_ids: ids }).catch(() => {});
      for (const m of msgs) {
        const seq = Number(m.seq ?? m.begin_seq ?? 0);
        if (seq > beginSeq) beginSeq = seq;
        if (m.msg_id && seen.has(m.msg_id)) continue;
        if (m.msg_id) seen.add(m.msg_id);
        const call = parseToolCall(m);
        if (!call) { if (m.msg_id) await toolPost("/alice/office/tool_local/msg/complete", { msg_id: m.msg_id }).catch(() => {}); continue; }
        rounds++;
        if (rounds > 40) break;
        const result = await execSandboxTool(workspace, call.name, call.input);
        const toolPayload = {
          ok: result.ok !== false,
          tool_name: call.name,
          tool_call_id: call.callId || call.msgId,
          result,
          ...(result.error ? { error: result.error } : {}),
        };
        // v2 优先，失败回退 v1（字段一致仅路径不同）
        const up = await toolPost("/alice/office/tool_local/upload_tool_call_result_v2", { sandbox_id: sandboxId, tool_result: toolPayload, device_id: meta?.deviceId || "" }).catch(() => null);
        if (!up || Number(up.code) !== 0) {
          await toolPost("/alice/office/tool_local/upload_tool_call_result", { sandbox_id: sandboxId, tool_result: toolPayload, device_id: meta?.deviceId || "" }).catch(() => {});
        }
        if (m.msg_id) await toolPost("/alice/office/tool_local/msg/complete", { msg_id: m.msg_id }).catch(() => {});
        if (process.env.DOUBAO_WORK_TASK_DEBUG) console.error('[task-debug] tool', JSON.stringify({name: call.name, input: JSON.stringify(call.input).slice(0, 100), result: JSON.stringify(result).slice(0, 150)}));
        logInfo("doubao-work", `任务工具执行: ${call.name} → ${result.ok !== false ? "ok" : "err"}`);
      }
    }
  };

  // ── 主线程：读 SSE（正文/agent_id/结束），结束后留 4s 收尾窗 ──
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "", text = "", endType = 0, lastError = "";
  let agentId = "", convId = "";
  const takeText = (block) => {
    if (!agentId) {
      // agent_id 在帧 JSON 的任意位置（meta/顶层/ext 都出现过），原文正则兜底抓取
      const m = block.match(/"agent_id":"?(\w+)/);
      if (m) {
        agentId = m[1];
        if (process.env.DOUBAO_WORK_TASK_DEBUG) console.error("[task-debug] agent_id(正则) =", agentId.slice(0, 14));
        runToolLoop(agentId).catch((e) => logWarn("doubao-work", `工具轮询异常：${String(e?.message || e).slice(0, 150)}`));
      }
    }
    if (!convId) {
      const cm = block.match(/"conversation_id":\s*"?(\d{10,})"?/);
      if (cm) { convId = cm[1]; if (process.env.DOUBAO_WORK_TASK_DEBUG) console.error("[task-debug] conv_id =", convId); }
    }
    // ② 两者都到手 → 断流(任务在服务端继续执行),工具轮询继续收尾
    if (agentId && convId && !stopEarly.v) {
      stopEarly.v = true;
      (async () => {
        await new Promise((r) => setTimeout(r, 3000));
        try { await reader.cancel(); } catch { /* */ }
      })();
    }
    for (const line of block.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === "{}") continue;
      let j; try { j = JSON.parse(raw); } catch { continue; }
      if (Number(j?.code) !== 0 && Number.isFinite(Number(j?.code)) && Number(j?.code) > 0) lastError = `${j.code}: ${String(j?.message || j?.msg || "")}`;
      // agent_id：STREAM_MSG_NOTIFY 首帧（meta 或顶层）
      if (!agentId) {
        const cand = j?.meta?.agent_id || j?.agent_id || j?.meta?.agentID;
        if (cand) {
          agentId = String(cand);
          // agent_id 就绪 → 启动工具轮询（与流读取并行）
          if (process.env.DOUBAO_WORK_TASK_DEBUG) console.error('[task-debug] agent_id 抓到', agentId.slice(0, 12));
          runToolLoop(agentId).catch((e) => { if (process.env.DOUBAO_WORK_TASK_DEBUG) console.error("[task-debug] 工具轮询异常:", String(e?.stack || e?.message || e).slice(0, 300)); logWarn("doubao-work", `工具轮询异常：${String(e?.message || e).slice(0, 150)}`); });
        }
      }
      const blocks = [];
      for (const patch of j?.patch_op || []) {
        const b = patch?.patch_value?.content_block;
        if (Array.isArray(b)) blocks.push(...b);
      }
      const direct = j?.content?.content_block;
      if (Array.isArray(direct)) blocks.push(...direct);
      for (const b of blocks) {
        if (b?.block_type === 10000 && typeof b?.content?.text_block?.text === "string") text += b.content.text_block.text;
      }
      if (typeof j?.text === "string" && j?._event === "CHUNK_DELTA") text += j.text;
      if (j?._event === "SSE_REPLY_END" || j?.end_type !== undefined) endType = Number(j?.end_type ?? endType);
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let p;
    while ((p = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, p); buf = buf.slice(p + 2);
      takeText(block);
    }
  }
  takeText(buf);
  // 收尾窗：流自然结束时留 4s 让工具通道收最后一轮;
  // 断流模式(stopEarly)下任务还在服务端执行,轮询由自身时间闸结束,这里不停。
  if (!stopEarly.v) {
    await new Promise((r) => setTimeout(r, 4000));
    stopToolLoop.v = true;
  }
  if (lastError) return { ok: false, text, error: lastError, convId };
  return { ok: true, text, error: "", endType, convId };
}

/** 任务筛选：跳过已领、签到/工作领域（无推荐 prompt 或需人工）、里程碑。 */
function shouldAutoRunTask(t) {
  if (t.status === TASK_STATUS_REWARDED) return false;
  if (["daily_signin", "select_work_fields"].includes(t.code)) return false;
  if (t.kind === "points_milestone" || t.milestoneAt > 0) return false;
  return true;
}

/** 轮询任务状态到 completed/rewarded（默认 3 分钟）。 */
async function waitTaskDone(cookie, meta, code, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const detail = await doubaoWorkCampaignDetail(cookie, meta);
      const t = detail.tasks.find((x) => x.code === code);
      if (t && (t.status === TASK_STATUS_COMPLETED || t.status === TASK_STATUS_REWARDED)) return true;
    } catch { /* 回查失败继续轮询 */ }
    await new Promise((r) => setTimeout(r, 5000));
  }
  return false;
}

/** 会话操作（clear / archive，对齐客户端与 Doubao2API ConversationAction）。 */
async function doubaoWorkConversationAction(cookie, meta, action, conversationId) {
  if (!conversationId) return;
  const pathMap = { clear: "/alice/conversation/clear", archive: "/alice/conversation/archive", pin: "/alice/conversation/pin", unpin: "/alice/conversation/unpin", update: "/alice/conversation/update" };
  const path = pathMap[action];
  if (!path) throw new Error("不支持的会话操作: " + action);
  const url = buildUpstreamUrl(path, { cookie, deviceId: meta?.deviceId, webId: meta?.webId });
  const body = { conversation_id: conversationId };
  if (action === "update") body.name = meta?.name || "";
  const res = await directFetch(url, {
    method: "POST",
    headers: webHeaders(cookie, { "Content-Type": "application/json", Accept: "application/json" }),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const payload = safeJson(await res.text());
  if (Number(payload?.code) !== 0) throw new Error(`会话操作被拒 (code=${payload?.code}): ${String(payload?.msg || "")}`);
}

/**
 * 每日任务自动执行：登记→真实跑推荐 prompt（对应技能）→等完成→领取。
 * 只执行任务自身允许的推荐提示词，不伪造完成行为；每个任务结果如实回报。
 */
export async function doubaoWorkAutoTasks(cookie, meta = {}, { maxTasks = 3 } = {}) {
  if (!cookie) return { ok: false, message: "缺少 Cookie", tasks: [] };
  // device_id 兜底（同 callDoubaoWorkChat）
  if (!meta?.deviceId && !meta?.webId) {
    try { const ctx = await webDeviceContext(cookie, meta); meta = { ...meta, deviceId: ctx.webId, webId: ctx.webId }; } catch { /* */ }
  }
  const results = [];
  try {
    const detail = await doubaoWorkCampaignDetail(cookie, meta);
    const runnable = detail.tasks.filter(shouldAutoRunTask).slice(0, Math.max(1, Math.min(10, maxTasks)));
    for (const t of runnable) {
      const result = { code: t.code, title: t.title, status: "", reward: t.rewards[0]?.amount || 0, reason: "", convId: "" };
      let run = null;
      try {
        if (t.status === TASK_STATUS_COMPLETED) {
          const claim = await claimReward(cookie, meta, t.instanceTaskId, t.code);
          result.status = claim.pending ? "pending" : "claimed";
        } else {
          const prompt = pickRecommendPrompt(t);
          if (!prompt) {
            result.status = "skipped";
            result.reason = "任务没有可自动执行的推荐提示词";
          } else {
            const taskId = await doubaoWorkStartTask(cookie, meta, t.code).catch(() => "");
            const skill = campaignSkillId(t.type);
            const modelKey = ""; // ★ 不指定模型:上游默认的工作 agent 模型才会发起工具调用(轻量 flash 只输出文本,实测工具通道零调用)
            run = await doubaoAgentTurn({ cookie, meta, prompt, skillId: skill, modelKey, session: null });
            if (!run.ok) {
              result.status = "failed";
              result.reason = run.error || "任务流执行失败";
            } else {
              const done = await waitTaskDone(cookie, meta, t.code, 600_000);
              if (done) {
                const claim = await claimReward(cookie, meta, taskId || t.instanceTaskId, t.code);
                result.status = claim.pending ? "pending" : "claimed";
              } else {
                result.status = "not_completed";
                result.reason = "上游 10 分钟内未把任务标记完成（可能仍在异步执行）";
              }
            }
          }
        }
      } catch (err) {
        result.status = "failed";
        result.reason = String(err?.message || err).slice(0, 160);
      }
      // 会话清理(clear 清空消息 + archive 归档):自动任务不留在会话列表(用户要求)
      if (run?.convId) {
        // 自动任务的会话不留列表：清空消息 + 归档（用户要求：任务太多自动删）
        for (const action of ["clear", "archive"]) {
          await doubaoWorkConversationAction(cookie, meta, action, run.convId).catch(() => {});
        }
      }
      if (process.env.DOUBAO_WORK_TASK_DEBUG && run?.text) console.error("[task-debug] 模型回复:", JSON.stringify(run.text.slice(0, 150)));
      results.push(result);
      logInfo("doubao-work", `每日任务 ${t.code}: ${result.status}${result.reason ? " — " + result.reason : ""}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    const claimed = results.filter((r) => r.status === "claimed").length;
    return {
      ok: true,
      message: results.length
        ? `任务执行完成：${claimed}/${results.length} 个领取成功${results.some((r) => r.status === "pending") ? "（含异步确认中）" : ""}`
        : "当前没有可自动执行的任务（其余为签到/工作领域/里程碑）",
      tasks: results,
    };
  } catch (err) {
    return { ok: false, message: `每日任务失败：${String(err?.message || err).slice(0, 160)}`, tasks: results };
  }
}

// ════════════════════════════════════════════════════════════
// 对外：豆包 agent 透传模式（标准 OpenAI tool_calls 循环）
//
// 触发：入站 metadata.doubao_agent='1'。与 CatPaw 适配同构的骨架：
//   start 轮（任务 prompt，agent_mode=4 + 技能）→ SSE 转发正文/思考 →
//   并行 fetch_agent_miss 轮询抓 agent 工具调用 → 记录+ack（**不本地执行**）→
//   流结束/熔断后以 finish_reason=tool_calls 交付 → 调用方执行 → 以
//   role=tool 消息 + 同 metadata 回传 → resume 轮（结果 upload_v2 回上游 →
//   续聊消息推进）→ 循环直至 finish_reason=stop（会话清理）。
//
// 状态机（agentSessions，进程内）：convId → { agentId, sandboxId, beginSeq,
//   seen:Set, toolMap:Map(msgId→{callId,name,input}), updatedAt }
// ════════════════════════════════════════════════════════════

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const agentSessions = new Map(); // convId → 会话状态
const AGENT_SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 对齐上游 STREAM_TIMEOUT_CONTROL 6h

function rememberAgentSession(convId, patch) {
  if (!convId) return null;
  const prev = agentSessions.get(convId) || { convId, beginSeq: 0, seen: new Set(), toolMap: new Map(), updatedAt: 0 };
  const next = { ...prev, ...patch, convId, updatedAt: Date.now() };
  agentSessions.set(convId, next);
  if (agentSessions.size > 200) {
    const now = Date.now();
    for (const [k, v] of agentSessions) if (now - v.updatedAt > AGENT_SESSION_TTL_MS) agentSessions.delete(k);
  }
  return next;
}

function getAgentSession(convId) {
  const hit = agentSessions.get(convId);
  if (!hit) return null;
  if (Date.now() - hit.updatedAt > AGENT_SESSION_TTL_MS) { agentSessions.delete(convId); return null; }
  return hit;
}

/** 工具通道轮询的一次抓取：返回 { expired, calls: [{msgId, callId, name, input}] }。 */
async function agentPollTools(cookie, meta, session) {
  const bodyReq = { agent_id: session.agentId, agent_type: "1", limit: 100 }; // agent_type 必须字符串
  if (session.beginSeq > 0) bodyReq.begin_seq = session.beginSeq;
  const url = buildUpstreamUrl(EVENT_REPORT_URL.replace("/alice/ug/event/report", "/alice/office/tool_local/msg/fetch_agent_miss"), { cookie, deviceId: meta?.deviceId, webId: meta?.webId });
  const res = await directFetch(url, {
    method: "POST",
    headers: webHeaders(cookie, { "Content-Type": "application/json", Accept: "application/json" }),
    body: JSON.stringify(bodyReq),
    signal: AbortSignal.timeout(20_000),
  });
  const payload = safeJson(await res.text());
  if (Number(payload?.code) !== 0) return { expired: false, calls: [], error: String(payload?.message || payload?.msg || ("HTTP " + res.status)).slice(0, 120) };
  const data = payload?.data && typeof payload.data === "object" ? payload.data : {};
  if (data.expired === true) return { expired: true, calls: [] };
  const calls = [];
  const ackIds = [];
  for (const m of Array.isArray(data.msgs) ? data.msgs : []) {
    const msgId = String(m.msg_id || m.id || "");
    if (m.seq ?? m.begin_seq) { const seq = Number(m.seq ?? m.begin_seq); if (seq > session.beginSeq) session.beginSeq = seq; }
    if (msgId) ackIds.push(msgId);
    if (session.seen.has(msgId)) continue;
    if (msgId) session.seen.add(msgId);
    const call = parseAgentToolCall(m);
    if (call) {
      calls.push({ msgId, ...call });
      session.toolMap.set(msgId, { callId: call.callId, name: call.name, input: call.input });
    }
  }
  if (ackIds.length) {
    await toolChannelPost(cookie, meta, "/alice/office/tool_local/msg/ack", { msg_ids: ackIds }).catch(() => {});
  }
  return { expired: false, calls };
}

/** 工具通道 POST（独立于 toolPost，供透传段使用）。 */
async function toolChannelPost(cookie, meta, path, data) {
  const url = buildUpstreamUrl(`${WEB_BASE}${path}`, { cookie, deviceId: meta?.deviceId, webId: meta?.webId });
  const res = await directFetch(url, {
    method: "POST",
    headers: webHeaders(cookie, { "Content-Type": "application/json", Accept: "application/json" }),
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(20_000),
  });
  return safeJson(await res.text());
}

/**
 * 删除临时会话（`/im/conversation/batch_del_user_conv`）。
 *
 * ★ 2026-11-23 新增。参考实现（magpie-doubao-work-auth lease.mjs）的核心设计：
 *   每个请求建一个**临时会话**，结束即删并落盘补做，保证进程被杀后不留孤儿。
 *   我们此前从不清理 —— 每次对话都在账号下留一个空会话。这不直接导致
 *   `end_type` 异常，但会持续累积风控分（异常会话数量是典型的风控输入）。
 *
 * ── 为什么先只做「按已知 conversation_id 直删」，不抄那套 lease 文件机制
 *   lease 那套的价值在于「进程被杀后下次启动补删」，需要落盘 + pid 存活性判定，
 *   在无真实账号可验证的现阶段引入它，等于把一个未验证的子系统塞进主链路。
 *   这里先做确定性的部分：拿到 conversation_id 就在请求结束时删掉它。
 *   若之后确认孤儿会话确实是风控输入，再上 lease。
 *
 * ── conversation_type: 3
 *   3 = 临时会话。不带这个字段会按普通会话处理，可能删到用户自己在网页上建的。
 *   另外必须校验上游确实返回了 `result[id] === true`，否则等于「以为删了其实没删」。
 */
async function deleteTemporaryConversation(cookie, meta, conversationId) {
  const id = String(conversationId || "").trim();
  // conversation_id 必须是正整数串（参考实现同款校验），否则宁可不删
  if (!/^[1-9]\d*$/.test(id)) return false;
  try {
    const payload = await toolChannelPost(cookie, meta, "/im/conversation/batch_del_user_conv", {
      cmd: 4171,
      sequence_id: uuid(),
      channel: 2,
      version: "1",
      uplink_body: {
        batch_delete_user_conversation_uplink_body: {
          conversation_id: [id],
          delete_all: false,
          conversation_type: 3,
        },
      },
    });
    /**
     * 结果路径（审查 P1 修正）：response 的形状是
     *   { status_code, downlink_body: { batch_delete_user_conversation_downlink_body: { result: { "<id>": true } } } }
     * ★ 我原来直接读 `downlink_body.result` —— 少了一层
     *   `batch_delete_user_conversation_downlink_body`，result 恒 undefined，
     *   deleted 恒 false，于是每次请求结束都打一条「清理未确认」的假告警
     *   （而删除其实可能已经成功）。`result?.deleted?.[id]` 更是参考实现里
     *   不存在的编造分支，一并删掉。
     */
    const body = payload?.downlink_body || {};
    const down = body.batch_delete_user_conversation_downlink_body || body;
    const okCode = Number(payload?.status_code) === 0;
    const deleted = okCode && down?.result?.[id] === true;
    if (!deleted) {
      logWarn("doubao-work", `临时会话清理未确认（${id}）：${JSON.stringify(payload).slice(0, 160)}`);
    }
    return deleted;
  } catch (err) {
    logWarn("doubao-work", `临时会话清理失败（${id}）：${err?.message || err}`);
    return false;
  }
}

/** 工具结果回传：upload_tool_call_result_v2（失败回退 v1）+ msg/complete。 */
async function agentUploadResult(cookie, meta, session, msgId, payload) {
  const upBody = { sandbox_id: session.sandboxId || "sandbox-passthrough", tool_result: payload, device_id: meta?.deviceId || "" };
  await toolChannelPost(cookie, meta, "/alice/office/tool_local/upload_tool_call_result_v2", upBody).catch(async () => {
    await toolChannelPost(cookie, meta, "/alice/office/tool_local/upload_tool_call_result", upBody).catch(() => {});
  });
  if (msgId) await toolChannelPost(cookie, meta, "/alice/office/tool_local/msg/complete", { msg_id: msgId }).catch(() => {});
}

/** 解析 agent 消息里的工具调用（对齐 doubao2api tool_call.go 的容错字段序）。 */
function parseAgentToolCall(m) {
  if (!m || typeof m !== "object") return null;
  const call = { msgId: String(m.msg_id || m.id || ""), callId: "", name: "", input: {} };
  if (m.tool_call && typeof m.tool_call === "object") {
    call.name = String(m.tool_call.name || m.tool_call.tool_name || "");
    call.callId = String(m.tool_call.id || m.tool_call.call_id || m.tool_call.tool_call_id || "");
    const a = m.tool_call.arguments;
    call.input = a && typeof a === "object" ? a : (typeof a === "string" ? safeJson(a) || {} : {});
  }
  if (m.function && typeof m.function === "object") {
    if (!call.name) call.name = String(m.function.name || "");
    if (!Object.keys(call.input).length) call.input = typeof m.function.arguments === "string" ? safeJson(m.function.arguments) || {} : m.function.arguments || {};
  }
  if (!call.name) call.name = String(m.tool_name || m.name || m.tool || "");
  if (!call.callId) call.callId = String(m.tool_call_id || m.call_id || "");
  if (!Object.keys(call.input).length) {
    for (const k of ["tool_input", "input", "arguments", "params", "args"]) {
      if (m[k] !== undefined) { call.input = typeof m[k] === "string" ? safeJson(m[k]) || {} : m[k]; break; }
    }
  }
  return call.name ? { callId: call.callId, name: call.name, input: call.input } : null;
}

/**
 * 豆包 agent 透传主流程。
 * 返回 { text, reasoning, toolCalls: [{id, name, arguments}], convId, agentId, done }。
 * toolCalls 非空 = 本回合需要调用方执行后回传（role=tool 消息 + 同 metadata）。
 */
async function doubaoAgentTurn({ cookie, meta, prompt, skillId = 0, modelKey = "", session }) {
  const body = buildDoubaoWorkTaskBody({ prompt, skillId, modelKey });
  if (session?.convId) {
    body.client_meta.conversation_id = session.convId;
    body.client_meta.local_conversation_id = "";
    body.option.need_create_conversation = false;
    body.option.conversation_init_ext = undefined;
    body.ext.sub_conv_firstmet_type = "0";
  }
  const url0 = buildUpstreamUrl(CHAT_URL, { cookie, deviceId: meta?.deviceId || session?.deviceId, webId: meta?.webId || session?.webId });
  const u = new URL(url0);
  u.searchParams.set("pc_version", TASK_PC_VERSION);
  u.searchParams.set("doubao_pc_version", TASK_PC_VERSION);
  u.searchParams.set("runtime_version", TASK_RUNTIME_VERSION);
  const res = await directFetch(u.toString(), {
    method: "POST",
    headers: webHeaders(cookie, { "Content-Type": "application/json", Accept: "text/event-stream", "User-Agent": TASK_UA }),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(480_000),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}：${t.slice(0, 150)}`);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "", text = "", reasoning = "", endType = 0, lastError = "";
  let agentId = session?.agentId || "", convId = session?.convId || "";
  let sandboxReported = false;
  const toolCalls = [];
  let stopPoll = { v: false };
  let loopErr = "";

  // 工具轮询：抓调用记录+ack（不本地执行——透传给调用方）
  const runToolLoop = async (aid) => {
    const report = await toolChannelPost(cookie, meta, "/alice/office/tool_local/sandbox_info_report", {
      protocol_version: "v1.0.0",
      agent_id: aid,
      info: { agent_workspace: session.workspace || undefined, project_directory: session.workspace || undefined, local_skill_paths: [], available: true },
    }).catch(() => null);
    if (!report || Number(report.code) !== 0) {
      logWarn("doubao-work", `agent 透传：沙箱上报失败（${JSON.stringify(report).slice(0, 120)}）——上游不下发工具调用`);
      return;
    }
    const loopStart = Date.now();
    while (!stopPoll.v && Date.now() - loopStart < 600_000) {
      const page = await agentPollTools(cookie, meta, { ...session, agentId: aid, beginSeq: session?.beginSeq || 0 }).catch(() => null);
      if (!page) { await sleep(1500); continue; }
      if (page.expired) return;
      if (page.error) { if (process.env.DOUBAO_WORK_TASK_DEBUG) console.error("[agent-debug] poll error:", page.error); await sleep(1500); continue; }
      for (const c of page.calls) {
        if (session) rememberAgentSession(convId || session.convId, { beginSeq: session.beginSeq, seen: session.seen, toolMap: session.toolMap, agentId: aid });
        toolCalls.push({ id: c.callId || `call_${c.msgId}`, name: c.name, arguments: JSON.stringify(c.input || {}), msgId: c.msgId });
        if (process.env.DOUBAO_WORK_TASK_DEBUG) console.error("[agent-debug] tool_call 抓到:", c.name, JSON.stringify(c.input).slice(0, 120));
      }
      if (page.calls.length) break; // 抓到即返回（交付给调用方）
      await sleep(1200);
    }
  };

  const takeText = (block) => {
    if (!agentId) {
      const m = block.match(/"agent_id":"?(\w+)/);
      if (m) {
        agentId = m[1];
        if (!session) rememberAgentSession(convId, { agentId });
        if (process.env.DOUBAO_WORK_TASK_DEBUG) console.error("[agent-debug] agent_id =", agentId.slice(0, 14));
        session = session || rememberAgentSession(convId, { agentId });
        runToolLoop(agentId).catch((e) => logWarn("doubao-work", `agent 工具轮询异常：${String(e?.message || e).slice(0, 150)}`));
      }
    }
    if (!convId) {
      const cm = block.match(/"conversation_id":\s*"?(\d{10,})"?/);
      if (cm) { convId = cm[1]; if (session) session.convId = convId; }
    }
    for (const line of block.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === "{}") continue;
      let j; try { j = JSON.parse(raw); } catch { continue; }
      if (Number(j?.code) !== 0 && Number.isFinite(Number(j?.code)) && Number(j?.code) > 0) lastError = `${j.code}: ${String(j?.message || j?.msg || "")}`;
      const blocks = [];
      for (const patch of j?.patch_op || []) {
        const b = patch?.patch_value?.content_block;
        if (Array.isArray(b)) blocks.push(...b);
      }
      const direct = j?.content?.content_block;
      if (Array.isArray(direct)) blocks.push(...direct);
      for (const b of blocks) {
        if (b?.block_type === 10000 && typeof b?.content?.text_block?.text === "string") text += b.content.text_block.text;
        if (b?.block_type === 10040 && typeof b?.content?.text_block?.text === "string") reasoning += b.content.text_block.text;
      }
      if (typeof j?.text === "string" && j?._event === "CHUNK_DELTA") text += j.text;
      if (j?._event === "SSE_REPLY_END" || j?.end_type !== undefined) endType = Number(j?.end_type ?? endType);
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let p;
    while ((p = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, p); buf = buf.slice(p + 2);
      takeText(block);
    }
  }
  takeText(buf);
  stopPoll.v = true;
  if (session) rememberAgentSession(convId || session.convId, { agentId, convId, sandboxId, workspace });
  if (lastError && !text) throw new Error(lastError);
  return { text, reasoning, toolCalls, convId, agentId, endType, sandboxId, workspace };
}

/**
 * 豆包 agent 透传主入口：start / resume 双模式，产出 OpenAI 兼容 Response。
 * 返回 toolCalls 非空时 finish_reason=tool_calls（调用方执行后以 role=tool 回传续接）。
 */
async function doubaoAgentPassthrough({ cookie, body, meta, modelId }) {
  if (!meta?.deviceId && !meta?.webId && cookie) {
    try { const ctx = await webDeviceContext(cookie, meta); meta = { ...meta, deviceId: ctx.webId || meta?.deviceId, webId: ctx.webId || meta?.webId }; } catch { /* */ }
  }
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const explicitConvId = typeof body?.metadata?.conversation_id === "string" ? body.metadata.conversation_id.trim() : "";
  const session = explicitConvId ? getAgentSession(explicitConvId) : null;

  // ── 轮次判定（CatPaw 同构）：末尾是 tool 结果 → resume；否则 start ──
  const last = messages[messages.length - 1];
  const isResume = last?.role === "tool" && session;
  const skillId = Number(body?.metadata?.doubao_skill || 0) || 0;
  const modelKey = String(body?.metadata?.doubao_model || "") || "";

  let turn;
  if (isResume) {
    // 工具结果回传：upload_v2 + complete，然后发续聊消息推进 agent
    const sessionRef = session;
    const toolMsgs = messages.filter((m) => m?.role === "tool");
    for (const tm of toolMsgs) {
      const mapped = sessionRef.toolMap ? [...sessionRef.toolMap.entries()].find(([, v]) => v.callId === tm.tool_call_id) : null;
      const msgId = mapped ? mapped[0] : "";
      const meta2 = mapped ? mapped[1] : {};
      await agentUploadResult(cookie, meta, sessionRef, msgId, {
        ok: true,
        tool_name: meta2.name || "tool",
        tool_call_id: tm.tool_call_id || "",
        result: { content: typeof tm.content === "string" ? tm.content : JSON.stringify(tm.content ?? "") },
      });
    }
    const resumeText = toolMsgs.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""))).join("\n");
    turn = await doubaoAgentTurn({ cookie, meta, prompt: `工具执行结果：\n${resumeText}\n\n请基于以上工具结果继续完成任务。`, skillId, modelKey, session: sessionRef });
  } else {
    // start：取最后一条 user 消息作为任务 prompt。
    // ★ 默认注入「直接输出文本」引导：工作模式遇到文件/代码类请求会走云文件生成
    //   （等沙箱→API 面卡死/空响应）。调用方（Claude Code 等）要的是文本回复——
    //   metadata.doubao_allow_files='1' 可关闭引导（需要豆包云产物时）。
    const lastUser = [...messages].reverse().find((m) => m?.role === "user");
    let prompt = typeof lastUser?.content === "string" ? lastUser.content : textOfContent(lastUser?.content);
    if (!prompt) throw new Error("请求缺少 user 消息");
    const allowFiles = String(body?.metadata?.doubao_allow_files || "") === "1";
    if (!allowFiles) {
      prompt += "\n\n（输出方式要求：请把完整结果——包括全部代码/HTML/文档内容——直接写在回复正文中，不要创建文件、不要使用沙箱或云端产物，也不要只给文件链接。）";
    }
    turn = await doubaoAgentTurn({ cookie, meta, prompt, skillId, modelKey });
    rememberAgentSession(turn.convId, { agentId: turn.agentId, deviceId: meta?.deviceId, webId: meta?.webId });
  }

  const hasCalls = turn.toolCalls.length > 0;
  const finish = hasCalls ? "tool_calls" : "stop";
  const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const modelName = body?.model || modelId || "doubao-agent";

  // 会话清理：正常完成（无工具调用）时清空+归档（不留列表）
  if (!hasCalls && turn.convId) {
    for (const action of ["clear", "archive"]) {
      await doubaoWorkConversationAction(cookie, meta, action, turn.convId).catch(() => {});
    }
    agentSessions.delete(turn.convId);
  }

  // ── 组 OpenAI SSE（CatPaw 同款两段 delta tool_calls）──
  const encoder = new TextEncoder();
  const sseChunk = (delta, finishReason = null) => `data: ${JSON.stringify({
    id, object: "chat.completion.chunk", created, model: modelName,
    ...(turn.convId ? { conversation_id: turn.convId } : {}),
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sseChunk({ role: "assistant", content: "" })));
      if (turn.reasoning) controller.enqueue(encoder.encode(sseChunk({ reasoning_content: turn.reasoning })));
      if (turn.text) {
        for (let i = 0; i < turn.text.length; i += 24) {
          controller.enqueue(encoder.encode(sseChunk({ content: turn.text.slice(i, i + 24) })));
        }
      }
      turn.toolCalls.forEach((call, index) => {
        controller.enqueue(encoder.encode(sseChunk({ tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: "" } }] })));
        if (call.arguments) controller.enqueue(encoder.encode(sseChunk({ tool_calls: [{ index, function: { arguments: call.arguments } }] })));
      });
      controller.enqueue(encoder.encode(sseChunk({}, finish)));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === "string" ? c : c?.text || "")).join("\n");
  return "";
}

// ════════════════════════════════════════════════════════════
// 对外：Cookie 校验（导入时用）
// ════════════════════════════════════════════════════════════

/** 豆包登录态必须的 Cookie 键（缺任一都说明粘的不是完整 Cookie）。 */
const REQUIRED_COOKIE_KEYS = ["sessionid", "sid_tt"];

/** 解析 Cookie 串 → Map（只做解析，不做任何改写）。 */
export function parseCookiePairs(cookie) {
  const out = new Map();
  for (const part of String(cookie || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out.set(k, v);
  }
  return out;
}

/**
 * 校验并归一 Cookie。
 *
 * ★ 不做真实发网校验：豆包的额度接口对无效 Cookie 会返回 200 + 空 data，
 *   靠它判有效会大面积误判；真正的有效性在首次聊天/查额度时才暴露。
 *   所以采用「形状校验」：必须含 sessionid、sid_tt 两个键。
 *   （与 dumate 不同 —— 那边能拿到明确的 token/get 401。）
 */
export function normalizeDoubaoWorkCookie(rawCookie) {
  const cookie = String(rawCookie || "").trim();
  if (!cookie) throw new Error("Cookie 不能为空");
  const pairs = parseCookiePairs(cookie);
  const missing = REQUIRED_COOKIE_KEYS.filter((k) => !pairs.get(k));
  if (missing.length > 0) {
    throw new Error(
      `Cookie 缺少关键字段：${missing.join("、")}。请登录 www.doubao.com 后，从开发者工具 Network 面板任一请求的 Request Headers 复制完整 Cookie`,
    );
  }
  return cookie;
}

/** 由 Cookie 派生 stderr 里的账号指纹（不泄露 Cookie 本身）。 */
export function doubaoWorkFingerprint(cookie) {
  return shortHash(cookie);
}

// ════════════════════════════════════════════════════════════
// 扫码登录（Passport 三端点）
//
// ★★ 2026-11-14 按 doubao2api-hj/internal/qrlogin/qrlogin.go 重写。
//    那份实现是 2026-10-17 curl 直连 www.doubao.com 实测过的完整链路
//    （README 明确「扫码登录可用、不实现任何签名」）。重写前我们的 QR 段有 5 处
//    与实测实现不符，其中第 ①条足以让「App 确认」环节被拒（用户看到的
//    「服务繁忙，请重启客户端或重装后重试」）：
//
//    ① aid 用错面：登录面 aid = 497858，与桌面 chat 面 582478 **不是一套**，
//       串用只会拿到 error_code 22「非法应用」。我们此前 get/check 都发 582478。
//    ② 少了 CSRF：必须先 GET /passport/safe/csrf_token/?aid=497858 取
//       passport_csrf_token，后续两个端点都要带**请求头** x-tt-passport-csrf-token
//       （塞 query 不生效）。
//    ③ 缺 next：端点要求带 urlencoded 的回跳地址，且是 GET + 尾斜杠。
//    ④ Referer 应是 https://www.doubao.com/chat/login（我们发的是站点根）。
//    ⑤ cookie 收集方式完全不同（最关键，见 collectQrCookies）：confirmed 后
//       check_qrconnect 只给 redirect_url，sessionid 等鉴权 cookie 是在**跟随
//       redirect_url 的回跳链（1~6 跳 30x）上逐跳下发的 Set-Cookie 里**，
//       必须每跳带上已积累的 cookie 去请求下一跳。我们此前只在 confirmed 时收
//       check 响应自己的 Set-Cookie —— 大概率收不全，账号虽有凭据但不可用。
//
//    另外两点也已对齐：⑥ **必须带 x-tt-passport-aid-sign 签名头**（2026-11-14 下午
//    P0–P3 对照实验定案：无签名确认阶段恒 2156「服务繁忙」，三面无一幸免；
//    带签名 confirmed 收票验证通过 —— 算法见 doubao-aid-sign.js，官方抓包向量
//    逐位对拍 PASS。此前「全程无需签名」的结论只看了 SDK 的显式参数、漏了
//    request 拦截器，已推翻）；
//    ⑦ 每个扫码会话自己维护一份 cookie jar（csrf/ttwid 等前置 cookie 回跳链要带）。
//    ⑧ 过期判定除状态枚举外，还认 description 里的 expired / 过期。
//
//    端点（GET + 尾斜杠，参数见下）：
//      GET /passport/safe/csrf_token/?aid=<登录面 aid>
//      GET /passport/web/get_qrcode/?next=<urlencoded>&aid=<登录面 aid>   + CSRF 头
//      GET /passport/web/check_qrconnect/?next=<urlencoded>&token=..&aid=<登录面 aid> + CSRF 头
//
// ── 2026-11-14 第二轮：抓官方 Web 链路 + 逆向本机 D:\DoubaoWork 客户端，修「扫码还是不行」
//
//  ① **根因：上游二维码只活 60 秒**（本轮实测）。上一轮重写把上游的 60 秒丢了：
//     会话 TTL 按 10 分钟算、面板既无倒计时也无自动换码 —— 用户从看到码到掏出手机
//     扫往往超过 1 分钟，于是**必然**拿到 expired，用户看到的就是「登录不行」。
//     实测（rea-doubao-qr/probe/expiry-verify.mjs）：
//       get_qrcode 响应 data.expire_time = 请求时刻 + 60（以响应头 X-TT-TIMESTAMP 口径对齐）
//       轮询第 13 次（t+62s）起恒为 status="expired"，且持续轮询**不续期**。
//     现在：本地按 expire_time 提前 5 秒判到点 → 在**同一个服务端会话里自动换新码**
//     （最多 5 次，对齐官方客户端的过期重试上限），并把新的 qrUrl / expiresAt 透给弹层，
//     用户看到的是「二维码已自动换新，请重新扫码」而不是一次失败。
//
//  ② **登录面 aid 换成 1044603（豆包工作电脑版）**。实物实测 web_name：
//       1044603 → 豆包工作电脑版   ← 逆向 D:\DoubaoWork 得到的 DESKTOP_DOUBAO_WORK_APP_ID
//       497858  → 豆包 Web          ← 上一轮用的（能出码，但不是本渠道的身份面）
//       582478  → 豆包电脑版        ← 聊天面 LOCAL_APP_ID
//       482431  → 「该应用无权限」  ← 不能做出码 aid
//     证据：rea-doubao-qr/client/login-protocol.md（biz.pak@4790731）+ 本轮在线复核。
//     1044603 出码异常时自动回落 497858，两个口都留，便于上游调整身份面时快速切。
//
//  ③ 状态枚举按官方 SDK 对齐：new / scanned / confirmed / refused / expired / login
//     （官方 ttaccountsdk 4.4.6 与客户端 biz.pak 的枚举一致）。上一轮漏了 refused；
//     login 按成功态收票（官方客户端成功判据是 confirmed，login 是同一状态机里的终态，
//     实测少见，出现时收票并记一行日志，便于事后核对）。
//
//  ④ 签名口径（2026-11-14 第二轮修正、第三轮实测定案）：官方 Web/客户端的
//     x-tt-passport-aid-sign（HMAC 派生，rea-doubao-qr/sdk/aid-sign.mjs 与官方抓包
//     逐位对拍）是 **SDK request 拦截器自动附加**的 —— 出码/轮询 error_code=0
//     不代表确认环节放行，App 确认后 check_qrconnect 才暴露 2156。网关现已内置
//     签名（DOUBAO_QR_AID_SIGN=0 关闭），旧的 DOUBAO_QR_SIGN_CMD/a_bogus 口子
//     已删除（方向不对：a_bogus 是另一套体系，且本链路不校验）。
//     ★ 逆向发现客户端另有 Ticket-Guard（bdticket.dll 只出现在 DoubaoWork_update\，
//       当前运行版本不含）→ 上游一升级就可能开始要求该头，届时在这里补。
// ════════════════════════════════════════════════════════════

/**
 * 登录面 aid —— 默认 **497858（豆包 Web）**。
 * ★ 2026-11-14 第三轮改口：P0–P3 对照实验里 confirmed 成功的全链路样本（P3）
 *   用的是 497858；1044603（豆包工作电脑版）在无签名时代被怀疑过，但带签名后
 *   的全链路验证只覆盖了 497858。按「成功样本优先」原则切默认，1044603 保留
 *   为 DOUBAO_QR_AID 可选面（想用工作客户端身份面时再开）。
 * ★ 与聊天面 LOCAL_APP_ID（**同为 497858**）是同一套。
 *   2026-11-23 更正：聊天面此前用 582478（电脑客户端面），与登录面不一致；
 *   参考实现（magpie-doubao-work-auth）明确断言聊天面 aid 也必须是 497858，
 *   两处现已统一。面不匹配只会让上游把请求归到另一条产品线（症状是
 *   正常回包但 end_type 异常），不报「非法应用」。
 *   出码失败自动回落 QR_LOGIN_AID_FALLBACK。
 */
const QR_LOGIN_AID = String(process.env.DOUBAO_QR_AID || "497858").trim();
/** 出码回落面：豆包 Web 不可用时退到它。 */
const QR_LOGIN_AID_FALLBACK = String(process.env.DOUBAO_QR_AID_FALLBACK || "582478").trim();
/** 扫码链路的 Referer / Origin / 回跳目标（对齐实测实现）。 */
const QR_REFERER = `${WEB_BASE}/chat/login`;
const QR_NEXT = WEB_BASE;

/**
 * 端点地址。
 * ★ 默认 host 是 **www.doubao.com**（实测实现用的就是它，不是 accounts.doubao.com）；
 *   仍保留四个 env 覆盖口，便于抓包后替换（等价于参考实现的 config 驱动）：
 *     DOUBAO_QR_BASE_URL / DOUBAO_QR_CSRF_URL / DOUBAO_QR_GET_URL / DOUBAO_QR_CHECK_URL
 */
const QR_BASE_URL = String(process.env.DOUBAO_QR_BASE_URL || WEB_BASE).replace(/\/+$/, "");
const QR_CSRF_URL = process.env.DOUBAO_QR_CSRF_URL || `${QR_BASE_URL}/passport/safe/csrf_token/`;
const QR_GET_URL = process.env.DOUBAO_QR_GET_URL || `${QR_BASE_URL}/passport/web/get_qrcode/`;
const QR_CHECK_URL = process.env.DOUBAO_QR_CHECK_URL || `${QR_BASE_URL}/passport/web/check_qrconnect/`;

/** 回跳链最大跳数（实测 1~3 跳，6 跳足够且能防打转）。 */
const QR_MAX_HOPS = 6;

/**
 * 鉴权必需集 —— 与参考实现 doubao.go:108-114 对齐（2026-10-25 实测结论）：
 * 缺 d_ticket / s_v_web_id 的 8 名直接打真实 chat 端点 PASS，
 * 而这两个名在登录回跳链上根本不下发（s_v_web_id 是客户端自造的设备指纹、
 * d_ticket 是 SSO 支撑票），故降级为可选：收到就带上，缺了不判失败。
 *
 * ★ 2026-11-14 把 **ttwid 也从必需集降为可选**（重要，别再改回去）：
 *   ttwid 是字节的 Web **设备 id**，由 POST /ttwid/register/ 下发 ——
 *   实测官方 /client-login-modal 页面自己就是 check(1002 "check not pass")
 *   → register("register success") 两步拿到的，**它不随登录回跳链走**。
 *   留在必需集里的后果很严重：一次**已经成功**的扫码确认会因为「缺 ttwid」被判失败，
 *   用户看到「登录回跳后 Cookie 仍缺：ttwid」，结论就是「扫码了还是登录不了」。
 *   现在改成：尽力补（见 ensureQrTtwid），补不到也照常入库
 *   —— 后续聊天请求缺一个设备指纹而已，不该拿它否掉整次登录。
 */
const QR_REQUIRED_COOKIES = [
  "sessionid", "sessionid_ss", "sid_tt", "sid_guard", "uid_tt", "uid_tt_ss",
  "passport_csrf_token",
];
const QR_OPTIONAL_COOKIES = ["ttwid", "d_ticket", "s_v_web_id"];

/**
 * 扫码链路 UA：**官网浏览器形态**（纯 Chrome，不带 Samantha 客户端后缀）。
 * ★ 2026-11-14 改口：P0–P3 对照实验里 confirmed 成功的那条链路（verify/node-http-login.mjs
 *   P3）用的就是纯 Chrome/147.0.0.0 —— 官网页面发起的 passport 请求本来就是浏览器 UA，
 *   带客户端后缀反而是和成功样本不一致的地方。DOUBAO_QR_UA 可整串覆盖。
 */
const QR_CHROMIUM_VERSION = String(process.env.DOUBAO_QR_CHROMIUM_VERSION || "147.0.7727.149").trim();
const QR_UA = String(process.env.DOUBAO_QR_UA || "").trim()
  || `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 `
  + `(KHTML, like Gecko) Chrome/${QR_CHROMIUM_VERSION.split(".")[0]}.0.0.0 Safari/537.36`;

/**
 * 上游二维码有效期：**60 秒**（2026-11-14 实测）。
 *
 * ★ 这是「扫码登录不行」的根因，改动前务必读完这段：
 *   - get_qrcode 的 `data.expire_time` 是**绝对 epoch 秒**（= 请求时刻 + 60）；
 *   - 到期后 check_qrconnect 恒返回 status="expired"，**持续轮询不会续期**；
 *   - 官方客户端（biz.pak）在 expired 时最多**自动重取 5 次**，我们照做。
 * 60 秒是服务端给的，别按 10 分钟猜；上游改版时读 expire_time 自动跟随。
 */
const QR_EXPIRE_FALLBACK_MS = 60_000;
/** 本地提前量：留 5 秒余量 —— 扫到一半码失效是最恼人的失败方式。 */
const QR_EXPIRE_GUARD_MS = 5_000;
/** 过期后自动换新码的次数上限（对齐官方客户端的过期重试上限）。 */
const QR_MAX_REFRESHES = Number(process.env.DOUBAO_QR_MAX_REFRESHES || 5);
/** 单次 get_qrcode 超时（重码要快，别把一次换码拖成一次卡顿）。 */
const QR_ISSUE_TIMEOUT_MS = 15_000;

/**
 * 扫码会话有效期：一张码 60 秒 ×（1 + 最多 5 次换码）+ 余量 ≈ 7 分钟。
 * ★ 不能再按「与上游无关的 10 分钟」写：会话比二维码活得久没有意义，
 *   只会让面板在码早已过期后继续空转轮询（既无意义也招风控）。
 *   面板侧 login-poller 的 10 分钟 timeout 仍在上层兜底。
 */
const QR_SESSION_TTL_MS = (1 + QR_MAX_REFRESHES) * QR_EXPIRE_FALLBACK_MS + 30_000;

/**
 * flowId → 扫码会话。
 * 每个会话自带 cookie jar（Map：名 → 值）、CSRF 与**当前二维码的有效期**；
 * 前端只拿 flowId。只在内存、不落盘；token 不回给前端。
 *
 * 字段：
 *   cookies     会话 cookie jar（csrf / ttwid 等前置 cookie，回跳链必须带）
 *   csrf        passport_csrf_token（get/check 两个端点都要求请求头）
 *   aid         本次会话的登录面 aid（换码不换面）
 *   token       当前二维码 token（换码会更新）
 *   qrUrl       当前二维码（data:image/png;base64,…，换码会更新）
 *   expiresAt   当前二维码到期时刻（本地毫秒 epoch，由 expire_time 折算）
 *   refreshes   已自动换码次数（达 QR_MAX_REFRESHES 后不再换，直接判失败）
 *   lastStatus  上一次已知状态（上游偶发空响应时回退，避免 UI 跳回「等待扫码」）
 */
const qrSessions = new Map();

/**
 * 归一上游扫码状态。
 * ★ 枚举取值来自官方两侧（ttaccountsdk 4.4.6 与客户端 biz.pak 一致）：
 *   new / scanned / confirmed / refused / expired / login —— 上一轮漏了 refused 与 login。
 * 参考实现 mapQRStatus 兼容字符串与数字态（new/1/0 → waiting 等），逐条照搬。
 */
export function mapDoubaoQrStatus(raw) {
  switch (String(raw ?? "").trim().toLowerCase()) {
    case "new": case "1": case "0": case "waiting": return "waiting";
    case "scanning": case "scanned": case "2": case "5": return "scanned";
    // ★ confirmed 是官方客户端判成功的那一档；login 是同一状态机里的终态，
    //   实测少见（调用处会记一行日志），这里也按成功收票，避免白等一轮。
    case "confirmed": case "success": case "3": case "6": case "login": return "confirmed";
    case "expired": case "4": case "7": return "expired";
    // ★ refused（用户在自己手机上点了拒绝）也是终态：不能继续空转轮询。
    case "refused": case "refuse": case "rejected":
    case "canceled": case "cancelled": case "8": return "canceled";
    default: return "";
  }
}

/**
 * QR 链路请求头。
 * ★ csrf 非空时必须带 **头** `x-tt-passport-csrf-token`（实测：塞 query 不生效）。
 * ★ aidSign 非空时带 `x-tt-passport-aid-sign`（2026-11-14 实测：缺它确认阶段恒 2156）。
 * ★ sec-ch-ua / sec-fetch-* / agw-js-conv 按官网页面 P3 成功样本逐字保留
 *   （样本里 sec-ch-ua 版本号是 157 而 UA 是 147 —— 官网 SDK 原样，勿"修正"成一致）。
 */
function qrHeaders(csrf = "", aidSign = "") {
  const h = {
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9",
    "User-Agent": QR_UA,
    Referer: QR_REFERER,
    Origin: WEB_BASE,
    "sec-ch-ua": '"Not-A.Brand";v="99", "Google Chrome";v="157", "Chromium";v="157"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    "agw-js-conv": "str",
  };
  if (csrf) h["x-tt-passport-csrf-token"] = csrf;
  if (aidSign) h["x-tt-passport-aid-sign"] = aidSign;
  return h;
}

/**
 * 拼端点 URL。
 * ★ next 必须带（urlencoded 回跳地址，否则服务端按非法调用处置）；
 *   aid 用**会话自己的登录面**（默认 497858，见 QR_LOGIN_AID）；
 *   check_qrconnect 再多一个 token。实测实现的最小参数集就是这三个，别再加历史参数。
 */
function buildQrUrl(base, extra = {}, aid = QR_LOGIN_AID) {
  const u = new URL(base);
  u.searchParams.set("next", QR_NEXT);
  for (const [k, v] of Object.entries(extra)) if (v != null) u.searchParams.set(k, v);
  u.searchParams.set("aid", aid || QR_LOGIN_AID);
  return u.toString();
}

// ── 会话 cookie jar（⑦：每次会话自己维护，回跳链要带上已积累的 cookie）──

/** jar → Cookie 请求头值。 */
function jarToHeader(cookies) {
  const out = [];
  for (const [k, v] of cookies) if (v !== "") out.push(`${k}=${v}`);
  return out.join("; ");
}

/**
 * 把响应里的 Set-Cookie 合并进 jar。
 *
 * ★ Node fetch 的坑：`headers.get("set-cookie")` 会把多条用 ", " 连起来，而 Cookie
 *   值里也可能含逗号，盲目 split 会切错。优先用 undici 的 `getSetCookie()`
 *   （Node ≥ 19.7）；拿不到时退回单条 + 「, 后面紧跟 name=」的启发式切分并告警。
 */
function mergeSetCookiesInto(cookies, res) {
  let list = [];
  let fellBack = false;
  if (typeof res.headers.getSetCookie === "function") {
    list = res.headers.getSetCookie() || [];
  }
  if (list.length === 0) {
    const single = res.headers.get("set-cookie");
    if (single) { list = [single]; fellBack = true; }
  }
  if (fellBack) {
    const merged = String(list[0] || "");
    if (/,\s*[A-Za-z_][A-Za-z0-9_.-]*=/.test(merged)) {
      logWarn("doubao-work",
        "当前 Node 没有 headers.getSetCookie()，Set-Cookie 已按启发式切分；升级到 Node ≥ 19.7 可避免解析歧义");
      list = merged.split(/,\s*(?=[A-Za-z_][A-Za-z0-9_.-]*=)/);
    }
  }
  for (const line of list) {
    const kv = String(line).split(";")[0].trim();
    const idx = kv.indexOf("=");
    if (idx <= 0) continue;
    const name = kv.slice(0, idx).trim();
    const value = kv.slice(idx + 1).trim();
    if (name) cookies.set(name, value);
  }
}

/**
 * 带 jar 的 GET：发送已积累的全部 cookie，收下本跳的 Set-Cookie，**不自动跟随跳转**
 * （回跳链每一跳都可能下发鉴权 cookie，必须逐跳收）。
 *
 * @returns {{ status: number, text: string, location: string }}
 */
async function qrJarGet(cookies, url, { csrf = "", aidSign = "", timeoutMs = 20_000 } = {}) {
  const headers = qrHeaders(csrf, aidSign);
  const jar = jarToHeader(cookies);
  if (jar) headers.Cookie = jar;
  const res = await directFetch(url, {
    headers,
    redirect: "manual",          // ★ 不自动跟随：逐跳收 Set-Cookie 是本链路的关键
    signal: AbortSignal.timeout(timeoutMs),
  });
  mergeSetCookiesInto(cookies, res);
  // msToken：官网页面从响应头 X-Ms-Token 回收进 cookie（P3 成功样本链路自带这一步）。
  //   它不随 Set-Cookie 下发，必须单独收；缺了会少一个风控支撑 cookie（P2 差分项）。
  const msToken = res.headers.get("x-ms-token");
  if (msToken) cookies.set("msToken", msToken);
  const text = await res.text();
  // ★ X-TT-TIMESTAMP 是**服务端时钟**（秒.毫秒）。上游的 expire_time 也是服务端口径，
  //   两者相减才是这张码真正还剩多少秒；本机时间不准时靠它纠偏。
  const tsRaw = Number(res.headers.get("x-tt-timestamp"));
  const serverNowMs = Number.isFinite(tsRaw) && tsRaw > 0 ? Math.round(tsRaw * 1000) : 0;
  return { status: res.status, text, location: res.headers.get("location") || "", serverNowMs };
}

/**
 * aid-sign 签名（2026-11-14 实测定案，覆盖旧「DOUBAO_QR_SIGN_CMD / a_bogus」口子）。
 *
 * ── 根因链（verify/ 目录的 P0–P3 对照实验，一天内两次推翻旧结论，记录在案）
 *   上午第一轮把「登录不行」归因为 60 秒有效期（已修，仍成立）；随后现场扫码发现
 *   确认阶段恒 `error_code=2156「服务繁忙」`，且**三种登录面（497858/582478/1044603）
 *   无一幸免**。逐层加料对照（node-http-login.mjs）钉死：
 *     P0 csrf+ttwid / P1 +伪造 s_v_web_id / P2 +浏览器头+msToken → 全部 2156 或 ec=7；
 *     P3 再补 `x-tt-passport-aid-sign` 头 → **confirmed，收票验证通过**。
 *   结论：官方 SDK（async_9695 的 request 拦截器 @129231）会自动给 passport 请求
 *   附加 `x-tt-passport-aid-sign` 头 + `ts` query —— 上午逆向时只看了 QR API 的
 *   显式参数，漏了拦截器层，才得出「全程无需签名」的错误结论（login-protocol.md
 *   §7.1 的「未要求签名」仅指显式参数，被这次实验推翻）。
 *
 * ── 本实现
 *   算法与 appKey 在 ./doubao-aid-sign.js（官方抓包向量逐位对拍 PASS）。默认开启；
 *   DOUBAO_QR_AID_SIGN=0 可关（排障逃生口，关了就会复现 2156）。
 *   纯本地 HMAC 计算，无外部命令、无网络开销。csft_token / get_qrcode /
 *   check_qrconnect **三个端点全签**（P3 成功样本三处都带）。
 */
const QR_AID_SIGN_ENABLED = String(process.env.DOUBAO_QR_AID_SIGN ?? "1").trim() !== "0";

/**
 * 生成带签名的端点 URL。
 * @returns {{ url: string, signHeader: string }} url 已追加 ts；signHeader 空串表示未签名
 */
function signedQrUrl(base, extra = {}, aid = QR_LOGIN_AID) {
  const raw = buildQrUrl(base, extra, aid);
  if (!QR_AID_SIGN_ENABLED) return { url: raw, signHeader: "" };
  const signed = signAid({ appKey: DOUBAO_APP_KEY, aid, path: new URL(raw).pathname });
  const u = new URL(raw);
  u.searchParams.set("ts", signed.ts);
  return { url: u.toString(), signHeader: signed.sign };
}

/**
 * 取（并缓存到会话 jar）passport CSRF。
 *
 * ★ 为什么必须做这一步：get_qrcode / check_qrconnect 都要求请求头
 *   `x-tt-passport-csrf-token`；没有它，「App 确认」环节会被拒。
 *   响应里拿不到 token 基本等于被风控拦了。
 * ★ csrf 也按**会话登录面**取（上游按 aid 下发策略）；会话里缓存过就直接复用，
 *   换码时不重复请求。
 */
async function ensureQrCsrf(sess) {
  const cached = sess.cookies.get("passport_csrf_token");
  if (cached) return cached;
  const { url, signHeader } = signedQrUrl(QR_CSRF_URL, {}, sess.aid || QR_LOGIN_AID);
  let res;
  try {
    res = await qrJarGet(sess.cookies, url, { aidSign: signHeader });
  } catch (err) {
    throw new Error(`获取 CSRF 失败：${err?.message || err}。扫码确认失败请改用 Cookie 导入`);
  }
  if (res.status < 200 || res.status >= 300) {
    logInfo("doubao-work", `扫码 csrf_token 上游 ${res.status}：${String(res.text || "").slice(0, 200)}`);
    throw new Error(`豆包 CSRF 接口返回 HTTP ${res.status}。扫码确认失败请改用 Cookie 导入`);
  }
  const payload = safeJson(res.text);
  const inner = payload?.data && typeof payload.data === "object" ? payload.data : {};
  const token = String(inner.passport_csrf_token || payload?.passport_csrf_token || "").trim();
  if (!token) {
    logInfo("doubao-work", `扫码 csrf_token 未取到：${String(res.text || "").slice(0, 200)}`);
    throw new Error("豆包未返回 CSRF（可能被风控拦截）。扫码确认失败请改用 Cookie 导入");
  }
  sess.cookies.set("passport_csrf_token", token);
  return token;
}

/**
 * 伪造 s_v_web_id（设备指纹 cookie）进会话 jar —— P0–P3 对照实验的必要项。
 *
 * ★ 2026-11-14 定案：确认阶段的 ec=2156「服务繁忙」是**缺设备指纹**层面的拒绝。
 *   对照证据（verify/node-http-login.mjs）：
 *     P0 csrf+ttwid（无 s_v_web_id、无签名）          → scanned 后恒 2156
 *     P1 +伪造 s_v_web_id（仍无签名）                 → scanned 后变 ec=7（层级变了）
 *     P3 +伪造 s_v_web_id + msToken + 浏览器头 + 签名 → confirmed 收票成功
 *   s_v_web_id 是**客户端自造格式** `verify_<8位小写>_<36位混合>`（总长 52），
 *   伪造即可被上游接受（P1/P3 用伪造值走通了风控分级）。真实值在登录回跳链上
 *   会由上游下发覆盖（mergeSetCookiesInto 按 Map.set 覆盖同名）。
 */
function fakeQrSvWebId() {
  const a = "abcdefghijklmnopqrstuvwxyz0123456789";
  const b = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const pick = (set, n) => Array.from({ length: n }, () => set[Math.floor(Math.random() * set.length)]).join("");
  return `verify_${pick(a, 8)}_${pick(b, 36)}`;
}

/**
 * 补一个 ttwid（字节 Web 设备 id）进会话 jar —— **尽力而为，失败不影响登录**。
 *
 * ★ 为什么需要它、为什么它不该进必需集，见 QR_REQUIRED_COOKIES 上的注释。
 *   这里只是顺手补上，让后续聊天/额度请求带得更像一个真浏览器。
 *
 * 请求形态照抄官方页面（实测抓包 rea-doubao-qr/web/ttwid-req.txt）：
 *   POST {base}/ttwid/register/
 *   Content-Type: application/x-www-form-urlencoded   ← 浏览器就是这么发的
 *   body = {"aid":497858,"service":"www.doubao.com","host":"","unionHost":"",
 *           "union":false,"needFid":false,"fid":""}
 *
 * ★ 坑（2026-11-14 实测）：body 必须是 **JSON 字符串**。
 *   照着 Content-Type 发 `aid=497858&service=...` 会拿
 *   `{"status_code":1001,"message":"parse params fail"}` 且**不下发 ttwid**；
 *   同一份 JSON 体配 application/json 头也能成功（两种都验过），这里保留浏览器的
 *   原始形态（form 头 + JSON 体），少一个与真实页面不一致的地方。
 * ★ aid 用**站点 aid 497858**：ttwid 是 www.doubao.com 这个站点的设备 id。
 *   2026-11-23：登录面默认值已改为 497858，两处现在是同一个面 ——
 *   此前「登录面 1044603 vs 站点 497858」的注释已过期。
 */
async function ensureQrTtwid(sess) {
  if (sess.cookies.get("ttwid")) return sess.cookies.get("ttwid");
  const body = JSON.stringify({
    aid: 497858,
    service: "www.doubao.com",
    host: "",
    unionHost: "",
    union: false,
    needFid: false,
    fid: "",
  });
  try {
    const res = await directFetch(`${QR_BASE_URL}/ttwid/register/`, {
      method: "POST",
      headers: { ...qrHeaders(sess.csrf || ""), "Content-Type": "application/x-www-form-urlencoded" },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(QR_ISSUE_TIMEOUT_MS),
    });
    mergeSetCookiesInto(sess.cookies, res);
    // 必须消费响应体，否则连接可能悬挂
    const text = await res.text();
    if (!sess.cookies.get("ttwid")) {
      logWarn("doubao-work", `ttwid 未下发（不影响扫码，只少一个设备指纹）：${String(text || "").slice(0, 160)}`);
    }
  } catch (err) {
    logWarn("doubao-work", `ttwid 注册失败（不影响扫码，只少一个设备指纹）：${err?.message || err}`);
  }
  return sess.cookies.get("ttwid") || "";
}

/** JSON.parse 容错（上游异常时返回 {}）。 */
function safeJson(text) {
  try {
    const v = text ? JSON.parse(text) : null;
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/**
 * confirmed 之后跟随 redirect_url **逐跳**收票，返回可写盘的 cookie 串。
 *
 * ★ 这是整条链路最关键的一步（也是我们此前最可能收不全票的地方）：
 *   check_qrconnect 只给 redirect_url，sessionid / sid_guard / uid_tt … 这些鉴权
 *   cookie 是在**回跳链（1~6 跳 30x）上逐跳下发**的 Set-Cookie 里；
 *   每一跳都必须带上已积累的 cookie（回跳链要求携带 csrf / ttwid 等前置 cookie
 *   才下发 sessionid）。只取 check 响应自己的 Set-Cookie 是不够的。
 *
 * 收完按必需集校验（缺一项即失败，让用户看到「缺什么」而不是拿到一个不可用的账号）。
 */
async function collectQrCookies(sess) {
  let url = sess.redirectUrl;
  if (!url) throw new Error("未收到 redirect_url，登录尚未确认");
  for (let hop = 0; hop < QR_MAX_HOPS; hop++) {
    let res;
    try {
      res = await qrJarGet(sess.cookies, url);
    } catch (err) {
      throw new Error(`跟随登录回跳失败：${err?.message || err}`);
    }
    // 诊断日志只记「跳数 / 状态 / 有无落点」——**cookie 值一律不进日志**
    logInfo("doubao-work", `扫码回跳第 ${hop + 1} 跳：status=${res.status} location=${res.location ? "有" : "无"}`);
    if (res.status < 300 || res.status > 399 || !res.location) break;
    try {
      url = new URL(res.location, url).toString();
    } catch {
      break;
    }
  }
  const missing = QR_REQUIRED_COOKIES.filter((k) => !sess.cookies.get(k));
  if (missing.length > 0) {
    throw new Error(
      `登录回跳后 Cookie 仍缺：${missing.join("、")}。请改用下方「粘贴 Cookie 导入」`,
    );
  }
  const parts = QR_REQUIRED_COOKIES.map((k) => `${k}=${sess.cookies.get(k)}`);
  for (const k of QR_OPTIONAL_COOKIES) {
    const v = sess.cookies.get(k);
    if (v) parts.push(`${k}=${v}`);
  }
  return parts.join("; ");
}

/**
 * 上游 qrcode 字段是**裸 base64 PNG**（不是 data URI）→ 补齐前缀。
 * 已经是 data: URI 或 http(s) 直链则原样返回（防御：上游换返回形态时不该让图裂）。
 */
function toPngDataUri(raw) {
  const v = String(raw || "").trim();
  if (!v) return "";
  if (v.startsWith("data:") || /^https?:\/\//i.test(v)) return v;
  return `data:image/png;base64,${v}`;
}

/**
 * 把上游的 `data.expire_time`（**绝对 epoch 秒**）折成本地到期时刻（毫秒 epoch）。
 *
 * ★ 必须按**服务端时钟**折算：本机时间偏差会让「还剩几秒」算歪，而这张码只有 60 秒，
 *   偏差几十秒就足以让用户白扫一次。服务端时间取响应头 X-TT-TIMESTAMP。
 *   头部缺失时退回 expire_time × 1000（本机钟口径）。
 * ★ 上游给的值异常（已过期 / 长得离谱）时回落到 60 秒口径 —— 宁可短不可长：
 *   码早就死了却还在轮询，只会让用户以为「扫了没反应」。
 */
function resolveQrExpiry(expireTimeSec, serverNowMs = 0) {
  const expSec = Number(expireTimeSec);
  if (!Number.isFinite(expSec) || expSec <= 0) return Date.now() + QR_EXPIRE_FALLBACK_MS;
  const ttlMs = serverNowMs > 0 ? expSec * 1000 - serverNowMs : expSec * 1000 - Date.now();
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > 10 * 60_000) return Date.now() + QR_EXPIRE_FALLBACK_MS;
  return Date.now() + ttlMs;
}

/**
 * 会话是否已到「该换码」的时刻。
 *
 * ★ 提前量只对「还没人扫」生效：一旦 status 已经 scanned，说明用户正在手机上点确认，
 *   这时换码会把那次确认**作废**，用户得重扫 —— 比多等两秒糟得多。
 *   所以 scanned 之后只在硬到点时换，并把过期判定交给上游（到点它会回 expired）。
 */
function qrExpired(sess) {
  if (!sess.expiresAt) return true;
  const guard = sess.lastStatus === "waiting" ? QR_EXPIRE_GUARD_MS : 0;
  return Date.now() >= sess.expiresAt - guard;
}

/**
 * 出（或重出）一张二维码：CSRF → get_qrcode → 把 token / 二维码 / **到期时刻**写回会话。
 *
 * ★ 这是本轮修「登录不行」的核心：
 *   - 上游一张码只活 60 秒（data.expire_time），所以**到期时刻必须存在会话上**；
 *     上一轮整条链路只有「会话 10 分钟」一个时间概念，码早死了还在轮询；
 *   - aid 用会话自己的登录面，主面出码失败自动回落备用面，两个面都失败才抛；
 *   - 每次出码都记一行日志（含 web_name 与剩余秒数），线上排「扫不了」时有据可查。
 *
 * @returns {{ token: string, qrUrl: string, expiresAt: number, expiresInMs: number, aid: string }}
 */
async function issueQr(sess, { reason = "init" } = {}) {
  sess.csrf = sess.csrf || await ensureQrCsrf(sess);
  // 设备指纹 s_v_web_id：jar 里没有就预置伪造值（2156 根因，见 fakeQrSvWebId 注释）。
  // 放在最前：csrf / get_qrcode / check 的每一跳都要带着它。
  if (!sess.cookies.get("s_v_web_id")) {
    sess.cookies.set("s_v_web_id", fakeQrSvWebId());
  }
  // 每个会话补一次 ttwid（尽力而为：失败只记日志，绝不阻断出码）。
  // 放在出码前，这样它先于登录回跳链进 jar，收票时能一起带上。
  if (!sess.ttwidTried) {
    sess.ttwidTried = true;
    await ensureQrTtwid(sess);
  }
  const aids = [sess.aid || QR_LOGIN_AID];
  if (QR_LOGIN_AID_FALLBACK && !aids.includes(QR_LOGIN_AID_FALLBACK)) aids.push(QR_LOGIN_AID_FALLBACK);

  let lastError = "";
  for (const aid of aids) {
    const { url, signHeader } = signedQrUrl(QR_GET_URL, {}, aid);
    let res;
    try {
      res = await qrJarGet(sess.cookies, url, { csrf: sess.csrf, aidSign: signHeader, timeoutMs: QR_ISSUE_TIMEOUT_MS });
    } catch (err) {
      lastError = `请求豆包二维码失败：${err?.message || err}`;
      logWarn("doubao-work", `扫码 get_qrcode 网络失败（aid=${aid}，${reason}）：${err?.message || err}`);
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      lastError = `豆包二维码接口返回 HTTP ${res.status}`;
      logInfo("doubao-work", `扫码 get_qrcode 上游 ${res.status}（aid=${aid}，${reason}）：${String(res.text || "").slice(0, 200)}`);
      continue;
    }
    const payload = safeJson(res.text);
    const data = payload?.data && typeof payload.data === "object" ? payload.data : {};
    const token = String(data.token || "").trim();
    const errCode = Number(data.error_code ?? payload?.error_code ?? 0);
    if (!token || (Number.isFinite(errCode) && errCode !== 0)) {
      const msg = String(data.description || payload?.message || "").trim();
      lastError = `上游拒绝生成二维码${msg ? `：${msg}` : ""}`;
      logInfo("doubao-work", `扫码 get_qrcode 被拒（aid=${aid}，${reason}）：${String(res.text || "").slice(0, 200)}`);
      continue;
    }

    sess.aid = aid;
    sess.token = token;
    sess.qrUrl = toPngDataUri(data.qrcode || data.base64_image || "");
    sess.expiresAt = resolveQrExpiry(data.expire_time, res.serverNowMs);
    sess.lastStatus = "waiting";
    sess.redirectUrl = "";
    sess.message = "";
    logInfo("doubao-work",
      `扫码出码成功（aid=${aid}，${reason}）：web_name=${JSON.stringify(String(data.web_name || ""))}，`
      + `有效期 ${Math.max(0, Math.round((sess.expiresAt - Date.now()) / 1000))} 秒`);
    return {
      token: sess.token,
      qrUrl: sess.qrUrl,
      expiresAt: sess.expiresAt,
      expiresInMs: Math.max(0, sess.expiresAt - Date.now()),
      aid: sess.aid,
    };
  }
  throw new Error(`${lastError || "上游拒绝生成二维码"}。扫码确认失败请改用 Cookie 导入`);
}

/**
 * 过期后自动换新码（不把用户一脚踢回「重新生成」）。
 *
 * ★ 官方客户端在 expired 时最多自动重取 5 次（biz.pak 的过期重试上限），我们照做：
 *   用户手慢一次不该直接判失败，但也不能无限换下去 —— 那是在拿风控换体验。
 * ★ 换码后 message 里带「expired」以外的中文说明并**显式回传新 qrUrl**，
 *   弹层据此把图换掉（用户看到的是「码自动换新了，请重新扫」）。
 */
async function refreshQr(sess, reason) {
  if (sess.refreshes >= QR_MAX_REFRESHES) {
    throw new Error(
      `二维码连续 ${QR_MAX_REFRESHES} 次过期（expired，每次只有 ${Math.round(QR_EXPIRE_FALLBACK_MS / 1000)} 秒有效），`
      + "请点「重新生成二维码」后尽快用手机 App 扫码确认",
    );
  }
  sess.refreshes += 1;
  const issued = await issueQr(sess, { reason: `${reason}#${sess.refreshes}` });
  const seconds = Math.round(QR_EXPIRE_FALLBACK_MS / 1000);
  return {
    status: "pending",
    message: `二维码已自动换新（第 ${sess.refreshes} 次）——上一张码 ${seconds} 秒就失效，请扫新码并在手机上确认`,
    qrUrl: issued.qrUrl,
    expiresAt: issued.expiresAt,
    qrRefreshed: true,
  };
}

/**
 * 换码；**换码预算用尽时先清掉会话再抛**。
 *
 * 为什么必须清：否则那条已经判死的会话会靠 TTL 慢慢过期，期间前端每次轮询都打在
 * 一个注定失败的流程上（对上游就是无意义的重复请求，风控关注点）。
 */
async function refreshOrFail(sess, key, reason) {
  try {
    return await refreshQr(sess, reason);
  } catch (err) {
    qrSessions.delete(key);
    throw err;
  }
}

/**
 * 发起扫码登录：CSRF → get_qrcode，拿到 token、二维码图与**有效期**。
 *
 * 会话状态机（对齐实测实现的 Session）：CsrfToken → Start → Poll → CollectCookie。
 * 每个 flowId 自带 cookie jar：CSRF / ttwid 等前置 cookie 回跳链必须带上，
 * 所以这些 cookie 不能像以前那样「每请求现拼」，必须存在会话上。
 *
 * 返回 { flowId, status, qrUrl, expiresAt, expiresInMs, aid }：
 *   qrUrl 是可直接塞进 <img src> 的 data URL；expiresAt 给弹层做倒计时。
 * ★ token 不回给前端（它是上游扫码会话凭据）。
 */
export async function doubaoWorkQrStart() {
  const flowId = `dbqr-${randomBytes(6).toString("hex")}`;
  const sess = {
    cookies: new Map(),      // 会话自己的 cookie jar
    csrf: "",                // passport_csrf_token（两个端点都要求请求头）
    aid: QR_LOGIN_AID,       // 本次会话的登录面
    token: "",               // 当前二维码 token
    qrUrl: "",               // 当前二维码（data URI）
    expiresAt: 0,            // 当前二维码到期时刻（本地毫秒 epoch）
    refreshes: 0,            // 已自动换码次数
    ttwidTried: false,       // 是否已尝试补 ttwid（每会话只试一次）
    redirectUrl: "",         // confirmed 后拿到的回跳地址（只给收票用，不进 UI）
    message: "",
    lastStatus: "waiting",
    createdAt: Date.now(),
  };

  const issued = await issueQr(sess, { reason: "start" });

  qrSessions.set(flowId, sess);
  // 兜底清扫：过期会话不占内存
  for (const [id, s] of qrSessions) {
    if (Date.now() - s.createdAt > QR_SESSION_TTL_MS) qrSessions.delete(id);
  }
  return {
    flowId,
    status: "waiting",
    qrUrl: issued.qrUrl,
    expiresAt: issued.expiresAt,
    expiresInMs: issued.expiresInMs,
    aid: issued.aid,
  };
}

/**
 * 轮询扫码状态（login-poller 的 poll 契约：pending / success + throw = failed）。
 *
 * 三分支：
 *   ① 还没人扫，且本地按 expire_time 判到点 → **先换新码**再返回 pending
 *      （60 秒的码 + 面板 2 秒轮询，用户稍慢就正好踩在这条路径上；换码比报失败有用）；
 *   ② 上游回 expired / refused → expired 走换码，refused 是用户主动拒绝，判终态失败；
 *   ③ confirmed（官方成功判据）→ **跟随 redirect_url 逐跳收 Set-Cookie**
 *      （sessionid 等鉴权 cookie 在回跳链上下发，不在 check 响应本身），
 *      按必需集校验后经 normalizeDoubaoWorkCookie 交给 login-poller 入库。
 *
 * 返回的 pending 里带 qrUrl / expiresAt（弹层据此换图 + 显示倒计时）。
 */
export async function pollDoubaoWorkQr(flowId) {
  const key = String(flowId || "");
  const sess = qrSessions.get(key);
  if (!sess) throw new Error("二维码会话已失效（expired），请重新生成");
  if (Date.now() - sess.createdAt > QR_SESSION_TTL_MS) {
    qrSessions.delete(key);
    throw new Error("二维码会话已过期（expired），请重新生成");
  }

  // ① 本地到点：直接把这次「注定 expired」的请求省掉，换成新码。
  //   ★ 只在还没人扫时提前（见 qrExpired）——已 scanned 的会话不能换码，会作废那次确认。
  if (qrExpired(sess)) return await refreshOrFail(sess, key, "local-expiry");

  // CSRF 已在出码时存进会话 jar；万一缺失（例如重启后复用会话）这里补取一次
  const csrf = sess.csrf || await ensureQrCsrf(sess);
  const { url, signHeader } = signedQrUrl(QR_CHECK_URL, { token: sess.token }, sess.aid);
  let res;
  try {
    res = await qrJarGet(sess.cookies, url, { csrf, aidSign: signHeader });
  } catch (err) {
    // 网络抖动：不判死，交给 login-poller 的重试
    throw new Error(`扫码状态查询失败：${err?.message || err}`);
  }
  if (res.status < 200 || res.status >= 300) {
    logInfo("doubao-work", `扫码 check_qrconnect 上游 ${res.status}：${String(res.text || "").slice(0, 200)}`);
    throw new Error(`扫码状态查询失败（HTTP ${res.status}）`);
  }
  const payload = safeJson(res.text);
  const data = payload?.data && typeof payload.data === "object" ? payload.data : {};
  // ★ P3-3：上游返回无法识别的状态时，回退用**该会话上一次已知状态**，
  //   而不是硬写 "waiting" —— 否则一个已经「已扫码」的会话会因为一次异常/空响应
  //   在 UI 上跳回「等待扫码…」，用户以为自己的扫码没生效。
  const rawStatus = String(data.status ?? "").trim().toLowerCase();
  const mapped = mapDoubaoQrStatus(rawStatus);
  const status = mapped || sess.lastStatus || "waiting";
  if (mapped) sess.lastStatus = mapped;
  // ★ 上游成功响应的外层是 `{"message":"success"}` —— 那不是给人看的话术。
  //   上一轮把它当 description 用，于是**等待扫码时状态行显示的是 "success"**
  //   （本轮实测 check_qrconnect 的 data.description 为空、外层 message 为 "success"）。
  //   现在只在**报错**（error_code 非 0）时用外层 message 兜底。
  const errCode = Number(data.error_code ?? payload?.error_code ?? 0);
  const description = String(
    data.description || (Number.isFinite(errCode) && errCode !== 0 ? payload?.message : "") || "",
  ).trim();

  // ② 上游判过期 → 换新码，而不是把用户踢回「重新生成二维码」再让他重来一遍。
  //    （真到点上游也会回 expired，所以这条是主路径，不是兜底）
  if (status === "expired" || /expired|过期/i.test(description)) {
    logInfo("doubao-work", `扫码上游报过期（第 ${sess.refreshes + 1} 张码），自动换新`);
    return await refreshOrFail(sess, key, "upstream-expired");
  }

  // ③ 用户在自己手机上点了「拒绝」：终态，别继续空转轮询。
  //    文案带「拒绝」——login-poller 的终态正则认它，能立刻失败并露出「重新生成二维码」。
  if (status === "canceled") {
    qrSessions.delete(key);
    throw new Error(`扫码登录已被拒绝（refused）${description ? `：${description}` : ""}，请重新生成二维码`);
  }

  // ★ 风控话术识别（保留，但口径已修正）：上游若真在确认环节拒绝，回的是
  //   「服务繁忙，请重启客户端或重装后重试」这类话术 —— 用户看到只会以为是自己客户端坏了。
  //   所以判为终态失败并给出明确出路。
  //   ★ 2026-11-14：此前的注释把这句话术归因于「没签名」。按官方两侧对照后确认
  //     这条链路**不需要签名**（本轮逐端点实测 error_code=0），真因是 aid 用错面 /
  //     缺 CSRF 头 / cookie 只收一跳 / **60 秒有效期被当成 10 分钟**（已全部修）。
  //     这里保留识别是为了「万一上游因别的原因拒绝」时仍能给出人话，而不是空转重试。
  const riskHint = `${description} ${String(data.redirect_url || "")}`;
  if (/服务繁忙|重启客户端|重装后重试|\brisk\b|风控/i.test(riskHint)) {
    qrSessions.delete(key);
    throw new Error(
      "豆包暂不接受本次扫码确认（上游 ec=2156「服务繁忙」；2026-11-14 实测根因是缺 "
      + "x-tt-passport-aid-sign 签名，网关已内置签名，若仍出现请检查 DOUBAO_QR_AID_SIGN "
      + "是否被关闭）。请改用下方「粘贴 Cookie 导入」",
    );
  }
  // ★ redirect_url 只**留在会话里给收票用**，不再塞进 message：
  //   那是给程序看的一长串地址，用户不需要在状态行里读它（上一轮把它当状态文案了）。
  if (data.redirect_url) sess.redirectUrl = String(data.redirect_url);
  if (description) sess.message = description;

  if (status === "confirmed") {
    // login 是官方枚举里的终态别名（实测少见）：收票前记一行，便于事后核对语义。
    if (rawStatus === "login") logInfo("doubao-work", "扫码状态为 login（非 confirmed），按成功收票");
    // ★ 关键一步：跟随 redirect_url 逐跳收 Set-Cookie（sessionid 等在这条链上下发）。
    //   收不全就抛错并说明缺哪几个名 —— 不拿一个「看着成功、实际不可用」的账号入库。
    const cookie = await collectQrCookies(sess);
    let accessToken = cookie;
    try {
      accessToken = normalizeDoubaoWorkCookie(cookie);
    } catch (err) {
      // 上游刚确认扫码，Cookie 是权威的；形状校验失败只记日志、仍然导入，
      // 让有效性在首次聊天/查额度时如实暴露（比在这里把用户挡回去更有用）
      logWarn("doubao-work", `扫码 Cookie 形状校验未通过（仍导入）：${err?.message || err}`);
    }
    qrSessions.delete(key);
    logInfo("doubao-work", "扫码登录成功：已收票并交给 login-poller 入库");
    return {
      status: "success",
      account: {
        provider: "doubao-work",
        accessToken,
        refreshToken: null,
        label: "豆包工作 扫码",
        meta: { loginVia: "qr" },
      },
    };
  }

  const remainSec = Math.max(0, Math.round((sess.expiresAt - Date.now()) / 1000));
  const message = status === "scanned"
    ? (description || sess.message || "已扫码，请在手机上确认")
    : (description || sess.message || `等待扫码…（二维码 ${remainSec} 秒后会自动换新）`);
  // ★ qrUrl / expiresAt 一起回传：弹层据此换图 + 显示倒计时（网关换码后 UI 要跟上）
  return { status: "pending", message, qrUrl: sess.qrUrl, expiresAt: sess.expiresAt, remainSec };
}

/** 供验收/调试：活跃扫码会话数。 */
export function doubaoWorkQrSessionCount() {
  return qrSessions.size;
}
