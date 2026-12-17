// 经验总线的领域核心：写入、度量与衰减三段闭环都在这里（纯 TS，宿主依赖只从端口进来）。
//
//   写入 —— 规则、经验流水与会话记录同住一份 SQLite（lib/lessons/lesson-db.ts）；达 promoteThreshold
//           的同类经验归并为候选规则卡，正文由分类模板按当前语言起草（lib/lessons/messages.ts；
//           已落库的正文是用户数据，永不随语言改写）。
//   升级 —— **只有人工确认**（卡片 arm / reject），机器永不自动 armed。
//   度量 —— armed 后三个计数器回答三个不同的问题，彼此不可互替：
//           violation   规则场景再被触发且被违反（复发，规则无效的信号）；
//           suppressed  规则场景再被触发且被遵守（规则起效的信号，也是复发率唯一合法的分母项）；
//           samples     规则在场且会话未违规的暴露会话数（度量曝光，不是正确性，绝不进分母）。
//   衰减 —— 复发率裁决只用真实证据（violation+suppressed）；armed 超 decayDays 且两个计数双零
//           判「不可判定」（机器无从裁定），保留 armed 交人工。

import { randomUUID } from "node:crypto";

import { deriveProjectKey, errorText, isRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import { DEFAULT_PROMOTE_THRESHOLD, DEFAULT_REVIVE_THRESHOLD } from "../core/defaults.ts";
import { DEFAULT_DECAY, decayVerdict } from "./decay-policy.ts";
import type { DecayPolicy } from "./decay-policy.ts";
import type {
  LessonsLog,
  RulesPersistedHook,
  RulesRepository,
  RulesWriteOutcome,
} from "./lesson-db.ts";
import { MAX_DIGEST_KEYS, MAX_DIGEST_KEY_CHARS, MAX_SOURCES } from "./lesson-schema.ts";
import type {
  LessonRecord,
  RuleCard,
  RuleEvidence,
  RuleOrigin,
  RuleStatus,
} from "./lesson-schema.ts";
import type { SentinelLessonMessages } from "./messages.ts";
import {
  normalizeSignature,
  ruleKey,
  stableRuleKey,
  stableSignatureFor,
} from "./rule-signature.ts";
import type { RuleActionView, RuleRemoteActionView } from "./rules-shape.ts";
import { draftStatement } from "./statement-draft.ts";

const LOG_PREFIX = "[sentinel]";

/** 规则正文字符上限的硬顶：超过它的一律按上限截，不写进库。 */
const MAX_STATEMENT_CHARS_CAP = 100_000;

/** 规则正文的默认写入上限（字符）：armed 正文整段注入提示词。 */
export const DEFAULT_MAX_STATEMENT_CHARS = 4000;

/** 复盘阈值上限：恢复/驳回复现的判定不该出现两位数阈值。 */
const REVIVE_THRESHOLD_CAP = 20;

/** CAS 重放上限：用满仍冲突就交回 persist-failed，不无限重试。 */
const CAS_RETRY_LIMIT = 3;

/** 提炼建卡的来源标记（与 report 的 source 走同一套归一）。 */
const LESSONS_DIGEST_SOURCE = "lessons-digest";

/** 来源串缺失时的默认值（人写规则 / 外部上报都可能不带 source）。 */
const FALLBACK_LESSON_SOURCE = "manual";

/** 来源串的长度上限：来源是分类标签，不是自由文本。 */
const MAX_LESSON_SOURCE_CHARS = 64;

/** 待重试流水键的短期窗口：超过这个时长还没重试成功就重新落一条。 */
const PENDING_LEDGER_TTL_MS = 10 * 60_000;
/** 待重试流水键的容量上限：失败面再大也不让内存无界增长。 */
const PENDING_LEDGER_CAP = 64;
/** 已计曝光会话的容量上限（持久层缺席时保证幂等）。 */
const EXPOSED_SESSIONS_CAP = 1024;

/** 人工动作被拒的两种正文原因（字面量在返回类型与两处 return 之间共用）。 */
const ACTION_NO_STATEMENT = "no-statement";
const ACTION_TOO_LONG = "too-long";
/** 查无此卡与写失败的两种回执（可信与不可信两种读法下都可能出现）。 */
const OUTCOME_NOT_FOUND = "not-found";
const OUTCOME_PERSIST_FAILED = "persist-failed";

/** 删除动作的两个拒绝值（与其它动作的值域分开取名，避免与 missing 混读）。 */
const DELETE_MISSING = "delete-missing";
const DELETE_FORBIDDEN = "delete-forbidden";

// ── 卡片的工作副本 ───────────────────────────────────────────────────────

/** 卡片在 commit 里的可变副本：端口交回的卡是只读的，改动先落在副本上，写盘前再交回。 */
type Card = { -readonly [Key in keyof RuleCard]: RuleCard[Key] };

/** 规则卡容量淘汰次序：已归档/已拒绝先走，其次已降级、候选，armed 最后。 */
const EVICT_RANK: Readonly<Record<RuleStatus, number>> = {
  archived: 0,
  rejected: 1,
  demoted: 2,
  candidate: 3,
  armed: 4,
};

/** 一张卡在规则库里的载荷字节数（与落库的 JSON 同形）。 */
function cardBytes(card: RuleCard): number {
  return Buffer.byteLength(JSON.stringify(card), "utf8");
}

/** 同档同时间卡的定序：直接按码元比较 id，不依赖区域设置。 */
function compareCardId(left: Card, right: Card): number {
  return Number(left.id > right.id) - Number(left.id < right.id);
}

/** 按容量上限淘汰卡片（原地改表）：同档先淘汰最久未变的，仍同则按 id 定序；上限为 0 不动。 */
function pruneCards(cards: Card[], maxBytes: number): number {
  if (maxBytes <= 0) {
    return 0;
  }
  let total = 0;
  for (const card of cards) {
    total += cardBytes(card);
  }
  if (total <= maxBytes) {
    return 0;
  }
  const ordered = cards.toSorted((left, right) => {
    const rank = EVICT_RANK[left.status] - EVICT_RANK[right.status];
    if (rank !== 0) {
      return rank;
    }
    if (left.updatedAt !== right.updatedAt) {
      return left.updatedAt - right.updatedAt;
    }
    return compareCardId(left, right);
  });
  let evicted = 0;
  for (const card of ordered) {
    if (total <= maxBytes) {
      break;
    }
    cards.splice(cards.indexOf(card), 1);
    total -= cardBytes(card);
    evicted += 1;
  }
  return evicted;
}

/** 只读卡 → 可变副本：数组字段各拷一份，避免直接改到端口手里的缓存。 */
function mutableCopy(card: RuleCard): Card {
  return {
    ...card,
    sources: [...card.sources],
    evidence: [...card.evidence],
    ...(card.digestKeys === undefined ? {} : { digestKeys: [...card.digestKeys] }),
  };
}

// ── 对外形状 ─────────────────────────────────────────────────────────────

/** 一次上报在总线上的回执：`ok=false` 表示这次改动没进规则库。 */
export interface ReportReceipt {
  readonly ok: boolean;
  /** 写失败时的原因码（目前只有 rules-not-persisted 一种）。 */
  readonly reason?: string;
  /** armed 规则本次复发时的卡片快照。 */
  readonly violationOf?: RuleCard;
  /** 本次新建或累积到的候选卡（只有 candidate 两条路带这一位）。 */
  readonly candidate?: RuleCard;
  /** 候选卡是否已达到升级阈值（电平，不是边沿）。 */
  readonly ready?: boolean;
  /** 本次上报是否正好越过升级阈值（边沿：同一阈值只发生一次）。 */
  readonly justReady?: boolean;
}

/** 规则写失败的原因码：调用方据此提示「这次没存住，可重试」。 */
export const PERSIST_FAILED = "rules-not-persisted";

/** 会话结束的度量回执：`accounted` 表示规则库这一刻已有结论（含「没有要写的计数」），
 *  记录只能在这一刻结清；`written` 表示真写回了卡。 */
export interface SettleAccount {
  readonly accounted: boolean;
  readonly written: boolean;
  /** 记录已被别的进程结算：本进程无需再写，也不该重试同一笔。 */
  readonly consumed?: boolean;
}

/** 人工动作的结果：每一种都对应调用方一种回显。 */
export type RuleActionResult =
  | "persisted"
  | "not-found"
  | "persist-failed"
  | "invalid-statement"
  | "statement-too-long"
  | "invalid-status"
  | "unchanged";

/** 提炼/人工补录建卡的回执：`persisted=false` 表示库里的那一行原样没动。 */
export interface CandidateReceipt {
  readonly card: RuleCard;
  readonly persisted: boolean;
  /** 同一批差评已经在这张卡上计过一次（本次只补 cwd 或批次键）。 */
  readonly duplicate?: boolean;
}

/** 会话结束的度量输入：违规/遵守两份规则 id 集合 + 是否计入曝光。 */
export interface SessionSettleInput {
  readonly project: string;
  readonly violated: ReadonlySet<string>;
  readonly passed: ReadonlySet<string>;
  readonly sessionId?: string;
  /** 这次会话结束要不要给每条 armed 规则记一次曝光（同一会话只记一次）。 */
  readonly countExposure?: boolean;
  /** 与规则计数落在同一个事务里的结束钩子（记录落定）。 */
  readonly onPersisted?: () => void;
}

/** 提炼补录的一次规则候选（每一批差评带同一个批次键）。 */
export interface CandidateInput {
  readonly project: string;
  readonly category: string;
  readonly signature: string;
  readonly statement: string;
  readonly detail: string;
  readonly source?: string;
  readonly cwd?: string;
  /** 批次幂等键：同一批差评重复提炼时只计一次。 */
  readonly digestKey?: string;
}

/** 构造参数：端口之外的一切都由调用方决定（本文件不读 settings）。 */
export interface StoreOptions {
  readonly rules: RulesRepository;
  readonly lessons: LessonsLog;
  readonly messages: () => SentinelLessonMessages;
  readonly now?: () => number;
  /** 规则卡总容量上限（字节，按保存前每张卡的 JSON 载荷 UTF-8 字节合计）：0 = 不设上限。 */
  readonly maxLessonsBytes?: number;
  readonly maxStatementChars?: number;
  readonly promoteThreshold?: number;
  readonly demoteThreshold?: number;
  readonly demoteMinSamples?: number;
  readonly demoteRatio?: number;
  readonly decayDays?: number;
  readonly reviveThreshold?: number;
}

/** 可调阈值与正文上限的集合（configure 的入参形状）。 */
export type StoreTunables = Partial<
  Pick<
    StoreOptions,
    | "promoteThreshold"
    | "demoteThreshold"
    | "demoteMinSamples"
    | "demoteRatio"
    | "decayDays"
    | "maxLessonsBytes"
    | "maxStatementChars"
    | "reviveThreshold"
  >
>;

/** cwd → 项目桶。派生本体在 shared 的 project-key，本包只留自己的导出名。 */
export function deriveProject(cwd: unknown): string {
  return deriveProjectKey(cwd);
}

// ── 阈值归一 ─────────────────────────────────────────────────────────────

/** 小数阈值归一：只收 number，非法用默认值，越界收到该侧边界。 */
function bounded(value: unknown, fallback: number, min: number, cap: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(cap, Math.max(min, value));
}

/** 整数阈值归一（阈值不是小数）。 */
function boundedInt(value: unknown, fallback: number, min: number, cap: number): number {
  return Math.floor(bounded(value, fallback, min, cap));
}

/** 可选非空字符串：空串与空白串一律视为「没有这一位」。 */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** 来源串归一：去空白、截断、缺失时取默认值（来源是分类标签，不是自由文本）。 */
function normalizeSource(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "") {
    return FALLBACK_LESSON_SOURCE;
  }
  return text.length <= MAX_LESSON_SOURCE_CHARS ? text : text.slice(0, MAX_LESSON_SOURCE_CHARS);
}

/** 提炼幂等键：非空字符串且不超过上限。超限的键宁可当作没有——它会进证据并被整卡序列化。 */
function digestKeyOf(value: unknown): string | undefined {
  const key = nonEmptyString(value);
  return key !== undefined && key.length <= MAX_DIGEST_KEY_CHARS ? key : undefined;
}

/** 卡上是否已经记过这个批次键：卡上键先判（保留更久），证据键覆盖存量卡。 */
function hasDigestKey(card: RuleCard, digestKey: string): boolean {
  return (
    card.digestKeys?.includes(digestKey) === true ||
    card.evidence.some((row) => row.digestKey === digestKey)
  );
}

/** 把新批次键追加到卡上并裁到上限；调用方已确认它不是重复键。 */
function rememberDigestKey(card: Card, digestKey: string): void {
  card.digestKeys = [...(card.digestKeys ?? []), digestKey].slice(-MAX_DIGEST_KEYS);
}

/** 旧卡只把键写在证据里：重复命中时把它回填到卡上，避免证据窗口一过就丢失幂等。 */
function backfillDigestKey(card: Card, digestKey: string): boolean {
  if (card.digestKeys?.includes(digestKey) === true) {
    return false;
  }
  rememberDigestKey(card, digestKey);
  return true;
}

/** 只在卡上还没有 cwd 时补写；返回值就是「这一笔是否需要落盘」。 */
function fillCwd(card: Card, cwd: string | undefined): boolean {
  if (cwd === undefined || card.cwd !== undefined) {
    return false;
  }
  card.cwd = cwd;
  return true;
}

/** 证据行组装：发生折叠时把原始签名（路径/命令行）随证据落下，键只管汇聚。 */
function evidenceRow(
  ts: number,
  source: string,
  detail: string,
  raw: string,
  folded: string,
): RuleEvidence {
  return { ts, source, detail, ...(raw === folded ? {} : { signature: raw }) };
}

/** 这条上报是不是「判据看不见、要人拍板」。只认上报方显式打的布尔 true。 */
function needsUserConfirmationOf(rec: LessonRecord): boolean {
  return isRecord(rec.evidence) && rec.evidence["needsUserConfirmation"] === true;
}

/** 一次经验流水里的身份键：用于「规则库写失败 → 调用方重试」这条窄路上的去重。 */
function lessonLedgerKey(rec: LessonRecord): string {
  return JSON.stringify([
    rec.project,
    rec.category,
    rec.signature,
    rec.sessionId ?? "",
    rec.turn ?? "",
    rec.detail,
  ]);
}

// ── 内部形状 ─────────────────────────────────────────────────────────────

/** commit 的改动计划：write=false 表示没有要写到磁盘的改动（不写盘，也不算失败）。 */
interface Planned<Value> {
  readonly value: Value;
  readonly write: boolean;
}

/** commit 的回执。`trustworthy=false` 表示这一刻端口读不出可信值：此时「库里没有这张卡」
 *  无从判断，查找未命中的一律按 persist-failed 回执，绝不回 not-found。 */
interface Committed<Value> {
  readonly ok: boolean;
  readonly value: Value;
  readonly trustworthy: boolean;
  /** 记录已被别的进程取走：本次写回整体回滚，但这一笔不该再重试。 */
  readonly consumed?: boolean;
}

/** report 一次改动的种类：决定回执挂 violationOf 还是 candidate/ready。 */
type ReportPlanKind = "created" | "candidate" | "violation" | "settled";

interface ReportPlan {
  readonly kind: ReportPlanKind;
  readonly card: RuleCard;
  /** 本次改动前的累计观察数：justReady 的边沿判据要拿它比阈值。 */
  readonly previousOccurrences?: number;
}

/** 一次经验在写入侧的全部要素：键用的签名（已折叠）、证据用的原始签名、补 cwd 用的目录。 */
interface Observation {
  readonly rec: LessonRecord;
  readonly now: number;
  readonly rawSignature: string;
  readonly signature: string;
  readonly cwd?: string | undefined;
}

/** 开卡参数：阈值归并（report 首报）与提炼补录（addCandidate）共用。 */
interface CandidateSeed {
  readonly project: string;
  readonly category: string;
  readonly signature: string;
  readonly statement: string;
  readonly maxStatementChars: number;
  readonly source: string;
  readonly detail: string;
  readonly rawSignature: string;
  readonly now: number;
  /** 这条经验发生的时间（证据与 lastSeenAt 用它，createdAt/updatedAt 用 now）。 */
  readonly seenAt: number;
  readonly digestKey?: string | undefined;
  readonly cwd?: string | undefined;
  readonly origin?: RuleOrigin | undefined;
}

/** 非删除动作的计划值域。 */
type ActionPlan =
  | "changed"
  | "missing"
  | typeof ACTION_NO_STATEMENT
  | typeof ACTION_TOO_LONG
  | "no-change";

/** 彻底删除的计划值域。 */
type DeletePlan = typeof DELETE_MISSING | typeof DELETE_FORBIDDEN | "changed";

/** 一次人工动作的入参（凑成对象是为了不让参数表随判据增长）。 */
interface ActionRequest {
  readonly id: string;
  readonly action: RuleActionView;
  readonly statement?: string | undefined;
  readonly now: number;
  readonly maxChars: number;
}

/** 新卡构造参数：两条建卡路径必须长出同一形状的卡。 */
interface NewCardArgs {
  readonly project: string;
  readonly category: string;
  readonly signature: string;
  readonly statement: string;
  readonly origin: RuleOrigin;
  readonly source: string;
  readonly evidence: RuleEvidence;
  readonly lastSeenAt: number;
  readonly now: number;
  readonly cwd?: string | undefined;
}

/** 规则卡骨架：状态一律 candidate，计数从 1/0 起步。 */
function newRuleCard(args: NewCardArgs): Card {
  return {
    id: `rule-${randomUUID()}`,
    project: args.project,
    category: args.category,
    signature: args.signature,
    statement: args.statement,
    status: "candidate",
    createdAt: args.now,
    updatedAt: args.now,
    occurrences: 1,
    sources: [args.source],
    violation: 0,
    suppressed: 0,
    samples: 0,
    recurrences: 0,
    lastSeenAt: args.lastSeenAt,
    evidence: [args.evidence],
    origin: args.origin,
    ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
  };
}

/** 一条经验 → 观察要素（签名折叠、cwd 归一在这里一次定死）。 */
/** 事件时间：只收「不晚于现在」的正数，其余回落到处理时刻。 */
function eventTsOf(value: number, now: number): number {
  return Number.isFinite(value) && value > 0 && value <= now ? value : now;
}

function observeLesson(rec: LessonRecord, now: number): Observation {
  const rawSignature = normalizeSignature(rec.signature);
  const cwd = nonEmptyString(rec.cwd);
  return {
    rec,
    now,
    rawSignature,
    signature: stableSignatureFor(rec.category, rawSignature),
    ...(cwd === undefined ? {} : { cwd }),
  };
}

/** 同键命中（工作数组里找可变副本）。 */
function cardByKey(cards: readonly Card[], key: string): Card | undefined {
  return cards.find((row) => ruleKey(row.project, row.category, row.signature) === key);
}

/** 一次 report 的回执：ok 之外只挂本次真正发生的那一件事。 */
function receiptFor(outcome: Committed<ReportPlan>, promoteAt: number): ReportReceipt {
  const { ok, value } = outcome;
  const { card } = value;
  const candidate = value.kind === "created" || value.kind === "candidate";
  const ready = ok && (value.kind === "created" ? promoteAt <= 1 : card.occurrences >= promoteAt);
  const justReady =
    ready &&
    (value.kind === "created"
      ? true
      : (value.previousOccurrences ?? 0) < promoteAt && card.occurrences >= promoteAt);
  return {
    ok,
    ...(ok ? {} : { reason: PERSIST_FAILED }),
    ...(value.kind === "violation" ? { violationOf: card } : {}),
    ...(candidate ? { candidate: card, ready, justReady } : {}),
  };
}

/** 人工改写的正文：非空 trim 才认（空/缺省 = 保留卡片原文）。 */
function trimmedStatement(statement: string | undefined): string | undefined {
  const trimmed = typeof statement === "string" ? statement.trim() : "";
  return trimmed === "" ? undefined : trimmed;
}

/** 直接剔出一批卡（工作数组是本次读取的副本，剔除只影响这份待写内容）。 */
function dropCards(cards: Card[], doomed: ReadonlySet<string>): void {
  for (let cursor = cards.length - 1; cursor >= 0; cursor -= 1) {
    const row = cards[cursor];
    if (row !== undefined && doomed.has(row.id)) {
      cards.splice(cursor, 1);
    }
  }
}

/** 状态是否还需要度量（只有 armed 有 violation/suppressed 两个计数器）。 */
function isArmed(card: Card): boolean {
  return card.status === "armed";
}

/** 允许被彻底删除的两种终态：其余状态先归档再删。 */
function deletable(card: Card): boolean {
  return card.status === "archived" || card.status === "rejected";
}

/** 连写的可读失败文案：错误对象只留消息，避免把整份栈写进日志。 */
function messageOf(error: unknown): string {
  return errorText(error);
}

/** 升级前把正文定下来：空正文与超上限都回拒绝码，通过则直接改写并回 null。 */
function armStatementOf(
  rule: Card,
  nextStatement: string | undefined,
  maxStatementChars: number,
): ActionPlan | null {
  const effective = nextStatement ?? rule.statement;
  if (effective.trim().length === 0) {
    return ACTION_NO_STATEMENT;
  }
  if (effective.length > maxStatementChars) {
    return ACTION_TOO_LONG;
  }
  if (nextStatement !== undefined) {
    rule.statement = nextStatement;
  }
  return null;
}

/** 改写正文的同一套判据：通过则直接改写并回 null。 */
function editStatementOf(
  rule: Card,
  nextStatement: string | undefined,
  maxStatementChars: number,
): ActionPlan | null {
  if (nextStatement === undefined) {
    return ACTION_NO_STATEMENT;
  }
  if (nextStatement.length > maxStatementChars) {
    return ACTION_TOO_LONG;
  }
  if (nextStatement === rule.statement) {
    return "no-change";
  }
  rule.statement = nextStatement;
  return null;
}

/** 人工动作落地：返回这次动作有没有真的改了卡。 */
function applyRuleAction(
  rule: Card,
  action: RuleActionView,
  statement: string | undefined,
  now: number,
  maxStatementChars: number,
): ActionPlan {
  const nextStatement = trimmedStatement(statement);
  if (action === "arm") {
    // 重复升级是同一动作的重放：再走一遍会把这次生命周期的度量清空。
    if (rule.status === "armed") {
      return "no-change";
    }
    const refused = armStatementOf(rule, nextStatement, maxStatementChars);
    if (refused !== null) {
      return refused;
    }
    rule.status = "armed";
    rule.armedAt = now;
    // arm 清零历史度量：复发/遵守/暴露三项属于这一次升级的生命周期。
    rule.violation = 0;
    rule.suppressed = 0;
    rule.samples = 0;
    rule.recurrences = 0;
    delete rule.lastViolationAt;
    delete rule.lastSuppressedAt;
  } else if (action === "reject") {
    rule.status = "rejected";
    rule.recurrences = 0;
  } else if (action === "demote") {
    rule.status = "demoted";
  } else if (action === "archive") {
    rule.status = "archived";
  } else if (action === "revive") {
    rule.status = "candidate";
    rule.recurrences = 0;
  } else {
    const refused = editStatementOf(rule, nextStatement, maxStatementChars);
    if (refused !== null) {
      return refused;
    }
  }
  rule.updatedAt = now;
  return "changed";
}

/** 在 commit 的工作数组上做一次人工动作：只有 changed 才写盘。 */
function planAction(cards: Card[], request: ActionRequest): Planned<ActionPlan> {
  const rule = cards.find((row) => row.id === request.id);
  if (rule === undefined) {
    return { value: "missing", write: false };
  }
  const applied = applyRuleAction(
    rule,
    request.action,
    request.statement,
    request.now,
    request.maxChars,
  );
  return applied === "changed"
    ? { value: "changed", write: true }
    : { value: applied, write: false };
}

/** 计划 → 回执：missing 的可信度决定「确实没有」还是「读不懂」。 */
function outcomeOf(planned: Committed<ActionPlan>): RuleActionResult {
  const { value } = planned;
  if (value === "missing") {
    return planned.trustworthy ? OUTCOME_NOT_FOUND : OUTCOME_PERSIST_FAILED;
  }
  if (value === ACTION_NO_STATEMENT) {
    return "invalid-statement";
  }
  if (value === ACTION_TOO_LONG) {
    return "statement-too-long";
  }
  if (value === "no-change") {
    return "unchanged";
  }
  return planned.ok ? "persisted" : OUTCOME_PERSIST_FAILED;
}

/** 删除计划：只对已归档/已拒绝的卡放行（候选/已升级先归档再删）。 */
function planDelete(cards: Card[], id: string): Planned<DeletePlan> {
  const rule = cards.find((row) => row.id === id);
  if (rule === undefined) {
    return { value: DELETE_MISSING, write: false };
  }
  if (!deletable(rule)) {
    return { value: DELETE_FORBIDDEN, write: false };
  }
  dropCards(cards, new Set([id]));
  return { value: "changed", write: true };
}

/** 删除计划 → 回执。 */
function deleteOutcomeOf(planned: Committed<DeletePlan>): RuleActionResult {
  if (planned.value === DELETE_MISSING) {
    return planned.trustworthy ? OUTCOME_NOT_FOUND : OUTCOME_PERSIST_FAILED;
  }
  if (planned.value === DELETE_FORBIDDEN) {
    return "invalid-status";
  }
  return planned.ok ? "persisted" : OUTCOME_PERSIST_FAILED;
}

// ── LessonStore ──────────────────────────────────────────────────────────

/** 规则库的总线：写入、度量、衰减三类调用都从这里进（端口注入，本文件不碰文件系统）。 */
export class LessonStore {
  private readonly rulesRepo: RulesRepository;
  private readonly lessonsLog: LessonsLog;
  private readonly messagesOf: () => SentinelLessonMessages;
  private readonly clock: () => number;
  private maxBytes: number;
  private statementCap: number;
  private promoteAt: number;
  private demoteAt: number;
  private demoteSamples: number;
  private demoteShare: number;
  private decayWindowDays: number;
  private reviveAt: number;
  /** 写失败的流水身份键 → 首次归一出的时间戳：同一条重试时既不重复追加、也不换 ts。 */
  private readonly pendingLedger = new Map<string, { ts: number; at: number }>();
  /** 本进程内已计曝光的 (会话, 项目)：持久层没有记录时覆盖重复结束边。 */
  private readonly exposedSessions = new Set<string>();
  /** 容量淘汰的串行队列：构造与改上限都在这里排队，CAS 冲突仍由 commit 自己重试。 */
  private capWork: Promise<void> = Promise.resolve();

  public constructor(options: StoreOptions) {
    this.rulesRepo = options.rules;
    this.lessonsLog = options.lessons;
    this.messagesOf = options.messages;
    this.clock = options.now ?? (() => Date.now());
    this.maxBytes = boundedInt(options.maxLessonsBytes, 0, 0, Number.MAX_SAFE_INTEGER);
    this.statementCap = boundedInt(
      options.maxStatementChars,
      DEFAULT_MAX_STATEMENT_CHARS,
      1,
      MAX_STATEMENT_CHARS_CAP,
    );
    this.promoteAt = boundedInt(
      options.promoteThreshold,
      DEFAULT_PROMOTE_THRESHOLD,
      1,
      Number.MAX_SAFE_INTEGER,
    );
    this.demoteAt = boundedInt(
      options.demoteThreshold,
      DEFAULT_DECAY.demoteThreshold,
      1,
      Number.MAX_SAFE_INTEGER,
    );
    this.demoteSamples = boundedInt(
      options.demoteMinSamples,
      DEFAULT_DECAY.demoteMinSamples,
      1,
      Number.MAX_SAFE_INTEGER,
    );
    this.demoteShare = bounded(options.demoteRatio, DEFAULT_DECAY.demoteRatio, 0.01, 1);
    this.decayWindowDays = boundedInt(
      options.decayDays,
      DEFAULT_DECAY.decayDays,
      1,
      Number.MAX_SAFE_INTEGER,
    );
    this.reviveAt = boundedInt(
      options.reviveThreshold,
      DEFAULT_REVIVE_THRESHOLD,
      2,
      REVIVE_THRESHOLD_CAP,
    );
    this.queueRuleCap();
  }

  /** 等容量淘汰队列跑完（测试与读路径用它对齐异步淘汰结果）。 */
  public async capSettled(): Promise<void> {
    await this.capWork;
  }

  // ── 设置项 ──────────────────────────────────────────────────────────────

  /** 设置接口改阈值走这里：只收合法值，非法值原样忽略（不把坏值带进判据）。 */
  public configure(tunables: StoreTunables): void {
    if (tunables.promoteThreshold !== undefined) {
      this.promoteAt = boundedInt(
        tunables.promoteThreshold,
        this.promoteAt,
        1,
        Number.MAX_SAFE_INTEGER,
      );
    }
    if (tunables.demoteThreshold !== undefined) {
      this.demoteAt = boundedInt(
        tunables.demoteThreshold,
        this.demoteAt,
        1,
        Number.MAX_SAFE_INTEGER,
      );
    }
    if (tunables.demoteMinSamples !== undefined) {
      this.demoteSamples = boundedInt(
        tunables.demoteMinSamples,
        this.demoteSamples,
        1,
        Number.MAX_SAFE_INTEGER,
      );
    }
    if (tunables.demoteRatio !== undefined) {
      this.demoteShare = bounded(tunables.demoteRatio, this.demoteShare, 0.01, 1);
    }
    if (tunables.decayDays !== undefined) {
      this.decayWindowDays = boundedInt(
        tunables.decayDays,
        this.decayWindowDays,
        1,
        Number.MAX_SAFE_INTEGER,
      );
    }
    if (tunables.reviveThreshold !== undefined) {
      this.reviveAt = boundedInt(tunables.reviveThreshold, this.reviveAt, 2, REVIVE_THRESHOLD_CAP);
    }
    if (tunables.maxStatementChars !== undefined) {
      this.statementCap = boundedInt(
        tunables.maxStatementChars,
        this.statementCap,
        1,
        MAX_STATEMENT_CHARS_CAP,
      );
    }
    if (tunables.maxLessonsBytes !== undefined) {
      this.setMaxLessonsBytes(tunables.maxLessonsBytes);
    }
  }

  /** 规则卡总容量上限：0 = 不设上限；改值（尤其调小）后排队按新上限淘汰一次。 */
  public setMaxLessonsBytes(bytes: unknown): void {
    const next = boundedInt(bytes, this.maxBytes, 0, Number.MAX_SAFE_INTEGER);
    if (next === this.maxBytes) {
      return;
    }
    this.maxBytes = next;
    this.queueRuleCap();
  }

  /** 升级阈值（候选卡观察次数达到它才算「可升级」）。 */
  public threshold(): number {
    return this.promoteAt;
  }

  /** 当前正文写入上限。 */
  public maxStatementChars(): number {
    return this.statementCap;
  }

  /** 当前衰减策略（每次实时计算，设置接口改完下一次调用即生效）。 */
  public policy(): DecayPolicy {
    return {
      demoteThreshold: this.demoteAt,
      demoteMinSamples: this.demoteSamples,
      demoteRatio: this.demoteShare,
      decayDays: this.decayWindowDays,
    };
  }

  // ── 写入 ──────────────────────────────────────────────────────────────

  /** 一条经验进总线：先落流水，再按 (项目, 分类, 折叠签名) 归并到规则卡。 */
  public async report(record: LessonRecord): Promise<ReportReceipt> {
    const now = this.clock();
    const ledgerKey = lessonLedgerKey(record);
    const pending = this.pendingLedger.get(ledgerKey);
    const retrying = pending !== undefined && now - pending.at <= PENDING_LEDGER_TTL_MS;
    if (pending !== undefined && !retrying) {
      this.pendingLedger.delete(ledgerKey);
    }
    let ts: number;
    if (retrying) {
      ({ ts } = pending);
    } else {
      ts = eventTsOf(record.ts, now);
    }
    const stationary: LessonRecord = {
      ...record,
      ts,
      source: normalizeSource(record.source),
    };
    if (!retrying) {
      try {
        this.lessonsLog.append(stationary, 0);
      } catch (error) {
        console.warn(`[sentinel] lesson append failed: ${messageOf(error)}`);
      }
    }
    const observed = observeLesson(stationary, now);
    const key = stableRuleKey(stationary.project, stationary.category, observed.rawSignature);
    const outcome = await this.commit((cards) => this.planReport(cards, observed, key));
    if (outcome.ok) {
      this.pendingLedger.delete(ledgerKey);
    } else {
      this.rememberPendingLedger(ledgerKey, stationary.ts, now);
    }
    return receiptFor(outcome, this.promoteAt);
  }

  /** 判定「这张卡是不是 armed」：宿主在规则场景里吃了亏之后、真能对照它自查时调用。 */
  public pass(project: string, category: string, signature: string): RuleCard | undefined {
    const key = stableRuleKey(project, category, signature);
    return this.ruleCards().find(
      (card) =>
        card.status === "armed" && ruleKey(card.project, card.category, card.signature) === key,
    );
  }

  /** 会话结束的度量：armed 规则记曝光与遵守，违规的不记（同一场会话既违规又遵守时只算违规）。 */
  public async sessionEnded(input: SessionSettleInput): Promise<boolean> {
    const account = await this.settleAccount(input);
    return account.written;
  }

  /** 会话结束的完整回执：调用方据此决定记录能不能结清——没有要写的计数同样算已结算。 */
  public async settleAccount(input: SessionSettleInput): Promise<SettleAccount> {
    const now = this.clock();
    const exposure = input.countExposure !== false;
    const alreadyCounted =
      exposure &&
      input.sessionId !== undefined &&
      this.exposureCounted(input.sessionId, input.project);
    const countExposure = exposure && !alreadyCounted;
    const outcome = await this.commit((cards) => {
      let dirty = false;
      for (const card of cards) {
        const counts =
          isArmed(card) && card.project === input.project && !input.violated.has(card.id);
        const obeyed = counts && input.passed.has(card.id);
        if (counts && (countExposure || obeyed)) {
          if (countExposure) {
            card.samples += 1;
          }
          if (obeyed) {
            card.suppressed += 1;
            card.lastSuppressedAt = now;
          }
          card.updatedAt = now;
          dirty = true;
        }
      }
      return { value: dirty, write: dirty };
    }, input.onPersisted);
    const accounted = outcome.ok && outcome.trustworthy;
    if (accounted && countExposure && input.sessionId !== undefined) {
      this.markExposure(input.sessionId, input.project);
    }
    return {
      accounted,
      written: accounted && outcome.value,
      ...(outcome.consumed === true ? { consumed: true } : {}),
    };
  }

  /** 提炼补录：同一 (项目, 分类, 折叠签名) 已存在时并回已有卡，批次键保证同一批差评只计一次。 */
  public async addCandidate(input: CandidateInput): Promise<CandidateReceipt> {
    const now = this.clock();
    const rawSignature = normalizeSignature(input.signature);
    const signature = stableSignatureFor(input.category, rawSignature);
    const source = normalizeSource(input.source ?? LESSONS_DIGEST_SOURCE);
    const cwd = nonEmptyString(input.cwd);
    const digestKey = digestKeyOf(input.digestKey);
    const key = stableRuleKey(input.project, input.category, rawSignature);
    const marked = { duplicate: false };
    const outcome = await this.commit((cards) => {
      const hit = cardByKey(cards, key);
      if (hit === undefined) {
        const card = LessonStore.openCandidate(cards, {
          project: input.project,
          category: input.category,
          signature,
          statement: input.statement.trim(),
          maxStatementChars: this.statementCap,
          source,
          detail: input.detail,
          rawSignature,
          now,
          seenAt: now,
          digestKey,
          cwd,
        });
        return { value: card, write: true };
      }
      const filled = fillCwd(hit, cwd);
      if (digestKey !== undefined && hasDigestKey(hit, digestKey)) {
        marked.duplicate = true;
        const backfilled = backfillDigestKey(hit, digestKey);
        return { value: hit, write: filled || backfilled };
      }
      if (hit.status !== "candidate") {
        return { value: hit, write: filled };
      }
      hit.evidence = [
        ...hit.evidence,
        {
          ts: now,
          source,
          detail: input.detail,
          ...(rawSignature === signature ? {} : { signature: rawSignature }),
          ...(digestKey === undefined ? {} : { digestKey }),
        },
      ];
      hit.occurrences += 1;
      hit.updatedAt = now;
      hit.lastSeenAt = now;
      if (digestKey !== undefined) {
        rememberDigestKey(hit, digestKey);
      }
      return { value: hit, write: true };
    });
    return {
      card: outcome.value,
      persisted: outcome.ok,
      ...(marked.duplicate ? { duplicate: true } : {}),
    };
  }

  // ── 读取 ──────────────────────────────────────────────────────────────

  /** 全部规则卡（读不出可信值时交回空表，绝不交回半张）。 */
  public rules(): RuleCard[] {
    return this.ruleCards();
  }

  /** 规则库这一刻能不能读（false 时写回会被整体拒绝）。 */
  public rulesReadable(): boolean {
    return this.loadRules().usable;
  }

  /** 按状态计数（卡片页与状态面用）。 */
  public ruleCounts(): Record<RuleStatus, number> {
    const counts: Record<RuleStatus, number> = {
      candidate: 0,
      armed: 0,
      demoted: 0,
      rejected: 0,
      archived: 0,
    };
    for (const card of this.ruleCards()) {
      counts[card.status] += 1;
    }
    return counts;
  }

  /** 单条规则的证据分页：cursor 是从最新端起的偏移。 */
  public ruleDetail(
    id: string,
    cursor = 0,
    pageSize = 20,
  ): { evidence: RuleEvidence[]; nextCursor: number | null } | null {
    const card = this.ruleCards().find((row) => row.id === id);
    if (card === undefined) {
      return null;
    }
    const ordered = card.evidence.toReversed();
    const start = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
    const size = boundedInt(pageSize, 20, 1, 500);
    const end = start + size;
    return { evidence: ordered.slice(start, end), nextCursor: end < ordered.length ? end : null };
  }

  /** 近期经验流水（project 为空则跨项目）：读不出来时交空表，页面另行解释。 */
  public recentLessons(project?: string, limit = 0): readonly LessonRecord[] {
    try {
      return this.lessonsLog.recent(project, limit);
    } catch (error) {
      console.error(`${LOG_PREFIX} lesson ledger unreadable (${messageOf(error)})`);
      return [];
    }
  }

  /** 经验流水条数：读不出来时交 0，与空库存区分交给页面。 */
  public lessonsCount(): number {
    try {
      return this.lessonsLog.count();
    } catch (error) {
      console.error(`${LOG_PREFIX} lesson ledger unreadable (${messageOf(error)})`);
      return 0;
    }
  }

  /** 这张卡现在是否处于「机器无从裁定」态（卡片页用它解释为什么还挂着 armed）。 */
  public isUndeterminable(card: RuleCard): boolean {
    return decayVerdict(card, this.policy(), this.clock()) === "undeterminable";
  }

  // ── 人工动作 ──────────────────────────────────────────────────────────

  /** 人工动作：六种状态迁移 + 彻底删除（只对已归档/已拒绝的卡开放）。 */
  public async ruleAction(
    id: string,
    action: RuleRemoteActionView,
    statement?: string,
  ): Promise<RuleActionResult> {
    const now = this.clock();
    const maxChars = this.statementCap;
    if (action === "delete") {
      const planned = await this.commit((cards) => planDelete(cards, id));
      return deleteOutcomeOf(planned);
    }
    const planned = await this.commit((cards) =>
      planAction(cards, { id, action, statement, now, maxChars }),
    );
    return outcomeOf(planned);
  }

  /** 衰减一轮：只把有真实证据的高复发率卡降级，「不可判定」保留 armed 交人工。 */
  public async runDecay(): Promise<{ demoted: number; undeterminable: number }> {
    const now = this.clock();
    const policy = this.policy();
    const outcome = await this.commit((cards) => {
      let demoted = 0;
      let undeterminable = 0;
      for (const card of cards) {
        const verdict = decayVerdict(card, policy, now);
        if (verdict === "demote") {
          card.status = "demoted";
          card.updatedAt = now;
          demoted += 1;
        } else if (verdict === "undeterminable") {
          undeterminable += 1;
        }
      }
      return { value: { demoted, undeterminable }, write: demoted > 0 };
    });
    return {
      demoted: outcome.ok ? outcome.value.demoted : 0,
      undeterminable: outcome.value.undeterminable,
    };
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  /** 读规则库：端口抛错时按「不可信的空库」处理，绝不让读故障变成调用方异常。 */
  private loadRules(): ReturnType<RulesRepository["load"]> {
    try {
      return this.rulesRepo.load();
    } catch (error) {
      console.error(
        `${LOG_PREFIX} rule rows unreadable; the rule library will not be rewritten: ${messageOf(error)}`,
      );
      return { revision: 0, cards: [], usable: false };
    }
  }

  /** 规则卡的当前工作副本（读不出可信值时回空表）。 */
  private ruleCards(): RuleCard[] {
    const current = this.loadRules();
    return current.usable ? current.cards.map((card) => mutableCopy(card)) : [];
  }

  /** 待重试流水键的登记：容量满了先丢最旧的一个。 */
  private rememberPendingLedger(ledgerKey: string, ts: number, now: number): void {
    this.pendingLedger.delete(ledgerKey);
    this.pendingLedger.set(ledgerKey, { ts, at: now });
    for (const oldest of this.pendingLedger.keys()) {
      if (this.pendingLedger.size <= PENDING_LEDGER_CAP) {
        break;
      }
      this.pendingLedger.delete(oldest);
    }
  }

  /** 曝光度是否已计：先看本进程记录，再问持久层记录。 */
  private exposureCounted(sessionId: string, project: string): boolean {
    const key = `${sessionId}\u0000${project}`;
    if (this.exposedSessions.has(key)) {
      return true;
    }
    return this.rulesRepo.exposureCounted?.(sessionId, project) === true;
  }

  /** 记下「这场会话的曝光已经计过」：只在持久层缺席时承担幂等。 */
  private markExposure(sessionId: string, project: string): void {
    const key = `${sessionId}\u0000${project}`;
    this.exposedSessions.delete(key);
    this.exposedSessions.add(key);
    for (const oldest of this.exposedSessions) {
      if (this.exposedSessions.size <= EXPOSED_SESSIONS_CAP) {
        break;
      }
      this.exposedSessions.delete(oldest);
    }
  }

  /** CAS 提交：读 → 计划 → 写；冲突就重读重试，用满次数交回失败。 */
  private async commit<Value>(
    plan: (cards: Card[]) => Planned<Value>,
    onPersisted?: RulesPersistedHook,
  ): Promise<Committed<Value>> {
    return this.attempt(plan, onPersisted, CAS_RETRY_LIMIT);
  }

  private async attempt<Value>(
    plan: (cards: Card[]) => Planned<Value>,
    onPersisted: RulesPersistedHook | undefined,
    retryLeft: number,
  ): Promise<Committed<Value>> {
    const current = this.loadRules();
    const trustworthy = current.usable;
    const cards = trustworthy ? current.cards.map((card) => mutableCopy(card)) : [];
    const planned = plan(cards);
    const evicted = pruneCards(cards, this.maxBytes);
    if (!planned.write && evicted === 0) {
      return { ok: true, value: planned.value, trustworthy };
    }
    if (evicted > 0) {
      console.warn(
        `${LOG_PREFIX} rule cards evicted to stay within ${String(this.maxBytes)} bytes: ${String(evicted)}`,
      );
    }
    const { save } = this.rulesRepo;
    if (save === undefined || !trustworthy) {
      return { ok: false, value: planned.value, trustworthy };
    }
    const outcome: RulesWriteOutcome = await save.call(
      this.rulesRepo,
      cards,
      current.revision,
      onPersisted,
    );
    if (outcome === "persisted") {
      return { ok: true, value: planned.value, trustworthy };
    }
    if (outcome === "consumed") {
      // 记录被别处取走：重读重试拿到的是同一份已缺项的记录，只会再抛一次。
      return { ok: false, value: planned.value, trustworthy, consumed: true };
    }
    if (outcome === "rejected" || retryLeft <= 1) {
      return { ok: false, value: planned.value, trustworthy };
    }
    return this.attempt(plan, onPersisted, retryLeft - 1);
  }

  /** 索引未命中就开卡，命中就把这一次经验累到卡上。 */
  private planReport(cards: Card[], observed: Observation, key: string): Planned<ReportPlan> {
    const hit = cardByKey(cards, key);
    if (hit === undefined) {
      const card = LessonStore.openCandidate(cards, {
        project: observed.rec.project,
        category: observed.rec.category,
        signature: observed.signature,
        statement: draftStatement(observed.rec.category, observed.signature, this.messagesOf()),
        maxStatementChars: this.statementCap,
        source: observed.rec.source,
        detail: observed.rec.detail,
        rawSignature: observed.rawSignature,
        now: observed.now,
        seenAt: observed.rec.ts,
        cwd: observed.cwd,
      });
      return { value: { kind: "created", card }, write: true };
    }
    return this.accumulate(hit, observed);
  }

  /** 一次命中怎么改变卡片：全看卡片当前状态，三个计数器各归各位。 */
  private accumulate(rule: Card, observed: Observation): Planned<ReportPlan> {
    const previousOccurrences = rule.occurrences;
    const previousSeen = rule.lastSeenAt ?? 0;
    rule.lastSeenAt = Math.max(Number.isFinite(previousSeen) ? previousSeen : 0, observed.rec.ts);
    rule.updatedAt = observed.now;
    rule.evidence = [
      ...rule.evidence,
      evidenceRow(
        observed.rec.ts,
        observed.rec.source,
        observed.rec.detail,
        observed.rawSignature,
        observed.signature,
      ),
    ];
    if (!rule.sources.includes(observed.rec.source)) {
      rule.sources = [...rule.sources, observed.rec.source].slice(-MAX_SOURCES);
    }
    fillCwd(rule, observed.cwd);
    if (rule.status === "armed") {
      // 判据看不见的那类经验（需要人拍板）不记违规：它没被证明是错，只是没被机器看懂。
      if (needsUserConfirmationOf(observed.rec)) {
        return { value: { kind: "settled", card: rule }, write: true };
      }
      rule.violation += 1;
      const previousViolation = rule.lastViolationAt ?? 0;
      rule.lastViolationAt = Math.max(
        Number.isFinite(previousViolation) ? previousViolation : 0,
        observed.rec.ts,
      );
      if (decayVerdict(rule, this.policy(), observed.now) === "demote") {
        rule.status = "demoted";
      }
      return { value: { kind: "violation", card: rule }, write: true };
    }
    if (rule.status === "candidate") {
      rule.occurrences += 1;
      return { value: { kind: "candidate", card: rule, previousOccurrences }, write: true };
    }
    if (rule.status === "rejected") {
      const revived = this.noteRecurrence(rule, observed.now);
      return revived
        ? { value: { kind: "candidate", card: rule, previousOccurrences }, write: true }
        : { value: { kind: "settled", card: rule }, write: true };
    }
    return { value: { kind: "settled", card: rule }, write: true };
  }

  /** 被驳回的规则又出现了：攒够次数就退回候选（不直接升级，人工仍然把着关）。 */
  private noteRecurrence(rule: Card, now: number): boolean {
    rule.recurrences += 1;
    if (rule.recurrences < this.reviveAt) {
      return false;
    }
    rule.status = "candidate";
    rule.occurrences += rule.recurrences;
    rule.recurrences = 0;
    rule.updatedAt = now;
    return true;
  }

  /** 新开一张候选卡并塞进工作数组。 */
  private static openCandidate(cards: Card[], input: CandidateSeed): Card {
    const statement = input.statement.trim() === "" ? input.signature : input.statement;
    const card = newRuleCard({
      project: input.project,
      category: input.category,
      signature: input.signature,
      statement:
        statement.length > input.maxStatementChars
          ? statement.slice(0, input.maxStatementChars)
          : statement,
      origin: input.origin ?? "threshold",
      source: input.source,
      evidence: evidenceRow(
        input.seenAt,
        input.source,
        input.detail,
        input.rawSignature,
        input.signature,
      ),
      lastSeenAt: input.seenAt,
      now: input.now,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    });
    if (input.digestKey !== undefined) {
      card.digestKeys = [input.digestKey];
    }
    cards.push(card);
    return card;
  }

  /** 把一次容量淘汰排进串行队列：不改上限时的失败只告警，不抛穿同步调用方。 */
  private queueRuleCap(): void {
    if (this.maxBytes <= 0) {
      return;
    }
    const previous = this.capWork;
    this.capWork = (async (): Promise<void> => {
      try {
        await previous;
        await this.enforceRuleCap();
      } catch (error: unknown) {
        console.warn(`${LOG_PREFIX} rule cap enforcement failed: ${messageOf(error)}`);
      }
    })();
  }

  /** 按当前上限淘汰一次规则卡（0 = 不设上限）；读不出可信库或写失败时由 commit 交回失败。 */
  private async enforceRuleCap(): Promise<void> {
    const outcome = await this.commit((cards) => {
      const evicted = pruneCards(cards, this.maxBytes);
      return { value: evicted, write: evicted > 0 };
    });
    if (!outcome.ok) {
      console.warn(`${LOG_PREFIX} rule cap enforcement failed: rules not persisted`);
    }
  }
}
