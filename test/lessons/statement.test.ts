// test/lessons/statement.test.ts —— 新卡正文的起草：判序、分类模板与两条必须抢先的模板。
//
// 期望值直接写死成品句子（占位符替换后），不从模板常量拼回去：模板被改坏时用例才会红。
import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { LESSON_MESSAGES } from "../../lib/lessons/messages.ts";
import { REJECTED_SUMMARY_SUFFIX } from "../../lib/lessons/rule-signature.ts";
import {
  CATEGORY_STATEMENTS,
  draftStatement,
  statementForEntry,
} from "../../lib/lessons/statement-draft.ts";
import type { StatementEntry } from "../../lib/lessons/statement-draft.ts";

const { zh } = LESSON_MESSAGES;

const FACTGATE_DENY = "factgate-deny";
const MAX_TOKENS = "max-tokens";
const DANGEROUS_BASH = "dangerous-bash";
const SECRET_PATH = "secret-path";
const SIGNATURE_SLOT = "{signature}";

describe("draftStatement", () => {
  it("归档汇总签名抢先：说的是「由生效规则承载」，不许落到分类模板", () => {
    const archived = `edit-before-factgate${REJECTED_SUMMARY_SUFFIX}`;
    const statement = draftStatement(FACTGATE_DENY, archived, zh);
    assert.equal(statement, zh.statementRejectedSummary.replaceAll(SIGNATURE_SLOT, archived));
    assert.equal(statement.includes("先成功 read"), false, "没有写成一条具体规则");
  });

  it("空签名抢先：先让人看出缺了什么，不套一条填不出内容的模板", () => {
    assert.equal(draftStatement(FACTGATE_DENY, "   ", zh), zh.statementMissingSignature);
    assert.equal(draftStatement(MAX_TOKENS, "", zh), zh.statementMissingSignature);
  });

  it("未登记的策略回到通用模板，不把原始签名当正文落库", () => {
    // type-escape: 未来策略名还没进联合，这里故意越界验证回退分支。
    const future = { kind: "future-kind" } as unknown as StatementEntry;
    assert.equal(
      statementForEntry(FACTGATE_DENY, "某个具体签名", zh, future),
      zh.statementGeneric.replaceAll(SIGNATURE_SLOT, "某个具体签名"),
    );
  });

  it("表外分类走通用模板，签名原样进正文", () => {
    assert.equal(
      draftStatement("不认识-分类", "某个具体签名", zh),
      zh.statementGeneric.replaceAll(SIGNATURE_SLOT, "某个具体签名"),
    );
  });

  it("固定条款的分类不看签名", () => {
    for (const [category, template] of [
      ["gate-failure", zh.statementGateFailure],
      ["transient-failure", zh.statementTransientFailure],
      [MAX_TOKENS, zh.statementMaxTokens],
      ["unfinished-turn", zh.statementUnfinishedTurn],
    ] as const) {
      assert.equal(
        draftStatement(category, "任意签名", zh),
        template.replaceAll(SIGNATURE_SLOT, "任意签名"),
      );
    }
  });

  it("markdown 折叠到稳定签名时选 stable 模板，否则选 drafted 模板", () => {
    assert.equal(
      draftStatement(FACTGATE_DENY, "edit-before-factgate", zh),
      zh.statementFactgateStable,
    );
    assert.equal(
      draftStatement(FACTGATE_DENY, "src/App.ts", zh),
      zh.statementFactgatePath.replaceAll(SIGNATURE_SLOT, "src/App.ts"),
    );
    assert.equal(
      draftStatement(DANGEROUS_BASH, DANGEROUS_BASH, zh),
      zh.statementDangerousBashStable,
    );
    assert.equal(
      draftStatement(DANGEROUS_BASH, "rm -rf /", zh),
      zh.statementDangerousBash.replaceAll(SIGNATURE_SLOT, "rm -rf /"),
    );
    assert.equal(
      draftStatement(SECRET_PATH, "edit-before-secret-path", zh),
      zh.statementSecretPathStable,
    );
    assert.equal(
      draftStatement(SECRET_PATH, ".env", zh),
      zh.statementSecretPathTarget.replaceAll(SIGNATURE_SLOT, ".env"),
    );
  });

  it("分类名按 trim 后查表：带空白的外部写入仍命中模板", () => {
    assert.equal(
      draftStatement("  max-tokens  ", "任意签名", zh),
      zh.statementMaxTokens.replaceAll(SIGNATURE_SLOT, "任意签名"),
    );
  });

  it("透传分类：正文就是签名本身（模型产出的文本，不再包一层）", () => {
    assert.equal(draftStatement("feedback-digest", "把反馈归类后再看", zh), "把反馈归类后再看");
  });

  it("分类表覆盖八类，且每类的 kind 与模板键都在 messages 里存在", () => {
    assert.deepEqual(Object.keys(CATEGORY_STATEMENTS).toSorted(), [
      DANGEROUS_BASH,
      FACTGATE_DENY,
      "feedback-digest",
      "gate-failure",
      MAX_TOKENS,
      SECRET_PATH,
      "transient-failure",
      "unfinished-turn",
    ]);
    for (const entry of Object.values(CATEGORY_STATEMENTS)) {
      if (entry.kind !== "passthrough") {
        const keys = entry.kind === "fixed" ? [entry.template] : [entry.stable, entry.drafted];
        for (const key of keys) {
          assert.equal(typeof zh[key], "string", `messages 缺模板键：${key}`);
        }
      }
    }
  });
});
