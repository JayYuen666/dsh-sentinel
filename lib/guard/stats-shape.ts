// lib/guard/stats-shape.ts —— 判定统计快照的**形状**（零依赖叶子模块）。

import type { GuardPreset } from "./mode-policy.ts";
/** 一份可读的判定统计快照：跨 Remote 边界只能是 JSON，键一律是字符串，值一律是数字。
 *  **生产侧必须只写有限非负整数**：`NaN`/`Infinity` 在类型上放得过、却不是合法 JSON
 *  数值，序列化会变 `null`。消费侧（设置卡读回）也必须按 `z.int().nonnegative()`
 *  再收窄一遍，不能放宽成 `z.number()`；计数新增写入点时不要破坏这条约定。 */
export interface StatsSnapshot {
  /** 判定次数（按面：`bash` / `secret`；面名由调用点的 `JudgeCost` 给出）。 */
  readonly calls: Readonly<Record<string, number | undefined>>;
  /** 其中的慢判定次数（≥ `slowMs`，按面）。 */
  readonly slow: Readonly<Record<string, number | undefined>>;
  /** `deny` 档的规则键命中次数（按键）。 */
  readonly hits: Readonly<Record<string, number | undefined>>;
  /** `ask` 档的命中次数（按键）：这些是**问过用户**的，不是拒掉的。它不等于
   *  "用户被问过几次"——同一命令重复命中的那些次不算进来（见 `skipped`）。 */
  readonly asks: Readonly<Record<string, number | undefined>>;
  /** "看见了但没拦"的命中（按**规则键**；按档位汇总的是下一格）。这一格**不专指**
   *  完全权限档的零放过：自动审查档交给 reviewer 的命中、已退役规则（长驻开发服务器）
   *  的命中同样计入——读它是「这一档总共放过多少」，不是「用户选了完全不拦」。 */
  readonly allowed: Readonly<Record<string, number | undefined>>;
  /** 上面那一格按档位汇总（键是 `GuardPreset` 的名字）。 */
  readonly allowedByMode: Partial<Record<GuardPreset, number>>;
  /** 同一命令重复命中而未再上报的次数（按键）。被去重的那次**仍然会弹给用户**
   *  （判定照旧是 `ask`）——这一格表达的是"经验卡没有为同一条命令再再生成一张"，
   *  不是"用户少被打扰一次"。 */
  readonly skipped: Readonly<Record<string, number | undefined>>;
  /** 慢判定的告警线（ms）与成本采样的滚动窗口 —— 数字本身要说得出，用户才知道阈值在哪。 */
  readonly slowMs: number;
  readonly window: number;
}
