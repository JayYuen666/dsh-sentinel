// test/rescue/unfinished.test.ts —— 待办清单一共有多少条没做完（两个来源同一套计数语义）。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import type { UnfinishedSources } from "../../lib/rescue/unfinished.ts";
import { unfinishedOf } from "../../lib/rescue/unfinished.ts";

const TODO_TITLE = "todos 里那一条";

/** 一个什么都不交回的读取接口：用来表达「这条来源读不到」。 */
function absent(): void {
  // 读不到就什么都不交回。
}

function timelineThrows(): never {
  throw new Error("timeline boom");
}

function todosThrows(): never {
  throw new Error("todos boom");
}

/** timeline 的最小可用态：官方投影状态把对外视图放在 `view` 里，`view.error` 为空表示读得出来。 */
function fakeTimeline(view: Record<string, unknown>): Record<string, unknown> {
  return { sessionId: "s-1", view: { error: null, ...view } };
}

/** 两份来源，只给需要的那一份，另一份按读不到。 */
function sourcesOf(
  timeline: UnfinishedSources["getTimeline"],
  todos: UnfinishedSources["getTodos"],
): UnfinishedSources {
  return { getTimeline: timeline, getTodos: todos };
}

describe("unfinishedOf：timeline 优先", () => {
  it("timeline 在场时按它的未闭合项计数", () => {
    const summary = unfinishedOf(
      sourcesOf(
        () => fakeTimeline({ trees: [{ tasks: [{ status: "active" }, { status: "done" }] }] }),
        absent,
      ),
    );
    assert.deepEqual(summary, { source: "timeline", count: 1, items: [] });
  });

  it("timeline 在场但零条未闭合时不回落到 todos", () => {
    const summary = unfinishedOf(
      sourcesOf(
        () => fakeTimeline({ trees: [{ tasks: [{ status: "done" }] }] }),
        () => [{ status: "pending", content: TODO_TITLE }],
      ),
    );
    assert.deepEqual(summary, { source: "timeline", count: 0, items: [] });
  });

  it("四类未闭合状态都计入，done 与 retired 不计", () => {
    const tasks = [
      { status: "pending", title: "pending 项" },
      { status: "active", title: "active 项" },
      { status: "paused", title: "paused 项" },
      { status: "blocked", title: "blocked 项" },
      { status: "done", title: "done 项" },
      { status: "retired", title: "retired 项" },
    ];
    const summary = unfinishedOf(sourcesOf(() => fakeTimeline({ trees: [{ tasks }] }), absent));
    assert.equal(summary.count, 4);
    assert.deepEqual(summary.items, ["pending 项", "active 项", "paused 项", "blocked 项"]);
  });

  it("多棵树的任务一起数", () => {
    const summary = unfinishedOf(
      sourcesOf(
        () =>
          fakeTimeline({
            trees: [
              { tasks: [{ status: "active", title: "一" }] },
              { tasks: [{ status: "blocked", title: "二" }] },
            ],
          }),
        absent,
      ),
    );
    assert.deepEqual(summary, { source: "timeline", count: 2, items: ["一", "二"] });
  });
});

describe("unfinishedOf：timeline 读不到时回落 todos", () => {
  it("timeline 缺席时按 todos 计数", () => {
    const summary = unfinishedOf(
      sourcesOf(absent, () => [{ status: "pending", content: TODO_TITLE }]),
    );
    assert.deepEqual(summary, { source: "todos", count: 1, items: [TODO_TITLE] });
  });

  it("timeline 的 view.error 非空时视为不可用", () => {
    const summary = unfinishedOf(
      sourcesOf(
        () => ({ view: { error: "projection failed", trees: [] } }),
        () => [{ status: "in_progress", content: "正在做" }],
      ),
    );
    assert.deepEqual(summary, { source: "todos", count: 1, items: ["正在做"] });
  });

  it("view.error 是对象时同样视为不可用", () => {
    const summary = unfinishedOf(
      sourcesOf(
        () => ({ view: { error: { code: "BROKEN" }, trees: [] } }),
        () => [{ status: "pending", content: TODO_TITLE }],
      ),
    );
    assert.deepEqual(summary, { source: "todos", count: 1, items: [TODO_TITLE] });
  });

  it("状态里没有 view 时视为不可用", () => {
    const summary = unfinishedOf(
      sourcesOf(
        () => ({ trees: [{ tasks: [{ status: "active" }] }] }),
        () => [{ status: "pending", content: TODO_TITLE }],
      ),
    );
    assert.deepEqual(summary, { source: "todos", count: 1, items: [TODO_TITLE] });
  });

  it("todos 只认 pending 与 in_progress", () => {
    const summary = unfinishedOf(
      sourcesOf(absent, () => [
        { status: "pending", content: "a" },
        { status: "in_progress", content: "b" },
        { status: "completed", content: "c" },
      ]),
    );
    assert.deepEqual(summary, { source: "todos", count: 2, items: ["a", "b"] });
  });

  it("todos 不是数组时按读不到处理", () => {
    const summary = unfinishedOf(sourcesOf(absent, () => null));
    assert.deepEqual(summary, { source: "none", count: 0, items: [] });
  });
});

describe("unfinishedOf：两处都读不到", () => {
  it("交回无清单而不是零条未闭合", () => {
    const summary = unfinishedOf(sourcesOf(absent, absent));
    assert.deepEqual(summary, { source: "none", count: 0, items: [] });
  });

  it("读取接口抛错时按读不到降级", () => {
    assert.deepEqual(
      unfinishedOf(sourcesOf(timelineThrows, () => [{ status: "pending", content: TODO_TITLE }])),
      { source: "todos", count: 1, items: [TODO_TITLE] },
    );
    assert.deepEqual(unfinishedOf(sourcesOf(timelineThrows, todosThrows)), {
      source: "none",
      count: 0,
      items: [],
    });
  });

  it("条目文字读不到时只计数不点名", () => {
    const summary = unfinishedOf(
      sourcesOf(() => fakeTimeline({ trees: [{ tasks: [{ status: "active" }] }] }), absent),
    );
    assert.deepEqual(summary, { source: "timeline", count: 1, items: [] });
  });

  it("标题为空串时回落到 content", () => {
    const summary = unfinishedOf(
      sourcesOf(absent, () => [{ status: "pending", title: "", content: "正文" }]),
    );
    assert.deepEqual(summary, { source: "todos", count: 1, items: ["正文"] });
  });
});
