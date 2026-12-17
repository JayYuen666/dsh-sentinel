// 规则卡的写前收敛：证据数组按时间取最近若干条、单条正文截断、提炼键同样封顶。
// 收敛发生在写盘之前，读侧因此不需要再判「这条证据是不是太长」。

import { truncateCodePoints } from "@jayyuen66/dsh-plugin-shared/tool";

import type { RuleCard, RuleEvidence } from "./lesson-schema.ts";
import {
  MAX_DIGEST_KEYS,
  MAX_EVIDENCE_DETAIL_CHARS,
  MAX_EVIDENCE_ENTRIES,
} from "./lesson-schema.ts";

/** 截断尾部的省略号：保留一目了然的「这里被截过」。 */
const ELLIPSIS = "\u2026";

/** 单条证据收敛：正文超限时按码点截断并补省略号。 */
function cappedEvidence(entry: RuleEvidence): RuleEvidence {
  const detail = truncateCodePoints(entry.detail, MAX_EVIDENCE_DETAIL_CHARS - 1);
  if (detail === entry.detail) {
    return entry;
  }
  return { ...entry, detail: `${detail}${ELLIPSIS}` };
}

/** 证据数组收敛：按时间升序保留最近若干条，逐条截断正文。 */
function cappedEvidenceList(evidence: readonly RuleEvidence[]): RuleEvidence[] {
  const ordered = evidence.toSorted((left, right) => left.ts - right.ts);
  // 正向下标而不是 slice(-N)：上限被改成 0 时「关窗」交出空表，不会退化成全量。
  return ordered
    .slice(Math.max(0, ordered.length - MAX_EVIDENCE_ENTRIES))
    .map((entry) => cappedEvidence(entry));
}

/** 证据窗口裁剪前把行上的幂等键回填到卡上：旧版本只把键写在证据里，窗口一裁就再也认不出
 *  同一批差评，重复计 occurrences。证据按时间升序在前，卡上的键视作更新，重复键挪到末尾。 */
function mergedDigestKeys(
  rawKeys: readonly string[] | undefined,
  evidence: readonly RuleEvidence[],
): string[] {
  const merged: string[] = [];
  const remember = (key: string | undefined): void => {
    if (key === undefined || key.length === 0) {
      return;
    }
    const at = merged.indexOf(key);
    if (at !== -1) {
      merged.splice(at, 1);
    }
    merged.push(key);
  };
  for (const entry of evidence) {
    remember(entry.digestKey);
  }
  for (const key of rawKeys ?? []) {
    remember(key);
  }
  return merged.slice(Math.max(0, merged.length - MAX_DIGEST_KEYS));
}

/** 单张卡的写前收敛：返回新对象，不改入参。 */
export function capEvidence(cards: readonly RuleCard[]): RuleCard[] {
  return cards.map(({ digestKeys: rawKeys, ...card }) => {
    const digestKeys = mergedDigestKeys(rawKeys, card.evidence);
    return {
      ...card,
      evidence: cappedEvidenceList(card.evidence),
      // 空数组与缺席同形：`...card` 里已经摘掉原字段，这里只在确有键时才写回。
      ...(digestKeys.length === 0 ? {} : { digestKeys }),
    };
  });
}
