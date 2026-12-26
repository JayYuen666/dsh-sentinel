// test/lessons/digest.test.ts —— 跑一次提炼：取数、发流、收正文、建候选。
//
// 这里钉的是「一次提炼从差评到候选卡」的合同：模型选择与超时在入口拦、流必须有 finish
// 且终态为 stop、读不懂的输出不许走成「0 条」、落库回执要分清 created / dropped / 重复。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { brandNumber, brandString } from "@deepseek-ai/dsh-brand";

import { digestCreatedLine, runDigest } from "../../lib/lessons/digest.ts";
import type {
  DigestResult,
  DigestStream,
  DigestStreamOptions,
  LlmService,
  ModelSelection,
  SessionEvent,
} from "../../lib/lessons/digest.ts";
import { digestSystemPrompt } from "../../lib/lessons/digest-prompt.ts";
import type {
  CandidateInput,
  CandidateReceipt,
  LessonStore,
} from "../../lib/lessons/lesson-store.ts";
import type { LessonRecord, RuleCard } from "../../lib/lessons/lesson-schema.ts";
import { fill, LESSON_MESSAGES } from "../../lib/lessons/messages.ts";
import { setTimeout as sleep } from "node:timers/promises";

const { zh } = LESSON_MESSAGES;

/** 引用标记：定界函数给每行行首加的那一个字符。 */
const QUOTE_MARK = "│";

/** 一次提炼的固定时刻：卡片夹具用它。 */
const NOW = 1_700_000_000_000;

/** 流帧的正文段类型名（提炼只认正文与结尾两帧）。 */
const TEXT_DELTA = "text-delta";

/** 提炼产出的规则类别与来源标记。 */
const CATEGORY = "factgate-deny";
const ORIGIN = "lessons-digest";

/** 发出去的那次模型请求（用例断言提示词与信号面）。 */
interface Captured {
  readonly options: DigestStreamOptions;
}

/** 一串流帧包成异步迭代器。 */
function framesOf(frames: readonly unknown[]): DigestStream {
  return (async function* streamFrames(): AsyncGenerator {
    for (const frame of frames) {
      yield frame;
    }
  })();
}

/** 正常收场的一串帧：正文 + stop。 */
function stopWith(text: string): DigestStream {
  return framesOf([
    { type: TEXT_DELTA, text },
    { type: "finish", reason: { kind: "stop" } },
  ]);
}

/** 一次发流的替身：记下请求，回给定流。 */
function llmOf(makeStream: (options: DigestStreamOptions) => DigestStream): {
  llm: LlmService;
  captured: Captured[];
} {
  const captured: Captured[] = [];
  const llm: LlmService = {
    stream: (options: DigestStreamOptions): DigestStream => {
      captured.push({ options });
      return makeStream(options);
    },
  };
  return { llm, captured };
}

/** 永不落定的一路流：超时是唯一出口。 */
async function* hungStream(): AsyncGenerator {
  await Promise.race([]);
  yield { type: TEXT_DELTA, text: "" };
}

/** 迟到的一路流：先给一帧，挂满延迟后才抛。 */
async function* lateFailureStream(error: Error): AsyncGenerator {
  yield { type: TEXT_DELTA, text: "" };
  await sleep(20);
  throw error;
}

/** 永不落定、只记「被结束」的一路流：验证超时后显式收迭代。 */
function trackedHungStream(onReturn: () => void): DigestStream {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.withResolvers<IteratorResult<unknown>>().promise,
      return: () => {
        onReturn();
        return Promise.resolve({ done: true, value: undefined });
      },
    }),
  };
}

/** abort 之后立刻交空 stop 的一路流：真实原因是被放弃，不是模型没说话。 */
function emptyAfterAbortStream(signal: AbortSignal): DigestStream {
  let finished = false;
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        if (finished) {
          return Promise.resolve({ done: true, value: undefined });
        }
        const waiting = Promise.withResolvers<IteratorResult<unknown>>();
        signal.addEventListener(
          "abort",
          () => {
            finished = true;
            waiting.resolve({ done: false, value: { type: "finish", reason: { kind: "stop" } } });
          },
          { once: true },
        );
        return waiting.promise;
      },
      return: () => Promise.resolve({ done: true, value: undefined }),
    }),
  };
}

/** 一张最小可用的规则卡。 */
function card(overrides: Partial<RuleCard> = {}): RuleCard {
  return {
    id: "rule-1",
    project: "p1",
    category: CATEGORY,
    signature: "sig-1",
    statement: "先读再改",
    status: "candidate",
    createdAt: NOW,
    updatedAt: NOW,
    occurrences: 1,
    sources: [ORIGIN],
    violation: 0,
    suppressed: 0,
    samples: 0,
    recurrences: 0,
    evidence: [],
    origin: ORIGIN,
    ...overrides,
  };
}

/** 只为提炼服务的库替身：近期经验恒空，落库按用例给的回执应答。 */
function storeOf(
  respond: (input: CandidateInput, index: number) => CandidateReceipt = (input) => ({
    card: card({
      category: input.category,
      signature: input.signature,
      statement: input.statement,
    }),
    persisted: true,
  }),
): { store: LessonStore; calls: CandidateInput[] } {
  const calls: CandidateInput[] = [];
  // type-escape: 只实现用例要用的几名成员，类型上无法表达「库的子集」。
  const store = {
    recentLessons: (): readonly LessonRecord[] => [],
    addCandidate: async (input: CandidateInput): Promise<CandidateReceipt> => {
      calls.push(input);
      return respond(input, calls.length - 1);
    },
  } as unknown as LessonStore;
  return { store, calls };
}

/** 一份候选的模型输出：类别在表内、正文非空。 */
function ruleJson(index: number, category = CATEGORY): string {
  return JSON.stringify({
    category,
    statement: `第 ${String(index)} 条规则`,
    signature: `sig-${String(index)}`,
  });
}

/** 跑一次提炼的默认入参。 */
async function run(
  store: LessonStore,
  llm: LlmService,
  overrides: {
    readonly selection?: ModelSelection | undefined;
    readonly session?: { readonly id?: string; readonly header?: { readonly cwd?: string } };
    readonly events?: readonly SessionEvent[];
    readonly cwd?: string;
    readonly extra?: string;
    readonly timeoutMs?: number;
  } = {},
): Promise<DigestResult> {
  return runDigest(
    store,
    overrides.session ?? { id: "s1", header: { cwd: "/work/p1" } },
    llm,
    "selection" in overrides ? overrides.selection : { provider: "ark", model: "m1" },
    {
      messages: zh,
      events: overrides.events ?? [],
      timeoutMs: overrides.timeoutMs ?? 5000,
      ...(overrides.cwd === undefined ? {} : { cwd: overrides.cwd }),
      ...(overrides.extra === undefined ? {} : { extra: overrides.extra }),
    },
  );
}

/** 官方差评事件：载荷与信封的品牌字段都从事件联合自身取出，不额外引反馈包。 */
type PutEvent = Extract<SessionEvent, { type: "feedback/message-put" }>;
type PutData = PutEvent["data"];

/** 一条消息级评价事件（rating 决定它是差评还是好评）。 */
function feedbackEvent(
  messageId: string,
  rating: "negative" | "positive",
  note: string,
): SessionEvent {
  return {
    type: "feedback/message-put",
    seq: brandNumber<PutEvent["seq"]>(0),
    time: NOW,
    data: {
      sessionId: brandString<PutData["sessionId"]>("s1"),
      item: {
        messageId: brandString<PutData["item"]["messageId"]>(messageId),
        rating,
        note,
        version: brandString<PutData["item"]["version"]>(`v:${messageId}`),
        createdAt: NOW,
        updatedAt: NOW,
      },
    },
  };
}

describe("入口守卫：模型选择与超时", () => {
  it("没有可用的 provider/model 时直接拒绝，不发流", async () => {
    const { store } = storeOf();
    const { llm, captured } = llmOf(() => stopWith("[]"));
    await assert.rejects(run(store, llm, { selection: undefined }), {
      message: zh.errNoModelSelection,
    });
    await assert.rejects(run(store, llm, { selection: { provider: "  ", model: "m1" } }), {
      message: zh.errNoModelSelection,
    });
    await assert.rejects(
      // type-escape: provider 不是字符串是运行期漂移，类型上无从表达。
      run(store, llm, { selection: { provider: 1, model: "m1" } as unknown as ModelSelection }),
      { message: zh.errNoModelSelection },
    );
    assert.equal(captured.length, 0);
  });

  it("超时必须是正的有限毫秒数且不超过定时器上限", async () => {
    const { store } = storeOf();
    const { llm } = llmOf(() => stopWith("[]"));
    const invalid = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648];
    await Promise.all(
      invalid.map((timeoutMs) =>
        assert.rejects(run(store, llm, { timeoutMs }), {
          message: zh.errDigestTimeoutInvalid.replaceAll("{max}", "2147483647"),
        }),
      ),
    );
  });

  it("provider/model 的空白被裁掉、reasoningEffort 空白则整位不发", async () => {
    const { store } = storeOf();
    const { llm, captured } = llmOf(() => stopWith("[]"));
    await run(store, llm, {
      selection: { provider: "  ark  ", model: " m1 ", reasoningEffort: "   " },
    });
    const first = captured.at(0);
    assert.ok(first !== undefined, "必须发出一次请求");
    assert.equal(first.options.provider, "ark");
    assert.equal(first.options.model, "m1");
    assert.equal(Object.hasOwn(first.options, "reasoningEffort"), false);
  });

  it("给了 reasoningEffort 就原样带进请求", async () => {
    const { store } = storeOf();
    const { llm, captured } = llmOf(() => stopWith("[]"));
    await run(store, llm, {
      selection: { provider: "ark", model: "m1", reasoningEffort: "high" },
    });
    assert.equal(captured.at(0)?.options.reasoningEffort, "high");
  });
});

describe("发流：请求形状", () => {
  it("system 用同一份消息表拼，用户帧带上定界后的正文与背景", async () => {
    const { store } = storeOf();
    const { llm, captured } = llmOf(() => stopWith("[]"));
    await run(store, llm, { events: [feedbackEvent("m1", "negative", "太慢了")] });
    const first = captured.at(0);
    assert.ok(first !== undefined, "必须发出一次请求");
    assert.equal(first.options.system, digestSystemPrompt(zh));
    const message = first.options.messages.at(0);
    assert.ok(message !== undefined, "必须带一条用户帧");
    assert.equal(message.role, "user");
    assert.equal(typeof message.id, "string", "消息由官方 createUserMessage 构造，带持久化 id");
    assert.deepEqual(message.source, { kind: "plugin:dsh-sentinel", form: "instructions" });
    assert.equal(first.options.purpose, "sentinel-lessons-digest");
    const block = message.content.at(0);
    assert.ok(block?.type === "text");
    const body = block.text;
    assert.equal(body.includes(`${QUOTE_MARK} 太慢了`), true);
    assert.equal(body.includes(zh.lessonsNoHistory), true, "背景段也进同一帧");
    assert.equal(first.options.signal instanceof AbortSignal, true);
  });
});

describe("收正文：流的一帧帧", () => {
  it("缺 finish 块按「流没说完」拒绝，而不是当成空结果", async () => {
    const { store } = storeOf();
    const { llm } = llmOf(() => framesOf([{ type: TEXT_DELTA, text: "[]" }]));
    await assert.rejects(run(store, llm), { message: zh.errMissingFinishChunk });
  });

  it("终态不是 stop 时把 kind 与失败原因带进报错", async () => {
    const { store } = storeOf();
    const { llm } = llmOf(() =>
      framesOf([
        { type: TEXT_DELTA, text: "[]" },
        { type: "finish", reason: { kind: "length", failure: { message: "max tokens" } } },
      ]),
    );
    await assert.rejects(run(store, llm), {
      message: fill(zh.errIncompleteFinish, { kind: "length", failure: ": max tokens" }),
    });
  });

  it("终态块缺 kind 时按 unknown 报，非记录帧被忽略", async () => {
    const { store } = storeOf();
    const { llm } = llmOf(() => framesOf([42, { type: "finish", reason: "halt" }]));
    await assert.rejects(run(store, llm), {
      message: fill(zh.errIncompleteFinish, { kind: "unknown", failure: "" }),
    });
  });

  it("正文只有空白时按空结果拒绝", async () => {
    const { store } = storeOf();
    const { llm } = llmOf(() => stopWith("   "));
    await assert.rejects(run(store, llm), { message: zh.errEmptyDigest });
  });

  it("读不懂的输出按不可解析拒绝，不走成 0 条", async () => {
    const { store } = storeOf();
    const { llm } = llmOf(() => stopWith("这里没有数组"));
    await assert.rejects(run(store, llm), { message: zh.errUnreadableDigest });
  });
});

describe("发流：超时", () => {
  it("流永不落定时按超时收场", async () => {
    const { store } = storeOf();
    const { llm } = llmOf(hungStream);
    await assert.rejects(run(store, llm, { timeoutMs: 5 }), {
      message: fill(zh.errDigestTimeout, { ms: 5 }),
    });
  });

  it("超时放弃后显式结束底层流，不把它挂在适配器里", async () => {
    let ended = false;
    const { llm } = llmOf(() =>
      trackedHungStream(() => {
        ended = true;
      }),
    );
    await assert.rejects(run(storeOf().store, llm, { timeoutMs: 5 }), {
      message: fill(zh.errDigestTimeout, { ms: 5 }),
    });
    assert.equal(ended, true, "超时收场必须调用迭代器的 return()");
  });

  it("超时后适配器交空 stop 时仍报超时，而不是空输出", async () => {
    const { llm } = llmOf((options) => emptyAfterAbortStream(options.signal));
    await assert.rejects(run(storeOf().store, llm, { timeoutMs: 5 }), {
      message: fill(zh.errDigestTimeout, { ms: 5 }),
    });
  });

  it("到点后底层错误拴在 cause 上，对外仍是本地化超时", async () => {
    const { store } = storeOf();
    const late = new Error("adapter hung up");
    const { llm } = llmOf(() => lateFailureStream(late));
    await assert.rejects(run(store, llm, { timeoutMs: 1 }), (error: unknown) => {
      assert.equal(error instanceof Error, true);
      assert.equal((error as Error).message, fill(zh.errDigestTimeout, { ms: 1 }));
      assert.equal((error as Error).cause, late);
      return true;
    });
  });
});

describe("落库：候选卡的回执", () => {
  it("收下的候选写进库并回显卡片字段，detail 是截断后的提示词", async () => {
    const { store, calls } = storeOf();
    const { llm } = llmOf(() => stopWith(`[${ruleJson(1)}]`));
    const result = await run(store, llm, { extra: "长".repeat(800) });
    assert.deepEqual(result.created, [
      { category: CATEGORY, signature: "sig-1", statement: "第 1 条规则" },
    ]);
    assert.deepEqual(result.dropped, []);
    assert.equal(result.feedbackCount, 0);
    assert.equal(calls.length, 1);
    const input = calls.at(0);
    assert.ok(input !== undefined, "候选必须落一次库");
    assert.equal(input.source, ORIGIN);
    assert.equal(input.detail.length, 400);
    assert.equal(input.detail.startsWith("## "), true);
  });

  it("同一会话同一批差评的幂等键稳定，附加说明不同则不同", async () => {
    const { store, calls } = storeOf();
    const { llm } = llmOf(() => stopWith(`[${ruleJson(1)}]`));
    await run(store, llm, { events: [feedbackEvent("m1", "negative", "太慢了")], extra: "甲" });
    await run(store, llm, { events: [feedbackEvent("m1", "negative", "太慢了")], extra: "甲" });
    await run(store, llm, { events: [feedbackEvent("m1", "negative", "太慢了")], extra: "乙" });
    const keys = calls.map((input) => input.digestKey);
    assert.equal(keys.at(0), keys.at(1));
    assert.notEqual(keys.at(0), keys.at(2));
  });

  it("工作目录按 options.cwd 优先，缺省落会话头", async () => {
    const { store, calls } = storeOf();
    const { llm } = llmOf(() => stopWith(`[${ruleJson(1)}]`));
    await run(store, llm, { cwd: "/work/p2" });
    assert.equal(calls.at(0)?.cwd, "/work/p2");
    await run(store, llm, { session: { id: "s2" } });
    assert.equal(calls.at(1)?.cwd, undefined);
    const bare = await run(store, llm, { session: {} });
    assert.equal(bare.project, "default");
  });

  it("库拒写时进 dropped，不谎报 created", async () => {
    const { store } = storeOf((input) => ({
      card: card({ statement: input.statement }),
      persisted: false,
    }));
    const { llm } = llmOf(() => stopWith(`[${ruleJson(1)}]`));
    const result = await run(store, llm);
    assert.deepEqual(result.created, []);
    assert.deepEqual(result.dropped, [
      { category: CATEGORY, signature: "sig-1", statement: "第 1 条规则" },
    ]);
  });

  it("落库抛错时记 dropped 并留一条日志，其余候选照常写", async () => {
    const { store } = storeOf((input, index) => {
      if (index === 0) {
        throw new Error("db is gone");
      }
      return {
        card: card({ signature: input.signature, statement: input.statement }),
        persisted: true,
      };
    });
    const { llm } = llmOf(() => stopWith(`[${ruleJson(1)},${ruleJson(2)}]`));
    const result = await run(store, llm);
    assert.deepEqual(result.created, [
      { category: CATEGORY, signature: "sig-2", statement: "第 2 条规则" },
    ]);
    assert.equal(result.dropped.length, 1);
    assert.equal(result.dropped.at(0)?.signature, "sig-1");
  });

  it("同一批已计过的候选既不算 created 也不算 dropped", async () => {
    const { store } = storeOf((input) => ({
      card: card({ signature: input.signature }),
      persisted: true,
      duplicate: true,
    }));
    const { llm } = llmOf(() => stopWith(`[${ruleJson(1)}]`));
    const result = await run(store, llm);
    assert.deepEqual([result.created.length, result.dropped.length], [0, 0]);
  });

  it("命中的卡已定档时记 dropped，不谎报 created", async () => {
    const { store } = storeOf((input) => ({
      card: card({ signature: input.signature, status: "armed" }),
      persisted: true,
    }));
    const { llm } = llmOf(() => stopWith(`[${ruleJson(1)}]`));
    const result = await run(store, llm);
    assert.deepEqual([result.created.length, result.dropped.length], [0, 1]);
    assert.equal(result.dropped.at(0)?.signature, "sig-1");
  });

  it("单轮候选上限之外的条目直接进 dropped，不落库", async () => {
    const { store, calls } = storeOf();
    const rules = Array.from({ length: 21 }, (_value, index) => ruleJson(index + 1)).join(",");
    const { llm } = llmOf(() => stopWith(`[${rules}]`));
    const result = await run(store, llm);
    assert.equal(calls.length, 20);
    assert.equal(result.created.length, 20);
    assert.deepEqual(result.dropped, [
      { category: CATEGORY, signature: "sig-21", statement: "第 21 条规则" },
    ]);
  });

  it("模型提的条目全被白名单拒收时，回执为空且不落库", async () => {
    const { store, calls } = storeOf();
    const { llm } = llmOf(() => stopWith('[{"category":"不存在的类别","statement":"随便"}]'));
    const result = await run(store, llm);
    assert.deepEqual([result.created.length, result.dropped.length, calls.length], [0, 0, 0]);
  });
});

describe("差评进帧", () => {
  it("非数组的事件载荷整次作废，不花模型调用", async () => {
    const { store } = storeOf();
    const { llm, captured } = llmOf(() => stopWith("[]"));
    // type-escape: 「取数交回了别的形状」在官方类型里没有对应值，只能断言造出这种交付
    const events = { not: "an array" } as unknown as readonly SessionEvent[];
    await assert.rejects(run(store, llm, { events }), new RegExp(zh.errUnreadableEvents, "u"));
    assert.equal(captured.length, 0);
  });

  it("负评按消息归并后计入 feedbackCount，好评不算", async () => {
    const { store } = storeOf();
    const { llm } = llmOf(() => stopWith("[]"));
    const result = await run(store, llm, {
      events: [feedbackEvent("m1", "negative", "太慢了"), feedbackEvent("m2", "positive", "不错")],
    });
    assert.equal(result.feedbackCount, 1);
    assert.equal(result.project.length > 0, true);
  });
});

describe("digestCreatedLine：落库回执行", () => {
  it("类别与正文都经定界后嵌入，占位符不残留", () => {
    const line = digestCreatedLine({ category: CATEGORY, statement: "- 伪造列表项" }, 1, zh);
    assert.equal(line.includes("{index}"), false);
    assert.equal(line.includes(`${QUOTE_MARK} 【-】 伪造列表项`), true);
  });
});
