// test/guard/judge-stats.test.ts —— 判定成本的滚动统计与三档命中计数。
//
// 表是进程级的，没有重置口：每条用例都用自己的面名与规则键，按差值判。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  SLOW_JUDGE_MS,
  STATS_WINDOW_CALLS,
  noteAllowedHit,
  noteAskSkipped,
  noteJudgeCost,
  noteRuleHit,
  statsSnapshot,
} from "../../lib/guard/judge-stats.ts";
import type { RuleTier } from "../../lib/guard/danger-rules.ts";
import { loggedText } from "../setup-logs.ts";

describe("noteJudgeCost：零长度样本与慢判定", () => {
  it("未判定的零长度样本被拒收（calls 不增）", () => {
    const face = "test-untouched";
    const before = statsSnapshot().calls[face] ?? 0;
    noteJudgeCost({ face, ms: 1, length: 0 });
    assert.equal(statsSnapshot().calls[face] ?? 0, before);
  });

  it("显式 judged 的空输入照样进表", () => {
    const face = "test-empty-judged";
    noteJudgeCost({ face, ms: 1, length: 0, judged: true });
    assert.equal(statsSnapshot().calls[face], 1);
  });

  it("慢判定立刻出声并计入 slow", () => {
    const face = "test-slow";
    noteJudgeCost({ face, ms: SLOW_JUDGE_MS, length: 10 });
    assert.equal(statsSnapshot().slow[face], 1);
    assert.match(loggedText(), /slow judge \(test-slow\): 100\.0ms, input 10 chars/u);
  });

  it("攒满一窗发一条摘要并清零", () => {
    const face = "test-window";
    for (let index = 0; index < STATS_WINDOW_CALLS; index += 1) {
      noteJudgeCost({ face, ms: index % 3, length: index * 100 + 1 });
    }
    const text = loggedText();
    assert.match(text, /judge stats \(test-window\): calls=200 /u);
    assert.match(text, /ms\[<1ms=\d+ <5ms=\d+ <25ms=\d+ <100ms=\d+ >=100ms=\d+\]/u);
    assert.match(text, /maxMs=2\.0 /u);
    assert.match(text, /maxLen=19901/u);
  });

  it("超出末档的样本进溢出桶", () => {
    const face = "test-window-overflow";
    for (let index = 0; index < STATS_WINDOW_CALLS; index += 1) {
      noteJudgeCost({ face, ms: 1, length: 262_144 + index });
    }
    assert.match(loggedText(), /len\[<256=0 <4096=0 <65536=0 <262144=0 >=262144=200\]/u);
  });
});

describe("noteRuleHit：三档命中分表", () => {
  it("deny 档进 hits，ask 档进 asks", () => {
    const denyKey = "rmrf";
    const askKey = "gitCleanForce";
    const hitsBefore = statsSnapshot().hits[denyKey] ?? 0;
    const asksBefore = statsSnapshot().asks[askKey] ?? 0;
    noteRuleHit(denyKey, "deny");
    noteRuleHit(askKey, "ask");
    assert.equal(statsSnapshot().hits[denyKey] ?? 0, hitsBefore + 1);
    assert.equal(statsSnapshot().asks[askKey] ?? 0, asksBefore + 1);
  });

  it("表外的处置档直接拒收", () => {
    const before = statsSnapshot().hits["rmrf"] ?? 0;
    // type-escape: 表外的处置档只能在运行期出现，类型上无从构造。
    noteRuleHit("rmrf", "allow" as unknown as RuleTier);
    assert.equal(statsSnapshot().hits["rmrf"] ?? 0, before);
  });
});

describe("noteAllowedHit / noteAskSkipped：两个旁路计数", () => {
  it("放过的命中按规则键与档位各记一格", () => {
    const key = "dockerPrune";
    const mode = "workspace-write";
    const keyBefore = statsSnapshot().allowed[key] ?? 0;
    const modeBefore = statsSnapshot().allowedByMode[mode] ?? 0;
    noteAllowedHit(key, mode);
    assert.equal(statsSnapshot().allowed[key] ?? 0, keyBefore + 1);
    assert.equal(statsSnapshot().allowedByMode[mode] ?? 0, modeBefore + 1);
  });

  it("去重掉的询问单独记一格，不进 asks", () => {
    const key = "tfDestroy";
    const skippedBefore = statsSnapshot().skipped[key] ?? 0;
    const asksBefore = statsSnapshot().asks[key] ?? 0;
    noteAskSkipped(key);
    assert.equal(statsSnapshot().skipped[key] ?? 0, skippedBefore + 1);
    assert.equal(statsSnapshot().asks[key] ?? 0, asksBefore);
  });
});

describe("statsSnapshot：两条常量随快照给出", () => {
  it("慢判定线与窗口大小", () => {
    const snapshot = statsSnapshot();
    assert.equal(snapshot.slowMs, SLOW_JUDGE_MS);
    assert.equal(snapshot.window, STATS_WINDOW_CALLS);
  });
});
