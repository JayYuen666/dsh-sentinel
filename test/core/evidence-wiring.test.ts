// test/core/evidence-wiring.test.ts —— 取证链宿主侧装配的取值与定档。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { extraTestDirsOf, factEvidenceOf, refPolicyOf } from "../../lib/core/evidence-wiring.ts";
import type { EvidenceReadings } from "../../lib/core/evidence-wiring.ts";
import { toolsByCriterion } from "../../lib/guard/ref-search-policy.ts";
import { BUILTIN_BASE } from "../../lib/settings-schema.ts";
import { MESSAGES } from "../../lib/guard/messages.ts";

const READINGS: EvidenceReadings = {
  cfg: BUILTIN_BASE,
  messages: MESSAGES.zh,
  cwd: undefined,
  ledger: undefined,
  present: () => true,
  zvecIndexed: false,
};

describe("extraTestDirsOf：没有设置入口的追加层", () => {
  it("恒为空数组", () => {
    assert.deepEqual(extraTestDirsOf(), []);
  });
});

describe("refPolicyOf：stock 工具免探，zg_search 按在位入列并携带索引状态", () => {
  it("缺席探测只摘掉非 stock 名字，stock 两位始终在 pattern 名单", () => {
    const policy = refPolicyOf(() => false, false);
    assert.deepEqual(toolsByCriterion(policy)["pattern"], ["grep", "glob"]);
    assert.deepEqual(toolsByCriterion(policy)["strict-relative"], []);
    assert.equal(policy.criteria.get("grep"), "pattern");
  });

  it("zg_search 在位且当前目录有索引时走严格相对路径规则并标记索引已建", () => {
    const policy = refPolicyOf((name) => name === "zg_search", true);
    assert.deepEqual(toolsByCriterion(policy)["pattern"], ["grep", "glob"]);
    assert.deepEqual(toolsByCriterion(policy)["strict-relative"], ["zg_search"]);
    assert.equal(policy.criteria.get("zg_search"), "strict-relative");
    assert.equal(policy.zvecIndexed, true);
  });

  it("zg_search 在位但当前目录没有索引时仍入列，只把索引状态标为未建", () => {
    const policy = refPolicyOf((name) => name === "zg_search", false);
    assert.deepEqual(toolsByCriterion(policy)["pattern"], ["grep", "glob"]);
    assert.deepEqual(toolsByCriterion(policy)["strict-relative"], ["zg_search"]);
    assert.equal(policy.zvecIndexed, false);
  });

  it("当前目录有索引但 zg_search 未安装时不入列", () => {
    const policy = refPolicyOf(() => false, true);
    assert.deepEqual(toolsByCriterion(policy)["pattern"], ["grep", "glob"]);
    assert.deepEqual(toolsByCriterion(policy)["strict-relative"], []);
    assert.equal(policy.criteria.has("zg_search"), false);
  });
});

describe("factEvidenceOf：先取风险事实再定档", () => {
  it("小改动按 low 定档", () => {
    const result = factEvidenceOf(READINGS, {
      name: "edit",
      args: { old_string: "a", new_string: "b" },
      target: "a.ts",
      session: undefined,
    });
    assert.equal(result.tier, "low");
    assert.equal(Array.isArray(result.input.gaps), true);
  });

  it("预检的档位覆盖优先于实时计算", () => {
    const result = factEvidenceOf(READINGS, {
      name: "write",
      args: { content: "x" },
      target: "新建.ts",
      session: undefined,
      tierOverride: "mid",
    });
    assert.equal(result.tier, "mid");
  });
});
