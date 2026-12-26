// test/core/wiring.test.ts —— 读数面接线：取证写作侧、需确认档，以及它们依赖的会话状态通路。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FileSystem } from "@deepseek-ai/dsh-fs";
import type { ToolExecutionToken } from "@deepseek-ai/dsh-tools";

import {
  confirmFactory,
  factDenyFactory,
  guardPredicateOf,
  previewDecisionOf,
  wireReadFaces,
  wireResultStats,
  wireTools,
} from "../../lib/core/wiring.ts";
import { createExecDecisionMemo } from "../../lib/guard/exec-memo.ts";
import type {
  ConfirmDeps,
  FactDenyDeps,
  GuardPredicateDeps,
  SessionScoped,
  WiringHost,
} from "../../lib/core/wiring.ts";
import type { ConfirmOf } from "../../lib/core/postflight.ts";
import type { FactDenyInput } from "../../lib/guard/guard.ts";
import type { LedgerReader } from "../../lib/guard/evidence.ts";
import type { PreflightFs } from "../../lib/guard/preflight.ts";
import { BUILTIN_BASE } from "../../lib/settings-schema.ts";
import { SETTINGS_READER } from "../../lib/settings-names.ts";
import type { SentinelSettings } from "../../lib/settings-schema.ts";
import { MESSAGES } from "../../lib/guard/messages.ts";
import { loggedText } from "../setup-logs.ts";

const SESSION_ID = "s1";
const CWD = "/tmp/wiring-proj";
const TARGET = "/tmp/wiring-proj/a.ts";
const SESSION = {
  id: SESSION_ID,
  header: { cwd: CWD },
};
const EMPTY_LEDGER = { calls: [], results: [], length: 0, dropped: false };
const SIGNAL = new AbortController().signal;
const SECRET = path.join(os.homedir(), ".ssh", "id_rsa");
const NORMAL = path.join(CWD, "notes.txt");
const EVENT_PRE = "tools/pre-execute";
const EVENT_POST = "tools/post-execute";
const EVENT_DISPOSED = "session/disposed";
const EVENT_OBSERVED = "fs/observed";
const EFFECT_READER = "sentinel: tool-ledger reader";
const EFFECT_DERIVED = "sentinel: derived ledgers";
const GIT_RESET_HARD = "git reset --hard";
const GIT_STATUS = "git status";

const ABSENT: unknown = undefined;
const ABSENT_LEDGER: LedgerReader | undefined = undefined;
const ABSENT_FS: PreflightFs | undefined = undefined;
const ABSENT_PATTERNS: readonly string[] | undefined = undefined;

/** 一次接线的可观察面：订阅、卸载工厂与注入请求。 */
interface Captured {
  readonly events: { readonly event: string; readonly listener: (...args: never[]) => unknown }[];
  readonly effects: { readonly label: string; readonly factory: () => () => void }[];
  readonly injected: string[][];
}

const capturedOf = (): Captured => ({ events: [], effects: [], injected: [] });

/** 假宿主：默认交给接线点的都是记录接口，个别用例再用 over 换掉某一位。 */
const hostOf = (cap: Captured, over: Partial<WiringHost> = {}): WiringHost => ({
  on: (event, listener) => {
    cap.events.push({ event, listener });
    return () => ABSENT;
  },
  effect: (factory, label) => {
    cap.effects.push({ factory, label });
    return () => ABSENT;
  },
  ...over,
});

const listenerOf = (cap: Captured, event: string): ((...args: never[]) => unknown) => {
  const found = cap.events.find((entry) => entry.event === event);
  assert.ok(found !== undefined, event);
  return found.listener;
};

const callListener = (cap: Captured, event: string, ...args: readonly unknown[]): unknown =>
  Reflect.apply(listenerOf(cap, event), undefined, args);

const effectOf = (cap: Captured, label: string): (() => () => void) => {
  const found = cap.effects.find((entry) => entry.label === label);
  assert.ok(found !== undefined, label);
  return found.factory;
};

const settingsOf = (over: Partial<SentinelSettings> = {}): SentinelSettings => ({
  ...BUILTIN_BASE,
  ...over,
});

/** 设置取值接口的替身：走正常一路，避开回落默认的一次性告警。 */
const settingsReaderOf = (
  over: Partial<SentinelSettings> = {},
): { read: () => SentinelSettings } => ({
  read: () => settingsOf(over),
});

/** 服务表读法：表里没有的名字交回 undefined（与宿主 `ctx.get` 同形）。 */
const servicesOf =
  (table: Readonly<Record<string, unknown>>): ((name: string) => unknown) =>
  (name) =>
    table[name];

const WORKSPACE_WRITE_MODE = "workspace-write";
const SHELL_FACE = { sandboxMode: WORKSPACE_WRITE_MODE };
const POLICY_FACE = { resolve: (): { mode: string } => ({ mode: WORKSPACE_WRITE_MODE }) };
const NEEDS_APPROVAL = { config: { policy: "never" } };

/** 工具体调用的替身：只记录 confirm 与 guard 真正读到的那几位。 */
const execOf = (name: string, args: unknown): Parameters<ConfirmOf>[0] => {
  const value = { name, arguments: args, signal: SIGNAL, agent: { session: SESSION } };
  // type-escape: 官方 ToolExecution 的其余字段本文件没有判定用途，替身只交被读到的几位。
  return value as never;
};

/** 没有会话头的调用：读取面拿不到 cwd，判定只能退到绝对形与内置名单。 */
const execNoSessionOf = (name: string, args: unknown): Parameters<ConfirmOf>[0] => {
  const value = { name, arguments: args, signal: SIGNAL, agent: {} };
  // type-escape: 同上，替身只交判定真正读到的几位。
  return value as never;
};

/** 会话头形状不对的调用：读面拿不到会话 id，判定仍按无 cwd 走。 */
const execWithAgentOf = (name: string, args: unknown, agent: unknown): Parameters<ConfirmOf>[0] => {
  const value = { name, arguments: args, signal: SIGNAL, agent };
  // type-escape: 同上，替身只交判定真正读到的几位。
  return value as never;
};

const confirmDepsOf = (over: Partial<ConfirmDeps> = {}): ConfirmDeps => ({
  get: servicesOf({ shell: SHELL_FACE, sandboxPolicy: POLICY_FACE }),
  config: () => BUILTIN_BASE,
  messages: () => MESSAGES.zh,
  ...over,
});

const denyDepsOf = (over: Partial<FactDenyDeps> = {}): FactDenyDeps => ({
  get: (name) => (name === SETTINGS_READER ? settingsReaderOf() : ABSENT),
  messages: () => MESSAGES.zh,
  present: () => true,
  ledgerOf: () => () => EMPTY_LEDGER,
  ...over,
});

const previewDepsOf = (over: Partial<GuardPredicateDeps> = {}): GuardPredicateDeps => ({
  ...denyDepsOf(),
  canonicalize: (value: string): string => value,
  tempDir: "/tmp",
  realpath: (target: string): string => target,
  ...over,
});

const scopedOf = (): SessionScoped => ({
  ledgerBox: { value: ABSENT_LEDGER },
  fsBox: { value: ABSENT_FS },
});

const fakeFsOf = (): FileSystem => {
  const face = {
    processPath: (target: { readonly displayPath: string }): string => target.displayPath,
  };
  // type-escape: 本接线只用到 processPath，替身不必实现 FileSystem 的其余方法面。
  return face as unknown as FileSystem;
};

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const registryOf = (registerResult: unknown): { register: () => unknown } => ({
  register: () => registerResult,
});

const denyInputOf = (
  over: Partial<Pick<FactDenyInput, "targets" | "session" | "args" | "cwd" | "toolScope">> = {},
): FactDenyInput => ({
  name: "edit",
  args: { old_string: "a", new_string: "b" },
  targets: [{ path: TARGET, creatable: false }],
  session: SESSION,
  cwd: CWD,
  ...over,
});

describe("factDenyFactory：写类调用的取证拒绝只回文案", () => {
  it("缺引用面时给出拒绝文案，首个拒绝即收工", () => {
    const big = { old_string: "a".repeat(201), new_string: "b" };
    const deny = factDenyFactory(denyDepsOf())(denyInputOf({ args: big }));
    assert.ok(typeof deny === "string" && deny.length > 0);
    assert.ok(deny.startsWith(MESSAGES.zh.headFirst));
  });

  it("文档后缀与无目标调用直接放行", () => {
    const factory = factDenyFactory(denyDepsOf());
    const readme = path.join(CWD, "README.md");
    assert.equal(
      factory(denyInputOf({ targets: [{ path: readme, creatable: false }] })),
      undefined,
    );
    assert.equal(factory(denyInputOf({ targets: [] })), undefined);
  });

  it("把当次 Agent 作用域传给工具探测", () => {
    const toolScope = { id: "agent-scope" };
    const seenScopes: unknown[] = [];
    const factory = factDenyFactory(
      denyDepsOf({
        present: (_name: string, scope?: unknown) => {
          seenScopes.push(scope);
          return false;
        },
      }),
    );
    factory(
      denyInputOf({
        args: { old_string: "a".repeat(201), new_string: "b" },
        toolScope,
      }),
    );
    assert.ok(seenScopes.length > 0);
    assert.ok(seenScopes.every((scope) => scope === toolScope));
  });

  it("会话不是记录时按不可判定放行，并留下一条降级日志", () => {
    const deny = factDenyFactory(denyDepsOf())(denyInputOf({ session: 7 }));
    assert.equal(deny, undefined);
    assert.match(loggedText(), /fact gate could not verify evidence; the edit is allowed/u);
  });

  it("zg_search 已安装就提示使用，索引状态只改引导文案", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "sentinel-wiring-index-"));
    try {
      const big = { old_string: "a".repeat(201), new_string: "b" };
      const input = (): FactDenyInput =>
        denyInputOf({
          args: big,
          cwd: root,
          targets: [{ path: path.join(root, "a.ts"), creatable: false }],
        });
      const installed = factDenyFactory(denyDepsOf({ present: () => true }));
      const absent = factDenyFactory(denyDepsOf({ present: () => false }));
      const withoutIndex = installed(input());
      assert.match(withoutIndex ?? "", /grep/u);
      assert.match(withoutIndex ?? "", /zg_search/u, "有 zvec-grep 就要提示使用，即使未建索引");
      assert.match(withoutIndex ?? "", /尚无 zg 索引/u);
      assert.match(withoutIndex ?? "", /zg_index/u);
      mkdirSync(path.join(root, ".zvec-grep"), { recursive: true });
      writeFileSync(
        path.join(root, ".zvec-grep", "manifest.json"),
        JSON.stringify({ indexVersion: 2, sourceRoot: { recordedPath: root } }),
        "utf8",
      );
      const notInstalled = absent(input());
      assert.ok(notInstalled !== undefined);
      assert.equal(notInstalled.includes("zg_search"), false, "未安装时不引导 zg_search");
      const ready = installed(input());
      assert.ok(ready !== undefined);
      assert.ok(ready.includes("zg_search"));
      assert.match(ready, /已有 zg 索引/u);
      assert.doesNotMatch(ready, /尚无 zg 索引/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("confirmFactory：读取面密钥闸与 shell 需确认档", () => {
  it("总开关关闭时什么都不判", async () => {
    const confirm = confirmFactory(
      confirmDepsOf({ config: () => settingsOf({ guardEnabled: false }) }),
    );
    assert.equal(await confirm(execOf("read", { file_path: SECRET })), undefined);
  });

  it("凭据路径在可询问档走 ask，并带上审批请求", async () => {
    const decision = await confirmFactory(confirmDepsOf())(execOf("read", { file_path: SECRET }));
    assert.ok(decision !== undefined);
    assert.equal(decision.kind, "ask");
  });

  it("问不了的档把同一命中降级成拒绝", async () => {
    const deps = confirmDepsOf({
      get: servicesOf({ shell: SHELL_FACE, sandboxPolicy: POLICY_FACE, approval: NEEDS_APPROVAL }),
    });
    const decision = await confirmFactory(deps)(execOf("read", { file_path: SECRET }));
    assert.ok(decision !== undefined);
    assert.equal(decision.kind, "deny");
  });

  it("读取面没有目标路径时直接放行", async () => {
    assert.equal(await confirmFactory(confirmDepsOf())(execOf("read", {})), undefined);
  });

  it("会话头不是记录或 id 不是字符串时仍按无 cwd 判定", async () => {
    const confirm = confirmFactory(confirmDepsOf());
    const bare = await confirm(execWithAgentOf("read", { file_path: SECRET }, "agent"));
    const numeric = await confirm(
      execWithAgentOf("read", { file_path: SECRET }, { session: { id: 42 } }),
    );
    assert.ok(bare !== undefined);
    assert.ok(numeric !== undefined);
  });

  it("参数不是记录时按拒绝收束", async () => {
    assert.deepEqual(await confirmFactory(confirmDepsOf())(execOf("bash", 7)), {
      kind: "deny",
      reason: MESSAGES.zh.unreadableArguments,
    });
  });

  it("无会话目录与畸形名单下凭据仍按内置名单判", async () => {
    const deps = confirmDepsOf({
      get: undefined,
      // type-escape: 设置接口运行期已校验；这里模拟字段读不出，验证闸门退回内置名单。
      config: (): SentinelSettings => ({
        ...BUILTIN_BASE,
        guardExtraSecretPatterns: ABSENT_PATTERNS as never,
      }),
    });
    const decision = await confirmFactory(deps)(execNoSessionOf("read", { file_path: SECRET }));
    assert.ok(decision !== undefined);
  });

  it("没有服务读法时爆炸半径预演照旧发起", async () => {
    const decision = await confirmFactory(confirmDepsOf({ get: undefined }))(
      execOf("bash", { command: GIT_RESET_HARD }),
    );
    assert.ok(decision !== undefined);
    assert.equal(decision.kind, "ask");
  });

  it("非凭据路径与无命中命令都不产生决定", async () => {
    const confirm = confirmFactory(confirmDepsOf());
    assert.equal(await confirm(execOf("read", { file_path: NORMAL })), undefined);
    assert.equal(await confirm(execOf("bash", { command: "rm -rf /" })), undefined);
  });

  it("git 破坏族问一句，可预演的量一趟后仍交回 ask", async () => {
    const decision = await confirmFactory(confirmDepsOf())(
      execOf("bash", { command: GIT_RESET_HARD }),
    );
    assert.ok(decision !== undefined);
    assert.equal(decision.kind, "ask");
  });

  it("mcp 嵌套 shell 命令按有效沙箱处置度判需确认", async () => {
    const deps = confirmDepsOf({
      canonicalize: (value: string): string => value,
      tempDir: "/tmp",
    });
    const decision = await confirmFactory(deps)(
      execOf("mcp__srv__run", { command: "xargs rm -rf" }),
    );
    assert.ok(decision !== undefined);
    assert.equal(decision.kind, "ask");
  });

  it("清理带忽略项的 git clean 跳过预演，仍按 ask 交回", async () => {
    const decision = await confirmFactory(confirmDepsOf())(
      execOf("bash", { command: "git clean -fdx" }),
    );
    assert.ok(decision !== undefined);
    assert.equal(decision.kind, "ask");
  });

  it("没有服务读法时按会话头取 cwd，仍能问", async () => {
    const decision = await confirmFactory(confirmDepsOf({ get: undefined }))(
      execOf("bash", { command: "gh repo delete owner/repo --yes" }),
    );
    assert.ok(decision !== undefined);
    assert.equal(decision.kind, "ask");
  });

  it("父执行令牌交给策略解析与爆炸半径预演", async () => {
    let seen: unknown;
    // type-escape: 宿主以 branded symbol 标识执行令牌；测试只验证原样透传。
    const parent = Symbol("parent-token") as ToolExecutionToken;
    const policy = {
      resolve: (request: unknown): unknown => {
        seen = request;
        return { mode: WORKSPACE_WRITE_MODE };
      },
    };
    const deps = confirmDepsOf({
      get: servicesOf({ shell: SHELL_FACE, sandboxPolicy: policy }),
    });
    const exec = {
      name: "bash",
      arguments: { command: GIT_RESET_HARD },
      signal: SIGNAL,
      agent: { session: SESSION },
      parent: { token: parent, host: undefined },
    } as never;
    const decision = await confirmFactory(deps)(exec);
    assert.ok(decision !== undefined);
    assert.deepEqual((seen as { parent?: unknown } | undefined)?.parent, parent);
  });
});

describe("wireTools：两条工具事件接到宿主上", () => {
  it("宿主能订阅时两条事件都挂上", () => {
    const cap = capturedOf();
    wireTools(hostOf(cap), {
      ...confirmDepsOf(),
      present: () => true,
      ledgerBox: { value: undefined },
      fsBox: { value: undefined },
    });
    assert.deepEqual(
      cap.events.map((entry) => entry.event),
      [EVENT_PRE, EVENT_POST],
    );
  });

  it("宿主没有订阅面时静默收工", () => {
    const cap = capturedOf();
    wireTools(
      {},
      {
        ...confirmDepsOf(),
        present: () => true,
        ledgerBox: { value: undefined },
        fsBox: { value: undefined },
      },
    );
    assert.deepEqual(cap.events, []);
  });
});

describe("wireResultStats：tools/result 的最终结果", () => {
  it("只把布尔的 isError 交给计数回调，畸形载荷不计数", () => {
    const cap = capturedOf();
    const seen: boolean[] = [];
    const event = "tools/result";
    wireResultStats(hostOf(cap), (isError) => {
      seen.push(isError);
    });
    assert.deepEqual(
      cap.events.map((entry) => entry.event),
      [event],
    );
    callListener(cap, event, {}, { isError: false });
    callListener(cap, event, {}, { isError: true });
    callListener(cap, event, {}, { isError: "yes" });
    callListener(cap, event, {}, null);
    assert.deepEqual(seen, [false, true]);
  });

  it("宿主没有订阅面时静默收工", () => {
    const seen: boolean[] = [];
    wireResultStats({}, (isError) => {
      seen.push(isError);
    });
    assert.deepEqual(seen, []);
  });
});

describe("wireReadFaces：记录、fs 与两条会话通路", () => {
  it("注册表直接可见时发布记录读取接口，卸载先撤下接口再释放", async () => {
    const cap = capturedOf();
    const scoped = scopedOf();
    let released = 0;
    const registry = registryOf({
      stateOf: () => ABSENT,
      dispose: () => {
        released += 1;
        return Promise.resolve();
      },
    });
    const host = hostOf(cap, { sessionProjections: registry });
    await wireReadFaces(host, scoped, {
      config: () => BUILTIN_BASE,
      messages: () => MESSAGES.zh,
      present: () => true,
    });
    await flush();
    assert.ok(scoped.ledgerBox.value !== undefined);
    assert.equal(scoped.ledgerBox.value({ id: SESSION_ID }), undefined);
    const disposer = effectOf(cap, EFFECT_READER)();
    disposer();
    assert.equal(scoped.ledgerBox.value, undefined);
    disposer();
    assert.equal(released, 1);
  });

  it("注册表形状不符时按缺席处理", async () => {
    const cap = capturedOf();
    const scoped = scopedOf();
    const host = hostOf(cap, { sessionProjections: 7 });
    await wireReadFaces(host, scoped, {
      config: () => BUILTIN_BASE,
      messages: () => MESSAGES.zh,
      present: () => true,
    });
    await flush();
    assert.equal(scoped.ledgerBox.value, undefined);
  });

  it("注册表的 register 不是函数时同样按缺席处理", async () => {
    const cap = capturedOf();
    const scoped = scopedOf();
    const host = hostOf(cap, { sessionProjections: { register: 7 } });
    await wireReadFaces(host, scoped, {
      config: () => BUILTIN_BASE,
      messages: () => MESSAGES.zh,
      present: () => true,
    });
    await flush();
    assert.equal(scoped.ledgerBox.value, undefined);
  });

  it("注入面把子上下文交回来时才挂注册表", async () => {
    const cap = capturedOf();
    const scoped = scopedOf();
    const registry = registryOf({
      stateOf: () => ABSENT,
      dispose: (): void => {
        void 0;
      },
    });
    const host = hostOf(cap, {
      inject: (deps, childCtx) => {
        cap.injected.push([...deps]);
        Reflect.apply(childCtx, undefined, [
          { sessionProjections: registry, effect: () => ABSENT },
        ]);
      },
    });
    await wireReadFaces(host, scoped, {
      config: () => BUILTIN_BASE,
      messages: () => MESSAGES.zh,
      present: () => true,
    });
    await flush();
    assert.deepEqual(cap.injected[0], ["sessionProjections"]);
    assert.ok(scoped.ledgerBox.value !== undefined);
  });

  it("注入回来的子上下文缺 fs 时只清空装箱", async () => {
    const cap = capturedOf();
    const scoped = scopedOf();
    const host = hostOf(cap, {
      inject: (_deps, childCtx) => {
        Reflect.apply(childCtx, undefined, [{}]);
      },
    });
    await wireReadFaces(host, scoped, {
      config: () => BUILTIN_BASE,
      messages: () => MESSAGES.zh,
      present: () => true,
    });
    await flush();
    assert.equal(scoped.ledgerBox.value, undefined);
    assert.equal(scoped.fsBox.value, undefined);
  });

  it("fs 已在宿主上时直接挂观察面", async () => {
    const cap = capturedOf();
    const scoped = scopedOf();
    const fakeFs = fakeFsOf();
    const host = hostOf(cap, { fs: fakeFs, get: () => ABSENT });
    await wireReadFaces(host, scoped, {
      config: () => BUILTIN_BASE,
      messages: () => MESSAGES.zh,
      present: () => true,
    });
    await flush();
    assert.equal(scoped.fsBox.value, fakeFs);
    assert.ok(cap.events.some((entry) => entry.event === EVENT_OBSERVED));
    // type-escape: 官方 FsTarget 的 targetKey 是品牌串，本接线只读 displayPath，替身不必造那一个。
    const observed = { displayPath: path.join(CWD, "observed.ts") } as never;
    callListener(cap, EVENT_OBSERVED, observed);
  });

  it("fs 要注入时才挂观察面", async () => {
    const cap = capturedOf();
    const scoped = scopedOf();
    const fakeFs = fakeFsOf();
    const recording = hostOf(cap);
    const host = hostOf(cap, {
      inject: (deps, childCtx) => {
        cap.injected.push([...deps]);
        Reflect.apply(childCtx, undefined, [
          recording.on === undefined ? { fs: fakeFs } : { fs: fakeFs, on: recording.on },
        ]);
      },
    });
    await wireReadFaces(host, scoped, {
      config: () => BUILTIN_BASE,
      messages: () => MESSAGES.zh,
      present: () => true,
    });
    await flush();
    assert.equal(scoped.fsBox.value, fakeFs);
  });

  it("会话销毁时按 id 清表，非记录载荷不动", async () => {
    const cap = capturedOf();
    const scoped = scopedOf();
    await wireReadFaces(hostOf(cap), scoped, {
      config: () => BUILTIN_BASE,
      messages: () => MESSAGES.zh,
      present: () => true,
    });
    callListener(cap, EVENT_DISPOSED, { id: SESSION_ID });
    callListener(cap, EVENT_DISPOSED, 7);
    callListener(cap, EVENT_DISPOSED, { id: 7 });
    assert.equal(cap.events.length, 3);
  });

  it("宿主没有订阅与取值面时只挂派生记录的卸载", async () => {
    const labels: string[] = [];
    await wireReadFaces(
      {
        effect: (_factory, label) => {
          labels.push(label);
        },
      },
      scopedOf(),
      { config: () => BUILTIN_BASE, messages: () => MESSAGES.zh, present: () => true },
    );
    assert.deepEqual(labels, [EFFECT_DERIVED]);
  });

  it("卸载清理清掉派生记录", async () => {
    const cap = capturedOf();
    const scoped = scopedOf();
    await wireReadFaces(hostOf(cap), scoped, {
      config: () => BUILTIN_BASE,
      messages: () => MESSAGES.zh,
      present: () => true,
    });
    const factory = effectOf(cap, EFFECT_DERIVED);
    assert.equal(typeof factory, "function");
    factory()();
  });
});

describe("guardPredicateOf：把写侧事实门灌进守卫", () => {
  it("日常动作交回 undefined", () => {
    const guard = guardPredicateOf({
      ...denyDepsOf(),
      canonicalize: (value: string): string => value,
      tempDir: "/tmp",
      realpath: (target: string): string => target,
    });
    assert.equal(guard(execOf("bash", { command: GIT_STATUS })), undefined);
  });

  it("没有设置读法时回落内置底座，仍能判定", () => {
    const guard = guardPredicateOf({
      ...denyDepsOf({ get: undefined }),
      canonicalize: (value: string): string => value,
      tempDir: "/tmp",
      realpath: (target: string): string => target,
    });
    assert.equal(guard(execOf("bash", { command: GIT_STATUS })), undefined);
  });
});

describe("previewDecisionOf：复用真实判定链但不执行", () => {
  it("守卫关闭时直接放行", async () => {
    const deps = previewDepsOf({
      get: (name) =>
        name === SETTINGS_READER ? settingsReaderOf({ guardEnabled: false }) : ABSENT,
    });
    assert.deepEqual(await previewDecisionOf(deps, execOf("bash", { command: GIT_RESET_HARD })), {
      verdict: "allow",
    });
  });

  it("参数不是记录时返回宿主同款拒绝文案", async () => {
    assert.deepEqual(await previewDecisionOf(previewDepsOf(), execOf("bash", 7)), {
      verdict: "deny",
      reason: MESSAGES.zh.unreadableArguments,
    });
  });

  it("守卫与确认档都放行时返回 allow", async () => {
    assert.deepEqual(
      await previewDecisionOf(previewDepsOf(), execOf("bash", { command: GIT_STATUS })),
      { verdict: "allow" },
    );
  });

  it("确认档的拒绝进入预判结果", async () => {
    const deps = previewDepsOf({
      get: servicesOf({ shell: SHELL_FACE, sandboxPolicy: POLICY_FACE, approval: NEEDS_APPROVAL }),
    });
    const result = await previewDecisionOf(deps, execOf("read", { file_path: SECRET }));
    assert.equal(result.verdict, "deny");
    assert.ok(typeof result.reason === "string" && result.reason.length > 0);
  });

  it("带上共享记忆时同一 exec 只构建一次命中与处置", async () => {
    const memo = createExecDecisionMemo();
    const deps = previewDepsOf({ memo });
    const exec = execOf("bash", { command: GIT_RESET_HARD });
    const first = await previewDecisionOf(deps, exec);
    const second = await previewDecisionOf(deps, exec);
    assert.deepEqual(second, first);
    assert.equal(first.verdict, "ask");
  });

  it("确认档的审批请求进入预判结果并保留理由", async () => {
    const result = await previewDecisionOf(
      previewDepsOf(),
      execOf("bash", { command: GIT_RESET_HARD }),
    );
    assert.equal(result.verdict, "ask");
    assert.ok(typeof result.reason === "string" && result.reason.length > 0);
  });
});
