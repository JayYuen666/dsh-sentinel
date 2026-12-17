// test/client/page-ops.test.ts —— 分区白名单是行为保证：一页只提交自己那几个键。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { pageKeys } from "../../src/pages/shared.ts";
import { GUARD_BINDINGS } from "../../src/pages/guard.ts";
import { GATE_BINDINGS } from "../../src/pages/gate.ts";
import { RESCUE_BINDINGS } from "../../src/pages/rescue.ts";
import { LESSONS_BINDINGS } from "../../src/pages/lessons.ts";
import { BUILTIN_BASE } from "../../lib/settings-schema.ts";

/** 五页各自负责的键（顺序即渲染顺序）。 */
const PAGES = [
  { id: "guard", bindings: GUARD_BINDINGS },
  { id: "gate", bindings: GATE_BINDINGS },
  { id: "rescue", bindings: RESCUE_BINDINGS },
  { id: "lessons", bindings: LESSONS_BINDINGS },
] as const;

/** 只读展示的部署值：它们有边界、有文案，但不进任何一页的写白名单。 */
const DEPLOYMENT_ONLY = [
  "maxRootDepth",
  "gateStdoutMaxBytes",
  "digestTimeoutMs",
  "decayIntervalMs",
  "maxInjectedRules",
] as const;

describe("分区白名单", () => {
  it("一页只提交自己白名单里的键：别的页改过的键不跟着走", () => {
    const value = { gateMaxInjectsPerTurn: 2, rescueMaxResumes: 3 };
    const touched = { gateMaxInjectsPerTurn: 5, rescueMaxResumes: 7 };
    assert.deepEqual(pageKeys(touched, value, ["gateMaxInjectsPerTurn"]), [
      "gateMaxInjectsPerTurn",
    ]);
  });

  it("本页的其它脏键照样提交（不是只交第一个）", () => {
    const value = { gateBudgetMs: 300_000, gateSecurityAudit: false };
    const touched = { gateBudgetMs: 120_000, gateSecurityAudit: true };
    assert.deepEqual(pageKeys(touched, value, ["gateBudgetMs", "gateSecurityAudit"]), [
      "gateBudgetMs",
      "gateSecurityAudit",
    ]);
  });

  it("改回原值的键不算脏（不提交等于不改）", () => {
    const value = { gateBudgetMs: 300_000 };
    const touched = { gateBudgetMs: 300_000 };
    assert.deepEqual(pageKeys(touched, value, ["gateBudgetMs"]), []);
  });

  it("清空一格是脏（touched 里显式 undefined 表示要 unset）", () => {
    const value = { gateBudgetMs: 300_000 };
    const touched = { gateBudgetMs: undefined };
    assert.deepEqual(pageKeys(touched, value, ["gateBudgetMs"]), ["gateBudgetMs"]);
  });

  it("五页白名单合起来覆盖 40 键，且没有任何键落在两页上", () => {
    const seen = new Map<string, string>();
    for (const page of PAGES) {
      for (const binding of page.bindings) {
        assert.ok(
          !seen.has(binding.field),
          `${binding.field} 同时出现在 ${seen.get(binding.field)} 与 ${page.id}`,
        );
        seen.set(binding.field, page.id);
      }
    }
    for (const field of DEPLOYMENT_ONLY) {
      assert.ok(!seen.has(field), `${field} 是只读部署值，不该进写白名单`);
      seen.set(field, "deployment");
    }
    assert.deepEqual([...seen.keys()].toSorted(), Object.keys(BUILTIN_BASE).toSorted());
  });

  it("每页字段都带 `field` 位（schema 覆盖门禁按这个字面量判绑定）", () => {
    for (const page of PAGES) {
      for (const binding of page.bindings) {
        assert.equal(typeof binding.field, "string");
        assert.ok(binding.field.length > 0);
      }
    }
  });
});
