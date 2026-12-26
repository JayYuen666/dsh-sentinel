// test/rescue/reask.test.ts —— 停下这一轮再重问：三步顺序、两步回滚与去重记录。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { arrayOf, fieldOf } from "@jayyuen66/dsh-plugin-shared/tool";

import type { ReaskAgent } from "../../lib/rescue/reask-host.ts";
import {
  MAX_REASK_REQUESTS,
  MAX_REASK_SESSIONS,
  ReaskSeen,
  performHostReask,
} from "../../lib/rescue/reask-host.ts";

const SESSION_ID = "s-1";

interface CaptureOptions {
  readonly cancelThrows?: boolean;
  readonly prependThrows?: boolean;
  readonly removeThrows?: boolean;
  readonly withoutInbox?: boolean;
}

interface ReaskCapture {
  readonly agent: ReaskAgent;
  readonly prepended: { target: unknown; message: unknown }[];
  readonly removed: unknown[];
  readonly followups: unknown[];
  readonly cancels: unknown[];
}

/** 一个只记调用的重问面：四条路径各由选项决定抛不抛。 */
function captureOf(options: CaptureOptions = {}): ReaskCapture {
  const prepended: { target: unknown; message: unknown }[] = [];
  const removed: unknown[] = [];
  const followups: unknown[] = [];
  const cancels: unknown[] = [];
  const agent: ReaskAgent = {
    cancel: (cause) => {
      cancels.push(cause);
      if (options.cancelThrows === true) {
        throw new Error("取消失败");
      }
    },
    followup: (message) => {
      followups.push(message);
    },
  };
  const inbox =
    options.withoutInbox === true
      ? undefined
      : {
          prepend: (target: "next-turn", message: unknown) => {
            prepended.push({ target, message });
            if (options.prependThrows === true) {
              throw new Error("排队失败");
            }
          },
          remove: (messageId: unknown) => {
            removed.push(messageId);
            if (options.removeThrows === true) {
              throw new Error("摘除失败");
            }
          },
        };
  return {
    agent: inbox === undefined ? { ...agent } : { ...agent, inbox },
    prepended,
    removed,
    followups,
    cancels,
  };
}

/** 从 1 开始发号，便于断言唤醒消息被摘掉的是哪一条。 */
function counterOf(): () => string {
  let next = 0;
  return () => {
    next += 1;
    return String(next);
  };
}

function textOf(message: unknown): string | undefined {
  const [block] = arrayOf(fieldOf(message, "content"));
  const text = fieldOf(block, "text");
  return typeof text === "string" ? text : undefined;
}

describe("performHostReask：三步按顺序做完", () => {
  it("取消、排队、唤醒、摘唤醒各一次", async () => {
    const capture = captureOf();
    assert.deepEqual(await performHostReask(capture.agent, "请重问", counterOf()), { ok: true });
    assert.deepEqual(capture.cancels, [{ kind: "user" }]);
    assert.equal(capture.prepended.length, 1);
    for (const prepended of capture.prepended) {
      assert.equal(prepended.target, "next-turn");
      assert.equal(textOf(prepended.message), "请重问");
    }
    assert.equal(capture.followups.length, 1);
    assert.equal(textOf(capture.followups[0]), undefined);
  });

  it("摘掉的是那条唤醒消息，不是重问本身", async () => {
    const capture = captureOf();
    await performHostReask(capture.agent, "请重问", counterOf());
    assert.deepEqual(capture.removed, ["sentinel-reask-wake:2"]);
  });

  it("宿主提供 wake 时直接唤醒，不再插入空消息", async () => {
    const calls: string[] = [];
    const prepended: unknown[] = [];
    const agent: ReaskAgent = {
      cancel: () => {
        calls.push("cancel");
      },
      wake: () => {
        calls.push("wake");
      },
      followup: () => {
        throw new Error("有 wake 时不应走 followup");
      },
      inbox: {
        prepend: (_target, message) => {
          calls.push("prepend");
          prepended.push(message);
        },
        remove: () => {
          throw new Error("有 wake 时不应摘空消息");
        },
      },
    };
    assert.deepEqual(await performHostReask(agent, "请重问", counterOf()), { ok: true });
    assert.deepEqual(calls, ["cancel", "prepend", "wake"]);
    assert.equal(prepended.length, 1);
  });

  it("没有取消面时照常排队唤醒", async () => {
    const prepended: { target: unknown; message: unknown }[] = [];
    const followups: unknown[] = [];
    const agent: ReaskAgent = {
      followup: (message) => {
        followups.push(message);
      },
      inbox: {
        prepend: (target, message) => {
          prepended.push({ target, message });
        },
        remove: (): void => {
          /* 没有挂起的唤醒消息 */
        },
      },
    };
    assert.deepEqual(await performHostReask(agent, "请重问", counterOf()), { ok: true });
    assert.equal(prepended.length, 1);
    assert.equal(followups.length, 1);
  });

  it("原生 wake 下取消失败时仍排上重问并带警告", async () => {
    const capture = captureOf({ cancelThrows: true });
    const agent: ReaskAgent = {
      ...capture.agent,
      wake: (): void => {
        /* 走原生 wake，不排空气泡 */
      },
    };
    assert.deepEqual(await performHostReask(agent, "请重问", counterOf()), {
      ok: true,
      warning: "cancel-failed",
    });
    assert.equal(capture.prepended.length, 1);
    assert.equal(capture.followups.length, 0);
  });

  it("没有收件箱时不排也不唤醒", async () => {
    const capture = captureOf({ withoutInbox: true });
    assert.deepEqual(await performHostReask(capture.agent, "请重问", counterOf()), {
      ok: false,
      error: "inbox-unavailable",
    });
    assert.equal(capture.prepended.length, 0);
    assert.equal(capture.followups.length, 0);
  });
});

describe("performHostReask：失败时回滚", () => {
  it("取消失败不拦重问，只带一条警告", async () => {
    const capture = captureOf({ cancelThrows: true });
    assert.deepEqual(await performHostReask(capture.agent, "请重问", counterOf()), {
      ok: true,
      warning: "cancel-failed",
    });
    assert.equal(capture.prepended.length, 1);
  });

  it("排不进下一轮时把已排的半截摘掉", async () => {
    const capture = captureOf({ prependThrows: true });
    assert.deepEqual(await performHostReask(capture.agent, "请重问", counterOf()), {
      ok: false,
      error: "排队失败",
    });
    assert.deepEqual(capture.removed, ["sentinel-reask:1", "sentinel-reask-wake:2"]);
    assert.equal(capture.followups.length, 0);
  });

  it("错误面读不出文字时退回固定码", async () => {
    const capture = captureOf();
    const erroring: ReaskAgent = {
      ...capture.agent,
      inbox: {
        prepend: () => {
          throw new Error("无 message 位的错误");
        },
        remove: (): void => {
          /* 没有挂起的唤醒消息 */
        },
      },
    };
    assert.deepEqual(await performHostReask(erroring, "请重问", counterOf()), {
      ok: false,
      error: "无 message 位的错误",
    });
  });

  it("唤醒消息摘不掉不判整体失败，只带一条警告", async () => {
    const capture = captureOf({ removeThrows: true });
    assert.deepEqual(await performHostReask(capture.agent, "请重问", counterOf()), {
      ok: true,
      warning: "wake-remove-failed",
    });
  });

  it("原生 wake 失败时摘掉已排的重问并回原错", async () => {
    const removed: unknown[] = [];
    const agent: ReaskAgent = {
      wake: () => {
        throw new Error("唤醒失败");
      },
      inbox: {
        prepend: (): void => {
          /* 排列成功，等待回滚 */
        },
        remove: (messageId) => {
          removed.push(messageId);
        },
      },
    };
    assert.deepEqual(await performHostReask(agent, "请重问", counterOf()), {
      ok: false,
      error: "唤醒失败",
    });
    assert.deepEqual(removed, ["sentinel-reask:1"]);
  });

  it("错误不是记录或文案为空时都退回固定码", async () => {
    const capture = captureOf();
    const failures: readonly unknown[] = ["plain", { message: 7 }, { message: "" }];
    const outcomes = await Promise.all(
      failures.map((failure) => {
        const agent: ReaskAgent = {
          ...capture.agent,
          inbox: {
            prepend: () => {
              throw failure;
            },
            remove: (): void => {
              /* 没有挂起的唤醒消息 */
            },
          },
        };
        return performHostReask(agent, "请重问", counterOf());
      }),
    );
    for (const outcome of outcomes) {
      assert.deepEqual(outcome, { ok: false, error: "reask-failed" });
    }
  });

  it("宿主给的收件箱缺摘除面时按不可用整次拒绝", async () => {
    const capture = captureOf();
    const agent: ReaskAgent = capture.agent;
    Reflect.set(agent, "inbox", {
      prepend: (): void => {
        /* 缺 remove 时不应走到 prepend */
      },
    });
    assert.deepEqual(await performHostReask(agent, "请重问", counterOf()), {
      ok: false,
      error: "inbox-unavailable",
    });
    assert.equal(capture.prepended.length, 0);
    assert.equal(capture.followups.length, 0);
  });

  it("wake 可用但收件箱缺摘除面时回滚按摘除失败报告", async () => {
    const agent: ReaskAgent = {
      wake: (): void => {
        /* wake 路径不依赖 remove */
      },
      inbox: {
        prepend: (): void => {
          throw new Error("排队失败");
        },
        remove: (): void => {
          /* 下面以 Reflect 覆盖成缺 remove 的形状 */
        },
      },
    };
    Reflect.set(agent, "inbox", {
      prepend: (): void => {
        throw new Error("排队失败");
      },
    });
    assert.deepEqual(await performHostReask(agent, "请重问", counterOf()), {
      ok: false,
      error: "排队失败; rollback failed",
    });
  });

  it("回滚摘除也失败时在原始错误后标出回滚失败", async () => {
    const capture = captureOf({ prependThrows: true, removeThrows: true });
    assert.deepEqual(await performHostReask(capture.agent, "请重问", counterOf()), {
      ok: false,
      error: "排队失败; rollback failed",
    });
  });
});

describe("重问记录：同一条重问只发一次", () => {
  // 记录的容量语义见 lib/guard/lru.ts：淘汰按插入序，读不续命。
  it("记过才有，forget 之后没有", () => {
    const seen = new ReaskSeen();
    assert.equal(seen.has(SESSION_ID, "r-1"), false);
    seen.add(SESSION_ID, "r-1");
    assert.equal(seen.has(SESSION_ID, "r-1"), true);
    seen.forget(SESSION_ID);
    assert.equal(seen.has(SESSION_ID, "r-1"), false);
  });

  it("每会话只留最近若干条请求", () => {
    const seen = new ReaskSeen();
    for (let index = 1; index <= MAX_REASK_REQUESTS + 1; index += 1) {
      seen.add(SESSION_ID, `r-${String(index)}`);
    }
    assert.equal(seen.has(SESSION_ID, "r-1"), false);
    assert.equal(seen.has(SESSION_ID, `r-${String(MAX_REASK_REQUESTS + 1)}`), true);
  });

  it("会话数超上限时淘汰最旧的一批", () => {
    const seen = new ReaskSeen();
    for (let index = 0; index <= MAX_REASK_SESSIONS; index += 1) {
      seen.add(`s-${String(index)}`, "r-1");
    }
    assert.equal(seen.has("s-0", "r-1"), false);
    assert.equal(seen.has(`s-${String(MAX_REASK_SESSIONS)}`, "r-1"), true);
  });
});
