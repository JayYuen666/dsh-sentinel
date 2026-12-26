// lib/rescue/trigger.ts —— 中断恢复的三条事件入口：失败、空闲、会话事件。
//
// 三条流各管一件事，互不越界：
//   - `agent/error`：回合级终态。分类成「可恢复」才排一次重激发。
//   - `agent/status`：唯一能看到 `idle` 的时机（此刻 `turn/end` 已写盘、agent 已空闲）。
//     成功的回合在这里复位配额、核对清单；被长度截断的回合在这里排续写。
//   - `session/event`：只记录「这轮被截断」的记录（投影里没有停止原因可读）。
//
// 官方派发会把监听器异常当成回合错误收场，所以每个入口都**永不 reject**：自家失败
// 只落在自己的日志里。
//
// 语义承认：`agent.followup` 是**另起一个新回合**，不是在同一回合里续跑。同回合续跑只能用
// `agent.steer`，那会改写用户正在等的这一轮；本任务的未完成清单走新回合。

import type { RequestFinishAction } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { ContextFormed, UserMessage } from "@deepseek-ai/dsh-llm";
import { arrayOf, fieldOf, isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import { CHECK_FINGERPRINT_UNFINISHED } from "../core/checks.ts";
import type { CheckSink } from "../core/checks.ts";
import type { SentinelSettings } from "../settings-schema.ts";
import { classifyFailure, fieldsOf } from "./failure-classify.ts";
import type { LlmFailureLike } from "./failure-classify.ts";
import {
  COMPLETED_REASON,
  MAX_TOKENS_REASON,
  lastTurnEndOf,
  numIn,
  sessionIdOf,
} from "./event-fields.ts";
import { isMaxTokensEnd } from "./max-tokens.ts";
import type { MaxTokensLedger } from "./max-tokens.ts";
import { renderTemplate } from "./messages.ts";
import type { SentinelRescueMessages } from "./messages.ts";
import { prefireCheck } from "./prefire.ts";
import { handleRequestFinish } from "./request-retry.ts";
import type { RequestRetryDeps } from "./request-retry.ts";
import type { PrefireReason } from "./prefire.ts";
import { rescueKindOf } from "./resume-scheduler.ts";
import type {
  PendingRecord,
  RescueKind,
  ResumeScheduler,
  TimerDisposer,
} from "./resume-scheduler.ts";
import type { UnfinishedSummary } from "./unfinished.ts";
import type { LessonSignalReporter } from "../lessons/signal-report.ts";

// ── 生产者身份：这条注入是本包发的 ────────────────────────────────────────────────
//
// 与 `lib/gate/trigger.ts` 同一手法：官方 `MessageSourceMap` 是可合并的和类型，每个生产者
// 声明自己的 kind。`notice` 形必须带一行 `summary`（≤120 字，随语言变）。
declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "sentinel-rescue": { readonly kind: "sentinel-rescue" } & ContextFormed;
  }
}

// 本包声明的 source kind（测试与文档引用同一份）。
export const RESCUE_SOURCE_KIND = "sentinel-rescue";

/** 挂起快照的上限：每条只占一个待办对象，但会话数会一直涨；超限淘汰最旧的一条。 */
export const MAX_SUSPENDED = 20;

// 日志落点：宿主没有注入日志服务，本仓其余降级告警都走 console。
export interface RescueLog {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
}

// 事件里本模块用到的 agent 面：`session` 是会话对象、`followup` 是排队入口。
export interface RescueTurnAgent {
  readonly session: unknown;
  readonly followup: (message: UserMessage) => void;
  /** 同回合插话入口（官方 `agent.steer`）；替身宿主可缺，缺时退回 followup 路径。 */
  readonly steer?: (message: UserMessage) => void;
}

// 注入到点那一刻还要问的两位：提供方排除表与送达面都从 agent 上实时获取。
// 两者都可缺——替身宿主与不认这二位的适配器照样能跑，只是排除表判不成立。
export interface RescueInjectAgent extends RescueTurnAgent {
  readonly model?: unknown;
  readonly options?: unknown;
}

// 中断恢复接线层跨回合复用的那几件状态。
export interface RescueRuntime {
  readonly config: () => SentinelSettings;
  readonly messages: () => SentinelRescueMessages;
  readonly log: RescueLog;
  readonly scheduler: ResumeScheduler;
  readonly maxTokens: MaxTokensLedger;
  // 宿主定时器投影：`(callback, delayMs) => disposer | undefined`（`ctx.std.timer.timeout`）。
  readonly timeout?: (callback: () => void, delayMs: number) => unknown;
  // 会话最近回合事件读取接口（由宿主在 session/event 流上增量维护；读不出来 → `undefined`）。
  readonly eventsOf: (session: unknown) => readonly unknown[] | undefined;
  /** 可选：记录一条 session/event（宿主用它维护 eventsOf 的增量缓存；缺省 = 不缓存）。 */
  readonly recordEvent?: (sessionId: string, event: unknown) => void;
  /** 可选：会话销毁时清掉增量缓存。 */
  readonly forgetEvents?: (sessionId: string) => void;
  // 待办清单读取接口（timeline 优先、todos 回退）。
  readonly unfinishedOf: (session: unknown) => UnfinishedSummary;
  // 「待办检查」的编排层挂钩：缺席时清单只记录、不发送（替身宿主与无编排层的装配）。
  readonly checks?: RescueCheckHook;
  // 注入成功后的计数上报（编排层总览页读它）；手动重问也算一次中断恢复动作。
  readonly noteRescue?: (kind: "resume" | "continue" | "reask") => void;
  /** 中断恢复事件上报经验总线；缺席时只跳过上报。 */
  readonly reportLesson?: LessonSignalReporter;
  /** 会话当前工作目录；缺席时上报不带 cwd。 */
  readonly cwdOf?: (session: unknown) => string | undefined;
  // 请求级阶梯的累积次数：每个会话在同一个回合里补发过几次，回合结束时清零。
  readonly retries: Map<string, number>;
  // 发送失败时取出的待办快照：下次连接恢复时按原 fireAt 补发。调度器里的 suspended 标记
  // 与这张表必须同生同灭，只清一边会让该会话永远按「挂起中」跳过。
  readonly suspended: Map<string, PendingRecord>;
}

/** 编排层交给中断恢复的三个动作：写一条待办、清掉它、把积压发出去。 */
export interface RescueCheckHook {
  /** 写一条待办检查（同 `fingerprint` 原地覆盖）。 */
  readonly compose: (sessionId: string, fingerprint: string, text: string) => void;
  /** 清单已闭合：丢掉该会话的这条待办。 */
  readonly clear: (sessionId: string) => void;
  /** 把该会话积压的检查合成一条消息发出去（只用得到 `followup` 这一位）。 */
  readonly flush: (sessionId: string, sink: CheckSink) => boolean;
}

// 事件 payload 里的 agent 面：`session` 是对象、`followup` 是函数才算。
export function isRescueAgent(value: unknown): value is RescueTurnAgent {
  return isRecord(value) && typeof value["followup"] === "function" && isRecord(value["session"]);
}

/** 经验上报是旁路：回调自身抛错只落日志，不能改写事件监听器永不 reject 的契约。 */
function reportSignal(runtime: RescueRuntime, signal: Parameters<LessonSignalReporter>[0]): void {
  try {
    runtime.reportLesson?.(signal);
  } catch (error) {
    // gates-allow: [silent-catch] 经验上报是旁路：上报失败只落日志，不能挡住中断恢复的排期。
    runtime.log.warn(`[sentinel] rescue lesson report failed: ${String(error)}`);
  }
}

/** 瞬时失败的证据正文：归因串、错误码与原始消息能读到的都带上。 */
function failureDetailOf(failure: Record<string, unknown>, reason: string): string {
  const fields = fieldsOf(failure);
  const head = fields.code === "" ? reason : `${reason} (${fields.code})`;
  return fields.text === "" ? head : `${head}: ${fields.text}`;
}

/** 子代理会话不吃插件注入：rescue 文案写给用户，由根会话自己决定；旧 fake 无 header 时按根会话处理。 */
function isRootSession(session: unknown): boolean {
  const header = fieldOf(session, "header");
  if (!isRecord(header)) {
    return true;
  }
  const depth = fieldOf(header, "delegationDepth");
  return !(typeof depth === "number" && depth > 0) && fieldOf(header, "origin") !== "subagent";
}

// 事件载荷收窄：agent 合格、turn 是安全整数、error 位原样带出。
interface ErrorPayload {
  readonly agent: RescueTurnAgent;
  readonly turn: number;
  readonly error: unknown;
}

function errorPayloadOf(raw: unknown): ErrorPayload | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { agent, turn } = raw;
  const ok = isRescueAgent(agent) && typeof turn === "number" && Number.isSafeInteger(turn);
  return ok ? { agent, turn, error: raw["error"] } : null;
}

// 失败最多往下剥几层：真宿主只包一层（AggregateError 的 cause 才是原失败），留一层余量给
// 「适配器再包一次」的漂移；再深就是环引用，宁可不认。
const FAILURE_UNWRAP_DEPTH = 3;

/** 监听器没有返回值时的占位：`consistent-return` 不接受与带值 return 混写的裸 `undefined`。 */
const ABSENT_CALL_RESULT: unknown = undefined;

// 从 `agent/error` 的 error 位取出可分类的那份 failure。
//
// 为什么要剥壳而不只看 `error.failure`：agent-loop 在「步骤失败且待写工具结果也落不了盘」
// 时把原失败裹进 `AggregateError` 再抛，此时 `.failure` 只在 cause 上。只读 `error.failure`
// 会把一次货真价实的 429 判成「没有 failure 面」而永不续跑。
//
// 次序：先看这一层的 `.failure`，再走 `.cause`，最后按顺序看聚合错误的成员；每下一层
// 深度减一，`FAILURE_UNWRAP_DEPTH` 用完即判无——环引用不会把这里拖成死循环。
// 递归用的 `null` 是「没找到」的哨兵：返回类型带 `undefined` 会让每个 `return` 各自
// 承担一种语义，而递归的「未命中」只需要一种。
function unwrapFailure(error: unknown, depth: number): LlmFailureLike | null {
  const direct = isRecord(error) ? error["failure"] : undefined;
  if (isRecord(direct)) {
    return direct;
  }
  if (depth <= 0) {
    return null;
  }
  const fromCause = unwrapFailure(isRecord(error) ? error["cause"] : undefined, depth - 1);
  if (fromCause !== null) {
    return fromCause;
  }
  for (const member of arrayOf(isRecord(error) ? error["errors"] : undefined)) {
    const fromMember = unwrapFailure(member, depth - 1);
    if (fromMember !== null) {
      return fromMember;
    }
  }
  return null;
}

// 读不到 failure 面时交回空对象：分类器与证据拼装都按同一份「字段全缺」处理。
function failureFaceOf(error: unknown): Record<string, unknown> {
  const face = unwrapFailure(error, FAILURE_UNWRAP_DEPTH);
  return face === null ? {} : { ...face };
}

// 当前会话「下次要用的提供方」：`model.current()?.provider` 优先，回落 `options.provider`。
// 只用于排期准入（要不要对这个提供方动手），不用于失败归因。
function readProviderOf(choice: unknown): string | undefined {
  const provider = isRecord(choice) ? choice["provider"] : undefined;
  return typeof provider === "string" ? provider : undefined;
}

function providerOf(agent: RescueInjectAgent): string | undefined {
  const model = isRecord(agent.model) ? agent.model : undefined;
  const current = isRecord(model) ? model["current"] : undefined;
  const selected =
    typeof current === "function" ? readProviderOf(Reflect.apply(current, model, [])) : undefined;
  const options = isRecord(agent.options) ? agent.options : undefined;
  const fallback = options === undefined ? undefined : options["provider"];
  return selected ?? (typeof fallback === "string" ? fallback : undefined);
}

// 三类注入各自的延迟 / 冷却 / 配额（设置接口那九个数值键）。
interface KindLimits {
  readonly delayMs: number;
  readonly cooldownMs: number;
  readonly maxResumes: number;
}

function limitsOf(config: SentinelSettings, kind: RescueKind): KindLimits {
  if (kind === "continue") {
    return {
      delayMs: config.rescueContinueDelayMs,
      cooldownMs: config.rescueContinueCooldownMs,
      maxResumes: config.rescueMaxContinues,
    };
  }
  if (kind === "unfinished") {
    return {
      delayMs: config.rescueUnfinishedDelayMs,
      cooldownMs: config.rescueUnfinishedCooldownMs,
      maxResumes: config.rescueMaxUnfinished,
    };
  }
  return {
    delayMs: config.rescueResumeDelayMs,
    cooldownMs: config.rescueResumeCooldownMs,
    maxResumes: config.rescueMaxResumes,
  };
}

// 三类注入各自的整行文案。
function textOf(messages: SentinelRescueMessages, kind: RescueKind): string {
  if (kind === "continue") {
    return messages.continueText;
  }
  return kind === "unfinished" ? messages.unfinishedText : messages.resumeText;
}

// 三类注入各自的折叠态摘要（官方 notice 形必带一行 ≤120 字的 summary）。
function summaryOf(messages: SentinelRescueMessages, kind: RescueKind): string {
  if (kind === "continue") {
    return messages.continueNoticeSummary;
  }
  return kind === "unfinished" ? messages.unfinishedNoticeSummary : messages.resumeNoticeSummary;
}

// 一条注入消息：`notice` 形（一次性发生的事），带折叠态摘要。
export function rescueMessageOf(messages: SentinelRescueMessages, kind: RescueKind): UserMessage {
  return createUserMessage({
    content: [{ type: "text", text: textOf(messages, kind) }],
    source: { kind: RESCUE_SOURCE_KIND, form: "notice", summary: summaryOf(messages, kind) },
  });
}

/** `steer` 版未完成文案：同一回合内插话，不另起回合。 */
function steerMessageOf(messages: SentinelRescueMessages): UserMessage {
  return createUserMessage({
    content: [{ type: "text", text: messages.steerUnfinishedText }],
    source: {
      kind: RESCUE_SOURCE_KIND,
      form: "notice",
      summary: messages.unfinishedNoticeSummary,
    },
  });
}

// 定时器 disposer 的形状收窄（替身宿主可能交回 undefined）。
function disposerOf(raw: unknown): TimerDisposer | undefined {
  return typeof raw === "function"
    ? (): void => {
        Reflect.apply(raw, undefined, []);
      }
    : undefined;
}

// 一行结构化的跳过日志（会话、种类、原因都给出来，便于现场对账）。
function logSkip(sessionId: string, kind: RescueKind, reason: string): string {
  return `[sentinel] rescue injection skipped (${sessionId}, ${kind}): ${reason}`;
}

// 一行结构化的排期日志。
function logSchedule(sessionId: string, kind: RescueKind, delayMs: number): string {
  return `[sentinel] rescue injection scheduled (${sessionId}, ${kind}) in ${String(delayMs)}ms`;
}

export interface InjectionInput {
  readonly agent: RescueInjectAgent;
  readonly sessionId: string;
  readonly turn: number;
  readonly kind: RescueKind;
  readonly chainDelayMs?: number;
}

// 作废一次注入并记录（判据不成立不是错误，按 info 记，成因进日志）。
function dropInjection(runtime: RescueRuntime, input: InjectionInput, reason: PrefireReason): void {
  runtime.scheduler.settle(input.sessionId, "skipped");
  // 这次排期的未完成清单已经不发了：队列里那条待发检查一并撤掉，免得被别的来源的 flush 带走。
  if (input.kind === "unfinished") {
    runtime.checks?.clear(input.sessionId);
  }
  runtime.log.info(logSkip(input.sessionId, input.kind, reason));
}

// 把一份待办快照登记进挂起表；满了淘汰最旧的一条并解除它的挂起标记。
function rememberSuspended(
  runtime: RescueRuntime,
  sessionId: string,
  pending: PendingRecord,
): void {
  runtime.suspended.delete(sessionId);
  runtime.suspended.set(sessionId, pending);
  for (const oldest of runtime.suspended.keys()) {
    if (runtime.suspended.size <= MAX_SUSPENDED) {
      break;
    }
    runtime.suspended.delete(oldest);
    runtime.scheduler.releaseSuspended(oldest);
    runtime.log.warn(`[sentinel] rescue suspended snapshot evicted (${oldest})`);
  }
}

/** 丢弃某会话的挂起快照并解除调度器的挂起标记；返回是否真有一条快照被丢掉。
 *  取消注入与会话释放共用这一份：只清一边会让该会话永远按「挂起中」跳过。 */
export function dropSuspended(runtime: RescueRuntime, sessionId: string): boolean {
  const dropped = runtime.suspended.delete(sessionId);
  runtime.scheduler.releaseSuspended(sessionId);
  return dropped;
}

// 发送失败：取出待办快照等重连补发；取不出时按普通跳过结算。
function suspendInjection(runtime: RescueRuntime, sessionId: string, error: unknown): void {
  const pending = runtime.scheduler.suspendSession(sessionId);
  if (pending === null) {
    runtime.scheduler.settle(sessionId, "skipped");
    runtime.log.error(`[sentinel] rescue followup failed: ${String(error)}`);
    return;
  }
  rememberSuspended(runtime, sessionId, pending);
  runtime.log.error(
    `[sentinel] rescue followup failed: ${String(error)}; the injection stays suspended until reconnect`,
  );
}

// 到点那一刻的复核与发送：任何一条判据不成立都只让这次注入静默作废。
function runInjection(runtime: RescueRuntime, input: InjectionInput): void {
  const { agent, sessionId, turn, kind } = input;
  let verdict: ReturnType<typeof prefireCheck>;
  try {
    verdict = prefireCheck({
      agent,
      config: runtime.config(),
      provider: providerOf(agent),
      turn,
      events: runtime.eventsOf(agent.session),
    });
  } catch (error) {
    // 复核本身失败也必须结算：pending 留在记录里会让该会话后续的注入全部让出。
    runtime.scheduler.settle(sessionId, "skipped");
    runtime.log.error(`[sentinel] rescue pre-fire check failed: ${String(error)}`);
    return;
  }
  if (!verdict.ready) {
    dropInjection(runtime, input, verdict.reason);
    return;
  }
  try {
    // 未完成路径优先把合流队列（门禁失败 + todo 清单）当一条消息发出去；
    // 队列为空才退回通用文案，避免“排了期却只发一句空话”。
    if (kind === "unfinished" && runtime.checks?.flush(sessionId, agent) === true) {
      runtime.scheduler.settle(sessionId, "fired");
      return;
    }
    agent.followup(rescueMessageOf(runtime.messages(), kind));
    runtime.scheduler.settle(sessionId, "fired");
    if (kind !== "unfinished") {
      runtime.noteRescue?.(kind);
    }
  } catch (error) {
    suspendInjection(runtime, sessionId, error);
  }
}

// 挂上定时器；到点后的复核与发送由 `runInjection` 负责。返回是否真的挂上。
function armInjection(runtime: RescueRuntime, input: InjectionInput, delayMs: number): boolean {
  const { sessionId, kind } = input;
  const timer = runtime.timeout;
  if (timer === undefined) {
    runtime.scheduler.settle(sessionId, "skipped");
    runtime.log.warn(logSkip(sessionId, kind, "no-timer"));
    return false;
  }
  let dispose: TimerDisposer | undefined;
  try {
    dispose = disposerOf(
      timer((): void => {
        runInjection(runtime, input);
      }, delayMs),
    );
  } catch (error) {
    runtime.scheduler.settle(sessionId, "skipped");
    runtime.log.error(`[sentinel] rescue timer registration failed: ${String(error)}`);
    return false;
  }
  if (dispose === undefined) {
    runtime.scheduler.settle(sessionId, "skipped");
    runtime.log.warn(logSkip(sessionId, kind, "no-timer"));
    return false;
  }
  return runtime.scheduler.attachTimer(sessionId, dispose);
}

// 排一次注入：决策 → 挂定时器 → 到点复核发送。返回是否排上。
export function scheduleInjection(runtime: RescueRuntime, input: InjectionInput): boolean {
  const { sessionId, kind } = input;
  const limits = limitsOf(runtime.config(), kind);
  const decision = runtime.scheduler.onFailure({
    sessionId,
    turn: input.turn,
    kind,
    delayMs: limits.delayMs,
    cooldownMs: limits.cooldownMs,
    maxResumes: limits.maxResumes,
    ...(input.chainDelayMs === undefined ? {} : { chainDelayMs: input.chainDelayMs }),
  });
  if (decision.action === "skip") {
    runtime.log.info(logSkip(sessionId, kind, decision.reason));
    return false;
  }
  if (!armInjection(runtime, input, decision.delayMs)) {
    return false;
  }
  runtime.log.info(logSchedule(sessionId, kind, decision.delayMs));
  return true;
}

/** 会话查找：重连补发只认还活着的 agent；查不到就丢弃快照，不凭空造一次注入。 */
export type RescueAgentLookup = (sessionId: string) => RescueInjectAgent | null | undefined;

/** 把一条挂起快照放回调度器并重新武装；配置关闭、agent 不在册或快照作废时只解除挂起。 */
function restoreSnapshot(
  runtime: RescueRuntime,
  sessionId: string,
  pending: PendingRecord,
  agentOf: RescueAgentLookup,
  enabled: boolean,
): boolean {
  if (!enabled) {
    runtime.scheduler.releaseSuspended(sessionId);
    runtime.log.info(
      `[sentinel] rescue suspended snapshot released (${sessionId}): rescue disabled`,
    );
    return false;
  }
  const agent = agentOf(sessionId);
  if (agent === null || agent === undefined) {
    runtime.scheduler.releaseSuspended(sessionId);
    runtime.log.info(
      `[sentinel] rescue suspended snapshot released (${sessionId}): session not found`,
    );
    return false;
  }
  if (!runtime.scheduler.restorePending(sessionId, pending)) {
    runtime.scheduler.releaseSuspended(sessionId);
    runtime.log.info(`[sentinel] rescue suspended snapshot released (${sessionId}): superseded`);
    return false;
  }
  const kind = rescueKindOf(pending.kind);
  const delayMs = runtime.scheduler.remainingMsFor(pending.fireAt);
  if (!armInjection(runtime, { agent, sessionId, turn: pending.turn, kind }, delayMs)) {
    return false;
  }
  runtime.log.info(
    `[sentinel] rescue injection restored (${sessionId}, ${kind}) in ${String(delayMs)}ms`,
  );
  return true;
}

/** 连接恢复后按原 fireAt 补发全部挂起快照；返回真正挂上定时器的条数。 */
export function resumeAfterReconnect(runtime: RescueRuntime, agentOf: RescueAgentLookup): number {
  if (runtime.suspended.size === 0) {
    return 0;
  }
  const snapshots = [...runtime.suspended];
  runtime.suspended.clear();
  const enabled = runtime.config().rescueEnabled;
  let restored = 0;
  for (const [sessionId, pending] of snapshots) {
    if (restoreSnapshot(runtime, sessionId, pending, agentOf, enabled)) {
      restored += 1;
    }
  }
  return restored;
}

// `agent/error`：分类成可恢复才排重激发。
function handleError(runtime: RescueRuntime, raw: unknown): void {
  const payload = errorPayloadOf(raw);
  if (payload === null) {
    return;
  }
  const failure = failureFaceOf(payload.error);
  const verdict = classifyFailure(failure);
  const sessionId = sessionIdOf(payload.agent.session);
  if (sessionId === "" || !isRootSession(payload.agent.session)) {
    return;
  }
  const config = runtime.config();
  if (!config.rescueEnabled) {
    runtime.log.info(logSkip(sessionId, "resume", "plugin-disabled"));
    return;
  }
  if (!verdict.resumable) {
    runtime.log.info(logSkip(sessionId, "resume", verdict.reason));
    return;
  }
  reportSignal(runtime, {
    category: "transient-failure",
    cwd: runtime.cwdOf?.(payload.agent.session),
    sessionId,
    signature: verdict.reason,
    detail: failureDetailOf(failure, verdict.reason),
  });
  const chainDelayMs =
    runtime.scheduler.resumeCountOf(sessionId) > 0 ? config.rescueChainResumeDelayMs : undefined;
  scheduleInjection(runtime, {
    agent: payload.agent,
    sessionId,
    turn: payload.turn,
    kind: "resume",
    ...(chainDelayMs === undefined ? {} : { chainDelayMs }),
  });
}

// 消费一次「这轮被长度截断」的记录并排一条续写注入。返回是否排上。
//
// 记录与消费必须分开：`turn/end{max-tokens}` 落在 `session/event` 上，而只有 `idle` 才是
// 「现在可以往会话里放一条新消息」的时机。两个监听器的先后不保证，所以事件只记录，
// 这里再取走——取走即删，同一份截断不会排出两条注入。
export function continueMaxTokens(
  runtime: RescueRuntime,
  sessionId: string,
  agent: RescueInjectAgent,
  fallbackTurn?: number,
): boolean {
  if (!runtime.config().rescueEnabled) {
    runtime.maxTokens.take(sessionId);
    runtime.log.info(logSkip(sessionId, "continue", "plugin-disabled"));
    return false;
  }
  const noted = runtime.maxTokens.take(sessionId);
  // idle 可能早于 session/event 到达：此时记录还没记上，但 idle 读到的 turn/end 已经
  // 证明这一轮被截断，直接用那个回合号续写；迟到的事件由 handledTurn 拦掉。
  const turn = noted ?? fallbackTurn;
  if (turn === undefined) {
    return false;
  }
  if (noted === undefined) {
    runtime.maxTokens.forget(sessionId);
  }
  reportSignal(runtime, {
    category: "max-tokens",
    cwd: runtime.cwdOf?.(agent.session),
    sessionId,
    signature: "max-tokens",
    detail: `turn ${String(turn)} ended at max-tokens`,
  });
  return scheduleInjection(runtime, { agent, sessionId, turn, kind: "continue" });
}

export { CHECK_FINGERPRINT_UNFINISHED } from "../core/checks.ts";

// 未完成清单的逐条渲染（条目文字读不到时退回「不可读」那一句）。
function itemsTextOf(messages: SentinelRescueMessages, summary: UnfinishedSummary): string {
  const items =
    summary.items.length === 0
      ? messages.unfinishedItemsOpaque.replace("{count}", String(summary.count))
      : summary.items
          .map((title) => renderTemplate(messages.unfinishedItemLine, { title }))
          .join("\n");
  return renderTemplate(messages.checkUnfinishedLine, { count: summary.count, items });
}

/** 成功且空闲：清单还有未闭合项就**记一次待办**，并按设置决定何时处理。
 *
 *  `rescueResumeOnOpenTodos` 关掉时只发待办检查，不再自动续跑；打开时：
 *  - followup 模式：按 `rescueUnfinishedDelayMs` 排期，到点把合流队列当一条消息发出去；
 *  - steer 模式：同一回合由 `turn-stopping` 抢先处理（见 `handleTurnStopping`），
 *    这里不能再排一条 followup，否则同一清单会在一回合里被说两遍。
 */
function noteUnfinished(
  runtime: RescueRuntime,
  agent: RescueTurnAgent,
  sessionId: string,
  turn: number,
): void {
  const hook = runtime.checks;
  const config = runtime.config();
  if (!config.rescueEnabled) {
    hook?.clear(sessionId);
    return;
  }
  const summary = runtime.unfinishedOf(agent.session);
  if (summary.count > 0) {
    reportSignal(runtime, {
      category: "unfinished-turn",
      cwd: runtime.cwdOf?.(agent.session),
      sessionId,
      signature: "unfinished-turn",
      detail: `turn ${String(turn)} ended with ${String(summary.count)} open item(s)`,
    });
    hook?.compose(
      sessionId,
      CHECK_FINGERPRINT_UNFINISHED,
      itemsTextOf(runtime.messages(), summary),
    );
    if (config.rescueResumeOnOpenTodos) {
      if (config.rescueUnfinishedSteerMode && runtime.scheduler.steerHandled(sessionId, turn)) {
        hook?.clear(sessionId);
        runtime.log.info(
          `[sentinel] rescue todo handled by steer (${sessionId}, turn ${String(turn)})`,
        );
        return;
      }
      if (!scheduleInjection(runtime, { agent, sessionId, turn, kind: "unfinished" })) {
        hook?.flush(sessionId, agent);
      }
    } else {
      hook?.flush(sessionId, agent);
    }
    runtime.log.info(
      `[sentinel] rescue todo list still has ${String(summary.count)} open item(s) (${sessionId}, ${summary.source})`,
    );
    return;
  }
  hook?.clear(sessionId);
  runtime.scheduler.onTodosClosed(sessionId);
}

// `agent/status`：只在 `idle` 上做事。
//
// 为什么不能挂在 `agent/turn-stopping` 上：那个事件派发时 `agent.status` 仍是 `running`，
// 而且失败与 max-tokens 回合根本不进那条路。`idle` 是唯一能确定「这一轮真的结束了」的时机。
function handleIdle(runtime: RescueRuntime, raw: unknown): void {
  if (!isRecord(raw)) {
    return;
  }
  const { agent } = raw;
  if (!isRescueAgent(agent) || raw["status"] !== "idle") {
    return;
  }
  const sessionId = sessionIdOf(agent.session);
  if (sessionId === "" || !isRootSession(agent.session)) {
    return;
  }
  const end = lastTurnEndOf(runtime.eventsOf(agent.session));
  const turn = end?.turn;
  if (
    end === undefined ||
    turn === undefined ||
    !runtime.scheduler.noteTurnHandled(sessionId, turn)
  ) {
    return;
  }
  // 回合结束：请求级阶梯的累积次数归零，下一个回合从第一档重新开始。
  runtime.retries.delete(sessionId);
  if (end.reasonKind === MAX_TOKENS_REASON) {
    continueMaxTokens(runtime, sessionId, agent, turn);
    return;
  }
  if (end.reasonKind !== COMPLETED_REASON) {
    return;
  }
  runtime.scheduler.onSuccess(sessionId);
  noteUnfinished(runtime, agent, sessionId, turn);
}

// `agent/turn-stopping`：steer 模式的唯一时机。此时回合还没关，`agent.steer` 能在同回合
// 再开一步；followup 模式不在这里动，它走 idle 之后的延迟排期。
function handleTurnStopping(runtime: RescueRuntime, raw: unknown): void {
  if (!isRecord(raw)) {
    return;
  }
  const { agent } = raw;
  if (!isRescueAgent(agent) || typeof agent.steer !== "function") {
    return;
  }
  const { turn } = raw;
  if (typeof turn !== "number" || !Number.isSafeInteger(turn)) {
    return;
  }
  const config = runtime.config();
  if (
    !config.rescueEnabled ||
    !config.rescueResumeOnOpenTodos ||
    !config.rescueUnfinishedSteerMode
  ) {
    return;
  }
  const sessionId = sessionIdOf(agent.session);
  if (sessionId === "" || !isRootSession(agent.session)) {
    return;
  }
  if (runtime.scheduler.hasPending(sessionId)) {
    return;
  }
  const summary = runtime.unfinishedOf(agent.session);
  if (summary.count === 0) {
    return;
  }
  if (!runtime.scheduler.consumeUnfinishedQuota(sessionId, config.rescueMaxUnfinished)) {
    return;
  }
  if (!runtime.scheduler.claimSteer(sessionId, turn)) {
    runtime.scheduler.refundUnfinishedQuota(sessionId);
    return;
  }
  try {
    agent.steer(steerMessageOf(runtime.messages()));
    runtime.log.info(
      `[sentinel] rescue todo steered (${sessionId}, turn ${String(turn)}, ${String(summary.count)} open)`,
    );
  } catch (error) {
    // gates-allow: [silent-catch] 插话失败不影响会话本身：重抛会把宿主的事件派发打成回合错误。
    runtime.scheduler.unclaimSteer(sessionId, turn);
    runtime.scheduler.refundUnfinishedQuota(sessionId);
    runtime.log.error(`[sentinel] rescue steer failed: ${String(error)}`);
  }
}

// `session/event`：记录最近回合事件（供 idle / prefire 同步读）与「这轮被截断」的记录。
function handleSessionEvent(runtime: RescueRuntime, session: unknown, event: unknown): void {
  const sessionId = sessionIdOf(session);
  if (sessionId === "") {
    return;
  }
  runtime.recordEvent?.(sessionId, event);
  if (!isMaxTokensEnd(event)) {
    return;
  }
  const turn = numIn(event, "turn");
  if (turn !== undefined && !runtime.scheduler.handledTurn(sessionId, turn)) {
    runtime.maxTokens.note(sessionId, turn);
  }
}

// 宿主事件面的那两位（`on` 订阅、`effect` 回收）。
export interface RescueHost {
  readonly on?: (event: string, listener: (...args: never[]) => unknown) => unknown;
  readonly effect?: (factory: () => () => void, label: string) => unknown;
}

/** 请求级阶梯要的那几件状态：配置、日志、累积次数、宿主定时器与插件卸载信号。 */
function requestDepsOf(runtime: RescueRuntime, lifetime: AbortSignal): RequestRetryDeps {
  const { config, log, retries, timeout } = runtime;
  return { config, log, retries, lifetime, ...(timeout === undefined ? {} : { timeout }) };
}

// 把一次 `ctx.on` 的返还收成 disposer 并立刻交给 `ctx.effect` 回收。
// 每一步都不抛：接线失败只意味着这一路中断恢复降级，不该让条目装载失败。
export function wireRescue(host: RescueHost, runtime: RescueRuntime): void {
  const subscribe = host.on;
  if (typeof subscribe !== "function") {
    return;
  }
  const disposed: (() => void)[] = [];
  // 卸载信号：正在等待的请求级阶梯随它落定，避免 `agent/request-finish` waterfall 永不返回。
  const lifetime = new AbortController();
  const fail = (event: string, error: unknown): void => {
    runtime.log.error(`[sentinel] rescue listener failed (${event}): ${String(error)}`);
  };
  const bind = (event: string, listener: (...args: never[]) => unknown): void => {
    // 监听器抛错会打断宿主的事件派发；异步监听器的 reject 还会变成未处理拒绝。
    const settleAsync = async (value: unknown): Promise<void> => {
      try {
        await value;
      } catch (error) {
        fail(event, error);
      }
    };
    const guarded = (...args: never[]): unknown => {
      let out: unknown = ABSENT_CALL_RESULT;
      try {
        out = listener(...args);
        if (typeof out === "object" && out !== null && "then" in out) {
          void settleAsync(out);
        }
      } catch (error) {
        fail(event, error);
      }
      return out;
    };
    let raw: unknown;
    try {
      raw = Reflect.apply(subscribe, host, [event, guarded]);
    } catch (error) {
      // gates-allow: [silent-catch] 订阅失败只降级这一路中断恢复，不该让条目装载失败
      runtime.log.error(`[sentinel] rescue subscribe failed (${event}): ${String(error)}`);
      return;
    }
    const dispose = disposerOf(raw);
    if (dispose !== undefined) {
      disposed.push(dispose);
    }
  };
  bind("agent/error", (raw: unknown): void => {
    handleError(runtime, raw);
  });
  bind("agent/status", (raw: unknown): void => {
    handleIdle(runtime, raw);
  });
  bind("agent/turn-stopping", (raw: unknown): void => {
    handleTurnStopping(runtime, raw);
  });
  bind("session/event", (session: unknown, event: unknown): void => {
    handleSessionEvent(runtime, session, event);
  });
  bind("session/disposed", (session: unknown): void => {
    const sessionId = sessionIdOf(session);
    if (sessionId !== "") {
      runtime.maxTokens.forget(sessionId);
      runtime.forgetEvents?.(sessionId);
      dropSuspended(runtime, sessionId);
    }
  });
  // waterfall 监听接口：官方的 `next` 由本阶梯决定什么时候问、问完怎么答。
  bind("agent/request-finish", (raw: unknown, next: unknown): Promise<RequestFinishAction> =>
    handleRequestFinish(requestDepsOf(runtime, lifetime.signal), raw, next),
  );
  if (disposed.length === 0) {
    return;
  }
  const release = (): void => {
    lifetime.abort(new Error("dsh-sentinel rescue listeners disposed"));
    for (const dispose of disposed) {
      dispose();
    }
  };
  if (typeof host.effect !== "function") {
    runtime.log.warn("[sentinel] rescue listeners have no effect hook; they stay installed");
    return;
  }
  try {
    // `effect` 的工厂返回撤除函数（官方契约 `() => () => void`），不是自己执行撤除。
    host.effect(() => release, "sentinel: rescue events");
  } catch (error) {
    // gates-allow: [silent-catch] 回收登记失败只意味着监听器不会随条目卸载，加载照常继续
    runtime.log.error(`[sentinel] rescue effect registration failed: ${String(error)}`);
  }
}
