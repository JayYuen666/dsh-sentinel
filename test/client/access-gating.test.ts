// test/client/access-gating.test.ts —— remoteAccess 门控：按端点准入注册/撤除分区，读面跟随根端点。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { BUNDLE_PACKAGE_NAME, apply } from "../../src/client-entry.ts";
import { fakeClientRig, fakeForm } from "./fake-ctx.ts";
import type { FakeClientRig } from "./fake-ctx.ts";

/** 可编程的假 remoteAccess：答案按端点在表里，翻转时同步安装或撤除回调副作用。 */
interface FakeRemoteAccess {
  readonly whenAccess: (action: string, attach: () => () => void) => () => void;
  readonly setAllowed: (action: string, allowed: boolean) => void;
}

interface Controller {
  readonly action: string;
  readonly attach: () => () => void;
  active: boolean;
  dispose: (() => void) | undefined;
}

function fakeRemoteAccess(allowed: Readonly<Record<string, boolean>>): FakeRemoteAccess {
  const answers = new Map<string, boolean>(Object.entries(allowed));
  const controllers = new Set<Controller>();
  const uninstall = (controller: Controller): void => {
    const { dispose } = controller;
    controller.dispose = undefined;
    dispose?.();
  };
  const reconcile = (controller: Controller): void => {
    const wanted = answers.get(controller.action) === true;
    if (wanted === controller.active) {
      return;
    }
    controller.active = wanted;
    if (wanted) {
      controller.dispose = controller.attach();
      return;
    }
    uninstall(controller);
  };
  return {
    whenAccess: (action, attach) => {
      const controller: Controller = { action, attach, active: false, dispose: undefined };
      controllers.add(controller);
      reconcile(controller);
      return () => {
        controllers.delete(controller);
        if (controller.active) {
          controller.active = false;
          uninstall(controller);
        }
      };
    },
    setAllowed: (action, allowedNow) => {
      answers.set(action, allowedNow);
      for (const controller of controllers) {
        if (controller.action === action) {
          reconcile(controller);
        }
      }
    },
  };
}

const ENDPOINT_STATE = "sentinel/state";
const ENDPOINT_STATS = "sentinel/stats";
const ENDPOINT_RESTORE = "sentinel/restore";
const ENDPOINT_RESTORE_DECIDE = "sentinel/restoreDecide";
const ENDPOINT_RULES = "sentinel/rules";
const ENDPOINT_LESSON_DETAIL = "sentinel/lessonDetail";
const ENDPOINT_LESSON_ACTION = "sentinel/lessonAction";
const ENDPOINT_RESUME = "sentinel/resume";

const SECTION_GATE = "sentinel-gate";
const SECTION_GUARD = "sentinel-guard";
const SECTION_LESSONS = "sentinel-lessons";
const SECTION_OVERVIEW = "sentinel-overview";
const SECTION_RESCUE = "sentinel-rescue";

const ALL_ENDPOINTS = [
  ENDPOINT_STATE,
  ENDPOINT_STATS,
  ENDPOINT_RESTORE,
  ENDPOINT_RESTORE_DECIDE,
  ENDPOINT_RULES,
  ENDPOINT_LESSON_DETAIL,
  ENDPOINT_LESSON_ACTION,
  ENDPOINT_RESUME,
] as const;

const GUARD_RESCUE = [SECTION_GUARD, SECTION_RESCUE];

function allAllowed(): Record<string, boolean> {
  return Object.fromEntries(ALL_ENDPOINTS.map((action) => [action, true]));
}

function appliedRig(access: FakeRemoteAccess, remote?: unknown): FakeClientRig {
  const rig = fakeClientRig(fakeForm(), {
    remoteAccess: access,
    remote: remote ?? { $mount: async (): Promise<undefined> => undefined },
  });
  apply(rig.ctx);
  return rig;
}

function sectionIdsOf(rig: FakeClientRig): string[] {
  return rig.sections.map((item) => item.id).toSorted();
}

describe("remoteAccess 门控", () => {
  it("端点全放行时六面注册齐全，并登记门控 effect", () => {
    const access = fakeRemoteAccess(allAllowed());
    const rig = appliedRig(access);
    try {
      assert.equal(rig.sections.length, 5);
      assert.equal(rig.icons.length, 5);
      assert.deepEqual(rig.bundleKeys, [BUNDLE_PACKAGE_NAME]);
      assert.ok(rig.effects.includes("sentinel: remote access gate"));
    } finally {
      rig.dispose();
    }
  });

  it("remoteAccess 读取抛错时按不设门降级，分区全部注册", () => {
    const rig = fakeClientRig(fakeForm(), { remoteAccessThrows: true });
    apply(rig.ctx);
    try {
      assert.equal(rig.sections.length, 5);
      assert.equal(rig.icons.length, 5);
      assert.deepEqual(rig.bundleKeys, [BUNDLE_PACKAGE_NAME]);
      assert.ok(!rig.effects.includes("sentinel: remote access gate"));
    } finally {
      rig.dispose();
    }
  });

  it("全部拒绝时只保留不调用远端端点的 Guard / Rescue 两页", () => {
    const access = fakeRemoteAccess({});
    const rig = appliedRig(access);
    try {
      assert.deepEqual(sectionIdsOf(rig), GUARD_RESCUE);
      assert.deepEqual(rig.icons.toSorted(), GUARD_RESCUE);
      assert.deepEqual(rig.bundleKeys, []);
      const guard = rig.entries.find((entry) => entry.options["id"] === SECTION_GUARD);
      assert.ok(guard !== undefined);
      const injected = Reflect.apply(
        guard.options["inject"] as () => { reader?: unknown },
        undefined,
        [],
      );
      assert.equal(injected.reader, undefined, "根端点未放行时读面缺席");
    } finally {
      rig.dispose();
    }
  });

  it("根端点翻转时按页面端点集合成组注册与撤除", () => {
    const access = fakeRemoteAccess({ ...allAllowed(), [ENDPOINT_STATE]: false });
    const rig = appliedRig(access);
    try {
      access.setAllowed(ENDPOINT_STATE, true);
      assert.deepEqual(sectionIdsOf(rig), [
        SECTION_GATE,
        SECTION_GUARD,
        SECTION_LESSONS,
        SECTION_OVERVIEW,
        SECTION_RESCUE,
      ]);
      const guard = rig.entries.find((entry) => entry.options["id"] === SECTION_GUARD);
      assert.ok(guard !== undefined);
      const injected = Reflect.apply(
        guard.options["inject"] as () => { reader?: unknown },
        undefined,
        [],
      );
      assert.notEqual(injected.reader, undefined, "根端点放行后读面可用");

      access.setAllowed(ENDPOINT_STATE, false);
      assert.deepEqual(sectionIdsOf(rig), GUARD_RESCUE);
      assert.deepEqual(rig.bundleKeys, []);

      access.setAllowed(ENDPOINT_STATE, true);
      assert.equal(rig.sections.length, 5);
      assert.equal(rig.bundleKeys.length, 1);
    } finally {
      rig.dispose();
    }
  });

  it("重连补发同时受 resume 与 state 端点门控，未放行时不造读面", () => {
    let mounts = 0;
    const pendingMount = Promise.withResolvers<undefined>().promise;
    const remote = {
      $mount: (): Promise<undefined> => {
        mounts += 1;
        // 永不落定的挂载：只观察是否发起，不触发重连告警。
        return pendingMount;
      },
    };
    const access = fakeRemoteAccess({ ...allAllowed(), [ENDPOINT_RESUME]: false });
    const rig = appliedRig(access, remote);
    try {
      rig.resetConnections();
      assert.equal(mounts, 0, "resume 未放行时不发起重连补发");
      access.setAllowed(ENDPOINT_RESUME, true);
      rig.resetConnections();
      assert.equal(mounts, 1, "resume 放行后重连补发挂载读面");
      access.setAllowed(ENDPOINT_STATE, false);
      rig.resetConnections();
      assert.equal(mounts, 1, "根端点撤除后不再发起新的补发");
    } finally {
      rig.dispose();
    }
  });

  it("总览与经验页分别受 stats 与 lessonAction 端点门控", () => {
    const access = fakeRemoteAccess({
      ...allAllowed(),
      [ENDPOINT_STATS]: false,
      [ENDPOINT_LESSON_ACTION]: false,
    });
    const rig = appliedRig(access);
    try {
      assert.deepEqual(sectionIdsOf(rig), [SECTION_GATE, SECTION_GUARD, SECTION_RESCUE]);
      assert.deepEqual(rig.bundleKeys, []);
      access.setAllowed(ENDPOINT_STATS, true);
      assert.deepEqual(sectionIdsOf(rig), [
        SECTION_GATE,
        SECTION_GUARD,
        SECTION_OVERVIEW,
        SECTION_RESCUE,
      ]);
      assert.deepEqual(rig.bundleKeys, [BUNDLE_PACKAGE_NAME]);
      access.setAllowed(ENDPOINT_LESSON_ACTION, true);
      assert.equal(rig.sections.length, 5);
      assert.equal(rig.bundleKeys.length, 1);
      access.setAllowed(ENDPOINT_STATS, false);
      assert.deepEqual(sectionIdsOf(rig), [
        SECTION_GATE,
        SECTION_GUARD,
        SECTION_LESSONS,
        SECTION_RESCUE,
      ]);
      assert.deepEqual(rig.bundleKeys, []);
    } finally {
      rig.dispose();
    }
  });

  it("多端点页面需要全部端点放行：restore 未放行时总览与详情卡缺席、门禁页在位", () => {
    const access = fakeRemoteAccess({
      ...allAllowed(),
      [ENDPOINT_RESTORE]: false,
      [ENDPOINT_RESTORE_DECIDE]: false,
    });
    const rig = appliedRig(access);
    try {
      assert.deepEqual(sectionIdsOf(rig), [
        SECTION_GATE,
        SECTION_GUARD,
        SECTION_LESSONS,
        SECTION_RESCUE,
      ]);
      assert.deepEqual(rig.bundleKeys, []);
      access.setAllowed(ENDPOINT_RESTORE, true);
      assert.deepEqual(rig.bundleKeys, []);
      access.setAllowed(ENDPOINT_RESTORE_DECIDE, true);
      assert.equal(rig.sections.length, 5);
      assert.equal(rig.bundleKeys.length, 1);
      access.setAllowed(ENDPOINT_RULES, false);
      assert.deepEqual(sectionIdsOf(rig), [
        SECTION_GATE,
        SECTION_GUARD,
        SECTION_OVERVIEW,
        SECTION_RESCUE,
      ]);
    } finally {
      rig.dispose();
    }
  });
});
