// test/host-faces-realpath.test.ts —— 真实路径连文件系统根都探不到时，整条解析放弃而不是
// 拿根目录冒充结果。这一支只在根本身不可读时走到，用 node:fs 的定向替换造出该状态。

import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";

import { realpathOf } from "../lib/core/host-faces.ts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const fakeRealpathSync = (target: string): string => {
    if (path.parse(target).root === target) {
      const error = new Error("root is gone");
      (error as NodeJS.ErrnoException).code = "ENOENT";
      throw error;
    }
    return actual.realpathSync(target);
  };
  return {
    ...actual,
    realpathSync: Object.assign(fakeRealpathSync, { native: fakeRealpathSync }),
  };
});

describe("realpathOf：根目录本身解析不出来", () => {
  it("退到根仍探不到时交回 undefined", () => {
    assert.equal(realpathOf("/definitely-not-here/leaf", undefined), undefined);
  });
});
