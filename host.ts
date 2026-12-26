// sentinel host 半（**运行条目**，profile 条目 id `sentinel`）。
//
// 这个文件只做**接线**：守卫的判定链住在 `lib/guard/guard.ts`（纯规则，装不装宿主都能单测），
// 宿主面的三件读取器住在 `lib/core/host-faces.ts`（碰 `node:fs` 与 `ctx.settings`）。
// 本文件因此只回答一个问题：**哪些宿主事实交给哪一处**。

import os from "node:os";

import pkg from "./package.json" with { type: "json" };

import type { ToolDefinition, ToolRuntime } from "@deepseek-ai/dsh-tools";
import { fieldOf, isRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import { AskDeduper } from "./lib/guard/confirm.ts";
import { claimSingleInstance } from "./lib/guard/instance-guard.ts";
import { DENIAL_INFO_NAME } from "./lib/guard/guard.ts";
import type { ToolPresent } from "./lib/guard/guard.ts";
import type { SessionLogFace } from "./lib/guard/evidence.ts";
import type { ToolLedger } from "./lib/guard/tool-ledger.ts";
import {
  canonicalizeOf,
  checkMessagesOf,
  gateMessagesOf,
  lessonMessagesOf,
  localeMessagesOf,
  localePreferenceOf,
  localRealpathOf,
  rescueMessagesOf,
  toolPresentOf,
} from "./lib/core/host-faces.ts";
import type { LocalePreference } from "./lib/core/host-faces.ts";
import { createSentinelRuntime } from "./lib/core/runtime.ts";
import type { SentinelRuntime } from "./lib/core/runtime.ts";
import {
  guardPredicateOf,
  previewDecisionOf,
  wireReadFaces,
  wireResultStats,
} from "./lib/core/wiring.ts";
import type { GuardPredicateDeps, SessionScoped, WiringHost } from "./lib/core/wiring.ts";
import { sentinelSkill } from "./lib/core/skill.ts";
import { sentinelPreviewTool, sentinelStatusTool } from "./lib/core/tools.ts";
import type { GateQuotaEntry } from "./lib/gate/batch.ts";
import { EditAccumulator } from "./lib/gate/edits.ts";
import type { GateLog } from "./lib/gate/gates.ts";
import { wireTurnGate } from "./lib/gate/trigger.ts";
import type { GateRuntime } from "./lib/gate/trigger.ts";
import { wireLessons } from "./lib/lessons/wire.ts";
import { installSentinelRemote, isSettingsWriteFace } from "./lib/remote/service.ts";
import {
  TODOS_PROJECTION_KEY,
  TURN_END,
  TURN_START,
  sessionIdOf,
  typeOf,
} from "./lib/rescue/event-fields.ts";
import { MaxTokensLedger } from "./lib/rescue/max-tokens.ts";
import { ResumeScheduler } from "./lib/rescue/resume-scheduler.ts";
import { wireRescue } from "./lib/rescue/trigger.ts";
import type { RescueRuntime } from "./lib/rescue/trigger.ts";
import { unfinishedOf } from "./lib/rescue/unfinished.ts";
import type { UnfinishedSummary } from "./lib/rescue/unfinished.ts";
import { settingsOf } from "./lib/settings-read.ts";
import type { SentinelSettings } from "./lib/settings-schema.ts";

/** 运行条目依次需要的宿主服务。写成常量是为了让测试与文档引用同一份，不各抄一遍。
 *  - `tools`：守卫挂 pre-dispatch 判定（危险命令在这里被拒）。
 *  - `settings`：读设置条目提供的取值接口（`ctx.get(SETTINGS_READER)`）。
 *  - `timer`：中断恢复与经验的延时/周期任务。
 *  - `agents` / `sessions` / `sessionProjections`：回合结束判定、会话状态与投影。
 *  - `commands`：`/lessons-digest` 一类命令。
 *  - `typert`：设置卡与看板的数据面（`markRemote`）。 */
export const SENTINEL_INJECT_NAMES = [
  "tools",
  "settings",
  "timer",
  "agents",
  "sessions",
  "sessionProjections",
  "commands",
  "typert",
] as const;

/** 运行条目向宿主挂出的服务名（版本读数用；设置卡的总览页读它）。 */
export const RUNTIME_SERVICE = "sentinelRuntime";

/** `ctx.tools` 的读取投影：只探"挂守卫"要用的一位，形状由官方 `Pick` 交出。
 *
 *  手写一份"同构"函数类型就是第二份契约：官方给 `guard` 换参数或换返回，这边照样编译过，
 *  而运行期挂上去的是另一个形状。`Pick` 不加新面，只借官方那一位的声明。
 *  宿主上下文在这一层仍是 `unknown`（见 `SentinelHostContext`）：投影只用于**读一位**，
 *  不认识 `ToolsService` 类名，所以"缺服务"依旧由运行期探。 */
type ToolsGuardFace = Pick<ToolRuntime, "guard">;

/** 宿主交回的 `ctx.tools` 是不是"能挂守卫"的那一档。
 *
 *  用**类型谓词**而不是 `as` 断言：断言在这一层等于把形状检查关掉（服务缺席时它照样
 *  编译过，运行期才抛错），而谓词必须先跑过 `typeof` 才能把 `unknown` 收窄成投影——
 *  与本函数体里唯一那条判据（"guard 是函数"）逐字同源。 */
function hasGuard(raw: unknown): raw is ToolsGuardFace {
  return typeof raw === "object" && raw !== null && typeof Reflect.get(raw, "guard") === "function";
}

/** `ctx.tools` 是不是可以注册工具的那一档。与 `hasGuard` 一样只探实际要用的方法。 */
function hasRegister(raw: unknown): raw is Pick<ToolRuntime, "register"> {
  return (
    typeof raw === "object" && raw !== null && typeof Reflect.get(raw, "register") === "function"
  );
}

/** 把官方 `guard()` 的返回收成「函数或没有」两档：官方契约是 `() => void`，
 *  替身服务可能交回 `undefined`，而 `Reflect.apply` 的静态类型是 `any`——
 *  直接进分支会把这条判据变成装饰，所以由 `typeof` 现判。 */
function disposerOf(raw: unknown): (() => void) | undefined {
  return typeof raw === "function"
    ? (): void => {
        Reflect.apply(raw, undefined, []);
      }
    : undefined;
}

/** 运行条目拿到的宿主上下文投影。
 *
 *  **每一位都可选**：这是有意的。骨架测试与将来的沙箱装配只给 `{ provide }` 一位就调
 *  `apply`，而 CLI / headless 宿主里 `settings` 与 `tools` 都可能缺席。写成必选会让"缺服务"
 *  从运行期的一条降级变成编译期的一处断言，而真实宿主恰恰是前者。 */
interface SentinelHostContext {
  readonly tools?: unknown;
  readonly settings?: unknown;
  readonly provide?: (name: string, value: unknown) => unknown;
  readonly get?: (name: string) => unknown;
  /** 官方 `Context["on"]` 是**五个重载**（工具前置/后置、设置文档、fs 观察、会话销毁），
   *  形状各不相同。这里按"事件名 + 任意监听器"收，由各接线点自己收窄：写成单参
   *  `(namespace: unknown) => void` 的话，瀑布事件的 `next` 与后置事件的 `result` 都在类型面
   *  被抹掉，接线点只能靠 `as` 强行断言——那等于把形状检查关掉。
   *  监听器按 `(...args: never[]) => unknown` 收：never 是"任何形参表都能赋值给它"的唯一写法，
   *  所以 `(exec, next)` 与 `(session)` 都能直接传进来，不必在每个接线点先断言一次。 */
  readonly on?: (event: string, listener: (...args: never[]) => unknown) => unknown;
  readonly effect?: (factory: () => () => void, label: string) => unknown;
  readonly reflect?: { readonly provide?: (name: string, value?: unknown) => unknown };
  /** 可选服务面的**注入口**（官方 `ctx.inject`）。
   *
   *  `fs` 刻意不进条目级 inject 名单：没有 fs 后端的 profile 是常态（CLI / headless），把
   *  `fs` 写进名单等于让"缺后端"从降级变成装载失败。而不进名单就不能直接读 `ctx.fs`——
   *  官方 reflect 的访问闸会抛 `cannot get property "fs" without inject`。合规读法只有
   *  `ctx.inject(["fs"], (child) => …)`：它建一个只声明了 `fs` 的子 fiber，`child.fs` 在那个
   *  上下文里被放行，服务缺席时回调根本不会被调用。
   *
   *  形状按"依赖名 + 子上下文回调"收：子上下文就是本包自己的接线投影（`WiringHost`），
   *  不必认识 cordis 交回的 `Fiber`。 */
  readonly inject?: (deps: readonly string[], callback: (child: WiringHost) => unknown) => unknown;
  readonly sessionProjections?: unknown;
  /** 官方定时器服务（`ctx.timer.timeout`）的读取投影：中断恢复要按延迟重激发。
   *  `timeout` 是**方法**，判定处必须带着服务本身当 this 调（解绑后 TimerService 内部表读不到）。 */
  readonly timer?: { readonly timeout?: (callback: () => void, delayMs: number) => unknown };
}

/**
 * 挂运行时读数服务，并让重复装配安静让出。
 *
 * market 热挂与 bundle 层会各跑一次 `apply`。第一次已经挂出 `sentinelRuntime` 后，第二次的
 * `ctx.provide` 在 cordis 里会同步抛“同名已注册”，所以不能无条件调用；先读一次，已有就不重复挂。
 * 读取本身抛错（fiber 已 dispose、服务 getter 抛）时仍尝试注册，注册若再因同名失败，则用
 * “事后读得到”区分「别人已经挂好」与「真正的装配错误」——后者原样上抛，不能吞成静默失败。
 */
function exposeRuntime(ctx: SentinelHostContext, value: Record<string, unknown>): void {
  const read = typeof ctx.get === "function" ? ctx.get : undefined;
  const exists = (): boolean => {
    if (read === undefined) {
      return false;
    }
    try {
      return read(RUNTIME_SERVICE) !== undefined;
    } catch {
      return false;
    }
  };
  if (exists()) {
    return;
  }
  try {
    ctx.provide?.(RUNTIME_SERVICE, value);
  } catch (error) {
    if (exists()) {
      return;
    }
    throw error;
  }
}

/** 几何读取器：单参版本交给沙箱口径，双参版本交给密钥判定的软链解析。 */
const PATH_FACES = { canonicalize: canonicalizeOf, realpath: localRealpathOf } as const;

/** 把 `ctx.get` 收成"可选服务读法"：宿主没给 `get` 时不读，给了才透传。 */
function getOf(ctx: SentinelHostContext): ((name: string) => unknown) | undefined {
  const read = ctx.get;
  // 官方 accessor 已经把 `this` 绑到服务上；仍显式用接收者调用，读法不依赖实现是否 bind。
  return typeof read === "function"
    ? (name: string): unknown => Reflect.apply(read, ctx, [name])
    : undefined;
}

/** 门禁面的日志落点：宿主没有注入日志服务，本仓其余降级告警也都走 console。 */
const GATE_LOG: GateLog = {
  info: (message: string): void => {
    console.info(message);
  },
  warn: (message: string): void => {
    console.warn(message);
  },
  error: (message: string): void => {
    console.error(message);
  },
};

/** 门禁批次跨回合复用的那几件状态：游标、累加器、已排回合、计数与注入额度。
 *  记录读取接口**实时读取装箱**：投影晚于本条目注册时，下一回合自然看得见（与守卫面同一条纪律）。 */
function gateRuntimeOf(
  ctx: SentinelHostContext,
  get: ((name: string) => unknown) | undefined,
  scoped: SessionScoped,
  runtime: SentinelRuntime,
  locale: LocalePreference,
): GateRuntime {
  return {
    ...(get === undefined ? {} : { get }),
    ledgerOf: (session: SessionLogFace): ToolLedger | undefined =>
      scoped.ledgerBox.value?.(session),
    config: (): SentinelSettings => runtime.settings(),
    messages: gateMessagesOf(ctx, locale),
    log: GATE_LOG,
    cursors: new Map<string, number>(),
    acc: new EditAccumulator(),
    roots: { activeGateRoots: new Map<string, number>() },
    sessions: { activeGateSessions: new Map<string, number>() },
    quota: new Map<string, GateQuotaEntry>(),
    checks: runtime.hooks.gate,
  };
}

/**
 * 中断恢复侧跨回合复用的那几件状态：调度器、截断记录、待办检查表，外加三条宿主读取接口。
 *
 * 三条读取接口都按「读不到就交回 undefined」写：`timeline` 是可选 bundle，`todos` 投影不是本包注册的，
 * 会话日志在替身宿主里也不一定有。任何一位缺席都只是让对应判据降级，不该让装配失败。
 */
function timeoutOf(
  ctx: SentinelHostContext,
): ((callback: () => void, delayMs: number) => unknown) | null {
  const service = ctx.timer;
  if (service === undefined) {
    return null;
  }
  const { timeout } = service;
  if (typeof timeout !== "function") {
    return null;
  }
  return (callback: () => void, delayMs: number): unknown =>
    Reflect.apply(timeout, service, [callback, delayMs]);
}

/** 按服务名取一个实现，再带着服务本身当 this 调它的一个方法。
 *
 *  两步各自可能落空：服务没装（可选 bundle、替身宿主）或方法名变了。两种都回 `null`，
 *  调用方按「读不到」降级，而不是让装配抛错。`Reflect.apply` 的 this 必须传服务本身——
 *  官方服务的方法都读自己的实例字段，解绑之后读到的是空表。
 */
function callOn(
  get: ((name: string) => unknown) | undefined,
  service: string,
  subject: unknown,
  method: string,
  ...rest: readonly unknown[]
): unknown {
  if (get === undefined || !isRecord(subject)) {
    return null;
  }
  let impl: unknown;
  try {
    impl = get(service);
  } catch {
    return null;
  }
  if (!isRecord(impl)) {
    return null;
  }
  const member = impl[method];
  if (typeof member !== "function") {
    return null;
  }
  try {
    return Reflect.apply(member, impl, [subject, ...rest]);
  } catch {
    return null;
  }
}
/** 会话读数的窄接口：官方 `Session` 是带私有字段的名义类，跨边界送来的只能是运行期判。 */
/** timeline 的对外视图：`TimelineStorage.stateOf(session)` 交回的就是它，服务缺席时 `null`。 */
function timelineStateOf(get: ((name: string) => unknown) | undefined, session: unknown): unknown {
  return callOn(get, "timeline", session, "stateOf");
}

/** `todos` 投影的读取接口：本包不是该投影的注册方，拿不到 handle，宿主提供未废弃的
 *  `getProjections(session, keys)` 时从 `values.todos` 取；该单元 `meta.error` 为真（折叠停在
 *  出错前的 seq）按读不到处理。已废弃的两参 `stateOf` 不再作为回退读口。 */
function todosStateOf(get: ((name: string) => unknown) | undefined, session: unknown): unknown {
  const snapshot = callOn(get, "sessionProjections", session, "getProjections", [
    TODOS_PROJECTION_KEY,
  ]);
  let state: unknown;
  if (isRecord(snapshot)) {
    const meta = fieldOf(fieldOf(snapshot, "meta"), TODOS_PROJECTION_KEY);
    const values = fieldOf(snapshot, "values");
    if (fieldOf(meta, "error") === true) {
      state = null;
    } else if (isRecord(values)) {
      state = values[TODOS_PROJECTION_KEY];
    }
  }
  return state;
}

function recentTurnEventsOf(row: { start?: unknown; end?: unknown }): unknown[] {
  const events: unknown[] = [];
  if (row.start !== undefined) {
    events.push(row.start);
  }
  if (row.end !== undefined) {
    events.push(row.end);
  }
  return events;
}

function rescueRuntimeOf(
  ctx: SentinelHostContext,
  get: ((name: string) => unknown) | undefined,
  runtime: SentinelRuntime,
  locale: LocalePreference,
): RescueRuntime {
  const timeout = timeoutOf(ctx);
  // 最近一回合的 start/end 事件缓存：由 session/event 流增量维护，替代已弃用的同步日志读取。
  // idle 与注入前复核只需要这两条事件，按 sessionId 保留即可。
  const recentTurns = new Map<string, { start?: unknown; end?: unknown }>();
  return {
    config: (): SentinelSettings => runtime.settings(),
    messages: rescueMessagesOf(ctx, locale),
    log: GATE_LOG,
    scheduler: new ResumeScheduler(),
    maxTokens: new MaxTokensLedger(),
    ...(timeout === null ? {} : { timeout }),
    eventsOf: (session: unknown): readonly unknown[] | undefined => {
      const sessionId = sessionIdOf(session);
      const row = sessionId === "" ? undefined : recentTurns.get(sessionId);
      return row === undefined ? undefined : recentTurnEventsOf(row);
    },
    recordEvent: (sessionId: string, event: unknown): void => {
      const type = typeOf(event);
      if (type !== TURN_START && type !== TURN_END) {
        return;
      }
      const row = recentTurns.get(sessionId) ?? {};
      if (type === TURN_START) {
        row.start = event;
      } else {
        row.end = event;
      }
      recentTurns.set(sessionId, row);
    },
    forgetEvents: (sessionId: string): void => {
      recentTurns.delete(sessionId);
    },
    unfinishedOf: (session: unknown): UnfinishedSummary =>
      unfinishedOf({
        getTimeline: () => timelineStateOf(get, session),
        getTodos: () => todosStateOf(get, session),
      }),
    checks: runtime.hooks.rescue,
    noteRescue: (kind): void => {
      runtime.counters.noteRescue(kind);
    },
    retries: new Map<string, number>(),
    suspended: new Map(),
  };
}

/** 把本仓的宿主投影交给接线层（缺席的位一律不写，让接线层按"降级"处理）。
 *
 *  `on` 在这一层被放宽成任意监听器：官方五个重载没有公共父型，硬写成联合之后每一处
 *  调用点都要先做一次断言，等于把形状检查挪到接线点去——那里正是最需要它生效的地方。
 */
function hostFaceOf(ctx: SentinelHostContext): WiringHost {
  return {
    ...(ctx.tools === undefined ? {} : { tools: ctx.tools }),
    ...(ctx.settings === undefined ? {} : { settings: ctx.settings }),
    ...(typeof ctx.inject === "function" ? { inject: ctx.inject } : {}),
    ...(ctx.sessionProjections === undefined ? {} : { sessionProjections: ctx.sessionProjections }),
    ...(typeof ctx.get === "function" ? { get: ctx.get } : {}),
    ...(typeof ctx.effect === "function" ? { effect: ctx.effect } : {}),
    ...(typeof ctx.on === "function" ? { on: ctx.on } : {}),
  };
}

/** 真实守卫与 `sentinel_preview` 共用的一套判定依赖；两处都实时取读取面与工具存在性。 */
function guardPredicateDepsOf(
  ctx: SentinelHostContext,
  get: ((name: string) => unknown) | undefined,
  scoped: SessionScoped,
  locale: LocalePreference,
  deduper: AskDeduper,
): GuardPredicateDeps {
  return {
    get,
    messages: localeMessagesOf(ctx, locale),
    ledgerOf: () => scoped.ledgerBox.value,
    canonicalize: PATH_FACES.canonicalize,
    tempDir: os.tmpdir(),
    realpath: PATH_FACES.realpath,
    present: toolPresentOf(ctx.tools),
    deduper,
  };
}

/** 在 `tools` 服务上挂守卫，并把 disposer 交给宿主回收。
 *
 *  判定体本身由 `guardPredicateOf` 拼（它要读写侧那张记录），这里只负责"取入口 + 挂 + 回收"。
 *  @param scoped 两个装箱（读侧记录、预检 FS 后端），与预检监听**共用同一份**
 */
function attachGuard(
  ctx: SentinelHostContext,
  get: ((name: string) => unknown) | undefined,
  scoped: SessionScoped,
  locale: LocalePreference,
  deduper: AskDeduper,
): void {
  const toolsRaw = ctx.tools;
  if (!hasGuard(toolsRaw)) {
    return;
  }
  const guardOf = toolsRaw.guard;
  const predicate = guardPredicateOf(guardPredicateDepsOf(ctx, get, scoped, locale, deduper));
  const dispose = disposerOf(Reflect.apply(guardOf, toolsRaw, [predicate]));
  if (typeof dispose !== "function") {
    return;
  }
  const { effect } = ctx;
  if (typeof effect !== "function") {
    console.warn(
      "[sentinel] tools.guard registered without an effect hook; the predicate stays installed",
    );
    return;
  }
  effect(() => dispose, "sentinel: tools.guard");
}

/** 把一条工具定义挂到 `tools` 服务，并让插件卸载时回收。 */
function installTool(
  ctx: SentinelHostContext,
  toolsRaw: Pick<ToolRuntime, "register">,
  definition: ToolDefinition,
): void {
  const registered = Reflect.apply(toolsRaw.register, toolsRaw, [definition]);
  const dispose = disposerOf(registered);
  if (typeof ctx.effect === "function") {
    // register 自己归属的是 tools 服务，不是本插件；显式把这个撤除器交给插件生命周期。
    ctx.effect(
      () => (): void => {
        dispose?.();
      },
      `sentinel: ${definition.name}`,
    );
  }
}

/** 注册 `sentinel_status` 与（守卫未让出时的）`sentinel_preview`。 */
function registerSentinelTools(options: {
  ctx: SentinelHostContext;
  get: ((name: string) => unknown) | undefined;
  scoped: SessionScoped;
  runtime: SentinelRuntime;
  locale: LocalePreference;
  deduper: AskDeduper;
  guardActive: boolean;
}): void {
  const { ctx, get, scoped, runtime, locale, deduper, guardActive } = options;
  const toolsRaw = ctx.tools;
  if (!hasRegister(toolsRaw)) {
    return;
  }
  installTool(
    ctx,
    toolsRaw,
    sentinelStatusTool({
      version: pkg.version,
      state: () => runtime.state(),
      settings: () => runtime.settings(),
    }),
  );
  if (!guardActive) {
    return;
  }
  installTool(
    ctx,
    toolsRaw,
    sentinelPreviewTool({
      preview: (exec) =>
        previewDecisionOf(guardPredicateDepsOf(ctx, get, scoped, locale, deduper), exec),
    }),
  );
}

/** 把随包技能注册到可选的 `skills` 服务；服务缺席或形状不符时静默降级。 */
function registerSentinelSkill(ctx: SentinelHostContext): boolean {
  if (typeof ctx.inject !== "function") {
    return false;
  }
  try {
    ctx.inject(["skills"], (child) => {
      const raw: unknown = Reflect.get(child, "skills");
      if (!isRecord(raw)) {
        return;
      }
      const { register } = raw;
      if (typeof register !== "function") {
        return;
      }
      const registered: unknown = Reflect.apply(register, raw, [sentinelSkill()]);
      const dispose = disposerOf(registered);
      if (typeof child.effect === "function") {
        child.effect(
          () => (): void => {
            dispose?.();
          },
          "sentinel: skill",
        );
      }
    });
    return true;
  } catch (error) {
    GATE_LOG.warn(`[sentinel] skills registration skipped: ${String(error)}`);
    return false;
  }
}

/**
 * 装配运行条目。
 *
 * 顺序固定为：单实例让出 → 挂守卫。让出必须在挂守卫**之前**：market 热挂与 bundle 层两条
 * 路径会各跑一次 `apply`，而后一次若也挂了守卫，`tools.guard` 是 append（不去重、不抛），
 * 同一条判定就会跑两遍、上报翻倍。
 * @param ctx 宿主上下文（每一位都可选，见 `SentinelHostContext`）
 */
export async function apply(ctx: SentinelHostContext): Promise<void> {
  const claimed = claimSingleInstance({
    ...(typeof ctx.get === "function" ? { get: ctx.get } : {}),
    ...(ctx.reflect === undefined ? {} : { reflect: ctx.reflect }),
  });
  if (!claimed) {
    exposeRuntime(ctx, {
      version: pkg.version,
      denialInfoName: DENIAL_INFO_NAME,
      active: false,
    });
    return;
  }
  const scoped: SessionScoped = {
    ledgerBox: { value: undefined },
    fsBox: { value: undefined },
  };
  const get = getOf(ctx);
  const locale = localePreferenceOf(ctx);
  const present: ToolPresent = toolPresentOf(ctx.tools);
  const askDeduper = new AskDeduper();
  // 编排层：四段共用的一份读数与合流。它先建，下面四段各自从它取挂钩。
  const runtime = createSentinelRuntime({
    ...(get === undefined ? {} : { get }),
    config: () => settingsOf(get),
    messages: checkMessagesOf(ctx, locale),
  });
  wireResultStats(hostFaceOf(ctx), (isError): void => {
    runtime.counters.noteResult(isError);
  });
  // 真按段让出：同能力插件已发布同名服务（且不是本包自己挂出的那一份）时，该段整段
  // 不接线——工具守卫、事件监听、命令、服务与定时器都留给它，本包只保留读数组件与让出读数。
  const yielded = runtime.yieldToCoexisting();
  const yieldedOf = (segment: (typeof yielded)[number]): boolean => yielded.includes(segment);
  if (!yieldedOf("guard")) {
    await wireReadFaces(hostFaceOf(ctx), scoped, {
      config: () => settingsOf(get),
      messages: localeMessagesOf(ctx, locale),
      present,
      realpath: PATH_FACES.realpath,
      deduper: askDeduper,
    });
    attachGuard(ctx, get, scoped, locale, askDeduper);
  }
  // 两份运行时各被两条入口共用：回合级事件与数据面的手动入口读的是同一份状态，
  // 拆成两份会让「手动跑一轮」的计数落进另一张表。让出的段不建运行时，数据面读回 undefined。
  const gateRuntime = yieldedOf("gate")
    ? undefined
    : gateRuntimeOf(ctx, get, scoped, runtime, locale);
  if (gateRuntime !== undefined) {
    wireTurnGate(ctx, gateRuntime);
  }
  const rescueRuntime = yieldedOf("rescue")
    ? undefined
    : rescueRuntimeOf(ctx, get, runtime, locale);
  if (rescueRuntime !== undefined) {
    wireRescue(ctx, rescueRuntime);
  }
  if (!yieldedOf("lessons")) {
    wireLessons(ctx, {
      config: runtime.settings,
      messages: lessonMessagesOf(ctx, locale),
      noteLessons: (armed, injected): void => {
        runtime.counters.noteLessons(armed, injected);
      },
      noteService: (name, value): void => {
        runtime.noteOwnService(name, value);
      },
    });
  }
  registerSentinelTools({
    ctx,
    get,
    scoped,
    runtime,
    locale,
    deduper: askDeduper,
    guardActive: !yieldedOf("guard"),
  });
  registerSentinelSkill(ctx);
  installSentinelRemote(ctx, {
    ...(get === undefined ? {} : { get }),
    state: runtime.state,
    gate: () => gateRuntime,
    rescue: () => rescueRuntime,
    settings: () => (isSettingsWriteFace(ctx.settings) ? ctx.settings : undefined),
    config: runtime.settings,
    warn: (message): void => {
      GATE_LOG.warn(message);
    },
  });
  exposeRuntime(ctx, {
    version: pkg.version,
    denialInfoName: DENIAL_INFO_NAME,
    active: true,
  });
}

export default {
  inject: SENTINEL_INJECT_NAMES,
  apply,
};
