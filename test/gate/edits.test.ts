// test/gate/edits.test.ts —— 编辑取材面：扩展名判据、回合内累积器、按游标增量取编辑目标。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";
import type { ToolCallRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import {
  GATED_EXT,
  GATED_NAME,
  EditAccumulator,
  editSourceOf,
  editsSince,
  noteEditsSince,
  resolveAgainstCwd,
} from "../../lib/gate/edits.ts";
import type { EditSource } from "../../lib/gate/edits.ts";
import type { LedgerReader, SessionLogFace } from "../../lib/guard/evidence.ts";
import type { LedgerCallRecord, ResultLedgerRow, ToolLedger } from "../../lib/guard/tool-ledger.ts";

const REPO = "/repo";
const A_TS = "a.ts";
const B_TS = "b.ts";
const C_TS = "c.ts";

/** 一条 tool/call 记录行 → 共享记录的等价形状（`callsOf` 把 `null` 还原成 `undefined`）。 */
function callOf(seq: number, name: string, filePath: string, cwd = REPO): LedgerCallRecord {
  return {
    name,
    callId: `c${String(seq)}`,
    arguments: { file_path: filePath },
    badArguments: false,
    seq,
    cwd,
  };
}

/** 一条成功结算；`seq` 故意比调用晚，模拟真实的 call → result 顺序。 */
function successOf(call: ToolCallRecord): ResultLedgerRow {
  return { callId: call.callId ?? `c${String(call.seq)}`, isError: false, seq: call.seq + 100 };
}

/** 一组调用默认都带成功结算；需要失败/缺结算的用例自己传 results。 */
function sourceOf(
  calls: readonly LedgerCallRecord[],
  length = calls.length,
  results: readonly ResultLedgerRow[] = calls
    .filter((call) => call.callId !== undefined)
    .map((call) => successOf(call)),
): EditSource {
  return { calls, results, length };
}

/** 直接把一串记录包成记录：本文件测的是取材面，不测折叠（折叠由 test/guard 那套用例钉）。 */
function ledgerOf(
  calls: readonly LedgerCallRecord[],
  length = calls.length,
  results: readonly ResultLedgerRow[] = calls
    .filter((call) => call.callId !== undefined)
    .map((call) => successOf(call)),
): ToolLedger {
  return {
    calls: calls.map((call) => ({
      name: call.name,
      callId: call.callId ?? null,
      arguments: { ...call.arguments },
      badArguments: call.badArguments,
      seq: call.seq,
      ...(call.cwd === undefined ? {} : { cwd: call.cwd }),
      ...(call.environmentId === undefined ? {} : { environmentId: call.environmentId }),
    })),
    results: results.map((row) => ({
      callId: row.callId,
      isError: row.isError,
      seq: row.seq,
      ...(row.errorCode === undefined ? {} : { errorCode: row.errorCode }),
    })),
    length,
    dropped: false,
  };
}

function sessionOf(seq: number, cwd: string | undefined): SessionLogFace {
  return cwd === undefined ? { id: "s-1", seq } : { id: "s-1", header: { cwd }, seq };
}

/** 读不出记录的那一支（`LedgerReader` 缺席时的等价物）。 */
const noLedger: LedgerReader = () => {
  // empty: 这一支的语义就是「什么都取不到」，返回 void 即可（`LedgerReader` 的类型允许）。
};

describe("编辑扩展名判据", () => {
  it("代码与配置进面，文档与图片不进面", () => {
    for (const name of [
      "x.ts",
      "x.tsx",
      "x.mjs",
      "x.rs",
      "x.py",
      "x.go",
      "x.json",
      "x.yaml",
      "x.toml",
      "x.lock",
    ]) {
      assert.equal(GATED_EXT.test(name), true, name);
    }
    for (const name of ["x.md", "x.txt", "x.png", "x.svg", "x.html"]) {
      assert.equal(GATED_EXT.test(name), false, name);
    }
  });

  it("`.sh` 明确不进面：脚本没有稳定检查器，且会把根解析到主目录空壳", () => {
    assert.equal(GATED_EXT.test("run-all-tests.sh"), false);
    assert.equal(GATED_EXT.test("build.sh"), false);
  });

  it("无扩展名的构建清单按文件名进面", () => {
    for (const name of [
      "Makefile",
      "GNUmakefile",
      "makefile",
      "CMakeLists.txt",
      "Gemfile",
      "Rakefile",
      "Dockerfile",
      "mvnw",
    ]) {
      assert.equal(GATED_NAME.test(name), true, name);
    }
    for (const name of ["README", "Makefile.txt", "notes.md"]) {
      assert.equal(GATED_NAME.test(name), false, name);
    }
  });

  it("requirements.txt 作为依赖清单进面，普通 txt 仍免检", () => {
    assert.equal(GATED_NAME.test("requirements.txt"), true);
    assert.equal(GATED_NAME.test("requirements-dev.txt"), false);
    assert.equal(GATED_NAME.test("notes.txt"), false);
  });
});

describe("editAccumulator", () => {
  it("只记编辑类工具，且路径归一化后去重", () => {
    const acc = new EditAccumulator();
    acc.note("edit", `src//${A_TS}`, "");
    acc.note("write", `src/${B_TS}`, "");
    acc.note("read", `src/${C_TS}`, "");
    acc.note("grep", `src/d.ts`, "");
    assert.deepEqual(acc.drain(""), [
      path.normalize(`src//${A_TS}`),
      path.normalize(`src/${B_TS}`),
    ]);
  });

  it("尾随空格仍按代码文件取材，入集路径不被裁剪", () => {
    const acc = new EditAccumulator();
    acc.note("edit", "src/a.ts ", "s-1");
    assert.deepEqual(acc.drain("s-1"), [path.normalize("src/a.ts ")]);
  });

  it("空路径与非检查扩展名被丢掉（含 `.sh` 与无扩展名的普通文件）", () => {
    const acc = new EditAccumulator();
    acc.note("edit", "   ", "");
    acc.note("edit", undefined, "");
    acc.note("edit", null, "");
    acc.note("edit", "notes.md", "");
    acc.note("edit", "build.sh", "");
    acc.note("edit", "LICENSE", "");
    assert.deepEqual(acc.drain(""), []);
  });

  it("无扩展名的构建清单按文件名进面", () => {
    const acc = new EditAccumulator();
    acc.note("edit", path.join(REPO, "Makefile"), "");
    assert.deepEqual(acc.drain(""), [path.join(REPO, "Makefile")]);
  });

  it("重复编辑把顺序挪到最近", () => {
    const acc = new EditAccumulator();
    acc.note("edit", A_TS, "");
    acc.note("edit", B_TS, "");
    acc.note("edit", A_TS, "");
    assert.deepEqual(acc.drain(""), [B_TS, A_TS]);
  });

  it("不同会话各用一份取材槽，互不串台", () => {
    const acc = new EditAccumulator();
    acc.note("edit", A_TS, "s-1");
    acc.note("edit", B_TS, "s-2");
    assert.deepEqual(acc.peek("s-1"), [A_TS]);
    assert.deepEqual(acc.drain("s-1"), [A_TS]);
    assert.deepEqual(acc.drain("s-1"), []);
    assert.deepEqual(acc.drain("s-2"), [B_TS]);
    assert.deepEqual(acc.drain(""), []);
  });

  it("会话销毁时可以丢掉该会话的取材槽", () => {
    const acc = new EditAccumulator();
    acc.note("edit", A_TS, "s-1");
    acc.note("edit", B_TS, "s-2");
    acc.clear("s-1");
    assert.deepEqual(acc.drain("s-1"), []);
    assert.deepEqual(acc.drain("s-2"), [B_TS]);
  });

  it("peek 只读不消费，根忙时能把取材留到下一回合", () => {
    const acc = new EditAccumulator();
    acc.note("edit", A_TS, "");
    assert.deepEqual(acc.peek(""), [A_TS]);
    assert.deepEqual(acc.peek(""), [A_TS]);
    assert.deepEqual(acc.drain(""), [A_TS]);
    assert.deepEqual(acc.drain(""), []);
  });

  it("超过容量淘汰最旧并计数，drain 之后计数清零", () => {
    const acc = new EditAccumulator({ maxFiles: 2 });
    acc.note("edit", A_TS, "");
    acc.note("edit", B_TS, "");
    acc.note("edit", C_TS, "");
    assert.equal(acc.droppedCount(""), 1);
    assert.deepEqual(acc.drain(""), [B_TS, C_TS]);
    assert.equal(acc.droppedCount(""), 0);
    assert.deepEqual(acc.drain(""), []);
  });

  it("满容量时重复编辑已有文件不会误淘汰另一个文件", () => {
    const acc = new EditAccumulator({ maxFiles: 2 });
    acc.note("edit", A_TS, "");
    acc.note("edit", B_TS, "");
    acc.note("edit", A_TS, "");
    acc.note("edit", C_TS, "");
    assert.equal(acc.droppedCount(""), 1, "只淘汰一次，且淘汰的是 A 的旧位次");
    assert.deepEqual(acc.drain(""), [A_TS, C_TS]);
  });

  it("非法容量一律回落到默认值（不淘汰）", () => {
    for (const bad of [Number.NaN, 0, -1, 1.5]) {
      const acc = new EditAccumulator({ maxFiles: bad });
      acc.note("edit", A_TS, "");
      acc.note("edit", B_TS, "");
      acc.note("edit", C_TS, "");
      assert.equal(acc.droppedCount(""), 0, String(bad));
      assert.deepEqual(acc.drain(""), [A_TS, B_TS, C_TS], String(bad));
    }
  });
});

describe("resolveAgainstCwd", () => {
  it("空白路径交回 undefined", () => {
    assert.equal(resolveAgainstCwd("   ", REPO), undefined);
    assert.equal(resolveAgainstCwd("", REPO), undefined);
  });

  it("绝对路径只归一化，不拼接 cwd", () => {
    // Windows 上没有驱动器的 `/other/x.ts` 是根相对路径（见下一条用例），不能当绝对路径；
    // 这里按平台给一个真正带根的路径，三系统都能验证“绝对路径不拼 cwd”。
    const absolute = path.sep === "\\" ? String.raw`C:\other\x.ts` : "/other//x.ts";
    assert.equal(resolveAgainstCwd(absolute, REPO), path.normalize(absolute));
    assert.equal(
      resolveAgainstCwd("/other//x.ts", REPO, path.posix),
      "/other/x.ts",
      "显式注入 POSIX 路径实现时要走非 Windows 分隔符分支",
    );
  });

  it("相对路径按会话 cwd 解析", () => {
    assert.equal(resolveAgainstCwd("src/a.ts", REPO), path.resolve(REPO, "src/a.ts"));
    assert.equal(resolveAgainstCwd("./x/../y.ts", REPO), path.resolve(REPO, "y.ts"));
  });

  it("cwd 缺席、为空或不是绝对路径时拒绝解析（不落回进程 cwd）", () => {
    assert.equal(resolveAgainstCwd("src/a.ts", undefined), undefined);
    assert.equal(resolveAgainstCwd("src/a.ts", ""), undefined);
    assert.equal(resolveAgainstCwd("src/a.ts", "relative/base"), undefined);
  });
});

describe("editSourceOf", () => {
  it("记录在位时交回 calls 与同一份证据的排他上界（不另读 session.seq）", () => {
    const calls = [callOf(1, "edit", A_TS), callOf(2, "write", B_TS)];
    const settled: readonly ResultLedgerRow[] = [
      { callId: "c1", isError: false, seq: 1 },
      { callId: "c2", isError: false, seq: 2 },
    ];
    const reader: LedgerReader = () => ledgerOf(calls, 3, settled);
    const source = editSourceOf(sessionOf(7, REPO), reader);
    assert.equal(source.calls.length, 2);
    assert.equal(source.calls[0]?.name, "edit");
    assert.equal(source.calls[1]?.name, "write");
    assert.equal(source.results.length, 2);
    assert.equal(source.length, 3, "投影只折到 3；游标不能越过未覆盖的事件");
  });

  it("记录读不出且会话没有事件快照时按不可得处理（游标不前进）", () => {
    assert.deepEqual(editSourceOf(sessionOf(7, REPO), noLedger), {
      calls: [],
      results: [],
      length: 0,
    });
    assert.deepEqual(editSourceOf(sessionOf(7, REPO), undefined), {
      calls: [],
      results: [],
      length: 0,
    });
  });

  it("记录读取抛错时交回空表并出声，游标不前进", () => {
    const warnings: string[] = [];
    const log = {
      info: (): void => undefined,
      warn: (message: string): void => {
        warnings.push(message);
      },
      error: (): void => undefined,
    };
    assert.deepEqual(
      editSourceOf(
        sessionOf(7, REPO),
        (() => {
          throw new Error("ledger boom");
        }) satisfies LedgerReader,
        log,
      ),
      {
        calls: [],
        results: [],
        length: 0,
      },
    );
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /edit source unavailable; the cursor stays put/u);
    assert.match(warnings[0] ?? "", /ledger boom/u);
  });
});

describe("editsSince", () => {
  const calls = [callOf(1, "edit", A_TS), callOf(2, "read", B_TS), callOf(3, "write", C_TS)];

  it("游标之前的调用不重看，非编辑工具即使有路径也不收", () => {
    const scan = editsSince(sourceOf(calls), 2);
    assert.deepEqual(scan.files, [path.resolve(REPO, C_TS)]);
    assert.equal(scan.next, 3);
  });

  it("游标为 0 时收全部编辑类调用", () => {
    const scan = editsSince(sourceOf(calls), 0);
    assert.deepEqual(scan.files, [path.resolve(REPO, A_TS), path.resolve(REPO, C_TS)]);
  });

  it("mcp 多键目标进入取材面，只读 view 不算编辑", () => {
    const mixed = [
      {
        ...callOf(1, "mcp__filesystem__move_file", A_TS),
        arguments: { source: A_TS, destination: B_TS },
      },
      { ...callOf(2, "mcp__filesystem__delete_file", C_TS), arguments: { path: C_TS } },
      {
        ...callOf(3, "str_replace_editor", A_TS),
        arguments: { command: "view", path: A_TS },
      },
    ];
    const scan = editsSince(sourceOf(mixed), 0);
    assert.deepEqual(scan.files, [
      path.resolve(REPO, A_TS),
      path.resolve(REPO, B_TS),
      path.resolve(REPO, C_TS),
    ]);
  });

  it("失败的编辑结算不收（被拒/报错的编辑没有落盘）", () => {
    const results: readonly ResultLedgerRow[] = [
      { callId: "c1", isError: false, seq: 101 },
      { callId: "c3", isError: true, seq: 103 },
    ];
    const scan = editsSince(sourceOf(calls, 3, results), 0);
    assert.deepEqual(scan.files, [path.resolve(REPO, A_TS)]);
  });

  it("没有结算的编辑不收（回合结束时仍未完成）", () => {
    const results: readonly ResultLedgerRow[] = [{ callId: "c1", isError: false, seq: 101 }];
    const scan = editsSince(sourceOf(calls, 3, results), 0);
    assert.deepEqual(scan.files, [path.resolve(REPO, A_TS)]);
  });

  it("缺少 callId 的调用无法与结算配对，不收", () => {
    const noId: ToolCallRecord = {
      name: "edit",
      callId: undefined,
      arguments: { file_path: A_TS },
      badArguments: false,
      seq: 0,
    };
    const scan = editsSince(sourceOf([noId], 1, [{ callId: "c0", isError: false, seq: 1 }]), 0);
    assert.deepEqual(scan.files, []);
  });

  it("`apply_patch` 的多目标全部展开（move 的源与目的都在内）", () => {
    const patch = [
      "*** Begin Patch",
      `*** Add File: ${A_TS}`,
      "+a",
      `*** Update File: ${B_TS}`,
      `*** Move to: ${C_TS}`,
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");
    const patched: LedgerCallRecord = {
      name: "apply_patch",
      callId: "patch-1",
      arguments: { input: patch },
      badArguments: false,
      seq: 0,
      cwd: REPO,
    };
    const scan = editsSince(sourceOf([patched]), 0);
    assert.deepEqual(scan.files, [
      path.resolve(REPO, A_TS),
      path.resolve(REPO, B_TS),
      path.resolve(REPO, C_TS),
    ]);
  });

  it("记录明显长于调用数时游标跟长度走；已越过长度的游标不回退", () => {
    assert.equal(editsSince(sourceOf(calls, 9), 2).next, 9);
    assert.equal(editsSince(sourceOf(calls, 3), 9).next, 9);
  });

  it("解析不出路径的编辑调用直接丢弃", () => {
    const scan = editsSince(sourceOf([callOf(1, "edit", "   "), callOf(2, "edit", "")]), 0);
    assert.deepEqual(scan.files, []);
    assert.equal(scan.next, 2);
  });

  it("cwd 缺席时相对路径被跳过并计数（不落回进程 cwd）", () => {
    const call = callOf(1, "edit", A_TS);
    const scan = editsSince(
      sourceOf([
        {
          name: call.name,
          callId: call.callId,
          arguments: call.arguments,
          badArguments: call.badArguments,
          seq: call.seq,
        },
      ]),
      0,
    );
    assert.deepEqual(scan.files, []);
    assert.equal(scan.skippedWithoutCwd, 1);
  });

  it("同一批次里每个调用按自己发生时的 cwd 解析（换目录后不拿回合末目录重解）", () => {
    const scan = editsSince(
      sourceOf([callOf(1, "edit", A_TS, "/repo/one"), callOf(3, "edit", A_TS, "/repo/two")]),
      0,
    );
    assert.deepEqual(scan.files, [
      path.resolve("/repo/one", A_TS),
      path.resolve("/repo/two", A_TS),
    ]);
  });

  it("取消码 `ABORTED` 算已派发（写入可能已落盘）；ABORTED_BEFORE_DISPATCH 与其他错误不算", () => {
    const aborted = editsSince(
      sourceOf([callOf(1, "edit", A_TS)], 2, [
        { callId: "c1", isError: true, seq: 1, errorCode: "ABORTED" },
      ]),
      0,
    );
    assert.deepEqual(aborted.files, [path.resolve(REPO, A_TS)]);
    const beforeDispatch = editsSince(
      sourceOf([callOf(1, "edit", A_TS)], 2, [
        { callId: "c1", isError: true, seq: 1, errorCode: "ABORTED_BEFORE_DISPATCH" },
      ]),
      0,
    );
    assert.deepEqual(beforeDispatch.files, []);
    const denied = editsSince(
      sourceOf([callOf(1, "edit", A_TS)], 2, [
        { callId: "c1", isError: true, seq: 1, errorCode: "DENIED" },
      ]),
      0,
    );
    assert.deepEqual(denied.files, []);
  });

  it("非本地工具环境的编辑不交给本地门禁，并计数告警", () => {
    const scan = editsSince(sourceOf([{ ...callOf(1, "edit", A_TS), environmentId: "" }]), 0);
    assert.deepEqual(scan.files, []);
    assert.equal(scan.skippedRemote, 1);
  });

  it("首尾空格是文件名的一部分，不能被 trim 改写", () => {
    assert.equal(resolveAgainstCwd("a.ts ", REPO), path.resolve(REPO, "a.ts "));
    assert.equal(resolveAgainstCwd(" a.ts", REPO), path.resolve(REPO, " a.ts"));
  });

  it("驱动器相对路径 C:x.ts 在 Windows 上没有可信基准，拒绝解析", () => {
    const repo = String.raw`D:\repo`;
    assert.equal(resolveAgainstCwd("C:x.ts", repo, path.win32), undefined);
    assert.equal(resolveAgainstCwd("C:/x.ts", repo, path.win32), path.win32.normalize("C:/x.ts"));
    // POSIX 上 `C:x.ts` 只是带冒号的普通文件名；显式注入 path.posix，别让这条断言在 Windows 上
    // 跟着原生 path.win32 变成“驱动器相对路径”。
    assert.equal(
      resolveAgainstCwd("C:x.ts", "/repo", path.posix),
      path.posix.resolve("/repo", "C:x.ts"),
    );
  });

  it("没有驱动器的根相对路径（单斜杠开头）在 Windows 上同样拒绝（不落当前盘 cwd）", () => {
    const repo = String.raw`D:\repo`;
    assert.equal(resolveAgainstCwd(String.raw`\x.ts`, repo, path.win32), undefined);
    assert.equal(resolveAgainstCwd("/x.ts", repo, path.win32), undefined);
    assert.equal(
      resolveAgainstCwd(String.raw`\\server\share\x.ts`, repo, path.win32),
      path.win32.normalize(String.raw`\\server\share\x.ts`),
    );
  });
});

describe("noteEditsSince", () => {
  it("把增量并入累加器并交回下一次游标", () => {
    const acc = new EditAccumulator();
    const source: EditSource = sourceOf([
      callOf(1, "edit", A_TS),
      callOf(2, "read", B_TS),
      callOf(3, "edit", C_TS),
    ]);
    assert.equal(noteEditsSince(acc, source, 0, "").next, 3);
    assert.deepEqual(acc.drain(""), [path.resolve(REPO, A_TS), path.resolve(REPO, C_TS)]);
  });

  it("带会话键时只写该会话的取材槽", () => {
    const acc = new EditAccumulator();
    const source: EditSource = sourceOf([callOf(1, "edit", A_TS)]);
    assert.equal(noteEditsSince(acc, source, 0, "s-1").next, 1);
    assert.deepEqual(acc.drain("s-2"), []);
    assert.deepEqual(acc.drain("s-1"), [path.resolve(REPO, A_TS)]);
  });

  it("空增量不写累加器，游标仍按长度前进", () => {
    const acc = new EditAccumulator();
    assert.equal(noteEditsSince(acc, sourceOf([], 5), 0, "").next, 5);
    assert.deepEqual(acc.drain(""), []);
  });
});
