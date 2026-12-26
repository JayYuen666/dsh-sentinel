// test/core/state.test.ts —— 四段计数与共存让出（设置卡总览页读的那一份事实）。
//
// 两个判据各自独立：让出只看"同能力插件的服务可读吗"（可读才让出，缺席与 FAILED 都不让），
// 计数只看各段自己上报了几次。这里不碰宿主，`get` 与时钟都是替身。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { extractTextContent, type UserMessage } from "@deepseek-ai/dsh-llm/message";

import {
  createSentinelCounters,
  guardFromHits,
  SENTINEL_SEGMENTS,
  type SentinelSegment,
  yieldedSegmentsOf,
} from "../../lib/core/state.ts";
import { CLAIM_CAP, createSentinelRuntime } from "../../lib/core/runtime.ts";
import { noteRuleHit } from "../../lib/guard/judge-stats.ts";
import { CHECK_MESSAGES } from "../../lib/core/messages.ts";
import { BUILTIN_BASE } from "../../lib/settings-schema.ts";
import { loggedText } from "../setup-logs.ts";

const SESSION_ID = "s-1";

/** 日志替身：只把 warn 的原文记下来。 */
function loggerOf(): { readonly lines: string[]; readonly warn: (message: string) => void } {
  const lines: string[] = [];
  return {
    lines,
    warn: (message: string): void => {
      lines.push(message);
    },
  };
}

/** 服务读法替身：`present` 里的名字算可读，其余缺席。 */
function readerOf(present: readonly string[]): (name: string) => unknown {
  const table = new Set(present);
  return (name: string): unknown => (table.has(name) ? {} : undefined);
}

/** 四段全可读的读法：让出用例的「全都让」一端。 */
const ALL_PRESENT = readerOf(["dangerGuardStats", "qualityGate", "sessionRescue", "lessonLoop"]);

/** 只把消息正文记下来的发送端。 */
function collectorOf(): {
  readonly sent: string[];
  readonly sink: { readonly followup: (message: UserMessage) => void };
} {
  const sent: string[] = [];
  return {
    sent,
    sink: {
      followup: (message: UserMessage): void => {
        sent.push(extractTextContent(message.content));
      },
    },
  };
}

describe("yieldedSegmentsOf：共存让出", () => {
  const NO_OWN: ReadonlyMap<string, unknown> = new Map();

  it("四个服务都缺席时一段都不让", () => {
    const log = loggerOf();
    assert.deepEqual(yieldedSegmentsOf(readerOf([]), log, new Set(), NO_OWN), []);
    assert.deepEqual(log.lines, []);
  });

  it("只有可读的那一段让出", () => {
    const log = loggerOf();
    assert.deepEqual(yieldedSegmentsOf(readerOf(["qualityGate"]), log, new Set(), NO_OWN), [
      "gate",
    ]);
    assert.equal(log.lines.length, 1);
    assert.equal(log.lines[0]?.includes("gate yields to a coexisting plugin"), true);
  });

  it("宿主没有 get 面时按全都缺席处理（不让出，也不打日志）", () => {
    const log = loggerOf();
    assert.deepEqual(yieldedSegmentsOf(undefined, log, new Set(), NO_OWN), []);
    assert.deepEqual(log.lines, []);
  });

  it("同一段只提示一次，但每次调用仍如实列出让出段", () => {
    const log = loggerOf();
    const seen = new Set<SentinelSegment>();
    const first = yieldedSegmentsOf(ALL_PRESENT, log, seen, NO_OWN);
    const second = yieldedSegmentsOf(ALL_PRESENT, log, seen, NO_OWN);
    assert.deepEqual(first, [...SENTINEL_SEGMENTS]);
    assert.deepEqual(second, [...SENTINEL_SEGMENTS]);
    assert.equal(log.lines.length, SENTINEL_SEGMENTS.length);
  });

  it("四段顺序固定为 guard → gate → rescue → lessons", () => {
    const log = loggerOf();
    assert.deepEqual(yieldedSegmentsOf(ALL_PRESENT, log, new Set(), NO_OWN), [
      "guard",
      "gate",
      "rescue",
      "lessons",
    ]);
  });

  it("可读的服务正是本包自供的那一份时不让出", () => {
    const log = loggerOf();
    const ownService = {};
    const own = new Map<string, unknown>([["lessonLoop", ownService]]);
    const reader = (name: string): unknown => (name === "lessonLoop" ? ownService : undefined);
    assert.deepEqual(yieldedSegmentsOf(reader, log, new Set(), own), []);
    assert.deepEqual(log.lines, []);
  });

  it("每段的服务键与包名是固定的共存契约", () => {
    const expected = [
      ["dangerGuardStats", "guard", "dsh-danger-guard"],
      ["qualityGate", "gate", "dsh-quality-gate"],
      ["sessionRescue", "rescue", "dsh-session-rescue"],
      ["lessonLoop", "lessons", "dsh-lesson-loop"],
    ] as const;
    for (const [service, segment, pkg] of expected) {
      const log = loggerOf();
      assert.deepEqual(yieldedSegmentsOf(readerOf([service]), log, new Set(), NO_OWN), [segment]);
      assert.equal(log.lines[0]?.includes(pkg), true, service);
    }
  });

  it("同名服务被换成了另一份值，那一轮才让出", () => {
    const log = loggerOf();
    const own = new Map<string, unknown>([["lessonLoop", {}]]);
    assert.deepEqual(yieldedSegmentsOf(readerOf(["lessonLoop"]), log, new Set(), own), ["lessons"]);
  });
});

describe("createSentinelCounters：四段上报", () => {
  it("手动门禁结果记最近一次，旧快照不被后续写入改写", () => {
    const counters = createSentinelCounters({ guardOf: () => ({ denied: 0, byRule: {} }) });
    counters.noteManual({ runId: "r1", state: "running" });
    const snapshot = counters.state().gate.lastManual;
    assert.deepEqual(snapshot, { runId: "r1", state: "running" });
    counters.noteManual({
      runId: "r1",
      state: "failed",
      command: "pnpm test",
      problem: "code-failure",
    });
    assert.deepEqual(snapshot, { runId: "r1", state: "running" });
    assert.deepEqual(counters.state().gate.lastManual, {
      runId: "r1",
      state: "failed",
      command: "pnpm test",
      problem: "code-failure",
    });
  });

  it("门禁跑一次计一次 runs，失败另计 fails", () => {
    const counters = createSentinelCounters({ guardOf: () => ({ denied: 0, byRule: {} }) });
    counters.noteGate(true);
    counters.noteGate(false);
    counters.noteGate(false);
    assert.deepEqual(counters.state().gate, { runs: 3, fails: 2, lastManual: null });
  });

  it("中断恢复三种注入各记各的键", () => {
    const counters = createSentinelCounters({ guardOf: () => ({ denied: 0, byRule: {} }) });
    counters.noteRescue("resume");
    counters.noteRescue("continue");
    counters.noteRescue("continue");
    counters.noteRescue("reask");
    assert.deepEqual(counters.state().rescue, {
      resumptions: 1,
      maxTokensContinues: 2,
      reasks: 1,
    });
  });

  it("经验的 armed / injected 是最近一次的现量，不是累加", () => {
    const counters = createSentinelCounters({ guardOf: () => ({ denied: 0, byRule: {} }) });
    counters.noteLessons(3, 3);
    counters.noteLessons(5, 0);
    assert.deepEqual(counters.state().lessons, { armed: 5, injected: 0 });
  });

  it("最终工具结果按 isError 累计成功与失败，取出的快照不被后续结果改写", () => {
    const counters = createSentinelCounters({ guardOf: () => ({ denied: 0, byRule: {} }) });
    counters.noteResult(false);
    counters.noteResult(true);
    const snapshot = counters.state().results;
    counters.noteResult(true);
    counters.noteResult(false);
    assert.deepEqual(snapshot, { total: 2, succeeded: 1, failed: 1 });
    assert.deepEqual(counters.state().results, { total: 4, succeeded: 2, failed: 2 });
  });

  it("让出段每次实时读取，中途变化立刻反映", () => {
    let yielded: readonly SentinelSegment[] = [];
    const counters = createSentinelCounters({
      guardOf: () => ({ denied: 0, byRule: {} }),
      yieldedOf: () => yielded,
    });
    assert.deepEqual(counters.state().yielded, []);
    yielded = ["lessons"];
    assert.deepEqual(counters.state().yielded, ["lessons"]);
  });

  it("没有 yieldedOf 时 yielded 是空表", () => {
    const counters = createSentinelCounters({ guardOf: () => ({ denied: 0, byRule: {} }) });
    assert.deepEqual(counters.state().yielded, []);
  });

  it("总览计数跳过缺席的规则键，只累加有限值", () => {
    assert.deepEqual(guardFromHits({ rmrf: 2, pipeShell: undefined, nestedShellUnconfirmed: 3 }), {
      denied: 5,
      byRule: { rmrf: 2, nestedShellUnconfirmed: 3 },
    });
  });
});

describe("createSentinelRuntime：编排层装配", () => {
  it("settings 每次实时获取（热更新立刻生效）", () => {
    let enabled = true;
    const runtime = createSentinelRuntime({
      config: () => ({ ...BUILTIN_BASE, guardEnabled: enabled }),
      messages: () => CHECK_MESSAGES.zh,
    });
    assert.equal(runtime.settings().guardEnabled, true);
    enabled = false;
    assert.equal(runtime.settings().guardEnabled, false);
  });

  it("两副挂钩写进同一张队列，最后只发一条消息", () => {
    const runtime = createSentinelRuntime({
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
    });
    runtime.hooks.gate.compose(SESSION_ID, "g1", "- 门禁");
    runtime.hooks.rescue.compose(SESSION_ID, "rescue:unfinished", "- 清单");
    const collector = collectorOf();
    assert.equal(runtime.flushChecks(SESSION_ID, collector.sink), true);
    assert.equal(collector.sent.length, 1);
    const body = collector.sent.join("\n");
    assert.equal(body.includes("- 门禁"), true);
    assert.equal(body.includes("- 清单"), true);
  });

  it("门禁挂钩的 noteGate 直接进四段计数", () => {
    const runtime = createSentinelRuntime({
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
    });
    runtime.hooks.gate.noteGate(true);
    runtime.hooks.gate.noteGate(false);
    assert.deepEqual(runtime.state().gate, { runs: 2, fails: 1, lastManual: null });
  });

  it("中断恢复挂钩的 clear 只撤清单那一条，门禁条目留下", () => {
    const runtime = createSentinelRuntime({
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
    });
    runtime.hooks.gate.compose(SESSION_ID, "g1", "- 门禁");
    runtime.hooks.rescue.compose(SESSION_ID, "rescue:unfinished", "- 清单");
    runtime.hooks.rescue.clear(SESSION_ID);
    const collector = collectorOf();
    const flushed = runtime.hooks.gate.flush(SESSION_ID, collector.sink);
    assert.equal(flushed, true);
    const body = collector.sent.join("\n");
    assert.equal(body.includes("- 门禁"), true);
    assert.equal(body.includes("- 清单"), false);
  });

  it("flush 空表回 false", () => {
    const runtime = createSentinelRuntime({
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
    });
    const collector = collectorOf();
    assert.equal(runtime.flushChecks(SESSION_ID, collector.sink), false);
  });

  it("取文案抛错时 flush 只告警并回 false，不让事件派发以异常收场", () => {
    const runtime = createSentinelRuntime({
      config: () => BUILTIN_BASE,
      messages: () => {
        throw new Error("message boom");
      },
    });
    runtime.hooks.gate.compose(SESSION_ID, "g1", "- 门禁");
    const collector = collectorOf();
    assert.equal(runtime.flushChecks(SESSION_ID, collector.sink), false);
    assert.match(loggedText(), /check flush failed: Error: message boom/u);
  });

  it("发送 followup 抛错时记录失败日志并回 false", () => {
    const runtime = createSentinelRuntime({
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
    });
    runtime.hooks.gate.compose(SESSION_ID, "g1", "- 门禁");
    const result = runtime.flushChecks(SESSION_ID, {
      followup: (): void => {
        throw new Error("followup boom");
      },
    });
    assert.equal(result, false);
    assert.match(loggedText(), /check flush failed: Error: followup boom/u);
  });

  it("claim 在 ttl 内只放行一次，过期后再次放行", () => {
    let at = 1000;
    const runtime = createSentinelRuntime({
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
      now: () => at,
    });
    assert.equal(runtime.claim(SESSION_ID, "k", 100), true);
    assert.equal(runtime.claim(SESSION_ID, "k", 100), false);
    at += 101;
    assert.equal(runtime.claim(SESSION_ID, "k", 100), true);
  });

  it("claim 的 ttl 非有限时按 1ms 处理，不写出恒假的过期时刻", () => {
    let at = 0;
    const runtime = createSentinelRuntime({
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
      now: () => at,
    });
    assert.equal(runtime.claim(SESSION_ID, "k", Number.NaN), true);
    assert.equal(runtime.claim(SESSION_ID, "k", Number.NaN), false, "同一毫秒内仍被占位");
    at += 1;
    assert.equal(runtime.claim(SESSION_ID, "k", Number.NaN), true, "1ms 后重新可占");
  });

  it("claim 的键带会话维度：不同会话互不影响", () => {
    const runtime = createSentinelRuntime({
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
      now: () => 0,
    });
    assert.equal(runtime.claim(SESSION_ID, "k", 100), true);
    assert.equal(runtime.claim("s-2", "k", 100), true);
  });

  it("dropChecks 丢掉该会话的全部积压", () => {
    const runtime = createSentinelRuntime({
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
    });
    runtime.hooks.gate.compose(SESSION_ID, "g1", "- 门禁");
    runtime.dropChecks(SESSION_ID);
    const collector = collectorOf();
    assert.equal(runtime.flushChecks(SESSION_ID, collector.sink), false);
  });

  it("让出段由 get 现判并进 state().yielded", () => {
    const runtime = createSentinelRuntime({
      get: readerOf(["lessonLoop"]),
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
    });
    assert.deepEqual(runtime.state().yielded, ["lessons"]);
  });
});

describe("createSentinelCounters：守卫计数读默认的 judge-stats 命中表", () => {
  it("deny 档命中会被折进 denied 与 byRule", () => {
    const counters = createSentinelCounters();
    const before = counters.state().guard.denied;
    noteRuleHit("rmrf", "deny");
    const after = counters.state().guard;
    assert.ok(after.denied > before, "deny 命中要抬高 denied");
    assert.ok((after.byRule["rmrf"] ?? 0) >= 1, "byRule 按规则键如实给出");
  });
});

describe("createSentinelRuntime：让出段会随着服务消失被收回", () => {
  it("先让出、后服务消失时 seen 里的那一段被删掉，再出现会重新提示", () => {
    const log = loggerOf();
    let present = true;
    const runtime = createSentinelRuntime({
      get: (name: string): unknown => (present && name === "lessonLoop" ? {} : undefined),
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
      log,
    });
    assert.deepEqual(runtime.state().yielded, ["lessons"]);
    assert.equal(log.lines.length, 1);
    present = false;
    assert.deepEqual(runtime.state().yielded, []);
    present = true;
    assert.deepEqual(runtime.state().yielded, ["lessons"]);
    assert.equal(log.lines.length, 2, "收回之后再次出现要重新提示");
  });
});

describe("createSentinelRuntime：中断恢复挂钩的 flush 与编排层自己的两个入口", () => {
  it("rescue.flush 只取待办清单那一条，门禁条目留在队列里", () => {
    const runtime = createSentinelRuntime({
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
    });
    runtime.composeChecks(SESSION_ID, "gate", "g1", "- 门禁");
    runtime.composeChecks(SESSION_ID, "unfinished", "u1", "- 清单");
    const collector = collectorOf();
    assert.equal(runtime.hooks.rescue.flush(SESSION_ID, collector.sink), true);
    assert.equal(collector.sent.length, 1);
    const [line] = collector.sent;
    assert.ok(line !== undefined);
    assert.equal(line.includes("- 清单"), true);
    assert.equal(line.includes("- 门禁"), false);
    assert.equal(runtime.flushChecks(SESSION_ID, collector.sink), true);
  });

  it("removeCheck 按 kind + fingerprint 撤一条", () => {
    const runtime = createSentinelRuntime({
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
    });
    runtime.composeChecks(SESSION_ID, "gate", "g1", "- 甲");
    runtime.composeChecks(SESSION_ID, "gate", "g2", "- 乙");
    runtime.removeCheck(SESSION_ID, "gate", "g1");
    const collector = collectorOf();
    assert.equal(runtime.flushChecks(SESSION_ID, collector.sink), true);
    const [line] = collector.sent;
    assert.ok(line !== undefined, "撤掉一条后仍该发出合流消息");
    assert.equal(line.includes("- 甲"), false);
    assert.equal(line.includes("- 乙"), true);
  });
});

describe("createSentinelRuntime：单飞表的容量上限", () => {
  it("超过上限时从最旧的一条挤掉，新键仍放行", () => {
    const runtime = createSentinelRuntime({
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
      now: () => 0,
    });
    for (let index = 0; index < CLAIM_CAP; index += 1) {
      assert.equal(runtime.claim("s-1", `k-${String(index)}`, 1000), true);
    }
    assert.equal(runtime.claim("s-1", "k-new", 1000), true);
    assert.equal(runtime.claim("s-1", "k-new", 1000), false);
    assert.equal(runtime.claim("s-1", "k-0", 1000), true, "最旧的一条已被挤掉");
  });

  it("超过上限时挤掉最早过期的一条，而不是最早登记的一条", () => {
    const runtime = createSentinelRuntime({
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
      now: () => 0,
    });
    assert.equal(runtime.claim("s-1", "k-late", 500_000), true);
    assert.equal(runtime.claim("s-1", "k-early", 1000), true);
    for (let index = 0; index < CLAIM_CAP - 2; index += 1) {
      assert.equal(runtime.claim("s-1", `k-mid-${String(index)}`, 100_000), true);
    }
    assert.equal(runtime.claim("s-1", "k-new", 100_000), true);
    assert.equal(runtime.claim("s-1", "k-early", 1000), true, "最早过期的先被挤掉");
    assert.equal(runtime.claim("s-1", "k-late", 500_000), false, "登记更早但未过期的仍占位");
  });
});

describe("createSentinelRuntime：自供服务不触发让出", () => {
  it("记过 own 的那一份服务可读时代入不让出", () => {
    const ownService = { name: "lessonLoop" };
    const runtime = createSentinelRuntime({
      get: (name: string): unknown => (name === "lessonLoop" ? ownService : undefined),
      config: () => BUILTIN_BASE,
      messages: () => CHECK_MESSAGES.zh,
    });
    assert.deepEqual(runtime.state().yielded, ["lessons"], "未登记前按同名服务让出");
    runtime.noteOwnService("lessonLoop", ownService);
    assert.deepEqual(runtime.state().yielded, [], "登记为自供后不再让出");
  });
});
