// test/read-gate.test.ts —— 原生/MCP 读取面的密钥读取闸（lib/read-gate.ts + lib/edit-targets.ts
// 的读目标提取）。判据是"同一张 secretRead 四档表"：完全权限放行、可询问档 ask、问不了的
// 档降级为拒；写载荷的 read 不属于读取面，交给写类密钥闸。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

import { MESSAGES } from "../../lib/guard/messages.ts";
import type { PolicyFacts } from "../../lib/guard/mode-policy.ts";
import {
  carriesWritePayload,
  isReadOnlyToolCall,
  readToolTargetsOf,
} from "../../lib/guard/edit-targets.ts";
import { readSecretDecisionOf } from "../../lib/guard/read-gate.ts";
import { targetAskRequestOf } from "../../lib/guard/confirm.ts";

const HOME = os.homedir();
const SECRET = path.join(HOME, ".ssh", "id_rsa");
const NORMAL = path.join(os.tmpdir(), "src", "main.ts");
const WORKSPACE: PolicyFacts["mode"] = "workspace-write";

const facts = (mode: PolicyFacts["mode"], askable = true, autoReview = false): PolicyFacts => ({
  mode,
  askable,
  autoReview,
  sandboxCovers: false,
});

describe("readToolTargetsOf：只认读取面的目标，不受只读动作抑制", () => {
  it("原生 read / read_image 的 file_path", () => {
    assert.deepEqual(readToolTargetsOf("read", { file_path: SECRET }), [SECRET]);
    assert.deepEqual(readToolTargetsOf("read_image", { file_path: SECRET }), [SECRET]);
  });

  it("str_replace_editor 的 view 与 MCP 读工具", () => {
    assert.deepEqual(readToolTargetsOf("str_replace_editor", { command: "view", path: SECRET }), [
      SECRET,
    ]);
    assert.deepEqual(readToolTargetsOf("mcp__fs__read_file", { path: SECRET }), [SECRET]);
    assert.deepEqual(
      readToolTargetsOf("mcp__fs__read_multiple_files", { paths: [NORMAL, SECRET] }),
      [NORMAL, SECRET],
    );
    assert.deepEqual(readToolTargetsOf("mcp__fs__read_file", { action: "read", path: SECRET }), [
      SECRET,
    ]);
  });

  it("非读取面、写动作与缺路径不产生读取目标", () => {
    assert.deepEqual(readToolTargetsOf("edit", { file_path: SECRET }), []);
    assert.deepEqual(
      readToolTargetsOf("str_replace_editor", { command: "create", path: SECRET }),
      [],
    );
    assert.deepEqual(readToolTargetsOf("read", {}), []);
    assert.deepEqual(readToolTargetsOf("read", { file_path: "   " }), []);
  });
});

describe("isReadOnlyToolCall / carriesWritePayload：读与写的分界", () => {
  it("没有动作字段的原生 read 是纯读取；显式只读动词也认", () => {
    assert.equal(isReadOnlyToolCall({ file_path: SECRET }), true);
    assert.equal(isReadOnlyToolCall({ command: "view", path: SECRET }), true);
    assert.equal(isReadOnlyToolCall({ action: "read", path: SECRET }), true);
  });

  it("写动作或任何写载荷都不算纯读取", () => {
    assert.equal(isReadOnlyToolCall({ command: "create", path: SECRET }), false);
    assert.equal(isReadOnlyToolCall({ action: "write", path: SECRET }), false);
    assert.equal(isReadOnlyToolCall({ file_path: SECRET, content: "x" }), false);
    assert.equal(isReadOnlyToolCall({ file_path: SECRET, new_string: "x" }), false);
    assert.equal(carriesWritePayload({ file_path: SECRET, content: "x" }), true);
    assert.equal(carriesWritePayload({ file_path: SECRET }), false);
  });
});

describe("readSecretDecisionOf：按 secretRead 四档表处置", () => {
  it("普通目标不触发；多目标只报第一个凭据", () => {
    assert.equal(readSecretDecisionOf([NORMAL], facts(WORKSPACE), MESSAGES.zh), undefined);
    const decision = readSecretDecisionOf([NORMAL, SECRET], facts(WORKSPACE), MESSAGES.zh);
    assert.ok(decision !== undefined);
    assert.equal(decision.verdict, "ask");
    assert.equal(decision.target, SECRET);
  });

  it("只读 / 工作区 / unknown 档都是 ask，审批请求带同一个目标", () => {
    for (const mode of ["read-only", WORKSPACE, "unknown"] as const) {
      const decision = readSecretDecisionOf([SECRET], facts(mode), MESSAGES.zh);
      assert.ok(decision !== undefined, mode);
      assert.equal(decision.verdict, "ask", mode);
      const { ask } = decision;
      assert.equal(ask.key, "secretRead");
      assert.equal(ask.command, SECRET);
      assert.match(ask.reason, /密钥|凭据/u);
      assert.match(ask.displayReason.en, /credential/iu);
    }
  });

  it("完全权限档放行：never 与 autoReview 都不再问", () => {
    assert.equal(
      readSecretDecisionOf([SECRET], facts("danger-full-access", false), MESSAGES.zh),
      undefined,
    );
    assert.equal(
      readSecretDecisionOf([SECRET], facts("danger-full-access", true, true), MESSAGES.zh),
      undefined,
    );
  });

  it("问不了的档降级为 deny，文案点明询问不可用", () => {
    const decision = readSecretDecisionOf([SECRET], facts(WORKSPACE, false), MESSAGES.zh);
    assert.ok(decision !== undefined);
    assert.equal(decision.verdict, "deny");
    assert.equal(decision.ask, undefined);
    assert.match(decision.reason, /不允许询问/u);
  });

  it("扩展词表与 cwd 解析形与写类密钥闸共用", () => {
    const custom = path.join(HOME, ".custom-secret");
    const decision = readSecretDecisionOf([custom], facts(WORKSPACE), MESSAGES.zh, {
      cwd: HOME,
      extraSecretPatterns: [String.raw`\.custom-secret$`],
    });
    assert.ok(decision !== undefined);
    assert.equal(decision.verdict, "ask");
    assert.equal(decision.target, custom);
  });
});

describe("targetAskRequestOf：读取面没有命令原文时用目标占位", () => {
  it("key / command / 两语文案同源", () => {
    const ask = targetAskRequestOf("secretRead", SECRET, facts(WORKSPACE), MESSAGES.zh);
    assert.equal(ask.key, "secretRead");
    assert.equal(ask.command, SECRET);
    assert.match(ask.reason, /密钥|凭据/u);
    assert.match(ask.displayReason.en, /credential/iu);
  });
});
