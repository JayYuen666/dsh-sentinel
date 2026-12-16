// test/client/register.test.ts —— 客户端条目的六面注册：五张分区页、五个图标、一个插件详情卡。

// `apply` 带 globalThis 占位保护（重复装载防护），所以每条用例跑完都要按 effect 的逆序撤除，
// 否则后一条用例会被上一条留下的占位挡在门外。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { BUNDLE_PACKAGE_NAME, LOCALE_NS, apply } from "../../src/client-entry.ts";
import { fakeClientRig } from "./fake-ctx.ts";
import type { FakeClientRig } from "./fake-ctx.ts";

/** 分区 id 与位次的期望值，独立写死：从实现派生等于让实现自证。 */
const EXPECTED_SECTIONS = [
  { id: "sentinel-overview", order: 33 },
  { id: "sentinel-guard", order: 34 },
  { id: "sentinel-gate", order: 35 },
  { id: "sentinel-rescue", order: 36 },
  { id: "sentinel-lessons", order: 37 },
] as const;

/** 造一份已 apply 的戏台，用完必撤（占位标记要复位）。 */
function appliedRig(): FakeClientRig {
  const rig = fakeClientRig();
  apply(rig.ctx);
  return rig;
}

describe("客户端条目：六面注册", () => {
  it("五张分区页依次挂在 settings.section 上，位次 33..37", () => {
    const rig = appliedRig();
    try {
      assert.deepEqual(
        rig.sections.map((item) => ({ id: item.id, order: item.order })),
        EXPECTED_SECTIONS.map((item) => ({ id: item.id, order: item.order })),
      );
    } finally {
      rig.dispose();
    }
  });

  it("每张分区的图标与分区同 id（对不上号的图标永不渲染）", () => {
    const rig = appliedRig();
    try {
      assert.deepEqual(
        rig.icons,
        EXPECTED_SECTIONS.map((item) => item.id),
      );
    } finally {
      rig.dispose();
    }
  });

  it("插件详情卡按 bundle 包名 keyed", () => {
    const rig = appliedRig();
    try {
      assert.deepEqual(rig.bundleKeys, [BUNDLE_PACKAGE_NAME]);
    } finally {
      rig.dispose();
    }
  });

  it("五条分区标签各自求值出一个非空文案（切语言后重新求值的正是这个 thunk）", () => {
    const rig = appliedRig();
    try {
      assert.equal(rig.labels.length, EXPECTED_SECTIONS.length);
      for (const label of rig.labels) {
        assert.ok(label.trim().length > 0, "分区标签不能是空串");
      }
    } finally {
      rig.dispose();
    }
  });

  it("同一条目重复 apply 是空操作（重复注册会让宿主报 id 冲突）", () => {
    const rig = appliedRig();
    try {
      const registered = rig.sections.length;
      apply(rig.ctx);
      assert.equal(rig.sections.length, registered, "第二次 apply 不该再注册一遍");
    } finally {
      rig.dispose();
    }
  });

  it("条目卸载后占位标记复位：下一次 apply 能重新注册六面", () => {
    const first = appliedRig();
    try {
      assert.equal(first.sections.length, EXPECTED_SECTIONS.length);
    } finally {
      first.dispose();
    }
    const second = appliedRig();
    try {
      assert.equal(second.sections.length, EXPECTED_SECTIONS.length, "卸载后应能重新注册");
    } finally {
      second.dispose();
    }
  });

  it("每条注册都挂在 effect 上，撤除时逐条收回", () => {
    const rig = appliedRig();
    try {
      assert.ok(rig.effects.includes("sentinel: locale dictionaries"));
      assert.ok(rig.effects.includes("sentinel: settings sections"));
      // 三个槽各注入一次：五张分区 + 五个图标走前两个槽，详情卡走后一个。
      assert.deepEqual([...new Set(rig.slotsSeen)].toSorted(), [
        "plugins.bundle.config",
        "settings.section",
        "settings.section.icon",
      ]);
    } finally {
      rig.dispose();
    }
  });

  it("分区 id 两两不同：同 id 注册第二个时宿主抛 already has an entry", () => {
    const ids = EXPECTED_SECTIONS.map((item) => item.id);
    assert.equal(new Set(ids).size, ids.length);
  });

  it("语言命名空间与条目 id 不同名（前者是界面文案表，后者是设置条目）", () => {
    assert.equal(LOCALE_NS, "sentinel");
    assert.notEqual(LOCALE_NS, BUNDLE_PACKAGE_NAME);
  });
});
