// lib/lessons/wire.ts —— 经验库的宿主接线。
//
// 这一层只做装配：库与存储怎么建、`lessonLoop` 怎么挂、三处注入点怎么连、常驻段与命令怎么注册、
// 会话结束与衰减怎么结束。数据形状与判定住在 lib/lessons 的其余模块，本文件不实现它们。

/// <reference types="@deepseek-ai/dsh-compaction" />
/// <reference types="@deepseek-ai/dsh-working-directory" />

import { brandString } from "@deepseek-ai/dsh-brand";
import { dshPath } from "@deepseek-ai/dsh-home-paths";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { SessionEvent, SessionId } from "@deepseek-ai/dsh-session";
import { LOCALE_SETTINGS_NAMESPACE, isRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import { SENTINEL_SOURCE } from "../guard/lesson-report.ts";
import type { SentinelSettings } from "../settings-schema.ts";
import { settingsReaderAvailable } from "../settings-read.ts";
import { digestCreatedLine, runDigest } from "./digest.ts";
import type { DigestStream, LlmService, ModelSelection } from "./digest.ts";
import { LessonDb } from "./lesson-db.ts";
import type { LedgerRow, LessonsLog, RulesRepository } from "./lesson-db.ts";
import { appendJsonl, readJsonl } from "./lesson-jsonl.ts";
import { normalizeLessonRow } from "./lesson-schema.ts";
import type { LessonRecord, RuleCard, RuleEvidence } from "./lesson-schema.ts";
import { LessonStore, deriveProject } from "./lesson-store.ts";
import type { ReportReceipt, StoreTunables } from "./lesson-store.ts";
import { fill } from "./messages.ts";
import type { SentinelLessonMessages } from "./messages.ts";
import {
  LESSON_SOURCE_KIND,
  SECTION_NAME,
  SECTION_ORDER,
  armedRulesOf,
  renderArmedDigest,
  renderSectionText,
  shownArmedRules,
} from "./prompt.ts";
import type { RuleRemoteActionView } from "./rules-shape.ts";

// ── 宿主交进来的面 ─────────────────────────────────────────────────────────

/** 释放器：同步或异步。官方 `ctx.effect` 的异步档接受 `() => Promise<Disposable>`。 */
export type LessonsDisposer = () => void | Promise<void>;

/** 接线要的宿主面：取服务、订阅事件、回收注册、提供服务。 */
export interface LessonsHost {
  readonly get?: (name: string) => unknown;
  readonly on?: (event: string, listener: (...args: unknown[]) => unknown) => unknown;
  readonly effect?: (factory: () => LessonsDisposer, label: string) => unknown;
  readonly provide?: (name: string, value: unknown) => unknown;
}

/** 宿主交来的取值：设置（实时读取）、文案（随界面语言走），以及给编排层的一次上报。 */
export interface LessonsDeps {
  readonly config: () => SentinelSettings;
  readonly messages: () => SentinelLessonMessages;
  /** 一次注入的条数上报（`armed` = 该项目的生效规则数，`injected` = 本次真发出去的条数）。 */
  readonly noteLessons?: (armed: number, injected: number) => void;
  /** 本包自供的服务值上报：让出判定靠它把自己的 `lessonLoop` 与同能力插件区分开。 */
  readonly noteService?: (name: string, value: unknown) => void;
}

/** `lessonLoop` 服务名：守卫面按这个名字找上报与遵守两个入口。 */
export const LESSON_LOOP_SERVICE = "lessonLoop";

/** 每回合首步注入规则摘要的宿主切入点（waterfall，返回本步要进入的消息）。 */
export const AGENT_PRE_STEP_EVENT = "agent/pre-step";
export const SESSION_DISPOSED_EVENT = "session/disposed";
export const SETTINGS_UPDATED_EVENT = "settings/document-updated";
export const WORKSPACE_ROOT_CHANGE = "workspace-root/change";

const DB_FILE = "lessons.db";
const JSONL_FILE = "lessons.jsonl";
const STORE_DIR = "sentinel";
const WATCH_MAX_SESSIONS = 200;
const SETTLED_MAX_SESSIONS = WATCH_MAX_SESSIONS;
const UNLIMITED = 0;

// ── 运行期状态 ────────────────────────────────────────────────────────────

/** 一条会话在内存里的在场记录。库可用时它是记录的旁路表，库不可用时它是唯一来源。 */
interface SessionBucket {
  readonly project: string;
  readonly violated: Set<string>;
  readonly passed: Set<string>;
}

export interface LessonsRuntime {
  readonly deps: LessonsDeps;
  readonly get: (name: string) => unknown;
  readonly db: LessonDb | null;
  readonly store: LessonStore;
  readonly watch: Map<string, SessionBucket>;
  readonly settled: Set<string>;
  /** 每条会话一条清算链：销毁事件与卸载清理可能同时到达，必须串行。 */
  readonly settleQueue: Map<string, Promise<boolean>>;
  readonly chains: Map<string, Promise<UserMessage | undefined>>;
  /** 每条会话的规则摘要扫描进度：只从上次读过的位置续读，避免每回合全量重扫事件流。 */
  readonly scans: Map<string, DigestScan>;
  /** 启动补算的单飞：卸载路径与启动 effect 共用同一份 Promise，避免并发补算。 */
  readonly recovery: { promise: Promise<void> | null };
  readonly now: () => number;
}

/** 上报载荷：形状由守卫面给出，跨边界后逐位现判。 */
export interface LessonReportInput {
  readonly source?: unknown;
  readonly category?: unknown;
  readonly cwd?: unknown;
  readonly sessionId?: unknown;
  readonly signature?: unknown;
  readonly detail?: unknown;
  readonly evidence?: unknown;
}

/** 遵守载荷（同一个上报总线的第二档）。 */
export interface LessonPassInput {
  readonly category?: unknown;
  readonly cwd?: unknown;
  readonly sessionId?: unknown;
  readonly signature?: unknown;
}

/** `ctx.provide("lessonLoop", …)` 交出去的九个成员。 */
export interface LessonLoopService {
  readonly report: (input: LessonReportInput) => Promise<ReportReceipt>;
  readonly pass: (input: LessonPassInput) => { readonly ok: boolean };
  readonly rules: () => RuleCard[];
  readonly ruleAction: (
    id: string,
    action: RuleRemoteActionView,
    statement?: string,
  ) => Promise<string>;
  /** 一张卡的最新一页证据（按时间倒序）；卡不在册回 null。 */
  readonly ruleDetail: (
    id: string,
    cursor: number,
    pageSize: number,
  ) => { readonly evidence: readonly RuleEvidence[]; readonly nextCursor: number | null } | null;
  /** 这张卡此刻是否「机器无从裁定」（衰减策略 + 时钟一起判）。 */
  readonly isUndeterminable: (card: RuleCard) => boolean;
  readonly recentLessons: (project?: string, limit?: number) => readonly LessonRecord[];
  /** 规则库修订号：人工动作的回执要回显它，客户端据此判断自己读到的是不是同一版。 */
  readonly revision: () => number;
  readonly stats: () => Record<string, unknown>;
}

// ── 值取值小工具 ──────────────────────────────────────────────────────────

function strOf(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** 模型标识与来源里的空白不算有效值：交给下游只会在更远的地方变成一句看不懂的错误。 */
function nonBlankStrOf(value: unknown): string | null {
  const text = strOf(value);
  const trimmed = text === null ? "" : text.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 把一个宿主交来的函数包成可直接调用的形状（`this` 必须是它所在的宿主对象）。 */
/** 宿主对象上的一个方法：探到函数就包成 `this` 已绑定的调用入口。 */
function methodOn(owner: unknown, name: string): ((...args: unknown[]) => unknown) | null {
  if (!isRecord(owner)) {
    return null;
  }
  const { [name]: method } = owner;
  if (typeof method !== "function") {
    return null;
  }
  return (...args: unknown[]): unknown => Reflect.apply(method, owner, args);
}

/** 释放器现判：`Disposable` 是函数，别的一律当没有。 */
function disposeOf(raw: unknown): (() => void) | null {
  if (typeof raw !== "function") {
    return null;
  }
  return () => {
    Reflect.apply(raw, undefined, []);
  };
}

/** 宿主交来的函数现判成可直接调用的入口；不是函数时返回 null。 */
function callableOf(raw: unknown): ((...args: unknown[]) => unknown) | null {
  if (typeof raw !== "function") {
    return null;
  }
  return (...args: unknown[]): unknown => Reflect.apply(raw, undefined, args);
}

/** 跨边界的事件逐位现判：只认带 `type` 的记录，其余当不在场。 */
function isSessionEvent(raw: unknown): raw is SessionEvent {
  if (!isRecord(raw)) {
    return false;
  }
  const { type, seq, time, data } = raw;
  return (
    typeof type === "string" &&
    typeof seq === "number" &&
    typeof time === "number" &&
    isRecord(data)
  );
}

// ── 库与端口 ──────────────────────────────────────────────────────────────

/** 两处落点：主库在 data，JSONL 在 cache（都由 home-paths 按 `$DSH_HOME` 解析）。 */
export function lessonPaths(): { readonly db: string; readonly jsonl: string } {
  return {
    db: dshPath("data", STORE_DIR, DB_FILE),
    jsonl: dshPath("cache", STORE_DIR, JSONL_FILE),
  };
}

/** 库打不开时的规则端口：读不可信、写一律拒收，存储层据此整体降级。 */
function unavailableRules(): RulesRepository {
  return { load: () => ({ revision: 0, cards: [], usable: false }) };
}

/** 库打不开时的流水端口：JSONL 仍是可用介质（与库同时存在时不双写）。 */
function jsonlLessons(file: string): LessonsLog {
  const records = (): LessonRecord[] => {
    const out: LessonRecord[] = [];
    for (const row of readJsonl(file)) {
      const record = normalizeLessonRow(row);
      if (record !== null) {
        out.push(record);
      }
    }
    return out;
  };
  return {
    append: (record: LessonRecord, maxBytes: number): void => {
      appendJsonl(file, record, maxBytes);
    },
    recent: (project?: string, limit?: number): readonly LessonRecord[] => {
      const rows = records();
      const scoped = project === undefined ? rows : rows.filter((row) => row.project === project);
      return limit !== undefined && limit > UNLIMITED ? scoped.slice(-limit) : scoped;
    },
    count: (): number => records().length,
  };
}

// ── 存储组装与设置项同步 ────────────────────────────────────────────────────

/** 设置里的八个阈值收成存储设置项；部署级三位保持同名。 */
export function tunablesOf(settings: SentinelSettings): StoreTunables {
  return {
    promoteThreshold: settings.lessonsPromoteThreshold,
    demoteThreshold: settings.lessonsDemoteThreshold,
    demoteMinSamples: settings.lessonsDemoteMinSamples,
    demoteRatio: settings.lessonsDemoteRatio,
    decayDays: settings.lessonsDecayDays,
    reviveThreshold: settings.lessonsReviveThreshold,
    maxLessonsBytes: settings.lessonsMaxLessonsBytes,
    maxStatementChars: settings.lessonsMaxStatementChars,
  };
}

function runtimeOf(host: LessonsHost, deps: LessonsDeps): LessonsRuntime {
  const paths = lessonPaths();
  const db = LessonDb.open({ path: paths.db });
  const store = new LessonStore({
    rules: db === null ? unavailableRules() : db.rules,
    lessons: db === null ? jsonlLessons(paths.jsonl) : db.lessons,
    messages: deps.messages,
    ...tunablesOf(deps.config()),
  });
  const get = host.get ?? ((): undefined => undefined);
  return {
    deps,
    get,
    db,
    store,
    watch: new Map<string, SessionBucket>(),
    settled: new Set<string>(),
    settleQueue: new Map<string, Promise<boolean>>(),
    chains: new Map<string, Promise<UserMessage | undefined>>(),
    scans: new Map<string, DigestScan>(),
    recovery: { promise: null },
    now: Date.now,
  };
}

/** 每次入口先把设置里的设置项同步进存储：改阈值不必重启宿主。 */
function currentSettings(runtime: LessonsRuntime): SentinelSettings {
  const settings = runtime.deps.config();
  runtime.store.configure(tunablesOf(settings));
  return settings;
}

// ── 在场记录与清算 ────────────────────────────────────────────────────────

/**
 * 在场表是旁路：库可用时记录已同步记下每一次计数，丢最早的桶只损失尚未落定的内存聚合；
 * 库不可用时这张表是唯一来源，增长由会话数本身决定，不能丢。
 */
function pruneWatch(runtime: LessonsRuntime): void {
  if (runtime.db === null) {
    return;
  }
  for (const key of runtime.watch.keys()) {
    if (runtime.watch.size <= WATCH_MAX_SESSIONS) {
      return;
    }
    runtime.watch.delete(key);
  }
}

/** 记住已清算的会话：库里的 exposure_at 是幂等真源，这份内存表只为省掉重复结算。 */
function markSettled(runtime: LessonsRuntime, sessionId: string): void {
  runtime.settled.add(sessionId);
  for (const key of runtime.settled) {
    if (runtime.settled.size <= SETTLED_MAX_SESSIONS) {
      return;
    }
    runtime.settled.delete(key);
  }
}

/** 取（或建）一条会话的在场记录。已清算过的会话不再重建：续跑会再发一次销毁事件。 */
function bucketOf(
  runtime: LessonsRuntime,
  sessionId: string,
  project: string,
): SessionBucket | null {
  if (runtime.settled.has(sessionId)) {
    return null;
  }
  const existing = runtime.watch.get(sessionId);
  if (existing !== undefined) {
    return existing;
  }
  const bucket: SessionBucket = { project, violated: new Set<string>(), passed: new Set<string>() };
  runtime.watch.set(sessionId, bucket);
  pruneWatch(runtime);
  return bucket;
}

function noteViolation(
  runtime: LessonsRuntime,
  sessionId: string,
  project: string,
  ruleId: string,
): void {
  const bucket = bucketOf(runtime, sessionId, project);
  if (bucket === null) {
    return;
  }
  bucket.violated.add(ruleId);
  runtime.db?.noteLedger(sessionId, project, "violated", ruleId);
}

function markPassed(
  runtime: LessonsRuntime,
  sessionId: string,
  project: string,
  ruleId: string,
): void {
  const bucket = bucketOf(runtime, sessionId, project);
  if (bucket === null) {
    return;
  }
  bucket.passed.add(ruleId);
  runtime.db?.noteLedger(sessionId, project, "passed", ruleId);
}

/** 记录里这一行是否已经空队列（＝别处结算过）。 */
function consumedRow(row: LedgerRow | null): boolean {
  return row?.violated.length === 0 && row.passed.length === 0;
}

interface SettleTarget {
  readonly sessionId: string;
  readonly project: string;
  readonly violated: ReadonlySet<string>;
  readonly passed: ReadonlySet<string>;
  readonly countExposure: boolean;
}

/**
 * 清算一个（会话, 项目）桶：规则计数与记录取走在同一个事务里。
 * 记录消费挂在 `onPersisted` 上——它就在 `COMMIT` 之前执行，失败会整笔回滚。
 */
async function settleProject(runtime: LessonsRuntime, target: SettleTarget): Promise<boolean> {
  const { db, store } = runtime;
  const drain = (): void => {
    db?.settleLedgerNow(
      target.sessionId,
      target.project,
      { violated: [...target.violated], passed: [...target.passed] },
      target.countExposure,
    );
  };
  const account = await store.settleAccount({
    project: target.project,
    violated: target.violated,
    passed: target.passed,
    sessionId: target.sessionId,
    countExposure: target.countExposure,
    ...(db === null ? {} : { onPersisted: drain }),
  });
  if (account.consumed === true) {
    // 记录已被别的进程连同规则计数一起结算：本进程再写就是重复计，直接放过这一桶。
    return true;
  }
  if (account.written) {
    return true;
  }
  if (account.accounted) {
    // 没有要写回的计数时不会有事务，记录取走得单独补一次，否则这一行永远留在待办队列里。
    if (!consumedRow(db?.ledgerRow(target.sessionId, target.project) ?? null)) {
      drain();
    }
    return true;
  }
  if (consumedRow(db?.ledgerRow(target.sessionId, target.project) ?? null)) {
    return true;
  }
  console.warn(`[sentinel] lesson settle failed: ${target.sessionId} / ${target.project}`);
  return false;
}

interface PendingGroup {
  readonly violated: Set<string>;
  readonly passed: Set<string>;
}

function groupInto(groups: Map<string, PendingGroup>, project: string): PendingGroup {
  const existing = groups.get(project);
  if (existing !== undefined) {
    return existing;
  }
  const group: PendingGroup = { violated: new Set<string>(), passed: new Set<string>() };
  groups.set(project, group);
  return group;
}

function collectGroup(
  groups: Map<string, PendingGroup>,
  project: string,
  violated: Iterable<string>,
  passed: Iterable<string>,
): void {
  const group = groupInto(groups, project);
  for (const id of violated) {
    group.violated.add(id);
  }
  for (const id of passed) {
    group.passed.add(id);
  }
}

/** 一条会话的清算：在场记录与记录队列合并后逐项目落定。 */
async function settleSessionNow(
  runtime: LessonsRuntime,
  sessionId: string,
  countExposure: boolean,
): Promise<boolean> {
  const groups = new Map<string, PendingGroup>();
  const bucket = runtime.watch.get(sessionId);
  if (bucket !== undefined) {
    collectGroup(groups, bucket.project, bucket.violated, bucket.passed);
  }
  runtime.watch.delete(sessionId);
  for (const row of runtime.db?.pendingLedger(sessionId) ?? []) {
    collectGroup(groups, row.project, row.violated, row.passed);
  }
  let settled = true;
  for (const [project, group] of groups) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- 逐项目顺序落定：同一会话的多个项目桶共用一个事务队列，并发会让后一笔读到前一笔的半成品
    const ok = await settleProject(runtime, {
      sessionId,
      project,
      violated: group.violated,
      passed: group.passed,
      countExposure,
    });
    settled = ok && settled;
  }
  if (settled) {
    markSettled(runtime, sessionId);
  }
  return settled;
}

/** 同一条会话的清算串行：后到的调用排队，不重复读同一批记录行。 */
async function settleSession(
  runtime: LessonsRuntime,
  sessionId: string,
  countExposure: boolean,
): Promise<boolean> {
  const previous = runtime.settleQueue.get(sessionId) ?? Promise.resolve(true);
  const current = (async (): Promise<boolean> => {
    try {
      await previous;
    } catch (error) {
      console.warn(
        `[sentinel] previous settle failed; the next one still runs: ${reasonOf(error)}`,
      );
    }
    return settleSessionNow(runtime, sessionId, countExposure);
  })();
  runtime.settleQueue.set(sessionId, current);
  try {
    return await current;
  } finally {
    if (runtime.settleQueue.get(sessionId) === current) {
      runtime.settleQueue.delete(sessionId);
    }
  }
}

/** 启动时补算崩溃前留下的记录：只补计数，不补暴露度（那属于会话结束那一次）。 */
async function recoverLedgers(runtime: LessonsRuntime): Promise<void> {
  const { db } = runtime;
  if (db === null) {
    return;
  }
  const sessions = [...new Set(db.pendingLedgerAll().map((row) => row.sessionId))];
  for (const sessionId of sessions) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- 开机补算：每一笔都要落定后才轮到下一笔，并发会让同一会话的两笔互相挡在记录锁上
    await settleSession(runtime, sessionId, false);
  }
}

/** 启动补算的单飞入口：失败后允许卸载路径重试一次，成功则缓存到进程结束。 */
async function recoverLedgersOnce(runtime: LessonsRuntime): Promise<void> {
  const state = runtime.recovery;
  state.promise ??= (async (): Promise<void> => {
    try {
      await recoverLedgers(runtime);
    } catch (error) {
      state.promise = null;
      throw error;
    }
  })();
  await state.promise;
}

/** 结算所有还没落定的会话（卸载路径）。 */
async function settleAll(runtime: LessonsRuntime): Promise<void> {
  // 启动补算可能还在飞：先等它落地，再做在场桶的结束。两边共用同一份 Promise，
  // 不会对同一条记录重复补算，也不会读到正在关闭的库。
  try {
    await recoverLedgersOnce(runtime);
  } catch (error) {
    console.warn(`[sentinel] lesson ledger recovery failed: ${reasonOf(error)}`);
  }
  for (const sessionId of runtime.watch.keys()) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- 卸载清理：库在最后才关，顺序落定才能保证每一笔都真的写进记录
    await settleSession(runtime, sessionId, true);
  }
}

// ── 上报与遵守 ────────────────────────────────────────────────────────────

async function reportLesson(
  runtime: LessonsRuntime,
  input: LessonReportInput,
): Promise<ReportReceipt> {
  const settings = currentSettings(runtime);
  if (!settings.lessonsEnabled || !settings.lessonsReportEnabled) {
    return { ok: false, reason: "disabled" };
  }
  const category = strOf(input.category);
  const signature = strOf(input.signature);
  if (category === null || signature === null) {
    return { ok: false, reason: "error" };
  }
  const cwd = strOf(input.cwd);
  const sessionId = strOf(input.sessionId);
  const project = deriveProject(cwd);
  try {
    const receipt = await runtime.store.report({
      ts: runtime.now(),
      source: strOf(input.source) ?? SENTINEL_SOURCE,
      category,
      project,
      signature,
      detail: strOf(input.detail) ?? "",
      ...(cwd === null ? {} : { cwd }),
      ...(sessionId === null ? {} : { sessionId }),
      ...(isRecord(input.evidence) ? { evidence: input.evidence } : {}),
    });
    if (receipt.violationOf !== undefined && sessionId !== null) {
      noteViolation(runtime, sessionId, project, receipt.violationOf.id);
    }
    return receipt;
  } catch (error) {
    console.warn(`[sentinel] lesson report failed: ${reasonOf(error)}`);
    return { ok: false, reason: "error" };
  }
}

function recordPass(runtime: LessonsRuntime, input: LessonPassInput): { readonly ok: boolean } {
  if (!currentSettings(runtime).lessonsEnabled) {
    return { ok: false };
  }
  const category = strOf(input.category);
  const signature = strOf(input.signature);
  if (category === null || signature === null) {
    return { ok: false };
  }
  const cwd = strOf(input.cwd);
  const sessionId = strOf(input.sessionId);
  const project = deriveProject(cwd);
  const card = runtime.store.pass(project, category, signature);
  if (card !== undefined && sessionId !== null) {
    markPassed(runtime, sessionId, project, card.id);
  }
  return { ok: true };
}

function statsOf(runtime: LessonsRuntime): Record<string, unknown> {
  const settings = currentSettings(runtime);
  return {
    rules: runtime.store.ruleCounts(),
    lessonsCount: runtime.store.lessonsCount(),
    config: {
      enabled: settings.lessonsEnabled,
      reportEnabled: settings.lessonsReportEnabled,
      injectEnabled: settings.lessonsInjectEnabled,
      sectionEnabled: settings.lessonsSectionEnabled,
      promoteThreshold: settings.lessonsPromoteThreshold,
      demoteThreshold: settings.lessonsDemoteThreshold,
      decayDays: settings.lessonsDecayDays,
      maxLessonsBytes: settings.lessonsMaxLessonsBytes,
      maxStatementChars: settings.lessonsMaxStatementChars,
      maxInjectedRules: settings.maxInjectedRules,
    },
  };
}

function serviceOf(runtime: LessonsRuntime): LessonLoopService {
  return {
    report: async (input) => reportLesson(runtime, input),
    pass: (input) => recordPass(runtime, input),
    rules: () => runtime.store.rules(),
    ruleAction: async (id, action, statement) => runtime.store.ruleAction(id, action, statement),
    ruleDetail: (id, cursor, pageSize) => runtime.store.ruleDetail(id, cursor, pageSize),
    isUndeterminable: (card) => runtime.store.isUndeterminable(card),
    recentLessons: (project, limit) => runtime.store.recentLessons(project, limit),
    revision: () => runtime.db?.revision() ?? 0,
    stats: () => statsOf(runtime),
  };
}

// ── 会话事件流的冷读 ──────────────────────────────────────────────────────

interface SessionQueryFace {
  readonly observe: (id: SessionId) => Promise<unknown>;
}

function sessionQueryOf(raw: unknown): SessionQueryFace | null {
  const observe = methodOn(raw, "observeSession");
  if (observe === null) {
    return null;
  }
  // 本文件只读事件与头部，不读投影：跳过投影计算省掉冷会话整份投影的构造。
  return { observe: (id) => Promise.resolve(observe(id, { projectionMode: "none" })) };
}

/** 归还一次观察租约（`Symbol.dispose`）；归还是尽力而为，失败只记日志。 */
function release(observation: Record<string, unknown>): void {
  const disposer: unknown = Reflect.get(observation, Symbol.dispose);
  if (typeof disposer !== "function") {
    return;
  }
  try {
    Reflect.apply(disposer, observation, []);
  } catch (error) {
    console.warn(`[sentinel] lesson observation release failed: ${reasonOf(error)}`);
  }
}

async function eventsIn(
  observation: Record<string, unknown>,
  fromSeq?: number,
): Promise<readonly SessionEvent[]> {
  const { data } = observation;
  const readEvents = methodOn(data, "readEvents");
  if (readEvents === null) {
    throw new TypeError("session event reader unavailable");
  }
  const events = fromSeq === undefined ? await readEvents() : await readEvents(fromSeq);
  if (!Array.isArray(events)) {
    throw new TypeError("session event reader returned a non-array");
  }
  return events.filter((raw) => isSessionEvent(raw));
}

type EventsRead =
  | { readonly ok: true; readonly events: readonly SessionEvent[] }
  | { readonly ok: false; readonly error: string };

/** 会话事件流的冷读：租约必须归还，否则缓存被 pin 住不释放。 */
async function eventsOf(runtime: LessonsRuntime, sessionId: string): Promise<EventsRead> {
  const query = sessionQueryOf(runtime.get("sessionQuery"));
  if (query === null) {
    return { ok: false, error: "sessionQuery service unavailable" };
  }
  let observation: unknown;
  try {
    observation = await query.observe(brandString<SessionId>(sessionId));
  } catch (error) {
    return { ok: false, error: reasonOf(error) };
  }
  if (!isRecord(observation)) {
    return { ok: false, error: "session observation unavailable" };
  }
  try {
    return { ok: true, events: await eventsIn(observation) };
  } catch (error) {
    return { ok: false, error: reasonOf(error) };
  } finally {
    release(observation);
  }
}

// ── 会话形状 ──────────────────────────────────────────────────────────────

interface SessionFace {
  readonly id: string;
  readonly header: unknown;
}

function sessionFaceOf(raw: unknown): SessionFace | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = strOf(raw["id"]);
  return id === null ? null : { id, header: raw["header"] };
}

interface AgentFace {
  readonly session: unknown;
  readonly model?: unknown;
}

function agentFaceOf(raw: unknown): AgentFace | null {
  if (!isRecord(raw)) {
    return null;
  }
  return { session: raw["session"], model: raw["model"] };
}

/** 根会话才注入：子代理有自己的证据面，规则摘要不该跟着分叉。 */
export function isRootSession(header: unknown): boolean {
  if (!isRecord(header)) {
    return true;
  }
  const depth = header["delegationDepth"];
  if (typeof depth === "number" && depth > 0) {
    return false;
  }
  return header["origin"] !== "subagent";
}

/** 当前工作目录：从头部起，逐条 `workspace-root/change` 覆盖到最新。 */
export function foldCwd(headerCwd: unknown, events: readonly SessionEvent[]): string | undefined {
  let cwd = strOf(headerCwd) ?? undefined;
  for (const event of events) {
    if (event.type === WORKSPACE_ROOT_CHANGE) {
      cwd = strOf(event.data.cwd) ?? cwd;
    }
  }
  return cwd;
}

/** 本包注入过的摘要事件（只看来源标记：替换说明只需要知道此前注入过）。 */
function isDigestEvent(event: SessionEvent): boolean {
  if (event.type !== "user/message") {
    return false;
  }
  const { source } = event.data;
  return isRecord(source) && Reflect.get(source, "kind") === LESSON_SOURCE_KIND;
}

/** 一次摘要扫描往后读出来的累计结果。 */
interface DigestScan {
  readonly headerCwd: unknown;
  readonly nextSeq: number;
  readonly cwd: string | undefined;
  readonly logged: boolean;
}

type DigestScanRead =
  | { readonly ok: true; readonly cwd: string | undefined; readonly logged: boolean }
  | { readonly ok: false; readonly error: string };

function rememberScan(runtime: LessonsRuntime, sessionId: string, scan: DigestScan): void {
  runtime.scans.delete(sessionId);
  if (runtime.scans.size >= WATCH_MAX_SESSIONS) {
    runtime.scans.delete(String(runtime.scans.keys().next().value));
  }
  runtime.scans.set(sessionId, scan);
}

/**
 * 规则摘要要的会话事实：累计 cwd 与此前是否注入过摘要。
 *
 * 每回合首步都会问一次，所以观察租约只读上次之后的事件段（`readEvents(fromSeq)`）并带上
 * `projectionMode: "none"` 跳过投影计算；头部 cwd 变了或没有缓存时才从第 0 条重读。
 * 事件流只追加不改写，续读结果与全量折叠一致。
 */
async function digestScanOf(
  runtime: LessonsRuntime,
  sessionId: string,
  headerCwd: unknown,
): Promise<DigestScanRead> {
  const query = sessionQueryOf(runtime.get("sessionQuery"));
  if (query === null) {
    return { ok: false, error: "sessionQuery service unavailable" };
  }
  const cached = runtime.scans.get(sessionId);
  const reuse = cached !== undefined && cached.headerCwd === headerCwd ? cached : undefined;
  let observation: unknown;
  try {
    observation = await query.observe(brandString<SessionId>(sessionId));
  } catch (error) {
    return { ok: false, error: reasonOf(error) };
  }
  if (!isRecord(observation)) {
    return { ok: false, error: "session observation unavailable" };
  }
  try {
    const events = await eventsIn(observation, reuse?.nextSeq);
    let cwd = reuse === undefined ? (strOf(headerCwd) ?? undefined) : reuse.cwd;
    let logged = reuse?.logged ?? false;
    let nextSeq = reuse?.nextSeq ?? 0;
    for (const event of events) {
      if (event.type === WORKSPACE_ROOT_CHANGE) {
        cwd = strOf(event.data.cwd) ?? cwd;
      } else if (!logged && isDigestEvent(event)) {
        logged = true;
      }
      if (event.seq + 1 > nextSeq) {
        nextSeq = event.seq + 1;
      }
    }
    rememberScan(runtime, sessionId, { headerCwd, nextSeq, cwd, logged });
    return { ok: true, cwd, logged };
  } catch (error) {
    return { ok: false, error: reasonOf(error) };
  } finally {
    release(observation);
  }
}

// ── 规则注入 ──────────────────────────────────────────────────────────────

/** 本包已经注入过的事件标记：宿主已把摘要放进本步消息时不再加一份。 */
function hasLessonMessage(messages: readonly UserMessage[]): boolean {
  return messages.some((message) => message.source.kind === LESSON_SOURCE_KIND);
}

/** 计算本回合要注入的规则摘要；不该注入或没有规则时返回 undefined。 */
async function digestMessageOf(
  runtime: LessonsRuntime,
  session: SessionFace,
  entered: readonly UserMessage[],
): Promise<UserMessage | undefined> {
  const settings = currentSettings(runtime);
  if (!settings.lessonsEnabled) {
    return undefined as UserMessage | undefined;
  }
  const { header } = session;
  const headerCwd = isRecord(header) ? header["cwd"] : undefined;
  if (!settings.lessonsInjectEnabled) {
    bucketOf(runtime, session.id, deriveProject(headerCwd));
    return undefined as UserMessage | undefined;
  }
  if (!isRootSession(header)) {
    return undefined as UserMessage | undefined;
  }
  const rules = runtime.store.rules();
  if (!rules.some((rule) => rule.status === "armed")) {
    bucketOf(runtime, session.id, deriveProject(headerCwd));
    return undefined as UserMessage | undefined;
  }
  const read = await digestScanOf(runtime, session.id, headerCwd);
  if (!read.ok) {
    console.warn(`[sentinel] lesson session read failed: ${read.error}`);
  }
  const cwd = read.ok ? read.cwd : foldCwd(headerCwd, []);
  const project = deriveProject(cwd);
  bucketOf(runtime, session.id, project);
  const messages = runtime.deps.messages();
  const armed = armedRulesOf(rules, project);
  if (armed.length === 0) {
    return undefined as UserMessage | undefined;
  }
  if (hasLessonMessage(entered)) {
    return undefined as UserMessage | undefined;
  }
  const digest = renderArmedDigest(armed, messages, settings.maxInjectedRules);
  const shown = shownArmedRules(armed, settings.maxInjectedRules);
  const replacement = `${messages.digestReplacesEarlier}\n\n${digest}`;
  const message = createUserMessage({
    content: [{ type: "text", text: read.ok && read.logged ? replacement : digest }],
    source: { kind: LESSON_SOURCE_KIND, form: "instructions" },
  });
  runtime.deps.noteLessons?.(armed.length, shown.length);
  console.info(
    `[sentinel] injected ${String(shown.length)}/${String(armed.length)} armed rule(s) for project ${project}`,
  );
  return message;
}

// ── 每回合首步注入 ────────────────────────────────────────────────────────

const ENTER_KIND = "enter";
const REJECT_KIND = "reject";
const FIRST_STEP = 1;

interface EnterDecision {
  readonly kind: "enter";
  readonly messages: readonly UserMessage[];
  readonly startsRequestSeries?: true;
}

type StepDecision = EnterDecision | { readonly kind: "reject" };

function decisionOf(raw: unknown): StepDecision | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (raw["kind"] === REJECT_KIND) {
    return { kind: "reject" };
  }
  if (raw["kind"] !== ENTER_KIND) {
    return null;
  }
  const { messages } = raw;
  if (!Array.isArray(messages)) {
    return null;
  }
  const entered: UserMessage[] = [];
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message["content"])) {
      return null;
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- type-escape: 宿主交来的决策消息形状未知，上面已确认是可枚举的 content 数组；TS 不能由结构守卫推出整个 UserMessage 接口
    entered.push(message as unknown as UserMessage);
  }
  return raw["startsRequestSeries"] === true
    ? { kind: "enter", messages: entered, startsRequestSeries: true }
    : { kind: "enter", messages: entered };
}

/** 同一会话的注入串成一条链：并发注入会让「上一次摘要原文」读到半成品。 */
async function queueInjection(
  runtime: LessonsRuntime,
  session: SessionFace,
  entered: readonly UserMessage[],
): Promise<UserMessage | undefined> {
  const previous = runtime.chains.get(session.id) ?? Promise.resolve(undefined);
  const next = (async (): Promise<UserMessage | undefined> => {
    await previous;
    try {
      return await digestMessageOf(runtime, session, entered);
    } catch (error) {
      console.warn(`[sentinel] lesson injection failed: ${reasonOf(error)}`);
      return undefined as UserMessage | undefined;
    }
  })();
  runtime.chains.set(session.id, next);
  try {
    return await next;
  } finally {
    if (runtime.chains.get(session.id) === next) {
      runtime.chains.delete(session.id);
    }
  }
}

/** 每回合第一步（step === 1）在宿主放行后把规则摘要追加进本步进入的消息。 */
async function enterPreStep(
  runtime: LessonsRuntime,
  session: SessionFace,
  payload: Record<string, unknown>,
  proceed: (...args: unknown[]) => unknown,
): Promise<unknown> {
  const raw = await proceed();
  const decision = decisionOf(raw);
  if (decision === null) {
    return raw;
  }
  if (decision.kind === "reject") {
    return decision;
  }
  const { signal } = payload;
  if (isRecord(signal) && signal["aborted"] === true) {
    return decision;
  }
  if (payload["step"] !== FIRST_STEP) {
    return decision;
  }
  const message = await queueInjection(runtime, session, decision.messages);
  if (message === undefined) {
    return decision;
  }
  return { ...decision, messages: [...decision.messages, message] };
}

// ── 宿主接入：服务、事件、卸载 ────────────────────────────────────────────

function onOf(
  host: LessonsHost,
  event: string,
  listener: (...args: unknown[]) => unknown,
): (() => void) | null {
  if (host.on === undefined) {
    return null;
  }
  return disposeOf(host.on(event, listener));
}

/** 挂 `lessonLoop` 服务：守卫面的上报入口。
 *
 * 同能力插件可能已经提供同名服务。cordis 的 `provide` 对同名会同步抛错；这里先读一次，
 * 已有就**保留对方**、只打一条告警，不再注册。真正的装配错误仍要上抛：注册抛错后
 * 再读一次，读得到说明是重复服务，读不到才原样抛出。
 */
function provideService(host: LessonsHost, runtime: LessonsRuntime): void {
  if (host.provide === undefined) {
    console.warn("[sentinel] lessonLoop service unavailable: ctx.provide is missing");
    return;
  }
  const existing = host.get?.(LESSON_LOOP_SERVICE);
  if (existing !== undefined) {
    console.warn("[sentinel] lessonLoop already provided; leaving the existing service untouched");
    return;
  }
  const service = serviceOf(runtime);
  let dispose: (() => void) | null = null;
  try {
    dispose = disposeOf(host.provide(LESSON_LOOP_SERVICE, service));
  } catch (error) {
    if (host.get?.(LESSON_LOOP_SERVICE) !== undefined) {
      console.warn(
        "[sentinel] lessonLoop already provided; leaving the existing service untouched",
      );
      return;
    }
    throw error;
  }
  runtime.deps.noteService?.(LESSON_LOOP_SERVICE, service);
  if (dispose === null) {
    console.warn(
      "[sentinel] lessonLoop service registration returned no disposer; the service stays installed",
    );
    return;
  }
  if (host.effect === undefined) {
    console.warn(
      "[sentinel] lessonLoop service registered without an effect hook; the service stays installed",
    );
    return;
  }
  host.effect(() => dispose, "sentinel: lessonLoop service");
}

/** 两条宿主接线：每回合首步注入（waterfall）、销毁（清算）。 */
function wireSessionEvents(host: LessonsHost, runtime: LessonsRuntime): void {
  const disposers: (() => void)[] = [];
  const keep = (dispose: (() => void) | null): void => {
    if (dispose !== null) {
      disposers.push(dispose);
    }
  };
  keep(
    onOf(host, AGENT_PRE_STEP_EVENT, (...args: unknown[]): unknown => {
      const [payload, next] = args;
      const proceed = callableOf(next);
      let result: unknown;
      if (proceed === null) {
        result = undefined;
      } else if (isRecord(payload)) {
        const agent = agentFaceOf(payload["agent"]);
        const session = agent === null ? null : sessionFaceOf(agent.session);
        result = session === null ? proceed() : enterPreStep(runtime, session, payload, proceed);
      } else {
        result = proceed();
      }
      return result;
    }),
  );
  keep(
    onOf(host, SESSION_DISPOSED_EVENT, (...args: unknown[]): void => {
      const session = sessionFaceOf(args[0]);
      if (session === null) {
        return;
      }
      runtime.scans.delete(session.id);
      const first = !runtime.settled.has(session.id);
      void (async (): Promise<void> => {
        try {
          await settleSession(runtime, session.id, first);
        } catch (error) {
          console.warn(`[sentinel] lesson settle failed: ${reasonOf(error)}`);
        }
      })();
    }),
  );
  if (disposers.length > 0) {
    host.effect?.(
      () => () => {
        for (const dispose of disposers) {
          dispose();
        }
      },
      "sentinel: lesson session events",
    );
  }
}

/** 卸载：先把还没清算的会话落定，再关库（两者必须同一条释放器）。 */
function wireDispose(host: LessonsHost, runtime: LessonsRuntime): void {
  host.effect?.(
    () => async () => {
      try {
        await settleAll(runtime);
      } catch (error) {
        console.warn(`[sentinel] lesson dispose failed: ${reasonOf(error)}`);
      } finally {
        runtime.db?.close();
      }
    },
    "sentinel: lessons settle and close",
  );
}

// ── 常驻段 ────────────────────────────────────────────────────────────────

interface PromptSection {
  readonly name: string;
  readonly order: number;
  readonly text: () => string;
  readonly replacement: string;
  readonly retirement: string;
}

interface SystemPromptFace {
  readonly section: (section: PromptSection) => unknown;
}

function systemPromptOf(raw: unknown): SystemPromptFace | null {
  const section = methodOn(raw, "section");
  return section === null ? null : { section: (definition) => section(definition) };
}

/** 常驻段：开关与文案都实时读取，切语言时整段重挂一遍。 */
function wirePromptSection(host: LessonsHost, runtime: LessonsRuntime): void {
  const prompt = systemPromptOf(runtime.get("systemPrompt"));
  if (prompt === null) {
    return;
  }
  host.effect?.(() => {
    let disposeSection: (() => void) | null = null;
    const mount = (): void => {
      try {
        disposeSection?.();
      } catch (error) {
        console.warn(`[sentinel] lesson prompt section dispose failed: ${reasonOf(error)}`);
      }
      disposeSection = null;
      try {
        const messages = runtime.deps.messages();
        const dispose = disposeOf(
          prompt.section({
            name: SECTION_NAME,
            order: SECTION_ORDER,
            replacement: messages.sectionReplacement,
            retirement: messages.sectionRetirement,
            text: () => {
              const settings = runtime.deps.config();
              return settings.lessonsEnabled && settings.lessonsSectionEnabled
                ? renderSectionText(runtime.deps.messages())
                : "";
            },
          }),
        );
        if (dispose === null) {
          console.warn(
            "[sentinel] lesson prompt section registration returned no disposer; later locale changes cannot replace it",
          );
          return;
        }
        disposeSection = dispose;
      } catch (error) {
        console.warn(`[sentinel] lesson prompt section registration failed: ${reasonOf(error)}`);
      }
    };
    mount();
    const off = onOf(host, SETTINGS_UPDATED_EVENT, (...args: unknown[]) => {
      const [namespace] = args;
      if (namespace === LOCALE_SETTINGS_NAMESPACE) {
        mount();
      }
    });
    return () => {
      off?.();
      try {
        disposeSection?.();
      } catch (error) {
        console.warn(`[sentinel] lesson prompt section dispose failed: ${reasonOf(error)}`);
      }
    };
  }, "sentinel: lesson prompt section");
}

// ── /lessons-digest ───────────────────────────────────────────────────────

interface CommandResultFace {
  readonly kind: "success" | "error";
  readonly text: string;
}

interface CommandsFace {
  readonly register: (definition: Readonly<Record<string, unknown>>) => unknown;
}

function commandsOf(raw: unknown): CommandsFace | null {
  const register = methodOn(raw, "register");
  return register === null ? null : { register: (definition) => register(definition) };
}

function selectionIn(owner: unknown, name: string): ModelSelection | null {
  if (!isRecord(owner)) {
    return null;
  }
  const method = owner[name];
  if (typeof method !== "function") {
    return null;
  }
  const picked: unknown = Reflect.apply(method, owner, []);
  if (!isRecord(picked)) {
    return null;
  }
  const provider = nonBlankStrOf(picked["provider"]);
  const model = nonBlankStrOf(picked["model"]);
  if (provider === null || model === null) {
    return null;
  }
  const effort = nonBlankStrOf(picked["reasoningEffort"]);
  return { provider, model, ...(effort === null ? {} : { reasoningEffort: effort }) };
}

/** 提炼要的模型：先问这次调用的 agent，再退宿主的默认选择。 */
function selectionOf(agent: AgentFace, get: LessonsRuntime["get"]): ModelSelection | undefined {
  const { model } = agent;
  const fromAgent = selectionIn(model, "current");
  if (fromAgent !== null) {
    return fromAgent;
  }
  const fromDefaults = selectionIn(get("agentDefaultModel"), "currentSelection");
  return fromDefaults ?? undefined;
}

async function nextOf(iterator: unknown): Promise<IteratorResult<unknown>> {
  if (!isRecord(iterator)) {
    return { done: true, value: undefined };
  }
  const { next } = iterator;
  if (typeof next !== "function") {
    return { done: true, value: undefined };
  }
  const step: unknown = await Reflect.apply(next, iterator, []);
  if (!isRecord(step)) {
    return { done: true, value: undefined };
  }
  return step["done"] === true
    ? { done: true, value: undefined }
    : { done: false, value: step["value"] };
}

function llmOf(raw: unknown): LlmService | null {
  const stream = methodOn(raw, "stream");
  if (stream === null) {
    return null;
  }
  return {
    stream: (options): DigestStream => {
      const source: unknown = stream(options);
      return {
        [Symbol.asyncIterator]: (): AsyncIterator<unknown> => {
          const inner: unknown = isRecord(source)
            ? Reflect.get(source, Symbol.asyncIterator)
            : undefined;
          if (typeof inner !== "function") {
            throw new TypeError("[sentinel] llm.stream did not return an async iterable");
          }
          const iterator: unknown = Reflect.apply(inner, source, []);
          return {
            next: () => nextOf(iterator),
          };
        },
      };
    },
  };
}

function digestTextOf(
  result: Awaited<ReturnType<typeof runDigest>>,
  messages: SentinelLessonMessages,
): string {
  const lines = result.created.map((rule, index) => digestCreatedLine(rule, index + 1, messages));
  const created = fill(messages.digestCreated, {
    count: result.created.length,
    lines: lines.join("\n"),
  });
  const failed = fill(messages.digestPartialFailure, {
    count: result.created.length,
    failed: result.dropped.length,
  });
  if (result.created.length === 0) {
    if (result.dropped.length > 0) {
      return failed;
    }
    return fill(messages.digestNoNewRules, { count: result.feedbackCount });
  }
  return result.dropped.length === 0 ? created : `${created}\n${failed}`;
}

async function digestHandler(
  runtime: LessonsRuntime,
  invocation: Record<string, unknown>,
): Promise<CommandResultFace> {
  const settings = currentSettings(runtime);
  const messages = runtime.deps.messages();
  if (!settings.lessonsEnabled || !settings.lessonsReportEnabled) {
    return { kind: "error", text: messages.digestRejectedDisabled };
  }
  const agent = agentFaceOf(invocation["agent"]);
  const session = agent === null ? null : sessionFaceOf(agent.session);
  if (agent === null || session === null) {
    return { kind: "error", text: messages.digestRejectedNoSession };
  }
  const llm = llmOf(runtime.get("llm"));
  if (llm === null) {
    return { kind: "error", text: messages.digestRejectedNoLlm };
  }
  const read = await eventsOf(runtime, session.id);
  if (!read.ok) {
    console.warn(`[sentinel] lesson session read failed: ${read.error}`);
    return {
      kind: "error",
      text: fill(messages.digestFailed, { reason: `unreadable session events: ${read.error}` }),
    };
  }
  const { events } = read;
  const cwd = foldCwd(isRecord(session.header) ? session.header["cwd"] : undefined, events);
  const extra = strOf(invocation["rawInput"]) ?? undefined;
  try {
    const result = await runDigest(
      runtime.store,
      { id: session.id, ...(cwd === undefined ? {} : { header: { cwd } }) },
      llm,
      selectionOf(agent, runtime.get),
      {
        messages,
        events,
        timeoutMs: settings.digestTimeoutMs,
        ...(cwd === undefined ? {} : { cwd }),
        ...(extra === undefined ? {} : { extra }),
      },
    );
    return { kind: "success", text: digestTextOf(result, messages) };
  } catch (error) {
    console.warn(`[sentinel] lesson digest failed: ${reasonOf(error)}`);
    return { kind: "error", text: fill(messages.digestFailed, { reason: reasonOf(error) }) };
  }
}

function wireDigestCommand(host: LessonsHost, runtime: LessonsRuntime): void {
  const commands = commandsOf(runtime.get("commands"));
  if (commands === null) {
    return;
  }
  host.effect?.(() => {
    let dispose: (() => void) | null = null;
    const mount = (): void => {
      try {
        dispose?.();
      } catch (error) {
        console.warn(`[sentinel] lessons-digest command dispose failed: ${reasonOf(error)}`);
      }
      dispose = null;
      try {
        const messages = runtime.deps.messages();
        dispose = disposeOf(
          commands.register({
            name: "lessons-digest",
            description: messages.digestCommandDescription,
            input: { hint: messages.digestInputHint },
            recordInput: false,
            handler: async (invocation: unknown) =>
              digestHandler(runtime, isRecord(invocation) ? invocation : {}),
          }),
        );
        if (dispose === null) {
          console.warn(
            "[sentinel] lessons-digest command registration returned no disposer; later locale changes cannot replace it",
          );
        }
      } catch (error) {
        console.warn(`[sentinel] lessons-digest command registration failed: ${reasonOf(error)}`);
      }
    };
    mount();
    const off = onOf(host, SETTINGS_UPDATED_EVENT, (...args: unknown[]) => {
      const [namespace] = args;
      if (namespace === LOCALE_SETTINGS_NAMESPACE) {
        mount();
      }
    });
    return () => {
      off?.();
      try {
        dispose?.();
      } catch (error) {
        console.warn(`[sentinel] lessons-digest command dispose failed: ${reasonOf(error)}`);
      }
    };
  }, "sentinel: lessons-digest command");
}

// ── 衰减定时器 ────────────────────────────────────────────────────────────

interface TimerFace {
  readonly timeout: (callback: () => void, delayMs: number) => unknown;
}

function timerOf(raw: unknown): TimerFace | null {
  const timeout = methodOn(raw, "timeout");
  return timeout === null ? null : { timeout: (callback, delayMs) => timeout(callback, delayMs) };
}

async function decayOnce(runtime: LessonsRuntime): Promise<void> {
  if (!runtime.deps.config().lessonsEnabled) {
    return;
  }
  try {
    await runtime.store.runDecay();
  } catch (error) {
    console.warn(`[sentinel] lesson decay failed: ${reasonOf(error)}`);
  }
}

/** 衰减定时器：跑完一轮再排下一轮，卸载时先撤定时器再等在跑的那一轮。 */
export function wireDecayTimer(host: LessonsHost, runtime: LessonsRuntime): void {
  const timer = timerOf(runtime.get("std:timer"));
  if (timer === null) {
    return;
  }
  const intervalOf = (): number => runtime.deps.config().decayIntervalMs;
  host.effect?.(() => {
    const state = { stopped: false };
    const isStopped = (): boolean => state.stopped;
    const face = timer;
    let intervalMs = intervalOf();
    const loop = {
      pending: null as (() => void) | null,
      inflight: null as Promise<void> | null,
      clearPending(): void {
        if (this.pending === null) {
          return;
        }
        const stop = this.pending;
        this.pending = null;
        stop();
      },
      schedule(delayMs: number): void {
        intervalMs = delayMs;
        try {
          this.pending = disposeOf(
            face.timeout(() => {
              this.pending = null;
              void this.round();
            }, delayMs),
          );
        } catch (error) {
          console.warn(`[sentinel] lesson decay timer registration failed: ${reasonOf(error)}`);
          return;
        }
        if (this.pending === null) {
          console.warn(
            "[sentinel] lesson decay timer registration returned no disposer; decay will not repeat",
          );
        }
      },
      async round(): Promise<void> {
        if (isStopped()) {
          return;
        }
        const current = decayOnce(runtime);
        this.inflight = current;
        try {
          await current;
        } finally {
          this.inflight = null;
        }
        if (isStopped()) {
          return;
        }
        this.schedule(intervalOf());
      },
    };
    const off = onOf(host, SETTINGS_UPDATED_EVENT, (..._args: unknown[]) => {
      // 设置条目卸载时设置服务仍会广播文档更新；残缺宿主也可能没有 get。
      // 两种情形下取值接口都不可读，直接跳过，不读快照、不触发回落告警。
      // get 缺失由 settingsReaderAvailable 内部判空，不能在外面再用 !== undefined 短路。
      if (!settingsReaderAvailable(host.get)) {
        return;
      }
      const next = intervalOf();
      if (next === intervalMs) {
        return;
      }
      intervalMs = next;
      if (loop.inflight !== null) {
        return;
      }
      loop.clearPending();
      loop.schedule(intervalMs);
    });
    void loop.round();
    return async () => {
      state.stopped = true;
      off?.();
      loop.clearPending();
      await loop.inflight;
    };
  }, "sentinel: lesson decay timer");
}

// ── 入口 ──────────────────────────────────────────────────────────────────

/**
 * 装配经验库：建库 → 挂服务 → 三条会话事件 → 卸载结束 → 常驻段 → 命令 → 衰减。
 * 任一段缺席（没有 commands / systemPrompt / std:timer / sessionQuery）都只是一处降级，不让装配失败。
 * @param host 宿主面（`get` / `on` / `effect` / `provide`，都可缺）
 * @param deps 设置与文案两个实时读取取值
 */
export function wireLessons(host: LessonsHost, deps: LessonsDeps): void {
  const runtime = runtimeOf(host, deps);
  provideService(host, runtime);
  wireSessionEvents(host, runtime);
  wireDispose(host, runtime);
  wirePromptSection(host, runtime);
  wireDigestCommand(host, runtime);
  wireDecayTimer(host, runtime);
  host.effect?.(() => {
    // effect 工厂在装配期执行：这里才是「启动时补算」，不是卸载时。
    void (async (): Promise<void> => {
      try {
        await recoverLedgersOnce(runtime);
      } catch (error) {
        console.warn(`[sentinel] lesson ledger recovery failed: ${reasonOf(error)}`);
      }
    })();
    return (): void => {
      // 补算本身没有可撤销的副作用；卸载后在 settleAll 里等它落地。
    };
  }, "sentinel: lesson ledger recovery");
}
