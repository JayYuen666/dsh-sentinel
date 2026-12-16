/**
 * tool 事件记录投影：把守卫取证链对会话日志的依赖折成一个官方
 * `sessionProjections` 单元，守卫里经 `stateOf()` **同步**读。
 *
 * 为什么必须是投影而不是别的：`ToolGuard` 官方签名是同步的
 * （installed @deepseek-ai/dsh-tools/lib/types/index.d.ts
 * `(execution: Readonly<ToolExecution>) => string | undefined`），而 `ctx.sessionQuery`
 * 的每条读取接口都是 `Promise` ⇒ 异步读法在这道闸门上根本不成立；`Session` 上未弃用的同步
 * 成员只有 `seq` / `isOwnSeq`，交不出事件。三条同步读取接口（`snapshotEvents` / `eventAt` /
 * `ownEvents`）官方全标了 `@deprecated`（"new calls are prohibited"）。
 *
 * 折什么：只折记录所需的行（`calls` / `results` + 日志长度），逐字段实现**复用 shared 的
 * `toolEventRowsOf`**（同一份代码，不是第二份抄本）——折叠路径（`applyEvent`）与回退扫描路径若各写一遍
 * 字段读取，就会在同一串事件上给出不同的证据链，那是这道闸门的 fail-open。
 * 策略（哪些工具算检索、判据规则、文案）**不进**状态：那些值每次判定实时读取 settings，
 * 折进状态会让"用户改了名单"不再生效。
 *
 * 什么时候不采信（⇒ 读侧交回 `undefined`，装配处回退全量扫描）：
 *   - `dropped`：记录行数越过 `LEDGER_WINDOW` 被清（长跑会话），或折叠起点不在日志开头
 *     （`event.seq` 相对已折长度跳号 = 官方 drive 只把尾部事件交给了本单元）；
 *   - 形状不符（key 未注册 / 持久缓存回填坏值 / 宿主漂移）。
 * 方向一律是"退回更保守的读法"，绝不拿一份可能不全的记录充当完整证据。
 */

import path from "node:path";
import { z } from "zod";
import type { SessionEvent, SessionHeader, SessionLogOffset } from "@deepseek-ai/dsh-session";
import type { ProjectionDefinition } from "@deepseek-ai/dsh-session-projection";
import {
  toolEventRowsOf,
  type ToolCallRecord,
  type ToolResultRecord,
} from "@jayyuen66/dsh-plugin-shared/tool";

/** 本包投影单元的注册键（host-only：不声明 wire ⇒ 不进客户端快照）。 */
export const LEDGER_KEY = "sentinel.toolLedger";

/** 单张记录的行数上限：超了就整体作废（`dropped`）。被裁掉前缀的证据链无法自证完整，
 *  而"多要一次取证"与"免掉一次取证"之间只能选前者。
 *  不导出：窗口边界由 `applyEvent` 自己兑现，用例按字面 2000 钉两侧边界
 *  （见 test/tool-ledger.test.ts 的窗口组）——改这个数字就必须同时过那条用例。 */
const LEDGER_WINDOW = 2000;

const intSchema = z.int().nonnegative();

/**
 * 状态里的记录行 = `ToolCallRecord` / `ToolResultRecord` 的同字段 JSON 形态：
 * "没有这个值"一律写成 `null`。持久缓存按 JSON 往返，而 `undefined` 键会被
 * `JSON.stringify` 整个丢掉——`z.string().optional()` 那种"必填但可为 undefined"的形状
 * 回填时必然解析失败（官方 `restore` 随即丢行，本包就永久只剩回退扫描）。
 *
 * `name` 是唯一一个**不留** `null` 哨兵的字段：它在 shared 侧已经是必填串——少一个可用 name
 * 的 tool/call 由 shared 的扫描层整条滤掉、不出行（`callRecordOf` 两条分支都过 `usableName`）。
 * 官方拦不住这种事件（`validateSessionEventData` 自述不校验完整载荷，见
 * packages/core/session/src/surface.ts），所以那道闸门只能由 shared 兜；这里再写
 * `string | null` 等于把同一份不变量抄第二遍，两边迟早漂移，本表只负责如实搬运。
 * 依赖：要求解析到的 shared ≥ 0.1.2（0.1.1 的扫描层不过滤，运行时会给出 undefined，
 * 而这里的类型已经是 string）。升 shared 后本表不必再动。
 */
export interface LedgerCallRow {
  name: string;
  callId: string | null;
  arguments: Record<string, unknown>;
  badArguments: boolean;
  seq: number;
  /**
   * 这条调用发生时该会话的工作目录（绝对路径）；没有可信目录时为 null。
   *
   * 记录必须按**调用发生时**的目录记，而不是回合末再读一次：worktree 等 Host 操作
   * 可以在同一回合内移动目录，事后读到的目录属于后面的调用。相对路径靠这一位归位。
   */
  cwd?: string | null | undefined;
  /** 这条调用运行时选中的非本地工具环境 id；null/缺席 = 本地环境。空串 = 环境选中但 id 不可读。 */
  environmentId?: string | null | undefined;
}

export interface LedgerResultRow {
  callId: string | null;
  isError: boolean;
  seq: number;
  /** 失败身份里的稳定错误码（官方 `ToolErrorInfo.code`）；成功或旧行缺席。 */
  errorCode?: string | null | undefined;
}

/**
 * 记录读侧的调用行：shared 记录 + 本包为路径归位补上的目录快照。
 *
 * 这是本地标签，不改 shared 的 `ToolCallRecord`：shared 是发布面，不能为一个消费者的
 * 取材字段抬版本；记录读取接口是本包内部边界，类型在这里收窄即可。
 */
export interface LedgerCallRecord extends ToolCallRecord {
  readonly cwd?: string;
  readonly environmentId?: string;
}

/** 一条调用发生时的目录快照。`environmentId` 非 null（含空串哨兵）即非本地。 */
export interface CwdSnapshot {
  readonly cwd: string | null;
  readonly environmentId: string | null;
}

/**
 * 读侧交回的 result 行：只保留本包判定消费的字段（配对键、成败、位次、稳定错误码）。
 *
 * shared 的 `ToolResultRecord` 会随宿主能力增加诊断字段；这里只取 `error?.code`——它区分
 * `ABORTED`（工具体已派发，可能已写盘）与 `ABORTED_BEFORE_DISPATCH`（工具体未跑），
 * 而 `isError` 单独一位分不开这两者。其余诊断字段仍不进投影状态。
 *
 * `callId` 必填：旧缓存里 `callId: null` 的坏行在读侧丢弃（没有配对键的结算无法归属），
 * 不把 `undefined` 带进判定侧——那只会多一个永远走不到的跳过分支。
 */
export interface ResultLedgerRow {
  readonly callId: string;
  readonly isError: boolean;
  readonly seq: number;
  /** 官方失败身份里的稳定错误码；成功行/旧行缺席。 */
  readonly errorCode?: string;
}

/** 投影态：整份 JSON 值（官方单元契约），`stateSchema` 校验每一份回填。 */
export interface ToolLedger {
  /** tool/call（含 PTC 子调用开始）记录，按 `seq` 升序——内容与 `scanToolEvents` 同源。 */
  calls: LedgerCallRow[];
  /** tool/result（含 PTC 结算）记录，按 `seq` 升序。 */
  results: LedgerResultRow[];
  /** 已折入的最新事件位 + 1 = 全量扫描里的 `evs.length`（logSeq / 外部改动基准）。 */
  length: number;
  /** 折叠到当前位置时的本地工作目录；用于给随后折入的 tool/call 记快照。 */
  cwd?: string | null | undefined;
  /** 折叠到当前位置时选中的非本地环境 id；null/缺席 = 本地。 */
  environmentId?: string | null | undefined;
  /** 记录不再完整 ⇒ 读侧回退扫描（粘性：作废后只跟长度，不再维护行）。 */
  dropped: boolean;
}

/** 事件/header 是不可信边界：只按 own object 读字段，坏形状交回 undefined。 */
function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** cwd 必须是本机可解析的绝对路径；相对串、空串不进入本地位次。
 *  远端是否被选中由 environmentId 另记：它非 null 时取材侧跳过，不拿本地树验证远端写入。 */
function usableLocalCwd(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && path.isAbsolute(value) ? value : null;
}

/** `workspace-root/change` 的 host 字段：缺席 = 本地，出现但 id 不可读 = 空串哨兵。
 *
 *  0.3.0 起官方把这一位从 `environment` 改名为 `host`；旧宿主写进日志的事件仍带 `environment`，
 *  而本函数读的是**会话历史**（可能由旧版 dsh 录下），所以两个都认，新名优先。 */
function environmentIdOf(data: unknown): string | null {
  const host = fieldOf(data, "host") ?? fieldOf(data, "environment");
  if (host === undefined) {
    return null;
  }
  const id = fieldOf(host, "id");
  return typeof id === "string" && id.length > 0 ? id : "";
}

/** header 里的初始 cwd；fork 继承前缀里的 workspace 变更由回退扫描逐事件覆盖。 */
export function initialCwdSnapshot(header: unknown): CwdSnapshot {
  return { cwd: usableLocalCwd(fieldOf(header, "cwd")), environmentId: null };
}

/**
 * 把一条会话事件并入 cwd 快照。
 *
 * `workspace-root/change` 的 host 字段缺席时按官方契约回到本地；`working-directory/change`
 * 是旧版本地变更事件，同样清掉执行宿主选择。cwd 字段坏掉时保留前一份，不让坏事件把目录清空。
 */
export function cwdSnapshotAfter(snapshot: CwdSnapshot, event: SessionEvent): CwdSnapshot {
  const type = fieldOf(event, "type");
  if (type !== "workspace-root/change" && type !== "working-directory/change") {
    return snapshot;
  }
  const data = fieldOf(event, "data");
  const environmentId = type === "working-directory/change" ? null : environmentIdOf(data);
  // 只有同一执行环境里的坏 cwd 才沿用上一份：换到另一台机器时，上一份目录属于旧环境，
  // 沿用它会把新环境的调用记到旧目录上。
  const fallback = environmentId === snapshot.environmentId ? snapshot.cwd : null;
  const cwd = usableLocalCwd(fieldOf(data, "cwd")) ?? fallback;
  return { cwd, environmentId };
}

/** 回退扫描用：逐事件记下每个 seq 的目录快照，调用行按自己的 seq 取当时值。 */
export function cwdSnapshotsOf(
  events: readonly SessionEvent[],
  header: unknown,
): ReadonlyMap<number, CwdSnapshot> {
  const snapshots = new Map<number, CwdSnapshot>();
  let snapshot = initialCwdSnapshot(header);
  for (const event of events) {
    snapshot = cwdSnapshotAfter(snapshot, event);
    const seq = fieldOf(event, "seq");
    if (typeof seq === "number" && Number.isSafeInteger(seq)) {
      snapshots.set(seq, snapshot);
    }
  }
  return snapshots;
}

/** 快照里"没有值"的位不铺进状态行：旧缓存的精确形状因此不必跟着长出新键。 */
function snapshotFields(snapshot: CwdSnapshot): Pick<ToolLedger, "cwd" | "environmentId"> {
  return {
    ...(snapshot.cwd === null ? {} : { cwd: snapshot.cwd }),
    ...(snapshot.environmentId === null ? {} : { environmentId: snapshot.environmentId }),
  };
}

/** 状态里保存快照：值为 null 的位要**删键**，否则上一段远程/旧目录会被 `...state` 留成脏值。 */
function stateWithSnapshot(state: ToolLedger, snapshot: CwdSnapshot): ToolLedger {
  const next = { ...state };
  if (snapshot.cwd === null) {
    delete next.cwd;
  } else {
    next.cwd = snapshot.cwd;
  }
  if (snapshot.environmentId === null) {
    delete next.environmentId;
  } else {
    next.environmentId = snapshot.environmentId;
  }
  return next;
}

const callRowSchema = z.object({
  name: z.string(),
  callId: z.string().nullable(),
  arguments: z.record(z.string(), z.unknown()),
  badArguments: z.boolean(),
  seq: intSchema,
  cwd: z.string().nullable().optional(),
  environmentId: z.string().nullable().optional(),
});

const resultRowSchema = z.object({
  callId: z.string().nullable(),
  isError: z.boolean(),
  seq: intSchema,
  errorCode: z.string().nullable().optional(),
});

const toolLedgerSchema: z.ZodType<ToolLedger> = z
  .object({
    calls: z.array(callRowSchema).max(LEDGER_WINDOW),
    results: z.array(resultRowSchema).max(LEDGER_WINDOW),
    length: intSchema,
    cwd: z.string().nullable().optional(),
    environmentId: z.string().nullable().optional(),
    dropped: z.boolean(),
  })
  // 字段类型之外的两条**结构不变量**（装配处把 `length` 当 logSeq 新鲜度基准、把
  // "更靠后的行即更新的证据"当隐含前提——坏缓存破坏它们时判定会基于错位的水位，
  // 且不会像其它坏形状那样退回全量扫描）：
  //   1. 行在各表内按 `seq` 严格升序；
  //   2. `length` 严格大于任何行内 `seq`（空表时只需非负，intSchema 已保证）。
  .superRefine((value, ctx) => {
    const checkRows = (rows: readonly { seq: number }[], label: string): void => {
      for (let index = 1; index < rows.length; index += 1) {
        const row = rows[index];
        const previous = rows[index - 1];
        if (row !== undefined && previous !== undefined && row.seq <= previous.seq) {
          ctx.addIssue({
            code: "custom",
            path: [label, index, "seq"],
            message: `rows must be strictly ascending by seq (${String(row.seq)} after ${String(previous.seq)})`,
          });
        }
      }
    };
    checkRows(value.calls, "calls");
    checkRows(value.results, "results");
    // 逐个比较而不是展开成实参：`calls` / `results` 的长度由持久缓存回填与宿主漂移决定，
    // 不受 `LEDGER_WINDOW` 约束；超过引擎实参上限时 `Math.max(...)` 抛 RangeError 会穿透
    // `safeParse`，让守卫在同步路径上抛异常，而不是按设计退回全量扫描。
    let maxSeq = -1;
    for (const row of value.calls) {
      maxSeq = Math.max(maxSeq, row.seq);
    }
    for (const row of value.results) {
      maxSeq = Math.max(maxSeq, row.seq);
    }
    if (maxSeq >= 0 && value.length <= maxSeq) {
      ctx.addIssue({
        code: "custom",
        path: ["length"],
        message: `length (${String(value.length)}) must exceed max row seq (${String(maxSeq)})`,
      });
    }
  });

declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionStateMap {
    "sentinel.toolLedger": ToolLedger;
  }
}

/** 空日志的初态。官方 `init` 另交回 fork 继承前缀长度：本包的采信判据是
 *  "`event.seq` 相对已折长度不跳号"，比读那一位更直接（跳号即作废），故只读 header 的 cwd
 *  来给最早那批调用记目录快照，不读继承长度。
 *  不导出：唯一的消费者就是下面那个单元的 `init`，用例钉的是这份状态的字面形状。 */
function toolLedgerInit(header: unknown): ToolLedger {
  return {
    calls: [],
    results: [],
    length: 0,
    ...snapshotFields(initialCwdSnapshot(header)),
    dropped: false,
  };
}

/** 状态行 → shared 记录（`null` 还原成"没有这个值"）。 */
function callRecordOf(row: LedgerCallRow): LedgerCallRecord {
  const cwd = row.cwd ?? undefined;
  const environmentId = row.environmentId ?? undefined;
  return {
    name: row.name,
    callId: row.callId ?? undefined,
    arguments: row.arguments,
    badArguments: row.badArguments,
    seq: row.seq,
    ...(cwd === undefined ? {} : { cwd }),
    ...(environmentId === undefined ? {} : { environmentId }),
  };
}

/**
 * shared 记录 → 状态行（`null` 形态，见 LedgerCallRow 的 JSON 往返理由）。
 *
 * 缺可用 name 的记录交回 `undefined`（整条不折进记录），而不是写一行 `name: undefined`。
 * 这不是重复 shared 的过滤，是**写侧的自卫**：本表的状态 schema 要求 name 是必填串，
 * 一旦写进一个 undefined 行，整份投影在 `asLedger` 那里就再也解析不回来——不是少一行，
 * 是整份记录永久作废、装配处每次判定都退回全量扫描这条慢路径。官方拦不住这种事件
 * （`validateSessionEventData` 自述不校验完整载荷）。
 * 判据与 shared 的 `usableName` 同形：非串、或空串都算没有。
 *
 * 与 shared 的分工：那边在**读侧**滤（扫描层整条不出行），本表在**写侧**再兜一道。当前
 * shared 里 `ToolCallRecord.name` 的类型已经是 `string`，所以这一分支从 `applyEvent` 走不到
 * （见下面的 v8 ignore）。留着它的理由是失效代价不对称：多写一行坏行 = 整份记录永久作废，
 * 少折一行 = 对一条本就无名的事件不做记录；而编译期管不到真实载荷——宿主漂移与持久缓存
 * 回填都能送来类型声明之外的东西。
 *
 * v8 ignore next -- 装着的 shared 在读侧就滤掉了这类记录 ⇒ 本分支从 applyEvent 不可达
 * （`callRowOf` 未导出，没有直接单测入口）；它是上面那条不变量本身，不是留着的冗余分支。
 */
function callRowOf(record: ToolCallRecord, snapshot: CwdSnapshot): LedgerCallRow | undefined {
  const { name } = record;
  // 单一 return：本仓 lint 开了 consistent-return 且 treatUndefinedAsUnspecified，
  // 带回值的 return 与不落值的那一种（`return;`、`return undefined;`）混写会被判为失败（同 lib/record.ts 的 ownMessage）。
  const usable = typeof name === "string" && name.length > 0;
  /* v8 ignore next -- 装着的 shared 在读侧就滤掉了这类记录，本分支从 applyEvent 不可达；
     它守的是「本表自己不写坏行」这条不变量，代价只有一次 typeof，见函数头注释。 */
  return usable
    ? {
        name,
        callId: record.callId ?? null,
        arguments: record.arguments,
        badArguments: record.badArguments,
        seq: record.seq,
        ...snapshotFields(snapshot),
      }
    : undefined;
}

function resultRowOf(record: ToolResultRecord): LedgerResultRow {
  const errorCode = record.error?.code;
  return {
    callId: record.callId,
    isError: record.isError,
    seq: record.seq,
    ...(errorCode === undefined ? {} : { errorCode }),
  };
}

/**
 * 一条已提交事件的转移。行下标用 `event.seq`：官方把 `seq = log.length` 写成连号契约
 * （dsh-session index.d.ts 的 `get seq()` 注记），所以它与 `snapshotEvents(0)` 返回数组的
 * 下标同一个值——也就是 `scanToolEvents` 记进 `seq` 的那一位。两条读法因此同序同值。
 */
function applyEvent(state: ToolLedger, event: SessionEvent): ToolLedger {
  const { seq } = event;
  const length = Math.max(state.length, seq + 1);
  if (state.dropped) {
    // 已作废：只跟长度（回退路径自己读全量日志，这份表没人再读）。
    return { ...state, length };
  }
  const snapshot = cwdSnapshotAfter(
    { cwd: state.cwd ?? null, environmentId: state.environmentId ?? null },
    event,
  );
  // 幂等自卫：`seq < state.length` = 该事件位已折过（持久缓存回填后重放、宿主重发送、
  // 非严格递增的发送）。再折一遍会在表尾追加同一事件的第二份拷贝——既让证据链重复，
  // 也会提前撞上窗口作废（之后每次判定都退回全量扫描）。与其余越界情况一样，这里
  // 不信"官方保证只投新事件"的口头契约。
  if (seq < state.length) {
    return state;
  }
  // 跳号 = 折叠起点不在日志开头（前缀没交给本单元）⇒ 记录不可能完整。
  if (seq > state.length) {
    return {
      calls: [],
      results: [],
      length,
      dropped: true,
      ...snapshotFields(snapshot),
    };
  }
  const { call, result } = toolEventRowsOf(event, seq);
  if (call === undefined && result === undefined) {
    // 非记录事件：只有长度跟着走（无 wire ⇒ 不产视图、不通知监听）。
    return { ...stateWithSnapshot(state, snapshot), length };
  }
  // callRowOf 可能因为 name 不可用而交回 undefined（见它的注释）：那一行不折进来，但
  // length 照走——滤掉出行 ≠ 滤掉事件位，宿主的 logSeq 基准不能因此偏移。
  const row = call === undefined ? undefined : callRowOf(call, snapshot);
  const calls = row === undefined ? state.calls : [...state.calls, row];
  const results = result === undefined ? state.results : [...state.results, resultRowOf(result)];
  if (calls.length > LEDGER_WINDOW || results.length > LEDGER_WINDOW) {
    return {
      calls: [],
      results: [],
      length,
      dropped: true,
      ...snapshotFields(snapshot),
    };
  }
  return { ...stateWithSnapshot(state, snapshot), calls, results, length };
}

export const toolLedgerProjection = {
  key: LEDGER_KEY,
  // 3 = 每条 call 增加 cwd/environmentId、每条 result 增加 errorCode（字段形状变了，
  // 官方 README 要求随状态字段变化递增；版本对不上的持久行按官方 restore 判据整行丢弃
  // ⇒ 读侧回退全量扫描，不作废）。
  stateVersion: 3,
  stateSchema: toolLedgerSchema,
  init: (header: SessionHeader, _inherited: SessionLogOffset): ToolLedger => toolLedgerInit(header),
  apply: (state: ToolLedger, event: SessionEvent): ToolLedger => applyEvent(state, event),
} satisfies ProjectionDefinition<typeof LEDGER_KEY, ToolLedger>;

/**
 * `stateOf()` 的返回值 → 可信记录。坏形状与被窗口/跳号作废的记录都交回 `undefined`
 * （结构读取接口交回 unknown：官方 `stateOf` 第一参是名义类 `Session`，本包的替身会话
 * 永远满足不了，见 lib/guard/projection-reader.ts 的 ProjectionsRegistry）。
 *
 * 校验/解码按**对象身份**记忆化：投影态不可变（`applyEvent` 每次返回新对象），而本函数
 * 在守卫判定的热路径上被反复调用（每次判定多处读水位/证据），每次 safeParse 都要为
 * 最多两千行逐行重建对象。按身份缓存让同一份状态只解析一次；缓存键是 WeakMap，状态
 * 对象被宿主换代后自然回收。同一对象被直接改写后再来（违反不可变契约）会拿到旧结果——
 * 投影态的不可变是官方单元契约的一部分，这里不再为违约者多付一遍解析。
 */
interface LedgerCacheEntry {
  readonly ledger: ToolLedger | undefined;
  readonly length: unknown;
  readonly calls: unknown;
  readonly results: unknown;
}

const ledgerCache = new WeakMap<object, LedgerCacheEntry>();

export function asLedger(value: unknown): ToolLedger | undefined {
  if (typeof value !== "object" || value === null) {
    const parsed = toolLedgerSchema.safeParse(value);
    /* v8 ignore next -- 原始值必然过不了对象 schema（数组的 typeof 是 object，走缓存分支），
       `parsed.success` 为 true 的那一条分支在这个入口不可达；仍走 safeParse 是为了不自己再抄一份采信判据。 */
    return parsed.success && !parsed.data.dropped ? parsed.data : undefined;
  }
  const length: unknown = Reflect.get(value, "length");
  const calls: unknown = Reflect.get(value, "calls");
  const results: unknown = Reflect.get(value, "results");
  const cached = ledgerCache.get(value);
  if (
    cached !== undefined &&
    cached.length === length &&
    cached.calls === calls &&
    cached.results === results
  ) {
    return cached.ledger;
  }
  const parsed = toolLedgerSchema.safeParse(value);
  const ledger = parsed.success && !parsed.data.dropped ? parsed.data : undefined;
  ledgerCache.set(value, { ledger, length, calls, results });
  return ledger;
}

/** 记录 → `scanToolEvents` 同形状的 calls（判定侧因此不必区分两条读法）。 */
export function callsOf(ledger: ToolLedger): LedgerCallRecord[] {
  return ledger.calls.map(callRecordOf);
}

/** 记录 → 判定消费的 result（失败身份只带稳定错误码；见 {@link ResultLedgerRow}）。 */
export function resultsOf(ledger: ToolLedger): ResultLedgerRow[] {
  return ledger.results.flatMap((row) => {
    if (row.callId === null) {
      return [];
    }
    const errorCode = row.errorCode ?? undefined;
    return [
      {
        callId: row.callId,
        isError: row.isError,
        seq: row.seq,
        ...(errorCode === undefined ? {} : { errorCode }),
      },
    ];
  });
}
