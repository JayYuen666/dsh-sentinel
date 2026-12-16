// test/lessons/store-branches.test.ts —— 规则库的边角判据：来源归一、幂等键回填、
// 人工动作的每一种拒绝、状态累积分流与裁剪失败。
//
// 这一层不碰磁盘：规则库与流水都是内存替身，判据只读「写回的那一版卡片」。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { LessonStore, PERSIST_FAILED } from "../../lib/lessons/lesson-store.ts";
import type { CandidateInput, StoreOptions } from "../../lib/lessons/lesson-store.ts";
import { LESSON_MESSAGES } from "../../lib/lessons/messages.ts";
import type { LessonRecord, RuleCard } from "../../lib/lessons/lesson-schema.ts";
import type { LessonsLog, RulesRead, RulesRepository } from "../../lib/lessons/lesson-db.ts";
import { loggedText } from "../setup-logs.ts";

const GATE_FAILURE = "gate-failure";

/** 内存规则库：可切换「读不懂」与「写不进去」两档。 */
class MemoryRules implements RulesRepository {
  public cards: RuleCard[] = [];
  public revision = 0;
  public usable = true;
  public saveMode: "persisted" | "rejected" = "persisted";
  public loadError: Error | null = null;
  public saveThrows: Error | null = null;

  public load(): RulesRead {
    if (this.loadError !== null) {
      throw this.loadError;
    }
    return {
      revision: this.revision,
      cards: this.cards.map((row) => ({ ...row, evidence: [...row.evidence] })),
      usable: this.usable,
    };
  }

  public async save(
    next: readonly RuleCard[],
    revision: number,
  ): Promise<"persisted" | "rejected"> {
    if (this.saveThrows !== null) {
      throw this.saveThrows;
    }
    if (this.saveMode === "rejected") {
      return "rejected";
    }
    this.cards = next.map((row) => ({ ...row, evidence: [...row.evidence] }));
    this.revision = revision + 1;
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
const GHOST_ID = "ghost";
const ACTION_PERSIST_FAILED = "persist-failed";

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

function record(overrides: Partial<LessonRecord> = {}): LessonRecord {
  return {
    ts: clock.now,
    source: "guard",
    category: GATE_FAILURE,
    project: "p1",
    signature: "缺门禁",
    detail: "门禁没过就提交",
    ...overrides,
  };
}

function candidate(overrides: Partial<CandidateInput> = {}): CandidateInput {
  return {
    project: "p1",
    category: "feedback-digest",
    signature: "别急着改文件",
    statement: "先读再改",
    detail: "用户差评：没读就改",
    ...overrides,
  };
}

function firstCardOf(store: LessonStore): RuleCard {
  const [card] = store.rules();
  assert.ok(card !== undefined, "store should carry one card");
  return card;
}

describe("来源串与幂等键归一", () => {
  it("空来源、非字符串来源都落 manual，超长来源截到上限", async () => {
    const { rows, log } = memoryLessons();
    const store = storeOf(new MemoryRules(), log);
    await store.report(record({ signature: "sig-empty", source: "" }));
    // type-escape: 覆盖来源不是字符串时按缺失取默认的那一支；旧记录里可能出现非串值。
    await store.report(record({ signature: "sig-nonstr", source: 7 as never }));
    await store.report(record({ signature: "sig-long", source: "s".repeat(70) }));
    await store.report(record({ signature: "sig-trim", source: "  guard  " }));
    assert.deepEqual(
      rows.map((row) => row.source),
      ["manual", "manual", "s".repeat(64), "guard"],
    );
  });

  it("超长批次键被当作没有键", async () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log);
    const receipt = await store.addCandidate(candidate({ digestKey: "k".repeat(129) }));
    assert.equal(receipt.card.digestKeys, undefined);
  });

  it("旧卡把批次键写在证据里时回填到卡上", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log);
    await store.addCandidate(candidate({ digestKey: "batch-1" }));
    await store.addCandidate(candidate({ digestKey: "batch-2" }));
    const [seeded] = rules.cards;
    assert.ok(seeded !== undefined);
    assert.equal(Reflect.deleteProperty(seeded, "digestKeys"), true);
    const receipt = await store.addCandidate(candidate({ digestKey: "batch-2" }));
    assert.equal(receipt.duplicate, true);
    assert.equal(receipt.persisted, true);
    assert.deepEqual(receipt.card.digestKeys, ["batch-2"]);
  });

  it("卡上原本没有批次键时新键从空表长出来", async () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log);
    await store.addCandidate(candidate());
    const receipt = await store.addCandidate(candidate({ digestKey: "batch-1" }));
    assert.deepEqual(receipt.card.digestKeys, ["batch-1"]);
  });
});

describe("人工动作的每一种拒绝", () => {
  it("升级时正文超上限被拒，卡片状态不动", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log);
    const { card } = await store.addCandidate(candidate({ statement: "一二三四五六" }));
    store.configure({ maxStatementChars: 4 });
    assert.equal(await store.ruleAction(card.id, "arm"), "statement-too-long");
    assert.equal(firstCardOf(store).status, "candidate");
  });

  it("候选正文开卡时就按上限截断，升级不再因正文超限被拒", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { maxStatementChars: 4 });
    const { card } = await store.addCandidate(candidate({ statement: "一二三四五六" }));
    assert.equal(card.statement, "一二三四");
    assert.equal(await store.ruleAction(card.id, "arm"), "persisted");
  });

  it("改写缺正文、正文超上限、正文没变各自有回执", async () => {
    const tight = storeOf(new MemoryRules(), memoryLessons().log, { maxStatementChars: 4 });
    const { card } = await tight.addCandidate(candidate({ statement: "一二三四五六" }));
    assert.equal(await tight.ruleAction(card.id, "edit"), "invalid-statement");
    assert.equal(await tight.ruleAction(card.id, "edit", "   "), "invalid-statement");
    assert.equal(await tight.ruleAction(card.id, "edit", "一二三四五六七"), "statement-too-long");

    const loose = storeOf(new MemoryRules(), memoryLessons().log);
    const created = await loose.addCandidate(candidate());
    assert.equal(await loose.ruleAction(created.card.id, "edit", "先读再改"), "unchanged");
    assert.equal(await loose.ruleAction(created.card.id, "edit", "先读再改，再动手"), "persisted");
    assert.equal(firstCardOf(loose).statement, "先读再改，再动手");
  });

  it("六种动作各自把卡片推到对应状态", async () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log);
    const { card } = await store.addCandidate(candidate());
    assert.equal(await store.ruleAction(card.id, "arm"), "persisted");
    assert.equal(firstCardOf(store).status, "armed");
    assert.equal(await store.ruleAction(card.id, "reject"), "persisted");
    assert.equal(firstCardOf(store).status, "rejected");
    assert.equal(await store.ruleAction(card.id, "revive"), "persisted");
    assert.equal(firstCardOf(store).status, "candidate");
    assert.equal(await store.ruleAction(card.id, "archive"), "persisted");
    assert.equal(firstCardOf(store).status, "archived");
    assert.equal(await store.ruleAction(card.id, "demote"), "persisted");
    assert.equal(firstCardOf(store).status, "demoted");
  });

  it("删除只对已归档或已拒绝的卡开放", async () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log);
    const { card } = await store.addCandidate(candidate());
    assert.equal(await store.ruleAction(card.id, "delete"), "invalid-status");
    assert.equal(await store.ruleAction(card.id, "archive"), "persisted");
    assert.equal(await store.ruleAction(card.id, "delete"), "persisted");
    assert.equal(store.rules().length, 0);
  });

  it("库里没有这张卡时可信与不可信给出不同回执", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log);
    assert.equal(await store.ruleAction(GHOST_ID, "arm"), "not-found");
    assert.equal(await store.ruleAction(GHOST_ID, "delete"), "not-found");
    rules.usable = false;
    assert.equal(await store.ruleAction(GHOST_ID, "arm"), ACTION_PERSIST_FAILED);
    assert.equal(await store.ruleAction(GHOST_ID, "delete"), ACTION_PERSIST_FAILED);
  });

  it("写回被拒时动作回执是持久化失败", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log);
    const { card } = await store.addCandidate(candidate());
    rules.saveMode = "rejected";
    assert.equal(await store.ruleAction(card.id, "arm"), ACTION_PERSIST_FAILED);
    assert.equal(firstCardOf(store).status, "candidate");
  });

  it("非法游标按从头分页", async () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log);
    await store.report(record());
    await store.report(record({ detail: "第二次" }));
    await store.report(record({ detail: "第三次" }));
    const card = firstCardOf(store);
    const negative = store.ruleDetail(card.id, -1, 2);
    const notNumber = store.ruleDetail(card.id, Number.NaN, 2);
    assert.deepEqual(negative?.nextCursor, 2);
    assert.deepEqual(notNumber?.nextCursor, 2);
  });
});

describe("状态累积分流", () => {
  it("要人拍板的经验在 armed 卡上只结算不记违规", async () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log);
    await store.report(record());
    const card = firstCardOf(store);
    assert.equal(await store.ruleAction(card.id, "arm"), "persisted");
    const receipt = await store.report(record({ evidence: { needsUserConfirmation: true } }));
    assert.equal(receipt.ok, true);
    assert.equal(receipt.violationOf, undefined);
    assert.equal(firstCardOf(store).violation, 0);
  });

  it("armed 卡复发到阈值时直接降级", async () => {
    const { log } = memoryLessons();
    const store = storeOf(new MemoryRules(), log, {
      demoteThreshold: 1,
      demoteMinSamples: 1,
      demoteRatio: 0.5,
    });
    await store.report(record());
    const card = firstCardOf(store);
    assert.equal(await store.ruleAction(card.id, "arm"), "persisted");
    await store.settleAccount({
      project: "p1",
      violated: new Set(),
      passed: new Set([card.id]),
      sessionId: "s1",
    });
    const receipt = await store.report(record({ detail: "又犯一次" }));
    assert.equal(receipt.violationOf?.status, "demoted");
    assert.equal(firstCardOf(store).status, "demoted");
  });

  it("已降级的卡再上报只结算", async () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log);
    await store.report(record());
    const card = firstCardOf(store);
    assert.equal(await store.ruleAction(card.id, "arm"), "persisted");
    assert.equal(await store.ruleAction(card.id, "demote"), "persisted");
    const receipt = await store.report(record({ detail: "降级之后" }));
    assert.equal(receipt.violationOf, undefined);
    assert.equal(firstCardOf(store).violation, 0);
  });

  it("已归档的卡再上报只结算", async () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log);
    await store.report(record());
    const card = firstCardOf(store);
    assert.equal(await store.ruleAction(card.id, "archive"), "persisted");
    const receipt = await store.report(record());
    assert.equal(receipt.candidate, undefined);
    assert.equal(firstCardOf(store).status, "archived");
  });

  it("被驳回的卡攒够复现次数才退回候选", async () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log, { reviveThreshold: 2 });
    await store.report(record());
    const card = firstCardOf(store);
    assert.equal(await store.ruleAction(card.id, "reject"), "persisted");
    const first = await store.report(record({ detail: "复现一次" }));
    assert.equal(first.candidate, undefined);
    assert.equal(firstCardOf(store).status, "rejected");
    const second = await store.report(record({ detail: "复现两次" }));
    assert.equal(second.candidate?.status, "candidate");
    assert.equal(firstCardOf(store).status, "candidate");
  });

  it("衰减写不进去时不报降级数", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, {
      demoteThreshold: 1,
      demoteMinSamples: 1,
      demoteRatio: 1,
    });
    await store.report(record());
    const card = firstCardOf(store);
    assert.equal(await store.ruleAction(card.id, "arm"), "persisted");
    await store.settleAccount({
      project: "p1",
      violated: new Set(),
      passed: new Set([card.id]),
      sessionId: "s1",
    });
    await store.report(record({ detail: "先留一条违规" }));
    store.configure({ demoteRatio: 0.5 });
    rules.saveMode = "rejected";
    assert.deepEqual(await store.runDecay(), { demoted: 0, undeterminable: 0 });
    assert.equal(firstCardOf(store).status, "armed");
  });
});

describe("读数与写盘边角", () => {
  it("阈值与正文上限按构造值读回，规则库可读性跟着端口走", () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, {
      promoteThreshold: 7,
      maxStatementChars: 9,
    });
    assert.equal(store.threshold(), 7);
    assert.equal(store.maxStatementChars(), 9);
    assert.equal(store.policy().demoteThreshold, 3);
    const share = store.policy().demoteRatio;
    store.configure({});
    assert.equal(store.policy().demoteRatio, share);
    assert.equal(store.rulesReadable(), true);
    rules.usable = false;
    assert.equal(store.rulesReadable(), false);
  });

  it("规则卡容量超限时按状态淘汰，流水不受该上限约束", async () => {
    const { rows, log } = memoryLessons();
    const rules = new MemoryRules();
    const store = storeOf(rules, log);
    await store.report(record({ signature: "sig-1" }));
    clock.now += 1;
    await store.report(record({ signature: "sig-2" }));
    clock.now += 1;
    await store.report(record({ signature: "sig-3" }));
    const [first, second, third] = store.rules();
    assert.ok(first !== undefined && second !== undefined && third !== undefined);
    const bytes = Buffer.byteLength(JSON.stringify(third), "utf8");
    store.setMaxLessonsBytes(bytes * 2);
    await store.capSettled();
    assert.deepEqual(
      store.rules().map((card) => card.id),
      [second.id, third.id],
      "同档候选卡先淘汰最久未变的那张",
    );
    assert.equal(rows.length, 3, "事件流水不随规则卡容量裁剪");
  });

  it("容量上限调小后已归档与已拒绝卡先于候选卡淘汰", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log);
    await store.report(record({ signature: "sig-a" }));
    await store.report(record({ signature: "sig-b" }));
    await store.report(record({ signature: "sig-c" }));
    const [archiveMe, rejectMe, keepMe] = store.rules();
    assert.ok(archiveMe !== undefined && rejectMe !== undefined && keepMe !== undefined);
    clock.now += 10;
    await store.ruleAction(archiveMe.id, "archive");
    await store.ruleAction(rejectMe.id, "reject");
    const keptBytes =
      Buffer.byteLength(
        JSON.stringify(store.rules().find((card) => card.id === keepMe.id)),
        "utf8",
      ) + 10;
    store.setMaxLessonsBytes(keptBytes);
    await store.capSettled();
    assert.deepEqual(
      store.rules().map((card) => card.id),
      [keepMe.id],
    );
  });

  it("armed 卡是最后被淘汰的，上限为 0 时不设上限", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log);
    await store.report(record({ signature: "sig-armed" }));
    await store.report(record({ signature: "sig-cand" }));
    const [armed, cand] = store.rules();
    assert.ok(armed !== undefined && cand !== undefined);
    await store.ruleAction(armed.id, "arm");
    const armedBytes = Buffer.byteLength(
      JSON.stringify(store.rules().find((card) => card.id === armed.id)),
      "utf8",
    );
    store.setMaxLessonsBytes(armedBytes + 5);
    await store.capSettled();
    assert.deepEqual(
      store.rules().map((card) => card.id),
      [armed.id],
      "候选先被淘汰、armed 保留",
    );
    store.setMaxLessonsBytes(0);
    await store.report(record({ signature: "sig-new" }));
    await store.capSettled();
    assert.equal(store.rules().length, 2, "0 表示不设上限");
  });

  it("容量队列在写回失败时只告警，不把异常抛穿同步调用", async () => {
    const rules = new MemoryRules();
    rules.cards = [
      {
        id: "r-1",
        project: "p1",
        category: GATE_FAILURE,
        signature: "缺门禁",
        statement: "先跑门禁",
        status: "archived",
        createdAt: 1,
        updatedAt: 1,
        occurrences: 1,
        sources: ["guard"],
        violation: 0,
        suppressed: 0,
        samples: 0,
        recurrences: 0,
        evidence: [],
        origin: "manual",
      },
    ];
    rules.saveMode = "rejected";
    const store = storeOf(rules, memoryLessons().log);
    store.setMaxLessonsBytes(1);
    await store.capSettled();
    assert.equal(
      loggedText().includes("[sentinel] rule cap enforcement failed: rules not persisted"),
      true,
    );
    assert.equal(rules.cards.length, 1);
  });

  it("容量淘汰队列遇到写回抛错只告警，不挡后续队列", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log);
    await store.report(record({ signature: "sig-a" }));
    rules.saveThrows = new Error("disk full");
    store.setMaxLessonsBytes(1);
    await store.capSettled();
    assert.equal(loggedText().includes("[sentinel] rule cap enforcement failed: disk full"), true);
    rules.saveThrows = null;
    store.setMaxLessonsBytes(0);
    await store.capSettled();
    assert.equal(store.rulesReadable(), true);
  });

  it("同档同时间的卡按 id 定序淘汰，并记下淘汰条数", async () => {
    const rules = new MemoryRules();
    const card: RuleCard = {
      id: "",
      project: "p1",
      category: GATE_FAILURE,
      signature: "同签名",
      statement: "同档同时间",
      status: "candidate" as const,
      createdAt: 1,
      updatedAt: 1,
      occurrences: 1,
      sources: ["guard"],
      violation: 0,
      suppressed: 0,
      samples: 0,
      recurrences: 0,
      evidence: [],
      origin: "manual",
    };
    rules.cards = [
      { ...card, id: "b" },
      { ...card, id: "a" },
    ];
    rules.revision = 2;
    const seededBytes = Buffer.byteLength(JSON.stringify(rules.cards[0]), "utf8");
    const store = storeOf(rules, memoryLessons().log, { maxLessonsBytes: seededBytes * 2 + 200 });
    await store.report(record({ signature: "新签名" }));
    assert.equal(
      loggedText().includes("[sentinel] rule cards evicted to stay within "),
      true,
      "淘汰发生时必须告警条数",
    );
    const ids = store.rules().map((row) => row.id);
    assert.equal(ids.includes("a"), false, "同档同时间按 id 先淘汰小的");
    assert.equal(ids.includes("b"), false);
    assert.equal(ids.length, 1, "新卡保留");
  });

  it("规则库读取抛错时全面降级，不把异常抛给调用方", async () => {
    const rules = new MemoryRules();
    rules.loadError = new Error("db gone");
    const lessons = memoryLessons();
    const store = storeOf(rules, lessons.log);
    assert.deepEqual(store.rules(), []);
    assert.equal(store.rulesReadable(), false);
    assert.equal(store.pass("p1", "gate-failure", "缺门禁"), undefined);
    const receipt = await store.report(record());
    assert.deepEqual([receipt.ok, receipt.reason], [false, PERSIST_FAILED]);
    const settle = await store.settleAccount({
      project: "p1",
      violated: new Set(),
      passed: new Set(),
      sessionId: "s1",
    });
    assert.equal(settle.accounted, false);
    const candidateReceipt = await store.addCandidate(candidate());
    assert.equal(candidateReceipt.persisted, false);
    assert.deepEqual(await store.runDecay(), { demoted: 0, undeterminable: 0 });
    assert.equal(lessons.rows.length, 1, "流水照常落，只是规则卡写不进去");
    assert.equal(
      loggedText().includes(
        "[sentinel] rule rows unreadable; the rule library will not be rewritten: db gone",
      ),
      true,
    );
  });

  it("流水读写抛错时降级为空表并告警", async () => {
    const broken: LessonsLog = {
      append: (): void => {
        throw new Error("append boom");
      },
      recent: (): readonly LessonRecord[] => {
        throw new Error("read boom");
      },
      count: (): number => {
        throw new Error("count boom");
      },
    };
    const store = storeOf(new MemoryRules(), broken);
    const receipt = await store.report(record());
    assert.equal(receipt.ok, true);
    assert.deepEqual(store.recentLessons(), []);
    assert.equal(store.lessonsCount(), 0);
    const text = loggedText();
    assert.equal(text.includes("[sentinel] lesson append failed: append boom"), true);
    assert.equal(text.includes("[sentinel] lesson ledger unreadable (read boom)"), true);
    assert.equal(text.includes("[sentinel] lesson ledger unreadable (count boom)"), true);
  });

  it("已升级的卡补写目录时落盘，目录已在时不算改动", async () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log);
    const { card } = await store.addCandidate(candidate());
    assert.equal(await store.ruleAction(card.id, "arm"), "persisted");
    const filled = await store.addCandidate(candidate({ cwd: "/w" }));
    assert.equal(filled.persisted, true);
    assert.equal(firstCardOf(store).cwd, "/w");
    const again = await store.addCandidate(candidate());
    assert.equal(again.persisted, true);
    assert.equal(firstCardOf(store).cwd, "/w");
  });
});

describe("累计与写盘边角", () => {
  it("删除写回被拒时回执是持久化失败", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log);
    const { card } = await store.addCandidate(candidate());
    assert.equal(await store.ruleAction(card.id, "archive"), "persisted");
    rules.saveMode = "rejected";
    assert.equal(await store.ruleAction(card.id, "delete"), ACTION_PERSIST_FAILED);
    assert.equal(store.rules().length, 1);
  });

  it("上报时间不是有限数时按当下落库", async () => {
    const { rows, log } = memoryLessons();
    const store = storeOf(new MemoryRules(), log);
    await store.report(record({ ts: Number.NaN }));
    const [row] = rows;
    assert.ok(row !== undefined);
    assert.equal(row.ts, clock.now);
  });

  it("负数与未来时间回落到当下，lastSeenAt 保持单调", async () => {
    const { rows, log } = memoryLessons();
    const store = storeOf(new MemoryRules(), log);
    await store.report(record({ ts: -5 }));
    assert.equal(rows[0]?.ts, clock.now);
    const firstSeen = firstCardOf(store).lastSeenAt ?? 0;
    clock.now += 100;
    await store.report(record({ ts: clock.now + 999, detail: "未来时间" }));
    assert.equal(rows[1]?.ts, clock.now);
    clock.now += 100;
    await store.report(record({ ts: clock.now - 150, detail: "旧事件" }));
    assert.equal(rows[2]?.ts, clock.now - 150);
    assert.equal(firstCardOf(store).lastSeenAt, firstSeen + 100);
  });

  it("卡上时间位是 NaN 时按 0 处理，写回仍是有限时间", async () => {
    const rules = new MemoryRules();
    const store = storeOf(rules, memoryLessons().log, { promoteThreshold: 1 });
    await store.report(record());
    const id = rules.cards[0]?.id ?? "";
    await store.ruleAction(id, "arm");
    const armed = rules.cards.at(0);
    assert.ok(armed !== undefined);
    rules.cards[0] = { ...armed, lastSeenAt: Number.NaN, lastViolationAt: Number.NaN };
    clock.now += 7;
    await store.report(record({ ts: clock.now }));
    const updated = rules.cards.at(0);
    assert.ok(updated !== undefined);
    assert.equal(updated.lastSeenAt, clock.now);
    assert.equal(updated.lastViolationAt, clock.now);
  });

  it("折叠签名与原始签名不同时把原文留进证据", async () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log);
    const folded = { category: "dangerous-bash", signature: "git reset --hard" };
    await store.addCandidate(candidate(folded));
    await store.addCandidate(candidate(folded));
    const card = firstCardOf(store);
    const last = card.evidence.at(-1);
    assert.ok(last !== undefined);
    assert.equal(last.signature, "git reset --hard");
  });

  it("无批次键的候选卡累计证据时不带空键", async () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log);
    await store.addCandidate(candidate());
    await store.addCandidate(candidate({ detail: "第二次" }));
    const card = firstCardOf(store);
    const last = card.evidence.at(-1);
    assert.ok(last !== undefined);
    assert.equal(last.digestKey, undefined);
    assert.equal(card.occurrences, 2);
  });

  it("候选卡正文为空时退回稳定签名", async () => {
    const store = storeOf(new MemoryRules(), memoryLessons().log);
    const { card } = await store.addCandidate(candidate({ statement: "   " }));
    assert.equal(card.statement, card.signature);
  });
});
