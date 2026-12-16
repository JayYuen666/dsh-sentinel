// test/rescue/prefire.test.ts —— 注入前的最后一道复核：六种作废成因与放行。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { prefireCheck, providerExcluded } from "../../lib/rescue/prefire.ts";
import type { PrefireInput } from "../../lib/rescue/prefire.ts";
import { BUILTIN_BASE } from "../../lib/settings-schema.ts";
import { TURN_START } from "../../lib/rescue/event-fields.ts";

const TURN = 3;
const NOTHING: unknown = undefined;
const REASON_GONE = "agent-gone";
const NEWER_TURN = "newer-turn";

/** 一个恰好 idle、队列为空的 agent 替身。 */
function idleAgent(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { status: "idle", inject: () => NOTHING, ...over };
}

/** 复核入参：只覆盖本条用例关心的那几位。 */
function inputOf(over: Partial<PrefireInput> = {}): PrefireInput {
  return {
    agent: idleAgent(),
    config: BUILTIN_BASE,
    provider: undefined,
    turn: TURN,
    events: [],
    ...over,
  };
}

describe("prefireCheck：复核作废的六种成因", () => {
  it("agent 不是对象 → agent-gone", () => {
    assert.deepEqual(prefireCheck(inputOf({ agent: undefined })), {
      ready: false,
      reason: REASON_GONE,
    });
    assert.deepEqual(prefireCheck(inputOf({ agent: "agent" })), {
      ready: false,
      reason: REASON_GONE,
    });
  });

  it("中断恢复段被关掉 → plugin-disabled", () => {
    const verdict = prefireCheck(inputOf({ config: { ...BUILTIN_BASE, rescueEnabled: false } }));
    assert.deepEqual(verdict, { ready: false, reason: "plugin-disabled" });
  });

  it("提供方在排除表里 → provider-excluded", () => {
    const verdict = prefireCheck(
      inputOf({
        config: { ...BUILTIN_BASE, rescueProviderExcludes: [" Ark "] },
        provider: "ark",
      }),
    );
    assert.deepEqual(verdict, { ready: false, reason: "provider-excluded" });
  });

  it("agent 不在 idle → not-idle", () => {
    const verdict = prefireCheck(inputOf({ agent: idleAgent({ status: "running" }) }));
    assert.deepEqual(verdict, { ready: false, reason: "not-idle" });
  });

  it("待发队列里已经有人排话 → inbox-pending", () => {
    const nextTurn = prefireCheck(
      inputOf({ agent: idleAgent({ inbox: { nextTurn: ["m"], nextStep: [] } }) }),
    );
    assert.deepEqual(nextTurn, { ready: false, reason: "inbox-pending" });
    const nextStep = prefireCheck(
      inputOf({ agent: idleAgent({ inbox: { nextTurn: [], nextStep: ["m"] } }) }),
    );
    assert.deepEqual(nextStep, { ready: false, reason: "inbox-pending" });
  });

  it("排期之后又开了新回合 → newer-turn", () => {
    const verdict = prefireCheck(
      inputOf({ events: [{ type: TURN_START, data: { turn: TURN + 1 } }] }),
    );
    assert.deepEqual(verdict, { ready: false, reason: NEWER_TURN });
  });

  it("有 turn/start 但回合号读不出时按已换轮处理", () => {
    assert.deepEqual(prefireCheck(inputOf({ events: [{ type: TURN_START, data: {} }] })), {
      ready: false,
      reason: NEWER_TURN,
    });
    assert.deepEqual(
      prefireCheck(inputOf({ events: [{ type: TURN_START, data: { turn: "4" } }] })),
      { ready: false, reason: NEWER_TURN },
    );
  });

  it("六条判据都成立时放行", () => {
    assert.deepEqual(prefireCheck(inputOf()), { ready: true });
  });

  it("回合号与排期相同不算新回合", () => {
    const verdict = prefireCheck(inputOf({ events: [{ type: TURN_START, data: { turn: TURN } }] }));
    assert.deepEqual(verdict, { ready: true });
  });

  it("读不到会话日志时按没有更新的回合处理", () => {
    assert.deepEqual(prefireCheck(inputOf({ events: undefined })), { ready: true });
  });

  it("inbox 不是对象时不算有人排话", () => {
    const agent = idleAgent({ inbox: "x" });
    assert.deepEqual(prefireCheck(inputOf({ agent })), { ready: true });
  });

  it("判序固定：agent-gone 先于 plugin-disabled", () => {
    const verdict = prefireCheck(
      inputOf({ agent: undefined, config: { ...BUILTIN_BASE, rescueEnabled: false } }),
    );
    assert.deepEqual(verdict, { ready: false, reason: REASON_GONE });
  });
});

describe("providerExcluded：空白与大小写不敏感", () => {
  it("命中排除表", () => {
    assert.equal(
      providerExcluded({ ...BUILTIN_BASE, rescueProviderExcludes: ["ARK"] }, " ark "),
      true,
    );
  });

  it("提供方缺席或空白不算命中", () => {
    const config = { ...BUILTIN_BASE, rescueProviderExcludes: ["ark"] };
    assert.equal(providerExcluded(config, undefined), false);
    assert.equal(providerExcluded(config, "   "), false);
  });

  it("表里没写就不排除", () => {
    assert.equal(
      providerExcluded({ ...BUILTIN_BASE, rescueProviderExcludes: ["ark"] }, "openai"),
      false,
    );
  });

  it("排除表在运行期不是数组时按未配置处理", () => {
    const config = { ...BUILTIN_BASE };
    Reflect.set(config, "rescueProviderExcludes", "ark");
    assert.equal(providerExcluded(config, "ark"), false);
    Reflect.set(config, "rescueProviderExcludes", [null, "ark"]);
    assert.equal(providerExcluded(config, "ark"), true);
  });
});
