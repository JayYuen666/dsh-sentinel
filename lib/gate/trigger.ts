// lib/gate/trigger.ts —— 回合结束的那一跳：把本回合的编辑折成门禁批次，失败就在同回合续跑修复。
//
// 触发点是官方 `agent/turn-stopping`（serial，payload `{agent, turn, signal}`，派发点会等待监听器
// 的 promise）。三件事必须一次做完：**只对根会话**、**同回合的修复次数由配额封顶**、**监听器
// 自己绝不抛**——官方的派发点会把监听器异常当成回合错误收场（`contract-regressions.spec.ts`
// 有一条同名用例钉着）。
//
// 修复指令走 `agent.steer`（next-step）：宿主在 turn-stopping 里看到新的 steer 会再跑一步，
// 这一步结束后再次触发同一个回合的 turn-stopping，所以这里不能用回合键去重，而是按
// 「会话 + 回合」的配额限制重入次数。
//
// 编辑取材复用 `sentinel.toolLedger` 投影：`lib/gate/edits.ts` 的 `editSourceOf` 已经把
// 「投影优先、日志回扫补充」收成同形状的一份，游标因此不必区分来源。

import path from "node:path";

import { type ContextFormed, createUserMessage, type UserMessage } from "@deepseek-ai/dsh-llm";
import type { Session } from "@deepseek-ai/dsh-session";
import { isPathInside, isRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import type { CheckSink } from "../core/checks.ts";
import type { LedgerReader } from "../guard/evidence.ts";
import { stringIdOf } from "../guard/evidence.ts";
import type { SentinelSettings } from "../settings-schema.ts";
import { effectiveCwdOf } from "../guard/guard.ts";
import {
  type GateBatchResult,
  type GateNotice,
  type GateQuotaEntry,
  runGateBatch,
} from "./batch.ts";
import { type EditAccumulator, editSourceOf, noteEditsSince } from "./edits.ts";
import { detectGate, type Gate, type ProjectRoot } from "./engine.ts";
import { type GateLog, type GateShell, gateCommandText } from "./gates.ts";
import { fenceToolOutput, renderTemplate, type SentinelGateMessages } from "./messages.ts";
import {
  type GatePolicy,
  type GateRootCounter,
  type GateSessionCounter,
  gatePolicyOf,
  grantGateRoots,
  isRootSession,
  releaseGrants,
  resolveGateSandbox,
  shouldRunGate,
} from "./policy.ts";
import { PKG_MANIFEST, projectRootsOf } from "./roots.ts";
import { GATE_KIND_CODE_FAILURE, type GateOutcome, type ManualGateState } from "./types.ts";
import type { LessonSignalReporter } from "../lessons/signal-report.ts";

// ── 生产者身份：这条修复指令是本包发的 ────────────────────────────────────────────
//
// 与 `lib/core/postflight.ts` 的 `sentinel-preflight` 同一手法：官方 `MessageSourceMap` 是可合并的
// 和类型，每个生产者声明自己的 kind。`notice` 形必须带一行 `summary`（≤120 字，随语言变）。

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "sentinel-gate": { readonly kind: "sentinel-gate" } & ContextFormed;
  }
}

/** 本包声明的那个 source kind（测试与文档引用同一份）。 */
export const GATE_SOURCE_KIND = "sentinel-gate";

/** 回合结束事件里本模块用到的那两位：`session` 是官方 `Session`，`steer` 是官方同回合续跑入口。 */
export interface GateTurnAgent {
  readonly session: Session;
  readonly steer: (message: UserMessage) => void;
}

/** 一次回合结束的入参（由事件 payload 收窄而来）。 */
export interface GateTurnPayload {
  readonly agent: GateTurnAgent;
  readonly turn: number;
  readonly signal?: AbortSignal;
}

/** 门禁批次的运行时状态：装配处建一份、跨回合复用（游标、配额、累计计数都住在这里）。 */
export interface GateRuntime {
  readonly get?: (name: string) => unknown;
  /** 记录读取接口（`undefined` = 投影注册表缺席，取材退回会话日志回扫）。 */
  readonly ledgerOf: LedgerReader | undefined;
  readonly config: () => SentinelSettings;
  readonly messages: () => SentinelGateMessages;
  readonly log: GateLog;
  /** 每会话的编辑游标（会话日志位，只增不减）。 */
  readonly cursors: Map<string, number>;
  /** 每会话被编辑且需要过门禁的文件（容量上限、去重与会话隔离都在累加器里）。 */
  readonly acc: EditAccumulator;
  readonly roots: GateRootCounter;
  readonly sessions: GateSessionCounter;
  /** 按回合键记录的修复注入额度（`gate:<sessionId>:<turn>`；该回合批次通过才清零）。 */
  readonly quota: Map<string, GateQuotaEntry>;
  /** 编排层挂钩（缺席时退回「每条失败各发一条 steer」的老路）。 */
  readonly checks?: GateCheckHook;
  /** 每会话在途批次的取消柄：会话销毁时中止整批命令，不让 detached 门禁继续跑。 */
  readonly batches?: Map<string, AbortController>;
  /** 手动门禁批次的结果变化：编排层据此记录最近一次手动运行。 */
  readonly noteManual?: (value: ManualGateState) => void;
  /** 批次失败时上报经验总线；缺席时只跳过上报。 */
  readonly reportLesson?: LessonSignalReporter;
  readonly now?: () => number;
}

/** 编排层交给门禁的四个动作：写一条待办、批次末尾统一发送、上报结论计数。 */
export interface GateCheckHook {
  /** 写一条待办检查（同 `fingerprint` 原地覆盖）。 */
  readonly compose: (sessionId: string, fingerprint: string, text: string) => void;
  /** 把该会话积压的检查合成一条消息发出去（只用得到 `followup` 这一位，门禁把它接到 steer 上）。 */
  readonly flush: (sessionId: string, sink: CheckSink) => boolean;
  /** 一条门禁结论记录。 */
  readonly noteGate: (passed: boolean) => void;
}

/** 宿主交回的 `shell` 是不是能跑门禁的那一档（`resolve` + `execute` 两位都在）。 */
export function isGateShell(raw: unknown): raw is GateShell {
  return (
    typeof raw === "object" &&
    raw !== null &&
    typeof Reflect.get(raw, "resolve") === "function" &&
    typeof Reflect.get(raw, "execute") === "function"
  );
}

/** `agent` 那一侧的形状判据（`session` 是带 `header` 的对象，`steer` 是函数）。 */
function isTurnAgent(value: unknown): value is GateTurnAgent {
  if (!isRecord(value)) {
    return false;
  }
  const { session, steer } = value;
  return typeof steer === "function" && isRecord(session) && isRecord(session["header"]);
}

/** 事件 payload 的形状收窄：agent 合格且 turn 是数字。 */
/** 已验证是 record 之后的形状收窄：不合格回 null，合格就交出收窄后的 payload。 */
function payloadOf(raw: Readonly<Record<string, unknown>>): GateTurnPayload | null {
  const { agent, turn, signal } = raw;
  if (typeof turn !== "number" || !isTurnAgent(agent)) {
    return null;
  }
  return { agent, turn, ...(signal instanceof AbortSignal ? { signal } : {}) };
}

export function turnPayloadOf(raw: unknown): GateTurnPayload | undefined {
  // 单一出口（本仓 lint 开了 consistent-return 且 treatUndefinedAsUnspecified）：
  // 内部用 null 表示「不是这个形状」，到这里才折回对外的 undefined。
  const payload = isRecord(raw) ? payloadOf(raw) : null;
  return payload ?? undefined;
}

/** 会话**当前**工作目录：`header.cwd` 只是创建期快照，活目录以 `workingDirectory` 为准。 */
function sessionCwdOf(runtime: GateRuntime, session: Session): string | undefined {
  return effectiveCwdOf({ get: runtime.get }, session);
}

/** 会话当前是否选中了远端执行宿主：返回宿主 id；探测失败时也按远端处理，不退回本地目录。 */
function remoteHostIdOf(runtime: GateRuntime, session: Session): string | undefined {
  const service = runtime.get?.("workingDirectory");
  const host = isRecord(service) ? service["host"] : undefined;
  if (typeof host !== "function") {
    return undefined as string | undefined;
  }
  try {
    const selected: unknown = Reflect.apply(host, service, [session]);
    if (!isRecord(selected)) {
      return undefined as string | undefined;
    }
    return typeof selected["id"] === "string" && selected["id"].length > 0
      ? selected["id"]
      : "unknown";
  } catch {
    return "unknown";
  }
}

/** 回合配额键：会话 + 回合；同一回合的续跑共用这份额度。 */
export function turnKeyOf(sessionId: string, turn: number): string {
  return `gate:${sessionId}:${String(turn)}`;
}

/** 探测一个根会跑哪些门禁（`projectRootsOf` 的判定钩子）。 */
function detectOf(policy: GatePolicy): (root: ProjectRoot) => readonly Gate[] {
  return (root: ProjectRoot): readonly Gate[] =>
    detectGate([root], policy.pnpmScripts, { securityAudit: policy.securityAudit });
}

/** 同一条通知在三处话术里各用哪份模板（人读文案与待办行只差这一组键）。 */
interface NoticeTemplates {
  readonly gaveUp: string;
  readonly failed: string;
  readonly notRun: string;
}

/** 一条通知渲染成人读文案：代码失败与"没跑成"是两种话术，配额用尽又是第三种。 */
function renderNotice(notice: GateNotice, templates: NoticeTemplates): string {
  const command = gateCommandText(notice.gate);
  const { root } = notice.gate;
  if (notice.kind === "gaveUp") {
    return renderTemplate(templates.gaveUp, { attempts: notice.attempts, command, root });
  }
  const text = fenceToolOutput(notice.problem.text);
  return notice.problem.kind === GATE_KIND_CODE_FAILURE
    ? renderTemplate(templates.failed, { command, root, output: text })
    : renderTemplate(templates.notRun, { command, root, reason: text });
}

function noticeTextOf(messages: SentinelGateMessages, notice: GateNotice): string {
  return renderNotice(notice, {
    gaveUp: messages.gaveUp,
    failed: messages.gateFailed,
    notRun: messages.gateNotRun,
  });
}

/** 一条通知渲染成「待办检查」里的一行（合流层的条目正文）。 */
export function checkLineOf(messages: SentinelGateMessages, notice: GateNotice): string {
  return renderNotice(notice, {
    gaveUp: messages.checkGaveUpLine,
    failed: messages.checkFailedLine,
    notRun: messages.checkNotRunLine,
  });
}

/** 合流条目的幂等键：同一条门禁在同一批里只留一条（后到的正文覆盖先到的）。 */
function checkKeyOf(notice: GateNotice): string {
  return `gate:${notice.gate.root}\u0000${gateCommandText(notice.gate)}`;
}

/** 修复指令那一条消息：`notice` 形（一次性发生的事），带一行折叠态摘要。 */
export function gateMessageOf(messages: SentinelGateMessages, notice: GateNotice): UserMessage {
  return createUserMessage({
    content: [{ type: "text", text: noticeTextOf(messages, notice) }],
    source: { kind: GATE_SOURCE_KIND, form: "notice", summary: messages.gateNoticeSummary },
  });
}

/** 取出本回合要跑的门禁；一条都没有时交回空表（不回写任何状态）。 */
function gatesOf(
  runtime: GateRuntime,
  policy: GatePolicy,
  files: readonly string[],
): readonly Gate[] {
  const roots = projectRootsOf(files, policy.maxRootDepth, detectOf(policy), (file: string) => {
    runtime.log.warn(
      `[sentinel] no manifest within ${String(policy.maxRootDepth)} levels of ${file}; gate skipped for it`,
    );
  });
  return detectGate(roots, policy.pnpmScripts, { securityAudit: policy.securityAudit });
}

/** 本批的沙箱解析与临时可写根：解析失败绝不退成"不传策略"（那会按部署级边界跑）。 */
function sandboxOf(
  runtime: GateRuntime,
  session: Session,
  gates: readonly Gate[],
  messages: SentinelGateMessages,
): {
  readonly effective: ReturnType<typeof resolveGateSandbox>;
  readonly grants: readonly (() => void)[];
} {
  const failureText = (reason: string): string =>
    renderTemplate(messages.policyUnresolvable, { message: reason });
  const deniedText = (roots: readonly string[]): string =>
    roots.map((root) => renderTemplate(messages.gateRootDenied, { root })).join("\n");
  let acquired: readonly (() => void)[] = [];
  try {
    const resolved = resolveGateSandbox(runtime.get, session, failureText, runtime.log);
    if (resolved.kind !== "ok") {
      return { effective: resolved, grants: [] };
    }
    const grant = grantGateRoots(runtime.get, session, gates, resolved.policy, runtime.log);
    if (grant.denied.length > 0) {
      return {
        effective: { kind: "unavailable", text: deniedText(grant.denied) },
        grants: [],
      };
    }
    if (grant.releases.length === 0) {
      return { effective: resolved, grants: [] };
    }
    acquired = grant.releases;
    // 登记只影响后续解析；同一批执行器必须拿到包含新根的快照。
    const effective = resolveGateSandbox(runtime.get, session, failureText, runtime.log);
    if (effective.kind !== "ok" || effective.policy === undefined) {
      releaseGrants(grant.releases, runtime.log);
      return {
        effective:
          effective.kind === "ok"
            ? {
                kind: "unavailable",
                text: failureText("sandbox service disappeared after registration"),
              }
            : effective,
        grants: [],
      };
    }
    const roots = [
      effective.policy.workspaceRoot,
      ...(effective.policy.additionalWritableRoots ?? []),
    ];
    const uncovered = gates.filter(
      (gate) => !roots.some((root) => isPathInside(root, gate.root, path)),
    );
    if (uncovered.length > 0) {
      releaseGrants(grant.releases, runtime.log);
      return {
        effective: {
          kind: "unavailable",
          text: failureText(
            `registered writable roots were not reflected by resolve(): ${uncovered
              .map((gate) => gate.root)
              .join(", ")}`,
          ),
        },
        grants: [],
      };
    }
    return { effective, grants: grant.releases };
  } catch (error) {
    // `grantGateRoots` 已在内部释放部分登记；这里补上「登记成功后、解析校验抛错」那一支。
    releaseGrants(acquired, runtime.log);
    return {
      effective: { kind: "unavailable", text: failureText(String(error)) },
      grants: [],
    };
  }
}

/** 把本回合新编辑并入累加器并推进游标；**先不 drain**，根忙时要把这份取材留到下一回合。 */
function scanEdits(runtime: GateRuntime, session: Session, sessionId: string): void {
  const cursor = runtime.cursors.get(sessionId) ?? 0;
  const source = editSourceOf(session, runtime.ledgerOf, runtime.log);
  const scan = noteEditsSince(runtime.acc, source, cursor, sessionId);
  runtime.cursors.set(sessionId, scan.next);
  if (scan.skippedRemote > 0) {
    runtime.log.warn(
      `[sentinel] ${sessionId}: skipped ${String(scan.skippedRemote)} edit call(s) from a non-local tool environment; local gates cannot verify that tree`,
    );
  }
  if (scan.skippedWithoutCwd > 0) {
    runtime.log.warn(
      `[sentinel] ${sessionId}: skipped ${String(scan.skippedWithoutCwd)} edit target(s) without a trusted absolute base`,
    );
  }
  const dropped = runtime.acc.droppedCount(sessionId);
  if (dropped > 0) {
    runtime.log.warn(
      `[sentinel] ${String(dropped)} edited file(s) evicted from the accumulator cap; gate may miss their roots`,
    );
  }
}

/** 一批门禁的执行尾段：回合结束与数据面的手动入口共用这一段。
 *
 *  抽出来是为了让「可写根的登记与释放、配额、待办合流」只有一处实现——手动入口没有回合、
 *  没有编辑累加器，但批次本身必须与回合结束逐字同形。
 */
interface BatchInput {
  readonly agent: GateTurnAgent;
  readonly sessionId: string;
  /** 额度键：回合入口用 `turnKeyOf`，手动入口用会话 id。 */
  readonly quotaKey: string;
  readonly gates: readonly Gate[];
  readonly shell: GateShell;
  readonly policy: GatePolicy;
  readonly signal: AbortSignal | undefined;
}

async function runBatch(runtime: GateRuntime, input: BatchInput): Promise<GateBatchResult> {
  const { agent, sessionId, quotaKey, gates, shell, policy, signal } = input;
  const { session } = agent;
  const messages = runtime.messages();
  const { effective, grants } = sandboxOf(runtime, session, gates, messages);
  const owned = runtime.batches !== undefined && !runtime.batches.has(sessionId);
  const controller = new AbortController();
  if (owned) {
    runtime.batches.set(sessionId, controller);
  }
  const combined =
    signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
  try {
    const result = await runGateBatch({
      sessionId,
      gates,
      shell,
      messages,
      resolved: effective,
      policy,
      signal: combined,
      grants,
      roots: runtime.roots,
      sessions: runtime.sessions,
      quota: runtime.quota,
      quotaKey,
      log: runtime.log,
      notify: (notice: GateNotice): void => {
        const hook = runtime.checks;
        if (hook === undefined) {
          agent.steer(gateMessageOf(messages, notice));
          return;
        }
        hook.compose(sessionId, checkKeyOf(notice), checkLineOf(messages, notice));
      },
      ...(runtime.checks === undefined
        ? {}
        : {
            record: (_gate: Gate, outcome: GateOutcome): void =>
              runtime.checks?.noteGate(outcome.kind === "pass"),
          }),
      ...(runtime.now === undefined ? {} : { now: runtime.now }),
    });
    if (!result.passed && result.failure !== undefined) {
      const { failure } = result;
      try {
        runtime.reportLesson?.({
          category: "gate-failure",
          cwd: sessionCwdOf(runtime, session),
          sessionId,
          signature: gateCommandText(failure.gate),
          detail: failure.outcome.text,
          evidence: { problem: failure.outcome.kind },
        });
      } catch (error) {
        // gates-allow: [silent-catch] 经验上报是旁路：上报失败只落日志，不能改写门禁批次的判定结果。
        runtime.log.warn(`[sentinel] gate lesson report failed: ${String(error)}`);
      }
    }
    return result;
  } finally {
    runtime.checks?.flush(sessionId, {
      followup: (message: UserMessage): void => {
        agent.steer(message);
      },
    });
    if (owned) {
      runtime.batches.delete(sessionId);
    }
  }
}

/** 处理一跳的主体：筛选 → 取材 → 探测 → 跑批次。 */
async function handleTurnGate(runtime: GateRuntime, payload: GateTurnPayload): Promise<void> {
  const { agent, turn, signal } = payload;
  const policy = gatePolicyOf(runtime.config());
  if (
    !shouldRunGate(policy, {
      rootSession: isRootSession(agent),
      ...(signal === undefined ? {} : { signal }),
    })
  ) {
    return;
  }
  const { session } = agent;
  const sessionId = stringIdOf(session.id);
  const key = turnKeyOf(sessionId, turn);
  if (runtime.sessions.activeGateSessions.has(sessionId)) {
    runtime.log.warn(
      `[sentinel] ${sessionId}: a gate batch is already running; this turn's gate is skipped`,
    );
    return;
  }
  const shellRaw = runtime.get?.("shell");
  if (!isGateShell(shellRaw)) {
    runtime.log.warn("[sentinel] shell service unavailable; turn-end gates skipped");
    return;
  }
  scanEdits(runtime, session, sessionId);
  const remoteHost = remoteHostIdOf(runtime, session);
  if (remoteHost !== undefined) {
    runtime.acc.drain(sessionId);
    runtime.log.warn(
      `[sentinel] ${sessionId}: turn-end gate skipped; the working directory is on remote host ${remoteHost} and gates only run locally`,
    );
    return;
  }
  const gates = gatesOf(runtime, policy, runtime.acc.peek(sessionId));
  if (gates.length === 0) {
    // 没有可跑的门禁：这份取材已经消费完，不让它跨回合滞留。
    runtime.acc.drain(sessionId);
    return;
  }
  if (gates.some((gate) => (runtime.roots.activeGateRoots.get(gate.root) ?? 0) > 0)) {
    runtime.log.warn(
      `[sentinel] ${sessionId}: a gate batch is already running on this project root; this turn's gate is skipped`,
    );
    return;
  }
  runtime.acc.drain(sessionId);
  await runBatch(runtime, {
    agent,
    sessionId,
    quotaKey: key,
    gates,
    shell: shellRaw,
    policy,
    signal,
  });
}

/**
 * 回合结束入口：**永不 reject**。
 *
 * 官方派发会把监听器的异常当成回合错误收场（loop 只保住自己不崩），所以这一层必须把自家失败
 * 吞在自己的日志里，而不是交给宿主去结束。
 */
export async function runTurnGate(runtime: GateRuntime, raw: unknown): Promise<void> {
  const payload = turnPayloadOf(raw);
  if (payload === undefined) {
    return;
  }
  try {
    await handleTurnGate(runtime, payload);
  } catch (error) {
    // gates-allow: [silent-catch] 本函数按契约永不 reject：官方派发会把监听器异常当回合错误收场
    runtime.log.error(`[sentinel] turn-end gate failed: ${String(error)}`);
  }
}

/** 手动批次的身份串：只用于回执与日志关联，不参与幂等（每次点击都是一次新的批次）。 */
function manualRunIdOf(sessionId: string): string {
  return `gate:${sessionId}:${String(Date.now())}`;
}

/** 经 `agents` 服务把会话 id 换成回合 agent（形状与回合结束那条同一个判据）。 */
function turnAgentOf(
  get: ((name: string) => unknown) | undefined,
  sessionId: string,
): GateTurnAgent | null {
  const agents = get?.("agents");
  const lookup = isRecord(agents) ? Reflect.get(agents, "get") : undefined;
  if (typeof lookup !== "function") {
    return null;
  }
  const agent: unknown = Reflect.apply(lookup, agents, [sessionId]);
  return isTurnAgent(agent) ? agent : null;
}
/** 手动入口的结论：数据面只把这些折成 `{started, cwd, runId}` 或一个拒绝码。 */
export type ManualGateOutcome =
  | { readonly kind: "started"; readonly cwd: string; readonly runId: string }
  | { readonly kind: "no-agent" }
  | { readonly kind: "no-cwd" }
  | { readonly kind: "remote-host" }
  | { readonly kind: "no-shell" }
  | { readonly kind: "no-gate" }
  | { readonly kind: "busy" }
  | { readonly kind: "disabled" };

/** 日志写失败不能反过来制造未处理的 rejection：手动入口是 detached 的。 */
function noteGateError(runtime: GateRuntime, message: string): void {
  try {
    runtime.log.error(message);
  } catch {
    // gates-allow: [silent-catch] 错误日志自身失败时已无第二个出口，不能让异常穿出手动入口
  }
}

/** 手动跑一次本会话项目的门禁（数据面 `run`）。
 *
 *  与回合结束共用批次尾段，差别只有取材：这里没有「本回合编辑过哪些文件」那份累加器，所以
 *  以会话工作目录下的 `package.json` 为探针起点——与质量门禁的手动入口同一条取材口径。
 *
 *  **同步返回**：批次 detached 起飞（数据面不等它跑完，一条门禁动辄分钟级），结论经
 *  `runtime.checks.noteGate` 记进四段计数，下一次 `state()` 就能看见。
 * @param runtime 门禁运行时
 * @param sessionId 目标会话（经 `agents` 服务换成 agent）
 * @returns 起飞结论；调用方按 `kind` 折回执
 */
function startManualGate(runtime: GateRuntime, sessionId: string): ManualGateOutcome {
  const policy = gatePolicyOf(runtime.config());
  if (!policy.enabled) {
    return { kind: "disabled" };
  }
  if (runtime.sessions.activeGateSessions.has(sessionId)) {
    return { kind: "busy" };
  }
  const agent = turnAgentOf(runtime.get, sessionId);
  if (agent === null) {
    return { kind: "no-agent" };
  }
  const remoteHost = remoteHostIdOf(runtime, agent.session);
  if (remoteHost !== undefined) {
    runtime.log.warn(
      `[sentinel] ${sessionId}: manual gate run skipped; the working directory is on remote host ${remoteHost}`,
    );
    return { kind: "remote-host" };
  }
  const cwd = sessionCwdOf(runtime, agent.session);
  if (cwd === undefined) {
    return { kind: "no-cwd" };
  }
  const shellRaw = runtime.get?.("shell");
  if (!isGateShell(shellRaw)) {
    runtime.log.warn("[sentinel] shell service unavailable; manual gate run skipped");
    return { kind: "no-shell" };
  }
  const gates = gatesOf(runtime, policy, [path.join(cwd, PKG_MANIFEST)]);
  if (gates.length === 0) {
    return { kind: "no-gate" };
  }
  if (gates.some((gate) => (runtime.roots.activeGateRoots.get(gate.root) ?? 0) > 0)) {
    return { kind: "busy" };
  }
  const outcome: ManualGateOutcome = { kind: "started", cwd, runId: manualRunIdOf(sessionId) };
  // 每次手动运行都重新给满额度：上一轮留下的修复链计数不该压住这一轮的新批次。
  runtime.quota.delete(sessionId);
  const report = (value: ManualGateState): void => {
    try {
      runtime.noteManual?.(value);
    } catch (error) {
      noteGateError(runtime, `[sentinel] manual gate result record failed: ${String(error)}`);
    }
  };
  report({ runId: outcome.runId, state: "running" });
  const run = async (): Promise<void> => {
    try {
      const result = await runBatch(runtime, {
        agent,
        sessionId,
        quotaKey: sessionId,
        gates,
        shell: shellRaw,
        policy,
        signal: undefined,
      });
      const { failure } = result;
      report({
        runId: outcome.runId,
        state: result.passed ? "passed" : "failed",
        ...(failure === undefined
          ? {}
          : { command: gateCommandText(failure.gate), problem: failure.outcome.kind }),
      });
    } catch (error) {
      // gates-allow: [silent-catch] 手动入口是 detached 的：失败的结束只能落在日志里，
      // 数据面早已回了「已起飞」；抛出去会变成一条未处理的 rejection。
      noteGateError(runtime, `[sentinel] manual gate run failed: ${String(error)}`);
      report({ runId: outcome.runId, state: "failed" });
    }
  };
  void run();
  return outcome;
}

export function runGateNow(runtime: GateRuntime, sessionId: string): ManualGateOutcome {
  try {
    return startManualGate(runtime, sessionId);
  } catch (error) {
    noteGateError(runtime, `[sentinel] manual gate run failed before start: ${String(error)}`);
    return { kind: "no-gate" };
  }
}

/** 宿主事件面的那两位（`on` 订阅、`effect` 回收）。 */
export interface TurnGateHost {
  readonly on?: (event: string, listener: (...args: never[]) => unknown) => unknown;
  readonly effect?: (factory: () => () => void, label: string) => unknown;
}

/** 把 `ctx.on` 的返还收成"函数或没有"两档（替身宿主可能交回 undefined）。 */
function disposerOf(raw: unknown): (() => void) | undefined {
  return typeof raw === "function"
    ? (): void => {
        Reflect.apply(raw, undefined, []);
      }
    : undefined;
}

/**
 * 挂上 `agent/turn-stopping` 与 `session/disposed`。
 *
 * 回合监听器返回批次 promise：宿主 await 它之后再提交边界，批次的失败注入（steer）才会进入
 * 同一个回合的下一步。会话销毁中止在途批次，并清掉该会话的所有回合额度、游标与取材。
 */
export function wireTurnGate(host: TurnGateHost, runtime: GateRuntime): void {
  if (typeof host.on !== "function") {
    return;
  }
  const dispose = disposerOf(
    host.on("agent/turn-stopping", (raw: unknown): Promise<void> => runTurnGate(runtime, raw)),
  );
  const forget = disposerOf(
    host.on("session/disposed", (raw: unknown): void => {
      const id = isRecord(raw) ? raw["id"] : raw;
      if (typeof id === "string") {
        runtime.batches?.get(id)?.abort();
        runtime.batches?.delete(id);
        const turnPrefix = `gate:${id}:`;
        for (const key of runtime.quota.keys()) {
          if (key === id || key.startsWith(turnPrefix)) {
            runtime.quota.delete(key);
          }
        }
        runtime.acc.clear(id);
        runtime.cursors.delete(id);
      }
    }),
  );
  host.effect?.(
    () => (): void => {
      dispose?.();
      forget?.();
    },
    "sentinel: gate events",
  );
}
