// test/lessons/evidence-cap.test.ts —— 规则卡的写前收敛：证据窗口、单条正文截断与提炼键封顶。
//
// 收敛发生在写盘之前，读侧因此不需要再判「这条证据是不是太长」；判据一律从**写入前**的形状
// 独立写死（条数、字符数、顺序），不从实现里的常量反推。
import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { capEvidence } from "../../lib/lessons/rule-evidence.ts";
import type { RuleCard, RuleEvidence } from "../../lib/lessons/lesson-schema.ts";

/** 按码点数长度：切分按码点算，emoji 不能被拆成半个。 */
function codePointCount(text: string): number {
  return text.match(/[\s\S]/gu)?.length ?? 0;
}

/** 一张最小可用的规则卡（证据与提炼键由用例给）。 */
function card(overrides: Partial<RuleCard> = {}): RuleCard {
  return {
    id: "rule-1",
    project: "p1",
    category: "gate-failure",
    signature: "sig-1",
    statement: "先跑门禁再提交",
    status: "armed",
    createdAt: 1000,
    updatedAt: 1000,
    occurrences: 1,
    sources: ["gate"],
    violation: 0,
    suppressed: 0,
    samples: 0,
    recurrences: 0,
    evidence: [],
    origin: "threshold",
    ...overrides,
  };
}

/** 一条证据行：ts 升序用它排序，detail 由用例拉长。 */
function entry(ts: number, detail = `证据 ${String(ts)}`): RuleEvidence {
  return { ts, source: "gate", detail };
}

describe("capEvidence", () => {
  it("证据只保留最近 5 条，并按时间升序落盘", () => {
    const evidence = [7, 3, 5, 1, 9, 2, 6].map((ts) => entry(ts));
    const [capped] = capEvidence([card({ evidence })]);
    assert.deepEqual(
      capped?.evidence.map((row) => row.ts),
      [3, 5, 6, 7, 9],
      "先按 ts 升序，再取尾部 5 条",
    );
  });

  it("单条正文超过 400 码点时截到 400 并补省略号", () => {
    const long = "甲".repeat(500);
    const [capped] = capEvidence([card({ evidence: [entry(1, long)] })]);
    const detail = capped?.evidence[0]?.detail ?? "";
    assert.equal(codePointCount(detail), 400, "总长按码点算到 400（399 + 省略号）");
    assert.equal(detail.endsWith("\u2026"), true);
    assert.equal(detail.startsWith("甲".repeat(399)), true, "保留的是前 399 个码点");
  });

  it("399 码点原样保留；400 码点在 400 的容量内让出一格给省略号", () => {
    const fits = "乙".repeat(399);
    const [kept] = capEvidence([card({ evidence: [entry(1, fits)] })]);
    assert.equal(kept?.evidence[0]?.detail, fits, "容量内的正文不改写");
    const exact = "丙".repeat(400);
    const [capped] = capEvidence([card({ evidence: [entry(1, exact)] })]);
    const detail = capped?.evidence[0]?.detail ?? "";
    assert.equal(codePointCount(detail), 400, "存盘正文永不超 400 码点");
    assert.equal(detail, `${"丙".repeat(399)}\u2026`, "正文让出一格给省略号");
  });

  it("未超限的证据原样复用同一个对象，不复制", () => {
    const short = entry(1);
    const [capped] = capEvidence([card({ evidence: [short] })]);
    assert.equal(capped?.evidence[0], short);
  });

  it("截断用码点而不是 UTF-16 单元：emoji 不会被劈成半个", () => {
    const faces = "😀".repeat(500);
    const [capped] = capEvidence([card({ evidence: [entry(1, faces)] })]);
    const detail = capped?.evidence[0]?.detail ?? "";
    assert.equal(codePointCount(detail), 400);
    assert.equal(detail.includes("\uFFFD"), false, "没有出现替换字符：截断没劈开代理对");
  });

  it("提炼键只留最近 32 个", () => {
    const digestKeys = Array.from({ length: 40 }, (_unused, index) => `key-${String(index)}`);
    const [capped] = capEvidence([card({ digestKeys })]);
    assert.deepEqual(
      capped?.digestKeys,
      Array.from({ length: 32 }, (_unused, index) => `key-${String(index + 8)}`),
      "留的是尾部 32 个",
    );
  });

  it("空提炼键与缺席同形：落盘对象里不出现这个键", () => {
    const [empty] = capEvidence([card({ digestKeys: [] })]);
    assert.equal(Object.hasOwn(empty ?? {}, "digestKeys"), false);
    const [absent] = capEvidence([card()]);
    assert.equal(Object.hasOwn(absent ?? {}, "digestKeys"), false);
  });

  it("证据行与卡上出现同一个提炼键时挪到末尾去重", () => {
    const evidence = [{ ...entry(1), digestKey: "a" }];
    const [capped] = capEvidence([card({ evidence, digestKeys: ["b", "a"] })]);
    assert.deepEqual(capped?.digestKeys, ["b", "a"], "卡上的键视为更新，重复项只留一次");
  });

  it("不改入参：返回的是新对象、新数组", () => {
    const original = card({ evidence: [entry(1)], digestKeys: ["k"] });
    const [capped] = capEvidence([original]);
    assert.notEqual(capped, original);
    assert.notEqual(capped?.evidence, original.evidence);
    assert.deepEqual(
      original.evidence.map((row) => row.ts),
      [1],
      "入参证据数组没被改写",
    );
  });
});
