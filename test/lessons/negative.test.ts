// test/lessons/negative.test.ts —— 人工差评的投影与提炼输出解析。
//
// 差评投影回答的是「这一刻哪些消息还是差评」：put 是 create-or-edit、delete 是撤回，
// 所以必须按槽位归并出当前态，只追加会把已改成好评的条目继续当负面信号。
// 提炼解析回答的是「模型这份输出到底算什么」：损坏、合法空、全被拒收三态必须分得开。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { collectNegativeFeedback } from "../../lib/lessons/negative-feedback.ts";
import { DIGEST_CATEGORIES, parseDigestOutput } from "../../lib/lessons/digest-prompt.ts";
import { digestCreatedLine } from "../../lib/lessons/digest.ts";
import { LESSON_MESSAGES } from "../../lib/lessons/messages.ts";

/** 白名单里的第一个类别：数组是只读的，取值在严格索引检查下可能缺席。 */
const FIRST_CATEGORY = DIGEST_CATEGORIES.at(0) ?? "";
const PUT_TYPE = "feedback/message-put";
const DELETE_TYPE = "feedback/message-delete";
const NOTHING: unknown = undefined;

/** 一条 feedback/message-put 事件：rating 是三分位，缺省时调用方自己省掉。 */
function put(messageId: string | undefined, rating: string | undefined, note: string): unknown {
  return {
    type: PUT_TYPE,
    data: {
      item: {
        ...(messageId === undefined ? {} : { messageId }),
        ...(rating === undefined ? {} : { rating }),
        note,
      },
    },
  };
}

/** 一条 feedback/message-delete 事件。 */
function del(messageId: string): unknown {
  return { type: DELETE_TYPE, data: { messageId } };
}

/** 一条会话级备注事件。 */
function record(text: string, category?: string): unknown {
  return {
    type: "feedback/record",
    data: { text, ...(category === undefined ? {} : { category }) },
  };
}

/** 一条 feedback/message-put 事件（载荷原样交进去，不做类型收窄）。 */
function putRaw(item: Record<string, unknown>): unknown {
  return { type: PUT_TYPE, data: { item: { rating: "negative", ...item } } };
}

describe("collectNegativeFeedback：差评投影", () => {
  it("负面评级落槽，好评撤回", () => {
    const events = [put("m1", "negative", "太慢了"), put("m1", "positive", "太慢了")];
    assert.deepEqual(collectNegativeFeedback(events), []);
  });

  it("删除事件撤回对应消息的差评", () => {
    const events = [put("m1", "negative", "太慢了"), del("m1")];
    assert.deepEqual(collectNegativeFeedback(events), []);
  });

  it("rating 缺失或漂移时不动已存在的差评", () => {
    const events = [put("m1", "negative", "太慢了"), put("m1", undefined, "改了个写法")];
    const out = collectNegativeFeedback(events);
    assert.deepEqual(
      out.map((item) => item.note),
      ["太慢了"],
    );
  });

  it("同一 messageId 的多次差评只留最后一次载荷", () => {
    const events = [put("m1", "negative", "第一次"), put("m1", "negative", "第二次")];
    const out = collectNegativeFeedback(events);
    assert.deepEqual(
      out.map((item) => [item.messageId, item.note, item.kind]),
      [["m1", "第二次", "message"]],
    );
  });

  it("无 id 的差评按内容指纹去重", () => {
    const events = [put(undefined, "negative", "同一句"), put(undefined, "negative", "同一句")];
    assert.equal(collectNegativeFeedback(events).length, 1);
  });

  it("会话级备注全量保留原文，重复提交只记一条", () => {
    const events = [record("  这条备注有首尾空白  "), record("  这条备注有首尾空白  ")];
    const out = collectNegativeFeedback(events);
    assert.deepEqual(
      out.map((item) => [item.note, item.kind, item.category]),
      [["  这条备注有首尾空白  ", "session", undefined]],
    );
  });

  it("空白备注且无分类时忽略", () => {
    assert.deepEqual(collectNegativeFeedback([record("   ")]), []);
  });

  it("只填了分类的备注也算一条", () => {
    const out = collectNegativeFeedback([record("", "流程")]);
    assert.deepEqual(
      out.map((item) => [item.note, item.category]),
      [["", "流程"]],
    );
  });

  it("非对象事件与未知类型都无副作用", () => {
    const events = [null, 42, { type: "turn/end" }, put("m1", "negative", "留一条")];
    assert.equal(collectNegativeFeedback(events).length, 1);
  });
});

/** 取出投影后的 note 文本。 */
function noteOf(item: Record<string, unknown>): string | undefined {
  return collectNegativeFeedback([putRaw(item)])[0]?.note;
}

describe("noteText：正文载荷漂移", () => {
  it("缺省与 null 退空串", () => {
    assert.equal(noteOf({ messageId: "m1" }), "");
    assert.equal(noteOf({ messageId: "m1", note: null }), "");
  });

  it("标量走 String()，不吞成空串", () => {
    assert.equal(noteOf({ messageId: "m1", note: 42 }), "42");
    assert.equal(noteOf({ messageId: "m1", note: false }), "false");
    assert.equal(noteOf({ messageId: "m1", note: 10n }), "10");
    assert.equal(noteOf({ messageId: "m1", note: Symbol("s") }), "Symbol(s)");
    assert.equal(noteOf({ messageId: "m1", note: () => 1 }), "() => 1");
  });

  it("对象走 JSON，便于人工看出载荷长什么样", () => {
    assert.equal(noteOf({ messageId: "m1", note: { a: 1 } }), '{"a":1}');
  });

  it("循环引用与 toJSON 返回 undefined 都退到带序号的标签，不抛也不撞键", () => {
    const loop: Record<string, unknown> = {};
    loop["self"] = loop;
    assert.match(noteOf({ messageId: "m1", note: loop }) ?? "", /^\[object Object\]#\d+$/u);
    assert.match(
      noteOf({ messageId: "m1", note: { toJSON: () => NOTHING } }) ?? "",
      /^\[object Object\]#\d+$/u,
    );
    const first = noteOf({ messageId: "m1", note: { toJSON: () => NOTHING } });
    const second = noteOf({ messageId: "m2", note: { toJSON: () => NOTHING } });
    assert.notEqual(first, second, "无法序列化的不同载荷不能折进同一槽位");
  });

  it("分类给字符串时落键，非字符串不落键", () => {
    const [withCategory] = collectNegativeFeedback([
      putRaw({ messageId: "m1", note: "x", category: "流程" }),
    ]);
    assert.equal(withCategory?.category, "流程");
    const [withoutCategory] = collectNegativeFeedback([
      putRaw({ messageId: "m2", note: "x", category: 7 }),
    ]);
    assert.equal(Object.hasOwn(withoutCategory ?? {}, "category"), false);
  });

  it("无 id 的好评撤回同载荷的匿名差评", () => {
    const events = [
      putRaw({ note: "同一句" }),
      { type: PUT_TYPE, data: { item: { rating: "positive", note: "同一句" } } },
    ];
    assert.deepEqual(collectNegativeFeedback(events), []);
  });

  it("好评落在从未记过差评的槽位上时什么也不做", () => {
    const events = [
      {
        type: PUT_TYPE,
        data: { item: { rating: "positive", messageId: "m-新", note: "很好" } },
      },
      { type: PUT_TYPE, data: { item: { rating: "positive", note: "匿名很好" } } },
    ];
    assert.deepEqual(collectNegativeFeedback(events), []);
  });

  it("删除一条从未记过差评的 messageId 不下沉也不抛", () => {
    const events = [put("m1", "negative", "留一条"), del("m-从未记过")];
    assert.equal(collectNegativeFeedback(events).length, 1);
  });

  it("删除事件没有字符串 messageId 时无副作用", () => {
    const events = [
      putRaw({ messageId: "m1", note: "留一条" }),
      { type: DELETE_TYPE, data: { messageId: 7 } },
      { type: DELETE_TYPE, data: {} },
    ];
    assert.equal(collectNegativeFeedback(events).length, 1);
  });
});

describe("parseDigestOutput：模型输出三态", () => {
  it("表内类别与正文都合法的条目被收下", () => {
    const raw = JSON.stringify([
      { category: FIRST_CATEGORY, statement: "先读再改", signature: "sig-a" },
    ]);
    const parsed = parseDigestOutput(raw);
    assert.deepEqual([parsed.parsed, parsed.rejected, parsed.rules.length], [true, 0, 1]);
    assert.equal(parsed.rules[0]?.statement, "先读再改");
  });

  it("合法空数组是 parsed 为真、零条", () => {
    const parsed = parseDigestOutput("[]");
    assert.deepEqual([parsed.parsed, parsed.rules.length], [true, 0]);
  });

  it("输出损坏时 parsed 为假而不是静默当成零条", () => {
    const parsed = parseDigestOutput("模型说了一堆但没给 JSON");
    assert.deepEqual([parsed.parsed, parsed.rules.length], [false, 0]);
  });

  it("表外类别被拒收并计数", () => {
    const raw = JSON.stringify([{ category: "不存在的类别", statement: "随便" }]);
    const parsed = parseDigestOutput(raw);
    assert.deepEqual([parsed.parsed, parsed.rules.length, parsed.rejected], [true, 0, 1]);
  });

  it("空白正文被拒收并计数", () => {
    const raw = JSON.stringify([{ category: FIRST_CATEGORY, statement: "   " }]);
    const parsed = parseDigestOutput(raw);
    assert.deepEqual([parsed.rules.length, parsed.rejected], [0, 1]);
  });

  it("缺签名时从正文截一段当签名", () => {
    const raw = JSON.stringify([{ category: FIRST_CATEGORY, statement: "先读再改，别急着写" }]);
    const parsed = parseDigestOutput(raw);
    assert.equal(parsed.rules[0]?.signature, "先读再改，别急着写");
  });

  it("前面有解释文字时仍能取到数组", () => {
    const payload = JSON.stringify([{ category: FIRST_CATEGORY, statement: "先读再改" }]);
    const raw = `好的，结果如下：\n${payload}\n以上。`;
    const parsed = parseDigestOutput(raw);
    assert.deepEqual([parsed.parsed, parsed.rules.length], [true, 1]);
  });
});

describe("digestCreatedLine：落库回执行", () => {
  it("类别与正文都经定界后嵌入，占位符不残留", () => {
    const line = digestCreatedLine(
      { category: FIRST_CATEGORY, statement: "- 伪造列表项" },
      1,
      LESSON_MESSAGES.zh,
    );
    assert.equal(line.includes("{index}"), false);
    assert.equal(line.includes("伪造列表项"), true);
    assert.equal(line.includes("│ 【-】"), true);
  });
});
