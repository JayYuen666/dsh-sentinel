// lib/core/wiring.ts —— 把「读数面」接上宿主：取证门的写侧（`factDeny`）、需确认档、
// A 面附加，以及它们全都依赖的几条会话状态通路。
//
// 为什么单列而不住在 `host.ts`：那一个文件要守住"只做接线、一眼看完"的可读性，而这里的每一段
// 都是**一次形状判断**（宿主给了哪几位、给的是哪种协议、拿不到时降级到哪条路），与本包判定链
// 没有关系。把它们摊在 `host.ts` 里，接线表就会被淹没在适配代码里。

import os from "node:os";

import type { SentinelSettings } from "../settings-schema.ts";
import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import { settingsOf, strArray } from "../settings-read.ts";
import {
  type FactDenyInput,
  type GuardAssessment,
  type GuardDeps,
  type ToolPresent,
  createGuard,
  createGuardAssessor,
  effectiveCwdOf,
} from "../guard/guard.ts";
import {
  type LedgerReader,
  type SessionLogFace,
  clearDerivedLedgers,
  dropSessionLedgers,
} from "../guard/evidence.ts";
import { asLedger } from "../guard/tool-ledger.ts";
import { type ProjectionsRegistry, mountLedgerReader } from "../guard/projection-reader.ts";
import { rememberObservedPath, resolveTarget, resolvedFormsOf } from "../guard/target-paths.ts";
import { decideFactGate } from "../guard/fact-gate.ts";
import { renderDenyMessage } from "../guard/gaps.ts";
import type { WriteTarget } from "../guard/write-targets.ts";
import { readSecretDecisionOf } from "../guard/read-gate.ts";
import { isReadOnlyToolCall, readToolTargetsOf } from "../guard/edit-targets.ts";
import { shellFaceOf, sandboxAppliesTo } from "../guard/shell-face.ts";
import {
  type DispositionFactory,
  type EffectiveDisposition,
  effectiveDispositionFactory,
} from "../guard/effective-disposition.ts";
import { bashVerdictOf } from "../guard/danger-rules.ts";
import type { BashHit } from "../guard/danger-rules.ts";
import { askRequestFromHit } from "../guard/confirm.ts";
import type { AskDeduper, AskRequest } from "../guard/confirm.ts";
import { type ExecDecisionMemo, effectiveMemoKeyOf } from "../guard/exec-memo.ts";
import {
  BLAST_COMMANDS,
  blastPreflightSkippedOf,
  measureBlastOf,
  withBlast,
} from "../guard/blast-radius.ts";
import { policyFactsOf } from "../guard/policy-facts.ts";
import { sandboxModeOf } from "../guard/sandbox-scope.ts";
import type { DangerGuardMessages } from "../guard/messages.ts";
import { factEvidenceOf, refPolicyOf } from "./evidence-wiring.ts";
import { zvecIndexedOf } from "./host-faces.ts";
import type { RefSearchPolicy } from "../guard/ref-search-policy.ts";
import type { EvidenceReadings } from "./evidence-wiring.ts";
import {
  dropPreflightScansForSession,
  preflightSignalOf,
  preflightRequestFactory,
  wirePreflightListeners,
} from "./postflight.ts";
import type { ConfirmOf, PreflightFsBox, PreflightRequestOf } from "./postflight.ts";
import type { FileSystem, FsTarget } from "@deepseek-ai/dsh-fs";
import type { PreToolDecision, ToolGuard } from "@deepseek-ai/dsh-tools";

/** 接线要的宿主面：每一位都可选——缺服务在真实宿主里是常态（见 `SentinelHostContext`）。 */
export interface WiringHost {
  readonly tools?: unknown;
  readonly settings?: unknown;
  /** 可选服务的注入口（官方 `ctx.inject`）。`fs` 这类"缺席是常态"的服务只能这样取：
   *  直接读 `ctx.fs` 会被官方 reflect 的访问闸拒（`cannot get property "fs" without inject`），
   *  而写进条目级 inject 名单又会让缺后端变成装载失败。回调收到的子上下文就是本类型。 */
  readonly inject?: (deps: readonly string[], callback: (child: WiringHost) => unknown) => unknown;
  /** 已经解析到的 fs 面：要么由调用方直接交进来（测试 / 已注入的子上下文），要么为空。 */
  readonly fs?: FileSystem;
  readonly sessionProjections?: unknown;
  readonly get?: (name: string) => unknown;
  readonly effect?: (factory: () => () => void, label: string) => unknown;
  /** 事件订阅。监听器按 `(...args: never[]) => unknown` 收：**never 是"任何形参表都能赋值给它"**
   *  的唯一写法，所以瀑布事件的 `(exec, next)` 与会话销毁的 `(session)` 都能直接传进来，不必在
   *  每个接线点先断言一次（那等于把形状检查从接线点挪走）。收窄发生在监听器的体里
   *  （`sessionOf` / `isRecord`），那里有真正的形状证据。
   *  调用方交进来的必须是**已绑定宿主**的那一个（`host.ts` 直接透传 `ctx.on`）。 */
  readonly on?: (event: string, listener: (...args: never[]) => unknown) => unknown;
}

/** 两处装箱状态：`apply` 与 `attachGuard` 各持一半句柄，故由调用方建、这里只填。
 *
 *  `session/disposed` 时清记录读取接口，`fs/observed` 时补写真实路径；两者都是"晚到的后端也能被
 *  下一趟看见"的手法（与 `ctx.get` 的注入同一条纪律）。 */
export interface SessionScoped {
  /** 记录读取接口的发布位（`undefined` = 注册表缺席，证据不可判定）。 */
  readonly ledgerBox: { value: LedgerReader | undefined };
  /** 宿主 fs 面（预检扫引用面用；`undefined` = 没有后端，A 面整趟不装配）。 */
  readonly fsBox: PreflightFsBox;
}

/** 把 `ctx.sessionProjections` 收成注册表形状；形状不符按缺席处理。 */
function registryOf(raw: unknown): ProjectionsRegistry | undefined {
  if (!isRecord(raw)) {
    return undefined as ProjectionsRegistry | undefined;
  }
  const { register } = raw;
  if (typeof register !== "function") {
    return undefined as ProjectionsRegistry | undefined;
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- type-escape: 宿主交来的服务面是 `unknown`，方法已在上面的守卫里探过「是函数」；TS 不能由「成员存在」推出整个接口，只能把探过的这一个标成目标类型
  return raw as unknown as ProjectionsRegistry;
}

/** 投影读取接口交回的值收窄成本包的记录形（形状不符按"没有可信记录"处理）。 */
function asLedgerOf(raw: unknown): ReturnType<LedgerReader> {
  return asLedger(raw);
}

/**
 * 挂会话投影记录（取证门读 `tool/call`、`tool/result` 两条流的那一口）。
 *
 * 发布时机与卸载顺序都由 `mountLedgerReader` 持有（那是它的整个存在理由）。这里只把
 * 「注册」变成一个可等待的动作交回去：宿主把插件回调的返回值当作子 fiber 的 setup 屏障，
 * 直接 `void` 掉等于让注册在后台跑完，而判定可能先一步读到空记录。
 */
async function wireLedger(host: WiringHost, ledgerBox: SessionScoped["ledgerBox"]): Promise<void> {
  const mount = async (registryRaw: unknown, effectOf: WiringHost["effect"]): Promise<void> => {
    const registry = registryOf(registryRaw);
    if (registry === undefined || typeof effectOf !== "function") {
      return;
    }
    await mountLedgerReader(registry, {
      publish: (reader) => {
        ledgerBox.value =
          reader === undefined ? undefined : (session) => asLedgerOf(reader(session));
      },
      effect: (factory) => effectOf(factory, "sentinel: tool-ledger reader"),
    });
  };
  if (typeof host.inject === "function") {
    // 官方 `ctx.inject` 返回可等待的 fork：等它能保证注册赶在第一条工具判定之前完成。
    await host.inject(["sessionProjections"], (child) =>
      mount(child.sessionProjections, child.effect),
    );
    return;
  }
  await mount(host.sessionProjections, host.effect);
}

/** 会话读数的那一个窄接口：`id` 与 `header.cwd` 是本包用到的全部。 */
function sessionOf(raw: unknown): SessionLogFace | undefined {
  return isRecord(raw) ? raw : undefined;
}

/** 事实门判定要的宿主读数（设置实时获取、文案实时获取、记录读取接口实时获取）。 */
export interface FactDenyDeps {
  readonly get: ((name: string) => unknown) | undefined;
  readonly messages: () => DangerGuardMessages;
  readonly present: ToolPresent;
  readonly ledgerOf: () => LedgerReader | undefined;
}

/** 单个目标的三档结论：拒绝文案、放行（`undefined`）、或证据不可判定。 */
type TargetVerdict =
  | { readonly kind: "deny"; readonly text: string }
  | { readonly kind: "indeterminate" };

/** 单个目标的判定：实时计算档位与缺项，再交给纯函数表落成三档结论。 */
function denyForTargetOf(
  readings: EvidenceReadings,
  policy: RefSearchPolicy,
  input: FactDenyInput,
  target: WriteTarget,
): TargetVerdict | undefined {
  const targetN = resolveTarget(target.path, readings.cwd);
  const { input: evidence } = factEvidenceOf(readings, {
    name: input.name,
    args: input.args,
    target: targetN,
    session: sessionOf(input.session),
    creatableOverride: target.creatable,
    refPolicy: policy,
  });
  const decision = decideFactGate(input.name, targetN, evidence);
  let result: TargetVerdict | undefined;
  if (decision.kind === "deny") {
    result = { kind: "deny", text: renderDenyMessage(decision.denial, readings.messages) };
  } else if (decision.kind === "indeterminate") {
    result = { kind: "indeterminate" };
  }
  return result;
}

/**
 * 事实门的拒绝面：写类调用命中「引用面 / 层触达」缺项时给一条拒绝文案。
 *
 * 只回**文案**，不回决定——调用点在 `guard.ts` 的写闸里，那里负责把它落成官方 `ToolGuardDenial`。
 * 不可判定（会话日志拿不到）在这里放行并返回 `undefined`：没有证据面就无从证明"没做过"，
 * 按拒绝处理会让模型补完也仍被拒。这一支的出口在 `decideFactGate`。
 *
 * 这里**没有**总开关：写侧事实门是判据本体，要它不出力只能把条目从 profile 里摘掉。
 *
 * 多目标（`apply_patch`）任一判拒即整体拒绝，首个拒绝的那条就是交回模型的理由；全部通过时
 * 不逐个上报——一次补丁只算一次"遵守了规则"。
 */
export function factDenyFactory(
  deps: FactDenyDeps,
  preview = false,
): (input: FactDenyInput) => string | undefined {
  return (input) => {
    const cfg = settingsOf(deps.get);
    const messages = deps.messages();
    const zvecIndexed = zvecIndexedOf(input.cwd);
    const present: ToolPresent = (name) => deps.present(name, input.toolScope);
    const readings: EvidenceReadings = {
      cfg,
      messages,
      cwd: input.cwd,
      ledger: deps.ledgerOf(),
      present,
      zvecIndexed,
    };
    const policy = refPolicyOf(present, zvecIndexed);
    let indeterminate = false;
    for (const target of input.targets) {
      const verdict = denyForTargetOf(readings, policy, input, target);
      if (verdict?.kind === "deny") {
        return verdict.text;
      }
      if (verdict?.kind === "indeterminate") {
        indeterminate = true;
      }
    }
    if (indeterminate && !preview) {
      // 放行是刻意的：没有会话日志就无从证明"没做过"，拒绝会让模型补完也仍被拒。
      // 但这是一次可观测的降级，必须留下痕迹，不能悄悄走 allow 分支。
      console.warn("[sentinel] fact gate could not verify evidence; the edit is allowed");
    }
    return undefined as string | undefined;
  };
}

/** 需确认档要的三个实时获取函数（设置、文案、服务读法）。 */
export interface ConfirmDeps {
  readonly get?: ((name: string) => unknown) | undefined;
  readonly config: () => SentinelSettings;
  readonly messages: () => DangerGuardMessages;
  /** 本机形解析：读取面与写面用同一个注入，软链指向凭据时两侧结论一致。 */
  readonly realpath?: GuardDeps["realpath"];
  /** 有效处置（沙箱覆盖）与守卫同一套路径事实；缺省按原样/临时目录取。 */
  readonly canonicalize?: GuardDeps["canonicalize"];
  readonly tempDir?: GuardDeps["tempDir"];
  /** 预判不量爆炸半径：那一步会起只读子进程，不属于预判的职责。 */
  readonly preview?: boolean;
  /** 与守卫共用的一次执行判定缓冲（同一次工具调用的 pre-execute 与 guard 拿到同一个 exec）。 */
  readonly memo?: ExecDecisionMemo;
}

/** 会话 id 只从运行期对象上取；形状不符就当作拿不到，不让一次畸形载荷把判定整条打断。 */
function sessionIdOfAgent(agent: unknown): string | undefined {
  let result: string | undefined;
  if (isRecord(agent)) {
    const { session } = agent;
    if (isRecord(session)) {
      const { id } = session;
      result = typeof id === "string" ? id : undefined;
    }
  }
  return result;
}

/** 读取面密钥闸的判定（把四档表的结果翻成官方预执行决定）。 */
function readGateDecisionOf(input: {
  readonly cfg: SentinelSettings;
  readonly messages: DangerGuardMessages;
  readonly facts: ReturnType<typeof policyFactsOf>;
  readonly cwd: string | undefined;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly realpath: GuardDeps["realpath"] | undefined;
  readonly sessionId: string | undefined;
}): PreToolDecision | undefined {
  const { cfg, messages, facts, cwd, name, args, realpath, sessionId } = input;
  if (!isReadOnlyToolCall(args)) {
    return undefined as PreToolDecision | undefined;
  }
  const targets = readToolTargetsOf(name, args);
  if (targets.length === 0) {
    return undefined as PreToolDecision | undefined;
  }
  const patterns = strArray(cfg.guardExtraSecretPatterns, "guardExtraSecretPatterns");
  const localRealpath = realpath ?? ((): undefined => undefined);
  const decision = readSecretDecisionOf(targets, facts, messages, {
    ...(patterns === undefined ? {} : { extraSecretPatterns: patterns }),
    ...(cwd === undefined ? {} : { cwd }),
    resolvedPaths: resolvedFormsOf(targets, cwd, localRealpath, sessionId ?? ""),
  });
  if (decision === undefined) {
    return undefined as PreToolDecision | undefined;
  }
  if (decision.verdict === "deny") {
    return { kind: "deny", reason: decision.reason };
  }
  // 官方 `PreToolDecision` 的 ask 分支只认 reason 与 displayReason；AskRequest 上的 key/command
  // 留给内部去重与爆炸半径测量，不进宿主决定对象。
  return {
    kind: "ask",
    reason: decision.ask.reason,
    displayReason: decision.ask.displayReason,
  };
}

/** 需确认档与守卫共用的有效处置（沙箱覆盖）：同一个工厂与同一套路径事实，避免两边结论分叉。 */
function confirmDispositionFactoryOf(deps: ConfirmDeps): DispositionFactory {
  return effectiveDispositionFactory({
    shellRaw: () => deps.get?.("shell"),
    policyRaw: () => deps.get?.("sandboxPolicy"),
    canonicalize: deps.canonicalize ?? ((value: string): string => value),
    tempDir: deps.tempDir ?? os.tmpdir(),
  });
}

type ParentToken = NonNullable<Parameters<typeof policyFactsOf>[0]["parent"]>;

function confirmFactsOf(
  deps: ConfirmDeps,
  exec: Parameters<ConfirmOf>[0],
  parent: ParentToken | undefined,
): ReturnType<typeof policyFactsOf> {
  return policyFactsOf({
    get: (serviceName) => deps.get?.(serviceName),
    session: exec.agent?.session,
    ...(parent === undefined ? {} : { parent }),
    sandboxCovers: false,
    sandboxMode: sandboxModeOf,
  });
}

interface AskDecisionOptions {
  readonly deps: ConfirmDeps;
  readonly exec: Parameters<ConfirmOf>[0];
  readonly messages: DangerGuardMessages;
  readonly ask: AskRequest;
  readonly cwd: string | undefined;
  readonly parent: ParentToken | undefined;
}

/** `ask` 档的量级测量与最终决定组装。 */
async function askDecisionOf(options: AskDecisionOptions): Promise<PreToolDecision> {
  const { deps, exec, messages, ask, cwd, parent } = options;
  const blastCommand = blastPreflightSkippedOf(ask.key, ask.command)
    ? undefined
    : BLAST_COMMANDS[ask.key];
  const blast =
    deps.preview === true || blastCommand === undefined
      ? undefined
      : await measureBlastOf({
          shellRaw: deps.get === undefined ? undefined : deps.get("shell"),
          policyRaw: deps.get === undefined ? undefined : deps.get("sandboxPolicy"),
          command: blastCommand,
          sourceCommand: ask.command,
          cwd,
          session: exec.agent?.session,
          ...(parent === undefined ? {} : { parent }),
          signal: preflightSignalOf(exec.signal),
        });
  const asked = withBlast(ask, blast, messages);
  return { kind: "ask", reason: asked.reason, displayReason: asked.displayReason };
}

/** 需确认档的体：读取面密钥闸先判，再过 shell 的四档表；`ask` 档再量一趟爆炸半径。 */
async function confirmDecisionOf(
  deps: ConfirmDeps,
  exec: Parameters<ConfirmOf>[0],
): Promise<PreToolDecision | undefined> {
  const cfg = deps.config();
  if (!cfg.guardEnabled) {
    return undefined as PreToolDecision | undefined;
  }
  const messages = deps.messages();
  if (!isRecord(exec.arguments)) {
    return { kind: "deny", reason: messages.unreadableArguments };
  }
  const args = exec.arguments;
  const parent = exec.parent?.token;
  const { memo } = deps;
  const facts =
    memo === undefined
      ? confirmFactsOf(deps, exec, parent)
      : memo.factsOf(exec, () => confirmFactsOf(deps, exec, parent));
  const cwd = effectiveCwdOf(deps.get === undefined ? {} : { get: deps.get }, exec.agent?.session);
  const readDecision = readGateDecisionOf({
    cfg,
    messages,
    facts,
    cwd,
    name: exec.name,
    args,
    realpath: deps.realpath,
    sessionId: sessionIdOfAgent(exec.agent),
  });
  if (readDecision !== undefined) {
    return readDecision;
  }
  const face = shellFaceOf(exec.name, args);
  const sandbox = exec.host === undefined && sandboxAppliesTo(exec.name, args, facts.mode);
  const effectiveKey = effectiveMemoKeyOf(cwd, sandbox);
  const buildEffective = (): EffectiveDisposition =>
    confirmDispositionFactoryOf(deps)(exec.agent?.session, cwd, facts, sandbox, parent);
  const effective =
    memo === undefined ? buildEffective() : memo.effectiveOf(exec, effectiveKey, buildEffective);
  const judge = (): BashHit | undefined =>
    bashVerdictOf(face.name, face.args, { severityOf: effective.dispositionOf });
  const hit = memo === undefined ? judge() : memo.bashHitOf(exec, effectiveKey, judge).hit;
  const ask = askRequestFromHit(hit, { severityOf: effective.dispositionOf }, facts, messages);
  if (ask === undefined) {
    return undefined as PreToolDecision | undefined;
  }
  return askDecisionOf({ deps, exec, messages, ask, cwd, parent });
}

/**
 * 读取面的密钥闸 + shell 的需确认档：`tools/pre-execute` 上的那一手。
 *
 * 只在**下游 allow** 之后补一位（见 `preflightOnPreExecute`）：下游已经 deny/cancel/ask 就原样
 * 交回，本层不抢别人做过的决定。返回值域是完整决定，因为读取面的"问不了的档"会直接落成 deny。
 */
export function confirmFactory(deps: ConfirmDeps): ConfirmOf {
  return (exec) => confirmDecisionOf(deps, exec);
}

/** 工具事件接线要的读数（设置、文案、在位探测三个实时获取 + 两处装箱）。 */
export interface WireToolsDeps extends ConfirmDeps {
  readonly present: ToolPresent;
  readonly ledgerBox: SessionScoped["ledgerBox"];
  readonly fsBox: PreflightFsBox;
}

/** 把两条工具事件接到宿主上（形状由 `postflight.ts` 持有，这里只绑 `ctx.on`）。 */
export function wireTools(host: WiringHost, deps: WireToolsDeps): void {
  const subscribe = host.on;
  if (typeof subscribe !== "function") {
    return;
  }
  const reqOf: PreflightRequestOf = preflightRequestFactory({
    ...(deps.get === undefined ? {} : { get: deps.get }),
    ledgerBox: deps.ledgerBox,
    messages: deps.messages,
    present: deps.present,
    fsBox: deps.fsBox,
    config: deps.config,
  });
  wirePreflightListeners(
    {
      on: (event, listener) => subscribe(event, listener),
      onPost: (event, listener) => subscribe(event, listener),
    },
    reqOf,
    confirmFactory(deps),
  );
}

/**
 * 宿主在工具执行完全收尾后发 `tools/result`，这一刻 `isError` 才是最终结果。
 * 只记成功/失败：post-execute 的 `block` 可以改写结果，途中没有稳定的拒绝来源字段。
 */
export function wireResultStats(host: WiringHost, noteResult: (isError: boolean) => void): void {
  host.on?.("tools/result", (_exec: unknown, resultRaw: unknown) => {
    if (!isRecord(resultRaw)) {
      return;
    }
    const { isError } = resultRaw;
    if (typeof isError === "boolean") {
      noteResult(isError);
    }
  });
}

/** 会话收场：按会话分键的表一起清（幂等，宿主重复 dispose 同一 id 也安全）。 */
function wireSessionCleanup(host: WiringHost, deduper: AskDeduper | undefined): void {
  const subscribe = host.on;
  if (typeof subscribe !== "function") {
    return;
  }
  subscribe("session/disposed", (sessionRaw: unknown) => {
    const id = isRecord(sessionRaw) ? sessionRaw["id"] : sessionRaw;
    if (typeof id === "string") {
      deduper?.drop(id);
      dropSessionLedgers(id);
      dropPreflightScansForSession(id);
    }
  });
}

/** `fs/observed`：后端每观察一个目标就报一次，这里把官方解析出的真实路径记进缓存。 */
function wireFsObserved(host: WiringHost, fsBox: PreflightFsBox): void {
  const attach = (child: WiringHost): void => {
    const { fs } = child;
    if (fs === undefined) {
      return;
    }
    child.on?.(
      "fs/observed",
      (target: FsTarget, _observation: unknown, actor: object | undefined) => {
        rememberObservedPath(fs, target, actor);
      },
    );
    fsBox.value = fs;
  };
  if (host.fs !== undefined) {
    attach(host);
    return;
  }
  host.inject?.(["fs"], attach);
}

/** 读数面接线要的三个实时获取函数（与工具事件同一份来源）。 */
export interface ReadFacesDeps {
  readonly config: () => SentinelSettings;
  readonly messages: () => DangerGuardMessages;
  readonly present: ToolPresent;
  /** 读取面密钥闸的本机形解析（与写侧同一个）。 */
  readonly realpath?: GuardDeps["realpath"];
  /** 需确认档的有效处置与守卫共用同一套路径事实。 */
  readonly canonicalize?: GuardDeps["canonicalize"];
  readonly tempDir?: GuardDeps["tempDir"];
  /** 与守卫共用的一次执行判定缓冲。 */
  readonly memo?: ExecDecisionMemo;
  /** 经验上报与守卫共用的一个去重表；缺席时守卫自建，会话收场也就少回收一份。 */
  readonly deduper?: AskDeduper;
}

/**
 * 一次完整的读数面接线：记录 → fs → 工具事件 → 会话收场 → 卸载清理。
 *
 * 两个装箱由调用方持有（`apply` 要把同一个 `ledgerBox` 交给 `attachGuard`：守卫的写侧事实门
 * 与预检的读侧必须读**同一份**记录，各自建一个就会出现"一边有证据、一边无证据"的分叉）。
 */
export async function wireReadFaces(
  host: WiringHost,
  scoped: SessionScoped,
  deps: ReadFacesDeps,
): Promise<void> {
  const { ledgerBox, fsBox } = scoped;
  await wireLedger(host, ledgerBox);
  wireFsObserved(host, fsBox);
  wireTools(host, {
    ...(host.get === undefined ? {} : { get: host.get }),
    ...deps,
    ledgerBox,
    fsBox,
  });
  wireSessionCleanup(host, deps.deduper);
  const { effect } = host;
  effect?.(
    () => (): void => {
      clearDerivedLedgers();
    },
    "sentinel: derived ledgers",
  );
}

/** 守卫谓词要的宿主面（几何解析三个由 `host.ts` 注入，其余实时获取）。 */
export interface GuardPredicateDeps extends FactDenyDeps {
  readonly canonicalize: GuardDeps["canonicalize"];
  readonly tempDir: GuardDeps["tempDir"];
  readonly realpath: GuardDeps["realpath"];
  readonly deduper?: AskDeduper;
  /** 与需确认档共用的一次执行判定缓冲。 */
  readonly memo?: ExecDecisionMemo;
}

function guardDepsOf(deps: GuardPredicateDeps, preview: boolean): GuardDeps {
  return {
    ...(deps.get === undefined ? {} : { get: deps.get }),
    config: () => settingsOf(deps.get),
    messages: deps.messages,
    canonicalize: deps.canonicalize,
    tempDir: deps.tempDir,
    realpath: deps.realpath,
    present: deps.present,
    ...(deps.deduper === undefined ? {} : { deduper: deps.deduper }),
    factDeny: factDenyFactory(deps, preview),
    confirmChannel: true,
    ...(deps.memo === undefined ? {} : { memo: deps.memo }),
    ...(preview ? { preview: true } : {}),
  };
}

/** 造守卫谓词（把写侧事实门灌进去）。 */
export function guardPredicateOf(deps: GuardPredicateDeps): ToolGuard {
  return createGuard(guardDepsOf(deps, false));
}

/** `sentinel_preview` 的三档结论。 */
export interface GuardPreview {
  readonly verdict: "allow" | "ask" | "deny";
  readonly reason?: string | undefined;
}

/**
 * 预判一次**假设的**工具调用：复用正常挂载的守卫（含写侧取证、密钥面）与
 * 需确认档（读取面密钥闸、shell 审批），但不记统计、不上报、不写任何记录。
 */
export async function previewDecisionOf(
  deps: GuardPredicateDeps,
  exec: Parameters<ConfirmOf>[0],
): Promise<GuardPreview> {
  const cfg = settingsOf(deps.get);
  const messages = deps.messages();
  if (!cfg.guardEnabled) {
    return { verdict: "allow" };
  }
  if (!isRecord(exec.arguments)) {
    return { verdict: "deny", reason: messages.unreadableArguments };
  }
  const guard: GuardAssessment = createGuardAssessor(guardDepsOf(deps, true))(exec);
  if (guard.denial !== undefined) {
    return { verdict: "deny", reason: guard.denial.reason };
  }
  const confirm = await confirmDecisionOf(
    {
      get: deps.get,
      config: () => cfg,
      messages: deps.messages,
      realpath: deps.realpath,
      canonicalize: deps.canonicalize,
      tempDir: deps.tempDir,
      ...(deps.memo === undefined ? {} : { memo: deps.memo }),
      preview: true,
    },
    exec,
  );
  if (confirm?.kind === "deny") {
    return { verdict: "deny", reason: confirm.reason };
  }
  if (confirm?.kind === "ask") {
    return { verdict: "ask", reason: confirm.reason };
  }
  return { verdict: guard.verdict };
}
