// test/guard/disaster-target-home.test.ts —— 宿主家目录不是绝对路径时，家目录写法一律交回不可判。

import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { disasterTargetPathOf } from "../../lib/guard/disaster-target.ts";

vi.mock("node:os", () => ({
  default: {
    homedir: (): string => "relative-home",
  },
}));

describe("disasterTargetPathOf：家目录不可用", () => {
  it("相对家目录下 `~` 与 `~/x` 都不落到任何绝对路径", () => {
    assert.equal(disasterTargetPathOf("~", undefined), undefined);
    assert.equal(disasterTargetPathOf("~/x", undefined), undefined);
  });
});
