// test/settings-read.test.ts —— 设置值的防御性读取：数值与数组字段的降级规则。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  isSettingsValue,
  settingsOf,
  settingsReaderAvailable,
  strArray,
} from "../lib/settings-read.ts";
import { BUILTIN_BASE } from "../lib/settings-schema.ts";
import { SETTINGS_READER } from "../lib/settings-names.ts";
import type { SentinelSettings } from "../lib/settings-schema.ts";
import { logged, loggedText } from "./setup-logs.ts";

const healthySettings = (): SentinelSettings => BUILTIN_BASE;
const brokenSettings = (): SentinelSettings => {
  throw new TypeError("read boom");
};

describe("strArray：数组字段的形状与告警", () => {
  it("合法数组原样交回，显式空数组保持为空数组", () => {
    assert.deepEqual(strArray(["grep"], "searchTools"), ["grep"]);
    assert.deepEqual(strArray([], "searchTools"), []);
  });

  it("非数组按未配置处理，缺失值不告警", () => {
    assert.equal(strArray("grep", "searchTools"), undefined);
    assert.equal(strArray(null, "nullField"), undefined);
    assert.equal(strArray({}, "objectField"), undefined);
    assert.equal(strArray(undefined, "searchTools"), undefined);
    assert.ok(loggedText().includes("nullField 不是数组（null）"), "空值要按 null 点名");
    assert.ok(loggedText().includes("objectField 不是数组（object）"), "容器要给形状摘要");
  });

  it("整组都是非字符串项 ⇒ 未配置（不是显式清空）", () => {
    assert.equal(strArray([1, false], "extraTestDirs"), undefined);
  });

  it("部分合法 ⇒ 只留字符串项", () => {
    assert.deepEqual(strArray(["src", 1], "extraTestDirs"), ["src"]);
  });
});

describe("isSettingsValue：数组字段逐项同形状", () => {
  it("字符串数组与非字符串数组分别通过、拒绝", () => {
    const arrayKey = "guardExtraSecretPatterns" as const;
    assert.equal(isSettingsValue({ ...BUILTIN_BASE, [arrayKey]: ["*.pem"] }), true);
    assert.equal(isSettingsValue({ ...BUILTIN_BASE, [arrayKey]: ["*.pem", 1] }), false);
  });
});

describe("settingsOf：另一个条目的取值接口", () => {
  it("读到合法接口时原样交回它的快照", () => {
    assert.equal(
      settingsOf((name) => (name === SETTINGS_READER ? { read: () => BUILTIN_BASE } : undefined)),
      BUILTIN_BASE,
    );
  });

  it("get 抛错时回落内置底座", () => {
    assert.equal(
      settingsOf(() => {
        throw new TypeError("get boom");
      }),
      BUILTIN_BASE,
    );
  });

  it("接口形状不符时回落内置底座", () => {
    assert.equal(
      settingsOf(() => ({ read: 7 })),
      BUILTIN_BASE,
    );
    assert.equal(settingsOf(undefined), BUILTIN_BASE);
  });

  it("快照形状漂移时回落内置底座", () => {
    const broken: unknown[] = [
      { ...BUILTIN_BASE, gateBudgetMs: "5000" },
      { ...BUILTIN_BASE, guardExtraSecretPatterns: "grep" },
      { ...BUILTIN_BASE, lessonsEnabled: undefined },
      null,
    ];
    for (const value of broken) {
      assert.equal(
        settingsOf(() => ({ read: () => value })),
        BUILTIN_BASE,
        JSON.stringify(value),
      );
    }
  });

  it("read 抛错时回落内置底座", () => {
    assert.equal(
      settingsOf(() => ({
        read: () => {
          throw new TypeError("read boom");
        },
      })),
      BUILTIN_BASE,
    );
  });

  it("设置接口恢复后降级告警重置，下一次再坏仍会响", () => {
    settingsOf(() => ({ read: healthySettings }));
    settingsOf(() => ({ read: brokenSettings }));
    settingsOf(() => ({ read: healthySettings }));
    settingsOf(() => ({ read: brokenSettings }));
    const warnings = logged().filter((record) =>
      record.text.includes("设置接口（条目 sentinel-settings）"),
    );
    assert.equal(warnings.length, 2);
  });
});

describe("settingsReaderAvailable：条目卸载竞态下的无告警探针", () => {
  it("接口形状成立时为 true，缺失/形状不符/get 抛错时为 false", () => {
    assert.equal(
      settingsReaderAvailable((name) =>
        name === SETTINGS_READER ? { read: () => BUILTIN_BASE } : undefined,
      ),
      true,
    );
    assert.equal(settingsReaderAvailable(undefined), false);
    assert.equal(
      settingsReaderAvailable(() => ({ read: 7 })),
      false,
    );
    assert.equal(
      settingsReaderAvailable(() => {
        throw new TypeError("get boom");
      }),
      false,
    );
  });

  it("探针本身不读快照、不产生回落告警", () => {
    const before = logged().length;
    settingsReaderAvailable(() => ({ read: 7 }));
    settingsReaderAvailable(() => ({ read: () => BUILTIN_BASE }));
    assert.equal(logged().length, before);
  });
});
