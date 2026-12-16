// test/lessons/jsonl-fuse.test.ts —— 磁盘保险丝的触发策略、锁的四条降级路径，以及 rename 前的乐观并发控制。
//
// 关键不变式：**并发追加的事件不许被裁剪的 rename 抹掉**。锁只串行持有者，拿不到锁的一方走不加锁
// 的追加，它落进持有者的 read→rename 窗口时会被整片覆盖。该窗口在单进程里造不出来（临界区全是
// 同步调用），故只由 `statSync` 拦截制造：对同一个路径的第 1 次 stat 报真值（快照基准与超限判定
// 是同一次 stat），第 2 次起谎报「文件长了」，rename 前的判据因此必见失配。
import { describe, it, beforeEach, afterEach, vi } from "vitest";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { appendUnderFuse, trimUnderFuse } from "../../lib/lessons/jsonl-fuse.ts";
import { loggedText } from "../setup-logs.ts";

const GRAVE_THROW = "grave-throw" as const;

/** statSync 拦截开关：`armed` 时对 `file` 的第 2 次起 stat 谎报尺寸；`mode = "throw"` 抛错；
 *  `"grave-throw"` 只让 `<file>.*` 开头的墓碑路径抛错（接管验明正身那一次 stat）；
 *  `"swap"` 从第 2 次起换一个假 ino（判龄之后锁被换成新的）。 */
const statHook = vi.hoisted(() => ({
  armed: false,
  file: "",
  calls: 0,
  mode: "" as "" | "throw" | "eacces" | "swap" | typeof GRAVE_THROW | "grave-eacces",
}));

/** 墓碑路径不属于锁本身，但接管验明正身与清墓碑都会 stat 它。 */
function graveAimedAt(target: unknown, file: string): boolean {
  return String(target).startsWith(`${file}.`);
}

/** 墓碑 stat 的两档抛错：目标是否命中墓碑由调用处统一判定。 */
function throwForGrave(target: unknown): void {
  if (!statHook.armed || !graveAimedAt(target, statHook.file)) {
    return;
  }
  if (statHook.mode === GRAVE_THROW) {
    statHook.calls += 1;
    throw Object.assign(new Error("ENOENT: 墓碑被第三方移走"), { code: "ENOENT" });
  }
  if (statHook.mode === "grave-eacces") {
    statHook.calls += 1;
    throw Object.assign(new Error("EACCES: 墓碑读不了"), { code: "EACCES" });
  }
}

/** renameSync 拦截开关：`armed` 时对目标为 `file` 的 rename 抛错；`anyFile` 时对任何源抛错。 */
const renameHook = vi.hoisted(() => ({
  armed: false,
  file: "",
  calls: 0,
  anyFile: false,
}));

/** readFileSync 拦截开关：`mode = "throw"` 抛 ENOENT，`"eacces"` 抛 EACCES，`"truncate"` 返回截断正文。
 *  `prefix` 时按 `file` 与 `file.` 前缀匹配——释放锁的令牌读的是 rename 后的 `<lock>.<token>.released`
 *  路径，测试拿不到那个随机令牌，只能按前缀瞄准。 */
const MISMATCH_SECOND = vi.hoisted(() => "mismatch-second" as const);
const MISMATCH_THIRD = vi.hoisted(() => "mismatch-third" as const);
const THROW_AFTER_FIRST = vi.hoisted(() => "throw-after-first" as const);
const THROW_AFTER_SECOND = vi.hoisted(() => "throw-after-second" as const);

const readHook = vi.hoisted(() => ({
  mode: "" as
    | ""
    | "throw"
    | "eacces"
    | "truncate"
    | "truncate-second"
    | typeof THROW_AFTER_FIRST
    | typeof THROW_AFTER_SECOND
    | typeof MISMATCH_SECOND
    | typeof MISMATCH_THIRD,
  file: "",
  prefix: false,
  /** 只让释放路径第二次读（搬走后的 `.released`）交出不匹配正文。 */
  releasedMismatch: false,
  calls: 0,
}));

/** linkSync 拦截开关：armed 时抛 EEXIST——模拟无覆盖恢复时原位已被第三方占住。 */
const linkHook = vi.hoisted(() => ({
  armed: false,
  calls: 0,
}));

/** readdirSync 拦截开关：armed 时对目标目录抛 EACCES——孤儿墓碑清扫读不到目录必须安静让出。 */
const readdirHook = vi.hoisted(() => ({
  armed: false,
  dir: "",
  calls: 0,
}));

/** 读拦截是否瞄向这次操作的文件（含释放锁时的墓碑前缀）。 */
function readAimedAt(target: unknown): boolean {
  return (
    readHook.mode !== "" &&
    (String(target) === readHook.file ||
      (readHook.prefix && String(target).startsWith(`${readHook.file}.`)))
  );
}

/** 进临界区前、释放前、释放后各读一次：按档位只让后面的读失败。 */
function readThrowAfterFirst(): void {
  if (readHook.mode !== THROW_AFTER_FIRST && readHook.mode !== THROW_AFTER_SECOND) {
    return;
  }
  const threshold = readHook.mode === THROW_AFTER_FIRST ? 2 : 3;
  readHook.calls += 1;
  if (readHook.calls >= threshold) {
    throw Object.assign(new Error("ENOENT: 墓碑读不到"), { code: "ENOENT" });
  }
}

/** ENOENT 判「这一行不在、必须补写」；其余读错（这里造 EACCES）判「读不到 ≠ 没写」。 */
function readThrowForMode(): void {
  if (readHook.mode !== "throw" && readHook.mode !== "eacces") {
    return;
  }
  const code = readHook.mode === "eacces" ? "EACCES" : "ENOENT";
  throw Object.assign(new Error(`${code}: 模拟回读失败`), { code });
}

/** 指定读取次数起换成别人正文：模拟读取与裁剪/搬锁之间被替换。 */
function readMismatch(): string | null {
  if (readHook.mode !== MISMATCH_SECOND && readHook.mode !== MISMATCH_THIRD) {
    return null;
  }
  const threshold = readHook.mode === MISMATCH_SECOND ? 2 : 3;
  readHook.calls += 1;
  return readHook.calls >= threshold ? "someone-else" : null;
}

/** 裁剪开关：`truncate` 永远少一字；`truncate-second` 从第二次读起少一字。 */
function readAdjustedText(text: string): string {
  if (readHook.mode === "truncate") {
    return text.slice(0, Math.max(0, text.length - 1));
  }
  if (readHook.mode === "truncate-second") {
    readHook.calls += 1;
    return readHook.calls >= 2 ? text.slice(0, Math.max(0, text.length - 1)) : text;
  }
  return text;
}
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  type StatPath = Parameters<(typeof actual)["statSync"]>[0];
  /** 只对被瞄准的那个文件计数并给出错误信息，其余路径一律穿透到真实实现。 */
  const statSync = (target: unknown, ...rest: unknown[]): unknown => {
    throwForGrave(target);
    if (statHook.armed && statHook.mode === "throw" && String(target) === statHook.file) {
      statHook.calls += 1;
      throw Object.assign(new Error("ENOENT: 锁在这一瞬被释放了"), { code: "ENOENT" });
    }
    if (statHook.armed && statHook.mode === "eacces" && String(target) === statHook.file) {
      statHook.calls += 1;
      throw Object.assign(new Error("EACCES: 数据文件读不了"), { code: "EACCES" });
    }
    // 这一支要在精确路径过滤之前判：墓碑路径不等于锁路径，但它就是验明正身要看的那个文件。
    if (statHook.armed && statHook.mode === "swap") {
      const aimed = String(target) === statHook.file || graveAimedAt(target, statHook.file);
      if (aimed) {
        statHook.calls += 1;
        const real = actual.statSync(target as StatPath, ...(rest as []));
        // 第 2 次起换一个假 ino（不展开 Stats：类实例展开会丢原型），验明正身只比对 ino/mtime。
        return statHook.calls >= 2
          ? { size: 0, ino: 1, mtimeMs: real.mtimeMs, isFile: () => true }
          : real;
      }
    }
    const real = (actual.statSync as (...args: unknown[]) => { size: number })(target, ...rest);
    if (!statHook.armed || String(target) !== statHook.file) {
      return real;
    }
    statHook.calls += 1;
    // 1 = 快照基准（读取前那次 stat，超限判定与它合一），2+ = rename 前那道判据：只有第 2 次起给出错误信息。
    return statHook.calls >= 2 ? { ...real, size: real.size + 1 } : real;
  };
  const renameSync = (source: unknown, destination: unknown): void => {
    if (renameHook.armed && (renameHook.anyFile || String(destination) === renameHook.file)) {
      renameHook.calls += 1;
      throw new Error("模拟 rename 失败");
    }
    (actual.renameSync as (from: unknown, to: unknown) => void)(source, destination);
  };

  const readFileSyncSpy = (target: unknown, ...rest: unknown[]): unknown => {
    if (readHook.releasedMismatch && String(target).endsWith(".released")) {
      return "someone-else";
    }
    if (!readAimedAt(target)) {
      return (actual.readFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }
    readThrowAfterFirst();
    readThrowForMode();
    const mismatch = readMismatch();
    if (mismatch !== null) {
      return mismatch;
    }
    const text = (actual.readFileSync as (...args: unknown[]) => string)(target, "utf8");
    return readAdjustedText(text);
  };
  const linkSyncSpy = (source: unknown, target: unknown): void => {
    if (linkHook.armed) {
      linkHook.calls += 1;
      throw Object.assign(new Error("EEXIST: 原位已被第三方占住"), { code: "EEXIST" });
    }
    (actual.linkSync as (from: unknown, to: unknown) => void)(source, target);
  };
  const readdirSyncSpy = (target: unknown, ...rest: unknown[]): unknown => {
    if (readdirHook.armed && String(target) === readdirHook.dir) {
      readdirHook.calls += 1;
      throw Object.assign(new Error("EACCES: 目录读不了"), { code: "EACCES" });
    }
    return (actual.readdirSync as (...args: unknown[]) => unknown)(target, ...rest);
  };
  return {
    ...actual,
    statSync,
    renameSync,
    readFileSync: readFileSyncSpy,
    linkSync: linkSyncSpy,
    readdirSync: readdirSyncSpy,
  };
});

/** 与生产同形的单条流水行（前导换行 + 结尾换行）。 */
function payloadOf(value: object): string {
  return `\n${JSON.stringify(value)}\n`;
}

/** 造一个远超上限的种子：两段各 200 字节，裁尾只保最新那段。 */
const OLD = `${"a".repeat(200)}\n`;
const NEW = `${"b".repeat(200)}\n`;

describe("jsonl-fuse", () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "sentinel-jsonl-fuse-"));
    statHook.armed = false;
    statHook.file = "";
    statHook.calls = 0;
    statHook.mode = "";
    renameHook.armed = false;
    renameHook.file = "";
    renameHook.calls = 0;
    renameHook.anyFile = false;
    readHook.mode = "";
    readHook.file = "";
    readHook.prefix = false;
    readHook.releasedMismatch = false;
    readHook.calls = 0;
    linkHook.armed = false;
    linkHook.calls = 0;
    readdirHook.armed = false;
    readdirHook.dir = "";
    readdirHook.calls = 0;
  });

  afterEach(() => {
    statHook.armed = false;
    renameHook.armed = false;
    readHook.mode = "";
    readHook.prefix = false;
    readHook.releasedMismatch = false;
    linkHook.armed = false;
    readdirHook.armed = false;
    rmSync(scratch, { recursive: true, force: true });
  });

  it("未超上限 → 不裁，只追加（照旧写进同一份文件）", () => {
    const file = path.join(scratch, "small.jsonl");
    writeFileSync(file, "keep\n");
    appendUnderFuse(file, payloadOf({ a: 1 }), 10_000);
    assert.equal(readFileSync(file, "utf8"), `keep\n${payloadOf({ a: 1 })}`);
  });

  it("超上限且无人并发 → 真裁：旧的一段消失、最新那段与本次追加都在", () => {
    const file = path.join(scratch, "shrink.jsonl");
    writeFileSync(file, `${OLD}${NEW}`);
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    const text = readFileSync(file, "utf8");
    assert.ok(!text.includes(OLD), "更旧的那段被裁掉");
    assert.ok(text.includes(NEW), "最新那段留着");
    assert.ok(text.endsWith(payloadOf({ a: 1 })), "本次追加落在新文件尾");
  });

  it("尾部空行 + 小配额：裁剪不得把最后一整段清空", () => {
    const file = path.join(scratch, "blank-tail.jsonl");
    writeFileSync(file, `${OLD}${NEW}\n`);
    appendUnderFuse(file, payloadOf({ a: 1 }), 1);
    const text = readFileSync(file, "utf8");
    assert.ok(text.includes(NEW), "尾部空行不得让裁剪清空最后一整段");
    assert.ok(text.endsWith(payloadOf({ a: 1 })), "本次追加照常落在文件尾");
  });

  it("独立裁尾：没有新追加也按上限裁；0 = 不裁", () => {
    const file = path.join(scratch, "trim-only.jsonl");
    writeFileSync(file, `${OLD}${NEW}`);
    trimUnderFuse(file, 0);
    assert.equal(readFileSync(file, "utf8"), `${OLD}${NEW}`, "0 不设上限");
    trimUnderFuse(file, 10);
    const text = readFileSync(file, "utf8");
    assert.ok(!text.includes(OLD), "超限的旧段被裁掉");
    assert.ok(text.includes(NEW), "最新那段落盘");
  });

  it("maxBytes = 0 → 永不截断（出厂默认那条承诺）", () => {
    const file = path.join(scratch, "unlimited.jsonl");
    writeFileSync(file, `${OLD}${NEW}`);
    appendUnderFuse(file, payloadOf({ a: 1 }), 0);
    assert.equal(readFileSync(file, "utf8"), `${OLD}${NEW}${payloadOf({ a: 1 })}`);
  });

  it("读完之后文件被追加过（拿不到锁的一方落进了窗口）→ 放弃本轮裁剪，绝不丢那一行", () => {
    const file = path.join(scratch, "raced.jsonl");
    const oversized = `${OLD}${NEW}`;
    writeFileSync(file, oversized);
    statHook.armed = true;
    statHook.file = file;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    assert.equal(
      readFileSync(file, "utf8"),
      `${oversized}${payloadOf({ a: 1 })}`,
      "判据发现有人在 read 之后写过：本轮不裁（宁可超配额），那一行必须还在",
    );
    assert.equal(
      statHook.calls,
      3,
      "三次 stat：读取前的快照基准（含超限判定）/ rename 前的判据 / 落盘前的权限加固",
    );
  });

  it("拿不到锁（别人的新锁）→ 追加照常、裁剪跳过，且不碰别人的锁", () => {
    const file = path.join(scratch, "busy.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, OLD);
    writeFileSync(lock, "");
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    assert.equal(readFileSync(file, "utf8"), `${OLD}${payloadOf({ a: 1 })}`, "只跳过裁剪");
    assert.ok(existsSync(lock), "别人的锁不得被我们顺手删掉");
  });

  it("陈旧锁（超龄）→ 接管后照常裁剪，临界区结束归还锁", () => {
    const file = path.join(scratch, "stale.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, `${OLD}${NEW}`);
    writeFileSync(lock, "");
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    const text = readFileSync(file, "utf8");
    assert.ok(!text.includes(OLD), "陈旧锁被接管：更旧的那段裁掉了");
    assert.ok(text.endsWith(payloadOf({ a: 1 })), "本次追加落在新文件尾");
    assert.ok(!existsSync(lock), "接管成功=我们成了持有者，临界区结束要释放");
  });

  it("接管时顺手清掉超龄的孤儿墓碑，不动新鲜的", () => {
    const file = path.join(scratch, "graves.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, `${OLD}${NEW}`);
    writeFileSync(lock, "");
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    const oldGrave = `${lock}.orphan.stale`;
    const freshGrave = `${lock}.recent.released`;
    writeFileSync(oldGrave, "");
    writeFileSync(freshGrave, "");
    const ancient = new Date(Date.now() - 25 * 60 * 60 * 1000);
    utimesSync(oldGrave, ancient, ancient);
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    assert.equal(existsSync(oldGrave), false, "超龄墓碑随接管清掉");
    assert.equal(existsSync(freshGrave), true, "新鲜墓碑可能是别人正在恢复的那一个");
  });

  it("清扫读不到目录时安静跳过，接管照常进行", () => {
    const file = path.join(scratch, "sweep-eacces.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, `${OLD}${NEW}`);
    writeFileSync(lock, "");
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    readdirHook.armed = true;
    readdirHook.dir = scratch;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    readdirHook.armed = false;
    assert.equal(readdirHook.calls, 1);
    assert.ok(!existsSync(lock), "清扫失败不影响接管与归还");
    assert.ok(readFileSync(file, "utf8").endsWith(payloadOf({ a: 1 })));
  });

  it("墓碑 stat 不到（已被人清掉）→ 当作清干净，不告警", () => {
    const file = path.join(scratch, "grave-enoent.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, `${OLD}${NEW}`);
    writeFileSync(lock, "");
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    const goneGrave = `${lock}.gone.stale`;
    writeFileSync(goneGrave, "");
    statHook.armed = true;
    statHook.file = lock;
    statHook.mode = GRAVE_THROW;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    assert.equal(
      loggedText().includes("stale lock grave cannot be cleaned"),
      false,
      "ENOENT 是已清掉，不是清不掉",
    );
  });

  it("墓碑 stat 抛非 ENOENT → 留一条告警，不静默吞掉", () => {
    const file = path.join(scratch, "grave-eacces.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, `${OLD}${NEW}`);
    writeFileSync(lock, "");
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    const stuckGrave = `${lock}.stuck.stale`;
    writeFileSync(stuckGrave, "");
    statHook.armed = true;
    statHook.file = lock;
    statHook.mode = "grave-eacces";
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    statHook.armed = false;
    assert.match(loggedText(), /stale lock grave cannot be cleaned: /u);
    assert.equal(existsSync(stuckGrave), true, "清不掉的墓碑留着，下一轮再试");
  });

  it("裁剪写临时文件/rename 失败 → 临时文件被清掉、错因不上抛，本次追加照常写到磁盘", () => {
    const file = path.join(scratch, "rename-fail.jsonl");
    writeFileSync(file, `${OLD}${NEW}`);
    renameHook.armed = true;
    renameHook.file = file;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    assert.equal(readFileSync(file, "utf8"), `${OLD}${NEW}${payloadOf({ a: 1 })}`);
    assert.deepEqual(
      readdirSync(scratch).filter((name) => name.endsWith(".tmp")),
      [],
      "失败路径必须清掉自己的临时文件，别留给下一轮",
    );
  });

  it("拿不到锁且回读发现这一行没写到磁盘（被持有者 rename 覆盖）→ 补写一次", () => {
    const file = path.join(scratch, "fuse-retry.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, OLD);
    writeFileSync(lock, "");
    readHook.mode = "truncate";
    readHook.file = file;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    readHook.mode = "";
    assert.equal(
      readFileSync(file, "utf8"),
      `${OLD}${payloadOf({ a: 1 })}${payloadOf({ a: 1 })}`,
      "尾部比对失败时补写一次",
    );
  });

  it("拿不到锁且回读时文件已不存在（读抛错）→ 按「不在」处理并补写", () => {
    const file = path.join(scratch, "fuse-vanish.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, OLD);
    writeFileSync(lock, "");
    readHook.mode = "throw";
    readHook.file = file;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    readHook.mode = "";
    const tail = readFileSync(file, "utf8");
    assert.ok(tail.endsWith(payloadOf({ a: 1 })), "读不到文件不等于这一行在，必须补写");
  });

  it("陈旧锁但数据文件已被删：大小按 0 取基础阈值，追加照常重建", () => {
    const file = path.join(scratch, "data-gone.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(lock, "");
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    assert.equal(readFileSync(file, "utf8"), payloadOf({ a: 1 }));
  });

  it("裁剪在 rename 前重读发现正文已被换成长度相同的新内容 → 放弃本轮，不覆盖别人", () => {
    const file = path.join(scratch, "content-raced.jsonl");
    const oversized = `${OLD}${NEW}`;
    writeFileSync(file, oversized);
    readHook.mode = "truncate-second";
    readHook.file = file;
    readHook.calls = 0;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    readHook.mode = "";
    assert.equal(
      readFileSync(file, "utf8"),
      `${oversized}${payloadOf({ a: 1 })}`,
      "重读的正文与本次裁剪依据不一致：本轮不裁，磁盘上必须保留别人换上的那一段",
    );
    assert.deepEqual(
      readdirSync(scratch).filter((name) => name.endsWith(".tmp")),
      [],
      "放弃裁剪也要清掉自己的临时文件",
    );
  });

  it("陈旧锁但数据文件 stat 报 EACCES → 读不到大小就不接管，锁原封不动", () => {
    const file = path.join(scratch, "stat-eacces.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, OLD);
    writeFileSync(lock, "");
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    statHook.armed = true;
    statHook.file = file;
    statHook.mode = "eacces";
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    statHook.armed = false;
    statHook.mode = "";
    assert.ok(existsSync(lock), "stat 失败不等于锁已陈旧；别人的锁必须还在这里");
    assert.equal(readFileSync(lock, "utf8"), "", "别人的锁一个字节都不能动");
    assert.equal(readFileSync(file, "utf8"), `${OLD}${payloadOf({ a: 1 })}`, "只跳过裁剪");
  });

  it("陈旧锁但 stat 不到（锁在这一瞬被释放）→ 这一轮让出，追加照常", () => {
    const file = path.join(scratch, "stat-gone.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, OLD);
    writeFileSync(lock, "");
    statHook.armed = true;
    statHook.file = lock;
    statHook.mode = "throw";
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    statHook.armed = false;
    assert.equal(readFileSync(file, "utf8"), `${OLD}${payloadOf({ a: 1 })}`, "只跳过裁剪");
  });

  it("陈旧锁但搬不走（rename 失败）→ 这一轮不再抢锁，追加照常", () => {
    const file = path.join(scratch, "rename-lock.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, OLD);
    writeFileSync(lock, "");
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    renameHook.armed = true;
    renameHook.anyFile = true;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    renameHook.armed = false;
    assert.equal(readFileSync(file, "utf8"), `${OLD}${payloadOf({ a: 1 })}`, "接管失败只跳过裁剪");
    assert.ok(existsSync(lock), "搬不走的锁保持原样");
  });

  it("归还锁时读到不匹配的令牌（锁已被别人接管）→ 不删那把锁", () => {
    const file = path.join(scratch, "not-mine.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, "keep\n");
    readHook.mode = "truncate";
    readHook.file = lock;
    readHook.prefix = true;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10_000);
    readHook.mode = "";
    assert.ok(existsSync(lock), "令牌不匹配时不许删锁");
    assert.match(readFileSync(lock, "utf8"), /^\d+\./u, "锁里仍是那个持有者令牌");
  });

  it("接管验明正身：判龄之后锁被换成新的 → 物归原主、本轮让出", () => {
    const file = path.join(scratch, "swapped.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, OLD);
    writeFileSync(lock, "");
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    statHook.armed = true;
    statHook.file = lock;
    statHook.mode = "swap";
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    statHook.armed = false;
    assert.ok(existsSync(lock), "别人的新锁被放回原位");
    assert.equal(readFileSync(file, "utf8"), `${OLD}${payloadOf({ a: 1 })}`, "只跳过裁剪");
  });

  it("无覆盖恢复时原位已被占（linkSync EEXIST）→ 留墓碑、绝不替换别人的锁", () => {
    const file = path.join(scratch, "restore-occupied.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, OLD);
    writeFileSync(lock, "");
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    statHook.armed = true;
    statHook.file = lock;
    statHook.mode = "swap";
    linkHook.armed = true;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    linkHook.armed = false;
    statHook.armed = false;
    assert.equal(linkHook.calls, 1, "恢复只尝试一次硬链接");
    assert.equal(existsSync(lock), false, "恢复失败不落地新锁");
    assert.equal(
      readdirSync(scratch).some((name) => name.endsWith(".stale")),
      true,
      "墓碑留着，交给陈旧接管回收",
    );
    assert.equal(readFileSync(file, "utf8"), `${OLD}${payloadOf({ a: 1 })}`, "只跳过裁剪");
  });

  it("归还前读到的是别人的锁 → 根本不搬，现场不动", () => {
    const file = path.join(scratch, "release-restored.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, "keep\n");
    readHook.mode = MISMATCH_SECOND;
    readHook.file = lock;
    readHook.prefix = true;
    readHook.calls = 0;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10_000);
    readHook.mode = "";
    readHook.prefix = false;
    assert.equal(linkHook.calls, 0, "没有搬动就不该尝试放回");
    assert.equal(existsSync(lock), true, "锁仍在原位");
    assert.equal(
      readdirSync(scratch).some((name) => name.endsWith(".released")),
      false,
      "没有搬动就不该留墓碑",
    );
    assert.equal(loggedText().includes("could not restore it"), false);
    assert.equal(readFileSync(file, "utf8"), `keep\n${payloadOf({ a: 1 })}`, "追加照常");
  });

  it("预读与搬走之间锁被换掉且原位空着 → 无覆盖放回，不告警", () => {
    const file = path.join(scratch, "release-restorable.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, "keep\n");
    readHook.releasedMismatch = true;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10_000);
    readHook.releasedMismatch = false;
    assert.ok(existsSync(lock), "放回的锁仍在原位");
    assert.equal(
      readdirSync(scratch).some((name) => name.endsWith(".released")),
      false,
      "墓碑已收掉",
    );
    assert.equal(loggedText().includes("could not restore it"), false);
  });

  it("预读与搬走之间锁被换掉且原位被占 → 留墓碑并告警", () => {
    const file = path.join(scratch, "release-displaced.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, "keep\n");
    readHook.mode = MISMATCH_THIRD;
    readHook.file = lock;
    readHook.prefix = true;
    linkHook.armed = true;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10_000);
    linkHook.armed = false;
    readHook.mode = "";
    assert.equal(linkHook.calls, 1, "恢复只尝试一次硬链接");
    assert.equal(existsSync(lock), false, "恢复失败不落地新锁");
    assert.equal(
      readdirSync(scratch).some(
        (name) => name.startsWith(`${path.basename(lock)}.`) && name.endsWith(".released"),
      ),
      true,
      "搬走的锁留在墓碑里",
    );
    assert.match(loggedText(), /lock release displaced a live lock and could not restore it/u);
    assert.equal(readFileSync(file, "utf8"), `keep\n${payloadOf({ a: 1 })}`, "追加照常");
  });

  it("释放时锁已被别人搬走（rename 失败）→ 静默返回，不误删", () => {
    const file = path.join(scratch, "release-gone.jsonl");
    writeFileSync(file, "keep\n");
    appendUnderFuse(file, payloadOf({ a: 1 }), 10_000);
    renameHook.armed = true;
    renameHook.anyFile = true;
    appendUnderFuse(file, payloadOf({ bb: 2 }), 10_000);
    renameHook.armed = false;
    assert.ok(readFileSync(file, "utf8").includes(JSON.stringify({ bb: 2 })), "追加照常落盘");
  });

  it("进临界区前令牌读不出来 → 视为不再持有，追加照常", () => {
    const file = path.join(scratch, "token-read-fails.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, "keep\n");
    readHook.mode = "throw";
    readHook.file = lock;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10_000);
    readHook.mode = "";
    assert.match(loggedText(), /lock token is gone before the critical section/u);
    assert.equal(readFileSync(file, "utf8"), `keep\n${payloadOf({ a: 1 })}`, "追加照常");
  });

  it("归还前读不到锁 → 不搬走，锁留在原地、追加照常", () => {
    const file = path.join(scratch, "release-preread-gone.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, "keep\n");
    readHook.mode = THROW_AFTER_FIRST;
    readHook.file = lock;
    readHook.prefix = true;
    readHook.calls = 0;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10_000);
    readHook.mode = "";
    readHook.prefix = false;
    assert.ok(readFileSync(file, "utf8").includes(JSON.stringify({ a: 1 })), "追加照常落盘");
    assert.equal(
      readdirSync(scratch).some((name) => name.endsWith(".released")),
      false,
      "没搬动就不该有墓碑",
    );
    assert.equal(existsSync(lock), true, "锁留在原地");
  });

  it("搬走后读墓碑失败 → 墓碑留着、不冒认领，追加照常", () => {
    const file = path.join(scratch, "release-read-gone.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, "keep\n");
    readHook.mode = THROW_AFTER_SECOND;
    readHook.file = lock;
    readHook.prefix = true;
    readHook.calls = 0;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10_000);
    readHook.mode = "";
    readHook.prefix = false;
    assert.ok(readFileSync(file, "utf8").includes(JSON.stringify({ a: 1 })), "追加照常落盘");
    assert.equal(
      readdirSync(scratch).some((name) => name.endsWith(".released")),
      true,
      "读不到令牌时不冒认领：墓碑留着，不删",
    );
  });

  it("陈旧锁搬走后墓碑 stat 不到（被第三方动走）→ 本轮让出，追加照常、不硬抢", () => {
    const file = path.join(scratch, "grave-gone.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, `${OLD}${NEW}`);
    writeFileSync(lock, "");
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    statHook.armed = true;
    statHook.file = lock;
    statHook.mode = GRAVE_THROW;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    assert.equal(
      readFileSync(file, "utf8"),
      `${OLD}${NEW}${payloadOf({ a: 1 })}`,
      "接管失败只跳过裁剪",
    );
  });

  it("陈旧锁但接管失败（锁路径是目录）→ 跳过裁剪，本次追加不丢", () => {
    const file = path.join(scratch, "dirlock.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, OLD);
    mkdirSync(lock);
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    assert.equal(readFileSync(file, "utf8"), `${OLD}${payloadOf({ a: 1 })}`, "接管失败只跳过裁剪");
    assert.ok(existsSync(lock), "接管失败的锁保持原样");
  });

  it("拿不到锁且回读抛非 ENOENT（EACCES）→ 视为这一行已在，绝不补写成重复行", () => {
    const file = path.join(scratch, "fuse-eacces.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(file, OLD);
    writeFileSync(lock, "");
    readHook.mode = "eacces";
    readHook.file = file;
    appendUnderFuse(file, payloadOf({ a: 1 }), 10);
    readHook.mode = "";
    assert.equal(
      readFileSync(file, "utf8"),
      OLD + payloadOf({ a: 1 }),
      "EACCES 只留一条日志，不补写",
    );
    assert.match(loggedText(), /unreadable while verifying append \(/u);
  });
});
