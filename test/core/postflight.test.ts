// test/core/postflight.test.ts —— 取证门的 A 面：取消信号合流、读过即扫的缓存、
// 下游决定合并，以及两条监听器在失败时的「撤回本层补充、保留下游决定」。

import { afterEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";

import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type {
  PostToolDecision,
  PreToolDecision,
  ToolExecutionResult,
} from "@deepseek-ai/dsh-tools";

import {
  attachContext,
  attachRefsOnRead,
  dropPreflightScan,
  dropPreflightScansForSession,
  isInspectCall,
  notePreflightFailure,
  PREFLIGHT_SOURCE_KIND,
  PREFLIGHT_WARN,
  preflightFailureStats,
  preflightOnPostExecute,
  preflightOnPreExecute,
  preflightRequestFactory,
  preflightScanKeyOf,
  preflightScopeOf,
  preflightSignalOf,
  preflightSkipped,
  refNeedlesOf,
  refsMessage,
  resetPreflightFailures,
  scanQuarantineOf,
  wirePreflightListeners,
} from "../../lib/core/postflight.ts";
import type {
  PostflightNext,
  PreExecuteParams,
  PreflightNext,
  PreflightRequest,
  PreflightRequestOf,
} from "../../lib/core/postflight.ts";
import type { SessionLogFace } from "../../lib/guard/evidence.ts";
import { MESSAGES } from "../../lib/guard/messages.ts";
import type { PreflightFs, RefScan } from "../../lib/guard/preflight.ts";
import { BUILTIN_BASE } from "../../lib/settings-schema.ts";
import type { SentinelSettings } from "../../lib/settings-schema.ts";
import { loggedText } from "../setup-logs.ts";

const MESSAGES_ZH = MESSAGES.zh;
const SESSION_ID = "s1";
const ROOT = path.resolve(path.parse(process.cwd()).root, "w");
const TARGET = path.join(ROOT, "target.ts");
const CONTEXT_TEXT = "引用者：user.ts:2";
const SIGNAL = new AbortController().signal;
const ABSENT_DECISION: PreToolDecision | undefined = undefined;
const ABSENT_REQUEST: PreflightRequest | undefined = undefined;
const ABSENT_SERVICE: unknown = undefined;
/** 刻意用非 Error 的拒绝值覆盖 String 摘要支；类型写成 unknown 以免命中 no-throw-literal 类规则。 */
const REJECTION_TEXT: unknown = "confirm text";

// type-escape: 官方 FsTarget 是后端给的不透明句柄，夹具里它就是路径字符串本身。
const targetOf = (value: string): Parameters<PreflightFs["processPath"]>[0] => value as never;

/** 假目录树：根下平铺两个文件，`user.ts` 引用 `./target`。 */
interface FsCounters {
  readonly reads: number[];
  readonly stats: number[];
  readonly dirs: number[];
}

interface FakeFsTree {
  readonly fs: PreflightFs;
  readonly counters: FsCounters;
}

function fakeFsOf(
  options: { readonly throwStat?: boolean; readonly throwRead?: boolean } = {},
): FakeFsTree {
  const counters: FsCounters = { reads: [], stats: [], dirs: [] };
  const tree: readonly { name: string; kind: "file" | "directory"; text?: string }[] = [
    { name: "target.ts", kind: "file", text: "export const x = 1;" },
    { name: "user.ts", kind: "file", text: "import y from './target';" },
  ];
  const entryOf = (value: string): (typeof tree)[number] | undefined =>
    tree.find((entry) => path.join(ROOT, entry.name) === value);
  const fake = {
    resolve: (value: string) => Promise.resolve(targetOf(value)),
    stat: (): Promise<unknown> => {
      counters.stats.push(1);
      if (options.throwStat === true) {
        return Promise.reject(new Error("stat boom"));
      }
      // type-escape: FsVersion 是不透明标量，夹具给一个稳定字符串冒充它。
      return Promise.resolve({ version: "v1" });
    },
    lstat: (value: string) => {
      const found = entryOf(value);
      if (found === undefined) {
        return Promise.resolve(undefined);
      }
      // type-escape: 夹具只填本包真读的 type/size 两位。
      return Promise.resolve({ type: found.kind, size: undefined });
    },
    listDir: (target: string) => {
      counters.dirs.push(1);
      return Promise.resolve(
        target === ROOT
          ? tree.map((entry) => ({
              name: entry.name,
              type: entry.kind,
              size: undefined,
              target: targetOf(path.join(ROOT, entry.name)),
            }))
          : [],
      );
    },
    readByteRange: (target: string) => {
      counters.reads.push(1);
      if (options.throwRead === true) {
        return Promise.reject(new Error("read boom"));
      }
      return Promise.resolve(new TextEncoder().encode(entryOf(target)?.text ?? ""));
    },
    processPath: String,
  };
  // type-escape: 夹具只实现本包用到的那几位，其余成员结构上不存在。
  return { fs: fake as unknown as PreflightFs, counters };
}

function scanOf(over: Partial<RefScan> = {}): RefScan {
  return {
    root: ROOT,
    scanned: 2,
    findings: [{ file: "user.ts", line: 2, text: CONTEXT_TEXT }],
    complete: true,
    hitsCapped: false,
    quarantined: 0,
    dirs: [""],
    unread: [],
    unreadNotQuarantined: [],
    ...over,
  };
}

function subsetOf(over: Partial<SentinelSettings> = {}): SentinelSettings {
  return { ...BUILTIN_BASE, guardExtraSecretPatterns: [], ...over };
}

function sessionOf(): SessionLogFace {
  return { id: SESSION_ID, seq: 7 };
}

function requestOf(fs: PreflightFs, over: Partial<PreflightRequest> = {}): PreflightRequest {
  return {
    exec: { name: "read", arguments: { file_path: TARGET }, signal: SIGNAL },
    session: sessionOf(),
    cfg: subsetOf(),
    messages: MESSAGES_ZH,
    cwd: ROOT,
    ledger: undefined,
    present: () => true,
    zvecIndexed: false,
    fs,
    ...over,
  };
}

/** 官方 ToolExecution 是宿主构造的完整对象，这里只记录预检真读的几位。 */
function execOf(name: string, args: Record<string, unknown>, cwd?: string): PreExecuteParams[0] {
  // type-escape: ToolExecution 带环境、agent 等完整字段，预检只读 name/arguments/signal 三位。
  return {
    name,
    arguments: args,
    signal: SIGNAL,
    agent: { session: sessionOf() },
    ...(cwd === undefined ? {} : { host: { cwd } }),
  } as never;
}

function resultOf(isError: boolean): ToolExecutionResult {
  // type-escape: 后置监听只读 result.isError。
  return { isError } as never;
}

const allowDecision: PreToolDecision = { kind: "allow" };
const acceptDecision: PostToolDecision = { kind: "accept" };
const allowLater: PreflightNext = () => Promise.resolve(allowDecision);
const acceptNext: PostflightNext = () => Promise.resolve(acceptDecision);
const absentConfirm = (): Promise<PreToolDecision | undefined> => Promise.resolve(ABSENT_DECISION);
const absentRequestOf = (): PreflightRequest | undefined => ABSENT_REQUEST;

describe("预检：取消信号与筛查", () => {
  it("调用方没有信号时只挂超时上限", () => {
    const signal = preflightSignalOf(undefined);
    assert.equal(signal.aborted, false);
  });

  it("调用方信号与超时合流，任一取消都可见", () => {
    const caller = new AbortController();
    const signal = preflightSignalOf(caller.signal);
    assert.equal(signal.aborted, false);
    caller.abort();
    assert.equal(signal.aborted, true);
  });

  it("检视调用只认 read/view 与编辑器的 view 动词", () => {
    assert.equal(isInspectCall("read", {}), true);
    assert.equal(isInspectCall("view", {}), true);
    assert.equal(isInspectCall("str_replace_editor", { command: "view" }), true);
    assert.equal(isInspectCall("str_replace_editor", { command: "str_replace" }), false);
    assert.equal(isInspectCall("bash", {}), false);
  });

  it("缺目标与文档扩展名都整趟不参与", () => {
    assert.equal(preflightSkipped(undefined), true);
    assert.equal(preflightSkipped("notes.md"), true);
    assert.equal(preflightSkipped(TARGET), false);
  });

  it("词干先给全名，再给足够长的每一级", () => {
    assert.deepEqual(refNeedlesOf("target.ts"), ["target.ts", "target"]);
    assert.deepEqual(refNeedlesOf("ab.ts"), ["ab.ts"], "短词干会让别的名字顶包");
  });

  it("扫描隔离与密钥闸同一把词表：内置与追加都算", () => {
    assert.equal(scanQuarantineOf(subsetOf())(path.join(ROOT, "a.ts")), false);
    assert.equal(scanQuarantineOf(subsetOf())(path.join(ROOT, ".env")), true);
    const extra = scanQuarantineOf(subsetOf({ guardExtraSecretPatterns: ["vault"] }));
    assert.equal(extra(path.join(ROOT, "vault.ts")), true);
    assert.equal(extra(path.join(ROOT, "plain.ts")), false);
    // type-escape: 设置接口类型要求数组，这里要证明运行期收到非数组时按「没有追加」处理。
    const broken = scanQuarantineOf(subsetOf({ guardExtraSecretPatterns: 7 as never }));
    assert.equal(broken(path.join(ROOT, "plain.ts")), false);
  });
});

describe("预检：作用域与消息", () => {
  it("目标归一后带合流信号", () => {
    const fsTree = fakeFsOf();
    const scope = preflightScopeOf(requestOf(fsTree.fs), "target.ts");
    assert.ok(scope !== undefined);
    assert.equal(scope.target, "target.ts");
    assert.equal(scope.targetN, TARGET);
    assert.equal(scope.signal.aborted, false);
  });

  it("被筛查拦下的目标没有作用域", () => {
    const fsTree = fakeFsOf();
    assert.equal(preflightScopeOf(requestOf(fsTree.fs), undefined), undefined);
    assert.equal(preflightScopeOf(requestOf(fsTree.fs), "notes.md"), undefined);
  });

  it("附加上下文是 notice 形并带一行摘要", () => {
    const message = refsMessage(MESSAGES_ZH, scanOf());
    const [block] = message.content;
    assert.ok(block !== undefined);
    const text = block.type === "text" ? block.text : "";
    assert.ok(text.startsWith(MESSAGES_ZH.preflightAttach));
    assert.equal(message.source.kind, PREFLIGHT_SOURCE_KIND);
    assert.equal(message.source.form, "notice");
  });
});

describe("预检：下游决定的合并", () => {
  it("块决定原样重建，上下文排在最前", () => {
    const message = refsMessage(MESSAGES_ZH, scanOf());
    const merged = attachContext(
      { kind: "block", feedback: [], additionalContexts: [message] },
      message,
    );
    assert.equal(merged.kind, "block");
    assert.deepEqual(merged.additionalContexts, [message, message]);
  });

  it("接受决定分「有 content / 无 content / 有 value」三支", () => {
    const message = refsMessage(MESSAGES_ZH, scanOf());
    const content: ContentBlock[] = [];
    assert.deepEqual(attachContext({ kind: "accept", content }, message), {
      kind: "accept",
      content,
      additionalContexts: [message],
    });
    assert.deepEqual(attachContext(acceptDecision, message), {
      kind: "accept",
      additionalContexts: [message],
    });
    assert.deepEqual(attachContext({ kind: "accept", value: "v" }, message), {
      kind: "accept",
      value: "v",
      additionalContexts: [message],
    });
  });
});

describe("预检：引用面随读取结果附加", () => {
  it("扫到引用时交出一条 notice，之后不再重复扫", async () => {
    const fsTree = fakeFsOf();
    const req = requestOf(fsTree.fs);
    const first = await attachRefsOnRead(req);
    assert.ok(first !== undefined);
    assert.ok(fsTree.counters.reads.length > 0);
    const readsAfterFirst = fsTree.counters.reads.length;
    const second = await attachRefsOnRead(req);
    assert.equal(second, undefined, "凭证已发，缺项不再成立");
    assert.equal(fsTree.counters.reads.length, readsAfterFirst, "第二次连扫都不该起");
  });

  it("同版本第二次读吃缓存", async () => {
    const fsTree = fakeFsOf({ throwRead: true });
    const req = requestOf(fsTree.fs, { session: { id: "cache-hit", seq: 1 } });
    assert.equal(await attachRefsOnRead(req), undefined);
    const readsAfterFirst = fsTree.counters.reads.length;
    assert.ok(readsAfterFirst > 0);
    assert.equal(await attachRefsOnRead(req), undefined);
    assert.equal(fsTree.counters.reads.length, readsAfterFirst, "版本没变就复用上一趟扫描");
  });

  it("扫描根或密钥模式变化后换一个缓存键", () => {
    const targetN = path.join(ROOT, "pkg", "target.ts");
    const base = preflightScanKeyOf("cache-key", targetN, ROOT, subsetOf());
    assert.notEqual(
      base,
      preflightScanKeyOf(
        "cache-key",
        targetN,
        ROOT,
        subsetOf({ guardExtraSecretPatterns: ["*.pem"] }),
      ),
      "隔离词表变了要换键",
    );
    assert.notEqual(
      base,
      preflightScanKeyOf("cache-key", targetN, path.join(ROOT, "other"), subsetOf()),
      "扫描根变了要换键",
    );
    assert.notEqual(
      base,
      preflightScanKeyOf("other-session", targetN, ROOT, subsetOf()),
      "会话变了要换键",
    );
    dropPreflightScan(preflightScanKeyOf("cache-key", targetN, ROOT, subsetOf()));
    dropPreflightScan(undefined);
  });

  it("密钥词表不是数组时签名按空表，不把坏形状拼进缓存键", () => {
    const cfg = subsetOf();
    Reflect.set(cfg, "guardExtraSecretPatterns", undefined);
    assert.equal(
      preflightScanKeyOf("cache-key", path.join(ROOT, "target.ts"), ROOT, cfg),
      preflightScanKeyOf("cache-key", path.join(ROOT, "target.ts"), ROOT, subsetOf()),
    );
  });

  it("丢掉整场会话的缓存后重新扫", async () => {
    const fsTree = fakeFsOf({ throwRead: true });
    const req = requestOf(fsTree.fs, { session: { id: "cache-drop", seq: 1 } });
    await attachRefsOnRead(req);
    const before = fsTree.counters.reads.length;
    dropPreflightScansForSession("nobody");
    await attachRefsOnRead(req);
    assert.equal(fsTree.counters.reads.length, before, "不匹配的会话不清别人的缓存");
    dropPreflightScansForSession("cache-drop");
    await attachRefsOnRead(req);
    assert.ok(fsTree.counters.reads.length > before);
    dropPreflightScan(undefined);
  });

  it("取消掉的扫描不进缓存：下一次仍要重扫", async () => {
    const fsTree = fakeFsOf({ throwRead: true });
    const caller = new AbortController();
    caller.abort();
    const req = requestOf(fsTree.fs, {
      session: { id: "cache-abort", seq: 1 },
      exec: { name: "read", arguments: { file_path: TARGET }, signal: caller.signal },
    });
    assert.equal(await attachRefsOnRead(req), undefined);
    const abortedReads = fsTree.counters.reads.length;
    const retry = requestOf(fsTree.fs, { session: { id: "cache-abort", seq: 2 } });
    assert.equal(await attachRefsOnRead(retry), undefined);
    assert.ok(fsTree.counters.reads.length > abortedReads, "取消那一趟没有留下缓存");
    dropPreflightScan(undefined);
  });

  it("参数表不是记录时按空表判", async () => {
    const fsTree = fakeFsOf();
    const req = requestOf(fsTree.fs, {
      exec: { name: "read", arguments: 7, signal: SIGNAL },
      session: { id: "bad-args", seq: 1 },
    });
    assert.equal(await attachRefsOnRead(req), undefined);
  });

  it("非检视调用不附加", async () => {
    const fsTree = fakeFsOf();
    const req = requestOf(fsTree.fs, {
      exec: { name: "bash", arguments: { command: "ls" }, signal: SIGNAL },
    });
    assert.equal(await attachRefsOnRead(req), undefined);
  });

  it("目标版本探不到时仍能给出扫描结果", async () => {
    const fsTree = fakeFsOf({ throwStat: true });
    const req = requestOf(fsTree.fs, { session: { id: "no-version", seq: 1 } });
    assert.ok((await attachRefsOnRead(req)) !== undefined);
  });

  it("版本探不到时按短 TTL 复用，过期后重新扫", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      const fsTree = fakeFsOf({ throwRead: true, throwStat: true });
      const req = requestOf(fsTree.fs, { session: { id: "no-cache", seq: 1 } });
      assert.equal(await attachRefsOnRead(req), undefined);
      const before = fsTree.counters.reads.length;
      await attachRefsOnRead(req);
      assert.equal(fsTree.counters.reads.length, before, "无版本的一趟在 TTL 内复用");
      vi.setSystemTime(31_001);
      await attachRefsOnRead(req);
      assert.ok(fsTree.counters.reads.length > before, "TTL 过期后重新扫");
      dropPreflightScan(undefined);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("预检：请求工厂", () => {
  it("会话与 fs 都在时按当次实时读取值装配", () => {
    const fsTree = fakeFsOf();
    const presentScopes: unknown[] = [];
    const factory = preflightRequestFactory({
      ledgerBox: { value: undefined },
      messages: () => MESSAGES_ZH,
      present: (_name: string, scope?: unknown) => {
        presentScopes.push(scope);
        return true;
      },
      fsBox: { value: fsTree.fs },
      config: () => subsetOf(),
    });
    const exec = execOf("read", { file_path: TARGET });
    const req = factory(exec);
    assert.ok(req !== undefined);
    assert.equal(req.cwd, undefined);
    assert.deepEqual(req.cfg, subsetOf());
    req.present("zg_search");
    assert.deepEqual(presentScopes, [exec.agent]);
  });

  it("没有 agent 会话或没有 fs 后端时整趟不参与", () => {
    const factory = preflightRequestFactory({
      ledgerBox: { value: undefined },
      messages: () => MESSAGES_ZH,
      present: () => true,
      fsBox: { value: undefined },
      config: () => subsetOf(),
    });
    assert.equal(factory(execOf("read", {})), undefined);
    const fsTree = fakeFsOf();
    const withFs = preflightRequestFactory({
      ledgerBox: { value: undefined },
      messages: () => MESSAGES_ZH,
      present: () => true,
      fsBox: { value: fsTree.fs },
      config: () => subsetOf(),
    });
    // type-escape: 没有 agent 的执行上下文只有宿主会构造，这里只证明工厂按形状拒装。
    const bare = { name: "read", arguments: {}, signal: SIGNAL } as never;
    assert.equal(withFs(bare), undefined);
  });

  it("有 get 时按宿主读取接口算 cwd", async () => {
    const fsTree = fakeFsOf();
    const reads: string[] = [];
    const factory = preflightRequestFactory({
      get: (name) => {
        reads.push(name);
        return ABSENT_SERVICE;
      },
      ledgerBox: { value: undefined },
      messages: () => MESSAGES_ZH,
      present: () => true,
      fsBox: { value: fsTree.fs },
      config: () => subsetOf(),
    });
    const session = sessionOf();
    // type-escape: ToolExecution.agent 的形状由宿主定义，预检只读 agent.session。
    const exec = { ...execOf("read", { file_path: TARGET }), agent: { session } } as never;
    const req = factory(exec);
    assert.ok(req !== undefined);
    assert.ok(reads.length > 0);
  });
});

describe("预检：两条监听器", () => {
  afterEach(() => {
    resetPreflightFailures();
  });

  it("预执行只在 allow 之后补决定", async () => {
    const denied: PreToolDecision = { kind: "deny", reason: "no" };
    assert.equal(
      await preflightOnPreExecute(
        execOf("read", {}),
        () => Promise.resolve(denied),
        () => Promise.resolve(undefined),
      ),
      denied,
    );
    const asked: PreToolDecision = { kind: "ask", reason: "confirm" };
    assert.equal(
      await preflightOnPreExecute(
        execOf("read", {}),
        () => Promise.resolve(allowDecision),
        () => Promise.resolve(asked),
      ),
      asked,
    );
    assert.equal(
      await preflightOnPreExecute(
        execOf("read", {}),
        () => Promise.resolve(allowDecision),
        () => Promise.resolve(undefined),
      ),
      allowDecision,
    );
  });

  it("确认工厂抛错时按失败关闭拒绝并记录", async () => {
    const decision = await preflightOnPreExecute(
      execOf("read", {}),
      () => Promise.resolve(allowDecision),
      () => Promise.reject(new Error("confirm boom")),
    );
    assert.deepEqual(decision, { kind: "deny", reason: "sentinel preflight failed: confirm boom" });
    assert.deepEqual(preflightFailureStats(), { count: 1, last: "confirm boom" });
    assert.ok(loggedText().includes(PREFLIGHT_WARN));
  });

  it("确认工厂抛非 Error 值时也按失败关闭拒绝，摘要走 String", async () => {
    const decision = await preflightOnPreExecute(
      execOf("read", {}),
      () => Promise.resolve(allowDecision),
      (): Promise<PreToolDecision | undefined> => {
        throw REJECTION_TEXT;
      },
    );
    assert.deepEqual(decision, { kind: "deny", reason: "sentinel preflight failed: confirm text" });
    assert.deepEqual(preflightFailureStats(), { count: 1, last: "confirm text" });
  });

  it("确认面缺席时保留下游允许", async () => {
    assert.equal(
      await preflightOnPreExecute(execOf("read", {}), allowLater, absentConfirm),
      allowDecision,
    );
  });

  it("后执行：失败结果不附加；请求取不到就交回下游", async () => {
    const fsTree = fakeFsOf();
    const reqOf: PreflightRequestOf = () => requestOf(fsTree.fs);
    assert.equal(
      await preflightOnPostExecute(
        execOf("read", { file_path: TARGET }),
        resultOf(true),
        acceptNext,
        reqOf,
      ),
      acceptDecision,
    );
    assert.equal(
      await preflightOnPostExecute(
        execOf("read", {}),
        resultOf(false),
        acceptNext,
        absentRequestOf,
      ),
      acceptDecision,
    );
  });

  it("后执行：非检视调用不读取预检请求", async () => {
    let calls = 0;
    const reqOf: PreflightRequestOf = () => {
      calls += 1;
      return ABSENT_REQUEST;
    };
    assert.equal(
      await preflightOnPostExecute(
        execOf("bash", { command: "echo hi" }),
        resultOf(false),
        acceptNext,
        reqOf,
      ),
      acceptDecision,
    );
    assert.equal(calls, 0);
  });

  it("后执行：检视调用的参数不是记录时按空对象继续", async () => {
    let calls = 0;
    const reqOf: PreflightRequestOf = () => {
      calls += 1;
      return ABSENT_REQUEST;
    };
    const exec = { ...execOf("read", {}), arguments: "not-a-record" };
    assert.equal(
      await preflightOnPostExecute(exec as PreExecuteParams[0], resultOf(false), acceptNext, reqOf),
      acceptDecision,
    );
    assert.equal(calls, 1);
  });

  it("后执行：成功读取时把引用面并进决定", async () => {
    const fsTree = fakeFsOf();
    const reqOf: PreflightRequestOf = () =>
      requestOf(fsTree.fs, { session: { id: "merge-s1", seq: 1 } });
    const merged = await preflightOnPostExecute(
      execOf("read", { file_path: TARGET }),
      resultOf(false),
      acceptNext,
      reqOf,
    );
    assert.equal(merged.kind, "accept");
    assert.equal(merged.additionalContexts?.length, 1);
  });

  it("后执行：扫描给不出凭证时交回下游决定", async () => {
    const fsTree = fakeFsOf({ throwRead: true });
    const reqOf: PreflightRequestOf = () =>
      requestOf(fsTree.fs, { session: { id: "no-credit", seq: 1 } });
    const decision = await preflightOnPostExecute(
      execOf("read", { file_path: TARGET }),
      resultOf(false),
      acceptNext,
      reqOf,
    );
    assert.equal(decision, acceptDecision);
  });

  it("后执行：工厂抛错与扫描抛错都退回下游决定并记录", async () => {
    assert.equal(
      await preflightOnPostExecute(execOf("read", {}), resultOf(false), acceptNext, () => {
        throw new Error("req boom");
      }),
      acceptDecision,
    );
    assert.equal(preflightFailureStats().last, "req boom");
    const fsTree = fakeFsOf();
    const throwing: PreflightRequestOf = () => {
      const req = requestOf(fsTree.fs);
      return {
        ...req,
        exec: {
          name: "read",
          arguments: { file_path: TARGET },
          get signal(): AbortSignal {
            throw new Error("signal boom");
          },
        },
      };
    };
    assert.equal(
      await preflightOnPostExecute(execOf("read", {}), resultOf(false), acceptNext, throwing),
      acceptDecision,
    );
    assert.equal(preflightFailureStats().last, "signal boom");
  });

  it("notePreflightFailure 对非 Error 值给字符串摘要", () => {
    notePreflightFailure({ message: "not an error" });
    assert.deepEqual(preflightFailureStats(), {
      count: 1,
      last: "[object Object]",
    });
  });
});

describe("预检：接线", () => {
  it("两条事件各自挂上监听器", async () => {
    const calls: string[] = [];
    let pre: ((exec: unknown, next: unknown) => Promise<unknown>) | undefined;
    let post: ((exec: unknown, result: unknown, next: unknown) => Promise<unknown>) | undefined;
    wirePreflightListeners(
      {
        on: (event, listener) => {
          calls.push(event);
          pre = listener as typeof pre;
        },
        onPost: (event, listener) => {
          calls.push(event);
          post = listener as typeof post;
        },
      },
      absentRequestOf,
      absentConfirm,
    );
    assert.deepEqual(calls, ["tools/pre-execute", "tools/post-execute"]);
    assert.ok(pre !== undefined);
    assert.ok(post !== undefined);
    assert.equal(await pre(execOf("read", {}), allowLater), allowDecision);
    assert.equal(await post(execOf("read", {}), resultOf(false), acceptNext), acceptDecision);
  });

  it("两条事件面都缺席时不注册", () => {
    assert.doesNotThrow(() => {
      wirePreflightListeners({}, absentRequestOf, absentConfirm);
    });
  });
});
