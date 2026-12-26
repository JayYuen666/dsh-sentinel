// test/guard/write-gate.test.ts —— 写类调用的判定顺序：补丁目标核对 → 密钥 → 事实门。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import type { JudgeCost } from "../../lib/guard/judge-stats.ts";
import { writeGateDecisionOf } from "../../lib/guard/write-gate.ts";
import type { WriteGateHooks } from "../../lib/guard/write-gate.ts";
import type { WriteTargetScan } from "../../lib/guard/write-targets.ts";

const OPAQUE_PATCH = "补丁目标无法完整核对";
const OPAQUE_WRITE = "写入目标无法完整核对";
const SECRET_REASON = "命中凭据面";
const FACT_REASON = "需要先读一次";
const SAMPLE_COST: JudgeCost = { face: "secret", ms: 1, length: 2 };

/** 一份三层都记下来的钩子：用例关心顺序与短路，不关心各层怎么算。 */
interface Calls {
  readonly seen: string[];
  readonly hooks: WriteGateHooks;
}

function callsOf(scan: WriteTargetScan): Calls {
  const seen: string[] = [];
  return {
    seen,
    hooks: {
      scan: (): WriteTargetScan => {
        seen.push("scan");
        return scan;
      },
      secret: () => {
        seen.push("secret");
        return { reason: SECRET_REASON, cost: SAMPLE_COST };
      },
      fact: () => {
        seen.push("fact");
        return FACT_REASON;
      },
      opaquePatch: OPAQUE_PATCH,
      opaqueWrite: OPAQUE_WRITE,
    },
  };
}

const EMPTY_SCAN: WriteTargetScan = { targets: [], overflow: false };
const OVERFLOW_SCAN: WriteTargetScan = { targets: [], overflow: true };
const ONE_TARGET: WriteTargetScan = {
  targets: [{ path: "a.ts", creatable: false }],
  overflow: false,
};

describe("writeGateDecisionOf", () => {
  it("apply_patch 且目标为空时 fail-closed：只跑 scan，不调密钥与事实门", () => {
    const rig = callsOf(EMPTY_SCAN);
    const decision = writeGateDecisionOf(rig.hooks, "apply_patch", { input: "x" });
    assert.deepEqual(decision, { deny: OPAQUE_PATCH, secretCost: undefined });
    assert.deepEqual(rig.seen, ["scan"]);
  });

  it("apply_patch 且目标溢出同样 fail-closed", () => {
    const rig = callsOf(OVERFLOW_SCAN);
    const decision = writeGateDecisionOf(rig.hooks, "mcp__fs__apply_patch", { input: "x" });
    assert.deepEqual(decision, { deny: OPAQUE_PATCH, secretCost: undefined });
    assert.deepEqual(rig.seen, ["scan"]);
  });

  it("只读的 str_replace_editor view 直接放行，不进入写闸任何一层", () => {
    const rig = callsOf(EMPTY_SCAN);
    const decision = writeGateDecisionOf(rig.hooks, "str_replace_editor", {
      command: "view",
      path: "a.ts",
    });
    assert.deepEqual(decision, { deny: undefined, secretCost: undefined });
    assert.deepEqual(rig.seen, []);
  });

  it("非补丁写工具解析不出目标时同样 fail-closed，不落到密钥层", () => {
    const rig = callsOf(EMPTY_SCAN);
    const decision = writeGateDecisionOf(rig.hooks, "write", {});
    assert.deepEqual(decision, { deny: OPAQUE_WRITE, secretCost: undefined });
    assert.deepEqual(rig.seen, ["scan"]);
  });

  it("apply_patch 目标齐全时照常走后续两层", () => {
    const rig = callsOf(ONE_TARGET);
    const decision = writeGateDecisionOf(rig.hooks, "apply_patch", { input: "x" });
    assert.deepEqual(decision, { deny: SECRET_REASON, secretCost: SAMPLE_COST });
    assert.deepEqual(rig.seen, ["scan", "secret"]);
  });

  it("密钥层放行时由事实门给结论，样本仍取密钥层的", () => {
    const rig = callsOf(ONE_TARGET);
    const hooks: WriteGateHooks = {
      ...rig.hooks,
      secret: () => {
        rig.seen.push("secret");
        return { reason: undefined, cost: SAMPLE_COST };
      },
    };
    const decision = writeGateDecisionOf(hooks, "edit", {});
    assert.deepEqual(decision, { deny: FACT_REASON, secretCost: SAMPLE_COST });
    assert.deepEqual(rig.seen, ["scan", "secret", "fact"]);
  });
});
