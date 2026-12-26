// digest：把「本会话人工差评 + 本项目近期经验」交给模型提炼成候选规则。
//
// 输入两路（都全量，不截断）：
//   1. 本会话事件流里的人工差评（负评消息与会话级备注）；
//   2. 本项目近期经验（同 project 的记录，去重后作背景）。
// 模型只做一件事：把差评归纳成结构化候选规则（JSON 数组），机器不自动 arm。
//
// 进模型的提示词与失败原因的语言**全部由调用点注入**（messages 入参）：本文件是纯
// 函数、不读设置。提炼出来的规则条目是用户数据，一律原样透传，不改写。
//
// 文本面不定义在这里：差评投影在 negative-feedback.ts，system/用户帧拼装与产出解析在
// digest-prompt.ts。本文件只剩「跑一次提炼」（取数 → 发流 → 建卡）。
import { createHash } from "node:crypto";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { LlmRequestPurpose, RequestMessage } from "@deepseek-ai/dsh-llm";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import { errorText, isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import { deriveProject } from "./lesson-store.ts";
import type { LessonStore } from "./lesson-store.ts";
import { LESSON_SOURCE_KIND, fenceUntrusted } from "./prompt.ts";
import { collectNegativeFeedback } from "./negative-feedback.ts";
import type { NegativeFeedback } from "./negative-feedback.ts";
import {
  buildDigestPrompt,
  digestSystemPrompt,
  lessonsBackground,
  parseDigestOutput,
} from "./digest-prompt.ts";
import type { DigestParsedRule } from "./digest-prompt.ts";
import { fill } from "./messages.ts";
import type { SentinelLessonMessages } from "./messages.ts";

export type { SessionEvent } from "@deepseek-ai/dsh-session";

declare module "@deepseek-ai/dsh-llm/types" {
  interface LlmRequestPurposeMap {
    "sentinel-lessons-digest": true;
  }
}

/** 经验提炼请求的 purpose：随请求进入传输元数据，供适配器识别这是插件发起的提炼调用。 */
export const DIGEST_REQUEST_PURPOSE = "sentinel-lessons-digest" as const;

/** 会话的归因读取：只要能读出 id 与工作目录就够，不替宿主重定必选性。 */
export interface SessionLike {
  readonly id?: string;
  readonly header?: { readonly cwd?: string };
}

/** 模型流的一帧：只认本模块会用到的两种。 */
export type DigestStream = AsyncIterable<unknown>;

/** `llm.stream` 的面：请求形状由调用方按官方 GenerateOptions 交进来，这里只取值。 */
export interface LlmService {
  readonly stream: (options: DigestStreamOptions) => DigestStream;
}

/** 发一次提炼请求的形状：全部字段都由本模块填，provider/model 已过入口守卫。 */
export interface DigestStreamOptions {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly messages: readonly RequestMessage[];
  readonly purpose: LlmRequestPurpose;
  readonly system: string;
  readonly signal: AbortSignal;
}

/** 默认模型选择（宿主 `currentSelection()` 的交付形状，跨边界后可能缺位）。 */
export interface ModelSelection {
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
}

/** 提炼超时的默认值（真值由部署值 `digestTimeoutMs` 交进来）。 */
export { DEFAULT_DIGEST_TIMEOUT_MS } from "../core/defaults.ts";

/** 提炼回执里的一行候选（category 与 statement 都是模型产出）。 */
export function digestCreatedLine(
  rule: { readonly category: string; readonly statement: string },
  index: number,
  messages: SentinelLessonMessages,
): string {
  return fill(messages.digestCreatedLine, {
    index,
    category: fenceUntrusted(rule.category),
    statement: fenceUntrusted(rule.statement),
  });
}

/** 提炼落库的一条候选（created 与 dropped 同一形状）。 */
export interface DigestCreatedRule {
  readonly category: string;
  readonly signature: string;
  readonly statement: string;
}

export interface DigestResult {
  readonly project: string;
  readonly feedbackCount: number;
  /** 真的落进规则库的候选。 */
  readonly created: DigestCreatedRule[];
  /** 模型提出了、但这次没写进规则库的候选（库拒写 / CAS 重放耗尽 / 落库抛错）。
   *  命令回显必须把它与 created 分开讲：库里的那张卡并不存在。 */
  readonly dropped: DigestCreatedRule[];
  readonly raw: string;
}

/**
 * 提炼的输入参数：消息表（语言由调用点决定）+ 用户附加说明 + **本会话事件流**。
 * events 由调用方取好交进来，本文件不自己读会话日志——取数留在唯一持有 ctx 的地方。
 */
export interface DigestRunOptions {
  readonly messages: SentinelLessonMessages;
  readonly extra?: string;
  readonly events: readonly SessionEvent[];
  /** 提炼超时（毫秒）：由部署值 `digestTimeoutMs` 交进来。 */
  readonly timeoutMs: number;
  /** 会话**当前**工作目录：工作树里提炼出的规则必须归工作树，下次进工作树才注入得到。
   *  缺省回落 `session.header.cwd`。 */
  readonly cwd?: string;
}

/** 守卫后的模型选择：provider / model 已在入口判过（必有、非空白）。 */
interface ResolvedModelSelection {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

/** 超时门的哨兵：门以 resolve 交出它（不 reject），竞速里它一出现即按超时收场。 */
const TIMEOUT_MARK = Symbol("sentinel-digest-timeout");

/** 超时收场的专用错误类型：识别「已经是本地化超时错误」必须靠类型，不能靠人读文案。 */
class DigestTimeoutError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DigestTimeoutError";
  }
}

/** Node 定时器的延时上限（2^31-1 毫秒）：超出会溢出成立即触发，等于 0 超时。 */
const MAX_TIMER_MS = 2_147_483_647;

/** 超时到点后的结束宽限（毫秒）：到点先 abort，给协作式适配器一小段时间自行收场。
 *  abort 后立刻恢复并交出合法 finish 的流不算失败；宽限期内还没落定的按超时收场，
 *  命令不许被一条永不结束的流无限挂住。宽限只影响报错的最晚时刻，不影响 abort 的时机。 */
const DIGEST_ABORT_GRACE_MS = 250;

/** 终态块的 reason 标签：官方承诺每档带 kind，跨界载荷仍可能缺位。 */
function kindLabel(reason: unknown): string {
  const kind: unknown = isRecord(reason) ? reason["kind"] : undefined;
  return typeof kind === "string" && kind !== "" ? kind : "unknown";
}

/** 流块的一帧：只认 text-delta 与 finish 两种，其余忽略。 */
interface StreamFrame {
  readonly type?: unknown;
  readonly text?: unknown;
  readonly reason?: unknown;
}

/** 超时放弃后显式结束迭代：只接住被放弃 Promise 的 rejection，不碰底层流，
 *  import 不响应 abort（或响应很慢）的适配器时，流会一直挂着并占住连接与缓冲。 */
async function closeAbandonedIterator(iterator: AsyncIterator<unknown>): Promise<void> {
  try {
    await iterator.return?.();
  } catch {
    // gates-allow: 超时路径的结束错误无人可报，只防 unhandledRejection
  }
}

interface DrainState {
  text: string;
  finishSeen: boolean;
  finishReason: unknown;
}

/** 把一帧并进累计状态：文本增量追加，finish 帧记下终态。 */
function noteStreamFrame(frame: unknown, state: DrainState): void {
  const chunk: StreamFrame = isRecord(frame) ? frame : {};
  if (chunk.type === "text-delta" && typeof chunk.text === "string") {
    state.text += chunk.text;
  } else if (chunk.type === "finish") {
    state.finishSeen = true;
    state.finishReason = chunk.reason;
  }
}

/** 递归收取下一帧：每次只等一帧，避免在循环里串 await。 */
async function drainStep(iterator: AsyncIterator<unknown>, state: DrainState): Promise<void> {
  const next = await iterator.next();
  if (next.done === true) {
    return;
  }
  noteStreamFrame(next.value, state);
  await drainStep(iterator, state);
}

/** drain 模型流 → 全文：缺 finish 块与非 stop 终态分开报，各自带本地化文案。 */
async function drainStreamToText(
  iterator: AsyncIterator<unknown>,
  messages: SentinelLessonMessages,
): Promise<string> {
  const state: DrainState = { text: "", finishSeen: false, finishReason: undefined };
  await drainStep(iterator, state);
  const { text, finishSeen, finishReason } = state;
  if (!finishSeen) {
    throw new Error(messages.errMissingFinishChunk);
  }
  if (!isRecord(finishReason) || finishReason["kind"] !== "stop") {
    const failure = isRecord(finishReason) ? finishReason["failure"] : undefined;
    const detail =
      isRecord(failure) && typeof failure["message"] === "string" ? `: ${failure["message"]}` : "";
    throw new Error(
      fill(messages.errIncompleteFinish, {
        kind: kindLabel(finishReason),
        failure: detail,
      }),
    );
  }
  return text.trim();
}

/** 等一条已被竞速放弃的流落定：落定值无人消费，这里只防 unhandledRejection。 */
async function settleAbandonedStream(stream: Promise<string>): Promise<void> {
  try {
    await stream;
  } catch {
    // gates-allow: 落定值无人消费，接住它只防 unhandledRejection
  }
}

/** 发一次模型流并收取全文：超时只约束这一段（LLM 阶段）。 */
async function streamDigestText(
  llm: LlmService,
  selection: ResolvedModelSelection,
  prompt: string,
  messages: SentinelLessonMessages,
  timeoutMs: number,
): Promise<string> {
  const controller = new AbortController();
  // 用对象持「跨回调改写」标记：裸 let 的字面量初始化会被流程分析钉成恒 false。
  const timeoutState = { fired: false };
  const { promise: timeoutGate, resolve: timeoutResolve } =
    Promise.withResolvers<typeof TIMEOUT_MARK>();
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timeoutState.fired = true;
    controller.abort();
    graceTimer = setTimeout(() => {
      timeoutResolve(TIMEOUT_MARK);
    }, DIGEST_ABORT_GRACE_MS);
  }, timeoutMs);
  try {
    const stream = llm.stream({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: selection.reasoningEffort }),
      messages: [
        createUserMessage({
          content: [{ type: "text", text: prompt }],
          source: { kind: LESSON_SOURCE_KIND, form: "instructions" },
        }),
      ],
      purpose: DIGEST_REQUEST_PURPOSE,
      system: digestSystemPrompt(messages),
      signal: controller.signal,
    });
    const iterator = stream[Symbol.asyncIterator]();
    const drained = drainStreamToText(iterator, messages);
    // 门赢了（超时收场）之后流才会落定：接住它只防 unhandledRejection，不是吞掉正常
    // 路径的错误（竞速赢家若是流自己的错误，走下面 catch 的原样透出）。
    void settleAbandonedStream(drained);
    try {
      const settled = await Promise.race([drained, timeoutGate]);
      if (settled === TIMEOUT_MARK) {
        // 放弃的流要显式结束：适配器不响应 abort 时它不会自己停。
        void closeAbandonedIterator(iterator);
        throw new DigestTimeoutError(fill(messages.errDigestTimeout, { ms: timeoutMs }));
      }
      // abort 之后适配器可能立刻交一个空 stop：那不是「模型没说话」，是这次请求被放弃了。
      if (timeoutState.fired && settled.length === 0) {
        throw new DigestTimeoutError(fill(messages.errDigestTimeout, { ms: timeoutMs }));
      }
      return settled;
    } catch (error) {
      if (timeoutState.fired && !(error instanceof DigestTimeoutError)) {
        // 超时那一档把底层错误拴在 cause 上（排障可见），给人看的是本地化文案。
        throw new DigestTimeoutError(fill(messages.errDigestTimeout, { ms: timeoutMs }), {
          cause: error,
        });
      }
      throw error;
    } finally {
      // 超时只约束 LLM 阶段：落库在定时器清掉之后才跑；宽限钟一并清。
      clearTimeout(timer);
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
      }
    }
  } finally {
    // stream 构造即同步抛错的那条路走这里处理；已清过的定时器再清一次是幂等的。
    clearTimeout(timer);
  }
}

/** 单次提炼的候选条数上限：落库是「读全库 + CAS 整片写」的串行链，模型输出不受控。
 *  超出部分按「没写进去」回执（与拒写同一档），并留一条日志点名真实原因。 */
const MAX_DIGEST_CANDIDATES = 20;

/** 提炼候选的 detail 落库上限（字符）：整段 prompt 逐条存就是 N 份全文。 */
const MAX_CANDIDATE_DETAIL_CHARS = 400;

/** 单条候选的落库回执：null = 落库抛 I/O 异常（已记日志），调用方记 dropped。 */
type CandidateAttempt = Awaited<ReturnType<LessonStore["addCandidate"]>> | null;

/** 一次提炼落库共用的上下文：项目/cwd/提示词/幂等键在一次 run 里固定。 */
interface CandidateWriteContext {
  readonly store: LessonStore;
  readonly project: string;
  readonly cwd: string | undefined;
  readonly prompt: string;
  readonly digestKey: string;
}

/** 单条落库（异常折成 null）：单条失败不拖垮整次提炼，否则前面已落库的候选会随
 *  整体失败一起从回执里消失——用户以为一条都没写，库里却留下了无处对账的卡。 */
async function attemptCandidate(
  context: CandidateWriteContext,
  entry: DigestParsedRule,
): Promise<CandidateAttempt> {
  const { store, project, cwd, prompt, digestKey } = context;
  try {
    return await store.addCandidate({
      project,
      category: entry.category,
      signature: entry.signature,
      statement: entry.statement,
      detail: prompt.slice(0, MAX_CANDIDATE_DETAIL_CHARS),
      source: "lessons-digest",
      digestKey,
      ...(cwd === undefined ? {} : { cwd }),
    });
  } catch (error) {
    console.error(`[sentinel] digest persist failed: ${errorText(error)}`);
    return null;
  }
}

/** 候选规则串行落库：一条条跑，避免同一命名空间上 N 条并发 CAS 互相撞车。写成递归
 *  而不是 for + await：循环里的 await 会被 lint 判成「该并发」，这里恰恰并发不了。
 *  落库失败（CAS 耗尽 / 端口拒写 / 抛错）**不计进 created**。 */
async function persistCandidates(
  context: CandidateWriteContext,
  parsed: readonly DigestParsedRule[],
): Promise<{ created: DigestCreatedRule[]; dropped: DigestCreatedRule[] }> {
  const acc: { created: DigestCreatedRule[]; dropped: DigestCreatedRule[] } = {
    created: [],
    dropped: [],
  };
  const overflow = Math.max(0, parsed.length - MAX_DIGEST_CANDIDATES);
  if (overflow > 0) {
    console.warn(
      `[sentinel] digest output: ${String(overflow)} candidate(s) beyond the per-run limit of ${String(MAX_DIGEST_CANDIDATES)} were not persisted`,
    );
  }
  const accepted = parsed.slice(0, MAX_DIGEST_CANDIDATES);
  for (const entry of parsed.slice(MAX_DIGEST_CANDIDATES)) {
    acc.dropped.push({
      category: entry.category,
      signature: entry.signature,
      statement: entry.statement,
    });
  }
  const addInOrder = async (index: number): Promise<void> => {
    const entry = accepted[index];
    if (entry === undefined) {
      return;
    }
    const receipt = await attemptCandidate(context, entry);
    if (receipt === null) {
      acc.dropped.push({
        category: entry.category,
        signature: entry.signature,
        statement: entry.statement,
      });
    } else if (!receipt.persisted || receipt.card.status !== "candidate") {
      // 落库失败优先于 duplicate：补 cwd 的重复边也可能写盘失败，先报 dropped 才不谎报。
      // 命中的是一张已定档的卡（armed/demoted/rejected/archived）：签名按类别折叠时容易撞上，
      // 这次没有新建候选，也不能算 created。
      acc.dropped.push({
        category: receipt.card.category,
        signature: receipt.card.signature,
        statement: receipt.card.statement,
      });
    } else if (receipt.duplicate !== true) {
      // 同一批差评已经计过这一条：库里本来就有这张卡，既不是 created 也不是 dropped。
      // 回显用卡片上真实存下的字段（签名可能已被折叠成类别级稳定键），不是上报原文。
      acc.created.push({
        category: receipt.card.category,
        signature: receipt.card.signature,
        statement: receipt.card.statement,
      });
    }
    await addInOrder(index + 1);
  };
  await addInOrder(0);
  return acc;
}

/** 模型选择的跨边界守卫：宿主递来的可能是缺位的半截对象，这里只认 string。
 *  统一取 trim 后的值——既挡住 `{ provider: null, model: 5 }` 一类的穿透，
 *  也让带空白的取值不再原样进 llm.stream。 */
function resolveModelSelection(
  selection: ModelSelection | undefined,
  messages: SentinelLessonMessages,
): ResolvedModelSelection {
  const providerRaw = selection?.provider;
  const modelRaw = selection?.model;
  const effortRaw = selection?.reasoningEffort;
  const provider = typeof providerRaw === "string" ? providerRaw.trim() : "";
  const model = typeof modelRaw === "string" ? modelRaw.trim() : "";
  const reasoningEffort =
    typeof effortRaw === "string" && effortRaw.trim().length > 0 ? effortRaw.trim() : undefined;
  if (provider.length === 0 || model.length === 0) {
    throw new Error(messages.errNoModelSelection);
  }
  return {
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
}

/** 一次提炼的幂等键：同一会话、同一项目、同一批差评、同一段附加说明 = 同一批。
 *  只用于候选证据去重（addCandidate 的 digestKey），不参与模型请求，也不改变
 *  「这次要不要调用模型」——重复执行仍会花一次模型调用，但不会再把同一批差评累加到
 *  候选阈值上（评审时看到的 occurrences 才是真实复发次数）。 */
function digestRunKey(
  sessionId: string | undefined,
  project: string,
  feedbacks: readonly NegativeFeedback[],
  extra: string | undefined,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        sessionId: sessionId ?? "",
        project,
        feedbacks,
        extra: extra ?? "",
      }),
    )
    .digest("hex");
}

/** 执行一次提炼：差评收集 → 模型归纳 → 建候选规则（origin 'lessons-digest'）。
 *  任何一步失败都抛错由调用方呈现（命令 handler / 数据面）。 */
export async function runDigest(
  store: LessonStore,
  session: SessionLike,
  llm: LlmService,
  selection: ModelSelection | undefined,
  options: DigestRunOptions,
): Promise<DigestResult> {
  const { messages, extra, events, timeoutMs } = options;
  const resolved = resolveModelSelection(selection, messages);
  // 超时规则只管「能不能拿去 setTimeout」——有限正数且不超过 Node 的 2^31-1 毫秒上限。
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS) {
    throw new TypeError(fill(messages.errDigestTimeoutInvalid, { max: String(MAX_TIMER_MS) }));
  }
  // 交付类型守卫：events 非数组是取数失败，不是「没有差评」。退空表继续跑会花一次
  // 模型调用、在没有证据时也可能产出候选，回执还与真零差评同形，所以整次作废。
  if (!Array.isArray(events)) {
    throw new TypeError(messages.errUnreadableEvents);
  }
  const feedbacks = collectNegativeFeedback(events);
  const cwd = options.cwd ?? session.header?.cwd;
  const project = deriveProject(cwd);
  const digestKey = digestRunKey(session.id, project, feedbacks, extra);
  const background = lessonsBackground(store, project, messages);
  const prompt = buildDigestPrompt(feedbacks, background, messages, extra);
  const raw = await streamDigestText(llm, resolved, prompt, messages, timeoutMs);
  if (raw.length === 0) {
    throw new Error(messages.errEmptyDigest);
  }
  const { rules: parsed, parsed: readable, rejected } = parseDigestOutput(raw);
  if (!readable) {
    // 模型给了读不懂的输出：不能走成「提炼出 0 条」的正常路径。
    throw new Error(messages.errUnreadableDigest);
  }
  // 模型提了条目、但全被类别白名单/正文校验拒收：回执与「真的没提出」同形（都是 0 条），
  // 没有这条日志，白名单漂移会长期隐形。
  if (parsed.length === 0 && rejected > 0) {
    console.warn(
      `[sentinel] digest output: ${String(rejected)} candidate(s) proposed by the model were all rejected by category/statement validation`,
    );
  }
  const { created, dropped } = await persistCandidates(
    { store, project, cwd, prompt, digestKey },
    parsed,
  );
  return { project, feedbackCount: feedbacks.length, created, dropped, raw };
}
