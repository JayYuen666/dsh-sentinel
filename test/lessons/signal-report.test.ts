// test/lessons/signal-report.test.ts —— 门禁/续跑经验信号出口：服务发现、fire-and-forget 与失败日志。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { signalReporterOf } from "../../lib/lessons/signal-report.ts";
import type { LessonSignal } from "../../lib/lessons/signal-report.ts";
import { loggedText } from "../setup-logs.ts";

const NOTHING: unknown = undefined;

const SIGNAL: LessonSignal = {
  category: "gate-failure",
  cwd: "/work/demo",
  sessionId: "s-1",
  signature: "pnpm check",
  detail: "check failed",
  evidence: { problem: "code-failure" },
};

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("signalReporterOf：经验总线信号出口", () => {
  it("没有取值接口或总线缺席时静默跳过", () => {
    assert.doesNotThrow(() => {
      signalReporterOf(undefined)(SIGNAL);
      signalReporterOf(() => NOTHING)(SIGNAL);
      signalReporterOf(() => ({}))(SIGNAL);
    });
  });

  it("取到总线后以服务为 this 调用 report，并带上来源标识", () => {
    const seen: unknown[] = [];
    const service = {
      marker: "bus",
      async report(this: { marker: string }, input: unknown): Promise<unknown> {
        assert.equal(this.marker, "bus");
        seen.push(input);
        return { ok: true };
      },
    };
    signalReporterOf(() => service)(SIGNAL);
    assert.deepEqual(seen, [{ source: "sentinel", ...SIGNAL }]);
  });

  it("服务读取抛错只落日志", async () => {
    signalReporterOf(() => {
      throw new Error("get boom");
    })(SIGNAL);
    await flush();
    assert.ok(loggedText().includes("[sentinel] lesson signal report failed:"));
  });

  it("上报同步抛错或异步拒绝都落到同一个失败出口", async () => {
    signalReporterOf(() => ({
      report: () => {
        throw new Error("sync boom");
      },
    }))(SIGNAL);
    signalReporterOf(() => ({
      report: async () => {
        throw new Error("async boom");
      },
    }))(SIGNAL);
    await flush();
    const text = loggedText();
    assert.ok(text.includes("sync boom"));
    assert.ok(text.includes("async boom"));
  });
});
