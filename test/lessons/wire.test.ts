import { readFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { BUILTIN_BASE, type SentinelSettings } from "../../lib/settings-schema.ts";
import { fill, LESSON_MESSAGES } from "../../lib/lessons/messages.ts";
import type { LessonRecord, RuleCard } from "../../lib/lessons/lesson-schema.ts";
import { LessonStore, PERSIST_FAILED } from "../../lib/lessons/lesson-store.ts";
import {
  LESSON_SOURCE_KIND,
  SECTION_NAME,
  SECTION_ORDER,
  renderSectionText,
} from "../../lib/lessons/prompt.ts";
import { digestCreatedLine } from "../../lib/lessons/digest.ts";
import type { DigestCreatedRule, DigestResult } from "../../lib/lessons/digest.ts";
import {
  foldCwd,
  lessonPaths,
  tunablesOf,
  wireDecayTimer,
  wireLessons,
  type LessonsDeps,
  type LessonsDisposer,
  type LessonsHost,
  type LessonsRuntime,
} from "../../lib/lessons/wire.ts";
import { isRecord, LOCALE_SETTINGS_NAMESPACE } from "@jayyuen66/dsh-plugin-shared/tool";
import { SETTINGS_READER } from "../../lib/settings-names.ts";
import { loggedText } from "../setup-logs.ts";

const SETTLE_FAILED = "lesson settle failed";

const CATEGORY = "factgate-deny";
const SERVICE_EFFECT = "sentinel: lessonLoop service";
const SESSION_EVENTS_EFFECT = "sentinel: lesson session events";
const SETTLE_EFFECT = "sentinel: lessons settle and close";
const RECOVERY_EFFECT = "sentinel: lesson ledger recovery";
const SIGNATURE = "sig";
const MISSING: unknown = undefined;
const WORKSPACE_CHANGE = "workspace-root/change";
const PROMPT_EFFECT = "sentinel: lesson prompt section";
const SETTINGS_UPDATED_EVENT = "settings/document-updated";
const DIGEST_COMMAND_EFFECT = "sentinel: lessons-digest command";
const DECAY_EFFECT = "sentinel: lesson decay timer";
const PRE_STEP_MISSING = "必须挂上 pre-step 监听器";

const dbCtl = vi.hoisted((): { open: (() => unknown) | null } => ({ open: null }));

vi.mock("../../lib/lessons/lesson-db.ts", () => ({
  LessonDb: {
    open: (): unknown => (dbCtl.open === null ? null : dbCtl.open()),
  },
}));

type DigestModule = typeof import("../../lib/lessons/digest.ts");

const DIGEST_MODULE = vi.hoisted(() => "../../lib/lessons/digest.ts");

const digestCtl = vi.hoisted((): { run: DigestModule["runDigest"] | null } => ({ run: null }));

vi.mock(DIGEST_MODULE, async (): Promise<DigestModule> => {
  const actual = await vi.importActual<DigestModule>(DIGEST_MODULE);
  return {
    ...actual,
    runDigest: (...args: Parameters<DigestModule["runDigest"]>) =>
      digestCtl.run === null ? actual.runDigest(...args) : digestCtl.run(...args),
  };
});

interface EffectRecord {
  readonly label: string;
  readonly factory: () => LessonsDisposer;
}

interface HostRig {
  readonly host: LessonsHost;
  readonly listeners: Map<string, ((...args: unknown[]) => unknown)[]>;
  readonly effects: EffectRecord[];
  readonly provided: Map<string, unknown>;
  readonly services: Map<string, unknown>;
}

interface HostOptions {
  readonly on?: boolean;
  readonly effect?: boolean;
  readonly provide?: boolean;
  readonly get?: boolean;
  readonly services?: Record<string, unknown>;
  /** `provide` 交回非撤除器，模拟宿主没给可撤销的登记。 */
  readonly provideNondisposable?: boolean;
  /** `provide` 模拟 cordis 的同名冲突；给了 `existingOnThrow` 就顺便把对方写进服务表。 */
  readonly provideThrows?: boolean;
  readonly existingOnThrow?: unknown;
}

const OBSERVE_BOOM = "observe boom";
const DISPOSE_BOOM = "dispose boom";
const ASSISTANT_MESSAGE = "assistant/message";

interface SessionQueryRig {
  readonly service: Record<string, unknown>;
  readonly disposed: { count: number };
  readonly observeCalls: unknown[][];
  readonly readCalls: unknown[][];
}

function sessionQueryRigOf(
  options: { events?: readonly unknown[]; throws?: boolean; raw?: unknown } = {},
): SessionQueryRig {
  const disposed = { count: 0 };
  const observeCalls: unknown[][] = [];
  const readCalls: unknown[][] = [];
  const service: Record<string, unknown> = {
    observeSession: (...args: unknown[]): unknown => {
      observeCalls.push(args);
      if (options.throws === true) {
        return Promise.reject(new Error(OBSERVE_BOOM));
      }
      if (options.raw !== undefined) {
        return Promise.resolve(options.raw);
      }
      const observation: Record<string, unknown> = {
        data: {
          readEvents: async (...readArgs: unknown[]): Promise<unknown> => {
            readCalls.push(readArgs);
            return options.events ?? [];
          },
        },
        [Symbol.dispose]: (): void => {
          disposed.count += 1;
        },
      };
      return Promise.resolve(observation);
    },
  };
  return { service, disposed, observeCalls, readCalls };
}

function rigOf(options: HostOptions = {}): HostRig {
  const listeners = new Map<string, ((...args: unknown[]) => unknown)[]>();
  const effects: EffectRecord[] = [];
  const provided = new Map<string, unknown>();
  const services = new Map<string, unknown>(Object.entries(options.services ?? {}));
  if (services.has("commands") && !services.has("sessionQuery")) {
    services.set("sessionQuery", sessionQueryRigOf().service);
  }
  const on = (event: string, listener: (...args: unknown[]) => unknown): (() => void) => {
    const bucket = listeners.get(event);
    if (bucket === undefined) {
      listeners.set(event, [listener]);
    } else {
      bucket.push(listener);
    }
    return (): void => {
      const current = listeners.get(event);
      if (current === undefined) {
        return;
      }
      const at = current.indexOf(listener);
      if (at !== -1) {
        current.splice(at, 1);
      }
    };
  };
  const effect = (factory: () => LessonsDisposer, label: string): void => {
    effects.push({ label, factory });
  };
  const provide = (name: string, value: unknown): unknown => {
    if (options.provideThrows === true) {
      if (options.existingOnThrow !== undefined) {
        services.set(name, options.existingOnThrow);
      }
      throw new Error("already provided");
    }
    provided.set(name, value);
    return options.provideNondisposable === true
      ? undefined
      : (): void => {
          provided.delete(name);
        };
  };
  const host: LessonsHost = {
    ...(options.get === false ? {} : { get: (name: string): unknown => services.get(name) }),
    ...(options.on === false ? {} : { on }),
    ...(options.effect === false ? {} : { effect }),
    ...(options.provide === false ? {} : { provide }),
  };
  return { host, listeners, effects, provided, services };
}

interface DepsRig {
  readonly deps: LessonsDeps;
  readonly armed: number[];
  readonly injected: number[];
  readonly services: string[];
  readonly values: unknown[];
}

function depsOf(settings: SentinelSettings = BUILTIN_BASE): DepsRig {
  const armed: number[] = [];
  const injected: number[] = [];
  const services: string[] = [];
  const values: unknown[] = [];
  const deps: LessonsDeps = {
    config: (): SentinelSettings => settings,
    messages: () => LESSON_MESSAGES.zh,
    noteLessons: (count: number, injectedCount: number): void => {
      armed.push(count);
      injected.push(injectedCount);
    },
    noteService: (name: string, value: unknown): void => {
      services.push(name);
      values.push(value);
    },
  };
  return { deps, armed, injected, services, values };
}

function readOf(target: unknown, key: string): unknown {
  if ((typeof target !== "object" || target === null) && typeof target !== "function") {
    return MISSING;
  }
  return Reflect.get(target, key);
}

function callOf(target: unknown, key: string, ...args: unknown[]): unknown {
  const method = readOf(target, key);
  assert.ok(typeof method === "function", `${key} 应当是可调用的`);
  return Reflect.apply(method, undefined, args);
}

function effectOf(rig: HostRig, label: string): EffectRecord {
  const found = rig.effects.find((entry) => entry.label === label);
  assert.ok(found !== undefined, `没有登记效果：${label}`);
  return found;
}

async function mountOf(rig: HostRig, label: string): Promise<LessonsDisposer> {
  return effectOf(rig, label).factory();
}

async function flush(): Promise<void> {
  await sleep(0);
  await sleep(0);
}

function settingsOf(overrides: Partial<SentinelSettings> = {}): SentinelSettings {
  return { ...BUILTIN_BASE, ...overrides };
}

describe("lib/lessons/wire 的落点与可调项", () => {
  it("落库与流水落在 DSH_HOME 的两条数据线下", () => {
    const home = process.env["DSH_HOME"];
    assert.ok(home !== undefined, "setup-home 必须先把 DSH_HOME 指到临时目录");
    const paths = lessonPaths();
    assert.equal(paths.db, path.join(home, "data", "sentinel", "lessons.db"));
    assert.equal(paths.jsonl, path.join(home, "cache", "sentinel", "lessons.jsonl"));
  });

  it("八项可调值按设置键直映", () => {
    const settings = settingsOf({
      lessonsPromoteThreshold: 11,
      lessonsDemoteThreshold: 12,
      lessonsDemoteMinSamples: 13,
      lessonsDemoteRatio: 0.14,
      lessonsDecayDays: 15,
      lessonsReviveThreshold: 16,
      lessonsMaxLessonsBytes: 17,
      lessonsMaxStatementChars: 18,
    });
    assert.deepEqual(tunablesOf(settings), {
      promoteThreshold: 11,
      demoteThreshold: 12,
      demoteMinSamples: 13,
      demoteRatio: 0.14,
      decayDays: 15,
      reviveThreshold: 16,
      maxLessonsBytes: 17,
      maxStatementChars: 18,
    });
  });
});

describe("lib/lessons/wire 的装配面", () => {
  it("on、effect 与 provide 全缺时照样装配完毕", () => {
    const rig = rigOf({ on: false, effect: false, provide: false });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    assert.equal(rig.effects.length, 0);
    assert.equal(rig.provided.size, 0);
    assert.equal(deps.services.length, 0);
    assert.equal(deps.armed.length, 0);
  });

  it("交付 lessonLoop 服务、登记撤除器并交出三段效果", () => {
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    assert.equal(rig.provided.has("lessonLoop"), true);
    assert.deepEqual(deps.services, ["lessonLoop"]);
    assert.deepEqual(
      rig.effects.map((entry) => entry.label),
      [SERVICE_EFFECT, SESSION_EVENTS_EFFECT, SETTLE_EFFECT, RECOVERY_EFFECT],
    );
  });

  it("已有 lessonLoop 时保留对方服务，不改写成自己的", () => {
    const existing = { report: (): unknown => ({ ok: true }) };
    const rig = rigOf({ services: { lessonLoop: existing } });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    assert.equal(rig.services.get("lessonLoop"), existing);
    assert.equal(rig.provided.has("lessonLoop"), false);
    assert.deepEqual(deps.services, []);
    assert.deepEqual(
      rig.effects.map((entry) => entry.label),
      [SESSION_EVENTS_EFFECT, SETTLE_EFFECT, RECOVERY_EFFECT],
    );
  });

  it("provide 同名抛错但读得到已有服务时保留对方", () => {
    const existing = { report: (): unknown => ({ ok: true }) };
    const rig = rigOf({ provideThrows: true, existingOnThrow: existing });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    assert.equal(rig.services.get("lessonLoop"), existing);
    assert.equal(rig.provided.has("lessonLoop"), false);
    assert.deepEqual(deps.services, []);
    assert.equal(
      loggedText().includes("lessonLoop already provided; leaving the existing service untouched"),
      true,
    );
  });

  it("provide 同名抛错且读不到已有服务时原样上抛", () => {
    const rig = rigOf({ provideThrows: true });
    const deps = depsOf();
    assert.throws(() => {
      wireLessons(rig.host, deps.deps);
    }, /already provided/u);
  });

  it("provide 缺位时只留结算与回收两段效果", () => {
    const rig = rigOf({ provide: false });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    assert.equal(rig.provided.size, 0);
    assert.deepEqual(deps.services, []);
    assert.deepEqual(
      rig.effects.map((entry) => entry.label),
      [SESSION_EVENTS_EFFECT, SETTLE_EFFECT, RECOVERY_EFFECT],
    );
  });

  it("provide 不回撤除器时服务留在提供面并告警", () => {
    const rig = rigOf({ provideNondisposable: true });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    assert.equal(rig.provided.has("lessonLoop"), true);
    assert.deepEqual(deps.services, ["lessonLoop"]);
    assert.deepEqual(
      rig.effects.map((entry) => entry.label),
      [SESSION_EVENTS_EFFECT, SETTLE_EFFECT, RECOVERY_EFFECT],
    );
    assert.equal(
      loggedText().includes("lessonLoop service registration returned no disposer"),
      true,
    );
  });

  it("宿主没有 effect 面时服务登记后告警但不抛", () => {
    const rig = rigOf({ effect: false });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    assert.equal(rig.provided.has("lessonLoop"), true);
    assert.deepEqual(deps.services, ["lessonLoop"]);
    assert.equal(
      loggedText().includes("lessonLoop service registered without an effect hook"),
      true,
    );
  });

  it("结算撤除器在空记录上照常收工", async () => {
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const dispose = await mountOf(rig, SETTLE_EFFECT);
    await dispose();
    assert.equal(rig.provided.has("lessonLoop"), true);
  });

  it("回收撤除器在空记录上照常收工", async () => {
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const dispose = await mountOf(rig, RECOVERY_EFFECT);
    await dispose();
    await flush();
    assert.equal(deps.services.length, 1);
  });

  it("服务撤除器从提供面摘下服务", async () => {
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const dispose = await mountOf(rig, SERVICE_EFFECT);
    void dispose();
    assert.equal(rig.provided.has("lessonLoop"), false);
  });
});

describe("lib/lessons/wire 的服务面", () => {
  it("revision 与 stats 读的是同一份记录", () => {
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const [service] = deps.values;
    assert.equal(callOf(service, "revision"), 0);
    const stats = callOf(service, "stats");
    assert.ok(typeof stats === "object" && stats !== null, "stats 必须是对象");
    assert.equal(readOf(stats, "lessonsCount"), 0);
    assert.deepEqual(callOf(service, "rules"), []);
    assert.deepEqual(callOf(service, "recentLessons"), []);
  });

  it("report 在 lessonsReportEnabled 关闭时明确拒绝", async () => {
    const rig = rigOf();
    const deps = depsOf(settingsOf({ lessonsReportEnabled: false }));
    wireLessons(rig.host, deps.deps);
    const receipt = await callOf(deps.values[0], "report", {
      category: CATEGORY,
      signature: SIGNATURE,
    });
    assert.deepEqual(receipt, { ok: false, reason: "disabled" });
  });

  it("report 缺 category 或 signature 时按错误回执收场", async () => {
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const [service] = deps.values;
    assert.deepEqual(await callOf(service, "report", { signature: SIGNATURE }), {
      ok: false,
      reason: "error",
    });
    assert.deepEqual(await callOf(service, "report", { category: 1, signature: SIGNATURE }), {
      ok: false,
      reason: "error",
    });
  });

  it("没有数据库时 report 把流水写进 JSONL，recentLessons 与 stats 读得到", async () => {
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const [service] = deps.values;
    const receipt = await callOf(service, "report", {
      category: CATEGORY,
      signature: "src/App.ts",
      detail: "改文件之前没有先检索",
    });
    assert.ok(typeof receipt === "object" && receipt !== null, "report 必须回执");
    const recent = callOf(service, "recentLessons");
    assert.ok(Array.isArray(recent), "recentLessons 必须回数组");
    assert.equal(recent.length, 1);
    const stats = callOf(service, "stats");
    assert.ok(typeof stats === "object" && stats !== null, "stats 必须是对象");
    assert.equal(readOf(stats, "lessonsCount"), 1);
  });

  it("recentLessons 的 limit 只取末尾若干条", async () => {
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const [service] = deps.values;
    await Promise.all(
      ["a", "b", "c"].map((signature) =>
        callOf(service, "report", { category: CATEGORY, signature }),
      ),
    );
    const recent = callOf(service, "recentLessons", undefined, 2);
    assert.ok(Array.isArray(recent), "recentLessons 必须回数组");
    assert.equal(recent.length, 2);
  });

  it("pass 在开关打开时收下遵守、缺签名时拒绝", () => {
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const [service] = deps.values;
    assert.deepEqual(callOf(service, "pass", { category: CATEGORY, signature: SIGNATURE }), {
      ok: true,
    });
    assert.deepEqual(callOf(service, "pass", { signature: SIGNATURE }), { ok: false });
  });

  it("pass 在 lessonsEnabled 关闭时直接拒绝", () => {
    const rig = rigOf();
    const deps = depsOf(settingsOf({ lessonsEnabled: false }));
    wireLessons(rig.host, deps.deps);
    assert.deepEqual(callOf(deps.values[0], "pass", { category: CATEGORY, signature: SIGNATURE }), {
      ok: false,
    });
  });
});

const STABLE_SIGNATURE = "edit-before-factgate";
const SESSION_ID = "s1";
const SECOND_SESSION = "s2";
const PROJECT = "default";
const NOW = 1_700_000_000_000;
const TEXT_BLOCK = "text";
const USER_MESSAGE_TYPE = "user/message";
const SESSION_DISPOSED = "session/disposed";
const AGENT_PRE_STEP = "agent/pre-step";
const LOAD_BOOM = "load boom";
const SAVE_BOOM = "save boom";
const PENDING_BOOM = "pending boom";
const SETTLE_BOOM = "settle boom";

interface FakeLedgerRow {
  readonly sessionId: string;
  readonly project: string;
  readonly violated: readonly string[];
  readonly passed: readonly string[];
}

type SaveReply = "persisted" | "rejected" | "conflict" | "consumed";

interface SettlementRecord {
  readonly sessionId: string;
  readonly project: string;
  readonly violated: readonly string[];
  readonly passed: readonly string[];
  readonly countExposure: boolean;
}

interface DbRig {
  db: Record<string, unknown>;
  readonly records: LessonRecord[];
  readonly saved: RuleCard[][];
  readonly notes: string[];
  readonly settlements: SettlementRecord[];
  readonly closeCount: { value: number };
  cards: RuleCard[];
  usable: boolean;
  loadThrows: boolean;
  saveThrows: boolean;
  load: number;
  saveReplies: SaveReply[];
  revision: number;
  pending: FakeLedgerRow[];
  ledgerRows: FakeLedgerRow[];
  pendingAllThrows: boolean;
}

function dbRigOf(
  options: {
    cards?: readonly RuleCard[];
    usable?: boolean;
    pending?: readonly FakeLedgerRow[];
    ledgerRows?: readonly FakeLedgerRow[];
  } = {},
): DbRig {
  const rig: DbRig = {
    db: {},
    records: [],
    saved: [],
    notes: [],
    settlements: [],
    closeCount: { value: 0 },
    cards: [...(options.cards ?? [])],
    usable: options.usable ?? true,
    loadThrows: false,
    saveThrows: false,
    load: 0,
    saveReplies: [],
    revision: 1,
    pending: [...(options.pending ?? [])],
    ledgerRows: [...(options.ledgerRows ?? [])],
    pendingAllThrows: false,
  };
  rig.db = {
    rules: {
      load: (): unknown => {
        rig.load += 1;
        if (rig.loadThrows) {
          throw new Error(LOAD_BOOM);
        }
        return {
          revision: rig.revision,
          cards: rig.cards.map((card) => ({ ...card })),
          usable: rig.usable,
        };
      },
      save: (
        cards: readonly RuleCard[],
        revision: number,
        onPersisted?: () => void,
      ): Promise<SaveReply> => {
        rig.saved.push(cards.map((card) => ({ ...card })));
        if (rig.saveThrows) {
          return Promise.reject(new Error(SAVE_BOOM));
        }
        const reply = rig.saveReplies.shift() ?? "persisted";
        if (reply === "persisted") {
          rig.cards = cards.map((card) => ({ ...card }));
          rig.revision = revision + 1;
          onPersisted?.();
        }
        return Promise.resolve(reply);
      },
    },
    lessons: {
      append: (record: LessonRecord): void => {
        rig.records.push(record);
      },
      recent: (project?: string, limit?: number): readonly LessonRecord[] => {
        const scoped =
          project === undefined
            ? rig.records
            : rig.records.filter((record) => record.project === project);
        return limit === undefined || limit <= 0 ? scoped : scoped.slice(-limit);
      },
      count: (): number => rig.records.length,
    },
    noteLedger: (_sessionId: string, _project: string, kind: string, ruleId: string): void => {
      rig.notes.push(`${kind}:${ruleId}`);
    },
    settleLedgerNow: (
      sessionId: string,
      project: string,
      payload: { readonly violated: readonly string[]; readonly passed: readonly string[] },
      countExposure: boolean,
    ): void => {
      rig.settlements.push({
        sessionId,
        project,
        violated: payload.violated,
        passed: payload.passed,
        countExposure,
      });
      rig.pending = rig.pending.filter(
        (row) => row.sessionId !== sessionId || row.project !== project,
      );
      rig.ledgerRows = rig.ledgerRows.map((row) =>
        row.sessionId === sessionId && row.project === project
          ? { ...row, violated: [], passed: [] }
          : row,
      );
    },
    ledgerRow: (sessionId: string, project: string): FakeLedgerRow | null =>
      rig.ledgerRows.find((row) => row.sessionId === sessionId && row.project === project) ?? null,
    pendingLedger: (sessionId: string): readonly FakeLedgerRow[] =>
      rig.pending.filter((row) => row.sessionId === sessionId),
    pendingLedgerAll: (): readonly FakeLedgerRow[] => {
      if (rig.pendingAllThrows) {
        throw new Error(PENDING_BOOM);
      }
      return rig.pending;
    },
    revision: (): number => rig.revision,
    close: (): void => {
      rig.closeCount.value += 1;
    },
  };
  return rig;
}

function cardOf(overrides: Partial<RuleCard> = {}): RuleCard {
  return {
    id: "rule-1",
    project: PROJECT,
    category: CATEGORY,
    signature: STABLE_SIGNATURE,
    statement: "编辑之前先取证",
    status: "armed",
    createdAt: NOW,
    updatedAt: NOW,
    armedAt: NOW,
    occurrences: 1,
    sources: ["manual"],
    violation: 0,
    suppressed: 0,
    samples: 0,
    recurrences: 0,
    evidence: [],
    origin: "manual",
    ...overrides,
  };
}

interface AgentRig {
  readonly agent: Record<string, unknown>;
}

function agentRigOf(
  options: {
    id?: string;
    header?: unknown;
    surface?: unknown;
    model?: unknown;
  } = {},
): AgentRig {
  const session: Record<string, unknown> = {
    id: options.id ?? SESSION_ID,
    header: options.header,
    ...(options.surface === undefined ? {} : { surface: options.surface }),
  };
  const agent: Record<string, unknown> = {
    session,
    ...(options.model === undefined ? {} : { model: options.model }),
  };
  return { agent };
}

function injectedText(message: unknown): string {
  const content = readOf(message, "content");
  const blocks: unknown[] = Array.isArray(content) ? content : [];
  const parts: string[] = [];
  for (const block of blocks) {
    const text = readOf(block, TEXT_BLOCK);
    if (typeof text === "string") {
      parts.push(text);
    }
  }
  return parts.join("\n");
}

function digestMessageEvent(seq: number, text: string): Record<string, unknown> {
  return {
    type: USER_MESSAGE_TYPE,
    seq,
    time: NOW,
    data: {
      source: { kind: LESSON_SOURCE_KIND, form: "instructions" },
      content: [{ type: TEXT_BLOCK, text }],
    },
  };
}

async function emit(rig: HostRig, event: string, ...args: unknown[]): Promise<void> {
  const listeners = rig.listeners.get(event) ?? [];
  await Promise.all(listeners.map(async (listener) => listener(...args)));
}

interface PreStepOptions {
  readonly messages?: readonly unknown[];
  readonly step?: number;
  readonly turn?: number;
  readonly aborted?: boolean;
  readonly nextOverrides?: () => Promise<unknown>;
}

interface StepDecisionRig {
  readonly kind?: unknown;
  readonly messages?: unknown[];
  readonly startsRequestSeries?: unknown;
}

/** 按宿主 waterfall 的调用链跑一遍 `agent/pre-step`：外层监听器包住内层 next。 */
async function preStepOf(
  rig: HostRig,
  agent: unknown,
  options: PreStepOptions = {},
): Promise<StepDecisionRig> {
  const claimed = [...(options.messages ?? [])];
  const signal = new AbortController();
  if (options.aborted === true) {
    signal.abort();
  }
  const payload = {
    agent,
    messages: claimed,
    turn: options.turn ?? 1,
    step: options.step ?? 1,
    signal: signal.signal,
  };
  let chain: () => Promise<unknown> =
    options.nextOverrides ??
    ((): Promise<unknown> => Promise.resolve({ kind: "enter", messages: claimed }));
  for (const listener of (rig.listeners.get(AGENT_PRE_STEP) ?? []).toReversed()) {
    const inner = chain;
    chain = (): Promise<unknown> => Promise.resolve(listener(payload, inner));
  }
  const decision: unknown = await chain();
  return isRecord(decision) ? decision : {};
}

/** 决策里本包来源的消息：判注入只看这一种 source.kind。 */
function lessonMessagesOf(decision: StepDecisionRig): unknown[] {
  const messages = decision.messages ?? [];
  return messages.filter((message) => {
    if (!isRecord(message)) {
      return false;
    }
    const { source } = message;
    return isRecord(source) && source["kind"] === LESSON_SOURCE_KIND;
  });
}

function serviceFrom(deps: DepsRig): unknown {
  const [service] = deps.values;
  assert.ok(service !== undefined, "装配必须交出 lessonLoop 服务");
  return service;
}

interface PromptRig {
  readonly service: Record<string, unknown>;
  readonly definitions: Readonly<Record<string, unknown>>[];
  readonly disposed: { count: number };
}

function promptRigOf(
  options: { dispose?: boolean; throwOnMount?: number; disposeThrows?: boolean } = {},
): PromptRig {
  const definitions: Readonly<Record<string, unknown>>[] = [];
  const disposed = { count: 0 };
  let attempts = 0;
  const service: Record<string, unknown> = {
    section: (definition: Readonly<Record<string, unknown>>): unknown => {
      attempts += 1;
      if (attempts === options.throwOnMount) {
        throw new Error("mount boom");
      }
      definitions.push(definition);
      return options.dispose === false
        ? undefined
        : (): void => {
            disposed.count += 1;
            if (options.disposeThrows === true) {
              throw new Error(DISPOSE_BOOM);
            }
          };
    },
  };
  return { service, definitions, disposed };
}

interface TimerRig {
  readonly service: Record<string, unknown>;
  readonly callbacks: (() => void)[];
  readonly delays: number[];
  readonly disposed: { count: number };
}

function timerRigOf(options: { dispose?: boolean; throws?: boolean } = {}): TimerRig {
  const callbacks: (() => void)[] = [];
  const delays: number[] = [];
  const disposed = { count: 0 };
  const service: Record<string, unknown> = {
    timeout: (callback: () => void, delayMs: number): unknown => {
      if (options.throws === true) {
        throw new Error("timer boom");
      }
      callbacks.push(callback);
      delays.push(delayMs);
      return options.dispose === false
        ? undefined
        : (): void => {
            disposed.count += 1;
          };
    },
  };
  return { service, callbacks, delays, disposed };
}

interface CommandRig {
  readonly service: Record<string, unknown>;
  readonly definitions: Readonly<Record<string, unknown>>[];
  readonly disposed: { count: number };
}

function commandRigOf(options: { dispose?: boolean } = {}): CommandRig {
  const definitions: Readonly<Record<string, unknown>>[] = [];
  const disposed = { count: 0 };
  const service: Record<string, unknown> = {
    register: (definition: Readonly<Record<string, unknown>>): unknown => {
      definitions.push(definition);
      return options.dispose === false
        ? undefined
        : (): void => {
            disposed.count += 1;
          };
    },
  };
  return { service, definitions, disposed };
}

function llmRigOf(frames: readonly unknown[]): Record<string, unknown> {
  return {
    stream: (): unknown => ({
      async *[Symbol.asyncIterator]() {
        for (const frame of frames) {
          yield frame;
        }
      },
    }),
  };
}

function llmRawOf(raw: unknown): Record<string, unknown> {
  return { stream: (): unknown => raw };
}

function firstDefinitionOf(
  definitions: readonly Readonly<Record<string, unknown>>[],
): Readonly<Record<string, unknown>> {
  const [definition] = definitions;
  assert.ok(definition !== undefined, "必须注册一次");
  return definition;
}

function textReaderOf(definition: Readonly<Record<string, unknown>>): () => unknown {
  const { text } = definition;
  assert.ok(typeof text === "function", "常驻段必须给 text");
  return (): unknown => Reflect.apply(text, definition, []);
}

async function commandReplyOf(
  rig: CommandRig,
  invocation: unknown,
): Promise<Readonly<Record<string, unknown>>> {
  const definition = firstDefinitionOf(rig.definitions);
  const { handler } = definition;
  assert.ok(typeof handler === "function", "命令必须给 handler");
  const reply: unknown = await Reflect.apply(handler, definition, [invocation]);
  assert.ok(isRecord(reply), "命令必须回对象");
  return reply;
}

function digestResultOf(overrides: Partial<DigestResult> = {}): DigestResult {
  return { project: PROJECT, feedbackCount: 0, created: [], dropped: [], raw: "", ...overrides };
}

function createdRuleOf(overrides: Partial<DigestCreatedRule> = {}): DigestCreatedRule {
  return { category: CATEGORY, signature: "sig-1", statement: "先读再改", ...overrides };
}

describe("lib/lessons/wire 的会话清算", () => {
  it("会话销毁时按项目落定待结清的行并计一次暴露", async () => {
    const row: FakeLedgerRow = {
      sessionId: SESSION_ID,
      project: PROJECT,
      violated: ["rule-1"],
      passed: [],
    };
    const db = dbRigOf({ cards: [cardOf()], pending: [row], ledgerRows: [row] });
    dbCtl.open = () => db.db;
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    await emit(rig, SESSION_DISPOSED, { id: SESSION_ID });
    await flush();
    assert.equal(db.settlements.length, 1);
    const [settled] = db.settlements;
    assert.ok(settled !== undefined, "必须落定一笔");
    assert.equal(settled.sessionId, SESSION_ID);
    assert.equal(settled.project, PROJECT);
    assert.deepEqual(settled.violated, ["rule-1"]);
    assert.deepEqual(settled.passed, []);
    assert.equal(settled.countExposure, true);
    assert.equal(db.saved.length, 0, "整场只有违规时没有要写回的计数");
  });

  it("已结算会话不再重建桶，重复销毁也不重复落定", async () => {
    const row: FakeLedgerRow = {
      sessionId: SESSION_ID,
      project: PROJECT,
      violated: ["rule-1"],
      passed: [],
    };
    const db = dbRigOf({ cards: [cardOf()], pending: [row], ledgerRows: [row] });
    dbCtl.open = () => db.db;
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    await emit(rig, SESSION_DISPOSED, { id: SESSION_ID });
    await flush();
    assert.equal(db.settlements.length, 1);
    const receipt = await callOf(serviceFrom(deps), "report", {
      category: CATEGORY,
      signature: SIGNATURE,
      sessionId: SESSION_ID,
    });
    assert.equal(readOf(receipt, "ok"), true);
    assert.equal(db.notes.length, 0, "已结算会话不再重建在场桶");
    assert.deepEqual(
      callOf(serviceFrom(deps), "pass", {
        category: CATEGORY,
        signature: SIGNATURE,
        sessionId: SESSION_ID,
      }),
      { ok: true },
    );
    assert.equal(db.notes.length, 0, "已结算会话也不再记遵守");
    await emit(rig, SESSION_DISPOSED, { id: SESSION_ID });
    await flush();
    assert.equal(db.settlements.length, 1, "同一会话只落定一次");
  });

  it("没有可计卡片的记录行也结清，空行只认领", async () => {
    const row: FakeLedgerRow = {
      sessionId: SESSION_ID,
      project: PROJECT,
      violated: ["ghost"],
      passed: [],
    };
    const db = dbRigOf({ cards: [], pending: [row], ledgerRows: [row] });
    dbCtl.open = () => db.db;
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    await emit(rig, SESSION_DISPOSED, { id: SESSION_ID });
    await flush();
    assert.equal(db.settlements.length, 1, "队列里的违规已在申报时计过，结束只取走队列");
    assert.deepEqual(db.settlements[0]?.violated, ["ghost"]);
    const emptyRow: FakeLedgerRow = {
      sessionId: SECOND_SESSION,
      project: PROJECT,
      violated: [],
      passed: [],
    };
    db.pending = [emptyRow];
    db.ledgerRows = [emptyRow];
    await emit(rig, SESSION_DISPOSED, { id: SECOND_SESSION });
    await flush();
    assert.equal(db.settlements.length, 1, "空行只认领不落定");
  });

  it("卸载结束先把在场桶结算再关库", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    await callOf(serviceFrom(deps), "report", {
      category: CATEGORY,
      signature: SIGNATURE,
      sessionId: SESSION_ID,
    });
    const dispose = await mountOf(rig, SETTLE_EFFECT);
    await dispose();
    assert.equal(db.settlements.length, 1);
    const [settled] = db.settlements;
    assert.ok(settled !== undefined);
    assert.equal(settled.countExposure, true);
    assert.equal(db.closeCount.value, 1, "库必须在结算之后关闭");
  });

  it("启动补算在加载时跑一次，卸下时不再重复读库", async () => {
    const first: FakeLedgerRow = {
      sessionId: SESSION_ID,
      project: PROJECT,
      violated: [],
      passed: ["rule-1"],
    };
    const second: FakeLedgerRow = {
      sessionId: SECOND_SESSION,
      project: PROJECT,
      violated: [],
      passed: ["rule-1"],
    };
    const db = dbRigOf({
      cards: [cardOf()],
      pending: [first, { ...first }, second],
      ledgerRows: [first, second],
    });
    dbCtl.open = () => db.db;
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    const dispose = await mountOf(rig, RECOVERY_EFFECT);
    await flush();
    assert.equal(db.settlements.length, 2, "同一会话的多行只补一次");
    assert.deepEqual(
      db.settlements.map((entry) => entry.countExposure),
      [false, false],
    );
    await dispose();
    await flush();
    assert.equal(db.settlements.length, 2, "卸载不能把同一份记录再补一遍");
  });
});

describe("lib/lessons/wire 的上报面", () => {
  it("上报命中武装卡时记违规并写记录", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const receipt = await callOf(serviceFrom(deps), "report", {
      category: CATEGORY,
      signature: SIGNATURE,
      sessionId: SESSION_ID,
    });
    assert.equal(readOf(receipt, "ok"), true);
    assert.equal(readOf(readOf(receipt, "violationOf"), "id"), "rule-1");
    assert.deepEqual(db.notes, ["violated:rule-1"]);
  });

  it("上报把目录、证据与会话一并交给存储", async () => {
    const db = dbRigOf();
    dbCtl.open = () => db.db;
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const receipt = await callOf(serviceFrom(deps), "report", {
      category: CATEGORY,
      signature: SIGNATURE,
      sessionId: SESSION_ID,
      cwd: PROJECT,
      detail: "带上下文的申报",
      evidence: { paths: ["src/a.ts"] },
    });
    assert.equal(readOf(receipt, "ok"), true);
    assert.equal(db.records.length, 1);
    const [record] = db.records;
    assert.ok(record !== undefined, "申报必须落库");
    assert.equal(record.cwd, PROJECT);
    assert.deepEqual(record.evidence, { paths: ["src/a.ts"] });
  });

  it("pass 命中武装卡时记遵守", () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    assert.deepEqual(
      callOf(serviceFrom(deps), "pass", {
        category: CATEGORY,
        signature: SIGNATURE,
        sessionId: SESSION_ID,
      }),
      { ok: true },
    );
    assert.deepEqual(db.notes, ["passed:rule-1"]);
  });

  it("库不可信时流水只落一次，换签名才再落", async () => {
    const db = dbRigOf({ usable: false });
    dbCtl.open = () => db.db;
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const service = serviceFrom(deps);
    const first = await callOf(service, "report", { category: CATEGORY, signature: SIGNATURE });
    assert.equal(readOf(first, "ok"), false);
    assert.equal(readOf(first, "reason"), PERSIST_FAILED);
    const second = await callOf(service, "report", { category: CATEGORY, signature: SIGNATURE });
    assert.equal(readOf(second, "reason"), PERSIST_FAILED);
    assert.equal(db.records.length, 1, "同一条失败重试不重复进流水");
    await callOf(service, "report", { category: CATEGORY, signature: "sig-2" });
    assert.equal(db.records.length, 2, "换了签名就是另一条经验");
  });

  it("保存冲突时重读重试，成功后才回执", async () => {
    const db = dbRigOf();
    db.saveReplies = ["conflict", "persisted"];
    dbCtl.open = () => db.db;
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const service = serviceFrom(deps);
    const receipt = await callOf(service, "report", { category: CATEGORY, signature: SIGNATURE });
    assert.equal(readOf(receipt, "ok"), true);
    assert.equal(db.saved.length, 2);
    assert.equal(db.revision, 2);
    assert.equal(callOf(service, "revision"), 2);
  });

  it("冲突用尽时按持久化失败回执", async () => {
    const db = dbRigOf();
    db.saveReplies = ["conflict", "conflict", "conflict"];
    dbCtl.open = () => db.db;
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const receipt = await callOf(serviceFrom(deps), "report", {
      category: CATEGORY,
      signature: SIGNATURE,
    });
    assert.equal(readOf(receipt, "ok"), false);
    assert.equal(readOf(receipt, "reason"), PERSIST_FAILED);
    assert.equal(db.saved.length, 3);
  });

  it("保存抛错时按错误回执", async () => {
    const db = dbRigOf();
    db.saveThrows = true;
    dbCtl.open = () => db.db;
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const receipt = await callOf(serviceFrom(deps), "report", {
      category: CATEGORY,
      signature: SIGNATURE,
    });
    assert.deepEqual(receipt, { ok: false, reason: "error" });
  });

  it("规则页的读法原样转到存储", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const rig = rigOf();
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const service = serviceFrom(deps);
    assert.equal(await callOf(service, "ruleAction", "missing", "arm"), "not-found");
    assert.equal(callOf(service, "ruleDetail", "missing"), null);
    const detail = callOf(service, "ruleDetail", "rule-1");
    assert.ok(Array.isArray(readOf(detail, "evidence")));
    const rules = callOf(service, "rules");
    assert.ok(Array.isArray(rules));
    assert.equal(rules.length, 1);
    const recent = callOf(service, "recentLessons");
    assert.ok(Array.isArray(recent));
    assert.equal(recent.length, 0);
    assert.equal(typeof callOf(service, "isUndeterminable", cardOf()), "boolean");
  });
});

describe("foldCwd：按工作目录变更事件折叠", () => {
  it("跳过非变更事件，变更事件缺目录时保留前一个目录", () => {
    // type-escape: 事件形状只是折叠输入，替身只提供 type/data 两位。
    const events = [
      { type: ASSISTANT_MESSAGE, seq: 1, time: NOW, data: {} },
      { type: WORKSPACE_CHANGE, seq: 2, time: NOW, data: { cwd: "/a" } },
      { type: WORKSPACE_CHANGE, seq: 3, time: NOW, data: {} },
    ] as unknown as Parameters<typeof foldCwd>[1];
    assert.equal(foldCwd("/start", events), "/a");
    assert.equal(foldCwd(undefined, events), "/a");
  });
});

describe("lib/lessons/wire 的规则注入", () => {
  it("根会话每回合第一步注入武装规则并记下条数", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const query = sessionQueryRigOf();
    const rig = rigOf({ services: { sessionQuery: query.service } });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const agent = agentRigOf();
    const claimed = {
      role: "user",
      source: { kind: "user" },
      content: [{ type: TEXT_BLOCK, text: "开门" }],
    };
    const decision = await preStepOf(rig, agent.agent, { messages: [claimed] });
    assert.equal(decision.kind, "enter");
    const [message] = lessonMessagesOf(decision);
    assert.ok(message !== undefined, "本回合必须多一条本包来源的摘要消息");
    assert.equal(decision.messages?.length, 2, "原先进入本步的消息要原样保留");
    assert.deepEqual((decision.messages ?? [])[0], claimed);
    assert.ok(injectedText(message).includes("编辑之前先取证"), "摘要要带上规则正文");
    assert.deepEqual(deps.armed, [1]);
    assert.deepEqual(deps.injected, [1]);
    assert.equal(query.disposed.count, 1);
  });

  it("每回合第一步都注入，不再按摘要未变化跳过", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const first = sessionQueryRigOf();
    const rig = rigOf({ services: { sessionQuery: first.service } });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const agent = agentRigOf();
    const one = await preStepOf(rig, agent.agent);
    const [message] = lessonMessagesOf(one);
    assert.ok(message !== undefined);
    const digest = injectedText(message);
    const replay = sessionQueryRigOf({ events: [digestMessageEvent(1, digest)] });
    rig.services.set("sessionQuery", replay.service);
    const again = agentRigOf({ surface: { nodes: [1] } });
    const two = await preStepOf(rig, again.agent, { turn: 2, step: 1 });
    assert.equal(lessonMessagesOf(two).length, 1, "摘要未变化也要在新的回合重新注入");
    assert.deepEqual(deps.injected, [1, 1]);
    const replacement = `${LESSON_MESSAGES.zh.digestReplacesEarlier}\n\n${digest}`;
    const replay2 = sessionQueryRigOf({ events: [digestMessageEvent(2, replacement)] });
    rig.services.set("sessionQuery", replay2.service);
    const third = agentRigOf({ surface: { nodes: [2] } });
    const three = await preStepOf(rig, third.agent, { turn: 3, step: 1 });
    assert.ok(
      injectedText(lessonMessagesOf(three)[0]).startsWith(LESSON_MESSAGES.zh.digestReplacesEarlier),
    );
  });

  it("没有 armed 规则时不冷读会话事件", async () => {
    const db = dbRigOf({ cards: [] });
    dbCtl.open = () => db.db;
    let observed = 0;
    const service = {
      observeSession: (): Promise<unknown> => {
        observed += 1;
        return Promise.resolve({});
      },
    };
    const rig = rigOf({ services: { sessionQuery: service } });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const decision = await preStepOf(rig, agentRigOf().agent);
    assert.equal(decision.kind, "enter");
    assert.equal(observed, 0, "无 armed 规则时不应读取整个事件流");
    assert.deepEqual(deps.injected, []);
  });

  it("maxInjectedRules 截断时记下实际注入条数", async () => {
    const cards = [1, 2, 3].map((index) =>
      cardOf({
        id: `rule-${String(index)}`,
        statement: `规则 ${String(index)}`,
        armedAt: NOW + index,
      }),
    );
    const db = dbRigOf({ cards });
    dbCtl.open = () => db.db;
    const rig = rigOf({ services: { sessionQuery: sessionQueryRigOf().service } });
    const deps = depsOf(settingsOf({ maxInjectedRules: 2 }));
    wireLessons(rig.host, deps.deps);
    const decision = await preStepOf(rig, agentRigOf().agent);
    const [message] = lessonMessagesOf(decision);
    assert.ok(message !== undefined);
    assert.match(injectedText(message), /规则 3/u);
    assert.equal(injectedText(message).includes("规则 1"), false);
    assert.deepEqual(deps.armed, [3]);
    assert.deepEqual(deps.injected, [2]);
  });

  it("本步消息已带本包摘要时不再加一份", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const rig = rigOf({ services: { sessionQuery: sessionQueryRigOf().service } });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const agent = agentRigOf();
    const existing = {
      role: "user",
      source: { kind: LESSON_SOURCE_KIND, form: "instructions" },
      content: [{ type: TEXT_BLOCK, text: "已有摘要" }],
    };
    const decision = await preStepOf(rig, agent.agent, { messages: [existing] });
    assert.deepEqual(decision.messages, [existing], "原样交回，不重复追加");
    assert.deepEqual(deps.armed, []);
  });

  it("注入开关、非根会话与畸形载荷都只降级", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const offRig = rigOf({ services: { sessionQuery: sessionQueryRigOf().service } });
    wireLessons(offRig.host, depsOf(settingsOf({ lessonsInjectEnabled: false })).deps);
    const off = agentRigOf();
    const offDecision = await preStepOf(offRig, off.agent);
    assert.equal(lessonMessagesOf(offDecision).length, 0);
    const rootRig = rigOf({ services: { sessionQuery: sessionQueryRigOf().service } });
    wireLessons(rootRig.host, depsOf().deps);
    const sub = agentRigOf({ header: { delegationDepth: 1 } });
    const subDecision = await preStepOf(rootRig, sub.agent);
    assert.equal(lessonMessagesOf(subDecision).length, 0, "子会话不注入");
    const [listener] = rootRig.listeners.get(AGENT_PRE_STEP) ?? [];
    assert.ok(typeof listener === "function", PRE_STEP_MISSING);
    const pass = await listener({ agent: undefined }, async () => ({
      kind: "enter",
      messages: [],
    }));
    assert.deepEqual(pass, { kind: "enter", messages: [] }, "载荷缺 agent 时原样放行");
    assert.equal(rootRig.listeners.get(AGENT_PRE_STEP)?.length, 1);
  });

  it("取数面异常只降级为空事件", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const throwing = sessionQueryRigOf({ throws: true });
    const throwRig = rigOf({ services: { sessionQuery: throwing.service } });
    wireLessons(throwRig.host, depsOf().deps);
    const throwDecision = await preStepOf(throwRig, agentRigOf().agent);
    assert.equal(lessonMessagesOf(throwDecision).length, 1, "读不到事件仍按会话头目录注入");
    assert.equal(throwing.disposed.count, 0);
    const plain = sessionQueryRigOf({ raw: {} });
    const plainRig = rigOf({ services: { sessionQuery: plain.service } });
    wireLessons(plainRig.host, depsOf().deps);
    await preStepOf(plainRig, agentRigOf().agent);
    const odd = sessionQueryRigOf({ raw: 7 });
    const oddRig = rigOf({ services: { sessionQuery: odd.service } });
    wireLessons(oddRig.host, depsOf().deps);
    await preStepOf(oddRig, agentRigOf().agent);
    assert.equal(odd.disposed.count, 0);
    const noArray = sessionQueryRigOf({
      raw: {
        data: { readEvents: async () => "nope" },
        [Symbol.dispose]: (): void => {
          noArray.disposed.count += 1;
        },
      },
    });
    const noArrayRig = rigOf({ services: { sessionQuery: noArray.service } });
    wireLessons(noArrayRig.host, depsOf().deps);
    await preStepOf(noArrayRig, agentRigOf().agent);
    assert.equal(noArray.disposed.count, 1);
    const readBoom = { count: 0 };
    const rejecting = sessionQueryRigOf({
      raw: {
        data: {
          readEvents: async () => {
            throw new Error("read boom");
          },
        },
        [Symbol.dispose]: (): void => {
          readBoom.count += 1;
        },
      },
    });
    const rejectingRig = rigOf({ services: { sessionQuery: rejecting.service } });
    wireLessons(rejectingRig.host, depsOf().deps);
    await preStepOf(rejectingRig, agentRigOf().agent);
    assert.equal(readBoom.count, 1, "读事件失败也要归还租约");
    const leaked = { count: 0 };
    const leaky = sessionQueryRigOf({
      raw: {
        data: { readEvents: async () => [] },
        [Symbol.dispose]: (): void => {
          leaked.count += 1;
          throw new Error(DISPOSE_BOOM);
        },
      },
    });
    const leakyRig = rigOf({ services: { sessionQuery: leaky.service } });
    wireLessons(leakyRig.host, depsOf().deps);
    await preStepOf(leakyRig, agentRigOf().agent);
    assert.equal(leaked.count, 1, "归还失败也要试过一次");
  });

  it("armed 规则注入时读事件失败仍按会话头目录注入并记日志", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const throwing = sessionQueryRigOf({ throws: true });
    const rig = rigOf({ services: { sessionQuery: throwing.service } });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const decision = await preStepOf(rig, agentRigOf().agent);
    assert.equal(lessonMessagesOf(decision).length, 1, "读事件失败仍能注入 armed 规则");
    assert.equal(loggedText().includes("[sentinel] lesson session read failed:"), true);
    assert.deepEqual(deps.injected, [1]);
  });

  it("全局有 armed 规则但当前项目没有规则时不注入", async () => {
    const db = dbRigOf({ cards: [cardOf({ project: "another-project" })] });
    dbCtl.open = () => db.db;
    const rig = rigOf({ services: { sessionQuery: sessionQueryRigOf().service } });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const decision = await preStepOf(rig, agentRigOf().agent);
    assert.equal(lessonMessagesOf(decision).length, 0);
    assert.deepEqual(deps.injected, []);
  });

  it("注入总开关关闭时连事件面都不读", async () => {
    const query = sessionQueryRigOf();
    const rig = rigOf({ services: { sessionQuery: query.service } });
    wireLessons(rig.host, depsOf(settingsOf({ lessonsEnabled: false })).deps);
    const agent = agentRigOf();
    const decision = await preStepOf(rig, agent.agent);
    assert.equal(lessonMessagesOf(decision).length, 0);
    assert.equal(query.disposed.count, 0, "开关关闭时不该读会话事件");
  });

  it("上一次注入被保留时给新摘要加替换说明", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const prior = {
      type: USER_MESSAGE_TYPE,
      seq: 9,
      time: NOW,
      data: {
        source: { kind: LESSON_SOURCE_KIND, form: "instructions" },
        content: [{ type: "image" }, { type: TEXT_BLOCK, text: "旧摘要" }],
      },
    };
    const rig = rigOf({
      services: { sessionQuery: sessionQueryRigOf({ events: [prior] }).service },
    });
    wireLessons(rig.host, depsOf().deps);
    const agent = agentRigOf({ surface: { nodes: [9] } });
    const decision = await preStepOf(rig, agent.agent);
    const [message] = lessonMessagesOf(decision);
    assert.ok(message !== undefined, "摘要有变化时必须重新注入");
    const text = injectedText(message);
    assert.equal(text.startsWith(LESSON_MESSAGES.zh.digestReplacesEarlier), true);
  });

  it("日志里的摘要已滚出上下文时仍按替换说明注入", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const prior = digestMessageEvent(9, "旧摘要");
    const other = {
      type: USER_MESSAGE_TYPE,
      seq: 10,
      time: NOW,
      data: {
        source: "other",
        content: [{ type: TEXT_BLOCK, text: "别人的" }],
      },
    };
    const rig = rigOf({
      services: { sessionQuery: sessionQueryRigOf({ events: [prior, other] }).service },
    });
    wireLessons(rig.host, depsOf().deps);
    const agent = agentRigOf({ surface: { nodes: [3] } });
    const decision = await preStepOf(rig, agent.agent);
    const [message] = lessonMessagesOf(decision);
    assert.ok(message !== undefined, "摘要仍在日志里就要重新注入");
    assert.equal(injectedText(message).startsWith(LESSON_MESSAGES.zh.digestReplacesEarlier), true);
  });

  it("同一会话并发排队时各自结束", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const agent = agentRigOf();
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    const [first, second] = await Promise.all([
      preStepOf(rig, agent.agent, { turn: 1 }),
      preStepOf(rig, agent.agent, { turn: 2 }),
    ]);
    assert.equal(lessonMessagesOf(first).length, 1, "第一轮拿到一条摘要");
    assert.equal(lessonMessagesOf(second).length, 1, "第二轮拿到一条摘要");
  });

  it("配置读取抛错时只降级", async () => {
    const deps = depsOf();
    const settings = deps.deps.config();
    let calls = 0;
    const hostile: LessonsDeps = {
      ...deps.deps,
      config: (): SentinelSettings => {
        calls += 1;
        if (calls > 1) {
          throw new Error("config boom");
        }
        return settings;
      },
    };
    const rig = rigOf();
    wireLessons(rig.host, hostile);
    const decision = await preStepOf(rig, agentRigOf().agent);
    await flush();
    assert.equal(decision.kind, "enter");
    assert.equal(lessonMessagesOf(decision).length, 0, "配置抛错时交回原决策");
    assert.equal(loggedText().includes("[sentinel] lesson injection failed: config boom"), true);
  });

  it("只对每回合第一步注入，其余步原样放行", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const rig = rigOf({ services: { sessionQuery: sessionQueryRigOf().service } });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const agent = agentRigOf();
    const later = await preStepOf(rig, agent.agent, { step: 2 });
    assert.equal(lessonMessagesOf(later).length, 0, "同回合第二步不重复注入");
    assert.deepEqual(deps.armed, []);
    const nextTurn = await preStepOf(rig, agent.agent, { turn: 2, step: 1 });
    assert.equal(lessonMessagesOf(nextTurn).length, 1, "下一回合第一步重新注入");
  });

  it("宿主拒绝或已中断时原样交回", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const rig = rigOf({ services: { sessionQuery: sessionQueryRigOf().service } });
    wireLessons(rig.host, depsOf().deps);
    const agent = agentRigOf();
    const rejected = await preStepOf(rig, agent.agent, {
      nextOverrides: () => Promise.resolve({ kind: "reject" }),
    });
    assert.deepEqual(rejected, { kind: "reject" });
    const aborted = await preStepOf(rig, agent.agent, { aborted: true });
    assert.equal(lessonMessagesOf(aborted).length, 0, "中断后不再追加");
  });

  it("next 交出无法识别的决策时原样交回", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const rig = rigOf({ services: { sessionQuery: sessionQueryRigOf().service } });
    wireLessons(rig.host, depsOf().deps);
    const odd = { kind: "enter", messages: "nope" };
    const decision = await preStepOf(rig, agentRigOf().agent, {
      nextOverrides: () => Promise.resolve(odd),
    });
    assert.deepEqual(decision, odd);
    const [listener] = rig.listeners.get(AGENT_PRE_STEP) ?? [];
    assert.ok(typeof listener === "function", PRE_STEP_MISSING);
    const payload = {
      agent: agentRigOf().agent,
      step: 1,
      signal: new AbortController().signal,
    };
    for (const other of [
      null,
      7,
      { kind: "other" },
      { kind: "enter", messages: [7] },
      { kind: "enter", messages: [{ content: "nope" }] },
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- 每种不可识别的决策形状各走一次
      const kept = await listener(payload, () => Promise.resolve(other));
      assert.deepEqual(kept, other, "不可识别的决策必须原样交回宿主");
    }
    const series = await preStepOf(rig, agentRigOf().agent, {
      nextOverrides: () =>
        Promise.resolve({ kind: "enter", messages: [], startsRequestSeries: true }),
    });
    assert.equal(series.kind, "enter");
    assert.equal(series.startsRequestSeries, true, "新请求序列的标记要原样保留");
  });

  it("摘要扫描续读缓存按上次序号增量读，头部目录变化时整段重读", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const observeCalls: unknown[][] = [];
    const readCalls: unknown[][] = [];
    let events: Record<string, unknown>[] = [];
    const service = {
      observeSession: (id: unknown, options: unknown): Promise<unknown> => {
        observeCalls.push([id, options]);
        return Promise.resolve({
          data: {
            readEvents: async (fromSeq?: number): Promise<unknown> => {
              readCalls.push([fromSeq]);
              return fromSeq === undefined
                ? [...events]
                : events.filter((event) => Number(event["seq"]) >= fromSeq);
            },
          },
          [Symbol.dispose]: (): void => undefined,
        });
      },
    };
    const rig = rigOf({ services: { sessionQuery: service } });
    wireLessons(rig.host, depsOf().deps);
    events = [
      { type: WORKSPACE_CHANGE, seq: 1, time: NOW, data: { cwd: "/" } },
      digestMessageEvent(2, "旧摘要"),
    ];
    const agent = agentRigOf();
    const first = await preStepOf(rig, agent.agent);
    assert.equal(lessonMessagesOf(first).length, 1);
    events = [...events, { type: WORKSPACE_CHANGE, seq: 3, time: NOW, data: { cwd: "/" } }];
    const second = await preStepOf(rig, agent.agent, { turn: 2, step: 1 });
    assert.equal(lessonMessagesOf(second).length, 1);
    const third = await preStepOf(rig, agentRigOf({ header: { cwd: "/" } }).agent, {
      turn: 3,
      step: 1,
    });
    assert.equal(lessonMessagesOf(third).length, 1);
    assert.deepEqual(
      observeCalls.map((call) => call[1]),
      [{ projectionMode: "none" }, { projectionMode: "none" }, { projectionMode: "none" }],
    );
    assert.deepEqual(readCalls, [[undefined], [3], [undefined]]);
  });

  it("会话销毁时清掉该会话的摘要扫描缓存", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const readCalls: unknown[][] = [];
    const service = {
      observeSession: (): Promise<unknown> =>
        Promise.resolve({
          data: {
            readEvents: async (...args: unknown[]): Promise<unknown> => {
              readCalls.push(args);
              return [];
            },
          },
          [Symbol.dispose]: (): void => undefined,
        }),
    };
    const rig = rigOf({ services: { sessionQuery: service } });
    wireLessons(rig.host, depsOf().deps);
    const agent = agentRigOf();
    await preStepOf(rig, agent.agent);
    await preStepOf(rig, agent.agent, { turn: 2, step: 1 });
    await emit(rig, "session/disposed", { id: SESSION_ID });
    await preStepOf(rig, agent.agent, { turn: 3, step: 1 });
    assert.deepEqual(readCalls, [[], [0], []]);
  });

  it("摘要扫描表满了淘汰最早会话的缓存", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const readCalls = new Map<string, unknown[][]>();
    const service = {
      observeSession: (id: unknown): Promise<unknown> => {
        const key = String(id);
        const bucket = readCalls.get(key) ?? [];
        readCalls.set(key, bucket);
        return Promise.resolve({
          data: {
            readEvents: async (...args: unknown[]): Promise<unknown> => {
              bucket.push(args);
              return [];
            },
          },
          [Symbol.dispose]: (): void => undefined,
        });
      },
    };
    const rig = rigOf({ services: { sessionQuery: service } });
    wireLessons(rig.host, depsOf().deps);
    const first = agentRigOf({ id: "s-first" });
    await preStepOf(rig, first.agent);
    await preStepOf(rig, first.agent, { turn: 2, step: 1 });
    assert.deepEqual(readCalls.get("s-first"), [[], [0]]);
    for (let index = 0; index <= 200; index += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- 在场表与扫描表按到达顺序淘汰，必须逐条投递
      await preStepOf(rig, agentRigOf({ id: `s-${index}` }).agent);
    }
    await preStepOf(rig, first.agent, { turn: 3, step: 1 });
    assert.deepEqual(readCalls.get("s-first")?.at(-1), [], "最早的扫描缓存已被淘汰后重新冷读");
  });
});

describe("lib/lessons/wire 的常驻段", () => {
  it("实时读取两个开关，切语言时整段重挂", async () => {
    const prompt = promptRigOf();
    const settings = settingsOf();
    const rig = rigOf({ services: { systemPrompt: prompt.service } });
    wireLessons(rig.host, depsOf(settings).deps);
    const dispose = await mountOf(rig, PROMPT_EFFECT);
    const first = firstDefinitionOf(prompt.definitions);
    assert.equal(first["name"], SECTION_NAME);
    assert.equal(first["order"], SECTION_ORDER);
    assert.equal(first["replacement"], LESSON_MESSAGES.zh.sectionReplacement);
    assert.equal(first["retirement"], LESSON_MESSAGES.zh.sectionRetirement);
    const text = textReaderOf(first);
    assert.equal(text(), renderSectionText(LESSON_MESSAGES.zh));
    settings.lessonsSectionEnabled = false;
    assert.equal(text(), "", "段开关关掉后交白卷");
    settings.lessonsSectionEnabled = true;
    settings.lessonsEnabled = false;
    assert.equal(text(), "", "总开关关掉后同样交白卷");
    await emit(rig, SETTINGS_UPDATED_EVENT, "other", 1);
    assert.equal(prompt.definitions.length, 1, "别的命名空间不重挂");
    assert.equal(prompt.disposed.count, 0);
    await emit(rig, SETTINGS_UPDATED_EVENT, LOCALE_SETTINGS_NAMESPACE, 2);
    assert.equal(prompt.definitions.length, 2, "语言变了整段重挂");
    assert.equal(prompt.disposed.count, 1);
    await dispose();
    assert.equal(prompt.disposed.count, 2, "卸载时撤掉最后挂的那一段");
    assert.equal((rig.listeners.get(SETTINGS_UPDATED_EVENT) ?? []).length, 0);
  });

  it("systemPrompt 回 undefined 时卸载不抛错", async () => {
    const prompt = promptRigOf({ dispose: false });
    const rig = rigOf({ services: { systemPrompt: prompt.service } });
    wireLessons(rig.host, depsOf().deps);
    const dispose = await mountOf(rig, PROMPT_EFFECT);
    assert.equal(prompt.definitions.length, 1);
    assert.equal(
      loggedText().includes("lesson prompt section registration returned no disposer"),
      true,
    );
    await emit(rig, SETTINGS_UPDATED_EVENT, LOCALE_SETTINGS_NAMESPACE, 2);
    assert.equal(prompt.definitions.length, 2, "没有旧撤除器也照常重挂");
    await dispose();
    assert.equal(prompt.disposed.count, 0);
  });

  it("整段注册抛错只告警，下次语言变更照常重挂", async () => {
    const prompt = promptRigOf({ throwOnMount: 1 });
    const rig = rigOf({ services: { systemPrompt: prompt.service } });
    wireLessons(rig.host, depsOf().deps);
    const dispose = await mountOf(rig, PROMPT_EFFECT);
    assert.equal(prompt.definitions.length, 0);
    assert.equal(
      loggedText().includes("lesson prompt section registration failed: mount boom"),
      true,
    );
    await emit(rig, SETTINGS_UPDATED_EVENT, LOCALE_SETTINGS_NAMESPACE, 2);
    assert.equal(prompt.definitions.length, 1);
    await dispose();
    assert.equal(prompt.disposed.count, 1);
  });

  it("撤段抛错不挡重挂，卸载时也吞掉", async () => {
    const prompt = promptRigOf({ disposeThrows: true });
    const rig = rigOf({ services: { systemPrompt: prompt.service } });
    wireLessons(rig.host, depsOf().deps);
    const dispose = await mountOf(rig, PROMPT_EFFECT);
    await emit(rig, SETTINGS_UPDATED_EVENT, LOCALE_SETTINGS_NAMESPACE, 2);
    assert.equal(prompt.definitions.length, 2);
    assert.equal(loggedText().includes("lesson prompt section dispose failed: dispose boom"), true);
    await dispose();
    assert.equal(prompt.disposed.count, 2);
  });

  it("systemPrompt 缺位时不登记效果", () => {
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    assert.equal(
      rig.effects.some((entry) => entry.label === PROMPT_EFFECT),
      false,
    );
  });
});

describe("lib/lessons/wire 的 /lessons-digest", () => {
  afterEach(() => {
    digestCtl.run = null;
  });

  it("注册命令并在卸载时撤除", async () => {
    const command = commandRigOf();
    const rig = rigOf({ services: { commands: command.service } });
    wireLessons(rig.host, depsOf().deps);
    const dispose = await mountOf(rig, DIGEST_COMMAND_EFFECT);
    const definition = firstDefinitionOf(command.definitions);
    assert.equal(definition["name"], "lessons-digest");
    assert.equal(definition["recordInput"], false);
    assert.equal(definition["description"], LESSON_MESSAGES.zh.digestCommandDescription);
    assert.deepEqual(definition["input"], { hint: LESSON_MESSAGES.zh.digestInputHint });
    await dispose();
    assert.equal(command.disposed.count, 1);
  });

  it("register 不回撤除器时告警并保留命令", async () => {
    const command = commandRigOf({ dispose: false });
    const rig = rigOf({ services: { commands: command.service } });
    wireLessons(rig.host, depsOf().deps);
    const dispose = await mountOf(rig, DIGEST_COMMAND_EFFECT);
    assert.equal(command.definitions.length, 1);
    assert.match(loggedText(), /returned no disposer/u);
    await dispose();
  });

  it("commands 缺位时不登记效果", () => {
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    assert.equal(
      rig.effects.some((entry) => entry.label === DIGEST_COMMAND_EFFECT),
      false,
    );
  });

  it("开关关闭时拒不提炼", async () => {
    const command = commandRigOf();
    const rig = rigOf({ services: { commands: command.service } });
    wireLessons(rig.host, depsOf(settingsOf({ lessonsReportEnabled: false })).deps);
    await mountOf(rig, DIGEST_COMMAND_EFFECT);
    const reply = await commandReplyOf(command, {});
    assert.equal(reply["kind"], "error");
    assert.equal(reply["text"], LESSON_MESSAGES.zh.digestRejectedDisabled);
  });

  it("会话缺失与非对象入参都按同一句拒绝", async () => {
    const command = commandRigOf();
    const rig = rigOf({ services: { commands: command.service } });
    wireLessons(rig.host, depsOf().deps);
    await mountOf(rig, DIGEST_COMMAND_EFFECT);
    const replies = await Promise.all(
      [{}, 7, { agent: {} }, { agent: { session: {} } }].map((invocation) =>
        commandReplyOf(command, invocation),
      ),
    );
    for (const reply of replies) {
      assert.equal(reply["text"], LESSON_MESSAGES.zh.digestRejectedNoSession);
    }
  });

  it("llm 缺位时明确拒绝", async () => {
    const command = commandRigOf();
    const rig = rigOf({ services: { commands: command.service } });
    wireLessons(rig.host, depsOf().deps);
    await mountOf(rig, DIGEST_COMMAND_EFFECT);
    const reply = await commandReplyOf(command, { agent: agentRigOf().agent });
    assert.equal(reply["text"], LESSON_MESSAGES.zh.digestRejectedNoLlm);
  });

  it("成功回执按 created 组装，并把会话、选择与背景交给提炼", async () => {
    const command = commandRigOf();
    const created = createdRuleOf();
    const captured: Parameters<DigestModule["runDigest"]>[] = [];
    digestCtl.run = (...args) => {
      captured.push(args);
      return Promise.resolve(digestResultOf({ created: [created], feedbackCount: 2 }));
    };
    const agent = agentRigOf({
      model: { current: () => ({ provider: "ark", model: "m1", reasoningEffort: "high" }) },
    });
    const events = [
      { type: ASSISTANT_MESSAGE, seq: 1, time: NOW, data: {} },
      { type: WORKSPACE_CHANGE, seq: 2, time: NOW, data: { cwd: "/work/p" } },
    ];
    const rig = rigOf({
      services: {
        commands: command.service,
        llm: llmRigOf([]),
        sessionQuery: sessionQueryRigOf({ events }).service,
      },
    });
    wireLessons(rig.host, depsOf(settingsOf({ digestTimeoutMs: 4321 })).deps);
    await mountOf(rig, DIGEST_COMMAND_EFFECT);
    const reply = await commandReplyOf(command, { agent: agent.agent, rawInput: "focus" });
    const [call] = captured;
    assert.ok(call !== undefined, "必须真发一次提炼");
    assert.equal(call[1].id, SESSION_ID);
    assert.deepEqual(call[1].header, { cwd: "/work/p" });
    assert.deepEqual(call[3], { provider: "ark", model: "m1", reasoningEffort: "high" });
    assert.equal(call[4].timeoutMs, 4321);
    assert.equal(call[4].cwd, "/work/p");
    assert.equal(call[4].extra, "focus");
    const expected = fill(LESSON_MESSAGES.zh.digestCreated, {
      count: 1,
      lines: digestCreatedLine(created, 1, LESSON_MESSAGES.zh),
    });
    assert.equal(reply["kind"], "success");
    assert.equal(reply["text"], expected);
  });

  it("没有 agent 当前选择时退宿主的默认选择", async () => {
    const shapes = [
      (): unknown => 7,
      (): unknown => ({ provider: " ", model: "m" }),
      (): unknown => ({ provider: "p", model: " " }),
    ];
    for (const current of shapes) {
      const command = commandRigOf();
      const captured: Parameters<DigestModule["runDigest"]>[] = [];
      digestCtl.run = (...args) => {
        captured.push(args);
        return Promise.resolve(digestResultOf());
      };
      const rig = rigOf({
        services: {
          commands: command.service,
          agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
          llm: llmRigOf([]),
        },
      });
      wireLessons(rig.host, depsOf().deps);
      // oxlint-disable-next-line eslint/no-await-in-loop -- 共享的 runDigest 桩在每轮改写，并发会互相覆盖
      await mountOf(rig, DIGEST_COMMAND_EFFECT);
      // oxlint-disable-next-line eslint/no-await-in-loop -- 共享的 runDigest 桩在每轮改写，并发会互相覆盖
      await commandReplyOf(command, { agent: agentRigOf({ model: { current } }).agent });
      assert.deepEqual(captured[0]?.[3], { provider: "p", model: "m" });
    }
  });

  it("提炼抛错时只回错误文案", async () => {
    const command = commandRigOf();
    digestCtl.run = () => Promise.reject(new Error("boom"));
    const rig = rigOf({ services: { commands: command.service, llm: llmRigOf([]) } });
    wireLessons(rig.host, depsOf().deps);
    await mountOf(rig, DIGEST_COMMAND_EFFECT);
    const reply = await commandReplyOf(command, { agent: agentRigOf().agent });
    assert.equal(reply["kind"], "error");
    assert.equal(reply["text"], fill(LESSON_MESSAGES.zh.digestFailed, { reason: "boom" }));
    assert.equal(loggedText().includes("[sentinel] lesson digest failed: boom"), true);
  });

  it("选择面方法不是函数时改读宿主默认", async () => {
    const command = commandRigOf();
    const captured: Parameters<DigestModule["runDigest"]>[] = [];
    digestCtl.run = (...args) => {
      captured.push(args);
      return Promise.resolve(digestResultOf());
    };
    const rig = rigOf({
      services: {
        commands: command.service,
        agentDefaultModel: { currentSelection: () => ({ provider: "d", model: "dm" }) },
        llm: llmRigOf([]),
      },
    });
    wireLessons(rig.host, depsOf().deps);
    await mountOf(rig, DIGEST_COMMAND_EFFECT);
    const reply = await commandReplyOf(command, {
      agent: agentRigOf({ model: { current: 7 } }).agent,
    });
    assert.equal(reply["kind"], "success");
    assert.deepEqual(captured[0]?.[3], { provider: "d", model: "dm" });
  });

  it("两处选择都不可用时按未选择传给提炼", async () => {
    const command = commandRigOf();
    const captured: Parameters<DigestModule["runDigest"]>[] = [];
    digestCtl.run = (...args) => {
      captured.push(args);
      return Promise.resolve(digestResultOf());
    };
    const rig = rigOf({
      services: {
        commands: command.service,
        agentDefaultModel: { currentSelection: 7 },
        llm: llmRigOf([]),
      },
    });
    wireLessons(rig.host, depsOf().deps);
    await mountOf(rig, DIGEST_COMMAND_EFFECT);
    await commandReplyOf(command, { agent: agentRigOf().agent });
    assert.equal(captured[0]?.[3], undefined);
  });

  it("会话头带目录时按头部目录提炼", async () => {
    const command = commandRigOf();
    const captured: Parameters<DigestModule["runDigest"]>[] = [];
    digestCtl.run = (...args) => {
      captured.push(args);
      return Promise.resolve(digestResultOf());
    };
    const rig = rigOf({ services: { commands: command.service, llm: llmRigOf([]) } });
    wireLessons(rig.host, depsOf().deps);
    await mountOf(rig, DIGEST_COMMAND_EFFECT);
    const agent = agentRigOf({
      header: { cwd: "/h" },
      model: { current: () => ({ provider: "p", model: "m" }) },
    });
    const reply = await commandReplyOf(command, { agent: agent.agent });
    assert.equal(reply["kind"], "success");
    const [call] = captured;
    assert.ok(call !== undefined, "必须真发一次提炼");
    assert.deepEqual(call[1].header, { cwd: "/h" });
    assert.equal(call[4].cwd, "/h");
  });

  it("会话事件读取失败时不让提炼拿空表继续", async () => {
    const command = commandRigOf();
    const query = sessionQueryRigOf({ throws: true });
    const rig = rigOf({
      services: {
        commands: command.service,
        llm: llmRigOf([]),
        sessionQuery: query.service,
      },
    });
    wireLessons(rig.host, depsOf().deps);
    await mountOf(rig, DIGEST_COMMAND_EFFECT);
    const reply = await commandReplyOf(command, { agent: agentRigOf().agent });
    assert.equal(reply["kind"], "error");
    assert.equal(
      reply["text"],
      fill(LESSON_MESSAGES.zh.digestFailed, {
        reason: `unreadable session events: ${OBSERVE_BOOM}`,
      }),
    );
  });

  it("非 Error 的拒绝值也按文案处理", async () => {
    const command = commandRigOf();
    const failure: unknown = "plain";
    digestCtl.run = () => {
      throw failure;
    };
    const rig = rigOf({ services: { commands: command.service, llm: llmRigOf([]) } });
    wireLessons(rig.host, depsOf().deps);
    await mountOf(rig, DIGEST_COMMAND_EFFECT);
    const reply = await commandReplyOf(command, { agent: agentRigOf().agent });
    assert.equal(reply["kind"], "error");
    assert.equal(reply["text"], fill(LESSON_MESSAGES.zh.digestFailed, { reason: "plain" }));
  });

  it("没有新规则时按反馈条数出四种回执", async () => {
    const cases: readonly { readonly result: DigestResult; readonly expected: string }[] = [
      {
        result: digestResultOf({ feedbackCount: 3 }),
        expected: fill(LESSON_MESSAGES.zh.digestNoNewRules, { count: 3 }),
      },
      {
        result: digestResultOf({ dropped: [createdRuleOf()] }),
        expected: fill(LESSON_MESSAGES.zh.digestPartialFailure, { count: 0, failed: 1 }),
      },
      {
        result: digestResultOf({ created: [createdRuleOf()], dropped: [createdRuleOf()] }),
        expected: `${fill(LESSON_MESSAGES.zh.digestCreated, {
          count: 1,
          lines: digestCreatedLine(createdRuleOf(), 1, LESSON_MESSAGES.zh),
        })}\n${fill(LESSON_MESSAGES.zh.digestPartialFailure, { count: 1, failed: 1 })}`,
      },
      {
        result: digestResultOf(),
        expected: fill(LESSON_MESSAGES.zh.digestNoNewRules, { count: 0 }),
      },
    ];
    for (const item of cases) {
      const command = commandRigOf();
      digestCtl.run = () => Promise.resolve(item.result);
      const rig = rigOf({ services: { commands: command.service, llm: llmRigOf([]) } });
      wireLessons(rig.host, depsOf().deps);
      // oxlint-disable-next-line eslint/no-await-in-loop -- 共享的 runDigest 桩在每轮改写，并发会互相覆盖
      await mountOf(rig, DIGEST_COMMAND_EFFECT);
      // oxlint-disable-next-line eslint/no-await-in-loop -- 共享的 runDigest 桩在每轮改写，并发会互相覆盖
      const reply = await commandReplyOf(command, { agent: agentRigOf().agent });
      assert.equal(reply["text"], item.expected);
      assert.equal(reply["text"].includes("{count}"), false, "回执不能漏出未填充占位符");
    }
  });

  it("真流逐帧收完并落成候选", async () => {
    const command = commandRigOf();
    const rule = { category: CATEGORY, statement: "先读再改", signature: "sig-real" };
    const llm = llmRigOf([
      { type: "text-delta", text: `[${JSON.stringify(rule)}]` },
      { type: "finish", reason: { kind: "stop" } },
    ]);
    const db = dbRigOf();
    dbCtl.open = () => db.db;
    const rig = rigOf({ services: { commands: command.service, llm } });
    wireLessons(rig.host, depsOf().deps);
    await mountOf(rig, DIGEST_COMMAND_EFFECT);
    const reply = await commandReplyOf(command, {
      agent: agentRigOf({ model: { current: () => ({ provider: "p", model: "m" }) } }).agent,
    });
    assert.equal(reply["kind"], "success");
    assert.equal(String(reply["text"]).includes("先读再改"), true);
    assert.equal(db.saved.length, 1, "候选要真写回一次规则库");
  });

  it("畸形流按入口文案拒绝", async () => {
    const cases: readonly { readonly llm: Record<string, unknown>; readonly reason: string }[] = [
      { llm: llmRawOf(7), reason: "[sentinel] llm.stream did not return an async iterable" },
      {
        llm: llmRawOf({ [Symbol.asyncIterator]: () => 7 }),
        reason: LESSON_MESSAGES.zh.errMissingFinishChunk,
      },
      {
        llm: llmRawOf({ [Symbol.asyncIterator]: 5 }),
        reason: "[sentinel] llm.stream did not return an async iterable",
      },
      {
        llm: llmRawOf({ [Symbol.asyncIterator]: () => ({ next: 5 }) }),
        reason: LESSON_MESSAGES.zh.errMissingFinishChunk,
      },
      {
        llm: llmRawOf({ [Symbol.asyncIterator]: () => ({ next: () => 5 }) }),
        reason: LESSON_MESSAGES.zh.errMissingFinishChunk,
      },
      {
        llm: llmRawOf({
          [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
        }),
        reason: LESSON_MESSAGES.zh.errMissingFinishChunk,
      },
    ];
    for (const item of cases) {
      const command = commandRigOf();
      const rig = rigOf({ services: { commands: command.service, llm: item.llm } });
      wireLessons(rig.host, depsOf().deps);
      // oxlint-disable-next-line eslint/no-await-in-loop -- 每轮挂不同的 llm 桩，串行才能保证断言对应自身
      await mountOf(rig, DIGEST_COMMAND_EFFECT);
      const selected = agentRigOf({ model: { current: () => ({ provider: "p", model: "m" }) } });
      // oxlint-disable-next-line eslint/no-await-in-loop -- 每轮挂不同的 llm 桩，串行才能保证断言对应自身
      const reply = await commandReplyOf(command, { agent: selected.agent });
      assert.equal(reply["kind"], "error");
      assert.equal(reply["text"], fill(LESSON_MESSAGES.zh.digestFailed, { reason: item.reason }));
    }
  });

  it("会话查询缺席、观察结果不是记录、读事件失败时都拒绝提炼", async () => {
    const cases: readonly { readonly sessionQuery: unknown; readonly reason: string }[] = [
      { sessionQuery: null, reason: "sessionQuery service unavailable" },
      {
        sessionQuery: sessionQueryRigOf({ raw: 7 }).service,
        reason: "session observation unavailable",
      },
      {
        sessionQuery: sessionQueryRigOf({
          raw: {
            data: {
              readEvents: async (): Promise<unknown> => {
                throw new Error("read boom");
              },
            },
            [Symbol.dispose]: (): void => undefined,
          },
        }).service,
        reason: "read boom",
      },
    ];
    for (const item of cases) {
      const command = commandRigOf();
      const rig = rigOf({
        services: {
          commands: command.service,
          llm: llmRigOf([]),
          sessionQuery: item.sessionQuery,
        },
      });
      wireLessons(rig.host, depsOf().deps);
      // oxlint-disable-next-line eslint/no-await-in-loop -- 每轮挂不同的 sessionQuery 替身，串行才能保证断言对应自身
      await mountOf(rig, DIGEST_COMMAND_EFFECT);
      // oxlint-disable-next-line eslint/no-await-in-loop -- 上一轮命令挂好后再发下一次预置命令
      const reply = await commandReplyOf(command, { agent: agentRigOf().agent });
      assert.equal(reply["kind"], "error");
      assert.equal(
        reply["text"],
        fill(LESSON_MESSAGES.zh.digestFailed, {
          reason: `unreadable session events: ${item.reason}`,
        }),
      );
    }
  });

  it("语言失效信号会按新语言重新注册 digest 命令，卸载时撤掉当前注册", async () => {
    const definitions: Record<string, unknown>[] = [];
    let disposedCount = 0;
    const commands = {
      register: (definition: Record<string, unknown>): (() => void) => {
        definitions.push(definition);
        return (): void => {
          disposedCount += 1;
        };
      },
    };
    const rig = rigOf({ services: { commands } });
    let language: "zh" | "en" = "zh";
    const base = depsOf().deps;
    wireLessons(rig.host, {
      ...base,
      messages: () => (language === "zh" ? LESSON_MESSAGES.zh : LESSON_MESSAGES.en),
    });
    const dispose = await mountOf(rig, DIGEST_COMMAND_EFFECT);
    assert.equal(definitions.length, 1);
    assert.equal(definitions[0]?.["description"], LESSON_MESSAGES.zh.digestCommandDescription);
    language = "en";
    await emit(rig, SETTINGS_UPDATED_EVENT, "other/namespace");
    assert.equal(definitions.length, 1);
    await emit(rig, SETTINGS_UPDATED_EVENT, LOCALE_SETTINGS_NAMESPACE);
    assert.equal(definitions.length, 2);
    assert.equal(disposedCount, 1);
    assert.equal(definitions[1]?.["description"], LESSON_MESSAGES.en.digestCommandDescription);
    await dispose();
    assert.equal(disposedCount, 2);
  });

  it("换语言时旧注册撤除抛错只告警，仍注册新命令", async () => {
    const warnLines: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]): void => {
      warnLines.push(args.map(String).join(" "));
    };
    try {
      let attempts = 0;
      const commands = {
        register: (): (() => void) => {
          attempts += 1;
          return (): void => {
            throw new Error(DISPOSE_BOOM);
          };
        },
      };
      const rig = rigOf({ services: { commands } });
      wireLessons(rig.host, depsOf().deps);
      const dispose = await mountOf(rig, DIGEST_COMMAND_EFFECT);
      await emit(rig, SETTINGS_UPDATED_EVENT, LOCALE_SETTINGS_NAMESPACE);
      await dispose();
      assert.equal(attempts, 2);
      assert.equal(
        warnLines.filter((line) => line.includes("lessons-digest command dispose failed")).length,
        2,
      );
    } finally {
      console.warn = originalWarn;
    }
  });

  it("换语言时新注册抛错只告警，不挡住旧注册的撤除", async () => {
    const warnLines: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]): void => {
      warnLines.push(args.map(String).join(" "));
    };
    try {
      let attempts = 0;
      let disposedCount = 0;
      const commands = {
        register: (): (() => void) => {
          attempts += 1;
          if (attempts > 1) {
            throw new Error("register boom");
          }
          return (): void => {
            disposedCount += 1;
          };
        },
      };
      const rig = rigOf({ services: { commands } });
      wireLessons(rig.host, depsOf().deps);
      const dispose = await mountOf(rig, DIGEST_COMMAND_EFFECT);
      await emit(rig, SETTINGS_UPDATED_EVENT, LOCALE_SETTINGS_NAMESPACE);
      await dispose();
      assert.equal(attempts, 2);
      assert.equal(disposedCount, 1);
      assert.equal(
        warnLines.filter((line) => line.includes("lessons-digest command registration failed"))
          .length,
        1,
      );
    } finally {
      console.warn = originalWarn;
    }
  });
});

describe("lib/lessons/wire 的其余早退", () => {
  afterEach(() => {
    dbCtl.open = null;
  });

  it("没有武装规则时不注入", async () => {
    const db = dbRigOf({ cards: [] });
    dbCtl.open = () => db.db;
    const rig = rigOf({ services: { sessionQuery: sessionQueryRigOf().service } });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const agent = agentRigOf();
    const decision = await preStepOf(rig, agent.agent);
    assert.equal(lessonMessagesOf(decision).length, 0);
    assert.deepEqual(deps.armed, []);
  });

  it("来源是子代理的会话头也不注入", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const rig = rigOf({ services: { sessionQuery: sessionQueryRigOf().service } });
    wireLessons(rig.host, depsOf().deps);
    const sub = agentRigOf({ header: { origin: "subagent" } });
    const subDecision = await preStepOf(rig, sub.agent);
    assert.equal(lessonMessagesOf(subDecision).length, 0);
    const odd = agentRigOf({ header: 7 });
    const oddDecision = await preStepOf(rig, odd.agent);
    assert.equal(lessonMessagesOf(oddDecision).length, 1, "会话头不是记录时按根会话处理");
  });

  it("事件载荷缺件时静默跳过", async () => {
    const rig = rigOf({ services: { sessionQuery: sessionQueryRigOf().service } });
    wireLessons(rig.host, depsOf().deps);
    const [listener] = rig.listeners.get(AGENT_PRE_STEP) ?? [];
    assert.ok(typeof listener === "function", PRE_STEP_MISSING);
    assert.equal(listener({}, undefined), undefined, "没有 next 时交回 undefined");
    for (const payload of [{}, 7, { agent: {} }, { agent: agentRigOf().agent, step: 1 }]) {
      const base = { kind: "enter", messages: [] };
      // oxlint-disable-next-line eslint/no-await-in-loop -- 四种畸形载荷都要各走一遍，顺序无关
      const passed = await listener(payload, () => Promise.resolve(base));
      assert.deepEqual(passed, base, "畸形载荷必须原样交回宿主");
    }
    await emit(rig, SESSION_DISPOSED, {});
    await emit(rig, SESSION_DISPOSED, 7);
    await flush();
    assert.equal(rig.listeners.get(AGENT_PRE_STEP)?.length, 1);
    assert.equal(rig.listeners.get(SESSION_DISPOSED)?.length, 1);
    const bare = rigOf();
    wireLessons(bare.host, depsOf().deps);
    await emit(bare, SESSION_DISPOSED, { id: "s1", header: {} });
    await flush();
    assert.equal(bare.listeners.get(SESSION_DISPOSED)?.length, 1);
  });

  it("取数面里的非事件行被过滤掉", async () => {
    const db = dbRigOf({ cards: [cardOf()] });
    dbCtl.open = () => db.db;
    const events = [
      7,
      { type: WORKSPACE_CHANGE, seq: 2, time: NOW, data: {} },
      { type: ASSISTANT_MESSAGE, seq: 1, time: NOW, data: {} },
    ];
    const rig = rigOf({ services: { sessionQuery: sessionQueryRigOf({ events }).service } });
    wireLessons(rig.host, depsOf().deps);
    const agent = agentRigOf();
    const decision = await preStepOf(rig, agent.agent);
    assert.equal(lessonMessagesOf(decision).length, 1);
  });

  it("事件监听统一撤除", async () => {
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    const dispose = await mountOf(rig, SESSION_EVENTS_EFFECT);
    await dispose();
    for (const event of [AGENT_PRE_STEP, SESSION_DISPOSED, "session/event"]) {
      assert.equal((rig.listeners.get(event) ?? []).length, 0);
    }
  });

  it("宿主没有 get 面时服务照样可用", async () => {
    const db = dbRigOf();
    dbCtl.open = () => db.db;
    const rig = rigOf({ get: false });
    const deps = depsOf();
    wireLessons(rig.host, deps.deps);
    const receipt = await callOf(serviceFrom(deps), "report", {
      category: CATEGORY,
      signature: SIGNATURE,
    });
    assert.equal(readOf(receipt, "ok"), true);
    const stats = callOf(serviceFrom(deps), "stats");
    assert.equal(readOf(stats, "lessonsCount"), 1);
  });
});

describe("lib/lessons/wire 的清算补档", () => {
  afterEach(() => {
    dbCtl.open = null;
  });

  it("规则库不可信且记录未取走时只告警", async () => {
    const row: FakeLedgerRow = {
      sessionId: SESSION_ID,
      project: PROJECT,
      violated: ["rule-1"],
      passed: [],
    };
    const db = dbRigOf({ cards: [cardOf()], usable: false, pending: [row], ledgerRows: [row] });
    dbCtl.open = () => db.db;
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    await emit(rig, SESSION_DISPOSED, { id: SESSION_ID });
    await flush();
    assert.equal(db.settlements.length, 0);
    assert.equal(
      loggedText().includes(`[sentinel] lesson settle failed: ${SESSION_ID} / ${PROJECT}`),
      true,
    );
  });

  it("规则库不可信但记录已被取走时按结清算", async () => {
    const consumed: FakeLedgerRow = {
      sessionId: SESSION_ID,
      project: PROJECT,
      violated: [],
      passed: [],
    };
    const row: FakeLedgerRow = {
      sessionId: SESSION_ID,
      project: PROJECT,
      violated: ["rule-1"],
      passed: [],
    };
    const db = dbRigOf({ usable: false, pending: [row], ledgerRows: [consumed] });
    dbCtl.open = () => db.db;
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    await emit(rig, SESSION_DISPOSED, { id: SESSION_ID });
    await flush();
    assert.equal(db.settlements.length, 0, "记录已空时无需再取一次");
    assert.equal(loggedText().includes(SETTLE_FAILED), false);
  });

  it("写入时记录被别的进程取走时整桶放过，不重复结算", async () => {
    const row: FakeLedgerRow = {
      sessionId: SESSION_ID,
      project: PROJECT,
      violated: [],
      passed: ["rule-1"],
    };
    const db = dbRigOf({ cards: [cardOf()], pending: [row], ledgerRows: [row] });
    db.saveReplies.push("consumed");
    dbCtl.open = () => db.db;
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    await emit(rig, SESSION_DISPOSED, { id: SESSION_ID });
    await flush();
    assert.equal(db.saved.length, 1, "写回尝试过一次");
    assert.equal(db.settlements.length, 0, "记录已被取走，本进程不再结算");
    assert.equal(loggedText().includes(SETTLE_FAILED), false);
  });

  it("记录读取抛错时只告警", async () => {
    const db = dbRigOf();
    db.db["pendingLedger"] = (): never => {
      throw new Error(PENDING_BOOM);
    };
    dbCtl.open = () => db.db;
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    await emit(rig, SESSION_DISPOSED, { id: SESSION_ID });
    await flush();
    assert.equal(loggedText().includes(`[sentinel] lesson settle failed: ${PENDING_BOOM}`), true);
  });

  it("同一会话连续排队时前一笔失败不挡后一笔，队列最终自清", async () => {
    const db = dbRigOf();
    db.db["pendingLedger"] = (): never => {
      throw new Error(PENDING_BOOM);
    };
    dbCtl.open = () => db.db;
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    const listener = rig.listeners.get(SESSION_DISPOSED)?.[0];
    assert.ok(listener !== undefined);
    listener({ id: SESSION_ID });
    listener({ id: SESSION_ID });
    await flush();
    assert.equal(loggedText().includes(`[sentinel] lesson settle failed: ${PENDING_BOOM}`), true);
  });

  it("卸载结算时补算失败只告警，不挡关库", async () => {
    const db = dbRigOf();
    db.pendingAllThrows = true;
    dbCtl.open = () => db.db;
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    const recovery = await mountOf(rig, RECOVERY_EFFECT);
    await recovery();
    await flush();
    const dispose = await mountOf(rig, SETTLE_EFFECT);
    await dispose();
    assert.equal(
      loggedText().includes(`[sentinel] lesson ledger recovery failed: ${PENDING_BOOM}`),
      true,
    );
    assert.equal(db.closeCount.value, 1, "补算失败也要关库");
  });

  it("在场桶结算抛错时卸载仍关库并记一条 dispose 失败", async () => {
    const db = dbRigOf();
    dbCtl.open = () => db.db;
    db.db["settleLedgerNow"] = (): never => {
      throw new Error(SETTLE_BOOM);
    };
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    await preStepOf(rig, agentRigOf().agent);
    const dispose = await mountOf(rig, SETTLE_EFFECT);
    await dispose();
    assert.equal(loggedText().includes(`[sentinel] lesson dispose failed: ${SETTLE_BOOM}`), true);
    assert.equal(db.closeCount.value, 1, "结算失败也必须关库");
  });

  it("开机补算失败时只告警", async () => {
    const db = dbRigOf();
    db.pendingAllThrows = true;
    dbCtl.open = () => db.db;
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    const dispose = await mountOf(rig, RECOVERY_EFFECT);
    await dispose();
    await flush();
    assert.equal(
      loggedText().includes(`[sentinel] lesson ledger recovery failed: ${PENDING_BOOM}`),
      true,
    );
  });

  it("记录已被别处取走时不再告警", async () => {
    const consumed: FakeLedgerRow = {
      sessionId: SESSION_ID,
      project: PROJECT,
      violated: [],
      passed: [],
    };
    const row: FakeLedgerRow = {
      sessionId: SESSION_ID,
      project: PROJECT,
      violated: ["rule-1"],
      passed: [],
    };
    const db = dbRigOf({ cards: [], pending: [row], ledgerRows: [consumed] });
    dbCtl.open = () => db.db;
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    await emit(rig, SESSION_DISPOSED, { id: SESSION_ID });
    await flush();
    assert.equal(db.settlements.length, 0, "空队列无需再取一次");
    assert.equal(loggedText().includes(SETTLE_FAILED), false);
  });

  it("没有库时在场桶结束只告警", async () => {
    const rig = rigOf();
    wireLessons(rig.host, depsOf(settingsOf({ lessonsInjectEnabled: false })).deps);
    await preStepOf(rig, agentRigOf().agent);
    await emit(rig, SESSION_DISPOSED, { id: SESSION_ID });
    await flush();
    assert.equal(
      loggedText().includes(`[sentinel] lesson settle failed: ${SESSION_ID} / ${PROJECT}`),
      true,
    );
  });

  it("没有库时在场表不按上限裁剪，最早那条仍可结算", async () => {
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    for (let index = 0; index <= 200; index += 1) {
      const agent = agentRigOf({ id: `s${index}` });
      // oxlint-disable-next-line eslint/no-await-in-loop -- 在场表按到达顺序增长，必须逐条投递
      await preStepOf(rig, agent.agent);
    }
    await emit(rig, SESSION_DISPOSED, { id: "s0" });
    await flush();
    assert.equal(
      loggedText().includes(`[sentinel] lesson settle failed: s0 / ${PROJECT}`),
      true,
      "没有库时不能丢桶，最早那条仍要尝试结算",
    );
  });

  it("在场表超过上限时丢最早那条", async () => {
    const db = dbRigOf();
    dbCtl.open = () => db.db;
    const rig = rigOf();
    wireLessons(rig.host, depsOf(settingsOf({ lessonsInjectEnabled: false })).deps);
    for (let index = 0; index <= 200; index += 1) {
      const agent = agentRigOf({ id: `s${index}` });
      // oxlint-disable-next-line eslint/no-await-in-loop -- 在场表按到达顺序淘汰，必须逐条投递
      await preStepOf(rig, agent.agent);
    }
    await emit(rig, SESSION_DISPOSED, { id: "s0" });
    await flush();
    assert.equal(db.settlements.length, 0, "最早那条已不在场，不会落定");
  });

  it("已清算表超过上限时最早会话重新可结算", async () => {
    const db = dbRigOf();
    dbCtl.open = () => db.db;
    const rig = rigOf();
    wireLessons(rig.host, depsOf(settingsOf({ lessonsInjectEnabled: false })).deps);
    for (let index = 0; index <= 200; index += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- 已清算表按落定顺序淘汰，必须逐条投递
      await emit(rig, SESSION_DISPOSED, { id: `s${index}` });
    }
    await flush();
    db.pending.push({ sessionId: "s0", project: PROJECT, violated: [], passed: [] });
    await emit(rig, SESSION_DISPOSED, { id: "s0" });
    await flush();
    assert.equal(db.settlements.length, 1);
    assert.equal(db.settlements[0]?.countExposure, true, "最早那条已被淘汰，重新按首次结算");
  });
});

describe("lib/lessons/wire 的 JSONL 回退", () => {
  afterEach(() => {
    dbCtl.open = null;
  });

  it("没有库时流水可读，事件流水不受规则卡容量上限裁剪", async () => {
    dbCtl.open = () => null;
    const file = lessonPaths().jsonl;
    await appendFile(file, `${JSON.stringify({ project: PROJECT })}\n`);
    const settings = settingsOf();
    const rig = rigOf();
    const deps = depsOf(settings);
    wireLessons(rig.host, deps.deps);
    const service = serviceFrom(deps);
    const before = Number(readOf(callOf(service, "stats"), "lessonsCount"));
    assert.equal(Number.isInteger(before), true);
    const receipts = await Promise.all(
      ["a", "b", "c"].map((signature) =>
        callOf(service, "report", { category: CATEGORY, signature }),
      ),
    );
    for (const receipt of receipts) {
      assert.equal(readOf(receipt, "ok"), false, "没有规则库时卡片写不进去");
      assert.equal(readOf(receipt, "reason"), PERSIST_FAILED);
    }
    const stats = callOf(service, "stats");
    assert.equal(readOf(stats, "lessonsCount"), before + 3);
    const recent = callOf(service, "recentLessons", undefined, 0);
    assert.ok(Array.isArray(recent));
    assert.equal(recent.length, before + 3);
    const scoped = callOf(service, "recentLessons", "missing");
    assert.deepEqual(scoped, []);
    const lines = readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0);
    const [last] = lines.slice(-1);
    assert.ok(last !== undefined);
    settings.lessonsMaxLessonsBytes = Buffer.byteLength(last);
    const after = callOf(service, "stats");
    assert.equal(readOf(after, "lessonsCount"), before + 3, "规则卡容量上限不裁事件流水");
  });

  it("没有库时写卡回执是落盘失败", async () => {
    dbCtl.open = () => null;
    const rig = rigOf();
    const deps = depsOf(settingsOf({ lessonsPromoteThreshold: 1 }));
    wireLessons(rig.host, deps.deps);
    const receipt = await callOf(serviceFrom(deps), "report", {
      category: CATEGORY,
      signature: SIGNATURE,
    });
    assert.equal(readOf(receipt, "ok"), false);
    assert.equal(readOf(receipt, "reason"), PERSIST_FAILED);
  });
});

describe("lib/lessons/wire 的衰减定时器", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("按间隔连排，卸载撤掉在等的那一轮", async () => {
    const timer = timerRigOf();
    const rig = rigOf({ services: { "std:timer": timer.service } });
    const spy = vi.spyOn(LessonStore.prototype, "runDecay").mockResolvedValue({
      demoted: 0,
      undeterminable: 0,
    });
    wireLessons(rig.host, depsOf(settingsOf({ decayIntervalMs: 1234 })).deps);
    const dispose = await mountOf(rig, DECAY_EFFECT);
    await flush();
    assert.equal(spy.mock.calls.length, 1);
    assert.deepEqual(timer.delays, [1234]);
    const [tick] = timer.callbacks;
    assert.ok(tick !== undefined);
    tick();
    await flush();
    assert.equal(spy.mock.calls.length, 2);
    assert.deepEqual(timer.delays, [1234, 1234]);
    await dispose();
    assert.equal(timer.disposed.count, 1);
  });

  it("开关关闭时照常排下一轮但不跑衰减", async () => {
    const timer = timerRigOf();
    const rig = rigOf({ services: { "std:timer": timer.service } });
    const spy = vi.spyOn(LessonStore.prototype, "runDecay").mockResolvedValue({
      demoted: 0,
      undeterminable: 0,
    });
    wireLessons(rig.host, depsOf(settingsOf({ lessonsEnabled: false })).deps);
    const dispose = await mountOf(rig, DECAY_EFFECT);
    await flush();
    assert.equal(spy.mock.calls.length, 0);
    assert.equal(timer.delays.length, 1);
    await dispose();
  });

  it("衰减抛错只告警且仍排下一轮", async () => {
    const timer = timerRigOf();
    const rig = rigOf({ services: { "std:timer": timer.service } });
    vi.spyOn(LessonStore.prototype, "runDecay").mockRejectedValue(new Error("decay boom"));
    wireLessons(rig.host, depsOf().deps);
    const dispose = await mountOf(rig, DECAY_EFFECT);
    await flush();
    assert.equal(loggedText().includes("[sentinel] lesson decay failed: decay boom"), true);
    assert.equal(timer.delays.length, 1);
    await dispose();
  });

  it("卸载时等本轮跑完且不再排下一轮", async () => {
    const timer = timerRigOf();
    const rig = rigOf({ services: { "std:timer": timer.service } });
    vi.spyOn(LessonStore.prototype, "runDecay").mockImplementation(async () => {
      await sleep(20);
      return { demoted: 0, undeterminable: 0 };
    });
    wireLessons(rig.host, depsOf().deps);
    const dispose = await mountOf(rig, DECAY_EFFECT);
    await flush();
    await dispose();
    assert.equal(timer.delays.length, 0, "停下之后不再排下一轮");
  });

  it("卸载后已排的回调不再起新一轮", async () => {
    const timer = timerRigOf({ dispose: false });
    const rig = rigOf({ services: { "std:timer": timer.service } });
    const spy = vi.spyOn(LessonStore.prototype, "runDecay").mockResolvedValue({
      demoted: 0,
      undeterminable: 0,
    });
    wireLessons(rig.host, depsOf().deps);
    const dispose = await mountOf(rig, DECAY_EFFECT);
    await flush();
    assert.equal(timer.delays.length, 1);
    await dispose();
    const [tick] = timer.callbacks;
    assert.ok(tick !== undefined);
    tick();
    await flush();
    assert.equal(spy.mock.calls.length, 1, "停下之后回调不再跑衰减");
    assert.equal(timer.delays.length, 1, "也不再排下一轮");
  });

  it("改间隔时撤掉在等的一轮并按新间隔重排", async () => {
    const timer = timerRigOf();
    const settings = settingsOf({ decayIntervalMs: 1000 });
    const rig = rigOf({
      services: { "std:timer": timer.service, [SETTINGS_READER]: { read: () => settings } },
    });
    vi.spyOn(LessonStore.prototype, "runDecay").mockResolvedValue({
      demoted: 0,
      undeterminable: 0,
    });
    wireLessons(rig.host, depsOf(settings).deps);
    const dispose = await mountOf(rig, DECAY_EFFECT);
    await flush();
    assert.deepEqual(timer.delays, [1000]);
    await emit(rig, SETTINGS_UPDATED_EVENT, "other", 2);
    assert.equal(timer.disposed.count, 0, "间隔没变不动在等的那一轮");
    assert.deepEqual(timer.delays, [1000]);
    Object.assign(settings, { decayIntervalMs: 2000 });
    await emit(rig, SETTINGS_UPDATED_EVENT, "other", 2);
    assert.equal(timer.disposed.count, 1, "在等的那一轮被撤掉");
    assert.deepEqual(timer.delays, [1000, 2000]);
    await dispose();
  });

  it("设置条目已撤时收到文档更新不读快照，也不打回落告警", async () => {
    const timer = timerRigOf();
    const rig = rigOf({ services: { "std:timer": timer.service } });
    const settings = settingsOf({ decayIntervalMs: 1000 });
    const base = depsOf(settings);
    let reads = 0;
    const deps: LessonsDeps = {
      ...base.deps,
      config: () => {
        reads += 1;
        return settings;
      },
    };
    vi.spyOn(LessonStore.prototype, "runDecay").mockResolvedValue({
      demoted: 0,
      undeterminable: 0,
    });
    wireLessons(rig.host, deps);
    const dispose = await mountOf(rig, DECAY_EFFECT);
    await flush();
    const readsAfterMount = reads;
    await emit(rig, SETTINGS_UPDATED_EVENT, "other", 2);
    assert.equal(reads, readsAfterMount, "接口已撤：事件回调不再读配置快照");
    assert.equal(loggedText().includes("设置接口（条目 sentinel-settings）不可用"), false);
    assert.equal(timer.disposed.count, 0, "接口不可读时不动在等的那一轮");
    await dispose();
    assert.equal(timer.disposed.count, 1, "卸载仍撤掉定时器");
  });

  it("宿主没有 get 时设置更新事件短路：不读间隔、不重排，卸载仍释放定时器", async () => {
    const timer = timerRigOf();
    const rig = rigOf({ get: false });
    const settings = settingsOf({ decayIntervalMs: 1000 });
    let reads = 0;
    const runtimeFace = {
      get: (name: string): unknown => (name === "std:timer" ? timer.service : undefined),
      deps: {
        config: (): SentinelSettings => {
          reads += 1;
          return settings;
        },
      },
      store: {
        runDecay: async (): Promise<{ demoted: number; undeterminable: number }> => ({
          demoted: 0,
          undeterminable: 0,
        }),
      },
    };
    // 衰减定时器只经 get、deps.config、store.runDecay 三个面取值，其余运行期字段本用例不触达。
    // type-escape: 替身只实现这几位。
    const runtime = runtimeFace as unknown as LessonsRuntime;
    wireDecayTimer(rig.host, runtime);
    const dispose = await mountOf(rig, DECAY_EFFECT);
    await flush();
    assert.deepEqual(timer.delays, [1000]);
    const readsAfterMount = reads;
    Object.assign(settings, { decayIntervalMs: 2000 });
    await emit(rig, SETTINGS_UPDATED_EVENT, "other", 2);
    assert.equal(reads, readsAfterMount, "宿主没有 get：设置更新事件不得再读配置间隔");
    assert.deepEqual(timer.delays, [1000], "读不到新间隔时不得按新值重排");
    assert.equal(timer.disposed.count, 0, "短路的设置更新不得撤掉在等的那一轮");
    assert.equal(
      loggedText().includes("设置接口（条目 sentinel-settings）不可用"),
      false,
      "残缺宿主不产生设置条目缺失的回落告警",
    );
    await dispose();
    assert.equal(timer.disposed.count, 1, "卸载时仍释放定时器");
  });

  it("取值接口在线时事件路径按新间隔重排", async () => {
    const timer = timerRigOf();
    const settings = settingsOf({ decayIntervalMs: 1000 });
    const rig = rigOf({
      services: { "std:timer": timer.service, [SETTINGS_READER]: { read: () => settings } },
    });
    vi.spyOn(LessonStore.prototype, "runDecay").mockResolvedValue({
      demoted: 0,
      undeterminable: 0,
    });
    wireLessons(rig.host, depsOf(settings).deps);
    const dispose = await mountOf(rig, DECAY_EFFECT);
    await flush();
    assert.deepEqual(timer.delays, [1000]);
    Object.assign(settings, { decayIntervalMs: 3000 });
    await emit(rig, SETTINGS_UPDATED_EVENT, "other", 2);
    assert.deepEqual(timer.delays, [1000, 3000]);
    await dispose();
  });

  it("本轮在跑时改间隔只记下，跑完按新值排", async () => {
    const timer = timerRigOf();
    const settings = settingsOf({ decayIntervalMs: 1000 });
    const rig = rigOf({
      services: { "std:timer": timer.service, [SETTINGS_READER]: { read: () => settings } },
    });
    vi.spyOn(LessonStore.prototype, "runDecay").mockImplementation(async () => {
      await sleep(20);
      return { demoted: 0, undeterminable: 0 };
    });
    wireLessons(rig.host, depsOf(settings).deps);
    const dispose = await mountOf(rig, DECAY_EFFECT);
    await flush();
    assert.deepEqual(timer.delays, [], "本轮没跑完前不排下一轮");
    Object.assign(settings, { decayIntervalMs: 2000 });
    await emit(rig, SETTINGS_UPDATED_EVENT, "other", 2);
    assert.equal(timer.disposed.count, 0, "本轮在跑，先不动已排的定时器");
    assert.deepEqual(timer.delays, []);
    await sleep(40);
    await flush();
    assert.deepEqual(timer.delays, [2000], "跑完按实时读取间隔排下一轮");
    await dispose();
  });

  it("timer 注册抛错只告警，不再排下一轮", async () => {
    const timer = timerRigOf({ throws: true });
    const rig = rigOf({ services: { "std:timer": timer.service } });
    vi.spyOn(LessonStore.prototype, "runDecay").mockResolvedValue({
      demoted: 0,
      undeterminable: 0,
    });
    wireLessons(rig.host, depsOf(settingsOf({ decayIntervalMs: 1234 })).deps);
    const dispose = await mountOf(rig, DECAY_EFFECT);
    await flush();
    assert.equal(timer.delays.length, 0);
    assert.equal(loggedText().includes("lesson decay timer registration failed: timer boom"), true);
    await dispose();
  });

  it("timer 不回撤除器时提示不再重排", async () => {
    const timer = timerRigOf({ dispose: false });
    const rig = rigOf({ services: { "std:timer": timer.service } });
    const spy = vi.spyOn(LessonStore.prototype, "runDecay").mockResolvedValue({
      demoted: 0,
      undeterminable: 0,
    });
    wireLessons(rig.host, depsOf(settingsOf({ decayIntervalMs: 1234 })).deps);
    const dispose = await mountOf(rig, DECAY_EFFECT);
    await flush();
    assert.deepEqual(timer.delays, [1234]);
    assert.equal(
      loggedText().includes("lesson decay timer registration returned no disposer"),
      true,
    );
    const [tick] = timer.callbacks;
    assert.ok(tick !== undefined);
    tick();
    await flush();
    assert.deepEqual(timer.delays, [1234, 1234], "回调仍会再排一次，并再提示一次");
    assert.equal(spy.mock.calls.length, 2);
    await dispose();
  });

  it("timer 缺位时不登记效果", () => {
    const rig = rigOf();
    wireLessons(rig.host, depsOf().deps);
    assert.equal(
      rig.effects.some((entry) => entry.label === DECAY_EFFECT),
      false,
    );
  });
});

describe("lib/lessons/wire 的服务方法探针", () => {
  it("服务对象存在但方法不是函数时不接线", () => {
    const rig = rigOf({
      services: { systemPrompt: {}, commands: {}, llm: { stream: 7 }, "std:timer": {} },
    });
    wireLessons(rig.host, depsOf().deps);
    assert.equal(
      rig.effects.some((entry) => entry.label === PROMPT_EFFECT),
      false,
    );
    assert.equal(
      rig.effects.some((entry) => entry.label === DIGEST_COMMAND_EFFECT),
      false,
    );
    assert.equal(
      rig.effects.some((entry) => entry.label === DECAY_EFFECT),
      false,
    );
  });
});
