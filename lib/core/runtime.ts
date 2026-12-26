// lib/core/runtime.ts —— 编排层：四段共用的一份运行时（计数、待办检查、让出、单飞）。
//
// 为什么要有它：四段各自都能跑，但"这一轮总共发生了什么"只在把它们放在一起看时才成立。
// 门禁要知道自己失败了几次、中断恢复要知道注入成没成、经验要知道注入了多少条——这些读数原先
// 分别住在各自的模块级表里，总览页与数据面只能各折一遍。收成一份运行时之后，四段只在
// 自己那一跳上报，读数与合流由这一层负责。
//
// 这一层刻意不认识任何一段的业务形状：它只接受"一条检查的正文"，怎么渲染由调用方决定。
import type { GateCheckHook } from "../gate/trigger.ts";
import type { RescueCheckHook } from "../rescue/trigger.ts";
import type { SentinelSettings } from "../settings-schema.ts";
import {
  type CheckKind,
  type CheckQueue,
  type CheckSink,
  CHECK_FINGERPRINT_UNFINISHED,
  createCheckQueue,
  flushChecks,
} from "./checks.ts";
import type { SentinelCheckMessages } from "./messages.ts";
import {
  type SentinelCounters,
  type SentinelSegment,
  type SentinelState,
  type ServiceRead,
  createSentinelCounters,
  yieldedSegmentsOf,
} from "./state.ts";

/** 编排层自己的日志落点（与四段同一档 console）。 */
export interface SentinelRuntimeLog {
  readonly warn: (message: string) => void;
}

/** 建运行时需要的宿主面与实时获取值。 */
export interface SentinelRuntimeDeps {
  /** 服务读法：让出判定与设置接口都经它（`undefined` = 宿主没有 `get` 面）。 */
  readonly get?: ServiceRead;
  readonly config: () => SentinelSettings;
  readonly messages: () => SentinelCheckMessages;
  readonly log?: SentinelRuntimeLog;
  readonly now?: () => number;
}

/** 四段共用的一份运行时。 */
export interface SentinelRuntime {
  /** 实时读取设置（每次入口实时获取，热更新立刻生效）。 */
  readonly settings: () => SentinelSettings;
  /** 四段计数与让出段。 */
  readonly state: () => SentinelState;
  /** 现判哪些段该让出（每次调用都重判：同能力插件可能中途装载或卸载）。 */
  readonly yieldToCoexisting: () => SentinelSegment[];
  /** 记一条待办检查（同 `kind + fingerprint` 原地覆盖）。 */
  readonly composeChecks: (
    sessionId: string,
    kind: CheckKind,
    fingerprint: string,
    text: string,
  ) => void;
  /** 丢掉该会话的一条检查（某一段自己结束时只撤自己那一条）。 */
  readonly removeCheck: (sessionId: string, kind: CheckKind, fingerprint: string) => void;
  /** 把该会话积压的检查合成一条消息发出去；空表不发。 */
  readonly flushChecks: (sessionId: string, sink: CheckSink) => boolean;
  /** 交给门禁与中断恢复的两副挂钩（同一张队列，各自带上自己的 `kind`）。 */
  readonly hooks: SentinelHooks;
  /** 单飞：同一会话同一把键在 `ttlMs` 内只放行一次。 */
  readonly claim: (sessionId: string, key: string, ttlMs: number) => boolean;
  /** 丢开该会话的积压检查（会话销毁、回合取消）。 */
  readonly dropChecks: (sessionId: string) => void;
  /** 四段上报入口（门禁、中断恢复、经验各用自己的那一个）。 */
  readonly counters: SentinelCounters;
  /** 记下本包自供的服务值：让出判定据它把自己与同能力插件区分开。 */
  readonly noteOwnService: (name: string, value: unknown) => void;
}

/** 两段各自要的挂钩（定义在各自模块里，这里只按它们的形状实现）。 */
export interface SentinelHooks {
  readonly gate: GateCheckHook;
  readonly rescue: RescueCheckHook;
}

/** 单飞表的上限：长驻进程里会话数无界，过期项要能被挤掉。 */
export const CLAIM_CAP = 512;

/** 单飞表的一个在册项。 */
interface ClaimEntry {
  readonly expiresAt: number;
}

function claimKeyOf(sessionId: string, key: string): string {
  return `${sessionId}\u0000${key}`;
}

interface FlushIntoOptions {
  readonly queue: CheckQueue;
  readonly log: SentinelRuntimeLog;
  readonly messages: () => SentinelCheckMessages;
  readonly sessionId: string;
  readonly sink: CheckSink;
  readonly kind?: CheckKind | undefined;
}

function flushIntoOf(options: FlushIntoOptions): boolean {
  const { queue, log, messages, sessionId, sink, kind } = options;
  // `flushChecks` 内部吞掉发送异常并回 false；记下发送异常，失败时在下面补一条日志。
  let sendFailure: { readonly error: unknown } | undefined;
  const loggedSink: CheckSink = {
    followup: (message): void => {
      try {
        sink.followup(message);
      } catch (error) {
        sendFailure = { error };
        throw error;
      }
    },
  };
  try {
    const flushed = flushChecks(queue, sessionId, loggedSink, messages(), kind);
    if (!flushed && sendFailure !== undefined) {
      log.warn(`[sentinel] check flush failed: ${String(sendFailure.error)}`);
    }
    return flushed;
  } catch (error) {
    // gates-allow: [silent-catch] 发送失败不能让宿主的事件派发以异常收场；检查已出队，
    // 再入队会把同一批内容重复发到下一回合。
    log.warn(`[sentinel] check flush failed: ${String(error)}`);
    return false;
  }
}

/**
 * 建一份编排层运行时。
 *
 * @param deps 宿主读法 + 实时获取设置/文案 + 可选时钟
 */
export function createSentinelRuntime(deps: SentinelRuntimeDeps): SentinelRuntime {
  const now = deps.now ?? Date.now;
  const log: SentinelRuntimeLog = deps.log ?? {
    warn: (message: string): void => {
      console.warn(message);
    },
  };
  const seen = new Set<SentinelSegment>();
  const own = new Map<string, unknown>();
  const yieldToCoexisting = (): SentinelSegment[] => {
    const yielded = yieldedSegmentsOf(deps.get, log, seen, own);
    const revived: SentinelSegment[] = [];
    for (const segment of seen) {
      if (!yielded.includes(segment)) {
        revived.push(segment);
      }
    }
    for (const segment of revived) {
      seen.delete(segment);
    }
    return yielded;
  };
  const queue: CheckQueue = createCheckQueue();
  const counters = createSentinelCounters({ yieldedOf: yieldToCoexisting });
  const claims = new Map<string, ClaimEntry>();
  const pruneClaims = (at: number): void => {
    for (const [key, entry] of claims) {
      if (entry.expiresAt <= at) {
        claims.delete(key);
      }
    }
  };
  const flushInto = (sessionId: string, sink: CheckSink, kind?: CheckKind): boolean =>
    flushIntoOf({ queue, log, messages: deps.messages, sessionId, sink, kind });
  const hooks: SentinelHooks = {
    gate: {
      compose: (sessionId: string, fingerprint: string, text: string): void => {
        queue.add(sessionId, { kind: "gate", fingerprint, text });
      },
      flush: (sessionId: string, agent: CheckSink): boolean => flushInto(sessionId, agent, "gate"),
      noteGate: (passed: boolean): void => {
        counters.noteGate(passed);
      },
    },
    rescue: {
      compose: (sessionId: string, fingerprint: string, text: string): void => {
        queue.add(sessionId, { kind: "unfinished", fingerprint, text });
      },
      clear: (sessionId: string): void => {
        queue.remove(sessionId, "unfinished", CHECK_FINGERPRINT_UNFINISHED);
      },
      flush: (sessionId: string, agent: CheckSink): boolean =>
        flushInto(sessionId, agent, "unfinished"),
    },
  };
  return {
    settings: (): SentinelSettings => deps.config(),
    state: (): SentinelState => counters.state(),
    yieldToCoexisting,
    composeChecks: (
      sessionId: string,
      kind: CheckKind,
      fingerprint: string,
      text: string,
    ): void => {
      queue.add(sessionId, { kind, fingerprint, text });
    },
    flushChecks: (sessionId: string, sink: CheckSink): boolean => flushInto(sessionId, sink),
    claim: (sessionId: string, key: string, ttlMs: number): boolean => {
      const at = now();
      const claimKey = claimKeyOf(sessionId, key);
      const existing = claims.get(claimKey);
      if (existing !== undefined && existing.expiresAt > at) {
        return false;
      }
      pruneClaims(at);
      // 每次 claim 只写一条，删一条就足以回到上限之下；容量常量在运行期不变，不需要循环。
      if (claims.size >= CLAIM_CAP) {
        let oldestKey = "";
        let oldestAt = Number.POSITIVE_INFINITY;
        for (const [entryKey, claim] of claims.entries()) {
          if (claim.expiresAt < oldestAt) {
            oldestAt = claim.expiresAt;
            oldestKey = entryKey;
          }
        }
        claims.delete(oldestKey);
        log.warn(
          `[sentinel] claim capacity reached (${CLAIM_CAP}); evicted the claim nearest expiry: ${oldestKey}`,
        );
      }
      // 非有限 TTL 不能写进 expiresAt（NaN 会让比较恒为 false，单飞永久失效）。
      const ttl = Number.isFinite(ttlMs) ? Math.max(1, ttlMs) : 1;
      claims.set(claimKey, { expiresAt: at + ttl });
      return true;
    },
    removeCheck: (sessionId: string, kind: CheckKind, fingerprint: string): void => {
      queue.remove(sessionId, kind, fingerprint);
    },
    dropChecks: (sessionId: string): void => {
      queue.clear(sessionId);
    },
    hooks,
    counters,
    noteOwnService: (name: string, value: unknown): void => {
      own.set(name, value);
    },
  };
}
