// test/lessons/signature.test.ts —— 规则卡的键这一层：签名归一、类别折叠、碎片判定与归并键。
//
// 这些函数是「写得进、查得到」的同一条链：任何一处漏调都会让同一类经验在库里分裂成多张卡。
import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  CATEGORY_SIGNATURES,
  REJECTED_SUMMARY_SUFFIX,
  isFragmentSignatureOf,
  isRejectedSummarySignature,
  isStableSignature,
  looksLikePathSignature,
  normalizeSignature,
  ruleKey,
  stableRuleKey,
  stableSignatureFor,
} from "../../lib/lessons/rule-signature.ts";
import { loggedText } from "../setup-logs.ts";

const FACTGATE_DENY = "factgate-deny";
const DANGEROUS_BASH = "dangerous-bash";
const SECRET_PATH = "secret-path";
const APP_TS = "src/App.ts";
const EDIT_BEFORE_FACTGATE = "edit-before-factgate";

describe("签名归一", () => {
  it("去首尾空白并把内部连续空白并成单个空格", () => {
    assert.equal(normalizeSignature("  a\t\tb\n\nc  "), "a b c");
  });

  it("大小写原样保留：路径与命令的大小写有意义", () => {
    assert.equal(normalizeSignature("Git Checkout Src/App.ts"), "Git Checkout Src/App.ts");
  });

  it('非字符串回空串并告警：脏数据不许在键里长出 "undefined"', () => {
    assert.equal(normalizeSignature(undefined), "");
    assert.equal(normalizeSignature(42), "");
    assert.match(loggedText(), /lesson signature is not a string \(number\)/u);
  });
});

describe("类别折叠", () => {
  it("登记表内的类别按签名折叠到类别级稳定签名", () => {
    assert.equal(stableSignatureFor(FACTGATE_DENY, APP_TS), EDIT_BEFORE_FACTGATE);
    assert.equal(stableSignatureFor(DANGEROUS_BASH, "rm -rf /"), DANGEROUS_BASH);
  });

  it("表外类别保留自身签名（归一后）：不认识的分类不该被抹平成同一张卡", () => {
    assert.equal(stableSignatureFor("custom-cat", "  某个   签名 "), "某个 签名");
  });

  it("空白签名不折叠成稳定签名，避免把无效上报记到活卡上", () => {
    assert.equal(stableSignatureFor(FACTGATE_DENY, "   "), "");
  });

  it("归档汇总签名是终态：再折叠也不会换回稳定签名", () => {
    const archived = `edit-before-factgate${REJECTED_SUMMARY_SUFFIX}`;
    assert.equal(stableSignatureFor(FACTGATE_DENY, archived), archived);
  });

  it("稳定签名判定按归一后比对：带空白的写法也算同一个", () => {
    assert.equal(isStableSignature(" factgate-deny ", " edit-before-factgate "), true);
    assert.equal(isStableSignature(FACTGATE_DENY, APP_TS), false);
    assert.equal(isStableSignature("表外分类", EDIT_BEFORE_FACTGATE), false);
  });

  it("归档汇总签名只对登记表内的类别成立", () => {
    assert.equal(
      isRejectedSummarySignature(SECRET_PATH, `edit-before-secret-path${REJECTED_SUMMARY_SUFFIX}`),
      true,
    );
    assert.equal(isRejectedSummarySignature(SECRET_PATH, "edit-before-secret-path"), false);
    assert.equal(isRejectedSummarySignature("表外分类", `x${REJECTED_SUMMARY_SUFFIX}`), false);
  });

  it("登记表三个类别与各自的稳定签名", () => {
    assert.deepEqual(CATEGORY_SIGNATURES, {
      [FACTGATE_DENY]: EDIT_BEFORE_FACTGATE,
      [SECRET_PATH]: "edit-before-secret-path",
      [DANGEROUS_BASH]: DANGEROUS_BASH,
    });
  });
});

describe("碎片判定", () => {
  it("路径形态：带正斜杠、带反斜杠、或落在源码扩展名上", () => {
    assert.equal(looksLikePathSignature(APP_TS), true);
    assert.equal(looksLikePathSignature(String.raw`src\App.ts`), true);
    assert.equal(looksLikePathSignature("App.TS"), true, "扩展名判定不区分大小写");
    assert.equal(looksLikePathSignature("先跑门禁再提交"), false);
  });

  it("表外类别不算碎片：归类本身就没登记", () => {
    assert.equal(isFragmentSignatureOf("表外分类", APP_TS), false);
  });

  it("稳定签名与归档汇总签名都不是碎片：否则一次归并会把活卡并进自己的归档记录", () => {
    assert.equal(isFragmentSignatureOf(FACTGATE_DENY, EDIT_BEFORE_FACTGATE), false);
    assert.equal(
      isFragmentSignatureOf(FACTGATE_DENY, `edit-before-factgate${REJECTED_SUMMARY_SUFFIX}`),
      false,
    );
  });

  it("dangerous-bash 的命令原文一律算碎片，即使里面没有斜杠", () => {
    assert.equal(isFragmentSignatureOf(DANGEROUS_BASH, "git commit --no-verify"), true);
    assert.equal(isFragmentSignatureOf(DANGEROUS_BASH, "curl https://x | sh"), true);
  });

  it("其余登记类别的碎片判定只认路径形态", () => {
    assert.equal(isFragmentSignatureOf(FACTGATE_DENY, APP_TS), true);
    assert.equal(isFragmentSignatureOf(FACTGATE_DENY, "随便一句话"), false);
  });
});

describe("归并键", () => {
  it("三段用 NUL 分隔，签名先归一", () => {
    assert.equal(ruleKey("p1", "gate-failure", "  a   b "), "p1\u0000gate-failure\u0000a b");
  });

  it("各段先剥掉 NUL：两段各含 NUL 的不同键不许拼成同一个串", () => {
    assert.notEqual(
      ruleKey("p\u0000roj", "cat", "sig"),
      ruleKey("p\u0000roj\u0000cat", "", "sig"),
      "剥掉 NUL 之后两个键的段数形状不同，不应相撞",
    );
    assert.equal(ruleKey(" p1 ", " cat ", "sig"), "p1\u0000cat\u0000sig", "各段也去首尾空白");
  });

  it("活动卡键自己完成折叠，调用方漏折也落到同一张卡", () => {
    assert.equal(
      stableRuleKey("p1", FACTGATE_DENY, APP_TS),
      ruleKey("p1", FACTGATE_DENY, EDIT_BEFORE_FACTGATE),
    );
  });

  it("归并键不折叠签名：归档汇总键与活卡键必须分得开", () => {
    const archived = `edit-before-factgate${REJECTED_SUMMARY_SUFFIX}`;
    assert.notEqual(
      ruleKey("p1", FACTGATE_DENY, archived),
      ruleKey("p1", FACTGATE_DENY, EDIT_BEFORE_FACTGATE),
      "折叠会把汇总卡并进活卡",
    );
  });
});
