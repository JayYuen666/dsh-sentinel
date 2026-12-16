// test/settings/schema.test.ts —— 设置接口的**键与约束**：40 键的形状、默认底座、越界行为。
//
// 与另外两处测试的分工：`test/settings-host.test.ts` 测条目装配（provide / configure / effect /
// 守卫失败支路），`test/settings-read.test.ts` 测降级读取器（numOf / strArray）。这一份只回答
// 「设置接口到底有哪些键、默认值是什么、哪些值进不来」——那是设置卡与 profile 行 config 的共同
// 契约，错了不会在装配期抛错，只会让卡片少一行；部署值越界回落默认并告警，其余越界仍被拒绝。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { loggedText } from "../setup-logs.ts";

import {
  BUILTIN_BASE,
  ConfigSchema,
  VOLATILE_KEYS,
  assertDeploymentFields,
  isConfigRefs,
  snapshot,
  type ConfigRefs,
} from "../../lib/settings-schema.ts";

/** 宿主 `resolveConfig` 只经 `~standard.validate` 校验并补默认（见 cordis 的 resolveConfig），
 *  热重载的部署值回落也在这条路上；测试沿同一条路取样，否则验不到越界保护。 */
function parseSettings(input: unknown): ConfigRefs {
  const result = ConfigSchema["~standard"].validate(input);
  if ("then" in result) {
    throw new TypeError("async config validation is not supported");
  }
  if (result.issues) {
    throw new Error(result.issues.map((i) => i.message).join("; "));
  }
  return result.value as ConfigRefs;
}

/** 函数也是非对象：schema 必须拒绝，不能当部署值回落。 */
const notAnObject = (): number => 1;

/** 从 51 键减法里删掉的十四个（guard 七个 + requestRetry 三个），加一个随
 *  `preflightSkipped` 改签名而失去消费者的 `guardPreflightEnabled`。清单在这里**独立手写**：
 *  从实现里数出来的那份只能证明「实现自洽」，证不了「该删的删了」。 */
const REMOVED_KEYS: readonly string[] = Object.freeze([
  "guardFactGateEnabled",
  "guardPreflightEnabled",
  "guardStrictMode",
  "guardSmallEditChars",
  "guardBigEditChars",
  "guardExtraTestDirs",
  "guardRefSearchTools",
  "guardRefSearchStrictTools",
  "requestRetryMax",
  "requestRetryBackoffMs",
  "requestRetryBackoffCapMs",
]);

/** 四段各自的开关：关掉任何一段都等于把那一整块能力从包上摘掉，默认必须全开。 */
const SEGMENT_SWITCHES: readonly string[] = Object.freeze([
  "guardEnabled",
  "gateEnabled",
  "rescueEnabled",
  "lessonsEnabled",
]);

describe("默认底座：四段全开、键面 40", () => {
  it("四段开关默认都是 true", () => {
    for (const key of SEGMENT_SWITCHES) {
      assert.equal(BUILTIN_BASE[key as keyof typeof BUILTIN_BASE], true, key);
    }
  });

  it("键面恰好 40（guard 3 / gate 7 / rescue 14 / lessons 16）", () => {
    assert.equal(Object.keys(BUILTIN_BASE).length, 40);
    assert.equal(Object.keys(ConfigSchema.dict ?? {}).length, 40, "schema 与底座同一组键");
  });

  it("删掉的十四个一个都不在底座里", () => {
    for (const key of REMOVED_KEYS) {
      assert.equal(key in BUILTIN_BASE, false, key);
    }
  });
});

describe("schema 约束：越界当场拒，不拖到运行期", () => {
  it("gateBudgetMs 低于 10 秒被拒", () => {
    assert.throws(() => {
      parseSettings({ gateBudgetMs: 9000 });
    });
  });

  it("gateMaxInjectsPerTurn 超过 5 被拒", () => {
    assert.throws(() => {
      parseSettings({ gateMaxInjectsPerTurn: 6 });
    });
  });

  it("gateStdoutMaxBytes 合法边界被接受", () => {
    assert.equal(snapshot(parseSettings({ gateStdoutMaxBytes: 4096 })).gateStdoutMaxBytes, 4096);
    assert.equal(
      snapshot(parseSettings({ gateStdoutMaxBytes: 1_048_576 })).gateStdoutMaxBytes,
      1_048_576,
    );
  });

  it("五个部署值越界回落内置默认并逐个告警，不让设置条目失败", () => {
    const cases: readonly (readonly [string, unknown, unknown])[] = [
      ["maxRootDepth", -1, 10],
      ["gateStdoutMaxBytes", 1, 65_536],
      ["digestTimeoutMs", 0, 120_000],
      ["decayIntervalMs", 0, 86_400_000],
      ["maxInjectedRules", 1001, 50],
    ];
    for (const [field, value, expected] of cases) {
      const parsed = parseSettings({ [field]: value });
      assert.equal(
        snapshot(parsed)[field as keyof typeof BUILTIN_BASE],
        expected,
        `${field} 回落默认`,
      );
      assert.ok(
        loggedText().includes(`[sentinel] settings 数值字段 ${field} `),
        `${field} 告警点名`,
      );
    }
  });

  it("多个部署值同时越界时每个都回落，其余合法字段保留", () => {
    const parsed = parseSettings({
      gateStdoutMaxBytes: 1,
      digestTimeoutMs: 0,
      maxInjectedRules: 1001,
      lessonsReviveThreshold: 4,
    });
    const plain = snapshot(parsed);
    assert.equal(plain.gateStdoutMaxBytes, 65_536);
    assert.equal(plain.digestTimeoutMs, 120_000);
    assert.equal(plain.maxInjectedRules, 50);
    assert.equal(plain.lessonsReviveThreshold, 4, "合法设置项不受影响");
  });

  it("部署字段以外的越界仍被拒（含类型错误的部署字段以外键）", () => {
    assert.throws(() => {
      parseSettings({ gateStdoutMaxBytes: 1, lessonsReviveThreshold: 1 });
    }, /lessonsReviveThreshold/u);
  });

  it("非对象与函数仍按 schema 拒绝，不走部署值回落", () => {
    for (const input of [42, "x", notAnObject, []]) {
      const result = ConfigSchema["~standard"].validate(input);
      assert.equal("issues" in result, true, `${String(input)} 应被拒绝`);
    }
  });

  it("maxRootDepth 允许 0（不向上找根）", () => {
    assert.equal(snapshot(parseSettings({ maxRootDepth: 0 })).maxRootDepth, 0);
  });

  it("lessonsReviveThreshold 低于 2 被拒（与存储层下限同值）", () => {
    assert.throws(() => {
      parseSettings({ lessonsReviveThreshold: 1 });
    });
  });

  it("合法值补默认后原样交回", () => {
    // 校验结果是**引用面**（volatile 字段被包成 { get }），所以要经 snapshot 才读得到 plain 值——
    // 这条读法与设置条目 apply 收值时的路径同源，断言里的期望值独立写成字面量。
    const plain = snapshot(parseSettings({ gateBudgetMs: 60_000, gateMaxInjectsPerTurn: 3 }));
    assert.equal(plain.gateBudgetMs, 60_000);
    assert.equal(plain.gateMaxInjectsPerTurn, 3);
    assert.equal(plain.lessonsEnabled, BUILTIN_BASE.lessonsEnabled, "其余键落默认");
  });
});

describe("引用面判定：volatile 之外一律 plain", () => {
  it("普通对象不是引用面", () => {
    assert.equal(isConfigRefs({ a: 1 }), false);
  });

  it("非对象一律不是引用面", () => {
    for (const value of [undefined, null, 7, "config", [1]]) {
      assert.equal(isConfigRefs(value), false, String(value));
    }
  });

  it("volatile 键各有引用、部署值仍是 plain，才是引用面", () => {
    const volatile = new Set(VOLATILE_KEYS);
    const refs: Record<string, unknown> = {};
    for (const key of Object.keys(BUILTIN_BASE)) {
      refs[key] = volatile.has(key) ? { get: (): unknown => Reflect.get(BUILTIN_BASE, key) } : 0;
    }
    assert.equal(isConfigRefs(refs), true);
  });

  it("部署字段表与 plain 键对不上时装配期点名", () => {
    assert.throws(() => {
      assertDeploymentFields(["a", "b"], ["a"]);
    }, /deployment field list drifted/u);
    assert.throws(() => {
      assertDeploymentFields(["a"], ["b"]);
    }, /deployment field list drifted/u);
    assert.doesNotThrow(() => {
      assertDeploymentFields(["a", "b"], ["b", "a"]);
    });
  });

  it("volatile 键缺 get 或 get 抛错都不是引用面", () => {
    const volatile = new Set(VOLATILE_KEYS);
    const base: Record<string, unknown> = {};
    for (const key of Object.keys(BUILTIN_BASE)) {
      base[key] = volatile.has(key) ? { get: (): unknown => Reflect.get(BUILTIN_BASE, key) } : 0;
    }
    const missing = { ...base, [VOLATILE_KEYS[0] ?? ""]: {} };
    assert.equal(isConfigRefs(missing), false);
    const arrayKey = VOLATILE_KEYS.find((key) =>
      Array.isArray(BUILTIN_BASE[key as keyof typeof BUILTIN_BASE]),
    );
    assert.ok(arrayKey !== undefined);
    const throwing = {
      ...base,
      [arrayKey]: {
        get: (): unknown => {
          throw new Error("get boom");
        },
      },
    };
    assert.equal(isConfigRefs(throwing), false);
  });
});
