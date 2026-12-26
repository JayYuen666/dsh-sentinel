// test/guard/exec-memo.test.ts —— 判定链共享记忆：同一 exec 对象只算一次事实、处置与命中。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { createExecDecisionMemo, effectiveMemoKeyOf } from "../../lib/guard/exec-memo.ts";
import type { BashHit } from "../../lib/guard/danger-rules.ts";
import type { PolicyFacts } from "../../lib/guard/mode-policy.ts";
import type { EffectiveDisposition } from "../../lib/guard/effective-disposition.ts";

// type-escape: 共享记忆只透传这三类值的引用，判据不需要构造它们的完整字段面。
const FACTS = { mode: "workspace-write" } as unknown as PolicyFacts;
// type-escape: 同上，判据只读处置对象的引用。
const DISPOSITION = { mode: "allow" } as unknown as EffectiveDisposition;
const HIT: BashHit = { verdict: { key: "gitResetHard" }, command: "git reset --hard" };

describe("effectiveMemoKeyOf", () => {
  it("按目录与沙箱位拼键，缺目录与有目录不同", () => {
    assert.equal(effectiveMemoKeyOf(undefined, false), "\u00000");
    assert.equal(effectiveMemoKeyOf("/work", true), "/work\u00001");
    assert.notEqual(effectiveMemoKeyOf("/work", false), effectiveMemoKeyOf(undefined, false));
  });
});

describe("createExecDecisionMemo", () => {
  it("同一 exec 对象的事实只执行一次构建", () => {
    const memo = createExecDecisionMemo();
    const exec = {};
    let calls = 0;
    const build = (): PolicyFacts => {
      calls += 1;
      return FACTS;
    };
    assert.equal(memo.factsOf(exec, build), FACTS);
    assert.equal(memo.factsOf(exec, build), FACTS);
    assert.equal(calls, 1);
    memo.factsOf({}, build);
    assert.equal(calls, 2, "换个 exec 对象要重新构建");
  });

  it("同一 exec 与同一生效键的处置只构建一次，换键重新构建", () => {
    const memo = createExecDecisionMemo();
    const exec = {};
    let calls = 0;
    const build = (): EffectiveDisposition => {
      calls += 1;
      return DISPOSITION;
    };
    assert.equal(memo.effectiveOf(exec, effectiveMemoKeyOf("/a", false), build), DISPOSITION);
    assert.equal(memo.effectiveOf(exec, effectiveMemoKeyOf("/a", false), build), DISPOSITION);
    assert.equal(calls, 1);
    memo.effectiveOf(exec, effectiveMemoKeyOf("/a", true), build);
    assert.equal(calls, 2);
    memo.effectiveOf(exec, effectiveMemoKeyOf("/b", false), build);
    assert.equal(calls, 3);
  });

  it("同一 exec 与同一生效键的命中只判定一次并记耗时", () => {
    const memo = createExecDecisionMemo();
    const exec = {};
    let calls = 0;
    const build = (): BashHit => {
      calls += 1;
      return HIT;
    };
    const key = effectiveMemoKeyOf("/a", false);
    const first = memo.bashHitOf(exec, key, build);
    const second = memo.bashHitOf(exec, key, build);
    assert.equal(first.hit, HIT);
    assert.equal(second.hit, HIT);
    assert.equal(calls, 1);
    assert.equal(typeof first.ms, "number");
    assert.ok(first.ms >= 0);
    memo.bashHitOf(exec, effectiveMemoKeyOf("/a", true), build);
    assert.equal(calls, 2);
  });
});
