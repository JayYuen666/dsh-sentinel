// test/rescue/resume-scheduler.test.ts —— 自动续跑状态机的闸门：配额、冷却、容量、挂起与快照。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  MAX_RESUMES_REASON,
  MAX_SESSIONS,
  ResumeScheduler,
  rescueKindOf,
} from "../../lib/rescue/resume-scheduler.ts";
import type { TimerDisposer } from "../../lib/rescue/resume-scheduler.ts";

/** 可推进的时钟：冷却与剩余时间都靠它，用例不碰真实时间。 */
function clockOf(start = 1000): { now: () => number; at: (ms: number) => void } {
  let value = start;
  return {
    now: () => value,
    at: (ms) => {
      value = ms;
    },
  };
}

interface TimerCapture {
  readonly disposers: TimerDisposer[];
  readonly disposed: number[];
}

function timerOf(): TimerCapture {
  const disposed: number[] = [];
  const disposers: TimerDisposer[] = [];
  for (let index = 0; index < 8; index += 1) {
    const tag = index;
    disposers.push(() => {
      disposed.push(tag);
    });
  }
  return { disposers, disposed };
}

describe("rescueKindOf：脏快照的空串回落", () => {
  it("三类原样交回，空串落回 resume", () => {
    assert.equal(rescueKindOf("resume"), "resume");
    assert.equal(rescueKindOf("continue"), "continue");
    assert.equal(rescueKindOf("unfinished"), "unfinished");
    assert.equal(rescueKindOf(""), "resume");
  });
});

describe("onFailure：入场闸门的先后顺序", () => {
  it("空会话 id 直接拒，不建记录", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    const decision = scheduler.onFailure({
      sessionId: "",
      turn: 1,
      delayMs: 100,
      cooldownMs: 0,
      maxResumes: 3,
    });
    assert.deepEqual(decision, { action: "skip", reason: "invalid-session" });
    assert.deepEqual(scheduler.stateSnapshot(), {});
  });

  it("首轮失败排一次延迟，fireAt 按注入时钟算", () => {
    const clock = clockOf(1000);
    const scheduler = new ResumeScheduler({ now: clock.now });
    const decision = scheduler.onFailure({
      sessionId: "s-1",
      turn: 4,
      delayMs: 2000,
      cooldownMs: 5000,
      maxResumes: 3,
    });
    assert.deepEqual(decision, {
      action: "schedule",
      fireAt: 3000,
      delayMs: 2000,
      chained: false,
    });
    const snapshot = scheduler.stateSnapshot();
    assert.deepEqual(snapshot["s-1"]?.pending, {
      turn: 4,
      kind: "resume",
      fireAt: 3000,
      remainingMs: 2000,
      chained: false,
    });
  });

  it("同会话已有待办时不再叠加", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({ sessionId: "s-1", turn: 1, delayMs: 10, cooldownMs: 0, maxResumes: 3 });
    const again = scheduler.onFailure({
      sessionId: "s-1",
      turn: 2,
      delayMs: 10,
      cooldownMs: 0,
      maxResumes: 3,
    });
    assert.deepEqual(again, { action: "skip", reason: "pending" });
  });

  it("配额用尽按常量拒", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({ sessionId: "s-1", turn: 1, delayMs: 10, cooldownMs: 0, maxResumes: 1 });
    scheduler.settle("s-1", "fired");
    const blocked = scheduler.onFailure({
      sessionId: "s-1",
      turn: 2,
      delayMs: 10,
      cooldownMs: 0,
      maxResumes: 1,
    });
    assert.deepEqual(blocked, { action: "skip", reason: MAX_RESUMES_REASON });
  });

  it("冷却期内拒绝并报剩余毫秒", () => {
    const clock = clockOf(0);
    const scheduler = new ResumeScheduler({ now: clock.now });
    scheduler.onFailure({
      sessionId: "s-1",
      turn: 1,
      delayMs: 0,
      cooldownMs: 5000,
      maxResumes: 3,
    });
    scheduler.settle("s-1", "fired");
    clock.at(2000);
    const blocked = scheduler.onFailure({
      sessionId: "s-1",
      turn: 2,
      delayMs: 10,
      cooldownMs: 5000,
      maxResumes: 3,
    });
    assert.deepEqual(blocked, { action: "skip", reason: "cooldown", retryAfterMs: 3000 });
  });

  it("冷却已过再排一次，计数按 kind 各记各的", () => {
    const clock = clockOf(0);
    const scheduler = new ResumeScheduler({ now: clock.now });
    scheduler.onFailure({
      sessionId: "s-1",
      turn: 1,
      delayMs: 0,
      cooldownMs: 5000,
      maxResumes: 3,
    });
    scheduler.settle("s-1", "fired");
    clock.at(9000);
    const next = scheduler.onFailure({
      sessionId: "s-1",
      turn: 2,
      kind: "continue",
      delayMs: 100,
      cooldownMs: 5000,
      maxResumes: 3,
    });
    assert.deepEqual(next, { action: "schedule", fireAt: 9100, delayMs: 100, chained: false });
    const snapshot = scheduler.stateSnapshot()["s-1"];
    assert.deepEqual(snapshot?.counts, { resume: 1, continue: 0, unfinished: 0 });
  });

  it("续跑链中段绕开冷却，延迟取两者较大的那个", () => {
    const clock = clockOf(0);
    const scheduler = new ResumeScheduler({ now: clock.now });
    scheduler.onFailure({
      sessionId: "s-1",
      turn: 1,
      delayMs: 0,
      cooldownMs: 30_000,
      maxResumes: 3,
    });
    scheduler.settle("s-1", "fired");
    const chained = scheduler.onFailure({
      sessionId: "s-1",
      turn: 2,
      delayMs: 2000,
      cooldownMs: 30_000,
      maxResumes: 3,
      chainDelayMs: 7000,
    });
    assert.deepEqual(chained, { action: "schedule", fireAt: 7000, delayMs: 7000, chained: true });
  });

  it("链延迟小于普通延迟时仍取普通延迟，chained 仍为真", () => {
    const clock = clockOf(500);
    const scheduler = new ResumeScheduler({ now: clock.now });
    const decision = scheduler.onFailure({
      sessionId: "s-1",
      turn: 1,
      delayMs: 4000,
      cooldownMs: 0,
      maxResumes: 3,
      chainDelayMs: 1000,
    });
    assert.deepEqual(decision, {
      action: "schedule",
      fireAt: 4500,
      delayMs: 4000,
      chained: true,
    });
  });
});

describe("attachTimer / cancel / settle：定时器的唯一所有者", () => {
  it("待办已不在时立刻释放交来的 disposer", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    const timer = timerOf();
    const attached = scheduler.attachTimer("s-1", timer.disposers[0]!);
    assert.equal(attached, false);
    assert.deepEqual(timer.disposed, [0]);
  });

  it("覆盖定时器时先释放旧的那一个", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    const timer = timerOf();
    scheduler.onFailure({ sessionId: "s-1", turn: 1, delayMs: 10, cooldownMs: 0, maxResumes: 3 });
    assert.equal(scheduler.attachTimer("s-1", timer.disposers[0]!), true);
    assert.equal(scheduler.attachTimer("s-1", timer.disposers[1]!), true);
    assert.deepEqual(timer.disposed, [0]);
  });

  it("交不来可调用的 disposer 时清掉待办并交回失败，避免后续按 pending 永远跳过", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({ sessionId: "s-1", turn: 1, delayMs: 10, cooldownMs: 0, maxResumes: 3 });
    assert.equal(scheduler.attachTimer("s-1", null), false);
    assert.equal(scheduler.hasPending("s-1"), false);
    const next = scheduler.onFailure({
      sessionId: "s-1",
      turn: 2,
      delayMs: 10,
      cooldownMs: 0,
      maxResumes: 3,
    });
    assert.equal(next.action, "schedule");
  });

  it("cancel 取回回合号并清掉待办，重复取消报无待办", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({ sessionId: "s-1", turn: 6, delayMs: 10, cooldownMs: 0, maxResumes: 3 });
    assert.deepEqual(scheduler.cancel("s-1"), { cancelled: true, turn: 6 });
    assert.deepEqual(scheduler.cancel("s-1"), { cancelled: false, reason: "no-pending" });
    assert.equal(scheduler.hasPending("s-1"), false);
  });

  it("settle 之后不再 dispose（定时器已经触发过）", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    const timer = timerOf();
    scheduler.onFailure({ sessionId: "s-1", turn: 1, delayMs: 10, cooldownMs: 0, maxResumes: 3 });
    scheduler.attachTimer("s-1", timer.disposers[0]!);
    assert.equal(scheduler.settle("s-1", "fired"), true);
    assert.deepEqual(timer.disposed, []);
    assert.equal(scheduler.settle("s-1", "fired"), false);
  });

  it("skipped 结算只解待办，不计配额也不入冷却", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({
      sessionId: "s-1",
      turn: 1,
      delayMs: 10,
      cooldownMs: 5000,
      maxResumes: 3,
    });
    scheduler.settle("s-1", "skipped");
    const next = scheduler.onFailure({
      sessionId: "s-1",
      turn: 2,
      delayMs: 10,
      cooldownMs: 5000,
      maxResumes: 3,
    });
    assert.equal(next.action, "schedule");
    assert.deepEqual(scheduler.stateSnapshot()["s-1"]?.counts, {
      resume: 0,
      continue: 0,
      unfinished: 0,
    });
  });

  it("空串 kind 在结算时落回 resume", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({ sessionId: "s-1", turn: 1, delayMs: 10, cooldownMs: 0, maxResumes: 3 });
    scheduler.settle("s-1", "fired");
    assert.deepEqual(scheduler.stateSnapshot()["s-1"]?.counts, {
      resume: 1,
      continue: 0,
      unfinished: 0,
    });
  });
});

describe("配额恢复：成功回合复位两类、清单闭合只复位 unfinished", () => {
  it("onSuccess 复位 resume 与 continue，不动 unfinished", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({ sessionId: "s-1", turn: 1, delayMs: 0, cooldownMs: 0, maxResumes: 5 });
    scheduler.settle("s-1", "fired");
    scheduler.onFailure({
      sessionId: "s-1",
      turn: 2,
      kind: "continue",
      delayMs: 0,
      cooldownMs: 0,
      maxResumes: 5,
    });
    scheduler.settle("s-1", "fired");
    scheduler.onFailure({
      sessionId: "s-1",
      turn: 3,
      kind: "unfinished",
      delayMs: 0,
      cooldownMs: 0,
      maxResumes: 5,
    });
    scheduler.settle("s-1", "fired");
    scheduler.onSuccess("s-1");
    assert.deepEqual(scheduler.stateSnapshot()["s-1"]?.counts, {
      resume: 0,
      continue: 0,
      unfinished: 1,
    });
  });

  it("onTodosClosed 只复位 unfinished", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({ sessionId: "s-1", turn: 1, delayMs: 0, cooldownMs: 0, maxResumes: 5 });
    scheduler.settle("s-1", "fired");
    scheduler.onFailure({
      sessionId: "s-1",
      turn: 2,
      kind: "unfinished",
      delayMs: 0,
      cooldownMs: 0,
      maxResumes: 5,
    });
    scheduler.settle("s-1", "fired");
    scheduler.onTodosClosed("s-1");
    assert.deepEqual(scheduler.stateSnapshot()["s-1"]?.counts, {
      resume: 1,
      continue: 0,
      unfinished: 0,
    });
  });

  it("未知会话的复位是 no-op", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onSuccess("ghost");
    scheduler.onTodosClosed("ghost");
    assert.deepEqual(scheduler.stateSnapshot(), {});
  });
});

describe("consumeUnfinishedQuota：与注入共享同一道闸门", () => {
  it("逐个消耗直到上限，交回 false", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    assert.equal(scheduler.consumeUnfinishedQuota("s-1", 2), true);
    assert.equal(scheduler.consumeUnfinishedQuota("s-1", 2), true);
    assert.equal(scheduler.consumeUnfinishedQuota("s-1", 2), false);
    assert.deepEqual(scheduler.stateSnapshot()["s-1"]?.counts, {
      resume: 0,
      continue: 0,
      unfinished: 2,
    });
  });

  it("上限为 0 时一次都不给", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    assert.equal(scheduler.consumeUnfinishedQuota("s-1", 0), false);
  });
});

describe("回滚：没真正用掉的名额要还回去", () => {
  it("撤销同一回合的 steer 后该回合还能再拿一次", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    assert.equal(scheduler.claimSteer("s-1", 1), true);
    scheduler.unclaimSteer("s-1", 1);
    assert.equal(scheduler.claimSteer("s-1", 1), true);
  });

  it("未知会话的回滚是 no-op", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.unclaimSteer("ghost", 1);
    scheduler.refundUnfinishedQuota("ghost");
    assert.deepEqual(scheduler.stateSnapshot(), {});
  });

  it("归还一次未用成的补跑配额后可再消耗一次", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    assert.equal(scheduler.consumeUnfinishedQuota("s-1", 2), true);
    scheduler.refundUnfinishedQuota("s-1");
    assert.equal(scheduler.consumeUnfinishedQuota("s-1", 2), true);
  });
});

describe("stateSnapshot：对外只报单一最近触发时刻", () => {
  it("三类计数求和，没有触发过时报 0", () => {
    const clock = clockOf(100);
    const scheduler = new ResumeScheduler({ now: clock.now });
    scheduler.onFailure({ sessionId: "s-1", turn: 1, delayMs: 0, cooldownMs: 0, maxResumes: 5 });
    assert.equal(scheduler.stateSnapshot()["s-1"]?.lastFireAt, 0);
    scheduler.settle("s-1", "fired");
    clock.at(700);
    scheduler.onFailure({
      sessionId: "s-1",
      turn: 2,
      kind: "continue",
      delayMs: 0,
      cooldownMs: 0,
      maxResumes: 5,
    });
    scheduler.settle("s-1", "fired");
    const snapshot = scheduler.stateSnapshot()["s-1"];
    assert.ok(snapshot !== undefined, "记录仍在快照里");
    assert.equal(snapshot.count, 2);
    assert.equal(snapshot.lastFireAt, 700);
    assert.equal(snapshot.pending, null);
  });

  it("剩余时间按注入时钟钳到 0", () => {
    const clock = clockOf(0);
    const scheduler = new ResumeScheduler({ now: clock.now });
    scheduler.onFailure({ sessionId: "s-1", turn: 1, delayMs: 50, cooldownMs: 0, maxResumes: 3 });
    clock.at(200);
    assert.equal(scheduler.stateSnapshot()["s-1"]?.pending?.remainingMs, 0);
  });

  it("链式待办在快照里带 chained", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({
      sessionId: "s-1",
      turn: 1,
      delayMs: 0,
      cooldownMs: 0,
      maxResumes: 3,
      chainDelayMs: 3000,
    });
    assert.equal(scheduler.stateSnapshot()["s-1"]?.pending?.chained, true);
  });
});

describe("disposeAll：插件停止时释放全部定时器", () => {
  it("逐条释放后清空记录", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    const timer = timerOf();
    scheduler.onFailure({ sessionId: "a", turn: 1, delayMs: 10, cooldownMs: 0, maxResumes: 3 });
    scheduler.attachTimer("a", timer.disposers[0]!);
    scheduler.onFailure({ sessionId: "b", turn: 1, delayMs: 10, cooldownMs: 0, maxResumes: 3 });
    scheduler.attachTimer("b", timer.disposers[1]!);
    scheduler.disposeAll();
    assert.deepEqual(timer.disposed, [0, 1]);
    assert.deepEqual(scheduler.stateSnapshot(), {});
    assert.equal(scheduler.hasPending("a"), false);
  });
});

describe("noteTurnHandled：旧轮重放闸门", () => {
  it("更大回合号才算新回合，同号与更小号都拒", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    assert.equal(scheduler.noteTurnHandled("s-1", 3), true);
    assert.equal(scheduler.noteTurnHandled("s-1", 3), false);
    assert.equal(scheduler.noteTurnHandled("s-1", 2), false);
    assert.equal(scheduler.noteTurnHandled("s-1", 4), true);
  });
});

describe("挂起与恢复：绝不凭空造记录", () => {
  it("suspendSession 取走待办并交回快照，之后摘掉定时器", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    const timer = timerOf();
    scheduler.onFailure({ sessionId: "s-1", turn: 2, delayMs: 500, cooldownMs: 0, maxResumes: 3 });
    scheduler.attachTimer("s-1", timer.disposers[0]!);
    const pending = scheduler.suspendSession("s-1");
    assert.deepEqual(pending, {
      turn: 2,
      kind: "resume",
      fireAt: 500,
      chained: false,
    });
    assert.deepEqual(timer.disposed, [0]);
    assert.equal(scheduler.hasPending("s-1"), false);
  });

  it("挂起中不再排新待办，避免旧快照盖掉新回合", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({ sessionId: "s-1", turn: 2, delayMs: 500, cooldownMs: 0, maxResumes: 3 });
    scheduler.suspendSession("s-1");
    assert.deepEqual(
      scheduler.onFailure({
        sessionId: "s-1",
        turn: 3,
        delayMs: 500,
        cooldownMs: 0,
        maxResumes: 3,
      }),
      { action: "skip", reason: "suspended" },
    );
  });

  it("没有记录或没有待办时交回 null", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    assert.equal(scheduler.suspendSession("ghost"), null);
    scheduler.noteTurnHandled("s-1", 1);
    assert.equal(scheduler.suspendSession("s-1"), null);
  });

  it("restorePending 保留原 fireAt，恢复后挂起标记落回", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({ sessionId: "s-1", turn: 2, delayMs: 500, cooldownMs: 0, maxResumes: 3 });
    const pending = scheduler.suspendSession("s-1");
    assert.notEqual(pending, null);
    if (pending === null) {
      return;
    }
    assert.equal(scheduler.restorePending("s-1", pending), true);
    assert.equal(scheduler.stateSnapshot()["s-1"]?.pending?.fireAt, 500);
    assert.equal(scheduler.restorePending("s-1", pending), false);
  });

  it("恢复的待办所在回合已结束时作废", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({ sessionId: "s-1", turn: 2, delayMs: 500, cooldownMs: 0, maxResumes: 3 });
    const pending = scheduler.suspendSession("s-1");
    assert.notEqual(pending, null);
    if (pending === null) {
      return;
    }
    assert.equal(scheduler.noteTurnHandled("s-1", 2), true);
    assert.equal(scheduler.restorePending("s-1", pending), false);
  });

  it("记录不在册时拒绝恢复，绝不新建记录", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    const ghost = { turn: 1, kind: "resume" as const, fireAt: 10 };
    assert.equal(scheduler.restorePending("ghost", ghost), false);
    assert.deepEqual(scheduler.stateSnapshot(), {});
  });

  it("releaseSuspended 幂等，对未知会话是 no-op", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.releaseSuspended("ghost");
    scheduler.noteTurnHandled("s-1", 1);
    scheduler.releaseSuspended("s-1");
    assert.deepEqual(scheduler.stateSnapshot()["s-1"]?.pending, null);
  });

  it("remainingMsFor 钳到 0", () => {
    const clock = clockOf(1000);
    const scheduler = new ResumeScheduler({ now: clock.now });
    assert.equal(scheduler.remainingMsFor(1400), 400);
    assert.equal(scheduler.remainingMsFor(500), 0);
  });
});

describe("容量闸门：MAX_SESSIONS 之外仍记得已烧掉的配额", () => {
  it("满员且没有空闲记录时拒绝新会话", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    for (let index = 0; index < MAX_SESSIONS; index += 1) {
      scheduler.onFailure({
        sessionId: `busy-${String(index)}`,
        turn: 1,
        delayMs: 10,
        cooldownMs: 0,
        maxResumes: 3,
      });
    }
    const rejected = scheduler.onFailure({
      sessionId: "late",
      turn: 1,
      delayMs: 10,
      cooldownMs: 0,
      maxResumes: 3,
    });
    assert.deepEqual(rejected, { action: "skip", reason: "capacity" });
  });

  it("满员时 steer 与补跑配额都不给新会话", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    for (let index = 0; index < MAX_SESSIONS; index += 1) {
      scheduler.onFailure({
        sessionId: `busy-${String(index)}`,
        turn: 1,
        delayMs: 10,
        cooldownMs: 0,
        maxResumes: 3,
      });
    }
    assert.equal(scheduler.claimSteer("late", 1), false);
    assert.equal(scheduler.consumeUnfinishedQuota("late", 3), false);
  });

  it("腾位时优先淘汰空闲记录，配额随记录一起被记住", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({ sessionId: "old", turn: 1, delayMs: 10, cooldownMs: 0, maxResumes: 5 });
    scheduler.settle("old", "fired");
    // 只填到差一格满员：old 仍是唯一空闲记录，等 fresh 到场时才触发淘汰。
    for (let index = 0; index < MAX_SESSIONS - 1; index += 1) {
      scheduler.onFailure({
        sessionId: `busy-${String(index)}`,
        turn: 1,
        delayMs: 10,
        cooldownMs: 0,
        maxResumes: 3,
      });
    }
    const admitted = scheduler.onFailure({
      sessionId: "fresh",
      turn: 1,
      delayMs: 10,
      cooldownMs: 0,
      maxResumes: 3,
    });
    assert.equal(admitted.action, "schedule");
    assert.equal(scheduler.stateSnapshot()["old"], undefined);
  });

  it("挂起中的记录不参与淘汰", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({ sessionId: "held", turn: 1, delayMs: 10, cooldownMs: 0, maxResumes: 5 });
    scheduler.suspendSession("held");
    for (let index = 0; index < MAX_SESSIONS - 1; index += 1) {
      scheduler.onFailure({
        sessionId: `busy-${String(index)}`,
        turn: 1,
        delayMs: 10,
        cooldownMs: 0,
        maxResumes: 3,
      });
    }
    scheduler.onFailure({
      sessionId: "late",
      turn: 1,
      delayMs: 10,
      cooldownMs: 0,
      maxResumes: 3,
    });
    assert.notEqual(scheduler.stateSnapshot()["held"], undefined);
  });

  it("被淘汰后仍按记忆里的配额拒，不会把闸门清零", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    scheduler.onFailure({ sessionId: "old", turn: 1, delayMs: 0, cooldownMs: 0, maxResumes: 1 });
    scheduler.settle("old", "fired");
    for (let index = 0; index < MAX_SESSIONS; index += 1) {
      scheduler.onFailure({
        sessionId: `busy-${String(index)}`,
        turn: 1,
        delayMs: 10,
        cooldownMs: 0,
        maxResumes: 3,
      });
    }
    // 腾出一格：old 的配额记忆只有在能重新登座时才读得到。
    assert.equal(scheduler.settle("busy-0", "fired"), true);
    const blocked = scheduler.onFailure({
      sessionId: "old",
      turn: 2,
      delayMs: 10,
      cooldownMs: 0,
      maxResumes: 1,
    });
    assert.deepEqual(blocked, { action: "skip", reason: MAX_RESUMES_REASON });
    assert.equal(scheduler.resumeCountOf("old"), 1, "记录被淘汰后仍读得到记忆里的续跑次数");
  });

  it("配额记忆超容量时让开正在重登座的会话", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    const fail = (sessionId: string, maxResumes = 3): ReturnType<typeof scheduler.onFailure> =>
      scheduler.onFailure({ sessionId, turn: 1, delayMs: 10, cooldownMs: 0, maxResumes });
    // 登座的会话先烧掉一次配额，随后被淘汰进记忆表，成为表里最老的一条。
    fail("reclaim", 1);
    scheduler.settle("reclaim", "fired");
    for (let index = 0; index < MAX_SESSIONS - 1; index += 1) {
      fail(`idle-${String(index)}`);
      scheduler.settle(`idle-${String(index)}`, "skipped");
    }
    // 下一个把 reclaim 挤进记忆表，自己占住最后一格。
    fail("filler");
    scheduler.settle("filler", "skipped");
    for (let index = 0; index < MAX_SESSIONS - 1; index += 1) {
      fail(`late-${String(index)}`);
      scheduler.settle(`late-${String(index)}`, "skipped");
    }
    // 记忆表已满 200 条，reclaim 排在最前；此时它重新登座，腾位不能把它自己的配额挤掉。
    assert.deepEqual(fail("reclaim", 1), { action: "skip", reason: MAX_RESUMES_REASON });
  });

  it("noteTurnHandled 在满员且腾不出位置时拒绝认领新回合", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    for (let index = 0; index < MAX_SESSIONS; index += 1) {
      scheduler.onFailure({
        sessionId: `busy-${String(index)}`,
        turn: 1,
        delayMs: 10,
        cooldownMs: 0,
        maxResumes: 3,
      });
    }
    assert.equal(scheduler.noteTurnHandled("late", 1), false);
    assert.equal(
      scheduler.noteTurnHandled("late", 1),
      false,
      "被拒的回合不能记住，重放仍按未认领处理",
    );
  });

  it("被淘汰后仍记得已处理的回合与已 steer 的回合", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    assert.equal(scheduler.noteTurnHandled("old", 5), true);
    assert.equal(scheduler.claimSteer("old", 7), true);
    for (let index = 0; index < MAX_SESSIONS - 1; index += 1) {
      scheduler.noteTurnHandled(`busy-${String(index)}`, 1);
    }
    scheduler.noteTurnHandled("fresh", 1);
    assert.equal(scheduler.stateSnapshot()["old"], undefined);
    assert.equal(scheduler.noteTurnHandled("old", 5), false);
    assert.equal(scheduler.claimSteer("old", 7), false);
  });

  it("被淘汰后冷却水位仍然挡下一轮", () => {
    const scheduler = new ResumeScheduler({ now: () => 1000 });
    assert.equal(
      scheduler.onFailure({
        sessionId: "old",
        turn: 1,
        delayMs: 0,
        cooldownMs: 10_000,
        maxResumes: 5,
      }).action,
      "schedule",
    );
    scheduler.settle("old", "fired");
    for (let index = 0; index < MAX_SESSIONS - 1; index += 1) {
      scheduler.noteTurnHandled(`busy-${String(index)}`, 1);
    }
    scheduler.noteTurnHandled("fresh", 1);
    assert.deepEqual(
      scheduler.onFailure({
        sessionId: "old",
        turn: 2,
        delayMs: 0,
        cooldownMs: 10_000,
        maxResumes: 5,
      }),
      { action: "skip", reason: "cooldown", retryAfterMs: 10_000 },
    );
  });
});

describe("时钟缺省与定时器释放失败", () => {
  it("不注入 now 时用 Date.now", () => {
    const scheduler = new ResumeScheduler();
    const decision = scheduler.onFailure({
      sessionId: "s-1",
      turn: 1,
      delayMs: 1000,
      cooldownMs: 0,
      maxResumes: 3,
    });
    assert.ok(decision.action === "schedule", "缺省时钟下也要排期");
    assert.ok(decision.fireAt > 0);
  });

  it("没有待办时挂定时器会直接释放", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    const timer = timerOf();
    assert.equal(scheduler.attachTimer("absent", timer.disposers[0]!), false);
    assert.deepEqual(timer.disposed, [0]);
    assert.equal(scheduler.attachTimer("absent", null), false);
  });

  it("旧定时器 disposer 抛错时照常换新的", () => {
    const scheduler = new ResumeScheduler({ now: () => 0 });
    const timer = timerOf();
    scheduler.onFailure({ sessionId: "s-1", turn: 1, delayMs: 10, cooldownMs: 0, maxResumes: 3 });
    scheduler.attachTimer("s-1", () => {
      throw new Error("boom");
    });
    assert.equal(scheduler.attachTimer("s-1", timer.disposers[2]!), true);
    assert.deepEqual(timer.disposed, []);
  });
});
