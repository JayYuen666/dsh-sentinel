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
import { DENIAL_INFO_NAME, effectiveCwdOf } from "./lib/guard/guard.ts";
import type { SessionLogFace } from "./lib/guard/evidence.ts";
import type { ToolLedger } from "./lib/guard/tool-ledger.ts";
import { createExecDecisionMemo } from "./lib/guard/exec-memo.ts";
import type { ExecDecisionMemo } from "./lib/guard/exec-memo.ts";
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
import { COEXISTING_SERVICES, SENTINEL_SEGMENTS } from "./lib/core/state.ts";
import type { SentinelSegment } from "./lib/core/state.ts";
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
import { signalReporterOf } from "./lib/lessons/signal-report.ts";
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
 *  - `std:timer`：中断恢复与经验的延时/周期任务（Cordis `std` 命名空间）。
 *  - `agents` / `sessions` / `sessionProjections`：回合结束判定、会话状态与投影。
 *  - `commands`：`/lessons-digest` 一类命令。
 *  - `typert`：设置卡与看板的数据面（`markRemote`）。 */
export const SENTINEL_INJECT_NAMES = [
  "tools",
  "settings",
  "std:timer",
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
  /** 官方定时器服务（`ctx.std.timer.timeout`）的读取投影：中断恢复要按延迟重激发。
   *  alpha.2 起服务键迁到 `std:timer`；`timeout` 是**方法**，判定处必须带着服务本身当 this 调
   *  （解绑后 TimerService 内部表读不到）。 */
  readonly std?: {
    readonly timer?: { readonly timeout?: (callback: () => void, delayMs: number) => unknown };
  };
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
    batches: new Map<string, AbortController>(),
    checks: runtime.hooks.gate,
    noteManual: (value): void => {
      runtime.counters.noteManual(value);
    },
    reportLesson: signalReporterOf(get),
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
  const service = ctx.std?.timer;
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
      // 新回合从空白的 start 行开始：上一回合的 end 不能跟着新回合一起报给 idle 判据。
      const row = type === TURN_START ? {} : (recentTurns.get(sessionId) ?? {});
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
    reportLesson: signalReporterOf(get),
    cwdOf: (session: unknown): string | undefined =>
      effectiveCwdOf(get === undefined ? {} : { get }, session),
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

/** 守卫接线共用的一组依赖：守卫谓词、预判工具共用同一份读数、去重表与判定记忆。 */
interface GuardWiring {
  readonly ctx: SentinelHostContext;
  readonly get: ((name: string) => unknown) | undefined;
  readonly scoped: SessionScoped;
  readonly locale: LocalePreference;
  readonly deduper: AskDeduper;
  readonly memo: ExecDecisionMemo;
}

/** 真实守卫与 `sentinel_preview` 共用的一套判定依赖；两处都实时取读取面与工具存在性。 */
function guardPredicateDepsOf(wiring: GuardWiring): GuardPredicateDeps {
  const { ctx, get, scoped, locale, deduper, memo } = wiring;
  return {
    get,
    messages: localeMessagesOf(ctx, locale),
    ledgerOf: () => scoped.ledgerBox.value,
    canonicalize: PATH_FACES.canonicalize,
    tempDir: os.tmpdir(),
    realpath: PATH_FACES.realpath,
    present: toolPresentOf(ctx.tools),
    deduper,
    memo,
  };
}

/** 在 `tools` 服务上挂守卫，并把 disposer 交给宿主回收。
 *
 *  判定体本身由 `guardPredicateOf` 拼（它要读写侧那张记录），这里只负责"取入口 + 挂 + 回收"。
 * @param wiring 段作用域、读取面与判定记忆，与预判监听**共用同一份**
 */
function attachGuard(wiring: GuardWiring): void {
  const { ctx } = wiring;
  const toolsRaw = ctx.tools;
  if (!hasGuard(toolsRaw)) {
    return;
  }
  const guardOf = toolsRaw.guard;
  const predicate = guardPredicateOf(guardPredicateDepsOf(wiring));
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
    // 真实 cordis 把服务方法绑到调用方 ctx，register 交回的撤除器已随本插件 fiber 回收；
    // 再挂一层 effect 是为了收住不随 fiber 回收撤除器的替身服务（测试假 ctx），不改变宿主行为。
    ctx.effect(
      () => (): void => {
        dispose?.();
      },
      `sentinel: ${definition.name}`,
    );
  }
}

/** `sentinel_status` 是插件级读数工具：不随任何一段让出。 */
function installStatusTool(ctx: SentinelHostContext, runtime: SentinelRuntime): void {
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
}

/** `sentinel_preview` 跟着守卫段：守卫让出时它不挂，守卫段中途接回时它跟着装回来。 */
function installPreviewTool(options: {
  readonly host: SentinelHostContext;
  readonly tools: unknown;
  readonly wiring: GuardWiring;
}): void {
  const { host, tools, wiring } = options;
  if (!hasRegister(tools)) {
    return;
  }
  installTool(
    host,
    tools,
    sentinelPreviewTool({
      preview: (exec) => previewDecisionOf(guardPredicateDepsOf(wiring), exec),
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

// ── 段级资源：安装与卸载各自收口 ─────────────────────────────────────────────

type ListenerFace = (...args: never[]) => unknown;
type OnFace = (event: string, listener: ListenerFace) => unknown;
type EffectFace = (factory: () => () => void, label: string) => unknown;
type InjectFace = (deps: readonly string[], mount: (child: WiringHost) => unknown) => unknown;
type ProvideFace = (name: string, value: unknown) => unknown;

interface DisposerBag {
  readonly isClosed: () => boolean;
  readonly add: (dispose: () => unknown) => void;
  readonly disposeAll: () => Promise<void>;
}

/** 一段接线的撤除器收集器：卸载该段时逆序释放，已释放的资源不会二次执行。 */
function createDisposerBag(): DisposerBag {
  let items: (() => unknown)[] = [];
  let closed = false;
  return {
    isClosed: (): boolean => closed,
    add: (dispose: () => unknown): void => {
      items.push(dispose);
    },
    disposeAll: async (): Promise<void> => {
      closed = true;
      const pending = items.toReversed();
      items = [];
      for (const dispose of pending) {
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- 逐项释放：前一项收尾后再释放下一项
          await dispose();
        } catch (error) {
          // gates-allow: [silent-catch] 单项清理失败只记录并继续释放其余资源，不阻断卸载。
          GATE_LOG.warn(`[sentinel] segment cleanup failed: ${String(error)}`);
        }
      }
    },
  };
}

const NO_RESULT: unknown = undefined;

function onceDisposer(dispose: () => unknown): () => unknown {
  let used = false;
  return (): unknown => {
    if (used) {
      return NO_RESULT;
    }
    used = true;
    return dispose();
  };
}

/** 段作用域上的 `ctx.effect`：工厂随安装立即执行，撤除器同时交给宿主与该段的收集器。 */
function scopedEffectOf(bind: object, effect: EffectFace, bag: DisposerBag): EffectFace {
  return (factory: () => () => void, label: string): unknown => {
    const cleanup = onceDisposer(factory());
    bag.add(cleanup);
    const hold = (): (() => unknown) => cleanup;
    try {
      return Reflect.apply(effect, bind, [hold, label]);
    } catch (error) {
      void cleanup();
      throw error;
    }
  };
}

/** 段作用域上的 `ctx.on`：返还的撤除器只执行一次，并随该段一起撤除。 */
function scopedOnOf(bind: object, on: OnFace, bag: DisposerBag): OnFace {
  return (event: string, listener: ListenerFace): unknown => {
    const raw = Reflect.apply(on, bind, [event, listener]);
    const dispose = disposerOf(raw);
    if (dispose === undefined) {
      return raw;
    }
    const once = onceDisposer(dispose);
    bag.add(once);
    return once;
  };
}

function scopedProvideOf(bind: object, provide: ProvideFace, bag: DisposerBag): ProvideFace {
  return (name: string, value: unknown): unknown => {
    const raw = Reflect.apply(provide, bind, [name, value]);
    const dispose = disposerOf(raw);
    if (dispose === undefined) {
      return raw;
    }
    const once = onceDisposer(dispose);
    bag.add(once);
    return once;
  };
}

/** 注入返还的 Fiber 上的撤除器（官方契约：`fiber.dispose()`）。 */
function fiberDisposerOf(raw: unknown): (() => unknown) | undefined {
  if (raw === null || (typeof raw !== "object" && typeof raw !== "function")) {
    return undefined as (() => unknown) | undefined;
  }
  const dispose: unknown = Reflect.get(raw, "dispose");
  if (typeof dispose !== "function") {
    return undefined as (() => unknown) | undefined;
  }
  return (): unknown => Reflect.apply(dispose, raw, []);
}

function wrapInject(
  bind: object,
  inject: InjectFace,
  bag: DisposerBag,
  scopeChild: (child: WiringHost, bag: DisposerBag) => WiringHost,
): InjectFace {
  return (deps: readonly string[], mount: (child: WiringHost) => unknown): unknown => {
    const raw = Reflect.apply(inject, bind, [
      deps,
      (child: WiringHost): unknown => (bag.isClosed() ? undefined : mount(scopeChild(child, bag))),
    ]);
    const dispose = fiberDisposerOf(raw);
    if (dispose !== undefined) {
      bag.add(onceDisposer(dispose));
    }
    return raw;
  };
}

/** 注入子上下文的作用域视图：子上下文的订阅与 effect 同样归该段的收集器管。
 *  Cordis 的服务属性由代理按需解析，展开对象会丢掉它们，因此代理转发读取而不是复制自有属性。 */
function scopedChildOf(child: WiringHost, bag: DisposerBag): WiringHost {
  const overrides = new Map<PropertyKey, unknown>();
  if (typeof child.inject === "function") {
    overrides.set("inject", wrapInject(child, child.inject, bag, scopedChildOf));
  }
  if (typeof child.effect === "function") {
    overrides.set("effect", scopedEffectOf(child, child.effect, bag));
  }
  if (typeof child.on === "function") {
    overrides.set("on", scopedOnOf(child, child.on, bag));
  }
  return new Proxy(child, {
    get(target, property) {
      if (overrides.has(property)) {
        return overrides.get(property);
      }
      const value: unknown = Reflect.get(target, property);
      return value;
    },
  });
}

/**
 * 段作用域上的宿主面：读取口照原样透传，订阅、注入与 effect 全部记进该段的收集器。
 * 各段接线拿到的都是这份视图，卸载该段即可整段拔掉，不影响其余段。
 */
function segmentHostOf(ctx: SentinelHostContext, bag: DisposerBag): SentinelHostContext {
  // Cordis 的 Context 是 Proxy：tools/settings 等服务属性不在自有可枚举键里，展开 ctx 会丢掉它们。
  const base = hostFaceOf(ctx);
  const read = base.get;
  const { std } = ctx;
  return {
    ...base,
    ...(std === undefined ? {} : { std }),
    ...(read === undefined
      ? {}
      : {
          get: (name: string): unknown => {
            const bind = ctx;
            return Reflect.apply(read, bind, [name]);
          },
        }),
    ...(typeof base.on === "function" ? { on: scopedOnOf(ctx, base.on, bag) } : {}),
    ...(typeof base.effect === "function" ? { effect: scopedEffectOf(ctx, base.effect, bag) } : {}),
    ...(typeof base.inject === "function"
      ? { inject: wrapInject(ctx, base.inject, bag, scopedChildOf) }
      : {}),
    ...(typeof ctx.provide === "function"
      ? { provide: scopedProvideOf(ctx, ctx.provide, bag) }
      : {}),
  };
}

interface SegmentManagerOptions {
  readonly ctx: SentinelHostContext;
  readonly get: ((name: string) => unknown) | undefined;
  readonly scoped: SessionScoped;
  readonly runtime: SentinelRuntime;
  readonly locale: LocalePreference;
  readonly deduper: AskDeduper;
  readonly memo: ExecDecisionMemo;
}

interface SegmentManager {
  readonly gateRuntime: () => GateRuntime | undefined;
  readonly rescueRuntime: () => RescueRuntime | undefined;
  readonly reconcileOnce: () => Promise<void>;
}

/** 四段的安装器与卸载器：让出结论变化时只动状态发生变化的那几段。 */
function createSegmentManager(options: SegmentManagerOptions): SegmentManager {
  const { ctx, get, scoped, runtime, locale, deduper, memo } = options;
  let gateRuntime: GateRuntime | undefined;
  let rescueRuntime: RescueRuntime | undefined;
  const installed = new Set<SentinelSegment>();
  const uninstallers = new Map<SentinelSegment, () => Promise<void>>();

  const installSegment = async (segment: SentinelSegment): Promise<() => Promise<void>> => {
    const bag = createDisposerBag();
    const host = segmentHostOf(ctx, bag);
    const fsBefore = scoped.fsBox.value;
    const ledgerBefore = scoped.ledgerBox.value;
    try {
      if (segment === "guard") {
        await wireReadFaces(host, scoped, {
          config: () => settingsOf(get),
          messages: localeMessagesOf(ctx, locale),
          present: toolPresentOf(ctx.tools),
          realpath: PATH_FACES.realpath,
          canonicalize: PATH_FACES.canonicalize,
          tempDir: os.tmpdir(),
          deduper,
          memo,
        });
        const wiring: GuardWiring = { ctx: host, get, scoped, locale, deduper, memo };
        attachGuard(wiring);
        installPreviewTool({ host, tools: ctx.tools, wiring });
        return async (): Promise<void> => {
          scoped.fsBox.value = undefined;
          scoped.ledgerBox.value = undefined;
          await bag.disposeAll();
        };
      }
      if (segment === "gate") {
        // 回合级事件与数据面的手动入口读的是同一份运行时：让出段不建，数据面读回 undefined。
        const gate = gateRuntimeOf(host, get, scoped, runtime, locale);
        wireTurnGate(host, gate);
        gateRuntime = gate;
        return async (): Promise<void> => {
          gateRuntime = undefined;
          for (const controller of gate.batches?.values() ?? []) {
            controller.abort();
          }
          gate.batches?.clear();
          await bag.disposeAll();
        };
      }
      if (segment === "rescue") {
        const rescue = rescueRuntimeOf(host, get, runtime, locale);
        wireRescue(host, rescue);
        rescueRuntime = rescue;
        return async (): Promise<void> => {
          rescueRuntime = undefined;
          await bag.disposeAll();
          rescue.scheduler.disposeAll();
          rescue.suspended.clear();
        };
      }
      wireLessons(host, {
        config: runtime.settings,
        messages: lessonMessagesOf(ctx, locale),
        noteLessons: (armed, injected): void => {
          runtime.counters.noteLessons(armed, injected);
        },
        noteService: (name, value): void => {
          runtime.noteOwnService(name, value);
        },
      });
      return async (): Promise<void> => {
        await bag.disposeAll();
      };
    } catch (error) {
      await bag.disposeAll();
      scoped.fsBox.value = fsBefore;
      scoped.ledgerBox.value = ledgerBefore;
      throw error;
    }
  };

  const reconcileOnce = async (): Promise<void> => {
    const yielded = runtime.yieldToCoexisting();
    for (const segment of SENTINEL_SEGMENTS) {
      const allowed = !yielded.includes(segment);
      const active = installed.has(segment);
      if (allowed && !active) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- 四段按固定顺序逐段接线，前一段建好再建下一段
        const dispose = await installSegment(segment);
        installed.add(segment);
        uninstallers.set(segment, dispose);
      } else if (!allowed && active) {
        installed.delete(segment);
        const dispose = uninstallers.get(segment);
        uninstallers.delete(segment);
        // oxlint-disable-next-line eslint/no-await-in-loop -- 四段按固定顺序逐段撤除
        await dispose?.();
      }
    }
  };

  return {
    gateRuntime: (): GateRuntime | undefined => gateRuntime,
    rescueRuntime: (): RescueRuntime | undefined => rescueRuntime,
    reconcileOnce,
  };
}

/**
 * 装配运行条目。
 *
 * 顺序固定为：单实例让出 → 工具与生命周期监听 → 按段装配（随宿主服务变更增量重判让出）。
 * 单实例判定必须在接线之前：market 热挂与 bundle 层两条路径会各跑一次 `apply`，而后一次
 * 若也挂了守卫，`tools.guard` 是 append（不去重、不抛），同一条判定就会跑两遍、上报翻倍。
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
  const askDeduper = new AskDeduper();
  const memo = createExecDecisionMemo();
  // 编排层：四段共用的一份读数与合流。它先建，下面四段各自从它取挂钩。
  const runtime = createSentinelRuntime({
    ...(get === undefined ? {} : { get }),
    config: () => settingsOf(get),
    messages: checkMessagesOf(ctx, locale),
  });
  wireResultStats(hostFaceOf(ctx), (isError): void => {
    runtime.counters.noteResult(isError);
  });
  installStatusTool(ctx, runtime);
  const segments = createSegmentManager({
    ctx,
    get,
    scoped,
    runtime,
    locale,
    deduper: askDeduper,
    memo,
  });
  let reconciling = false;
  let pendingReconcile = false;
  const takePending = (): boolean => {
    if (!pendingReconcile) {
      return false;
    }
    pendingReconcile = false;
    return true;
  };
  const reconcile = async (): Promise<void> => {
    if (reconciling) {
      pendingReconcile = true;
      return;
    }
    reconciling = true;
    pendingReconcile = false;
    try {
      await segments.reconcileOnce();
      while (takePending()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- 串行重判：重判期间又来了服务变更就再跑一轮
        await segments.reconcileOnce();
      }
    } finally {
      reconciling = false;
    }
  };
  const reconcileSafely = async (): Promise<void> => {
    try {
      await reconcile();
    } catch (error) {
      // gates-allow: [silent-catch] 服务变更派发是同步回调，重判失败只能落在日志里；下一次变更会重新触发
      GATE_LOG.warn(`[sentinel] segment reconcile failed: ${String(error)}`);
    }
  };
  const onServiceChange = (name: unknown): void => {
    if (typeof name === "string" && COEXISTING_SERVICES.includes(name)) {
      void reconcileSafely();
    }
  };
  const onSessionDisposed = (raw: unknown): void => {
    const id = isRecord(raw) ? raw["id"] : raw;
    if (typeof id === "string") {
      runtime.dropChecks(id);
    }
  };
  const subscribe = ctx.on;
  const offService =
    typeof subscribe === "function"
      ? disposerOf(Reflect.apply(subscribe, ctx, ["internal/service", onServiceChange]))
      : undefined;
  const offDisposed =
    typeof subscribe === "function"
      ? disposerOf(Reflect.apply(subscribe, ctx, ["session/disposed", onSessionDisposed]))
      : undefined;
  if (typeof ctx.effect === "function") {
    ctx.effect(
      () => (): void => {
        offService?.();
        offDisposed?.();
      },
      "sentinel: host lifecycle",
    );
  }

  await reconcile();
  registerSentinelSkill(ctx);
  installSentinelRemote(ctx, {
    ...(get === undefined ? {} : { get }),
    state: runtime.state,
    gate: segments.gateRuntime,
    rescue: segments.rescueRuntime,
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
