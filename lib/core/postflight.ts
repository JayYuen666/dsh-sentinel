// lib/core/postflight.ts —— 取证门的**A 面**（读后取证）：官方的两条工具瀑布上各挂一手。
//
// 两条监听器各管一件事，方向刚好相反：
//  - `tools/pre-execute`（**需确认档**）：下游 allow 之后本层才补一个 `ask`（危险命令要人拍板，
//    读取面的凭据目标按四档表落成 ask/deny）。它是"把 allow 换成 ask"的唯一入口——
//    guard 谓词只回 allow/deny，问人这件事在官方契约里是另一条通道。
//  - `tools/post-execute`（**引用面附加**）：这次读取成功之后，把"它被谁引用"当上下文交给
//    模型（官方 `PostToolDecision.accept{additionalContexts}`）。于是模型下一次动手删改前
//    就已经看得见引用者——这是真前置，不是事后打分。
//
// 为什么 A 面不并进 guard：guard 是 `tools.guard` 的**判定**谓词，只能回 allow/deny/undefined，
// 既问不了人（没有审批通道），也带不出上下文（返回域里没有内容位）。三件事各有各的官方出口。
//
// 与 `evidence-wiring.ts` 的分工：那一层把"设置/文案/cwd/记录/检索工具"凑成认定输入，
// 这一层只回答"哪条工具事件上、按什么条件、把哪份附加交给下游"。

import path from "node:path";

import { createUserMessage, type ContextFormed, type UserMessage } from "@deepseek-ai/dsh-llm";
import type {
  ToolExecution,
  ToolExecutionResult,
  PreToolDecision,
  PostToolDecision,
} from "@deepseek-ai/dsh-tools";

import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import {
  buildStems,
  callPathOf,
  deliverySeqOf,
  MIN_STEM,
  noteDelivery,
  projectRootOf,
  sessionKeyPrefix,
  sessionTargetKeyOf,
  type LedgerReader,
  type SessionLogFace,
} from "../guard/evidence.ts";
import { factEvidenceOf } from "./evidence-wiring.ts";
import type { EvidenceReadings } from "./evidence-wiring.ts";
import { zvecIndexedOf } from "./host-faces.ts";
import { SKIP_EXT_RE } from "../guard/facts.ts";
import { isSecretPath } from "../guard/danger-rules.ts";
import type { EditDangerOptions } from "../guard/danger-rules.ts";
import { lruPut } from "../guard/lru.ts";
import { resolveTarget } from "../guard/target-paths.ts";
import {
  renderAttach,
  refsCreditable,
  scanReferences,
  targetVersionOf,
} from "../guard/preflight.ts";
import type { PreflightFs, RefScan } from "../guard/preflight.ts";
import type { DangerGuardMessages } from "../guard/messages.ts";
import type { SentinelSettings } from "../settings-schema.ts";
import type { ToolPresent } from "../guard/guard.ts";
import { effectiveCwdOf } from "../guard/guard.ts";
import { DEFAULT_PREFLIGHT_TIMEOUT_MS } from "./defaults.ts";

// ── 生产者身份：这条上下文是本包发的 ────────────────────────────────────────────
//
// 官方 `MessageSourceMap` 是可合并的和类型：每个生产者在自己的模块里声明 kind，
// 没有共享的 catch-all。`notice` 形要求带一行 `summary`（≤120 字），那是折叠态下
// 唯一看得见的说明，所以它不给默认值——绑定在文案表上（随语言变）。

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "sentinel-preflight": { readonly kind: "sentinel-preflight" } & ContextFormed;
  }
}

/** 本包声明的那个 source kind（测试与文档引用同一份，不各抄一遍）。 */
export const PREFLIGHT_SOURCE_KIND = "sentinel-preflight";

// ── 官方事件面的类型投影 ────────────────────────────────────────────────────────
//
// 这些名字都从官方签名里**取**而不是抄：官方换一次参数顺序，这里就是编译错而不是运行期
// 把 `next` 当 `result` 用。

/** `tools/pre-execute` 的两个参数位。 */
export type PreExecuteParams = Parameters<
  (exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>
>;

/** 下游那一跳：返回域是官方的整条预执行决定。 */
export type PreflightNext = () => Promise<PreToolDecision>;

/** `tools/post-execute` 的三个参数位。 */
export type PostExecuteParams = Parameters<
  (
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ) => Promise<PostToolDecision>
>;

/** 后置瀑布的下游那一跳。 */
export type PostflightNext = () => Promise<PostToolDecision>;

// ── 请求面 ──────────────────────────────────────────────────────────────────────

/** 调用方 agent 的形状守卫（象限判据，不经任何类型断言）：`session` 是记录才认。
 *  官方声明说 agent 可选、session 必选，但那说的是宿主自己 new 出来的对象；跨边界送来的
 *  形状只能运行时判。会话不可得时预检整趟跳过——只放行，不猜。 */
function isPreflightAgent(value: unknown): value is { readonly session: SessionLogFace } {
  // 缓存键与交付水位键都用 session.id 拼：id 缺席会让所有会话折叠进同一格。
  return (
    isRecord(value) && isRecord(value["session"]) && typeof value["session"]["id"] === "string"
  );
}

/** 一次预检的运行参数：认定的五样现值 + 执行上下文 + 会话 + 宿主 fs 面。 */
export interface PreflightRequest extends EvidenceReadings {
  /** 待执行调用的三位投影：名字、参数、调用方取消信号。
   *  不复用 guard 的读法投影——那个没有 signal，而预检必须绑取消信号。 */
  readonly exec: Pick<ToolExecution, "name" | "arguments" | "signal">;
  /** 调用方会话（已过 `isPreflightAgent` 的那一位里取出来的）。 */
  readonly session: SessionLogFace;
  /** 宿主 fs 面（由工厂保证到位：缺席时整趟就不会装配出请求）。 */
  readonly fs: PreflightFs;
}

/** 宿主 fs 面的装箱：可选服务由 inject 回调装上，工厂每趟实时读取，
 *  所以晚到的后端也能被下一趟看见（与记录读取接口同一手法）。 */
export interface PreflightFsBox {
  value: PreflightFs | undefined;
}

/** 预检请求工厂的装配：一次 apply 要实时读取的东西全在这。
 *  五个位置参会顶破 max-params，而且它们本来就是一件事——"这一代实例的取值接口集合"。 */
export interface PreflightWiring {
  readonly get?: (name: string) => unknown;
  /** 记录读取接口（与 `wiring.ts` 的 `SessionScoped` 同形：`undefined` = 注册表缺席）。 */
  readonly ledgerBox: { value: LedgerReader | undefined };
  readonly messages: () => DangerGuardMessages;
  readonly present: ToolPresent;
  readonly fsBox: PreflightFsBox;
  /** 当次设置值（每趟实时获取：改设置卡下一次调用即生效）。 */
  readonly config: () => SentinelSettings;
}

/** 装配出的运行参数：`undefined` = 这一趟整趟不参与（没有人味的那几种缺席）。 */
export type PreflightRequestOf = (exec: PreExecuteParams[0]) => PreflightRequest | undefined;

// ── 取消信号与筛查 ──────────────────────────────────────────────────────────────

/** 预检的取消信号 = 调用方信号 ⊕ 超时上限。两者合流而不是取其一：`exec.signal` 让用户取消
 *  立刻落地，`AbortSignal.timeout` 让"没人取消但扫描卡住了"也有终点。
 *
 *  调用方信号**收 `undefined`**：官方把它标为必填，但本包的读取一律按形状收，而这里不宽容
 *  的代价特别大——它抛在确认工厂里、不在任何 try 之内，于是"宿主送来一个没带 signal 的
 *  执行上下文"会变成"整次工具调用成异常"。一句可选的测量读数不该有那个权力。
 */
export function preflightSignalOf(caller: AbortSignal | undefined): AbortSignal {
  return caller === undefined
    ? AbortSignal.timeout(DEFAULT_PREFLIGHT_TIMEOUT_MS)
    : AbortSignal.any([caller, AbortSignal.timeout(DEFAULT_PREFLIGHT_TIMEOUT_MS)]);
}

/** 只读的检视：`read` / `view`，以及并存编辑器 `str_replace_editor` 的 view 动词。
 *  与读时记录认的接口刻意不同源：那里只管基线，这里还多认 `view` 这个独立工具名。 */
export function isInspectCall(name: string, args: Record<string, unknown>): boolean {
  const { command } = args;
  return (
    name === "read" ||
    name === "view" ||
    (name === "str_replace_editor" &&
      typeof command === "string" &&
      command.toLowerCase() === "view")
  );
}

/** A 面用的前置筛查：有没有目标、文档扩展名（门禁自己也不判的那一个，同源从 `facts.ts` 取）。
 *  命中任何一条就整趟不参与。
 *
 *  这里**不再收设置**：预检是判据本体的一部分（把引用面随读取结果一并交出），没有「要不要它」
 *  这一档。关掉守卫只停拦截，A 面照旧；要它彻底不出，就把它从 profile 的条目里摘掉。 */
export function preflightSkipped(target: string | undefined): boolean {
  return target === undefined || SKIP_EXT_RE.test(target);
}

/** 目标文件名与它足够长的词干（与门禁记录的命中签名同一条规则：全名命中，或任一词干
 *  ≥ `MIN_STEM` 命中——否则 `ab.ts` 这类短词干会让 `grab.ts` 到处顶包）。 */
export function refNeedlesOf(base: string): string[] {
  return [base, ...buildStems(base).filter((stem) => stem.length >= MIN_STEM)];
}

function extraSecretPatternsOf(cfg: SentinelSettings): string[] | undefined {
  const extra = cfg.guardExtraSecretPatterns;
  return Array.isArray(extra) ? extra.filter((entry) => typeof entry === "string") : undefined;
}

/** 扫描判定本身与缓存键共用同一份模式清单：两边各读一次配置会在热更新中途分叉。 */
function quarantineSignatureOf(cfg: SentinelSettings): string {
  const patterns = extraSecretPatternsOf(cfg);
  return patterns === undefined ? "" : patterns.join("\u0000");
}

/** 扫描缓存的键：会话、目标、扫描根与隔离词表签名都算在内。
 *
 *  导出成纯函数是为了让"根或词表一变就必须换键"有一条不依赖扫描副作用的回归判据；
 *  只测缓存命中是测不出来的——命中与"这一趟根本没跑"在外部读数上完全同形。 */
export function preflightScanKeyOf(
  sessionId: unknown,
  targetN: string,
  root: string,
  cfg: SentinelSettings,
): string {
  return `${sessionTargetKeyOf(sessionId, targetN)}|${root}|${quarantineSignatureOf(cfg)}`;
}

/**
 * 扫描侧的凭据面隔离判据：与密钥闸**同一把词表**，只问"这个路径像不像凭据"。
 *
 * 为什么扫描也要问一遍：一条引用命中会把那一行**原文**抄进模型上下文，而"凭据正文不外泄"
 * 正是本包存在的理由之一——输入区上拦得住、扫描范围上抄出去，等于自己给自己开了个洞。
 * 纯词法判定、不碰 fs（扫到谁判谁），所以它不可能被"文件读不到"带偏。
 *
 * 这里**不传 cwd**：送进来的每一个扫描路径都是绝对形，cwd 只服务于模型给的相对目标那一条
 * 判定（对绝对路径是恒等），传它等于多养一条永远走不到的分支。
 */
export function scanQuarantineOf(cfg: SentinelSettings): (file: string) => boolean {
  const patterns = extraSecretPatternsOf(cfg);
  const opts: EditDangerOptions =
    patterns === undefined || patterns.length === 0 ? {} : { extraSecretPatterns: patterns };
  return (file: string): boolean => isSecretPath(file, opts);
}

// ── 引用扫描的缓存 ──────────────────────────────────────────────────────────────

/** 后端不给版本时缓存的最长复用时间：短到足以让下一次编辑被看到。 */
const PREFLIGHT_VERSIONLESS_TTL_MS = 30_000;

/** 扫描缓存：`会话|目标|根|隔离签名` → 那次扫描、后端版本与写入时刻。 */
interface CachedPreflightScan {
  readonly scan: RefScan;
  readonly version: string | undefined;
  readonly at: number;
}

const preflightScans = new Map<string, CachedPreflightScan>();

/** 丢掉一次预检缓存条目（会话回收时用；`undefined` = 清空全部）。 */
export function dropPreflightScan(key: string | undefined): void {
  if (key === undefined) {
    preflightScans.clear();
    return;
  }
  preflightScans.delete(key);
}

/** 丢掉一场会话的全部扫描缓存（会话销毁时用），不让已结束会话的目标继续占容量。 */
export function dropPreflightScansForSession(sessionId: string): void {
  const prefix = sessionKeyPrefix(sessionId);
  for (const key of preflightScans.keys()) {
    if (key.startsWith(prefix)) {
      preflightScans.delete(key);
    }
  }
}

/**
 * 引用扫描（A 面用）：同会话同目标、且目标版本未变时吃缓存，否则现扫并回填。
 *
 * 只有**跑成的**那一趟进缓存（被预算截断的也算跑成，完成度位随结果一起存）；取消/超时
 * 掐断的一趟不进——缓存它等于把一次取消扩散成后续所有读取的降级。
 *
 * 失效判据用后端给的 `version`（opaque）而不是宿主侧 mtime：后者正是"本地盘就是执行世界"
 * 那层假定的一部分——远程后端下它要么探不到、要么探到的是另一份同名文件的时间。
 */
async function refScanOf(
  req: PreflightRequest,
  targetN: string,
  signal: AbortSignal,
): Promise<RefScan | undefined> {
  const root = projectRootOf(targetN, req.cwd);
  const key = preflightScanKeyOf(req.session.id, targetN, root, req.cfg);
  const version = await targetVersionOf(req.fs, targetN, signal);
  const cached = preflightScans.get(key);
  let reusable = false;
  if (cached !== undefined) {
    reusable =
      version === undefined
        ? cached.version === undefined && Date.now() - cached.at < PREFLIGHT_VERSIONLESS_TTL_MS
        : cached.version === version;
  }
  if (reusable && cached !== undefined) {
    return cached.scan;
  }
  const scan = await scanReferences({
    targetN,
    root,
    needles: refNeedlesOf(path.basename(targetN)),
    signal,
    isQuarantined: scanQuarantineOf(req.cfg),
    fs: req.fs,
  });
  if (scan !== undefined) {
    lruPut(preflightScans, key, { scan, version, at: Date.now() });
  }
  return scan;
}

// ── 作用域与消息 ────────────────────────────────────────────────────────────────

/** 相对目标归一（与 guard 同一个 `resolveTarget`，所以两处算出的键形一致）。
 *
 *  复用 `target-paths` 的同一个归一而不是自己拼 `path.resolve`：A 面若另起一套，与 guard
 *  的键形就会在软链与分隔符方言上分叉，预检给的水位就记不到门禁那一格。
 */
function resolveTargetOf(target: string, cwd: string | undefined): string {
  return resolveTarget(target, cwd);
}

/** 一次预检的作用域：目标的声明形、归一后的绝对形、合流后的取消信号。 */
export interface PreflightScope {
  readonly target: string;
  readonly targetN: string;
  readonly signal: AbortSignal;
}

/** 预检入参里"这一趟要不要跑"的那一段：三个开关、目标形状、文档扩展名，然后归一目标、
 *  合流取消信号。A 面唯一入口，免得"一侧漏了某道筛查"。
 *  取消信号在这里合流而不是更早：超时计时器不会为 bash 之类的无关调用启动。 */
export function preflightScopeOf(
  req: PreflightRequest,
  target: string | undefined,
): PreflightScope | undefined {
  return target === undefined || preflightSkipped(target)
    ? undefined
    : {
        target,
        targetN: resolveTargetOf(target, req.cwd),
        signal: preflightSignalOf(req.exec.signal),
      };
}

/** A 面那条附加上下文：`notice` 形（一次性发生的事），`source.kind` 是本包声明的生产者名。
 *  官方要求 notice 必带一行 `summary`（≤120 字），所以它取文案表而不是写死。 */
export function refsMessage(messages: DangerGuardMessages, scan: RefScan): UserMessage {
  return createUserMessage({
    content: [{ type: "text", text: renderAttach(messages, scan) }],
    source: {
      kind: PREFLIGHT_SOURCE_KIND,
      form: "notice",
      summary: messages.preflightSummary,
    },
  });
}

/** A 面的一条告警：整趟被 catch 吞掉时出声。预检失败必须退化成"今天的拒绝路径"，
 *  绝不能变成"这次编辑没了"；当然也不能静默——所以留一条日志（模板进
 *  `test/log-templates.ts` 的清单，文案漂了就红）。 */
export const PREFLIGHT_WARN = "[sentinel] 预检失败，本轮不递证据、交回下游决定:";

// ── 下游决定的合并 ──────────────────────────────────────────────────────────────

/**
 * 把一个上下文并进下游决定。
 *
 * 三种形状**各自重建**而不是展开：`PostToolDecision` 是判别联合（`content` 与 `value`
 * 互斥），`{...downstream}` 会把另一支的键一起带过去，于是 `accept{value}` 上多出一个
 * `content: undefined`，在 `exactOptionalPropertyTypes` 下就不是同一个类型了。
 *
 * 本包的上下文排在**前**：它是这次读取的直接产物，下游那些是更早累积的。
 */
export function attachContext(
  downstream: PostToolDecision,
  context: UserMessage,
): PostToolDecision {
  const contexts = [context, ...(downstream.additionalContexts ?? [])];
  if (downstream.kind === "block") {
    return { kind: "block", feedback: downstream.feedback, additionalContexts: contexts };
  }
  return downstream.value === undefined
    ? {
        kind: "accept",
        ...(downstream.content === undefined ? {} : { content: downstream.content }),
        additionalContexts: contexts,
      }
    : { kind: "accept", value: downstream.value, additionalContexts: contexts };
}

// ── A 面的主体 ──────────────────────────────────────────────────────────────────

/** 参数表归一（官方 `arguments` 深冻结但形状跨边界而来）：非记录按 `{}` 走——
 *  A 面只判这一次，不留"调用方判过、被调方再判一遍"的死分支。 */
function preflightArgsOf(req: PreflightRequest): Record<string, unknown> {
  return isRecord(req.exec.arguments) ? req.exec.arguments : {};
}

/**
 * A 面（只读检视）：门禁要的引用面随**这次读取的结果**一起交出去。
 *
 * 返回 `undefined` = 不附加（下游决定原样交回）。三条统一处理的理由：
 *  - 只在门禁确实会要 refs 的那次读上附加（按 mid 档问：此刻还没有写参数，无从按写入风险
 *    定档），且附加过就有水位、下一趟不再重复——否则每次 read 都塞一块引用面，那是上下文
 *    洪泛。
 *  - 扫描被预算截断（零命中）时**不附加**：A 面是"一次性把这项补全"的通道，给半份既换不到
 *    凭证、又会让模型以为探过了；那种缺项交给 guard 的行动清单去教它自己搜。
 *  - 目标正文不在这里给（见 `renderAttach`）。
 *
 * 副作用（明记）：判定走的 `evidenceFor` 会顺带刷新 read 的 mtime 基线——判在读取**之后**，
 * 于是基线比 guard 那次更准，但"读取与本次附加之间发生的外部改动"会被并成一次观测。
 */
export async function attachRefsOnRead(req: PreflightRequest): Promise<UserMessage | undefined> {
  const args = preflightArgsOf(req);
  const scope = preflightScopeOf(
    req,
    isInspectCall(req.exec.name, args) ? callPathOf(req.exec.name, args) : undefined,
  );
  let context: UserMessage | undefined;
  if (scope !== undefined) {
    const { input } = factEvidenceOf(req, {
      name: req.exec.name,
      args,
      target: scope.target,
      session: req.session,
      tierOverride: "mid",
    });
    const scan = input.gaps.some((gap) => gap.need === "refs")
      ? await refScanOf(req, scope.targetN, scope.signal)
      : undefined;
    if (refsCreditable(scan)) {
      noteDelivery(sessionTargetKeyOf(req.session.id, scope.targetN), deliverySeqOf(req.session));
      context = refsMessage(req.messages, scan);
    }
  }
  return context;
}

// ── 请求工厂 ────────────────────────────────────────────────────────────────────

/**
 * 造一个"按当次实时读取值装配预检运行参数"的工厂（apply 里因此只留接线）。
 *
 * 设置 / 语言 / cwd / 记录读取接口都必须每趟实时读取（改设置卡与切语言都不必重载插件），所以收的是
 * **取值接口**而不是值。`fs` 与 `session` 两条都是"没有就不要装"：预检给得出证据的唯一前提
 * 是**能读到工具实际用的那份盘**，读不到就一句证据都不编（而不是拿宿主本地盘冒充）。
 */
export function preflightRequestFactory(wiring: PreflightWiring): PreflightRequestOf {
  return (exec) => {
    const agentRaw: unknown = exec.agent;
    const session = isPreflightAgent(agentRaw) ? agentRaw.session : undefined;
    const fs = wiring.fsBox.value;
    const deps = wiring.get === undefined ? {} : { get: wiring.get };
    const ready = session !== undefined && fs !== undefined;
    const cwd = ready ? effectiveCwdOf(deps, session, exec.host) : undefined;
    return ready
      ? {
          exec,
          session,
          cfg: wiring.config(),
          messages: wiring.messages(),
          cwd,
          ledger: wiring.ledgerBox.value,
          // 预检属于当前 Agent 的工具调用；证据查询只按工具名调用，作用域在这里绑定。
          present: (name) => wiring.present(name, exec.agent),
          zvecIndexed: zvecIndexedOf(cwd),
          fs,
        }
      : undefined;
  };
}

// ── 两条监听器的体 ──────────────────────────────────────────────────────────────

/** 需确认档的接线口。异步：`ask` 档还要跑一趟只读预演。读取面的不可询问档也会在这里
 *  直接返回 `deny`，所以返回域是整条预执行决定，而不是只留 ask。 */
export type ConfirmOf = (exec: PreExecuteParams[0]) => Promise<PreToolDecision | undefined>;

/** 预检链路上一处失败的去向。
 *
 *  **不是一条日志就算完**：`silent-catch` 门禁的判据是 catch 体里要么 `throw`、要么
 *  `return`、要么把捕获值交给一个非日志函数；`console.warn` 只进文案、不进处置面。
 *  需确认档的失败方向是 deny：判定链一旦断了，就没有证据支持"放行"。其余取数位
 *  只撤回本层补充、保留下游决定——它们不该让整条瀑布断掉。两条路都先过这个**记录接口**：
 *  累计次数 + 出声，失败就有了明确的去处，且能被告警面读到。 */
const preflightFailures: { count: number; last: string } = { count: 0, last: "" };

/** 记一次预检失败（计数 + 一条 warn），并把错误摘要留在 `last` 里供诊断面读取。 */
export function notePreflightFailure(error: unknown): void {
  preflightFailures.count += 1;
  preflightFailures.last = error instanceof Error ? error.message : String(error);
  console.warn(PREFLIGHT_WARN, error);
}

/** 诊断面：本进程累计的预检失败次数与最后一条摘要（设置卡与排障用，口径同统计快照）。 */
export function preflightFailureStats(): { readonly count: number; readonly last: string } {
  return { count: preflightFailures.count, last: preflightFailures.last };
}

/** 测试钩子：把失败计数归零（只给用例用，运行期没有调用点）。 */
export function resetPreflightFailures(): void {
  preflightFailures.count = 0;
  preflightFailures.last = "";
}

/**
 * 下游放行后本插件要做的补充决定：需确认档（零 I/O 的同步判定 + 只读预演）。
 * 下游已经 deny/cancel/ask 就原样交回——本层不抢别人做过的决定。
 */
export async function preflightOnPreExecute(
  exec: PreExecuteParams[0],
  advance: PreflightNext,
  confirmOf: ConfirmOf,
): Promise<PreToolDecision> {
  const downstream: PreToolDecision = await advance();
  if (downstream.kind !== "allow") {
    return downstream;
  }
  try {
    return (await confirmOf(exec)) ?? downstream;
  } catch (error: unknown) {
    notePreflightFailure(error);
    const detail = error instanceof Error ? error.message : String(error);
    return { kind: "deny", reason: `sentinel preflight failed: ${detail}` };
  }
}

/** 取这次调用的请求面：取不到就当没有（后面的附加逻辑仍要执行）。 */
function requestSafely(
  reqOf: PreflightRequestOf,
  exec: PreExecuteParams[0],
): PreflightRequest | undefined {
  let req: PreflightRequest | undefined;
  try {
    req = reqOf(exec);
  } catch (error: unknown) {
    notePreflightFailure(error);
  }
  return req;
}

/** 检索引用面并并进下游决定：失败时保留下游原决定。 */
async function attachRefsSafely(
  req: PreflightRequest,
  downstream: PostToolDecision,
): Promise<PostToolDecision> {
  try {
    const context = await attachRefsOnRead(req);
    return context === undefined ? downstream : attachContext(downstream, context);
  } catch (error: unknown) {
    notePreflightFailure(error);
    return downstream;
  }
}

/** A 面监听器体：引用面并进下游决定。这次读取本身没成（`isError`：路径不存在 / 无权限 /
 *  被别的策略 block）时什么都不附——模型并没有拿到它以为拿到了的内容，这时候要它
 *  "别再检索引用"更是错的。 */
export async function preflightOnPostExecute(
  exec: PostExecuteParams[0],
  result: PostExecuteParams[1],
  advance: PostflightNext,
  reqOf: PreflightRequestOf,
): Promise<PostToolDecision> {
  const downstream: PostToolDecision = await advance();
  if (result.isError) {
    return downstream;
  }
  const args = isRecord(exec.arguments) ? exec.arguments : {};
  if (!isInspectCall(exec.name, args)) {
    return downstream;
  }
  const req = requestSafely(reqOf, exec);
  return req === undefined ? downstream : attachRefsSafely(req, downstream);
}

// ── 接线 ────────────────────────────────────────────────────────────────────────

/** 宿主上能被本文件挂到的两条事件（投影只点名本文件要用的形状，不引官方 Events 类型。 */
export interface PostflightHostFace {
  readonly on?: (
    event: "tools/pre-execute",
    listener: (exec: PreExecuteParams[0], next: PreflightNext) => Promise<PreToolDecision>,
  ) => unknown;
  readonly onPost?: (
    event: "tools/post-execute",
    listener: (
      exec: PostExecuteParams[0],
      result: PostExecuteParams[1],
      next: PostflightNext,
    ) => Promise<PostToolDecision>,
  ) => unknown;
}

/**
 * 两条监听器的接线：`pre-execute` 只剩需确认档，`post-execute` 是 A 面（引用面随读取结果出去）。
 *
 * 两个事件用**两个方法名**在这里收，是因为官方 `Context["on"]` 是五个重载，而本包只需要
 * 其中两个形状；`host.ts` 那一侧把它们各自绑到同一个 `ctx.on` 上。
 */
export function wirePreflightListeners(
  face: {
    readonly on?: PostflightHostFace["on"];
    readonly onPost?: PostflightHostFace["onPost"];
  },
  reqOf: PreflightRequestOf,
  confirmOf: ConfirmOf,
): void {
  face.on?.("tools/pre-execute", (exec, next) => preflightOnPreExecute(exec, next, confirmOf));
  face.onPost?.("tools/post-execute", (exec, result, next) =>
    preflightOnPostExecute(exec, result, next, reqOf),
  );
}
