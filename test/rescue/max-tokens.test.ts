// test/rescue/max-tokens.test.ts —— 「这一轮被长度上限截断」的记录与消费。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { MAX_TOKENS_REASON, TURN_END } from "../../lib/rescue/event-fields.ts";
import {
  MAX_TOKENS_SESSIONS,
  MaxTokensLedger,
  isMaxTokensEnd,
} from "../../lib/rescue/max-tokens.ts";

const SESSION_ID = "s-1";
const TURN = 3;

/** 一条 `turn/end` 事件：只写本模块读的两位。 */
function turnEndOf(reason: unknown): Record<string, unknown> {
  return { type: TURN_END, data: { turn: TURN, reason } };
}

describe("isMaxTokensEnd：只认截断结束", () => {
  it("turn/end 且原因为 max-tokens 时为真", () => {
    assert.equal(isMaxTokensEnd(turnEndOf({ kind: MAX_TOKENS_REASON })), true);
  });

  it("正常完成为假", () => {
    assert.equal(isMaxTokensEnd(turnEndOf({ kind: "completed" })), false);
  });

  it("别的回合事件为假", () => {
    assert.equal(isMaxTokensEnd({ type: "turn/start", data: { turn: TURN } }), false);
  });

  it("不是对象时为假", () => {
    assert.equal(isMaxTokensEnd(undefined), false);
  });
});

describe("截断记录：一次截断只续写一次", () => {
  it("记下之后取走即删", () => {
    const ledger = new MaxTokensLedger();
    ledger.note(SESSION_ID, TURN);
    assert.equal(ledger.take(SESSION_ID), TURN);
    assert.equal(ledger.take(SESSION_ID), undefined);
  });

  it("没记过时取走为空", () => {
    assert.equal(new MaxTokensLedger().take(SESSION_ID), undefined);
  });

  it("新的截断覆盖旧的回合号", () => {
    const ledger = new MaxTokensLedger();
    ledger.note(SESSION_ID, TURN);
    ledger.note(SESSION_ID, TURN + 1);
    assert.equal(ledger.take(SESSION_ID), TURN + 1);
  });

  it("取走只影响这一场会话", () => {
    const ledger = new MaxTokensLedger();
    ledger.note(SESSION_ID, TURN);
    ledger.note("s-other", TURN + 1);
    assert.equal(ledger.take(SESSION_ID), TURN);
    assert.equal(ledger.take(SESSION_ID), undefined);
    assert.equal(ledger.take("s-other"), TURN + 1);
  });

  it("forget 清掉该会话的记录", () => {
    const ledger = new MaxTokensLedger();
    ledger.note(SESSION_ID, TURN);
    ledger.forget(SESSION_ID);
    assert.equal(ledger.take(SESSION_ID), undefined);
  });

  it("容量满时淘汰最旧的一条", () => {
    const ledger = new MaxTokensLedger();
    for (let index = 0; index <= MAX_TOKENS_SESSIONS; index += 1) {
      ledger.note(`s-${String(index)}`, index);
    }
    assert.equal(ledger.take("s-0"), undefined);
    assert.equal(ledger.take(`s-${String(MAX_TOKENS_SESSIONS)}`), MAX_TOKENS_SESSIONS);
  });
});
