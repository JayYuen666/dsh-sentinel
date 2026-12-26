// test/host.test.ts —— 运行条目的**装配面**：装配顺序、宿主读取接口降级、两处注册的回收。
//
// 与 test/scaffold.test.ts 的分工：那边只给 `{ provide }` 一位，证明「缺服务也不抛错」；
// 这里给一份完整的假宿主，逐条走通 `apply` 的每一条支路——装配面在真宿主里跑过的
// 次数远比它的分支数少，缺口只能靠这份「全位都在」的接线用例补。

import { describe, it, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { apply, RUNTIME_SERVICE } from "../host.ts";
import pkg from "../package.json" with { type: "json" };
import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import { DENIAL_INFO_NAME } from "../lib/guard/guard.ts";
import { BUILTIN_BASE } from "../lib/settings-schema.ts";
import { SETTINGS_READER } from "../lib/settings-names.ts";
import { LESSON_LOOP_SERVICE } from "../lib/lessons/wire.ts";
import { INSTANCE_LOCK_KEY } from "../lib/guard/instance-guard.ts";
import { TODOS_PROJECTION_KEY } from "../lib/rescue/event-fields.ts";
import { loggedText } from "./setup-logs.ts";

const SENTINEL_SERVICE = "sentinel";
const ALREADY_PROVIDED = "already provided";
const GUARD_EFFECT = "sentinel: tools.guard";
const NOTHING: unknown = undefined;
/** 没有 timeline 投影的会话 id：`timeline` 缺席时读 todos 回退的那条路径用它。 */
const NO_TIMELINE = "no-timeline";

const TURN_STOPPING = "agent/turn-stopping";
const AGENT_PRE_STEP = "agent/pre-step";
const AGENT_ERROR = "agent/error";
const AGENT_STATUS = "agent/status";
const REQUEST_FINISH = "agent/request-finish";
const EVENT_SESSION = "session/event";
const SESSION_DISPOSED = "session/disposed";
const INTERNAL_SERVICE = "internal/service";
const QUALITY_GATE = "qualityGate";
const TOOL_RESULT = "tools/result";

/** 设置接口写入接口的替身：数据面只判「有没有」，不在这份用例里真写。 */
const MUTATE = (): void => undefined;

/** 读一个 `unknown` 上的字段：对象与函数都可读，其余一律当缺席。 */
function fieldOf(target: unknown, key: string): unknown {
  const readable = (typeof target === "object" && target !== null) || typeof target === "function";
  return readable ? Reflect.get(target, key) : undefined;
}

/** 无参读取接口：数据面把「怎么读」包成函数交出去，用例要能证明它真能调。 */
function isCallable(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === "function";
}

interface Captured {
  readonly provided: Map<string, unknown>;
  readonly events: Map<string, ((...args: never[]) => unknown)[]>;
  readonly effects: { label: string; factory: () => () => unknown }[];
  readonly guards: unknown[];
  readonly registered: unknown[];
  readonly injected: string[][];
  readonly disposed: string[];
  readonly reads: string[];
}

interface RigOptions {
  readonly sessionProjections?: unknown;
  readonly injectChild?: Record<string, unknown>;
  readonly settings?: unknown;
  readonly tools?: unknown;
  readonly timer?: unknown;
  readonly reflect?: unknown;
  readonly onResult?: unknown;
  readonly services?: ReadonlyMap<string, unknown>;
  readonly get?: (name: string, services: ReadonlyMap<string, unknown>) => unknown;
  readonly omit?: readonly string[];
}

/** 一份表示「服务缺席」的读法：显式回 undefined，而不是让宿主自己解释。 */
function absentOf(): unknown {
  return NOTHING;
}

/** 记录形状的断言版：命名读取接口一律先过这一关，免得每个用例各写一次断言。 */
function recordOf(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value), "expected a record");
  return value;
}

/** 按名字调一个成员方法；名字不在或不可调用都当场判为失败。 */
function invokeOf(
  owner: Record<string, unknown>,
  key: string,
  ...args: readonly unknown[]
): unknown {
  const member = owner[key];
  assert.ok(isCallable(member), `${key} must be callable`);
  return Reflect.apply(member, owner, [...args]);
}

/** 直接调一个交回来的函数（监听器、守卫谓词）；形参表由调用点给。 */
function applyOf(target: unknown, ...args: readonly unknown[]): unknown {
  assert.ok(isCallable(target), "expected a callable");
  return Reflect.apply(target, undefined, [...args]);
}

/** 数据面的四个读取接口：`state/gate/rescue/settings` 同步交回运行时对象。 */
function runtimeDepsOf(captured: Captured): Record<string, unknown> {
  return recordOf(fieldOf(captured.provided.get(SENTINEL_SERVICE), "deps"));
}

/** 两段运行时的哪一段（门禁 / 中断恢复）。 */
function segmentOf(captured: Captured, key: "gate" | "rescue"): Record<string, unknown> {
  const read = runtimeDepsOf(captured)[key];
  assert.ok(isCallable(read), `${key} must be callable`);
  return recordOf(read());
}

/** 全位假宿主。缺哪一位用 `omit` 点名，这样「缺席」是写出来的而不是默认值。 */
function rigOf(options: RigOptions = {}): { ctx: Record<string, unknown>; captured: Captured } {
  const omit = options.omit === undefined ? new Set<string>() : new Set(options.omit);
  const provided = new Map<string, unknown>();
  const events = new Map<string, ((...args: never[]) => unknown)[]>();
  const effects: { label: string; factory: () => () => unknown }[] = [];
  const guards: unknown[] = [];
  const registered: unknown[] = [];
  const injected: string[][] = [];
  const disposed: string[] = [];
  const reads: string[] = [];
  const captured: Captured = {
    provided,
    events,
    effects,
    guards,
    registered,
    injected,
    disposed,
    reads,
  };
  onTestFinished(async () => {
    for (const entry of effects.toReversed()) {
      const dispose = entry.factory();
      // oxlint-disable-next-line eslint/no-await-in-loop -- 释放顺序必须逆着挂载顺序，前一个落地后才轮到下一个
      await Promise.resolve(dispose());
    }
  });
  const services =
    options.services === undefined ? new Map<string, unknown>() : new Map(options.services);
  if (!services.has(SETTINGS_READER)) {
    services.set(SETTINGS_READER, { read: () => BUILTIN_BASE });
  }

  const ctx: Record<string, unknown> = {
    provide: (name: string, value: unknown): void => {
      provided.set(name, value);
    },
  };
  if (!omit.has("settings")) {
    ctx["settings"] = options.settings ?? {};
  }
  if (!omit.has("tools")) {
    ctx["tools"] = options.tools ?? {
      get: (name: string): unknown => services.get(name),
      getAll: (): unknown[] => [...services.values()],
      guard: (predicate: unknown): (() => void) => {
        guards.push(predicate);
        return () => {
          disposed.push("guard");
        };
      },
      register: (tool: unknown): (() => void) => {
        registered.push(tool);
        const name = isRecord(tool) && typeof tool["name"] === "string" ? tool["name"] : "?";
        return () => {
          disposed.push(`tool:${name}`);
        };
      },
    };
  }
  if (!omit.has("std:timer")) {
    ctx["std"] = {
      timer: options.timer ?? {
        timeout:
          (_fire: () => void): (() => void) =>
          () => {
            /* 撤除定时器不需要动作 */
          },
      },
    };
  }
  if (!omit.has("on")) {
    ctx["on"] = (event: string, listener: (...args: never[]) => unknown): unknown => {
      const bucket = events.get(event) ?? [];
      bucket.push(listener);
      events.set(event, bucket);
      if (options.onResult === undefined) {
        return (): void => {
          disposed.push(event);
        };
      }
      return options.onResult;
    };
  }
  if (!omit.has("effect")) {
    ctx["effect"] = (factory: () => () => unknown, label: string): void => {
      effects.push({ label, factory });
    };
  }
  if (!omit.has("inject")) {
    ctx["inject"] = (
      deps: readonly string[],
      mount: (child: Record<string, unknown>) => unknown,
    ): void => {
      injected.push([...deps]);
      mount(options.injectChild ?? {});
    };
  }
  if (!omit.has("sessionProjections")) {
    ctx["sessionProjections"] = options.sessionProjections ?? {};
  }
  if (!omit.has("get")) {
    const readService = options.get;
    ctx["get"] = (name: string): unknown => {
      reads.push(name);
      return readService === undefined ? services.get(name) : readService(name, services);
    };
  }
  if (!omit.has("reflect")) {
    ctx["reflect"] = options.reflect ?? {
      provide: (name: string, value?: unknown): void => {
        provided.set(name, value);
      },
    };
  }
  return { ctx, captured };
}

describe("装配：单实例让出", () => {
  it("抢到锁时继续装配，运行时读数标成 active", async () => {
    const { ctx, captured } = rigOf();
    await apply(ctx);
    const runtime = captured.provided.get(RUNTIME_SERVICE);
    assert.ok(typeof runtime === "object" && runtime !== null);
    assert.equal(Reflect.get(runtime, "active"), true);
    assert.equal(Reflect.get(runtime, "denialInfoName"), DENIAL_INFO_NAME);
    assert.equal(Reflect.get(runtime, "version"), pkg.version);
  });

  it("接线抛错时不把未完成装配暴露成 active 运行时", async () => {
    const { ctx, captured } = rigOf({
      tools: {
        get: absentOf,
        getAll: () => [],
        guard: (): never => {
          throw new Error("guard boom");
        },
      },
    });
    await assert.rejects(() => apply(ctx), /guard boom/u);
    assert.equal(captured.provided.has(RUNTIME_SERVICE), false);
  });

  it("锁已被同一作用域的他人登记时只挂读数就退出", async () => {
    const services = new Map<string, unknown>([[INSTANCE_LOCK_KEY, {}]]);
    const { ctx, captured } = rigOf({ services });
    await apply(ctx);
    assert.equal(captured.guards.length, 0);
    assert.equal(captured.events.size, 0);
    assert.equal(fieldOf(captured.provided.get(RUNTIME_SERVICE), "active"), false);
  });

  it("登记锁抛错但事后能读到锁：让出而不是失败", async () => {
    const services = new Map<string, unknown>([[INSTANCE_LOCK_KEY, {}]]);
    const { ctx, captured } = rigOf({
      services,
      reflect: {
        provide: (name: string): void => {
          throw new Error(`locked ${name}`);
        },
      },
    });
    await apply(ctx);
    assert.equal(captured.guards.length, 0);
    assert.equal(fieldOf(captured.provided.get(RUNTIME_SERVICE), "active"), false);
  });

  it("登记锁抛错且事后读不到锁：这是坏宿主，装配必须失败", async () => {
    const { ctx } = rigOf({
      reflect: {
        provide: (name: string): void => {
          throw new Error(`locked ${name}`);
        },
      },
    });
    await assert.rejects(() => apply(ctx), /locked @jayyuen66\/dsh-sentinel\/instance/u);
  });

  it("真实 provide 同名抛错时，第二次 apply 在挂运行时服务前就让出", async () => {
    const { ctx, captured } = rigOf();
    await apply(ctx);
    ctx["get"] = (name: string): unknown =>
      name === INSTANCE_LOCK_KEY ? {} : captured.provided.get(name);
    ctx["provide"] = (name: string, value: unknown): void => {
      if (captured.provided.has(name)) {
        throw new Error(`service "${name}" has been registered`);
      }
      captured.provided.set(name, value);
    };
    await apply(ctx);
    assert.equal(captured.guards.length, 1, "第二次装配不能再挂一只守卫");
  });

  it("读运行时服务抛错时仍尝试注册，不把读故障当已存在", async () => {
    const { ctx, captured } = rigOf();
    ctx["get"] = (name: string): unknown => {
      if (name === RUNTIME_SERVICE) {
        throw new Error("get boom");
      }
      return captured.provided.get(name);
    };
    await apply(ctx);
    assert.equal(fieldOf(captured.provided.get(RUNTIME_SERVICE), "active"), true);
  });

  it("注册撞名且事后读得到运行时服务时安静让出", async () => {
    const existing = { active: true };
    const { ctx } = rigOf({
      services: new Map([[RUNTIME_SERVICE, existing]]),
      reflect: {
        provide: (name: string): void => {
          if (name === RUNTIME_SERVICE) {
            throw new Error(ALREADY_PROVIDED);
          }
        },
      },
    });
    ctx["provide"] = (name: string): void => {
      if (name === RUNTIME_SERVICE) {
        throw new Error(ALREADY_PROVIDED);
      }
    };
    await assert.doesNotReject(async () => {
      await apply(ctx);
    });
  });

  it("注册抛错后读得到别的装配者留下的运行时服务时让出", async () => {
    const services = new Map<string, unknown>();
    const existing = { active: true };
    const { ctx } = rigOf({
      services,
      reflect: {
        provide: (name: string, value?: unknown): void => {
          services.set(name, value);
        },
      },
    });
    ctx["get"] = (name: string): unknown => services.get(name);
    ctx["provide"] = (name: string): void => {
      if (name === RUNTIME_SERVICE) {
        services.set(RUNTIME_SERVICE, existing);
        throw new Error(ALREADY_PROVIDED);
      }
    };
    await apply(ctx);
    assert.equal(services.get(RUNTIME_SERVICE), existing);
  });

  it("注册撞名且事后读不到运行时服务时原样上抛", async () => {
    const services = new Map<string, unknown>();
    const { ctx } = rigOf({
      services,
      reflect: {
        provide: (name: string, value?: unknown): void => {
          services.set(name, value);
        },
      },
    });
    ctx["get"] = (name: string): unknown =>
      name === RUNTIME_SERVICE ? undefined : services.get(name);
    ctx["provide"] = (name: string): void => {
      if (name === RUNTIME_SERVICE) {
        throw new Error("register boom");
      }
    };
    await assert.rejects(() => apply(ctx), /register boom/u);
  });

  it("宿主没有 reflect 时无注册口放行，装配照常完成", async () => {
    const { ctx, captured } = rigOf({ omit: ["reflect"] });
    await apply(ctx);
    assert.equal(fieldOf(captured.provided.get(RUNTIME_SERVICE), "active"), true);
    assert.equal(captured.guards.length, 1);
  });
});

describe("装配：守卫挂载与回收", () => {
  it("把判据挂上 tools.guard，并把撤除器交给 effect", async () => {
    const { ctx, captured } = rigOf();
    await apply(ctx);
    assert.equal(captured.guards.length, 1);
    assert.ok(typeof captured.guards[0] === "function");
    const guard = captured.effects.find((entry) => entry.label === GUARD_EFFECT);
    assert.ok(guard !== undefined, "守卫的撤除必须交给宿主回收");
    guard.factory()();
    assert.deepEqual(captured.disposed, ["guard"]);
  });

  it("tools 缺席时整段跳过", async () => {
    const { ctx, captured } = rigOf({ omit: ["tools"] });
    await apply(ctx);
    assert.equal(captured.guards.length, 0);
    assert.ok(!captured.effects.some((entry) => entry.label === GUARD_EFFECT));
  });

  it("tools 没有 guard 方法时整段跳过", async () => {
    const { ctx, captured } = rigOf({ tools: { get: absentOf, getAll: () => [] } });
    await apply(ctx);
    assert.equal(captured.guards.length, 0);
  });

  it("guard 交回非函数时不登记撤除器", async () => {
    const { ctx, captured } = rigOf({
      tools: { get: absentOf, getAll: () => [], guard: absentOf },
    });
    await apply(ctx);
    assert.equal(captured.guards.length, 0);
    assert.ok(!captured.effects.some((entry) => entry.label === GUARD_EFFECT));
  });

  it("宿主没有 effect 时守卫照挂，并以告警交代撤除器无处登记", async () => {
    const blocker = path.join(os.tmpdir(), `sentinel-home-blocker-${process.pid}-${Date.now()}`);
    writeFileSync(blocker, "x");
    const previous = process.env["DSH_HOME"];
    process.env["DSH_HOME"] = blocker;
    try {
      const { ctx, captured } = rigOf({ omit: ["effect"] });
      await apply(ctx);
      assert.equal(captured.effects.length, 0);
      assert.equal(captured.guards.length, 1);
      assert.match(loggedText(), /tools\.guard registered without an effect hook/u);
    } finally {
      if (previous === undefined) {
        delete process.env["DSH_HOME"];
      } else {
        process.env["DSH_HOME"] = previous;
      }
      rmSync(blocker, { force: true });
    }
  });
});

describe("装配：三段接线的事件面", () => {
  it("门禁订阅回合结束与会话销毁，中断恢复订阅四个事件", async () => {
    const { ctx, captured } = rigOf();
    await apply(ctx);
    assert.ok(captured.events.has(TURN_STOPPING));
    assert.ok(captured.events.has(SESSION_DISPOSED));
    for (const event of [AGENT_ERROR, AGENT_STATUS, EVENT_SESSION, REQUEST_FINISH]) {
      assert.ok(captured.events.has(event), `中断恢复要订阅 ${event}`);
    }
    const labels = new Set(captured.effects.map((entry) => entry.label));
    assert.ok(labels.has("sentinel: gate events"));
    assert.ok(labels.has("sentinel: rescue events"));
  });

  it("中断恢复那条 effect 逐个撤除已登记的订阅", async () => {
    const { ctx, captured } = rigOf();
    await apply(ctx);
    const entry = captured.effects.find((item) => item.label === "sentinel: rescue events");
    assert.ok(entry !== undefined);
    entry.factory()();
    assert.deepEqual(
      captured.disposed,
      [AGENT_ERROR, AGENT_STATUS, TURN_STOPPING, EVENT_SESSION, SESSION_DISPOSED, REQUEST_FINISH],
      "撤除顺序与订阅顺序一致",
    );
  });

  it("订阅交回非函数时不收集撤除器", async () => {
    const { ctx, captured } = rigOf({ onResult: 7 });
    await apply(ctx);
    assert.deepEqual(captured.disposed, []);
  });

  it("宿主服务变更与销毁清理忽略畸形参数", async () => {
    const { ctx, captured } = rigOf();
    await apply(ctx);
    const serviceListeners = captured.events.get(INTERNAL_SERVICE) ?? [];
    const disposedListeners = captured.events.get(SESSION_DISPOSED) ?? [];
    assert.equal(serviceListeners.length, 1);
    assert.ok(disposedListeners.length > 0);
    for (const listener of serviceListeners) {
      applyOf(listener, 7);
      applyOf(listener, "unrelated-service");
      applyOf(listener, QUALITY_GATE);
    }
    for (const listener of disposedListeners) {
      applyOf(listener, 7);
      applyOf(listener, "raw-session");
      applyOf(listener, { id: "record-session" });
    }
    await Promise.resolve();
  });

  it("on 缺席时三段都不订阅", async () => {
    const { ctx, captured } = rigOf({ omit: ["on"] });
    await apply(ctx);
    assert.equal(captured.events.size, 0);
  });
});

describe("装配：经验段与数据面", () => {
  it("经验段挂出 lessonLoop 并订阅回合首步", async () => {
    const { ctx, captured } = rigOf();
    await apply(ctx);
    assert.ok(captured.provided.has(LESSON_LOOP_SERVICE));
    assert.ok(captured.events.has(AGENT_PRE_STEP));
  });

  it("数据面注册进提供服务表，并读到三段运行时", async () => {
    const { ctx, captured } = rigOf();
    await apply(ctx);
    const service = captured.provided.get(SENTINEL_SERVICE);
    assert.ok(service !== undefined, "数据面必须注册到 reflect 服务表");
    const deps: unknown = fieldOf(service, "deps");
    assert.ok(typeof deps === "object" && deps !== null);
    const gateOf = fieldOf(deps, "gate");
    const rescueOf = fieldOf(deps, "rescue");
    const settingsOf = fieldOf(deps, "settings");
    assert.ok(isCallable(gateOf), "数据面必须能读门禁运行时");
    assert.ok(isCallable(rescueOf), "数据面必须能读中断恢复运行时");
    assert.ok(isCallable(settingsOf), "数据面必须能读设置接口");
    assert.ok(gateOf() !== undefined);
    assert.ok(rescueOf() !== undefined);
    assert.equal(settingsOf(), undefined, "普通设置接口没有写入接口");
  });

  it("数据面的告警写入接口落到门禁日志账本", async () => {
    const { ctx, captured } = rigOf();
    await apply(ctx);
    const { warn } = runtimeDepsOf(captured);
    assert.ok(isCallable(warn), "数据面必须交回告警写入接口");
    applyOf(warn, "[sentinel] resume after reconnect failed: probe");
    assert.match(loggedText(), /resume after reconnect failed: probe/u);
  });

  it("设置接口带写入接口时数据面拿得到它", async () => {
    const { ctx, captured } = rigOf({ settings: { mutate: MUTATE } });
    await apply(ctx);
    const service = captured.provided.get(SENTINEL_SERVICE);
    const deps: unknown = fieldOf(service, "deps");
    assert.ok(typeof deps === "object" && deps !== null);
    const readSettings = fieldOf(deps, "settings");
    assert.ok(isCallable(readSettings), "设置读取接口必须是可调用的");
    const face: unknown = readSettings();
    assert.equal(fieldOf(face, "mutate"), MUTATE);
  });
});

describe("装配：fs 后端的可选注入", () => {
  it("记录与 fs 都按需注入：先投影、后 fs", async () => {
    const { ctx, captured } = rigOf();
    await apply(ctx);
    assert.deepEqual(captured.injected, [["sessionProjections"], ["fs"], ["skills"]]);
  });

  it("宿主没有 inject 时直接读自己的 fs 位", async () => {
    const { ctx, captured } = rigOf({ omit: ["inject"] });
    await apply(ctx);
    assert.deepEqual(captured.injected, []);
  });
});

/** 测试里的「不返回任何东西」：空函数体与 `return undefined` 都会被 lint 判成多余的 undefined。 */
const NOTHING_CB = (): void => {
  // 观察面只关心调用次数。
};

async function flushOf(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("装配：运行时的读取接口都按现值取", () => {
  it("门禁日志的三档都直达控制台", async () => {
    const { ctx, captured } = rigOf();
    await apply(ctx);
    const gate = segmentOf(captured, "gate");
    const log = recordOf(fieldOf(gate, "log"));
    invokeOf(log, "info", "[sentinel] gate passed under PARTIAL sandbox enforcement");
    invokeOf(log, "warn", "[sentinel] turn-end gate failed: probe");
    invokeOf(log, "error", "[sentinel] gate batch failed: probe");
    const text = loggedText();
    assert.ok(text.includes("gate passed under PARTIAL"));
    assert.ok(text.includes("turn-end gate failed"));
    assert.ok(text.includes("gate batch failed"));
    assert.deepEqual(invokeOf(gate, "config"), BUILTIN_BASE);
  });

  it("注入子上下文的服务只在原型上时，记录读取与 fs 观察仍完成挂载", async () => {
    const ledger = { calls: [], results: [], length: 0, dropped: false };
    const mounted: string[] = [];
    const fsObserved: string[] = [];
    const registry = { register: () => ({ stateOf: () => ledger, dispose: NOTHING_CB }) };
    const child: Record<string, unknown> = {
      effect: (_factory: () => () => void, label: string): void => {
        mounted.push(label);
      },
      on: (event: string, _listener: (...args: never[]) => unknown): (() => void) => {
        fsObserved.push(event);
        return NOTHING_CB;
      },
    };
    Object.setPrototypeOf(child, { sessionProjections: registry, fs: {} });
    const { ctx } = rigOf({ injectChild: child });
    await apply(ctx);
    await flushOf();
    assert.equal(mounted.includes("sentinel: tool-ledger reader"), true);
    assert.equal(fsObserved.includes("fs/observed"), true);
  });

  it("门禁记录读取接口接上投影，读回的是可信记录", async () => {
    const ledger = { calls: [], results: [], length: 0, dropped: false };
    const mounted: { label: string; factory: () => () => void }[] = [];
    const registry = {
      register: (): unknown => ({ stateOf: (): unknown => ledger, dispose: NOTHING_CB }),
    };
    const { ctx, captured } = rigOf({
      injectChild: {
        sessionProjections: registry,
        effect: (factory: () => () => void, label: string): void => {
          mounted.push({ label, factory });
        },
      },
    });
    await apply(ctx);
    await flushOf();
    const gate = segmentOf(captured, "gate");
    const read = recordOf(invokeOf(gate, "ledgerOf", { id: "s1" }));
    assert.equal(read["dropped"], false);
    assert.equal(mounted[0]?.label, "sentinel: tool-ledger reader");
  });

  it("守卫的记录读取接口实时读取装箱", async () => {
    const services = new Map<string, unknown>([[SETTINGS_READER, { read: () => BUILTIN_BASE }]]);
    const { ctx, captured } = rigOf({ services });
    await apply(ctx);
    const [guard] = captured.guards;
    assert.ok(isCallable(guard));
    const exec = {
      name: "edit",
      arguments: { file_path: "/w/a.ts", old_string: "a", new_string: "b" },
      host: { id: "sentinel-test", cwd: "/w" },
    };
    assert.equal(applyOf(guard, exec), undefined);
  });

  it("中断恢复的四条读取接口都能调，计数记进状态", async () => {
    const timelineState = { trees: [{ tasks: [{ status: "pending", title: "做完" }] }] };
    const services = new Map<string, unknown>([
      [
        "timeline",
        {
          stateOf: (session: unknown): unknown =>
            fieldOf(session, "id") === NO_TIMELINE ? NOTHING : timelineState,
        },
      ],
      [
        "sessionProjections",
        {
          getProjections: (): unknown => ({
            asOfSeq: 1,
            values: { todos: [{ status: "pending" }] },
            meta: { todos: { seq: 1, stateVersion: 2, registered: true, error: false } },
          }),
        },
      ],
    ]);
    const { ctx, captured } = rigOf({ services });
    await apply(ctx);
    const rescue = segmentOf(captured, "rescue");
    assert.deepEqual(invokeOf(rescue, "config"), BUILTIN_BASE);
    const fire = NOTHING_CB;
    const timer = invokeOf(rescue, "timeout", fire, 5);
    assert.equal(typeof timer, "function", "超时读取接口交回官方形状的撤除器");
    assert.deepEqual(invokeOf(rescue, "eventsOf", { id: "s1" }), NOTHING);
    const sessionEventListeners = captured.events.get(EVENT_SESSION) ?? [];
    for (const listener of sessionEventListeners) {
      applyOf(listener, { id: "s1" }, { type: "noop" });
    }
    assert.deepEqual(invokeOf(rescue, "eventsOf", { id: "s1" }), NOTHING);
    const turnStart = {
      type: "turn/start",
      seq: 0,
      time: 0,
      data: { turn: 1 },
    };
    for (const listener of sessionEventListeners) {
      applyOf(listener, { id: "s1" }, turnStart);
    }
    assert.deepEqual(invokeOf(rescue, "eventsOf", { id: "s1" }), [turnStart]);
    const turnEnd = {
      type: "turn/end",
      seq: 1,
      time: 0,
      data: { turn: 1, reason: { kind: "completed" } },
    };
    for (const listener of sessionEventListeners) {
      applyOf(listener, { id: "s1" }, turnEnd);
    }
    assert.deepEqual(invokeOf(rescue, "eventsOf", { id: "s1" }), [turnStart, turnEnd]);
    const nextStart = { type: "turn/start", seq: 2, time: 0, data: { turn: 2 } };
    for (const listener of sessionEventListeners) {
      applyOf(listener, { id: "s1" }, nextStart);
    }
    assert.deepEqual(
      invokeOf(rescue, "eventsOf", { id: "s1" }),
      [nextStart],
      "新回合开始要清掉上一回合的结束事件",
    );
    for (const listener of sessionEventListeners) {
      applyOf(listener, { id: "s2" }, turnEnd);
    }
    assert.deepEqual(invokeOf(rescue, "eventsOf", { id: "s2" }), [turnEnd]);
    for (const listener of captured.events.get(SESSION_DISPOSED) ?? []) {
      applyOf(listener, { id: "s1" });
    }
    assert.deepEqual(invokeOf(rescue, "eventsOf", { id: "s1" }), NOTHING);
    const byTimeline = recordOf(invokeOf(rescue, "unfinishedOf", { id: "s1" }));
    assert.equal(byTimeline["count"], 1);
    const byTodos = recordOf(invokeOf(rescue, "unfinishedOf", { id: NO_TIMELINE }));
    assert.equal(byTodos["count"], 1);
    invokeOf(rescue, "noteRescue", "reask");
    const state = recordOf(invokeOf(runtimeDepsOf(captured), "state"));
    const rescueCounts = recordOf(fieldOf(state, "rescue"));
    assert.equal(rescueCounts["reasks"], 1);
  });

  it("中断恢复的 cwdOf 在有 get 与无 get 的宿主里都取会话工作目录", async () => {
    const withGet = rigOf();
    await apply(withGet.ctx);
    const rescueWithGet = segmentOf(withGet.captured, "rescue");
    assert.equal(invokeOf(rescueWithGet, "cwdOf", { id: "s1", header: { cwd: "/h" } }), "/h");
    const withoutGet = rigOf({ omit: ["get"] });
    await apply(withoutGet.ctx);
    const rescueWithoutGet = segmentOf(withoutGet.captured, "rescue");
    assert.equal(invokeOf(rescueWithoutGet, "cwdOf", { id: "s2", header: { cwd: "/h2" } }), "/h2");
  });

  it("门禁运行时的结果上报写入最近一次手动门禁状态", async () => {
    const { ctx, captured } = rigOf();
    await apply(ctx);
    const gate = segmentOf(captured, "gate");
    invokeOf(gate, "noteManual", { runId: "r1", state: "passed" });
    const state = recordOf(invokeOf(runtimeDepsOf(captured), "state"));
    const gateState = recordOf(fieldOf(state, "gate"));
    assert.deepEqual(gateState["lastManual"], { runId: "r1", state: "passed" });
  });

  it("todos 优先从未废弃的 getProjections 读，不碰旧 stateOf", async () => {
    const calls: unknown[] = [];
    const services = new Map<string, unknown>([
      [
        "sessionProjections",
        {
          getProjections: (session: unknown, keys: unknown): unknown => {
            calls.push([session, keys]);
            return {
              asOfSeq: 1,
              values: { todos: [{ status: "pending", content: "做" }] },
              meta: { todos: { seq: 1, stateVersion: 2, registered: true, error: false } },
            };
          },
        },
      ],
    ]);
    const { ctx, captured } = rigOf({ services });
    await apply(ctx);
    const rescue = segmentOf(captured, "rescue");
    const byTodos = recordOf(invokeOf(rescue, "unfinishedOf", { id: NO_TIMELINE }));
    assert.equal(byTodos["source"], "todos");
    assert.equal(byTodos["count"], 1);
    assert.deepEqual(calls, [[{ id: NO_TIMELINE }, [TODOS_PROJECTION_KEY]]]);
  });

  it("todos 单元 meta.error 为真时按读不到处理，不回退旧 stateOf", async () => {
    const services = new Map<string, unknown>([
      [
        "sessionProjections",
        {
          getProjections: (): unknown => ({
            asOfSeq: 1,
            values: { todos: [{ status: "pending" }] },
            meta: { todos: { seq: 1, stateVersion: 2, registered: true, error: true } },
          }),
        },
      ],
    ]);
    const { ctx, captured } = rigOf({ services });
    await apply(ctx);
    const rescue = segmentOf(captured, "rescue");
    assert.deepEqual(invokeOf(rescue, "unfinishedOf", { id: NO_TIMELINE }), {
      source: "none",
      count: 0,
      items: [],
    });
  });

  it("getProjections 回了记录但 values 形状不对时，todos 按读不到处理", async () => {
    const services = new Map<string, unknown>([
      [
        "sessionProjections",
        {
          getProjections: (): unknown => ({
            asOfSeq: 1,
            values: 7,
            meta: { todos: { error: false } },
          }),
        },
      ],
    ]);
    const { ctx, captured } = rigOf({ services });
    await apply(ctx);
    const rescue = segmentOf(captured, "rescue");
    assert.deepEqual(invokeOf(rescue, "unfinishedOf", { id: NO_TIMELINE }), {
      source: "none",
      count: 0,
      items: [],
    });
  });

  it("只有旧 stateOf 的宿主不再读取 todos：按读不到处理，不碰已弃用接口", async () => {
    const services = new Map<string, unknown>([
      [
        "sessionProjections",
        {
          stateOf: (): unknown => {
            throw new Error("legacy stateOf 已禁用");
          },
        },
      ],
    ]);
    const { ctx, captured } = rigOf({ services });
    await apply(ctx);
    const rescue = segmentOf(captured, "rescue");
    assert.deepEqual(invokeOf(rescue, "unfinishedOf", { id: NO_TIMELINE }), {
      source: "none",
      count: 0,
      items: [],
    });
  });

  it("get 抛错时两条读取接口一起降级，装配不跟着抛", async () => {
    const { ctx, captured } = rigOf({
      get: (name: string, services: ReadonlyMap<string, unknown>): unknown => {
        if (name === "timeline") {
          throw new Error("reflect boom");
        }
        return services.get(name);
      },
    });
    await apply(ctx);
    const rescue = segmentOf(captured, "rescue");
    assert.deepEqual(invokeOf(rescue, "unfinishedOf", { id: "s1" }), {
      source: "none",
      count: 0,
      items: [],
    });
  });

  it("服务方法抛错时按读不到处理", async () => {
    const services = new Map<string, unknown>([
      [
        "timeline",
        {
          stateOf: (): unknown => {
            throw new Error("state boom");
          },
        },
      ],
      [
        "sessionProjections",
        {
          getProjections: (): unknown => ({
            asOfSeq: 1,
            values: { todos: [{ status: "pending" }] },
            meta: { todos: { seq: 1, stateVersion: 2, registered: true, error: false } },
          }),
        },
      ],
    ]);
    const { ctx, captured } = rigOf({ services });
    await apply(ctx);
    const rescue = segmentOf(captured, "rescue");
    assert.deepEqual(invokeOf(rescue, "unfinishedOf", { id: "s1" }), {
      source: "todos",
      count: 1,
      items: [],
    });
  });

  it("宿主没有 get 时中断恢复读取接口一律降级", async () => {
    const { ctx, captured } = rigOf({ omit: ["get"] });
    await apply(ctx);
    const rescue = segmentOf(captured, "rescue");
    assert.deepEqual(invokeOf(rescue, "unfinishedOf", {}), {
      source: "none",
      count: 0,
      items: [],
    });
    assert.deepEqual(invokeOf(rescue, "eventsOf", { id: "s1" }), NOTHING);
  });

  it("预检请求读到设置接口（fs 由子上下文补进来）", async () => {
    const fsStub = {
      resolve: absentOf,
      stat: absentOf,
      lstat: absentOf,
      listDir: absentOf,
      readByteRange: absentOf,
      processPath: String,
    };
    const { ctx, captured } = rigOf({ injectChild: { fs: fsStub } });
    await apply(ctx);
    const listeners = captured.events.get("tools/pre-execute");
    assert.ok(listeners !== undefined);
    const [listener] = listeners;
    assert.ok(isCallable(listener));
    const exec = {
      name: "grep",
      arguments: { pattern: "needle" },
      signal: new AbortController().signal,
      agent: { session: { id: "s1", header: { cwd: "/w" } } },
    };
    const decision = await applyOf(listener, exec, async () => ({ kind: "allow" }));
    assert.deepEqual(decision, { kind: "allow" });
  });

  it("经验注入把注入数记进状态", async () => {
    const services = new Map<string, unknown>([[SETTINGS_READER, { read: () => BUILTIN_BASE }]]);
    const { ctx, captured } = rigOf({ services });
    await apply(ctx);
    const service = recordOf(captured.provided.get(LESSON_LOOP_SERVICE));
    const receipt = recordOf(
      await invokeOf(service, "report", {
        category: "dangerous-bash",
        signature: "sig-1",
        cwd: "/w",
        detail: "先读再改",
      }),
    );
    const candidate = recordOf(fieldOf(receipt, "candidate"));
    const id = fieldOf(candidate, "id");
    assert.ok(typeof id === "string");
    await invokeOf(service, "ruleAction", id, "arm");
    const agent = {
      session: { id: "s1", header: { cwd: "/w" }, surface: { nodes: [] } },
    };
    const listeners = captured.events.get(AGENT_PRE_STEP);
    assert.ok(listeners !== undefined);
    const [listener] = listeners;
    assert.ok(isCallable(listener));
    const decision = recordOf(
      await applyOf(
        listener,
        { agent, turn: 1, step: 1, signal: new AbortController().signal },
        () => Promise.resolve({ kind: "enter", messages: [] }),
      ),
    );
    const { messages } = decision;
    assert.ok(Array.isArray(messages), "决策里要带消息数组");
    assert.equal(messages.length, 1, "第一步要追加一条规则摘要");
    const injected = fieldOf(messages[0], "source");
    assert.equal(recordOf(injected)["kind"], "plugin:dsh-sentinel");
    const state = recordOf(invokeOf(runtimeDepsOf(captured), "state"));
    const lessons = recordOf(fieldOf(state, "lessons"));
    assert.equal(lessons["injected"], 1);
  });
});

describe("装配：宿主给的面缺席或畸形时降级", () => {
  it("没有 timer 服务时中断恢复不登记超时读取接口", async () => {
    const { ctx, captured } = rigOf({ omit: ["std:timer"] });
    await apply(ctx);
    assert.equal(fieldOf(segmentOf(captured, "rescue"), "timeout"), NOTHING);
  });

  it("timer 上没有 timeout 方法时同样不登记", async () => {
    const { ctx, captured } = rigOf({ timer: { timeout: 7 } });
    await apply(ctx);
    assert.equal(fieldOf(segmentOf(captured, "rescue"), "timeout"), NOTHING);
  });

  it("服务名读回非记录时按读不到处理", async () => {
    const services = new Map<string, unknown>([["timeline", 7]]);
    const { ctx, captured } = rigOf({ services });
    await apply(ctx);
    const rescue = segmentOf(captured, "rescue");
    assert.deepEqual(invokeOf(rescue, "unfinishedOf", { id: "s1" }), {
      source: "none",
      count: 0,
      items: [],
    });
  });

  it("服务在但方法名对不上时也按读不到处理", async () => {
    const services = new Map<string, unknown>([
      ["timeline", {}],
      ["sessionProjections", {}],
    ]);
    const { ctx, captured } = rigOf({ services });
    await apply(ctx);
    const rescue = segmentOf(captured, "rescue");
    const summary = recordOf(invokeOf(rescue, "unfinishedOf", { id: "s1" }));
    assert.equal(summary["count"], 0);
    assert.equal(invokeOf(rescue, "eventsOf", 7), NOTHING);
  });

  it("宿主没有 settings 与 sessionProjections 时投影面照常装配", async () => {
    const { ctx, captured } = rigOf({ omit: ["settings", "sessionProjections"] });
    await apply(ctx);
    assert.ok(captured.provided.has(SENTINEL_SERVICE));
    assert.ok(captured.provided.has(LESSON_LOOP_SERVICE));
  });
});

/** 命令注册替身：记下被登记的 `name`，返回可释放的注册句柄。 */
function commandServiceOf(): {
  readonly service: { register: (definition: unknown) => { dispose: () => void } };
  readonly registered: string[];
} {
  const registered: string[] = [];
  return {
    registered,
    service: {
      register: (definition: unknown): { dispose: () => void } => {
        const record = recordOf(definition);
        registered.push(String(record["name"]));
        return { dispose: NOTHING_CB };
      },
    },
  };
}

describe("装配：真按段让出", () => {
  it("同能力插件的四个服务都在场时，四段全部不接线", async () => {
    const command = commandServiceOf();
    const services = new Map<string, unknown>([
      ["dangerGuardStats", { hits: {} }],
      [QUALITY_GATE, { stats: () => ({}) }],
      ["sessionRescue", { stats: () => ({}) }],
      ["lessonLoop", { stats: () => ({}) }],
      ["commands", command.service],
    ]);
    const { ctx, captured } = rigOf({ services });
    await apply(ctx);
    assert.equal(captured.guards.length, 0, "守卫段让出后不挂 tools.guard");
    const globalEvents = new Set([
      "settings/document-updated",
      TOOL_RESULT,
      INTERNAL_SERVICE,
      SESSION_DISPOSED,
    ]);
    const segmentEvents = [...captured.events.keys()].filter((event) => !globalEvents.has(event));
    assert.deepEqual(segmentEvents, [], "四段都不订阅宿主事件；其余是插件级读数与段重判");
    assert.ok(captured.events.has(INTERNAL_SERVICE), "服务变更监听不随四段让出而撤掉");
    assert.ok(captured.events.has(SESSION_DISPOSED), "会话销毁清理不随四段让出而撤掉");
    assert.ok(captured.events.has(TOOL_RESULT), "结果读数不随四段让出而撤掉");
    assert.equal(captured.provided.has(LESSON_LOOP_SERVICE), false, "经验段让出后不挂 lessonLoop");
    assert.deepEqual(command.registered, [], "经验段让出后不注册 lessons-digest 命令");
    assert.ok(captured.provided.has(SENTINEL_SERVICE), "数据面照常注册");
    assert.equal(fieldOf(captured.provided.get(RUNTIME_SERVICE), "active"), true);
  });

  it("四段全部让出时仍把 tools/result 的最终结果累计进读数", async () => {
    const services = new Map<string, unknown>([
      ["dangerGuardStats", { hits: {} }],
      [QUALITY_GATE, { stats: () => ({}) }],
      ["sessionRescue", { stats: () => ({}) }],
      ["lessonLoop", { stats: () => ({}) }],
    ]);
    const { ctx, captured } = rigOf({ services });
    await apply(ctx);
    const listeners = captured.events.get(TOOL_RESULT);
    assert.equal(listeners?.length, 1);
    const [listener] = listeners;
    assert.ok(listener !== undefined);
    applyOf(listener, {}, { isError: false });
    applyOf(listener, {}, { isError: true });
    const state = recordOf(applyOf(runtimeDepsOf(captured)["state"]));
    assert.deepEqual(state["results"], { total: 2, succeeded: 1, failed: 1 });
    assert.deepEqual(state["guard"], { denied: 0, byRule: {} });
  });

  it("只有门禁段的同能力服务在场时，只跳过门禁", async () => {
    const { ctx, captured } = rigOf({
      services: new Map<string, unknown>([[QUALITY_GATE, {}]]),
    });
    await apply(ctx);
    assert.ok(captured.provided.has(LESSON_LOOP_SERVICE), "经验段照常挂服务");
    assert.ok(captured.events.has(AGENT_PRE_STEP), "经验段照常订阅");
    assert.ok(
      captured.events.has(AGENT_ERROR) &&
        captured.events.has(AGENT_STATUS) &&
        captured.events.has(REQUEST_FINISH),
      "中断恢复照常订阅",
    );
    assert.ok(captured.guards.length > 0, "守卫段照常挂判据");
    const deps = runtimeDepsOf(captured);
    assert.equal(applyOf(deps["gate"]), NOTHING, "门禁运行时按段退出");
    assert.notEqual(applyOf(deps["rescue"]), NOTHING, "中断恢复运行时仍在");
    const state = recordOf(applyOf(deps["state"]));
    assert.deepEqual(state["yielded"], ["gate"]);
  });

  it("本包自己挂出的 lessonLoop 不算共存插件，四段照常接线", async () => {
    const services = new Map<string, unknown>();
    const { ctx, captured } = rigOf({
      services,
      reflect: {
        provide: (name: string, value?: unknown): void => {
          captured.provided.set(name, value);
          services.set(name, value);
        },
      },
    });
    await apply(ctx);
    assert.equal(captured.provided.has(LESSON_LOOP_SERVICE), true);
    assert.equal(captured.guards.length, 1);
    assert.ok(captured.events.has(TURN_STOPPING));
    const deps = runtimeDepsOf(captured);
    assert.notEqual(applyOf(deps["gate"]), NOTHING);
    const state = recordOf(applyOf(deps["state"]));
    assert.deepEqual(state["yielded"], []);
  });

  it("只有经验段的既有服务在场时不注册重复的 lessons-digest 命令", async () => {
    const command = commandServiceOf();
    const services = new Map<string, unknown>([
      ["lessonLoop", {}],
      ["commands", command.service],
    ]);
    const { ctx, captured } = rigOf({ services });
    await apply(ctx);
    assert.deepEqual(command.registered, []);
    assert.equal(captured.provided.has(LESSON_LOOP_SERVICE), false);
    assert.equal(captured.guards.length, 1);
    assert.ok(captured.events.has(TURN_STOPPING));
  });

  it("让出后重新读 state 仍报告让出，服务消失后读数不再标让出", async () => {
    const live = new Map<string, unknown>([["sessionRescue", {}]]);
    const { ctx, captured } = rigOf({
      get: (name: string): unknown => live.get(name),
    });
    await apply(ctx);
    const deps = runtimeDepsOf(captured);
    assert.deepEqual(recordOf(applyOf(deps["state"]))["yielded"], ["rescue"]);
    live.delete("sessionRescue");
    assert.deepEqual(recordOf(applyOf(deps["state"]))["yielded"], [], "服务消失后读数不再标让出");
  });
});

/** 从已注册定义里按名字取一条；没有就当场失败。 */
function registeredToolOf(captured: Captured, name: string): Record<string, unknown> {
  const found = captured.registered.find(
    (item): item is Record<string, unknown> => isRecord(item) && item["name"] === name,
  );
  assert.ok(found !== undefined, `expected tool ${name} to be registered`);
  return found;
}

describe("装配：只读工具与运行时技能", () => {
  it("注册 sentinel_status 与 sentinel_preview，且都能交回稳定形状", async () => {
    const { ctx, captured } = rigOf();
    await apply(ctx);
    const statusTool = registeredToolOf(captured, "sentinel_status");
    const previewTool = registeredToolOf(captured, "sentinel_preview");
    const status = recordOf(await applyOf(statusTool["execute"], {}, {}));
    assert.equal(status["version"], pkg.version);
    const { segments } = status;
    assert.ok(Array.isArray(segments));
    const guardSegment = segments.find(
      (item): item is Record<string, unknown> => isRecord(item) && item["name"] === "guard",
    );
    assert.equal(recordOf(guardSegment)["state"], "active");

    const before = JSON.stringify(invokeOf(runtimeDepsOf(captured), "state"));
    const outcome = recordOf(
      await applyOf(
        previewTool["execute"],
        { tool: "bash", arguments: { command: "git commit --no-verify -m x" } },
        { host: { id: "sentinel-test", cwd: "/w" } },
      ),
    );
    assert.equal(outcome["verdict"], "deny");
    assert.ok(typeof outcome["reason"] === "string" && outcome["reason"].length > 0);
    const after = JSON.stringify(invokeOf(runtimeDepsOf(captured), "state"));
    assert.equal(after, before, "预判不能改变运行时计数或读数");
  });

  it("守卫段让出时只注册 sentinel_status，不注册会误报的预判工具", async () => {
    const { ctx, captured } = rigOf({
      services: new Map<string, unknown>([["dangerGuardStats", { hits: {} }]]),
    });
    await apply(ctx);
    const names = captured.registered.filter(isRecord).map((tool) => tool["name"]);
    assert.deepEqual(names, ["sentinel_status"]);
  });

  it("向可选的 skills 服务注册 dsh-sentinel 技能", async () => {
    const definitions: unknown[] = [];
    const { ctx } = rigOf({
      injectChild: {
        skills: {
          register: (definition: unknown): (() => void) => {
            definitions.push(definition);
            return (): void => {
              /* 注册器撤除无需断言。 */
            };
          },
        },
      },
    });
    await apply(ctx);
    assert.equal(definitions.length, 1);
    const skill = recordOf(definitions[0]);
    assert.equal(skill["name"], "dsh-sentinel");
    assert.equal(skill["source"], "runtime");
    assert.equal(skill["provider"], "dsh-sentinel");
    assert.match(String(skill["content"]), /sentinel_preview/u);
  });

  it("skills 服务缺少 register 方法时跳过注册", async () => {
    const { ctx, captured } = rigOf({ injectChild: { skills: {} } });
    await apply(ctx);
    assert.equal(fieldOf(captured.provided.get(RUNTIME_SERVICE), "active"), true);
  });

  it("技能注册的撤除器在 effect 回收时调用", async () => {
    let disposed = false;
    let effect: (() => () => unknown) | undefined;
    const { ctx } = rigOf({
      injectChild: {
        skills: {
          register: (): (() => void) => (): void => {
            disposed = true;
          },
        },
        effect: (factory: () => () => unknown, label: string): void => {
          assert.equal(label, "sentinel: skill");
          effect = factory;
        },
      },
    });
    await apply(ctx);
    assert.ok(effect !== undefined);
    effect()();
    assert.equal(disposed, true);
  });

  it("skills 注入抛错时记录告警并继续装配", async () => {
    const { ctx, captured } = rigOf();
    const original = ctx["inject"];
    assert.ok(isCallable(original));
    ctx["inject"] = (
      deps: readonly string[],
      mount: (child: Record<string, unknown>) => unknown,
    ): void => {
      if (deps.includes("skills")) {
        throw new Error("skills boom");
      }
      Reflect.apply(original, undefined, [deps, mount]);
    };
    await apply(ctx);
    assert.equal(fieldOf(captured.provided.get(RUNTIME_SERVICE), "active"), true);
    assert.match(loggedText(), /skills registration skipped: Error: skills boom/u);
  });

  it("工具注册的撤除器交给 effect 回收", async () => {
    const { ctx, captured } = rigOf();
    await apply(ctx);
    const entry = captured.effects.find((item) => item.label === "sentinel: sentinel_status");
    assert.ok(entry !== undefined);
    entry.factory()();
    assert.ok(captured.disposed.includes("tool:sentinel_status"));
  });
});
