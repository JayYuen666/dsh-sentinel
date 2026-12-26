// test/client/remote.test.ts —— 客户端读面的线上形状、应答窄化与恢复流泵送。

// 这些用例只经 `src/remote.ts` 的公开导出驱动：descriptor 表、`createSentinelReader`
// 与返回的读取器。宿主网关用手写假件代替，判据是「请求原样交出去、应答按形状收进来」，
// 不复制实现里的判断。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

import type { RemoteHost } from "@jayyuen66/dsh-plugin-shared/client";
import type {
  InvocationDescriptor,
  InvocationParameterDescriptor,
  TypertCodec,
} from "@deepseek-ai/dsh-typert-protocol";
import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import {
  SENTINEL_DESCRIPTORS,
  SENTINEL_PACKAGE_NAME,
  createSentinelReader,
  type SentinelReader,
} from "../../src/remote.ts";
import { SENTINEL_METHOD_NAMES, SENTINEL_NAMESPACE } from "../../lib/remote/schema.ts";

const REMOTE_SERVICE = "remote";
const SESSION_ID = "s1";
const REQUEST_ID = "q1";
const RULE_ID = "r1";
const PROJECT = "proj";
const MOUNT_BOOM = "mount boom";
const STREAM_BOOM = "stream boom";
const DISPOSE_BOOM = "dispose boom";
const STREAM_NAME = "sentinel restore";
const STREAM_ENDED = "sentinel restore stream ended";
const ABSENT_VALUE: unknown = undefined;

const IGNORE_VIEW = (): void => {
  /* 用例不关心帧内容 */
};

const IGNORE_ERROR = (): void => {
  /* 用例不关心错误文案 */
};

const STATE_VIEW = {
  guard: { denied: 1, byRule: { rmrf: 1 } },
  gate: { runs: 2, fails: 1, lastManual: null },
  rescue: { resumptions: 3, maxTokensContinues: 1, reasks: 1 },
  lessons: { armed: 2, injected: 1 },
  results: { total: 3, succeeded: 2, failed: 1 },
  yielded: [] as string[],
  deployment: {
    maxRootDepth: 4,
    gateStdoutMaxBytes: 2048,
    digestTimeoutMs: 30_000,
    decayIntervalMs: 60_000,
    maxInjectedRules: 12,
  },
};

const STREAM_VIEW_A = {
  previousRun: "settled" as const,
  selectionLimit: 5,
  items: [] as unknown[],
  earlierRuns: [] as unknown[],
};

const STREAM_VIEW_B = { ...STREAM_VIEW_A, selectionLimit: 6 };

const STATS_VIEW = {
  lessons: { rules: { armed: 2 }, count: 5 },
  guard: { denied: 1, byRule: {} as Record<string, number> },
  gate: { runs: 2, fails: 1 },
  rescue: { resumptions: 3, maxTokensContinues: 1, reasks: 1 },
  results: { total: 3, succeeded: 2, failed: 1 },
};

const CARD = {
  id: RULE_ID,
  project: PROJECT,
  category: "factgate",
  signature: "edit-before-read",
  statement: "先读再改",
  status: "armed",
  createdAt: 1,
  updatedAt: 2,
  occurrences: 3,
  sources: [] as string[],
  violation: 1,
  suppressed: 0,
  samples: 2,
  recurrences: 1,
  origin: "threshold",
  undeterminable: false,
};

/** 一次宿主方法调用：方法名与线上请求。 */
interface Call {
  readonly method: string;
  readonly request: unknown;
}

/** 假宿主命名空间：十二个方法都在，调用与应答都记下来。 */
interface NamespaceRig {
  readonly namespace: Record<string, unknown>;
  readonly calls: Call[];
}

type Reply = (method: string, request: unknown) => unknown;

function emptyFrames(): AsyncIterable<unknown> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: (): Promise<IteratorResult<unknown>> =>
        Promise.resolve({ done: true, value: ABSENT_VALUE }),
    }),
  };
}

function namespaceOf(reply: Reply = (): unknown => ABSENT_VALUE): NamespaceRig {
  const calls: Call[] = [];
  const unary =
    (method: string) =>
    (request?: unknown): Promise<unknown> => {
      calls.push({ method, request });
      return Promise.resolve(reply(method, request));
    };
  const restore = (request: unknown): AsyncIterable<unknown> => {
    calls.push({ method: "restore", request });
    return emptyFrames();
  };
  const namespace: Record<string, unknown> = {
    cancel: unary("cancel"),
    lessonAction: unary("lessonAction"),
    lessonDetail: unary("lessonDetail"),
    reask: unary("reask"),
    restore,
    restoreDecide: unary("restoreDecide"),
    resume: unary("resume"),
    rules: unary("rules"),
    run: unary("run"),
    state: unary("state"),
    stats: unary("stats"),
    toggle: unary("toggle"),
  };
  return { namespace, calls };
}

/** 宿主读面的假件：`remote` 服务是一个只带 `$mount`（可选 `$stream`）的挂载器。 */
interface HostOptions {
  readonly namespace?: unknown;
  readonly mount?: (contribution: unknown) => Promise<unknown>;
  readonly stream?: (options: unknown) => unknown;
}

interface HostRig {
  readonly ctx: RemoteHost;
  readonly mounts: unknown[];
}

function hostOf(options: HostOptions = {}): HostRig {
  const mounts: unknown[] = [];
  const mount = options.mount ?? ((): Promise<unknown> => Promise.resolve());
  const mounter: Record<string, unknown> = {
    $mount: (contribution: unknown): Promise<unknown> => {
      mounts.push(contribution);
      return mount(contribution);
    },
  };
  const { stream } = options;
  if (stream !== undefined) {
    mounter["$stream"] = stream;
  }
  const ctx: RemoteHost = {
    get: (name: string) => (name === REMOTE_SERVICE ? mounter : options.namespace),
  };
  return { ctx, mounts };
}

function readerOf(rig: NamespaceRig, options: HostOptions = {}): SentinelReader {
  const reader = createSentinelReader(hostOf({ ...options, namespace: rig.namespace }).ctx);
  assert.ok(reader !== undefined, "host rig 应当造出读面");
  return reader;
}

/** 恢复流的假通道：帧由用例给，`dispose` 与 `ended` 都留下痕迹。 */
interface StreamOptions {
  readonly dispose?: () => Promise<void>;
  readonly throws?: boolean;
  /** 交出这么多帧之后让迭代器抛错（模拟撤销后通道才抛错）。 */
  readonly throwAfter?: number;
}

interface StreamRig {
  readonly stream: (options: unknown) => unknown;
  readonly opened: readonly unknown[];
  readonly accepted: readonly number[];
  readonly disposed: readonly number[];
  readonly ended: readonly string[];
  readonly produced: readonly unknown[];
}

function streamRigOf(values: readonly unknown[], options: StreamOptions = {}): StreamRig {
  const opened: unknown[] = [];
  const accepted: number[] = [];
  const disposed: number[] = [];
  const ended: string[] = [];
  const produced: unknown[] = [];
  const dispose = options.dispose ?? ((): Promise<void> => Promise.resolve());
  let index = 0;
  const stream = (raw: unknown): unknown => {
    opened.push(raw);
    if (options.throws === true) {
      throw new Error(STREAM_BOOM);
    }
    assert.ok(isRecord(raw), "流方法收到的是 options 记录");
    const { open, ended: endedOf } = raw;
    assert.equal(typeof open, "function");
    assert.equal(typeof endedOf, "function");
    if (typeof open !== "function" || typeof endedOf !== "function") {
      return assert.fail("流通道的 options 不完整");
    }
    produced.push(Reflect.apply(open, raw, [new AbortController().signal]));
    const error: unknown = Reflect.apply(endedOf, raw, [false]);
    ended.push(error instanceof Error ? error.message : String(error));
    return {
      async *[Symbol.asyncIterator](): AsyncGenerator<{
        readonly value: unknown;
        readonly accept: () => void;
      }> {
        let yielded = 0;
        for (const value of values) {
          if (options.throwAfter !== undefined && yielded >= options.throwAfter) {
            throw new Error(STREAM_BOOM);
          }
          yielded += 1;
          const at = index;
          index += 1;
          yield {
            value,
            accept: (): void => {
              accepted.push(at);
            },
          };
        }
      },
      dispose: async (): Promise<void> => {
        disposed.push(1);
        await dispose();
      },
    };
  };
  return { stream, opened, accepted, disposed, ended, produced };
}

function descriptorOf(name: string): InvocationDescriptor {
  const found = SENTINEL_DESCRIPTORS.find((descriptor) => descriptor.method === name);
  assert.ok(found !== undefined, `缺少 ${name} 的 descriptor`);
  return found;
}

function strictCodecOf(
  parameter: InvocationParameterDescriptor,
): Extract<TypertCodec, { readonly mode: "strict" }> {
  if (parameter.codec.mode !== "strict") {
    throw new Error("descriptor 的请求 codec 必须是 strict");
  }
  return parameter.codec;
}

function callOf(rig: NamespaceRig, method: string): Call {
  const found = rig.calls.find((call) => call.method === method);
  assert.ok(found !== undefined, `没有调用 ${method}`);
  return found;
}

function lastCallOf(rig: NamespaceRig): Call {
  const found = rig.calls.at(-1);
  assert.ok(found !== undefined, "还没有发生调用");
  return found;
}

const REQUEST_SYMBOLS: Readonly<Record<string, string>> = {
  cancel: "cancel-request",
  lessonAction: "lesson-action-request",
  lessonDetail: "lesson-detail-request",
  reask: "reask-request",
  resume: "resume-request",
  restore: "restore-request",
  restoreDecide: "restore-decide-request",
  rules: "rules-request",
  run: "run-request",
  toggle: "toggle-request",
};

const VALID_REQUESTS: Readonly<Record<string, unknown>> = {
  cancel: { segment: "rescue", sessionId: SESSION_ID },
  lessonAction: { id: RULE_ID, action: "arm" },
  lessonDetail: { id: RULE_ID },
  reask: { sessionId: SESSION_ID, text: "再来一次", requestId: REQUEST_ID },
  resume: { sessionId: SESSION_ID },
  restore: { op: "watch" },
  restoreDecide: { resume: [SESSION_ID], dismiss: [] },
  rules: {},
  run: { segment: "gate", sessionId: SESSION_ID },
  toggle: { segment: "guard", enabled: true },
};

const INVALID_REQUESTS: Readonly<Record<string, unknown>> = {
  cancel: { segment: "guard", sessionId: SESSION_ID },
  rules: { project: 7 },
};

describe("客户端 descriptor 表", () => {
  it("逐条对齐宿主方法表并带包名命名空间", () => {
    assert.deepEqual(
      SENTINEL_DESCRIPTORS.map((descriptor) => descriptor.method),
      SENTINEL_METHOD_NAMES,
    );
    for (const descriptor of SENTINEL_DESCRIPTORS) {
      assert.equal(
        descriptor.id,
        `${SENTINEL_PACKAGE_NAME}#${SENTINEL_NAMESPACE}/${descriptor.method}`,
      );
      assert.equal(descriptor.service, SENTINEL_NAMESPACE);
      assert.equal(descriptor.namespace, SENTINEL_NAMESPACE);
      assert.deepEqual(descriptor.invocation, { kind: "direct" });
      assert.equal(descriptor.result.mode, "src-json");
    }
  });

  it("十个方法带请求参数，两个读数方法不带", () => {
    const withoutRequest = SENTINEL_DESCRIPTORS.filter(
      (descriptor) => descriptor.method === "state" || descriptor.method === "stats",
    );
    for (const descriptor of withoutRequest) {
      assert.deepEqual(descriptor.parameters, []);
    }
    const withRequest = SENTINEL_DESCRIPTORS.filter(
      (descriptor) => descriptor.method !== "state" && descriptor.method !== "stats",
    );
    assert.equal(withRequest.length, 10);
    for (const descriptor of withRequest) {
      const [parameter] = descriptor.parameters;
      assert.ok(parameter !== undefined, `${descriptor.method} 应有 request 参数`);
      assert.equal(parameter.name, "request");
      assert.equal(parameter.wire, "request");
      assert.equal(parameter.source, "json");
    }
  });

  it("恢复流标出线模式与取消参，单值方法不标", () => {
    const restore = descriptorOf("restore");
    assert.equal(restore.mode, "stream");
    assert.deepEqual(restore.cancellation, { parameter: "signal" });
    for (const descriptor of SENTINEL_DESCRIPTORS.filter((item) => item.method !== "restore")) {
      assert.ok(descriptor.mode === undefined, `${descriptor.method} 不应标成流`);
      assert.ok(descriptor.cancellation === undefined, `${descriptor.method} 不应带取消参`);
    }
  });

  it("十档请求 codec 用线上类型标识并照形状解析", () => {
    for (const [method, symbol] of Object.entries(REQUEST_SYMBOLS)) {
      const [parameter] = descriptorOf(method).parameters;
      assert.ok(parameter !== undefined);
      const codec = strictCodecOf(parameter);
      assert.equal(codec.typeSymbol, `${SENTINEL_PACKAGE_NAME}#${symbol}`);
      const request = VALID_REQUESTS[method];
      assert.ok(request !== undefined, `${method} 缺少合法样本`);
      assert.deepEqual(codec.create().parse(request), request);
    }
  });

  it("不合形状的请求当场抛 TypeError", () => {
    for (const [method, request] of Object.entries(INVALID_REQUESTS)) {
      const [parameter] = descriptorOf(method).parameters;
      assert.ok(parameter !== undefined);
      const codec = strictCodecOf(parameter);
      assert.throws(() => codec.create().parse(request), TypeError);
    }
  });
});

describe("createSentinelReader", () => {
  it("没有 remote 服务或形状不符时不造读面", () => {
    assert.equal(createSentinelReader({}), undefined);
    assert.equal(createSentinelReader({ get: () => null }), undefined);
    assert.equal(createSentinelReader({ get: () => ({ $mount: 7 }) }), undefined);
  });

  it("造出读面时不立刻挂载，首次读取才交 descriptor 表", async () => {
    const rig = namespaceOf(() => ({ ok: true, value: STATE_VIEW }));
    const host = hostOf({ namespace: rig.namespace });
    const reader = createSentinelReader(host.ctx);
    assert.ok(reader !== undefined);
    assert.deepEqual(host.mounts, []);
    await reader.state();
    const [contribution] = host.mounts;
    assert.ok(isRecord(contribution));
    const { package: pkg, descriptors } = contribution;
    assert.equal(pkg, SENTINEL_PACKAGE_NAME);
    assert.equal(descriptors, SENTINEL_DESCRIPTORS);
    assert.deepEqual(
      rig.calls.map((call) => call.method),
      ["state"],
    );
  });
});

describe("应答窄化", () => {
  it("state 与 stats 只回形状合法的读数", async () => {
    const rig = namespaceOf((method) => ({
      ok: true,
      value: method === "state" ? STATE_VIEW : STATS_VIEW,
    }));
    const reader = readerOf(rig);
    assert.deepEqual(await reader.state(), STATE_VIEW);
    assert.deepEqual(await reader.stats(), STATS_VIEW);
  });

  it("读数缺字段或计数不合法时拿不到", async () => {
    const rig = namespaceOf(() => ({ ok: true, value: { guard: { denied: -1, byRule: {} } } }));
    const reader = readerOf(rig);
    assert.equal(await reader.state(), undefined);
    assert.equal(await reader.stats(), undefined);
  });

  it("rules 按项目过滤，拒绝回执原样回传，畸形卡片返回 undefined", async () => {
    const passed = namespaceOf(() => ({ ok: true, value: { ok: true, rules: [CARD] } }));
    const reader = readerOf(passed);
    assert.deepEqual(await reader.rules(), { ok: true, rules: [CARD] });
    assert.deepEqual(callOf(passed, "rules").request, {});
    assert.deepEqual(await reader.rules(PROJECT), { ok: true, rules: [CARD] });
    assert.deepEqual(lastCallOf(passed).request, { project: PROJECT });

    const refused = namespaceOf(() => ({
      ok: true,
      value: { ok: false, code: "NO_SERVICE", status: 503 },
    }));
    assert.deepEqual(await readerOf(refused).rules(), {
      ok: false,
      code: "NO_SERVICE",
      status: 503,
    });
    const malformed = namespaceOf(() => ({
      ok: true,
      value: { ok: true, rules: [{ id: RULE_ID }] },
    }));
    assert.equal(await readerOf(malformed).rules(), undefined);
    const unmarked = namespaceOf(() => ({
      ok: true,
      value: { ok: "yes", rules: [] },
    }));
    assert.equal(await readerOf(unmarked).rules(), undefined);
  });

  it("lessonDetail 不给游标时只交 id，拒绝回执照原样交出", async () => {
    const ok = namespaceOf(() => ({
      ok: true,
      value: { ok: true, id: RULE_ID, evidence: [], nextCursor: null },
    }));
    const reader = readerOf(ok);
    assert.deepEqual(await reader.lessonDetail(RULE_ID), {
      ok: true,
      id: RULE_ID,
      evidence: [],
      nextCursor: null,
    });
    assert.deepEqual(callOf(ok, "lessonDetail").request, { id: RULE_ID });
    await reader.lessonDetail(RULE_ID, 9);
    assert.deepEqual(lastCallOf(ok).request, { id: RULE_ID, cursor: 9 });

    const refused = namespaceOf(() => ({
      ok: true,
      value: { ok: false, error: "没找到", status: 404 },
    }));
    assert.deepEqual(await readerOf(refused).lessonDetail(RULE_ID), {
      ok: false,
      error: "没找到",
      status: 404,
    });
  });

  it("每个写面把请求原样交给宿主并按回执窄化", async () => {
    const replies: Readonly<Record<string, unknown>> = {
      cancel: { ok: true, cancelled: true },
      lessonAction: { ok: true, state: "armed", revision: 3 },
      reask: { ok: true, duplicate: true, warning: "cancel-failed" },
      restoreDecide: { ok: true },
      resume: { ok: true, scheduled: true },
      run: { ok: true, started: true, cwd: "/w", runId: "run-1" },
      toggle: { ok: true, enabled: false },
    };
    const rig = namespaceOf((method) => ({ ok: true, value: replies[method] }));
    const reader = readerOf(rig);
    assert.deepEqual(await reader.cancel(SESSION_ID), { ok: true, cancelled: true });
    assert.deepEqual(callOf(rig, "cancel").request, { segment: "rescue", sessionId: SESSION_ID });
    assert.deepEqual(await reader.lessonAction({ id: RULE_ID, action: "arm" }), {
      ok: true,
      state: "armed",
      revision: 3,
    });
    assert.deepEqual(callOf(rig, "lessonAction").request, { id: RULE_ID, action: "arm" });
    assert.deepEqual(await reader.run(SESSION_ID), {
      ok: true,
      started: true,
      cwd: "/w",
      runId: "run-1",
    });
    assert.deepEqual(callOf(rig, "run").request, { segment: "gate", sessionId: SESSION_ID });
    assert.deepEqual(await reader.toggle("guard", false), { ok: true, enabled: false });
    assert.deepEqual(callOf(rig, "toggle").request, { segment: "guard", enabled: false });
    assert.deepEqual(await reader.resume(SESSION_ID), { ok: true, scheduled: true });
    assert.deepEqual(callOf(rig, "resume").request, { sessionId: SESSION_ID });
    assert.deepEqual(await reader.reask(SESSION_ID, "再来一次", REQUEST_ID), {
      ok: true,
      duplicate: true,
      warning: "cancel-failed",
    });
    assert.deepEqual(callOf(rig, "reask").request, {
      sessionId: SESSION_ID,
      text: "再来一次",
      requestId: REQUEST_ID,
    });
    assert.deepEqual(await reader.decide({ resume: [SESSION_ID], dismiss: [] }), { ok: true });
    assert.deepEqual(callOf(rig, "restoreDecide").request, {
      resume: [SESSION_ID],
      dismiss: [],
    });
  });

  it("reconnect 只发重连档请求，并按 restored 字段窄化", async () => {
    const rig = namespaceOf(() => ({
      ok: true,
      value: { ok: true, restored: 3 },
    }));
    const reader = readerOf(rig);
    assert.equal(await reader.reconnect(), 3);
    assert.deepEqual(callOf(rig, "resume").request, { reconnect: true });
    const scheduled = namespaceOf(() => ({
      ok: true,
      value: { ok: true, scheduled: true },
    }));
    assert.equal(await readerOf(scheduled).reconnect(), undefined);
  });

  it("拒绝回执按数据交出，不折成拿不到", async () => {
    const refusal = { ok: false, code: "BUSY", status: 409 };
    const rig = namespaceOf(() => ({ ok: true, value: refusal }));
    const reader = readerOf(rig);
    assert.deepEqual(await reader.cancel(SESSION_ID), refusal);
    assert.deepEqual(await reader.toggle("rescue", true), refusal);
    assert.deepEqual(await reader.resume(SESSION_ID), refusal);
    assert.deepEqual(await reader.decide({ resume: [], dismiss: [] }), refusal);
  });

  it("应答不是 RemoteResult 时按网关故障抛出", async () => {
    const notResult = readerOf(namespaceOf(() => 7));
    await assert.rejects(notResult.state(), /不是 RemoteResult/u);

    const noValue = readerOf(namespaceOf(() => ({ ok: true })));
    await assert.rejects(noValue.state(), /ok 分支缺 value/u);

    const badError = readerOf(namespaceOf(() => ({ ok: false, error: { code: 7, message: "x" } })));
    await assert.rejects(badError.state(), /error 分支缺 code\/message/u);

    const failed = readerOf(
      namespaceOf(() => ({ ok: false, error: { code: "BUSY", message: "忙" } })),
    );
    await assert.rejects(failed.state(), /^Error: BUSY: 忙$/u);
  });

  it("挂载失败只影响当前一次读取，下一次重新挂载", async () => {
    const rig = namespaceOf(() => ({ ok: true, value: STATE_VIEW }));
    let attempts = 0;
    const mount = (): Promise<unknown> => {
      attempts += 1;
      return attempts === 1 ? Promise.reject(new Error(MOUNT_BOOM)) : Promise.resolve();
    };
    const reader = readerOf(rig, { mount });
    await assert.rejects(reader.state(), /mount boom/u);
    assert.deepEqual(await reader.state(), STATE_VIEW);
    assert.equal(attempts, 2);
  });

  it("命名空间缺席或不完整时拒绝读取", async () => {
    const missing = createSentinelReader(hostOf({}).ctx);
    assert.ok(missing !== undefined);
    await assert.rejects(missing.state(), /未提供：宿主网关没有挂上这个命名空间/u);

    const rig = namespaceOf(() => ({ ok: true, value: STATE_VIEW }));
    const partial: Record<string, unknown> = { ...rig.namespace };
    delete partial["toggle"];
    const reader = createSentinelReader(hostOf({ namespace: partial }).ctx);
    assert.ok(reader !== undefined);
    await assert.rejects(reader.state(), /未提供：宿主网关没有挂上这个命名空间/u);
  });
});

describe("恢复流泵送", () => {
  it("宿主没有流通道时不起订阅", () => {
    const rig = namespaceOf();
    const reader = readerOf(rig);
    assert.equal(reader.watch(IGNORE_VIEW, IGNORE_ERROR), null);
  });

  it("逐帧交给页面并回执消费", async () => {
    const stream = streamRigOf([STREAM_VIEW_A, STREAM_VIEW_B]);
    const reader = readerOf(namespaceOf(), { stream: stream.stream });
    const views: unknown[] = [];
    const errors: string[] = [];
    const stop = reader.watch(
      (view) => {
        views.push(view);
      },
      (message) => {
        errors.push(message);
      },
    );
    assert.ok(stop !== null);
    await sleep(0);
    await sleep(0);
    assert.deepEqual(views, [STREAM_VIEW_A, STREAM_VIEW_B]);
    assert.deepEqual(stream.accepted, [0, 1]);
    assert.deepEqual(errors, []);
    const [options] = stream.opened;
    assert.ok(isRecord(options));
    assert.equal(options["name"], STREAM_NAME);
    assert.deepEqual(stream.ended, [STREAM_ENDED]);
    const [produced] = stream.produced;
    assert.ok(isRecord(produced));
    assert.equal(typeof Reflect.get(produced, Symbol.asyncIterator), "function");
  });

  it("撤销后断开通道且不再交帧", async () => {
    const stream = streamRigOf([STREAM_VIEW_A, STREAM_VIEW_B]);
    const reader = readerOf(namespaceOf(), { stream: stream.stream });
    const views: unknown[] = [];
    const stop = reader.watch((view) => {
      views.push(view);
    }, IGNORE_ERROR);
    assert.ok(stop !== null);
    await sleep(0);
    await sleep(0);
    stop();
    await sleep(0);
    assert.deepEqual(stream.disposed, [1]);
    assert.deepEqual(stream.accepted, [0, 1]);
    assert.equal(views.length, 2);
  });

  it("页面在处理第一帧时撤销，后续帧不再交出", async () => {
    const stream = streamRigOf([STREAM_VIEW_A, STREAM_VIEW_B]);
    const reader = readerOf(namespaceOf(), { stream: stream.stream });
    const views: unknown[] = [];
    let stop: (() => void) | null = null;
    stop = reader.watch((view) => {
      views.push(view);
      stop?.();
    }, IGNORE_ERROR);
    assert.ok(stop !== null);
    await sleep(0);
    await sleep(0);
    assert.deepEqual(views, [STREAM_VIEW_A]);
    assert.deepEqual(stream.accepted, [0]);
    assert.deepEqual(stream.disposed, [1]);
  });

  it("撤销发生在挂载前时连通道都不打开", async () => {
    const stream = streamRigOf([]);
    const reader = readerOf(namespaceOf(), { stream: stream.stream });
    const stop = reader.watch(IGNORE_VIEW, IGNORE_ERROR);
    assert.ok(stop !== null);
    stop();
    await sleep(0);
    await sleep(0);
    assert.deepEqual(stream.opened, []);
    assert.deepEqual(stream.disposed, []);
  });

  it("断开失败交给读面而不是静默咽下", async () => {
    const stream = streamRigOf([], { dispose: () => Promise.reject(new Error(DISPOSE_BOOM)) });
    const reader = readerOf(namespaceOf(), { stream: stream.stream });
    const errors: string[] = [];
    const stop = reader.watch(IGNORE_VIEW, (message) => {
      errors.push(message);
    });
    assert.ok(stop !== null);
    await sleep(0);
    await sleep(0);
    stop();
    await sleep(0);
    assert.equal(errors.length, 1);
    assert.ok(errors[0]?.includes(DISPOSE_BOOM) === true, "错误要带出 dispose 的原因");
  });

  it("打开通道抛错时按错误交给读面", async () => {
    const stream = streamRigOf([], { throws: true });
    const reader = readerOf(namespaceOf(), { stream: stream.stream });
    const errors: string[] = [];
    reader.watch(IGNORE_VIEW, (message) => {
      errors.push(message);
    });
    await sleep(0);
    await sleep(0);
    assert.equal(errors.length, 1);
    assert.ok(errors[0]?.includes(STREAM_BOOM) === true);
  });

  it("撤销后泵体才抛错时不报成流故障", async () => {
    const stream = streamRigOf([STREAM_VIEW_A, STREAM_VIEW_B], { throwAfter: 1 });
    const reader = readerOf(namespaceOf(), { stream: stream.stream });
    const errors: string[] = [];
    let stop: (() => void) | null = null;
    stop = reader.watch(
      () => {
        stop?.();
      },
      (message) => {
        errors.push(message);
      },
    );
    assert.ok(stop !== null);
    await sleep(0);
    await sleep(0);
    assert.deepEqual(errors, []);
    assert.deepEqual(stream.disposed, [1]);
  });

  it("恢复流收到拒绝帧时按拒绝原因交给读面", async () => {
    const stream = streamRigOf([{ ok: false, code: "BUSY", status: 409 }]);
    const reader = readerOf(namespaceOf(), { stream: stream.stream });
    const errors: string[] = [];
    reader.watch(IGNORE_VIEW, (message) => {
      errors.push(message);
    });
    await sleep(0);
    await sleep(0);
    assert.equal(errors.length, 1);
    assert.ok(errors[0]?.includes("恢复流被拒绝：BUSY") === true);
  });

  it("恢复流收到 NO_SERVICE 时交给不可用通道，不记成错误", async () => {
    const stream = streamRigOf([{ ok: false, code: "NO_SERVICE", status: 503 }]);
    const reader = readerOf(namespaceOf(), { stream: stream.stream });
    const errors: string[] = [];
    let unavailable = 0;
    reader.watch(
      IGNORE_VIEW,
      (message) => {
        errors.push(message);
      },
      () => {
        unavailable += 1;
      },
    );
    await sleep(0);
    await sleep(0);
    assert.equal(unavailable, 1);
    assert.deepEqual(errors, []);
  });

  it("不成形的恢复帧按普通流故障交给读面", async () => {
    const stream = streamRigOf([{ foo: 1 }]);
    const reader = readerOf(namespaceOf(), { stream: stream.stream });
    const errors: string[] = [];
    reader.watch(IGNORE_VIEW, (message) => {
      errors.push(message);
    });
    await sleep(0);
    await sleep(0);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.includes("恢复流被拒绝") ?? true, false);
  });

  it("挂载失败时把原因交给读面", async () => {
    const stream = streamRigOf([]);
    const reader = readerOf(namespaceOf(), {
      stream: stream.stream,
      mount: () => Promise.reject(new Error(MOUNT_BOOM)),
    });
    const errors: string[] = [];
    reader.watch(IGNORE_VIEW, (message) => {
      errors.push(message);
    });
    await sleep(0);
    await sleep(0);
    assert.equal(errors.length, 1);
    assert.ok(errors[0]?.includes(MOUNT_BOOM) === true);
  });
});
