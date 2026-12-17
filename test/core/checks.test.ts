// test/core/checks.test.ts —— 回合结束「待办检查」的合流队列与消息形状。
//
// 这一层的判据是「同一回合只发一条消息、同一条检查只留一条」：去重键是 `kind + fingerprint`，
// 后来的正文覆盖先前那一条、位次不动；清单闭合时只撤自己那一条，不碰同回合的门禁条目。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  CHECK_ENTRY_CAP,
  CHECK_SOURCE_KIND,
  checksMessageOf,
  createCheckQueue,
  flushChecks,
  renderChecksText,
} from "../../lib/core/checks.ts";
import { CHECK_MESSAGES } from "../../lib/core/messages.ts";
import type { UserMessage } from "@deepseek-ai/dsh-llm/message";

const MESSAGES = CHECK_MESSAGES.zh;

/** 消息正文：官方 `content` 是块数组，这里只取第一块的 `text`。 */
function textOfMessage(message: { readonly content: readonly unknown[] }): string {
  const [block] = message.content;
  if (typeof block !== "object" || block === null || !("text" in block)) {
    return "";
  }
  const { text } = block;
  return typeof text === "string" ? text : "";
}

/** 只把消息记下来的发送端：判发送次数，不判内容形状。 */
function counterOf(): {
  readonly sent: unknown[];
  readonly sink: { readonly followup: (message: UserMessage) => void };
} {
  const sent: unknown[] = [];
  return {
    sent,
    sink: {
      followup: (message: UserMessage): void => {
        sent.push(message);
      },
    },
  };
}

describe("createCheckQueue：积压与去重", () => {
  it("同一 kind + fingerprint 只留一条，后来的正文覆盖先前那一条", () => {
    const queue = createCheckQueue();
    queue.add("s-1", { kind: "gate", fingerprint: "g1", text: "- 旧" });
    queue.add("s-1", { kind: "gate", fingerprint: "g1", text: "- 新" });
    assert.equal(queue.size("s-1"), 1);
    const [entry] = queue.take("s-1");
    assert.equal(entry?.text, "- 新");
  });

  it("同一 kind 下 fingerprint 不同即两条（去重键含 fingerprint 这一位）", () => {
    const queue = createCheckQueue();
    queue.add("s-1", { kind: "gate", fingerprint: "a", text: "- 甲" });
    queue.add("s-1", { kind: "gate", fingerprint: "b", text: "- 乙" });
    assert.equal(queue.size("s-1"), 2);
    assert.deepEqual(
      queue.take("s-1").map((entry) => entry.fingerprint),
      ["a", "b"],
    );
  });

  it("kind 不同即两条，互不覆盖", () => {
    const queue = createCheckQueue();
    queue.add("s-1", { kind: "gate", fingerprint: "x", text: "- 门禁" });
    queue.add("s-1", { kind: "unfinished", fingerprint: "x", text: "- 清单" });
    assert.equal(queue.size("s-1"), 2);
  });

  it("take 取走即清空，第二次取回空表", () => {
    const queue = createCheckQueue();
    queue.add("s-1", { kind: "gate", fingerprint: "g1", text: "- 门禁" });
    assert.equal(queue.take("s-1").length, 1);
    assert.deepEqual(queue.take("s-1"), []);
    assert.equal(queue.size("s-1"), 0);
  });

  it("remove 只撤指定的那一条，同会话别的条目留着", () => {
    const queue = createCheckQueue();
    queue.add("s-1", { kind: "gate", fingerprint: "g1", text: "- 门禁" });
    queue.add("s-1", { kind: "unfinished", fingerprint: "u1", text: "- 清单" });
    queue.remove("s-1", "unfinished", "u1");
    const rest = queue.take("s-1");
    assert.deepEqual(
      rest.map((entry) => entry.fingerprint),
      ["g1"],
    );
  });

  it("撤一条从未入队的检查时不动同会话别的条目", () => {
    const queue = createCheckQueue();
    queue.add("s-1", { kind: "gate", fingerprint: "g1", text: "- 门禁" });
    queue.remove("s-1", "gate", "missing");
    assert.deepEqual(
      queue.take("s-1").map((entry) => entry.fingerprint),
      ["g1"],
    );
  });

  it("remove 撤空后该会话不再占表；撤不存在的一条是无操作", () => {
    const queue = createCheckQueue();
    queue.add("s-1", { kind: "gate", fingerprint: "g1", text: "- 门禁" });
    queue.remove("s-1", "gate", "g1");
    assert.equal(queue.size("s-1"), 0);
    queue.remove("s-1", "gate", "g1");
    queue.remove("s-9", "gate", "g1");
    assert.deepEqual(queue.take("s-1"), []);
  });

  it("超过容量上限时从最旧的一条开始丢", () => {
    const queue = createCheckQueue(2);
    queue.add("s-1", { kind: "gate", fingerprint: "a", text: "- 甲" });
    queue.add("s-1", { kind: "gate", fingerprint: "b", text: "- 乙" });
    queue.add("s-1", { kind: "gate", fingerprint: "c", text: "- 丙" });
    assert.deepEqual(
      queue.take("s-1").map((entry) => entry.fingerprint),
      ["b", "c"],
    );
  });

  it("会话之间互不串台", () => {
    const queue = createCheckQueue();
    queue.add("s-1", { kind: "gate", fingerprint: "g1", text: "- 甲" });
    queue.add("s-2", { kind: "gate", fingerprint: "g1", text: "- 乙" });
    assert.equal(queue.take("s-1")[0]?.text, "- 甲");
    assert.equal(queue.take("s-2")[0]?.text, "- 乙");
  });

  it("容量不是有限数时退回默认上限，非正容量夹到一条", () => {
    const wide = createCheckQueue(Number.NaN);
    for (let i = 0; i < CHECK_ENTRY_CAP + 1; i += 1) {
      wide.add("s-1", { kind: "gate", fingerprint: `g${String(i)}`, text: `- ${String(i)}` });
    }
    assert.equal(wide.size("s-1"), CHECK_ENTRY_CAP);

    const tight = createCheckQueue(0);
    tight.add("s-1", { kind: "gate", fingerprint: "a", text: "- 甲" });
    tight.add("s-1", { kind: "gate", fingerprint: "b", text: "- 乙" });
    assert.deepEqual(
      tight.take("s-1").map((entry) => entry.fingerprint),
      ["b"],
    );
  });
});

describe("renderChecksText：一条消息装下全部条目", () => {
  it("空表回 null（调用点据此跳过注入）", () => {
    assert.equal(renderChecksText([], MESSAGES), null);
  });

  it("抬头、逐条正文、尾部动作要求三段落都在，且条目按入队顺序", () => {
    const text = renderChecksText(
      [
        { kind: "gate", fingerprint: "g1", text: "- 门禁甲" },
        { kind: "unfinished", fingerprint: "u1", text: "- 清单乙" },
      ],
      MESSAGES,
    );
    if (text === null) {
      throw new Error("应当渲染出正文");
    }
    assert.equal(text.startsWith(MESSAGES.sectionHeader), true);
    assert.equal(text.includes(MESSAGES.sectionLead), true);
    assert.equal(text.endsWith(MESSAGES.sectionFooter), true);
    assert.equal(text.indexOf("- 门禁甲") < text.indexOf("- 清单乙"), true);
  });

  it("超上限时每条按剩余份额截断，没有条目被整条丢掉", () => {
    const messages = { ...MESSAGES, sectionHeader: "", sectionLead: "", sectionFooter: "" };
    const text = renderChecksText(
      [
        { kind: "gate", fingerprint: "a", text: "x".repeat(10) },
        { kind: "gate", fingerprint: "b", text: "y".repeat(10) },
        { kind: "gate", fingerprint: "c", text: "z".repeat(10) },
      ],
      messages,
      25,
    );
    if (text === null) {
      throw new Error("应当渲染出正文");
    }
    assert.equal(text.length, 25);
    for (const seed of ["x", "y", "z"]) {
      assert.equal(text.includes(seed), true, `${seed} 的条目不该整条消失`);
    }
    assert.equal(text.includes("…"), true);
  });

  it("预算连一个字符都分不出来时只留信封，且总长仍受上限约束", () => {
    const messages = { ...MESSAGES, sectionHeader: "H", sectionLead: "", sectionFooter: "F" };
    const text = renderChecksText([{ kind: "gate", fingerprint: "a", text: "x" }], messages, 2);
    assert.equal(text, "H\n");
  });
});

describe("checksMessageOf：官方消息形状", () => {
  it("source.kind 是本包声明的那一个，form 是 notice 并带一行摘要", () => {
    const message = checksMessageOf(
      [{ kind: "gate", fingerprint: "g1", text: "- 门禁" }],
      MESSAGES,
    );
    if (message === undefined) {
      throw new Error("应当产出消息");
    }
    assert.equal(message.source.kind, CHECK_SOURCE_KIND);
    assert.equal(message.source.form, "notice");
    assert.equal(message.source.summary, MESSAGES.noticeSummary);
  });

  it("空表回 undefined", () => {
    assert.equal(checksMessageOf([], MESSAGES), undefined);
  });

  it("正文就是 renderChecksText 的产物", () => {
    const entries = [{ kind: "unfinished" as const, fingerprint: "u1", text: "- 清单" }];
    const message = checksMessageOf(entries, MESSAGES);
    if (message === undefined) {
      throw new Error("应当产出消息");
    }
    assert.equal(textOfMessage(message), renderChecksText(entries, MESSAGES));
  });
});

describe("flushChecks：发送时机由调用点决定", () => {
  it("有积压时发一条并清空", () => {
    const queue = createCheckQueue();
    queue.add("s-1", { kind: "gate", fingerprint: "g1", text: "- 门禁" });
    const counter = counterOf();
    const flushed = flushChecks(queue, "s-1", counter.sink, MESSAGES);
    assert.equal(flushed, true);
    assert.equal(counter.sent.length, 1);
    assert.equal(queue.size("s-1"), 0);
  });

  it("没有积压时不发，回 false", () => {
    const queue = createCheckQueue();
    const counter = counterOf();
    const flushed = flushChecks(queue, "s-1", counter.sink, MESSAGES);
    assert.equal(flushed, false);
    assert.equal(counter.sent.length, 0);
  });

  it("发送端抛错时回 false，异常不穿到事件链上", () => {
    const queue = createCheckQueue();
    queue.add("s-1", { kind: "gate", fingerprint: "g1", text: "- 门禁" });
    const flushed = flushChecks(
      queue,
      "s-1",
      {
        followup: () => {
          throw new Error("followup boom");
        },
      },
      MESSAGES,
    );
    assert.equal(flushed, false);
  });
});

describe("容量常量", () => {
  it("默认容量是 12 条", () => {
    assert.equal(CHECK_ENTRY_CAP, 12);
    const queue = createCheckQueue();
    for (let i = 0; i < CHECK_ENTRY_CAP + 1; i += 1) {
      queue.add("s-1", { kind: "gate", fingerprint: `g${String(i)}`, text: `- ${String(i)}` });
    }
    assert.equal(queue.size("s-1"), CHECK_ENTRY_CAP);
  });
});
