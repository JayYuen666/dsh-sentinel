// test/remote/methods.test.ts —— 数据面：方法表、四段读数、12 个方法的回执与拒绝码。
//
// 这一层只做转发与形状收窄，所以判据都是「客户端拿到的是什么」：成功回执的字段、拒绝码，
// 以及依赖缺席时该回哪一个码。手法统一：真实 cordis Context 构造官方 Service，依赖面按需给替身。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Context } from "@deepseek-ai/cordis";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { Session } from "@deepseek-ai/dsh-session";
import type {
  SessionAutoResumeDecision,
  SessionAutoResumeView,
} from "@deepseek-ai/dsh-session-auto-resume/types";
import type { SettingsPathOp } from "@deepseek-ai/dsh-settings";
import type { ShellExecRequest, ShellExecSpec, ShellExecution } from "@deepseek-ai/dsh-shell";
import { remoteMethods } from "@deepseek-ai/dsh-typert-protocol";

import type { SentinelState } from "../../lib/core/state.ts";
import type { GateQuotaEntry } from "../../lib/gate/batch.ts";
import { EditAccumulator } from "../../lib/gate/edits.ts";
import type { GateLog, GateShell } from "../../lib/gate/gates.ts";
import { GATE_MESSAGES } from "../../lib/gate/messages.ts";
import type { GateRuntime, GateTurnAgent } from "../../lib/gate/trigger.ts";
import type { RuleCard } from "../../lib/lessons/lesson-schema.ts";
import type { RuleActionResult } from "../../lib/lessons/lesson-store.ts";
import { EVIDENCE_PAGE_SIZE_DEFAULT } from "../../lib/lessons/rules-shape.ts";
import type { LessonLoopService } from "../../lib/lessons/wire.ts";
import { MaxTokensLedger } from "../../lib/rescue/max-tokens.ts";
import { RESCUE_MESSAGES } from "../../lib/rescue/messages.ts";
import { ResumeScheduler } from "../../lib/rescue/resume-scheduler.ts";
import type { ReaskAgent } from "../../lib/rescue/reask-host.ts";
import type { RescueRuntime } from "../../lib/rescue/trigger.ts";
import { SENTINEL_METHOD_NAMES, SENTINEL_NAMESPACE } from "../../lib/remote/schema.ts";
import type { LessonActionReply, SentinelRefusal } from "../../lib/remote/schema.ts";
import {
  applyStreamDecorator,
  installSentinelRemote,
  isSettingsWriteFace,
  SentinelRemoteService,
  type SentinelRemoteDeps,
  type SettingsWriteFace,
} from "../../lib/remote/service.ts";
import { BUILTIN_BASE } from "../../lib/settings-schema.ts";
import { SETTINGS_NS } from "../../lib/settings-names.ts";
import { loggedText } from "../setup-logs.ts";

const SESSION_ID = "s-1";
const ONE_SECOND = 1000;
const STDERR_BYTES = 4096;
const BAD_ARGS = { ok: false, code: "BAD_ARGS", status: 400 } as const;
const THROWN_REGISTRATION: unknown = "already registered";
const UNKNOWN_SEGMENT = { ok: false, code: "UNKNOWN_SEGMENT", status: 400 } as const;
const NOT_FOUND = { ok: false, code: "NOT_FOUND", status: 404 } as const;
const CONFLICT = { ok: false, code: "CONFLICT", status: 409 } as const;
const UNAVAILABLE = { ok: false, code: "UNAVAILABLE", status: 503 } as const;
const NO_SERVICE = { ok: false, code: "NO_SERVICE", status: 503 } as const;
const DISABLED = { ok: false, code: "DISABLED", status: 409 } as const;
const BUSY = { ok: false, code: "BUSY", status: 409 } as const;
/** 明说的「读不到」：`() => undefined` 是 no-useless-undefined 盯的形状。 */
const ABSENT_SERVICE: unknown = undefined;
const ABSENT_GATE: GateRuntime | undefined = undefined;
const ABSENT_RESCUE: RescueRuntime | undefined = undefined;
const ABSENT_SETTINGS: SettingsWriteFace | undefined = undefined;
/** 计时器替身的撤除器：手动入口不读它返回什么。 */
const NOOP_DISPOSER: () => void = () => {
  /* 撤除器不需要动作 */
};

/** 记下全部日志行：用例除了结论，还要能读出门禁那条负路径落在哪一档。 */
type CapturedLog = GateLog & { readonly lines: string[] };

function loggerOf(): CapturedLog {
  const lines: string[] = [];
  return {
    lines,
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
}

/** 一条已跑完的 shell 结果：门禁只看退出码与两段输出。 */
function passedRun(): ShellRunLike {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: ONE_SECOND,
    stdout: { text: "", truncated: false },
    stderr: { text: "", truncated: false },
  };
}

/** 门禁只读这几位：`ShellRunResult` 的其余位门禁不碰。 */
interface ShellRunLike {
  readonly exitCode: number;
  readonly signal: null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly timeoutMs: number;
  readonly stdout: { readonly text: string; readonly truncated: boolean };
  readonly stderr: { readonly text: string; readonly truncated: boolean };
}

/** 一具只带 `result()` 的假执行句柄。 */
function shellExecutionOf(): ShellExecution {
  // type-escape: 官方 ShellExecution 还带整组进程句柄位（status / done / kill 等），门禁只 await result()。
  return { result: async () => passedRun() } as unknown as ShellExecution;
}

/** 假执行器：门禁只 await `result()`，`resolve` 把请求原样回显成 spec。 */
function shellOf(): GateShell {
  return {
    resolve: (request: ShellExecRequest): ShellExecSpec => ({
      command: request.command,
      workdir: request.workdir ?? os.tmpdir(),
      timeoutMs: request.timeoutMs ?? ONE_SECOND,
      onExpiry: "kill",
      stdoutMaxBytes: request.stdoutMaxBytes ?? STDERR_BYTES,
      sandboxPolicy: request.sandboxPolicy,
    }),
    execute: async (): Promise<ShellExecution> => shellExecutionOf(),
  };
}

/** 一个真目录里放一份带 `check` 脚本的 package.json：根探测与门禁探测都要读它。 */
function rootOf(prefix = "sentinel-remote-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { check: "exit 0" } }));
  return dir;
}

interface AgentCapture {
  /** 救援路径读 `followup`，门禁路径读 `steer`；两者都挂在替身上。 */
  readonly agent: GateTurnAgent & { readonly followup: (message: UserMessage) => void };
  readonly followups: UserMessage[];
  readonly steered: UserMessage[];
}

/** 最小 agent 替身：门禁只读 `session.id` / `session.seq` / `session.header.cwd` 与 `steer`。 */
function agentOf(cwd: string): AgentCapture {
  const followups: UserMessage[] = [];
  const steered: UserMessage[] = [];
  // type-escape: 官方 Session 带整组会话句柄位，门禁只读 id / seq / header 三位。
  const session = { id: SESSION_ID, seq: 1, header: { cwd } } as unknown as Session;
  return {
    agent: {
      session,
      followup: (message: UserMessage): void => {
        followups.push(message);
      },
      steer: (message: UserMessage): void => {
        steered.push(message);
      },
    },
    followups,
    steered,
  };
}

/** 服务读取接口：按名字查表，查不到就是「没有」。 */
function servicesOf(services: Readonly<Record<string, unknown>>): (name: string) => unknown {
  return (name: string): unknown => services[name];
}

interface GateOptions {
  readonly config?: typeof BUILTIN_BASE;
  readonly get?: (name: string) => unknown;
  readonly log?: CapturedLog;
}

/** 门禁运行时的最小装配：数据面只经 `runGateNow` 读它。 */
function gateRuntimeOf(options: GateOptions = {}): GateRuntime {
  return {
    ...(options.get === undefined ? {} : { get: options.get }),
    ledgerOf: undefined,
    config: () => options.config ?? { ...BUILTIN_BASE },
    messages: () => GATE_MESSAGES.zh,
    log: options.log ?? loggerOf(),
    cursors: new Map<string, number>(),
    acc: new EditAccumulator(),
    roots: { activeGateRoots: new Map<string, number>() },
    sessions: { activeGateSessions: new Map<string, number>() },
    quota: new Map<string, GateQuotaEntry>(),
  };
}

interface RescueOptions {
  readonly config?: typeof BUILTIN_BASE;
  readonly timeout?: (callback: () => void, delayMs: number) => unknown;
  readonly events?: readonly unknown[];
  readonly now?: () => number;
}

/** 中断恢复运行时的最小装配：数据面的 cancel / resume 只读这几件。 */
function rescueRuntimeOf(options: RescueOptions = {}): RescueRuntime {
  return {
    config: () => options.config ?? { ...BUILTIN_BASE },
    messages: () => RESCUE_MESSAGES.zh,
    log: loggerOf(),
    scheduler:
      options.now === undefined ? new ResumeScheduler() : new ResumeScheduler({ now: options.now }),
    maxTokens: new MaxTokensLedger(),
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    eventsOf: () => options.events,
    unfinishedOf: () => ({ source: "none", count: 0, items: [] }),
    retries: new Map<string, number>(),
    suspended: new Map(),
  };
}

/** 规则卡的满字段形状：投影用例逐位点名，缺省会看不出丢字段。 */
function cardOf(overrides: Partial<RuleCard> = {}): RuleCard {
  return {
    id: "r-1",
    project: "proj-a",
    category: "guard",
    signature: "sig-1",
    statement: "别这么干",
    status: "armed",
    createdAt: 1,
    updatedAt: 2,
    occurrences: 3,
    sources: ["guard"],
    violation: 1,
    suppressed: 0,
    samples: 2,
    recurrences: 0,
    evidence: [{ ts: 3, source: "guard", detail: "细节", digestKey: "digest-1" }],
    origin: "threshold",
    ...overrides,
  };
}

/** 经验服务替身：九个成员按需覆盖，未覆盖的都给「空库」的读数。 */
function lessonServiceOf(overrides: Partial<LessonLoopService> = {}): LessonLoopService {
  return {
    report: async () => ({ ok: true }),
    pass: () => ({ ok: true }),
    rules: () => [],
    ruleAction: async () => "not-found",
    ruleDetail: () => null,
    isUndeterminable: () => false,
    recentLessons: () => [],
    revision: () => 0,
    stats: () => ({ rules: {}, lessonsCount: 0 }),
    ...overrides,
  };
}

function emptyState(): SentinelState {
  return {
    guard: { denied: 0, byRule: {} },
    gate: { runs: 0, fails: 0, lastManual: null },
    rescue: { resumptions: 0, maxTokensContinues: 0, reasks: 0 },
    lessons: { armed: 0, injected: 0 },
    results: { total: 0, succeeded: 0, failed: 0 },
    yielded: [],
  };
}

function depsOf(overrides: Partial<SentinelRemoteDeps> = {}): SentinelRemoteDeps {
  return {
    state: emptyState,
    gate: () => ABSENT_GATE,
    rescue: () => ABSENT_RESCUE,
    settings: () => ABSENT_SETTINGS,
    ...overrides,
  };
}

function serviceOf(overrides: Partial<SentinelRemoteDeps> = {}): SentinelRemoteService {
  return new SentinelRemoteService(new Context(), depsOf(overrides));
}

async function framesOf(source: AsyncIterable<unknown>): Promise<unknown[]> {
  const frames: unknown[] = [];
  for await (const frame of source) {
    frames.push(frame);
  }
  return frames;
}

/** 一帧视图的流：官方的 `watch` 就是这个形状，用例只在帧内容上有差别。 */
async function* viewStream(view: SessionAutoResumeView): AsyncIterable<SessionAutoResumeView> {
  yield view;
}

describe("设置写面的形状判据", () => {
  it("只认 mutate 方法，不认类名", () => {
    assert.equal(isSettingsWriteFace({ mutate: (): void => undefined }), true);
    assert.equal(isSettingsWriteFace({ mutate: 7 }), false);
    assert.equal(isSettingsWriteFace(null), false);
  });
});

describe("数据面的方法表", () => {
  it("12 个，按声明顺序，只有 restore 是流方法", () => {
    const markers = remoteMethods(serviceOf());
    assert.deepEqual(
      markers.map((marker) => marker.method),
      [...SENTINEL_METHOD_NAMES],
      "方法表与类内声明顺序必须同源",
    );
    assert.equal(markers.length, 12, "多一个或少一个都要在这里显形");
    assert.deepEqual(
      markers.filter((marker) => marker.mode === "stream").map((marker) => marker.method),
      ["restore"],
      "流方法的取消参由网关按 mode 生成，标错会退化成一次性调用",
    );
    assert.equal(SENTINEL_NAMESPACE, "sentinel");
  });
});

describe("四段读数", () => {
  it("state 交出四段计数、让出段与运行期部署值，两张表都是拷贝", () => {
    const state: SentinelState = {
      guard: { denied: 4, byRule: { dangerous: 4 } },
      gate: {
        runs: 2,
        fails: 1,
        lastManual: {
          runId: "r-1",
          state: "failed",
          command: "pnpm check",
          problem: "code-failure",
        },
      },
      rescue: { resumptions: 3, maxTokensContinues: 1, reasks: 0 },
      lessons: { armed: 5, injected: 2 },
      results: { total: 8, succeeded: 5, failed: 3 },
      yielded: ["gate"],
    };
    const view = serviceOf({ state: () => state }).state();
    const { deployment, ...counts } = view;
    assert.deepEqual(counts, state);
    assert.deepEqual(deployment, {
      maxRootDepth: BUILTIN_BASE.maxRootDepth,
      gateStdoutMaxBytes: BUILTIN_BASE.gateStdoutMaxBytes,
      digestTimeoutMs: BUILTIN_BASE.digestTimeoutMs,
      decayIntervalMs: BUILTIN_BASE.decayIntervalMs,
      maxInjectedRules: BUILTIN_BASE.maxInjectedRules,
    });
    assert.notEqual(
      view.guard.byRule,
      state.guard.byRule,
      "byRule 必须拷贝：线上视图被直接改写会污染计数",
    );
    assert.notEqual(view.yielded, state.yielded, "yielded 同理");
    assert.notEqual(view.results, state.results, "results 同理");
    assert.notEqual(view.gate.lastManual, state.gate.lastManual, "lastManual 同理");
  });

  it("stats 把经验库存拼在四段计数旁；经验服务缺席时回空库存", () => {
    const state: SentinelState = {
      guard: { denied: 1, byRule: { dangerous: 1 } },
      gate: { runs: 1, fails: 0, lastManual: null },
      rescue: { resumptions: 0, maxTokensContinues: 0, reasks: 0 },
      lessons: { armed: 2, injected: 1 },
      results: { total: 4, succeeded: 3, failed: 1 },
      yielded: [],
    };
    const lessons = lessonServiceOf({
      stats: () => ({ rules: { armed: 2, candidate: 1 }, lessonsCount: 7, config: {} }),
    });
    const withLessons = serviceOf({
      state: () => state,
      get: servicesOf({ lessonLoop: lessons }),
    }).stats();
    assert.deepEqual(withLessons.lessons, { rules: { armed: 2, candidate: 1 }, count: 7 });
    assert.deepEqual(withLessons.guard, state.guard);
    assert.deepEqual(withLessons.gate, { runs: 1, fails: 0 });
    assert.deepEqual(withLessons.rescue, state.rescue);
    assert.deepEqual(withLessons.results, state.results);
    const without = serviceOf({ state: () => state }).stats();
    assert.deepEqual(without.lessons, { rules: {}, count: 0 });
    const oddStats = { rules: { good: 1, bad: "x" }, lessonsCount: "many" };
    const mixed = lessonServiceOf({ stats: () => oddStats });
    assert.deepEqual(
      serviceOf({ state: () => state, get: servicesOf({ lessonLoop: mixed }) }).stats().lessons,
      {
        rules: { good: 1 },
        count: 0,
      },
    );
    const oddLessons = lessonServiceOf({
      stats: (): unknown => ({ rules: "nope", lessonsCount: "many" }),
    } as Partial<LessonLoopService>);
    const degraded = serviceOf({
      state: () => state,
      get: servicesOf({ lessonLoop: oddLessons }),
    }).stats();
    assert.deepEqual(degraded.lessons, { rules: {}, count: 0 });
  });
});

describe("run：只接门禁段", () => {
  it("参数、段名、会话、运行时逐层判，各回一个码", () => {
    const service = serviceOf();
    assert.deepEqual(service.run(), BAD_ARGS);
    assert.deepEqual(service.run({ segment: "rescue", sessionId: SESSION_ID }), UNKNOWN_SEGMENT);
    assert.deepEqual(service.run({ segment: "gate" }), BAD_ARGS);
    assert.deepEqual(service.run({ segment: "gate", sessionId: SESSION_ID }), NO_SERVICE);
  });

  it("段被关掉回 DISABLED，找不到 agent 回 UNAVAILABLE", () => {
    const disabled = gateRuntimeOf({ config: { ...BUILTIN_BASE, gateEnabled: false } });
    assert.deepEqual(
      serviceOf({ gate: () => disabled }).run({ segment: "gate", sessionId: SESSION_ID }),
      DISABLED,
    );
    const noAgent = gateRuntimeOf({ get: () => ABSENT_SERVICE });
    assert.deepEqual(
      serviceOf({ gate: () => noAgent }).run({ segment: "gate", sessionId: SESSION_ID }),
      UNAVAILABLE,
    );
  });

  it("同会话已有批次在跑时回 BUSY，不重复起飞", () => {
    const cwd = rootOf();
    const capture = agentOf(cwd);
    const runtime = gateRuntimeOf({
      get: servicesOf({ shell: shellOf(), agents: { get: () => capture.agent } }),
    });
    runtime.sessions.activeGateSessions.set(SESSION_ID, 1);
    assert.deepEqual(
      serviceOf({ gate: () => runtime }).run({ segment: "gate", sessionId: SESSION_ID }),
      BUSY,
    );
    assert.equal(runtime.sessions.activeGateSessions.get(SESSION_ID), 1);
  });

  it("批次起飞后回 started 与本次运行的 cwd / runId", () => {
    const cwd = rootOf();
    const capture = agentOf(cwd);
    const runtime = gateRuntimeOf({
      get: servicesOf({ shell: shellOf(), agents: { get: () => capture.agent } }),
    });
    const reply = serviceOf({ gate: () => runtime }).run({
      segment: "gate",
      sessionId: SESSION_ID,
    });
    if (!reply.ok) {
      assert.fail(`批次应当起飞，实际 ${reply.code}`);
    }
    assert.equal(reply.started, true);
    assert.equal(reply.cwd, cwd);
    assert.match(reply.runId, /^gate:s-1:\d+$/u);
  });

  it("缺 cwd、缺 shell、探不出门禁：三种取材失败都回 UNAVAILABLE", () => {
    const noCwd = agentOf("");
    const noCwdRuntime = gateRuntimeOf({
      get: servicesOf({ agents: { get: () => noCwd.agent } }),
    });
    assert.deepEqual(
      serviceOf({ gate: () => noCwdRuntime }).run({ segment: "gate", sessionId: SESSION_ID }),
      UNAVAILABLE,
      "没有 cwd 就无从探测项目根",
    );
    const log = loggerOf();
    const capture = agentOf(rootOf());
    const noShellRuntime = gateRuntimeOf({
      log,
      get: servicesOf({ agents: { get: () => capture.agent } }),
    });
    assert.deepEqual(
      serviceOf({ gate: () => noShellRuntime }).run({ segment: "gate", sessionId: SESSION_ID }),
      UNAVAILABLE,
    );
    assert.ok(
      log.lines.some((line) => line.includes("shell service unavailable; manual gate run skipped")),
      "shell 缺席要留痕：手动入口与回合级入口的成因此刻必须能区分",
    );
    const bare = mkdtempSync(path.join(os.tmpdir(), "sentinel-bare-"));
    const bareCapture = agentOf(bare);
    const noGateRuntime = gateRuntimeOf({
      get: servicesOf({ shell: shellOf(), agents: { get: () => bareCapture.agent } }),
    });
    assert.deepEqual(
      serviceOf({ gate: () => noGateRuntime }).run({ segment: "gate", sessionId: SESSION_ID }),
      UNAVAILABLE,
      "探不出项目门禁时不能报 started",
    );
  });
});

/** 造一份挂起快照：排期 → 挂定时器 → 取出；调用方自己决定放到哪份运行时上。 */
function suspendFor(rescue: RescueRuntime): void {
  const decision = rescue.scheduler.onFailure({
    sessionId: SESSION_ID,
    turn: 3,
    kind: "resume",
    delayMs: ONE_SECOND,
    cooldownMs: 0,
    maxResumes: 2,
  });
  assert.ok(decision.action === "schedule");
  assert.equal(decision.delayMs, ONE_SECOND);
  assert.equal(rescue.scheduler.attachTimer(SESSION_ID, NOOP_DISPOSER), true);
  const pending = rescue.scheduler.suspendSession(SESSION_ID);
  assert.ok(pending !== null);
  rescue.suspended.set(SESSION_ID, pending);
}

describe("cancel 与 resume：中断恢复段的手动入口", () => {
  it("cancel 只认中断恢复段，没有待办时如实回 cancelled:false", () => {
    const service = serviceOf();
    assert.deepEqual(service.cancel(), BAD_ARGS);
    assert.deepEqual(service.cancel({ segment: "guard", sessionId: SESSION_ID }), UNKNOWN_SEGMENT);
    assert.deepEqual(service.cancel({ segment: "rescue" }), BAD_ARGS);
    assert.deepEqual(service.cancel({ segment: "rescue", sessionId: SESSION_ID }), NO_SERVICE);
    const rescue = rescueRuntimeOf();
    const cancelled = serviceOf({ rescue: () => rescue }).cancel({
      segment: "rescue",
      sessionId: SESSION_ID,
    });
    assert.deepEqual(cancelled, { ok: true, cancelled: false });
  });

  it("resume 缺会话、缺运行时、找不到 agent 各回一个码；排上则 scheduled 为真", () => {
    const service = serviceOf();
    assert.deepEqual(service.resume(), BAD_ARGS);
    assert.deepEqual(service.resume({ sessionId: SESSION_ID }), NO_SERVICE);
    const rescue = rescueRuntimeOf({ timeout: () => NOOP_DISPOSER });
    assert.deepEqual(
      serviceOf({ rescue: () => rescue }).resume({ sessionId: SESSION_ID }),
      NOT_FOUND,
      "agents 读不到该会话时不能凭空排期",
    );
    const capture = agentOf(rootOf());
    const scheduled = serviceOf({
      rescue: () => rescue,
      get: servicesOf({ agents: { get: () => capture.agent } }),
    }).resume({ sessionId: SESSION_ID, turn: 3 });
    assert.deepEqual(scheduled, { ok: true, scheduled: true });
  });

  it("resume 显式给出的轮次不是非负整数时回 BAD_ARGS", () => {
    const rescue = rescueRuntimeOf({ timeout: () => NOOP_DISPOSER });
    const service = serviceOf({
      rescue: () => rescue,
      get: servicesOf({ agents: { get: () => agentOf(rootOf()).agent } }),
    });
    assert.deepEqual(service.resume({ sessionId: SESSION_ID, turn: -3 }), BAD_ARGS);
    assert.deepEqual(service.resume({ sessionId: SESSION_ID, turn: 1.5 }), BAD_ARGS);
  });

  it("resume 省略 turn 时取会话最后一次 turn/start，不把当前会话误判成旧轮", () => {
    let fire: (() => void) | undefined;
    const rescue = rescueRuntimeOf({
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- 计时器接口本身就是回调，这里只是把回调存下来手动触发
      timeout: (callback) => {
        fire = callback;
        return NOOP_DISPOSER;
      },
      events: [{ type: "turn/start", data: { turn: 7 } }],
    });
    const capture = agentOf(rootOf());
    const agent = {
      ...capture.agent,
      status: "idle" as const,
      inbox: { nextTurn: [], nextStep: [] },
    };
    const service = serviceOf({
      rescue: () => rescue,
      get: servicesOf({ agents: { get: () => agent } }),
    });
    assert.deepEqual(service.resume({ sessionId: SESSION_ID }), { ok: true, scheduled: true });
    fire?.();
    assert.equal(capture.followups.length, 1, "到点复核必须放行，而不是判成 newer-turn");
  });

  it("reconnect 把挂起快照按原 fireAt 重新排上并真的发出", () => {
    let fired: (() => void) | undefined;
    let delayMs = 0;
    const rescue = rescueRuntimeOf({
      now: () => 0,
      timeout: (callback, delay) => {
        fired = callback;
        delayMs = delay;
        return NOOP_DISPOSER;
      },
    });
    suspendFor(rescue);
    const capture = agentOf(rootOf());
    const agent = {
      ...capture.agent,
      status: "idle" as const,
      inbox: { nextTurn: [], nextStep: [] },
    };
    const service = serviceOf({
      rescue: () => rescue,
      get: servicesOf({ agents: { get: () => agent } }),
    });
    assert.deepEqual(service.resume({ reconnect: true }), { ok: true, restored: 1 });
    assert.equal(delayMs, ONE_SECOND, "补发保留原 fireAt，不重新计时");
    assert.equal(rescue.suspended.size, 0);
    fired?.();
    assert.equal(capture.followups.length, 1);
    assert.deepEqual(service.resume({ reconnect: true }), { ok: true, restored: 0 });
  });

  it("reconnect 在运行时缺席、关闭、找不到会话或已过期时给出可读回执", () => {
    assert.deepEqual(serviceOf().resume({ reconnect: true }), NO_SERVICE);

    const disabled = rescueRuntimeOf({
      now: () => 0,
      config: { ...BUILTIN_BASE, rescueEnabled: false },
    });
    suspendFor(disabled);
    assert.deepEqual(serviceOf({ rescue: () => disabled }).resume({ reconnect: true }), {
      ok: true,
      restored: 0,
    });
    assert.equal(disabled.suspended.size, 0);
    assert.equal(disabled.scheduler.hasPending(SESSION_ID), false);

    const missing = rescueRuntimeOf({ now: () => 0 });
    suspendFor(missing);
    assert.deepEqual(serviceOf({ rescue: () => missing }).resume({ reconnect: true }), {
      ok: true,
      restored: 0,
    });
    assert.equal(missing.suspended.size, 0);

    const superseded = rescueRuntimeOf({ now: () => 0 });
    suspendFor(superseded);
    superseded.scheduler.noteTurnHandled(SESSION_ID, 3);
    const capture = agentOf(rootOf());
    assert.deepEqual(
      serviceOf({
        rescue: () => superseded,
        get: servicesOf({ agents: { get: () => capture.agent } }),
      }).resume({ reconnect: true }),
      { ok: true, restored: 0 },
    );
    assert.equal(superseded.suspended.size, 0);

    const brokenBase = rescueRuntimeOf({ now: () => 0 });
    suspendFor(brokenBase);
    const broken: RescueRuntime = {
      ...brokenBase,
      config: () => {
        throw new Error("config boom");
      },
    };
    const warns: string[] = [];
    assert.deepEqual(
      serviceOf({
        rescue: () => broken,
        warn: (message) => {
          warns.push(message);
        },
      }).resume({ reconnect: true }),
      UNAVAILABLE,
    );
    assert.ok(
      warns.some((line) => line.includes("resume after reconnect failed: Error: config boom")),
    );
  });
});

interface ReaskCapture {
  readonly agent: ReaskAgent;
  readonly prepended: unknown[];
  readonly removed: unknown[];
  readonly followups: unknown[];
}

/** 最小重问替身：三步各记一笔，`cancel` 按需抛错以试尽力而为那一路。 */
function reaskAgentOf(cancelThrows = false): ReaskCapture {
  const prepended: unknown[] = [];
  const removed: unknown[] = [];
  const followups: unknown[] = [];
  return {
    prepended,
    removed,
    followups,
    agent: {
      cancel: (): void => {
        if (cancelThrows) {
          throw new Error("cancel-failed");
        }
      },
      followup: (message: unknown): void => {
        followups.push(message);
      },
      inbox: {
        prepend: (_target: "next-turn", message: unknown): void => {
          prepended.push(message);
        },
        remove: (messageId: unknown): void => {
          removed.push(messageId);
        },
      },
    },
  };
}

describe("reask：停下这一轮再重问", () => {
  it("三个参数缺一、空白正文或空白标识一律 BAD_ARGS", async () => {
    const service = serviceOf();
    assert.deepEqual(await service.reask(), BAD_ARGS);
    assert.deepEqual(await service.reask({ sessionId: SESSION_ID, text: "x" }), BAD_ARGS);
    assert.deepEqual(await service.reask({ sessionId: SESSION_ID, requestId: "r-1" }), BAD_ARGS);
    assert.deepEqual(
      await service.reask({ sessionId: SESSION_ID, text: "   ", requestId: "r-1" }),
      BAD_ARGS,
      "纯空白正文会排进一条空的用户指令",
    );
    assert.deepEqual(
      await service.reask({ sessionId: "  ", text: "x", requestId: "r-1" }),
      BAD_ARGS,
    );
    assert.deepEqual(
      await service.reask({ sessionId: SESSION_ID, text: "x", requestId: "  " }),
      BAD_ARGS,
    );
  });

  it("运行时缺席回 NO_SERVICE，会话不在册回 NOT_FOUND", async () => {
    const request = { sessionId: SESSION_ID, text: "继续说", requestId: "r-1" };
    assert.deepEqual(await serviceOf().reask(request), NO_SERVICE);
    const rescue = rescueRuntimeOf();
    assert.deepEqual(
      await serviceOf({ rescue: () => rescue }).reask(request),
      NOT_FOUND,
      "agents 读不到该会话时不能凭空重问",
    );
  });

  it("成功时 cancel → prepend → followup → remove 各一次，并上报一次 reask 计数", async () => {
    const capture = reaskAgentOf();
    const noted: string[] = [];
    const rescue = rescueRuntimeOf();
    const service = serviceOf({
      rescue: () => ({
        ...rescue,
        noteRescue: (kind): void => {
          noted.push(kind);
        },
      }),
      get: servicesOf({ agents: { get: () => capture.agent } }),
    });
    assert.deepEqual(
      await service.reask({ sessionId: SESSION_ID, text: "继续说", requestId: "r-1" }),
      {
        ok: true,
      },
    );
    assert.equal(capture.prepended.length, 1);
    assert.equal(capture.followups.length, 1);
    assert.equal(capture.removed.length, 1, "唤醒消息发完要立刻摘掉");
    assert.deepEqual(noted, ["reask"]);
  });

  it("消息 id 跨服务实例不撞号（重装后计数从 1 重来也不复用 id）", async () => {
    const first = reaskAgentOf();
    const second = reaskAgentOf();
    const rescue = rescueRuntimeOf();
    const replyOf = (capture: ReturnType<typeof reaskAgentOf>): Promise<unknown> =>
      serviceOf({
        rescue: () => rescue,
        get: servicesOf({ agents: { get: () => capture.agent } }),
      }).reask({ sessionId: SESSION_ID, text: "继续说", requestId: "r-1" });
    await replyOf(first);
    await replyOf(second);
    const idOf = (capture: ReturnType<typeof reaskAgentOf>): unknown =>
      (capture.prepended[0] as { id?: unknown } | undefined)?.id;
    assert.notEqual(idOf(first), idOf(second));
  });

  it("同一个 requestId 重试一律回 duplicate，不再发第二遍", async () => {
    const capture = reaskAgentOf();
    const rescue = rescueRuntimeOf();
    const service = serviceOf({
      rescue: () => rescue,
      get: servicesOf({ agents: { get: () => capture.agent } }),
    });
    const request = { sessionId: SESSION_ID, text: "继续说", requestId: "r-1" };
    assert.deepEqual(await service.reask(request), { ok: true });
    assert.deepEqual(await service.reask(request), { ok: true, duplicate: true });
    assert.equal(capture.prepended.length, 1);
  });

  it("唤醒通道缺席时回 UNAVAILABLE", async () => {
    const reply = await serviceOf({
      rescue: () => rescueRuntimeOf(),
      get: servicesOf({ agents: { get: () => ({ followup: (): void => undefined }) } }),
    }).reask({ sessionId: SESSION_ID, text: "继续说", requestId: "r-2" });
    assert.deepEqual(reply, UNAVAILABLE);
  });

  it("取消失败不致命：回执带 cancel-failed，重问仍然排上", async () => {
    const capture = reaskAgentOf(true);
    const rescue = rescueRuntimeOf();
    const reply = await serviceOf({
      rescue: () => rescue,
      get: servicesOf({ agents: { get: () => capture.agent } }),
    }).reask({ sessionId: SESSION_ID, text: "继续说", requestId: "r-1" });
    assert.deepEqual(reply, { ok: true, warning: "cancel-failed" });
    assert.equal(capture.prepended.length, 1);
  });
});

describe("规则读面", () => {
  it("rules 逐字段投影，证据正文与提炼幂等键不上线", () => {
    const lessons = lessonServiceOf({ rules: () => [cardOf()], isUndeterminable: () => true });
    const reply = serviceOf({ get: servicesOf({ lessonLoop: lessons }) }).rules();
    if (!reply.ok) {
      assert.fail(`规则列表应当成功，实际 ${reply.code}`);
    }
    assert.equal(reply.rules.length, 1);
    const [view] = reply.rules;
    assert.deepEqual(view, {
      id: "r-1",
      project: "proj-a",
      category: "guard",
      signature: "sig-1",
      statement: "别这么干",
      status: "armed",
      createdAt: 1,
      updatedAt: 2,
      occurrences: 3,
      sources: ["guard"],
      violation: 1,
      suppressed: 0,
      samples: 2,
      recurrences: 0,
      origin: "threshold",
      undeterminable: true,
    });
    assert.equal("evidence" in view, false, "证据是整段工具输出，不上轮询面");
  });

  it("经验服务缺席时规则读面一律回 NO_SERVICE", () => {
    assert.deepEqual(serviceOf().rules(), NO_SERVICE);
    assert.deepEqual(serviceOf().lessonDetail({ id: "r-1" }), NO_SERVICE);
  });

  it("规则卡上的目录与三个可选时间按在位带出", () => {
    const lessons = lessonServiceOf({
      rules: () => [
        cardOf({ cwd: "/w", armedAt: 4, lastSeenAt: 5, lastViolationAt: 6, lastSuppressedAt: 7 }),
      ],
    });
    const reply = serviceOf({ get: servicesOf({ lessonLoop: lessons }) }).rules();
    if (!reply.ok) {
      assert.fail(`规则列表应当成功，实际 ${reply.code}`);
    }
    const [view] = reply.rules;
    assert.ok(view !== undefined);
    assert.equal(view.cwd, "/w");
    assert.equal(view.armedAt, 4);
    assert.equal(view.lastSeenAt, 5);
    assert.equal(view.lastViolationAt, 6);
    assert.equal(view.lastSuppressedAt, 7);
  });

  it("rules 按项目过滤：别的项目的规则不出现", () => {
    const lessons = lessonServiceOf({
      rules: () => [cardOf(), cardOf({ id: "r-2", project: "proj-b" })],
    });
    const filtered = serviceOf({ get: servicesOf({ lessonLoop: lessons }) }).rules({
      project: "proj-b",
    });
    if (!filtered.ok) {
      assert.fail(`按项目过滤应当成功，实际 ${filtered.code}`);
    }
    assert.deepEqual(
      filtered.rules.map((view) => view.id),
      ["r-2"],
    );
  });

  it("lessonDetail 一页证据：缺 id 与卡不在册各有一个形状", () => {
    const lessons = lessonServiceOf({
      ruleDetail: (id: string) =>
        id === "r-1"
          ? {
              evidence: [
                { ts: 1, source: "guard", detail: "d", digestKey: "k", signature: "sig-1" },
                { ts: 2, source: "gate", detail: "e", digestKey: "k2" },
              ],
              nextCursor: 4,
            }
          : null,
    });
    const service = serviceOf({ get: servicesOf({ lessonLoop: lessons }) });
    assert.deepEqual(service.lessonDetail(), { ok: false, error: "missing-id", status: 400 });
    assert.deepEqual(service.lessonDetail({ id: "nope" }), {
      ok: false,
      error: "rule-not-found",
      status: 404,
    });
    assert.deepEqual(service.lessonDetail({ id: "r-1" }), {
      ok: true,
      id: "r-1",
      evidence: [
        { ts: 1, source: "guard", detail: "d", signature: "sig-1" },
        { ts: 2, source: "gate", detail: "e" },
      ],
      nextCursor: 4,
    });
    assert.equal(EVIDENCE_PAGE_SIZE_DEFAULT, 20);
  });

  it("lessonDetail 的证据页大小读设置，而不是固定 20", () => {
    const sizes: number[] = [];
    const lessons = lessonServiceOf({
      ruleDetail: (_id: string, _cursor: number, pageSize: number) => {
        sizes.push(pageSize);
        return { evidence: [], nextCursor: null };
      },
    });
    const service = serviceOf({
      get: servicesOf({ lessonLoop: lessons }),
      config: () => ({ ...BUILTIN_BASE, lessonsEvidencePageSize: 37 }),
    });
    const reply = service.lessonDetail({ id: "r-1" });
    assert.equal(reply.ok, true);
    assert.deepEqual(sizes, [37]);
  });

  it("证据页大小是 NaN 时回默认值，不把 NaN 传进分页", () => {
    const sizes: number[] = [];
    const lessons = lessonServiceOf({
      ruleDetail: (_id: string, _cursor: number, pageSize: number) => {
        sizes.push(pageSize);
        return { evidence: [], nextCursor: null };
      },
    });
    const service = serviceOf({
      get: servicesOf({ lessonLoop: lessons }),
      config: () => ({ ...BUILTIN_BASE, lessonsEvidencePageSize: Number.NaN }),
    });
    assert.equal(service.lessonDetail({ id: "r-1" }).ok, true);
    assert.deepEqual(sizes, [EVIDENCE_PAGE_SIZE_DEFAULT]);
  });

  it("lessonAction 白名单在服务侧判，五种落定各对应一个码", async () => {
    const refused = serviceOf();
    assert.deepEqual(await refused.lessonAction(), BAD_ARGS);
    assert.deepEqual(await refused.lessonAction({ id: "r-1" }), BAD_ARGS);
    assert.deepEqual(await refused.lessonAction({ id: "r-1", action: "bogus" }), BAD_ARGS);
    assert.deepEqual(await refused.lessonAction({ id: "r-1", action: "arm" }), NO_SERVICE);

    const caseOf = async (
      outcome: RuleActionResult,
    ): Promise<LessonActionReply | SentinelRefusal> => {
      const lessons = lessonServiceOf({
        ruleAction: async () => outcome,
        rules: () => [cardOf({ status: "archived" })],
        revision: () => 9,
      });
      const service = serviceOf({ get: servicesOf({ lessonLoop: lessons }) });
      return service.lessonAction({ id: "r-1", action: "archive" });
    };
    assert.deepEqual(await caseOf("persisted"), { ok: true, state: "archived", revision: 9 });
    const gone = lessonServiceOf({
      ruleAction: async () => "persisted",
      rules: () => [cardOf({ id: "other" })],
      revision: () => 9,
    });
    assert.deepEqual(
      await serviceOf({ get: servicesOf({ lessonLoop: gone }) }).lessonAction({
        id: "r-1",
        action: "delete",
      }),
      { ok: true, state: "deleted", revision: 9 },
    );
    assert.deepEqual(await caseOf("not-found"), NOT_FOUND);
    assert.deepEqual(await caseOf("persist-failed"), UNAVAILABLE);
    assert.deepEqual(await caseOf("statement-too-long"), BAD_ARGS);
    assert.deepEqual(await caseOf("invalid-status"), CONFLICT);
  });
});

describe("toggle：只写四个段开关", () => {
  it("参数逐位判，写面收到的命名空间与路径是固定的", async () => {
    const calls: { ns: string; ops: readonly SettingsPathOp[] }[] = [];
    const settings: SettingsWriteFace = {
      mutate: async (ns: string, ops: readonly SettingsPathOp[]): Promise<void> => {
        calls.push({ ns, ops });
      },
    };
    const service = serviceOf({ settings: () => settings });
    assert.deepEqual(await service.toggle(), BAD_ARGS);
    assert.deepEqual(await service.toggle({ segment: "bogus", enabled: true }), UNKNOWN_SEGMENT);
    assert.deepEqual(await service.toggle({ segment: "guard" }), BAD_ARGS);
    assert.deepEqual(
      await serviceOf().toggle({ segment: "guard", enabled: true }),
      NO_SERVICE,
      "没有设置写面时不能假装写成功",
    );
    const wrote = await service.toggle({ segment: "lessons", enabled: false });
    assert.deepEqual(wrote, { ok: true, enabled: false });
    assert.equal(calls.length, 1, "被拒的调用一个字节都不该写出去");
    const [call] = calls;
    assert.ok(call !== undefined);
    assert.equal(call.ns, SETTINGS_NS);
    assert.deepEqual(call.ops, [{ op: "set", path: ["lessonsEnabled"], value: false }]);
  });

  it("写面拒绝时折成 UNAVAILABLE：客户端只按码选文案", async () => {
    const settings: SettingsWriteFace = {
      mutate: async (): Promise<void> => {
        throw new Error("read-only profile");
      },
    };
    const service = serviceOf({ settings: () => settings });
    assert.deepEqual(await service.toggle({ segment: "gate", enabled: true }), UNAVAILABLE);
  });
});

describe("restore 与 restoreDecide：官方恢复队列", () => {
  it("restore 只接 watch；参数错回 BAD_ARGS，服务缺席以 NO_SERVICE 单帧拒收", async () => {
    const service = serviceOf();
    const wrongOp = service.restore({}, new AbortController().signal);
    assert.deepEqual(await framesOf(wrongOp), [BAD_ARGS]);
    const absent = service.restore({ op: "watch" }, new AbortController().signal);
    assert.deepEqual(await framesOf(absent), [{ ok: false, code: "NO_SERVICE", status: 503 }]);
  });

  it("restore 在服务在册时原样转发整帧视图", async () => {
    const view: SessionAutoResumeView = {
      previousRun: "settled",
      selectionLimit: 3,
      items: [],
      earlierRuns: [],
    };
    const autoResume = {
      watch: (): AsyncIterable<SessionAutoResumeView> => viewStream(view),
      decide: (): void => {
        /* 这条用例只验转发的是同一帧 */
      },
    };
    const service = serviceOf({ get: servicesOf({ sessionAutoResume: autoResume }) });
    const frames = service.restore({ op: "watch" }, new AbortController().signal);
    assert.deepEqual(await framesOf(frames), [view]);
  });

  it("restoreDecide 两个名单必填、acknowledge 可选", () => {
    const decisions: SessionAutoResumeDecision[] = [];
    const view: SessionAutoResumeView = {
      previousRun: "settled",
      selectionLimit: 1,
      items: [],
      earlierRuns: [],
    };
    const autoResume = {
      watch: (): AsyncIterable<SessionAutoResumeView> => viewStream(view),
      decide: (decision: SessionAutoResumeDecision): void => {
        decisions.push(decision);
      },
    };
    const service = serviceOf({ get: servicesOf({ sessionAutoResume: autoResume }) });
    assert.deepEqual(service.restoreDecide({ resume: ["a"] }), BAD_ARGS);
    assert.deepEqual(service.restoreDecide({ resume: ["a"], dismiss: [7] }), BAD_ARGS);
    assert.deepEqual(
      service.restoreDecide({ resume: [], dismiss: [], acknowledge: [true] }),
      BAD_ARGS,
    );
    assert.deepEqual(service.restoreDecide({ resume: ["a"], dismiss: ["b"] }), { ok: true });
    assert.deepEqual(
      decisions,
      [{ resume: ["a"], dismiss: ["b"] }],
      "不传 acknowledge 就不带这一位",
    );
    assert.deepEqual(
      service.restoreDecide({ resume: ["a"], dismiss: ["b"], acknowledge: ["run-1"] }),
      { ok: true },
    );
    assert.deepEqual(decisions.at(-1), {
      resume: ["a"],
      dismiss: ["b"],
      acknowledge: ["run-1"],
    });
    assert.deepEqual(
      serviceOf().restoreDecide({ resume: [], dismiss: [] }),
      NO_SERVICE,
      "官方服务缺席时不能假装已决策",
    );
  });
});

describe("applyStreamDecorator：官方流档缺席时只丢一条方法", () => {
  it("非函数只告警并返回 false，不让模块 import 失败", () => {
    assert.equal(applyStreamDecorator(7, "restore"), false);
  });

  it("可调用值时套到原型方法上", () => {
    const calls: unknown[][] = [];
    assert.equal(
      applyStreamDecorator((...args: unknown[]): void => {
        calls.push(args);
      }, "restore"),
      true,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.[1] !== undefined, true, "第二参必须带方法上下文");
  });
});

describe("installSentinelRemote：构造即注册", () => {
  it("没有 reflect.provide 的上下文静默跳过，真 Context 上注册 sentinel 键", () => {
    const deps = depsOf();
    assert.doesNotThrow(() => {
      installSentinelRemote({}, deps);
    });
    assert.doesNotThrow(() => {
      installSentinelRemote(ABSENT_SERVICE, deps);
    });
    const ctx = new Context();
    installSentinelRemote(ctx, deps);
    const registered: unknown = ctx.get(SENTINEL_NAMESPACE);
    assert.ok(registered instanceof SentinelRemoteService);
  });

  it("注册抛错时留一条 warn，不把装配带崩", () => {
    const ctx = {
      reflect: {
        provide: (): never => {
          throw new Error("already registered");
        },
      },
    };
    assert.doesNotThrow(() => {
      installSentinelRemote(ctx, depsOf());
    });
  });

  it("注册抛出的不是 Error 时 warn 里写原值", () => {
    const ctx = {
      reflect: {
        provide: (): never => {
          throw THROWN_REGISTRATION;
        },
      },
    };
    assert.doesNotThrow(() => {
      installSentinelRemote(ctx, depsOf());
    });
    assert.match(loggedText(), /remote service not installed: already registered/u);
  });

  it("注册后的服务读得到四段计数", () => {
    const ctx = new Context();
    const state: SentinelState = {
      guard: { denied: 0, byRule: {} },
      gate: { runs: 6, fails: 2, lastManual: null },
      rescue: { resumptions: 0, maxTokensContinues: 0, reasks: 0 },
      lessons: { armed: 0, injected: 0 },
      results: { total: 0, succeeded: 0, failed: 0 },
      yielded: [],
    };
    installSentinelRemote(ctx, depsOf({ state: () => state }));
    const registered: unknown = ctx.get(SENTINEL_NAMESPACE);
    // type-escape: ctx.get 的静态返回是 unknown，服务键由宿主装配期决定，这里只读 state 一位。
    const face: { state: () => { gate: { runs: number } } } = registered as {
      state: () => { gate: { runs: number } };
    };
    assert.equal(face.state().gate.runs, 6);
  });
});
