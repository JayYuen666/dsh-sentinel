// test/rescue/failure-classify.test.ts —— 回合级失败分类：哪些失败之后会话还有救。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import type { LlmFailureLike } from "../../lib/rescue/failure-classify.ts";
import { classifyFailure } from "../../lib/rescue/failure-classify.ts";

/** 一次分类只读这两个判断位，用例按同形收窄。 */
function resumableOf(failure: LlmFailureLike | null | undefined): boolean {
  return classifyFailure(failure).resumable;
}

describe("classifyFailure：永久失败不续跑", () => {
  it("鉴权失败不可恢复", () => {
    assert.equal(resumableOf({ code: "AUTH" }), false);
  });

  it("凭据缺失不可恢复", () => {
    assert.equal(resumableOf({ code: "MISSING_CREDENTIAL" }), false);
  });

  it("上下文超限不可恢复", () => {
    assert.equal(resumableOf({ code: "CONTEXT_WINDOW_EXCEEDED" }), false);
  });

  it("余额耗尽不可恢复", () => {
    assert.equal(resumableOf({ code: "QUOTA", message: "balance exhausted" }), false);
  });

  it("402 计费失败不可恢复", () => {
    assert.equal(resumableOf({ message: "payment required", status: 402 }), false);
  });

  it("读不到失败面时判不可恢复", () => {
    assert.deepEqual(classifyFailure(undefined), {
      resumable: false,
      reason: "not-a-failure",
    });
  });
});

describe("classifyFailure：瞬时失败可续跑", () => {
  it("官方可重试码判可恢复", () => {
    assert.equal(resumableOf({ code: "RATE_LIMIT" }), true);
  });

  it("连接被重置判可恢复", () => {
    assert.equal(resumableOf({ code: "ECONNRESET" }), true);
  });

  it("域名解析抖动判可恢复", () => {
    assert.equal(resumableOf({ code: "EAI_AGAIN" }), true);
  });

  it("5xx 判可恢复", () => {
    assert.equal(resumableOf({ message: "bad gateway", status: 503 }), true);
  });

  it("429 判可恢复", () => {
    assert.equal(resumableOf({ message: "too many requests", status: 429 }), true);
  });

  it("429 带余额措辞时判余额耗尽", () => {
    assert.deepEqual(classifyFailure({ message: "insufficient quota", status: 429 }), {
      resumable: false,
      reason: "balance-exhausted",
    });
  });

  it("限速字样判可恢复", () => {
    assert.equal(resumableOf({ message: "rate limit exceeded" }), true);
  });

  it("连接层措辞判可恢复", () => {
    assert.equal(resumableOf({ message: "socket hang up" }), true);
  });

  it("适配器没给出结束原因判可恢复", () => {
    assert.equal(resumableOf({ message: "unrecognized finish reason" }), true);
  });
});

describe("classifyFailure：额度类按细分判断", () => {
  it("限速字样优先于余额字样", () => {
    assert.equal(resumableOf({ code: "QUOTA", message: "rate limit reached" }), true);
  });

  it("提供方给了 Retry-After 判可恢复", () => {
    assert.equal(resumableOf({ code: "QUOTA", providerRetryAfterMs: 5000 }), true);
  });

  it("只有额度码、没有更多线索时判不可恢复", () => {
    assert.equal(resumableOf({ code: "QUOTA", message: "quota" }), false);
  });
});

describe("classifyFailure：归因串与回退分支", () => {
  it("只带额度码与 429 时判可恢复", () => {
    assert.deepEqual(classifyFailure({ code: "QUOTA", status: 429 }), {
      resumable: true,
      reason: "quota: http-429",
    });
  });

  it("401 / 403 判鉴权失败", () => {
    assert.deepEqual(classifyFailure({ code: "WEIRD", status: 401 }), {
      resumable: false,
      reason: "auth: http-401",
    });
    assert.deepEqual(classifyFailure({ code: "WEIRD", status: 403 }), {
      resumable: false,
      reason: "auth: http-403",
    });
  });

  it("只带 401 / 403 状态时同样判鉴权失败", () => {
    assert.deepEqual(classifyFailure({ status: 401 }), {
      resumable: false,
      reason: "auth: http-401",
    });
    assert.deepEqual(classifyFailure({ status: 403 }), {
      resumable: false,
      reason: "auth: http-403",
    });
  });

  it("无码时余额措辞排在状态码之前", () => {
    assert.deepEqual(classifyFailure({ message: "insufficient quota" }), {
      resumable: false,
      reason: "balance-exhausted",
    });
  });

  it("408 / 425 判可恢复", () => {
    assert.deepEqual(classifyFailure({ message: "request timeout", status: 408 }), {
      resumable: true,
      reason: "http-408",
    });
    assert.deepEqual(classifyFailure({ message: "too early", status: 425 }), {
      resumable: true,
      reason: "http-425",
    });
  });

  it("适配器说模型回了空正文判可恢复", () => {
    assert.deepEqual(classifyFailure({ message: "empty response" }), {
      resumable: true,
      reason: "adapter: empty-response",
    });
  });

  it("认不出的码回显码本身", () => {
    assert.deepEqual(classifyFailure({ code: "WEIRD", message: "something odd" }), {
      resumable: false,
      reason: "unclassified: WEIRD",
    });
  });

  it("码名不参与措辞判定", () => {
    assert.deepEqual(classifyFailure({ code: "RATE_LIMITED", message: "something odd" }), {
      resumable: false,
      reason: "unclassified: RATE_LIMITED",
    });
  });

  it("码与正文都读不到时归因写成 empty", () => {
    assert.deepEqual(classifyFailure({}), { resumable: false, reason: "unclassified: empty" });
  });

  it("归因串压平空白并在 80 码点处截断", () => {
    const short = classifyFailure({ code: "WEIRD", message: "a  b" });
    assert.equal(short.reason, "unclassified: WEIRD");
    const long = classifyFailure({ message: "x".repeat(200) });
    assert.equal(long.reason, `unclassified: ${"x".repeat(80)}\u2026`);
  });
});
