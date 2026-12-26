// lib/gate/gates.ts —— 跑一条门禁，并把结果折成三态。
//
// 总纲：**一次没有真正跑完的检查，绝不能被记成"通过"**。
//   - pass：真的跑了且 exit 0；
//   - code-failure：跑了且报了代码错误（由调用方注入修复指令）；
//   - not-run：没跑成（沙箱拒绝 / runner 起不来 / 超时 / 取消 / 工具没装 / 依赖没装 /
//     准备期抛错）——显式"没跑成"，既不是通过，也不是代码缺陷。
// 最容易混过去的两处各有一条硬性命中：catch 里不许报 pass；沙箱拒绝不许折成代码失败
// （把策略或环境问题当代码缺陷注入，会逼模型去改一段本来健康的代码）。
//
// 沙箱事实与退出码是**各自独立**上报的（官方 ShellRunResult 的类型注释：
// "Facts are reported independently of process exit status"），所以判断顺序固定为
// 沙箱 → 进程结束 → 工具可用性 → 类型环境 → 退出码；每一步都只看自己那一份证据。

import { closeSync, existsSync, openSync, readSync } from "node:fs";
import path from "node:path";

import { fieldOf, isPathInside } from "@jayyuen66/dsh-plugin-shared/tool";
import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import type { ShellExecRequest, ShellExecutor, ShellRunResult } from "@deepseek-ai/dsh-shell";

import { collectDiagnostics, parseTsDiagnostics, parseTsDiagnosticsWithMeta } from "./engine.ts";
import type { Gate } from "./engine.ts";
import { renderTemplate } from "./messages.ts";
import { retainGateSpills } from "./spill.ts";
import type { SentinelGateMessages } from "./messages.ts";
import { checkRegistryDependencies, readDirectDependencies } from "./registry.ts";
import type { LockfileDependency, RegistryCheckStatus } from "./registry.ts";
import { GATE_KIND_CODE_FAILURE } from "./types.ts";
import type { GateDiagnostic, GateOutcome } from "./types.ts";

/** 门禁执行面：只取官方执行器的两个方法（服务类是 `extends Service` 的名义类型，整体拿不出结构等价物）。 */
export type GateShell = Pick<ShellExecutor, "resolve" | "execute">;

/** 宿主交回来的一段输出（官方 `CollectedOutput` 的形状，从 `ShellRunResult` 派生，不再另抄一份）。 */
type CapturedStream = ShellRunResult["stdout"];

/** 门禁面用的窄 logger：宿主传 `ctx.logger("sentinel")`，没有时回退 console。 */
export interface GateLog {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
}

/** 一次门禁执行的条件。`signal` 一定有值：调用方在批次开始前已把它与卸载信号合并。 */
export interface GateRunContext {
  readonly policy: SandboxExecutionPolicy | undefined;
  readonly signal: AbortSignal;
  readonly stdoutMaxBytes: number;
  readonly log: GateLog;
}

/** 读回输出的头部字节数：被截断时只保留尾部，根因常在丢掉的头部。 */
const EVIDENCE_HEAD_BYTES = 4096;

/** 依赖预检的两个标记文件（相对门禁根）。 */
const PNPM_LOCKFILE = "pnpm-lock.yaml";
const NODE_MODULES = "node_modules";

/** shell 安全实参的形状：命中即原样拼接，不需要引号。 */
const SAFE_ARG = /^[\w./:=@+-]+$/u;
/** POSIX 单引号内的撇号折法：`'` 写成 `'\''`（用 `String.raw` 书写，避免四级转义）。 */
const POSIX_QUOTE_ESCAPE = String.raw`'\''`;

/**
 * 把命令参数折成 shell 实参文本。
 *
 * 白名单里的命令（见 engine 的 `GateCommand`）全部落在 `SAFE_ARG` 内，本函数在今天的表上
 * 从不加引号。它**不是跨 shell 的安全编码器**：POSIX 分支只对 POSIX shell 的普通参数成立；
 * Windows 分支的“双引号包裹、内部双写”既不等于 PowerShell 的转义规则，也不等于所有原生
 * 程序的 argv 解析规则。`process.platform` 只能说明宿主平台，不能证明 `shell.resolve()`
 * 最终选用了哪一种 shell。
 *
 * 因此新增参数前必须先确认执行器契约；如果 SDK 支持“程序名 + argv”的无 shell 入口，优先
 * 走那条路，不要把本函数当成通用的注入防护。
 *
 * @param part 单个参数
 * @param platform 目标平台（测试可注入；默认当前进程）
 */
export function shellArg(part: string, platform: NodeJS.Platform = process.platform): string {
  if (SAFE_ARG.test(part)) {
    return part;
  }
  return platform === "win32"
    ? `"${part.replaceAll('"', '""')}"`
    : `'${part.replaceAll("'", POSIX_QUOTE_ESCAPE)}'`;
}

/** 一条门禁的可读命令文本（日志、结果行与 lesson 签名共用这一份）。 */
export function gateCommandText(gate: Gate): string {
  return gate.command.map((part) => shellArg(part)).join(" ");
}

/** 构造"没跑成"结论。 */
function notRunOf(text: string): GateOutcome {
  return { kind: "not-run", text };
}

/** 把一次抛错折成可读的一句话（读取或字符串化失败都不让 catch 再抛）。 */
function failureTextOf(error: unknown): string {
  const message = fieldOf(error, "message");
  if (typeof message === "string") {
    return message;
  }
  try {
    return String(error);
  } catch {
    return "unprintable error";
  }
}

/** 依赖预检的可注入面：测试不碰网络与真实文件。 */
export interface DependencyPrecheckOptions {
  readonly exists?: (target: string) => boolean;
  readonly readLockfile?: (file: string) => readonly LockfileDependency[] | undefined;
  readonly checkRegistry?: typeof checkRegistryDependencies;
  readonly signal?: AbortSignal;
  readonly registry?: string;
}

/** 取消信号是否已经触发；用函数隔开属性读取，避免 TS 把入口处的判否窄化到 await 之后。 */
function signalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** registry 核对需要的上下文：把 6 个参数收成一组，保持函数签名可读。 */
interface RegistryPrecheckContext {
  readonly messages: SentinelGateMessages;
  readonly gate: Gate;
  readonly log: GateLog;
  readonly signal: AbortSignal;
  readonly options: DependencyPrecheckOptions;
}

/** 把一次 registry 核对折成预检结论；调用前已确认依赖列表非空。 */
async function registryPrecheckOutcome(
  context: RegistryPrecheckContext,
  dependencies: readonly LockfileDependency[],
): Promise<GateOutcome> {
  const { messages, gate, log, signal, options } = context;
  let outcome: GateOutcome;
  try {
    const status: RegistryCheckStatus = await (options.checkRegistry ?? checkRegistryDependencies)(
      dependencies,
      {
        signal,
        registry: options.registry,
        projectRoot: gate.root,
      },
    );
    if (signalAborted(signal) || status.kind === "aborted") {
      outcome = notRunOf(messages.aborted);
    } else if (status.kind === "missing") {
      outcome = notRunOf(
        renderTemplate(messages.depsUnresolvable, {
          dependency: `${status.dependency.name}@${status.dependency.version}`,
        }),
      );
    } else if (status.kind === "unavailable") {
      outcome = notRunOf(renderTemplate(messages.registryUnavailable, { detail: status.detail }));
    } else {
      if (status.kind === "unchecked") {
        log.warn(
          `[sentinel] registry precheck could not verify every dependency (${status.detail}); falling back to deps-not-installed`,
        );
      }
      outcome = notRunOf(messages.depsNotInstalled);
    }
  } catch (error: unknown) {
    log.warn(
      `[sentinel] registry precheck failed: ${gateCommandText(gate)} @ ${gate.root} — ${failureTextOf(error)}`,
    );
    outcome = notRunOf(
      renderTemplate(messages.registryUnavailable, { detail: failureTextOf(error) }),
    );
  }
  return outcome;
}

const NO_DEPENDENCIES: readonly LockfileDependency[] | undefined = undefined;

/** 读 lockfile；读失败与“读不到依赖信息”在下游同一种事实。 */
function readDependenciesOf(
  options: DependencyPrecheckOptions,
  lockfile: string,
): readonly LockfileDependency[] | undefined {
  try {
    return (options.readLockfile ?? readDirectDependencies)(lockfile);
  } catch {
    return NO_DEPENDENCIES;
  }
}

/**
 * 依赖预检：pnpm 根有 lockfile 却没有 `node_modules` 时不发命令。
 *
 * 这一格不是"环境噪音"：没有依赖时 `pnpm check` 必然失败，把这条失败注入给模型，只会让它
 * 去"修"一个根本不存在的代码缺陷。`pnpm audit` 是例外——它只读 lockfile，免预检。
 *
 * 在原来的存在性判断之后加一层 registry 核对：解析 lockfile 的直接依赖，逐个确认该版本
 * 仍能解析。缺失 → 明确“依赖不可解析”；registry 不可达 / 私有源不可见 → 明确“无法核对”；
 * 两者都不把结果折成代码失败。真的全部可解析，才回到“先安装依赖”。
 *
 * @param messages 当前语言文案
 * @param gate 门禁
 * @param log 日志接口
 * @param options 存在性、lockfile 读取、registry 查询与取消信号（测试注入）
 * @returns 预检判定的结论；依赖在位或无需安装时 `undefined`（继续执行）
 */
export async function dependencyPrecheckOutcome(
  messages: SentinelGateMessages,
  gate: Gate,
  log: GateLog,
  options: DependencyPrecheckOptions = {},
): Promise<GateOutcome | undefined> {
  let outcome: GateOutcome | undefined;
  const exists = options.exists ?? existsSync;
  if (
    gate.command[0] === "pnpm" &&
    gate.command[1] !== "audit" &&
    exists(path.join(gate.root, PNPM_LOCKFILE)) &&
    !exists(path.join(gate.root, NODE_MODULES))
  ) {
    const signal = options.signal ?? new AbortController().signal;
    if (signalAborted(signal)) {
      outcome = notRunOf(messages.aborted);
    } else {
      log.warn(`[sentinel] pnpm gate skipped: dependencies not installed in ${gate.root}`);
      const dependencies = readDependenciesOf(options, path.join(gate.root, PNPM_LOCKFILE));
      if (dependencies === undefined) {
        outcome = notRunOf(messages.depsNotInstalled);
      } else if (dependencies.length === 0) {
        log.info(`[sentinel] pnpm gate has no registry dependencies to verify: ${gate.root}`);
      } else {
        outcome = await registryPrecheckOutcome(
          { messages, gate, log, signal, options },
          dependencies,
        );
      }
    }
  }
  return outcome;
}

/**
 * tsc 在“类型依赖缺失、工程引用未构建或工程引用配置未就绪”时给出的错误码。
 *
 * TS2688 既可能是缺 `@types/*`，也可能是 `types` 配置写错；TS6306 / TS6307 是工程引用的
 * 配置问题（`composite` 未开、文件未进项目文件列表），不全是“被引用工程没构建”。
 */
const TYPE_ENVIRONMENT_CODES: ReadonlySet<string> = new Set([
  "TS2688",
  "TS6305",
  "TS6306",
  "TS6307",
]);
/** 配置错误码的文本命中：裸 `error TS2688`（没有文件/行号）也算环境未就绪。 */
const TYPE_ENVIRONMENT_TEXT = /\bTS(?:2688|6305|6306|6307)\b/gu;

/**
 * 读回 spill 文件的开头若干字节（根因多在被截断丢弃的头部）。
 *
 * 只读 `EVIDENCE_HEAD_BYTES` 这一小段：spill 文件是输出较大时才会出现的，按整文件同步
 * 读取会为 4 KiB 证据付出完整文件的峰值内存，并阻塞同一事件循环上的其他门禁。
 *
 * 路径由执行器的 `CollectedOutput.spillPath` 提供。当前 bash/pwsh 执行器把它写进 0600
 * 的私有临时目录，路径不受项目输出控制；替换执行器时，消费边界必须重新确认归属。
 * 门禁执行后由 `retainGateSpills` 把文件转存到 `$DSH_HOME`，证据行展示转存后的路径。
 */
function readHead(file: string): string | null {
  let fd: number | undefined;
  try {
    // oxlint-disable-next-line node/no-sync -- 保持同步证据接口；这里只读固定 4096 字节，不能退回整文件读取
    fd = openSync(file, "r");
    const buffer = Buffer.allocUnsafe(EVIDENCE_HEAD_BYTES);
    const bytes = readSync(fd, buffer, 0, EVIDENCE_HEAD_BYTES, 0);
    return buffer.subarray(0, bytes).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        // oxlint-disable-next-line node/no-sync -- 同一同步读取路径的 finally，必须关闭描述符
        closeSync(fd);
      } catch {
        // gates-allow: 关闭失败只释放句柄，没有补救动作；描述符由进程退出回收
      }
    }
  }
}

/**
 * 有绝对路径可读时取头部摘录，否则没有摘录。
 *
 * 用 `null` 而不是 `undefined` 表示「查无此项」：`typescript/consistent-return` 在
 * `treatUndefinedAsUnspecified: true` 下把显式 undefined 当成「没返回值」，与成功路径的
 * string 冲突。shared 的 `attemptResolution` 是同一处约定。
 */
function headExcerpt(file: string | undefined): string | null {
  const readable = file !== undefined && path.isAbsolute(file);
  return readable ? readHead(file) : null;
}

/** 只保留非空段，用单个换行拼接；避免 stdout 无末尾换行时把 stderr 标签粘在正文后。 */
function joinSections(...sections: readonly string[]): string {
  return sections.filter((section) => section.length > 0).join("\n");
}

/**
 * 供**判定**使用的流文本：截断时补回 spill 头部，未截断时就是原文。
 *
 * 工具可用性、类型环境与 audit 归因都可能把根因写在被截断丢掉的头里（例如
 * `command not found` 出现在第一行，尾部只剩退出摘要）。证据展示另有 `evidenceText`
 * 负责排版；这里只提供匹配文本，不重复加标签，也不改变三态。
 */
function matchingTextOf(stream: CapturedStream): string {
  if (!stream.truncated) {
    return stream.text;
  }
  const head = headExcerpt(stream.spillPath);
  return head === null ? stream.text : joinSections(head, stream.text);
}

/** 一次运行的双流匹配文本；两段之间保留换行，避免行尾与下一行首粘连。 */
function matchingTextOfRun(res: ShellRunResult): string {
  return joinSections(matchingTextOf(res.stdout), matchingTextOf(res.stderr));
}

/** 工具不可用时的 stderr 措辞（126/127 只说明退出码，还要有这条措辞才算）。 */
const UNAVAILABLE_TEXT =
  /command not found|not recognised|not recognized|permission denied|not executable/iu;
/** cargo 没装 `cargo-audit`：`cargo audit` 退 101 并打 "no such command"。 */
const CARGO_AUDIT_MISSING = /no such command/u;
/** composer 没装审计命令时退 1 并打 `Command "audit" is not defined.`。 */
const COMPOSER_AUDIT_MISSING = /command\s+"[^"]+"\s+is not defined/iu;

/**
 * 门禁用的工具本身不可用吗（装不上 / 不可执行 / 子命令没装）。
 *
 * 这是环境问题不是代码问题：注入"修这些错"会逼模型去修一个装不上的工具；但没跑成 ≠ 通过。
 *
 * @param gate 门禁
 * @param res 执行结果
 */
export function gateToolUnavailable(gate: Gate, res: ShellRunResult): boolean {
  const exit = res.exitCode;
  const text = matchingTextOf(res.stderr);
  let unavailable = false;
  if ((exit === 126 || exit === 127) && UNAVAILABLE_TEXT.test(text)) {
    unavailable = true;
  } else if (gate.command[0] === "cargo" && gate.command[1] === "audit") {
    unavailable = exit === 101 && CARGO_AUDIT_MISSING.test(text);
  } else if (gate.command[0] === "composer" && gate.command[1] === "audit") {
    unavailable = exit === 1 && COMPOSER_AUDIT_MISSING.test(text);
  }
  return unavailable;
}

/**
 * 把一段输出折成证据文本。
 *
 * 未截断时原样给出 `label:\n正文`；截断时先给一行说明（完整输出落在哪个 spill 文件），
 * 再把保留的尾部附上——能读回头部摘录时用头部+尾部的形状，使被丢弃的中段不至于连
 * 第一个错误都一起消失。返回值不自带前导换行，段间分隔由 {@link joinSections} 负责。
 *
 * @param messages 当前语言文案
 * @param stream 输出
 * @param label `stdout` / `stderr`
 */
function evidenceText(
  messages: SentinelGateMessages,
  stream: CapturedStream,
  label: string,
): string {
  const { text, truncated, spillPath } = stream;
  if (!truncated) {
    return text.length === 0 ? "" : `${label}:\n${text}`;
  }
  const notice = renderTemplate(messages.evidenceTruncated, {
    label,
    spill: spillPath ?? messages.noSpillFile,
  });
  const head = headExcerpt(spillPath);
  const body = head === null ? text : renderTemplate(messages.evidenceHeadTail, { head, text });
  return joinSections(notice, body);
}

/** 沙箱情况的一行说明（mode + 可选 enforcement）。 */
function sandboxNote(
  messages: SentinelGateMessages,
  facts: NonNullable<ShellRunResult["sandbox"]>,
): string {
  const mode = renderTemplate(messages.sandboxMode, { mode: facts.mode });
  const { enforcement } = facts;
  return enforcement === undefined
    ? mode
    : `${mode}${renderTemplate(messages.sandboxEnforcement, { enforcement })}`;
}

/**
 * 沙箱拦截 → `not-run`。
 *
 * runner 起不来时命令根本没跑；策略拒绝时命令没有获准真正执行。两者都不是代码错误，
 * 且 runner 失败优先（它解释了"为什么连策略都没走到"）。
 */
function sandboxBlockOutcome(
  messages: SentinelGateMessages,
  facts: ShellRunResult["sandbox"],
  stderr: CapturedStream,
): GateOutcome | undefined {
  let outcome: GateOutcome | undefined;
  if (facts !== undefined) {
    const sandbox = sandboxNote(messages, facts);
    if (facts.runnerFailed === true) {
      outcome = notRunOf(
        joinSections(
          renderTemplate(messages.runnerFailed, { sandbox }),
          evidenceText(messages, stderr, "stderr"),
        ),
      );
    } else if (facts.denied) {
      outcome = notRunOf(
        joinSections(
          renderTemplate(messages.policyDenied, { sandbox }),
          evidenceText(messages, stderr, "stderr"),
        ),
      );
    }
  }
  return outcome;
}

/**
 * 进程结束的阶段判定：超时 / 被取消 / 被外部信号终止。
 *
 * `exitCode === null` 只说明“没有正常退出码”：外部清理、资源限制、进程组终止都可能留下
 * 这一态。按三态定义，无法归因的中断记 `not-run` 并保留 signal 与输出；若某个门禁明确把
 * 特定崩溃视为检查失败，应由该门禁契约另行处理，不能在这里默认推断成代码缺陷。
 */
function interruptedRunOutcome(
  messages: SentinelGateMessages,
  budgetMs: number,
  res: ShellRunResult,
): GateOutcome | undefined {
  const seconds = Math.round(budgetMs / 1000);
  let outcome: GateOutcome | undefined;
  if (res.timedOut) {
    outcome = notRunOf(
      joinSections(
        renderTemplate(messages.timedOut, { seconds }),
        evidenceText(messages, res.stdout, "stdout"),
        evidenceText(messages, res.stderr, "stderr"),
      ),
    );
  } else if (res.aborted) {
    outcome = notRunOf(messages.aborted);
  } else if (res.exitCode === null) {
    outcome = notRunOf(
      joinSections(
        `exit=signal(${res.signal ?? "unknown"})`,
        evidenceText(messages, res.stdout, "stdout"),
        evidenceText(messages, res.stderr, "stderr"),
      ),
    );
  }
  return outcome;
}

/** 工具不可用 → `not-run`（126 = 不可执行，其余已命中的缺子命令/未安装按“没装”）。 */
function unavailableToolOutcome(
  messages: SentinelGateMessages,
  gate: Gate,
  res: ShellRunResult,
  log: GateLog,
): GateOutcome | undefined {
  let outcome: GateOutcome | undefined;
  if (gateToolUnavailable(gate, res)) {
    log.warn(
      `[sentinel] gate tool unavailable (exit ${String(res.exitCode)}): ${gateCommandText(gate)} — reported as not-run`,
    );
    const cause = res.exitCode === 126 ? messages.toolNotExecutable : messages.toolMissing;
    outcome = notRunOf(
      joinSections(
        renderTemplate(messages.toolNotRun, { cause }),
        evidenceText(messages, res.stderr, "stderr"),
      ),
    );
  }
  return outcome;
}

/** 一次 tsc 运行的类型环境判读：纯配置问题 → 没跑成；混有可定位真实错误 → 代码失败。 */
interface TypeEnvironmentVerdict {
  /** 纯配置/环境错误时的 `not-run`；混有真实错误或没有配置错误时为 `undefined`。 */
  readonly outcome: GateOutcome | undefined;
  /** 配置错误与真实错误同现时，真实错误的错误码（用于在代码失败证据里点名配置问题）。 */
  readonly mixedCodes: readonly string[];
}

/**
 * 判读 tsc 输出里的错误码。
 *
 * 只有 {@link parseTsDiagnosticsWithMeta} 认出的“文件(行,列): error TSxxxx”才算可定位；
 * 裸 `error TSxxxx` 不产出诊断，因而不能单独证明真实代码错误。配置错误码与真实错误同现时，
 * 用户已定的规则是“仅真实错误可定位才 code-failure”：纯配置错误仍 `not-run`，混有可定位
 * 真实错误则交回普通代码失败路径，并附一条配置问题说明。
 */
function typeEnvironmentVerdict(
  messages: SentinelGateMessages,
  gate: Gate,
  res: ShellRunResult,
  log: GateLog,
): TypeEnvironmentVerdict {
  if (gate.command[0] !== "tsc" || res.exitCode === 0) {
    return { outcome: undefined, mixedCodes: [] };
  }
  const text = joinSections(matchingTextOf(res.stdout), matchingTextOf(res.stderr));
  const environment = [...text.matchAll(TYPE_ENVIRONMENT_TEXT)];
  if (environment.length === 0) {
    return { outcome: undefined, mixedCodes: [] };
  }
  const real = [...parseTsDiagnosticsWithMeta(text)].filter(
    (diagnostic) => diagnostic.severity === "error" && !TYPE_ENVIRONMENT_CODES.has(diagnostic.code),
  );
  if (real.length > 0) {
    const mixedCodes = [...new Set(real.map((diagnostic) => diagnostic.code))];
    log.warn(
      `[sentinel] tsc configuration errors coexist with locatable type errors (${mixedCodes.join(", ")}): ${gateCommandText(gate)} @ ${gate.root} — reported as code-failure`,
    );
    return { outcome: undefined, mixedCodes };
  }
  log.warn(`[sentinel] tsc type environment not ready: ${gateCommandText(gate)} @ ${gate.root}`);
  return {
    outcome: notRunOf(
      joinSections(
        renderTemplate(messages.toolNotRun, { cause: messages.typeEnvironmentUnready }),
        evidenceText(messages, res.stdout, "stdout"),
        evidenceText(messages, res.stderr, "stderr"),
      ),
    ),
    mixedCodes: [],
  };
}

/**
 * 审计工具的非零退出契约。
 *
 * 只登记从官方文档/帮助能确认的“发现依赖问题”码；表外一律 `not-run`，不把未知非零
 * 当成代码缺陷。`pnpm/npm/pip-audit/bundler-audit` 的 1 同时可能是调用失败，所以还要过
 * {@link AUDIT_INVOCATION_FAILURE} 这一道输出特征。
 */
interface AuditExitRule {
  readonly findings: readonly number[];
}

const AUDIT_RULES: ReadonlyMap<string, AuditExitRule> = new Map([
  ["npm audit", { findings: [1] }],
  ["pnpm audit", { findings: [1] }],
  ["cargo audit", { findings: [1] }],
  ["govulncheck", { findings: [3] }],
  ["pip-audit", { findings: [1] }],
  ["bundler-audit", { findings: [1] }],
  ["composer audit", { findings: [1, 2, 3] }],
]);

/** 审计没有跑完的输出特征：网络、registry、鉴权、数据库或工具自身报错。 */
const AUDIT_INVOCATION_FAILURE =
  /npm ERR!|npm error code E(?:401|403)|\b(?:401|403)\s+(?:Unauthorized|Forbidden)\b|ERR_PNPM_|EAI_AGAIN|ECONN(?:REFUSED|RESET)|ENOTFOUND|ETIMEDOUT|ERR_SOCKET|Temporary failure in name resolution|Could not (?:connect|fetch|resolve|retrieve)|Failed to (?:connect|fetch|download|retrieve)|Unable to (?:connect|fetch|download|retrieve)|network (?:error|failure)|registry (?:error|unreachable|failed)|audit (?:failed|could not)|ERROR:\s+(?:Failed|Could not)/iu;

/** 认出的审计门禁：工具名与它的退出码契约一起返回，避免调用方再查一次表。 */
interface AuditTool {
  readonly name: string;
  readonly rule: AuditExitRule;
}

/** 认出这是哪一条审计门禁；其余命令返回 `undefined`。 */
function auditToolOf(gate: Gate): AuditTool | undefined {
  let tool: string | undefined;
  const first: string | undefined = gate.command[0];
  const second: string | undefined = gate.command[1];
  if (
    second === "audit" &&
    (first === "npm" || first === "pnpm" || first === "cargo" || first === "composer")
  ) {
    tool = `${first} audit`;
  } else if (first === "govulncheck" || first === "pip-audit" || first === "bundler-audit") {
    tool = first;
  }
  const rule = tool === undefined ? undefined : AUDIT_RULES.get(tool);
  return rule === undefined || tool === undefined ? undefined : { name: tool, rule };
}

/** 代码失败证据的统一拼法：可选的说明行 + exit + 双流证据。 */
function codeFailureText(
  messages: SentinelGateMessages,
  res: ShellRunResult,
  note?: string,
): string {
  return joinSections(
    note ?? "",
    `exit=${String(res.exitCode)}`,
    evidenceText(messages, res.stdout, "stdout"),
    evidenceText(messages, res.stderr, "stderr"),
  );
}

/**
 * 审计命令的非零退出 → 代码失败 / 没跑成。
 *
 * 发现依赖问题不是“代码健康”，也不该被当成环境噪音；但调用失败（网络、registry、
 * 鉴权、工具内部错误）同样不能逼模型去改依赖。退出码表与输出特征各自只回答一半，
 * 两者都通过才归 `code-failure`。
 */
function auditOutcome(
  messages: SentinelGateMessages,
  gate: Gate,
  res: ShellRunResult,
  log: GateLog,
): GateOutcome | undefined {
  let outcome: GateOutcome | undefined;
  const audit = auditToolOf(gate);
  const exit = res.exitCode;
  if (audit !== undefined && exit !== 0 && exit !== null) {
    const { name: tool, rule } = audit;
    const text = matchingTextOfRun(res);
    if (AUDIT_INVOCATION_FAILURE.test(text)) {
      log.warn(
        `[sentinel] audit invocation failed (${tool}, exit ${String(exit)}): ${gateCommandText(gate)} @ ${gate.root} — reported as not-run`,
      );
      outcome = notRunOf(renderTemplate(messages.auditInvocationFailed, { tool, exit }));
    } else if (rule.findings.includes(exit)) {
      outcome = {
        kind: GATE_KIND_CODE_FAILURE,
        text: codeFailureText(
          messages,
          res,
          renderTemplate(messages.auditFindings, { tool, exit }),
        ),
      };
    } else {
      log.warn(
        `[sentinel] audit exit ${String(exit)} is outside the known contract of ${tool}: ${gateCommandText(gate)} @ ${gate.root} — reported as not-run`,
      );
      outcome = notRunOf(renderTemplate(messages.auditUnknownExit, { tool, exit }));
    }
  }
  return outcome;
}

/**
 * 把一次执行结果折成三态（为补截断证据会读 spill 文件，并写告警；不碰业务可变状态）。
 *
 * 判断顺序固定：沙箱 → 进程结束 → 工具可用性 → 类型环境 → 退出码 / 审计契约，
 * 每一步只看自己那一份证据。每条分支都能单独锁定。
 *
 * @param messages 当前语言文案
 * @param gate 门禁
 * @param budgetMs 本次预算（写进超时说明）
 * @param res 官方执行结果
 * @param log 日志接口（沙箱部分生效时的告警落在这里）
 */
export function classifyRun(
  messages: SentinelGateMessages,
  gate: Gate,
  budgetMs: number,
  res: ShellRunResult,
  log: GateLog,
): GateOutcome {
  const facts = res.sandbox;
  const blocked = sandboxBlockOutcome(messages, facts, res.stderr);
  if (blocked !== undefined) {
    return blocked;
  }
  const interrupted = interruptedRunOutcome(messages, budgetMs, res);
  if (interrupted !== undefined) {
    return interrupted;
  }
  const unusable = unavailableToolOutcome(messages, gate, res, log);
  if (unusable !== undefined) {
    return unusable;
  }
  const typeEnvironment = typeEnvironmentVerdict(messages, gate, res, log);
  if (typeEnvironment.outcome !== undefined) {
    return typeEnvironment.outcome;
  }
  if (res.exitCode === 0) {
    if (facts?.enforcement === "partial") {
      log.warn(
        `[sentinel] gate passed under PARTIAL sandbox enforcement (${sandboxNote(messages, facts)}): ${gateCommandText(gate)} @ ${gate.root}`,
      );
    }
    return { kind: "pass" };
  }
  const audit = auditOutcome(messages, gate, res, log);
  if (audit !== undefined) {
    return audit;
  }
  const note =
    typeEnvironment.mixedCodes.length === 0
      ? undefined
      : renderTemplate(messages.typeEnvironmentMixed, {
          codes: typeEnvironment.mixedCodes.join(", "),
        });
  return {
    kind: GATE_KIND_CODE_FAILURE,
    text: codeFailureText(messages, res, note),
  };
}

/** 沙箱服务整体不可用的错误码 / 类名（与执行器自己的报错同源）。 */
const SANDBOX_UNAVAILABLE_CODE = "SANDBOX_UNAVAILABLE";
const SANDBOX_UNAVAILABLE_NAME = "SandboxUnavailableError";

/** 这次抛错是不是"本机没有沙箱"（其余抛错一律按"没跑成"处理，方向一致）。 */
function isSandboxUnavailable(error: unknown): boolean {
  const code = fieldOf(error, "code");
  return code === SANDBOX_UNAVAILABLE_CODE || fieldOf(error, "name") === SANDBOX_UNAVAILABLE_NAME;
}

/**
 * 执行一次门禁。
 *
 * 只有 `exit 0` 算通过；其余出口由 `classifyRun` 显式分档。**catch 一律不报通过**：
 * 预检、workdir 不存在、spawn 失败、沙箱不可用都会落进这里，把它们读成 PASS 就是漏一次
 * 门禁。命令已经启动后结果收集失败，与“命令根本没启动”分开归因：前者仍记 `not-run`，
 * 但文案明确是“未取得可靠结果”。
 *
 * @param messages 当前语言文案
 * @param shell 官方执行器面
 * @param gate 门禁
 * @param budgetMs 单条门禁的时长上限
 * @param context 执行条件（策略、信号、输出上限、日志接口）
 * @returns 三态结论
 */
export async function runGate(
  messages: SentinelGateMessages,
  shell: GateShell,
  gate: Gate,
  budgetMs: number,
  context: GateRunContext,
): Promise<GateOutcome> {
  const { policy, signal, stdoutMaxBytes, log } = context;
  if (signal.aborted) {
    return notRunOf(messages.aborted);
  }

  let commandText = "";
  let phase: "prepare" | "start" | "result" = "prepare";
  try {
    commandText = gateCommandText(gate);
    const precheck = await dependencyPrecheckOutcome(messages, gate, log, { signal });
    if (precheck !== undefined) {
      return precheck;
    }
    phase = "start";
    const request: ShellExecRequest = {
      command: commandText,
      workdir: gate.root,
      stdoutMaxBytes,
      timeoutMs: budgetMs,
      signal,
      ...(policy === undefined ? {} : { sandboxPolicy: policy }),
    };
    const spec = shell.resolve(request);
    const execution = await shell.execute(spec);
    phase = "result";
    const result = await execution.result();
    return classifyRun(messages, gate, budgetMs, await retainGateSpills(result, log), log);
  } catch (error: unknown) {
    const message = failureTextOf(error);
    const command = commandText.length > 0 ? commandText : "<unrendered command>";
    log.error(
      phase === "result"
        ? `[sentinel] gate result unavailable: ${command} @ ${gate.root} — ${message}`
        : `[sentinel] gate did not run: ${command} @ ${gate.root} — ${message}`,
    );
    if (isSandboxUnavailable(error)) {
      return notRunOf(renderTemplate(messages.sandboxUnavailable, { message }));
    }
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- 取消信号可在 await 期间翻转，静态窄化只看入口
    if (signal.aborted) {
      return notRunOf(messages.aborted);
    }
    return notRunOf(
      renderTemplate(phase === "result" ? messages.gateResultFailed : messages.gateStartFailed, {
        message,
      }),
    );
  }
}

// ── 诊断解析：把各语言门禁输出里的「文件:行」认出来，换算成仓库根相对 ──

/** 解析器的公共选项。 */
interface ParseOptions {
  readonly messageMax?: number;
  readonly limit?: number;
}

const DEFAULT_MESSAGE_MAX = 200;
const DEFAULT_LIMIT = 20;

const GO_DIAGNOSTIC = /^(?<path>.+\.go):(?<line>\d+)(?::\d+)?: (?<message>[^\n]+)$/u;
const RUFF_DIAGNOSTIC = /^(?<path>.+\.py):(?<line>\d+):\d+: (?<message>[A-Z]+\d+ [^\n]+)$/u;
const RUBOCOP_DIAGNOSTIC = /^(?<path>.+\.rb):(?<line>\d+):\d+: [CWEF]: (?<message>[^\n]+)$/u;
const JAVAC_DIAGNOSTIC =
  /^(?<path>.+\.(?:java|kt|kts)):(?<line>\d+): (?:error|warning): (?<message>[^\n]+)$/u;
const MAVEN_DIAGNOSTIC =
  /^\[(?:ERROR|WARNING)\] (?<path>.+\.(?:java|kt|kts)):\[(?<line>\d+),\d+\] (?<message>[^\n]+)$/u;
const DOTNET_DIAGNOSTIC =
  /^(?<path>.+\.(?:cs|vb|fs))\((?<line>\d+),\d+\): (?:error|warning) [A-Z]+\d+: (?<message>[^\n]+)$/u;
const CPP_DIAGNOSTIC =
  /^(?<path>.+\.(?:c|cc|cpp|cxx|h|hh|hpp)):(?<line>\d+):\d+: (?:error|warning): (?<message>[^\n]+)$/u;
const PHP_DIAGNOSTIC_ON_LINE =
  /^PHP (?:(?:Parse|Fatal) error|Warning(?: error)?): (?<message>[^\n]+?) in (?<path>[^\n]+) on line (?<line>\d+)$/u;
const PHP_DIAGNOSTIC_AT_LINE =
  /^PHP (?:(?:Parse|Fatal) error|Warning(?: error)?): (?<message>[^\n]+?) in (?<path>[^\n]+):(?<line>\d+)$/u;

/** Rust 的 cargo 诊断是两行：`error[E...]: …` 之后跟 `--> path:line:col`。 */
const RUST_MESSAGE = /^(?:error|warning)(?:\[[^\]]+\])?: (?<message>[^\n]+)$/u;
/** cargo 结束的汇总行不是诊断。 */
const RUST_SUMMARY = /^(?:aborting due to|could not compile)/u;
const RUST_LOCATION = /^--> (?<path>.+):(?<line>\d+):\d+$/u;

/** Rust：消息行 + 位置行配对；汇总行不得挂到下一个位置行上。 */
function parseRust(text: string, options: ParseOptions = {}): readonly GateDiagnostic[] {
  const messageMax = options.messageMax ?? DEFAULT_MESSAGE_MAX;
  const limit = options.limit ?? DEFAULT_LIMIT;
  const out: GateDiagnostic[] = [];
  let message: string | undefined;
  for (const raw of text.split("\n")) {
    if (out.length >= limit) {
      break;
    }
    const line = raw.trim();
    const head = RUST_MESSAGE.exec(line)?.groups;
    if (head?.["message"] === undefined) {
      const location = RUST_LOCATION.exec(line)?.groups;
      if (location !== undefined && message !== undefined) {
        out.push({
          path: String(location["path"]),
          line: Number(location["line"]),
          message: message.slice(0, messageMax),
        });
        message = undefined;
      } else if (line === "") {
        message = undefined;
      }
    } else {
      const found = head["message"];
      message = RUST_SUMMARY.test(found) ? undefined : found;
    }
  }
  return out;
}

/** Java 的两种形状（Maven 的 `[ERROR] path:[line,col]` 与 javac 的 `path:line: error: …`）。 */
function parseJava(text: string, options: ParseOptions = {}): readonly GateDiagnostic[] {
  const messageMax = options.messageMax ?? DEFAULT_MESSAGE_MAX;
  const limit = options.limit ?? DEFAULT_LIMIT;
  const out: GateDiagnostic[] = [];
  for (const raw of text.split("\n")) {
    if (out.length >= limit) {
      break;
    }
    const line = raw.trim();
    const hit = MAVEN_DIAGNOSTIC.exec(line)?.groups ?? JAVAC_DIAGNOSTIC.exec(line)?.groups;
    if (hit !== undefined) {
      out.push({
        path: String(hit["path"]),
        line: Number(hit["line"]),
        message: String(hit["message"]).slice(0, messageMax),
      });
    }
  }
  return out;
}

/** PHP 的两种形状：`in <file> on line <n>` 与 `in <file>:<n>`（致命错误是后者）。 */
function parsePhp(text: string, options: ParseOptions = {}): readonly GateDiagnostic[] {
  const messageMax = options.messageMax ?? DEFAULT_MESSAGE_MAX;
  const limit = options.limit ?? DEFAULT_LIMIT;
  const out: GateDiagnostic[] = [];
  for (const raw of text.split("\n")) {
    if (out.length >= limit) {
      break;
    }
    const line = raw.trim();
    // 单遍按原始行序尝试两种形状：先收完所有 on-line 再收 at-line 会打乱顺序，
    // 有 limit 时可能漏掉更早出现的根因。
    const hit =
      PHP_DIAGNOSTIC_ON_LINE.exec(line)?.groups ?? PHP_DIAGNOSTIC_AT_LINE.exec(line)?.groups;
    if (hit !== undefined) {
      out.push({
        path: String(hit["path"]),
        line: Number(hit["line"]),
        message: String(hit["message"]).slice(0, messageMax),
      });
    }
  }
  return out;
}

type Parser = (text: string, options: ParseOptions) => readonly GateDiagnostic[];

/** 按命令首词选解析器；`cmd.exe /c` 的 wrapper 从后续实参里找真实工具。
 *  未登记的命令返回空表（解析只影响注解，不影响门禁结论）。 */
const PARSERS: ReadonlyMap<string, Parser> = new Map<string, Parser>([
  ["tsc", parseTsDiagnostics],
  ["go", (text, options) => collectDiagnostics(text, GO_DIAGNOSTIC, options)],
  ["cargo", parseRust],
  ["ruff", (text, options) => collectDiagnostics(text, RUFF_DIAGNOSTIC, options)],
  ["rubocop", (text, options) => collectDiagnostics(text, RUBOCOP_DIAGNOSTIC, options)],
  ["mvn", parseJava],
  ["./mvnw", parseJava],
  ["mvnw.cmd", parseJava],
  ["gradle", parseJava],
  ["./gradlew", parseJava],
  ["gradlew.bat", parseJava],
  ["dotnet", (text, options) => collectDiagnostics(text, DOTNET_DIAGNOSTIC, options)],
  ["cmake", (text, options) => collectDiagnostics(text, CPP_DIAGNOSTIC, options)],
  ["ctest", (text, options) => collectDiagnostics(text, CPP_DIAGNOSTIC, options)],
  ["make", (text, options) => collectDiagnostics(text, CPP_DIAGNOSTIC, options)],
  ["phpunit", parsePhp],
  ["vendor/bin/phpunit", parsePhp],
  ["composer", parsePhp],
]);

/**
 * 按门禁命令解析输出里的行列诊断。
 *
 * Windows wrapper 经 `cmd.exe /c` 入口执行，真实工具名在第三段；只认首词会让这类门禁
 * 全部丢掉诊断注解。
 *
 * @param command 门禁命令
 * @param text 合并后的输出
 * @param options 尾部上限与单条消息长度
 */
export function diagnosticsFor(
  command: readonly string[],
  text: string,
  options: ParseOptions = {},
): readonly GateDiagnostic[] {
  const direct = PARSERS.get(command[0] ?? "");
  if (direct !== undefined) {
    return direct(text, options);
  }
  if (command[0] !== "cmd.exe") {
    return [];
  }
  for (const part of command.slice(1)) {
    const parser = PARSERS.get(part);
    if (parser !== undefined) {
      return parser(text, options);
    }
  }
  return [];
}

/** 从起点向上找第一个带 `.git` 的目录；找不到就返回起点。 */
export function repositoryRootOf(start: string): string {
  let current = start;
  for (;;) {
    if (existsSync(path.join(current, ".git"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return start;
    }
    current = parent;
  }
}

/**
 * 诊断路径从「门禁根相对」换算成「仓库根相对」（用 `/` 分隔）。
 *
 * 门禁根可能是 monorepo 子包；直接拿工具输出的路径当 diff 路径会画到不存在的文件上。
 * 换算不出仓内相对路径时保留原样——宁可不注解，也不给出一个错的路径。仓外路径只作为
 * 展示值保留；调用方若要打开文件或生成可点击定位，必须在消费边界重新验证路径归属。
 */
export function repoRelativeDiagnostics(
  root: string,
  command: readonly string[],
  text: string,
  messageMax: number,
): readonly GateDiagnostic[] {
  const repoRoot = repositoryRootOf(root);
  return diagnosticsFor(command, text, { messageMax }).map((diagnostic) => {
    const absolute = path.isAbsolute(diagnostic.path)
      ? diagnostic.path
      : path.resolve(root, diagnostic.path);
    const relative = path.relative(repoRoot, absolute);
    const insideRepo = relative !== "" && isPathInside(repoRoot, absolute, path);
    return {
      path: insideRepo ? relative.split(path.sep).join("/") : diagnostic.path,
      line: diagnostic.line,
      message: diagnostic.message,
    };
  });
}
