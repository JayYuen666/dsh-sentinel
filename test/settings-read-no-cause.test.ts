// test/settings-read-no-cause.test.ts —— 设置接口缺席时的回落告警（无 cause 那一支）。
//
// 一次性告警在同一进程里只响第一次，带 cause 与不带 cause 是两条分支；放进独立文件
// 让两边各自拿到一份模块实例。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { settingsOf } from "../lib/settings-read.ts";
import { BUILTIN_BASE } from "../lib/settings-schema.ts";

/** get 面本身在、但读回 undefined：告警走「没有 cause」那一支。 */
const ABSENT_RESULT: string | undefined = undefined;

describe("settingsOf：接口缺席", () => {
  it("读不到设置条目时回落内置底座", () => {
    assert.equal(
      settingsOf(() => ABSENT_RESULT),
      BUILTIN_BASE,
    );
  });
});
