// test/settings/bounds.test.ts —— 卡片读的数字边界与设置 schema 的边界必须逐键同值。

// 两侧各自独立：`lib/settings-bounds.ts` 是给客户端 bundle 的零导入叶子，`ConfigSchema` 是
// 宿主侧的权威定义。任何一侧改了边界而另一侧没跟，这里当场红。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { ConfigSchema, VOLATILE_KEYS } from "../../lib/settings-schema.ts";
import { SETTING_BOUNDS, boundsOf } from "../../lib/settings-bounds.ts";

/** schema 那一格读出来的边界；`meta` 是 schemastery 的公开成员，类型里就写着这三位。 */
function boundsFromSchema(key: string): { min?: number; max?: number; step?: number } {
  const node = ConfigSchema.dict?.[key];
  assert.ok(node !== undefined, `${key} 不在 ConfigSchema 里`);
  const { meta } = node;
  const out: { min?: number; max?: number; step?: number } = {};
  if (typeof meta.min === "number") {
    out.min = meta.min;
  }
  if (typeof meta.max === "number") {
    out.max = meta.max;
  }
  if (typeof meta.step === "number") {
    out.step = meta.step;
  }
  return out;
}

describe("设置边界表", () => {
  it("数字键的边界与 ConfigSchema 逐键同值", () => {
    for (const key of Object.keys(SETTING_BOUNDS)) {
      assert.deepEqual(boundsOf(key), boundsFromSchema(key), `字段 ${key} 的边界漂了`);
    }
  });

  it("schema 里的数字键一个不漏地登记在边界表里", () => {
    const numbers = Object.entries(ConfigSchema.dict ?? {})
      .filter(([, node]) => node.type === "number")
      .map(([key]) => key);
    assert.ok(numbers.length > 0, "schema 里应当有数字键");
    for (const key of numbers) {
      assert.ok(Object.hasOwn(SETTING_BOUNDS, key), `数字键 ${key} 没有登记边界`);
    }
  });

  it("未登记的键交回空边界，不抛错", () => {
    assert.deepEqual(boundsOf("noSuchSetting"), {});
    assert.deepEqual(boundsOf("guardExtraSecretPatterns"), {});
    assert.deepEqual(boundsOf("toString"), {});
  });

  it("部署级非 volatile 键同样有边界（卡片只读展示，但边界仍要与 schema 同源）", () => {
    for (const key of ["digestTimeoutMs", "decayIntervalMs", "maxInjectedRules"]) {
      assert.ok(!VOLATILE_KEYS.includes(key), `${key} 不该是 volatile`);
      assert.deepEqual(boundsOf(key), boundsFromSchema(key));
    }
  });
});
