// lib/core/state.ts —— 四段计数、最终工具结果与共存让出：设置卡总览页读的那一份事实。
//
// 为什么要有这一层：四段各自的实现里没有"我这一轮跑了几次"这种跨段读数，而总览页要的是
// 一张同时看得到四段的表。把计数与让出判定收在一处，四段的实现就只管自己的判定，
// 不必各自记住"往里加一个计数器"。工具结果另由宿主 `tools/result` 汇进来，记的是
// 宿主最终交回的结果，不是本包的判定命中。

import { statsSnapshot } from "../guard/judge-stats.ts";
import type { ManualGateState } from "../gate/types.ts";

/** 本包的四段；顺序就是总览页与让出提示的展示顺序。 */
export const SENTINEL_SEGMENTS = ["guard", "gate", "rescue", "lessons"] as const;

export type SentinelSegment = (typeof SENTINEL_SEGMENTS)[number];

/** 让出判据：段 → 同能力插件注册的服务键与包名。 */
const LEGACY_OF: Readonly<
  Record<SentinelSegment, { readonly service: string; readonly pkg: string }>
> = {
  guard: { service: "dangerGuardStats", pkg: "@jayyuen66/dsh-danger-guard" },
  gate: { service: "qualityGate", pkg: "@jayyuen66/dsh-quality-gate" },
  rescue: { service: "sessionRescue", pkg: "@jayyuen66/dsh-session-rescue" },
  lessons: { service: "lessonLoop", pkg: "@jayyuen66/dsh-lesson-loop" },
};

/** 让出判定看的服务名清单：宿主服务变更监听按这一份比对。 */
export const COEXISTING_SERVICES: readonly string[] = SENTINEL_SEGMENTS.map(
  (segment) => LEGACY_OF[segment].service,
);

/** 让出提示的落点（与其余各段同一档 console）。 */
export interface StateLog {
  readonly warn: (message: string) => void;
}

/** 服务读法：缺席时返回 undefined（官方 `ctx.get` 的 strict 语义已经把 FAILED 滤成缺席）。 */
export type ServiceRead = (name: string) => unknown;

/**
 * 哪些段该交给同能力插件。
 *
 * 每段只在**服务可读**时让出；缺席（含 fiber FAILED）不让出。
 * @param read 服务读法；`undefined` = 宿主没有 `get` 面，按"全都缺席"处理
 * @param log 让出提示的落点；只在**首次**读到该服务时打一条
 * @param seen 已提示过的段（由调用方持有）：**必填**——给了默认值就等于每次调用换一份新表，
 *   「只提示一次」会静默失效，而日志重复本身不会让任何用例失败。
 * @param own 本包自供的服务值（服务名 → 值）：**必填**——同值不算「同能力插件」，否则本包会给自己让出；
 *   给默认空表会让这条判据在调用方漏传时静默失效。
 */
export function yieldedSegmentsOf(
  read: ServiceRead | undefined,
  log: StateLog,
  seen: Set<SentinelSegment>,
  own: ReadonlyMap<string, unknown>,
): SentinelSegment[] {
  const yielded: SentinelSegment[] = [];
  for (const segment of SENTINEL_SEGMENTS) {
    const { service, pkg } = LEGACY_OF[segment];
    const value = read?.(service);
    if (value !== undefined && own.get(service) !== value) {
      yielded.push(segment);
      if (!seen.has(segment)) {
        seen.add(segment);
        log.warn(`[sentinel] ${segment} yields to a coexisting plugin ${pkg}`);
      }
    }
  }
  return yielded;
}

/** 四段计数：总览页与 `state()` 共用一份形状。 */
export interface SentinelState {
  readonly guard: { readonly denied: number; readonly byRule: Record<string, number> };
  readonly gate: {
    readonly runs: number;
    readonly fails: number;
    /** 最近一次手动门禁批次的结果；从未手动运行过为 null。 */
    readonly lastManual: ManualGateState | null;
  };
  readonly rescue: {
    readonly resumptions: number;
    readonly maxTokensContinues: number;
    readonly reasks: number;
  };
  readonly lessons: { readonly armed: number; readonly injected: number };
  /** 宿主 `tools/result` 的最终结果：一次执行只计一次，失败原因不在这一层归因。 */
  readonly results: {
    readonly total: number;
    readonly succeeded: number;
    readonly failed: number;
  };
  readonly yielded: string[];
}

/** 中断恢复侧三种注入的计数口径：与 `RunKind` 同形，避免调用点各拼一份字符串。 */
export type RescueCount = "resume" | "continue" | "reask";

export interface SentinelCounters {
  /** 门禁批次跑完一条门禁：`passed` 为假时同时计一次失败。 */
  readonly noteGate: (passed: boolean) => void;
  /** 最近一次手动门禁批次的状态变化（起飞、通过或未通过）。 */
  readonly noteManual: (value: ManualGateState) => void;
  /** 中断恢复侧注入一次（按种类计）。 */
  readonly noteRescue: (kind: RescueCount) => void;
  /** 经验侧最近一次的 armed 条数与实际注入条数。 */
  readonly noteLessons: (armed: number, injected: number) => void;
  /** 宿主交回一次最终工具结果：`isError` 为真时同时计一次失败。 */
  readonly noteResult: (isError: boolean) => void;
  /** 实时读取一张快照（`yielded` 每次重判：同能力插件可能中途装载或卸载）。 */
  readonly state: () => SentinelState;
}

/** 守卫面的读数来源：默认取 `judge-stats` 的 deny 档命中表。 */
export type GuardCounterOf = () => SentinelState["guard"];

export interface CountersOptions {
  /** 守卫计数读法；缺省读进程内 `judge-stats` 的 deny 档。 */
  readonly guardOf?: GuardCounterOf;
  /** 让出段读法；缺省不判让出（没有 `ctx.get` 的替身宿主）。 */
  readonly yieldedOf?: () => readonly SentinelSegment[];
}

/** 命中表折成总览页要的两项；缺席键（读到旧快照时的空洞）不计入。 */
export function guardFromHits(
  hits: Readonly<Record<string, number | undefined>>,
): SentinelState["guard"] {
  const byRule: Record<string, number> = {};
  let denied = 0;
  for (const [rule, value] of Object.entries(hits)) {
    if (value !== undefined) {
      byRule[rule] = value;
      denied += value;
    }
  }
  return { denied, byRule };
}

/** `judge-stats` 的 deny 档折成总览页要的两项。 */
function guardFromStats(): SentinelState["guard"] {
  return guardFromHits(statsSnapshot().hits);
}

/**
 * 建一份四段计数器。
 *
 * 这一层刻意不缓存读数：`state()` 每次现折，计数表本身只是个位数量级的整数。
 */
export function createSentinelCounters(options: CountersOptions = {}): SentinelCounters {
  const gate = { runs: 0, fails: 0 };
  let lastManual: ManualGateState | null = null;
  const rescue = { resumptions: 0, maxTokensContinues: 0, reasks: 0 };
  const lessons = { armed: 0, injected: 0 };
  const results = { total: 0, succeeded: 0, failed: 0 };
  const guardOf = options.guardOf ?? guardFromStats;
  // 表驱动而不是一串 if：RescueCount 新增种类时这里缺键会在编译期报错。
  const bumpRescue = {
    resume: (): void => {
      rescue.resumptions += 1;
    },
    continue: (): void => {
      rescue.maxTokensContinues += 1;
    },
    reask: (): void => {
      rescue.reasks += 1;
    },
  } satisfies Record<RescueCount, () => void>;
  return {
    noteGate: (passed: boolean): void => {
      gate.runs += 1;
      if (!passed) {
        gate.fails += 1;
      }
    },
    noteManual: (value: ManualGateState): void => {
      lastManual = { ...value };
    },
    noteRescue: (kind: RescueCount): void => {
      bumpRescue[kind]();
    },
    noteLessons: (armed: number, injected: number): void => {
      lessons.armed = armed;
      lessons.injected = injected;
    },
    noteResult: (isError: boolean): void => {
      results.total += 1;
      if (isError) {
        results.failed += 1;
      } else {
        results.succeeded += 1;
      }
    },
    state: (): SentinelState => ({
      guard: guardOf(),
      gate: {
        runs: gate.runs,
        fails: gate.fails,
        lastManual: lastManual === null ? null : { ...lastManual },
      },
      rescue: { ...rescue },
      lessons: { ...lessons },
      results: { ...results },
      yielded: options.yieldedOf === undefined ? [] : [...options.yieldedOf()],
    }),
  };
}
