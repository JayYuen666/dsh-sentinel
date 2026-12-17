// test/guard/lesson-report.test.ts —— 上报表面的异常隔离：总线或上下文抛错只跳过上报，不中断判定。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { AskDeduper } from "../../lib/guard/confirm.ts";
import { reportDeny, reportPass, sampleJudge } from "../../lib/guard/lesson-report.ts";
import type { ReportContext } from "../../lib/guard/lesson-report.ts";
import { statsSnapshot } from "../../lib/guard/judge-stats.ts";
import { loggedText } from "../setup-logs.ts";

const DENY = { category: "dangerous-bash", signature: "rm -rf /", detail: "denied", evidence: {} };
const JUDGE_COST = "judge-cost";

/** settleLessonCall 的拒绝出口是异步的：让出两轮微任务即可看到失败处理写下的日志。 */
const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

/** 一个可选读取接口；`get` 抛错时模拟抛错 getter。 */
const contextWith = (get: (name: string) => unknown): ReportContext => ({
  get,
  cwd: process.cwd(),
  sessionId: "session-1",
  deduper: undefined,
});

describe("经验上报的异常隔离", () => {
  it("取总线时抛错 ⇒ 静默跳过，不把异常带进判定链", () => {
    const context = contextWith(() => {
      throw new Error("service getter failed");
    });
    assert.doesNotThrow(() => {
      reportDeny(context, DENY);
    });
    assert.doesNotThrow(() => {
      reportPass(context, "fact-gate", "sig");
    });
  });

  it("pass 读取抛错 ⇒ 跳过 pass 上报（deny 通道不受影响）", () => {
    const bus = Object.defineProperty({ report: () => 0 }, "pass", {
      get() {
        throw new Error("pass getter failed");
      },
    });
    assert.doesNotThrow(() => {
      reportPass(
        contextWith(() => bus),
        "fact-gate",
        "sig",
      );
    });
  });

  it("上下文求值抛错 ⇒ 只跳过出域上报，本地统计照记", () => {
    const face = "lesson-report-test-face";
    const before = statsSnapshot().calls[face] ?? 0;
    assert.doesNotThrow(() => {
      sampleJudge(
        () => {
          throw new Error("context evaluation failed");
        },
        { face, ms: 5, length: 10 },
        true,
        JUDGE_COST,
      );
    });
    assert.equal(statsSnapshot().calls[face] ?? 0, before + 1);
  });

  it("上报被总线拒绝时只记一条日志", async () => {
    const bus = { report: () => Promise.reject(new Error("bus down")) };
    reportDeny(
      contextWith(() => bus),
      DENY,
    );
    await flush();
    assert.ok(loggedText().includes("[sentinel] lessonLoop report failed:"), "拒绝要落到失败出口");
  });

  it("pass 在总线上缺席时静默跳过", () => {
    assert.doesNotThrow(() => {
      reportPass(
        contextWith(() => ({ report: () => 0 })),
        "fact-gate",
        "sig",
      );
    });
  });

  it("pass 按代价是否给出来展开载荷", () => {
    const seen: Record<string, unknown>[] = [];
    const bus = {
      report: () => 0,
      pass: (input: unknown) => {
        seen.push(input as Record<string, unknown>);
      },
    };
    const context = contextWith(() => bus);
    reportPass(context, "fact-gate", "sig-plain");
    reportPass(context, "fact-gate", "sig-cost", { face: "judge", ms: 7.6, length: 3 });
    const [plain, cost] = seen;
    assert.ok(plain !== undefined && cost !== undefined, "两次 pass 都要送达总线");
    assert.deepEqual(plain, {
      category: "fact-gate",
      cwd: process.cwd(),
      sessionId: "session-1",
      signature: "sig-plain",
    });
    assert.deepEqual(cost, {
      category: "fact-gate",
      cwd: process.cwd(),
      sessionId: "session-1",
      signature: "sig-cost",
      face: "judge",
      judgeMs: 8,
      judgeLength: 3,
    });
  });

  it("pass 被总线拒绝时只记一条日志", async () => {
    const bus = { report: () => 0, pass: () => Promise.reject(new Error("pass down")) };
    reportPass(
      contextWith(() => bus),
      "fact-gate",
      "sig",
    );
    await flush();
    assert.ok(loggedText().includes("[sentinel] lessonLoop pass failed:"), "拒绝要落到失败出口");
  });

  it("没跑过判定时连本地统计都不记", () => {
    const face = "lesson-report-test-skipped";
    const before = statsSnapshot().calls[face] ?? 0;
    sampleJudge(
      () => contextWith(() => ({ report: () => 0 })),
      { face, ms: 1, length: 0, judged: false },
      true,
      JUDGE_COST,
    );
    assert.equal(statsSnapshot().calls[face] ?? 0, before);
  });

  it("判定过但不收集时只记本地统计", () => {
    const face = "lesson-report-test-local";
    const before = statsSnapshot().calls[face] ?? 0;
    const seen: unknown[] = [];
    sampleJudge(
      () => contextWith(() => ({ report: () => 0, pass: (input: unknown) => seen.push(input) })),
      { face, ms: 2, length: 4, judged: true },
      false,
      JUDGE_COST,
    );
    assert.equal(statsSnapshot().calls[face] ?? 0, before + 1);
    assert.equal(seen.length, 0);
  });

  it("判定过且收集时把代价送给 pass 面", () => {
    const seen: Record<string, unknown>[] = [];
    const face = "lesson-report-test-collected";
    sampleJudge(
      () =>
        contextWith(() => ({
          report: () => 0,
          pass: (input: unknown) => seen.push(input as Record<string, unknown>),
        })),
      { face, ms: 3, length: 9, judged: true },
      true,
      JUDGE_COST,
    );
    const [input] = seen;
    assert.ok(input !== undefined, "收集开关打开时要送达 pass 面");
    assert.equal(input["signature"], `${JUDGE_COST}:${face}`);
    assert.equal(input["judgeMs"], 3);
    assert.equal(input["judgeLength"], 9);
  });

  it("同一会话的同一命中只上报一次，别的会话/签名各报一次", () => {
    const seen: unknown[] = [];
    const bus = { report: (input: unknown) => seen.push(input) };
    const deduper = new AskDeduper();
    const context = { ...contextWith(() => bus), deduper };
    reportDeny(context, DENY);
    reportDeny(context, DENY);
    assert.equal(seen.length, 1, "重复命中不再进总线");
    reportDeny({ ...context, sessionId: "session-2" }, DENY);
    assert.equal(seen.length, 2, "另一个会话仍然上报");
    reportDeny(context, { ...DENY, signature: "rm -rf /tmp/x" });
    assert.equal(seen.length, 3, "不同签名仍然上报");
  });

  it("上报载荷的来源标识是 sentinel", () => {
    const seen: unknown[] = [];
    const bus = { report: (input: unknown) => seen.push(input) };
    reportDeny(
      contextWith(() => bus),
      DENY,
    );
    assert.equal(seen.length, 1);
    assert.equal((seen[0] as { source: string }).source, "sentinel");
  });
});
