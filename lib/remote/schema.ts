// lib/remote/schema.ts —— 数据面的方法表与线上形状（宿主与客户端两侧共用）。
//
// 运行期零导入是硬约束：客户端产物与宿主产物各自内联一份 lib/，形状放在这个叶子上，两边引的是
// 同一份声明，而 `import type` 对任一产物的字节数贡献为零。

import type { SessionAutoResumeView } from "@deepseek-ai/dsh-session-auto-resume/types";

import type { ManualGateState } from "../gate/types.ts";
import type { RuleDetailReplyOrFailure, RuleView } from "../lessons/rules-shape.ts";

/** 数据面命名空间：`TypertRemoteService` 的 serviceKey 与 wire 命名空间同值。 */
export const SENTINEL_NAMESPACE = "sentinel";

/** 四段的线上标识；顺序即总览页与让出列表的展示顺序。 */
export const SENTINEL_SEGMENT_IDS = ["guard", "gate", "rescue", "lessons"] as const;

export type SentinelSegmentId = (typeof SENTINEL_SEGMENT_IDS)[number];

/** 段的起停开关落在哪个设置键上：只有这四个可经 `toggle` 写（其余 36 键不在数据面开写入接口）。 */
export const TOGGLE_KEY_OF: Readonly<Record<SentinelSegmentId, string>> = {
  guard: "guardEnabled",
  gate: "gateEnabled",
  rescue: "rescueEnabled",
  lessons: "lessonsEnabled",
};

/** 一个方法在 wire 上的形态：`stream` 的方法多收一个末尾取消参 `signal`。 */
export type SentinelMethodMode = "unary" | "stream";

/** 方法名清单：顺序即类内的声明顺序，客户端调用点与测试按它逐行比对。 */
export const SENTINEL_METHOD_NAMES = [
  "cancel",
  "lessonAction",
  "lessonDetail",
  "reask",
  "restore",
  "restoreDecide",
  "resume",
  "rules",
  "run",
  "state",
  "stats",
  "toggle",
] as const;

/** 方法名的字面量类型：拼写错一个在编译期就红。 */
export type SentinelMethodName = (typeof SENTINEL_METHOD_NAMES)[number];

export interface SentinelMethodSpec {
  readonly name: SentinelMethodName;
  readonly mode: SentinelMethodMode;
}

/** 方法表：12 个，顺序与方法名清单一致（`remoteMethods` 按声明顺序回报）。 */
export const SENTINEL_METHODS = [
  { name: "cancel", mode: "unary" },
  { name: "lessonAction", mode: "unary" },
  { name: "lessonDetail", mode: "unary" },
  { name: "reask", mode: "unary" },
  { name: "restore", mode: "stream" },
  { name: "restoreDecide", mode: "unary" },
  { name: "resume", mode: "unary" },
  { name: "rules", mode: "unary" },
  { name: "run", mode: "unary" },
  { name: "state", mode: "unary" },
  { name: "stats", mode: "unary" },
  { name: "toggle", mode: "unary" },
] as const satisfies readonly SentinelMethodSpec[];

/** 拒绝回执的码面：客户端只按 `code` 选文案，`status` 供网关与日志读。 */
export type SentinelRefusalCode =
  | "BAD_ARGS"
  | "UNKNOWN_SEGMENT"
  | "NOT_FOUND"
  | "CONFLICT"
  | "NO_SERVICE"
  | "DISABLED"
  | "BUSY"
  | "UNAVAILABLE";

/** 拒绝是以**数据**回执的，不是 throw：网关只在高阶故障时折成 error 分支。 */
export interface SentinelRefusal {
  readonly ok: false;
  readonly code: SentinelRefusalCode;
  readonly status: 400 | 404 | 409 | 503;
}

/** 门禁计数：总览与统计共用的那一档读数。 */
export interface SentinelGateCountsView {
  readonly runs: number;
  readonly fails: number;
}

/** 四段计数与最终工具结果（`state` 的载荷；与编排层 `SentinelState` 逐字段同形）。 */
export interface SentinelStateView {
  readonly guard: { readonly denied: number; readonly byRule: Readonly<Record<string, number>> };
  readonly gate: SentinelGateCountsView & { readonly lastManual: ManualGateState | null };
  readonly rescue: {
    readonly resumptions: number;
    readonly maxTokensContinues: number;
    readonly reasks: number;
  };
  readonly lessons: { readonly armed: number; readonly injected: number };
  readonly results: {
    readonly total: number;
    readonly succeeded: number;
    readonly failed: number;
  };
  readonly yielded: readonly string[];
  /** 运行期配置里的部署值（非 volatile，宿主不把它们投影到设置表单快照）。 */
  readonly deployment: {
    readonly maxRootDepth: number;
    readonly gateStdoutMaxBytes: number;
    readonly digestTimeoutMs: number;
    readonly decayIntervalMs: number;
    readonly maxInjectedRules: number;
  };
}

/** `stats` 的载荷：四段读数与最终工具结果（经验段另给规则状态分布与流水条数）。 */
export interface SentinelStatsView {
  readonly lessons: {
    readonly rules: Readonly<Record<string, number>>;
    readonly count: number;
  };
  readonly guard: SentinelStateView["guard"];
  readonly gate: SentinelGateCountsView;
  readonly rescue: SentinelStateView["rescue"];
  readonly results: SentinelStateView["results"];
}

/** `run` 的入参：只支持门禁一段，且必须点名会话（找不到 agent 就无从取材）。 */
export interface RunRequest {
  readonly segment?: unknown;
  readonly sessionId?: unknown;
}

/** `run` 的成功回执：`started` 表示批次已 detached 起飞，完成与否由下一轮 `state` 反映。 */
export interface RunReply {
  readonly ok: true;
  readonly started: boolean;
  readonly cwd: string;
  readonly runId: string;
}

/** `cancel` 的入参：中断恢复段的一次待办/挂起快照取消。 */
export interface CancelRequest {
  readonly segment?: unknown;
  readonly sessionId?: unknown;
}

export interface CancelReply {
  readonly ok: true;
  readonly cancelled: boolean;
}

/** `toggle` 的入参：段名 + 目标状态（缺 `enabled` 视为参数不合法，不做「反一下」）。 */
export interface ToggleRequest {
  readonly segment?: unknown;
  readonly enabled?: unknown;
}

export interface ToggleReply {
  readonly ok: true;
  readonly enabled: boolean;
}

/** `resume` 的入参：`sessionId` 手动补一次中断恢复注入；`reconnect: true` 改为补发全部挂起快照。
 *  `turn` 省略时取会话最后一次 `turn/start` 的回合号；只有读不到回合日志时才回 0
 *  （prefire 用它判断排期后是否又开了新回合）。 */
export interface ResumeRequest {
  readonly sessionId?: unknown;
  readonly turn?: unknown;
  readonly reconnect?: unknown;
}

/** 手动档回 `scheduled`，重连档回这次真正重新挂上定时器的条数。 */
export type ResumeReply =
  | { readonly ok: true; readonly scheduled: boolean }
  | { readonly ok: true; readonly restored: number };

/** `reask` 的入参：停掉本轮并把 `text` 重新问一遍；`requestId` 由调用方给，重试复用同一个。 */
export interface ReaskRequest {
  readonly sessionId?: unknown;
  readonly text?: unknown;
  readonly requestId?: unknown;
}

/** `reask` 的成功回执：`duplicate` 表示这条 `requestId` 已经发过；`warning` 只在取消失败
 *  或唤醒消息摘不掉、但重问已排上时出现。 */
export interface ReaskReply {
  readonly ok: true;
  readonly duplicate?: true;
  readonly warning?: "cancel-failed" | "wake-remove-failed";
}

/** `lessonAction` 的入参：`action` 故意收 string，拼错的动作名要在回执里显形。 */
export interface LessonActionRequest {
  readonly id?: unknown;
  readonly action?: unknown;
  readonly statement?: unknown;
}

/** `lessonAction` 的成功回执：`state` 是动作落定后的规则状态，`revision` 是规则库修订号。 */
export interface LessonActionReply {
  readonly ok: true;
  readonly state: string;
  readonly revision: number;
}

/** `lessonDetail` 的入参：`cursor` 是已取到的证据条数（0/缺省 = 最新一页）。 */
export interface LessonDetailRequest {
  readonly id?: unknown;
  readonly cursor?: unknown;
}

/** `restore` 的入参：目前只有 `watch` 一档（官方恢复队列的整帧视图）。 */
export interface RestoreRequest {
  readonly op?: unknown;
}

/** `restoreDecide` 的入参：与官方 `SessionAutoResumeDecision` 同形。 */
export interface RestoreDecideRequest {
  readonly resume?: unknown;
  readonly dismiss?: unknown;
  readonly acknowledge?: unknown;
}

export interface RestoreDecideReply {
  readonly ok: true;
}

/** `rules` 的入参：省略 `project` 即整库。 */
export interface RulesRequest {
  readonly project?: unknown;
}

export interface RulesReply {
  readonly ok: true;
  readonly rules: readonly RuleView[];
}

/** `restore` 流的一帧：官方恢复队列视图，或被拒绝的一帧。 */
export type RestoreFrame = SessionAutoResumeView | SentinelRefusal;

/** 无入参方法的请求位：写成 `undefined` 而不是省略，让 12 条形状保持同一张表。 */
type NoRequest = undefined;

/** 12 个方法的请求与回执形状。新增方法必须同时改这张表，漏一个由下面的覆盖判据在编译期拦下。 */
export interface SentinelWirePayloads {
  readonly cancel: {
    readonly request: CancelRequest;
    readonly reply: CancelReply | SentinelRefusal;
  };
  readonly lessonAction: {
    readonly request: LessonActionRequest;
    readonly reply: LessonActionReply | SentinelRefusal;
  };
  readonly lessonDetail: {
    readonly request: LessonDetailRequest;
    readonly reply: RuleDetailReplyOrFailure | SentinelRefusal;
  };
  readonly reask: { readonly request: ReaskRequest; readonly reply: ReaskReply | SentinelRefusal };
  readonly restore: { readonly request: RestoreRequest; readonly reply: RestoreFrame };
  readonly restoreDecide: {
    readonly request: RestoreDecideRequest;
    readonly reply: RestoreDecideReply | SentinelRefusal;
  };
  readonly resume: {
    readonly request: ResumeRequest;
    readonly reply: ResumeReply | SentinelRefusal;
  };
  readonly rules: { readonly request: RulesRequest; readonly reply: RulesReply | SentinelRefusal };
  readonly run: { readonly request: RunRequest; readonly reply: RunReply | SentinelRefusal };
  readonly state: { readonly request: NoRequest; readonly reply: SentinelStateView };
  readonly stats: { readonly request: NoRequest; readonly reply: SentinelStatsView };
  readonly toggle: {
    readonly request: ToggleRequest;
    readonly reply: ToggleReply | SentinelRefusal;
  };
}

type BothNever<Left extends never, Right extends never> = readonly [Left, Right];

/** 编译期覆盖判据：方法名清单与载荷表必须互为子集。 */
export type SentinelWireCoverage = BothNever<
  Exclude<SentinelMethodName, keyof SentinelWirePayloads>,
  Exclude<keyof SentinelWirePayloads, SentinelMethodName>
>;
