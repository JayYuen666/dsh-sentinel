import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { SENTINEL_SKILL_CONTENT, sentinelSkill } from "../../lib/core/skill.ts";

describe("dsh-sentinel 运行时技能", () => {
  it("声明名称、来源与按需加载说明", () => {
    const skill = sentinelSkill();
    assert.equal(skill.name, "dsh-sentinel");
    assert.equal(skill.source, "runtime");
    assert.equal(skill.provider, "dsh-sentinel");
    assert.ok(skill.description.length > 0);
    assert.ok(skill.whenToUse.includes("sentinel_preview"));
    assert.equal(skill.content, SENTINEL_SKILL_CONTENT);
    assert.ok(skill.content.includes("sentinel_status"));
    assert.ok(skill.content.includes("sentinel_preview"));
    assert.ok(skill.content.includes("/lessons-digest"));
  });
});
