import { join } from "node:path";
import { gatewayDir, readJsonStrict, writeJsonAtomic, withLock } from "./fs-common.js";

/** CodeBuddy 猫猫旅行：每个账号独立的到家时间、失败重试与当日停止状态。 */
export const WORKBUDDY_TRAVEL_STATE_FILE = () => join(gatewayDir(), "workbuddy-travel-scheduler.json");

export async function readWorkbuddyTravelState() {
  const data = await readJsonStrict(WORKBUDDY_TRAVEL_STATE_FILE());
  const accounts = data && typeof data.accounts === "object" && data.accounts ? data.accounts : {};
  return { accounts: { ...accounts } };
}

export async function updateWorkbuddyTravelAccount(accountId, patch) {
  await withLock("workbuddy-travel-scheduler.json", async () => {
    const state = await readWorkbuddyTravelState();
    state.accounts[accountId] = {
      ...(state.accounts[accountId] || {}),
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    await writeJsonAtomic(WORKBUDDY_TRAVEL_STATE_FILE(), {
      version: 1,
      accounts: state.accounts,
    });
  });
}
