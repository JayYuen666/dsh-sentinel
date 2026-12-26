// lib/core/checks.ts —— 回合结束的「待办检查」队列：门禁失败与未完成清单进同一张表，
// 各自按来源取用，同一来源的多条检查合成一条消息。
//
// 为什么合流：同一来源一次攒下多条时，逐条发就是几条消息，模型要读几遍才拼得出"这一轮
// 还剩什么"。合流后只有一条：抬头、逐条、一句动作要求。
//
// 为什么按来源隔离：门禁与未完成清单的发送时机与去向不同（门禁 steer 进当前回合、未完成
// 清单排延迟后 followup），一方结算时只能取走自己那一类，另一方的待发条目必须留在队列里。
//
// 去重的键是 `kind + fingerprint`：同一条门禁在同一个回合里重复报、或清单在一次结束里被算了
// 两遍，都只留一条（后来的正文覆盖前一条，位次不动）。
import { type ContextFormed, createUserMessage, type UserMessage } from "@deepseek-ai/dsh-llm";

import type { SentinelCheckMessages } from "./messages.ts";

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "sentinel-checks": { readonly kind: "sentinel-checks" } & ContextFormed;
  }
}

/** 本包声明的那个 source kind（测试与文档引用同一份）。 */
export const CHECK_SOURCE_KIND = "sentinel-checks";

/** 单条消息的字符上限：超出的条目从尾部丢，并在帧尾报还差几条。 */
export const CHECK_MESSAGE_MAX_CHARS = 12_000;

/** 单张队列最多留几条（防长驻会话无界增长）。 */
export const CHECK_ENTRY_CAP = 12;

/** 未完成清单在合流消息里的幂等键：一个会话同时只有一条。 */
export const CHECK_FINGERPRINT_UNFINISHED = "rescue:unfinished";

/** 一条待办检查从哪来。 */
export type CheckKind = "gate" | "unfinished";

/** 一条待办检查。 */
export interface CheckEntry {
  readonly kind: CheckKind;
  /** 幂等键：同一会话里同一条检查重复上报时只留一条。 */
  readonly fingerprint: string;
  /** 渲染好的正文（已经带 `- ` 前缀的那一行）。 */
  readonly text: string;
}

/** 会话级的待发队列。 */
export interface CheckQueue {
  /** 入队一条；同 `kind + fingerprint` 已存在时**原地覆盖**正文。 */
  readonly add: (sessionId: string, entry: CheckEntry) => void;
  /** 取走该会话的检查并清空；给了 `kind` 时只取这一类，其余条目留在队列里。 */
  readonly take: (sessionId: string, kind?: CheckKind) => readonly CheckEntry[];
  /** 丢掉该会话的**一条**检查（清单闭合时只撤自己那一条，不碰同回合的门禁条目）。 */
  readonly remove: (sessionId: string, kind: CheckKind, fingerprint: string) => void;
  /** 丢掉该会话的全部检查（回合取消、会话销毁）。 */
  readonly clear: (sessionId: string) => void;
  /** 该会话当前积压几条。 */
  readonly size: (sessionId: string) => number;
}

/**
 * 建一张会话级队列。
 *
 * 只做"积压"，不负责发送：发送时机由宿主事件决定（`agent/turn-stopping` 末尾），
 * 而那一跳要拿到 `agent` 才知道往哪条会话里放消息。
 */
export function createCheckQueue(cap: number = CHECK_ENTRY_CAP): CheckQueue {
  // 非有限或非正的容量会让队列永远为空（add 后立刻被 shift 光），这里先夹成至少一条。
  const limit = Number.isFinite(cap) ? Math.max(1, Math.trunc(cap)) : CHECK_ENTRY_CAP;
  const queues = new Map<string, CheckEntry[]>();
  const entryIndex = (list: readonly CheckEntry[], kind: CheckKind, fingerprint: string): number =>
    list.findIndex((item) => item.kind === kind && item.fingerprint === fingerprint);
  return {
    add: (sessionId: string, entry: CheckEntry): void => {
      const list = queues.get(sessionId) ?? [];
      const at = entryIndex(list, entry.kind, entry.fingerprint);
      if (at === -1) {
        list.push(entry);
      } else {
        list[at] = entry;
      }
      while (list.length > limit) {
        list.shift();
      }
      queues.set(sessionId, list);
    },
    take: (sessionId: string, kind?: CheckKind): readonly CheckEntry[] => {
      const list = queues.get(sessionId);
      if (list === undefined) {
        return [];
      }
      if (kind === undefined) {
        queues.delete(sessionId);
        return list;
      }
      const taken = list.filter((item) => item.kind === kind);
      const rest = list.filter((item) => item.kind !== kind);
      if (rest.length === 0) {
        queues.delete(sessionId);
      } else {
        queues.set(sessionId, rest);
      }
      return taken;
    },
    remove: (sessionId: string, kind: CheckKind, fingerprint: string): void => {
      const list = queues.get(sessionId);
      if (list === undefined) {
        return;
      }
      const at = entryIndex(list, kind, fingerprint);
      if (at !== -1) {
        list.splice(at, 1);
      }
      if (list.length === 0) {
        queues.delete(sessionId);
      }
    },
    clear: (sessionId: string): void => {
      queues.delete(sessionId);
    },
    size: (sessionId: string): number => queues.get(sessionId)?.length ?? 0,
  };
}

/** 拼接结果：正文与可用性分开回，调用点不必为"空表"造一条消息。 */
export function renderChecksText(
  entries: readonly CheckEntry[],
  messages: SentinelCheckMessages,
  maxChars: number = CHECK_MESSAGE_MAX_CHARS,
): string | null {
  if (entries.length === 0) {
    return null;
  }
  const head = `${messages.sectionHeader}\n${messages.sectionLead}`;
  const footer = messages.sectionFooter;
  // 两个换行分隔与条目之间的换行先占预算，剩下的按"还剩几条"均分：
  // 任何一条超长都只截自己的份额，不会把后面的条目整条挤掉（取走即清空，丢掉就找不回）。
  let remaining = Math.max(0, maxChars - head.length - footer.length - 2 - (entries.length - 1));
  const body = entries.map((entry, index) => {
    const share = Math.floor(remaining / (entries.length - index));
    let { text } = entry;
    if (text.length > share) {
      text = share <= 1 ? text.slice(0, Math.max(0, share)) : `${text.slice(0, share - 1)}…`;
    }
    remaining -= text.length;
    return text;
  });
  const text = `${head}\n${body.join("\n")}\n${footer}`;
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}

/** 把一批检查折成一条官方消息；空表返回 `undefined`（调用点据此跳过注入）。 */
export function checksMessageOf(
  entries: readonly CheckEntry[],
  messages: SentinelCheckMessages,
): UserMessage | undefined {
  const text = renderChecksText(entries, messages);
  return text === null
    ? undefined
    : createUserMessage({
        content: [{ type: "text", text }],
        source: { kind: CHECK_SOURCE_KIND, form: "notice", summary: messages.noticeSummary },
      });
}

/** 一次发送要把消息放进哪条会话（本层只要这一位，测试可直接给假函数）。 */
export interface CheckSink {
  readonly followup: (message: UserMessage) => void;
}

/**
 * 取出该会话积压的检查并发一条消息；空表什么也不做。
 *
 * 给了 `kind` 时只取这一类，别的来源的待发条目原样留在队列里。
 * 发送失败不重新入队：会话可能已经关掉，重排只会反复撞同一处。调用点负责记日志。
 * @returns 是否真的发出了消息
 */
export function flushChecks(
  queue: CheckQueue,
  sessionId: string,
  sink: CheckSink,
  messages: SentinelCheckMessages,
  kind?: CheckKind,
): boolean {
  const message = checksMessageOf(queue.take(sessionId, kind), messages);
  if (message === undefined) {
    return false;
  }
  try {
    sink.followup(message);
  } catch {
    return false;
  }
  return true;
}
