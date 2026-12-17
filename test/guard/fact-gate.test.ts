// test/guard/fact-gate.test.ts —— 取证门**判决面**的不变式。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { decideFactGate, factDenialOf, type FactDecision } from "../../lib/guard/fact-gate.ts";
import {
  NO_DELIVERY,
  SKIP_EXT_RE,
  undeterminable,
  type FactEvidenceInput,
  type FactGap,
  type FactNeed,
} from "../../lib/guard/facts.ts";

/** 本文件反复用的那个被编辑目标路径。 */
const TARGET = "/w/proj/a.ts";

/** 一次"取证齐备"的输入：引用面与测试面都做过、判定可行、不是新文件。 */
const ALL_CLEAR: FactEvidenceInput = {
  gaps: [],
  done: ["refs", "test"] as const satisfies readonly FactNeed[],
  determinate: true,
};

/** 构造"仍缺某项"的输入。 */
const missing = (...gaps: readonly FactGap[]): FactEvidenceInput => ({
  gaps,
  done: [],
  determinate: true,
});

const kindOf = (decision: FactDecision): FactDecision["kind"] => decision.kind;

describe("factGate：不判的调用面", () => {
  it("非编辑类工具直接放行（只有写类工具才取证）", () => {
    for (const name of ["read", "grep", "bash", "glob", undefined]) {
      assert.equal(kindOf(decideFactGate(name, TARGET, ALL_CLEAR)), "allow", String(name));
    }
  });

  it("没有目标路径的编辑调用放行：不猜", () => {
    for (const filePath of [undefined, null, ""]) {
      assert.equal(kindOf(decideFactGate("edit", filePath, ALL_CLEAR)), "allow", String(filePath));
    }
  });

  it("文档后缀零摩擦放行：md / markdown / rst / adoc", () => {
    for (const file of ["README.md", "guide.markdown", "docs/a.rst", "spec.adoc", "A.MD"]) {
      const decision = decideFactGate("edit", `/w/proj/${file}`, undeterminable(NO_DELIVERY));
      assert.equal(kindOf(decision), "allow", file);
    }
  });

  it("`.txt` 不在豁免面里：它是构建/依赖逻辑的容器，不是无执行影响的文档", () => {
    assert.equal(SKIP_EXT_RE.test("CMakeLists.txt"), false);
    assert.equal(SKIP_EXT_RE.test("requirements.txt"), false);
    assert.equal(kindOf(decideFactGate("edit", "/w/proj/CMakeLists.txt", ALL_CLEAR)), "allow");
    const decision = decideFactGate(
      "edit",
      "/w/proj/CMakeLists.txt",
      missing({ need: "refs", why: "never" }),
    );
    assert.equal(kindOf(decision), "deny");
  });

  it("test/ 目录不按目录跳过：测试文件编辑同样过门（堵「挂 test/ 下躲取证」的旁路）", () => {
    const needsRefs = missing({ need: "refs", why: "never" });
    for (const file of ["/w/proj/test/foo.test.ts", "/w/proj/tests/foo_test.py"]) {
      assert.equal(kindOf(decideFactGate("edit", file, needsRefs)), "deny", file);
    }
  });
});

describe("factGate：三分支判决", () => {
  it("取证齐备 → allow", () => {
    assert.equal(kindOf(decideFactGate("edit", TARGET, ALL_CLEAR)), "allow");
  });

  it("仍缺项且判定可行 → deny，并把缺项原样带出", () => {
    const gaps: readonly FactGap[] = [
      { need: "refs", why: "never" },
      { need: "test", why: "never" },
    ];
    const evidence = missing(...gaps);
    const decision = decideFactGate("edit", TARGET, evidence);
    assert.deepEqual(decision, { kind: "deny", denial: factDenialOf(evidence) });
  });

  it("证据不可判定 → indeterminate，而不是 deny（补完也被拒才是死循环）", () => {
    const decision = decideFactGate("edit", TARGET, undeterminable(NO_DELIVERY));
    assert.equal(decision.kind, "indeterminate");
  });

  it("不可判定但引用面已发送过 → 空 gaps，直接放行（不再要求一次补不上的 read）", () => {
    const decision = decideFactGate("edit", TARGET, undeterminable({ refsSeq: 7 }));
    assert.equal(kindOf(decision), "allow");
  });

  it("输入缺席按不可判定归一，绝不按 deny 处理", () => {
    assert.equal(kindOf(decideFactGate("edit", TARGET)), "indeterminate");
  });
});

describe("factGate：交给渲染的那份输入", () => {
  it("拒绝输入是副本：调用方事后改自己的数组不污染已发出的判决", () => {
    const gaps: FactGap[] = [{ need: "refs", why: "never" }];
    const denial = factDenialOf({ ...ALL_CLEAR, gaps });
    gaps.push({ need: "test", why: "never" });
    assert.equal(denial.gaps.length, 1);
  });

  it("`done` 也取副本，且缺席时归一成空数组", () => {
    const done: FactNeed[] = ["refs"];
    const withDone = factDenialOf({ gaps: [], done, determinate: true });
    done.push("test");
    assert.deepEqual(withDone.done, ["refs"]);

    const withoutDone = factDenialOf({ gaps: [], determinate: true });
    assert.deepEqual(withoutDone.done, []);
  });

  it("`newFile` 缺省是 false，显式 true 才保留", () => {
    const base: FactEvidenceInput = { gaps: [], determinate: true };
    assert.equal(factDenialOf(base).newFile, false);
    assert.equal(factDenialOf({ ...base, newFile: true }).newFile, true);
  });

  it("`ctx` 缺席时不写该键（与「有 ctx 但值是 undefined」是两回事）", () => {
    const base: FactEvidenceInput = { gaps: [], determinate: true };
    assert.equal("ctx" in factDenialOf(base), false);
    const withCtx = factDenialOf({
      ...base,
      ctx: { targetName: "a.ts", searchPath: "/w/proj" },
    });
    assert.equal(withCtx.ctx?.targetName, "a.ts");
  });
});
