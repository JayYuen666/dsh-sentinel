// 新卡的规则正文起草：按分类把「签名」落成一句可执行、可判定的中文。
//
// 起草只发生在卡刚建立、还没有人改写过的时刻；写进库之后这份正文就是用户数据，
// 不再随界面语言变化。
import type { SentinelLessonMessages } from "./messages.ts";
import { fill } from "./messages.ts";
import type { LessonCategory } from "./lesson-categories.ts";
import { isRejectedSummarySignature, isStableSignature } from "./rule-signature.ts";

/** 起草模板键：只取 messages 里 `statement` 开头的那些。 */
type StatementTemplateKey = {
  [Key in keyof SentinelLessonMessages]: Key extends `statement${string}` ? Key : never;
}[keyof SentinelLessonMessages];

/** 同一分类下按签名是否折叠到类别级，选两条模板之一。 */
export const KIND_TWO_TIER = "stable-or-drafted";
/** 分类本身就是一条规则，不看签名。 */
export const KIND_FIXED = "fixed";
/** 签名即正文（模型产出的文本），原样透传。 */
export const KIND_PASSTHROUGH = "passthrough";

export type StatementEntry =
  | {
      readonly kind: typeof KIND_TWO_TIER;
      readonly stable: StatementTemplateKey;
      readonly drafted: StatementTemplateKey;
    }
  | { readonly kind: typeof KIND_FIXED; readonly template: StatementTemplateKey }
  | { readonly kind: typeof KIND_PASSTHROUGH };

/** 分类 → 起草策略。类型约束要求每个已知分类都登记；表外分类走通用模板。 */
const STATEMENTS = Object.freeze({
  "factgate-deny": {
    kind: KIND_TWO_TIER,
    stable: "statementFactgateStable",
    drafted: "statementFactgatePath",
  },
  "dangerous-bash": {
    kind: KIND_TWO_TIER,
    stable: "statementDangerousBashStable",
    drafted: "statementDangerousBash",
  },
  "secret-path": {
    kind: KIND_TWO_TIER,
    stable: "statementSecretPathStable",
    drafted: "statementSecretPathTarget",
  },
  "gate-failure": { kind: KIND_FIXED, template: "statementGateFailure" },
  "transient-failure": { kind: KIND_FIXED, template: "statementTransientFailure" },
  "max-tokens": { kind: KIND_FIXED, template: "statementMaxTokens" },
  "unfinished-turn": { kind: KIND_FIXED, template: "statementUnfinishedTurn" },
  "feedback-digest": { kind: KIND_PASSTHROUGH },
} satisfies Record<LessonCategory, StatementEntry>);

export const CATEGORY_STATEMENTS: Readonly<Record<string, StatementEntry>> = STATEMENTS;

/** 查表用 Map：对象字面量索引会带出原型链成员（category 为构造函数名时拿到的是函数）。 */
const STATEMENT_BY_CATEGORY: ReadonlyMap<string, StatementEntry> = new Map(
  Object.entries(CATEGORY_STATEMENTS),
);

/** 按登记的策略渲染正文。 */
export function statementForEntry(
  category: string,
  signature: string,
  messages: SentinelLessonMessages,
  entry: StatementEntry,
): string {
  switch (entry.kind) {
    case KIND_FIXED: {
      return fill(messages[entry.template], { signature });
    }
    case KIND_TWO_TIER: {
      const key = isStableSignature(category, signature) ? entry.stable : entry.drafted;
      return fill(messages[key], { signature });
    }
    case KIND_PASSTHROUGH: {
      return signature;
    }
    default: {
      // 运行期可能遇到未来版本登记的策略：退回通用模板，不把签名原样落库。
      return fill(messages.statementGeneric, { signature });
    }
  }
}

/**
 * 起草一条规则正文。
 *
 * 判序有两条必须在分类表之前：归档汇总签名说的是「同类要求由生效规则承载」，
 * 落到分类模板会把汇总卡写成一条具体规则；空签名则必须先让人看出缺了什么，
 * 而不是套一条拿签名填不出内容的模板（占位符会原样留在正文里）。
 */
export function draftStatement(
  category: string,
  signature: string,
  messages: SentinelLessonMessages,
): string {
  if (isRejectedSummarySignature(category, signature)) {
    return fill(messages.statementRejectedSummary, { signature });
  }
  if (signature.trim().length === 0) {
    return messages.statementMissingSignature;
  }
  const entry = STATEMENT_BY_CATEGORY.get(category.replaceAll("\u0000", "").trim());
  return entry === undefined
    ? fill(messages.statementGeneric, { signature })
    : statementForEntry(category, signature, messages, entry);
}
