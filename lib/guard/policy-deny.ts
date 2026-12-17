// lib/guard/policy-deny.ts —— 把档位表判出的 `deny` 落成**回给模型的文案**（纯函数，零 I/O）。

import type { BashDenialKey } from "./danger-rules.ts";
import type { Fix } from "./fix.ts";
import { deniedByPolicy, modeNoteApplies, modeNoteKeyOf } from "./mode-policy.ts";
import type { PolicyFacts, RuleVerdict } from "./mode-policy.ts";
import { renderFix } from "./messages.ts";
import type { DangerGuardMessages } from "./messages.ts";

/** 出一次拒绝文案要的全部输入。 */
export interface PolicyDenyTextInput {
  /** 命中的规则键（文案与档位说明都指着它）。 */
  readonly key: BashDenialKey;
  /** 结构化的出路（`BashVerdict.fix`）；没有出路时这一行不出现。 */
  readonly fix: Fix | undefined;
  /** 档位事实（决定用哪一段档位说明、以及这是不是策略降级）。 */
  readonly facts: PolicyFacts;
  /** 当次语言的文案表（宿主在调用点实时获取）。 */
  readonly messages: DangerGuardMessages;
}

/**
 * 一次 `deny` 的完整文案。
 *
 * `ask` 档的审批理由也走这里：它要的正是"为什么这个命中需要人看一眼"，而策略降级
 * （问不了）那一支由 `deniedByPolicy` 追加的说明只在真正落成 `deny` 时才有意义，
 * 所以 `askBlockedGeneric` 不会出现在还能问的文案里。
 *
 * @param input 命中、出路、档位事实与文案表。
 * @returns 回给模型的拒绝理由（多段之间用换行分隔）。
 */
export function policyDenyText(input: PolicyDenyTextInput): string {
  const { key, fix, facts, messages } = input;
  const base = fix === undefined ? messages[key] : `${messages[key]}\n${renderFix(fix, messages)}`;
  const note = modeNoteApplies(facts, key) ? messages[modeNoteKeyOf(facts)] : "";
  const tail = note.length > 0 ? `\n${note}` : "";
  return deniedByPolicy(facts, key)
    ? `${base}${tail}\n${messages.askBlockedGeneric}`
    : `${base}${tail}`;
}

/** 供上报接口用的判别结果（与文案同一份判据，避免第二处比较）。 */
export interface PolicyDenyFlags {
  /** 本该问、但这档问不了而降级来的拒绝。 */
  readonly policyDenied: boolean;
  /** 档位表给出的处置结论（上报里要记的是哪一个处置档）。 */
  readonly verdict: RuleVerdict;
}

/**
 * 上报接口要的两个判别位。
 *
 * @param facts 档位事实。
 * @param key   命中的规则键。
 * @param known 调用点已经算出的处置结论；照用，不按原始事实重算。
 * @returns 判别结果。
 */
export function policyDenyFlags(
  facts: PolicyFacts,
  key: BashDenialKey,
  known: RuleVerdict,
): PolicyDenyFlags {
  return { policyDenied: deniedByPolicy(facts, key), verdict: known };
}
