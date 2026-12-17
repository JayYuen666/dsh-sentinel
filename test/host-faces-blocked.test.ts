// test/host-faces-blocked.test.ts —— realpath 因权限或循环被拒时整条解析放弃，
// 不能退到祖先目录拿别的路径冒充目标的真实形态。

import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";

import { realpathOf } from "../lib/core/host-faces.ts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const denied: unknown = "denied";
  const fakeRealpathSync = (target: string): string => {
    if (target.includes("string-error")) {
      throw denied;
    }
    const error = new Error("permission denied");
    (error as NodeJS.ErrnoException).code = "EACCES";
    throw error;
  };
  return {
    ...actual,
    realpathSync: Object.assign(fakeRealpathSync, { native: fakeRealpathSync }),
  };
});

describe("realpathOf：权限拒绝不是缺席", () => {
  it("解析被拒时交回 undefined，不逐级退到祖先目录", () => {
    assert.equal(realpathOf("/secret/project/file.ts", undefined), undefined);
  });

  it("抛出的不是对象时同样按不可读整条放弃", () => {
    assert.equal(realpathOf("/secret/string-error/file.ts", undefined), undefined);
  });
});
