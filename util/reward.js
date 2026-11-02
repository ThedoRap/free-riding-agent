const POINT_KEYS = [
  "rewardPoints",
  "reward_points",
  "rewardCredits",
  "reward_credits",
  "reward",
  "points",
  "credits",
  "amount",
];

/**
 * 从签到/领取响应里提取奖励积分。
 * 只返回正数；找不到返回 null。递归深度有限，避免异常响应拖慢任务。
 */
export function extractTaskPoints(value, depth = 0) {
  if (!value || depth > 5) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const points = extractTaskPoints(item, depth + 1);
      if (points != null) return points;
    }
    return null;
  }
  if (typeof value !== "object") return null;
  for (const key of POINT_KEYS) {
    const points = Number(value[key]);
    if (Number.isFinite(points) && points > 0) return points;
  }
  for (const item of Object.values(value)) {
    if (item && typeof item === "object") {
      const points = extractTaskPoints(item, depth + 1);
      if (points != null) return points;
    }
  }
  return null;
}
