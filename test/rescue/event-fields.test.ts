// test/rescue/event-fields.test.ts —— 会话事件的读取判据：类型、字段、待办快照与回合号。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  COMPLETED_REASON,
  MAX_TOKENS_REASON,
  OPEN_TODO_STATUSES,
  TODO_WRITE,
  TURN_END,
  TURN_START,
  directStr,
  lastTurnEndOf,
  lastTurnStartOf,
  nestedStr,
  numIn,
  openCountOf,
  openTodosOf,
  sessionIdOf,
  typeOf,
} from "../../lib/rescue/event-fields.ts";

/** 一条带 `data` 的事件替身：只造读取面用到的两层，其余键按需补。 */
function eventOf(type: string, data: Record<string, unknown>): Record<string, unknown> {
  return { type, data };
}

describe("typeOf / sessionIdOf：类型与宽松 id", () => {
  it("读得出 type，非对象或缺字段一律空串", () => {
    assert.equal(typeOf({ type: "turn/end" }), "turn/end");
    assert.equal(typeOf({ type: 7 }), "");
    assert.equal(typeOf({}), "");
    assert.equal(typeOf(undefined), "");
    assert.equal(typeOf("turn/end"), "");
  });

  it("会话 id 接受数值，读不到时空串", () => {
    assert.equal(sessionIdOf({ id: "s-1" }), "s-1");
    assert.equal(sessionIdOf({ id: 42 }), "42");
    assert.equal(sessionIdOf({}), "");
    assert.equal(sessionIdOf(undefined), "");
    assert.equal(sessionIdOf({ id: {} }), "");
  });
});

describe("事件键与宿主契约", () => {
  it("待办快照键写死为宿主认识的那一个", () => {
    assert.equal(TODO_WRITE, "todo/write");
  });
});

describe("numIn / nestedStr / directStr：三档字段读取", () => {
  it("整数只收安全整数", () => {
    assert.equal(numIn(eventOf("turn/end", { turn: 3 }), "turn"), 3);
    assert.equal(numIn(eventOf("turn/end", { turn: 1.5 }), "turn"), undefined);
    assert.equal(numIn(eventOf("turn/end", { turn: Number.NaN }), "turn"), undefined);
    assert.equal(numIn(eventOf("turn/end", { turn: "3" }), "turn"), undefined);
    assert.equal(numIn(undefined, "turn"), undefined);
  });

  it("分组字段读 data.<group>.<key>", () => {
    const ev = eventOf("turn/end", { reason: { kind: MAX_TOKENS_REASON } });
    assert.equal(nestedStr(ev, "reason", "kind"), MAX_TOKENS_REASON);
    assert.equal(nestedStr(ev, "reason", "text"), undefined);
    assert.equal(nestedStr(eventOf("turn/end", {}), "reason", "kind"), undefined);
    assert.equal(nestedStr(undefined, "reason", "kind"), undefined);
  });

  it("直接字段读 data.<key>", () => {
    assert.equal(directStr(eventOf("tool/call", { name: "read" }), "name"), "read");
    assert.equal(directStr(eventOf("tool/call", { name: 1 }), "name"), undefined);
    assert.equal(directStr(eventOf("tool/call", {}), "name"), undefined);
    assert.equal(directStr(undefined, "name"), undefined);
  });
});

describe("openCountOf：待办快照的未闭合条数", () => {
  it("只数白名单里的两态", () => {
    assert.equal(OPEN_TODO_STATUSES.has("pending"), true);
    assert.equal(OPEN_TODO_STATUSES.has("in_progress"), true);
    assert.equal(OPEN_TODO_STATUSES.has("completed"), false);
    assert.equal(
      openCountOf([{ status: "pending" }, { status: "in_progress" }, { status: "completed" }]),
      2,
    );
  });

  it("未知状态不计入（未知不等于没完成）", () => {
    assert.equal(openCountOf([{ status: "cancelled" }, { status: 1 }, {}]), 0);
  });

  it("空清单是 0，非数组是 undefined", () => {
    assert.equal(openCountOf([]), 0);
    assert.equal(openCountOf(undefined), undefined);
    assert.equal(openCountOf({ todos: [] }), undefined);
  });
});

describe("openTodosOf：取最后一条 todo/write 快照", () => {
  it("后写的快照覆盖先写的", () => {
    const events = [
      eventOf(TODO_WRITE, { todos: [{ status: "pending" }, { status: "pending" }] }),
      eventOf(TURN_START, { turn: 2 }),
      eventOf(TODO_WRITE, { todos: [{ status: "pending" }, { status: "completed" }] }),
      eventOf(TURN_END, { turn: 2, reason: { kind: COMPLETED_REASON } }),
    ];
    assert.equal(openTodosOf(events), 1);
  });

  it("从未写过清单与读不到日志都回 undefined", () => {
    assert.equal(openTodosOf([eventOf(TURN_END, { turn: 1 })]), undefined);
    assert.equal(openTodosOf([]), undefined);
    assert.equal(openTodosOf(undefined), undefined);
  });

  it("最后一条快照的载荷不可用时回 undefined，不退回上一条", () => {
    const events = [
      eventOf(TODO_WRITE, { todos: [{ status: "pending" }] }),
      eventOf(TODO_WRITE, { todos: "broken" }),
    ];
    assert.equal(openTodosOf(events), undefined);
  });
});

describe("lastTurnEndOf / lastTurnStartOf：倒扫最后一个回合位", () => {
  it("回合终态取最后一条，缺 turn 时保持 undefined", () => {
    assert.deepEqual(
      lastTurnEndOf([
        eventOf(TURN_END, { turn: 1, reason: { kind: COMPLETED_REASON } }),
        eventOf(TURN_END, { turn: 2, reason: { kind: MAX_TOKENS_REASON } }),
      ]),
      { turn: 2, reasonKind: MAX_TOKENS_REASON },
    );
    assert.deepEqual(lastTurnEndOf([eventOf(TURN_END, {})]), { turn: undefined, reasonKind: "" });
    assert.deepEqual(
      lastTurnEndOf([
        eventOf(TURN_END, { turn: 4, reason: { kind: COMPLETED_REASON } }),
        { type: "turn/step" },
      ]),
      { turn: 4, reasonKind: COMPLETED_REASON },
    );
    assert.equal(lastTurnEndOf([]), undefined);
    assert.equal(lastTurnEndOf(undefined), undefined);
  });

  it("回合开始取最后一条 turn/start", () => {
    const events = [
      eventOf(TURN_START, { turn: 1 }),
      eventOf(TURN_END, { turn: 1, reason: { kind: COMPLETED_REASON } }),
      eventOf(TURN_START, { turn: 2 }),
    ];
    assert.equal(lastTurnStartOf(events), 2);
    assert.equal(lastTurnStartOf([eventOf(TURN_END, { turn: 1 })]), undefined);
    assert.equal(lastTurnStartOf([]), undefined);
    assert.equal(lastTurnStartOf(undefined), undefined);
  });
});
