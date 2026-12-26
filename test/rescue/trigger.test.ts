// test/rescue/trigger.test.ts —— 三条事件入口的接线语义：失败续跑、截断续写、待办核对。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

import type { UserMessage } from "@deepseek-ai/dsh-llm";
import { fieldOf } from "@jayyuen66/dsh-plugin-shared/tool";
import { BUILTIN_BASE } from "../../lib/settings-schema.ts";
import { COMPLETED_REASON, MAX_TOKENS_REASON, TURN_END } from "../../lib/rescue/event-fields.ts";
import { MaxTokensLedger } from "../../lib/rescue/max-tokens.ts";
import { RESCUE_MESSAGES } from "../../lib/rescue/messages.ts";
import { ResumeScheduler } from "../../lib/rescue/resume-scheduler.ts";
import type { RescueLog, RescueRuntime } from "../../lib/rescue/trigger.ts";
import type { LessonSignal } from "../../lib/lessons/signal-report.ts";
import {
  MAX_SUSPENDED,
  continueMaxTokens,
  rescueMessageOf,
  resumeAfterReconnect,
  scheduleInjection,
  wireRescue,
} from "../../lib/rescue/trigger.ts";
import type { UnfinishedSummary } from "../../lib/rescue/unfinished.ts";

const MESSAGES = RESCUE_MESSAGES.zh;
const PLUGIN_DISABLED = "plugin-disabled";
const SESSION_ID = "s-1";
const TURN = 3;
const AGENT_ERROR = "agent/error";
const AGENT_STATUS = "agent/status";
const AGENT_TURN_STOPPING = "agent/turn-stopping";
const SESSION_EVENT = "session/event";
const SESSION_DISPOSED = "session/disposed";
const REQUEST_FINISH = "agent/request-finish";
const SENTINEL_RESCUE_KIND = "sentinel-rescue";
const SUMMARY_LIMIT = 120;
/** 失败文案与限速文案：多处引用，写一处。 */
const SOCKET_HANG_UP = "socket hang up";
const RATE_LIMIT_MESSAGE = "rate limit";
const ABSENT_DISPOSER: unknown = undefined;

interface CaptureOptions {
  readonly unfinished?: UnfinishedSummary;
  readonly events?: unknown[];
  readonly config?: typeof BUILTIN_BASE;
  readonly reportLesson?: (signal: LessonSignal) => void;
  readonly cwdOf?: (session: unknown) => string | undefined;
}

interface Rig {
  readonly runtime: RescueRuntime;
  readonly lines: string[];
  readonly signals: LessonSignal[];
  readonly followups: UserMessage[];
  /** 已送出（flush）的待办检查正文，按顺序。 */
  readonly flushed: string[];
  /** steer 模式送出的消息。 */
  readonly steered: UserMessage[];
  /** 被显式清掉的会话 id。 */
  readonly cleared: string[];
  readonly timers: (() => void)[];
  readonly delays: number[];
  readonly events: unknown[];
  readonly agent: {
    session: unknown;
    status: string;
    followup: (message: UserMessage) => void;
    steer: (message: UserMessage) => void;
  };
}

/** 事件面替身：`session` 只要 id，`followup` 收注入消息。 */
function rigOf(options: CaptureOptions = {}): Rig {
  const lines: string[] = [];
  const signals: LessonSignal[] = [];
  const followups: UserMessage[] = [];
  const timers: (() => void)[] = [];
  const delays: number[] = [];
  const steered: UserMessage[] = [];
  const events = options.events ?? [];
  const log: RescueLog = {
    info: (message) => {
      lines.push(`info ${message}`);
    },
    warn: (message) => {
      lines.push(`warn ${message}`);
    },
    error: (message) => {
      lines.push(`error ${message}`);
    },
  };
  const agent = {
    session: { id: SESSION_ID },
    status: "idle",
    followup: (message: UserMessage) => {
      followups.push(message);
    },
    steer: (message: UserMessage) => {
      steered.push(message);
    },
  };
  const flushed: string[] = [];
  const cleared: string[] = [];
  const pending = new Map<string, string>();
  const runtime: RescueRuntime = {
    config: () => options.config ?? BUILTIN_BASE,
    messages: () => MESSAGES,
    log,
    scheduler: new ResumeScheduler({ now: () => 0 }),
    maxTokens: new MaxTokensLedger(),
    timeout: (callback, delayMs) => {
      timers.push(callback);
      delays.push(delayMs);
      return () => {
        const at = timers.indexOf(callback);
        if (at !== -1) {
          timers.splice(at, 1);
        }
      };
    },
    eventsOf: () => events,
    unfinishedOf: () => options.unfinished ?? { source: "none", count: 0, items: [] },
    checks: {
      compose: (sessionId, fingerprint, text) => {
        pending.set(`${sessionId}\u0000${fingerprint}`, text);
      },
      clear: (sessionId) => {
        cleared.push(sessionId);
        for (const key of pending.keys()) {
          if (key.startsWith(`${sessionId}\u0000`)) {
            pending.delete(key);
          }
        }
      },
      flush: (sessionId) => {
        const texts: string[] = [];
        for (const [key, text] of pending) {
          if (key.startsWith(`${sessionId}\u0000`)) {
            texts.push(text);
            pending.delete(key);
          }
        }
        if (texts.length === 0) {
          return false;
        }
        flushed.push(texts.join("\n"));
        return true;
      },
    },
    reportLesson:
      options.reportLesson ??
      ((signal: LessonSignal): void => {
        signals.push(signal);
      }),
    ...(options.cwdOf === undefined ? {} : { cwdOf: options.cwdOf }),
    retries: new Map<string, number>(),
    suspended: new Map(),
  };
  return {
    runtime,
    lines,
    signals,
    followups,
    flushed,
    steered,
    cleared,
    timers,
    delays,
    events,
    agent,
  };
}

function textOf(message: UserMessage): string {
  const [block] = message.content;
  return block?.type === "text" ? block.text : "";
}

function endedTurnOf(reasonKind: string): Record<string, unknown> {
  return { type: TURN_END, data: { turn: TURN, reason: { kind: reasonKind } } };
}

/** 折叠态摘要：官方 `MessageSource` 的 notice 形才有 `summary`，这里按形状读。 */
function noticeSummaryOf(message: UserMessage): string {
  const summary = fieldOf(message.source, "summary");
  return typeof summary === "string" ? summary : "";
}

/** 抓 `ctx.on` 的监听器，便于逐条手动派发。 */
function bindingOf(rig: Rig): {
  readonly listeners: Map<string, (...args: never[]) => unknown>;
  readonly host: {
    on: (event: string, listener: (...args: never[]) => unknown) => () => void;
    effect: () => void;
  };
} {
  const listeners = new Map<string, (...args: never[]) => unknown>();
  const host = {
    on: (event: string, listener: (...args: never[]) => unknown): (() => void) => {
      listeners.set(event, listener);
      return () => {
        listeners.delete(event);
      };
    },
    effect: (): void => undefined,
  };
  wireRescue(host, rig.runtime);
  return { listeners, host };
}

function fire(
  listeners: Map<string, (...args: never[]) => unknown>,
  event: string,
  ...args: unknown[]
): void {
  const listener = listeners.get(event) ?? ((): void => undefined);
  Reflect.apply(listener, undefined, args);
}

describe("wireRescue：订阅六路，含 turn-stopping", () => {
  it("六路都在", () => {
    const { listeners } = bindingOf(rigOf());
    assert.deepEqual([...listeners.keys()].toSorted(), [
      AGENT_ERROR,
      REQUEST_FINISH,
      AGENT_STATUS,
      AGENT_TURN_STOPPING,
      SESSION_DISPOSED,
      SESSION_EVENT,
    ]);
  });

  it("turn-stopping 留给 steer 模式；失败回合仍由 agent/error 处理", () => {
    const { listeners } = bindingOf(rigOf());
    assert.equal(listeners.has(AGENT_TURN_STOPPING), true);
    assert.equal(listeners.has(AGENT_ERROR), true);
  });

  it("session/disposed 读不出会话 id 时什么都不清理", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    rig.runtime.maxTokens.note(SESSION_ID, TURN);
    assert.doesNotThrow(() => {
      fire(listeners, SESSION_DISPOSED, {});
    });
    assert.equal(rig.runtime.maxTokens.take(SESSION_ID), TURN, "没有 id 时不动别的会话");
  });

  it("订阅不返还撤除面时不登记 effect", () => {
    let effects = 0;
    wireRescue(
      {
        on: () => ABSENT_DISPOSER,
        effect: () => {
          effects += 1;
        },
      },
      rigOf().runtime,
    );
    assert.equal(effects, 0);
  });

  it("宿主不给 on 时什么都不做", () => {
    assert.doesNotThrow(() => {
      wireRescue({}, rigOf().runtime);
    });
  });

  it("某一路订阅抛错只降级那一路，其余照常绑定", () => {
    const rig = rigOf();
    const bound: string[] = [];
    assert.doesNotThrow(() => {
      wireRescue(
        {
          on: (event) => {
            bound.push(event);
            if (event === AGENT_ERROR) {
              throw new Error("subscribe boom");
            }
            return (): void => {
              /* 撤除订阅不需要动作 */
            };
          },
          effect: (): void => {
            /* 没有需要随卸载撤除的东西 */
          },
        },
        rig.runtime,
      );
    });
    assert.deepEqual(bound.toSorted(), [
      AGENT_ERROR,
      REQUEST_FINISH,
      AGENT_STATUS,
      AGENT_TURN_STOPPING,
      SESSION_DISPOSED,
      SESSION_EVENT,
    ]);
    assert.ok(rig.lines.some((line) => line.includes("rescue subscribe failed (agent/error)")));
  });

  it("没有 effect 钩子时告警监听器留在宿主上", () => {
    const rig = rigOf();
    wireRescue(
      {
        on: () => (): void => {
          /* 撤除订阅不需要动作 */
        },
      },
      rig.runtime,
    );
    assert.ok(rig.lines.some((line) => line.includes("rescue listeners have no effect hook")));
  });

  it("effect 登记抛错只记日志", () => {
    const rig = rigOf();
    assert.doesNotThrow(() => {
      wireRescue(
        {
          on: () => (): void => {
            /* 撤除订阅不需要动作 */
          },
          effect: () => {
            throw new Error("effect boom");
          },
        },
        rig.runtime,
      );
    });
    assert.ok(rig.lines.some((line) => line.includes("rescue effect registration failed")));
  });

  it("会话释放时忘掉截断记录", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    rig.runtime.maxTokens.note(SESSION_ID, TURN);
    fire(listeners, SESSION_DISPOSED, { id: SESSION_ID });
    assert.equal(rig.runtime.maxTokens.take(SESSION_ID), undefined);
  });
});

describe("scheduleInjection：复核与定时器失败都结算", () => {
  it("复核抛错时结算为跳过并记录", () => {
    const rig = rigOf();
    const runtime: RescueRuntime = {
      ...rig.runtime,
      eventsOf: () => {
        throw new Error("events boom");
      },
    };
    assert.equal(
      scheduleInjection(runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      true,
    );
    assert.doesNotThrow(() => {
      rig.timers[0]?.();
    });
    assert.ok(rig.lines.some((line) => line.includes("rescue pre-fire check failed")));
    assert.equal(rig.runtime.scheduler.hasPending(SESSION_ID), false);
  });

  it("定时器注册抛错时结算为跳过并记录", () => {
    const rig = rigOf();
    const runtime: RescueRuntime = {
      ...rig.runtime,
      timeout: () => {
        throw new Error("timer boom");
      },
    };
    assert.equal(
      scheduleInjection(runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      false,
    );
    assert.ok(rig.lines.some((line) => line.includes("rescue timer registration failed")));
    assert.equal(rig.runtime.scheduler.hasPending(SESSION_ID), false);
  });

  it("定时器不交回撤除器时也结算为跳过并记录", () => {
    const rig = rigOf();
    const runtime: RescueRuntime = {
      ...rig.runtime,
      timeout: (): undefined => undefined,
    };
    assert.equal(
      scheduleInjection(runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      false,
    );
    assert.ok(rig.lines.some((line) => line.includes("no-timer")));
    assert.equal(rig.runtime.scheduler.hasPending(SESSION_ID), false);
  });
});

describe("agent/error：可恢复才排一次重激发", () => {
  it("瞬时失败排上续跑注入并上报经验信号", () => {
    const rig = rigOf({ cwdOf: () => "/work/demo" });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_ERROR, {
      agent: rig.agent,
      turn: TURN,
      error: { failure: { code: "ECONNRESET", message: SOCKET_HANG_UP } },
    });
    assert.equal(rig.timers.length, 1);
    assert.equal(rig.delays[0], BUILTIN_BASE.rescueResumeDelayMs);
    assert.ok(rig.lines.some((line) => line.includes("rescue injection scheduled")));
    assert.deepEqual(rig.signals, [
      {
        category: "transient-failure",
        cwd: "/work/demo",
        sessionId: SESSION_ID,
        signature: "connection: ECONNRESET",
        detail: "connection: ECONNRESET (ECONNRESET): socket hang up",
      },
    ]);
  });

  it("只有错误码或只有消息的失败照常拼出证据", () => {
    const codeOnly = rigOf();
    const codeBinding = bindingOf(codeOnly);
    fire(codeBinding.listeners, AGENT_ERROR, {
      agent: codeOnly.agent,
      turn: TURN,
      error: { failure: { code: "SERVER" } },
    });
    const [codeSignal] = codeOnly.signals;
    assert.ok(codeSignal !== undefined);
    assert.equal(codeSignal.signature, "transient-code: SERVER");
    assert.equal(codeSignal.detail, "transient-code: SERVER (SERVER)");
    const textOnly = rigOf();
    const textBinding = bindingOf(textOnly);
    fire(textBinding.listeners, AGENT_ERROR, {
      agent: textOnly.agent,
      turn: TURN,
      error: { failure: { message: RATE_LIMIT_MESSAGE } },
    });
    const [textSignal] = textOnly.signals;
    assert.ok(textSignal !== undefined);
    assert.equal(textSignal.signature, "rate-limit-text");
    assert.equal(textSignal.detail, `rate-limit-text: ${RATE_LIMIT_MESSAGE}`);
  });

  it("经验上报回调抛错只落日志，不挡住续跑", () => {
    const rig = rigOf({
      reportLesson: () => {
        throw new Error("bus boom");
      },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_ERROR, {
      agent: rig.agent,
      turn: TURN,
      error: { failure: { code: "ECONNRESET", message: SOCKET_HANG_UP } },
    });
    assert.equal(rig.timers.length, 1);
    assert.ok(
      rig.lines.some((line) => line.includes("rescue lesson report failed: Error: bus boom")),
    );
  });

  it("到点复核通过才真的发出去", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_ERROR, {
      agent: rig.agent,
      turn: TURN,
      error: { failure: { code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE } },
    });
    for (const timer of rig.timers) {
      timer();
    }
    assert.equal(rig.followups.length, 1);
    for (const followup of rig.followups) {
      assert.equal(textOf(followup), MESSAGES.resumeText);
    }
  });

  it("同一条失败链上的第二次续跑按 chainResumeDelay 退避", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    const error = {
      agent: rig.agent,
      turn: TURN,
      error: { failure: { code: "ECONNRESET", message: SOCKET_HANG_UP } },
    };
    fire(listeners, AGENT_ERROR, error);
    const [first] = rig.timers;
    assert.ok(first !== undefined);
    first();
    fire(listeners, AGENT_ERROR, error);
    assert.equal(rig.delays.length, 2);
    assert.equal(rig.delays[1], BUILTIN_BASE.rescueChainResumeDelayMs);
  });

  it("不可恢复的失败只落一行跳过日志", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_ERROR, {
      agent: rig.agent,
      turn: TURN,
      error: { failure: { code: "AUTH", message: "invalid key" } },
    });
    assert.equal(rig.timers.length, 0);
    assert.ok(rig.lines.some((line) => line.includes("permanent-code: AUTH")));
  });

  it("载荷不合格时不动", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_ERROR, { turn: TURN });
    assert.equal(rig.timers.length, 0);
    assert.deepEqual(rig.lines, []);
  });

  it("中断恢复段关闭时失败不排续跑并记跳过日志", () => {
    const rig = rigOf({ config: { ...BUILTIN_BASE, rescueEnabled: false } });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_ERROR, {
      agent: rig.agent,
      turn: TURN,
      error: { failure: { code: "ECONNRESET", message: SOCKET_HANG_UP } },
    });
    assert.equal(rig.timers.length, 0);
    assert.ok(rig.lines.some((line) => line.includes(PLUGIN_DISABLED)));
  });
});

describe("session/event 与 continueMaxTokens：记录与消费分开", () => {
  it("截断事件记一笔，idle 时消费并排续写", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    fire(listeners, SESSION_EVENT, rig.agent.session, endedTurnOf(MAX_TOKENS_REASON));
    assert.equal(continueMaxTokens(rig.runtime, SESSION_ID, rig.agent), true);
    assert.equal(rig.timers.length, 1);
    assert.equal(rig.delays[0], BUILTIN_BASE.rescueContinueDelayMs);
    assert.equal(rig.signals.length, 1);
    const [signal] = rig.signals;
    assert.ok(signal !== undefined);
    assert.equal(signal.category, "max-tokens");
    assert.equal(signal.signature, "max-tokens");
    assert.equal(signal.detail, `turn ${String(TURN)} ended at max-tokens`);
  });

  it("同一笔截断只排一次", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    fire(listeners, SESSION_EVENT, rig.agent.session, endedTurnOf(MAX_TOKENS_REASON));
    assert.equal(continueMaxTokens(rig.runtime, SESSION_ID, rig.agent), true);
    assert.equal(continueMaxTokens(rig.runtime, SESSION_ID, rig.agent), false);
    assert.equal(rig.timers.length, 1);
  });

  it("没有截断记录时消费不成立", () => {
    const rig = rigOf();
    assert.equal(continueMaxTokens(rig.runtime, SESSION_ID, rig.agent), false);
    assert.equal(rig.timers.length, 0);
  });

  it("迟到事件缺席时用 idle 给的回合号续写", () => {
    const rig = rigOf();
    assert.equal(continueMaxTokens(rig.runtime, SESSION_ID, rig.agent, TURN + 1), true);
    assert.equal(rig.timers.length, 1);
  });

  it("中断恢复段关闭时截断续写不排期并清掉记录", () => {
    const rig = rigOf({ config: { ...BUILTIN_BASE, rescueEnabled: false } });
    rig.runtime.maxTokens.note(SESSION_ID, TURN);
    assert.equal(continueMaxTokens(rig.runtime, SESSION_ID, rig.agent), false);
    assert.equal(rig.timers.length, 0);
    assert.equal(rig.runtime.maxTokens.take(SESSION_ID), undefined);
    assert.ok(rig.lines.some((line) => line.includes(PLUGIN_DISABLED)));
  });

  it("别的结束原因不记录", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    fire(listeners, SESSION_EVENT, rig.agent.session, endedTurnOf(COMPLETED_REASON));
    assert.equal(rig.runtime.maxTokens.take(SESSION_ID), undefined);
  });

  it("续写注入带的是续写文案", () => {
    assert.equal(textOf(rescueMessageOf(MESSAGES, "continue")), MESSAGES.continueText);
  });
});

describe("agent/status：只在 idle 上核对清单", () => {
  it("成功且空闲、还有未闭合项时按未完成延迟排期", () => {
    const rig = rigOf({
      events: [endedTurnOf(COMPLETED_REASON)],
      unfinished: { source: "timeline", count: 2, items: ["甲", "乙"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_STATUS, { agent: rig.agent, status: "idle" });
    assert.equal(rig.timers.length, 1);
    assert.equal(rig.delays[0], BUILTIN_BASE.rescueUnfinishedDelayMs);
    const [timer] = rig.timers;
    assert.ok(timer !== undefined);
    timer();
    assert.equal(rig.flushed.length, 1);
    const recorded = rig.flushed.join("\n");
    assert.equal(recorded.includes("甲"), true);
    assert.equal(recorded.includes("乙"), true);
    assert.ok(rig.lines.some((line) => line.includes("rescue todo list still has 2")));
    assert.deepEqual(rig.signals, [
      {
        category: "unfinished-turn",
        cwd: undefined,
        sessionId: SESSION_ID,
        signature: "unfinished-turn",
        detail: `turn ${String(TURN)} ended with 2 open item(s)`,
      },
    ]);
  });

  it("中断恢复段关闭时待办核对直接清掉待发检查", () => {
    const rig = rigOf({
      config: { ...BUILTIN_BASE, rescueEnabled: false },
      events: [endedTurnOf(COMPLETED_REASON)],
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_STATUS, { agent: rig.agent, status: "idle" });
    assert.equal(rig.timers.length, 0);
    assert.deepEqual(rig.cleared, [SESSION_ID]);
  });

  it("待办清单注入到点前被关掉时撤掉队列里的待发检查", () => {
    const config = { ...BUILTIN_BASE };
    const rig = rigOf({
      config,
      events: [endedTurnOf(COMPLETED_REASON)],
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_STATUS, { agent: rig.agent, status: "idle" });
    assert.equal(rig.timers.length, 1);
    config.rescueEnabled = false;
    const [timer] = rig.timers;
    assert.ok(timer !== undefined);
    timer();
    assert.ok(rig.cleared.includes(SESSION_ID));
    assert.ok(rig.lines.some((line) => line.includes(PLUGIN_DISABLED)));
  });

  it("rescueResumeOnOpenTodos 关闭时只发检查、不排未完成注入", () => {
    const rig = rigOf({
      config: { ...BUILTIN_BASE, rescueResumeOnOpenTodos: false },
      events: [endedTurnOf(COMPLETED_REASON)],
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_STATUS, { agent: rig.agent, status: "idle" });
    assert.equal(rig.timers.length, 0);
    assert.equal(rig.flushed.length, 1);
  });

  it("steer 模式在 turn-stopping 同回合插话，idle 不再排 followup", () => {
    const rig = rigOf({
      config: { ...BUILTIN_BASE, rescueUnfinishedSteerMode: true },
      events: [endedTurnOf(COMPLETED_REASON)],
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_TURN_STOPPING, { agent: rig.agent, turn: TURN });
    assert.equal(rig.steered.length, 1);
    assert.equal(textOf(rig.steered[0]!), MESSAGES.steerUnfinishedText);
    fire(listeners, AGENT_STATUS, { agent: rig.agent, status: "idle" });
    assert.equal(rig.timers.length, 0, "steer 已经处理过，不能再排一条 followup");
    assert.equal(rig.flushed.length, 0);
  });

  it("待办排期被闸门拒绝时仍把合成检查发出去", () => {
    const rig = rigOf({
      events: [endedTurnOf(COMPLETED_REASON)],
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const runtime = { ...rig.runtime };
    delete runtime.timeout;
    const { listeners } = bindingOf({ ...rig, runtime });
    fire(listeners, AGENT_STATUS, { agent: rig.agent, status: "idle" });
    assert.equal(rig.flushed.length, 1, "没有定时器时不能把待办检查一起吞掉");
    assert.equal(rig.timers.length, 0);
  });

  it("turn-stopping 载荷不是记录时不动", () => {
    const rig = rigOf({
      config: { ...BUILTIN_BASE, rescueUnfinishedSteerMode: true },
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_TURN_STOPPING, 7);
    assert.equal(rig.steered.length, 0);
  });

  it("turn-stopping 缺 steer 入口时不插话", () => {
    const rig = rigOf({
      config: { ...BUILTIN_BASE, rescueUnfinishedSteerMode: true },
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_TURN_STOPPING, {
      agent: { session: { id: SESSION_ID }, followup: rig.agent.followup },
      turn: TURN,
    });
    assert.equal(rig.steered.length, 0);
  });

  it("turn-stopping 回合号非法时不插话", () => {
    const rig = rigOf({
      config: { ...BUILTIN_BASE, rescueUnfinishedSteerMode: true },
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_TURN_STOPPING, { agent: rig.agent, turn: "3" });
    assert.equal(rig.steered.length, 0);
  });

  it("steer 开关关闭时 turn-stopping 不插话", () => {
    const rig = rigOf({
      config: { ...BUILTIN_BASE, rescueUnfinishedSteerMode: true, rescueResumeOnOpenTodos: false },
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_TURN_STOPPING, { agent: rig.agent, turn: TURN });
    assert.equal(rig.steered.length, 0);
  });

  it("会话 id 读不出时 turn-stopping 不插话", () => {
    const rig = rigOf({
      config: { ...BUILTIN_BASE, rescueUnfinishedSteerMode: true },
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_TURN_STOPPING, {
      agent: { ...rig.agent, session: { id: "" } },
      turn: TURN,
    });
    assert.equal(rig.steered.length, 0);
  });

  it("已有待办在等时 turn-stopping 不再叠加", () => {
    const rig = rigOf({
      config: { ...BUILTIN_BASE, rescueUnfinishedSteerMode: true },
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    assert.equal(
      scheduleInjection(rig.runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      true,
    );
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_TURN_STOPPING, { agent: rig.agent, turn: TURN });
    assert.equal(rig.steered.length, 0);
  });

  it("没有未闭合项时 turn-stopping 不插话", () => {
    const rig = rigOf({ config: { ...BUILTIN_BASE, rescueUnfinishedSteerMode: true } });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_TURN_STOPPING, { agent: rig.agent, turn: TURN });
    assert.equal(rig.steered.length, 0);
  });

  it("同一回合只允许 steer 一次", () => {
    const rig = rigOf({
      config: { ...BUILTIN_BASE, rescueUnfinishedSteerMode: true },
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_TURN_STOPPING, { agent: rig.agent, turn: TURN });
    fire(listeners, AGENT_TURN_STOPPING, { agent: rig.agent, turn: TURN });
    assert.equal(rig.steered.length, 1);
  });

  it("补跑配额用尽时 turn-stopping 不插话", () => {
    const rig = rigOf({
      config: { ...BUILTIN_BASE, rescueUnfinishedSteerMode: true, rescueMaxUnfinished: 0 },
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_TURN_STOPPING, { agent: rig.agent, turn: TURN });
    assert.equal(rig.steered.length, 0);
  });

  it("steer 抛错时只记日志，不把回合打崩", () => {
    const rig = rigOf({
      config: { ...BUILTIN_BASE, rescueUnfinishedSteerMode: true },
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    rig.agent.steer = (): void => {
      throw new Error("steer boom");
    };
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_TURN_STOPPING, { agent: rig.agent, turn: TURN });
    assert.equal(
      rig.lines.some((line) => line.includes("rescue steer failed: Error: steer boom")),
      true,
    );
  });

  it("清单已闭合时清掉待办", () => {
    const rig = rigOf({ events: [endedTurnOf(COMPLETED_REASON)] });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_STATUS, { agent: rig.agent, status: "idle" });
    assert.deepEqual(rig.cleared, [SESSION_ID]);
    assert.equal(rig.flushed.length, 0);
  });

  it("还在跑时不核对", () => {
    // 结束事件先落盘：否则判据会先被「还没收到 turn/end」挡下，删掉 idle 守卫这条用例也不会红。
    const rig = rigOf({
      events: [endedTurnOf(COMPLETED_REASON)],
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_STATUS, { agent: rig.agent, status: "running" });
    assert.equal(rig.flushed.length, 0);
    assert.equal(rig.cleared.length, 0);
  });

  it("同一回合只核对一次", () => {
    const rig = rigOf({
      events: [endedTurnOf(COMPLETED_REASON)],
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_STATUS, { agent: rig.agent, status: "idle" });
    fire(listeners, AGENT_STATUS, { agent: rig.agent, status: "idle" });
    assert.equal(rig.timers.length, 1);
    const [timer] = rig.timers;
    assert.ok(timer !== undefined);
    timer();
    assert.equal(rig.flushed.length, 1);
  });

  it("失败结束的回合不按成功处理", () => {
    const rig = rigOf({
      events: [endedTurnOf("error")],
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_STATUS, { agent: rig.agent, status: "idle" });
    assert.equal(rig.flushed.length, 0);
    assert.equal(rig.cleared.length, 0);
  });
});

describe("rescueMessageOf：注入消息的形状", () => {
  it("带本包的 source 与一行摘要", () => {
    const message = rescueMessageOf(MESSAGES, "resume");
    assert.equal(message.source.kind, SENTINEL_RESCUE_KIND);
    assert.equal(message.source.form, "notice");
    assert.equal(noticeSummaryOf(message), MESSAGES.resumeNoticeSummary);
  });

  it("摘要不超过官方上限", () => {
    for (const kind of ["resume", "continue", "unfinished"] as const) {
      const message = rescueMessageOf(MESSAGES, kind);
      assert.ok(noticeSummaryOf(message).length <= SUMMARY_LIMIT);
    }
  });
});

describe("wireRescue：撤除", () => {
  it("effect 收到标签，撤除时四路一起摘掉", () => {
    const rig = rigOf();
    const disposed: string[] = [];
    let label = "";
    wireRescue(
      {
        on: (event) => () => {
          disposed.push(event);
        },
        effect: (factory, name) => {
          label = name;
          factory()();
        },
      },
      rig.runtime,
    );
    assert.equal(label, "sentinel: rescue events");
    assert.deepEqual(disposed.toSorted(), [
      AGENT_ERROR,
      REQUEST_FINISH,
      AGENT_STATUS,
      AGENT_TURN_STOPPING,
      SESSION_DISPOSED,
      SESSION_EVENT,
    ]);
  });
});

describe("失败载荷的剥壳与读数", () => {
  it("载荷不是记录时什么都不做", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_ERROR, 7);
    assert.deepEqual(rig.lines, []);
  });

  it("cause 链上的失败也能读到", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_ERROR, {
      agent: rig.agent,
      turn: TURN,
      error: { cause: { failure: { code: "ECONNRESET", message: SOCKET_HANG_UP } } },
    });
    assert.equal(rig.timers.length, 1);
  });

  it("聚合错误里的成员失败也能分类", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_ERROR, {
      agent: rig.agent,
      turn: TURN,
      error: { errors: [{ failure: { code: "ECONNRESET", message: SOCKET_HANG_UP } }] },
    });
    assert.equal(rig.timers.length, 1);
  });

  it("聚合错误里的成员没有失败面时按不可恢复", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_ERROR, {
      agent: rig.agent,
      turn: TURN,
      error: { errors: [{}] },
    });
    assert.equal(rig.timers.length, 0);
  });

  it("嵌套超过深度上限或没有失败面时按不可恢复", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    const tooDeep = { cause: { cause: { cause: { cause: { failure: { code: "ECONNRESET" } } } } } };
    fire(listeners, AGENT_ERROR, { agent: rig.agent, turn: TURN, error: tooDeep });
    fire(listeners, AGENT_ERROR, {
      agent: rig.agent,
      turn: TURN,
      error: { cause: 7, errors: "not-an-array" },
    });
    assert.equal(rig.timers.length, 0);
  });
});

describe("scheduleInjection：排期、作废与发送失败", () => {
  it("未完成类按自己的三档限额排期", () => {
    const rig = rigOf();
    assert.equal(
      scheduleInjection(rig.runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "unfinished",
      }),
      true,
    );
    assert.equal(rig.delays[0], BUILTIN_BASE.rescueUnfinishedDelayMs);
  });

  it("同一会话已有待发注入时不再排第二笔", () => {
    const rig = rigOf();
    const input = { agent: rig.agent, sessionId: SESSION_ID, turn: TURN, kind: "resume" as const };
    assert.equal(scheduleInjection(rig.runtime, input), true);
    assert.equal(scheduleInjection(rig.runtime, { ...input, kind: "continue" }), false);
    assert.equal(rig.timers.length, 1);
    assert.ok(
      rig.lines.some((line) => line.includes("rescue injection skipped (s-1, continue): pending")),
    );
  });

  it("到点复核不通过时静默作废", () => {
    const rig = rigOf();
    assert.equal(
      scheduleInjection(rig.runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      true,
    );
    rig.agent.status = "running";
    const [timer] = rig.timers;
    assert.ok(timer !== undefined);
    timer();
    assert.equal(rig.followups.length, 0);
    assert.ok(
      rig.lines.some((line) => line.includes("rescue injection skipped (s-1, resume): not-idle")),
    );
  });

  it("发送失败时按错误记录并作废", () => {
    const rig = rigOf();
    assert.equal(
      scheduleInjection(rig.runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      true,
    );
    rig.agent.followup = (): void => {
      throw new Error("closed");
    };
    const [timer] = rig.timers;
    assert.ok(timer !== undefined);
    timer();
    assert.equal(rig.followups.length, 0);
    assert.ok(rig.lines.some((line) => line.includes("rescue followup failed: Error: closed")));
  });

  it("发送失败后挂起快照，重连按原 fireAt 重排并真的发出", () => {
    const rig = rigOf();
    const deliver = rig.agent.followup;
    assert.equal(
      scheduleInjection(rig.runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      true,
    );
    rig.agent.followup = (): void => {
      throw new Error("closed");
    };
    const [timer] = rig.timers;
    assert.ok(timer !== undefined);
    timer();
    assert.equal(rig.runtime.suspended.size, 1);
    assert.equal(rig.runtime.scheduler.hasPending(SESSION_ID), false);
    assert.ok(
      rig.lines.some((line) => line.includes("the injection stays suspended until reconnect")),
    );
    assert.equal(
      scheduleInjection(rig.runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "continue",
      }),
      false,
      "挂起期间同一会话不能再排新注入",
    );
    rig.agent.followup = deliver;
    assert.equal(
      resumeAfterReconnect(rig.runtime, () => rig.agent),
      1,
    );
    assert.equal(rig.runtime.suspended.size, 0);
    assert.equal(rig.timers.length, 1);
    assert.equal(rig.delays[1], BUILTIN_BASE.rescueResumeDelayMs);
    assert.ok(
      rig.lines.some((line) => line.includes("rescue injection restored (s-1, resume) in")),
    );
    rig.timers[0]?.();
    assert.equal(rig.followups.length, 1, "重连恢复的注入必须真的发出");
  });

  it("到点前待办已被取消时按普通跳过结算，不留挂起快照", () => {
    const rig = rigOf();
    assert.equal(
      scheduleInjection(rig.runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      true,
    );
    rig.agent.followup = (): void => {
      throw new Error("closed");
    };
    const [timer] = rig.timers;
    assert.ok(timer !== undefined);
    rig.runtime.scheduler.cancel(SESSION_ID);
    timer();
    assert.equal(rig.runtime.suspended.size, 0);
    assert.equal(rig.runtime.scheduler.hasPending(SESSION_ID), false);
    assert.ok(rig.lines.some((line) => line.includes("rescue followup failed: Error: closed")));
    assert.ok(!rig.lines.some((line) => line.includes("stays suspended")));
  });

  it("重连时中断恢复已关闭、会话已不在册、或快照被新回合顶掉时只解除挂起", () => {
    const closed = rigOf();
    assert.equal(
      scheduleInjection(closed.runtime, {
        agent: closed.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      true,
    );
    closed.agent.followup = (): void => {
      throw new Error("closed");
    };
    closed.timers[0]?.();
    const disabled: RescueRuntime = {
      ...closed.runtime,
      config: () => ({ ...BUILTIN_BASE, rescueEnabled: false }),
    };
    assert.equal(
      resumeAfterReconnect(disabled, () => closed.agent),
      0,
    );
    assert.equal(closed.runtime.suspended.size, 0);
    assert.equal(closed.runtime.scheduler.hasPending(SESSION_ID), false);
    assert.ok(closed.lines.some((line) => line.includes("rescue disabled")));

    const missing = rigOf();
    assert.equal(
      scheduleInjection(missing.runtime, {
        agent: missing.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      true,
    );
    missing.agent.followup = (): void => {
      throw new Error("closed");
    };
    missing.timers[0]?.();
    assert.equal(
      resumeAfterReconnect(missing.runtime, () => null),
      0,
    );
    assert.equal(missing.runtime.suspended.size, 0);
    assert.ok(missing.lines.some((line) => line.includes("session not found")));

    const superseded = rigOf();
    assert.equal(
      scheduleInjection(superseded.runtime, {
        agent: superseded.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      true,
    );
    superseded.agent.followup = (): void => {
      throw new Error("closed");
    };
    superseded.timers[0]?.();
    superseded.runtime.scheduler.noteTurnHandled(SESSION_ID, TURN);
    assert.equal(
      resumeAfterReconnect(superseded.runtime, () => superseded.agent),
      0,
    );
    assert.equal(superseded.runtime.suspended.size, 0);
    assert.ok(superseded.lines.some((line) => line.includes("superseded")));
  });

  it("重连时挂定时器失败，按跳过结算且不再挂起", () => {
    const rig = rigOf();
    assert.equal(
      scheduleInjection(rig.runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      true,
    );
    rig.agent.followup = (): void => {
      throw new Error("closed");
    };
    rig.timers[0]?.();
    assert.equal(rig.runtime.suspended.size, 1);
    const broken: RescueRuntime = {
      ...rig.runtime,
      timeout: (): never => {
        throw new Error("timer boom");
      },
    };
    assert.equal(
      resumeAfterReconnect(broken, () => rig.agent),
      0,
    );
    assert.equal(broken.suspended.size, 0);
    assert.equal(broken.scheduler.hasPending(SESSION_ID), false);
    assert.ok(
      rig.lines.some((line) => line.includes("timer registration failed: Error: timer boom")),
    );
  });

  it("会话释放时丢掉挂起快照，不让该会话永远按挂起跳过", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    assert.equal(
      scheduleInjection(rig.runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      true,
    );
    rig.agent.followup = (): void => {
      throw new Error("closed");
    };
    rig.timers[0]?.();
    assert.equal(rig.runtime.suspended.size, 1);
    fire(listeners, SESSION_DISPOSED, rig.agent.session);
    assert.equal(rig.runtime.suspended.size, 0);
    assert.equal(rig.runtime.scheduler.hasPending(SESSION_ID), false);
    assert.equal(
      scheduleInjection(rig.runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      true,
      "挂起标记释放后该会话可以重新排期",
    );
  });

  it("挂起快照有上限，超限淘汰最旧的一条并解除它的挂起标记", () => {
    const rig = rigOf();
    rig.agent.followup = (): void => {
      throw new Error("closed");
    };
    for (let index = 0; index <= MAX_SUSPENDED; index += 1) {
      const sessionId = `s-${String(index)}`;
      assert.equal(
        scheduleInjection(rig.runtime, {
          agent: rig.agent,
          sessionId,
          turn: TURN,
          kind: "resume",
        }),
        true,
      );
      rig.timers[0]?.();
    }
    assert.equal(rig.runtime.suspended.size, MAX_SUSPENDED);
    assert.equal(rig.runtime.suspended.has("s-0"), false);
    assert.ok(rig.lines.some((line) => line.includes("rescue suspended snapshot evicted (s-0)")));
  });

  it("连锁延迟比本档延迟长时按连锁值排", () => {
    const rig = rigOf();
    const chainDelayMs = BUILTIN_BASE.rescueResumeDelayMs + 1000;
    assert.equal(
      scheduleInjection(rig.runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
        chainDelayMs,
      }),
      true,
    );
    assert.equal(rig.delays[0], chainDelayMs);
  });

  it("没有定时器时不排", () => {
    const rig = rigOf();
    const runtime = { ...rig.runtime };
    delete runtime.timeout;
    assert.equal(
      scheduleInjection(runtime, {
        agent: rig.agent,
        sessionId: SESSION_ID,
        turn: TURN,
        kind: "resume",
      }),
      false,
    );
    assert.ok(rig.lines.some((line) => line.includes(": no-timer")));
  });

  it("提供方从模型选择或回落位读", () => {
    const variants: readonly Record<string, unknown>[] = [
      { model: { current: (): unknown => ({ provider: "deepseek" }) } },
      { model: { current: (): unknown => 7 } },
      { model: { current: (): unknown => ({ provider: 7 }) } },
      { model: { current: 7 }, options: { provider: "fallback" } },
      { model: { current: 7 }, options: { provider: 7 } },
      { model: "not-a-record" },
    ];
    for (const over of variants) {
      const rig = rigOf();
      const agent = { ...rig.agent, ...over };
      assert.equal(
        scheduleInjection(rig.runtime, {
          agent,
          sessionId: SESSION_ID,
          turn: TURN,
          kind: "resume",
        }),
        true,
      );
      const [timer] = rig.timers;
      assert.ok(timer !== undefined);
      timer();
      assert.equal(rig.followups.length, 1);
    }
  });
});

describe("idle 入口的其余形态", () => {
  it("载荷不是记录时不动", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_STATUS, 7);
    assert.deepEqual(rig.lines, []);
  });

  it("会话 id 读不出时不核对", () => {
    const rig = rigOf({ events: [endedTurnOf(COMPLETED_REASON)] });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_STATUS, { agent: { ...rig.agent, session: { id: "" } }, status: "idle" });
    assert.deepEqual(rig.cleared, []);
  });

  it("子代理会话（delegationDepth 或 origin）三条入口都不注入", () => {
    const rig = rigOf({
      config: { ...BUILTIN_BASE, rescueUnfinishedSteerMode: true },
      events: [endedTurnOf(COMPLETED_REASON)],
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const { listeners } = bindingOf(rig);
    const depthChild = {
      ...rig.agent,
      session: { id: SESSION_ID, header: { delegationDepth: 1 } },
    };
    const originChild = {
      ...rig.agent,
      session: { id: SESSION_ID, header: { origin: "subagent" } },
    };
    fire(listeners, AGENT_STATUS, { agent: depthChild, status: "idle" });
    fire(listeners, AGENT_TURN_STOPPING, { agent: depthChild, turn: TURN });
    fire(listeners, AGENT_ERROR, { agent: depthChild, turn: TURN, error: "boom" });
    fire(listeners, AGENT_STATUS, { agent: originChild, status: "idle" });
    assert.equal(rig.timers.length, 0);
    assert.equal(rig.followups.length, 0);
    assert.equal(rig.steered.length, 0);
    assert.deepEqual(rig.flushed, []);
    assert.deepEqual(rig.lines, []);
  });

  it("根会话带 header 仍按正常流程核对清单", () => {
    const rig = rigOf({
      events: [endedTurnOf(COMPLETED_REASON)],
      unfinished: { source: "timeline", count: 1, items: ["甲"] },
    });
    const rootAgent = {
      ...rig.agent,
      session: { id: SESSION_ID, header: { delegationDepth: 0, origin: "side" } },
    };
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_STATUS, { agent: rootAgent, status: "idle" });
    assert.equal(rig.timers.length, 1);
  });

  it("待办清单没有条目标题时按不透明文案处理", () => {
    const rig = rigOf({
      events: [endedTurnOf(COMPLETED_REASON)],
      unfinished: { source: "timeline", count: 1, items: [] },
    });
    const { listeners } = bindingOf(rig);
    fire(listeners, AGENT_STATUS, { agent: rig.agent, status: "idle" });
    const [timer] = rig.timers;
    assert.ok(timer !== undefined);
    timer();
    const [text] = rig.flushed;
    assert.ok(text !== undefined);
    assert.ok(text.includes(MESSAGES.unfinishedItemsOpaque.replace("{count}", "1")));
  });

  it("会话 id 读不出时截断事件不记录", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    fire(listeners, SESSION_EVENT, { id: "" }, endedTurnOf(MAX_TOKENS_REASON));
    assert.equal(rig.runtime.maxTokens.take(SESSION_ID), undefined);
  });

  it("已处理回合的迟到截断事件不重复记账", () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    assert.equal(rig.runtime.scheduler.noteTurnHandled(SESSION_ID, TURN), true);
    fire(listeners, SESSION_EVENT, rig.agent.session, endedTurnOf(MAX_TOKENS_REASON));
    assert.equal(rig.runtime.maxTokens.take(SESSION_ID), undefined);
  });

  it("截断结束的 idle 回合消费记录并排续写", () => {
    const rig = rigOf({ events: [endedTurnOf(MAX_TOKENS_REASON)] });
    const { listeners } = bindingOf(rig);
    fire(listeners, SESSION_EVENT, rig.agent.session, endedTurnOf(MAX_TOKENS_REASON));
    fire(listeners, AGENT_STATUS, { agent: rig.agent, status: "idle" });
    assert.equal(rig.timers.length, 1);
    assert.equal(rig.delays[0], BUILTIN_BASE.rescueContinueDelayMs);
  });
});

describe("agent/request-finish：请求级阶梯接在监听接口上", () => {
  it("限速失败经监听接口排出一次补发", async () => {
    const rig = rigOf();
    const { listeners } = bindingOf(rig);
    const listener = listeners.get(REQUEST_FINISH);
    assert.ok(listener !== undefined);
    const pending: unknown = Reflect.apply(listener, undefined, [
      {
        agent: { session: { id: SESSION_ID } },
        turn: TURN,
        config: { provider: "deepseek" },
        reason: {
          kind: "error",
          failure: { code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 },
        },
      },
      async (): Promise<unknown> => undefined,
    ]);
    await sleep(0);
    const [timer] = rig.timers;
    assert.ok(timer !== undefined);
    timer();
    assert.deepEqual(await pending, { kind: "retry" });
  });

  it("没有定时器时请求级阶梯不代等", async () => {
    const rig = rigOf();
    const runtime = { ...rig.runtime };
    delete runtime.timeout;
    const hostRig: Rig = { ...rig, runtime };
    const { listeners } = bindingOf(hostRig);
    const listener = listeners.get(REQUEST_FINISH);
    assert.ok(listener !== undefined);
    const action: unknown = await Reflect.apply(listener, undefined, [
      {
        agent: { session: { id: SESSION_ID } },
        config: { provider: "deepseek" },
        reason: {
          kind: "error",
          failure: { code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 },
        },
      },
      async (): Promise<unknown> => undefined,
    ]);
    assert.equal(action, undefined);
    assert.ok(rig.lines.some((line) => line.includes("no timer service")));
  });

  it("插件卸载时中止等待中的请求级阶梯", async () => {
    const rig = rigOf();
    const listeners = new Map<string, (...args: never[]) => unknown>();
    let release: (() => void) | undefined;
    const host = {
      on: (event: string, listener: (...args: never[]) => unknown): (() => void) => {
        listeners.set(event, listener);
        return (): void => {
          listeners.delete(event);
        };
      },
      effect: (factory: () => () => void): void => {
        release = factory();
      },
    };
    wireRescue(host, rig.runtime);
    const listener = listeners.get(REQUEST_FINISH);
    assert.ok(listener !== undefined);
    const pending: unknown = Reflect.apply(listener, undefined, [
      {
        agent: { session: { id: SESSION_ID } },
        config: { provider: "deepseek" },
        reason: {
          kind: "error",
          failure: { code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 },
        },
      },
      async (): Promise<unknown> => undefined,
    ]);
    await sleep(0);
    assert.equal(rig.timers.length, 1);
    assert.ok(release !== undefined);
    release();
    assert.equal(await pending, undefined);
    assert.equal(rig.runtime.retries.get(SESSION_ID), 0);
    assert.ok(rig.lines.some((line) => line.includes("plugin disposed")));
  });

  it("监听器同步抛错时记一条失败并让事件派发继续", () => {
    const rig = rigOf();
    const broken = new MaxTokensLedger();
    broken.note = (): void => {
      throw new Error("note boom");
    };
    const runtime: RescueRuntime = { ...rig.runtime, maxTokens: broken };
    const { listeners } = bindingOf({ ...rig, runtime });
    fire(listeners, SESSION_EVENT, rig.agent.session, endedTurnOf(MAX_TOKENS_REASON));
    assert.ok(
      rig.lines.some((line) =>
        line.includes("[sentinel] rescue listener failed (session/event): Error: note boom"),
      ),
    );
  });

  it("异步监听器拒绝时同样记录，不落成未处理拒绝", async () => {
    const rig = rigOf();
    const runtime: RescueRuntime = {
      ...rig.runtime,
      config: (): never => {
        throw new Error("config boom");
      },
    };
    const { listeners } = bindingOf({ ...rig, runtime });
    fire(
      listeners,
      REQUEST_FINISH,
      {
        agent: { session: { id: SESSION_ID } },
        reason: {
          kind: "error",
          failure: { code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 },
        },
      },
      () => Promise.resolve(undefined),
    );
    await sleep(0);
    assert.ok(
      rig.lines.some((line) =>
        line.includes(
          "[sentinel] rescue listener failed (agent/request-finish): Error: config boom",
        ),
      ),
    );
  });
});
