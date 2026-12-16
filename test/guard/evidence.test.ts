// test/guard/evidence.test.ts —— 取证链的结算面：从会话日志（或投影记录）推「这一次改动还缺哪几项证据」。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { describe, it, onTestFinished } from "vitest";

import { NO_DELIVERY } from "../../lib/guard/facts.ts";
import { MESSAGES } from "../../lib/guard/messages.ts";
import { refSearchPolicyOf } from "../../lib/guard/ref-search-policy.ts";
import type { RefSearchPolicy } from "../../lib/guard/ref-search-policy.ts";
import type { ResultLedgerRow, ToolLedger } from "../../lib/guard/tool-ledger.ts";
import {
  MIN_STEM,
  assembleGaps,
  buildEvalContext,
  buildStems,
  callPathOf,
  callPathsOf,
  clearDerivedLedgers,
  deliveredOf,
  deliverySeqOf,
  dropSessionLedgers,
  evidenceFor,
  existingLayersOf,
  flattenSig,
  isProjectScopeOf,
  ledgerRows,
  noteDelivery,
  projectRootOf,
  readSessionLog,
  refsUnsatisfiable,
  relOf,
  remember,
  resolveResultLedger,
  scanToolCalls,
  scopeCoversLayer,
  sessionKeyPrefix,
  sessionTargetKeyOf,
  sigHitsOf,
  sigOf,
  stringIdOf,
} from "../../lib/guard/evidence.ts";
import type {
  EvalCtx,
  FactLayer,
  GapInput,
  LedgerReader,
  SessionLogFace,
} from "../../lib/guard/evidence.ts";
import type { ToolCallRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import { call, result, badEvent } from "./fixtures/events.ts";

const ZH = MESSAGES.zh;

/** pattern 规则两个 + 严格规则一个：判据分派的三个入口都在这里。 */
const POLICY = refSearchPolicyOf(["grep", "glob", "zg_search"], ["zg_search"]);

/** 只给严格规则、不给 pattern 工具的名单（`refsUnsatisfiable` 的形态）。 */
const STRICT_ONLY = refSearchPolicyOf(["zg_search"], ["zg_search"]);

const WORKSPACE = "/w/proj";

/** 记录读取接口在位的「读不到」形态：有回调但交回 undefined。 */
const NO_LEDGER: ToolLedger | undefined = undefined;
const NO_LEDGER_READER: LedgerReader = () => NO_LEDGER;

const MANIFEST = "package.json";
const WATERMARK_SESSION = "watermark-hit";

/** assembleGaps 的输入底座：只让标签关心的位生效。 */
const gapInput = (over: Partial<GapInput> = {}): GapInput => ({
  refsSeq: -1,
  newFile: false,
  tier: "mid",
  narrowAdds: new Set<string>(),
  refsFailed: false,
  layers: [],
  layerSeq: new Map(),
  delivered: NO_DELIVERY,
  ...over,
});

type GatingOf = Parameters<typeof evidenceFor>[3];

/** evidenceFor 的判据底座：默认 high 档、项目根取 WORKSPACE。 */
function gatingOf(
  over: {
    readonly cwd?: string | undefined;
    readonly tier?: "low" | "mid" | "high";
    readonly ledger?: GatingOf["ledger"];
  } = {},
): GatingOf {
  return {
    tier: over.tier ?? "high",
    extraTestDirs: [],
    cwd: "cwd" in over ? over.cwd : WORKSPACE,
    refPolicy: POLICY,
    messages: ZH,
    ledger: over.ledger,
  };
}

interface CtxOver {
  readonly calls?: ToolCallRecord[];
  readonly results?: ResultLedgerRow[];
  readonly cwd?: string | undefined;
  readonly targetN?: string;
  readonly refPolicy?: RefSearchPolicy;
}

function ctxOf(over: CtxOver = {}): EvalCtx {
  const targetN = over.targetN ?? `${WORKSPACE}/src/a.ts`;
  const cwd = "cwd" in over ? over.cwd : WORKSPACE;
  const base = path.basename(targetN);
  return {
    calls: over.calls ?? [],
    results: over.results ?? [],
    cwd,
    targetN,
    base,
    stems: buildStems(base),
    norm: (value) =>
      typeof value === "string" && value.length > 0 ? path.resolve(cwd ?? "", value) : undefined,
    refPolicy: over.refPolicy ?? POLICY,
    messages: ZH,
  };
}

function record(
  name: string,
  args: Record<string, unknown>,
  seq: number,
  callId: string | undefined,
  badArguments = false,
): ToolCallRecord {
  return { name, callId, arguments: args, badArguments, seq };
}

function resultOf(callId: string, seq: number, isError = false): ResultLedgerRow {
  return { callId, isError, seq };
}

function layerOf(need: FactLayer["need"], dir: string): FactLayer {
  return { need, dir };
}

function sandboxDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "sentinel-evidence-"));
  onTestFinished(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

describe("stringIdOf / 键形", () => {
  it("字符串原样；数字/大整数/布尔转字符串；其余归空串", () => {
    assert.equal(stringIdOf("s1"), "s1");
    assert.equal(stringIdOf(7), "7");
    assert.equal(stringIdOf(7n), "7");
    assert.equal(stringIdOf(true), "true");
    assert.equal(stringIdOf(undefined), "");
    assert.equal(stringIdOf({ id: 1 }), "");
  });

  it("会话前缀带分隔符，完整键是「会话|目标」", () => {
    assert.equal(sessionKeyPrefix("s1"), "s1|");
    assert.equal(sessionKeyPrefix(undefined), "|");
    assert.equal(sessionTargetKeyOf("s1", `${WORKSPACE}/a.ts`), `s1|${WORKSPACE}/a.ts`);
    assert.notEqual(sessionKeyPrefix("s1"), sessionKeyPrefix("s10"));
  });
});

describe("preflightDelivered 发送水位", () => {
  it("没记过就是 NO_DELIVERY（会话缺席也算没记过）", () => {
    assert.equal(
      deliveredOf({ id: "watermark-none" }, `${WORKSPACE}/none.ts`, WORKSPACE),
      NO_DELIVERY,
    );
    assert.equal(deliveredOf(undefined, `${WORKSPACE}/none.ts`, WORKSPACE), NO_DELIVERY);
  });

  it("记过之后按「会话|归一目标」读得到，且只认同一个目标", () => {
    noteDelivery(sessionTargetKeyOf(WATERMARK_SESSION, `${WORKSPACE}/src/hit.ts`), 12);
    assert.deepEqual(deliveredOf({ id: WATERMARK_SESSION }, "src/hit.ts", WORKSPACE), {
      refsSeq: 12,
    });
    assert.equal(deliveredOf({ id: WATERMARK_SESSION }, "src/miss.ts", WORKSPACE), NO_DELIVERY);
    assert.equal(deliveredOf({ id: "watermark-other" }, "src/hit.ts", WORKSPACE), NO_DELIVERY);
  });

  it("dropSessionLedgers 只删该会话的分片，重复调用是空操作", () => {
    noteDelivery(sessionTargetKeyOf("drop-1", `${WORKSPACE}/a.ts`), 3);
    noteDelivery(sessionTargetKeyOf("drop-10", `${WORKSPACE}/a.ts`), 4);
    dropSessionLedgers("drop-1");
    assert.equal(deliveredOf({ id: "drop-1" }, `${WORKSPACE}/a.ts`, WORKSPACE), NO_DELIVERY);
    assert.deepEqual(deliveredOf({ id: "drop-10" }, `${WORKSPACE}/a.ts`, WORKSPACE), {
      refsSeq: 4,
    });
    dropSessionLedgers("drop-1");
    assert.deepEqual(deliveredOf({ id: "drop-10" }, `${WORKSPACE}/a.ts`, WORKSPACE), {
      refsSeq: 4,
    });
  });

  it("clearDerivedLedgers 清空水位记录", () => {
    noteDelivery(sessionTargetKeyOf("clear-1", `${WORKSPACE}/a.ts`), 9);
    clearDerivedLedgers();
    assert.equal(deliveredOf({ id: "clear-1" }, `${WORKSPACE}/a.ts`, WORKSPACE), NO_DELIVERY);
  });
});

describe("projectRootOf 项目根", () => {
  it("向上找到最近一个工程标记", () => {
    const root = sandboxDir();
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, MANIFEST), "{}");
    assert.equal(projectRootOf(path.join(root, "src", "a.ts"), undefined), root);
  });

  it("整条祖先链没有标记时退到目标自己的父目录", () => {
    const outer = sandboxDir();
    const nested = path.join(outer, "nested");
    mkdirSync(nested, { recursive: true });
    assert.equal(projectRootOf(path.join(nested, "a.ts"), undefined), nested);
  });

  it("cwd 是目标的祖先时也进候选（标记仍然优先）", () => {
    const root = sandboxDir();
    mkdirSync(path.join(root, "pkg"), { recursive: true });
    writeFileSync(path.join(root, "tsconfig.json"), "{}");
    const target = path.join(root, "pkg", "a.ts");
    assert.equal(projectRootOf(target, root), root);
    assert.equal(projectRootOf(target, path.join(root, "pkg")), root);
  });
});

describe("existingLayersOf / scopeCoversLayer 层探查", () => {
  it("按声明序找实际存在的层目录，不存在的层不列", () => {
    const root = sandboxDir();
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(path.join(root, "test"));
    mkdirSync(path.join(root, "docs"));
    writeFileSync(path.join(root, MANIFEST), "{}");
    const layers = existingLayersOf(path.join(root, "src", "a.ts"), root, []);
    assert.deepEqual(layers, [
      layerOf("test", path.join(root, "test")),
      layerOf("docs", path.join(root, "docs")),
    ]);
  });

  it("追加测试目录只扩 test 层，且层名表内序先到先得", () => {
    const root = sandboxDir();
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(path.join(root, "__specs__"));
    mkdirSync(path.join(root, "tests"));
    const target = path.join(root, "src", "a.ts");
    assert.deepEqual(existingLayersOf(target, root, ["__specs__"]), [
      layerOf("test", path.join(root, "tests")),
    ]);
  });

  it("内层先命中的层不再被上层重复探测", () => {
    const root = sandboxDir();
    mkdirSync(path.join(root, "src", "sub", "test"), { recursive: true });
    mkdirSync(path.join(root, "src", "test"));
    writeFileSync(path.join(root, MANIFEST), "{}");
    const layers = existingLayersOf(path.join(root, "src", "sub", "a.ts"), root, []);
    assert.deepEqual(layers, [layerOf("test", path.join(root, "src", "sub", "test"))]);
  });

  it("同一个起点复用同一份结论，清派生记录后重算", () => {
    const root = sandboxDir();
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(path.join(root, "test"));
    const target = path.join(root, "src", "a.ts");
    const first = existingLayersOf(target, root, []);
    assert.equal(existingLayersOf(target, root, []), first);
    clearDerivedLedgers();
    const second = existingLayersOf(target, root, []);
    assert.notEqual(second, first);
    assert.deepEqual(second, first);
  });

  it("作用域必须是层的祖先或它本身；缺席 root 一律不覆盖", () => {
    const root = sandboxDir();
    mkdirSync(path.join(root, "test"));
    mkdirSync(path.join(root, "lib"));
    const layer = layerOf("test", path.join(root, "test"));
    assert.equal(scopeCoversLayer(root, layer), true);
    assert.equal(scopeCoversLayer(path.join(root, "test"), layer), true);
    assert.equal(scopeCoversLayer(path.join(root, "lib"), layer), false);
    assert.equal(scopeCoversLayer(undefined, layer), false);
  });
});

describe("签名工具面", () => {
  it("flattenSig 同时去掉转义与元字符", () => {
    assert.equal(flattenSig(String.raw`host\.ts`), "hostts");
    assert.equal(flattenSig("a[.]ts"), "ats");
    assert.equal(flattenSig("plain"), "plain");
  });

  it("sigOf 只收字符串与字符串数组，按序拼空格前缀", () => {
    assert.equal(sigOf("a", ["b", 1, "c"], 2, undefined), " a b c");
    assert.equal(sigOf(), "");
  });

  it("remember 无 callId 时用 nc:<seq> 当键（等不到成败回填的那一类）", () => {
    const map = new Map<string, number>();
    assert.equal(remember(map, "c1", 5), "c1");
    assert.equal(remember(map, undefined, 6), "nc:6");
    assert.deepEqual(
      [...map.entries()],
      [
        ["c1", 5],
        ["nc:6", 6],
      ],
    );
  });

  it("buildStems 逐级剥扩展名，最多四轮", () => {
    assert.deepEqual(buildStems("a.test.spec.ts"), ["a.test.spec", "a.test", "a"]);
    assert.deepEqual(buildStems("a.b.c.d.e.f"), ["a.b.c.d.e", "a.b.c.d", "a.b.c", "a.b"]);
    assert.deepEqual(buildStems("noext"), []);
    assert.deepEqual(buildStems(".hidden"), []);
  });

  it("sigHitsOf 认全名与足够长的词干", () => {
    const ctx = ctxOf({ targetN: `${WORKSPACE}/src/index.test.ts` });
    assert.equal(sigHitsOf(ctx, String.raw`grep index\.test\.ts`), true);
    assert.equal(sigHitsOf(ctx, "index"), true);
    assert.equal(sigHitsOf(ctx, "idx"), false);
  });

  it("短词干不顶包：MIN_STEM 以下不算命中", () => {
    const ctx = ctxOf({ targetN: `${WORKSPACE}/src/a.b.ts` });
    assert.equal(MIN_STEM, 4);
    assert.equal(sigHitsOf(ctx, "a"), false);
    assert.equal(sigHitsOf(ctx, "a.b.ts"), true);
  });

  it("isProjectScopeOf 只认目标祖先（文件自身不算），缺席一律 false", () => {
    const ctx = ctxOf();
    assert.equal(isProjectScopeOf(ctx, WORKSPACE), true);
    assert.equal(isProjectScopeOf(ctx, `${WORKSPACE}/src`), true);
    assert.equal(isProjectScopeOf(ctx, `${WORKSPACE}/lib`), false);
    assert.equal(isProjectScopeOf(ctx, ctx.targetN), false);
    assert.equal(isProjectScopeOf(ctx, undefined), false);
  });

  it("relOf 在有 cwd 且落在其内时给相对路径，否则原样", () => {
    const ctx = ctxOf();
    assert.equal(relOf(ctx, `${WORKSPACE}/src/a.ts`), "src/a.ts");
    assert.equal(relOf(ctx, "/other/a.ts"), "/other/a.ts");
    assert.equal(
      relOf(ctxOf({ cwd: undefined }), `${WORKSPACE}/src/a.ts`),
      `${WORKSPACE}/src/a.ts`,
    );
  });
});

describe("readSessionLog / deliverySeqOf", () => {
  it("没有 snapshotEvents、或返回值不是数组，都按证据不可得", () => {
    assert.equal(readSessionLog({}), undefined);
    assert.equal(readSessionLog({ snapshotEvents: 3 }), undefined);
    assert.equal(readSessionLog({ snapshotEvents: () => "nope" }), undefined);
    assert.deepEqual(readSessionLog({ snapshotEvents: () => [] }), []);
  });

  it("读取以会话为 this：成员函数里读 this.seq 有效", () => {
    const seen: (number | undefined)[] = [];
    const session: SessionLogFace = {
      seq: 2,
      snapshotEvents(this: SessionLogFace) {
        seen.push(this.seq);
        return [];
      },
    };
    assert.deepEqual(readSessionLog(session), []);
    assert.deepEqual(seen, [2]);
  });

  it("deliverySeqOf 只认 number 型 seq，其余回落 0", () => {
    assert.equal(deliverySeqOf({ seq: 7 }), 7);
    assert.equal(deliverySeqOf({ seq: 0 }), 0);
    assert.equal(deliverySeqOf({}), 0);
    // type-escape: seq 是字符串是运行期才出现的漂移载荷，类型上无从表达。
    assert.equal(deliverySeqOf({ seq: "9" as unknown as number }), 0);
  });
});

describe("ledgerRows 两条读法", () => {
  const LEDGER: ToolLedger = {
    calls: [
      { name: "grep", callId: "c1", arguments: { pattern: "a.ts" }, badArguments: false, seq: 0 },
    ],
    results: [
      { callId: "c1", isError: false, seq: 1 },
      { callId: null, isError: true, seq: 2 },
    ],
    length: 3,
    dropped: false,
  };

  it("记录读取接口给出记录时直接换算成共同形状", () => {
    const rows = ledgerRows({ id: "s-ledger" }, () => LEDGER);
    assert.deepEqual(rows, {
      calls: [record("grep", { pattern: "a.ts" }, 0, "c1")],
      results: [resultOf("c1", 1)],
      endExclusive: 3,
    });
  });

  it("记录读取接口缺席或读不到时回退全量扫描", () => {
    const session: SessionLogFace = {
      id: "s-scan",
      snapshotEvents: () => [call("c9", "grep", JSON.stringify({ pattern: "a.ts" })), result("c9")],
    };
    const readers: readonly (LedgerReader | undefined)[] = [undefined, NO_LEDGER_READER];
    for (const reader of readers) {
      const rows = ledgerRows(session, reader);
      assert.ok(rows !== undefined, "记录缺席或读不到时必须回退全量扫描");
      assert.equal(rows.calls.length, 1);
      assert.deepEqual(
        rows.calls.map((entry) => entry.name),
        ["grep"],
      );
      assert.deepEqual(rows.results, [{ callId: "c9", isError: false, seq: 1 }]);
      assert.equal(rows.endExclusive, 2, "回扫的上界是事件数组长度");
    }
  });

  it("回退扫描按调用自己的 seq 带当时 cwd，不拿进程 cwd", () => {
    const session: SessionLogFace = {
      id: "s-scan-cwd",
      header: { cwd: "/repo" },
      snapshotEvents: () => [
        call("c1", "edit", JSON.stringify({ file_path: "a.ts" })),
        result("c1"),
      ],
    };
    const rows = ledgerRows(session, undefined);
    assert.ok(rows !== undefined);
    assert.equal(rows.calls[0]?.cwd, "/repo");
    assert.equal(rows.endExclusive, 2);
  });

  it("回退扫描保留非本地环境标记（本地门禁据此跳过远端树）", () => {
    const remote = badEvent({
      type: "workspace-root/change",
      data: { cwd: "/repo/remote", environment: { id: "env-1" } },
    });
    const session: SessionLogFace = {
      id: "s-scan-remote",
      snapshotEvents: () => [
        remote,
        call("c1", "edit", JSON.stringify({ file_path: "a.ts" })),
        result("c1"),
      ],
    };
    const rows = ledgerRows(session, undefined);
    assert.ok(rows !== undefined);
    assert.equal(rows.calls[0]?.cwd, "/repo/remote");
    assert.equal(rows.calls[0].environmentId, "env-1");
  });

  it("回退扫描保留结果的稳定错误码（ABORTED 供门禁识别已派发）", () => {
    const edit = call("c1", "edit", JSON.stringify({ file_path: "a.ts" }));
    const failed = badEvent({
      type: "tool/result",
      data: {
        turn: 1,
        step: 1,
        message: {
          role: "tool",
          id: "msg:c1",
          source: { kind: "tool", callId: "c1" },
          toolCallId: "c1",
          content: [],
          isError: true,
        },
        error: { name: "ToolError", code: "ABORTED", reason: "cancelled" },
      },
    });
    const session: SessionLogFace = {
      id: "s-scan-error",
      header: { cwd: "/repo" },
      snapshotEvents: () => [edit, failed],
    };
    const rows = ledgerRows(session, undefined);
    assert.ok(rows !== undefined);
    assert.deepEqual(rows.results, [{ callId: "c1", isError: true, seq: 1, errorCode: "ABORTED" }]);
  });

  it("两条路都拿不到日志时交回 undefined（上层按不可判定降级）", () => {
    assert.equal(ledgerRows({ id: "s-none" }, undefined), undefined);
  });
});

describe("scanToolCalls 第一遍：引用面记录", () => {
  it("pattern 规则：签名命中且作用域覆盖项目时记 refs", () => {
    const ledger = scanToolCalls(
      ctxOf({ calls: [record("grep", { pattern: "a.ts", path: WORKSPACE }, 3, "c1")] }),
      [],
    );
    assert.deepEqual([...ledger.refCalls.entries()], [["c1", 3]]);
    assert.equal(ledger.narrowAdds.size, 0);
  });

  it("签名没命中文件名时什么也不记", () => {
    const ledger = scanToolCalls(
      ctxOf({ calls: [record("grep", { pattern: "unrelated", path: WORKSPACE }, 0, "c1")] }),
      [],
    );
    assert.deepEqual([...ledger.refCalls.entries()], []);
  });

  it("命中文件名但作用域是兄弟目录：不算证据，记进收窄提示", () => {
    const ledger = scanToolCalls(
      ctxOf({ calls: [record("grep", { pattern: "a.ts", path: `${WORKSPACE}/lib` }, 4, "c1")] }),
      [],
    );
    assert.deepEqual([...ledger.refCalls.entries()], []);
    assert.deepEqual([...ledger.narrowAdds], ["lib"]);
  });

  it("作用域是层目录的祖先时顺带登记该层", () => {
    const layers = [layerOf("test", `${WORKSPACE}/test`), layerOf("docs", `${WORKSPACE}/docs`)];
    const ledger = scanToolCalls(
      ctxOf({ calls: [record("grep", { pattern: "a.ts", path: WORKSPACE }, 0, "c1")] }),
      layers,
    );
    assert.deepEqual(ledger.layersByCall.get("c1"), ["test", "docs"]);
  });

  it("没覆盖任何层时不留空条目", () => {
    const layers = [layerOf("test", `${WORKSPACE}/test`)];
    const ledger = scanToolCalls(
      ctxOf({ calls: [record("grep", { pattern: "a.ts", path: `${WORKSPACE}/src` }, 0, "c1")] }),
      layers,
    );
    assert.deepEqual([...ledger.refCalls.entries()], [["c1", 0]]);
    assert.equal(ledger.layersByCall.has("c1"), false);
  });

  it("严格相对规则认 query，也认目标相对路径片段", () => {
    const byName = scanToolCalls(
      ctxOf({ calls: [record("zg_search", { query: "a.ts", root: WORKSPACE }, 1, "c1")] }),
      [],
    );
    assert.deepEqual([...byName.refCalls.entries()], [["c1", 1]]);
    const byRel = scanToolCalls(
      ctxOf({ calls: [record("zg_search", { query: "src/owner" }, 2, "c2")] }),
      [],
    );
    assert.deepEqual([...byRel.refCalls.entries()], []);
  });

  it("严格规则的 root 落在工作区之外时记收窄路径", () => {
    const ledger = scanToolCalls(
      ctxOf({ calls: [record("zg_search", { query: "a.ts", root: "/outside" }, 5, "c1")] }),
      [],
    );
    assert.deepEqual([...ledger.refCalls.entries()], []);
    assert.deepEqual([...ledger.narrowAdds], ["/outside"]);
  });

  it("坏参数调用整条跳过；名单外的工具不参与", () => {
    const ledger = scanToolCalls(
      ctxOf({
        calls: [
          record("grep", { pattern: "a.ts", path: WORKSPACE }, 0, "c1", true),
          record("bash", { command: "grep a.ts" }, 1, "c2"),
        ],
      }),
      [],
    );
    assert.deepEqual([...ledger.refCalls.entries()], []);
  });

  it("命中文件名且作用域缺席时按会话 cwd 记证据（官方检索工具默认搜工作区）", () => {
    const ledger = scanToolCalls(
      ctxOf({ calls: [record("grep", { pattern: "a.ts" }, 0, "c1")] }),
      [],
    );
    assert.deepEqual([...ledger.refCalls.entries()], [["c1", 0]]);
    assert.equal(ledger.narrowAdds.size, 0);
  });

  it("作用域与会话目录都不可定位时只跳过，不记收窄提示", () => {
    const ledger = scanToolCalls(
      ctxOf({ cwd: undefined, calls: [record("grep", { pattern: "a.ts" }, 0, "c1")] }),
      [],
    );
    assert.deepEqual([...ledger.refCalls.entries()], []);
    assert.equal(ledger.narrowAdds.size, 0);
  });

  it("没有 callId 的调用用 nc:<seq> 占位（等不到成败回填）", () => {
    const ledger = scanToolCalls(
      ctxOf({ calls: [record("grep", { pattern: "a.ts", path: WORKSPACE }, 8, undefined)] }),
      [],
    );
    assert.deepEqual([...ledger.refCalls.entries()], [["nc:8", 8]]);
  });
});

describe("scanToolCalls 的签名读法", () => {
  it("pattern 规则的签名读 pattern / include，作用域接受 file_path 回退", () => {
    const ledger = scanToolCalls(
      ctxOf({
        calls: [
          record("glob", { include: "**/a.ts", path: WORKSPACE }, 0, "c1"),
          record("grep", { pattern: "a.ts", file_path: WORKSPACE }, 1, "c2"),
        ],
      }),
      [],
    );
    assert.deepEqual(
      [...ledger.refCalls.entries()],
      [
        ["c1", 0],
        ["c2", 1],
      ],
    );
  });

  it("严格规则的签名也读 fts / vector 两个字段", () => {
    const ledger = scanToolCalls(
      ctxOf({
        calls: [
          record("zg_search", { fts: "a.ts", root: WORKSPACE }, 0, "c1"),
          record("zg_search", { vector: ["a.ts"], root: WORKSPACE }, 1, "c2"),
        ],
      }),
      [],
    );
    assert.deepEqual(
      [...ledger.refCalls.entries()],
      [
        ["c1", 0],
        ["c2", 1],
      ],
    );
  });
});

describe("resolveResultLedger 第二遍：成败回填", () => {
  it("成功结果给 refs，并把它覆盖的层一并记上", () => {
    const calls = [record("grep", { pattern: "a.ts", path: WORKSPACE }, 0, "c1")];
    const layers = [layerOf("test", `${WORKSPACE}/test`)];
    const ctx = ctxOf({ calls, results: [resultOf("c1", 1)] });
    const resolved = resolveResultLedger(ctx, scanToolCalls(ctx, layers));
    assert.equal(resolved.refsSeq, 0);
    assert.equal(resolved.refsFailed, false);
    assert.deepEqual([...resolved.layerSeq.entries()], [["test", 0]]);
  });

  it("失败结果置 refsFailed 且不给 refs（被拒掉的检索没有产出）", () => {
    const ctx = ctxOf({
      calls: [record("grep", { pattern: "a.ts", path: WORKSPACE }, 0, "c1")],
      results: [resultOf("c1", 1, true)],
    });
    const resolved = resolveResultLedger(ctx, scanToolCalls(ctx, []));
    assert.equal(resolved.refsSeq, -1);
    assert.equal(resolved.refsFailed, true);
  });

  it("一次成功一次失败：失败那条只置标志，成功那条仍算证据", () => {
    const ctx = ctxOf({
      calls: [
        record("grep", { pattern: "a.ts", path: WORKSPACE }, 0, "c1"),
        record("grep", { pattern: "a.ts", path: `${WORKSPACE}/src` }, 1, "c2"),
      ],
      results: [resultOf("c1", 2), resultOf("c2", 3, true)],
    });
    const resolved = resolveResultLedger(ctx, scanToolCalls(ctx, []));
    assert.equal(resolved.refsSeq, 0);
    assert.equal(resolved.refsFailed, true);
  });

  it("结果配不到检索记录时两条分支都不改状态", () => {
    const ctx = ctxOf({
      results: [resultOf("ghost", 1, true), resultOf("ghost2", 2)],
    });
    const resolved = resolveResultLedger(ctx, scanToolCalls(ctx, []));
    assert.equal(resolved.refsSeq, -1);
    assert.equal(resolved.refsFailed, false);
    assert.equal(resolved.layerSeq.size, 0);
  });

  it("没有配到结果的调用（含 nc: 占位）永远不算证据", () => {
    const ctx = ctxOf({
      calls: [record("grep", { pattern: "a.ts", path: WORKSPACE }, 0, undefined)],
    });
    const resolved = resolveResultLedger(ctx, scanToolCalls(ctx, []));
    assert.equal(resolved.refsSeq, -1);
    assert.equal(resolved.refsFailed, false);
  });
});

describe("assembleGaps 缺项组装", () => {
  it("low 档不要求引用面，也不要求层", () => {
    const out = assembleGaps(ctxOf(), gapInput({ tier: "low" }));
    assert.deepEqual(out.gaps, []);
    assert.equal(out.determinate, true);
    assert.deepEqual(out.ctx, {
      targetName: "a.ts",
      searchPath: WORKSPACE,
      searchPolicy: POLICY,
    });
  });

  it("mid 档只判引用面；已有成功检索则收进 done", () => {
    assert.deepEqual(assembleGaps(ctxOf(), gapInput()).gaps, [{ need: "refs", why: "never" }]);
    const ok = assembleGaps(ctxOf(), gapInput({ refsSeq: 3 }));
    assert.deepEqual(ok.gaps, []);
    assert.deepEqual(ok.done, ["refs"]);
  });

  it("a 面发送过的水位同样算 refs 已满足", () => {
    const ok = assembleGaps(ctxOf(), gapInput({ delivered: { refsSeq: 0 } }));
    assert.deepEqual(ok.done, ["refs"]);
  });

  it("成因优先级：收窄路径 > 失败 > 从未；只有收窄带位置提示", () => {
    const narrow = assembleGaps(
      ctxOf(),
      gapInput({ narrowAdds: new Set(["lib", "src/other"]), refsFailed: true }),
    );
    assert.deepEqual(narrow.gaps, [
      {
        need: "refs",
        why: "narrow",
        hint: "你此前落在 lib、src/other 的检索只覆盖局部，看不到引用面",
      },
    ]);
    assert.deepEqual(assembleGaps(ctxOf(), gapInput({ refsFailed: true })).gaps, [
      { need: "refs", why: "failed" },
    ]);
  });

  it("收窄提示最多列三条", () => {
    const out = assembleGaps(ctxOf(), gapInput({ narrowAdds: new Set(["a", "b", "c", "d"]) }));
    assert.deepEqual(out.gaps, [
      { need: "refs", why: "narrow", hint: "你此前落在 a、b、c 的检索只覆盖局部，看不到引用面" },
    ]);
  });

  it("high 档逐层判：覆盖到的进 done，没覆盖的带层目录提示", () => {
    const layers = [layerOf("test", `${WORKSPACE}/test`), layerOf("docs", `${WORKSPACE}/docs`)];
    const out = assembleGaps(
      ctxOf(),
      gapInput({ tier: "high", refsSeq: 0, layers, layerSeq: new Map([["test", 0]]) }),
    );
    assert.deepEqual(out.gaps, [{ need: "docs", why: "never", hint: "层目录：docs" }]);
    assert.deepEqual(out.done, ["refs", "test"]);
  });

  it("refs 死锁那一形不再要求引用面（名单只剩严格规则且目标在工作区外）", () => {
    const deadlock = assembleGaps(ctxOf({ cwd: "/elsewhere", refPolicy: STRICT_ONLY }), gapInput());
    assert.deepEqual(deadlock.gaps, []);
    // cwd 未知时判不出"工作区之外"，不能按死锁免掉引用面（那会在未知目录上直接放行）。
    const outside = assembleGaps(ctxOf({ cwd: undefined, refPolicy: STRICT_ONLY }), gapInput());
    assert.deepEqual(outside.gaps, [{ need: "refs", why: "never" }]);
    const satisfiable = assembleGaps(ctxOf({ refPolicy: STRICT_ONLY }), gapInput());
    assert.deepEqual(satisfiable.gaps, [{ need: "refs", why: "never" }]);
  });

  it("新建标记原样带出", () => {
    assert.equal(assembleGaps(ctxOf(), gapInput({ newFile: true })).newFile, true);
  });
});

describe("refsUnsatisfiable 死锁判据", () => {
  it("只剩严格规则 + 已知 cwd 且目标在工作区外：不可满足", () => {
    assert.equal(refsUnsatisfiable(STRICT_ONLY, undefined, `${WORKSPACE}/src/a.ts`), false);
    assert.equal(refsUnsatisfiable(STRICT_ONLY, "/elsewhere", `${WORKSPACE}/src/a.ts`), true);
  });

  it("cwd 是目标祖先时仍可满足", () => {
    assert.equal(refsUnsatisfiable(STRICT_ONLY, WORKSPACE, `${WORKSPACE}/src/a.ts`), false);
  });

  it("名单里有 pattern 工具或严格名单为空时都不算死锁", () => {
    assert.equal(refsUnsatisfiable(POLICY, undefined, `${WORKSPACE}/src/a.ts`), false);
    assert.equal(
      refsUnsatisfiable(refSearchPolicyOf(["grep"], []), undefined, `${WORKSPACE}/a.ts`),
      false,
    );
  });
});

describe("callPathsOf / callPathOf 目标路径声明", () => {
  it("写类工具走 editTargetPath 的键形（file_path 优先，兼容 path）", () => {
    assert.deepEqual(callPathsOf("edit", { file_path: "a.ts", path: "b.ts" }), ["a.ts"]);
    assert.deepEqual(callPathsOf("write", { path: "b.ts" }), ["b.ts"]);
  });

  it("apply_patch 是多目标工具：不在单目标键形里，但吃数组键", () => {
    assert.deepEqual(callPathsOf("apply_patch", { paths: ["a.ts", "b.ts"] }), ["a.ts", "b.ts"]);
  });

  it("str_replace_editor 只认 path（view 是只读，不算目标）", () => {
    assert.deepEqual(callPathsOf("str_replace_editor", { path: "a.ts" }), ["a.ts"]);
    assert.deepEqual(callPathsOf("str_replace_editor", { path: "a.ts", command: "view" }), [
      "a.ts",
    ]);
  });

  it("读取类工具补齐 file_path / path 双键宽容", () => {
    assert.deepEqual(callPathsOf("read", { path: "a.ts" }), ["a.ts"]);
    assert.deepEqual(callPathsOf("read", { file_path: "a.ts" }), ["a.ts"]);
  });

  it("数组键去重且丢空串 / 非字符串", () => {
    assert.deepEqual(
      callPathsOf("read_multiple_files", {
        file_path: "a.ts",
        paths: ["a.ts", "", 3, "b.ts"],
        file_paths: ["b.ts", "c.ts"],
        filePaths: ["d.ts"],
      }),
      ["a.ts", "b.ts", "c.ts", "d.ts"],
    );
  });

  it("没有目标时交回空数组 / undefined", () => {
    assert.deepEqual(callPathsOf("read", {}), []);
    assert.deepEqual(callPathsOf("read", { path: "" }), []);
    assert.equal(callPathOf("read", {}), undefined);
    assert.equal(callPathOf("read", { path: "a.ts" }), "a.ts");
  });
});

describe("buildEvalContext 只读评估环境", () => {
  const GATING = { cwd: WORKSPACE, refPolicy: POLICY, messages: ZH, ledger: undefined };

  it("会话缺席或取证不可得都交回 undefined", () => {
    assert.equal(buildEvalContext(undefined, "a.ts", GATING), undefined);
    assert.equal(buildEvalContext({ id: "no-log" }, "a.ts", GATING), undefined);
  });

  it("归一目标、剥 basename、备好 stems 与 norm", () => {
    const ctx = buildEvalContext(
      { id: "build-ctx", snapshotEvents: () => [] },
      "src/owner.test.ts",
      GATING,
    );
    assert.ok(ctx !== undefined, "会话有日志时评估环境必须建出来");
    assert.equal(ctx.targetN, `${WORKSPACE}/src/owner.test.ts`);
    assert.equal(ctx.base, "owner.test.ts");
    assert.deepEqual(ctx.stems, ["owner.test", "owner"]);
    assert.equal(ctx.norm("src/a.ts"), `${WORKSPACE}/src/a.ts`);
    assert.equal(ctx.norm(""), undefined);
    assert.equal(ctx.norm(3), undefined);
    assert.equal(ctx.refPolicy, POLICY);
    assert.equal(ctx.messages, ZH);
  });

  it("cwd 缺席时相对目标原样保留", () => {
    const ctx = buildEvalContext({ id: "build-ctx-2", snapshotEvents: () => [] }, "a.ts", {
      ...GATING,
      cwd: undefined,
    });
    assert.ok(ctx !== undefined, "会话有日志时评估环境必须建出来");
    assert.equal(ctx.targetN, "a.ts");
    assert.equal(ctx.norm("b.ts"), "b.ts");
  });
});

describe("evidenceFor 端到端结算", () => {
  it("会话拿不到日志时按不可判定降级，并把 A 面水位带出来", () => {
    const blind = evidenceFor(undefined, "a.ts", false, gatingOf());
    assert.equal(blind.determinate, false);
    assert.deepEqual(blind.gaps, [{ need: "refs", why: "never" }]);
    noteDelivery(sessionTargetKeyOf("ev-blind", `${WORKSPACE}/a.ts`), 2);
    const delivered = evidenceFor({ id: "ev-blind" }, "a.ts", false, gatingOf());
    assert.equal(delivered.determinate, false);
    assert.deepEqual(delivered.gaps, []);
    assert.deepEqual(delivered.done, ["refs"]);
  });

  it("真目录：层探测 + 检索结算一起出缺项", () => {
    const root = sandboxDir();
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(path.join(root, "test"));
    mkdirSync(path.join(root, "docs"));
    writeFileSync(path.join(root, MANIFEST), "{}");
    const target = path.join(root, "src", "a.ts");
    const session: SessionLogFace = {
      id: "ev-1",
      seq: 4,
      snapshotEvents: () => [
        call("g1", "grep", JSON.stringify({ pattern: "a.ts", path: root })),
        result("g1"),
      ],
    };
    const out = evidenceFor(session, target, false, gatingOf({ cwd: root }));
    // 项目根级检索同时覆盖 test 与 docs 两层的目录。
    assert.deepEqual(out.done, ["refs", "test", "docs"]);
    assert.deepEqual(out.gaps, []);
    assert.equal(out.determinate, true);
    assert.equal(out.newFile, false);
    assert.equal(out.ctx?.targetName, "a.ts");
  });

  it("一次检索都没有时，引用面与每一条存在的层都算缺项", () => {
    const root = sandboxDir();
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(path.join(root, "test"));
    mkdirSync(path.join(root, "e2e"));
    writeFileSync(path.join(root, MANIFEST), "{}");
    const session: SessionLogFace = { id: "ev-empty", snapshotEvents: () => [] };
    const out = evidenceFor(
      session,
      path.join(root, "src", "a.ts"),
      false,
      gatingOf({ cwd: root }),
    );
    assert.deepEqual(out.done, []);
    assert.deepEqual(out.gaps, [
      { need: "refs", why: "never" },
      { need: "test", why: "never", hint: "层目录：test" },
      { need: "e2e", why: "never", hint: "层目录：e2e" },
    ]);
  });

  it("mid 档不判层（只判引用面）", () => {
    const root = sandboxDir();
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(path.join(root, "test"));
    writeFileSync(path.join(root, MANIFEST), "{}");
    const session: SessionLogFace = { id: "ev-mid", snapshotEvents: () => [] };
    const out = evidenceFor(
      session,
      path.join(root, "src", "a.ts"),
      false,
      gatingOf({ cwd: root, tier: "mid" }),
    );
    assert.deepEqual(out.gaps, [{ need: "refs", why: "never" }]);
  });

  it("目标确凿不存在且本次能创建 → 新建豁免；能创建但已存在不算新建", () => {
    const root = sandboxDir();
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, MANIFEST), "{}");
    const session: SessionLogFace = { id: "ev-new", snapshotEvents: () => [] };
    const fresh = evidenceFor(
      session,
      path.join(root, "src", "brand.ts"),
      true,
      gatingOf({ cwd: root, tier: "mid" }),
    );
    assert.equal(fresh.newFile, true);
    writeFileSync(path.join(root, "src", "brand.ts"), "");
    const existing = evidenceFor(
      session,
      path.join(root, "src", "brand.ts"),
      true,
      gatingOf({ cwd: root, tier: "mid" }),
    );
    assert.equal(existing.newFile, false);
    const notCreatable = evidenceFor(
      session,
      path.join(root, "src", "other.ts"),
      false,
      gatingOf({ cwd: root, tier: "mid" }),
    );
    assert.equal(notCreatable.newFile, false);
  });

  it("记录读取接口给出记录时不再扫会话日志", () => {
    const root = sandboxDir();
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, MANIFEST), "{}");
    const ledger = {
      calls: [
        {
          name: "grep",
          callId: "g1",
          arguments: { pattern: "a.ts", path: root },
          badArguments: false,
          seq: 0,
        },
      ],
      results: [{ callId: "g1", isError: false, seq: 1 }],
      length: 2,
      dropped: false,
    };
    const session: SessionLogFace = {
      id: "ev-2",
      snapshotEvents: () => {
        throw new Error("记录在位时不该扫全量日志");
      },
    };
    const out = evidenceFor(
      session,
      path.join(root, "src", "a.ts"),
      false,
      gatingOf({ cwd: root, tier: "mid", ledger: () => ledger }),
    );
    assert.deepEqual(out.done, ["refs"]);
  });
});
