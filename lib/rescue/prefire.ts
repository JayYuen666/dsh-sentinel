// lib/rescue/prefire.ts —— 注入前的最后一道复核。
//
// 排期是「延迟 + 冷却」之后才真正发消息的，中间那段时间会话可能已经变了：用户自己又开了一轮、
// 宿主把 agent 收掉了、待发队列里已经有人排了话。定时器到点这一刻**必须**重新读一遍现场，
// 而不是相信排期当时那份快照。任何一条判据不成立都只让这次注入静默作废——绝不改会话状态。

import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import type { SentinelSettings } from "../settings-schema.ts";
import { lastTurnStartRowOf } from "./event-fields.ts";

/** 注入作废的六种成因（日志与测试按它认）。 */
export type PrefireReason =
  | "agent-gone"
  | "plugin-disabled"
  | "provider-excluded"
  | "not-idle"
  | "inbox-pending"
  | "newer-turn";

/** 复核结论：`ready` 为真才允许发注入。 */
export type PrefireVerdict =
  | { readonly ready: true }
  | { readonly ready: false; readonly reason: PrefireReason };

export interface PrefireInput {
  /** 事件载荷里的 agent（任意形状，函数内逐项守卫）。 */
  readonly agent: unknown;
  readonly config: SentinelSettings;
  /** 本会话这条线下次要用的提供方（缺失 = 不按提供方排除）。 */
  readonly provider: string | undefined;
  /** 排期时记录的回合号。 */
  readonly turn: number;
  /** 会话日志（读不到时按「没有更新的回合」处理）。 */
  readonly events: readonly unknown[] | undefined;
}

/** 字段读取：`agent.status` 是不是 `idle`。 */
function isIdleOf(agent: Record<string, unknown>): boolean {
  return agent["status"] === "idle";
}

/** 待发队列里是否已有人排了话：两条队列任意一条非空即算。 */
function inboxPendingOf(agent: Record<string, unknown>): boolean {
  const { inbox } = agent;
  const pending = (key: string): boolean => {
    const rows = isRecord(inbox) ? inbox[key] : undefined;
    return Array.isArray(rows) && rows.length > 0;
  };
  return pending("nextTurn") || pending("nextStep");
}

/** 提供方是否在排除表里（空白与大小写不敏感：设置里手写的名字不该因为空格而失效）。 */
export function providerExcluded(config: SentinelSettings, provider: string | undefined): boolean {
  const wanted = provider?.trim().toLowerCase();
  const rows: unknown = config.rescueProviderExcludes;
  return (
    wanted !== undefined &&
    wanted.length > 0 &&
    Array.isArray(rows) &&
    rows.some((row) => typeof row === "string" && row.trim().toLowerCase() === wanted)
  );
}

/** 复核入口。判序与作废原因一一对应，第一个不成立的判据就是结论。 */
export function prefireCheck(input: PrefireInput): PrefireVerdict {
  const { agent, config, provider, turn, events } = input;
  if (!isRecord(agent)) {
    return { ready: false, reason: "agent-gone" };
  }
  if (!config.rescueEnabled) {
    return { ready: false, reason: "plugin-disabled" };
  }
  if (providerExcluded(config, provider)) {
    return { ready: false, reason: "provider-excluded" };
  }
  if (!isIdleOf(agent)) {
    return { ready: false, reason: "not-idle" };
  }
  if (inboxPendingOf(agent)) {
    return { ready: false, reason: "inbox-pending" };
  }
  const started = lastTurnStartRowOf(events);
  // 有 turn/start 但回合号读不出来时同样按「可能已经换了一轮」处理：放行会把注入打进
  // 新回合，而这条判据的全部意义就是防止那种改动。
  if (started !== undefined && (started.turn === undefined || started.turn > turn)) {
    return { ready: false, reason: "newer-turn" };
  }
  return { ready: true };
}
