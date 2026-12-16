// test/gate/spill.test.ts —— 门禁 spill 转存：$DSH_HOME 落点、私有权限、失败回落与清理。

import { afterEach, beforeEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ShellExecution,
  ShellExecRequest,
  ShellExecSpec,
  ShellRunResult,
} from "@deepseek-ai/dsh-shell";

import { runGate } from "../../lib/gate/gates.ts";
import type { GateLog, GateShell } from "../../lib/gate/gates.ts";
import { GATE_MESSAGES } from "../../lib/gate/messages.ts";
import {
  gateSpillDir,
  retainGateSpills,
  SPILL_MAX_FILES,
  SPILL_RETENTION_MS,
} from "../../lib/gate/spill.ts";

const MESSAGES = GATE_MESSAGES.zh;
const ROOT = path.join(os.tmpdir(), "sentinel-spill-root");
const RETAIN_FAILED = "gate spill retain failed";
const FIXTURE_OUTPUT = "fixture output";
const PRUNE_FAILED = "gate spill prune failed";
const SOURCE_NAME = "stdout.log";

function loggerOf(): GateLog & { readonly warnings: string[] } {
  const warnings: string[] = [];
  const lines: string[] = [];
  return {
    warnings,
    info: (message) => {
      lines.push(message);
    },
    warn: (message) => {
      warnings.push(message);
    },
    error: (message) => {
      lines.push(message);
    },
  };
}

function resultOf(spillPath: string): ShellRunResult {
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 1000,
    stdout: { text: "TAIL", truncated: true, spillPath },
    stderr: { text: "", truncated: false },
  };
}

function shellOf(result: ShellRunResult): GateShell {
  // type-escape: 官方 ShellExecution 的其余字段本文件没有判定用途，替身只交被读到的 result。
  const execution = { result: async () => result } as unknown as ShellExecution;
  return {
    resolve: (request: ShellExecRequest): ShellExecSpec => ({
      command: request.command,
      workdir: request.workdir ?? ROOT,
      timeoutMs: request.timeoutMs ?? 1000,
      onExpiry: "kill",
      stdoutMaxBytes: request.stdoutMaxBytes ?? 65_536,
      sandboxPolicy: request.sandboxPolicy,
    }),
    execute: async () => execution,
  };
}

function permissionString(file: string): string {
  return (statSync(file).mode % 0o1000).toString(8);
}

describe("retainGateSpills", () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), "sentinel-spill-src-"));
    rmSync(gateSpillDir(), { recursive: true, force: true });
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(gateSpillDir(), { recursive: true, force: true });
  });

  it("把绝对路径的 spill 复制到 $DSH_HOME 的 cache/sentinel/gate-spills，权限 0600", async () => {
    const source = path.join(scratch, SOURCE_NAME);
    writeFileSync(source, FIXTURE_OUTPUT, "utf8");
    const result = resultOf(source);
    const copied = await retainGateSpills(result, loggerOf());
    const target = copied.stdout.spillPath;
    assert.ok(target !== undefined);
    assert.equal(path.dirname(target), gateSpillDir());
    assert.equal(readFileSync(target, "utf8"), FIXTURE_OUTPUT);
    assert.notEqual(target, source);
    if (process.platform !== "win32") {
      assert.equal(permissionString(target), "600");
      assert.equal(permissionString(gateSpillDir()), "700");
    }
    // 入参不被修改。
    assert.equal(result.stdout.spillPath, source);
  });

  it("相对路径与未截断的流保持原样", async () => {
    const result = resultOf("relative/stdout.log");
    const copied = await retainGateSpills(result, loggerOf());
    assert.equal(copied, result);
    assert.equal(existsSync(gateSpillDir()), false);
  });

  it("源文件不存在时告警并保留原路径，不抛出", async () => {
    const missing = path.join(scratch, "gone.log");
    const log = loggerOf();
    const copied = await retainGateSpills(resultOf(missing), log);
    assert.equal(copied.stdout.spillPath, missing);
    assert.equal(
      log.warnings.some((line) => line.includes(RETAIN_FAILED)),
      true,
    );
  });

  it("清理时遇到坏条目只告警，已转存的文件仍照常交出", async () => {
    const dir = gateSpillDir();
    mkdirSync(dir, { recursive: true });
    await symlink(path.join(scratch, "does-not-exist"), path.join(dir, "dangling.log"));
    mkdirSync(path.join(dir, "nested"), { recursive: true });
    const source = path.join(scratch, SOURCE_NAME);
    writeFileSync(source, "kept");
    const log = loggerOf();
    const copied = await retainGateSpills(resultOf(source), log);
    assert.ok(copied.stdout.spillPath !== undefined);
    assert.equal(readFileSync(copied.stdout.spillPath, "utf8"), "kept");
    assert.equal(
      log.warnings.some((line) => line.includes(PRUNE_FAILED)),
      true,
    );
  });

  it("清理超过保留窗口和份数上限的旧转存文件", async () => {
    const dir = gateSpillDir();
    mkdirSync(path.join(dir, "nested"), { recursive: true });
    const now = Date.now();
    const old = path.join(dir, "old.log");
    writeFileSync(old, "old");
    const oldMs = now - SPILL_RETENTION_MS - 1000;
    utimesSync(old, oldMs / 1000, oldMs / 1000);
    const kept: string[] = [];
    for (let index = 0; index < SPILL_MAX_FILES + 2; index += 1) {
      const file = path.join(dir, `keep-${String(index)}.log`);
      writeFileSync(file, "keep");
      kept.push(file);
    }
    const source = path.join(scratch, SOURCE_NAME);
    writeFileSync(source, "new");
    await retainGateSpills(resultOf(source), loggerOf());
    assert.equal(existsSync(old), false);
    const remaining = kept.filter((file) => existsSync(file));
    assert.equal(remaining.length, SPILL_MAX_FILES - 1);
  });
});

describe("runGate spill 转存", () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), "sentinel-spill-runsrc-"));
    rmSync(gateSpillDir(), { recursive: true, force: true });
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(gateSpillDir(), { recursive: true, force: true });
  });

  it("证据行展示 $DSH_HOME 下的转存路径", async () => {
    const source = path.join(scratch, SOURCE_NAME);
    writeFileSync(source, "HEAD-BYTES\nboom\n", "utf8");
    const outcome = await runGate(
      MESSAGES,
      shellOf(resultOf(source)),
      { root: ROOT, command: ["tsc", "--noEmit"] },
      1000,
      {
        policy: undefined,
        signal: new AbortController().signal,
        stdoutMaxBytes: 65_536,
        log: loggerOf(),
      },
    );
    assert.equal(outcome.kind, "code-failure");
    const { text } = outcome;
    assert.equal(text.includes(gateSpillDir()), true);
    assert.equal(text.includes(source), false);
  });
});
