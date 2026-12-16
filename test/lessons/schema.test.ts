// test/lessons/schema.test.ts —— 落盘行的逐字段归一。
//
// 这一层回答的是「读到一条漂移记录时，不该让整张卡或整条流水消失」：
// 规则卡只有 `id` 是硬要求，流水行只有 `category` 与 `signature`，其余一律补默认值。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  MAX_DIGEST_KEYS,
  MAX_DIGEST_KEY_CHARS,
  MAX_SOURCES,
  normalizeLessonRow,
  normalizeRuleCardRow,
} from "../../lib/lessons/lesson-schema.ts";

const GATE_FAILURE = "gate-failure";
const PADDED_GATE_FAILURE = " gate-failure ";

describe("normalizeRuleCardRow：规则卡归一", () => {
  it("只给 id 的卡补齐全部默认值，可选字段不落键", () => {
    assert.deepEqual(normalizeRuleCardRow({ id: "r-1" }), {
      id: "r-1",
      project: "default",
      category: "unknown",
      signature: "",
      statement: "",
      status: "archived",
      createdAt: 0,
      updatedAt: 0,
      occurrences: 0,
      sources: [],
      violation: 0,
      suppressed: 0,
      samples: 0,
      recurrences: 0,
      evidence: [],
      origin: "threshold",
    });
  });

  it("缺 id、id 非字符串与空串一律拒绝整张卡", () => {
    for (const value of [{}, { id: 42 }, { id: "" }, { id: null }, null, "r-1"]) {
      assert.equal(normalizeRuleCardRow(value), null);
    }
  });

  it("数值漂移退默认，显式 0 保留", () => {
    const bad = normalizeRuleCardRow({
      id: "r-1",
      createdAt: "昨天",
      updatedAt: -1,
      occurrences: Number.NaN,
      violation: Number.POSITIVE_INFINITY,
      suppressed: null,
      samples: undefined,
      recurrences: [],
    });
    assert.deepEqual(
      [bad?.createdAt, bad?.updatedAt, bad?.occurrences, bad?.violation, bad?.suppressed],
      [0, 0, 0, 0, 0],
    );
    const zero = normalizeRuleCardRow({ id: "r-1", occurrences: 0, createdAt: 7 });
    assert.deepEqual([zero?.occurrences, zero?.createdAt], [0, 7]);
  });

  it("可选时刻缺省与非法都省略键，显式 0 保留", () => {
    const omitted = normalizeRuleCardRow({
      id: "r-1",
      armedAt: -1,
      lastSeenAt: "x",
      lastViolationAt: Number.NaN,
      lastSuppressedAt: undefined,
    });
    for (const key of ["armedAt", "lastSeenAt", "lastViolationAt", "lastSuppressedAt"]) {
      assert.equal(Object.hasOwn(omitted ?? {}, key), false, `${key} 不该落键`);
    }
    const kept = normalizeRuleCardRow({
      id: "r-1",
      armedAt: 0,
      lastSeenAt: 5,
      cwd: "/w",
      lastViolationAt: 6,
      lastSuppressedAt: 7,
    });
    assert.deepEqual(
      [kept?.armedAt, kept?.lastSeenAt, kept?.cwd, kept?.lastViolationAt, kept?.lastSuppressedAt],
      [0, 5, "/w", 6, 7],
    );
  });

  it("状态白名单：四个合法态原样，其余（含缺省）退 archived", () => {
    for (const status of ["candidate", "armed", "demoted", "rejected"]) {
      assert.equal(normalizeRuleCardRow({ id: "r-1", status })?.status, status);
    }
    for (const status of ["archived", "candidate ", "ARMED", undefined, 3]) {
      assert.equal(normalizeRuleCardRow({ id: "r-1", status })?.status, "archived");
    }
  });

  it("来源白名单：三种合法值原样，其余退 threshold", () => {
    for (const origin of ["threshold", "lessons-digest", "manual"]) {
      assert.equal(normalizeRuleCardRow({ id: "r-1", origin })?.origin, origin);
    }
    for (const origin of ["digest", "", undefined, 1]) {
      assert.equal(normalizeRuleCardRow({ id: "r-1", origin })?.origin, "threshold");
    }
  });

  it("普通字符串字段只认类型不认内容；cwd 走非空判，空串省略键", () => {
    const card = normalizeRuleCardRow({
      id: "r-1",
      project: "",
      category: "",
      cwd: "",
      statement: "",
    });
    assert.deepEqual([card?.project, card?.category, card?.statement], ["", "unknown", ""]);
    assert.equal(Object.hasOwn(card ?? {}, "cwd"), false);
  });

  it("来源列表去重、非字符串退 unknown，并保留最近若干个", () => {
    const card = normalizeRuleCardRow({
      id: "r-1",
      sources: ["guard", "", 7, null, "lessons", "guard"],
    });
    assert.deepEqual(card?.sources, ["unknown", "lessons", "guard"]);
    const many = Array.from({ length: MAX_SOURCES + 2 }, (_unused, index) => `s${String(index)}`);
    assert.deepEqual(
      normalizeRuleCardRow({ id: "r-1", sources: many })?.sources,
      many.slice(-MAX_SOURCES),
    );
  });

  it("证据行逐字段归一：signature 与 digestKey 只在非空时落键", () => {
    const card = normalizeRuleCardRow({
      id: "r-1",
      evidence: [
        { ts: 3, source: "guard", detail: "读失败", signature: "a.ts", digestKey: "batch-1" },
        { ts: "x", detail: 42, signature: "", digestKey: "" },
        "不是记录",
      ],
    });
    assert.deepEqual(card?.evidence, [
      { ts: 3, source: "guard", detail: "读失败", signature: "a.ts", digestKey: "batch-1" },
      { ts: 0, source: "unknown", detail: "" },
    ]);
  });

  it("提炼幂等键：空、超长与非字符串都被丢掉，重复只留一个", () => {
    const long = "k".repeat(MAX_DIGEST_KEY_CHARS + 1);
    const card = normalizeRuleCardRow({
      id: "r-1",
      digestKeys: ["b1", "", long, 7, " b1 ", "b2"],
    });
    assert.deepEqual(card?.digestKeys, ["b1", "b2"]);
  });

  it("重复的提炼幂等键移到末尾：淘汰的是最久没出现的那个", () => {
    const card = normalizeRuleCardRow({ id: "r-1", digestKeys: ["b1", "b2", "b1"] });
    assert.deepEqual(card?.digestKeys, ["b2", "b1"]);
  });

  it("提炼幂等键超量时保留最近若干个", () => {
    const keys = Array.from(
      { length: MAX_DIGEST_KEYS + 3 },
      (_unused, index) => `b${String(index)}`,
    );
    const card = normalizeRuleCardRow({ id: "r-1", digestKeys: keys });
    assert.deepEqual(
      card?.digestKeys,
      Array.from({ length: MAX_DIGEST_KEYS }, (_unused, index) => `b${String(index + 3)}`),
    );
  });

  it("没有合法键时 digestKeys 不落键", () => {
    const card = normalizeRuleCardRow({ id: "r-1", digestKeys: ["", 7] });
    assert.equal(Object.hasOwn(card ?? {}, "digestKeys"), false);
  });
});

describe("normalizeLessonRow：流水行归一", () => {
  it("category 与 signature 都必须存在且是非空白字符串，否则整行拒绝", () => {
    for (const value of [
      {},
      { category: GATE_FAILURE },
      { signature: "sig" },
      { category: 42, signature: "sig" },
      { category: GATE_FAILURE, signature: null },
      { category: GATE_FAILURE, signature: "   " },
      null,
    ]) {
      assert.equal(normalizeLessonRow(value), null);
    }
  });

  it("空白 category 归 unknown：漂移行不许折进提炼去重的空桶", () => {
    assert.equal(normalizeLessonRow({ category: "   ", signature: "sig" })?.category, "unknown");
    assert.equal(normalizeLessonRow({ category: "", signature: "sig" })?.category, "unknown");
    assert.equal(
      normalizeLessonRow({ category: PADDED_GATE_FAILURE, signature: "sig" })?.category,
      PADDED_GATE_FAILURE,
    );
  });

  it("可选字段缺省与非法都省略键，显式 0 保留", () => {
    const omitted = normalizeLessonRow({
      category: "c",
      signature: "s",
      cwd: "",
      sessionId: "",
      turn: -1,
    });
    for (const key of ["cwd", "sessionId", "turn", "evidence"]) {
      assert.equal(Object.hasOwn(omitted ?? {}, key), false, `${key} 不该落键`);
    }
    const kept = normalizeLessonRow({
      category: "c",
      signature: "s",
      cwd: "/w",
      sessionId: "s-1",
      turn: 0,
      evidence: { tool: "read" },
    });
    assert.deepEqual(
      [kept?.cwd, kept?.sessionId, kept?.turn, kept?.evidence],
      ["/w", "s-1", 0, { tool: "read" }],
    );
  });

  it("数值与字符串漂移退默认，正文原样保留", () => {
    const row = normalizeLessonRow({
      category: "c",
      signature: "  原样保留  ",
      ts: "昨天",
      project: 7,
      detail: null,
      source: "",
    });
    assert.deepEqual(
      [row?.ts, row?.project, row?.detail, row?.source, row?.signature],
      [0, "default", "", "unknown", "  原样保留  "],
    );
  });

  it("evidence 只在是记录时落键（数组与非对象都不算）", () => {
    for (const evidence of [[], "x", 3, null]) {
      const row = normalizeLessonRow({ category: "c", signature: "s", evidence });
      assert.equal(Object.hasOwn(row ?? {}, "evidence"), false);
    }
  });
});
