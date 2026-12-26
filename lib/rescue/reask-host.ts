// lib/rescue/reask-host.ts —— 「停下这一轮，把同一句话重问一遍」的宿主侧实现。
//
// 三步必须按顺序做完：先 cancel 掉正在跑的回合（否则新消息只是排在它后面），
// 再把重问消息 prepend 进下一轮队列，最后唤醒驱动去读收件箱。0.4 宿主提供 `wake()`；
// 没有它的旧替身仍用一条空 `followup` 唤醒，并在下一轮开始前摘掉，否则空气泡会被当成
// 用户的新指令。任何一步抛错都按「整次重问没做成」回滚并交回错误码——不留半截重问。

import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import { lruPut } from "../guard/lru.ts";

/** 收件箱的三位入口（官方 `Inbox` 的成员投影）。`remove` 与 `prepend` 同属必需：
 *  唤醒用的空消息必须在下一轮开始前摘掉。 */
export interface ReaskInbox {
  readonly prepend: (target: "next-turn", message: unknown) => unknown;
  readonly remove: (messageId: unknown) => unknown;
}

/** 宿主 agent 的重问面：取消 + 排队 + 唤醒（三位都可缺，逐项守卫）。 */
export interface ReaskAgent {
  readonly cancel?: (
    cause: { readonly kind: "user" },
    options?: { keepInbox?: boolean },
  ) => unknown;
  readonly followup?: (message: unknown) => unknown;
  readonly wake?: () => unknown;
  readonly inbox?: ReaskInbox | null;
}

/** 重问结论。`ok` 为真时可能带一条警告（取消或摘唤醒失败，但重问已排上）。 */
export type ReaskResult =
  | { readonly ok: true; readonly warning?: "cancel-failed" | "wake-remove-failed" }
  | { readonly ok: false; readonly error: string };

/** 同一次重问里唤醒消息与重问消息的身份前缀：调用方给稳定 id，这里只负责拼。 */
const REQUEST_ID_PREFIX = "sentinel-reask";
/** 记多少会话 / 每会话记多少条请求（防长驻进程无界增长）。 */
export const MAX_REASK_SESSIONS = 200;
export const MAX_REASK_REQUESTS = 8;

/** 已发过的重问请求：按会话记一批 id，用于「同一条请求别发第二次」。
 *  与记录同一档容量；淘汰按插入序，读不续命。 */
export class ReaskSeen {
  private readonly rows = new Map<string, Set<string>>();

  public has(sessionId: string, requestId: string): boolean {
    return this.rows.get(sessionId)?.has(requestId) === true;
  }

  public add(sessionId: string, requestId: string): void {
    const seen = this.rows.get(sessionId) ?? new Set<string>();
    seen.add(requestId);
    for (const oldest of seen) {
      if (seen.size <= MAX_REASK_REQUESTS) {
        break;
      }
      seen.delete(oldest);
    }
    lruPut(this.rows, sessionId, seen, MAX_REASK_SESSIONS);
  }

  public forget(sessionId: string): void {
    this.rows.delete(sessionId);
  }
}

/** 一条重问指令与它的唤醒配对：`wakeId` 只用于发完立刻摘掉。 */
interface ReaskPair {
  readonly textId: string;
  readonly wakeId: string;
  readonly textMessage: Record<string, unknown>;
  readonly wakeMessage: Record<string, unknown>;
}

/** 造一条用户消息（官方 `UserMessage` 的最小形状：role + content 数组 + user 源）。
 *  `id` 由调用方给出，便于同一请求被重放时去重。 */
function userMessageOf(id: string, text: string): Record<string, unknown> {
  return {
    id,
    role: "user",
    content: text === "" ? [] : [{ type: "text", text }],
    source: { kind: "user" },
  };
}

function pairOf(nextId: () => string, text: string): ReaskPair {
  const textId = `${REQUEST_ID_PREFIX}:${nextId()}`;
  const wakeId = `${REQUEST_ID_PREFIX}-wake:${nextId()}`;
  return {
    textId,
    wakeId,
    textMessage: userMessageOf(textId, text),
    wakeMessage: userMessageOf(wakeId, ""),
  };
}

/** 错误信息的可读文本：`message` 优先，读不到时退回固定码。 */
function readableErrorOf(error: unknown): string {
  const message = isRecord(error) ? error["message"] : undefined;
  return typeof message === "string" && message.length > 0 ? message : "reask-failed";
}

/** 取消当前回合；取消失败不算致命（重问消息仍应排上，用户至少不会丢东西）。 */
async function cancelOf(agent: ReaskAgent): Promise<"cancel-failed" | undefined> {
  let warning: "cancel-failed" | undefined;
  if (typeof agent.cancel === "function") {
    try {
      await Reflect.apply(agent.cancel, agent, [{ kind: "user" }]);
    } catch {
      // gates-allow: [silent-catch] 取消是尽力而为：重问消息仍会排队，丢掉它才是真的丢东西。
      warning = "cancel-failed";
    }
  }
  return warning;
}

async function removeFromInbox(inbox: unknown, remove: unknown, id: string): Promise<boolean> {
  if (typeof remove !== "function") {
    return false;
  }
  try {
    await Reflect.apply(remove, inbox, [id]);
    return true;
  } catch {
    // gates-allow: [silent-catch] 回滚是尽力而为：调用方按返回值决定要不要报告。
    return false;
  }
}

async function rollbackOf(
  inbox: unknown,
  remove: unknown,
  wake: unknown,
  pair: ReaskPair,
  error: unknown,
): Promise<ReaskResult> {
  const textGone = await removeFromInbox(inbox, remove, pair.textId);
  const wakeGone =
    typeof wake === "function" ? true : await removeFromInbox(inbox, remove, pair.wakeId);
  const message = readableErrorOf(error);
  return { ok: false, error: textGone && wakeGone ? message : `${message}; rollback failed` };
}

/** 重问的主体：cancel → prepend → wake；旧宿主没有 wake 时退回空 followup 再 remove。
 *  返回 `{ok:false, error}` 时调用方只记日志，不改会话状态。 */
export async function performHostReask(
  agent: ReaskAgent,
  text: string,
  nextId: () => string,
): Promise<ReaskResult> {
  const inbox = isRecord(agent.inbox) ? agent.inbox : undefined;
  const { prepend, remove } = inbox ?? {};
  const { followup, wake } = agent;
  const wakeUp = typeof wake === "function" ? wake : followup;
  // 无 wake 时 `remove` 也是必需项：没有它，唤醒用的空气泡会留在收件箱里。
  if (
    typeof prepend !== "function" ||
    typeof wakeUp !== "function" ||
    (typeof wake !== "function" && typeof remove !== "function")
  ) {
    return { ok: false, error: "inbox-unavailable" };
  }
  const pair = pairOf(nextId, text);
  const warning = await cancelOf(agent);
  try {
    await Reflect.apply(prepend, inbox, ["next-turn", pair.textMessage]);
    await (typeof wake === "function"
      ? Reflect.apply(wake, agent, [])
      : Reflect.apply(wakeUp, agent, [pair.wakeMessage]));
  } catch (error) {
    // 排不进去就把已经排进去的两条都摘掉：留一条半截重问比整次失败更难解释。
    return rollbackOf(inbox, remove, wake, pair, error);
  }
  if (typeof wake === "function") {
    return warning === undefined ? { ok: true } : { ok: true, warning };
  }
  const wakeGone = await removeFromInbox(inbox, remove, pair.wakeId);
  if (warning !== undefined) {
    return { ok: true, warning };
  }
  return wakeGone ? { ok: true } : { ok: true, warning: "wake-remove-failed" };
}
