// lib/guard/judge-stats.ts —— 判定成本的**本地滚动统计**（每一面各一窗），零宿主依赖。

import type { StatsSnapshot } from "./stats-shape.ts";
import type { BashDenialKey, RuleTier } from "./danger-rules.ts";
import { GUARD_PRESETS } from "./mode-policy.ts";
import type { GuardPreset } from "./mode-policy.ts";

export type { StatsSnapshot } from "./stats-shape.ts";

/** 一次判定的成本样本（哪一处、多久、多大的输入）。 */
export interface JudgeCost {
  face: string;
  ms: number;
  length: number;
  /** 这次调用**真的跑过判定**。缺省时按 `length > 0` 折算——bash 面的零长度样本在 host
   *  侧本来的含义就是"这边没跑判定"；显式置位让"判定过但输入为空"不再被吞
   *  （`length` 是输入规模，不是判定标志，拿它当哨兵会把空输入的判定整个丢掉）。 */
  judged?: boolean;
}

/** 单次判定的耗时告警线：**达到或超过**就立刻出声（与 `MS_EDGES` 的末桶分界同一条线）。
 *  参照点是实测数据——1MB 命令最坏 ~336ms、30 万字符深套 ~64ms、正常输入在 µs~ms 级。 */
export const SLOW_JUDGE_MS = 100;
/** 滚动摘要的窗口：攒够这么多次判定就发一条摘要并清零（看的是"最近这一段"的分布）。 */
export const STATS_WINDOW_CALLS = 200;
/** 耗时分桶上界（ms）。 */
const MS_EDGES = [1, 5, 25, SLOW_JUDGE_MS];
/** 输入规模分桶上界（字符）：常见命令量级一路到长度上限附近。 */
const LEN_EDGES = [256, 4096, 65_536, 262_144];

/** 每一面各自一窗样本。上限就是 `STATS_WINDOW_CALLS` 条/面——不是无界历史。 */
const samplesByFace = new Map<string, JudgeCost[]>();

/** 累计判定次数与其中的慢判定次数（按面）。**不受滚动窗口影响**：窗口每满一次就清零，
 *  而"这一面一共判了多少次"是只增的——两者回答的是不同问题。 */
const callsByFace = new Map<string, number>();
const slowByFace = new Map<string, number>();
/** 规则键命中次数（按键）。`deny` 与 `ask` 两档**分开记**：用户要看的是"拦了什么"，
 *  而"直接拒了"与"问过用户"是两种不同的结论。 */
const hitsByKey = new Map<string, number>();
const askByKey = new Map<string, number>();
/** 处置档 → 计数表（`noteRuleHit` 唯一来源；`RuleTier` 新增处置档时这里必须补格）。 */
const HIT_TABLE: Readonly<Partial<Record<RuleTier, Map<string, number>>>> = {
  ask: askByKey,
  deny: hitsByKey,
};
/** 按档位"看见了但没拦"的命中（规则键 / 档位各一格）。 */
const allowedByKey = new Map<string, number>();
const allowedByMode = new Map<string, number>();
/** 被去重掉的询问（同一会话同一命令重复命中）。 */
const skippedByKey = new Map<string, number>();

/** 计数进表（`count` 的语义是"加一"而不是"设值"，写成函数免得每处都写一遍 `?? 0`）。 */
function bump(table: Map<string, number>, key: string): void {
  table.set(key, (table.get(key) ?? 0) + 1);
}

/** 落桶计数：按升序上界数组给出各桶样本数（末桶是"最后一条上界之上"）。
 *  下界用游标推进而不是按下标取前一项——那样每处下标都要补一道永远走不到的回退分支。 */
function bucketText(
  costs: readonly JudgeCost[],
  edges: readonly number[],
  pick: (cost: JudgeCost) => number,
  unit: string,
): string {
  // 单趟分桶：每个样本只取一次 `pick`，也避免对每条边各扫一遍全表。
  const buckets = edges.map((edge) => ({ edge, count: 0 }));
  let overflow = 0;
  for (const cost of costs) {
    const value = pick(cost);
    const bucket = buckets.find((item) => value < item.edge);
    if (bucket === undefined) {
      overflow += 1;
    } else {
      bucket.count += 1;
    }
  }
  const parts = buckets.map((item) => `<${item.edge}${unit}=${item.count}`);
  let lastEdge = 0;
  for (const edge of edges) {
    lastEdge = Math.max(lastEdge, edge);
  }
  parts.push(`>=${lastEdge}${unit}=${overflow}`);
  return parts.join(" ");
}

/** 没跑过判定 = 零长度样本（非 bash 调用的 bash 面、无路径键调用的密钥检查）不发；
 *  调用方显式置位 `judged` 时以它为准。 */
export const isJudged = (cost: JudgeCost): boolean => cost.judged ?? cost.length > 0;

/** 记一次判定的成本：慢判定立刻出声，其余进滚动窗口，攒满一窗发一条摘要并清零。
 *  未判定的样本在这里就被拒收（与 `isJudged` 同一条判据）——"发不发样本"不取决于
 *  调用方记不记得先问 `isJudged`，直调方传入的零长度样本不会污染 `calls` 与直方图。
 *  阈值与窗口依赖的是计数与耗时，用"造一条真要跑 100ms 的输入 / 跑满 200 次真实判定"去测
 *  会让 CI 随时钟与调用顺序抖动，而这两条判断本身与输入内容无关——所以两个常量导出，
 *  用例按字面传入边界样本。 */
export function noteJudgeCost(cost: JudgeCost): void {
  if (!isJudged(cost)) {
    return;
  }
  const { face, ms, length } = cost;
  bump(callsByFace, face);
  if (ms >= SLOW_JUDGE_MS) {
    bump(slowByFace, face);
    console.warn(`[sentinel] slow judge (${face}): ${ms.toFixed(1)}ms, input ${length} chars`);
  }
  const sample: JudgeCost = {
    face,
    ms,
    length,
    ...(cost.judged === undefined ? {} : { judged: cost.judged }),
  };
  const window = samplesByFace.get(face);
  if (window === undefined) {
    samplesByFace.set(face, [sample]);
    return;
  }
  window.push(sample);
  if (window.length < STATS_WINDOW_CALLS) {
    return;
  }
  samplesByFace.set(face, []);
  const maxMs = Math.max(...window.map((item) => item.ms));
  const maxLen = Math.max(...window.map((item) => item.length));
  console.info(
    `[sentinel] judge stats (${face}): calls=${window.length} ` +
      `ms[${bucketText(window, MS_EDGES, (item) => item.ms, "ms")}] ` +
      `maxMs=${maxMs.toFixed(1)} ` +
      `len[${bucketText(window, LEN_EDGES, (item) => item.length, "")}] maxLen=${maxLen}`,
  );
}

/** 记一次**规则键命中**。`ask` 档另记一格：它表示"问过用户"而不是"拒了"。
 *  由 guard 的 deny 分支与 `tools/pre-execute` 的需确认分支各自调用——两处都调，
 *  所以"拦了什么"这件事在统计里是完整的。 */
export function noteRuleHit(key: BashDenialKey, tier: RuleTier): void {
  const table = HIT_TABLE[tier];
  if (table !== undefined) {
    bump(table, key);
  }
}

/** 记一次"看见了但本档选择不动手"。
 *
 *  它与 `hits` / `asks` 分开记：那两格是"动手拦了"，这一格是"按当前档位没拦"。
 *  ⚠ 这一格**不专指**零放过：自动审查档里交给 reviewer 的命中、已退役规则（长驻开发服务器）的
 *  命中也会落进来，所以读它是「这一档总共放过多少」，不是「用户选了完全不拦」。
 *  沙箱让出（`rmrf` 交给宿主）**不算**这一格——那是交给别人拦，不是放过。
 *
 *  @param mode 档位名。收窄到 `GuardPreset` 是为了让调用点拼错时当场编译失败，
 *              而不是在读数里静默多出一个桶。 */
export function noteAllowedHit(key: BashDenialKey, mode: GuardPreset): void {
  bump(allowedByKey, key);
  bump(allowedByMode, mode);
}

/** 记一次**重复命中未再上报**（同一会话 + 同一规则键 + 同一命令原文又命中了一次）。
 *
 *  ⚠ 被去重的那次**仍然会弹给用户**（判定照旧是 `ask`，证据也照旧量）——
 *  这一格表达的是"经验卡没有为同一条命令再再生成一张"，不是"用户少被打扰一次"。
 *  所以 `asks` 也不再等于"用户被问过几次"，两者读法不同。 */
export function noteAskSkipped(key: BashDenialKey): void {
  bump(skippedByKey, key);
}

/** 把一张 `Map<string, number>` 折成普通对象（JSON 值的要求）。 */
const recordOf = (table: Map<string, number>): Record<string, number | undefined> =>
  Object.fromEntries(table);

/** 档位表的键先收窄到已知预设，避免把任意字符串写进按档位读的统计。 */
const modeRecordOf = (table: Map<string, number>): Partial<Record<GuardPreset, number>> => {
  const out: Partial<Record<GuardPreset, number>> = {};
  for (const mode of GUARD_PRESETS) {
    const count = table.get(mode);
    if (count !== undefined) {
      out[mode] = count;
    }
  }
  return out;
};

/** 快照。**每趟实时读取**（设置卡那侧每次打开/刷新都该看到当下的数），不做缓存：
 *  表都是个位数量级的键，折一遍比维护一层失效便宜。 */
export function statsSnapshot(): StatsSnapshot {
  return {
    calls: recordOf(callsByFace),
    slow: recordOf(slowByFace),
    hits: recordOf(hitsByKey),
    asks: recordOf(askByKey),
    allowed: recordOf(allowedByKey),
    allowedByMode: modeRecordOf(allowedByMode),
    skipped: recordOf(skippedByKey),
    slowMs: SLOW_JUDGE_MS,
    window: STATS_WINDOW_CALLS,
  };
}
