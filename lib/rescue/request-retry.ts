// lib/rescue/request-retry.ts —— 请求级重试：官方重试策略放行之后的最后一级限速阶梯。
//
// `agent/request-finish` 是官方 waterfall：每次模型请求尝试结束都会派发。外层 `llm-retry` 先按
// 提供方的策略表态，它不吃这个码才把决定权交下来；成功等其它结束原因这里不接。本阶梯只接
// 失败里的限速族（429、限流措辞、配额窗口）；5xx / 超时 / 传输中断这些「瞬时但不是限速」的
// 形状仍归官方，本阶梯不越界去接。
//
// 「官方吃不吃」读 payload 自带的 `retryPolicy`：那是适配器注册路由时算好的、llm-retry 这一
// 次真正会用的策略。从设置行反推用户写了什么，既绕路又可能与实际捕获的那份不一致。
//
// 判据与 `failure-classify.ts` 同源（永久码、认证状态、余额措辞、限速措辞共用一份知识）：
// 同一份载荷按调用路径给出相反答案，是这条链路最贵的一种错。
//
// 阶梯与上限是固定常量（`lib/core/defaults.ts`），不设设置键：这条腿只在官方策略不吃限速码
// 时才会真的动起来，额度由常量限定。

import type { RequestFinishAction } from "@deepseek-ai/dsh-agent";
import { fieldOf, isRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import {
  DEFAULT_REQUEST_RETRY_BACKOFF_CAP_MS,
  DEFAULT_REQUEST_RETRY_BACKOFF_MS,
  DEFAULT_REQUEST_RETRY_MAX,
} from "../core/defaults.ts";
import { lruPut } from "../guard/lru.ts";
import type { SentinelSettings } from "../settings-schema.ts";
import { sessionIdOf } from "./event-fields.ts";
import {
  BILLING_STATUS,
  PERMANENT_CODES,
  QUOTA_WINDOW_TEXT,
  RATE_LIMIT_TEXT,
  TRANSIENT_STATUS,
  fieldsOf,
  isBalanceExhausted,
  providerSaidWhen,
} from "./failure-classify.ts";
import type { FailureFields, FailureLike, LlmFailureLike } from "./failure-classify.ts";
import { providerExcluded } from "./prefire.ts";

/** 本模块用到的日志三档（`RescueLog` 结构上满足它）。 */
export interface RetryLog {
  readonly info: (message: string) => void;
  readonly warn: (message: string) => void;
  readonly error: (message: string) => void;
}

/** 请求级阶梯要的那几件状态。 */
export interface RequestRetryDeps {
  readonly config: () => SentinelSettings;
  readonly log: RetryLog;
  /** 每个会话已经补发过几次：跨请求累积，`idle` 时清零，容量按 LRU 封顶。 */
  readonly retries: Map<string, number>;
  /** 宿主定时器投影（`ctx.timer.timeout`）；缺席时本阶梯不代等，请求按终态收束。 */
  readonly timeout?: (callback: () => void, delayMs: number) => unknown;
}

/** 从 `agent/request-finish` 载荷里取出的那几位。 */
interface LadderInput {
  readonly sessionId: string;
  readonly provider: string;
  readonly failure: LlmFailureLike;
  readonly retryPolicy: unknown;
  readonly providerRetryAfterMs: number | undefined;
  readonly signal: AbortSignal | undefined;
}

/** 官方 `normal` 策略是否已经覆盖这个码。
 *
 *  载荷来自未类型化的 waterfall 监听接口，这里只探官方 `ResolvedRetryPolicy` 里真正要用的两位
 *  （`mode` 与 `retryableCodes`），探不出就当官方不接手。`always` 模式**不算**独占：它先把
 *  决定权交给下游（`settleDownstream(next)`），下游不接时它也不接，本阶梯正好是最后一级。 */
export function hostOwnsRetry(policy: unknown, failure: LlmFailureLike): boolean {
  if (!isRecord(policy) || policy["mode"] !== "normal") {
    return false;
  }
  const codes: unknown = policy["retryableCodes"];
  const code: unknown = fieldOf(failure, "code");
  if (!Array.isArray(codes) || typeof code !== "string" || code === "") {
    return false;
  }
  return codes.some((row: unknown) => row === code);
}

/** QUOTA 码单独成判：它同时是「额度到了」与「分钟限速」的外衣，只有证据能分开。
 *  窗口型额度答「等一会儿再发同一个请求更好」，所以配额窗口措辞在请求级算数。 */
function quotaRetryWorthy(fields: FailureFields): boolean {
  if (RATE_LIMIT_TEXT.test(fields.text) || providerSaidWhen(fields.retryAfterMs)) {
    return true;
  }
  if (isBalanceExhausted(fields.text)) {
    return false;
  }
  return fields.status === 429 || QUOTA_WINDOW_TEXT.test(fields.text);
}

/** 非 QUOTA 码：显式限速先于账单措辞，408/425 与 429 同档，其余瞬时形状交回官方。 */
function plainRetryWorthy(fields: FailureFields): boolean {
  if (fields.status === 429 || fields.code === "RATE_LIMIT") {
    return true;
  }
  if (isBalanceExhausted(fields.text)) {
    return false;
  }
  if (RATE_LIMIT_TEXT.test(fields.text)) {
    return true;
  }
  if (fields.status !== undefined && TRANSIENT_STATUS.has(fields.status)) {
    return true;
  }
  if (fields.status === BILLING_STATUS) {
    return false;
  }
  return QUOTA_WINDOW_TEXT.test(fields.text) || providerSaidWhen(fields.retryAfterMs);
}

/** 这一次失败值不值得**请求级**原地重发。范围收在限速族。 */
export function isRequestRetryWorthy(failure: FailureLike): boolean {
  if (!isRecord(failure)) {
    return false;
  }
  const fields = fieldsOf(failure);
  if (PERMANENT_CODES.has(fields.code) || fields.status === 401 || fields.status === 403) {
    return false;
  }
  return fields.code === "QUOTA" ? quotaRetryWorthy(fields) : plainRetryWorthy(fields);
}

/** 官方不接、且失败值得重发时，本阶梯才接手。 */
export function pluginLadderWorthy(policy: unknown, failure: LlmFailureLike): boolean {
  return isRequestRetryWorthy(failure) && !hostOwnsRetry(policy, failure);
}

/** 第 n 档退避：超出档位取最后一档；空表落到封顶值（那张表是常量，空表只是形状上的保护）。 */
function ladderPick(count: number): number {
  let pickedMs = DEFAULT_REQUEST_RETRY_BACKOFF_CAP_MS;
  let steps = 0;
  for (const stepMs of DEFAULT_REQUEST_RETRY_BACKOFF_MS) {
    pickedMs = stepMs;
    steps += 1;
    if (steps > count) {
      break;
    }
  }
  return pickedMs;
}

/** 这一次重试该等多久（毫秒）；`null` = 提供方要求的等待超过封顶，请求按终态收束。
 *  `Retry-After` 优先于固定阶梯：429 带 120s 时若仍按 2s 重发，等于对着限流窗口继续砸。 */
export function requestBackoffMs(
  count: number,
  providerRetryAfterMs: number | undefined,
): number | null {
  if (!providerSaidWhen(providerRetryAfterMs)) {
    return ladderPick(count);
  }
  return providerRetryAfterMs > DEFAULT_REQUEST_RETRY_BACKOFF_CAP_MS ? null : providerRetryAfterMs;
}

/** 一次可中止的等待：到点回 false，被中止回 true。 */
async function sleepWithAbort(
  timeout: (callback: () => void, delayMs: number) => unknown,
  signal: AbortSignal | undefined,
  delayMs: number,
): Promise<boolean> {
  if (signal?.aborted === true) {
    return true;
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const holder = {
    stop: (): void => undefined,
    detach: (): void => undefined,
  };
  let settled = false;
  const finish = (aborted: boolean): void => {
    if (settled) {
      return;
    }
    settled = true;
    holder.detach();
    holder.stop();
    resolve(aborted);
  };
  const raw = timeout((): void => {
    finish(false);
  }, delayMs);
  if (typeof raw === "function") {
    holder.stop = (): void => {
      Reflect.apply(raw, undefined, []);
    };
  }
  if (signal !== undefined) {
    const onAbort = (): void => {
      finish(true);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    holder.detach = (): void => {
      signal.removeEventListener("abort", onAbort);
    };
  }
  const aborted = await promise;
  return aborted;
}

/** 官方 `next()` 的收窄：只有 `{kind:"retry"}` 算下游已经接手，`beforeResend` 原样保留。 */
function nextOf(raw: unknown): () => Promise<RequestFinishAction> {
  if (typeof raw !== "function") {
    return () => Promise.resolve(undefined);
  }
  return async (): Promise<RequestFinishAction> => {
    const action: unknown = await Reflect.apply(raw, undefined, []);
    let result: RequestFinishAction;
    if (isRecord(action) && action["kind"] === "retry") {
      const { beforeResend } = action;
      result =
        typeof beforeResend === "function"
          ? {
              kind: "retry",
              beforeResend: async (): Promise<void> => {
                await Reflect.apply(beforeResend, action, []);
              },
            }
          : { kind: "retry" };
    }
    return result;
  };
}

/** 先问下游：它已经重试就原样采纳，它抛错按「无决策」继续（本阶梯还要接手）。 */
async function settleDownstream(
  deps: RequestRetryDeps,
  next: () => Promise<RequestFinishAction>,
): Promise<RequestFinishAction | null> {
  try {
    return (await next()) ?? null;
  } catch (error) {
    // gates-allow: [silent-catch] 下游抛错按「无决策」继续：本阶梯还要接手，直接 return 会跳过整段
    deps.log.error(`[sentinel] downstream request-finish recovery failed: ${String(error)}`);
    return null;
  }
}

/** 载荷收窄：会话 id 与 failure 面缺一不可，其余位按「没给」处理。 */
function ladderInputOf(raw: unknown): LadderInput | null {
  const agent: unknown = fieldOf(raw, "agent");
  const sessionId = sessionIdOf(fieldOf(agent, "session"));
  const reason: unknown = fieldOf(raw, "reason");
  const kind: unknown = fieldOf(reason, "kind");
  if (kind !== "error" && kind !== "aborted") {
    return null;
  }
  const failure: unknown = fieldOf(reason, "failure");
  if (sessionId === "" || !isRecord(failure)) {
    return null;
  }
  const callConfig: unknown = fieldOf(raw, "config");
  const provider: unknown = fieldOf(callConfig, "provider");
  const signal: unknown = fieldOf(raw, "signal");
  return {
    sessionId,
    provider: typeof provider === "string" ? provider : "",
    failure,
    retryPolicy: fieldOf(raw, "retryPolicy"),
    providerRetryAfterMs: fieldsOf(failure).retryAfterMs,
    signal: signal instanceof AbortSignal ? signal : undefined,
  };
}

/** 最后一级：官方放行之后按固定阶梯补发同一个请求。 */
async function ladderStep(
  deps: RequestRetryDeps,
  input: LadderInput,
): Promise<{ readonly kind: "retry" } | null> {
  const count = deps.retries.get(input.sessionId) ?? 0;
  if (count >= DEFAULT_REQUEST_RETRY_MAX) {
    deps.log.info(
      `[sentinel] request retry ladder ended (${input.sessionId}): retry limit reached`,
    );
    return null;
  }
  const delayMs = requestBackoffMs(count, input.providerRetryAfterMs);
  if (delayMs === null) {
    deps.log.info(
      `[sentinel] request retry ladder ended (${input.sessionId}): provider Retry-After exceeds ${String(DEFAULT_REQUEST_RETRY_BACKOFF_CAP_MS)}ms cap`,
    );
    return null;
  }
  const timer = deps.timeout;
  if (timer === undefined) {
    deps.log.warn(`[sentinel] request retry ladder skipped (${input.sessionId}): no timer service`);
    return null;
  }
  // 先占名额再等待：读-改-写不能跨过最长 30s 的 await，否则同一会话的两条在途请求会读到
  // 同一个计数、走同一档退避，后写覆盖前写（可能超过上限，也会让退避档位重复）。
  const reserved = count + 1;
  lruPut(deps.retries, input.sessionId, reserved);
  deps.log.info(
    `[sentinel] request retry scheduled (${input.sessionId}) in ${String(delayMs)}ms (${String(reserved)}/${String(DEFAULT_REQUEST_RETRY_MAX)})`,
  );
  const aborted = await sleepWithAbort(timer, input.signal, delayMs);
  if (aborted) {
    // 等待期间被取消：这次没有补发，名额退回（仅当没有后来者覆盖时）。
    if (deps.retries.get(input.sessionId) === reserved) {
      lruPut(deps.retries, input.sessionId, count);
    }
    deps.log.info(`[sentinel] request retry ladder ended (${input.sessionId}): turn aborted`);
    return null;
  }
  return { kind: "retry" };
}

/** `agent/request-finish` 的监听体：唯一能交回 `{kind:"retry"}` 的出口在本阶梯，其余一律让出。 */
export async function handleRequestFinish(
  deps: RequestRetryDeps,
  raw: unknown,
  nextRaw: unknown,
): Promise<RequestFinishAction> {
  const next = nextOf(nextRaw);
  const input = ladderInputOf(raw);
  const letDownstream = async (): Promise<RequestFinishAction> =>
    (await settleDownstream(deps, next)) ?? undefined;
  if (input === null) {
    return letDownstream();
  }
  const config = deps.config();
  if (!config.rescueEnabled || providerExcluded(config, input.provider)) {
    return letDownstream();
  }
  if (!pluginLadderWorthy(input.retryPolicy, input.failure)) {
    return letDownstream();
  }
  const downstream = await settleDownstream(deps, next);
  if (downstream !== null) {
    return downstream;
  }
  // 阶梯的 `null` 是「这次不重试」，对外必须落成 `undefined`（官方契约里没这条记录）。
  return (await ladderStep(deps, input)) ?? undefined;
}
