/**
 * 自动任务定义：任务 key、展示名、目标渠道与默认执行时间。
 * 设置页、账号页任务面板和后台调度器共用这份定义。
 * hidden: true 的任务不在设置页/任务面板展示（渠道未充分测试），调度器仍按已存配置执行。
 *
 * family：任务所属渠道家族，用于任务面板**按渠道分组排序**
 * （用户反馈「任务计划太乱，同一个渠道的连到一起」）。
 * 不填时前端回落到 providers[0]，所以新任务可以只写 providers。
 */

export const TASK_DEFINITIONS = [
  { key: "checkin", label: "CodeBuddy CN 每日签到", providers: ["codebuddy-cn"], family: "codebuddy", familyLabel: "CodeBuddy", defaultTime: "00:10" },
  { key: "compensation", label: "CodeBuddy CN 补偿 / 礼包", providers: ["codebuddy-cn"], family: "codebuddy", familyLabel: "CodeBuddy", defaultTime: "00:15" },
  { key: "intlActive", label: "CodeBuddy International 每日活跃", providers: ["codebuddy-intl"], family: "codebuddy", familyLabel: "CodeBuddy", defaultTime: "00:20" },
  { key: "minimaxSignin", label: "MiniMax 每日签到", providers: ["minimax"], family: "minimax", familyLabel: "MiniMax", defaultTime: "00:25" },
  { key: "catpaw", label: "CatPaw 新人奖励 / 活动", providers: ["catpaw"], family: "catpaw", familyLabel: "CatPaw", defaultTime: "00:30" },
  { key: "zcodeClaim", label: "ZCode 套餐领取 / 续签检查", providers: ["zcode-zai", "zcode-bigmodel", "zcode-start-plan", "zcode-offpeak", "zcode-highspeed"], family: "zcode", familyLabel: "ZCode", defaultTime: "00:35" },
  { key: "xhxCheckin", label: "小浣熊每日积分", providers: ["xiaohuanxiong"], family: "xiaohuanxiong", familyLabel: "小浣熊", defaultTime: "00:40" },
  { key: "traeCheckin", label: "Trae 每日签到", providers: ["trae"], family: "trae", familyLabel: "Trae", defaultTime: "00:45" },
  { key: "qoderTasks", label: "Qoder 每日签到 / 活动", providers: ["qoder-cn", "qoder-intl"], family: "qoder", familyLabel: "Qoder", defaultTime: "00:50" },
  // 这三个此前标 hidden（理由：渠道未充分测试）。2026-10 复核：
  // AutoClaw 已在真实账号上跑通（日志里有 checked-in），DuMate / TeleAgent
  // 的实现完整但线上无账号。隐藏的代价是用户在界面上根本找不到开关 ——
  // 失败至少是可见的失败，比藏起来好，所以统一放开。
  { key: "dumateCheckin", label: "DuMate 每日签到", providers: ["dumate"], family: "dumate", familyLabel: "DuMate", defaultTime: "00:55" },
  // 豆包工作模式签到：/alice/ug/campaign/landing/checkin，活动 scene=pc_incentive_task_mvp_v3
  { key: "doubaoWorkCheckin", label: "豆包工作 每日签到", providers: ["doubao-work"], family: "doubao", familyLabel: "豆包工作", defaultTime: "00:57" },
  { key: "doubaoWorkAutoTasks", label: "豆包工作 每日权益自动领", providers: ["doubao-work"], family: "doubao", familyLabel: "豆包工作", defaultTime: "01:05" },
  { key: "teleagentCheckin", label: "TeleAgent 每日签到", providers: ["teleagent"], family: "teleagent", familyLabel: "TeleAgent", defaultTime: "01:00" },
  { key: "autoclawCheckin", label: "AutoClaw 每日签到", providers: ["autoclaw-cn", "autoclaw-global"], family: "autoclaw", familyLabel: "AutoClaw", defaultTime: "01:05" },
  { key: "kukuCheckin", label: "KukuAI 每日积分", providers: ["kuku"], family: "kuku", familyLabel: "KukuAI", defaultTime: "01:10" },
  // ★ 2026-11-22 新增：LobsterAI（有道）每日签到。
  //   每日登录奖励发 100 积分且带 expiresAt **会过期** —— 不签到等于额度只出不进。
  //   协议是三步链 slot → context → check_in（见 gateway/lobsterai.js）。
  { key: "lobsteraiCheckin", label: "LobsterAI 每日签到", providers: ["lobsterai"], family: "lobsterai", familyLabel: "LobsterAI", defaultTime: "01:15" },
  // Loomy 没有独立签到接口：它的「每日赠送积分」由
  // `POST {integration}/api/v1/points/first-login` 刷新（客户端每次登录后都调）。
  // 接进定时任务后，长期不登录的账号也能每天续上赠送积分。
  { key: "loomyCheckin", label: "Loomy 每日积分刷新", providers: ["loomy"], family: "loomy", familyLabel: "Loomy", defaultTime: "01:15" },
  // CodeArts 每日福利：delivery → claim → confirm 的运营活动交付（每日登录送积分一类）。
  // Accio 没有签到：上游没有那个活动（桌面端全包检索无「签到 / checkin」），不建任务。
  { key: "codeartsWelfare", label: "CodeArts 每日福利", providers: ["codearts"], family: "codearts", familyLabel: "CodeArts", defaultTime: "01:20" },
  // OfficeAce 每日领奖励积分：`POST /v1/subscription/bonus/claim`，上游按天幂等，
  // 重复领返回同一份列表而不报错。需要控制面临时凭据（AK/SK），只有网关凭据时跳过。
  { key: "officeaceCheckin", label: "OfficeAce 每日奖励", providers: ["officeace"], family: "officeace", familyLabel: "OfficeAce", defaultTime: "01:25" },
  // 成长任务（建画布 / 用模板 / 用专家 …）：靠上报**客户端行为事件**点亮任务树
  // 再领 Credit。与签到不是一回事 —— 签到打的是上游定点接口，这个是模拟遥测。
  // 默认关闭：`getTaskSchedule()` 的 enabled 取 `autoTasks[key] === true`，
  // 没配置过就是 false，所以用户必须自己勾选才会执行。
  // 放在末尾是为了不打乱「每个任务递增 5 分钟」的既有排班规律。
  {
    key: "workbuddyGrowth",
    label: "CodeBuddy CN 成长任务（模拟客户端事件）",
    providers: ["codebuddy-cn"],
    family: "codebuddy",
    familyLabel: "CodeBuddy",
    defaultTime: "01:30",
  },
  {
    key: "workbuddyTravel",
    label: "CodeBuddy CN 猫猫旅行领取与再派出（按返回时间自动）",
    providers: ["codebuddy-cn"],
    family: "codebuddy",
    familyLabel: "CodeBuddy",
    defaultTime: "01:35",
    arrivalDriven: true,
  },
  {
    key: "workbuddyGacha",
    label: "CodeBuddy CN Buddy 开盒（有次数和能量时）",
    providers: ["codebuddy-cn"],
    family: "codebuddy",
    familyLabel: "CodeBuddy",
    defaultTime: "01:40",
  },
  // 桌面端登录奖励是**一次性**的（服务端只在账号首次桌面端登录时发 3000），
  // 所以文案里不再写「核验」——那不是每次都要核验的东西，是领过就没有的。
  { key: "xhxDesktopReward", label: "小浣熊桌面端登录奖励", providers: ["xiaohuanxiong"], family: "xiaohuanxiong", familyLabel: "小浣熊", defaultTime: "01:45" },
  // ★ 2026-12-05 批 C：StepCode 额度活动（「鸡蛋」= Credit Campaign）领取。
  //   活动限量、分时段放量（SOLD_OUT_WAIT + next_slot_at），所以除了每日一次，
  //   调度器还会在有 next_slot_at 时用精确定时器盯守（arrivalDriven）。
  //   两个变体都登记：活动卡片只对国内 Step Plan 出现，国际版账号如实返回
  //   inactive / failed，不特殊化（任务书 §3.4）。
  {
    key: "stepcodeEggs",
    label: "StepCode 额度活动（鸡蛋）领取",
    providers: ["stepcode-cn", "stepcode-intl"],
    family: "stepcode",
    familyLabel: "StepCode",
    defaultTime: "01:50",
  },
];

export const TASK_KEYS = TASK_DEFINITIONS.map((task) => task.key);

/**
 * 迁移前的旧默认时间（08:00 起、每 5 分钟）。
 *
 * 为什么需要：默认时间改成 00:10 起之后，**已保存的配置会覆盖新默认值**，
 * 老部署仍按 08:xx 跑，改了等于没改。但直接覆盖 config 会抹掉用户真正
 * 自定义过的时间。折中：仅当存下来的值**恰好等于旧默认值**时，才认定
 * 「用户没改过」并采用新默认；与旧默认不同的值一律保留。
 */
const LEGACY_DEFAULT_TIMES = Object.fromEntries(
  TASK_DEFINITIONS.map((task, index) => {
    const minutes = 8 * 60 + index * 5; // 08:00、08:05、08:10 …
    return [task.key, `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`];
  })
);

/** 存的这个时间是否只是「旧默认值」而非用户自定义。 */
export function isLegacyDefaultTime(key, value) {
  const legacy = LEGACY_DEFAULT_TIMES[key];
  return Boolean(legacy) && String(value || "").trim() === legacy;
}

export function defaultTaskTimes() {
  return Object.fromEntries(TASK_DEFINITIONS.map((task) => [task.key, task.defaultTime]));
}

/** 校验并规范化 HH:MM；不合法返回 null。 */
export function normalizeTaskTime(value) {
  const raw = String(value || "").trim();
  const match = raw.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return match ? `${match[1]}:${match[2]}` : null;
}

export function timeToMinutes(value) {
  const [hours, minutes] = String(value).split(":").map(Number);
  return hours * 60 + minutes;
}
