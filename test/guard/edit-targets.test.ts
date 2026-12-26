// test/guard/edit-targets.test.ts —— 一次调用的目标路径与「是否纯读取」的两条键形判据。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  carriesWritePayload,
  declaredTargets,
  isReadOnlyToolCall,
  readToolTargetsOf,
} from "../../lib/guard/edit-targets.ts";

describe("isWriteValue 的取值形态", () => {
  it("字符串是写内容，空串也算（清空文件仍是写）", () => {
    assert.equal(carriesWritePayload({ content: "" }), true);
    assert.equal(carriesWritePayload({ content: "x" }), true);
  });

  it("数组按长度判：空数组不算写，非空算", () => {
    assert.equal(carriesWritePayload({ edits: [] }), false);
    assert.equal(carriesWritePayload({ edits: [{ old: "a", new: "b" }] }), true);
  });

  it("对象按键数判：空对象不算写，有键算", () => {
    assert.equal(carriesWritePayload({ content: {} }), false);
    assert.equal(carriesWritePayload({ content: { text: "x" } }), true);
  });

  it("数字只在插入行号键上算写，其余数字形态不算", () => {
    assert.equal(carriesWritePayload({ insert_line: 3 }), true);
    assert.equal(carriesWritePayload({ content: 42 }), false);
  });

  it("后缀形态的键名同样进判据（`*_content` / `*_text`）", () => {
    assert.equal(carriesWritePayload({ new_content: "x" }), true);
    assert.equal(carriesWritePayload({ raw_text: "x" }), true);
  });
});

describe("isReadOnlyToolCall", () => {
  it("没有动作字段即纯读（原生 read），带写载荷则不是", () => {
    assert.equal(isReadOnlyToolCall({ file_path: "a.ts" }), true);
    assert.equal(isReadOnlyToolCall({ file_path: "a.ts", content: "x" }), false);
  });

  it("动作字段全是只读动词才算纯读；混进写动词即假", () => {
    assert.equal(isReadOnlyToolCall({ command: "view", path: "a.ts" }), true);
    assert.equal(isReadOnlyToolCall({ command: "view", action: "create" }), false);
  });
});

describe("declaredTargets", () => {
  it("显式只读声明时不交目标（编辑目标门跳过写闸）", () => {
    assert.deepEqual(declaredTargets({ command: "view", path: "a.ts" }), []);
  });

  it("没有只读声明时交出全部标量目标与数组目标，去重保序", () => {
    const targets = declaredTargets({
      file_path: "a.ts",
      paths: ["b.ts", { path: "c.ts" }, "a.ts"],
    });
    assert.deepEqual(targets, ["a.ts", "b.ts", "c.ts"]);
  });

  it("mcp move_file / copy_file 的 source 与 destination 都进目标清单", () => {
    assert.deepEqual(declaredTargets({ source: "/w/a.ts", destination: "/w/b.ts" }), [
      "/w/a.ts",
      "/w/b.ts",
    ]);
  });

  it("目标数组键写成标量时仍算一个目标", () => {
    assert.deepEqual(declaredTargets({ paths: "a.ts" }), ["a.ts"]);
  });

  it("apply_patch 的补丁目标也进清单（Update 与 Move to 都算）", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.ts",
      "*** Move to: b.ts",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");
    assert.deepEqual(declaredTargets({ input: patch }), ["a.ts", "b.ts"]);
  });

  it("参数缺席时回空表", () => {
    assert.deepEqual(declaredTargets(undefined), []);
    assert.deepEqual(declaredTargets(null), []);
  });
});

describe("readToolTargetsOf", () => {
  it("读类工具交目标，写类工具即使带目标也不交", () => {
    assert.deepEqual(readToolTargetsOf("read", { file_path: "a.ts" }), ["a.ts"]);
    assert.deepEqual(readToolTargetsOf("str_replace_editor", { command: "view", path: "a.ts" }), [
      "a.ts",
    ]);
    assert.deepEqual(readToolTargetsOf("write", { file_path: "a.ts" }), []);
  });
});
