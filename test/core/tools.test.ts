import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { BUILTIN_BASE } from "../../lib/settings-schema.ts";
import type { SentinelState } from "../../lib/core/state.ts";
import {
  sentinelPreviewTool,
  sentinelStatusTool,
  type SentinelPreviewValue,
} from "../../lib/core/tools.ts";

const STATE: SentinelState = {
  guard: { denied: 3, byRule: { noVerify: 2, rmrf: 1 } },
  gate: { runs: 4, fails: 1 },
  rescue: { resumptions: 2, maxTokensContinues: 1, reasks: 0 },
  lessons: { armed: 5, injected: 2 },
  results: { total: 9, succeeded: 6, failed: 3 },
  yielded: ["lessons"],
};

describe("sentinel_status", () => {
  it("报告开关、让出优先与计数快照", async () => {
    const settings = { ...BUILTIN_BASE, gateEnabled: false };
    const tool = sentinelStatusTool({
      version: "1.2.3",
      state: () => STATE,
      settings: () => settings,
    });
    const value = await tool.execute({}, {} as never);
    assert.deepEqual(value, {
      version: "1.2.3",
      segments: [
        { name: "guard", state: "active" },
        { name: "gate", state: "disabled" },
        { name: "rescue", state: "active" },
        { name: "lessons", state: "yielded" },
      ],
      settings: {
        guardEnabled: true,
        gateEnabled: false,
        rescueEnabled: true,
        lessonsEnabled: true,
      },
      counters: {
        guard: {
          denied: 3,
          byRule: [
            { rule: "noVerify", count: 2 },
            { rule: "rmrf", count: 1 },
          ],
        },
        gate: { runs: 4, fails: 1 },
        rescue: { resumptions: 2, maxTokensContinues: 1, reasks: 0 },
        lessons: { armed: 5, injected: 2 },
        results: { total: 9, succeeded: 6, failed: 3 },
        yielded: ["lessons"],
      },
    });
    const blocks = tool.output.render({}, value);
    assert.deepEqual(blocks, [{ type: "text", text: JSON.stringify(value, null, 2) }]);
  });

  it("让出优先于关闭：关闭的段仍在 yielded 时报告 yielded", async () => {
    const tool = sentinelStatusTool({
      version: "v",
      state: () => ({ ...STATE, yielded: ["gate"] }),
      settings: () => ({ ...BUILTIN_BASE, gateEnabled: false }),
    });
    const value = (await tool.execute({}, {} as never)) as {
      segments: { name: string; state: string }[];
    };
    assert.equal(value.segments.find((segment) => segment.name === "gate")?.state, "yielded");
  });
});

describe("sentinel_preview", () => {
  it("把假设调用原样交给预判函数，并只回三档形状", async () => {
    const seen: { name: string; args: Record<string, unknown> }[] = [];
    const tool = sentinelPreviewTool({
      preview: async (_exec, name, args) => {
        seen.push({ name, args });
        return { verdict: "ask", reason: "需要审批" };
      },
    });
    const value = (await tool.execute(
      { tool: "bash", arguments: { command: "rm -rf ./x" } },
      {} as never,
    )) as SentinelPreviewValue;
    assert.deepEqual(value, { tool: "bash", verdict: "ask", reason: "需要审批" });
    assert.deepEqual(seen, [{ name: "bash", args: { command: "rm -rf ./x" } }]);
  });

  it("省略 arguments 时按空对象判定，allow 不带 reason", async () => {
    const seen: Record<string, unknown>[] = [];
    const tool = sentinelPreviewTool({
      preview: async (_exec, _name, args) => {
        seen.push(args);
        return { verdict: "allow" };
      },
    });
    const value = (await tool.execute({ tool: "read" }, {} as never)) as SentinelPreviewValue;
    assert.deepEqual(value, { tool: "read", verdict: "allow" });
    assert.deepEqual(seen, [{}]);
  });

  it("拒绝非对象参数、空工具名与非对象 arguments", async () => {
    const tool = sentinelPreviewTool({
      preview: async () => ({ verdict: "allow" }),
    });
    const call = (args: unknown): Promise<unknown> => tool.execute(args, {} as never);
    await assert.rejects(call(null), /参数必须是对象/u);
    await assert.rejects(call([]), /参数必须是对象/u);
    await assert.rejects(call({ tool: "" }), /tool 必须是非空字符串/u);
    await assert.rejects(call({ tool: "bash", arguments: [] }), /arguments 必须是对象/u);
  });
});
