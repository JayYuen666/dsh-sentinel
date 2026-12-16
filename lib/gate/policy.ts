// lib/gate/policy.ts —— 门禁的策略面：设置折成生效参数、根会话判定、沙箱解析与可写根授权。
//
// 三件事放在一起，因为它们都在回答同一个问题："这次门禁到底按什么条件跑"：
//   - 设置 → 预算、配额、额外脚本名、审计开关（每次回合结束实时读取，往下传纯值）；
//   - 根会话判定：子代理会话不做回合结束门禁，避免父会话与子代理对同一根各跑一遍；
//   - 沙箱：按会话解析一次策略，并把落在会话可写边界之外的门禁根临时登记进去。

import path from "node:path";

import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import type { Session } from "@deepseek-ai/dsh-session";
import { isPathInside, isRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import type { SentinelSettings } from "../settings-schema.ts";
import type { Gate } from "./engine.ts";
import type { GateLog } from "./gates.ts";

/** 门禁的生效参数：设置里那些键折成一个纯值对象，供批次与调度点共用。 */
export interface GatePolicy {
  readonly enabled: boolean;
  /** 整批门禁的总时长预算（毫秒）。 */
  readonly budgetMs: number;
  /** 每个回合最多注入几次；该回合批次通过时清零。 */
  readonly maxInjects: number;
  /** 用户额外点名的 pnpm 脚本名（除项目自己声明的 `check` 之外）。 */
  readonly pnpmScripts: readonly string[];
  /** 是否额外跑依赖漏洞审计。 */
  readonly securityAudit: boolean;
  /** 从被编辑文件向上找项目根的最大层数。 */
  readonly maxRootDepth: number;
  /** 单条输出流的捕获上限（字节）。 */
  readonly stdoutMaxBytes: number;
}

/** 预算的下限：低于它的门禁连冷启动都跑不完，只会报成假失败。 */
const MIN_BUDGET_MS = 10_000;
/** 输出的下限：太小会让证据只剩半行，等于没有证据。 */
const MIN_STDOUT_BYTES = 4 * 1024;
/** 输出的上限：尾部缓冲按这个值预留内存，不能把用户填的任意大数直接交给执行器。 */
const MAX_STDOUT_BYTES = 1024 * 1024;
/** 预算的上限：与设置 schema 的 600_000 同值；再大也只会越过 Node setTimeout 的安全区。 */
const MAX_BUDGET_MS = 600_000;
/** 注入次数的上限：与设置 schema 的 5 同值。 */
const MAX_INJECTS = 5;

/** `pnpmScripts` 的分隔符（逗号或空白）。 */
const SCRIPT_SPLIT = /[\s,]+/u;

/** 合法正整数字段：非法值（NaN / 负数 / 小数 / 0 / 超出安全整数）回落到下限，再夹到上限。 */
function positiveInt(value: number, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  return Number.isSafeInteger(value) && value > 0
    ? Math.min(Math.max(value, fallback), max)
    : fallback;
}

/** 非负整数字段：0 是合法值（`maxRootDepth=0` 表示不向上找根），负数与小数回落。 */
function nonNegativeInt(value: number, fallback: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/**
 * 把设置折成门禁策略。
 *
 * `pnpmScripts` 是用户手填的一行文本，按逗号或空白切分后去空去重并保序——同一优先级里
 * "先写先跑"是用户能读懂的语义。
 *
 * @param config 设置快照
 */
export function gatePolicyOf(config: SentinelSettings): GatePolicy {
  const names = config.gatePnpmScripts
    .split(SCRIPT_SPLIT)
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  return {
    enabled: config.gateEnabled,
    budgetMs: positiveInt(config.gateBudgetMs, MIN_BUDGET_MS, MAX_BUDGET_MS),
    maxInjects: positiveInt(config.gateMaxInjectsPerTurn, 1, MAX_INJECTS),
    pnpmScripts: [...new Set(names)],
    securityAudit: config.gateSecurityAudit,
    maxRootDepth: nonNegativeInt(config.maxRootDepth, 1),
    stdoutMaxBytes: positiveInt(config.gateStdoutMaxBytes, MIN_STDOUT_BYTES, MAX_STDOUT_BYTES),
  };
}

/** 调度点的判断条件。 */
export interface GateRunGate {
  /** 这个 agent 是不是根会话（子代理传 false）。 */
  readonly rootSession: boolean;
  /** 回合信号：已取消的回合不再开跑。 */
  readonly signal?: AbortSignal;
}

/**
 * 这次回合结束要不要跑门禁：开关打开、在根会话、且回合没被取消。
 *
 * 三条必须一起看：只看开关会让子代理也跑一遍；只看开关又会让已取消的回合白跑一整批命令，
 * 结果在注入前被丢弃、却已经花掉了预算。
 *
 * @param policy 生效参数
 * @param context 调度点的条件
 */
export function shouldRunGate(policy: GatePolicy, context: GateRunGate): boolean {
  return policy.enabled && context.rootSession && context.signal?.aborted !== true;
}

/** 根会话判定要用到的 agent 面：官方 `Session.header` 的两个字段。 */
export interface GateAgent {
  readonly session: {
    readonly header: {
      readonly delegationDepth?: number;
      readonly origin?: string;
    };
  };
}

/**
 * 这个 agent 是不是根会话。
 *
 * `agent/turn-stopping` 对每个 agent（包括 in-process 的 fork/spawn 子代理）都会触发；不筛选的
 * 后果是父会话与子代理对同一项目根各跑一遍，且失败的注入文案是面向用户的，`followup` 却进了
 * 子代理。out-of-process 子代理不发射 dsh 事件，它们的编辑天然不在任何门禁范围内；in-process
 * 的具名子代理被这里跳过后，编辑由根会话在回合结束时并账（不在本文件）。
 *
 * @param agent 回合结束事件的 agent
 */
export function isRootSession(agent: GateAgent): boolean {
  const { header } = agent.session;
  // delegationDepth 在 header 里是可选的（顶层会话省略 = 零）。
  return !((header.delegationDepth ?? 0) > 0 || header.origin === "subagent");
}

/** `ctx.sandboxPolicy` 的解析面：本文件只从这里读当前策略。 */
interface SandboxResolveFace {
  resolve: (request?: { session?: Session }) => unknown;
}

/** 解析面的形状守卫。登记面是另一项可选能力，单独取，不能混进这一份契约。 */
function isSandboxResolveFace(value: unknown): value is SandboxResolveFace {
  return isRecord(value) && typeof value["resolve"] === "function";
}

/**
 * 取登记面。
 *
 * 官方把登记声明成可选的第二项能力：对象在、但这一项不是函数时，不能把它直接交给
 * `Reflect.apply`（那会在整批门禁里抛 TypeError，且发生在策略已经解析成功之后）。
 */
function registerWritableRootOf(
  raw: unknown,
): ((session: Session, directory: string) => unknown) | undefined {
  let result: ((session: Session, directory: string) => unknown) | undefined;
  if (isRecord(raw)) {
    const candidate = raw["registerWritableRoot"];
    if (typeof candidate === "function") {
      result = (session: Session, directory: string): unknown =>
        Reflect.apply(candidate, raw, [session, directory]);
    }
  }
  return result;
}

/** 沙箱 mode 的三个字面量（官方 `SandboxMode`）。 */
const SANDBOX_MODES: ReadonlySet<string> = new Set([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);

/** 宿主契约是同步的；这里只把误交回来的 thenable 收干净，避免一条未处理拒绝。 */
function isThenable(value: unknown): value is PromiseLike<unknown> {
  return isRecord(value) && typeof value["then"] === "function";
}

/** 异步值只用于结束/拒绝：同步契约已由调用方拒绝，这里不再把错误抛回去。 */
async function swallowThenable(
  value: PromiseLike<unknown>,
  log: GateLog | undefined,
  failureText: string,
): Promise<boolean> {
  try {
    await value;
    return true;
  } catch (error) {
    // 同步契约已被调用方拒绝；这里仍要留下日志，不能把异常静默吞掉。
    log?.warn(`${failureText}${String(error)}`);
    return false;
  }
}

/**
 * 异步登记返回的 thenable：同步契约已由调用方拒绝，这里只把**已经授出去的根**收回来。
 * 解析出函数就按释放句柄调用，否则留一条告警（根没有被释放）。
 */
async function settleAsyncGrant(
  value: PromiseLike<unknown>,
  log: GateLog | undefined,
): Promise<boolean> {
  let granted: unknown;
  try {
    granted = await value;
  } catch (error) {
    log?.warn(
      `[sentinel] async writable-root registration failed; the root is not granted: ${String(error)}`,
    );
    return false;
  }
  if (typeof granted !== "function") {
    log?.warn(
      "[sentinel] async writable-root registration did not resolve to a disposer; a root may stay registered",
    );
    return false;
  }
  try {
    Reflect.apply(granted, undefined, []);
  } catch (error) {
    log?.warn(`[sentinel] async writable-root release failed: ${String(error)}`);
    return false;
  }
  return true;
}

/** 只接受非空、无 NUL 的绝对路径；相对路径会按进程 cwd 解析，不能作为沙箱边界。 */
function isAbsoluteRoot(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && !value.includes("\0") && path.isAbsolute(value)
  );
}

/**
 * 解析结果是不是一份**完整**的策略。
 *
 * 只判 `typeof === "object"` 不够：数组、`Promise`、`{}` 空壳都过得了，而执行器拿到没有
 * `mode` 的策略会回落**部署默认**——那可能比会话当前档位宽松。`workspaceRoot` 同样必须
 * 在场，`workspace-write` 的边界就靠它。
 */
function isSandboxPolicy(value: unknown): value is SandboxExecutionPolicy {
  let ok = false;
  if (isRecord(value)) {
    const { mode, workspaceRoot, additionalWritableRoots } = value;
    ok =
      typeof mode === "string" &&
      SANDBOX_MODES.has(mode) &&
      isAbsoluteRoot(workspaceRoot) &&
      (additionalWritableRoots === undefined ||
        (Array.isArray(additionalWritableRoots) &&
          additionalWritableRoots.every((root) => isAbsoluteRoot(root))));
  }
  return ok;
}

/** 沙箱解析的两种结果：`ok` 带策略（可能没有沙箱服务），`unavailable` 带原因。 */
export type GateSandbox =
  | { readonly kind: "ok"; readonly policy: SandboxExecutionPolicy | undefined }
  | { readonly kind: "unavailable"; readonly text: string };

/**
 * 按会话解析一次沙箱策略。
 *
 * 解析失败**绝不**退化成"不传策略"：那会让执行器按**部署级**策略跑（根是宿主进程的 cwd，
 * 且忽略本会话的 `sandbox/mode` 覆盖），门禁于是在沙箱外执行 → 被拒 → 非零退出 → 假的
 * "修这些错"注入。没有策略服务时则相反：组合里用的是不带沙箱的执行器，不传策略才是对的。
 *
 * @param get 宿主服务的只读入口
 * @param session 本次门禁所属的会话（官方 `Session` 类本身，不是视图）
 * @param failureTextOf 解析失败时把原因渲染成文案（由调用方按当前语言渲染）
 */
export function resolveGateSandbox(
  get: ((name: string) => unknown) | undefined,
  session: Session,
  failureTextOf: (reason: string) => string,
  log?: GateLog,
): GateSandbox {
  let raw: unknown;
  try {
    raw = get?.("sandboxPolicy");
  } catch (error) {
    return { kind: "unavailable", text: failureTextOf(String(error)) };
  }
  // 只有「服务确实缺席」才是无策略；返回了服务却不肯暴露 resolve，是异常形状，不能退成部署策略。
  if (raw === undefined) {
    return { kind: "ok", policy: undefined };
  }
  if (!isSandboxResolveFace(raw)) {
    return {
      kind: "unavailable",
      text: failureTextOf("sandboxPolicy service does not expose resolve()"),
    };
  }
  try {
    const resolved = raw.resolve({ session });
    if (isThenable(resolved)) {
      void swallowThenable(
        resolved,
        log,
        "[sentinel] sandbox policy returned an async value; rejection ignored: ",
      );
      return {
        kind: "unavailable",
        text: failureTextOf(
          "sandboxPolicy.resolve() returned a promise; the sync contract is required",
        ),
      };
    }
    return isSandboxPolicy(resolved)
      ? { kind: "ok", policy: resolved }
      : { kind: "unavailable", text: failureTextOf("resolved value is not a sandbox policy") };
  } catch (error) {
    return { kind: "unavailable", text: failureTextOf(String(error)) };
  }
}

/**
 * 一批临时可写根的授权结果。
 *
 * `releases` 是成功登记、必须由批次 finally 释放的句柄；`denied` 是不能安全授权的根。
 * 两者都有时 `releases` 已被本函数释放并留空：调用方必须把整批降为 not-run。
 */
export interface GateRootGrant {
  readonly releases: readonly (() => void)[];
  readonly denied: readonly string[];
}

const NO_GRANT: GateRootGrant = { releases: [], denied: [] };

/** 登记用的规范路径：绝对路径走 `resolve` 去掉尾部分隔符与 `.`，相对路径保持相对以便拒绝。 */
function canonicalGateRoot(root: string): string {
  return path.isAbsolute(root) ? path.resolve(root) : path.normalize(root);
}

/** 根路径的深度：只用于让父根先登记、子根先释放；同深度的顺序保持原样。 */
function gateRootDepth(root: string): number {
  return canonicalGateRoot(root)
    .split(path.sep)
    .filter((part) => part.length > 0).length;
}

/** 越界根只能是会话工作区的祖先（monorepo 仓库根），不能是任意清单根或文件系统根。 */
function isGrantableGateRoot(root: string, workspaceRoot: string): boolean {
  if (!path.isAbsolute(root) || root.includes("\0")) {
    return false;
  }
  const normalized = canonicalGateRoot(root);
  if (path.parse(normalized).root === normalized) {
    return false;
  }
  return isPathInside(normalized, workspaceRoot, path);
}

/** 释放一次登记；失败只警告（不能把已完成的门禁结论丢掉），并带上释放异常原因。 */
function releaseOne(release: () => void, log: GateLog | undefined): boolean {
  try {
    // oxlint-disable-next-line typescript/no-confusing-void-expression -- 释放句柄按契约返回 void，这里要检查误交的 thenable
    const result: unknown = Reflect.apply(release, undefined, []);
    if (isThenable(result)) {
      void swallowThenable(
        result,
        log,
        "[sentinel] writable-root release failed asynchronously; the gate result is kept: ",
      );
      // 同步契约被破坏时不能把这一条记成已释放：调用方要看到「还有根没撤销」。
      return false;
    }
    return true;
  } catch (error) {
    log?.warn(`[sentinel] writable-root release failed; the gate result is kept: ${String(error)}`);
    return false;
  }
}

/**
 * 释放一批登记。
 *
 * @param releases 登记得到的释放函数（按登记顺序的逆序释放，先撤销子根再撤销父根）
 * @param log 门禁日志
 * @returns 没有释放成功的条数；0 表示全部释放
 */
export function releaseGrants(releases: readonly (() => void)[], log: GateLog | undefined): number {
  let failed = 0;
  for (const release of releases.toReversed()) {
    if (!releaseOne(release, log)) {
      failed += 1;
    }
  }
  return failed;
}

/** 一批登记的共享状态：抽出来是为了让单个根的判断不把函数嵌套推过 lint 的深度上限。 */
interface GrantScope {
  readonly register: ((session: Session, directory: string) => unknown) | undefined;
  readonly session: Session;
  readonly workspaceRoot: string;
  readonly covered: readonly string[];
  readonly registered: Set<string>;
  readonly denied: string[];
  readonly releases: (() => unknown)[];
  readonly log: GateLog | undefined;
}

/** 登记一个越界根，或把它记进 denied；异常由调用方统一释放已取得的句柄。 */
function grantOneGate(scope: GrantScope, gate: Gate): void {
  const root = canonicalGateRoot(gate.root);
  const alreadyCovered =
    scope.registered.has(root) || scope.covered.some((grant) => isPathInside(grant, root, path));
  if (alreadyCovered) {
    return;
  }
  const { register } = scope;
  if (register === undefined || !isGrantableGateRoot(root, scope.workspaceRoot)) {
    if (!scope.denied.includes(gate.root)) {
      scope.denied.push(gate.root);
    }
    return;
  }
  const release: unknown = register(scope.session, root);
  if (isThenable(release)) {
    void settleAsyncGrant(release, scope.log);
    throw new TypeError(
      "sandboxPolicy.registerWritableRoot() returned a promise; the sync contract is required",
    );
  }
  if (typeof release !== "function") {
    throw new TypeError("sandboxPolicy.registerWritableRoot() did not return a disposer");
  }
  scope.registered.add(root);
  scope.releases.push(() => Reflect.apply(release, undefined, []));
}

/** 取 sandboxPolicy 服务；取值抛错按缺席处理，并把可诊断的一行留给调用方日志。 */
function lookupSandboxPolicyOf(
  get: ((name: string) => unknown) | undefined,
  log?: GateLog,
): unknown {
  let result: unknown;
  try {
    result = get?.("sandboxPolicy");
  } catch (error) {
    log?.warn(
      `[sentinel] sandboxPolicy lookup failed; out-of-bound gate roots cannot be granted: ${String(error)}`,
    );
    return null;
  }
  return result;
}

/**
 * 为这一批门禁临时登记额外可写根。
 *
 * 只允许把**会话工作区的祖先**登记进来：monorepo 子包会话回到仓库根跑检查是合法场景，
 * 但兄弟目录、任意清单根或文件系统根都不行。不能安全授权的根返回在 `denied` 里，调用方
 * 必须把整批降为 not-run，不能在没有临时授权的情况下照跑（那会得到假的代码失败）。
 *
 * 登记途中失败时先释放已经拿到的句柄，再抛原异常；成功返回后的释放仍由批次的 finally 负责。
 */
export function grantGateRoots(
  get: ((name: string) => unknown) | undefined,
  session: Session,
  gates: readonly Gate[],
  policy: SandboxExecutionPolicy | undefined,
  log?: GateLog,
): GateRootGrant {
  if (policy?.mode !== "workspace-write") {
    return NO_GRANT;
  }
  const raw = lookupSandboxPolicyOf(get, log);
  const register = registerWritableRootOf(raw);
  const scope: GrantScope = {
    register,
    session,
    workspaceRoot: policy.workspaceRoot,
    covered: [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])].map((root) =>
      canonicalGateRoot(root),
    ),
    registered: new Set<string>(),
    denied: [],
    releases: [],
    log,
  };
  const ordered = gates.toSorted(
    (left, right) => gateRootDepth(left.root) - gateRootDepth(right.root),
  );
  try {
    for (const gate of ordered) {
      grantOneGate(scope, gate);
    }
  } catch (error) {
    const leaked = releaseGrants(scope.releases, log);
    if (leaked > 0) {
      log?.error(`[sentinel] ${leaked} writable root(s) stayed registered after a failed grant`);
    }
    throw error;
  }
  if (scope.denied.length > 0) {
    const leaked = releaseGrants(scope.releases, log);
    if (leaked > 0) {
      throw new TypeError(
        `sandboxPolicy.registerWritableRoot() left ${leaked} writable root(s) registered; the gate batch cannot run in a partially granted sandbox`,
      );
    }
    return { releases: [], denied: scope.denied };
  }
  return { releases: scope.releases, denied: [] };
}

/** 门禁根的引用计数表（跨批次撞同一根时按减一释放）。 */
export interface GateRootCounter {
  readonly activeGateRoots: Map<string, number>;
}

/**
 * 释放一个门禁根。计数降到 0 才删键；还有别的批次在跑时保留减一后的计数，否则后一个批次的
 * `busy` 探测会看到 0 而误放行。
 */
export function releaseGateRoot(counter: GateRootCounter, root: string): void {
  const count = counter.activeGateRoots.get(root) ?? 0;
  if (count <= 1) {
    counter.activeGateRoots.delete(root);
  } else {
    counter.activeGateRoots.set(root, count - 1);
  }
}

/** 会话级引用计数表：同一会话的多批门禁共用一个键。 */
export interface GateSessionCounter {
  readonly activeGateSessions: Map<string, number>;
}

/** 释放一次会话级计数（与入口成对，批次结束时一定调用）。 */
export function releaseGateSession(counter: GateSessionCounter, sessionId: string): void {
  const next = (counter.activeGateSessions.get(sessionId) ?? 0) - 1;
  if (next > 0) {
    counter.activeGateSessions.set(sessionId, next);
  } else {
    counter.activeGateSessions.delete(sessionId);
  }
}
