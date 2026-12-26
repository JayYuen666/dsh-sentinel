/** 回合结束门禁批次：按预算逐条跑、失败即停、把结果交回给注入方（本模块不造文案）。 */
import { type GateLog, type GateShell, gateCommandText, runGate } from "./gates.ts";
import type { Gate } from "./engine.ts";
import { GATE_KIND_CODE_FAILURE } from "./types.ts";
import type { GateOutcome, GateProblem } from "./types.ts";
import { renderTemplate } from "./messages.ts";
import type { SentinelGateMessages } from "./messages.ts";
import {
  type GatePolicy,
  type GateRootCounter,
  type GateSandbox,
  type GateSessionCounter,
  releaseGateRoot,
  releaseGateSession,
  releaseGrants,
} from "./policy.ts";

/** 一条门禁至少要有这么多预算才值得起进程；剩下的按「给后面每条留这一份」分。 */
export const MIN_USEFUL_GATE_MS = 5000;

/** 注入配额表按会话数封顶：没有上限的 Map 会跟着会话数一起长。 */
export const GATE_QUOTA_SESSIONS = 50;

/** 一个会话的**连续修复链**额度：`count` 已注入几次，`gaveUp` 是否已成功送达放行说明。 */
export interface GateQuotaEntry {
  count: number;
  gaveUp: boolean;
}

/** 交给注入方的一条通知：一次失败，或配额用尽后的放行说明。 */
export type GateNotice =
  | {
      readonly kind: "problem";
      readonly gate: Gate;
      readonly problem: GateProblem;
      readonly attempt: number;
      readonly max: number;
    }
  | { readonly kind: "gaveUp"; readonly gate: Gate; readonly attempts: number };

/** 批次依赖的全部外部面（时钟、注入、记录都可注入，用例才能逐条锁定）。 */
export interface GateBatchDeps {
  readonly sessionId: string;
  readonly gates: readonly Gate[];
  readonly shell: GateShell;
  readonly messages: SentinelGateMessages;
  readonly resolved: GateSandbox;
  readonly policy: GatePolicy;
  readonly signal: AbortSignal;
  readonly grants: readonly (() => void)[];
  readonly roots: GateRootCounter;
  readonly sessions: GateSessionCounter;
  readonly quota: Map<string, GateQuotaEntry>;
  /** 额度表的键：回合入口用「会话 + 回合」，手动入口用会话本身。 */
  readonly quotaKey: string;
  readonly log: GateLog;
  /** 注入修复指令；抛错或异步 reject 都表示这次没有送达（下一回合还能再试）。 */
  readonly notify: (notice: GateNotice) => MaybePromise<void>;
  /** 每条门禁的结论记录（含被预算挡下的 not-run）；可异步，批次会等它完成。 */
  readonly record?: (gate: Gate, outcome: GateOutcome) => MaybePromise<void>;
  readonly now?: () => number;
}

/** 本批是否全部通过，以及首个失败的门禁与结论；失败、not-run、预算跳过与取消都会把 `allPassed` 置假。 */
interface BatchState {
  allPassed: boolean;
  firstFailure?: { readonly gate: Gate; readonly outcome: GateProblem };
}

/** 一批门禁的返回值：是否全过，以及（若有）首个未过的门禁。 */
export interface GateBatchResult {
  readonly passed: boolean;
  readonly failure?: { readonly gate: Gate; readonly outcome: GateProblem };
}

/** 注入与记录都允许同步或异步，统一 await，避免 `=> void` 放过 async rejection。 */
type MaybePromise<Value> = Value | Promise<Value>;

/** 逐条推进时的只读快照：预算起点、可变批次标记，加上整份依赖。 */
type BatchRun = GateBatchDeps & { readonly started: number; readonly batch: BatchState };

/** 预算默认时钟：Node 的三平台运行时都有 `performance.now()`，且它不受校时跳变影响。 */
function defaultNow(): number {
  return performance.now();
}

/** 预算的剩余量：本批从 `started` 起算，注入与释放的耗时也算在内。 */
function remainingOf(run: BatchRun): number {
  return run.policy.budgetMs - ((run.now ?? defaultNow)() - run.started);
}

/**
 * 给当前这条留多少预算：先到先得，但给后面每条留 `MIN_USEFUL_GATE_MS`。
 * 返回一定不小于 `MIN_USEFUL_GATE_MS`（调用方已判过剩余预算够不够）。
 */
export function windowFor(remaining: number, laterGates: number): number {
  if (!Number.isFinite(remaining) || !Number.isFinite(laterGates)) {
    return MIN_USEFUL_GATE_MS;
  }
  return Math.max(MIN_USEFUL_GATE_MS, remaining - laterGates * MIN_USEFUL_GATE_MS);
}

/** 把 `keep` 挪到队尾，再淘汰队首超额的会话（Map 保序 = 最近使用序）。 */
export function pruneQuota(quota: Map<string, GateQuotaEntry>, keep: string): void {
  const held = quota.get(keep);
  if (held !== undefined) {
    quota.delete(keep);
    quota.set(keep, held);
  }
  for (const oldest of quota.keys()) {
    if (quota.size <= GATE_QUOTA_SESSIONS) {
      break;
    }
    quota.delete(oldest);
  }
}

/** 预算用完时那几条的未执行清单：只 warn 等于静默通过，所以要把清单交给注入方。 */
export function skippedText(
  messages: SentinelGateMessages,
  gates: readonly Gate[],
  remainingMs: number,
): string {
  const list = gates
    .map((gate) =>
      renderTemplate(messages.skippedGateItem, {
        command: gateCommandText(gate),
        root: gate.root,
      }),
    )
    .join("\n");
  return renderTemplate(messages.gatesSkipped, {
    budgetMs: Number.isFinite(remainingMs) ? Math.max(0, remainingMs) : 0,
    list,
  });
}

/** 配额上限的本地回退：正常路径由 `gatePolicyOf` 夹好，直接调用批次时也不能被 NaN 绕过。 */
function maxInjectsOf(run: BatchRun): number {
  const configured = run.policy.maxInjects;
  return Number.isSafeInteger(configured) && configured > 0 ? configured : 1;
}

/** 日志失败不能反过来改变门禁结论；结束路径只把日志当旁路。 */
function warnQuietly(log: GateLog, message: string): void {
  try {
    log.warn(message);
  } catch {
    // gates-allow: [silent-catch] 结束日志本身失败时没有第二个出口，不能让它把批次变成 reject
  }
}

/** 同上：错误日志也只写一次，写不出去不影响 finally 的回收。 */
function errorQuietly(log: GateLog, message: string): void {
  try {
    log.error(message);
  } catch {
    // gates-allow: [silent-catch] 错误日志自身失败时不能再抛，否则违反本函数的 never-reject 契约
  }
}

/** 同上：通过说明也是一条旁路，写不出去不能改变额度与投递的结论。 */
function infoQuietly(log: GateLog, message: string): void {
  try {
    log.info(message);
  } catch {
    // gates-allow: [silent-catch] 通过说明写失败时只丢这条日志，不能让批次变成 reject
  }
}

/** 记一次注入额度；额度用尽时**成功送达后**只发一次放行说明，之后保持静默。 */
async function takeAttempt(run: BatchRun, gate: Gate, problem: GateProblem): Promise<boolean> {
  const held = run.quota.get(run.quotaKey);
  // 先复制再改：Map.set 若在注入失败后抛错，不能让原地变更把额度偷偷留在表里。
  const entry = held === undefined ? { count: 0, gaveUp: false } : { ...held };
  const maxInjects = maxInjectsOf(run);
  if (entry.count >= maxInjects) {
    if (entry.gaveUp) {
      // 静默命中也是一次访问：刷新 LRU，避免仍然有效的修复链被新会话挤掉。
      pruneQuota(run.quota, run.quotaKey);
      return true;
    }
    try {
      await run.notify({ kind: "gaveUp", gate, attempts: entry.count });
    } catch (error) {
      // 放行说明没送达就不能把 gaveUp 置真，否则下回合会静默跳过，用户永远收不到说明。
      errorQuietly(
        run.log,
        `[sentinel] ${run.sessionId}: gate give-up notice failed, retrying next turn: ${String(error)}`,
      );
      return true;
    }
    entry.gaveUp = true;
    run.quota.set(run.quotaKey, entry);
    pruneQuota(run.quota, run.quotaKey);
    return true;
  }
  const attempt = entry.count + 1;
  entry.count = attempt;
  run.quota.set(run.quotaKey, entry);
  pruneQuota(run.quota, run.quotaKey);
  try {
    await run.notify({ kind: "problem", gate, problem, attempt, max: maxInjects });
  } catch (error) {
    // 注入没送出去就不该消耗额度：退回一次，下一回合还能修。
    entry.count -= 1;
    run.quota.set(run.quotaKey, entry);
    errorQuietly(
      run.log,
      `[sentinel] ${run.sessionId}: gate steer failed, retrying this turn: ${String(error)}`,
    );
    return false;
  }
  infoQuietly(
    run.log,
    `[sentinel] ${run.sessionId}: ${problem.kind === GATE_KIND_CODE_FAILURE ? "gate failure" : "gate not-run"} injected (attempt ${String(attempt)}/${String(maxInjects)})`,
  );
  return true;
}

/** 一条门禁的结论：沙箱不可用时一律 not-run；依赖预检与执行都在 `runGate` 里结束。 */
async function outcomeOf(run: BatchRun, gate: Gate, window: number): Promise<GateOutcome> {
  if (run.resolved.kind === "unavailable") {
    return { kind: "not-run", text: run.resolved.text };
  }
  return runGate(run.messages, run.shell, gate, window, {
    policy: run.resolved.policy,
    signal: run.signal,
    stdoutMaxBytes: run.policy.stdoutMaxBytes,
    log: run.log,
  });
}

/** 取消判据单独成函数：直接读 `signal.aborted` 会被 TS 窄化成常量。 */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** 记录是遥测旁路：单条失败只记日志，不能把已经跑出的门禁结论连坐丢掉。 */
async function recordOutcome(run: BatchRun, gate: Gate, outcome: GateOutcome): Promise<void> {
  try {
    await run.record?.(gate, outcome);
  } catch (error) {
    errorQuietly(
      run.log,
      `[sentinel] ${run.sessionId}: gate result record failed: ${String(error)}`,
    );
  }
}

/** 预算跳过的尾部逐条记录；单独递归避开 for+await，同时保留“取消即停”的顺序。 */
async function recordSkipped(
  run: BatchRun,
  left: readonly Gate[],
  index: number,
  skipped: GateOutcome,
): Promise<void> {
  const pending = left[index];
  if (pending === undefined) {
    return;
  }
  await recordOutcome(run, pending, skipped);
  if (isAborted(run.signal)) {
    return;
  }
  await recordSkipped(run, left, index + 1, skipped);
}

/** 逐条推进（尾递归而不是 for+await：串行 await 在循环里会被 lint 禁掉）。 */
async function processGate(run: BatchRun, left: readonly Gate[]): Promise<void> {
  const [gate] = left;
  if (gate === undefined) {
    return;
  }
  // 取消可以发生在等待调度、命令执行或结果收集之间；入口判断只覆盖第一种。
  if (isAborted(run.signal)) {
    run.batch.allPassed = false;
    return;
  }
  const remaining = remainingOf(run);
  // 正值无穷表示不限预算，继续跑；只有 NaN / 负数（或小于最小有用窗口）才算耗尽。
  if (Number.isNaN(remaining) || remaining < MIN_USEFUL_GATE_MS) {
    run.batch.allPassed = false;
    const skipped: GateProblem = {
      kind: "not-run",
      text: skippedText(run.messages, left, Number.isFinite(remaining) ? remaining : 0),
    };
    run.batch.firstFailure ??= { gate, outcome: skipped };
    // 预算不足是整段尾部都没跑：每条都要有自己的记录，通知仍只发一次。
    await recordSkipped(run, left, 0, skipped);
    if (isAborted(run.signal)) {
      return;
    }
    await takeAttempt(run, gate, skipped);
    return;
  }
  const outcome = await outcomeOf(run, gate, windowFor(remaining, left.length - 1));
  await recordOutcome(run, gate, outcome);
  if (outcome.kind !== "pass") {
    run.batch.allPassed = false;
    run.batch.firstFailure ??= { gate, outcome };
  }
  // 命令结束后信号翻转：结论已经记录，但不能再注入修复提示或继续下一条。
  if (isAborted(run.signal)) {
    run.batch.allPassed = false;
    return;
  }
  if (outcome.kind === "pass") {
    await processGate(run, left.slice(1));
    return;
  }
  if (!(await takeAttempt(run, gate, outcome))) {
    await processGate(run, left.slice(1));
  }
}

/** 已经取得的占用：按实际成功加上的次数记录，部分失败时只回滚这一份。 */
interface BatchHold {
  readonly roots: ReadonlyMap<string, number>;
  readonly sessions: number;
}

/** 按实际取得的次数放掉占用；每次释放单独处理，一个键失败不阻断后面的键。 */
function releaseHeld(deps: GateBatchDeps, hold: BatchHold): void {
  for (const [root, count] of hold.roots) {
    for (let index = 0; index < count; index += 1) {
      try {
        releaseGateRoot(deps.roots, root);
      } catch (error) {
        warnQuietly(
          deps.log,
          `[sentinel] ${deps.sessionId}: gate root counter release failed for ${root}: ${String(error)}`,
        );
      }
    }
  }
  for (let index = 0; index < hold.sessions; index += 1) {
    try {
      releaseGateSession(deps.sessions, deps.sessionId);
    } catch (error) {
      warnQuietly(
        deps.log,
        `[sentinel] ${deps.sessionId}: gate session counter release failed: ${String(error)}`,
      );
    }
  }
}

/** 报一次根/会话的占用；返回实际取得的份数，抛错前会把已取得的部分回滚。 */
function holdCounters(deps: GateBatchDeps, gates: readonly Gate[]): BatchHold {
  const roots = new Map<string, number>();
  let sessions = 0;
  try {
    for (const gate of gates) {
      deps.roots.activeGateRoots.set(
        gate.root,
        (deps.roots.activeGateRoots.get(gate.root) ?? 0) + 1,
      );
      roots.set(gate.root, (roots.get(gate.root) ?? 0) + 1);
      deps.sessions.activeGateSessions.set(
        deps.sessionId,
        (deps.sessions.activeGateSessions.get(deps.sessionId) ?? 0) + 1,
      );
      sessions += 1;
    }
    return { roots, sessions };
  } catch (error) {
    releaseHeld(deps, { roots, sessions });
    throw error;
  }
}

/** 放掉这批实际取得的占用与临时可写根；单个释放失败不阻断其余资源。 */
function releaseAll(
  deps: GateBatchDeps,
  grants: readonly (() => void)[],
  hold: BatchHold | undefined,
): void {
  try {
    if (hold !== undefined) {
      releaseHeld(deps, hold);
    }
    const left = releaseGrants(grants, deps.log);
    if (left > 0) {
      warnQuietly(
        deps.log,
        `[sentinel] ${deps.sessionId}: ${String(left)} writable root(s) left registered after the gate batch`,
      );
    }
  } catch (error) {
    warnQuietly(
      deps.log,
      `[sentinel] ${deps.sessionId}: gate batch cleanup failed: ${String(error)}`,
    );
  }
}

/**
 * 跑完一批门禁。
 *
 * 全通过且本批确实有门禁时才清掉该额度键的修复链配额；失败与 not-run 保留计数，同一回合
 * 续跑时继续判断是否已经达到重开上限。本批在首次失败注入后即停，本函数永不 reject（执行器
 * 面的失败已在 `runGate` 里折成 not-run），走到 catch 说明是本包缺陷。
 */
export async function runGateBatch(deps: GateBatchDeps): Promise<GateBatchResult> {
  let hold: BatchHold | undefined;
  let cleanupGrants: readonly (() => void)[] = [];
  let result: GateBatchResult = { passed: false };
  try {
    // 先冻结本批看到的数组：外部在执行期间改数组不能让“加了几次”和“减了几次”错位。
    const gates = [...deps.gates];
    const grants = [...deps.grants];
    cleanupGrants = grants;
    if (deps.sessions.activeGateSessions.has(deps.sessionId)) {
      warnQuietly(
        deps.log,
        `[sentinel] ${deps.sessionId}: a gate batch is already running; this batch is skipped`,
      );
      return result;
    }
    if (gates.some((gate) => (deps.roots.activeGateRoots.get(gate.root) ?? 0) > 0)) {
      warnQuietly(
        deps.log,
        `[sentinel] ${deps.sessionId}: a gate batch is already running on this project root; this batch is skipped`,
      );
      return result;
    }
    const started = (deps.now ?? defaultNow)();
    hold = holdCounters(deps, gates);
    const batch: BatchState = { allPassed: true };
    const run: BatchRun = {
      ...deps,
      gates,
      grants,
      started,
      batch,
    };
    await processGate(run, gates);
    if (batch.allPassed && gates.length > 0 && !isAborted(run.signal)) {
      run.quota.delete(run.quotaKey);
    }
    result = batch.allPassed
      ? { passed: true }
      : {
          passed: false,
          ...(batch.firstFailure === undefined ? {} : { failure: batch.firstFailure }),
        };
  } catch (error) {
    errorQuietly(deps.log, `[sentinel] ${deps.sessionId}: gate batch failed: ${String(error)}`);
  } finally {
    try {
      releaseAll(deps, cleanupGrants, hold);
    } catch (error) {
      /* v8 ignore next 3 —— releaseAll 自己已做异常处理；只有注入的 log 读取器在异常处理路径上再抛才会到这里。 */
      errorQuietly(
        deps.log,
        `[sentinel] ${deps.sessionId}: gate batch cleanup failed: ${String(error)}`,
      );
    }
  }
  return result;
}
