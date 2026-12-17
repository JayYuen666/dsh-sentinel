// 经验库的持久层：一个 SQLite 文件同时承载规则卡与经验流水。
//
// 规则卡是 CAS 写（revision 比对，冲突要交回执），经验流水是只追加的派生数据（失败只记日志）。
// 两者共用一份连接与同一套事务语句，但失败纪律不同，所以对外是两个端口。

import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { errorText, fieldOf } from "@jayyuen66/dsh-plugin-shared/tool";

import { ensureLessonSchema } from "./db-schema.ts";
import type { LessonRecord, RuleCard } from "./lesson-schema.ts";
import { normalizeLessonRow, normalizeRuleCardRow } from "./lesson-schema.ts";
import { capEvidence } from "./rule-evidence.ts";

const LOG_PREFIX = "[sentinel]";
const BUSY_TIMEOUT_MS = 5000;
const BEGIN_SQL = "BEGIN IMMEDIATE";
const TRIM_BATCH = 256;
const REVISION_KEY = "revision";
const EMPTY_IDS = "[]";

/** 记一笔计数用的 UPSERT。 */
const NOTE_LEDGER_SQL =
  "INSERT INTO session_ledger(session_id, project, violated, passed, settled_at, exposure_at, updated_at) " +
  "VALUES(?, ?, ?, ?, NULL, NULL, ?) ON CONFLICT(session_id, project) DO UPDATE SET " +
  "violated = excluded.violated, passed = excluded.passed, updated_at = excluded.updated_at";

/** 结清记录用的 UPSERT。 */
const SETTLE_LEDGER_SQL =
  "INSERT INTO session_ledger(session_id, project, violated, passed, settled_at, exposure_at, updated_at) " +
  "VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, project) DO UPDATE SET " +
  "violated = excluded.violated, passed = excluded.passed, settled_at = excluded.settled_at, " +
  "exposure_at = excluded.exposure_at, updated_at = excluded.updated_at";

/** 记录读出的公共列段：三个读语句共用同一份列序。 */
const LEDGER_SELECT =
  "SELECT session_id, project, violated, passed, settled_at, exposure_at FROM session_ledger ";

type SqlStatement = ReturnType<DatabaseSync["prepare"]>;

/** 打开库所需的最小参数：路径之外的策略都由调用方决定。 */
export interface LessonDbOptions {
  readonly path: string;
  /** 时钟注入：测试要钉时间戳，不靠真钟。 */
  readonly now?: () => number;
  /** 已结算且队列为空的记录行保留上限（0 = 不设上限）。 */
  readonly maxSettledLedgerRows?: number;
}

/** 记录的一行：`violated` / `passed` 是**还没计进规则库**的 id 队列。
 *
 *  队列语义是「恰好一次」的全部机制：每一笔在库里排队，清算成功时在规则计数那个事务里被取走。
 *  `settledAt` = 队列最后一次被清空的时刻（排查用）；`exposureAt` = 暴露度被计过的时刻
 *  （NULL = 还没计）。两者必须分开：补算走零暴露度，不能让它的落定把「暴露度还没计」一并抹掉。
 */
export interface LedgerRow {
  readonly sessionId: string;
  readonly project: string;
  readonly violated: readonly string[];
  readonly passed: readonly string[];
  readonly settledAt: number | null;
  readonly exposureAt: number | null;
}

/** 已结算空队列记录的默认保留上限。极旧会话再次 resume 可能重复计 exposure，这是有界保留的已知代价。 */
export const DEFAULT_MAX_SETTLED_LEDGER_ROWS = 10_000;

/** 「记录已被别处取走」的错误名：调用方按 name 认这个信号，不按类型。
 *
 *  它不是故障而是**必须回滚**的信号：继续写就等于把同一笔再计一次。抛错让规则写整笔回滚，
 *  调用方据此判定「这一场已经清过」。
 */
export const LEDGER_CONSUMED_ELSEWHERE = "LedgerConsumedElsewhereError";

export function ledgerConsumedElsewhere(sessionId: string, project: string): Error {
  const error = new Error(`ledger row already consumed: ${sessionId} / ${project}`);
  error.name = LEDGER_CONSUMED_ELSEWHERE;
  return error;
}

/** 一次规则读的结果：`usable` 为 false 时 `cards` 不可用于写回。 */
export interface RulesRead {
  readonly revision: number;
  readonly cards: RuleCard[];
  readonly usable: boolean;
}

/** 规则写回执：冲突表示别人先写过，调用方要重读后再试。 */
export type RulesWriteOutcome = "persisted" | "conflict" | "rejected" | "consumed";

/** CAS 提交成功后的同步钩子：与规则计数落在同一个事务里。 */
export type RulesPersistedHook = () => void;

/** 规则读写的端口形状。 */
export interface RulesRepository {
  readonly load: () => RulesRead;
  /** 本（会话, 项目）的曝光度是否已经计过：重复的结束边不再给 `samples` 加一。 */
  readonly exposureCounted?: (sessionId: string, project: string) => boolean;
  /** 只读的规则介质没有写回口：调用方看到这一位缺席就直接按落盘失败收场。 */
  readonly save?: (
    cards: readonly RuleCard[],
    revision: number,
    onPersisted?: RulesPersistedHook,
  ) => Promise<RulesWriteOutcome>;
}

/** 库-backed 的规则端口：写回口一定在场。 */
export interface WritableRulesRepository extends RulesRepository {
  readonly save: (
    cards: readonly RuleCard[],
    revision: number,
    onPersisted?: RulesPersistedHook,
  ) => Promise<RulesWriteOutcome>;
}

/** 经验流水的端口形状。 */
export interface LessonsLog {
  readonly append: (record: LessonRecord, maxBytes: number) => void;
  readonly recent: (project?: string, limit?: number) => readonly LessonRecord[];
  readonly count: () => number;
}

/** 目录按仅属主可进建；已存在的目录不动（mode 只在创建时生效）。 */
function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** 库文件收紧到仅属主可读写：Windows 上 chmod 只改只读位，失败不影响可用性。 */
function hardenFile(file: string): void {
  try {
    chmodSync(file, 0o600);
  } catch {
    // gates-allow: 文件系统不支持 POSIX 权限位时保持默认权限，库照常可用
  }
}

/** 关闭连接但不让关闭本身抛错：调用点都处在失败路径上。 */
function closeQuietly(db: DatabaseSync | null): void {
  if (db === null) {
    return;
  }
  try {
    db.close();
  } catch {
    // gates-allow: 失败路径上的关闭只求释放句柄，关闭失败没有补救动作
  }
}

/** 经验的去重键：同一条记录重复追加只落一次。
 *
 *  数据库层这一位替代了「插入前全表 `WHERE NOT EXISTS`」的写法：后者每追加一条都扫一遍全表，
 *  库一大就退化；唯一索引把判重交给存储引擎，重放的成本是一行索引查找。
 */
function dedupeKeyOf(record: LessonRecord): string {
  return JSON.stringify([
    record.project,
    record.category,
    record.signature,
    record.source,
    record.ts,
    record.sessionId ?? null,
    record.turn ?? null,
    record.detail,
  ]);
}

function payloadOf(record: LessonRecord): string {
  return JSON.stringify(record);
}

function cardPayloadOf(card: RuleCard): string {
  return JSON.stringify(card);
}

/** 读一行文本列；非字符串当作缺失。 */
function textOf(row: unknown, key: string): string | null {
  const value = fieldOf(row, key);
  return typeof value === "string" ? value : null;
}

/** 读一行整数列；非安全整数当作缺失。 */
function intOf(row: unknown, key: string): number | null {
  const value = fieldOf(row, key);
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

/** 可空时间戳列 → number | null（坏值折 null：时间戳列要么是有效毫秒，要么就是没打过）。 */
function timeOf(row: unknown, key: string): number | null {
  const value = fieldOf(row, key);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** JSON 列 → 字符串数组；坏值折空数组（记录是可选补算的输入，坏一行不该让整场会话清不了算）。 */
function stringArrayOf(text: unknown): string[] {
  if (typeof text !== "string") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    // gates-allow: 坏 JSON 折空数组；记录只是补算输入
    return [];
  }
}

/** 记录保留上限归一：缺省/非有限/负数退回默认；小数截成整数；0 表示不设上限。 */
function ledgerLimitOf(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return DEFAULT_MAX_SETTLED_LEDGER_ROWS;
  }
  return Math.trunc(value);
}

interface LessonCacheEntry {
  readonly key: string;
  readonly rows: LessonRecord[];
}

interface RulesCacheEntry {
  readonly key: string;
  readonly read: RulesRead;
}

/** 删除最旧的一小批；返回是否真的删了行。 */
function trimBatch(
  oldest: SqlStatement,
  remove: SqlStatement,
  maxBytes: number,
  state: { totalBytes: number; rowCount: number },
): boolean {
  let deleted = false;
  for (const row of oldest.all(TRIM_BATCH)) {
    if (state.totalBytes <= maxBytes || state.rowCount <= 1) {
      break;
    }
    const id = fieldOf(row, "id");
    const len = fieldOf(row, "len");
    // id 是 INTEGER PRIMARY KEY（rowid 别名），len 由 NOT NULL payload 算出，两支都是磁盘层防御。
    /* v8 ignore next —— id/len 的 SQLite 类型不可构造为非整数 */
    if (typeof id === "number" && typeof len === "number") {
      remove.run(id);
      state.totalBytes -= len;
      state.rowCount -= 1;
      deleted = true;
    }
  }
  return deleted;
}

/** 经验库：打开即建表，关闭幂等。 */
export class LessonDb {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly maxSettledLedgerRows: number;
  private localWrites = 0;
  private rulesLocalWrites = 0;
  private lessonCache: LessonCacheEntry | null = null;
  private rulesCache: RulesCacheEntry | null = null;
  private closed = false;
  private dbClosed = false;
  private inTransaction = false;
  /** 规则读写端口。 */
  public readonly rules: WritableRulesRepository;
  /** 经验流水端口。 */
  public readonly lessons: LessonsLog;

  private constructor(db: DatabaseSync, now: () => number, maxSettledLedgerRows: number) {
    this.db = db;
    this.now = now;
    this.maxSettledLedgerRows = maxSettledLedgerRows;
    this.rules = {
      load: () => this.loadRules(),
      save: (cards, revision, onPersisted) =>
        Promise.resolve(this.saveRulesNow(cards, revision, onPersisted)),
    };
    this.lessons = {
      append: (record, maxBytes) => {
        this.appendLesson(record, maxBytes);
      },
      recent: (project, limit) => this.readLessons(project, limit),
      count: () => this.lessonsCount(),
    };
  }

  /** 打开库并保证表结构是最新的一版；打不开回 null（经验闭环整体降级，不影响宿主）。 */
  public static open(options: LessonDbOptions): LessonDb | null {
    const file = options.path;
    let db: DatabaseSync | null = null;
    try {
      ensureDir(path.dirname(file));
      db = new DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS });
      hardenFile(file);
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      ensureLessonSchema(db);
      db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)").run(REVISION_KEY, "0");
      const instance = new LessonDb(
        db,
        options.now ?? Date.now,
        ledgerLimitOf(options.maxSettledLedgerRows),
      );
      instance.pruneSettledLedger();
      return instance;
    } catch (error) {
      closeQuietly(db);
      console.error(`${LOG_PREFIX} lesson database unavailable: ${errorText(error)}`);
      return null;
    }
  }

  /** 关闭连接；重复调用不再动作。第一次关闭失败时读写已降级，但底层连接仍开着的会再试一次。 */
  public close(): void {
    if (this.dbClosed) {
      return;
    }
    try {
      this.db.close();
    } catch (error) {
      // gates-allow: 关闭失败只记日志；再抛会把调用方的结束流程打断
      console.error(`${LOG_PREFIX} lesson database close failed: ${errorText(error)}`);
    } finally {
      // 关闭失败时读写面一律降级；但只有底层句柄确实释放了才不再重试，避免残留锁文件。
      this.closed = true;
      if (!this.db.isOpen) {
        this.dbClosed = true;
      }
    }
  }

  /** 当前规则版本位：读不到或不是安全整数时按 0 处理。 */
  public revision(): number {
    const text = textOf(
      this.db.prepare("SELECT value FROM meta WHERE key = ?").get(REVISION_KEY),
      "value",
    );
    const parsed = text === null ? Number.NaN : Math.trunc(Number(text));
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  }

  /** 规则条数。 */
  public rulesCount(): number {
    return this.countOf("rules");
  }

  /** 经验流水条数。 */
  public lessonsCount(): number {
    return this.cachedLessons().length;
  }

  /** 库里有没有到过经验（提炼背景为空与否的判据）。 */
  public hasLessons(): boolean {
    return this.lessonsCount() > 0;
  }

  /** 读全部经验（可选按工程过滤）；`limit > 0` 取最近 N 条。 */
  public readLessons(project?: string, limit = 0): LessonRecord[] {
    const rows =
      project === undefined
        ? this.cachedLessons()
        : this.cachedLessons().filter((record) => record.project === project);
    return limit > 0 ? rows.slice(-limit) : rows;
  }

  private countOf(table: string): number {
    if (this.closed) {
      return 0;
    }
    const row = this.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get();
    return intOf(row, "total") ?? 0;
  }

  private setMetaValue(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  /** 读规则（带缓存）：坏行只让这次读不可信，不抛给调用方。 */
  private loadRules(): RulesRead {
    if (this.closed) {
      return { revision: 0, cards: [], usable: false };
    }
    const key = `${String(this.dataVersion())}:${String(this.rulesLocalWrites)}`;
    if (this.rulesCache?.key === key) {
      return this.rulesCache.read;
    }
    const read = this.readRuleRows();
    this.rulesCache = { key, read };
    return read;
  }

  private readRuleRows(): RulesRead {
    const revision = this.revision();
    const rows = this.db.prepare("SELECT payload FROM rules").all();
    const cards: RuleCard[] = [];
    let usable = true;
    for (const row of rows) {
      const payload = textOf(row, "payload");
      const card = payload === null ? null : LessonDb.parseCard(payload);
      if (card === null) {
        usable = false;
      } else {
        cards.push(card);
      }
    }
    if (!usable) {
      console.error(`${LOG_PREFIX} rule rows unreadable; the rule library will not be rewritten`);
    }
    return { revision, cards, usable };
  }

  private static parseCard(payload: string): RuleCard | null {
    try {
      return normalizeRuleCardRow(JSON.parse(payload));
    } catch {
      // gates-allow: 坏 payload 由调用方折成「读不可信」，这里不重复记日志
      return null;
    }
  }

  /** CAS 写回规则：版本位不符即冲突，任何一步失败整体回滚。 */
  public saveRulesNow(
    cards: readonly RuleCard[],
    revision: number,
    onPersisted?: RulesPersistedHook,
  ): RulesWriteOutcome {
    if (this.closed || !Number.isSafeInteger(revision) || revision < 0) {
      return "rejected";
    }
    try {
      this.beginNow();
      if (this.revision() !== revision) {
        this.commitNow();
        return "conflict";
      }
      const capped = capEvidence(cards);
      this.writeCards(capped);
      this.deleteMissingCards(capped);
      this.setMetaValue(REVISION_KEY, String(revision + 1));
      // 会话结算的度量与规则计数必须同生共死：回调抛错时下面的 catch 整体回滚。
      onPersisted?.();
      this.commitNow();
      this.localWrites += 1;
      this.rulesLocalWrites += 1;
      return "persisted";
    } catch (error) {
      this.rollbackQuietly();
      if (error instanceof Error && error.name === LEDGER_CONSUMED_ELSEWHERE) {
        // 记录已被别的进程取走：这笔规则计数不能再写，但它是可预期的并发结果，不是故障。
        return "consumed";
      }
      console.error(`${LOG_PREFIX} rule write failed: ${errorText(error)}`);
      return "rejected";
    }
  }

  private writeCards(cards: readonly RuleCard[]): void {
    const upsert = this.db.prepare(
      "INSERT INTO rules(id, project, status, updated_at, payload) VALUES(?, ?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET project = excluded.project, status = excluded.status, " +
        "updated_at = excluded.updated_at, payload = excluded.payload",
    );
    for (const card of cards) {
      upsert.run(card.id, card.project, card.status, card.updatedAt, cardPayloadOf(card));
    }
  }

  private deleteMissingCards(cards: readonly RuleCard[]): void {
    const alive = new Set(cards.map((card) => card.id));
    const remove = this.db.prepare("DELETE FROM rules WHERE id = ?");
    for (const row of this.db.prepare("SELECT id FROM rules").all()) {
      const id = textOf(row, "id");
      if (id !== null && !alive.has(id)) {
        remove.run(id);
      }
    }
  }

  private beginNow(): void {
    this.db.exec(BEGIN_SQL);
    this.inTransaction = true;
  }

  private commitNow(): void {
    this.db.exec("COMMIT");
    this.inTransaction = false;
  }

  private rollbackQuietly(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // gates-allow: 事务可能根本没开（BEGIN 前就失败），回滚一次失败是正常情形
    } finally {
      this.inTransaction = false;
    }
  }

  /** 追加一条经验；`maxBytes > 0` 时按 payload 的 UTF-8 字节总长裁最旧。 */
  public appendLesson(record: LessonRecord, maxBytes: number): void {
    try {
      this.db
        .prepare(
          "INSERT INTO lessons(ts, project, session_id, payload, dedupe_key) VALUES(?, ?, ?, ?, ?) " +
            "ON CONFLICT(dedupe_key) DO NOTHING",
        )
        .run(
          record.ts,
          record.project,
          record.sessionId ?? null,
          payloadOf(record),
          dedupeKeyOf(record),
        );
      this.localWrites += 1;
      if (maxBytes > 0) {
        this.trimLessons(maxBytes);
      }
    } catch (error) {
      // gates-allow: 流水是派生数据，热路径不许抛穿；下一次读会自行校正
      console.error(`${LOG_PREFIX} lesson append failed: ${errorText(error)}`);
    }
  }

  /** 按 payload 的 UTF-8 字节总长裁最旧，永远保留最新一条。 */
  public trimLessons(maxBytes: number): void {
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      return;
    }
    this.beginNow();
    try {
      // 计数与裁剪必须在同一把写锁下读：BEGIN 之前读的快照会让并发裁剪把行删到 1 条以下。
      const stats = this.lessonStats();
      if (stats.totalBytes <= maxBytes || stats.rowCount <= 1) {
        this.commitNow();
        return;
      }
      const state = { totalBytes: stats.totalBytes, rowCount: stats.rowCount };
      const oldest = this.db.prepare(
        "SELECT id, LENGTH(CAST(payload AS BLOB)) " +
          "+ COALESCE(LENGTH(CAST(dedupe_key AS BLOB)), 0) AS len FROM lessons ORDER BY id LIMIT ?",
      );
      const remove = this.db.prepare("DELETE FROM lessons WHERE id = ?");
      while (state.totalBytes > maxBytes && state.rowCount > 1) {
        /* v8 ignore next —— 计数器由触发器维护；只有外部手工改坏计数且表已空才会走到 */
        if (!trimBatch(oldest, remove, maxBytes, state)) {
          break;
        }
      }
      this.commitNow();
      // 裁剪改了 lessons 表：缓存键只含 dataVersion 与本连接写次数，不推进它会读到裁剪前的行。
      this.localWrites += 1;
    } catch (error) {
      this.rollbackQuietly();
      throw error;
    }
  }

  /** 流水计数：正常只读一行，计数器缺失时按全表重建一次。 */
  private lessonStats(): { totalBytes: number; rowCount: number } {
    const row = this.db
      .prepare("SELECT total_bytes, row_count FROM lesson_stats WHERE id = 1")
      .get();
    const totalBytes = intOf(row, "total_bytes");
    const rowCount = intOf(row, "row_count");
    if (totalBytes !== null && rowCount !== null) {
      return { totalBytes, rowCount };
    }
    return this.rebuildStats();
  }

  private rebuildStats(): { totalBytes: number; rowCount: number } {
    const rebuilt = this.db
      .prepare(
        "SELECT COALESCE(SUM(LENGTH(CAST(payload AS BLOB)) + " +
          "COALESCE(LENGTH(CAST(dedupe_key AS BLOB)), 0)), 0) AS total_bytes, COUNT(*) AS row_count " +
          "FROM lessons",
      )
      .get();
    const totalBytes = intOf(rebuilt, "total_bytes") ?? 0;
    const rowCount = intOf(rebuilt, "row_count") ?? 0;
    this.db
      .prepare(
        "INSERT INTO lesson_stats(id, total_bytes, row_count) VALUES(1, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET total_bytes = excluded.total_bytes, " +
          "row_count = excluded.row_count",
      )
      .run(totalBytes, rowCount);
    return { totalBytes, rowCount };
  }

  /** 全量有效经验（坏行跳过），带缓存。 */
  private cachedLessons(): LessonRecord[] {
    if (this.closed) {
      return [];
    }
    const key = `${String(this.dataVersion())}:${String(this.localWrites)}`;
    if (this.lessonCache?.key === key) {
      return this.lessonCache.rows;
    }
    const rows = this.readLessonRecords();
    this.lessonCache = { key, rows };
    return rows;
  }

  /** `PRAGMA data_version`：别的连接改过库就变；读不到按 0 处理（缓存每次失效）。 */
  private dataVersion(): number {
    try {
      /* v8 ignore next —— PRAGMA data_version 恒为整数，非 number 不可构造 */
      return intOf(this.db.prepare("PRAGMA data_version").get(), "data_version") ?? 0;
    } catch {
      // gates-allow: 连接已关时退回逐次重读，不会把旧数据当新数据
      return 0;
    }
  }

  private readLessonRecords(): LessonRecord[] {
    const rows = this.db.prepare("SELECT payload FROM lessons ORDER BY id").all();
    const out: LessonRecord[] = [];
    for (const row of rows) {
      const payload = textOf(row, "payload");
      const record = payload === null ? null : LessonDb.parseLesson(payload);
      if (record !== null) {
        out.push(record);
      }
    }
    return out;
  }

  private static parseLesson(payload: string): LessonRecord | null {
    try {
      return normalizeLessonRow(JSON.parse(payload));
    } catch {
      // gates-allow: 坏 payload 直接跳过；坏行数由读侧统一记录
      return null;
    }
  }

  /** 在记录里排一笔计数（同一 id 重复排队不增长队列）。
   *
   *  读改写必须在事务里：先 SELECT 再 UPSERT 时，两条语句之间别的进程也能写，后写的一方会把先写的
   *  那笔整格覆盖（丢一笔计数且没有日志）。写失败只记日志——记录是清算的输入，丢了顶多少记一次，
   *  不能让上报路径抛错。
   */
  public noteLedger(
    sessionId: string,
    project: string,
    kind: "violated" | "passed",
    ruleId: string,
  ): void {
    try {
      this.beginNow();
      try {
        const row = this.db
          .prepare(
            "SELECT violated, passed FROM session_ledger WHERE session_id = ? AND project = ?",
          )
          .get(sessionId, project);
        const violated = new Set(stringArrayOf(fieldOf(row, "violated")));
        const passed = new Set(stringArrayOf(fieldOf(row, "passed")));
        (kind === "violated" ? violated : passed).add(ruleId);
        this.db
          .prepare(NOTE_LEDGER_SQL)
          .run(
            sessionId,
            project,
            JSON.stringify([...violated]),
            JSON.stringify([...passed]),
            this.now(),
          );
        this.commitNow();
      } catch (error) {
        this.rollbackQuietly();
        throw error;
      }
    } catch (error) {
      // gates-allow: 记录写入失败只日志；会话结束不能因统计面失败而抛穿
      console.error(`${LOG_PREFIX} ledger write failed: ${errorText(error)}`);
    }
  }

  /** 本会话**还有事要做**的记录行：待计队列非空，或暴露度还没计过。 */
  public pendingLedger(sessionId: string): LedgerRow[] {
    return this.pendingRows(
      `${LEDGER_SELECT}WHERE session_id = ? AND (settled_at IS NULL OR exposure_at IS NULL OR violated <> ? OR passed <> ?) ORDER BY project`,
      sessionId,
      EMPTY_IDS,
      EMPTY_IDS,
    );
  }

  /** 单行读取（**含已落定行**）：清算前用来辨认「这一场已经结清」的那条边。 */
  /** 曝光度是否已计：记录行的 `exposure_at` 就是这一位的持久化记录。 */
  public exposureCounted(sessionId: string, project: string): boolean {
    return (this.ledgerRow(sessionId, project)?.exposureAt ?? null) !== null;
  }

  public ledgerRow(sessionId: string, project: string): LedgerRow | null {
    const rows = this.pendingRows(
      `${LEDGER_SELECT}WHERE session_id = ? AND project = ?`,
      sessionId,
      project,
    );
    return rows[0] ?? null;
  }

  /** 启动补算的全表入口：一次读出队列非空的全部记录行，由宿主逐会话清算。
   *
   *  进程被 kill 之后既没有会话监听、也等不到销毁事件，pending 行会永久躺在库里——补算必须从库这一侧
   *  主动找账。只返回队列非空的行：队列空但暴露度未计的行补不了任何东西，扫进来只会每次开机白转一圈。
   */
  public pendingLedgerAll(): LedgerRow[] {
    return this.pendingRows(
      `${LEDGER_SELECT}WHERE violated <> ? OR passed <> ? ORDER BY session_id, project`,
      EMPTY_IDS,
      EMPTY_IDS,
    );
  }

  private pendingRows(sql: string, ...params: readonly string[]): LedgerRow[] {
    try {
      const rows = this.db.prepare(sql).all(...params);
      return rows
        .map((row): LedgerRow | null => {
          const sessionId = textOf(row, "session_id");
          const project = textOf(row, "project");
          if (sessionId === null || project === null) {
            return null;
          }
          return {
            sessionId,
            project,
            violated: stringArrayOf(fieldOf(row, "violated")),
            passed: stringArrayOf(fieldOf(row, "passed")),
            settledAt: timeOf(row, "settled_at"),
            exposureAt: timeOf(row, "exposure_at"),
          };
        })
        .filter((row): row is LedgerRow => row !== null);
    } catch (error) {
      console.error(`${LOG_PREFIX} ledger read failed: ${errorText(error)}`);
      return [];
    }
  }

  /** 在**规则计数所在的那个事务里**结清记录：取走本次计过的 id，队列空了打 settled_at。
   *
   *  这是「恰好一次」的全部机制：取走与计数在同一个 BEGIN IMMEDIATE 里提交，崩溃只会两个都没发生。
   *  另一条连接抢先取走时本方看到的队列已不含那些 id，于是抛错让整笔回滚——不许把同一笔计两遍。
   *
   *  暴露度不抛：countExposure 为真但 exposure_at 已有值时，只说明这一场的暴露度早先已经计过
   *  （重复的结束边），本次要计的是新进队列的 suppressed——按「不再计暴露度」落笔即可。
   *
   *  由 LessonStore 的 sessionEnded 同事务回调调用，故**不吞错**：吞掉就会得到「规则计数已提交、
   *  记录仍 pending」的裂缝，下一次补算再计一遍。
   */
  public settleLedgerNow(
    sessionId: string,
    project: string,
    expected: { readonly violated: readonly string[]; readonly passed: readonly string[] },
    countExposure: boolean,
  ): void {
    const own = !this.inTransaction;
    if (own) {
      this.beginNow();
    }
    try {
      this.settleLedgerNowInTransaction(sessionId, project, expected, countExposure);
      if (own) {
        this.commitNow();
      }
    } catch (error) {
      if (own) {
        this.rollbackQuietly();
      }
      throw error;
    }
  }

  private settleLedgerNowInTransaction(
    sessionId: string,
    project: string,
    expected: { readonly violated: readonly string[]; readonly passed: readonly string[] },
    countExposure: boolean,
  ): void {
    const row = this.db
      .prepare(
        "SELECT violated, passed, settled_at, exposure_at FROM session_ledger WHERE session_id = ? AND project = ?",
      )
      .get(sessionId, project);
    const violated = new Set(stringArrayOf(fieldOf(row, "violated")));
    const passed = new Set(stringArrayOf(fieldOf(row, "passed")));
    const missing =
      expected.violated.some((id) => !violated.has(id)) ||
      expected.passed.some((id) => !passed.has(id));
    // 行不存在不是「被别处取走」，而是这一场从头到尾没成功排队：此时 expected 来自内存桶，
    // 必须允许新建空行把它结清；否则整笔回滚，内存条目永远卡在 pending。
    if (missing && row !== undefined) {
      throw ledgerConsumedElsewhere(sessionId, project);
    }
    for (const id of expected.violated) {
      violated.delete(id);
    }
    for (const id of expected.passed) {
      passed.delete(id);
    }
    const now = this.now();
    const drained = violated.size === 0 && passed.size === 0;
    const settledAt = timeOf(row, "settled_at");
    const exposureAt = timeOf(row, "exposure_at");
    // 两个时间戳列都要按「数字或 NULL」绑参：字段读出来是 unknown，直绑会让参数类型漏成 unknown。
    const nextExposureAt = countExposure && exposureAt === null ? now : exposureAt;
    const nextSettledAt = drained ? now : settledAt;
    this.db
      .prepare(SETTLE_LEDGER_SQL)
      .run(
        sessionId,
        project,
        JSON.stringify([...violated]),
        JSON.stringify([...passed]),
        nextSettledAt,
        nextExposureAt,
        now,
      );
    // 记录与规则计数都不在 lessons 表里，这里不动 localWrites：那会让经验缓存整片失效。
    // 结算后顺手把已结算空队列收到上限内：常驻宿主不重启，只靠开机裁剪会让表一直长。
    this.pruneSettledLedger();
  }

  /** 已结算且队列为空的记录行只保留最近的 N 条。
   *
   *  为什么只裁这一种：settled_at 非空但队列仍有 id 的行是还没计进规则库的待办，删掉等于静默丢一次计数。
   */
  public pruneSettledLedger(): void {
    if (this.maxSettledLedgerRows <= 0) {
      return;
    }
    try {
      const counted = this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM session_ledger WHERE settled_at IS NOT NULL AND violated = ? AND passed = ?",
        )
        .get(EMPTY_IDS, EMPTY_IDS);
      const total = intOf(counted, "n") ?? 0;
      if (total <= this.maxSettledLedgerRows) {
        return;
      }
      this.db
        .prepare(
          "DELETE FROM session_ledger WHERE rowid IN (" +
            "SELECT rowid FROM session_ledger WHERE settled_at IS NOT NULL AND violated = ? AND passed = ? " +
            "ORDER BY settled_at DESC, updated_at DESC, rowid DESC LIMIT -1 OFFSET ?)",
        )
        .run(EMPTY_IDS, EMPTY_IDS, this.maxSettledLedgerRows);
    } catch (error) {
      // gates-allow: 记录是丢了可重算的派生状态，不能在开机路径上把库打成打不开
      console.error(`${LOG_PREFIX} ledger prune failed: ${errorText(error)}`);
    }
  }
}
