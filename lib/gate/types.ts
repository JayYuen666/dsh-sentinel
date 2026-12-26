// 门禁共用的结果形状与失败态。
//
// 只声明结构与纯函数，不碰 I/O：探测、执行、策略判断各在自己的模块里。
// 单门的标识与证据状态（GateId / GateStatus）一律用 shared 的门禁引擎类型，不在这里重建。

/**
 * 门禁输出里认出的一条诊断。
 *
 * `path` 是工具输出里的原文（命令以门禁根为 cwd，所以通常相对根，但**未做校验**）：
 * 只用于展示与注解，不能当成已授权的文件路径去读写。
 */
export interface GateDiagnostic {
  readonly path: string;
  readonly line: number;
  readonly message: string;
}

/**
 * "门禁跑了且报了代码错误"这一态的 kind 值。
 *
 * 注入时走哪条分支、统计按哪种结果计数都读它；用常量绑到一处，
 * 避免同一个字面量散在四处慢慢长歪。
 */
export const GATE_KIND_CODE_FAILURE = "code-failure";

/** 一次门禁的失败态（判别联合）：没有任何「没跑成 → 通过」的通路。 */
export type GateProblem =
  | { readonly kind: typeof GATE_KIND_CODE_FAILURE; readonly text: string }
  | { readonly kind: "not-run"; readonly text: string };

/** 一次门禁的结论：通过，或带原因的失败。 */
export type GateOutcome = { readonly kind: "pass" } | GateProblem;

/** 手动门禁批次的进行态：起飞即 running，随后落定成通过或未通过。 */
export type ManualGatePhase = "running" | "passed" | "failed";

/** 最近一次手动门禁的结果：展示给总览页，只留关联号、结论与首个失败证据。 */
export interface ManualGateState {
  readonly runId: string;
  readonly state: ManualGatePhase;
  readonly command?: string | undefined;
  readonly problem?: GateProblem["kind"] | undefined;
}
