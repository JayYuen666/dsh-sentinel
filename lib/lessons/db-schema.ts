// 经验库的建表语句与版本位：只做 DDL，不碰文件系统，也不读设置。
//
// 版本用 SQLite 自带的 `PRAGMA user_version` 承载：它随库文件走，不需要额外的元数据表
// 也能在打开时一眼看出这份库是不是当前这一版建的。

import type { DatabaseSync } from "node:sqlite";

import { LESSON_SCHEMA_VERSION } from "./lesson-schema.ts";

const TRIGGER_DROP_SQL = `
DROP TRIGGER IF EXISTS lesson_stats_insert;
DROP TRIGGER IF EXISTS lesson_stats_delete;
`;

/** 经验库的完整 DDL：全部 `IF NOT EXISTS`，重复执行与首次执行等价。 */
export const DB_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rules (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rules_project_status ON rules(project, status);

CREATE TABLE IF NOT EXISTS lessons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  project TEXT NOT NULL,
  session_id TEXT,
  payload TEXT NOT NULL,
  dedupe_key TEXT
);
CREATE INDEX IF NOT EXISTS lessons_project_ts ON lessons(project, ts);
CREATE UNIQUE INDEX IF NOT EXISTS lessons_dedupe_key ON lessons(dedupe_key);

CREATE TABLE IF NOT EXISTS lesson_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  total_bytes INTEGER NOT NULL,
  row_count INTEGER NOT NULL
);
INSERT OR IGNORE INTO lesson_stats (id, total_bytes, row_count) VALUES (1, 0, 0);

CREATE TRIGGER IF NOT EXISTS lesson_stats_insert AFTER INSERT ON lessons
BEGIN
  UPDATE lesson_stats
     SET total_bytes = total_bytes + LENGTH(CAST(NEW.payload AS BLOB))
                       + COALESCE(LENGTH(CAST(NEW.dedupe_key AS BLOB)), 0),
         row_count = row_count + 1
   WHERE id = 1;
END;

CREATE TRIGGER IF NOT EXISTS lesson_stats_delete AFTER DELETE ON lessons
BEGIN
  UPDATE lesson_stats
     SET total_bytes = total_bytes - LENGTH(CAST(OLD.payload AS BLOB))
                       - COALESCE(LENGTH(CAST(OLD.dedupe_key AS BLOB)), 0),
         row_count = row_count - 1
   WHERE id = 1;
END;

CREATE TABLE IF NOT EXISTS session_ledger (
  session_id TEXT NOT NULL,
  project TEXT NOT NULL,
  violated TEXT NOT NULL,
  passed TEXT NOT NULL,
  settled_at INTEGER,
  exposure_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, project)
);
`;

/** 必建的列清单：打开库之后逐项核对，缺一列就当这份库不可用。 */
export const REQUIRED_TABLES: readonly (readonly [string, readonly string[]])[] = Object.freeze([
  ["meta", ["key", "value"]],
  ["rules", ["id", "project", "status", "updated_at", "payload"]],
  ["lessons", ["id", "ts", "project", "session_id", "payload", "dedupe_key"]],
  ["lesson_stats", ["id", "total_bytes", "row_count"]],
  [
    "session_ledger",
    ["session_id", "project", "violated", "passed", "settled_at", "exposure_at", "updated_at"],
  ],
] as const);

/** 必建的索引与触发器。 */
export const REQUIRED_INDEXES: readonly string[] = Object.freeze([
  "rules_project_status",
  "lessons_project_ts",
  "lessons_dedupe_key",
]);
export const REQUIRED_TRIGGERS: readonly string[] = Object.freeze([
  "lesson_stats_insert",
  "lesson_stats_delete",
]);

/** 读版本位：读不到（新库）回 0。 */
export function schemaVersionOf(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get();
  const value = row === undefined ? undefined : row["user_version"];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

const OBJECT_TYPE_SQL = {
  table: "SELECT name FROM sqlite_master WHERE type = 'table'",
  index: "SELECT name FROM sqlite_master WHERE type = 'index'",
  trigger: "SELECT name FROM sqlite_master WHERE type = 'trigger'",
} as const;

function objectNamesOf(db: DatabaseSync, type: keyof typeof OBJECT_TYPE_SQL): Set<string> {
  const rows = db.prepare(OBJECT_TYPE_SQL[type]).all();
  return new Set(rows.map((row) => String(row["name"])));
}

function columnNamesOf(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return new Set(rows.map((row) => String(row["name"])));
}

function missingColumnsOf(db: DatabaseSync, table: string, columns: readonly string[]): string[] {
  const present = columnNamesOf(db, table);
  return columns
    .filter((column) => !present.has(column))
    .map((column) => `column ${table}.${column}`);
}

/** 逐项核对 DDL 声称建出来的东西：只看「建表语句执行过」不能证明列、索引、触发器真的在。
 *  缺项交回可读名字，调用方据此拒绝启用这份库。 */
export function missingSchemaObjects(db: DatabaseSync): string[] {
  const missing: string[] = [];
  const tables = objectNamesOf(db, "table");
  for (const [table, columns] of REQUIRED_TABLES) {
    if (tables.has(table)) {
      missing.push(...missingColumnsOf(db, table, columns));
    } else {
      missing.push(`table ${table}`);
    }
  }
  const indexes = objectNamesOf(db, "index");
  for (const name of REQUIRED_INDEXES) {
    if (!indexes.has(name)) {
      missing.push(`index ${name}`);
    }
  }
  const triggers = objectNamesOf(db, "trigger");
  for (const name of REQUIRED_TRIGGERS) {
    if (!triggers.has(name)) {
      missing.push(`trigger ${name}`);
    }
  }
  return missing;
}

/**
 * 建表并落版本位。库比本版新时直接抛：往下写会把新版本的列写坏，
 * 这种情况只能由人升级插件，不能靠建表语句硬降级。
 */
export function ensureLessonSchema(db: DatabaseSync): void {
  const version = schemaVersionOf(db);
  if (version > LESSON_SCHEMA_VERSION) {
    throw new Error(
      `lesson database schema ${String(version)} is newer than ${String(LESSON_SCHEMA_VERSION)}`,
    );
  }
  if (version < LESSON_SCHEMA_VERSION) {
    // 触发器体不进版本位：版本升级时必须重建，否则旧的统计口径会静默沿用。
    db.exec(TRIGGER_DROP_SQL);
  }
  db.exec(DB_SCHEMA_SQL);
  const missing = missingSchemaObjects(db);
  if (missing.length > 0) {
    throw new TypeError(`lesson database schema is missing ${missing.join(", ")}`);
  }
  if (version < LESSON_SCHEMA_VERSION) {
    // PRAGMA 不接受绑定参数，版本号是模块内的字面常量，直接拼进语句。
    db.exec(`PRAGMA user_version = ${String(LESSON_SCHEMA_VERSION)}`);
  }
}
