/**
 * 等价用例（投影的验收内容，danger-guard 侧）：同一个事件数组分别传入
 *   - 扫描读法：shared `scanToolEvents`，与
 *   - 投影读法：折叠（test/ledger-fold.ts 沿单元的 `init`/`apply` 驱动，与官方 drive
 *     同一条路）+ 读侧换算（callsOf / resultsOf）。
 * 断言两张记录在判定消费的字段上逐值相等（判定侧因此不必区分两条读法）。夹具的 seq 递增器保证
 * 「事件位 = 数组下标」，那正是官方 `seq = log.length` 连号契约下的同一个值。
 */

import { beforeEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import { scanToolEvents, type SessionEvent } from "@jayyuen66/dsh-plugin-shared/tool";
import {
  LEDGER_KEY,
  asLedger,
  callsOf,
  cwdSnapshotsOf,
  resultsOf,
  toolLedgerProjection,
} from "../../lib/guard/tool-ledger.ts";
import type { LedgerCallRow, LedgerResultRow, ToolLedger } from "../../lib/guard/tool-ledger.ts";
import { foldLedger, EMPTY_HEADER, INIT_PLACEHOLDER } from "./ledger-fold.ts";
import { badEvent, call, ptcCall, ptcSettle, unrelated, result } from "./fixtures/events.ts";

/** 单张记录的行数上限。写数字而不是引常量：下面那组窗口用例的价值就是把 2000 这档闸门
 *  锁定（超一行即作废、刚好一行不作废），lib 侧改窗口必须让这些用例一起红。 */
const LEDGER_WINDOW = 2000;

/** 三处重复的事件类型字面量：集中一处，夹具改类型时只动这里。 */
const TOOL_RESULT = "tool/result";
const WORKSPACE_CHANGE = "workspace-root/change";
/** 远端执行宿主的目录：多条 `workspace-root/change` 用例共用，避免重复字面量。 */
const REMOTE_CWD = "/repo/remote";

/** 一行缺 callId 的结算行（results 侧坏水位/行序用例的原料）。 */
const resultRowAt = (seq: number): LedgerResultRow => ({
  callId: null,
  isError: false,
  seq,
});

/** 一行缺 callId 的调用行（坏水位/行序用例的原料；seq 是唯一的可变位）。 */
const callRowAt = (seq: number): LedgerCallRow => ({
  name: "read",
  callId: null,
  arguments: {},
  badArguments: false,
  seq,
});

// 事件先攒进本模块的数组，再由用例一次传入两条读法（seq 递增与 `brand` 标记都由夹具补）。
const collected: SessionEvent[] = [];

/** 与 fixtures/events.ts 的 seq 归零同一条纪律：残留事件会和新事件撞事件位，
 *  把一处失败放大成连环红。每个顶层 describe 各挂一次（钩子不能直接挂在文件根上）。 */
const resetCollected = (): void => {
  collected.length = 0;
};

/** JSON 往返：持久缓存那一层的真实路径。 */
function jsonRoundTrip(value: unknown): unknown {
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- 判据要的正是 JSON 语义：undefined 键在 stringify 时整个消失
  return JSON.parse(JSON.stringify(value));
}

/** `read` 调用的**原始 arguments JSON 串**（官方 `tool/call.arguments` 是模型产出的字符串，
 *  不是对象）：十处日志夹具共用同一个目标文件，散着写改一处就漏。期望值一侧写的是
 *  对象形状（`{ file_path: "/a/b.ts" }`），两者不互引 ⇒ 断言不是同值复读。 */
const READ_ARGUMENTS_JSON = '{"file_path":"/a/b.ts"}';

function pendingEvents(): SessionEvent[] {
  return collected.splice(0);
}
function push(...evs: SessionEvent[]): void {
  collected.push(...evs);
}

/** 两侧对照：折叠记录必须与全量扫描一字不差。交回折叠出来的可信记录，用例再各自钉
 *  「这一串事件本该折出哪几行」——两条读法同源（都走 shared `toolEventRowsOf`），只比
 *  两侧同值证明不了字段读对了，所以每条用例都另写一份字面期望值。 */
function assertSameLedger(): ToolLedger {
  const evs = pendingEvents();
  const scanned = scanToolEvents(evs);
  const state = foldLedger(evs);
  const usable = asLedger(state);
  assert.ok(usable !== undefined, "本用例的日志是完整折叠的，不该作废");
  assert.deepEqual(callsOf(usable), scanned.calls);
  assert.deepEqual(
    resultsOf(usable),
    scanned.results.map(({ callId, isError, seq }) => ({ callId, isError, seq })),
  );
  assert.equal(usable.length, evs.length, "logSeq 基准 = 全量扫描的 evs.length");
  return usable;
}

describe("投影记录 ≡ scanToolEvents", () => {
  beforeEach(resetCollected);

  it("空日志：两张表都空，logSeq 为 0", () => {
    const state = foldLedger([]);
    assert.deepEqual(state, { calls: [], results: [], length: 0, dropped: false });
    assert.deepEqual(callsOf(state), []);
    assert.deepEqual(resultsOf(state), []);
  });

  it("read → result 成功配对", () => {
    push(call("c1", "read", READ_ARGUMENTS_JSON), result("c1"));
    const ledger = assertSameLedger();
    assert.deepEqual(ledger.calls, [
      {
        name: "read",
        callId: "c1",
        arguments: { file_path: "/a/b.ts" },
        badArguments: false,
        seq: 0,
      },
    ]);
    assert.deepEqual(ledger.results, [{ callId: "c1", isError: false, seq: 1 }]);
  });

  it("edit 成功后又有第二次 read（新鲜度形态）", () => {
    push(
      call("c1", "read", READ_ARGUMENTS_JSON),
      result("c1"),
      call("c2", "edit", '{"file_path":"/a/b.ts","old_text":"x","new_text":"y"}'),
      result("c2"),
      call("c3", "read", READ_ARGUMENTS_JSON),
      result("c3"),
    );
    const ledger = assertSameLedger();
    assert.deepEqual(
      ledger.calls.map((row) => [row.callId, row.seq]),
      [
        ["c1", 0],
        ["c2", 2],
        ["c3", 4],
      ],
    );
    assert.deepEqual(ledger.calls[1]?.arguments, {
      file_path: "/a/b.ts",
      old_text: "x",
      new_text: "y",
    });
    assert.deepEqual(
      ledger.results.map((row) => [row.callId, row.seq]),
      [
        ["c1", 1],
        ["c2", 3],
        ["c3", 5],
      ],
    );
  });

  it("检索三形态（pattern 规则与 strict-relative 规则的 args 形状都进表）", () => {
    push(
      call("g1", "grep", '{"pattern":"b","path":"/a","include":"*.ts"}'),
      result("g1"),
      call("z1", "zg_search", '{"query":"b","root":"/a"}'),
      result("z1", true),
    );
    const ledger = assertSameLedger();
    assert.deepEqual(ledger.calls, [
      {
        name: "grep",
        callId: "g1",
        arguments: { pattern: "b", path: "/a", include: "*.ts" },
        badArguments: false,
        seq: 0,
      },
      {
        name: "zg_search",
        callId: "z1",
        arguments: { query: "b", root: "/a" },
        badArguments: false,
        seq: 2,
      },
    ]);
    assert.deepEqual(ledger.results, [
      { callId: "g1", isError: false, seq: 1 },
      { callId: "z1", isError: true, seq: 3 },
    ]);
  });

  it("失败的结果位（isError 两侧同读）", () => {
    push(call("c1", "read", READ_ARGUMENTS_JSON), result("c1", true));
    const ledger = assertSameLedger();
    assert.deepEqual(ledger.results, [{ callId: "c1", isError: true, seq: 1 }]);
    assert.deepEqual(ledger.calls, [
      {
        name: "read",
        callId: "c1",
        arguments: { file_path: "/a/b.ts" },
        badArguments: false,
        seq: 0,
      },
    ]);
  });

  it("子调用：PTC 的 start 记调用、dispatch 记成败", () => {
    push(
      ptcCall("s1", "read", { file_path: "/a/b.ts" }),
      ptcSettle("s1", "read", false),
      ptcCall("s2", "edit", { file_path: "/a/c.ts", new_text: "n" }),
      ptcSettle("s2", "edit", true),
    );
    const ledger = assertSameLedger();
    assert.deepEqual(ledger.calls, [
      {
        name: "read",
        callId: "s1",
        arguments: { file_path: "/a/b.ts" },
        badArguments: false,
        seq: 0,
      },
      {
        name: "edit",
        callId: "s2",
        arguments: { file_path: "/a/c.ts", new_text: "n" },
        badArguments: false,
        seq: 2,
      },
    ]);
    assert.deepEqual(ledger.results, [
      { callId: "s1", isError: false, seq: 1 },
      { callId: "s2", isError: true, seq: 3 },
    ]);
  });

  it("非工具事件与 str_replace_editor 混排（不进表的行也不占位丢序）", () => {
    push(
      unrelated(),
      call("c1", "read", READ_ARGUMENTS_JSON),
      unrelated(),
      call("c2", "str_replace_editor", '{"command":"view","path":"/a/b.ts"}'),
      result("c2"),
      unrelated(),
      result("c1"),
    );
    const ledger = assertSameLedger();
    assert.deepEqual(ledger.calls, [
      {
        name: "read",
        callId: "c1",
        arguments: { file_path: "/a/b.ts" },
        badArguments: false,
        seq: 1,
      },
      {
        name: "str_replace_editor",
        callId: "c2",
        arguments: { command: "view", path: "/a/b.ts" },
        badArguments: false,
        seq: 3,
      },
    ]);
    assert.deepEqual(ledger.results, [
      { callId: "c2", isError: false, seq: 4 },
      { callId: "c1", isError: false, seq: 6 },
    ]);
    assert.equal(ledger.length, 7, "非记录事件照样占一位");
  });

  it("坏事件一律跳过；缺 name 的调用不出行，两侧读法仍逐字同值", () => {
    push(
      badEvent({ type: "tool/call", data: { arguments: "{}" } }),
      badEvent({ type: "tool/call", data: { name: "", callId: "c0" } }),
      badEvent({ type: "tool/call", data: "nope" }),
      badEvent({ type: "whatever", data: {} }),
      call("c9", "read", "{not json"),
      badEvent({ type: TOOL_RESULT, data: {} }),
    );
    const usable = assertSameLedger();
    assert.deepEqual(usable.calls, [
      { name: "read", callId: "c9", arguments: {}, badArguments: true, seq: 4 },
    ]);
    assert.deepEqual(usable.results, []);
    assert.equal(usable.length, 6, "滤掉出行 ≠ 滤掉事件位");
    assert.deepEqual(callsOf(usable), usable.calls);
  });

  it("无 callId 的极旧契约调用（扫描器记 callId=undefined，host 侧造 nc:<seq> 键）", () => {
    push(
      badEvent({ type: "tool/call", data: { name: "read", arguments: READ_ARGUMENTS_JSON } }),
      badEvent({ type: TOOL_RESULT, data: { message: { source: {}, content: [] } } }),
    );
    const ledger = assertSameLedger();
    assert.deepEqual(ledger.calls, [
      {
        name: "read",
        callId: null,
        arguments: { file_path: "/a/b.ts" },
        badArguments: false,
        seq: 0,
      },
    ]);
    assert.equal(callsOf(ledger)[0]?.callId, undefined, "读回侧交回 undefined 而不是 null/空串");
    assert.deepEqual(ledger.results, []);
  });

  it("长日志（1000 次读 + 结算）逐项同解", () => {
    const evs: SessionEvent[] = [];
    for (let index = 0; index < 1000; index += 1) {
      const id = `c${String(index)}`;
      evs.push(call(id, "read", `{"file_path":"/a/f${String(index)}.ts"}`), result(id));
    }
    push(...evs);
    const ledger = assertSameLedger();
    assert.equal(ledger.dropped, false);
    assert.equal(ledger.calls.length, 1000);
    assert.equal(ledger.results.length, 1000);
    assert.deepEqual(ledger.calls[0], {
      name: "read",
      callId: "c0",
      arguments: { file_path: "/a/f0.ts" },
      badArguments: false,
      seq: 0,
    });
    assert.deepEqual(ledger.results.at(-1), { callId: "c999", isError: false, seq: 1999 });
  });
});

describe("采信门：什么时候不作废", () => {
  beforeEach(resetCollected);

  it("事件位跳号（折叠起点不在日志开头）⇒ 作废，读侧交回 undefined", () => {
    const gap = badEvent({
      type: "tool/call",
      data: { name: "read", arguments: "{}" },
      seq: 9,
    });
    const state = foldLedger([gap]);
    assert.equal(state.dropped, true);
    assert.equal(asLedger(state), undefined, "宁可不给答案，也不给一份缺前缀的记录");
    assert.equal(scanToolEvents([gap]).calls.length, 1);
  });

  it("作废是粘性的：后续事件只跟长度，不再维护表", () => {
    const gap = badEvent({
      type: "tool/call",
      data: { name: "read", arguments: "{}" },
      seq: 9,
    });
    const state = foldLedger([gap, call("c1", "read", READ_ARGUMENTS_JSON), result("c1")]);
    assert.equal(state.dropped, true);
    assert.deepEqual(state.calls, []);
    assert.equal(state.length, 10, "长度停在跳号那一位的后一格");
  });

  it(`记录超过窗口（${String(LEDGER_WINDOW)} 行）⇒ 作废而不是裁半给人看`, () => {
    const evs: SessionEvent[] = [];
    for (let index = 0; index <= LEDGER_WINDOW; index += 1) {
      evs.push(call(`k${String(index)}`, "read", READ_ARGUMENTS_JSON));
    }
    const state = foldLedger(evs);
    assert.equal(state.dropped, true);
    assert.deepEqual(state.calls, []);
    assert.equal(asLedger(state), undefined);
  });

  it("刚好等于窗口长度不作废（边界在窗口内仍采信）", () => {
    const calls: SessionEvent[] = [];
    for (let index = 0; index < LEDGER_WINDOW; index += 1) {
      calls.push(call(`k${String(index)}`, "read", READ_ARGUMENTS_JSON));
    }
    const state = foldLedger(calls);
    assert.equal(state.dropped, false);
    assert.equal(state.calls.length, LEDGER_WINDOW);
    const settled = [...calls];
    for (let index = 0; index < LEDGER_WINDOW; index += 1) {
      settled.push(result(`k${String(index)}`));
    }
    const both = foldLedger(settled);
    assert.equal(both.dropped, false);
    assert.equal(both.results.length, LEDGER_WINDOW);
  });

  it("results 单表越窗同样作废", () => {
    const evs: SessionEvent[] = [];
    for (let index = 0; index <= LEDGER_WINDOW; index += 1) {
      evs.push(result(`r${String(index)}`));
    }
    assert.equal(foldLedger(evs).dropped, true);
  });
});

describe("stateOf 回填与单元形状", () => {
  beforeEach(resetCollected);

  it("json 往返后的状态仍被采信（持久缓存那条路）", () => {
    push(call("c1", "read", READ_ARGUMENTS_JSON), result("c1"));
    const state = foldLedger(pendingEvents());
    // 持久缓存那一层按 JSON 写到磁盘，这条用例钉的就是那条路。
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- 判据要的正是 JSON 语义：undefined 键在 stringify 时整个消失、structuredClone 会留着它 ⇒ 换成后者即测不到那一位，用例失去对象
    const restored = asLedger(JSON.parse(JSON.stringify(state)));
    assert.ok(restored !== undefined, "状态里没有 undefined 键可被 stringify 丢掉");
    assert.deepEqual(callsOf(restored), callsOf(state));
    assert.deepEqual(resultsOf(restored), resultsOf(state));
  });

  it("旧缓存的 result callId:null 在读侧丢弃（新行不再写 null，旧坏行也不能交给判定）", () => {
    const legacy: ToolLedger = {
      calls: [],
      results: [resultRowAt(0)],
      length: 1,
      dropped: false,
    };
    assert.deepEqual(resultsOf(legacy), []);
  });

  it("callId 为 null 的行经 JSON 往返仍是 null（哨兵位不会在 stringify 时整个消失）", () => {
    const state = {
      calls: [callRowAt(0)],
      results: [],
      length: 1,
      dropped: false,
    };
    const restored = asLedger(jsonRoundTrip(state));
    assert.ok(restored !== undefined, "带 null callId 的行仍被采信");
    assert.equal(callsOf(restored)[0]?.callId, undefined, "读侧按记录契约把 null 折成 undefined");
  });

  it("坏回填值一律 undefined", () => {
    for (const bad of [
      undefined,
      null,
      "x",
      7,
      {},
      { calls: "no", results: [], length: 0, dropped: false },
    ]) {
      assert.equal(asLedger(bad), undefined);
    }
  });

  it("结构不变量：行序必须按 seq 严格升序、length 必须大于最大行内 seq（坏水位不得被采信）", () => {
    const disordered = {
      calls: [callRowAt(1), callRowAt(0)],
      results: [],
      length: 2,
      dropped: false,
    };
    assert.equal(asLedger(disordered), undefined, "行序倒挂 ⇒ 不采信");
    const duplicate = {
      calls: [callRowAt(0), callRowAt(0)],
      results: [],
      length: 1,
      dropped: false,
    };
    assert.equal(asLedger(duplicate), undefined, "重复 seq 同样不采信");
    const shortLength = {
      calls: [callRowAt(0)],
      results: [],
      length: 1,
      dropped: false,
    };
    const staleLength = {
      calls: [callRowAt(3)],
      results: [],
      length: 3,
      dropped: false,
    };
    assert.equal(asLedger(staleLength), undefined, "length 不大于行内 seq ⇒ 水位错位，不采信");
    assert.ok(asLedger(shortLength) !== undefined, "合法形状（length > seq）仍采信");
    assert.equal(
      asLedger({ calls: [], results: [resultRowAt(1), resultRowAt(0)], length: 2, dropped: false }),
      undefined,
      "results 行序倒挂 ⇒ 不采信",
    );
    assert.equal(
      asLedger({ calls: [], results: [resultRowAt(0), resultRowAt(0)], length: 1, dropped: false }),
      undefined,
      "results 重复 seq ⇒ 不采信",
    );
    assert.equal(
      asLedger({ calls: [], results: [resultRowAt(3)], length: 3, dropped: false }),
      undefined,
      "只有 results 越水位 ⇒ 不采信",
    );
    assert.ok(
      asLedger({ calls: [], results: [resultRowAt(2)], length: 3, dropped: false }) !== undefined,
      "results 的合法水位仍采信",
    );
  });

  it("重发送幂等：seq 已折过的同一事件再投一遍，行不重复追加（不提前撞窗口作废）", () => {
    const first = call("c1", "read", READ_ARGUMENTS_JSON);
    const settled = result("c1");
    const state = foldLedger([first, settled]);
    const replayed = toolLedgerProjection.apply(state, first);
    assert.deepEqual(replayed.calls, state.calls, "重放不追加第二份拷贝");
    assert.equal(replayed.length, state.length, "长度也不前移");
    const replayedResult = toolLedgerProjection.apply(replayed, settled);
    assert.deepEqual(replayedResult.results, state.results, "结算行重放不追加");
    assert.equal(replayedResult.length, state.length, "结算行重放长度也不前移");
    assert.ok(asLedger(replayedResult) !== undefined);
  });

  it("asLedger 按对象身份记忆化：同一份状态重复读取交回同一份解析结果", () => {
    const value = {
      calls: [{ name: "read", callId: null, arguments: {}, badArguments: false, seq: 0 }],
      results: [],
      length: 1,
      dropped: false,
    };
    const first = asLedger(value);
    assert.ok(first !== undefined);
    assert.equal(asLedger(value), first, "同一对象同一结果（不做第二遍 safeParse）");
    assert.equal(asLedger("still-not-an-object"), undefined, "非对象输入照旧直接判");
  });

  it("行里的可选位在状态中是 null（不是缺席）", () => {
    push(badEvent({ type: "tool/call", data: { name: "read", arguments: "{}" } }));
    const state = foldLedger(pendingEvents());
    assert.equal(state.calls[0]?.callId, null);
    assert.equal(callsOf(state)[0]?.callId, undefined, "读回 shared 记录时还原成 undefined");
  });

  it("持久行的 name 为 null 或缺失 ⇒ 判为不可采信，回退全量扫描", () => {
    assert.equal(
      asLedger({
        calls: [{ name: null, callId: null, arguments: {}, badArguments: false, seq: 0 }],
        results: [],
        length: 1,
        dropped: false,
      }),
      undefined,
      "name 为 null 的形状不得被当成可信记录",
    );
    const missingKey = {
      calls: [{ callId: null, arguments: {}, badArguments: false, seq: 0 }],
      results: [],
      length: 1,
      dropped: false,
    };
    assert.equal(asLedger(missingKey), undefined);
    for (const name of [7, {}, [], true]) {
      assert.equal(
        asLedger({
          calls: [{ name, callId: null, arguments: {}, badArguments: false, seq: 0 }],
          results: [],
          length: 1,
          dropped: false,
        }),
        undefined,
        `name=${JSON.stringify(name)} 不得被采信`,
      );
    }
  });

  it("持久缓存里的行数超过窗口时判为不可采信", () => {
    const rows = Array.from({ length: LEDGER_WINDOW + 1 }, (_value, index) => ({
      name: "read",
      callId: null,
      arguments: {},
      badArguments: false,
      seq: index,
    }));
    assert.equal(
      asLedger({ calls: rows, results: [], length: LEDGER_WINDOW + 1, dropped: false }),
      undefined,
    );
  });

  it("调用行记下调用发生时的 cwd；workspace-root/change 只影响之后的调用", () => {
    push(call("c1", "read", READ_ARGUMENTS_JSON), result("c1"));
    const move = badEvent({
      type: WORKSPACE_CHANGE,
      data: { cwd: "/repo/two" },
    });
    push(move, call("c2", "read", READ_ARGUMENTS_JSON), result("c2"));
    const evs = pendingEvents();
    const state = foldLedger(evs, { cwd: "/repo/one" });
    assert.equal(state.calls[0]?.cwd, "/repo/one");
    assert.equal(state.calls[1]?.cwd, "/repo/two");
    assert.equal(state.cwd, "/repo/two");
  });

  it("坏 seq 的事件不进目录快照表（回退扫描只认安全整数位）", () => {
    // type-escape: 官方事件 seq 是品牌整数；这里故意造坏事件验证防御分支，只在本用例成立。
    const event = {
      ...call("c1", "read", READ_ARGUMENTS_JSON),
      seq: "x",
    } as unknown as SessionEvent;
    assert.equal(cwdSnapshotsOf([event], {}).size, 0);
  });

  it("environment 出现但 id 不可读记空串哨兵（仍按远程处理）", () => {
    const remote = badEvent({
      type: WORKSPACE_CHANGE,
      data: { cwd: REMOTE_CWD, environment: {} },
    });
    push(remote, call("c1", "read", READ_ARGUMENTS_JSON), result("c1"));
    const state = foldLedger(pendingEvents());
    assert.equal(state.calls[0]?.environmentId, "");
  });

  it("host 字段（0.3.0 起的写法）同样记进调用行", () => {
    const remote = badEvent({
      type: WORKSPACE_CHANGE,
      data: { cwd: REMOTE_CWD, host: { id: "host-1" } },
    });
    push(remote, call("c1", "read", READ_ARGUMENTS_JSON), result("c1"));
    const state = foldLedger(pendingEvents());
    assert.equal(state.calls[0]?.environmentId, "host-1");
  });

  it("新旧两位同时出现时以 host 为准", () => {
    const remote = badEvent({
      type: WORKSPACE_CHANGE,
      // type-escape: 过渡期事件可能同时带着两位；这里造出那种形状验证优先级。
      data: { cwd: REMOTE_CWD, host: { id: "host-1" }, environment: { id: "env-old" } },
    });
    push(remote, call("c1", "read", READ_ARGUMENTS_JSON), result("c1"));
    const state = foldLedger(pendingEvents());
    assert.equal(state.calls[0]?.environmentId, "host-1");
  });

  it("坏 cwd 的目录变更不清空上一份快照", () => {
    const badMove = badEvent({
      type: WORKSPACE_CHANGE,
      data: { cwd: "relative/not-absolute" },
    });
    push(badMove, call("c1", "read", READ_ARGUMENTS_JSON), result("c1"));
    const state = foldLedger(pendingEvents(), { cwd: "/repo/one" });
    assert.equal(state.calls[0]?.cwd, "/repo/one");
  });

  it("换执行环境时上一份 cwd 不沿用（旧目录属于旧环境）", () => {
    const remote = badEvent({ type: WORKSPACE_CHANGE, data: { environment: { id: "env-1" } } });
    push(remote, call("c1", "read", READ_ARGUMENTS_JSON), result("c1"));
    const state = foldLedger(pendingEvents(), { cwd: "/repo/one" });
    assert.equal(state.calls[0]?.cwd, undefined, "不能把远端调用记到本机旧目录");
    assert.equal(state.calls[0]?.environmentId, "env-1");
  });

  it("远程环境选择记进调用行；回到本地时清掉环境键", () => {
    const remote = badEvent({
      type: WORKSPACE_CHANGE,
      data: { cwd: REMOTE_CWD, environment: { id: "env-1" } },
    });
    push(remote, call("c1", "read", READ_ARGUMENTS_JSON), result("c1"));
    const local = badEvent({
      type: WORKSPACE_CHANGE,
      data: { cwd: "/repo/local" },
    });
    push(local, call("c2", "read", READ_ARGUMENTS_JSON), result("c2"));
    const state = foldLedger(pendingEvents());
    assert.equal(state.calls[0]?.environmentId, "env-1");
    assert.equal(callsOf(state)[0]?.environmentId, "env-1");
    assert.equal(state.calls[1]?.environmentId, undefined);
    assert.equal("environmentId" in (state.calls[1] ?? {}), false, "回本地是删键，不是留旧远程");
  });

  it("旧版 working-directory/change 也更新 cwd 并清掉远程环境", () => {
    const remote = badEvent({
      type: WORKSPACE_CHANGE,
      data: { cwd: "/repo/start", environment: { id: "env-1" } },
    });
    const legacy = badEvent({
      type: "working-directory/change",
      data: { cwd: "/repo/legacy" },
    });
    push(remote, legacy, call("c1", "read", READ_ARGUMENTS_JSON), result("c1"));
    const state = foldLedger(pendingEvents());
    assert.equal(state.calls[0]?.cwd, "/repo/legacy");
    assert.equal(state.calls[0].environmentId, undefined);
  });

  it("取消码 `ABORTED` 的稳定错误码写进结果行（供门禁区分已派发/未派发）", () => {
    const edit = call("c1", "edit", '{"file_path":"/a/b.ts"}');
    const aborted = badEvent({
      type: TOOL_RESULT,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: "tool",
          id: "msg:c1",
          source: { kind: "tool", callId: "c1" },
          toolCallId: "c1",
          content: [],
          isError: true,
        },
        error: { name: "ToolError", code: "ABORTED", reason: "cancelled" },
      },
    });
    push(edit, aborted);
    const state = foldLedger(pendingEvents());
    assert.deepEqual(state.results, [
      { callId: "c1", isError: true, seq: 1, errorCode: "ABORTED" },
    ]);
    assert.deepEqual(resultsOf(state), [
      { callId: "c1", isError: true, seq: 1, errorCode: "ABORTED" },
    ]);
  });

  it("注册键、stateVersion 与 host-only 形状", () => {
    assert.equal(toolLedgerProjection.key, LEDGER_KEY);
    assert.equal(
      toolLedgerProjection.stateVersion,
      3,
      "call cwd/environment 与 result errorCode = 状态字段变了，官方要求递增",
    );
    assert.equal("wire" in toolLedgerProjection, false, "host-only：不进客户端快照");
    const first = call("c1", "read", "{}");
    const stepped = toolLedgerProjection.apply(
      toolLedgerProjection.init(EMPTY_HEADER as never, INIT_PLACEHOLDER),
      first,
    );
    assert.deepEqual(stepped, {
      calls: [{ name: "read", callId: "c1", arguments: {}, badArguments: false, seq: 0 }],
      results: [],
      length: 1,
      dropped: false,
    });
  });
});
