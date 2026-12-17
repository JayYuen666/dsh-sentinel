// test/client/entry-render.test.ts —— 客户端条目注册进去的组件与注入面：分区页、图标、详情卡、共享表单读者。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { isValidElement } from "react";
import type { ReactElement } from "react";
import type { ConfigForm } from "@deepseek-ai/dsh-client-ui-settings/client";
import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import { BUNDLE_PACKAGE_NAME, apply, wireReconnect } from "../../src/client-entry.ts";
import { OverviewPage } from "../../src/pages/overview.ts";
import { GuardPage } from "../../src/pages/guard.ts";
import { GatePage } from "../../src/pages/gate.ts";
import { RescuePage } from "../../src/pages/rescue.ts";
import { LessonsPage } from "../../src/pages/lessons.ts";
import { fakeClientRig, fakeForm } from "./fake-ctx.ts";
import { loggedText } from "../setup-logs.ts";
import type { FakeRegistration, FakeClientRig } from "./fake-ctx.ts";

const SECTION_SLOT = "settings.section";
const ICON_SLOT = "settings.section.icon";
const BUNDLE_SLOT = "plugins.bundle.config";
const PAGE_CLASS = "sentinel-page";
const GLYPH_CLASS = "sentinel-glyph";
const CARD_SUBTITLE_KEY = "cardSubtitle";
const OVERVIEW_ID = "sentinel-overview";
const ACTIVE_ATTR = "data-sentinel-section-icon";

/** 五个分区各自该画哪一页：id 与组件独立写死，避免从实现派生。 */
const EXPECTED_PAGES: readonly (readonly [string, unknown])[] = [
  [OVERVIEW_ID, OverviewPage],
  ["sentinel-guard", GuardPage],
  ["sentinel-gate", GatePage],
  ["sentinel-rescue", RescuePage],
  ["sentinel-lessons", LessonsPage],
];

/** 分区组件的关闭按钮由宿主点击；组件只消费注入面。 */
const CLOSE = (): void => {
  // 不消费关闭动作
};

const ABSENT_LISTENER = (): void => {
  // 订阅回调只用来验证转发
};

const ABSENT_READER = undefined;

function recordOf(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new TypeError("期望一个记录");
  }
  return value;
}

function callOf(value: unknown, args: readonly unknown[]): unknown {
  if (typeof value !== "function") {
    throw new TypeError("期望一个可调用值");
  }
  return Reflect.apply(value, undefined, args);
}

function propsOf(element: ReactElement): Record<string, unknown> {
  return recordOf(element.props);
}

function childOf(element: ReactElement): ReactElement {
  const child = propsOf(element)["children"];
  assert.ok(isValidElement(child), "子节点是一个 React 元素");
  return child;
}

function entryOf(rig: FakeClientRig, slot: string, id: string): FakeRegistration {
  const entry = rig.entries.find(
    (candidate) => candidate.slot === slot && candidate.options["id"] === id,
  );
  assert.ok(entry !== undefined, `${slot}:${id} 已注册`);
  return entry;
}

function bundleEntryOf(rig: FakeClientRig): FakeRegistration {
  const entry = rig.entries.find(
    (candidate) =>
      candidate.slot === BUNDLE_SLOT && candidate.options["key"] === BUNDLE_PACKAGE_NAME,
  );
  assert.ok(entry !== undefined, "详情卡已注册");
  return entry;
}

function injectOf(entry: FakeRegistration): Record<string, unknown> {
  return recordOf(callOf(entry.options["inject"], []));
}

function renderOf(entry: FakeRegistration, props: Record<string, unknown>): ReactElement {
  const element = callOf(entry.component, [props]);
  assert.ok(isValidElement(element), "注册的组件返回一个 React 元素");
  return element;
}

function sectionPropsOf(entry: FakeRegistration): Record<string, unknown> {
  return { close: CLOSE, ...injectOf(entry) };
}

function memberOf(owner: unknown, key: string): unknown {
  return recordOf(owner)[key];
}

describe("客户端条目的组件面", () => {
  it("五个分区组件各自渲染对应页面", () => {
    const rig = fakeClientRig();
    apply(rig.ctx);
    try {
      for (const [id, page] of EXPECTED_PAGES) {
        const entry = entryOf(rig, SECTION_SLOT, id);
        const element = renderOf(entry, sectionPropsOf(entry));
        assert.equal(element.type, "div");
        assert.equal(propsOf(element)["className"], PAGE_CLASS);
        assert.equal(childOf(element).type, page);
      }
    } finally {
      rig.dispose();
    }
  });

  it("分区组件把同一份注入面交给页面", () => {
    const rig = fakeClientRig();
    apply(rig.ctx);
    try {
      const entry = entryOf(rig, SECTION_SLOT, "sentinel-lessons");
      const injected = injectOf(entry);
      const element = renderOf(entry, sectionPropsOf(entry));
      const page = propsOf(childOf(element));
      assert.equal(typeof injected["t"], "function");
      assert.equal(page["scope"], injected["scope"]);
      assert.equal(page["reader"], injected["reader"]);
    } finally {
      rig.dispose();
    }
  });

  it("图标按激活态换属性并带固定几何形", () => {
    const rig = fakeClientRig();
    apply(rig.ctx);
    try {
      const entry = entryOf(rig, ICON_SLOT, "sentinel-gate");
      const active: unknown = renderOf(entry, { size: 16, active: true });
      assert.ok(isValidElement(active), "图标是元素");
      const activeProps = propsOf(active);
      assert.equal(active.type, "span");
      assert.equal(activeProps["className"], "sentinel-icon");
      assert.equal(activeProps[ACTIVE_ATTR], "active");
      assert.deepEqual(activeProps["style"], { width: 16, height: 16 });
      assert.equal(childOf(active).type, "span");
      assert.equal(propsOf(childOf(active))["className"], GLYPH_CLASS);
      assert.equal(propsOf(childOf(active))["children"], "◈");

      const idle: unknown = renderOf(entry, { size: 20, active: false });
      assert.ok(isValidElement(idle), "图标是元素");
      assert.equal(propsOf(idle)[ACTIVE_ATTR], "idle");
      assert.deepEqual(propsOf(idle)["style"], { width: 20, height: 20 });
    } finally {
      rig.dispose();
    }
  });

  it("插件详情卡整页画总览、卡片面只画说明", () => {
    const rig = fakeClientRig();
    apply(rig.ctx);
    try {
      const entry = bundleEntryOf(rig);
      const injected = injectOf(entry);
      const page = renderOf(entry, { view: "page", entryKey: BUNDLE_PACKAGE_NAME, ...injected });
      assert.equal(page.type, "div");
      assert.equal(propsOf(page)["className"], PAGE_CLASS);
      assert.equal(childOf(page).type, OverviewPage);

      const card = renderOf(entry, { view: "card", entryKey: BUNDLE_PACKAGE_NAME, ...injected });
      assert.equal(card.type, "p");
      assert.equal(propsOf(card)["className"], "dsu-muted");
      assert.equal(propsOf(card)["children"], CARD_SUBTITLE_KEY);
    } finally {
      rig.dispose();
    }
  });
});

type Snapshot = ReturnType<ConfigForm<Record<string, unknown>>["getSnapshot"]>;

function snapshotOf(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    status: "ready",
    value: { guardEnabled: true },
    base: undefined,
    user: undefined,
    revision: 2,
    writable: true,
    ...overrides,
  };
}

describe("客户端条目的共享表单读者", () => {
  it("快照引用不变时复用同一份视图，换引用才重建", () => {
    const loading = snapshotOf({
      status: "loading",
      value: undefined,
      revision: undefined,
      writable: false,
    });
    const ready = snapshotOf();
    let swapped = false;
    const form: ConfigForm<Record<string, unknown>> = {
      getSnapshot: () => (swapped ? ready : loading),
      subscribe: () => () => {
        // 无订阅动作
      },
      mutate: () => Promise.resolve(true),
      set: () => Promise.resolve(true),
      unset: () => Promise.resolve(true),
    };
    const rig = fakeClientRig(form);
    apply(rig.ctx);
    try {
      const injected = injectOf(entryOf(rig, SECTION_SLOT, OVERVIEW_ID));
      const { scope } = injected;
      const first = recordOf(callOf(memberOf(scope, "getSnapshot"), []));
      assert.equal(first["status"], "loading");
      assert.deepEqual(first["value"], {});
      assert.equal(first["revision"], undefined);
      assert.equal(callOf(memberOf(scope, "getSnapshot"), []), first);

      swapped = true;
      const next = recordOf(callOf(memberOf(scope, "getSnapshot"), []));
      assert.notEqual(next, first);
      assert.deepEqual(next["value"], { guardEnabled: true });
      assert.equal(next["revision"], 2);
    } finally {
      rig.dispose();
    }
  });

  it("字段没变时上游换新对象也不重建视图", () => {
    let revision = 2;
    const form: ConfigForm<Record<string, unknown>> = {
      getSnapshot: () => snapshotOf({ revision, value: { guardEnabled: true }, status: "ready" }),
      subscribe: () => () => {
        // 无订阅动作
      },
      mutate: () => Promise.resolve(true),
      set: () => Promise.resolve(true),
      unset: () => Promise.resolve(true),
    };
    const rig = fakeClientRig(form);
    apply(rig.ctx);
    try {
      const { scope } = injectOf(entryOf(rig, SECTION_SLOT, OVERVIEW_ID));
      const first = callOf(memberOf(scope, "getSnapshot"), []);
      const sameFields = callOf(memberOf(scope, "getSnapshot"), []);
      assert.equal(sameFields, first, "同值快照复用同一份视图");
      revision = 3;
      const changed = callOf(memberOf(scope, "getSnapshot"), []);
      assert.notEqual(changed, first, "revision 变了才换引用");
    } finally {
      rig.dispose();
    }
  });

  it("数组值按内容逐项比较，键数与长度变化都算新视图", () => {
    let value: Record<string, unknown> = { guardExtraSecretPatterns: ["*.pem"] };
    const form: ConfigForm<Record<string, unknown>> = {
      getSnapshot: () => snapshotOf({ value }),
      subscribe: () => () => {
        // 无订阅动作
      },
      mutate: () => Promise.resolve(true),
      set: () => Promise.resolve(true),
      unset: () => Promise.resolve(true),
    };
    const rig = fakeClientRig(form);
    apply(rig.ctx);
    try {
      const { scope } = injectOf(entryOf(rig, SECTION_SLOT, OVERVIEW_ID));
      const first = callOf(memberOf(scope, "getSnapshot"), []);
      value = { guardExtraSecretPatterns: ["*.pem"] };
      assert.equal(callOf(memberOf(scope, "getSnapshot"), []), first, "同内容的新数组不换视图");
      value = { guardExtraSecretPatterns: ["*.key"] };
      const changedItem = callOf(memberOf(scope, "getSnapshot"), []);
      assert.notEqual(changedItem, first, "数组项变了要换引用");
      value = { guardExtraSecretPatterns: ["*.key", "*.p12"] };
      const changedLength = callOf(memberOf(scope, "getSnapshot"), []);
      assert.notEqual(changedLength, changedItem, "数组长度变了要换引用");
      value = { guardExtraSecretPatterns: ["*.key"], extra: true };
      const changedKeys = callOf(memberOf(scope, "getSnapshot"), []);
      assert.notEqual(changedKeys, changedLength, "键数变了要换引用");
      value = { guardExtraSecretPatterns: ["*.key"] };
      assert.notEqual(
        callOf(memberOf(scope, "getSnapshot"), []),
        changedKeys,
        "键数变少也要换引用",
      );
    } finally {
      rig.dispose();
    }
  });

  it("订阅与写面原样转发给共享表单", () => {
    const forwarded: string[] = [];
    const listeners = new Set<() => void>();
    const form: ConfigForm<Record<string, unknown>> = {
      getSnapshot: () => snapshotOf(),
      subscribe: (listener) => {
        forwarded.push("subscribe");
        listeners.add(listener);
        return () => {
          forwarded.push("dispose");
          listeners.delete(listener);
        };
      },
      mutate: () => Promise.resolve(true),
      set: (field, value) => {
        forwarded.push(`set:${field}:${String(value)}`);
        return Promise.resolve(true);
      },
      unset: (field) => {
        forwarded.push(`unset:${field}`);
        return Promise.resolve(true);
      },
    };
    const rig = fakeClientRig(form);
    apply(rig.ctx);
    try {
      const injected = injectOf(entryOf(rig, SECTION_SLOT, OVERVIEW_ID));
      const { scope } = injected;
      callOf(memberOf(scope, "subscribe"), [ABSENT_LISTENER]);
      assert.equal(listeners.size, 1);
      callOf(memberOf(scope, "set"), ["guardEnabled", false]);
      callOf(memberOf(scope, "unset"), ["guardEnabled"]);
      callOf(memberOf(scope, "subscribe"), [ABSENT_LISTENER]);
      const [second] = [...listeners];
      assert.ok(second !== undefined, "第二个订阅已转发");
      listeners.clear();
      assert.deepEqual(forwarded, [
        "subscribe",
        "set:guardEnabled:false",
        "unset:guardEnabled",
        "subscribe",
      ]);
    } finally {
      rig.dispose();
    }
  });

  it("槽位不回撤除器时卸载不抛", () => {
    const rig = fakeClientRig(fakeForm(), { disposeSlots: false });
    apply(rig.ctx);
    rig.dispose();
    assert.equal(rig.entries.length, 11);
  });
});

describe("连接重建补发", () => {
  it("重置连接时让共享读面补发一次", async () => {
    const rig = fakeClientRig();
    let calls = 0;
    wireReconnect(rig.ctx, () => ({
      reconnect: async () => {
        calls += 1;
        return 1;
      },
    }));
    assert.deepEqual(rig.onEvents, ["connection/reset"]);
    rig.resetConnections();
    await Promise.resolve();
    assert.equal(calls, 1);
  });

  it("没有读面时不补发", () => {
    const rig = fakeClientRig();
    wireReconnect(rig.ctx, () => ABSENT_READER);
    rig.resetConnections();
    assert.deepEqual(rig.onEvents, ["connection/reset"]);
  });

  it("上下文没有全局事件面时只登记 effect", () => {
    const rig = fakeClientRig();
    wireReconnect({ effect: rig.ctx.effect }, () => ABSENT_READER);
    assert.deepEqual(rig.onEvents, []);
    assert.ok(rig.effects.includes("sentinel: reconnect resume"));
  });

  it("订阅不交撤除器时撤除器仍安全可跑", () => {
    const rig = fakeClientRig(fakeForm(), { onDisposer: false });
    wireReconnect(rig.ctx, () => ABSENT_READER);
    assert.doesNotThrow(() => {
      rig.dispose();
    });
  });

  it("补发失败只告警，不让事件派发破坏", async () => {
    const rig = fakeClientRig();
    wireReconnect(rig.ctx, () => ({
      reconnect: async () => {
        throw new Error("boom");
      },
    }));
    rig.resetConnections();
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(loggedText().includes("[sentinel] reconnect resume failed: Error: boom"));
  });
});
