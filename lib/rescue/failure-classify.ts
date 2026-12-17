// lib/rescue/failure-classify.ts —— 回合级失败分类：这次失败之后还能不能把会话接着跑。
//
// 只回答一个问题：**会话还有没有救**。请求级的问题（这次请求值不值得重发、退避多久）
// 住在 `request-retry.ts`，两处判的不是同一件事：
//   - 一次 429 在请求级值得重试，重试耗尽之后回合级仍可能「可以续跑」；
//   - 一次 AUTH 在两级都不可救，续跑只会让用户再看到同一条错误。
//
// 取向是**宁可不动**：判成不可恢复只是少一次自动续跑；判成可恢复却连撞同一堵墙会反复
// 烧掉用户额度。所以每个拿不准的支路都落在不可恢复。
//
// 负向知识（永久码、认证状态、余额措辞）与限速措辞只在这里写一份，`request-retry.ts` 直接取用：
// 同一份载荷按调用路径给出相反答案，是这条链路最贵的一种错。
//
// 请求级独占的那条判据是**配额窗口**措辞（`QUOTA_WINDOW_TEXT`）：它问的是「等一会儿再发同
// 一个请求会不会更好」，窗口型额度答「会」；回合级问的是「值不值得重开一个回合」，只有额度字样
// 而没有其它证据时仍按保守判永久。

import type { LlmFailure } from "@deepseek-ai/dsh-llm";
import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";

/** 分类入参：官方 `LlmFailure` 的宽松投影（进程外的适配器可能缺字段）。 */
export type LlmFailureLike = Partial<LlmFailure>;
/** 分类入参全集：`agent/error` 的 `error` 位剥壳之后可能是任意形状甚至缺失。 */
export type FailureLike = LlmFailureLike | null | undefined;

/** 分类结论。`reason` 是给人看的归因串，日志与测试按它读，不另设枚举。 */
export interface FailureVerdict {
  readonly resumable: boolean;
  readonly reason: string;
}

/** 重发也不可能变好的错误码：问题出在**请求本身**（凭据、参数、上下文超限、没有适配器）。
 *  续跑会原样再撞一次，白烧一轮。 */
export const PERMANENT_CODES: ReadonlySet<string> = new Set([
  "CONTEXT_WINDOW_EXCEEDED",
  "AUTH",
  "INVALID_CREDENTIAL",
  "MISSING_CREDENTIAL",
  "INVALID_REQUEST",
  "INVALID_ARGS",
  "NO_ADAPTER",
  "INVALID_MODEL_CONTEXT",
  "INVALID_PREPARED_CALL",
]);

/** 官方码表里明确标为可重试的那一组（`LLM_FAILURE_CODES` 的 `retryChoice: true`）。 */
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "RATE_LIMIT",
  "SERVER",
  "TIMEOUT",
  "TRANSPORT",
  "EMPTY_RESPONSE",
  "INVALID_TOOL_ARGUMENTS",
  "STREAM_CLOSED",
  "MALFORMED_RESPONSE",
]);

/** 连接层的 errno：官方码表里没有这一族（适配器通常早已翻成 `TRANSPORT`），但把原错直接
 *  包进 `agent/error` 的路径会把它原样带出来，那时按「链路抖了一下」处理。 */
const CONNECTION_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** 请求超时 / 连接过早结束：语义上是「再来一次可能就好」。 */
export const TRANSIENT_STATUS: ReadonlySet<number> = new Set([408, 425]);
/** 计费失败：余额问题不会因为重跑而消失。 */
export const BILLING_STATUS = 402;
/** 服务端错误的下沿。 */
const SERVER_STATUS_MIN = 500;
/** 归因串里回显用户可读文本时的截断长度。 */
const REASON_TEXT_MAX = 80;

/** 额度耗尽类措辞：账号层面的事，续跑无用。 */
const BALANCE_TEXT =
  /\binsufficient[\s_-]+(?:quota|balance|credits?)\b|\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b|\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/iu;
/** 限速类措辞：模型侧瞬时限流，等一会儿可能就好。 */
export const RATE_LIMIT_TEXT = /rate[\s_.-]*limit|throttl|too many (?:requests?|busy)/iu;
/** 配额窗口措辞（分钟 / 吞吐型额度的说法）。**只在请求级**用：那里问的是「等一会儿再发同
 *  一个请求会不会更好」，窗口型额度答「会」；回合级不认这一条，见文件头。 */
export const QUOTA_WINDOW_TEXT =
  /\bquota[\s_-]*(?:exceeded|exhausted|reached|limit)\b|\busage[\s_-]+limit\b/iu;
/** 适配器把「模型没给出可用的结束原因」翻成的一句话。 */
const UNRECOGNIZED_FINISH_REASON = /unrecognized finish reason/iu;
/** 模型返回了空正文。 */
const EMPTY_RESPONSE_TEXT = /empty[\s_.-]*respons/iu;
/** 连接层措辞（原错没带 `code` 位、只在 message 里露形时的同一条判据）。 */
const CONNECTION_TEXT =
  /\b(?:socket hang up|fetch failed|other side closed|network error|connection (?:reset|refused|closed|aborted))/iu;

/** 失败对象的读取位。`retryAfterMs` 是提供方自己说的「什么时候再来」。 */
export interface FailureFields {
  readonly code: string;
  readonly message: string;
  readonly status: number | undefined;
  readonly text: string;
  readonly retryAfterMs: number | undefined;
}

function strOf(raw: unknown): string {
  return typeof raw === "string" ? raw : "";
}

function statusOf(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

/** `providerRetryAfterMs` 的宽松读取：非有限值按「没给」。 */
function retryAfterOf(failure: Record<string, unknown>): number | undefined {
  const raw = failure["providerRetryAfterMs"];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

/** 把宽松入参摊成读取位。三条读法（回合级、请求级、限速观察）对同一份载荷必须给出同一个
 *  `text`：负向知识就是在这份文本上判的。 */
export function fieldsOf(failure: Record<string, unknown>): FailureFields {
  const code = strOf(failure["code"]);
  const message = strOf(failure["message"]);
  const status = statusOf(failure["status"]);
  const retryAfterMs = retryAfterOf(failure);
  return { code, message, status, text: message.trim(), retryAfterMs };
}

/** 提供方自己说的再来时刻：只收有限正数（`Retry-After: 0` 与 `NaN` 都不是「等一会儿」）。 */
export function providerSaidWhen(retryAfterMs: number | undefined): retryAfterMs is number {
  return typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0;
}

/** 余额耗尽：账号层面的事，两级都判不可救。 */
export function isBalanceExhausted(text: string): boolean {
  return BALANCE_TEXT.test(text);
}

/** 归因串的回显片段：空白压平，过长截断。 */
function excerptOf(text: string): string {
  const flat = text.replaceAll(/\s+/gu, " ").trim();
  return flat.length > REASON_TEXT_MAX ? `${flat.slice(0, REASON_TEXT_MAX)}…` : flat;
}

/** 额度类失败的分支：限速字样、提供方给的 `Retry-After`、429 都算可恢复；余额耗尽不可恢复。 */
function quotaVerdict(fields: FailureFields, retryAfterMs: number | undefined): FailureVerdict {
  if (BALANCE_TEXT.test(fields.text)) {
    return { resumable: false, reason: "quota: balance-exhausted" };
  }
  if (RATE_LIMIT_TEXT.test(fields.text)) {
    return { resumable: true, reason: "quota: rate-limit" };
  }
  if (retryAfterMs !== undefined) {
    return { resumable: true, reason: "quota: provider-retry-after" };
  }
  if (fields.status === 429) {
    return { resumable: true, reason: "quota: http-429" };
  }
  return { resumable: false, reason: "quota: unknown" };
}

/** 适配器措辞分支：只有「模型侧没给出可用结果」这一类才算可恢复。 */
function adapterVerdict(fields: FailureFields): FailureVerdict {
  if (UNRECOGNIZED_FINISH_REASON.test(fields.message)) {
    return { resumable: true, reason: "adapter: unrecognized-finish-reason" };
  }
  if (EMPTY_RESPONSE_TEXT.test(fields.message)) {
    return { resumable: true, reason: "adapter: empty-response" };
  }
  return {
    resumable: false,
    reason: `unclassified: ${excerptOf(fields.code || fields.message) || "empty"}`,
  };
}

/** 有码时的判定链：永久码 → QUOTA → 鉴权 → 官方可重试码 → 交回下一层。 */
function codeVerdict(
  fields: FailureFields,
  retryAfterMs: number | undefined,
): FailureVerdict | null {
  const { code, status } = fields;
  if (PERMANENT_CODES.has(code)) {
    return { resumable: false, reason: `permanent-code: ${code}` };
  }
  if (code === "QUOTA") {
    return quotaVerdict(fields, retryAfterMs);
  }
  if (status === 401 || status === 403) {
    return { resumable: false, reason: `auth: http-${String(status)}` };
  }
  if (TRANSIENT_CODES.has(code)) {
    return { resumable: true, reason: `transient-code: ${code}` };
  }
  if (CONNECTION_CODES.has(code)) {
    return { resumable: true, reason: `connection: ${code}` };
  }
  return null;
}

/** 没有可用码（或码不认识）时按状态码与措辞判。 */
function statusVerdict(fields: FailureFields): FailureVerdict | null {
  const { status, text } = fields;
  if (BALANCE_TEXT.test(text)) {
    return { resumable: false, reason: "balance-exhausted" };
  }
  if (status === 429) {
    return { resumable: true, reason: "http-429" };
  }
  if (RATE_LIMIT_TEXT.test(text)) {
    return { resumable: true, reason: "rate-limit-text" };
  }
  if (status !== undefined && TRANSIENT_STATUS.has(status)) {
    return { resumable: true, reason: `http-${String(status)}` };
  }
  if (status === BILLING_STATUS) {
    return { resumable: false, reason: "billing: http-402" };
  }
  if (status !== undefined && status >= SERVER_STATUS_MIN) {
    return { resumable: true, reason: `server: http-${String(status)}` };
  }
  if (CONNECTION_TEXT.test(text)) {
    return { resumable: true, reason: "connection-text" };
  }
  return null;
}

/** 分类入口。入参不是对象时判 `not-a-failure`：那是「读不到失败面」，不是「失败可恢复」。 */
export function classifyFailure(failure: FailureLike): FailureVerdict {
  if (!isRecord(failure)) {
    return { resumable: false, reason: "not-a-failure" };
  }
  const fields = fieldsOf(failure);
  const retryAfterMs = providerSaidWhen(fields.retryAfterMs) ? fields.retryAfterMs : undefined;
  const verdict = codeVerdict(fields, retryAfterMs) ?? statusVerdict(fields);
  return verdict ?? adapterVerdict(fields);
}
