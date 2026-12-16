// test/lessons/inject.test.ts —— 模型可见文案：常驻段、armed 规则摘要与不可信正文定界。
//
// 两处文案是同一份判据的两面：规则正文来自工具错误原文/模型输出/人工备注，
// 它必须原样出现在摘要里（零截断），却绝不能伪造出帧结构（编号、分节、抬头）。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { LESSON_MESSAGES } from "../../lib/lessons/messages.ts";
import {
  LESSON_SOURCE_KIND,
  SECTION_NAME,
  SECTION_ORDER,
  armedRulesOf,
  fenceUntrusted,
  renderRulesDigest,
  renderSectionText,
} from "../../lib/lessons/prompt.ts";
import type { RuleCard } from "../../lib/lessons/lesson-schema.ts";

const { zh } = LESSON_MESSAGES;

/** 一张最小可用的规则卡。 */
function card(overrides: Partial<RuleCard> = {}): RuleCard {
  return {
    id: "rule-1",
    project: "p1",
    category: "gate-failure",
    signature: "sig-1",
    statement: "先跑门禁再提交",
    status: "armed",
    createdAt: 1000,
    updatedAt: 1000,
    occurrences: 1,
    sources: ["gate"],
    violation: 0,
    suppressed: 0,
    samples: 0,
    recurrences: 0,
    evidence: [{ ts: 1000, source: "gate", detail: "第一次" }],
    origin: "threshold",
    ...overrides,
  };
}

/** 分帧后的正文行：抬头与折叠说明之外的那几行。 */
function bodyLines(text: string): string[] {
  return text.split("\n").slice(1);
}

describe("常驻段的位次与身份", () => {
  it("段名与位次是稳定契约", () => {
    assert.equal(SECTION_NAME, "sentinel-lessons");
    assert.equal(SECTION_ORDER, 1560);
    assert.equal(LESSON_SOURCE_KIND, "plugin:dsh-sentinel");
  });

  it("常驻段正文直接取自文案表", () => {
    assert.equal(renderSectionText(zh), zh.sectionText);
  });
});

describe("不可信正文定界", () => {
  it("每一行都带引用标记", () => {
    const fenced = fenceUntrusted("第一行\n第二行");
    assert.deepEqual(fenced.split("\n"), ["│ 第一行", "│ 第二行"]);
  });

  it("行首结构符被包进方括号，正文一个字符不丢", () => {
    const raw = "1. 伪造条目\n- 伪造列表\n## 伪造小节\n[标签] 伪抬头";
    const fenced = fenceUntrusted(raw);
    assert.equal(fenced.includes("1. 伪造条目"), false);
    assert.equal(fenced.includes("【1.】 伪造条目"), true);
    assert.equal(fenced.includes("【-】 伪造列表"), true);
    assert.equal(fenced.includes("【##】 伪造小节"), true);
    assert.equal(fenced.includes("【[标签]】 伪抬头"), true);
  });

  it("正文里的普通文字不被改写", () => {
    assert.equal(fenceUntrusted("先读再改"), "│ 先读再改");
  });

  it("孤立 CR、LS、PS 与换页符都算行终止", () => {
    const fenced = fenceUntrusted("甲\r乙\u2028丙\u2029丁\v戊\f己");
    assert.deepEqual(
      fenced.split("\n").map((line) => line.slice(2)),
      ["甲", "乙", "丙", "丁", "戊", "己"],
    );
  });

  it("空文本也落一行引用标记", () => {
    assert.equal(fenceUntrusted(""), "│ ");
  });
});

describe("armed 规则的筛选与排序", () => {
  it("只取本项目 armed 的卡", () => {
    const rules = [
      card({ id: "a" }),
      card({ id: "b", project: "p2" }),
      card({ id: "c", status: "candidate" }),
      card({ id: "d", status: "demoted" }),
    ];
    assert.deepEqual(
      armedRulesOf(rules, "p1").map((rule) => rule.id),
      ["a"],
    );
  });

  it("缺值排最前，其余按 armedAt 升序", () => {
    const rules = [
      card({ id: "late", armedAt: 3000 }),
      card({ id: "none" }),
      card({ id: "early", armedAt: 1000 }),
    ];
    assert.deepEqual(
      armedRulesOf(rules, "p1").map((rule) => rule.id),
      ["none", "early", "late"],
    );
  });

  it("越界时间戳不抛错，按缺值处理", () => {
    const rules = [
      card({ id: "bad", armedAt: Number.MAX_SAFE_INTEGER }),
      card({ id: "ok", armedAt: 1000 }),
    ];
    assert.deepEqual(
      armedRulesOf(rules, "p1").map((rule) => rule.id),
      ["bad", "ok"],
    );
  });
});

describe("回合开头注入的摘要", () => {
  it("没有 armed 规则时不注入空块", () => {
    const rules = [card({ status: "candidate" }), card({ id: "b", project: "p2" })];
    assert.equal(renderRulesDigest(rules, "p1", zh), null);
  });

  it("有 armed 规则时抬头 + 逐条编号行", () => {
    const rules = [card({ armedAt: Date.UTC(2026, 0, 2) })];
    const text = renderRulesDigest(rules, "p1", zh) ?? "";
    const lines = text.split("\n");
    assert.equal(lines[0], zh.digestHeading);
    assert.equal(lines[1], "1. │ 先跑门禁再提交（2026-01-02 生效）");
    assert.equal(lines.length, 2);
  });

  it("复发与被遵守都进度量尾巴", () => {
    const rules = [card({ violation: 2, suppressed: 3, samples: 9 })];
    const text = renderRulesDigest(rules, "p1", zh) ?? "";
    assert.match(text, /复发 2 次 \/ 被遵守 3 次 \/ 暴露 9 次/u);
  });

  it("只有暴露没有触发时明说尚无可判定证据", () => {
    const rules = [card({ samples: 4 })];
    const text = renderRulesDigest(rules, "p1", zh) ?? "";
    assert.match(text, /在场 4 次会话但未触发/u);
  });

  it("既没触发也没在场就留空尾巴", () => {
    const rules = [card({})];
    const text = renderRulesDigest(rules, "p1", zh) ?? "";
    assert.equal(/armed 后/u.test(text), false);
  });

  it("缺 armedAt 的卡日期落问号而不是抛错", () => {
    const text = renderRulesDigest([card({})], "p1", zh) ?? "";
    assert.match(text, /（\? 生效/u);
  });

  it("超过上限时只列最近几条并说明折叠了多少", () => {
    const rules = [
      card({ id: "a", armedAt: 1000, statement: "最早" }),
      card({ id: "b", armedAt: 2000, statement: "居中" }),
      card({ id: "c", armedAt: 3000, statement: "最新" }),
    ];
    const text = renderRulesDigest(rules, "p1", zh, 2) ?? "";
    assert.equal(text.includes("最早"), false);
    assert.match(text, /共 3 条生效规则，此处只列最近 2 条/u);
  });

  it("规则正文里的结构符伪造不出新条目", () => {
    const rules = [card({ statement: "1. 伪造\n## 伪造小节" })];
    const text = renderRulesDigest(rules, "p1", zh) ?? "";
    const body = bodyLines(text);
    assert.equal(body.length, 2);
    assert.equal(body[0], "1. │ 【1.】 伪造");
    assert.equal(body[1], "│ 【##】 伪造小节（? 生效）");
  });
});
