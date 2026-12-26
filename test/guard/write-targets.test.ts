// lib/write-targets 的单元用例：apply_patch 的逐操作目标、move 目的路径与预算上限。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import {
  APPLY_PATCH_TARGET_LIMIT,
  dedupeWriteTargets,
  riskFactsOf,
  tierOf,
  writeTargetsOf,
} from "../../lib/guard/write-targets.ts";

const PATCH_BEGIN = "*** Begin Patch";
const PATCH_END = "*** End Patch";

describe("writeTargetsOf", () => {
  it("普通编辑器仍走单目标，edit/write 的 creatable 按工具名给", () => {
    assert.deepEqual(writeTargetsOf("edit", { file_path: "a.ts" }), {
      targets: [{ path: "a.ts", creatable: false }],
      overflow: false,
    });
    assert.deepEqual(writeTargetsOf("write", { file_path: "b.ts" }), {
      targets: [{ path: "b.ts", creatable: true }],
      overflow: false,
    });
  });

  it("mcp move_file / copy_file 按 source + destination 交出两个写目标", () => {
    assert.deepEqual(
      writeTargetsOf("mcp__filesystem__move_file", {
        source: "/w/a.ts",
        destination: "/w/b.ts",
      }),
      {
        targets: [
          { path: "/w/a.ts", creatable: false },
          { path: "/w/b.ts", creatable: false },
        ],
        overflow: false,
      },
    );
    assert.deepEqual(
      writeTargetsOf("mcp__filesystem__copy_file", {
        source: "/w/a.ts",
        destination: "/w/b.ts",
      }).targets.map((target) => target.path),
      ["/w/a.ts", "/w/b.ts"],
    );
  });

  it("apply_patch 把 move 的源与目的都算成目标（目的可创建）", () => {
    const patch = [
      PATCH_BEGIN,
      "*** Update File: b.ts",
      "*** Move to: c.ts",
      "@@",
      "-old",
      "+new",
      "*** Delete File: d.ts",
      PATCH_END,
    ].join("\n");
    assert.deepEqual(writeTargetsOf("apply_patch", { input: patch }), {
      targets: [
        { path: "b.ts", creatable: false },
        { path: "c.ts", creatable: true },
        { path: "d.ts", creatable: false },
      ],
      overflow: false,
    });
  });

  it("dedupe 直接丢弃空路径", () => {
    assert.deepEqual(
      dedupeWriteTargets([
        { path: "", creatable: true },
        { path: "a.ts", creatable: true },
      ]),
      [{ path: "a.ts", creatable: true }],
    );
  });

  it("空路径被丢弃；同一路径重复出现时按最保守的 creatable 统一处理", () => {
    const empty = writeTargetsOf("apply_patch", {
      input: "*** Begin Patch\n*** Add File: \n+x\n*** End Patch",
    });
    assert.deepEqual(empty.targets, [], "空路径不进目标表");

    const addThenUpdate = [
      PATCH_BEGIN,
      "*** Add File: dup.ts",
      "+x",
      "*** Update File: dup.ts",
      "@@",
      "-x",
      "+y",
      PATCH_END,
    ].join("\n");
    assert.deepEqual(writeTargetsOf("apply_patch", { input: addThenUpdate }).targets, [
      { path: "dup.ts", creatable: true },
    ]);

    const updateThenAdd = [
      PATCH_BEGIN,
      "*** Update File: dup2.ts",
      "@@",
      "-x",
      "+y",
      "*** Add File: dup2.ts",
      "+x",
      PATCH_END,
    ].join("\n");
    assert.deepEqual(writeTargetsOf("apply_patch", { input: updateThenAdd }).targets, [
      { path: "dup2.ts", creatable: true },
    ]);
  });

  it("mcp 写工具按后缀识别为可创建，显式覆盖优先", () => {
    for (const name of [
      "mcp__files__write_file",
      "mcp__files__create_file",
      "mcp__files__write_text_file",
    ]) {
      assert.equal(riskFactsOf(name, {}, "a.ts").creatable, true, name);
    }
    assert.equal(riskFactsOf("mcp__files__read_file", {}, "a.ts").creatable, false);
    assert.equal(riskFactsOf("str_replace_editor", { command: "create" }, "a.ts").creatable, true);
    assert.equal(
      riskFactsOf("str_replace_editor", { command: "str_replace" }, "a.ts").creatable,
      false,
    );
    assert.equal(riskFactsOf("mcp__files__write_file", {}, "a.ts", false).creatable, false);
  });

  it("缺 file_path 的写调用没有目标（交回空表）", () => {
    assert.deepEqual(writeTargetsOf("write", {}), { targets: [], overflow: false });
  });

  it("edit 的规模按旧新串总长计，任一侧不是字符串就留空", () => {
    assert.equal(
      riskFactsOf("edit", { old_string: "abc", new_string: "de" }, "src/a.ts").contentChars,
      5,
    );
    assert.equal(riskFactsOf("edit", { old_string: "abc" }, "a.ts").contentChars, undefined);
    assert.equal(riskFactsOf("edit", { new_string: "abc" }, "a.ts").contentChars, undefined);
    assert.equal(
      riskFactsOf("edit", { old_string: 42, new_string: "x" }, "a.ts").contentChars,
      undefined,
    );
    assert.equal(
      riskFactsOf("edit", { old_string: "x", new_string: 7 }, "a.ts").contentChars,
      undefined,
    );
    assert.equal(riskFactsOf("write", { content: "abc" }, "a.ts").contentChars, undefined);
  });

  it("触及导出/签名关键字时标出，高风险路径按整段路径判", () => {
    assert.equal(
      riskFactsOf("edit", { old_string: "x", new_string: "export function f() {}" }, "a.ts")
        .sigChanged,
      true,
    );
    assert.equal(
      riskFactsOf("edit", { old_string: "x", new_string: "y" }, "a.ts").sigChanged,
      false,
    );
    assert.equal(riskFactsOf("write", {}, "src/a.ts").riskyPath, false);
    assert.equal(riskFactsOf("write", {}, ".github/workflows/ci.yml").riskyPath, true);
    assert.equal(riskFactsOf("write", {}, "package.json").riskyPath, true);
    assert.equal(riskFactsOf("write", {}, "config/tsconfig.build.json").riskyPath, true);
  });

  it("档位阈值固定为 200/2000，不读设置", () => {
    const base = { creatable: false, riskyPath: false, sigChanged: false } as const;
    assert.equal(tierOf({ ...base, contentChars: 199 }), "low");
    assert.equal(tierOf({ ...base, contentChars: 200 }), "low", "200 是 low 的上沿（含）");
    assert.equal(tierOf({ ...base, contentChars: 201 }), "mid");
    assert.equal(tierOf({ ...base, contentChars: 2001 }), "high");
  });

  it("缺信息与高风险面一律升档", () => {
    const base = { creatable: false, riskyPath: false, sigChanged: false } as const;
    assert.equal(tierOf({ ...base, contentChars: undefined }), "high", "取不到字符数按无法核对");
    assert.equal(tierOf({ ...base, contentChars: 10, sigChanged: true }), "high");
    assert.equal(tierOf({ ...base, contentChars: 10, riskyPath: true }), "high");
    assert.equal(tierOf({ ...base, contentChars: 10, creatable: true }), "high");
  });

  it("超过目标上限时标 overflow，交回调用方 fail-closed", () => {
    const lines = [PATCH_BEGIN];
    for (let at = 0; at <= APPLY_PATCH_TARGET_LIMIT; at += 1) {
      lines.push(`*** Add File: f${String(at)}.ts`, "+x");
    }
    lines.push(PATCH_END);
    const scan = writeTargetsOf("apply_patch", { input: lines.join("\n") });
    assert.equal(scan.targets.length, APPLY_PATCH_TARGET_LIMIT + 1);
    assert.equal(scan.overflow, true);
  });
});
