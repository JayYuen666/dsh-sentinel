// test/guard/target-paths.test.ts —— 目标路径的两种"不是模型字面量"的形：键形与表形。

import { afterEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";

import {
  officialPathKeyOf,
  resolveTarget,
  officialPathOf,
  rememberOfficialPath,
  rememberObservedPath,
  clearOfficialPaths,
  resolvedFormsOf,
  MAX_RESOLVED_TARGETS,
  isInside,
  isAncestorDirOf,
} from "../../lib/guard/target-paths.ts";
import { FsTargetKey as fsTargetKeyOf } from "@deepseek-ai/dsh-fs";
import type { FsTarget } from "@deepseek-ai/dsh-fs";
import type { LocalRealpath, PathsOnly } from "../../lib/guard/target-paths.ts";

const PROTO_KEY = "__proto__";
const CTOR_KEY = "constructor";
const TO_STRING_KEY = "toString";
const ORDINARY_KEY = "普通路径";
const KEY_PATH = ".ssh/id_rsa";

/** 工作区根：按平台根拼，不写死 POSIX 形（Windows 上 `/w` 是「当前盘相对」，写到哪儿会变）。 */
const W_ROOT = path.resolve(path.parse(process.cwd()).root, "w");
/** 官方缓存里那一形（与 W_ROOT 无关，任何绝对路径都行）。 */
const REAL_PATH = path.resolve(path.parse(process.cwd()).root, "real", "id_rsa");

/** 一台"解析即原样"的本机形解析（这些用例只关心键与表的形状，不关心软链语义）。 */
const identityRealpath = (target: string): string => target;
/** 本机解析不出任何形。 */
const ABSENT_PATH: string | undefined = undefined;
const noLocalForm: LocalRealpath = () => ABSENT_PATH;

/** 一个官方形状的目标（键只要是个合法品牌值，本文件不判它）。 */
const targetOf = (displayPath: string): FsTarget => ({
  targetKey: fsTargetKeyOf("k"),
  displayPath,
});

describe("resolvedFormsOf：键是模型给的目标字符串，不能让原型吃到", () => {
  it("目标写成 __proto__ ⇒ 它是一条**自有**键，不是改这张表的原型", () => {
    const forms = resolvedFormsOf([PROTO_KEY, ORDINARY_KEY], W_ROOT, identityRealpath);
    assert.equal(Object.hasOwn(forms, PROTO_KEY), true, "__proto__ 必须成为自有键");
    assert.deepEqual(Object.getOwnPropertyDescriptor(forms, "__proto__")?.value, [PROTO_KEY]);
    assert.equal(Object.getPrototypeOf(forms), null, "表必须是无原型对象，查表读不到原型链");
    assert.deepEqual(Object.keys(forms), [PROTO_KEY, ORDINARY_KEY]);
  });

  it("键是 constructor / toString 时查表拿到的是这一个目标自己的清单", () => {
    const forms = resolvedFormsOf([CTOR_KEY, TO_STRING_KEY], W_ROOT, identityRealpath);
    assert.deepEqual(Object.getOwnPropertyDescriptor(forms, CTOR_KEY)?.value, [CTOR_KEY]);
    assert.deepEqual(Object.getOwnPropertyDescriptor(forms, TO_STRING_KEY)?.value, [TO_STRING_KEY]);
  });
});

describe("resolveTarget：绝对形也折成规范形（它同时是缓存的键）", () => {
  afterEach(() => {
    clearOfficialPaths();
  });

  it("绝对形折掉 `.`、`..` 与尾分隔符", () => {
    const expected = path.join(W_ROOT, KEY_PATH);
    assert.equal(resolveTarget(`${W_ROOT}/./${KEY_PATH}`, W_ROOT), expected);
    assert.equal(resolveTarget(`${W_ROOT}/x/../${KEY_PATH}`, W_ROOT), expected);
    assert.equal(resolveTarget(`${W_ROOT}/${KEY_PATH}/`, W_ROOT), expected);
    // 绝对形与 cwd 无关：给不给 cwd 折出来都一样。
    const withDot = `${W_ROOT}/./a`;
    assert.equal(resolveTarget(withDot, undefined), resolveTarget(withDot, "/other"));
  });

  it("解析形表按**声明形**建键（读的时候也按声明形查，两边同源；归一只发生在算缓存键那一步）", () => {
    const declared = [`${W_ROOT}/./${KEY_PATH}`, `${W_ROOT}/${KEY_PATH}`];
    const forms = resolvedFormsOf(declared, W_ROOT, identityRealpath);
    assert.deepEqual(Object.keys(forms), declared);
  });

  it("各种写法算出来的键相同 ⇒ 官方那一形对四种写法都读得到", () => {
    const declared = `${W_ROOT}/${KEY_PATH}`;
    rememberOfficialPath(declared, W_ROOT, REAL_PATH);
    for (const written of [
      declared,
      `${W_ROOT}/./${KEY_PATH}`,
      `${W_ROOT}/x/../${KEY_PATH}`,
      `${W_ROOT}/${KEY_PATH}/`,
    ]) {
      assert.equal(officialPathOf(written, W_ROOT), REAL_PATH, `${written} 应当读到同一格`);
    }
  });

  it("空串原样交回：模型没给目标（`edit`/`write` 之外的工具会带空 path）", () => {
    assert.equal(resolveTarget("", W_ROOT), "");
    assert.equal(resolveTarget("", undefined), "");
    assert.equal(officialPathKeyOf("", undefined), "");
  });

  it("cwd 缺席时相对路径原样交回（那时 cwd 是插件进程的目录，拿它归一是猜）", () => {
    assert.equal(resolveTarget("a/.env", undefined), "a/.env");
    assert.equal(officialPathKeyOf("a/.env", undefined), "a/.env");
    assert.equal(resolveTarget(`${W_ROOT}/./a/.env`, undefined), path.join(W_ROOT, "a/.env"));
    assert.equal(officialPathKeyOf(`${W_ROOT}/./a/.env`, undefined), path.join(W_ROOT, "a/.env"));
  });

  it("cwd 是空串时与缺席同视：不能落到插件进程自己的目录", () => {
    assert.equal(officialPathKeyOf("a/.env", ""), "a/.env");
    assert.equal(resolveTarget("a/.env", ""), "a/.env");
  });
});

describe("rememberOfficialPath：空值不是一形", () => {
  it("后端交回空串时什么都不记，读侧仍判官方那一形缺席", () => {
    clearOfficialPaths();
    rememberOfficialPath(KEY_PATH, W_ROOT, "");
    assert.equal(officialPathOf(KEY_PATH, W_ROOT), undefined);
  });
});

describe("rememberObservedPath：后端自报的观察顺手记一形", () => {
  afterEach(() => {
    clearOfficialPaths();
  });

  it("绝对 displayPath 时把 processPath 的结果记成官方那一形", () => {
    const absolute = path.join(W_ROOT, KEY_PATH);
    const real = path.join(W_ROOT, "real-rsa");
    const fs: PathsOnly = { processPath: (): string => real };
    rememberObservedPath(fs, targetOf(absolute));
    assert.equal(officialPathOf(absolute, undefined), real);
  });

  it("actor 有 id 时按执行世界分格记，别处的读侧看不到", () => {
    const absolute = path.join(W_ROOT, KEY_PATH);
    const real = path.join(W_ROOT, "real-rsa");
    const fs: PathsOnly = { processPath: (): string => real };
    rememberObservedPath(fs, targetOf(absolute), { agent: { session: { id: "s-1" } } });
    assert.equal(officialPathOf(absolute, undefined, "s-1"), real);
    assert.equal(officialPathOf(absolute, undefined), undefined);
  });

  it("actor 的 session id 不是字符串时按无作用域记", () => {
    const absolute = path.join(W_ROOT, KEY_PATH);
    const real = path.join(W_ROOT, "real-rsa");
    const fs: PathsOnly = { processPath: (): string => real };
    rememberObservedPath(fs, targetOf(absolute), { agent: { session: { id: 42 } } });
    assert.equal(officialPathOf(absolute, undefined), real);
  });

  it("actor 是真实 ToolExecution 形状时把会话 id 当作用域", () => {
    const absolute = path.join(W_ROOT, KEY_PATH);
    const real = path.join(W_ROOT, "real-rsa");
    const fs: PathsOnly = { processPath: (): string => real };
    rememberObservedPath(fs, targetOf(absolute), {
      agent: { session: { id: "s-real" } },
      callId: "c1",
      name: "write",
    });
    assert.equal(officialPathOf(absolute, undefined, "s-real"), real);
    assert.equal(officialPathOf(absolute, undefined), undefined);
  });

  it("processPath 抛错时只丢这一形，不往外传", () => {
    const absolute = path.join(W_ROOT, KEY_PATH);
    const fs: PathsOnly = {
      processPath: (): string => {
        throw new TypeError("远端交不出进程路径");
      },
    };
    rememberObservedPath(fs, targetOf(absolute));
    assert.equal(officialPathOf(absolute, undefined), undefined);
  });

  it("相对 displayPath 不记（没有 cwd 就归一不了）", () => {
    let calls = 0;
    const fs: PathsOnly = {
      processPath: (): string => {
        calls += 1;
        return "x";
      },
    };
    rememberObservedPath(fs, targetOf("a/.env"));
    assert.equal(calls, 0);
  });

  it("没有 fs 服务时什么都不做", () => {
    const absolute = path.join(W_ROOT, KEY_PATH);
    rememberObservedPath(undefined, targetOf(absolute));
    assert.equal(officialPathOf(absolute, undefined), undefined);
  });

  it("载荷读不出 displayPath 时吞掉异常（不能让别人那次写盘失败）", () => {
    let calls = 0;
    const hostile: FsTarget = {
      targetKey: fsTargetKeyOf("k"),
      get displayPath(): string {
        throw new TypeError("冻结对象");
      },
    };
    rememberObservedPath(
      {
        processPath: (): string => {
          calls += 1;
          return "x";
        },
      },
      hostile,
    );
    assert.equal(calls, 0);
  });
});

describe("resolvedFormsOf：本机形与官方形并列", () => {
  afterEach(() => {
    clearOfficialPaths();
  });

  it("本机解析不出时仍保留官方那一形", () => {
    const target = path.join(W_ROOT, KEY_PATH);
    rememberOfficialPath(target, undefined, REAL_PATH);
    const forms = resolvedFormsOf([target], undefined, noLocalForm);
    assert.equal(Object.hasOwn(forms, target), true);
    assert.deepEqual(forms[target], [REAL_PATH]);
  });

  it("一形都没到手的目标不占键", () => {
    assert.deepEqual(Object.keys(resolvedFormsOf(["nothing"], undefined, noLocalForm)), []);
  });

  it("同步本机解析只做前 MAX_RESOLVED_TARGETS 个，其余仍保留官方形", () => {
    const targets = Array.from(
      { length: MAX_RESOLVED_TARGETS + 1 },
      (_value, index) => `${W_ROOT}/f${index}`,
    );
    const last = targets.at(-1) ?? "";
    rememberOfficialPath(last, undefined, REAL_PATH);
    let calls = 0;
    const forms = resolvedFormsOf(targets, undefined, (target) => {
      calls += 1;
      return target;
    });
    assert.equal(calls, MAX_RESOLVED_TARGETS);
    assert.deepEqual(forms[targets[0] ?? ""], [targets[0]]);
    assert.deepEqual(forms[last], [REAL_PATH]);
  });

  it("远端 Windows 绝对形按 win32 归一，官方那一形读得到", () => {
    const display = String.raw`C:\repo\.ssh\id_rsa`;
    const real = String.raw`C:\real\id_rsa`;
    const fs: PathsOnly = { processPath: (): string => real };
    rememberObservedPath(fs, targetOf(display));
    assert.equal(officialPathOf(display, undefined), real);
    assert.equal(resolveTarget(String.raw`C:\repo\x\..\.ssh\id_rsa`, "/home/u"), display);
    assert.equal(
      resolveTarget(String.raw`C:\repo\x\..\.ssh\id_rsa`, "/home/u", path.posix),
      display,
      "显式注入 POSIX 宿主时也要走 win32 归一分支",
    );
  });
});

describe("作用域两判据与共享不变式同源", () => {
  it("isInside 认自身与后代", () => {
    assert.equal(isInside(W_ROOT, W_ROOT), true);
    assert.equal(isInside(W_ROOT, path.join(W_ROOT, "a", "b.ts")), true);
    assert.equal(isInside(W_ROOT, path.join(W_ROOT, "..", "b.ts")), false);
  });

  it("isAncestorDirOf 不认目标自身", () => {
    assert.equal(isAncestorDirOf(W_ROOT, path.join(W_ROOT, "a", "b.ts")), true);
    assert.equal(isAncestorDirOf(W_ROOT, W_ROOT), false);
  });
});
