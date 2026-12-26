// lib/remote/service.ts —— 数据面：本包的 12 个读/写方法与官方恢复流。
//
// 这一层只做**转发与形状收窄**：四段的判定、中断恢复的调度、经验库的读写都在各自模块里。这里回答
// 的是另一个问题：客户端能看见什么、每种失败以什么形状回执。
//
// 拒绝一律走**数据回执** `{ok:false, code, status}`，不 throw：官方网关只把自身故障折成 error
// 分支，业务拒绝以 throw 表达会让客户端拿到没有码的 internal 错误。

import { randomUUID } from "node:crypto";

import type { Context } from "@deepseek-ai/cordis";
import { brandString } from "@deepseek-ai/dsh-brand";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type {
  SessionAutoResumeDecision,
  SessionAutoResumeRunId,
  SessionAutoResumeView,
} from "@deepseek-ai/dsh-session-auto-resume/types";
import type { SettingsForms, SettingsPathOp } from "@deepseek-ai/dsh-settings";
import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { isRecord, markRemote } from "@jayyuen66/dsh-plugin-shared/tool";

import type { SentinelState } from "../core/state.ts";
import { runGateNow } from "../gate/trigger.ts";
import type { GateRuntime } from "../gate/trigger.ts";
import type { RuleCard, RuleEvidence } from "../lessons/lesson-schema.ts";
import {
  EVIDENCE_PAGE_SIZE_DEFAULT,
  EVIDENCE_PAGE_SIZE_MAX,
  EVIDENCE_PAGE_SIZE_MIN,
  RULE_REMOTE_ACTIONS,
} from "../lessons/rules-shape.ts";
import type {
  RuleDetailReplyOrFailure,
  RuleEvidenceView,
  RuleRemoteActionView,
  RuleView,
} from "../lessons/rules-shape.ts";
import { LESSON_LOOP_SERVICE } from "../lessons/wire.ts";
import type { LessonLoopService } from "../lessons/wire.ts";
import { ReaskSeen, performHostReask } from "../rescue/reask-host.ts";
import type { ReaskAgent } from "../rescue/reask-host.ts";
import { lastTurnStartOf } from "../rescue/event-fields.ts";
import {
  dropSuspended,
  isRescueAgent,
  resumeAfterReconnect,
  scheduleInjection,
} from "../rescue/trigger.ts";
import type { RescueInjectAgent, RescueRuntime } from "../rescue/trigger.ts";
import { SETTINGS_NS } from "../settings-names.ts";
import { BUILTIN_BASE } from "../settings-schema.ts";
import type { SentinelSettings } from "../settings-schema.ts";
import {
  SENTINEL_METHODS,
  SENTINEL_NAMESPACE,
  SENTINEL_SEGMENT_IDS,
  TOGGLE_KEY_OF,
} from "./schema.ts";
import type {
  CancelReply,
  LessonActionReply,
  ReaskReply,
  RestoreFrame,
  RulesReply,
  ResumeReply,
  RunReply,
  SentinelRefusal,
  SentinelRefusalCode,
  SentinelSegmentId,
  SentinelStateView,
  SentinelStatsView,
  ToggleReply,
} from "./schema.ts";

/** 装配失败只降级为一条告警；取出细节，避免把宿主异常原样抛给加载器。 */
function failureTextOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

// ── 回执小工具 ─────────────────────────────────────────────────────────────

/** 拒绝码 → 状码。客户端只读 `code`，`status` 供网关与日志读。
 *  段被关掉与状态冲突同归 409：都是「现在这条件下不做」，不是参数错。 */
const REFUSAL_STATUS: Readonly<Record<SentinelRefusalCode, SentinelRefusal["status"]>> = {
  BAD_ARGS: 400,
  UNKNOWN_SEGMENT: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  DISABLED: 409,
  BUSY: 409,
  NO_SERVICE: 503,
  UNAVAILABLE: 503,
};

function refuse(code: SentinelRefusalCode): SentinelRefusal {
  return { ok: false, code, status: REFUSAL_STATUS[code] };
}

/** wire 参数是未经校验的 JSON：每一个方法都先过这一层，再按名取值。 */
function fieldsOf(request: unknown): Record<string, unknown> {
  return isRecord(request) ? request : {};
}

function strOf(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** 必填标识：两端空白不算内容（官方来源侧对这三个同样先 trim 再判空）。 */
function trimmedOf(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 非负安全整数；形状不对回 null（wire 上没人保证类型）。 */
function nonNegativeIntegerOf(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** 非负安全整数；缺省与非法的都回缺省值（分页游标一类"给了也照旧"的读取口）。 */
function countOf(value: unknown, fallback: number): number {
  return nonNegativeIntegerOf(value) ?? fallback;
}

/** 字符串数组；任何一个元素不是非空串就整组作废（恢复决策不接受半份名单）。 */
function stringsOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) {
      return null;
    }
    out.push(item);
  }
  return out;
}

function segmentOf(value: string): SentinelSegmentId | null {
  for (const id of SENTINEL_SEGMENT_IDS) {
    if (id === value) {
      return id;
    }
  }
  return null;
}

// ── 服务依赖面 ─────────────────────────────────────────────────────────────

/** 设置写面：只取 `mutate` 一位，构造它的服务由宿主装配（官方 `settings`）。 */
export type SettingsWriteFace = Pick<SettingsForms, "mutate">;

/** 宿主交回的 `settings` 能不能写：认方法而不是认类名（替身宿主与精简上下文都只有方法）。 */
export function isSettingsWriteFace(value: unknown): value is SettingsWriteFace {
  return isRecord(value) && typeof value["mutate"] === "function";
}

/** 数据面要用到的四份运行期读取接口与一副服务读法。全部可选：缺哪一位就少哪一组方法的能力。 */
export interface SentinelRemoteDeps {
  readonly get?: (name: string) => unknown;
  /** 四段计数与让出段（编排层）。 */
  readonly state: () => SentinelState;
  /** 门禁运行时：手动 `run` 走它。 */
  readonly gate: () => GateRuntime | undefined;
  /** 中断恢复运行时：`cancel` / `resume` 走它。 */
  readonly rescue: () => RescueRuntime | undefined;
  /** 设置写面：`toggle` 走它。 */
  readonly settings: () => SettingsWriteFace | undefined;
  /** 实时读取设置：证据分页等读取接口使用；缺席时回落内置默认。 */
  readonly config?: () => SentinelSettings;
  /** 降级告警出口：数据面不抛异常，失败只在这里留一行。 */
  readonly warn?: (message: string) => void;
}

// ── 线上视图投影 ───────────────────────────────────────────────────────────

/** 守卫 / 门禁 / 中断恢复与最终工具结果；state 与 stats 共用同一份投影，新增字段只改一处。 */
function readingsOf(
  state: SentinelState,
): Pick<SentinelStateView, "guard" | "gate" | "rescue" | "results"> {
  return {
    guard: { denied: state.guard.denied, byRule: { ...state.guard.byRule } },
    gate: {
      runs: state.gate.runs,
      fails: state.gate.fails,
      lastManual: state.gate.lastManual === null ? null : { ...state.gate.lastManual },
    },
    rescue: { ...state.rescue },
    results: { ...state.results },
  };
}

/** 部署值是行 config，宿主不把它们放进设置表单快照；卡片只能从数据面拿到运行期取值。 */
function deploymentOf(config: SentinelSettings | undefined): SentinelStateView["deployment"] {
  const source = config ?? BUILTIN_BASE;
  return {
    maxRootDepth: source.maxRootDepth,
    gateStdoutMaxBytes: source.gateStdoutMaxBytes,
    digestTimeoutMs: source.digestTimeoutMs,
    decayIntervalMs: source.decayIntervalMs,
    maxInjectedRules: source.maxInjectedRules,
  };
}

function stateViewOf(
  state: SentinelState,
  config: SentinelSettings | undefined,
): SentinelStateView {
  return {
    ...readingsOf(state),
    lessons: { ...state.lessons },
    yielded: [...state.yielded],
    deployment: deploymentOf(config),
  };
}

function numField(raw: Record<string, unknown>, key: string): number {
  const value = raw[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function countRecordOf(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(raw)) {
    return out;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
    }
  }
  return out;
}

/** 经验段的库存读数：`lessonLoop` 的 `stats()` 是开放式记录，这里只取需要的两位。 */
function lessonStatsOf(service: LessonLoopService): SentinelStatsView["lessons"] {
  const raw = service.stats();
  return { rules: countRecordOf(raw["rules"]), count: numField(raw, "lessonsCount") };
}

/** `RuleCard` → 线上视图：逐字段点名，证据正文不上线（那是整段工具输出，而卡片在轮询）。 */
function ruleViewOf(card: RuleCard, undeterminable: boolean): RuleView {
  return {
    id: card.id,
    project: card.project,
    ...(card.cwd === undefined ? {} : { cwd: card.cwd }),
    category: card.category,
    signature: card.signature,
    statement: card.statement,
    status: card.status,
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
    ...(card.armedAt === undefined ? {} : { armedAt: card.armedAt }),
    occurrences: card.occurrences,
    sources: [...card.sources],
    violation: card.violation,
    suppressed: card.suppressed,
    samples: card.samples,
    recurrences: card.recurrences,
    ...(card.lastSeenAt === undefined ? {} : { lastSeenAt: card.lastSeenAt }),
    ...(card.lastViolationAt === undefined ? {} : { lastViolationAt: card.lastViolationAt }),
    ...(card.lastSuppressedAt === undefined ? {} : { lastSuppressedAt: card.lastSuppressedAt }),
    origin: card.origin,
    undeterminable,
  };
}

/** 证据页大小：设置接口已校验过，这里再夹一次，防替身宿主或脏配置把分页打穿。 */
function evidencePageSizeOf(config: SentinelSettings | undefined): number {
  const raw = config?.lessonsEvidencePageSize ?? EVIDENCE_PAGE_SIZE_DEFAULT;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return EVIDENCE_PAGE_SIZE_DEFAULT;
  }
  return Math.min(EVIDENCE_PAGE_SIZE_MAX, Math.max(EVIDENCE_PAGE_SIZE_MIN, Math.trunc(raw)));
}

/** 一页证据：`digestKey` 是提炼批次的内部幂等键，不出线。 */
function evidenceViewOf(row: RuleEvidence): RuleEvidenceView {
  return {
    ts: row.ts,
    source: row.source,
    detail: row.detail,
    ...(row.signature === undefined ? {} : { signature: row.signature }),
  };
}

/** 行动作白名单：wire 上是字符串，这里逐个比对而不是断言（拼错的动作名要以回执显形）。 */
function ruleActionOf(value: string): RuleRemoteActionView | null {
  for (const action of RULE_REMOTE_ACTIONS) {
    if (action === value) {
      return action;
    }
  }
  return null;
}

/** 动作落定后的规则状态；卡已不在册（`delete` 成功）时如实回 `deleted`。 */
function stateOfRule(service: LessonLoopService, id: string): string {
  for (const card of service.rules()) {
    if (card.id === id) {
      return card.status;
    }
  }
  return "deleted";
}

// ── 服务面收窄 ─────────────────────────────────────────────────────────────

function isLessonLoopService(value: unknown): value is LessonLoopService {
  return (
    isRecord(value) &&
    typeof value["rules"] === "function" &&
    typeof value["ruleAction"] === "function" &&
    typeof value["ruleDetail"] === "function" &&
    typeof value["revision"] === "function" &&
    typeof value["stats"] === "function" &&
    typeof value["isUndeterminable"] === "function"
  );
}

/** 官方自动恢复服务的读取投影：只认本包要用到的两位。 */
interface AutoResumeFace {
  readonly watch: (signal: AbortSignal) => AsyncIterable<SessionAutoResumeView>;
  readonly decide: (decision: SessionAutoResumeDecision) => void;
}

function isAutoResumeFace(value: unknown): value is AutoResumeFace {
  return (
    isRecord(value) && typeof value["watch"] === "function" && typeof value["decide"] === "function"
  );
}

/** 按会话名取 agent：服务、方法、形状三层各自可能落空，全按「读不到」处理。 */
function agentRawOf(get: ((name: string) => unknown) | undefined, sessionId: string): unknown {
  const registry: unknown = get?.("agents");
  const lookup: unknown = isRecord(registry) ? registry["get"] : undefined;
  if (typeof lookup !== "function") {
    return null;
  }
  return Reflect.apply(lookup, registry, [sessionId]);
}

function agentOf(
  get: ((name: string) => unknown) | undefined,
  sessionId: string,
): RescueInjectAgent | null {
  const raw = agentRawOf(get, sessionId);
  return isRescueAgent(raw) ? raw : null;
}

function isReaskAgent(value: unknown): value is ReaskAgent {
  return isRecord(value) && typeof value["followup"] === "function";
}

function reaskAgentOf(
  get: ((name: string) => unknown) | undefined,
  sessionId: string,
): ReaskAgent | null {
  const raw = agentRawOf(get, sessionId);
  return isReaskAgent(raw) ? raw : null;
}

/** 恢复决策：两个必选名单逐项判，`acknowledge` 缺席保持缺席（不清空别人的历史报告）。 */
function decisionOf(fields: Record<string, unknown>): SessionAutoResumeDecision | null {
  const resume = stringsOf(fields["resume"]);
  const dismiss = stringsOf(fields["dismiss"]);
  if (resume === null || dismiss === null) {
    return null;
  }
  const { acknowledge } = fields;
  if (acknowledge === undefined) {
    return {
      resume: resume.map((id) => brandString<SessionId>(id)),
      dismiss: dismiss.map((id) => brandString<SessionId>(id)),
    };
  }
  const runs = stringsOf(acknowledge);
  if (runs === null) {
    return null;
  }
  return {
    resume: resume.map((id) => brandString<SessionId>(id)),
    dismiss: dismiss.map((id) => brandString<SessionId>(id)),
    acknowledge: runs.map((id) => brandString<SessionAutoResumeRunId>(id)),
  };
}

// ── 服务本体 ───────────────────────────────────────────────────────────────

/** 数据面服务：构造即注册 Cordis 服务键并绑定 wire 命名空间。 */
export class SentinelRemoteService extends TypertRemoteService {
  private readonly deps: SentinelRemoteDeps;
  // 重问去重记录：同一个 `requestId` 重试时应答 duplicate，不再发第二遍。
  private readonly reaskSeen = new ReaskSeen();
  // 宿主没给拼 id 的口子时自己递增：消息 id 只需在同一进程内唯一。
  private reaskCounter = 0;

  public constructor(ctx: Context, deps: SentinelRemoteDeps) {
    super(ctx, SENTINEL_NAMESPACE);
    this.deps = deps;
  }

  /** 取消中断恢复段一次待办：会话挂起快照一并丢弃（不丢的话下一次注入会读到旧清单）。 */
  public cancel(request?: unknown): CancelReply | SentinelRefusal {
    const fields = fieldsOf(request);
    const segment = strOf(fields["segment"]);
    if (segment === null) {
      return refuse("BAD_ARGS");
    }
    if (segment !== "rescue") {
      return refuse("UNKNOWN_SEGMENT");
    }
    const sessionId = strOf(fields["sessionId"]);
    if (sessionId === null) {
      return refuse("BAD_ARGS");
    }
    const runtime = this.deps.rescue();
    if (runtime === undefined) {
      return refuse("NO_SERVICE");
    }
    const outcome = runtime.scheduler.cancel(sessionId);
    dropSuspended(runtime, sessionId);
    return { ok: true, cancelled: outcome.cancelled };
  }

  /** 人工动作：白名单在服务侧判，回执带动作落定后的状态与规则库修订号。 */
  public async lessonAction(request?: unknown): Promise<LessonActionReply | SentinelRefusal> {
    const fields = fieldsOf(request);
    const id = strOf(fields["id"]);
    const actionText = strOf(fields["action"]);
    if (id === null || actionText === null) {
      return refuse("BAD_ARGS");
    }
    const action = ruleActionOf(actionText);
    if (action === null) {
      return refuse("BAD_ARGS");
    }
    const service = this.lessonService();
    if (service === null) {
      return refuse("NO_SERVICE");
    }
    const statement = strOf(fields["statement"]);
    const outcome = await service.ruleAction(id, action, statement ?? undefined);
    if (outcome === "persisted") {
      return { ok: true, state: stateOfRule(service, id), revision: service.revision() };
    }
    if (outcome === "not-found") {
      return refuse("NOT_FOUND");
    }
    if (outcome === "persist-failed") {
      return refuse("UNAVAILABLE");
    }
    if (outcome === "invalid-statement" || outcome === "statement-too-long") {
      return refuse("BAD_ARGS");
    }
    return refuse("CONFLICT");
  }

  /** 证据分页：卡不在册回 404，其余失败按数据回执（卡片只读 `error`）。 */
  public lessonDetail(request?: unknown): RuleDetailReplyOrFailure | SentinelRefusal {
    const fields = fieldsOf(request);
    const id = strOf(fields["id"]);
    if (id === null) {
      return { ok: false, error: "missing-id", status: 400 };
    }
    const service = this.lessonService();
    if (service === null) {
      return refuse("NO_SERVICE");
    }
    const cursor = countOf(fields["cursor"], 0);
    const page = service.ruleDetail(id, cursor, evidencePageSizeOf(this.deps.config?.()));
    if (page === null) {
      return { ok: false, error: "rule-not-found", status: 404 };
    }
    return {
      ok: true,
      id,
      evidence: page.evidence.map(evidenceViewOf),
      nextCursor: page.nextCursor,
    };
  }

  /** 停下当前回合并把 `text` 重问一遍：三步由 `reask-host` 编排，这里只做参数与去重。 */
  public async reask(request?: unknown): Promise<ReaskReply | SentinelRefusal> {
    const fields = fieldsOf(request);
    const sessionId = trimmedOf(fields["sessionId"]);
    const rawText = typeof fields["text"] === "string" ? fields["text"] : null;
    const text = rawText !== null && rawText.trim().length > 0 ? rawText : null;
    const requestId = trimmedOf(fields["requestId"]);
    if (sessionId === null || text === null || requestId === null) {
      return refuse("BAD_ARGS");
    }
    if (this.reaskSeen.has(sessionId, requestId)) {
      return { ok: true, duplicate: true };
    }
    const runtime = this.deps.rescue();
    if (runtime === undefined) {
      return refuse("NO_SERVICE");
    }
    const agent = reaskAgentOf(this.deps.get, sessionId);
    if (agent === null) {
      return refuse("NOT_FOUND");
    }
    const outcome = await performHostReask(agent, text, () => {
      this.reaskCounter += 1;
      return `${randomUUID()}:${this.reaskCounter}`;
    });
    if (!outcome.ok) {
      return refuse("UNAVAILABLE");
    }
    this.reaskSeen.add(sessionId, requestId);
    runtime.noteRescue?.("reask");
    return outcome.warning === undefined ? { ok: true } : { ok: true, warning: outcome.warning };
  }

  /** 官方恢复队列的整帧视图：服务缺席时按 NO_SERVICE 收流，不抛。 */
  public async *restore(request: unknown, signal: AbortSignal): AsyncIterable<RestoreFrame> {
    if (strOf(fieldsOf(request)["op"]) !== "watch") {
      yield refuse("BAD_ARGS");
      return;
    }
    const service = this.autoResume();
    if (service === null) {
      yield refuse("NO_SERVICE");
      return;
    }
    yield* service.watch(signal);
  }

  /** 决策转发：官方只在服务在册时接受，缺席按 NO_SERVICE。 */
  public restoreDecide(request?: unknown): { readonly ok: true } | SentinelRefusal {
    const decision = decisionOf(fieldsOf(request));
    if (decision === null) {
      return refuse("BAD_ARGS");
    }
    const service = this.autoResume();
    if (service === null) {
      return refuse("NO_SERVICE");
    }
    service.decide(decision);
    return { ok: true };
  }

  /** 手动补一次中断恢复注入：与回合级入口走同一个调度器，冷却与配额照旧生效。
   *  reconnect 为 true 时不看 sessionId，把全部挂起快照按原 fireAt 重新排上。 */
  public resume(request?: unknown): ResumeReply | SentinelRefusal {
    const fields = fieldsOf(request);
    if (fields["reconnect"] === true) {
      const runtime = this.deps.rescue();
      if (runtime === undefined) {
        return refuse("NO_SERVICE");
      }
      try {
        return {
          ok: true,
          restored: resumeAfterReconnect(runtime, (id) => agentOf(this.deps.get, id)),
        };
      } catch (error) {
        this.deps.warn?.(`[sentinel] resume after reconnect failed: ${failureTextOf(error)}`);
        return refuse("UNAVAILABLE");
      }
    }
    const sessionId = strOf(fields["sessionId"]);
    if (sessionId === null) {
      return refuse("BAD_ARGS");
    }
    const runtime = this.deps.rescue();
    if (runtime === undefined) {
      return refuse("NO_SERVICE");
    }
    const agent = agentOf(this.deps.get, sessionId);
    if (agent === null) {
      return refuse("NOT_FOUND");
    }
    const fallbackTurn = lastTurnStartOf(runtime.eventsOf(agent.session)) ?? 0;
    // 只有完全没给才回落到最后一回合；显式给了非法值必须拒绝，不能替调用方改指定回合。
    const turn = fields["turn"] === undefined ? fallbackTurn : nonNegativeIntegerOf(fields["turn"]);
    if (turn === null) {
      return refuse("BAD_ARGS");
    }
    return {
      ok: true,
      scheduled: scheduleInjection(runtime, { agent, sessionId, turn, kind: "resume" }),
    };
  }

  /** 规则列表：客户端按项目过滤（项目键由工作目录派生，跨会话稳定）。 */
  public rules(request?: unknown): RulesReply | SentinelRefusal {
    const service = this.lessonService();
    if (service === null) {
      return refuse("NO_SERVICE");
    }
    const project = strOf(fieldsOf(request)["project"]);
    const views: RuleView[] = [];
    for (const card of service.rules()) {
      if (project === null || card.project === project) {
        views.push(ruleViewOf(card, service.isUndeterminable(card)));
      }
    }
    return { ok: true, rules: views };
  }

  /** 手动跑一轮门禁：批次 detached 起飞，完成与否由下一轮 `state` 反映。 */
  public run(request?: unknown): RunReply | SentinelRefusal {
    const fields = fieldsOf(request);
    const segment = strOf(fields["segment"]);
    if (segment === null) {
      return refuse("BAD_ARGS");
    }
    if (segment !== "gate") {
      return refuse("UNKNOWN_SEGMENT");
    }
    const sessionId = strOf(fields["sessionId"]);
    if (sessionId === null) {
      return refuse("BAD_ARGS");
    }
    const runtime = this.deps.gate();
    if (runtime === undefined) {
      return refuse("NO_SERVICE");
    }
    const outcome = runGateNow(runtime, sessionId);
    if (outcome.kind === "started") {
      return { ok: true, started: true, cwd: outcome.cwd, runId: outcome.runId };
    }
    if (outcome.kind === "disabled") {
      return refuse("DISABLED");
    }
    return outcome.kind === "busy" ? refuse("BUSY") : refuse("UNAVAILABLE");
  }

  /** 四段计数与让出段：总览页轮询它。 */
  public state(): SentinelStateView {
    return stateViewOf(this.deps.state(), this.deps.config?.());
  }

  /** 四段各自的读数（门禁/中断恢复/守卫取同一份计数，经验段另取库存）。 */
  public stats(): SentinelStatsView {
    const state = this.deps.state();
    const service = this.lessonService();
    const readings = readingsOf(state);
    return {
      lessons: service === null ? { rules: {}, count: 0 } : lessonStatsOf(service),
      guard: readings.guard,
      gate: { runs: readings.gate.runs, fails: readings.gate.fails },
      rescue: readings.rescue,
      results: readings.results,
    };
  }

  /** 起停只写四个段开关：其余 36 键不在数据面开写入接口（部署值连设置卡都不投影）。
   *  不传期望修订号：段开关是幂等的布尔量，两台标签页先后点只会收敛到最后一次。 */
  public async toggle(request?: unknown): Promise<ToggleReply | SentinelRefusal> {
    const fields = fieldsOf(request);
    const segmentText = strOf(fields["segment"]);
    if (segmentText === null) {
      return refuse("BAD_ARGS");
    }
    const segment = segmentOf(segmentText);
    if (segment === null) {
      return refuse("UNKNOWN_SEGMENT");
    }
    const { enabled } = fields;
    if (typeof enabled !== "boolean") {
      return refuse("BAD_ARGS");
    }
    const settings = this.deps.settings();
    if (settings === undefined) {
      return refuse("NO_SERVICE");
    }
    const ops: readonly SettingsPathOp[] = [
      { op: "set", path: [TOGGLE_KEY_OF[segment]], value: enabled },
    ];
    try {
      await settings.mutate(SETTINGS_NS, ops);
      return { ok: true, enabled };
    } catch {
      // 写面拒绝（只读 profile、条目不在册、并发写）一律折成同一个码：客户端只按码选文案，
      // 具体成因由宿主的 settings 服务自己记日志。
      return refuse("UNAVAILABLE");
    }
  }

  private lessonService(): LessonLoopService | null {
    const service: unknown = this.deps.get?.(LESSON_LOOP_SERVICE);
    return isLessonLoopService(service) ? service : null;
  }

  private autoResume(): AutoResumeFace | null {
    const service: unknown = this.deps.get?.("sessionAutoResume");
    return isAutoResumeFace(service) ? service : null;
  }
}

// ── 方法标记 ───────────────────────────────────────────────────────────────

/** 流方法的装饰器上下文：与 shared `markRemote` 同形，因为那里只走 name-only 那一档。 */
function streamContextOf(name: string): object {
  return {
    kind: "method",
    name,
    static: false,
    private: false,
    addInitializer: (initializer: (this: unknown) => void): void => {
      Reflect.apply(initializer, Object.create(SentinelRemoteService.prototype), []);
    },
  };
}

/** 把官方流档装饰器套到一个原型方法上。
 *
 *  返回 false 表示官方这一档没有交回可调用值：只丢这一条流方法的暴露，不让整份模块 import 失败。
 *  @param decorate `Remote({ mode: "stream" })` 的返回值
 *  @param name 方法名
 *  @returns 是否成功套上
 */
export function applyStreamDecorator(decorate: unknown, name: string): boolean {
  if (typeof decorate !== "function") {
    console.warn(
      `[sentinel] typert Remote({ mode: "stream" }) unavailable; ${name} is not exposed`,
    );
    return false;
  }
  const descriptor = Object.getOwnPropertyDescriptor(SentinelRemoteService.prototype, name);
  Reflect.apply(decorate, undefined, [descriptor?.value, streamContextOf(name)]);
  return true;
}

/** 标记一个流方法：`Remote({ mode: "stream" })` 是官方唯一的流档，shared 的 `markRemote` 到不了。 */
function markStream(name: string): void {
  // 官方这一档是**工厂**而不是构造器：`Remote` 只在带 `new` 或带方法/上下文时才是装饰器，
  // 传选项对象时返回一个装饰器函数。用 `Reflect.apply` 调它，语义与直接调用等价。
  applyStreamDecorator(Reflect.apply(Remote, undefined, [{ mode: "stream" }]), name);
}

for (const spec of SENTINEL_METHODS) {
  if (spec.mode === "stream") {
    markStream(spec.name);
  } else {
    markRemote(SentinelRemoteService.prototype, spec.name);
  }
}

/**
 * 装上官方 Remote 服务；宿主没有反射接口（替身上下文、精简装配）时安静跳过。
 *
 * 构造即注册（`TypertRemoteService` 的构造写在官方 `Service` 上），所以这里不保存实例：
 * 服务随本条目 fiber 一起卸载。重复装载时同名注册会抛，与「没有反射接口」在行为上同义，
 * 都是这一栏缺席。
 */
export function installSentinelRemote(ctx: unknown, deps: SentinelRemoteDeps): void {
  if (
    !isRecord(ctx) ||
    !isRecord(ctx["reflect"]) ||
    typeof ctx["reflect"]["provide"] !== "function"
  ) {
    return;
  }
  try {
    // oxlint-disable-next-line eslint/no-new, typescript/no-unsafe-type-assertion -- 构造即注册；接线层的宿主上下文是结构投影，官方 Service 构造只读 reflect/provide
    new SentinelRemoteService(ctx as never, deps);
  } catch (error) {
    // 同一作用域里该服务键已被占用（重复装载）只意味着这一栏少一帧；其余四段的接线在本次
    // apply 里已经完成，没有可回退的状态，但真实接线错误要留下可诊断的痕迹。
    const detail = failureTextOf(error);
    console.warn(`[sentinel] remote service not installed: ${detail}`);
  }
}
