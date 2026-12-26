// test/gate/gates.test.ts —— 单条门禁的三态折算：引号规则、依赖预检、工具可用性、判序、诊断换算。

import { afterAll, beforeAll, describe, it } from "vitest";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ShellExecution,
  ShellExecRequest,
  ShellExecSpec,
  ShellRunResult,
} from "@deepseek-ai/dsh-shell";
import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";

import {
  classifyRun,
  dependencyPrecheckOutcome,
  diagnosticsFor,
  gateCommandText,
  gateToolUnavailable,
  repoRelativeDiagnostics,
  runGate,
  shellArg,
} from "../../lib/gate/gates.ts";
import type { GateLog, GateRunContext, GateShell } from "../../lib/gate/gates.ts";
import type { Gate, PnpmScriptName } from "../../lib/gate/engine.ts";
import type { RegistryCheckOptions } from "../../lib/gate/registry.ts";
import { GATE_MESSAGES } from "../../lib/gate/messages.ts";

const MESSAGES = GATE_MESSAGES.zh;
const ROOT = path.join(os.tmpdir(), "sentinel-gate-root");
// type-escape: 门禁夹具直接写脚本名，跳过 declaredProjectGate 的声明来源校验。
const CHECK_SCRIPT = "check" as PnpmScriptName;
const CHECK_GATE: Gate = { root: ROOT, command: ["pnpm", "check"] };
const TSC_GATE: Gate = { root: ROOT, command: ["tsc", "--noEmit"] };
const CARGO_AUDIT: Gate = { root: ROOT, command: ["cargo", "audit"] };
const COMPOSER_AUDIT: Gate = { root: ROOT, command: ["composer", "audit"] };
const AUDIT_LEVEL = "--audit-level=high" as const;
const NPM_AUDIT: Gate = { root: ROOT, command: ["npm", "audit", AUDIT_LEVEL, "--omit=dev"] };
const PNPM_AUDIT: Gate = { root: ROOT, command: ["pnpm", "audit", AUDIT_LEVEL, "--prod"] };
const PIP_AUDIT: Gate = { root: ROOT, command: ["pip-audit", "-r", "requirements.txt"] };
const BUNDLER_AUDIT: Gate = { root: ROOT, command: ["bundler-audit", "check", "--update"] };
const GOVULNCHECK: Gate = { root: ROOT, command: ["govulncheck", "./..."] };
const TS_CONFIG_ERROR =
  "src/a.ts(1,1): error TS6306: Referenced project must have setting composite: true";
const TS_REAL_ERROR =
  "src/a.ts(2,2): error TS2322: Type 'string' is not assignable to type 'number'";
const ONE_SECOND = 1000;
const CODE_FAILURE = "code-failure";
const WS_MODE = "workspace-write";
const HEAD_BYTES = "HEAD-BYTES";
const MISSING_SUBCOMMAND = "error: no such command: `audit`";
const UNDEFINED_COMMAND = 'Command "audit" is not defined.';
const TS_DIAGNOSTIC_LINE = "x.ts(1,1): error TS1: a";

/** 截断证据那一组用的落盘目录与文件：路径是纯计算，建与删都在钩子里做。 */
const EVIDENCE_DIR = path.join(os.tmpdir(), "sentinel-gate-evidence");
const EVIDENCE_SPILL = path.join(EVIDENCE_DIR, "stdout.log");
const EVIDENCE_HEAD_SPILL = path.join(EVIDENCE_DIR, "head-only.log");
const TAIL_ONLY = "TAIL-ONLY";
const RELATIVE_SPILL = "relative/stdout.log";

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

/** 一段流：默认未截断。 */
function stream(text: string): ShellRunResult["stdout"] {
  return { text, truncated: false };
}

function codeText(outcome: { kind: string; text?: string }): string {
  return outcome.kind === CODE_FAILURE && outcome.text !== undefined ? outcome.text : "";
}

function notRunText(outcome: { kind: string; text?: string }): string {
  return outcome.kind === "not-run" && outcome.text !== undefined ? outcome.text : "";
}

/** 只认 lockfile 的存在性替身：预检只问「根下有没有 pnpm-lock.yaml」。 */
const lockPresent = (target: string): boolean => target.endsWith("pnpm-lock.yaml");

/** 一具只带 result() 的假执行句柄。 */
function executionOf(run: () => ShellRunResult): ShellExecution {
  // type-escape: 官方 ShellExecution 还带整组进程句柄位（status / done / kill 等），门禁只 await result()。
  return { result: async () => run() } as unknown as ShellExecution;
}

/** 假执行器：resolve 把请求回显成 spec，execute 交给用例。 */
function gateShellOf(execute: GateShell["execute"]): GateShell {
  return {
    resolve: (request: ShellExecRequest): ShellExecSpec => ({
      command: request.command,
      workdir: request.workdir ?? ROOT,
      timeoutMs: request.timeoutMs ?? ONE_SECOND,
      onExpiry: "kill",
      stdoutMaxBytes: request.stdoutMaxBytes ?? 65_536,
      sandboxPolicy: request.sandboxPolicy,
    }),
    execute,
  };
}

/** 一次门禁执行的条件：只有日志接口要看。 */
function contextOf(log: GateLog, policy?: SandboxExecutionPolicy): GateRunContext {
  return {
    policy,
    signal: new AbortController().signal,
    stdoutMaxBytes: 65_536,
    log,
  };
}

describe("shellArg", () => {
  it("安全字符原样拼接", () => {
    assert.equal(shellArg("run"), "run");
    assert.equal(shellArg("check:all"), "check:all");
    assert.equal(shellArg("--noEmit"), "--noEmit");
    assert.equal(shellArg("build/compile_commands.json"), "build/compile_commands.json");
    assert.equal(shellArg("./..."), "./...");
  });

  it("pOSIX 用单引号，并把内部撇号折成闭引号加转义撇号", () => {
    assert.equal(shellArg("a b", "linux"), "'a b'");
    assert.equal(shellArg("it's", "linux"), String.raw`'it'\''s'`);
  });

  it("windows 用双引号，并把内部双引号双写", () => {
    assert.equal(shellArg("a b", "win32"), '"a b"');
    assert.equal(shellArg('say "hi"', "win32"), '"say ""hi"""');
  });

  it("整条命令按同一规则拼接", () => {
    assert.equal(gateCommandText(CHECK_GATE), "pnpm check");
    assert.equal(
      gateCommandText({ root: ROOT, command: ["pnpm", "run", CHECK_SCRIPT] }),
      "pnpm run check",
    );
  });
});

describe("dependencyPrecheckOutcome", () => {
  it("有 lockfile 却没有 node_modules 时 pnpm 门禁直接判没跑成", async () => {
    const log = loggerOf();
    const outcome = await dependencyPrecheckOutcome(MESSAGES, CHECK_GATE, log, {
      exists: lockPresent,
      readLockfile: () => [{ name: "zod", version: "3.25.76" }],
      checkRegistry: async () => ({ kind: "ok" }),
    });
    assert.equal(outcome?.kind, "not-run");
    assert.notEqual(outcome, undefined);
    assert.equal(notRunText(outcome), MESSAGES.depsNotInstalled);
    assert.equal(
      log.lines.some((line) => line.includes("pnpm gate skipped")),
      true,
    );
  });

  it("依赖在位时交回 undefined（继续执行）", async () => {
    const outcome = await dependencyPrecheckOutcome(MESSAGES, CHECK_GATE, loggerOf(), {
      exists: () => true,
    });
    assert.equal(outcome, undefined);
  });

  it("pnpm audit 只读 lockfile，免预检", async () => {
    const audit: Gate = { root: ROOT, command: ["pnpm", "audit", "--audit-level=high", "--prod"] };
    assert.equal(
      await dependencyPrecheckOutcome(MESSAGES, audit, loggerOf(), { exists: lockPresent }),
      undefined,
    );
  });

  it("非 pnpm 门禁不做这项预检", async () => {
    assert.equal(
      await dependencyPrecheckOutcome(MESSAGES, TSC_GATE, loggerOf(), { exists: lockPresent }),
      undefined,
    );
  });

  it("lockfile 直接依赖在 registry 缺失时判依赖不可解析", async () => {
    const outcome = await dependencyPrecheckOutcome(MESSAGES, CHECK_GATE, loggerOf(), {
      exists: lockPresent,
      readLockfile: () => [{ name: "missing-pkg", version: "1.0.0" }],
      checkRegistry: async () => ({
        kind: "missing",
        dependency: { name: "missing-pkg", version: "1.0.0" },
      }),
    });
    assert.equal(outcome?.kind, "not-run");
    assert.equal(notRunText(outcome).includes("missing-pkg@1.0.0"), true);
  });

  it("registry 不可达时判无法核对，而不是依赖缺失", async () => {
    const outcome = await dependencyPrecheckOutcome(MESSAGES, CHECK_GATE, loggerOf(), {
      exists: lockPresent,
      readLockfile: () => [{ name: "zod", version: "3.25.76" }],
      checkRegistry: async () => ({ kind: "unavailable", detail: "ECONNREFUSED" }),
    });
    assert.equal(outcome?.kind, "not-run");
    assert.equal(notRunText(outcome).includes("ECONNREFUSED"), true);
    assert.equal(notRunText(outcome).includes(MESSAGES.depsUnresolvable), false);
  });

  it("私有源 401/403 无法核对时退回依赖未安装", async () => {
    const log = loggerOf();
    const outcome = await dependencyPrecheckOutcome(MESSAGES, CHECK_GATE, log, {
      exists: lockPresent,
      readLockfile: () => [{ name: "@private/pkg", version: "1.0.0" }],
      checkRegistry: async () => ({ kind: "unchecked", detail: "@private/pkg: HTTP 401" }),
    });
    assert.equal(outcome?.kind, "not-run");
    assert.equal(notRunText(outcome), MESSAGES.depsNotInstalled);
    assert.equal(
      log.lines.some((line) => line.includes("could not verify every dependency")),
      true,
    );
  });

  it("根 importer 没有 registry 依赖时放行（不需要安装）", async () => {
    const outcome = await dependencyPrecheckOutcome(MESSAGES, CHECK_GATE, loggerOf(), {
      exists: lockPresent,
      readLockfile: () => [],
    });
    assert.equal(outcome, undefined);
  });

  it("预检被取消时交回 aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const outcome = await dependencyPrecheckOutcome(MESSAGES, CHECK_GATE, loggerOf(), {
      exists: lockPresent,
      signal: controller.signal,
    });
    assert.equal(outcome?.kind, "not-run");
    assert.equal(notRunText(outcome), MESSAGES.aborted);
  });

  it("registry 核对自身返回 aborted 时也交回 aborted", async () => {
    const outcome = await dependencyPrecheckOutcome(MESSAGES, CHECK_GATE, loggerOf(), {
      exists: lockPresent,
      readLockfile: () => [{ name: "zod", version: "3.25.76" }],
      checkRegistry: async () => ({ kind: "aborted" }),
    });
    assert.equal(outcome?.kind, "not-run");
    assert.equal(notRunText(outcome), MESSAGES.aborted);
  });

  it("registry 核对抛错时折成无法核对，不把预检打成 rejected Promise", async () => {
    const log = loggerOf();
    const outcome = await dependencyPrecheckOutcome(MESSAGES, CHECK_GATE, log, {
      exists: lockPresent,
      readLockfile: () => [{ name: "zod", version: "3.25.76" }],
      checkRegistry: async () => {
        throw new Error("registry client exploded");
      },
    });
    assert.equal(outcome?.kind, "not-run");
    assert.equal(notRunText(outcome).includes("registry client exploded"), true);
    assert.equal(
      log.lines.some((line) => line.includes("registry precheck failed")),
      true,
    );
  });

  it("读 lockfile 抛错时退回依赖未安装，不让异常穿出预检", async () => {
    const outcome = await dependencyPrecheckOutcome(MESSAGES, CHECK_GATE, loggerOf(), {
      exists: lockPresent,
      readLockfile: () => {
        throw new Error("EACCES");
      },
    });
    assert.equal(outcome?.kind, "not-run");
    assert.equal(notRunText(outcome), MESSAGES.depsNotInstalled);
  });

  it("registry 核对带上项目根，不预先钉死 registry", async () => {
    let seen: RegistryCheckOptions | undefined;
    const outcome = await dependencyPrecheckOutcome(MESSAGES, CHECK_GATE, loggerOf(), {
      exists: lockPresent,
      readLockfile: () => [{ name: "zod", version: "3.25.76" }],
      checkRegistry: async (_dependencies, options) => {
        seen = options;
        return { kind: "ok" };
      },
    });
    assert.equal(outcome?.kind, "not-run");
    assert.ok(seen !== undefined);
    assert.equal(seen.projectRoot, ROOT);
    assert.equal(seen.registry, undefined);
  });

  it("没有注入 checkRegistry 时走默认 registry 核对", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ versions: { "3.25.76": {} } });
    try {
      const outcome = await dependencyPrecheckOutcome(MESSAGES, CHECK_GATE, loggerOf(), {
        exists: lockPresent,
        readLockfile: () => [{ name: "zod", version: "3.25.76" }],
      });
      assert.equal(outcome?.kind, "not-run");
      assert.equal(notRunText(outcome), MESSAGES.depsNotInstalled);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("gateToolUnavailable", () => {
  it("126/127 且 stderr 有不可用措辞才算", () => {
    const missing = runResult({ exitCode: 127, stderr: stream("sh: oxlint: command not found") });
    const denied = runResult({ exitCode: 126, stderr: stream("permission denied") });
    const deniedCapitalized = runResult({ exitCode: 126, stderr: stream("Permission denied") });
    assert.equal(gateToolUnavailable(CHECK_GATE, missing), true);
    assert.equal(gateToolUnavailable(CHECK_GATE, denied), true);
    assert.equal(gateToolUnavailable(CHECK_GATE, deniedCapitalized), true);
  });

  it("退出码对但没措辞、或措辞对但退出码不对，都不算", () => {
    const noWording = runResult({ exitCode: 127, stderr: stream("something else") });
    const wrongExit = runResult({ exitCode: 1, stderr: stream("command not found") });
    assert.equal(gateToolUnavailable(CHECK_GATE, noWording), false);
    assert.equal(gateToolUnavailable(CHECK_GATE, wrongExit), false);
  });

  it("cargo audit 退 101 且打 no such command 算子命令没装", () => {
    const noSubcommand = runResult({ exitCode: 101, stderr: stream(MISSING_SUBCOMMAND) });
    const realFinding = runResult({ exitCode: 101, stderr: stream("found a vulnerability") });
    assert.equal(gateToolUnavailable(CARGO_AUDIT, noSubcommand), true);
    assert.equal(gateToolUnavailable(CARGO_AUDIT, realFinding), false);
  });

  it("composer audit 退 1 且打 is not defined 算子命令没装", () => {
    const undefinedCommand = runResult({ exitCode: 1, stderr: stream(UNDEFINED_COMMAND) });
    assert.equal(gateToolUnavailable(COMPOSER_AUDIT, undefinedCommand), true);
  });
});

describe("classifyRun", () => {
  it("沙箱 runner 起不来优先于一切：命令根本没跑", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 1,
        sandbox: { mode: WS_MODE, denied: true, runnerFailed: true },
        stderr: stream("runner exploded"),
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes("沙箱 runner 启动失败"), true);
    assert.equal(notRunText(outcome).includes("runner exploded"), true);
  });

  it("沙箱策略拒绝写入判没跑成，不是代码失败", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 1,
        sandbox: { mode: WS_MODE, denied: true },
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes("沙箱策略拒绝"), true);
  });

  it("runner 失败时不再追加策略拒绝那一行（两者互斥，前者优先）", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({
        sandbox: { mode: WS_MODE, denied: true, runnerFailed: true },
      }),
      loggerOf(),
    );
    assert.equal(notRunText(outcome).includes("沙箱策略拒绝"), false);
  });

  it("超时判没跑成，并写明秒数", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      12_345,
      runResult({ timedOut: true, exitCode: null }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes("12s"), true);
  });

  it("被调用方取消判没跑成", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({ aborted: true }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome), MESSAGES.aborted);
  });

  it("被信号杀死没有退出码时按没跑成记录，并保留信号", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({ exitCode: null, signal: "SIGKILL" }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).startsWith("exit=signal(SIGKILL)"), true);
  });

  it("信号名也缺失时写成 unknown", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({ exitCode: null, signal: null }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).startsWith("exit=signal(unknown)"), true);
  });

  it("127 且打 command not found 判工具未安装（不是代码错）", () => {
    const log = loggerOf();
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 127,
        stderr: stream("oxlint: command not found"),
      }),
      log,
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes(MESSAGES.toolMissing), true);
    assert.equal(
      log.lines.some((line) => line.includes("gate tool unavailable (exit 127)")),
      true,
    );
  });

  it("126 判不可执行", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 126,
        stderr: stream("not executable"),
      }),
      loggerOf(),
    );
    assert.equal(notRunText(outcome).includes(MESSAGES.toolNotExecutable), true);
  });

  it("大写 Permission denied 也认成不可执行", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 126,
        stderr: stream("bash: ./tool: Permission denied"),
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes(MESSAGES.toolNotExecutable), true);
  });

  it("cargo audit 缺子命令按没装处理，不写成不可执行", () => {
    const outcome = classifyRun(
      MESSAGES,
      CARGO_AUDIT,
      ONE_SECOND,
      runResult({ exitCode: 101, stderr: stream(MISSING_SUBCOMMAND) }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes(MESSAGES.toolMissing), true);
    assert.equal(notRunText(outcome).includes(MESSAGES.toolNotExecutable), false);
  });

  it("composer audit 缺子命令按没装处理，不写成不可执行", () => {
    const outcome = classifyRun(
      MESSAGES,
      COMPOSER_AUDIT,
      ONE_SECOND,
      runResult({ exitCode: 1, stderr: stream(UNDEFINED_COMMAND) }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes(MESSAGES.toolMissing), true);
    assert.equal(notRunText(outcome).includes(MESSAGES.toolNotExecutable), false);
  });

  it("npm audit 退 1 且报告漏洞时判代码失败", () => {
    const outcome = classifyRun(
      MESSAGES,
      NPM_AUDIT,
      ONE_SECOND,
      runResult({
        exitCode: 1,
        stdout: stream("found 1 vulnerability affecting 1 package"),
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, CODE_FAILURE);
    assert.equal(codeText(outcome).includes("npm audit"), true);
  });

  it("npm audit 退 1 但是 npm ERR! 网络失败时判没跑成", () => {
    const outcome = classifyRun(
      MESSAGES,
      NPM_AUDIT,
      ONE_SECOND,
      runResult({
        exitCode: 1,
        stderr: stream("npm ERR! code ENOTFOUND\nnpm ERR! network request failed"),
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes("npm audit"), true);
  });

  it("npm audit 退 1 且 npm error 报 E401 鉴权失败时判没跑成", () => {
    const outcome = classifyRun(
      MESSAGES,
      NPM_AUDIT,
      ONE_SECOND,
      runResult({
        exitCode: 1,
        stderr: stream(
          "npm error code E401\nnpm error 401 Unauthorized - GET https://registry.npmjs.org/foo",
        ),
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes("npm audit"), true);
  });

  it("npm audit 退 1 且输出 403 Forbidden 时判没跑成", () => {
    const outcome = classifyRun(
      MESSAGES,
      NPM_AUDIT,
      ONE_SECOND,
      runResult({
        exitCode: 1,
        stderr: stream("403 Forbidden - GET https://registry.npmjs.org/foo"),
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
  });

  it("pnpm audit 退 1 且报告 advisory 时判代码失败", () => {
    const outcome = classifyRun(
      MESSAGES,
      PNPM_AUDIT,
      ONE_SECOND,
      runResult({ exitCode: 1, stdout: stream("1 advisory found") }),
      loggerOf(),
    );
    assert.equal(outcome.kind, CODE_FAILURE);
  });

  it("pnpm audit 退 1 但是 registry 拉取失败时判没跑成", () => {
    const outcome = classifyRun(
      MESSAGES,
      PNPM_AUDIT,
      ONE_SECOND,
      runResult({ exitCode: 1, stderr: stream("ERR_PNPM_META_FETCH_FAIL GET https://registry") }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
  });

  it("cargo audit 退 1 判代码失败、退 2 判没跑成", () => {
    const finding = classifyRun(
      MESSAGES,
      CARGO_AUDIT,
      ONE_SECOND,
      runResult({ exitCode: 1, stdout: stream("1 vulnerability found") }),
      loggerOf(),
    );
    const error = classifyRun(
      MESSAGES,
      CARGO_AUDIT,
      ONE_SECOND,
      runResult({ exitCode: 2, stderr: stream("error: failed to load advisory database") }),
      loggerOf(),
    );
    assert.equal(finding.kind, CODE_FAILURE);
    assert.equal(error.kind, "not-run");
  });

  it("pip-audit 退 1 且报告漏洞时判代码失败，错误输出判没跑成", () => {
    const finding = classifyRun(
      MESSAGES,
      PIP_AUDIT,
      ONE_SECOND,
      runResult({ exitCode: 1, stdout: stream("Found 1 known vulnerability in 1 package") }),
      loggerOf(),
    );
    const failure = classifyRun(
      MESSAGES,
      PIP_AUDIT,
      ONE_SECOND,
      runResult({ exitCode: 1, stderr: stream("ERROR: Failed to fetch vulnerability database") }),
      loggerOf(),
    );
    assert.equal(finding.kind, CODE_FAILURE);
    assert.equal(failure.kind, "not-run");
  });

  it("bundler-audit 退 1 判代码失败，表外退出码判没跑成", () => {
    const finding = classifyRun(
      MESSAGES,
      BUNDLER_AUDIT,
      ONE_SECOND,
      runResult({ exitCode: 1, stdout: stream("Vulnerabilities found!") }),
      loggerOf(),
    );
    const unknown = classifyRun(
      MESSAGES,
      BUNDLER_AUDIT,
      ONE_SECOND,
      runResult({ exitCode: 2, stderr: stream("database unavailable") }),
      loggerOf(),
    );
    assert.equal(finding.kind, CODE_FAILURE);
    assert.equal(unknown.kind, "not-run");
  });

  it("composer audit 退 2/3 判代码失败、连接失败判没跑成", () => {
    const abandoned = classifyRun(
      MESSAGES,
      COMPOSER_AUDIT,
      ONE_SECOND,
      runResult({ exitCode: 2, stdout: stream("2 abandoned packages found") }),
      loggerOf(),
    );
    const both = classifyRun(
      MESSAGES,
      COMPOSER_AUDIT,
      ONE_SECOND,
      runResult({ exitCode: 3, stdout: stream("vulnerabilities and abandoned packages") }),
      loggerOf(),
    );
    const failure = classifyRun(
      MESSAGES,
      COMPOSER_AUDIT,
      ONE_SECOND,
      runResult({ exitCode: 1, stderr: stream("Could not connect to the database") }),
      loggerOf(),
    );
    assert.equal(abandoned.kind, CODE_FAILURE);
    assert.equal(both.kind, CODE_FAILURE);
    assert.equal(failure.kind, "not-run");
  });

  it("govulncheck 退 3 判代码失败、退 1 判没跑成", () => {
    const finding = classifyRun(
      MESSAGES,
      GOVULNCHECK,
      ONE_SECOND,
      runResult({ exitCode: 3, stdout: stream("Vulnerability #1: GO-2021-0113") }),
      loggerOf(),
    );
    const failure = classifyRun(
      MESSAGES,
      GOVULNCHECK,
      ONE_SECOND,
      runResult({ exitCode: 1, stderr: stream("failed to load module") }),
      loggerOf(),
    );
    assert.equal(finding.kind, CODE_FAILURE);
    assert.equal(failure.kind, "not-run");
  });

  it("审计退出码表外时判没跑成，并保留工具与退出码", () => {
    const outcome = classifyRun(
      MESSAGES,
      NPM_AUDIT,
      ONE_SECOND,
      runResult({ exitCode: 7, stderr: stream("something unexpected") }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes("7"), true);
    assert.equal(notRunText(outcome).includes("npm audit"), true);
  });

  it("tsc 命中 TS2688 等类型环境错误判没跑成", () => {
    const log = loggerOf();
    const outcome = classifyRun(
      MESSAGES,
      TSC_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 2,
        stdout: stream("src/a.ts(1,1): error TS2688: Cannot find type definition file"),
      }),
      log,
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes(MESSAGES.typeEnvironmentUnready), true);
    assert.equal(
      log.lines.some((line) => line.includes("tsc type environment not ready")),
      true,
    );
  });

  it("类型环境错误落在 stderr 时，判定依据也进证据", () => {
    const outcome = classifyRun(
      MESSAGES,
      TSC_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 2,
        stderr: stream("error TS2688: Cannot find type definition file for 'node'"),
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes("TS2688"), true);
    assert.equal(notRunText(outcome).includes("stderr:"), true);
  });

  it("ts 配置错误与可定位真实类型错误同现时按代码失败处理", () => {
    const log = loggerOf();
    const outcome = classifyRun(
      MESSAGES,
      TSC_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 2,
        stdout: stream(`${TS_CONFIG_ERROR}\n${TS_REAL_ERROR}`),
      }),
      log,
    );
    assert.equal(outcome.kind, CODE_FAILURE);
    assert.equal(
      codeText(outcome).includes(MESSAGES.typeEnvironmentMixed.replace("{codes}", "TS2322")),
      true,
    );
    assert.equal(
      log.lines.some((line) => line.includes("locatable type errors (TS2322)")),
      true,
    );
  });

  it("配置错误与不可定位的裸错误码同现时仍判没跑成", () => {
    const outcome = classifyRun(
      MESSAGES,
      TSC_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 2,
        stdout: stream(
          `${TS_CONFIG_ERROR}\nerror TS2322: Type 'string' is not assignable to type 'number'`,
        ),
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes(MESSAGES.typeEnvironmentUnready), true);
  });

  it("配置错误与可定位 warning 同现时仍判没跑成", () => {
    const outcome = classifyRun(
      MESSAGES,
      TSC_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 2,
        stdout: stream(
          `${TS_CONFIG_ERROR}\nsrc/a.ts(2,2): warning TS2322: Type 'string' is not assignable to type 'number'`,
        ),
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
  });

  it("同一串错误码出现在非 tsc 命令里时仍按代码失败", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 2,
        stdout: stream("TS2688"),
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, CODE_FAILURE);
  });

  it("tsc 只有普通类型错误、没有配置错误时走普通代码失败", () => {
    const outcome = classifyRun(
      MESSAGES,
      TSC_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 2,
        stdout: stream(TS_REAL_ERROR),
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, CODE_FAILURE);
    assert.equal(notRunText(outcome).includes(MESSAGES.typeEnvironmentUnready), false);
  });

  it("tsc 退出 0 时不走类型环境那条（只认非零退出）", () => {
    const outcome = classifyRun(
      MESSAGES,
      TSC_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 0,
        stdout: stream("TS2688"),
      }),
      loggerOf(),
    );
    assert.deepEqual(outcome, { kind: "pass" });
  });

  it("exit 0 即通过", () => {
    assert.deepEqual(classifyRun(MESSAGES, CHECK_GATE, ONE_SECOND, runResult(), loggerOf()), {
      kind: "pass",
    });
  });

  it("部分生效的沙箱里 exit 0 仍算通过，但要留一条告警", () => {
    const log = loggerOf();
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({
        sandbox: { mode: WS_MODE, denied: false, enforcement: "partial" },
      }),
      log,
    );
    assert.deepEqual(outcome, { kind: "pass" });
    assert.equal(
      log.lines.some((line) => line.includes("PARTIAL sandbox enforcement")),
      true,
    );
  });

  it("非零退出判代码失败，两段输出都进证据", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 2,
        stdout: stream("standard out"),
        stderr: stream("standard err"),
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, CODE_FAILURE);
    const text = codeText(outcome);
    assert.equal(text.startsWith("exit=2\n"), true);
    assert.equal(text.includes("stdout:\nstandard out"), true);
    assert.equal(text.includes("stderr:\nstandard err"), true);
  });

  it("stdout 没有末尾换行时，stderr 标签另起一行", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 2,
        stdout: stream("no trailing newline"),
        stderr: stream("standard err"),
      }),
      loggerOf(),
    );
    const text = codeText(outcome);
    assert.equal(text.includes("no trailing newline\nstderr:"), true);
    assert.equal(text.includes("no trailing newlinestderr:"), false);
  });

  it("空输出不拼出空的 stdout 段", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({ exitCode: 1 }),
      loggerOf(),
    );
    assert.equal(codeText(outcome), "exit=1");
  });
});

describe("截断证据", () => {
  beforeAll(() => {
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    writeFileSync(EVIDENCE_SPILL, `${HEAD_BYTES}\ntail...`, "utf8");
    writeFileSync(
      EVIDENCE_HEAD_SPILL,
      "error TS2688: Cannot find type definition file\nnpm ERR! code ENOTFOUND\n",
      "utf8",
    );
  });

  afterAll(() => {
    rmSync(EVIDENCE_DIR, { recursive: true, force: true });
  });

  it("截断且有可读落盘文件时拼上头部摘录", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 1,
        stdout: { text: TAIL_ONLY, truncated: true, spillPath: EVIDENCE_SPILL },
      }),
      loggerOf(),
    );
    const text = codeText(outcome);
    assert.equal(text.includes(HEAD_BYTES), true);
    assert.equal(text.includes(TAIL_ONLY), true);
    assert.equal(text.includes("证据截断"), true);
  });

  it("截断但没有落盘文件时写明「无落盘文件」，不编造头部", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 1,
        stdout: { text: TAIL_ONLY, truncated: true },
      }),
      loggerOf(),
    );
    const text = codeText(outcome);
    assert.equal(text.includes(MESSAGES.noSpillFile), true);
    assert.equal(text.includes(HEAD_BYTES), false);
  });

  it("相对路径的落盘文件不去猜着读（只保留内存里的尾部）", () => {
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 1,
        stdout: { text: TAIL_ONLY, truncated: true, spillPath: RELATIVE_SPILL },
      }),
      loggerOf(),
    );
    const text = codeText(outcome);
    assert.equal(text.includes(RELATIVE_SPILL), true);
    assert.equal(text.includes(HEAD_BYTES), false);
  });

  it("绝对落盘路径读不出来时不留头部摘录", () => {
    const missing = path.join(os.tmpdir(), "sentinel-gate-missing", "stdout.log");
    const outcome = classifyRun(
      MESSAGES,
      CHECK_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 1,
        stdout: { text: TAIL_ONLY, truncated: true, spillPath: missing },
      }),
      loggerOf(),
    );
    const text = codeText(outcome);
    assert.equal(text.includes(missing), true);
    assert.equal(text.includes(TAIL_ONLY), true);
    assert.equal(text.includes(HEAD_BYTES), false);
  });

  it("截断但头部读不到时，判定只退回内存里的尾部", () => {
    const result = runResult({
      exitCode: 127,
      stderr: { text: TAIL_ONLY, truncated: true, spillPath: RELATIVE_SPILL },
    });
    assert.equal(gateToolUnavailable(CHECK_GATE, result), false);
  });

  it("工具不可用的措辞只在 spill 头部时也能认出来", () => {
    const result = runResult({
      exitCode: 127,
      stderr: { text: TAIL_ONLY, truncated: true, spillPath: EVIDENCE_HEAD_SPILL },
    });
    // EVIDENCE_HEAD_SPILL 的头部是 TS2688，不是 command not found；另写一个只含工具措辞的文件。
    const toolSpill = path.join(EVIDENCE_DIR, "tool-head.log");
    writeFileSync(toolSpill, "sh: oxlint: command not found\n", "utf8");
    const toolResult: ShellRunResult = {
      ...result,
      stderr: { text: TAIL_ONLY, truncated: true, spillPath: toolSpill },
    };
    assert.equal(gateToolUnavailable(CHECK_GATE, toolResult), true);
  });

  it("类型环境错误只在 spill 头部时也能判没跑成", () => {
    const outcome = classifyRun(
      MESSAGES,
      TSC_GATE,
      ONE_SECOND,
      runResult({
        exitCode: 2,
        stdout: { text: TAIL_ONLY, truncated: true, spillPath: EVIDENCE_HEAD_SPILL },
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes(MESSAGES.typeEnvironmentUnready), true);
  });

  it("audit 的网络失败只在 spill 头部时也判没跑成", () => {
    const outcome = classifyRun(
      MESSAGES,
      NPM_AUDIT,
      ONE_SECOND,
      runResult({
        exitCode: 1,
        stderr: { text: TAIL_ONLY, truncated: true, spillPath: EVIDENCE_HEAD_SPILL },
      }),
      loggerOf(),
    );
    assert.equal(outcome.kind, "not-run");
  });
});

describe("repoRelativeDiagnostics", () => {
  it("门禁根在仓库子包时换成仓库根相对路径，并用正斜杠", () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "sentinel-gate-repo-"));
    mkdirSync(path.join(repo, ".git"), { recursive: true });
    const pkg = path.join(repo, "packages", "a");
    mkdirSync(path.join(pkg, "src"), { recursive: true });
    const found = repoRelativeDiagnostics(
      pkg,
      ["tsc", "--noEmit"],
      "src/x.ts(12,5): error TS2322: bad",
      200,
    );
    assert.deepEqual(found, [{ path: "packages/a/src/x.ts", line: 12, message: "bad" }]);
  });

  it("仓外路径换算不出时保留原样，不编一个错路径", () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "sentinel-gate-repo2-"));
    mkdirSync(path.join(repo, ".git"), { recursive: true });
    const root = path.join(repo, "pkg");
    mkdirSync(root, { recursive: true });
    const outside = path.join(os.tmpdir(), "sentinel-outside", "y.ts");
    const found = repoRelativeDiagnostics(
      root,
      ["tsc", "--noEmit"],
      `${outside}(3,1): error TS1005: oops`,
      200,
    );
    assert.deepEqual(found, [{ path: outside, line: 3, message: "oops" }]);
  });

  it("未登记的命令不产出诊断", () => {
    assert.deepEqual(repoRelativeDiagnostics(ROOT, ["unknown-tool"], TS_DIAGNOSTIC_LINE, 200), []);
  });

  it("mvnw.cmd、cmd.exe /c 与 ./mvnw 共用同一份 Java 解析器", () => {
    assert.deepEqual(diagnosticsFor(["mvnw.cmd", "-q", "test"], "src/A.java:3: error: bad"), [
      { path: "src/A.java", line: 3, message: "bad" },
    ]);
    assert.deepEqual(
      diagnosticsFor(["cmd.exe", "/c", "mvnw.cmd", "-q", "test"], "src/A.java:4: error: bad"),
      [{ path: "src/A.java", line: 4, message: "bad" }],
    );
  });

  it("cmd.exe 包装里没有已登记命令时不产出诊断", () => {
    assert.deepEqual(
      diagnosticsFor(["cmd.exe", "/c", "unknown-tool"], "src/A.java:5: error: bad"),
      [],
    );
  });
});

describe("runGate", () => {
  it("依赖预检不过时直接返回，不调用执行器", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sentinel-gate-precheck-"));
    writeFileSync(path.join(dir, "pnpm-lock.yaml"), "");
    let runs = 0;
    const shell = gateShellOf(async () => {
      runs += 1;
      return executionOf(() => runResult());
    });
    const outcome = await runGate(
      MESSAGES,
      shell,
      { root: dir, command: ["pnpm", "check"] },
      ONE_SECOND,
      contextOf(loggerOf()),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome), MESSAGES.depsNotInstalled);
    assert.equal(runs, 0);
  });

  it("预检自身抛错时折成没跑成，不让 runGate reject", async () => {
    let runs = 0;
    const shell = gateShellOf(async () => {
      runs += 1;
      return executionOf(() => runResult());
    });
    const outcome = await runGate(
      MESSAGES,
      shell,
      // type-escape: 预检的 path.join 在坏根上抛 TypeError，模拟宿主传来坏 Gate
      { root: 7 as unknown as string, command: ["pnpm", "check"] },
      ONE_SECOND,
      contextOf(loggerOf()),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes("门禁未能启动"), true);
    assert.equal(runs, 0);
  });

  it("命令文本渲染失败时不再二次调用渲染器", async () => {
    const log = loggerOf();
    const outcome = await runGate(
      MESSAGES,
      gateShellOf(async () => executionOf(() => runResult())),
      // type-escape: 命令段不是数组，gateCommandText 的 map 会抛错
      { root: ROOT, command: 7 as unknown as Gate["command"] },
      ONE_SECOND,
      contextOf(log),
    );
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes("门禁未能启动"), true);
    assert.equal(
      log.lines.some((line) => line.includes("<unrendered command>")),
      true,
    );
  });

  it("命令已启动但 result() 拒绝时，归因为未取得可靠结果", async () => {
    const shell = gateShellOf(async () => {
      // type-escape: 只实现 result()，专门验证结果收集失败阶段
      const broken = {
        result: async (): Promise<ShellRunResult> => {
          throw new Error("result exploded");
        },
      } as unknown as ShellExecution;
      return broken;
    });
    const log = loggerOf();
    const outcome = await runGate(MESSAGES, shell, TSC_GATE, ONE_SECOND, contextOf(log));
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes("未能取得可靠结果"), true);
    assert.equal(notRunText(outcome).includes("门禁未能启动"), false);
    assert.equal(
      log.lines.some((line) => line.includes("[sentinel] gate result unavailable")),
      true,
    );
  });

  it("入口信号已取消时直接返回 aborted，不碰预检与执行器", async () => {
    const controller = new AbortController();
    controller.abort();
    let runs = 0;
    const shell = gateShellOf(async () => {
      runs += 1;
      return executionOf(() => runResult());
    });
    const outcome = await runGate(MESSAGES, shell, TSC_GATE, ONE_SECOND, {
      ...contextOf(loggerOf()),
      signal: controller.signal,
    });
    assert.deepEqual(outcome, { kind: "not-run", text: MESSAGES.aborted });
    assert.equal(runs, 0);
  });

  it("执行期间取消时即使 execute 抛错也归因为 aborted", async () => {
    const controller = new AbortController();
    const shell = gateShellOf(async () => {
      controller.abort();
      throw new Error("spawn interrupted");
    });
    const outcome = await runGate(MESSAGES, shell, TSC_GATE, ONE_SECOND, {
      ...contextOf(loggerOf()),
      signal: controller.signal,
    });
    assert.deepEqual(outcome, { kind: "not-run", text: MESSAGES.aborted });
  });

  it("沙箱不可用的错误码折成专属说明", async () => {
    const failure = new Error("no sandbox runner");
    Object.defineProperty(failure, "code", { value: "SANDBOX_UNAVAILABLE" });
    const log = loggerOf();
    const shell = gateShellOf(async () => {
      throw failure;
    });
    const outcome = await runGate(MESSAGES, shell, TSC_GATE, ONE_SECOND, contextOf(log));
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes("no sandbox runner"), true);
    assert.equal(
      log.lines.some((line) => line.includes("[sentinel] gate did not run")),
      true,
    );
  });

  it("沙箱不可用的错误类名同样折成专属说明", async () => {
    const failure = new Error("runner missing");
    failure.name = "SandboxUnavailableError";
    const shell = gateShellOf(async () => {
      throw failure;
    });
    const outcome = await runGate(MESSAGES, shell, TSC_GATE, ONE_SECOND, contextOf(loggerOf()));
    assert.equal(notRunText(outcome).includes("runner missing"), true);
  });

  it("其余抛错按没跑成处理并保留原因", async () => {
    const shell = gateShellOf(async () => {
      throw new Error("spawn failed");
    });
    const outcome = await runGate(MESSAGES, shell, TSC_GATE, ONE_SECOND, contextOf(loggerOf()));
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes("门禁未能启动"), true);
    assert.equal(notRunText(outcome).includes("spawn failed"), true);
  });

  it("错误对象没有可读 message 时退回整串", async () => {
    const odd = new Error("placeholder");
    Object.defineProperty(odd, "message", { value: 7 });
    const shell = gateShellOf(async () => {
      throw odd;
    });
    const outcome = await runGate(MESSAGES, shell, TSC_GATE, ONE_SECOND, contextOf(loggerOf()));
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes("Error"), true);
  });

  it("错误对象连字符串化都抛错时仍有可读归因", async () => {
    const odd = {
      toString: () => {
        throw new Error("cannot stringify");
      },
    };
    const shell = gateShellOf(async () => {
      // oxlint-disable-next-line typescript/only-throw-error -- 故意抛非 Error，验证字符串化失败分支
      throw odd;
    });
    const outcome = await runGate(MESSAGES, shell, TSC_GATE, ONE_SECOND, contextOf(loggerOf()));
    assert.equal(outcome.kind, "not-run");
    assert.equal(notRunText(outcome).includes("unprintable error"), true);
  });

  it("通过时把会话沙箱策略原样交给执行器", async () => {
    const policy: SandboxExecutionPolicy = { mode: WS_MODE, workspaceRoot: ROOT };
    const shell = gateShellOf(async (spec) => {
      assert.equal(spec.sandboxPolicy?.mode, WS_MODE);
      return executionOf(() => runResult());
    });
    const outcome = await runGate(
      MESSAGES,
      shell,
      TSC_GATE,
      ONE_SECOND,
      contextOf(loggerOf(), policy),
    );
    assert.equal(outcome.kind, "pass");
  });
});

describe("各语言诊断解析", () => {
  it("go 认两段与三段行号", () => {
    assert.deepEqual(diagnosticsFor(["go", "vet"], "main.go:12:3: undefined: x"), [
      { path: "main.go", line: 12, message: "undefined: x" },
    ]);
    assert.deepEqual(diagnosticsFor(["go", "vet"], "main.go:12: undefined: x"), [
      { path: "main.go", line: 12, message: "undefined: x" },
    ]);
  });

  it("ruff 的文案必须带规则号", () => {
    assert.deepEqual(diagnosticsFor(["ruff", "check"], "a.py:4:1: E501 Line too long"), [
      { path: "a.py", line: 4, message: "E501 Line too long" },
    ]);
  });

  it("rubocop 的文案必须带严重度字母", () => {
    assert.deepEqual(diagnosticsFor(["rubocop"], "lib/a.rb:7:2: C: Style/Foo: bad"), [
      { path: "lib/a.rb", line: 7, message: "Style/Foo: bad" },
    ]);
  });

  it("dotnet 与 cpp 家族各自一条正则", () => {
    assert.deepEqual(
      diagnosticsFor(["dotnet", "build"], "src/A.cs(9,3): error CS0103: name missing"),
      [{ path: "src/A.cs", line: 9, message: "name missing" }],
    );
    const cpp = "src/a.cpp:3:1: error: boom";
    const expected = [{ path: "src/a.cpp", line: 3, message: "boom" }];
    assert.deepEqual(diagnosticsFor(["cmake", "--build", "out"], cpp), expected);
    assert.deepEqual(diagnosticsFor(["ctest", "--output-on-failure"], cpp), expected);
    assert.deepEqual(diagnosticsFor(["make", "-j2"], cpp), expected);
  });

  it("cargo 把消息行与位置行配对，汇总行与空行都清空消息", () => {
    const text = [
      "error[E0425]: cannot find value",
      " --> src/main.rs:3:5",
      "",
      "error: could not compile `demo` due to previous error",
      " --> src/lib.rs:9:1",
      "error: second",
      " --> src/other.rs:2:2",
    ].join("\n");
    assert.deepEqual(diagnosticsFor(["cargo", "build"], text), [
      { path: "src/main.rs", line: 3, message: "cannot find value" },
      { path: "src/other.rs", line: 2, message: "second" },
    ]);
  });

  it("cargo 的条数上限与消息长度上限各自生效", () => {
    const long = `error: ${"x".repeat(300)}\n --> a.rs:1:1\nerror: b\n --> b.rs:2:2`;
    assert.deepEqual(diagnosticsFor(["cargo", "build"], long, { messageMax: 10 }), [
      { path: "a.rs", line: 1, message: "xxxxxxxxxx" },
      { path: "b.rs", line: 2, message: "b" },
    ]);
    assert.deepEqual(diagnosticsFor(["cargo", "build"], long, { messageMax: 200 }), [
      { path: "a.rs", line: 1, message: "x".repeat(200) },
      { path: "b.rs", line: 2, message: "b" },
    ]);
    assert.deepEqual(diagnosticsFor(["cargo", "build"], long, { limit: 1 }), [
      { path: "a.rs", line: 1, message: "x".repeat(200) },
    ]);
  });

  it("java 达到条数上限后不再往下扫", () => {
    const text = ["[ERROR] /tmp/App.java:[1,1] first", "[ERROR] /tmp/App.java:[2,2] second"].join(
      "\n",
    );
    assert.deepEqual(diagnosticsFor(["mvn", "-q"], text, { limit: 1 }), [
      { path: "/tmp/App.java", line: 1, message: "first" },
    ]);
  });

  it("命令为空时按无解析器处理", () => {
    assert.deepEqual(diagnosticsFor([], "[ERROR] /tmp/App.java:[1,1] first"), []);
  });

  it("原型链上的名字不会被当成解析器", () => {
    assert.deepEqual(diagnosticsFor(["toString"], TS_DIAGNOSTIC_LINE), []);
    assert.deepEqual(diagnosticsFor(["constructor"], TS_DIAGNOSTIC_LINE), []);
  });

  it("phpunit 认常见的 PHP Warning 形状", () => {
    assert.deepEqual(
      diagnosticsFor(["phpunit"], "PHP Warning: undefined array key in /tmp/warn.php on line 3"),
      [{ path: "/tmp/warn.php", line: 3, message: "undefined array key" }],
    );
  });

  it("phpunit 按原始行序保留混合格式，limit 不漏更早的根因", () => {
    const mixed = [
      "PHP Fatal error: second in /tmp/b.php:9",
      "PHP Warning: first in /tmp/a.php on line 3",
    ].join("\n");
    assert.deepEqual(diagnosticsFor(["phpunit"], mixed, { limit: 1 }), [
      { path: "/tmp/b.php", line: 9, message: "second" },
    ]);
  });

  it("phpunit 两形都认，on-line 占满上限时不再看 at-line", () => {
    const both = [
      "PHP Parse error: syntax error in /tmp/a.php on line 3",
      "PHP Fatal error: boom in /tmp/b.php:9",
    ].join("\n");
    assert.deepEqual(diagnosticsFor(["phpunit"], both), [
      { path: "/tmp/a.php", line: 3, message: "syntax error" },
      { path: "/tmp/b.php", line: 9, message: "boom" },
    ]);
    assert.deepEqual(diagnosticsFor(["phpunit"], both, { limit: 1 }), [
      { path: "/tmp/a.php", line: 3, message: "syntax error" },
    ]);
  });
});
