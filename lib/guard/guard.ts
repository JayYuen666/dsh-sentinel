// lib/guard/guard.ts —— 守卫的**单参同步谓词**：`ctx.tools.guard` 交进来的那一次调用，
// 从"危险命令/网络/进程"到"密钥路径写入"逐层判完，回一串拒绝理由或 `undefined`。
//
// 为什么是单参同步：官方契约 `ToolGuard = (execution: Readonly<ToolExecution>) => string |
// ToolGuardDenial | undefined`（`@deepseek-ai/dsh-tools` 的 `guard(guard: ToolGuard)` 那一支）。
// 形状必须与它逐字同构——**没有 `next`**，也没有异步：guard 在工具派发之前跑，宿主不接受
// "稍后再说"。
//
// 判定顺序（前一层没命中才轮到后一层）：
//   总开关 → 读时记录（无条件）→ 档位事实 → 一次处置工厂 → shell 面归一 → bash 闸
//   → 命中则按档位处置，否则写闸（apply_patch 不透明 → 密钥 → 事实门）。
// 一处刻意的差别：**设置值与文案表都不在本模块读**。它们是 `deps` 的两个函数，由宿主在
// 每次调用时实时获取——设置卡改完下一次工具调用就生效，语言切换同理。本模块因此一行不认识
// `ctx.settings`，也就能在不装宿主的情况下整条跑单元测试。

import type { ToolExecution, ToolGuardDenial } from "@deepseek-ai/dsh-tools";
import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import type { SentinelSettings } from "../settings-schema.ts";
import { strArray } from "../settings-read.ts";
import { AskDeduper } from "./confirm.ts";
import { bashVerdictOf, editDanger } from "./danger-rules.ts";
import type { BashDangerOptions, BashHit } from "./danger-rules.ts";
import type { SessionLogFace } from "./evidence.ts";
import { declaredTargets } from "./edit-targets.ts";
import type { DispositionFactory, EffectiveDisposition } from "./effective-disposition.ts";
import { effectiveDispositionFactory } from "./effective-disposition.ts";
import { type ExecDecisionMemo, effectiveMemoKeyOf } from "./exec-memo.ts";
import { isJudged, noteAllowedHit, noteAskSkipped, noteRuleHit } from "./judge-stats.ts";
import type { JudgeCost } from "./judge-stats.ts";
import { reportDeny, reportPass, sampleJudge } from "./lesson-report.ts";
import type { ReportContext } from "./lesson-report.ts";
import type { DangerGuardMessages } from "./messages.ts";
import type { PolicyFacts, RuleVerdict } from "./mode-policy.ts";
import { policyDenyFlags, policyDenyText } from "./policy-deny.ts";
import { policyFactsOf } from "./policy-facts.ts";
import { sandboxModeOf } from "./sandbox-scope.ts";
import type { Canonicalize, SandboxTempRoot } from "./sandbox-scope.ts";
import { reportRejectedSecretPatterns } from "./secret-pattern-report.ts";
import { sandboxAppliesTo, shellFaceOf } from "./shell-face.ts";
import type { ShellFace } from "./shell-face.ts";
import { resolvedFormsOf } from "./target-paths.ts";
import type { LocalRealpath } from "./target-paths.ts";
import type { Fix } from "./fix.ts";
import type { BashDenialKey, BashVerdict } from "./verdict-types.ts";
import { writeGateDecisionOf } from "./write-gate.ts";
import { writeTargetsOf } from "./write-targets.ts";
import type { WriteTarget } from "./write-targets.ts";

/** 成本样本的上报类别：每次判定一条，载荷只有面名/耗时/输入长度三个数值。 */
export const JUDGE_COST_CATEGORY = "judge-cost";

/** 危险 bash 的上报类别：deny /「需确认」/ 放行三条路共用，经验段按类别折成一张卡。 */
export const DANGEROUS_BASH_CATEGORY = "dangerous-bash";

/** 密钥/凭据路径的上报类别。 */
export const SECRET_PATH_CATEGORY = "secret-path";

/** 拒绝理由回给宿主时挂的 `info.name`。`info.code` 另写：bash 路径记命中的规则键，
 *  写闸路径统一记 `"write-gate"`，本模块初值 `"sentinel"`。 */
export const DENIAL_INFO_NAME = "SentinelDenial";

/** 官方 `ToolExecution` 的**读取投影**。
 *
 *  `name` / `arguments` / `host` 三位**由官方交出**（`Pick` 而非手抄）：手抄一份就是
 *  第二份契约，官方收窄参数面时这边静默变宽、官方放宽时这边反而把真调用判成别的形状。
 *  `agent` 不 `Pick`：官方 `Agent.session` 是真 `Session` 类（带私有字段，TS 按**名义**
 *  比较），跨进程边界送来的会话只能运行时判，所以这一位改收 `SessionLogFace` 的结构投影。 */
export type GuardExecution = Pick<ToolExecution, "name" | "arguments" | "host" | "parent"> & {
  readonly agent?: { readonly session?: SessionLogFace };
};

/**
 * 「这条检索工具名在当前调用作用域注册着吗」的探测入口。
 * 第二参是本次工具执行的 Agent 或宿主接受的其他 ScopeKey；独立调用缺省为 `undefined`。
 */
export type ToolPresent = (name: string, scope?: unknown) => boolean;

/** 探测不了时的答复：一律算"在"。多点名一个名字只是让模型白烧一次调用，
 *  而少点名一个真存在的工具是把模型要走的门关上——两个错的方向不一样。 */
export const TOOLS_UNKNOWN: ToolPresent = () => true;

/** 一次拒绝回给宿主的东西：**就是**官方 `ToolGuardDenial`（`reason` + 可选 `info`）。
 *  另立一个同形的本地接口等于第二份契约：官方给 `info` 补字段时这边静默丢，官方把它收窄时
 *  这边照样编译过。 */
export type GuardDenial = ToolGuardDenial;

/** 事实门判定的入参（宿主侧的取证门灌入；本模块只负责把目标与上下文递过去）。 */
export interface FactDenyInput {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly targets: readonly WriteTarget[];
  readonly session: unknown;
  /** 本趟的**生效**会话目录（`effectiveCwdOf` 算出的那一个）。
   *
   *  传递而不是让接收侧重算：`rt.cwd` 已经把远端执行宿主（`exec.host.cwd`）算进去了，
   *  接收侧只拿到 `session` 时算的是本地会话目录——远端执行下两者不同，于是"归一目标用的
   *  目录"与"记录键形用的目录"会分叉，相对路径的目标记到另一个键上（静默漏判）。 */
  readonly cwd: string | undefined;
  /** 本次工具调用的注册作用域；写闸查询 Agent 可见工具时必须原样传给工具注册表。 */
  readonly toolScope?: unknown;
}

/** 一只守卫要的宿主面。全都可以在测试里手搓——这是本模块能被单测的前提。 */
export interface GuardDeps {
  /** 可选服务读法（`ctx.get` 投影：没提供的名字返回 `undefined`）。 */
  readonly get?: (name: string) => unknown;
  /** 当次设置值。**每次调用实时获取**：设置卡改完下一次工具调用即生效。 */
  readonly config: () => SentinelSettings;
  /** 当次语言的文案表。同上，每次实时获取。 */
  readonly messages: () => DangerGuardMessages;
  /** 沙箱口径的路径规范化（宿主注入：本模块不 import `node:fs`）。 */
  readonly canonicalize: Canonicalize;
  /** 临时区读法（字符串 = 宿主进程平台；对象形式供测试钉平台）。 */
  readonly tempDir: SandboxTempRoot;
  /** 本机 realpath 那一形（软链状态参与密钥判定；解析不出来交 `undefined`）。 */
  readonly realpath: LocalRealpath;
  /** 检索工具名的在位探测。 */
  readonly present?: ToolPresent;
  /** 同一会话里重复命中的去重表；缺席时本模块自建一个（测试与独立使用都不必显式传）。 */
  readonly deduper?: AskDeduper;
  /** 事实门判定（宿主侧取证门灌入；缺席 = 本趟不过事实门）。 */
  readonly factDeny?: (input: FactDenyInput) => string | undefined;
  /**
   * `ask` 档有谁接手。
   *
   * 官方把"要不要问用户"做成了另一个入口（`tools/pre-execute` 的瀑布事件），guard 这一支
   * 只回 allow / deny 两档结论。所以在**确认通道还没接线**的时候，一个 `ask` 若照旧返回
   * `undefined` 就等于让未经确认的危险动作直接执行——那是 fail-open。于是这一位缺席时
   * `ask` 升级成拒绝并附换档出路；接上 `tools/pre-execute` 之后置 `true`，guard 不管 ask，
   * 把它交给审批通道。
   */
  readonly confirmChannel?: boolean;
  /** 预判只求结论：不记统计、不写上报、不触发降级告警。 */
  readonly preview?: boolean;
  /** 与需确认档共用的一次执行判定缓冲；缺席时每次现算。 */
  readonly memo?: ExecDecisionMemo;
}

/** 一次 guard 调用的运行时输入：设置运行时值 + 文案表 + 会话 cwd。 */
interface GuardRuntime {
  readonly cfg: SentinelSettings;
  readonly messages: DangerGuardMessages;
  /** 会话**当前**工作目录（每趟算一次）。相对目标归一、密钥 realpath、事实门记录键形
   *  三处必须吃同一个值，否则 read 时记的基线与编辑时算的键会错开。 */
  readonly cwd: string | undefined;
  /** 执行世界（会话 id）——官方真实路径形按它分格，见 target-paths。 */
  readonly pathScope: string;
}

const nonEmptyStr = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/**
 * 会话**当前**工作目录。
 *
 * `SessionHeader.cwd` 自宿主 0.2.1-alpha.2 起只是**创建期**快照（官方注释 "Absolute working
 * directory the session was created in"），活目录搬到了 `ctx.workingDirectory` 服务。于是
 * "继续读 header.cwd"不是风格问题而是判据错位：会话 `cd` 之后相对目标会被归一到**旧**
 * 目录，`<当前目录>/.ssh/config` 这类密钥路径就判不到。
 *
 * 远端目标（`host.cwd`）独占判据：那台机器的 cwd 与本地读数无关，回退本地会把远端
 * 相对密钥路径按本地目录判——正好是这条守卫要避免的漏拦。
 *
 * @param deps    需要 `get`（读 `workingDirectory` 服务）。
 * @param session 会话投影（已由调用点从 `agent.session` 取出，仍是 unknown）。
 * @param target  远端执行目标（`exec.host`）。
 * @returns 绝对路径串，或 `undefined`（判据侧按"不知道 cwd"处理：相对目标不归一）。
 */
export function effectiveCwdOf(
  deps: { readonly get?: ((name: string) => unknown) | undefined },
  session: unknown,
  target?: { readonly cwd?: unknown },
): string | undefined {
  if (target !== undefined) {
    return nonEmptyStr(target.cwd);
  }
  const sessionFace = isRecord(session) ? session : undefined;
  const header = sessionFace?.["header"];
  const headerCwd = isRecord(header) ? nonEmptyStr(header["cwd"]) : undefined;
  if (sessionFace === undefined) {
    return headerCwd;
  }
  const service = deps.get?.("workingDirectory");
  const serviceGet = isRecord(service) ? service["get"] : undefined;
  if (typeof serviceGet !== "function") {
    return headerCwd;
  }
  try {
    return nonEmptyStr(Reflect.apply(serviceGet, service, [sessionFace])) ?? headerCwd;
  } catch {
    return headerCwd;
  }
}

/** 上报上下文（总线取值接口 + 会话 cwd + 会话 id）：判定链与上报共用同一份来源，
 *  于是"拦了这条"与"报的是哪个会话/目录"不可能对不上。
 *
 *  `sessionId` 写成键存在但值可为 `undefined`：`ReportContext` 那三个成员都是必选，而
 *  "没有会话"是常态（命令行工具、MCP 直调），不能为它把三处判定都套一层分支。 */
function reportContextOf(
  deps: GuardDeps,
  exec: GuardExecution,
  cwd: string | undefined,
): ReportContext {
  const sessionId = exec.agent?.session?.id;
  return {
    get: deps.get,
    cwd,
    sessionId: typeof sessionId === "string" ? sessionId : undefined,
    deduper: deps.deduper,
  };
}

/** bash/pwsh 的一次判定产出。 */
interface BashJudge {
  readonly denial: BashHit | undefined;
  readonly cost: JudgeCost;
}

/**
 * bash 闸：方言由**工具身份**给（`bashVerdictOf` 内部按名字取），处置由档位表逐命中求值
 * （`severityOf` 让扫描层按**实际处置**排序，而不是按静态等级）。
 */
function judgeBashOf(
  face: ShellFace,
  severityOf: (verdict: BashVerdict) => RuleVerdict,
  memo?: { readonly exec: object; readonly key: string; readonly store: ExecDecisionMemo },
): BashJudge {
  const opts: BashDangerOptions = { severityOf };
  if (memo !== undefined) {
    const judged = memo.store.bashHitOf(memo.exec, memo.key, () =>
      bashVerdictOf(face.name, face.args, opts),
    );
    const { hit } = judged;
    const cost: JudgeCost = {
      face: "bash",
      ms: hit === undefined ? 0 : judged.ms,
      length: hit === undefined ? 0 : hit.command.length,
      judged: hit !== undefined,
    };
    return { denial: hit, cost };
  }
  const cost: JudgeCost = { face: "bash", ms: 0, length: 0, judged: false };
  const startedAt = performance.now();
  const hit = bashVerdictOf(face.name, face.args, opts);
  if (hit === undefined) {
    return { denial: undefined, cost };
  }
  cost.ms = performance.now() - startedAt;
  cost.length = hit.command.length;
  cost.judged = true;
  return { denial: hit, cost };
}

/** 密钥闸的一次判定产出。 */
interface SecretJudge {
  readonly reason: string | undefined;
  readonly cost: JudgeCost;
}

/**
 * 密钥闸：写类调用逐目标过词法面与宿主给的解析形。命中时带上**解析形**——软链指向的
 * 凭据面也算命中。纯读取形态在 `writeGateDecisionOf` 入口已经放行，不进入这里。
 */
function judgeSecretOf(
  deps: GuardDeps,
  exec: GuardExecution,
  rt: GuardRuntime,
  name: string,
  args: Record<string, unknown>,
): SecretJudge {
  const idle: JudgeCost = { face: "secret", ms: 0, length: 0, judged: false };
  const patterns = strArray(rt.cfg.guardExtraSecretPatterns, "guardExtraSecretPatterns");
  if (patterns !== undefined && deps.preview !== true) {
    reportRejectedSecretPatterns(patterns);
  }
  const targets = declaredTargets(args);
  if (targets.length === 0) {
    return { reason: undefined, cost: idle };
  }
  const opts = {
    ...(patterns === undefined ? {} : { extraSecretPatterns: patterns }),
    ...(rt.cwd === undefined ? {} : { cwd: rt.cwd }),
    resolvedPaths: resolvedFormsOf(targets, rt.cwd, deps.realpath, rt.pathScope),
  };
  const startedAt = performance.now();
  const denial = editDanger(args, opts);
  const cost: JudgeCost = {
    face: "secret",
    ms: performance.now() - startedAt,
    length: targets.join("|").length,
    judged: true,
  };
  if (denial === undefined) {
    return { reason: undefined, cost };
  }
  const reason: string = rt.messages[denial.key];
  const forms = opts.resolvedPaths[denial.target] ?? [];
  if (deps.preview !== true) {
    reportDeny(reportContextOf(deps, exec, rt.cwd), {
      category: SECRET_PATH_CATEGORY,
      signature: denial.target,
      detail: reason,
      evidence: {
        tool: name,
        judgeMs: Math.round(cost.ms),
        ...(forms.length === 0 ? {} : { resolvedPaths: forms }),
      },
    });
  }
  return { reason, cost };
}

/**
 * 拒绝路径的公共结束：记统计 → 求两位判别 → 出文案 → 上报。
 *
 * 抽成一处是因为「同一个命中在 guard 与确认通道得到不同结论」是本包最不该有的那种漂：
 * 两处各写一遍 `decideRule` 加 `noteRuleHit`，任何一侧改了另一侧不会响。
 */
function denyFromPolicy(input: {
  readonly deps: GuardDeps;
  readonly exec: GuardExecution;
  readonly name: string;
  readonly key: BashDenialKey;
  readonly verdict: RuleVerdict;
  readonly command: string;
  readonly fix: Fix | undefined;
  readonly facts: PolicyFacts;
  readonly messages: DangerGuardMessages;
  readonly cost: JudgeCost;
  readonly cwd: string | undefined;
}): string {
  const { deps, exec, name, key, verdict, command, fix, facts, messages, cost, cwd } = input;
  const flags = policyDenyFlags(facts, key, verdict);
  const deny = policyDenyText({ key, fix, facts, messages });
  if (deps.preview !== true) {
    noteRuleHit(key, "deny");
    reportDeny(reportContextOf(deps, exec, cwd), {
      category: DANGEROUS_BASH_CATEGORY,
      signature: command,
      detail: deny,
      evidence: {
        tool: name,
        needsUserConfirmation: flags.policyDenied,
        verdict: flags.verdict,
        mode: facts.mode,
        judgeMs: Math.round(cost.ms),
        judgeLength: cost.length,
      },
    });
  }
  return deny;
}

/** bash 闸命中之后的处置结论：要么出一段拒绝文案，要么无事发生。 */
interface BashSettlement {
  readonly deny: string | undefined;
  readonly denyCode: string;
  readonly verdict: RuleVerdict;
}

/**
 * bash 闸命中后的三档处置。
 *
 * `deny` 与「本该问但确认通道缺席」都处理为拒绝（fail-closed）；`allow` 只记一笔样本，
 * 而 `rmrf` 在沙箱管得住时连样本也不记——那一格的文件效应本来就归沙箱。
 */
function settleBashHit(input: {
  readonly deps: GuardDeps;
  readonly exec: GuardExecution;
  readonly name: string;
  readonly hit: BashHit;
  readonly effective: EffectiveDisposition;
  readonly facts: PolicyFacts;
  readonly messages: DangerGuardMessages;
  readonly cost: JudgeCost;
  readonly cwd: string | undefined;
}): BashSettlement {
  const { deps, exec, name, hit, effective, facts, messages, cost, cwd } = input;
  const { key } = hit.verdict;
  const fix: Fix | undefined = hit.verdict.fix;
  const outcome = effective.verdictOf(key, fix);
  if (outcome.verdict === "allow") {
    if (deps.preview !== true && !(key === "rmrf" && outcome.facts.sandboxCovers)) {
      noteAllowedHit(key, facts.mode);
      reportPass(reportContextOf(deps, exec, cwd), DANGEROUS_BASH_CATEGORY, hit.command, cost);
    }
    return { deny: undefined, denyCode: key, verdict: "allow" };
  }
  if (outcome.verdict === "ask" && deps.confirmChannel === true) {
    if (deps.preview !== true) {
      noteAskSkipped(key);
    }
    return { deny: undefined, denyCode: key, verdict: "ask" };
  }
  return {
    deny: denyFromPolicy({
      deps,
      exec,
      name,
      key,
      verdict: outcome.verdict,
      command: hit.command,
      fix,
      facts: outcome.facts,
      messages,
      cost,
      cwd,
    }),
    denyCode: key,
    verdict: outcome.verdict,
  };
}

/** 写闸那一路的入参。
 *  拼成对象是因为七位平铺的形参已经越过本仓 `max-params`，而"少传一位"在这里不是编译错
 *  ——`args` 与 `session` 同为 `unknown` 系，漏传只会让判定静默降级。 */
interface WriteGateInput {
  readonly deps: GuardDeps;
  readonly exec: GuardExecution;
  readonly rt: GuardRuntime;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly session: unknown;
  readonly sample: (cost: JudgeCost) => void;
}

/** 写闸那一路：apply_patch 不透明 → 密钥 → 事实门，命中才回文案。 */
function writeGateOf(input: WriteGateInput): string | undefined {
  const { deps, exec, rt, name, args, session, sample } = input;
  const decision = writeGateDecisionOf(
    {
      scan: writeTargetsOf,
      secret: (tool, toolArgs) => judgeSecretOf(deps, exec, rt, tool, toolArgs),
      fact: (tool, toolArgs, targets) =>
        deps.factDeny?.({
          name: tool,
          args: toolArgs,
          targets,
          session,
          cwd: rt.cwd,
          toolScope: exec.agent,
        }),
      opaquePatch: rt.messages.applyPatchOpaque,
      opaqueWrite: rt.messages.writeTargetsOpaque,
    },
    name,
    args,
  );
  const { secretCost, deny } = decision;
  if (secretCost !== undefined && isJudged(secretCost)) {
    sample(secretCost);
  }
  return deny;
}

/** 一段拒绝文案 → 官方 `ToolGuardDenial`；文案缺席就是没命中。 */
function denialOf(reason: string | undefined, code: string): ToolGuardDenial | undefined {
  return reason === undefined ? undefined : { reason, info: { name: DENIAL_INFO_NAME, code } };
}

/** 「这一趟没拦」的那一个返回值。
 *  写成具名常量而不是直接 `return undefined`：`consistent-return` 会把字面 `undefined`
 *  读成"本函数没有返回值"，于是后面真正返回判定结果的那几支统统判为失败。 */
const NO_DENIAL: ToolGuardDenial | undefined = undefined;

/**
 * 造一只守卫。
 *
 * @param deps 宿主面（服务读法、设置与文案的实时获取函数、路径解析注入）。
 * @returns 官方 `ToolGuard` 形状的单参同步谓词。
 */
export interface GuardAssessment {
  readonly verdict: RuleVerdict;
  readonly denial: ToolGuardDenial | undefined;
}

/**
 * 造一只**可预览**的守卫：同一份判定链同时交回三档结论与宿主拒绝形态。
 * 预判入口用这个；正常挂载由 {@link createGuard} 只取 `denial`。
 */
export function createGuardAssessor(input: GuardDeps): (exec: GuardExecution) => GuardAssessment {
  const deps: GuardDeps = {
    ...input,
    deduper: input.deduper ?? new AskDeduper(),
  };
  const dispositionFactory: DispositionFactory = effectiveDispositionFactory({
    shellRaw: () => deps.get?.("shell"),
    policyRaw: () => deps.get?.("sandboxPolicy"),
    canonicalize: deps.canonicalize,
    tempDir: deps.tempDir,
  });

  return (exec: GuardExecution): GuardAssessment => {
    const session = exec.agent?.session;
    const parent = exec.parent?.token;
    const rt: GuardRuntime = {
      cfg: deps.config(),
      messages: deps.messages(),
      cwd: effectiveCwdOf(deps, session, exec.host),
      pathScope: typeof session?.id === "string" ? session.id : "",
    };
    const { cfg, messages } = rt;
    if (!cfg.guardEnabled) {
      return { verdict: "allow", denial: NO_DENIAL };
    }
    const { name } = exec;
    const args = isRecord(exec.arguments) ? exec.arguments : {};
    const reportContext = (): ReportContext => reportContextOf(deps, exec, rt.cwd);
    const sample = (cost: JudgeCost): void => {
      if (deps.preview !== true) {
        sampleJudge(reportContext, cost, cfg.guardJudgeStats, JUDGE_COST_CATEGORY);
      }
    };

    const { memo } = deps;
    const buildFacts = (): PolicyFacts =>
      policyFactsOf({
        get: (serviceName) => deps.get?.(serviceName),
        session,
        ...(parent === undefined ? {} : { parent }),
        sandboxCovers: false,
        sandboxMode: sandboxModeOf,
      });
    const facts = memo === undefined ? buildFacts() : memo.factsOf(exec, buildFacts);
    const sandbox = exec.host === undefined && sandboxAppliesTo(name, args, facts.mode);
    const effectiveKey = effectiveMemoKeyOf(rt.cwd, sandbox);
    const buildEffective = (): EffectiveDisposition =>
      dispositionFactory(session, rt.cwd, facts, sandbox, parent);
    const effective =
      memo === undefined ? buildEffective() : memo.effectiveOf(exec, effectiveKey, buildEffective);
    const judge = judgeBashOf(
      shellFaceOf(name, args),
      effective.dispositionOf,
      memo === undefined ? undefined : { exec, key: effectiveKey, store: memo },
    );
    sample(judge.cost);

    const hit = judge.denial;
    let denial: ToolGuardDenial | undefined;
    let verdict: RuleVerdict;
    if (hit === undefined) {
      const reason = writeGateOf({ deps, exec, rt, name, args, session, sample });
      denial = denialOf(reason, "write-gate");
      verdict = denial === undefined ? "allow" : "deny";
    } else {
      const settled = settleBashHit({
        deps,
        exec,
        name,
        hit,
        effective,
        facts,
        messages,
        cost: judge.cost,
        cwd: rt.cwd,
      });
      denial = denialOf(settled.deny, settled.denyCode);
      verdict = denial === undefined ? settled.verdict : "deny";
    }
    return { verdict, denial };
  };
}

/** 正常挂载的守卫谓词：只保留官方 `ToolGuard` 要的拒绝形态。 */
export function createGuard(
  input: GuardDeps,
): (exec: GuardExecution) => ToolGuardDenial | undefined {
  const assess = createGuardAssessor(input);
  return (exec: GuardExecution): ToolGuardDenial | undefined => assess(exec).denial;
}
