// test/guard/blast-radius.test.ts —— `ask` 档的只读预演：常量表、收紧、渲染、可量判据与接线。
//
// 本文件的期望值**独立写死**，不从被测表或渲染结果反推：常量表按"每条都必须是读命令"另写一份
// 名单比对；`measureBlastOf` 的每一条"退回盲问"分支各自造一次对应的形状不符，要求交回
// `undefined`——"量不出来"与"没有改动"在文案上必须分开，所以这两类断言不能共用一条。
//
// 平台中立：会话 cwd 按 `node:path` 的根解析（Windows 上是 `C:\w`，POSIX 上是 `/w`），
// 期望值里不写死任何一种分隔符。原命令里的路径**是 shell 文本而不是本机路径**，所以那一侧
// 直接写字符串就够——被测的是词法判据，不是 `fs`。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";

import {
  BLAST_COMMANDS,
  BLAST_MAX_CHARS,
  BLAST_MAX_LINES,
  BLAST_TIMEOUT_MS,
  blastPreflightSkippedOf,
  blastTargetUncertainOf,
  clipBlast,
  measureBlastOf,
  renderBlast,
  withBlast,
} from "../../lib/guard/blast-radius.ts";
import { DEFAULT_PREFLIGHT_TIMEOUT_MS } from "../../lib/core/defaults.ts";
import { MESSAGES } from "../../lib/guard/messages.ts";
import type { AskRequest } from "../../lib/guard/confirm.ts";

/** 一个未取消的信号（等价物：`AbortController` 刚建出来的那一个）。 */
const liveSignal = (): AbortSignal => new AbortController().signal;
/** 一个已取消的信号。 */
const abortedSignal = (): AbortSignal => {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
};

/** 预演要跑的那条命令（各用例共用；它不是被测表的成员，写死是为了不复述 `BLAST_COMMANDS`）。 */
const PROBE = "git status --porcelain";
/** 原命令（只为"仓库目标可否确定"这一条判据存在）。 */
const SOURCE = "git reset --hard";
/** 会话工作目录：按平台根拼，不写死 POSIX 形（Windows 上 `/w` 是「当前盘相对」，指向哪儿会变）。 */
const CWD = path.resolve(path.parse(process.cwd()).root, "w");

/** 假执行器：只实现本模块调的 `resolve` / `execute` 两位，可选带 `sandboxMode`。
 *  `result` 是 `handle.result()` 交回的那一个（不包 promise：`await` 对非 promise 恒等）。 */
interface FakeShellOptions {
  readonly sandboxMode?: unknown;
  readonly result?: unknown;
  readonly onSpec?: (spec: unknown) => void;
  readonly throwOnExecute?: boolean;
}

function fakeShell(options: FakeShellOptions): unknown {
  const shell: Record<string, unknown> = {
    resolve: (spec: unknown): unknown => {
      options.onSpec?.(spec);
      return { resolved: spec };
    },
    execute: (): unknown => {
      if (options.throwOnExecute === true) {
        throw new Error("执行器拒绝");
      }
      return { result: () => options.result };
    },
  };
  if ("sandboxMode" in options) {
    shell["sandboxMode"] = options.sandboxMode;
  }
  return shell;
}

/** 成功预演交回的结果形（`exitCode: 0` + 未截断的 `stdout.text`）。 */
const OK_RESULT = { exitCode: 0, stdout: { text: " M a.ts", truncated: false } } as const;

/** 一个"解析得出 mode"的策略面。 */
const policyWithMode = (mode: string): unknown => ({
  resolve: () => ({ mode }),
});

/** `runBlast` 的入参：逐用例只覆盖关心的那几位。 */
interface MeasureOverrides {
  readonly shellRaw?: unknown;
  readonly policyRaw?: unknown;
  readonly command?: string | undefined;
  readonly sourceCommand?: string;
  readonly cwd?: string | undefined;
  readonly session?: unknown;
  readonly parent?: symbol;
  readonly signal?: AbortSignal;
}

/** 跑一趟预演，交回它量到的结果（`undefined` = 退回盲问）。
 *
 *  这里**刻意不断言**：断言留给每一条用例自己写，于是"哪一条判据不成立"在读测试时是
 *  逐条可见的，而不是藏进一个共用的辅助函数里。 */
async function runBlast(over: MeasureOverrides): ReturnType<typeof measureBlastOf> {
  return measureBlastOf({
    shellRaw: "shellRaw" in over ? over.shellRaw : fakeShell({ result: OK_RESULT }),
    policyRaw: "policyRaw" in over ? over.policyRaw : undefined,
    command: "command" in over ? over.command : PROBE,
    sourceCommand: over.sourceCommand ?? SOURCE,
    cwd: "cwd" in over ? over.cwd : CWD,
    session: "session" in over ? over.session : { id: "s1" },
    ...(over.parent === undefined ? {} : { parent: over.parent }),
    signal: over.signal ?? liveSignal(),
  });
}

/** 收窄一次 `resolve` 收到的请求（`unknown` 是"还没验"的意思，不是"随便用"）。 */
function specOf(seen: unknown): Record<string, unknown> {
  assert.ok(typeof seen === "object" && seen !== null, "resolve 必须被调到");
  return seen as Record<string, unknown>;
}

describe("blast 常量表：每条预演都必须是读命令", () => {
  it("常量按工程上界钉在 3 秒，且与预检共用同一个值", () => {
    assert.equal(BLAST_TIMEOUT_MS, 3000);
    assert.equal(BLAST_TIMEOUT_MS, DEFAULT_PREFLIGHT_TIMEOUT_MS);
  });

  it("上限是 1200 字符 / 20 行（写进文案的那两个数字就是它们）", () => {
    assert.equal(BLAST_MAX_CHARS, 1200);
    assert.equal(BLAST_MAX_LINES, 20);
  });

  it("七个键各有预演命令", () => {
    const keys = Object.keys(BLAST_COMMANDS).toSorted();
    assert.deepEqual(keys, [
      "gitBranchDelete",
      "gitCheckoutDiscard",
      "gitCleanForce",
      "gitForcePush",
      "gitResetHard",
      "gitRestoreDiscard",
      "gitStashDrop",
    ]);
  });

  it("三种「丢弃改动」的键共用同一条 porcelain 探针", () => {
    for (const key of ["gitResetHard", "gitCheckoutDiscard", "gitRestoreDiscard"] as const) {
      assert.equal(BLAST_COMMANDS[key], "git --no-optional-locks status --porcelain", key);
    }
  });

  it("clean 用 dry-run、stash 用 list、branch 用 -vv、force-push 用 log", () => {
    assert.equal(BLAST_COMMANDS.gitCleanForce, "git clean -nd");
    assert.equal(BLAST_COMMANDS.gitStashDrop, "git stash list");
    assert.equal(BLAST_COMMANDS.gitBranchDelete, "git branch -vv");
    assert.equal(BLAST_COMMANDS.gitForcePush, "git log --oneline -n 10");
  });

  it("没有一条预演会改写仓库：整表既不含写子命令也不含强制旗标", () => {
    const forbidden = ["reset", "checkout", "restore", "clean -f", "drop", "-D", "push", "--force"];
    for (const [key, command] of Object.entries(BLAST_COMMANDS)) {
      // `Partial<Record<…>>` 的键可选，`Object.entries` 却会把它写成必在；先按运行期实际形状收窄。
      assert.ok(typeof command === "string", key);
      for (const word of forbidden) {
        assert.equal(
          command.includes(word),
          false,
          `${key} 的预演 ${command} 含写意图片段 ${word}`,
        );
      }
    }
  });
});

describe("clipBlast：只去尾部空行，内部空行与原样前导空格都留着", () => {
  it("去掉尾部空行，内部空行算一行", () => {
    assert.deepEqual(clipBlast("a\n\nb\n"), { text: "a\n\nb", clipped: false });
  });

  it("porcelain 的前导空格是语义，不能被 trim 掉", () => {
    assert.deepEqual(clipBlast(" M a.ts"), { text: " M a.ts", clipped: false });
  });

  it("空串不触发上限", () => {
    assert.deepEqual(clipBlast(""), { text: "", clipped: false });
  });

  it("行数超上限时截到 20 行并标记", () => {
    const lines = Array.from({ length: 25 }, (_unused, index) => `line${String(index)}`);
    const { text, clipped } = clipBlast(lines.join("\n"));
    assert.equal(clipped, true);
    assert.equal(text.split("\n").length, BLAST_MAX_LINES);
    assert.equal(text.split("\n")[0], "line0");
  });

  it("恰好 20 行不触发上限", () => {
    const lines = Array.from({ length: 20 }, (_unused, index) => `line${String(index)}`);
    assert.equal(clipBlast(lines.join("\n")).clipped, false);
  });

  it("crlf 的尾部空行同样去掉，且不留残余回车（Windows 执行器交回的行尾）", () => {
    assert.deepEqual(clipBlast("a\r\n\r\nb\r\n"), { text: "a\n\nb", clipped: false });
  });

  it("控制字符不进审批正文，换行与制表保留", () => {
    assert.deepEqual(clipBlast("a\u001B[31mb\u0007\tc\u0000d"), {
      text: "a[31mb\tcd",
      clipped: false,
    });
    assert.deepEqual(clipBlast("a\rb"), { text: "ab", clipped: false });
  });

  it("字符数超上限时截到 1200 字符并标记", () => {
    const long = "x".repeat(BLAST_MAX_CHARS + 10);
    const { text, clipped } = clipBlast(long);
    assert.equal(clipped, true);
    assert.equal(text.length, BLAST_MAX_CHARS);
  });
});

describe("renderBlast：空输出不是结论", () => {
  it("空输出走 blastEmpty，并把探针命令插进去", () => {
    const rendered = renderBlast({ command: PROBE, text: "" }, MESSAGES.zh);
    assert.ok(rendered.includes(PROBE), rendered);
    assert.ok(rendered.includes("不能证明原操作不会改动任何东西"), rendered);
  });

  it("有输出走 blastHead，含命令与正文", () => {
    const rendered = renderBlast({ command: PROBE, text: " M a.ts" }, MESSAGES.zh);
    assert.ok(rendered.includes(PROBE), rendered);
    assert.ok(rendered.includes(" M a.ts"), rendered);
  });

  it("被收紧时接上 blastClip 的那句，含两个上限", () => {
    const long = Array.from({ length: 30 }, (_unused, index) => `l${String(index)}`).join("\n");
    const rendered = renderBlast({ command: PROBE, text: long }, MESSAGES.zh);
    assert.ok(rendered.includes("收紧"), rendered);
    assert.ok(rendered.includes(String(BLAST_MAX_LINES)), rendered);
    assert.ok(rendered.includes(String(BLAST_MAX_CHARS)), rendered);
  });

  it("英文表给英文文案（同一段证据按当次语言现渲染）", () => {
    const rendered = renderBlast({ command: PROBE, text: "" }, MESSAGES.en);
    assert.ok(rendered.includes("does not prove"), rendered);
  });
});

describe("blastTargetUncertainOf：原命令只读判据，不参与拼接", () => {
  it("普通命令的仓库目标由 cwd 唯一确定", () => {
    assert.equal(blastTargetUncertainOf(SOURCE), false);
    assert.equal(blastTargetUncertainOf("git clean -fd"), false);
  });

  it("git 的仓库覆盖选项一律判不确定", () => {
    for (const command of [
      "git -C /tmp/other reset --hard",
      "git -Csub reset --hard",
      "git --git-dir=/tmp/other/.git reset --hard",
      "git --work-tree /tmp/other reset --hard",
      "git status && git -C /tmp/other reset --hard",
    ]) {
      assert.equal(blastTargetUncertainOf(command), true, command);
    }
  });

  it("git 的仓库环境变量判不确定", () => {
    assert.equal(blastTargetUncertainOf("GIT_DIR=/tmp/other git reset --hard"), true);
    assert.equal(blastTargetUncertainOf("GIT_WORK_TREE=/tmp/o git clean -fd"), true);
  });

  it("离开 cwd 子树的 cd / pushd / popd 判不确定", () => {
    for (const command of [
      "cd .. && git reset --hard",
      "cd ../other && git reset --hard",
      "cd /tmp/other && git reset --hard",
      "cd ~ && git reset --hard",
      "cd $HOME && git reset --hard",
      "cd && git reset --hard",
      "pushd /tmp/other && git reset --hard",
      "pushd +1 && git reset --hard",
      "pushd -1 && git reset --hard",
      "popd +0 && git reset --hard",
      "cd src && cd .. && git reset --hard",
    ]) {
      assert.equal(blastTargetUncertainOf(command), true, command);
    }
  });

  it("windows 的反斜杠路径与盘符形同样判不确定", () => {
    for (const command of [
      String.raw`cd ..\other && git reset --hard`,
      String.raw`cd C:\other && git reset --hard`,
      "cd D:/other && git reset --hard",
    ]) {
      assert.equal(blastTargetUncertainOf(command), true, command);
    }
  });

  it("留在子树里的 cd 不算（cwd 仍能唯一确定仓库根）", () => {
    assert.equal(blastTargetUncertainOf("cd src && git status"), false);
  });

  it("cd 的目录选项只跳过、不当作目标（连写多个也一样）", () => {
    assert.equal(blastTargetUncertainOf("cd -P -L sub && git status"), false);
    assert.equal(blastTargetUncertainOf("cd -P /tmp/other && git status"), true);
  });

  it("cd - 回到上一个目录时目标不由 cwd 确定", () => {
    assert.equal(blastTargetUncertainOf("cd - && git status"), true);
  });

  it("env --chdir 换到子树外判不确定，相对值留在子树", () => {
    assert.equal(blastTargetUncertainOf("env --chdir=/tmp/other git reset --hard"), true);
    assert.equal(blastTargetUncertainOf("env --chdir /tmp/other git reset --hard"), true);
    assert.equal(blastTargetUncertainOf("env --chdir=sub git status"), false);
  });

  it("env 不带 --chdir 时按留在原地判", () => {
    assert.equal(blastTargetUncertainOf("env FOO=1 git status"), false);
  });

  it("绝对路径的 env 也按 env 读", () => {
    assert.equal(blastTargetUncertainOf("/usr/bin/env --chdir=/tmp/other git reset --hard"), true);
  });

  it("env --chdir 的盘符形同样判不确定", () => {
    assert.equal(blastTargetUncertainOf(String.raw`env --chdir=C:\other git status`), true);
  });
});

describe("blastPreflightSkippedOf：预演清单会偏小的那一族不跑", () => {
  it("gitCleanForce 带 -x / -X 时不跑（清单会漏掉 ignored 文件）", () => {
    assert.equal(blastPreflightSkippedOf("gitCleanForce", "git clean -fdx"), true);
    assert.equal(blastPreflightSkippedOf("gitCleanForce", "git clean -x"), true);
    assert.equal(blastPreflightSkippedOf("gitCleanForce", "git clean -fdX"), true);
  });

  it("不带那两位时照跑", () => {
    assert.equal(blastPreflightSkippedOf("gitCleanForce", "git clean -fd"), false);
    assert.equal(blastPreflightSkippedOf("gitCleanForce", "git clean -n"), false);
  });

  it("别的键没有这一位偏差", () => {
    assert.equal(blastPreflightSkippedOf("gitResetHard", "git reset -x"), false);
    assert.equal(blastPreflightSkippedOf("gitStashDrop", "git stash drop -x"), false);
  });
});

describe("withBlast：证据要接进 reason 与每一门 displayReason", () => {
  const ask: AskRequest = {
    key: "gitResetHard",
    command: SOURCE,
    reason: "理由正文",
    displayReason: { en: "English reason", zh: "中文理由" },
  };

  it("没有读取结果时原样返回（同一个对象）", () => {
    assert.equal(withBlast(ask, undefined, MESSAGES.zh), ask);
  });

  it("有读取结果时 reason 接上预演段", () => {
    const out = withBlast(ask, { command: PROBE, text: " M a.ts" }, MESSAGES.zh);
    assert.ok(out.reason.startsWith("理由正文\n"), out.reason);
    assert.ok(out.reason.includes(" M a.ts"), out.reason);
  });

  it("displayReason 的每一门语言各自渲染（不是把中文贴到英文上）", () => {
    const { displayReason } = withBlast(ask, { command: PROBE, text: "" }, MESSAGES.zh);
    const { en, zh } = displayReason;
    assert.ok(en.includes("does not prove"), en);
    assert.ok(zh?.includes("不能证明") === true, zh);
  });

  it("其余字段（键、命令）原样保留", () => {
    const out = withBlast(ask, { command: PROBE, text: " M a.ts" }, MESSAGES.zh);
    assert.equal(out.key, ask.key);
    assert.equal(out.command, ask.command);
  });
});

describe("measureBlastOf：任何一步不成立都退回盲问", () => {
  it("成功时交回读取结果，并把命令一起带上（文案要知道证据来源）", async () => {
    const reading = await runBlast({});
    assert.deepEqual(reading, { command: PROBE, text: " M a.ts" });
  });

  it("预演请求带 timeoutMs / onExpiry=kill / workdir 与取消信号", async () => {
    let seen: unknown;
    const onSpec = (spec: unknown): void => {
      seen = spec;
    };
    const shellRaw = fakeShell({ result: OK_RESULT, onSpec });
    await runBlast({ shellRaw });
    const recorded = specOf(seen);
    assert.equal(recorded["command"], PROBE);
    assert.equal(recorded["timeoutMs"], BLAST_TIMEOUT_MS);
    assert.equal(recorded["onExpiry"], "kill");
    assert.equal(recorded["workdir"], CWD);
    assert.ok(recorded["signal"] instanceof AbortSignal, "取消信号必须交给执行器");
  });

  it("执行器自报沙箱时，策略解析出的 mode 随请求一起交出去", async () => {
    let seen: unknown;
    const onSpec = (spec: unknown): void => {
      seen = spec;
    };
    const shellRaw = fakeShell({ sandboxMode: "read-only", result: OK_RESULT, onSpec });
    const reading = await runBlast({ shellRaw, policyRaw: policyWithMode("read-only") });
    assert.deepEqual(reading, { command: PROBE, text: " M a.ts" });
    assert.deepEqual(specOf(seen)["sandboxPolicy"], { mode: "read-only" });
  });

  it("父执行令牌随 session 一并交给策略解析", async () => {
    const parent = Symbol("parent-token");
    const shellRaw = fakeShell({ sandboxMode: "read-only", result: OK_RESULT });
    let request: unknown;
    const policyRaw = {
      resolve: (value: unknown) => {
        request = value;
        return { mode: "read-only" };
      },
    };
    const reading = await runBlast({ shellRaw, policyRaw, parent });
    assert.deepEqual(reading, { command: PROBE, text: " M a.ts" });
    assert.deepEqual(request, { session: { id: "s1" }, parent });
  });

  it("执行器自报沙箱而策略读不到时不跑（不回落部署默认）", async () => {
    const shellRaw = fakeShell({ sandboxMode: "read-only", result: OK_RESULT });
    assert.equal(await runBlast({ shellRaw }), undefined);
  });

  it("执行器不沙箱且策略读不到时照跑（策略只是惰性字段）", async () => {
    const shellRaw = fakeShell({ result: OK_RESULT });
    assert.deepEqual(await runBlast({ shellRaw }), { command: PROBE, text: " M a.ts" });
  });

  it("策略解析抛错按读不到处理", async () => {
    const shellRaw = fakeShell({ sandboxMode: "read-only", result: OK_RESULT });
    const policyRaw = {
      resolve: () => {
        throw new Error("策略坏了");
      },
    };
    assert.equal(await runBlast({ shellRaw, policyRaw }), undefined);
  });

  it("策略解析结果没有 mode 时不跑（空壳过不了判据）", async () => {
    const shellRaw = fakeShell({ sandboxMode: "read-only", result: OK_RESULT });
    const policyRaw = { resolve: () => ({}) };
    assert.equal(await runBlast({ shellRaw, policyRaw }), undefined);
  });

  it("策略解析结果不是记录时按读不到处理", async () => {
    const shellRaw = fakeShell({ sandboxMode: "read-only", result: OK_RESULT });
    const policyRaw = { resolve: () => 7 };
    assert.equal(await runBlast({ shellRaw, policyRaw }), undefined);
  });

  it("没有会话时策略按部署默认解析（交空对象）", async () => {
    let seen: unknown;
    const shellRaw = fakeShell({ sandboxMode: "read-only", result: OK_RESULT });
    const policyRaw = {
      resolve: (input: unknown): unknown => {
        seen = input;
        return { mode: "read-only" };
      },
    };
    const reading = await runBlast({ shellRaw, policyRaw, session: undefined });
    assert.deepEqual(reading, { command: PROBE, text: " M a.ts" });
    assert.deepEqual(seen, {});
  });

  it("执行器缺席时不跑", async () => {
    assert.equal(await runBlast({ shellRaw: undefined }), undefined);
  });

  it("这一族没有预演命令时不跑", async () => {
    assert.equal(await runBlast({ command: undefined }), undefined);
  });

  it("没有会话 cwd 时不跑（不替执行器猜目录）", async () => {
    assert.equal(await runBlast({ cwd: undefined }), undefined);
  });

  it("已取消时不跑", async () => {
    assert.equal(await runBlast({ signal: abortedSignal() }), undefined);
  });

  it("原命令的仓库目标不确定时不跑（虚假证据比没有更糟）", async () => {
    assert.equal(await runBlast({ sourceCommand: "git -C /tmp/other reset --hard" }), undefined);
  });

  it("非零退出交回 undefined", async () => {
    const shellRaw = fakeShell({ result: { exitCode: 1, stdout: { text: "x" } } });
    assert.equal(await runBlast({ shellRaw }), undefined);
  });

  it("宿主截断输出交回 undefined（截断后只剩尾部）", async () => {
    const result = { exitCode: 0, stdout: { text: " M a.ts", truncated: true } };
    assert.equal(await runBlast({ shellRaw: fakeShell({ result }) }), undefined);
  });

  it("超时标志按「明确未发生」判：真值一律不认", async () => {
    const result = { exitCode: 0, timedOut: true, stdout: { text: "x" } };
    assert.equal(await runBlast({ shellRaw: fakeShell({ result }) }), undefined);
  });

  it("取消标志按「明确未发生」判：非布尔真值同样不认", async () => {
    const result = { exitCode: 0, aborted: 1, stdout: { text: "x" } };
    assert.equal(await runBlast({ shellRaw: fakeShell({ result }) }), undefined);
  });

  it("stdout 不是对象时不认", async () => {
    const result = { exitCode: 0, stdout: " M a.ts" };
    assert.equal(await runBlast({ shellRaw: fakeShell({ result }) }), undefined);
  });

  it("执行器抛错时退回盲问（异常不外传）", async () => {
    const shellRaw = fakeShell({ result: OK_RESULT, throwOnExecute: true });
    assert.equal(await runBlast({ shellRaw }), undefined);
  });

  it("execute 交回的形状不是句柄时不认", async () => {
    const shellRaw = { resolve: () => ({}), execute: () => ({}) };
    assert.equal(await runBlast({ shellRaw }), undefined);
  });

  it("解析阶段就把信号取消时不执行预演", async () => {
    const controller = new AbortController();
    const shellRaw = {
      resolve: (): unknown => {
        controller.abort();
        return {};
      },
      execute: (): unknown => {
        throw new Error("取消后不该执行");
      },
    };
    assert.equal(await runBlast({ shellRaw, signal: controller.signal }), undefined);
  });

  it("等待中被打断时 aborted 协程自己结束（交回 undefined）", async () => {
    const controller = new AbortController();
    const pending = Promise.withResolvers<unknown>();
    const shellRaw = {
      resolve: () => ({}),
      execute: () => ({
        result: () => {
          setTimeout(() => {
            controller.abort();
          }, 0);
          return pending.promise;
        },
      }),
    };
    assert.equal(await runBlast({ shellRaw, signal: controller.signal }), undefined);
  });

  it("signal 在等待中被打断时不再等（交回 undefined）", async () => {
    const controller = new AbortController();
    // 故意永不落定的 promise：只有取消信号能结束这次等待。
    const pending = Promise.withResolvers<unknown>();
    const shellRaw = {
      resolve: () => ({}),
      execute: () => ({
        result: () => {
          controller.abort();
          return pending.promise;
        },
      }),
    };
    assert.equal(await runBlast({ shellRaw, signal: controller.signal }), undefined);
  });
});
