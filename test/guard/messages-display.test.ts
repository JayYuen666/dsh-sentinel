// test/guard/messages-display.test.ts —— 规则键在**全部语言**下的文案交回（审批事件的 displayReason 形状）。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { MESSAGES, renderFix } from "../../lib/guard/messages.ts";

describe("renderFix", () => {
  it("按角色取模板并把用词列表填进占位符", () => {
    const bypass = renderFix({ role: "bypassFlag", offending: ["--no-verify"] }, MESSAGES.zh);
    assert.ok(bypass.includes("--no-verify"), bypass);
    assert.ok(bypass.includes(MESSAGES.zh.fixBypassFlag.split("{values}")[0] ?? ""), bypass);

    const disaster = renderFix({ role: "disasterTarget", offending: ["/", "~"] }, MESSAGES.en);
    assert.ok(disaster.includes("/, ~"), disaster);
  });
});
