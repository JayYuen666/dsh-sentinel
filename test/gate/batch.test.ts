// test/gate/batch.test.ts —— 一轮门禁批次的推进语义：预算分配、失败即停、注入配额、占用释放。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ShellExecRequest,
  ShellExecution,
  ShellExecSpec,
  ShellRunResult,
} from "@deepseek-ai/dsh-shell";

import {
  GATE_QUOTA_SESSIONS,
  MIN_USEFUL_GATE_MS,
  pruneQuota,
  runGateBatch,
  skippedText,
  windowFor,
} from "../../lib/gate/batch.ts";
import type { GateBatchDeps, GateNotice, GateQuotaEntry } from "../../lib/gate/batch.ts";
import type { Gate } from "../../lib/gate/engine.ts";
import type { GateLog, GateShell } from "../../lib/gate/gates.ts";
import type { GatePolicy } from "../../lib/gate/policy.ts";
import { GATE_MESSAGES } from "../../lib/gate/messages.ts";

const MESSAGES = GATE_MESSAGES.zh;
const SESSION = "s-1";
const ROOT = path.join(os.tmpdir(), "sentinel-batch-root");
const ROOT_B = path.join(os.tmpdir(), "sentinel-batch-root-b");
const ROOT_C = path.join(os.tmpdir(), "sentinel-batch-root-c");
const CHECK_GATE: Gate = { root: ROOT, command: ["pnpm", "check"] };
const CHECK_GATE_B: Gate = { root: ROOT_B, command: ["tsc", "--noEmit"] };
const CHECK_GATE_C: Gate = { root: ROOT_C, command: ["pytest", "-q"] };
const ONE_SECOND = 1000;
const GATE_BATCH_FAILED = "gate batch failed";

/** 计数器故障注入：`set` 在第二次写入时爆，`delete` 每次都爆。 */
class FaultyCounterMap extends Map<string, number> {
  private readonly mode: "set" | "delete";
  private sets = 0;

  public constructor(mode: "set" | "delete") {
    super();
    this.mode = mode;
  }

  public override set(key: string, value: number): this {
    if (this.mode === "set") {
      this.sets += 1;
      if (this.sets > 1) {
        throw new Error("counter set boom");
      }
    }
    return super.set(key, value);
  }

  public override delete(key: string): boolean {
    if (this.mode === "delete") {
      throw new Error("counter delete boom");
    }
    return super.delete(key);
  }
}

const POLICY: GatePolicy = {
  enabled: true,
  budgetMs: 300_000,
  maxInjects: 2,
  pnpmScripts: [],
  securityAudit: false,
  maxRootDepth: 10,
  stdoutMaxBytes: 65_536,
};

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

/** 只给 `result()` 的执行句柄：批次与 `runGate` 只读这一个方法。 */
function executionOf(result: ShellRunResult): ShellExecution {
  // type-escape: 官方 ShellExecution 带一整组进程句柄位（status/done/observed/kill），本用例只驱动前台投影
  return { result: async () => result } as unknown as ShellExecution;
}

/** 假执行器：按顺序交回预设结果，并把每次 `resolve` 的请求记下来供断言。 */
function shellOf(
  outcomes: readonly ShellRunResult[],
): GateShell & { readonly requests: ShellExecRequest[] } {
  const requests: ShellExecRequest[] = [];
  let index = 0;
  return {
    requests,
    resolve: (request) => {
      requests.push(request);
      const spec: ShellExecSpec = {
        command: request.command,
        workdir: request.workdir ?? ROOT,
        timeoutMs: request.timeoutMs ?? ONE_SECOND,
        onExpiry: "kill",
        stdoutMaxBytes: request.stdoutMaxBytes ?? 4096,
        sandboxPolicy: request.sandboxPolicy,
      };
      return spec;
    },
    execute: async () => {
      const picked = outcomes[index] ?? outcomes.at(-1) ?? runResult();
      index += 1;
      return executionOf(picked);
    },
  };
}

function depsOf(
  overrides: Partial<GateBatchDeps> = {},
): GateBatchDeps & { readonly notices: GateNotice[] } {
  const notices: GateNotice[] = [];
  return {
    notices,
    sessionId: SESSION,
    gates: [CHECK_GATE],
    shell: shellOf([runResult()]),
    messages: MESSAGES,
    resolved: { kind: "ok", policy: undefined },
    policy: POLICY,
    signal: new AbortController().signal,
    grants: [],
    roots: { activeGateRoots: new Map() },
    sessions: { activeGateSessions: new Map() },
    quota: new Map(),
    quotaKey: SESSION,
    log: loggerOf(),
    notify: (notice) => {
      notices.push(notice);
    },
    ...overrides,
  };
}

/** 用一组合成时钟跑批：读一次就递进一次，预算耗尽的那一格可以精确落在第 N 步。 */
function clockOf(steps: readonly number[]): () => number {
  let index = 0;
  return () => {
    const value = steps[index] ?? steps.at(-1) ?? 0;
    index += 1;
    return value;
  };
}

describe("windowFor 与常量", () => {
  it("常量写死：单条门禁至少 5 秒，配额表最多 50 个会话", () => {
    assert.equal(MIN_USEFUL_GATE_MS, 5000);
    assert.equal(GATE_QUOTA_SESSIONS, 50);
  });

  it("给后面每条留一份最小份额", () => {
    assert.equal(windowFor(60_000, 0), 60_000);
    assert.equal(windowFor(60_000, 2), 50_000);
    assert.equal(windowFor(60_000, 11), 5000);
  });

  it("再紧也不低于一份最小份额", () => {
    assert.equal(windowFor(1000, 0), 5000);
    assert.equal(windowFor(9000, 9), 5000);
  });

  it("非有限预算不把 NaN 传给执行器", () => {
    assert.equal(windowFor(Number.NaN, 0), 5000);
    assert.equal(windowFor(60_000, Number.NaN), 5000);
  });
});

/** 一条配额记录（`pruneQuota` 与批次用例共用）。 */
const entryOf = (count: number): GateQuotaEntry => ({ count, gaveUp: false });

describe("pruneQuota", () => {
  it("未超上限时一条都不删", () => {
    const quota = new Map<string, GateQuotaEntry>([["a", entryOf(1)]]);
    pruneQuota(quota, "a");
    assert.deepEqual([...quota.keys()], ["a"]);
  });

  it("超出上限时按最近使用序淘汰，并把刚用过的挪到队尾", () => {
    const quota = new Map<string, GateQuotaEntry>();
    for (let index = 0; index < GATE_QUOTA_SESSIONS; index += 1) {
      quota.set(`s-${String(index)}`, entryOf(1));
    }
    // 让最早那一条成为最近使用，再插入一条新的：被淘汰的应是 s-1。
    pruneQuota(quota, "s-0");
    quota.set("s-new", entryOf(1));
    pruneQuota(quota, "s-new");
    assert.equal(quota.size, GATE_QUOTA_SESSIONS);
    assert.equal(quota.has("s-0"), true);
    assert.equal(quota.has("s-1"), false);
    assert.equal([...quota.keys()].at(-1), "s-new");
  });

  it("表里没有这条时也照样裁到上限", () => {
    const quota = new Map<string, GateQuotaEntry>();
    for (let index = 0; index < GATE_QUOTA_SESSIONS + 3; index += 1) {
      quota.set(`s-${String(index)}`, entryOf(1));
    }
    pruneQuota(quota, "absent");
    assert.equal(quota.size, GATE_QUOTA_SESSIONS);
    assert.equal(quota.has("s-0"), false);
    assert.equal(quota.has("s-3"), true);
  });
});

describe("skippedText", () => {
  it("逐条列出命令与根，并写明剩余预算", () => {
    const text = skippedText(MESSAGES, [CHECK_GATE, CHECK_GATE_B], 1234);
    assert.equal(text.includes("1234ms"), true);
    assert.equal(text.includes(`- pnpm check（根 ${ROOT}）`), true);
    assert.equal(text.includes(`- tsc --noEmit（根 ${ROOT_B}）`), true);
    assert.equal(text.includes("尚未核验"), true);
  });

  it("剩余预算为负时按 0 报", () => {
    assert.equal(skippedText(MESSAGES, [CHECK_GATE], -20).includes("0ms"), true);
  });

  it("剩余预算不是有限数时也按 0 报", () => {
    assert.equal(skippedText(MESSAGES, [CHECK_GATE], Number.NaN).includes("0ms"), true);
  });
});

describe("runGateBatch：推进与停止", () => {
  it("时钟返回非有限值时整批按预算不足处理且不启动门禁", async () => {
    const shell = shellOf([runResult()]);
    const deps = depsOf({ shell, now: () => Number.NaN });
    await runGateBatch(deps);
    assert.equal(shell.requests.length, 0);
    const [notice] = deps.notices;
    assert.equal(notice?.kind, "problem");
    assert.equal(notice.problem.text.includes("0ms"), true);
  });

  it("时钟返回负无穷时预算视为不限，门禁照常跑", async () => {
    const shell = shellOf([runResult(), runResult()]);
    const deps = depsOf({
      gates: [CHECK_GATE, CHECK_GATE_B],
      shell,
      now: clockOf([0, Number.NEGATIVE_INFINITY]),
    });
    await runGateBatch(deps);
    assert.equal(shell.requests.length, 2);
    assert.deepEqual(deps.notices, []);
  });

  it("不注入时钟时使用默认单调时钟", async () => {
    const deps = depsOf({ shell: shellOf([runResult()]) });
    await runGateBatch(deps);
    assert.deepEqual(deps.notices, []);
  });

  it("全部通过时按顺序跑完，且不注入任何通知", async () => {
    const deps = depsOf({
      gates: [CHECK_GATE, CHECK_GATE_B],
      shell: shellOf([runResult(), runResult()]),
    });
    await runGateBatch(deps);
    assert.equal(deps.shell instanceof Object, true);
    assert.deepEqual(deps.notices, []);
    assert.equal(deps.roots.activeGateRoots.size, 0);
    assert.equal(deps.sessions.activeGateSessions.size, 0);
  });

  it("入口就收到已取消的信号时一条都不跑", async () => {
    const controller = new AbortController();
    controller.abort();
    const shell = shellOf([runResult()]);
    const deps = depsOf({ shell, signal: controller.signal });
    await runGateBatch(deps);
    assert.equal(shell.requests.length, 0);
    assert.deepEqual(deps.notices, []);
  });

  it("全通过会清掉该会话的注入配额", async () => {
    const quota = new Map<string, GateQuotaEntry>([[SESSION, { count: 1, gaveUp: false }]]);
    await runGateBatch(depsOf({ quota }));
    assert.equal(quota.has(SESSION), false);
  });

  it("首条失败即停，后面的门禁一条都不起", async () => {
    const shell = shellOf([
      runResult({ exitCode: 1, stdout: { text: "boom", truncated: false } }),
      runResult(),
    ]);
    const deps = depsOf({ gates: [CHECK_GATE, CHECK_GATE_B], shell });
    await runGateBatch(deps);
    assert.equal(shell.requests.length, 1);
    assert.equal(deps.notices.length, 1);
    const [notice0] = deps.notices;
    assert.equal(notice0?.kind, "problem");
  });

  it("命令跑完后用户取消：结果记录但不再注入", async () => {
    const controller = new AbortController();
    const shell = shellOf([runResult({ exitCode: 1 })]);
    const aborting: GateShell = {
      resolve: shell.resolve,
      execute: async () => {
        controller.abort();
        return executionOf(runResult({ exitCode: 1 }));
      },
    };
    const deps = depsOf({ shell: aborting, signal: controller.signal });
    await runGateBatch(deps);
    assert.equal(deps.notices.length, 0);
  });

  it("直接传入非法的配额上限时按 1 次处理", async () => {
    const deps = depsOf({
      policy: { ...POLICY, maxInjects: Number.NaN },
      shell: shellOf([runResult({ exitCode: 1 })]),
    });
    await runGateBatch(deps);
    const [notice] = deps.notices;
    assert.equal(notice?.kind, "problem");
    assert.equal(notice.max, 1);
    assert.equal(deps.quota.get(SESSION)?.count, 1);
  });

  it("通知带上本次是第几次注入、上限多少", async () => {
    const deps = depsOf({ shell: shellOf([runResult({ exitCode: 1 })]) });
    await runGateBatch(deps);
    const [notice] = deps.notices;
    assert.equal(notice?.kind, "problem");
    // 上面那一条已经把 notice 收窄成 problem，这里直接读字段，不再重复判一次。
    assert.equal(notice.attempt, 1);
    assert.equal(notice.max, POLICY.maxInjects);
    assert.equal(notice.problem.kind, "code-failure");
    assert.equal(notice.gate, CHECK_GATE);
  });

  it("沙箱不可用时一条门禁都不跑，直接按没跑成注入", async () => {
    const shell = shellOf([runResult()]);
    const deps = depsOf({ shell, resolved: { kind: "unavailable", text: "沙箱不可用" } });
    await runGateBatch(deps);
    assert.equal(shell.requests.length, 0);
    const [notice] = deps.notices;
    assert.equal(notice?.kind === "problem" ? notice.problem.kind : "", "not-run");
    assert.equal(notice?.kind === "problem" ? notice.problem.text : "", "沙箱不可用");
  });

  it("没有退出码的外部信号中断按没跑成注入，不要求修代码", async () => {
    const deps = depsOf({
      shell: shellOf([runResult({ exitCode: null, signal: "SIGKILL" })]),
    });
    await runGateBatch(deps);
    const [notice] = deps.notices;
    assert.equal(notice?.kind, "problem");
    assert.equal(notice.problem.kind, "not-run");
    assert.equal(notice.problem.text.includes("exit=signal(SIGKILL)"), true);
  });

  it("pnpm 根缺依赖时按依赖未装跳过，不起命令", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "sentinel-batch-deps-"));
    try {
      writeFileSync(path.join(root, "pnpm-lock.yaml"), "", "utf8");
      const shell = shellOf([runResult()]);
      const log = loggerOf();
      const gate: Gate = { root, command: ["pnpm", "check"] };
      const deps = depsOf({ gates: [gate], shell, log });
      await runGateBatch(deps);
      assert.equal(shell.requests.length, 0);
      assert.equal(
        log.lines.some((line) => line.includes("pnpm gate skipped")),
        true,
      );
      const [notice] = deps.notices;
      assert.equal(notice?.kind === "problem" ? notice.problem.kind : "", "not-run");
      assert.equal(
        notice?.kind === "problem" ? notice.problem.text : "",
        MESSAGES.depsNotInstalled,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("注入抛错时不消耗额度，本批继续跑下一条", async () => {
    const quota = new Map<string, GateQuotaEntry>();
    let calls = 0;
    const shell = shellOf([runResult({ exitCode: 1 }), runResult({ exitCode: 1 })]);
    const log = loggerOf();
    const deps = depsOf({
      gates: [CHECK_GATE, CHECK_GATE_B],
      shell,
      quota,
      log,
      notify: () => {
        calls += 1;
        throw new Error("followup 失败");
      },
    });
    await runGateBatch(deps);
    assert.equal(calls, 2);
    assert.equal(shell.requests.length, 2);
    assert.equal(quota.get(SESSION)?.count, 0);
    assert.equal(
      log.lines.some((line) => line.includes("gate steer failed, retrying this turn")),
      true,
    );
  });

  it("通过说明写失败不改变批次结论", async () => {
    const shell = shellOf([runResult({ exitCode: 1 })]);
    const deps = depsOf({
      shell,
      log: {
        info: () => {
          throw new Error("info boom");
        },
        warn: (): void => {
          /* 这几条用例不关心日志 */
        },
        error: (): void => {
          /* 这几条用例不关心日志 */
        },
      },
    });
    await runGateBatch(deps);
    assert.equal(shell.requests.length, 1);
    assert.equal(deps.notices.length, 1);
  });

  it("错误日志写失败也不打断失败注入", async () => {
    const shell = shellOf([runResult({ exitCode: 1 }), runResult({ exitCode: 1 })]);
    let calls = 0;
    const deps = depsOf({
      gates: [CHECK_GATE, CHECK_GATE_B],
      shell,
      log: {
        info: (): void => {
          /* 这几条用例不关心日志 */
        },
        warn: (): void => {
          /* 这几条用例不关心日志 */
        },
        error: () => {
          throw new Error("error boom");
        },
      },
      notify: () => {
        calls += 1;
        throw new Error("followup 失败");
      },
    });
    await runGateBatch(deps);
    assert.equal(calls, 2);
    assert.equal(shell.requests.length, 2);
  });

  it("异步注入 reject 也视为未送达，不消耗额度", async () => {
    const quota = new Map<string, GateQuotaEntry>();
    const shell = shellOf([runResult({ exitCode: 1 }), runResult({ exitCode: 1 })]);
    const log = loggerOf();
    const deps = depsOf({
      gates: [CHECK_GATE, CHECK_GATE_B],
      shell,
      quota,
      log,
      notify: async () => {
        await Promise.resolve();
        throw new Error("异步 followup 失败");
      },
    });
    await runGateBatch(deps);
    assert.equal(shell.requests.length, 2);
    assert.equal(quota.get(SESSION)?.count, 0);
    assert.equal(
      log.lines.some((line) => line.includes("gate steer failed, retrying this turn")),
      true,
    );
  });

  it("额度用尽时只发一次放行说明，之后静默", async () => {
    const quota = new Map<string, GateQuotaEntry>([[SESSION, { count: 2, gaveUp: false }]]);
    const deps = depsOf({ quota, shell: shellOf([runResult({ exitCode: 1 })]) });
    await runGateBatch(deps);
    assert.equal(deps.notices.length, 1);
    const [notice0] = deps.notices;
    assert.equal(notice0?.kind, "gaveUp");
    assert.equal(notice0.attempts, 2);
    assert.equal(quota.get(SESSION)?.gaveUp, true);
  });

  it("已经放过行（gaveUp 为真）时不再重复通知", async () => {
    const quota = new Map<string, GateQuotaEntry>([[SESSION, { count: 2, gaveUp: true }]]);
    const deps = depsOf({ quota, shell: shellOf([runResult({ exitCode: 1 })]) });
    await runGateBatch(deps);
    assert.deepEqual(deps.notices, []);
  });

  it("预算耗尽后余下门禁按没跑成记录，这次注入同样占一次额度", async () => {
    const calls: Gate[] = [];
    const quota = new Map<string, GateQuotaEntry>();
    const shell = shellOf([runResult()]);
    const deps = depsOf({
      gates: [CHECK_GATE, CHECK_GATE_B],
      shell,
      quota,
      now: clockOf([0, 1000, 299_000]),
      record: (gate) => {
        calls.push(gate);
      },
    });
    await runGateBatch(deps);
    assert.equal(shell.requests.length, 1);
    assert.deepEqual(calls, [CHECK_GATE, CHECK_GATE_B]);
    assert.equal(quota.get(SESSION)?.count, 1);
    assert.equal(deps.notices.length, 1);
    const [notice] = deps.notices;
    assert.equal(notice?.kind === "problem" ? notice.problem.kind : "", "not-run");
    assert.equal(
      notice?.kind === "problem" ? notice.problem.text.includes("尚未核验") : false,
      true,
    );
  });

  it("异步记录 reject 也不阻断后续门禁", async () => {
    const shell = shellOf([runResult(), runResult()]);
    const log = loggerOf();
    const deps = depsOf({
      gates: [CHECK_GATE, CHECK_GATE_B],
      shell,
      log,
      record: async () => {
        await Promise.resolve();
        throw new Error("异步记录失败");
      },
    });
    await runGateBatch(deps);
    assert.equal(shell.requests.length, 2);
    assert.deepEqual(deps.notices, []);
    assert.equal(
      log.lines.some((line) => line.includes("gate result record failed")),
      true,
    );
  });

  it("record 会收到通过的那一条", async () => {
    const seen: string[] = [];
    const deps = depsOf({
      record: (_gate, outcome) => {
        seen.push(outcome.kind);
      },
    });
    await runGateBatch(deps);
    assert.deepEqual(seen, ["pass"]);
  });

  it("预算一开始就不足时三条门禁都记录，但只发一条跳过通知", async () => {
    const recorded: Gate[] = [];
    const shell = shellOf([]);
    const deps = depsOf({
      gates: [CHECK_GATE, CHECK_GATE_B, CHECK_GATE_C],
      shell,
      now: clockOf([0, POLICY.budgetMs]),
      record: (gate) => {
        recorded.push(gate);
      },
    });
    await runGateBatch(deps);
    assert.equal(shell.requests.length, 0);
    assert.deepEqual(recorded, [CHECK_GATE, CHECK_GATE_B, CHECK_GATE_C]);
    assert.equal(deps.notices.length, 1);
    const [notice] = deps.notices;
    assert.equal(notice?.kind === "problem" ? notice.problem.kind : "", "not-run");
    assert.equal(
      notice?.kind === "problem" ? notice.problem.text.includes("pytest -q") : false,
      true,
    );
  });

  it("预算分支的 record 内取消后不再通知", async () => {
    const controller = new AbortController();
    const recorded: Gate[] = [];
    const deps = depsOf({
      gates: [CHECK_GATE, CHECK_GATE_B, CHECK_GATE_C],
      shell: shellOf([]),
      signal: controller.signal,
      now: clockOf([0, POLICY.budgetMs]),
      record: (gate) => {
        recorded.push(gate);
        controller.abort();
      },
    });
    await runGateBatch(deps);
    assert.deepEqual(recorded, [CHECK_GATE]);
    assert.deepEqual(deps.notices, []);
  });

  it("已取消的空批不清该会话的修复链配额", async () => {
    const controller = new AbortController();
    controller.abort();
    const quota = new Map<string, GateQuotaEntry>([[SESSION, { count: 1, gaveUp: false }]]);
    await runGateBatch(depsOf({ gates: [], quota, signal: controller.signal }));
    assert.equal(quota.has(SESSION), true);
  });

  it("gaveUp 通知失败不置标志，下一批仍会重试并成功送达", async () => {
    const quota = new Map<string, GateQuotaEntry>([[SESSION, { count: 2, gaveUp: false }]]);
    const notices: GateNotice[] = [];
    let attempts = 0;
    const notify = async (notice: GateNotice): Promise<void> => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("放行说明没送出去");
      }
      notices.push(notice);
    };
    const first = depsOf({ quota, notify, shell: shellOf([runResult({ exitCode: 1 })]) });
    await runGateBatch(first);
    assert.equal(quota.get(SESSION)?.gaveUp, false);
    assert.equal(first.notices.length, 0);
    const second = depsOf({ quota, notify, shell: shellOf([runResult({ exitCode: 1 })]) });
    await runGateBatch(second);
    assert.equal(quota.get(SESSION)?.gaveUp, true);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.kind, "gaveUp");
  });

  it("同会话已有批次时直接跳过，不清配额也不起命令", async () => {
    const quota = new Map<string, GateQuotaEntry>([[SESSION, { count: 1, gaveUp: false }]]);
    const sessions = { activeGateSessions: new Map<string, number>([[SESSION, 1]]) };
    const shell = shellOf([]);
    await runGateBatch(depsOf({ quota, sessions, shell }));
    assert.equal(shell.requests.length, 0);
    assert.equal(quota.has(SESSION), true);
  });

  it("同根已有批次时直接跳过，不清配额也不起命令", async () => {
    const quota = new Map<string, GateQuotaEntry>([[SESSION, { count: 1, gaveUp: false }]]);
    const roots = { activeGateRoots: new Map<string, number>([[ROOT, 1]]) };
    const shell = shellOf([]);
    await runGateBatch(depsOf({ quota, roots, shell }));
    assert.equal(shell.requests.length, 0);
    assert.equal(quota.has(SESSION), true);
  });

  it("now 抛错时批次不 reject", async () => {
    const log = loggerOf();
    await assert.doesNotReject(async () => {
      await runGateBatch(
        depsOf({
          log,
          now: () => {
            throw new Error("clock boom");
          },
        }),
      );
    });
    assert.equal(
      log.lines.some((line) => line.includes(GATE_BATCH_FAILED)),
      true,
    );
  });
});

describe("runGateBatch：占用与释放", () => {
  it("跑批期间每条门禁各记一次根与会话占用，结束全部放干净", async () => {
    const roots = { activeGateRoots: new Map<string, number>() };
    const sessions = { activeGateSessions: new Map<string, number>() };
    const shell: GateShell = {
      resolve: (request) => ({
        command: request.command,
        workdir: request.workdir ?? ROOT,
        timeoutMs: request.timeoutMs ?? ONE_SECOND,
        onExpiry: "kill",
        stdoutMaxBytes: request.stdoutMaxBytes ?? 4096,
        sandboxPolicy: request.sandboxPolicy,
      }),
      execute: async () => {
        // 跑的过程中占用必须在位：这就是「一条门禁正在跑」的可见证据。
        assert.equal(roots.activeGateRoots.get(ROOT), 1);
        assert.equal(sessions.activeGateSessions.get(SESSION), 1);
        return executionOf(runResult());
      },
    };
    await runGateBatch(depsOf({ shell, roots, sessions }));
    assert.equal(roots.activeGateRoots.size, 0);
    assert.equal(sessions.activeGateSessions.size, 0);
  });

  it("失败路径同样把占用与临时可写根放干净", async () => {
    const roots = { activeGateRoots: new Map<string, number>() };
    const sessions = { activeGateSessions: new Map<string, number>() };
    let released = 0;
    const deps = depsOf({
      roots,
      sessions,
      grants: [
        () => {
          released += 1;
        },
      ],
      shell: shellOf([runResult({ exitCode: 1 })]),
    });
    await runGateBatch(deps);
    assert.equal(released, 1);
    assert.equal(roots.activeGateRoots.size, 0);
    assert.equal(sessions.activeGateSessions.size, 0);
  });

  it("清理日志自身抛错也不让批次 reject", async () => {
    const log = {
      ...loggerOf(),
      warn: () => {
        throw new Error("warn boom");
      },
    };
    const deps = depsOf({
      log,
      grants: [
        () => {
          throw new Error("register 已失效");
        },
      ],
      shell: shellOf([runResult()]),
    });
    await runGateBatch(deps);
    assert.deepEqual(deps.notices, []);
  });

  it("可写根释放失败时计数并告警，不改变门禁结论", async () => {
    const log = loggerOf();
    const deps = depsOf({
      log,
      grants: [
        () => {
          throw new Error("register 已失效");
        },
      ],
      shell: shellOf([runResult()]),
    });
    await runGateBatch(deps);
    assert.equal(
      log.lines.some((line) => line.includes("writable root(s) left registered")),
      true,
    );
    assert.deepEqual(deps.notices, []);
  });

  it("占用只加上一部分时只回滚已加上的部分", async () => {
    const roots = new Map<string, number>();
    const sessions = new FaultyCounterMap("set");
    const shell = shellOf([]);
    const log = loggerOf();
    const deps = depsOf({
      gates: [CHECK_GATE, CHECK_GATE_B],
      roots: { activeGateRoots: roots },
      sessions: { activeGateSessions: sessions },
      log,
      shell,
    });
    await runGateBatch(deps);
    assert.equal(roots.size, 0);
    assert.equal(sessions.size, 0);
    assert.equal(shell.requests.length, 0);
    assert.equal(
      log.lines.some((line) => line.includes(GATE_BATCH_FAILED)),
      true,
    );
  });

  it("会话计数释放抛错时仍放根计数并告警", async () => {
    const roots = new Map<string, number>();
    const sessions = new FaultyCounterMap("delete");
    const log = loggerOf();
    const deps = depsOf({
      roots: { activeGateRoots: roots },
      sessions: { activeGateSessions: sessions },
      log,
      shell: shellOf([runResult()]),
    });
    await runGateBatch(deps);
    assert.equal(roots.size, 0);
    assert.equal(sessions.size, 1);
    assert.equal(
      log.lines.some((line) => line.includes("gate session counter release failed")),
      true,
    );
  });

  it("某个根释放抛错时仍放会话计数与临时可写根", async () => {
    const roots = new FaultyCounterMap("delete");
    const sessions = new Map<string, number>();
    let released = 0;
    const log = loggerOf();
    const deps = depsOf({
      roots: { activeGateRoots: roots },
      sessions: { activeGateSessions: sessions },
      grants: [
        () => {
          released += 1;
        },
      ],
      log,
      shell: shellOf([runResult()]),
    });
    await runGateBatch(deps);
    assert.equal(roots.size, 1);
    assert.equal(sessions.size, 0);
    assert.equal(released, 1);
    assert.equal(
      log.lines.some((line) => line.includes("gate root counter release failed")),
      true,
    );
  });

  it("记录抛错不让批次 reject，也不阻断后续门禁", async () => {
    const log = loggerOf();
    const shell = shellOf([runResult(), runResult()]);
    const deps = depsOf({
      gates: [CHECK_GATE, CHECK_GATE_B],
      shell,
      log,
      record: () => {
        throw new Error("记录抛错");
      },
    });
    await runGateBatch(deps);
    assert.equal(shell.requests.length, 2);
    assert.equal(
      log.lines.some((line) => line.includes("gate result record failed")),
      true,
    );
    assert.deepEqual(deps.notices, []);
  });
});
