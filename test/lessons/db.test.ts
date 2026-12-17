// test/lessons/db.test.ts —— 经验库的持久层：建表、CAS 写回、流水去重与记录恰好一次。
//
// 这一层全部走真实 SQLite 文件：它要回答的正是「进程再起来还读得到吗」，
// 内存替身测不出那条判据。每个用例一个临时库，用完连目录一起删。

import { describe, it, onTestFinished, vi } from "vitest";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { LEDGER_CONSUMED_ELSEWHERE, LessonDb } from "../../lib/lessons/lesson-db.ts";
import type { LedgerRow } from "../../lib/lessons/lesson-db.ts";
import type { LessonRecord, RuleCard } from "../../lib/lessons/lesson-schema.ts";

const CLOSE_BOOM = "close boom";

let sandbox: string | undefined;

/** 本次用例的沙箱根：一个用例里多次 open 共用它，清理挂在用例结束上。 */
function sandboxDir(): string {
  if (sandbox === undefined) {
    const created = mkdtempSync(path.join(os.tmpdir(), "sentinel-lessons-db-"));
    sandbox = created;
    onTestFinished(() => {
      rmSync(created, { recursive: true, force: true });
      sandbox = undefined;
    });
  }
  return sandbox;
}

/** 库路径落在还不存在的嵌套目录里：`open` 必须自己把目录建出来。 */
function dbPath(): string {
  return path.join(sandboxDir(), "nested", "lessons.db");
}

function openAt(now?: () => number): LessonDb {
  const db = LessonDb.open(now === undefined ? { path: dbPath() } : { path: dbPath(), now });
  if (db === null) {
    throw new Error("经验库在临时目录里打不开");
  }
  onTestFinished(() => {
    db.close();
  });
  return db;
}

/** 另开一条连接改库，模拟别的进程写坏行。 */
function rawAt(): DatabaseSync {
  const raw = new DatabaseSync(path.join(sandboxDir(), "nested", "lessons.db"));
  onTestFinished(() => {
    raw.close();
  });
  return raw;
}

const CLOSE_DESC: PropertyDescriptor | undefined = Object.getOwnPropertyDescriptor(
  DatabaseSync.prototype,
  "close",
);

/** 调捕获下来的原型方法：方法一旦被 spy 替换，直接读原型会递归。 */
function callReal(
  method: unknown,
  label: string,
  that: DatabaseSync,
  ...args: readonly unknown[]
): unknown {
  if (typeof method !== "function") {
    throw new TypeError(`node:sqlite 缺少 ${label}`);
  }
  return Reflect.apply(method, that, args);
}

/** 取队列里的第 N 行：`rows[0]?.x` 会被判成多余可选链，走这层薄封装。 */
function rowAt(rows: readonly LedgerRow[], index: number): LedgerRow | undefined {
  return rows[index];
}

/** 一条最小可用的规则卡。 */
function card(overrides: Partial<RuleCard> = {}): RuleCard {
  return {
    id: "rule-1",
    project: "p1",
    category: "gate-failure",
    signature: "sig-1",
    statement: "先跑门禁再提交",
    status: "candidate",
    createdAt: 1000,
    updatedAt: 1000,
    occurrences: 1,
    sources: ["gate"],
    violation: 0,
    suppressed: 0,
    samples: 0,
    recurrences: 0,
    evidence: [{ ts: 1000, source: "gate", detail: "第一次" }],
    origin: "threshold",
    ...overrides,
  };
}

/** 一条最小可用的经验流水。 */
function record(overrides: Partial<LessonRecord> = {}): LessonRecord {
  return {
    ts: 1000,
    source: "gate",
    category: "gate-failure",
    project: "p1",
    signature: "sig-1",
    detail: "门禁没过",
    ...overrides,
  };
}

describe("新库自建表", () => {
  it("新库读得到空规则表与空流水", () => {
    const db = openAt();
    assert.deepEqual(db.rules.load(), { revision: 0, cards: [], usable: true });
    assert.equal(db.lessonsCount(), 0);
    assert.equal(db.rulesCount(), 0);
    assert.equal(db.hasLessons(), false);
  });

  it("库文件与上层目录都由 open 建出来", () => {
    const db = openAt();
    assert.equal(db.revision(), 0);
    assert.equal(existsSync(dbPath()), true);
  });

  it("同一个文件再开一次读得到上一次写的规则", () => {
    const first = openAt();
    assert.equal(first.saveRulesNow([card()], 0), "persisted");
    first.close();

    const second = openAt();
    const read = second.rules.load();
    assert.equal(read.usable, true);
    assert.equal(read.revision, 1);
    assert.equal(read.cards.length, 1);
    assert.equal(read.cards[0]?.statement, "先跑门禁再提交");
  });

  it("库文件打不开时回 null 而不是抛穿", () => {
    const occupied = path.join(sandboxDir(), "occupied.db");
    mkdirSync(occupied, { recursive: true });
    assert.equal(LessonDb.open({ path: occupied }), null);
  });
});

describe("规则表的 CAS 写回", () => {
  it("版本位对得上才写，写成功后版本加一", async () => {
    const db = openAt();
    assert.equal(await db.rules.save([card()], db.revision()), "persisted");
    assert.equal(db.revision(), 1);
    assert.equal(db.rulesCount(), 1);
  });

  it("版本位过期判冲突且不落笔", async () => {
    const db = openAt();
    await db.rules.save([card()], 0);
    assert.equal(await db.rules.save([card({ statement: "后来改的" })], 0), "conflict");
    assert.equal(db.rules.load().cards[0]?.statement, "先跑门禁再提交");
  });

  it("非法版本位直接拒收", async () => {
    const db = openAt();
    assert.equal(await db.rules.save([card()], -1), "rejected");
    assert.equal(db.rulesCount(), 0);
  });

  it("写回时缺席的卡从库里删掉", async () => {
    const db = openAt();
    await db.rules.save([card()], 0);
    await db.rules.save([], db.revision());
    assert.equal(db.rulesCount(), 0);
  });

  it("提交钩子抛错时整笔回滚：计数不落、版本不动", () => {
    const db = openAt();
    const outcome = db.saveRulesNow([card()], 0, () => {
      throw new Error("记录结算失败");
    });
    assert.equal(outcome, "rejected");
    assert.equal(db.rulesCount(), 0);
    assert.equal(db.revision(), 0);
  });
});

describe("经验流水", () => {
  it("同一条记录重复追加只落一次", () => {
    const db = openAt();
    db.lessons.append(record(), 0);
    db.lessons.append(record(), 0);
    assert.equal(db.lessonsCount(), 1);
  });

  it("按项目过滤，limit 取最近几条", () => {
    const db = openAt();
    db.lessons.append(record({ ts: 1, detail: "第一条" }), 0);
    db.lessons.append(record({ ts: 2, detail: "第二条" }), 0);
    db.lessons.append(record({ ts: 3, project: "p2", detail: "别的项目" }), 0);

    assert.equal(db.lessons.recent().length, 3);
    assert.equal(db.lessons.recent("p1").length, 2);
    assert.deepEqual(
      db.lessons.recent("p1", 1).map((row) => row.detail),
      ["第二条"],
    );
  });

  it("裁尾永远保留最新一条", () => {
    const db = openAt();
    db.lessons.append(record({ ts: 1, detail: "最旧" }), 0);
    db.lessons.append(record({ ts: 2, detail: "次旧" }), 0);
    db.lessons.append(record({ ts: 3, detail: "最新" }), 0);

    db.trimLessons(1);
    assert.deepEqual(
      db.lessons.recent().map((row) => row.detail),
      ["最新"],
    );
  });

  it("字节上限把去重键也算进去", () => {
    const db = openAt();
    db.lessons.append(record({ ts: 1 }), 0);
    const raw = rawAt();
    const expected = raw
      .prepare(
        "SELECT COALESCE(SUM(LENGTH(CAST(payload AS BLOB)) " +
          "+ COALESCE(LENGTH(CAST(dedupe_key AS BLOB)), 0)), 0) AS total FROM lessons",
      )
      .get();
    const stored = raw.prepare("SELECT total_bytes FROM lesson_stats WHERE id = 1").get();
    assert.equal(stored?.["total_bytes"], expected?.["total"]);
  });

  it("上限为 0 时不裁", () => {
    const db = openAt();
    db.lessons.append(record({ ts: 1 }), 0);
    db.lessons.append(record({ ts: 2 }), 0);
    db.trimLessons(0);
    assert.equal(db.lessonsCount(), 2);
  });
});

describe("记录恰好一次", () => {
  it("排队后读得到未结算的一行", () => {
    const db = openAt();
    db.noteLedger("s1", "p1", "violated", "rule-1");
    const rows = db.pendingLedger("s1");
    assert.equal(rows.length, 1);
    const row = rowAt(rows, 0);
    assert.ok(row !== undefined);
    assert.deepEqual(row.violated, ["rule-1"]);
    assert.deepEqual(row.passed, []);
    assert.equal(row.settledAt, null);
    assert.equal(row.exposureAt, null);
  });

  it("同一个 id 重复排队不增长队列", () => {
    const db = openAt();
    db.noteLedger("s1", "p1", "violated", "rule-1");
    db.noteLedger("s1", "p1", "violated", "rule-1");
    assert.deepEqual(rowAt(db.pendingLedger("s1"), 0)?.violated, ["rule-1"]);
  });

  it("结清后队列清空，两个时间戳各自落下", () => {
    const db = openAt();
    db.noteLedger("s1", "p1", "violated", "rule-1");
    db.noteLedger("s1", "p1", "passed", "rule-2");
    db.settleLedgerNow("s1", "p1", { violated: ["rule-1"], passed: ["rule-2"] }, true);

    assert.deepEqual(db.pendingLedger("s1"), []);
    const row = db.ledgerRow("s1", "p1");
    assert.ok(row !== null);
    assert.deepEqual(row.violated, []);
    assert.deepEqual(row.passed, []);
    assert.notEqual(row.settledAt, null);
    assert.notEqual(row.exposureAt, null);
  });

  it("队列已空但暴露度没计过时仍算待办", () => {
    const db = openAt();
    db.noteLedger("s1", "p1", "passed", "rule-1");
    // 开机补算与按会话结束都不计暴露度：行已结清，但这一位仍是 NULL。
    db.settleLedgerNow("s1", "p1", { violated: [], passed: ["rule-1"] }, false);
    const rows = db.pendingLedger("s1");
    assert.equal(rows.length, 1, "结清了但曝光没计过，仍要交给会话结束那一次");
    assert.notEqual(rowAt(rows, 0)?.settledAt, null);
    assert.equal(rowAt(rows, 0)?.exposureAt, null);
    assert.deepEqual(db.pendingLedgerAll(), [], "开机补算只认队列，不补暴露度");
  });

  it("队列被别处取走时抛可辨认的错误", () => {
    const db = openAt();
    db.noteLedger("s1", "p1", "violated", "rule-1");
    db.settleLedgerNow("s1", "p1", { violated: ["rule-1"], passed: [] }, true);

    assert.throws(
      () => {
        db.settleLedgerNow("s1", "p1", { violated: ["rule-1"], passed: [] }, true);
      },
      { name: LEDGER_CONSUMED_ELSEWHERE },
    );
  });

  it("在别的事务里结清时不自行开事务，读得到同一批写入", () => {
    const db = openAt();
    db.noteLedger("s1", "p1", "violated", "rule-1");
    const reply = db.saveRulesNow([card()], 0, (): void => {
      db.settleLedgerNow("s1", "p1", { violated: ["rule-1"], passed: [] }, true);
    });
    assert.equal(reply, "persisted");
    assert.deepEqual(db.pendingLedger("s1"), []);
  });

  it("事务内结清失败时不自行回滚，由外层保存回滚", () => {
    const db = openAt();
    db.noteLedger("s1", "p1", "violated", "rule-1");
    const reply = db.saveRulesNow([card()], 0, (): void => {
      db.settleLedgerNow("s1", "p1", { violated: ["rule-1"], passed: [] }, true);
      db.settleLedgerNow("s1", "p1", { violated: ["rule-1"], passed: [] }, true);
    });
    assert.equal(reply, "consumed");
    assert.equal(db.pendingLedger("s1").length, 1, "回滚把结清一并撤回");
  });

  it("暴露度只计一次，后来的结清不改写它", () => {
    const clock = { now: 1000 };
    const db = openAt(() => clock.now);
    db.noteLedger("s1", "p1", "passed", "rule-1");
    db.settleLedgerNow("s1", "p1", { violated: [], passed: ["rule-1"] }, true);
    const firstExposure = db.ledgerRow("s1", "p1")?.exposureAt;

    clock.now = 2000;
    db.settleLedgerNow("s1", "p1", { violated: [], passed: [] }, true);
    assert.equal(db.ledgerRow("s1", "p1")?.exposureAt, firstExposure);
  });

  it("曝光度读取：没有记录行与尚未计过都是 false，计过才是 true", () => {
    const db = openAt();
    assert.equal(db.exposureCounted("nobody", "p1"), false, "没有记录行不算计过");
    db.noteLedger("s1", "p1", "passed", "rule-1");
    assert.equal(db.exposureCounted("s1", "p1"), false, "记录行在但曝光还没计");
    db.settleLedgerNow("s1", "p1", { violated: [], passed: ["rule-1"] }, true);
    assert.equal(db.exposureCounted("s1", "p1"), true, "曝光记在记录行上");
  });

  it("全表入口只列队列非空的行", () => {
    const db = openAt();
    db.noteLedger("s1", "p1", "violated", "rule-1");
    db.noteLedger("s2", "p1", "passed", "rule-2");
    db.settleLedgerNow("s2", "p1", { violated: [], passed: ["rule-2"] }, true);

    assert.deepEqual(
      db.pendingLedgerAll().map((row) => row.sessionId),
      ["s1"],
    );
  });
});

describe("重复关闭", () => {
  it("重复关闭不再动作，也不抛出", () => {
    const db = openAt();
    db.close();
    assert.doesNotThrow(() => {
      db.close();
    });
  });

  it("关闭失败也按已关闭处理，后续读走降级面", () => {
    const db = openAt();
    const closeSpy = vi
      .spyOn(DatabaseSync.prototype, "close")
      .mockImplementationOnce(function patchedClose(this: DatabaseSync): void {
        callReal(CLOSE_DESC?.value, "close", this);
        throw new Error(CLOSE_BOOM);
      });
    onTestFinished(() => {
      closeSpy.mockRestore();
    });
    db.close();
    assert.deepEqual(db.rules.load(), { revision: 0, cards: [], usable: false });
    assert.equal(db.lessonsCount(), 0);
    assert.equal(db.rulesCount(), 0);
  });
});

describe("缓存不因记录写入失效", () => {
  it("排队一笔记录不会把经验缓存整片丢掉", () => {
    const db = openAt();
    db.lessons.append(record({ ts: 1 }), 0);
    const first = db.readLessons();
    db.noteLedger("s1", "p1", "violated", "rule-1");
    assert.equal(db.readLessons(), first, "记录不在 lessons 表里，不该推进经验缓存键");
  });
});

/** 指定保留上限打开临时库（负数/小数/NaN 也要能开）。 */
function openWithLimit(maxSettledLedgerRows: number, now?: () => number): LessonDb {
  const db = LessonDb.open({
    path: dbPath(),
    maxSettledLedgerRows,
    ...(now === undefined ? {} : { now }),
  });
  if (db === null) {
    throw new Error("带保留上限的经验库在临时目录里打不开");
  }
  onTestFinished(() => {
    db.close();
  });
  return db;
}

type Statement = ReturnType<DatabaseSync["prepare"]>;

const ABSENT_ROW: unknown = undefined;
const PREPARE_DESC: PropertyDescriptor | undefined = Object.getOwnPropertyDescriptor(
  DatabaseSync.prototype,
  "prepare",
);
const EXEC_DESC: PropertyDescriptor | undefined = Object.getOwnPropertyDescriptor(
  DatabaseSync.prototype,
  "exec",
);
/** 只实现被测路径用到的方法的语句替身。 */
function statementOf(behavior: {
  readonly get?: () => unknown;
  readonly all?: () => unknown;
  readonly run?: () => unknown;
}): Statement {
  // type-escape: 语句替身只实现 get/all/run，类型上无法表达「语句的子集」。
  return {
    get: behavior.get ?? (() => ABSENT_ROW),
    all: behavior.all ?? (() => []),
    run: behavior.run ?? (() => ({})),
  } as unknown as Statement;
}

/** 按 SQL 命中替换 prepare 的返回；没命中的语句走真实实现。 */
function stubPrepare(select: (sql: string) => Statement | undefined): void {
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function patchedPrepare(
    this: DatabaseSync,
    sql: string,
  ): Statement {
    const stubbed = select(sql);
    if (stubbed !== undefined) {
      return stubbed;
    }
    const prepared: unknown = callReal(PREPARE_DESC?.value, "prepare", this, sql);
    // type-escape: 原型方法读出来只有 unknown，node:sqlite 的原生类型面没有 Reflect 版本。
    return prepared as Statement;
  });
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
}

describe("磁盘层防御与缓存", () => {
  it("打开在 PRAGMA 阶段失败时关闭连接，关闭再失败也不外抛", () => {
    const execSpy = vi
      .spyOn(DatabaseSync.prototype, "exec")
      .mockImplementation(function patchedExec(this: DatabaseSync, sql: string): void {
        if (sql === "PRAGMA journal_mode = WAL") {
          throw new Error("pragma boom");
        }
        callReal(EXEC_DESC?.value, "exec", this, sql);
      });
    const closeSpy = vi
      .spyOn(DatabaseSync.prototype, "close")
      .mockImplementationOnce(function patchedClose(this: DatabaseSync): void {
        callReal(CLOSE_DESC?.value, "close", this);
        throw new Error(CLOSE_BOOM);
      });
    onTestFinished(() => {
      closeSpy.mockRestore();
      execSpy.mockRestore();
    });
    assert.equal(LessonDb.open({ path: dbPath() }), null);
  });

  it("元信息行缺失或值不是数字时版本按 0", () => {
    const db = openAt();
    const raw = rawAt();
    raw.exec("DELETE FROM meta WHERE key = 'revision'");
    assert.equal(db.revision(), 0);
    raw.exec("UPDATE meta SET value = 'abc' WHERE key = 'revision'");
    assert.equal(db.revision(), 0);
  });

  it("规则读命中缓存，坏行让整次读不可信", async () => {
    const db = openAt();
    await db.rules.save([card()], 0);
    const first = db.rules.load();
    const again = db.rules.load();
    assert.equal(first.usable, true);
    assert.equal(again.cards.length, 1);

    const raw = rawAt();
    const insert = raw.prepare(
      "INSERT INTO rules(id, project, status, updated_at, payload) VALUES(?, ?, ?, ?, ?)",
    );
    insert.run("bad-blob", "p1", "candidate", 0, Buffer.from([0]));
    insert.run("bad-json", "p1", "candidate", 0, "not-json");
    const read = db.rules.load();
    assert.equal(read.usable, false);
    assert.equal(read.cards.length, 1);
  });

  it("流水行坏掉时跳过而不是整表不可读", () => {
    const db = openAt();
    db.lessons.append(record({ ts: 1, detail: "第一条" }), 0);
    db.lessons.append(record({ ts: 2, detail: "第二条" }), 0);
    db.lessons.append(record({ ts: 3, detail: "第三条" }), 0);
    const raw = rawAt();
    raw.exec("UPDATE lessons SET payload = 'not-json' WHERE ts = 1");
    raw.exec("UPDATE lessons SET payload = X'00' WHERE ts = 2");
    assert.deepEqual(
      db.lessons.recent().map((row) => row.detail),
      ["第三条"],
    );
    assert.equal(db.lessons.count(), 1);
  });

  it("追加自带上限时顺手裁剪，上限宽裕时不裁", () => {
    const db = openAt();
    db.lessons.append(record({ ts: 1, detail: "x".repeat(600) }), 1);
    db.lessons.append(record({ ts: 2, detail: "y".repeat(600) }), 1);
    assert.equal(db.lessonsCount(), 1);
    assert.deepEqual(
      db.lessons.recent().map((row) => row.ts),
      [2],
    );

    db.lessons.append(record({ ts: 3, detail: "z" }), 1_000_000);
    assert.equal(db.lessonsCount(), 2);
  });

  it("追加写失败只记日志，不把上报路径打断", () => {
    const db = openAt();
    stubPrepare((sql) =>
      sql.startsWith("INSERT INTO lessons")
        ? statementOf({
            run: () => {
              throw new Error("insert boom");
            },
          })
        : undefined,
    );
    assert.doesNotThrow(() => {
      db.lessons.append(record(), 0);
    });
    assert.equal(db.lessonsCount(), 0);
  });

  it("裁剪事务失败时回滚并抛出", () => {
    const db = openAt();
    db.lessons.append(record({ ts: 1, detail: "a".repeat(600) }), 0);
    db.lessons.append(record({ ts: 2, detail: "b".repeat(600) }), 0);
    db.lessons.append(record({ ts: 3, detail: "c".repeat(600) }), 0);
    stubPrepare((sql) =>
      sql === "DELETE FROM lessons WHERE id = ?"
        ? statementOf({
            run: () => {
              throw new Error("delete boom");
            },
          })
        : undefined,
    );
    assert.throws(() => {
      db.trimLessons(1);
    }, /delete boom/u);
  });

  it("计数器行缺失时按全表重建", () => {
    const db = openAt();
    db.lessons.append(record({ ts: 1, detail: "a".repeat(600) }), 0);
    db.lessons.append(record({ ts: 2, detail: "b".repeat(600) }), 0);
    const raw = rawAt();
    raw.exec("DELETE FROM lesson_stats");
    db.trimLessons(1);
    assert.equal(db.lessonsCount(), 1);
  });

  it("重建聚合读不到数字时按 0 处理", () => {
    const db = openAt();
    db.lessons.append(record({ ts: 1, detail: "a" }), 0);
    db.lessons.append(record({ ts: 2, detail: "b" }), 0);
    const raw = rawAt();
    raw.exec("DELETE FROM lesson_stats");
    stubPrepare((sql) =>
      sql.includes("COALESCE(SUM(LENGTH") ? statementOf({ get: () => ({}) }) : undefined,
    );
    db.trimLessons(1);
    assert.equal(db.lessonsCount(), 2);
  });

  it("规则计数读不到整数列时按 0", () => {
    const db = openAt();
    stubPrepare((sql) =>
      sql === "SELECT COUNT(*) AS total FROM rules" ? statementOf({ get: () => ({}) }) : undefined,
    );
    assert.equal(db.rulesCount(), 0);
  });

  it("记录行里的坏 JSON 折成空队列", () => {
    const db = openAt();
    const raw = rawAt();
    raw
      .prepare(
        "INSERT INTO session_ledger(session_id, project, violated, passed, settled_at, exposure_at, updated_at) " +
          "VALUES(?, ?, ?, ?, NULL, NULL, 0)",
      )
      .run("s-json", "p1", '"x"', '[1,"a"]');
    raw.exec(
      "INSERT INTO session_ledger(session_id, project, violated, passed, settled_at, exposure_at, updated_at) VALUES('s-bad', 'p1', 'not-json', '[]', NULL, NULL, 0)",
    );
    const row = rowAt(db.pendingLedger("s-json"), 0);
    assert.ok(row !== undefined);
    assert.deepEqual(row.violated, []);
    assert.deepEqual(row.passed, ["a"]);
    assert.deepEqual(rowAt(db.pendingLedger("s-bad"), 0)?.violated, []);
  });

  it("记录行缺少会话标识时整行丢弃", () => {
    const db = openAt();
    stubPrepare((sql) =>
      sql.startsWith("SELECT session_id, project")
        ? statementOf({
            all: () => [
              {
                project: "p1",
                violated: "[]",
                passed: "[]",
                settled_at: null,
                exposure_at: null,
              },
            ],
          })
        : undefined,
    );
    assert.deepEqual(db.pendingLedger("s1"), []);
  });

  it("记录读取失败只回空表", () => {
    const db = openAt();
    stubPrepare((sql) =>
      sql.startsWith("SELECT session_id, project")
        ? statementOf({
            all: () => {
              throw new Error("read boom");
            },
          })
        : undefined,
    );
    assert.deepEqual(db.pendingLedgerAll(), []);
  });

  it("没有记录行时单行读取回 null", () => {
    const db = openAt();
    assert.equal(db.ledgerRow("nobody", "p1"), null);
  });

  it("记录写入失败在事务里回滚且只记日志", () => {
    const db = openAt();
    stubPrepare((sql) =>
      sql.startsWith("INSERT INTO session_ledger")
        ? statementOf({
            run: () => {
              throw new Error("write boom");
            },
          })
        : undefined,
    );
    assert.doesNotThrow(() => {
      db.noteLedger("s1", "p1", "violated", "rule-1");
    });
    assert.deepEqual(db.pendingLedger("s1"), []);
  });

  it("记录事务开不起来时只记日志", () => {
    const db = openAt();
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function patchedExec(
      this: DatabaseSync,
      sql: string,
    ): void {
      if (sql === "BEGIN IMMEDIATE") {
        throw new Error("begin boom");
      }
      callReal(EXEC_DESC?.value, "exec", this, sql);
    });
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    assert.doesNotThrow(() => {
      db.noteLedger("s1", "p1", "violated", "rule-1");
    });
    assert.deepEqual(db.pendingLedger("s1"), []);
  });

  it("队列没清空时不打结算时间戳", () => {
    const db = openAt();
    db.noteLedger("s1", "p1", "violated", "rule-1");
    db.noteLedger("s1", "p1", "violated", "rule-2");
    db.settleLedgerNow("s1", "p1", { violated: ["rule-1"], passed: [] }, true);
    const row = db.ledgerRow("s1", "p1");
    assert.ok(row !== null);
    assert.deepEqual(row.violated, ["rule-2"]);
    assert.equal(row.settledAt, null);
  });

  it("保留上限为 0 时不裁剪已结算行", () => {
    const db = openWithLimit(0);
    db.noteLedger("s1", "p1", "violated", "rule-1");
    db.settleLedgerNow("s1", "p1", { violated: ["rule-1"], passed: [] }, true);
    assert.notEqual(db.ledgerRow("s1", "p1"), null);
  });

  it("已结算空行超过小数上限时截断后按整数裁剪", () => {
    const clock = { now: 1000 };
    const db = openWithLimit(2.9, () => clock.now);
    for (const [sessionId, at] of [
      ["s1", 1000],
      ["s2", 2000],
      ["s3", 3000],
    ] as const) {
      clock.now = at;
      db.noteLedger(sessionId, "p1", "passed", "rule-1");
      db.settleLedgerNow(sessionId, "p1", { violated: [], passed: ["rule-1"] }, true);
    }
    assert.equal(db.ledgerRow("s1", "p1"), null);
    assert.notEqual(db.ledgerRow("s3", "p1"), null);
  });

  it("保留上限为 NaN 时退回默认上限并照常打开", () => {
    const db = openWithLimit(Number.NaN);
    assert.equal(db.hasLessons(), false);
  });

  it("裁剪计数读不到整数时按 0", () => {
    const db = openAt();
    stubPrepare((sql) =>
      sql.includes("COUNT(*) AS n FROM session_ledger")
        ? statementOf({ get: () => ({}) })
        : undefined,
    );
    assert.doesNotThrow(() => {
      db.pruneSettledLedger();
    });
  });

  it("裁剪失败只记日志", () => {
    const db = openAt();
    stubPrepare((sql) =>
      sql.startsWith("SELECT COUNT(*) AS n FROM session_ledger")
        ? statementOf({
            get: () => {
              throw new Error("count boom");
            },
          })
        : undefined,
    );
    assert.doesNotThrow(() => {
      db.pruneSettledLedger();
    });
  });

  it("数据版本读不到时退回每次重读", () => {
    const db = openAt();
    stubPrepare((sql) =>
      sql === "PRAGMA data_version"
        ? statementOf({
            get: () => {
              throw new Error("version boom");
            },
          })
        : undefined,
    );
    assert.equal(db.rules.load().usable, true);
  });

  it("关闭失败只记日志，连接仍可再次关闭", () => {
    const db = openAt();
    const closeSpy = vi.spyOn(DatabaseSync.prototype, "close").mockImplementationOnce(() => {
      throw new Error(CLOSE_BOOM);
    });
    onTestFinished(() => {
      closeSpy.mockRestore();
    });
    assert.doesNotThrow(() => {
      db.close();
    });
    closeSpy.mockRestore();
    db.close();
  });
});
