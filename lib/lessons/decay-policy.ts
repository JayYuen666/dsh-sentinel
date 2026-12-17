// decay-policy：armed 规则的衰减裁决（阈值形状 + 一条复发率判定）。
//
// 这一层只回答「这张 armed 卡该降级、该判不可判定、还是该留着」，输入是计数器与阈值，
// 没有任何存储读写；调用方负责把设置里的阈值组装成 DecayPolicy 并在三处调用裁决（上报的
// 复发即判、状态派生态、周期衰减）。
//
// 复发率裁决只用真实证据（violation + suppressed）：暴露度 samples 永不进分母——它把
// 「项目里什么都没发生」的无关会话也数进去，进分母只会稀释复发率，让一条其实没被测过的
// 规则显得表现良好。
//
// 不可判定的两条触发路径都以「从没有过一次干净命中」为前提：
//   1. armed 已挂满 decayDays（锚点是 armedAt，回退 createdAt——复发不改写这个锚点，
//      否则每次复发都会重置窗口，「挂满多久」就永远量不出来）；
//   2. armed 期复发已达 demoteThreshold（一直在犯、却从没被遵守过，同样无从判定）。
// 命中即判「不可判定」，保留 armed 交人工，界面显式提示（人工仍可手动归档）。

import {
  DEFAULT_DECAY_DAYS,
  DEFAULT_DEMOTE_MIN_SAMPLES,
  DEFAULT_DEMOTE_RATIO,
  DEFAULT_DEMOTE_THRESHOLD,
} from "../core/defaults.ts";
import type { RuleCard } from "./lesson-schema.ts";

/** 裁决所需的四个阈值。 */
export interface DecayPolicy {
  demoteThreshold: number;
  demoteMinSamples: number;
  demoteRatio: number;
  decayDays: number;
}

/** 出厂档位：四个都取自 `lib/core/defaults.ts`，那里是数值的唯一来源。 */
export const DEFAULT_DECAY: DecayPolicy = {
  demoteThreshold: DEFAULT_DEMOTE_THRESHOLD,
  demoteMinSamples: DEFAULT_DEMOTE_MIN_SAMPLES,
  demoteRatio: DEFAULT_DEMOTE_RATIO,
  decayDays: DEFAULT_DECAY_DAYS,
};

/** 一天的毫秒数（挂满 decayDays 的窗口换算）。 */
const MS_PER_DAY = 86_400_000;

/** 计数是否可信：非有限、负数、小数都算脏。脏计数不参与任何裁决——单侧为负会让 evidence
 *  变小、复发率被放大而误判降级；NaN 会让 evidence > 0 与 suppressed === 0 同时失效、卡片
 *  静默永久 keep。两种都不是「这条规则表现如何」的结论，所以直接 keep 留给人修。 */
function isCleanCount(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

/** 阈值归一：调用方可以不经设置层传策略，非法值按默认档统一处理——decayDays <= 0 会让
 *  「挂满」对任何 armed 卡永远成立、NaN 会让它永远不成立；demoteRatio 越出 (0, 1] 会让降级
 *  永不发生或恒发生。 */
function policyOf(policy: Partial<DecayPolicy> | undefined): DecayPolicy {
  const source = policy ?? {};
  const rawDays = source.decayDays;
  const rawThreshold = source.demoteThreshold;
  const rawMinSamples = source.demoteMinSamples;
  const rawRatio = source.demoteRatio;
  const days =
    typeof rawDays === "number" && Number.isFinite(rawDays) && rawDays > 0
      ? rawDays
      : DEFAULT_DECAY.decayDays;
  const threshold =
    typeof rawThreshold === "number" && Number.isFinite(rawThreshold) && rawThreshold >= 1
      ? Math.floor(rawThreshold)
      : DEFAULT_DECAY.demoteThreshold;
  const minSamples =
    typeof rawMinSamples === "number" && Number.isFinite(rawMinSamples) && rawMinSamples >= 1
      ? Math.floor(rawMinSamples)
      : DEFAULT_DECAY.demoteMinSamples;
  const ratio =
    typeof rawRatio === "number" && Number.isFinite(rawRatio) && rawRatio > 0 && rawRatio <= 1
      ? rawRatio
      : DEFAULT_DECAY.demoteRatio;
  return {
    demoteThreshold: threshold,
    demoteMinSamples: minSamples,
    demoteRatio: ratio,
    decayDays: days,
  };
}

/** 单条 armed 规则的衰减裁决：demote（有真实证据的高复发率）| undeterminable（armed 后从没
 *  被遵守过，且要么已挂满 decayDays、要么复发已达阈值，机器无从裁定）| keep。 */
export function decayVerdict(
  rule: RuleCard,
  policy: Partial<DecayPolicy> | undefined,
  now: number,
): "demote" | "undeterminable" | "keep" {
  if (rule.status !== "armed") {
    return "keep";
  }
  if (!isCleanCount(rule.violation) || !isCleanCount(rule.suppressed)) {
    return "keep";
  }
  const { violation, suppressed } = rule;
  const evidence = violation + suppressed;
  const active = policyOf(policy);
  // 挂满的锚点必须落回「现在」当它缺位或被漂移写坏：锚 0 会让一张刚升级的卡立刻判早已挂满，
  // NaN 会让「挂满」这条路径无声失效。now 也必须是有限数，否则 now - anchor 变 NaN，挂满窗口
  // 与后续所有比较一起退化。
  const clock = Number.isFinite(now) ? now : Date.now();
  const candidateAnchor = rule.armedAt ?? rule.createdAt;
  const anchor = Number.isFinite(candidateAnchor) && candidateAnchor > 0 ? candidateAnchor : clock;
  // 恰好挂满 decayDays 也算挂满（用 > 会把判定推迟一整轮）。
  const matured = clock - anchor >= active.decayDays * MS_PER_DAY;
  // 分母必须含至少一次干净命中：suppressed 为 0 时复发率结构上恒为 1.0（分母只剩违规自己），
  // 宿主不发 pass 的类别会被自己的分子判有罪。无分母即不可判定：既不降级也不归档，保留 armed
  // 交人工——挂满 decayDays 或违规已达阈值时点出来。
  if (suppressed === 0 && (matured || violation >= active.demoteThreshold)) {
    return "undeterminable";
  }
  // 走到这里 suppressed 必然是正数（零被上面的守卫接走，负数被 isCleanCount 挡掉），
  // 分母因此恒为正，不再重复判一次 evidence > 0。
  if (
    violation >= active.demoteThreshold &&
    evidence >= active.demoteMinSamples &&
    violation / evidence >= active.demoteRatio
  ) {
    return "demote";
  }
  return "keep";
}
