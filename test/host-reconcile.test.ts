// test/host-reconcile.test.ts —— 宿主服务变更触发的段级重判与装卸。

import { describe, it, onTestFinished, vi } from "vitest";
import assert from "node:assert/strict";

import { apply, RUNTIME_SERVICE } from "../host.ts";
import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import { BUILTIN_BASE } from "../lib/settings-schema.ts";
import { SETTINGS_READER } from "../lib/settings-names.ts";
import { LESSON_LOOP_SERVICE } from "../lib/lessons/wire.ts";
import type { WiringHost } from "../lib/core/wiring.ts";
import { loggedText } from "./setup-logs.ts";

const SENTINEL_SERVICE = "sentinel";
const SETTLE_TIMEOUT = 2000;
const INTERNAL_SERVICE = "internal/service";
const DANGER_GUARD_STATS = "dangerGuardStats";
const QUALITY_GATE = "qualityGate";
const SESSION_RESCUE = "sessionRescue";
const FS_OBSERVED = "fs/observed";
const AGENT_ERROR_EVENT = "agent/error";
const AGENT_PRE_STEP_EVENT = "agent/pre-step";

function noop(): void {
  /* 空操作 */
}

function injectPlaceholder(): unknown {
  throw new Error("inject placeholder");
}

type Listener = (...args: never[]) => unknown;

function recordOf(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value), "expected a record");
  return value;
}

function callableOf(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === "function";
}

function fieldOf(target: unknown, key: string): unknown {
  const readable = (typeof target === "object" && target !== null) || typeof target === "function";
  return readable ? Reflect.get(target, key) : undefined;
}

interface FiberRecord {
  readonly deps: readonly string[];
  readonly callback: (child: WiringHost) => unknown;
  readonly fiber: { disposed: boolean };
}

interface DynamicRig {
  readonly ctx: Record<string, unknown>;
  readonly services: Map<string, unknown>;
  readonly provided: Map<string, unknown>;
  readonly listeners: Map<string, Set<Listener>>;
  readonly guards: unknown[];
  readonly tools: Record<string, unknown>[];
  readonly fibers: FiberRecord[];
  readonly effects: { label: string; cleanup?: () => unknown }[];
  readonly disposeCounts: { guard: number; tool: number; fiber: number; effect: number };
  readonly emit: (event: string, ...args: unknown[]) => void;
  readonly runtimeState: () => Record<string, unknown>;
  readonly gateRuntime: () => unknown;
  readonly setGuardThrow: (throws: boolean) => void;
  readonly setGuardDisposeThrow: (throws: boolean) => void;
  readonly setInjectResult: (factory: (() => unknown) | undefined) => void;
  readonly setThrowEffectLabel: (label: string | undefined) => void;
}

function dynamicRigOf(
  options: {
    readonly services?: ReadonlyMap<string, unknown>;
    readonly throwEffectLabel?: string;
    readonly withoutProvide?: boolean;
    readonly prototypeTools?: boolean;
  } = {},
): DynamicRig {
  const services =
    options.services === undefined ? new Map<string, unknown>() : new Map(options.services);
  if (!services.has(SETTINGS_READER)) {
    services.set(SETTINGS_READER, { read: () => BUILTIN_BASE });
  }
  const provided = new Map<string, unknown>();
  const listeners = new Map<string, Set<Listener>>();
  const guards: unknown[] = [];
  const tools: Record<string, unknown>[] = [];
  const fibers: FiberRecord[] = [];
  const effects: { label: string; cleanup?: () => unknown }[] = [];
  const disposeCounts = { guard: 0, tool: 0, fiber: 0, effect: 0 };
  let guardThrows = false;
  let guardDisposeThrows = false;
  let injectResult: (() => unknown) | undefined;
  let throwEffectLabel: string | undefined = options.throwEffectLabel;

  const on = (event: string, listener: Listener): (() => void) => {
    const bucket = listeners.get(event) ?? new Set<Listener>();
    bucket.add(listener);
    listeners.set(event, bucket);
    return (): void => {
      bucket.delete(listener);
      if (bucket.size === 0) {
        listeners.delete(event);
      }
    };
  };
  const effect = (factory: () => () => unknown, label: string): (() => void) => {
    // 与 cordis 一致：factory 立即执行并交回撤除器。
    const cleanup = factory();
    if (throwEffectLabel === label) {
      throw new Error(`effect boom: ${label}`);
    }
    let released = false;
    const release = (): void => {
      if (released) {
        return;
      }
      released = true;
      disposeCounts.effect += 1;
      cleanup();
    };
    effects.push({ label, cleanup: release });
    return release;
  };
  let inject: (deps: readonly string[], mount: (child: WiringHost) => unknown) => unknown =
    injectPlaceholder;
  // type-escape: 测试子上下文只提供守卫段实际读取的注入面，fs 的方法在本测试路径不会被调用。
  const childFace = {
    sessionProjections: {
      register: () => ({
        stateOf: (): unknown => ({ calls: [], results: [], length: 0, dropped: false }),
        dispose: noop,
      }),
    },
    fs: {},
    inject,
    on,
    effect,
    get: (name: string): unknown => services.get(name),
  };
  // type-escape: 测试子上下文只提供守卫段实际读取的注入面，fs 的方法在本测试路径不会被调用。
  const childOf = (): WiringHost => childFace as unknown as WiringHost;
  inject = (deps: readonly string[], mount: (child: WiringHost) => unknown): unknown => {
    const fiber = { disposed: false };
    const record: FiberRecord = { deps: [...deps], callback: mount, fiber };
    fibers.push(record);
    mount(childOf());
    const raw =
      injectResult === undefined
        ? {
            dispose: (): void => {
              if (fiber.disposed) {
                return;
              }
              fiber.disposed = true;
              disposeCounts.fiber += 1;
            },
          }
        : injectResult();
    return raw;
  };
  const toolsService = {
    get: (name: string): unknown => services.get(name),
    getAll: (): unknown[] => [...services.values()],
    guard: (predicate: unknown): (() => void) => {
      if (guardThrows) {
        throw new Error("guard boom");
      }
      guards.push(predicate);
      let installed = true;
      return (): void => {
        if (!installed) {
          return;
        }
        installed = false;
        if (guardDisposeThrows) {
          throw new Error("guard dispose boom");
        }
        const index = guards.indexOf(predicate);
        if (index !== -1) {
          guards.splice(index, 1);
        }
        disposeCounts.guard += 1;
      };
    },
    register: (tool: unknown): (() => void) => {
      const entry = recordOf(tool);
      tools.push(entry);
      let installed = true;
      return (): void => {
        if (!installed) {
          return;
        }
        installed = false;
        const index = tools.indexOf(entry);
        if (index !== -1) {
          tools.splice(index, 1);
        }
        disposeCounts.tool += 1;
      };
    },
  };
  const provide = (name: string, value: unknown): (() => void) => {
    if (services.has(name)) {
      throw new Error(`service already provided: ${name}`);
    }
    services.set(name, value);
    let installed = true;
    return (): void => {
      if (!installed) {
        return;
      }
      installed = false;
      if (services.get(name) === value) {
        services.delete(name);
      }
    };
  };
  const ctxBase: Record<string, unknown> = {
    settings: {},
    std: { timer: { timeout: (): (() => void) => noop } },
    ...(options.withoutProvide === true ? {} : { provide }),
    get: (name: string): unknown => services.get(name),
    on,
    effect,
    inject,
    reflect: {
      provide: (name: string, value?: unknown): void => {
        provided.set(name, value);
        services.set(name, value);
      },
    },
  };
  const proto = { tools: toolsService };
  const derived = Object.create(proto) as Record<string, unknown>;
  const ctx: Record<string, unknown> =
    options.prototypeTools === true ? Object.assign(derived, ctxBase) : { ...proto, ...ctxBase };
  const emit = (event: string, ...args: unknown[]): void => {
    const bucket = listeners.get(event);
    if (bucket === undefined) {
      return;
    }
    for (const listener of new Set(bucket)) {
      Reflect.apply(listener, undefined, args);
    }
  };
  const runtimeDeps = (): Record<string, unknown> => {
    const service = services.get(SENTINEL_SERVICE);
    return recordOf(fieldOf(service, "deps"));
  };
  const runtimeState = (): Record<string, unknown> => {
    const read = runtimeDeps()["state"];
    assert.ok(callableOf(read));
    return recordOf(Reflect.apply(read, undefined, []));
  };
  const gateRuntime = (): unknown => {
    const read = runtimeDeps()["gate"];
    assert.ok(callableOf(read));
    return Reflect.apply(read, undefined, []);
  };
  const rig: DynamicRig = {
    ctx,
    services,
    provided,
    listeners,
    guards,
    tools,
    fibers,
    effects,
    disposeCounts,
    emit,
    runtimeState,
    gateRuntime,
    setGuardThrow: (throws: boolean): void => {
      guardThrows = throws;
    },
    setGuardDisposeThrow: (throws: boolean): void => {
      guardDisposeThrows = throws;
    },
    setInjectResult: (factory: (() => unknown) | undefined): void => {
      injectResult = factory;
    },
    setThrowEffectLabel: (label: string | undefined): void => {
      throwEffectLabel = label;
    },
  };
  onTestFinished(() => {
    for (const entry of effects.toReversed()) {
      entry.cleanup?.();
    }
  });
  return rig;
}

const FOREIGN_SERVICES: readonly string[] = [
  DANGER_GUARD_STATS,
  QUALITY_GATE,
  SESSION_RESCUE,
  "lessonLoop",
];

function foreignMapOf(): Map<string, unknown> {
  return new Map<string, unknown>(FOREIGN_SERVICES.map((name) => [name, { marker: name }]));
}

function toolNamesOf(rig: DynamicRig): string[] {
  return rig.tools.map((tool) => String(fieldOf(tool, "name")));
}

function yieldedOf(rig: DynamicRig): unknown {
  const state = rig.runtimeState();
  return fieldOf(state, "yielded");
}

const ALL_SEGMENTS = ["guard", "gate", "rescue", "lessons"] as const;

function hasListener(rig: DynamicRig, event: string): boolean {
  const bucket = rig.listeners.get(event);
  return bucket !== undefined && bucket.size > 0;
}

describe("宿主服务变更：段级动态重接线", () => {
  it("服务属性只挂在 Cordis 原型上时守卫仍挂到真实的 tools 服务", async () => {
    const rig = dynamicRigOf({ prototypeTools: true });
    await apply(rig.ctx);
    assert.equal(rig.guards.length, 1);
    assert.equal(
      rig.tools.some((tool) => tool["name"] === "sentinel_preview"),
      true,
    );
  });

  it("同能力服务全部撤下时四段接回，重新出现时四段再让出", async () => {
    const rig = dynamicRigOf({ services: foreignMapOf() });
    await apply(rig.ctx);
    assert.deepEqual(yieldedOf(rig), [...ALL_SEGMENTS]);
    assert.equal(rig.guards.length, 0, "让出期间不挂守卫");
    assert.equal(rig.gateRuntime(), undefined, "让出期间不建门禁运行时");
    assert.deepEqual(toolNamesOf(rig), ["sentinel_status"], "只保留插件级状态工具");

    for (const name of FOREIGN_SERVICES) {
      rig.services.delete(name);
    }
    // 连续两次服务变更：第一次重判进行中时第二次到来，必须补跑一轮。
    rig.emit(INTERNAL_SERVICE, DANGER_GUARD_STATS);
    rig.emit(INTERNAL_SERVICE, QUALITY_GATE);
    await vi.waitFor(
      () => {
        assert.deepEqual(yieldedOf(rig), []);
        assert.ok(rig.gateRuntime() !== undefined);
        assert.equal(rig.guards.length, 1);
        assert.ok(hasListener(rig, FS_OBSERVED));
        assert.ok(hasListener(rig, AGENT_ERROR_EVENT));
        assert.ok(hasListener(rig, AGENT_PRE_STEP_EVENT));
      },
      { timeout: SETTLE_TIMEOUT },
    );
    assert.equal(rig.guards.length, 1, "守卫段接回后重新挂守卫");
    assert.ok(toolNamesOf(rig).includes("sentinel_preview"), "预判工具随守卫段接回");
    assert.ok(hasListener(rig, "agent/turn-stopping"), "门禁段接回后订阅回合结束");
    assert.ok(hasListener(rig, AGENT_ERROR_EVENT), "中断恢复段接回后订阅错误事件");
    assert.ok(hasListener(rig, AGENT_PRE_STEP_EVENT), "经验段接回后订阅回合首步");
    assert.ok(hasListener(rig, FS_OBSERVED), "守卫段接回后重新订阅文件观察");
    assert.equal(rig.services.has(LESSON_LOOP_SERVICE), true, "经验段接回后提供自身服务");
    const gate = recordOf(rig.gateRuntime());
    const { batches } = gate;
    assert.ok(batches instanceof Map);
    const controller = new AbortController();
    batches.set("s1", controller);

    for (const [name, value] of foreignMapOf()) {
      rig.services.set(name, value);
    }
    rig.emit(INTERNAL_SERVICE, DANGER_GUARD_STATS);
    await vi.waitFor(
      () => {
        assert.deepEqual(yieldedOf(rig), [...ALL_SEGMENTS]);
        assert.equal(rig.gateRuntime(), undefined);
        assert.equal(rig.guards.length, 0);
        assert.equal(hasListener(rig, FS_OBSERVED), false);
        assert.equal(hasListener(rig, AGENT_PRE_STEP_EVENT), false);
      },
      { timeout: SETTLE_TIMEOUT },
    );
    assert.equal(rig.guards.length, 0, "守卫让出后撤下守卫");
    assert.deepEqual(toolNamesOf(rig), ["sentinel_status"], "预判工具随守卫段撤下");
    assert.equal(hasListener(rig, "agent/turn-stopping"), false, "门禁段撤下后移除回合订阅");
    assert.equal(hasListener(rig, AGENT_ERROR_EVENT), false, "中断恢复段撤下后移除错误订阅");
    assert.equal(hasListener(rig, AGENT_PRE_STEP_EVENT), false, "经验段撤下后移除首步订阅");
    assert.equal(hasListener(rig, FS_OBSERVED), false, "守卫段撤下后移除文件观察订阅");
    assert.equal(controller.signal.aborted, true, "门禁段撤下时中止在途批次");
    assert.equal(batches.size, 0, "门禁段撤下时清空批次表");
    assert.ok(rig.services.get(LESSON_LOOP_SERVICE) !== undefined, "外部服务接管后保持在场");
    const ledgerFiber = rig.fibers.find((entry) => entry.deps.includes("sessionProjections"));
    const fsFiber = rig.fibers.find((entry) => entry.deps.includes("fs"));
    assert.ok(ledgerFiber !== undefined);
    assert.ok(fsFiber !== undefined);
    assert.equal(ledgerFiber.fiber.disposed, true, "守卫段撤下时释放记录注入 fiber");
    assert.equal(fsFiber.fiber.disposed, true, "守卫段撤下时释放文件观察注入 fiber");
  });

  it("段卸下后迟到的注入回调不再执行", async () => {
    const rig = dynamicRigOf({ services: foreignMapOf() });
    await apply(rig.ctx);
    for (const name of FOREIGN_SERVICES) {
      rig.services.delete(name);
    }
    rig.emit(INTERNAL_SERVICE, QUALITY_GATE);
    await vi.waitFor(
      () => {
        assert.deepEqual(yieldedOf(rig), []);
        assert.equal(rig.guards.length, 1);
        assert.ok(hasListener(rig, FS_OBSERVED));
      },
      { timeout: SETTLE_TIMEOUT },
    );
    for (const [name, value] of foreignMapOf()) {
      rig.services.set(name, value);
    }
    rig.emit(INTERNAL_SERVICE, QUALITY_GATE);
    await vi.waitFor(
      () => {
        assert.deepEqual(yieldedOf(rig), [...ALL_SEGMENTS]);
        assert.equal(rig.guards.length, 0);
        assert.equal(hasListener(rig, FS_OBSERVED), false);
      },
      { timeout: SETTLE_TIMEOUT },
    );
    const first = rig.fibers.find((entry) => entry.deps.includes("sessionProjections"));
    assert.ok(first !== undefined);
    const effectCount = rig.effects.length;
    assert.equal(first.callback({ sessionProjections: {}, on: noop }), undefined);
    assert.equal(rig.effects.length, effectCount, "已关闭段的注入回调不再挂 effect");
  });

  it("注入交回非对象或无 dispose 时不收集", async () => {
    const rig = dynamicRigOf({ services: foreignMapOf() });
    let result: unknown = 7;
    rig.setInjectResult(() => result);
    await apply(rig.ctx);
    for (const name of FOREIGN_SERVICES) {
      rig.services.delete(name);
    }
    rig.emit(INTERNAL_SERVICE, QUALITY_GATE);
    await vi.waitFor(
      () => {
        assert.deepEqual(yieldedOf(rig), []);
        assert.equal(rig.guards.length, 1);
        assert.ok(hasListener(rig, FS_OBSERVED));
      },
      { timeout: SETTLE_TIMEOUT },
    );
    for (const [name, value] of foreignMapOf()) {
      rig.services.set(name, value);
    }
    rig.emit(INTERNAL_SERVICE, QUALITY_GATE);
    await vi.waitFor(
      () => {
        assert.deepEqual(yieldedOf(rig), [...ALL_SEGMENTS]);
      },
      { timeout: SETTLE_TIMEOUT },
    );
    result = { dispose: 7 };
    for (const name of FOREIGN_SERVICES) {
      rig.services.delete(name);
    }
    rig.emit(INTERNAL_SERVICE, QUALITY_GATE);
    await vi.waitFor(
      () => {
        assert.deepEqual(yieldedOf(rig), []);
        assert.equal(rig.guards.length, 1);
        assert.ok(hasListener(rig, FS_OBSERVED));
      },
      { timeout: SETTLE_TIMEOUT },
    );
    for (const [name, value] of foreignMapOf()) {
      rig.services.set(name, value);
    }
    rig.emit(INTERNAL_SERVICE, QUALITY_GATE);
    await vi.waitFor(
      () => {
        assert.deepEqual(yieldedOf(rig), [...ALL_SEGMENTS]);
      },
      { timeout: SETTLE_TIMEOUT },
    );
    assert.equal(rig.disposeCounts.fiber, 0, "非 Fiber 形状的注入结果不产生释放动作");
  });

  it("重判时装配抛错只记录告警，后续服务变更仍可重试", async () => {
    const rig = dynamicRigOf({ services: foreignMapOf() });
    await apply(rig.ctx);
    rig.setGuardThrow(true);
    for (const name of FOREIGN_SERVICES) {
      rig.services.delete(name);
    }
    rig.emit(INTERNAL_SERVICE, DANGER_GUARD_STATS);
    await vi.waitFor(
      () => {
        assert.match(loggedText(), /segment reconcile failed: Error: guard boom/u);
      },
      { timeout: SETTLE_TIMEOUT },
    );
    assert.equal(rig.guards.length, 0);
    rig.setGuardThrow(false);
    rig.emit(INTERNAL_SERVICE, DANGER_GUARD_STATS);
    await vi.waitFor(
      () => {
        assert.deepEqual(yieldedOf(rig), []);
        assert.equal(rig.guards.length, 1);
      },
      { timeout: SETTLE_TIMEOUT },
    );
    const [fiber] = rig.fibers.length > 0 ? [rig.fibers[0]] : [undefined];
    assert.ok(fiber !== undefined);
  });

  it("门禁段卸载时批次表缺席也能照常清理", async () => {
    const rig = dynamicRigOf();
    await apply(rig.ctx);
    const gate = recordOf(rig.gateRuntime());
    assert.equal(Reflect.set(gate, "batches", undefined), true);
    for (const [name, value] of foreignMapOf()) {
      rig.services.set(name, value);
    }
    rig.emit(INTERNAL_SERVICE, QUALITY_GATE);
    await vi.waitFor(
      () => {
        assert.deepEqual(yieldedOf(rig), [...ALL_SEGMENTS]);
        assert.equal(rig.guards.length, 0);
      },
      { timeout: SETTLE_TIMEOUT },
    );
  });

  it("段内清理抛错时记录告警并继续释放其余资源", async () => {
    const rig = dynamicRigOf();
    await apply(rig.ctx);
    rig.setGuardDisposeThrow(true);
    for (const [name, value] of foreignMapOf()) {
      rig.services.set(name, value);
    }
    rig.emit(INTERNAL_SERVICE, DANGER_GUARD_STATS);
    await vi.waitFor(
      () => {
        assert.deepEqual(yieldedOf(rig), [...ALL_SEGMENTS]);
        assert.match(loggedText(), /segment cleanup failed: Error: guard dispose boom/u);
      },
      { timeout: SETTLE_TIMEOUT },
    );
  });

  it("宿主没有 provide 时守卫与数据面照常装配", async () => {
    const rig = dynamicRigOf({ withoutProvide: true });
    await apply(rig.ctx);
    assert.equal(rig.guards.length, 1);
    assert.ok(toolNamesOf(rig).includes("sentinel_preview"));
    assert.equal(rig.services.has(RUNTIME_SERVICE), false);
  });

  it("段内 effect 挂载抛错时执行清理并上抛", async () => {
    const rig = dynamicRigOf({ throwEffectLabel: "sentinel: derived ledgers" });
    await assert.rejects(apply(rig.ctx), /effect boom/u);
    assert.equal(rig.disposeCounts.guard, 0, "失败的段未完成守卫挂载");
    assert.equal(rig.guards.length, 0);
    assert.equal(rig.services.has(RUNTIME_SERVICE), false, "装配失败时不暴露运行时服务");
  });

  it("非守卫段安装失败时保留守卫段已接好的账本读取", async () => {
    const rig = dynamicRigOf({
      services: foreignMapOf(),
      throwEffectLabel: "sentinel: gate events",
    });
    await apply(rig.ctx);
    for (const name of FOREIGN_SERVICES) {
      rig.services.delete(name);
    }
    rig.emit(INTERNAL_SERVICE, DANGER_GUARD_STATS);
    await vi.waitFor(
      () => {
        assert.equal(rig.guards.length, 1);
        assert.equal(rig.gateRuntime(), undefined);
        assert.match(
          loggedText(),
          /segment reconcile failed: Error: effect boom: sentinel: gate events/u,
        );
      },
      { timeout: SETTLE_TIMEOUT },
    );
    rig.setThrowEffectLabel(undefined);
    rig.emit(INTERNAL_SERVICE, DANGER_GUARD_STATS);
    await vi.waitFor(
      () => {
        assert.ok(rig.gateRuntime() !== undefined);
      },
      { timeout: SETTLE_TIMEOUT },
    );
    const gate = recordOf(rig.gateRuntime());
    const readLedger = fieldOf(gate, "ledgerOf");
    assert.ok(callableOf(readLedger));
    const ledger = recordOf(Reflect.apply(readLedger, gate, [{ id: "s" }]));
    assert.equal(ledger["dropped"], false);
  });
});
