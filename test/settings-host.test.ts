// settings-host.ts（**设置条目**）单元测试：值取值接口 + 页面策略 + 宿主服务守卫。
//
// 为什么单独一个文件：bulkhead-isolation.test.ts 用真实 cordis 跑通了「设置条目 provide、
// 拦截条目 ctx.get」这条通路，但它只在**宿主服务完好**时跑；守卫的失败支路（非对象 ctx、
// 缺 effect/provide/fiber 形状不对、settings.configure 不在）只能在这里逐条打中。
// 那几条支路是本包的 fail-safe 说明：本条目抛错只让**设置页**没掉，闸门在另一个条目里。

import { describe, it, beforeEach } from "vitest";
import assert from "node:assert/strict";
import settingsPlugin from "../settings-host.ts";
import type { SettingsReader } from "../settings-host.ts";
import { BUILTIN_BASE, ConfigSchema, VOLATILE_KEYS } from "../lib/settings-schema.ts";
import { SETTINGS_READER } from "../lib/settings-names.ts";
import { reportRejectedSecretPatterns } from "../lib/guard/secret-pattern-report.ts";
import { loggedText } from "./setup-logs.ts";
import type { ConfigRefs, SentinelSettings } from "../lib/settings-schema.ts";

/** 由活值表造**宿主真实交来的那份配置值**：volatile 字段是引用，其余字段是 plain 值。
 *  ⚠ 清单从 `VOLATILE_KEYS`（schema 的 `meta.volatile` 读回来的）取，不在此手写：
 *  两边各写一份的话，「校验要求引用」与「宿主交 plain」这对事实就会在测试里先漂，
 *  于是真实的形状错测不出来、而假的形状错测成绿。
 *  ⚠ 造错成「全部字段都是引用」= 测不到最要紧的那一半：部署值按设计从来不是引用。 */
function refsFrom(live: Record<string, unknown>): ConfigRefs {
  const volatile = new Set(VOLATILE_KEYS);
  const refs: Record<string, unknown> = {};
  for (const key of Object.keys(BUILTIN_BASE)) {
    refs[key] = volatile.has(key) ? { get: (): unknown => live[key] } : live[key];
  }
  // type-escape: refsFrom 造的是最小引用面（只有 get），真实 ConfigRefs 每项还有别的成员，按结构返回给调用方
  return refs as unknown as ConfigRefs;
}

interface MockCtx {
  settings: { configure: (presentation: { auto?: boolean }, owner?: unknown) => () => void };
  effect: (factory: () => (() => void) | undefined, label?: string) => void;
  fiber: unknown;
  provide: (name: string, value: unknown) => () => void;
  get?: (name: string) => unknown;
}

/** 记录三件事：provide 挂出了什么、configure 被谁以什么参数调用、effect 收下的 disposer。 */
function createSettingsCtx(): {
  ctx: MockCtx;
  provided: [string, unknown][];
  configured: { presentation: { auto?: boolean }; owner: unknown }[];
  disposers: (() => void)[];
} {
  const provided: [string, unknown][] = [];
  const configured: { presentation: { auto?: boolean }; owner: unknown }[] = [];
  const disposers: (() => void)[] = [];
  const ctx: MockCtx = {
    settings: {
      configure(presentation, owner) {
        const entry = { presentation, owner: owner ?? {} };
        configured.push(entry);
        return (): void => {
          const index = configured.indexOf(entry);
          if (index !== -1) {
            configured.splice(index, 1);
          }
        };
      },
    },
    effect(factory) {
      const disposer = factory();
      if (typeof disposer === "function") {
        disposers.push(disposer);
      }
    },
    fiber: { id: "settings-fiber" },
    provide(name, value) {
      const entry: [string, unknown] = [name, value];
      provided.push(entry);
      return (): void => {
        const index = provided.indexOf(entry);
        if (index !== -1) {
          provided.splice(index, 1);
        }
      };
    },
  };
  return { ctx, provided, configured, disposers };
}

/** 形状守卫（与 test/bulkhead-isolation.test.ts 同一写法）：`ctx.get`/provide 交回的是 unknown，
 *  先过一遍谓词再取 read()——断言里不写 as 断言，读到的东西自己证明自己成形。 */
function isReader(value: unknown): value is SettingsReader {
  return (
    typeof value === "object" &&
    value !== null &&
    "read" in value &&
    typeof value.read === "function"
  );
}

describe("sentinel 设置条目（settings-host.ts）", () => {
  const live: Record<string, unknown> = { ...BUILTIN_BASE };
  let harness: ReturnType<typeof createSettingsCtx>;

  beforeEach(() => {
    Object.assign(live, BUILTIN_BASE);
    harness = createSettingsCtx();
  });

  it("挂出值取值接口：读到的就是宿主交进来的那份被引用", () => {
    settingsPlugin.apply(harness.ctx as never, refsFrom(live));
    const raw: unknown = harness.provided[0]?.[1];
    assert.ok(isReader(raw), "provide 挂出了带 read() 的读数接口");
    assert.equal(harness.provided[0]?.[0], SETTINGS_READER, "服务名单源在 lib/settings-names.ts");
    const initial: SentinelSettings = raw.read();
    assert.deepEqual(initial, BUILTIN_BASE);
    live["gateMaxInjectsPerTurn"] = 5;
    live["guardJudgeStats"] = false;
    assert.equal(raw.read().gateMaxInjectsPerTurn, 5, "配额实时读取");
    assert.equal(raw.read().guardJudgeStats, false, "判据统计开关实时读取");
    live["gateMaxInjectsPerTurn"] = BUILTIN_BASE.gateMaxInjectsPerTurn;
    live["guardJudgeStats"] = BUILTIN_BASE.guardJudgeStats;
  });

  it("数组字段每次读都复制：下游直接改写取值接口返回值也污染不了活值", () => {
    settingsPlugin.apply(harness.ctx as never, refsFrom(live));
    const raw: unknown = harness.provided[0]?.[1];
    assert.ok(isReader(raw), "读数接口成形");
    const first: SentinelSettings = raw.read();
    first.guardExtraSecretPatterns.push("^injected$");
    assert.deepEqual(
      raw.read().guardExtraSecretPatterns,
      BUILTIN_BASE.guardExtraSecretPatterns,
      "读数不被上一份快照改写",
    );
  });

  it("页面策略：以**本条目**的 fiber 为 owner 关掉自动分页", () => {
    settingsPlugin.apply(harness.ctx as never, refsFrom(live));
    assert.deepEqual(harness.configured, [
      { presentation: { auto: false }, owner: { id: "settings-fiber" } },
    ]);
  });

  it("effect 的 disposer 收全：卸载时撤取值接口、也撤页面策略", () => {
    settingsPlugin.apply(harness.ctx as never, refsFrom(live));
    assert.equal(harness.disposers.length, 2, "读数接口 + 页面策略两条 effect");
    const disposerCount = harness.disposers.length;
    for (const disposer of harness.disposers) {
      disposer();
    }
    assert.equal(harness.disposers.length, disposerCount, "disposer 调用不得追加新条目");
    assert.equal(harness.provided.length, 0, "不留上一份读数的幽灵");
    assert.equal(harness.configured.length, 0, "页面策略随 fiber 回收");
  });

  it("已有同名读数接口时让出：不再 provide，也不覆盖别人的服务", () => {
    const { ctx, provided } = createSettingsCtx();
    const existing: SettingsReader = { read: () => BUILTIN_BASE };
    ctx.get = (name: string): unknown => (name === SETTINGS_READER ? existing : undefined);
    settingsPlugin.apply(ctx as never, refsFrom(live));
    assert.deepEqual(provided, [], "让出时一条 provide 都不该发生");
    assert.match(loggedText(), /settings reader is already registered/u);
  });

  it("预读同名服务抛错时记一条告警，然后照常挂自己的读数接口", () => {
    const { ctx, provided } = createSettingsCtx();
    ctx.get = (): unknown => {
      throw new TypeError("get boom");
    };
    settingsPlugin.apply(ctx as never, refsFrom(live));
    assert.equal(provided.length, 1, "读故障不等于已存在，仍要挂出读数接口");
    assert.match(loggedText(), /settings reader lookup failed: TypeError: get boom/u);
  });

  it("provide 抛错时降级成空撤除器，设置条目不因此 FAILED", () => {
    const { ctx, provided, disposers } = createSettingsCtx();
    ctx.provide = (): (() => void) => {
      throw new TypeError("provide boom");
    };
    assert.doesNotThrow(() => {
      settingsPlugin.apply(ctx as never, refsFrom(live));
    });
    assert.deepEqual(provided, [], "没有挂出半份读数接口");
    assert.match(loggedText(), /settings reader registration failed: TypeError: provide boom/u);
    assert.equal(disposers.length, 2, "读数接口与页面策略各留一条撤除器");
    for (const disposer of disposers) {
      disposer();
    }
  });

  it("宿主服务守卫：非对象 ctx（null / 字符串 / 数组）一律抛，不装半个设置界面", () => {
    for (const bad of [null, "ctx", [1, 2]]) {
      assert.throws(
        () => {
          settingsPlugin.apply(bad as never, refsFrom(live));
        },
        (error: unknown): boolean =>
          error instanceof Error && error.message.startsWith("[sentinel] settings entry:"),
        `坏 ctx 形状：${JSON.stringify(bad)}`,
      );
    }
  });

  it("宿主服务守卫：effect / provide 不是函数、fiber 不是对象 → 各自抛", () => {
    const cases: Record<string, unknown>[] = [
      { ...createSettingsCtx().ctx, effect: 1 },
      { ...createSettingsCtx().ctx, provide: undefined },
      { ...createSettingsCtx().ctx, fiber: "not-a-fiber" },
      { ...createSettingsCtx().ctx, settings: { configure: undefined } },
      { ...createSettingsCtx().ctx, settings: undefined },
    ];
    for (const bad of cases) {
      assert.throws(
        () => {
          settingsPlugin.apply(bad as never, refsFrom(live));
        },
        /settings entry/u,
        `缺项：${JSON.stringify(Object.keys(bad))}`,
      );
    }
  });

  it("值守卫：plain 值 / 缺字段 / 字段不是引用 → apply 阶段即抛，不拖到第一次 read", () => {
    const { ctx } = createSettingsCtx();
    assert.throws(
      () => {
        settingsPlugin.apply(ctx as never, { ...BUILTIN_BASE } as never);
      },
      /reference surface/u,
      "plain 值面（值不是引用）当场点名",
    );
    for (const bad of [undefined, null, 7, "config"]) {
      assert.throws(
        () => {
          settingsPlugin.apply(ctx as never, bad as never);
        },
        /reference surface/u,
        `非对象的值面（${String(bad)}）同样当场点名`,
      );
    }
    // type-escape: 要删掉一个字段来造缺字段负例，ConfigRefs 必填面不让删，先收成可变 Record
    const partial = refsFrom(live) as unknown as Record<string, unknown>;
    delete partial["guardExtraSecretPatterns"];
    assert.throws(
      () => {
        settingsPlugin.apply(ctx as never, partial as never);
      },
      /reference surface/u,
      "缺字段同样过不了值面守卫",
    );
    // type-escape: 要往引用面塞类型不符的值造负例，正常类型不允许，故收成 Record 再写
    const brokenField = refsFrom(live) as unknown as Record<string, unknown>;
    brokenField["gateMaxInjectsPerTurn"] = 3;
    assert.throws(
      () => {
        settingsPlugin.apply(ctx as never, brokenField as never);
      },
      /reference surface/u,
      "字段是裸值而不是带 get() 的引用同样判不过",
    );
  });

  it("值形状齐但 get() 抛错 ⇒ apply 阶段点名，不拖到第一次工具调用", () => {
    const { ctx } = createSettingsCtx();
    // type-escape: 要把某项 get 换成抛错版本造负例，ConfigRefs 的成员类型不允许，故收成 Record 再赋值
    const refs = refsFrom(live) as unknown as Record<string, { get: () => unknown }>;
    refs["gateMaxInjectsPerTurn"] = {
      get: (): unknown => {
        throw new Error("value face drifted");
      },
    };
    assert.throws(() => {
      settingsPlugin.apply(ctx as never, refs as never);
    }, /config values unreadable/u);
  });

  it("运行期值漂移时取值接口回落底座，闸门不因一次坏设置抛错", () => {
    const { ctx, provided } = createSettingsCtx();
    settingsPlugin.apply(ctx as never, refsFrom(live));
    const entry = provided.find(([name]) => name === SETTINGS_READER);
    assert.ok(entry !== undefined && isReader(entry[1]), "读数接口已挂出");
    live["guardExtraSecretPatterns"] = undefined;
    const read = entry[1].read();
    assert.deepEqual(read.guardExtraSecretPatterns, BUILTIN_BASE.guardExtraSecretPatterns);
    assert.equal(read.guardEnabled, BUILTIN_BASE.guardEnabled);
    const first = loggedText().split("settings snapshot unreadable").length - 1;
    assert.equal(first, 1, "第一次回落点名一次");
    live["guardExtraSecretPatterns"] = 42;
    entry[1].read();
    live["guardExtraSecretPatterns"] = BUILTIN_BASE.guardExtraSecretPatterns;
    const second = loggedText().split("settings snapshot unreadable").length - 1;
    assert.equal(second, first, "回落告警只响一次，不逐次刷屏");
  });

  it("常量冻结：BUILTIN_BASE 被降级路径直接交给下游，直接改写会当场暴露而不是静默生效", () => {
    assert.equal(Object.isFrozen(BUILTIN_BASE), true, "对象本体冻结");
    for (const value of Object.values(BUILTIN_BASE)) {
      if (Array.isArray(value)) {
        assert.equal(Object.isFrozen(value), true, "数组字段同样冻结");
      }
    }
  });

  it("config 键在本条目上：设置条目 FAILED 只影响设置接口", () => {
    assert.equal(typeof settingsPlugin.apply, "function");
    assert.deepEqual(settingsPlugin.inject, ["settings"], "设置条目只注入 settings 一项");
    assert.equal(
      settingsPlugin.Config,
      ConfigSchema,
      "挂在设置条目上的必须是那个 schema 本体，不是同名对象",
    );
  });
});

describe("设置条目 apply 时就点名非法密钥模式", () => {
  it("坏模式在装配这一刻出声，合法的那条不被牵连", () => {
    const { ctx } = createSettingsCtx();
    const live = { ...BUILTIN_BASE, guardExtraSecretPatterns: ["[unclosed", "^ok-secret$"] };
    settingsPlugin.apply(ctx as never, refsFrom(live));
    const text = loggedText();
    assert.match(text, /本条未生效: "\[unclosed"/u);
    assert.doesNotMatch(text, /ok-secret/u, "合法模式不该被点名");
  });

  it("同一串只响一次：装配报过之后判定链的补报不重复", () => {
    const { ctx } = createSettingsCtx();
    const bad = "(a";
    const live = { ...BUILTIN_BASE, guardExtraSecretPatterns: [bad] };
    settingsPlugin.apply(ctx as never, refsFrom(live));
    reportRejectedSecretPatterns([bad]);
    const hits = loggedText().split("本条未生效").length - 1;
    assert.equal(hits, 1, "去重表由两处调用点共用");
  });

  it("全合法时一声不响", () => {
    const { ctx } = createSettingsCtx();
    const live = { ...BUILTIN_BASE, guardExtraSecretPatterns: ["^token$", "^secret/"] };
    settingsPlugin.apply(ctx as never, refsFrom(live));
    assert.equal(loggedText().includes("本条未生效"), false);
  });
});
