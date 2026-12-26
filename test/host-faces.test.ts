// test/host-faces.test.ts —— 宿主面四件读取器（`lib/core/host-faces.ts`）的单元用例。
//
// 这四件都是"宿主形状漂移时该怎么办"的判据，而不是功能面：
//   - `toolPresentOf`：枚举得出就按真名判，枚举不出（PTC 根只有 `run_code`、或宿主不给这两个
//     方法）就一律算"在"——多点名一个名字只是让模型白烧一次调用，少点名一个真存在的工具
//     却是把模型要走的门关上；
//   - `zvecIndexedOf`：只认索引根下的 `.zvec-grep/manifest.json`，并按 zvec-grep 的覆盖判据校验后向上探；
//   - `localeMessagesOf`：`describe()` 抛错 / 返回非数组 / 没有 locale 行时一律回中文表；
//     有订阅时缺席也缓存（靠 `settings/document-updated` 失效），无订阅才每次实时获取；
//   - `realpathOf`：目标不存在时退到最深存在的祖先目录再拼回去。

import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  canonicalizeOf,
  checkMessagesOf,
  clearZvecIndexCache,
  comparableZvecRoot,
  gateMessagesOf,
  lessonMessagesOf,
  localeMessagesOf,
  localePreferenceOf,
  localRealpathOf,
  realpathOf,
  rescueMessagesOf,
  toolPresentOf,
  zvecIndexedOf,
} from "../lib/core/host-faces.ts";
import { MESSAGES } from "../lib/guard/messages.ts";
import { GATE_MESSAGES } from "../lib/gate/messages.ts";
import { RESCUE_MESSAGES } from "../lib/rescue/messages.ts";
import { LESSON_MESSAGES } from "../lib/lessons/messages.ts";
import { CHECK_MESSAGES } from "../lib/core/messages.ts";
import { LOCALE_SETTINGS_NAMESPACE } from "@jayyuen66/dsh-plugin-shared/tool";

/** 一个"什么都有"的 tools 服务：`get(name)` 只认登记过的名字。 */
const toolsOf = (names: readonly string[]): unknown => {
  const registry = new Map(names.map((name) => [name, { name }]));
  return {
    get: (name: string): unknown => registry.get(name),
    getAll: (): readonly unknown[] => [...registry.values()],
  };
};

/** 造一份只有 locale 一行的 settings 服务（`describe()` 返回这份行表）。 */
const settingsOf = (rows: readonly unknown[]): unknown => ({
  describe: (): readonly unknown[] => rows,
});

/** 一个"一被调用就抛"的函数：用来造宿主换代后的抛错形态。 */
const throwing = (): unknown => {
  throw new TypeError("宿主换代了");
};

/** 建一处**中文 + 空格**的临时沙箱根（顺带验编码不被改写）。 */
const makeRoot = async (): Promise<string> => mkdtemp(path.join(os.tmpdir(), "sentinel-face 甲-"));

describe("toolPresentOf：枚举得出时按真名判", () => {
  it("登记过的名字是 true，没登记的是 false", () => {
    const present = toolPresentOf(toolsOf(["bash", "read", "zg_search"]));
    assert.equal(present("bash"), true);
    assert.equal(present("zg_search"), true);
    assert.equal(present("glob"), false);
  });

  it("把当前 Agent 作用域传给 getRegistration、getAll 和 get", () => {
    const scope = { id: "agent-1" };
    const registrationCalls: unknown[][] = [];
    const registered = toolPresentOf({
      getRegistration: (name: string, callScope?: unknown) => {
        registrationCalls.push([name, callScope]);
        return name === "zg_search" ? { name } : undefined;
      },
    });
    assert.equal(registered("zg_search", scope), true);
    assert.equal(registered("bash", scope), false);
    assert.equal(registered("zg_search", null), true);
    assert.deepEqual(registrationCalls, [
      ["zg_search", scope],
      ["bash", scope],
      ["zg_search", undefined],
    ]);

    const legacyCalls: unknown[][] = [];
    const legacy = toolPresentOf({
      getAll: (callScope?: unknown) => {
        legacyCalls.push(["all", callScope]);
        return [{ name: "bash" }];
      },
      get: (name: string, callScope?: unknown) => {
        legacyCalls.push(["get", name, callScope]);
        return name === "bash" ? { name } : undefined;
      },
    });
    assert.equal(legacy("bash", scope), true);
    assert.equal(legacy("zg_search", scope), false);
    assert.deepEqual(legacyCalls, [
      ["all", scope],
      ["get", "bash", scope],
      ["all", scope],
      ["get", "zg_search", scope],
    ]);

    const otherScope = { id: "agent-2" };
    assert.equal(legacy("bash", otherScope), true);
    assert.deepEqual(legacyCalls.slice(4), [
      ["all", otherScope],
      ["get", "bash", otherScope],
    ]);
  });

  it("每次调用重新枚举，不同作用域分别传入", () => {
    const allCalls: unknown[][] = [];
    const getCalls: unknown[][] = [];
    const legacy = toolPresentOf({
      getAll: (scope?: unknown) => {
        allCalls.push([scope]);
        return [{ name: "bash" }];
      },
      get: (name: string, scope?: unknown) => {
        getCalls.push([name, scope]);
        return name === "bash" ? { name } : undefined;
      },
    });

    assert.equal(legacy("bash", "agent-a"), true);
    assert.equal(legacy("bash", "agent-a"), true);
    assert.equal(legacy("bash", "agent-b"), true);
    assert.equal(legacy("bash", null), true);

    assert.deepEqual(allCalls, [["agent-a"], ["agent-a"], ["agent-b"], [undefined]]);
    assert.deepEqual(getCalls, [
      ["bash", "agent-a"],
      ["bash", "agent-a"],
      ["bash", "agent-b"],
      ["bash", undefined],
    ]);
  });
});

describe("toolPresentOf：枚举不出来时一律算在", () => {
  it("不是对象 / 缺 get / 缺 getAll 都交 TOOLS_UNKNOWN", () => {
    assert.equal(toolPresentOf(undefined)("any-tool"), true);
    assert.equal(toolPresentOf({ get: throwing })("any-tool"), true);
    assert.equal(toolPresentOf({ getAll: (): readonly unknown[] => [] })("any-tool"), true);
  });

  it("getAll 返回非数组时按枚举不出来处理", () => {
    const present = toolPresentOf({ get: (): unknown => undefined, getAll: (): unknown => 7 });
    assert.equal(present("bash"), false, "枚举坏了就退回逐个 get 判");
  });

  it("ptc 根只枚举出 run_code 时交 TOOLS_UNKNOWN（程序绑定不在枚举里）", () => {
    const present = toolPresentOf(toolsOf(["run_code"]));
    assert.equal(present("glob"), true, "枚举不到的名字必须按在算，不能判 false");
  });

  it("有 getRegistration 时按登记项判断，PTC 根也能分清有无", () => {
    const present = toolPresentOf({
      get: throwing,
      getAll: throwing,
      getRegistration: (name: string): unknown => (name === "glob" ? { name: "glob" } : undefined),
    });
    assert.equal(present("glob"), true);
    assert.equal(present("bash"), false);
  });

  it("getRegistration 抛错时仍按在算", () => {
    const present = toolPresentOf({ getRegistration: throwing });
    assert.equal(present("bash"), true);
  });

  it("getAll 抛错时交 TOOLS_UNKNOWN", () => {
    const present = toolPresentOf({
      get: (): unknown => undefined,
      getAll: throwing,
    });
    assert.equal(present("bash"), true);
  });

  it("get 抛错时按在算（形状漂移不该把工具面判没）", () => {
    const present = toolPresentOf({
      get: throwing,
      getAll: (): readonly unknown[] => [{ name: "bash" }, { name: "read" }],
    });
    assert.equal(present("zg_search"), true);
  });
});

const ZVEC_DIR = ".zvec-grep";
const ZVEC_MANIFEST = "manifest.json";
const ZVEC_INDEX_VERSION = 2;
const INDEX_VERSION_KEY = "indexVersion";
const SOURCE_ROOT_KEY = "sourceRoot";
const RECORDED_PATH_KEY = "recordedPath";
const WIN32 = "win32";
const DARWIN = "darwin";
const LINUX = "linux";

const zvecManifest = (recordedPath: unknown, version: unknown = ZVEC_INDEX_VERSION): string =>
  JSON.stringify({
    [INDEX_VERSION_KEY]: version,
    [SOURCE_ROOT_KEY]: { [RECORDED_PATH_KEY]: recordedPath },
  });

const plantZvecIndex = async (root: string, content?: string): Promise<void> => {
  await mkdir(path.join(root, ZVEC_DIR), { recursive: true });
  await writeFile(path.join(root, ZVEC_DIR, ZVEC_MANIFEST), content ?? zvecManifest(root), "utf8");
};

describe("comparableZvecRoot：索引根路径归一", () => {
  it("posix 去尾斜杠，根目录归一为 /", () => {
    assert.equal(comparableZvecRoot("/repo/proj///", LINUX), "/repo/proj");
    assert.equal(comparableZvecRoot("///", LINUX), "/");
  });

  it("darwin 剥 /private 前缀，其他 posix 不剥", () => {
    assert.equal(comparableZvecRoot("/private/tmp/x/", DARWIN), "/tmp/x");
    assert.equal(comparableZvecRoot("/tmp/x", DARWIN), "/tmp/x");
    assert.equal(comparableZvecRoot("/private/tmp/x", LINUX), "/private/tmp/x");
  });

  it("win32 统一分隔符、剥扩展前缀、去尾分隔符并转小写", () => {
    const winSep = path.win32.sep;
    const winRepo = ["c:", "repo", "proj"].join(winSep);
    assert.equal(comparableZvecRoot(`C:/Repo/Proj${winSep}`, WIN32), winRepo);
    assert.equal(comparableZvecRoot("C:/", WIN32), "c:");
    assert.equal(comparableZvecRoot(String.raw`\\?\C:\Repo\Proj`, WIN32), winRepo);
    assert.equal(
      comparableZvecRoot(`${String.raw`\\?\UNC\Server\Share`}${winSep}`, WIN32),
      String.raw`\\server\share`,
    );
    assert.equal(comparableZvecRoot(String.raw`\\`, WIN32), "");
  });
});

describe("zvecIndexedOf：只认通过覆盖校验的 .zvec-grep/manifest.json，按索引根向上探", () => {
  it("当前目录已有覆盖本目录的 manifest 时为真", async () => {
    const root = await makeRoot();
    try {
      await plantZvecIndex(root);
      assert.equal(zvecIndexedOf(root), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("损坏、版本过低或根不匹配的清单不算索引", async () => {
    const root = await makeRoot();
    try {
      await mkdir(path.join(root, ZVEC_DIR), { recursive: true });
      const bad = [
        "not-json",
        "[]",
        zvecManifest(root, 1),
        zvecManifest(root, 1.5),
        zvecManifest(root, "2"),
        JSON.stringify({ [INDEX_VERSION_KEY]: ZVEC_INDEX_VERSION }),
        JSON.stringify({ [INDEX_VERSION_KEY]: ZVEC_INDEX_VERSION, [SOURCE_ROOT_KEY]: "oops" }),
        zvecManifest(""),
        zvecManifest(7),
        zvecManifest(path.join(root, "elsewhere")),
      ];
      for (const content of bad) {
        writeFileSync(path.join(root, ZVEC_DIR, ZVEC_MANIFEST), content, "utf8");
        assert.equal(zvecIndexedOf(root), false, content);
      }
      await plantZvecIndex(root);
      assert.equal(zvecIndexedOf(root), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("会话目录是索引根的子目录时，向上探到祖先索引根", async () => {
    const root = await makeRoot();
    try {
      await plantZvecIndex(root);
      const child = path.join(root, "packages", "a");
      await mkdir(child, { recursive: true });
      assert.equal(zvecIndexedOf(child), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("子目录清单损坏时继续向上找有效索引根", async () => {
    const root = await makeRoot();
    try {
      await plantZvecIndex(root);
      const child = path.join(root, "packages", "a");
      await plantZvecIndex(child, "not-json");
      assert.equal(zvecIndexedOf(child), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("只有 .zvec-grep 目录没有 manifest 时不算索引", async () => {
    const root = await makeRoot();
    try {
      await mkdir(path.join(root, ZVEC_DIR), { recursive: true });
      await writeFile(path.join(root, ZVEC_DIR, "config.json"), "{}", "utf8");
      assert.equal(zvecIndexedOf(root), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("空值、相对路径与无索引目录都返回 false", async () => {
    assert.equal(zvecIndexedOf(undefined), false);
    assert.equal(zvecIndexedOf(""), false);
    assert.equal(zvecIndexedOf("relative/proj"), false);
    const root = await makeRoot();
    try {
      assert.equal(zvecIndexedOf(root), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("向上探到第 8 层祖先仍可命中，超过深度上限不算", async () => {
    const root = await makeRoot();
    try {
      await plantZvecIndex(root);
      const exactlyAtLimit = path.join(root, ..."d/d/d/d/d/d/d/d".split("/"));
      await mkdir(exactlyAtLimit, { recursive: true });
      assert.equal(zvecIndexedOf(exactlyAtLimit), true);
      const beyondLimit = path.join(exactlyAtLimit, "d", "d");
      await mkdir(beyondLimit, { recursive: true });
      assert.equal(zvecIndexedOf(beyondLimit), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("无索引走到文件系统根时停止并返回 false", () => {
    const { root } = path.parse(os.tmpdir());
    assert.equal(zvecIndexedOf(root), false);
  });
});

describe("zvecIndexedOf：正结果缓存与失效", () => {
  it("正结果命中缓存，清除缓存后重新探测", async () => {
    const root = await makeRoot();
    clearZvecIndexCache();
    try {
      await plantZvecIndex(root);
      assert.equal(zvecIndexedOf(root), true);
      await rm(path.join(root, ZVEC_DIR, ZVEC_MANIFEST), { force: true });
      assert.equal(zvecIndexedOf(root), true, "有效期内命中缓存");
      clearZvecIndexCache();
      assert.equal(zvecIndexedOf(root), false, "清缓存后重新探测磁盘");
    } finally {
      clearZvecIndexCache();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("缓存超过有效期后重新探测", async () => {
    const root = await makeRoot();
    clearZvecIndexCache();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    try {
      await plantZvecIndex(root);
      assert.equal(zvecIndexedOf(root), true);
      await rm(path.join(root, ZVEC_DIR, ZVEC_MANIFEST), { force: true });
      assert.equal(zvecIndexedOf(root), true);
      vi.setSystemTime(1_000_000 + 30_001);
      assert.equal(zvecIndexedOf(root), false);
    } finally {
      vi.useRealTimers();
      clearZvecIndexCache();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("缓存满了淘汰最早一条", async () => {
    clearZvecIndexCache();
    const roots: string[] = [];
    try {
      for (let index = 0; index < 65; index += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- 每个索引根要落盘后才能进入下一次探测
        const root = await makeRoot();
        roots.push(root);
        // oxlint-disable-next-line eslint/no-await-in-loop -- 每个索引根要落盘后才能进入下一次探测
        await plantZvecIndex(root);
      }
      for (const root of roots) {
        assert.equal(zvecIndexedOf(root), true);
      }
      const [first, second] = roots;
      assert.ok(first !== undefined && second !== undefined);
      await rm(path.join(first, ZVEC_DIR, ZVEC_MANIFEST), { force: true });
      await rm(path.join(second, ZVEC_DIR, ZVEC_MANIFEST), { force: true });
      assert.equal(zvecIndexedOf(first), false, "最早一条已被淘汰");
      assert.equal(zvecIndexedOf(second), true, "较新的条目仍在缓存里");
    } finally {
      clearZvecIndexCache();
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
    }
  });
});

describe("localeMessagesOf：文案语言跟随官方偏好，读坏了一律回中文", () => {
  it("偏好是 en 时交英文表", () => {
    const messages = localeMessagesOf({
      settings: settingsOf([{ ns: LOCALE_SETTINGS_NAMESPACE, value: { preference: "en" } }]),
    });
    assert.equal(messages().rmrf, MESSAGES.en.rmrf);
  });

  it("没有 settings 服务时交中文表（默认语言）", () => {
    const messages = localeMessagesOf(undefined);
    assert.equal(messages().rmrf, MESSAGES.zh.rmrf);
  });

  it("describe 抛错时交中文表，不抛", () => {
    const messages = localeMessagesOf({ settings: { describe: throwing } });
    assert.equal(messages().rmrf, MESSAGES.zh.rmrf);
  });

  it("没有 locale 行时交中文表（无订阅时下次还能读到）", () => {
    const messages = localeMessagesOf({
      settings: settingsOf([{ ns: "别的命名空间", value: {} }]),
    });
    assert.equal(messages().rmrf, MESSAGES.zh.rmrf);
  });

  it("有订阅时缺席也缓存，收到失效信号再读", () => {
    let rows: readonly unknown[] = [{ ns: "别的命名空间", value: {} }];
    let notify: ((namespace: unknown) => void) | undefined;
    let describes = 0;
    const messages = localeMessagesOf({
      settings: {
        describe: (): readonly unknown[] => {
          describes += 1;
          return rows;
        },
      },
      on: (_event: string, listener: (namespace: unknown) => void): void => {
        notify = listener;
      },
    });
    assert.equal(messages().rmrf, MESSAGES.zh.rmrf);
    rows = [{ ns: LOCALE_SETTINGS_NAMESPACE, value: { preference: "en" } }];
    assert.equal(messages().rmrf, MESSAGES.zh.rmrf, "有订阅时缺席也吃缓存");
    assert.equal(describes, 1, "热路径不该每次 describe");
    notify?.(LOCALE_SETTINGS_NAMESPACE);
    assert.equal(messages().rmrf, MESSAGES.en.rmrf);
  });

  it("有订阅时缓存超过兜底有效期也会重新获取", () => {
    let rows: readonly unknown[] = [{ ns: LOCALE_SETTINGS_NAMESPACE, value: { preference: "zh" } }];
    let describes = 0;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(2_000_000);
    try {
      const messages = localeMessagesOf({
        settings: {
          describe: (): readonly unknown[] => {
            describes += 1;
            return rows;
          },
        },
        on: (): void => undefined,
      });
      assert.equal(messages().rmrf, MESSAGES.zh.rmrf);
      rows = [{ ns: LOCALE_SETTINGS_NAMESPACE, value: { preference: "en" } }];
      assert.equal(messages().rmrf, MESSAGES.zh.rmrf);
      assert.equal(describes, 1);
      vi.setSystemTime(2_000_000 + 60_001);
      assert.equal(messages().rmrf, MESSAGES.en.rmrf);
      assert.equal(describes, 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("无订阅时每次实时获取，晚到的 locale 行不会永久失踪", () => {
    let rows: readonly unknown[] = [];
    const messages = localeMessagesOf({
      settings: {
        describe: (): readonly unknown[] => rows,
      },
    });
    assert.equal(messages().rmrf, MESSAGES.zh.rmrf);
    rows = [{ ns: LOCALE_SETTINGS_NAMESPACE, value: { preference: "en" } }];
    assert.equal(messages().rmrf, MESSAGES.en.rmrf);
  });

  it("多个面共用一份 locale 时只订阅一次、只 describe 一次", () => {
    let subscribes = 0;
    let describes = 0;
    const ctx = {
      settings: {
        describe: (): readonly unknown[] => {
          describes += 1;
          return [{ ns: LOCALE_SETTINGS_NAMESPACE, value: { preference: "en" } }];
        },
      },
      on: (): void => {
        subscribes += 1;
      },
    };
    const locale = localePreferenceOf(ctx);
    assert.equal(gateMessagesOf(ctx, locale)().gateFailed, GATE_MESSAGES.en.gateFailed);
    assert.equal(rescueMessagesOf(ctx, locale)().resumeText, RESCUE_MESSAGES.en.resumeText);
    assert.equal(subscribes, 1);
    assert.equal(describes, 1);
  });

  it("收到 locale 失效信号后重新读偏好", () => {
    let rows: readonly unknown[] = [{ ns: LOCALE_SETTINGS_NAMESPACE, value: { preference: "en" } }];
    let notify: ((namespace: unknown) => void) | undefined;
    const messages = localeMessagesOf({
      settings: {
        describe: (): readonly unknown[] => rows,
      },
      on: (_event: string, listener: (namespace: unknown) => void): void => {
        notify = listener;
      },
    });
    assert.equal(messages().rmrf, MESSAGES.en.rmrf);
    rows = [{ ns: LOCALE_SETTINGS_NAMESPACE, value: { preference: "zh" } }];
    assert.equal(messages().rmrf, MESSAGES.en.rmrf, "没收到失效信号前必须吃缓存");
    notify?.(LOCALE_SETTINGS_NAMESPACE);
    assert.equal(messages().rmrf, MESSAGES.zh.rmrf);
  });

  it("失效后 locale 行缺席或 describe 抛错时清掉旧缓存并回落默认语言", () => {
    let rows: readonly unknown[] = [{ ns: LOCALE_SETTINGS_NAMESPACE, value: { preference: "en" } }];
    let shouldThrow = false;
    let notify: ((namespace: unknown) => void) | undefined;
    const messages = localeMessagesOf({
      settings: {
        describe: (): readonly unknown[] => {
          if (shouldThrow) {
            throw new Error("describe failed");
          }
          return rows;
        },
      },
      on: (_event: string, listener: (namespace: unknown) => void): void => {
        notify = listener;
      },
    });
    assert.equal(messages().rmrf, MESSAGES.en.rmrf);
    rows = [];
    notify?.(LOCALE_SETTINGS_NAMESPACE);
    assert.equal(messages().rmrf, MESSAGES.zh.rmrf, "locale 行消失后不能沿用旧偏好");
    rows = [{ ns: LOCALE_SETTINGS_NAMESPACE, value: { preference: "en" } }];
    notify?.(LOCALE_SETTINGS_NAMESPACE);
    assert.equal(messages().rmrf, MESSAGES.en.rmrf);
    shouldThrow = true;
    notify?.(LOCALE_SETTINGS_NAMESPACE);
    assert.equal(messages().rmrf, MESSAGES.zh.rmrf, "describe 抛错后不能沿用旧偏好");
  });

  it("别的命名空间的失效信号不打断缓存", () => {
    let notify: ((namespace: unknown) => void) | undefined;
    const messages = localeMessagesOf({
      settings: settingsOf([{ ns: LOCALE_SETTINGS_NAMESPACE, value: { preference: "en" } }]),
      on: (_event: string, listener: (namespace: unknown) => void): void => {
        notify = listener;
      },
    });
    assert.equal(messages().rmrf, MESSAGES.en.rmrf);
    notify?.("别的命名空间");
    assert.equal(messages().rmrf, MESSAGES.en.rmrf);
  });
});

describe("realpathOf：解析不出来就退到最深存在的祖先再拼回去", () => {
  it("目标存在时交它的真实路径（与 node 的 realpath 逐字一致）", async () => {
    const root = await makeRoot();
    try {
      const file = path.join(root, "已存在.txt");
      await writeFile(file, "x", "utf8");
      assert.equal(realpathOf(file, undefined), await realpath(file));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("目标不存在时把未存在的段拼回最近存在的祖先", async () => {
    const root = await makeRoot();
    try {
      const missing = path.join(root, "还没有 建", "a.txt");
      const resolved = realpathOf(missing, undefined);
      assert.notEqual(resolved, undefined);
      if (resolved === undefined) {
        return;
      }
      assert.equal(resolved.endsWith(path.join("还没有 建", "a.txt")), true);
      assert.equal(path.isAbsolute(resolved), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("软链指向的凭据面能露形（项目里那条链接名解析到真身）", async () => {
    const root = await makeRoot();
    const outside = await mkdtemp(path.join(os.tmpdir(), "sentinel-outside-"));
    try {
      const secret = path.join(outside, "id_rsa");
      await writeFile(secret, "k", "utf8");
      const link = path.join(root, "link");
      await symlink(secret, link);
      assert.equal(realpathOf(link, undefined), await realpath(secret));
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("相对形按 cwd 归一", async () => {
    const root = await makeRoot();
    try {
      const child = path.join(root, "子 目录");
      await mkdir(child, { recursive: true });
      assert.equal(realpathOf("子 目录", root), await realpath(child));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("文件系统根目录本身也解析（循环要走到根并试它一次）", async () => {
    const { root } = path.parse(os.tmpdir());
    assert.equal(realpathOf(root, undefined), await realpath(root));
  });

  it("循环链接按不可解析整条放弃，不拿父目录冒充", async () => {
    const root = await makeRoot();
    try {
      const loop = path.join(root, "loop");
      await symlink("loop", loop);
      assert.equal(realpathOf(loop, undefined), undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("单参的那一个与双参那一个同源（沙箱口径与密钥口径不能各说一套）", async () => {
    const root = await makeRoot();
    try {
      const file = path.join(root, "已存在.txt");
      await writeFile(file, "x", "utf8");
      const real = await realpath(file);
      assert.equal(canonicalizeOf(file), real);
      assert.equal(localRealpathOf(file, undefined), real);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("四张面文案表：各自按官方偏好取表", () => {
  const en = { ns: LOCALE_SETTINGS_NAMESPACE, value: { preference: "en" } };

  it("门禁面", () => {
    assert.equal(gateMessagesOf(undefined)().gateFailed, GATE_MESSAGES.zh.gateFailed);
    assert.equal(
      gateMessagesOf({ settings: settingsOf([en]) })().gateFailed,
      GATE_MESSAGES.en.gateFailed,
    );
  });

  it("中断恢复面", () => {
    assert.equal(rescueMessagesOf(undefined)().resumeText, RESCUE_MESSAGES.zh.resumeText);
    assert.equal(
      rescueMessagesOf({ settings: settingsOf([en]) })().resumeText,
      RESCUE_MESSAGES.en.resumeText,
    );
  });

  it("经验面", () => {
    assert.equal(
      lessonMessagesOf(undefined)().sectionReplacement,
      LESSON_MESSAGES.zh.sectionReplacement,
    );
    assert.equal(
      lessonMessagesOf({ settings: settingsOf([en]) })().sectionReplacement,
      LESSON_MESSAGES.en.sectionReplacement,
    );
  });

  it("编排面", () => {
    assert.equal(checkMessagesOf(undefined)().sectionHeader, CHECK_MESSAGES.zh.sectionHeader);
    assert.equal(
      checkMessagesOf({ settings: settingsOf([en]) })().sectionHeader,
      CHECK_MESSAGES.en.sectionHeader,
    );
  });

  it("describe 返回非数组时回中文表", () => {
    const messages = localeMessagesOf({ settings: { describe: (): unknown => 7 } });
    assert.equal(messages().rmrf, MESSAGES.zh.rmrf);
  });
});
