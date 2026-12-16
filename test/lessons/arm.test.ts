// test/lessons/arm.test.ts —— 规则卡的生命周期：阈值累积、升级边沿、提炼补录与会话结算。
//
// 这一层不碰磁盘：规则库与流水都是内存替身，判据全在「写回的那一版卡片长什么样」。
// 阈值用例一律显式给数（promoteThreshold: 2），不从默认档推导。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { deriveProject, LessonStore, PERSIST_FAILED } from "../../lib/lessons/lesson-store.ts";
import type { CandidateInput, StoreOptions } from "../../lib/lessons/lesson-store.ts";
import { LESSON_MESSAGES } from "../../lib/lessons/messages.ts";
import type { LessonsLog, RulesRead, RulesRepository } from "../../lib/lessons/lesson-db.ts";
import type { LessonRecord, RuleCard } from "../../lib/lessons/lesson-schema.ts";

/** 内存规则库：可切换成「读不懂」以验证写失败一路。 */
class MemoryRules implements RulesRepository {
  public cards: RuleCard[] = [];
  public revision = 0;
  public saves = 0;
  public usable = true;
  public failNextSave = false;
  public consumedNextSave = false;
  public counted = false;

  public load(): RulesRead {
    return {
      revision: this.revision,
      cards: this.cards.map((row) => ({ ...row, evidence: [...row.evidence] })),
      usable: this.usable,
    };
  }

  public exposureCounted(): boolean {
    return this.counted;
  }

  public async save(
    next: readonly RuleCard[],
    revision: number,
  ): Promise<"persisted" | "rejected" | "consumed"> {
    if (this.failNextSave) {
      this.failNextSave = false;
      return "rejected";
    }
    if (this.consumedNextSave) {
      this.consumedNextSave = false;
      return "consumed";
    }
    this.cards = next.map((row) => ({ ...row, evidence: [...row.evidence] }));
    this.revision = revision + 1;
    this.saves += 1;
    return "persisted";
  }
}

/** 内存流水：判据要读落下的条数，所以把数组与端口一起给出。 */
function memoryLessons(): { rows: LessonRecord[]; log: LessonsLog } {
  const rows: LessonRecord[] = [];
  const log: LessonsLog = {
    append: (row: LessonRecord): void => {
      rows.push(row);
    },
    recent: (project?: string, limit = 0): readonly LessonRecord[] => {
      const hit = project === undefined ? rows : rows.filter((row) => row.project === project);
      return limit > 0 ? hit.slice(-limit) : hit;
    },
    count: (): number => rows.length,
  };
  return { rows, log };
}

const clock = { now: 10_000 };

function storeOf(
  rules: RulesRepository,
  lessons: LessonsLog,
  extra: Partial<StoreOptions> = {},
): LessonStore {
  return new LessonStore({
    rules,
    lessons,
    messages: () => LESSON_MESSAGES.zh,
    now: () => clock.now,
    ...extra,
  });
}

/** 一条最小可用的经验流水；`needsUserConfirmation` 走 evidence 上的开放位。 */
function record(overrides: Partial<LessonRecord> = {}): LessonRecord {
  return {
    ts: clock.now,
    source: "guard",
    category: "gate-failure",
    project: "p1",
    signature: "缺门禁",
    detail: "门禁没过就提交",
    ...overrides,
  };
}

/** 一条提炼补录的候选：批次键由用例自己给。 */
function candidate(overrides: Partial<CandidateInput> = {}): CandidateInput {
  return {
    project: "p1",
    category: "feedback-digest",
    signature: "别急着改文件",
    statement: "先读再改",
    detail: "用户差评：没读就改",
    digestKey: "batch-1",
    ...overrides,
  };
}

describe("阈值累积", () => {
  it("第一次上报开一张候选卡，达到阈值才 ready", async () => {
    const rules = new MemoryRules();
    const { rows, log } = memoryLessons();
    const store = storeOf(rules, log, { promoteThreshold: 3 });
    const first = await store.report(record());
    assert.equal(first.ok, true);
    assert.equal(first.candidate?.occurrences, 1);
    assert.equal(first.ready, false);
    assert.equal(first.justReady, false);
    assert.equal(rows.length, 1);
  });

  it("同键第二次上报累加 occurrences 而不是开新卡", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 3 });
    await store.report(record());
    const second = await store.report(record({ detail: "又来一次" }));
    assert.equal(second.candidate?.occurrences, 2);
    assert.equal(rules.cards.length, 1);
  });

  it("越过阈值的这一次报 justReady，之后不再报", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 2 });
    await store.report(record());
    const crossed = await store.report(record());
    const after = await store.report(record());
    assert.deepEqual(
      [crossed.ready, crossed.justReady, after.ready, after.justReady],
      [true, true, true, false],
    );
  });

  it("promoteThreshold 为 1 时第一张卡就是 ready", async () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log, { promoteThreshold: 1 });
    const first = await store.report(record());
    assert.deepEqual([first.ready, first.justReady], [true, true]);
  });

  it("不同项目或不同分类各自独立成卡", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 3 });
    await store.report(record({ project: "p1" }));
    await store.report(record({ project: "p2" }));
    await store.report(record({ category: "dangerous-bash" }));
    assert.equal(rules.cards.length, 3);
  });

  it("规则库读不懂时判写失败并带出原因码", async () => {
    const rules = new MemoryRules();
    rules.usable = false;
    const store = storeOf(rules, memoryLessons().log);
    const receipt = await store.report(record());
    assert.deepEqual([receipt.ok, receipt.reason], [false, PERSIST_FAILED]);
  });
});

describe("armed 之后", () => {
  it("重复升级是重放，不清空这一轮生命周期的度量", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    assert.equal(await store.ruleAction(id, "arm"), "persisted");
    clock.now += 1;
    await store.report(record());
    const before = { ...rules.cards[0] };
    assert.equal(await store.ruleAction(id, "arm"), "unchanged");
    assert.deepEqual(rules.cards[0], before);
  });

  it("armed 卡再犯记 violation", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    await store.ruleAction(id, "arm");
    clock.now += 1;
    const again = await store.report(record());
    assert.equal(again.violationOf?.violation, 1);
  });

  it("需要人拍板的经验只记流水，不算违规", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    await store.ruleAction(id, "arm");
    clock.now += 1;
    const again = await store.report(record({ evidence: { needsUserConfirmation: true } }));
    assert.equal(again.violationOf, undefined);
    assert.equal(rules.cards[0]?.violation, 0);
  });

  it("被驳回的卡复发够次数就退回候选", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1, reviveThreshold: 2 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    await store.ruleAction(id, "reject");
    clock.now += 1;
    const first = await store.report(record());
    assert.equal(first.candidate, undefined);
    const second = await store.report(record());
    const revived = second.candidate;
    assert.ok(revived !== undefined);
    assert.equal(revived.status, "candidate");
    assert.equal(revived.recurrences, 0);
  });

  it("已归档的卡再犯只追加证据，不动状态", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    await store.ruleAction(id, "archive");
    clock.now += 1;
    await store.report(record());
    assert.equal(rules.cards[0]?.status, "archived");
  });
});

describe("提炼补录", () => {
  it("新签名直接建候选卡", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log);
    const receipt = await store.addCandidate(candidate());
    assert.deepEqual([receipt.persisted, receipt.card.occurrences], [true, 1]);
  });

  it("同一批次键重复补录判 duplicate 且不再累加", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log);
    await store.addCandidate(candidate());
    const again = await store.addCandidate(candidate());
    assert.deepEqual([again.duplicate, again.card.occurrences], [true, 1]);
  });

  it("同签名不同批次键累加证据与次数", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log);
    await store.addCandidate(candidate());
    const again = await store.addCandidate(candidate({ digestKey: "batch-2" }));
    assert.deepEqual(
      [again.duplicate, again.card.occurrences, again.card.evidence.length],
      [undefined, 2, 2],
    );
  });
});

describe("读取面", () => {
  it("ruleCounts 按状态分桶", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    await store.report(record({ project: "p2" }));
    const id = rules.cards[0]?.id ?? "";
    await store.ruleAction(id, "arm");
    assert.deepEqual(store.ruleCounts(), {
      candidate: 1,
      armed: 1,
      demoted: 0,
      rejected: 0,
      archived: 0,
    });
  });

  it("ruleDetail 从最新端分页并给出下一游标", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    clock.now += 1;
    await store.report(record({ detail: "第二次" }));
    clock.now += 1;
    await store.report(record({ detail: "第三次" }));
    const page = store.ruleDetail(id, 0, 2);
    assert.ok(page !== null);
    assert.deepEqual(
      page.evidence.map((row) => row.detail),
      ["第三次", "第二次"],
    );
    assert.equal(page.nextCursor, 2);
    const rest = store.ruleDetail(id, 2, 2);
    assert.ok(rest !== null);
    assert.deepEqual(
      rest.evidence.map((row) => row.detail),
      ["门禁没过就提交"],
    );
    assert.equal(rest.nextCursor, null);
  });

  it("找不到的规则回 null", () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log);
    assert.equal(store.ruleDetail("nope"), null);
  });
});

describe("会话结算", () => {
  it("armed 且未违规的卡记一次曝光", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    await store.ruleAction(id, "arm");
    clock.now += 5;
    const changed = await store.sessionEnded({
      project: "p1",
      violated: new Set(),
      passed: new Set(),
    });
    assert.deepEqual([changed, rules.cards[0]?.samples], [true, 1]);
  });

  it("违规的会话不计曝光", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    await store.ruleAction(id, "arm");
    const changed = await store.sessionEnded({
      project: "p1",
      violated: new Set([id]),
      passed: new Set(),
    });
    assert.deepEqual([changed, rules.cards[0]?.samples], [false, 0]);
  });

  it("被遵守的卡同时记 suppressed", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    await store.ruleAction(id, "arm");
    clock.now += 7;
    await store.sessionEnded({ project: "p1", violated: new Set(), passed: new Set([id]) });
    assert.deepEqual([rules.cards[0]?.samples, rules.cards[0]?.suppressed], [1, 1]);
    assert.equal(rules.cards[0]?.lastSuppressedAt, clock.now);
  });

  it("同一场会话重复结算只记一次曝光", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    await store.ruleAction(id, "arm");
    const input = {
      project: "p1",
      violated: new Set<string>(),
      passed: new Set<string>(),
      sessionId: "s-1",
    };
    await store.sessionEnded(input);
    await store.sessionEnded(input);
    assert.equal(rules.cards[0]?.samples, 1);
  });

  it("持久层已记过曝光时不再加一", async () => {
    const rules = new MemoryRules();
    rules.counted = true;
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    await store.ruleAction(id, "arm");
    const written = await store.sessionEnded({
      project: "p1",
      violated: new Set(),
      passed: new Set([id]),
      sessionId: "s-2",
    });
    assert.deepEqual([written, rules.cards[0]?.samples, rules.cards[0]?.suppressed], [true, 0, 1]);
  });

  it("失败流水重试不重复追加，并沿用首次的时间戳", async () => {
    const rules = new MemoryRules();
    const lessons = memoryLessons();
    const store = storeOf(rules, lessons.log);
    rules.failNextSave = true;
    const failed = await store.report(record({ signature: "a", ts: Number.NaN }));
    assert.equal(failed.ok, false);
    const firstTs = lessons.rows[0]?.ts;
    assert.equal(firstTs, clock.now);
    clock.now += 5000;
    await store.report(record({ signature: "b" }));
    assert.equal(lessons.rows.length, 2, "另一条经验照常落流水");
    const retried = await store.report(record({ signature: "a", ts: Number.NaN }));
    assert.equal(retried.ok, true);
    assert.equal(lessons.rows.length, 2, "同一条失败重试不重复进流水");
    assert.deepEqual(
      lessons.rows.map((row) => row.ts),
      [firstTs, clock.now],
    );
    assert.equal(retried.candidate?.evidence.at(-1)?.ts, firstTs);
  });

  it("别的项目的会话不碰这张卡", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    await store.ruleAction(id, "arm");
    const changed = await store.sessionEnded({
      project: "p2",
      violated: new Set(),
      passed: new Set([id]),
    });
    assert.deepEqual([changed, rules.cards[0]?.samples], [false, 0]);
  });
});

describe("待重试流水与曝光记录的边界", () => {
  it("失败流水超过重试窗口后按新事件处理，不再复用首次时间戳", async () => {
    const rules = new MemoryRules();
    const lessons = memoryLessons();
    const store = storeOf(rules, lessons.log);
    rules.failNextSave = true;
    await store.report(record({ signature: "ttl" }));
    const firstTs = lessons.rows[0]?.ts;
    clock.now += 10 * 60_000 + 1;
    const second = await store.report(record({ signature: "ttl" }));
    assert.equal(second.ok, true);
    assert.equal(lessons.rows.length, 2);
    assert.notEqual(lessons.rows[1]?.ts, firstTs);
  });

  it("待重试流水超过容量时丢最早的一条，旧事件重来会重新落流水", async () => {
    const rules = new MemoryRules();
    const lessons = memoryLessons();
    const store = storeOf(rules, lessons.log);
    const runPendingReports = async (index: number): Promise<void> => {
      if (index >= 65) {
        return;
      }
      rules.failNextSave = true;
      await store.report(record({ signature: `pending-${String(index)}` }));
      await runPendingReports(index + 1);
    };
    await runPendingReports(0);
    assert.equal(lessons.rows.length, 65);
    clock.now += 1;
    const retried = await store.report(record({ signature: "pending-0" }));
    assert.equal(retried.ok, true);
    assert.equal(lessons.rows.length, 66, "最早一条已被淘汰，重试按新事件落流水");
  });

  it("记录被别处取走时回执带 consumed，规则卡不落写", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    await store.ruleAction(id, "arm");
    rules.consumedNextSave = true;
    const account = await store.settleAccount({
      project: "p1",
      violated: new Set(),
      passed: new Set(),
      sessionId: "s-consumed",
    });
    assert.deepEqual(
      [account.consumed, account.written, rules.cards[0]?.samples],
      [true, false, 0],
    );
  });

  it("曝光记录超过容量时丢最早会话，旧会话重新可计曝光", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    await store.ruleAction(id, "arm");
    const runSettles = async (index: number): Promise<void> => {
      if (index >= 1025) {
        return;
      }
      clock.now += 1;
      await store.settleAccount({
        project: "p1",
        violated: new Set(),
        passed: new Set(),
        sessionId: `s-${String(index)}`,
      });
      await runSettles(index + 1);
    };
    await runSettles(0);
    const before = rules.cards[0]?.samples ?? 0;
    const again = await store.settleAccount({
      project: "p1",
      violated: new Set(),
      passed: new Set(),
      sessionId: "s-0",
    });
    assert.equal(again.written, true);
    assert.equal(rules.cards[0]?.samples, before + 1);
  });
});

describe("deriveProject", () => {
  it("同一个目录算出同一个键", () => {
    assert.equal(deriveProject("/tmp/demo"), deriveProject("/tmp/demo"));
  });

  it("缺 cwd 与空串都落同一个默认键", () => {
    assert.equal(deriveProject(undefined), deriveProject(""));
  });
});
