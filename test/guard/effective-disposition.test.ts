// test/guard/effective-disposition.test.ts —— 沙箱让出的三个档位分支与按调用求值的工厂。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import path from "node:path";

import {
  effectiveDispositionFactory,
  effectiveDispositionOf,
} from "../../lib/guard/effective-disposition.ts";
import type { EffectiveDispositionInput } from "../../lib/guard/effective-disposition.ts";
import type { PolicyFacts } from "../../lib/guard/mode-policy.ts";
import type { Fix } from "../../lib/guard/fix.ts";

const WORKSPACE_MODE = "workspace-write";

const FACTS: PolicyFacts = {
  mode: WORKSPACE_MODE,
  askable: true,
  autoReview: false,
  sandboxCovers: false,
};
const FULL_FACTS: PolicyFacts = { ...FACTS, mode: "danger-full-access" };
const ABSOLUTE_FIX: Fix = { role: "disasterTarget", offending: ["/etc"] };
const RELATIVE_FIX: Fix = { role: "disasterTarget", offending: ["build"] };
const BYPASS_FIX: Fix = { role: "bypassFlag", offending: ["--force"] };

const throwingShell = (): unknown => {
  throw new Error("shell unavailable");
};
const workspaceShell = (): unknown => ({ sandboxMode: WORKSPACE_MODE });
const absentPolicy = (): unknown => undefined;
const ABSENT_WORD: string | undefined = undefined;
const passThrough = (absolutePath: string): string | undefined => absolutePath;

function inputOf(over: Partial<EffectiveDispositionInput> = {}): EffectiveDispositionInput {
  return {
    facts: FACTS,
    session: { id: "s-1" },
    cwd: undefined,
    shellRaw: throwingShell,
    policyRaw: absentPolicy,
    canonicalize: passThrough,
    tempDir: "/tmp",
    ...over,
  };
}

describe("逐命中处置：沙箱读不到时不让出", () => {
  it("读沙箱范围抛错 ⇒ 覆盖后的事实保持原样", () => {
    const disposition = effectiveDispositionOf(inputOf());
    assert.deepEqual(disposition.coveredFactsOf("rmrf", ABSOLUTE_FIX), FACTS);
  });

  it("非灾难目标类出路不规范化", () => {
    const canonicalized: string[] = [];
    const disposition = effectiveDispositionOf(
      inputOf({
        canonicalize: (word) => {
          canonicalized.push(word);
          return word;
        },
      }),
    );
    assert.deepEqual(disposition.coveredFactsOf("rmrf", BYPASS_FIX), FACTS);
    assert.deepEqual(canonicalized, []);
  });

  it("沙箱范围确认之前不展开灾难目标，也不付规范化的代价", () => {
    const words: string[] = [];
    const disposition = effectiveDispositionOf(
      inputOf({
        canonicalize: (word) => {
          words.push(word);
          return ABSENT_WORD;
        },
      }),
    );
    disposition.coveredFactsOf("rmrf", ABSOLUTE_FIX);
    assert.deepEqual(words, []);
  });

  it("沙箱范围确认后先展开家目录形态再规范化，~ 与 $HOME 落在同一个绝对路径上", () => {
    const words: string[] = [];
    const home = homedir();
    const disposition = effectiveDispositionOf(
      inputOf({
        shellRaw: () => ({ sandboxMode: WORKSPACE_MODE }),
        policyRaw: () => ({
          resolve: () => ({ mode: WORKSPACE_MODE, workspaceRoot: "/ws" }),
        }),
        canonicalize: (word) => {
          if (word === home || word.startsWith(`${home}${path.sep}`)) {
            words.push(word);
          }
          return word;
        },
      }),
    );
    disposition.coveredFactsOf("rmrf", {
      role: "disasterTarget",
      offending: ["~", "$HOME/.ssh", `\${HOME}/x`, "~/x"],
    });
    assert.deepEqual(words, [
      home,
      path.join(home, ".ssh"),
      path.join(home, "x"),
      path.join(home, "x"),
    ]);
  });

  it("范围确认后，非灾难目标的出路不付规范化的代价", () => {
    const words: string[] = [];
    const disposition = effectiveDispositionOf(
      inputOf({
        shellRaw: () => ({ sandboxMode: WORKSPACE_MODE }),
        policyRaw: () => ({
          resolve: () => ({ mode: WORKSPACE_MODE, workspaceRoot: "/ws" }),
        }),
        canonicalize: (word) => {
          words.push(word);
          return word;
        },
      }),
    );
    disposition.coveredFactsOf("rmrf", BYPASS_FIX);
    assert.ok(words.length > 0, "范围确实解析过");
    assert.equal(words.includes("--force"), false, "出路本身不进规范化");
  });

  it("规范化交不出结果时保留原词，照原词判管辖范围", () => {
    const home = homedir();
    const word = "~/outside";
    const expanded = path.join(home, "outside");
    const disposition = effectiveDispositionOf(
      inputOf({
        shellRaw: () => ({ sandboxMode: WORKSPACE_MODE }),
        policyRaw: () => ({
          resolve: () => ({ mode: WORKSPACE_MODE, workspaceRoot: "/ws" }),
        }),
        canonicalize: (value) => (value === expanded ? ABSENT_WORD : value),
      }),
    );
    assert.equal(
      disposition.coveredFactsOf("rmrf", { role: "disasterTarget", offending: [word] })
        .sandboxCovers,
      true,
    );
  });

  it("灾难目标的相对路径不进规范化", () => {
    const canonicalized: string[] = [];
    const disposition = effectiveDispositionOf(
      inputOf({
        canonicalize: (word) => {
          canonicalized.push(word);
          return word;
        },
      }),
    );
    disposition.coveredFactsOf("rmrf", RELATIVE_FIX);
    assert.deepEqual(canonicalized, []);
  });

  it("范围确认后，相对路径的灾难目标仍不进规范化", () => {
    const canonicalized: string[] = [];
    const disposition = effectiveDispositionOf(
      inputOf({
        shellRaw: () => ({ sandboxMode: WORKSPACE_MODE }),
        policyRaw: () => ({
          resolve: () => ({ mode: WORKSPACE_MODE, workspaceRoot: "/ws" }),
        }),
        canonicalize: (word) => {
          canonicalized.push(word);
          return word;
        },
      }),
    );
    disposition.coveredFactsOf("rmrf", RELATIVE_FIX);
    assert.equal(canonicalized.includes("build"), false, "灾难目标自身没被规范化");
  });

  it("沙箱在拦时不触碰档位事实", () => {
    const disposition = effectiveDispositionOf(inputOf({ sandbox: true }));
    assert.deepEqual(disposition.coveredFactsOf("rmrf", RELATIVE_FIX), FACTS);
    // 第二次问同一个处置器：范围只解析一次。
    assert.deepEqual(disposition.coveredFactsOf("rmrf", ABSOLUTE_FIX), FACTS);
  });

  it("执行器自报缺席时按不沙箱处理", () => {
    const disposition = effectiveDispositionOf(inputOf({ shellRaw: (): unknown => ABSENT_WORD }));
    assert.deepEqual(disposition.coveredFactsOf("rmrf", RELATIVE_FIX), FACTS);
  });

  it("沙箱之外的命令不看覆盖名单", () => {
    const disposition = effectiveDispositionOf(inputOf({ sandbox: true }));
    assert.deepEqual(disposition.coveredFactsOf("noVerify", undefined), FACTS);
  });
});

describe("逐命中处置：未知命令的保守档", () => {
  it("沙箱之外的未确认外壳降到 unknown", () => {
    const disposition = effectiveDispositionOf(inputOf({ sandbox: false }));
    assert.equal(disposition.coveredFactsOf("nestedShellUnconfirmed", undefined).mode, "unknown");
  });

  it("完全权限下不降档", () => {
    const disposition = effectiveDispositionOf(inputOf({ sandbox: false, facts: FULL_FACTS }));
    assert.equal(
      disposition.coveredFactsOf("nestedShellUnconfirmed", undefined).mode,
      "danger-full-access",
    );
  });

  it("其余规则在沙箱之外保持原档", () => {
    const disposition = effectiveDispositionOf(inputOf({ sandbox: false }));
    assert.deepEqual(disposition.coveredFactsOf("rmrf", ABSOLUTE_FIX), FACTS);
  });

  it("排序面与统一处理面吃同一份处置", () => {
    const disposition = effectiveDispositionOf(inputOf({ facts: FULL_FACTS, sandbox: false }));
    const outcome = disposition.verdictOf("nestedShellUnconfirmed", undefined);
    assert.equal(disposition.dispositionOf({ key: "nestedShellUnconfirmed" }), outcome.verdict);
  });
});

describe("按调用求值的工厂", () => {
  const host = {
    shellRaw: throwingShell,
    policyRaw: absentPolicy,
    canonicalize: passThrough,
    tempDir: "/tmp",
  };

  it("三样输入都缺席时照样可用", () => {
    const disposition = effectiveDispositionFactory(host)(undefined, undefined, FACTS);
    assert.deepEqual(disposition.coveredFactsOf("noVerify", undefined), FACTS);
  });

  it("空 cwd 视为没有 cwd", () => {
    const disposition = effectiveDispositionFactory(host)(undefined, "", FACTS);
    assert.deepEqual(disposition.coveredFactsOf("noVerify", undefined), FACTS);
  });

  it("相对 cwd 视为没有 cwd", () => {
    const disposition = effectiveDispositionFactory(host)(undefined, "relative/dir", FACTS);
    assert.deepEqual(disposition.coveredFactsOf("noVerify", undefined), FACTS);
  });

  it("绝对 cwd 解析不到时用原值", () => {
    const disposition = effectiveDispositionFactory(host)(undefined, "/work", FACTS);
    assert.deepEqual(disposition.coveredFactsOf("noVerify", undefined), FACTS);
  });

  it("绝对 cwd 解析得到时用解析值", () => {
    const resolving = { ...host, canonicalize: (): string | undefined => ABSENT_WORD };
    const disposition = effectiveDispositionFactory(resolving)(undefined, "/work", FACTS);
    assert.deepEqual(disposition.coveredFactsOf("rmrf", RELATIVE_FIX), FACTS);
  });

  it("传入沙箱开关时原样带上", () => {
    const disposition = effectiveDispositionFactory(host)(undefined, "/work", FACTS, false);
    assert.equal(disposition.coveredFactsOf("nestedShellUnconfirmed", undefined).mode, "unknown");
  });

  it("父令牌与 session 一并交给逐调用沙箱解析", () => {
    const seen: unknown[] = [];
    const parent = Symbol("parent-token");
    const session = { id: "s-parent" };
    const policyRaw = (): unknown => ({
      resolve: (request?: { session?: unknown; parent?: symbol }) => {
        seen.push(request);
        return { mode: WORKSPACE_MODE, workspaceRoot: "/ws" };
      },
    });
    const disposition = effectiveDispositionFactory({
      ...host,
      shellRaw: workspaceShell,
      policyRaw,
    })(session, "/work", FACTS, true, parent);
    disposition.coveredFactsOf("rmrf", ABSOLUTE_FIX);
    assert.deepEqual(seen, [{ session, parent }]);
  });
});
