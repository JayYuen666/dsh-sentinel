// test/gate/trigger.test.ts —— 回合结束那一跳：payload 收窄、只对根会话、同回合只排一次、永不 reject。

import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { Session } from "@deepseek-ai/dsh-session";
import type {
  ShellExecRequest,
  ShellExecSpec,
  ShellExecution,
  ShellRunResult,
} from "@deepseek-ai/dsh-shell";

import type { GateQuotaEntry } from "../../lib/gate/batch.ts";
import { EditAccumulator } from "../../lib/gate/edits.ts";
import type { GateLog, GateShell } from "../../lib/gate/gates.ts";
import { GATE_MESSAGES } from "../../lib/gate/messages.ts";
import {
  checkLineOf,
  GATE_SOURCE_KIND,
  gateMessageOf,
  isGateShell,
  runGateNow,
  runTurnGate,
  turnKeyOf,
  turnPayloadOf,
  wireTurnGate,
  type GateCheckHook,
  type GateRuntime,
  type GateTurnAgent,
} from "../../lib/gate/trigger.ts";
import { BUILTIN_BASE, type SentinelSettings } from "../../lib/settings-schema.ts";
import type { ManualGateState } from "../../lib/gate/types.ts";
import type { ToolLedger } from "../../lib/guard/tool-ledger.ts";
import type { LessonSignal } from "../../lib/lessons/signal-report.ts";

const MESSAGES = GATE_MESSAGES.zh;
const WS_MODE = "workspace-write";
const SESSION_ID = "s-1";
const ONE_SECOND = 1000;
const STDERR_BYTES = 4096;
const CHECK_COMMAND = "pnpm check";
const GATE_FAILED_TEXT = "门禁未通过";
const REMOTE_HOST_RESULT = { kind: "remote-host" } as const;
const CODE_FAILURE = "code-failure";

/** 记下全部日志行：用例除了结论，还要锁定判据落在哪一档。 */
function loggerOf(): GateLog & { readonly lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (message) => {
      lines.push(`info ${message}`);
    },
    warn: (message) => {
      lines.push(`warn ${message}`);
    },
    error: (message) => {
      lines.push(`error ${message}`);
    },
  };
}

/** 官方 `ShellRunResult` 的最小形状：没提到的位一律取「没有发生」。 */
function runResult(overrides: Partial<ShellRunResult> = {}): ShellRunResult {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: ONE_SECOND,
    stdout: { text: "", truncated: false },
    stderr: { text: "", truncated: false },
    ...overrides,
  };
}

/** 只给 `result()` 的执行句柄：门禁只读这一个方法。 */
function executionOf(result: ShellRunResult): ShellExecution {
  // type-escape: 官方 ShellExecution 还带整组进程句柄位（status / done / kill 等），门禁只 await result()。
  return { result: async () => result } as unknown as ShellExecution;
}

function specOf(request: ShellExecRequest): ShellExecSpec {
  return {
    command: request.command,
    workdir: request.workdir ?? os.tmpdir(),
    timeoutMs: request.timeoutMs ?? ONE_SECOND,
    onExpiry: "kill",
    stdoutMaxBytes: request.stdoutMaxBytes ?? STDERR_BYTES,
    sandboxPolicy: request.sandboxPolicy,
  };
}

/** 假执行器：按顺序交回预设结果，并把每次 `resolve` 的请求记下来供断言。 */
function shellOf(
  outcomes: readonly ShellRunResult[],
): GateShell & { readonly requests: ShellExecRequest[] } {
  const queue = [...outcomes];
  const requests: ShellExecRequest[] = [];
  return {
    requests,
    resolve: (request) => {
      requests.push(request);
      return specOf(request);
    },
    execute: async () => executionOf(queue.shift() ?? runResult()),
  };
}

/** 一个真目录里放一份带 `check` 脚本的 package.json：根探测与门禁探测都要读它。 */
function rootOf(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "sentinel-trigger-"));
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { check: "exit 0" } }));
  return root;
}

interface AgentOptions {
  readonly seq?: number;
  readonly header?: Readonly<Record<string, unknown>>;
}

interface AgentCapture {
  readonly agent: GateTurnAgent;
  readonly steered: UserMessage[];
}

/** 最小 agent 替身：门禁只读 `session.id` / `session.seq` / `session.header.cwd` 与 `steer`。 */
function agentOf(root: string, options: AgentOptions = {}): AgentCapture {
  const steered: UserMessage[] = [];
  const header = { cwd: root, ...options.header };
  // type-escape: 官方 Session 带几十个会话句柄位，门禁只读 id / seq / header 三位，用例用最小替身。
  const session = { id: SESSION_ID, seq: options.seq ?? 5, header } as unknown as Session;
  return {
    agent: {
      session,
      steer: (message: UserMessage): void => {
        steered.push(message);
      },
    },
    steered,
  };
}

interface CallOptions {
  readonly name?: string;
  readonly seq?: number;
  readonly cwd?: string;
  readonly environmentId?: string;
}

/** 记录里一条编辑调用：门禁只读工具名、入参、序号与调用时的目录快照。 */
function ledgerOf(filePath: string, options: CallOptions = {}): ToolLedger {
  return {
    calls: [
      {
        name: options.name ?? "edit",
        callId: "c1",
        arguments: { file_path: filePath },
        badArguments: false,
        seq: options.seq ?? 1,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.environmentId === undefined ? {} : { environmentId: options.environmentId }),
      },
    ],
    results: [{ callId: "c1", isError: false, seq: 2 }],
    length: 2,
    dropped: false,
  };
}

interface RuntimeOptions {
  readonly get?: ((name: string) => unknown) | undefined;
  readonly ledger?: ToolLedger;
  readonly config?: SentinelSettings;
  readonly log?: GateLog & { readonly lines: string[] };
  readonly acc?: EditAccumulator;
  readonly quota?: Map<string, GateQuotaEntry>;
  readonly cursors?: Map<string, number>;
  readonly checks?: GateCheckHook;
  readonly batches?: Map<string, AbortController>;
  readonly now?: () => number;
  readonly noteManual?: (value: ManualGateState) => void;
  readonly reportLesson?: (signal: LessonSignal) => void;
}

function runtimeOf(options: RuntimeOptions = {}): GateRuntime {
  const { ledger } = options;
  return {
    ...(options.get === undefined ? {} : { get: options.get }),
    ledgerOf: ledger === undefined ? undefined : () => ledger,
    config: () => options.config ?? { ...BUILTIN_BASE },
    messages: () => MESSAGES,
    log: options.log ?? loggerOf(),
    cursors: options.cursors ?? new Map<string, number>(),
    acc: options.acc ?? new EditAccumulator(),
    roots: { activeGateRoots: new Map<string, number>() },
    sessions: { activeGateSessions: new Map<string, number>() },
    quota: options.quota ?? new Map<string, GateQuotaEntry>(),
    ...(options.checks === undefined ? {} : { checks: options.checks }),
    ...(options.batches === undefined ? {} : { batches: options.batches }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.noteManual === undefined ? {} : { noteManual: options.noteManual }),
    ...(options.reportLesson === undefined ? {} : { reportLesson: options.reportLesson }),
  };
}

interface HookCapture {
  readonly hook: GateCheckHook;
  readonly composed: {
    readonly sessionId: string;
    readonly fingerprint: string;
    readonly text: string;
  }[];
  readonly flushed: string[];
  readonly gated: boolean[];
}

/** 编排层的替身：记下写进来的待办、发送过的会话与每条门禁结论。 */
function hookOf(): HookCapture {
  const composed: {
    readonly sessionId: string;
    readonly fingerprint: string;
    readonly text: string;
  }[] = [];
  const flushed: string[] = [];
  const gated: boolean[] = [];
  return {
    composed,
    flushed,
    gated,
    hook: {
      compose: (sessionId, fingerprint, text) => {
        composed.push({ sessionId, fingerprint, text });
      },
      flush: (sessionId) => {
        flushed.push(sessionId);
        return true;
      },
      noteGate: (passed) => {
        gated.push(passed);
      },
    },
  };
}

/** 只认给定的几张服务名：其余一律 undefined（宿主服务表的最小替身）。 */
function servicesOf(table: Readonly<Record<string, unknown>>): (name: string) => unknown {
  return (name) => table[name];
}

/** 没有 package.json 的临时目录：从它向上也找不到任何项目清单。 */
function manifestlessDirOf(): string {
  return mkdtempSync(path.join(os.tmpdir(), "sentinel-nogate-"));
}

/** 一次跑通的装配：真根目录 + 一条编辑 + 交回指定结果的 shell。 */
function rigOf(outcome: ShellRunResult): {
  readonly root: string;
  readonly capture: AgentCapture;
  readonly shell: GateShell & { readonly requests: ShellExecRequest[] };
  readonly runtime: GateRuntime;
} {
  const root = rootOf();
  const capture = agentOf(root);
  const shell = shellOf([outcome]);
  const runtime = runtimeOf({
    get: (name) => (name === "shell" ? shell : undefined),
    ledger: ledgerOf(path.join(root, "src", "index.ts")),
  });
  return { root, capture, shell, runtime };
}

function textOf(message: UserMessage): string {
  const [block] = message.content;
  return block?.type === "text" ? block.text : "";
}

/** 一个合格的 payload agent（`turnPayloadOf` 那一组用例共用）。 */
const agentFor = (): GateTurnAgent => agentOf(os.tmpdir()).agent;

describe("turnPayloadOf", () => {
  it("非对象一律不认", () => {
    assert.equal(turnPayloadOf(undefined), undefined);
    assert.equal(turnPayloadOf(null), undefined);
    assert.equal(turnPayloadOf("agent"), undefined);
  });

  it("turn 不是数字时不认", () => {
    assert.equal(turnPayloadOf({ agent: agentFor(), turn: "3" }), undefined);
    assert.equal(turnPayloadOf({ agent: agentFor() }), undefined);
  });

  it("agent 不是对象时同样不认", () => {
    assert.equal(turnPayloadOf({ agent: 7, turn: 1 }), undefined);
  });

  it("agent 缺 steer 或缺 session.header 时不认", () => {
    const ok = agentFor();
    assert.equal(turnPayloadOf({ agent: { session: ok.session }, turn: 1 }), undefined);
    // type-escape: 会话替身只要 header 缺位，门禁的 isTurnAgent 就该拒收。
    const headerless = {
      session: { id: SESSION_ID },
      steer: ok.steer,
    } as unknown as GateTurnAgent;
    assert.equal(turnPayloadOf({ agent: headerless, turn: 1 }), undefined);
  });

  it("合格 payload 原样收窄，signal 只在真 AbortSignal 时带上", () => {
    const ok = agentFor();
    const plain = turnPayloadOf({ agent: ok, turn: 3 });
    assert.equal(plain === undefined ? undefined : plain.turn, 3);
    assert.equal(plain === undefined ? undefined : plain.agent, ok);
    assert.equal(plain === undefined ? undefined : plain.signal, undefined);
    const controller = new AbortController();
    assert.equal(
      turnPayloadOf({ agent: ok, turn: 3, signal: controller.signal })?.signal,
      controller.signal,
    );
    assert.equal(turnPayloadOf({ agent: ok, turn: 3, signal: "now" })?.signal, undefined);
  });
});

describe("isGateShell", () => {
  it("resolve 与 execute 都在才认", () => {
    assert.equal(isGateShell({ resolve: () => ({}), execute: async () => ({}) }), true);
  });

  it("缺一位、非对象、null 都不认", () => {
    assert.equal(isGateShell({ resolve: () => ({}) }), false);
    assert.equal(isGateShell({ execute: async () => ({}) }), false);
    assert.equal(isGateShell({ resolve: 1, execute: 2 }), false);
    assert.equal(isGateShell(null), false);
    assert.equal(isGateShell("shell"), false);
  });
});

describe("turnKeyOf", () => {
  it("会话与回合拼成回合额度键", () => {
    assert.equal(turnKeyOf(SESSION_ID, 3), "gate:s-1:3");
    assert.notEqual(turnKeyOf(SESSION_ID, 3), turnKeyOf(SESSION_ID, 4));
    assert.notEqual(turnKeyOf("s-2", 3), turnKeyOf(SESSION_ID, 3));
  });
});

describe("gateMessageOf", () => {
  const gate = { root: "/repo", command: ["pnpm", "check"] } as const;

  it("代码失败用「未通过」话术，source 是通知形并带一行摘要", () => {
    const message = gateMessageOf(MESSAGES, {
      kind: "problem",
      gate,
      problem: { kind: CODE_FAILURE, text: "exit=1" },
      attempt: 1,
      max: 2,
    });
    const text = textOf(message);
    assert.equal(text.includes(GATE_FAILED_TEXT), true);
    assert.equal(text.includes(CHECK_COMMAND), true);
    assert.equal(message.source.kind, GATE_SOURCE_KIND);
    assert.equal(message.source.form, "notice");
    assert.equal(message.source.form, "notice");
    assert.equal(message.source.summary, MESSAGES.gateNoticeSummary);
  });

  it("没跑成用「未能执行」话术，且明说不是代码错误的证据", () => {
    const message = gateMessageOf(MESSAGES, {
      kind: "problem",
      gate,
      problem: { kind: "not-run", text: "工具没装" },
      attempt: 1,
      max: 2,
    });
    const text = textOf(message);
    assert.equal(text.includes("未能执行"), true);
    assert.equal(text.includes("工具没装"), true);
    assert.equal(text.includes("不要为此修改代码"), true);
  });

  it("放行说明带上已注入次数", () => {
    const message = gateMessageOf(MESSAGES, { kind: "gaveUp", gate, attempts: 2 });
    const text = textOf(message);
    assert.equal(text.includes("已自动注入 2 次修复指令"), true);
    assert.equal(text.includes(CHECK_COMMAND), true);
  });
});

describe("checkLineOf", () => {
  const gate = { root: "/repo", command: ["pnpm", "check"] } as const;

  it("代码失败与没跑成是两种一行话术", () => {
    const failed = checkLineOf(MESSAGES, {
      kind: "problem",
      gate,
      problem: { kind: CODE_FAILURE, text: "exit=1" },
      attempt: 1,
      max: 2,
    });
    assert.equal(failed.includes(GATE_FAILED_TEXT), true);
    assert.equal(failed.includes("exit=1"), true);
    const notRun = checkLineOf(MESSAGES, {
      kind: "problem",
      gate,
      problem: { kind: "not-run", text: "工具没装" },
      attempt: 1,
      max: 2,
    });
    assert.equal(notRun.includes("未能执行"), true);
    assert.equal(notRun.includes("不要为此改代码"), true);
  });

  it("放行说明带上已注入次数", () => {
    const text = checkLineOf(MESSAGES, { kind: "gaveUp", gate, attempts: 2 });
    assert.equal(text.includes("已注入 2 次"), true);
  });
});

describe("runTurnGate：筛选", () => {
  it("门禁关掉时一条命令都不跑", async () => {
    const rig = rigOf(runResult());
    const config = { ...BUILTIN_BASE, gateEnabled: false };
    const runtime = runtimeOf({
      get: rig.runtime.get,
      ledger: ledgerOf(path.join(rig.root, "src", "index.ts")),
      config,
    });
    await runTurnGate(runtime, { agent: rig.capture.agent, turn: 1 });
    assert.equal(rig.shell.requests.length, 0);
  });

  it("子代理会话不跑门禁", async () => {
    const root = rootOf();
    const capture = agentOf(root, { header: { delegationDepth: 1 } });
    const shell = shellOf([runResult()]);
    const runtime = runtimeOf({
      get: (name) => (name === "shell" ? shell : undefined),
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(shell.requests.length, 0);
  });

  it("origin 为 subagent 同样不跑", async () => {
    const root = rootOf();
    const capture = agentOf(root, { header: { origin: "subagent" } });
    const shell = shellOf([runResult()]);
    const runtime = runtimeOf({
      get: (name) => (name === "shell" ? shell : undefined),
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(shell.requests.length, 0);
  });

  it("调用方已取消时不再开新的一批", async () => {
    const rig = rigOf(runResult());
    const controller = new AbortController();
    controller.abort();
    await runTurnGate(rig.runtime, {
      agent: rig.capture.agent,
      turn: 1,
      signal: controller.signal,
    });
    assert.equal(rig.shell.requests.length, 0);
  });

  it("payload 不是那一形状时静默返回", async () => {
    const rig = rigOf(runResult());
    await runTurnGate(rig.runtime, { agent: rig.capture.agent });
    await runTurnGate(rig.runtime, undefined);
    assert.equal(rig.shell.requests.length, 0);
  });

  it("本回合没有编辑过受管文件时不跑", async () => {
    const rig = rigOf(runResult());
    const runtime = runtimeOf({ get: rig.runtime.get });
    await runTurnGate(runtime, { agent: rig.capture.agent, turn: 1 });
    assert.equal(rig.shell.requests.length, 0);
  });

  it("shell 服务缺席时告警并跳过", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const log = loggerOf();
    const runtime = runtimeOf({ log, ledger: ledgerOf(path.join(root, "src", "index.ts")) });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(
      log.lines.some((line) => line.includes("shell service unavailable")),
      true,
    );
    assert.deepEqual(capture.steered, []);
  });

  it("同一回合的再次触发会重新取材并跑批次，直到配额用尽", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const file = path.join(root, "src", "index.ts");
    const ledger = ledgerOf(file);
    const shell = shellOf([runResult({ exitCode: 1 }), runResult({ exitCode: 1 })]);
    const runtime = runtimeOf({
      get: (name) => (name === "shell" ? shell : undefined),
      ledger,
      now: () => ONE_SECOND,
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 3 });
    // steer 续跑的那一步又改了文件：同一回合再次触发，配额从 1 再记到 2，然后放行说明。
    ledger.calls.push({
      name: "edit",
      callId: "c2",
      arguments: { file_path: file },
      badArguments: false,
      seq: 3,
    });
    ledger.results.push({ callId: "c2", isError: false, seq: 4 });
    ledger.length = 4;
    await runTurnGate(runtime, { agent: capture.agent, turn: 3 });
    assert.equal(shell.requests.length, 2);
    assert.equal(capture.steered.length, 2, "两次修复注入都在同一个回合里");
    assert.equal(runtime.quota.get(turnKeyOf(SESSION_ID, 3))?.count, 2);
  });
});

describe("runTurnGate：结论与注入", () => {
  it("门禁通过时不发修复指令", async () => {
    const rig = rigOf(runResult());
    await runTurnGate(rig.runtime, { agent: rig.capture.agent, turn: 1 });
    assert.equal(rig.shell.requests.length, 1);
    assert.deepEqual(rig.capture.steered, []);
  });

  it("回合带取消信号与本机时钟时批次照样收工", async () => {
    const rig = rigOf(runResult());
    const batches = new Map<string, AbortController>();
    const runtime = runtimeOf({
      get: rig.runtime.get,
      ledger: ledgerOf(path.join(rig.root, "src", "index.ts")),
      batches,
      now: () => Date.UTC(2026, 0, 1),
    });
    const gate = new AbortController();
    await runTurnGate(runtime, {
      agent: rig.capture.agent,
      turn: 1,
      signal: gate.signal,
    });
    assert.equal(rig.shell.requests.length, 1);
    assert.equal(batches.has(SESSION_ID), false);
  });

  it("门禁失败时排队一条修复指令，source 是本包的 kind，并上报经验信号", async () => {
    const rig = rigOf(runResult({ exitCode: 1, stdout: { text: "boom", truncated: false } }));
    const signals: LessonSignal[] = [];
    const runtime = runtimeOf({
      get: rig.runtime.get,
      ledger: ledgerOf(path.join(rig.root, "src", "index.ts")),
      reportLesson: (signal) => {
        signals.push(signal);
      },
    });
    await runTurnGate(runtime, { agent: rig.capture.agent, turn: 1 });
    assert.equal(rig.capture.steered.length, 1);
    const [message] = rig.capture.steered;
    assert.equal(message === undefined ? "" : textOf(message).includes("门禁"), true);
    assert.equal(message?.source.kind, GATE_SOURCE_KIND);
    assert.equal(signals.length, 1);
    const [signal] = signals;
    assert.ok(signal !== undefined);
    assert.equal(signal.category, "gate-failure");
    assert.equal(signal.cwd, rig.root);
    assert.equal(signal.sessionId, SESSION_ID);
    assert.equal(signal.signature, CHECK_COMMAND);
    assert.equal(signal.detail.includes("boom"), true);
    assert.deepEqual(signal.evidence, { problem: CODE_FAILURE });
  });

  it("门禁通过时不写经验信号", async () => {
    const rig = rigOf(runResult());
    const signals: LessonSignal[] = [];
    const runtime = runtimeOf({
      get: rig.runtime.get,
      ledger: ledgerOf(path.join(rig.root, "src", "index.ts")),
      reportLesson: (signal) => {
        signals.push(signal);
      },
    });
    await runTurnGate(runtime, { agent: rig.capture.agent, turn: 1 });
    assert.deepEqual(signals, []);
  });

  it("门禁经验上报抛错只落日志，不改变门禁结论", async () => {
    const rig = rigOf(runResult({ exitCode: 1 }));
    const log = loggerOf();
    const runtime = runtimeOf({
      get: rig.runtime.get,
      ledger: ledgerOf(path.join(rig.root, "src", "index.ts")),
      log,
      reportLesson: () => {
        throw new Error("bus boom");
      },
    });
    await runTurnGate(runtime, { agent: rig.capture.agent, turn: 1 });
    assert.equal(rig.capture.steered.length, 1);
    assert.ok(
      log.lines.some((line) => line.includes("gate lesson report failed: Error: bus boom")),
    );
  });

  it("本回合额度用尽后不再注入也不再放行", async () => {
    const rig = rigOf(runResult({ exitCode: 1 }));
    const key = turnKeyOf(SESSION_ID, 2);
    const quota = new Map<string, GateQuotaEntry>([[key, { count: 2, gaveUp: true }]]);
    const runtime = runtimeOf({
      get: rig.runtime.get,
      ledger: ledgerOf(path.join(rig.root, "src", "index.ts")),
      quota,
    });
    await runTurnGate(runtime, { agent: rig.capture.agent, turn: 2 });
    // 额度按回合记账：本回合已用尽并放过行，再次触发既不再宣布放行、也不再注入。
    assert.deepEqual(rig.capture.steered, []);
    assert.equal(quota.get(key)?.count, 2);
    assert.equal(quota.get(key)?.gaveUp, true);
  });

  it("新回合不继承上一回合的额度，整批通过后才清零本回合的额度", async () => {
    const rig = rigOf(runResult({ exitCode: 1 }));
    const oldKey = turnKeyOf(SESSION_ID, 1);
    const quota = new Map<string, GateQuotaEntry>([[oldKey, { count: 2, gaveUp: true }]]);
    const runtime = runtimeOf({
      get: rig.runtime.get,
      ledger: ledgerOf(path.join(rig.root, "src", "index.ts")),
      quota,
    });
    await runTurnGate(runtime, { agent: rig.capture.agent, turn: 2 });
    assert.equal(rig.capture.steered.length, 1);
    const key = turnKeyOf(SESSION_ID, 2);
    assert.equal(quota.get(key)?.count, 1);
    assert.equal(quota.get(key)?.gaveUp, false);
    assert.equal(quota.get(oldKey)?.count, 2);
  });

  it("批次抛错也不 reject，只留一条 error 日志", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const log = loggerOf();
    const runtime = runtimeOf({
      log,
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
      get: () => {
        throw new Error("服务读取抛错");
      },
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(
      log.lines.some((line) => line.includes("turn-end gate failed")),
      true,
    );
  });

  it("编排层接手时把失败折成待办并记录", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult({ exitCode: 1 })]);
    const hook = hookOf();
    const runtime = runtimeOf({
      get: (name) => (name === "shell" ? shell : undefined),
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
      checks: hook.hook,
      now: () => ONE_SECOND,
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    const [entry] = hook.composed;
    assert.ok(entry !== undefined);
    assert.equal(entry.sessionId, SESSION_ID);
    assert.equal(entry.fingerprint.startsWith(`gate:${root}\u0000`), true);
    assert.equal(entry.fingerprint.includes(CHECK_COMMAND), true);
    assert.equal(entry.text.includes(GATE_FAILED_TEXT), true);
    assert.deepEqual(hook.flushed, [SESSION_ID]);
    assert.deepEqual(hook.gated, [false]);
    assert.deepEqual(capture.steered, []);
  });

  it("编排层的 flush 把待发消息交给 sink.followup，门禁把它接到 steer 上", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult({ exitCode: 1 })]);
    let sinkOf: { followup: (message: UserMessage) => void } | undefined;
    const hook: GateCheckHook = {
      compose: (): void => undefined,
      flush: (_sessionId, sink): boolean => {
        sinkOf = sink;
        return true;
      },
      noteGate: (): void => undefined,
    };
    const runtime = runtimeOf({
      get: (name) => (name === "shell" ? shell : undefined),
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
      checks: hook,
      now: () => ONE_SECOND,
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(typeof sinkOf?.followup, "function");
    // type-escape: 官方 UserMessage 带 id / timestamp 等字段，门禁只透传消息体，用例构造最小消息。
    const message = {
      role: "user",
      content: [{ type: "text", text: "待发" }],
    } as unknown as UserMessage;
    sinkOf?.followup(message);
    assert.deepEqual(capture.steered, [message]);
  });

  it("编排层也收到通过的结论", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const hook = hookOf();
    const runtime = runtimeOf({
      get: (name) => (name === "shell" ? shell : undefined),
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
      checks: hook.hook,
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.deepEqual(hook.composed, []);
    assert.deepEqual(hook.flushed, [SESSION_ID]);
    assert.deepEqual(hook.gated, [true]);
  });

  it("找不到项目清单时只告警并跳过", async () => {
    const dir = manifestlessDirOf();
    const capture = agentOf(dir);
    const shell = shellOf([runResult()]);
    const log = loggerOf();
    const runtime = runtimeOf({
      log,
      get: (name) => (name === "shell" ? shell : undefined),
      ledger: ledgerOf(path.join(dir, "src", "index.ts")),
      config: { ...BUILTIN_BASE, maxRootDepth: 1 },
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(
      log.lines.some((line) => line.includes("no manifest within")),
      true,
    );
    assert.equal(shell.requests.length, 0);
  });

  it("沙箱解析不出时按没跑成注入", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const sandbox = { resolve: () => ({}) };
    const runtime = runtimeOf({
      get: servicesOf({ shell, sandboxPolicy: sandbox }),
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(shell.requests.length, 0);
    const [message] = capture.steered;
    assert.ok(message !== undefined);
    assert.equal(textOf(message).includes("沙箱策略无法解析"), true);
  });

  it("门禁根越过可写边界时先登记再重解析", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    let resolutions = 0;
    let released = 0;
    const sandbox = {
      resolve: () => {
        resolutions += 1;
        return resolutions > 1
          ? { mode: WS_MODE, workspaceRoot: root }
          : {
              mode: WS_MODE,
              workspaceRoot: path.join(root, "pkg"),
              additionalWritableRoots: [],
            };
      },
      registerWritableRoot: () => () => {
        released += 1;
      },
    };
    const runtime = runtimeOf({
      get: servicesOf({ shell, sandboxPolicy: sandbox }),
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(resolutions, 2);
    assert.equal(released, 1);
    assert.equal(shell.requests.length, 1);
  });

  it("登记成功后服务消失（解析为无策略）时释放并整批没跑成", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    let lookups = 0;
    let released = 0;
    const sandbox = {
      resolve: () => ({
        mode: WS_MODE,
        workspaceRoot: path.join(root, "pkg"),
        additionalWritableRoots: [],
      }),
      registerWritableRoot: () => () => {
        released += 1;
      },
    };
    const services = servicesOf({ shell });
    const runtime = runtimeOf({
      get: (name) => {
        if (name !== "sandboxPolicy") {
          return services(name);
        }
        lookups += 1;
        return lookups <= 2 ? sandbox : undefined;
      },
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(shell.requests.length, 0);
    assert.equal(released, 1);
    const [message] = capture.steered;
    assert.ok(message !== undefined);
    assert.equal(textOf(message).includes("disappeared after registration"), true);
  });

  it("登记成功后第二次解析失败时释放并整批没跑成", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    let calls = 0;
    let released = 0;
    const sandbox = {
      resolve: () => {
        calls += 1;
        return calls === 1
          ? {
              mode: WS_MODE,
              workspaceRoot: path.join(root, "pkg"),
              additionalWritableRoots: [],
            }
          : {};
      },
      registerWritableRoot: () => () => {
        released += 1;
      },
    };
    const runtime = runtimeOf({
      get: servicesOf({ shell, sandboxPolicy: sandbox }),
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(shell.requests.length, 0);
    assert.equal(released, 1);
    const [message] = capture.steered;
    assert.ok(message !== undefined);
    assert.equal(textOf(message).includes("沙箱策略无法解析"), true);
  });

  it("登记成功但解析结果没反映新根时释放并整批没跑成", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    let released = 0;
    const sandbox = {
      resolve: () => ({
        mode: WS_MODE,
        workspaceRoot: path.join(root, "pkg"),
        additionalWritableRoots: [],
      }),
      registerWritableRoot: () => () => {
        released += 1;
      },
    };
    const runtime = runtimeOf({
      get: servicesOf({ shell, sandboxPolicy: sandbox }),
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(shell.requests.length, 0);
    assert.equal(released, 1);
    const [message] = capture.steered;
    assert.ok(message !== undefined);
    assert.equal(textOf(message).includes("not reflected"), true);
  });

  it("门禁根既不在工作区也不是其祖先时整批按没跑成注入", async () => {
    const root = rootOf();
    const other = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const sandbox = {
      resolve: () => ({
        mode: WS_MODE,
        workspaceRoot: path.join(root, "pkg"),
        additionalWritableRoots: [],
      }),
      registerWritableRoot: () => () => {
        // 这个根本来就被拒绝，登记桩不应被调用。
      },
    };
    const runtime = runtimeOf({
      get: servicesOf({ shell, sandboxPolicy: sandbox }),
      ledger: ledgerOf(path.join(other, "src", "index.ts")),
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(shell.requests.length, 0);
    const [message] = capture.steered;
    assert.ok(message !== undefined);
    assert.equal(textOf(message).includes("不在会话工作区"), true);
  });

  it("同会话已有批次在跑时跳过本回合的门禁并留痕", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const log = loggerOf();
    const runtime = runtimeOf({
      log,
      get: servicesOf({ shell }),
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
    });
    runtime.sessions.activeGateSessions.set(SESSION_ID, 1);
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(shell.requests.length, 0);
    assert.deepEqual(capture.steered, []);
    assert.equal(
      log.lines.some((line) => line.includes("a gate batch is already running")),
      true,
    );
  });

  it("同根已有批次在跑时跳过本回合，但保留取材给下一回合", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const log = loggerOf();
    const runtime = runtimeOf({
      log,
      get: (name) => (name === "shell" ? shell : undefined),
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
    });
    runtime.roots.activeGateRoots.set(root, 1);
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(shell.requests.length, 0);
    assert.equal(
      log.lines.some((line) => line.includes("already running on this project root")),
      true,
    );
    runtime.roots.activeGateRoots.clear();
    await runTurnGate(runtime, { agent: capture.agent, turn: 2 });
    assert.equal(shell.requests.length, 1);
    assert.equal(runtime.roots.activeGateRoots.size, 0);
  });

  it("登记抛错时折成 not-run，不把异常交给回合派发", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const sandbox = {
      resolve: () => ({
        mode: WS_MODE,
        workspaceRoot: path.join(root, "pkg"),
        additionalWritableRoots: [],
      }),
      registerWritableRoot: () => {
        throw new Error("register boom");
      },
    };
    const runtime = runtimeOf({
      get: servicesOf({ shell, sandboxPolicy: sandbox }),
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(shell.requests.length, 0);
    const [message] = capture.steered;
    assert.ok(message !== undefined);
    assert.equal(textOf(message).includes("register boom"), true);
  });

  it("取材被容量淘汰时告警并继续", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const log = loggerOf();
    const ledger: ToolLedger = {
      calls: [
        {
          name: "edit",
          callId: "c1",
          arguments: { file_path: path.join(root, "src", "a.ts") },
          badArguments: false,
          seq: 1,
        },
        {
          name: "edit",
          callId: "c2",
          arguments: { file_path: path.join(root, "src", "b.ts") },
          badArguments: false,
          seq: 2,
        },
      ],
      results: [
        { callId: "c1", isError: false, seq: 3 },
        { callId: "c2", isError: false, seq: 4 },
      ],
      length: 5,
      dropped: false,
    };
    const runtime = runtimeOf({
      log,
      get: (name) => (name === "shell" ? shell : undefined),
      ledger,
      acc: new EditAccumulator({ maxFiles: 1 }),
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(
      log.lines.some((line) => line.includes("evicted from the accumulator cap")),
      true,
    );
  });

  it("非本地工具环境的编辑跳过并告警（不在本地树上猜根）", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const log = loggerOf();
    const runtime = runtimeOf({
      log,
      get: (name) => (name === "shell" ? shell : undefined),
      ledger: ledgerOf(path.join(root, "src", "index.ts"), { cwd: root, environmentId: "env-1" }),
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(
      log.lines.some((line) => line.includes("non-local tool environment")),
      true,
    );
    assert.equal(shell.requests.length, 0);
  });

  it("会话选中远端执行宿主时跳过本地回合门禁并告警", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const log = loggerOf();
    const runtime = runtimeOf({
      log,
      get: servicesOf({
        shell,
        workingDirectory: { get: () => root, host: () => ({ id: "ssh-1", cwd: root }) },
      }),
      ledger: ledgerOf(path.join(root, "src", "index.ts")),
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(shell.requests.length, 0);
    assert.equal(
      log.lines.some((line) => line.includes("remote host ssh-1")),
      true,
    );
  });

  it("相对路径缺绝对 cwd 时跳过并告警（不用进程 cwd 回退）", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const log = loggerOf();
    const runtime = runtimeOf({
      log,
      get: (name) => (name === "shell" ? shell : undefined),
      ledger: ledgerOf("src/index.ts"),
    });
    await runTurnGate(runtime, { agent: capture.agent, turn: 1 });
    assert.equal(
      log.lines.some((line) => line.includes("without a trusted absolute base")),
      true,
    );
    assert.equal(shell.requests.length, 0);
  });

  it("跑完后占用全部放干净", async () => {
    const rig = rigOf(runResult());
    await runTurnGate(rig.runtime, { agent: rig.capture.agent, turn: 1 });
    assert.equal(rig.runtime.roots.activeGateRoots.size, 0);
    assert.equal(rig.runtime.sessions.activeGateSessions.size, 0);
  });
});

const OTHER_TURN_KEY = "gate:other:1";

describe("wireTurnGate", () => {
  it("同时订阅回合结束与会话销毁，回合监听器交回批次 promise", async () => {
    const rig = rigOf(runResult({ exitCode: 1 }));
    const listeners = new Map<string, (...args: never[]) => unknown>();
    const host = {
      on: (event: string, fn: (...args: never[]) => unknown): void => {
        listeners.set(event, fn);
      },
    };
    wireTurnGate(host, rig.runtime);
    assert.deepEqual([...listeners.keys()], ["agent/turn-stopping", "session/disposed"]);
    const captured = listeners.get("agent/turn-stopping");
    assert.equal(typeof captured, "function");
    const returned: unknown = Reflect.apply(captured ?? ((): void => undefined), undefined, [
      { agent: rig.capture.agent, turn: 1 },
    ]);
    assert.equal(returned instanceof Promise, true, "监听器把批次 promise 交回宿主等待");
    await returned;
    assert.equal(rig.capture.steered.length, 1);
    assert.equal(rig.shell.requests.length, 1);
  });

  it("会话销毁时清掉该会话的修复链额度、取材槽与游标", () => {
    const quota = new Map<string, GateQuotaEntry>([
      [SESSION_ID, { count: 2, gaveUp: true }],
      [turnKeyOf(SESSION_ID, 1), { count: 1, gaveUp: false }],
      [turnKeyOf(SESSION_ID, 2), { count: 1, gaveUp: false }],
      [OTHER_TURN_KEY, { count: 1, gaveUp: false }],
    ]);
    const acc = new EditAccumulator();
    acc.note("edit", path.join(os.tmpdir(), "sentinel-acc.ts"), SESSION_ID);
    const cursors = new Map<string, number>([[SESSION_ID, 7]]);
    const controller = new AbortController();
    const batches = new Map<string, AbortController>([[SESSION_ID, controller]]);
    const runtime = runtimeOf({ quota, acc, cursors, batches });
    const listeners = new Map<string, (...args: never[]) => unknown>();
    wireTurnGate(
      {
        on: (event: string, fn: (...args: never[]) => unknown): void => {
          listeners.set(event, fn);
        },
      },
      runtime,
    );
    const disposed = listeners.get("session/disposed");
    assert.equal(typeof disposed, "function");
    const listener = disposed ?? ((): void => undefined);
    Reflect.apply(listener, undefined, [{ id: SESSION_ID }]);
    assert.equal(controller.signal.aborted, true, "会话销毁时中止在途批次");
    assert.equal(batches.has(SESSION_ID), false);
    assert.equal(quota.has(SESSION_ID), false);
    assert.equal(quota.has(turnKeyOf(SESSION_ID, 1)), false);
    assert.equal(quota.has(turnKeyOf(SESSION_ID, 2)), false);
    assert.equal(quota.has(OTHER_TURN_KEY), true, "别的会话的额度不受影响");
    assert.deepEqual(acc.drain(SESSION_ID), []);
    assert.equal(cursors.has(SESSION_ID), false);
    // 事件也可能直接给 id 字符串；不是 id 的形状一律不碰额度表。
    quota.set(SESSION_ID, { count: 1, gaveUp: false });
    Reflect.apply(listener, undefined, [SESSION_ID]);
    assert.equal(quota.has(SESSION_ID), false);
    Reflect.apply(listener, undefined, [{}]);
    assert.deepEqual([...quota.keys()], [OTHER_TURN_KEY]);
  });

  it("订阅返还的函数交给 effect 回收", () => {
    const rig = rigOf(runResult());
    let disposed = 0;
    const labels: string[] = [];
    const host = {
      on: (): (() => void) => () => {
        disposed += 1;
      },
      effect: (factory: () => () => void, name: string): void => {
        labels.push(name);
        factory()();
      },
    };
    wireTurnGate(host, rig.runtime);
    assert.deepEqual(labels, ["sentinel: gate events"]);
    assert.equal(disposed, 2);
  });

  it("宿主没有事件面时什么都不做", () => {
    const rig = rigOf(runResult());
    wireTurnGate({}, rig.runtime);
    assert.equal(rig.shell.requests.length, 0);
  });
});

describe("runGateNow", () => {
  it("门禁关掉时直接回 disabled", () => {
    const rig = rigOf(runResult());
    const runtime = runtimeOf({
      get: rig.runtime.get,
      config: { ...BUILTIN_BASE, gateEnabled: false },
    });
    assert.deepEqual(runGateNow(runtime, SESSION_ID), { kind: "disabled" });
  });

  it("查不到回合 agent 时回 no-agent", () => {
    const rig = rigOf(runResult());
    assert.deepEqual(runGateNow(runtimeOf({ get: rig.runtime.get }), SESSION_ID), {
      kind: "no-agent",
    });
    const shallow = runtimeOf({
      get: (name) => (name === "agents" ? { get: () => 7 } : undefined),
    });
    assert.deepEqual(runGateNow(shallow, SESSION_ID), { kind: "no-agent" });
  });

  it("会话头没有目录时回 no-cwd", () => {
    const root = rootOf();
    const capture = agentOf(root, { header: { cwd: undefined } });
    const shell = shellOf([runResult()]);
    const runtime = runtimeOf({
      get: servicesOf({ shell, agents: { get: () => capture.agent } }),
    });
    assert.deepEqual(runGateNow(runtime, SESSION_ID), { kind: "no-cwd" });
  });

  it("会话换过目录时按 workingDirectory 的当前目录取材", async () => {
    const stale = manifestlessDirOf();
    const live = rootOf();
    const capture = agentOf(stale);
    const shell = shellOf([runResult()]);
    const runtime = runtimeOf({
      get: servicesOf({
        shell,
        agents: { get: () => capture.agent },
        workingDirectory: { get: () => live },
      }),
    });
    const outcome = runGateNow(runtime, SESSION_ID);
    if (outcome.kind !== "started") {
      assert.fail(`门禁应以当前目录起飞，实际是 ${outcome.kind}`);
    }
    assert.equal(outcome.cwd, live);
    await vi.waitFor(() => {
      assert.equal(shell.requests.length, 1);
    });
    assert.equal(shell.requests[0]?.workdir, live);
  });

  it("会话选中远端执行宿主时拒绝手动门禁，不按该目录在本地跑命令", () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const log = loggerOf();
    const runtime = runtimeOf({
      log,
      get: servicesOf({
        shell,
        agents: { get: () => capture.agent },
        workingDirectory: { get: () => root, host: () => ({ id: "ssh-1", cwd: root }) },
      }),
    });
    assert.deepEqual(runGateNow(runtime, SESSION_ID), REMOTE_HOST_RESULT);
    assert.equal(shell.requests.length, 0);
    assert.equal(
      log.lines.some((line) => line.includes("remote host ssh-1")),
      true,
    );
  });

  it("远端宿主探测抛错时按远端处理", () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const runtime = runtimeOf({
      get: servicesOf({
        shell,
        agents: { get: () => capture.agent },
        workingDirectory: {
          get: () => root,
          host: () => {
            throw new Error("host probe boom");
          },
        },
      }),
    });
    assert.deepEqual(runGateNow(runtime, SESSION_ID), REMOTE_HOST_RESULT);
    assert.equal(shell.requests.length, 0);
  });

  it("远端宿主探测返回空值时仍按本地目录进入门禁", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const runtime = runtimeOf({
      get: servicesOf({
        shell,
        agents: { get: () => capture.agent },
        workingDirectory: { get: () => root, host: () => null },
      }),
    });
    assert.equal(runGateNow(runtime, SESSION_ID).kind, "started");
    await vi.waitFor(() => {
      assert.equal(shell.requests.length, 1);
    });
  });

  it("远端宿主标识缺失或为空时仍拒绝手动门禁", () => {
    for (const selected of [{ id: "" }, { id: 7 }]) {
      const root = rootOf();
      const capture = agentOf(root);
      const shell = shellOf([runResult()]);
      const runtime = runtimeOf({
        get: servicesOf({
          shell,
          agents: { get: () => capture.agent },
          workingDirectory: { get: () => root, host: () => selected },
        }),
      });
      assert.deepEqual(runGateNow(runtime, SESSION_ID), REMOTE_HOST_RESULT);
      assert.equal(shell.requests.length, 0);
    }
  });

  it("同根已有批次在跑时回 busy", () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const runtime = runtimeOf({
      get: servicesOf({ shell, agents: { get: () => capture.agent } }),
    });
    runtime.roots.activeGateRoots.set(root, 1);
    assert.deepEqual(runGateNow(runtime, SESSION_ID), { kind: "busy" });
    assert.equal(shell.requests.length, 0);
  });

  it("本会话已有手动批次在跑时回 busy", () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const runtime = runtimeOf({
      get: servicesOf({ shell, agents: { get: () => capture.agent } }),
    });
    runtime.sessions.activeGateSessions.set(SESSION_ID, 1);
    assert.deepEqual(runGateNow(runtime, SESSION_ID), { kind: "busy" });
    assert.equal(shell.requests.length, 0);
  });

  it("本会话没有批次在跑时登记控制器，收工后撤掉", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const batches = new Map<string, AbortController>();
    const runtime = runtimeOf({
      get: servicesOf({ shell, agents: { get: () => capture.agent } }),
      batches,
    });
    assert.equal(runGateNow(runtime, SESSION_ID).kind, "started");
    await vi.waitFor(() => {
      assert.equal(shell.requests.length, 1);
      assert.equal(batches.has(SESSION_ID), false);
    });
  });

  it("本会话已有批次控制器时不再登记也不撤掉别人的", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const held = new AbortController();
    const batches = new Map<string, AbortController>([[SESSION_ID, held]]);
    const runtime = runtimeOf({
      get: servicesOf({ shell, agents: { get: () => capture.agent } }),
      batches,
    });
    assert.equal(runGateNow(runtime, SESSION_ID).kind, "started");
    await vi.waitFor(() => {
      assert.equal(shell.requests.length, 1);
    });
    assert.equal(batches.get(SESSION_ID), held);
  });

  it("没有 shell 时告警并回 no-shell", () => {
    const root = rootOf();
    const capture = agentOf(root);
    const log = loggerOf();
    const runtime = runtimeOf({
      log,
      get: (name) => (name === "agents" ? { get: () => capture.agent } : undefined),
    });
    assert.deepEqual(runGateNow(runtime, SESSION_ID), { kind: "no-shell" });
    assert.equal(
      log.lines.some((line) => line.includes("manual gate run skipped")),
      true,
    );
  });

  it("项目里没有清单时回 no-gate", () => {
    const dir = manifestlessDirOf();
    const capture = agentOf(dir);
    const shell = shellOf([runResult()]);
    const log = loggerOf();
    const runtime = runtimeOf({
      log,
      get: servicesOf({ shell, agents: { get: () => capture.agent } }),
    });
    assert.deepEqual(runGateNow(runtime, SESSION_ID), { kind: "no-gate" });
    assert.equal(shell.requests.length, 0);
  });

  it("起飞后批次照跑，结论走同一套注入并记下手动结果", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult({ exitCode: 1 })]);
    const manual: ManualGateState[] = [];
    const runtime = runtimeOf({
      get: servicesOf({ shell, agents: { get: () => capture.agent } }),
      noteManual: (value) => {
        manual.push(value);
      },
    });
    const outcome = runGateNow(runtime, SESSION_ID);
    const started = outcome.kind === "started" ? outcome : undefined;
    assert.equal(outcome.kind, "started");
    assert.ok(started !== undefined);
    assert.equal(started.cwd, root);
    assert.equal(started.runId.startsWith(`gate:${SESSION_ID}:`), true);
    await vi.waitFor(() => {
      assert.equal(capture.steered.length, 1);
    });
    assert.deepEqual(manual[0], { runId: started.runId, state: "running" });
    assert.equal(manual.length, 2);
    const [, last] = manual;
    assert.ok(last !== undefined);
    assert.equal(last.runId, started.runId);
    assert.equal(last.state, "failed");
    assert.equal(typeof last.command, "string");
    assert.equal(last.command?.includes("check"), true);
    assert.equal(typeof last.problem, "string");
  });

  it("手动起飞前重置该会话上一轮的修复链配额", () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const quota = new Map<string, GateQuotaEntry>([[SESSION_ID, { count: 5, gaveUp: false }]]);
    const runtime = runtimeOf({
      get: servicesOf({ shell, agents: { get: () => capture.agent } }),
      quota,
    });
    assert.equal(runGateNow(runtime, SESSION_ID).kind, "started");
    assert.equal(quota.has(SESSION_ID), false);
  });

  it("手动运行通过时记下通过且不带失败命令", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const manual: ManualGateState[] = [];
    const runtime = runtimeOf({
      get: servicesOf({ shell, agents: { get: () => capture.agent } }),
      noteManual: (value) => {
        manual.push(value);
      },
    });
    assert.equal(runGateNow(runtime, SESSION_ID).kind, "started");
    await vi.waitFor(() => {
      assert.equal(manual.length, 2);
    });
    const [, passed] = manual;
    assert.ok(passed !== undefined);
    assert.equal(passed.state, "passed");
    assert.equal(passed.command, undefined);
    assert.equal(passed.problem, undefined);
  });

  it("手动结果记录失败只落日志，不挡住批次", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const log = loggerOf();
    const runtime = runtimeOf({
      log,
      get: servicesOf({ shell, agents: { get: () => capture.agent } }),
      noteManual: () => {
        throw new Error("record boom");
      },
    });
    assert.equal(runGateNow(runtime, SESSION_ID).kind, "started");
    assert.equal(
      log.lines.some((line) => line.includes("manual gate result record failed")),
      true,
    );
    await vi.waitFor(() => {
      assert.equal(shell.requests.length, 1);
    });
  });

  it("批次抛错只落一条 error 日志并记下失败结果", async () => {
    const root = rootOf();
    const capture = agentOf(root);
    const shell = shellOf([runResult()]);
    const log = loggerOf();
    const manual: ManualGateState[] = [];
    const base = runtimeOf({
      log,
      get: servicesOf({ shell, agents: { get: () => capture.agent } }),
      noteManual: (value) => {
        manual.push(value);
      },
    });
    const runtime = {
      ...base,
      messages: () => {
        throw new Error("messages boom");
      },
    };
    assert.equal(runGateNow(runtime, SESSION_ID).kind, "started");
    await vi.waitFor(() => {
      assert.equal(
        log.lines.some((line) => line.includes("manual gate run failed")),
        true,
      );
    });
    assert.equal(manual.length, 2);
    const [, failed] = manual;
    assert.ok(failed !== undefined);
    assert.equal(failed.state, "failed");
    assert.equal(failed.command, undefined);
  });

  it("同步取材抛错时按不可用收束并落日志", () => {
    const log = loggerOf();
    const base = runtimeOf({ log });
    const runtime = {
      ...base,
      config: () => {
        throw new Error("config boom");
      },
    };
    assert.deepEqual(runGateNow(runtime, SESSION_ID), { kind: "no-gate" });
    assert.equal(
      log.lines.some((line) => line.includes("manual gate run failed before start")),
      true,
    );
  });
});
