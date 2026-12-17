// test/remote/stream-decorator.test.ts —— 流方法的装饰器守卫：官方不返还装饰器时只丢这一条流方法。

import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";

import { loggedText } from "../setup-logs.ts";

vi.mock("@deepseek-ai/dsh-typert-protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@deepseek-ai/dsh-typert-protocol")>();
  return {
    ...actual,
    Remote: (...args: unknown[]): unknown =>
      typeof args[0] === "object" && args[0] !== null
        ? 7
        : Reflect.apply(actual.Remote, undefined, args),
  };
});

describe("流方法的装饰器守卫", () => {
  it("官方不返还装饰器时只告警并放弃这条流方法", async () => {
    const mod = await import("../../lib/remote/service.ts");
    assert.equal(mod.applyStreamDecorator(7, "restore"), false);
    assert.match(loggedText(), /restore is not exposed/u);
  });

  it("装饰器可调用时套到原型方法上", async () => {
    const mod = await import("../../lib/remote/service.ts");
    const seen: unknown[][] = [];
    const decorate = (...args: unknown[]): void => {
      seen.push(args);
    };
    assert.equal(mod.applyStreamDecorator(decorate, "restore"), true);
    assert.equal(seen.length, 1);
  });
});
