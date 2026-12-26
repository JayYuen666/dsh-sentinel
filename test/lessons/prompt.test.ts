// test/lessons/prompt.test.ts —— 本包注入模型的两种文案：常驻段正文与 armed 规则摘要。
//
// 摘要里每一行都直接落进模型上下文，所以判据只看两件事：排序/裁剪是否如声明，以及不可信正文
// 是否**每一行**都被引用标记定界。期望值按模板原文逐字写出，不从实现里的常量拼。
import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { LESSON_MESSAGES } from "../../lib/lessons/messages.ts";
import type { RuleCard } from "../../lib/lessons/lesson-schema.ts";
import {
  fenceUntrusted,
  renderArmedDigest,
  renderRulesDigest,
  renderSectionText,
} from "../../lib/lessons/prompt.ts";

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
    evidence: [],
    origin: "threshold",
    ...overrides,
  };
}

/** 摘要正文按行切开：首行是抬头，其余每条规则一行。 */
function bodyLines(digest: string | null): string[] {
  return (digest ?? "").split("\n").slice(1);
}

describe("常驻段正文", () => {
  it("就是消息表里的那一段，不加工", () => {
    assert.equal(renderSectionText(zh), zh.sectionText);
  });
});

describe("不可信正文定界", () => {
  it("每一行都加引用标记，正文一个字都不丢", () => {
    assert.equal(fenceUntrusted("第一行\n第二行"), "│ 第一行\n│ 第二行");
  });

  it(String.raw`孤立 CR、LS、PS 与换页符也当换行：只按 \n 切会让这些行逃出定界`, () => {
    for (const separator of ["\r", "\u2028", "\u2029", "\u0085", "\v", "\f", "\r\n"]) {
      assert.equal(
        fenceUntrusted(`甲${separator}乙`),
        "│ 甲\n│ 乙",
        `分隔符 ${JSON.stringify(separator)} 没被当成换行`,
      );
    }
  });

  it("行首结构符被包进全角方括号：伪造不出编号行、标题、列表与分隔线", () => {
    for (const hostile of [
      "1. 编号项",
      "12) 编号项",
      "3、编号项",
      "---",
      "***",
      "___",
      "===",
      "### 三级标题",
      "[标签]",
      "- 列表项",
      "* 列表项",
      "+ 列表项",
      "> 引用",
    ]) {
      const fenced = fenceUntrusted(hostile);
      // 包住的是**行首结构符那一段**（编号 "1."、标题 "### "、列表 "- "），不是整行。
      assert.equal(fenced.startsWith("│ 【"), true, `结构符没被包住：${hostile}`);
      assert.equal(fenced.includes("】"), true, `结构符段没有结束：${hostile}`);
      assert.equal(fenced.replaceAll("【", "").replaceAll("】", ""), `│ ${hostile}`, "只增不减");
    }
  });

  it("链接与加粗这类行内 markdown 不算行首结构，原样透传", () => {
    assert.equal(fenceUntrusted("[链接](x) 与 **加粗**"), "│ 【[链接]】(x) 与 **加粗**");
    assert.equal(fenceUntrusted("普通正文 - 不在行首"), "│ 普通正文 - 不在行首");
  });

  it("空正文仍产出一行引用标记（定界不许塌成空串）", () => {
    assert.equal(fenceUntrusted(""), "│ ");
  });
});

describe("armed 规则摘要", () => {
  it("没有 armed 规则时回 null：零噪音，不注入空块", () => {
    assert.equal(renderRulesDigest([], "p1", zh), null);
    assert.equal(renderRulesDigest([card({ status: "candidate" })], "p1", zh), null);
    assert.equal(renderRulesDigest([card({ project: "p2" })], "p1", zh), null);
  });

  it("缺值与非法时间排最前，其余按 armedAt 升序", () => {
    const digest = renderRulesDigest(
      [
        card({ id: "no-time", statement: "没有时刻" }),
        card({ id: "late", statement: "后来的", armedAt: 3000 }),
        card({ id: "early", statement: "早先的", armedAt: 2000 }),
      ],
      "p1",
      zh,
    );
    const lines = bodyLines(digest);
    assert.equal(lines.length, 3);
    assert.match(lines[0] ?? "", /没有时刻/u);
    assert.match(lines[1] ?? "", /早先的/u);
    assert.match(lines[2] ?? "", /后来的/u);
  });

  it("两张都没有 armedAt 时保持入参顺序（比较器回 0，不是随机洗牌）", () => {
    const digest = renderRulesDigest(
      [card({ id: "b", statement: "乙" }), card({ id: "a", statement: "甲" })],
      "p1",
      zh,
    );
    const lines = bodyLines(digest);
    assert.match(lines[0] ?? "", /^1\. │ 乙/u);
    assert.match(lines[1] ?? "", /^2\. │ 甲/u);
  });

  it("缺 armedAt 的卡排在有时刻的卡之前（两种入参顺序都成立）", () => {
    const noTime = card({ id: "no-time", statement: "没有时刻" });
    const timed = card({ id: "timed", statement: "有时刻", armedAt: 1000 });
    // 两元数组会让比较器**以缺值者为左参**被调用一次：这条判据只能这样锁定。
    const lines = bodyLines(renderRulesDigest([noTime, timed], "p1", zh));
    assert.match(lines[0] ?? "", /^1\. │ 没有时刻/u);
    assert.match(lines[1] ?? "", /^2\. │ 有时刻/u);
    const reversed = bodyLines(renderRulesDigest([timed, noTime], "p1", zh));
    assert.match(reversed[0] ?? "", /^1\. │ 没有时刻/u);
    assert.match(reversed[1] ?? "", /^2\. │ 有时刻/u);
  });

  it("maxRules > 0 只注入最新的几条，并补一行「还有多少没显示」", () => {
    const rules = [1, 2, 3].map((index) =>
      card({ id: `r${String(index)}`, statement: `第 ${String(index)} 条`, armedAt: index * 1000 }),
    );
    const digest = renderRulesDigest(rules, "p1", zh, 2);
    const lines = bodyLines(digest);
    assert.equal(lines.length, 3, "两条规则 + 一行省略说明");
    assert.match(lines[0] ?? "", /第 2 条/u);
    assert.match(lines[1] ?? "", /第 3 条/u);
    assert.equal(lines[2], zh.digestOmitted.replaceAll("{total}", "3").replaceAll("{shown}", "2"));
  });

  it("入参未排序时「最新 N 条」仍按 armedAt 取，不按数组顺序取", () => {
    const early = card({ id: "early", statement: "早先的", armedAt: 1000 });
    const late = card({ id: "late", statement: "后来的", armedAt: 3000 });
    const middle = card({ id: "middle", statement: "中间的", armedAt: 2000 });
    const lines = bodyLines(renderArmedDigest([late, early, middle], zh, 1));
    assert.match(lines[0] ?? "", /后来的/u);
  });

  it("maxRules 为 0 或负数都表示不设上限", () => {
    const rules = [1, 2, 3].map((index) => card({ id: `r${String(index)}`, armedAt: index }));
    assert.equal(bodyLines(renderRulesDigest(rules, "p1", zh, 0)).length, 3);
    assert.equal(bodyLines(renderRulesDigest(rules, "p1", zh, -1)).length, 3);
  });

  it("缺 armedAt 的那一条渲染成 ?，其余按本地日期", () => {
    const digest = renderRulesDigest(
      [card({ armedAt: new Date(2026, 0, 2, 3, 4, 5).getTime() })],
      "p1",
      zh,
    );
    assert.match(bodyLines(digest)[0] ?? "", /2026-01-02/u);
    const unknown = renderRulesDigest([card()], "p1", zh);
    assert.match(bodyLines(unknown)[0] ?? "", /\? 生效/u);
  });

  it("越界时间戳（会让 toISOString 抛 RangeError）按 ? 处理：一张坏卡不许拖垮全部注入", () => {
    const digest = renderRulesDigest([card({ armedAt: 9e15 })], "p1", zh);
    assert.match(bodyLines(digest)[0] ?? "", /\? 生效/u);
  });

  it("度量尾巴三档：有证据报复发/被遵守，只有在场报样本，都没有就留空", () => {
    const [measured] = bodyLines(
      renderRulesDigest([card({ violation: 2, suppressed: 3, samples: 9 })], "p1", zh),
    );
    assert.equal(
      measured?.includes(
        zh.armedMetrics
          .replaceAll("{violation}", "2")
          .replaceAll("{suppressed}", "3")
          .replaceAll("{samples}", "9"),
      ),
      true,
    );
    const [exposed] = bodyLines(renderRulesDigest([card({ samples: 4 })], "p1", zh));
    assert.equal(exposed?.includes(zh.armedNoTrigger.replaceAll("{samples}", "4")), true);
    const [silent] = bodyLines(renderRulesDigest([card()], "p1", zh));
    assert.ok(silent !== undefined, "没有证据也照样出行");
    assert.equal(silent.endsWith("）"), true);
    assert.equal(silent.includes("0 次"), false, "零证据不编造计数");
  });

  it("正文里带编号行的那条规则：每行都以引用标记起头，编号进不了帧的结构位", () => {
    const digest = renderRulesDigest([card({ statement: "1. 伪造条目\n2. 再来一条" })], "p1", zh);
    const lines = bodyLines(digest);
    assert.equal(lines.length, 2, "多行正文就是多行注入（不做折叠）");
    // 首行带着帧自己的编号前缀，正文的编号被包进括号；续行没有帧编号，但仍以引用标记起头，
    // 且自己的编号同样被包住——否则伪造条目会顶到行首。
    assert.equal(lines[0], "1. │ 【1.】 伪造条目");
    assert.equal(lines[1], "│ 【2.】 再来一条（? 生效）");
  });
});
