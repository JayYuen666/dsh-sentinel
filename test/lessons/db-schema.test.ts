// test/lessons/db-schema.test.ts —— 建表语句与版本位：结构完整、幂等、旧库升级、新库拒开。
//
// 期望值独立写死：表/列/索引/触发器的名单在用例里重列一遍，不从被检的常量反推——常量与 DDL
// 一起写错时，只有这里才会红。
import { describe, it, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import {
  REQUIRED_INDEXES,
  REQUIRED_TABLES,
  REQUIRED_TRIGGERS,
  ensureLessonSchema,
  missingSchemaObjects,
  schemaVersionOf,
} from "../../lib/lessons/db-schema.ts";
import { LESSON_SCHEMA_VERSION } from "../../lib/lessons/lesson-schema.ts";

/** 替身里「查无此行」的返回值：类型上可空，实现按 0 处理。 */
const NOTHING: unknown = undefined;

/** 一个只在内存里活着的库：DDL 与版本位是本文件的全部被测面，不需要落盘。 */
function memoryDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => {
    db.close();
  });
  return db;
}

/** 取某张表的列名（按建表顺序）。 */
function columnsOf(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return rows.map((row) => String(row["name"]));
}

/** 库里的对象名（按类型取：table / index / trigger）。`sqlite_` 开头的是引擎自己的簿记表
 *  （`AUTOINCREMENT` 会带出 `sqlite_sequence`），不算本包的建表面。 */
function namesOf(db: DatabaseSync, type: "table" | "index" | "trigger"): string[] {
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = '${type}' ORDER BY name`)
    .all();
  return rows.map((row) => String(row["name"])).filter((name) => !name.startsWith("sqlite_"));
}

describe("建表", () => {
  it("五张表、三条索引、两个触发器全按名单建出来", () => {
    const db = memoryDb();
    ensureLessonSchema(db);
    assert.deepEqual(namesOf(db, "table").toSorted(), [
      "lesson_stats",
      "lessons",
      "meta",
      "rules",
      "session_ledger",
    ]);
    for (const name of REQUIRED_INDEXES) {
      assert.ok(namesOf(db, "index").includes(name), `缺索引：${name}`);
    }
    for (const name of REQUIRED_TRIGGERS) {
      assert.ok(namesOf(db, "trigger").includes(name), `缺触发器：${name}`);
    }
  });

  it("每张表的列清单与 REQUIRED_TABLES 逐项一致", () => {
    const db = memoryDb();
    ensureLessonSchema(db);
    for (const [table, expected] of REQUIRED_TABLES) {
      assert.deepEqual(columnsOf(db, table), [...expected], `表 ${table} 的列不符`);
    }
  });

  it("重复执行与首次执行等价（全部 IF NOT EXISTS）", () => {
    const db = memoryDb();
    ensureLessonSchema(db);
    const once = schemaVersionOf(db);
    ensureLessonSchema(db);
    assert.equal(schemaVersionOf(db), once);
    assert.equal(once, LESSON_SCHEMA_VERSION);
  });

  it("lesson_stats 建表时就有一行零计数（触发器靠它累加）", () => {
    const db = memoryDb();
    ensureLessonSchema(db);
    const row = db.prepare("SELECT total_bytes, row_count FROM lesson_stats WHERE id = 1").get();
    assert.deepEqual({ ...row }, { total_bytes: 0, row_count: 0 });
  });

  it("既有同名表少列时拒开：IF NOT EXISTS 不会补列", () => {
    const db = memoryDb();
    db.exec(
      "CREATE TABLE rules (project TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL, payload TEXT NOT NULL)",
    );
    assert.throws(() => {
      ensureLessonSchema(db);
    }, /missing column rules\.id/u);
    assert.equal(schemaVersionOf(db), 0, "建表未完成时不落版本位");
  });

  it("缺对象清单逐项点名表、列、索引与触发器", () => {
    const empties = { prepare: () => ({ all: () => [] }) };
    // type-escape: 替身只实现 prepare().all()，类型上无法表达数据库的子集。
    const fake = empties as unknown as DatabaseSync;
    const missing = missingSchemaObjects(fake);
    for (const [table, columns] of REQUIRED_TABLES) {
      assert.ok(missing.includes(`table ${table}`), `缺表名：${table}`);
      for (const column of columns) {
        assert.ok(!missing.includes(`column ${table}.${column}`), "表整张缺席时不重复点名列");
      }
    }
    for (const name of [...REQUIRED_INDEXES, ...REQUIRED_TRIGGERS]) {
      assert.ok(
        missing.some((item) => item.endsWith(` ${name}`)),
        `缺对象名：${name}`,
      );
    }
  });
});

describe("版本位", () => {
  it("新库版本位是 0，建表后落到当前版本", () => {
    const db = memoryDb();
    assert.equal(schemaVersionOf(db), 0, "未建表时 PRAGMA 读回 0");
    ensureLessonSchema(db);
    assert.equal(schemaVersionOf(db), LESSON_SCHEMA_VERSION);
  });

  it("旧库（版本位落后）照常建表并升到当前版本", () => {
    const db = memoryDb();
    db.exec("PRAGMA user_version = 1");
    assert.equal(schemaVersionOf(db), 1);
    ensureLessonSchema(db);
    assert.equal(schemaVersionOf(db), LESSON_SCHEMA_VERSION);
  });

  it("旧库升级时按当前口径重建触发器，不沿用它过去的体", () => {
    const db = memoryDb();
    ensureLessonSchema(db);
    db.exec("DROP TRIGGER lesson_stats_insert");
    db.exec("CREATE TRIGGER lesson_stats_insert AFTER INSERT ON lessons BEGIN SELECT 1; END");
    db.exec("PRAGMA user_version = 0");
    ensureLessonSchema(db);
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
      .get("lesson_stats_insert");
    assert.match(String(row?.["sql"]), /UPDATE lesson_stats/u);
  });

  it("版本位比本版新时拒开：往下写会把新版本的列写坏", () => {
    const db = memoryDb();
    db.exec(`PRAGMA user_version = ${String(LESSON_SCHEMA_VERSION + 1)}`);
    assert.throws(
      () => {
        ensureLessonSchema(db);
      },
      new RegExp(
        `lesson database schema ${String(LESSON_SCHEMA_VERSION + 1)} is newer than ${String(LESSON_SCHEMA_VERSION)}`,
        "u",
      ),
    );
  });

  it("版本位比本版新时一个字都不写：建表语句排在版本校验之后", () => {
    const db = memoryDb();
    db.exec(`PRAGMA user_version = ${String(LESSON_SCHEMA_VERSION + 1)}`);
    assert.throws(() => {
      ensureLessonSchema(db);
    }, /is newer than/u);
    assert.deepEqual(namesOf(db, "table"), [], "拒开时不该留下任何表");
  });

  it("读不出版本行时按 0 处理（get() 在类型上可空）", () => {
    // type-escape: 只实现 prepare() 的库替身，类型上无法表达「数据库的子集」。
    const empty = {
      prepare: () => ({
        get: () => NOTHING,
      }),
    } as unknown as DatabaseSync;
    assert.equal(schemaVersionOf(empty), 0);
  });

  it("版本行的值是字符串/小数时按 0 处理（只认安全非负整数）", () => {
    for (const value of ["3", 1.5, -2]) {
      // type-escape: 同上，替身只实现 prepare()。
      const fake = {
        prepare: () => ({
          get: () => ({ user_version: value }),
        }),
      } as unknown as DatabaseSync;
      assert.equal(schemaVersionOf(fake), 0, `值 ${String(value)} 应被当成脏值`);
    }
  });

  it("版本位不是安全非负整数时按 0 处理（脏值不许冒充「更新」）", () => {
    const db = memoryDb();
    // PRAGMA user_version 只接受 32 位有符号整数，负值是它能表示的那种脏值。
    db.exec("PRAGMA user_version = -1");
    assert.equal(schemaVersionOf(db), 0);
    ensureLessonSchema(db);
    assert.equal(schemaVersionOf(db), LESSON_SCHEMA_VERSION);
  });
});
