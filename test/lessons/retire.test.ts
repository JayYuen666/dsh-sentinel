// test/lessons/retire.test.ts —— armed 规则的衰减与退役动作：裁决纯函数 + 存储侧的一轮降级与人工动作。
//
// 两条判据分开看：`decayVerdict` 只读计数器，问的是「这张卡该不该降级」；`ruleAction` 问的是
// 「人点了这一下之后卡片变成什么」。两边都不许拿 samples（暴露度）当分母——它数的是无关会话。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { DEFAULT_DECAY, decayVerdict } from "../../lib/lessons/decay-policy.ts";
import type { DecayPolicy } from "../../lib/lessons/decay-policy.ts";
import { LESSON_MESSAGES, fill } from "../../lib/lessons/messages.ts";
import { LessonStore } from "../../lib/lessons/lesson-store.ts";
import type { LessonsLog, RulesRead, RulesRepository } from "../../lib/lessons/lesson-db.ts";
import type { LessonRecord, RuleCard } from "../../lib/lessons/lesson-schema.ts";

const DAY = 86_400_000;
const NOW = 100 * DAY;

/** 一张最小可用的规则卡。 */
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
    evidence: [{ ts: 1000, source: "gate", detail: "第一次" }],
    origin: "threshold",
    ...overrides,
  };
}

/** 一份内存规则库：够 LessonStore 跑完一轮读改写，并留下写回的那一版。 */
class MemoryRules implements RulesRepository {
  public cards: RuleCard[];
  public revision = 1;
  public saves = 0;

  public constructor(cards: readonly RuleCard[]) {
    this.cards = cards.map((row) => ({ ...row }));
  }

  public load(): RulesRead {
    return { revision: this.revision, cards: this.cards.map((row) => ({ ...row })), usable: true };
  }

  public async save(next: readonly RuleCard[], revision: number): Promise<"persisted"> {
    this.cards = next.map((row) => ({ ...row }));
    this.revision = revision + 1;
    this.saves += 1;
    return "persisted";
  }
}

/** 这些动作用例不关心流水，给一份什么都不留的端口。 */
const noLessons: LessonsLog = {
  append: (): void => {
    // 这些动作用例不落流水
  },
  recent: (): readonly LessonRecord[] => [],
  count: (): number => 0,
};

/** 按 id 取回写后的那一版卡片：`find` 直接写在断言里会被判成多余可选链。 */
function saved(rules: MemoryRules, id: string): RuleCard | undefined {
  return rules.cards.find((row) => row.id === id);
}

/** 一份把阈值锁定的策略：用例自己给数，不读默认档。 */
const POLICY: DecayPolicy = {
  demoteThreshold: 3,
  demoteMinSamples: 5,
  demoteRatio: 0.5,
  decayDays: 30,
};

describe("复发率裁决", () => {
  it("非 armed 的卡恒不动", () => {
    for (const status of ["candidate", "demoted", "rejected", "archived"] as const) {
      assert.equal(
        decayVerdict(card({ status, violation: 99, suppressed: 0 }), POLICY, NOW),
        "keep",
      );
    }
  });

  it("复发率过线且样本够就降级", () => {
    const rule = card({ violation: 4, suppressed: 2 });
    assert.equal(decayVerdict(rule, POLICY, NOW), "demote");
  });

  it("复发数不够阈值不降级", () => {
    const rule = card({ violation: 2, suppressed: 2 });
    assert.equal(decayVerdict(rule, { ...POLICY, demoteThreshold: 3 }, NOW), "keep");
  });

  it("样本数不够下限不降级", () => {
    const rule = card({ violation: 3, suppressed: 1 });
    assert.equal(decayVerdict(rule, { ...POLICY, demoteMinSamples: 5 }, NOW), "keep");
  });

  it("复发率不到比例不降级", () => {
    const rule = card({ violation: 3, suppressed: 7 });
    assert.equal(decayVerdict(rule, POLICY, NOW), "keep");
  });

  it("从没被遵守过就判不可判定，保留 armed", () => {
    const rule = card({ violation: 3, suppressed: 0 });
    assert.equal(decayVerdict(rule, POLICY, NOW), "undeterminable");
  });

  it("挂满 decayDays 且从没被遵守也判不可判定", () => {
    const rule = card({ armedAt: NOW - 30 * DAY, violation: 0, suppressed: 0 });
    assert.equal(decayVerdict(rule, POLICY, NOW), "undeterminable");
  });

  it("差一天没挂满且没有复发的卡留着", () => {
    const rule = card({ armedAt: NOW - 29 * DAY, violation: 0, suppressed: 0 });
    assert.equal(decayVerdict(rule, POLICY, NOW), "keep");
  });

  it("挂满窗口的锚点是 armedAt，不是 createdAt", () => {
    const rule = card({
      createdAt: NOW - 90 * DAY,
      armedAt: NOW - DAY,
      violation: 0,
      suppressed: 0,
    });
    assert.equal(decayVerdict(rule, POLICY, NOW), "keep");
  });

  it("计数脏了就不裁决", () => {
    assert.equal(decayVerdict(card({ violation: -1, suppressed: 0 }), POLICY, NOW), "keep");
    assert.equal(decayVerdict(card({ violation: 1.5, suppressed: 0 }), POLICY, NOW), "keep");
    assert.equal(decayVerdict(card({ violation: Number.NaN, suppressed: 2 }), POLICY, NOW), "keep");
  });

  it("now 不是有限数时退回当前时刻：不许让窗口比较整条退化成 NaN", () => {
    // 锚点取「现在」（挂满 0 天），now 给 NaN：clock 回落到 Date.now()，卡刚升级 ⇒ 没挂满、留着。
    const rule = card({ armedAt: Date.now(), violation: 0, suppressed: 0 });
    assert.equal(decayVerdict(rule, POLICY, Number.NaN), "keep");
    // 同一张卡如果把 now 当成 NaN 参与运算，matured 恒 false、violation 也没到阈值 ⇒ 仍是 keep。
    // 所以再补一张已挂满的卡：clock 必须落到真实时间上，否则这张永远等不到「挂满」。
    const old = card({ armedAt: 1, violation: 0, suppressed: 0 });
    assert.equal(decayVerdict(old, POLICY, Number.NaN), "undeterminable");
  });

  it("锚点被写坏（0、负数、NaN）时落回现在：刚升级的卡不许立刻判早已挂满", () => {
    for (const broken of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const rule = card({ armedAt: broken, createdAt: broken, violation: 0, suppressed: 0 });
      assert.equal(
        decayVerdict(rule, POLICY, NOW),
        "keep",
        `锚点 ${String(broken)} 应回落到 now（刚升级，没挂满）`,
      );
    }
  });

  it("非法策略退回出厂档", () => {
    const rule = card({ violation: 4, suppressed: 2 });
    const broken: DecayPolicy = {
      demoteThreshold: 0,
      demoteMinSamples: 0,
      demoteRatio: 0,
      decayDays: 0,
    };
    assert.equal(decayVerdict(rule, broken, NOW), decayVerdict(rule, DEFAULT_DECAY, NOW));
  });

  it("策略没给时同样按出厂档裁决", () => {
    const rule = card({ violation: 4, suppressed: 2 });
    assert.equal(decayVerdict(rule, undefined, NOW), decayVerdict(rule, DEFAULT_DECAY, NOW));
  });
});

describe("一轮降级", () => {
  it("只降级有证据的高复发率卡，并如实报不可判定数", async () => {
    const rules = new MemoryRules([
      card({ id: "a", violation: 4, suppressed: 2 }),
      card({ id: "b", violation: 3, suppressed: 0 }),
      card({ id: "c", status: "candidate" }),
    ]);
    const store = new LessonStore({
      rules,
      lessons: noLessons,
      messages: () => LESSON_MESSAGES.zh,
      now: () => NOW,
    });
    const result = await store.runDecay();
    assert.deepEqual(result, { demoted: 1, undeterminable: 1 });
    assert.equal(saved(rules, "a")?.status, "demoted");
    assert.equal(saved(rules, "b")?.status, "armed");
    assert.equal(saved(rules, "c")?.status, "candidate");
  });

  it("没有可降级的卡就不写库", async () => {
    const rules = new MemoryRules([card({ id: "a", violation: 0, suppressed: 4 })]);
    const store = new LessonStore({
      rules,
      lessons: noLessons,
      messages: () => LESSON_MESSAGES.zh,
      now: () => NOW,
    });
    const result = await store.runDecay();
    assert.deepEqual(result, { demoted: 0, undeterminable: 0 });
    assert.equal(rules.saves, 0);
  });
});

describe("人工退役动作", () => {
  it("arm 清零三项计数并写升级时刻", async () => {
    const rules = new MemoryRules([
      card({ id: "a", status: "candidate", violation: 5, suppressed: 2, samples: 7 }),
    ]);
    const store = new LessonStore({
      rules,
      lessons: noLessons,
      messages: () => LESSON_MESSAGES.zh,
      now: () => NOW,
    });
    assert.equal(await store.ruleAction("a", "arm"), "persisted");
    const armed = saved(rules, "a");
    assert.ok(armed !== undefined);
    assert.equal(armed.status, "armed");
    assert.deepEqual(
      [armed.armedAt, armed.violation, armed.suppressed, armed.samples, armed.recurrences],
      [NOW, 0, 0, 0, 0],
    );
  });

  it("arm 可以顺带改写正文", async () => {
    const rules = new MemoryRules([card({ id: "a", status: "candidate" })]);
    const store = new LessonStore({
      rules,
      lessons: noLessons,
      messages: () => LESSON_MESSAGES.zh,
      now: () => NOW,
    });
    assert.equal(await store.ruleAction("a", "arm", "  新的正文  "), "persisted");
    assert.equal(saved(rules, "a")?.statement, "新的正文");
  });

  it("正文为空或全空白拒绝 arm", async () => {
    const rules = new MemoryRules([card({ id: "a", status: "candidate", statement: "  " })]);
    const store = new LessonStore({
      rules,
      lessons: noLessons,
      messages: () => LESSON_MESSAGES.zh,
      now: () => NOW,
    });
    assert.equal(await store.ruleAction("a", "arm"), "invalid-statement");
    assert.equal(rules.saves, 0);
  });

  it("正文超过上限拒绝落库", async () => {
    const rules = new MemoryRules([card({ id: "a", status: "candidate" })]);
    const store = new LessonStore({
      rules,
      lessons: noLessons,
      messages: () => LESSON_MESSAGES.zh,
      now: () => NOW,
      maxStatementChars: 8,
    });
    assert.equal(await store.ruleAction("a", "edit", "一二三四五六七八九"), "statement-too-long");
    assert.equal(rules.saves, 0);
  });

  it("正文没变就判 unchanged，不写库", async () => {
    const rules = new MemoryRules([card({ id: "a", status: "candidate", statement: "同一句" })]);
    const store = new LessonStore({
      rules,
      lessons: noLessons,
      messages: () => LESSON_MESSAGES.zh,
      now: () => NOW,
    });
    assert.equal(await store.ruleAction("a", "edit", "同一句"), "unchanged");
    assert.equal(rules.saves, 0);
  });

  it("revive 把驳回的卡退回候选并清零复发计数", async () => {
    const rules = new MemoryRules([card({ id: "a", status: "rejected", recurrences: 4 })]);
    const store = new LessonStore({
      rules,
      lessons: noLessons,
      messages: () => LESSON_MESSAGES.zh,
      now: () => NOW,
    });
    assert.equal(await store.ruleAction("a", "revive"), "persisted");
    const revived = saved(rules, "a");
    assert.ok(revived !== undefined);
    assert.equal(revived.status, "candidate");
    assert.equal(revived.recurrences, 0);
  });

  it("archive 与 demote 各自落到对应状态", async () => {
    const rules = new MemoryRules([
      card({ id: "a", status: "armed" }),
      card({ id: "b", status: "armed" }),
    ]);
    const store = new LessonStore({
      rules,
      lessons: noLessons,
      messages: () => LESSON_MESSAGES.zh,
      now: () => NOW,
    });
    assert.equal(await store.ruleAction("a", "archive"), "persisted");
    assert.equal(await store.ruleAction("b", "demote"), "persisted");
    assert.equal(saved(rules, "a")?.status, "archived");
    assert.equal(saved(rules, "b")?.status, "demoted");
  });

  it("找不到的 id 回 not-found 且不写库", async () => {
    const rules = new MemoryRules([]);
    const store = new LessonStore({
      rules,
      lessons: noLessons,
      messages: () => LESSON_MESSAGES.zh,
      now: () => NOW,
    });
    assert.equal(await store.ruleAction("missing", "archive"), "not-found");
    assert.equal(rules.saves, 0);
  });

  it("delete 只对已归档或已驳回的卡放行", async () => {
    const rules = new MemoryRules([
      card({ id: "live", status: "armed" }),
      card({ id: "gone", status: "archived" }),
    ]);
    const store = new LessonStore({
      rules,
      lessons: noLessons,
      messages: () => LESSON_MESSAGES.zh,
      now: () => NOW,
    });
    assert.equal(await store.ruleAction("live", "delete"), "invalid-status");
    assert.equal(await store.ruleAction("gone", "delete"), "persisted");
    assert.deepEqual(
      rules.cards.map((row) => row.id),
      ["live"],
    );
  });
});

describe("词表", () => {
  it("fill 把占位符换掉而不是留在正文里", () => {
    const text = fill(LESSON_MESSAGES.zh.statementGeneric, { signature: "sig-9" });
    assert.match(text, /sig-9/u);
    assert.equal(text.includes("{signature}"), false);
  });
});
