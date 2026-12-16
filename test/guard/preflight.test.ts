// test/guard/preflight.test.ts —— 引用扫描的**有界性与完成度语义**。
//
// 这个文件不测"扫得准不准"（那由真实临时目录在集成层钉），只测三件容易静默坏掉的事：
//   1. 每一处预算都真的生效（文件 / 目录 / 命中数 / 单文件字节），且生效时 `complete`
//      会变成 false——预算不计入完成度的话，文案就会在"只扫了一小片"时说全称结论；
//   2. `scanned` 只数真读过正文的文件（隔离 / 超大 / 二进制 / 读不动都不算），
//      否则 `RefScan` 的契约是假的；
//   3. 渲染出来的每一句话都能被"它到底覆盖了什么"解释，不再多说一个字。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";

import {
  PREFLIGHT_MAX_DIRS,
  PREFLIGHT_MAX_FILES,
  PREFLIGHT_MAX_FINDINGS,
  PREFLIGHT_MAX_BYTES,
  ancestorLevelsOf,
  refsCreditable,
  renderAttach,
  renderRefsBlock,
  scanReferences,
  targetVersionOf,
} from "../../lib/guard/preflight.ts";
import type { PreflightFs, RefScan } from "../../lib/guard/preflight.ts";
import { MESSAGES } from "../../lib/guard/messages.ts";
import type { FileSystem, FsPathInfo, FsTarget, FsVersion } from "@deepseek-ai/dsh-fs";

const MESSAGES_ZH = MESSAGES.zh;

/** 一句能命中的正文：多处用例共用，抽出来是为了让「同一字面量重复三次」这件事消失
 *  （`sonarjs(no-duplicate-string)` 的判据就是这个）。 */
const HIT_TEXT = "import x from './target';";

/** 根路径走原生 path：生产代码用 `path.join` 拼条目，Windows 上会是反斜杠形式。 */
const ROOT = path.resolve("/w");

/** 造一份最小可渲染的扫描结果（两处 describe 共用：案例只覆盖自己关心的位）。
 *  放模块级而不是各自的 describe 里，因为两处同形会同时踩
 *  `sonarjs(no-identical-functions)` 与 `unicorn(consistent-function-scoping)`。 */
const TARGET_N = path.join(ROOT, "target.ts");
const SUB_INNER = "sub/inner.ts";

const scanOf = (over: Partial<RefScan> = {}): RefScan => ({
  root: ROOT,
  scanned: 3,
  findings: [],
  complete: true,
  hitsCapped: false,
  quarantined: 0,
  dirs: [""],
  unread: [],
  unreadNotQuarantined: [],
  ...over,
});

/** 假文件系统的一个条目：`name` 是相对根的名字，`size` 用于触发超大分支。 */
interface FakeEntry {
  readonly name: string;
  readonly kind: "file" | "directory";
  readonly size?: number;
  readonly text?: string;
  /** `true` = 这份读不动（`readByteRange` 抛）。 */
  readonly unreadable?: boolean;
}

/** 假文件系统的形状：`root` 下平铺若干条目（不分层——分层遍历由 `ancestorLevelsOf`
 *  的纯函数用例单独钉，这里只需要"一堆候选"这一个形状）。 */
interface FakeTree {
  readonly root: string;
  readonly entries: readonly FakeEntry[];
}

/** 把路径折成 target 的字符串身份（本包不解析 target，只把它当不透明句柄用）。
 *  FsTarget 是后端给的不透明句柄，夹具里它就是一个路径字符串；类型层没有办法把 string 说成 FsTarget。 */
// type-escape: 不透明句柄只能经 unknown 收一次，这是假对象夹具的固有形状。
const targetOf = (value: string): FsTarget => value as unknown as FsTarget;

/** 造一个假 `PreflightFs`：只实现本包真用到的那几位，其余结构上不存在。
 *  `resolve` 一律成功（路径就是身份），`lstat` 按 `entries` 报告类型与体积。 */
function fakeFs(tree: FakeTree): PreflightFs {
  /** 夹具键必须跟生产代码一样走原生 `path.join`：手拼 `/` 在 Windows 上会变成另一个路径。 */
  const fullPathOf = (name: string): string => path.join(tree.root, name);
  const entryOf = (value: string): FakeEntry | undefined =>
    tree.entries.find((entry) => fullPathOf(entry.name) === value);

  const fs = {
    resolve: (value: string) => Promise.resolve(targetOf(value)),
    // type-escape: 同上——FsVersion 是后端的不透明版本位，夹具只需要一个稳定标量冒充它。
    stat: () => Promise.resolve({ version: "v1" as unknown as FsVersion }),
    lstat: (value: string): Promise<FsPathInfo | undefined> => {
      const found = entryOf(value);
      if (found === undefined) {
        return Promise.resolve(undefined);
      }
      // FsPathInfo 的字段由宿主后端定义，夹具只填本包真读的 type/size 两位，其余结构上不存在。
      // type-escape: 残缺结构经 unknown 收成目标类型，TS 不允许少填。
      return Promise.resolve({
        type: found.kind,
        size: found.size,
      } as unknown as FsPathInfo);
    },
    listDir: (target: FsTarget) => {
      // type-escape: 反方向——把夹具自己造的不透明句柄读回它本来就是的那个路径字符串。
      const base = target as unknown as string;
      const children = tree.entries.flatMap((entry) => {
        const full = fullPathOf(entry.name);
        const rest = path.relative(base, full);
        if (rest.length === 0 || rest.startsWith("..") || path.isAbsolute(rest)) {
          return [];
        }
        if (rest.includes(path.sep)) {
          return [];
        }
        return [{ name: rest, type: entry.kind, size: entry.size, target: targetOf(full) }];
      });
      return Promise.resolve(children);
    },
    readByteRange: (target: FsTarget) => {
      // type-escape: 同上一处的反方向读回。
      const found = entryOf(target as unknown as string);
      if (found?.unreadable === true) {
        return Promise.reject(new Error("EACCES"));
      }
      return Promise.resolve(new TextEncoder().encode(found?.text ?? ""));
    },
    // type-escape: 后端交回的展示用路径就是夹具里那个字符串本身。
    processPath: (target: FsTarget) => target as unknown as string,
  };
  // 夹具只实现本包真用到的那几位（resolve/stat/lstat/listDir/readByteRange/processPath）。
  // type-escape: 其余成员结构上不存在，要冒充整个接口只能经 unknown 收一次。
  return fs as unknown as PreflightFs;
}

/** 一次扫描的统一入口（默认很宽的预算，案例只改自己关心的那一位）。 */
const scanWith = (
  tree: FakeTree,
  over: Partial<Parameters<typeof scanReferences>[0]> = {},
): Promise<RefScan | undefined> =>
  scanReferences({
    targetN: path.join(tree.root, "target.ts"),
    root: tree.root,
    needles: ["target"],
    signal: new AbortController().signal,
    fs: fakeFs(tree),
    ...over,
  });

describe("scanReferences：引用命中与相对路径", () => {
  it("报出文件相对根的名字与 1 起行号，目标自身不进结果", async () => {
    const scan = await scanWith({
      root: ROOT,
      entries: [
        { name: "target.ts", kind: "file", text: "export const x = 1;" },
        {
          name: "user.ts",
          kind: "file",
          text: "import a from './x';\nimport b from './target';\n",
        },
      ],
    });
    assert.ok(scan !== undefined);
    assert.deepEqual(
      scan.findings.map((finding) => [finding.file, finding.line]),
      [["user.ts", 2]],
      "目标自身（target.ts）不算引用者",
    );
    assert.equal(scan.complete, true);
    assert.equal(scan.scanned, 1, "只有 user.ts 读了正文");
  });

  it("命中行的首尾空白被压掉、超长行按上限截断", async () => {
    const long = `${" ".repeat(4)}import z from './target' ${"y".repeat(400)}`;
    const scan = await scanWith({
      root: ROOT,
      entries: [{ name: "a.ts", kind: "file", text: long }],
    });
    assert.ok(scan !== undefined);
    assert.equal(scan.findings.length, 1);
    const [hit] = scan.findings;
    assert.ok(hit !== undefined);
    assert.ok(!hit.text.startsWith(" "), "首部空白已压掉");
    assert.ok(hit.text.length <= 200, "单行截断到上限");
  });
});

describe("scanReferences：预算生效时 complete 必须变 false", () => {
  it("文件数达上限后停下，已完成的那份仍被读出", async () => {
    const entries = Array.from({ length: PREFLIGHT_MAX_FILES + 10 }, (_unused, index) => ({
      name: `f${index}.ts`,
      kind: "file" as const,
      text: "no hit here",
    }));
    const scan = await scanWith({ root: ROOT, entries });
    assert.ok(scan !== undefined);
    assert.equal(scan.complete, false, "预算截断 ⇒ 不能给全称结论");
    assert.equal(scan.scanned, PREFLIGHT_MAX_FILES);
  });

  it("单层条目超过队列上界时当场截图，不再入队", async () => {
    const entries = Array.from({ length: PREFLIGHT_MAX_FILES * 2 + 100 }, (_unused, index) => ({
      name: `q${index}.ts`,
      kind: "file" as const,
      text: "no hit here",
    }));
    const scan = await scanWith({ root: ROOT, entries });
    assert.ok(scan !== undefined);
    assert.equal(scan.complete, false);
    assert.equal(scan.scanned, 0, "队列满了就不再往下走");
  });

  it("根路径解析失败时把异常交给调用方，不吞成空扫描", async () => {
    const tree: FakeTree = { root: ROOT, entries: [] };
    await assert.rejects(
      scanWith(tree, {
        fs: {
          ...fakeFs(tree),
          resolve: () => Promise.reject(new Error("resolve boom")),
        },
      }),
      /resolve boom/u,
    );
  });

  it("命中数达上限时只列前 N 处，且 hitsCapped 置位（遍历本身扫完了）", async () => {
    const hits = Array.from({ length: PREFLIGHT_MAX_FINDINGS + 5 }, (_unused, index) => ({
      name: `h${index}.ts`,
      kind: "file" as const,
      text: HIT_TEXT,
    }));
    const scan = await scanWith({ root: ROOT, entries: hits });
    assert.ok(scan !== undefined);
    assert.equal(scan.findings.length, PREFLIGHT_MAX_FINDINGS);
    assert.equal(scan.hitsCapped, true);
    assert.equal(scan.complete, true, "命中截断不影响遍历完整性");
  });

  it("超出单文件字节上限的条目被跳过并记入 unread，不消耗 scanned", async () => {
    const scan = await scanWith({
      root: ROOT,
      entries: [
        { name: "big.ts", kind: "file", size: PREFLIGHT_MAX_BYTES + 1, text: "target" },
        { name: "small.ts", kind: "file", text: "target" },
      ],
    });
    assert.ok(scan !== undefined);
    assert.deepEqual(scan.unread, ["big.ts"]);
    assert.deepEqual(scan.unreadNotQuarantined, ["big.ts"]);
    assert.equal(scan.scanned, 1, "只有 small.ts 真读过");
  });

  it("读不动（抛错）的条目记入 unread 并让 complete 变 false", async () => {
    const scan = await scanWith({
      root: ROOT,
      entries: [
        { name: "denied.ts", kind: "file", unreadable: true },
        { name: "ok.ts", kind: "file", text: "target" },
      ],
    });
    assert.ok(scan !== undefined);
    assert.deepEqual(scan.unread, ["denied.ts"]);
    assert.equal(scan.complete, false);
  });

  it("二进制（含 NUL）算「没读成正文」，但不影响遍历完整性", async () => {
    const scan = await scanWith({
      root: ROOT,
      entries: [{ name: "blob.bin", kind: "file", text: "a\u0000b" }],
    });
    assert.ok(scan !== undefined);
    assert.deepEqual(scan.unreadNotQuarantined, ["blob.bin"]);
    assert.equal(scan.scanned, 0);
  });
});

describe("scanReferences：凭据面隔离的份数单独记录", () => {
  it("命中隔离判据的文件整份不读，但遍历仍是 complete", async () => {
    const scan = await scanWith(
      {
        root: ROOT,
        entries: [
          { name: ".env", kind: "file", text: "TOKEN=target" },
          { name: "user.ts", kind: "file", text: HIT_TEXT },
        ],
      },
      { isQuarantined: (file) => file.endsWith(".env") },
    );
    assert.ok(scan !== undefined);
    assert.equal(scan.quarantined, 1);
    assert.deepEqual(scan.unread, [".env"], "隔离的也进 unread");
    assert.deepEqual(scan.unreadNotQuarantined, [], "但它不算「看了没读到」");
    assert.equal(scan.complete, true);
    assert.equal(scan.findings.length, 1, "隔离文件里的命中不得出现在结果里");
  });

  it("缺省不隔离任何文件", async () => {
    const scan = await scanWith({
      root: ROOT,
      entries: [{ name: ".env", kind: "file", text: "TOKEN=target" }],
    });
    assert.ok(scan !== undefined);
    assert.equal(scan.quarantined, 0);
  });
});

describe("scanReferences：取消与列不出来", () => {
  it("signal 已取消的扫描返回 undefined（整趟放弃，不给半份证据）", async () => {
    const controller = new AbortController();
    controller.abort();
    const scan = await scanWith(
      { root: ROOT, entries: [{ name: "a.ts", kind: "file", text: "target" }] },
      { signal: controller.signal },
    );
    assert.equal(scan, undefined);
  });

  it("某一层列不出来 → complete 为 false，但其余层照走", async () => {
    const base = fakeFs({
      root: ROOT,
      entries: [{ name: "ok.ts", kind: "file", text: HIT_TEXT }],
    });
    // 只换一位造「列不出来」的变异体，其余成员沿用 base，整体仍要冒充 PreflightFs；
    // type-escape: 逃逸节点是下面这个对象字面量，理由必须紧邻它的上一行。
    const fsWithBrokenList = {
      ...base,
      listDir: () => Promise.reject(new Error("ELOOP")),
    } as unknown as PreflightFs;
    const scan = await scanReferences({
      targetN: TARGET_N,
      root: ROOT,
      needles: ["target"],
      signal: new AbortController().signal,
      fs: fsWithBrokenList,
    });
    assert.ok(scan !== undefined);
    assert.equal(scan.complete, false);
    assert.deepEqual(scan.dirs, [""], "根目录本身仍被展开过一次");
  });

  it("不跟软链：lstat 报 symlink 的子项不进队列", async () => {
    const base = fakeFs({
      root: ROOT,
      entries: [{ name: "link.ts", kind: "file", text: "target" }],
    });
    // type-escape: 只换 lstat 一位造「软链」的变异体，其余成员沿用 base，整体仍要冒充 PreflightFs。
    const fsWithSymlink = {
      ...base,
      // type-escape: FsPathInfo 只填 type 一位；夹具要证明的正是「symlink 不进队列」，其余字段无关。
      lstat: () => Promise.resolve({ type: "symlink" } as unknown as FsPathInfo),
    } as unknown as PreflightFs;
    const scan = await scanReferences({
      targetN: TARGET_N,
      root: ROOT,
      needles: ["target"],
      signal: new AbortController().signal,
      fs: fsWithSymlink,
    });
    assert.ok(scan !== undefined);
    assert.deepEqual(scan.findings, []);
    assert.equal(scan.scanned, 0);
  });
});

describe("scanReferences：目录层级与预算边界", () => {
  it("点开头的目录整棵跳过，普通目录照常下钻", async () => {
    const scan = await scanWith({
      root: ROOT,
      entries: [
        { name: "sub", kind: "directory" },
        { name: SUB_INNER, kind: "file", text: HIT_TEXT },
        { name: ".git", kind: "directory" },
        { name: ".git/config", kind: "file", text: "target" },
      ],
    });
    assert.ok(scan !== undefined);
    assert.deepEqual(
      scan.findings.map((finding) => finding.file),
      [SUB_INNER],
      "点开头的目录不进结果",
    );
    assert.deepEqual(scan.dirs, ["", "sub"]);
  });

  it("上层已经展开过的目录不重走", async () => {
    const scan = await scanWith(
      {
        root: ROOT,
        entries: [
          { name: "sub", kind: "directory" },
          { name: SUB_INNER, kind: "file", text: HIT_TEXT },
        ],
      },
      { targetN: path.join(ROOT, "sub", "target.ts") },
    );
    assert.ok(scan !== undefined);
    assert.deepEqual(scan.dirs, ["sub", ""], "自下而上走完后上层不再重走子目录");
    assert.equal(scan.scanned, 1, "同一份文件不会被扫两次");
  });

  it("目录数达上限时停在当前层并标未完成", async () => {
    const entries = Array.from({ length: PREFLIGHT_MAX_DIRS }, (_unused, index) => ({
      name: `d${index}`,
      kind: "directory" as const,
    }));
    const scan = await scanWith({ root: ROOT, entries });
    assert.ok(scan !== undefined);
    assert.equal(scan.complete, false);
    assert.equal(scan.dirs.length, PREFLIGHT_MAX_DIRS);
  });

  it("刚展开到上限的那一层不再列子项", async () => {
    const entries = [
      ...Array.from({ length: PREFLIGHT_MAX_DIRS - 1 }, (_unused, index) => ({
        name: `d${index}`,
        kind: "directory" as const,
      })),
      { name: `d${PREFLIGHT_MAX_DIRS - 2}`, kind: "directory" as const },
      { name: `d${PREFLIGHT_MAX_DIRS - 2}/inner.ts`, kind: "file" as const, text: HIT_TEXT },
    ];
    const scan = await scanWith({ root: ROOT, entries });
    assert.ok(scan !== undefined);
    assert.equal(scan.complete, false);
    assert.deepEqual(scan.findings, [], "上限层的子项没有进结果");
  });

  it("每一层解析失败时不再往上走", async () => {
    const base = fakeFs({ root: ROOT, entries: [] });
    // 只换 resolve 一位造「深层解析失败」的变异体，其余成员沿用 base。
    const fsWithBrokenResolve: PreflightFs = {
      ...base,
      resolve: (value: string): Promise<FsTarget> =>
        value === ROOT ? Promise.resolve(targetOf(ROOT)) : Promise.reject(new Error("ENOENT")),
    };
    const scan = await scanReferences({
      targetN: path.join(ROOT, "sub", "target.ts"),
      root: ROOT,
      needles: ["target"],
      signal: new AbortController().signal,
      fs: fsWithBrokenResolve,
    });
    assert.ok(scan !== undefined);
    assert.equal(scan.complete, false);
    assert.deepEqual(scan.dirs, [], "这一层没走成，不做「已扫过」记录");
  });

  it("lstat 抛错时按「这层没扫完」处理", async () => {
    const base = fakeFs({ root: ROOT, entries: [{ name: "a.ts", kind: "file", text: HIT_TEXT }] });
    // type-escape: 只换 lstat 一位造「探不到条目」的变异体，其余成员沿用 base，整体仍要冒充 PreflightFs。
    const fsWithBrokenLstat = {
      ...base,
      lstat: () => Promise.reject(new Error("EIO")),
    } as unknown as PreflightFs;
    const scan = await scanReferences({
      targetN: TARGET_N,
      root: ROOT,
      needles: ["target"],
      signal: new AbortController().signal,
      fs: fsWithBrokenLstat,
    });
    assert.ok(scan !== undefined);
    assert.equal(scan.complete, false);
    assert.equal(scan.scanned, 0);
  });

  it("lstat 交回空值时同样按没扫完处理", async () => {
    const base = fakeFs({ root: ROOT, entries: [{ name: "a.ts", kind: "file", text: HIT_TEXT }] });
    // type-escape: 只换 lstat 一位造「条目刚消失」的变异体，其余成员沿用 base，整体仍要冒充 PreflightFs。
    const fsWithVanishedEntry = {
      ...base,
      lstat: () => Promise.resolve(undefined),
    } as unknown as PreflightFs;
    const scan = await scanReferences({
      targetN: TARGET_N,
      root: ROOT,
      needles: ["target"],
      signal: new AbortController().signal,
      fs: fsWithVanishedEntry,
    });
    assert.ok(scan !== undefined);
    assert.equal(scan.complete, false);
  });

  it("列目录途中被取消时立刻收队", async () => {
    const controller = new AbortController();
    const base = fakeFs({
      root: ROOT,
      entries: Array.from({ length: 3 }, (_unused, index) => ({
        name: `f${index}.ts`,
        kind: "file" as const,
        text: HIT_TEXT,
      })),
    });
    // type-escape: 只换 lstat 一位造「列到一半被取消」的变异体，其余成员沿用 base，整体仍要冒充 PreflightFs。
    const fsAborting: PreflightFs = {
      ...base,
      lstat: (value: string): Promise<FsPathInfo | undefined> => {
        controller.abort();
        return base.lstat(value);
      },
    };
    const scan = await scanReferences({
      targetN: TARGET_N,
      root: ROOT,
      needles: ["target"],
      signal: controller.signal,
      fs: fsAborting,
    });
    assert.equal(scan, undefined, "半份证据不给凭证");
  });
});

describe("ancestorLevelsOf：自下而上的层级链", () => {
  it("从目标所在目录逐级到 root，root 在最末", () => {
    assert.deepEqual(
      ancestorLevelsOf(path.join(ROOT, "proj"), path.join(ROOT, "proj", "src", "a.ts")),
      [path.join(ROOT, "proj", "src"), path.join(ROOT, "proj")],
    );
  });

  it("目标直接在 root 下时只有 root 一层", () => {
    assert.deepEqual(ancestorLevelsOf(ROOT, path.join(ROOT, "a.ts")), [ROOT]);
  });

  it("目标不在 root 之下时回落成一层的 root（不再上溯到无关目录）", () => {
    assert.deepEqual(ancestorLevelsOf(ROOT, path.resolve("/other/deep/a.ts")), [ROOT]);
  });
});

describe("renderRefsBlock：每种完成度说自己的那一句话", () => {
  it("扫完且无隔离 → 全称结论是「没有任何引用者」", () => {
    const text = renderRefsBlock(MESSAGES_ZH, scanOf());
    assert.match(text, /没有任何/u);
    assert.match(text, /3/u, "报出真实扫过的份数");
  });

  it("未扫完 → 只声称「已扫范围内」，不含全称措辞", () => {
    const text = renderRefsBlock(MESSAGES_ZH, scanOf({ complete: false }));
    assert.match(text, /已扫范围内/u);
    assert.match(text, /这不等于/u);
    assert.doesNotMatch(text, /——即目标没有任何引用者/u);
  });

  it("有隔离 → 全称结论不成立，并报出份数", () => {
    const text = renderRefsBlock(
      MESSAGES_ZH,
      scanOf({ quarantined: 2, unread: [".env", ".npmrc"] }),
    );
    assert.match(text, /这不等于/u, "不能说成肯定式的全称结论");
    assert.doesNotMatch(text, /——即目标没有任何引用者/u);
    assert.match(text, /2/u);
  });

  it("扫完但有几份没读成正文 → 用「没读到」那一句，而不是「隔离」那一句", () => {
    const text = renderRefsBlock(MESSAGES_ZH, scanOf({ unreadNotQuarantined: ["big.ts"] }));
    assert.match(text, /没能读正文/u);
    assert.doesNotMatch(text, /凭据面/u, "没读到与按规则不读是两件事，不能混");
  });

  it("命中列表逐行渲染，并带文件与行号", () => {
    const text = renderRefsBlock(
      MESSAGES_ZH,
      scanOf({ findings: [{ file: "a.ts", line: 7, text: "import x from './t';" }] }),
    );
    assert.match(text, /a\.ts:7/u);
  });

  it("命中达上限与有未读文件时各补一句", () => {
    const text = renderRefsBlock(
      MESSAGES_ZH,
      scanOf({
        findings: [{ file: "a.ts", line: 1, text: "t" }],
        hitsCapped: true,
        unreadNotQuarantined: ["big.ts"],
      }),
    );
    assert.match(text, /上限/u);
    assert.match(text, /1/u);
  });

  it("命中列表尾部按截断种类补上「未覆盖全」与「有隔离」两句", () => {
    const text = renderRefsBlock(
      MESSAGES_ZH,
      scanOf({
        findings: [{ file: "a.ts", line: 1, text: "t" }],
        complete: false,
        quarantined: 1,
      }),
    );
    assert.match(text, /上限停下/u);
    assert.match(text, /凭据面文件/u);
  });

  it("renderAttach 在引用块前面加一行头", () => {
    const scan = scanOf();
    const attach = renderAttach(MESSAGES_ZH, scan);
    assert.ok(attach.startsWith(MESSAGES_ZH.preflightAttach));
    assert.ok(attach.includes(renderRefsBlock(MESSAGES_ZH, scan)));
  });
});

describe("refsCreditable：什么算可给凭证", () => {
  it("缺席（扫描被取消）不算", () => {
    assert.equal(refsCreditable(undefined), false);
  });

  it("扫完了即使零命中也算：空列表加全称句就是结论", () => {
    assert.equal(refsCreditable(scanOf()), true);
  });

  it("没扫完但找到了引用也算：实证已经发生", () => {
    assert.equal(
      refsCreditable(scanOf({ complete: false, findings: [{ file: "a.ts", line: 1, text: "t" }] })),
      true,
    );
  });

  it("没扫完且零命中不算：半份「没有引用者」会让模型删掉仍有引用者的文件", () => {
    assert.equal(refsCreditable(scanOf({ complete: false })), false);
  });
});

describe("targetVersionOf：缺席与探不到并成一档", () => {
  it("正常时交回后端的版本位", async () => {
    const fs = fakeFs({ root: ROOT, entries: [] });
    assert.equal(
      await targetVersionOf(fs, path.join(ROOT, "a.ts"), new AbortController().signal),
      "v1",
    );
  });

  it("resolve 抛错时交回 undefined（下一趟重新问，而不是拿旧结果充数）", async () => {
    // type-escape: 只换 resolve 一位造「解析失败」的变异体，其余成员沿用 fakeFs，整体仍要冒充 PreflightFs。
    const fs = {
      ...fakeFs({ root: ROOT, entries: [] }),
      resolve: () => Promise.reject(new Error("ENOENT")),
    } as unknown as PreflightFs;
    assert.equal(
      await targetVersionOf(fs, path.join(ROOT, "a.ts"), new AbortController().signal),
      undefined,
    );
  });
});

/** 编译期对照：假 fs 组装出来的对象必须**真的是** `FileSystem` 的合法投影。
 *  `PreflightFs` 本身就是 `FileSystem` 的 `Pick`，所以这条赋值在类型上应当恒成立——
 *  它红的那一刻，就是官方删掉/改名了某一位，或者改了某一位的签名。
 *  写成真正被调用的函数而不是 `type X = …`：后者不进类型检查也就永远红不了。 */
const fsProjectionOf = (fs: PreflightFs): Pick<FileSystem, keyof PreflightFs> => fs;
void fsProjectionOf(fakeFs({ root: ROOT, entries: [] }));
