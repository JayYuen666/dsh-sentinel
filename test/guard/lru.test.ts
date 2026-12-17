// test/guard/lru.test.ts —— 记录容量规则：非法容量在入口即抛，LRU 写入按插入序淘汰。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { LEDGER_CAP, lruPut } from "../../lib/guard/lru.ts";

describe("lruPut 的容量规则", () => {
  it("非法容量在入口即抛，不会把整表冲空", () => {
    const map = new Map<string, number>();
    for (const cap of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => {
        lruPut(map, "a", 1, cap);
      }, RangeError);
    }
    assert.equal(map.size, 0);
  });

  it("超容量按插入序淘汰最旧的一条，重复写入刷新位次", () => {
    const map = new Map<string, number>();
    lruPut(map, "a", 1, 2);
    lruPut(map, "b", 2, 2);
    lruPut(map, "a", 3, 2);
    lruPut(map, "c", 4, 2);
    assert.deepEqual([...map.keys()], ["a", "c"]);
    assert.equal(map.get("a"), 3);
  });

  it("默认容量取 LEDGER_CAP：写到第 201 个时第一个被淘汰", () => {
    const map = new Map<string, number>();
    for (let index = 0; index <= LEDGER_CAP; index += 1) {
      lruPut(map, `k${String(index)}`, index);
    }
    assert.equal(map.size, LEDGER_CAP);
    assert.equal(map.has("k0"), false);
  });
});
