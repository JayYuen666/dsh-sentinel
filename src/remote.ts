// src/remote.ts —— 客户端读面：官方 Typert Remote 的 descriptor、请求形状与应答窄化。
//
// 宿主部分的注册键与线上形状住在 `lib/remote/schema.ts`（那里是 12 个方法名的唯一真源）。
// 客户端不 import `lib/remote/service.ts`：它引 cordis 与 typert 的宿主面，bundle 里不该出现。
// 应答用 zod 再验一遍：字段改名或类型漂移当场变成「拿不到」，页面画可读状态而不是空白。

import type { InvocationDescriptor, TypertCodec } from "@deepseek-ai/dsh-typert-protocol";
import type { SessionAutoResumeView } from "@deepseek-ai/dsh-session-auto-resume/types";
import {
  errorText,
  isRecord,
  parseOrThrow,
  remoteMounterOf,
  remoteServiceKey,
} from "@jayyuen66/dsh-plugin-shared/client";
import type { RemoteHost, RemoteMounter } from "@jayyuen66/dsh-plugin-shared/client";
import { z } from "zod";
import {
  SENTINEL_METHODS,
  SENTINEL_NAMESPACE,
  SENTINEL_SEGMENT_IDS,
  type CancelReply,
  type LessonActionReply,
  type LessonActionRequest,
  type ReaskReply,
  type ResumeReply,
  type RestoreDecideReply,
  type RestoreDecideRequest,
  type RunReply,
  type SentinelMethodMode,
  type SentinelMethodSpec,
  type SentinelRefusal,
  type SentinelSegmentId,
  type SentinelStateView,
  type SentinelStatsView,
  type ToggleReply,
} from "../lib/remote/schema.ts";
import { RULE_REMOTE_ACTIONS } from "../lib/lessons/rules-shape.ts";
import type { RuleDetailReplyOrFailure, RuleView } from "../lib/lessons/rules-shape.ts";

/** 本包的 bundle 包名：descriptor 的 id 前缀与 `plugins.bundle.config` 的槽 key 都用它。 */
export const SENTINEL_PACKAGE_NAME = "@jayyuen66/dsh-sentinel";

/** 宿主网关挂上来的命名空间服务键（`remote:` + 命名空间），构造收口到 shared。 */
export const SENTINEL_SERVICE_KEY = remoteServiceKey(SENTINEL_NAMESPACE);

/* ── 请求形状 ── */

/** 一档请求：`symbol` 是 descriptor 上的线上类型标识，`shape` 是运行期判据。 */
interface RequestCodec {
  readonly symbol: string;
  readonly shape: z.ZodType<Record<string, unknown>>;
}

type MethodName = (typeof SENTINEL_METHODS)[number]["name"];
type RequestMethodName = Exclude<MethodName, "state" | "stats">;

const SEGMENT_LITERAL = z.enum(SENTINEL_SEGMENT_IDS);

/* 只列请求里必须存在的那几位；可选位缺席时宿主按默认值处理，不退回 BAD_ARGS。 */
const REQUEST_CODECS: Readonly<Record<RequestMethodName, RequestCodec>> = {
  cancel: {
    symbol: "cancel-request",
    shape: z.object({ segment: z.literal("rescue"), sessionId: z.string() }),
  },
  lessonAction: {
    symbol: "lesson-action-request",
    shape: z.object({
      id: z.string(),
      action: z.enum(RULE_REMOTE_ACTIONS),
      statement: z.string().optional(),
    }),
  },
  lessonDetail: {
    symbol: "lesson-detail-request",
    shape: z.object({ id: z.string(), cursor: z.number().optional() }),
  },
  reask: {
    symbol: "reask-request",
    shape: z.object({ sessionId: z.string(), text: z.string(), requestId: z.string() }),
  },
  resume: {
    symbol: "resume-request",
    shape: z.union([
      z.object({ sessionId: z.string(), turn: z.number().optional() }),
      z.object({ reconnect: z.literal(true) }),
    ]),
  },
  restore: {
    symbol: "restore-request",
    shape: z.object({ op: z.literal("watch") }),
  },
  restoreDecide: {
    symbol: "restore-decide-request",
    shape: z.object({
      resume: z.array(z.string()),
      dismiss: z.array(z.string()),
      acknowledge: z.array(z.string()).optional(),
    }),
  },
  rules: {
    symbol: "rules-request",
    shape: z.object({ project: z.string().optional() }),
  },
  run: {
    symbol: "run-request",
    shape: z.object({ segment: z.literal("gate"), sessionId: z.string() }),
  },
  toggle: {
    symbol: "toggle-request",
    shape: z.object({ segment: SEGMENT_LITERAL, enabled: z.boolean() }),
  },
};

/** 无参方法不登记请求形状；新增方法漏登记会在类型层报出来。 */
function requestCodecOf(name: MethodName): RequestCodec | undefined {
  return name === "state" || name === "stats" ? undefined : REQUEST_CODECS[name];
}

function codecOf(request: RequestCodec): TypertCodec {
  return {
    mode: "strict",
    typeSymbol: `${SENTINEL_PACKAGE_NAME}#${request.symbol}`,
    create: () => ({
      parse(value: unknown): Record<string, unknown> {
        return parseOrThrow(request.shape, value, z.prettifyError);
      },
    }),
  };
}

/** 一条方法的 descriptor：流方法多两位（线模式与取消参），其余一位不差。 */
function descriptorOf(spec: SentinelMethodSpec): InvocationDescriptor {
  const request = requestCodecOf(spec.name);
  const mode: SentinelMethodMode = spec.mode;
  const base: InvocationDescriptor = {
    id: `${SENTINEL_PACKAGE_NAME}#${SENTINEL_NAMESPACE}/${spec.name}`,
    service: SENTINEL_NAMESPACE,
    namespace: SENTINEL_NAMESPACE,
    method: spec.name,
    invocation: { kind: "direct" },
    parameters:
      request === undefined
        ? []
        : [{ name: "request", wire: "request", source: "json", codec: codecOf(request) }],
    result: { mode: "src-json" },
  };
  if (mode !== "stream") {
    return base;
  }
  return { ...base, mode, cancellation: { parameter: "signal" } };
}

/** 12 个方法的 descriptor，顺序与 `SENTINEL_METHODS` 一致。 */
export const SENTINEL_DESCRIPTORS: readonly InvocationDescriptor[] = SENTINEL_METHODS.map((spec) =>
  descriptorOf(spec),
);

/* ── 应答形状 ── */

/**
 * 线上形状：把「可缺键」逐层摊成「键在而值可为 undefined」。
 *
 * zod 的 `.optional()` 推断出的正是后者，而 `exactOptionalPropertyTypes` 下它与接口里的 `key?: T`
 * 不同型。JSON 装不下 undefined，所以解出来的对象不会真有这种键——这层差异只活在类型上。
 * 条件类型会分布到联合，`A | B` 因此各自摊一遍，不会退化成公共键。
 */
export type Wire<Value> = Value extends readonly unknown[]
  ? { readonly [Key in keyof Value]: Wire<Value[Key]> }
  : Value extends object
    ? {
        readonly [Key in keyof Value]: undefined extends Value[Key]
          ? Wire<Value[Key]> | undefined
          : Wire<Value[Key]>;
      }
    : Value;

const TEXT = z.string();
const COUNT = z.int().min(0);
const COUNT_RECORD = z.record(TEXT, COUNT);
const STATUS_BAD = z.literal(400);
const STATUS_MISSING = z.literal(404);
const STATUS_CONFLICT = z.literal(409);
const STATUS_FAILED = z.literal(500);
const DETAIL_STATUS = z.union([STATUS_BAD, STATUS_MISSING, STATUS_FAILED]);
const STATUS_UNAVAILABLE = z.literal(503);
const REFUSAL_CODE = z.enum([
  "BAD_ARGS",
  "UNKNOWN_SEGMENT",
  "NOT_FOUND",
  "CONFLICT",
  "NO_SERVICE",
  "DISABLED",
  "BUSY",
  "UNAVAILABLE",
]);
const REFUSAL_STATUS = z.union([STATUS_BAD, STATUS_MISSING, STATUS_CONFLICT, STATUS_UNAVAILABLE]);

const MANUAL_GATE_STATE = z.object({
  runId: TEXT,
  state: z.enum(["running", "passed", "failed"]),
  command: TEXT.optional(),
  problem: z.enum(["code-failure", "not-run"]).optional(),
});
const GATE_COUNTS = z.object({ runs: COUNT, fails: COUNT });

const STATE_SHAPE: z.ZodType<SentinelStateView> = z.object({
  guard: z.object({ denied: COUNT, byRule: COUNT_RECORD }),
  gate: z.object({
    runs: COUNT,
    fails: COUNT,
    lastManual: MANUAL_GATE_STATE.nullable(),
  }),
  rescue: z.object({ resumptions: COUNT, maxTokensContinues: COUNT, reasks: COUNT }),
  lessons: z.object({ armed: COUNT, injected: COUNT }),
  results: z.object({ total: COUNT, succeeded: COUNT, failed: COUNT }),
  yielded: z.array(TEXT),
  deployment: z.object({
    maxRootDepth: COUNT,
    gateStdoutMaxBytes: COUNT,
    digestTimeoutMs: COUNT,
    decayIntervalMs: COUNT,
    maxInjectedRules: COUNT,
  }),
});

const STATS_SHAPE: z.ZodType<SentinelStatsView> = z.object({
  lessons: z.object({ rules: COUNT_RECORD, count: COUNT }),
  guard: z.object({ denied: COUNT, byRule: COUNT_RECORD }),
  gate: GATE_COUNTS,
  rescue: z.object({ resumptions: COUNT, maxTokensContinues: COUNT, reasks: COUNT }),
  results: z.object({ total: COUNT, succeeded: COUNT, failed: COUNT }),
});

const REFUSAL_SHAPE: z.ZodType<SentinelRefusal> = z.object({
  ok: z.literal(false),
  code: REFUSAL_CODE,
  status: REFUSAL_STATUS,
});

const RULE_STATUS = z.enum(["candidate", "armed", "demoted", "rejected", "archived"]);
const RULE_ORIGIN = z.enum(["threshold", "lessons-digest", "manual"]);

const RULE_SHAPE: z.ZodType<Wire<RuleView>> = z.object({
  id: TEXT,
  project: TEXT,
  cwd: TEXT.optional(),
  category: TEXT,
  signature: TEXT,
  statement: TEXT,
  status: RULE_STATUS,
  createdAt: z.number(),
  updatedAt: z.number(),
  armedAt: z.number().optional(),
  occurrences: COUNT,
  sources: z.array(TEXT),
  violation: COUNT,
  suppressed: COUNT,
  samples: COUNT,
  recurrences: COUNT,
  lastSeenAt: z.number().optional(),
  lastViolationAt: z.number().optional(),
  lastSuppressedAt: z.number().optional(),
  origin: RULE_ORIGIN,
  undeterminable: z.boolean(),
});

const RULES_SHAPE: z.ZodType<Wire<RuleView[]>> = z.array(RULE_SHAPE);

const EVIDENCE_SHAPE = z.object({
  ts: z.number(),
  source: TEXT,
  detail: TEXT,
  signature: TEXT.optional(),
});

const DETAIL_OK_SHAPE = z.object({
  ok: z.literal(true),
  id: TEXT,
  evidence: z.array(EVIDENCE_SHAPE),
  nextCursor: z.number().nullable(),
});

const DETAIL_FAILURE_SHAPE = z.object({
  ok: z.literal(false),
  error: TEXT,
  status: DETAIL_STATUS,
});

const RULE_DETAIL_SHAPE: z.ZodType<Wire<RuleDetailReplyOrFailure>> = z.union([
  DETAIL_OK_SHAPE,
  DETAIL_FAILURE_SHAPE,
  REFUSAL_SHAPE,
]);

/* 逐方法的成功回执与拒绝共用一条读法：先认拒绝，再认成功。 */
const CANCEL_SHAPE: z.ZodType<CancelReply | SentinelRefusal> = z.union([
  z.object({ ok: z.literal(true), cancelled: z.boolean() }),
  REFUSAL_SHAPE,
]);

const RUN_SHAPE: z.ZodType<RunReply | SentinelRefusal> = z.union([
  z.object({
    ok: z.literal(true),
    started: z.boolean(),
    cwd: TEXT,
    runId: TEXT,
  }),
  REFUSAL_SHAPE,
]);

const RESUME_SHAPE: z.ZodType<ResumeReply | SentinelRefusal> = z.union([
  z.object({ ok: z.literal(true), scheduled: z.boolean() }),
  z.object({ ok: z.literal(true), restored: COUNT }),
  REFUSAL_SHAPE,
]);

const TOGGLE_SHAPE: z.ZodType<ToggleReply | SentinelRefusal> = z.union([
  z.object({ ok: z.literal(true), enabled: z.boolean() }),
  REFUSAL_SHAPE,
]);

const LESSON_ACTION_SHAPE: z.ZodType<LessonActionReply | SentinelRefusal> = z.union([
  z.object({ ok: z.literal(true), state: TEXT, revision: z.number() }),
  REFUSAL_SHAPE,
]);

const RESTORE_DECIDE_SHAPE: z.ZodType<RestoreDecideReply | SentinelRefusal> = z.union([
  z.object({ ok: z.literal(true) }),
  REFUSAL_SHAPE,
]);

const REASK_WARNING = z.union([z.literal("cancel-failed"), z.literal("wake-remove-failed")]);

const REASK_SHAPE: z.ZodType<Wire<ReaskReply> | SentinelRefusal> = z.union([
  z.object({
    ok: z.literal(true),
    duplicate: z.literal(true).optional(),
    warning: REASK_WARNING.optional(),
  }),
  REFUSAL_SHAPE,
]);

/* ── 通道 ── */

/** 宿主部分认得的命名空间：只验「十二个都在」，形状由应答侧兜。 */
interface SentinelNamespace {
  readonly cancel: (request: unknown) => Promise<unknown>;
  readonly lessonAction: (request: unknown) => Promise<unknown>;
  readonly lessonDetail: (request: unknown) => Promise<unknown>;
  readonly reask: (request: unknown) => Promise<unknown>;
  /** 官方恢复流的帧类型由官方包声明：网关按宿主侧方法表解码，客户端不再二次断言。 */
  readonly restore: (
    request: unknown,
    signal: AbortSignal,
  ) => AsyncIterable<SessionAutoResumeView | SentinelRefusal>;
  readonly restoreDecide: (request: unknown) => Promise<unknown>;
  readonly resume: (request: unknown) => Promise<unknown>;
  readonly rules: (request: unknown) => Promise<unknown>;
  readonly run: (request: unknown) => Promise<unknown>;
  readonly state: () => Promise<unknown>;
  readonly stats: () => Promise<unknown>;
  readonly toggle: (request: unknown) => Promise<unknown>;
}

const NAMESPACE_METHODS = [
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

const isNamespace = (value: unknown): value is SentinelNamespace =>
  isRecord(value) && NAMESPACE_METHODS.every((name) => typeof value[name] === "function");

const isResumeView = (value: unknown): value is SessionAutoResumeView =>
  isRecord(value) &&
  typeof value["previousRun"] === "string" &&
  typeof value["selectionLimit"] === "number" &&
  Array.isArray(value["items"]) &&
  Array.isArray(value["earlierRuns"]);

/** 一帧流视图：`accept()` 告诉网关这帧已消费，不调用就会在重连时重放。 */
interface StreamFrame<Item> {
  readonly value: Item;
  readonly accept: () => void;
}

/** 客户端流通道（官方 `ctx.remote` 的结构投影；缺席时恢复页只画一句说明）。 */
interface StreamChannel<Item> extends AsyncIterable<StreamFrame<Item>> {
  readonly dispose: () => Promise<void>;
}

/** 官方 `ctx.remote.$stream` 的入参：`open` 交回的就是命名空间上的流方法本身（只收 signal）。 */
interface StreamHost {
  readonly $stream: (options: {
    readonly name: string;
    readonly open: (signal: AbortSignal) => AsyncIterable<SessionAutoResumeView | SentinelRefusal>;
    readonly ended: (accepted: boolean) => Error;
  }) => StreamChannel<SessionAutoResumeView | SentinelRefusal>;
}

const isStreamHost = (value: unknown): value is StreamHost =>
  isRecord(value) && typeof value["$stream"] === "function";

/** 解一层 `RemoteResult`：网关只在传输层故障时折成 error 分支，业务拒绝是 ok 的 value。 */
function unwrap(raw: unknown): unknown {
  if (!isRecord(raw) || typeof raw["ok"] !== "boolean") {
    throw new TypeError("Typert Remote 应答不是 RemoteResult：缺少布尔字段 ok");
  }
  if (raw["ok"]) {
    if (!("value" in raw)) {
      throw new TypeError("Typert Remote 应答的 ok 分支缺 value 字段");
    }
    return raw["value"];
  }
  const { error } = raw;
  if (
    !isRecord(error) ||
    typeof error["code"] !== "string" ||
    typeof error["message"] !== "string"
  ) {
    throw new TypeError("Typert Remote 应答的 error 分支缺 code/message");
  }
  throw new Error(`${error["code"]}: ${error["message"]}`);
}

/** 按形状验一档应答；不合形状回 undefined（页面画「拿不到」，不猜）。 */
function parsed<Value>(shape: z.ZodType<Value>, value: unknown): Value | undefined {
  const outcome = shape.safeParse(value);
  return outcome.success ? outcome.data : undefined;
}

/** 落在客户端手里的规则形状：可缺键摊成「键在而值可为 undefined」（与页面读到的一致）。 */
export type RemoteRuleView = Wire<RuleView>;

/** 客户端规则清单应答：`rules` 与单条规则共用同一套线上窄化。 */
export interface RemoteRulesReply {
  readonly ok: true;
  readonly rules: readonly RemoteRuleView[];
}

/** 落在客户端手里的证据回执。 */
export type RemoteRuleDetail = Wire<RuleDetailReplyOrFailure>;

/** 读面：undefined 只表示「应答形状对不上」，页面据此画可读状态；网关故障以 Error 抛出，
 *  由页面画成具体原因。 */
export interface SentinelReader {
  /** 网关故障（挂载失败、命名空间缺席、传输层 error）会 reject：页面负责把它画成具体原因，
   *  返回 `undefined` 只表示应答形状不符合契约。 */
  readonly state: () => Promise<SentinelStateView | undefined>;
  readonly stats: () => Promise<SentinelStatsView | undefined>;
  /** 规则库存：成功、拒绝原样回传；undefined 只表示应答形状不符合契约。 */
  readonly rules: (project?: string) => Promise<RemoteRulesReply | SentinelRefusal | undefined>;
  readonly lessonDetail: (id: string, cursor?: number) => Promise<RemoteRuleDetail | undefined>;
  readonly lessonAction: (
    request: LessonActionRequest,
  ) => Promise<LessonActionReply | SentinelRefusal | undefined>;
  readonly run: (sessionId: string) => Promise<RunReply | SentinelRefusal | undefined>;
  readonly cancel: (sessionId: string) => Promise<CancelReply | SentinelRefusal | undefined>;
  readonly toggle: (
    segment: SentinelSegmentId,
    enabled: boolean,
  ) => Promise<ToggleReply | SentinelRefusal | undefined>;
  readonly resume: (sessionId: string) => Promise<ResumeReply | SentinelRefusal | undefined>;
  /** 连接恢复后让宿主把挂起快照按原 fireAt 重新排上；回这次真正恢复的条数。 */
  readonly reconnect: () => Promise<number | undefined>;
  readonly reask: (
    sessionId: string,
    text: string,
    requestId: string,
  ) => Promise<Wire<ReaskReply> | SentinelRefusal | undefined>;
  readonly decide: (
    decision: RestoreDecideRequest,
  ) => Promise<RestoreDecideReply | SentinelRefusal | undefined>;
  /** 订阅官方恢复队列的整帧视图；返回撤销函数，通道缺席时回 null。
   *
   *  通道断了或断开失败都走 `onError`：读面上要能看见「为什么没有帧」，只写控制台等于没有。 */
  readonly watch: (
    onView: (view: SessionAutoResumeView) => void,
    onError: (message: string) => void,
    onUnavailable?: () => void,
  ) => (() => void) | null;
}

/** 断开一条流通道；断开失败交给读面（`onError`），不在这里静默咽下。 */
async function closeChannel<Chunk>(
  channel: StreamChannel<Chunk> | null,
  onError: (message: string) => void,
): Promise<void> {
  try {
    await channel?.dispose();
  } catch (error: unknown) {
    onError(errorText(error));
  }
}

/** 重连档的回执只认 restored；其余形状交给调用方按「读不出来」处理。 */
function restoredCountOf(value: unknown): number | undefined {
  const reply = parsed(RESUME_SHAPE, value);
  return reply !== undefined && reply.ok && "restored" in reply ? reply.restored : undefined;
}

/** 规则库存的应答带一层 ok/rules 信封；拒绝回执原样回传，其余形状不符返回 undefined。 */
function rulesOf(value: unknown): RemoteRulesReply | SentinelRefusal | undefined {
  const refusal = parsed(REFUSAL_SHAPE, value);
  if (refusal !== undefined) {
    return refusal;
  }
  const cards = isRecord(value) && value["ok"] === true ? value["rules"] : undefined;
  const rules = parsed(RULES_SHAPE, cards);
  return rules === undefined ? undefined : { ok: true, rules };
}

function rulesReaderOf(
  ask: (invoke: (namespace: SentinelNamespace) => Promise<unknown>) => Promise<unknown>,
): (project?: string) => Promise<RemoteRulesReply | SentinelRefusal | undefined> {
  return async (project) =>
    rulesOf(await ask((namespace) => namespace.rules(project === undefined ? {} : { project })));
}

function buildReader(
  ctx: RemoteHost,
  remote: RemoteMounter,
  host: StreamHost | undefined,
): SentinelReader {
  let mounted: Promise<unknown> | undefined;
  const namespaceOf = async (): Promise<SentinelNamespace> => {
    mounted ??= remote.$mount({
      package: SENTINEL_PACKAGE_NAME,
      descriptors: SENTINEL_DESCRIPTORS,
    });
    try {
      await mounted;
    } catch (error) {
      mounted = undefined;
      throw error;
    }
    const namespace = ctx.get?.(SENTINEL_SERVICE_KEY, false);
    if (!isNamespace(namespace)) {
      throw new Error(`${SENTINEL_SERVICE_KEY} 未提供：宿主网关没有挂上这个命名空间`);
    }
    return namespace;
  };
  // 网关故障（挂载失败、命名空间缺席、传输层 error、应答不成形）一律抛出：页面把它画成
  // 具体原因，而不是和「形状对不上」共用一个静默默的 undefined。
  const ask = async (
    invoke: (namespace: SentinelNamespace) => Promise<unknown>,
  ): Promise<unknown> => unwrap(await invoke(await namespaceOf()));
  /** 订阅流并把每帧交给页面；返回撤销函数。 */
  const watch = (
    onView: (view: SessionAutoResumeView) => void,
    onError: (message: string) => void,
    onUnavailable?: () => void,
  ): (() => void) | null => {
    if (host === undefined) {
      return null;
    }
    // 用可变对象承载「已撤销」，且只经函数读取：撤除器在另一个闭包里跑，直接读属性会被
    // 控制流分析窄化成常量（首次判过之后类型上就再也回不到 true）。
    const state: { stopped: boolean } = { stopped: false };
    const stopped = (): boolean => state.stopped;
    const channel: { current: StreamChannel<SessionAutoResumeView | SentinelRefusal> | null } = {
      current: null,
    };
    /** 泵体自己结束（true）或已被撤销（false）；返回值只用于让每条出口都给出处置。 */
    const pump = async (): Promise<boolean> => {
      try {
        const namespace = await namespaceOf();
        if (stopped()) {
          return false;
        }
        const opened = host.$stream({
          name: "sentinel restore",
          open: (signal) => namespace.restore({ op: "watch" }, signal),
          ended: () => new Error("sentinel restore stream ended"),
        });
        channel.current = opened;
        for await (const frame of opened) {
          if (stopped()) {
            return false;
          }
          if (!isResumeView(frame.value)) {
            const refusal = parsed(REFUSAL_SHAPE, frame.value);
            if (refusal?.code === "NO_SERVICE") {
              onUnavailable?.();
              return true;
            }
            onError(
              refusal === undefined ? errorText(frame.value) : `恢复流被拒绝：${refusal.code}`,
            );
            return true;
          }
          onView(frame.value);
          frame.accept();
        }
        return true;
      } catch (error: unknown) {
        // 撤销器先置 stopped 再 dispose：取消流不是故障，不能报成错误。
        if (!stopped()) {
          onError(errorText(error));
          return true;
        }
        return false;
      }
    };
    void pump();
    return () => {
      state.stopped = true;
      void closeChannel(channel.current, onError);
    };
  };
  return {
    state: async () => parsed(STATE_SHAPE, await ask((namespace) => namespace.state())),
    stats: async () => parsed(STATS_SHAPE, await ask((namespace) => namespace.stats())),
    rules: rulesReaderOf(ask),
    lessonDetail: async (id, cursor) =>
      parsed(
        RULE_DETAIL_SHAPE,
        await ask((namespace) =>
          namespace.lessonDetail(cursor === undefined ? { id } : { id, cursor }),
        ),
      ),
    lessonAction: async (request) =>
      parsed(LESSON_ACTION_SHAPE, await ask((namespace) => namespace.lessonAction(request))),
    run: async (sessionId) =>
      parsed(RUN_SHAPE, await ask((namespace) => namespace.run({ segment: "gate", sessionId }))),
    cancel: async (sessionId) =>
      parsed(
        CANCEL_SHAPE,
        await ask((namespace) => namespace.cancel({ segment: "rescue", sessionId })),
      ),
    toggle: async (segment, enabled) =>
      parsed(TOGGLE_SHAPE, await ask((namespace) => namespace.toggle({ segment, enabled }))),
    resume: async (sessionId) =>
      parsed(RESUME_SHAPE, await ask((namespace) => namespace.resume({ sessionId }))),
    reconnect: async () =>
      restoredCountOf(await ask((namespace) => namespace.resume({ reconnect: true }))),
    reask: async (sessionId, text, requestId) =>
      parsed(
        REASK_SHAPE,
        await ask((namespace) => namespace.reask({ sessionId, text, requestId })),
      ),
    decide: async (decision) =>
      parsed(RESTORE_DECIDE_SHAPE, await ask((namespace) => namespace.restoreDecide(decision))),
    watch,
  };
}

/** 造读面；这个部署没有远程通道时 undefined（页面只画表单，不画读数）。 */
export function createSentinelReader(ctx: RemoteHost): SentinelReader | undefined {
  const remote = remoteMounterOf(ctx, false);
  const host = ctx.get?.("remote", false);
  return remote === undefined
    ? undefined
    : buildReader(ctx, remote, isStreamHost(host) ? host : undefined);
}
