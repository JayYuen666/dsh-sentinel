// test/gate/policy.test.ts —— 门禁的**决策面**：设置折参数、根会话判定、沙箱解析、可写根授权。
//
// 这四件事决定了「跑不跑、按什么边界跑」。它们错了不会在装载期抛错，只会在某个用户的 monorepo 里
// 变成一次假失败（沙箱拒写 → 非零退出 → 注入「修这些错」）或一次白跑（子代理与父会话各跑一遍）。
//
// 期望值一律**独立写死**：下限 10000ms / 4096B、maxInjects 的下限 1、根会话的两条 header 判据，
// 都不是从实现里的常量读回来的——从实现反推出来的期望只能证明「实现自洽」。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";

import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import type { Session } from "@deepseek-ai/dsh-session";

import {
  gatePolicyOf,
  grantGateRoots,
  isRootSession,
  releaseGateRoot,
  releaseGateSession,
  releaseGrants,
  resolveGateSandbox,
  shouldRunGate,
} from "../../lib/gate/policy.ts";
import type { GatePolicy } from "../../lib/gate/policy.ts";
import type { Gate } from "../../lib/gate/engine.ts";
import type { GateLog } from "../../lib/gate/gates.ts";
import { BUILTIN_BASE } from "../../lib/settings-schema.ts";

const WS_MODE = "workspace-write";
const READ_ONLY = "read-only";
const FULL_MODE = "danger-full-access";
const RELEASE_BOOM = "release boom";

/** 登记面收的是归一后的绝对根：Windows 上 `/repo` 必须按当前盘解析，不能用 POSIX 字面量断言。 */
const REGISTERED_REPO = path.resolve("/repo");
const REGISTERED_REPO_PKG = path.resolve("/repo/pkg");

/** 一个只认 `sandboxPolicy` 的取值器：`service` 就是那个服务替身，其余名字一律缺席。 */
function getOf(service: unknown): (name: string) => unknown {
  return (name: string): unknown => (name === "sandboxPolicy" ? service : undefined);
}

/** 取 `sandboxPolicy` 时抛错，其余名字一律缺席。 */
function throwingGet(name: string): unknown {
  if (name === "sandboxPolicy") {
    throw new Error("service store boom");
  }
  return undefined;
}

/** 解析失败时由调用方渲染的原因串（`policy.ts` 只收渲染函数，不收成品串）。 */
const failureText = (reason: string): string => `策略不可用：${reason}`;

/** 只带 header 的最小会话替身：`isRootSession` 只读 `session.header`。 */
const agentOf = (header: {
  delegationDepth?: number;
  origin?: string;
}): { session: { header: typeof header } } => ({ session: { header } });

/** 释放桩：这几条用例只关心「有没有登记」，不关心登记之后怎么放。 */
const noRelease = (): void => {
  /* empty: 登记之后怎么放不是这几条用例要看的 */
};

/** resolve 交回的形状各不相同的几份策略替身。 */
const resolveBare = (): unknown => ({ mode: WS_MODE });
const resolveYolo = (): unknown => ({ mode: "yolo", workspaceRoot: "/r" });
const resolveEmptyRoot = (): unknown => ({ mode: WS_MODE, workspaceRoot: "" });
function resolveThrow(): unknown {
  throw new Error("boom");
}
const resolveNonRecord = (): unknown => null;
const resolveMixed = (): unknown => ({
  mode: WS_MODE,
  workspaceRoot: "/repo",
  additionalWritableRoots: ["/extra", 7],
});
const resolveNotArray = (): unknown => ({
  mode: WS_MODE,
  workspaceRoot: "/repo",
  additionalWritableRoots: "/extra",
});

/** 一份只记下来的门禁日志：用例关心的是「有没有报」，不是报了几次。 */
interface RecordedLog {
  readonly infos: string[];
  readonly warns: string[];
  readonly errors: string[];
  readonly log: GateLog;
}

function recordedLog(): RecordedLog {
  const infos: string[] = [];
  const warns: string[] = [];
  const errors: string[] = [];
  return {
    infos,
    warns,
    errors,
    log: {
      info: (text: string): void => {
        infos.push(text);
      },
      warn: (text: string): void => {
        warns.push(text);
      },
      error: (text: string): void => {
        errors.push(text);
      },
    },
  };
}

/** 一份设置快照：只覆盖本文件关心的那几个 gate 键。 */
function settingsOf(overrides: Record<string, unknown> = {}): typeof BUILTIN_BASE {
  return { ...BUILTIN_BASE, ...overrides };
}

// type-escape: 官方 Session 接口有几十个成员，policy 只把它原样转交沙箱服务的 resolve，从不读字段
const SESSION = { id: "s-1" } as unknown as Session;

/** 嵌套工作区：`/repo` 与 `/repo/pkg` 都是它的祖先。 */
const NESTED_WORKSPACE = "/repo/pkg/sub";

describe("gatePolicyOf：设置 → 生效参数", () => {
  it("默认快照按内置值展开", () => {
    const policy = gatePolicyOf(settingsOf());
    assert.deepEqual(policy, {
      enabled: true,
      budgetMs: 300_000,
      maxInjects: 2,
      pnpmScripts: [],
      securityAudit: false,
      maxRootDepth: 10,
      stdoutMaxBytes: 65_536,
    });
  });

  it("预算低于下限时抬到 10000ms", () => {
    assert.equal(gatePolicyOf(settingsOf({ gateBudgetMs: 200 })).budgetMs, 10_000);
  });

  it("输出上限低于下限时抬到 4096B", () => {
    assert.equal(gatePolicyOf(settingsOf({ gateStdoutMaxBytes: 12 })).stdoutMaxBytes, 4096);
  });

  it("输出上限高于 1MiB 时夹到上限", () => {
    assert.equal(
      gatePolicyOf(settingsOf({ gateStdoutMaxBytes: 10_000_000 })).stdoutMaxBytes,
      1_048_576,
    );
  });

  it("非正整数的数值一律回落地", () => {
    const policy = gatePolicyOf(
      settingsOf({ gateBudgetMs: -1, gateMaxInjectsPerTurn: 0, maxRootDepth: 2.5 }),
    );
    assert.equal(policy.budgetMs, 10_000);
    assert.equal(policy.maxInjects, 1);
    assert.equal(policy.maxRootDepth, 1);
  });

  it("maxInjects 的下限是 1（不是 2）：设成 1 就只注入一次", () => {
    assert.equal(gatePolicyOf(settingsOf({ gateMaxInjectsPerTurn: 1 })).maxInjects, 1);
  });

  it("maxRootDepth=0 是合法值（不向上找根），不能抬成 1", () => {
    assert.equal(gatePolicyOf(settingsOf({ maxRootDepth: 0 })).maxRootDepth, 0);
  });

  it("超出 schema 上限的预算与注入次数被夹回上限", () => {
    const policy = gatePolicyOf(
      settingsOf({ gateBudgetMs: 2_147_483_648, gateMaxInjectsPerTurn: 99 }),
    );
    assert.equal(policy.budgetMs, 600_000);
    assert.equal(policy.maxInjects, 5);
  });

  it("超出安全整数的数值回落下限，不把 1e20 带进执行面", () => {
    const policy = gatePolicyOf(settingsOf({ gateBudgetMs: Number.MAX_SAFE_INTEGER + 2 }));
    assert.equal(policy.budgetMs, 10_000);
  });

  it("pnpmScripts 按逗号或空白切、去空、保序去重", () => {
    const policy = gatePolicyOf(settingsOf({ gatePnpmScripts: " lint ,  test\nlint\n\tbuild " }));
    assert.deepEqual(policy.pnpmScripts, ["lint", "test", "build"]);
  });

  it("空字符串的 pnpmScripts 给空表", () => {
    assert.deepEqual(gatePolicyOf(settingsOf({ gatePnpmScripts: "   " })).pnpmScripts, []);
  });

  it("开关与审计标记原样透传", () => {
    const off = gatePolicyOf(settingsOf({ gateEnabled: false, gateSecurityAudit: true }));
    assert.equal(off.enabled, false);
    assert.equal(off.securityAudit, true);
  });
});

describe("shouldRunGate：三条一起看", () => {
  const base = gatePolicyOf(settingsOf());

  it("开关开、根会话、未取消才跑", () => {
    assert.equal(shouldRunGate(base, { rootSession: true }), true);
  });

  it("开关关掉不跑", () => {
    const off: GatePolicy = { ...base, enabled: false };
    assert.equal(shouldRunGate(off, { rootSession: true }), false);
  });

  it("子代理会话不跑", () => {
    assert.equal(shouldRunGate(base, { rootSession: false }), false);
  });

  it("已取消的回合不跑", () => {
    const controller = new AbortController();
    controller.abort();
    assert.equal(shouldRunGate(base, { rootSession: true, signal: controller.signal }), false);
  });

  it("未取消的回合照跑", () => {
    assert.equal(
      shouldRunGate(base, { rootSession: true, signal: new AbortController().signal }),
      true,
    );
  });
});

describe("isRootSession：官方 header 的两条判据", () => {
  it("空 header 是根会话", () => {
    assert.equal(isRootSession(agentOf({})), true);
  });

  it("delegationDepth 0 仍是根会话", () => {
    assert.equal(isRootSession(agentOf({ delegationDepth: 0 })), true);
  });

  it("delegationDepth > 0 不是根会话", () => {
    assert.equal(isRootSession(agentOf({ delegationDepth: 1 })), false);
  });

  it("origin=subagent 不是根会话", () => {
    assert.equal(isRootSession(agentOf({ origin: "subagent" })), false);
  });

  it("别的 origin 仍是根会话", () => {
    assert.equal(isRootSession(agentOf({ origin: "cli" })), true);
  });
});

describe("resolveGateSandbox：解析失败绝不退化成「不传策略」", () => {
  it("没有 sandboxPolicy 服务时是 ok + 无策略", () => {
    assert.deepEqual(resolveGateSandbox(undefined, SESSION, failureText), {
      kind: "ok",
      policy: undefined,
    });
  });

  it("resolve 交回 thenable 时按不可用处理，并吞掉它的拒绝", async () => {
    const recorded = recordedLog();
    const rejected = Promise.reject(new Error("async boom"));
    const resolved = resolveGateSandbox(
      getOf({ resolve: (): unknown => rejected }),
      SESSION,
      failureText,
      recorded.log,
    );
    if (resolved.kind !== "unavailable") {
      assert.fail(`thenable 应判不可用，实际 ${resolved.kind}`);
    }
    assert.equal(resolved.text.includes("sync contract"), true);
    await Promise.resolve();
    assert.equal(
      recorded.warns.some((line) => line.includes("async boom")),
      true,
    );
  });

  it("服务返回了但没有 resolve 是 unavailable，不退成部署策略", () => {
    assert.deepEqual(resolveGateSandbox(getOf({ register: true }), SESSION, failureText), {
      kind: "unavailable",
      text: "策略不可用：sandboxPolicy service does not expose resolve()",
    });
  });

  it("读取服务本身抛错时折成 unavailable", () => {
    const resolved = resolveGateSandbox(
      (): unknown => {
        throw new Error("service lookup boom");
      },
      SESSION,
      failureText,
    );
    if (resolved.kind !== "unavailable") {
      assert.fail(`服务读取抛错应判不可用，实际 ${resolved.kind}`);
    }
    assert.equal(resolved.text, "策略不可用：Error: service lookup boom");
  });

  it("registerWritableRoot 类型不对不影响 resolve 的读取", () => {
    const policy: SandboxExecutionPolicy = { mode: WS_MODE, workspaceRoot: "/repo" };
    const resolved = resolveGateSandbox(
      getOf({ resolve: (): unknown => policy, registerWritableRoot: "nope" }),
      SESSION,
      failureText,
    );
    assert.deepEqual(resolved, { kind: "ok", policy });
  });

  it("相对 workspaceRoot 与空附加根都判非策略", () => {
    const relative = resolveGateSandbox(
      getOf({ resolve: (): unknown => ({ mode: WS_MODE, workspaceRoot: "repo" }) }),
      SESSION,
      failureText,
    );
    assert.equal(relative.kind, "unavailable");
    const emptyExtra = resolveGateSandbox(
      getOf({
        resolve: (): unknown => ({
          mode: WS_MODE,
          workspaceRoot: "/repo",
          additionalWritableRoots: [""],
        }),
      }),
      SESSION,
      failureText,
    );
    assert.equal(emptyExtra.kind, "unavailable");
  });

  it("解析出完整策略时原样交回", () => {
    const policy: SandboxExecutionPolicy = { mode: WS_MODE, workspaceRoot: "/repo" };
    assert.deepEqual(
      resolveGateSandbox(getOf({ resolve: (): unknown => policy }), SESSION, failureText),
      {
        kind: "ok",
        policy,
      },
    );
  });

  it("解析出非策略形状时是 unavailable，带渲染后的原因", () => {
    assert.deepEqual(resolveGateSandbox(getOf({ resolve: resolveBare }), SESSION, failureText), {
      kind: "unavailable",
      text: "策略不可用：resolved value is not a sandbox policy",
    });
  });

  it("mode 不在三档里的也判非策略", () => {
    const resolved = resolveGateSandbox(getOf({ resolve: resolveYolo }), SESSION, failureText);
    assert.equal(resolved.kind, "unavailable");
  });

  it("workspaceRoot 为空串的也判非策略", () => {
    assert.equal(
      resolveGateSandbox(getOf({ resolve: resolveEmptyRoot }), SESSION, failureText).kind,
      "unavailable",
    );
  });

  it("附加可写根是字符串数组时原样交回", () => {
    const policy: SandboxExecutionPolicy = {
      mode: WS_MODE,
      workspaceRoot: "/repo",
      additionalWritableRoots: ["/extra"],
    };
    assert.deepEqual(
      resolveGateSandbox(getOf({ resolve: (): unknown => policy }), SESSION, failureText),
      { kind: "ok", policy },
    );
  });

  it("解析结果不是记录时判非策略", () => {
    assert.equal(
      resolveGateSandbox(getOf({ resolve: resolveNonRecord }), SESSION, failureText).kind,
      "unavailable",
    );
  });

  it("附加可写根混入非字符串时判非策略", () => {
    assert.equal(
      resolveGateSandbox(getOf({ resolve: resolveMixed }), SESSION, failureText).kind,
      "unavailable",
    );
  });

  it("附加可写根不是数组时判非策略", () => {
    assert.equal(
      resolveGateSandbox(getOf({ resolve: resolveNotArray }), SESSION, failureText).kind,
      "unavailable",
    );
  });

  it("resolve 抛错时折成 unavailable 并带原错误", () => {
    assert.deepEqual(resolveGateSandbox(getOf({ resolve: resolveThrow }), SESSION, failureText), {
      kind: "unavailable",
      text: "策略不可用：Error: boom",
    });
  });
});

/** 拿一组门禁根去授权，返回「真的被登记了哪些目录」与拒绝的根。 */
function grantOf(
  gates: readonly Gate[],
  workspaceRoot: string,
  options: { readonly withRegister?: boolean; readonly log?: GateLog } = {},
): { readonly registered: string[]; readonly denied: readonly string[] } {
  const registered: string[] = [];
  const registerWritableRoot = (_session: Session, directory: string): (() => void) => {
    registered.push(directory);
    return noRelease;
  };
  const service = {
    resolve: (): unknown => undefined,
    ...(options.withRegister === false ? {} : { registerWritableRoot }),
  };
  const grant = grantGateRoots(
    getOf(service),
    SESSION,
    gates,
    {
      mode: WS_MODE,
      workspaceRoot,
    },
    options.log,
  );
  return { registered, denied: grant.denied };
}

describe("grantGateRoots：只在 workspace-write 下登记越界的工作区祖先", () => {
  it("门禁根在会话可写边界内时不登记", () => {
    const gates: readonly Gate[] = [{ root: "/repo/pkg/src", command: ["pnpm", "check"] }];
    assert.deepEqual(grantOf(gates, "/repo/pkg"), { registered: [], denied: [] });
  });

  it("同一根的不同写法只登记一次", () => {
    const gates: readonly Gate[] = [
      { root: "/repo", command: ["make", "check"] },
      { root: "/repo/./", command: ["make", "check"] },
    ];
    assert.deepEqual(grantOf(gates, "/repo/pkg"), { registered: [REGISTERED_REPO], denied: [] });
  });

  it("登记按根深度排序，释放时先撤子根再撤父根", () => {
    const registered: string[] = [];
    const released: string[] = [];
    const service = {
      resolve: (): unknown => undefined,
      registerWritableRoot: (_session: Session, directory: string): (() => void) => {
        registered.push(directory);
        return () => {
          released.push(directory);
        };
      },
    };
    // 故意把子根写在前面；登记仍应从父根开始。
    const gates: readonly Gate[] = [
      { root: "/repo/pkg", command: ["make", "check"] },
      { root: "/repo", command: ["make", "check"] },
    ];
    const grant = grantGateRoots(getOf(service), SESSION, gates, {
      mode: WS_MODE,
      workspaceRoot: NESTED_WORKSPACE,
    });
    assert.deepEqual(registered, [REGISTERED_REPO, REGISTERED_REPO_PKG]);
    assert.equal(releaseGrants(grant.releases, undefined), 0);
    assert.deepEqual(released, [REGISTERED_REPO_PKG, REGISTERED_REPO]);
  });

  it("同批有根被拒时释放已经登记的句柄", () => {
    const released: string[] = [];
    const service = {
      resolve: (): unknown => undefined,
      registerWritableRoot:
        (_session: Session, directory: string): (() => void) =>
        () => {
          released.push(directory);
        },
    };
    const gates: readonly Gate[] = [
      { root: "/repo", command: ["make", "check"] },
      { root: "/other", command: ["make", "check"] },
    ];
    const grant = grantGateRoots(getOf(service), SESSION, gates, {
      mode: WS_MODE,
      workspaceRoot: NESTED_WORKSPACE,
    });
    assert.deepEqual(grant, { releases: [], denied: ["/other"] });
    assert.deepEqual(released, [REGISTERED_REPO]);
  });

  it("门禁根是会话工作区祖先时登记该根", () => {
    const gates: readonly Gate[] = [{ root: "/repo", command: ["make", "check"] }];
    assert.deepEqual(grantOf(gates, "/repo/pkg"), { registered: [REGISTERED_REPO], denied: [] });
  });

  it("同一个根只登记一次", () => {
    const gates: readonly Gate[] = [
      { root: "/repo", command: ["make", "check"] },
      { root: "/repo", command: ["pnpm", "check"] },
    ];
    assert.deepEqual(grantOf(gates, "/repo/pkg"), { registered: [REGISTERED_REPO], denied: [] });
  });

  it("兄弟目录不登记，整批被拒", () => {
    const gates: readonly Gate[] = [{ root: "/other", command: ["make", "check"] }];
    assert.deepEqual(grantOf(gates, "/repo/pkg"), { registered: [], denied: ["/other"] });
  });

  it("同一个被拒根只记一次", () => {
    const gates: readonly Gate[] = [
      { root: "/other", command: ["make", "check"] },
      { root: "/other", command: ["pnpm", "check"] },
    ];
    assert.deepEqual(grantOf(gates, "/repo/pkg"), { registered: [], denied: ["/other"] });
  });

  it("宿主没有 sandboxPolicy 形状时越界根被拒", () => {
    const gates: readonly Gate[] = [{ root: "/repo", command: ["make", "check"] }];
    const grant = grantGateRoots((): unknown => ({}), SESSION, gates, {
      mode: WS_MODE,
      workspaceRoot: "/repo/pkg",
    });
    assert.deepEqual(grant, { releases: [], denied: ["/repo"] });
  });

  it("相对路径或含 NUL 的门禁根不登记", () => {
    const gates: readonly Gate[] = [{ root: "relative/root", command: ["make", "check"] }];
    assert.deepEqual(grantOf(gates, "/repo/pkg"), { registered: [], denied: ["relative/root"] });
    const nul: readonly Gate[] = [{ root: "/repo\0/pkg", command: ["make", "check"] }];
    assert.deepEqual(grantOf(nul, "/repo/pkg"), { registered: [], denied: ["/repo\0/pkg"] });
  });

  it("文件系统根不登记", () => {
    const gates: readonly Gate[] = [{ root: "/", command: ["make", "check"] }];
    assert.deepEqual(grantOf(gates, "/repo/pkg"), { registered: [], denied: ["/"] });
  });

  it("read-only 不登记（不得替用户提权）", () => {
    const releases: string[] = [];
    const registerWritableRoot = (_session: Session, directory: string): (() => void) => {
      releases.push(directory);
      return noRelease;
    };
    const service = { resolve: (): unknown => undefined, registerWritableRoot };
    const gates: readonly Gate[] = [{ root: "/repo", command: ["make", "check"] }];
    const grant = grantGateRoots(getOf(service), SESSION, gates, {
      mode: READ_ONLY,
      workspaceRoot: "/repo/pkg",
    });
    assert.deepEqual(grant, { releases: [], denied: [] });
    assert.deepEqual(releases, []);
  });

  it("danger-full-access 不需要登记", () => {
    const service = {
      resolve: (): unknown => undefined,
      registerWritableRoot: (): (() => void) => noRelease,
    };
    const gates: readonly Gate[] = [{ root: "/repo", command: ["make", "check"] }];
    assert.deepEqual(
      grantGateRoots(getOf(service), SESSION, gates, {
        mode: FULL_MODE,
        workspaceRoot: "/repo/pkg",
      }),
      { releases: [], denied: [] },
    );
  });

  it("宿主面没有登记入口时把越界根列为 denied", () => {
    const gates: readonly Gate[] = [{ root: "/repo", command: ["make", "check"] }];
    assert.deepEqual(grantOf(gates, "/repo/pkg", { withRegister: false }), {
      registered: [],
      denied: ["/repo"],
    });
  });

  it("登记交回 thenable 时按同步契约违约抛错，并在解析后释放已授出的根", async () => {
    let released = 0;
    const service = {
      resolve: (): unknown => undefined,
      registerWritableRoot: (): unknown =>
        Promise.resolve((): void => {
          released += 1;
        }),
    };
    const gates: readonly Gate[] = [{ root: "/repo", command: ["make", "check"] }];
    assert.throws(
      () =>
        grantGateRoots(getOf(service), SESSION, gates, {
          mode: WS_MODE,
          workspaceRoot: "/repo/pkg",
        }),
      /returned a promise/u,
    );
    await Promise.resolve();
    assert.equal(released, 1, "异步登记解析出的释放句柄必须被调用，否则临时可写根永留");
  });

  it("异步登记解析出非函数时留一条可能未释放的告警", async () => {
    const recorded = recordedLog();
    const service = {
      resolve: (): unknown => undefined,
      registerWritableRoot: (): unknown => Promise.resolve("not-a-function"),
    };
    const gates: readonly Gate[] = [{ root: "/repo", command: ["make", "check"] }];
    assert.throws(
      () =>
        grantGateRoots(
          getOf(service),
          SESSION,
          gates,
          {
            mode: WS_MODE,
            workspaceRoot: "/repo/pkg",
          },
          recorded.log,
        ),
      /returned a promise/u,
    );
    await Promise.resolve();
    assert.ok(recorded.warns.some((line) => line.includes("did not resolve to a disposer")));
  });

  it("异步登记被拒绝时告警，不留下未处理拒绝", async () => {
    const recorded = recordedLog();
    const service = {
      resolve: (): unknown => undefined,
      registerWritableRoot: (): unknown => Promise.reject(new Error("registration boom")),
    };
    const gates: readonly Gate[] = [{ root: "/repo", command: ["make", "check"] }];
    assert.throws(
      () =>
        grantGateRoots(
          getOf(service),
          SESSION,
          gates,
          {
            mode: WS_MODE,
            workspaceRoot: "/repo/pkg",
          },
          recorded.log,
        ),
      /returned a promise/u,
    );
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(recorded.warns.some((line) => line.includes("registration boom")));
  });

  it("异步登记解析出的释放函数抛错时告警", async () => {
    const recorded = recordedLog();
    const service = {
      resolve: (): unknown => undefined,
      registerWritableRoot: (): unknown =>
        Promise.resolve((): void => {
          throw new Error(RELEASE_BOOM);
        }),
    };
    const gates: readonly Gate[] = [{ root: "/repo", command: ["make", "check"] }];
    assert.throws(
      () =>
        grantGateRoots(
          getOf(service),
          SESSION,
          gates,
          {
            mode: WS_MODE,
            workspaceRoot: "/repo/pkg",
          },
          recorded.log,
        ),
      /returned a promise/u,
    );
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(recorded.warns.some((line) => line.includes("release boom")));
  });

  it("宿主面登记返回非函数时抛错，且不留下已登记句柄", () => {
    let released = 0;
    const service = {
      resolve: (): unknown => undefined,
      registerWritableRoot: (): unknown => {
        released += 1;
        return "not-a-function";
      },
    };
    const gates: readonly Gate[] = [{ root: "/repo", command: ["make", "check"] }];
    assert.throws(
      () =>
        grantGateRoots(getOf(service), SESSION, gates, {
          mode: WS_MODE,
          workspaceRoot: "/repo/pkg",
        }),
      /did not return a disposer/u,
    );
    assert.equal(released, 1);
  });

  it("第二个根登记失败时释放第一个句柄并保留原异常", () => {
    const released: string[] = [];
    let calls = 0;
    const service = {
      resolve: (): unknown => undefined,
      registerWritableRoot: (_session: Session, directory: string): (() => void) => {
        calls += 1;
        if (calls === 2) {
          throw new Error("second root denied");
        }
        return () => {
          released.push(directory);
        };
      },
    };
    // 两个根都必须是 workspaceRoot=/repo/pkg/sub 的祖先，第二个才会真的走到登记。
    const nested: readonly Gate[] = [
      { root: "/repo", command: ["make", "check"] },
      { root: "/repo/pkg", command: ["make", "check"] },
    ];
    assert.throws(
      () =>
        grantGateRoots(getOf(service), SESSION, nested, {
          mode: WS_MODE,
          workspaceRoot: NESTED_WORKSPACE,
        }),
      /second root denied/u,
    );
    assert.deepEqual(released, [REGISTERED_REPO]);
    assert.equal(calls, 2);
  });

  it("registerWritableRoot 不是函数时把越界根列为 denied，不抛 TypeError", () => {
    const service = { resolve: (): unknown => undefined, registerWritableRoot: "nope" };
    const gate = grantGateRoots(
      getOf(service),
      SESSION,
      [{ root: "/repo", command: ["make", "check"] }],
      { mode: WS_MODE, workspaceRoot: "/repo/pkg" },
    );
    assert.deepEqual(gate, { releases: [], denied: ["/repo"] });
  });

  it("取 sandboxPolicy 抛错时降级为 denied 并告警", () => {
    const recorded = recordedLog();
    const gate = grantGateRoots(
      throwingGet,
      SESSION,
      [{ root: "/repo", command: ["make", "check"] }],
      { mode: WS_MODE, workspaceRoot: "/repo/pkg" },
      recorded.log,
    );
    assert.deepEqual(gate, { releases: [], denied: ["/repo"] });
    assert.equal(
      recorded.warns.some((line) => line.includes("sandboxPolicy lookup failed")),
      true,
    );
  });

  it("整批被拒时释放失败的句柄会让批次不可用，而不是静默留下可写根", () => {
    const recorded = recordedLog();
    const service = {
      resolve: (): unknown => undefined,
      registerWritableRoot: (): (() => void) => () => {
        throw new Error(RELEASE_BOOM);
      },
    };
    assert.throws(
      () =>
        grantGateRoots(
          getOf(service),
          SESSION,
          [
            { root: "/repo", command: ["make", "check"] },
            { root: "/other", command: ["make", "check"] },
          ],
          { mode: WS_MODE, workspaceRoot: NESTED_WORKSPACE },
          recorded.log,
        ),
      /left 1 writable root\(s\) registered/u,
    );
  });

  it("登记途中抛错且回滚失败时聚合告警后保留原异常", () => {
    const recorded = recordedLog();
    let calls = 0;
    const service = {
      resolve: (): unknown => undefined,
      registerWritableRoot: (): (() => void) => {
        calls += 1;
        if (calls === 2) {
          throw new Error("second root denied");
        }
        return () => {
          throw new Error(RELEASE_BOOM);
        };
      },
    };
    assert.throws(
      () =>
        grantGateRoots(
          getOf(service),
          SESSION,
          [
            { root: "/repo", command: ["make", "check"] },
            { root: "/repo/pkg", command: ["make", "check"] },
          ],
          { mode: WS_MODE, workspaceRoot: NESTED_WORKSPACE },
          recorded.log,
        ),
      /second root denied/u,
    );
    assert.equal(
      recorded.errors.some((line) => line.includes("1 writable root(s) stayed registered")),
      true,
    );
  });

  it("已在 additionalWritableRoots 里的根不再登记", () => {
    const registered: string[] = [];
    const registerWritableRoot = (_session: Session, directory: string): (() => void) => {
      registered.push(directory);
      return noRelease;
    };
    const service = { resolve: (): unknown => undefined, registerWritableRoot };
    const gates: readonly Gate[] = [{ root: "/extra/pkg", command: ["make", "check"] }];
    const grant = grantGateRoots(getOf(service), SESSION, gates, {
      mode: WS_MODE,
      workspaceRoot: "/repo/pkg",
      additionalWritableRoots: ["/extra"],
    });
    assert.deepEqual(grant, { releases: [], denied: [] });
    assert.deepEqual(registered, []);
  });
});

describe("releaseGrants：释放失败只警告，不丢门禁结论", () => {
  it("全部释放成功时零失败", () => {
    const recorded = recordedLog();
    const released: number[] = [];
    const failed = releaseGrants(
      [
        () => {
          released.push(1);
        },
        () => {
          released.push(2);
        },
      ],
      recorded.log,
    );
    assert.equal(failed, 0);
    // 登记顺序 1、2；释放按逆序，先撤子根再撤父根。
    assert.deepEqual(released, [2, 1]);
    assert.deepEqual(recorded.warns, []);
  });

  it("登记句柄异步失败也告警，不产生未处理拒绝", async () => {
    const recorded = recordedLog();
    const service = {
      resolve: (): unknown => undefined,
      registerWritableRoot: (): (() => void) => () =>
        // type-escape: 返回一个拒绝的 thenable，模拟宿主误交异步释放
        Promise.reject(new Error("async registered release boom")) as unknown as never,
    };
    const grant = grantGateRoots(
      getOf(service),
      SESSION,
      [{ root: "/repo", command: ["make", "check"] }],
      { mode: WS_MODE, workspaceRoot: "/repo/pkg" },
      recorded.log,
    );
    assert.equal(grant.releases.length, 1);
    assert.equal(releaseGrants(grant.releases, recorded.log), 1);
    await Promise.resolve();
    assert.equal(
      recorded.warns.some((line) => line.includes("async registered release boom")),
      true,
    );
  });

  it("异步释放成功也计入未释放，且不告警", async () => {
    const recorded = recordedLog();
    const failed = releaseGrants(
      [
        // type-escape: 异步释放是同步契约之外的误交形状，这里验它成功时也不产生噪音
        // oxlint-disable-next-line typescript/strict-void-return -- 正是要构造一个返回 thenable 的释放函数
        (): unknown => Promise.resolve(),
      ],
      recorded.log,
    );
    assert.equal(failed, 1);
    await Promise.resolve();
    assert.deepEqual(recorded.warns, []);
  });

  it("异步释放失败也告警，不产生未处理拒绝", async () => {
    const recorded = recordedLog();
    const failed = releaseGrants(
      [
        (): void => {
          // 同步成功，覆盖成功分支
        },
        // type-escape: 异步释放是同步契约之外的误交形状，这里专门验它被收干净
        // oxlint-disable-next-line typescript/strict-void-return -- 正是要构造一个返回 thenable 的释放函数
        (): unknown => Promise.reject(new Error("async release boom")),
      ],
      recorded.log,
    );
    assert.equal(failed, 1);
    await Promise.resolve();
    assert.equal(
      recorded.warns.some((line) => line.includes("async release boom")),
      true,
    );
  });

  it("抛错的登记计入失败数并告警", () => {
    const recorded = recordedLog();
    const failed = releaseGrants(
      [
        () => {
          /* empty: 这一条按设计就该成功，失败的是下一条 */
        },
        () => {
          throw new Error("denied");
        },
      ],
      recorded.log,
    );
    assert.equal(failed, 1);
    assert.equal(recorded.warns.length, 1);
    assert.match(recorded.warns[0] ?? "", /writable-root release failed/u);
  });
});

describe("根与会话的引用计数", () => {
  it("根计数降到 0 才删键，否则减一", () => {
    const counter = { activeGateRoots: new Map<string, number>([["/repo", 2]]) };
    releaseGateRoot(counter, "/repo");
    assert.equal(counter.activeGateRoots.get("/repo"), 1);
    releaseGateRoot(counter, "/repo");
    assert.equal(counter.activeGateRoots.has("/repo"), false);
  });

  it("从没登记过的根释放是幂等的", () => {
    const counter = { activeGateRoots: new Map<string, number>() };
    releaseGateRoot(counter, "/never");
    assert.equal(counter.activeGateRoots.size, 0);
  });

  it("从没登记过的会话释放是幂等的", () => {
    const counter = { activeGateSessions: new Map<string, number>() };
    releaseGateSession(counter, "s-never");
    assert.equal(counter.activeGateSessions.size, 0);
  });

  it("会话计数减到 0 才删键", () => {
    const counter = { activeGateSessions: new Map<string, number>([["s-1", 2]]) };
    releaseGateSession(counter, "s-1");
    assert.equal(counter.activeGateSessions.get("s-1"), 1);
    releaseGateSession(counter, "s-1");
    assert.equal(counter.activeGateSessions.has("s-1"), false);
  });
});
