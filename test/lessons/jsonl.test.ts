// test/lessons/jsonl.test.ts —— 流水落盘与读回：建目录、行边界、解析缓存、坏行告警与读失败去重。
//
// 缓存命中与否用**行对象同一性**判定，不数调用次数：命中回的是同一批行对象（数组本身是新拷贝），
// 重新解析必然是新对象。判据因此不依赖缓存键的实现形状，却仍分得清「用了缓存」与「白读一遍」。
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { appendJsonl, readJsonl, trimJsonl } from "../../lib/lessons/lesson-jsonl.ts";
import { LOG_TEMPLATES } from "../log-templates.ts";
import { loggedText } from "../setup-logs.ts";

const EVENTS_FILE = "events.jsonl";

/** readFileSync 拦截开关：`throw` 时对被瞄准的文件抛 ENOENT（stat 之后、读取之前的删除窗口）。 */
const readHook = vi.hoisted(() => ({ mode: "" as "" | "throw", file: "" }));

/** statSync 拦截开关：`eacces` 时对被瞄准的路径抛 EACCES（路径在、但 stat 被拒）。 */
const statHook = vi.hoisted(() => ({ mode: "" as "" | "eacces", file: "" }));

function denied(): Error {
  return Object.assign(new Error("EACCES: 没有权限"), { code: "EACCES" });
}

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSyncSpy = (target: unknown, ...rest: unknown[]): unknown => {
    if (readHook.mode === "throw" && String(target) === readHook.file) {
      throw Object.assign(new Error("ENOENT: 文件在读取窗口内被删"), { code: "ENOENT" });
    }
    return (actual.readFileSync as (...args: unknown[]) => unknown)(target, ...rest);
  };
  const statSyncSpy = (target: unknown, ...rest: unknown[]): unknown => {
    if (statHook.mode === "eacces" && String(target) === statHook.file) {
      throw denied();
    }
    return (actual.statSync as (...args: unknown[]) => unknown)(target, ...rest);
  };
  return { ...actual, readFileSync: readFileSyncSpy, statSync: statSyncSpy };
});

/** 一行合法流水（读侧只要求是个 JSON 对象，字段含义归上层）。 */
const ROW = { ts: 1, source: "manual", category: "c", signature: "s", detail: "d", project: "p" };

/** 把文本写成一行的形态，省掉用例里反复 JSON.stringify 的噪音。 */
function lineOf(value: object): string {
  return `${JSON.stringify(value)}\n`;
}

describe("lesson-jsonl", () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "sentinel-lesson-jsonl-"));
    readHook.mode = "";
    readHook.file = "";
    statHook.mode = "";
    statHook.file = "";
  });

  afterEach(() => {
    readHook.mode = "";
    statHook.mode = "";
    rmSync(scratch, { recursive: true, force: true });
  });

  it("写入时按需建目录：多层路径不存在也自建，读回是一条记录", () => {
    const file = path.join(scratch, "a", "b", EVENTS_FILE);
    appendJsonl(file, ROW, 0);
    assert.ok(statSync(file).size > 0, "文件被建出来并写了一行");
    assert.deepEqual(readJsonl(file), [ROW]);
  });

  it("目录已存在时不重复建：两次追加各成一行，顺序即写入顺序", () => {
    const file = path.join(scratch, EVENTS_FILE);
    appendJsonl(file, { ...ROW, ts: 1 }, 0);
    appendJsonl(file, { ...ROW, ts: 2 }, 0);
    assert.deepEqual(
      readJsonl(file).map((row) => row["ts"]),
      [1, 2],
    );
  });

  it("写入失败（父路径是文件）→ 只记一条 lesson append failed，不外抛", () => {
    const blocker = path.join(scratch, "blocker");
    writeFileSync(blocker, "not a directory");
    const target = path.join(blocker, EVENTS_FILE);
    appendJsonl(target, ROW, 0);
    const text = loggedText();
    assert.match(text, /lesson append failed \(/u, "热路径只交日志");
    assert.equal(text.includes(target), true, "日志要能定位是哪份流水");
  });

  it("记录序列化不出正文时只告警，不把 undefined 写进流水", () => {
    const file = path.join(scratch, "serialize.jsonl");
    const weird = { ...ROW, toJSON: (): undefined => undefined };
    assert.doesNotThrow(() => {
      appendJsonl(file, weird, 0);
    });
    assert.equal(existsSync(file), false, "没有可写正文就一个字都不落盘");
    assert.match(loggedText(), /lesson append skipped: the record is not serializable/u);
  });

  it("没有结尾换行的末段是别人正在写的半行，不算坏行", () => {
    const file = path.join(scratch, "partial.jsonl");
    const partial = JSON.stringify({ ...ROW, ts: 2 }).slice(0, 12);
    writeFileSync(file, `${lineOf(ROW)}${partial}`);
    assert.deepEqual(readJsonl(file), [ROW]);
    assert.equal(loggedText().includes("malformed lesson line"), false, "半行不产生坏行告警");
  });

  it("trimJsonl 真的按上限裁尾", () => {
    const file = path.join(scratch, "trim.jsonl");
    writeFileSync(file, `${lineOf({ old: "a".repeat(200) })}${lineOf(ROW)}`);
    trimJsonl(file, 10);
    const rows = readJsonl(file);
    assert.equal(rows.length, 1, "旧的超限行被裁尾丢掉了");
    assert.deepEqual(rows[0], ROW);
  });

  it("文件不存在 → 静默空表，不报可读性事故", () => {
    assert.deepEqual(readJsonl(path.join(scratch, "missing.jsonl")), []);
    assert.ok(!loggedText().includes("lesson ledger unreadable"), "不存在不是读失败");
  });

  it("stat 之后、读取之前文件被删（ENOENT）→ 与从未存在同待遇，且清掉该路径的缓存", () => {
    const file = path.join(scratch, EVENTS_FILE);
    appendJsonl(file, ROW, 0);
    assert.equal(readJsonl(file).length, 1);
    // 让缓存键失配，否则命中缓存根本走不到 readFileSync。
    appendJsonl(file, { ...ROW, ts: 2 }, 0);
    readHook.mode = "throw";
    readHook.file = file;
    assert.deepEqual(readJsonl(file), []);
    assert.ok(!loggedText().includes("lesson ledger unreadable"), "ENOENT 不是可读性事故");
    readHook.mode = "";
    writeFileSync(file, lineOf({ ...ROW, detail: "rewritten" }));
    const rows = readJsonl(file);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.["detail"], "rewritten", "旧解析缓存已随文件消失清空");
  });

  it("缓存命中不重复解析；文件改动后重解析（同一性判据）", () => {
    const file = path.join(scratch, "cache.jsonl");
    appendJsonl(file, ROW, 0);
    const first = readJsonl(file);
    const second = readJsonl(file);
    assert.equal(first[0], second[0], "未改动时命中缓存：行对象是同一个");
    assert.notEqual(first, second, "数组本身仍是一次新拷贝");
    appendJsonl(file, { ...ROW, ts: 2 }, 0);
    const third = readJsonl(file);
    assert.equal(third.length, 2);
    assert.notEqual(third[0], first[0], "文件变过就重新解析：行对象换新");
  });

  it("坏行跳过并计数告警；坏行数没变不重复刷；变了再报", () => {
    const file = path.join(scratch, "bad.jsonl");
    writeFileSync(file, `not-json\n[1,2]\n${lineOf(ROW)}`);
    assert.deepEqual(readJsonl(file), [ROW], "坏行与非对象行都被跳过，好行照收");
    assert.match(loggedText(), /malformed lesson line\(s\) skipped in .*\(2\)$/mu);
    // 追加一行好行：坏行数仍是 2，不该再刷一遍。
    appendJsonl(file, { ...ROW, ts: 9 }, 0);
    assert.equal(readJsonl(file).length, 2);
    assert.equal(loggedText().match(/malformed lesson line/gu)?.length, 1, "坏行数没变不重复告警");
    // 再坏一行：3 > 2，必须再报。
    writeFileSync(file, `not-json\n[1,2]\nalso-bad\n${lineOf(ROW)}`);
    assert.equal(readJsonl(file).length, 1);
    assert.match(loggedText(), /malformed lesson line\(s\) skipped in .*\(3\)$/mu);
  });

  it("读失败（路径是目录 → EISDIR）报一次并去重；读成功后同样的错要能再报", () => {
    const target = path.join(scratch, "dir-as-ledger");
    mkdirSync(target);
    assert.deepEqual(readJsonl(target), [], "读不到按空表，不外抛");
    assert.match(loggedText(), /lesson ledger unreadable \(/u);
    assert.deepEqual(readJsonl(target), []);
    assert.equal(
      loggedText().match(/lesson ledger unreadable \(/gu)?.length,
      1,
      "错误没变不重复刷",
    );
    // 换成可读文件：读成功清掉去重闩。
    rmSync(target, { recursive: true, force: true });
    writeFileSync(target, lineOf(ROW));
    assert.equal(readJsonl(target).length, 1);
    // 再变回目录：同一个错误必须能再报一次。
    rmSync(target);
    mkdirSync(target);
    assert.deepEqual(readJsonl(target), []);
    assert.equal(
      loggedText().match(/lesson ledger unreadable \(/gu)?.length,
      2,
      "读成功清了去重闩：同样的错误第二次照样报",
    );
  });

  it("解析缓存满 8 份后淘汰最旧的一份；同文件刷新不挤掉别人", () => {
    const files = Array.from({ length: 8 }, (_unused, index) => {
      const file = path.join(scratch, `b${String(index + 1)}.jsonl`);
      appendJsonl(file, { ...ROW, ts: index + 1 }, 0);
      return file;
    });
    const firstPass = files.map((file) => readJsonl(file));
    // 同文件刷新走「先删再 set」：不腾格，因此不会挤掉别人。
    appendJsonl(files[0] ?? "", { ...ROW, ts: 99 }, 0);
    const refreshed = readJsonl(files[0] ?? "");
    assert.equal(refreshed.length, 2);
    assert.equal(readJsonl(files[7] ?? "")[0], firstPass[7]?.[0], "同文件刷新没有挤掉别人");
    // 第九份进来：缓存已满，淘汰插入序最旧的那一份（B2——B1 刚被刷新过、已挪到队尾）。
    const extra = path.join(scratch, "b9.jsonl");
    appendJsonl(extra, ROW, 0);
    readJsonl(extra);
    assert.notEqual(
      readJsonl(files[1] ?? "")[0],
      firstPass[1]?.[0],
      "B2 已被淘汰：重新解析出新的行对象",
    );
    assert.equal(readJsonl(files[0] ?? "")[0], refreshed[0], "B1 仍在缓存里（仍是刷新后那一份）");
  });

  it("坏行去重表只留最近 64 份文件：被挤掉的再读会重新告警", () => {
    const files = Array.from({ length: 65 }, (_unused, index) => {
      const file = path.join(scratch, `bad-${String(index)}.jsonl`);
      writeFileSync(file, "not json\n");
      readJsonl(file);
      return file;
    });
    assert.equal(loggedText().match(/malformed lesson line/gu)?.length, 65);
    readJsonl(files[0] ?? "");
    assert.equal(loggedText().match(/malformed lesson line/gu)?.length, 66, "最早那份已被淘汰");
    readJsonl(files[64] ?? "");
    assert.equal(loggedText().match(/malformed lesson line/gu)?.length, 66, "最近那份仍在表里");
  });

  it("stat 被拒（EACCES）→ 走读失败那一支：空表 + 去重告警，且 stat 失败不当作文件消失", () => {
    const file = path.join(scratch, "locked.jsonl");
    writeFileSync(file, lineOf(ROW));
    statHook.mode = "eacces";
    statHook.file = file;
    assert.deepEqual(readJsonl(file), [], "stat 读不到按空表，不外抛");
    assert.match(loggedText(), /lesson ledger unreadable \(/u);
    statHook.mode = "";
    assert.equal(readJsonl(file).length, 1, "stat 恢复后能读到：这条失败没被记成「文件不存在」");
  });

  it("本文件用到的三条日志片段都在模板账本里", () => {
    for (const fragment of [
      "lesson append failed (",
      "malformed lesson line(s) skipped in ",
      "lesson ledger unreadable (",
    ]) {
      assert.ok(
        LOG_TEMPLATES.some((entry) => entry.includes(fragment)),
        `缺模板片段：${fragment}`,
      );
    }
  });
});
