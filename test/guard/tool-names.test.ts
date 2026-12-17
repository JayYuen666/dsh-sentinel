// test/guard/tool-names.test.ts —— 编辑/补丁/读取三类工具名的唯一判据。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  isApplyPatchToolName,
  isEditToolName,
  isMcpCreatableToolName,
  isReadLikeToolName,
} from "../../lib/guard/tool-names.ts";

describe("isEditToolName", () => {
  it("内置四个写工具为真，其余为假", () => {
    for (const name of ["edit", "write", "str_replace_editor", "apply_patch"]) {
      assert.equal(isEditToolName(name), true, name);
    }
    assert.equal(isEditToolName("read"), false);
    assert.equal(isEditToolName(undefined), false);
  });

  it("mcp 末段在白名单内为真，不在为假", () => {
    assert.equal(isEditToolName("mcp__fs__write_file"), true);
    assert.equal(isEditToolName("mcp__fs__apply_diff"), true);
    assert.equal(isEditToolName("mcp__fs__read_file"), false);
  });

  it("mcp 末段大小写不敏感：外部服务器常给 PascalCase 或全大写", () => {
    assert.equal(isEditToolName("mcp__fs__Write_File"), true);
    assert.equal(isEditToolName("mcp__fs__APPLY_DIFF"), true);
    assert.equal(isEditToolName("mcp__fs__Move_File"), true);
  });

  it("移动、复制、删除与建目录同属写类", () => {
    for (const suffix of [
      "move_file",
      "copy_file",
      "delete_file",
      "remove_file",
      "rename_file",
      "create_directory",
      "overwrite_file",
    ]) {
      assert.equal(isEditToolName(`mcp__fs__${suffix}`), true, suffix);
    }
  });
});

describe("isMcpCreatableToolName", () => {
  it("名字缺席或不是建类末段时为假", () => {
    assert.equal(isMcpCreatableToolName(undefined), false);
    assert.equal(isMcpCreatableToolName("mcp__fs__write_file"), true);
    assert.equal(isMcpCreatableToolName("mcp__fs__move_file"), false, "移动不保证目标尚不存在");
  });
});

describe("isApplyPatchToolName", () => {
  it("内置与 MCP 同名工具都认；名字缺席时为假", () => {
    assert.equal(isApplyPatchToolName("apply_patch"), true);
    assert.equal(isApplyPatchToolName("mcp__fs__apply_patch"), true);
    assert.equal(isApplyPatchToolName("mcp__fs__patch_file"), false);
    assert.equal(isApplyPatchToolName(undefined), false);
  });
});

describe("isReadLikeToolName", () => {
  it("内置读类、view 形态与 MCP 读末段为真", () => {
    assert.equal(isReadLikeToolName("read"), true);
    assert.equal(isReadLikeToolName("read_image"), true);
    assert.equal(isReadLikeToolName("str_replace_editor", "view"), true);
    assert.equal(isReadLikeToolName("str_replace_editor", "VIEW"), true);
    assert.equal(isReadLikeToolName("str_replace_editor", "create"), false);
    assert.equal(isReadLikeToolName("mcp__fs__read_text_file"), true);
  });

  it("mcp 末段不在读白名单时为假；名字缺席也为假", () => {
    assert.equal(isReadLikeToolName("mcp__fs__write_file"), false);
    assert.equal(isReadLikeToolName(undefined), false);
  });
});
