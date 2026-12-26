// test/client/pages.dom.test.ts —— 分区页的真实挂载面：控件分型、部署值读数、保存/撤销/越界阻断。

import { afterEach, beforeEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { GatePage } from "../../src/pages/gate.ts";
import { GuardPage } from "../../src/pages/guard.ts";
import { RescuePage } from "../../src/pages/rescue.ts";
import { OverviewPage } from "../../src/pages/overview.ts";
import { LessonsPage } from "../../src/pages/lessons.ts";
import { deploymentItems } from "../../src/pages/shared.ts";
import type { ConfigScope, FormSnapshot, PageProps } from "../../src/pages/shared.ts";
import type {
  RemoteRuleDetail,
  RemoteRuleView,
  RemoteRulesReply,
  SentinelReader,
} from "../../src/remote.ts";
import type { SentinelStateView } from "../../lib/remote/schema.ts";
import type {
  SessionAutoResumeItem,
  SessionAutoResumeView,
} from "@deepseek-ai/dsh-session-auto-resume/types";
import { brandString } from "@deepseek-ai/dsh-brand";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { UI_MESSAGES } from "../../src/ui-messages.ts";
import type { Translate } from "../../src/ui-messages.ts";
import { BUILTIN_BASE } from "../../lib/settings-schema.ts";

// type-escape: happy-dom 里的 React act 开关只存在于运行期全局，官方没有类型面。
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ZH = UI_MESSAGES.zh;
const zhMessages: Record<string, string> = ZH;
const tZh: Translate = (key, params) =>
  (zhMessages[key] ?? key).replaceAll(/\{(?<name>\w+)\}/gu, (_all: string, name: string) => {
    const param = params?.[name];
    return typeof param === "string" || typeof param === "number" ? `${param}` : "";
  });

type PageComponent = (
  props: PageProps & { readonly reader: SentinelReader | undefined },
) => React.ReactNode;

const BASE_VALUE: Record<string, unknown> = { ...BUILTIN_BASE };
const REACT_PROPS_KEY_PREFIX = "__reactProps$";
const ARIA_CHECKED = "aria-checked";
const SAVE_FIELD = "save";
const DISCARD_FIELD = "discard";
const TEXTAREA_TAG = "TEXTAREA";
const MAX_RESUMES_FIELD = "rescueMaxResumes";
const ACTION_BUTTON = "button.dsu-btn";

function snapshotOf(
  overrides: Record<string, unknown> = {},
  status: FormSnapshot["status"] = "ready",
  writable = true,
): FormSnapshot {
  return { status, writable, value: { ...BASE_VALUE, ...overrides }, revision: 0 };
}

const accept = (): Promise<boolean> => Promise.resolve(true);

function noopRelease(): void {
  // 占位：延迟写入的落定器，用例开头就会替换成真正的 resolve。
}

interface ScopeRig {
  readonly scope: ConfigScope;
  readonly setCalls: [string, unknown][];
  readonly unsetCalls: string[];
  readonly snapshot: () => FormSnapshot;
}

function scopeOf(
  options: {
    snapshot?: FormSnapshot;
    set?: (field: string, value: unknown) => Promise<boolean>;
    unset?: (field: string) => Promise<boolean>;
  } = {},
): ScopeRig {
  const listeners = new Set<() => void>();
  let current = options.snapshot ?? snapshotOf();
  const setCalls: [string, unknown][] = [];
  const unsetCalls: string[] = [];
  const announce = (next: FormSnapshot): void => {
    current = next;
    for (const listener of listeners) {
      listener();
    }
  };
  const scope: ConfigScope = {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: async (field, value) => {
      setCalls.push([field, value]);
      const accepted = await (options.set ?? accept)(field, value);
      if (accepted) {
        announce({ ...current, value: { ...current.value, [field]: value } });
      }
      return accepted;
    },
    unset: async (field) => {
      unsetCalls.push(field);
      const accepted = await (options.unset ?? accept)(field);
      if (accepted) {
        const nextValue = Object.fromEntries(
          Object.entries(current.value).filter(([key]) => key !== field),
        );
        announce({ ...current, value: nextValue });
      }
      return accepted;
    },
  };
  return { scope, setCalls, unsetCalls, snapshot: () => current };
}

let win: Window;
let container: HTMLElement;
let root: Root | null = null;

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- 串行清微任务，不能并发（React 提交顺序）
    await Promise.resolve();
  }
}

async function renderPage(
  page: PageComponent,
  scope: ConfigScope,
  extra: { readonly reader?: SentinelReader } = {},
): Promise<void> {
  const mounted = root ?? createRoot(container);
  root = mounted;
  await act(async () => {
    mounted.render(React.createElement(page, { t: tZh, scope, reader: extra.reader }));
    await settle();
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await settle();
  });
}

function controlOf(field: string): HTMLInputElement | HTMLTextAreaElement {
  const node = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    `[data-field="${field}"]`,
  );
  assert.ok(node !== null, `${field} 控件已渲染`);
  return node;
}

function buttonOf(field: string): HTMLElement {
  const node = container.querySelector<HTMLElement>(`button[data-field="${field}"]`);
  assert.ok(node !== null, `${field} 按钮已渲染`);
  return node;
}

function reactPropsOf(element: Element): Record<string, unknown> {
  const key = Object.keys(element).find((name) => name.startsWith(REACT_PROPS_KEY_PREFIX));
  assert.ok(key !== undefined, "拿到 React props");
  // type-escape: React 内部 props 私有键，类型层不暴露
  const props = Reflect.get(element, key) as Record<string, unknown> | undefined;
  return props ?? {};
}

async function changeField(field: string, value: string): Promise<void> {
  const props = reactPropsOf(controlOf(field));
  assert.equal(typeof props["onChange"], "function", `${field} 的 onChange 已挂上`);
  await act(async () => {
    (props["onChange"] as (event: { target: { value: string } }) => void)({ target: { value } });
    await settle();
  });
}

async function fireClick(field: string): Promise<void> {
  const props = reactPropsOf(buttonOf(field));
  assert.equal(typeof props["onClick"], "function", `${field} 的 onClick 已挂上`);
  await act(async () => {
    (props["onClick"] as () => void)();
    await settle();
  });
}

function textOf(): string {
  return container.textContent;
}

function mountWindow(): void {
  win = new Window();
  // type-escape: 测试把 happy-dom 的全局挂到 Node globalThis 上，类型层没有这条桥
  const globals = globalThis as unknown as Record<string, unknown>;
  Object.defineProperty(globals, "window", { value: win, configurable: true, writable: true });
  Object.defineProperty(globals, "document", {
    value: win.document,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globals, "navigator", {
    value: win.navigator,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globals, "Node", { value: win.Node, configurable: true, writable: true });
  // type-escape: happy-dom 的 createElement 签名与 lib.dom 不同，这里只需要一个挂载容器
  container = win.document.createElement("div") as unknown as HTMLElement;
  // type-escape: happy-dom body 的 append 签名与 lib.dom 不同，只用到追加一个节点
  (win.document.body as unknown as { append: (child: unknown) => void }).append(container);
}

async function unmountWindow(): Promise<void> {
  if (root !== null) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  await win.happyDOM.close();
  // type-escape: 测试把 happy-dom 的全局挂到 Node globalThis 上，类型层没有这条桥
  const globals = globalThis as unknown as Record<string, unknown>;
  delete globals["window"];
  delete globals["document"];
  delete globals["navigator"];
  delete globals["Node"];
}

describe("分区页挂载面", () => {
  beforeEach(mountWindow);

  afterEach(unmountWindow);

  it("部署值读数按四种显示口径渲染", () => {
    const rig = scopeOf({
      snapshot: snapshotOf({
        maxRootDepth: 4,
        gateStdoutMaxBytes: undefined,
        guardEnabled: true,
        gatePnpmScripts: "check",
      }),
    });
    assert.deepEqual(
      deploymentItems(tZh, rig.scope.getSnapshot().value, [
        "maxRootDepth",
        "gateStdoutMaxBytes",
        "guardEnabled",
        "gatePnpmScripts",
      ]),
      [
        `${tZh("f_maxRootDepth")}: 4`,
        `${tZh("f_gateStdoutMaxBytes")}: -`,
        `${tZh("f_guardEnabled")}: true`,
        `${tZh("f_gatePnpmScripts")}: check`,
      ],
    );
  });

  it("守卫页把开关与多行列表各自渲染成对应控件", async () => {
    const rig = scopeOf({
      snapshot: snapshotOf({
        guardEnabled: true,
        guardJudgeStats: false,
        guardExtraSecretPatterns: ["a", "b"],
      }),
    });
    await renderPage(GuardPage, rig.scope);
    assert.equal(controlOf("guardEnabled").getAttribute(ARIA_CHECKED), "true");
    assert.equal(controlOf("guardJudgeStats").getAttribute(ARIA_CHECKED), "false");
    const list = controlOf("guardExtraSecretPatterns");
    assert.equal(list.tagName, TEXTAREA_TAG);
    assert.equal(list.value, "a\nb");
    assert.ok(textOf().includes(ZH.h_guardExtraSecretPatterns));
    await fireClick("guardEnabled");
    assert.equal(controlOf("guardEnabled").getAttribute(ARIA_CHECKED), "false");
    assert.equal(buttonOf(SAVE_FIELD).hasAttribute("disabled"), false);
  });

  it("中断恢复页十四个键各有一个控件，开关带说明", async () => {
    const rig = scopeOf({ snapshot: snapshotOf({ rescueUnfinishedSteerMode: true }) });
    await renderPage(RescuePage, rig.scope);
    assert.equal(container.querySelectorAll('input,textarea,button[role="switch"]').length, 14);
    assert.equal(controlOf("rescueUnfinishedSteerMode").getAttribute(ARIA_CHECKED), "true");
    assert.ok(textOf().includes(ZH.h_rescueUnfinishedSteerMode));
  });

  it("非数组、非字符串、非数值的存量各按空值渲染", async () => {
    const guard = scopeOf({ snapshot: snapshotOf({ guardExtraSecretPatterns: "broken" }) });
    await renderPage(GuardPage, guard.scope);
    assert.equal(controlOf("guardExtraSecretPatterns").value, "");
    const gate = scopeOf({ snapshot: snapshotOf({ gatePnpmScripts: 7 }) });
    await renderPage(GatePage, gate.scope);
    assert.equal(controlOf("gatePnpmScripts").value, "");
    const rescue = scopeOf({ snapshot: snapshotOf({ rescueMaxResumes: "9" }) });
    await renderPage(RescuePage, rescue.scope);
    assert.equal(controlOf(MAX_RESUMES_FIELD).value, "");
  });

  it("加载中与不可用各退成一句话", async () => {
    const loading = scopeOf({ snapshot: snapshotOf({}, "loading") });
    await renderPage(GuardPage, loading.scope);
    assert.ok(textOf().includes(tZh("formLoading")));
    const unavailable = scopeOf({ snapshot: snapshotOf({}, "unavailable") });
    await renderPage(GuardPage, unavailable.scope);
    assert.ok(textOf().includes(tZh("formUnavailable")));
  });

  it("只读快照把控件与保存一起禁掉", async () => {
    const rig = scopeOf({ snapshot: snapshotOf({}, "ready", false) });
    await renderPage(GuardPage, rig.scope);
    assert.equal(controlOf("guardEnabled").hasAttribute("disabled"), true);
    assert.equal(container.querySelectorAll("[disabled]").length >= 5, true);
    assert.ok(textOf().includes(tZh("readOnlyLabel")));
  });

  it("改动进入草稿，保存只写差异并回落干净态", async () => {
    const rig = scopeOf({ snapshot: snapshotOf({ rescueMaxResumes: 3 }) });
    await renderPage(RescuePage, rig.scope);
    await changeField(MAX_RESUMES_FIELD, "5");
    await flush();
    assert.equal(buttonOf(SAVE_FIELD).hasAttribute("disabled"), false);
    assert.ok(textOf().includes(tZh("dirtyLabel", { count: "1" })));
    await fireClick(SAVE_FIELD);
    await flush();
    assert.deepEqual(rig.setCalls, [[MAX_RESUMES_FIELD, 5]]);
    assert.equal(buttonOf(SAVE_FIELD).hasAttribute("disabled"), true);
    assert.ok(textOf().includes(tZh("cleanLabel")));
  });

  it("保存期间的另一笔改动不随本次提交一起清掉", async () => {
    let release: (value: boolean) => void = noopRelease;
    // oxlint-disable-next-line promise/avoid-new -- 需要手动控制写入落定的时机
    const pending = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const rig = scopeOf({ snapshot: snapshotOf({ rescueMaxResumes: 3 }), set: () => pending });
    await renderPage(RescuePage, rig.scope);
    await changeField(MAX_RESUMES_FIELD, "5");
    await flush();
    await fireClick(SAVE_FIELD);
    await flush();
    assert.ok(textOf().includes(tZh("savingLabel")));
    await changeField("rescueMaxContinues", "2");
    await act(async () => {
      release(true);
      await pending;
      await settle();
    });
    assert.equal(buttonOf(SAVE_FIELD).hasAttribute("disabled"), false);
    assert.equal(controlOf("rescueMaxContinues").value, "2");
  });

  it("保存未落定时再次点击不会并发写同一份表单", async () => {
    let release: (value: boolean) => void = noopRelease;
    // oxlint-disable-next-line promise/avoid-new -- 需要手动控制写入落定的时机
    const pending = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const rig = scopeOf({ snapshot: snapshotOf({ rescueMaxResumes: 3 }), set: () => pending });
    await renderPage(RescuePage, rig.scope);
    await changeField(MAX_RESUMES_FIELD, "5");
    await flush();
    await fireClick(SAVE_FIELD);
    await flush();
    assert.equal(rig.setCalls.length, 1);
    await fireClick(SAVE_FIELD);
    await flush();
    assert.equal(rig.setCalls.length, 1);
    await act(async () => {
      release(true);
      await pending;
      await settle();
    });
    assert.equal(rig.setCalls.length, 1);
  });

  it("中途被拒绝时把已写入的键清出草稿，未写入的仍是脏的", async () => {
    const rig = scopeOf({
      snapshot: snapshotOf({ rescueMaxResumes: 3, rescueMaxContinues: 2 }),
      set: (field) => Promise.resolve(field === MAX_RESUMES_FIELD),
    });
    await renderPage(RescuePage, rig.scope);
    await changeField(MAX_RESUMES_FIELD, "5");
    await changeField("rescueMaxContinues", "4");
    await flush();
    await fireClick(SAVE_FIELD);
    await flush();
    assert.deepEqual(rig.setCalls, [
      [MAX_RESUMES_FIELD, 5],
      ["rescueMaxContinues", 4],
    ]);
    assert.ok(textOf().includes(tZh("dirtyLabel", { count: "1" })));
    assert.equal(controlOf(MAX_RESUMES_FIELD).value, "5");
    assert.equal(controlOf("rescueMaxContinues").value, "4");
  });

  it("清空一格按 unset 提交", async () => {
    const rig = scopeOf({ snapshot: snapshotOf({ rescueMaxResumes: 3 }) });
    await renderPage(RescuePage, rig.scope);
    await changeField(MAX_RESUMES_FIELD, "");
    await flush();
    await fireClick(SAVE_FIELD);
    await flush();
    assert.deepEqual(rig.unsetCalls, [MAX_RESUMES_FIELD]);
    assert.deepEqual(rig.setCalls, []);
    assert.equal(controlOf(MAX_RESUMES_FIELD).value, "");
  });

  it("没有脏键时保存按钮直接返回", async () => {
    const rig = scopeOf({ snapshot: snapshotOf({ rescueMaxResumes: 3 }) });
    await renderPage(RescuePage, rig.scope);
    await fireClick(SAVE_FIELD);
    await flush();
    assert.deepEqual(rig.setCalls, []);
  });

  it("宿主拒绝一次写入时停在脏态并提示", async () => {
    const rig = scopeOf({
      snapshot: snapshotOf({ rescueMaxResumes: 3 }),
      set: () => Promise.resolve(false),
    });
    await renderPage(RescuePage, rig.scope);
    await changeField(MAX_RESUMES_FIELD, "5");
    await flush();
    await fireClick(SAVE_FIELD);
    await flush();
    assert.ok(textOf().includes(tZh("saveRejected")));
    assert.equal(buttonOf(SAVE_FIELD).hasAttribute("disabled"), false);
  });

  it("写入抛错按失败文案处理", async () => {
    const rig = scopeOf({
      snapshot: snapshotOf({ rescueMaxResumes: 3 }),
      set: () => Promise.reject(new Error("disk full")),
    });
    await renderPage(RescuePage, rig.scope);
    await changeField(MAX_RESUMES_FIELD, "5");
    await flush();
    await fireClick(SAVE_FIELD);
    await flush();
    assert.ok(textOf().includes(tZh("saveFailed", { message: "disk full" })));
  });

  it("撤销把草稿清回快照", async () => {
    const rig = scopeOf({ snapshot: snapshotOf({ rescueMaxResumes: 3 }) });
    await renderPage(RescuePage, rig.scope);
    await changeField(MAX_RESUMES_FIELD, "5");
    await flush();
    await fireClick(DISCARD_FIELD);
    await flush();
    assert.equal(buttonOf(SAVE_FIELD).hasAttribute("disabled"), true);
    assert.equal(controlOf(MAX_RESUMES_FIELD).value, "3");
    assert.ok(textOf().includes(tZh("cleanLabel")));
  });

  it("越界数字阻断保存，改回合法值后恢复", async () => {
    const rig = scopeOf({ snapshot: snapshotOf({ rescueMaxResumes: 3 }) });
    await renderPage(RescuePage, rig.scope);
    await changeField(MAX_RESUMES_FIELD, "99");
    await flush();
    assert.ok(textOf().includes(tZh("invalidFields")));
    assert.equal(buttonOf(SAVE_FIELD).hasAttribute("disabled"), true);
    await fireClick(SAVE_FIELD);
    await flush();
    assert.deepEqual(rig.setCalls, []);
    await changeField(MAX_RESUMES_FIELD, "4");
    await flush();
    assert.equal(buttonOf(SAVE_FIELD).hasAttribute("disabled"), false);
    await fireClick(SAVE_FIELD);
    await flush();
    assert.deepEqual(rig.setCalls, [[MAX_RESUMES_FIELD, 4]]);
  });
});

const ABSENT_READER_VALUE = undefined;
const STATE_BOOM = "state boom";
const FIRST_BOOM = "first boom";
const SESSION_A = brandString<SessionId>("sess-a");
const SESSION_B = brandString<SessionId>("sess-b");
const SESSION_C = brandString<SessionId>("sess-c");
const SESSION_D = brandString<SessionId>("sess-d");
const SESSION_E = brandString<SessionId>("sess-e");

type DecideReply = Awaited<ReturnType<SentinelReader["decide"]>>;

function readerOf(overrides: Partial<SentinelReader> = {}): SentinelReader {
  const base: SentinelReader = {
    state: () => Promise.resolve(ABSENT_READER_VALUE),
    stats: () => Promise.resolve(ABSENT_READER_VALUE),
    rules: () => Promise.resolve(ABSENT_READER_VALUE),
    lessonDetail: () => Promise.resolve(ABSENT_READER_VALUE),
    lessonAction: () => Promise.resolve(ABSENT_READER_VALUE),
    run: () => Promise.resolve(ABSENT_READER_VALUE),
    cancel: () => Promise.resolve(ABSENT_READER_VALUE),
    toggle: () => Promise.resolve(ABSENT_READER_VALUE),
    resume: () => Promise.resolve(ABSENT_READER_VALUE),
    reask: () => Promise.resolve(ABSENT_READER_VALUE),
    decide: () => Promise.resolve({ ok: true }),
    watch: () => null,
    reconnect: () => Promise.resolve(ABSENT_READER_VALUE),
  };
  return { ...base, ...overrides };
}

const STATE_VIEW: SentinelStateView = {
  guard: { denied: 3, byRule: { rmrf: 3 } },
  gate: { runs: 4, fails: 1 },
  rescue: { resumptions: 5, maxTokensContinues: 6, reasks: 7 },
  lessons: { armed: 8, injected: 9 },
  results: { total: 10, succeeded: 6, failed: 4 },
  yielded: ["lessons", "gate"],
  deployment: {
    maxRootDepth: 4,
    gateStdoutMaxBytes: 2048,
    digestTimeoutMs: 30_000,
    decayIntervalMs: 60_000,
    maxInjectedRules: 12,
  },
};

function itemOf(overrides: Partial<SessionAutoResumeItem> = {}): SessionAutoResumeItem {
  return { sessionId: SESSION_A, status: "awaiting-decision", ...overrides };
}

function viewOf(overrides: Partial<SessionAutoResumeView> = {}): SessionAutoResumeView {
  return { previousRun: "settled", selectionLimit: 5, items: [], earlierRuns: [], ...overrides };
}

function ruleOf(overrides: Partial<RemoteRuleView> = {}): RemoteRuleView {
  return {
    id: "rule-1",
    project: "default",
    category: "dangerous-bash",
    signature: "sig-1",
    statement: "先读再改",
    status: "armed",
    createdAt: 0,
    updatedAt: 0,
    occurrences: 2,
    sources: ["guard"],
    violation: 1,
    suppressed: 0,
    samples: 0,
    recurrences: 0,
    origin: "threshold",
    undeterminable: false,
    ...overrides,
  };
}

const RULES_EMPTY: RemoteRulesReply = { ok: true, rules: [] };

function rulesOf(rules: readonly RemoteRuleView[]): RemoteRulesReply {
  return { ok: true, rules };
}

function buttonByText(label: string): HTMLElement {
  const nodes = [...container.querySelectorAll<HTMLElement>(ACTION_BUTTON)];
  const node = nodes.find((candidate) => candidate.textContent === label);
  assert.ok(node !== undefined, `${label} 按钮已渲染`);
  return node;
}

function buttonAt(index: number): HTMLElement {
  const nodes = [...container.querySelectorAll<HTMLElement>(ACTION_BUTTON)];
  const node = nodes[index];
  assert.ok(node !== undefined, `第 ${index} 个按钮已渲染`);
  return node;
}

async function clickNode(node: Element): Promise<void> {
  const props = reactPropsOf(node);
  assert.equal(typeof props["onClick"], "function", "onClick 已挂上");
  await act(async () => {
    (props["onClick"] as () => void)();
    await settle();
  });
}

describe("门禁页部署值读面", () => {
  beforeEach(mountWindow);

  afterEach(unmountWindow);

  it("门禁页渲染文本框、数字边界与数据面回传的部署值", async () => {
    const rig = scopeOf({
      snapshot: snapshotOf({
        gatePnpmScripts: "check",
        gateBudgetMs: 120_000,
      }),
    });
    const reader = readerOf({ state: () => Promise.resolve(STATE_VIEW) });
    await renderPage(GatePage, rig.scope, { reader });
    await flush();
    assert.equal(controlOf("gatePnpmScripts").value, "check");
    assert.equal(controlOf("gateBudgetMs").value, "120000");
    assert.ok(textOf().includes(ZH.h_gatePnpmScripts));
    assert.ok(textOf().includes(`${tZh("f_maxRootDepth")}: 4`));
    assert.ok(textOf().includes(`${tZh("f_gateStdoutMaxBytes")}: 2048`));
  });

  it("门禁页不把表单快照里的非 volatile 值当部署值，也不从表单渲染部署控件", async () => {
    const rig = scopeOf({ snapshot: snapshotOf({ maxRootDepth: 9 }) });
    const reader = readerOf({ state: () => Promise.resolve(STATE_VIEW) });
    await renderPage(GatePage, rig.scope, { reader });
    await flush();
    assert.ok(textOf().includes(`${tZh("f_maxRootDepth")}: 4`));
    assert.equal(textOf().includes(`${tZh("f_maxRootDepth")}: 9`), false);
    assert.equal(container.querySelectorAll('[data-field="maxRootDepth"]').length, 0);
  });

  it("门禁页换读面时先清掉上一轮部署值，旧读面晚到也不写回", async () => {
    let resolveOld: ((value: SentinelStateView | undefined) => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- 用例手动控制旧读面的落定时点
    const stale = new Promise<SentinelStateView | undefined>((resolve) => {
      resolveOld = resolve;
    });
    const rig = scopeOf();
    await renderPage(GatePage, rig.scope, {
      reader: readerOf({ state: () => stale }),
    });
    await renderPage(GatePage, rig.scope, {
      reader: readerOf({ state: () => Promise.resolve(STATE_VIEW) }),
    });
    await flush();
    assert.ok(textOf().includes(`${tZh("f_maxRootDepth")}: 4`));
    await act(async () => {
      resolveOld?.(STATE_VIEW);
      await stale;
      await settle();
    });
    assert.ok(textOf().includes(`${tZh("f_maxRootDepth")}: 4`));
    assert.equal(textOf().includes(`${tZh("f_maxRootDepth")}: 9`), false);
  });

  it("门禁页卸载后部署回执与失败都不再写回", async () => {
    let resolveState: ((value: SentinelStateView | undefined) => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- 用例手动控制部署回执的落定时点
    const pending = new Promise<SentinelStateView | undefined>((resolve) => {
      resolveState = resolve;
    });
    const rig = scopeOf();
    await renderPage(GatePage, rig.scope, { reader: readerOf({ state: () => pending }) });
    await act(async () => {
      root?.unmount();
      root = null;
    });
    await act(async () => {
      resolveState?.(STATE_VIEW);
      await pending;
      await settle();
    });
    assert.equal(container.textContent, "");

    let rejectState: ((reason: Error) => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- 用例手动控制部署失败的时点
    const failing = new Promise<SentinelStateView | undefined>((_resolve, reject) => {
      rejectState = reject;
    });
    await renderPage(GatePage, rig.scope, { reader: readerOf({ state: () => failing }) });
    await act(async () => {
      root?.unmount();
      root = null;
    });
    await act(async () => {
      rejectState?.(new Error("late deploy"));
      await failing.catch(() => null);
      await settle();
    });
    assert.equal(container.textContent, "");
  });

  it("门禁页在数据面读数缺席或失败时给破折号", async () => {
    const rig = scopeOf();
    await renderPage(GatePage, rig.scope);
    await flush();
    assert.ok(textOf().includes(`${tZh("f_maxRootDepth")}: -`));
    const reader = readerOf({ state: () => Promise.reject(new Error("state boom")) });
    await renderPage(GatePage, rig.scope, { reader });
    await flush();
    assert.ok(textOf().includes(`${tZh("f_maxRootDepth")}: -`));
  });
});

describe("总览页挂载面", () => {
  beforeEach(mountWindow);

  afterEach(unmountWindow);

  it("四段读数与让出徽标都按回执渲染", async () => {
    const reader = readerOf({ state: () => Promise.resolve(STATE_VIEW) });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    await flush();
    for (const label of [
      "kpiGuardDenied",
      "kpiGateRuns",
      "kpiGateFails",
      "kpiRescueResumes",
      "kpiRescueContinues",
      "kpiRescueReasks",
      "kpiLessonsArmed",
      "kpiLessonsInjected",
      "kpiResultsTotal",
      "kpiResultsSucceeded",
      "kpiResultsFailed",
    ] as const) {
      assert.ok(textOf().includes(tZh(label)), `${label} 已渲染`);
    }
    assert.ok(textOf().includes("8"));
    assert.ok(textOf().includes("9"));
    assert.ok(textOf().includes("lessons"));
    assert.ok(textOf().includes("gate"));
  });

  it("回执未落地时先画读取中", async () => {
    let resolveState: ((value: SentinelStateView | undefined) => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- 用例手动控制读数回执的落定时点
    const pending = new Promise<SentinelStateView | undefined>((resolve) => {
      resolveState = resolve;
    });
    const reader = readerOf({ state: () => pending });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    assert.ok(textOf().includes(tZh("loadingLabel")));
    await act(async () => {
      resolveState?.(STATE_VIEW);
      await pending;
      await settle();
    });
    assert.ok(textOf().includes(tZh("kpiGuardDenied")));
  });

  it("读数抛错时按 statsFailed 结束", async () => {
    const reader = readerOf({ state: () => Promise.reject(new Error(STATE_BOOM)) });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    await flush();
    assert.ok(textOf().includes(tZh("statsFailed", { message: STATE_BOOM })));
  });

  it("读数缺席时保持读取中，不写回页面", async () => {
    const reader = readerOf();
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    await flush();
    assert.ok(textOf().includes(tZh("loadingLabel")));
    assert.equal(textOf().includes(tZh("kpiGuardDenied")), false);
  });

  it("卸载后的读数回执不再写回", async () => {
    let resolveState: ((value: SentinelStateView | undefined) => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- 用例手动控制读数回执的落定时点
    const pending = new Promise<SentinelStateView | undefined>((resolve) => {
      resolveState = resolve;
    });
    const reader = readerOf({ state: () => pending });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    await act(async () => {
      root?.unmount();
      root = null;
    });
    await act(async () => {
      resolveState?.(STATE_VIEW);
      await pending;
      await settle();
    });
    assert.equal(container.textContent, "");
  });

  it("卸载后的读数失败不再写错误", async () => {
    let rejectState: ((reason: Error) => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- 用例手动控制读数回执的失败时点
    const pending = new Promise<SentinelStateView | undefined>((_resolve, reject) => {
      rejectState = reject;
    });
    const reader = readerOf({ state: () => pending });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    await act(async () => {
      root?.unmount();
      root = null;
    });
    await act(async () => {
      rejectState?.(new Error("late state"));
      await pending.catch(() => null);
      await settle();
    });
    assert.equal(container.textContent, "");
  });

  it("换一个读面重读时清掉上一轮的错误", async () => {
    const failing = readerOf({ state: () => Promise.reject(new Error(STATE_BOOM)) });
    await renderPage(OverviewPage, scopeOf().scope, { reader: failing });
    await flush();
    assert.ok(textOf().includes(tZh("statsFailed", { message: STATE_BOOM })));
    await renderPage(OverviewPage, scopeOf().scope, {
      reader: readerOf({ state: () => Promise.resolve(STATE_VIEW) }),
    });
    await flush();
    assert.equal(textOf().includes(STATE_BOOM), false);
    assert.ok(textOf().includes(tZh("kpiGuardDenied")));
  });

  it("恢复队列按整帧视图渲染状态、标题与错误", async () => {
    const watchers: { onView: (view: SessionAutoResumeView) => void }[] = [];
    const reader = readerOf({
      watch: (onView) => {
        watchers.push({ onView });
        return null;
      },
    });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    const [watcher] = watchers;
    assert.ok(watcher !== undefined, "视图监听已挂上");
    const view = viewOf({
      previousRun: "unsettled",
      items: [
        itemOf({ sessionId: SESSION_A, title: "首个会话", status: "awaiting-decision" }),
        itemOf({ sessionId: SESSION_B, status: "queued" }),
        { sessionId: SESSION_C, status: "resuming" },
        { sessionId: SESSION_D, status: "resumed" },
        { sessionId: SESSION_E, status: "failed", error: "落盘失败" },
      ],
    });
    await act(async () => {
      watcher.onView(view);
      await settle();
    });
    for (const key of [
      "restoreStatusAwaiting",
      "restoreStatusQueued",
      "restoreStatusResuming",
      "restoreStatusResumed",
      "restoreStatusFailed",
    ] as const) {
      assert.ok(textOf().includes(tZh(key)), `${key} 已渲染`);
    }
    assert.ok(textOf().includes(`首个会话 · ${SESSION_A}`));
    assert.ok(textOf().includes("落盘失败"));
    assert.ok(textOf().includes(tZh("restorePreviousUnsettled")));
  });

  it("视图流断开时把错误画成提示", async () => {
    const watchers: { onError: (message: string) => void }[] = [];
    const reader = readerOf({
      watch: (_onView, onError) => {
        watchers.push({ onError });
        return null;
      },
    });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    const [watcher] = watchers;
    assert.ok(watcher !== undefined, "视图监听已挂上");
    await act(async () => {
      watcher.onError("stream down");
      await settle();
    });
    assert.ok(textOf().includes("stream down"));
  });

  it("恢复服务缺席时只画一句说明", async () => {
    await renderPage(OverviewPage, scopeOf().scope);
    assert.ok(textOf().includes(tZh("statsUnavailable")));
    assert.ok(textOf().includes(tZh("restoreUnavailable")));
    assert.equal(textOf().includes(tZh("restoreEmpty")), false);
  });

  it("恢复流报不可用时收起队列，只留官方服务未启用一句", async () => {
    const watchers: (() => void)[] = [];
    const reader = readerOf({
      watch: (_onView, _onError, onUnavailable) => {
        assert.ok(onUnavailable !== undefined, "缺席回调已传入");
        watchers.push(onUnavailable);
        return null;
      },
    });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    const [onUnavailable] = watchers;
    assert.ok(onUnavailable !== undefined, "缺席通道已挂上");
    await act(async () => {
      onUnavailable();
      await settle();
    });
    assert.ok(textOf().includes(tZh("restoreUnavailable")));
    assert.equal(textOf().includes(tZh("restoreEmpty")), false);
  });

  it("恢复流不可用回调在卸载后到达不再写回", async () => {
    const watchers: (() => void)[] = [];
    const reader = readerOf({
      watch: (_onView, _onError, onUnavailable) => {
        assert.ok(onUnavailable !== undefined, "缺席回调已传入");
        watchers.push(onUnavailable);
        return null;
      },
    });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    const [onUnavailable] = watchers;
    assert.ok(onUnavailable !== undefined, "缺席通道已挂上");
    await act(async () => {
      root?.unmount();
      root = null;
    });
    await act(async () => {
      onUnavailable();
      await settle();
    });
    assert.equal(container.textContent, "");
  });

  it("视图还没到时给空表与占位结束", async () => {
    await renderPage(OverviewPage, scopeOf().scope, { reader: readerOf() });
    await flush();
    assert.ok(textOf().includes(tZh("restoreEmpty")));
    assert.ok(textOf().includes(tZh("restoreUnavailable")));
  });

  it("裁决被拒时把拒绝码一起画出来", async () => {
    const watchers: { onView: (view: SessionAutoResumeView) => void }[] = [];
    const decisions: Parameters<SentinelReader["decide"]>[0][] = [];
    const reader = readerOf({
      watch: (onView) => {
        watchers.push({ onView });
        return null;
      },
      decide: (next) => {
        decisions.push(next);
        return Promise.resolve({ ok: false, code: "BUSY", status: 409 });
      },
    });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    const [watcher] = watchers;
    assert.ok(watcher !== undefined, "视图监听已挂上");
    await act(async () => {
      watcher.onView(viewOf({ items: [itemOf()] }));
      await settle();
    });
    await clickNode(buttonAt(0));
    await flush();
    assert.deepEqual(decisions, [{ resume: [SESSION_A], dismiss: [] }]);
    const refusedText = tZh("restoreRefusedCode", { code: "BUSY" });
    assert.ok(textOf().includes(refusedText));
  });

  it("裁决回执形状对不上时画成不可读", async () => {
    const watchers: { onView: (view: SessionAutoResumeView) => void }[] = [];
    const reader = readerOf({
      watch: (onView) => {
        watchers.push({ onView });
        return null;
      },
      decide: () => Promise.resolve(undefined),
    });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    const [watcher] = watchers;
    assert.ok(watcher !== undefined, "视图监听已挂上");
    await act(async () => {
      watcher.onView(viewOf({ items: [itemOf()] }));
      await settle();
    });
    await clickNode(buttonAt(0));
    await flush();
    assert.ok(textOf().includes(tZh("restoreUnreadable")));
  });

  it("驳回抛错时把错误正文画出来", async () => {
    const watchers: { onView: (view: SessionAutoResumeView) => void }[] = [];
    const decisions: Parameters<SentinelReader["decide"]>[0][] = [];
    const reader = readerOf({
      watch: (onView) => {
        watchers.push({ onView });
        return null;
      },
      decide: (next) => {
        decisions.push(next);
        return Promise.reject(new Error("decide boom"));
      },
    });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    const [watcher] = watchers;
    assert.ok(watcher !== undefined, "视图监听已挂上");
    await act(async () => {
      watcher.onView(viewOf({ items: [itemOf()] }));
      await settle();
    });
    assert.equal(container.querySelectorAll(ACTION_BUTTON).length, 2);
    await clickNode(buttonAt(1));
    await flush();
    assert.deepEqual(decisions, [{ resume: [], dismiss: [SESSION_A] }]);
    assert.ok(textOf().includes(tZh("restoreFailed", { message: "decide boom" })));
  });

  it("裁决未落定时重复点击只提交一次", async () => {
    let release: (value: DecideReply) => void = noopRelease;
    // oxlint-disable-next-line promise/avoid-new -- 需要手动控制裁决回执的落定时点
    const pending = new Promise<DecideReply>((resolve) => {
      release = resolve;
    });
    const watchers: { onView: (view: SessionAutoResumeView) => void }[] = [];
    const decisions: Parameters<SentinelReader["decide"]>[0][] = [];
    const reader = readerOf({
      watch: (onView) => {
        watchers.push({ onView });
        return null;
      },
      decide: (next) => {
        decisions.push(next);
        return pending;
      },
    });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    const [watcher] = watchers;
    assert.ok(watcher !== undefined, "视图监听已挂上");
    await act(async () => {
      watcher.onView(viewOf({ items: [itemOf()] }));
      await settle();
    });
    await clickNode(buttonAt(0));
    await clickNode(buttonAt(0));
    assert.equal(decisions.length, 1);
    await act(async () => {
      release({ ok: true });
      await pending;
      await settle();
    });
    assert.equal(decisions.length, 1);
  });

  it("裁决回执晚到且页面已卸载时不再写回", async () => {
    let release: (value: DecideReply) => void = noopRelease;
    // oxlint-disable-next-line promise/avoid-new -- 需要手动控制裁决回执的落定时点
    const pending = new Promise<DecideReply>((resolve) => {
      release = resolve;
    });
    const watchers: { onView: (view: SessionAutoResumeView) => void }[] = [];
    const reader = readerOf({
      watch: (onView) => {
        watchers.push({ onView });
        return null;
      },
      decide: () => pending,
    });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    const [watcher] = watchers;
    assert.ok(watcher !== undefined, "视图监听已挂上");
    await act(async () => {
      watcher.onView(viewOf({ items: [itemOf()] }));
      await settle();
    });
    await clickNode(buttonAt(0));
    await act(async () => {
      root?.unmount();
      root = null;
    });
    await act(async () => {
      release({ ok: false, code: "BUSY", status: 409 });
      await pending;
      await settle();
    });
    assert.equal(container.textContent, "");
  });

  it("裁决失败晚到且页面已卸载时不再写回", async () => {
    const { promise: pending, reject: fail } = Promise.withResolvers<DecideReply>();
    const watchers: { onView: (view: SessionAutoResumeView) => void }[] = [];
    const reader = readerOf({
      watch: (onView) => {
        watchers.push({ onView });
        return null;
      },
      decide: () => pending,
    });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    const [watcher] = watchers;
    assert.ok(watcher !== undefined, "视图监听已挂上");
    await act(async () => {
      watcher.onView(viewOf({ items: [itemOf()] }));
      await settle();
    });
    await clickNode(buttonAt(0));
    await act(async () => {
      root?.unmount();
      root = null;
    });
    await act(async () => {
      fail(new Error("late boom"));
      await pending.catch(() => null);
      await settle();
    });
    assert.equal(container.textContent, "");
  });

  it("官方帧里出现未知状态时画成未知状态", async () => {
    // type-escape: 官方流在运行期可能多出状态值，用例需要伪造一帧当前类型没列出的状态
    const unknown = { sessionId: SESSION_A, status: "paused" } as unknown as SessionAutoResumeItem;
    const watchers: { onView: (view: SessionAutoResumeView) => void }[] = [];
    const reader = readerOf({
      watch: (onView) => {
        watchers.push({ onView });
        return null;
      },
    });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    const [watcher] = watchers;
    assert.ok(watcher !== undefined, "视图监听已挂上");
    await act(async () => {
      watcher.onView(viewOf({ items: [unknown] }));
      await settle();
    });
    assert.ok(textOf().includes(tZh("restoreStatusUnknown")));
  });

  it("裁决受理后不留失败提示", async () => {
    let stopped = 0;
    const watchers: { onView: (view: SessionAutoResumeView) => void }[] = [];
    const reader = readerOf({
      state: () => Promise.resolve(STATE_VIEW),
      watch: (onView) => {
        watchers.push({ onView });
        return () => {
          stopped += 1;
        };
      },
      decide: () => Promise.resolve({ ok: true }),
    });
    await renderPage(OverviewPage, scopeOf().scope, { reader });
    const [watcher] = watchers;
    assert.ok(watcher !== undefined, "视图监听已挂上");
    await act(async () => {
      watcher.onView(viewOf({ items: [itemOf()] }));
      await settle();
    });
    await clickNode(buttonAt(0));
    await flush();
    assert.equal(container.querySelectorAll('[role="alert"]').length, 0);
    await act(async () => {
      root?.unmount();
      root = null;
    });
    assert.equal(stopped, 1);
  });
});

describe("经验页挂载面", () => {
  beforeEach(mountWindow);

  afterEach(unmountWindow);

  it("设置键、部署值与规则说明一起画出来", async () => {
    await renderPage(LessonsPage, scopeOf().scope);
    assert.equal(container.querySelectorAll('input,textarea,button[role="switch"]').length, 13);
    assert.ok(textOf().includes(tZh("f_digestTimeoutMs")));
    assert.ok(textOf().includes(tZh("rulesUnavailable")));

    const reader = readerOf({ state: () => Promise.resolve(STATE_VIEW) });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    assert.ok(textOf().includes(`${tZh("f_digestTimeoutMs")}: 30000`));
    assert.ok(textOf().includes(`${tZh("f_decayIntervalMs")}: 60000`));
    assert.ok(textOf().includes(`${tZh("f_maxInjectedRules")}: 12`));
  });

  it("规则库存按状态、待定标记与计数渲染", async () => {
    const reader = readerOf({
      rules: () =>
        Promise.resolve(
          rulesOf([
            ruleOf({ status: "armed", undeterminable: true }),
            ruleOf({ id: "rule-2", status: "candidate" }),
            ruleOf({ id: "rule-3", status: "demoted" }),
            ruleOf({ id: "rule-4", status: "rejected" }),
            ruleOf({ id: "rule-5", status: "archived" }),
          ]),
        ),
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    for (const key of [
      "statusArmed",
      "statusCandidate",
      "statusDemoted",
      "statusRejected",
      "statusArchived",
    ] as const) {
      assert.ok(textOf().includes(tZh(key)), `${key} 已渲染`);
    }
    assert.ok(textOf().includes(tZh("undeterminable")));
    assert.ok(textOf().includes("dangerous-bash"));
    assert.ok(textOf().includes("先读再改"));
  });

  it("规则读取失败时按错误正文提示", async () => {
    const reader = readerOf({ rules: () => Promise.reject(new Error("rules boom")) });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    assert.ok(textOf().includes("rules boom"));
  });

  it("经验段让出（NO_SERVICE）时画不可用一句，不画回执形状与错误位", async () => {
    const reader = readerOf({
      rules: () => Promise.resolve({ ok: false, code: "NO_SERVICE", status: 503 } as const),
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    assert.ok(textOf().includes(tZh("rulesUnavailable")));
    assert.equal(textOf().includes(tZh("rulesUnreadable")), false);
    assert.equal(textOf().includes(tZh("rulesFailed")), false);
    assert.equal(container.querySelectorAll('[role="alert"]').length, 0);
  });

  it("规则查询被别的理由拒绝时显示机器码，且只出现一次", async () => {
    const reader = readerOf({
      rules: () => Promise.resolve({ ok: false, code: "DISABLED", status: 503 } as const),
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    assert.ok(textOf().includes(tZh("rulesFailed")));
    const refused = tZh("rulesRefusedCode", { code: "DISABLED" });
    assert.equal(textOf().split(refused).length - 1, 1);
    assert.equal(textOf().includes(tZh("rulesUnreadable")), false);
  });

  it("规则回执缺席时按读不出来提示且不给查询按钮", async () => {
    const reader = readerOf();
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    assert.ok(textOf().includes(tZh("rulesUnreadable")));
    assert.equal(textOf().includes(tZh("rulesEmpty")), false);
    const detailButtons = [...container.querySelectorAll<HTMLElement>(ACTION_BUTTON)].filter(
      (candidate) => candidate.textContent === tZh("detailTitle"),
    );
    assert.equal(detailButtons.length, 0);
  });

  it("空库存没有逐行证据按钮，也不查证据", async () => {
    const calls: string[] = [];
    const reader = readerOf({
      rules: () => Promise.resolve(RULES_EMPTY),
      lessonDetail: (id) => {
        calls.push(id);
        return Promise.resolve(ABSENT_READER_VALUE);
      },
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    const detailButtons = [...container.querySelectorAll<HTMLElement>(ACTION_BUTTON)].filter(
      (candidate) => candidate.textContent === tZh("detailTitle"),
    );
    assert.equal(detailButtons.length, 0);
    assert.deepEqual(calls, []);
    assert.ok(textOf().includes(tZh("detailEmpty")));
  });

  it("证据页按时间、来源与正文逐行渲染", async () => {
    const detail: RemoteRuleDetail = {
      ok: true,
      id: "rule-1",
      evidence: [
        { ts: 1_700_000_000_000, source: "guard", detail: "先读再改" },
        { ts: 1_700_000_001_000, source: "gate", detail: "门禁未过", signature: "raw" },
      ],
      nextCursor: null,
    };
    const calls: string[] = [];
    const reader = readerOf({
      rules: () => Promise.resolve(rulesOf([ruleOf()])),
      lessonDetail: (id) => {
        calls.push(id);
        return Promise.resolve(detail);
      },
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    await clickNode(buttonByText(tZh("detailTitle")));
    await flush();
    assert.deepEqual(calls, ["rule-1"]);
    const first = new Date(1_700_000_000_000).toISOString().slice(0, 19);
    assert.ok(textOf().includes(`${first} · guard · 先读再改`));
    assert.ok(textOf().includes("门禁未过"));
  });

  it("证据回执为失败态时按错误正文显示", async () => {
    const reader = readerOf({
      rules: () => Promise.resolve(rulesOf([ruleOf()])),
      lessonDetail: () => Promise.resolve({ ok: false, error: "gone", status: 404 }),
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    await clickNode(buttonByText(tZh("detailTitle")));
    await flush();
    assert.ok(textOf().includes("gone"));
  });

  it("证据读取抛错时按 500 处理", async () => {
    const reader = readerOf({
      rules: () => Promise.resolve(rulesOf([ruleOf()])),
      lessonDetail: () => Promise.reject(new Error("detail boom")),
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    await clickNode(buttonByText(tZh("detailTitle")));
    await flush();
    assert.ok(textOf().includes("detail boom"));
  });

  it("证据回执缺席时按读不出来提示", async () => {
    const reader = readerOf({
      rules: () => Promise.resolve(rulesOf([ruleOf()])),
      lessonDetail: () => Promise.resolve(ABSENT_READER_VALUE),
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    await clickNode(buttonByText(tZh("detailTitle")));
    await flush();
    assert.ok(textOf().includes(tZh("detailUnreadable")));
  });

  it("卸载后的规则回执不再写回", async () => {
    let resolveRules: ((value: RemoteRulesReply | undefined) => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- 用例手动控制规则回执的落定时点
    const pending = new Promise<RemoteRulesReply | undefined>((resolve) => {
      resolveRules = resolve;
    });
    const reader = readerOf({ rules: () => pending });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await act(async () => {
      root?.unmount();
      root = null;
    });
    await act(async () => {
      resolveRules?.(rulesOf([ruleOf()]));
      await pending;
      await settle();
    });
    assert.equal(container.textContent, "");
  });

  it("规则回执未到时画读取中而不是空库", async () => {
    let resolveRules: ((value: RemoteRulesReply | undefined) => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- 用例手动控制规则回执的落定时点
    const pending = new Promise<RemoteRulesReply | undefined>((resolve) => {
      resolveRules = resolve;
    });
    const reader = readerOf({ rules: () => pending });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    assert.ok(textOf().includes(tZh("loadingLabel")));
    assert.equal(textOf().includes(tZh("rulesEmpty")), false);
    await act(async () => {
      resolveRules?.(RULES_EMPTY);
      await pending;
      await settle();
    });
    assert.ok(textOf().includes(tZh("rulesEmpty")));
  });

  it("卸载后的规则读取失败不再写错误", async () => {
    let rejectRules: ((reason: Error) => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- 用例手动控制规则回执的失败时点
    const pending = new Promise<RemoteRulesReply | undefined>((_resolve, reject) => {
      rejectRules = reject;
    });
    const reader = readerOf({ rules: () => pending });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await act(async () => {
      root?.unmount();
      root = null;
    });
    await act(async () => {
      rejectRules?.(new Error("late rules"));
      await pending.catch(() => null);
      await settle();
    });
    assert.equal(container.textContent, "");
  });

  it("换一个读面重读时清掉上一轮的错误", async () => {
    const failing = readerOf({ rules: () => Promise.reject(new Error(FIRST_BOOM)) });
    await renderPage(LessonsPage, scopeOf().scope, { reader: failing });
    await flush();
    assert.ok(textOf().includes(FIRST_BOOM));
    await renderPage(LessonsPage, scopeOf().scope, {
      reader: readerOf({ rules: () => Promise.resolve(RULES_EMPTY) }),
    });
    await flush();
    assert.equal(textOf().includes(FIRST_BOOM), false);
    assert.ok(textOf().includes(tZh("rulesEmpty")));
  });

  it("证据分页按游标续取并接在已取到的证据后面", async () => {
    const calls: [string, number | undefined][] = [];
    let resolveMore: ((value: RemoteRuleDetail | undefined) => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- 用例手动控制第二页的落定时点
    const more = new Promise<RemoteRuleDetail | undefined>((resolve) => {
      resolveMore = resolve;
    });
    const first: RemoteRuleDetail = {
      ok: true,
      id: "rule-1",
      evidence: [{ ts: 1_700_000_000_000, source: "guard", detail: "第一页" }],
      nextCursor: 5,
    };
    const reader = readerOf({
      rules: () => Promise.resolve(rulesOf([ruleOf()])),
      lessonDetail: (id, cursor) => {
        calls.push([id, cursor]);
        return cursor === undefined ? Promise.resolve(first) : more;
      },
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    await clickNode(buttonByText(tZh("detailTitle")));
    await flush();
    assert.ok(textOf().includes("第一页"));
    await clickNode(buttonByText(tZh("detailMore")));
    assert.deepEqual(calls, [
      ["rule-1", undefined],
      ["rule-1", 5],
    ]);
    assert.equal(buttonByText(tZh("detailMore")).hasAttribute("disabled"), true);
    await act(async () => {
      resolveMore?.({
        ok: true,
        id: "rule-1",
        evidence: [{ ts: Number.POSITIVE_INFINITY, source: "gate", detail: "第二页" }],
        nextCursor: null,
      });
      await more;
      await settle();
    });
    assert.ok(textOf().includes("Infinity · gate · 第二页"));
    assert.ok(textOf().includes("第一页"));
    assert.equal(textOf().includes(tZh("detailMore")), false);
  });

  it("下一页换了规则时整页替换而不拼接", async () => {
    const reader = readerOf({
      rules: () => Promise.resolve(rulesOf([ruleOf()])),
      lessonDetail: (_id, cursor) =>
        Promise.resolve(
          cursor === undefined
            ? {
                ok: true,
                id: "rule-1",
                evidence: [{ ts: 1, source: "guard", detail: "第一条" }],
                nextCursor: 2,
              }
            : {
                ok: true,
                id: "rule-2",
                evidence: [{ ts: 2, source: "gate", detail: "另一条" }],
                nextCursor: null,
              },
        ),
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    await clickNode(buttonByText(tZh("detailTitle")));
    await flush();
    await clickNode(buttonByText(tZh("detailMore")));
    await flush();
    assert.ok(textOf().includes("另一条"));
    assert.equal(textOf().includes("第一条"), false);
  });

  it("续取被拒时保留已取到的证据并提示原因", async () => {
    const reader = readerOf({
      rules: () => Promise.resolve(rulesOf([ruleOf()])),
      lessonDetail: (_id, cursor) =>
        Promise.resolve(
          cursor === undefined
            ? {
                ok: true,
                id: "rule-1",
                evidence: [{ ts: 1, source: "guard", detail: "第一页" }],
                nextCursor: 7,
              }
            : { ok: false, error: "more boom", status: 500 },
        ),
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    await clickNode(buttonByText(tZh("detailTitle")));
    await flush();
    await clickNode(buttonByText(tZh("detailMore")));
    await flush();
    assert.ok(textOf().includes("第一页"));
    assert.ok(textOf().includes("more boom"));
    assert.equal(buttonByText(tZh("detailMore")).hasAttribute("disabled"), false);
  });

  it("续取被网关拒绝时显示机器码而不是空白", async () => {
    const reader = readerOf({
      rules: () => Promise.resolve(rulesOf([ruleOf()])),
      lessonDetail: (_id, cursor) =>
        Promise.resolve(
          cursor === undefined
            ? {
                ok: true,
                id: "rule-1",
                evidence: [{ ts: 1, source: "guard", detail: "第一页" }],
                nextCursor: 7,
              }
            : { ok: false, code: "NO_SERVICE", status: 503 },
        ),
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    await clickNode(buttonByText(tZh("detailTitle")));
    await flush();
    await clickNode(buttonByText(tZh("detailMore")));
    await flush();
    assert.ok(textOf().includes("第一页"));
    assert.ok(textOf().includes("NO_SERVICE"));
    assert.equal(buttonByText(tZh("detailMore")).hasAttribute("disabled"), false);
  });

  it("续取回执缺席时按读不出来提示", async () => {
    const reader = readerOf({
      rules: () => Promise.resolve(rulesOf([ruleOf()])),
      lessonDetail: (_id, cursor) =>
        Promise.resolve(
          cursor === undefined
            ? {
                ok: true,
                id: "rule-1",
                evidence: [{ ts: 1, source: "guard", detail: "第一页" }],
                nextCursor: 3,
              }
            : ABSENT_READER_VALUE,
        ),
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    await clickNode(buttonByText(tZh("detailTitle")));
    await flush();
    await clickNode(buttonByText(tZh("detailMore")));
    await flush();
    assert.ok(textOf().includes(tZh("detailUnreadable")));
  });

  it("卸载后的证据回执不再写回", async () => {
    let resolveDetail: ((value: RemoteRuleDetail | undefined) => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- 用例手动控制证据回执的落定时点
    const pending = new Promise<RemoteRuleDetail | undefined>((resolve) => {
      resolveDetail = resolve;
    });
    const reader = readerOf({
      rules: () => Promise.resolve(rulesOf([ruleOf()])),
      lessonDetail: () => pending,
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    await clickNode(buttonByText(tZh("detailTitle")));
    await act(async () => {
      root?.unmount();
      root = null;
    });
    await act(async () => {
      resolveDetail?.({ ok: true, id: "rule-1", evidence: [], nextCursor: null });
      await pending;
      await settle();
    });
    assert.equal(container.textContent, "");
  });

  it("卸载后的续取回执不再写回", async () => {
    let resolveMore: ((value: RemoteRuleDetail | undefined) => void) | undefined;
    // oxlint-disable-next-line promise/avoid-new -- 用例手动控制第二页的落定时点
    const more = new Promise<RemoteRuleDetail | undefined>((resolve) => {
      resolveMore = resolve;
    });
    const reader = readerOf({
      rules: () => Promise.resolve(rulesOf([ruleOf()])),
      lessonDetail: (_id, cursor) =>
        Promise.resolve(
          cursor === undefined
            ? {
                ok: true,
                id: "rule-1",
                evidence: [{ ts: 1, source: "guard", detail: "第一页" }],
                nextCursor: 9,
              }
            : more,
        ),
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    await clickNode(buttonByText(tZh("detailTitle")));
    await flush();
    await clickNode(buttonByText(tZh("detailMore")));
    await act(async () => {
      root?.unmount();
      root = null;
    });
    await act(async () => {
      resolveMore?.({ ok: true, id: "rule-1", evidence: [], nextCursor: null });
      await more;
      await settle();
    });
    assert.equal(container.textContent, "");
  });

  it("后发的证据请求先落地时丢掉旧请求的回执", async () => {
    const resolvers: ((value: RemoteRuleDetail | undefined) => void)[] = [];
    const reader = readerOf({
      rules: () => Promise.resolve(rulesOf([ruleOf()])),
      lessonDetail: () =>
        // oxlint-disable-next-line promise/avoid-new -- 用例手动控制两次请求的落定时点
        new Promise<RemoteRuleDetail | undefined>((resolve) => {
          resolvers.push(resolve);
        }),
    });
    await renderPage(LessonsPage, scopeOf().scope, { reader });
    await flush();
    await clickNode(buttonByText(tZh("detailTitle")));
    await clickNode(buttonByText(tZh("detailTitle")));
    assert.equal(resolvers.length, 2);
    const [first, second] = resolvers;
    assert.ok(first !== undefined && second !== undefined);
    await act(async () => {
      second({
        ok: true,
        id: "rule-1",
        evidence: [{ ts: 2, source: "guard", detail: "新页" }],
        nextCursor: null,
      });
      await settle();
      first({
        ok: true,
        id: "rule-1",
        evidence: [{ ts: 1, source: "guard", detail: "旧页" }],
        nextCursor: null,
      });
      await settle();
    });
    assert.ok(textOf().includes("新页"));
    assert.equal(textOf().includes("旧页"), false);
  });
});
