import { randomBytes } from "node:crypto";

/** 中继 id：relay-xxxxxxxx（8 位 base36） */
export function relayId() {
  return `relay-${randomBytes(5).toString("hex")}`;
}

/** 账号 id：acct-xxxxxxxx */
export function accountId() {
  return `acct-${randomBytes(5).toString("hex")}`;
}

/** OAuth flow id：flow-xxxxxxxx */
export function flowId() {
  return `flow-${randomBytes(5).toString("hex")}`;
}

/** 部署 id：dep-xxxxxxxx */
export function deployId() {
  return `dep-${randomBytes(5).toString("hex")}`;
}
