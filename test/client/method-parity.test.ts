// test/client/method-parity.test.ts —— 客户端读面与宿主方法表必须逐条对齐。

// 两侧各自独立：`lib/remote/schema.ts` 是宿主注册的 12 个方法（服务端唯一真源），
// `src/remote.ts` 是客户端 descriptor 与读面。少一个 ⇒ 那项读数永远拿不到；
// 多一个 ⇒ 客户端打开一条宿主没注册的通道，只在运行期 404。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  SENTINEL_METHODS,
  SENTINEL_NAMESPACE,
  type SentinelMethodMode,
} from "../../lib/remote/schema.ts";
import { SENTINEL_DESCRIPTORS, SENTINEL_SERVICE_KEY } from "../../src/remote.ts";

/** 宿主方法名 → 客户端读面上的成员名（两者不同名的地方只有这两处）。 */
const READER_MEMBER_OF: Readonly<Record<string, string>> = {
  restore: "watch",
  restoreDecide: "decide",
};

/** 客户端读面暴露的 12 个成员，独立写死。 */
const EXPECTED_READER_MEMBERS = [
  "cancel",
  "decide",
  "lessonAction",
  "lessonDetail",
  "reask",
  "resume",
  "rules",
  "run",
  "state",
  "stats",
  "toggle",
  "watch",
] as const;

describe("客户端读面与宿主方法表对齐", () => {
  it("descriptor 与 SENTINEL_METHODS 逐条同名同模式", () => {
    assert.equal(SENTINEL_DESCRIPTORS.length, SENTINEL_METHODS.length);
    for (const [index, spec] of SENTINEL_METHODS.entries()) {
      const descriptor = SENTINEL_DESCRIPTORS[index];
      assert.ok(descriptor !== undefined, `第 ${String(index)} 条 descriptor 缺失`);
      assert.equal(descriptor.method, spec.name);
      const expectedMode: SentinelMethodMode = spec.mode;
      assert.equal(descriptor.mode ?? "unary", expectedMode, `${spec.name} 的线模式漂了`);
      assert.equal(descriptor.id, `@jayyuen66/dsh-sentinel#${SENTINEL_NAMESPACE}/${spec.name}`);
      assert.equal(descriptor.service, SENTINEL_NAMESPACE);
      assert.equal(descriptor.namespace, SENTINEL_NAMESPACE);
    }
  });

  it("流方法只声明取消参，不进业务参数表", () => {
    const stream = SENTINEL_DESCRIPTORS.filter((item) => item.mode === "stream");
    assert.equal(stream.length, 1, "本包只有 restore 一条流方法");
    const [restore] = stream;
    assert.ok(restore !== undefined);
    assert.deepEqual(restore.cancellation, { parameter: "signal" });
    const requestParameters = restore.parameters.filter((item) => item.source === "json");
    assert.equal(requestParameters.length, 1, "restore 的业务参数仍是那个 request");
  });

  it("无参方法不带 request 参数（state 与 stats）", () => {
    for (const name of ["state", "stats"]) {
      const descriptor = SENTINEL_DESCRIPTORS.find((item) => item.method === name);
      assert.ok(descriptor !== undefined, `${name} 缺 descriptor`);
      assert.deepEqual(descriptor.parameters, [], `${name} 不该带参数`);
    }
  });

  it("读面的 12 个成员覆盖方法表，一个不多一个不少", () => {
    const members = SENTINEL_METHODS.map((spec) => READER_MEMBER_OF[spec.name] ?? spec.name);
    assert.deepEqual(members.toSorted(), EXPECTED_READER_MEMBERS.toSorted());
  });

  it("线上服务键钉死为 remote:sentinel 字面量（独立于命名空间常量与键构造 helper）", () => {
    assert.equal(SENTINEL_SERVICE_KEY, "remote:sentinel");
  });
});
