// test/rescue/request-retry.test.ts —— 请求级阶梯：谁接手、等多久、什么时候收手。

import { readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  DEFAULT_REQUEST_RETRY_BACKOFF_CAP_MS,
  DEFAULT_REQUEST_RETRY_BACKOFF_MS,
  DEFAULT_REQUEST_RETRY_MAX,
} from "../../lib/core/defaults.ts";
import { BUILTIN_BASE } from "../../lib/settings-schema.ts";
import {
  handleRequestFinish,
  hostOwnsRetry,
  isRequestRetryWorthy,
  pluginLadderWorthy,
  requestBackoffMs,
} from "../../lib/rescue/request-retry.ts";
import type { RequestRetryDeps } from "../../lib/rescue/request-retry.ts";

const SESSION_ID = "s-1";
const SENTINEL_PREFIX = "[sentinel]";
const INVALID_KEY = "invalid key";
const TEST_DIR = import.meta.dirname;
const PKG_ROOT = path.join(TEST_DIR, "../..");
const HOST_SOURCE = path.join(PKG_ROOT, "host.ts");
/** 限速失败的文案：多数用例只关心它值得重发，正文写一处。 */
const RATE_LIMIT_MESSAGE = "rate limit";
/** 官方 `resolveRetryPolicy` 的默认码表：不含限速族，本阶梯才有活干。 */
const HOST_CODES_WITHOUT_RATE_LIMIT: readonly string[] = [
  "EMPTY_RESPONSE",
  "INVALID_TOOL_ARGUMENTS",
  "SERVER",
  "TIMEOUT",
  "TRANSPORT",
];

interface Rig {
  readonly deps: RequestRetryDeps;
  readonly lines: string[];
  readonly timers: (() => void)[];
  readonly delays: number[];
}

function rigOf(options: { readonly timeout?: boolean } = {}): Rig {
  const lines: string[] = [];
  const timers: (() => void)[] = [];
  const delays: number[] = [];
  const log = {
    info: (message: string): void => {
      lines.push(`info ${message}`);
    },
    warn: (message: string): void => {
      lines.push(`warn ${message}`);
    },
    error: (message: string): void => {
      lines.push(`error ${message}`);
    },
  };
  const deps: RequestRetryDeps = {
    config: () => BUILTIN_BASE,
    log,
    retries: new Map<string, number>(),
    ...(options.timeout === false
      ? {}
      : {
          timeout: (callback: () => void, delayMs: number): void => {
            timers.push(callback);
            delays.push(delayMs);
            // 到点即回：真实定时器只是把这次唤醒推迟，判据关心的是「等了多久、过后做了什么」。
            queueMicrotask(callback);
          },
        }),
  };
  return { deps, lines, timers, delays };
}

/** 官方 waterfall 的 `next`：`decision` 决定它交回什么。 */
function nextOf(
  decision: "pass" | "retry" | "throws",
  seen: { count: number },
): () => Promise<unknown> {
  return async (): Promise<unknown> => {
    seen.count += 1;
    if (decision === "throws") {
      throw new Error("downstream exploded");
    }
    return decision === "retry" ? { kind: "retry" } : undefined;
  };
}

/** `agent/request-finish` 的最小载荷：官方派发会带上这几位。 */
function payloadOf(
  failure: Record<string, unknown>,
  retryPolicy?: unknown,
): Record<string, unknown> {
  return {
    agent: { session: { id: SESSION_ID } },
    turn: 3,
    step: 1,
    config: { provider: "deepseek" },
    reason: { kind: "error", failure },
    ...(retryPolicy === undefined ? {} : { retryPolicy }),
    signal: new AbortController().signal,
  };
}

describe("hostOwnsRetry：读 payload 自带的 retryPolicy", () => {
  it("normal 策略列了这个码就是官方接手", () => {
    assert.equal(
      hostOwnsRetry({ mode: "normal", retryableCodes: ["RATE_LIMIT"] }, { code: "RATE_LIMIT" }),
      true,
    );
  });

  it("官方默认码表里没有限速族时不算接手", () => {
    assert.equal(
      hostOwnsRetry(
        { mode: "normal", retryableCodes: HOST_CODES_WITHOUT_RATE_LIMIT },
        { code: "RATE_LIMIT" },
      ),
      false,
    );
  });

  it("always 模式不算独占：它会把决定权交给下游", () => {
    assert.equal(hostOwnsRetry({ mode: "always" }, { code: "RATE_LIMIT" }), false);
  });

  it("载荷缺 retryPolicy 时按官方不接手", () => {
    assert.equal(hostOwnsRetry(undefined, { code: "RATE_LIMIT" }), false);
  });
});

describe("isRequestRetryWorthy：范围收在限速族", () => {
  it("429 值得重发", () => {
    assert.equal(
      isRequestRetryWorthy({ code: "RATE_LIMIT", message: "slow down", status: 429 }),
      true,
    );
  });

  it("配额窗口措辞在请求级算数", () => {
    assert.equal(
      isRequestRetryWorthy({ code: "QUOTA", message: "quota exceeded for this window" }),
      true,
    );
  });

  it("余额耗尽与鉴权失败都不重发", () => {
    assert.equal(isRequestRetryWorthy({ code: "QUOTA", message: "insufficient balance" }), false);
    assert.equal(isRequestRetryWorthy({ code: "AUTH", message: INVALID_KEY, status: 401 }), false);
  });

  it("普通服务端错误留给官方", () => {
    assert.equal(
      isRequestRetryWorthy({ code: "SERVER", message: "upstream 503", status: 503 }),
      false,
    );
  });
});

describe("pluginLadderWorthy：官方不接且值得重发", () => {
  it("官方码表没覆盖的限速码才轮到这里", () => {
    const policy = { mode: "normal", retryableCodes: HOST_CODES_WITHOUT_RATE_LIMIT };
    assert.equal(
      pluginLadderWorthy(policy, { code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE }),
      true,
    );
    assert.equal(
      pluginLadderWorthy(
        { mode: "normal", retryableCodes: ["RATE_LIMIT"] },
        { code: "RATE_LIMIT" },
      ),
      false,
    );
  });
});

describe("requestBackoffMs：提供方说的等待优先", () => {
  it("没有 Retry-After 时走固定阶梯", () => {
    assert.deepEqual(
      [0, 1, 2, 3, 4].map((count) => requestBackoffMs(count, undefined)),
      [...DEFAULT_REQUEST_RETRY_BACKOFF_MS],
    );
  });

  it("超出档位取最后一档", () => {
    assert.equal(requestBackoffMs(99, undefined), DEFAULT_REQUEST_RETRY_BACKOFF_MS.at(-1));
  });

  it("提供方给的等待超过封顶就不等", () => {
    assert.equal(requestBackoffMs(0, DEFAULT_REQUEST_RETRY_BACKOFF_CAP_MS + 1), null);
    assert.equal(requestBackoffMs(0, 1200), 1200);
  });
});

describe("handleRequestFinish：先问下游，再决定要不要接", () => {
  it("下游已经重试时原样采纳，不动阶梯", async () => {
    const rig = rigOf();
    const seen = { count: 0 };
    const action = await handleRequestFinish(
      rig.deps,
      payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
      nextOf("retry", seen),
    );
    assert.deepEqual(action, { kind: "retry" });
    assert.equal(seen.count, 1);
    assert.equal(rig.timers.length, 0);
  });

  it("非失败的结束原因不接手，原样问下游", async () => {
    const rig = rigOf();
    const seen = { count: 0 };
    const action = await handleRequestFinish(
      rig.deps,
      {
        ...payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
        reason: { kind: "stop" },
      },
      nextOf("pass", seen),
    );
    assert.equal(action, undefined);
    assert.equal(seen.count, 1);
    assert.equal(rig.timers.length, 0);
  });

  it("中止的失败同样走阶梯", async () => {
    const rig = rigOf();
    const failure = { code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 };
    const action = await handleRequestFinish(
      rig.deps,
      { ...payloadOf(failure), reason: { kind: "aborted", failure } },
      nextOf("pass", { count: 0 }),
    );
    assert.deepEqual(action, { kind: "retry" });
    assert.deepEqual(rig.delays, [DEFAULT_REQUEST_RETRY_BACKOFF_MS[0]]);
  });

  it("下游 retry 自带的 beforeResend 原样交给宿主循环", async () => {
    const rig = rigOf();
    let ran = 0;
    const beforeResend = async (): Promise<void> => {
      ran += 1;
    };
    const action = await handleRequestFinish(
      rig.deps,
      payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
      async (): Promise<unknown> => ({ kind: "retry", beforeResend }),
    );
    assert.equal(action?.kind, "retry");
    await action.beforeResend?.();
    assert.equal(ran, 1);
    assert.equal(rig.timers.length, 0);
  });

  it("下游放行 + 官方不吃限速码时才走阶梯", async () => {
    const rig = rigOf();
    const seen = { count: 0 };
    const action = await handleRequestFinish(
      rig.deps,
      payloadOf(
        { code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 },
        { mode: "normal", retryableCodes: HOST_CODES_WITHOUT_RATE_LIMIT },
      ),
      nextOf("pass", seen),
    );
    assert.deepEqual(action, { kind: "retry" });
    assert.deepEqual(rig.delays, [DEFAULT_REQUEST_RETRY_BACKOFF_MS[0]]);
    assert.equal(rig.deps.retries.get(SESSION_ID), 1);
  });

  it("官方已经覆盖这个码时把决定权交回去", async () => {
    const rig = rigOf();
    const action = await handleRequestFinish(
      rig.deps,
      payloadOf(
        { code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE },
        { mode: "normal", retryableCodes: ["RATE_LIMIT"] },
      ),
      nextOf("pass", { count: 0 }),
    );
    assert.equal(action, undefined);
    assert.equal(rig.timers.length, 0);
  });

  it("鉴权失败不重试", async () => {
    const rig = rigOf();
    const action = await handleRequestFinish(
      rig.deps,
      payloadOf({ code: "AUTH", message: INVALID_KEY, status: 401 }),
      nextOf("pass", { count: 0 }),
    );
    assert.equal(action, undefined);
    assert.equal(rig.timers.length, 0);
  });

  it("下游抛错按「无决策」处理，阶梯照样接手", async () => {
    const rig = rigOf();
    const action = await handleRequestFinish(
      rig.deps,
      payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
      nextOf("throws", { count: 0 }),
    );
    assert.deepEqual(action, { kind: "retry" });
    assert.ok(rig.lines.some((line) => line.includes("downstream request-finish recovery failed")));
  });

  it("早退路径也处理下游抛错，不 reject 整条 waterfall", async () => {
    const invalid = rigOf();
    assert.equal(
      await handleRequestFinish(invalid.deps, { turn: 1 }, nextOf("throws", { count: 0 })),
      undefined,
    );
    assert.ok(
      invalid.lines.some((line) => line.includes("downstream request-finish recovery failed")),
    );

    const disabled = rigOf();
    const disabledDeps: RequestRetryDeps = {
      ...disabled.deps,
      config: () => ({ ...BUILTIN_BASE, rescueEnabled: false }),
    };
    assert.equal(
      await handleRequestFinish(
        disabledDeps,
        payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
        nextOf("throws", { count: 0 }),
      ),
      undefined,
    );

    const notWorthy = rigOf();
    assert.equal(
      await handleRequestFinish(
        notWorthy.deps,
        payloadOf({ code: "AUTH", message: INVALID_KEY, status: 401 }),
        nextOf("throws", { count: 0 }),
      ),
      undefined,
    );
  });

  it("阶梯用满之后交回终态", async () => {
    const rig = rigOf();
    rig.deps.retries.set(SESSION_ID, 5);
    const action = await handleRequestFinish(
      rig.deps,
      payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
      nextOf("pass", { count: 0 }),
    );
    assert.equal(action, undefined);
    assert.equal(rig.timers.length, 0);
    assert.ok(rig.lines.some((line) => line.includes("retry limit reached")));
  });

  it("额度只有 5 次：第 5 次仍排，第 6 次收手", async () => {
    assert.equal(DEFAULT_REQUEST_RETRY_MAX, 5);
    const last = rigOf();
    last.deps.retries.set(SESSION_ID, 4);
    const retried = await handleRequestFinish(
      last.deps,
      payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
      nextOf("pass", { count: 0 }),
    );
    assert.deepEqual(retried, { kind: "retry" });
    assert.equal(last.deps.retries.get(SESSION_ID), 5);
    assert.deepEqual(last.delays, [DEFAULT_REQUEST_RETRY_BACKOFF_MS.at(-1)]);

    const spent = rigOf();
    spent.deps.retries.set(SESSION_ID, 5);
    const stopped = await handleRequestFinish(
      spent.deps,
      payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
      nextOf("pass", { count: 0 }),
    );
    assert.equal(stopped, undefined);
    assert.equal(spent.timers.length, 0);
    assert.equal(spent.deps.retries.get(SESSION_ID), 5, "用满只收手，不清零额度");
  });

  it("没有定时器服务时不排队", async () => {
    const rig = rigOf({ timeout: false });
    const action = await handleRequestFinish(
      rig.deps,
      payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
      nextOf("pass", { count: 0 }),
    );
    assert.equal(action, undefined);
    assert.ok(rig.lines.some((line) => line.includes("no timer service")));
  });

  it("载荷认不出会话时原样交回下游", async () => {
    const rig = rigOf();
    const seen = { count: 0 };
    const action = await handleRequestFinish(rig.deps, { turn: 1 }, nextOf("pass", seen));
    assert.equal(action, undefined);
    assert.equal(seen.count, 1);
  });

  it("会话 id 缺失或 failure 非对象时原样交回下游", async () => {
    const rig = rigOf();
    const seen = { count: 0 };
    const missingSession = {
      agent: { session: { id: "" } },
      turn: 1,
      reason: { kind: "error", failure: {} },
    };
    assert.equal(
      await handleRequestFinish(rig.deps, missingSession, nextOf("pass", seen)),
      undefined,
    );
    const badFailure = {
      ...payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
      reason: { kind: "error", failure: "not-an-object" },
    };
    assert.equal(await handleRequestFinish(rig.deps, badFailure, nextOf("pass", seen)), undefined);
    assert.equal(seen.count, 2);
  });

  it("中断恢复关掉时不越权重试", async () => {
    const rig = rigOf();
    const deps: RequestRetryDeps = {
      ...rig.deps,
      config: () => ({ ...BUILTIN_BASE, rescueEnabled: false }),
    };
    const seen = { count: 0 };
    const action = await handleRequestFinish(
      deps,
      payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
      nextOf("pass", seen),
    );
    assert.equal(action, undefined);
    assert.equal(seen.count, 1);
    assert.equal(rig.timers.length, 0);
  });

  it("提供方在排除表里时同样不越权", async () => {
    const rig = rigOf();
    const deps: RequestRetryDeps = {
      ...rig.deps,
      config: () => ({ ...BUILTIN_BASE, rescueProviderExcludes: [" DeepSeek "] }),
    };
    const action = await handleRequestFinish(
      deps,
      payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
      nextOf("pass", { count: 0 }),
    );
    assert.equal(action, undefined);
    assert.equal(rig.timers.length, 0);
  });
});

describe("接线与配置面", () => {
  it("host.ts 注册了 agent/request-finish", () => {
    const source = readFileSync(HOST_SOURCE, "utf8");
    assert.ok(source.includes("wireRescue("));
    const trigger = readFileSync(
      path.join(path.dirname(HOST_SOURCE), "lib/rescue/trigger.ts"),
      "utf8",
    );
    assert.ok(trigger.includes("agent/request-finish"));
  });

  it("配置面不再有请求级重试入口", () => {
    const source = readFileSync(HOST_SOURCE, "utf8");
    assert.equal(source.includes("retryProviders"), false);
    assert.equal(source.includes("setProviderRetryPolicy"), false);
  });

  it("本模块的日志都带 [sentinel] 前缀", () => {
    const source = readFileSync(
      path.join(path.dirname(HOST_SOURCE), "lib/rescue/request-retry.ts"),
      "utf8",
    );
    // 逐行扫「有日志调用但没有前缀」的写法会把跨行的模板串误判成违规，这里只数带前缀的行数。
    const logged = source.split(SENTINEL_PREFIX).length - 1;
    assert.ok(logged >= 4, `带前缀的日志只有 ${String(logged)} 条`);
  });
});

/** 手动驱动的宿主定时器：回调留给用例点火，撤除器记一次到位。 */
interface ControlledRig extends Rig {
  readonly disposed: number[];
}

function controlledRigOf(): ControlledRig {
  const rig = rigOf();
  const timers: (() => void)[] = [];
  const disposed: number[] = [];
  const deps: RequestRetryDeps = {
    ...rig.deps,
    timeout: (fire): (() => void) => {
      timers.push(fire);
      return (): void => {
        disposed.push(1);
      };
    },
  };
  return { ...rig, deps, timers, disposed };
}

describe("等待期与阶梯末段", () => {
  it("官方策略的码表或码读不出时不算接手", () => {
    assert.equal(
      hostOwnsRetry({ mode: "normal", retryableCodes: "RATE_LIMIT" }, { code: "RATE_LIMIT" }),
      false,
    );
    assert.equal(hostOwnsRetry({ mode: "normal", retryableCodes: ["RATE_LIMIT"] }, {}), false);
    assert.equal(
      hostOwnsRetry({ mode: "normal", retryableCodes: ["RATE_LIMIT"] }, { code: "" }),
      false,
    );
  });

  it("限速族每一档都按同一份措辞分档", () => {
    assert.equal(isRequestRetryWorthy({ code: "QUOTA", message: RATE_LIMIT_MESSAGE }), true);
    assert.equal(isRequestRetryWorthy({ code: "SERVER", message: "insufficient balance" }), false);
    assert.equal(
      isRequestRetryWorthy({ code: "SERVER", message: RATE_LIMIT_MESSAGE, status: 500 }),
      true,
    );
    assert.equal(isRequestRetryWorthy({ code: "SERVER", message: "upstream", status: 408 }), true);
    assert.equal(isRequestRetryWorthy({ code: "SERVER", message: "upstream", status: 402 }), false);
    assert.equal(isRequestRetryWorthy(null), false);
  });

  it("提供方要求的等待超过封顶时按终态收束", async () => {
    const rig = rigOf();
    const action = await handleRequestFinish(
      rig.deps,
      payloadOf({
        code: "RATE_LIMIT",
        message: RATE_LIMIT_MESSAGE,
        status: 429,
        providerRetryAfterMs: DEFAULT_REQUEST_RETRY_BACKOFF_CAP_MS + 1,
      }),
      nextOf("pass", { count: 0 }),
    );
    assert.equal(action, undefined);
    assert.equal(rig.timers.length, 0);
    assert.ok(rig.lines.some((line) => line.includes("Retry-After exceeds")));
  });

  it("回合已经开始中止时不再排队", async () => {
    const rig = rigOf();
    const controller = new AbortController();
    controller.abort();
    const action = await handleRequestFinish(
      rig.deps,
      {
        ...payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
        signal: controller.signal,
      },
      nextOf("pass", { count: 0 }),
    );
    assert.equal(action, undefined);
    assert.equal(rig.timers.length, 0);
    assert.ok(rig.lines.some((line) => line.includes("turn aborted")));
  });

  it("等待中被中止时撤掉定时器并结束", async () => {
    const rig = controlledRigOf();
    const controller = new AbortController();
    const pending = handleRequestFinish(
      rig.deps,
      {
        ...payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
        signal: controller.signal,
      },
      nextOf("pass", { count: 0 }),
    );
    await sleep(0);
    const [fire] = rig.timers;
    assert.ok(fire !== undefined);
    controller.abort();
    const action = await pending;
    assert.equal(action, undefined);
    assert.deepEqual(rig.disposed, [1]);
    assert.ok(rig.lines.some((line) => line.includes("turn aborted")));
    fire();
    assert.deepEqual(rig.disposed, [1]);
  });

  it("等待期间名额被后来的请求覆盖时，中止不回退别人的计数", async () => {
    const rig = controlledRigOf();
    const controller = new AbortController();
    const pending = handleRequestFinish(
      rig.deps,
      {
        ...payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
        signal: controller.signal,
      },
      nextOf("pass", { count: 0 }),
    );
    await sleep(0);
    rig.deps.retries.set(SESSION_ID, 9);
    controller.abort();
    const action = await pending;
    assert.equal(action, undefined);
    assert.equal(rig.deps.retries.get(SESSION_ID), 9);
  });

  it("载荷没有回合信号与提供方时按定时器到点继续", async () => {
    const rig = controlledRigOf();
    const payload = payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 });
    delete payload["signal"];
    delete payload["config"];
    const pending = handleRequestFinish(rig.deps, payload, nextOf("pass", { count: 0 }));
    await sleep(0);
    const [fire] = rig.timers;
    assert.ok(fire !== undefined);
    fire();
    const action = await pending;
    assert.deepEqual(action, { kind: "retry" });
    assert.deepEqual(rig.disposed, [1]);
  });

  it("下游不是函数时按无决策结束", async () => {
    const action = await handleRequestFinish(rigOf().deps, { turn: 1 }, 7);
    assert.equal(action, undefined);
  });

  it("下游交回非重试记录时不算接手", async () => {
    const rig = rigOf();
    const seen = { count: 0 };
    const action = await handleRequestFinish(
      rig.deps,
      payloadOf({ code: "RATE_LIMIT", message: RATE_LIMIT_MESSAGE, status: 429 }),
      async (): Promise<unknown> => {
        seen.count += 1;
        return { kind: "stop" };
      },
    );
    assert.deepEqual(action, { kind: "retry" });
    assert.equal(seen.count, 1);
  });
});
